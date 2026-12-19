# 0151. ドキュメントの項目ごとに Work Item への変換を予約し、2 人目には予約済みの Work Item を返す

- 状態: 提案
- 日付: 2026-12-15
- 関連: Issue #920、ADR 0142（Web の Work Item 作成の冪等性）、ADR 0053（Work Item の完了をドキュメントの項目に反映する）

## 背景

ドキュメントのチェック項目（宿題）とホワイトボードの付箋は、「Work Item にする」で Work Item にでき、項目には
`checklist-item:<blockId>:<itemId>` または `whiteboard-note:<objectId>` の relation で Work Item がリンクされる。

Web は作成前に最新のドキュメントを読み、リンク済みなら作らない。しかし、作成とリンクは別の要求で、作成の ID は
ADR 0142 により実行者と Idempotency-Key ごとに決まる。そのため 2 人がほぼ同時に同じ項目を変換すると、両方が未リンクの状態を
読んでから作成まで進み、Work Item が 2 件できる。リンクは relation の検査で 1 件だけ残り、もう 1 件はどこにもリンクされない。

Work Item は Team ごとの partition に保存され、2 人が別の Team を選ぶこともあるので、Work Item ID を項目から決めるだけでは
重複を防げない。まだ一度もデプロイしていないので、既存のデータと API の互換性は考えない。

## 決定

### 予約 row

- Documents table の Workspace partition（`workspaceId`）に、項目ごとの予約 row を置く。sort key は
  `DOCUMENT_WORK_ITEM#<要素 digest>`。要素 digest は、チェック項目なら `["checklist-item", documentId, blockId, itemId]`、
  付箋なら `["whiteboard-note", documentId, objectId]` の JSON の SHA-256 を base64url にしたもの。ID の区切り文字が
  衝突せず、ID が上限の 500 文字でも DynamoDB の sort key の上限（1,024 byte）に収まる。
- row は `entryType: 'document-work-item-conversion'`、`schemaVersion: 1`、`documentId`、`teamId`、`workItemId`、`createdAt` を持つ。
- 予約 row は Work Item の作成と同じ `TransactWriteItems` で、`attribute_not_exists(recordKey)` を条件に書く。
  作成と予約は一緒に確定するか、一緒に失敗する。予約だけ残る、または予約のない Work Item だけ残る状態は作らない。
- 同じ transaction に、作成者がドキュメントを編集できると判断したときのドキュメントと祖先の行の ConditionCheck を入れる。
  作成者の認可の世代（Workspace のメンバー行の version、Planning の revision、Enterprise と OrgUnit の revision）は、
  Work Item の作成の authorization snapshot として渡す。Work Item の作成は同じ Planning の revision 行を更新するので、
  Planning の世代はその更新の条件に入る（DynamoDB は 1 つの transaction で同じ行への 2 操作を断るため、Documents 側では
  fence しない）。
- どの Work Item の作成も Planning の revision を進めるので、同じ Workspace でほかの作成が先に確定すると、権限が
  変わっていなくても 409 `PlanningRevisionConflict` で失敗する（fence 付きの Public API の作成と同じ）。server は
  revision conflict を自動で再試行しない（server/AGENTS.md）。利用者が押し直しても、同じ Idempotency-Key と予約で
  Work Item が二重になることはない。Project のロールの変更だけを数える細かい revision は、この ADR では作らない。

### API

- Web の `POST /api/teams/:teamId/issues` は、本文に任意の `documentSource`（チェック項目または付箋）を受け取る。
  Public API の作成は受け取らない。`documentSource` には `Idempotency-Key` が必須（ない場合は 400
  `DocumentWorkItemSourceRequiresIdempotencyKey`）。予約する Work Item ID は ADR 0142 の決まる ID を使う。
- ADR 0142 の Work Item ID と要求の digest の元になる文字列に、`documentSource` を足す。同じ Idempotency-Key を別の項目に
  使っても、別の作成として扱う。項目の変換は予約で 1 つの結果に決まるので、キーが項目をまたいで別の結果を指すことはない。
  予約済みの Work Item を返すときは本文を比べない（予約した人の Work Item を返すため）。
- 処理の順は次のとおり。
  1. 作成者がドキュメントを今も編集できることを確かめてから、ADR 0142 の自分の送り直しのリプレイ。リプレイで返す
     Work Item にも 2 と同じ Documents のリンク先の条件を求める（adapter が同じキーの同時送信を返すときも同じ）。
  2. 予約 row を強い整合性で読む。あれば、その Work Item を返す（Team の設定や要求の値は検査しない）。返す前に、
     作成者がそのドキュメントを今も編集できることを確かめる（編集できない人には、項目がどの Work Item になったかを教えない）。
     さらに ADR 0142 のリプレイと同じく、予約された Team で今の閲覧権限を求め、検索文書を今の行から直す。
     返した Work Item は呼び出し側がそのまま項目にリンクするので、Documents の保存がリンク先に求める条件
     （`validateDocumentRelationTargets`。Work Item の Project に役割があること、Project のない Work Item は
     その Team のどれかの Project の役割、システム管理者は不要）も同じ時点で確かめ、満たさなければ
     403 `DocumentRelationTargetDenied` を返す。予約先が別 Team の Work Item でも、リンクできない Work Item を
     201 で返して予約と Work Item だけが残ることはない。
     応答は 201 で、作成者がほかの人でも、別の Team でも同じ。
  3. なければ、編集権限と項目の存在に加えて、作る Work Item の Team と Project が 2 と同じ Documents のリンク先の条件を
     満たすことを確かめて（満たさなければ作らずに 403 `DocumentRelationTargetDenied`）、予約 row を含めて作成する。
     リンクできない Work Item に項目を予約したまま残さないためである。予約はその後の変換先も決めるので、作成者が
     その Team と Project に Work Item を作れること（member 以上）もここで確かめ直す。この作成権限・リンク先の確認と
     ドキュメントの権限は同じ Planning revision から読み、作成はその revision を fence する（読むあいだに revision が
     変われば 409 `DocumentAuthorizationChanged`）。
  4. 作成の transaction が予約の条件で失敗した（ほかの人が先に確定した）ときは、adapter が 409
     `DocumentWorkItemSourceConverted` を返し、route は予約 row を読み直してその Work Item を返す。
     認可 guard の失敗は 409 `DocumentAuthorizationChanged` で区別する。
     同時に作成者のメンバー行・Enterprise・OrgUnit の fence も失敗していれば、予約を返さず 409
     `WorkItemAuthorizationChanged` にする（Planning の fence だけの失敗は、勝った作成の更新なので予約を返す）。
     ドキュメントと祖先の guard も失敗していれば、同じ人の同じキーでの競合でもリプレイせず 409
     `DocumentAuthorizationChanged` にする（編集できなくなった人には、項目がどの Work Item になったかを教えない）。
- 予約された Work Item が削除されて読めない（`TeamIssueNotFound`）ときは、その項目を変換し直せる。予約 row は、
  読んだ予約と同じ `teamId`・`workItemId` を条件に上書きする。アーカイブ済みの Work Item は残っているので、そのまま返す。
  ただし、削除された Work Item が同じ Team・同じ Idempotency-Key・同じ項目から導いた ID のもの（その試行自身の
  送り直し）なら、新しい変換にはせず 404 `DocumentWorkItemDeleted` を返す。同じキーは同じ試行を指し、作り直すと
  Work Item ID も監査イベント ID も削除済みのものと重なるためである。予約が別の Work Item に移ったあとでも同じで、
  予約の書き込みは作る Work Item ID に Documents の削除印（Work Item 削除時に backlink の target fence へ残す
  `deletedAt`）がないことを読み、同じ transaction の condition check でも確かめる。削除印があれば 404
  `DocumentWorkItemDeleted` にする。この condition check は認可 guard と分けて渡し、commit 時に失敗したときも
  （作成者のメンバー行・Enterprise・OrgUnit の fence が失敗していなければ）404 `DocumentWorkItemDeleted` にする。Web は 404 で送り直し用の要求と Idempotency-Key を捨てるので、
  次の操作は新しいキーで変換し直す。
- Web は返った Work Item を今までどおり relation でリンクする。relation ID は項目で決まり、Web はリンク前に最新の
  ドキュメントを読んで、同じ Work Item にリンク済みならリンクを送らないので、2 人目も同じリンクに落ち着く。

## 検討した選択肢

- 選択肢 A: Work Item ID を項目から決める。利点は row が増えないこと。欠点は Work Item ID が Team ごとなので、
  別の Team を選んだ 2 人の重複を防げないこと。
- 選択肢 B: Work Item の作成と relation の追加（ドキュメント本体の行の更新）を 1 つの transaction にする。利点はリンクまで
  一体で確定すること。欠点はドキュメントの行・backlink row・relation 先の fence を Work Item の作成に持ち込み、
  ドキュメントの更新処理（revision、要素ごとの revision、操作の冪等性）を二重に持つこと。
- 選択肢 C（採用）: 項目ごとの予約 row を Work Item の作成と同じ transaction に入れる。リンクは今までどおり別の要求だが、
  予約があるのでリンクされない Work Item は残らない（リンクに失敗しても、次の変換は予約済みの Work Item にリンクする）。

## 結果

- 同じ項目から Work Item が 2 件できない。別の項目の変換は予約 row が別なので、予約どうしでは競合しない。ただし
  同じ Workspace の作成は Planning の revision を共有するので、ほぼ同時の変換は別の項目でも一方が 409
  `PlanningRevisionConflict` で失敗しうる（上の「決定」）。server も Web の変換も自動では再試行しない。利用者が入力を変えずに
  押し直すと同じ Idempotency-Key で送り直し、入力を変えると新しいキーで作る。どちらも予約があるので二重にはならない。
- ページの再読み込みやサインアウトを挟んで作り直しても、項目から作った Work Item にリンクする。利用者ガイドの
  「作り直す前に一覧で確かめる」注意は不要になった。
- 2 人目は自分が入力したタイトルや担当ではなく、先に作られた Work Item を受け取る。
- 予約された Work Item を閲覧できない人や、Documents がその Work Item へのリンクを認めない人が変換すると 403 になり、
  その項目からは作れない。
- 作成とリンクの間に項目が消された場合は、Work Item は予約されたまま未リンクで残り、取り消しの削除はしない。リンク済みの項目を
  消しても Work Item は消さないのと同じ扱いで、エディターは「Work Item は作成しましたが、項目が消えていたためリンクできませんでした」
  と伝える。項目が元に戻されれば、次の変換は予約済みの同じ Work Item にリンクする。自動で消さないのは、作成者や
  2 人目がすでに受け取って使い始めた Work Item を消さないためと、取り消しの削除が項目の復元と競合するためである。
- 予約 row はドキュメントや項目が消えても残る（ドキュメントは削除せずアーカイブするため）。Workspace の削除では
  Documents table の Workspace partition ごと消える。
- 予約 row を消す、または Work Item 以外の変換先を足すときは、新しい ADR を作る。
