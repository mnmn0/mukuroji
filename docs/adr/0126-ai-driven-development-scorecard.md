# 0126. AI 駆動開発スコアカードを Analytics の metric と定型で作り、Run の結果は Agent Run から読み、Work Item 単価は Team manager にだけ出す

- 状態: 提案
- 日付: 2026-11-30
- 関連: Issue #835、[ADR 0054](0054-team-time-rate-card.md)、[ADR 0061](0061-agent-token-usage-over-otlp.md)、
  [ADR 0108](0108-analytics-agent-usage-metrics.md)、[ADR 0111](0111-agent-run-cost-visibility.md)、
  [ADR 0119](0119-agent-cost-in-project-budgets.md)

## 背景

#835 は、プロジェクトが「AI 駆動開発であったか」を Flow・Quality・Autonomy・Economics の 4 つの観測領域で 1 画面に
並べて評価したい、という要望である。Analytics には lead-time / cycle-time と agent-tokens / agent-cost（ADR 0108）が
あり、Factory analytics（#355）には Run の成功率・手戻り率・介入数があるが、後者は Team ごとの別画面で、保存済み
レポート・フィルター・スナップショットに載らない。Work Item 1 件あたりの費用（人件費 + AI コスト）はどこにもない。
AI コストは USD のまま扱い、為替は持たない（ADR 0119）。

## 決定

1. **Run の結果を Analytics の metric にする**。期間中に終わった Agent Run（Analytics の他の metric と同じく、
   `asOf` 時点で filter に一致する認可済み Work Item の Run）を分母にした割合（%）を 4 つ足す。
   - `agent-run-failure-rate`：`failed` で終わった Run の割合。`paused` は人に渡すための停止なので分母に入れない
     （Factory analytics の成功率と同じ）。
   - `agent-rework-rate`：同じ Work Item の直前の Run が `failed` か `completed` で終わっていた Run の割合
     （Factory analytics と同じ定義）。
   - `agent-intervention-rate`：人が解放した（`released`）か、別の instance が引き継いだ（`superseded`）Run の割合。
   - `agent-autonomy-rate`（自律完遂率）：`completed` で終わり、`blocker`・`handoff` の報告がなく、
     `resumedFromRunId` を持たない（一時停止や差し戻しのあとの再開ではない）Run の割合。人に判断を求めた Run と、
     人が受け取ってから再開した Run は自律とみなさない。
   Run の結果は Run 自身の row と、Work Item ごとの Run 一覧・報告一覧（Factory analytics と同じ上限：Run 100 件、
   報告 300 件、新しい順）から決める。直前の Run を読めなかった Run の手戻りと、報告を読み切れなかった完了 Run の
   自律は「不明」として分母から外し、件数を warning で返す。保存する値は増やさない。
   usage の index の読み方と上限（1 query 500 Run、index 100 page、超えたら `413`）は agent-tokens と同じで、
   telemetry のない Run も数える。費用を含まないので、誰でも見られる Work Item の Run を数え、snapshot の permission
   scope は変えない。定期配信と Software factory のない環境では、agent-tokens と同じく warning だけを返す。
   `model` での group は受け付けない。
2. **Work Item 単価を metric にする**。期間中に実効完了した Work Item（throughput と同じ集合）ごとに、`asOf` までの
   費用を足し、その平均（既定）または中央値を widget の `aggregation` で選ぶ。
   - `work-item-unit-cost`：人件費。Work Item に付けた工数 entry の原価（billable な entry の単価 × 時間。
     予算実績と同じ数え方、ADR 0054）を Workspace の既定通貨で足す。Workspace の通貨が USD のときだけ、
     その Work Item の Agent Run の推定費用を cent に丸めて（`agentCostMicroUsdToCents`）足す。別の通貨の entry は
     数えず件数を warning で返す。
   - `work-item-agent-cost`：AI コスト。その Work Item の Agent Run の推定費用（USD）。通貨が USD でない Workspace
     ではこの widget を並べて見る。
   費用は Team の単価表（ADR 0054）と同じく Team 全体を管理する人（システム管理者と、Team に直接付与された
   manager）だけに出す。Team の全 Project を管理するだけの人は含めない。それ以外の Team の Work Item は数えず
   件数を warning で返し、snapshot の permission scope に Team 全体を管理する Team の key（`whole-team:`）を入れる。
3. **スコアカードは Analytics の定型（widget の組）にする**。新しいレポートを定型「AI 駆動開発スコアカード」から作ると、
   Flow（lead-time・cycle-time）、Quality（手戻り率・Run の失敗率）、Autonomy（人の介入率・自律完遂率）、
   Economics（agent-cost・Work Item 単価・Work Item あたりの AI コスト）の widget が並ぶ。定型は Web の既定値で、
   保存すると普通のレポートになる。

## 検討した選択肢

- Factory analytics の画面に Flow と Economics を足す：Team ごとの画面のままで、保存済みレポート・スナップショット・
  定期配信に載らない。Analytics の metric にすればフィルターとレポートの仕組みをそのまま使える。却下。
- 自律を Run の row に保存する（`blocker` / `handoff` を受けたら印を付ける）：読み取りは減るが保存値と移行が増える。
  Factory analytics と同じ上限で報告を読む方を選んだ。報告の多い Work Item が増えて「不明」が目立つなら見直す。
- 人件費と AI コストを為替レートで足す：ADR 0119 で換算しないと決めている。USD の Workspace だけ足し、それ以外は
  AI コストを別の widget で並べる。
- Work Item 単価を Project manager にも出す：工数の原価は Project manager にも見えるが、単価表（ADR 0054）は Team 全体の
  manager だけが見る。Issue の要望どおり Team manager に限った。

## 結果

- Analytics に Run の結果の metric 4 つと Work Item 単価の metric 2 つ、スコアカードの定型が増える。
- Run の結果の metric を含む query は、Run のある Work Item ごとに Run 一覧と（完了 Run に報告があれば）報告一覧を
  読む。上限は 500 Run なので、読み取りは最大で Work Item 500 件分の Query と Run 500 件の GetItem 程度である。
- Work Item 単価を含む query は、管理する Team の工数 entry と、完了した Work Item の Agent Run・usage を読む。上限は
  完了 Work Item 200 件、Team ごとの工数 entry 10,000 件、終わった Run 合計 500 件で、超えたら `413` である。
- 更新した文書：`docs/analytics.md`、`docs/guide/pm.md`、`docs/guide/coding-agent.md`。
