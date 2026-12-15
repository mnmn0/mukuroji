# 0152. Work Item の承認でも、レビュアーの選出時に `files.approve` を確かめ、選べる人の一覧を返す

- 状態: 提案
- 日付: 2026-12-15
- 関連: Issue #903、ADR 0093、ADR 0144

## 背景

Work Item のファイルと、Work Item に出す Document 版の承認依頼は、レビュアーに Work Item の
`work-items.read` と `files.read` だけを求めていた。一方、判断を記録する
`POST /api/teams/{teamId}/issues/{issueId}/approvals/{approvalId}/decisions` は Enterprise では
`files.approve` を要求する。そのため、判断できない人をレビュアーに選べ、pending の承認が版の差し替えと
削除を止めたままになりえた。Project file の承認は ADR 0093 で、選出時と判断時に同じ権限を確かめる形に
そろえてある。

また、Work Item のファイル欄は承認者の候補を `GET /api/workspace/access`（`members.read` が要る）から
読んでいた。`members.read` を持たない Enterprise role では、ファイルを書けて承認を依頼できても、
依頼先を選べなかった。Project のファイルには、選出時と同じ確認を通った member だけを返す
`GET .../projects/{projectId}/approvals/reviewer-candidates` がある。

## 決定

- Work Item の承認（ファイル、Document 版、Automation が作るもの）のレビュアーには、Work Item の Team
  または割り当て Project で `work-items.read`・`files.read`・`files.approve` を求める。Enterprise role で
  判定しない member は今までどおり Work Item の閲覧権限で判定し、Workspace に外部アクセス方針の上限が
  設定されていれば、判断の request 境界と同じくその上限も当てる。
- `GET /api/teams/{teamId}/issues/{issueId}/approvals/reviewer-candidates` を追加する。作成時と同じ確認を
  通った active member の member key・メールアドレス・表示名だけを返し、ページングと cursor は Project 版と
  同じにする。認可は承認依頼の作成と同じ（`files.approve` と Work Item のファイルの書き込み、guest 以外）。
- Web は、ファイル欄の controller が承認を依頼できるときだけ候補を読み、Work Item・タスク・Project の
  どのファイル欄でも候補だけを承認者の選択肢に出す。
- 共有の型は `FileApprovalReviewerCandidate(s)` に改名し、Project と Work Item で共有する。

## 結果

- `members.read` のない Enterprise role でも、Work Item のファイルの承認を依頼するときに承認者を選べる。
  Workspace 全体の member 一覧は返さない。
- `files.approve` のない member は Work Item の承認のレビュアーに選べなくなる（409
  `ApprovalReviewerAccessDenied`）。未デプロイなので保存済みの承認の移行は要らない。
- 候補の一覧は member ごとに membership と権限を読むため、1 page は最大 100 人の active member を確かめる。
