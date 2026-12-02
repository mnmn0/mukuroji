# 0125. Slack の message shortcut「決定として記録」は interactivity の受け口で受け、Slack 利用者をメールアドレスで member に対応づけて、その member の権限で意思決定ログに記録する

- 状態: 提案
- 日付: 2026-11-29
- 関連: Issue #830、ADR 0113（Slack の取り込み）、ADR 0114（意思決定ログ）

## 背景

ADR 0114 は Slack の message shortcut「決定として記録」を後回しにし、use case が `origin: 'slack'` を server 側で
付けて呼べる形だけを用意した。Slack で決まったことを、その場で理由と出典付きの決定として残せるようにしたい。
shortcut には ADR 0113 の Slack app に interactivity の受け口を足すことと、操作した Slack 利用者を Mukuroji の
member に対応づけることが要る。費用は「なるべく安く」が方針なので、新しい table・queue・常時課金は増やしたくない。

## 決定

### 受け口と流れ

- ADR 0113 と同じ Slack app に message shortcut（callback ID `record_decision`）を足し、Interactivity の Request URL を
  `POST /api/public/slack/interactions` にする。サインインは不要で、Events API と同じく signing secret の署名
  （5 分の許容、256 KiB まで、UTF-8 として正しくない body は 400）を確かめ、`team.id` が secret の team と違えば 403、
  `api_app_id` が送られていて secret の `appId` と違えば 403 にする。secret がない環境では 404。
- shortcut を受けたら、Workspace が active かを確かめ、channel row を読んで、bot が参加中で Project に対応づけた
  channel ならモーダルを開く（`views.open`）。trigger は 3 秒で切れるので、この段階では channel row の読み取りと
  `views.open` の 2 回だけにし、利用者の対応づけと権限の確認は送信のときに行う。Team に対応づけた channel・
  対応づけのない channel・bot が抜けた channel では、理由を書いただけのモーダルを開く（Team の中の Project を選ばせる
  UI は作らない）。
- モーダルは「決定の要約」（200 文字）「決めた内容」（2,000 文字）「理由」（任意、2,000 文字）の 3 つで、要約は発言の
  最初の空でない行、内容は発言の本文で埋めておく（意思決定ログが受け付けない制御文字は除く）。`private_metadata` に
  channel、発言の `ts`、開いた時点の対応先 Team と Project を入れる。
- 送信（`view_submission`）では、入力の長さを確かめて誤りを入力欄の下に出し、channel row を読み直して、対応先が
  モーダルを開いたときの Project と同じであることを確かめる（変わっていれば記録しない）。読んだ channel row の
  mapping revision と bot の参加を、決定を書く transaction の条件にも入れ、確かめたあと記録までの間に対応づけの変更・解除や
  bot の退出があったときも記録しない。発言の permalink を
  `chat.getPermalink` で読み（発言が消えていれば記録しない）、決定を記録してモーダルを結果の表示に置き換える。
- 決めた日時は発言の `ts`、出典はその発言の permalink（表示名「Slack の発言」）、状態は有効、記録元は `slack` にする。
  記録元は server が付け、Slack の入力からは受けない（ADR 0114 のとおり HTTP の body の `slack` は断る）。
- Idempotency key は `slack-view:<view ID>` にする。view ID は開いたモーダルごとに 1 つなので、応答が 3 秒を過ぎて
  Slack がエラーを出したあとに同じモーダルで「記録」を押し直しても、決定は 1 件のままになる。
  送信も 3 秒以内に応答する必要があるので、channel row・`users.info`・`chat.getPermalink` の 3 つは並行して読み、
  そのあとの記録は DynamoDB の transaction 1 回にとどめる。

### Slack 利用者と member の対応づけ

- `users.info` で利用者を読み、次をすべて満たすときだけ、プロフィールのメールアドレスを小文字にしたものを member key
  （Workspace の member key はメールアドレス）として使う。
  - 利用者の team が secret の team と同じ（Slack Connect で共有した channel の他社の利用者は、その会社が
    管理するメールアドレスなので使わない）。
  - 無効化されていない、bot・Slackbot ではない。
  - Slack がメールアドレスを確認済み（`is_email_confirmed` が `true`。値がないときも確認済みとはみなさない）。
- そのために bot scope `users:read.email` を足す（shortcut を出すための `commands` も足す）。Slack 利用者と member の対応表は保存しない（メールアドレスを
  変えたときにずれる表を持たず、毎回 Slack と Workspace の今の状態で決める）。
- 記録は、対応づけた member の今の Workspace membership と Enterprise RBAC（`projects.write` を Project で）を、
  その member 自身の API credential と同じ方法で解決した principal で行う。そのうえで意思決定ログの画面からの記録と
  同じ確認（書き込める Workspace session、Project を読めること、Project の member 以上）を通す。active な member が
  いない、権限が足りない、Project の決定が上限、などはモーダルに理由を出す。一時的な失敗（同時の追加と競合した 503、`users.info`・`chat.getPermalink` の失敗など）は
  フォームを開いたまま誤りとして出し、同じモーダルで送り直せるようにする。監査 event の actor はその member で、
  記録した人もその member になる。

## 検討した選択肢

- **member が Slack の利用者 ID を自分で結びつける（OAuth の Sign in with Slack や確認コード）。** メールアドレスが
  Slack と Mukuroji で違っても使えるが、結びつけの画面・row・解除と、確認の流れが要る。社内 app で同じメール
  アドレスを使う前提なら、まずメールアドレスの照合で足りる。違うメールアドレスを使う人が出てきたら、新しい ADR で
  結びつけを足す。
- **channel の対応づけだけで記録し、利用者を見ない。** 対応する Project を読めない人や、Workspace にいない人の
  発言・操作が記録になってしまう。
- **送信を queue に入れて worker で記録する。** 3 秒の制限は気にしなくてよくなるが、モーダルで結果や入力の誤りを
  返せない。記録は DynamoDB の transaction 1 回なので、受け口で同期に行う。
- **shortcut の段階で利用者の対応づけと権限を確かめる。** 権限のない人にフォームを見せずに済むが、trigger の
  3 秒に Slack の `users.info` と権限の解決が入り、cold start で間に合わないことがある。

## 結果

- Slack app の設定（Interactivity の Request URL、shortcut、`commands`・`users:read.email`）を足すまで、shortcut は出ない。手順は
  `docs/guide/admin.md` に書いた。使い方は `docs/guide/pm.md` に書いた。
- Project に対応づけた channel でだけ使える。Team に対応づけた channel から Project を選んで記録すること、
  決めた人・関連 Work Item をモーダルで選ぶことは、必要になったら後から足す。
- 費用は API Lambda の実行と Slack API の呼び出しだけで、新しい保存先はない。
