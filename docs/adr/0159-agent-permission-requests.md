# 0159. 許可や完了 Gate で断られた agent が Work Item ごとに許可を申請し、人の承認で続ける

- 状態: 提案
- 日付: 2026-12-21
- 関連: Issue #970, [ADR 0100](0100-completion-gate-manager-override.md),
  [ADR 0137](0137-project-agent-runtime-policy.md), Issue #929

## 背景

agent が Mukuroji に断られる場面は 3 つある。Project が runtime を許していない（`runtime_not_allowed`、ADR 0137）、
Team が新しい Run を止めている（`acceptNewRuns=false`）、完了 Gate の `required` の条件が足りない
（`blocksCompletion`）。どの場合も MCP は「人に伝えて、迂回しない」と agent に返すだけで、人への依頼と判断は
チャットなど Mukuroji の外で行われ、記録に残らない。人が Project の policy を広げたり Gate を `off` にしたりすると、
その 1 件のために Team や Project 全体の守りが緩む。

発表「haro の現在地と向かう先」（itkq、Remote Agent Battle 2026-12-15）は「拒否で終わらせない」を工夫に挙げていた。
許可のない通信は拒否するが、そのとき申請の方法を返し、エージェントは申請して一時停止し、管理者の承認・拒否の
通知を受けて再開する。リスクの判定にはエージェントが書いた申請の理由を使わない。

## 決定

- **申請できる場面**：`runtime_not_allowed`（Project が runtime を許していない）と、完了 Gate の `required` の条件が
  足りない場面の 2 つ。`acceptNewRuns=false` は Team の manager が Team 全体を意図して止めているので、申請の対象に
  しない（MCP は今どおり人に伝えるよう返す）。
- **申請の記録**：Agent Runs table の Team partition に `agent-permission-request#<workItemId>#<requestId>` の行を
  置く。行は、種類（`runtime` / `completion-gate`）、対象の Work Item、申請した member と instance の hash、
  server が申請のときに判定した事実（`runtime` なら runtime と Project、`completion-gate` なら満たしていない
  条件の ID と、判定に使った Work Item の revision）、agent のメモ（任意、1,000 文字まで）、状態
  （`pending` / `approved` / `rejected` / `expired`）、判断した人と時刻と理由を持つ。
  同じ Work Item・種類・事実で `pending` の申請は 1 件だけにし、重ねて申請すると同じ行を返す。
- **事実は server が決める**：申請の body で agent が渡せるのは種類とメモだけ。runtime は Run の開始と同じく
  MCP の設定から送られる値、条件は server がその場で Gate を評価した結果を記録する。申請のときに断られる状態に
  なっていなければ `409 not_needed` で断る。
- **承認できる人**：`runtime` は Work Item の Project の manager（Team manager・Workspace 管理者を含む、ADR 0137 の
  保存と同じ判定）。`completion-gate` は Work Item の manager（ADR 0100 の override と同じ判定）。service account
  は承認できない。承認と却下には理由を必須にする。
- **承認の範囲**：
  - `runtime`：その Work Item で、その runtime の Run の開始・再開・引き継ぎだけを許す。Project の policy は
    変えない。Work Item が完了・中止になるか、承認から 7 日で効かなくなる。Run の開始の transaction は承認の行を
    ConditionCheck に入れ、判定から commit までに取り消された承認では始めない。
  - `completion-gate`：承認したときに満たしていなかった条件だけを、その Work Item の 1 回の完了について通す。
    完了の遷移は ADR 0100 の override と同じく、通した条件と承認の理由を監査 event と活動履歴に残す。承認の後に
    別の条件が満たされなくなった場合、その条件は通さない。
- **agent からの見え方**：MCP に `request_permission` を足し、Public API の Work Item の sub-resource
  （`POST /v1/work-items/{workItemId}/agent-permission-requests`）を呼ぶ。`get_task` は申請と結果を返す。agent は
  申請した後に `finish_run(paused)` で止まり、承認されたら `resume_task` で続ける。断られたら人に伝えて止まる。
- **人への見せ方**：承認できる人に通知し、Work Item 詳細と Factory board の「判断待ち」に出す。承認の画面は
  server が記録した事実を先に出し、agent のメモは「agent が書いた文」として分けて小さく出す。判断の材料は事実で
  足りるように作る。
- **監査**：`agent-permission.requested`・`approved`・`rejected`・`expired` を audit event に残す。

## 保留（Shinji の判断が要る）

- `completion-gate` の申請を入れるか。ADR 0100 は Gate を agent から迂回させないと決めた。この案は人の承認を
  挟むので迂回ではないが、人が Web で override する今の道と役割が重なる。`runtime` だけで始める選択肢もある。
- `runtime` の承認の期限（7 日）と、Team manager に Project の runtime を承認させてよいか。

## 検討した選択肢

- Project の policy や Gate を人が一時的に緩める：Team・Project 全体に効き、戻し忘れが起きる。却下。
- 既存の `blocker` 報告と回答で代える：文面のやり取りは残るが、何を許したかが機械的に決まらず、Run の開始や完了の
  判定に使えない。却下。
- 承認の判断に agent の理由を必須にして使う：agent の文面は入力の出どころが混ざりうる（#930）。事実で判断できる
  ようにし、メモは補足に留める。

## 結果

- 断られた場面の依頼と判断が Mukuroji に残り、許可はその Work Item に限られる。
- Agent Runs table に行の種類が 1 つ増え、Agent Run の整合性検査（`docs/software-factory.md`）に対象を足す。
- MCP の tool と Public API が増えるので `CHANGELOG.md` に記録する。
- 更新が必要な文書：`docs/software-factory.md`、`docs/coding-agent-mcp.md`、`docs/public-api.md`、
  `docs/guide/coding-agent.md`、`docs/guide/pm.md`。
- 実装は、完了 Gate と MCP の同じ箇所に触れる #937・#950・#953 が入ってから始める。
