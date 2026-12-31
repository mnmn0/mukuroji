# 本番 deploy 後の確認

本番に deploy した直後に、動いていることを確かめる手順です。初回 deploy（[cdk/README.md の「最初に一度だけ行うこと」](../cdk/README.md#最初に一度だけ行うこと)）では
各段階の後に、2 回目からは `Deploy` の job が終わった後に行います。

Floci（AWS エミュレータ）では CloudFront、AppConfig の配信、Cognito の MFA、
内閣府 CSV の取得、SES の配信、STS の実呼び出しが本物と同じに動かないため、これらは本番で初めて確かめます。
下の [本番で初めて動くもの](#本番で初めて動くもの) に項目ごとの確かめ方をまとめています。

## smoke test

`scripts/post-deploy-smoke.ts` は stack output を読み、HTTP と AWS の読み取りだけで確認します。stack やデータは変えません。
`fail` が 1 つでもあれば exit code 1、`warn`（まだ時期が来ていないもの）だけなら 0 です。

```sh
AWS_REGION=ap-northeast-1 bun run deploy:smoke
```

`aws` CLI と bun がある端末で、`Mukuroji` stack と任意 module の nested stack（`Mukuroji-` で始まる stack）を読める credential を使って実行します。CloudShell では
`curl -fsSL https://bun.sh/install | bash` で bun を入れ、repository を clone してから `bun install` します。
AWS の credential がない端末では、HTTP の確認だけを実行できます。

```sh
MUKUROJI_WEB_URL=https://dxxxx.cloudfront.net bun run deploy:smoke -- --skip-aws
```

| option / 環境変数 | 意味 |
| --- | --- |
| `--runtime enabled\|disabled\|read-only` | `/api/ready` と `/api/maintenance` に期待する mode。既定は `enabled` |
| `--expect-commit <SHA>` | `/api/health` と Web release に期待する 40 文字の commit。省くと `/api/health` が返した commit を使う |
| `--owner-email <email>` | 初期 owner。省くと SSM `/mukuroji/deploy/config/initial-owner-email` を読む |
| `--skip-aws` | AWS を呼ばず、`MUKUROJI_WEB_URL` に HTTP の確認だけを行う |
| `MUKUROJI_SMOKE_ACCESS_TOKEN` | owner の新しい access token。あると CloudFront と HTTP API の応答を比べる |
| `MUKUROJI_STACK_NAME` | stack 名。既定は `Mukuroji` |

### 初回 deploy で実行する時点

| 時点 | コマンド | 期待する結果 |
| --- | --- | --- |
| 手順 5（`Deploy` の承認）の後 | `bun run deploy:smoke -- --runtime disabled` | `fail` なし。`appconfig-deployment` は stack が作る最初の deployment（`disabled`）で `pass`、`owner-sign-in` は `FORCE_CHANGE_PASSWORD` で `warn` |
| 手順 6（`runtime-control-enable`）の後 | `bun run deploy:smoke` | `runtime-control` と `appconfig-deployment` が `pass` |
| 手順 7（owner のサインインと MFA）の後 | token を付けて `bun run deploy:smoke` | `owner-sign-in` と `authenticated-api` が `pass` |
| 有効化から 6 時間以内の次の UTC 0・6・12・18 時の後 | `bun run deploy:smoke` | `holiday-sync` が `pass` |

`cognito-email` は SES に切り替えるまで `warn` のままです（[SES](#ses-の招待メール635)）。
結果は job の summary と一緒に change record に貼ります。

### 確認項目

| 名前 | 見ていること | `fail` / `warn` のとき |
| --- | --- | --- |
| `stack` | stack が `CREATE_COMPLETE` か `UPDATE_COMPLETE` | CloudFormation の stack event で原因を見る |
| `web-root` / `spa-route` | `WebUrl` の `/` と `/login` が `index.html` を返す | `bun run web:deploy` が終わったか、CloudFront Function の書き換えを確認 |
| `cloudfront` | 応答に CloudFront の `Via` / `X-Cache` が付く | `WebUrl` が distribution を指しているか確認 |
| `web-security-headers` / `api-security-headers` | HSTS、`nosniff`、`DENY`、`no-referrer`、CSP。`/api/*` は `default-src 'none'` | response headers policy が behavior に付いているか確認 |
| `api-not-rewritten` | 存在しない `/api/*` が `index.html` でなく API の応答になる | `/api/*` の behavior と origin を確認 |
| `api-health` / `api-gateway-health` | CloudFront 経由と HTTP API 直接の `/api/health` が同じ commit を返す | deploy の job log で `cdk deploy` と alias の切り替えを確認 |
| `runtime-control` | `/api/ready` と `/api/maintenance` が期待した mode | 有効化の job が終わったか、`RuntimeControlConfigurationFailureAlarm` を確認 |
| `appconfig-deployment` | runtime control の最新 deployment が `COMPLETE` | `ROLLED_BACK` は alarm を確認してから再実行 |
| `web-bucket-private` | Web bucket を S3 から直接読むと 403 | bucket の public access block を確認 |
| `web-release` | `releases/<commit>/index.html` が残り、戻せる | `web:deploy` の log を確認 |
| `cognito-mfa` / `owner-sign-in` | user pool で TOTP が使え、owner が `CONFIRMED` で TOTP を登録済み | owner のサインインと Settings の MFA 設定を済ませる |
| `cognito-email` | Cognito の送信方法と SES の sandbox | [SES](#ses-の招待メール635) |
| `holiday-sync` | 内閣府の祝日一覧が今月（日本時間）分保存されている | 次の実行時刻を表示する。失敗が続くときは [祝日](#内閣府-csv-の祝日取得) |
| `dead-letter-queues` | stack と任意 module の nested stack の SQS queue のうち logical ID に `Dlq` か `DeadLetter` を含むもの（output のない DLQ も含む）がすべて空 | queue の message を見て原因を直す。DLQ は 14 日保持 |
| `alarms` | `Mukuroji-` で始まる alarm に `ALARM` がない | alarm の metric と log を確認 |
| `alarm-subscriptions` | alarm 用 SNS topic 2 つに確認済みの購読がある | SNS の確認メールで `Confirm subscription` を押す |
| `authenticated-api` | owner token で `/api/teams/projects`（CloudFront）、`/teams/projects` と `/api/teams/projects`（HTTP API）が同じ応答 | token が新しいか、Workspace の bootstrap を確認 |

owner の access token は、画面と同じ `/api/auth/login` と `/api/auth/challenge/mfa` で取ります。Cognito を直接呼んで
取った token には、Workspace が MFA を必須にしたときに API が確かめる MFA の記録が付かないため使えません。
パスワードは shell の履歴にも process の引数にも残さないよう、`read -s` で読んで標準入力から送ります（`jq` を使います）。

```sh
WEB_URL="$(aws cloudformation describe-stacks --region "$AWS_REGION" --stack-name Mukuroji \
  --query "Stacks[0].Outputs[?OutputKey=='WebUrl'].OutputValue | [0]" --output text)"
OWNER_EMAIL="$(aws ssm get-parameter --region "$AWS_REGION" --name /mukuroji/deploy/config/initial-owner-email \
  --query Parameter.Value --output text)"
read -rs -p 'Password: ' OWNER_PASSWORD; echo
LOGIN="$(OWNER_PASSWORD="$OWNER_PASSWORD" jq -n --arg email "$OWNER_EMAIL" '{email: $email, password: env.OWNER_PASSWORD}' |
  curl -fsS -H 'Content-Type: application/json' --data-binary @- "${WEB_URL%/}/api/auth/login")"
unset OWNER_PASSWORD
read -r -p 'Authenticator code: ' CODE
export MUKUROJI_SMOKE_ACCESS_TOKEN="$(jq --arg code "$CODE" '{email, challenge, session, code: $code}' <<<"$LOGIN" |
  curl -fsS -H 'Content-Type: application/json' --data-binary @- "${WEB_URL%/}/api/auth/challenge/mfa" | jq -r .accessToken)"
unset LOGIN CODE
AWS_REGION=ap-northeast-1 bun run deploy:smoke
unset MUKUROJI_SMOKE_ACCESS_TOKEN
```

`/api/auth/login` の応答に `challenge` がなく `accessToken` があるとき（MFA を登録していない）は、先に Settings で認証アプリを
登録します。

## 本番で初めて動くもの

### CloudFront

- [ ] smoke test の `cloudfront`、`web-root`、`spa-route`、`api-not-rewritten`、`*-security-headers`、`web-bucket-private` が `pass`。
- [ ] browser で `WebUrl` を開き、開発者ツールの Console に CSP 違反が出ていない。WebSocket（`RealtimeWebSocketUrl`）と
      file bucket への接続が CSP で止められていない（Document を開く、file を添付する）。
- [ ] Help 画面の「稼働中の Web build」が deploy した commit と同じ。

### AppConfig の配信（runtime control）

- [ ] `runtime-control-enable` の job が `COMPLETE` で終わり、smoke test の `runtime-control` と `appconfig-deployment` が `pass`。
- [ ] job の間に `RuntimeControlConfigurationFailureAlarm` が `ALARM` にならなかった（smoke test の `alarms`）。
- [ ] API の log group に `runtime-control.evaluated` の record が出ている（[operational readiness](operational-readiness.md#dynamic-runtime-control)）。

### Cognito の MFA

- [ ] 初期 owner が仮パスワードでサインインし、新しいパスワードに変えた。
- [ ] Settings で認証アプリ（TOTP）を登録し、サインアウト後にコード付きでサインインできた。
- [ ] smoke test の `cognito-mfa` と `owner-sign-in` が `pass`。
- [ ] Workspace の security policy で MFA を必須にする場合は、TOTP のない member がサインイン時に登録を求められることを
      2 人目の member で確かめる。

### 内閣府 CSV の祝日取得

`ScheduledJobs` Lambda は runtime control を有効にした後、UTC の 0・6・12・18 時に内閣府の CSV を取りに行き、月に 1 回保存します
（[ADR 0032](adr/0032-japanese-public-holiday-monthly-sync.md)）。取得できない間は同梱の祝日を使うので、Work Item の作成は止まりません。
一覧は tenant administration table の `workspaceId = system#public-holidays`、`recordKey = JAPAN` の row です
（[docs/workspace-calendar-holidays.md](workspace-calendar-holidays.md#祝日データの出典と更新)）。

- [ ] 有効化の後の最初の実行時刻を過ぎてから、smoke test の `holiday-sync` が `pass`。
- [ ] `fail` や失敗回数が出るときは、`ScheduledJobsFunctionName` の log group で `"Scheduled job failed"` と
      `japanese-public-holiday-sync` を含む行を見る。内閣府の site の一時的な障害なら次の実行で取れる。
      1 回の実行で 2 回とも失敗すると、その event は `ScheduledJobsDlqUrl` に入る（smoke test の `dead-letter-queues`）。
- [ ] owner の token で `GET /api/workspace/calendar-settings` の `nationalHolidayDates` に今年の祝日が入っている。
      Gantt で祝日が網掛けされる。

### 添付の検査結果（ADR 0163）

GuardDuty の検査結果の event は実 AWS でしか出ません。rule と job が実際の event で動くことを、次の手順で確かめます
（[ADR 0163](adr/0163-settle-upload-tag-on-scan-result-event.md)）。

- [ ] Work Item に file を添付し、画面を再読み込みせずに Work Item を閉じる。3 分後に、次の 2 つがそろっている。
      - file bucket のその object（`workspaces/<workspaceId>/files/<fileId>/<versionId>`）の tag を
        `aws s3api get-object-tagging` で読むと、`GuardDutyMalwareScanStatus=NO_THREATS_FOUND` と
        `mukuroji-upload=completed` の両方が付いている。応答の `VersionId` を控える。
      - `ScheduledJobsFunctionName` の log group に、`objectVersionId` が控えた `VersionId` と同じ
        `FileScanResultSettled` の行がある。job はこの行を、tag を書き換えた版 1 つごとに出す。その版の event が
        rule と queue を通り、job が tag を書き込んだことを示す。

      tag が `completed` でも、その `VersionId` の `FileScanResultSettled` の行がなければ、この項目は済みにしない。
      検査が upload 完了より先に終わると upload 完了の API が、画面が添付の一覧を読み直すと API が、job より先に
      書き換えるので、tag だけでは rule と job が動いたか分からない。ほかの添付の `FileScanResultSettled` の行も、
      この添付の証拠にはならない。もう一度添付してやり直す。

      やり直してもそろわないときは、次を見る。`FileScanResultQueue` と `FileScanResultDlq` の message 数。
      `ScheduledJobsFunctionName` の log group の `FileScanResultInvalid`、`FileScanResultUnresolved`（`reason` を見る）、`FileScanResultAcknowledgeFailed`、
      `file-scan-results`（失敗した job の行）。queue に残った event の `detail.s3ObjectDetails.objectKey` と `versionId` が、
      object の key、VersionId と同じ文字列か。
- [ ] `FileScanResultDlq` に message がなく、`FileScanResultDlqAlarm` が `OK`。
- [ ] 添付の途中で upload を完了させなかった object（presigned URL へ PUT しただけのもの）は、検査が終わっても
      `mukuroji-upload=pending` のまま。

### SES の招待メール（#635）

既定では Cognito が自分で送ります（1 日 50 通、送信元 `no-reply@verificationemail.com`）。手順は
[cdk/README.md の「招待と再設定のメールを SES から送る」](../cdk/README.md#招待と再設定のメールを-ses-から送る) です。

- [ ] 初期 owner に仮パスワードのメールが届いた。初回の deploy で `CognitoEmailSender` を指定していなければ Cognito の既定の送信元、
      指定していればそのアドレスから届く。
- [ ] SES の identity を検証し（GitHub Actions から deploy する stack では、送信元アドレスそのもの）、
      `CognitoEmailSender` を指定して deploy した。`CognitoEmailSesIdentity` を指定してある stack で送信元を変えるときは、
      [切り替えの順](../cdk/README.md#メールの送信元と月額予算の指定)に従い、identity も見直した。smoke test の `cognito-email` が `pass`（sandbox の間は `warn`）。
- [ ] 自分宛てに member を招待し、指定の送信元から招待メールが届いた。link が `WebUrl` の `/login` を指す。
- [ ] login 画面の「パスワードを忘れた場合」で確認コードが届いた。
- [ ] `NotificationEmailSender` を指定し、通知を 1 件起こして届くことを確かめる（先行 GA の検証では必須）。
- [ ] 届かないときは SES の送信統計と suppression list を見る。

### Update の受信トレイ・ダイジェスト（#241）

- [ ] 自分で「アップデート」→「受信トレイのダイジェスト設定」を日次でオンにし、未読の Update がある状態で
      UTC 0:00（日本時間 9:00）を15分ほど過ぎたら、受信トレイに「更新ダイジェストを確認できます」が 1 件届く。
- [ ] 同じ日のうちに2件目が届かない。scheduled-jobs の DLQ alarm が鳴っていない。
- [ ] その Project の閲覧権限を外したメンバーには、外した Project の Update が入らない（届いたダイジェストを開いても見えない）。
- [ ] 止めるときは `InboxDigestDeliveryEnabled=false` で deploy するか、runtime control の `notification-schedule` を止める。

### データ移行の実 STS（#637）

`data:migrate:aws` の `--apply` は operator の credential で STS の presigned URL を作り、function がそれを STS に送って
実行者を確かめます（[docs/data-migration.md](data-migration.md)）。Floci では STS を本物どおりに試せていません。

- [ ] `bun run data:migrate:aws list --function-name <DataMigrationFunctionName>` が登録済みの migration を返す。
- [ ] 登録済みの migration があるときは、dry run → `--apply` → `verify` を 1 つ実行し、`--apply` が
      `OPERATOR_UNVERIFIED` にならず、checkpoint table の run record（`migrationId = RUN#<id>`）に自分の ARN が残る。
      新しい stack には移す row がほとんどないので、書き込みは 0 件か少数です。
- [ ] 登録済みの migration がまだなければ、最初の migration（下の Focus の backfill など）を実行するときに同じことを確かめる。

### Focus の担当者索引の backfill（#459）

PR #671（Focus を担当者索引から読む）を含む commit を deploy した後に行います。新しい stack では Work Item を作るときに
索引 row も書くので、初回 deploy の時点では backfill する row はありません。

- [ ] `bun run data:migrate:aws run --function-name <DataMigrationFunctionName> --migration 0001-work-item-member-index` の dry run。
- [ ] 同じ command に `--apply`。`paused`（exit 3）なら同じ command をもう一度実行して続きから再開する。
- [ ] `bun run data:migrate:aws verify --function-name <DataMigrationFunctionName> --migration 0001-work-item-member-index` が成功する。
- [ ] 担当の Work Item が Focus に出る。

## 画面で確かめること

- [ ] サイドバーの「チームを追加」で最初の Team を作り、Project と Work Item を 1 件ずつ作れる。
- [ ] 2 つの browser で同じ Document を開き、片方の変更がもう片方に届く（WebSocket）。
- [ ] 作った Work Item を削除し、Team と Project も不要なら片付ける。

## 先行 GA の実 AWS 検証（#636）

#636 の本文とコメントにある確認項目を、先行 GA の範囲（#625）で分けたものです。2026-12-23 時点の #636 をもとにしています。
**どの項目もまだ実施していません。** 上の smoke test と各章は、下の項目を確かめるときの手順として使います。

分け方は次のとおりです。

- **GA に必須（G）**: #625 の「対象」に名前がある機能か、AWS への deploy と運用で、#636 が確認を求めているもの。
- **任意連携（O）**: 外部サービスの設定か任意 module が要るもの、または #625 の「対象外」（Software factory と AI）。使うときだけ試験し、
  使わないなら GA を止めない。
- **Web の復旧試験（R）**: 2 つの SHA が要るので、同じ SHA で確かめる G とは分けて記録する。合格は #636 の完了条件にする。
- **GA 後の追跡（P）**: GA の判定に含めないもの。
- **迷う点（Q）**: #625 と #636 だけでは決められないもの。Shinji が決めて G か O に移すか、GA 後の作業にする。

#### 決定事項（2026-12-23）

- 通知メールの送信元、Cognito のメールの送信元、月額予算は、運用者が
  [deploy access stack で指定](../cdk/README.md#メールの送信元と月額予算の指定)する（Q-01、Q-02 を解決）。
- メール（G-06、G-14）、alarm の通知（G-18）、予算の通知（G-19）は、**実際に受信すること**を必須とする。
  設定があることの確認だけでは `合格` にしない。
- 上の 3 つの値のどれかが未設定なら、対応する項目（G-06、G-14、G-19）と検証全体を `未完` と記録する。
  月額予算は、設定の有無も公開しない。GitHub Actions の log ではなく
  [公開されない方法](../cdk/README.md#公開の-log-に出ない値を確かめる)で確かめ、結果は change record にだけ書く。
- Web の復旧試験は R-01 として分けて記録し（Q-06 を解決）、**合格を #636 の完了条件にする**（Q-12 を解決）。
  `合格` でない間は #636 の完了を保留する。
- 初回の Cognito のメールの送信元は、SES で**アドレスそのもの**を検証する。ドメインだけの検証では使えない。
  ドメイン単位の identity は、必要になったときに別の PR で対応する。
- 1 か月目の実費は GA 後に P-01 で追跡し、GA の判定に含めない（Q-05 を解決）。

### 検証する commit SHA を固定する

すべての G 項目と、使うと決めた O 項目を、同じ commit SHA で確かめます。`Deploy` は `main` への merge のたびに動き、`main` の先頭しか deploy できないため、
検証中に `main` が進むと同じ SHA を deploy し直せません。

1. 次の順に準備する。
   - stack と同じ region の SES で、Cognito のメールの送信元アドレスそのものを検証する。ドメインだけの検証では使えない
     （[手順](../cdk/README.md#招待と再設定のメールを-ses-から送る)）。検証していないと deploy が失敗することがある。
     stack に `CognitoEmailSesIdentity` を指定してある場合だけ、送信元を変えるときに[切り替えの順](../cdk/README.md#メールの送信元と月額予算の指定)に従い、その identity も見直す。
     通知メールの送信元も、アドレスそのものを検証する（[条件](notifications.md#email-配信)）。通知は SES の configuration set を指定して送り、
     AWS の文書は configuration set を使う送信にアドレスそのものの検証を求めている。ドメインだけの検証で送れるかは、実 AWS では確かめていない。
     検証していなくても deploy は成功し、通知が届かないだけなので、先に確かめておく。
   - SES が sandbox の間は、宛先も検証済みでないと届かない。初回の deploy から送信元を指定するなら、先に sandbox を
     解除するか、初期 owner のアドレスも検証する。
   - 通知メールの送信元、Cognito のメールの送信元、月額予算を deploy access stack に指定する。
   - `.github/workflows/deploy.yml` を追加して `main` に merge する（[手順](../cdk/README.md#最初に一度だけ行うこと)）。
   - R-01 で戻す先になる、候補版より前の SHA を用意する。同じ stack への `deploy` が成功し、最後の upload から 180 日以内のものを
     選んで控える。`AWS_REGION=ap-northeast-1 bash scripts/rollback-web.sh`（引数なし。一覧を出すだけ）に、その SHA があることを確かめる。
     まだなければ、候補版になる最後の変更を merge する前に、その時点の `main` を一度 deploy しておく。
     候補版を最初の deploy にすると R-01 を試せず、後から SHA を増やすと G をすべて確かめ直すことになる。
   - 前の版が stack の初回 deploy になるときは、結果をその SHA とともに[初回 deploy の記録](#1-回目)に書く。G-01 には書かない。
     smoke test は `--runtime disabled` を付けて実行する。
     `runtime-control-enable` と owner の初回サインインは行わず、候補版の deploy の後に行う（G-02、G-05）。
     仮パスワードの期限は 7 日なので、切れていたら
     [送り直す](../cdk/README.md#最初に一度だけ行うこと)（手順 7）。
     すでにサインインを済ませていたら、G-05 は[新しい member で確かめる](#途中で修正が入り-sha-が変わったとき)。
   - 使う O 項目を決め、検証前に入れる変更を `main` に merge し終える。Q で決めた設定や、使う O 項目の設定
     （独自 domain の `cdk.json` など）の変更もここに含める。最後の merge でできた SHA が候補版になる。
2. 検証が終わるまで `main` への merge を止め、先頭の SHA を控える。`deploy` は承認時ではなく実行時の設定を読むので、
   予算の試験を除き、deploy access stack の値も変えない。その SHA の CI がすべて成功していることを確かめる。

   ```sh
   export SHA="$(gh api repos/mnmn0/mukuroji/commits/main --jq .sha)"
   gh run list --repo mnmn0/mukuroji --commit "$SHA"
   ```

3. `Deploy` の承認画面で run の commit が `$SHA` と同じことを確かめてから承認する。実行の前に Shinji の承認を取る（#636）。
4. deploy した SHA を確かめる。job の summary の `Commit`、次の 3 つの出力、Help 画面の Web build がすべて `$SHA` と一致すること。
   runtime control を有効にする前は、smoke test に `--runtime disabled` も付ける。

   ```sh
   export AWS_REGION=ap-northeast-1
   aws cloudformation describe-stacks --region "$AWS_REGION" --stack-name Mukuroji \
     --query "Stacks[0].Parameters[?ParameterKey=='ApplicationCommitSha'].ParameterValue" --output text
   WEB_URL="$(aws cloudformation describe-stacks --region "$AWS_REGION" --stack-name Mukuroji \
     --query "Stacks[0].Outputs[?OutputKey=='WebUrl'].OutputValue | [0]" --output text)"
   curl -fsS "${WEB_URL%/}/api/health" | jq -r .applicationCommitSha
   bun run deploy:smoke -- --expect-commit "$SHA"
   ```

5. 作業を始めるときと終えるときに 4 の `/api/health` を確かめ、記録欄の SHA に書く。違っていたら、その間の結果は使わない。
6. 検証中に `main` が進んでしまったら、新しい `Deploy` の run は承認せず `Reject` する。承認待ちのまま残すと
   `runtime-control-enable` などの操作も順番待ちになる。

#### 途中で修正が入り SHA が変わったとき

1. 見つけた問題を Issue にし、#625 に並べる。修正の PR を merge し、新しい先頭の SHA で上の 1〜5 をやり直す。
2. **G 項目と、使うと決めた O 項目をすべて `未実施` に戻し、新しい SHA で最初から確かめる。** 前の SHA の合格は引き継がない。
3. 前の SHA の記録は消さず、記録欄を「1 回目」「2 回目」のように分けて残す。
4. 初回サインインのように stack ごとに 1 度しかできない操作は、新しい member で同じ流れを確かめ、代わりの方法を証跡に書く。

code を変えず、設定だけを変えて同じ SHA を deploy し直したときは、`ApiRuntimeConfigurationRevision` を change record に書き、
smoke test と、その設定に関わる項目を確かめ直します。

### AI が無効であることの確認

G-04 では、候補版の deploy の後に次を確かめます。初回 deploy は、指定がなければ外部 AI を無効にし、その後の deploy は
今の値を残します（[外部 AI provider の指定](../cdk/README.md#外部-ai-provider-の指定)）。

```sh
# どちらの値も空
aws cloudformation describe-stacks --region "$AWS_REGION" --stack-name Mukuroji \
  --query "Stacks[0].Parameters[?ParameterKey=='AiExternalProviders' || ParameterKey=='AiBedrockModelId'].[ParameterKey,ParameterValue]" \
  --output text
# 空の一覧（[]）
aws cloudwatch describe-alarms --region "$AWS_REGION" --alarm-name-prefix Mukuroji- \
  --query "MetricAlarms[?contains(AlarmName, 'AiAssistance')].AlarmName" --output json
```

画面では、設定の AI assistance が無効と表示され、「外部 AI の API キー」の欄と、サイドバーの Factory board が出ないことを確かめます。

### メール・alarm・予算の通知を実際に受け取る

先に、[公開されない方法](../cdk/README.md#公開の-log-に出ない値を確かめる)で、通知メールの送信元、Cognito のメールの送信元、
月額予算の 3 つを deploy access stack に指定してあり、stack の今の値と同じことを確かめます。未指定の値があれば、
指定して deploy し直すまで、対応する項目は `未完` です。job の summary では送信元の未設定しか分からず、予算の未設定は出ません。

- **メール（G-06、G-14）**: 先に、`CognitoEmailSender` に指定したアドレスそのものが SES で検証済みであることを確かめる。
  ドメインだけの検証では使えない（[手順](../cdk/README.md#招待と再設定のメールを-ses-から送る)）。
  `NotificationEmailSender` も、アドレスそのものが検証済みであることを確かめる（[理由](#検証する-commit-sha-を固定する)）。次に、自分宛てに member を招待し、パスワード再設定の確認コードと、通知（即時と digest）も受け取る。
  どのメールも、送信元が指定したアドレスであることを確かめる。
- **alarm（G-18）**: primary と secondary の両方の宛先で、同じ alarm のメールを受け取る。実際に発報した alarm がなければ、
  `aws cloudwatch set-alarm-state` で 1 つの alarm を一時的に `ALARM` にする。次の評価で元の状態に戻ったことも確かめる。
  `RuntimeControlConfigurationFailureAlarm` は使わない。AppConfig がこの alarm を見ていて、展開中の runtime control の変更を取り消すことがある。
- **予算（G-19）**: 今月の実績が指定した予算の 80% に届いていなければ、次の順で予算を一時的に下げる。
  1. 決めた予算の額を change record に控える。額は job の log に出ないので、[公開されない方法](../cdk/README.md#公開の-log-に出ない値を確かめる)で確かめる。
  2. deploy access stack の `MonthlyCostBudgetUsd` を、今月の実績が 80〜100% の間に入る額（実績 ÷ 0.9 が目安。下限は `1`）にして
     `deploy` を実行する。実績が $0.80 以下なら、超えるまで待つ。
  3. **実績の 80%** の alert メールを受け取る。同じ宛先には予測の 100% の alert も届き得るので、届いたメールの本文で、
     通知の種類が実績（`ACTUAL`。予測は `FORECASTED`）であることと、閾値が下げた予算の 80% の額であることを確かめる。
     予測の alert だけなら受信に数えない。照合した種類と閾値は、メールと一緒に change record に残す。
     Budgets の評価は最大 1 日ほど遅れる。2 日待っても実績の alert が届かなければ `未完` と記録し、待つのをやめて 4 へ進む。
  4. **メールが届いても届かなくても、途中の deploy が失敗しても**、deploy access stack の `MonthlyCostBudgetUsd` を控えた額に戻し、
     1 と同じ方法の 1 つ目の出力で、SSM の値が控えた額に戻ったことを確かめる。その後に `deploy` を実行し、2 つ目の出力の
     `MonthlyCostBudgetUsd` と、Budgets console の `MonthlyCostBudget` の額が、控えた額に戻ったことを確かめる。
     手元の deploy で stack の額だけを戻すと、次の `Deploy` が SSM に残った下げた額をまた渡す。
     空に戻すと下げた額が残るので、必ず金額を指定する。
     予算の更新が失敗したときは、[調べ方](../cdk/README.md#予算の作成や更新が失敗したとき)に従う。理由は公開の log に出ない。
  5. 実績の alert は[予算の期間ごとに 1 回だけ](https://docs.aws.amazon.com/cost-management/latest/userguide/budgets-best-practices.html)なので、
     額を戻しても、試験で届いた alert はその月にもう届かないことがある。月末までは Cost Explorer で実績を確かめる。

  どちらの deploy も同じ SHA で行い、`ApiRuntimeConfigurationRevision` を change record に書く。

### GA に必須の項目

| ID | 確かめること | 出典 |
| --- | --- | --- |
| G-01 | 候補版の deploy が成功し、smoke test に `fail` がない。初回 deploy の結果は、前の版の SHA とともに別に記録する（Web の配信 `web:deploy` は deploy script が行う） | 本文 |
| G-02 | `runtime-control-enable` を実行し、`/api/ready` が `ready` になる | 本文 |
| G-03 | `validate-workspace-bootstrap.sh` が成功する | 本文 |
| G-04 | 外部 AI と Software factory が無効（上の「AI が無効であることの確認」） | 本文の前提、#625 |
| G-05 | 候補版で、owner の初回サインインと MFA（前の版で済ませていたら、新しい member の初回サインインと MFA） | 本文 |
| G-06 | メンバーの招待。`CognitoEmailSender` で指定した送信元から招待メールが実際に届き、招待された人がサインインできる。パスワード再設定の確認コードも届く | 本文、#635、決定（2026-12-23） |
| G-07 | Team と Project の作成 | 本文 |
| G-08 | WBS: 階層の作成と Gantt の表示・日程変更 | 本文 |
| G-09 | 依存のある Work Item の日程変更・連鎖更新・削除が成功する | [PR #745](https://github.com/mnmn0/mukuroji/issues/636#issuecomment-7084164145) |
| G-10 | health update の作成と表示 | 本文 |
| G-11 | 週報の保存・提出・履歴 | 本文 |
| G-12 | 工数の提出と承認 | 本文 |
| G-13 | 通知が Inbox に届く | 本文 |
| G-14 | `NotificationEmailSender` で指定した送信元から、通知メールが実際に届く（即時通知と、1 通 50 件までの digest の両方） | 本文、[#351](https://github.com/mnmn0/mukuroji/issues/636#issuecomment-7148041820)、決定（2026-12-23） |
| G-15 | 検索で Work Item と Project が見つかる | 本文 |
| G-16 | 期限通知の index `WorkItemNotificationDueIndex` と `WorkItemCustomerCompletionPreparationIndex` がある | [#437・#373・#371](https://github.com/mnmn0/mukuroji/issues/636#issuecomment-7082841791) |
| G-17 | 期限当日・超過の Work Item の通知が 1 時間以内に Inbox に届き、schedule worker の log に page 上限の error がない | [#437・#373・#371](https://github.com/mnmn0/mukuroji/issues/636#issuecomment-7082841791) |
| G-18 | alarm の SNS 通知メールを、primary と secondary の両方の宛先で実際に受け取る | 本文、決定（2026-12-23） |
| G-19 | `MonthlyCostBudgetUsd` で指定した額の `MonthlyCostBudget` があり、AWS Budgets の実績の alert メールを実際に受け取る（予測の alert は数えない） | 本文、[#436](https://github.com/mnmn0/mukuroji/issues/636#issuecomment-7082780666)、決定（2026-12-23） |
| G-20 | DynamoDB の PITR が有効 | 本文 |
| G-21 | `Retain` の table すべてで `DeletionProtectionEnabled` が `true` | [#437・#373・#371](https://github.com/mnmn0/mukuroji/issues/636#issuecomment-7082841791) |
| G-22 | stack の Lambda の log group すべてに `retentionInDays`（既定 90）が付いている | 本文、[#437・#373・#371](https://github.com/mnmn0/mukuroji/issues/636#issuecomment-7082841791) |
| G-23 | Web bucket の lifecycle（`releases/` 180 日、旧 version 30 日）と versioning、file bucket の lifecycle（`FileRetentionDays` 後の旧 version の削除など）が設定されている | 本文、[#440](https://github.com/mnmn0/mukuroji/issues/636#issuecomment-7082794586) |
| G-24 | `/releases/<SHA>/index.html` と `/release-assets.txt` が 404 を返し、画面と `/api/health` は開ける | [#440](https://github.com/mnmn0/mukuroji/issues/636#issuecomment-7082794586) |
| G-25 | Help 画面の Web build と `/api/health` の `applicationCommitSha` が一致し、「バージョンが異なります」が出ない | [#440](https://github.com/mnmn0/mukuroji/issues/636#issuecomment-7082794586) |

### Web の復旧試験（同じ SHA での検証とは別枠）

| ID | 確かめること | 出典 |
| --- | --- | --- |
| R-01 | Web を前の release に戻せる。その後に候補版を再適用し、候補版が正しく動く | 本文、決定（2026-12-23） |

R-01 の `合格` は #636 の完了条件です。`未実施`、`未完`、`不合格` の間は #636 の完了を保留します。

前の release と候補版の 2 つの SHA を記録します。前の release は、候補版より前に同じ stack へ deploy した commit です。
まだ 1 つの SHA しか deploy していなければ試せないので、`未完` と記録します。
前の release は[検証する commit SHA を固定する](#検証する-commit-sha-を固定する)の準備で用意します。

1. 候補版の SHA が本番で動いていることを、上の「検証する commit SHA を固定する」の 4 で確かめる。
   引数なしの `scripts/rollback-web.sh` の一覧に 2 つの SHA があることも確かめる。どちらかがなければ始めず、`未完` と記録する。
2. `web-rollback` を、`web_release_commit` に前の release の SHA を指定して実行する。
3. Help 画面の Web build が前の release の SHA になり、画面が開けることを確かめる。戻るのは Web だけなので、`/api/health` は
   候補版の SHA のままで、「バージョンが異なります」のお知らせが出る。結果を「前の release への復旧」の行に書く。
4. `web-rollback` を、候補版の SHA を指定してもう一度実行する。
5. 候補版に戻ったことを確かめ直す。Help 画面と `/api/health` がどちらも候補版の SHA を返し、お知らせが消え、
   `bun run deploy:smoke -- --expect-commit "$SHA"` に `fail` がないこと。G-24 と G-25 も確かめ直す。
   結果を「候補版の再適用後の動作確認」の行に書く。

両方の行が `合格` のときだけ、R-01 を `合格` とします。

試験の間は Web が候補版ではないので、G と O の項目を確かめない。候補版に戻せなければ、R-01 を `不合格` とし、G の検証も止める。
このときは `main` への merge を止めたまま、候補版の SHA で `deploy` を実行して Web を配信し直し、手順 5 を確かめる。
これで直っても、その回の R-01 は `不合格` のままにし、原因を直してから試験をやり直す。

### GA 後の追跡（GA の判定に含めない）

| ID | 確かめること | 出典 |
| --- | --- | --- |
| P-01 | 1 か月目の実費を service 別に記録し、`cdk/README.md` の費用目安と比べる。ずれが大きければ README を直す | 本文、[#436](https://github.com/mnmn0/mukuroji/issues/636#issuecomment-7082780666)、決定（2026-12-23） |

### 任意連携の項目（使う場合だけ）

細かい手順と期待する結果は、出典のコメントにあります。

| ID | 機能 | 確かめること | 出典 |
| --- | --- | --- | --- |
| O-01 | 独自 domain | 証明書の発行と DNS 検証、`cdk.json` の設定、`https://<domain>/` と `/api/health`、Route 53 の record、`WebUrl`・メールの link、ファイルの送受信（CORS）、SSO の callback | [#439](https://github.com/mnmn0/mukuroji/issues/636#issuecomment-7094518175) |
| O-02 | Web Push | VAPID 鍵の設定、実ブラウザでの購読と受信、失効した購読（404 / 410）の削除 | [#351](https://github.com/mnmn0/mukuroji/issues/636#issuecomment-7148041820) |
| O-03 | 予定表との同期（Google / Outlook、`mukuroji:connectors`） | コメントの 8 項目: OAuth 接続と終日予定の作成（Google、Outlook）、双方向の同期、ETag の競合、時刻つき予定を終日へ戻す更新、Outlook の時差、Graph `transactionId` と Google 409 の再試行 | [#352](https://github.com/mnmn0/mukuroji/issues/636#issuecomment-7162138669) |
| O-04 | 休暇の読み取り（Google / Outlook） | コメントの Outlook 3 項目、Google 2 項目、KMS key が必須であること、secret の更新の反映、1 つの Google アカウントを共有した場合の扱い | [#875](https://github.com/mnmn0/mukuroji/issues/636#issuecomment-7673718406) |
| O-05 | GitHub の PR レビュー inbox（GitHub App） | install 先がこの組織だけであること、秘密鍵を他の deploy と共有しないこと、open PR が多い repository で `GitHubSyncFunction` が 5 分に収まること | [#843](https://github.com/mnmn0/mukuroji/issues/636#issuecomment-7244056598) |
| O-06 | Slack「決定として記録」 | 3 秒以上かかった送信を押し直しても記録が 1 件だけ | [#852](https://github.com/mnmn0/mukuroji/issues/636#issuecomment-7290456600) |
| O-07 | Software factory: Agent Run の整合性検査 | `agent-runs:integrity` が失敗なしで終わること、実行する role が必要な table を読めること | [#359](https://github.com/mnmn0/mukuroji/issues/636#issuecomment-7175110941) |
| O-08 | Software factory: telemetry の分析（`mukuroji:agentAnalytics`） | Workspace を閉鎖し、25 時間の待機の後に object が新しく作られないこと | [PR #847](https://github.com/mnmn0/mukuroji/issues/636#issuecomment-7265011330) |
| O-09 | Software factory: Work Item ごとの AI 費用の上限 | コメントの 5 項目: 100 件の transaction と再送、強整合の読み取り、競合時の 503 と再送、TTL、transaction の大きさ | [#935](https://github.com/mnmn0/mukuroji/issues/636#issuecomment-7831721794) |
| O-10 | Software factory: GitHub Actions の agent への受け渡し | workflow の例で Run ID の file を書けること、file の有無で最後の step の成否が変わること | [#931](https://github.com/mnmn0/mukuroji/issues/636#issuecomment-7959853686) |

### 迷う点（未決定）

Q-01、Q-02、Q-05、Q-06、Q-12 は[決定事項](#決定事項2026-12-23)で解決したので、欠番です。

| ID | 項目 | 迷う理由 | 出典 |
| --- | --- | --- | --- |
| Q-03 | SES の bounce / complaint の取り込みと `NotificationEmailFeedbackDlqAlarm` | Email を GA で使うなら必須の運用とも読めるが、本文にはない。 | [#351](https://github.com/mnmn0/mukuroji/issues/636#issuecomment-7148041820) |
| Q-04 | cost allocation tag の有効化と Cost Explorer での確認 | 費用の運用だが、本文の完了条件にない。tag が一覧に出るまで最大 24 時間かかる。 | [#436](https://github.com/mnmn0/mukuroji/issues/636#issuecomment-7082780666) |
| Q-07 | Analytics の Work Item の history row と Reports の表示・snapshot・export | 既定の構成で動くが、#625 の範囲に Analytics / Reports の名前がない。 | [#437・#373・#371](https://github.com/mnmn0/mukuroji/issues/636#issuecomment-7082841791) |
| Q-08 | Safari と Firefox での Gantt・表の印刷と PNG / SVG 書き出し | Gantt は範囲内だが、印刷・書き出しと対象ブラウザは #625 に書かれていない。コメントの 4 項目。 | [#379](https://github.com/mnmn0/mukuroji/issues/636#issuecomment-7082853149) |
| Q-09 | Work Item の import（4 MiB 近い source と、6 MB を超える Lambda event） | Work Item は範囲内だが、import は #625 に書かれていない。結果に合わせて `docs/public-api.md` を直す作業も含む。 | [#394](https://github.com/mnmn0/mukuroji/issues/636#issuecomment-7128534975) |
| Q-10 | 稼働超過の知らせ（毎日 9:00 JST） | 連携なしでも動く job だが、稼働計画は #625 に書かれていない。 | [#875](https://github.com/mnmn0/mukuroji/issues/636#issuecomment-7673718406) |
| Q-11 | この文書の上の章にあり、#636 にない項目（祝日の取得、Update のダイジェスト、data migration の実 STS、Focus の backfill） | 祝日（#634）と data migration（#637）は `ga-wbs` だが、#636 の確認項目には入っていない。 | この文書 |

### 結果の記録

- 結果は `未実施`、`未完`、`合格`、`不合格`、`対象外`（O だけ。使わないと決めた理由を証跡に書く）のどれかにします。
- `未完` は、必要な値が未設定か、通知をまだ受け取っていないなど、始めたが確かめ終えていない状態です。足りないものを証跡に書きます。
  予算が未設定なら、公開の記録には「理由は change record」とだけ書きます。
- G に `合格` 以外の項目が 1 つでもあれば、その回の検証全体は合格にしません。
- R-01 は検証全体の結果とは別に記録します。#636 を完了にできるのは、検証全体と R-01 の両方が `合格` のときだけです。
- SHA は 40 文字、日時は日本時間で書きます。証跡は command の出力や画面の画像などへの link です。
- deploy の job の log と summary は公開です。owner の email、メールの送信元、予算の額と設定の有無は出ませんが、環境の構成が分かるので、
  URL と run ID、run ID を含む `ApiRuntimeConfigurationRevision` は公開の記録に書かず、
  change record に置きます。ここには change record の番号などを書きます。
- この repository は公開です。AWS の account ID、email、予算の額と設定の有無、実績の額、token、secret、社内の情報は書かず、アクセスを限った change record に置いて link します。
- 記録を `main` に merge すると SHA が進みます。検証中は #636 か未 merge の PR に書き、その回が終わってから merge します。
- Q は、決まったら G か O に移して行を足します。

#### 1 回目

必要な値の設定状況（値そのものは書かない）:

| 値 | 設定済み / 未設定 | 確認日時 | 確認者 |
| --- | --- | --- | --- |
| `NotificationEmailSender` | 未確認 | | |
| `CognitoEmailSender` | 未確認 | | |

`MonthlyCostBudgetUsd` の設定の有無と額は、この表ではなく change record に書く。

初回 deploy（候補版より前の版。G-01 とは別に記録する）:

| 前の版の SHA | 日時 | 実施者 | deploy の結果 | smoke test（`--runtime disabled`）の結果 | 証跡 | 発見した問題の Issue |
| --- | --- | --- | --- | --- | --- | --- |
| | | | 未実施 | 未実施 | | |

検証全体の結果: 未実施

次の表の SHA には、候補版の SHA を書く。

| ID | SHA | 日時 | 実施者 | 結果 | 証跡 | 発見した問題の Issue |
| --- | --- | --- | --- | --- | --- | --- |
| G-01 | | | | 未実施 | | |
| G-02 | | | | 未実施 | | |
| G-03 | | | | 未実施 | | |
| G-04 | | | | 未実施 | | |
| G-05 | | | | 未実施 | | |
| G-06 | | | | 未実施 | | |
| G-07 | | | | 未実施 | | |
| G-08 | | | | 未実施 | | |
| G-09 | | | | 未実施 | | |
| G-10 | | | | 未実施 | | |
| G-11 | | | | 未実施 | | |
| G-12 | | | | 未実施 | | |
| G-13 | | | | 未実施 | | |
| G-14 | | | | 未実施 | | |
| G-15 | | | | 未実施 | | |
| G-16 | | | | 未実施 | | |
| G-17 | | | | 未実施 | | |
| G-18 | | | | 未実施 | | |
| G-19 | | | | 未実施 | | |
| G-20 | | | | 未実施 | | |
| G-21 | | | | 未実施 | | |
| G-22 | | | | 未実施 | | |
| G-23 | | | | 未実施 | | |
| G-24 | | | | 未実施 | | |
| G-25 | | | | 未実施 | | |
| O-01 | | | | 未実施 | | |
| O-02 | | | | 未実施 | | |
| O-03 | | | | 未実施 | | |
| O-04 | | | | 未実施 | | |
| O-05 | | | | 未実施 | | |
| O-06 | | | | 未実施 | | |
| O-07 | | | | 未実施 | | |
| O-08 | | | | 未実施 | | |
| O-09 | | | | 未実施 | | |
| O-10 | | | | 未実施 | | |

Web の復旧試験:

R-01 の結果: 未実施

| ID | 段階 | Web の SHA | `/api/health` の SHA | 日時 | 実施者 | 結果 | 証跡 | 発見した問題の Issue |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| R-01 | 前の release への復旧 | | | | | 未実施 | | |
| R-01 | 候補版の再適用後の動作確認 | | | | | 未実施 | | |

GA 後の追跡:

| ID | 対象の月 | 日時 | 実施者 | 結果 | 証跡 | 発見した問題の Issue |
| --- | --- | --- | --- | --- | --- | --- |
| P-01 | | | | 未実施 | | |
