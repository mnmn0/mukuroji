# 0159. Project が許していない runtime で断られた agent が Work Item ごとに許可を申請し、人の承認で続ける

- 状態: 提案
- 日付: 2026-12-21（2026-12-31 に範囲を runtime だけに絞り、2027-01-02 に承認の期限と承認できる人を決めた）
- 関連: Issue #970, [ADR 0137](0137-project-agent-runtime-policy.md),
  [ADR 0100](0100-completion-gate-manager-override.md), Issue #929

## 背景

agent が Mukuroji に断られる場面は 3 つある。Project が runtime を許していない（`runtime_not_allowed`、ADR 0137）、
Team が新しい Run を止めている（`acceptNewRuns=false`）、完了 Gate の `required` の条件が足りない
（`blocksCompletion`）。どの場合も MCP は「人に伝えて、迂回しない」と agent に返すだけで、人への依頼と判断は
チャットなど Mukuroji の外で行われ、記録に残らない。1 件のために Project の runtime の policy を広げると、
その Project のすべての Work Item で同じ runtime が使えるようになり、戻し忘れも起きる。

発表「haro の現在地と向かう先」（itkq、Remote Agent Battle 2026-12-15）は「拒否で終わらせない」を工夫に挙げていた。
許可のない通信は拒否するが、そのとき申請の方法を返し、エージェントは申請して一時停止し、管理者の承認・拒否の
通知を受けて再開する。リスクの判定にはエージェントが書いた申請の理由を使わない。

## 決定

- **申請できる場面**：`runtime_not_allowed`（Work Item の Project が、agent の runtime を許していない）だけにする。
  - `acceptNewRuns=false` は Team の manager が Team 全体を意図して止めているので、申請の対象にしない。
  - 完了 Gate も対象にしない。ADR 0100 で Gate は agent から迂回させないと決めており、Gate の例外は今も
    Work Item の manager が Web の override で理由付きで通せる。agent は今どおり、足りない条件を人に伝える。
  - どちらも MCP の返す文面は変えない。
- **申請の記録**：Agent Runs table の Team partition に `agent-permission-request#<workItemId>#<requestId>` の行を
  置く。行は、対象の Work Item、申請した member と instance の hash、server が申請のときに判定した事実
  （runtime と Project、判定に使った Project agent policy の revision）、agent のメモ（任意、1,000 文字まで）、
  状態（`pending` / `approved` / `rejected` / `expired`）、判断した人と時刻と理由を持つ。
  同じ Work Item・runtime で `pending` の申請は 1 件だけにし、重ねて申請すると同じ行を返す。
  後で別の種類の申請を足せるよう、行には種類（今は `runtime` だけ）を持たせる。
- **事実は server が決める**：申請の body で agent が渡せるのはメモだけ。runtime は Run の開始と同じく MCP の設定から
  送られる値を使う。申請のときに Project がその runtime を許していれば `409 not_needed` で断る。
- **承認できる人**：Work Item の Project の manager。Team manager と Workspace 管理者も承認できる。Project の runtime の
  policy を保存できる人（ADR 0137）と同じ判定にし、2027-01-02 に Shinji が決めた。service account は承認できない。
  承認と却下には理由を必須にする。
- **承認の範囲**：その Work Item で、その runtime の Run の開始・再開・引き継ぎだけを許す。Project の policy は変えない。
  承認から 7 日で効かなくなり（2027-01-02 に Shinji が決めた）、その前に Work Item が完了・中止になればそこで効かなく
  なる。期限はすでに始まった Run を止めず、新しい開始・再開・引き継ぎだけを断る。7 日が過ぎた後に新しい Run を始めるには、
  agent がもう一度申請する。Run の開始の transaction は承認の行を
  ConditionCheck に入れ、判定から commit までに取り消された承認では始めない。
- **agent からの見え方**：MCP に `request_permission` を足し、Public API の Work Item の sub-resource
  （`POST /v1/work-items/{workItemId}/agent-permission-requests`）を呼ぶ。`get_task` は申請と結果を返す。
  `get_next_task` の `skipped` に `runtime_not_allowed` で出た Work Item でも、承認があれば候補に戻す。
  agent は申請した後は作業を始めずに人に伝え、承認されたら `start_task` で始める。断られたら人に伝えて止まる。
- **人への見せ方**：承認できる人に通知し、Work Item 詳細と Factory board の「判断待ち」に出す。承認の画面は
  server が記録した事実（runtime、Project、Project が今許している runtime）を先に出し、agent のメモは
  「agent が書いた文」として分けて小さく出す。判断の材料は事実で足りるように作る。
- **監査**：`agent-permission.requested`・`approved`・`rejected`・`expired` を audit event に残す。

## 検討した選択肢

- 承認できるのを Project manager だけにする：Team manager と Workspace 管理者は Project の runtime の policy を
  保存できるのに、1 件の承認はできないことになり、範囲が食い違う。却下。
- 承認に期限を付けず、Work Item が完了・中止になるまで効かせる：止まった作業が長く経ってから同じ runtime で
  再開でき、承認した人の判断が古くなる。却下。
- 完了 Gate の申請も入れる：人の承認を挟むので迂回ではないが、Web の override と役割が重なり、ADR 0100 の
  「Gate は agent から迂回させない」と読み違えやすい。2026-12-31 に Shinji が runtime だけで始めると決めた。
  運用で必要になれば、行の種類を足して別の ADR で扱う。
- Project の policy を人が一時的に広げる：Project 全体に効き、戻し忘れが起きる。却下。
- 既存の `blocker` 報告と回答で代える：文面のやり取りは残るが、何を許したかが機械的に決まらず、Run の開始の判定に
  使えない。却下。
- 承認の判断に agent の理由を必須にして使う：agent の文面は入力の出どころが混ざりうる（#930）。事実で判断できる
  ようにし、メモは補足に留める。

## 結果

- runtime で断られた場面の依頼と判断が Mukuroji に残り、許可はその Work Item に限られる。
- Agent Runs table に行の種類が 1 つ増え、Agent Run の整合性検査（`docs/software-factory.md`）に対象を足す。
- MCP の tool と Public API が増えるので `CHANGELOG.md` に記録する。
- 更新が必要な文書：`docs/software-factory.md`、`docs/coding-agent-mcp.md`、`docs/public-api.md`、
  `docs/guide/coding-agent.md`、`docs/guide/pm.md`。
