# 0141. 任意 module を module ごとの NestedStack に置き、秘密値と root の参照は root に残す

- 状態: 提案
- 日付: 2026-12-06
- 関連: ADR 0029、ADR 0040、ADR 0118

## 背景

stack は `Mukuroji` 1 本で、任意 module をすべて有効にすると 480 resource（CloudFormation の上限 500 の 96%）、
template 900KB（上限 1MB の 90%）になり、CDK が template サイズの警告を出していた（2026-12-06、main 08b3c01）。
既定構成は 307 resource で余裕があるが、module を足すたびに全 module 有効の構成が上限に近づく。

同じ点検で、Lambda の source map（実行時に使われていない 389MB）と template のインデントは同じ PR の別 commit で
外した。インデントをやめると template サイズには余裕ができるが、resource 数は変わらない。

まだ一度も deploy していないため、logical ID や resource の置き場所を変えても既存の resource は置き換わらない。

## 決定

- 次の任意 module は、`createOptionalModuleStack` が作る module ごとの `NestedStack` に置く。
  `restoreDrill`（`RestoreDrillModule`）、`connectors`（`ConnectorsModule`）、`githubApp`（`GitHubAppModule`）、
  `requestEmail`（`RequestEmailModule`）。module を無効にすると nested stack ごと作らないので、既定構成の
  template は変わらない。
- root stack の resource への参照は、CDK が nested stack の parameter と output として配線する。
  stack 間の参照が生まれると CDK が参照の強さの未設定を警告するので、`@aws-cdk/core:defaultCrossStackReferences` を
  既定と同じ `strong` に明示する（この値が効くのは region をまたぐ参照だけで、nested stack の配線は変わらない）。
- NoEcho の parameter は nested stack に渡さない。nested stack の parameter は CloudFormation 上で平文として
  扱われるため、`requestEmail` の Webhook 署名鍵と token hash 鍵の secret は root stack に作り、module には
  secret だけを渡す。テストで「NoEcho の root parameter を nested stack に渡さない」ことを固定する。
- `cdk deploy` の output は root stack に残す（restore drill、GitHub App の output）。運用手順は従来どおり
  root stack の output を読む。
- module の Lambda に root の KMS key と secret の使用を許すときは、root の key policy に nested の role を書かず、
  role 側の identity policy だけで許す（`grantKeyActionsToModulePrincipal`、`grantSecretReadToModulePrincipal`）。
  key policy は account root を信頼しているので identity policy だけで効き、root の key が nested stack を待つ
  依存の循環を作らない。secret の復号は従来どおり `kms:ViaService` で Secrets Manager 経由に限る。
- runtime control の読み取り policy は、nested の role には role 側の `ManagedPolicyArns` で付ける。root の policy に
  nested の role を並べると、policy が nested stack を待ち、関数が policy を待つ循環になる。
- `LambdaTracingMode` の condition は template をまたいで参照できないため、tracing の aspect は nested stack ごとに
  同じ式の condition（`LambdaTracingActive`）を作る。
- cdk-nag の承認は、nested stack の中で root の resource を参照する finding ID（`referenceto...` の parameter 名）を
  root の logical ID から組み立てて付ける。承認の対象は従来と同じ statement に限る。
- `tenantLifecycle`（44 resource）と `agentAnalytics`（約 16 resource）は今回は root に残す。どちらも API と
  scheduled-jobs Lambda の環境変数・権限に深く結び付いており、分けると root からの参照が nested の output を
  経由する割合が大きいため。root の resource が上限の 8 割（400）に近づいたら、次の候補として分ける。
- テストは root と nested stack を 1 つの template に展開した形（`flattenStackTemplate`）で各 module の権限・
  alarm・依存を検査し、加えて「module が nested stack にある」「root と各 nested stack が上限の 8 割未満」を検査する。

## 検討した選択肢

- 選択肢 A: module ごとに NestedStack（採用）。module の有無で nested stack の数が変わるだけで、deploy は
  従来どおり `Mukuroji` 1 本。利点: 1 回の deploy で全体が揃い、parameter・output の受け渡しを CDK が配線する。
  欠点: nested stack の parameter は平文なので、秘密値を root に残す工夫が要る。
- 選択肢 B: 独立した stack に分ける（`MukurojiRestoreDrill` など）。利点: stack ごとに deploy できる。
  欠点: export / import の公開面が増え、deploy の順序と GitHub Actions の deploy 手順（ADR 0039）が複雑になる。
- 選択肢 C: 分けずに resource を減らす。IAM policy の統合や alarm の削減で数十は減るが、module を足すたびに
  同じ問題に戻る。

## 結果

- 全 module 有効で root は 480 → 389 resource、template は約 900KB → 517KB（インデントなし、nested stack を
  合わせて 647KB）。nested stack は restore drill 53、GitHub App 20、connectors 16、request email 10 resource。既定構成は 307 resource で変わらない。
- module の追加は nested stack の中で数えられるので、root の上限に近づきにくい。
- 受け入れる欠点: nested stack の template は deploy 時に asset bucket へ置かれる。nested stack の失敗は
  root の deploy 全体の rollback になる（従来と同じ）。
- 見直す条件: root の resource が 400 を超えたら `tenantLifecycle` と `agentAnalytics` を分ける。
- 更新する文書: `cdk/README.md` の Optional modules。
