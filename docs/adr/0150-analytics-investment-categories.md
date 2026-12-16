# 0150. Analytics の投資区分の metric は query のたびに Team 全体を管理する Team の工数を読み、その Team で snapshot を固定する

- 状態: 提案
- 日付: 2026-12-15
- 関連: Issue #859、ADR 0110、ADR 0116、ADR 0119、ADR 0126

## 背景

#836 で工数の集計に投資区分（ADR 0116）を入れ、`groupBy=investment` で人月・割合・金額・Capex / Opex を出せるようにした。
#859 は、同じ区分ごとの人月・割合・金額を Analytics の widget と snapshot でも見られるようにする要望である。

Analytics の fact は Work Item の state と audit event で、工数 entry を持たない。工数を使う metric は EVM（ADR 0110）と
Work Item 単価（ADR 0126）で、どちらも API が query のたびに読む。投資区分の割り当ては Team 全体の manager だけが読め（ADR 0116）、
金額は単価表と同じく Team 全体の manager だけが見られる（ADR 0054、ADR 0126）。Shinji の方針は「なるべく安く」。

## 決定

- **Metric**：`investment-person-months`（新しい unit `person-months`）、`investment-share`（unit `percent`）、
  `investment-cost`（unit `money`）を足す。値は期間内の工数を、工数の集計の `groupBy=investment` と同じ規則
  （Work Item の割り当て、なければ Project の割り当て、どちらもなければ `unclassified`）で分けたものである。
  人月は時間 ÷ Workspace の 1 人月の時間、割合は全体の時間に対する割合、金額は Workspace の既定通貨の請求対象の原価。
  分けない `investment-share` は Capex の割合とする。金額は Work Item 単価と同じく Workspace の通貨だけを足し、
  ほかの通貨の金額は通貨名を warning で返す（換算しない。ADR 0119 と同じ考え方）。
- **Group**：新しい dimension `investment-category`（区分）と `investment-group`（`capex` / `opex` / `unclassified`）を足す。
  投資区分の widget だけが受け付け、ほかの metric では `AnalyticsGroupByInvalid`。投資区分の widget は
  この 2 つと Team（割合を除く）で分け、chart はどれかで分けることを必須にする。日・週の series は作らない。
  Table は区分ごとに Capex / Opex・時間・人月・割合・金額を返し、widget result の `currency` が金額の通貨を表す。
  Evidence はない（Work Item ごとの値ではないため）。
- **読み方**：該当 widget を含む query のときだけ、API が report の範囲の Team のうち閲覧者が Team 全体を管理する Team を、
  工数の集計と同じ `createSummary(groupBy=investment)` で Team ごとに読む。範囲は report の Team・Project の範囲で、
  Work Item の一覧では絞らない（工数は Team ごとに記録され、読める Work Item の有無で Team を落とさない。EVM と同じ）。
  全メンバーの entry、Project のない entry も含む。
  期間は query の期間を `asOf` で切ったもの。Project の filter は entry の Project に効き、担当者・状態などほかの filter は効かない。
  1 query で 20 Team を超えれば `413`（`AnalyticsInvestmentLimitExceeded`）。新しい保存 row・index・事前集計は作らない。
- **権限**：Team 全体を管理していない Team は数えず、件数を warning で返す。結果は範囲の Team と数えた Team で決まるので、
  snapshot の permission scope hash には投資区分専用の key（範囲の Team は `scope:<teamId>`、数えた Team は
  `whole-team:<teamId>`）を加え、一覧・export の再検証でも同じ規則で読み直して比べる。Work Item 単価などの費用の scope key
  （ADR 0126）とは別に持つので、同じ report に両方の widget があっても互いに影響しない。
- **使えないとき**：定期配信の runner は工数を読まず、widget は `Investment categories are not available for this run.` の
  warning だけを返す（hash にも投資区分の key を加えない）。
- 工数の集計の `filterProjectId`（1 つ）を `filterProjectIds`（集合）に変え、HTTP の query parameter は今のまま 1 つとする。

## 検討した選択肢

- 工数 entry を Analytics の fact に入れる：Work Item を持たない工数もあり、fact の形と履歴の巻き戻しが変わる。
  保存 row と backfill も要る。却下。
- 日ごとの投資区分の集計 row を worker で作る：過去の推移が速く読めるが、worker・保存 row・割り当て変更時の作り直しが要る。
  割り当てを直すと過去の工数も数え直す ADR 0116 の考え方とも合わない。却下。
- 金額を通貨ごとに返す：widget の値は 1 つの通貨しか持てない。通貨ごとの金額は工数の集計で見られるので、
  Analytics は Workspace の通貨に揃え、ほかの通貨は warning にした。Issue #859 は「金額は通貨ごと」としていたが、
  2026-12-15 に Shinji がこの扱い（Workspace の通貨だけ）を選んだ。
- 工数の閲覧権限（自分の工数・管理する Project の工数）で数える：割り当ては Team 全体の manager しか読めず、
  人によって分母が変わると割合を比べられない。Team 全体の manager に限った。

## 結果

- Report に投資区分の人月・割合・金額を置ける。CSV/PDF にも出る。
- 1 query で、数える Team ごとに工数 entry・割り当て行・予定工数（工数の集計が読むもの）の読み取りが増える。
- report の Work Item の一覧は投資区分の数に効かない。
- 更新した文書：`docs/analytics.md`、`docs/guide/pm.md`。
