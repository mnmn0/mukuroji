# 0136. 前例を探す: 索引を作らず、読める終結 Project を読み取り時に語で照らして並べる

- 状態: 提案
- 日付: 2026-12-03
- 関連: Issue #865、#873、ADR 0124（質問の根拠）、ADR 0130（ふりかえり）

## 背景

「数年前に同じようなことをやった」を言葉で聞くと、終結した Project と完了した Work Item から近いものを出したい（#851 の「前例を探す」）。
似ている理由と、何が残っていて何が残っていないかを先に見せる。前例から「同じ手順で新規作成」したときは、新しい Project から
元の Project を辿れるようにする。新しい table、projection、常時課金の検索サービスは増やしたくない。

## 決定

1. 前例は終結（lifecycle `closed`）した Project だけ。完了した Work Item は、その Project の中で一致したものとして示す。
   終結していない Project の Work Item は「現状を調べる」（ADR 0124）の対象にする。
2. 検索は読み取り時に行う。`POST /api/precedents/search` が質問から語を取り（ADR 0124 と同じ `extractWorkspaceAskTerms`）、
   Directory から呼び出し元が読める Team の終結 Project を集め、次を語と照らす。
   - charter の名前・目的・説明・タグ
   - ふりかえり（ADR 0130）の要約と教訓
   - その Project の完了した Work Item の題名
   一致した語の数（名前とタグは重く数える）で並べ、上位 10 件を返す。Workspace search の索引は使わない。
   索引は Work Item の状態や Project の lifecycle を持たず、終結だけに絞れないため。
3. 権限は既存の読み取りに合わせる。Team は viewer、Project は viewer（Enterprise は検索の route を `workspace.read` で通すため、候補の Project ごとに `projects.read`、Work Item は `work-items.read` を Project で評価し直す）、
   ふりかえりは Project の viewer。読めない Project は件数にも出さない。
4. 読み取りの上限: Team ごとの Work Item は既存の要約と同じ上限まで読み、超えた Team は Work Item なしで照らして `incomplete` を返す。
   終結 Project が Team あたり当面数百件という ADR 0130 の見込みの範囲で足りる。
5. 結果ごとに「残っているもの」を返す。ふりかえり（確かめた / 当時の確認なし）と教訓の数、Work Item 数と完了数、
   実績の日付がある Work Item の数。決定やリスクの件数は手順の画面（後続）で読む。
6. 過去のプロジェクトの手順（`GET /api/teams/{teamId}/projects/{projectId}/precedent`）も読み取り時に組み立て、保存しない。
   WBS の最上位（最上位が 1 つだけならその子）を手順とし、実績の開始日の順に並べる。決定・リスクと課題は関係する Work Item の手順へ、
   なければ実績の日付が重なる手順へ置き、近況（Project の update）は日付だけで置く。どこにも入らないものは「手順の外」に残す。
   手順の範囲は親の Work Item を辿って決め、親が読めない Work Item は独立した手順にする。
   成果物は Work Item に残ったリンク（1 Project あたり 200 件まで読む）で、手順をまとめる最上位に残ったリンクも「手順の外」に出す。
   当時のメンバーは Workspace の在籍（利用停止・期限切れなら在籍なし）を添える。権限は Team と Project の viewer
   （Enterprise は Project の `projects.read`）で、Team の Work Item が WBS の上限を超えると WBS なしで並べて `incomplete` を返す。
   近況は近況の API と同じく `planning.read` が要り（Enterprise で無ければ近況を出さない）、その Project の Team だけを読む。
7. 「同じ手順で新規作成」（`POST /api/teams/{teamId}/projects/{projectId}/precedent/copies`、Idempotency-Key 必須）は、Project の作成と同じく
   Workspace 管理者だけが使える（Enterprise では新しい Project が入る Team で `projects.write` も要る）。選んだ手順を当時かかった稼働日数のまま開始日から順に並べ（実績の日付がない手順・タスクは 1 日）、
   Project テンプレートの WBS 作成（`createProjectTemplateWorkItems`）を流用して提案中（`proposed`）の Project に作る。
   charter には `precedentProjectId`（同じ Team の元 Project）、元の目的とタグ、開始・終了予定日、画面で先に入れた教訓を含む説明を保存する。
   `precedentProjectId` は作成のときだけ設定し、以後の charter 編集は前の値を保つ。元の Project は変えない。
   新しい Project の ID は Idempotency-Key と入力、読み取った手順の並び・稼働日カレンダー・目的とタグから作り、同じキーと入力の再送は
   同じ Project を作り終え、同じキーで入力が違うか元の Project・カレンダーが変わっていれば何も書かずに 409 で断る（途中まで作った
   copy を別の計画で作り終えないため。計画は保存せず、ID に含めた指紋で固定する。画面はこの `PrecedentCopyConflict` のあとだけ新しいキーでやり直し、ほかの失敗では同じキーで再開する）。
   Project の作成で呼び出し元の Workspace member の版が進むので、charter と Work Item の書き込みは member を読み直してから行い、
   その間に役割が変わっていれば 409（`PrecedentCopyAuthorizationChanged`、同じキーで再開できる）で断る。作成の流れは precedent-search module の use case が持ち、route は認可と adapter の受け渡しだけをする。
   受け入れ条件と PR のリンクが残っているタスクは手順の画面で「任せられる」と示す。

## 検討した選択肢

- Workspace search の索引に Project の lifecycle と Work Item の状態分類を足して検索する: 大きな Workspace でも速いが、
  projection と backfill が要り、終結や状態の変更のたびに文書を書き直す。終結 Project の件数では読み取り時で足りる。
- 埋め込みベクトル（S3 Vectors など）で意味の近さを測る: 言い換えに強いが、費用と取り込みの仕組みが増える。まず語の一致で始め、
  足りなければ ADR を置き換えて足す。
- 完了した Work Item を Project と並ぶ単独の結果にする: 細かく探せるが、手順・ふりかえりの単位は Project なので、Project の中の一致として示す。

## 結果

- 語の一致なので、言い換え（「不具合」と「バグ」）は見つからない。画面でそう伝える。
- 読める Team が多いと Team ごとの Work Item の読み取りが増える。上限で止めて `incomplete` を返す。
- 利用者ガイドは `docs/guide/member.md` を同じ PR で更新する。
