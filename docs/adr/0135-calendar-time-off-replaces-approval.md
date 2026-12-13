# 0135. 休暇は申請・承認をやめ、メンバーのカレンダーから読み取ってメンバー単位に持つ

- 状態: 提案
- 日付: 2026-12-03
- 関連: Issue #875（#851 の画面変更）、ADR 0075（休暇の承認。休暇の部分をこの ADR で置き換える）、ADR 0089（Google Calendar / Outlook の期限同期）

## 背景

休暇は要員計画の画面で本人が申請し、Team の管理者が承認していた（ADR 0075）。休暇は Team ごとの稼働プロフィール
（`CAPACITY#TEAM#<teamId>` の record）の中に持っていたので、複数の Team に属するメンバーは Team ごとに申請が要り、
Workspace の合計は Team ごとの最小値でそろえていた。

#851 の画面の見直しで、休暇はメンバーが普段使っている Outlook（Microsoft 365）と Google カレンダーから読み取り、
mukuroji での申請と承認はやめると決めた（`docs/design/ui-redesign-851.md` の「来週の稼働の見通し」と「設定: カレンダー連携」）。
変更はカレンダー側だけで行い、誤って拾った予定はメンバーが除外する。承認の代わりに、稼働が 100% を超えたときだけ
Team の管理者の「対応待ち」に出す。まだ一度もデプロイしていないので、既存のデータと API の互換性は考えない。

## 決定

### 休暇の持ち方

- 休暇はメンバー単位（Workspace の member ごと）に 1 件の record で持つ。置き場所は capacity planning table の
  Workspace partition で、key は `TIME_OFF#MEMBER#<memberId>`。Team の record とは分け、revision で CAS する。
- record はカレンダーから読み取った予定（`entries`）、本人が除外した予定の id（`excludedIds`）、カレンダーごとの
  接続状態と最後に読み取った時刻（`connections`）を持つ。予定は終日（ローカル日付の範囲）か時刻つき（開始・終了の instant）の
  どちらかで、件名も持つ。件名を返すのは本人の API だけにする。
- カレンダーを読み直すと、そのカレンダーの予定を丸ごと置き換える。読み取りに失敗したときは前の予定を残し、状態だけ更新する。
  除外は予定の id で持ち、予定が消えたら除外も消す。保存できる予定は 2 つのカレンダーで合わせて 300 件までで、超える読み取りは
  失敗として扱い、保存済みの予定を残す。壊れた record は読み飛ばさずに断る。
- Team の稼働プロフィールから `timeOff` をなくし、休暇の申請・承認 API
  （`PUT` / `PATCH /api/teams/:teamId/workload/profiles/:memberId/time-off/:timeOffId`）、`workload.time-off.*` の監査イベント、
  通知理由 `time-off-review`、cell の `pendingTimeOffMinutes` を消す。

### 稼働への反映

- 除外していない予定だけを数える。終日の予定はその日の勤務時間をすべて引く。時刻つきの予定は、メンバーの時間帯での
  その日（ローカルの 0 時から翌 0 時。夏時間で 0 時がない日はその日の最初の時刻から）と重なる分を引く。半日休や繰り返しの予定（カレンダー側で展開した 1 回ずつ）はこれで数える。
  重なる予定（同じ休暇が両方のカレンダーにあるなど）は重なった時間を 1 回だけ数え、1 日に引く分は勤務時間を超えない。
- 休暇の予定はメンバー単位で、どの Team の計算にも同じ予定を使う。引く分は Team ごとの profile の勤務時間に従うので、
  勤務時間が違う Team では引く分も違う（終日の予定なら、480 分の profile は 480 分、240 分の profile は 240 分）。
  Workspace の合計は、日ごとに各 profile の空き時間の最小値を使う。
- workload の行（`WorkloadMemberSummary.timeOff`）は、休暇のある日の日付と引いた分（`{ date, minutes }`）だけを返す。
  件名・理由・承認状態は返さないので、誰が見ても同じ内容になる。
- 本人用に `GET /api/me/calendar-time-off`（接続状態と予定）と
  `PATCH /api/me/calendar-time-off/entries/:entryId`（除外・戻す、revision つき）を置く。
- 週報の自動入力項目「来週の稼働の見通し」用に `GET /api/me/availability-outlook?weekStart=` を置く。省略時は
  Workspace の時間帯で今日から 7 日後を含む週（Workspace の週の始まり）を返す。日ごとの勤務時間は Team の稼働プロフィールの
  最小値で、プロフィールがないメンバーは Workspace の稼働曜日ごとに 1 日 8 時間を使う。

### カレンダーの読み取り（後続の PR）

- Outlook は組織で 1 回接続する。Microsoft Graph の application 権限（`Calendars.ReadBasic.All` 相当、管理者の同意）と
  client credentials で token を取り、メンバーのメールアドレスで `/users/{address}/calendarView` を読む。メンバーごとの接続は要らない。
- Google カレンダーは各自が OAuth で接続する（`calendar.events.readonly`、authorization code と PKCE）。OAuth client は Outlook と同じく
  組織で 1 つ用意し、Secrets Manager の `mukuroji/google-calendar` に Workspace ID と一緒に置く。定期の読み取りは Outlook と Google の
  secret が指す Workspace を読む。
- 接続は Workspace の connector（Workspace 管理者が入れる installation）を使わず、メンバーごとの record
  `GOOGLE_CALENDAR#MEMBER#<memberId>` を capacity planning table に置く。開始した接続（state の SHA-256、暗号化した PKCE verifier、
  10 分の期限）と、接続したアカウント（暗号化した refresh token、主カレンダーの名前）を持つ。名前は events API の `summary` で、本人が変えられる題名なので、メールアドレスとは限らず、アカウントの識別には使わない。state を本人の record と照合するので、
  サインインした本人だけが 1 回だけ完了できる。Google からの戻り先は connector と同じく API の公開 callback で受け、完了はしないで
  fragment で Web に渡す（ADR 0014 と同じ理由）。
- refresh token は Developer Platform の KMS key で envelope 暗号化し、encryption context を `capacity-planning` / `calendar-credential`
  にして IAM で用途を分ける。scheduled-jobs Lambda には復号だけを許す。接続を外すと record を空にしてから、外した token を Google で取り消す（取り消しに失敗しても空のまま。Google の取り消しは許可全体に効くので、外したあとに別の接続が始まっていれば取り消さない。同じ Google アカウントを別のメンバーも接続していれば、その接続も切れる）。record は消さずに revision を進めるので、
  Google の応答を待っている完了は保存できず、ほかに同じ許可を使う接続がなければ受け取った token を取り消す。接続したアカウントには保存した
  revision を世代として持たせ、読み取りの結果にも使った世代を付ける。接続を外したときと別のアカウントに替えたときは、休暇の record に
  忘れた世代を残し、その世代までの読み取りの結果は、いつ終わっても捨てる（時刻で区切ると、切り替えの保存と最後の確認が前後したときに
  前のアカウントの結果が残るため）。それより前の世代を忘れたことは、新しいアカウントの保存と同じ transaction で書く（休暇の record も
  capacity planning table にある）。保存が競合して接続しなかったときは今のアカウントと予定を残す。
  アカウントの保存は、Workspace のメンバーが有効なことを条件にした同じ transaction で行う（workspace-access の条件を使う）。
  接続・切断は本人の設定なので監査ログには書かない。
  record は capacity planning table の Workspace partition にあるので、Workspace の export には暗号化したままの token が入り、閉鎖時の削除で消える。
- encryption context は CloudTrail に平文で残るので Workspace までにし、メンバー（ID はメールアドレス）とは AES-GCM の追加データで
  結びつける。KMS の key ID がなければ、公開の固定鍵は local emulator のテーブルにだけ使い、それ以外では Google カレンダーを接続させない。
- 休暇とみなすのは、Outlook の `showAs = oof`、Google の `eventType = outOfOffice` の予定と、件名に「休暇」「休み」「有休」を含む予定。
  読み取る期間は過去 5 週から先 17 週程度に限り、scheduled-jobs の定期 job と本人の「今すぐ読み取る」で更新する。
- 稼働が 100% を超えた週が新しく出たときだけ、その Team の管理者に「対応待ち」の通知を出す。通知の定期 job が毎日 9 時（日本時間）に
  今週から 4 週分の Workspace 全体の負荷を読み、超過した週ごとに `workload.overloaded` の audit event を1件書く（reason `workload-overload`）。
  event ID を Workspace・Team・メンバー・週から作るので、同じ週は1回しか届かない。宛先はその Team でメンバーが入っている Project の manager（workload 画面で見えるメンバーにそろえる）で、
  予算の閾値通知（ADR 0105）と同じ形にそろえる。状態を別に持たないので、超過が解けて同じ週にまた超えても2回目は届かない。

## 検討した選択肢

- 選択肢 A（採用）: メンバー単位の record に読み取った予定を写して持つ。利点: workload の読み取りで外部 API を呼ばない。
  複数 Team で同じ休暇を使える。欠点: カレンダーの変更が反映されるのは次の読み取りから。
- 選択肢 B: workload を読むたびにカレンダー API を呼ぶ。利点: 常に最新。欠点: Team の画面ごとに人数分の外部呼び出しが要り、
  遅く、外部の障害で画面が開けなくなる。
- 選択肢 C: 申請・承認を残し、カレンダーは下書きの候補にだけ使う。欠点: 二重入力が残り、設計メモの「変更はカレンダー側だけ」と合わない。
- 休暇を Team の稼働プロフィールの中に持ち続ける案も考えたが、同じ休暇を Team ごとに写す必要があり、Team をまたいで食い違うのでやめた。

## 結果

- メンバーは休暇の申請をしなくてよくなり、Team の管理者は承認の代わりに稼働超過だけを見ればよくなる。
- 件名は本人にしか見えず、ほかの人には日付と分だけが見える。
- カレンダーの変更は次の読み取りまで反映されない。誤検出は本人の除外に頼る。
- ADR 0075 のうち休暇の承認と休暇 row の整理は置き換える。依頼・割当の整理と監査は ADR 0075 のまま残る。
- 更新した文書: `docs/capacity-planning.md`、`docs/event-audit.md`、`cdk/README.md`、`docs/guide/`（member・pm・admin）。
