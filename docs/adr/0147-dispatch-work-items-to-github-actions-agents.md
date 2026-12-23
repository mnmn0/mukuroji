# 0147. Work Item を GitHub Actions 上の coding agent に `repository_dispatch` で渡し、agent の個人 API key は Actions の OIDC token と 1 回だけ引き換える

- 状態: 提案
- 日付: 2026-12-15
- 関連: Issue #931、ADR 0029（Software factory の deploy 単位）、ADR 0061（agent の token 使用量）、ADR 0079（GitHub App）、ADR 0137（Project ごとの agent runtime policy）、[docs/software-factory.md](../software-factory.md)、[docs/github-integration.md](../github-integration.md)

## 背景

Software factory の Phase 1 は pull 型だけである。member が手元で coding agent を起動し、MCP（`server/dist/mcp.mjs`）が
Public API の client として Work Item を取る（`docs/software-factory.md`「目的と境界」の非目標）。手元の machine を
開けておけない member や、小さな Ready の Work Item を任せたいだけの member は、Web から「この Work Item を agent に渡す」
操作がほしい（#931）。

渡す先は GitHub Actions 上の Claude Code（`anthropics/claude-code-action@v1`）とする。Actions の実行時間は利用者の GitHub の
負担で、mukuroji の AWS 費用はほぼ増やさない方針である。新しい table・index・queue・Lambda は足さない。

前提は次のとおり。

- GitHub App（ADR 0079）はすでに repository を Team（と任意の Project）に link し、installation token を発行できる。
  1 つの deploy は 1 つの Workspace（`MUKUROJI_WORKSPACE_DIRECTORY_ID`）を扱い、App もその Workspace 専用である。
- Agent Run の開始は Public API の application 層 1 か所で判定し、credential の actor が Work Item の assignee と一致すること、
  Ready、Project の runtime policy（ADR 0137）、claim の不在を fence する。MCP はこの Public API を呼ぶ。
- agent は member の個人 API key（`work-items:read` / `work-items:write`）で動く。個人 API key の発行は Workspace の
  policy と member の権限で決まる。
- repository を読める人は、その repository の workflow run の event payload を読める。

## 決定

1. 渡し方は 3 段にし、PR を 3 つに分ける。
   1. **dispatch（PR 1）**: member が Web で Work Item と repository を選ぶ。server は dispatch row と claim row を記録し、
      GitHub App の installation token で `POST /repos/{owner}/{repo}/dispatches`（`event_type` は `mukuroji-agent-run`）を送る。
      送り先の `owner/repo` は link が持つ名前ではなく、送る直前に repository ID を `GET /repositories/{id}` で読んだ名前にする。
      POST は、Lambda の呼び出しの残り時間から POST の最大 10 秒と結果を書く 3 秒を引いた時刻までにしか始めない（残り時間を
      読めない Bun の開発サーバーでは要求の開始から 7 秒）。名前の読み取りと送信用 token の発行もその時刻で待つのをやめ、遅れて
      発行された token は失効させる。認証や読み取りでその時刻を過ぎた要求は、dispatch row も claim も書かずに
      `503 AgentDispatchGitHubUnavailable` で答え、同じ key ですぐ送り直せる（予約前の audit の読み取りに失敗していた要求は、
      同じく何も書かずにその読み取りの失敗を返す。どちらも、同じ key の並行要求が先に予約していればその再送として答える）。名前の読み取りと token の発行は、その時刻を
      過ぎていれば始めない。記録の後で間に合わなくなった要求は送らずに `failed` にして claim を外し、
      `409 AgentDispatchFailed`（新しい key で送り直す）で答える。GitHub に送れなかった・断られた要求で `failed` を書けなかった
      ときは claim が残るので、新しい key は `dispatch-pending` で断られる。その要求は `409 AgentDispatchConflict` で答え、
      同じ key の再送を求める。記録から 1 分後の同じ key の再送が `failed` にして claim を外し、`409 AgentDispatchFailed` を
      返すので、そのあと新しい key で送り直す。記録の書き込み自体が遅れて Lambda が先に終わった場合も同じで、再送がなくても
      claim は 30 分で切れる。予約・確定・失敗の audit event は、それぞれを書いた時刻で記録する。
      dispatch row は `sending` で記録し、GitHub が受け取ったら `sending` を条件に `dispatched` にする。名前が link と
      違えば同じ更新で `repository` をその名前に書き換え、応答と再送の応答の Actions の URL もそれを指す。
   2. **token 交換（PR 2）**: workflow は Actions の OIDC token（`iss` は `https://token.actions.githubusercontent.com`、
      `aud` はアプリの origin）と `{ teamId, dispatchId }` を `POST /api/integrations/github/agent-token` に送る。server は
      token の署名と `repository_id` が dispatch の repository であること、`event_name` が `repository_dispatch` であることを
      確かめ、dispatch を `dispatched` から `exchanged` に 1 回だけ進める（記録から 30 分以内）。同じ transaction の後で
      dispatcher の個人 API key（`issuance: 'personal'`、scope は `work-items:read` と `work-items:write`、有効期限 6 時間、
      名前は `GitHub agent <Work Item key>`）を発行し、MCP の環境（API の URL、`teamId`、`assigneeId`、`projectId`、
      runtime `claude-code`、`agentName`、`instanceId` = `dispatchId`）を返す。
   3. **Web と手順（PR 3）**: Work Item 詳細のボタン、`docs/guide/coding-agent.md` の手順、`docs/examples/` の workflow 例。
   agent はその後、既存の MCP（`start_task`・`report_progress`・`finish_run`）で Run を始めて閉じる。assignee の一致、Ready、
   runtime policy、claim の fence はそのまま効き、dispatch のための例外は作らない。
2. dispatch row は AgentRunsTable の Team partition（`<directoryId>#team#<teamId>`）に置く。sort key は
   `agent-dispatch#<dispatchId>`、`entityType = agent-dispatch`。field は `schemaVersion`・`workspaceId`・`teamId`・
   `dispatchId`・`workItemId`・`workItemKey`（あれば）・`workItemCreatedAt`（予約で読んだ Work Item の作成時刻）・`memberId`・`repositoryId`・`installationId`・`repository`・
   `state`（`sending` / `dispatched` / `failed` / `exchanged`）・`createdAt`・`exchangeDeadline`（作成から 30 分）。
   `dispatchId` は `dsp_` に、Workspace・Team・Work Item・member・Idempotency-Key の SHA-256 の先頭 32 桁（16 進）を続ける。
   行は作成から 1 日で DynamoDB TTL が消す。TTL 属性は AgentRunsTable にすでにある `usageExpiresAt`（ADR 0061）を使う。
3. claim row は sort key `agent-dispatch-claim#<sha256(workItemId)>`、`expiresAt` は `exchangeDeadline` と同じで、
   「行がない、または `expiresAt` を過ぎた」条件で put する。Agent Run の claim（`agent-run-claim#`）とは別の行にし、dispatch は
   Run の claim を取らない。Run を始めるのは agent の `start_task` である。dispatch row・claim row・Agent Run の claim がない
   ことの ConditionCheck・Team の Agent settings の revision・Project agent policy の revision・Work Item の revision と作成時刻（同じ ID・revision で作り直された Work Item を区別する）・選んだ
   repository の link（Planning table の `GITHUB_REPOSITORY#<repositoryId>`）の revision・呼び出した人の権限（Work Item の
   コメントと同じ fence: Team・Project の有効性、Workspace の member 行、Project の member 行または Enterprise の付与）・
   Workspace の個人 API key の方針（Developer Platform table の `POLICY#PERSONALCREDENTIALS` の version、行がなければ
   ないこと）・audit event `agent-run.dispatched` を 1 つの transaction で書く。判定から commit までに assignee、status、Project、設定、
   link（外す、別の Team・Project に移す）、呼び出した人の権限、個人 API key の方針が変われば dispatch は記録されず、server は読み直して今の理由（link なら `no-linked-repository` か
   `409 AgentDispatchRepositoryNotLinked`）を返す。
4. 可否の判定は閉じた理由の一覧（contract の `AGENT_RUN_DISPATCH_BLOCKED_REASONS`）を順に見て、最初に当たったものを返す。
   `github-app-not-configured`（App がない、または App がこの Workspace のものでない）→ `web-app-origin-not-configured`
   （server の `WEB_APP_ORIGINS` が空。workflow が交換に行く `origin` を渡せないので、claim を取る前に断る）→
   `no-linked-repository` → `not-assignee` →
   `no-edit-access`（Work Item を編集できない）→ `personal-credentials-disabled` → `not-accepting-runs` → `runtime-not-allowed`（Project が `claude-code` を許していない）→
   `active-run` → `not-ready`（`start_task` と同じ Ready 条件。アーカイブ済みの Work Item もここで断る）→ `dispatch-pending`。
   候補の repository は、Work Item の Team に Project なしで link されたものと、Work Item の Project に link されたものである。
   dispatch は assignee 本人だけができる。agent は dispatcher の個人 API key で動き、Run の actor は assignee と一致しないと
   始まらないからである。
5. route は Cognito session の内部 API とする。
   - `GET /api/teams/:teamId/work-items/:workItemId/agent-runs/dispatch-options`: Work Item の viewer に
     `{ available, blockedReason?, repositories[] }` を返す。Work Item や Team がないときも、Team や Project を見られないときも
     同じ `404`（`Issue was not found.`）にして、見られない Work Item があることを答えない。Enterprise の権限に Team の
     `work-items.read` がなく、request の guard が Work Item を読む前に断る場合（`403 WorkspacePermissionDenied`）も、
     この route だけは同じ `404` にする。Enterprise の呼び出し元の `no-edit-access` は、POST の route が
     `work-items.write` から導く Project の member 権限（Project の Work Item はその Project、Project のない Work Item は Team の
     `teams.write` か Team のどれかの Project）と同じ条件で判定する。予約の transaction は、Project のない Work Item でも
     認可に使った Project の member 行（Enterprise の権限なら CONTROL の版）を条件に入れ、commit 前に外された権限では送らない。
   - `POST /api/teams/:teamId/work-items/:workItemId/agent-runs/dispatches`: body `{ repositoryId, expectedCreatedAt, expectedKey }`、
     `Idempotency-Key` 必須。`expectedCreatedAt`・`expectedKey`（key のない Work Item は `null`）は assignee の画面が表示している
     Work Item の作成時刻と key で、server が読んだ Work Item と違えば（画面を開いた後に同じ ID で作り直されていれば）
     `409 AgentDispatchWorkItemChanged` で断り、予約しない。担当者が見ていない Work Item を渡さないためで、予約の transaction は
     読んだ作成時刻と key で fence するので、判定から commit までに作り直されても同じである。
     Work Item の member 権限を求め、同じ判定で断る（`409 AgentDispatchBlocked` と `blockedReason`）。応答は `201`
     `{ dispatch: { dispatchId, repository, state, createdAt }, actionsUrl }`。
   Enterprise の権限は `work-items.read` / `work-items.write`。Software factory を外した deploy では既存の gate が `503` で断る。
6. 同じ Idempotency-Key の再送は記録済みの dispatch を返し、GitHub に送り直さない。別の repository への再送と、
   同じ key を別の Work Item などほかの要求に使ったときは `409 IdempotencyKeyReused`（audit event の ID が key から決まるので、
   予約の transaction が audit の put で失敗したら、その ID の event が別の entity のものかを読んで見分ける）。event が同じ
   dispatch のもので dispatch row がないときは、row が TTL で消えた後の再送なので `409 IdempotencyKeyExpired` で答え、
   利用者は新しい key で送り直す。この区別は audit event が残っている間だけ保証する（`AUDIT_RETENTION_DAYS`、既定 2,555 日、
   1 日以上）。保存期間を過ぎて event も消えた key は新しい要求として扱い、受け渡しをもう一度送る。dispatch row の
   1 日の TTL と合わせて保存期間を 1 日にした環境では、消えた後の再送が二重起動になりうるので、それを受け入れる場合だけ短くする。
   dispatch ID は repository を含まないので、event の metadata の `repositoryId` が違えば
   `IdempotencyKeyReused` にする。GitHub が受け取らなかった dispatch は `failed` にして claim を外し、audit event
   `agent-run.dispatch-failed` を書く。応答は拒否なら `502 AgentDispatchGitHubRejected`、到達できなければ
   `503 AgentDispatchGitHubUnavailable`。同じ key の再送は `409 AgentDispatchFailed` にし、利用者は新しい key で送り直す。
   audit event の ID は key から決まるので、同じ key で記録し直すと audit の put が衝突するためである。GitHub が実は受け取って
   いても、交換は `dispatched` の dispatch だけを受け付けるので、`failed` の dispatch の workflow は credential を得られない。
   GitHub が受け取ったあと `dispatched` への更新を 3 回試しても書けなければ、`failed` にして claim を外し
   `409 AgentDispatchFailed` で答える（応答と audit は「受け渡しを確定できなかった」とし、GitHub の拒否とは言わない）。
   `failed` の記録も 3 回とも書けなければ dispatch row を強整合で読み直し、応答を失っただけで `dispatched` が書けていれば
   成功として答え、`sending` のままか読めなければ失敗と断定せずに `409 AgentDispatchConflict` で同じ key での再送を求める。
   dispatch は `sending` のまま残り、交換は断られ、claim は期限で切れる。同じ key の再送が記録から 1 分以上たった `sending` の dispatch を見つけたら、`sending` を条件に
   `failed` にして claim を外し `409 AgentDispatchFailed` で答える。1 分未満なら最初の要求がまだ送っているかもしれない
   （API の Lambda は 20 秒で打ち切られる）ので触れずに `409 AgentDispatchConflict` で答える。ここで `failed` にして claim を
   外すと、新しい key の要求が 2 つ目のイベントを送れてしまうためである。claim は直前に読んでその dispatch を指すときだけ外し、期限切れの後に別の dispatch が
   取った claim や消えた claim には触れずに `failed` だけを書く。最初の要求がまだ送信中でも、条件付きの更新でどちらか一方の結果だけが残り、
   `failed` になった dispatch を最初の要求が `dispatched` にすることはない。送信の応答を失って GitHub が受け取ったか
   分からない場合も同じで、`dispatched` にならない限り workflow は credential を得られず、再送が成功と答えることもない。
   commit と同時に書く `agent-run.dispatched` は送信前の予約（`sending`）の記録で、GitHub に届いたことは示さない。
   GitHub が受け取って `dispatched` にした更新と同じ transaction で `agent-run.dispatch-confirmed` を書くので、audit だけで
   受け取りを確定した受け渡しと、予約のまま止まったものを見分けられる。`agent-run.dispatch-confirmed` と
   `agent-run.dispatch-failed` の event ID は key だけでなく予約した dispatch（ID と記録時刻）からも決める。予約の event が
   保存期間で消えて同じ key が新しい要求として通ったとき、前の dispatch の結果の event が新しい dispatch の確定や失敗の記録を妨げないためである。
   同じ理由で、`dispatched`・`failed`・名前の記録の更新は dispatch row の `createdAt` を、claim の解放は claim の期限（予約から決まる）を
   条件にし、前の予約を読んだ要求が同じ ID の新しい予約を確定・失敗にしたり、その claim を外したりしない。dispatch row がない要求は、
   今の可否を判定する前に予約の audit event を読み、key の使い回しと期限切れを先に答える。この読み取りだけが失敗したときは、
   送れる要求なら予約の transaction に進む（audit の条件付き put が使い回しを拒む）。送れない要求は今の拒否で答えず元の失敗を返し、
   予約が拒まれて key の状態もわからないときは送らずに `409 AgentDispatchConflict` で同じ key の再送を求める。
   今の可否や repository で断るときは、その理由にかかわらず、同じ key の並行要求が読み取りの後に予約したかもしれないので
   dispatch row を読み直し、あれば再送として答える。予約が拒まれた後や断る前、予約前の audit event から並行予約を見つけたときに、同じ key の並行予約を再送として答えるのは、
   Work Item を読み直して呼び出した人が今も編集できるときだけにし、その時点の Project で答える。audit を読めなかった要求が
   送信期限を過ぎて予約できないときも、期限切れではなく読み取りの失敗を返す。
   再送で repository の今の名前を記録し直すときは、読んだ名前のままであることを条件に書き、別の再送が先に新しい名前を
   書いていればそちらを読み直して答える。読み直せなければ古い名前を答えず `409 AgentDispatchConflict` で同じ key の再送を求める。名前を読み直すのは、同じ installation の link が今も dispatch の Team（Project なし）か
   Work Item の Project にあるときだけで、管理者が link を外したり移したりした後の再送は記録した名前のまま答え、GitHub を読まない。
   別の再送と競合して読み直すたびにも link を確かめ直す。再送での名前の読み取り（競合後の読み直しを含む）は送信と同じ期限で
   打ち切り、間に合わなければ記録した名前で答えるので、GitHub が遅くても記録済みの結果を返せる。
   `agent-run.dispatch-confirmed` と `agent-run.dispatch-failed` は、再送が書いたときも予約した要求の correlation ID を持つ
   （dispatch row に保存する）。1 つの ID で予約から結果までを追え、再送した要求自身の ID は診断ログに残す。
   予約の transaction が `AgentRunError` 以外（接続が切れたなど）で失敗したときは、書けたかどうかを dispatch row で読み直す。
   row があるか読めなければ送らずに `409 AgentDispatchConflict` で同じ key の再送を求め、再送が上の手順で確定させる。
   row がなければ予約は書かれていないので元の失敗を返し、同じ key ですぐ送り直せる。
7. `client_payload` は `origin`（アプリの正規 origin）・`teamId`・`workItemId`・`workItemKey`・`dispatchId` だけにする
   （GitHub の上限 10 property の内）。credential や本文は入れない。`dispatchId` だけでは何もできず、その repository の
   workflow だけが得られる OIDC token と組にしたときだけ、1 回、30 分以内に引き換えられる。
8. GitHub App の Repository permissions は Contents を Read and write にする。`repository_dispatch` に必要で、Software factory を
   使う deploy だけが変える。既存の App は install 先で権限の変更を承認するまで dispatch が拒否される（`502`）。
   書ける token は dispatch のたびにその repository だけ（`repository_ids`）・Contents write と Metadata read だけで発行し、
   送ったら失効させる。失効は待たずに結果を返し、GitHub が受け取った dispatch の確定を失効の遅れで止めない（失効しそこねた
   token も 1 時間で切れる）。同期や読み取りに使い回す installation token は、installation の権限をすべて `read` に下げて発行し直し
   （`workflows` のように `read` のない権限は外す）
   （下げる前の token は、下げた token を発行できなかったときも待たずに失効させる）、Contents write を持たない。下げた権限は
   installation ごとに 6 時間覚え、その間は最初から `read` だけで発行する（GitHub が断ったら権限が変わったとみて覚え直す。
   足された権限は覚え直すまで読めない）ので、
   同期が書ける token の発行と失効に毎回頼ることはない。
9. Agent Run の整合性検査は 2 種類の行を `agent-dispatch` / `agent-dispatch-claim` として見分け、件数 `dispatches` に数え、
   内容は検査しない（Agent settings と同じ扱い）。tenant の export と削除は、行の `workspaceId` で AgentRunsTable の他の行と
   同じように見つける。
10. 交換（PR 2）は Cognito も API key も使わない公開 endpoint で、要求全体を信頼しない。
    - OIDC token は server が手元で検証する。署名は RS256 だけを受け付け、鍵は
      `https://token.actions.githubusercontent.com/.well-known/jwks` から読んで 1 時間使い回す。知らない `kid` の token が来たら
      読み直すが、読み直しは 1 分に 1 回まで、1 回 5 秒で打ち切る。読み直しに失敗しても、前に読めた鍵は使い続ける。ただし最後に
      読めてから 1 日を過ぎた鍵は使わず、`503` で断る（GitHub が外した鍵は、読み直せない間も 1 日で効かなくなる）。`iss` は完全一致、`aud` は deploy の正規 origin
      （`WEB_APP_ORIGINS` の先頭。PR 1 が `client_payload` の `origin` に入れる値）で、origin がない deploy はすべて `503` で断る。
      `exp`・`nbf`・`iat` は 30 秒のずれを許す。`repository_id`・`repository`・`event_name`・`run_id`・`actor` がない token は断る。
    - dispatch は deploy の Workspace（`MUKUROJI_WORKSPACE_DIRECTORY_ID`）の、body の `teamId` の Team partition だけで探す。
      token が不正、dispatch がない、`repository_id` が dispatch の repository でない、`event_name` が `repository_dispatch`
      でない、`dispatched` でない、`exchangeDeadline` を過ぎた、のどれも同じ `401 AgentTokenExchangeRejected` にし、どれに当たった
      かは server の log にだけ書く。endpoint から dispatch の有無を探れないようにするためである。body の形が壊れていれば、
      token が正しいときだけ `400 InvalidAgentTokenExchange` にする。body は 1 KiB まで（超えれば `413`）。
    - dispatch は「`dispatched` で `exchangeDeadline` が今より後」を条件に `exchanged` にし、`exchangedAt` を書く。今の時刻は
      書く前に取るので、期限の直前に読んだ交換が期限を過ぎてから table に届くことがある。その間に別の dispatch が切れた claim を
      取っていれば、両方の repository に key が渡りうる。そこで同じ transaction で、claim row が今もこの dispatch
      （`dispatchId` と `expiresAt`）を指すことも条件にする。同じ transaction で audit event `agent-run.dispatch-exchanged` を書く。actor は service `github-actions:<repositoryId>` で、
      `metadata` に token の `run_id`・`repository`・`actor` を持つ。
    - claim row は残し、`expiresAt` で切れるのを待つ。交換から agent の `start_task` までの間は Agent Run の claim がまだないので、
      残した claim がその間の 2 件目の dispatch を止め、`start_task` の後は Run の claim が引き継ぐ。
    - 消費の後で、dispatcher が今も Workspace の有効な member であること、今も Work Item の assignee であること、今も個人 API key
      を発行できること（Web の `POST /api/developer/me/api-keys` と同じく、Workspace での `work-items.write` と Workspace の policy）
      を確かめる。どれかが外れれば `403 AgentTokenExchangeForbidden` と `reason`（`member-inactive` / `not-assignee` /
      `personal-credentials-disabled`。contract の `AGENT_RUN_DISPATCH_EXCHANGE_FORBIDDEN_REASONS`）を返す。dispatch は
      `exchanged` のまま戻さず、member は claim が切れてから渡し直す。
    - repository は予約した Work Item の世代（作成時刻と key、ADR 0149）に対して選ばれたので、予約に Work Item の作成時刻も
      記録し、交換で読んだ Work Item の世代と比べる。予約の後に削除され同じ ID で作り直された Work Item は、担当者が同じでも
      `not-assignee` として key を渡さない。repository は予約したときの Project の候補から選ぶので、予約に Work Item の
      Project（`workItemProjectId`、なければ省く）も記録し、交換で読んだ Project と違えば（移った・なくなった・付いた）同じく
      `not-assignee` にする。
    - 交換の後の変更は、agent の着手で止める。交換の応答は Work Item の作成時刻と、key の書き込みを fence した revision を
      返す。workflow 例の agent は `get_task` に交換の作成時刻と key（`expectedCreatedAt`・`expectedKey`）を渡し、MCP はその ID の
      Work Item が違えば中身を返さずに `conflict` にするので、作り直された別の Work Item の本文や受け入れ条件は agent に渡らない。agent はそのとき着手せずに止まる。同じなら `start_task` に交換の revision
      （`expectedRevision`）と作成時刻・key（`expectedCreatedAt`・`expectedKey`、key がなければ `null`）を渡す。着手の transaction は読んだ revision と世代で
      fence されるので、交換の後に Project の移動などで revision が進めば、また同じ ID で作り直されていれば `conflict` で
      着手しない。着手を断られた agent は `report_progress` を呼ばず job の log に理由を出して止まる（Run のない報告は今の
      Work Item を読み直して書くので、作り直された別の Work Item に古い依頼の報告を残さない）。MCP は交換で読んだ Project に絞られる。
      交換で Project のなかった Work Item では MCP は Project に絞られないので、agent は `get_task` に交換の Project
      （`expectedProjectId`、なければ `null`）も渡し、MCP は交換の後で別の Project へ移ったタスクの中身を返さずに `conflict` にする。
      関連 Document や質問の続きを読む tool は渡したときの Project を受け取らないので、workflow 例の agent は `start_task` が通るまでそれらを呼ばない。
      着手できた agent だけが Run ID を checkout の外（job の `$RUNNER_TEMP`、`--add-dir` で agent に書かせる）の印の file に書き、workflow 例の最後の step はそれがなければ job を失敗にする（着手しないまま正常に終わった job も緑にしない。repository の file や `git clean` は判定に混ざらない）。この step は agent の step が失敗したときも動き（準備の step で止まった job では動かない）、印がないときは着手後に印を書けず止まった場合もあるので、また着手した後で agent の step が失敗したときも、渡し直す前に Mukuroji で Work Item の状態を確かめるよう案内する。
    - key の `api-key.created` の audit event は、交換の `agent-run.dispatch-exchanged` と同じ correlation ID を持つ。
    - 確かめてから key を書くまでの間の変更も拾う。確かめた行を、key の書き込みと同じ transaction の条件にする。対象は
      Workspace の policy、Work Item の revision と世代（作成時刻と key。ADR 0149）、dispatcher の member 行（発行資格を読む前に読んだ version で有効なこと。
      role の変更も version を進めるので、資格を読んだ後の変更はすべて書き込みを止める）、発行資格を決めた Enterprise の
      CONTROL・OrgUnit の revision（従来の Workspace role で決まる member でも、読んだ後に Enterprise の割り当てが足されれば資格が変わるので付ける）、
      消費で確かめたのと同じ claim row の条件（今もこの dispatch の `dispatchId` と `expiresAt` を指す）である。claim を付けるのは、
      消費が期限の直前で、確かめる間に予約の期限が過ぎて後の予約が claim を取ったとき、先の repository に key が渡らないようにする
      ためである。claim の条件で負けたときは、消費で claim を失ったときと同じ `401 AgentTokenExchangeRejected` にする。policy 以外は別 module の table の行なので、それぞれの module が作った条件を
      Developer Platform の書き込みに渡す（予約の transaction で Developer Platform の policy の条件を使うのと同じ向きの借り方）。
      Developer Platform の port は SDK の型を持たない条件（table・key・式・値）で受け、DynamoDB の store が `ConditionCheck`
      にする。担当を外して戻した場合も revision が進むので、どれかが変わっていれば key は書かれない。条件で負けたら確認を
      やり直して、外れた理由（`member-inactive` / `not-assignee` / `personal-credentials-disabled`）を返す。確認が通っても
      Work Item の revision・世代が違えば `not-assignee` にし、何も変わっていなければ元のエラーを返す。key の書き込みより
      後の変更は、交換が済んだ後の変更と同じ扱いになる。in-memory の store は他 module の条件を評価しない。
    - sign-in の group（system administrator と、Enterprise の権限が対応づける directory group）は identity provider にあり、
      table の行ではないので書き込みの条件にできない。key を書いた後で group を読み直し、変わっていれば発行資格を決め直す。
      資格がなくなっていれば key を返さずに失効させ、その理由（`member-inactive` / `personal-credentials-disabled`）にする。
      group や資格の読み直し自体が失敗したときも key を返さずに失効させ、`503` にする。どちらも secret を渡していない key を
      残さないためで、後の渡し直しは新しい key を作るだけで前の key に触れない。読み直しより後の group の変更は、交換が済んだ
      後の変更と同じ扱いになる。失効は一度だけ試み、失敗すれば log に書く。そのときも secret は応答に出ないので誰も使えないが、
      key は 6 時間後に切れるまで active のまま一覧に残る。
    - key の名前は `GitHub agent <Work Item key>`（key のない Work Item は `dispatchId`）。応答は `Cache-Control: no-store` で、
      token は log にも audit にも書かない。
    - Software factory を外した deploy では既存の gate が `503` で断り、GitHub App のない deploy は webhook と同じく `404` にする。
      読み取り専用の保守中は credential を発行する書き込みなので断る（読み取り専用でも通す `POST` の一覧に載せない）。

## 検討した選択肢

- GitHub の issue を Copilot や Claude に assign する: GitHub 側の coding agent に任せられ、mukuroji の実装は小さい。
  ただし GitHub に issue を作って同期する必要があり、assign には user token が要る（App の installation token では足りない）。
  任せる先も GitHub の製品に限られ（Codex などは使えない）、mukuroji の Run と fence を通らない。採らない。
- 長期の API key を repository secret に置く: 交換の段が要らず最も軽い。ただし key の owner と Work Item の assignee が
  一致しない（誰の key で動くかを repository の admin が決める）、rotation と失効を mukuroji から管理できない、漏れたときに
  使える期間が長い（交換で発行する key は 6 時間で切れる）。採らない。
- credential を `client_payload` に入れる: 交換の段を省ける。ただし repository を読める人は workflow run の event payload を
  読めるので、repository の read 権限で credential が漏れる。採らない。
- `workflow_dispatch` を送る: `inputs` を型付きで渡せる。ただし App に Actions の write 権限が要り、呼ぶ側が workflow の file
  名を知る必要がある（repository ごとの設定が増える）。`repository_dispatch` は Contents の write だけで、workflow 側が
  `event_type` で受ける。採らない。
- dispatch のときに Agent Run の claim を取る: Work Item をすぐ処理中に見せられる。ただし workflow が起動しなかったとき Run が
  lease 切れまで残って停滞扱いになり、人の解放が要る。Run の開始は agent に任せ、dispatch は 30 分で切れる別の claim にする。
- 新しい table に置く: TTL と key 設計を独立にできる。ただし table の費用と運用（backup、tenant export、整合性検査）が増える。
  行数は Work Item 1 件の dispatch ごとに 2 行で、1 日で消える。

## 結果

- AWS の追加は DynamoDB の数行の書き込みと GitHub への数回の HTTPS だけで、新しい table・index・queue・Lambda はない。API の
  IAM も変えない（AgentRunsTable の既存の読み書き権限と外向きの HTTPS）。`repository_dispatch` の POST は 1 回だが、
  1 回の dispatch で GitHub に送る HTTPS は、読み取り用 token が cache にあれば名前の読み取り・送信用 token の発行・POST・
  token の失効の通常 4 回（失効は待たない）で、cache がなければ読み取り用 token の発行（権限を覚えていれば 1 回、初回は
  権限を下げた発行し直しと失効を含め 3 回）が加わる。API の Lambda の 20 秒はこの合計で見積もる。
- AgentRunsTable の TTL 属性は usage の行だけでなく dispatch の行も使う。TTL は table に 1 つなので CDK の資源は変えず、
  定義の comment だけを直す。
- claim が残っている間、同じ Work Item は 30 分に 1 回しか dispatch できない。workflow が起動しなかったときは claim が
  切れるまで待つ。`failed` を記録して claim を外せたとき（GitHub が拒否した、送信期限に間に合わなかった、GitHub が受け取った
  後に受け取りを確定できなかった）は、新しい key ですぐ渡し直せる。
- dispatch を記録してから結果を書くまでの間に API が落ちると、dispatch は `sending` のまま残る。記録から 1 分たってから同じ key で
  再送すると、送り直さずに `failed` にして claim を外し `409 AgentDispatchFailed` を返すので、利用者はそのあと新しい key で
  渡し直す。1 分未満の再送と、`failed` を書けなかった再送は `409 AgentDispatchConflict` なので、同じ key のまま待って再送する。
  再送しなければ 30 分後に claim が切れる。この再送で片付けられるのは、同じ key を使う元の dispatcher だけである（dispatch ID は
  member と key から導くので、別の member が同じ key を送っても別の dispatch になる）。元の dispatcher がその間に Work Item を
  編集できなくなると、再送は予約を調べる前に断られるので、担当を引き継いだ人は claim が切れるまで最大 30 分待つ。予約が
  止まったままになるのは、予約の後で API が止まったときか、送信の成否（送れなかったことも含む）を記録できなかったときで、その上に担当替えが重なるのはまれと見て、他の member が
  人の予約を片付ける手段は足さない。MCP の `start_task` は別の claim を使うので、この間も Run は始められる。
- GitHub が受け取ったのに応答を失うと、mukuroji は結果を確定できず、その dispatch は `failed` になって claim が外れる。
  利用者が新しい key で渡し直して GitHub がまた受け取れば、同じ Work Item の workflow が 2 つ起動しうる。最初の dispatch は
  `failed` なので交換で断られ、credential は 1 つしか出ないが、起動した workflow の実行時間は取り消せない。GitHub の
  `repository_dispatch` に重複を除く仕組みがないため、この頻度の低い二重起動は受け入れる。
- 送ってよいかは予約の commit で確定する。予約の後、GitHub に送り始めるまで（長くても送信期限までの数秒）に Work Item の削除、
  link の解除、assignee や権限の変更が終わっても、その送信は止めず、予約に書いた宛先と識別子を送る。送った event には
  credential がなく、workflow が使える key は交換で初めて出る。交換は消費の後で dispatcher が今も有効な member で、今も
  Work Item の assignee で、今も個人 API key を発行できることを確かめるので、削除や担当替えの後の workflow は key を得られ
  ない（PR 2）。link の解除は交換では見ないが、event を受けた repository の workflow ができるのは、dispatcher 本人の key
  での Work Item の操作だけである。送信の前にもう一度読み直しても、読んでから POST までの間の変更は同じく止められないので、
  読み直しは足さない。管理者が止めたい workflow は GitHub 側で止める（workflow の無効化か App の権限を外す）。
- workflow が GitHub の応答より先に交換を試すと、まだ `sending` なので断られる。workflow の起動には通常数秒以上かかり、
  `dispatched` への更新は応答の直後に書くため、頻度は低いと見て受け入れる。
- repository の名前を変えても、dispatch は送る直前に repository ID で読んだ名前に送る。古い名前を別の repository が使って
  いても、そちらには送らない。名前を読んでから POST までの間に改名されると POST は失敗することがあり、その dispatch は `failed` になる。
  installation が repository ID を読めなければ送らずに `502 AgentDispatchGitHubRejected` で断る。
- この版より前へ切り戻すときは、GitHub と DynamoDB に残るものを運用者が片付ける。API を止めても戻らない。
  旧版の同期は読み取り用の token も App の権限すべてで発行するので、Contents の Read and write を承認した installation
  では、旧版の同期を再開する前に GitHub 側で Contents を Read-only に戻して承認する。旧版の Agent Run の整合性検査は
  dispatch の 2 種類の行を知らずに `AGENT_RUN_ROW_UNRECOGNIZED` とするので、行が残る間は新版の検査を使い続けるか、
  TTL の時刻ではなく行が実際に消えたことを確かめてから旧版の検査に戻す。まだ一度も deploy していないので、
  この切り戻しの手順は文書に書くだけにして、仕組みは足さない。
- PR 1 は Public API と MCP の tool を変えないので `CHANGELOG.md` は更新しない。PR 2 の交換 endpoint は `/api/v1` の外に置き、
  OIDC token で認証し、MCP からは呼ばないので、これも `CHANGELOG.md` を更新しない。PR 3 で利用者ガイドを更新する。
- 交換は dispatch を消費してから key を発行する。key の発行は Developer Platform の別の書き込みで、同じ transaction に入れられない
  ためである。消費の後で確認が外れたり、key の発行が一時的に失敗したりすると、dispatch は `exchanged` のまま credential を
  渡さない。workflow は失敗し、member は claim が切れてから（dispatch の記録から最長 30 分）渡し直す。
- 交換で発行した key は 6 時間で切れる。Run がそれより長く続くと、agent はその後 Public API を呼べない。
- 更新した文書: `docs/software-factory.md`、`docs/github-integration.md`、`docs/architecture.md`（PR 1 と PR 2）。
  PR 3 は `docs/guide/coding-agent.md` に手順を書き、workflow の例 `docs/examples/github-agent-workflow.yml` を足した。
  利用者が repository に置く workflow は、`client_payload` の `origin` を workflow に書いた origin と照合し、`mcp.mjs` を
  固定した version と SHA-256 で照合してから起動する。
