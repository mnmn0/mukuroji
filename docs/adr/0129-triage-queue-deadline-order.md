# 0129. 受付キューの index を約束の期限順に並べ替え、属性名と index 名を queue 用に改める

- 状態: 提案
- 日付: 2026-12-03
- 関連: Issue #867（#851 の sub-issue）、`docs/triage.md`、`docs/design/ui-redesign-851.md`

## 背景

#851 の画面の作り直しで、チームの「受付」はフォーム・メール・Webhook・失敗した Run から来た依頼を、
約束の期限が近い順に並べることにした（`docs/design/ui-redesign-851.md`「チーム: 受付」）。

これまでの Team queue と owner queue の GSI（`triage-team-activity-index` / `triage-owner-activity-index`）は、
sort key `triageActivityKey` に `<lastActivityAt>#<entryId>` を持ち、新しい活動が先に来る順で読んでいた。
この順では、期限が迫った依頼が新しい問い合わせの下に埋もれる。画面側で並べ替えると、1 ページ（最大 100 件）
に読み込んだ分しか並ばず、次のページに期限切れの依頼が残る。

このシステムはまだ一度も本番に出していないので、既存の index や row との互換は考えない。

## 決定

- sort key の属性を `triageQueueKey` に改め、Team queue と owner queue の index を
  `triage-team-queue-index` / `triage-owner-queue-index` に改める。環境変数も
  `TRIAGE_TEAM_QUEUE_INDEX_NAME` / `TRIAGE_OWNER_QUEUE_INDEX_NAME` にする。partition key は変えない。
- `triageQueueKey` は昇順で読むと受付の順になる文字列にする。
  - 判断を待っている依頼（`pending`、`needs-information`、`snoozed`）で SLA があるもの:
    `0#<sla.dueAt>#<entryId>`。期限が近い順。
  - 判断を待っている依頼で SLA がないもの: `1#<receivedAt>#<entryId>`。古い順で、期限ありの後ろ。
  - 判断済みの依頼（`accepted`、`duplicate`、`declined`）: `2#<8640000000000000 − lastActivityAt の epoch ms を 17 桁>#<entryId>`。
    新しい活動が先。8640000000000000 は JavaScript の Date が持てる最大の epoch ms で、Date が表せる
    どの時刻でも 0 以上の固定幅になり、1970 年より前や遠い未来でも時刻順が崩れない。
- キーは entry を保存するたびに、ほかの index 属性と同じ transaction で作り直す。
  状態や SLA が変わると、その時点で並び位置も変わる。
- Queue の Query は `ScanIndexForward: true` で読む。cursor は従来どおり Workspace・Team・filter・index に束縛する。

## 検討した選択肢

- 画面で読み込んだ分だけ並べ替える: index は変わらない。ページの外に期限切れが残り、「期限順」と言えない。
- 期限用の GSI を足し、活動順の index も残す: 両方の順を出せる。いまの画面は活動順を使わず、書き込みと
  index の費用が倍になる。
- 判断待ちと判断済みを別 index に分ける: 状態 filter の読みは速くなる。index と cursor が増え、既定の
  「すべて」を 1 回の Query で読めなくなる。

## 結果

- 受付の一覧は、ページをまたいでも期限が近い依頼から並ぶ。判断済みは最後に新しい順で並ぶ。
- 活動順の一覧は出せなくなる。必要になったら別の index を足す。
- 既存の table を作り直す必要がある（未デプロイなので移行はしない）。
- 更新した文書: `docs/triage.md`「Indexes」。
