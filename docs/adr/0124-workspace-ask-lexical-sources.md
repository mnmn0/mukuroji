# 0124. 質問への回答は常設の index を持たず、読める根拠を既存の検索と Slack の写しから都度集めて AI に渡す

- 状態: 提案
- 日付: 2026-11-29
- 関連: Issue #829、ADR 0113（Slack の取り込み）、ADR 0112（GitHub の取り込み）、ADR 0037（Workspace search の title index）、ADR 0101（AI の月次上限）、`docs/ai-assistance.md`

## 背景

#829 は「Mukuroji に質問すると、Work Item・Document・コメント、取り込んだ GitHub と Slack から、
根拠の link 付きで答えが返る」ことを求める。答えに使ってよいのは、質問した人がいま読めるものだけで、
根拠がなければ推測せず「見つからない」と返す。Work Item key を含む質問には、その Work Item を
中心にした流れ（PR と CI、Slack の発言、工数、AI の費用）を返す。MCP からも同じ質問ができ、
AI の費用は既存の月次上限（ADR 0101）に入る。

制約は次のとおり。

- 費用を最小にする。1 Workspace 50 人規模で AWS の月額は $10〜13 の見積もりで、常時課金の検索基盤
  （OpenSearch Serverless は最小でも月 $170 前後）は釣り合わない。
- 閲覧権限は Mukuroji の Team / Project / Document の権限に従う。index に権限を写すと、権限の変更と
  index の更新の間に漏れる窓ができる。
- 既存の AI assistance は、生成の直前と保存の直前に根拠を同じ手順で解決し直し、根拠の revision を
  DynamoDB の ConditionCheck で固定してから保存する（再認可）。根拠の解決は、同じ入力に対して
  毎回同じ結果を返す必要がある。

## 決定

### 根拠の集め方（index を新設しない）

- `POST /api/ask/candidates`（Public API は `POST /api/v1/ask/candidates`、scope `work-items:read`）は
  質問から根拠の候補を最大 12 件返す。AI は呼ばない。
  - 質問に Work Item key があれば、その Work Item を読める場合に限り先頭に置き、その key に触れた
    Slack の発言（ADR 0113 の key index）を新しい順に最大 5 件続ける。
  - 質問を語に分け（空白・記号・ひらがなで区切り、2 文字以上、長い順に最大 6 語）、長い 4 語で
    既存の Workspace search（Work Item・コメント・Document、本文の部分一致を含む）を 1 語 1 回ずつ引く。
    当たった語の数で並べ、各候補はその場で正本を読み直して現在の revision を付ける。抜粋も索引の本文では
    なく同じ正本から作る。読めなくなったものは黙って落とす。
  - Workspace search の 1 ページは読む行数に上限があり、一致が先にあると空のページと cursor を返す。
    1 語につき 10 件そろうか 3 ページたどるまで cursor をたどる。どちらで止まっても cursor が残れば
    まだ読んでいない一致があるので、応答に `incomplete: true` を付けて、探しきれなかったことを
    「見つからない」と区別して伝える。
  - Slack は、読める Team / Project に対応づいた channel（最大 50）ごとに、保持期間内の新しい発言
    最大 300 件を Query で読み、Workspace search と同じ長い 4 語を含むものを当たった語の数で並べる
    （最大 8 件）。読む前後で channel の
    mapping revision が変わっていればその channel を捨てる。
- 回答は既存の AI assistance に新しい task `ask` を足し、`{ question, sources }` で生成する。sources は
  候補の参照（`work-item`・`work-item-comment`・`document`・`slack-message`）で、最大 12 件。
  AI 側は各 source を既存の再認可の手順で解決し直すので、候補の検索結果が変わっても回答の根拠は
  固定される。
- 根拠がない質問では AI を呼ばない（Web は候補 0 件で回答ボタンを出さない）。AI は根拠が答えに
  ならないとき `found: false` と空の回答を返し、`found` と回答の有無が食い違う出力は保存しない。

### 権限と fence

- 候補も回答も、質問した人の現在の権限で読む。Slack の発言は channel の対応先（Team / Project）の
  viewer 以上だけが読める（`canReadSlackChannelTarget`、ADR 0113 と同じ）。
- 根拠の種類ごとに、その種類の権限で読む。Enterprise の role を持つ member と Public API の
  credential は、Work Item・コメント・Slack を `work-items.read`、Document を `documents.read`
  （`documents.write`・`documents.manage` でも可）で Team / Project 単位の付与まで評価した principal で
  読む。候補の検索と回答の生成（`task: 'ask'`）の両方がこの principal を使う。Document だけの role で
  Work Item は読めず、その逆もない。どちらも読めないときだけ 403 にする。service account も、
  自分の role を種類ごとの権限で評価し直してから読む。
- 保存時の ConditionCheck:
  - Work Item: 既存どおり Work Item の `revision`。
  - コメント: 親 Work Item の `revision` と、コメント row の `version`、`deletedAt` がないこと。
  - Slack: channel row の `mappingRevision` と、発言 row の `version`、`deleted` がないこと。
    channel の付け替え・発言の編集・削除で、生成中の回答は保存されない。
- Slack の発言の引用は、アプリ内の link を channel の対応先の Team / Project の概要にし、Slack の
  permalink は別の `externalUrl` に持つ。`externalUrl` は https・認証情報と port なし・
  `*.slack.com` の host だけを受け、候補を返す Server・回答の検証・MCP・Web が contracts の同じ関数
  （`isWorkspaceAskExternalUrl`）で検査する。条件に合わない permalink は候補から外す。

### MCP

- MCP の tool `search_sources` は候補を返すだけで、AI は呼ばない。MCP の利用者は自分の agent の
  model で答えを組み立てるので、Mukuroji 側で AI を呼ぶと二重に費用がかかるため。MCP の API revision は
  9 に上げる。

### 費用

- 新しい table・GSI・常設の基盤は作らない。1 回の質問の読み取りは、Workspace search が語 4 つ ×
  最大 3 ページ（Work Item と Document を別の権限で読むときは種類ごとに行うので倍）、検索で当たった
  候補の読み直しが最大 40 件（同じく別の権限なら最大 80 件）、Slack の channel ごとの Query（300 件・
  数百 KB 程度）で、on-demand の DynamoDB で 1 回あたり 1 円に届かない。返す候補は最大 12 件で、
  読み直しの上限とは別。
- AI の費用は task `ask` の生成として既存の月次 counter と上限（ADR 0101）に入り、上限に届けば断られる。

### その 2 に回すもの

- GitHub の pull request と CI（ADR 0112）を根拠に加えること、Work Item key の流れに工数と AI の
  費用を加えることは、#827 の PR（#849）が merge された後の別 PR で行う。

## 検討した選択肢

- 選択肢 A（採用）: 既存の検索と Slack の写しから都度集める。利点: 常設費用ゼロ、権限は毎回の
  読み直しで判定するので漏れの窓がない。欠点: 言い換え（「不具合」と「バグ」）に弱い。Slack は
  channel × 300 件より古い発言を探せない。
- 選択肢 B: S3 Vectors に embedding を置く意味検索。利点: 言い換えに強い。欠点: 取り込みのたびに
  embedding の費用がかかり、権限の変更を vector の metadata に写し続ける仕組みが要る。
- 選択肢 C: OpenSearch Serverless。利点: 全文検索と意味検索を両方持てる。欠点: 最小構成でも月 $170
  前後かかり、この規模の費用見積もりと釣り合わない。

## 結果

- 追加の基盤なしに、読める範囲から根拠付きで答えられる。根拠がなければ AI の費用もかからない。
- 言い換えに弱いこと、Slack の古い発言を探せないことは受け入れる。次のどれかに当たったら選択肢 B
  （S3 Vectors）を新しい ADR で検討する: 「見つからない」の回答が質問の 3 割を超える、1 channel の
  保持期間内の発言が 300 件を大きく超えて古い発言の質問が増える、1 回の質問の DynamoDB 読み取りが
  1 MB を超える。
- 保存済みの Workspace policy は `enabledTasks` に `ask` を持たないので、Workspace 管理者が AI
  assistance の設定で「質問への回答」を有効にするまで回答は断られる（候補の検索は使える）。
- 更新した文書: `docs/guide/member.md`、`docs/guide/admin.md`、`docs/guide/coding-agent.md`、
  `docs/coding-agent-mcp.md`、`docs/ai-assistance.md`、`CHANGELOG.md`。
