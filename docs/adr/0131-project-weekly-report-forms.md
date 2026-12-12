# 0131. 週報の項目を Project ごとに版で持ち、次の週から効かせる。Workspace のテンプレートは選んだ時点の内容を写す

- 状態: 提案
- 日付: 2026-12-03
- 関連: Issue #872（#851 の一部）、Issue #864（回答の保存）、Issue #875（自動入力項目の算出）、ADR 0030（週報の保存と公開範囲）、ADR 0114（意思決定ログ）

## 背景

週報の中身を Project ごとにマネージャーが決められるようにしたい（#872、`docs/design/ui-redesign-851.md` の
「プロジェクトの週報」「週報のテンプレート（管理者）」「モバイルだけの画面」）。項目は 2 種類ある。記録から自動で入る項目
（メンバーの手間なし）と、書いてもらう項目（5 つまで、項目名と入力形式 7 種類）。Workspace の管理者はテンプレートを作り、
マネージャーはテンプレートを選んでから自分の Project 用に直す。選ぶとその時点の内容が写り、あとでテンプレートが変わっても
勝手には変わらない。取り込むかはマネージャーが決める。項目の変更は次の週から効き、提出済みの週報は変えない。

これまで週報の項目は ADR 0030 の固定の構成（4 つの Work Item 区分と自由記述 2 つ）だけで、Project ごとに変える場所がなかった。
回答の保存は #864 が週報の行で行うので、この ADR は「どの週にどの項目を聞くか」だけを決める。
費用は「なるべく安く」が方針なので、新しい table・index・常時課金のサービスは増やさない。
システムは未デプロイなので、既存データとの互換は考えない。

## 決定

1. Project の項目は既存の Planning table（`workspaceId` / `recordKey`）に版ごとの 1 行で置く。record key は
   `PROJECT_WEEKLY_REPORT_FORM#<teamId>#<projectId>#W#<effectiveFromWeek>#V#<4 桁 0 埋めの version>`
   （各 ID は `encodeURIComponent`）、`entryType = project-weekly-report-form-version`。週が version より前に来るので、
   「ある週に効いている版」は `#W#` から `#W#<週>#V#~` までを降順に 1 件読む Query 1 回で引ける。
   同じ prefix の `PROJECT_WEEKLY_REPORT_FORM#<teamId>#<projectId>`（`entryType = project-weekly-report-form`）に
   最新の version と `effectiveFromWeek` を持つ head 行を置き、保存は head の version を条件にした transaction
   （版の行の Put ＋ head の Update ＋ 呼び出し元の認可 fence ＋ audit event）で行う。版の行は書いたあと変えず、削除もしない。
   1 Project 1,000 版まで（それ以上は 413）。
2. 保存した版は**次の Workspace の週から**効く。週は ADR 0030 の週報と同じ決め方で、Workspace の time zone で「今日」を出し、
   Workspace の `weekStartDay` から始まる週の初日（`YYYY-MM-DD`）にする。だから版の `effectiveFromWeek` と、
   #864 が回答を載せる週報の `weekStart` は同じ値になる。Project の最初の版も次の週からで、例外は作らない。
   走っている週の設問が途中で変わらないことを、1 つの規則で保証する。
   同じ週に何度保存しても version が増えるだけで、その週にはいちばん大きい version が効く。
   ただし、次の週を待っている版（head）の `effectiveFromWeek` が次の週より後のとき（`weekStartDay` を変えたあとに起こる）は、
   新しい版もその週から効かせる。版の週は version の順に戻らないので、あとから保存した版が古い待機中の版に負けることはない。
   再送の判定も同じ規則で行い、保存済みの版の週が次の週より前（その版がもう効いている）なら再送とみなさず 409 にする。
   保存は 1 つの時刻から今週・次の週・`updatedAt` を決める。transaction を送る直前に今週を読み直し、版の
   `effectiveFromWeek` が今週以前になっていたら（処理の途中で週が変わった）409 `WeeklyReportFormWeekChanged` で拒む。
   新しい週で計算し直さないのは、マネージャーが見ていた「次の週」と違う週へ黙って効かせないため。読み直してから保存し直してもらう。
   DynamoDB の条件式は時刻を読めないので、読み直しと commit の間のわずかな時間は残る。
3. 書いてもらう項目は 5 つまで。項目は `fieldId`（英数字・ハイフン・下線の 64 文字まで。client が付け、Project 内で一意。
   回答の key になるので版をまたいで同じ項目には同じ ID を使う）、項目名（80 文字まで、trim 済み）、入力形式、必須かどうか、
   選択肢（`select` / `checkbox` のときだけ 1〜20 件、各 80 文字まで、重複なし。ほかの形式では付けられない）を持つ。
   入力形式は `short-text` / `long-text` / `select` / `checkbox` / `number` / `date` / `yes-no` の 7 種類。
   自動で入る項目は `completed-work` / `started-work` / `overdue-work` / `upcoming-work` / `recorded-time` /
   `next-week-availability` の列挙を `contracts` が持ち、前の 4 つは ADR 0030 の `WeeklyReportSectionName`
   （`completed` / `started` / `overdue` / `upcoming`）に 1 対 1 で対応させる（`weeklyReportAutoItemSection`）。
   値そのものは週報の読み取り側（#864 / #875）が記録から算出し、この ADR では「どれを出すか」だけを持つ。
4. 回答の検証は `contracts` の `parseWeeklyReportAnswerValues(fields, values)` に置き、server と Web が同じ関数を使う。
   入力形式ごとに `short-text` は 200 文字・`long-text` は 4,000 文字までの trim 済み文字列、`select` は選択肢のいずれか、
   `checkbox` は選択肢の重複なしの部分集合、`number` は絶対値 10^12 までの有限数、`date` は実在する `YYYY-MM-DD`、
   `yes-no` は boolean とする。必須の項目は未回答を拒み、任意の未回答（未設定・空文字・空配列）は結果から落とす。
   `false` と `0` は回答として残す。版が持たない項目 ID は落とさず 400 にして、古い版を見ている client に読み直させる。
5. テンプレートは Workspace に 1 テンプレート 1 行で置く。record key は `WEEKLY_REPORT_TEMPLATE#<templateId>`、
   `entryType = weekly-report-template`。行は**最新の版だけ**を持ち、公開（`PUT`）は `version` を CAS にして 1 増やす。
   1 Workspace 50 テンプレートまで、1 テンプレート 1,000 版まで。50 件の上限は Workspace ごとの件数行
   （`WEEKLY_REPORT_TEMPLATE_COUNT`、`entryType = weekly-report-template-count`）を「件数 < 50」を条件に 1 増やす Update を
   作成と同じ transaction に入れて守る。テンプレートは削除しないので件数は減らない。テンプレート ID は Idempotency-Key・actor・
   Workspace から決まる hash にする（ADR 0114 と同じ）。作成は同じ transaction で、書いたあと変えない receipt 行
   （`WEEKLY_REPORT_TEMPLATE_RECEIPT#<templateId>`、`entryType = weekly-report-template-receipt`。request の fingerprint と
   作成した version 1 の内容）も書く。同じ request の再送は receipt を読んで作成時のテンプレートを返し、件数は増やさない。
   そのあと新しい版が公開されていても、上限に達していても同じものを返す。同じ ID で内容が違う request は 409。
   過去の版の内容は行として残さない。マネージャーが選んだ時点で内容は Project の版に写るので、Project 側が自分の写しを持ち、
   テンプレート側に古い内容が要らない。
6. Project の版は「どのテンプレートのどの版から写したか」を `template`（`templateId`、`templateVersion`、写した時点で解決した
   テンプレート名）として持つ。保存の request は `{ templateId, templateVersion }` だけを送り、**内容は client が送ったものを
   そのまま保存する**（テンプレートを写したあとマネージャーが直せるのが仕様なので、server はテンプレートの内容と突き合わせない）。
   server はテンプレートが存在し `templateVersion` がその最新版以下であることだけを確かめる（違えば 400）。
   読み取りの応答は、`template` が指す版よりテンプレートの最新版が新しいとき `latestTemplate`（`templateId` と最新 version）を返し、
   「新しい版がある」と出せるようにする。次の週を待っている版（`upcoming`）があるときは、その版の `template` で判定する。
   `upcoming` が template を持たないときは、今週の版が template を持っていても `latestTemplate` を返さない
   （マネージャーがテンプレートを外したので、その更新はもう関係がない）。
   取り込むかはマネージャーが決め、取り込みは普通の保存として新しい版になる。
7. 認可は次のとおり。
   - `GET /api/teams/:teamId/projects/:projectId/weekly-report-form`: Project の viewer（Enterprise は `projects.read`）。
     Team 外の Project と見えない Project は同じ 404 にする。
   - `PUT` の同じ path: Project の manager、Team の manager、Workspace 管理者（Enterprise は `projects.manage`）。
     Project の charter と同じ判定にする。`expectedVersion` の CAS で、ずれていれば 409。
   - `GET /api/teams/:teamId/weekly-report-forms?week=YYYY-MM-DD`: 呼び出し元が member 以上で参加している Team の Project の、
     その週に効いている版だけを返す。版のない Project は落とす。週は省略すると今週、1 週より先は 400。
     週は週報の `weekStart` をそのまま指定する。週の開始曜日を変える前に保存した週報は前の初日のままなので、
     初日でない日付も直さずに読む（ADR 0140）。
   - `GET /api/weekly-report-templates`: 業務データを読める Workspace の member（Enterprise は `workspace.read`）。
     マネージャーが選ぶために読むので、公開範囲は Workspace 全体にする。応答の `canEdit` で編集可否を伝える。
   - `POST /api/weekly-report-templates`、`PUT /api/weekly-report-templates/:templateId`: Workspace 管理者
     （Enterprise は `workspace.manage`）。
   どの書き込みも、呼び出し元の membership と Team / Project が生きていることを同じ transaction の条件に入れる。
8. 回答そのものの公開範囲は #864 が週報の行で守る。回答は、その Project のマネージャーと Team の管理者だけが読める。
   提出済みの週報は項目名と入力形式を写し取って持つので、あとで項目が変わっても提出済みの内容は変わらない。
   項目の変更は `project.weekly_report_form_updated`、テンプレートの公開は `workspace.weekly_report_template_published` の
   audit event に残す。項目名・選択肢・テンプレート名はマネージャーの自由記述なので値を伏せ、変わったことだけを残す。

## 検討した選択肢

- Project ごとに 1 行だけ持ち、版を残さない: 読み書きが 1 回で済むが、「次の週から効く」を表せない。
  今の行と「次の週の行」の 2 行にする案もあるが、週が変わった瞬間に行を入れ替える仕掛け（schedule か読み取り時の書き込み）が要る。
  版の行を足すだけなら読み取りの Query 1 回で決まり、過去の週にどの項目を聞いたかも後から引ける。
- テンプレートの版ごとに行を残す: 「写した版の内容」をあとから再現できるが、Project が自分の写しを持つので要らない。
  テンプレート 50 × 版 1,000 で行が増え、一覧の Query も重くなる。
- 項目の定義を Project の charter や tenant profile に入れる: 新しい record key を増やさずに済むが、
  版と「次の週から」を既存の行の形に押し込むことになり、charter の CAS と混ざる。
- 回答の検証を server だけに置く: Web が同じ規則を書き直すことになり、必須や選択肢のずれが画面でしか出ない。
  `contracts` に置けば Web の入力時の検証と server の検証が同じ関数になる。
- 新しい table や GSI: Project ごとの読み取りは 1 件で、Team でも参加している Project の数だけなので要らない。

## 結果

- マネージャーは Project ごとに設問を決められ、走っている週の設問は変わらない。メンバーは
  `GET /api/teams/:teamId/weekly-report-forms` で、その週に答える設問を Project ごとにまとめて受け取れる。
- Project の最初の版も次の週からなので、項目を決めた週の週報にはまだ設問が出ない。1 つの規則で済ませることを取り、
  最初の版だけ即日効かせる例外は作らない。運用で困るようなら、その時に新しい ADR で変える。
- Workspace が `weekStartDay` を変えると、保存済みの `effectiveFromWeek` は前の週の始まりのままになる。
  「その週に効いている版」は週の文字列の比較で引くので、直前の版がそのまま効き続け、設問が消えることはない。
  待っている版の週が新しい「次の週」より後になったときは、決定 2 のとおり新しく保存する版もその週から効く。
  同じ扱いは ADR 0030 の週報にもあり、提出状況の読み取りが重なる週を拾っている。
- テンプレートの過去の版の内容は残らないので、「写した当時のテンプレート」を画面で見せることはできない。
  Project の版が内容そのものを持つので、見たいのは Project の版である、と考えた。
- 自動で入る項目は列挙だけをここで持ち、値は #864 / #875 が算出する。`next-week-availability` は
  `docs/design/ui-redesign-851.md` の「来週の稼働の見通し」で、本人のカレンダーから出す。どちらも未実装なので、
  選んでも今は何も出ない。
- 更新が必要な文書: [docs/time-tracking.md](../time-tracking.md)（週報の項目設定とテンプレートの endpoint）、
  回答の保存を入れるときは [docs/adr/0030-weekly-report-storage-and-visibility.md](0030-weekly-report-storage-and-visibility.md)
  を置き換える新しい ADR（#864）。
