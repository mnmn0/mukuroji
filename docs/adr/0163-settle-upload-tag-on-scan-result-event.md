# 0163. 添付の検査結果を event で受け、判定が付いた時点で upload 完了の tag を確定する

- 状態: 提案
- 日付: 2026-12-28
- 関連: Issue #636、[ADR 0082](0082-notification-email-digest-and-feedback.md)、[ADR 0162](0162-onprem-helm-chart-and-images.md)、[docs/file-proofing.md](../file-proofing.md)

## 背景

添付の object は tag `mukuroji-upload=pending` で upload され、API が clean な検査結果を確かめたときに `completed` へ書き換える。
file bucket の lifecycle rule `ExpireAbandonedUploads` は、`pending` のままの今の版を 1 日で期限切れにする。完了しなかった upload や、
削除後に古い PUT URL で作られた object を片付けるための rule である。

書き換えは 2 か所でしか起きなかった。upload 完了の API が呼ばれた時点で検査が終わっているときと、判定が付いた後に API がその添付を
読んだとき（一覧、添付の取得）である。GuardDuty の検査は upload の数秒から数分後に終わるので、ほとんどの添付は upload 完了の時点では
検査中になる。その後 1 日のあいだ誰も Work Item や Project の添付を開かなければ、添付済みの版が期限切れになる。期限切れの版は
delete marker の下の古い版になり、`FileRetentionDays`（既定 30 日）後に消える。その間も API は版の ID を指定して読めるので、
消えるまで誰も気付かない。後から読んで tag を `completed` にしても、古い版になった後では消える。

依頼フォームの添付は、送信の時点で検査が終わっていることを求め、送信の直後に tag を書き換える。誰かが読むのを待たないので、
この ADR の対象にしない。

## 決定

- GuardDuty Malware Protection for S3 が default event bus に出す検査結果の event
  （`GuardDuty Malware Protection Object Scan Result`）のうち、file bucket の `NO_THREATS_FOUND` だけを EventBridge の rule で
  SQS queue `FileScanResultQueue` に入れる。
- 毎分の scheduled job `file-scan-results` が queue を読む。event の object key から File ID を取り出し、`FileIdIndex` で File の row を
  見つけ（同じ File の注釈や承認の row も同じ index に入るので、最後の page まで読む）、強整合で読み直す。upload 完了の API が固定した版（`objectVersionId`）と event の版が同じときだけ、tag を `completed` に
  書き換える。File の row は書き換えない。scan の状態は、これまでどおり次に読んだ API が row に反映する。
- 完了していない upload の版、古い PUT URL が作った版、依頼フォームの添付の key は、固定した版に当たらないので何もしない。
  `pending` のまま期限切れになる。clean 以外の判定は rule が queue に入れない。
- upload 完了の API は、版を row に固定した後で、検査結果をもう一度読む。固定の前に届いた event は「固定した版がない」として
  捨てられるので、その場合は API がここで tag を書き換える。
- job は File の row を読む前に、object の判定の tag が clean であることを読んで確かめる。event が判定の tag より先に届いて tag が
  まだ付いていないときは、何も決めずに event を queue に残し、次の受信でやり直す。tag を先に読むのは、「tag が見えた後で row を読み、
  版が固定されていなかった」なら、upload 完了の API が固定の後に読む tag は必ず clean になり、API が書き換えるからである。
- `FileIdIndex` は結果整合なので、作ったばかりの File の row がまだ見えないことがある。File の row が 1 つも見つからない event は
  捨てずに queue に残し、次の受信でやり直す。File の row があって版が固定されていない event だけを捨てる。
- 読めない event、判定の tag がまだ付いていない event、File の row が見つからない event、tag の書き換えに失敗した event は queue に残す。5 回受信した後に DLQ `FileScanResultDlq` へ移り、
  `FileScanResultDlqAlarm` を出す。
- 処理を終えた event（tag を書き換えたものと、tag を書き換えずに捨てるもの）を queue から削除できなかったときも、event は
  queue に残る。job はその run の残りの event を処理してから失敗で終わる。残った event はもう一度受信され、もう一度判定される。
  tag を書き換えた版には同じ tag をもう一度書くだけである。捨てた event のうち、clean の判定で File の版がまだ固定されて
  いなかったものは、その間に upload が完了して版が固定されていれば tag を書き換える。それ以外（clean でない判定、別の bucket、
  File の本体でない key、版が固定されないままの event）は、もう一度捨てる。
- `ExpireAbandonedUploads` の期限を 1 日から 7 日に延ばす。job が止まったときや event が DLQ に入ったときに、添付が期限切れになる前に
  直して流し直す時間を取るためである。
- job は runtime control の `automation-schedule` の scope で動かす。IAM の statement は Triage schedule job の managed policy に足す。
  scheduled-jobs Lambda の role は managed policy が上限の 10 個で、inline policy も上限に近いためである。
- onprem には GuardDuty がないので queue を設定しない。job は queue の URL がなければ何もしない。onprem でこの rule を設定しない
  という ADR 0162 の決定は変えない。

## 検討した選択肢

- upload 完了の API で、検査結果を待たずに `completed` にする: tag の書き換えは tag 全体の置き換えで、GuardDuty が判定の tag を足す
  書き込みと競合する。GuardDuty が古い tag を読んだ後に API が書くと、`completed` が `pending` に戻る。危険な判定の object が
  期限切れにならなくなる点も変わる。採らない。
- rule の target を専用の Lambda にする: Lambda、role、log group、失敗時の queue が増える。SES の bounce と complaint は
  rule、SQS、scheduled job で受けており（ADR 0082）、同じ形にすれば増えるのは rule、queue 2 つ、alarm だけで済む。採らない。
- S3 の `Object Tags Added` event を使う: job 自身の tag の書き換えでも event が出る。GuardDuty の event は判定が付いたときだけ出る。採らない。
- 検査中の row を定期的に探す: `scanning` の版を引く index がなく、table 全体を読むことになる。採らない。
- 期限を延ばすだけにする: 誰も開かない添付が消えるまでの日数が変わるだけで、消えることは変わらない。採らない。
- job が File の row の scan の状態も書き換える: 利用者の操作と同じ row への書き込みが増える。画面に出る状態は読んだ API が
  その場で反映するので、tag だけで足りる。採らない。

## 結果

- 誰も開かない添付も、検査結果が出てから通常 1〜2 分で `completed` になり、期限切れにならない。
- 完了しなかった upload の object が消えるまでは 1 日から 7 日に延びる。
- scheduled-jobs Lambda の job が 1 つ、EventBridge rule が 1 つ、SQS queue が 2 つ、alarm が 1 つ増える。
- upload 完了の API が版を固定した後、tag の書き換えの前に失敗した場合は、event がすでに捨てられていることがある。この版は
  これまでどおり、次にその添付を読んだ API が直す。誰も読まなければ期限切れになる。
- `automation-schedule` を 7 日より長く止めると、その間に検査が終わって誰も開かなかった添付が期限切れになる。
- event の形（`s3ObjectDetails.bucketName`、`objectKey`、`versionId`、`scanResultDetails.scanResultStatus`）は GuardDuty の文書に
  よる。実際の event で rule と job が動くことは実 AWS でしか確かめられないので、deploy 後の確認項目にする（#636）。
- 更新した文書: `docs/file-proofing.md`、`cdk/README.md`、`docs/operational-readiness.md`、`docs/post-deploy-verification.md`、
  `docs/onprem-helm.md`。
