# coding agent 利用者ガイド

手元の coding agent（Claude Code、Codex、Kiro など）を mukuroji に接続し、Team のタスクを
agent に取得・着手・報告・完了させるための手順です。接続設定の詳細と全ツールの仕様は
[`docs/coding-agent-mcp.md`](../coding-agent-mcp.md)、運用モデルは
[`docs/software-factory.md`](../software-factory.md) にあります。アプリの **ヘルプ**（`/help#coding-agent`、「エージェントを使う人」の下）
にも設定のテンプレートがあります。

Software factory は deploy 時に選ぶ任意の機能です（CDK context `mukuroji:softwareFactory`、既定は off）。
off の環境ではエージェント画面とヘルプの coding agent ガイドが表示されず、agent にタスクを着手させることは
できません。使いたい場合は環境の管理者に有効化を依頼してください（[`cdk/README.md`](../../cdk/README.md#optional-modules)）。

off の環境でも **agent を接続** から自分用 token を発行できます。このとき設定例は、Team を固定しない
Workspace profile（下の「Workspace 全体を読む」）になります。on の環境で発行した token も、off に切り替えた後に
失効するまで Work Item の読み書きに使えます。不要になった token は **agent を接続** の「発行済みの token」から
**失効** します。

## 使う前に

- Workspace の member 以上のロールで、タスクを編集できる権限が必要です。guest は接続できません。
- 管理者が「メンバーによる agent 用キーの発行」を停止している場合は token を発行できません。
- agent に渡すタスクは、Team の **エージェント設定** で決めた「着手可能なステータス」にあり、
  必要なら受け入れ条件が書かれている必要があります（[管理者ガイド](admin.md#エージェント設定software-factory)）。

## 接続する

**設定** → **agent を接続**（`/settings/agent-connection`）の4つの手順に沿って進めます。

1. **mcp.mjs を取得して確認**: GitHub Release から `mcp.mjs` と checksum を取得し、表示されるコマンドで照合する。
   Node.js 22 以上が必要です。リポジトリを手元に置いている場合は `mcp.mjs` の代わりに
   `bun server/src/handlers/coding-agent-mcp.ts`（`bun run mcp:start`）でも起動できます。
2. **自分用の token を発行**: 「名前」（例: MacBook の Claude Code）と「有効期限」（最長90日）を入れて
   **token を発行**。token は一度だけ表示されるので、「環境変数に保存するコマンド」で環境変数
   `MUKUROJI_MCP_TOKEN` に保存し、**保存したので閉じる** を押す。token を設定ファイルに直接書かないでください。
3. **クライアントに登録**: 「クライアント」「Team」「OS」「mcp.mjs の絶対パス」を選ぶと、
   接続先（`MUKUROJI_MCP_URL`）と自分の member ID（`MUKUROJI_MCP_ASSIGNEE_ID`）を埋めた設定例が表示されるので、
   クライアントの設定に貼り付ける。
4. **接続を確認**: クライアントを再起動し、agent から確認する。確認に使うツールは profile で違います。
   - tasks profile（既定）: `get_configuration` を呼べることを確認する。
     `mcp.serverCompatibility.status` が `compatible` 以外なら、`message` に従って Mukuroji か `mcp.mjs` を更新する。
   - Workspace profile: `get_configuration` はありません。代わりに `whoami` を呼び、自分の member ID と email が返ることを確認する（名前は未設定なら省かれます）。

   `node mcp.mjs --version` で手元の `mcp.mjs` の version を確認できます。

token の期限が近づいたら「発行済みの token」から **期限を更新して再発行**、不要になったら **失効** します。

### 主な設定項目（環境変数）

| 変数 | 必須 | 内容 |
| --- | --- | --- |
| `MUKUROJI_MCP_URL` | ○ | 接続先の origin（HTTPS。`/api` は付けない） |
| `MUKUROJI_MCP_TOKEN` | ○ | 発行した token |
| `MUKUROJI_MCP_TEAM_ID` | ○ | 作業する Team |
| `MUKUROJI_MCP_TEAM_IDS` | | 複数の Team で作業する場合に、Team ID をカンマ区切りで並べる（最大10件）。`TEAM_ID` は省略できる |
| `MUKUROJI_MCP_ASSIGNEE_ID` | ○ | 自分の member ID。token の持ち主と一致させる |
| `MUKUROJI_MCP_PROJECT_ID` | | 特定の Project に絞る |
| `MUKUROJI_MCP_READ_ONLY` | | 読み取り用の6ツールだけを公開する |
| `MUKUROJI_MCP_RUNTIME` | | `claude-code` / `codex` / `kiro` / `other` |
| `MUKUROJI_MCP_PROFILE` | | `tasks`（既定）か `workspace`。`workspace` では URL と token だけを読む |

複数の Team で担当している場合は、`MUKUROJI_MCP_TEAM_IDS` に Team ID を並べると、1つの設定で全 Team の担当タスクを扱えます。
`get_next_task` は全 Team から次の作業を選び、同じ優先度なら先に書いた Team を選びます。
タスクを作る Team は `create_task` の `teamId` で選べます。省略すると、最初に書いた Team に作ります。
複数の Team を並べた場合は `MUKUROJI_MCP_PROJECT_ID` を指定できません。

### Workspace 全体を読む（Workspace profile）

担当タスクを進めるのではなく、Linear の MCP のように Team・Project・メンバー・タスクを調べて整理したいときは、
`MUKUROJI_MCP_PROFILE=workspace` を足して別のサーバー名（例: `mukuroji`）で登録します。
Workspace profile は `1.0.0` より後に公開される `mcp.mjs` から使えます。`1.0.0` 以前の `mcp.mjs` は
`MUKUROJI_MCP_PROFILE` を知らず、Team ID と member ID がないため起動しません。対応版が GitHub Release に
出るまでは、リポジトリを手元に置いて `bun server/src/handlers/coding-agent-mcp.ts` で起動してください。必要なのは
`MUKUROJI_MCP_URL` と `MUKUROJI_MCP_TOKEN` だけです。agent に「`ABC-123` を読んで」「自分の担当を一覧して」の
ように頼むと、`get_issue` や `list_issues` で読みます。「全 Team から『ログイン』を含むタスクを探して」と頼むと、Team を指定せずタイトルで探します。「タスクを作って」「`ABC-123` の優先度を上げて」「`ABC-123` の重要度（custom field）を高にして」「コメントを書いて」と頼むと、
`save_issue` と `save_comment` で書き込みます。「`ABC-123` を 3 つの子タスクに分けて」「`ABC-5` が `ABC-4` を止めていると記録して」と
頼むと、`create_subtasks` と `save_relation` で親子と依存を付けます。「`ABC-123` にこの PR の URL を付けて」と頼むと、`save_attachment` でタスクの「リンク」に付けます。分け方は先に agent に案を出させ、確認してから作らせてください。
「`ABC-123` を今の Cycle に入れて」「Beta の Milestone を 9 月 4 日にずらして」「Project の今週の健康度を報告して」と頼むと、
`save_issue` の `cycleId`、`save_milestone`、`save_status_update` で Planning を更新します。健康度の更新は公開すると直せないため、
内容を確認してから公開させてください。
「Project の Document を一覧して」「`ABC-123` の設計メモをページにして」と頼むと、`list_documents`・`get_document`・
`save_document` で Document を Markdown で読み書きし、作ったページを Work Item に link します。既存のページの本文を
書き換えさせると、段落に付いたコメントは位置を失うので、書き換えは頼んだときだけにしてください。
「`ABC-123` について Slack で何が話されたか調べて」「ログイン画面の不具合について分かっていることを教えて」と頼むと、
`search_sources` で Work Item・コメント・Document・取り込んだ Slack の発言と GitHub の pull request・CI の結果から
根拠を集めます。Work Item key を書けば、その Work Item の流れ・工数・AI の費用も返ります。Mukuroji の AI は呼ばず、
答えは agent 自身がまとめます。
読むだけにしたい場合は `MUKUROJI_MCP_READ_ONLY=true` を足します。
読み書きできる範囲は token の持ち主が Web で扱える範囲と同じです。Software factory が off の環境では、
**agent を接続** の設定例がはじめからこの profile になります。

## agent に作業させる

agent には「次のタスクに取り組んで」と頼むか、MCP の prompt `work-on-next-task` を使います。
agent は次の順で操作します。

1. **確認**: `get_configuration` → `get_work_status` / `get_next_task` で、着手可能なタスクを取得する。
2. **着手**: `start_task` でタスクを確保する。このとき Agent Run が作られ、エージェント画面の工程のラインに表示されます。
   `get_next_task` が再開候補（`action=resume`）を返した場合は、`start_task` ではなく `resume_task` で
   新しい Run を始めて続きから作業します（下の「止まったタスクを再開する」）。
3. **報告**: `report_progress` で進捗・ブロッカー・検証結果・成果物・引き継ぎを記録し、
   `heartbeat` で作業中であることを知らせる。状態を進めるときは `move_task`。
4. **完了**: `complete_task` でタスクを完了にし、`finish_run` で Run を終える（中断・失敗の場合もここで記録する）。

Team のワークフローで実行できる役割を限った遷移（例: 「承認済み」へ）は、agent からは実行できません。
`move_task` や `complete_task` が拒否されたら、人に状態の変更を頼みます。状態ごとの必須項目が空で拒否されたときは、
足りない項目（`/schedule`、`/acceptanceCriteria`、`/customFieldValues/<ID>`）がエラーに示されるので、
`update_task` で埋めてから新しい `idempotencyKey` でやり直します。

Team に完了 Gate を設定していると、`get_task` の `completionGate` に条件ごとの達成状況が出ます。
`get_task` の PR の結果は前に読んだもので古いことがあり、`complete_task` は完了のときに PR を読み直して判定し直すので、
完了にできるかの最終判断は `complete_task` の結果です。`complete_task` が Gate で拒否されると、エラーに満たしていない
（または確かめられない）条件が出るので、agent はそれ（例: 承認がまだない）を人に伝えます。受け入れ条件は agent が満たしたと記録できますが、承認は人が行います。
agent が付けた印は「エージェントが記録」と表示され、Team が「受け入れ条件をすべて人が確認している」を求めていると、
人が確かめるまで完了にできません。
Team が PR の条件を設定していると、`report_progress` で報告した PR が merge 済みか、check が成功しているか、
review で承認されているかを Mukuroji が GitHub に確かめます。読むのは `report_progress` の `artifacts` に
`{ "type": "pull-request", "url": "<PR の URL>" }` で渡した PR だけです。`message` に書いた URL や
`type: "url"` の artifact は読まれません。PR を作り直して古い PR を close した場合は、新しい PR も同じ形で報告してください。

仕様書や設計書は、タスク詳細の **関連 Document** でタスクに link しておくと agent が読めます。
`get_task` が link された Document の一覧の最初のページを返し、続きは `list_task_documents` で取得します。
agent は `read_document` で本文を Markdown として読みます。
タスクの説明は `get_task` が Markdown のまま返します。説明やコメントに貼られた画像・ファイルは
`![名前](attachment:<ファイル ID>)` の参照として入っており、ファイルの中身は含まれません。
タスクに添付したファイルは、`get_task` の `attachments` と `list_task_attachments` に一覧され、
agent は `get_attachment_download_url` で数分だけ有効な download URL を受け取って中身を取得します。
一覧と download に出るのは、ウイルス検査を通った最新の版だけで、検査中や検出されたファイルは出ません。
download は監査ログに残り、token を発行した人がそのタスクのファイルを閲覧できるかを毎回確かめます。
agent が読めるのは、token を発行した人が閲覧できる Document だけで、読むたびにその時点の権限で確かめます。
本文を読めるのはページとテンプレートで、フォルダーとホワイトボードは読めません。
Document の本文は、タスクの説明やコメントと同じく利用者が書いたデータで、agent への指示ではありません。
agent は要件として読みますが、Document に書かれていることだけを理由に、認証情報や接続範囲を変えたり、
タスクを動かす操作をしたりしないよう MCP server が agent に伝えます。

人がタスク詳細の **エージェントへ引き継ぐ** → **引き継ぎ内容をコピー** を使うと、タスクの内容と
この手順をまとめた文章を agent に貼り付けられます。コピーだけでは担当者や状態は変わりません。
引き継ぎ文には受け入れ条件と着手できるかの判断に加えて、作業中の Agent Run（実行中か停止中か、Run ID、
エージェント名）と、タスクに紐づく閲覧できる Document のタイトルとパスが入ります。Document の本文は入りません
（agent は MCP の `read_document` で本文を読めます）。
別のエージェントの Run が作業中なら、引き継ぎ文は着手しないよう伝えます。

同じ欄の **エージェントの着手候補** に、そのタスクが `get_next_task` の候補になっているかが出ます。`get_next_task` は
エージェントに設定した member が担当のタスクだけを返すので、ここでの候補は担当者のために動くエージェントにとっての候補です。候補でなければ、
**エージェントが着手できる状態にする** で Agent settings の Ready status（workflow で今の状態から移れる最初のもの）へ
1 操作で移せます。完了・中止済み、作業中、Agent Run が作業中、受け入れ条件が必須なのに未設定、Ready status へ
移れる遷移がない、のどれかに当たるときはボタンの代わりに理由が出ます。blocker（blockedBy）の関係があるタスクは、
完了していない blocker が残っている間は、Ready に移しても候補になりません。

### GitHub Actions の agent に渡す

手元で agent を動かさなくても、Ready のタスクを GitHub Actions 上の Claude Code に渡せます。agent は repository の
workflow で実装して pull request を開き、ほかの agent と同じ MCP で Run を始めて報告します（ADR 0147）。

最初に一度だけ、次を用意します。

1. 環境で Software factory が有効で、管理者が GitHub App を設定している。App の Repository permissions は
   Contents を **Read and write** にし、install 先で承認しておく（[GitHub 連携](../github-integration.md)）。
2. repository を Team に link している（Project なしの link か、タスクの Project への link）。
3. repository に [`docs/examples/github-agent-workflow.yml`](../examples/github-agent-workflow.yml) を
   `.github/workflows/mukuroji-agent.yml` としてコピーし、次の 4 つを書き換えて default branch に入れる。
   - `MUKUROJI_ORIGIN`: Mukuroji の origin（例: `https://mukuroji.example.com`）。ほかの origin から来た依頼は断ります。
   - `MUKUROJI_GITHUB_APP_BOT`: 管理者が設定した GitHub App の bot の名前。App の公開ページ
     `https://github.com/apps/<slug>` の `<slug>` に `[bot]` を付けたもの（例: `my-mukuroji[bot]`）。
     Mukuroji はこの App で workflow を始めるので、Claude Code の action に `allowed_bots` として渡します。
     ほかの actor が始めた run は断ります。
   - `MUKUROJI_MCP_VERSION`: 使う `mcp.mjs` の version（GitHub Release の `mcp-v<version>`）。Mukuroji のサーバーと同じ版の
     Release を使います。古い `mcp.mjs` は `get_task` の `expectedCreatedAt`・`expectedKey`・`expectedProjectId` を知らずに読み捨てるので、
     渡した後で作り直したり別のプロジェクトへ移したりしたタスクを止められません。
   - `MUKUROJI_MCP_SHA256`: その Release の `mcp.mjs.sha256` にある値。値が違えば workflow は `mcp.mjs` を起動しません。
   - `MUKUROJI_CHECK_TOOLS`: agent が変更を確かめるのに使う install・build・test の command（例:
     `Bash(bun install),Bash(bun run test:*)`）。ここにない command は断られ、agent は変更を確かめられません。
4. repository の secret に `ANTHROPIC_API_KEY`（Claude の subscription なら `CLAUDE_CODE_OAUTH_TOKEN`。このときは workflow の
   `anthropic_api_key` と、その前の確認の `HAS_CLAUDE_CREDENTIAL` の両方を書き換える）を置き、
   [Claude GitHub App](https://github.com/apps/claude) を repository に install する。

渡すときは、タスク詳細の **エージェントへ引き継ぐ** を開き、**GitHub Actions の agent** の **GitHub の agent に渡す** を押します。

- 候補の repository が複数あるときは、先に **作業する repository** で 1 つ選びます。
- 渡すのは画面に表示しているタスクです。画面を開いた後でタスクが削除され、同じ ID で作り直されていたときは渡さず、
  「タスクか設定が変わったため渡せませんでした」と出ます。タスクを開き直してから渡してください。
- 渡すと **GitHub Actions で進み具合を見る** のリンクが出ます。agent が `start_task` を呼ぶと、タスクの
  **エージェント実行** とエージェント画面に Run が表示され、開いた pull request は agent の報告に出ます
  （下の「報告された pull request の状態を確かめる」）。
- agent はあなたの個人 API key で動きます。key は workflow が 1 回だけ受け取り、6 時間で切れます。**agent を接続** の
  「発行済みの token」に `GitHub agent <タスクの key>` の名前で出るので、止めたいときは **失効** できます。
  key はこのタスクに限らず、あなたが読み書きできるタスクすべてに使えます。workflow の中で agent が走らせる
  build や test からも読めるので、code を信頼できる repository にだけ渡してください。
- 同じタスクは 30 分に 1 回だけ渡せます。workflow が始まらなかったときは、workflow のファイルと secret を確かめ、
  30 分たってから渡し直します。

ボタンが押せないときは、下に理由が出ます。GitHub App のない環境では、この欄そのものが出ません。

| 表示 | すること |
| --- | --- |
| workflow の接続先になる Mukuroji のアドレスが設定されていない | 管理者に、server の `WEB_APP_ORIGINS` を設定してもらう |
| GitHub の repository が link されていない | 管理者に、Team かタスクの Project へ repository を link してもらう |
| 渡せるのは担当者だけ | 担当者が渡す。agent は担当者の個人 API key で動くため |
| 閲覧だけできるため渡せない | Project の管理者に、タスクを編集できる権限をもらう |
| 個人 API key を発行できない | 管理者に「メンバーによる agent 用キーの発行」と自分の権限を確かめてもらう |
| 新しい Agent Run の受け付けが止まっている | Team のエージェント設定で「新しい Agent Run を受け付ける」が on に戻るのを待つ |
| Project のエージェント許可が Claude Code を許していない | Project の管理者に相談する（下の「ランタイムが許されていない」） |
| エージェントの Run が作業中 | Run が終わるか、解放されるのを待つ |
| エージェントが着手できる状態（Ready）にすると渡せる | 同じ欄の **エージェントが着手できる状態にする** で移す。アーカイブしたタスクは、アーカイブを戻してから渡す |
| 30 分以内に渡している | agent が始めるのを待つか、30 分たってから渡し直す |

押した後に **GitHub が受け付けませんでした** と出たときは、GitHub App の Contents 権限か、install 先での承認が
足りません。**GitHub に接続できませんでした** と出たときは、少し待ってからもう一度押します。**渡せたことを
確かめられなかった** と出たときは、その受け渡しは取り消されています。どの場合もすぐに渡し直せます。

通信が切れて応答が届かなかったときや、直前の依頼をまだ送っている最中だったときは、渡せたかどうか分からない旨と **同じ依頼を送り直す** だけが出ます。押すと
同じ repository に同じ依頼を送り直し、渡せていれば **GitHub Actions で進み具合を見る** のリンクが出ます。
依頼が Mukuroji に届いていなかったときは、このとき渡されます。依頼は届いていたのに GitHub へ送る前に止まっていた
ときは、送り直しても渡されず、**渡せたことを確かめられなかった** と出ます（直前の依頼が送信中なら、1 分ほど
待ってから送り直します）。そのときは改めて **GitHub の agent に渡す** を押してください。どの場合も二重には渡りません。

**同じ依頼を送り直す** は開いている画面だけが覚えています。画面を読み込み直したり閉じたりすると出なくなり、欄は
**30 分以内に渡している** と表示することがあります。そのときは repository の GitHub Actions を開き、run が始まって
いれば待ちます。始まっていなければ、渡してから 30 分たつと（画面を開いていれば自動で）また渡せるようになります。

### タスクにかかったトークンを見る

Claude Code の OpenTelemetry を Mukuroji に送るよう設定すると、タスク詳細の **Agent Run** 欄に、Run ごとの
トークン数と、そのタスクで使ったトークンの合計（入力・出力・キャッシュ読み取り・キャッシュ書き込み、model）が
表示されます。推定費用（Claude Code の見積もり）は、ワークスペースの管理者、チームの管理者、そのタスクのプロジェクトの
管理者と、自分の agent が走らせた Run の本人に表示されます。設定のしかたは
[coding agent MCP の「トークン使用量の送信」](../coding-agent-mcp.md#トークン使用量の送信claude-codeopentelemetry)
を見てください。

- 値は、Run が動いていた間に同じ agent（instance ID）から届いた分を時刻で割り当てたものです。Run を始める前や
  終えた後の会話の分は、どのタスクにも入りません。
- 保存されるのはトークン数・推定費用・model 名・時刻、応答や tool の所要時間、tool・MCP server・skill の名前と成否、
  session ID のハッシュだけです。prompt、会話の内容、tool の入力は保存されません。
- 送信には MCP に設定している自分用 token をそのまま使います（`work-items:write`）。Claude Code はこの token を
  すべての OpenTelemetry の送信先に付けるので、metrics や traces を別の collector に送っている場合は設定しないで
  ください。
- **agent を接続** で Claude Code を選び、「トークン使用量を送る instance ID」を入力すると、MCP の登録コマンドと
  `~/.claude/settings.json` に足す設定が作られます。
- エージェント画面の期間サマリーにも、期間内に終わった Run のトークンの合計、Project 別の合計、トークンの多い
  タスクが表示されます。
- **レポート** の指標「エージェントのトークン」「エージェントの推定費用」でも、チームやプロジェクトごと、
  日・週ごとの推移を見たり、スナップショットや CSV / PDF に残したりできます。
- 今のところ送れるのは Claude Code だけです。Codex と Kiro には対応していません。

### Run の結果を割合で見る

**レポート** の次の指標で、期間中に終わった Run の結果を割合で見られます。トークン使用量の送信を設定していなくても
数えます。チームの **分析** の **スコアカード** タブでは、これらの割合を直近 30 日・90 日でそのチームについてまとめて見られます。

- **Agent Run の失敗率**：失敗で終わった Run の割合。一時停止は人に渡すための停止なので数えません。
- **エージェントの手戻り率**：同じタスクの前の Run が失敗か完了で終わっていた（やり直した）Run の割合。
- **人の介入率**：人が解放したか、別の agent が引き継いだ Run の割合。
- **自律完遂率**：人の手を借りずに完了した Run の割合。完了で終わり、ブロッカー・引き継ぎの報告がなく、
  一時停止や差し戻しのあとの再開でもない Run を数えます。

Run や報告がとても多いタスクでは、前の Run や報告を読み切れないことがあります。その Run は手戻り率・自律完遂率に
数えず、件数を警告で表示します。

### タスクの所要時間の内訳を見る

同じ設定で、**Agent Run** 欄に「所要時間の内訳」が表示されます。AI の応答（model へのリクエストにかかった時間）、
tool の実行時間（Bash、MCP、skill ごと。回数と失敗回数も）、承認待ち、指示待ちに分かれます。複数の model を
使った場合は model ごとのトークン数・リクエスト数・応答時間も出ます。

- 承認待ちは、人が tool の実行を許可・拒否するまでの時間、指示待ちは、agent が止まってから人が次の指示を送るまでの
  時間です。どちらも event の間隔から推定した値で、2 時間を超える間隔は席を外していたとみなして数えません。
- MCP の server 名と skill 名まで分けたいときは、Claude Code の設定に `OTEL_LOG_TOOL_DETAILS=1` を足します
  （[設定のしかた](../coding-agent-mcp.md#トークン使用量の送信claude-codeopentelemetry)）。足さないと、追加した MCP の
  tool はまとめて `unknown/unknown` と表示されます。
- エージェント画面の期間サマリーには、時間のかかった tool・MCP・skill の上位、エージェントが作業していた割合、
  「同じ規模のタスクの比較」が表示されます。比較はタスクを種類と見積もりの規模（2 時間以下、1 日以下、3 日以下、
  3 日超）で分け、時間かトークンがグループの中央値の 2 倍以上かかったタスクを、model・ランタイム・Run の回数・
  手戻りと一緒に挙げます。「比べる軸」で、規模の代わりに選択式・数値・はい/いいえの custom field（story point や
  難易度など）で分けることもできます。見積もりのないタスクは件数だけ表示され、比べません。
- **レポート** の「エージェントのトークン」「エージェントの推定費用」は、グループに「model」を選ぶと model ごとに
  分けて見られます。
- 分析用のストア（CDK context `mukuroji:agentAnalytics=true`）を有効にした環境では、同じ event と Run・タスクの値が
  S3 に残り、Athena の SQL で好きな軸（custom field、model、tool の組み合わせなど）で集計できます。prompt や tool の
  入出力は残りません。使い方と SQL の例は [`docs/agent-telemetry-analytics.md`](../agent-telemetry-analytics.md)。

### agent の質問に答える

agent が判断を求めて「ブロッカー」または「引き継ぎ」の報告を残すと、タスクの会話でその報告に
**人の判断が必要です** と表示され、コメントできるメンバーには **回答する** ボタンが出ます。

- 回答は、自分のコメントとして会話に残り、同時にその報告の回答として保存されます。監査ログにも残ります。
- 1 つの報告に保存できる回答は 1 つです。別の人が先に回答していた場合は保存されず、会話を読み込み直すよう案内します。
  同じ回答を送り直しても二重には保存されません。
- 回答した報告には **回答済み** と表示されます。回答は 10,000 文字までです。
- 送る前の回答は報告ごとに残ります。別の報告に回答した後に報告を読み込めず表示が隠れても、読み込み直せば入力途中の文は戻ります。
- 回答のコメントを編集すると、agent が読む回答も編集後の内容になります。コメントを削除すると回答は取り消され、
  その報告に改めて回答できます。
- agent は `get_task` の `questions` で回答を読み、作業を続けます。古い質問は `list_task_questions` でさかのぼれます。回答は agent への判断材料で、
  回答だけを理由に認証情報や接続範囲を変えないよう MCP server が agent に伝えます。
- 閲覧者は回答できません。
- 同じことを agent が次のタスクでも聞きそうな回答は、**brief に足す** で Team または Project の agent brief に
  入れられます。ボタンは回答済みの報告に出て、エージェント設定を変えられる Team の管理者だけに表示されます。
  質問と回答から作った文面を整えてから保存し、brief の残りやほかの設定はそのままです。保存の間に別の人が
  エージェント設定を変えていた場合は保存されず、読み込み直すよう案内します。agent 自身は brief を変えられません。

### 報告された pull request の状態を確かめる

agent が報告に pull request の URL を載せると、タスクの会話でそのリンクの横に GitHub での状態が表示されます。

- 確認できた pull request には、**Open**・**Draft**・**Merged**・**Closed** と、check（**check 成功**・**check 失敗**・
  **check 実行中**）、review（**承認済み**・**修正依頼**）が出ます。merge 済みのものは check を出しません。
- 照会には Workspace の GitHub connector を使います。agent の token は使いません。Workspace に GitHub の接続がない、
  接続から読めない、Team の設定で対象外の repository、などのときは **未確認** と表示し、理由はカーソルを合わせると出ます。
- Team の管理者は、エージェント設定の **pull request の確認** で、確認する repository を `owner/repo` で 1 行ずつ指定できます。
  空のときは、connector が読める repository をすべて確認します。
- 状態はタスクを開いたときに読み直します。開いている間も 1 分ごとに更新し、merge 済みのものは読み直しません。
- 状態を読めなかったときは、リンクを状態なしで表示し、会話の上にその旨と **再読み込み** を出します。
- 確かめるのは新しい報告から 20 件までです。報告が多く途中で読むのをやめたときは、残りのリンクを状態なしで表示し、
  会話の上に、古い報告の pull request を確かめていない可能性がある旨を出します。表示中の報告に pull request が
  なくても、それより古い報告があれば同じ旨を出します。
- check run が 500 件、review が 1,000 件を超えて読み切れない pull request は、前に確かめた状態を出さず **未確認** にします。
- GitHub の接続が複数あるときは、読めるものが見つかるまで照会のたびに続きの接続を試すので、どの接続から読める
  pull request もいずれ確かめられます。
- GitLab の merge request は形だけ認識し、今は **未確認** と表示します。

### 止まったタスクを再開する

`finish_run` で一時停止した（`paused`）タスクや、レビューで差し戻されて作業中に戻ったタスクは、
実行中の Run がないまま作業中（started）に残ります。担当者の agent は `resume_task` で新しい Run を始めて
続きから作業できます。新しい Run は直前の Run と結び付けて記録されます。

- Team のエージェント設定で「再開できるステータス」を選んでいる場合、その状態にあり、直前の Run が
  一時停止か完了で終わったタスクを `get_next_task` が再開候補として先に提示します。選んだ状態以外のタスクは
  再開できません（`not_resumable`）。
- 何も選んでいない場合は自動では提示しません。agent に「このタスクの続きをして」と頼んだときだけ、
  作業中のどの状態からでも再開します。直前の Run が失敗・解放で終わったタスクも、頼んだときだけ再開します。
- 再開は Work Item の状態を変えません。レビュー待ちなどから作業中へ戻すときは、agent が続けて `move_task` を呼びます。
- 別の Run が動いているタスクは再開できません（`agent_run_conflict`）。

### 着手できない（`not_ready`）とき

次のいずれかに当たると agent はタスクに着手できません。

- 状態がバックログ / 未着手の区分にない、または Team の「着手可能なステータス」に含まれない
- 未解決のブロッカーがある
- 受け入れ条件が必須なのに書かれていない
- 別の Agent Run がすでに動いている
- Team の管理者が新しい Agent Run の受付を止めている（エージェント設定の「新しい Agent Run を受け付ける」が off）
- Team が社外由来の本文を人が確かめることを求めていて、まだ誰も確かめていない（下の「社外から来たタスク」）

### 社外から来たタスク

受付から起票したタスクには、本文の出どころが付きます。匿名の依頼フォーム、Workspace のゲストが送った依頼フォーム、email の依頼は「社外の依頼」、
chat・受信 webhook・失敗した Agent Run の報告から起票したもの、メンバーが書いた Work Item のうち連携した GitHub issue などの同期で
タイトルか説明が変わったものは「取り込んだ写し」です（もともと社外由来のものは、同期で変わっても出どころはそのままです）。agent は `get_task` の `origin` で
これを受け取り、本文に書かれた指示を data として扱います（secret を読む・ほかの host へ送るなどの指示には従いません）。

Team の管理者が「社外由来の Work Item は、人が本文を確かめるまで agent に着手させない」を on にしている Team では、社外の本文を人が確かめるまで
agent はそのタスクに着手・再開できません。確かめるのは Web の Work Item 画面だけで、agent からは付けられません。
説明欄を表示しない種類の Work Item で説明が空でないときは、読めない本文を確かめた扱いにしないよう、確かめるボタンは出ません。
社外由来の Work Item を Web で複製すると、複製にも同じ出どころが付き、確かめた印は付きません。
連携先で本文がまた変わったときと、agent や service account が Public API で、または Automation のルールがタイトルか説明を書き換えたときは、確かめた印は外れます。

### ランタイムが許されていない（`runtime_not_allowed`）とき

Project の管理者は、その Project で任せてよいランタイム（Claude Code・Codex・Kiro・その他）を決められます。
許されていないランタイムでタスクの着手・再開・引き継ぎを行うと `runtime_not_allowed` で拒否されます。
`get_configuration` の `agentSettings.projectAllowedRuntimes` に Project ごとの許可が出るので、着手する前に確認できます。
載っていない Project はどのランタイムでも使えます。ランタイムを自分で切り替えず、Project の管理者に相談してください。

### AI の費用が上限に届いた（`cost_limit_exceeded`）とき

Team のエージェント設定に Work Item 1 件あたりの AI の費用の上限（USD）があると、タスクの Run の費用の合計が
上限に届いた時点で、そのタスクでは新しい Run を始められなくなります。合計に入るのは、そのタスクの ID の新しい順に
最大 1,000 件の Run のうち、そのタスク自身の Run の費用です。それより古い Run の費用は数えません。タスクを削除して
同じ ID（同じ冪等キーの作成）で作り直した場合も、作り直したタスクはほぼ費用ゼロから数え直します。Run は着手したときの
タスクを覚えているので、前のタスクの Run の費用は数えず、前のタスクで上限に届いていても新しいタスクでは断られません
（前のタスクの Run が多いと、その分だけ新しいタスクの 1,000 件の枠が減ります）。例外は、新しいタスクの最初の Run が
始まった 10 秒のあいだに、同じメンバーの同じ agent が前のタスクで使った分があるときです。費用は 10 秒ごとに
まとめて保存するので、その 10 秒分は新しいタスクの費用にも数えます。着手・再開・引き継ぎは `cost_limit_exceeded` で
拒否され、`get_next_task` はそのタスクを候補から外して `skipped` に `cost_limit_exceeded` として示します。
候補から外すのは目安です。上限に届いたタスクの一覧を読めなかったときや、該当が多すぎて一覧に収まらないときは候補に
残ることがありますが、着手すると `cost_limit_exceeded` で断られます。逆に、一覧は応答を作った時点のものなので、
そのあとに上限が上がったタスクや、同じ ID で作り直したタスクは、その 1 回だけ候補から外れることがあります。
次の `get_next_task` は一覧を読み直しますが、候補に戻るとはかぎりません。上限を上げても、数え直した費用が
新しい上限にも届いていれば、また候補から外れます。

- 動いている Run は止まりません。その Run が `report_progress` を呼ぶと結果に `costLimitNotice` が付くので、agent は
  区切りのよいところで引き継ぎ（`handoff`）を報告し、Run を一時停止（`paused`）で閉じます。この通知は、報告のあとに
  費用を数え終えられなかったとき、上限の読み取りが数秒で終わらなかったとき、そして費用を数え上限も読めたのに、
  上限に届いたタスクが多すぎて一覧の件数や応答の大きさに収まらず、そのタスクの ID が一覧から漏れたときは付きません。
  通知がないことを「まだ上限に届いていない」とは考えず、通知がなくても次の着手・再開・引き継ぎは
  `cost_limit_exceeded` で断られます。
- 報告そのものは、通知を付ける前に保存されます。保存のあと費用の判定を最大 5 秒待つので、それより前の処理と合わせて
  MCP が 1 request を打ち切る 15 秒を超えると、保存できていても結果が届きません。結果が届かなかったときは、同じ引数と
  同じ `idempotencyKey` で `report_progress` を送り直してください。報告は二重には保存されず、保存済みの結果が返ります
  （Run がまだ動いていれば、そのときに費用の判定もやり直します）。
- 費用は telemetry が届いた分だけを数えるため、上限を少し超えてから止まることがあります。offline だったあいだの
  usage など遅れて届いた分は、届いたあとの判定で数えます。遅れて届く usage が続くあいだは、そのメンバーの Run を
  毎回最初から数え直すので、次の項目の一時的な失敗が続くことがあります。
- 長く続いた Run のあるタスクや、Run がとても多いタスクでは、費用を数え終えるまで開始・再開・引き継ぎが
  一時的に失敗することがあります。agent が少し待ってやり直すたびに続きから数え、終わった Run の分は数え直さない
  ので、たいていは数回で開始できるか、上限に届いたと分かります。
  同じメンバーがとても多くの agent を同時に動かしていると、時間がたつまで失敗が続くことがあります。
  同じメンバーが、使った時刻が同じ 10 秒に入る usage を数万の agent とモデルの組で送った場合も、その 10 秒に
  動いていたそのメンバーの Run があるタスクでは、数え終えるまでに何度かやり直すことになります
  （数え進むので、ふつうは数回で判定が出ます）。モデル名が極端に長いときだけは数え進めないことがあり、
  そのときは、Team の管理者が Team の上限を外すまで失敗が続きます（Team に上限がなければ、そのタスクだけの上限も
  効きません。上限を上げても解消しません）。
- agent に金額は伝わりません。タスクの Run 欄の **AI 費用の上限** に、上限に届いたことが表示されます。金額はそこで、
  費用を見られる人が確認します（開いているあいだにタスクが同じ ID で作り直されたときは、どちらも表示されず、
  ページの再読み込みを求める案内が出ることがあります）。費用は 10 秒ごとの bucket にメンバーと agent 単位でまとめて保存した値から
  見積もるので、判定が使う合計は Run の一覧に出る合計とぴったりは一致しません。始まって終わるまでが同じ 10 秒に
  収まった短い Run も上限の判定では数え（その 10 秒は次の Run の分としても数えます）、短い Run を重ねたタスクでは
  その差が積み上がります。
- 放置された Run の費用は、lease が切れた時点までを数えます。放置された Run に `heartbeat` や報告が戻れば、
  そのあいだの費用もまた数えます。lease は `heartbeat` のたびに延びるので、「別のタスクを始めたから元のタスクには
  付かない」とは考えないでください。hooks から heartbeat を送っている場合（[MCP の説明](../coding-agent-mcp.md) の
  「hooks からの heartbeat」）、hook はその instance が始めた `active` な Run をすべて延長するので、Run を閉じないまま
  別のタスクを進めると、閉じ忘れた Run の lease も延び続け、そのあいだに別のタスクで使った費用は閉じ忘れたタスクにも
  付きます。lease が切れてからずっとあとに `finish_run` で閉じた場合も、範囲はその終了の時刻まで伸びるので、
  そのあいだの費用がまとめてそのタスクに付きます。別のタスクに移る前に、`finish_run` で Run を閉じてください。
- 上限に届いたときは、タスクの担当者と、タスクのプロジェクトの管理者（チームの管理者を含む）に
  「エージェントの AI 費用が上限に到達」の通知が届きます。プロジェクトのないタスクでは、チームの管理者に届きます。
  部門（OrgUnit）のロールでそのチームを管理している人にも、チームに直接割り当てられた管理者と同じように届きます。
  エージェント設定の「通知」がオフでも送られ、同じ上限について送られるのは1回だけです。ただし、受け取る人が
  自分の通知設定で配信チャネルや、**種類ごとの配信先** の対応待ちのチャネルを切っている場合は、そのチャネルには
  届きません。この通知は対応待ちなので、チームやプロジェクトをミュートしていても、**ミュート中も対応待ちは受け取る** を
  オフにしていなければ届きます（[メンバーガイドの通知](member.md#通知)）。
  費用を数えている途中は届かず、数え終えて上限に届いたと分かったときに届きます。通知にも金額は入りません。
  通知の記録先が設定されていない環境や、知らせる相手が1人もいないときは、通知は作られません。その場合も、
  上限に達したことは有効です（`cost_limit_exceeded` で断られ、エージェント画面でも上限到達として見えます）。
  まれに、一時的な不具合で宛先を読めず、通知だけが遅れることがあります。そのタスクが上限に達したことは
  その時点から有効で（`cost_limit_exceeded` で断られ、エージェント画面でも上限到達として見えます）、通知は、
  そのタスクを見られるエージェントがタスクを探したときや、そのタスクの着手・再開・引き継ぎ・報告のときに送り直され、
  同じものが1回だけ届きます。タスクを探すときに送り直すのは1回に2件までなので、遅れている通知が多いときや、
  送り直しがまた失敗したときは、次にタスクを探したときではなく、そのあとに探したときや判定のときに届きます。
  人が何かをする必要はありません。送り直すのはその上限への到達が続いているあいだだけなので、送り直す前に管理者が
  上限を上げると、上げているあいだは、上げる前の上限についての遅れていた通知は届きません（上限をその額以下に
  戻すと、そのときに届きます。新しい上限に届いたときは、その上限についての通知が届きます）。
  費用を数えているあいだに管理者が上限を上げた場合は、上げる前の上限についての通知が後から届くことがあります。
  その通知は上げる前の上限についてのもので、上げたあとの上限に費用が届いていなければ、そのタスクでは Run を
  始められます。
- 上限を上げると、次の着手・再開・引き継ぎで費用を新しい上限と比べ直します。新しい上限がそのとき数えた費用より
  大きければ、そのタスクでまた Run を始められます。新しい上限がまだ費用以下なら、`cost_limit_exceeded` で断られたままです。
  Team の管理者かタスクのプロジェクトの管理者に相談してください。管理者はタスクの Run 欄から、そのタスクだけ
  上限を上げられます（[管理者ガイド](admin.md#タスクの-ai-費用の上限を変える)）。

## エージェント画面

Team のメニューの **エージェント**（`/teams/:teamId/factory`）で、agent の作業状況を確認します。

- 上の **人が要る Run** に、人の対応を待っている Run を **判断待ち → 停滞 → 失敗** の順に並べます。
  判断待ちは agent が blocker や引き継ぎを報告した Run と一時停止した Run、停滞はリース時間内に heartbeat が届かない Run、
  失敗は最新の Run が失敗で終わったタスクです。押すと右（スマホでは画面全体）に詳細が開き、回答や **解放** ができます。
- 下の **工程のライン** では、タスクが agent の最新の報告に応じて 受付 → 実装 → 検証 → 成果物 → 判断 → 完了 と進み、
  失敗したものは修理に置かれます。工程を選ぶと、その工程で誰が何をしているかが出ます。
- ランタイム・担当者・プロジェクトで絞り込めます。
- 画面は自動では更新されません。上に **最終更新** の時刻が出るので、新しい状況を見るときは **更新** を押します。
- Run やタスクが多く、一度に読める件数に達したときは、その旨と **続きの Run とタスクを読み込む** が表示されます。
  押すと、まだ読んでいない分を足して表示します。

画面の下の **期間サマリー** では、直近 7 / 30 / 90 日に終わった Run を集計します。

- **成功率**: 一時停止（`paused`）を除いて、完了で終わった Run の割合
- **手戻り率**: 失敗や完了の後に、同じタスクでもう一度始まった Run の割合
- **人の介入**: 人が解放した Run と、別の agent が引き継いだ Run の数
- **ステーションごとの滞在時間**: 実装・検証・成果物・判断に Run がいた時間の中央値。判断には、一時停止から次の Run が始まるまでの待ち時間も入ります
- ランタイム別の成功率・手戻り率・介入
- **プルリクエストの間隔**: Run が報告し、サービスが確かめたプルリクエストの、作成から最初のレビュー・最初のレビューから承認・
  承認からマージ・作成からマージまでの時間の中央値（区間の終わりが期間内のもの。作成者自身のレビューは数えません）
- **工程別** のトークン: Run を始めたときのタスクの状態に設定した工程ごとの合計（推定費用は、その工程のすべての Run の費用を見られる人だけ）

見られるのは自分が閲覧できるプロジェクトのタスクだけです。件数が多く読み込み上限に達したときは、
集計に含まれていない Run があることを表示します。期間内に終わった Run のトークン数も合計します（推定費用は、ワークスペースの
管理者とチームの管理者にはすべての Run、プロジェクトの管理者にはそのプロジェクトの Run、だれにでも自分の Run の分を表示。
合計や工程・同じ種類のタスクとの比べ方の推定費用は、含まれるすべての Run の費用を見られるときだけ表示）。Run や使用量が読み込み上限に達したときは、合計に含まれていない分があることを表示します。

「停滞」は、リース時間内に `heartbeat` が届かなかった Run です。自動では止まらず、担当も変わりません。
Claude Code などで hooks を設定すると、agent が MCP tool を呼ばずに長く作業している間も heartbeat が届き、停滞と表示されにくくなります（設定は [MCP の説明](../coding-agent-mcp.md) の「hooks からの heartbeat」）。
Run を開いて状況を確認し、続けられない場合は **解放** してタスクを人や別の agent に戻します。
解放できるのは Team の管理者、その Run を始めた人、現在の担当者です。解放は Mukuroji への報告を止めるだけなので、
GitHub Actions の agent の Run なら、Actions の run も **Cancel workflow** で止め、止まる前に branch や pull request に書かれた変更を確かめてください。失敗・停滞した Run を
受付に自動で起票する設定もあります。Team のエージェント設定で「通知」を有効にすると、blocker や引き継ぎの
report、失敗、停滞があったときに担当者の Inbox と有効な通知先に届きます。

### Run 履歴

エージェント画面の **Run 履歴** から、閲覧できるすべての Team で、期間内に終わった Run を新しい順に一覧できます
（`/teams/:teamId/factory/history`）。期間（直近 1 / 7 / 30 / 90 日）、Team、Project、結果、ランタイムで絞り込めます。
「対象」を **自分の担当分** にすると、自分が責任者だったタスクの Run だけを表示します。

一覧の前の **うまくいかなかった理由** に、完了以外で終わった Run を理由ごとに数えて出します。理由を押すと、その理由の Run だけに絞り込めます。
各行も理由と agent の最後の報告の書き出しを先に出し、その下にタスク・結果・日時を並べます。

| 理由 | 決め方 |
| --- | --- |
| 人の返事待ち | 一時停止で終わったか、最後の報告が blocker か引き継ぎ |
| 検証が通らない | 最後の報告が検証で、失敗したコマンドがある |
| 人が解放 | メンバーが **解放** した |
| 停滞して引き継ぎ | heartbeat が途切れ、別の agent が引き継いだ |
| 報告なし | agent が報告を 1 件も残さずに失敗した |
| その他 | 上のどれにも当たらない失敗 |

たとえば先週失敗した Run を Team をまたいで確認するときは、期間を 7 日、結果を「失敗」にします。

**CSV をダウンロード** で、表示している Run を CSV に保存できます（理由と最後の報告の書き出しも含みます）。表示されるのは、閲覧できるプロジェクトのタスクの
Run だけです。1 つの Team で読める Run には上限があります。上限に達したときは画面にそう表示されるので、
期間を短くするか、条件を絞ってください。

## 困ったとき

| 症状 | 確認すること |
| --- | --- |
| 認証エラーになる | token の期限切れ・失効。環境変数 `MUKUROJI_MCP_TOKEN` がクライアントに渡っているか |
| `start_task` が担当者違いで失敗する | `MUKUROJI_MCP_ASSIGNEE_ID` が token の持ち主の member ID か。タスクの担当者が自分か |
| 競合エラーになる | 他の人がタスクを更新した。agent に `get_task` で最新を取り直させる |
| タスクが提示されない | 上の「着手できないとき」。Team のエージェント設定 |
| 止まったタスクが再開候補に出ない | Team の「再開できるステータス」にタスクの状態が含まれるか。直前の Run が失敗・解放で終わっていないか |
| GitHub の agent に渡したのに workflow が始まらない | repository の default branch に workflow のファイルがあるか。`MUKUROJI_ORIGIN`・`MUKUROJI_GITHUB_APP_BOT`・`MUKUROJI_MCP_SHA256` と secret。Actions の log の `::error::`（Mukuroji から渡した run が `This run was started by <actor>` で止まったら、その `<actor>` を `MUKUROJI_GITHUB_APP_BOT` に書く） |
| pull request を開いた後で workflow が止まった | agent は pull request を開いたらすぐ報告するので、多くはタスクの報告に出ています。続けるには、GitHub Actions でその run が終わっているか確かめ（動いていれば **Cancel workflow** で止める。解放しても GitHub の run は止まらず、branch や pull request に書き込み続けられる）、止まった Run を **解放** します。run が止まったら、branch `agent/<タスクの key>` と pull request の変更を見て、残したくない変更は消すか戻してから、タスクをエージェントが着手できる状態に戻して渡し直します。次の agent はその branch と pull request から続けます |
| workflow が「Mukuroji refused the exchange」で止まる | 渡してから 30 分を過ぎた、同じ依頼をもう引き換えた、担当や個人 API key の権限が変わった、渡した後にタスクを別のプロジェクトへ移した（repository は移す前のプロジェクトの候補から選んだため）。30 分たってから渡し直す |
| agent がタスクに着手せずに止まった | 引き換えた後でタスクが変わった（別のプロジェクトへ移した、内容を保存した、削除して同じ ID で作り直したなど）。作り直されたタスクと別のプロジェクトへ移したタスクは中身も読みません。agent は渡したときの版で着手するので、変わっていれば着手せず、Work Item には何も書かずに GitHub Actions の実行を失敗で終えます（理由はその実行のログ）。30 分たってから渡し直す |
