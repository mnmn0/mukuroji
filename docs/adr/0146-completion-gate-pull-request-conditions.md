# 0146. 完了 Gate に、報告された pull request の条件と、受け入れ条件を人が確かめた条件を足す

- 状態: 提案
- 日付: 2026-12-15
- 関連: Issue #929、ADR 0100（完了 Gate の override）、ADR 0103（報告された pull request の照会）

## 背景

完了 Gate（`completionGate`）の条件は、受け入れ条件・判断待ちの承認・承認済みの承認の 3 つだけだった。
agent は `update_task` で受け入れ条件に「満たした」を付けられるので、承認を必須にしない Team では
agent の自己申告だけで Work Item を完了にできる。

一方、agent が report に載せた pull request は、ADR 0103 で Workspace の connector から状態
（open / closed / merged、check、review）を照会して保存している。照会の結果は Web の会話に出すだけで、
完了の判定には使っていなかった。

## 決定

- 完了 Gate に 3 つの条件を足す。policy の key と条件 ID は次のとおり。
  - `pullRequestsMerged`（`pull-requests-merged`）: 報告された pull request に open のものがなく、
    報告があれば 1 件以上が merge 済み。
  - `pullRequestChecks`（`pull-request-checks`）: 報告された pull request のうち open か merge 済みのものすべてで、
    check の合成結果が `success`。check も status もない（`none`）ものは満たさない。
  - `pullRequestReviews`（`pull-request-reviews`）: 同じく open か merge 済みのものすべてで、review が `approved`。
- merge せずに close された pull request は、作り直しで捨てられたものとして条件の対象から外す。
  ただし報告されたものがすべてそうなら、`pull-requests-merged` は満たさない。
- pull request を 1 件も報告していない Work Item は 3 条件を満たす。受け入れ条件のない Work Item が
  `acceptance-criteria` を満たすのと同じで、コードを伴わない Work Item を同じ Team で扱えるようにする。
- 判定は ADR 0103 の照会（`readWorkItemArtifactStatuses`）を使うが、完了の判定では報告されたすべての pull request を
  その場で provider から読む（`verifyNow`）。保存済みの状態の新しさや、merge 済みかどうかに関わらず読み、照会の
  claim（1 Work Item に 1 分 1 回）も待たない（claim の回数は数えるので、account を順に試す仕組みは進む）。
  判定に使うのは、この読み取りで provider から確かめた状態だけで（確かめ時刻ではなく、この読み取りで確かめた
  URL かどうかで決める）、provider の一時的な障害で前の状態が残ったものや、時間内に読み終わらなかったものは、
  直前に確かめていても `unavailable` とする。
- その場で読むのは完了の判定のときだけで、Public API の `GET .../completion-gate` と MCP の `get_task` の
  `completionGate` の表示は、Web の照会と同じく保存済みの状態を使い、1 Work Item に 1 分 1 回の claim を守る。
  表示でも、未取得または古い状態があれば claim を取ったうえで provider を読むが、表示を繰り返しても 1 Work Item に
  1 分 1 回を超えて読むことはない。完了でその場で読むのは、接続を外した、または接続が repository を
  読めなくなった直後に、外す前の照会結果で完了できないようにするため。
- 照会できないときは閉じる側に倒す（`reason: "unavailable"`）。対象は、未確認の pull request が 1 件でもある
  （`repository-not-allowed`、`no-connector`、`not-accessible`、`unsupported-provider`、`unavailable`）、
  report を読み切れなかった、または 1 回で確かめる 20 件より多く報告された（`incomplete`）、
  GitHub・GitLab の pull request として読めない URL が `pull-request` として報告された（`unrecognizedCount`）、
  完了の判定のときに provider から読めなかった（表示は前の状態を出し続けるが、Gate は判定に使わない）、
  照会そのものが失敗した、照会の store を持たない実行環境（自動化の worker）で判定した、のどれか。
  `required` なら完了を拒否し、manager は ADR 0100 の override で通せる。
- merge 済みの pull request は読み直さないとしていたが（ADR 0103）、check が `success` でないもの
  （`pending`・`failure`・`none`）と review が `approved` でないものは、merge 後も読み直す。check の再実行や
  merge 後の承認で `pull-request-checks`・`pull-request-reviews` を満たせるようにする。
- 表示の照会は従来どおりで、merge 済みで check が `success`、review が `approved` の pull request は読み直さない。
- provider を読んでから完了を書き込むまでの間に接続を外した場合は止められない。provider の状態は transaction の
  外にあり、pull request の状態が読んだ直後に変わるのと同じ扱いにする。
- 判定した報告の集まりが完了の書き込みまで変わらないことを、Agent Run の table に Work Item ごとの行
  （`agent-run-pr-reports#<workItemId>`、`generation`）で確かめる。`pull-request` を含む report の書き込みは同じ
  transaction でこの行の `generation` を 1 増やす。Gate は report より先にこの行を読み、`required` の pull request
  条件が満たされたときは、完了の書き込みに「`generation` が読んだ値のまま」の condition check を加える。
  判定のあとに別の pull request が報告されると完了は 409 で失敗し、読み直して判定し直す。
- 受け入れ条件の印に、最後に「満たした」を付けた主体 `satisfiedBy` を保存する。値は呼び出し元から server が決め、
  Web に sign in した人は `person`、developer credential（Public API・MCP）と enterprise の service account は `agent`、
  自動化と import は `automation`。満たしていない条件には持たせない。
  - 「満たしていない」から「満たした」に変えた印、`acceptanceCriteriaMarks` の `satisfied: true`（すでに満たしていても）、
    置き換えの一覧で `reconfirm: true` を付けた条件は、呼び出し元を記録する。
  - 置き換えの一覧で文言を変えずに満たしたままの条件は、元の `satisfiedBy` を保つ。文言を変えた条件は新しい要求なので、呼び出し元を記録する。人が一覧を保存し直しただけで agent の印を
    人の確認に変えないため。Web では、agent や自動化の印に「人として確認する」を出し、選ぶと `reconfirm` を送る。
- 完了 Gate に `acceptanceCriteriaByPerson`（`acceptance-criteria-by-person`）を足す。受け入れ条件がすべて満たされ、
  どれも `satisfiedBy: "person"` のときに満たす。agent の自己申告だけで完了させない Team はこれを `required` にする。
- 判定は Web の更新、Public API と MCP の `complete_task`、承認の決定のどの経路でも server で行う。
  Public API の `GET /api/v1/work-items/{workItemId}/completion-gate` と MCP の `get_task` の `completionGate` にも同じ条件が出る。
  Web の Work Item 詳細の「完了 Gate」は、会話と同じ照会 API の結果で条件を示す。

## 検討した選択肢

- **check と review の結果を、照会した時点で Work Item に書き写す。** 判定が速くなるが、写しと provider の状態が
  ずれたときの扱いが増える。保存済みの照会結果をそのまま読むことにした。
- **merge されずに close された pull request を満たさない扱いにする。** 厳しいが、agent が pull request を作り直すたびに
  Work Item が完了できなくなり、override が日常の操作になる。対象から外し、すべて close のときだけ止める。
- **pull request の報告がない Work Item を満たさない扱いにする。** agent が報告しないことで Gate を避けることは防げるが、
  コードを伴わない Work Item も止まる。報告を避ける抜け道は、受け入れ条件の確認を人に求める条件で塞ぐ（#929 の続き）。
- **受け入れ条件の印を人と agent で別の欄に持つ。** 両方の状態を見せられるが、一覧の形と Gate の判定が複雑になる。
  最後に印を付けた主体だけを持ち、人が確かめ直す操作で付け替える。
- **GitHub の branch protection が求める review 数や必須 check の一覧を読む。** repository の設定を読む権限が要り、
  connector の範囲が広がる。今は review の承認と check の合成結果だけを見る。

## 結果

- 3 条件は Team が条件ごとに `off`・`warn`・`required` を選び、完了を拒否するのは `required` の条件が満たされないとき
  だけになる。たとえば `pull-requests-merged` だけを `required` にした Team では、open の pull request が残る
  Work Item は完了にできないが、merge 済みの pull request の check の失敗は拒否の理由にならない。
  どの条件も、満たされなくても manager は ADR 0100 の override で理由を残して完了にできる。
- Workspace に GitHub の接続がない、または Team の `artifactRepositories` の外の repository を報告した Work Item は、
  pull request の条件が `unavailable` になり、`required` なら manager の override が要る。
- Public API の `WorkItemCompletionGateConditionStatus.condition` の enum が広がる（説明に「条件は増える」と書いてある）。
  受け入れ条件の応答（`WorkItemAcceptanceCriterion`）に `satisfiedBy` が増える。
- pull request の条件を扱わない版（#929 より前）と、受け入れ条件の印の主体を扱わない版（#929 の 1 本目だけの版）は
  切り戻し先にしない。新しい条件のキー（`acceptanceCriteriaByPerson` を含む）を一度保存した Work Item configuration の
  行は、値を `off` にしてもキーが残り、その版では設定全体が読めない。`satisfiedBy` を保存した受け入れ条件を持つ
  Work Item の行も、その版では行全体が読めず、Gate を `off` に戻しても直らない（未 deploy なので互換は持たせない）。
- 既存の受け入れ条件には `satisfiedBy` がなく、`acceptance-criteria-by-person` を満たさない。未 deploy なので移行はしない。
- `required` か `warn` の pull request 条件がある Team では、完了の更新のたびに provider を読み、その分だけ遅くなる
  （1 回 8 秒まで、ADR 0103）。provider の rate limit への影響は、完了の回数に比例する分と、表示・Web の照会で
  1 Work Item に 1 分 1 回までの分の和になる。完了は Work Item を更新できる人か agent が 1 件ずつ行う。
  1 分 1 回は照会の claim の上限で、1 回の照会は報告された pull request ごとに pull request・check（status と
  check runs）・review を別々の request で読むので、provider への request 数は claim の回数より多い。
- 完了の書き込みに載せる report generation の condition check は、親の完了で子の revision を確かめる condition check の
  上限（70 件）の外に取る。PR の条件を足しても、子の revision の照合が外れる境目は変わらない。
- Agent Run の table に Work Item ごとの行が 1 種類増える。Workspace ID を持つので tenant の export・削除の対象になり、
  整合性の点検はこの行を key と照らして確かめる。
