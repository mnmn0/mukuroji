# 0143. Outlook の休暇読み取りの app には、利用者を探すために application 権限 `User.Read.All` を求める

- 状態: 提案
- 日付: 2026-12-08
- 関連: Issue #875、ADR 0135（休暇をカレンダーから読み取る）

## 背景

ADR 0135 で、Outlook の休暇は組織で 1 つの Microsoft Entra app を登録し、client credentials で全メンバーの予定を読むと決めた。
予定は `GET /users/{address}/calendarView` で読み、`{address}` にはメンバーの Workspace のメールアドレスを使う。
Microsoft Graph がここで受け付けるのはユーザー プリンシパル名（UPN）で、メールアドレスが UPN と違う利用者は 404 になる。

そのメンバーを読むには `GET /users?$filter=mail eq '<address>'` で利用者の id を探す必要がある。Microsoft Graph の
「List users」の資料では、この呼び出しに使える最小の application 権限は `User.Read.All` で、`User.ReadBasic.All` は
委任権限としてだけ載っている。`User.Read.All` はテナントの全利用者のプロフィールを読める。

## 決定

- Entra app には application 権限 `Calendars.ReadBasic.All` と `User.Read.All` を求め、管理者の同意を得る。
- `User.Read.All` は、予定の読み取りが 404 になったメンバーについて、メールアドレスで利用者を 1 回だけ探すのにだけ使う。
  見つかった id で予定を読み直し、1 人に決まらなければ `failed`、一覧を断られたら `needs-reauth` にする。
- 探すときは `$select=id` で利用者の id だけを受け取る。プロフィールは保存せず、ログにも出さない。保存するのは読み取った休暇の予定と接続状態だけ（ADR 0135）。
- 運用ガイドに、この権限でテナントの全利用者のプロフィールを読めることを書き、範囲を確かめてから同意するよう求める。

## 検討した案

- **`User.ReadBasic.All`（application）**: 読める項目が少なく望ましいが、資料上 `GET /users` の application 権限として
  示されていないので、探索が断られるおそれがある。
- **探索をやめ、UPN と同じメールアドレスのメンバーだけ読む**: 権限は小さくなるが、UPN と別のメールアドレスを使う組織では
  休暇が入らず、要員計画の見通しが外れる。
- **メンバーごとに UPN を登録してもらう**: 設定の手間が増え、入力の誤りで別人の予定を読むおそれがある。

## 影響

- 運用担当は `User.Read.All` に管理者の同意を与える必要がある。同意しない場合、UPN とメールアドレスが違うメンバーは
  接続状態が `needs-reauth` になり、休暇が入らない。
- 権限を外すと、該当メンバーの読み取りだけが止まり、ほかのメンバーは読み続ける。
