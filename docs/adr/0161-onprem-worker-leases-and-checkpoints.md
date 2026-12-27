# 0161. onprem の worker は PostgreSQL の期限付き lock と checkpoint で、複数 pod でも定期処理と stream を1つずつ動かす

- 状態: 提案
- 日付: 2026-12-23
- 関連: Issue #942、#945、ADR 0008（AuditEvents stream の reader）、ADR 0155（Helm での配布）、ADR 0156（互換層の保存先）

## 背景

aws では EventBridge・DynamoDB Streams・SQS が、定期処理の起動、stream の読み取り位置、再試行、dead letter を受け持つ。
`workers:dev` はこれらを1つの process のメモリで代えており、再起動で位置を失い、2つ動かすと同じ処理が重なる。
onprem の worker は複数の pod で動かすので（ADR 0155）、位置を保存し、重なりを防ぎ、pod が止まったら別の pod が引き継ぐ必要がある。

## 決定

- 入口は `server/src/handlers/onprem-worker.ts` とし、Lambda と同じ handler を渡して `app/composition/onprem-worker.ts` の組み立てを呼ぶ。`workers:dev` はローカル開発用に残す。
- 定期処理は処理ごと、stream は consumer ごとに、PostgreSQL の行で期限付きの lock（lease）を取った process だけが動かす。
  期限は 30 秒で、10 秒ごとに延ばす。期限の判定には PostgreSQL の時計だけを使う。
- 取得のたびに lease の番号（token）を上げる。定期処理の記録と stream の checkpoint は、token が自分のもので期限内であることを
  行 lock で確かめた transaction の中だけで書く。遅れて動き出した古い process は、新しい process の位置を上書きできない。
- lease を失った、または処理が制限時間を超えたら、process を終了する。動いている handler は途中で取り消せないためで、再起動は Kubernetes に任せる。
  制限時間を超えた結果の保存は 5 秒で打ち切り、保存できなくても終了する。保存できなかった処理は、次の process がもう一度実行する。
- 定期処理は、実行した時間枠を処理の後に記録する。途中で止まった枠は記録されず、次の process は引き継いだ時点の枠を実行する。
  同じ枠のうちに引き継げば同じ枠をもう一度実行し、次の枠に入っていれば止まった枠は実行せず、今の枠だけを実行する。
  worker が止まっていた間の枠も1つずつ取り戻さず、今の枠を1回だけ実行する。
- stream は shard の親から順に 10 件ずつ渡し、handler が成功してから checkpoint を進める。
  失敗した record は、そのひとつだけを間隔を空けて再試行し、4回失敗したら `mukuroji_worker_dead_letters` に key と error を残して先へ進む。
- stream の配送は「少なくとも1回」とする。handler の成功から checkpoint の保存までに止まると同じ record をもう一度渡すので、
  handler は Lambda のときと同じく、同じ event を2回受けても結果が変わらないことを前提にする。
- SQS の queue は全 pod が読む。受信した message は visibility timeout の間ほかの pod から隠れるが、これは重複を減らす仕組みで、
  同じ message が2つの pod へ渡らないことまでは保証しない（標準 queue の配送は「少なくとも1回」）。handler は stream と同じく、
  同じ message を2回受けても結果が変わらないことを前提にする。
  SQS への受信・削除・timeout の延長は、応答が 10 秒（受信は待ち時間に加えて 10 秒）返らなければ打ち切り、次の受信からやり直す。
  runtime control が worker を止めている間は受信しない。受信のたびに受信回数が増え、上限を超えた message は dead letter queue へ移るためである。
- message を隠す時間は、queue の設定に任せず、受信のときと 60 秒ごとの延長で worker が指定する。最初の延長より前に process が止まっても同じ長さになる。
  Work Item の取り込みは 40 分、ほかの queue は 15 分にする。取り込みは、lock（最後に進めてから 20 分）を別の worker が持っていると
  message を消すので、止まった process の message が lock より先に戻ると、取り込みが `running` のまま残る。
  handler は制限時間（15 分）まで lock を延ばせるので、延長が全て失敗しても足りるよう、受信のときの指定だけで 15 分と 20 分の和を超える長さにする。
  lease を失った process や制限時間を超えた process の終了は、同じ process が進めていた取り込みも止めるので、この順序が要る。
  aws の queue が message を 90 分隠すのと同じ理由である。
- worker の table の key に、release や環境を区別する値は入れない。PostgreSQL の database 1つを導入1つの単位とし、
  複数の release で共有しないことを導入の条件にする。database を共有すると、一方の release が実行した定期処理をもう一方が実行済みとみなす。
  DynamoDB を互換層（ADR 0156）に替えると（#947）、application のデータも同じ database に release を区別しない table 名で入る。
  worker の key だけに識別子を足しても、database を共有できるようにはならない。
- Bun 1.3 の `SQL` は、1つの client に複数の接続を持たせて同時に使うと、別の query の結果を返す、書き込みが消える、応答が返らない、のいずれかが起きる。
  検証中に lock の取り違えとして見つかり、1.3.10 と 1.3.13 で再現した（1.4.0 では再現しなかった）。
  そのため `createBunPostgresDatabase` は接続1本の client を最大 10 個持ち、1つの client を同時に1つの query または transaction だけに貸す。

## 検討した選択肢

- **session の advisory lock**: 期限の管理が要らないが、接続が切れても古い process は処理を続けられ、書き込みを断る番号も持てない。
  transaction 単位で接続を束ねる中継（PgBouncer など）とも合わない。
- **Kubernetes の Lease で leader を1つ選ぶ**: worker に Kubernetes API の権限が要り、checkpoint の書き込みと同じ transaction で確かめられない。
- **定期処理を CronJob にする**: 毎分の処理が 8 つあり、pod の起動だけで時間と資源を使う。間隔と再試行の定義も server と chart に分かれる。
- **worker を1 pod に固定する**: 更新や node の障害で、同時に2つ動く時間も、1つも動かない時間もできる。
- **runtime を Bun 1.4 に上げる**: リポジトリ全体の版を変えることになり、この変更の範囲を超える。上げた後も接続の貸し方は変えなくてよい。

## 結果

- pod が強制終了しても、30 秒ほどで別の pod が続きを動かす。通常の停止では lease をすぐ返す。
- 監査 stream の処理は consumer ごとに1つの process で順番に進むので、pod を増やしても速くならない。
- dead letter に入った record は自動では戻らない。調べ方は [オンプレへの Helm での導入](../onprem-helm.md) に書く。
- SQS と DynamoDB Streams そのものの置き換えは #947・#948 で行う。checkpoint は stream の ARN ごとに持つので、置き換え後の stream とは混ざらない。
