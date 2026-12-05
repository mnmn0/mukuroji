# 0140. 週報の提出版に Project の質問への回答を持たせ、その Project のマネージャーと Team の管理者だけに見せる

- 状態: 提案
- 日付: 2026-12-05
- 関連: Issue #864（工数と週報の画面）、ADR 0030（週報の保存と公開範囲。この ADR が一部を置き換える）、ADR 0131（Project ごとの週報の項目）

## 背景

ADR 0131 で、Project のマネージャーは週報で書いてもらう項目（5 つまで、入力形式 7 種類）を Project ごとに版で決められるようになった。
メンバーがその項目に答え、答えを誰が読めるかは ADR 0131 の決定 8 で #864 に預けられている。

ADR 0030 の週報は、Team ごと・メンバーごと・週ごとに 1 つで、提出版の行は書いたあと変えない。読む人は作成者本人と
Team の管理者（Workspace の管理者、Team 全体の manager、または作成者が属する Project の manager）。
Project の質問への回答は、その Project の運営のために書かれる。同じ Team の別 Project しか管理していない manager に
見せる理由はない。

費用は「なるべく安く」が方針なので、新しい table・index は増やさない。システムは未デプロイなので、既存データとの互換は考えない。

## 決定

1. 回答は**提出版の行**に `projectAnswers` として持つ。1 Project 1 件で、`projectId`、答えた項目の版 `formVersion`、
   その版の書いてもらう項目を**聞いたとおりに写したもの**（`fieldId`・項目名・入力形式・選択肢）、回答値を持つ。
   項目を写すので、あとで項目が変わっても提出済みの版の見え方は変わらない（ADR 0131 決定 8）。必須かどうかは写さない。
   提出のあとに意味を持たないため。
2. 提出の request は `projectAnswers: [{ projectId, formVersion, values }]` を送る。server は Project ごとに次を確かめる。
   - 作成者がその Project の member であること、その週（週報の `weekStart`）に効いている版があり、その version が `formVersion` と同じこと。
     どれかが違えば 409 `WeeklyReportFormChanged` にして、client に読み直させる。週報の `weekStart` と版の `effectiveFromWeek` は
     ADR 0131 決定 2 のとおり同じ Workspace の週なので、版の判定に別の換算は要らない。
     週の開始曜日を変える前に保存した週報は前の初日のまま開くので、画面が質問を読む
     `GET /api/teams/:teamId/weekly-report-forms?week=` も週の初日でない日付を直さずに読む（ADR 0131 決定 7 を変える）。
   - 回答値を `contracts` の `parseWeeklyReportAnswerValues` で検証する（必須・入力形式・選択肢。ADR 0131 決定 4）。違えば 400。
   - 何も答えていない Project は保存しない。
   - まだ始まっていない週（Workspace の今の週より後）の回答は 400 で拒む。マネージャーは来週以降の版をまだ保存できるので、
     確かめた版が提出の commit までに変わりうる。提出の transaction に版の条件を足すより、
     版がもう変わらない週（今の週と過去の週。ADR 0131 決定 2）だけ回答を受けるほうが単純で安い。画面は来週の週報を開かない。
   送らなかった Project について、必須の項目が未回答でも提出は拒まない。週報の提出そのもの（タスクと工数）を止めないため。
   画面が必須を入力時に求める。
3. 1 回の提出で答えられる Project は 20 件まで、`projectAnswers` の JSON は 64,000 byte まで（どちらも超えれば 400）。
   byte の上限は request と、項目を写したあとの保存する回答の両方にかける。選択肢の多い項目を写すと request より大きくなるため。
   ADR 0030 の見積もり（1 版約 250 KB）に足しても DynamoDB の 400 KB に収まるようにするため。
4. 書きかけの保存（`PUT …/draft`）には回答を持たせない。書きかけの回答は画面のセッション内の下書きに残す。
   週の行の revision CAS に回答を混ぜると、所感の保存と回答の保存が互いに 409 を起こすため。
5. 読む人ごとに回答を絞る。ADR 0030 の「誰が読めるか」のうち、回答について次を置き換える。
   - 作成者本人: 全 Project の回答。
   - Team 全体の管理者（システム管理者、Enterprise を使っていない Workspace の owner / admin、Team への直接の manager 付与）: 全 Project の回答。
   - Project の manager: 自分が manager の Project の回答だけ。ほかの Project の回答は、その Project があったことも含めて返さない。
   提出版を読めるかどうか（ADR 0030）は変えない。回答の判定は、読むたびに読む人の今の権限で行う。
6. 再送（同じ Idempotency-Key）の判定は ADR 0030 のまま、request 全体の fingerprint で行う。回答が違えば同じ key でも 409。

## 検討した選択肢

- 回答を Project ごとの別の行に置く: Project の manager が Team の週報を経ずに読めるが、提出と同じ transaction に行が増え、
  読み取りも Project 数だけ Get が要る。週報は 1 版 1 行で読む作りなので、行に入れるほうが安い。
- 書きかけの回答も週の行に保存する: 別の端末から続きを書けるが、決定 4 の 409 の連鎖が起きる。必要になったら
  回答だけの revision を持つ別の行で足す。
- 送らなかった Project の必須項目を server で拒む: 必須が守られるが、項目を決めた直後の週に
  タスクと工数の提出まで止まる。必須は画面で求め、server は送られた回答だけを検証する。
- Team の管理者なら Project を問わず回答を読める（ADR 0030 の読む人のまま）: 単純だが、別 Project の manager に
  その Project の運営の回答が見える。ADR 0131 決定 8 の公開範囲に反する。

## 結果

- メンバーは週報の提出と一緒に Project の質問に答え、その Project のマネージャーと Team の管理者が提出版で読む。
- 提出済みの版は聞いたときの項目名と入力形式で表示され、あとで項目が変わっても変わらない。
- 書きかけの回答は端末をまたがない。
- 自動で入る項目（ADR 0131 決定 3）は提出版に写さない。読む側は提出版のタスクと工数の欄から読む。
  `next-week-availability` は #875 の休暇の読み取りが入ってから扱う。
- 更新が必要な文書: [docs/time-tracking.md](../time-tracking.md)（提出の request と読み取りの応答）、
  [docs/guide/member.md](../guide/member.md)（画面の対応と一緒に更新する）。
