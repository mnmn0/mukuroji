# 0156. DynamoDB 互換層は PostgreSQL の3つの表に保存し、key ごとの advisory lock と1つの transaction で書く

- 状態: 提案
- 日付: 2026-12-15
- 関連: Issue #942、#944、#947、ADR 0154（互換層の方式）

## 背景

ADR 0154 で、onprem の DynamoDB は PostgreSQL 上の互換層を requestHandler に差し込んで動かすと決めた。
table の持ち方、条件式と transaction の写し方、テストの流し方は #944 で決めることになっていた。

業務コードは、複数 table をまたぐ TransactWriteItems、条件付き書き込み、GSI の範囲 Query とページ分割に頼っている。
互換層はこれらを DynamoDB と同じ意味で返す必要がある。

## 決定

- PostgreSQL には DynamoDB の table ごとに表を作らず、互換層の3つの表に全 table を入れる。
  - `mukuroji_ddb_tables`: CreateTable の入力をそのまま jsonb で持つ。key・GSI・projection はここから読む。
  - `mukuroji_ddb_items`: 1 item 1行。item は DynamoDB の wire JSON（`{"S": ...}` の形）のまま jsonb で持ち、DynamoDB の数え方の item の大きさも持つ。
  - `mukuroji_ddb_index_entries`: 1 item が載る index ごとに1行（table 自身の key も1つの index として扱う）。
    item と partition key は型つきの値の SHA-256 で表す（DynamoDB の上限 2,048 バイトの key でも PostgreSQL の B-tree の1行の上限を超えないため）。
    sort key は型ごとの列（`text collate "C"`、`numeric`、`bytea`）に入れ、
    DynamoDB と同じ順（文字列は UTF-8 のバイト順、数値は10進の値順）で並べて範囲を読む。GSI の key がない item は行を作らない（sparse index）。
- table は互換層への CreateTable で作る。local の bootstrap（`ensureLocal*`）は API のプロセスの中から呼ぶので、新しく table を作るときと、既存の table に索引がそろっているときはそのまま使える。
  既存の table に GSI を足す bootstrap（Workspace Search の title 索引など）は `UpdateTable` を使うので onprem では失敗する。互換層の DeleteTable は table の全 item を消し、bootstrap は消えた item を戻さない。そのため、item の入った table は作り直さず、索引の追加は #947 の `UpdateTable` を待つ。作り直してよいのは空の table だけにする。
  CDK から作った `floci/init/dynamodb/tables.json` は定義として使えるが、Floci の初期化は AWS CLI で外の endpoint を呼ぶので、
  onprem の PostgreSQL には届かない。onprem で全 table を作り、起動時に揃っているか確かめる処理は #947 で足す。
- DeleteTable は定義の行を読んで消すまでを1つの transaction にする。`DeletionProtectionEnabled` を付けて作った table は消さずに
  ValidationException にする（保護を外す `UpdateTable` はまだないので、消せない）。UpdateTimeToLive は TTL の項目だけを1文で書き換え、table がなければ ResourceNotFoundException にする。
- 書き込みは、触る key をすべて並べ替えて `pg_advisory_xact_lock` を取り、今の item を読み、条件式を評価してから書く。
  まだない item の key も lock するので、同じ key への作成の競合でも片方だけが通る。1つの API call が1つの PostgreSQL transaction になり、
  TransactWriteItems は DynamoDB と同じ `CancellationReasons` を返して何も書かない。
  同じ table への操作は1つの request の中で1つの定義で組み立て、書く前に lock の中で保存された定義と照らす。
  1つの書き込みに同じ table の違う定義（TTL の設定だけの違いは除く）が混ざれば、途中で table が作り直されたとして ValidationException にする。
  CreateTable は DynamoDB と同じく table ごとに `TableId` を振って定義に入れるので、同じ名前・同じ定義で作り直した table も別の定義として扱い、消えた table 向けに組み立てた書き込みを後の table に入れない。
- TransactWriteItems の `ClientRequestToken` は4つ目の表 `mukuroji_ddb_request_tokens` に、request の digest と一緒に同じ transaction で完了時刻なしで記録し、commit の後に完了時刻を付けて、DynamoDB と同じく完了から10分残す。完了時刻のない行は期限切れにならないので、commit がどれだけ遅れても再送は replay になる。行は commit の後にしか他の transaction から見えないので、見えた行は commit 済みとして扱える。commit と完了時刻の記録の間でプロセスが止まった行には、その token を使った次の request（同じ request の再送は replay として答え、別の request は `IdempotentParameterMismatchException` にする）か、token 付きの次の書き込み（別の token でもよい）の掃除で完了時刻を付け、見つけてから1時間で期限切れにする。止まったプロセスと、commit の後でまだ完了時刻を記録していない遅いプロセスは見分けられない。そのため1時間の猶予を置き、commit から完了時刻の記録までが1時間を超えない限り、遅いプロセスでも自分の完了時刻から10分は再送を replay として答えられるようにする。同じ token を後で別の request に使った場合、拒否されるのは最初に拒否されてから1時間のあいだだけになる。
  token の行は書くたびに新しい世代の ID を持つ。完了時刻を付けるときは、読んだときの世代を条件にする。そのため、読んでから付けるまでのあいだに同じ token が別の request に使われても、その request の期限を始めてしまうことはない。request 自身の commit 後の記録は、ほかの request が先に付けた時刻も自分の完了時刻で上書きする。
  応答が失われた後の再送は書き込みも条件の評価もせずに成功を返し、同じ token の別の request は `IdempotentParameterMismatchException` にする。
  再送かどうかは table の定義を読む前に token の表で確かめ、lock の中でも定義の照合より先に確かめ、定義の読み取りや組み立てで失敗したときにも確かめ直すので、書いた table がその後に消えたり作り直されたりしても、commit 済みの request の再送は成功を返す（新しい table には書かない）。
- GetItem・BatchGetItem・Query・Scan は item を読んだ後に table の定義をもう一度照らし、読む前に同じ名前で作り直された table の item を古い定義で答えない（変わっていれば ValidationException）。
- 条件式・更新式・key 条件・projection は互換層の TypeScript で解析・評価する。予約語、使われない placeholder、key 属性の更新、範囲外の数値（38桁超、1E-130 未満、1E+126 以上）、空の `ConditionExpression`・`FilterExpression`・`ProjectionExpression`、partition key の条件の重複、`ProjectionExpression` と `SPECIFIC_ATTRIBUTES` 以外の `Select` の組み合わせ、GSI が射影しない属性の `ProjectionExpression` は DynamoDB と同じく拒否する。
  local secondary index がある table では、item と各 LSI の entry の大きさの合計も 400 KB までにする。
  projection と UpdateItem の `UPDATED_OLD`・`UPDATED_NEW` は、map の要素と list の index をたどった文書の path ごとに切り出す。
  `Expected` などの古い引数は受け付けない。ListTables は1ページ最大100件で `LastEvaluatedTableName` を返す。Query の `Limit` は filter の前に数え、最大 1,000 件、または item の大きさの合計が 1 MB 以下に収まる所までで（超える item は次のページに回して）ページを切って `LastEvaluatedKey` を返す。
  大きさは PostgreSQL の中で足すので、1 MB を超えた先の item は API のプロセスに読み込まない。key の大きさの上限（partition 2,048、sort 1,024 バイト）も DynamoDB と同じく拒否する。
- onprem の API は `server/src/handlers/onprem-api.ts` から起動し、`MUKUROJI_POSTGRES_URL` の PostgreSQL に Bun の組み込み client でつなぐ。
- 互換層のテストは同じテストを3つの相手に流す。既定は PGlite（PostgreSQL を同じプロセスで動かす devDependency。CI に PostgreSQL がなくても動く）、
  `MUKUROJI_TEST_POSTGRES_URL` で実 PostgreSQL、`MUKUROJI_DYNAMODB_TEST_BACKEND=floci` で Floci。Floci で通ることで、互換層だけが通るテストを防ぐ。

## 検討した選択肢

- **DynamoDB の table ごとに PostgreSQL の表を作る**: GSI ごとに列と index を作る migration が table の数だけ要る。
  item の形は table ごとに違い、結局 jsonb に入れることになるので、まとめた3表の方が少ない。
- **SERIALIZABLE で書いて衝突したら最初からやり直す**: lock は要らないが、条件付き書き込みが多い業務では retry が増え、
  まだない key の作成の競合を一意制約の違反として読み替える必要がある。advisory lock は順に取るので deadlock もしない。
- **テストを実 PostgreSQL だけで流す**: CI に PostgreSQL の service を足す workflow 変更が要る。PGlite なら今の `server:test` のままで流れる。

## 結果

- 実サーバーの e2e（`playwright.real-server.config.ts` の9件）が、DynamoDB を全部互換層に向けても Floci と同じく通った（2026-12-15）。
- Streams、TTL での削除、`UpdateTable`（GSI の追加）、`TransactGetItems` はまだない。#947 で足す。
  Streams がないので、stream で動く処理（テナントの閉鎖・エクスポート、監査ログから始まる通知・検索・Webhook・Automation など）は onprem ではまだ動かない。閉鎖を受け付けると Workspace の通常のアクセスが止まるのに、閉鎖を終わらせる処理も、失敗として戻す処理も動かない。そのため onprem の API 入口は `TENANT_LIFECYCLE_OPERATIONS` を `disabled` にして、閉鎖・エクスポートの受付を閉じる（AWS で worker を置かない stack と同じ扱い）。#947 の outbox ができたら開ける。onprem を利用者に出す前（#949）に、これらが動くことを確かめる。
  それまで DescribeTimeToLive は設定を受け付けた印として `ENABLED` を返すが、期限切れの item は消えない。
  onprem を利用者に出す前（#949）に、TTL での削除がそろっていることを確かめる。
- 文字列に NUL 文字は保存できない（PostgreSQL の `text` と `jsonb` が受け付けない）。互換層は ValidationException で拒否する。
- 全 item が1つの表に入るので、table ごとの容量やバックアップの単位は PostgreSQL 側では分けられない。
