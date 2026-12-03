# 0130. Project のふりかえりを Planning table の1 Project 1行で持ち、前例検索が Team 単位で読む

- 状態: 提案
- 日付: 2026-12-03
- 関連: Issue #873、#865（前例を探す）、ADR 0114（意思決定ログ）、ADR 0024（リスク・課題・変更要求の登録簿）

## 背景

Project を終結する前に、記録から教訓を確かめて残し、数年後に「同じようなこと」を探す人が前例として読めるようにしたい（#851 の「終結とふりかえり」）。
教訓は「次は変えること」と「次も続けること」に分け、根拠になった記録を付ける。終わっていない仕事の行き先もここで決める。
ふりかえりなしでも終結はでき、その場合は前例に「当時の確認なし」と出す。
前例の検索（#865）は、終結した Project のふりかえりを Team 単位でまとめて読む。新しい table や常時課金のサービスは増やしたくない。

## 決定

1. ふりかえりは既存の Planning table に1 Project 1行で置く。record key は `PROJECT_RETROSPECTIVE#<teamId>#<projectId>`
   （各 ID は `encodeURIComponent`）、`entryType = project-retrospective`、`schemaVersion = 1`。保存は丸ごとの置き換えで、
   行の `revision` を CAS にする（新規は `attribute_not_exists`、request の `expectedRevision` は新規なら 0）。
2. 中身は要約（2,000 文字）、教訓（20 件まで。種類 `change` / `keep`、本文 1,000 文字、根拠 5 件まで）、終わっていない Work Item の
   行き先（100 件まで。`left-open` / `moved` / `cancelled`、`moved` は同じ Team の別 Project を指す）、状態（`draft` / `confirmed`）、
   確かめた人と時刻（`confirmed` のときだけ）。保存のたびに確かめたかどうかを送り、確かめない保存は下書きに戻す。
3. 根拠は意思決定ログの決定、リスク・課題・変更要求、Work Item の3種類を ID で指す。サーバーが保存の時点で、その記録がこの
   Project のものであり呼び出し元が読めることを確かめ、記録の題名を写して残す。クライアントの送った題名は使わない。
   決定とリスク・課題・変更要求の題名は、Enterprise では `projects.read` を持つ呼び出し元のときだけ写す。写しは制御文字を除き
   Work Item の題名と同じくコードポイントで数えて 256 文字までに切って保存し、保存した行が必ず読み戻せるようにする。`moved` の行き先は、Workspace 管理者でも
   同じ Team の directory にある Project でなければ断る。そのうえで、行き先の charter を読める人（Workspace 管理者か行き先の viewer、
   Enterprise は行き先での `projects.read`）でなければ断る。
   前に保存した行き先の行は、行き先が変わらないかぎり保存済みの写しのまま残し、もう一度は確かめない（記録どおり Work Item を
   移すと、その Work Item はこの Project のものではなくなるため）。
   題名は写しなので、記録が後で消えたり変わったりしても fence は置かない（Work Item が 100 件を超えると transaction に入らない）。
   ドキュメントは閲覧範囲が Project の閲覧者と一致しないので、根拠にしない。
4. 読み取りは charter と同じく Project の viewer（Enterprise は `projects.read`）、保存は Project を終結できる人と同じく
   Workspace 管理者か Project の manager（Enterprise は `projects.manage`）。書き込みには呼び出し元の権限と Team・Project が
   アーカイブされていないことの fence を同じ transaction に入れ、`project.retrospective_saved` / `project.retrospective_confirmed`
   の audit event を残す。要約・教訓・行き先は値を伏せ、変わったことだけを残す。transaction が条件の失敗だけで取り消されたときは 409、
   throttling や競合する transaction で取り消されたときは再試行できる 503 にする。行には直近 20 回の保存の受領
   （操作・Team・Project・呼び出し元・`Idempotency-Key` の hash と、それに入力の fingerprint を足した hash）を同じ Put で残し、
   応答が消えたあとの同じ要求の再送には revision を比べる前に保存済みのふりかえりを返す。同じ key で中身が違う要求は 409 にする。
5. タグはふりかえりに持たせず、charter の tags を使う。終結の画面は charter の tags を直す。
6. 終結は今の lifecycle の遷移（`closed`）のままで、ふりかえりの有無を条件にしない。前例は、ふりかえりがない、または `draft` の
   Project を「当時の確認なし」として出す。
7. 前例の検索は store の `listTeam`（`begins_with(recordKey, PROJECT_RETROSPECTIVE#<teamId>#)` の Query、壊れた行は 502）で
   Team のふりかえりを読み、閲覧権限と lifecycle で絞るのは呼ぶ側が行う。

## 検討した選択肢

- 教訓を1件1行に分ける: 部分更新はしやすいが、前例検索の読み取りと件数 counter が増える。1 Project の教訓は多くても数十件で、
  すべての項目を上限まで使うとおよそ 11 万文字、全部が日本語でも約 340 KB で、DynamoDB の 400 KB の item 上限に収まる。
- charter に持たせる: 読み取りは1回で済むが、charter は Project 一覧と検索 document の材料で、ふりかえりの自由記述まで毎回読むことになる。
- ふりかえりを終結の条件にする: 前例の質はそろうが、急いで閉じたい Project が閉じられなくなる。キャンバスの決めごとどおり任意にした。
- 終わっていない Work Item をこの保存で実際に移す・取り消す: 1 回の操作で済むが、Work Item の移動と状態遷移の検査を
  ここに持ち込むことになる。行き先は記録として残し、実際の移動は Work Item の画面で行う。
- 前例のための検索 index: 全文検索はしやすいが、projection と backfill が要る。終結した Project は Team あたり当面数百件で、
  読み取り時に集めて足りる。

## 結果

- `GET` / `PUT /api/teams/:teamId/projects/:projectId/retrospective` を足した。
- 記録の題名は保存した人が読めた写しで、Project の閲覧者なら読める。Enterprise で `work-items.read` を持たない閲覧者にも
  Work Item の題名の写しは見える。
- 記録の題名は保存時点の写しなので、後で記録の題名を直しても前例には古い題名が出る。再保存で新しくなる。
- 消える前に移す記録（自動保存の版が 180 日で消えるドキュメントなど）はこの変更では扱わない。
- Web に `/projects/:projectId/closure`（終結とふりかえり）を足し、権限タブの「終結にする」はこの画面へのリンクにした。
  終結の確認ダイアログはこの画面に置き換えた。
- 利用者ガイドは `docs/guide/pm.md` を更新した。
