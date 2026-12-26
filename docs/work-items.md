# Canonical Work Item

## 目的

Mukuroji の task / issue は、`WorkItemsTable` を正本とする Team-owned Work Item に統合する。
canonical Work Item は Workspace / Team の Work Item configuration で定義された workflow と custom field を必ず使用する。

```text
PK directoryTeamId = <workspaceId>#team#<teamId>
SK issueId          = <workItemId>
entityId            = team/<teamId>/issue/<workItemId>
```

API/UI contract は `@mukuroji/contracts` の `WorkItem`、`CreateWorkItemInput`、`WorkItemPatch`、`UpdateWorkItemInput` を共有し、server と Web に同じ DTO を再定義しない。

## Schema v2

Canonical row は次の field を持つ。

| Field | Required | Description |
| --- | --- | --- |
| `schemaVersion` | yes | Work Item contract の schema version。現在は `2`。 |
| `revision` | yes | 作成時 `1`。state update が成功するたびに `1` 増える。 |
| `directoryId` | yes | Workspace ID。 |
| `directoryTeamId` | yes | Primary partition key。 |
| `teamId` | yes | Work Item を所有する Team。 |
| `issueId` | yes | Physical sort key と公開 `id`。 |
| `key` | no | `ABC-123` 形式の短い参照。Workspace 内で一意で、作成後は変わらない。key を持つ前に作られた row は持たない（詳細は「Work Item key」）。 |
| `assignedProjectId` / `directoryProjectId` | no | 遂行先 project と project GSI key。未割当 Work Item では持たない。 |
| `title` | yes | Literal title。canonical row は `titleKey` を持たない。作成・更新では前後の空白を除いて 1〜256 文字（Unicode code point）で、超えると `400 WorkItemTitleTooLong`。Triage（上限 500 文字）や Request の回答から作るときは、255 文字に `…` を付けて収める。Automation の Work Item template の title も 256 文字まで。Import の dry-run は超える row を `WorkItemTitleTooLong` で拒否する。 |
| `description` | no | 詳細説明。 |
| `assigneeUserId` | yes | 最終責任者（accountable owner）である Workspace member の安定 ID。Work Item ごとに 1 人だけ。 |
| `contributorAssignments` | no | 作業を分担する Contributor の配列。空の場合は属性を持たない。詳細は「責任者と Contributor」を参照。 |
| `creatorMemberKey` | yes | Work Item を作成した Workspace member key。 |
| `sourceTriageEntryId` | no | Team Triage から作成された場合の source Entry ID。 |
| `sourceRequestId` | no | Form source から作成された場合の Request submission ID。 |
| `workflowSchemaVersion` | yes | 値を検証した Work Item configuration schema version。現在は `1`。 |
| `workflowStatusId` | yes | 解決済み workflow の status ID。 |
| `statusCategory` | yes | status 定義から確定した `backlog`、`unstarted`、`started`、`completed`、`canceled` のいずれか。 |
| `customFieldValues` | yes | configuration に対して検証済みの field ID / value map。値がなくても `{}` を保存する。 |
| `relationIds` | yes | Relation Graph から導出した `type:targetWorkItemId` の辞書順・重複なし配列。最大100件で、relation がなくても `[]` を保存する。 |
| `priority` | yes | `low`、`medium`、`high`。 |
| `priorityUpdatedAt` | no | `priority` の値が最後に変わった UTC ISO 8601 timestamp。新規 row は `createdAt` と同時に設定する。 |
| `schedule` | yes | 日付の意味、予定工数、timezone、稼働曜日、祝日を固定する canonical schedule。`schedule.plannedEffortMinutes` が見積の正本。 |
| `remainingEffortMinutes` | no | 記録された残工数（分、0 以上の整数）。未記録なら属性を持たない。 |
| `progressPercent` | no | 手入力の進捗率（0〜100 の整数）。未記録なら属性を持たない。 |
| `dueDate` | yes | `schedule` から導出する projection。`unscheduled` では空文字、それ以外は `YYYY-MM-DD`。 |
| `dueDateUpdatedAt` | no | 導出済み `dueDate` の値が最後に変わった UTC ISO 8601 timestamp。新規 row は `createdAt` と同時に設定する。 |
| `reopenedAt` | no | 完了・中止・archive の状態から未完了に戻った最後の UTC ISO 8601 timestamp。期限超過の escalation 通知の重複排除 key に入り、再開後に Project manager へ出し直すために使う。API response には含めない。 |
| `sortOrder` | yes | Team/project list の安定表示順。 |
| `createdAt` / `updatedAt` | yes | UTC ISO 8601 timestamp。 |

Canonical row と API response は旧固定 `status`、`titleKey`、`assignee`、`assigneeKey` を持たない。API response は上記に `id` と `source=dynamodb` を加える。

## Work Item key

週報、chat、commit message、branch 名、PR で Work Item を短く参照するため、新しい Work Item には作成時に `ABC-123` 形式の `key` を付ける（#375）。

- 形式は「Team の prefix（英大文字で始まる英大文字・数字 2〜10 文字）」「`-`」「1 から始まる連番」。比較と検索では大文字・小文字を区別しない。
- prefix は Team ごとに 1 つで、その Team で最初に Work Item を作るときに Team ID から決める。複数語の ID は頭文字（`platform-team` → `PT`）、それ以外は先頭 4 文字（`backend` → `BACK`、`team-1a2b…` → `TEAM`）。同じ Workspace の別 Team が使っていれば `PT2` … `PT10` を順に試し、それも埋まっていれば Team ID のハッシュから作る 4 桁の 16 進数を付けた prefix（`PT3F0A` など）を試す。この順は Team ID だけで決まる。Project を移しても key は変わらない。Project code（#340）から prefix を選べるようにするのは後続の作業。
- 連番は Team ごとの原子的な counter から取るので、同時に作成しても重複しない。作成が途中で失敗した番号は再利用しないため、欠番があり得る。
- 呼び出し元が ID を決めない作成では、Work Item ID も key の小文字（`pt-12`）にする。古い title 由来の ID と重なる番号は飛ばす。冪等作成（import・Public API・Triage の `api-`/`import-`/`triage-` ID、`idempotencyResourceId`）と Request 変換（`request-<submissionId>`）は従来どおりの ID に key を付ける。
- key と prefix と counter は Work Items table の Workspace ごとの registry partition（`<workspaceId>#work-item-key-registry`）に保存する。row は `entryType` が `work-item-key-prefix`（prefix → Team）、`work-item-key-counter`（Team の prefix と最後の番号）、`work-item-key`（key → Team と Work Item ID）のいずれかで、`sortOrder`・`updatedAt`・`directoryProjectId` を持たないので Work Item の GSI には入らない。table 全体を Scan する処理のうち、期限通知・横断整合性検査・Workspace search backfill は形の正しい registry row だけを読み飛ばし、Work Items の整合性 manifest（restore 照合）は registry row も digest に含める。どれも壊れた row では従来どおり失敗する。
- Focus のメンバーごとの index row（[ADR 0038](adr/0038-focus-member-work-item-index.md)）も Work Items table に置く。partition は `<workspaceId>#member-work-items#<正規化した member key>`、sort は `<encodeURIComponent(teamId)>#<encodeURIComponent(workItemId)>`、`entryType` は `work-item-member-index`。責任者と member の決まった Contributor 1人ごとに1行で、作成・更新（責任者か Contributor が変わったときの差分）・削除の transaction の末尾に条件なしで書く。GSI の属性を持たないので index には入らない。横断整合性検査と Work Items の整合性 manifest は registry row と同じく形の正しい index row を扱う。既存の Work Item の index row は data migration `0001-work-item-member-index` で作る。
- `work-item-key` row は Work Item の作成 transaction の最後に条件付き Put で書く。Work Item が作られなかった key は記録されない。
- `GET /api/work-items/keys/{key}` は key を `{ key, teamId, workItemId }` に解決する。存在しない key、key でない文字列、削除済みの Work Item、閲覧できない Team / Project の Work Item は、どれも同じ `404 WorkItemKeyNotFound` を返す。削除しても key の row は残り、固定 ID の作成では同じ ID が新しい key で作られ得るため、その ID の Work Item が今もその key を持つときだけ解決する。
- key は内部 API の Work Item、Public API の `GET /api/v1/work-items/{workItemId}/key`、coding-agent MCP の `get_task` に出る。Public API の `WorkItem` は closed schema で、既存操作の応答に property を足すと後方互換を壊すため、key は別 endpoint で返す。作成時の audit event の変更内容にも含める。
- title の上限 256 文字は Public API v1 の request（`title` の `maxLength`）を狭める変更で、互換チェックは失敗する。利用者がまだいないため、判断のうえで入れた（2026-11-16）。
- Team manager（Workspace の書き込み権限も必要）は `PUT /api/teams/{teamId}/work-item-key-prefix`（`{ keyPrefix, expectedKeyPrefix }`）で新しい Work Item の prefix を変えられる（[ADR 0055](adr/0055-team-work-item-key-prefix-change.md)）。`GET` は Team の閲覧者に現在の prefix、以前の prefix、最後の番号、`canManage` を返す。以前の prefix row は Team が持ち続け、古い key は解決し続ける。番号は counter から続き、prefix ごとに振り直さない。別の Team が持つ prefix は `409 WorkItemKeyPrefixTaken`、読み込み後に変わっていたら `409 WorkItemKeyPrefixChanged`。
- `GET /api/work-items/key-prefixes` は、呼び出した人が Work Item を閲覧できる Team の key prefix を `{ prefixes }` で返す。Web はこの一覧にある prefix の語だけをコメント本文と説明の key link にし、`UTF-8` のような語は link にしない。一覧を読めないとき（読み込み中・失敗）は従来どおり key の形の語をすべて link にする。
- 通知（Inbox・Slack・Email）は対象 Work Item の key を表示する（[通知](notifications.md#work-item-key-の表示)）。
- key を持たない既存 Work Item への付与は #365 の migration 契約で行う。

Strict reader は必須 workflow field がない row、未知の schema version、型が不正な status/custom field、不正または欠落した `relationIds`、不正な `schedule`、`dueDate` と schedule の不一致を canonical Work Item として返さない。field-specific timestamp がある場合は canonical UTC で `createdAt` 以上 `updatedAt` 以下であることも検証する。現在の configuration との整合は configuration 更新時の usage 検証と mutation 時の再検証で保証し、read 時に configuration は取得しない。

Schema v1 row の read-time upcast や自動補完は行わない。未知の version と v2 の必須 field を欠く row は fail-closed とする。field-specific timestamp 導入前の v2 row は互換のため保持し、内部 canonical response は `createdAt` を保守的な occurrence fallback として返す。汎用 `updatedAt` は priority や期限の発生時刻として代用しない。

### Schedule state

Create は完全な `schedule` を必須とし、update は完全な `schedule` の置換だけを受け付ける。`dueDate` は request input として受け付けず、server が schedule から導出する。`schedule` は次の4状態を明示し、欠落日付から別の状態を推測しない。

日付範囲と working-day duration の計算は、入力だけで過大な反復処理を起こさないよう最大 36,600 calendar days（約100年）の planning horizon に制限する。

| `mode` | Dates and duration | `dueDate` projection |
| --- | --- | --- |
| `unscheduled` | 日付と duration を持たない。 | `""` |
| `due-date` | `dueDate` だけを持つ。 | schedule の `dueDate` |
| `date-range` | 両端含む `startDate` / `endDate` と正の `durationDays`。 | schedule の `endDate` |
| `milestone` | 同一の `startDate` / `endDate` と `durationDays=0`。 | schedule の `endDate` |

Interactive な schedule 操作は、保存前に server preview を取得する。PlanningTable の canonical Work Item dependency が downstream にある場合、preview は各 Work Item の revision-bound before / after と signed date delta を返す。保存には preview の Planning revision を含む明示 confirm が必要で、server は graph と対象 Work Item revisions を再読して impact を再計算する。Constraint conflict、cycle、権限不足、stale revision がある場合は cascade 全体を拒否する。

Work Item Relation Graph の `blocks` / `blockedBy` は意味上の blocker であり、単独では schedule を変更しない。自動 reschedule が必要な関係は PlanningTable の qualified Work Item schedule dependency として別に作成する。

日付は `1000-01-01` から `9999-12-31` までの実在する `YYYY-MM-DD` に正規化する。`date-range.durationDays` は開始・終了を含む範囲で `calendarPolicy.workingWeekdays` に属し、`calendarPolicy.holidays` に含まれない日の数と完全に一致させる。`calendarPolicy.timeZone` は IANA timezone、稼働曜日は1件以上7件以下、祝日は重複のない local calendar date として最大512件まで保存する。通知と Web の due/overdue 判定は、現在時刻をこの time zone の local calendar date へ変換して同じ期限境界を使用する。`plannedEffortMinutes` は任意の非負の整数（分）であり、calendar duration とは別に扱う。

### Schedule baseline と slip

Project ごとに名前付きの schedule baseline を 20 件まで保存でき、そのうち 1 つが **基準（active）** になる（ADR 0016、0043）。`POST /api/teams/{teamId}/projects/{projectId}/schedule-baseline` は Project manager（Team を通した manager と system admin を含む）だけが呼べ、その Project に割り当てられた archive されていない全 Work Item の予定開始日・予定終了日（期限）・予定工数（`plannedEffortMinutes`）を固定して新しい baseline として保存し、基準にする。body の `name`（任意、前後の空白を除いて 80 文字まで、制御文字不可）が名前になる。保存するたびに基準の `revision` が 1 つ進み、前の baseline は保存済みとして残る。21 件目を保存すると、基準ではない最も古いものが消える。保存は idempotency key を持たないため、応答が失われた後に押し直すと、その時点の予定で新しい baseline になる（Web は自動再送しない）。

`PUT .../schedule-baseline/active`（body `{ baselineId, expectedRevision }`）は Project manager だけが呼べ、保存済みの baseline を基準に切り替える。`expectedRevision` は読んだときの基準の `revision` で、その間に保存・切り替えが入っていれば 409 になる。切り替えても baseline の中身（保存時刻を含む）は変わらず、基準の `revision` だけが進む。

| Status | `code` | 意味 |
| --- | --- | --- |
| `403` | `ScheduleBaselineForbidden` | Project を読めるが manager ではない（保存時）。Team 自体に権限が無い場合は Team の判定で 403 になり、`code` は無い。 |
| `404` | `ProjectNotFound` | Team 外の Project、または読めない Project。存在を明かさない。 |
| `400` | `InvalidScheduleBaselineRequest` | `name`・`baselineId`・`expectedRevision` が不正、または body が JSON でない。 |
| `404` | `ScheduleBaselineNotFound` | 指定した `baselineId` が保存されていない（読み取り・切り替え）。 |
| `409` | `ScheduleBaselineConflict` | 保存・切り替えの間に別の保存・切り替えが revision を進めた、または途中で権限が変わった。読み直して再実行する。 |
| `413` | `WorkItemListLimitExceeded` | Team 全体（Project 単位ではない）の archive されていない Work Item が 1,000 件を超える。 |
| `502` | `ScheduleBaselineCorruptState` / `ScheduleBaselineStorageFailure` | 保存済みの行が壊れている、または保存先が失敗した。 |
| `503` | `ScheduleBaselineRetryable` / `ScheduleBaselineUnavailable` / `ScheduleBaselineAuthorizationUnavailable` | 一時的に保存・読み込みできない。 |

`GET` は Project の viewer が読め、基準の baseline（`?baselineId=` を付けるとその保存済み baseline）の、今読める Work Item の entry だけを返す。応答の `activeBaselineId` が基準の ID、`savedBaselines` が保存済みの一覧（新しい順、entries なし、Work Item 数は読めないものも含む）。baseline が無い Project では `baseline: null`・`savedBaselines: []`。ADR 0016 の形式で保存された baseline は `legacy-r<revision>` の ID で出し、次の保存・切り替えで保存済みの行に書き出す。現在の予定との差（`startSlipDays` / `endSlipDays`、正が後ろ倒し、`effortDeltaMinutes`、正が工数増）は `deriveWorkItemScheduleSlip` で read 時に導出し、Web の詳細ペインの「ベースラインとのずれ」に出す。詳細ペインでは保存済みの baseline を選んで比べられ（その人の表示だけが変わる）、Project manager は表示中のものを基準に切り替えられる。保存・切り替えの応答も、GET と同じく今読める Work Item の entry だけを返す（保存される行は全 entry を持つ）。baseline のない Work Item の表示と既存 API は変わらない。

Project・Team の Gantt は、表示中の Work Item の Project（Team ごと、最大 50）の baseline を読み、各行の予定バーの下に baseline の期間を細いバーで重ね、行の左に終了の差（`+3d` など）を出す。Project の WBS 表と Team の表は列「ベースライン比の遅れ」（`baselineEndDelayDays`）で同じ差を出す（並べ替え・グループ化・filter には使えない）。差は `deriveWorkItemBaselineEndDelayDays` で導出し、週次まとめ（#631）の「遅れ」と同じく、完了した Work Item は実績終了日、未完了は今の予定終了日を baseline の終了日と比べる。取り消した Work Item、baseline 後に作った Work Item、読めない Project の Work Item には差を出さない。baseline は Gantt を開いているとき、または表にこの列があるときだけ読む。

保存・切り替えは baseline の行と同じ transaction で audit event を書く。`project.schedule_baseline_captured`（初回）、`project.schedule_baseline_replaced`（2 回目以降の保存）、`project.schedule_baseline_activated`（切り替え）で、entity は Project、target は `project-schedule-baseline`。changes には baseline ID・revision・保存時刻・Work Item 数の前後だけを残し、名前・Work Item の ID と日付は残さない。metadata には保存済みの件数と、上限で消した baseline の ID を残す。audit の書き込みが失敗すると baseline も保存されない。

Cycle ごとの baseline（Cycle に入っている Work Item のコミットを保存し、追加・除外・遅れを比べる）は Project の基準とは別で、`docs/planning.md`「Cycle の schedule baseline」と ADR 0059 にある。

Planning の Project / Initiative の近況（Planning update）の作成欄は、対象範囲の Work Item の Project の基準 baseline を読み、基準より終了が遅れている未完了の Work Item と、baseline より予測終了が遅い Milestone を遅れの大きい順に出す。「遅れ n 件を根拠に添付」で、これらを Work Item / Planning entity の evidence として 1 回でまとめて添付できる（手で選んだ根拠の分を 1 件残し、最大 99 件）。前回の近況が根拠にしていないものには「前回以降に新規」と出す。Planning の snapshot は実績終了日を持たないので、完了した Work Item は出さない。baseline を読めない Project が 1 つでもあると、欠けた一覧を出さずに読み込み直しを促す。

Focus は、責任者または Contributor の未完了 Work Item が baseline より Team 設定の日数以上遅れると `slipped` signal を出す（`docs/focus.md`）。

まだ無いもの: Focus の `slipped` signal の通知・Automation trigger。

### Estimate, remaining effort, and progress

見積（工数）の正本は `schedule.plannedEffortMinutes` の1か所だけです。工数管理、キャパシティ、Analytics、Table / Gantt / 詳細、MCP、Public API はすべてこの値を読み書きします。以前の工数管理の `TimeEstimate`（`PUT/GET /api/teams/:teamId/work-items/:workItemId/time-estimate`）は廃止しました。

| Field | 意味 | 書き込み |
| --- | --- | --- |
| `schedule.plannedEffortMinutes` | 見積（分）。 | schedule の置換。見積だけを変える置換は日付を動かさないため、dependency preview / confirm を必要としない。 |
| `remainingEffortMinutes` | 記録された残工数（分）。 | Work Item update。`null` で消す。 |
| `progressPercent` | 手入力の進捗率（0〜100）。 | Work Item update。`null` で消す。 |

不正な値は `400 InvalidWorkItemEffort` / `400 InvalidWorkItemProgress`（Public API は `validation_failed`）で拒否し、どちらの変更も他の field と同じ revision 付き transaction と audit event に入ります（audit の field 名は `remainingEffortMinutes` / `progressPercent`）。

導出規則は `@mukuroji/contracts` の `deriveWorkItemRemainingEffortMinutes` / `deriveWorkItemProgressPercent` で共通化しています。

- 残工数: `completed` / `canceled` は 0。それ以外は記録された残工数、なければ見積。どちらもなければ不明。
- 進捗率は Team の Work Item configuration の `progressMode` で選ぶ（省略時 `status-category`）。変更は configuration の保存として監査される。
  - `status-category`: `backlog` / `unstarted` は 0%、`started` は 50%。
  - `remaining-effort`: `(見積 - 残工数) / 見積`。見積が 0 以下、または残工数が未記録なら `status-category` に戻る。
  - `manual`: 記録された `progressPercent`。未記録なら `status-category` に戻る。
  - どのモードでも `completed` は 100%、`canceled` は対象外。

**移行方針**: 本番データはまだないため、旧 `TimeEstimate` row は移行せずに破棄します（読み手がなくなるだけで、既存 row があっても無視される）。`remainingEffortMinutes` / `progressPercent` を持たない既存 Work Item row は「未記録」として読み、strict reader は fail-closed にしません。

Relation の正本は `WorkItemConfigurationTable` の Relation Graph row であり、Work Item row の `relationIds` は検索と backfill のための派生 projection である。Relation の作成・削除 transaction は、graph metadata と reciprocal row に加えて source / target 両方の `relationIds` を同時に更新する。この projection 更新では Work Item の `revision` と `updatedAt` を進めない。

### 削除と参照の掃除（#633）

Work Item の削除は Public API の `DELETE /api/v1/work-items/{id}` だけで行う（Web は archive だけを出す）。削除は次を Work Item row の削除と同じ DynamoDB transaction で確定し、どれかが確定できなければ削除しない。

- 子（`child` relation）を持つ Work Item は削除しない（`409`）。archive 済みの子も数える。消すと子が存在しない親を指して残るためである。
- Relation Graph: 削除する Work Item が source の row と、その reciprocal row をすべて消し、graph の `revision` を 1 つ進めて `edgeCount` を減らす。相手側の `relationIds` は、削除する Work Item への relation を除いた値に書き換える（相手の `revision` は進めず、読んだ値のままであることを条件にする）。親の `relationIds` は子を持たないので書き換えない。relation がない Work Item も graph の `revision` を確認するので、準備の後に relation が付いた場合は削除しない。
- 子の復元を数える guard row（`CHILD_RESTORE#<id>`、[archive・復元と階層](#archive復元と階層633)）: 削除する Work Item の row を消す。
- Collection: Workspace の全 Collection row を strongly consistent に読み、削除する Work Item を参照する row を、参照を除いて次の `revision` で書き直す（読んだ `revision` を条件にする）。
- 準備の後に relation・相手の Work Item・Collection が変わった場合は `409 WorkItemDeletionReferencesChanged` で、読み直してやり直す。掃除の write が 80 件を超えると 1 transaction に収まらないため `409` で拒否する。
- 相手側の Work Item の activity には relation の削除を記録しない（削除の audit event は削除した Work Item に残る）。
- 準備の read の後に別の人が同じ Work Item を Collection に追加した場合、その参照は掃除されない。Collection の一覧は削除済みの Work Item を省くので表示には出ない。

## Configuration と mutation

Work Item configuration は Workspace default、Team override、built-in default の順で解決する。作成時に `workflowStatusId` を省略した場合は、解決済み workflow の `initialStatusId` を使用する。指定した status ID と custom field value は同じ解決済み configuration に対して検証する。

更新では `workflowStatusId` を patch し、server が status 定義から `statusCategory` を再計算する。Client が category を直接指定することはできない。priority と schedule は値が実際に変わった場合だけ対応する field-specific timestamp を進め、title や description など無関係な変更では保持する。dependency-aware schedule cascade も各 Work Item の導出済み `dueDate` が変わった行だけ `dueDateUpdatedAt` を進める。

```json
{
  "workflowStatusId": "approval-complete",
  "expectedRevision": 7
}
```

Work Item update は `expectedRevision` を必須にする。State update、activity event、audit event は同じ DynamoDB transaction で確定し、state condition は読み込み時の revision と一致する場合だけ成功する。成功 response は `revision=8` を返す。競合を timestamp や last-write-wins で隠さない。

| Status | Code | Meaning |
| --- | --- | --- |
| `400` | `InvalidWorkItemRevision` | `expectedRevision` が正の整数でない。 |
| `404` | `TeamIssueNotFound` | 対象 row が削除済み、または存在しない。 |
| `409` | `WorkItemRevisionConflict` | 読み込み後に別 mutation が revision を進めた。 |
| `503` | `InvalidTeamIssue` | Canonical table の row が strict schema を満たさない。 |

Web は list/detail response の revision を mutation body に含める。`WorkItemRevisionConflict` では optimistic state を戻して再取得し、新しい revision で明示的に再試行する。

## 責任者と Contributor

`assigneeUserId` は Work Item の最終責任者で、常に 1 人である。複数人で作業する場合も責任者を複数にせず、作業の分担は `contributorAssignments` に分けて保存する（#239）。

各 Contributor は次の値を持つ。

| Field | Required | Description |
| --- | --- | --- |
| `assignmentId` | yes | Work Item 内で安定する 32 桁 hex ID。server が採番する。 |
| `memberUserId` | no | 担当メンバーの Workspace user ID。未定なら持たない。 |
| `jobRoleId` | no | Work Item configuration の `jobRoles` の stable ID。 |
| `plannedEffortMinutes` | no | 予定工数（分）。0 以上 60,000 以下の整数。 |
| `status` | yes | `planned`、`in-progress`、`done`。 |

- `memberUserId` と `jobRoleId` の少なくとも一方が必要である。ロールだけの Contributor は、担当者が未定の段階の計画に使う。
- 同じメンバーは 1 つの Work Item に 1 回だけ設定できる。Contributor は最大 20 件。
- 更新では `contributorAssignments` に完全な置換リストを送る。既存の Contributor は `assignmentId` を付けて残し、新規の Contributor は `assignmentId` を省略する。存在しない `assignmentId` は拒否する。フィールドを省略した更新は保存済みの Contributor を変更しない。
- 新しく追加するメンバーは active な non-guest member でなければならない。検証時に読んだ member row の version・status・role を Work Item 書き込みと同じ transaction の `ConditionCheck` で固定するため、検証後 commit 前に無効化されたメンバーは保存せず `409 WorkItemAuthorizationChanged` を返す。追加後に無効化されたメンバーは、元の `assignmentId` を付けて送れば他の変更をしても残せる。`assignmentId` を省略して同じメンバーを送り直した場合や、既存の `assignmentId` に別のメンバーを設定した場合は新しい割り当てとして再検証する。再割り当ては別の flow で扱う。
- archive 済みのジョブロールは既存の Contributor に残せるが、新しく設定できない。
- Contributor の変更は `work-item.updated` audit event の `contributorAssignments` field change として記録する。
- Public API の作成・更新は `contributorAssignments` を受け付けず、読み取りは返さない。例外は Workspace 管理者だけが使う import と export で、[Public API の import と export](./public-api.md#csvjson-import-と-export) のとおり Contributor を取り込み、書き出す。
- ジョブロールは archive で廃止する。名称変更と archive は Contributor が参照中でも保存でき、保存済み Contributor は `id` で参照するため影響を受けない。Contributor が参照しているジョブロールを設定から削除する保存は `409 WorkItemConfigurationInUse` で拒否する。Contributor を変更する作成・更新は、ジョブロールの検証に使った configuration revision と `CONFIG_WRITE_LOCK` を同じ transaction で guard するため、設定保存の usage 検証と並行して削除予定のジョブロールを割り当てることはできない（[Work Item configuration](./work-item-configuration.md) の lock 手順を参照）。
- 保存済み contributor の member ID は trim・小文字化済み・256 文字以内・制御文字なし、ジョブロール ID は設定 ID の文法に従う必要があり、外れた row は読み取り時に失敗する。
- contributor を変更する更新で `expectedRevision` が古い場合は、assignment ID の検証より先に `409 WorkItemRevisionConflict` を返す。

個人向けの画面では、責任者の仕事と参加している仕事を分けて扱う。

- Focus は [Focus queue の「責任者と参加」](./focus.md#責任者と参加) のとおり `involvement` で区別する。
- My Tasks は、利用者が責任者の Work Item に加えて、`contributorAssignments` に member として入っている Work Item を表示する。後者のカードにだけ「参加」の badge を付け、担当者の表示はこれまでどおり責任者を示す。対象の判定は Focus と同じで、責任者が Contributor の一覧にも入っている場合は責任者として扱い、自分の分担が `done` の Contributor は進行中の Work Item から外れ、完了・キャンセル済みの Work Item には残る。ロールだけの分担はどの利用者の My Tasks にも入らない。判定は Web が取得済みの Work Item から行い、状態の移動などの操作可否はこれまでどおり Work Item の書き込み権限で決まる。

通知、引き継ぎ、負荷、テンプレートは次のとおり扱う。

- 通知: 新しく Contributor になった member（責任者と、最初から `done` の分担を除く）に `contributor` reason の通知を1件送る。種類は `assignment`。状態・日程・archive・期限の通知は責任者だけ、承認は reviewer、購読は watcher の reason で届き、Contributor の追加では作成者への `creator` 通知も出さない。`contributor` だけの通知は、受信者が今も Contributor のときだけ Inbox に出て配信される（[Notifications](./notifications.md)）。
- 引き継ぎ: member の無効化や Team の異動では、Bulk operation の `reassign-member` action（`fromMemberUserId` → `toMemberUserId`）で責任者と、`done` でない分担を移す。`done` の分担は記録として残す。移し先がすでに Contributor なら、移す分担の予定工数を移し先の分担に足し（上限 60,000 分）、その分担が `done` なら `in-progress` に戻す。移し先は通常の更新と同じく active な non-guest member であることを検証し、commit 時に fence する。Work Item ごとに preview・revision 確認・retry・undo ができ、undo は元の責任者と Contributor を戻す（無効化済みの member へは戻せないので失敗する）。対象の一覧は `GET /api/work-items?member=<memberKey>&open=true` で読む。`member` は `involvement` と併用できず、閲覧できる範囲を狭めるだけである。Web は Workspace 管理のメンバー一覧の「担当の引き継ぎ」から使う（[Automation](./automation.md#bulk-operation)）。
- 責任者の不在・無効の検出: 「担当の引き継ぎ」は利用停止した member にも開け、その人が責任者のまま残っている未完了の Work Item を一覧する。
- 負荷: decided member の `done` でない分担の予定工数を、Team の workload snapshot に読み取り専用で数える（[Capacity planning](./capacity-planning.md#contributor-の予定工数)）。capacity planning には保存しない。
- テンプレート: Work Item template の payload に `contributorAssignments`（`memberUserId`・`jobRoleId`・`plannedEffortMinutes`・`status`、最大 20 件）を書ける。ジョブロールと member は、template から Work Item を作るとき（Automation の create action と繰り返し作業）と Work Item configuration の保存時の参照検査で、通常の作成と同じ規則で検証する。

## Read model

- Team list/detail と project list は同じ canonical store を読む。
- `GET /api/work-items` は現在ユーザーが閲覧できる active Team の canonical Work Item を集約し、project 未割当も返す。詳細は次の「Workspace 横断の読み取り」を参照する。
- board、calendar、gantt、Workspace Home、My Tasks、Inbox、reports は canonical response と解決済み configuration を共有する。
- `/api/teams/{teamId}/issues` と `/api/projects/{projectId}/issues` は canonical store を参照する API alias である。
- 新規 Workspace と demo seed は最初から strict canonical schema の Work Item だけを作成する。

## Workspace 横断の読み取り

閲覧できる Work Item が数千件、Team が数十あっても Home、Dashboard、My Tasks、Focus、Planning、Project 一覧が開けるように、Workspace 横断の読み取りは次の 3 種類に分けている。

| 読み取り | 用途 | 上限（超えると `413 WorkItemListLimitExceeded`） |
| --- | --- | --- |
| `GET /api/work-items?limit=…&cursor=…` | 画面に必要な範囲だけを読む（My Tasks、Team 概要、Team メンバー） | 1 page 最大 200 件。page 数の上限なし |
| `GET /api/work-items/summary` | 件数と進捗だけを使う画面（Home、Dashboard、Project 一覧） | 評価 20,000 件、Team 100 |
| server 内部の全件読み取り | Focus、Planning snapshot、AI assistance | 保持 10,000 件、Team 100 |

どの読み取りも Team partition を最大 8 並列、1 回 500 件ずつ base table の強整合 Query で最後まで読む。以前の「全体 200 件、Team 20、partition あたり 1,000 件」の上限は、`limit` も `cursor` も付けない旧来の `GET /api/work-items` の 200 件だけを残している。

### `GET /api/work-items` の page と filter

- `limit`（1〜200、既定 100）または `cursor` を付けると `{ workItems, nextCursor? }` を返す。`nextCursor` が無くなるまで同じ filter で読み続ける。
- page の各 Work Item は `viewerCanEdit` を持つ。guest でなく書き込める人が、その Team と Work Item の Project で member 以上のときだけ `true`（Enterprise の権限で決まる Workspace では、変更の endpoint と同じ `work-items.write` を Project に、Project のない Work Item は Team に付いた `teams.write` と `work-items.write` の両方か、その Team の Project への `work-items.write` で評価する。Team に付いた `work-items.write` は子 Project にも及ぶので、Project を持つ Team ではそれだけで `true` になる。Project を持たない Team では、Team に付いたどちらか一方だけでは変更の endpoint を通らないので `false`。一覧の読み取りで解決した閲覧者の役割は使わない）。Web の計画画面はこれで読み取り専用の行を決める。変更は各 endpoint があらためて認可する。
- 1 request が評価する row は 2,000 件まで（archive 済みなど filter で落ちる row も数える）なので、絞り込みが強いと `workItems` が `limit` 未満（0 件もある）でも `nextCursor` が付く。件数が少ないことを終端と見なさない。
- 順序は Team ID、次に Work Item ID。cursor は filter と `includeArchived` に結び付いており、別の filter で使うと `400 InvalidWorkItemPageCursor` になる。
- filter はどれも閲覧できる範囲を狭めるだけで広げない。
  - `involvement=mine`: 責任者（`assigneeUserId`）または Contributor が自分の Work Item
  - `member=<memberKey>`: 責任者または Contributor が指定した member の Work Item（引き継ぎ用。`involvement` とは併用できない）
  - `teamId`: その Team の partition だけを読む
  - `projectId`: その Project に割り当てた Work Item
  - `statusCategory`: 繰り返し指定またはカンマ区切り（`backlog` / `unstarted` / `started` / `completed` / `canceled`）
  - `open=true`: completed と canceled を除く
- 不正な値は `400 InvalidWorkItemListQuery` / `InvalidWorkItemPageLimit`。

### `GET /api/work-items/summary`

Team と Project ごとの bucket（Project 未割当は `projectId` なし）に `total`、`open`、`completed`、`highPriorityOpen`、`overdueOpen`、`attentionOpen`、`inReview`、`assignees` を返し、`totals` に全体の `total` / `open` / `completed` を返す。archive 済みは数えない。期限切れは各 Work Item の schedule の timezone で今日より前の期限を指す。Work Item 本体は返さないので response は Work Item 数に比例して大きくならない。

### 既存の `{ workItems }` client の移行手順

`limit` も `cursor` も付けない request は互換のために残しているが、閲覧できる Work Item が 200 件を超えると `413` になる。移行は次の順で行う。

1. 件数や進捗だけを使っているなら `GET /api/work-items/summary` に置き換える。
2. 一覧が必要なら、画面の範囲に合う filter（`involvement=mine`、`teamId` など）を付ける。
3. `limit=200` を付け、`nextCursor` が返る間は `cursor=<nextCursor>` を付けて同じ filter で読み続ける。response の `workItems` を連結したものが従来の `workItems` に当たる。
4. `413 WorkItemListLimitExceeded` は「範囲を絞る必要がある」という意味なので、generic error ではなく原因を表示する。Web は `tasks.error.limitExceeded` を表示し、API の message を「原因」として併記する。

Web の `loadWorkspaceWorkItems(accessToken, includeArchived, filter)`（`web/src/issues/queries/workspaceWorkItemLoader.ts`）は 3 の手順を実装しており、集めた Work Item が 10,000 件を超えると同じ `413` 相当の error にする。絞り込みが強いと空の page が続くので、page 数では打ち切らない（一度返った `nextCursor` がまた返る、または 500 page を超えたときだけ読み取り停止の error にする）。

## Team / Project の一覧

`GET /api/teams/{teamId}/issues` と `GET /api/projects/{projectId}/issues` も 1 response の件数に上限がある。

- `limit`（1〜200、既定 100）または `cursor` を付けると、Team は `{ teamId, issues, nextCursor? }`、Project は `{ projectId, issues, canReadCustomerImpact, nextCursor? }` を返す。`nextCursor` が無くなるまで同じ条件で読み続ける。
- 順序は並び順の GSI（Team は `TeamIssueSortOrderIndex`、Project は `AssignedProjectIssueIndex`）の `sortOrder`。cursor が指す位置は「page が返した最後の Work Item の直後」か「ある `sortOrder` 以下をすべて評価し終えた境界」のどちらかで、返していない Work Item（archive 済み・別 type・閲覧できない Project のもの）の ID は cursor に入らない。server は呼び出し元の directory で GSI の key を組み立て直し、cursor に directory や DynamoDB の key は入らない。
- DynamoDB は 1 回の Query で最大 500 row を読み、1 row ずつ評価する。page が埋まった時点で返した Work Item の直後から再開するので、除外される row が続いても Query は数回で済む。
- cursor は Team / Project の ID、`includeArchived`、`workItemTypeId` に結び付いており、別の一覧や条件で使うと `400 InvalidWorkItemPageCursor` になる。Team の一覧では別 Team の Work Item を指す cursor も拒否する。
- 1 request が評価する row は 2,000 件まで。archive 済み・別 type・閲覧できない Project の Work Item は評価後に除くので、`issues` が `limit` 未満（0 件もある）でも `nextCursor` が付くことがある。2,000 件のうち 100 件は同じ `sortOrder` の読み切り用に取っておき、通常の評価は 1,900 件で止める。1,900 件目が返さない Work Item だった場合は、同じ `sortOrder` の row を残りの 100 件の範囲で読み終えてから境界の cursor を返し、読み終えられなければ `503 WorkItemListReadStalled` にする。Query の `Limit` は残りの評価予算を超えないので、DynamoDB が 1 request で評価する row は常に 2,000 件以下。
- page をまたいで読む間に並び順を変えると、同じ Work Item が 2 回返る・1 回も返らないことがある。Web は Team ID と Work Item ID で重複を 1 件にまとめ（上限の 10,000 件も重複を除いて数える）、変更後に一覧を読み直す。
- `limit` も `cursor` も付けない旧来の request は互換のために残しているが、閲覧できる Work Item が 1,000 件を超えると `413 WorkItemListLimitExceeded` になる。移行手順は `GET /api/work-items` と同じく、`limit=200` を付けて `nextCursor` を追う。

Web の `loadTeamIssues` / `loadProjectIssues`（`web/src/issues/queries/scopedWorkItemLoader.ts`）は `limit=200` で cursor を最後まで追い、`loadWorkspaceWorkItems` と同じく 10,000 件を超えると `413`、cursor が進まないと `503 WorkItemListReadStalled` 相当の error にする。Team / Project 画面はこの 2 つを原因付きで表示する（`tasks.error.scopeLimitExceeded` / `tasks.error.readStalled` と `tasks.error.reason`）。

### 期間で絞る読み取り（`scheduledFrom` / `scheduledTo` / `unscheduled`）

Team / Project の一覧は、schedule で絞った範囲だけを読める。

- `scheduledFrom=YYYY-MM-DD&scheduledTo=YYYY-MM-DD`: schedule が期間（両端を含む）にかかる Work Item だけを返す。期限（`due-date`）は期限日が期間内、期間（`date-range`）とマイルストーンは開始〜終了が期間と重なるものを返す。期限のない Work Item（`unscheduled`）は含めない。
- `unscheduled=true`: 期限のない Work Item だけを返す。期間とは同時に指定できない。
- 2 つは必ず組で指定し、実在する日付で `scheduledFrom <= scheduledTo`、期間は最大 400 日（`SCOPED_WORK_ITEM_SCHEDULE_WINDOW_MAX_DAYS`）。違反は `400 InvalidWorkItemScheduleWindow`。
- 判定は `@mukuroji/contracts` の `matchesScopedWorkItemScheduleFilter` で、Web も同じ関数を使う。
- 並び順・cursor・評価予算は通常の一覧と同じ。期間外の Work Item は archive 済みや閲覧できない Work Item と同じく「評価して除く row」なので、cursor に ID は入らず（#462 の方針を維持）、`issues` が `limit` 未満でも `nextCursor` が付くことがある。cursor は期間と `unscheduled` にも結び付いており、別の期間で使うと `400 InvalidWorkItemPageCursor` になる。
- 範囲用の GSI は追加していない。期間の重なりは 1 つの GSI の key 条件では表せず（開始と終了の 2 条件）、追加には既存 Work Item への属性の backfill も要るため、まず既存の並び順 GSI を評価予算つきで読み、返す Work Item だけを期間で絞る。DynamoDB が読む row 数は全件読み取りと同じだが、1 request は 2,000 row までで、response と Web が保持する件数は表示期間の分だけになる。読み取りの費用が問題になったら、期限日の GSI（期限・マイルストーン）と期間の開始日 GSI を分けて検討する。

Web の Project 画面（`TaskPage`）は、表示中のレイアウトに合わせて読む範囲を決める。

| レイアウト | 読む範囲 |
| --- | --- |
| 期限カレンダー | 表示中の 1 か月（`scheduledFrom` = 1 日、`scheduledTo` = 月末）と `unscheduled=true` |
| 期限順（ガント） | 表示中の 3 か月（開始月の 1 日〜2 か月後の月末）と `unscheduled=true` |
| テーブル・ボード | 一覧全体（従来どおり cursor で読み切る） |

- 期限カレンダーは表示中の月の全日付を並べ、「前の月 / 今月 / 次の月」で月を移る。カードは主日付（期限・開始日）が表示中の月にあるものだけを置く。期間が前月から続く Work Item は、主日付の月で表示する。
- ガントは表示期間の日付を 1 日 1 列で並べ、「1 か月前 / 今月から / 1 か月後」で期間を 1 か月ずつ動かす。期間をまたぐバーは期間の端で切る。依存関係の相手が表示期間の外にある同じ Project の Work Item でも、Planning snapshot の `projectId` で同じ Project と判定し、外部 Project 扱いにしない。
- 期限のない Work Item は、期限カレンダーの「予定なし」とガントの未計画 row に必要なので、期間とは別の `unscheduled=true` の読み取りで毎回すべて読む。期間の読み取りと期限なしの読み取りは、それぞれ 10,000 件の上限を持つ。
- 画面を開いたときは、保存済みビューを含めてレイアウトが決まるまで一覧を読まない。期限カレンダーやガントで開いた場合も、最初の読み取りから期間で絞る。表示月・期間は画面の state で、URL には残さない（再読み込みすると今月に戻る）。
- 範囲外の Work Item を deep link（`?teamId=…&issueId=…`）や検索結果から開いた場合は、従来どおり詳細 API で取得した Work Item を一覧に足し、詳細 pane を開く。`teamId` の無い `?issueId=…` は、期間で絞った一覧では Team を決められないので、その Project を持つ各 Team の詳細 API で同じ ID を引き、Project に割り当てられた Work Item を一覧に足してから従来どおり解決する（同じ ID が複数 Team にあれば曖昧として扱う）。表示月・期間は自動では移らない。ガントではその Work Item の row が出るが、バーは表示期間の外なので描かない。
- 日程の変更を確定したあとの再読込は同じ期間で読み、期間から外れた Work Item は一覧から消える。同じ Project の別の一覧（全体、別の月・期間）の cache は変更のたびに再検証し、レイアウトを切り替えたときに古い日程を出さない。
- ボードは列（workflow status）ごとに読まず、一覧全体を読む。列ごとの件数表示、列をまたぐ drag の並び順（`sortOrder`）、検索・絞り込みが一覧全体を前提にしており、列ごとに page を読むには status 別の並び順 GSI が要るため。1 Project 10,000 件を超えるボードは、引き続き `413` の原因表示になる。

### 大きな一覧の表示

読み込んだ Work Item は検索・絞り込み・並び替え・件数表示のすべてに使い、描画だけを段階的に行う。

- テーブル（Team / Project）と期限順リストは最初の 200 行、ボードは列ごとに最初の 50 枚を描画し、「さらに N 件を表示（未表示 M 件）」で同じ件数ずつ追加する。
- 詳細を開いている Work Item と、Team のテーブル・ボードでキーボード focus がある行・カードは、段階表示の範囲外でも描画する。
- 期限順リストの依存関係の線は、描画済みの行の間だけに引く。
- 期限カレンダーは日付ごとに表示するので段階表示しない。
- 2,000 件の Team / Project で、本番 build の初回表示とボード・期限順・期限カレンダー・テーブルの切り替えはそれぞれ約 2 秒以内（`web/e2e/tasks.spec.ts` の Issue #458 の test で、cursor の読み切りと段階表示を確認している）。

### まだ残している上限

- Web の Team 画面と、Project のテーブル・ボードは一覧全体を cursor で読み切る。1 一覧 10,000 件を超えると読み込めない。Project の期限カレンダーとガントは表示期間と期限なしの Work Item だけを読む（期限なしが 10,000 件を超えると読み込めない）。
- 期間で絞る読み取りも、DynamoDB では並び順 GSI を評価予算つきで読み、期間外の row を評価後に除く。範囲用の GSI は未追加。
- Planning publish の canonical 読み取りは集約読み取りと同じ最大 100 Team・全体 10,000 件、Task view の relation 解決は最大 100 Team（1 request の強整合 point read は 2,000 回まで）。Planning の snapshot と mutation は今も閲覧できる Work Item を全件読む（#459）。
- Work Item 作成は Team partition 全件を読まない。ID は key から決め、`sortOrder` は並び順 GSI の最大値を 1 件だけ読んで 10 足す。GSI は結果整合なので、ほぼ同時の作成で同じ `sortOrder` になることがある（一覧は ID で順序を決める）。

## 階層（WBS）と roll-up

`GET /api/teams/{teamId}/work-item-hierarchy` は Team の Work Item を親子の木として返す（`TeamWorkItemHierarchyResponse`）。Enterprise の route 権限は Team の Work Item 一覧と同じ `work-items.read` とする。各 node は `parentWorkItemId`、木の中の `depth`、`1.2.3` 形式の `wbsNumber`、兄弟の順序 `hierarchyRank`、子の ID（兄弟順）を持つ。`rollup` は呼び出し元が読める直接の子を 1 件以上持つ node にだけ付く。子がいても 1 件も読めない node には付かないので、クライアントは `rollup` がない場合を扱う。応答の `graphRevision` は、並び替えや indent / outdent で `PUT .../parent` に渡す `expectedGraphRevision` に使う。

- 親は各 Work Item の `relationIds` にある `parent:<id>` から読む。兄弟は `hierarchyRank` の順に並ぶ（[兄弟の順序](work-item-configuration.md#兄弟の順序hierarchyrank)）。
- 木と WBS 番号は archive されていない Team の全 Work Item から作るので、誰が読んでも同じ番号になる。応答には読める Work Item だけを入れる。親を読めない Work Item は `parentWorkItemId: null` と `parentHidden: true` を持ち（Web はその階層を変えさせない）、`depth` は読める祖先だけを数える。親が archive 済みか見つからない Work Item と、保存済みの循環を切った Work Item は最上位に置き、同じく `parentHidden: true` を付ける。並べ替えで保存済みの親を黙って外さないためである。
- `rollup` は読める子孫だけ（読める親を通って届くもの）を数える：子の数、子孫の数、status category ごとの数、未完了の子孫の数、見積（`plannedEffortMinutes`）の合計と見積を持つ子孫の数、残工数の合計、子孫の日付の最小と最大（`startDate` / `endDate`）。親自身の値は含めない。期限だけの Work Item は期限を両端として数える。
- 1 Team 1,000 件（`WORK_ITEM_HIERARCHY_MAX_ITEMS`）を超えると `413 WorkItemListLimitExceeded` を返す。

### archive・復元と階層（#633）

archive は Work Item を木・WBS 番号・roll-up から外す操作で、削除の代わりに使う（Web は削除を出さない。削除は Public API の `DELETE /api/v1/work-items/{id}` だけ）。木が壊れないように、archive と復元に次の規則を置く。

- 子を持つ Work Item は、archive されていない子が 1 件でも残っていれば archive できない（`409 WorkItemActiveChildren`）。子を先に archive するか、別の親へ移す。子をまとめて archive しない理由は、復元で「一緒に archive した子」だけを戻す記録が要るためで、必要になったら別の Issue で扱う。
- 親が archive 済みの Work Item は復元できない（`409 WorkItemParentArchived`）。親を先に復元する。復元した子が親の見えない最上位に出て、WBS 番号が変わるのを避けるためである。
- 同じ一括操作（Bulk archive）で同じ Team の親と子をまとめて archive・復元できる。preview は何も書く前に走るので、操作内の相手を archive・復元済みとみなして確認から外す。適用では相手を外さず、archive は子から親の順（操作内の祖先の数が多い item から）、復元は親から子の順に適用し、各 item は先に確定した item の状態で確認する。request の並び順には依存しない。途中の子が失敗すると、その親は `WorkItemActiveChildren` で失敗するので、archive 済みの親の下に未 archive の子は残らない。Retry も同じ順に、Bulk の Undo はその逆順に適用し、Undo も相手を外さずに確認する。
- 確認は直接の親子だけを relation graph から読み、子の数によらない固定数の項目を archive・復元の更新と同じ transaction で fence する。archive は relation graph の revision と、親の子復元 generation（`WorkItemConfigurationTable` の `CHILD_RESTORE#<親 ID>` row、子より先に読む）を ConditionCheck する。復元は relation graph の revision と親の revision を ConditionCheck し、親の子復元 generation を 1 進める（同じ操作で親も復元するときも進める）。これで子が何件でも単独で archive でき、確認の後に子が付いた・子が復元された・親が archive された場合は書き込まずに競合として失敗する。削除済みの相手（relation だけが残っている）は確認から外す。
- 階層の確認で拒否された Bulk item と、確認の後に親子が変わって fence で書き込めなかった Bulk item（`409 WorkItemHierarchyChanged`）は retryable として残す。子を archive するなど Work Item 自体を変えずに階層を直すと request と operation token が変わらないので、Web は同じ操作の再実行で retry endpoint を呼び、最新の親子で確認し直す。validation の競合を自動で繰り返さないように、Web は階層の失敗をその場では retry せず、そのページで失敗を表示した後の次のクリックでだけ retry する（再読み込みの後は 1 回目のクリックで失敗をもう一度表示する）。Bulk Undo で拒否された item も Undo 可能なまま残り、親を復元した後にもう一度 Undo できる。
- 完了ポリシー（`parentCompletionPolicy`）の `reject` と roll-up は、もともと archive 済みの子を数えない。archive できるのは子がすべて archive 済みの親だけなので、archive 済みの親の下に数えられる子は残らない。

Web の Team Work Item テーブルは、表示設定の「階層（WBS）で表示する」をオンにすると（グループ化していないとき）この木を outline として表示する。行は階層の順に並び、WBS 番号・字下げ・折りたたみ（ブラウザごとに Team 単位で記憶）・子の集計を示す。フィルタで親が隠れた行は、表示されている一番近い祖先の下に入る。タイトルにフォーカスがある行（または J/K で選んだ行）で Alt+Shift+→ / ← を押すと 1 つ下 / 上の階層へ、Alt+Shift+↑ / ↓ で兄弟の中で並べ替える。折りたたまれた行は J/K と一括選択の対象から外れる。

同じ表示設定は、ほかの画面の outline とガントにも効く。複数 Team の Work Item を並べる画面は、表示中の Work Item の Team ごとに階層を読み（`useTeamWorkItemHierarchies`）、Team ごとの木を最初に現れた順に並べる。階層を読めなかった Team（1,000 件超の `413` など）の Work Item は階層なしで並べ、「一部の Team の階層を読み込めませんでした」と再読み込みボタンを出す。

- Project のテーブル: グループ化していないとき、Team 画面と同じく階層の順・WBS 番号・字下げ・折りたたみ・子の集計を示す。階層の移動（Alt+Shift+矢印）は Team 画面だけで行う。折りたたみはブラウザごと・Project 単位で記憶する。
- ガント（Project・Team・マイタスク）: 行を階層の順に並べ、WBS 番号と字下げを示し、子を持つ行は折りたためる。子孫を持つ行には、計画バーの上に子孫の最早開始〜最遅終了（roll-up の `startDate` / `endDate`）を示すサマリーバーを描く。サマリーバーの日付は読める子孫すべてから作るので、フィルタや表示期間で子が隠れていても変わらない。表示期間を決めないガントは、サマリーバーも入るように期間を広げる。
- Team とマイタスクのガント: Team 画面の表示形式に「ガント」を、マイタスクに「ボード / ガント」の切り替えを足した。表示設定のグループで「プロジェクト」を選ぶと、複数 Project の Work Item を Project ごとの見出しの下にまとめる（ほかのグループ項目でもまとめられる）。グループの件数には折りたたんで隠れた行も数える。階層の outline はグループの中で作り、親が別のグループにある行はそのグループの最上位に置く。この 2 つのガントは表示専用で、日程の変更は詳細 pane で行う。マイタスクの折りたたみはブラウザごとに記憶する。
- 検索: Work Item の結果のタイトルの前に WBS 番号を示す。番号は結果に含まれる Team の階層から読み、読めない Team の結果は番号なしで示す。WBS 番号での絞り込みはしない。
- Export: 開発者設定の Work Item export（CSV / JSON）に `wbsNumber` を入れる。Team ごとに階層を 1 回読み、読めない Team と archive 済みの Work Item は空にする。

## 運用

開発中の schema は既存 row を自動変換しない。Schema を更新した環境は保持済みの開発データを削除し、現行 application/CDK の seed または API で strict schema v2 row を作り直す。Seed には `creatorMemberKey`、`workflowSchemaVersion`、`workflowStatusId`、`statusCategory`、`customFieldValues`、空の `relationIds`、正しい `schedule`、および schedule から導出した `dueDate` が必要である。

Production data を保持する必要が生じた後の schema migration は、対象 version と移行仕様を定めた別の変更として設計・検証する。
