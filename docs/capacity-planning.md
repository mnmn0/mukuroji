# Workload, capacity, and resource allocation

Issue #33 の capacity planning は、Team の member profile、resource request、resource assignment を正本にし、#27 の planning と #32 の time tracking を read model として組み合わせます。

## Availability rules

`WorkloadMemberProfile` は IANA `timeZone`、曜日ごとの working minutes、holiday、skills、role を保持します。休暇は profile に持たず、メンバーのカレンダーから読み取ってメンバー単位に持ちます（下の「Calendar time off」、[ADR 0135](adr/0135-calendar-time-off-replaces-approval.md)）。`fromDate` / `toDate` は member の local calendar date です。

`calendarSource: "workspace"` の profile は Workspace カレンダー（#337）を継承します。計算の前に、`timeZone` を Workspace の time zone に、Workspace が稼働しない曜日を disabled に置き換え、Workspace の休日（会社の休日と、使う設定なら日本の祝日）を profile の holiday に足します。profile 側の曜日 schedule は個人の勤務時間と勤務しない曜日、holiday は個人の休みとして残ります。Workspace カレンダーは新しい Work Item の calendar policy と同じもの（`readWorkspaceWorkItemCalendarPolicy`）を使います。`calendarSource` が無い profile（継承の導入前に保存したもの）と `"custom"` は、profile 自身の time zone・schedule・holiday だけを使います。`PUT .../profiles/:memberId` で `calendarSource` を省くと、今の設定を保ちます（新しい profile は `"custom"`）。Web の稼働プロファイルは新しい profile を `"workspace"` で作ります。snapshot の member summary は編集用に保存値（継承前の time zone・schedule・holiday）と `calendarSource` を返し、cell の capacity は継承後の値です。

1. 曜日の schedule が disabled なら capacity は 0 です。
2. holiday はその日の capacity を 0 にします。
3. カレンダーから読み取った休暇のうち本人が除外していないものを差し引きます。終日の予定はその日の scheduled minutes をすべて、時刻つきの予定は member の time zone でのその日と重なる分を引き、合計は scheduled minutes を超えません。member summary の `timeOff` は休暇のある日の `{ date, minutes }` だけを返し、件名は返しません。
4. assignment の effort は、対象期間の available date に均等配分します。すべての日が unavailable の場合は指定された calendar date に配分し、overflow を検出できるようにします。
5. UTC の time entry は member の timezone の local midnight で分割します。DST の 23/25 時間日も calendar date として扱います。

## Demand and status

各 cell の値は次のように計算します。

- `allocatedMinutes`: active assignment の capacity reservation の合計。そのうち `tentative` の assignment の分を `tentativeAllocatedMinutes` に返します。
- `plannedEffortMinutes`: assignment が計画する Work Item effort の合計。
- `actualMinutes`: `submitted`、`approved`、`locked` の time entry の合計。draft と rejected は actual に含めません。snapshot は表示期間と、表示対象の Work Item assignment の期間を包含する bounded range を `TimeEntryTeamDateIndex` のキー条件で取得します。最大 7 日の time entry が期間境界を跨ぐため、開始時刻の下限だけはその分だけ前倒しします。
- `remainingEffortMinutes`: Work Item ごとに1つの source だけから決めます（0 未満にはしない）。Work Item に記録された残工数があればそれを使い、なければ正本見積（`schedule.plannedEffortMinutes`）から actual を差し引きます。見積もない Work Item だけは assignment の planned effort 合計から actual を差し引きます。見積と assignment の planned effort を二重に数えないよう、以前の `max(estimate, planned effort 合計)` は使いません。完了・キャンセル済みの Work Item は 0 です。この残工数は同じ Work Item を持つ assignment へ planned effort（0 の場合は allocation）で加重配分します。Work Item がない assignment は planned effort を残り工数の初期値にします。
- `varianceMinutes`: `capacityMinutes - allocatedMinutes`。
- `status`: capacity が 0 で demand がなければ `unavailable`、差が負なら `over`、0 なら `balanced`、正なら `under` です。

日次 cell を Workspace の「週の開始曜日」から始まる week（未設定なら月曜始まり）、または calendar month に集約できます。member ごとに timezone が異なっても availability は member の local date で再現されます。

## Contributor の予定工数

Work Item の Contributor（#239）の予定工数は、capacity planning の state に保存せず、snapshot のたびに canonical Work Item から読みます。

- 数える分担は、member が決まっていて、`done` でなく、予定工数が 1 分以上ある分担です。Work Item が完了・キャンセル済み、archive 済み、日程なしの場合は数えません。ロールだけの分担は member の capacity に載せられないので数えません。
- 分担は Work Item の日程（範囲なら開始日〜終了日、期限だけなら期限日）に、予定工数を allocation と planned effort の両方として、assignment と同じ規則で配分します。
- その member が同じ Work Item の canceled でない resource assignment を持つ場合は（confidential を含め）、assignment が正本なので分担は数えません。
- Work Item の残工数は従来どおり Work Item ごとに1つの source から決め、resource assignment と Contributor の分担に planned effort で加重配分します。分担を足しても見積は二重に数えません。
- workload profile のない member、閲覧できない Project の Work Item の分担は数えません。
- snapshot の `contributorShares` に数えた分担を返します。`assignments` には入らず、画面から移動できません。
- Workspace 全体の合計（Team view の `workspaceAllocatedMinutes` と `/api/workload`）にも、全 Team の分担を同じ重複除外で数えます。合計は閲覧範囲によらず全件を数え、閲覧できない分は内訳で非表示の割当に入ります。そのため snapshot のたびに、archive されていない全 Team の見積を読みます。capacity planning の state をまだ保存していない Team も、空の state として読みます。Team の snapshot で別 Team の見積を読めない（Work Item の読み取り上限を超えるなど）ときは、Workspace 合計を返さずに Team の値だけを返し、snapshot に `workspaceTotalsUnavailable: true` を付けます。画面にはその旨を表示します。それ以外の失敗は Team の snapshot も失敗にします。`/api/workload` は失敗として返し、分担を黙って落としません。

## Resource requests and assignments

`ResourceRequest` は project、role、skill、期間、requested effort、confidential flag を持ちます。assignment の allocation 合計に応じて `open`、`partially-filled`、`filled` を導出します。Team manager は（Project 付きの request は、その Project の manager でもある場合に） `PATCH /api/teams/:teamId/workload/requests/:requestId` で title、role、skill、期間、requested effort、confidential flag を変更し、`status: "canceled"` で取り消せます。request の `expectedRevision` と Team の `expectedTeamRevision` を検証し、stale write は `409` で拒否します。取消は、その request を埋める assignment がすべて `canceled` のときだけ受け付けます（残っていれば `409 ResourceRequestHasActiveAssignments`）。`cancelAssignments: true` を付けると残りの assignment も同じ書き込みで取り消します（confidential を見られない manager が見えない confidential の assignment を巻き込む場合は `409`）。巻き込む assignment ごとに、その Project の manager 権限と member の可視性を単独の assignment 変更と同じく確かめ、確認後に assignment が増えていれば `409 ResourceRequestAssignmentsChanged` を返します。一緒に取り消せる assignment は 98 件までで、超える場合は `413 ResourceRequestCascadeTooLarge` を返します（先にいくつかを個別に取り消します）。取り消した request は変更できず、新しい assignment の追加や紐づく assignment の再有効化も `409 ResourceRequestCanceled` で拒否します。confidential な request は、confidential を見られない manager には `404` を返します。

`ResourceAssignment` は member、project / Work Item（必要に応じて Cycle / recurring-work の識別子も保持）、期間、allocation、planned effort、status を持ちます。drag/drop の reschedule / reassign は assignment の `expectedRevision` と Team の `expectedTeamRevision` を同時に検証し、stale write を `409` で拒否します。`POST /api/teams/:teamId/workload/what-if` は同じ計算を使いますが保存しません。

Team member 画面は 6 週間の weekly snapshot を読み、先に休暇と仮の assignment の影響（超過する週）、次にメンバー × 週の負荷、最後に role ごとの不足（role 付き resource request の未割り当て分と同じ role のメンバーの空き時間の差）を出します。計算は Web の `web/src/workload/model/teamCapacity.ts` で、`workspaceAllocatedMinutes` との差は、ほかの Team の割り当てに viewer から見えないこの Team の割り当てを加えた合計として「ほかの Team・非公開」に出します。影響の行から仮の assignment の確定・取消と、休暇と重なる assignment の担当変更ができます。Team manager には確定済みの assignment も並び、仮に戻す・取消・担当変更ができます。休暇の申請・承認はなく、メンバーのカレンダーの休暇がキャパシティから引かれます（下の「Calendar time off」）。折りたたんだ編集欄では、稼働プロファイル、resource request、assignment の作成と what-if preview を実行できます。resource request の一覧では、status と request ID を確認し、request を編集・取消できます。担当変更は元の期間を保ったまま assignment を別のメンバーへ移します。

## Visibility

- Team viewer は自分とアクセス可能な project の member workload を見られます。
- project に紐づく request、assignment、time entry の集計は、viewer がアクセスできる project に限定します。project のない Team-wide レコードは Team の可視性に従います。
- member は自分の schedule を変更できます。Team manager と Workspace owner / admin は他の member も変更できます。
- 休暇の予定は本人だけが件名つきで読み、除外できます。ほかの人には workload の行の日付と分だけが見えます。
- snapshot の `viewer` は viewer の member ID と Team manager かどうかを示します。
- confidential assignment / request は Team manager と assignment の本人だけが内容を見られます。非許可 viewer には行を返さず、snapshot の `redactedAssignmentCount` / `redactedRequestCount` だけを返します。見える request には、見えない assignment も含めてまだ割り当てられていない分を、snapshot のバケットごとに `unassignedRequestCells` で返すので、役割ごとの不足を見えない分だけ多く見積もりません。バケットごとの分は、request の分を期間の暦日に均等に配った値から、有効な assignment の分をそれぞれの期間の暦日に均等に配った値を引いたものです（日ごとに累計を切り捨てて配るので合計は変わらず、同じ日数の週には同じ分が入ります）。割り当てが request より多いバケットは 0 とし、ほかのバケットからは引きません。メンバーの行には、見える仮の assignment ごとにセルへ配った分を `tentativeAssignmentCells` で返します。配り方は `allocatedMinutes` と同じ（実効カレンダーとカレンダーの休暇で稼働が残る日に均等）なので、画面は 1 件だけ確定したときに超過するかをサーバーと同じ数で判断できます。`timeOff` と同じ休暇は、実効カレンダー（Workspace カレンダーを継承するメンバーは Workspace の勤務曜日と休日）で勤務のない日をはさむ日をつないだ `absences`（日ごとの分つき）でも返します。snapshot はバケットに使った週の開始曜日を `weekStartDay` で返し、Team member 画面は列の開始曜日と違う snapshot を表示せずに読み込みエラーとし、再読み込みでカレンダー設定と snapshot を読み直します。
- guest は workload API の Team access を持たず、capacity planning の mutation は実行できません。

## Workspace-wide totals

A member can have a profile and assignments in several Teams. Every Team view cell also carries the member's Workspace-wide totals, and `GET /api/workload` lists them for every member the caller may see across Teams ([ADR 0068](adr/0068-workspace-workload-across-teams.md)).

- `workspaceCapacityMinutes`: on each local date, the smallest capacity any of the member's Team profiles gives (after the Workspace calendar for inheriting profiles), so time off or a day off saved in one Team lowers the capacity everywhere.
- `workspaceAllocatedMinutes`: the allocation of every non-canceled assignment of the member in every Team, spread the way its own Team spreads it (over the dates that Team's profile makes available). It includes confidential assignments and assignments in Teams the viewer cannot see, as totals only.
- `workspaceTentativeAllocatedMinutes`: the part of `workspaceAllocatedMinutes` reserved by tentative assignments, counted the same way. The Team member screen keeps this part tentative, so another Team's tentative work does not make a week look over on confirmed work.
- `workspaceStatus` uses the same rule as `status` on those totals, and the member's `workspaceOverloaded` is true when any cell is `over`. The Web colors a Team view cell as over and shows Workspace 全体では超過 when only the Workspace totals are over. The label does not name the cause: the Workspace totals also count confidential and other hidden allocation in the same Team.

`GET /api/workload?from&to&granularity` reads every Team record of the Workspace partition with a Query, sending the next Query from `LastEvaluatedKey` while one is returned (each Query returns at most 1 MB). It includes the Teams the caller may view (`teams.read` / Project viewer, as for the Team route; Workspace guests are denied) and, in each, the members that Team's workload visibility allows; Workspace owners / admins see every Team and member. Each cell returns the Workspace-wide capacity and total allocation, the allocation per viewable Team and per Project (`projects[].projectId` absent for Team-wide work), and `hiddenAllocatedMinutes`: allocation the caller may not see in detail, which is confidential assignments they are not allowed to see, Projects they cannot view, Teams they cannot view, and Teams whose member visibility leaves the member out. Archived Teams keep their record but count in no total, here or in the Team view's Workspace-wide fields. Actual time is not part of this view; each Team view still reports it. When a member's profiles use different time zones, each Team's dates are compared as local dates without conversion.

Changing an assignment still happens in its own Team. Assigning a member of another Team, and moving the storage from one record per Team to rows per member and period, are not implemented: one Team record stays within the 350 KB budget for the expected Workspace size (about 50 members), and the Workspace view reads all of them by paging through the partition.

## HTTP surface

- `GET /api/teams/:teamId/workload?from=YYYY-MM-DD&to=YYYY-MM-DD&granularity=day|week|month`
- `GET /api/workload?from=YYYY-MM-DD&to=YYYY-MM-DD&granularity=day|week|month`
- `PUT /api/teams/:teamId/workload/profiles/:memberId`
- `GET /api/me/calendar-time-off`（本人のカレンダーの接続状態と、休暇として読み取った予定。件名つき）
- `PATCH /api/me/calendar-time-off/entries/:entryId`（`excluded`、`expectedRevision`。誤って拾った予定を除外する、または戻す）
- `POST /api/me/calendar-time-off/refresh`（本人のカレンダーを今すぐ読み直して、`GET` と同じ形を返す。読み取りに成功してから 1 分以内は `429 CalendarTimeOffRefreshTooSoon`）
- `GET /api/me/availability-outlook?weekStart=YYYY-MM-DD`（週報の「来週の稼働の見通し」。省略時は来週）
- `POST /api/teams/:teamId/workload/requests`
- `PATCH /api/teams/:teamId/workload/requests/:requestId`
- `POST /api/teams/:teamId/workload/assignments`
- `PATCH /api/teams/:teamId/workload/assignments/:assignmentId`
- `POST /api/teams/:teamId/workload/what-if`

Capacity planning state は Workspace / Team ごとに DynamoDB の一つの record として保存し、Team revision を CAS 条件にします。profile と assignment 自体にも revision を持たせ、同時編集で一部だけが反映される状態を防ぎます。record は DynamoDB item の 400 KB 制限を超えないよう保存前に byte budget を検証し、超過時は `413 CapacityPlanningLimitExceeded` を返します。保存のたびに、終了日から 30 日を過ぎた `canceled` の row と、状態にかかわらず終了日から 400 日を過ぎた row を消します（残る assignment が参照する request は残します）。終了日が 400 日より前になる row の作成・日付変更は `400 WorkloadDateOutOfRetention` で断ります。

## Calendar time off

休暇はメンバー単位に、capacity planning table の Workspace partition の `TIME_OFF#MEMBER#<memberId>` に 1 件の record で持ちます（[ADR 0135](adr/0135-calendar-time-off-replaces-approval.md)）。record はカレンダーごとに読み取った予定（終日はローカル日付の範囲、時刻つきは開始・終了の instant、件名、休暇と判断した理由）、本人が除外した予定の id、カレンダーごとの接続状態と最後に読み取った時刻を持ち、revision で CAS します。

- 休暇とみなすのは、カレンダーで「不在」（Outlook の `showAs = oof`、Google の `eventType = outOfOffice`）の予定と、件名に「休暇」「休み」「有休」を含む予定です。
- カレンダーを読み直すとそのカレンダーの予定を丸ごと置き換え、消えた予定の除外も消します。読み取りに失敗したときは前の予定を残して状態だけ変えます。secret が一時的に読めないときは、そのカレンダーの予定も状態も変えません。2 つのカレンダーで合わせて 300 件を超える読み取りは失敗として扱い、保存済みの予定を残します。形の壊れた record は `500 CalendarTimeOffCorrupt` で断ります。
- 時刻つきの予定が重なるときは、重なった時間を 1 回だけ引きます。
- 休暇の予定はメンバー単位で、どの Team の計算にも同じ予定を使います。引く分は各 Team の profile の勤務時間と、1 日の勤務時間を超えない上限に従うので、Team によって違うことがあります。Workspace の合計は日ごとに各 profile の空き時間の最小値を使います。
- 時刻つきの予定はメンバーの時間帯の 1 日（0 時から翌 0 時）と重なる分を引きます。夏時間で 0 時がない日は、その日の最初の時刻から数えます。
- Outlook は組織で 1 回接続します。運用担当が Microsoft Entra に app を登録し（application 権限 `Calendars.ReadBasic.All` と `User.Read.All`、管理者の同意。`GET /users` の application 権限は `User.Read.All` が最小で、テナントの全利用者のプロフィールを読めるので、運用担当はその範囲を確かめてから同意します）、Secrets Manager の `mukuroji/outlook-calendar` に `tenantId`・`clientId`・`clientSecret`・`workspaceId` を保存します。client credentials で token を取り、メンバーの Workspace のメールアドレスで、まず `GET /users?$filter=mail eq '<address>'`（`$select=id`）を引き、ちょうど 1 人に決まったときだけ `GET /users/{id}/calendarView` を読みます（`Prefer: outlook.timezone="UTC"`）。UPN はそのアドレスの受信箱の持ち主である証拠にならないので、UPN では探しません。0 人（UPN だけが同じ利用者がいる、またはアドレスが別名）・2 人以上なら読まずに `failed`、一覧を断られたら `needs-reauth` です。secret がない間は何も読みません。
- 読む範囲は今日（UTC）の 35 日前から 119 日後までです。scheduled-jobs Lambda の `calendar-time-off-refresh` が 3 時間ごとに、secret の Workspace の有効なメンバーを、最後に読んだ時刻（カレンダーが2つあれば新しいほう。Workspace が OAuth client を外して今は読めないカレンダーの古い時刻で先頭に居座らないためです）が古い順に読みます（まだ読んだことのないメンバーや、接続を全部外してカレンダーが残っていないメンバーと交互に読むので、カレンダーのないメンバーが多くても接続済みのメンバーが後回しになり続けません。まだ読んだことのないメンバーは ID 順に、前の実行が最後に読んだそのメンバーの次から並べます（Workspace ごとに `TIME_OFF#UNREAD_CURSOR` の 1 行を実行ごとに書きます。読めなかったときは警告ログを出して先頭から読み、読み取りと位置をすべて保存してから、その Workspace の実行を失敗にします。書けなかったときも、読み取りをすべて保存してから失敗にします）。そのため、接続したのに最初の読み取りが保存されなかったメンバーも、期限で残り続けずに順番が来ます）。1 回の実行は 12 分を目安に打ち切り（secret を読んだあとから数え、Workspace の確認とメンバー一覧の取得も含みます。次のメンバーに進む前に確かめます。読み取り中のメンバーは Microsoft・Google への呼び出しも同じ期限で打ち切るので、Microsoft・Google への呼び出しが期限に当たったメンバーは `failed` になり前の予定が残ります。secret の読み直しが期限に当たったときは何も記録せず、前の状態を残します。読み終えたあとの保存は期限で止めないので、実行全体は少し長くなることがあります）、残った時間を残りの Workspace で等分します（早く終わった Workspace の残りは次の Workspace に回ります。閉鎖中・閉鎖済みの Workspace も等分の数に入るので、後ろにある Workspace が閉鎖されていると、その分の時間は使われず、前の Workspace は残り時間の一部で打ち切られます）。残ったメンバーは最後に読んだ時刻が古いので次の実行の前のほうで読みます。Workspace が閉鎖中・閉鎖済みなら読みません（メンバーごとに確かめます）。実行中に無効化・期限切れになったメンバーは、カレンダーごとの読み取りの前と保存の前に確かめ直し、読まず・保存しません。確かめ直しと保存は 1 つの書き込みではないので、保存前の確認のあとで無効化されたメンバーの予定は保存されることがあります（次の実行からは読みません）。本人は `POST /api/me/calendar-time-off/refresh` で今すぐ読めます。
- Microsoft が app を断ったとき（token の 400・401、Graph の 401・403）は `needs-reauth`、それ以外の失敗は `failed` にします。予定の id は provider の id を calendar ごとに SHA-256 で 32 文字にしたものです。
- Outlook の終日の予定は UTC で返るので、予定の `originalStartTimeZone`（IANA 名、または UTC+12 を超える Windows の時間帯名）でその時間帯の日付に戻します。時間帯がわからないときは境界を最も近い UTC の 0 時に丸めます（UTC-11:59〜UTC+12:00 の時間帯で正しく、UTC+13・+14 では 1 日早くなります）。
- 読み取りは 1 人 20 ページまでです（1 ページ最大 100 件なので 2,000 件が目安ですが、Graph が 100 件未満でページを分けると、それより少なくても届きます）。20 ページを読んでも次のページが残る場合は `failed` にして前の予定を残します。今すぐ読み直す API は API Lambda の 20 秒の上限に収めるため、Secrets Manager と Microsoft への呼び出しを合わせて 12 秒で打ち切ります。Microsoft への呼び出しが期限を超えたら `failed` にし、Secrets Manager の読み取りが期限を超えたら（secret が読めないときと同じく）何も記録せず前の状態を残します。
- 読み取りはカレンダーごとに始めた時刻を保存し、それより前に始まった読み取り（定期と今すぐが重なったときの遅い方）は保存しません。
- 定期の読み取りの件数は人数ではなくカレンダーの数です（同じメンバーの Outlook が読めて Google が失敗すれば、読めた 1・失敗 1）。1 つも読めず、1 つ以上の読み取りに失敗したとき（secret の期限切れ、同意の取り消しなど）は job を失敗にして `ScheduledJobsDlq` の alarm に載せます。時間切れで次の実行に回したメンバーが残っていても同じです。1 つでも読めたとき（同じメンバーのもう片方のカレンダーだけが読めたときも）の失敗や次の実行への持ち越しはログに件数を出し、失敗は本人の接続状態に残します。実行の途中で secret が読めなくなったとき（キャッシュの 5 分が切れたあとの Secrets Manager の失敗）は、その後のメンバーを何も記録せずに飛ばし、読めた件数にも失敗の件数にも数えません。そのため件数だけでは影響の範囲がわからず、1 つでも読めていれば job も失敗にならないので、警告ログ `The Outlook calendar secret cannot be read now.`（Google は `The Google Calendar secret cannot be read now.`）で確かめます。次の実行は始めに secret を読むので、読めないままならその実行が失敗して `ScheduledJobsDlq` の alarm に載ります。Outlook と Google の secret は別々に読み、片方が読めなくてももう片方のメンバーは読んでから、job を失敗にします。Workspace の準備（閉鎖の確認とメンバー一覧の取得）や読み取りが途中で失敗したとき（まだ読んだことのないメンバーの位置を読み書きできなかったときなど）も、ほかの Workspace を読んでから job を失敗にします。
- Google カレンダーはメンバーが各自 OAuth で接続します（authorization code と PKCE、scope は `calendar.events.readonly`）。運用担当が Google Cloud に OAuth client を作り、Secrets Manager の `mukuroji/google-calendar` に `clientId`・`clientSecret`・`redirectUri`・`workspaceId` を保存します。`redirectUri` は `https://<domain>/api/public/calendar-time-off/google/callback` です。secret の Workspace のメンバーだけが接続でき、`GET /api/me/calendar-time-off` の Google の接続に `connectable: true` が付きます。
- 接続は `POST /api/me/calendar-time-off/google/authorization` で始めます。state（32 byte）の SHA-256 と、暗号化した PKCE verifier と、10 分後の期限を本人の `GOOGLE_CALENDAR#MEMBER#<memberId>` の record に保存し、Google の同意画面の URL を返します。新しく始めると前の開始は使えなくなります。
- Google は `GET /api/public/calendar-time-off/google/callback` に戻ります。ここはサインインがないので接続を完了せず、state と code を URL の fragment に載せて Web の `/settings/calendar-time-off/google-callback` へ 303 で渡します。Google に登録した redirect URI が Web と別の origin の API を指す場合（local で API を直接使う場合など）は、connector の OAuth と同じ `CONNECTOR_OAUTH_WEB_ORIGIN` に Web の origin を設定すると、その origin へ渡します。サインインした本人が `POST /api/me/calendar-time-off/google/connection`（`{ state, code }`、取り消したときは code なし）で完了します。state は本人の record と照合し、Google を呼ぶ前に開始を消すので 1 回しか使えません。code を refresh token に換え、主カレンダーの名前を読み（`calendar.events.readonly` で読める `GET /calendars/primary/events` の `summary`。本人が変えられる題名で、メールアドレスとは限りません）、refresh token を暗号化して同じ record に保存し、続けて Google カレンダーだけを読み取ります。この読み取りが保存されなくても（保存に失敗したときも、secret が一時的に読めずに飛ばしたときも）接続は完了として 200 で答え、Google の接続を読み取りの失敗（`failed`）として返します（次の読み取りでやり直します）。保存に失敗したときは correlation ID を付けて警告ログを出します。`GET /api/me/calendar-time-off`、予定の除外（`PATCH`）、来週の稼働の見通しも、Google の読み取りがまだ保存されていなければ record の今のアカウントを見て、接続していれば `failed` と名前を返します（そのあいだに外せば `not-connected` です。何も保存しないので、同時に外した操作は取り消しません）。record を読めないときは保存済みの状態を返し、接続の完了の応答だけは完了したアカウントの名前で `failed` を返します。保存は開始を消したときの revision を条件にするので、Google の応答を待つ間に接続を外したり、別の接続を始めたりした場合は保存せず、`409 GoogleCalendarConnectionSuperseded` を返します。Google の取り消しは token ではなく許可全体に効くので、受け取った token を取り消すのは、最後の書き込みが接続を外したもので、そのあと何も接続・開始していないときです（外す書き込みは record に `disconnected` の印を残し、開始・完了・接続の書き込みはそれを消すので、別のタブの接続が Google と code を換えている途中でも見分けられます。外す前に開始を消した試行は、どれも保存できません）。code を換えたあと、名前の読み取り・暗号化・メンバーの確認が失敗したときは、元のエラーを返す前に、record がこの試行が開始を消したときのままで、アカウントを接続していないときだけ取り消します（保存できなかった場合と同じ条件です。同じ Google アカウントを別のメンバーが接続していれば、その接続も切れます）。Google の応答で接続の期限を使い切っていても、取り消しには record を読み直したあとから 3 秒を残します（読み直しが遅くても取り消しの時間は減りません）。保存が競合したあとの record の読み直しに失敗したときは、取り消さずに `409 GoogleCalendarConnectionSuperseded` を返します。接続したアカウントには、保存したときの record の revision を世代（`generation`）として持たせます。revision は増えるだけなので、あとから接続したアカウントほど世代が新しくなります。読み取りの結果は使ったアカウントの世代を持ち、休暇の record も接続状態に世代を残します。新しいアカウントの保存と同じ transaction で、それより前の世代を忘れ（`forgottenGeneration`）、前のアカウントから読んだ予定を消します（休暇の record は同じ capacity planning table にあり、revision を条件にします。そのあいだに読み取りが保存されて record が変わっていれば、作り直して 3 回まで試します）。接続し直す場合だけでなく、接続を外したときの書き込みが失敗していた場合もここで閉じます。前の世代の読み取りは、このあといつ終わっても保存しません。新しいアカウントの読み取りは世代が新しいので消しません。保存が競合して接続しなかったとき（別のタブで接続を始めたときなど）や、休暇の record が読めなかったときは、今のアカウントも予定もそのまま残ります。保存が失敗したときは record を読み直し、この試行のあとに変わっておらず、アカウントを1つも接続していないときだけ token を取り消します（Google の許可は同じアカウントなら共有で、保存している名前は変えられるカレンダーの題名なのでアカウントを見分けられません。保存できたか分からない失敗でも、読み直して保存されていれば取り消しません。保存の直前に無効と分かったときも同じです）。読み取りの例外などでアカウントが分からない失敗の結果は、保存済みの世代と予定をそのまま残します。token を復号できないときは、そのアカウントの世代を付けた `failed` にするので、読み取り中に外したアカウントの失敗は保存しません。読み取りは Google の応答のあとに接続を読み直し、読み始めたときと世代が変わっていれば、外したか別のアカウントに替えたので何も保存しません。読み直せなかったときは、そのアカウントの世代を付けた `failed` にします（外したアカウントなら保存のときに断られます）。接続がないと分かった読み取りは、そのときの record の revision までの世代だけを忘れるので、そのあとに接続したアカウントの読み取りは先に保存されていても消しません。完了は Google を呼ぶ前と、Google が答えたあとにメンバーが有効か確かめます。あとの確認では Workspace のメンバーの行の状態と version を条件にし（`createActiveMemberConditionCheck`）、アカウントの保存と同じ transaction で確かめるので、そのあいだに無効になったメンバーのアカウントは保存されません。アクセスの有効期限は時間がたつだけで行が変わらないので条件では見えません。そこで、確認から 1 分以内に期限が来るメンバーも無効として扱います（条件は version を固定するので、そのあいだに期限を変えれば保存は失敗します）。無効なら `403 GoogleCalendarConnectionForbidden` を返し、受け取った token を取り消します（record がこの試行のあとに変わっておらず、アカウントを接続していないときだけ）。Google への呼び出しは換えるのと読むのにそれぞれ 7 秒までです。
- refresh token は KMS の envelope 暗号化（Developer Platform の key、encryption context は `mukuroji:service = capacity-planning`、`mukuroji:purpose = calendar-credential`、Workspace）で保存し、AES-GCM の追加データで Workspace と member に結びつけます。KMS は encryption context を CloudTrail に平文で残し、member の ID はメールアドレスなので、context には入れません。scheduled-jobs Lambda は復号だけができます。KMS の key ID がないときに使う公開の固定鍵は、`DYNAMODB_ENDPOINT` が local emulator（`http://localhost` など）のときだけ使います。それ以外で key ID がなければ（production 以外でも AWS のテーブルを使っていれば）Google カレンダーは接続できません。
- 読み取りは refresh token から access token を取り、`GET /calendars/primary/events` を `singleEvents=true`、`eventTypes=default` と `outOfOffice` で 1 人 20 ページ（5,000 件）まで読みます。token の `invalid_grant` と OAuth client の 401、Calendar の 401 と rate limit 以外の 403 は `needs-reauth`、それ以外は `failed` です。secret が消えたり別の Workspace を指したりしたときも `needs-reauth` にします。定期の読み取りは Outlook と Google の secret の Workspace を両方読みます（同じなら 1 回）。
- `DELETE /api/me/calendar-time-off/google/connection` は record を空にして revision を進め（消さないので revision が 0 に戻らず、完了途中の接続が上書きできません）、Google から読んだ予定と接続状態を消し、外した token を Google で取り消します（3 秒まで、失敗しても空のままです）。取り消す直前に record を読み直し、外したあとに別のタブで接続を始めていれば（`disconnected` の印が消えていれば）取り消しません。同じ許可を使う新しい接続まで切れてしまうためです。続けて外した場合は印が残るので取り消します。読み直せなければ取り消さず、外したことは成功として答えます。Google の許可は Google アカウントと OAuth client ごとなので、同じ Google アカウントを別のメンバーも接続していると、一人が外したときにほかのメンバーの接続も切れ、次の読み取りで `needs-reauth` になります（保存している名前は変えられる題名なので、同じアカウントかを見分けられません）。休暇の record には、空にした書き込みの revision までの世代を忘れたこととして残し（`forgottenGeneration`）、その世代の読み取りの結果は、いつ終わっても保存しません。外したときに実行中だった読み取りが予定を戻さないためです。この書き込みが失敗しても、外した token は取り消してからエラーを返します（token はもう record にないので、やり直しでは取り消せないためです）。空にしたあとに別のタブで別のアカウントの接続を完了していれば、そのアカウントの世代は空にした revision より新しいので、その読み取り結果は消しません。
- 来週の稼働の見通しは、日ごとに Team の profile の最小の勤務時間から休暇を引きます。profile がないメンバーは Workspace の稼働曜日ごとに 1 日 8 時間を使います。

## Audit and notifications

profile 以外の変更（request、assignment）は Team の record と同じ TransactWrite で shared audit event を書きます。entity type は `team-workload`（entity ID は Team ID）、event type は `workload.request.{created,updated,canceled}`、`workload.assignment.{created,updated,reassigned,confirmed,unconfirmed,canceled}` です。confidential な request の title は差分で伏せます。assignment を変えると変更前後の member に、audit projection が通知を作ります（操作した本人には送りません）。
