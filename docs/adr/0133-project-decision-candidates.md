# 0133. プロジェクトの決定の候補は、Slack と GitHub の写しから読むたびに選び、見送りは Project ごとの 1 行に残す

- 状態: 提案
- 日付: 2026-12-03
- 関連: Issue #871（#851 の sub-issue）、ADR 0112（GitHub の取り込み）、ADR 0113（Slack の取り込み）、ADR 0114（意思決定ログ）

## 背景

プロジェクトの「記録」タブで、Slack と GitHub の取り込み（#827 #828）から決定の候補を出し、人が確かめて意思決定ログへ記録したい（#830、
`docs/design/ui-redesign-851.md`）。Slack は正本にせず、設計の決定は GitHub の ADR が正本で、ログはそこへのリンクを持つ。
取り込んだ写しはすでに Workspace の partition にあり（Slack は DeveloperPlatformTable、GitHub は Planning table）、
費用は「なるべく安く」が方針なので、候補のための table・index・worker・LLM 呼び出しは増やしたくない。

## 決定

1. `GET /api/teams/:teamId/projects/:projectId/decision-candidates` が、読むたびに候補を選んで返す。候補は保存しない。
   - Slack: その Project に対応づけた channel（20 個まで）の、直近 30 日かつ保持期間内の発言（channel ごとに新しい順 300 件まで）。
     本文に決定を表す語（「決定」「決まり」「決めた」「合意」「確定」「方針」「decided」「agreed」など）を含み、
     「?」「？」で終わらないものを候補にする。題は最初の空でない行。
   - GitHub: その Project に link した repository（20 個まで）の文書の写しのうち、`adr`・`adrs`・`decisions`・`decision-records`
     という名前のディレクトリの下の Markdown（README を除く）で、直近 30 日に変わったもの。変わった時刻は、取り込みで
     blob を読むときにその path を最後に変えた commit の時刻を GitHub の commits API（1 件）で読み、写しの `updatedAt` に
     入れる（ADR 0112 では blob に時刻がないので読んだ時刻を入れていた。それでは link した直後に古い ADR が全部
     「今日変わった」ことになる）。commit が返らないときだけ読んだ時刻のままにする。本文は読まず、題・path・URL・
     更新時刻だけを projection で読む。
   - 意思決定ログの出典 URL と同じ URL の候補は、記録済みとして除く。新しい順に 20 件まで返し、超えたら `truncated`。
2. 閲覧権限は写しの権限をそのまま使う。Project の viewer であることを確かめたうえで、Slack は channel の対応先（ADR 0113）、
   GitHub は link 先（ADR 0112）を読めるかを確かめ、読む間に対応づけ・link が変わったものは返さない。Enterprise は
   `projects.read`（見送りは `projects.write`）。
3. 候補 ID は出所（`slack:<channel>:<ts>`、`github:<repository>:document:<item>`）の SHA-256 を base64url で 32 文字にしたもの。
4. 見送りは `POST .../decision-candidates/:candidateId/dismiss`（Project の member）で、Planning table の
   `PROJECT_DECISION_CANDIDATES#<teamId>#<projectId>` の 1 行に「候補 ID → 見送った時刻」の map で残す。読むときは 30 日より前の
   見送りを効かせず、書くたびにそれを落とし、500 件を超えたら古い順に落とす。revision の条件付き書き込みと、意思決定ログの書き込みと同じ呼び出し元の
   権限・Team と Project の有効性の condition check を 1 つの transaction で書く。権限の確認のあとに Project を外れた・
   アーカイブされた場合は 409 で失敗する。revision だけが競合したら読み直して 3 回まで試す。行の schema version が
   1 でない、Team・Project が読んだ範囲と違う、revision や時刻が書いた形でない場合は読まず、上書きもしない（502）。
   record key は `PROJECT_DECISION#` で始めない（Team の意思決定ログの Query が知らない key を壊れた行として扱うため）。
   見送りは監査ログに残さない（候補を隠すだけで、記録の内容も権限も変えないため）。
5. 記録は、画面が候補の題・本文・時刻・出典 URL を下書きに入れて、既存の記録 API（ADR 0114）で行う。

## 検討した選択肢

- 取り込みの worker が候補を判定して行に保存する: 読み取りは速いが、写しの編集・削除・対応づけの変更に候補を追従させる
  書き込みが増え、Slack と GitHub の worker の両方に手が入る。1 Project の量なら読むたびに選んでも数回の Query で済む。
- LLM で決定かどうかを判定する: 精度は上がるが、呼び出しのたびに費用がかかり、AI の月次上限（ADR 0101）とも絡む。
  まず語の一致で出し、人が見送れるようにした。足りなければ新しい ADR で足す。
- 見送りを候補ごとの行に TTL 付きで置く: Planning table に TTL がなく、行が増え続ける。Project ごとの 1 行に上限付きで持った。
- GitHub の PR・コメントも候補にする: 写しの issue・コメントは ID 順で、新しいものだけを安く読めない。決定の正本である ADR に絞った。

## 結果

- 候補の判定は語の一致なので、決定でない発言も出る。人が「見送り」で消す前提にする。
- 30 日より古い発言・文書は候補に出ない。古い決定は意思決定ログに手で記録する。
- 1 回の読み取りは、Slack の channel 一覧と channel ごとの Query、GitHub の link 一覧と repository ごとの projection Query、
  ログと見送りの行の読み取りで、新しい保存先や常時課金はない。
- 利用者ガイドは `docs/guide/pm.md` を更新する。
