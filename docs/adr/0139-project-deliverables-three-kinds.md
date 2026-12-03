# 0139. Project の成果物一覧をファイル・Document の固定した版・プルリクエストの 1 つの一覧にする

- 状態: 提案
- 日付: 2026-12-03
- 関連: Issue #872（#851 の一部）、ADR 0093（成果物一覧の「成果物一覧」の節を置き換える）、`docs/design/ui-redesign-851.md`

## 背景

プロジェクトのタブに「成果物」を置く（#872）。ADR 0093 の成果物一覧は Project と Work Item の添付ファイルだけを
返していた。マネージャーが受け取るものは、ほかに Document の固定した版（承認に出す版）と、Agent Run が Work Item に
報告したプルリクエストがある。これらを別々の画面で探すと、何がそろっていて何が承認済みかを 1 か所で見られない。

## 決定

- `GET /api/teams/{teamId}/projects/{projectId}/deliverables` は 3 種類の行を返す。`kind` は `file`・
  `document-version`・`pull-request`。各行に持ち主（Project または Work Item）、並べ替えに使う `updatedAt`、
  持ち主の Work Item が Milestone に結び付いていれば `milestoneId` を付ける。`kind` で 1 種類に絞れる。
- **ファイル**は ADR 0093 と同じ読み方と権限のまま。
- **Document の固定した版**は 1 page 目だけに出す。Project の Document を 50 件まで読み（フォルダーと archive 済みは
  除く）、Document ごとに既存の `VERSION#<documentId>#` を `pinnedAt` があるものに絞って新しい順に Query する。
  1 Document あたり 4 page・20 版までにする。閲覧できるかは Document の ACL だけで決め、読めない Document の行は出さない。
  承認は、その承認の Work Item が同じ Team・Project にあり、archive されておらず、呼び出し元が読めるときだけ見せ、
  それ以外は `none` にする。承認を引くために読む Work Item は 1 page 20 件まで。
- **プルリクエスト**は、ファイルと同じ判定で読める Work Item ごとに Agent Run の報告を 1 回（100 件まで）Query し、
  別の URL を 5 件まで取る。状態は保存済みの検証結果から読み、provider（GitHub など）は呼ばない。検証結果がない URL は
  `unavailable`、許可していない repository は `repository-not-allowed` にする。
- 「承認」は成果物を受け取ったことを表す。プルリクエストの merge は承認ではないので、プルリクエストの行は承認状態を
  持たず、承認の絞り込みでは「すべて」と「未承認」にだけ入る。未解決の注釈での絞り込みはファイルの行だけに効く。
- 新しい table や index は作らない。

## 検討した案

- **Project ごとの index（プルリクエストや固定した版を Project で引く）**: Work Item の Project は後から変わるので、
  index は割り当ての写しになり、移動のたびに古くなる。ADR 0093 が避けた問題と同じなので採らない。固定した版は既存の
  key で正確に引ける。
- **一覧を種類ごとの別 API にする**: 画面が 3 回読んで並べ直すことになり、page の境目がそろわない。

## 結果

- 1 page の読み取りは Work Item 数に比例し、1 page 目は Document 数（50 件まで）と固定した版の数にも比例する。
  上限はすべて contracts の定数（`PROJECT_DELIVERABLE_*_LIMIT`）で持つ。
- Document が 50 件を超える Project では、固定した版の一部が一覧に出ない。必要になったら Project の Document 一覧の
  page を進める形を別に検討する。
- 新しい index、schema version の変更、データ移行は不要。
- ADR 0093 の「成果物一覧」の節はこの ADR に置き換わる。Project file の承認と注釈の決定はそのまま。
