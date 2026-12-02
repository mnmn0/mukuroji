# 0128. 質問の根拠に GitHub の写しを Work Item key 経由で加えて link と写しの版で固定し、key の流れは読み取りの上限つきで返す

- 状態: 提案
- 日付: 2026-12-01
- 関連: Issue #829、ADR 0124（質問の根拠の集め方）、ADR 0112（GitHub の取り込み）、ADR 0113（Slack の取り込み）、ADR 0101（AI の月次上限）、`docs/ai-assistance.md`

## 背景

ADR 0124 は、Work Item・コメント・Document・Slack から根拠を集めて質問に答える仕組みを決め、GitHub の
pull request と CI（ADR 0112 の写し）を根拠に加えることを #827 の merge 後に回した。#827 は merge 済みで、
GitHub の issue・pull request・コメント・review・check suite・commit・repository 内の文書は、Planning table に
`GITHUB_ITEM#<repositoryId>#<itemType>#<itemId>` の写しとして残る。写しは、本文などに書かれた Work Item key の
index（`GITHUB_KEY#`）と、ほかの issue / pull request への参照の index（`GITHUB_REF#`）からたどれる。
写しの本文を語で引く index はない。

写しを読めるのは、repository の link 先の Team（と、link が Project を指すならその Project）の viewer 以上だけで、
link を付け替える・外すと、保存済みの写しにもすぐ効く（ADR 0112）。

## 決定

### 根拠の集め方（GitHub は Work Item key 経由だけ）

- GitHub の写しの本文を引く index は作らない。根拠の候補は Work Item key からだけたどる。
  - 質問に Work Item key があり、その Work Item を読めるときは、Slack の発言に続けて、その key に触れた GitHub の
    item（と、その中の issue / pull request を参照する item）を、質問の語に一致した数・新しい順に最大 4 件置く。
  - 質問の語で Workspace 検索を引いたあと、当たった Work Item のうち一致した語が多い上位 3 件について、その key に
    触れた GitHub の item を読み、質問の語を 1 つ以上含むものを Work Item ごとに最大 3 件、ほかの根拠と同じ並びに入れる。
  - 読む範囲は Work Item の GitHub 欄と同じ（key index 200 行、follow する issue 10 件、参照 index は 1 件につき 20 行、
    返すのは 50 件まで）。上限で切れたときは応答に `incomplete: true` を付ける。
- 候補の `source` は `{ type: 'github-activity', repositoryId, itemType, itemId, expectedRevision }` で、
  `expectedRevision` は repository の link の revision。アプリ内の `href` は link 先の Team / Project の概要、
  `externalUrl` は写しが持つ GitHub の URL。`externalUrl` が受けるのは、ADR 0124 の条件（https・認証情報と port なし）に
  加えて host が `github.com` そのものの link だけで、`gist.github.com` や `github.com.example` は受けない。
  条件に合わない URL は候補にも引用にも載せない。

### 権限と再認可

- 候補と回答は、ADR 0124 と同じ principal（Enterprise の role は `work-items.read` を種類ごとに評価したもの）で読む。
  GitHub の item は、link 先の Team / Project を Slack の channel と同じ判定（`canReadSlackChannelTarget`。
  Enterprise の role を link 先で評価し直す）で読めるときだけ返す。Work Item の GitHub 欄も同じ判定に揃える。
- 回答の生成（`task: 'ask'`）は GitHub の source を毎回読み直す。link がない・写しがない（tombstone を含む）ときは
  `not-found`（再認可では `source-changed`）、link 先を読めないときは `AiAssistanceHiddenSourceError`
  （外には 404、再認可では `permission-changed`）。link の revision が `expectedRevision` と違えば断る。
- 保存時の ConditionCheck（Planning table）:
  - repository の link row（`GITHUB_REPOSITORY#<repositoryId>`）の `entryType` と `revision`。
  - 写しの row の `entryType`（`github-activity`。tombstone になれば外れる）と `syncedAt`。
  link の付け替え・削除、写しの更新・削除で、生成中の回答は保存されない。

### Work Item key の流れ（timeline）

- 質問に読める Work Item key があれば、候補の応答に `timeline` を付ける。AI には渡さず、候補の検索と同じく
  AI の費用はかからない。
  - 出来事: Work Item の作成と最終更新、key に触れた Slack の発言（新しい順に最大 10 件）と GitHub の item
    （Work Item の GitHub 欄と同じ範囲）、Agent Run の開始（新しい順に最大 20 件）。古い順に並べ、新しい 30 件を残す。
  - 工数: Work Item の作成か 365 日前の新しい方から今までの Team の時間記録を読み、その Work Item の分を数える。
    期間をまたぐ記録は期間の中の分だけを数える（時間レポートと同じ切り方）。
    Work Item の工数の集計（時間レポートの Work Item 別）と同じく全員の記録を数えるが、読めるのは呼び出した人が
    viewer 以上の Project の記録と、Project のない記録だけ。Team の時間記録を読めなければ工数は返さない。
    Work Item を読める権限とは別に、時間記録を読む権限（Enterprise role では `teams.read`）で判定する。
    個々の記録（誰がいつ）は返さず、合計の分と件数だけを返す。
  - AI の費用: 数えた Agent Run の推定費用（`estimatedCostMicroUsd`）を US ドルで足す。足すのは ADR 0111 で
    費用を見てよい Run（Workspace 管理者、Team か Work Item の Project の manager、自分の agent の Run）だけで、
    見られない Run、費用がまだ出ていない Run（利用の記録がない、または単価がない）、集計中の利用があれば
    `costPartial: true` を付ける。
  - 上限で Run・Slack の発言・GitHub の item・出来事を切ったときは `incomplete: true` を付け、合計は下限と示す。
- 流れの組み立て（期間・切り方・合計・`costPartial`）は `workspace-ask` module の use case
  （`readWorkItemHistory`）が持ち、route は権限で絞った読み取りを port として渡すだけにする。
- Workspace の AI 支援（要約・質問への回答など）の費用は Work Item ごとに持たないので、流れの AI の費用は
  Agent Run だけ。

### MCP

- `search_sources` の結果に `github-activity` の source と `timeline` が加わる。`search_sources` はまだ release していないので、
  MCP API revision は上げない。

### 費用

- 新しい table・GSI・常設の基盤は作らない。GitHub の読み取りは、Work Item key 1 つにつき Work Item の GitHub 欄
  1 回分（key index の Query 1 回、follow する issue ごとの参照 index の Query、写しの BatchGet）で、質問 1 回で
  最大 4 key。AI の費用は ADR 0124 と同じく task `ask` の生成として月次上限（ADR 0101）に入る。
- 流れは key 1 つにつき、Work Item の読み直し 1 回、Agent Run の Query 1 回と費用を見てよい Run ごとの
  利用量の Query（最大 20 回）、時間記録の date index の Query（Team の 365 日分まで。時間レポートと同じ読み方）。

## 検討した選択肢

- 選択肢 A（採用）: Work Item key 経由でだけたどる。利点: 新しい index も費用もなく、GitHub 欄と同じ読み取りと
  権限の判定を使える。欠点: key に触れていない pull request は見つからない。
- 選択肢 B: 写しの title と本文に語の index を作る。利点: key のない pull request も語で探せる。欠点: 取り込みの
  たびに index を書く費用と、link の付け替えを index に写し続ける仕組みが要る。
- 選択肢 C: repository ごとに新しい写しを全件読んで語を比べる（Slack と同じやり方）。利点: index が要らない。
  欠点: repository の写しは commit・check suite を含めて数が多く、1 回の質問の読み取りが大きくなる。

## 結果

- GitHub の pull request・CI の結果を根拠に、link と写しの版で固定した回答を返せる。
- Work Item key を書けば、AI を呼ばずに流れ・工数・AI の費用が分かる。
- 工数は Team の 1 年分の時間記録を読むので、記録の多い Team では質問が遅くなる。Work Item ごとの工数の
  集計 row が要ると分かったら新しい ADR で検討する。
- key に触れていない GitHub の item が見つからないことは受け入れる。key を書かない pull request の質問が多いと
  分かったら、選択肢 B を新しい ADR で検討する。
- 更新した文書: `docs/guide/member.md`、`docs/guide/coding-agent.md`、`docs/coding-agent-mcp.md`、
  `docs/ai-assistance.md`、`docs/public-api.md`、`CHANGELOG.md`。
