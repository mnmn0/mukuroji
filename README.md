# mukuroji

mukuroji は、人間とコーディングエージェントが同じタスク・進捗・レビューの文脈を共有するワークスペースです。
ホームでは、自分の未完了の仕事を「対応待ち」「自分のタスク」「ほかの人を待っている」の 1 列に並べてその場で片付け、
タスク詳細から保存済みの内容と実装・検証手順を引き継ぎ文としてコピーできます。
コピー自体は担当や状態を変更せず、エージェントを実行しません。
エージェント接続の設定例はアプリのヘルプと [Coding Agent MCP](docs/coding-agent-mcp.md) にあります。

このリポジトリは Bun workspaces で構成されています。依存関係と lockfile はルートで管理します。

使い方は [利用者ガイド](docs/guide/README.md)（PM・メンバー・管理者・coding agent 利用者向け）、
全体の構成は [アーキテクチャ概要](docs/architecture.md) と [用語集](docs/glossary.md) を参照してください。
変更の提案方法は [CONTRIBUTING.md](CONTRIBUTING.md)、脆弱性の報告は [SECURITY.md](SECURITY.md) にあります。
ライセンスは [Apache License 2.0](LICENSE) です（[NOTICE](NOTICE)）。

## 構成

- `web/`: React + TypeScript + Vite のフロントエンド
- `server/`: Hono + Bun の API サーバー
- `cdk/`: AWS CDK TypeScript プロジェクト
- `docs/`: ドキュメント

SLO、alarm、incident response、migration、deploy、restore drill の運用契約は
[`docs/operational-readiness.md`](docs/operational-readiness.md) を参照してください。
Bedrock model allowlist、Lambda/local認証、live evaluationの運用契約は
[`docs/ai-assistance.md`](docs/ai-assistance.md)を参照してください。
installable PWA の cache 安全境界と hosting 要件は [`docs/pwa.md`](docs/pwa.md) を参照してください。
ローカルの coding agent を Software factory として運用するための Agent Run、Ready 判定、
Factory board の設計は [`docs/software-factory.md`](docs/software-factory.md) を参照してください。
Web の業務領域フォルダを `features/` と `entities/` へ移す順序は
[`docs/web-structure-migration.md`](docs/web-structure-migration.md) を参照してください。

## セットアップ

```sh
bun install
```

### ローカルで1コマンド起動する

Docker と Bun 1.3.10 があれば、clone 後に次の2つでログインできる状態まで起動します。

```sh
bun install
bun run dev
```

`bun run dev` は次を順に行います。

1. `.env.example` を元に git 管理外の `.env` を作り、空の secret を生成して `chmod 600` にする
   （`bun run local:setup` と同じ。既存の値は上書きしません）。`.floci/generated` がなければ、
   Floci コンテナ（uid 1001）が native Linux でも書き込めるよう sticky bit 付きの `1777` で作ります
2. `bun run floci:up` と同じ手順で Floci を起動し、ready hook の完了を待つ
3. `server:dev`・`workers:dev`・`web:dev` をまとめて起動し、出力に `[server]` などの名前を付ける

http://localhost:5173 を開き、初期 owner の `demo@example.com` / `Password123!` でログインします。
`Ctrl+C` で server・worker・Web を止めます（worker は処理中の batch を終えてから止まります）。
どれか1つが終了したときも、残りを止めて同じ終了コードで終わります。Floci は次回の起動を速くするため
動かしたままにするので、止めるときは `bun run dev:down` を使います。

#### デモデータを入れる

起動と同時に画面を試すためのデモデータも入れるときは、`--demo` を付けます。

```sh
bun run dev --demo
```

server の `/api/health` が応答するのを最大60秒待ってから、下の `bun run demo-data:seed` を1回実行し、
出力に `[demo]` の名前を付けます。`--demo` を付けない `bun run dev` はデモデータを入れません。
投入に失敗したり server が時間内に応答しなかったりしても、server・worker・Web は止めずに理由を表示します。
待つ先と投入先は同じ `MUKUROJI_DEMO_API_URL` で、local の http 以外を指定すると何も起動せずに終わります。

すでに `bun run dev` を動かしているときは、別の端末で次を実行しても同じデータが入ります。

```sh
bun run demo-data:seed
```

Floci の ready hook が作る Workspace・チーム・プロジェクト・Work Item に加えて、次を追加します。

- 「開発チーム」と、その下のプロジェクト「WBS 基盤」「モバイルアプリ」
- 「WBS 基盤」の WBS（要件定義・設計・実装・テストの親子と、リリース判定のマイルストーン）。
  日付は初回実行日の週を基準に、過去の作業は完了、今週は進行中、先の作業は未着手で入ります
- 既存の「プロダクトロードマップ」「ブランド刷新」の Work Item
- Planning のポートフォリオ・ロードマップ・イニシアチブ・目標と主要な成果・マイルストーン（β と GA）、
  2週間の Cycle 3つ（完了・進行中・予定）、Work Item との紐付けと依存関係

投入は server の API を `demo@example.com` で呼ぶので、画面から作ったときと同じ検証・監査・検索
projection が通ります。何度実行しても、チームとプロジェクトは名前、Work Item はプロジェクト内の
タイトル、Planning は固定 ID で既存を見つけ、足りない分だけを作ります。手で変えたデータは
上書きも削除もしません。Work Item の親子・Planning への紐付け・依存関係は、その Work Item を作った
実行でだけ設定するので、手で外した関係が再実行で戻ることもありません。接続先は `MUKUROJI_DEMO_API_URL`（既定 `http://localhost:3000`）で変えられますが、
`localhost`・`127.0.0.1`・`[::1]` の http 以外には接続しません。

### `.env` の secret

`.env` には次の2つの secret が必要です。`bun run local:setup` または `bun run dev` が生成します。
手で作る場合は `openssl rand -hex 32` を2回実行し、それぞれ独立した64桁の小文字hex出力を
保存して `chmod 600 .env` で owner 以外からの読み取りを禁止してください。Docker Compose が Floci
コンテナへ渡すのは Workspace audit key だけで、ready hook がその形式を検証します。
Enterprise credential secret は host 上の `server:dev` と `floci:deploy-backend` が
`.env` から直接読み込み、Floci コンテナには渡しません。

```dotenv
MUKUROJI_WORKSPACE_AUDIT_PSEUDONYM_KEY=<64-character-lowercase-hex-output>
ENTERPRISE_IDENTITY_TOKEN_HASH_SECRET=<different-64-character-lowercase-hex-output>
```

既存の `.env` に形式の違う値があると、setup は値を置き換えずにエラーで止まります。Workspace audit key は
ローカルの監査データと結び付くため、一度決めた値を変えないでください。

ローカルのSSOも既定では無効です。以前の `.env` に `ENTERPRISE_SSO_STATE_SECRET` がある場合、
SSOを使わなければ削除し、`bun run floci:up` で生成設定を更新してください。SSOを使う場合のみ、
独立したstate secret、Hosted UI、外部IdPを含む5項目の設定を揃えます。Flociが作る検証用OAuth
clientだけでは外部SSOを有効にしません。

### Coding agent の環境（Codex / Claude Code / Kiro）

Claude Code と Kiro を含む coding agent ごとの準備（setup、review Skill の導入と照合、MCP 設定）は
[docs/coding-agents.md](docs/coding-agents.md) にまとめています。新しく環境を用意するときはそちらから
始めてください。以下は Codex cloud の補足です。

### Codex cloud とレビュー Skill

Codex cloud のカスタムセットアップスクリプトには、以下を指定できます。

```sh
bash scripts/codex-setup.sh
```

検証まで実行したい場合は `CODEX_VALIDATE=1 bash scripts/codex-setup.sh` を使います。

レビュー Skill の source は `.codex/skills/mukuroji-review` で管理します。この場所は
repository-scoped Skill の自動検出先ではなく、reviewer instructions を branch-controlled
なセットアップ処理から書き換えないため、`scripts/codex-setup.sh` も Skill を自動同期
しません。

personal scope へ導入するときは、変更が trusted な default branch へ merge された後に
Codex の Skill installer へ以下を明示してください。

- GitHub repository: `mnmn0/mukuroji`
- path: `.codex/skills/mukuroji-review`
- ref: `main`

feature branch や可変な PR head から直接インストールしないでください。installer は同名の
導入先が既に存在すると停止するため、更新時は現在の
`$CODEX_HOME/skills/mukuroji-review` を `$CODEX_HOME/skills` の外にある backup 先へ
移動してから、`ref: main` を明示して再導入します。導入に失敗した場合は backup を元の
場所へ戻してください。レビュー開始前には `origin/main` の使用する commit OID を固定し、
その commit の Skill tree と installed copy の全ファイルが一致することを確認して
ください。欠落や差分がある場合はレビューを開始せず、trusted source から更新します。

source 自体を変更した場合は次の検証を実行します。

```sh
bun run skill:validate
bun run skill:validate:test
git diff --check
```

trusted validator とその test、`review-skill.yml`、またはレビュー必須条件を持つ root /
nested `AGENTS.md` を変更する PR では、default branch 側の
`pull_request_target` workflow が変更前の validator と negative tests を使って対象
Skill を検証します。全階層の `AGENTS.md` の追加・変更・削除も trust-root 変更として
扱います。これらの trust root の変更を merge するには、内容を独立レビューした
repository maintainer が現在の head commit SHA 全体を含む
`review-ok:<full-head-sha>` label を付ける必要があります。Skill tree 自体の変更もこの
承認対象です。workflow は、その完全一致 label を PR author 以外の label 権限を持つ
user が付けた最新 event だけを承認として受け入れます。
さらに GitHub の collaborator permission API で、その user の現在の base permission が
`write` または `admin` であることを検証します（`maintain` は同 API で `write` に
対応します）。head が更新されると別の label が必要になり、該当 label を外すと承認も
無効になります。無関係な label 操作は承認状態を変えません。PR の本文や変更ファイル内の
同名文字列、bot、PR author、read / triage 権限だけの user が付けた label は承認として
扱われません。

## 開発

コーディングエージェントからタスクの取得・着手・進捗報告・完了を操作する
[Coding Agent MCP](docs/coding-agent-mcp.md)を利用できます。接続設定後は
`bun run mcp:start` でstdioサーバーを起動します。

### ローカルの補助サービスとworker

Bun は `packageManager` / `.bun-version` / CI と同じ **1.3.10** を使います。
`bun --version` で確認してください。バージョン管理ツールまたはBunの公式配布から
指定版を用意し、PATHの先頭に配置します。

`bun run dev` を使わずに個別に起動する場合:

```sh
bun run floci:up
# 初期化完了を最大300秒待ちます。成功してから起動
bun run server:dev
# 別ターミナル
bun run workers:dev
# 別ターミナル
bun run web:dev
```

- DynamoDB Admin: http://localhost:8001 （`DYNAMODB_ADMIN_PORT` で変更可）。
  テーブルの閲覧・編集ができるため、host の loopback だけに公開します。
- Floci: http://localhost:4566 （`FLOCI_PORT` で変更可）。認証のない AWS emulator のため
  host の loopback だけに公開し、image は digest で固定します。Floci と DynamoDB Admin の image は
  Docker Hub ではなく ghcr.io に写したものを取ります（[docs/container-images.md](docs/container-images.md)）。Docker socket は
  Lambda を実行する `floci:up:lambda` のときだけ渡します。
- DynamoDB: ready hook が作る table の key・GSI・TTL は、CDK の
  `cdk/lib/subsystems/data-stores.ts` から生成した `floci/init/dynamodb/tables.json` を使います。
  table 定義を変えたら `bun run floci:tables` で再生成して commit してください（`bun run cdk:test`
  が古い生成物を検出します）。既存の local table に足りない GSI と TTL は再起動時に追加し、
  key や projection が違う table は消さずに初期化を止めます。そのときは
  `docker compose down --volumes` で local data を作り直してください。
- S3: versioning と local Web origin 向け CORS を設定した `mukuroji-files-local` と
  `mukuroji-work-item-import-local`。ready hook の再実行で既存objectを削除しません。
- SQS: import、Webhook配送、connector同期の3 queue。それぞれ専用DLQ、
  visibility timeout 900秒、最大受信回数5回を設定します。
- `server:dev` と `workers:dev` は `.env`、`.floci/generated/cognito.env`、
  `.floci/generated/services.env` を読み込みます。generated fileにはsecretを含めません。
- worker は既存のguard付きhandlerをBunから実行します。Automation / Triageは毎分、
  Analytics / connector pollingは5分、通知は1時間ごとで、起動時にも1回実行します。
  SQSとAudit streamは継続pollし、監査の通知・検索・Webhook・connector投影とAutomationを処理します。
- `bun run workers:once` は各scheduleと各queue・streamの1巡を検証し、失敗時は非zeroで終了します。
  backlog全件のdrain完了を意味しません。`Ctrl+C` は現在のbatchが終わってから停止します。
- `docker compose exec -T floci sh < floci/check-services.sh` でS3のversion付き保存・取得、
  CORS、SQSのvisibilityとDLQを確認できます。検証で作ったobject versionは最後に削除します。

workerは1プロセスで起動してください。Streamのcheckpointはプロセス内に保持し、再起動時は
保持期間内の先頭から再配送します。既存handlerの冪等性を使い、失敗batchの先へcheckpointを
進めません。SQSもhandler成功時だけ削除し、失敗時はqueueの再試行とDLQを使います。
これは開発用runnerで、productionのLambda scaling・IAM・EventBridge配信保証を再現するものではありません。
WebSocket APIの接続、Enterprise SCIM専用stream worker、tenant operation / restore drillは
このrunnerの対象外です。S3のGuardDuty malware scanはエミュレートしないため、scan前の
ファイルを自動的に安全扱いにはしません。

添付の upload から download までを local で確かめるときは、upload 後に次を実行して
GuardDuty の scan 結果 tag を手で付けます。scan 結果のない object version だけに付け、
既存の tag は残します。Floci の endpoint と `-local` で終わる bucket 以外では実行を拒否します。

```sh
bun run local:files:scan                          # NO_THREATS_FOUND（download 可能）
bun run local:files:scan -- --result THREATS_FOUND  # blocked の表示を確かめる
bun run local:files:scan -- --result FAILED --prefix <object key の先頭>  # 対象を絞る
```

既存volumeに旧schemaのWork Itemがあると、通知workerはfail-closedで停止します。
ready hookは既存行を上書きしません。データ移行または既存volumeを保存した新環境への切替が必要です。

Floci + Cognito + DynamoDB:

```sh
bun run floci:up
```

`4566` が既に使われている場合は host 側の port を変更できます。

```sh
FLOCI_PORT=4567 bun run floci:up
set -a
. .floci/generated/cognito.env
set +a
bun run server:dev
```

Floci の ready hook がローカル Cognito と Workspace を初期化します。作成される初期 owner は以下です。

- メールアドレス: `demo@example.com`
- パスワード: `Password123!`

API サーバーはデフォルトで `http://localhost:4566` の Floci Cognito に接続し、
`mukuroji-local` user pool、password/API 用の `mukuroji-web-local` public client、
Hosted UI SSO 専用の `mukuroji-sso-local` public client を自動検出します。両 client ID は必ず異なり、
SSO client は authorization-code flow、`openid email profile` scope、local callback だけを持ちます。
初期 owner を含む local user の `custom:directory_id` と `custom:workspace_id` は、どちらも
`workspace#mukuroji-local` に設定されます。生成された両 client ID と callback は
`.floci/generated/cognito.env` に出力されます。
この generated file は native Linux の host user からも読み込めるよう非secret値だけを含め、
secret は owner-only の root `.env` だけに保持します。Workspace audit key だけを ready hook
へ渡し、Enterprise credential/state secret は関連する root package scripts が
`--env-file=.env` を指定して host process へ明示的に渡します。

同じ ready hook で DynamoDB table
`mukuroji-team-issues-local`, `mukuroji-project-directory-local`,
`mukuroji-workspace-access-local`, `mukuroji-enterprise-identity-local`,
`mukuroji-workspace-search-local`, `mukuroji-analytics-local` も作成し、
canonical Work Item、
サイドバー用チーム/プロジェクト階層、Workspace metadata/member を投入します。
Analytics table は保存済みレポート、immutable snapshot、定期配信 receipt を保持し、
`ScheduleDueIndex` で配信対象を取得できる本番同等の key schema を使います。
チーム/プロジェクト階層は `workspace#mukuroji-local` partition に seed され、Project Issue API はその directory に含まれる project だけを返します。
Workspace access table では `demo@example.com` を active owner、既存の project user を
active member、`viewer@example.com` を active guest として初回だけ seed します。
ready hook の再実行は既存 role/status を上書きしないため、利用停止した member が
Floci 再起動で自動的に再有効化されることはありません。

ready hook は canonical source row と current schema の Workspace Search table を作ります。初期の Team、
Project、Work Item を current search projection へ投入するときは、generated environment を読み込み、
bounded で再実行可能な canonical backfill を source ごとに実行します。

```sh
set -a
. .floci/generated/cognito.env
set +a

AWS_ENDPOINT_URL=http://localhost:4566 bun run search:backfill -- \
  --source project-directory --limit 100
AWS_ENDPOINT_URL=http://localhost:4566 bun run search:backfill -- \
  --source work-items --limit 100
```

各 projection は canonical entity key へ idempotent に保存されるため、bootstrap が中断しても同じ
command を安全に再実行できます。その後の作成・更新は通常の application event projection が追随します。

Floci 上の Lambda + API Gateway に backend をデプロイする場合:

```sh
bun run floci:up:lambda
bun run floci:deploy-backend
```

Floci は Lambda を host の Docker daemon 上の container として実行するため、
`floci:up:lambda` は `docker-compose.lambda.yml` を重ねて Docker socket を Floci に渡します。
socket を持つ container は host の root 相当の操作ができるので、Lambda を使わないときは
`floci:up` で起動し直してください。`floci:deploy-backend` は socket のない Floci を検出すると、
deploy の前に停止します。

`floci:deploy-backend` は `server:build:lambda` で `server/src/handlers/api.handler.ts` を Node.js 22 Lambda 用に bundle し、Floci の REST API Gateway から Lambda に proxy します。React から Lambda 経由 API を呼ぶ場合は、生成された `.floci/generated/backend.env` の `VITE_API_BASE_URL` を使います。Deploy script は ready hook が生成した `ANALYTICS_TABLE_NAME` と `ANALYTICS_SCHEDULE_INDEX_NAME` を Lambda に渡します。また、確定した REST API URL を `AUTOMATION_INBOUND_WEBHOOK_BASE_URL` として Lambda にも渡し、Secrets Manager の内部 HTTP endpoint と明示的な `MUKUROJI_LOCAL_AWS_RUNTIME=floci` marker を組にして渡します。管理 API が返す signed inbound webhook URL は sender から到達可能な同じ API を指します。Lambda adapter は `/teams/projects` のような直下パスと `/api/teams/projects` の両方を同じ Hono route へ正規化します。

Floci は CloudFormation を使わず、production の API runtime configuration secret
pointerを渡さないため、`ApiRuntimeConfigurationRevision` は使いません。Local Lambdaには
completeなdiscrete environmentを直接設定し、このfallbackをproduction deployへ流用しません。

停止:

```sh
bun run floci:down
```

Web アプリ:

```sh
bun run web:dev
```

Storybook:

```sh
bun run web:storybook
```

API サーバー:

```sh
set -a
. .floci/generated/cognito.env
set +a
bun run server:dev
```

ローカルでログインまで確認する場合は、別ターミナルで以下を起動してください。

```sh
bun run floci:up
set -a
. .floci/generated/cognito.env
set +a
bun run server:dev
bun run web:dev
```

Web は Vite の proxy 経由で `/api` を `http://localhost:3000` に転送します。必要に応じて以下の環境変数を上書きできます。

- `VITE_API_BASE_URL`: ブラウザから呼ぶ API の base URL。未指定時は `/api`
- `VITE_PROJECTS_API_BASE_URL`: DynamoDB のチーム/プロジェクト階層を取得する API の base URL。未指定時は `VITE_API_BASE_URL`、`/api` の順に使います。
- `VITE_WORKSPACE_API_BASE_URL`: 本番環境で Workspace member / invitation API を呼ぶ base URL。未指定時は `VITE_PROJECTS_API_BASE_URL`、`VITE_API_BASE_URL`、`/api` の順に使います。Developer Platform と tenant 管理 API は `VITE_PROJECTS_API_BASE_URL` を参照せず、`VITE_API_BASE_URL`、`/api` の順に使います。
- `VITE_ENTERPRISE_IDENTITY_API_BASE_URL`: Enterprise identity/security 管理 API を呼ぶ base URL。未指定時は `VITE_WORKSPACE_API_BASE_URL`、`VITE_API_BASE_URL`、`/api` の順に使います。

Web で各 API がどの環境変数をどの順で参照するかは `web/src/shared/api/apiBaseUrl.ts` に集約しています。新しい API module は base URL を自前で組み立てず、`resolveApiBaseUrl()` を使ってください。
- `VITE_API_PROXY_TARGET`: Vite dev server が proxy する API。未指定時は `http://localhost:3000`
- `COGNITO_ENDPOINT` / `AWS_ENDPOINT_URL`: API サーバーから見る Floci endpoint。未指定時は `http://localhost:4566`
- `COGNITO_ISSUER`: access token の expected issuer。local ready hook が生成する値を利用します。本番では CDK の user pool から解決します。
- `COGNITO_USER_POOL_ID`, `COGNITO_CLIENT_ID`: trust する User Pool と password/API 用 public client ID
- `COGNITO_SSO_CLIENT_ID`: Hosted UI SSO 専用 public client ID。`COGNITO_CLIENT_ID` と同じ値は拒否します。API は access token の `client_id` がこの2値のいずれかに完全一致する場合だけ受け入れます。
- `COGNITO_HOSTED_UI_DOMAIN`, `COGNITO_SSO_REDIRECT_URI`, `COGNITO_ENTERPRISE_IDP_NAME`: Cognito authorization-code + PKCE の enterprise federation 設定。Local callback の既定値は `http://localhost:5173/auth/sso/callback`
- `COGNITO_SSO_USER_POOL_CLIENT_NAME`: Floci が作る SSO client 名。未指定時は `mukuroji-sso-local`
- `ENTERPRISE_SSO_STATE_SECRET`: SSO state 署名専用の 32–256 文字 secret
- `DYNAMODB_ENDPOINT` / `AWS_ENDPOINT_URL_DYNAMODB` / `AWS_ENDPOINT_URL`: API サーバーから見る Floci DynamoDB endpoint。未指定時は `http://localhost:4566`
- `PROJECT_DIRECTORY_TABLE_NAME`: サイドバー用チーム/プロジェクト階層を保存する DynamoDB table 名。未指定時は `mukuroji-project-directory-local`
- `WORKSPACE_ACCESS_TABLE_NAME`: Workspace metadata、member、invitation lifecycle を保存する DynamoDB table 名。未指定時は `mukuroji-workspace-access-local`
- `WORK_ITEMS_TABLE_NAME`: Work Item を保存する DynamoDB table 名。未指定時は `mukuroji-team-issues-local`
- `TEAM_ISSUE_EVENTS_TABLE_NAME`: チーム Issue の活動履歴を保存する DynamoDB table 名。未指定時は `mukuroji-team-issue-events-local`
- `COLLABORATION_TABLE_NAME`: comment thread、reaction、watcher、presence を保存する DynamoDB table 名。未指定時は `mukuroji-collaboration-local`
- `DOCUMENTS_TABLE_NAME`: Document tree、version、comment、presence、share、backlink を保存する DynamoDB table 名。未指定時は `mukuroji-documents-local`
- `WORKSPACE_SEARCH_TABLE_NAME`: Workspace search document、saved view、ユーザー別 view preference を保存する DynamoDB table 名。未指定時は `mukuroji-workspace-search-local`
- `AI_ASSISTANCE_BEDROCK_REGION`: AI assistanceが呼ぶBedrock Runtime region。本番はLambdaの`AWS_REGION`、localのJP既定は`ap-northeast-1`
- `AI_ASSISTANCE_BEDROCK_INPUT_PRICE_PER_MILLION_TOKENS_USD` / `AI_ASSISTANCE_BEDROCK_OUTPUT_PRICE_PER_MILLION_TOKENS_USD`: exact model/profile用にdeploy時レビューしたstandard token単価。両方を設定した場合だけgeneration auditへ推定costを保存します。
- `AI_ASSISTANCE_DEFAULT_MODEL_ID` / `AI_ASSISTANCE_ALLOWED_MODEL_IDS`: defaultとcomma-separated allowlist。本番CDKは両方を同じexact `AiBedrockModelId`（有効化時は `jp.anthropic.claude-sonnet-4-6`、未設定時はAI無効）へ固定します。
- `AI_ASSISTANCE_TABLE_NAME`: AI generation recordをAI専用key prefixで保存する既存Workspace Search table名。本番CDKは同tableへ自動bindします。
- `AI_ASSISTANCE_WORKSPACE_GENERATIONS_PER_MINUTE` / `AI_ASSISTANCE_MEMBER_GENERATIONS_PER_MINUTE`: 新しいgeneration idempotency keyのUTC 1分固定窓上限（既定32 / 4）。
- `AI_ASSISTANCE_WORKSPACE_TOKENS_PER_MINUTE` / `AI_ASSISTANCE_MEMBER_TOKENS_PER_MINUTE` / `AI_ASSISTANCE_WORST_CASE_TOKENS_PER_GENERATION`: 同じatomic reservationで管理するworst-case token budget（既定32,000,000 / 4,000,000 / 1,000,000）。
- `ANALYTICS_TABLE_NAME`: 保存済みレポート、immutable snapshot、定期配信 receipt を保存する DynamoDB table 名。未指定時は `mukuroji-analytics-local`
- `ANALYTICS_SCHEDULE_INDEX_NAME`: 定期配信対象の取得に使う `scheduleShard` / `nextDeliveryAtRecordKey` GSI 名。未指定時は `ScheduleDueIndex`
- `NOTIFICATIONS_TABLE_NAME`: ユーザー別の durable notification timeline と配信設定を保存する DynamoDB table 名。未指定時は `mukuroji-notifications-local`
- `PLANNING_TABLE_NAME`: Cycle、Milestone、Release、Phase、Goal/OKR、Initiative、Roadmap、Portfolio の Planning entity、entity dependency、qualified Work Item schedule dependency、Work Item link を保存する DynamoDB table 名。未指定時は `mukuroji-planning-local`
- `NOTIFICATIONS_STATUS_INDEX_NAME`: unread/read/archive/snooze ごとの timeline query に使う GSI 名。未指定時は `RecipientStatusIndex`
- `REALTIME_SESSIONS_TABLE_NAME`: WebSocket ticket と connection lease を保存する DynamoDB table 名。未指定時は `mukuroji-realtime-sessions-local`
- `REALTIME_WEBSOCKET_URL`: production の collaboration invalidation/presence 用 WebSocket URL。未指定時は Web が polling fallback を使います。
- `AUDIT_EVENTS_TABLE_NAME`: immutable audit event/outbox を保存する DynamoDB table 名。ローカル既定値は `mukuroji-audit-events`
- `TENANT_ADMINISTRATION_TABLE_NAME`: tenant profile、governance、lifecycle を保存する DynamoDB table 名。ローカル既定値は `mukuroji-tenant-administration-local`
- `ENTERPRISE_IDENTITY_TABLE_NAME`: Workspace generation/`CONTROL` checkpoint、global domain claim、SSO/domain/policy/role、SCIM identity/group、provisioning run、service account、break-glass metadata を保存する DynamoDB table 名。Enterprise Identity 専用 GSI はなく、ローカル既定値は `mukuroji-enterprise-identity-local`
- `ENTERPRISE_IDENTITY_TOKEN_HASH_SECRET`: SCIM bearer token と service account credential を HMAC-SHA-256 する32–256文字の安定した secret。DynamoDB には credential kind・Workspace・credential ID で domain-separated な digest だけを保存します。作成・rotate response の raw credential は通常一回だけ表示し、同じ idempotency request の応答消失時に限り10分以内は同じ値を回復できます。
- `AUTOMATION_TABLE_NAME`: rule/template/recurring/execution/bulk/template application に加え、inbound webhook endpoint と delivery/replay receipt を保存する DynamoDB table 名。ローカル既定値は `mukuroji-automation-local`
- `AUTOMATION_WEBHOOK_SECRET_PREFIX`: outbound webhook の workspace-scoped signing secret を置く Secrets Manager prefix。未指定時は `mukuroji/automation-webhooks`
- `AUTOMATION_INBOUND_WEBHOOK_SECRET_PREFIX`: server-issued inbound webhook signing secret を outbound secret から分離して置く Secrets Manager prefix。未指定時は `mukuroji/automation-inbound-webhooks`
- `AUTOMATION_INBOUND_WEBHOOK_BASE_URL`: Sender に渡す inbound webhook URL の public API base URL。Server はこの値へ `/api/automation/inbound-webhooks/{opaqueEndpointId}` を追加します。HTTPS が必須で、HTTP は `localhost`、`127.0.0.1`、`[::1]` の loopback development host だけに許可します。Floci deploy では作成済み REST API ID と stage から自動設定します。
- `SECRETS_MANAGER_ENDPOINT` / `AWS_ENDPOINT_URL_SECRETS_MANAGER` / `AWS_ENDPOINT_URL_SECRETSMANAGER` / `AWS_ENDPOINT_URL`: API Lambda から見る Secrets Manager endpoint（左から優先）。AWS 接続では `AWS_REGION` と一致する standard/FIPS の HTTPS hostname だけを許可します。ローカル Lambda では Floci 内部 endpoint の `http://floci:4566` を使います。
- `MUKUROJI_LOCAL_AWS_RUNTIME`: `floci` のときだけ loopback、`localhost`、`floci`、`localstack` の HTTP Secrets Manager endpoint を許可する明示的な local marker。`floci:deploy-backend` が自動設定し、`NODE_ENV=production` では常に無効です。本番環境へ設定しないでください。
- `AUDIT_RETENTION_DAYS`: audit event の保持日数。未指定時は 2555 日（7年）
- `MUKUROJI_WORKSPACE_AUDIT_PSEUDONYM_KEY`: Workspace/member/invitation の公開 audit ID を HMAC 化する、32-byte random値を表す64桁の小文字hex固定 key。本番では `openssl rand -hex 32` などで生成し、環境ごとに固定します。
- `MUKUROJI_WORKSPACE_DIRECTORY_ID`: Cognito claim と DynamoDB partition で共有する canonical Workspace ID。未指定時は `workspace#mukuroji-local`
- `MUKUROJI_INITIAL_OWNER_EMAIL` / `MUKUROJI_INITIAL_OWNER_USERNAME`: 初期 owner の email と Cognito username
- `MUKUROJI_REQUEST_EMAIL_WEBHOOK_SECRET`: email adapter envelope の署名検証に使う 32–256 文字の secret。任意モジュール `mukuroji:requestEmail` を deploy するときだけ使います
- `MUKUROJI_REQUEST_TOKEN_HASH_SECRET`: request/reply capability の hash に使う別の 32–256 文字の secret
- `MUKUROJI_EDGE_ORIGIN_SECRET`: CloudFront が API request に付ける 32–128 文字の secret。一致した request だけ CloudFront が観測した viewer address を rate limit と Enterprise IP policy に使います。環境作成時に生成して secret store に保存し、毎回の deploy で同じ値を渡します。

API サーバーは `/api/workspace/access`, `/api/teams/projects`, `/api/work-items`,
`/api/teams/{teamId}/issues`, `/api/projects/{projectId}/issues`,
`/api/search`, `/api/saved-views`, `/api/audit/events`,
`/api/notifications`, `/api/documents`, `/api/automation/rules`, `/api/automation/templates`,
`/api/automation/inbound-webhooks`, `/api/recurring-work`,
`/api/automation/executions`, `/api/bulk-operations`, `/api/planning`,
`/api/auth/sso/discovery`, `/api/auth/sso/start`, `/api/auth/sso/exchange`,
`/api/enterprise/security`, `/api/scim/v2/{workspaceId}`,
`/api/analytics/query`, `/api/analytics/evidence`, `/api/analytics/reports`,
`/api/analytics/reports/{reportId}/snapshots`, `/api/analytics/export`
で各機能を提供します。ローカルでは Vite proxy により、
Web から `/api` を呼ぶだけで Floci 上の DynamoDB データを取得できます。

Analytics の権限、snapshot、schedule、forecast の契約は
[`docs/analytics.md`](docs/analytics.md) を参照してください。

Inbound webhook の管理 API は Workspace 管理者専用です。`/api/automation/inbound-webhooks` 以下で作成、pause/resume、rotate、revoke を行い、public sender は発行された `/api/automation/inbound-webhooks/{opaqueEndpointId}` へ署名済み JSON を POST します。Signing secret は create/rotate response で一度だけ返し、応答消失時の同一 key による recovery も 24 時間で失効します。Delivery idempotency receipt は、365 日保持する audit outbox の deterministic event ID 衝突期間を覆うため 400 日保持します。`provisioning` が完了しない場合は管理者が revoke して abort できますが、rotate 途中の abort も endpoint を終端失効させるため、Rule と sender を新しい endpoint へ再設定する必要があります。Revoke は durable cleanup intent を残し、即時削除後も schedule Lambda が inbound-only `DeleteSecret` 権限で 5 分間隔に recovery window 24 時間とその後の 5 分間の grace が終わるまで secret 削除を再試行し、期限直前に開始済みの late provisioning write も回収します。

Task / Issue の strict canonical schema、dynamic workflow、optimistic concurrency は
[`docs/work-items.md`](docs/work-items.md) を参照してください。

append-only event schema、activity/audit API、retention/redaction、consumer dedupe、backfill の契約は
[`docs/event-audit.md`](docs/event-audit.md) を参照してください。

Comment thread、mention/watch 通知、reaction、presence、realtime fallback の契約は
[`docs/collaboration.md`](docs/collaboration.md) を参照してください。

Notification event、Inbox state、filter/cursor、deep link、配信設定、期限通知の契約は
[`docs/notifications.md`](docs/notifications.md) を参照してください。

Versioned rule、signed inbound webhook、template、timezone/DST recurring、bulk dry-run/retry/undo、実行履歴の契約は
[`docs/automation.md`](docs/automation.md) を参照してください。

Cycle rollover、戦略階層、roll-up、timeline dependency、critical path の契約は
[`docs/planning.md`](docs/planning.md) を参照してください。

Request Form、public intake、queue/triage、attachment、email reply、Work Item conversion の契約は
[`docs/request-intake.md`](docs/request-intake.md) を参照してください。

SSO discovery、SCIM provisioning、custom role、MFA/session/IP policy、service account、
break-glass administrator の契約は
[`docs/enterprise-identity.md`](docs/enterprise-identity.md) を参照してください。

Document tree、block / whiteboard schema、同時編集、履歴、ACL、共有、検索、export の契約は
[`docs/documents.md`](docs/documents.md) を参照してください。

Web の mutation は operation と入力 fingerprint ごとに `MutationRequestContext` を1つ作り、同じ
in-flight request で共有します。transport failure 後は結果が不明な間だけ保持し、Workspace snapshot の
再取得に成功した時点で破棄します。自動再送は行わず、利用者の続行操作を新しい logical mutation として
扱います。Web API client の context 引数は必須です。

`MUKUROJI_WORKSPACE_AUDIT_PSEUDONYM_KEY` は generated file へ複製せず、API writer が
owner-only の root `.env` から読み込みます。
`ENTERPRISE_IDENTITY_TOKEN_HASH_SECRET` と `ENTERPRISE_SSO_STATE_SECRET` も generated file
へ複製せず、local backend deploy と `server:dev` が root `.env` の安定値を共有します。
これら2つの Enterprise secret は ready hook や Floci コンテナへ渡しません。

CDK stack は指定した Workspace 用の Workspace metadata と初期 active owner を DynamoDB に
idempotent に seed し、CloudFront の `/api` 経由で取得できます。ローカルと同じ demo の
タスクデータとチーム/プロジェクト階層は、`-c mukuroji:demoData=true` を付けて deploy した
場合だけ seed します（[cdk/README.md](cdk/README.md) の「Demo data」）。
AWS 環境で確認する場合は以下の順に実行し、最後に `bun run web:deploy` で Web を
出力された `WebUrl` へ配信してください。次の例は既存の user pool を使う場合です。stack に
user pool を作らせる場合は `COGNITO_USER_POOL_ID` と `COGNITO_USER_POOL_CLIENT_ID` を空にし、
`prepare-workspace-cognito.sh` を飛ばします。

```sh
export COGNITO_USER_POOL_ID=<user-pool-id>
export COGNITO_USER_POOL_CLIENT_ID=<password-public-app-client-id>
export COGNITO_SSO_USER_POOL_CLIENT_ID=<dedicated-sso-public-app-client-id>
export COGNITO_HOSTED_UI_DOMAIN=<pool-prefix>.auth.<region>.amazoncognito.com
export COGNITO_SSO_REDIRECT_URI=https://app.example.com/auth/sso/callback
export COGNITO_ENTERPRISE_IDP_NAME=<cognito-idp-name>
export MUKUROJI_WORKSPACE_DIRECTORY_ID=<workspace-directory-id>
export MUKUROJI_INITIAL_OWNER_EMAIL=<owner@example.com>
export MUKUROJI_INITIAL_OWNER_USERNAME=<cognito-username>
export MUKUROJI_WORKSPACE_AUDIT_PSEUDONYM_KEY="$(openssl rand -hex 32)"
export ENTERPRISE_IDENTITY_TOKEN_HASH_SECRET="$(openssl rand -hex 32)"
export ENTERPRISE_SSO_STATE_SECRET="$(openssl rand -hex 32)"
export MUKUROJI_REQUEST_TOKEN_HASH_SECRET=<different-at-least-32-random-characters>
export MUKUROJI_EDGE_ORIGIN_SECRET="$(openssl rand -hex 32)"
export MUKUROJI_ALARM_PRIMARY_TOPIC_NAME=<primary-standard-sns-topic-name>
export MUKUROJI_ALARM_SECONDARY_TOPIC_NAME=<secondary-standard-sns-topic-name>
export MUKUROJI_API_RUNTIME_CONFIGURATION_REVISION=2026-07-28-01
export MUKUROJI_APPLICATION_COMMIT_SHA="$(git rev-parse HEAD)"
export AWS_REGION=ap-northeast-1
export MUKUROJI_AI_BEDROCK_MODEL_ARN='arn:aws:bedrock:ap-northeast-1:<account-id>:inference-profile/jp.anthropic.claude-sonnet-4-6'
export MUKUROJI_AI_BEDROCK_INPUT_PRICE_PER_MILLION_TOKENS_USD='<reviewed-input-price>'
export MUKUROJI_AI_BEDROCK_OUTPUT_PRICE_PER_MILLION_TOKENS_USD='<reviewed-output-price>'
export MUKUROJI_AI_BEDROCK_DESTINATION_MODEL_ARNS='arn:aws:bedrock:ap-northeast-1::foundation-model/anthropic.claude-sonnet-4-6,arn:aws:bedrock:ap-northeast-3::foundation-model/anthropic.claude-sonnet-4-6'
# 外部 AI provider。次のどちらかの行頭の # を外します。どちらも外さないと diff と deploy は止まります。
# 初回: 空にして無効にします（使う場合は anthropic / openai / anthropic,openai のどれか）。
# export MUKUROJI_AI_EXTERNAL_PROVIDERS=
# 既存 stack の更新: 今の値を読んで、そのまま渡します。
# CURRENT_AI="$(aws cloudformation describe-stacks --region "$AWS_REGION" --stack-name Mukuroji \
#   --query "Stacks[0].Parameters[?ParameterKey=='AiExternalProviders'].ParameterValue" --output text)" \
#   && export MUKUROJI_AI_EXTERNAL_PROVIDERS="$CURRENT_AI" || unset MUKUROJI_AI_EXTERNAL_PROVIDERS
export MUKUROJI_API_ALLOWED_ORIGINS=https://app.example.com

bash scripts/prepare-workspace-cognito.sh
bun run cdk:build
bun run cdk:test
bun run cdk:synth
bun --filter cdk cdk diff Mukuroji \
  --parameters CognitoUserPoolId="$COGNITO_USER_POOL_ID" \
  --parameters CognitoUserPoolClientId="$COGNITO_USER_POOL_CLIENT_ID" \
  --parameters CognitoSsoUserPoolClientId="$COGNITO_SSO_USER_POOL_CLIENT_ID" \
  --parameters CognitoHostedUiDomain="$COGNITO_HOSTED_UI_DOMAIN" \
  --parameters CognitoSsoRedirectUri="$COGNITO_SSO_REDIRECT_URI" \
  --parameters CognitoEnterpriseIdpName="$COGNITO_ENTERPRISE_IDP_NAME" \
  --parameters WorkspaceDirectoryId="$MUKUROJI_WORKSPACE_DIRECTORY_ID" \
  --parameters WorkspaceAuditPseudonymKey="$MUKUROJI_WORKSPACE_AUDIT_PSEUDONYM_KEY" \
  --parameters EnterpriseIdentityTokenHashSecret="$ENTERPRISE_IDENTITY_TOKEN_HASH_SECRET" \
  --parameters EnterpriseSsoStateSecret="$ENTERPRISE_SSO_STATE_SECRET" \
  --parameters InitialOwnerEmail="$MUKUROJI_INITIAL_OWNER_EMAIL" \
  --parameters InitialOwnerUsername="$MUKUROJI_INITIAL_OWNER_USERNAME" \
  --parameters RequestTokenHashSecret="$MUKUROJI_REQUEST_TOKEN_HASH_SECRET" \
  --parameters EdgeOriginSecret="$MUKUROJI_EDGE_ORIGIN_SECRET" \
  --parameters AlarmPrimaryTopicName="$MUKUROJI_ALARM_PRIMARY_TOPIC_NAME" \
  --parameters AlarmSecondaryTopicName="$MUKUROJI_ALARM_SECONDARY_TOPIC_NAME" \
  --parameters ApiRuntimeConfigurationRevision="$MUKUROJI_API_RUNTIME_CONFIGURATION_REVISION" \
  --parameters ApplicationCommitSha="$MUKUROJI_APPLICATION_COMMIT_SHA" \
  --parameters AiBedrockModelId="jp.anthropic.claude-sonnet-4-6" \
  --parameters AiBedrockModelArn="$MUKUROJI_AI_BEDROCK_MODEL_ARN" \
  --parameters AiBedrockInputPricePerMillionTokensUsd="$MUKUROJI_AI_BEDROCK_INPUT_PRICE_PER_MILLION_TOKENS_USD" \
  --parameters AiBedrockOutputPricePerMillionTokensUsd="$MUKUROJI_AI_BEDROCK_OUTPUT_PRICE_PER_MILLION_TOKENS_USD" \
  --parameters AiBedrockDestinationModelArns="$MUKUROJI_AI_BEDROCK_DESTINATION_MODEL_ARNS" \
  --parameters AiExternalProviders="${MUKUROJI_AI_EXTERNAL_PROVIDERS?AiExternalProviders is not set}" \
  --parameters ApiAllowedOrigins="$MUKUROJI_API_ALLOWED_ORIGINS"

bun --filter cdk cdk deploy Mukuroji \
  --parameters CognitoUserPoolId="$COGNITO_USER_POOL_ID" \
  --parameters CognitoUserPoolClientId="$COGNITO_USER_POOL_CLIENT_ID" \
  --parameters CognitoSsoUserPoolClientId="$COGNITO_SSO_USER_POOL_CLIENT_ID" \
  --parameters CognitoHostedUiDomain="$COGNITO_HOSTED_UI_DOMAIN" \
  --parameters CognitoSsoRedirectUri="$COGNITO_SSO_REDIRECT_URI" \
  --parameters CognitoEnterpriseIdpName="$COGNITO_ENTERPRISE_IDP_NAME" \
  --parameters WorkspaceDirectoryId="$MUKUROJI_WORKSPACE_DIRECTORY_ID" \
  --parameters WorkspaceAuditPseudonymKey="$MUKUROJI_WORKSPACE_AUDIT_PSEUDONYM_KEY" \
  --parameters EnterpriseIdentityTokenHashSecret="$ENTERPRISE_IDENTITY_TOKEN_HASH_SECRET" \
  --parameters EnterpriseSsoStateSecret="$ENTERPRISE_SSO_STATE_SECRET" \
  --parameters InitialOwnerEmail="$MUKUROJI_INITIAL_OWNER_EMAIL" \
  --parameters InitialOwnerUsername="$MUKUROJI_INITIAL_OWNER_USERNAME" \
  --parameters RequestTokenHashSecret="$MUKUROJI_REQUEST_TOKEN_HASH_SECRET" \
  --parameters EdgeOriginSecret="$MUKUROJI_EDGE_ORIGIN_SECRET" \
  --parameters AlarmPrimaryTopicName="$MUKUROJI_ALARM_PRIMARY_TOPIC_NAME" \
  --parameters AlarmSecondaryTopicName="$MUKUROJI_ALARM_SECONDARY_TOPIC_NAME" \
  --parameters ApiRuntimeConfigurationRevision="$MUKUROJI_API_RUNTIME_CONFIGURATION_REVISION" \
  --parameters ApplicationCommitSha="$MUKUROJI_APPLICATION_COMMIT_SHA" \
  --parameters AiBedrockModelId="jp.anthropic.claude-sonnet-4-6" \
  --parameters AiBedrockModelArn="$MUKUROJI_AI_BEDROCK_MODEL_ARN" \
  --parameters AiBedrockInputPricePerMillionTokensUsd="$MUKUROJI_AI_BEDROCK_INPUT_PRICE_PER_MILLION_TOKENS_USD" \
  --parameters AiBedrockOutputPricePerMillionTokensUsd="$MUKUROJI_AI_BEDROCK_OUTPUT_PRICE_PER_MILLION_TOKENS_USD" \
  --parameters AiBedrockDestinationModelArns="$MUKUROJI_AI_BEDROCK_DESTINATION_MODEL_ARNS" \
  --parameters AiExternalProviders="${MUKUROJI_AI_EXTERNAL_PROVIDERS?AiExternalProviders is not set}" \
  --parameters ApiAllowedOrigins="$MUKUROJI_API_ALLOWED_ORIGINS"
```

`MUKUROJI_WORKSPACE_AUDIT_PSEUDONYM_KEY` は環境作成時に一度だけ `openssl rand -hex 32` などで生成し、64桁の小文字hex値を secret store に保存して、API deploy で再利用してください。通常の再 deploy で生成し直すと Workspace access の audit ID が変わります。

`MUKUROJI_API_RUNTIME_CONFIGURATION_REVISION` は1〜32文字のdeploy識別子です。APIの
code、またはruntime configuration secretへ入るparameter/resource値を変更するdeployごとに
新しい値へ進め、同じrevisionを異なる内容へ再利用しません。
`MUKUROJI_APPLICATION_COMMIT_SHA` はreview済みcheckoutのfull SHAに固定し、deploy後の
`GET /api/health`とproduction-like AI evaluationで同じ値を照合します。
API Gatewayのdefault routeは`live` Aliasを呼び出し、CloudFrontの`/api/*`はこのHTTP APIへ
転送します。runtime
configurationは1つの安定したsecretにまとめ、deployごとに同じsecretの値をin-placeで更新します。
deployを重ねてもsecretは増えません。各Lambda Versionは自分のrevisionを環境変数に持ち、loaderは
`AWSCURRENT`のrevisionが一致しなければ`AWSPREVIOUS`を読むため、Alias切り替え中の旧Versionも
自分のrevisionの設定で起動できます。CloudFormation rollbackはsecretの値も前のrevisionへ戻します。
secretはtransformを使わないv3 line envelopeでrevisionを保持し、各値はcanonical Base64として
保存します。NoEcho値もenvelopeへ直接入れ、Workspace audit pseudonym keyとDocument public-share
secretだけはnested secret ARNとして参照します。APIはrevision、全canonical key、nested secret
ARN/valueをすべて検証してから環境へ原子的に反映します。

SSO client は password client とは別に作成し、client secret なし、
`ExplicitAuthFlows=ALLOW_REFRESH_TOKEN_AUTH` のみ、OAuth server 有効、flow は `code` のみ、
scope は `openid email profile` のみ、callback は `COGNITO_SSO_REDIRECT_URI` の1件だけにします。
`SupportedIdentityProviders` も `COGNITO_ENTERPRISE_IDP_NAME` の1件だけとし、native login の
`COGNITO` を含めないでください。通常の password client に federation を同居させると、password login
で得た code を SSO exchange へ持ち込めるため、この構成は fail-closed で拒否されます。

Web と API は同じ CloudFront domain から配信するため、本番の Web は CORS を使いません。
CDK parameter `ApiAllowedOrigins` は HTTP API を直接呼ぶ別 origin（local の Vite など）だけに
使い、未指定時は `http://localhost:5173,http://127.0.0.1:5173` です。File bucket は
`ApiAllowedOrigins` に加えて CloudFront の origin からの presigned upload を自動で受け付けます。
認証に使う Cognito user pool は CDK parameter `CognitoUserPoolId` で固定し、
空のままなら stack が user pool、password client、初期 owner の招待を作ります（詳細は
[cdk/README.md](cdk/README.md) の Fresh deployment）。
Lambda は access token の issuer がその user pool と一致する場合だけ処理します。
Workspace partition は `WorkspaceDirectoryId`、初期 owner の小文字メールアドレスは
`InitialOwnerEmail` で指定します。Cognito の
`custom:directory_id` / `custom:workspace_id` は `WorkspaceDirectoryId` と一致させてください。
同じ `/api` から `/teams/projects`, `/teams/{teamId}/issues`,
`/projects/{projectId}/issues`,
`/api/workspace/access` などの Workspace invitation API も取得できます。

### Workspace invitation lifecycle

Workspace member と Cognito identity は分離して管理します。Cognito 認証に成功しても、
Workspace access table の member が `active` でなければ、Lambda はすべての業務 API を
`403` で拒否します。`deactivated` member や、`pending` / `revoked` invitation だけが残る
user は Project、Work Item、Issue API を利用できません。

招待 API は以下です。HTTP API を直接呼ぶ場合は `/api` prefix の有無をどちらも受け付けます。

- `GET /api/workspace/access`: current member、member/invitation 一覧、操作 capability
- `POST /api/workspace/invitations`: invitation 作成
- `POST /api/workspace/invitations/{email}/resend`: invitation 再送
- `POST /api/workspace/invitations/{email}/revoke`: invitation 取消
- `POST /api/workspace/invitations/{email}/cleanup/acknowledge`: Cognito の手動 cleanup 完了確認（`expectedVersion` 必須）
- `POST /api/workspace/invitations/{email}/reinvite`: 期限切れ・取消済み invitation の再招待
- `PATCH /api/workspace/members/{email}`: `expectedVersion` 付き role/status 更新

invitation は `provisioning`, `pending`, `delivery-failed`, `expired`, `revoked`,
`accepted` の状態を持ちます。Cognito user の ownership は `workspace-created`,
`pre-existing`, `ambiguous` で保存します。取消時に Cognito user を削除できるのは
`workspace-created` の未受諾 user だけです。`pre-existing` と、Cognito 作成成功後の
DynamoDB 確定失敗が疑われる `ambiguous` user は削除しません。

Cognito 成功後に DynamoDB 更新だけが失敗した場合、invitation は
`provisioning` / `ambiguous` から安全に再送できます。`NEW_PASSWORD_REQUIRED` 完了後の
membership 確定失敗は通常ログイン時にも再照合されるため、同じ password で再ログインして
復旧できます。owner の降格・利用停止は metadata の active owner count と member version を
同じ DynamoDB transaction で更新し、最後の active owner と自己停止を拒否します。

deploy 後は `bun run web:deploy` で Web を build し、stack の Web bucket へ配信します。Web は
同じ CloudFront domain の `/api` を呼ぶため、API の URL を設定する必要はありません。
local の Web から AWS の API を呼ぶときだけ、`ApiGatewayUrl` output を設定します。

```sh
AWS_REGION=ap-northeast-1 bun run web:deploy
# local の Web から AWS の API を呼ぶ場合
VITE_API_BASE_URL=<ApiGatewayUrl> bun run web:dev
```

fresh deploy、bootstrap 検証、rollback、PITR recovery の手順は [cdk/README.md](./cdk/README.md) を参照してください。

`PROJECT_DIRECTORY_ID` には CDK parameter `WorkspaceDirectoryId` と同じ値を指定します。
チーム/プロジェクト階層の table 名は CDK output の
`ProjectDirectoryTableName` で確認できます。

チーム所有 Issue の table と GSI を直接確認する場合は、CDK output の
`WorkItemsTableName` と `TeamIssueEventsTableName` を指定して以下を実行します。
`ISSUE_ID` を指定すると、その Issue の活動履歴 table も query します。

```sh
WORK_ITEMS_TABLE_NAME=<WorkItemsTableName> \
TEAM_ISSUE_EVENTS_TABLE_NAME=<TeamIssueEventsTableName> \
bun run issues:check-dynamodb

WORK_ITEMS_TABLE_NAME=<WorkItemsTableName> \
TEAM_ISSUE_EVENTS_TABLE_NAME=<TeamIssueEventsTableName> \
ISSUE_ID=<IssueId> \
bun run issues:check-dynamodb
```

CDK stack の demo seed は `-c mukuroji:demoData=true` のとき stack 作成時だけ、`WorkItemsTableName` が指す canonical store へ
`schemaVersion=2`, `revision=1` で投入します。手動 seed はローカル Floci 専用で、canonical store
だけを対象とし、既存 row は conditional write で保持します。

```sh
DYNAMODB_ENDPOINT=http://localhost:4566 \
MUKUROJI_LOCAL_AWS_RUNTIME=floci \
WORK_ITEMS_TABLE_NAME=<LocalWorkItemsTableName> \
bun run work-items:seed-dynamodb
```

この legacy seed は remote AWS endpointや未指定endpointでは停止します。本番データは guarded API/
workerまたは認可済みmigration workflowからだけ変更します。Canonical Work Item は現行 workflow
schema の必須 field をすべて持つ row だけを読みます。開発中の古い row は自動変換せず、削除して現行
seed または API から作り直します。

## 検証

Web:

```sh
bun run web:lint
bun run web:build
bun run web:build-storybook
```

CDK:

```sh
bun run cdk:build
bun run cdk:test
bun run cdk:synth
```

## 依存管理

依存追加や更新はルートから実行してください。`bun.lock` はルートに集約し、各 workspace 配下には追加しません。

```sh
bun install
```

## エージェント向け補足

作業ルールは [AGENTS.md](./AGENTS.md) を参照してください。
