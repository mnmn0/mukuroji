# 0138. フォームの依頼の回答・やりとり・添付を、Team の受付の読み取り権限で読めるようにする

- 状態: 提案
- 日付: 2026-12-03
- 関連: Issue #867、PR #890、ADR 0087（Team の依頼フォーム管理）、ADR 0129（受付キューの期限順）、`docs/triage.md`、`docs/request-intake.md`

## 背景

#867 で旧リクエスト画面（`/requests` の受付キュー）を外し、届いた依頼の判断は各 Team の受付（`/teams/:teamId/triage`）に
まとめた。受付の項目が持つのは 8,000 文字までの preview と件数だけで、フォームの回答の全文、依頼者とのやりとり、
添付の取り出しは、`GET /api/request-submissions/:submissionId` と
`POST /api/request-submissions/:submissionId/attachments/:attachmentId/access` でしか読めない。
この 2 つは `requireRequestAdministration`（Workspace 管理者）で守られているため、受付を担当する Team メンバーは、
判断の前に依頼者の返信や添付を確かめられない。

## 決定

- 受付の項目に紐づくフォームの submission を読む API を、受付（triage）の router に足す。
  - `GET /api/teams/:teamId/triage-entries/:entryId/form-submission`
  - `POST /api/teams/:teamId/triage-entries/:entryId/form-submission/attachments/:attachmentId/access`
- 認可は受付の項目を読むときと同じにする。`requireTriageTeamAccess(teamId, 'read')` を通し、項目を読み、
  Project 単位の権限で見えない項目は 404 にする。さらに、項目の `source.kind` が `form` で、
  `permission.visibility` が `full` のときだけ、項目の `source.submissionId` の submission を返す。
  URL で submission ID は受け取らず、項目が指す submission だけを読む。
- 返すのは submission そのものではなく、受付の詳細に要る分だけの `TriageFormSubmission`（回答と項目名・選択肢、
  やりとり、添付の metadata、フォームの対応づけで決まる Work Item のカスタムフィールドの値、この依頼の振り分け先の
  Work Item の種類）。起票の種類はこの種類を最初に選んだ状態にする。フォームの振り分け
  ルール（ほかの Project や担当者を含む）や Work Item への対応づけの設定は返さない。1 つの Project だけを読める人に、
  ほかの Project の振り分け設定が見えないようにするため。添付の取り出しは、既存の scan 済みだけを許す短命 URL 発行を
  そのまま使う。
- 添付の取り出しは POST で、短命 URL を発行する前に既存の `createAttachmentAccess` が scan 済みの object に
  upload 完了の S3 tag（`mukuroji-upload=completed`）を付け直す。これは object の保持のための印で、submission・
  受付の項目・Work Item など利用者から見えるデータは何も変えない。受付の項目を読める人がその添付を読むための操作なので、
  Enterprise の route 権限表で `teams.write` ではなく `teams.read` に対応づける（受付の route の既定の対応づけより
  前に置く）。
- triage module は request-intake module に依存しない。読み取りと URL 発行は、API 層で request-intake の client を
  依存として渡す（`readFormSubmission`・`createFormAttachmentAccess`）。
- Workspace 管理者向けの `/api/request-submissions/*` は残す。Web からは使わない。

## 検討した選択肢

- A: Workspace 管理者用 API の認可を広げる。submission ID だけで Team を判定する必要があり、受付の項目の権限
  （Project 単位の可視範囲、denied / restricted）と二重管理になる。採らない。
- B: 受付の項目の preview を広げ、回答の全文とやりとりを triage row に複製する。row が大きくなり、返信のたびに
  triage row も書き換える必要がある。採らない。
- C: 受付の項目を経由して読む API を足す（採用）。権限の判定は受付の項目に一本化でき、submission は複製しない。

## 結果

- 受付の詳細で、回答の全文、依頼者とのやりとり、scan 済みの添付が、受付を読める Team メンバーにも見える。
  Enterprise で `teams.read` だけを持つ人も、添付を開ける。
- 項目の可視範囲が `full` でないときは submission を返さないため、preview より広い内容は漏れない。
- `docs/triage.md` に 2 つの route を追記した。
