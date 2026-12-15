# 0153. 起動時の `MUKUROJI_PLATFORM` で aws と onprem を切り替え、AWS SDK client を共通の入口で作る

- 状態: 提案
- 日付: 2026-12-15
- 関連: Issue #942、#943、ADR 0154（onprem の DynamoDB 互換層）、ADR 0155（onprem の Helm 構成）

## 背景

Mukuroji は AWS 上で動く前提で作ってきた。2026-12-15 に、deploy するときに aws かオンプレ（onprem）かを選べるようにすると決めた。
deploy は aws が今の CDK、onprem が Helm chart で行う。

server は DynamoDB、S3、SQS、Secrets Manager、KMS、AppConfig、Cognito などの AWS SDK client を各所で作っていた。
`server/src` の本番コードで client を直接作る場所は約80か所あり、DynamoDB だけでも22ファイルが共通の
`createDynamoDbClient` を使わずに `new DynamoDBClient(...)` をしていた。このままでは、onprem で client の作り方を
変える場所が散らばる。

## 決定

- server は起動時の環境変数 `MUKUROJI_PLATFORM` で動く場所を決める。値は `aws`（既定）か `onprem` で、
  それ以外の値では起動に失敗する。`loadServerConfig().platform` で読める。
  client を作る関数は、他の設定の検証に左右されないよう `readDeploymentPlatform` で `MUKUROJI_PLATFORM` だけを読む。
- `server/src` で AWS SDK client を作ってよいのは `server/src/infrastructure/aws/` の中だけにする。それ以外の場所は次の入口を使う。
  - DynamoDB の client は `createDynamoDbSdkClient(clientConfig)`、DocumentClient は `wrapDynamoDbDocumentClient(client, translateConfig)`。
    onprem での動きは ADR 0154 で決める。
  - それ以外の client は `createAwsSdkClient(Client, config)`。今はどちらの platform でも渡された設定のまま作る。
    onprem で S3・SQS の互換 API に向ける、使えない service を断るといった違いは、段階6（#948）でこの入口に足す。
- 呼び出し側が渡す region・endpoint・retry などの設定は変えない。aws の動き、CDK の合成結果、費用は変わらない。
- この決まりは `bun run dependencies:check` の中の `scripts/check-aws-sdk-client-construction.ts` で検査する。
  `@aws-sdk/*` から import した `*Client` を入口の外で `new` または `.from(...)` すると失敗する。
  DynamoDB の class を `createAwsSdkClient` に渡しても失敗する。

## 検討した選択肢

- **build 時に platform ごとの bundle を作る**: 使わない実装を bundle から外せるが、build と test の組み合わせが2倍になる。
  onprem の互換層は onprem のプロセス入口だけが import する（ADR 0154）ので、aws の Lambda bundle には入らない。
- **service ごとに interface と adapter を作り直す**: 業務コードの呼び出しを全部書き換えることになる。
  DynamoDB を呼ぶコードは server の本番コードの約半分あり、変更が大きすぎる。
- **dependency-cruiser の規則だけで守る**: `@aws-sdk/client-dynamodb` からは `PutItemCommand` なども import するので、
  import 単位の規則では client を作る場所だけを止められない。そのため構文を見る検査を足した。

## 結果

- onprem で client の作り方を変える場所が、`server/src/infrastructure/aws/` の入口に集まる。
- 新しく AWS SDK client を作るコードは入口を通す必要がある。検査は `server/src` の本番コードだけを見て、
  test と `server/scripts` の operator script は対象にしない。
- Secrets Manager・KMS・AppConfig・メール送信・Cognito の利用者解決を interface に切り出す作業は、#943 の続きの PR で行う。
