# coding agent の telemetry 分析ストア（S3 + Athena）

coding agent（今は Claude Code）から受けた OpenTelemetry の event と、Agent Run・Work Item の値を S3 に Parquet で残し、
Athena の SQL で後から自由に集計できるようにする仕組みです。決めた理由は [ADR 0118](adr/0118-agent-telemetry-analytics-store.md)。
画面で見られる集計（Run の所要時間の内訳、Factory analytics の比較）は [ADR 0117](adr/0117-agent-run-time-breakdown-and-peer-comparison.md)
で、こちらはその元の event を残して、軸を後から選べるようにするものです。

## 有効にする

CDK context `mukuroji:agentAnalytics=true` で deploy します。`mukuroji:softwareFactory=true` も必要です
（[`cdk/README.md`](../cdk/README.md#optional-modules)）。作られるもの：

- S3 bucket `AgentAnalyticsBucket`（非公開、SSE-S3、data は 400 日、Firehose の失敗分は 30 日、Athena の結果は 7 日で削除）
- Glue database `<stack 名>_agent_analytics`。stack 名に大文字や `-` があるときは、小文字にして `_` に置き換え、元の名前の SHA-256 の先頭 8 文字を足した `<変換した名前>_<hash>_agent_analytics` です（既定の stack `Mukuroji` では `mukuroji_e071bebf_agent_analytics`）。table は `agent_events`・`agent_runs`・`agent_work_items`
- Firehose stream 3 本（Direct PUT、15 分か 64 MB ごとに Parquet で書く。dynamic partitioning のため、その 1.5 倍まで遅れることがあります）
- Athena workgroup は Glue database の名前の `_` を `-` にしたもの（既定の stack では `mukuroji-e071bebf-agent-analytics`）。query ごとに 1 GiB を超える scan は止まります

off のときは API も job も何も送りません。

on の環境では、Workspace の閉鎖は分析ストアの `workspace_key` の object と共有の `agent-analytics-errors/`・`athena-results/` も消します。
Firehose は S3 への配信に失敗すると最大 24 時間送り直すので、閉鎖のエクスポートは要求から 24 時間 30 分たってから始まります。
削除では、対象 Workspace の object を消す前に始まった query が結果を書き終えるよう、`athena-results/` を消す前に最後の削除から 35 分待ちます。その後に他の Workspace の query が書いた結果や、待機の後に書かれた失敗 object は閉鎖を止めません。これは Athena の DML query timeout（既定 30 分）に頼っているので、account の service quota でこの値を上げないでください。

## 保存するもの・しないもの

保存するのは、ADR 0061・0117 で受け口が読む allowlist の値だけです。prompt、tool の入出力（Bash の command など）、
error の本文、生の session ID・instance ID・member ID・Workspace ID は保存しません。

| table | 行 | 主な列 |
| --- | --- | --- |
| `agent_events` | 受けた event 1 件 | `event_id`、`occurred_at_ms`、`event_name`（`api_request`・`api_error`・`tool_result`・`tool_decision`・`user_prompt`）、`member_key`、`instance_hash`、`session_hash`、`sequence`、`model`、トークン 4 種、`cost_micro_usd`、`duration_ms`、`tool_kind`（`builtin`・`mcp`・`skill`）、`tool_name`、`success`、`decided_by_person` |
| `agent_runs` | Run の開始時（`record_kind = 'started'`）と日次（`'daily'`） | `run_id`、`recorded_at_ms`、`team_id`、`work_item_id`、`instance_hash`、`runtime`、`started_at_ms`、`member_key`・`project_id`・`work_item_type_id`・`planned_effort_minutes`・`size_band`・`priority`・`compare_fields_json`（`started` だけ）、`state`・`outcome`・`finished_at_ms`（`daily` だけ） |
| `agent_work_items` | 日次の Work Item の値 | `team_id`、`work_item_id`、`exported_at_ms`、`status_category`、`project_id`、`work_item_type_id`、`planned_effort_minutes`、`size_band`、`remaining_effort_minutes`、`priority`、`actual_start_date`、`actual_end_date`、`archived` |

- `workspace_key` は Workspace ID の SHA-256（小文字 16 進）、`dt` は S3 の object ごとの日付（UTC、`yyyy-MM-dd`）で、どちらも partition です。`dt` は Firehose が object の中で一番早く受け取った record の日付です。UTC 0 時の少し後に受けた行は前日の `dt` に入ることがあり、0 時の直前に受けた行は Firehose に届くのが 0 時を過ぎて翌日の `dt` に入ることがあります。期間で絞るときは、`dt` を前日から翌日まで読み、`received_at_ms` で期間を絞ってください（下の例のとおり）。
- `member_key` は member ID の HMAC（`MUKUROJI_WORKSPACE_AUDIT_PSEUDONYM_KEY`）で、同じ環境の同じ人なら同じ値になります。
- `size_band` は `up-to-2h`・`up-to-1d`・`up-to-3d`・`over-3d`・`none`（見積もりなし）。
- `compare_fields_json` は Run 開始時の選択式・複数選択・数値・はい/いいえの custom field の値で、field ID を key にした JSON です。
- 再送された export は同じ `event_id` で二重に入ることがあります。集計では `event_id` で 1 件にします。
- Run と Work Item は日ごとに新しい行が増えます。最新の値は `recorded_at_ms`・`exported_at_ms` の一番新しい行です。
- event が Athena で見えるまで最大 22.5 分ほど（Firehose の buffer 15 分の 1.5 倍）です。日次の書き出し（UTC 0 時）は、開始日（UTC）が当日から 30 日前までの Run と、その Work Item の今の値を書きます。そのため、Run の終了は、開始日の 30 日後の書き出しまでに起きたものなら、次の日次の書き出し（最大で約 24 時間後）と Firehose の buffer（最大 22.5 分ほど）を待って届きます。合わせて 24 時間を少し超えることがあります。それより後の終了は反映されず、最後に書き出した状態のまま残ります（開始から 30 日以内の終了でも、開始日の 30 日後の書き出しの後なら反映されません）。Work Item の値は、その Work Item にこの範囲の Run が 1 つでもあるあいだ毎日書き出され、なくなった後の変更は反映されません。

## query を書く

Athena の console で workgroup を選んで書きます。`workspace_key` を必ず指定してください（指定しない query は partition を
探せずに失敗します）。Workspace ID から次のように求めます。

```sql
SELECT lower(to_hex(sha256(to_utf8('<Workspace ID>')))) AS workspace_key;
```

下の例は `<key>` をその値に、期間を見たい日に置き換えて使います。

### 重複を除いた event と、最新の Run

```sql
WITH events AS (
  SELECT * FROM (
    SELECT e.*, row_number() OVER (PARTITION BY event_id ORDER BY received_at_ms) AS n
    FROM agent_events e
    -- dt は object の日付なので前日から翌日まで読み、受信時刻で期間を絞る。
    WHERE workspace_key = '<key>' AND dt BETWEEN '2026-11-30' AND '2027-01-01'
      AND received_at_ms >= to_unixtime(from_iso8601_timestamp('2026-12-01T00:00:00Z')) * 1000
      AND received_at_ms < to_unixtime(from_iso8601_timestamp('2027-01-01T00:00:00Z')) * 1000
  ) WHERE n = 1
),
started AS (
  -- Firehose は送り直した record を二重に残すことがあるので、開始の行は Run ごとに 1 行にする。
  SELECT * FROM (
    SELECT r.*, row_number() OVER (PARTITION BY run_id ORDER BY recorded_at_ms) AS n
    FROM agent_runs r
    WHERE workspace_key = '<key>' AND record_kind = 'started' AND dt BETWEEN '2026-11-01' AND '2026-12-31'
  ) WHERE n = 1
),
latest AS (
  SELECT * FROM (
    SELECT r.*, row_number() OVER (PARTITION BY run_id ORDER BY recorded_at_ms DESC) AS n
    FROM agent_runs r
    WHERE workspace_key = '<key>' AND record_kind = 'daily' AND dt BETWEEN '2026-11-01' AND '2027-01-31'
  ) WHERE n = 1
),
runs AS (
  SELECT s.run_id, s.team_id, s.work_item_id, s.member_key, s.instance_hash, s.runtime,
         s.work_item_type_id, s.size_band, s.compare_fields_json,
         s.started_at_ms, l.finished_at_ms,
         -- 終わっていない Run は、画面と同じく今まで続いているとみなす。
         coalesce(l.finished_at_ms, CAST(to_unixtime(current_timestamp) * 1000 AS bigint)) AS until_ms, l.outcome
  FROM started s LEFT JOIN latest l ON l.run_id = s.run_id
)
SELECT ... -- 下の例の本体
```

以下の例は、この `WITH` の後の `SELECT ...` を置き換えて使います。CTE を足す例は、新しい `WITH` を書かずに、`runs AS (...)` の後にカンマで続けます。event は「同じ人・同じ instance で、Run の開始から終了までに
起きたもの」をその Run に割り当てます（画面の集計と同じ規則です）。

### Work Item ごとの時間とトークン

```sql
SELECT r.team_id, r.work_item_id,
       count(DISTINCT r.run_id) AS runs,
       sum(e.input_tokens + e.output_tokens + e.cache_read_tokens + e.cache_creation_tokens) AS tokens,
       sum(CASE WHEN e.event_name = 'api_request' THEN e.duration_ms END) / 60000.0 AS ai_minutes,
       sum(CASE WHEN e.event_name = 'tool_result' THEN e.duration_ms END) / 60000.0 AS tool_minutes
FROM runs r
JOIN events e ON e.member_key = r.member_key AND e.instance_hash = r.instance_hash
             AND e.occurred_at_ms >= r.started_at_ms AND e.occurred_at_ms < r.until_ms
GROUP BY 1, 2
ORDER BY tokens DESC
LIMIT 50;
```

### 何回目の Run か（手戻り）

Run の行は通し番号を持ちません。Work Item ごとに開始時刻の順で数えます。開始が同じ時刻なら `run_id` の順です。

```sql
SELECT run_id, team_id, work_item_id, started_at_ms,
       row_number() OVER (PARTITION BY team_id, work_item_id ORDER BY started_at_ms, run_id) AS run_number
FROM runs;
```

Mukuroji の Work Item には実績工数の項目がありません。「最終的な実績」は `agent_work_items` の実績の開始日と終了日、
残りの見積もり（`remaining_effort_minutes`）と、上の query で event から足した時間で比べます。

### 同じ種類・規模なのに時間がかかったタスク

```sql
-- 上の WITH の続き（runs AS (...) の後）に書く。
, per_item AS (
  SELECT r.work_item_type_id, r.size_band, r.work_item_id,
         sum(r.until_ms - r.started_at_ms) / 60000.0 AS run_minutes
  FROM runs r
  -- 比べる所要時間があるのは終わった Run だけ。
  WHERE r.size_band <> 'none' AND r.finished_at_ms IS NOT NULL
  GROUP BY 1, 2, 3
),
groups AS (
  SELECT work_item_type_id, size_band, approx_percentile(run_minutes, 0.5) AS median_minutes, count(*) AS items
  FROM per_item GROUP BY 1, 2
)
SELECT p.*, g.median_minutes, p.run_minutes / g.median_minutes AS ratio
FROM per_item p JOIN groups g USING (work_item_type_id, size_band)
WHERE g.items >= 3 AND p.run_minutes >= 2 * g.median_minutes
ORDER BY ratio DESC;
```

規模の代わりに custom field で分けるときは、`size_band` を `json_extract_scalar(r.compare_fields_json, '$["<field ID>"]')` に替えます。

### tool・MCP・skill ごとの時間

```sql
SELECT tool_kind, tool_name, count(*) AS calls,
       sum(CASE WHEN success = false THEN 1 ELSE 0 END) AS failures,
       sum(duration_ms) / 60000.0 AS minutes,
       approx_percentile(duration_ms, 0.9) AS p90_ms
FROM events
WHERE event_name = 'tool_result'
GROUP BY 1, 2
ORDER BY minutes DESC
LIMIT 30;
```

### model ごとのトークンと推定費用

```sql
SELECT model, count(*) AS requests,
       sum(input_tokens) AS input_tokens, sum(output_tokens) AS output_tokens,
       sum(cache_read_tokens) AS cache_read_tokens, sum(cache_creation_tokens) AS cache_creation_tokens,
       sum(cost_micro_usd) / 1e6 AS cost_usd,
       sum(duration_ms) / 60000.0 AS ai_minutes
FROM events
WHERE event_name = 'api_request'
GROUP BY 1
ORDER BY cost_usd DESC;
```

## 費用

ap-northeast-1 の料金（2026-11-28 時点）で、Firehose は受けた量 1 GB あたり Direct PUT $0.036・Parquet 変換 $0.022・
dynamic partitioning $0.032、Athena は scan 1 TB あたり $5（query ごとに最小 10 MB）です。50 人が 1 日 8 時間使って
月 9 GB 前後なら、合わせて月 $1 前後の見込みです。待機中は S3 の保存分だけかかります。
