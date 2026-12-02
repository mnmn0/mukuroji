# Focus queue

Focus は「今も解消していない注意事項」を利用者ごとに並べる read model です。通知 Inbox のような出来事の履歴ではなく、現在参照できる canonical Work Item、Planning dependency、Approval、mention notification、watch 状態を request ごとに再評価します。

## Signal と解消条件

1つの利用者・Work Item を1つの Focus item とし、同じ原因から届いた event は cause ID で重複排除します。v1 は次の signal を扱います。

| Signal | Canonical source | 解消条件 |
| --- | --- | --- |
| `blocker` | canonical `blockedBy` relation / Planning の incoming Work Item dependency | relation/dependency の削除、または predecessor の完了・キャンセル |
| `urgent` | Work Item の `high` priority | priority の変更、または Work Item の完了 |
| `overdue` / `due-soon` | canonical schedule / due date | 期限変更、または Work Item の完了 |
| `approval` | Work Item approval summary | pending approval の判断・取消 |
| `review-request` | reviewer projection | 現在 reviewer の判断完了・取消 |
| `mention` | permission-filtered notification event | source の削除、または対象 Work Item の完了 |
| `sla` | effective policy の起点（既定は開始予定日）と SLA 時間 | Work Item の完了。起点の変更（開始予定日を先へ動かす）、対象 Type から外す、Team が SLA を無効にする、のいずれでも消える |
| `cycle` | Planning Work Item link と cycle forecast | cycle 変更、または Work Item の完了 |
| `slipped` | Work Item の Project の最新 schedule baseline（#336） | 予定終了日が閾値未満の遅れに戻る、baseline を保存し直して差が閾値未満になる、Project から外れる、または Work Item の完了・キャンセル |

各 signal は source ID/event ID、原因が実際に生じた日時、再評価時刻、存在する場合は source revision、解消条件、source を開ける現在権限を返します。priority、期限、approval は aggregate 全体の汎用更新時刻ではなく、それぞれの causal timestamp を使います。移行前の Work Item に field-specific timestamp がない場合だけ、無関係な後続編集で原因を新しく見せないよう `createdAt` へ保守的に fallback します。relation/dependency、review request、mention、cycle は source 自身の作成時刻・event ID・revision を保持します。画面はこの情報から「なぜ入ったか」と「何をすれば消えるか」を表示し、独自の順位計算は行いません。

### `sla` の起点と対象

WBS の Work Item は着手の数週間前に作られるため、`sla` は作成時刻ではなく policy の `slaAnchor` を起点に `slaHours` を数えます（#403）。

| `slaAnchor` | 起点 | 起点がない Work Item |
| --- | --- | --- |
| `planned-start`（既定） | schedule の開始予定日（date-range / milestone の `startDate`）の0時、schedule の timezone | 開始予定日がなければ `started` と同じ |
| `started` | `actualStartDate`（最初に `started` へ入った日）の0時 | 着手前は `sla` を出さない |
| `created` | `createdAt`（#403 より前の挙動） | なし |

- 開始予定日が先の Work Item や、開始予定日のない未着手の Work Item には、既定では `sla` が付きません。
- `slaWorkItemTypeIds` に Type ID を並べると、その Type だけに `sla` を出します。空の配列はすべての Type です。Type を持たない古い Work Item は `default` として扱います。
- `slaEnabled: false` で `sla` を出しません。Team policy に設定すると Team 単位で無効にでき、個人 policy でさらに上書きできます。
- これらは他の設定と同じく product default → Team → 個人の順に疎な override で合成し、effective policy の `settings` と fingerprint に含めます。

### `slipped` と schedule baseline

`slipped` は、利用者が責任者または Contributor の未完了 Work Item が、今の Project の最新 baseline より `slippedThresholdDays`（既定 3、1〜365）日以上遅れて終わる予定のときに出ます（#336）。

- 遅れは `deriveWorkItemBaselineEndDelayDays` で数えます。週次まとめ（#631）・Gantt・WBS 表・Team の表の「ベースライン比の遅れ」と同じで、未完了の Work Item は今の予定終了日と baseline の終了日を暦日で比べます。
- baseline の entry は、Work Item が今その Project に割り当てられている場合だけ使います。baseline 後に作った Work Item、baseline に終了日がない Work Item には出しません。
- 原因の発生時刻は、予定終了日の変更時刻（`dueDateUpdatedAt`、なければ `createdAt`）と baseline の保存時刻の遅い方です。source ID は Project、baseline の revision、今の予定終了日を含むので、baseline を保存し直すか日程が動くと別の原因になり、古い snooze に隠れません。
- 重みは `weights.slipped`（既定 60）で、閾値と同じく product default → Team → 個人の順に合成します。既定の重みだけでは Now の閾値（75）に届かず Next に入ります。
- baseline は、責任者または Contributor の未完了 Work Item がある Project（Team ごと）だけを読みます（最大 100 Project、超えると `413 FocusScheduleBaselineLimitExceeded`）。Work Item は ACL で絞った後のものだけを使い、それ以外の entry は捨てます。baseline の読み取りが throttle されると `503 FocusScheduleBaselineUnavailable` で fail closed します。
- 通知と Automation trigger はまだありません。

### 進捗報告の提出期限

response の `updateDeadlines` は、Project / Initiative の health update で現在の利用者が update owner（cadence の `updateOwnerMemberKey`）になっていて、提出期限が近い、または過ぎている対象の一覧です。Work Item に結び付かないため、Focus item や section には入れず、queue とは別に返します。

- `overdue`: 現在時刻が cadence の `nextDueAt` 以降
- `due-soon`: `nextDueAt` から cadence の `reminderHoursBefore` 時間前以降
- archive 済みの対象と cadence 未設定の対象は出しません。並びは `overdue` が先、次に期限順です。
- 対象を現在読めない場合は出しません。Enterprise の利用者は `planning.read` の scope、それ以外は Planning API と同じく Project ACL（Initiative は entity の Team / Project scope）で判定し、Work Item の有無には依存しません。
- 解消条件は update の提出です。提出すると cadence が次の期限へ進むため、一覧から消えます。リンクは Inbox の reminder と同じ `/planning/portfolio?...` です。

response の `metrics.blocked` は個人 queue への採否とは分け、現在の利用者が参照できる全 active Work Item の実 relation/dependency から算出します。priority を blocker の代用にはしません。

## 責任者と参加

各 Focus item は、利用者がその Work Item にどう関わっているかを `involvement` で返します（#239）。

| `involvement` | 条件 | 投影する signal |
| --- | --- | --- |
| `owner` | 利用者が `assigneeUserId`（単一の責任者） | Work Item 自身の `urgent`・期限・`blocker`・`sla`（policy の起点と対象 Type による）・`cycle`、approval の集約、review request、mention |
| `contributor` | 責任者ではなく、`contributorAssignments` に member として入っている | `urgent`・期限・`blocker`・`cycle`、review request、mention。`sla` と approval の集約は責任者の応答義務なので出さない |
| `related` | 責任者でも Contributor でもない | review request と mention だけ |

- 責任者が Contributor の一覧にも入っている場合は `owner` とします。
- 自分の分担が `done` の Contributor は、進行中の Work Item では関わりがないものとして扱います（review request や mention があれば `related`）。完了・キャンセル済みの Work Item では分担の状態を問わず `contributor` とし、Done に短期表示します。
- ロールだけで member が未定の分担は、どの利用者の Focus にも入りません。
- 「自分に割り当て」（`capabilities.assign`）は責任者を置き換える操作なので、`related` の item にだけ付けます。Contributor の行から責任者が替わることはありません。
- `involvement` を持たない応答（この field より前の server）は、client が「不明」として扱い、`related` とはみなしません。Web は `owner` と `contributor` の行にだけ「責任者」「参加」の badge を出し、担当者の表示はこれまでどおり責任者を示します。

## 順位と section

順位は effective policy の weight による contribution の合計です。tie は score 降順、最短期限、古い発生時刻、Team ID / Work Item ID の順で決定し、同じ snapshot では常に同じ順になります。policy は product default、Team override、personal override の順で疎な override を合成し、response に base / Team / resolved settings、weight、contribution、fingerprint、provenance を含めます。個人 policy は本人、Team policy は現在その Team を管理できる利用者だけが version 付きで更新します。

- `Now`: 閾値以上で、現在実行できる作業
- `Next`: Now の閾値未満の作業。`owner` と `contributor` の未完了の Work Item は signal がなくても残り（Home が自分のタスクを Focus だけで出すため、#851）、スヌーズ中でなければ、操作できればここに、できなければ `Waiting` に入る。signal がない項目は閾値が 0 でも `Now` には入らない。`related` は review request か mention があるときだけ入る
- `Waiting`: blocker や外部の判断待ちだけで、現在の利用者が進められない作業
- `Snoozed`: 現在の cause fingerprint に対する snooze 期限内の作業
- `Done`: 完了・キャンセル状態で、canonical最終更新から30日以内の短期表示

snooze は Work Item ID だけでなく cause fingerprint に束縛します。期限・dependency・review request などの原因が変わって再発した signal は、古い snooze に隠れません。

Focus item の `version` は Work Item snapshot、signal、rank、effective policy、capability、snooze、watch の状態から安定した canonical hash を作り、評価時計だけの変化では更新しません。snooze row の CAS には独立した `snoozeRevision` を使うため、古い client が新しい原因を隠したり、解除済み snooze を上書きしたりできません。

## API と永続化

```text
GET /api/focus
PUT /api/focus/policies
PUT /api/focus/items/{teamId}/{workItemId}/snooze
PUT /api/focus/items/{teamId}/{workItemId}/watch
```

complete、assign、status、schedule は canonical Work Item API、watch は Collaboration API と同じ正本を利用します。Focus 固有の Team/user policy と snooze だけを `FocusTable` に保存します。table は delimiter-safe な Workspace scope を含む `scopeKey` / `recordKey`、PITR、retain、期限行の TTL を使用し、通知 timeline や canonical Work Item row には混在させません。snooze は現在時刻から365日以内だけを受け付け、解除後も CAS history を90日保持します。

3つの `PUT` は `Idempotency-Key` を必須とし、同じ利用者・method・path・body の再送では compact な成功 outcome と現在の認可済み state を照合して応答を再構成します。同じ key を異なる payload に使った場合や、初回成功後に権限・policy・Work Item・signal・snooze・watch state が変わった場合は `409` または `403` で fail closed し、古い response body は保存・再公開しません。

## Bounded read

Focus は部分的な queue を正常応答として隠しません。Team partition は全件読まず、queue と blocked 件数（`metrics.blocked`）に使える Work Item だけを canonical row から強整合の BatchGet（100件ずつ）で読みます（[ADR 0038](adr/0038-focus-member-work-item-index.md)）。読む対象は、自分が責任者か Contributor の Work Item（Work Items table のメンバーごとの index row、`<workspaceId>#member-work-items#<memberKey>` partition、最大5,000件）、mention 通知と reviewer の承認が指す Work Item、閲覧できる Team の relation graph にある `blockedBy` の両端、Planning の Work Item 依存の両端です。読んだ row は全件読み取りと同じ Team・Project の閲覧判定で絞り、archive 済みを除いてから queue と blocked 件数を計算するので、結果は全件読み取りと変わりません。index row は候補でしかなく、責任者・Contributor の判定は canonical row で行います。読む Work Item が10,000件を超える場合と、閲覧できる Team が100を超える場合は Work Item aggregate と同じ `413` で fail closed します。個人 policy の更新は、Team ごとの policy fence と policy 本体を1つの DynamoDB transaction（最大100 action）に載せるため、従来どおり20 Team を上限とします。承認 summary（Files の approval aggregate）は queue が使う「自分が責任者の未完了 Work Item」の分だけ BatchGet します。その他の source ごとの上限は次のとおりです。

- reviewer approval: 100件 × 4 page、全体400件
- mention notification: state filterごとに50件 × 4 page、過去90日、全体200件、Work Itemごと10件
- recipient snooze/tombstone: 250件 × 4 page、全体1,000件

上限到達時に continuation が残る場合、または cursor が進まない場合は `503` とし、欠けた source で順位や件数を確定しません。watch state は queue の順に先頭400件まで、16件ずつの bounded batch で読みます。それより後の項目は watch していないと表示し、`version` には watch state を含めません。watch の変更はこうした項目でも正本の watch state で判定するので、GET が返した `version` のまま登録も解除もできます。

## 権限と Inbox の分離

Focus は、既存の Work Item aggregate readに加え、Planning と approval は各 source の `planning.read` / `files.read`、mention は notification visibility filterを通過した情報だけから組み立てます。source 権限がなければその signal 自体を省き、識別子や期限も返しません。GET と mutation のたびに現在権限と Work Item revision を再評価するため、Project 移動、membership 無効化、permission loss 後の item や signal は返しません。watch は Focus read 権限だけでは実行できず、Workspaceが書き込み可能で、対象 Work Item の現在の `work-items.write` も必要です。

Inbox は immutable event の履歴として read/archive/snooze を保持します。Inbox の状態変更は Focus signal を解消しません。同じ notification event は `eventId` で Focus signal と関連付けます。mention の signal の `source.deepLink` は通知に保存された link を使わず、Work Item の path に通知の `commentId`（と `rootCommentId`）を付けて組み立て直し、対象のコメントを開きます（#851）。
