# 0112. GitHub の issue・pull request・コメント・レビュー・CI・commit・repo の文書を読み取り専用の写しとして Planning table に置き、Work Item key で引く

- 状態: 採用
- 日付: 2026-11-28
- 関連: Issue #827、ADR 0079（GitHub App と pull request の snapshot）、ADR 0113（Slack の取り込み）、
  [docs/github-integration.md](../github-integration.md)

## 背景

Mukuroji に「GitHub のことを聞けば答えが返る」ようにするには（#829）、GitHub の issue・pull request・
レビュー・CI・repo の設計書を Mukuroji の中に読み取り専用の写しとして持ち、Work Item から引ける必要がある。
GitHub は開発の正本（SSoT）で、Mukuroji は写しと索引だけを持つ。#775（ADR 0079）で GitHub App・webhook の受け口・
SQS worker・repository の link ができたので、それを使う。これまでの GitHub connector は利用者の OAuth で、
Work Item に link した issue の title・説明・open/closed だけを同期していた。

## 決定

### 受け取る event と job

- ADR 0079 の GitHub App に、Repository permission の **Issues（Read-only）** と、event の **Issues**・
  **Issue comment** を足す。Contents・Checks・Pull requests は ADR 0079 で付けた Read-only のまま使う。
- 1 つの webhook から、ADR 0079 の pull request の job に加えて、写しを読み直す job を積む。
  job は ID だけを持ち、worker が GitHub の REST API で今の状態を読み直す（payload は信用しない）。

  | event | 積む job |
  | --- | --- |
  | `issues`、`pull_request` | issue・pull request を番号で読む |
  | `issue_comment` | issue / pull request のコメントを ID で読む |
  | `pull_request_review` | レビューを ID で読む |
  | `pull_request_review_comment` | レビューコメントを ID で読む |
  | `check_suite` | check suite を ID で読む |
  | `push` | push された範囲の commit を読み、default branch なら文書を読む |

- `pull_request` の job は pull request だと分かっているので pulls API だけで読み、Issues の権限に頼らない。
  `issues` の job は issues API で読み、pull request なら pulls API で branch を読み足す。
- 読み直して GitHub が `404`・`410` を返したら、消された（または読めなくなった）ものとして写しを消す。
  `301` は issue の移管と repository の改名のどちらでも返るので、repository の今の名前を読み直し、読んだときの名前と同じ
  （移管）なら写しを消し、違う（改名）か名前を読めない（`403`・`404`）なら消さずに失敗にして、後で読み直す。
- job は始めに repository の名前を変わらない ID で読み直し、その名前で読む。読む間に改名され、古い名前を別の repository が
  使い始めると、その名前の項目が `200` で返ることがある。pull request は応答の `base.repo.id` が link の repository ID と
  違えば書かずに失敗にし、次の試行で名前を読み直す。照合の一覧（issue・pull request・コメント）は repository ID を
  持たないので、一覧を読むたびに書く前に名前を ID で読み直し、変わっていたらその一覧を書かずに位置を残して照合を失敗にする。
  pull request のレビューと check suite も名前で読むので、pull request ごとに書く前に名前を ID で読み直し、変わっていたら
  書かずにその pull request を読み直し待ちに残す。文書と tree も名前で読むので、文書を書く前（既定ブランチを読み直した後）に
  名前を ID で読み直し、変わっていたら読んだ文書も tree にないことによる削除も書かずに照合を失敗にし、次の毎時に続ける
  （push の job も同じで、job を再試行する）。読み直してから書き終えるまでの短い間に改名と古い名前の再利用が両方起きたときは防げない。
  一覧を読む間に改名され、別の repository が古い名前を使って手放し、元の repository がその名前に戻る、という 3 つが
  読み直しまでにすべて起きたときは見分けられない（既知の制約。名前の読み直しで防げない並びはこれだけで、まれなため受け入れる）。
  issue を番号で読む job の応答には repository ID がないので確かめられず、名前を読んでから issue を読むまでの間に改名と
  古い名前の再利用が両方起きたときは、別の repository の issue を写すことがある（既知の制約。今の名前で読み直されれば、
  その番号の issue に書き直されるが、聞き直しは 1 回 50 件までなので、すぐには直らないことがある）。

### 保存 key

ADR 0079 と同じく Planning table の Workspace の partition に置く。新しい table は作らない。

| row | `recordKey` | 中身 |
| --- | --- | --- |
| 写し | `GITHUB_ITEM#<repositoryId>#<種類>#<ID>` | 種類、親の番号、題名、本文、作成者の login、状態、元 URL、GitHub の作成・更新時刻、拾った key と参照、`syncedAt` |
| key 索引 | `GITHUB_KEY#<Work Item key>#<更新時刻>#<写しの key>` | 写しを Work Item key から新しい順に引く |
| 参照索引 | `GITHUB_REF#<repositoryId>#<番号>#<更新時刻>#<写しの key>` | `owner/repo#番号` で issue・pull request を参照した写しを引く |
| 照合の位置 | `GITHUB_INGEST#<repositoryId>` | 最後に照合した時刻、一覧ごとの読んだ位置、コメントの聞き直しの位置 |

- 種類は `issue`（pull request も含む。番号が ID）、`comment`、`review`、`review-comment`、`check-suite`、
  `commit`（SHA が ID）、`document`（path の SHA-256 が ID）。
- 本文は 8,000 文字まで、文書は 32,000 文字まで。それより長い分は切り、切ったことを残す。
- 書き込みは読み直した時刻（`syncedAt`）が保存済みより新しいときだけ上書きする条件付き書き込みにする。
  `syncedAt` は job の開始時刻ではなく、その読み直しを始めた時刻とする。job が始まってから読むまでに間があっても、
  後で始まった job が先に読んだ古い内容で上書きしない。1 回の実行の中では読むたびに必ず前より後の時刻にするので、
  照合の一覧で保存したコメントを、同じ照合の聞き直しで消えていると分かったときに消せる。
  一覧の複数 page をまとめて読むときは、読み始めた時刻をすべての項目に使う（読み終えた時刻にすると、その間に webhook が
  読んだ新しい内容を古い page の内容で上書きしうる）。時刻が重なる 2 つの読み直しは、どちらが新しい内容を見たかを区別できないので、
  次の event か毎日の照合がその項目を読み直したときに直るものとする（終わった check suite のように照合が読み直さない項目は、
  pull request が一覧に再び出るか、その項目の event が届くまで古いまま残る）。ただし同じミリ秒の写しと削除では削除を残す（GitHub は消した項目を再び見せないので、
  消えていると読んだ方が後の読みである）。書き込みの条件は時刻と行の種類（写しか tombstone か）の両方を比べ、
  同じ時刻の tombstone が間に入った書き込みは読み直してやり直す。
  順序が入れ替わった job や重複した webhook は、読みが重ならない限り、古い読みで新しい写しを戻さない（先に始めた一覧が後ろの page で
  編集後の内容を読み、後に始めた個別の読み直しが編集前の内容を読んだときは、古い内容が後の時刻を持つので新しい写しを上書きしうる。
  上の「時刻が重なる 2 つの読み直し」と同じく、その項目を読み直したときに直る）。索引の追加・削除は写しと同じ transaction に入れる。
- 消すときは本文を持たない tombstone に置き換え、消す前に読んだ古い job が写しを戻さないようにする。
  Planning table には TTL がないので tombstone は残し、link を外したときの片付けで写しと一緒に消す。
- commit は Work Item key か issue・pull request の参照を含むものだけを保存する。何も指さない commit は画面に出ないので、
  行を増やさない。

### Work Item との紐付け

- 題名・本文・branch 名・commit message から Work Item key（`MK-123` の形。`parseWorkItemKey` と同じ。branch 名は
  大文字にしてから、`fix-mk-123-login` のように `-`・`/`・`_` でつないだ中からも拾う。文書の写しが持つ既定ブランチ名からは拾わない）と
  `owner/repo#番号`（同じ repository なら `#番号` も）を、合わせて 20 個まで拾う。保存時に Work Item は引かず、
  読むときに Work Item の今の key で key 索引を引く。
- link は保存したときの repository 名を持つので、`owner/repo` は実行中の repository の今の名前でも照らす。ほかの名前が
  出たときは、その名前だけを link 先の installation ごとに `GET /repos/{owner}/{repo}` で引き（改名前の名前の redirect は
  たどらない）、返った repository ID が link 済みのときだけ参照にする。1 回の実行で引く名前は 1 回ずつ、合わせて 20 回までにする
  （link の数に比例して読むと、link が多い Workspace で job が時間切れになるため。上限を超えた名前の参照は link しない）。
- `GET /api/teams/:teamId/issues/:issueId/github-activity` は Work Item の viewer が呼べる。ただし Workspace の guest は、
  ほかの業務データの読み取りと同じく呼べない（private repository の本文やコメントを含むため）。key 索引から最大 200 件を読み、
  その中の issue・pull request を参照した写しを参照索引から 1 段だけ足す（PR の本文に `MK-123` がなくても、
  `Closes #12` の #12 に `MK-123` があれば出る）。たどるのは呼び出した人が読める link 先の issue・pull request だけにする
  （読めない issue をたどると、読める写しのどれがそれを参照しているかが分かってしまう）。呼び出した人が読める link 先の写しだけを、
  新しい順に 50 件返す。索引や参照の上限で読み残したときも、50 件以下で `truncated` を付ける。

### link と閲覧権限

- ADR 0079 の repository の link に、任意で **Project**（link 先 Team の Project）と **文書の path**（glob 10 個まで、
  既定は `docs/**` と `*.md`）を足す。対応のない repository は取り込まない。
- 写しの閲覧権限は、読むときの link 先に従う。Project があればその Project の viewer、なければ Team の viewer。
  link 先を変えると、保存済みの写しもすぐ新しい link 先の権限で読まれる。Reviews の一覧（ADR 0079）は Team のままとする。
- link を外した repository の写しと索引は、毎時の reconcile が 1 回 500 行ずつ消す。

### 文書

- default branch への push のうち、文書の path に合い、拡張子が `.md`・`.mdx`・`.markdown`・`.txt`・`.adoc`・`.rst` の
  file だけを、default branch の今の内容で読む（1 MiB まで）。題名は最初の見出し、なければ file 名。
  消された file の写しは消す。webhook は link の文書の path を知らないので、文書の拡張子を持つ変わった file を 500 個まで、
  各 job が worker の制限時間内に読み終わるよう 10 個ずつの job に分けて積み、各 job が link の path に合うものを読む。500 個には消された file を先に入れる
  （tree が切れていなければ、追加・変更・削除とも毎日の照合が tree から見つけ直すが、切れた tree にないことは削除の根拠にならない）。
  webhook の受け口は link の path を知らないので、500 個は path に合わない file も数える。tree が切れる repository で
  1 回の push で変わった file が 500 個を超えると、その後ろの文書の追加・変更・削除は、切れた tree に載っていない限り
  照合でも反映されず、後の push でその file が 500 個の中に入るまで写しは古いままになる。回復を保証しない既知の制約とする。
  push の job は 1 つの SQS message（1 MiB まで）でまとめて積むので、変わった file の path は JSON で合計 512 KiB までにし、
  長い path が多い push は 500 個より手前で切る（切れた分は上と同じ既知の制約）。
  処理する時点で GitHub に今の default branch を聞き、push 先がもう default branch でなければ文書は読まない。

### 取りこぼしの照合

- 常時 poll はしない。ADR 0079 の毎時の reconcile が、repository ごとに前回の照合から 24 時間たったとき、または前回の照合で
  切れた一覧があるときだけ照合する。
  - issue・pull request、issue コメント、レビューコメントの 3 つの一覧を、それぞれ前回読んだ時刻の 1 時間前から 1,000 件まで読む。
    読んだ位置は一覧ごとに cursor に残す（1 つの一覧が切れても、ほかの一覧はその page 番号で読み飛ばさない）。
  - GitHub が一覧を断ったとき（Issues の権限を承認する前など）は、その一覧の位置を変えずに残し、文書とほかの一覧の照合を続け、
    cursor を保存した後で照合を失敗として報告する。まだ一度も読めていない一覧は、読むはずだった 90 日前の時刻を cursor に残し、
    次の照合もそこから読む（次の照合の時刻から 90 日を数え直すと、その間の日を読み落とす）。時間切れで読めなかった一覧も同じ。
  - 1,000 件で切れた一覧があれば、cursor に読めた最後の更新時刻を残し、次の照合はその 1 秒前から 1 時間重ねずに読む。
    `since` はその時刻より後の更新だけを秒単位で返すので、1 秒前から読んで同じ秒に更新された残りを落とさない。
    重ねると、1 時間に 1,000 件を超えて更新された repository で同じ page を読み続けてしまう。
  - 1 秒の中に 1,000 件を超える更新があって続きの時刻が進まないときは、次の照合も同じ時刻から読み、cursor に続きの位置を残す。
    page を読み終えて切れたときも、2 分の時間切れで同じ秒の途中で止まったときも、最後に書いた項目（`<種類>#<ID>`）と、
    その次の未読の項目がある page を cursor に残す。次の照合はその 1 page 前から読み（1 page 分重ねる）、最後に書いた項目が
    同じ秒のまま見つかればそこまでを飛ばし、見つからなければ（編集されて後ろへ移った、消されたなど）何も飛ばさずに書き直す。
    件数で飛ばすと、編集されて秒から外れた項目の分だけ後ろの未読の項目が前へずれ、それを飛ばしてしまうため。
    続きを読む照合は、時間が半分を過ぎていても少なくとも 2 page（重ねた page と続きの page）を読むので、1 回に 1 page しか
    読めない repository でも、書けた項目の後ろへ毎回先へ進む。
    重ねた 1 page より多くの項目がその秒の中で間に消されたり秒から外れたりすると、最後に書いた項目もその後ろの未読の項目も
    読み始める page より前へずれ、未読の項目を読み落としうる。読み落とした項目のうち、更新時刻が
    最後まで読み終えた一覧の読み始めの時刻の 1 時間前より新しいものは次の照合の重なりで拾われるが、それより古いものは、次にその項目が
    更新されるか webhook が届くまで拾えない（#827 の「取りこぼしは日次照合で補う」の例外として認める既知の制約。1 秒に 100 件を超える更新が続き、しかもその間に 100 件を超えて秒から外れることはまれなので、
    重ねる量を増やして読み直しを増やすことはしない）。
    進み具合を残す最小の単位は 1 page（とその pull request の branch の読み取り）で、本文が大きすぎて 1 page を小さい page に
    分けて読み直すときも、その 1 page を読み終えるまで止まらない。1 page を 2 分で読めない repository は照合が進まない（既知の制約）。
  - 保存済みの issue、issue コメント、レビューコメント、終わっていない check suite（`queued`・`in_progress`・`requested`・
    `waiting`・`pending`）を 1 回 50 件まで GitHub に聞き直し、消されたものの写しを消し、変わったものを書き直す
    （一覧には消された項目が出ないので、webhook を取りこぼした削除はここで見つける）。pull request は GitHub が消さないので、
    終わった check suite は再要求されない限り変わらないので聞き直さない（再要求は下の既知の制約）。
    コメントの `301` は repository の移動なので消さず、照合を失敗にして次の回に今の名前で聞き直す。
    1 件の聞き直しが失敗しても残りは聞き続け、cursor を保存した後で最初の失敗を報告する。
    どこまで聞いたかは cursor に残し、次の照合で続きから聞く。種類の途中や種類の前で時間切れになったときも、
    聞き終えた所（種類だけのときはその種類の先頭）を残す。
  - 一覧で pull request を書いたときは、その pull request のレビュー（3 page、300 件まで）と head commit の check suite
    （3 page、300 件まで）も読んで書く。GitHub はどちらも古い順にしか返さないので、それを超えた分は webhook を取りこぼすと
    補われない（既知の制約）。check suite が読めなかったときも、読めたレビューは書いてから、その pull request を読み直しに残す。レビューと check suite には更新の一覧がないので、webhook を取りこぼしても、pull request が更新されれば
    その日の照合で写しが追いつく。GitHub はレビューの投稿と commit の push で pull request の更新時刻を進めるので、
    新しいレビューと新しい head commit の check suite は、その pull request が一覧に出ることで照合の対象になる。
    check suite の完了は pull request の更新時刻を進めないので、終わっていない check suite の聞き直しで補う。
    終わった check suite が push なしで再要求され、その再要求と完了の webhook をどちらも取りこぼしたときは、写しは次の event か
    pull request の更新まで古い結果のままになる（既知の制約。終わった check suite まで毎日聞き直すと API 呼び出しが写しの数だけ増えるため）。
    読めなかった pull request があっても一覧は先へ進め、その番号を cursor に 50 件まで残して
    次の照合が一覧より先に読み直し、cursor を保存した後で失敗を報告する（1 つの pull request で一覧が止まり続けず、
    一覧にもう出ない pull request のレビューも GitHub が答えれば読まれるように）。50 件がすでに残っているときに読めなかった
    pull request は残せないので、一覧をその pull request の手前で止め、次の照合がそこから一覧を読み直す（読めない pull request が
    50 件を超えても、GitHub が答えれば読み残しなく補われる）。pull request のレビューと check suite を書く途中で照合の時間が尽きたときも、
    書くのを止めてその pull request を同じく残し、書き終えた件数も cursor に残して、次の照合がその続きから書く（同じ先頭を
    毎回書き直して止まらないように）。続きの位置は pull request ごとに、書いたときの head commit と一緒に残す（読み直しが失敗しても
    位置はそのまま残し、ほかの pull request の位置で上書きしない）。head が変わった pull request は check suite の一覧が変わるので
    最初から書く。GitHub はレビューも check suite も古い順に返すので、新しいものは後ろに加わる。check suite より前に
    新しいレビューが加わると、続きの位置が 1 つずれてそのレビューが書かれないが、レビューの投稿は pull request の更新時刻を進めるので、
    一覧がその pull request を読み直して補う。続きの位置を使うのは読み直し待ちの pull request を読むときだけで、一覧に出た
    pull request は位置を使わず最初から書く（一覧に出たのは位置を残した後に更新されたからで、位置がずれている場合がある）。
  - 文書は 3 つの一覧より先に照合する（一覧が毎回時間を使い切って文書が読まれないままになるのを防ぐ）。
    default branch の tree を読み、文書の path に合う file のうち、保存済みの blob SHA か branch が違うものを 50 file まで
    （読めなかった file は数えず、失敗を含めて 100 回まで）、照合の時間の半分（1 分）までに読む。読み残したときは最後に試した
    file の path を cursor（`documentsAfter`）に残し、次の照合は path の順でその次の file から読み、最後の path の後は先頭に戻る。
    失敗し続ける file や毎回時間切れまでかかる file が先頭にあっても、後ろの file は次の照合で読まれる（照合は毎回その失敗を報告する）。読み残したとき（50 file を超えて変わっていたときや、読む途中で既定ブランチが
    変わったときも）は cursor に `unfinished` を残し、次の毎時に続ける。
    途中の file の読み取りが失敗しても残りの file は読み続け（失敗し続ける 1 つの file が後ろの file を止めないように）、読めた文書を書き、
    tree にない file の写しを消してから最初の失敗で照合を失敗にする。読む途中で既定ブランチが変わったときは、変わっていた file が
    なくても `unfinished` を残し、次の毎時に新しい branch の文書を読む。
    文書の path に合わなくなった写しは tree が切れていても消し、tree にない file の写しは tree が切れていないときだけ消す。
    tree の応答に一覧か `truncated` がない、または blob に path・SHA・mode がなければ、その file がないとは見なさず照合を失敗にする。
    GitHub が tree を 409 で断ったときも（空の repository だけでなく、一時的に使えない repository にも返るため見分けられない）、
    照合は切れた tree として扱い、push の job はその path を確かめられなかったものとして扱う。どちらも写しを消さない。
  - 文書の本文は path ではなく、tree がその path に載せている blob を SHA で読む（Git database API の blobs）。tree を読んでから
    本文を読むまでに branch へ push があっても、tree で見た内容だけを写す。写しの時刻は blob を読んだ時刻ではなく tree を読んだ時刻にし、
    後の tree から別の job が保存した写しを古い blob で上書きしない。blob が大きすぎて読めないときは、大きすぎる blob として
    覚えて読み直さない。blob の応答が示す size と、base64 を戻した本文のバイト数が違うときは、切れた・壊れた応答として読み取りを
    失敗にする（空の本文などで写しと Work Item の索引を消さないため）。
  - シンボリックリンク（tree の mode が `120000`）は path が文書の指定に合っても文書にしない。contents API はリンク先が同じ
    repository の通常の file なら、リンクの path のままその file の本文を返すので、指定に合わない file の本文が写しに入り、GitHub の
    権限を持たない閲覧者にも見えてしまうため。見分けられるのは tree の mode だけなので、tree からは除いて、その path に写しがあれば
    消す。push の job は repository 全体の tree ではなく、push された path が通るディレクトリだけを読む（branch で根の一覧を読み、
    その下は SHA で読むので、すべて同じ tree から見る）。GitHub は大きな repository の再帰 tree を切り、4 MiB を超える tree は
    読めないため、全体の tree では push された file を確かめられないことがある。通常の file でない path は読まずに写しを消す。
    1 つの job が読む tree の階層は根を含めて 5 つまでにし（多くのディレクトリにまたがる push でも、job の GitHub 読み取りを
    再帰 tree 1 回と blob を読んでいたころと同じくらいに収め、worker の時間内に終えるため）、それを超えるディレクトリの path は
    確かめられなかったものとして扱う。途中のディレクトリの一覧が切れている、または大きすぎて読めないときも、その path は読まず写しもそのまま残す
    （リンクか消えたのかを見分けられないため。その path は照合か push がその path を tree で確かめられるまで更新されない。既知の制約）。
  - 文書は読み終えてから default branch をもう一度読み、変わっていたら読んだ文書も tree にないことによる削除も書かない
    （push の job も同じ）。古い branch の読みが、新しい branch から別の job が保存した同じ path の写しを、後の時刻で上書きしないため。
    読み直してから書き終えるまでの間に default branch が変わり、その間に別の job が新しい branch の写しを書いた場合は防げないが、
    写しの branch が今の default branch と違うので、その後の照合が読み直して直す（1 回 50 file までなので、その分遅れることがある。
    tree が切れていてその file が載っていないときは、照合か push がその path を tree で確かめられるまで直らない。push の job は
    path が通るディレクトリだけを読むので、ふつうは次にその file が push されれば直るが、そのディレクトリの一覧も切れていれば
    再 push でも直らない。既知の制約）。
    照合が「保存済みの写しと同じ blob」と見て何も書かなかった後に、それより前に tree を読んだ push の job が古い blob を書くことは
    防がない（blob A の写しがある所に B が push され、その job が tree を読んだ後で A に戻された場合）。A に戻した push の job は
    後の tree の時刻で A を書くので B の書き込みは負けるか上書きされ、その webhook も取りこぼしたときだけ、写しの blob が tree と
    違うことを後の照合が見つけて直す。直るのはその照合が tree でその path を確かめ、blob を読んで保存できたときに限り、
    24 時間以内とは限らない（1 回に読む文書の数と時間に上限があり、tree が切れていてその path が載っていなければ照合では
    見つけられないため。その場合は次にその file を push して push の job が読めたときに直る）。変わっていない文書の時刻を照合のたびに進める書き込みは、文書の数だけ毎回
    書き込みが増え、照合の時間を文書の読み取りから奪うため行わない。
  - tree の取得や保存済み文書の列挙に時間がかかって読み取りの時間（照合の半分）を使い切っても、文書は 1 件は試し、写しの削除も
    1 件は行ってから止める。止まった所は cursor に残るので、次の照合はその続きから進む。
  - 文書の写しを消すループも、時間切れになったらそこで止め、残りは次の照合（`unfinished` で次の毎時）が消す。
  - cursor は保存した回数（`progress`）を持ち、照合は読んだときと同じ回数のときだけ保存する。毎時の reconcile と queue の照合が
    重なったとき、後に終わった古い照合が、先に保存した照合の読み直し待ちや一覧の位置を消さないため。保存できなかった照合の
    進み具合は捨て、次の照合が保存された cursor から続ける。保存は、読んだ cursor の `generation` が同じで、照合が読んだ link
    revision が今も同じときに限る。連携を外して cursor を消し、連携し直した後に新しい照合が同じ回数で保存しても、外す前に始まった
    照合はその cursor を上書きしない。
  - 1 回の照合は 2 分で区切り、読んだ所までを cursor に残して、続きを次の毎時の reconcile に回す（時間切れの照合は cursor に
    `unfinished` を残し、切れた一覧がなくても次の毎時に続ける）。一覧の page は（pull request の branch の読み取りも page ごとに行い）1 分を過ぎたら次を読まずにそこで切り、
    読んだ page を書く時間を残す。ただし同じ秒の続きを読む一覧は、重ねた page の次の page を時間に関係なく読み、時間が尽きていても
    まだ書いていない項目を 1 件は書く（重ねた page だけで時間が尽きる回が続いても、毎回 1 件ずつ先へ進むように。超過は 1 件分に収まる）。毎時の reconcile は
    始めてから 2 分を過ぎたら新しい照合を始めない。queue の job は 2 件ずつ処理されるので、2 件とも照合でも 5 分に収まる。
    照合は repository ごとに pull request の読み直しより先に行い、repository は照合を最も長く待っているもの（一度も照合して
    いないものが先）から処理する。前の repository の pull request の読み直しに時間がかかって見送られた repository は、次の回に先頭で照合される。
  - cursor の保存も、写しと同じく Workspace が閉鎖を始めていないことを同じ transaction で確かめる。
- link した直後は、90 日以内に更新された issue・pull request・コメントと、文書をすべて同じ上限で読む。
- レビューと check suite は一覧で照合できないので、webhook を取りこぼしたうえで pull request も更新されないと、
  次の event まで写しが古い（終わっていない check suite は聞き直しで追いつく）。
- commit には更新の一覧がなく、毎日の照合は commit を読まない。push の webhook を取りこぼすと、その push の commit の写しは
  作られず、日次照合では補えない。GitHub App の設定画面からその push の配信を再送すれば、配信に載っている SHA（2,048 個まで）を読み直して補える（再送の受け取りと job が成功した場合に限る。配信に載らない SHA は再送しても補えない。#827 の「取りこぼしは日次照合で補う」の例外として認める既知の制約。commit は変わらないので
  届いた push で読めば足り、取りこぼしを補うには branch ごとに commit の履歴を毎日読む必要があり、API 呼び出しが branch と
  commit の数だけ増えるため）。
- 毎時の reconcile は、照合の位置を読めなくても pull request の snapshot の読み直しは続け、照合と後始末だけを飛ばして最後に失敗を返す。
- link を外した repository の後始末は、一覧を読んだ後に照合が位置を書き換えていたら（cursor の書き込み回数 `marks` が違えば）
  位置を消さない。
- 写しと索引を書く transaction には、Workspace が閉じられていないことの確認も入れる。閉じた Workspace には書かない。

## 検討した選択肢

- **webhook の payload をそのまま保存する。** API 呼び出しは減るが、順序の入れ替わりと編集・削除の追従が弱い。
  ADR 0079 と同じく読み直す。commit は変わらないので、push の payload にある SHA を 20 個ずつ GraphQL で読む
  （1 回の push で 2,048 個まで）。1 つの webhook から複数の job ができるときは、まとめて 1 つの SQS message にし、
  worker がそれを個々の job に分けて送り直す。途中で送信に失敗しても、webhook の再送で全部を送り直せる。
- **GitHub connector（利用者の OAuth）で読む。** 退職・権限変更の扱いが重く、webhook の受け口もない。App にそろえた。
- **全文検索の索引（OpenSearch Serverless など）に入れる。** 常時課金がある。検索と回答は #829 で
  Workspace 検索の拡張から始める。
- **専用の table を作る。** export と整合性検査に table を足す必要がある。ADR 0079 と同じ Planning table に prefix を分けた。

## 結果

- Shinji が GitHub App に Issues の権限と event を足すまで、issue とコメントは取り込まれない
  （手順は [docs/github-integration.md](../github-integration.md)）。pull request・レビュー・CI・commit・文書は、
  ADR 0079 の権限のままで取り込める。
- Work Item の画面で、key を書いた GitHub の issue・pull request・コメント・レビュー・CI・commit・文書が見られる。
- 費用は webhook 1 件につき Lambda と REST API 数回、毎時の reconcile に 1 日 1 回の照合が加わる。
- link した直後の照合は 3,000 件と 50 file まで読むので、`GitHubSyncFunction` の timeout を 1 分から 5 分にする
  （queue の visibility timeout 6 分より短い）。それでも読み切れない分は、2 分の区切りで cursor に残して次の回に読む。
- 「聞く」画面と AI の回答（#829）、GitHub connector で link した issue の写しとの統合、文書の全文検索は後続とする。
