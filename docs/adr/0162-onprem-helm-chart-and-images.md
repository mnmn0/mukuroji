# 0162. onprem の chart は server と Web の2つの image を、既存の Secret と初期化 Job で動かす

- 状態: 提案
- 日付: 2026-12-23
- 関連: Issue #942、#945、#946、#947、#948、#949、ADR 0153（platform の切り替え）、ADR 0155（Helm での配布）、ADR 0161（worker の lock）

## 背景

ADR 0155 は onprem を Helm chart で配布すると決め、chart と image の中身を #945 に残した。
認証（#946）、互換層の全 table 対応（#947）、S3・SQS などの置き換え（#948）はまだ無く、今の server は Floci を代わりに使わないと動かない。
Floci には認証も保存の保証も無いので、この段階の chart を本番に使えると誤解させない形が要る。

## 決定

- image は2つにする。`server` は API・worker・初期化 Job の3つの入口を持ち、起動引数で選ぶ。`web` は build 済みの静的ファイルを nginx で配る。
  base image は digest で固定し、root 以外の user と読み取り専用の file system で動かす。
- server image の起動には `bun --no-install` を使う。Bun は見つからない package を実行時に取得しようとし、
  任意の package を探す依存がそれを起こすためである。
- Web の Deployment は `Recreate` とし、更新と rollback のたびに Web を短い間止める。image は自分の版のファイルだけを持つので、
  新旧の pod が並ぶと、ある版の HTML が名指す script を別の版の pod が 404 にし、画面が開けないためである。
- pod の中の process 1 は pause コンテナにする（`shareProcessNamespace`）。process 1 は、受け口を登録するまで SIGTERM を無視するので、
  起動中に止められた pod が猶予時間いっぱいまで動き続けるためである。
- worker の pod を止めるときの猶予は 960 秒にする。Work Item の取り込みは message 1件を最長 15 分かけて進め、途中で強制終了すると、
  message が queue に戻る 40 分ほど後（ADR 0161）まで続きが進まないためである。通常の更新でこの遅れが出ないよう、
  猶予を、15 分に、停止の合図の時点で始まっていた受信の待ち（最長 20 秒）と後始末の時間を足した長さより長くする。
  queue の message そのものが失われた取り込みは自動では続かないので、message を送り直す手順を導入の手順に書く。
- image の build には commit SHA を必須にする。Web と `/api/health` が同じ仕組みで版を示し、違いを画面で知らせる。
- 秘密の値は values で受けない。chart は namespace に既にある Secret の名前だけを受け取る。環境ごとの値も image に入れない。
- 未設定だと公開済みの固定値や pod ごとの乱数で動く秘密は、onprem では全て必須にし、無ければ起動を失敗させる。
  aws とローカル開発の動きは変えない。KMS の鍵しか受け付けない Google Calendar の接続は、onprem では使えないままにする。
- S3 は path-style だけに対応する。browser に渡す署名付き URL は接続先を指定すると常に path-style になり、
  Web の CSP も接続先の host だけを許すためである。
- object storage の認証情報は必須にし、onprem の入口が全ての S3 client に渡す。依頼フォームの添付の client は、
  接続先を指定すると開発用の固定の認証情報を使うので、そのままでは認証のある storage に断られるためである。
- 削除した添付を発行済みの URL から読めなくする bucket policy（aws では CDK が作る）は、onprem では導入する人が storage に設定する。
  chart は storage の設定を持たず、初期化 Job も bucket policy を読まない。S3 互換の storage が object の tag を条件にした拒否に
  対応するとは限らず、Job が policy を必須にすると、対応しない storage では導入できなくなるためである。設定する policy と、
  設定できない場合に削除した添付が URL の期限（既定で 5 分）まで読めることは、導入の手順に書く。
- malware 検査は onprem では動かさず、検査の判定の tag を付ける仕組みも chart に含めない。API は aws と同じく、判定が
  `NO_THREATS_FOUND` の版にだけ取得用の URL を出すので、判定の無い版は取得できない。導入する人が自分で判定を付ける場合に、
  mukuroji の認証情報が判定の tag を書けないよう断る policy（aws では CDK が作る）も、導入する人が storage に設定する。
  理由は削除の policy と同じで、設定する statement は導入の手順に書く。
- 取り込みの入力を消す bucket の lifecycle（aws では CDK が作る）も、onprem では導入する人が取り込み用の bucket に設定する。
  今の版を 15 日で期限切れにし、古い版（noncurrent）になってから 15 日で削除する。2つの期限は続けて数えるので、
  削除に失敗した入力は置いてから 30 日ほど残り、15 日で全ての版が消えるわけではない。どちらの日数も 15 日より短くしない。
  worker は取り込みが終わると入力を削除するが、削除の失敗は lifecycle に任せているためである。chart は storage の設定を持たず、
  初期化 Job も lifecycle を読まない。設定する内容は導入の手順に書く。
- 削除した添付の版を消す lifecycle（aws では CDK が作る）も、同じ理由で導入する人が添付ファイル用の bucket に設定する。
  mukuroji は削除した版に tag を付けて delete marker を作るだけで、版そのものは消さない。設定しないと、削除した添付の版が
  storage に残り続ける。発行済みの URL を断る bucket policy とは別の設定である。
  aws の CDK が作る rule のうち、tag `mukuroji-upload=pending` の版を期限切れにするものは、onprem では設定しない。
  mukuroji が tag を `completed` に書き換えるのは検査の判定が付いた版だけで、検査の動かない onprem では添付済みの版にも
  `pending` が残り、この rule が添付済みの版を消すためである。確定しなかった upload の版は storage に残る。
- Floci に届く主体は、認証なしで全ての table と queue を書ける。worker はその内容をもとに object storage の tag も書くので、
  Floci を使う間は、Floci へ届く範囲を release の pod に限ることと、残したい data の bucket をつながないことを導入の条件にする。
  chart は NetworkPolicy を作らない。この条件は、Floci を置き換える #947・#948 で見直す。
- `objectStorage.endpoint` は `http://` の URL も受け付ける。検証用の Floci へ http でつなぐためである。
  それ以外の storage を `https://` にすることは導入の条件とし、chart と初期化 Job は確かめない。
- region は2つに分ける。`AWS_REGION` は Floci の region（`floci.region`）で、DynamoDB・Cognito・SQS の client が使う。
  object storage の region（`objectStorage.region`）は `MUKUROJI_OBJECT_STORAGE_REGION` で渡し、onprem の入口が S3 の client にだけ設定する。
  1つにすると、storage の region を変えたときに、Floci が別の region に作った table・user pool・queue を見失うおそれがある。
- `/api` は API へ、それ以外は Web へ、同じ host の Ingress で振り分ける。Web の応答 header は CloudFront と同じ内容を nginx が付ける。
  API の応答 header は、aws では CloudFront が付けるので、onprem の入口だけが付ける。
- `MUKUROJI_ONPREM_DYNAMODB` で DynamoDB の接続先を `postgres`（互換層）と `floci` から選ぶ。worker の lock と checkpoint は常に PostgreSQL に置く。
  chart は `floci` だけを渡し、導入時の表示と文書で検証専用と示す。#947 が終わったら `postgres` に切り替える。
- 初期化 Job は `pre-install`・`pre-upgrade`・`pre-rollback` の hook で動かす。読み取りだけの確認（schema の互換性・bucket と versioning・queue・user pool の client・table）を先に行い、worker の schema は最後に更新する。
  失敗すれば Deployment は変わらず、動いている pod はそのまま残る。
- worker の schema は前にだけ進める。migration ごとに「そのまま動かせる最も古い版」（`compatible_from`）を記録し、
  それより古い image への rollback は初期化 Job が断る。戻すには backup から PostgreSQL を復元する。
- `compatible_from` を上げる migration は、`initialization.allowIncompatibleSchema` を付けた更新でだけ適用する。
  初期化 Job は pod を入れ替える前に schema を確定するので、その間も動いている古い pod と、新しい pod が起動できなかったときの戻し先を失う。
  Job は Kubernetes API を呼ばず、どの版の pod が動いているかを知らないので、古い pod を止めたかどうかは運用者が確かめ、その1回だけ許可する。
  確かめられるように、worker は起動時の log に自分の schema の版を出し、Job は断るときに、未適用の migration を全て適用した後の下限を示す。
  許可は Helm の値だけから渡す。Job には `false` のときも環境変数を明示し、Floci の ConfigMap や `extraEnv` の同じ名前が効かないようにする。
- 初期化 Job には、API・worker と同じ環境変数と Secret を渡す。Job は必須の秘密の形を pod の入れ替えより前に確かめ、
  table を作るために application を組み立てるので、どちらにも同じ値が要る。
- 検証用の依存（Floci と PostgreSQL）は chart に含めず、`helm/verify/` に分ける。起動 script は kind と k3d の context だけを受け付ける。

## 検討した選択肢

- **Web も rolling update にし、旧版のファイルを新しい image か共有の storage に残す**: 止まらないが、直前の image を build に渡す手順か、
  書き込める共有 volume と古いファイルの掃除が要る。片方の版にしか無いファイルは rollback でも起きるので、前後どちらの版も残す必要がある。
  検証専用の段階では手順を増やさず、短い停止を選ぶ。
- **Ingress で利用者を同じ版の pod に固定する**: controller ごとに設定が違い、pod が消えた時点で固定も切れる。
- **PostgreSQL や object storage を sub chart で同梱する**: すぐ試せるが、backup と更新の責任まで chart が持つように見える。ADR 0155 も外のものを指定すると決めている。
- **values に秘密の値を書けるようにする**: 手順は短くなるが、release の履歴と利用者の Git に秘密が残る。
- **migration を pod の起動時に動かす**: hook は要らないが、更新中に新旧の pod が動く順番と rollback の可否を、pod を替える前に確かめられない。
- **下りの migration を用意する**: rollback のたびにデータを捨てる処理を保つことになり、試されないまま残りやすい。
- **初期化 Job に渡す秘密を、PostgreSQL と storage の読み取りだけに絞る**: Job が漏らせる範囲は狭まるが、秘密の形の誤りを pod の入れ替えの後でしか見つけられず、
  table を作る処理も Job から外すことになる。Job は API と同じ image を同じ namespace で動かし、ServiceAccount の token も持たないので、
  API の pod と信頼の範囲は変わらない。storage の認証情報を役割ごとに分けるかは、Floci を置き換える #948 で決める。
- **#946〜#948 が終わるまで chart を出さない**: chart・image・worker の lock は置き換え先に関係なく決められ、先に検証できる。

## 結果

- この版の chart は検証専用で、本番には使えない。今の制約は [オンプレへの Helm での導入](../onprem-helm.md) に書く。
- aws の deploy は変わらない。
- image の公開と、CI での chart の検査は #949 で行う。
