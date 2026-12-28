# File / Version / Proofing / Approval

## 目的

成果物を Work Item、保存済み comment、Team scoped project に添付し、同じ画面で版管理、位置付きレビュー、承認まで完結させる。file body は API/Lambda を経由せず private S3 bucket へ直接転送し、metadata と業務履歴だけを DynamoDB と audit event に保存する。

## Security boundary

- upload/download URL は認証済み API だけが発行し、既定で upload 600 秒、download 300 秒で失効する。
- bucket は public access を全面拒否し、TLS、SSE-S3、versioning を必須にする。
- object key は `workspaces/<workspaceId>/files/<fileId>/<versionId>` とし、request から S3 key を受け取らない。file 名は key に含めず DynamoDB と download 時の `Content-Disposition` だけに持たせ、長い日本語名でも S3 の key 上限 (1,024 byte) を超えないようにする。以前の version は末尾に encode 済み file 名を持つ key のまま読み書きする。
- upload session は file 名・MIME type から形式を決め、byte 数を検証し、最大 2 GiB に制限する。形式は `contracts/src/file-types.ts` の catalog の 1 つで、file 名の最後の拡張子で決め、拡張子がないときだけ MIME で決める。最後の拡張子か MIME が実行形式・script・HTML・SVG などの危険な形式なら、Workspace の設定に関わらず `415 FileTypeNotAllowed`（`reason: dangerous`）にする。catalog にない形式は `unrecognized`、Workspace が止めている形式は `not-allowed` で、body の `allowedFileTypes` に Workspace が受け付ける形式の id を返す。保存する `contentType` と S3 の署名に使う MIME は catalog の正規の MIME にする。Workspace の設定は tenant profile の `fileTypes`（既定との差分）で、保存済み version の整合性検査は Workspace の設定ではなく catalog 全体で行う（ADR 0094）。`Content-Type`、`Content-Length`、`If-None-Match: *`、upload tag を署名対象にし、同じ論理 version の上書きを拒否する。object size は完了 API でも再検証する。
- GuardDuty Malware Protection が `GuardDutyMalwareScanStatus=NO_THREATS_FOUND` を付与するまで、API は access URL を発行せず、bucket policy も browser など API/GuardDuty 以外の principal による object read を拒否する。API execution role の例外は upload metadata と scan tag の検証に使い、access URL は clean と判定した immutable S3 VersionId にだけ固定する。`THREATS_FOUND` は `blocked`、scan failure/unsupported は `failed` として扱う。パスワード付きの圧縮ファイルなど scan できない形式は `failed` になり、画面は「スキャンできません」と、パスワードを外すか別の形式で添付し直す案内を出す。
- Upload object は最初に `mukuroji-upload=pending` を持ち、clean scan を確認した API と scheduled job `file-scan-results` だけが `completed` へ更新する。未使用 URL や delete 後に再利用された旧 PUT URL が作った孤立 current object は 7 日後に lifecycle で失効する。
- GuardDuty の検査結果の event のうち、file bucket の `NO_THREATS_FOUND` を EventBridge の rule が SQS queue `FileScanResultQueue` に入れ、毎分の `file-scan-results` が読む。upload 完了で固定した S3 VersionId と event の版が同じときだけ `completed` へ更新するので、誰も添付を開かなくても、添付済みの版は失効しない。完了していない upload の版は `pending` のまま失効する。判定の tag がまだ object に付いていない event と、File の row がまだ見つからない event（`FileIdIndex` は結果整合）は、捨てずに queue に残してやり直す。読めない event と更新に失敗した event も queue に残り、5 回で DLQ `FileScanResultDlq` に移って `FileScanResultDlqAlarm` を出す（[ADR 0163](adr/0163-settle-upload-tag-on-scan-result-event.md)）。
- Upload 完了は immutable S3 VersionId と `scanning` repair state を DynamoDB に先に確定し、その後に scan 結果を読み直して、clean tag を保持した `completed` 更新と `available` 反映を行う。確定の前に届いた検査結果の event は job が捨てるので、確定の後に読み直す。後半が一時失敗しても次回 read で同じ VersionId を再検証できる。
- Delete 確定後は各 immutable S3 VersionId に `mukuroji-deleted=true` を設定し、bucket policy が API や署名済み URL を含む全 principal の read を拒否する。GuardDuty と upload 完了 tag は上書きせず保持する。
- Guest は read-only とし、manager が upload 時に `guestAccess=true` を明示した file だけ参照できる。署名 URL、S3 key、authorization header は audit metadata に保存しない。

## Data model

`FileProofingTable` は `scopeKey` / `recordKey` を primary key とする。

```text
scopeKey  = WORKSPACE#<workspaceId>#TEAM#<teamId>#WORKITEM#<workItemId>
          | WORKSPACE#<workspaceId>#TEAM#<teamId>#PROJECT#<projectId>
recordKey = FILE#<fileId>
          | ANNOTATION#<fileId>#<versionId>#<annotationId>
          | APPROVAL#<approvalId>
          | FILE_APPROVAL#<fileId>#<approvalId>
          | APPROVAL_SUMMARY
          | DOWNLOAD#<downloadId>
          | ANNOTATION_DELETE#<receiptId>
```

Comment attachment は親 Work Item partition に保存し、`targetType=comment` / `targetId=<commentId>` で区別する。File row は全 version の immutable object key、scan state、現在 version、guest access、soft-delete retention を保持する。Approval main row は `subjectType=file-version|work-item` と `requestedByKind=member|service` を持つ。`FILE_APPROVAL` row は file-version subject だけに作成し、file delete 時に関連 approval/reviewer metadata を file prefix の強整合 Query だけで列挙する逆引き projection で、approval state と同じ transaction で保存する。Work Item subject は file row や逆引き row を要求しない。download URL の発行は URL 自体ではなく actor/file/version/time だけを履歴に残す。

Reviewer Inbox 用 projection は `WORKSPACE#<workspaceId>#REVIEWER#<memberKey>` partition に main approval への pointer、期限、reviewer/aggregate status だけを同じ transaction で保存する。comment を含む approval 全体は複製せず、bounded Query 後に BatchGet する。`APPROVAL_SUMMARY` は status count と `dueAt#approvalId` の pending set を原子的に増減し、read 時点の `overdueCount` / `pendingDueAt` / `nextDueAt` を算出する。request、reviewer decision、cancel の各 mutation は count が変わらない途中 decision も含めて summary の `updatedAt` を同じ transaction で進め、Focus の approval signal が原因発生時刻として利用する。`/api/work-items` は summary rows を最大 100 件ずつ BatchGet し、Inbox と report が同じ正本を利用する。

## API flow

Work Item の例を示す。Project は `/teams/{teamId}/projects/{projectId}/files`、comment upload は `/teams/{teamId}/issues/{issueId}/comments/{commentId}/files/uploads` を使う。

```text
POST /api/teams/{teamId}/issues/{issueId}/files/uploads
PUT  <presigned S3 URL>
POST /api/teams/{teamId}/issues/{issueId}/files/{fileId}/versions/{versionId}/complete
GET  /api/teams/{teamId}/issues/{issueId}/files
GET  /api/teams/{teamId}/issues/{issueId}/files/{fileId}/versions/{versionId}/access
```

Version 差し替えは `POST .../files/{fileId}/versions` で開始時に version 番号を採番する。upload 完了時は、完了した version の番号が現在 version より大きいときだけ現在 version を切り替える。先に採番した version が後から完了しても検証済みとして記録するだけで、現在 version は戻さない。annotation は `GET|POST .../versions/{versionId}/annotations` を使う。Image は正規化 x/y、PDF は x/y + 1 始まり page、video は x/y + millisecond timecode を保存する。

Annotation の解決・再開・削除は次の endpoint を使う。

```text
POST   .../versions/{versionId}/annotations/{annotationId}/resolve
POST   .../versions/{versionId}/annotations/{annotationId}/reopen
DELETE .../versions/{versionId}/annotations/{annotationId}
```

解決と再開は scope に書き込める member（guest 以外）なら誰でも行え、`resolvedAt` と `resolvedByMemberKey` を annotation row に保存・削除する。削除は作成者だけが行える。どちらも file が削除されていないことを `ConditionCheck` で確かめ、解決状態または作成者を条件にした Put / Delete と `annotation.resolved` / `annotation.reopened` / `annotation.deleted` の audit event を同じ transaction で保存する。すでに目的の状態にある解決・再開は変更せずに現在の annotation を返す。削除は同じ transaction で `ANNOTATION_DELETE#` receipt（scope と idempotency key hash から決めた ID、作成者・file・version・annotation・request fingerprint、`FILE_RETENTION_DAYS` 後の TTL）を保存する。応答が失われた削除を同じ作成者・対象・`Idempotency-Key` で再送すると、annotation がなくても receipt と一致すれば 204 を返す。fingerprint が異なる key の再利用は 409 `IdempotencyKeyReused`、存在しなかった annotation や別の key による削除は 404 `AnnotationNotFound` のままにする。receipt の prefix は `ANNOTATION#` で始まらないため、annotation の Query には含まれない。Annotation は version に紐づき、次の version へは引き継がない。

scope の一覧（`GET .../files`）は `ANNOTATION#` prefix も Query し、各 file の現在 version と各 file-version approval の対象 version に残る未解決 annotation の件数を `unresolvedAnnotationCount` として返す。

Approval は次の endpoint を使う。Project に直接添付した file の approval は、同じ形の `/api/teams/{teamId}/projects/{projectId}/approvals` 配下を使う。

```text
POST /api/teams/{teamId}/issues/{issueId}/approvals
POST /api/teams/{teamId}/issues/{issueId}/approvals/{approvalId}/decisions
POST /api/teams/{teamId}/issues/{issueId}/approvals/{approvalId}/cancel
POST /api/teams/{teamId}/projects/{projectId}/approvals
POST /api/teams/{teamId}/projects/{projectId}/approvals/{approvalId}/decisions
POST /api/teams/{teamId}/projects/{projectId}/approvals/{approvalId}/cancel
GET  /api/teams/{teamId}/issues/{issueId}/approvals/reviewer-candidates
GET  /api/teams/{teamId}/projects/{projectId}/approvals/reviewer-candidates
GET  /api/approvals/reviewer?limit=50&cursor=<opaque>
```

Work Item の approval（file・Document 版・Automation が作るもの）の reviewer は、Work Item の Team または割り当て Project を閲覧でき、判断を記録できる（Enterprise role では `work-items.read`・`files.read` と、decision endpoint が要求する `files.approve` を持つ）active member に限る（ADR 0152）。`GET /api/teams/{teamId}/issues/{issueId}/approvals/reviewer-candidates` は、この確認を通った active member だけを Project 版と同じ形・同じ paging で返し、認可は approval request の作成と同じ `files.approve` と Work Item の file write（guest 以外）にする。Web の file 欄は、どの scope でもこの候補だけを reviewer の選択肢に出す。

Project file の approval row は Project partition に保存し、`issueId` を持たない。subject は `file-version` だけで、完了時に遷移する Work Item がないため `completionTransition` は 400 `ApprovalCompletionTransitionUnsupported` で拒否する。Reviewer は Project の file を読んで判断を記録できる（Enterprise role では Project の `files.read` と、decision endpoint が要求する `files.approve` を持つ）active member に限り、Work Item を出さないため `work-items.read` は求めない。判断を記録できない member を選べると、pending approval が版の差し替えと削除を止めたままになるため、選出時と decision 時で同じ権限を確認する。Guest など外部メンバーの permission ceiling も decision の request 境界と同じく、設定済みの外部アクセス policy があるときか Enterprise role で判定するときだけ適用し、policy のない Workspace の guest は従来どおり Project の閲覧権限で選べる。依頼画面が reviewer を選べるよう、`GET .../approvals/reviewer-candidates` は選出時と同じ確認を通った active member だけを返す。Workspace の member 一覧を読む `members.read` を要求せず、member 一覧そのものも返さないため、Project の file だけを扱う Enterprise role でも依頼先を選べる。認可は approval request の作成と同じ `files.approve` と file write（guest 以外）で、返すのは member key と表示名・メールアドレスだけにする。候補ごとに membership と access を読むため、1 回の request では member key 順に最大 100 人の active member を同時実行数 8 で確認し、続きがあれば `nextCursor` を返す。cursor は member 一覧の中の位置と、その一覧の指紋（member key の hash）だけを表し、member を名指ししない。page の間に member が増減して一覧が変わると、古い cursor は 409 `ReviewerCandidatesChanged` で断り、位置のずれで member を読み飛ばさない。依頼画面は `nextCursor` がなくなるまで全 page を読み（同じ cursor が再び返ったときだけ失敗にする）、409 のときは最初の page から読み直す（3 回まで）ので、member key 順で後ろの reviewer も選べる。Guest 候補に必要な guest 共有は選んだ file ごとに判定するため、作成時の確認に残す。Reviewer Inbox と外部通知は Project の現在の閲覧権限と file の削除・guest 共有を再確認してから表示・配信する。Audit event の entity は Project で、deep link は Project の画面（`/projects/{projectId}/plan`）を指す。Focus は Work Item に紐づく approval だけを扱う。

Request は最大 20 人の active Workspace reviewer と期限を必須にし、decision comment は 2,000 文字までに制限する。Reviewer decision は approval revision で optimistic concurrency を行い、`approved` / `rejected` / `changes-requested` を保存する。File-version subject の pending approval 中は対象 version の差し替えと file delete を拒否する。Member requester または manager は revision 条件付き cancel で reviewer projection、pending count、summary を同じ transaction 内で解除できる。Automation の service requester は member identity として cancel できず、manager capability が必要になる。全 reviewer が承認した transaction では、Request 時に現在の configuration から選択・保存した完了先 workflow status へ canonical Work Item を遷移する。Decision 直前に configuration と Work Item を強整合 read し、両方の revision を transaction 条件に含めるため、完了先 transition の削除や同時更新は 409 conflict として全体を rollback する。Legacy Work Item は read-only のため Approval mutation の対象にしない。Approval row、reviewer projection、任意の File pending count、summary、Work Item transition、audit/outbox event のいずれかが競合した場合も全体を rollback する。

`approval.requested` と `approval.completed` は reviewer、member requester の notification candidate、deep link、subject/requester kind、workflow transition、automation hook を metadata に持つ。現在の event consumer は notification projection を行い、automation engine は同じ durable event を idempotent trigger として利用する。

## Project の成果物一覧

```text
GET /api/teams/{teamId}/projects/{projectId}/deliverables?approval=all|unapproved|pending|approved&kind=all|file|document-version|pull-request&unresolvedOnly=true&limit=50&cursor=<opaque>
```

Project の成果物を 1 つの一覧で返す。行は `kind` の discriminated union で、どの行も添付先 `owner`、更新日、Work Item に節目があればその `milestoneId` を持つ。`owner` は種別で持つ項目が違う。

- `owner.kind: 'project'`: `teamId` と `projectId` だけを持つ。Project に直接添付した file と、固定した版（Document の scope である Project）がこれになる。key とタイトルは持たない。
- `owner.kind: 'work-item'`: `teamId`、`issueId`、Work Item の `title` を持ち、表示用の `key` は付いていれば持つ（任意）。

- `kind: 'file'`: Project に直接添付した file と、Project の Work Item（comment 添付を含む）の file。最新 version と scan 状態、現在 version の承認状態（取り消されていない最新の file-version approval。なければ `none`）、現在 version の未解決 annotation 件数を持つ。
- `kind: 'document-version'`: Project の Document で固定した版。Document ID とタイトル、version ID と revision、版の名前、固定した時刻、その版の承認状態を持つ。
- `kind: 'pull-request'`: Project の Work Item に報告された pull request。報告時刻と、保存済みの verification（provider、repository、番号、verified なら state・draft・checks・review、確認時刻）を持つ。

承認状態は「成果を受け取る」という判断なので、pull request には持たせない。merge は GitHub 側の状態のままで、`merged` を `approved` に読み替えない。そのため `approval` の絞り込みでは pull request は `all` と `unapproved` にだけ残り、`pending` / `approved` では落ちる。`unresolvedOnly` は未解決 annotation を持つ file 行だけを残す。`kind` は 1 種類に絞る。

読む件数の上限は page ごとに次のとおり。

- 1 page は Project の Work Item 一覧（`assignedProjectId` index）の順に `limit`（既定 50、最大 100）件の Work Item を読む。`nextCursor` は Work Item 一覧の opaque cursor をそのまま使う。page 内は更新日の新しい順に並べる。ただし Work Item の file も pull request も対象にならない読み取り（`kind=document-version`、pull request だけを読む条件を満たさない `kind=pull-request`、Project の `work-items.read` を持たない Enterprise role）では Work Item 一覧を読まず、`nextCursor` も返さない（1 page で終わる）。
- 読む Work Item は、URL の Team が所有し、現在の `assignedProjectId` が URL の Project で、archive されておらず、呼び出し元が Project を閲覧できるものに限る。index は結果整合のため、候補の canonical Work Item を strongly consistent read で読み直し、その現在の割り当て・archive・閲覧権限で判定してから添付を読む。file row に保存された作成時の Project ではなく Work Item の現在の割り当てで判定するため、別 Project へ移した Work Item の添付は出ない。Enterprise role で Project の `work-items.read` を持たない人には Work Item を読まず、Project 自体の file と、読める固定した版だけを返す。Guest には `guestAccess` の file だけを返す。
- Work Item ごとの partition は `FILE#` を先に Query し、表示できる file がある partition だけ `APPROVAL#` と `ANNOTATION#` を Query する。同時に読む Work Item は 8 件までにする。
- pull request は、`approval` が `all` か `unapproved` で、`unresolvedOnly` を指定していないときだけ読む（ほかの絞り込みでは pull request の行が残らないため、report を読まない）。Work Item ごとに agent run report を 1 回だけ Query（続きの有無を知るため `Limit` 101 で新しい順に取り、処理するのは先頭 100 件。1 MB で止まった場合もそれ以上 Query しない）し、重複を除いた先頭 5 件の URL だけを対象にする。状態は保存済みの verification を GetItem で読むだけで、provider へは問い合わせない。保存がない URL は `unverified` の `unavailable`、allowlist 外の repository は `repository-not-allowed` として返す。
  読んだ report に 6 件目の別の URL があるか、読んでいない古い report が残る Work Item があれば、その page に `pullRequestsTruncated: true` を付ける。
- 固定した版は 1 page 目だけで読み、`unresolvedOnly` を指定した page では読まない（固定した版に注釈はないため）。Document 一覧は Workspace 全体の `DOCUMENT#` partition を読んでから scope と ACL で絞るため、`nextCursor` を追い、Project の Document が 51 件目まで見つかる（50 件を超えると分かる）か一覧が終わるまで読む。50 件ちょうどで cursor が残っていれば、51 件目を探して次の page も読む。読む page は最大 10 page にする。folder は一覧の段階で除き（`documentsOnly`。folder の子の件数を数える Query をしない）、archive 済みも除いて、Document ごとに `VERSION#<documentId>#` を最大 4 page Query して `version.pinnedAt` のある版を最大 20 件取る。固定した版がある Document だけ approval を Query する。403 / 404 はその Document の行なしとして扱う。Document 一覧・固定した版のどちらの読み取りでも、Documents が `503` を返す失敗（保存先が一時的に読めないとき、固定した版の名前や固定者が欠けた行など壊れた保存データ `InvalidStoredDocumentData`）は page 全体を `503`（`DeliverableDocumentsUnavailable`）、それ以外の Documents の失敗は `502`（同じ code）で返す。
- Document の可視性は Documents の ACL と、Document の scope で再評価した Documents permission で判定する。この endpoint は `files.read` で認可するため、Enterprise の principal には Workspace search と同じ `resolveEnterpriseDocumentScopeAccess` を通し、固定した版には Project の `documents.read` を要求する。Project の file は読めるが Document は読めない role には、file とプルリクエストだけを返す。
- 上の上限（Document 50 件、Document 一覧 10 page、1 Document の固定した版 4 page・20 版）のいずれかで読み切れなかった場合は、response に `pinnedVersionsTruncated: true` を付ける。上限到達を完了として隠さず、Web は一覧に「固定した版の一部を表示していません」と注記する。固定した版は 1 page 目だけで読むため、この項目も 1 page 目にだけ付く。
- 固定した版の approval は deliverable Work Item に紐づく。Document ごとに approval の index を新しい順に Query し、その Document の固定した版の approval だけを新しいものから 20 件まで読む（index の Query は 100 件ずつ最大 3 page、本体の BatchGet も 20 件まで）。index の Query か approval 本体の BatchGet が一時的に失敗したときは `503`、それ以外の失敗は `502`（どちらも `DocumentApprovalsUnavailable`）で返す。pointer の指す approval 本体がない、壊れている（必須の項目や既知の状態がない、member key が空白だけ、日時が ISO 8601 の UTC 表記でない、Work Item ID がない、Workspace・Team・Work Item が前後の空白を含めて保存先の partition と食い違う）、または pointer と別の Document・版を指すときも `503`（`InvalidApprovalState`）で返す。走査した範囲（必要な 20 件がそろうか 3 page に達するまで）に壊れた pointer（版や approval 本体の scope が欠けた行、別の Document の行）があれば承認なしとはせず `503`（`InvalidApprovalState`）で返す。1 page で canonical Work Item を読み直すのは 20 件までにする。
- approval の Work Item が別の Team にある、別の Project へ移った、archive された、または呼び出し元が閲覧できないときは、その approval を飛ばして古い approval を見る。
- 呼び出し元が Project の `work-items.read` を持たないときは approval を一切読まず（approval の保存先も呼ばない）、固定した版の承認状態はすべて `none` を返す。この場合は承認を確かめていないが、`pinnedVersionApprovalsTruncated` は付けない。Workspace の Guest も、Project を閲覧でき Document に明示的な閲覧権限があって固定した版が見えるときでも approval を読まない（approval の保存先は Guest に空の結果を返す）。承認があっても状態は `none` で、`pinnedVersionApprovalsTruncated` も付けない。`none` は「承認依頼がない」だけでなく「その人には承認を見せない」も含む。
- 版ごとに、読んだ approval を新しい順に見て、閲覧できる Work Item の最新の approval で承認状態を決める。決まった版は、そのあと index を読み切れていなくても、その状態を返す。読んだ approval で状態が決まらず古い approval が残るとき（読んだ 20 件に含まれない、または 3 page の Query で index を読み終えられなかったとき）、または 20 件の Work Item を読み終えて最新の approval の Work Item を確かめられなかったときだけ、古い approval で代用せず、その版の承認状態を `none`（未確認）として返し、page に `pinnedVersionApprovalsTruncated: true` を付ける。どの版も状態が決まっていれば、index を読み切れていなくてもこの項目は付けない。Project の Document が別の Project へ移った、または archive されたときは、その Document の固定した版を返さない。
- 節目は page ごとに planning graph を 1 回読み、Work Item link の `milestoneId` を ACL で絞った結果から引く。
- 絞り込みは page 内で行うため、条件に合う行がない page もある。CSV 出力は Web が全 page を読んで作り、`nextCursor` がなくなるまで読む（同じ cursor が再び返ったときだけ失敗にする）。読んだ page のどれかに上の上限の項目があれば、Web は書き出した CSV に一部が入っていない可能性を表示する。
- 一覧と CSV の範囲は URL の 1 Team に限る。Web は選択した Team、なければ Project を持つ唯一の Team を使い、表示中の Work Item の順序には依存しない。同じ Project ID が複数の Team にあり Team を選んでいないときは読まず、Team を選ぶよう案内する。Work Item の Project 変更・archive・復元・一括操作の後は一覧を背景で再取得する。
- 新しい index は追加しない（[ADR 0093](adr/0093-project-deliverables-and-project-file-approval.md)、[ADR 0139](adr/0139-project-deliverables-three-kinds.md)）。Work Item の Project 割り当ては変わるため、Project ごとの index は移動で古くなる。

## Audit / retention

File 作成、version、upload 完了、preview/download access、annotation、delete、approval request/decision/completion/cancel は state と同じ DynamoDB transaction で immutable audit event を保存する。Preview/download event は親 Work Item/Project activity から actor・version・時刻を追跡できる。resource ID は scope と idempotency key hash から決定的に作り、request fingerprint が異なる key 再利用は 409 にする。

Delete は metadata を即時非表示にし、file、annotation、approval、reviewer projection に `FILE_RETENTION_DAYS` 後の TTL を設定して、各 S3 key に delete marker を作成する。さらに `file.deleted` audit outbox consumer が tombstone を強整合 read し、immutable object version の deleted tag と従属 metadata TTL を冪等に補完する。S3 tagging または DynamoDB 更新が失敗した record は処理済みにせず stream retry / DLQ へ送るため、API 応答後の同期 cleanup failure も回復できる。

S3 lifecycle は非現行 version を既定 30 日保持してから削除する。delete marker 作成に失敗して `mukuroji-deleted=true` の object が current のまま残った場合は、tagged lifecycle が 1 日後に非現行化し、その後は同じ retention を適用する。正規に完了した live object は通常運用中に期限切れにせず、`pending` の孤立 upload だけを 1 日後に削除する。

## Validation

```sh
bun run server:test
bun run server:build:lambda
bun run cdk:build
bun run cdk:test
bun run web:test
bun run web:lint
bun run web:build
bun run web:build-storybook
bun run web:e2e
```
