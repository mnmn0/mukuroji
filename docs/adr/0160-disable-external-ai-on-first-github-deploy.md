# 0160. GitHub Actions からの初回 deploy は、指定がなければ外部 AI provider を無効にする

- 状態: 提案
- 日付: 2026-12-23
- 関連: Issue #625, #636、[ADR 0036](0036-ai-external-provider-workspace-keys.md)、[ADR 0039](0039-github-actions-oidc-deploy.md)

## 背景

stack の `AiExternalProviders` は既定が `anthropic,openai`（ADR 0036）。`scripts/github-deploy.ts` は AI の parameter を
渡さず、「渡さない parameter は前回の値が残る」と想定していた。これは既存 stack の更新でだけ正しい。stack を作るときは
template の既定が入るので、初回 deploy で外部 AI が有効になり、AI の alarm 11 個も作られる。
先行 GA（#625）は AI を対象外にしているため、初回から無効にする必要がある。

## 決定

- 初回の deploy では、指定がなければ script が `AiExternalProviders=`（空）を明示して渡す。CDK が stack を新しく作ることになる状態
  （stack がない、`ROLLBACK_IN_PROGRESS`、`ROLLBACK_COMPLETE`、`ROLLBACK_FAILED`、`REVIEW_IN_PROGRESS`、`DELETE_IN_PROGRESS`）を
  すべて初回として扱う。作成中（`CREATE_IN_PROGRESS`）で指定がないときは、どちらになるか決まらないので deploy を止める。
- 既存 stack の更新では、指定がなければ渡さない。stack の今の値が残る。
- 明示的な指定は deploy access stack の `AiExternalProviders` で受け、SSM `/mukuroji/deploy/config/ai-external-providers` に
  置く。初回でも更新でも、指定をそのまま渡す。SSM は空の値を保存できないので、無効は `disabled` と書く。
- stack の `AiExternalProviders` の既定は変えない。

## 検討した選択肢

- stack の既定を空にする: 1 行で済む。ただし ADR 0036 の判断を覆し、手動の `cdk deploy` の結果も変わる。採らない。
- 毎回の deploy で空を渡す: 運用者が有効にした値を次の deploy で消してしまう。採らない。
- 更新時に stack の今の値を読んで渡し直す: CDK が前回の値を使う動作と同じ結果で、処理だけが増える。採らない。

## 結果

- 指定しない初回 deploy で AI は無効になり、AI の alarm も作られない。
- 有効にするときは、deploy access stack を更新してから deploy する。code の変更は要らない。
- 指定を空に戻しても stack の値は変わらない。止めるときは `disabled` を指定する。
- 手動の `cdk deploy` は stack の既定のままなので、手順の例で `AiExternalProviders` を明示する。
- 更新した文書: `cdk/README.md`、`README.md`、`docs/ai-assistance.md`、`docs/operational-readiness.md`、`docs/guide/admin.md`。
