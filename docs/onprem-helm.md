# オンプレへの Helm での導入

Kubernetes に mukuroji を導入・更新・rollback する手順と、今の制約です。設計の理由は
[ADR 0155](adr/0155-onprem-helm-deployment.md)、[ADR 0161](adr/0161-onprem-worker-leases-and-checkpoints.md)、
[ADR 0162](adr/0162-onprem-helm-chart-and-images.md) にあります。AWS への deploy は [`cdk/README.md`](../cdk/README.md) を参照してください。

> **今の chart は検証専用です。本番に使わないでください。**
> DynamoDB・変更 stream・サインイン（Cognito）・SQS に、認証も保存の保証も無い AWS の代用品 Floci を使います。
> 実データを入れないでください。[今の制約](#今の制約) が解消するまで本番利用はできません。

## 構成

| 要素 | 動くもの | 数 |
| --- | --- | --- |
| API | server image の `/app/onprem-api.js` | 複数 pod |
| worker | server image の `/app/onprem-worker.js` | 複数 pod。定期処理と stream は1つの pod だけが動かす |
| 初期化 Job | server image の `/app/onprem-init.js` | 導入・更新・rollback の前に1回 |
| Web | web image（nginx） | 複数 pod |
| Ingress | `/api` は API、それ以外は Web | 1つ |

chart に含まれず、先に用意するもの:

- Kubernetes（kind の 1.36 で確認）、Helm 3（3.19 で確認）、Ingress controller（Traefik 3.6 で確認）
- PostgreSQL（17 で確認）。worker の lock、読み取り位置、dead letter を保存する。**database は release ごとに分けてください。**
  worker の table は処理の名前だけで行を分け、release を区別しません。2つの release が同じ database を使うと、
  一方が実行した定期処理をもう一方は実行済みとみなして飛ばします。
- path-style の URL（`https://host/bucket/key`）を受け付ける S3 互換の storage と、versioning を有効にした bucket 2つ（添付ファイル用、取り込み用）。
  どちらの bucket にも lifecycle を設定します（[削除した添付の版を消す期限](#削除した添付の版を消す期限)、[取り込みの入力の期限](#取り込みの入力の期限)）
- 今の段階では Floci

## 導入

### 1. image を作る

image はまだ公開していません。リポジトリの root で作り、クラスタから取得できる registry に置きます。

```sh
[ -z "$(git status --porcelain)" ] &&
  docker build -f helm/images/server.Dockerfile --build-arg MUKUROJI_APPLICATION_COMMIT_SHA="$(git rev-parse HEAD)" -t registry.example.com/mukuroji/server:<tag> . &&
  docker build -f helm/images/web.Dockerfile --build-arg MUKUROJI_APPLICATION_COMMIT_SHA="$(git rev-parse HEAD)" -t registry.example.com/mukuroji/web:<tag> .
```

`MUKUROJI_APPLICATION_COMMIT_SHA` は必須で、40 桁の commit SHA でないと build が失敗します。Web と `/api/health` がこの値を持ち、
版が違うときに画面へ通知が出ます。server と web は同じ commit から作ってください。

image には作業ツリーのファイルが入るので、commit していない変更や追跡していないファイルがあると、SHA と中身が合いません。
最初の行はそれを確かめ、`git status --porcelain` が何か出す間は何も build しません。2つの build の間も作業ツリーを変えないでください。

base image は digest で固定しています。Docker Hub の取得制限に当たる場合は、`BUILD_IMAGE` と `RUNTIME_IMAGE` の build 引数に、
別の registry にある同じ digest の image を渡せます。

### 2. Secret を作る

chart は秘密の値を受け取りません。導入先の namespace に Secret を先に作り、values には名前だけを書きます。

| values | Secret の既定の key | 中身 |
| --- | --- | --- |
| `postgres.existingSecret` | `url` | `postgres://user:password@host:5432/db?sslmode=require` |
| `application.existingSecret` | 下の表の8つ | それぞれ別の乱数 |
| `objectStorage.existingSecret` | `access-key-id`、`secret-access-key` | S3 互換 storage の認証情報 |

`application` の8つは全て必須です。未設定のまま、公開されている固定の値や pod ごとに違う乱数で動くことはありません。

- Secret に key が無いと、Kubernetes が pod を起動せず、`kubectl describe pod` に足りない key の名前が出ます。
- 値が短い、または形が違うと、初期化 Job・API・worker は `Required onprem secrets are missing or malformed` と
  環境変数の名前を出して止まります。object storage の認証情報が空のときも、同じように名前を出して止まります。

どちらも初期化 Job で先に見つかるので、更新では動いている pod はそのまま残ります。

`ai-provider-credential-key` は `openssl rand -base64 32`、ほかは `openssl rand -hex 32` で作ります。

| Secret の key | 環境変数 | 使うもの | 後から変えると |
| --- | --- | --- | --- |
| `audit-pseudonym-key` | `MUKUROJI_WORKSPACE_AUDIT_PSEUDONYM_KEY` | 監査ログの仮名 | 変更の前と後で、同じ対象の記録を結び付けられない |
| `token-hash-secret` | `ENTERPRISE_IDENTITY_TOKEN_HASH_SECRET` | SCIM などの認証情報の照合、domain の確認 | 発行済みの認証情報が使えない。domain の確認はやり直し |
| `public-api-cursor-secret` | `PUBLIC_API_CURSOR_SECRET` | 公開 API・検索・ボードの一覧の続き | 取得中の一覧の続きが失敗する。最初から取り直せば直る |
| `request-token-hash-secret` | `REQUEST_TOKEN_HASH_SECRET` | 依頼フォームの公開リンク・受付後のやり取りのリンク、Triage の一覧の続き | 配布済みのリンクが全て使えない。リンクを配り直す |
| `developer-platform-protector-key` | `DEVELOPER_PLATFORM_SECRET_PROTECTOR_KEY` | 保存した Webhook の署名用の秘密と Connector の認証情報の暗号化 | 保存済みの値を復号できない。Webhook と Connector を登録し直す |
| `public-share-token-secret` | `DOCUMENT_PUBLIC_SHARE_TOKEN_SECRET` | 文書と Project 状況の公開リンクの作成 | 発行済みのリンクはそのまま使える。変更の前後にまたがる作成の再送が、同じリンクを返さない |
| `connector-cursor-secret` | `CONNECTOR_SYNC_CURSOR_SIGNING_SECRET` | Connector の同期の一覧の続き | 取得中の一覧の続きが失敗する。最初から取り直せば直る |
| `ai-provider-credential-key` | `AI_ASSISTANCE_PROVIDER_CREDENTIAL_LOCAL_KEY` | 画面で登録した外部 AI の API key の暗号化 | 保存済みの API key を復号できない。登録し直す |

暗号化した値を読み直せるように、この Secret も PostgreSQL の backup と一緒に、別の安全な場所へ控えてください。
中身を変えるときは、API と worker を先に全て止めてから起動し直します（[Secret の値を変える](#secret-の値を変える)）。
新旧の値の pod が並ぶと、照合に失敗するほか、古い pod が暗号化して保存した値を新しい pod が復号できません。

### 3. Floci と、その接続先の ConfigMap を用意する

今の段階の API・worker・初期化 Job は、Floci が起動時に作る user pool・queue・table の名前を環境変数で受け取ります。
chart はこれを `floci.existingConfigMap` に指定した ConfigMap から読むので、導入の前に作ります。
無いと初期化 Job の pod が起動せず、`kubectl describe pod` に `configmap "mukuroji-floci" not found` と出ます。

kind か k3d のクラスタでは、`helm/verify/up.sh` が Floci・検証用の PostgreSQL・Secret・この ConfigMap をまとめて作ります
（[使い捨てクラスタで確かめる](#使い捨てクラスタで確かめる)）。ほかのクラスタでは、リポジトリの root で次を実行します。
Floci は `mukuroji-application` の `audit-pseudonym-key` を読むので、手順 2 の Secret が先に要ります。

```sh
NS=mukuroji
kubectl --namespace "$NS" create configmap floci-ready-hooks --from-file=floci/init/ready.d
kubectl --namespace "$NS" create configmap floci-tables --from-file=floci/init/dynamodb
kubectl --namespace "$NS" apply --filename helm/verify/dependencies.yaml
kubectl --namespace "$NS" rollout status deployment/floci --timeout 300s
kubectl --namespace "$NS" exec deployment/floci -- cat /app/generated/cognito.env /app/generated/services.env > floci-generated.env &&
  sed -E "s/^([A-Z0-9_]+)='(.*)'\$/\1=\2/" floci-generated.env > mukuroji-floci.env &&
  cat helm/verify/server-tables.env >> mukuroji-floci.env &&
  kubectl --namespace "$NS" create configmap mukuroji-floci --from-env-file=mukuroji-floci.env
```

- `helm/verify/dependencies.yaml` は、Service 名 `floci` の Floci と、検証用の PostgreSQL を起動します。どちらもデータを保存せず、
  PostgreSQL の password は公開されています。自分の PostgreSQL を使うときは、このファイルから `postgres` の Deployment と Service を除いて適用します。
  使い捨てでないクラスタでは、自分の PostgreSQL を使ってください。検証用の PostgreSQL を置く場合は、Service `postgres` にも
  この release の API・worker・初期化 Job だけが届くようにします（[今の制約](#今の制約)）。
- ConfigMap の中身は2種類です。`cognito.env` と `services.env` は Floci の準備が終わると書き出され、user pool と client の ID
  （`COGNITO_USER_POOL_ID`、`COGNITO_CLIENT_ID`）、Workspace の ID（`MUKUROJI_WORKSPACE_DIRECTORY_ID`）、3つの queue の URL（`*_QUEUE_URL`）、
  Floci が作る table の名前を持ちます。`helm/verify/server-tables.env` は、初期化 Job が作る table の名前です。
- `kubectl exec` が失敗したときは、ConfigMap を作らずに止まります。Floci の pod が Ready になってからやり直してください。
- Floci の pod が入れ替わると user pool と queue が作り直されるので、ConfigMap も作り直します。`kubectl create configmap` の代わりに
  `kubectl create configmap ... --dry-run=client --output yaml | kubectl apply --filename -` で上書きし、
  [使い捨てクラスタで確かめる](#使い捨てクラスタで確かめる)と同じ順に `helm upgrade` と API・worker の再起動を行います。

### 4. values を書いて導入する

```yaml
image:
  server: { repository: registry.example.com/mukuroji/server, tag: "<tag>" }
  web: { repository: registry.example.com/mukuroji/web, tag: "<tag>" }
publicOrigin: https://mukuroji.example.com
ingress:
  className: traefik
  tlsSecretName: mukuroji-tls
postgres: { existingSecret: mukuroji-postgres }
application: { existingSecret: mukuroji-application }
objectStorage:
  endpoint: https://s3.example.com
  fileBucket: mukuroji-files
  workItemImportBucket: mukuroji-imports
  existingSecret: mukuroji-object-storage
floci: { existingConfigMap: mukuroji-floci }
```

```sh
helm install mukuroji helm/mukuroji --namespace mukuroji --values values.yaml --wait --timeout 10m
```

- 値は `values.schema.json` で検査します。必須の値が空なら、導入の前に失敗します。
- `objectStorage.endpoint` は pod と利用者の browser の両方から届く URL にします。browser は署名付き URL で直接読み書きします。
  storage 側の CORS で `publicOrigin` を許可してください。
- `objectStorage.endpoint` は、検証用の Floci を除き、`https://` の URL にしてください。chart は `http://` の URL も受け付け、
  初期化 Job も TLS を確かめません。`http://` にすると、API と worker が storage と交わす添付と取り込みの入力を、
  経路を見られる相手が読めます。Ingress の TLS は、この経路を守りません。
- 削除した添付を、削除の前に発行した URL から読めなくするのは、storage 側の bucket policy です（[削除した添付を読めなくする](#削除した添付を読めなくする)）。
  chart も初期化 Job も、この policy を設定せず、確かめもしません。
- storage へは常に path-style の URL で接続します。bucket 名を host に置く形（virtual-hosted-style）だけの storage は使えません。
- `objectStorage.region` は storage が署名に求める region で、S3 の client だけが使います。Floci の DynamoDB・Cognito・SQS へは
  `floci.region`（既定の `us-east-1`。Floci の準備が table・user pool・queue を作る region）で接続するので、storage の region を変えても影響しません。
- 大きな request を通す場合は、Ingress controller の本文の上限を `ingress.annotations` で上げます。
- 秘密でない環境変数は `extraEnv` で足せます。`PORT` と、chart が Secret から渡す名前や onprem 用に固定する名前（`MUKUROJI_POSTGRES_URL` など）は
  指定できず、指定すると `extraEnv must not set <名前>` で導入の前に失敗します。storage の接続先（`AWS_ENDPOINT_URL_S3`）も指定できません。
  Web が browser に許可する接続先は `objectStorage.endpoint` から作るので、API だけが別の接続先を使うと、browser の添付の通信が止まるためです。
  接続先は `objectStorage.endpoint` で変えてください。bucket の名前（`FILE_BUCKET_NAME` と `WORK_ITEM_IMPORT_BUCKET_NAME`）も指定できません。
  bucket policy を設定した `objectStorage.fileBucket` と、実際に使う bucket が別になるのを防ぐためです。

#### 削除した添付を読めなくする

添付を削除すると、API はその版に tag `mukuroji-deleted=true` を付け、新しい取得用の URL を出さなくなります。
ただし browser は署名付き URL で storage から直接読むので、削除の前に出した URL（既定で 5 分有効）は API を通りません。
その URL からの取得を断れるのは storage だけです。AWS への deploy では CDK が bucket policy を作りますが、onprem では自分で設定します。
添付ファイル用の bucket（`objectStorage.fileBucket`）に、次と同じ意味の policy を設定してください。
1つ目は tag の付いた版の取得を断り、2つ目は付いた tag の書き換えを、3つ目は tag の削除を断ります。
1つ目と2つ目は CDK が作るものと同じ内容です。

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "DeletedObjectsCannotBeRead",
      "Effect": "Deny",
      "Principal": "*",
      "Action": ["s3:GetObject", "s3:GetObjectVersion"],
      "Resource": "arn:aws:s3:::<fileBucket>/workspaces/*",
      "Condition": { "StringEquals": { "s3:ExistingObjectTag/mukuroji-deleted": "true" } }
    },
    {
      "Sid": "DeletedObjectQuarantineCannotBeRemoved",
      "Effect": "Deny",
      "Principal": "*",
      "Action": ["s3:PutObjectTagging", "s3:PutObjectVersionTagging"],
      "Resource": "arn:aws:s3:::<fileBucket>/workspaces/*",
      "Condition": {
        "StringEquals": { "s3:ExistingObjectTag/mukuroji-deleted": "true" },
        "StringNotEquals": { "s3:RequestObjectTag/mukuroji-deleted": "true" }
      }
    },
    {
      "Sid": "DeletedObjectQuarantineCannotBeDeleted",
      "Effect": "Deny",
      "Principal": "*",
      "Action": ["s3:DeleteObjectTagging", "s3:DeleteObjectVersionTagging"],
      "Resource": "arn:aws:s3:::<fileBucket>/workspaces/*",
      "Condition": { "StringEquals": { "s3:ExistingObjectTag/mukuroji-deleted": "true" } }
    }
  ]
}
```

object storage の認証情報には、添付の版の tag を読み書きする権限も要ります（AWS の `s3:GetObjectTagging`・`s3:GetObjectVersionTagging`・
`s3:PutObjectTagging`・`s3:PutObjectVersionTagging` に当たるもの）。初期化 Job はこの権限を確かめません。
権限が無いと、削除の記録は残るのに版に tag が付かず、policy を設定していても読めるままになります。このとき API の削除は error を返します。
監査 stream を読む worker も同じ tag 付けを試みますが、4回失敗すると dead letter に入り、pod を再起動しても再実行されません（[状態を調べる](#状態を調べる)）。
権限を直した後、その添付の削除を API でもう一度実行してください。削除済みの添付への削除は、tag 付けをやり直します。
削除済みの添付は一覧に出ないので、画面からはやり直せません。対象は、worker の dead letter から次の順に調べます。

1. tag 付けに失敗した監査 event の key を出す。

   ```sql
   select item_keys, error from mukuroji_worker_dead_letters where consumer = 'audit-projection' order by failed_at;
   ```

2. その key で監査 event を読む。table の名前は、ConfigMap `mukuroji-floci` の `AUDIT_EVENTS_TABLE_NAME` です。
   `eventType` が `file.deleted` のものが対象で、`issueId` があれば Work Item の添付、無ければ Project の添付です。

   ```sh
   kubectl --namespace mukuroji exec deployment/floci -- aws dynamodb get-item --consistent-read \
     --table-name '<AUDIT_EVENTS_TABLE_NAME の値>' --key '<item_keys の値>' --output json \
     --query 'Item.{eventType:eventType.S,teamId:metadata.M.teamId.S,issueId:metadata.M.issueId.S,projectId:metadata.M.projectId.S,fileId:metadata.M.fileId.S}'
   ```

3. その添付を削除できる member（添付した本人か、添付を管理できる member）の access token で、削除をもう一度呼ぶ。
   token は、その member がサインインした browser の開発者ツールで、`/api/` への request の `Authorization` header から写せます。
   成功すると `204` を返します。

   ```sh
   # Work Item の添付
   curl --request DELETE --header 'Authorization: Bearer <access token>' \
     'https://mukuroji.example.com/api/teams/<teamId>/issues/<issueId>/files/<fileId>'
   # Project の添付
   curl --request DELETE --header 'Authorization: Bearer <access token>' \
     'https://mukuroji.example.com/api/teams/<teamId>/projects/<projectId>/files/<fileId>'
   ```

object の tag を条件にした拒否に対応しない storage では、この policy を設定できません。その場合、削除した添付は、
削除の前に出した URL の期限が切れるまで読めます。この policy が S3 互換の storage で効くことは、まだ確かめていません。

#### 削除した添付の版を消す期限

添付を削除しても、mukuroji はその版を storage から消しません。tag `mukuroji-deleted=true` を付け、delete marker を作って
古い版（noncurrent）にするだけです。版を消すのは bucket の lifecycle です。上の policy は読めなくするだけで、版は消しません。
AWS への deploy では CDK が設定します。onprem では、添付ファイル用の bucket（`objectStorage.fileBucket`）に次と同じ lifecycle を設定してください。
chart は設定せず、初期化 Job も確かめません。設定しないと、削除した添付の版が storage に残り続けます。

- 古い版（noncurrent）を、古い版になってから 30 日で削除する。30 日は AWS への deploy の既定で、削除した添付を消すまでの日数です。
- tag `mukuroji-deleted=true` の付いた今の版を、1 日で期限切れにする。delete marker を作れなかった削除を、ここで古い版にします。
- 版が残っていない delete marker を削除する。
- 途中で止まった multipart upload を 1 日で中止する。

期限切れにした今の版は古い版になり、消えるのはそこから 30 日後です。

**tag `mukuroji-upload=pending` の版を期限切れにする rule は、onprem では設定しないでください。** CDK は AWS への deploy にこの rule も作りますが、
onprem では添付済みの版も消します。mukuroji が tag を `mukuroji-upload=completed` に書き換えるのは、malware 検査の判定が付いた版だけです。
onprem では検査が動かないので、添付済みの版にも `pending` が残り、この rule があると 7 日で期限切れになって 30 日後に消えます。
自分で判定の tag を付ける場合も同じです。onprem で mukuroji が書き換えるのは、判定が付いた後に API がその添付を読んだときで、それまでは `pending` のままです。
AWS への deploy では、GuardDuty の検査結果の event を受けた job が書き換えます（[ADR 0163](adr/0163-settle-upload-tag-on-scan-result-event.md)）。onprem にはこの event がありません。
この rule を設定しないので、upload した後で添付として確定しなかった版は storage に残ります。tag では添付済みの版と区別できません。

object の tag を条件にした lifecycle に対応しない storage では、2つ目を設定できず、delete marker を作れなかった削除の版が今の版のまま残ります。
その場合は、tag `mukuroji-deleted=true` の付いた今の版のうち、置いてから 1 日を過ぎたものを、storage の側で定期的に古い版にしてください。
版の ID を指定せずに object を削除すると、delete marker ができて古い版になります。版の ID を指定して削除すると、30 日を待たずにその場で消えます。
lifecycle に対応しない storage では、これに加えて、古い版になってから 30 日を過ぎた版を、版の ID を指定して storage の側で定期的に削除します。
この lifecycle が S3 互換の storage で効くことは、まだ確かめていません。

#### 添付の取得と malware 検査の判定

onprem では malware 検査が動かないので、添付した版には検査の判定の tag（`GuardDutyMalwareScanStatus`）が付きません。
API は、この tag が `NO_THREATS_FOUND` の版にだけ取得用の URL を出します。tag の無い版は検査中のままで、取得は `423`（`FileScanPending`）になります。
chart は判定の tag を付ける仕組みを持ちません。

自分で検査する仕組みを置いて判定の tag を付ける場合は、判定を付ける主体の認証情報を、mukuroji に渡す object storage の認証情報と分けてください。
mukuroji の認証情報は、削除のために版の tag を書けます。storage がそれを判定の tag について断らないと、その認証情報を持つ主体は、
検査していない版を取得できる状態にできます。API は判定の tag を読みますが、誰が付けたかは確かめません。
AWS への deploy では CDK が bucket policy で断ります。onprem では、上の policy に、次と同じ意味の statement を足してください。
1つ目は判定の tag を付けた upload を、2つ目は判定の無い版に判定を付けることを、3つ目は付いた判定を変えることを、検査する主体以外に断ります。
mukuroji が削除や upload の完了で tag を書くときは、付いている判定をそのまま残すので、この statement に断られません。

```json
[
  {
    "Sid": "OnlyScannerCanUploadScanStatus",
    "Effect": "Deny",
    "Principal": "*",
    "Action": "s3:PutObject",
    "Resource": "arn:aws:s3:::<fileBucket>/workspaces/*",
    "Condition": {
      "ArnNotEquals": { "aws:PrincipalArn": "<検査する主体の ARN>" },
      "ForAnyValue:StringEquals": { "s3:RequestObjectTagKeys": "GuardDutyMalwareScanStatus" }
    }
  },
  {
    "Sid": "OnlyScannerCanSetScanStatus",
    "Effect": "Deny",
    "Principal": "*",
    "Action": ["s3:PutObjectTagging", "s3:PutObjectVersionTagging"],
    "Resource": "arn:aws:s3:::<fileBucket>/workspaces/*",
    "Condition": {
      "ArnNotEquals": { "aws:PrincipalArn": "<検査する主体の ARN>" },
      "Null": {
        "s3:ExistingObjectTag/GuardDutyMalwareScanStatus": "true",
        "s3:RequestObjectTag/GuardDutyMalwareScanStatus": "false"
      }
    }
  },
  {
    "Sid": "ScanStatusCannotBeChanged",
    "Effect": "Deny",
    "Principal": "*",
    "Action": ["s3:PutObjectTagging", "s3:PutObjectVersionTagging"],
    "Resource": "arn:aws:s3:::<fileBucket>/workspaces/*",
    "Condition": {
      "ArnNotEquals": { "aws:PrincipalArn": "<検査する主体の ARN>" },
      "Null": { "s3:ExistingObjectTag/GuardDutyMalwareScanStatus": "false" },
      "StringNotEquals": {
        "s3:RequestObjectTag/GuardDutyMalwareScanStatus": "${s3:ExistingObjectTag/GuardDutyMalwareScanStatus}"
      }
    }
  }
]
```

この3つは CDK が作る `OnlyGuardDutyCanUploadScanStatus`・`OnlyGuardDutyCanSetScanStatus`・`GuardDutyScanStatusCannotBeChanged` と同じ条件で、
検査する主体だけを置き換えています。主体の書き方（`aws:PrincipalArn`）は storage によって違います。
判定の tag を自分で付けて取得できることと、この statement が S3 互換の storage で効くことは、この構成ではまだ確かめていません。

#### 取り込みの入力の期限

Work Item の取り込みは、入力を取り込み用の bucket の `work-item-imports/` の下に置き、取り込みが終わると（完了・失敗・取り消しのどれでも）
その版を削除します。削除に失敗しても、mukuroji は知らせず、やり直しません。残った版を消すのは bucket の lifecycle です。
AWS への deploy では CDK が設定します。onprem では、取り込み用の bucket に次と同じ lifecycle を設定してください。
chart は設定せず、初期化 Job も確かめません。

- 今の版を、置いてから 15 日で期限切れにする。versioning が有効なので、版は消えずに古い版（noncurrent）になり、delete marker が付く。
- 古い版（noncurrent）を、古い版になってから 15 日で削除する。
- 版が残っていない delete marker を削除する。
- 途中で止まった multipart upload を 1 日で中止する。

2つの期限は続けて数えるので、削除に失敗した入力は、置いてから 30 日ほど storage に残ります。15 日で全ての版が消えるわけではありません。
storage が lifecycle を処理する時刻によっては、さらに延びます。

今の版と古い版のどちらの日数も、15 日より短くしないでください。mukuroji は、入力が 15 日残るものとして取り込みのやり直しを扱います。
mukuroji が同じ入力を置き直すと、先の取り込みが使う版が古い版になることがあるので、古い版を先に消すと、やり直しに使う入力が無くなります。
lifecycle に対応しない storage では、削除に失敗した入力が残り続けます。`work-item-imports/` の下の 15 日より古い版を、
storage の側で定期的に削除してください。この lifecycle が S3 互換の storage で効くことは、まだ確かめていません。

## 更新

1. 復元点を用意する。後で戻せるかどうかはこれで決まります。PostgreSQL の backup に加えて、DynamoDB の代わり（今は Floci）と S3 も
   同じ時点へ戻せるようにします。互換を切る schema の変更から戻すときは、3つを同じ時点に揃える必要があるためです（[rollback](#rollback)）。
   backup を取る手順はまだ用意していません（#949）。検証用の Floci（`helm/verify/dependencies.yaml`）はデータを保存しないので、復元点を作れません。
2. 新しい image を registry に置き、values の `image.server` と `image.web` を変える。`digest` を設定している場合は、digest も新しい image のものに
   変えるか、空にします。chart は digest を tag より優先するので、tag だけを変えても古い image のまま動きます。
3. 更新する。

   ```sh
   helm upgrade mukuroji helm/mukuroji --namespace mukuroji --values values.yaml --wait --timeout 10m
   ```

初期化 Job が先に動き、次の順に進みます。

1. worker の schema の互換性、2つの bucket があり versioning が `Enabled` であること、queue、user pool の client を確かめる
2. Floci に足りない table を作り、設定にある全ての table と、監査 table の変更 stream があることを確かめる
3. worker の schema を更新する

確認で失敗した場合、schema は変わりません。Job が失敗すれば pod は入れ替わらず、動いている pod はそのまま残ります。
理由は `kubectl --namespace mukuroji logs job/mukuroji-initialization` で読めます。

古い版との互換を切る schema の変更は、指定がなければ適用しません。Job は schema を、API と worker の pod を入れ替える前に確定します。
その間も古い pod は動いていて、新しい pod が起動に失敗しても、古い版はその schema では動けず、rollback も断られるためです。
Job が `ends support for releases older than schema version N` で止まったら、次の順に確かめてから、その1回だけ許可を付けて更新します。
N は、まだ適用していない変更を全て適用した後の値です。変更が複数あっても、Job はまとめて確定します。

1. 動いている worker の pod それぞれについて、その版の schema の版を確かめる。worker は起動時の log `worker.started` に `schemaVersion` を出します。
   `mukuroji_worker_schema` の `max(version)` は使えません。前の更新が Job の確定の後、pod の入れ替えの前に失敗していると、
   table の版だけが進み、古い版の pod が動いたままになるためです。

   ```sh
   kubectl --namespace mukuroji get pods --selector app.kubernetes.io/component=worker \
     --output custom-columns=NAME:.metadata.name,IMAGE:.spec.containers[0].image
   kubectl --namespace mukuroji logs <pod> | grep '"worker.started"'
   ```

2. `schemaVersion` が N 以上の pod だけなら、止めなくてよい。N より小さい pod がある、または log が残っておらず確かめられないなら、
   先に API と worker を止める（[rollback](#rollback) の手順 1 と同じ command）。
3. 確定した後に新しい pod が起動しなかった場合の戻し方を決めておく。schema は戻らないので、`helm rollback` で古い版へは戻せません。
   戻し方は、schema の版が N 以上の版で直して更新するか、更新前の backup から復元して戻す（[rollback](#rollback) の「動けない版へ戻す手順」。
   backup 以降の書き込みは失われます）かのどちらかです。Job が schema を確定した後で失敗した場合も同じです。Helm は Deployment を変えませんが、
   古い版の worker は、止めた後や再起動の後には起動できません。API と worker の数を手で戻しても、動くのは API だけです。

```sh
helm upgrade mukuroji helm/mukuroji --namespace mukuroji --values values.yaml --set initialization.allowIncompatibleSchema=true --wait --timeout 10m
```

`values.yaml` には書かないでください。書くと、次の更新でも確かめずに適用します。同じ理由で、`extraEnv` に `MUKUROJI_ONPREM_ALLOW_INCOMPATIBLE_SCHEMA` を書くこともできません。
Floci の ConfigMap に同じ名前を書いても効きません。Job にはこの値を、許可しないときも `false` として必ず渡します。
今の schema は1版だけなので、この確認が働く更新はまだありません。
Job は、S3 への書き込み権限、storage の CORS、削除した添付を読めなくする bucket policy、利用者の browser から storage に届くかは確かめません。
object storage の認証情報には、bucket の versioning の設定を読む権限（AWS の `s3:GetBucketVersioning` に当たるもの）も要ります。

### 添付の bucket と storage は替えない

添付がある release では、`objectStorage.fileBucket` と、`objectStorage.endpoint` の先にある storage そのものを替えないでください。
mukuroji は添付の版ごとに object の key と版の ID（VersionId）を保存していて、添付を別の bucket や storage へ移す機能はありません。
初期化 Job は bucket があることと versioning だけを確かめ、保存済みの版が替えた先にあるかは確かめないので、この更新を止めません。

替えた先に同じ key と同じ版の ID の object が無いと、次のようになります。

- 既存の添付は読めません。
- 既存の添付を削除しても、前の storage に残った版には `mukuroji-deleted=true` が付きません。API と worker は今の bucket だけを見て、
  そこに版が無ければ隔離は済んだものとして扱うためです。前の storage に残った object は、mukuroji からは隔離も削除もできません。
  前の storage の側で、読めないようにするか削除してください。

同じ storage の URL だけが変わる場合（`objectStorage.endpoint` の変更）は、key と版の ID が変わらないので当てはまりません。
版の ID を保ったまま複製した先（S3 の replication など）へ替えることは、確かめていません。

### 取り込み用の bucket と storage を替える前に

Work Item の取り込みは、受け付けた入力を `objectStorage.workItemImportBucket` に置き、その bucket の名前、key、版の ID を取り込みごとに保存します。
worker は、保存した bucket の名前が今の設定と違う入力を読みません。名前が同じでも、今の接続先に同じ key と版が無ければ読めません。
このため、終わっていない取り込み（状態が `queued`・`running`）を残したまま次のどちらかをすると、その取り込みは完了しません。

- `objectStorage.workItemImportBucket` を替える。取り込みは失敗（`failed`）になります。
- `objectStorage.endpoint` の先を別の storage に替える。bucket の名前が同じでも、入力を読めないので取り込みは終わりません。

どちらの場合も、前の bucket に残った入力は mukuroji から削除できません。初期化 Job は新しい bucket があることと versioning だけを確かめるので、
この更新を止めません。添付の bucket を替えなくても起きます。同じ storage の URL だけが変わる場合は当てはまりません。

替えるときは、次の順にします。

1. 利用者に、作業のあいだ画面と API が使えないことを知らせる。
2. API を止めて、新しい取り込みを受け付けないようにする。worker は動かしたままにして、始まっている取り込みを進めさせます。
   API は、入力を bucket に置いた後で取り込みの行を作ります。受付中の request が残っているうちに手順 3 を調べると、
   その取り込みを見落とすので、API の pod が無くなるまで待ちます（release 名が `mukuroji` のとき下のとおり）。

   ```sh
   kubectl --namespace mukuroji scale deployment/mukuroji-api --replicas 0
   kubectl --namespace mukuroji wait --for=delete pod --selector 'app.kubernetes.io/instance=mukuroji,app.kubernetes.io/component=api' --timeout 6m
   ```

3. 終わっていない取り込みが無くなるのを待つ。画面（**設定** → **Workspace 管理** → **API と外部連携** の **Import / Export**）には
   最新の取り込み1件しか出ないので、全ての Workspace の分を次の command で調べます。table の名前は、ConfigMap `mukuroji-floci` の
   `DEVELOPER_PLATFORM_TABLE_NAME` です。結果が `[]` なら、終わっていない取り込みはありません。

   ```sh
   kubectl --namespace mukuroji exec deployment/floci -- aws dynamodb scan --consistent-read \
     --table-name '<DEVELOPER_PLATFORM_TABLE_NAME の値>' \
     --filter-expression 'entryType = :type AND (#status = :queued OR #status = :running)' \
     --expression-attribute-names '{"#status":"status"}' \
     --expression-attribute-values '{":type":{"S":"work-item-import-execution"},":queued":{"S":"queued"},":running":{"S":"running"}}' \
     --output json --query 'Items[].{workspaceId:workspaceId.S,jobId:jobId.S,status:status.S}'
   ```

   `queued` の取り込みは、worker が queue から受け取ると `running` に変わります。API は取り込みの行を作った後で queue に入れるので、
   queue に入れるのに失敗した取り込みは `queued` のまま残り、待っても進みません。queue の2つの数がどちらも `0` なのに `queued` が残るときが
   これです。API を止めている間は利用者が送り直せないので、scan で出た `workspaceId` と `jobId` で、API が送るのと同じ message を送ります。
   worker が受け取って取り込みを進めます。queue の URL は、同じ ConfigMap の `WORK_ITEM_IMPORT_QUEUE_URL` です。
   処理の途中で worker の process が止まった取り込みは `running` のまま残り、message は 40 分のあいだ隠れた数に入っています
   （[複数の worker pod](#複数の-worker-pod)）。待てば別の worker が続きから進めます。
   queue の2つの数がどちらも `0` なのに `running` が残るときは、queue の message が無くなった取り込みです
   （Floci の pod が入れ替わって queue が作り直された、5回受信されて dead letter queue へ移った、など）。これは待っても進みません。
   最後に進んでから 20 分たった後に、同じ message を送ると続きから進みます。

   ```sh
   kubectl --namespace mukuroji exec deployment/floci -- aws sqs get-queue-attributes --endpoint-url http://localhost:4566 \
     --queue-url '<WORK_ITEM_IMPORT_QUEUE_URL の値>' \
     --attribute-names ApproximateNumberOfMessages ApproximateNumberOfMessagesNotVisible
   kubectl --namespace mukuroji exec deployment/floci -- aws sqs send-message --endpoint-url http://localhost:4566 \
     --queue-url '<WORK_ITEM_IMPORT_QUEUE_URL の値>' \
     --message-body '{"workspaceId":"<workspaceId>","jobId":"<jobId>"}'
   ```

4. worker も止める。更新の途中は、古い設定の worker と新しい設定の API が同時に動くことがあります。新しい bucket に受け付けた取り込みを
   古い設定の worker が受け取ると、その取り込みは失敗することがあります。

   ```sh
   kubectl --namespace mukuroji scale deployment/mukuroji-worker --replicas 0
   kubectl --namespace mukuroji wait --for=delete pod --selector 'app.kubernetes.io/instance=mukuroji,app.kubernetes.io/component=worker' --timeout 17m
   ```

5. `objectStorage.workItemImportBucket` か `objectStorage.endpoint` を替えて更新する。`helm upgrade` は、止めた API と worker の数を
   values の値に戻します。更新の後に `kubectl --namespace mukuroji get deployments` で確かめます。

   初期化 Job が失敗すると、Helm は Deployment を変えないので、API と worker は止まったままです。原因を直してもう一度更新するか、
   やめるときは今の設定のまま数を戻します。数は values の `api.replicas` と `worker.replicas` です（下は既定の `2` のとき）。

   ```sh
   kubectl --namespace mukuroji scale deployment/mukuroji-api --replicas 2
   kubectl --namespace mukuroji scale deployment/mukuroji-worker --replicas 2
   kubectl --namespace mukuroji get deployments
   ```

6. 前の bucket に入力が残っていれば、前の bucket の側で削除する。失敗した取り込みは、新しい bucket でやり直してもらう。

**rollback で前の bucket や storage に戻すときも同じです。** 更新の後に始まった取り込みは新しい bucket を指しているので、
手順 1〜4 を済ませてから `helm rollback` を実行します。初期化 Job は、終わっていない取り込みがあっても rollback を止めません。
rollback が初期化 Job で失敗したときも、API と worker は止まったままです。手順 5 の command で数を戻します。
新しい版が動かず待てないときは、終わっていない取り込みは戻した後に失敗するか終わらないままになります。利用者にやり直してもらい、
新しい bucket に残った入力は新しい bucket の側で削除します。

### 更新中の画面

**更新と rollback のたびに、Web が短い間止まります。** Web の image には自分の版のファイルだけが入っているので、
新旧の pod が並ぶと、新しい版の HTML を受け取った browser が、古い pod に新しいファイルを求めて 404 になり、画面が開けません。
これを避けるため、古い Web の pod を全て止めてから新しい pod を起動します（Deployment の `Recreate`）。利用者の少ない時間に更新してください。
止まる時間は、使い捨ての kind クラスタで 5〜7 秒でした。image の取得や pod の起動に時間がかかると、その分延びます。

- 止まっている間に開いた、または再読み込みした画面には、Ingress controller のエラー（Traefik では 503）が出ます。
  PWA のオフライン画面は通信そのものができないときだけ出るので、この間は出ません。再読み込みで直ります。
  `helm upgrade --wait` が終わった直後も、Ingress controller が新しい pod に気づくまで少しの間 503 が残ることがあります。
- 新しい Web の pod が起動できないと（image を取得できないなど）、Web は止まったままです。`helm rollback` で戻します。
- image を変えず、chart の版か `objectStorage.endpoint` だけを変えたときも、Web の pod は入れ替わります。
- `objectStorage.endpoint` を別の origin に変える更新では、API が署名付き URL の接続先を替える時と、Web が browser に許可する接続先を替える時が
  そろいません。API は1つずつ入れ替わり、Web は別に入れ替わるためです。更新が終わるまでは、新しい画面が古い API から前の接続先の URL を受け取り、
  添付の送受信が browser に止められることがあります。更新の前から開いたままの画面は、前の接続先だけを許可したままなので、更新の後も
  再読み込みするまで添付の送受信が止められます。image の版が同じなら、版が違うという知らせは出ません。
  利用者には、更新が終わった後に再読み込みするよう知らせてください。
- API は止めずに1つずつ入れ替えるので、少しの間、新旧の API が並び、Web と API の版も違うことがあります。
  開いたままの画面は、読み込み時、画面へ戻った時、10 分ごとに版を比べ、違えば「画面とサーバーのバージョンが異なります」と再読み込みを勧めます。
- 開いたままの画面は、まだ開いていないページへ移ると、古い版のファイルが無くエラー画面になることがあります。再読み込みで直ります。
  入力中の内容は再読み込みで消えることがあるので、利用者には更新の前に保存するよう知らせてください。
- PWA が cache するのは、一度読んだ版付きのファイルとオフライン画面だけです。HTML は cache しないので、再読み込みすれば新しい版になります。

更新や rollback の間、HTML とその中の全ての script・stylesheet が同じ版でそろうことは、次の script で確かめられます。
引数の `2` は、版が異なる2つの build を見るまで合格にしないという意味です。止まっていた時間も表示します。
HTML は届いたのに、その中のファイルに Web が答えなかった読み込みは `interrupted` に数え、届いた HTML の版を覚えます。
Web が答えなかったとは、接続できない、`5xx` が返る、または Web の pod が無く Ingress だけが答えた（応答に `Content-Security-Policy` header が無い）場合です。
Web が `404` など `200` 以外で答えた場合と、種類の違う内容を返した場合は `interrupted` ではありません。どの版のファイルでも、
下の条件に関係なく不合格にします（結果の `broken` に出ます）。`interrupted` のうち、更新中の停止として扱うのは次の2つだけです。

- 次に全てのファイルが届いた読み込みが、別の版だった。
- 届いた HTML が、直前まで全てのファイルが届いていた版のもので、その後に Web が止まった（その版が止まっていく途中）。

どちらでもなく、次に全てのファイルが届いた読み込みが同じ版だった場合は、その版の画面を開けない時間があったことになるので、不合格にします。
立ち上がってくる版の HTML が届いたのにファイルが届かなかった場合は、その後にもう一度止まっても、次にその版が全て届けば不合格です。
止まったまま、またはファイルが届かないまま監視が終わった場合も、不合格にします（結果の `unrecovered` に最初の失敗が出ます）。
全てのファイルが届く読み込みに戻るまで見届けられるよう、秒数は更新にかかる時間より長くしてください。

```sh
bun scripts/check-web-release-assets.ts https://mukuroji.example.com 2 180
```

Floci の ConfigMap の中身だけを変えたときは pod が自動では入れ替わりません。API と worker を再起動します（Web は使いません）。

```sh
kubectl --namespace mukuroji rollout restart deployment/mukuroji-api deployment/mukuroji-worker
```

### Secret の値を変える

Secret の中身だけを変えたときも pod は自動では入れ替わりません。ただし `rollout restart` は使わないでください。API は1つずつ入れ替わるので、
新旧の値の pod がしばらく並びます。その間に古い pod で登録した Webhook・Connector・外部 AI の認証情報は、登録に成功しても新しい pod では復号できません。
照合や署名に使う値でも、pod によって結果が変わります。次の順に行います。

1. API と worker を全て止める（[rollback](#rollback) の手順 1 と同じ command）。Web は Secret を使わないので動かしたままでよい。
   止まっている間、画面は API のエラーを表示します。
2. Secret を変える。
3. `helm upgrade`（[更新](#更新)の手順 3 と同じ command）を実行する。初期化 Job が新しい値の形を確かめ、止めた API と worker の数も values の値に戻ります。

変える前に保存された値がどうなるかは、[Secret を作る](#2-secret-を作る)の表の「後から変えると」のとおりです。

## rollback

```sh
helm history mukuroji --namespace mukuroji
helm rollback mukuroji <revision> --namespace mukuroji --wait --timeout 10m
```

rollback でも Web は[更新中の画面](#更新中の画面)と同じように短い間止まります。

戻し先の revision で取り込み用の bucket か storage が今と違うときは、先に
[取り込み用の bucket と storage を替える前に](#取り込み用の-bucket-と-storage-を替える前に)の手順 1〜4 を行います。
その後の rollback が失敗すると API と worker は止まったままなので、同じ節の手順 5 の command で数を戻します。

rollback は image と設定を戻しますが、**PostgreSQL の schema とデータは戻しません**。戻し先の image の初期化 Job が、
今の schema で動けるかを先に確かめます。

| 状況 | 結果 | すること |
| --- | --- | --- |
| schema が変わっていない、または互換のある変更だけ | そのまま戻る | なし |
| 戻し先が今の schema で動けない | 初期化 Job が `needs a release with schema version N or later` で失敗し、動いている pod はそのまま残る | 新しい版で直して更新する。どうしても戻すなら下の手順 |

動けない版へ戻す手順（backup 以降の書き込みは失われます）:

1. API と worker だけを止める。名前は `kubectl --namespace mukuroji get deployments` で確かめられます（release 名が `mukuroji` のとき下のとおり）。

   ```sh
   kubectl --namespace mukuroji scale deployment/mukuroji-api deployment/mukuroji-worker --replicas 0
   kubectl --namespace mukuroji wait --for=delete pod --selector 'app.kubernetes.io/instance=mukuroji,app.kubernetes.io/component in (api,worker)' --timeout 17m
   ```

2. 初期化 Job が残っていれば消す。Helm の待機が途中で終わっても、Job は動き続けることがあります。残したまま復元すると、
   復元した database に Job がもう一度 schema の変更を確定し、手順 4 の rollback がまた断られます。
   下の command は Job の pod が消えるまで待ちます。確定する前に止まった変更は、database に残りません。

   ```sh
   kubectl --namespace mukuroji delete job/mukuroji-initialization --cascade=foreground --ignore-not-found --timeout 6m
   ```

3. 更新前に取った backup から PostgreSQL を復元する。DynamoDB の代わり（今は Floci）と S3 のデータも、同じ時点に揃える。
4. `helm rollback mukuroji <revision> --namespace mukuroji --wait --timeout 10m` を実行する。
   止めた API と worker の数も、その revision の値に戻ります。

Helm の `--timeout` が Job の失敗より先に来ると、release は `pending-rollback`（更新なら `pending-upgrade`）のまま残り、
次の `helm upgrade` が `another operation is in progress` で断られます。動いている revision を指定して
`helm rollback mukuroji <動いている revision>` を実行すると解消します。

互換を切る schema の変更を許可した更新が、Job の確定の後に pending のまま残った場合は、この rollback も断られます。
動いている revision が今の schema で動けず、その image の初期化 Job が失敗するためです。次のどちらかで進めます。

- schema の版が足りる版で先へ進む: 初期化 Job を動かさずに pending だけを解き、すぐに更新します。

  ```sh
  helm rollback mukuroji <動いている revision> --namespace mukuroji --no-hooks
  helm upgrade mukuroji helm/mukuroji --namespace mukuroji --values values.yaml --wait --timeout 10m
  ```

  1行目は `--wait` を付けません。Deployment が古い image に戻り、その worker は `needs a release with schema version N or later` で起動に失敗し続けます。
  schema の版を読んだ時点で止まり、lock・読み取り位置・dead letter には触れないので、データは壊れません。API は worker の table を使わないので、古い版のまま動きます。
  2行目の `values.yaml` には、schema の版が N 以上の image を指定します。
  `--no-hooks` は確認を飛ばすので、この場合のほかには使わないでください。

  この更新で取り込み用の bucket か storage も替えていたときは、1行目で古い設定の API が戻り、前の bucket に取り込みを受け付けます。
  1行目のすぐ後に、[取り込み用の bucket と storage を替える前に](#取り込み用の-bucket-と-storage-を替える前に)の手順 2 の command で API を止め、
  それから 2行目を実行してください。2行目が API の数を戻します。止めるまでの間に受け付けた取り込みは、更新の後に失敗することがあります。
  利用者にやり直してもらい、前の bucket に残った入力は、その bucket の側で削除します。
- backup へ戻す: 上の「動けない版へ戻す手順」を行います。PostgreSQL を復元した後は、手順 4 の rollback が通り、pending も解けます。

## 運用

### 複数の worker pod

- 定期処理と stream は、PostgreSQL の lock を持つ pod だけが動かします。
- 通常の停止では lock をすぐ返します。pod が強制終了した場合は、lock が切れる 30 秒ほど後に別の pod が続けます。
- 処理の途中で止まると、同じ処理や record をもう一度実行することがあります。通知と Automation は event ごとに一度だけ記録するので、画面には重ねて出ません。
  Webhook など外部への送信は、同じものが2回届くことがあります。
  途中で止まった Automation は、5〜6 分ほど後に続きから実行されます。終わった action は繰り返しません。
- Work Item の取り込みは、途中で止まると 40 分ほど後に続きから進みます。worker は取り込み1件を、queue の message 1件につき最長 15 分ずつ進めます。
  その途中で process が止まると（node の障害、メモリ不足、下の項目の終了）、message は 40 分のあいだ queue で隠れたままになり、
  その後で別の worker に渡ります。取り込みの lock（最後に進めてから 20 分）が残っているうちに渡ると、受け取った worker は
  何もせずに message を消すので、隠す時間を、message 1件の制限時間（15 分）と lock（20 分）を足した時間より長くしています。
  worker は受信のときにこの時間を指定するので、その後の延長が全て失敗していても、隠す時間が切れて message が戻るのは lock が切れた後です。
  これは隠す時間が切れて戻る場合の話で、queue が隠している間に同じ message をもう一度渡すこと（標準の queue では起こりえます）までは防ぎません。
  もう一度渡された message は lock が残っているので消され、その後に元の process が止まった取り込みは、
  下の「message そのものが失われた取り込み」と同じく、自動では続きません。
  通常の停止では、worker は処理中の message が終わるまで待ちます。待つ時間は `worker.terminationGracePeriodSeconds`（既定で 960 秒）で、
  既定より短くしないでください。停止の合図の時点で始まっていた受信（最長 20 秒）が message を返すと、worker はその message も
  最長 15 分かけて処理してから止まるので、15 分ちょうどでは足りません。短くすると、更新のたびに処理中の取り込みが 40 分ほど遅れます。
  queue の message そのものが失われた取り込み（Floci の pod が入れ替わって queue が作り直されたときなど）は、自動では続きません。
  [取り込み用の bucket と storage を替える前に](#取り込み用の-bucket-と-storage-を替える前に)の手順 3 の command で
  `running` のまま残った取り込みを探し、同じ message を送り直します。
- lock を失う、処理が制限時間を超える、または stream が作り直されると、process は自分で終了し Kubernetes が起動し直します。
  同じ process が進めていたほかの処理もそこで止まります。取り込みは、上のとおり 40 分ほど後に続きから進みます。
- worker が全て止まっていた間の定期処理は、再開後に1回だけ実行します。
- 実行を止める設定（`extraEnv` の `MUKUROJI_LOCAL_RUNTIME_CONTROL_MODE` が `disabled` か `read-only`）の間、worker は queue から受信しません。
  message は queue に残り、設定を戻すと処理されます。受信だけを繰り返して dead letter queue へ移ることはありません。

### 状態を調べる

worker の log は1行ごとの JSON で、`event` が `worker.` で始まります。`"level":"error"` を監視してください。

```sql
-- 今どの pod が何を動かしているか
select name, holder, expires_at from mukuroji_worker_leases where expires_at > now();
-- 定期処理の最後の結果
select name, to_timestamp(slot * 60) as slot, finished_at, error from mukuroji_worker_schedule_runs order by name;
-- 4回失敗して飛ばした stream の record
select consumer, sequence_number, event_id, item_keys, error, failed_at from mukuroji_worker_dead_letters order by failed_at;
```

dead letter は自動では再実行しません。`error` の原因を直し、`item_keys` の監査 event をもとに結果を確かめてください。
`item_keys` から監査 event を読む方法と、添付の削除をやり直す手順は[削除した添付を読めなくする](#削除した添付を読めなくする)にあります。
`worker.stream.gap` の log は、worker が 24 時間以上止まり、stream から消えた record があることを示します。

## 今の制約

| 項目 | 今の状態 | 解消する Issue |
| --- | --- | --- |
| サインイン | Floci の Cognito を使う。SSO と SCIM は使えない | #946 |
| DynamoDB と変更 stream | Floci に置く。PostgreSQL の互換層はまだ全 table に対応しない | #947 |
| SQS、メール、Realtime、KMS など | Floci を使うか、動かない | #948 |
| image の公開、CI での chart の検査、backup の手順 | なし | #949 |

ほかの制約:

- `NODE_ENV=production` では動きません。本番の設定は Floci の接続先を拒否するためです。
- Floci の Service 名は `floci` に限られます。検証用の Floci はデータを保存せず、再起動で全て消えます。
- 画面の Realtime 更新は動きません。再読み込みで反映されます。
- 接続元の IP address を区別しません。IP ごとの試行制限は全利用者で共有され、監査ログにも IP address は残りません。
- tenant の停止・削除などの lifecycle 操作は無効です。
- Google Calendar と Outlook の接続は、認証情報を暗号化する KMS の鍵が無いので使えません（#948）。
- Webhook・Connector・外部 AI の認証情報は、KMS ではなく Secret の鍵で暗号化します。鍵の交換に合わせて保存済みの値を暗号化し直す機能はありません（#948）。
- 検証用の構成（`helm/verify`）は、削除した添付を読めなくする bucket policy を設定しません。削除した添付は、削除の前に出した URL の期限
  （既定で 5 分）まで読めます。自分の storage を使うときの設定は[削除した添付を読めなくする](#削除した添付を読めなくする)にあります。
- ファイルの malware 検査は動きません。添付した版は検査中のままで、取得は `423`（`FileScanPending`）になります。自分で判定の tag を付ける場合に
  storage へ設定することは[添付の取得と malware 検査の判定](#添付の取得と-malware-検査の判定)にあります。
- Floci は request を認証しません。Floci の Service に届く主体は、全ての table と queue を読み書きでき、API と worker はその内容を正しいものとして扱います。
  たとえば添付の行を削除済みに書き換えて監査 event を足すと、worker は object storage の認証情報で、その版に `mukuroji-deleted=true` を付けます。
  tag を外せなくする policy を設定した storage では、storage の管理者が policy を一度外して tag を消すまで、その版は読めません。
  [削除した添付の版を消す期限](#削除した添付の版を消す期限)の lifecycle を設定した storage では、tag の付いた版は 1 日で期限切れになり、
  その 30 日後に消えます。消えた版は戻せません。
  chart と `helm/verify` は NetworkPolicy を作りません。Floci へは、この release の API・worker・初期化 Job だけが届くようにし、
  残したい data を持つ bucket をこの構成につながないでください。
- 検証用の PostgreSQL（`helm/verify/dependencies.yaml`）は password が公開されています。その Service に届く主体は、worker の lock・読み取り位置・
  dead letter を読み書きできます。worker の lock は worker どうしの競合を防ぐもので、database に直接書く主体は防ぎません。
  使い捨てでないクラスタでは自分の PostgreSQL を指定し、検証用のものを置くなら Floci と同じように届く主体を絞ってください。
- 添付を別の bucket や storage へ移す機能はありません。添付がある release では替えないでください
  （[添付の bucket と storage は替えない](#添付の-bucket-と-storage-は替えない)）。
- 取り込み用の bucket や storage は、終わっていない取り込みを残したまま替えると、その取り込みが完了しません
  （[取り込み用の bucket と storage を替える前に](#取り込み用の-bucket-と-storage-を替える前に)）。
- 初期化 Job は、API と同じ Secret と object storage の認証情報を受け取ります。Job 専用に権限を絞った認証情報は指定できません（理由は ADR 0162）。

まだ確かめていないこと:

- SQS の実際の message の処理と、Slack・メール・Webhook など外部への送信
- worker の schema が変わる版の間での更新（今の schema は1版だけなので、版の番号を手で進めて rollback の拒否を確かめた）。
  互換を切る変更の後に pending のまま残った release を `--no-hooks` で解く手順も、実際には試していない
- Floci 以外の S3 互換 storage（削除した添付を読めなくする bucket policy と、検査の判定の tag を守る statement を含む）、TLS で接続する PostgreSQL、Traefik 以外の Ingress controller

### worker が動かす処理

| AWS | onprem の worker |
| --- | --- |
| `ScheduledJobsFunction`（Automation・Triage・Agent Run・Slack・Email・Push・Analytics・期限通知・Cycle・member 期限・受信箱の要約・祝日・Agent 分析） | 動く。`calendar-time-off-refresh` は `CALENDAR_CREDENTIAL_KMS_KEY_ID` があるときだけ |
| Connector の定期取得 | 動く |
| 監査 stream の投影と Automation event | 動く |
| SQS: Work Item の取り込み、Webhook 配送、Connector 同期 | 受信まで確認。実際の message の処理はこの構成では未確認 |
| 監査ログの書き出し、Slack の受信、GitHub の同期・照合 | 動かない |
| WebSocket、SCIM、SSO の保守 stream、tenant の lifecycle | 動かない |
| ファイルの malware 検査、復元訓練、AI 補助の監視 stream | 動かない |

動く処理でも、Slack・メール・外部 Connector への送信には、それぞれの接続設定が別に要ります。この構成での外部への送信は未確認です。

## 使い捨てクラスタで確かめる

専用の kubeconfig を作り、毎回 context を明示します。普段の `~/.kube/config` は使いません。

```sh
export KC="$PWD/kubeconfig-verify" CTX=kind-mukuroji-verify NS=mukuroji-verify
kind create cluster --name mukuroji-verify --kubeconfig "$KC"
helm/verify/up.sh "$KC" "$CTX" "$NS"
kind load docker-image <server image> <web image> --name mukuroji-verify
helm install mukuroji helm/mukuroji --kubeconfig "$KC" --kube-context "$CTX" --namespace "$NS" \
  --values helm/verify/values.yaml --values my-values.yaml --wait --timeout 5m
```

`my-values.yaml` には `image`、`publicOrigin`、`ingress.className` を書きます。`up.sh` は kind と k3d 以外の context を拒否します。
この例では、ファイルの添付と取得は browser から試せません。`helm/verify/values.yaml` の `objectStorage.endpoint` は `http://floci:4566` で、
クラスタの中でしか解決できない名前だからです。browser は署名付き URL でこの host へ直接つなごうとして失敗します。
試す場合は、pod と browser の両方から届く URL の storage を用意し、`my-values.yaml` の `objectStorage` で次の全てを替えてください。
`endpoint` だけを替えると、検証用の bucket 名と認証情報が残ります。

- `endpoint` と `region`: その storage のもの
- `fileBucket` と `workItemImportBucket`: その storage に作った、versioning が有効な2つの bucket
- `existingSecret`: その storage の認証情報を入れた Secret（[Secret を作る](#2-secret-を作る)の `objectStorage.existingSecret`）

storage 側の CORS で `publicOrigin` を許可することも要ります（[values を書いて導入する](#4-values-を書いて導入する)と同じ条件）。
Floci をその storage として browser に公開する構成は確かめていません。
storage を替えても、試せるのは添付までです。malware 検査が動かないので、取得は `423`（`FileScanPending`）になります
（[添付の取得と malware 検査の判定](#添付の取得と-malware-検査の判定)）。

開くには、Ingress controller を入れるか、`ingress.enabled: false` にして自分で振り分けます。
`demo@example.com` / `Password123!` でサインインできます。

- Floci の pod が入れ替わるか、クラスタの node や Docker を止めて起動し直すと、データと user pool が全て作り直されます。
  次の順に実行してください。最初の行は、起動し直した Floci が、前の設定ファイルのまま準備完了と見えるのを避けるためです。
  `up.sh` が接続先の設定を書き直し、`helm upgrade` の初期化 Job が server の table を作り、最後に pod が新しい設定を読みます。

  ```sh
  kubectl --kubeconfig "$KC" --context "$CTX" --namespace "$NS" rollout restart deployment/floci deployment/postgres
  helm/verify/up.sh "$KC" "$CTX" "$NS"
  helm upgrade mukuroji helm/mukuroji --kubeconfig "$KC" --kube-context "$CTX" --namespace "$NS" \
    --values helm/verify/values.yaml --values my-values.yaml --timeout 5m
  kubectl --kubeconfig "$KC" --context "$CTX" --namespace "$NS" rollout restart deployment/mukuroji-api deployment/mukuroji-worker
  kubectl --kubeconfig "$KC" --context "$CTX" --namespace "$NS" rollout status deployment/mukuroji-api --timeout 5m
  kubectl --kubeconfig "$KC" --context "$CTX" --namespace "$NS" rollout status deployment/mukuroji-worker --timeout 5m
  ```

  この `helm upgrade` に `--wait` は付けません。再起動するまで API が Ready にならないためです。
  再起動の直後の数秒間は、サインインや操作が失敗することがあります。少し待って、サインインし直してください。
- `kind load` が node の containerd の版を扱えずに失敗する場合は、kind を node image と合う版に上げるか、
  `docker save <image> | docker exec -i mukuroji-verify-control-plane ctr -n k8s.io images import -` で入れます。

終わったらクラスタを消します。

```sh
kind delete cluster --name mukuroji-verify --kubeconfig "$KC"
```

chart だけを変えたときは、少なくとも次を確かめます。

```sh
helm lint --strict helm/mukuroji --values helm/verify/values.yaml --values my-values.yaml
helm template mukuroji helm/mukuroji --values helm/verify/values.yaml --values my-values.yaml
```
