# 0144. Document version の承認依頼で、各レビュアーが Document を読めるかを server で確かめる

- 状態: 提案
- 日付: 2026-12-11
- 関連: PR #797（ADR 0091）、ADR 0028、ADR 0023

## 背景

ADR 0091 では、Document version の承認依頼を作るときにレビュアーが Work Item を閲覧できるかだけを
確かめ、Document を読めるかは確かめなかった。依頼者以外の member について Document の ACL
（member grant、private、祖先の継承、Project role、Enterprise の Document scope）を server で評価する
仕組みがなかったためである。そのため、版を開けない人をレビュアーにでき、その人は中身を見ないまま
承認を判断できた。

その後、他の member が Work Item を閲覧できるかの判定（`canMemberViewWorkItemScope`）と同じ材料
（Enterprise Identity の snapshot、Cognito group、Project Directory、旧形式の Project 権限）で、
他の member の Document 権限も組み立てられるようになった。

## 決定

- 承認依頼の作成時（`POST /api/documents/:documentId/versions/:versionId/approvals`）に、各レビュアーの
  Documents access context を組み立て、documents module の `get` でその Document を読めるかを確かめる。
  1 人でも読めなければ `409 ApprovalReviewerDocumentAccessDenied` で断り、承認も通知も作らない。
  読めない reviewer は `details.reviewerMemberKeys` に全員返し、依頼画面は名前で示す。
- Access context は、その member が自分で request したときと同じ考え方で作る
  （`server/src/api/shared/member-document-access.ts`）。
  - Workspace の外部アクセス方針（SCIM の削除、guest・未検証 domain の上限）で読めない member は拒否する。
  - Enterprise がその member を決める場合（directory 管理、個人・directory group への role 割り当て、
    有効な group mapping）は、Workspace と各 Project で `documents.manage` / `documents.write` /
    `documents.read` を評価した role を上限にする。Project scope は Team で修飾し、OrgUnit scope は
    展開する。
  - Enterprise の割り当てがなくても、外部アクセス方針が設定された Workspace の外部 member（guest・
    未検証 domain）は、request 時と同じく Workspace role の権限を外部上限で絞って Enterprise で評価する。
  - それ以外は旧形式の Project 権限の role を使う。
  - 読めなかった場合だけ Cognito で system administrator かを確かめ、そうなら読めるとみなす。ただし
    SCIM で削除された member や外部アクセス方針で入れない member は、request 時と同じく
    system administrator でも読めないとみなす。
- 同じ `Idempotency-Key` の再送は、保存済みの承認を返したあとにだけこの確認を省く。保存後に
  レビュアーの権限が外れても、応答を失った依頼者は保存済みの結果を受け取れる。
- Enterprise の scope 評価は、Work Item の閲覧判定と同じ関数（`resolveMemberEnterpriseGrants`）を使う。

## 検討した選択肢

- 判断（approve / reject）の時に判断者が Document を読めるかを確かめる: 依頼後に権限が外れた場合も
  防げるが、Work Item の承認判断の経路に Document の読み取りを足すことになり、file version や
  Work Item 本体の承認と振る舞いが分かれる。今回は依頼時の確認にとどめる。
- 通知配信の `resolveDocumentDeliveryAccess` を使う: 既にある関数だが、Project scope の Team 修飾と
  OrgUnit scope の展開をせず、Work Item の閲覧判定と食い違う。
- 承認の保存 transaction でレビュアーの認可 row も condition check する: 依頼者の権限と同じく競合を
  防げるが、レビュアーの数だけ認可 row が要り、transaction の項目数の上限に近づく。

## 結果

- レビュアーは Work Item と Document の両方を読める member に限られ、ADR 0091 の「Reviewer が
  Document を閲覧できるかは承認作成時に検証しない」を置き換える。
- 依頼の確認と保存の間にレビュアーの権限が変わった場合や、依頼後に Document の権限が外れた場合は
  防がない。外れたレビュアーは版を開けないが、判断はできる。
- 依頼 1 件につき、レビュアーごとに Document を 1 回読む（上限はレビュアー数の上限と同じ）。
- 更新した文書: `docs/documents.md`、`docs/guide/member.md`。
