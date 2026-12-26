# GitHub 連携（pull request のレビュー inbox と GitHub の活動の取り込み）

GitHub App の webhook を合図に pull request の今の状態を読み直し、自分が作った pull request と
レビューを頼まれた pull request を一覧にします。設計の判断は [ADR 0079](adr/0079-github-app-pull-request-review-inbox.md) にあります。

同じ webhook で issue・pull request・コメント・レビュー・CI・commit・repository の文書も読み直して写しを保存し、
Work Item のキーを書いたものをその Work Item に出します（[ADR 0112](adr/0112-github-activity-ingest.md)）。

GitHub App を作って secret を入れるまでは何も動きません。webhook は `404` を返し、毎時の reconcile は何もしません。

## 運用者の設定手順

deploy する人（Shinji）が1回だけ行います。

1 つの deploy は 1 つの Workspace（`MUKUROJI_WORKSPACE_DIRECTORY_ID`）だけを扱い、App もその Workspace 専用に作ります
（ADR 0079）。Workspace 管理者は App のすべての installation の repository を一覧し、link できるので、同じ App の秘密鍵を
別の Workspace の deploy と共有しないでください。App は、その Workspace の組織にだけ install します。

1. **stack に module を足す**：`-c mukuroji:githubApp=true` を付けて deploy します（`cdk.json` の context に書いても同じ）。
   出力 `GitHubAppWebhookUrl`（`https://<アプリの origin>/api/integrations/github/webhook`）と `GitHubAppSecretArn` を控えます。
2. **GitHub App を作る**：GitHub の Settings → Developer settings → GitHub Apps → New GitHub App。
   - Homepage URL：アプリの origin
   - Webhook：Active にし、URL は手順 1 の `GitHubAppWebhookUrl`。Secret は 20 文字以上の乱数（例：`openssl rand -hex 32`）
   - Repository permissions（すべて Read-only）：Pull requests、Issues、Checks、Commit statuses、Contents、Metadata。
     Software factory で Work Item を GitHub Actions の coding agent に渡す（[ADR 0147](adr/0147-dispatch-work-items-to-github-actions-agents.md)、
     [Software factory](software-factory.md#github-actions-の-agent-への受け渡し)）なら、Contents だけを Read and write にします。
     渡すときに送る `repository_dispatch` に必要な権限で、mukuroji がこの権限で書くのは `repository_dispatch` だけです。
   - Subscribe to events：Pull request、Pull request review、Pull request review comment、Pull request review thread、
     Check run、Check suite、Status、Push、Issues、Issue comment
   - すでに App を作ってある場合は、Issues の権限と Issues・Issue comment の event を足し、install 先の画面で権限の変更を承認します。
     承認するまで issue とコメントは取り込まれません（pull request・レビュー・CI・commit・文書は取り込まれます）。
   - すでに App を作ってあり、Work Item を GitHub Actions の agent に渡すなら、Contents を Read and write に変えて install 先で承認します。
     承認するまで、渡す操作は GitHub に拒まれて `502 AgentDispatchGitHubRejected` になります。
     渡す先の repository には workflow の file と secret も要ります（[coding agent 利用者ガイド](guide/coding-agent.md#github-actions-の-agent-に渡す)、
     例は [`docs/examples/github-agent-workflow.yml`](examples/github-agent-workflow.yml)）。
   - Where can this GitHub App be installed?：Only on this account
3. **秘密鍵を作る**：App の画面の「Generate a private key」で PEM をダウンロードします（RSA 鍵）。
4. **App を install する**：App の「Install App」から、使う repository を選んで install します。
5. **secret を入れる**：App ID（App の画面の「App ID」、数字）と手順 2・3 の値を、JSON で入れます。

   ```sh
   jq -n --arg appId "123456" --rawfile privateKey ./app.private-key.pem --arg webhookSecret "<手順2の secret>" \
     '{appId: $appId, privateKey: $privateKey, webhookSecret: $webhookSecret}' > github-app.json
   aws secretsmanager put-secret-value --secret-id "<GitHubAppSecretArn>" --secret-string file://github-app.json
   rm github-app.json ./app.private-key.pem
   ```

   値は 5 分以内にすべての Lambda に反映されます。足りない項目や RSA でない鍵を入れると、各 runtime は
   `GitHubAppCredentialsInvalid` で失敗します（placeholder に戻せば「未設定」に戻ります）。
6. **届くか確かめる**：App の Advanced → Recent Deliveries の `ping` が `200` なら受け口は動いています。
   あわせて App の Install App 画面で、install 先がこの Workspace の組織だけであることを確かめます。
7. **repository を Team に link する**：Workspace 管理者が **設定** → **Workspace 管理** → **GitHub リポジトリ** で
   Team を選びます（API は `PUT /api/workspace/github/repositories/:repositoryId`、body `{"teamId": "..."}`）。
   任意で `projectId`（活動を読める Project）と `documentPaths`（取り込む文書の path。省略すると `docs/**` と `*.md`、空の配列で取り込まない）も送れます。
   link した repository の open な pull request はすぐに読み込まれ、90 日以内に更新された issue・コメントと文書も次の job で読み込まれます。
8. **member が GitHub login を登録する**：各 member が **設定** → **個人** → **GitHub** で登録します
   （API は `PUT /api/me/github-login`、body `{"githubLogin": "..."}`）。

### webhook secret を入れ替える

1. 新しい secret を `webhookSecret` に、古い secret を `previousWebhookSecret` に入れます。
2. Secrets Manager を更新してから 5 分以上待ちます（受け口は読んだ secret を 5 分キャッシュし、署名の不一致では読み直さないため、
   待たずに切り替えると古い secret だけを持つ Lambda が新しい署名を `401` で拒みます）。
3. GitHub App の Webhook secret を新しい値に変えます。
4. 新しい secret の webhook が `2xx` で届くのを Recent Deliveries で確かめてから `previousWebhookSecret` を消します。

## 受け口と同期

- `POST /api/integrations/github/webhook`：`X-Hub-Signature-256` を body の解析前に照合します（body は 5 MiB まで）。
  未設定は `404`、署名の不一致は `401`、壊れた body は `400`、大きすぎる body は `413`、`ping` は `200`、
  扱わない event は `202`（何もしない）、job を積めたら `202`、queue に積めなければ `503`。
  GitHub は失敗した delivery を自動では再送しません。`503`（や初期設定中に失敗した `ping`）は、App の Advanced →
  Recent Deliveries で該当する delivery を選び **Redeliver** で送り直します。毎時の reconcile は snapshot を直し、
  保存済みの pull request の変化（CI 失敗・conflict・レビュー依頼の追加）も通知しますが、初めて読む pull request の
  レビュー依頼は通知しません。取りこぼした新しい pull request の通知は再送でだけ戻りますが、再送より先に reconcile が
  その pull request を保存していると、同じレビュー依頼は変化にならず通知されません。その場合は GitHub で確かめて
  reviewer に直接知らせてください。
- `POST /api/integrations/github/agent-token`：Work Item を渡された GitHub Actions の workflow が、Actions の OIDC token
  （`aud` はアプリの origin）と `{ teamId, dispatchId }` を dispatcher の個人 API key（6 時間）と MCP の設定に 1 回だけ引き換えます
  （[Software factory](software-factory.md#github-actions-の-agent-への受け渡し)、[ADR 0147](adr/0147-dispatch-work-items-to-github-actions-agents.md)）。
  署名の鍵は GitHub の JWKS（`https://token.actions.githubusercontent.com/.well-known/jwks`）から読むので、API の Lambda は
  GitHub へ HTTPS で出られる必要があります。未設定は `404`、Software factory を外した deploy は `503`、token や dispatch が
  合わなければ一律に `401` です。
- job は ID だけを持ちます。worker（`GitHubSyncFunction`）は link と installation が一致するときだけ、
  GraphQL で今の状態を読み直し、`syncedAt` が新しいときだけ snapshot を上書きします。
  - pull request 系の event：その番号を読む
  - check run・check suite・status：commit に紐づく pull request を読む
  - branch への push：その branch を base にする open な pull request を読む（conflict の再計算）
  - `mergeable` が未計算なら 30 秒×回数だけ遅らせて、最大 4 回読み直す
- `GitHubReconcileFunction` が 1 時間ごとに、link 済み repository の open な pull request と古い snapshot を読み直し、
  link を外した repository の snapshot と閉じて 30 日たった snapshot を消します。
  読み直した pull request の `mergeable` が未計算なら、webhook のときと同じく 30 秒後から読み直しの job を queue に入れます。
- Workspace が閉鎖中・閉鎖済みのとき、worker と reconcile は何も書きません（queue の job は捨てます）。
- 5 回失敗した job（再試行で直らない失敗も含む）、job として読めない message、再試行を使い切った reconcile は `GitHubSyncDlq` に入り、alarm が鳴ります。
  queue の最古の job が 15 分を超えたときも alarm が鳴ります。

## GitHub の活動の取り込み

worker は次の job で GitHub の今の状態を REST / GraphQL で読み直し、写しを保存します。`syncedAt` は job の開始時刻ではなく、
その読み直しを始めた時刻です（1 回の実行の中では必ず前より後の時刻）。保存済みより新しいときだけ上書きし、
読み直しが `404`・`410`・`301` なら本文のない tombstone に置き換えます。`301` は、読み直した時点の repository 名が今も同じとき
（issue が別の repository へ移されたとき）だけ tombstone にし、repository が改名されていたり名前を読めなかったりしたら、失敗として後で読み直します。
コメントは `404`・`410` のときだけで、コメントの `301` は repository の移動として同じく読み直します。
時刻が重なる 2 つの読み直しは、どちらが新しい内容を見たかを区別できません。その場合は、次の event か毎日の照合がその項目を読み直したときに直ります。終わった check suite のように照合が読み直さない項目は、pull request が更新されるか、その項目の event が届くまで古いまま残ります。
ただし同じミリ秒の写しと削除では削除を残します（GitHub は消した項目を再び見せないため）。

| event | 読み直すもの |
| --- | --- |
| `issues`・`pull_request` | その issue・pull request（`pull_request` は pulls API だけで読むので、Issues の権限がなくても取り込めます） |
| `issue_comment`・`pull_request_review_comment` | そのコメント |
| `pull_request_review` | そのレビュー |
| `check_suite` | その check suite |
| `push` | push された commit（20 個ずつ、2,048 個まで）。default branch なら、変わった file のうち文書の拡張子のもの 500 個まで（消された file を先に。path が長いときは合計 512 KiB まで）を 10 個ずつの job に分け、各 job が文書の path に合うものを読む |

- 題名・本文・branch 名・commit message から Work Item のキー（大文字の `MK-123` の形。branch 名は小文字でも可で、
  `fix-mk-123-login` のように `-` や `/` でつないだ中からも拾います。`fix-mk-123login` のように英数字が続くものは拾いません。文書の写しが持つ既定ブランチ名からは拾いません）と、
  link 済み repository への `owner/repo#番号`・`#番号` を合わせて 20 個まで拾います。link 後に改名された repository も、今の名前で参照を拾います。commit はキーか参照を含むものだけを保存します。
- 本文は 8,000 文字、文書は 32,000 文字で切ります。文書は `.md`・`.mdx`・`.markdown`・`.txt`・`.adoc`・`.rst` の 1 MiB までの UTF-8 の file だけです。
- 毎時の reconcile が、repository ごとに 24 時間に 1 回、issue・pull request の一覧、issue コメントの一覧、レビューコメントの一覧を
  それぞれ前回読んだ時刻の 1 時間前から 1,000 件まで読み、default branch の tree と保存済みの文書を比べて 50 file まで読み直します。
  一覧ごとに読んだ位置を cursor に持ちます。link した直後と link 先を変えた後、まだ一度も読めていない一覧は 90 日前から読みます。
  1,000 件で読み切れなかった一覧は、読めた最後の更新時刻の 1 秒前から（1 時間は重ねずに）次の毎時の reconcile で続きを読みます。
  1 秒の中で 1,000 件を超えたときや、2 分の時間切れで同じ秒の途中に止まったときは、その一覧だけ最後に書いた項目を覚えておき、
  その次の未読の項目がある page の 1 page 前から（少なくとも 2 page）読んで、その項目の次から続きを書きます。その項目が編集や削除で
  同じ秒にいなくなっていたら、何も飛ばさずに書き直します。ほかの一覧は自分の位置から読みます。
  重ねた 1 page より多くの項目がその間に同じ秒から外れると、未読の項目を読み落とすことがあります（更新が、最後まで読み終えた一覧の読み始めの 1 時間前より新しい項目は次の照合で拾われます。それより古い項目は、次に更新されるか webhook が届くまで直りません）。
  保存済みの issue とコメント、終わっていない check suite は 1 回 50 件ずつ GitHub に聞き直し、消されたものの写しを消し、変わったものを書き直します
  （pull request は消されないので、終わった check suite は再要求されない限り変わらないので聞き直しません）。1 件の聞き直しが失敗しても残りは聞き続けます。同じ照合で一覧から保存したコメントが、
  聞き直したときに消えていたら、その場で写しを消します。
  一覧で読んだ pull request は、そのレビュー（300 件まで）と head commit の check suite（300 件まで）も読み直します。check suite が読めなくても、
  読めたレビューは保存します。読めなかった pull request は 50 件まで覚えておき、次の照合で先に読み直します。50 件を超えて読めなかったときは、
  一覧をその pull request の手前で止め、次の照合がそこから一覧を読み直します。レビューを書く途中で照合の時間が尽きたときも、
  その pull request と書き終えた件数を（pull request ごとに）覚えておき、次の照合でその続きから書きます。head が変わっていれば最初から書きます。レビューと check suite は
  それ自体の一覧がないので、webhook を取りこぼし、pull request も更新されなければ、次の event まで古いままです。
- GitHub が一覧を断ったとき（Issues の権限を承認する前など）、その一覧は前の位置のまま残し、文書とほかの一覧の照合は続けます。
  cursor を保存した後に照合を失敗として報告し、次の照合でその一覧を前の位置から読みます。まだ一度も読めていない一覧は、
  最初の照合で読むはずだった 90 日前から読みます（時間切れで読めなかった一覧も同じです）。
- 文書は 3 つの一覧より先に照合し、照合の時間の半分（1 分）まで読みます。読み残した文書（50 file を超えて変わっていた分も）は次の毎時の reconcile で、
  最後に試した文書の次から（path の順で、最後まで行けば先頭に戻って）続けて読むので、読めない文書が先頭にあっても後ろの文書は更新されます。
  シンボリックリンクは path が指定に合っても文書にせず、写しがあれば消します。
  途中の file の読み取りに失敗しても残りの file は読み続け、読めた文書を書き、tree から消えた文書の写しを消してから照合を失敗にします。
- 1 回の照合は 2 分で区切ります。読んだ所までを cursor に保存し、続きは次の毎時の reconcile で読みます（切れた一覧がなく、
  文書やコメントの聞き直しが残っただけでも次の毎時に続けます）。一覧は 1 分を過ぎたら次の page を読まずにそこで切り、読んだ分を書きます。毎時の reconcile は
  始めてから 2 分を過ぎたら新しい照合を始めず、残りの repository は次の回に回します（Lambda の 5 分の timeout に収めるため）。
  照合は pull request の読み直しより先に行い、照合を最も長く待っている repository から処理するので、見送られた repository は次の回の先頭で照合されます。
- 文書は、blob SHA が同じでも既定ブランチが変わっていれば読み直し、link を今の branch に向けます。文書の path の指定から外れた文書の写しは、
  tree が切れていても消します。tree から消えた文書は、tree が切れていないときだけ消します。
  tree が大きすぎて読めない（4 MiB を超える）repository は、tree にないことによる削除を飛ばし、文書は push の webhook で更新します。
  push の job は repository 全体の tree ではなく、push された path が通るディレクトリだけを（同じ tree から SHA で）読むので、
  全体の tree が切れる repository でもその file を確かめて読み、通常の file でなくなった path の写しを消します。1 つの job が読む
  ディレクトリは根を含めて 5 つまでで、それを超えるディレクトリの file と、途中のディレクトリの一覧が切れている、または大きすぎて
  読めない file は、読まず写しもそのまま残します（tree が切れない repository では照合が直します）。
  tree が切れる repository では、1 回の push で変わった文書の拡張子の file が上の上限（500 個、または path の合計 512 KiB）を超えると、
  上限から外れた file の追加・変更・削除は、切れた tree に載っていない限り照合でも反映されず、写しは古いままになります。
  直すには、その file を後の push でもう一度変更（消えた file は同じ path で追加して消し直す）し、上限に収まる push に含めてください。
  GitHub の tree の応答に一覧か `truncated` がない、または path か SHA のない file があるときは、file がないとは見なさず照合を失敗にします。
  GitHub が tree を 409 で断ったとき（空の repository と、一時的に使えない repository の両方に返ります）は、tree が切れたときと同じく写しを消しません。
  文書は読み終えてから既定ブランチをもう一度確かめ、変わっていたらその回の文書は書きません（push の job も同じ）。
  文書の写しを消す処理も 2 分で止め、残りは次の毎時の reconcile で消します。tree の取得に時間がかかっても、照合は文書を 1 件は読み、
  写しを 1 件は消してから止まるので、毎回同じ所で止まり続けることはありません。
- 照合の cursor も、写しと同じく Workspace が閉鎖を始めていたら保存しません。
- commit は push の webhook だけで読みます。push の webhook を取りこぼした commit は照合では補われず、Work Item に表示されません。GitHub App の Advanced 設定の Recent Deliveries からその push の配信を再送すると、配信に載っている commit（2,048 個まで）を、再送の受け取りと読み直しの job が成功すれば補えます。配信に載っていない commit は再送しても補えません。
- link を外した repository の写しと索引は、毎時の reconcile が 1 回 500 行ずつ消します。
- 閉じた Workspace には写しを書きません。

## 受信箱の通知

worker は snapshot を書く前に、保存済みの snapshot と比べて次の通知を audit event として書きます。
collaboration projection がそれを受信箱の通知にし、届ける時点で受け手が link 先の Team を読めることを確かめます。

| event type | 受け手 | いつ |
| --- | --- | --- |
| `github.pull_request_review_requested` | 新しくレビューを頼まれた人 | open な pull request の reviewer に加わったとき |
| `github.pull_request_checks_failed` | 作成者 | CI が失敗に変わったとき、または新しい head commit で失敗したとき |
| `github.pull_request_conflict` | 作成者 | conflict のない状態から conflict に変わったとき（push の後で GitHub が計算し直している間の `unknown` は、その前の状態で比べます） |

- 受け手は登録済みの GitHub login で引きます。login を登録していない人には届きません。自分の操作は通知しません。
- 初めて読む pull request は、webhook が知らせたときだけ reviewer に通知します。repository の link と毎時の reconcile は
  通知しません（link した直後にすべての open な pull request が届かないようにするため）。
- event の ID は「比べた snapshot・変化の種類・受け手」から決まるので、再試行や重複した webhook で二重に届きません。
- audit log の summary には pull request の題名を書きません（題名は権限を確かめる通知の側だけに入ります）。
- 通知の deep link は `/home`（ホーム）です（#851）。
- 受信箱に入れるときと、メール・Slack・push で送る直前に、repository が今も同じ Team に link されているかを確かめます。
  link を外したり別の Team に移したりした後は、前の Team の人には届きません。
- 受信箱に入れるとき、その通知を見つけた読み取りより新しい snapshot が保存済みで、その snapshot がもう同じ変化（レビュー依頼・同じ commit の CI 失敗・同じ commit の conflict）を示していなければ、通知は捨てます（重なった同期の古い読み取りが、もう解消した失敗やコンフリクトを知らせないようにするため）。

## API

| Method | Path | 権限 | 内容 |
| --- | --- | --- | --- |
| GET | `/api/me/pull-requests?view=to-review\|created` | Workspace の閲覧 | 自分のレビュー inbox |
| GET / PUT / DELETE | `/api/me/github-login` | Workspace の閲覧 | 自分の GitHub login |
| GET | `/api/workspace/github/repositories` | Workspace 管理 | App が読める repository と link |
| PUT | `/api/workspace/github/repositories/:repositoryId` | Workspace 管理 | Team に link（`expectedRevision` で競合を検出） |
| DELETE | `/api/workspace/github/repositories/:repositoryId?expectedRevision=` | Workspace 管理 | link を外す |
| DELETE | `/api/workspace/github/logins/:login` | Workspace 管理 | 他人が登録した login を外す |
| GET | `/api/teams/:teamId/issues/:issueId/github-activity` | Work Item の閲覧 | Work Item のキーを書いた GitHub の活動 |

- inbox は、閲覧者が読める Team に link された repository の pull request だけを返します。
  `created` は自分が作ったもの、`to-review` は他人が作った open なもののうち、自分がレビューを頼まれたか、すでにレビューしたものです。
- 各 item は section（`ready-to-merge`・`open`・`merged`・`closed`）、CI の状態と失敗した check の名前（最大 20）、
  conflict の有無、レビューの判定を持ちます。`ready-to-merge` は draft でなく、conflict がなく、CI が通り（または check がなく）、
  承認済みかレビュー不要のものです。
- GitHub login は 1 つの login を 1 人だけが登録できます（大文字・小文字は区別しません）。他人が登録済みなら `409`。
- App が未設定のとき、inbox は `configured: false` を返し、link の変更は `409` です。
- link の保存で最初の同期 job を queue に積めなかったときは `503` です。同じ request をもう一度送ると、link はそのままで job だけを積み直します。
- Enterprise の Team 単位の role で Team を読める member にも、その Team に link された repository の pull request が出ます。
- `github-activity` は Work Item の今のキーで key 索引を最大 200 件読み、閲覧者が読める link 先（Project を指定した link は
  その Project の viewer、なければ Team の viewer）のものに絞ります。その中の issue・pull request を最大 10 件たどり、
  それぞれを参照した写しを 20 件まで 1 段だけ足して（足す写しも同じく閲覧者が読める link 先のものだけ）、新しい順に 50 件返します。
  読めない repository の issue はたどりません。
- 結果が部分的なときは `truncated: true` が付きます。返す件数が 50 件を超えたときのほか、key 索引が 200 件を超えたとき、
  たどる issue・pull request が 10 件を超えたとき、1 件の参照索引が 20 件を超えたときも付くので、返す件数が 50 件以下でも
  `truncated: true` のことがあります。Workspace の guest は、ほかの業務データと同じく `403` です。

## 保存する行

Planning table の Workspace の pk の下に置きます（新しい table はありません）。

| sort key | 内容 |
| --- | --- |
| `GITHUB_REPOSITORY#<repositoryId>` | repository と Team の link、installation、revision |
| `GITHUB_REPOSITORY_GENERATION#<repositoryId>` | link を外したときの最後の revision（もう一度 link すると続きの番号になり、古い画面からの変更を受け付けない） |
| `GITHUB_LOGIN#<小文字の login>` | login の持ち主（重複登録の防止） |
| `GITHUB_MEMBER#<member>` | member の login |
| `GITHUB_PULL_REQUEST#<repositoryId>#<番号>` | pull request の snapshot |
| `GITHUB_ITEM#<repositoryId>#<種類>#<ID>` | GitHub の活動の写し（種類は `issue`・`comment`・`review`・`review-comment`・`check-suite`・`commit`・`document`） |
| `GITHUB_KEY#<Work Item key>#<更新時刻>#<repositoryId>#<種類>#<ID>` | 写しを Work Item key から引く索引 |
| `GITHUB_REF#<repositoryId>#<番号>#<更新時刻>#<repositoryId>#<種類>#<ID>` | issue・pull request を参照した写しを引く索引 |
| `GITHUB_INGEST#<repositoryId>` | 毎日の照合の位置と、照合したときの link の revision |

写しと索引と照合の位置は、link の revision を確かめる条件と同じ transaction で書きます。link を変えた後に読んだ古い job は書きません。

link と login の変更は audit event（`workspace.github_repository_linked` / `_unlinked`、`member.github_login_saved` / `_removed`）を
同じ transaction で書きます。login の event は login そのものを書かず、member の audit pseudonym だけで対象を示します。
