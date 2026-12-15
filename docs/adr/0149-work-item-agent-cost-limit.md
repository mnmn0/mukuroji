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
   2,000 bucket（他 instance の行を含めて 10,000 行）で止めて `hasMore` で下限と示すが、ここでは止めずに Run の
   範囲を最後の page まで読む。止めると長い Run の新しい usage が数えられず、費用が上限に届いても下回ったままに
   なるため。1 回の判定の読み取りを Run の数で抑えるため、1,000 件を超える古い Run は数えず下限として扱う。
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
6. **後続の PR で実装する（ADR を足した最初の実装には含まず、今は通知を送らない）。**
   印が新しく付いたとき（印がない、または前の印より上限が上がっていたとき）だけ、担当者と manager（Team manager、
   その Work Item の Project の manager）に `agent-run-cost-limit` の通知を送る。通知と MCP の応答には金額を書かない。
   金額は ADR 0111 の閲覧範囲で Web の Run 一覧から見る。
7. **後続の PR で実装する（最初の実装には route がなく、行の `limitMicroUsd`・`revision` を書く経路もない。
   それまで上限を上げられるのは Team の Agent settings だけ）。**
   manager（Workspace 管理者、Team manager、Work Item の Project の manager）は、Work Item ごとの上限を上げる・外す
   （Team の上限に戻す）ことができる。route は Web の `GET` / `PUT /api/teams/:teamId/work-items/:workItemId/agent-cost-limit`
   で、Software factory を外した deploy では他の factory route と同じ gate で断る。応答の金額は ADR 0111 の
   `readAgentRunCostAccess` で見られる人にだけ返す。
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

## 結果

- 上限を決めた Team では、費用が上限に届いた Work Item で新しい Run が始まらず、MCP が理由を返す。
- 上限がある Team では、開始・再開・引き継ぎと report のたびに Work Item の印の行を1件読む。印が効いていれば
  それで判定し、Run と usage は読み直さない（Work Item の Project が変わっていれば印の行の Project を書き直すだけ）。
  印が効いていなければ Work Item の Run（最大 1,000 件）と各 Run の usage を最後の page まで読む。
  `agent-context` は Team の印の行を全 page Query し、印が効いている Work Item の数だけ Work Item を読み直す。
  上限がない Team では読み取りは増えない。
- 費用は telemetry が届いた分だけなので、上限を少し超えてから止まる。usage の保持期間（400 日）を過ぎた分は
  数えなくなる。
- Public API の error reason が1つ増える。`agent-context` は追加 field なので古い MCP は無視する。
- 更新する文書: `docs/software-factory.md`、`docs/coding-agent-mcp.md`、`docs/notifications.md`（決定 6 の実装時）、
  `docs/guide/coding-agent.md`、`CHANGELOG.md`（`## [Unreleased]`）、`contracts/openapi/public-api-v1.json`。
