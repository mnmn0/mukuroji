# 0157. CI とローカルの container image を ghcr.io に写して digest で取る

- 状態: 提案
- 日付: 2026-12-17
- 関連: PR #937・#953 の CI 失敗、PR #965、[docs/container-images.md](../container-images.md)

## 背景

`local-runtime` と `real-server-smoke` の CI は、`docker compose` で Floci と dynamodb-admin を起動する。
どちらも Docker Hub の image で、2026-12-16〜17 に Docker Hub の pull 制限（429）で CI が何度も止まった。
GitHub の hosted runner からの pull は制限の対象外と説明されているが、実際には 429 が出ており当てにできない。
CI の workflow は Floci の image を tag だけで上書きしており、digest で固定できていなかった。

## 決定

- CI とローカルで使う Docker Hub の image は、`ghcr.io/mnmn0/mukuroji/<name>` に写して、そこから取る。
- 写すときは manifest をそのまま複製し（`skopeo copy --all --preserve-digests`）、元と同じ digest にする。
  `docker-compose.yml` は写した先を tag と digest で指定し、CI は compose の指定をそのまま使う
  （workflow での `FLOCI_IMAGE` の上書きはやめ、compose 側の上書きの口もなくす）。
- 写すのは手動で起動する workflow `Mirror container images` で行う。入力は tag と digest を両方付けた元の image で、
  写した先の digest が一致しなければ失敗する。
- package は public にして、CI・ローカル・クラウドの作業環境が login なしで取れるようにする。

## 検討した選択肢

- **Docker Hub に login して取る**: 制限は自分の枠になるが、secret が要り、fork や作業環境では使えない。
- **image を Actions cache に入れる**: cache が消えると元に戻り、初回は結局 Docker Hub に取りに行く。
- **ghcr.io に写す**: GitHub の registry なので runner から近く、Docker Hub を CI で使わなくなる。写す手間が更新のたびに1回かかる。

## 結果

- CI の Floci の image も、compose の指定どおり digest で固定される。
- 写しを作って公開し、PR #965 で compose の取得先を切り替えた時点から、CI とローカルの起動が Docker Hub の制限に
  左右されなくなる。それまでは引き続き Docker Hub から取るため、429 が起こり得る。
- image を更新するときは、workflow を実行してから compose の digest を変える2段階になる。
- 最初の2つの package は、workflow で作った時点で public だった。新しい package が private で作られた場合は、
  owner が手で public にする。
