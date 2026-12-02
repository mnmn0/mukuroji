# 0118. coding agent の telemetry event を S3 に Parquet で残し、Athena で後から自由に集計する

- 状態: 提案
- 日付: 2026-11-28
- 関連: Issue #838, Issue #834, [ADR 0061](0061-agent-token-usage-over-otlp.md),
  [ADR 0117](0117-agent-run-time-breakdown-and-peer-comparison.md), [ADR 0029](0029-software-factory-deploy-switch.md)

## 背景

ADR 0117 で、tool・待ち時間・model ごとの時間を DynamoDB に足し込み、決まった切り口（Run、Work Item、Factory analytics の
「種類 × 規模」比較）で見せるようにした。Shinji は「同じタスクレベルなのに差が出ている」ことを後から分析できる基盤を
求めている。比べたい軸（custom field、model、runtime、担当、tool の組み合わせ）は後から変わるので、決まった集計だけでは
足りない。event を1件ずつ DynamoDB に置くと行数と書き込みが event 数に比例して費用が増える（ADR 0117 で却下）。

費用は「なるべく安く」が方針で、待機中に費用がかからないことを重視する。保存してよいのは ADR 0061・0117 の allowlist の
値だけで、prompt、tool の入出力、error の本文は保存しない。

2026-11-28 に AWS Pricing API で確かめた ap-northeast-1 の料金：

| 項目 | 料金 |
| --- | --- |
| Amazon Data Firehose Direct PUT（最初の 500 TB） | $0.036 / GB（record ごとに 5 KB 単位に切り上げ） |
| Firehose の Parquet 変換 | $0.022 / GB |
| Firehose の dynamic partitioning | $0.032 / GB、$0.008 / 1,000 object、JQ 処理 $0.112 / 時間 |
| Athena | $5 / TB scan（query ごとに最小 10 MB） |
| Glue Data Catalog | 100 万 object まで無料、request は月 100 万回まで無料 |
| S3 Standard | $0.025 / GB 月 |

## 決定

- **保存先**：CDK の任意 module `mukuroji:agentAnalytics`（`softwareFactory` が前提。既定は off）で、専用の S3 bucket、
  Glue database、table ごとの Firehose stream（Direct PUT）、Athena workgroup を作る。deploy はこの PR では行わない。
- **table**：3 つに分ける。
  - `agent_events`：OTLP logs の受け口が受けた event を1件1行で残す。`api_request`（model、トークン 4 種、推定費用、
    `duration_ms`）、`api_error`、`tool_result`（tool の種類と名前、成否、`duration_ms`）、`tool_decision`（人が判断したか）、
    `user_prompt`（時刻だけ）。session は ADR 0117 と同じ hash、instance ID も hash だけ。
  - `agent_runs`：Run の開始・引き継ぎ・再開の時点で、比較の軸を写した `started` 行（種類、Project、見積もり、規模、優先度、
    選択式・複数選択・数値・はい/いいえの custom field の値を JSON で）。日次の job が Run の状態（state、outcome、終了時刻）を
    `daily` 行として足す。
  - `agent_work_items`：日次の job が、対象 Run の Work Item の今の値（状態の分類、見積もり、残り、実績の開始・終了日、
    archive）を書く。
- **partition**：`agent-analytics/<table>/workspace_key=<hash>/dt=<UTC の受信日>/`。`workspace_key` は Workspace ID の
  SHA-256（小文字 16 進）にする。個人 Workspace の ID はメールアドレスを含むことがあり、S3 の key に生で載せない。
  Firehose の dynamic partitioning（JQ で `workspace_key` を取り出す）と Parquet 変換（SNAPPY）で書き、Glue table は
  partition projection（`workspace_key` は `injected`、`dt` は日付）で探す。query は必ず `workspace_key` を指定する。
- **人の識別**：member ID は保存しない。監査 ID の HMAC に使う環境ごとの固定 key（`MUKUROJI_WORKSPACE_AUDIT_PSEUDONYM_KEY`）で
  `HMAC-SHA256("agent-analytics-member\0<workspace>\0<member>")` の先頭 32 桁を `member_key` にする。key がない環境（scheduled-jobs Lambda を含む）では
  member の列を空にする。日次の行には member の列がなく、`started` 行で結ぶ。
- **Run への割り当て**：受信時には割り当てない。Athena で `member_key`・`instance_hash` と Run の開始〜終了の時刻で
  `agent_events` と `agent_runs` を結ぶ。ADR 0061 と同じ規則を SQL で書ける。event の行は Run・Work Item・Project の ID を
  持たず、この join で得る。結び付きは受信時と同じ規則なので、結果は Run ごとの集計（ADR 0117）と一致する。
  同じ member・instance の Run が時間で重なるときは、ADR 0061 と同じく、その間の event を重なるどの Run にも結ぶ
  （一意には決めない）。同時に動かす session は instance ID を分ける運用とし、重なりは `run_id` ごとの件数で見つけられる。
  #838 は event の行に Run・Work Item・Project の ID を持たせることを挙げていたが、受信時の割り当ては後から Run の範囲が
  変わると直せない（下の「検討した選択肢」）ので、join で得ることに変えた。
- **何回目の Run か**：`started` 行に通し番号を持たない。開始時に同じ Work Item の Run を数えると、並んだ開始で番号が
  重なる。Athena で Work Item ごとに `started_at_ms`・`run_id` の順に数えれば一意に決まる（例は利用ガイド）。
- **実績工数**：Work Item に実績工数の項目がないので書き出さない（#838 が挙げた実績工数の列は作らない）。代わりに、実績は
  `agent_work_items` の実績の開始・終了日と、Run に結んだ event の所要時間（`api_request` と tool の `duration_ms`）の合計で
  表し、見積もり（`planned_effort_minutes`）と比べる。Work Item に実績工数の項目ができたら、その列を足す。
- **書き込み**：
  - 受け口は usage・activity の保存（ADR 0061・0117）が終わってから、受けた export を毎回送る（usage の合計は request の所要時間などを見ないので、違う export を再送と見分けられない。本当の再送は同じ `event_id` になり Athena で除く）。1 回の export の行を
    改行区切りの JSON 1 record（最大 900 KiB、500 行まで。de-aggregation の上限）にまとめ、Firehose の record de-aggregation で行に戻す。Firehose は record ごとに
    5 KB 単位で課金するので、行ごとに送るより安い。`event_id` は export の ID（`member_key` と保存する全項目の hash。生の member ID は入れない。model や token 数だけが違う export は別の ID になる）と順番から作り（どちらも受信時の期限で落とす前の export 全体で数え、期限を過ぎた event がある再送でも残りの event の ID は変わらない）、再送された export を Athena で
    除ける。
  - 送信の失敗は log に残して捨て、API の応答は変えない（best-effort）。Firehose が断った record は 2 回まで送り直す。
  - Run の開始時は、その Run の ID を Agent Runs table の global partition `agent-analytics-watch#<UTC 日付>` に置く
    （ID だけ、TTL 32 日）。日次の job（scheduled-jobs Lambda、UTC 0 時、`agent-run-triage` の停止 scope を共有）が過去 30 日分の
    ID を読み、閉鎖中・閉鎖済みの Workspace を除いて（page ごとに読み直し、書く直前にもう一度確かめる）、Run と Work Item の今の値を書く。上限を置かず、500 件ずつの page を読むたびに書き出すので、メモリは 1 page 分で済み、記録した Run を取りこぼさない。
- **保持と workgroup**：data は 400 日（ADR 0061 の usage と同じ）、Firehose の失敗 object は 30 日、Athena の結果は 7 日で消える。
  workgroup は query ごとの scan 上限 1 GiB を強制し、結果を SSE-S3 で暗号化する。
- **Workspace の閉鎖とエクスポート**：analytics bucket を tenant lifecycle の file namespace に 3 つ（table ごとの
  `workspace_key=<hash>/`）加え、エクスポートでは読み、閉鎖では消し、検証では残っていないことを確かめる。
  Firehose が変換できなかった record は Workspace で分けられない共有の `agent-analytics-errors/` に入り、どの Workspace の行も
  含みうるので、閉鎖ではこの prefix を全部消し、エクスポートには入れない。閉鎖する Workspace の失敗 record にはその Workspace の
  data が入りうるので、消さずには済まない。代わりに、他の Workspace の失敗 record の写しも消え、分析 store からは戻せない。
  失敗 record は分析 table に入らなかった行で、元の telemetry は usage・activity（ADR 0061・0117）として DynamoDB に残るが、
  そこにない項目（tool 名や event ごとの所要時間など）は失敗 record の写しにしかない。失敗 object は 30 日で消える調査用の
  写しなので、失うのは閉鎖時に残っていた 30 日以内の失敗分の調査材料だけで、この trade-off を採る。Athena の query 結果（`athena-results/`、7 日で消える）も同じ理由で、閉鎖では全部消し、エクスポートに
  入れない。これらの namespace はエクスポートと削除で後ろの table の後に回り、analytics を有効にしても実行中の操作の
  cursor の位置はずれない。analytics bucket がある環境では、閉鎖の最初のエクスポートを要求から 25 時間待つ。
  Firehose は通常、最大 900 秒 buffer し、その 1.5 倍まで遅れて届け、dynamic partitioning を 300 秒送り直すので、27.5 分以内に
  S3 に届く。ただし S3 への配信が失敗すると、Direct PUT の stream は最大 24 時間送り直すので、閉鎖の後に object が作られうる。
  閉鎖の後に object が残らないよう、待つ時間をこの再試行の上限より長くし、待ち終えてからエクスポート・削除・検証をする。
  閉鎖を要求した時点で Workspace は使えなくなり、新しい request は認可されない。待つ間に増えるのは、要求の前に始まった処理が
  送る record（下の「閉鎖中の Athena query」の項で上限を見積もる）と送り直しの分だけになる。
  閉鎖を終えるまで 1 日余りかかるが、閉鎖はまれな操作で、analytics を有効にした環境だけなので、閉鎖後の掃除の仕組みを
  別に持たないことを選ぶ。
- **閉鎖中の Athena query**：閉鎖の削除中に対象 Workspace の行を読んだ query は、検証の後に結果を `athena-results/` に
  書きうる。workgroup は全 Workspace の分析者が共有するので、閉鎖のために止めたり無効にしたりはしない。代わりに閉鎖ごとに
  境界の時刻を tenant administration table（閉鎖でも消さない）に持つ。削除は対象 Workspace の analytics object を消す
  直前に境界を「今から 35 分後」まで進め（後ろへは戻さない）、`athena-results/` は境界を過ぎてから消す。Athena の DML query は
  既定で 30 分で打ち切られるので、対象の行を読めた query は境界より前に結果を書き終えている。検証は `athena-results/` の
  うち境界より前に書かれた object だけを残りとみなし、境界より後の結果（他の Workspace の query）では閉鎖を止めない。
  やり直しの削除は境界を保つので、待ち直しは対象の object が見つかったときだけになる。`agent-analytics-errors/` も同じく
  共有なので、検証は閉鎖の待機（要求から 25 時間）が終わる前に書かれた object だけを残りとみなす。下の見積もりのとおり、待機の
  後には閉鎖する Workspace の record の送り直しも終わっていると仮定し、それより後の失敗 object は他の Workspace のものと
  みなす（仮定が外れた場合の残余リスクは下に書く）。
  API が Firehose に送る書き込みは 4 秒で打ち切り、そのとき送信中の request も取り消して以後は送らない。応答の後に実行環境が
  止まって後で再開しても、その request からは以後送られない。取り消しは Firehose がすでに受け付けた record を取り消さない。
  閉鎖の要求の後も Firehose に record を受け付けさせうる送り手は2つある。閉鎖の要求の直前に認可された API request は、
  usage・activity の保存の後に書き込みを始め、API の Lambda は 20 秒で打ち切られる。日次エクスポートは Workspace が
  使えることを確かめてから送るが、確かめた直後に閉鎖が始まることがあり、scheduled jobs の Lambda は 15 分で打ち切られる。
  送り手が止まった後に Firehose が request を受け付けるまでの上限は AWS の文書にないが、PutRecordBatch は同期の API で、
  接続が閉じてから何分も後に受け付けることはないと仮定する。Firehose は受け付けた record を上に書いた 27.5 分以内で
  buffer・送り直しし、S3 への配信の失敗は最大 24 時間送り直し、それでも届かない data は捨てる（24 時間以内に届く保証は
  なく、捨てられた record は object を作らない）。したがって閉鎖する Workspace の record は、要求から 24 時間 42.5 分
  以内に S3 に届くか、捨てられるかのどちらかになると見積もる。待機は 25 時間で、受け付けの遅れに 17.5 分の余裕を残す。
  この上限は AWS が保証する値ではなく、受け付けの遅れと配信の再試行についての仮定に基づく。仮定が外れると、待機の後に
  閉鎖した Workspace の object が analytics bucket に残りうる（残余リスク）。閉鎖の後に掃除し直す仕組みは持たず、
  実 AWS での配信の確認を初回 deploy の確認項目（#636）に入れる。Lambda の timeout を延ばすときは、この待機も見直す。`athena-results/` の扱いは DML query timeout が
  30 分のままであることに依存するので、account の service quota でこれを上げないこととし、運用の注意に書く。

## 検討した選択肢

- event を DynamoDB に1件ずつ置く：今の query で読めるが、書き込みが event 数に比例し、自由な集計には向かない。却下。
- Kinesis Data Streams や Lambda で Parquet を作る：shard 時間や Lambda の常時費用がかかり、変換を自前で持つ。却下。
- Glue crawler や `MSCK REPAIR` で partition を足す：crawler の実行費用と遅れが出る。partition projection なら要らない。却下。
- Workspace ID をそのまま partition にする：個人 Workspace のメールアドレスが S3 の key と Athena の結果に出る。hash にした。
- Run を受信時に割り当てて event に `run_id` を付ける：受信ごとに Run の読み取りが要り、後から Run の範囲が変わると
  直せない。Athena の join にした。
- Work Item の変更を都度書き出す：Work Item の更新経路すべてに手を入れることになる。日次の書き出しで、開始後の完了や
  見積もりの変更は次の書き出し（最大で約 24 時間後）と Firehose の buffer を待って届く。

## 結果

- 50 人・1 日 8 時間の利用で月 9 GB 前後の JSON を受けると見込み、Firehose・S3・Athena を合わせて月 $1 前後。待機中は
  S3 の保存分だけになる。
- 分析者は Athena の workgroup で SQL を書く。例は [`docs/agent-telemetry-analytics.md`](../agent-telemetry-analytics.md)。
- Firehose の buffer（15 分・64 MB）と dynamic partitioning のため、event が Athena で見えるまで最大 22.5 分ほどかかる。Run と Work Item の終わりの値は
  次の日次の書き出し（最大で約 24 時間後）に Firehose の buffer（最大 22.5 分ほど）を足した時間で届き、24 時間を少し超えることがある。
- `dt` は object ごとの日付（Firehose が object の中で一番早く受け取った record の日付、`!{timestamp}`）で、行ごとの受信日ではない。
  UTC 0 時の少し後に受けた行は前日の `dt` に、0 時の直前に受けて 0 時を過ぎてから Firehose に届いた行は翌日の `dt` に入りうるので、
  期間で絞る query は `dt` を前日から翌日まで読み、`received_at_ms` で絞る。
  行ごとの日付にする（`received_at_ms` から partition key を作る）と JQ の処理時間の課金が増え、得るものは前日と翌日の 2 partition 分の
  scan を省くことだけなので、object ごとの日付のままにする。日をまたぐ Run は 2 日分の partition を読む。
- Athena workgroup と Glue database の名前は stack 名から作る。stack 名がすでに小文字と数字だけならそのまま使い、それ以外は
  小文字にして `_` に置き換え、64 文字までに縮め、元の stack 名の hash 8 文字を足す（stack 名は大文字と小文字を区別し、`_` を
  含められないので、`Analytics` と `analytics` は別の名前になり、hash を足した名前が足していない名前と重なることもない）。
  workgroup の名前は最長 89 文字で、Athena の上限 128 文字に収まる。
- analytics を有効にした環境では、Workspace の閉鎖が終わるまで 1 日余りかかる。
- 閉鎖の待機の後に Firehose が閉鎖した Workspace の object を作らないことは、AWS が上限を示していない受け付けの遅れについての
  仮定に基づく。外れた場合は analytics bucket に object が残りうるので、実 AWS での確認を #636 の確認項目に入れる。
- 更新した文書：`docs/agent-telemetry-analytics.md`、`docs/guide/coding-agent.md`、`cdk/README.md`。
