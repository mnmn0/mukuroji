# Automation・template・recurring work・bulk operation

## 目的

この文書は、定型的な Work Item 操作を安全に自動化するための正本契約を定義する。対象は versioned automation rule、再利用可能な template、timezone を持つ recurring work、複数 Work Item に対する bulk operation、および管理者向け実行履歴である。

Automation は `AuditEventsTable` の immutable event/outbox を入力にする。現在状態だけを再走査して event を推測してはならない。各 rule version と action は元 event ID に束縛した durable receipt を持ち、Audit stream の at-least-once 配送で同じ action を二重実行しない。

## Rule model

Rule は `schemaVersion`、論理 `id`、単調増加 `version` / `revision`、`enabled` 状態、trigger、conditions、actions、retry、rate limit、loop guard を保持する。編集は既存 version の意味を上書きせず、新しい version を作る。停止は version を削除せず `enabled=false` にする。

Template を参照する create action は保存時点の enabled Work Item template version を server が固定する。Client が送る version は信用しない。Actions を明示更新した場合だけ current template へ再固定し、名前・停止など actions と無関係な更新では既存の固定 version を保持する。

Work Item template の payload は `acceptanceCriteria`（文言の配列、Work Item と同じ 20 件・1 件 1024 文字の上限）を持てる。create action と繰り返し作業は、各文言を未達成の新しい受け入れ条件として作成し、ID は server が振る。有効な Work Item template は Workspace の読み取り権限で一覧でき、Web の作成フォームと Public API の作成用 catalog（`templates`）、`POST /api/v1/work-items` の `templateId` からも使う。`payload.teamId` を持つ template はその Team でだけ使える。

Trigger は次を扱う。

- status
- assignee
- due date
- baseline slip（Project の今の schedule baseline より予定終了日が遅れた変更。下の「baseline slip trigger」を参照）
- custom field
- comment
- approval（承認依頼の決定。下の「承認の決定 trigger」を参照）
- relation（Work Item の親子・blocker・関連 link の変更と兄弟の並べ替え）
- form
- webhook
- schedule（`dueWorkItems` で期限の n 日前の Work Item ごとにも動かせる。下の「期限前の schedule rule」を参照）

Relation trigger は `eventTypes`（1〜10 件、[relation の event](./event-audit.md#work-item-relation-の-event) の `work-item.parent-changed` などから選ぶ）で対象を絞り、省略するとすべての relation 変更で動く。relation の event は両端の Work Item に 1 件ずつ記録されるので、1 つの変更で両端の event type がそれぞれ一致すればルールは両端で 1 回ずつ動き、`workItem.` の condition と action は event を記録した側の Work Item を対象にする。相手の Work Item は `event.metadata.relatedWorkItemId`（親の変更では `parentWorkItemId` / `previousParentWorkItemId`）で condition に使える。Relation の相手側は event を記録した側と別の Team にあることがあるが、rule は相手側を condition で読むだけで、action は event を記録した側の Work Item にしか働かない。

Action は assign、move、update、create、comment、notify、approval、webhook を扱う。Webhook の secret 本文は rule response や実行履歴へ返さず、`[A-Za-z0-9._-]{1,128}` の secret alias だけを保存する。実体は Workspace ID の SHA-256 hash と alias から `mukuroji/automation-webhooks/{workspaceHash}/{alias}` を導出し、Secrets Manager から実行時に取得する。

Approval action は event が指す canonical Work Item 自体を承認対象にし、通常の file approval と同じ main row、reviewer Inbox projection、summary、decision/cancel API、audit transaction を利用する。作成前に owner Team と assigned Project が active であること、全 reviewer が active Workspace member かつ対象 Work Item を閲覧できること、指定した完了 workflow status が現在の configuration で遷移可能であることを強整合 read で再検証する。Requester は `service` identity の `automation:<ruleId>` として保存し、人間 requester と誤認して cancel/notification の対象にはしない。

Condition は event snapshot と現在の Work Item snapshot のどちらを読むかを field path で明示する。Field path の namespace、比較 operator、値の型と condition tree の深さは保存前に検証し、実行時に存在しない field は `not-exists` 以外では一致しない。

### 編集・削除・dry-run（#393）

管理画面の **編集** は、保存済み rule の名前・条件・action を変えて次の version を保存する（`PATCH /api/automation/rules/{ruleId}` に `expectedRevision` を付ける）。Trigger、retry、rate limit、loop guard は保存済みの値のまま変えない。条件は field 条件の行を「すべてに一致」（top level に並べる）か「いずれかに一致」（1 つの `any` group）でまとめる。`not` や入れ子の group、文字列でない値を持つ条件は行として表示できないため、そのまま保存するか作り直すかを選ぶ。Action は上から順に実行し、↑↓ で並べ替える。画面で表せない action（複数 field の update、値を指定した create、secret alias や body を持つ webhook）は保存済みのまま残す。

Rule を作った member は `createdByMemberKey` に記録する（fingerprint には含めない。この変更より前の rule にはない）。

`POST /api/automation/rule-dry-runs` は保存前の rule 定義（`CreateAutomationRuleInput` と同じ検証）を、Team と Work Item ID で指定した 1 件に当てて評価する。Trigger は起きたものとして、空の event と今の Work Item snapshot で top level の条件を 1 つずつ評価し、すべて一致したときだけ各 action の予定（assign・move・update は今の値と違う field の before/after、notify・approval は宛先、webhook は host）を返す。同じ field を書く action が続くときは、前の action の結果に対して次の action の変化を示す。Action は実行せず、何も書き込まない。`event.` を読む条件は実際の event で結果が変わるため `readsEventFields` で示す。Workspace 管理者だけが呼べ、Team が無効なら `409` を返し、Work Item が読めなければ通常の Work Item 参照と同じ error を返す。

削除は `DELETE /api/automation/rules/{ruleId}`、`DELETE /api/automation/templates/{templateId}`、`DELETE /api/recurring-work/{recurringWorkId}` に `{ "expectedRevision": n }` を付けて行い、成功すると `204` を返す。Rule と recurring work は current row を消すので、event consumer と schedule worker は以後実行しない（予約済み execution は固定済み version で終わる）。Template は、create action を持つ rule か recurring work が参照している間は `409 AutomationTemplateInUse` で拒否する。参照の確認から削除までに rule や recurring が保存されないよう、削除は確認時に読んだ definition revision を condition にする。逆に、template を参照する rule・recurring work の保存は、読んだ template の revision と有効状態を同じ transaction で condition check するため、確認の後に消された template を参照する定義は保存されない。

### 承認の決定 trigger

`{ "type": "approval", "decision": "rejected" }` は Work Item（または file version）の承認依頼が決まったときに動く。`decision` は `approved`（全 reviewer が承認した `approval.completed`）、`rejected`（`approval.rejected`）、`changes-requested`（`approval.changes-requested`）のどれかで、省略するとすべての決定で動く。1 人の reviewer の承認だけの `approval.approved` では動かない。`workItem.` の条件と action は承認依頼の Work Item を対象にし、`event.metadata.approvalId`、`approvalStatus`、`reviewerStatus`、`subjectType` を条件で読める。

### 期限前の schedule rule

`schedule` trigger に `"dueWorkItems": { "daysBefore": 3 }`（0〜365）を付けると、schedule の各実行時刻に、その time zone の日付から `daysBefore` 日後が期限の未完了 Work Item（archive 済みを除く）ごとに 1 回ずつ rule が動く（[ADR 0090](adr/0090-automation-due-soon-and-business-day-schedules.md)）。条件と action はその Work Item を対象にし、`event.metadata` に `teamId`、`issueId`、`dueDate`、`scheduledFor` が入る。Work Item は通知用の期限 index から読み、強整合で読み直して期限が変わっていたり、完了・archive されていたりすれば動かさない。同じ実行時刻と Work Item の組は 1 回だけ実行し、失敗した 1 件はその execution の retry に任せる。`catchUpPolicy` が `skip` でも `latest` でも、途中で止まった実行時刻は、すでに 1 件でも動いていれば（動いた Work Item がその後完了して期限一覧から外れていても、rule の execution 履歴で判定する）遅れて再開したときに残りの Work Item を実行する。rate limit は Work Item ごとの実行を数えるので、対象が多い Workspace では上げておく。

Notify action の `notifyAssignee: true` は、rule が対象にしている Work Item の、rule が動いた時点の担当者にも通知する（同じ rule の前の assign action で変えた担当者ではない。dry-run も同じ）。`recipientMemberKeys` は空でもよいが、どちらか一方は必要。「期限 3 日前に担当者へ通知」は、毎日 9:00 の schedule に `dueWorkItems: { daysBefore: 3 }` と `{ "type": "notify", "recipientMemberKeys": [], "notifyAssignee": true, "title": "期限まで3日" }` で作る。

### baseline slip trigger

`{ "type": "baseline-slip", "minDelayDays": 3 }` は、未完了の Work Item の予定終了日が、所属 Project の今の schedule baseline の終了日より `minDelayDays` 日（1〜365、省略時 1）以上遅れたときに動く。遅れの数え方は週次まとめ・Gantt・Focus の `slipped` と同じ `deriveWorkItemBaselineEndDelayDays` で、閾値を下から越えた変更で1回だけ動き、さらに遅れても同じ rule は動かない（閾値未満に戻ってから再び越えると、また動く）。

判定は Work Item の書き込み側で行う。日程や所属 Project が変わる更新、完了・中止からの再開、依存関係の連鎖更新では、Work Item の Team と Project の今の baseline を1回読み、変更前後の遅れを比べる。変更後も未完了で、遅れが1日以上かつ変更前より大きいときだけ、`work-item.updated` / `work-item.schedule-cascade-updated` の audit event の `metadata.baselineSlip` に `baselineRevision`、`baselineEndDate`、`previousDelayDays`（変更前に比べられる終了日がなければ省略）、`delayDays` を書く。trigger はこの値だけを見る。

完了・中止にした変更、予定終了日を前に戻した変更、baseline を保存し直したり切り替えたりした操作は対象外。baseline の読み取りが一時的に失敗した（throttle など）ときは Work Item の更新は止めず、その変更には `baselineSlip` を書かない（その変更では通知・trigger が動かない）。保存された baseline の行が壊れている（未知の schema、scope 不一致など）ときは、取りこぼしを避けるため更新を失敗させる。baseline を読めたときは、読んだ revision（baseline がなければ「まだない」こと）を Work Item 更新の transaction で condition check し、読んでから commit までに baseline が保存し直された・切り替えられたときは `409 ScheduleBaselineChanged` で更新を失敗させる。古い baseline で数えた通知・trigger は出さず、利用者が読み直して再実行する。

同じ判定で、遅れが `WORK_ITEM_BASELINE_SLIP_NOTIFICATION_DAYS`（3日、Focus の既定閾値と同じ）を越えた変更では、担当者に理由 `baseline-slip` の通知を送り、通知の概要を「baseline より N 日遅れ」にする。作成者と watcher には通常の日程変更通知と同じく届く。Team ごとの閾値は Focus の優先ルールだけで、通知の閾値は今は固定。

### budget threshold trigger

`{ "type": "budget-threshold" }` は、Project の既定の予算の消化率（予算通貨の工数コスト + 承認済み経費）が予算の
`alertPercent`（省略時 90%）に達したときに動く（ADR 0105）。判定は notification schedule が毎日 9 時（日本時間）に行い、
予算期間・予算額・通貨・閾値ごとに `project-budget.threshold-reached` の audit event を1回だけ書く。trigger はこの event だけを見る。
event の `metadata` は `teamId`、`projectId`、`budgetThresholdPercent`、`budgetConsumedPercent` を持ち、金額は持たない。
Team の rule は自分の Team の Project の event でだけ動く。event に Work Item はないので、Work Item を変える action は使えない
（form・webhook trigger と同じ）。通知・Work Item の作成・Webhook の action を使う。それ以外の action や担当者への通知
（`notifyAssignee`）を持つ rule は保存時に `400` で拒否し、編集画面もこの3つだけを選ばせる。
消化率は表示用に小数第1位で丸めるが、閾値の判定は丸める前の実コストで行うので、89.96% は 90% の閾値に達しない。

## 実行と冪等性

実行 ID は Workspace、論理 rule ID、元 event ID から決定的に作り、最初に予約した immutable rule version を execution に固定する。Rule 編集後に同じ event が再配信されても新 version の action は重複実行せず、途中の execution は固定済み version で再開する。実行開始は status と attempt の条件付き更新、および期限付き runner lease で一つの worker だけが取得する。同じ event が並行再配信された場合、後続 worker は保存済み execution を返して action を開始しない。

各 action receipt は execution ID と action index を一意 key にし、成功した action だけを記録する。途中失敗後の retry は receipt がある action を skip し、未完了 action から再開する。Retryable failure と期限切れ runner lease、および予約から 5 分たっても claim されていない `pending` execution は `ScheduleDueIndex` に sparse 登録し、minute worker が保存済み rule version と trigger event だけを使って回収する。予約直後に worker が止まり、その間に rule が削除・停止されても、予約済み execution はこの経路で終わる。

Approval ID と request fingerprint は action の deterministic idempotency key に固定する。期限はまだ永続化されていない action attempt 時刻ではなく、保存済み immutable `execution.startedAt + dueInHours` から計算する。Approval transaction の commit 後、receipt 保存前に応答が失われても retry は同じ ID・期限・payload を照合して既存 request を返し、reviewer projection、summary、audit event を重複させない。

非 schedule rule は current rule version の `updatedAt` より前に発生した backlog event を新規実行しない。Rule の編集で新 version を作った場合は、その version が保存された時刻が新しい cutoff になる。ただし既に予約済みの execution は、元 event が古くても固定済み rule/event snapshot から再開する。一時障害は HTTP 408/429/5xx、DynamoDB throttling/internal error code、AWS SDK の retry metadata を retryable とし、permission、validation、revision conflict などの 4xx は自動 retry しない。

Event consumer の current rule 一覧は strongly consistent に読み、停止成功後の旧 enabled row を実行しない。Schedule due index は GSI のため、worker は side effect 前に base table の current rule/recurring definition を strongly consistent に再取得し、停止・削除・次回時刻変更済みの stale due entry を実行しない。

内部 Work Item action は deterministic な resource/event ID を使い、状態更新と automation source の audit event を既存の DynamoDB transaction で確定する。Action receipt 保存前に応答が失われても、再実行は同じ resource/event を照合して成功済み mutation として扱う。Webhook には同じ deterministic idempotency key を送る。外部 endpoint が idempotency を実装していない場合、応答消失時の exactly-once は保証できない。

Outbound webhook は HTTPS の既定 port のみを許可し、credential 付き URL、private/reserved address、redirect を拒否する。Hostname は実行時に一度だけ解決し、すべての A/AAAA answer が public であることを検証してから、その address へ socket を固定する。DNS 解決を含む request 全体を 10 秒で timeout する。Secret alias や secret 本文は外部へ送らず、Unix timestamp と raw JSON body を `timestamp.body` として HMAC-SHA256 署名し、`X-Mukuroji-Timestamp` / `X-Mukuroji-Signature` で送る。Signature 値は `sha256=<hex digest>` とし、同じ execution/action の retry では同じ `Idempotency-Key` を送る。

### 失敗の通知（#393）

Rule の execution が dead-letter になったとき、または rate limit で skip されたとき、rule の作成者（active な member のとき）と active な owner / admin（最大 `AUTOMATION_FAILURE_NOTIFICATION_ADMIN_LIMIT` = 20 人）に Inbox 通知を送る。通知は audit event（`automation.execution.dead-lettered` / `automation.rule.rate-limited`、entity は `automation-rule`）を outbox にし、collaboration projection が `notificationCandidates`（理由 `automation`）から Inbox を作る。リンク先は実行履歴タブ（`/settings?automationTab=runs#settings-automation`）。

重複を避けるため、event ID の元になる idempotency key は dead-letter では execution ID と attempt 数、rate limit では rule ID と UTC の 1 時間単位にする（同じ rule の連続 skip は 1 時間に 1 通）。通知は best effort で、失敗しても保存済みの execution は変えずにログだけ残す。Recurring work の dead-letter は rule を持たないため、今は通知しない。

## Signed inbound webhook

Inbound webhook は server-issued endpoint と signing secret を Workspace 管理者が発行する。Endpoint は作成時に `purpose`（既定 `automation`、または Team を指定した `triage`）を固定し、`triage` endpoint の delivery は Automation event ではなく Triage Entry になる（[Triage の Webhook](./triage.md#webhook)）。管理 API が使う論理 `endpointId` と、sender が URL で使う推測不能な `opaqueEndpointId` は分離する。`triage` endpoint の opaque lookup は `inbound-webhook-triage-lookup` という別の entry type で保存する。`purpose` 導入前の server は `inbound-webhook-lookup` だけを解決するため、rollback 後も `triage` endpoint を未知の endpoint（`404`）として扱い、payload を Automation event や audit に記録しない。Lookup の種類と endpoint の `purpose` が一致しない場合も解決しない。同様に `triage` endpoint 本体の row も `inbound-webhook-triage` という別の entry type で保存し、`automation` endpoint は従来どおり `inbound-webhook` を使う。`purpose` 導入前の server は endpoint の取得・一覧・Automation rule の trigger 検証で `inbound-webhook` だけを読むため、rollback 後の旧管理 UI は `triage` endpoint を一覧に表示せず、Automation rule の trigger にも選べない。`purpose` は作成時に固定されるため、両形式の間の移行は発生しない。現行 server は両方の entry type を読み、entry type と `purpose` が一致しない row は不正データとして扱う。Endpoint は `provisioning`、`active`、`paused`、`revoked` の状態を持つ。

- `provisioning`: create/rotate の secret を確定中。Public delivery からは存在しない endpoint として扱う。処理が完了しない場合は Workspace 管理者が revoke して abort できる。Rotate 途中の abort でも endpoint 全体が終端失効するため、Rule と sender は新しい endpoint へ再設定する。
- `active`: 署名済み delivery を受け付ける。
- `paused`: Metadata と secret は保持するが delivery を `423 AutomationInboundWebhookPaused` で拒否する。
- `revoked`: 終端状態。Opaque lookup と Secrets Manager resource を削除し、public API は `404 AutomationInboundWebhookNotFound` を返す。例外として、`triage` endpoint で revoke 前に delivery receipt を確定済みの delivery の再送は、Triage Entry の作成を完了する（[Triage の Webhook](./triage.md#webhook)）。`paused` や、`active` のまま secret を rotate した後でも同様。

Create の予約 transaction は、`triage` endpoint の routing Team が active であることを Directory の Team row への ConditionCheck として含める。予約前の検証後に Team が archive された場合、予約は `409 AutomationInboundWebhookReferenceUnavailable` で失敗する。

Create と rotate は `Idempotency-Key` を必須にし、actor、operation、endpoint、入力 fingerprint に束縛する。同じ key と同じ入力の retry は予約済み secret generation を回収し、異なる入力への key 再利用は `409 IdempotencyConflict` とする。応答消失時に同じ key で plaintext secret を回収できる recovery window は operation 予約から 24 時間だけとし、期限後は `409 AutomationInboundWebhookSecretRecoveryExpired` を返す。Create/rotate response の `signingSecret` はその応答でだけ返し、list/detail、rule、audit、execution、DynamoDB row には保存または再表示しない。Client は応答直後に安全な保管先へ移し、UI は React の一時 state 以外へ保持しない。一度正常に受領した secret の再表示手段として recovery retry を使ってはならない。

Secret 実体は outbound webhook secret と別の Secrets Manager prefix に隔離する。既定 resource ID は `mukuroji/automation-inbound-webhooks/{sha256(workspaceId)}/{endpointId}` で、各 generation は deterministic な immutable version ID に固定する。Rotate 完了後は新 generation だけを検証に使い、revoke は endpoint の全 generation を削除する。Revoke transaction は durable cleanup intent も同時に保存し、即時の `DeleteSecret` に加えて Automation schedule Lambda が 5 分間隔で recovery window の 24 時間とその後の 5 分間の grace が終わるまで削除を反復する。Grace は recovery 期限直前に開始済みの provisioning write も最終削除の対象に含める。これにより、provisioning と revoke が競合して revoke の最初の削除後に Secrets Manager write が遅延確定しても回収する。Schedule Lambda の IAM は inbound-only prefix に対する `secretsmanager:DeleteSecret` だけを追加で許可する。

管理 API の list/detail は secret metadata を除いた endpoint と発行済み `endpointUrl` だけを返す。PATCH は表示名、pause/resume/rotate/revoke は読み込み時点の `expectedRevision` を要求する。Rotate は active/paused endpoint だけに許可し、revoke 後の endpoint ID と opaque URL は再利用しない。発行する public endpoint URL は HTTPS を必須とし、HTTP は `localhost`、`127.0.0.1`、`[::1]` の loopback development host だけに許可する。

Public delivery は Cognito access token ではなく次の header と raw request bytes で認証する。

```text
Content-Type: application/json[; charset=utf-8]
Idempotency-Key: <sender-defined delivery key>
X-Mukuroji-Timestamp: <10-digit Unix epoch seconds>
X-Mukuroji-Signature: sha256=<64 lowercase hex characters>
```

Sender は body を JSON 化した後の**送信するそのままの bytes**を使い、`HMAC-SHA256(signingSecret, timestamp + "." + rawBodyBytes)` を計算する。Server は parse や再 serialize より前に raw bytes で検証するため、空白や key 順序を変えると署名は一致しない。Timestamp は server 時刻の前後 5 分以内だけを許可する。Body は UTF-8 JSON value、最大 256 KiB とし、`Content-Length` の有無にかかわらず stream 読み取り中にも上限を強制する。

Delivery receipt は endpoint と `Idempotency-Key` に束縛し、endpoint guard、署名 replay receipt、audit outbox event と同じ DynamoDB transaction で確定する。Delivery idempotency receipt の保持期間は作成から 400 日とし、その期間内の同じ key と同じ raw body の再送は保存済み `eventId` を返して event を再作成しない。これは audit outbox の 365 日保持より長く、同じ deterministic `eventId` が既存 audit row と衝突し得る期間全体を receipt で覆うためである。400 日を超える retry は新しい delivery として扱われ得るため、sender は response-loss retry を保持期間内に完了する。同じ key で body が異なる場合は `409 AutomationInboundWebhookIdempotencyConflict`、同じ署名を別 key へ流用した場合は `409 AutomationInboundWebhookSignatureReplay` とする。署名・timestamp 不正は `401 AutomationInboundWebhookSignatureInvalid`、不正 UTF-8/JSON は `400 AutomationInboundWebhookJsonInvalid`、256 KiB 超過は `413 AutomationInboundWebhookBodyTooLarge`、検証中の endpoint version/secret generation 変更は `409 AutomationInboundWebhookVersionConflict`、Secrets Manager 障害は `503 AutomationInboundWebhookSecretUnavailable` とする。

次の guard を適用する。

- `source=automation` の event は rule が明示的に再入を許可しない限り再度処理しない。
- correlation chain に同じ論理 rule ID がある場合は loop として停止する。
- chain depth 上限を超えた event は実行しない。
- rate limit 超過は action を開始せず、`AutomationRateLimitExceeded` の skip として履歴へ残す。
- retryable failure は backoff 後に自動再実行し、retry 上限到達後は `dead-letter` として管理 UI から明示的に再実行できる。

## Template と複製

Template は Work Item、Project、Workflow の 3 種類を持つ。論理 template ID と immutable version を分離し、作成後の kind 変更は許可しない。複製は current version の payload を新しい論理 template として保存する。Server は kind ごとの top-level field と payload field を allowlist で厳格に検証する。Work Item は `title` と通常の create field、Project は localized name、tone、任意の WBS（`workItems`）、WBS 内の依存（`dependencies`）、Planning の Phase / Milestone（`phases`、`milestones`）、Workflow は status、transition、initial status の完全な definition を受け付ける。Template を無効化しても既存の recurring definition、固定済み application、実行履歴は削除しない。

Rule/recurring execution は current template ではなく保存済み `templateId` / `templateVersion` から immutable payload を読む。後から template を編集・停止しても、既に固定済みの実行や retry の payload は変わらない。

Project/Workflow template の適用は必須 `Idempotency-Key` と actor、template ID、target を束縛した durable application receipt を最初に予約し、その時点の immutable template version を固定する。同じ key の再送は current template が編集・停止・削除済みでも先に receipt を返す。Pending または期限切れ running receipt だけが runner lease を条件付き取得できるため、並行再送で複数 worker が mutation を開始しない。

Project 適用は application ID を Project ID として使い、Team、localized name、tone が同じ既存 Project だけを強整合 read で成功 replay と認める。Project row、作成者 manager row、Workspace member guard、audit event、application 成功 receipt は同じ DynamoDB transaction で確定する。Workflow 適用は target configuration の expected revision を要求し、既存 `customFields` を保持したまま workflow definition だけを置換する。参照整合性と既存 Work Item usage guard、configuration row、write lock 解放、application 成功 receipt を同じ transaction で確定する。これにより mutation commit 後の応答消失でも、同一 key の retry は別 resource や別 revision を作らず成功 receipt を返す。一時的な 5xx/通信失敗は receipt を再開可能な pending に戻し、検証・権限・revision など確定的な 4xx だけを failed として保存する。

### Project template の WBS

Project template の `workItems` は Project 内に作る Work Item の木（最大 50 件、4 階層）で、各 item は `title`（改行を含めない）、Project 開始日からの `startOffsetWorkingDays`（0 は開始日以降の最初の稼働日）、`durationWorkingDays`（1 以上）、`children` を持つ。稼働日は適用時点の Workspace の稼働カレンダー（稼働曜日・会社の休日・日本の祝日）で数え、各 Work Item はその calendar policy を持つ（[稼働カレンダーと日本の祝日](workspace-calendar-holidays.md)）。WBS を持つ template の適用は target に `startDate`（`YYYY-MM-DD`）を必須とし、無い場合は何も作らずに `AutomationProjectTemplateStartDateRequired` で失敗する。

`dependencies`（最大 100 件）は WBS の Work Item 間の schedule dependency で、`predecessor` と `successor` に WBS 番号（outline の表示順に 1 から数えた `1`、`2.3` など）、`type`（`finish-to-start` など 4 種）、`lagDays`（暦日、±365 日まで）を持つ。保存時に、存在しない WBS 番号、自分自身・親子の間の依存、同じ 2 件をつなぐ重複、循環を拒否する。日付が依存を満たすか（後続の境界日が先行の境界日 + lag 以降、finish-to-start はさらに 1 日後）は開始日と稼働カレンダーで変わるので、preview と適用時に確かめる。

`phases` は Planning の Phase（`title`、`startOffsetWorkingDays`、`durationWorkingDays`）で、それぞれ子の Milestone（`milestones`、`title` と `offsetWorkingDays`）を持てる。最上位の `milestones` は Phase の外の Milestone。Phase と Milestone は合わせて最大 30 件で、日付は WBS と同じく開始日からの稼働日で数え、Milestone は開始日と終了日が同じ日になる。タイトルは Planning と同じく UTF-16 で 500 単位以内でもある必要がある。Phase のタイトルは `◆` で始められない（Web の編集欄が `◆` で Milestone の行を見分けるため）。Planning の階層規則で Phase は roadmap・initiative・goal の下にしか置けないため、Phase / Milestone を持つ template の適用は target に `planningParentId` を必須とする。親は active な roadmap・initiative・goal で、Project に属さず、別の Team に属さないものに限る。親の確認は Planning API で子 entity を作るときと同じ scope 権限（`member`）で行う。

### 適用前の dry-run preview

`POST /api/automation/templates/{templateId}/application-previews` は、適用 API と同じ body（Project target のみ）を受け取り、何も書き込まずに作成内容を返す（Workspace 管理者のみ）。応答の `workItems`（WBS 番号・開始日・終了日）、`planningEntities`（Phase / Milestone と日付）、`dependencyCount`、全体の `endDate` と、適用を止める問題の一覧 `errors`（`code`、`message`、該当する `wbsNumber` または `dependencyNumber`）を持つ。検査は適用時と同じで、開始日、Team の Work Item configuration による各 item の検証、依存の日付、Planning の親を確かめる。preview はさらに、Phase / Milestone と依存がそれぞれ live Planning graph の row を 1 つ以上使うことから、残りの row が足りなければ `PlanningCapacityExceeded` を返す（byte 数は書き込みのときにだけ確かめる。適用時は再送で既に作った row があるため、この検査をしない）。preview は template の現在の version で計算し、適用は予約時の version に固定される。Web の適用 form は、Project template では preview に問題がないことを確かめてからでないと適用できない。Team・開始日・親・template の version のどれかが preview の時と変わったら、preview をやり直すまで適用できない。応答の `calendarFingerprint` は日付を数えた稼働カレンダーの指紋で、Web は適用の body に `expectedPreview`（preview の `templateVersion` と `calendarFingerprint`）を付ける。新しい receipt の予約時に template の version か稼働カレンダーが preview と違えば `409 AutomationTemplatePreviewStale` で何も作らないので、preview をやり直す。既にある receipt の再送では `expectedPreview` を見ず、receipt に固定した version とカレンダーで再開する。preview 中に新しい preview を始めると、前の結果では適用できなくなる。

適用は次の順に進む。

1. 全 item を Team の現在の Work Item configuration で検証し、依存の日付と Planning の親を確かめる。ここで失敗すれば Project も作らない。
2. Project を作る。このときは application 成功 receipt を Project transaction に含めない。前回の試行で作った Project（ID が application ID のもの）があれば、名前や色が変わっていてもそのまま使う。
3. 親から順に Work Item を作る。担当者は適用した管理者、優先度は中で、ID は `<application ID>_wbs_<展開順>` に固定する。その ID の Work Item が既にあれば、前回の試行の後で編集されていてもそのまま使う。
4. 展開順に、子を親へ `parent` relation でつなぎ、兄弟の並び（hierarchy rank）を outline の順に保存する。連続して作った Work Item は sort order が同じになりうるため、作成順には頼らない。最上位の item は、それらの現在の rank のうち最小の位置から並べる。前回の試行の後で別の親へ移された item は動かさない。
5. Phase と Milestone を Planning に作る。scope は新しい Project（Team と Project）、owner は適用した管理者、状態は planned、baseline と forecast は展開した日付で、ID は `<application ID>_plan_<作成順>` に固定する。新しい Project の scope での `member` 権限を Planning API と同じく、作ったばかりの Project が見えるよう directory を強い整合性で読んで確かめる。Enterprise の権限は認証時に Project ごとに展開されるため、新しい Project では適用者の role をその Project で評価し直し、`planning.write` が許される場合だけ member として扱う。その ID の entity が既にあれば（archive 済みや別の scope へ移されたものでも）そのまま残し、archive 済みまたは移された Phase の下の Milestone は作らない（作成で ID の重複が分かって読み直した entity も同じに扱う）。書き込みに使う Planning graph（ID の重複で読み直したときはその graph）で Planning の親をもう一度確かめ、1. の後に親が移されたり archive されたりしていれば `AutomationTemplatePlanningConflict` で止める。各書き込みは依存と同じく、適用者の Workspace member と Enterprise control が確かめた時点から変わっていないことを transaction の条件にし、適用者の role が認可時から変わっていれば書き込まずに止める。
6. WBS の依存を Work Item schedule dependency として作る。ID は `<application ID>_dep_<template の順>` に固定し、両端の Work Item だけを ID で読み（Team の大きさに左右されず、前の試行の後に別の Project へ移されていてもよい）、今の所属で Planning API と同じ `manager` 権限を、強い整合性で読んだ directory に対して確かめる。書き込みは Planning API と同じく、確かめた時点から適用者の権限が変わっていないことを条件にする。既にある ID は飛ばす。
7. 最後に application receipt を成功（`result.workItemCount`、`planningEntityCount`、`dependencyCount` 付き）で保存する。`planningEntityCount` はこの application の Phase / Milestone のうち実在するもの（今回か前回に作ったもの）の数で、移された Phase の下で作らなかった Milestone は数えない。

途中の一時的な失敗、子をつなぐ間に Team の relation graph が別の変更で進んだ場合（`AutomationTemplateWorkItemLinkConflict`、409。server 内では自動 retry しない）、Planning が別の変更で進んだ場合（`AutomationTemplatePlanningConflict`、409）、作った Work Item の日付が後から変えられて依存を満たさなくなった場合（`AutomationTemplateDependencyConflict`、409。日付を直してから再送する）、Planning の容量が尽きた場合（`PlanningCapacityExceeded`、413。空きを作ってから再送する）は receipt を pending に戻し、同じ `Idempotency-Key` の再送が既存 Project と既存 Work Item の再利用、宣言的な親と rank の設定で残りだけを進める。確定的な 4xx で失敗した場合は、それまでに作った Project、Work Item、Phase / Milestone が残る（全体を 1 transaction にはしていない）。

## Recurring work

Recurring definition は Work Item template、Team、IANA timezone、local wall-clock time、日次/週次/月次 cadence、catch-up policy を保持する。`nextRunAt` は UTC instant として保存し、`ScheduleDueIndex` で期限到来分だけを取得する。

月次の日は `monthlyDay` で選ぶ。省略（`day-of-month`）は `dayOfMonth` の日、`last-day` は月末（`dayOfMonth` は持たない）、`business-day` は `dayOfMonth`（1〜23）番目の営業日で、recurring work だけが使える（rule の schedule は `last-day` まで）。営業日は owner Team の有効な稼働カレンダー（稼働曜日と休日、[稼働カレンダーと日本の祝日](workspace-calendar-holidays.md)）で数える。保存時の `nextRunAt` は暦の n 日（第 n 営業日の下限）で、その時刻に worker がカレンダーを読み、営業日がまだ来ていなければ slot を完了せずに `nextRunAt` を後ろへずらす。実際の営業日が同じ月にある間は毎日の実行時刻に起きてカレンダーを読み直すので、営業日が前に動く休日の変更もその日のうちに反映される。暦の n 日を過ぎてから作成・変更した場合は、翌日の実行時刻から数え始める（schedule を変えた時刻より前の実行時刻は実行しない）。すでに始まった営業日の実行が再試行待ちの間にカレンダーが変わっても、再試行は同じ日の実行（同じ Work Item）を続ける。営業日の実行が完了すると、次の `nextRunAt` は完了した月の翌月以降から探すので、再試行待ちの間に実行時刻を変えても同じ月に二度実行しない（[ADR 0090](adr/0090-automation-due-soon-and-business-day-schedules.md)）。

DST の扱いは次で固定する。

- spring-forward で local time が存在しない場合は同日の最初の有効時刻へ進める。
- fall-back で local time が 2 回存在する場合は早い instant を選び、同じ local slot を 1 回だけ生成する。
- catch-up `skip` は過去分を生成せず次回へ進める。minute worker の tick と Lambda 起動の遅れを吸収するため、wall clock から 2 分未満の slot は定刻として 1 回だけ生成し、それより古い slot だけを逃した分として skip する。
- catch-up `latest` は直近 1 slot だけ生成する。
- catch-up `all` は設定上限まで古い順に生成し、残りは次の schedule invocation へ持ち越す。

各 slot は recurring ID と scheduled instant から version に依存しない deterministic execution/receipt を作る。Work Item 作成も同じ receipt 由来の deterministic ID を使い、作成後の応答消失を安全に再開する。Slot 完了後は definition の revision 条件付きで `nextRunAt` を進めるため、並行実行や definition 編集と競合しても同じ slot を別 version として再作成しない。

Slot event は Team、template ID/version、scheduled instant を固定して保存する。失敗中に definition の Team、template、schedule を編集しても、その slot は古い snapshot で完了し、完了後の次回だけを新 schedule から計算する。Schedule を変更しない更新は常に現在の `nextRunAt` を保持し、schedule 変更時も pending/running/retryable failure の slot があれば古い `nextRunAt` を保護する。Definition を `enabled=false` にすると新規 slot とその retry は停止し、再度有効化されるまで pause する。Recurring の Team は template payload の `teamId` より優先する。

自動 retry 上限に達した recurring slot も `dead-letter` として manual retry 可能にする。Manual retry は削除・編集された current rule/definition を引かず、execution に保存した Team、template ID/version、scheduled instant と同じ action ID/receipt を利用するため、成功済み Work Item を重複作成しない。

## Bulk operation

Bulk は UI の選択内容を直接 N 個の通常 API に fan-out しない。最初に preview を作り、対象 ID、読み込み時 revision、権限、workflow/custom field validation、undo 可否を固定する。Edit 対象 field は通常 Work Item update と同じ allowlist に限定する。Apply は item ごとの receipt と before snapshot を保存するが、before/undo payload は API response へ返さない。

Operation 状態は `running`、`succeeded`、`partial`、`failed`、`undone` を持つ。部分失敗時は item ごとに success、conflict、validation failure、permission failure、infrastructure failure を表示する。Retry は失敗 item だけを処理し、成功 receipt がある item を再実行しない。Undo は期限内かつ after revision が変わっていない item だけに before snapshot を戻し、競合 item を部分失敗として返す。Status を変える Edit の before snapshot には実績開始日・実績終了日も含める。Undo の status 遷移だけで実績日が戻らない場合、Project manager か Team manager の undo は snapshot の実績日を補正として戻す。それ以外の member の undo は、実績終了日が戻らないときに `BulkUndoUnavailable` の部分失敗にする（初回着手の取り消しのように実績開始日だけが残る場合は undo できる）。

Operation ID と downstream mutation key は開始 actor に束縛する。Retry/undo は operation を開始した member だけが実行でき、管理者 override は設けない。各再実行では owner の現在の Team/Project 権限も再検証する。同じ apply の再配送で durable operation が `running` の場合は残った `ready` item から CAS 付きで再開する。Item mutation または undo の commit 後に応答が失われた場合は、保存済み before snapshot、deterministic mutation key、期待 revision のちょうど 1 増加、適用後 state の一致を確認して成功を回収する。

`reassign-member` action は、ある member の責任者と `done` でない Contributor 分担を別の member へ移す（member の無効化・Team 異動の引き継ぎ用）。`fromMemberUserId` と `toMemberUserId` は trim・小文字化し、同じ member は `InvalidAutomationInput` で拒否する。どちらも持たない Work Item は `BulkReassignMemberNotInvolved` の失敗になる。移し先の検証、合併の規則、undo の扱いは [Work Items の「責任者と Contributor」](work-items.md#責任者と-contributor) のとおり。undo payload は元の `assigneeUserId` と `contributorAssignments` で、合併で消えた assignment ID は新しい分担として戻す。

Work Item template の payload は `contributorAssignments` を持てる。保存時は形（member か job role の少なくとも一方、予定工数 0〜60,000、status、最大 20 件）だけを確かめ、Work Item を作るときに通常の作成と同じく job role と active member を検証する。

Archive は hard delete ではなく reversible archive metadata を Work Item に保存する。通常 list/search は archived item を除外し、audit/detail/undo は保持する。未 archive の子を持つ親の archive は `WorkItemActiveChildren`、親が archive 済みの Work Item の復元は `WorkItemParentArchived` の conflict として item 単位で失敗する。確認の後に親子が変わって fence で書き込めなかった item は `WorkItemHierarchyChanged` になる。この 3 つの失敗は retryable で、階層を直した後の retry で確認し直す（Web の単体 archive は自動では retry せず、失敗を表示した後の次のクリックで retry する）。親子をまとめた archive・復元は通る。preview は同じ operation の同じ Team の item を相手として数えず、適用は archive なら子から親、復元なら親から子の順に item を並べ替えて、先に確定した item の状態で確認する（Bulk adapter の `orderItems`。retry も同じ順、Undo は逆順。[Work Items](work-items.md#archive復元と階層633)）。

## API

Rule/template/recurring の作成・更新・削除、rule の dry-run と execution retry は、Workspace 全体の定義（`ownerTeamId` なし）では Workspace administration 権限を要求する。Team が所有する定義（`ownerTeamId` あり）は、Workspace 管理者に加えてその Team の Team manager（Workspace の業務データを書けて、Team の全 active Project の manager である member）も扱える（下の「Team が所有する定義」）。Team rule の dry-run は所有 Team の Work Item だけを対象にする。Inbound webhook の list/detail を含む管理 API はすべて Workspace administration 権限を要求し、endpoint URL と opaque ID を一般 member へ開示しない。それ以外の参照 API は authenticated member、bulk API と form ingress は Workspace business-write 権限を要求する。Public inbound webhook は Cognito authentication を使わず、上記の HMAC、timestamp、idempotency guard をすべて要求する。

```text
GET       /api/automation/management-scopes
GET|POST  /api/automation/rules
PATCH|DELETE /api/automation/rules/{ruleId}
POST      /api/automation/rule-dry-runs
GET|POST  /api/automation/templates
PATCH|DELETE /api/automation/templates/{templateId}
POST      /api/automation/templates/{templateId}/duplicate
POST      /api/automation/templates/{templateId}/applications
GET       /api/automation/template-applications/{applicationId}
GET|POST  /api/recurring-work
PATCH|DELETE /api/recurring-work/{recurringWorkId}
GET       /api/automation/executions
POST      /api/automation/executions/{executionId}/retry
POST      /api/automation/forms/{formId}/submissions
GET|POST  /api/automation/inbound-webhooks
GET|PATCH|DELETE /api/automation/inbound-webhooks/{endpointId}
POST      /api/automation/inbound-webhooks/{endpointId}/pause
POST      /api/automation/inbound-webhooks/{endpointId}/resume
POST      /api/automation/inbound-webhooks/{endpointId}/rotate
POST      /api/automation/inbound-webhooks/{opaqueEndpointId}  # public signed delivery
POST      /api/bulk-operations/preview
POST      /api/bulk-operations
POST      /api/bulk-operations/{operationId}/retry
POST      /api/bulk-operations/{operationId}/undo
```

Create/duplicate mutation と inbound endpoint の create/rotate は `Idempotency-Key` と `X-Correlation-Id` を受け取り、同じ論理 mutation の client retry で再利用する。同じ create key を異なる payload に再利用した場合は conflict とする。Update と inbound lifecycle は `expectedRevision`、bulk apply は preview 由来の operation token で stale mutation を拒否する。

## Team が所有する定義

Rule、template、recurring Work は任意の `ownerTeamId` を持てる（[ADR 0087](adr/0087-team-owned-automation-definitions.md)）。省略は Workspace 全体の定義で、保存済みの定義はすべて省略として読む。`ownerTeamId` は作成時にだけ指定でき、更新の body で別の値を送ると `400 InvalidAutomationInput`。

- 管理: Workspace 管理者と、所有 Team の Team manager。Enterprise の role を持つ member は、今までどおり Workspace の `automation.manage` が要る。`GET /api/automation/management-scopes` は `{ workspace, teamIds }` で呼び出し元が管理できる範囲を返す（Workspace 管理者は全 Team。Enterprise の role を持つ member は Workspace の `automation.manage` があれば全 Team、なければ何も管理できない）。Team の設定の実行履歴は、Workspace の実行一覧を cursor でたどって所有 Team の分を集める。1回の検索は最大10ページで止め、履歴が残っていれば「さらに古い実行を探す」で続きを検索する。依頼フォームの更新・公開は、所有 Team を確かめた時点の revision と `expectedRevision` が一致しないと 409 にする。参照 API は今までどおり Workspace の全定義を返す。
- Team rule が保存時に拒否するもの（`403 AutomationTeamScopeViolation`）: `form` と `webhook` の trigger、`webhook` action、別の Team の `work-item-type` trigger、`values.teamId` が別の Team の create action、別の Team の Project への move・create・update（`assignedProjectId`。create は保存時に固定する template version の値を action の `values` で上書きした実効値で見る）、別の Team が所有する template や別の Team に作る template を使う create action。Workspace の rule は Team template を使えない。
- Team template: Work Item template の `payload.teamId` は所有 Team か空。Project / Workflow template は所有 Team を対象にした適用・preview だけを受け付ける（適用は今までどおり Workspace 管理者）。複製は元の所有 Team を引き継ぎ、元の Team を管理できる人だけが行える。
- Team recurring Work: `ownerTeamId` は `teamId` と同じでなければならず、Team を変える更新はできない。使う template は Workspace のものか同じ Team のもの。
- 実行: rule と recurring Work の execution は開始時の `ownerTeamId` を固定する。Team rule は event の `metadata.teamId` が所有 Team の event でだけ動く（schedule trigger は Team を持たないので対象外）。action の実行時にも、event の Work Item が別の Team の assign / move / update / comment / approval、作り先が別の Team の create、webhook を `403 AutomationTeamScopeViolation` で失敗させ、自動 retry しない。Team manager は自 Team の execution を再試行できる。
- Web: **設定 → Team → Team のオートメーション** で Team を選ぶと、その Team が所有する rule・template・繰り返し作業・実行履歴だけを表示し、作成した定義はその Team の所有になる。Webhook と template の適用は Workspace の設定だけに出す。Workspace の設定の一覧は全 Team の定義を表示し、Team の定義に所有 Team を出す。

## 運用

Automation event consumer と recurring schedule は通知 consumer から分離する。どちらも partial retry または Lambda failure destination、暗号化済み SQS DLQ、CloudWatch alarm を持つ。実行履歴は audit event で代用せず、attempt、action result、失敗理由、retry/dead-letter 状態を Automation table に保存し、correlation ID で audit timeline と関連付ける。CDK は event Lambda に outbound webhook prefix の `secretsmanager:GetSecretValue` を付与する。Schedule Lambda は同じ outbound read に加えて、期限切れ inbound secret を削除するため inbound prefix の `secretsmanager:DeleteSecret` を持つ。API Lambda は inbound prefix に対する create/read/version/delete 権限と、outbound webhook 配信に必要な `secretsmanager:GetSecretValue` を持つ。

Secrets Manager endpoint override は、選択した AWS region の standard/FIPS HTTPS hostname だけを許可する。Floci の local Lambda に限り、deploy script が `MUKUROJI_LOCAL_AWS_RUNTIME=floci` と内部 HTTP endpoint を組にして渡す。`NODE_ENV=production` ではこの marker を無効として local endpoint を拒否し、endpoint override だけを理由に固定の test credential を使わず AWS SDK provider chain に委譲する。
