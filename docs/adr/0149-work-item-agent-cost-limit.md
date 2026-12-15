# 0149. Work Item ごとの AI 費用の上限を Team の Agent settings に持ち、Run の開始・再開・引き継ぎで断る

- 状態: 提案
- 日付: 2026-12-15
- 関連: Issue #935、ADR 0061（coding agent のトークン・費用を OTel で集計）、ADR 0111（coding agent の費用の見せ方）、ADR 0119（AI コストは USD のまま）、ADR 0137（Project ごとの許可ランタイム）、ADR 0029（Software factory の deploy 単位）

## 背景

coding agent の費用は ADR 0061 で Run ごとに読めるようになり、Project 予算の閾値通知（ADR 0105・0119）もある。
しかし Work Item 1件に費用がかかりすぎても、新しい Run を断る仕組みがない。止められるのは Team 全体の
`acceptNewRuns` だけで、1件のために Team 全体の agent を止めることになる。

費用は保存時ではなく読み取り時に Run へ割り当てている。usage は member と agent instance の 10 秒 bucket に保存し、
Run の時間帯と instance hash で照合する（ADR 0061）。保存時には Work Item が分からないので、Work Item ごとの
合計を書き込み時に数える counter は置けない。費用は「なるべく安く」が方針なので、新しい table・index は増やさない。

## 決定

1. Team の Agent settings に `workItemCostLimitMicroUsd`（micro USD、1 セント = 10,000 の倍数の正の整数、省略は上限なし）を足す。通貨は USD
   のまま換算しない（ADR 0119）。Team の設定なので保存できる人は今の Agent settings と同じ Team manager。
   Web の Agent settings panel では USD（小数 2 桁まで）で入れる。金額なので、Web の
   `GET /api/teams/:teamId/agent-settings` は設定を保存できる人（`canManage`）にだけこの値を返し、panel も
   読み取り専用のときは欄を出さない。
2. Work Item の費用は、その Work Item の Run を新しい順に最大 1,000 件読み、各 Run に割り当てた usage
   （ADR 0061 と同じ割り当て）の推定費用を足した値とする。Run 一覧の `usageTotal` は 1 Run の usage を
   2,000 bucket（他 instance の行を含めて 10,000 行）で止めて `hasMore` で下限と示すが、ここではその bucket 数で
   止めない。止めると長い Run の新しい usage が数えられず、費用が上限に届いても下回ったままになるため。
   Run の数は query の数を抑えるだけで、読む page の数は抑えない。usage は member の partition に
   `bucketStart#instanceIdHash#model` の順で並ぶので、1 Run の範囲（開始から終了まで。`active` と停滞の Run は
   終わりがない）を読むと、同じ member の他の instance と model の行もすべて読んでから instance で絞る。
   1 か月の範囲は instance と model が1つでも約 150 page、複数なら数百 page になり、API Lambda の 20 秒の
   timeout を超えうる。そこで読み取りを次の2つで抑える。
   - 判定に要るのは「上限以上か」だけなので、足した費用が上限に届いたら、残りの page も Run も読まない。
   - 各 Run の最初の page（Run ごとに1 query）より後の page は、1 回の判定の全 Run を合わせて 20 page までとする。
     1 page は 1 MB（約 1,700 行、1 instance・1 model なら約 4.7 時間分）なので、20 page は 1 instance・1 model なら
     約 4 日分、4 つなら約 1 日分にあたる。1 page 50〜100 ms（推定）として、すべてを順に読んでも 1〜2 秒で済む。
     使い切ったら、そこまでの費用を下限として判定し、ID だけで金額を含まない warning を残す。
   1,000 件を超える古い Run も数えず、下限として扱う。下限が上限に届かなければ Run は始まる。停滞した Run の範囲は
   時間とともに伸びるので、release か take over で Run を閉じれば範囲も閉じる。それまでに止めるには Team の上限を
   下げる。
   読み取りが一時障害で失敗したときは判定を通さず、開始・再開・引き継ぎを retryable な error で失敗させる。
   上限は「超えたら次の Run を断る」ための目安で、動いている Run を途中で止めない。
3. 開始（`start`）・再開（`resume`）・引き継ぎ（`takeOver`）で、Project の runtime 判定（ADR 0137）と同じ
   Public API の application 層に判定を1か所ずつ置く。費用の合計が上限以上なら `AgentRunError`（category `conflict`、
   reason `cost_limit_exceeded`、`409`）で断る。Web には開始 route がなく MCP はこの Public API を呼ぶので、3経路とも
   ここを通る。上限が決まっていない Work Item では Run も usage も読まない。
4. Work Item 1件1行の `work-item-cost-limit#<workItemId>` 行（`entityType = work-item-cost-limit`）を Team partition
   （`<directoryId>#team#<teamId>`）に置く。この行は次を持つ。
   - `limitMicroUsd`: manager がその Work Item だけに決めた上限。あれば Team の上限より優先する。
   - `reachedLimitMicroUsd`・`reachedAt`: 費用が上限に届いたと最後に分かったときの上限と時刻（超過の印）。
   - `projectId`: 印を付けたときの Work Item の Project。Project のない Work Item では持たない。印が効いている
     Work Item を判定したとき（開始・再開・引き継ぎ・report）に Project が変わっていれば、その Project に書き直す。
   - `revision`: manager の上限変更の CAS。
   超過の印は、断ったときと、動いている Run の report のあとに費用が上限に届いていたときに付ける。
   印は「いまの実効上限 ≤ 印の上限」のあいだだけ効くので、manager が上限を上げる（Team でも Work Item でも）と
   行を消さなくても外れる。
5. `GET /api/v1/agent-context` に `costLimitedWorkItemIds`（Team のうち超過の印が効いている Work Item の ID）を足し、
   MCP の `get_next_task` はこれに入る候補を `skipped`（reason `cost_limit_exceeded`）にする。金額は返さない。
   Run の report のあと MCP はこの一覧を読み、自分の Work Item が入っていれば「区切りのよいところで handoff を
   report して Run を終える」と案内する。Public API の report 応答は閉じた schema なので field を足さない。
   一覧は、印の付いた Work Item を1件ずつ読み直し、今の Project を caller が見られる Work Item だけに絞る
   （Run の一覧と同じ）。印に記録した Project は移動のあと次の判定まで古いので、絞り込みには使わない。
   Project のない Work Item は Team を見られる caller に返す。読み直しは印が効いている Work Item の数だけ増える。
6. 印が新しく付いたとき（印がない、または前の印より上限が上がっていたとき）だけ、担当者と manager（Team manager、
   その Work Item の Project の manager）に `agent-run-cost-limit` の通知を送る。通知の event は印と同じ
   transaction で書くので、印 1 つにつき 1 回だけ届く。宛先の読み取りか書き込みが失敗したときは印も付けず、
   判定は「届いた」とし（開始・再開・引き継ぎは断る）、次の判定で印と通知をやり直す。通知と MCP の応答には金額を書かない。
   金額は ADR 0111 の閲覧範囲で Web の Run 一覧から見る。
7. manager（Workspace 管理者、Team manager、Work Item の Project の manager）は、Work Item ごとの上限を上げる・外す
   （Team の上限に戻す）ことができる。route は Web の `GET` / `PUT /api/teams/:teamId/work-items/:workItemId/agent-cost-limit`
   で、Software factory を外した deploy では他の factory route と同じ gate で断る。`PUT` が行の `limitMicroUsd`
   （Team の上限と同じく 1 セント単位）と `revision` を書き、`revision` の CAS、`Idempotency-Key` の receipt、
   audit event を同じ transaction に入れる。印には触れず、上限を費用以下に下げた保存ではその場で印を付ける。
   応答の金額は ADR 0111 の `readAgentRunCostAccess` で見られる人にだけ返す。
8. 判定は fence しない。費用は telemetry が遅れて届くので、判定の瞬間の値もそもそも目安でしかない。Team の上限は
   Agent settings の revision の ConditionCheck（既存）で守られる。Work Item の上限を request 中に下げた場合だけ古い
   判定で1回 Run が始まりうるが、次の Run から断る。
9. Agent Run の整合性検査は、この行を `work-item-cost-limit` として見分け、Team の Agent settings と同じ
   「数えるが検査しない」扱いにする。

## 検討した選択肢

- Run ごとの上限: 1つの Run が長くなるのを止めるには効くが、短い Run を何度も始め直すと止まらない。
  issue の問題は Work Item 1件に費用がかかりすぎることなので Work Item 単位にする。
- 書き込み時に Work Item ごとの counter を持つ: 判定が1回の読み取りで済むが、telemetry の受信時には Work Item が
  分からない（ADR 0061）。受信時に active な Run を探して割り当てると、読み取り時の割り当てと食い違ったときに
  2つの合計ができる。
- Project ごとの上限: Project の予算は既に閾値通知がある（ADR 0105・0119）。Work Item の大きさは Team の
  運用で決まることが多いので、まず Team の設定にする。必要になれば Project の agent policy（ADR 0137）に足す。
- 動いている Run を lease ごと止める: 途中の変更が残り、人が後片付けをすることになる。agent に知らせて区切りで
  終えてもらう方が安全。
- 超過の印を持たず、`get_next_task` のたびに全候補の費用を読む: 候補ごとに Run と usage を読むので重い。
  印なら agent-context は Team の印の行（上限か印のある Work Item ごとに1行）を Query して全 page 読み、
  印が効いている Work Item を caller が見られるか確かめるために1件ずつ読み直すだけで、Run と usage は読まない。
  印がない Work Item も開始時に判定するので、漏れても次の開始で断る。
- 各 Run の範囲を最後の page まで読む: 範囲の長さと member の他の instance の数だけ page が増え、停滞した Run の
  範囲は終わりがないので、開始・再開・引き継ぎと report のたびに読む量が際限なく伸びる。
- page の予算を Run ごとに持つ: 1 回の判定の読み取りが Run の数 × 予算になり、判定全体を抑えない。

## 結果

- 上限を決めた Team では、費用が上限に届いた Work Item で新しい Run が始まらず、MCP が理由を返す。
- 上限がある Team では、開始・再開・引き継ぎと report のたびに Work Item の印の行を1件読む。印が効いていれば
  それで判定し、Run と usage は読み直さない（Work Item の Project が変わっていれば印の行の Project を書き直すだけ）。
  印が効いていなければ Work Item の Run（最大 1,000 件）と各 Run の usage を読む。usage は Run ごとに1 query と、
  全 Run を合わせて最大 20 page の続きを読み、費用が上限に届いたところで止める。
  `agent-context` は Team の印の行を全 page Query し、印が効いている Work Item の数だけ Work Item を読み直す。
  上限がない Team では読み取りは増えない。
- 続きの 20 page を使い切った Work Item は、そこまでの費用を下限として判定するので、上限を超えていても Run が
  始まることがある。長く残った停滞した Run や、同じ member が多くの instance を並べて動かす長い Run で起きる。
  warning が残るので、停滞した Run を release か take over で閉じる。
- 費用は telemetry が届いた分だけなので、上限を少し超えてから止まる。usage の保持期間（400 日）を過ぎた分は
  数えなくなる。
- Public API の error reason が1つ増える。`agent-context` は追加 field なので古い MCP は無視する。
- 更新する文書: `docs/software-factory.md`、`docs/coding-agent-mcp.md`、`docs/notifications.md`、
  `docs/guide/coding-agent.md`、`docs/guide/admin.md`、`CHANGELOG.md`（`## [Unreleased]`）、`contracts/openapi/public-api-v1.json`。
