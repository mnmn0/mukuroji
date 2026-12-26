# Container image の取得先

CI とローカルの `docker compose` で使う image は、Docker Hub から直接取らず、
`ghcr.io/mnmn0/mukuroji/<name>` に digest を保ったまま写したものを取ります。
Docker Hub の匿名 pull は制限が厳しく、GitHub Actions でも 429 で CI が止まったためです
（[ADR 0157](adr/0157-mirror-container-images-to-ghcr.md)）。

## 写している image

| 写した先 | 元の image | 使う場所 |
| --- | --- | --- |
| `ghcr.io/mnmn0/mukuroji/floci:1.5.33-compat@sha256:2303afd62d098444ac037486dd2f4fabcf794153dc11b0355224416d06dbe751` | `floci/floci:1.5.33-compat` | `docker-compose.yml` の `floci`（`local-runtime`・`real-server-smoke` の CI とローカル開発） |
| `ghcr.io/mnmn0/mukuroji/dynamodb-admin:5.3.4@sha256:ac41724cd99706256d405a14a5fb96f51f18c41a630c84fa3357f900cbd16d2e` | `aaronshaf/dynamodb-admin:5.3.4` | `docker-compose.yml` の `dynamodb-admin`（同上） |

`mcr.microsoft.com/playwright` は Docker Hub ではないので写していません。

写した image は manifest をそのまま複製するので、digest は元の image と同じです。
package は public にしてあり、login なしで取れます。

## image を足す・更新する

1. Docker Hub で使いたい tag の digest を確かめる（例: `docker buildx imagetools inspect floci/floci:<tag>` の `Digest`）。
2. GitHub の Actions で **Mirror container images** を開き、**Run workflow** に次を入れて実行する。
   - `source`: `<repository>:<tag>@sha256:<digest>`（tag と digest の両方が要ります）
   - `name`: `ghcr.io/mnmn0/mukuroji/` の下に置く名前（例 `floci`）
3. 新しい名前の package を初めて作ったときは、login なしで取れることを確かめる。private なら package の設定で public にする
   （GitHub の自分の Packages → package → Package settings → Change visibility）。
4. `docker-compose.yml` の `image:` と、この表を新しい tag・digest に変えた PR を出す。

workflow は写した先の digest が `source` の digest と一致しない場合に失敗します。
元の image を Docker Hub から取るのは workflow を実行したときだけなので、
そこで 429 になった場合は時間をおいて実行し直してください。
