# 0137. 任せてよい agent runtime を Project ごとに決め、Agent Run の開始・再開・引き継ぎの transaction で policy の revision を固定する

- 状態: 提案
- 日付: 2026-12-03
- 関連: Issue #872、ADR 0029（Software factory の deploy 単位）、ADR 0052（Software factory を外した deploy）、[docs/software-factory.md](../software-factory.md)「Agent Run の整合性検査と手動修復」、ADR 0111（coding agent の費用の見せ方）

## 背景

Project の「メンバーと権限」では人とエージェントを分けて並べ、エージェントには「任せてよいランタイムを Project ごとに決める」
（`docs/design/ui-redesign-851.md`、#872）。いまは Team の Agent settings（`agent-settings#…`）で Team 全体の受け入れ可否・
Ready ステータス・lease だけを決められ、どの runtime（Claude Code・Codex・Kiro・その他）に任せるかは誰も決められない。
顧客の持ち込み制約（この Project では Codex だけ、この Project では Claude Code だけ）は Project 単位なので、Team 設定では表せない。

Agent Run は Web（履歴・release のみ）、Public API（`/api/v1`）、MCP の3経路から見えるが、開始・再開・引き継ぎを決める場所は
Public API の application 層 1 か所で、MCP はその Public API の HTTP client である（`server/src/app/composition/coding-agent-mcp.ts`）。
禁止を表す場所も1か所にしたい。費用は「なるべく安く」が方針なので、新しい table・index は増やさない。

## 決定

1. policy は Team の Agent settings と同じ AgentRunsTable の Team partition（`<directoryId>#team#<teamId>`）に、
   Project 1件1行で置く。sort key は `project-agent-policy#<projectId>`、`entityType = project-agent-policy`。
   保存は `revision` の CAS（`revision 0` は `attribute_not_exists`）で、同じ Idempotency-Key の再送は Team の Agent settings と
   同じ receipt 行（`project-agent-policy-mutation#<key hash>`）で保存済みの値を返す。policy・receipt・呼び出し元の認可 fence・
   audit event（`project-agent-policy.updated`）を1つの transaction で書く。
2. `allowedRuntimes` は `AGENT_RUN_RUNTIMES` の順に重複なく持ち、**空は「すべて許可」**を表す。許可の集合を空にするのと
   「この Project では agent を使わない」を分けず、使わせないときは Team の `acceptNewRuns` か Project の運用で止める。
3. 読み取りは Project の viewer（Project を見られない caller と Team 外の Project はどちらも 404 にして、Project の存在を
   漏らさない）、保存は Project manager（Team manager・Workspace 管理者を含む）。応答には、その caller が保存できるかを
   保存と同じ判定で解いた `canEdit` を付け、画面は保存が失敗するときだけ読み取り専用になる。
   route は `GET` / `PUT /api/teams/:teamId/projects/:projectId/agent-policy` で、Software factory を外した deploy では
   他の factory route と同じ gate で断る（ADR 0029・0052）。
4. 禁止の判定は Public API の application 層（`createCanonicalPublicAgentRunService`）の開始・再開・引き継ぎに1か所ずつ置く。
   Web には開始 route がなく、MCP はこの Public API を呼ぶので、3経路すべてがこの判定を通る。runtime が許されないときは
   `AgentRunError`（category `forbidden`、reason `runtime_not_allowed`、`403 forbidden`）で断り、MCP は「利用者に伝え、
   runtime を自分で変えない」案内を返す。
5. 判定したあと commit までに manager が policy を狭めても古い判定で run が始まらないよう、読んだ policy の `revision` の
   ConditionCheck を run の transaction の先頭 fence に足す（Team の Agent settings の `createSettingsRevisionChecks` と同じ形）。
   transaction が落ちたときは policy を読み直し、いまも許されないなら `runtime_not_allowed`、revision だけが動いていれば
   「request 中に Project の agent policy が変わった」の conflict にして、再試行の判断を呼び出し元に渡す。
6. 許可の一覧は `GET /api/v1/agent-context` の `projectAllowedRuntimes`（Project ID → runtime、caller が見られる Project の
   うちランタイムを絞っている Project だけ）として `projectBriefs` と同じ形で返し、MCP は `get_configuration` の
   `agentSettings.projectAllowedRuntimes` として見せる。agent が始める前に見分けられるので、無駄な `409` が減る。
7. Agent Run の整合性検査（`docs/software-factory.md`「Agent Run の整合性検査と手動修復」）は Team partition を走査して知らない sort key を
   `AGENT_RUN_ROW_UNRECOGNIZED` に挙げるので、この2種類の行を `project-agent-policy` / `project-agent-policy-mutation` として
   見分け、Team の Agent settings と同じ「数えるが検査しない」扱いにする（evidence の形は変えない）。

## 検討した選択肢

- Team の Agent settings の1 attribute（`projectAllowedRuntimes` map）にする: 読み書きが1回で済み、`agent-context` にそのまま出せる。
  ただし Project manager の保存が Team 設定の `revision` を奪い合い、Team manager の設定変更と衝突する。権限の境界（Project manager が
  Team 設定の行を書く）も崩れるので採らない。
- Planning table の Project 行の attribute にする: Project の設定として自然だが、Agent Run の開始が毎回別 table を読み、
  run の transaction に別 table の ConditionCheck を入れられない（DynamoDB の transaction は table をまたげるが、
  run の commit 経路が Planning table の key 設計に依存する）。
- 判定を transport ごとに置く: 変更が少ないように見えて、Public API・MCP・将来の Web 開始 route で漏れる。
- fence を置かず判定だけにする: 実装は軽いが、policy を狭めた直後に判定済みの run が始まり、manager の操作が守られない。
  policy の revision は保存のたびにしか動かないので、fence の衝突は実運用でほぼ起きない。
- `allowedRuntimes` が空を「禁止」とする: 「すべて許可」を別の flag で表す必要があり、既定値（未保存）と保存済みの空を
  区別しないと誤って全面禁止になる。既定を「すべて許可」に寄せる方が安全側。

## 結果

- Project manager は自分の Project だけで runtime を決められ、Team manager の Agent settings とは別の revision で衝突しない。
- 禁止は `runtime_not_allowed` の1 reason で Web・Public API・MCP に同じ形で出る。Public API の既存 client は
  `errors[].code` を増やされる前提なので互換性は壊れない。`agent-context` は追加 field なので、古い MCP は無視する。
- run の transaction は fence が1つ増える。policy を保存していない Project でも `revision 0` の ConditionCheck が1つ付く
  （`attribute_not_exists`）。run の開始ごとに policy 行の強い整合性の読み取りが1回増える。
- policy を保存した Project が増えると `agent-context` の map が伸びる。Team の Project 数は数十の想定で、応答の上限に
  収まる。伸びるようなら Project ごとの読み取りに変える新しい ADR を作る。
- Web の panel（`ProjectAgentPolicySection`）は Project の「メンバーと権限」tab（`ProjectMembersPage`）に組み込み済みで、
  人のメンバー一覧の下にエージェントの欄として描画する。
- 更新した文書: `docs/software-factory.md`、`docs/guide/coding-agent.md`、`CHANGELOG.md`（`## [Unreleased]`）、`contracts/openapi/public-api-v1.json`。
