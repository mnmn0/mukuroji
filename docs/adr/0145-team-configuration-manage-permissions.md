# 0145. Enterprise の Work Item 設定の保存に管理権限を求め、Team 設定の読み取りで編集できるかを返す

- 状態: 提案
- 日付: 2026-12-12
- 関連: Issue #915、PR #923、ADR 0023（メンバー個人への role 割り当て）、ADR 0028（Project 単位の権限確認）

## 背景

設定画面の Team の Work Item 設定パネルとエージェント設定パネルは、Web が自分で計算した
`canMutateTeamConfiguration` で編集できるかを決めていた。この値はサーバーの判定より広く、保存すると 403 になる利用者にも
編集フォームを見せていた（#915）。

また Enterprise の route 権限では、Workspace の Work Item 設定（`PUT /api/work-item-configuration*`）と
Team の Work Item 設定（`PUT /api/teams/:teamId/work-item-configuration*`）の保存を `work-items.write` で通していた。
Work Item を書けるだけの利用者が、Workspace や Team 全体の状態・種類・項目の設定を変えられた。
Enterprise でない Workspace では、同じ保存に Workspace の管理者または Team の管理者を求めている。

## 決定

- Enterprise の route 権限で、`PUT /api/work-item-configuration*` は `workspace.manage`、
  `PUT /api/teams/:teamId/work-item-configuration*` は `teams.manage` を求める。
  Team の Work Item 設定は、Team か Workspace に付いた `teams.manage` だけで保存できる。
- エージェント設定の保存は今のまま、Team の管理者（Enterprise でない Workspace ではその Team のいずれかの Project の manager、
  Enterprise では Team かその Team の Project に付いた `teams.manage`）に限る。Workspace の owner・admin というだけでは保存できない
  （2026-12-11 Shinji の判断）。
- Team の Work Item 設定とエージェント設定の GET は、呼び出した利用者がその設定を保存できるかを `canManage` で返す。
  読み取りの route では principal に読み取り権限しか載らないので、`canManage` は保存の route と同じ条件を別に評価して決める。
  保存の応答は `canManage: true` を返す。
- Web は `canManage` が `true` のときだけ編集フォームを出し、それ以外（値がない場合を含む）は読み取り専用にする。
  Web 側で編集できるかを計算するのはやめる。

## 検討した選択肢

- **Web の判定をサーバーに合わせて直す**: API は変わらないが、Enterprise の grant や Project 経由の権限を Web で再現する必要があり、
  またずれる。
- **保存して 403 になったら読み取り専用に切り替える**: 実装は小さいが、利用者は一度入力してから保存できないと知る。
- **Workspace の owner・admin にもエージェント設定の保存を許す**: ガイドの元の説明には合うが、権限を広げる変更になる。
  Shinji の判断で今のままとし、ガイドをサーバーに合わせた。

## 結果

- 編集フォームが出る利用者と、保存できる利用者が一致する。
- Enterprise で `work-items.write` だけを持つ利用者は、Workspace・Team の Work Item 設定を保存できなくなる
  （まだ deploy していないので移行は要らない）。
- 保存の条件を変えるときは、route 権限と `canManage` の評価（`canAdministerTeamConfiguration`、`canManageTeamAsManager`）を
  両方直す必要がある。
- 管理者ガイド（`docs/guide/admin.md` の「権限のしくみ」）を更新した。
