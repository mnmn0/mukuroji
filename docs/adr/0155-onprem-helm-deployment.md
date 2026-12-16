# 0155. onprem は Helm chart で Kubernetes に配布する

- 状態: 提案
- 日付: 2026-12-15
- 関連: Issue #942、#945、#946、ADR 0153（platform の切り替え）、ADR 0154（onprem の DynamoDB 互換層）

## 背景

aws の deploy は CDK で、API と worker は Lambda、非同期処理は DynamoDB Streams・SQS・EventBridge で動く。
onprem ではこれらを使えないので、server を常駐プロセスとして動かす配布の形が要る。
2026-12-15 に、onprem の deploy は Helm chart で行うと決めた。

## 決定

- onprem は Helm chart で Kubernetes に配布する。aws は今の CDK のまま変えない。
- API と worker は同じ container image から、起動時の役割で分けて動かす。chart は `MUKUROJI_PLATFORM=onprem` を渡す。
  今の `server:dev`（API）と `workers:dev`（`server/scripts/local-workers/run.ts`）を onprem の入口の元にする。
- API・worker とも複数の pod で動く前提にする。同じ処理を2つの pod で重ねて動かさないよう、worker は PostgreSQL の lock で順番を取る。
  WebSocket の変更通知は PostgreSQL の LISTEN/NOTIFY で pod の間に配る。
- PostgreSQL、S3 互換の object storage、メール送信、OIDC の IdP は chart の外にあるものを values で指定する。
- 初期管理者を一時的に有効に戻すなどの復旧の操作は、`kubectl exec` で API の pod の中から CLI を実行する。
- chart と image の中身は #945、認証は #946 で決める。

## 検討した選択肢

- **docker compose**: 小さく始められるが、複数 pod・rolling update・secret の扱いを自分で用意することになる。
- **VM に直接入れる package**: 利用者の環境に合わせやすいが、OS ごとの違いを抱える。

## 結果

- aws と onprem で deploy の道具は分かれるが、server のコードと image は1つにまとまる。
- Lambda の event で動いていた処理を、常駐の worker から呼べる形にする必要がある（#945、#948）。
