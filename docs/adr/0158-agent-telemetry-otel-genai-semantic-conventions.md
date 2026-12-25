# 0158. coding agent の使用量を OTel GenAI Semantic Conventions の traces でも受け取る

- 状態: 提案
- 日付: 2026-12-21
- 関連: Issue #974, PR #967, [ADR 0061](0061-agent-token-usage-over-otlp.md),
  [ADR 0117](0117-agent-run-time-breakdown-and-peer-comparison.md),
  [ADR 0118](0118-agent-telemetry-analytics-store.md), [ADR 0149](0149-work-item-agent-cost-limit.md)

## 背景

ADR 0061・0117 で、coding agent の OpenTelemetry を `POST /api/v1/agent-telemetry/v1/logs` で受け、Claude Code の
logs event（`claude_code.api_request`・`tool_result` など）と、その event 固有の attribute（`input_tokens`、
`cost_usd`、`tool_name` など）だけを読むと決めた。Agent Run は runtime に `codex`・`kiro`・`other` を持つが、
これらの runtime の使用量は Run に積み上がらない。PR #967 で、読めない形式の export に警告を返すようにした。

発表「Agents inside a factory of agents inside a factory of ...」（yokomachi、JAWS-UG AI Builders Day 2026）では、
Claude Agent SDK の telemetry が OpenInference の形式で出ていて、AWS の評価の仕組み（AgentCore Recommendations）が
受け付けず、OTel GenAI Semantic Conventions（`gen_ai.operation.name`、`gen_ai.input.messages` など）の span に
変換すると通った、という話があった。agent の telemetry の形式は OpenTelemetry の GenAI Semantic Conventions に
寄りつつある。runtime ごとに専用の読み方を足すより、この共通の形式を 1 つ読むほうが保守しやすい。

GenAI Semantic Conventions の中心は span で、操作（`gen_ai.operation.name`: `chat`、`execute_tool`、`invoke_agent`
など）ごとに 1 span を作り、使用量（`gen_ai.usage.input_tokens`・`gen_ai.usage.output_tokens`）、model
（`gen_ai.request.model`・`gen_ai.response.model`）、tool 名（`gen_ai.tool.name`）、会話の ID
（`gen_ai.conversation.id`）を attribute に持つ。会話の中身（`gen_ai.input.messages`・`gen_ai.output.messages`・
`gen_ai.system_instructions`、tool の引数・結果）も同じ span に載りうる。推定費用の attribute はない。
規約はまだ Development の段階で、属性名が変わることがある。

方針は引き続き「なるべく安く」で、常駐の collector は置かない（ADR 0061）。

## 決定

- **受け口**：Public API に `POST /api/v1/agent-telemetry/v1/traces` を足す。今の logs の受け口と同じく
  OTLP/HTTP の JSON だけを受け（protobuf は `415`）、scope は `work-items:write`、usage は credential の持ち主の
  member に記録する。応答は OTLP の `ExportTraceServiceResponse` で、断った span の数と、PR #967 と同じ警告を
  `partialSuccess` で返す。Software factory が off の deploy では `503` で断る。
- **読む span**：`gen_ai.operation.name` が `chat`・`text_completion`・`generate_content` の span を model への request、
  `execute_tool` の span を tool の実行として読む。それ以外の span（`invoke_agent` など）は読み飛ばし、断った数にも
  入れない。
- **読む attribute（allowlist）**：
  - request: `gen_ai.usage.input_tokens`、`gen_ai.usage.output_tokens`、prompt cache の読み取り・書き込みの
    トークン数（規約にある版の属性名で読む。着手時に採る規約の版を決め、その版の名前に限る）、
    `gen_ai.response.model`（なければ `gen_ai.request.model`）
  - tool: `gen_ai.tool.name`、span の status（`ERROR` なら失敗）
  - 共通: span の開始・終了時刻（所要時間）、`gen_ai.conversation.id`（hash にして session として扱う）、
    resource または span の `mukuroji.agent_instance`
  - `gen_ai.input.messages`・`gen_ai.output.messages`・`gen_ai.system_instructions`、tool の引数・結果、
    そのほかの attribute は読まずに捨てる。保存するものは ADR 0061・0117・0118 の範囲から増やさない。
- **Run への割り当て**：ADR 0061 のまま。`mukuroji.agent_instance` と時刻で、読み取り時に Run に割り当てる。
  logs と traces は同じ member・instance・model・10 秒の bucket に足し込み、同じ export ID の受領行で再送を弾く。
  ID は traces の export から作り、logs の export の ID とは区別する。
- **費用**：GenAI の span には推定費用がないので、traces から来た request の推定費用は「不明」として保存する
  （0 ではない）。Mukuroji は model の単価表を持たない。画面と分析は、費用が不明の request があることを示す。
- **runtime**：span の resource（`service.name` など）から runtime を決めない。Run の runtime は MCP の設定から
  記録したままとする。

## 保留（Shinji の判断が要る）

- **AI 費用の上限（ADR 0149）との関係**：費用が不明の request は上限の計算に足せない。上限を設定した Work Item で、
  費用を送らない runtime が Run を始めたときに (a) 今どおり始めさせる（上限が効かない）、(b) 始めさせない、
  (c) トークン数の上限を別に持つ、のどれにするか。この ADR の Draft では (a) を仮に置き、画面に「費用が分からない
  Run がある」と出す。
- **logs 形式の GenAI event も読むか**：GenAI 規約には logs の event（`gen_ai.client.inference.operation.details`
  など）もあるが、会話の中身を載せる用途が中心で、使用量の扱いが版によって変わる。この ADR では traces だけにする。

## 検討した選択肢

- runtime ごとに専用の logs event を読む（Codex・Kiro の独自 event）：runtime が増えるたび・版が変わるたびに
  受け口を直す必要がある。却下。
- OpenInference も読む：Claude Agent SDK などの計装に多いが、GenAI 規約と別の名前の体系を 2 つ保守することになる。
  発表の事例でも GenAI 規約へ変換すれば通った。却下。必要なら送る側の collector で GenAI 規約へ変換してもらう。
- OTel collector（ADOT など）を常駐させて変換する：形式の違いを吸収できるが、常駐の費用がかかり、オンプレ版
  （ADR 0153・0155）でも別に動かす必要がある。却下（ADR 0061 と同じ理由）。
- 単価表を持って traces の費用を推定する：model と価格の更新を Mukuroji が追うことになり、外れた値が上限の判定に
  使われる。却下。

## 結果

- Codex・Kiro など、GenAI 規約の traces を出す runtime の使用量と所要時間が Run と分析に積み上がる。
- 費用が不明の request が生まれるので、Run の費用、Factory analytics の費用、分析ストアの `cost_micro_usd`
  （nullable にする）、AI 費用の上限が「不明」を扱う必要がある。
- GenAI 規約は Development の段階なので、採った版を `docs/coding-agent-mcp.md` に書き、規約の名前が変わったら
  新しい名前を足す（古い名前はしばらく残す）。
- 更新が必要な文書：`docs/coding-agent-mcp.md`（runtime ごとの設定）、`docs/agent-telemetry-analytics.md`、
  `docs/guide/coding-agent.md`、`contracts/openapi/public-api-v1.json`。
