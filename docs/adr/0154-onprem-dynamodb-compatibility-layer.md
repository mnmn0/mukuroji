# 0154. onprem の DynamoDB は PostgreSQL 上の互換層を DynamoDBClient の requestHandler に差し込んで動かす

- 状態: 提案
- 日付: 2026-12-15
- 関連: Issue #942、#943、#944、#947、ADR 0153（platform の切り替え）

## 背景

server の本番コードの約半分は DynamoDB を直接呼ぶ。TransactWriteItems を使う場所が84ファイル約690か所あり、
業務の書き込みと監査の outbox を1つの transaction で書く。DynamoDB Streams も4つの table で使う。
onprem ではこれを AWS なしで動かす必要がある。

ScyllaDB Alternator などの DynamoDB 互換サーバーは TransactWriteItems に対応しておらず使えない。

## 決定

- onprem の DynamoDB は、PostgreSQL に保存する互換層で動かす。互換層は AWS SDK の requestHandler として同じプロセスの中で動き、
  DynamoDB の JSON request を受けて PostgreSQL に読み書きし、DynamoDB と同じ形の応答とエラーを返す。
  業務コードと DocumentClient は変えない。
- 互換層は onprem のプロセス入口が起動時に `registerOnpremDynamoDbRequestHandler(handler)` で1回だけ登録する。
  `createDynamoDbSdkClient` は `MUKUROJI_PLATFORM=onprem` のとき登録済みの handler を使い、署名用の固定の credentials を入れる。
  handler が登録されていなければ client を作らずに失敗する。
- aws の Lambda handler は互換層を import しない。互換層とその database driver は aws の bundle に入らない。
- 互換層は `server/src/infrastructure/onprem/dynamodb-compat/` に置く。table の持ち方、条件式、transaction、Streams の代わりは
  #944（最小版）と #947（全 table）で決める。

## 検討した選択肢

- **ScyllaDB Alternator など既存の互換サーバー**: 用意は楽だが、TransactWriteItems に対応していない。
- **業務コードを PostgreSQL 向けに書き直す**: 約21万行の書き換えになり、aws 側の動きも変わる。
- **互換層を別プロセスの HTTP サーバーにして endpoint を向ける**: 既存の endpoint 設定で差し込めるが、
  ネットワークを1段増やし、pod の数と運用が増える。requestHandler なら同じプロセスの中で済む。

## 結果

- aws の client は今と同じで、onprem だけが互換層を通る。
- 互換層は DynamoDB の API の意味（条件式、transaction の取り消し理由、ページ分割など）を再現する必要があり、
  その正しさは段階7（#949）で aws と onprem に同じテストを流して確かめる。
