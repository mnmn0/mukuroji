# 0142. Web の Work Item 作成を Idempotency-Key で決まる ID で冪等にし、リプレイは今の閲覧権限で返す

- 状態: 提案
- 日付: 2026-12-07
- 関連: Issue #871（#851 の画面変更）、PR #892、ADR 0004（Public API の冪等性の呼び出し元）

## 背景

プロジェクトのドキュメントタブでは、Document のアクション項目から Work Item を作る（#871）。応答が途中で失われたとき、
画面は同じ要求を送り直す。これまで Web の `POST /api/teams/:teamId/issues` は送り直しを見分けられず、2 件目の Work Item を作るか、
1 回目が書いた監査イベントとぶつかって失敗していた。

送り直しが届くまでに、Team の設定（Work Item Type の archive、Project の終結）や Work Item 自体（別の Project への移動、
relation の追加）が変わっていることがある。送り直しは 1 回目の結果を返すべきで、今の設定で検査し直して断るべきではない。
一方で、返す行は今の状態なので、今は読めない Work Item を返してはならない。まだ一度もデプロイしていないので、既存のデータと
API の互換性は考えない。

## 決定

### ID と要求の digest

- `Idempotency-Key` header がある作成だけを冪等にする。値は前後の空白を除いて使い、除いた後に空になる header は
  ない場合と同じに扱う。そうした作成は冪等にせず、今までどおり毎回新しい Work Item を作る。
- Work Item ID は `web-` と、`web-work-item-v1`・Workspace・作成者・Idempotency-Key・Team をこの順に改行でつないだ文字列の
  SHA-256（16 進）の先頭 48 桁にする。
  別の人、別の Team、別の Workspace の同じキーは別の ID になる。
- 要求の digest は、同じ文字列に改行と、公開フィールドだけを取り出した本文を key の順をそろえて文字列にしたものを足した SHA-256 にする。
  Work Item の行に保存し、送り直しのたびに比べる。
- 同じ ID の行があり digest が違うときは、409 `IdempotentWorkItemCreateConflict` を返す。同じキーで別の本文を送った誤りとして扱う。
- digest を計算する前に、32 段より深く入れ子にした本文を 400 で断る。digest の再帰がスタックを使い切らないようにするため。

### リプレイの返し方

- route は Team の設定を検査する前に、ID と digest で保存済みの行を探す。見つかればそれを返し、作成時の検査
  （Work Item Type、Project の受け付け、workflow の規則）はしない。
- 探したときになく、作成の書き込みが条件付き書き込みで失敗したとき（同じキーの並行な送信が先に書いた）は、adapter が保存済みの行を
  `idempotentReplay: true` を付けて返す。`sourceRequestId`（依頼からの変換）や Idempotency-Key の resource で既存の行を
  返すときも同じ印を付ける。印は応答の JSON には出さない。
- リプレイでも、保存済みの行を探す前に Team の `member` 権限と Workspace の業務書き込みを求める。作成の要求なので、
  作成できなくなった人の送り直しは 403 にする。そのうえで返す行には、詳細の GET と同じ閲覧権限を求める。Enterprise の custom role では `work-items.read` を見て、
  Project に割り当てられた行はその Project を読めること、割り当てのない行は Team 全体を読めることを確かめる。新しく作った行は
  その要求が書いた内容だけなので、今までどおり書き込み権限で返す。
- 新しく作った行は relation がないので、検索文書を relation なしで投影する。リプレイ（事前に探して見つけた場合も、並行な送信の
  場合も）では今保存されている relation を読み直して投影する。relation を空で書くと、保存済みの行が後から得た relation を消すから。投影は best-effort なので、1 回目の送信で
  投影に失敗した Work Item も、同じキーの送り直しで検索文書が今の relation つきで作り直される。
  送り直しがなければ、その Work Item は次の更新で投影されるまで検索に出ない。
  Web の作成、Public API の作成、Triage の受け入れ、依頼の変換、Project テンプレートからの作成で同じにする。

## 検討した選択肢

- 選択肢 A: Idempotency-Key ごとの別 row（idempotency record）に応答を保存する。利点は任意の応答を返せること。
  欠点は row と TTL の管理が増え、保存した応答が古くなること（移動・relation の追加を反映しない）。
- 選択肢 B: 送り直しでも今の設定で検査し直す。利点は単純さ。欠点は 1 回目が成功したのに、設定が変わったあとで
  送り直しが失敗し、画面が作成済みの Work Item を見失うこと。
- 選択肢 C（採用）: キーから Work Item ID を決め、行そのものを冪等性の記録にする。新しい row はいらず、
  返す内容はいつも今の行になる。

## 結果

- 応答を失った作成を安全に送り直せる。作成済みの Work Item を 2 件にしない。
- 作成時には書けたが今は読めない Work Item は、送り直しでも 403 になる。画面は作成済みかどうかを知れないが、
  読めない行を返すより安全とする。
- キーの有効期限はなく、同じキーは Work Item が残るかぎりその Work Item を指す。
- ID の作り方（`web-` と 48 桁）や digest の範囲を変えるときは、新しい ADR を作る。
