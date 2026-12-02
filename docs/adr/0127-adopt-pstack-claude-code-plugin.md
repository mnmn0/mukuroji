# 0127. Claude Code の作業の土台に Cursor 公式の pstack plugin を commit 固定で採用する

- 状態: 提案
- 日付: 2026-11-30
- 関連: [docs/coding-agents.md](../coding-agents.md)

## 背景

mukuroji の開発ハーネスは、`AGENTS.md` と各 workspace の `AGENTS.md`、push 前レビューの
`mukuroji-review` Skill とその同期・検証の仕組み、PR bot レビューの手順でできています。
作業の進め方（調査、設計、検証、PR の作り方）の一般論もリポジトリ内の文章で持っており、
規則が増えるほど agent が読む量が増えています。

pstack は Lauren Tan（poteto）が Cursor で作った、作業の進め方の Skill 集です。`/poteto-mode` が依頼を
playbook（feature、bug fix、babysit、shipping、opening a PR など）に振り分け、`/interrogate` は複数モデルで
diff を壊しにいき、実行で示せた指摘だけを残します。2026-10-16 に Cursor の公式リポジトリ `cursor/plugins`
が Claude Code 用の marketplace（`pstack@cursor-plugins`）を同梱しました。同名のコミュニティ版の port も
複数あります。

cloud のセッションは workspace の信頼を保存しないため、Claude Code は project scope で導入した plugin を
読み込みません（2026-11-30、Claude Code 2.1 で確認）。

## 決定

- Claude Code の作業の進め方の土台に pstack を採用する。入手元は `cursor/plugins` の marketplace だけにする。
- `.claude/settings.json` の `extraKnownMarketplaces` で marketplace を `cursor/plugins` の commit SHA に固定し、
  `enabledPlugins` で `pstack@cursor-plugins` を有効にする。版の更新は SHA を変える PR で行う。
- cloud の setup script（`scripts/codex-setup.sh`）から `scripts/setup-pstack.sh` を呼び、固定した SHA の
  marketplace を登録して pstack を user scope に導入する。導入済みの版が固定した SHA と違えば入れ替える。
  pstack の導入に失敗しても setup 全体は失敗させない。
- この段階では `AGENTS.md`、push 前レビュー、PR bot レビューの手順は変えない。食い違う場合は `AGENTS.md` を優先する。
  push 前レビューと `AGENTS.md` の置き換えは、進行中の PR が merge された後に別の ADR で決める。
  この優先順位は Claude Code が常に読む `CLAUDE.md` にも書く。
- `.claude/settings.json` と `scripts/setup-pstack.sh` は agent に読み込ませる内容を決めるため、trust root に加える。

## 検討した選択肢

- 選択肢 A: `cursor/plugins` を commit 固定で使う（採用）。利点: 作者の公式の配布物で、Claude Code 用の
  読み替え表（`docs/harness/claude-code.md`）も同梱される。固定した SHA 以外の内容が入らない。欠点: 更新は
  手で SHA を上げる必要がある。
- 選択肢 B: コミュニティ版（`michael-denyer/pstack-claude`、`ericlitman/open-pstack`）を使う。利点: Codex
  対応や追加の機能がある。欠点: 非公式で、上流との差分の確認が別に要る。
- 選択肢 C: marketplace を branch（`main`）で参照し、自動更新する。利点: 更新の手間がない。欠点: 上流の
  変更がレビューを経ずに agent の振る舞いを変える。
- 選択肢 D: pstack の Skill をリポジトリへ複製する。利点: 外部への依存がない。欠点: 上流の改善を取り込むたびに
  大きな差分になり、`mukuroji-review` と同じ trust root の管理が増える。

## 結果

- Claude Code のセッションで `/pstack:poteto-mode` などが使える。pstack の Skill はほとんどが利用者の呼び出し
  専用のため、slash command を入力できない場面では plugin の `SKILL.md` を読んで従う。
- Codex と Kiro には pstack が入らない。`AGENTS.md` と `mukuroji-review` は引き続きすべての agent の規則になる。
- Cursor だけの機能（Automations、Bugbot、cloud agent）を使う手順は、Claude Code では飛ばされる。
- `review-skill.yml` の trust root に `.claude/**` と `scripts/setup-pstack.sh` を加える変更は maintainer が手で
  反映する。反映までは、これらを変える PR で maintainer が差分を直接確認する。
- cloud 環境は setup script の結果を cache するため、SHA を変えても cache を作り直すまで古い版が使われる。
- 更新した文書: `docs/coding-agents.md`、`CLAUDE.md`。
