# Software factory: ローカル coding agent の Run と Factory board

## 目的と境界

この文書は、mukuroji を Software factory として運用するための正本契約を定義する。
Software factory とは、要求が Work Item として入ってから、Ready 判定、実装、レビュー、
完了までが mukuroji 上の状態として流れ、開発者の手元で動く coding agent（Claude Code、
Codex、Kiro など）が [Coding Agent MCP](coding-agent-mcp.md) を通じて参加し、人は判断点だけに
介在し、作業の証拠が mukuroji に残る状態を指す。

Software factory は deploy 時の任意 module である（CDK context `mukuroji:softwareFactory`、既定は off。
[ADR 0029](adr/0029-software-factory-deploy-switch.md)）。off の deploy では API が Agent Run と Team の agent 設定を
`503 SoftwareFactoryNotDeployed` で断り、Agent Run triage job は動かず、Web は入口を表示しない。Public API の
Work Item の読み書きと本人用 token の発行・再発行・失効は off でも使える。本人用 token は MCP の Workspace profile
（[`docs/coding-agent-mcp.md`](coding-agent-mcp.md)）で Workspace を読むのにも使うためである。

Phase 1 の範囲は次の 5 つである。

1. Agent Run: agent process による Work Item の claim を表す entity と lease
2. 構造化された進捗報告: 検証結果と成果物 link を機械可読に保存する report
3. 仕様と context: 受け入れ条件と Project ごとの agent brief
4. Definition of Ready: agent が着手してよい Work Item の判定
5. Factory board: Run を人の判断単位で並べる Web 画面

次は Phase 1 の非目標とし、方向だけを「後続 Phase」に記す。

- mukuroji が agent process を起動・停止・再起動すること。接続は pull 型を基本とする。例外は
  [GitHub Actions の agent への受け渡し](#github-actions-の-agent-への受け渡し)（ADR 0147）で、mukuroji は
  `repository_dispatch` を送るだけで、process は GitHub Actions が動かし、agent は同じ MCP で pull する。
- lease 切れを理由にした自動再配車、自動完了、自動 cancel。停滞は人が判断する。
- agent の成果物（PR、CI、レビュー結果）を mukuroji 自身が外部 provider から検証する Gate。
  Phase 1 は agent の自己申告を保存し、GitHub adapter 実装後に検証を重ねる。報告された pull request の照会
  （[ADR 0103](adr/0103-verify-reported-pull-requests.md)）と、それを使う完了 Gate の条件
  （[ADR 0146](adr/0146-completion-gate-pull-request-conditions.md)）で入った。
- stage 別 lead time（token / 費用の集計は後に [ADR 0061](adr/0061-agent-token-usage-over-otlp.md) で OpenTelemetry から受け取る形で追加した）。

## 前提

- 接続は既存の stdio MCP とし、MCP process は public API client として動作する。
  AWS credential や DynamoDB への直接アクセスは引き続き不要である。
- MCP client（Claude Code、Codex、Kiro）が共通に依存できるのは tools だけとみなす。
  resources と prompts の対応度は client ごとに異なるため、agent が判断に必要とする情報は
  tool の戻り値に含め、resources は補助とする。
- 同じ Workspace member が複数の runtime を同時に使う。各 agent は同じ `ASSIGNEE_ID` と
  同じ credential で接続しうる。
- process の生死は mukuroji から観測できない。laptop の closed、network 切断、client の
  強制終了は通知されない。
- Work Item の責任者（`assigneeUserId`）は引き続き人間の Workspace member とする。
  agent の runtime と instance は Run に記録し、machine ごとの agent member は作らない。

## 用語

| 用語 | 定義 |
| --- | --- |
| Agent Run | 1 つの agent instance が 1 つの Work Item に対して持つ claim。開始から終了または解放までの区間。 |
| Runtime | agent を動かす client 種別。`claude-code`、`codex`、`kiro`、`other`。 |
| Instance | 同じ credential・同じ assignee の下で agent を区別する安定 ID。machine と runtime ごとに決まる。 |
| Lease | Run が有効とみなされる期限。agent の mutation または heartbeat で延長する。 |
| 停滞（stalled） | lease が切れた `active` Run。保存された状態遷移ではなく read 時に導出する。 |
| Ready | agent が新規に着手してよい Work Item の状態。Team の Agent settings が指す workflow status で表す。 |
| 受け入れ条件 | Work Item が完了とみなされる条件の構造化 list。 |
| Agent brief | Team / Project ごとに agent へ渡す作業前提（repository、規約、検証コマンド、関連 Document）。 |
| Factory board | Team の Run を処理中・判断待ち・停滞・失敗・完了の lane で並べる Web 画面。 |

## Agent Run

### Entity

| Field | Required | Description |
| --- | --- | --- |
| `schemaVersion` | yes | Agent Run contract の schema version。初期値は `1`。 |
| `runId` | yes | `run_` + UUID。server が採番する。 |
| `directoryId` / `directoryTeamId` / `teamId` | yes | Work Item と同じ tenancy key。 |
| `workItemId` | yes | claim 対象の Work Item ID。 |
| `assigneeUserId` | yes | Run 開始時の Work Item 責任者。credential の actor と一致することを server が検証する。 |
| `runtime` | yes | `claude-code`、`codex`、`kiro`、`other`。 |
| `agentName` | yes | 表示用 agent 名。既存 `MUKUROJI_MCP_AGENT_NAME` と同じ制約（最大 64 文字）。 |
| `instanceId` | yes | client が送る opaque な安定 ID の SHA-256 hash。raw 値は保存しない。 |
| `credentialId` | yes | Run を開始した API key / OAuth app の公開 ID。監査用。 |
| `state` | yes | `active` または `finished`。 |
| `outcome` | no | `finished` の理由。`completed`、`paused`、`failed`、`released`、`superseded`。 |
| `startRevision` | yes | claim と同時に適用した Work Item revision。 |
| `startedAt` / `lastHeartbeatAt` / `leaseExpiresAt` | yes | UTC ISO 8601。`leaseExpiresAt = lastHeartbeatAt + leaseMinutes`。 |
| `finishedAt` | no | `finished` になった時刻。 |
| `finishedBy` | no | `agent` または解放した member の公開 ID。 |
| `reportCount` | yes | 保存済み report 数。`0` から単調増加。 |
| `lastReportSummary` | no | 最新 report の種別と先頭 256 文字。board の tile 表示用 projection。 |

Run は 1 つの Work Item に対して同時に 1 つだけ `active` になれる。これは「同じ assignee の
別 instance が、他方の作業中 Work Item を誤って操作しない」ための fence であり、同じ
credential を共有する agent 同士を敵対的に隔離するものではない。`instanceId` は client
申告値であり、同じ credential の trust boundary 内での識別に限る。

### 状態

```text
(なし) --start--> active --finish(completed|paused|failed)--> finished
                 active --release(人)-------------------------> finished(released)
                 active --take over(別 instance, 設定で許可時)--> finished(superseded) + 新 active
finished(paused|completed など) + Work Item が started --resume(同じ assignee)--> 新 active
```

- `active` かつ `leaseExpiresAt < now` を停滞として read 時に導出する。停滞は `state` を変えず、
  scheduler も動かさない。停滞 Run も fence として有効であり、人の解放か、設定で許可された
  take over だけが次の Run を開始できる。
- `active` Run がない `started` の Work Item は、同じ assignee が resume で新しい Run を始められる
  （[止まった Run の再開](#止まった-run-の再開)）。新しい Run は直前の Run の `runId` を
  `resumedFromRunId` として持つ。
- `paused` は agent が自分の意思で作業を中断した終了（レビュー待ちへ移動、blocker で停止、
  ユーザーからの指示）である。Work Item の workflow status は別途 `move_task` で変える。
- `failed` は agent が完了できないと判断した終了である。Work Item の status は変えない。
- `completed` は `complete_task` 成功後に agent が Run を閉じた終了である。Run の終了は
  Work Item の完了を意味せず、その逆も成り立たない。

### Lease

- lease の長さは Team の Agent settings `leaseMinutes`（既定 30、範囲 5〜240）で決める。
  Run の開始時に当時の値を `leaseMinutes` として固定し、設定変更は新しい Run から効く。start は
  読んだ設定の revision（未保存なら設定 row がないこと）を同じ transaction で検査し、開始中に
  保存された設定を取りこぼした Run を確定しない。
- `heartbeat` と Run 配下の mutation（report、`agentRunId` 付き Work Item 更新）は
  `lastHeartbeatAt` を更新する。読み取りは lease を延長しない。lease は `lastHeartbeatAt < now`
  を条件に更新し、遅れて届いた更新で期限を戻さない。
- heartbeat は Run ごとに 10 秒に 1 回まで受け付け、超過分は `429` と `retryAfterSeconds` を返す。
- heartbeat は MCP tool 呼び出しで送るほか、agent の hooks から `mcp.mjs --heartbeat` で送れる
  （[coding-agent-mcp](coding-agent-mcp.md)「hooks からの heartbeat」）。この mode は MCP server と同じ設定と
  instance ID を使い、その instance の `active` Run だけを延長する。account の cache directory に置く stamp で instance ごとに 1 分に 1 回までとし、
  失敗しても終了コード 0 で終える。Claude Code の `PostToolUse` hook の例を示し、Kiro は agent hook に同じ command を指定する。
  Codex は hook 相当の有無を実機で確かめるまで `heartbeat` tool だけとする。hook を使わない長い作業中に
  停滞表示になることは、停滞が「要確認」であって「失敗」ではないことで許容する。

### Work Item mutation との fence

- Run を開始する operation は、Work Item の `started` への遷移（既存 revision CAS）と Run の
  conditional put、`agent-run.started` audit event を 1 つの DynamoDB transaction で確定する。
  片方だけが成功した状態を作らない。
- public API の Work Item 更新（PATCH）と comment 作成は任意の `agentRunId` と
  `agentInstanceId` を受け取る。`agentRunId` が指定された場合、server は Run が `active` で、
  credential の actor が `assigneeUserId` と一致し、Run の `workItemId` が対象と一致することを
  強整合 read で事前検証する。この read は Run を予約しないため、mutation を確定する同じ
  transaction 内でも、Run の `state=active`、対象 `workItemId`、claim row の `runId` が指定
  された Run と一致することを ConditionCheck で再検証する。条件を満たさない場合は mutation を
  行わず、`agent_run_not_active` を返す。lease は commit 後に延長する。`workItemId` が一致しない Run も同じ error で拒否する。
- どちらも指定しない更新（人間の Web 操作、SDK）は、対象 Work Item に `active` Run があっても
  従来どおり成功する。既存の client と SDK は変更不要である。
- MCP は mutation に常に `agentInstanceId` を添え、対象 Work Item と `workItemId` が一致する
  自分の `active` Run がある場合はその `runId` を `agentRunId` として添える。別の Work Item の
  Run は添えない。
- start、および `agentRunId` または `agentInstanceId` を伴う mutation は、対象 Work Item に
  別 instance の `active` Run がある場合に `409 agent_run_conflict` とし、相手 Run の
  `runtime`、`agentName`、`startedAt`、停滞かどうかだけを返す。`instanceId` hash や
  credential は返さない。

### 永続化

新しい `AgentRunsTable` を追加する。key は Work Item と同じ Team partition に揃える。

| Index | Partition key | Sort key | 用途 |
| --- | --- | --- | --- |
| table | `directoryTeamId` | `agent-run#<runId>` | Run の正本 |
| table | `directoryTeamId` | `agent-run-claim#<workItemId>` | Work Item ごとの `active` Run を 1 件に固定する claim row |
| table | `directoryTeamId` | `agent-run-latest#<workItemId>` | Work Item で最後に始まった Run の `runId`。start、take over、resume の transaction で書き、resume と Run 履歴の先頭ページが強整合で読む。index にまだない最新 Run は先頭ページの先頭に足す |
| table | `directoryTeamId` | `agent-run-revoked#<workItemId>#<member と instance の hash>` | 人が解放した、または別 instance が引き継いだ Run の member と instance。fence が強整合で読む |
| table | `directoryTeamId` | `agent-settings-mutation#<key hash>` | Agent settings の保存ごとの receipt。同じ key の再送を判定する |
| table | `directoryTeamId` | `project-agent-policy#<projectId>` | Project ごとに任せてよい agent runtime（ADR 0137）。`revision` の CAS で保存する |
| table | `directoryTeamId` | `project-agent-policy-mutation#<key hash>` | Project agent policy の保存ごとの receipt。同じ key の再送を判定する |
| table | `directoryTeamId` | `agent-dispatch#<dispatchId>` | GitHub Actions の agent への受け渡し（ADR 0147）。`sending` / `dispatched` / `failed` / `exchanged` を持ち、TTL（`usageExpiresAt`）で 1 日後に消える |
| table | `directoryTeamId` | `agent-dispatch-claim#<sha256(workItemId)>` | 受け渡し中の Work Item に 2 件目を送らない claim。`expiresAt`（30 分後）を過ぎれば次の受け渡しが上書きする |
| table | `directoryTeamId` | `work-item-cost-limit#<workItemId>` | Work Item ごとの AI 費用上限と超過の印（ADR 0149）。印は条件付き更新で上にだけ動く |
| table | `directoryTeamId` | `work-item-cost-limit-mutation#<key hash>` | Work Item ごとの AI 費用上限の保存ごとの receipt。同じ key の再送を判定する |
| table | `directoryTeamId` | `work-item-cost-read#<workItemId>` | Work Item の AI 費用の判定と manager の表示が Run ごとにどこまで usage を読んだか（ADR 0149）。`revision` の条件付き更新で書く |
| table | `<directoryId>#workspace` | `agent-defaults` | Workspace の Agent 既定値（ADR 0099）。Team 設定の読み取り時に重ねる |
| table | `<directoryId>#workspace` | `agent-defaults-mutation#<key hash>` | Workspace の Agent 既定値の保存ごとの receipt |
| `WorkItemRunIndex` | `directoryTeamId#<workItemId>` | `<startedAt>#<runId>` | Work Item 詳細の Run 履歴 |
| `ActiveRunIndex`（sparse） | `directoryTeamId` | `<leaseExpiresAt>#<runId>` | board の処理中・停滞一覧。`finished` で key を外す |
| `FinishedRunIndex`（sparse） | `directoryTeamId#failed-run` または `directoryTeamId#finished-run` | `<finishedAt>#<runId>` | board の完了・失敗 lane。Run を閉じる transaction で key を書く。`failed` は別 partition。projection は `runId`・`workItemId`・`outcome`・`finishedAt` |

claim row は `runId` と `instanceId` hash を持ち、start の transaction で「存在しない」条件付き
put、finish / release / take over の transaction で同じ `runId` 条件付き delete または置換を行う。
claim row が残り Run row が `finished` になった不整合は strict reader が fail-closed で `503` とし、
[Agent Run の整合性検査](#agent-run-の整合性検査と手動修復) で定期的に検出する。

revocation row は Run を `released` または `superseded` で閉じる transaction で書き、同じ member と
instance がその Work Item で Run を開始する transaction でだけ削除する。別 instance の Run が開始・
終了しても消えない。Work Item の削除で Run を解放する場合も書く。Work Item ID は削除後に同じ
title から再作成されると再利用されるため、revocation row は解放済み instance が再作成された Work Item を
Run なしで更新しないための tombstone を兼ね、Run row と同じく Work Item の削除後も保持する。
結果整合の `WorkItemRunIndex` は fence の判断に使わない。

Run は Work Item の archive / delete に従う。Work Item を削除または archive する transaction は
`active` Run を `released` として閉じ、claim row を削除する。Retention は Work Item と同じとし、Run だけを
先に消さない。

## 構造化された進捗報告

`report_progress` は人が読む comment を残す現行の役割を保ちつつ、任意の構造化 field を
受け取る。

| Field | Required | Description |
| --- | --- | --- |
| `kind` | no | `progress`（既定）、`blocker`、`verification`、`artifact`、`handoff`。 |
| `message` | yes | 既存どおり最大 3,900 文字。comment 本文になる。 |
| `verifications[]` | no | 最大 20 件。`command`（最大 512 文字）、`status`（`passed`、`failed`、`skipped`）、`summary`（最大 512 文字）。 |
| `artifacts[]` | no | 最大 20 件。`type`（`pull-request`、`branch`、`commit`、`url`）、`url`、`label`（最大 128 文字）。 |
| `changedFileCount` | no | 0 以上の整数。 |

- report は Run に紐づく `AgentRunReport` row と canonical Collaboration の comment を 1 つの
  transaction で保存する。row の sort key は
  `agent-run-report#<workItemId の SHA-256（base64url）>#<createdAt>#<runId>#<sequence>` とし、Work Item の
  report を作成順に強整合の Query 1 回で読めるようにする。Run row の更新は `lastHeartbeatAt` が report
  時刻以下であることも条件にし、report より新しい heartbeat の lease を巻き戻さない。comment 本文は Run に記録した agent 名の
  label（`[agentName]`）と `message` で server が組み立て、構造化 field は本文へ埋め込まず row に
  保存する。Web は comment の横に検証結果と成果物を chip として表示する（Slice 2 の Web 変更）。
- 成果物のうち GitHub の pull request は、Workspace の connector で実在と状態（open / closed / merged、draft、
  check、review）を照会し、Work Item の partition に保存する（ADR 0103）。Team の Agent settings の
  `artifactRepositories` で照会する repository を絞れる。照会できないものは理由付きで未確認として表示する。
- 同じ transaction で Run row の `reportCount` を読み取り時の値で条件付き更新し（report の
  `sequence` になる）、lease を延長し、最新 report の kind と時刻（`lastReportKind`、
  `lastReportAt`）を Run row に残す。後者は Factory board 用で、Public API の Run には返さない。
  claim の保持確認、`agent-run.reported` audit event、idempotency receipt も同じ transaction に入れる。
  comment の ID は audit context から決定的に導出するため、receipt に comment を含められる。
- 並行する別の report が先に確定した場合は、同じ引数と key の再送で次の `sequence` として保存できる
  `503 temporarily_unavailable` を返す。Run が先に終了・解放・引き継ぎされた場合は
  `agent_run_not_active`、別 instance の Run への report は `agent_run_conflict`（pointer
  `/instanceId`）、Work Item の担当者が変わった場合は `agent_run_forbidden` とする。
- agent の finish と Web からの解放は、読み取った Run の `reportCount` と `lastHeartbeatAt` も close の
  条件にする。先に report・heartbeat・lease 延長が確定した場合は close を確定させず、Run を読み直して
  組み立て直す（最大 3 回、超えたら `503 temporarily_unavailable`）。これにより finish の応答と receipt、
  解放の応答は確定した Run row と一致する。Work Item の削除・archive に伴う解放はこの条件を付けない。
- `url` は小文字の `https://` で始まり host を持つもののみ、credential 付き URL（authority 内の `@`）、
  backslash、空白・制御文字を拒否し、最大 2,048 文字とする。presigned URL や token parameter を保存しないよう、query と `=` を
  含む fragment も拒否する（`#discussion_r1` のような anchor は許可する）。違反は `400 validation_failed` と `errors[].code`
  `invalid_artifact_url` で返す。server は URL を取得・解決しない。表示時は既存の rich text safety と
  同じ link 方針に従う。
- verification の `command`・`summary` と artifact の `label` は改行と tab 以外の制御文字を含まない 1 行、
  `message` は改行と tab のみ許可し、いずれも空白だけの値は拒否する。URL と合わせ、これらの pattern は
  contracts の定数として OpenAPI と MCP の tool schema に同じものを公開する。URL は pattern に加えて
  URL として解釈できること（host と port の妥当性）も必要で、server と MCP は contracts の
  `isAgentRunArtifactUrl` で同じ判定を行う。OpenAPI では `format: uri` と説明で示す。
- Web は `GET /api/teams/{teamId}/work-items/{workItemId}/agent-run-reports?limit=`（既定 100 件、
  新しい順）で Work Item を閲覧できる member に report を返す。page の JSON が約 1 MB を超える場合は
  そこで打ち切り（最新の 1 件は必ず含める）、`hasMore: true` を返して Lambda の応答上限に収める。
- `kind=blocker` と `kind=handoff` は Factory board の「判断待ち」lane に出す。status 変更は
  伴わないため、agent は必要に応じて `move_task` を別途呼ぶ。
- `message` だけの `report_progress` は、対象 Work Item と一致する自分の `active` Run がある場合、
  report endpoint を呼び、`AgentRunReport` row と comment を保存して `{ comment, report, run }` を返す。一致する Run がなく、
  対象 Work Item に別 instance の `active` Run もない場合は、従来どおり comment endpoint で comment
  だけを保存して `{ comment }` を返す。別 instance の `active` Run がある場合は、`agentInstanceId` の fence に
  より `409 agent_run_conflict` を返す。
  構造化 field（`verifications`、`artifacts`、`changedFileCount`、または `progress` 以外の `kind`）
  を含む `report_progress` は、一致する Run がなければ何も保存せずに `agent_run_not_active` を返す。
  comment だけを保存して error を返す部分保存はしない。agent は停止して人に確認する。
- MCP は直近 100 件の report key を Work Item ごとに、送った先（Run の report endpoint、または comment
  endpoint とその fence）と一緒に覚える。応答が失われた後の再送は、間に Run が終了・開始しても同じ
  request を送り、server の receipt を再生する。別の Work Item に同じ key を使った場合はその Work Item の
  request として送るため、server が idempotency conflict として拒否する。この記憶は MCP の process 内だけに
  ある。再起動後や 100 件を超えて追い出された後でも再送が同じ endpoint に届くように、送り先は request
  自体からも決まる。
  - `report_progress` に `runId` を付けた report は、常にその Run の report endpoint に送る。Run が終了
    した後でも、同じ `runId` と key の再送は server の receipt を再生する。agent は Run を持つ間、毎回
    `runId` を付ける。
  - Run がない間の通常メッセージは、comment endpoint に instance だけの fence で送る。再起動後の再送が
    後から始まった Run の report endpoint で idempotency conflict になった場合は、同じ comment request を
    1 回だけ送り直し、最初の comment を再生する。
  - Run の間に `runId` を付けずに送った report の再起動後の再送は、Run が終了していれば
    `agent_run_not_active`（構造化 report の場合）、新しい Run が始まっていれば idempotency conflict に
    なる。処理中の同じ request による retryable な conflict では comment endpoint へ送り直さない。どの
    場合も 2 件目を保存することはない。

## 仕様と context

### 受け入れ条件

Canonical Work Item に任意 field `acceptanceCriteria` を追加する。

- 要素は `{ id, text, satisfied }` とし、`text` は最大 1,024 文字、件数は最大 20。
  `id` は Work Item 内で安定し、report や comment から参照できる。
- 空の場合は属性を持たず、schema v2 の strict reader は属性の欠落を「条件なし」として受け入れる。
  schema version は変えない。
- 編集は Work Item の説明と同じ権限と revision CAS に従う。agent は `update_task` で `satisfied`
  を更新できるが、`text` の追加・削除は人だけが行う。agent による `satisfied` 更新は
  `agent-run.reported` と同様に audit event に残す。
- 既存の custom field で同等の情報を持つ Workspace は、Agent settings の
  `acceptanceCriteriaFieldId` で代替 field を指定できる。両方ある場合は canonical field を優先する。

### Agent settings

Team ごとの設定を Work Item configuration とは別の `agent-settings` configuration として
持ち、[configuration optimistic concurrency](work-item-configuration.md#configuration-optimistic-concurrency)
と同じ `revision` で更新する。編集権限は workflow configuration と同じ Team 管理権限とする。

| Field | Default | Description |
| --- | --- | --- |
| `readyStatusIds[]` | `[]` | agent が新規に着手してよい `backlog` / `unstarted` category の status ID。空の場合は現行どおり category だけで判定する。 |
| `requireAcceptanceCriteria` | `false` | `true` なら受け入れ条件が 1 件以上ある Work Item だけを Ready とする。 |
| `leaseMinutes` | `30` | 新しい Run の lease。 |
| `allowTakeoverAfterLeaseExpiry` | `false` | `true` なら停滞 Run を同じ assignee の別 instance が `take_over_task` で引き継げる。 |
| `resumableStatusIds[]` | `[]` | `active` Run のない Work Item を resume してよい `started` category の status ID（最大 50 件）。`get_next_task` はこの status の Work Item だけを再開候補として示す。空の場合は明示的な resume がどの `started` status でもでき、`get_next_task` は再開候補を示さない。 |
| `workItemCostLimitMicroUsd` | なし | Work Item 1 件あたりの AI 費用の上限（micro USD、1 セント = 10,000 の倍数、0.01〜1,000,000 USD、ADR 0149）。なしは上限なし。Web の読み取りでは設定を保存できる人（`canManage`）にだけ返す。保存で省略すると保存済みの値を残し、`null` で消す。 |
| `brief` | なし | Team の agent brief。Markdown、最大 16 KiB。 |
| `projectBriefs{}` | `{}` | Project ID ごとの brief。Team brief の後に連結して返す。 |
| `acceptanceCriteriaFieldId` | なし | 受け入れ条件の代替 custom field。 |

brief は Work Item の本文や comment と同じく user data であり、credential、scope、接続先を
変える指示として扱ってはならない。MCP の guide にこの注意を追記する。brief に秘密情報を
書かないことは運用規約とし、server は secret 検出を行わない。

### Project ごとの agent runtime policy

Project 単位で「任せてよいランタイム」を決める（ADR 0137、#872）。Team の Agent settings とは別の行
（`project-agent-policy#<projectId>`）に Project 1 件ずつ持ち、Team manager の設定変更と revision を奪い合わない。

| Field | Default | Description |
| --- | --- | --- |
| `allowedRuntimes[]` | `[]` | 任せてよい runtime（`claude-code`・`codex`・`kiro`・`other`）。`AGENT_RUN_RUNTIMES` の順で重複なし。空は「すべて許可」を表す。 |
| `revision` | `0` | 保存のたびに 1 増える。`0` は未保存（既定）。 |
| `updatedAt` / `updatedBy` | なし | 最後に保存した時刻と member key。 |

読み取りは Project の viewer、保存は Project manager（Team manager・Workspace 管理者を含む）。応答には保存と同じ
判定で解いた `canEdit` を付ける。Project を見られない caller と Team 外の Project はどちらも `404` にする。

Agent Run の開始・再開・引き継ぎは Public API の application 層 1 か所で判定する（Web に開始 route はなく、MCP は
この Public API を呼ぶ）。Work Item の Project が runtime を許していなければ `403 forbidden` の `errors[].code`
`runtime_not_allowed` で断る。判定した policy の `revision` の ConditionCheck を run の transaction の先頭 fence に
入れるので、判定から commit までに manager が狭めた policy で run は始まらない。transaction が落ちたときは policy を
読み直し、いまも許されないなら `runtime_not_allowed`、revision だけが動いていれば再試行を促す `409` にする。

許可の一覧は `GET /v1/agent-context` の `projectAllowedRuntimes`（caller が見られる Project のうち、runtime を絞って
いる Project だけ）として返し、MCP は `get_configuration` の `agentSettings.projectAllowedRuntimes` に出す。

### Work Item ごとの AI 費用上限

Work Item 1 件に AI の費用がかかりすぎたら、その Work Item で新しい Run を始めない（ADR 0149、#935）。
上限は Team の Agent settings の `workItemCostLimitMicroUsd` に USD のまま持つ（ADR 0119）。上限のない Team では
以下の読み取りを何もしない。

- 費用は Work Item の Run を新しい順に最大 1,000 件読み、各 Run に割り当てた usage（ADR 0061 と同じ割り当て）の
  推定費用を足した値とする。Run 一覧の `usageTotal` と違い、1 Run の usage を 2,000 bucket で止めないので、長い Run の
  新しい usage も数える。1 Run の範囲は「その Run が Work Item を持っていたあいだ」とし、開始から、agent 自身が
  終えた Run は終了まで、agent が終えていない Run は終了と lease 切れの早いほうまでとする（`active`・停滞のまま、
  lease が切れてから release・引き継ぎされた Run は lease 切れまで、lease が切れる前に人が release した Run は
  release まで）。usage は member・instance・時刻でしか絞れないので、終わりのない範囲は
  同じ member・instance の後の Run（別の Work Item のこともある）の usage まで飲み込み、放置された元の Work Item に
  その費用で印が付いてしまうためである。lease は heartbeat と fence された変更のたびに延びるので、動いている Run の
  usage は落とさない。黙ったまま release・引き継ぎで閉じられた Run の lease 切れ以降の分は数えないままになり、
  その Work Item の費用は下限になる。
  member の partition を範囲で Query してから instance で絞るので、同じ member の他の instance と model の行も読む。
  範囲の終わり（exclusive）は「終わりの bucket」と「開始の bucket の次」の大きい方にして、開始と終わりが同じ 10 秒の
  bucket に入る短い Run も数える（ADR 0061 の範囲だと空になり、短い Run をいくら重ねても数えない）。多く数えるのは
  終わりの bucket 1つ分だけで、上限には安全側に倒れる。Run 一覧と分析の割り当ては ADR 0061 の範囲のまま。
  1つの instance が2つの Work Item の Run を lease が切れないうちに並行して持つと、その重なりの費用は両方の
  Work Item に数える（usage は Work Item を持たないので読み取り時には分けられない）。
- 数えるのはその Work Item 自身の Run だけである。どの Work Item の Run かは Run 行が持つ作成世代
  （Run を作るときに強整合で読んだ Work Item の `createdAt` と key。行では `workItemCreatedAt` と `workItemKey`）で決め、
  いまの Work Item の世代と一致する Run だけを数える。Work Item の ID は使い回せるためである。
  世代を `createdAt` だけにしないのは、削除と作成が同じ millisecond に入ると両方の世代が同じ時刻になるためで、
  key だけにしないのは、key ができる前に作られた Work Item が key を持たないためである。key は作成のたびに
  割り当てて使い回さないので、組にすれば同じ millisecond の作り直しも区別でき、key のない Work Item では
  `createdAt` だけで比べる挙動になる。Public API の削除は canonical row をそのまま消し、作成は
  どの経路でも caller の冪等キーか Triage Entry から ID を決める（`web-`・`api-`・`import-`・`triage-`）ので、
  削除のあとに同じ冪等キーで作り直すと同じ ID の別の Work Item ができ、消えた Work Item の Run はその Run 一覧に残る。
  作成と開始は別の Lambda が時刻を付けるので、時刻の前後では世代を決めない（時計がずれると、後継の Run を
  数え落とすか、前任の費用を後継に数える）。一覧も `createdAt` より前に始まった Run で止めず、読む Run の数
  （1,000 件）だけで区切る。ID を使い回した Work Item ではその 1,000 件を消えた Work Item の Run と分け合うので、
  前任の Run が多いと後継の費用はその分の下限になる。超過の印と位置の行もこの世代を持ち、
  世代の違う行は効かない（印の条件付き更新は判定が読んだ世代に対する CAS で、読んだときに印がないか自分の世代なら
  「印がない、または同じ世代で上限が低い」、違う世代なら「世代が読んだままである、または同じ世代で上限が低い」を
  条件にする（後者に「同じ世代で上限が低い」を含めるのは、同じ前任の印を読んだ後継の判定のうち低い上限の方が先に
  書いたときに、高い上限の判定が弾かれて効かない印が残るのを防ぐためである）。作成時刻の前後は
  条件にしないので、作り直しをまたいで時計が戻っても後継は印を置き換えられる。世代の違う印と位置を置き換える
  書き込みと、通知を伴う印すべては、Work Item 行がいまも判定の世代であることを確かめる ConditionCheck を
  同じ `TransactWriteItems` に入れて送るので、判定の最中に作り直された Work Item の印と位置を前任の判定が
  消すことも、その通知が後継の担当者と manager に届くこともない。位置の保存と Project の記録で transaction に
  なるのは世代をまたぐ書き込みだけで、自分の世代へ書くふつうの道は条件付き更新 1 件のままである。印は通知を伴うので
  「印の更新・Work Item の ConditionCheck・通知」の 3 item で送り、数えた時点で終わっていなかった Run があれば
  その ConditionCheck がさらに後ろに付く（終わった Run の費用だけで上限に届いた判定を除く）。通知も世代またぎも Run の ConditionCheck もない印（audit table を設定しない deploy か、知らせる相手がいないときの、終わった Run だけで数えた印や、終わった Run の費用だけで上限に届いた印）だけが条件付き更新 1 件になる）。前の Work Item の
  Run は Run 一覧・分析・Project 予算では今までどおり見える。
- 読む量は Run の数ではなく範囲の長さで増えるので、次のとおり抑える。費用が上限に届いたら、残りの page も Run も
  読まない。各 Run の最初の page より後の page は、1 回の判定の全 Run を合わせて 20 page
  （`WORK_ITEM_AGENT_COST_MAX_FOLLOW_UP_PAGES`、1 page 1 MB）までとする。
- 判定は Run ごとに、次に読み始める bucket の開始、その bucket の途中から読み始めるときは直前まで読んだ行の
  sort key、そこまでに数えた Run の費用を `work-item-cost-read#<workItemId>` 行に残し、次の判定はそこから
  読み進める。位置は、後ろにまだ行がある page の最後の行（どの instance の行でもよい）に置く。sort key は
  bucket 開始で始まるので、その行までと、その bucket より前の bucket の行はすべて読んでいる。残せるのは判定の
  15 分前までに終わった bucket までで（`WORK_ITEM_AGENT_COST_CHECKPOINT_MARGIN_MINUTES`）、それを満たす
  いちばん新しい位置を残す。それより新しい行は毎回読み直す。新しい行には同じ bucket への足し込みや遅れた export がまだ届き、時計が進んだ他の instance は
  最大 5 分先の行を書くため（最後の page が1行のことや、後ろに行がなくても `LastEvaluatedKey` が返ることがあるので、
  page の数では幅にならない）。読み直す行は instance と model の組1つで約 120 行なので、20 page の予算を使い切る
  ことはない。新しい行しかない Run と、1 page に収まり範囲が境目より前に収まらない（終わっていないか終わって間もない）
  Run は残さないので、そうした Run だけの Work Item では行を書かない。
  行は読んだときの `revision` を条件に書くので、並んだ判定の片方は書けずに終わるが、残るのは古い位置だけで
  二重には数えない。位置の bucket が Run の範囲の外（開始の bucket より前か、計算した範囲の終わり（exclusive）
  以後）になった Run は、最初から読み直す。usage の Query は強整合で読む（位置より前の足し込みが読み取りに抜けると取り戻せないため）。
- page の最後の行の bucket が 15 分前の境目「より前」に始まっていれば、位置にその行の sort key を持たせ、次の判定は
  `ExclusiveStartKey` でその key の次から読む（読んだ行は読み直さない）。bucket の途中に位置を置けるのは、その
  bucket への後からの保存が遅れた usage の通し番号を上げ、番号の違う位置が捨てられるからである。境目の bucket
  そのものには key を持たせず、位置をその bucket の開始に置いて読み直す（判定が page を読む最大 1 分前に受信時刻を
  取った export は、その bucket に保存しても番号を上げないため）。これで 1 page より多くの行を持つ bucket も
  1 回の判定が 1 page ずつ進む。sort key は model 名を含んで最大約 470 byte になるので、位置に持たせるのは
  160 byte（`WORK_ITEM_AGENT_COST_CHECKPOINT_MAX_RECORD_KEY_BYTES`）までとし、超える行で切れた bucket では位置を
  bucket の開始に置く。位置1件は Run ID、bucket 開始、費用、遅れた usage の通し番号、sort key で最大約 300 byte
  なので、新しい 1,000 件すべての位置が約 301 KB の1行に収まる。行の保存に失敗しても判定の結果はそのまま使う。
- Run の範囲（終わりは exclusive）がまるごと 15 分前の境目より前にあり、その範囲を最後まで読み切ったら、
  位置をその範囲の終わりに sort key なしで置き、費用をその Run の全額にする。範囲のどの bucket も境目より前なので、
  後からその範囲に入る usage はすべて member の通し番号を上げる。範囲の終わりと一致し sort key を持たない位置だけが
  この「読み切った」位置で、次の判定はその Run の page を1つも読まずに位置の費用を足す。これで usage が 1 page に
  収まる Run ばかりの Work Item も、判定のたびに同じ最初の page を読み直さない。範囲の終わりが動いた Run では
  読み切った位置ではなくなり、その bucket から続きを読むか、位置が範囲の外に出ていれば最初から読み直す。
- 受信側は、受信時刻に 1 分（受信中に始まった判定の分の余裕）を足した時刻の 15 分前までに終わった bucket（処理中の判定も含め、位置が先へ進んでいるかもしれない bucket）に usage を保存する
  transaction で、member の usage partition の `#late-usage-sequence` 行の `lateUsageSequence`（遅れた usage の
  通し番号）に 1 を足す。export receipt と同じ transaction なので、再送された export は番号を上げない（usage の
  bucket は1 transaction に 98 件まで）。`#` は数字より前に並ぶので、usage の範囲の Query には入らない。行は TTL を
  持たない（数え直しで保存済みの番号に戻らないように）。判定は page を読む前に、読む Run の member ごとに番号を
  強整合で読み（行がなければ 0）、位置にそのとき読んだ番号を持たせる。保存済みの位置の番号が今の番号と違えば
  （番号のない位置も）、位置を捨てて Run を最初から読むので、遅れて保存された usage も次の判定で数える。
  期限を過ぎた判定は番号も新しく読まず、送信中の番号の読み取りも打ち切る。番号を読めなかった member の Run は位置も
  usage も使わずに数えている途中とする（番号を 0 とみなして位置を信じない）。
- 20 page を使い切っても上限に届かなければ、上限未満とは決めない。start・resume・take over は
  `503 temporarily_unavailable`（retryable、金額を含まない）で失敗し、再試行のたびに続きから 20 page ずつ読む。
  直近 15 分の行だけで 20 page を超えると、時間がたって位置を残せるようになるまで 503 が続く。sort key が
  160 byte を超える行で page が切れる大きな bucket も、1回の判定で読み切れない限り 503 が続く。
  report のあとの判定は位置を残すだけで、印を付けず report も失敗させない。
- 上限に届いた判定で、終わっていない Run があれば、印を付ける前に Run を一覧し直す。その Run の範囲が縮んでいれば
  （lease より前で終わった、一覧から消えた、開始が変わった。同じ instance の他の Work Item の次の Run の usage まで
  読んだおそれがある）、新しい範囲で 1回だけ足し直し、また縮んだら数えている途中として扱う（印を付けず、
  start・resume・take over は 503）。範囲が伸びただけのとき（heartbeat が lease を延ばした、agent が lease より後に
  終えた）は、短い範囲で数えた費用がすでに上限に届いているので足し直さない。
  一覧し直してから印を書くまでのあいだにも Run は lease より前で閉じられうるので、印は「数えた時点で
  終わっていなかった Run が今も `active` である」ConditionCheck を Run 1件ずつ同じ `TransactWriteItems` に入れて
  書く（印の更新が先頭、通知を送るときと世代をまたぐときの Work Item 行の ConditionCheck がその次、通知と監査の
  書き込みがその次、Run の ConditionCheck はその後ろ）。
  終わった Run 行はもう変わらず、lease は heartbeat で後ろにしか動かないので、`active` なら範囲は数えたときより
  前では終わっていない。条件で弾かれたら印も通知も残らず、数えている途中として扱う（start・resume・take over は 503）。
  終わっていない Run の分まで数えて上限に届いた費用はこの transaction でしか確定しないので、transaction が失敗したか
  待ち時間内に答えなかったときも（条件で弾かれたのかどうかが分からないので）同じく数えている途中として扱い、
  通知も送らない（start・resume・take over は 503）。
  すべての Run が終わっていれば範囲はもう動かず、費用は書き込みの前に確定しているので、印が書けなくても `409` で断る。
  終わった Run の費用だけで上限に届いた判定も同じで、終わっていない Run は一覧し直さず ConditionCheck も付けない
  （終わった Run の行はもう変わらないので、Run が閉じてもその費用は上限を下回らない）。その印は Run を fence しないので、
  書いている最中に Run が閉じても取り消されず、通知もそのまま送られる。
  次の判定が今の範囲で数え直し、それでも上限に届いていれば印を付けて通知する。Work Item は claim を1つしか持たないので
  終わっていない Run は最新の1件だけ（引き継ぎの最中に読んだ一覧でもう1件）で、印・Work Item 行の ConditionCheck・
  通知の 3 件と合わせて transaction の 100 件には収まる
  （`WORK_ITEM_AGENT_COST_MARK_MAX_ACTIVE_RUN_CHECKS` は 97）。
- 新しい 1,000 件より古い Run は数えないので、Run が 1,000 件を超える Work Item では費用は下限になり、下限が上限に
  届かなければ Run は始まる（Run の一覧には読み進める位置がないため 503 にしない）。15 分より遅れて保存された
  usage（受信側は 7 日前まで受け付ける）は member の通し番号を上げるので、次の判定で数える。遅れた usage を出し続ける
  member の Run は毎回最初から読むので、20 page を超える Run があると数え終わるまで 503 が続く。
- 読み取りが一時障害で失敗したときは判定を通さず、start・resume・take over を retryable な error で失敗させる
  （印と位置の行、usage、最新 Run の行、Work Item の Run 一覧の読み取りでは `503 temporarily_unavailable`）。
  位置の保存、印と通知の書き込み、印の行の Project の書き直しの失敗は 503 にしない。集計し終えて上限未満なら
  `under`、未読が残るなら `counting`、上限に届いていれば印と通知が書けたかに関わらず `409` で、失敗は warning に
  残すだけである（「担当者への通知」）。ただし終わった Run の費用だけでは上限に届かず、終わっていない Run の分まで
  数えて届いた費用は印の transaction が運ぶ
  ConditionCheck でしか確定しないので、その transaction が失敗したか待ちきれなければ `counting` で 503 にする
  （上の印の項目）。位置が書けていなければ
  次の判定が同じところから読み直す（上の「行の保存に失敗しても判定の結果はそのまま使う」）。
  bucket の開始が 10 秒の境目にない usage 行は、位置に残しても次の判定が読めない壊れた行なので、読み飛ばさず
  同じ 503 で fail-closed にする。
- start・resume・take over は、runtime の判定（ADR 0137）と同じ Public API の application 層で、費用が上限以上なら
  `409 conflict` の `errors[].code` `cost_limit_exceeded`（pointer `/workItemId`）で断る。判定は fence しない。
  Team の上限は設定 row の revision の ConditionCheck で守られる。費用を数える読み取りは 10 秒
  （`WORK_ITEM_AGENT_COST_START_CHECK_TIMEOUT_MS`）で区切る。20 page の予算は各 Run の最初の page と Run の一覧を
  含まず、Run が 1,000 件あるとその最初の page だけで 5〜10 秒（推定）かかるので、Lambda の 20 秒の timeout で
  何も答えず位置も残さないより、期限で 503 を返して読んだ分の位置を残す。1 page に収まる Run も、終わっていて
  範囲が境目より前なら読み切った位置を残すので、再試行のたびに読む Run が減り、数回で判定が出る。
  期限は最初の読み取り（最新 Run の行）より前に始め、費用を数えるために送るすべての読み取り（最新 Run の行、上限と印の行、Run の一覧の
  索引 Query と各 page の Run の強整合の `BatchGetItem`、位置の行、member の通し番号、usage の page）に渡して、
  AWS SDK の `abortSignal` で送信中の request も打ち切る。打ち切られた読み取りは期限の reason を投げ、判定は 500 ではなく
  数えている途中として 503 にする（打ち切りは一時障害の判定より先に見る）。期限は reason を付けずに `abort()` する
  `AbortController` で作る。`AbortSignal.timeout` の `TimeoutError` は SDK の中断 error の `cause` として一時障害と
  みなされ、打ち切った読み取りごとに 3 attempt まで再試行されて、container 共有の再試行 quota 500 を 20 ずつ減らす
  （並列 10 の判定 3 回で 0 になる）。位置の保存と印の書き込みには期限を渡さず（送信中に打ち切ると書けたかどうかが
  分からなくなるため）、代わりに 1 件ごとに 2 秒（`WORK_ITEM_AGENT_COST_CHECK_WRITE_TIMEOUT_MS`）と、判定1回の
  合計予算（予算を始めた時点から「読み取りの期限 + 書き込み1件分の待ち」＝ start は 12 秒、report のあとは 7 秒）の
  残りのうち短い方だけ待つ。新しく印を付けるときの通知の宛先の読み取りも期限の外だが、印の書き込みと同じ 1 つの
  待ちの中で待つ。効いている印が残している通知のやり直しも、その宛先の読み取りごと 1 つの待ちの中で待つ。
  Work Item 行への ConditionCheck を入れる書き込み（通知を伴う印、印が残した通知のやり直し、世代の違う行へ書く
  書き込み）は、その ConditionCheck を同じ transaction に入れて送るので、
  確かめのための読み直しはなく、待ちも予算も書き込み 1 件分のままである。1 回の判定の
  書き込みは最大 3 件（位置の保存 2 件と、宛先の読み取りを含む印 1 件。印が既に効いている判定は Run を読み直さない
  ので、Project の書き直しと通知のやり直しの最大 2 件）だが、合計予算により判定が期限に足すのは
  1 件分だけになる。start・resume・take over は期限を自分のすべての読み取りに渡し、書き込みも同じ
  予算の終わりを共有するので、判定そのものが最初の読み取りから 12 秒で終わる。この 12 秒は判定だけの上限で、
  判定の前の認可と Work Item・settings の読み取りも、判定の後の Run の読み取りと commit も含まないので、
  request 全体が MCP の 15 秒（Lambda は 20 秒）に収まる保証ではない。判定の前後の処理が速い request なら、
  判定が予算を使い切っても MCP の 15 秒に約 3 秒が残る。位置の保存を待ちきれなくても判定は読んだ費用のまま変えず（上限未満なら通し、
  数えている途中なら 503。書けていなければ次の判定が同じところから読み直す）、印を
  待ちきれなければ、すべての Run が終わっているか、終わった Run の費用だけで上限に届いていれば、費用は上限に
  届いたままなので `409` で断り、終わっていない Run の分まで数えて届いた費用は印の transaction でしか確定しないので
  `counting` として 503 で断る（確かめられた書き込みだけを「新しく付いた印」とする）。
  待つのをやめた書き込みは送られたままで、どれも条件付きなので後から届いても同じ行に収束する。印と通知は
  1 つの TransactWrite なので、待ったあとに届いても通知は 1 回だけ。期限の近くで上限に届いた 409 は、この
  待ちのぶんだけ期限より遅れて返ることがある。Run の一覧自体は索引の page 10 回と
  page ごとに 1 回の `BatchGetItem`（100 件の key、`ConsistentRead`）10 回、最初の page の最新 Run の読み取り 2 回の
  合計 22 request で 1〜2 秒（推定）なので期限に収まる。1 件ずつ並列 10 で読み直すと 100 回の往復で 5〜11 秒（推定）に
  なり、上限に近い Work Item は一覧だけで期限を使い切る。一覧できた Run だけ読んで位置を残す案は
  採らない（費用は全 Run の合計なので、全部を一覧できない判定は上限未満と決められず、次の判定も最新の Run から
  一覧し直す）。
  数えた Run より後に Run が作られていないことは commit まで確かめる。start は Work Item の revision、take over は
  停滞した Run の claim が条件なので別の Run を挟めない。resume は Work Item の revision を上げないので、費用を
  数える前に最新 Run の行を読み、commit をその Run で条件づけて、判定のあとに始まって終わった Run を最新として
  受け入れない（`409 conflict`「request 中に別の Run が始まった」）。数えた Run の範囲が伸びていないことも resume は
  確かめる。終わっていない Run の範囲はそのときの lease で終わるので、agent が lease より後の時刻で自分で閉じると
  範囲がそこまで伸び、判定が読まなかった保存済みの usage が入る。判定は数えた範囲の終わりも返し、resume は
  たどる Run を読み直してより後で終わっていれば `409 conflict`「request 中に lease より後で閉じられた」で断る
  （再試行の判定はその Run を終了まで数える）。終わった Run の範囲はもう動かない（close も heartbeat も `active` を
  条件にする）ので commit に Run の条件は足さない。start は active な Run があれば判定より前の claim の読み取りで
  断り、take over は取り上げる Run が commit まで `active` で claim を持つことが条件で、その Run の範囲は lease で
  終わったままなので、どちらも範囲は伸びない。
- Work Item 1 件 1 行の `work-item-cost-limit#<workItemId>` 行に、断ったときと report のあとに費用が上限に
  届いていたときに超過の印（`reachedLimitMicroUsd`・`reachedAt`）を付ける。印は条件付き更新で上にだけ動き、
  新しく付いたかどうかを返す。report のあとの判定が失敗しても report は失敗させず、金額なしの warning だけを残す。
  report の応答がこの判定を書き込みも含めて待つのは 5 秒（`WORK_ITEM_AGENT_COST_REPORT_CHECK_TIMEOUT_MS`）までで、期限を過ぎた
  判定は次の page を新しく読みにいかず、費用を数える送信中の読み取りも start と同じ仕組みで打ち切り、上限未満のままの費用からは
  印を付けない（通知もしない。打ち切りは失敗の warning に残さず、期限の warning だけを残す）。期限より前に数えた
  費用が上限に届いていれば、印とその通知、位置が応答のあとに書かれることがある。合計予算の 7 秒が区切るのは
  この書き込みの待ちだけで、判定全体ではない。
  同じキーの report の再送は、Run がまだ `active` で、caller が今その Run に新しい report を送れる
  （Work Item の今の担当者である）なら同じ判定（印と通知を含む）をやり直す。担当を外れた元担当者は保存済みの
  応答だけを受け取り、再送で印を付けることも通知することもできない。再送は Run を読んでから Work Item を
  読むので、そのあいだに Work Item が同じ ID で作り直されていれば、Run の世代と読んだ Work Item の世代が食い違う。
  その場合も保存済みの応答は返すが、判定はやり直さない（Run は消えた Work Item のもので、後継はその Run を
  持たないので、後継の担当者と manager にも通知は行かない）。やり直す再送は上限のない Team でも
  Agent settings を読む（上限の有無はそれでしか分からない）。`getSettings` は Team の設定行と Workspace 既定の行を
  並列に強整合で読むので、読み取りは1件ではなく2件である。この読み取りは期限を張ってから始めるが、
  読み取り自体に期限は渡っていない（`getSettings` は `abortSignal` を取らない）ので、遅ければ判定は 5 秒の期限も
  7 秒の合計予算も過ぎてから、打ち切られた期限の下で何も読まずに終わる。応答が待つのは 5 秒までで変わらない。
- 印は「いまの実効上限 ≤ 印の上限」かつ「印の世代 = いまの Work Item の世代」のあいだだけ
  効く。Work Item に上限がなければ Team manager が Team の上限を上げると、Work Item に上限があれば manager が
  その上限を上げると、行を消さなくても外れる。Work Item を同じ ID で作り直したときも外れる。
  印が効いている Work Item は Run を読み直さずに断り、Project が変わっていれば印の行の `projectId` だけを書き直し、
  印が通知を残していればその通知を送る（下の「印が新しく付いたとき」）。
  この書き直しは「印の上限が読んだときのまま」「世代が読んだときのまま」かつ
  「`projectId` が読んだときのまま（なければ `attribute_not_exists`）」を条件にする。書き込みには期限がなく、
  判定が待つのをやめた後も送られたままなので、条件がないと、移動前の
  Project を持つ遅れた書き込みが、後の判定が書いた移動後の Project を上書きしうるためである。条件で弾かれた
  書き込みは何も書かず、判定は印のとおり `409` で断る（error にはしない）。
- 印が新しく付いたとき（印がない、前の印より上限が上がっていた、または削除された Work Item の印を同じ ID の後継が置き換えたとき）だけ、担当者と manager に
  `agent-run-cost-limit` を通知する（「担当者への通知」）。断る経路（start・resume・take over）、report のあとの
  判定とその再送、manager の保存のあとの判定のどれでも同じ。数えている途中の判定や、期限を過ぎて上限未満のまま止まった判定は印を付けないので
  通知もせず、読み進めた判定が上限に届いて印を付けたときに 1 回だけ通知する。印と通知は 1 つの TransactWrite なので、
  判定が待つのをやめた印が後から届いても、通知は 1 回だけ。その TransactWrite には Work Item 行の世代の
  ConditionCheck も必ず入るので、判定の最中に同じ ID で作り直された Work Item の担当者と manager には届かない
  （投影は Work Item が在ることと今の Project しか見ず、世代は見ない）。
  宛先を読めなかったときは、知らせられるかどうかで Work Item が上限に達したかを決めないため、印だけを付けて
  行に「通知がまだ残っている」印（`announcementPending`）を書く。効いている印を次に読んだもの（断られる
  start・resume・take over、report のあとの判定、または下の `costLimitedWorkItemIds` の一覧）が宛先を読み直し、
  通知とその field を消す条件付き更新を
  同じ TransactWrite で書くので、通知は 1 回だけ届く。条件は「通知が残っていること」と「印の上限・`reachedAt`・
  世代が読んだときのまま」で、通知の idempotency key も印の `reachedAt` から決めるので、やり直しが 2 件目の
  event になることはない。この TransactWrite にも Work Item 行の世代の ConditionCheck が入る。
  やり直しが失敗しても判定は印のとおり `409` で断り、金額なしの warning だけを残して次の判定か次の一覧が
  また試す。
  印を上げた・置き換えた判定はこの field を消す。manager が印の上限より上に上限を上げると、その印は効かなく
  なるので通知も出ない（同じ上限以下へ戻すと、また効く印の通知として届く）。
  その TransactWrite は上限の revision を条件にしないので、数えているあいだに manager が上限を上げると、
  上げる前の上限についての通知が後から届くことがある。印は上がった上限のもとでは効かないので Run は止まらず、
  食い違うのは通知の文面だけである（ADR 0149 の「結果」）。
- `GET /v1/agent-context` の `costLimitedWorkItemIds` に印が効いている Work Item の ID を返す。金額は返さない。
  一覧は Run の一覧と同じく、印の付いた Work Item を読み直して今の Project で絞り、caller が見られる Project の
  Work Item だけを返す（印に記録した Project では絞らない）。Project のない Work Item は Team を見られる caller に返す。
  同じ読み直しで `createdAt` と key も見て、印の世代と一致する Work Item だけを返す（一致しなければ、
  印は同じ ID を取る前に削除された Work Item のものなので返さない）。
  MCP の `get_next_task` はこれに入る候補を `skipped`（`cost_limit_exceeded`）にし、Run の report のあとに
  自分のタスクが入っていて Run がまだ `active` なら、結果の `costLimitNotice` で handoff を report して Run を終えるよう
  案内する（best-effort）。Run を読み直せないときは案内しない。MCP 側のこの読み取り（一覧と Run の読み直しの
  両方を合わせて）は 3 秒で区切り、超えたら送信中の request も打ち切って案内なしで report の結果を返す
  （report は保存済みなので、上限のない Team や古い server でも保存の確認を待たせない）。印の行や印の付いた Work Item の Project の読み取りが
  どんな理由で失敗しても、3秒の期限を過ぎても、一覧を空にして `agent-context` を返す（開始・再開・引き継ぎは
  自分で判定するので、候補選定だけが遅れて分かる。保持中の Run や別 Team の候補選定は止めない）。一覧は最大
  1,000 件で切り、さらに応答全体（UTF-8 の JSON）が MCP が読む上限（2 MiB）から 64 KiB を残した大きさに収まる分だけを
  載せる（一覧以外の部分は削らない）。
  この一覧は、効いている印のうち通知を残しているもの（`announcementPending`）のやり直しもする。印が付いた
  Work Item は `get_next_task` が飛ばし、Run の最後の report で印が付いたときはその Run はもう終わっていて
  report も来ず、Work Item ごとの上限の `GET`（下）は読むだけなので、判定だけに任せると一時的な失敗 1 回で
  通知が永久に残るからである。一覧は Team の印の行を全件読み、
  印の付いた Work Item を認可して読み直すので、宛先に要る「今の Project と担当者」はその読み直しのまま使う。
  送るのは caller に認可した Work Item についてだけで、1 回の一覧あたり 2 件まで（残りはあとの一覧が送る）。
  候補は、一覧が認可した印と、1,000 件の上限の先の印のうち、通知を残しているもの全部で、一覧ごとに無作為な位置から
  順に選ぶ。送信が失敗し続ける印があっても、ほかの印の通知を止め続けない。上限の先の印は、順番が来たものだけを
  答えが決まったあとに読み直して認可し、その印自身の認可が通った時点で送り始める。
  一覧が認可済みの印は、読み直し中の前の印の分を除いても 2 件の枠に空きがあれば、読み直しを待たずに送る
  （ID は一覧に載せず、その読み取りは一覧の答えに響かない）。
  一覧の答えが決まったあとに送り、全件まとめて一覧を始めてから 1.5 秒（一覧自身の 3 秒の予算の半分）までだけ
  待つので、一覧の答えも latency の上限も変わらない。答えが早く決まった一覧は待つ分だけ応答が遅れ、report の
  案内を1回逃しうるが、次の report がまた出す。失敗は金額なしの warning だけを残して次の一覧か次の判定がまた試す。
  caller が Project を閲覧できない Work Item は一覧に出ないので、その印のやり直しもしない。
- 動いている Run は止めない。費用は telemetry が届いた分だけなので、上限を少し超えてから止まる。
- 行の `limitMicroUsd` は manager が Work Item だけに決めた上限で、Team の上限より優先する。Team の上限と同じく
  1 セント単位（10,000 の倍数、0.01〜1,000,000 USD）で、ほかの値は `400`（pointer `/limitMicroUsd`）。Team に上限が
  あるときだけ効くので、Team に上限がないときは Work Item の上限の保存を `409`（pointer `/limitMicroUsd`）で断る
  （外す保存は受け付ける）。断るのはまだ commit しうる保存だけで、同じ `Idempotency-Key` ですでに commit した
  保存の再送は、Team の上限が消えたあとに届いても断らずに受け付け、そのときの行の状態を返す（Work Item が
  作り直されたあとの再送は、下のとおり保存の結果を返す）。receipt は Work Item と Team の settings のあとに読むので、
  再送の処理中に最初の送信が commit し、続けて Team の上限が消えても同じである。
  保存できるのは Workspace 管理者、Team manager（Enterprise の `teams.manage` を含む）、
  Work Item の Project の manager で、判定は Run の費用の閲覧範囲（ADR 0111 の `readAgentRunCostAccess`）と同じ。
  Project のない Work Item は Project の manager では保存できない。
- 保存は `PUT /api/teams/{teamId}/work-items/{workItemId}/agent-cost-limit` の body
  `{ expectedRevision, expectedWorkItemGeneration, limitMicroUsd }`（`null` で外して Team の上限に戻す）で、行の
  `revision` の CAS で守る。`expectedWorkItemGeneration` は `GET` が返した `workItemGeneration`（Work Item の `createdAt` と
  key）で、`PUT` が読んだ Work Item の世代と違えば、何も書かずに `409` で断る。ただし同じ `Idempotency-Key` で同じ変更
  （世代を含む）をすでに commit していれば、前任への保存の再送なので、何も書かずにその保存の結果だけを
  返す（`{ workItemReplaced: true, workItemId, workItemGeneration, revision, limitMicroUsd }`。世代は前任のもので、外した保存の
  `limitMicroUsd` は `null`。前任の印と費用は、見る権限を確かめていないので返さない）。`PUT` が Work Item を読んだあとに
  削除されたり作り直されたりしたときも、保存のあとに行の `revision` に関わらず Work Item を強整合で読み直して世代を確かめ、
  同じ形で返す（Work Item が後継なしで削除されて見つからないときも同じ）。この読み直しがほかの理由で失敗したときは、保存は
  commit 済みなので、元の status に関わらず `503 temporarily_unavailable` にし、同じ key で再送できる。読み直した Work Item が呼び出した人の管理しない
  Project へ移っていれば、保存の成功を `amounts` なし・`canManage: false` で返す。上限の行は世代を持たず、同じ ID で
  作り直しても `revision` が変わらないので、これがないと、削除された Work Item の画面で入れた額が後継に付く。
  印だけの行と行のない Work Item は revision 0。保存は manager の項目（`limitMicroUsd`・`revision`・`updatedAt`・
  `updatedBy`）だけを書き、印には触れない。`Idempotency-Key` 由来の receipt row
  （`work-item-cost-limit-mutation#<key hash>`）、caller の membership と Enterprise 制御の ConditionCheck、Work Item が
  認可時の Project と作成世代（`createdAt` と key）のままであることの ConditionCheck、Team 行と、Project のある Work Item
  ではその Project 行がアーカイブされていないことの ConditionCheck（archive された Team・Project の Work Item には上限を
  保存できないが、Work Item 行も membership も archive を写さないため。行は強整合で読んでから条件にするので、
  この強整合の読み取りより前に確定したアーカイブは、結果整合の認可の読み取りが見落としたものも認可のあとのものも
  `404` で断り、読み取りのあと commit までに確定したアーカイブは transaction を取り消して `409` になる。`404` の body には
  `TeamNotFound` か `ProjectNotFound` の code を付け、見られなくなった Work Item の `404` と client が区別できるように
  する。その読み取りが throttling・timeout・service の内部エラーで失敗したときは再試行できる `503`
  （`temporarily_unavailable`）にする。Project のない Work Item は Team 行だけ）、上限を設定する保存では
  読んだ Team の Agent settings の revision の ConditionCheck（Work Item の上限は Team の上限があるときだけ効くので、
  読んだあとに Team の上限が消えた保存は効かない上限と receipt を残さずに断る。外す保存には付けない）、
  audit event `work-item-cost-limit.updated`（変更前後の
  `limitMicroUsd`）を同じ transaction で書く。receipt は世代も持ち、同じ key と同じ値（世代を含む）の再送は
  今の行（Work Item が作り直されていれば、上のとおり保存の結果）を返し、別の値での再利用は `409`。
  ConditionCheck が落ちたときも `409` で、client は読み直してから保存し直す。
  transaction と receipt の読み取りが一時障害で失敗したときは `503 temporarily_unavailable` で、同じ key で再送できる。
  ConditionCheck などが落ちても、上限の行か receipt が別の transaction と競合していれば、同じ保存の最初の送信が
  commit している途中かもしれないので、`409` ではなくこの `503` にする。
  保存のあとは開始前と同じ判定をし、上限を費用以下に下げたときはその場で印を付ける（通知も同じく1回）。この判定に
  失敗しても保存は成功のままで、次の開始・再開・引き継ぎ・report で印を付ける。判定が数えている途中なら、report
  のあとと同じく位置を残すだけで印も通知もなく、保存は成功させて今の印のとおりに `limited` を返す。
  判定はすでに読んでいる Work Item の `createdAt` と key を世代として使うので、印は同じ ID の前任の印を上へ
  動かさずに置き換え、費用もこの Work Item 自身の Run と位置だけを数える。`limitMicroUsd` は世代を持たないので、
  Work Item を同じ ID で作り直しても残る（保存自体は世代の項目を書かない）。
- `GET` は Work Item を見られる人（Run の一覧と同じく Workspace の guest を含む）に、上限が効いているか（`hasLimit`）、印が効いているか（`limited`）、保存できるか
  （`canManage`）、保存に使う `revision` と `workItemGeneration` を返す。`canManage` は `PUT` の route と同じく、Enterprise の role が決める
  人には Work Item の Project（Project のない Work Item では Team）での `work-items.write` も求める。見られない Work Item は `404`。金額を見られない人にも、上限の行を読んだあとで Work Item を強整合で
  読み直し、世代か Project が認可したときと違えば、後継の上限（と前任の印を後継の上限と比べた到達状態）を前任のものとして返さないよう、再試行できる `503`（`temporarily_unavailable`）で答える（読み直しで見られなくなっていれば `404`）。金額（Team の上限、Work Item の上限、
  実効上限、費用）は `amounts` に入れ、保存できる範囲の人（`readAgentRunCostAccess` で Work Item の Project を
  管理する人）にだけ返す。費用は上限が効いているときだけ読む。表示する費用は上限で読み止めず、判定と同じく
  `work-item-cost-read` 行の位置から続きの page の予算まで読み、進めた位置を判定と同じ規則（15 分前までに終わった
  bucket）で同じ行に残す。行は `revision` の条件付き更新で書くので、表示と判定が並んでも二重には数えず、次の表示と
  判定はそこから読み進める。表示は判定ではないので、予算を使い切っても `503` にせず、そこまでの費用を返す。
  新しい 1,000 件より古い Run があるときか、page の予算を使い切って読み終えていないときは、`spentIsLowerBound` を
  `true` にして費用が下限であることを返す。表示は印を付けず、通知もしない。`PUT` の応答の費用も同じ読み方で、
  保存のあとの判定が残した位置から読む。`limited` も費用も `GET`・`PUT` が読んだ Work Item の世代（`createdAt` と
  key）だけで決まるので、同じ ID で作り直した Work Item に前任の印も前任の Run の費用も出ない。
- Web の Work Item ページは、Run 欄の **AI 費用の上限** にこの `GET` を表示する。印が効いていれば誰にでも止まっている
  ことを示し、金額は `amounts` があるときだけ出す。`spentIsLowerBound` が `true` なら費用を「以上」と出す。
  `canManage` の人には Work Item の上限の入力と「Team の上限に戻す」（`limitMicroUsd: null`）を出す。Team に上限が
  ないときは入力を出さず、Team の Agent settings で設定するよう案内する。上限を設定する保存が `409` で断られ、
  読み直すと Team に上限がなかったときだけ、Team の上限がないことを理由として出す。それ以外の `409`（外す保存を
  含む）は、編集を始めたときに読んだ上限の revision か Work Item の作成世代、または保存中に呼び出した人の権限・Work Item の Project や
  作成世代・Work Item の Team や Project のアーカイブ・（上限を設定する保存では）Team の Agent settings の revision の
  どれかが変わったことを表すので、読み直してから、変わったことを出し確かめて保存し直すよう求める。
  保存が `404` で断られたときは、code が `TeamNotFound` か `ProjectNotFound` なら Work Item の Team か Project が
  アーカイブされたことを理由として出し、再読み込みを促さない。読み直しても保存できるようにはならないためで、Project の
  アーカイブでは、Project を越えて Work Item を見られるシステム管理者には同じ値と `canManage: true` が返り、Team の
  アーカイブでは、読み取りがシステム管理者を含む全員に `404`（`TeamNotFound`）で断られる。入力した額はそのまま残して、
  アーカイブから復元されたあとに同じ額で保存し直せるようにする。ほかの `404` は Work Item を見られなくなったことと
  して扱い、ページの再読み込みを促す。Workspace 管理者や Team・Project の manager の権限は active な Project に
  限られるので、Project のアーカイブを読み取りが知ったあとの保存は `403` から `not_found` になり、こちらに入る。
  ただし直前の保存がアーカイブを理由に断られていれば、続く保存と読み直しの `404` も同じアーカイブによるものとして扱う。
  編集を始めたときの `revision` と `workItemGeneration` は、30 秒ごとの読み直しで値が変わっても入力と一緒に持ち続けて
  保存に付ける。詳細を表示中の Work Item の `createdAt` と key が `workItemGeneration` と違うあいだは、入力・保存・
  「Team の上限に戻す」を出さない。止まっていることも費用も上限も、`canManage` でない人を含めて誰にも出さず、代わりに
  表示していないことを示してページの再読み込みを求める。詳細とこの `GET` は別々に読むので、前任の詳細で後継の状態を
  前任のものと取り違えたり、後継の上限を編集したりできてしまうためである。下の結果が分からない保存の2つのボタンは出す。
  保存中とその2つのボタンを出しているあいだは、再読み込みすると保存を確かめられなくなるので、再読み込みは求めない。
  入力中に `workItemGeneration` が変わり、詳細も後継に替わったときは、入力した額を捨てて表示中の上限からの編集に戻し、
  捨てたことを知らせる（Team の上限も外されて入力が出ないときも知らせる）。前任の世代を付けた保存は必ず `409` になるためである。
  読み直しがアーカイブを理由に断られたときは、入力を出している人には再読み込みのボタンを出さず、復元したあとに保存する
  よう案内する。入力のない人には、復元したあとに再読み込みするよう案内してボタンを残す。ほかの失敗ではボタンを出す。
  ただし、保存中か結果が分からない保存があって入力を出していないときは、再読み込みすると保存を確かめられなくなるので、
  再読み込みしないよう伝え、復元したあとに「保存を確かめる」を押すよう案内する（再読み込みのボタンは出さない）。
  保存の `409` のあとの読み直しがアーカイブ（`TeamNotFound` か `ProjectNotFound`）を理由に断られたときも、保存中に
  アーカイブされたと分かるので、保存がアーカイブを理由に断られたときと同じ理由を出し、入力した額を残す
  （送り直しへの `409` のあとだけは、下のとおり別の文を出す）。この読み直しが通り、結果を伝える前の表示の読み直しで
  初めてアーカイブが分かったときも同じに扱う。
  ほかの `409` では入力を捨て、読み直した値から編集し直す。アーカイブかどうかは SWR の cache に残った error から推測せず、保存に
  使った access token で直接呼んだ `GET`、または結果を伝える前に始めた表示の読み直しそのものの失敗の code だけで判定する（読めた値は使わない）。保存中に token が替わると、
  前の key に古い error が残りうるためである。この `GET` は `403` と、アーカイブを示さない `404` のあとにも呼ぶ。
  終わるまで保存中のままなので 5 秒で打ち切り、打ち切ったときは、ほかの理由で失敗したときと同じく断られた理由を
  そのまま使う（結果が分からない保存は持ち続け、下の2つのボタンを押せる）。
  `PUT` の応答も、この判定の `GET` の結果も、SWR の cache には書かない。遅れて届いた応答が、先に読み直した新しい値を
  古い値に戻さないためである。どの結果でも、知らせる前に SWR に今の key の読み直しを始めさせる（data を渡さない
  `mutate()`）。`mutate()` は呼んだ時点で、先に始まっていた読み取りの値を使わないようにする。
  読み直した状態について述べる結果、つまりアーカイブ以外の `409`、保存のあとに上限が変更されたこと、削除される前の
  Work Item に保存されたことは、読み直しが成功か失敗で終わってから知らせ、それまでは保存中のままにする。`409` の理由
  （Team の上限がない・変わった・読み直せなかった）も、この読み直しの結果で選ぶ。ほかの結果（保存できた、アーカイブを
  含むほかの拒否、下の結果が分からない保存）は、読み直しの終わりを待たずに知らせる。待つあいだに「再読み込み」で
新しい読み直しが始まったときは、前の読み直しの終わりを待たずに、最後に始めた読み直しの終わりまで待つ。
  表示用の `GET` は、30 秒ごとの読み直しも含めてどれも 30 秒で打ち切り、読み込みの失敗と同じに扱う。待っている保存は
  このとき、読み直せなかった結果で終わる。あとに始めた `GET` があるときは、詳細を閉じる前に始めたものも含めて、前の
  `GET` の失敗を出さずにあとの結果に従う。
  30 秒は読み取り1回の期限で、保存の待ち全体の上限ではない。読み込みの失敗を示しているあいだは保存中も「再読み込み」を
  押せるので、押すたびに待ちは最後に始めた読み直しから 30 秒以内へ延び、押し続けるあいだの待ちに上限はない。
  保存の送信（送り直しを含む）は 30 秒で打ち切り、通信の失敗と同じに扱う。API の Lambda の期限（20 秒）より長いので、
  遅いだけの応答は打ち切らない。
  保存が通信の失敗か `5xx` で終わり、結果が分からないときは、request（`expectedRevision` と `expectedWorkItemGeneration` を
  含む）と `Idempotency-Key` をそのまま持つ。そのあいだは、入力・「上限を保存」・「Team の上限に戻す」の代わりに、
  保存しようとした内容と次の2つのボタンだけを出す。表示中の上限が変わっても、Team の上限が外されても同じである。
  「保存を確かめる」は同じ request を同じ key で送る（access token は送るときのものを使う）。最初の送信が届いていなければ、
  このときに保存される。「確かめずに編集し直す」は request・key・入力を捨て、表示中の状態からの編集に戻る。
  送り直しに成功の応答か、`409` の拒否が返れば request を捨てる。送り直しへの `409` のあとでも、処理中だった最初の送信は
  commit しうるので、上の `409` の文（Team の上限がないことを含む）の代わりに、送り直しが
  断られたことと、最初の保存があとから適用されうることを示し、読み直した上限を確かめてから保存し直すよう求める。
  そのあとの読み直し（アーカイブかどうかを調べる `GET` か、そのあとの表示用の `GET`）でアーカイブと分かったときは、
  保存できないことだけを示す上の文の代わりに、送り直しが断られたこと、
  アーカイブされていること、最初の保存がすでに適用されているか復元のあとに適用されうることを示し、復元したあとに最新の
  上限を確かめてから保存し直すよう求める。このときは入力した額を残し、入力を出している人にも、上限を読み込めなかったことと
  再読み込みのボタンを出す（アーカイブで失敗した読み取りは、復元しても自動では読み直さないため）。残した額は編集を始めた
  ときの `revision` を持つので、最初の保存が適用されていれば、次の保存は一度 `409` で断られ、読み直した値から編集し直す。
  `403`・`404`（アーカイブされた Team・Project と、
  後継なしに削除された Work Item を含む）と `400` は server が receipt から答える前に返すので、通信の失敗・`5xx`・`401` と
  同じく元の保存について何も分からない。`400` は、最初の送信のあとに API を切り戻し、古い版が body の項目を知らないときにも返る。
  このときは request を持ち続け、結果がまだ分からないことに、確かめられなかった理由
  （権限・見つからない・アーカイブ・無効な内容）を添えて示す。
  request と key は開いている画面の Run 欄だけが持つので、画面を閉じるか再読み込みする、または詳細が読み取り専用の
  表示に変わって Run 欄が消えると、この確認は続けられない。そのときは
  表示された上限を見て、必要なら編集し直す。保存されたかは、監査ログの `work-item-cost-limit.updated` で確かめられる。
  画面を開いたままでも、commit した保存が読み直しの一時的な失敗で `503` になり、送り直す前に Work Item が後継なしに
  削除されるか、送った manager が管理しない Project へ移されると、次の `PUT` は receipt を読む前に Work Item の認可で断られるので、送り直しでは確かめられない。保存と監査ログは
  残り、監査ログを見られる人だけが確かめられる（ADR 0149）。
  成功の応答の `revision` が `expectedRevision + 1` でなければ、この保存（外す保存を含む）のあとに上限がまた保存されている。
  再送の応答は現在の行の状態なので、このときは「保存しました」とせず、保存は済んだがそのあとに上限が変更されたことを示す。
  `workItemReplaced` の応答では、削除される前の Work Item に保存されたことを示す。

### Definition of Ready

`get_next_task` の候補判定を次のとおり拡張する。判定は現行どおり MCP が public API の
read だけで行い、server 側に新しい選択 API は作らない。

1. `statusCategory` が `backlog` または `unstarted` であること。`readyStatusIds` が空でなければ
   `workflowStatusId` がその中にあること。
2. `blockedBy` の未解決・閲覧不可・scope 外がないこと（現行）。
3. `requireAcceptanceCriteria` が `true` なら受け入れ条件が 1 件以上あること。
4. 対象 Work Item に `active` Run がないこと。

戻り値は現行の `action` / `task` に加えて、`ownRuns[]`（自分の instance の `active` Run）、
`otherRuns[]`（同じ assignee の別 instance の `active` Run と停滞かどうか）、`skipped[]`
（候補外となった先頭 5 件の `taskId` と理由）を返す。`action=in_progress` は `ownRuns` が
ある場合だけ返し、別 instance の作業中 Work Item は `otherRuns` として報告するにとどめる。
これにより現行 guide の「自分が start した作業だけ再開する」規約を、agent の記憶ではなく
記録で担保する。

## Factory board

Team 単位の Web 画面として、[AI activity の設計](design/ai-activity.md) の lane と detail
pane を流用する。

| Lane | 条件 |
| --- | --- |
| 処理中 | `active` かつ lease 内 |
| 判断待ち | 最新 report が `blocker` / `handoff`、または `paused` で終了し Work Item が `started` のまま |
| 停滞 | `active` かつ lease 切れ |
| 失敗 | `failed` で終了し、その後に新しい Run がない |
| 完了 | 直近 24 時間に `completed` で終了 |

- filter は runtime、assignee、Project。tile は Work Item title、agent 名と runtime、最終
  report 要約、lease 残り時間を表示する。進捗率は表示しない。
- detail は Run の report 時系列、検証結果、成果物 link、開始 revision、Work Item への link を
  表示する。操作は「解放」と「Work Item を開く」だけとし、解放は Work Item の assignee と
  Team 管理権限を持つ member に限る。
- Run のない `started` Work Item（旧 MCP build や人の操作で開始されたもの）は「Run なし」として
  ラインの「受付」に出す（#868 で lane の一覧はやめた。下の「ライン表示」）。
- data は session 認証の内部 API `GET /api/teams/{teamId}/agent-runs` から取得し、画面の
  「更新」ボタンで読み直す（#868 から自動では読み直さず、読んだ時刻を出す）。realtime 配信は後続 Phase で検討する。
- 既存の AI activity board は AI draft の session 内状態を扱う別物であり、Phase 1 では統合しない。

### ライン表示

Factory board には、同じ data を工場のラインとして見せる「ライン」表示を加える。lane 表示が
「次に誰が何を判断するか」を並べるのに対し、ライン表示は「いま Team の誰とどの agent が、どの
工程にいるか」を一目で見るための画面とする。新しい API は足さず、`GET /api/teams/{teamId}/agent-runs`
の応答から Web で組み立てる。

| 工程 | 入る item |
| --- | --- |
| 01 受付 | Run なし（`started` だが agent が着手していない） |
| 02 実装 | 処理中または停滞で、最新 report がない、または `progress` |
| 03 検証 | 処理中または停滞で、最新 report が `verification` |
| 04 成果物 | 処理中または停滞で、最新 report が `artifact` |
| 05 判断 | 判断待ち（`blocker` / `handoff` / `paused`）。人の判断を待つ工程として人の作業者を置く |
| 06 完了 | 直近 24 時間の `completed` |
| 修理 | 失敗。ラインの横の修理場に置く |

- 工程の判定は lane と同じく応答の `generatedAt` で行う。停滞はその工程に留めたまま、作業者を止めて
  警告を付ける。進捗率は表示しない。
- 画面はアイソメトリックの工場で、工程ごとの機械をベルトコンベアでつなぎ、item は箱、Run は
  runtime ごとのロボット、判断待ちは人として描く。画像 asset は使わず SVG で描く。
- 下部の工程バーで工程を選ぶと、その工程にカメラが寄り、右の panel に工程の説明と item の一覧
  （title、担当者、agent、lease 残り時間、最新 report の抜粋）を出す。「全体」でライン全体に戻る。
  「再生」は工程を数秒ごとに順に巡る。item から Work Item を開ける。
- カメラが寄った工程では、作業者ごとに担当者の短い名前の札を付ける。名前は表示名、メールアドレスの @ より前、
  member ID の順に使い、10 文字を超えると省略する。完了した item は作業者がいないため箱に札を付ける。
  1 工程に描く item は 3 件までとし、残りは「ほか N 件」の札で示す。ライン全体では札を描かない。
- 札は工程のすべての作業者と箱より上に 1 列で並べ、描く順に左から置く。各札は対象の真上を基本とし、前の札と
  重なるときは右へずらして、対象まで線を引く。札は他の工程より手前に描き、札同士、警告、線が重ならないようにする。
- #868 で lane 表示とライン表示を 1 画面にまとめた。上に「人が要る Run」（判断待ち → 停滞 → 失敗の lane の item）、下にライン
  を置き、filter と detail pane を共有する。表示の切り替えと URL の `view` は持たない。
- `prefers-reduced-motion` ではコンベア、作業者、カメラの動きと自動再生を止める。工程と item は
  SVG の外の工程バーと panel から keyboard で操作でき、SVG には工程ごとの件数を含む説明を付ける。

### 期間サマリー（analytics）

Factory board の下部（#868 から「人が要る Run」と工程のラインの下）に、期間内に終わった Run の集計を出す。data は session 認証の内部 API
`GET /api/teams/{teamId}/agent-runs/analytics?from=...&to=...`（`TeamFactoryAnalyticsResponse`）から取得し、
保存済みの Run と構造化 report だけから read 時に計算する。新しい保存 field や audit の読み取りは足さない。

- 対象は `finishedAt` が期間（両端を含む UTC instant、最長 92 日）に入る Run のうち、閲覧者が見られる
  Work Item の Run。削除された Work Item は除き、アーカイブ済みは数える。権限は board と同じく Team の
  viewer 以上で、Work Item ごとに割り当て Project の viewer 権限を確認する。
- 成功率は `completed` ÷（終了した Run − `paused`）。`paused` は人へ意図して渡した停止なので成否に数えない。
- 手戻りは、同じ Work Item の直前の Run が `failed` または `completed` で終わった後に始まった Run。
  `paused` 後の再開、解放や take over の後の Run は手戻りに数えない。手戻り率は手戻り Run ÷ 終了した Run。
- 人の介入は `released` と `superseded`（take over された Run）の数。override は記録がないため数えない。
- 工程別の滞在時間は、Run の開始から `実装`、各 report の時点からその kind の工程（`progress` は実装、
  `verification` は検証、`artifact` は成果物、`blocker` / `handoff` は判断）に入り、終了までを工程ごとに
  足し、工程に入った Run の中央値を返す。`paused` で終わった Run は、同じ Work Item の次の Run が始まるまでを
  判断に足す。次の Run がまだない待ちは数えない。受付（Run なしの `started`）は Work Item の履歴が要るため
  まだ測らない。
- 全体と runtime ごとに同じ率を返す。
- 読み取りは上限付きで、上限で止まったときは flag で知らせる: 終了 Run の index は期間の両端で絞り、failed とそれ以外を
  それぞれ新しい順に最大 1,000 件（`finishedRunsHasMore`）、履歴を読む Work Item は最大 200 件
  （`workItemsHasMore`）、Work Item ごとの Run は最大 100 件、report は最大 300 件。直前の Run や report が
  読めなかった Run は件数と成功率には入れ、手戻りと滞在時間からは外す。Run が 100 件を超える
  Work Item で読めなかった古い Run が期間内に終わっている可能性があるときも知らせる（`historyHasMore`）。
- token / 費用は agent の自己申告ではなく OpenTelemetry で受け取る（[ADR 0061](adr/0061-agent-token-usage-over-otlp.md)、
  #729）。Run と Work Item の合計は Web の Run 一覧で返す。期間サマリーは `usage` に、期間内に終わった Run
  （新しい順に最大 300 件、超えたら `runsHasMore`）の合計、Project 別の合計、トークンの多い Work Item 上位 10 件を
  返す。推定費用は費用を見られる Run だけに入れ、合計・Project 別・Work Item 別の費用は含まれるすべての Run の費用を見られるときだけ返す（[ADR 0111](adr/0111-agent-run-cost-visibility.md)）。Analytics の report では `agent-tokens` / `agent-cost` metric として
  widget・snapshot・export に使える（[ADR 0108](adr/0108-analytics-agent-usage-metrics.md)、[docs/analytics.md](analytics.md)）。
- 同じ Run の tool・待ち時間を `activity` に返す（[ADR 0117](adr/0117-agent-run-time-breakdown-and-peer-comparison.md)、
  #834）: model の応答時間、tool の回数・時間・失敗の合計、時間の長い tool 上位 10 件、承認待ちと指示待ち、
  model と tool の時間が「作業時間 + 待ち時間」に占める割合（`agentWorkShare`）。
- `comparison` は同じ Run を Work Item ごとにまとめ、種類 × 規模（見積もりの段階、`compareFieldId` を付けると
  その custom field の値）の group ごとに所要分・トークン・推定費用（評価したすべての Run の費用を見られるときだけ）の中央値と model ごとの中央値を返す。
  3 件以上の group で所要分かトークンが中央値の 2 倍以上の Work Item を、比率の大きい順に最大 20 件返す。
  値のない Work Item は `none` の group にし、`unsizedWorkItems` で件数を返す。
- 工程別の usage（`usage.phases`、[ADR 0115](adr/0115-work-phases.md)）は、Run の開始時に保存した Work Item のステータス
  （`startWorkflowStatusId`）を Team の今の設定で工程に引いて足す。工程のないステータスと、保存前の Run は `no-phase`。
- プルリクエストの間隔（`pullRequestLeadTimes`）は、期間サマリーで読む Work Item の Run が報告し、照会済み（`verified`）の
  プルリクエストの状態（ADR 0103）にある作成・最初のレビュー・承認・マージの時刻から、区間の終わりが期間内のものの中央値を返す。
  最初のレビューは作成者以外の提出済みレビュー、承認は取り消されていない承認のうち最も早いもの。CI の待ち時間は check の時刻を
  保存していないので測らない（#827）。

## Triage への自動起票

`failed` で終わった Run と停滞した Run を、Team の Triage に `agent-run` source の entry として
自動で起票する。判断待ちの作業を人が拾う場所を Triage に一本化し、Factory board を開かなくても
見落とさないようにする。既定では無効とし、Team が Agent settings で有効にする。

| Field | Default | Description |
| --- | --- | --- |
| `fileFailedRunsToTriage` | `false` | `true` なら `failed` で終わった Run ごとに Triage entry を 1 件起票する。 |
| `fileStalledRunsToTriage` | `false` | `true` なら停滞（`active` のまま lease 切れ）した Run ごとに Triage entry を 1 件起票する。 |

- source kind に `agent-run` を追加する。routing rule と SLA policy は他の source と同じく
  source kind で対象を選べる。entry の requester は Run の agent 名で、guest ではない。
  返信先がないため `canReply` は `false` とする。entry の Project は Run の Work Item の Project とし、
  Project を限定された閲覧者には、その Project を見られる場合だけ entry を見せる。routing rule が
  entry を別の Project へ移す場合は、Work Item の title と path が別 Project の閲覧者に見えないよう
  起票を拒否する。
- entry は Run ごとに 1 件とし、source ID は Run ID にする。Triage の source claim で重複を防ぎ、
  同じ Run を何度処理しても 2 件目は作らない。停滞として起票した Run が後で `failed` で終わっても、
  最初の entry の replay になる。停滞 Run が
  heartbeat で回復しても entry はそのまま残し、判断は Triage の担当者に任せる。
- 本文は agent 名と runtime、Work Item の title と画面への path、Run ID、終了時刻または lease の
  期限、最新 report の kind を書く。report の本文と成果物 link は含めない。Work Item への link は
  Triage の accept / link 操作で人が行う。title と本文は Triage の上限（500 文字と 8,000 文字）に収まるよう切り詰める。
- 起票は API request とは別の定期 worker（1 分ごと）が行う。audit stream にはすでに 3 つの
  consumer があり、DynamoDB stream の reader をこれ以上増やさない。
  - `failed` の finish は、Run の行に outbox key を同じ transaction で書く。worker はこの key を
    古い順に読み、Team の設定が有効なら起票し、無効なら起票せずに key を消す。起票に成功するか
    既に起票済みなら key を消す。一時的な失敗は key を残したまま outbox の末尾に回して後の実行で再試行し、失敗し続ける Run が後ろの Run を妨げないようにする。入力が Triage に
    拒否された場合は key を消して記録する。
  - 停滞は、どちらかの設定を有効にした Team を index から列挙し、`ActiveRunIndex` を lease の
    古い順に lease 切れの範囲だけ読む。起票した Run には印を付ける。放置された Run は `active` の
    まま index に残るため、Team ごとに最後に処理した Run の位置（watermark）を保存し、次の実行は
    その後ろから読む。lease は後ろにしか動かないため、watermark より前の Run は処理済みである。
    index は結果整合なので、watermark は lease 切れから 15 分以上経った Run までしか進めない。
    まだ index に現れていない Run を飛び越えるのは、index の遅れが lease と 15 分の和を超えた
    場合だけになる。多数の Run が同時に停滞し、settle 前に 1 回の読み取り上限へ達した場合は、
    最後に処理した Run の位置（resume）も保存し、次の実行はその後ろから続ける。最後まで読んだら
    resume を消し、次の実行は watermark から読み直す。watermark を進めるのは watermark から
    読み始めた実行だけとし、遅れて index に現れた Run を飛び越えない。
    起票に一時的に失敗した Run の手前で watermark を止め、watermark から読み直す次の走査で再試行する。後続の Run の起票と resume は先へ進める。
  - 処理する Team 数や起票件数の上限で止まった場合は、止まった Team を保存し、次の実行はその Team
    から再開する。最後の Team まで処理したら保存を消し、次は先頭の Team から読む。
  - 両方とも `AgentRunsTable` の sparse GSI `AgentRunTriageIndex` を使う。partition は
    `triage-filing-team`（設定の行）と `triage-failed-run`（outbox）の 2 つで、どちらも件数が
    少ないため shard しない。GSI は table 更新ごとに 1 つしか追加できないため 1 つにまとめる。
- 閉鎖中の Workspace には起票しない。起票の transaction に Workspace が active である条件を含め、
  確認の後に閉鎖が始まっても entry を作らない。

## 担当者への通知

Run が人の判断を必要とするとき、Work Item の担当者（Run の member）に通知する。Triage を見ない
メンバーにも届くよう、Inbox と本人が有効にしている channel（email・push・Slack）へ既存の delivery plan で
配信する。既定では無効とし、Team が Agent settings で有効にする。

| Field | Default | Description |
| --- | --- | --- |
| `notifyAssigneeOfRunEvents` | `false` | `true` なら次の Run event を担当者に通知する。 |

| Event | Reason | 通知の時点 |
| --- | --- | --- |
| `kind: blocker` の report | `agent-run-blocker` | report を保存した transaction と同じ audit event |
| `kind: handoff` の report | `agent-run-handoff` | 同上 |
| `failed` の finish | `agent-run-failed` | finish の audit event |
| 停滞（`active` のまま lease 切れ） | `agent-run-stalled` | Triage 起票と同じ定期 worker が書く `agent-run.stalled` event |
| Work Item の AI 費用が上限に届いた（新しい印） | `agent-run-cost-limit` | 印と同じ transaction で書く `agent-run.cost-limit-reached` event（下の AI 費用上限の通知） |

- 通知は Run の audit event の `notificationCandidates` から作る。新しい stream consumer は増やさない。
  agent は担当者の credential で動くため、event の actor は担当者本人になる。通常は actor 本人への
  通知を除くが、上の reason だけは除かずに届ける。
- 通知の reason は担当者だけを対象とし、配信時点で担当者が変わっていれば届けない。通知設定の
  category は `status` に入る。
- 停滞の通知は Run ごとに 1 回とする。worker は通知した Run に Triage 起票と同じ印を付け、event ID は
  Run ID から決めるため、再実行や heartbeat 回復後の再停滞でも 2 件目を作らない。停滞の走査は
  Triage の起票か通知のどちらかを有効にした Team だけを対象にする。
- audit metadata と通知には Run ID、Work Item の ID と path、agent 名、runtime、固定の title だけを入れ、
  instance ID とその hash、report の本文は入れない。report の本文は従来どおり comment として
  watcher に配信される。
- 閉鎖中の Workspace には停滞を通知しない。event の transaction に Workspace が active である条件を含める。
- AI 費用上限の通知（ADR 0149）は `notifyAssigneeOfRunEvents` に関係なく送る。次の Run は断られるので、知らせない
  選択肢を置かない。宛先は担当者と、上限の endpoint で上限を変えられる manager だけにする。Project のある Work
  Item では Project の manager（Team manager はすべての Project の manager なのでここに入る。Enterprise の
  `projects.manage` を Team または Project に持つ member も含む）。Project のない Work Item では、Enterprise の
  role が決めない member のうち Team のすべての Project に manager 行を持つ member に送る。endpoint は Project のない
  Work Item で Enterprise の role を Team の `teams.manage` でしか読まないので、すべての Project の
  `projects.manage` を持つだけの member には送らない。どちらの場合も、Enterprise の `teams.manage` を Team に持つ
  member は上限を変えられる Team manager なので宛先に入れる。Project が 1 つもない Team でも同じ。endpoint の
  route は Work Item の `work-items.write` も求めるので、Enterprise の role で manager になる member は、Work Item を
  書けるときだけ宛先に入れる。request と同じく member に直接割り当てた role を合わせて判定するので、管理の権限と
  `work-items.write` が別の role にあってもよい。Project のない Work Item は Team を読めないと開けないので、そこでは Team の
  `teams.read` も求める。Enterprise の role が決める member は、その role が Project を管理する
  あいだだけ manager として数え、manager 行が残っていても role が読むだけなら送らない（予算の閾値通知と同じ、
  ADR 0105）。Workspace 管理者には送らない。
  投影と外部 channel への配信の前には、宛先がまだ上限を変えられることを確かめる。今の担当者は Work Item を
  読めればよい。それ以外の宛先は、Enterprise の role が決める member なら Project の `projects.manage` か Team の
  `teams.manage`（Project のない Work Item では Team の `teams.manage` と `teams.read`）と、Work Item の `work-items.write` を、
  role が決めない member なら Project の manager 行（Project のない Work Item では Team のすべての Project の
  manager 行）を今も持つ必要がある。上限の endpoint と同じく、Project の範囲に付けた role の `teams.manage` は
  数えず、Team を記録していない古い Project の範囲は、同じ ID の Project がほかの Team にないときだけ数える
  （ADR 0028）。sign-in の group に割り当てた role はこの確認で group を
  読んで判定するので、宛先を選ぶときに role が読むだけと分からず残った manager 行の member にも届かない。manager 行の
  ない Enterprise の manager には届く。上限を変える `PUT` は Workspace の guest を断り、検証済みのドメインの外の member を
  外部アクセスの権限上限で絞るので、この確認では guest と、権限上限に `work-items.write` がない外部の member を、
  manager 行や role があっても外す。宛先を選ぶときは Workspace の role を読まないので、ここで外す。
  event の actor は system（`system:agent-run-cost-limit`）なので、担当者本人にも actor の例外なしで届き、
  担当者だけを対象にする reason でもないため manager にも届く。
- 費用上限の event は印と同じ transaction で書くので、印 1 つにつき 1 回だけ通知する。idempotency key は Team・
  Work Item・印の `reachedAt` の hash から決め、金額を入れない。宛先は key から決まる event ID を読めるので、
  金額を key に入れると hash の総当たりで上限が分かるためである。同じ Work Item の別の印が同じミリ秒に付くと key が
  重なり、後の印は event の書き込みで止まって次の判定で付く。通知、title、summary、metadata にも金額を入れない。
  宛先の読み取りが失敗したときは、通知を残したまま印だけを付けて金額なしの warning を残し、次に効いている印を
  読んだ判定か `costLimitedWorkItemIds` の一覧が同じ key で通知を送る（上の印の項目）。
  transaction が失敗したときは印も付けず、金額なしの warning を残す。すべての Run が終わっているか、終わった Run の
  費用だけで上限に届いていれば判定は「届いた」と
  して start・resume・take over を `409 cost_limit_exceeded` のまま断り、終わった Run の費用だけでは上限に届かず、
  終わっていない Run の分まで数えて届いた費用は
  この transaction の ConditionCheck でしか確定しないので「数えている途中」として 503 で断る（上の印の項目）。
  report はどちらも失敗させない。次の判定で印と通知をやり直す。
  終わった Run の費用だけで上限に届いた判定の transaction は Run の ConditionCheck を持たないので、書いている最中に
  その Run が閉じても取り消されず、印と通知はそのまま残る。
  呼び出しは認証済み request の中なので、Workspace が active であることは request の認証で確かめる。
- Automation trigger、Update Feed の entry、外部 chat 向けの report 要約 renderer は作らない。
  Automation は status と comment の trigger で足り、Update Feed は Project の status report の
  feed であり Work Item 単位の event を持たないためである。
- worker の 1 回の処理件数には上限を設け、上限に達した場合は記録して次の実行に続ける。

## GitHub Actions の agent への受け渡し

Work Item の assignee は Web から、Work Item を GitHub Actions 上の Claude Code（`anthropics/claude-code-action@v1`）に
渡せる（ADR 0147、#931）。mukuroji は GitHub App で `repository_dispatch` を送るだけで、agent はほかの agent と同じ MCP で
Run を始めて閉じる。

1. Web が `dispatch-options` で渡せるかと候補の repository を読む。候補は Work Item の Team に Project なしで link された
   repository と、Work Item の Project に link された repository である（[GitHub 連携](github-integration.md)）。
2. assignee が repository を選ぶと、server は dispatch row と claim row を、Agent Run の claim がないこと・Agent settings と
   Project agent policy の revision・Work Item の revision・選んだ repository の link の revision の ConditionCheck と 1 つの
   transaction で書き、GitHub App の installation token で `event_type` `mukuroji-agent-run` を送る。送り先は repository ID が
   今指す名前で、link が持つ古い名前ではない。`client_payload` は `origin`・`teamId`・`workItemId`・`workItemKey`・
   `dispatchId` だけで、credential は入れない。
3. workflow は Actions の OIDC token（`aud` はアプリの origin）と `teamId`・`dispatchId` を
   `POST /api/integrations/github/agent-token` に送り、dispatcher の個人 API key（6 時間）と MCP の設定に 1 回だけ引き換える。
   server は token の署名、`repository_id` が dispatch の repository であること、`event_name` が `repository_dispatch` で
   あることを確かめ、dispatch を `exchanged` にしてから、dispatcher が今も有効な member で、assignee で、個人 API key を
   発行できることを確かめて key を発行する。claim row は残し、30 分で切れるまで次の受け渡しを止める。
4. agent は `start_task` で Run を始める。assignee の一致、Ready、runtime policy、claim の fence、Work Item ごとの AI 費用上限（ADR 0149）はそのまま効く。

渡せない理由は次の順に調べ、最初に当たったものを返す（contract の `AGENT_RUN_DISPATCH_BLOCKED_REASONS`）。

| `blockedReason` | 条件 |
| --- | --- |
| `github-app-not-configured` | deploy に GitHub App がない、または App がこの Workspace のものでない |
| `web-app-origin-not-configured` | server の `WEB_APP_ORIGINS` が空で、workflow が交換に行く `origin` を渡せない |
| `no-linked-repository` | 候補の repository がない |
| `not-assignee` | 呼び出し元が Work Item の assignee でない。agent は dispatcher の個人 API key で動くため |
| `no-edit-access` | 呼び出し元が Work Item を編集できない（Project の viewer など）。渡す request と同じ権限で判定する |
| `personal-credentials-disabled` | 呼び出し元が個人 API key を発行できない（Workspace の policy、Guest、Enterprise の権限） |
| `not-accepting-runs` | Team が新しい Run を受け付けていない |
| `runtime-not-allowed` | Work Item の Project が `claude-code` を許していない（ADR 0137） |
| `active-run` | Work Item に `active` Run がある |
| `not-ready` | `start_task` と同じ Ready の条件を満たさない、または Work Item がアーカイブ済み |
| `dispatch-pending` | 30 分以内に渡した受け渡しがまだ有効である |

GitHub が受け取らなかった受け渡しは `failed` にして claim を外し、`502 AgentDispatchGitHubRejected`（拒否）または
`503 AgentDispatchGitHubUnavailable`（到達できない）を返す。`failed` を書けなかったときは claim が残るので、代わりに
`409 AgentDispatchConflict` を返す（下の「結果を確定できずに」の手順で回復する）。GitHub が受け取ったあと `dispatched` を書けなかった場合も
`failed` にして claim を外し、`409 AgentDispatchFailed`（受け渡しを確定できなかった）を返す。どちらも `failed` の dispatch
と同じ `Idempotency-Key` の再送は `409 AgentDispatchFailed` になるので、Web は新しい key で送り直す。

結果を確定できずに `sending` と claim が残ったとき（`failed` の記録まで書けなかったときや、予約の直後に API が止まって
最初の要求に応答がなかったとき）は、新しい key の要求が `dispatch-pending` で断られる。その場合は 1 分たってから同じ key で再送すると、`failed` にして claim を外し
`409 AgentDispatchFailed` を返すので、そのあと新しい key で送り直せる（再送しなくても 30 分で claim が切れる）。この再送ができるのは元の dispatcher だけで、その人が Work Item を編集できなく
なっていれば、引き継いだ人は claim が切れるまで待つ（`start_task` で Run を始めることはできる）。
記録から 1 分未満の `sending` への再送と、記録が書けなかった再送は `409 AgentDispatchConflict` で、同じ key のまま少し
待って再送する。GitHub が受け取ったか書けず `failed` も書けなかった最初の要求も、同じ `409 AgentDispatchConflict` を返す。
Lambda の残り時間が POST と結果の記録に足りなくなるまでに GitHub に送り始められなければ、送らない。認証や読み取りで
時間を使い切った要求は何も記録せずに `503 AgentDispatchGitHubUnavailable` を返すので、同じ key ですぐ送り直せる（予約前の
audit の読み取りにも失敗していた要求は、何も記録せずにその読み取りの失敗を返す。どちらの場合も、同じ key の並行要求が先に
予約していれば、その dispatch を再送として返す）。記録の後で
間に合わなかった要求は `failed` にして claim を外し、`409 AgentDispatchFailed` を返すので、新しい key で送り直す。送るには GitHub App に Contents の Read and write 権限が要る。
送ってよいかは予約を記録した時点で決まる。その後の数秒のうちに Work Item の削除や link の解除が終わっても、その event は
送られる。workflow が key を得る交換では、dispatcher が今も有効な member で、今も assignee で、今も個人 API key を発行できる
ことを確かめ直す。
可否の `GET` は、Work Item や Team がないときも見られないときも同じ `404` を返す。同じ key を別の Work Item に使うと
`409 IdempotencyKeyReused` になる。記録から 1 日たって dispatch が消えた後に同じ key で再送すると `409 IdempotencyKeyExpired`
になるので、新しい key で送り直す。この区別は audit event の保存期間（`AUDIT_RETENTION_DAYS`、既定 2,555 日）の間だけで、
それを過ぎた key は新しい要求として扱う。予約を書いたかどうか分からない失敗（接続が切れたなど）では、予約が残っていれば
送らずに `409 AgentDispatchConflict` を返すので同じ key で再送し、残っていなければ元の失敗を返すので同じ key ですぐ送り直せる。
再送の応答は repository の今の名前を読み直すが、link が外れたり Work Item に使えない Team・Project へ移ったりした後は記録した名前を返す。
この受け渡しより前の版へ切り戻すときは、GitHub App の承認と AgentRunsTable の行が残るので運用者が片付ける。旧版の同期は
読み取り用の token も App の権限すべてで発行するため、Contents の Read and write を承認した installation では、旧版の同期を
再開する前に GitHub 側で Contents を Read-only に戻して承認する。旧版の Agent Run の整合性検査は dispatch の行を
`AGENT_RUN_ROW_UNRECOGNIZED` とするので、行が残る間は新版の検査を使うか、TTL の時刻ではなく行が実際に消えたことを
確かめてから旧版の検査に戻す。

Web はタスク詳細の **エージェントへ引き継ぐ** に **GitHub の agent に渡す** を置く。`softwareFactoryEnabled` の deploy だけが
`dispatch-options` を読み、`github-app-not-configured` なら欄を出さない。ほかの理由ではボタンを無効にして理由を出し、
候補が複数なら repository を選ばせる。送信は表示している Work Item の作成時刻と key を一緒に送り、画面を開いた後に同じ ID で
作り直された Work Item には渡さない（`409 AgentDispatchWorkItemChanged`）。送信は Web の mutation runner が `Idempotency-Key` を作り、
server が答えた失敗は key を捨てる。ただし `409 AgentDispatchConflict`（同じ依頼がまだ GitHub に向かっているか、結果を記録できて
いない）は答えではないので key を残す。通信が切れたか 5xx（GitHub の拒否・到達不能を除く）で答えが分からないときも key を残し、
**同じ依頼を送り直す** だけを出す。`dispatch-options` を読み直すと、届いていた依頼の claim で `dispatch-pending` になってボタンが無効になるため、
送り直しは options に関わらず同じ repository と key、最初の送信と同じ Work Item の作成時刻と key で送り（画面がその後に同じ ID で作り直された Work Item を表示していても変えない）、server は記録済みの dispatch を返すか、届いていなければ `409 AgentDispatchWorkItemChanged` で断る。成功すると `actionsUrl`
へのリンクを出し、`dispatch-options` を読み直して `dispatch-pending` を表示する。利用者の手順は [coding agent 利用者ガイド](guide/coding-agent.md#github-actions-の-agent-に渡す)。

workflow は利用者が repository に置く。例は [`docs/examples/github-agent-workflow.yml`](examples/github-agent-workflow.yml) で、
次の順に動く。

1. run を始めた `GITHUB_ACTOR` が workflow に書いた `MUKUROJI_GITHUB_APP_BOT`（Mukuroji の GitHub App の bot）であり、
   `client_payload` の `origin` が `MUKUROJI_ORIGIN` と一致し、`teamId` と `dispatchId` が形に合い、Claude の secret が
   あることを確かめる。`client_payload` は repository に書き込める人や App が送れるので、`run:` に `${{ }}` で埋め込まず
   env で渡す。
2. GitHub Release の `mcp.mjs` を取得し、workflow に固定した version と SHA-256 で照合する。dispatch は 1 回しか引き換え
   られないので、設定の誤りで止まる確認はここまでに済ませる。
3. Actions の OIDC token を `audience` = `MUKUROJI_ORIGIN` で取り、交換 endpoint に送る。key と OIDC token は
   `::add-mask::` で log から隠し、MCP の設定 file は `$RUNNER_TEMP` に置く。prompt に入れる Work Item の ID・key・
   作成時刻・revision は `client_payload` ではなく交換の応答 `workItem` から取る。
4. `anthropics/claude-code-action@v1` に MCP の設定と prompt を渡す。dispatch は installation token で送るので run の
   actor は App の bot で、action は `allowed_bots` にない bot の run を断る。そのため `allowed_bots` に
   `MUKUROJI_GITHUB_APP_BOT` だけを渡す。prompt は `get_task`（交換の応答の作成時刻と key を `expectedCreatedAt`・`expectedKey` に、Project（なければ `null`）を `expectedProjectId` に渡す。同じ ID で作り直された
   別の Work Item や、交換の後で別の Project へ移ったタスクなら MCP が中身を返さずに `conflict` にし、agent は着手しない。関連 Document や質問の続きは `start_task` が通るまで読まない）→ `start_task`（`expectedRevision` は交換の応答の `revision`、`expectedCreatedAt`・`expectedKey` は
   交換の応答の `createdAt`・`key`（なければ `null`）。交換の後に Work Item が変われば、また同じ ID で作り直されていれば、着手の transaction が
   `conflict` で断る。着手を断られた agent は `report_progress` を呼ばず、job の log に理由を出して止まる。着手できた agent だけが Run ID を checkout の外（job の `$RUNNER_TEMP`）の印の file に書き、それがなければ最後の step が job を失敗にする。`report_progress` は Run なしでは今の Work Item を読み直して書くので、作り直された別の Work Item に古い依頼の報告を残さないため）→ branch と pull request（title に key）→
   満たした受け入れ条件に `update_task` で印を付ける（完了 Gate が受け入れ条件を求める Team でも完了できる）→
   `report_progress`（`verifications` と、`artifacts` に `pull-request` の URL）→ Team の workflow に沿った
   `move_task` / `complete_task` → `finish_run` の順を指示する。MCP の tool の `taskId` には ID を渡し、key（ない
   Work Item は ID）は branch と title にだけ使う。報告した pull request は ADR 0103 の artifact status でタスクの会話に出る。

交換の応答は次のとおりである（contract の `ExchangeAgentRunDispatchResponse`、`Cache-Control: no-store`）。

| status | 応答 |
| --- | --- |
| `200` | `token`（`MUKUROJI_MCP_TOKEN`）、`expiresAt`、`mcp`（`url`・`teamId`・`assigneeId`・`projectId`・`runtime` `claude-code`・`agentName` `github-actions`・`instanceId` = `dispatchId`）、`workItem`（`id`・`key`・`createdAt`・`revision`。`revision` は key の書き込みを fence した版）。`mcp.projectId` は Project のない Work Item では、`workItem.key` は key のない Work Item では省く |
| `400 InvalidAgentTokenExchange` | token は正しいが body が `{ teamId, dispatchId }` の形でない |
| `401 AgentTokenExchangeRejected` | token が不正、dispatch がない、repository や event が違う、`dispatched` でない、期限を過ぎた。消費の後、key を書く前に予約の期限が過ぎ、後の予約が claim を取ったとき（dispatch は `exchanged` のまま、key は書かない）も同じ。どれも同じ応答にし、理由は server の log にだけ書く |
| `403 AgentTokenExchangeForbidden` | dispatch は消費したが、`reason`（`member-inactive` / `not-assignee` / `personal-credentials-disabled`）のため key を渡さない。Work Item が予約の後に削除され同じ ID で作り直されたとき（担当者が同じでも、作成時刻と key の世代が違う）や、予約の後に別の Project へ移った（なくなった・付いたも含む）とき（repository は予約したときの Project の候補から選び、agent の MCP は交換で読んだ Project に絞られるため。予約は dispatch row に `workItemProjectId` を残す）も `not-assignee` にする。確かめてから key を書くまでに policy が個人 API key を止めたとき、Work Item が変わったとき（担当を外して戻した場合も含む）、member の状態や role、Enterprise の権限が変わったときも、key を書かずに同じ答えを返す。sign-in の group が変わって資格がなくなったときは、書いた key の失効を試みて同じ答えを返す。失効に失敗しても secret は返さないが、key は期限（6 時間）まで active のまま残り得る。確かめ直しても資格が残り Work Item も変わっていない競合（role が変わったが発行資格は残るなど）は `403` ではなく `503 AgentTokenExchangeUnavailable` になる。member は claim が切れてから渡し直す |
| `404 GitHubAppNotConfigured` | deploy に GitHub App がない |
| `413` | body が 1 KiB を超える |
| `503` | Software factory を外した deploy（`SoftwareFactoryNotDeployed`）、origin がない deploy や、token の鍵が使えないとき（`AgentTokenExchangeUnavailable`）。GitHub の鍵を読み直せなくても前に読めた鍵は使い続けるので、`503` になるのは、読み直せないときに token の鍵が手元の鍵にないか、最後に読めてから 1 日を過ぎたときである。dispatch を消費した後の処理（確認の読み取り、key の発行、競合の後の読み直し、key を書いた後の group の読み直し）が失敗したときも `503 AgentTokenExchangeUnavailable` になるが、dispatch は `exchanged` のままなので、同じ dispatch で交換し直すと `401` になる。key を書いた後の読み直しで失敗したときは、その key の失効を試みる（失敗すれば期限まで残る）。この場合は workflow を再実行せず、claim が切れてから（予約から 30 分）member が渡し直す |

## Public API

Run は Work Item の sub-resource とし、新しい scope は追加しない。読み取りは `work-items:read`、
更新は `work-items:write` と、credential owner の Team RBAC の積集合で判定する。

| Method / Path | 用途 |
| --- | --- |
| `POST /v1/work-items/{workItemId}/agent-runs?teamId=` | claim と `started` 遷移。body は `expectedRevision`、`workflowStatusId`、`runtime`、`agentName`、`instanceId` と、任意の `expectedCreatedAt`・`expectedKey`（一緒に渡す。key のない Work Item は `expectedKey` に `null`。渡すと、読んだ Work Item の作成時刻か key が違えば `409 WorkItemRevisionConflict`。同じ時刻に作り直された Work Item も key は再利用されないので区別できる。transaction は読んだ作成時刻と key で fence するので、同じ ID で作り直された Work Item には着手しない）。Team は既存の Work Item route と同じく query で指定する。 |
| `GET /v1/work-items/{workItemId}/agent-runs` | Work Item の Run 履歴。cursor pagination。 |
| `GET /v1/agent-runs/{runId}` | Run 1 件。 |
| `GET /v1/agent-runs?teamId=&state=&instanceId=&assigneeUserId=&workItemId=` | Team の Run 一覧。`state` は `active`（既定、lease の早い順）または `finished`。`instanceId` は hash 前の値を送り、server が hash して照合する。`workItemId` を指定すると index ではなく claim row を強整合で読み、その Work Item を claim している Run だけを返す（`state=active` のみ）。閲覧できない Work Item の Run は返さない。 |
| `GET /v1/agent-settings?teamId=` | Team の Agent settings（lease と take over）。MCP の `get_configuration` が使う。 |
| `GET /v1/agent-context?teamId=` | Ready status、agent brief、Project ごとに許された runtime（`projectAllowedRuntimes`、ADR 0137）、AI 費用が上限に届いた Work Item（`costLimitedWorkItemIds`、ADR 0149）。閉じた `AgentSettings` schema を広げないための別 path。MCP の `get_configuration` と `get_next_task` が使う。 |
| `GET /v1/work-items/{workItemId}/key?teamId=` | Work Item の `ABC-123` 形式の key。閉じた `WorkItem` schema を広げないための別 path。MCP の `get_task` が使い、この path がない古い server や key のない Work Item では key なしとして動く。応答の `createdAt` が取得したタスクと違えば（間に削除と同じ ID での作成があった）、retryable な `conflict` を返す。 |
| `POST /v1/agent-runs/{runId}/heartbeat` | lease 延長。body は Run 開始時と同じ `instanceId`。 |
| `POST /v1/agent-runs/{runId}/reports` | 構造化 report と comment の保存。 |
| `POST /v1/agent-runs/{runId}/finish` | 終了。body は `outcome` と Run 開始時と同じ `instanceId`。 |
| `POST /v1/work-items/{workItemId}/agent-runs/{runId}/take-over` | 停滞 Run の引き継ぎ。設定で許可時のみ。 |
| `POST /v1/work-items/{workItemId}/agent-runs/resume?teamId=` | `active` Run のない `started` Work Item で新しい Run を始める。body は `expectedRevision`、`runtime`、`agentName`、`instanceId` と、任意の `expectedPreviousRunId`（直前の Run がこれと違えば `409`）。応答は新しい `run` と、あれば直前の Run `resumedFromRun`。Work Item の status は変えない。 |
| `PATCH /v1/work-items/{workItemId}` / `POST .../comments` | 既存。任意 `agentRunId` と `agentInstanceId` を追加。 |

内部 API は Web 画面だけが使い、Public OpenAPI document には含めない。次を提供する。

| Method / Path | 用途 |
| --- | --- |
| `GET /api/teams/{teamId}/agent-runs` | Factory board の 1 回分の data（Slice 4）。Team を閲覧できる member に、lane に入る Work Item と、その `active` Run または最新の Run、Run の最新 report の要約を返す。読み取りはすべて上限付きで、上限に達した読み取り元ごとに `...HasMore` を返す。store cursor は返さない。 |
| `GET /api/teams/{teamId}/work-items/{workItemId}/agent-runs?limit=` | Work Item 詳細に出す新しい順の Run（既定 20 件）と `hasMore`。table key を含む store cursor は返さない。各 Run に閲覧者が解放できるかどうか（`canRelease`）を付ける。 |
| `POST /api/teams/{teamId}/agent-runs/{runId}/release` | `active` Run の解放。Run を開始した member、Work Item の現在の assignee、または Team manager に限る。解放済みへの再送は現在の Run を返す。 |
| `GET /api/teams/{teamId}/agent-settings` / `PUT ...` | Agent settings の取得と、Team manager による `revision` CAS 付き更新。保存ごとに `Idempotency-Key` 由来の key の receipt row（`agent-settings-mutation#<key hash>`）を同じ transaction で書き、応答を失った同じ key と同じ値の再送は revision 不一致でも receipt の設定を返す。一度確定した key は、後で別の key の保存があっても、別の値や別の revision で再利用すると `409` にする。 |
| `GET /api/teams/{teamId}/work-items/{workItemId}/agent-cost-limit` / `PUT ...` | Work Item ごとの AI 費用上限の取得と、manager による `revision` CAS 付き更新（ADR 0149）。応答は `WorkItemAgentCostLimitResponse`（`workItemId`・`workItemGeneration`・`revision`・`limited`・`hasLimit`・`canManage`、費用を見られる人には `amounts`）。保存ごとに `Idempotency-Key` 由来の receipt row（`work-item-cost-limit-mutation#<key hash>`）を同じ transaction で書く。詳細は「Work Item ごとの AI 費用上限」。 |
| `GET /api/teams/{teamId}/projects/{projectId}/agent-policy` / `PUT ...` | Project ごとの agent runtime policy の取得と、Project manager による `revision` CAS 付き更新（ADR 0137）。応答には閲覧者が保存できるかどうか（`canEdit`）を付ける。保存ごとに `Idempotency-Key` 由来の receipt row（`project-agent-policy-mutation#<key hash>`）を同じ transaction で書き、同じ key と同じ値の再送は revision 不一致でも receipt の policy を返す。 |
| `GET /api/teams/{teamId}/work-items/{workItemId}/agent-runs/dispatch-options` | Work Item を GitHub Actions の agent に渡せるか（ADR 0147）。Work Item の viewer に `available`、渡せない最初の理由 `blockedReason`、候補の repository を返す。 |
| `POST /api/teams/{teamId}/work-items/{workItemId}/agent-runs/dispatches` | Work Item の assignee が repository を選んで渡す。body は `repositoryId` と、画面が表示している Work Item の `expectedCreatedAt`・`expectedKey`（key がなければ `null`）、`Idempotency-Key` 必須。画面を開いた後に同じ ID で作り直された Work Item は `409 AgentDispatchWorkItemChanged` で断り、予約しない。応答は `201` の `dispatch` と `actionsUrl`。同じ key の再送は記録済みの dispatch を返し、GitHub に送り直さない。 |
| `POST /api/integrations/github/agent-token` | Cognito を使わない公開 endpoint。渡された workflow が Actions の OIDC token（`Authorization: Bearer`）と `{ teamId, dispatchId }` を、dispatcher の個人 API key と MCP の設定に 1 回だけ引き換える（[GitHub Actions の agent への受け渡し](#github-actions-の-agent-への受け渡し)）。 |
| `GET /api/workspace/agent-defaults` / `PUT ...` | Workspace 管理者（`workspace.manage`）だけが読み書きする Workspace の Agent 既定値（ADR 0099）。`revision` の CAS と receipt は Team 設定と同じ。まだ保存していない Team（revision 0）は lease、take over、受け入れ条件の必須化をここから取り、brief のない Team は既定 brief を agent に渡す。Team 設定の応答は既定 brief を `workspaceBrief` として返す。 |

`ApiProblem.code` の enum は Public API の後方互換性（response enum を広げない）のため変えない。
Run 固有の理由は既存の `conflict` / `forbidden` に対応する problem の `errors[].code` で返し、
`pointer` に関係する request field を入れる。

| Status | `code` | `errors[].code` | 条件 |
| --- | --- | --- | --- |
| `409` | `conflict` | `agent_run_conflict` | 対象 Work Item に別 instance の `active` Run がある、または別 instance の `active` Run を heartbeat・finish しようとした。`detail` に保持 Run の agent 名、runtime、開始時刻、停滞かどうかを含める。 |
| `409` | `conflict` | `agent_run_not_active` | 指定 Run が `finished`、別 instance のもの、または対象 Work Item と一致しない |
| `403` | `forbidden` | `agent_run_forbidden` | credential の actor が Work Item または Run の `assigneeUserId` と異なる |
| `403` | `forbidden` | `agent_run_takeover_disabled` | Team の Agent settings が take over を許可していない |
| `403` | `forbidden` | `runtime_not_allowed` | start・resume・take over 対象の Work Item の Project が、request の `runtime` を許していない（ADR 0137） |
| `409` | `conflict` | `invalid_transition` | start 対象が `backlog` / `unstarted` でない、遷移先が `started` でない、または resume 対象が `started` でない |
| `409` | `conflict` | `not_ready` | start 対象が Agent settings の Ready 条件を満たさない（Slice 3） |
| `409` | `conflict` | `not_resumable` | resume 対象の status が Agent settings の `resumableStatusIds` に含まれない |
| `409` | `conflict` | `cost_limit_exceeded` | start・resume・take over 対象の Work Item の AI 費用が上限に届いている（ADR 0149） |
| `400` | `validation_failed` | `invalid_artifact_url` | report の URL が許可形式でない |

Run と claim の行が食い違う場合は修復せず `503 temporarily_unavailable` とする。

OpenAPI document と `api:contract:check` の baseline を同じ変更で更新する。

### 冪等性と競合

- start、report、finish、take over、resume は既存どおり `Idempotency-Key` を必須とし、同じ key と同じ
  引数の再送は保存済み receipt を返す。異なる引数は `409 idempotency_conflict`。
- 同じ revision に対する異なる key の並行 start は、Work Item の revision CAS と claim row の
  条件付き put のどちらかで 1 つだけ成功する。敗者は `agent_run_conflict` を受け取り、Work
  Item を再取得してから次の行動を決める。
- heartbeat は key を要求せず、自然に冪等である。
- finish 済み Run への finish は、同じ key なら receipt を返し、異なる `outcome` なら
  `agent_run_not_active` を返す。
- 人が解放した後の agent からの mutation は `agent_run_not_active` になる。MCP は作業を
  止め、ユーザーに状況を報告する。解放は agent へ push 通知しない。
- report の `sequence` は Run ごとに server が採番し、transaction 内で `reportCount` を条件付き
  更新する。順序は server の採番順であり、client の時刻に依存しない。

## MCP contract の変更

環境変数を 2 つ追加する。

| 環境変数 | 必須 | 用途 |
| --- | --- | --- |
| `MUKUROJI_MCP_RUNTIME` | 任意 | `claude-code`、`codex`、`kiro`、`other`。既定 `other`。 |
| `MUKUROJI_MCP_INSTANCE_ID` | 任意 | instance の安定 ID。未指定時は hostname、OS user 名、runtime、assignee から導出した hash を使い、raw 値は送らない。 |

tool は次のとおり変更・追加する。

| Tool | 変更 |
| --- | --- |
| `get_configuration` | `agentSettings`（`readyStatusIds`、`resumableStatusIds`、`requireAcceptanceCriteria`、`leaseMinutes`、`allowTakeoverAfterLeaseExpiry`）と `brief` を追加。 |
| `get_next_task` | `ownRuns`、`otherRuns`、`skipped` を追加。Ready 判定を Agent settings に従わせる。Team が `resumableStatusIds` を選んでいれば、新規の作業より先に、その status で `paused` で止めた、または差し戻された `started` の Work Item を `action=resume` と `resumedFromRun` で返す。 |
| `get_task` | `acceptanceCriteria` と `activeRun`（自他の区別付き）を追加。 |
| `start_task` | Run の start endpoint を呼ぶ。戻り値に `run` を追加。`not_ready` と `agent_run_conflict` をそのまま返す。 |
| `heartbeat`（新規） | `runId` を受け取り lease を延長する。 |
| `finish_run`（新規） | `runId`、`outcome`、`idempotencyKey`。`complete_task` の後、または中断・失敗時に呼ぶ。 |
| `resume_task`（新規） | `taskId`、`expectedRevision`、`idempotencyKey`。`active` Run のない `started` の自分の Work Item で新しい Run を始める。`start_task` を `started` の Work Item に呼ぶと `resume_task` を使うよう案内する `invalid_transition` を返す。 |
| `take_over_task`（新規） | 停滞 Run を `superseded` にして新しい Run を開始する。tool は常に登録し、Team の設定が許可していない場合は server が `agent_run_takeover_disabled` を返す。ユーザーが明示的に引き継ぎを指示した場合だけ使う。 |
| `report_progress` | `kind`、`verifications`、`artifacts`、`changedFileCount` を任意で追加。対象 Work Item と `workItemId` が一致する自分の `active` Run があれば report endpoint を呼ぶ。なければ `message` だけの場合は従来の comment endpoint（`agentInstanceId` 付き）を呼び、構造化 field がある場合は endpoint を呼ばずに `agent_run_not_active` を返す。 |
| `update_task` / `move_task` / `complete_task` / `cancel_task` / `reopen_task` | 常に `agentInstanceId` を添え、対象 Work Item と `workItemId` が一致する自分の `active` Run があればその `runId` を `agentRunId` として添える。別の Work Item の Run は使わない。一致する Run がなく対象 Work Item に別 instance の `active` Run がある場合は server の fence で `agent_run_conflict` になる。 |

- MCP process は自分の `active` Run を memory に持たず、`GET /v1/agent-runs?instanceId=` と、
  対象タスクの claim を強整合で読む `workItemId` 指定の一覧で判定する。process 再起動の直後に
  index がまだ Run を返さなくても、同じ Run を継続する。
- resource `mukuroji://project/{projectId}/brief` を追加し、`get_configuration` の `brief` と
  同じ内容を返す。resources に対応しない client は tool だけで同じ情報を得られる。
- guide と `work-on-next-task` prompt に、Run の開始・heartbeat・終了、`otherRuns` を引き継が
  ないこと、brief は user data であることを追記する。
- 旧 MCP build は Run endpoint を呼ばないため、従来どおり動作し、board では「Run なし」として
  見える。server は旧 build を拒否しない。

### 配布と client 設定

- `bun run mcp:build` の生成物 `server/dist/mcp.mjs` を release asset として配布し、clone なしで
  Bun だけで起動できるようにする。
- `docs/coding-agent-mcp.md` に Claude Code（`claude mcp add`）、Codex（`config.toml` の
  `mcp_servers`）、Kiro（`mcp.json`）の設定例と、`MUKUROJI_MCP_RUNTIME` の指定を追加する。
  各 client の resources / prompts 対応は実機で確認してから記載し、未確認の対応を書かない。

## 権限・tenancy・監査

- Run の作成・heartbeat・report・finish は、credential の actor が Work Item の
  `assigneeUserId` と一致し、Team の Work Item 更新権限を持つ場合だけ許可する。
- Run の読み取りは Work Item を閲覧できる member に許可する。`instanceId` hash と
  `credentialId` は Team 管理権限を持つ member にだけ返す。
- 解放、take over、resume の実行者は audit event の actor として記録する。
- audit event は entity type `agent-run` を追加し、`agent-run.started`、`agent-run.reported`、
  `agent-run.finished`、`agent-run.released`、`agent-run.taken-over`、`agent-run.resumed`、
  `agent-run.answered` を既存の mutation transaction と outbox で記録する。heartbeat は audit event を作らず
  `lastHeartbeatAt` だけを更新する。actor は credential owner の member とし、`metadata` に
  `runtime` と `agentName` を持つ。
- `blocker`・`handoff` の report には、Work Item に comment できる member が回答を 1 つだけ保存できる。
  回答は report の `answer`（本文・回答者・時刻・回答 comment の ID）として、回答者の comment と
  `agent-run.answered` と同じ transaction で書く。report の条件（`commentId` 一致・`answer` 未保存）で
  同時の別回答を拒み、同じ member の同じ本文の再送は保存済みの回答を返す。agent は Public API の
  `agent-run-questions` と MCP の `get_task` の `questions` で読む。
- Run と report に prompt、生成内容、model 名、token 数を保存しない。token 数・推定費用・model 名は
  OpenTelemetry で受け取った usage の行として member ごとに別に持ち、読み取り時に時刻で Run に割り当てる
  （[ADR 0061](adr/0061-agent-token-usage-over-otlp.md)）。tool 別の所要時間と人の待ち時間（推定）も同じ logs から
  member ごとの activity 行に足し、読み取り時に同じ規則で Run に割り当てる。Factory analytics はこれを使って、
  時間のかかった tool と、同じ種類・規模のタスク同士の比較を返す（[ADR 0117](adr/0117-agent-run-time-breakdown-and-peer-comparison.md)）。
  prompt と生成内容は引き続き保存しない。
- GitHub Actions への受け渡しは entity type `agent-dispatch` の `agent-run.dispatched`（送信前の予約。受け渡しの記録と同じ
  transaction）、`agent-run.dispatch-confirmed`（GitHub が受け取り `dispatched` にしたとき。同じ transaction）、
  `agent-run.dispatch-failed`（GitHub が受け取らなかったか、受け取ったかを確定できなかったとき）を記録する。予約だけが残り
  ほかの 2 つがない受け渡しは、結果を確定する前に止まったものである。actor は渡した member で、`metadata` に
  `dispatchId`、`repository`、`repositoryId`、`runtime` を持つ。workflow の交換は `agent-run.dispatch-exchanged`（dispatch の消費と同じ
  transaction）を記録し、actor は service `github-actions:<repositoryId>`、`metadata` に token の `githubRunId`・
  `githubRepository`・`githubActor` も持つ。発行した key は Developer Platform の `api-key.created` に dispatcher を actor として
  残る。Webhook には配信しない。
- 外部 chat sync や Update Feed への Run event の配信は行わない。comment は従来どおり既存経路で
  配信され、判断待ちの Run は「担当者への通知」で担当者に届く。

## 実装スライスと検証

各スライスは独立に merge できる単位とし、前のスライスに依存する。

| Slice | 内容 | 主な検証 |
| --- | --- | --- |
| 1 | Agent settings、`AgentRunsTable`、start / heartbeat / finish / release、MCP の `ownRuns` / `otherRuns` と `agentRunId` fence、Work Item 詳細の Run 表示 | `bun run server:test`、`bun run typecheck:server`、`bun run typecheck:contracts`、`bun run api:contract:check`、`bun run cdk:build`、`bun run cdk:test`、MCP stdio 結合 test |
| 2 | 構造化 report、artifact 検証、comment chip 表示、3 client の設定例、配布 build | `bun run server:test`、`bun run web:test`、`bun run mcp:build`、`bun run knip:check` |
| 3 | 受け入れ条件、Ready 判定、brief と resource、`not_ready` | `bun run server:test`、`bun run typecheck:contracts`、`bun run dependencies:check`、`bun run api:contract:check` |
| 4 | Factory board、内部 Run 一覧 API、解放 | `bun run web:lint`、`bun run web:test`、`bun run web:build`、`bun run web:build-storybook`、Storybook での desktop / phone 確認 |
| 5 | `failed` / 停滞 Run の Triage 自動起票、`agent-run` source、起票 worker | `bun run server:test`、`bun run web:test`、`bun run typecheck:contracts`、`bun run cdk:build`、`bun run cdk:test` |

Slice 1 の MCP 結合 test は、同じ assignee の 2 つの MCP process を異なる `instanceId` で起動し、
一方の `start_task` 成功後に他方の `start_task` が `agent_run_conflict` になること、他方の
`get_next_task` が `otherRuns` として報告し `in_progress` にしないこと、解放後に他方が開始
できることを検証する。

### Slice 1 の実装状況

Slice 1 は実装済みである。設計からの具体化と、意図的に後へ回した点は次のとおり。

- start は Public Work Item 更新と同じ経路（RBAC、workflow 遷移検証、revision CAS、
  idempotency receipt）を通し、Run と claim の put、`agent-run.started` audit event を同じ
  transaction に加える。receipt は `201` の `{ run, workItem }` を保存し、再送も同じ応答を返す。
- PATCH と comment の fence は、Run と claim を ConditionCheck で Work Item 更新・comment 保存と
  同じ transaction に入れて検証し、commit 後に lease を延長する。延長は `lastHeartbeatAt < now`
  を条件にするため、並行する mutation や heartbeat の順序が入れ替わっても lease は戻らない。
  延長の失敗で mutation を失敗にはしない。Run で fence する mutation は、Work Item の現在の担当者が
  Run の開始者である場合だけ受け付ける（`agent_run_forbidden`）。PATCH は revision CAS で、comment は
  comment 保存が既に持つ担当者の ConditionCheck で、読んだ後の担当変更と競合した mutation を確定しない。
- heartbeat と finish は Run 開始時の `instanceId` を必須とし、その hash を Run の条件式でも
  照合する。同じ credential を共有する別 instance は、他 instance の Run を延長・終了できない。
- `agentRunId` は `agentInstanceId` と一緒に送る。`agentInstanceId` だけの mutation は、別
  instance の claim がない場合だけ成功する。instance は credential の member と組で識別し、別の
  member が同じ instance ID を使っても他 member の claim や解放の記録とは一致しない。自分の claim を
  持つ場合は claim が指す Run を読み、Run ID を送った場合と同じく Run と claim の両方で fence する。
  claim がなく、その member と instance の revocation row がある場合は `agent_run_not_active` とする。
  revocation row は強整合で読み、mutation と同じ transaction でも ConditionCheck で再検証するため、
  人が解放した直後や解放と同時に届いた mutation、その後に別 instance が作業した後の mutation も止まる。
- heartbeat は Run の lease 更新と、claim row が同じ Run と instance を指すことの ConditionCheck を
  1 つの transaction で行う。claim を失った `active` Run は integrity error として延長しない。
  heartbeat は Work Item の現在の担当者だけが送れ、読んだ Work Item の revision を同じ transaction で
  検査する。担当が変わった後の前任者は lease を延長できないが、`finish_run` で閉じることはできる。
  finish も認可に使った Work Item の revision を同じ transaction で検査し、Project 移動などと競合した
  終了を確定しない。
- Work Item の削除と一括 archive は `active` Run を `released` にし、claim を削除する。Run が
  ない場合も claim がないことを同じ transaction で検査し、削除・archive と start の競合を防ぐ。
- Web の解放が Work Item の現在の担当者であることだけを根拠にする場合、読んだ Work Item の
  revision を同じ transaction で検査し、担当変更と競合した解放を確定しない。
- Run 一覧の可視性は Work Item を強整合で読んで判定する。index は閉じた直後の Run を `active` と
  返すことがあるため、一覧は各 Run を強整合で読み直し、要求した状態のものだけを返す（読み取りは
  同時 10 件まで）。Work Item の Run 履歴も同じく各 Run を強整合で読み直す。Web の Run パネルは
  解放の応答を表示に反映してから背景で再取得し、開いている間
  30 秒ごと、および `active` Run の lease が切れる直後に再取得し、停滞を表示する。新しい 20 件より前の
  Run がある場合は、表示が新しい Run に限られることを示す。
- `MUKUROJI_MCP_PROJECT_ID` を設定した MCP は、Project 外のタスクの Run を `ownRuns` / `otherRuns` に
  含めず、`heartbeat` と `finish_run` も `out_of_scope` で拒否する。
- `instanceId` hash と `credentialId` は保存し、Web の Run 一覧と Factory board の Run に `startedBy` として
  Team manager にだけ返す（#412）。API key の名前は Workspace の API key 一覧から引き、読めない場合は ID だけを返す。
  Public API の `AgentRun` は閉じた schema のため返さない。
- Team の Agent settings の `acceptNewRuns`（既定 `true`、この項目がない保存済み row も `true`）が `false` の間、
  start・resume・take over は `409 not_ready`（pointer `/acceptNewRuns`）で拒否する。いずれも設定 row の revision の
  ConditionCheck と一緒に確定するため、判定後に切り替わった場合も確定しない。実行中の Run はそのまま続く。
- MCP の `get_next_task` は、自 instance の Run があり、かつ Work Item がまだ `started` のものだけを
  `in_progress` とする。Run 一覧の index は結果整合のため、index にない `started` タスクはすべて
  claim を強整合で読み（同時 10 件ずつ）、自 instance の Run を `ownRuns` に含める。`get_task` の
  `activeRun`、`heartbeat` / `finish_run` の所有確認、mutation の fence も claim を読んで決めるため、
  開始直後や process 再起動直後でも同じ Run を扱える。所有は member と instance の組で判定し、claim の
  読み取りにも担当者を含める。それ以外の自 Run は `ownRuns` に残し、agent に
  `finish_run` を促す。
  Run のない `started` Work Item は自動では再開対象にしない（明示的な resume は
  [止まった Run の再開](#止まった-run-の再開) を参照）。
- take over は `POST /v1/work-items/{workItemId}/agent-runs/{runId}/take-over` で受け付ける。
  `allowTakeoverAfterLeaseExpiry` が `true`、Work Item と停滞 Run の担当者がどちらも credential の
  member、Work Item が `started`、Run が別 instance のもので lease が切れている場合だけ成功する。停滞 Run の `superseded`
  への更新（lease が切れたままであることを条件にする）、claim row の置き換え（停滞 Run の
  `runId`、instance、member をすべて保持していることを条件にする）、旧 instance の revocation row、新しい Run、Work Item revision と設定
  revision の ConditionCheck、旧 Run の `agent-run.taken-over` と新しい Run の `agent-run.started` の
  audit event、idempotency receipt を 1 つの transaction で確定
  する。heartbeat が先に lease を延長した場合は `agent_run_conflict` で拒否する。Run の読み取り後に
  finish、release、別の take over が先に確定して claim が消えた・置き換わった場合は Run を読み直し、
  `agent_run_not_active` を返す。停滞したままの Run を claim が保持していない場合だけ `503` にする。
  Work Item revision や設定 revision の ConditionCheck で取り消された場合は両方を読み直し、担当者の
  変更は `403`、`started` 以外への移動は `invalid_transition`、take over の無効化は
  `agent_run_takeover_disabled`、それ以外の変更は `409` として返す。
  Work Item の status は変えない。
- 後へ回した点: Agent settings の Web 編集画面（API は提供済み）。不整合は読み取り時に fail-closed で
  検出する。claim / Run 不整合の検査は後に
  [Agent Run の整合性検査](#agent-run-の整合性検査と手動修復) として追加した。

### Slice 2 の実装状況

- 実装済み（server と MCP）: `POST /v1/agent-runs/{runId}/reports`、report row と comment・Run の
  `reportCount`・lease・audit・receipt の単一 transaction、artifact URL の検証、Web 用の
  `GET /api/teams/{teamId}/work-items/{workItemId}/agent-run-reports`、`report_progress` の構造化 field。
  Collaboration の comment 作成は、信頼できる呼び出し元の書き込み（co-write）を同じ transaction に
  含められる。co-write 付きの作成は既存 comment の replay で失敗を隠さず、呼び出し元が分類する。
- 実装済み（Web と配布）: Work Item と task の詳細で、report を保存した comment の下に kind、検証結果、
  成果物 link、変更ファイル数を chip で表示する（blocker と handoff は判断待ちとして強調）。chip は一覧
  API が返す新しい report（既定 100 件、約 1 MB まで）に限り、それより古い comment は本文だけを表示する。
  `docs/coding-agent-mcp.md` に Claude Code / Codex / Kiro の設定例を置き、`mcp.mjs` は Node.js でも
  起動できる単一ファイルとして、同梱ライセンス一覧と checksum と一緒に build する。MCP は version と
  MCP API revision を持ち、server の `GET /api/health` が返す範囲と照合して非互換を警告する。変更は
  `CHANGELOG.md` に記録する。tag から GitHub Release を作る workflow は `docs/coding-agent-mcp.md` の付録にあり、
  workflow の追加に別の権限が要るため maintainer が追加する。

### Slice 3 の実装状況

Slice 3 は 3 つの変更に分けて入れ、すべて実装済み。

- 実装済み（Agent settings、Ready、brief）: Agent settings に `readyStatusIds`（最大 50 件、重複不可）、
  Team の `brief`、`projectBriefs`（最大 20 Project。古い MCP build がこの件数で検証するため、ADR 0099 で据え置いた）を追加した。brief はそれぞれ UTF-8 で 16 KiB まで、
  合計 128 KiB までとし、空白だけの brief は保存しない。保存は全体の置き換えで、省略した field は
  消える。保存前の row は新しい field を持たず、既定値（空の一覧と map）として読む。audit には
  `readyStatusIds` の変更と、brief の本文ではなく byte 数の変化を残す。Project brief は Team の Project に
  限り、読み取り（Web と Public API）では呼び出し元が閲覧できる Project の brief だけを返す。Web の保存では、
  編集者が閲覧できない Project の brief を受け付けず（`403`）、保存済みの値をそのまま残す。Team に属さない
  Project の brief は `400` とし、Team から外れた Project の保存済み brief は次の保存で消える。
  Public API の `AgentSettings` は閉じた response schema で property を追加できないため、Ready status と
  brief は新しい `GET /api/v1/agent-context` で返す。`AgentContext` は以後の Agent settings を追加できるよう
  閉じない object とし、client は知らない property を無視する。MCP はこの path がない古い server では既定値として動く。
  Run の start は `readyStatusIds` が空でなければ現在の status がその中にあることを確認し、なければ
  `409` と `not_ready` を返す。設定の revision は start の transaction で検査するため、並行した
  設定変更とも整合する。MCP の `get_next_task` は Ready でない候補を `skipped` の `not_ready` として除外し、
  `get_configuration` は `agentSettings.readyStatusIds` と `brief`（Team brief の後に設定 Project の
  brief を連結）を返す。`mukuroji://project/{projectId}/brief` resource も同じ内容を返し、
  `MUKUROJI_MCP_PROJECT_ID` を設定した MCP は別 Project の brief を `out_of_scope` で拒否する。
- 実装済み（受け入れ条件）: canonical Work Item の任意 field `acceptanceCriteria`（`{ id, text, satisfied }`、最大 20 件、
  `text` は前後の空白を除いて 1〜1,024 文字）。`id` は server が 32 桁の 16 進数で採番し、PATCH は一覧全体の置き換えで
  既存の条件を `id` で指す。空の一覧は属性を消し、保存前の row は属性を持たない。Web と Public API の PATCH で
  編集でき、`id` は読んだ一覧を指すため revision が古い PATCH は `409` とする。Agent Run に fence された Public PATCH は
  既存の条件の `satisfied` だけを変えられ、それ以外は `403`（`AcceptanceCriteriaChangeForbidden`）とする。変更は Work Item
  の audit の field change に残る。Agent settings に `requireAcceptanceCriteria` と `acceptanceCriteriaFieldId` を追加し、
  受け入れ条件がない（代替 custom field の値も空の）Work Item の start を `not_ready` とする。MCP の `get_next_task` は
  同じ判定で候補を除外し、`get_task` は受け入れ条件を返す。`update_task` の `acceptanceCriteria: [{ id, satisfied }]` は
  Public PATCH の `acceptanceCriteriaMarks` として送り、server が保存済みの一覧に重ねる。印だけを idempotency の
  範囲に入れるため、応答を失った後の再送は、その間に一覧が変わっても replay になる。Public API の `WorkItem` は閉じた response schema のため条件を含めず、
  `GET /api/v1/work-items/{workItemId}/acceptance-criteria` が一覧と読み取り時の Work Item `revision` を返す。
  2 つの設定は `GET /api/v1/agent-context` に加える。MCP はこの path がない古い server では条件なしとして動く。
- 実装済み（Web 編集画面）: Task と Team Issue の詳細に受け入れ条件の section を置き、進捗（達成数 / 全体）と各条件の
  状態を表示する。編集では条件の追加、削除、上下の並べ替え、文言と達成状態の変更ができる。draft は詳細 form の hidden field
  で送るため、他の項目と同じ PATCH、同じ revision で保存する。空欄、1,024 文字超、21 件以上は保存前に該当行へ error を出す。
  受け入れ条件を含む Task の更新は undo の対象にしない。revision が変わった（保存の成功や `409` の後に読み直した）ときは、
  form の他の項目と同じく draft を捨てて最新の一覧を表示する。設定画面には Team ごとの Agent settings panel を置き、
  Ready status、受け入れ条件の必須化と代替 custom field、Team brief、Project brief を編集する。編集できるのは Team の設定を
  変更できる member に限り、`403` の場合は読み取り専用で表示する。読み込みに失敗したときは、空の設定ではなく再試行を出す。

### Slice 4 の実装状況

- 実装済み（server）: `GET /api/teams/{teamId}/agent-runs`。Team の閲覧権限を確認し、次の 3 つから
  候補の Work Item を集める。どの読み取りも上限を持ち、上限で止まった場合は応答の
  `activeRunsHasMore`、`finishedRunsHasMore`、`startedWorkItemsHasMore` で示す。黙って切り捨てない。
  - `ActiveRunIndex` の lease の早い順に最大 100 件。index は結果整合のため、各 Run を強整合で
    読み直し、`active` のものだけを使う。1 つの Work Item に `active` Run が 2 件あれば claim の
    不変条件が壊れているため、`503` で fail-closed にする。
  - `FinishedRunIndex` から、直近 24 時間に `failed` 以外で終了した Run と、時期を問わず `failed` で終了した
    Run を、それぞれ終了の新しい順に最大 500 件読み、その Work Item を拾う。24 時間より前に `failed` 以外で
    終了した Run は読まないため、Team の終了済み Run の総数には依存しない。どちらかが 500 件で止まった場合は
    `finishedRunsHasMore: true` を返す。失敗の partition は解決済みの失敗も残るため、失敗の総数が 500 件を
    超える Team では古い失敗が欠けうる（[ADR 0006](adr/0006-finished-run-index.md)）。index の key がない
    既存の終了済み Run への付与は #365 の migration で行う。
  - `TeamStartedWorkItemIndex`（Team の `started` で archive されていない Work Item だけが載る sparse
    index）から、更新の新しい順に最大 300 件読む。他の status category の Work Item は読まない
    （[ADR 0098](adr/0098-team-started-work-item-index-and-board-continuation.md)）。
- 上限で止まった source があれば、応答に opaque な `continuation` を付ける。
  `GET /api/teams/{teamId}/agent-runs?continuation=...` は token にある source だけを続きから読み、
  次の token を返す。続きの page は最初の page の読み取り時刻で評価するため、24 時間の範囲、lane、
  lease の停滞判定、`generatedAt` は最初の page と同じになる。token は暗号化・認証され、
  閲覧者と Team に結び付く。作り替えた token、別の閲覧者や Team の token、各 store の cursor の Team が
  合わない token は `400` を返す。Web は「続きの Run とタスクを読み込む」で page を
  足し、同じ Work Item が複数の page に出た場合は先の page を使う。
- 候補の Work Item はそれぞれ強整合で読み直し、archive・削除済みと、閲覧できない Project のものを除く
  （`canAccessAssignedProject`）。`active` Run がなければ Work Item の Run 履歴から最新の 1 件を読む。
  「その後に新しい Run がない」はこの最新 1 件で判定する。読み取りは同時 10 件までとする。
- Run に report があれば、Work Item の最新 report を 1 件と、その comment を読む。tile の要約は report の
  kind、時刻、検証結果の件数、成果物の件数、変更ファイル数と、comment 本文から agent label を除いた
  先頭 256 文字である。本文は読み取り時に comment から取るため、編集・削除された comment の古い本文は
  board に残らない。削除済みなら本文の抜粋を返さない。
- `canRelease` は Work Item 詳細の Run 履歴と同じ規則（Run の開始者、Work Item の現在の担当者、または
  Team manager で、Work Item を更新できる member）で、`active` Run にだけ付ける。解放は既存の
  `POST /api/teams/{teamId}/agent-runs/{runId}/release` を使う。
- lane の判定は contracts の純関数 `classifyFactoryBoardItem` に置く。server はこれで lane に入らない
  Work Item を応答から除き、Web は応答の `generatedAt` を基準に同じ関数を適用する。lease 切れや 24 時間の
  経過による lane の移動は、次の再取得（focus、60 秒ごと、再読み込み操作）で反映される。server は lane を
  固定値として返さず、Web と同じ関数で判定するため、両者の判定は食い違わない。
  - 判断待ち: `active` Run の最新 report が `blocker` / `handoff`、または最新 Run が `paused` で終了し
    Work Item が `started`。`blocker` を出した後に lease が切れた Run は停滞より判断待ちを優先する。
  - 停滞 / 処理中: `active` Run の lease が切れているか。
  - 失敗: 最新 Run が `failed`。Work Item が完了・中止（`completed` / `canceled`）になるまでは期限なく残り、
    完了・中止の後は終了から 24 時間だけ出る。差し戻して `started` から外れた Work Item も残る。
  - 完了: 最新 Run が直近 24 時間に `completed`。
  - Run なし: 上のどれにも入らない `started` の Work Item（Run がない、または最新 Run が `released` など）。
- filter（runtime、assignee、Project）は Web で行う。応答は上の上限で有界なため、query parameter は
  設けない。
- 実装済み（Web）: Team の `/teams/{teamId}/factory` に Factory board を置き、サイドバーの Team view に
  入口を足した。lane は応答の `generatedAt` を基準に `classifyFactoryBoardItem` で分け、lease 残り時間も
  同じ時刻で表示する。端末の時計のずれで lane が server の判定と食い違わないためである。Run なしは
  処理中 lane の末尾に区切って出す。tile は Work Item title、agent 名と runtime、最新 report の kind・
  検証件数・本文の抜粋、lease 残り時間または終了時刻を表示し、進捗率は出さない。
- 再取得は focus 時、60 秒ごと、再読み込み操作で行う。board の読み取りは Work Item の Run パネル
  （30 秒）より重いため間隔を長くした。読み込み失敗は空の board ではなく error と再試行で示し、
  取得済みの board がある場合はそれを残したまま error を出す。上限に達した場合は欠けうることを示す。
- detail は既存の `GET .../agent-run-reports`（新しい 100 件）から選んだ Run の report を時系列で表示し、
  検証結果と成果物 link は Work Item の comment と同じ chip を使う。report ごとの本文は comment にあるため
  detail には最新 report の抜粋だけを出し、全文は「Work Item を開く」から読む。解放は Work Item 詳細と
  同じ確認と API を使い、`canRelease` の `active` Run にだけ出す。
- desktop は lane の横に detail を置き、phone は lane を縦に積み、tile を選ぶと detail に切り替わって
  「一覧に戻る」で元の tile に戻る。Storybook で 1440×900 と 390×844 を確認し、横方向の overflow がない
  ことを確かめた。
- 担当者は server が Cognito の profile から表示名とメールアドレスを読み、`assigneeName` と `assigneeEmail` として
  返す。読み取りは担当者ごとに 1 回、同時 10 件までとし、全体で 2 秒を超えたら残りを待たない。profile がない、
  読めない、または期限までに読めなかった場合も board は失敗させず、Web は表示名、メールアドレス、member ID の順に
  代わりを使う。読み取りの失敗は request の correlation ID、Team ID、error code だけを記録し、member を含みうる message は記録しない。filter の選択肢は
  表示名の順に並べ、同じ表示名の担当者には member ID を添える。

## 止まった Run の再開

`finish_run(paused)` で止めた、またはレビューで差し戻されて `started` に戻った Work Item は、
claim がないまま `started` に残る。同じ assignee がこれを続けるための resume を Slice 4 の後に足した。

- `POST /v1/work-items/{workItemId}/agent-runs/resume` は、credential の member が Work Item の
  assignee、Work Item が `started`、`resumableStatusIds` が空かその status を含み、`expectedRevision` が
  現在の revision と一致し、claim row がない場合だけ新しい `active` Run を作る。Run と claim の put、
  Work Item revision と設定 revision の ConditionCheck、start と同じ認可 snapshot（Project member の権限変更でも上がる member の status と version、Team と Project のアーカイブで上がる planning revision、Enterprise 管理の Workspace では Enterprise の control revision）の ConditionCheck、新しい Run の `agent-run.resumed` audit event
  （`metadata.resumedFromRunId` に直前の Run）、idempotency receipt を 1 つの transaction で確定する。Work Item の status は変えないため、
  レビュー待ちなどから作業中へ戻す場合は agent が続けて `move_task` を呼ぶ。
- 直前の Run は `agent-run-latest#<workItemId>` row を強整合で読んで決め、その `runId` を新しい Run の
  `resumedFromRunId` として保存する。resume の transaction はこの row がまだ同じ Run を指していることを条件に
  新しい Run へ置き換えるため、読み取り後に別の Run が始まると `409` になる。結果整合の Run 履歴 index は、
  この row がない（row の導入前に最後の Run が始まった）Work Item でだけ使う。最新 Run が `active` なら別 instance が作業中として
  `agent_run_conflict` を返す。Run が一度もない `started` Work Item（旧 MCP build や人の操作で
  開始されたもの）も明示的な resume はでき、その場合はリンクを持たない。
- `expectedPreviousRunId` を送ると、直前の Run がその Run でなければ `409` を返す。`get_next_task` が
  `paused` の Run を見て再開候補を示した後に、別の Run が始まって `failed` などで終わった場合に、
  人の判断が要る Run から自動で再開しないためである。指定しない resume（ユーザーが明示的に頼んだもの）は
  従来どおり直前の Run が何で終わっていても再開できる。
- 通常の start、再開、take over で始まる Run の `startedAt` は直前の Run の `startedAt` より必ず後にする（時計がずれていても 1 ms 後）。動かすのは `startedAt` だけで、
  `lastHeartbeatAt` と lease はこのサーバーの現在時刻から数えるため、再開直後の heartbeat と report は拒まれない。Run 履歴
  index は `startedAt#runId` の降順なので、`agent-run-latest` row が指す Run と履歴の先頭が一致する。履歴の
  1 ページ目で index にまだない最新 Run を補うときも、同じ順序の位置に入れて cursor と矛盾させない。
- MCP の `resume_task` は claim の判定を API に任せる。応答を失った再送は、その後に別 instance が再開していても
  同じ key の receipt を再生する。API が `agent_run_conflict` を返したときは claim を読み直し、自 instance が
  持っている場合だけ `already_running` に変える。`get_next_task` の候補から再開するときは
  `resumedFromRun.runId` を `previousRunId` に渡し、API の `expectedPreviousRunId` として送る。`get_next_task` は
  未解決の `blockedBy` がある Work Item を再開候補にせず、`skipped` に `blocked` として残す。
- 競合: 読み取り後に別 instance が claim を取った場合は claim を読み直して `agent_run_conflict`、
  ConditionCheck で取り消された場合は Work Item と設定を読み直し、担当者の変更は `403`、`started`
  以外への移動は `invalid_transition`、現在の status が `resumableStatusIds` から外れた場合は `not_resumable`、
  revision や設定のそれ以外の変更（現在の status を許したままの `resumableStatusIds` の変更を含む）は `409`、
  呼び出し元の認可 snapshot の変更は `409 WorkItemAuthorizationChanged` を返す。
- Public の `AgentRun` schema は閉じているため `resumedFromRunId` は載せず、応答の `resumedFromRun` で
  直前の Run を返す。設定値 `resumableStatusIds` は開いた `AgentContext` で返す。Web の内部 API の
  Run には `resumedFromRunId` を含める。
- MCP の `get_next_task` は、自 instance の Run を `in_progress` として返した後、Team が
  `resumableStatusIds` を選んでいる場合だけ、その status にある claim のない `started` タスクを優先順に見て
  最新 Run を 1 件ずつ読み、最新 Run が
  `paused` または `completed` で終了していれば `action=resume` と `resumedFromRun` を返す。最新 Run が
  `failed` / `released` のもの、Run がないものは人の判断を待つため候補にしない。`resumableStatusIds` の外の
  status にあるタスクは読み取らず、`skipped` にも出さない。再開候補の探索は新規タスクの選定とは別に
  最新 Run と依存関係の読み取りを合わせて 20 回までとし、それを超えたときや API が `429` を返したときは
  探索をやめ、最初に確認できなかったタスクを `skipped` の `resume_unchecked` として返す（示せないタスクが多くても、
  選定が止まったり rate limit を使い切ったりしない）。agent はそのタスクを自分で確かめるか、後で呼び直す。
  候補がなければ従来どおり
  Ready の新規タスクを選ぶ。`resumableStatusIds` が空の Team で再開候補を示さないのは、レビュー待ちで
  `paused` にした Work Item をすぐ再開してしまうためである。その場合 agent はユーザーの指示でだけ
  `resume_task` を呼ぶ。
- Web: Agent settings 画面に「再開できる status」を足し、`started` category の status だけを選べる。
  Work Item の Run パネルと Factory board（tile、ライン表示、detail）は、再開で始まった Run に
  「再開」の印を付ける。lane は既存どおり `classifyFactoryBoardItem` で決まり、再開した `active` Run は
  処理中または停滞に入る。

## Agent Run の整合性検査と手動修復

`bun run --silent agent-runs:integrity -- check` は `AgentRunsTable` を読むだけの検査で、修復はしない。
Team partition ごとに強整合の Query を上限付きで読み、partition を最後まで読めた Team だけを判定する。
各 page の Limit は残りの item 上限を超えない。強整合でも複数 page・複数 row は 1 つの snapshot ではなく、
page の間に Run が終わると claim のない Run に見えることがある。そのため違反が見つかった partition は
もう一度読み、2 回とも同じ違反が出たものだけを failure にする。片方だけの違反は並行書き込みとして
`unconfirmedFindings` に数え、失敗にしない。
`--team <workspaceId>/<teamId>` を省くと、key だけを射影した強整合の Scan で Team partition を列挙する。
列挙の読み取りも同じ上限に数える。

`--work-items-table <WorkItemsTable の名前>` を付けると、判定した partition の `active` Run ごとに、その
Work Item の row を強整合の GetItem で読む（射影は `issueId`・`key`・`createdAt`・`archivedAt` だけ。
key と `createdAt` は Run 行の作成世代と突き合わせるため、ADR 0149）。Work Item の
削除・archive は同じ transaction で `active` Run を解放するため、削除・archive 済みの Work Item に `active` Run が
残っていれば解放漏れである。Work Item を読んだ後に Run row を強整合でもう一度読み、まだ同じ Run が `active`
のときだけ failure にする（Run は `active` から `finished` へ一方向にしか変わらないため、Work Item を読んだ
時点でも `active` だった）。間に閉じた Run は `unconfirmedFindings` に数える。読んだ Work Item の数は
`workItemsChecked` に出る。どちらの GetItem も 1 page として同じ上限に数える。実行する role には
`WorkItemsTable` の `dynamodb:GetItem` も要る。

```sh
bun run --silent agent-runs:integrity -- check \
  --region ap-northeast-1 \
  --table mukuroji-agent-runs \
  --work-items-table mukuroji-work-items \
  --profile reviewed-operator \
  --page-size 100 --max-pages 1000 --max-items 100000 \
  --correlation-id <運用記録の ID>
```

出力は 1 行の JSON evidence で、`correlationId`、`checkedAt`、上限、読んだ page と item の数、row の種類別件数、
failure code ごとの件数と最大 5 件のサンプル（Workspace ID、Team ID、Work Item ID、Run ID）を含む。
member ID、instance hash、revocation row の sort key（両者の hash を含む）は出力しない。
AWS の error 本文も出力せず、error 名と `correlationId` だけを返す。exit code は `pass` が 0、
`fail` と上限で止まった `incomplete` が 1、引数や読み取りの失敗が 2 で、`incomplete` は合格にしない。
`AWS_ENDPOINT_URL` など SDK 標準の設定はそのまま効くため、ローカルでは Floci の table に対して実行できる。

検査する不変条件:

| failure code | 不変条件 |
| --- | --- |
| `AGENT_RUN_MULTIPLE_ACTIVE_RUNS` | 1 Work Item に `active` Run は 1 件まで |
| `AGENT_RUN_CLAIM_RUN_MISSING` / `AGENT_RUN_CLAIM_RUN_NOT_ACTIVE` / `AGENT_RUN_CLAIM_HOLDER_MISMATCH` | claim row の `runId` は同じ Work Item・member・instance の `active` Run を指す。`finished` Run に claim は残らない |
| `AGENT_RUN_ACTIVE_RUN_UNCLAIMED` | `active` Run はその Work Item の claim row が指す |
| `AGENT_RUN_INDEX_KEYS_MISMATCH` | Run row の `WorkItemRunIndex` / `ActiveRunIndex` / `FinishedRunIndex` の key 属性が Run の値と一致し、`active` だけが `ActiveRunIndex`、`finished` だけが `FinishedRunIndex` の key を持つ。`FinishedRunIndex` 導入前に閉じた Run は key がなくても失敗にせず、`legacyFinishedRunsWithoutIndexKeys` に数える |
| `AGENT_RUN_OUTBOX_KEY_INVALID` | Triage outbox key（`triage-failed-run`）は `failed` で終わった Run にだけあり、sort key が `<時刻>#<partition>#<runId>` |
| `AGENT_RUN_REVOCATION_ORPHANED` | revocation row は同じ Work Item・member・instance の `released` / `superseded` Run を指す。Run row は Work Item の削除後も残るため、削除済み Work Item の revocation も同じ条件で判定する |
| `AGENT_RUN_REVOCATION_BLOCKS_ACTIVE_RUN` | 同じ member と instance の `active` Run がある Work Item に revocation row は残らない |
| `AGENT_RUN_LATEST_RUN_INVALID` | `agent-run-latest` row は同じ Work Item の Run を指し、`active` Run があればそれを指す |
| `AGENT_RUN_WATERMARK_INVALID` | 停滞走査の watermark / resume は `<leaseExpiresAt>#<runId>` で、partition の Run を指し、その Run の lease より後ろにない |
| `AGENT_RUN_ROW_MALFORMED` / `AGENT_RUN_ROW_UNRECOGNIZED` / `AGENT_RUN_PARTITION_UNRESOLVED` | row が strict reader と同じ形で読め、既知の種類で、partition key が `<workspaceId>#team#<teamId>` |
| `AGENT_RUN_ACTIVE_RUN_WORK_ITEM_DELETED` | （`--work-items-table` 指定時）`active` Run の Work Item が存在し、その `createdAt` と key が Run 行の作成世代（`workItemCreatedAt` と `workItemKey`、ADR 0149）と一致する。削除後に同じ ID で作り直された Work Item に古い Run が残る場合も、世代が違うので「削除済み」として検出する（`createdAt` と `startedAt` の前後では判定しない）。Work Item 行の `createdAt` が canonical な UTC ISO として読めないか、key があって `ABC-123` 形式でなければ `AGENT_RUN_ACTIVE_RUN_WORK_ITEM_UNREADABLE` にする |
| `AGENT_RUN_ACTIVE_RUN_WORK_ITEM_ARCHIVED` | （`--work-items-table` 指定時）`active` Run の Work Item は archive されていない |
| `AGENT_RUN_ACTIVE_RUN_WORK_ITEM_UNREADABLE` | （`--work-items-table` 指定時）Work Item の row の `issueId` が Run と一致し、`createdAt` が canonical な UTC ISO（ミリ秒付き）として読め、`key` があれば `ABC-123` 形式で、`archivedAt` があれば時刻として読める。`createdAt` がない・canonical でない、または `key` が形式不正のときがこの failure で、key を持たない Work Item（key ができる前に作られたもの）は failure にしない |

report row、Agent settings の row、GitHub Actions への受け渡しの row（`agent-dispatch#`・`agent-dispatch-claim#`、件数は
`dispatches`）は件数だけを数え、内容は検査しない。受け渡しの row は 1 日で TTL が消す。

手動修復は検査の自動処理にせず、運用者が change record に `correlationId` を残して行う。どの修復も、
対象の row をサンプルの ID で強整合に読み直し、evidence と同じ状態であることを確かめてから、読んだ値を
条件にした conditional write で行う。書いた後に同じ Team を `--team` で再検査し、`pass` を確かめる。
修復は audit event を書かないため、change record が監査の記録になる。

| failure code | 手順 |
| --- | --- |
| `AGENT_RUN_CLAIM_RUN_MISSING` / `AGENT_RUN_CLAIM_RUN_NOT_ACTIVE` | Run row がない、または `finished` であることを読み直してから、claim row を `runId = <サンプルの runId>` 条件で削除する。claim の削除だけで Work Item は新しい start を受け付ける |
| `AGENT_RUN_ACTIVE_RUN_UNCLAIMED` / `AGENT_RUN_MULTIPLE_ACTIVE_RUNS` / `AGENT_RUN_CLAIM_HOLDER_MISMATCH` | claim が指していない `active` Run を解放する。1 つの transaction で、Run row を `state = active` 条件で `state=finished`、`outcome=released`、`finishedAt`、`finishedBy` に更新して `FinishedRunIndex` の key を書き、`activeRunPartition`・`activeRunSortKey`・`lastHeartbeatRequestAt` を外す。同じ transaction で Run row の member と instance hash から revocation row を put する。claim が指す Run は残す。claim が指す Run の member や instance が claim と違う場合は、その Run も同じ手順で解放し、claim を `runId` 条件で削除する |
| `AGENT_RUN_INDEX_KEYS_MISMATCH` | Run row の値から key 属性を書き直す。`active` は `activeRunSortKey = <leaseExpiresAt>#<runId>`、`finished` は `FinishedRunIndex` の key を書き、反対側の key を外す |
| `AGENT_RUN_OUTBOX_KEY_INVALID` | `failed` 以外の Run から `triageIndexPartition` と `triageIndexSortKey` を `outcome <> failed` 条件で外す。`failed` の Run で sort key が壊れている場合は `<finishedAt>#<partition>#<runId>` に書き直す |
| `AGENT_RUN_REVOCATION_BLOCKS_ACTIVE_RUN` | `active` Run が同じ member と instance のものであることを読み直してから revocation row を削除する |
| `AGENT_RUN_REVOCATION_ORPHANED` | 削除しない。revocation row は解放済み instance を止める tombstone なので、原因を調べてから判断する |
| `AGENT_RUN_LATEST_RUN_INVALID` | `active` Run があればその Run、なければ `WorkItemRunIndex` で最も新しい Run を指すよう、`runId = <読んだ値>` 条件で書き直す |
| `AGENT_RUN_WATERMARK_INVALID` | watermark row を削除する。次の停滞走査は先頭から読み直し、起票済みの Run は Triage の source claim で重複しない |
| `AGENT_RUN_ROW_MALFORMED` / `AGENT_RUN_ROW_UNRECOGNIZED` / `AGENT_RUN_PARTITION_UNRESOLVED` | 自動の手順はない。書き込んだ経路を特定し、PITR の時点と比べてから個別に直す |
| `AGENT_RUN_ACTIVE_RUN_WORK_ITEM_DELETED` / `AGENT_RUN_ACTIVE_RUN_WORK_ITEM_ARCHIVED` | Work Item が削除・archive 済み（または同じ ID の別の世代に替わっていること）を強整合で読み直してから、`AGENT_RUN_ACTIVE_RUN_UNCLAIMED` と同じ 1 つの transaction で Run を `released` として閉じ、revocation row を put し、claim row があれば `runId = <サンプルの runId>` 条件で削除する。Work Item の削除・archive 時と同じ結果になる。解放しなかった削除・archive の経路も特定する |
| `AGENT_RUN_ACTIVE_RUN_WORK_ITEM_UNREADABLE` | 自動の手順はない。Work Items 側の検査（`work-items:integrity`）で row を確かめてから個別に直す |

## 後続 Phase

- GitHub adapter を `ConnectorAdapter` 境界の後ろに実装し、report の `pull-request` artifact を
  external link と突き合わせて CI、レビュー、merge 状態を取り込む。
- 完了 Gate（[Work Item configuration](work-item-configuration.md#完了-gate)）は、受け入れ条件・人の承認・
  報告された pull request の merge・check・review を `complete` 遷移で server が検証する。bot review を review と
  分けて扱うこと、branch protection が求める check と review の数を読むことは後で決める。
- token 費用を analytics に追加し、stage 別 lead time と Run の成功 / 手戻り率（「期間サマリー」）を
  Analytics engine の metric と snapshot に統合する。
- planner / implementer / reviewer の役割（`role`）を Run に持たせる。Run の連鎖は、`paused` の Run を
  `resume_task` で続けた Run が `resumedFromRunId` で前の Run を指し、Run 履歴に連鎖として表示される形で表す。
  役割、handoff report の構造化された引き継ぎ、reviewer の判定を Gate（bot review 条件、#353 の GitHub 連携に依存）に
  つなぐこと、役割ごとの lease 既定値は、利用者の運用が固まってから決める。

## 決定事項と保留

決定済み:

- 責任者は人間の member のまま、runtime と instance は Run に記録する。
- lease は tool 呼び出しで延長し、停滞は人が判断する。自動 take over は既定で無効。
- Ready は Agent settings が指す workflow status で表し、workflow configuration の schema は変えない。
- Run のない `started` Work Item は Ready に含めず自動でも拾わないが、assignee は resume で明示的に
  続けられる。`get_next_task` が再開候補として示すのは、Team が選んだ再開可能 status にあり、最新 Run が
  `paused` / `completed` で終わったものだけとする。
- Run と report は public API の Work Item sub-resource とし、新しい scope を作らない。

保留:

- `leaseMinutes` の既定値 30 分が実際の作業間隔に合うか。Slice 1 の運用で見直す。
- report を Update Feed に出すか。blocker・handoff・失敗・停滞は担当者に通知し、それ以外の report は
  comment の既存配信に任せる。
- Kiro と Codex の resources / prompts 対応。確認結果を `docs/coding-agent-mcp.md` に記す。
