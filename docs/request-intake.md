# Request form / intake queue

Issue #30 の request intake は、外部 requester が見る公開契約と、Workspace 内部の routing・権限・Work Item 変換を明確に分離する。

Form submission は保存時に Team-scoped `TriageEntry` も同じ transaction で作成する。
`/api/request-queue` は Form の公開・回答・attachment を管理する互換面として残し、
Team の受入判断、owner、SLA、snooze、複数 source の一覧は
`/teams/{teamId}/triage` を正本とする。個人の Inbox に Triage state を複製しない。
Request action と requester reply は対応する Triage Entry を同じ transaction で更新する。
Entry が存在しない submission は data-integrity error（`503 RequestTriageEntryMissing`）として
fail closed にし、Triage を更新しない fallback は持たない。

## Domain model

Request Form の root row は管理名、scope、draft、link、revision、現在の公開 version を保持する。draft の保存は公開済み response を変更しない。publish は次の version row を immutable snapshot として追加し、link が参照する version を進める。version row を更新・削除する API は提供しない。

Form definition は次を version とともに固定する。

- locale 別 title、description、confirmation message
- section と field の表示順
- text、email、URL、number、boolean、date、select、attachment field
- required、length、range、線形時間で評価できる制限付き pattern（完全 anchor、group / alternation / backreference / 可変 quantifier を禁止し、固定 `{n}` は1000以下）
- 先行 field の回答だけを参照する section/field conditional logic
- consent 文面と privacy URL
- attachment の件数、byte 数、MIME allowlist

Private routing snapshot は Team、Project、workflow status、assignee、priority、due-date offset、ordered condition、Work Item mapping を保持する。これは public DTO に含めない。Team scope の form は scope 外の Team へ route できない。

Submission は `formVersion` と immutable `formSnapshot` を保存する。管理画面は current draft ではなくこの snapshot で過去回答の field label、option、consent を表示する。workflow/custom field は publish 時と Work Item conversion 時の両方で current configuration に照合し、削除・変更済み参照は暗黙補完せず fail closed にする。

## Access boundary

Link mode は次の3種類である。

- `public`: capability URL を知る requester が anonymous submit できる。
- `auth-required`: active Workspace member の Cognito access token を要求する。
- `internal`: active Workspace member 専用 link として扱う。

Invalid、expired、revoked、archived link は同じ `RequestFormUnavailable` response を返す。public GET は `definition` と短命 one-time submission session だけを返し、Workspace ID、Team、Project、workflow、assignee、role、capability、rate-limit 設定を返さない。submit 成功 response も opaque receipt、confirmation、reply thread token だけである。

Form 管理は Workspace owner/admin と、Team scope の form に限りその Team の Team manager（Team の全 active Project の manager で、Workspace の業務データを書ける member。[ADR 0087](adr/0087-team-owned-automation-definitions.md)）が行う。Team manager の一覧は自分が管理する Team の form だけを返し、Workspace scope の form や他の Team の form の参照・更新・publish、scope を Workspace や他の Team へ変える更新は `403 RequestFormScopeDenied`。Enterprise の role を持つ member は今までどおり Workspace の `requests.manage` が要る。`GET /api/request-forms/management-scopes` は呼び出し元が変更できる form の範囲を `{ workspace, teamIds }` で返す（Enterprise の role を持つ member は `requests.manage` で判定）。legacy queue read と attachment download は Workspace owner/admin に限定する。
Team Triage の read/action はそれぞれ対象 Team の viewer/member access を再検証し、
guest は source の `guestVisible` projection 以外を読めない。外部 thread token は追加情報
reply だけを許可し、任意の宛先、routing、status、assignee を指定できない。

## Storage and abuse controls

`RequestIntakeTable` は `scopeKey` / `recordKey` を primary key とし、TTL `expiresAt` と `RequestQueueIndex` を持つ。主な row は form、immutable version、hashed link/session/thread lookup、submission、upload、rate counter、duplicate pointer、email receipt である。

DynamoDB の 400 KB item 上限より十分小さく保つため、normalized form draft は128 KiB、回答全体は96 KiB、thread message history は64 KiB、submission root の event projection は32 KiB、保存 item は360 KiBを上限とする。Append-only event 本体は submission mutation と同じ transaction で immutable な別 row に保存し、detail / mutation response ではその event row を時系列に復元する。Queue response は一覧取得時の N+1 query を避けるため、submission root の bounded event projection を返す。件数上限だけでなく UTF-8 byte 数を server で検証し、超過時は DynamoDB へ書き込む前に `413 RequestPayloadTooLarge` を返す。

Public form GET は version と link digest に bind した短命 session を発行する。submit transaction は session を一度だけ consumeし、同じ fingerprint の response-loss retry だけ同じ receipt を返す。別 payload での再利用は `409` で拒否する。

Rate-limit key は trusted Lambda connection address だけを server secret で digest 化し、raw IP を保存しない。User-Agent や application header は rate identity に含めず、requester が client quota を任意に回避できないようにする。client と link/thread global の counter は別 namespace で、一つの DynamoDB transaction により条件付きで同時更新する。どちらかが上限なら両方を rollback し、無効 capability は counter row を作成しない。honeypot、minimum submit time、payload/field/attachment 上限も server で再検証する。

Duplicate detection は Workspace、form、normalized visible answers の keyed digest を利用し、候補 ID を提示する。自動的に terminal status へ遷移せず、admin の `mark-duplicate` action を必要とする。

## Attachment boundary

Request attachment は既存 private/versioned S3 bucket と GuardDuty Malware Protection を再利用する。API が生成した `workspaces/.../request-submissions/...` object key に対して、content type、size、server-side encryption、pending tag を固定した短命 PUT URL を発行する。

Submission session ごとに発行できる upload 件数と累積 byte 数を DynamoDB の atomic counter で form policy 以下に制限する。Consumed session は追加 upload を発行できない。Attachment ごとの one-time claim token は browser memory だけに保持し、server には HMAC digest だけを保存することで、submission session 更新後も raw token を response や回答へ永続化せず所有を照合する。Attachment ID は発行元 field と一対一で照合し、同じ ID の複数 field 利用を拒否する。GuardDuty scan が `available` になるまでは submission 自体を受理せず、clean 確認後にだけ pending lifecycle tag を解除する。

Submission は upload session と form field の対応、実 object size、immutable S3 version、scan status を検証する。内部 download URL は current scan tag が `available` の場合だけ発行し、clean 確認後に pending lifecycle tag を completed へ変更する。Object key と version ID は internal API response に含めない。

## Email ingestion

Email ingestion Lambda は HTTP API にも CloudFront にも公開しない。Provider/SES adapter は HTML、quoted reply、任意 header を除去した `RequestEmailEnvelope` を作り、timestamp と HMAC-SHA256 signature を付けて専用 Lambda を invoke する。

Email channel の abuse control は署名前の Provider/SES adapter 境界で実施する。Adapter は sender、reply thread、受信先ごとの rate limit と provider spam verdict を検証し、上限超過 event を署名または Lambda invoke しない。Lambda 内の Message-ID dedupe は再送の冪等性を保証するものであり、adapter の rate limit を代替しない。

Lambda は5分の replay window、constant-time signature、thread token、Message-ID dedupe、normalized sender と最初の email field の一致を検証する。Email 本文は plain text requester message としてだけ保存し、本文や subject から status/routing command を解釈しない。専用 function role は RequestIntakeTable 以外の business table を変更できない。

Email ingestion は既存 submission の reply thread 専用であり、宛先だけを知る任意 email から新規 submission は作成しない。初回 request は versioned form、必須回答、consent、attachment policy を public/shared API で検証する。`request-more-info` の staff message は requester thread に保存され、公開完了画面が capability token で thread を定期取得するため、同じ画面から追加情報を確認・返信できる。SMTP/notification provider への outbound 配信はこの境界の外である。

## Work Item conversion and trace

Triage の `accept/create` action は saved routing と operator override を組み合わせ、current
Team directory、Project access、active assignee、workflow、custom field validation を再実行する。
Work Item は `sourceTriageEntryId` を保持し、Form source では従来の `sourceRequestId` も保持する。
Work Item は Entry の source と requester から決めた本文の出どころ `origin` も保持する（公開 link の Form、Workspace guest が
signed-in で送った Form、email は `external-request`、chat・webhook・agent-run は `imported`、member が signed-in で送った Form と manual handoff は `member`）。社外の出どころは
Public API と MCP の `get_task` に出て、Team の Agent settings `requireOriginReview` が on なら、人が Web で確かめるまで
agent は着手できない（[ADR 0148](adr/0148-work-item-origin-and-review.md)）。

Work Item row、specialized event、generic audit event、configuration/authorization guards、Triage の
`accepted` state、source association、operation receipt、Form submission の `converted` status と pointer は
一つの `TransactWriteItems` で確定する。同じ action を retry した場合は Entry-bound な
deterministic Work Item ID と receipt から既存結果を返すため、response loss で二重
Work Item を作らない。Submission、Triage Entry、Work Item のそれぞれから source を
双方向に追跡できる。

## Requester view and notifications

`auth-required` / `internal` link から signed-in member が送った submission は、正規化した
member key を `requesterUserId` として保存する。`public` link の submit は session があっても
requester を記録せず、匿名の挙動を変えない。保存と同じ transaction で
`WORKSPACE#<workspaceId>` partition に `REQUESTER#<memberKey>#SUBMISSION#<submissionId>` の
`requester-submission` index row を追加する。Submission ID は作成時刻で始まるため、
`GET /api/my-requests` は1回の Query を降順に読み、cursor は検証済みの prefix 内に限る。
Index row は `workspaceId` を持ち、tenant export / delete の対象になる。

Requester 向けの read / reply は、保存された `requesterUserId` と認証済み member が一致する
submission だけを返し、他人の submission は存在しないものと同じ `404` にする。Response は
form title、状況、受付番号、requester thread（staff message と requester reply だけ）に限り、
回答、routing、triage owner、event summary（却下理由など）、重複先を含めない。Reply は
thread link と同じ rate limit と冪等 receipt を共有し、Enterprise の権限は自分の設定と同じ self-service（`workspace.read`）として扱う。

Work Item は requester が現在その Team / Project で `work-items.read` を持つ場合（Team / Project 単位の Enterprise 付与と従来の Project 参加を含み、Work Item の route と同じ判定）だけ key・title・status category を返し、
読めない場合は `restricted` として完了したかどうかだけを返す。
Triage の重複操作で既存 Work Item に統合した依頼は、submission の `requesterOutcome: duplicate`
を保存し、Work Item への link を残したまま依頼者には「重複」と表示する。

追加情報の依頼、見送り、重複、受付（Work Item 作成または既存 Work Item への link）、作成した
Work Item の完了は、同じ transaction の audit outbox に `request.requester.<kind>` event を書く。
Event は Team / Project / Work Item scope を持たず、form title と定型文だけを
`notificationMessage` に入れ、deep link は `/my-requests?requestId=…` にする。Collaboration
projection は scope のない requester event を reason `requester` の候補だけに配り、Inbox は
読み取り時に submission がまだその member のものかを確かめる。完了通知のため、Form から作った
Work Item は API に返さない `sourceRequester`（member key と form title）を持ち、完了遷移の
transaction の最後に notification を追加する。Work Item の更新だけでなく、完了遷移付きの承認で
完了した場合も、承認 decision の transaction の最後に同じ notification を追加する。通知は受信箱だけに届け、member の channel 設定にかかわらず Email・Slack・Push には送らない。判断は ADR 0088 を参照する。

## API

Public/shared:

- `GET /api/request-intake/{token}`
- `POST /api/request-intake/{token}/uploads`
- `POST /api/request-intake/{token}/submissions`
- `GET /api/request-threads/{threadToken}`
- `POST /api/request-threads/{threadToken}/replies`

Signed-in requester:

- `GET /api/my-requests`（`limit`、`cursor`）
- `GET /api/my-requests/{submissionId}`
- `POST /api/my-requests/{submissionId}/replies`

Workspace admin（form は Team manager も自 Team の分）:

- `GET|POST /api/request-forms`
- `GET|PUT /api/request-forms/{formId}`
- `POST /api/request-forms/{formId}/publish`
- `GET /api/request-queue`
- `GET /api/request-submissions/{submissionId}`
- `POST /api/request-submissions/{submissionId}/actions`
- `POST /api/request-submissions/{submissionId}/attachments/{attachmentId}/access`

Triage action は `assign`、`request-more-info`、`reject`、`mark-duplicate`、`convert` の explicit union で、すべて `expectedRevision` を要求する。Terminal submission への追加 mutation は `409` で拒否する。
