# 0149. Work Item ごとの AI 費用の上限を Team の Agent settings に持ち、Run の開始・再開・引き継ぎで断る

- 状態: 提案
- 日付: 2026-12-15
- 関連: Issue #935、ADR 0061（coding agent のトークン・費用を OTel で集計）、ADR 0111（coding agent の費用の見せ方）、ADR 0119（AI コストは USD のまま）、ADR 0137（Project ごとの許可ランタイム）、ADR 0029（Software factory の deploy 単位）

## 背景

coding agent の費用は ADR 0061 で Run ごとに読めるようになり、Project 予算の閾値通知（ADR 0105・0119）もある。
しかし Work Item 1件に費用がかかりすぎても、新しい Run を断る仕組みがない。止められるのは Team 全体の
`acceptNewRuns` だけで、1件のために Team 全体の agent を止めることになる。

費用は保存時ではなく読み取り時に Run へ割り当てている。usage は member と agent instance の 10 秒 bucket に保存し、
Run の時間帯と instance hash で照合する（ADR 0061）。保存時には Work Item が分からないので、Work Item ごとの
合計を書き込み時に数える counter は置けない。費用は「なるべく安く」が方針なので、新しい table・index は増やさない。

## 決定

1. Team の Agent settings に `workItemCostLimitMicroUsd`（micro USD、1 セント = 10,000 の倍数の正の整数、省略は上限なし）を足す。通貨は USD
   のまま換算しない（ADR 0119）。Team の設定なので保存できる人は今の Agent settings と同じ Team manager。
   Web の Agent settings panel では USD（小数 2 桁まで）で入れる。金額なので、Web の
   `GET /api/teams/:teamId/agent-settings` は設定を保存できる人（`canManage`）にだけこの値を返し、panel も
   読み取り専用のときは欄を出さない。Agent settings の保存は全体の置き換えだが、この field だけは省略すると
   保存済みの値を残し、`null` で消す。この field を知らない Web（開いたままの古い画面など）が他の設定を
   保存したときに、上限が黙って消えて新しい Run を断らなくなるのを防ぐため。panel は欄を空にすると `null` を送る。
2. Work Item の費用は、その ID の Run を新しい順に最大 1,000 件読み、そのうち「その Work Item 自身の Run」に
   割り当てた usage（ADR 0061 と同じ割り当て）の推定費用を足した値とする。どの Work Item の Run かは、Run 行が
   自分で持つ作成世代で決め、いまの Work Item の世代と一致する Run だけを数える。
   作成世代は `createdAt` と Work Item key の組（Run 行では `workItemCreatedAt` と `workItemKey`）とする。
   `createdAt` だけでは足りない。削除と作成が同じ millisecond に入ると両方の世代が同じ時刻になり、判定は
   前任と後継を区別できないからである。key だけでも足りない。key は作成のたびに割り当てて使い回さないが
   （`allocateWorkItemKey` の Team ごとの counter は番号を戻さず、prefix を変えても過去の番号は空かない）、
   key ができる前に作られた Work Item は持たないので、その Work Item には世代を決める値が何も残らない。
   組にすれば、key のない Work Item では `createdAt` だけで比べる今までの挙動になり、key のある Work Item では
   同じ millisecond の作り直しも区別できる。
   Run を作る経路（開始・再開・引き継ぎ）はいずれも Work Item を強整合で読んでから Run を作るので、その
   `createdAt` と key をそのまま Run 行に書く。Work Item の ID は使い回せるからである。
   読んでから commit するまでには判定の 12 秒が入るので、その commit の Work Item の条件には読んだ `revision`
   だけでなく読んだ世代も入れる。作り直された Work Item は `revision` 1 から始まるため、`revision` だけでは
   読んだ Work Item と区別できず、`revision` が 1 のまま削除・作成された ID では、前任の世代を書いた Run が後継に
   付いてしまう（その Run の費用は後継のどの判定でも数えられない）。条件が落ちたときは revision がずれたときと
   同じ `409`（`WorkItemRevisionConflict`、引き継ぎは「Work Item が変わった」）で答え、agent は読み直してやり直す。
   開始は Work Item の更新そのものが条件を持つので、その条件に世代（`createdAt` と key、key がなければ
   `attribute_not_exists`）を足し、再開と引き継ぎは Work Item を
   変えないので、commit に入れている revision の ConditionCheck に足す。
   Public API の削除は canonical row をそのまま消し（tombstone も ID の予約もない）、作成はどの経路でも
   caller の冪等キーか Triage Entry から ID を決める（Web の `web-`、Public API の `api-`、import の `import-`、
   Triage の `triage-`）ので、削除のあとに同じ冪等キーで作り直すと同じ ID の別の Work Item ができる。消えた
   Work Item の Run は一緒には消えないので、その Run 一覧に残る。
   世代を Run の開始時刻と Work Item の作成時刻の前後では決めない。作成と開始は別の Lambda が時刻を付けるので、
   時計がずれれば後継自身の Run が作成時刻より前に見えることも、前任の Run が後継の作成時刻より後に見えることも
   ある。前者では後継の Run を数え落とし、後者では前任の費用を後継に数えてしまう（後者は上限を超えていない
   Work Item の Run を断ることになるので安全側でもない）。Run 行が世代を持てば、どちらの時計がどれだけずれていても
   取り違えない。同じ理由で、Run の一覧も作成時刻より前に始まった Run で止めない（止めると、時計の遅れた同じ世代の
   Run とそれより古い同じ世代の Run をまとめて落とす）。一覧を区切るのは読む Run の数（1,000 件）だけで、ID を
   使い回した Work Item ではその 1,000 件を消えた Work Item の Run と分け合う。前任の Run が多ければ、後継の費用は
   1,000 件より先を読まない分の下限になる。これは Run が 1,000 件を超える Work Item の費用が下限になるのと同じ扱いで、
   それ以上に読む（世代が一致する Run を 1,000 件そろえるまで読む）と、消えた Work Item の Run の数だけ query が
   伸びて期限に収まらなくなる。
   Run 一覧の `usageTotal` は 1 Run の usage を
   2,000 bucket（他 instance の行を含めて 10,000 行）で止めて `hasMore` で下限と示すが、ここではその bucket 数で
   止めない。止めると長い Run の新しい usage が数えられず、費用が上限に届いても下回ったままになるため。
   Run の数は query の数を抑えるだけで、読む page の数は抑えない。usage は member の partition に
   `bucketStart#instanceIdHash#model` の順で並ぶので、1 Run の範囲を読むと、同じ member の他の instance と
   model の行もすべて読んでから instance で絞る。
   範囲は「その Run が Work Item を持っていたあいだ」とし、開始の bucket から、agent 自身が終えた Run では
   終了の時刻の bucket まで、agent が終えていない Run では終了と lease 切れの早いほうの時刻の bucket まで
   （exclusive）とする。`active`・停滞のままの Run と、lease が切れてから人が release した・他の instance が
   引き継いだ Run は lease 切れまで、lease が切れる前に人が release した Run は release の時刻までになる。usage は member・instance・時刻でしか
   絞れないので、終わりのない範囲は同じ member・instance の後の Run の usage もすべて含む。その Run が別の
   Work Item のものなら、instance が放置した元の Work Item にその費用が付き、印が付けば manager が上限を上げるまで
   新しい Run を断り続ける。lease は heartbeat と fence された変更のたびに延びるので、まだ動いている Run は usage を
   すべて数え、黙った Run は「Work Item がその instance のものでなくなった時点」までしか数えない。黙った Run の
   その先の usage は、heartbeat・report・agent 自身の終了が範囲の終わりを動かした時点で数える。黙ったまま
   release・引き継ぎで閉じられた Run の分は数えないままになり、その Work Item の費用は下限になる（Run 1,000 件を
   超えた分と同じ扱い）。
   ただし範囲の終わりは、ADR 0061 では終了の時刻の bucket の手前（exclusive）なので、開始と終了が同じ 10 秒の
   bucket に入る短い Run は範囲が空になり、保存済みの費用を1行も数えない。短い Run を何度も始めれば費用はいくらでも
   積み上がるので、上限の判定では範囲の終わり（exclusive）を「終わりの bucket」と「開始の bucket の次」の大きい方にし、
   開始の bucket を必ず含める。多く数えるのは終わりの bucket 1つ分（同じ instance の次の Run と共有する分）だけで、
   上限には安全側に倒れる。Run 一覧と分析の割り当ては ADR 0061 のままにするので、Run ごとに見える費用は変わらない。
   1 か月の範囲は instance と model が1つでも約 150 page、複数なら数百 page になり、API Lambda の 20 秒の
   timeout を超えうる。そこで読み取りを次のとおり抑え、読みきれない分は次の判定へ持ち越す。
   - 判定に要るのは「上限以上か」だけなので、足した費用が上限に届いたら、残りの page も Run も読まない。
   - 各 Run の最初の page（Run ごとに1 query）より後の page は、1 回の判定の全 Run を合わせて 20 page までとする。
     1 page は 1 MB（約 1,700 行、1 instance・1 model なら約 4.7 時間分）なので、20 page は 1 instance・1 model なら
     約 4 日分、4 つなら約 1 日分にあたる。1 page 50〜100 ms（推定）として、すべてを順に読んでも 1〜2 秒で済む。
   - どこまで読んだかを Work Item 1件1行の `work-item-cost-read#<workItemId>` 行（`entityType = work-item-cost-read`）
     に Team partition（`<directoryId>#team#<teamId>`）で残し、次の判定はそこから読み進める。行は Run ごとに、
     次に読み始める bucket の開始、その bucket の途中から読み始めるときは直前まで読んだ行の sort key、そこまでに
     数えた Run の費用を持つ。usage の sort key は bucket 開始で始まる（`bucketStart#instanceIdHash#model`）ので、
     後ろにまだ行がある page を読み終えると、その page の最後の行（`LastEvaluatedKey`。どの instance の行でもよい）
     までの行と、その bucket より前の bucket の行はすべて読んだことになる。他の instance の行だけの page でも
     位置は進む。
     残せるのは、判定の時刻の 15 分前までに終わった bucket までの位置で、読みながらそれを満たすいちばん新しい位置を
     残す。それより新しい行は判定のたびに読み直す。
     新しい行には同じ bucket への足し込み（ADR 0061）や遅れた export がまだ届き、同じ member の他の instance は
     時計が進んでいれば最大 5 分先の行を書く（受信側が 5 分先まで受け付ける）。最後の page は1行のこともあり、
     DynamoDB は後ろに行がなくても `LastEvaluatedKey` を返すことがあるので、page の数ではなく時刻で幅を取る。
     15 分は、受信側が許す 5 分の時計のずれを遅れる側にも見込み、export の間隔（既定 5 秒、推奨の設定で 60 秒）と
     exporter の再送に 10 分を足した値。読み直す行（15 分と 5 分先）は instance と model の組1つで約 120 行なので、
     1 page（約 1,700 行）に組 14 まで、20 page の予算なら組 280 を超えても収まり、読み直しで予算を使い切って
     判定が出なくなることはない。新しい行しかない Run と、1 page に収まり範囲が境目より前に収まらない（終わっていないか
     終わって間もない）Run は位置を残さないので、そうした Run だけの Work Item では行を書かない。位置より前の bucket に、
     すでに保存された足し込みが読み取りに抜けていると取り戻せないので、usage の Query は強整合（`ConsistentRead`）で読む。
   - page の最後の行の bucket が 15 分前の境目「より前」に始まっていれば、位置にその行の sort key を持たせ、次の
     判定は `ExclusiveStartKey` でその key の次から読む（読んだ行は読み直さない）。bucket の途中に位置を置けるのは、
     その bucket への後からの保存が遅れた usage の通し番号を上げ、番号の違う位置は捨てられるからで、key より前の行が
     知らないうちに増えることはない（通し番号は下の項目）。境目の bucket そのものには key を持たせず、位置をその bucket の
     開始に置いて次の判定が読み直す。判定が page を読む最大 1 分前に受信時刻を取った export は、その bucket に
     保存しても番号を上げないので（番号を上げるのは受信時刻に 1 分を足した時刻の 15 分前までに終わった bucket）、
     読んだ行が後から増えても気づけないためである。これで、1 page（約 1,700 行）より多くの行を持つ bucket も
     1 回の判定が 1 page ずつ進み、再試行を重ねれば判定が出る。
   - Run の範囲（終わりは exclusive）がまるごと 15 分前の境目より前に収まっていて、その範囲を最後まで
     読み切ったら、位置をその範囲の終わり（`until`）に sort key なしで置き、費用をその Run の全額にする。範囲の
     どの bucket も境目より前なので、後からその範囲に入る usage はすべて遅れたものとして member の通し番号を上げ、
     番号の違う位置は捨てられる。範囲の終わりと一致し sort key を持たない位置だけを「読み切った」位置とし、次の
     判定はその Run の page を1つも読まずに位置の費用だけを足す。これで、usage が1 page に収まる Run ばかりの
     Work Item でも判定のたびに同じ最初の page を読み直すことがなくなり、Run が 1,000 件あっても再試行を重ねれば
     読み終わる。動いている Run の範囲は lease 切れ（判定より後）で終わるので読み切った位置を残さず、黙っていた Run は
     lease 切れまでの範囲を読み切った位置を残して、heartbeat や終了で範囲が伸びたらその位置から続きを読む。
     範囲の終わりが変われば、その位置はもう読み切った位置ではない。終わりが後ろへ動いた Run は位置の
     bucket から続きを読み（位置はその bucket より前の費用しか持たないので二重に数えない）、終わりが前へ動いて
     位置が範囲の外に出た Run は最初から読み直す。sort key を持つ位置は、範囲の終わりと同じ bucket でも読み切った
     位置とはみなさない（範囲の外の行まで数えていることになるため）。
   - 位置1件の sort key は bucket 開始（20 文字）、instance hash（64 文字）、model 名（128 文字まで。多バイト文字
     なら約 384 byte）からなり、最大で約 470 byte になる。1,000 件すべてがその長さだと行は約 611 KB になり
     DynamoDB の 1 item 400 KB を超えるので、位置に持たせる sort key は 160 byte
     （`WORK_ITEM_AGENT_COST_CHECKPOINT_MAX_RECORD_KEY_BYTES`）までとする。これを超える key の行で page が切れた
     bucket では、key を持たせずに位置をその bucket の開始に置く（Bedrock の inference profile の ARN のような
     長い model 名の行はこの開始に戻る）。
   - 1つの bucket の行が多すぎて位置が進まない場合は残る。判定の 15 分前の境目より後の bucket（位置を残せない）と
     境目の bucket（開始にしか位置を置けない）に、1回の判定が1 Run に読める約 35,000 行（最初の page と続きの
     20 page）より多くの行があると、時間がたってその bucket が境目より前になるまで、判定は数えている途中（503）の
     ままになる。sort key が 160 byte を超える行で
     page が切れる bucket も、1回で読み切れない限り同じになる。行は instance と model の組ごとに足し込む
     （ADR 0061）ので、起きるのは同じ member の usage が、使った時刻で同じ 10 秒の bucket に数万の組を持つときだけ
     である。受信側は 7 日前の event まで受け付け、1 export の 2,000 record の上限は export の回数を縛らないので、
     資格情報を持つ member（元担当者を含む）はこれをわざと起こせる。ふつうの agent は1つの bucket に組を数個しか
     書かない。わざと起こせるのは、結果に書いた client が送る費用の値と同じ信頼の範囲（その member が書けるのは
     自分の partition だけ）なので受け入れる。
   - 受信側は 7 日前の event まで受け付けるので、15 分より遅れて保存された usage は、位置がすでに先へ進んだ bucket に
     入ることがある。そこで member ごとに遅れた usage の通し番号（late usage sequence）を持つ。usage の受信は、
     受信時刻に 1 分を足した時刻の 15 分前までに終わった bucket（位置が先へ進んでいるかもしれない bucket）に保存する
     transaction で、同じ transaction の中で member の usage partition の `#late-usage-sequence` 行
     （`entityType = agent-usage-late-sequence`）の `lateUsageSequence` に 1 を足す。受信時刻は export を読む前に
     取り、transaction は SDK の再試行を含めてその後に commit されるので、受信時刻より後の時刻の判定が、commit 前の
     page を読んで受信時刻の 15 分前より後まで位置を進めることがある。1 分はその request の時間（API の Lambda の
     timeout は 20 秒）を覆う余裕で、request が終わるまでの判定が位置を進めうる bucket はすべて遅れたものとして
     番号を上げる。export receipt と同じ transaction なので、再送された export（receipt が既にある）は番号を
     上げない。1 transaction は receipt と番号を含めて 100 item までなので、usage の bucket は1 transaction に 98 件までにする（98 件の bucket、receipt、番号の
     更新で 100 item）。これは ADR 0061 の「99 bucket ごとに 1 transaction」を置き換える。receipt は
     `<export ID>#<区切りの番号>` で、区切りの番号は bucket の位置を区切りの件数で割って決まるので、件数を変えると
     同じ export の再送でも区切りがずれる。まだどこにも deploy していないので保存済みの receipt はなく、
     変更をまたぐ再送は起きない。`#` は数字より前に並ぶので、この行は bucket 開始で始まるどの usage の範囲の Query にも入らない。usage partition は Team partition ではないので
     ADR 0061 の整合性検査も読まない。行は TTL を持たない。期限で消えると番号が 0 から数え直しになり、保存済みの
     位置と同じ値に戻りうるからである。行は `workspaceId` を持つので、Workspace の削除で消える。
     判定は page を読む前に、読む Run の member ごとに番号を強整合で読み（Get 1件ずつ、並列 10 まで。行がなければ 0）、
     位置にはそのとき読んだ番号を持たせる。保存済みの位置の番号が今の番号と違えば、その位置より前に遅れた usage が
     入ったかもしれないので位置を捨て、Run を最初から読む。判定が読んでいる間に遅れた usage が入っても、位置は
     読む前の番号を持つので、次の判定で捨てる。同じ bucket の位置でも番号が変われば行を書き直す（書かなければ
     判定のたびに捨てて読み直す）。番号のない位置（整数でないものも）は整合性の誤りとせず、捨てて最初から読む。
     遅れた usage を出し続ける member（時計が 15 分より遅れた agent など）の Run は毎回最初から読むことになり、
     20 page を超える Run があれば数え終わるまで 503 が続く。上限を超えて Run が始まるより安全な側に倒す。
     番号は page を読む前にまとめて読み、member ごとに読み終えた分から先に page を読み進めることはしない。
     Work Item の Run の member は担当者の数しかなく（多くは 1 人）、1 member あたり Get 1 回を並列 10 で読むので、
     ここで期限を使い切った判定は page を 1 つも読めておらず、保存できる位置も持たない。その場合は Run の一覧だけで
     期限を使い切った判定と同じく「数えている途中」で終わり、次の判定が同じところから読み直す。
   - 位置1件は Run ID（40 文字）、bucket 開始（20 文字）、費用と遅れた usage の通し番号の数値、bucket の途中の
     位置ではその行の sort key（160 byte まで）で、DynamoDB の数え方で最大約 300 byte になる。読み切った位置は
     sort key を持たないのでこれより小さい。新しい 1,000 件すべての
     位置を1行に持っても約 301 KB で、DynamoDB の 1 item 400 KB に収まるので、どの Run の位置も落とさない。
     行を複数に分ける案は、読み取りと条件付き更新が Run の数だけ増えるので採らない。
   - 位置は読む量を減らすためだけのものなので、行の保存が失敗しても判定の結果はそのまま使い、warning だけを残す。
     保存済みの行は変わらないので、次の判定はその位置から読み直す。
   - 位置を進めた判定だけが、読んだときの `revision` を条件にした更新で行を書き換える。並んだ判定の片方は書けずに
     終わるが、各 Run の費用はその位置までの合計なので、残るのは古い位置だけで、同じ行を二重には数えない。
     位置の bucket が Run の範囲の外（開始の bucket より前か、計算した範囲の終わり（exclusive）以後）になった
     Run はその位置を使わず最初から読み直し、新しい 1,000 件から外れた Run の位置は次に書くときに落とす。位置は費用の合計で上限と比べていないので、上限を変えても使える。
   - 開始・再開・引き継ぎの判定は、page の予算に加えて費用を数える読み取り全体を 10 秒（`WORK_ITEM_AGENT_COST_START_CHECK_TIMEOUT_MS`）で
     区切る。予算は各 Run の最初の page と Run の一覧を含まないので、Run が 1,000 件あるとその最初の page だけで
     並列 10・1 page 50〜100 ms として 5〜10 秒、Run の一覧にさらに約 1 秒かかり、API の Lambda の 20 秒の timeout に
     届きうる。timeout では応答も位置も残らないので、10 秒で区切って新しい page も Run の一覧の次の page も読まず、
     読んだ分の位置を残して下の 503 で答える。書き込みの待ちは下の項目の合計予算で読み取りと合わせて区切るので、
     判定1回は最初の読み取りから 12 秒（読み取りの期限 10 秒 + 書き込み1件分の待ち 2 秒）で終わる。
     これは判定だけの上限で、request 全体の上限ではない。認可、Work Item・Run・Agent settings の読み取り、commit は
     判定の外にある（認可と Work Item・Agent settings の読み取りは判定の前、Run の読み取りと commit は判定の後）。
     これらが遅い request は 12 秒の判定を足すと MCP が 1 request を打ち切る 15 秒を越えうる（その場合 agent は
     503 も 409 も受け取れない）。12 秒に収めるのは、判定そのものがその原因にならないようにするためで、判定が
     予算を使い切っても MCP の 15 秒に判定の前後の処理と応答の分が約 3 秒残る。1 回で読み切れない Work Item でも、読み切った Run の位置が残るので、再試行のたびに
     読む Run が減り、数回で判定が出る。report のあとの判定は費用を数える読み取りを 5 秒で区切る（下の項目）。
   - 期限は判定の最初の読み取りより前に始め、費用を数えるために送るすべての読み取りに渡す。最新 Run の行、上限と印の行、Run の一覧（索引の
     Query と各 page の Run の強整合の BatchGetItem）、位置の行、member の通し番号、usage の page のどれもが対象で、
     AWS SDK の `abortSignal` で送信中の request も打ち切る。期限を読み取りの途中からしか効かせないと、遅い読み取り1つで
     応答が期限を越え、MCP の 15 秒や Lambda の 20 秒に届いて 503 自体が届かなくなる。打ち切られた読み取りは期限の
     reason をそのまま投げ、判定は失敗ではなく「数えている途中」として扱う（SDK の中断 error を 500 にしない）。
     打ち切りは一時障害の判定より先に見るので、SDK の中断 error や接続断を throttling などの retryable な障害と
     取り違えない。
   - 期限は `AbortSignal.timeout` ではなく、reason を付けずに `abort()` する `AbortController` で作る。
     `AbortSignal.timeout` の reason は `TimeoutError` で、SDK の中断 error はそれを `cause` に持ち、SDK の再試行判定は
     `cause` をたどって一時障害とみなす。そのため打ち切った読み取りごとに 3 attempt まで再試行され（request は
     送られないが backoff の分だけ応答が遅れる）、document client が Lambda の container 全体で共有する再試行の
     quota 500 を 20 ずつ消費する。並列 10 の判定1回で 200、3 回で 0 になり、container のどの request も再試行されなく
     なる。reason のない `abort()` の `AbortError` は一時障害とみなされないので、1 attempt で諦め、quota も減らない
     （never-answering な local server に本物の `DynamoDBDocumentClient` で当てて計測）。期限の reason はそのまま
     打ち切りの目印として使うので、判定が「数えている途中」を見分ける方法は変わらない。
   - 位置の保存と印の書き込みには期限（`abortSignal`）を渡さない。送信中に打ち切ると書けたかどうかが分からなく
     なるからである。代わりに、判定が1件の書き込みを待つ時間を 2 秒
     （`WORK_ITEM_AGENT_COST_CHECK_WRITE_TIMEOUT_MS`）で区切る。期限は読み取りしか区切らないので、これがないと
     答えない書き込み1件で 503 が Lambda の 20 秒の timeout まで返らず、何も答えないことになる。1 回の判定が送る
     書き込みは、位置の保存（足し直しがあると2回）と印の1件で最大3件なので、1件ごとの待ちだけでは期限に 6 秒を
     足すことになる。そこで判定1回（読み取りと書き込みの全体）に合計予算を置き、予算を始めた時点（読み取りの
     期限を張るのと同じ時点）から「読み取りの期限 + 書き込み1件分の待ち」までとする。各書き込みを待つのは
     2 秒とこの予算の残りの短い方で、予算を使い切った書き込みは待たずに次へ進む。Work Item 行の ConditionCheck を
     入れる書き込み（通知を伴う印と、世代の違う行への書き込み）も、その ConditionCheck を同じ transaction に入れた
     1 件なので（決定 4）、待ちの数は増えない。予算は開始・再開・引き継ぎで
     12 秒（10 + 2）、report のあとの判定で 7 秒（5 + 2）になり、書き込みが何件あっても判定が期限に
     足すのは 1 件分だけになる。開始・再開・引き継ぎは期限を自分のすべての読み取りに渡すので、この 12 秒で判定そのものが
     終わる。report のあとの判定で 7 秒が区切るのは書き込みの待ちだけで、判定全体ではない。再送の判定が最初に読む
     Agent settings には期限を渡していないので（`getSettings` は `abortSignal` を取らない）、その読み取りが遅い
     判定は 7 秒を過ぎてから、すでに打ち切られた期限の下で何も読まずに「数えている途中」で終わる。report の
     応答そのものは下の 5 秒で別に区切られるので、この遅れが応答を待たせることはない。
     待つのをやめた書き込みはそのまま送られたままにする。どれも条件付きで、
     読んだ分しか持たないので、後から届いても同じ行に収束する。2 秒は、throttle された書き込みを SDK が再試行する
     分を見込んだ幅で、これより短いと書けたはずの書き込みを待たずに捨てることになる。
     - 上限に届いて新しく印を付けるときは、通知の宛先の読み取り（決定 6）と、印と通知の transaction も期限の外に
       なる。この2つは別々に待たず、1つの待ちの中にまとめて入れる。宛先の読み取りは印の書き込みのためだけに
       あるので、別の待ちを置くと「書き込みは何件あっても期限に足すのは 1 件分」という合計予算の見積もりが崩れる。
       まとめることで、宛先の読み取りがどれだけ遅くても印は書き込み1件分の待ちで済む。期限の近くで上限に届いた
       409 は、数えたあとの書き込み（位置の保存と、宛先の読み取りを含む印）の待ちのぶんだけ遅れて返ることが
       あるが、その遅れは合計予算により書き込み1件分の待ち（2 秒）に収まる。宛先の読み取りが失敗したときは、
       通知を残したまま印だけを同じ待ちの中で書く（決定 6）ので、終わっていない Run の ConditionCheck を含む
       transaction はそのまま送られ、開いた範囲に立つ費用もこれまでどおりその transaction で確定する。
     - 位置の保存を待ちきれなくても、判定は読んだ費用のまま変えない（上限未満なら通し、届いていれば `409`、
       数えている途中なら 503）。保存は読む量を減らすだけなので、書けていなければ次の判定が同じところから読み直す。
     - 印（と通知の transaction）を待ちきれなかった判定は、書き込みの前に費用が上限に届いたと確定していれば
       （すべての Run が終わっていたか、終わった Run の費用だけで上限に届いていたとき）、Run を上の `409` で断る。
       印が付いたと確かめられたときだけ「新しく付いた」として扱うので、
       待ちきれなかった判定は新しい印として数えず、そこから通知も送らない（決定 6 の通知は新しい印からしか送らない）。
       印と通知は1つの transaction なので、待つのをやめた後に届いても通知は1回だけで、二重には届かない。印が本当に
       書けていなければ、次の開始・再開・引き継ぎか report の判定が付け直して通知する。
     - 終わった Run の費用だけでは上限に届かず、終わっていない Run の分まで数えて届いた費用は、その Run が今も
       `active` である ConditionCheck（下の項目）を通った
       transaction でしか確定しない。そのため、transaction を待ちきれなかった判定も、transaction が失敗した判定
       （throttle など）も、条件で弾かれたのかどうかが分からないので、条件で弾かれたときと
       同じく数えている途中として扱う（印を付けず、通知も送らず、開始・再開・引き継ぎは 503、report はそのまま返す）。
       費用が範囲の縮んだ Run の分まで含んでいるかもしれないまま `409` で断ると、Run の終わりがわかった後も誤った
       拒否が自動では直らないためである。書き込みの失敗が続くかぎり、本当に上限を超えた Work Item でも
       開始・再開・引き継ぎは 503 を返し続けうるが、これは retryable な error で、次の判定が同じ印を書き直すので、
       書き込みが通った時点で `409` に収束する。書き込みが通らない状況では印そのものも付かないので、`409` を
       返したところで次の判定は同じ数え直しをする。
     - 印が既に効いている Work Item の Project の書き直しも同じ待ち時間で区切る。印そのものが判定を決めるので、
       待ちきれなければそのまま `409` で断り、次の判定が書き直す。この書き直しは「印の上限が読んだときのまま」
       だけでなく「`projectId` も読んだときのまま（行が持っていなければ `attribute_not_exists`）」を条件にする。
       待つのをやめた書き込みはそのまま送られたままなので、条件がないと、移動前の Project を持つ書き込みが遅れて
       届き、後の判定が書いた移動後の Project を上書きしうるためである。条件で弾かれた書き込みは何も書かず、
       判定は印のとおり `409` で断る（error にはしない）。
     - 効いている印が通知を残している（`announcementPending`、決定 6）ときのやり直しも、宛先の読み取りを含めて
       同じ待ち時間 1 件で区切る。印の書き込みと同じく、宛先の読み取りは通知の transaction のためだけにあるので、
       別の待ちを置かない。これも判定を決めないので、待ちきれなければそのまま `409` で断り、次の判定がやり直す。
       印が既に効いている判定は Run を読み直さないので位置を保存せず、送る書き込みは Project の書き直しと
       このやり直しの最大 2 件である。
     - 期限で打ち切られた判定も、送信中の読み取りを待たずにそこで終わり、読んだ分の位置をこの待ちの中で保存して
       から 503 を返す（宛先の読み取りと transaction はない）。
     - manager の表示・保存（決定 7）には期限も合計予算もないが、書き込みを待つ時間は同じように 1 件 2 秒で
       区切る。同じ API の Lambda の 20 秒の timeout にかかるからで、保存のあとの印を待ちきれなかったときは、
       その応答が Work Item をまだ「上限に届いた」と見せず、次の表示で見せるだけである。
   - Run の一覧自体は期限に十分収まる。Run が 1,000 件あっても、索引の page は 100 件ずつ 10 回、各 page の Run の
     強整合の読み直しは 100 件の key を 1 回の `BatchGetItem`（`ConsistentRead`）で読むので page ごとに 1 回、最初の
     page の最新 Run の読み取り 2 回を足して合計 22 request になり、1 request 50〜100 ms の同じ見積もりで 1〜2 秒に
     収まる。Run を1件ずつ並列 10 で読み直すと、索引の page に加えて 100 回の往復になり 5〜11 秒かかるので、上限に
     近い Work Item は一覧だけで 10 秒を使い切って判定が出ないままになる。そのため読み直しは `BatchGetItem` で行う
     （API の Lambda は AgentRuns table に `dynamodb:BatchGetItem` を既に許可している）。一覧だけで 10 秒を
     超えるのは DynamoDB の遅延が見積もりの数倍になったときで、その状況では usage の読み取りも同じように遅い。
     一覧できた Run だけ読んで位置を残す案は採らない。費用は全 Run の合計なので、全部を一覧できない判定は上限未満と
     決められず、次の判定も最新の Run から一覧し直すため、位置を残しても判定は出ないまま 503 が続く。
   - 予算を使い切っても上限に届かなければ、上限未満とは決めない。開始・再開・引き継ぎは `503 temporarily_unavailable`
     （retryable。message は「費用を数えている途中」で、金額を含まない）で失敗する。再試行のたびに 20 page ずつ
     読み進むので、たいていは数回で判定が出る。ただし位置は 15 分前までに終わった bucket にしか残せないので、
     直近 15 分の行だけで予算を超える（同じ member が instance と model の組を 280 を超えて並べる）と、時間が
     たつまで位置が進まず 503 が続く。MCP はその場合、数回やり直しても失敗すればユーザーに伝えるよう案内する。
     report のあとの判定は位置を残すだけで、印を付けず、report も失敗させない。
   - 終わっていない Run は lease までの範囲で読むが、その Run が読んだ直後に lease より前で終わると、範囲は
     終了の bucket まで縮む。縮んだ分には、同じ member と instance が他の Work Item で始めた次の Run の usage が
     入りうるので、その分まで数えた判定で印を付けると、Run の終わりがわかった後も開始・再開・引き継ぎを断り続けうる。
     そこで、費用が上限に届いても、終わっていない Run があれば、印を付ける前（印のない開始・再開・引き継ぎを
     断る前）に Run を一覧し直す。その Run の範囲が縮んでいれば（終わりが前へ動いたか、一覧から消えたか、開始が
     変わったか）、新しい範囲で1回だけ足し直す。足し直しの後にまた縮んだら、その読み取りは信用せず、数えている途中
     として扱う（印を付けず、開始・再開・引き継ぎは上の 503、report はそのまま返す）。範囲が伸びただけのとき
     （heartbeat が lease を延ばした、agent が lease より後に終えた）は足し直さない。短い範囲で数えた費用が
     すでに上限に届いているので、伸ばしても結果は変わらないからである。足し直しは同じ判定の page の予算と期限の中で
     読む。上限未満の結果は範囲を長く読んだ分だけ多めなので、確かめない。古い読み取りで残した位置は、その bucket より
     前の費用だけを持ち、範囲の外に出た位置は使わずに最初から読み直すので、範囲の外の費用は持ち越さない。
   - 一覧し直してから印を書くまでのあいだにも Run は lease より前で閉じられるので、確かめた範囲のまま印を書く。
     印は「数えた時点で終わっていなかった Run が今も `active` である」ConditionCheck を Run 1件ずつ同じ
     `TransactWriteItems` に入れて書き、順番は印の更新・（通知を送るときか世代をまたぐときだけ）Work Item 行の
     ConditionCheck・通知と監査の書き込み（決定 6）・Run の ConditionCheck とする（取り消しの理由を index で
     見分けるため）。終わった Run 行はもう変わらず、lease は
     heartbeat で後ろにしか動かないので、`active` なら範囲は数えたときより前では終わっていない。条件で弾かれたら
     印も通知も残らず、数えている途中として扱う（開始・再開・引き継ぎは上の 503、report はそのまま返す）。
     transaction が失敗したか待ちきれなかった判定も、条件で弾かれたのかどうかが分からないので同じ扱いにする
     （上の書き込みの項目）。次の判定が今の範囲で数え直し、それでも上限に届いていれば印を付けて通知を送る。
     印を書いてしまうと、同じ世代では再集計より
     優先されるので、Run の終わりがわかった後も誤った拒否が自動では直らない。Work Item は claim を1つしか持たないので
     終わっていない Run は最新の1件だけで（引き継ぎの最中に読んだ一覧でもう1件）、印・Work Item 行の
     ConditionCheck・通知の 3 件と合わせて transaction の 100 件に収まる。
     収まらない数を数えた判定は印を付けず、数えている途中として扱う
     （`WORK_ITEM_AGENT_COST_MARK_MAX_ACTIVE_RUN_CHECKS` は 97）。
     ただし、終わった Run の費用だけで上限に届いた判定は、終わっていない Run を数えていてもその Run を一覧し直さず、
     ConditionCheck も付けない（`counting` にもならず、印は Run の ConditionCheck を足さない決定 4 の形のまま
     である）。終わった Run の行はもう
     変わらず、その範囲は行が持つ終了時刻で終わるので、終わっていない Run が lease より前で閉じても、その費用が
     上限を下回ることはないためである。Run が閉じて縮むのはその Run 自身の範囲だけで、確かめるべき範囲は残らない。
     Run の ConditionCheck がないので、書いている最中にその Run が閉じても書き込みは取り消されず、印も通知も
     そのまま残る（決定 6）。
   - report のあとの判定は report の commit 後に走るので、応答を待たせる時間を 5 秒で区切る。期限を過ぎると
     次の page も Run の一覧の次の page も新しく読みにいかず、費用を数える送信中の読み取りも開始・再開・引き継ぎと
     同じ仕組みで打ち切って、上限未満のままの費用からは印を付けずに report の応答を返す（読み終えた分の位置は残す）。
     期限で打ち切られた読み取りは失敗として warning に残さない（期限そのものの warning が残る）。期限より前に
     数えた費用が上限に届いていれば、印とその通知（決定 6）、位置が応答のあとに書かれることがある。
     同じキーで report を再送すると、保存済みの応答を返す前に、Run がまだ `active` で、かつ caller が今その Run に
     新しい report を送れるなら（`authorizeReport` が新しい report と同じく Work Item の今の担当者であることを
     確かめる）、同じ判定をやり直す。最初の判定が失敗・期限切れで印を付けられなかったときも、再送で印が付き、
     通知もそのとき 1 回だけ送る（印と通知は1つの transaction なので、何度再送しても通知が二重に届くことはない）。
     「保存済みの応答を受け取れる」ことと「Work Item の受付状態を変えられる」ことは分ける。担当を外れた元担当者は、
     自分が送った report の応答は再送で受け取れるが、それで印を付けることも通知を送ることもできない（新しい report
     は断られるので、印を付ける経路だけが残るのは筋が通らない）。再送は Run を読んでから Work Item を読むので、
     そのあいだに Work Item が同じ ID で作り直されると、読んだ Work Item は Run が記録した世代と別の世代になる。
     その Run は消えた Work Item のもので、後継はその Run を持たないので、世代が食い違う再送も判定をやり直さない
     （書き込みに付ける世代の条件は、読んだ Work Item の世代でそのまま書けてしまうこの食い違いを止めないので、
     後継の担当者と manager に後継の Run が届かせていない上限の通知が行かないのは、この判定の打ち切りによる）。
     判定を飛ばした再送は保存済みの応答をそのまま返す。
     判定をやり直す再送は、上限のない Team でも Agent settings を読む。`getSettings` は Team の設定行と Workspace
     既定の行を並列に強整合で読むので、強整合の読み取りは2件である。上限の有無はそれでしか分からず、
     最初の report は自分が読んだ settings を判定に渡すので、増えるのは再送だけである。この読み取りは期限を
     張ってから始めるが、読み取り自体には期限を渡していない（`getSettings` は `abortSignal` を取らない）ので、
     遅ければ期限と書き込みの合計予算の両方を過ぎてから終わる。応答が待つのは 5 秒までで（期限が切れた時点で
     応答は出る）、そのあとの判定は打ち切られた期限の下で何も読まずに終わるだけなので、上限のない Team の
     再送に強整合の読み取りが2件増えることは受け入れる。
     report のあとの判定とその再送は 5 秒、開始・再開・引き継ぎは 10 秒（上の項目）の期限で区切る。manager の
     表示・保存は期限なしで、同じ予算と位置の読み取りを使う。
   1,000 件を超える古い Run は数えず、下限として扱う。Run の一覧には読み進める位置がなく、503 にすると毎回同じところで
   止まって判定が出ないので、下限が上限に届かなければ Run は始まる。
   読み取りが一時障害で失敗したときは判定を通さず、開始・再開・引き継ぎを retryable な error で失敗させる
   （印と位置の行、usage、最新 Run の行、Work Item の Run 一覧のいずれでも `503 temporarily_unavailable`）。
   上限は「超えたら次の Run を断る」ための目安で、動いている Run を途中で止めない。
3. 開始（`start`）・再開（`resume`）・引き継ぎ（`takeOver`）で、Project の runtime 判定（ADR 0137）と同じ
   Public API の application 層に判定を1か所ずつ置く。費用の合計が上限以上なら `AgentRunError`（category `conflict`、
   reason `cost_limit_exceeded`、`409`）で断る。Web には開始 route がなく MCP はこの Public API を呼ぶので、3経路とも
   ここを通る。上限が決まっていない Work Item では Run も usage も読まない。
4. Work Item 1件1行の `work-item-cost-limit#<workItemId>` 行（`entityType = work-item-cost-limit`）を Team partition
   （`<directoryId>#team#<teamId>`）に置く。この行は次を持つ。
   - `limitMicroUsd`: manager がその Work Item だけに決めた上限。あれば Team の上限より優先する。
   - `reachedLimitMicroUsd`・`reachedAt`: 費用が上限に届いたと最後に分かったときの上限と時刻（超過の印）。
   - `projectId`: 印を付けたときの Work Item の Project。Project のない Work Item では持たない。印が効いている
     Work Item を判定したとき（開始・再開・引き継ぎ・report）に Project が変わっていれば、その Project に書き直す
     （読んだ `projectId` を条件にする。決定 2 の書き込みの待ち時間の項目）。
   - `announcementPending`: その印の通知がまだ残っていること（決定 6）。宛先を読めずに印だけを付けた判定が
     `true` を書き、効いている印を読んだ次の判定が通知と同じ transaction で消す。印があるときだけ持ち、通知を
     送り終えた印・送る通知がない印・何も残していない印は持たない。印を書く判定はこの field を必ず書くか消すので、
     残っている通知はいつもその行の今の印のものである。
   - `workItemCreatedAt`・`workItemKey`: 印を付けた Work Item の作成世代（決定 2）。印があるときだけ持ち、
     `workItemKey` は key のない Work Item では持たない。ID は使い回せる
     （決定 2）ので、印はこの世代の Work Item にだけ効く。削除された Work Item に付いた印は、同じ ID を取った
     Work Item を断らない（そちらには自分の Run がなく、古い Run も決定 2 で数えない）。
   - `revision`: manager の上限変更の CAS。
   超過の印は、断ったときと、動いている Run の report のあとに費用が上限に届いていたときに付ける。
   印は「いまの実効上限 ≤ 印の上限」かつ「印の世代 = いまの Work Item の世代」のあいだだけ
   効くので、manager が実効上限を上げる（Work Item の上限があればそれ、なければ Team の上限）と行を消さなくても
   外れ、Work Item を作り直しても外れる。印の条件付き更新は、判定が読んだ行の世代に対する CAS とする。判定は読んだ世代（印がなければ「なし」）を
   書き込みに渡し、条件は次のいずれかになる。
   - 読んだ世代が「なし」か自分の世代と同じ: 「印がない」か「同じ世代で印の上限がこれより低い」
     （`attribute_not_exists(#reached) OR (#workItemCreatedAt = :ownCreatedAt AND #workItemKey = :ownKey AND #reached < :limit)`、
     key のない世代では `#workItemKey = :ownKey` が `attribute_not_exists(#workItemKey)` になる）。「なし」と「自分の
     世代」を同じ条件にするのは、同じ世代の判定が2つとも印を読まないことがあるからである。低い上限（Team の上限が
     5,000,000）の判定が先に印を書き、高い上限（8,000,000）の判定が「印がない」だけを条件にすると弾かれ、行には
     実効上限より低い印が残る。その印は効かない（「いまの実効上限 ≤ 印の上限」を満たさない）ので、開始・再開・
     引き継ぎは費用を数え直して断るのに、`agent-context` の一覧にはその Work Item が出ない、という食い違いになる。
     どちらの条件でも、世代の違う印と、同じ世代の等しいか高い印は上書きしない。
   - 読んだ世代が自分の世代と違う: 「行の世代が読んだ世代のまま」（作り直されたので置き換える）か、
     「同じ世代で印の上限がこれより低い」。後者も許すのは、同じ前任の印を読んだ後継の判定が2つあるとき、
     低い上限の判定が先に印を置き換えると、高い上限の判定が「行の世代が読んだ世代のまま」を満たさなくなるからである。
     弾かれると、行には実効上限より低い印が残って効かず、上の食い違い（開始は断るのに `agent-context` の一覧に
     出ない）が起きる。
   どちらの条件の印も、Work Item 行（`TeamIssues` table）がいまも判定の世代であることを確かめる
   ConditionCheck と同じ `TransactWriteItems` で送る。送る条件は「世代をまたぐ置き換え」または
   「決定 6 の通知を伴う印」である。印が残した通知のやり直し（決定 6）も通知を伴う書き込みなので、同じ
   ConditionCheck を同じ transaction に入れる（item は「印の行の更新・Work Item の ConditionCheck・通知」で、
   Run の ConditionCheck は付かない。印はもう付いているので、数え直しも確かめ直しもしないためである）。
   世代をまたぐ置き換えに要るのは、判定が走っているあいだに Work Item が削除されて同じ ID で作り直されると、判定が
   読んだ印は後継の印になり、行の条件だけでは「後継の印を前任の印で置き換える」ことまで許してしまうからである。
   通知を伴う印すべてに要るのは、印を読まなかった判定（と自分の世代の印を読んだ判定）の条件が、作り直された
   あとの後継の行でもそのまま成り立つからである。後継の行にはまだ印がないので、前任の判定の印が載る。印自体は
   世代を持つので後継を断らない（上の「印が効く条件」）が、同じ transaction の通知は後継の担当者と manager に
   届いてしまい、その Run が達していない上限を知らせることになる。
   ConditionCheck が落ちたとき（Work Item が消えていたときを含む）は、`CancellationReasons` の index で
   行自身の条件落ち（他の判定が先に書いた）と区別し、「世代を確かめられなかった」として何も書かない。
   印が本当に要るなら次の判定が付け直す。印の transaction には決定 6 の通知の event も入るので、item は
   「印の更新・Work Item の ConditionCheck・通知」の順に並べ、index 0 を行自身の条件落ち（`rejected`）、
   index 1 を ConditionCheck（「世代を確かめられなかった」）として読み分け、それより後ろの item が落ちたときは
   error をそのまま上げる。どの世代の印でも ConditionCheck は index 1 なので、読み分けは変わらない。
   どれで落ちても transaction は何も書かないので、世代を確かめられなかった印から
   通知が届くことはない。
   通知のない印（audit table を設定しない deploy、知らせる相手がいないとき、宛先を読めずに通知を残した印）は、自分の世代へ書くかぎり Work Item 行の
   ConditionCheck は要らない（Run の ConditionCheck も付かなければ条件付き更新 1 件で送る）。通知を残した印の
   やり直しは、そのとき改めて Work Item 行の世代を確かめるので、後継の担当者と manager には届かない。
   その印が後継の行に載っても世代が違うので効かず、`costLimitedWorkItemIds`（決定 5）にも出ず、後継の判定が
   世代をまたぐ置き換えとして上書きする。通知が届かない以上、残るのは効かない印だけだからである。
   判定は Work Item の table 名も key も知らないので、ConditionCheck は `work-items` module が公開する
   builder（`createWorkItemGenerationConditionCheck`）で api 層が組んで store へ渡す。
   `createWorkItemRevisionConditionCheck` を commit へ渡すのと同じ経路である。
   作成時刻の前後は条件にしないので、作り直しをまたいで時計が戻って後継の世代が前任の世代より小さく見えても、
   後継は印を置き換えられる。古い世代の遅れた書き込みが読んだのは、印がないか、自分の世代か、さらに前の世代の印なので、
   後継の印が置かれたあとはどの条件にも合わず何も書かない。Project の書き直しも、もともと読んだ世代と
   読んだ Project を条件にする CAS なので、世代の違う行には届かず、transaction も要らない。
   位置の行（決定 2）も同じ世代（`workItemCreatedAt` と `workItemKey`）を持つ。位置は Run ID ごとなので、古い Run を一覧しない時点で
   古い位置は参照されないが、行がどの Work Item のものかを行自身に持たせ、判定は一致する世代の位置だけを読む。
   世代の違う行でも読んだ `revision` は使うので、この判定の保存がその行を置き換え、古い世代の遅れた保存は
   revision の条件で落ちる。保存は `revision` だけの CAS で世代を見ないため、世代の違う位置を置き換えるときは、
   印と同じく Work Item 行の ConditionCheck を同じ `TransactWriteItems` に入れて送る。
   位置の保存と Project の記録で transaction になるのは世代をまたぐ書き込みだけで、ふつうの判定が通る
   「自分の世代へ書く」道は条件付き更新 1 件のままである（通知を伴う印は、自分の世代へ書くときも
   「印の更新・Work Item の ConditionCheck・通知」の 3 件の transaction で、数えた時点で終わっていなかった Run が
   あればその ConditionCheck（決定 2）がさらに後ろに付く。ただし終わった Run の費用だけで上限に届いた判定には
   付かない。通知も世代またぎも Run の ConditionCheck もない印（終わった Run の費用だけで上限に届いた印を含む）だけが
   条件付き更新 1 件）。世代をまたぐ位置の保存と
   自分の世代へ書く印が item 1 件ぶん増える分だけ書き込み容量は増えるが、印は Work Item 1 つにつき実効上限が
   上がるまで 1 回で、位置の 1 件は削除と作成をまたいだ
   判定だけに起きる。通知は宛先をまとめて 1 件の event に入れるので、宛先が何人でも item は 1 件で、
   終わっていない Run の ConditionCheck を足しても `TransactWriteItems` の 100 item の上限には届かない
   （`WORK_ITEM_AGENT_COST_MARK_MAX_ACTIVE_RUN_CHECKS` が 3 件の固定分を残して 97 に区切る）。
   in-memory の store は他 table の ConditionCheck を評価できないので、その store は commit の ConditionCheck と
   同じくこの item をそのまま受け取り、transaction の形と `CancellationReasons` の読み分けは DynamoDB adapter の
   test で確かめる。
5. `GET /api/v1/agent-context` に `costLimitedWorkItemIds`（Team のうち超過の印が効いている Work Item の ID）を足し、
   MCP の `get_next_task` はこれに入る候補を `skipped`（reason `cost_limit_exceeded`）にする。金額は返さない。
   Run の report のあと MCP はこの一覧を読み、自分の Work Item が入っていて Run がまだ `active` なら「区切りのよい
   ところで handoff を report して Run を終える」と案内する。再送された report の応答は最初の report の時点の Run を
   持つので、MCP は Run を読み直し、終わった Run と読み直せない Run には案内しない。この案内は best-effort で、
   report のあとの判定が期限や予算で数え終わらなかったときや失敗したときは付かない。
   一覧は report ごとに読み直すので、`agent-context` が返す時点で効いている印だけが案内になる（上限を上げると
   印はその時点で効かなくなり、一覧から外れる）。それでも読み直しから応答までのあいだに manager が上限を上げる
   ずれは残り、その 1 回だけ上限未満の Work Item に案内が付きうる。Run を止めるのは server ではなく agent で、
   終わり方は `paused` なので、この案内に従った Run も上限が上がっていれば resume で続けられる（`get_next_task`
   が再開を勧めるのは Team が再開できる status を選んでいるときだけなので、そうでない Team では利用者が頼んで
   resume する。案内は利用者に伝えるところまでを含む）。このずれは、Work Item ごとに上限を問い合わせる route を
   足しても、その読み取りと agent が止まるまでのあいだに同じだけ残るので、受け入れる。
   MCP 側のこの読み取り（一覧と Run の読み直しの両方を合わせて）も 3 秒で区切り、`AbortSignal` で送信中の
   request も打ち切って、超えたら案内なしで report の結果を返す。report は既に保存できているので、上限のない
   Team や古い server、関係のない読み取りの失敗で、agent への保存の確認を Public API の 15 秒の timeout まで
   待たせないためである。Public API の report 応答は
   閉じた schema なので field を足さない。
   この一覧は agent が開始の前に候補を外すためだけのもので、開始・再開・引き継ぎは自分で判定するので、印の行や
   印の付いた Work Item の Project の読み取りが理由を問わず失敗したとき、または3秒の期限を過ぎたときは一覧を空にして
   `agent-context` を返す。一覧は最大 1,000 件で切り、さらに応答全体（UTF-8 の JSON）が MCP が読む上限（2 MiB）から 64 KiB を残した大きさに
   収まる分だけを載せる。一覧以外の部分は削らない。
   一覧の障害でその Team の `agent-context` 全体、保持中の Run、MCP の複数 Team の候補選定まで止めないため。
   一覧は、印の付いた Work Item を1件ずつ読み直し、今の Project を caller が見られる Work Item だけに絞る
   （Run の一覧と同じ）。印に記録した Project は移動のあと次の判定まで古いので、絞り込みには使わない。
   Project のない Work Item は Team を見られる caller に返す。読み直しは印が効いている Work Item の数だけ増える。
   同じ読み直しで作成時刻と key も見て、印の世代と一致する Work Item だけを一覧する。見えるかどうかだけで
   絞ると、削除された Work Item の印が、同じ ID を取った Work Item を上限に達したものとして agent に見せてしまう。
   この絞り込みは応答を組み立てた時点のもので、一覧が持つのは ID だけなので、MCP が候補を読むまでのあいだに
   Work Item が同じ ID で作り直されると、後継が上限未満でもその1回の `get_next_task` では
   `skipped`（`cost_limit_exceeded`）になる。manager が上限を上げた直後に一覧から外れないのと同じ、
   snapshot のずれである。どちらも次の `agent-context` が一覧を読み直すが、候補に戻るとはかぎらない。
   上限を上げても、数え直した費用が新しい上限にも届いていれば、次の開始・再開・引き継ぎの判定が新しい上限の印を
   付け直すので、一覧には再び載る。作り直しのほうは、後継に自分の世代の印が付かないかぎり次の一覧には載らない
   （印の付いた後継が、次の一覧から MCP が候補を読むまでのあいだにまた作り直されたときだけ、その回も同じようにずれる）。
   断るかどうかを決めるのは Work Item の世代で
   数え直す開始・再開・引き継ぎの判定のほうなので、一覧は候補を早く外すためだけのものとして ID のままにする
   （世代を一覧に載せて MCP で突き合わせると、ずれは `get_next_task` 1回分しか縮まないのに Public API と MCP の
   形を広げることになる）。
   この一覧は、効いている印のうち決定 6 の通知を残している行（`announcementPending`）について、その通知の
   やり直しも行う。印が付いたあとは誰も Work Item に触れないからである。印の付いた Work Item は
   `get_next_task` が飛ばし、Run の最後の report で印が付いたときはその Run はもう終わっていて report も
   来ず、決定 7 の `GET` は読むだけなので、判定だけに任せると一時的な失敗 1 回で通知が永久に残る。一覧は Team の印の行をどのみち全件読み、印の付いた
   Work Item を1件ずつ読み直すので、宛先に要る「今の Project と担当者」をその読み直しからそのまま得られ、
   `get_next_task` と report のたびに走るので、人が何もしなくても通知が追いつく経路になる。
   送るのは、その読み直しが caller に対して認可した Work Item についてだけで、1 回の一覧あたり
   `WORK_ITEM_COST_LIMITED_LIST_MAX_OWED_ANNOUNCEMENTS`（2 件）までとする。宛先の読み取りは Project のない
   Work Item では Team のすべての Project の manager 行を読むので、一覧 1 回に足す読み取りをこの件数で抑え、
   残りはあとの一覧が送る。候補は、一覧が認可した印と、1,000 件の上限の先にあって一覧がまだ認可していない印の
   うち、通知を残しているもの全部（少数）である。一覧ごとに無作為な位置から順に選ぶので、送信が失敗し続ける印や
   見られない印が並んでいても、毎回その印だけで件数を使い切ることはなく、後ろの印もいつか選ばれる。
   上限の先の印は、順番が来たものだけを一覧の答えが決まったあとに読み直して認可を確かめる。読み直しは
   並行して行い（同時に 10 件まで）、待ちが尽きたら新しい読み直しは始めない。通知は、その印自身の認可が通った時点で
   送り始める。読み直し中の印は 1 件ごとに送る枠を 1 つ押さえ、認可されなければ枠を返す。一覧が認可済みの印は、
   前の印が押さえた枠を除いても空きがあればすぐに送り、なければ枠が返るのを待つ（待ちが尽きたらその印はあとの一覧に残す）。
   遅い読み直しは自分の押さえた枠だけを止め、残りの枠には後ろの認可済みの印がすぐ入る。認可済みの印が前の印の枠まで
   使うこともなく、2 件の上限も守られる。
   上限の外の Work Item の通知も人の操作を待たない（ID は一覧に載せず、読み取りの失敗はその印をあとの一覧に残すだけで、一覧の答えには響かない）。
   やり直しは一覧の答えが決まったあとに送り、全件まとめて、一覧を始めてから
   `WORK_ITEM_COST_LIMITED_LIST_ANNOUNCEMENT_HORIZON_MS`（1.5 秒。一覧自身の 3 秒の予算の半分）までだけ待つ。
   一覧の答えを変えることも、3 秒の期限で空にすることも、失敗させることもない。答えが早く決まった一覧は
   遅くともその時点で答え、それより遅く決まった一覧はやり直しを送りはするが待たないので、やり直しが一覧を
   自分の読み取りの時間か 1.5 秒より長く引き延ばすことはない。ただし答えが早く決まった一覧では待つ分だけ
   応答が遅れるので、report の案内のように agent context を自分の期限（MCP の 3 秒）で読むものは、要求が
   遅いときにその1回の案内を逃しうる。案内は次の report がまた出すので、これは受け入れる（通知を残している
   印が1件もない一覧は何も待たない。期限で打ち切られた一覧はやり直しを1件も送らない。待たなかった
   やり直しは、印の書き込みを待ちきれなかった判定と同じく、届いたかどうかは分からないまま次の一覧がまた試す）。やり直しの中身は判定のときと同じで、
   通知と `announcementPending` を消す条件付き更新を Work Item 行の世代の ConditionCheck と同じ transaction で
   書き、event の idempotency key は印の `reachedAt` から決まるので、一覧が何本重なっても通知は 1 回だけ届く。
   失敗は金額なしの warning だけを残し、次の一覧か次の判定がまた試す。閲覧できない Project の Work Item は
   一覧に出ないので、その印のやり直しもここでは行わない。その印は、その Work Item を読める相手の
   開始・再開・引き継ぎか report の判定が送る。
6. 印が新しく付いたとき（印がない、前の印より上限が上がっていたとき、または削除された Work Item の印を同じ ID の
   後継が置き換えたとき）だけ、担当者と manager（Team manager、その Work Item の Project の manager）に
   `agent-run-cost-limit` の通知を送る。後継が前任の印を置き換えたときも「新しく付いた」として送る: その Work Item
   が上限に達したことは誰にもまだ知らせていない。宛先は「上限の endpoint が通す人」と
   同じにする（少ないのは可、多いのは不可）ので、Enterprise の role の scope は endpoint の request と同じ形に
   直してから選ぶ: 所有 Team が一意に決まる古い Project scope は Team で補い、OrgUnit scope はその配下の活きている
   Team の scope に開く（ADR 0097）。OrgUnit の role で Team を管理している member も宛先に入れる。宛先の読み取りは
   印と同じく決定 2 の期限の外で行うので、期限の signal は渡さない。投影と配信の確認（docs/notifications.md）でも
   同じ形に直す。通知の event は印と同じ transaction で書くので、印 1 つにつき 1 回だけ届く。その transaction には
   Work Item 行の世代の ConditionCheck も必ず入る（決定 4）ので、判定のあいだに同じ ID で作り直された Work Item の
   担当者と manager には届かない。終わった Run の費用だけで上限に届いた判定の transaction は Run の ConditionCheck を
   持たない（決定 2）ので、書いている最中にその Run が閉じても取り消されず、通知はそのまま届く。
   投影（`readCurrentWorkItemScope`）は Work Item が在ることと今の Project しか見ず、
   世代は見ないので、届かせないのは書き込みの側の役目である。ただし、event を書いたあと投影が読むまでのあいだに
   作り直された Work Item には届きうる。これは Work Item のほかの audit 通知と同じ窓で、ここでは閉じない。
   宛先の読み取りが失敗したときは、知らせられるかどうかで Work Item が上限に達したかを決めないため、印は付ける。
   その印の行に「通知がまだ残っている」印（`announcementPending`）を書き、効いている印を次に読んだもの
   （断る経路と report のあとの判定。どちらも行を読む。および決定 5 の `costLimitedWorkItemIds` の一覧）が
   宛先を読み直して、通知と、その印の
   `announcementPending` を消す条件付き更新を同じ transaction で書く。条件は「印が残っていること」と
   「印の上限・`reachedAt`・世代が読んだときのまま」なので、何件の判定や一覧が重なっても消せるのは 1 件だけで、
   通知も 1 回だけ届く。通知の idempotency key は印の `reachedAt` から決めるので、やり直しても 2 件目の event にならない。
   この transaction にも Work Item 行の世代の ConditionCheck を入れる（決定 4）ので、印のあとに同じ ID で
   作り直された Work Item の担当者と manager には届かない。通知を書かない deploy や宛先が 0 人のときは、
   条件付き更新 1 件で `announcementPending` だけを消す（残す通知がないため）。やり直しが失敗したときは金額なしの
   warning だけを残し、印はそのままなので次の判定か次の一覧がまた試す。印を上げた・置き換えた判定は
   `announcementPending` を消すので、残る通知はいつもその行の今の印のものである。manager が印の上限より上に
   上限を上げると、その印は効かなくなるのでやり直しの対象から外れるが、`announcementPending` は行に残るので、
   同じ上限以下へ戻すとまた効く印の通知として届く（「結果」の項目）。
   宛先の読み取りが印の待ち時間（決定 2）を過ぎても答えないときは、transaction をまだ送っていないので、これまで
   どおり印も通知も残らず、次の判定が数え直して両方を書く。
   transaction が失敗したときは、これまでどおり印も通知も残らず、
   すべての Run が終わっているか、終わった Run の費用だけで上限に届いていれば判定は「届いた」とし
   （開始・再開・引き継ぎは断る）、次の判定で印と通知をやり直す。
   終わった Run の費用だけでは上限に届かず、終わっていない Run の分まで数えて届いた費用は、その transaction の
   ConditionCheck でしか確定しないので、失敗した判定は
   「数えている途中」とする（決定 2 の書き込みの項目。開始・再開・引き継ぎは 503）。数えている途中の判定
   （決定 2 の予算を使い切って上限に届かない判定と、上限に届いても、終わっていない Run の範囲が足し直しの後に
   また縮んで確かめきれない判定、および印の transaction を確かめきれない判定）は印を付けないので、通知も送らない。読み進めた判定が上限に
   届いて印を付けたときに 1 回だけ送る。report のあとの判定が期限（決定 2）を過ぎて上限未満のまま止まったときも
   同じで、印も通知もなく、次の判定か report の再送の判定が印を付けたときに送る。通知と MCP の応答には金額を書かない。
   金額は ADR 0111 の閲覧範囲で Web の Run 一覧から見る。
7. manager（Workspace 管理者、Team manager、Work Item の Project の manager）は、Work Item ごとの上限を上げる・外す
   （Team の上限に戻す）ことができる。route は Web の `GET` / `PUT /api/teams/:teamId/work-items/:workItemId/agent-cost-limit`
   で、Software factory を外した deploy では他の factory route と同じ gate で断る。`PUT` が行の `limitMicroUsd`
   （Team の上限と同じく 1 セント単位）と `revision` を書き、`revision` の CAS、`Idempotency-Key` の receipt、
   audit event を同じ transaction に入れる。
   認可の根拠は commit まで確かめる。caller の membership と Enterprise 制御の ConditionCheck に加えて、Work Item 行の
   ConditionCheck には認可時の Project だけでなく読んだ世代（決定 2）も入れる。ID は使い回せるので、Project が同じまま
   同じ ID で作り直された Work Item は Project だけの条件を通ってしまい、その manager が認可されていない後継に上限が
   付き、保存のあとの判定が前任の費用で後継に印を付けうるからである。
   この条件が守るのは `PUT` が読んだ Work Item だけで、manager が画面で見ていた Work Item ではない。`limitMicroUsd` と
   `revision` は作り直しても残るので、画面を開いているあいだに作り直されると、`PUT` は後継を読んで認可し、前任のための額を
   後継に付けてしまう。そこで `GET` は読んだ世代を `workItemGeneration`（`createdAt` と、あれば `key`）として返し、`PUT` は
   それを `expectedWorkItemGeneration` として必ず受け取る。`PUT` が読んだ Work Item の世代と違えば何も書かず、
   `409`（pointer `/expectedWorkItemGeneration`）で断る。一致した世代は上の ConditionCheck が commit まで守る。
   ただし断る前に `Idempotency-Key` の receipt を読み、同じ変更（世代を含む）をすでに commit していれば、`409` ではなく
   その保存の結果を返す。前任への保存が commit したあとで応答が失われ、Work Item が作り直されてから再送が届いた場合で、
   `409` だけを返すと manager は「保存されなかった」と「前任に保存された」を区別できないからである。receipt がないか、
   別の変更なら `409` のままにする。
   この応答は、ふつうの応答とは別の形にする。`workItemReplaced: true` と、保存が commit した `workItemId`・
   `workItemGeneration`（前任の世代）・`revision`・`limitMicroUsd`（外した保存では `null`）だけを持つ。いまの行は後継が
   使っているので返さず、前任の印（`limited`）も費用も返さない。認可したのは後継の Project に対する権限だけで、呼び出した人が
   前任をいまも見られるとは限らず、保存を確かめるのにも要らないからである。
   作り直しは、`PUT` が Work Item を読んだあとにも起きる。新しい保存は上の ConditionCheck で断られるが、再送は何も
   commit しないので条件が働かず、後継が保存した上限の行を前任の状態として返してしまう。行の `limitMicroUsd` と `revision` は
   世代を持たず、行だけでは見分けられない。そこで、保存のあとに読んだ行の `revision` がこの保存の値と違うときは、行のあとで
   Work Item を強整合で読み直し、世代が変わっていれば同じ形で答える。後継がなく Work Item が見つからないとき
   （`TeamIssueNotFound`）も同じ形で答える。保存は commit 済みなので、`404` で答えると保存されなかったように見えるからである。
   読み直しのほかの失敗はそのまま返す。世代が変わっていなければ、行を読んだ時点でも前任のままなので、
   下のとおり行の状態を返す。`revision` が同じなら行の上限はこの保存のものなので、読み直さない。
   Web は編集を始めたときの世代を、定期的な読み直しで置き換えずに保存まで持つ。
   保存が通信の失敗か `5xx` で終わり結果が分からないとき、Web はその request と `Idempotency-Key` をそのまま持ち、
   その保存を決着させるまで次の保存を始めさせない。出す操作は、同じ request を同じ key で送り直す「保存を確かめる」と、
   request と key を捨てて表示中の状態から編集を始める「確かめずに編集し直す」の2つだけである。いま表示されている上限や
   Team の上限の有無では、出す操作も送る内容も変えない。表示中の額だけでは自分の保存が commit したのか別の人が同じ額を
   保存したのかを区別できず、表示中の状態から request を作り直すと、確かめるつもりの操作が別の人や後継の上限を
   変えてしまうからである。送り直しは、保存の結果か、`409` の拒否が返れば決着とする。`409` を返すのは、その key の
   保存がまだ commit していないと分かったときか、key がすでに別の変更に使われているときだけである（この項目の終わりに
   書く）。`403` と `404`（archive された
   Team・Project と、後継なしに削除された Work Item を含む）は、receipt から答える前に認可や archive の確認で返り、元の保存が
   commit したかを示さない。`400` も、body の検証が receipt を読む前にあるので、最初の送信が断られた証拠にはならない。
   最初の送信のあとに API を切り戻すと、`expectedWorkItemGeneration` を知らない版が、前の版が commit した保存と同じ body を
   `400` で断るからである。最初の送信への `400` は、その保存が commit しなかったことを示すので、これまでどおり入力の誤りとして
   示す。通信の失敗・`5xx`・`401` も保存の結果を示さないので、`409` のほかの失敗では request と key を持ち続け、結果がまだ
   分からないことを確かめられなかった理由と一緒に示す。同じ body を受け付ける版に戻れば、同じ画面から確かめられる。`400` が
   続くときは「確かめずに編集し直す」で抜けられる。`409` のあとの読み取りで archive と分かっても、決着は変わらない。
   request と key は開いている画面だけが持ち、browser にも server にも保存しない。画面を開き直したあとは確かめられず、
   表示された上限から編集し直す（「結果」に書く）。
   保存の応答は、保存できた、そのあとに変更された、前任に保存された、断られた、のどれを知らせるかを決めるためだけに使い、
   現在の状態としては表示しない。どの結果でも、知らせる前に表示用の `GET` の読み直しを始め、終わるのは待たずに知らせる。
   待つと、この `GET` が遅いあいだ、結果も結果の分からない保存を捨てる操作も出せないからである。読み直しを始めた時点で、
   それより前に始めた表示用の `GET` の値は遅れて届いても使わない。応答や保存のための読み取りを表示に
   書くと、先に届いた新しい読み取りを、遅れて届いた古い値で戻しうるからである。読み直しが終わるまでは前の上限が表示され、
   そこから編集を始めた保存は、`revision` が古ければ `409` で断られる。
   認可は active な directory で判定するため archive された Team・Project の Work Item には上限を保存できないが、
   Work Item 行は archive で消えも Project を失いもせず、membership と Enterprise 制御の条件も archive を写さないので、
   Team 行と、Project のある Work Item ではその Project 行が archive されていないこと
   （`createActiveReferenceConditionChecks`）の ConditionCheck も入れる。この条件はその行を強整合で読んでから
   同じ primary key に結び付けるので、この強整合の読み取りより前に確定した archive は、認可の読み取り
   （`getProjectDirectory` は既定で結果整合）が見落としたものも認可のあとのものも `404`（status は見えない Project と同じ、
   body の code は `TeamNotFound` か `ProjectNotFound`）で断り、
   読み取りのあと commit までに確定した archive は transaction を取り消して `409` になる。この読み取りが throttling・
   timeout・service の内部エラーで失敗したときは、再試行できる `503`（`temporarily_unavailable`）で答える
   （共通の対応表では timeout と内部エラーが `502` になる）。不正な directory データなどほかの失敗は共通の対応表に任せる。
   Project のない Work Item は Team で認可するので、Team 行だけを確かめる。
   開始・再開・引き継ぎと同じ Planning revision の ConditionCheck（`FENCE#<workspaceId>` の `META` 行）は使わない。
   その revision は Workspace のどの canonical Work Item の書き込みでも上がる（`docs/planning.md`）ので、保存の
   あいだに無関係な Work Item が書かれただけで `409` になり、しかも認可の読み取りが結果整合である以上、revision を
   先に読んでも archive を見落とす窓は閉じないからである。行そのものを条件にすればこの窓は閉じ、Workspace の
   ほかの書き込みでは取り消されない。caller の membership・Enterprise 制御の ConditionCheck は workspace-access
   table と Enterprise identity table を指し、OrgUnit 構造の条件だけが同じ directory table の
   `ORG_STRUCTURE#<workspaceId>` という専用 partition を指すので、1 transaction が同じ行を 2 度扱うことはない。
   上限を設定する保存（`null` で外す保存を除く）には、読んだ Team の Agent settings の revision の ConditionCheck
   （決定 8 の既存の仕組み）も入れる。Work Item の上限は Team に上限があるときだけ効くので、読んだあとに Team の上限が
   消えると、効かない上限と receipt だけが残るからである。Team が settings を保存していなければ Team の上限もないので、
   その保存はこの ConditionCheck の前に `409`（pointer `/limitMicroUsd`）で断られ、確かめるのは Team の settings 行だけになる。
   この `409` で断るのは、まだ commit しうる保存だけである。保存の前に `Idempotency-Key` の receipt を読み、
   その key ですでに commit した保存があれば断らずに保存へ進む。
   receipt は、断る根拠になる Work Item と Team の settings を読み終えてから読む（どれも強整合）。並べて読むと、最初の
   送信がまだ処理中に再送が届いたとき、再送は「receipt なし」を読んだあとで、最初の送信の commit に続けて消えた Team の
   上限を読み、commit した保存を `409` で断ってしまう。あとに読めば、断る根拠になった変更より前の commit は必ず
   receipt に見える。増えるのは保存1回につき順に待つ読み取り1件分だけである。保存の transaction が断るときは、
   取り消しの理由と読み直した receipt で同じことを確かめる。上限の行か receipt の行が別の transaction と競合していれば、それが
   最初の送信の commit かもしれないので、ほかの条件が落ちていても `409` ではなく `503`（同じ key で再送できる）で答える。
   receipt は `attribute_not_exists` で書くので、key にすでに receipt のある request はどれも commit できない。
   receipt が決めるのは再送を受け付けるかどうかだけで、同じ変更なら受け付け、違う変更なら `409`（key の使い回し）で
   断る。比べる変更には世代も入る（receipt の行は `workItemCreatedAt` と、あれば `workItemKey` を持つ）。Team の上限が消えたあとに届いた再送に、最初の送信が受け取らなかった `409` を返す理由はないからである。
   受け付けた再送の応答は（作り直された Work Item への再送を除き）、receipt に保存した値ではなく、そのときの行の状態とそこから計算した `limited`・`hasLimit`・
   `amounts` とする。最初の保存のあとに印が付くことも、別の key の保存が上限を変えることもあるので、receipt の値を
   返すと client は古い状態を受け取るからである。応答は replay かどうかを示さない。client に要るのは今の状態だけで、
   保存し直すための `revision` もそこに入っている。
   どの条件が落ちたときも `409`（読み直して保存し直す）で答える。Agent settings の別の値を同時に保存した Team manager の
   変更でもこの `409` になるが、Agent settings の保存はまれなので、条件を field 単位に細かくはしない。
   印には触れず、保存のあとに開始前と同じ判定をして、上限を費用以下に
   下げていればその場で印を付ける（通知は決定 6 のとおり）。判定が数えている途中なら、report のあとと同じく
   位置を残すだけで印は付けず、保存は成功させて今の印のとおりに `limited` を返す。
   `GET` も `PUT` も、すでに読んでいる Work Item の `createdAt` と key を世代（決定 2）として使う。`limited` はその世代の印だけで
   決まり、費用もその世代の Run と位置だけを数えるので、作り直した Work Item に前任の印も前任の費用も出ない。
   `PUT` が付ける印も決定 4 の CAS で置かれるので、後継の印は前任の印を上へ動かさずに置き換える。
   `limitMicroUsd` は世代を持たないので、作り直しても残る（決定 4）。保存は印の field に触れないので、
   「印と `workItemCreatedAt` はそろって在るかそろって無いか、`workItemKey` は印とだけ在る」という行の整合も崩さない。
   応答の金額は ADR 0111 の `readAgentRunCostAccess` で見られる人にだけ返す。費用（`spentMicroUsd`）は上限で
   読み止めず、判定と同じ位置から同じ予算まで読み、進めた位置を判定と同じ規則で同じ行に残す（`revision` の
   条件付き更新なので、表示と判定が並んでも二重には数えない）。表示は判定ではないので、予算を使い切っても
   `503` にせず、1,000 件より古い Run があるときと同じく下限（`spentIsLowerBound`）として返す。表示は印を
   付けず、通知も送らない。
8. 判定は fence しない。費用は telemetry が遅れて届くので、判定の瞬間の値もそもそも目安でしかない。Team の上限は
   Agent settings の revision の ConditionCheck（既存）で守られる。Work Item の上限を request 中に下げた場合だけ古い
   判定で1回 Run が始まりうるが、次の Run から断る。
   ただし「数えた Run より後に Run が作られていないこと」は commit まで確かめる。開始は Work Item の revision、
   引き継ぎは停滞した Run が claim を持ち続けることが条件なので、判定のあとに別の Run を挟めない。再開は Work Item の
   revision を上げず、最新 Run の行だけが動くので、費用を数える前にその行を読み、commit がその Run を条件にする。
   `expectedPreviousRunId` を送らない caller でも、判定のあとに始まって終わった（usage を残した）Run を最新として
   受け入れず、既存の「request 中に別の Run が始まった」conflict で断る。
   同じく「数えた Run の範囲が commit までに伸びていないこと」も再開では確かめる。終わっていない Run の範囲は
   そのときの lease で終わるが、agent が lease より後の時刻で自分で Run を閉じると（決定 2 の「agent 自身の終了は
   その時刻まで Work Item を持っていたという申告」）範囲の終わりがそこまで伸び、判定がどの page でも読まなかった
   保存済みの usage が範囲に入る。Work Item は active な Run を1つしか持たない（claim）ので伸びうるのは最新 Run の
   範囲だけなので、判定は数えた範囲の終わりも返し、再開はたどる Run を読み直してその範囲がより後で終わっていれば
   「request 中に lease より後で閉じられた」conflict で断る。再試行の判定はその Run を終了まで数える。
   終わった Run の範囲はもう動かない（close も heartbeat も Run が `active` であることを条件にする）ので、
   読み直した時点で確定しており、commit に Run の条件は足さない。開始は active な Run があれば claim の衝突で断り
   （claim は判定より前に読む）、引き継ぎは停滞した Run が commit まで `active` で claim を持ち続けることが条件で、
   取り上げた Run の範囲は lease で終わったままなので、どちらも数えた範囲は伸びない。
9. Agent Run の整合性検査は、この行を `work-item-cost-limit`、決定 2 の読んだ位置の行を `work-item-cost-read`
   として見分け、Team の Agent settings と同じ「数えるが検査しない」扱いにする。Run 行については、決定 2 の
   世代（`workItemCreatedAt`）を他の timestamp と同じ必須の値として読むので、持たない Run 行は壊れた row になる。
   `AGENT_RUN_ACTIVE_RUN_WORK_ITEM_DELETED`（`--work-items-table` 指定時）は、この世代を Work Item の `createdAt` と
   key に突き合わせて、削除後に同じ ID で作り直された Work Item に残る古い `active` Run も検出できるようになる。

## 検討した選択肢

- Run ごとの上限: 1つの Run が長くなるのを止めるには効くが、短い Run を何度も始め直すと止まらない。
  issue の問題は Work Item 1件に費用がかかりすぎることなので Work Item 単位にする。
- 書き込み時に Work Item ごとの counter を持つ: 判定が1回の読み取りで済むが、telemetry の受信時には Work Item が
  分からない（ADR 0061）。受信時に active な Run を探して割り当てると、読み取り時の割り当てと食い違ったときに
  2つの合計ができる。
- Project ごとの上限: Project の予算は既に閾値通知がある（ADR 0105・0119）。Work Item の大きさは Team の
  運用で決まることが多いので、まず Team の設定にする。必要になれば Project の agent policy（ADR 0137）に足す。
- 動いている Run を lease ごと止める: 途中の変更が残り、人が後片付けをすることになる。agent に知らせて区切りで
  終えてもらう方が安全。
- 超過の印を持たず、`get_next_task` のたびに全候補の費用を読む: 候補ごとに Run と usage を読むので重い。
  印なら agent-context は Team の印の行（上限か印のある Work Item ごとに1行）を Query して全 page 読み、
  印が効いている Work Item を caller が見られるか確かめるために1件ずつ読み直すだけで、Run と usage は読まない。
  印がない Work Item も開始時に判定するので、漏れても次の開始で断る。
- 各 Run の範囲を最後の page まで読む: 範囲の長さと member の他の instance の数だけ page が増えるので、
  開始・再開・引き継ぎと report のたびに読む量が伸びる。
- 終わっていない Run の範囲に終わりを置かない（判定の時刻までを読む）: 行は増えないが、同じ member・instance が
  他の Work Item で始めた Run の usage を、放置された元の Run の範囲が飲み込む。claim は Work Item ごとなので、
  1つの instance が2つの Work Item の Run を同時に持つことを server は妨げない。到達時に Run を一覧し直しても、
  元の Run が開いたままなら範囲は変わらないので取り違えに気づけず、印が付くと同じ世代では再集計より優先されるため、
  後で Run が閉じても誤った拒否が自動では直らない。範囲を lease で閉じれば（決定 2）、黙った instance の次の仕事は
  元の Work Item に付かない。
- 終わっていない Run の範囲を最後の heartbeat で閉じる: lease より狭く取れるが、heartbeat の間隔（hooks で 1 分、
  Codex の手動呼び出しではもっと長い）のあいだの usage を毎回落とす。lease は system がその instance に与えた
  保持期間そのものなので、動いている Run の usage を落とさない境目になる。
- 終わっていない Run の範囲を、同じ member・instance の次の Run の開始で閉じる: 取り違えを完全になくせるが、
  member・instance で Run を引ける索引がない。Team の `active` な Run の索引は lease 切れ順で、終わった次の Run は
  そこにも出ないので、判定の予算で読めない。新しい索引は増やさない方針（背景）なので採らない。
- page の予算を Run ごとに持つ: 1 回の判定の読み取りが Run の数 × 予算になり、判定全体を抑えない。
- 予算を使い切ったら、そこまでの費用を下限として判定する: 未読の page で上限に届いていても Run が始まる。
- 予算を使い切ったら 503 にするだけで、位置を残さない: 判定のたびに同じ先頭の page を読み直すので、読み終わらない。
- 後ろにまだ行がある page の終わりならどこにでも位置を残し、最後の page だけ毎回読み直す: 最後の page は1行の
  こともあり、`LastEvaluatedKey` は後ろに行がなくても返るので、いちばん新しい行の手前に幅が残らない。同じ bucket
  への足し込み（ADR 0061）や遅れた export を数えなくなり、同じ member の他の instance の時計が進んでいると、
  その先の時刻の行で位置がこの Run のまだ届いていない行より先に進む。そこで位置は時刻（15 分）で決める。
- 受信側が受け付ける 7 日より前に終わった bucket にだけ位置を残す: 遅れて届く分も漏れないが、判定のたびに
  7 日分（1 instance・1 model で約 36 page）を読み直すので、位置を残す意味がなくなる。
- 15 分より遅れて保存された usage を数えないと受け入れる: 遅れた export を位置を進めた判定のあとに保存すると、
  再試行しても数えないので、保存済みの usage が上限に届いていても Run が始まる。member ごとの通し番号で位置を
  捨てる方式にする。
- 遅れた usage を Work Item ごとに知らせる: 受信側は Run も Work Item も読まない（usage は読むときに Run に割り当てる）ので、
  どの位置を捨てるかを受信時には決められない。member 単位の番号なら受信側は自分の partition の1行を足すだけで済む。
- 位置の sort key（`LastEvaluatedKey`）を長さに関わらず残す: key は model 名（128 文字まで、多バイト文字なら
  約 384 byte）を含み、位置1件が最大約 600 byte になるので、1,000 件が1行に収まらない。収まる分を新しい Run から
  残すと、外れた古い Run は毎回最初から読み直すことになり、上限未満のままその未読が 20 page を超えると、同じ page を
  読み直して 503 が続く。そこで残す key は 160 byte までとし、それを超える行で切れた bucket では、長さの決まった
  bucket の開始に置く（決定 2）。
- 位置をつねに bucket の開始に置き、sort key は残さない: 長さは決まるが、1 page に収まらない bucket を1回の判定で
  読み切れないと位置が進まず、判定が出なくなる。遅れた usage の通し番号があるので、bucket の途中の位置でも
  key より前の行が知らないうちに増えることはない。
- 位置を印の行（決定 4）に持つ: 判定ごとの読み取りは1件減るが、`agent-context` が Team の印の行を Query するたびに
  位置も読み、manager の上限と印の条件付き更新とも同じ行を書き合う。別の行にする。
- manager の表示（決定 7 の `GET`）は位置を読むだけで書かない: `GET` が何も書かないが、開始も report もない
  あいだは表示のたびに同じ page を読み直し、下限のまま変わらない。位置は usage から決まる値で、上限と比べた
  結果を持たず、`revision` の条件付き更新で書くので、表示が書いても判定と食い違わず、読み直しが減る。
- manager の表示も予算を使い切ったら `503` にする: 数え終えるまで manager が上限の画面を開けず、上限を
  上げることもできない。表示には下限と示せば足りる。
- 表示用に、判定と別の予算で最後まで読む: 1 回の request の読み取りが抑えられず、Lambda の timeout を超えうる。
- ID の使い回しに備えず、Work Item を削除したときに印・位置・Run を消す: 削除は Public API の 1 transaction で
  行い、Run は Work Item ごとに 1,000 件まであるので 1 transaction（100 item）に収まらず、削除のあとの後始末は
  失敗しうる。また削除の前に始まった判定の書き込みは、後始末のあとに届いて印を付け直しうる。世代（作成時刻）を
  持たせれば、消さなくても印も位置も Run も「どの Work Item のものか」が決まり、削除の経路を変えずに済む。
- 世代を Work Item key だけにする: 作成のたびに割り当てて使い回さないので同じ millisecond の作り直しも区別できるが、
  key ができる前に作られた Work Item は key を持たず、そこでは世代を決める値が何も残らない。印の行の
  「印があるときだけ世代を持つ」という不変条件も保てなくなる。`createdAt` と key の組（決定 2）なら、key のない
  Work Item では今までどおり `createdAt` だけで比べ、key のある Work Item では同じ millisecond でも区別できる。
- 印の世代を作成時刻の前後で比べ、自分の世代（Work Item の `createdAt`）より古い印だけを置き換える: 読んだ世代を
  書き込みに渡さずに済むが、
  作り直しをまたいで時計が戻って後継の世代が前任の世代より小さく見えると、後継はどの判定でも印を置き換えられず、
  二度と印を付けられない。読んだ世代に対する CAS（決定 4）なら時刻の順序に頼らず、前任の印を置き換えられて、
  前任の遅れた書き込みも落ちる。
- Run の世代を Run 行に持たず、Run の開始時刻と Work Item の作成時刻の前後で決める: 行を増やさずに済むが、
  作成と開始は別の Lambda が時刻を付けるので、時計がずれると後継の Run を数え落とすか、前任の費用を後継に数える。
  前者は上限を超えた Work Item で Run が始まり、後者は上限に達していない Work Item の Run を断る。Run は
  開始・再開・引き継ぎのどれでも Work Item を強整合で読んでから作るので、読んだ世代を Run 行に書くだけで
  この取り違えはなくなる（決定 2）。
- 世代の違う行へ書く前に Work Item を強整合で読み直し、世代が一致するときにだけ条件付き更新を 1 件送る:
  書き込みは 1 件のままだが、読み直しと書き込みのあいだに「削除・作成・後継の判定の書き込み」が入る隙が残り、
  前任の判定が後継の印と位置を消しうる（費用は数え違えないが、次の判定が付け直すまで `agent-context` の一覧から
  その Work Item が落ちる）。読み直しのための読み取りも 1 件増え、それ自体に期限を渡せない（書き込みを送る時点では
  期限が切れていることがある）ので、判定の合計予算から別に引くことになる。`server/AGENTS.md` の
  「validation 後に変更され得るデータは transaction condition で再検証する」に従い、ConditionCheck を同じ
  transaction に入れる（決定 4）。隙がなくなり、読み取りも 1 件減る。
- ID を使い回せないようにする（削除時に tombstone を残す、または冪等キーに世代を混ぜる）: 判定だけでなく
  Work Item の作成・削除・冪等性の設計を変えることになり、この ADR の範囲を超える。別の ADR で扱う。

## 結果

- 上限を決めた Team では、費用が上限に届いた Work Item で新しい Run が始まらず、MCP が理由を返す。
- 削除された Work Item と同じ ID で作り直した Work Item は、前の Work Item の印でも Run でも断られない。
  判定は Work Item の作成時刻と Work Item key の組を世代として使い、印の行・位置の行・Run 行に持たせ、世代の一致する
  Run だけを数える。key は作成のたびに割り当てて使い回さないので、削除と作成が同じ millisecond に入っても前任と後継を
  取り違えない。除くのは Run であって usage の行ではないので、後継の Run の開始 bucket に同じ member・instance の
  前任の usage があれば、その 10 秒 bucket 1つ分は数える（下の帰属の項目）。
  時刻の前後では判定しないので、作成と開始を別の Lambda の時計が付けていても取り違えない。
  前の Work Item の印と位置の行は残るが、世代が違うので効かず、後継が上限に届いたときに置き換わる。この置き換えは
  Work Item 行の ConditionCheck を同じ transaction に入れて書くので、判定の最中に作り直された Work Item の印と位置を、
  前任の判定が消してしまうことはない（決定 4）。通知を伴う印は世代をまたがなくても同じ ConditionCheck と一緒に
  書くので、判定の最中に作り直された Work Item の担当者と manager に前任の判定の通知が届くこともない
  （決定 6）。event を書いてから投影が読むまでのあいだに作り直された場合は、ほかの audit 通知と同じく届きうる。
  前の Work Item の Run も残り、Run 一覧・分析・Project 予算では今までどおり見える（費用の持ち主は member と
  Run であって Work Item ではない）。ID を使い回した Work Item では、1回の判定が読む 1,000 件の Run を前の
  Work Item の Run と分け合うので、前任の Run が多いと後継の費用はその分の下限になる。
  Work Item ごとの上限（決定 7 の `limitMicroUsd`）は作り直しても残るが、
  これは Team の上限と同じく「その ID に決めた上限」なので、世代では外さない。
- Run 行が claim した Work Item の作成世代（`workItemCreatedAt` と、key のある Work Item では `workItemKey`）を
  持つ。整合性検査（決定 9）はこの作成時刻を必須の
  timestamp として読むので、持たない Run 行は壊れた row として検出される。Run 行の schema version は上げない。
  この repository はまだ一度も deploy しておらず、保存済みの Run 行はどこにもないので、移す row がない
  （`docs/data-migration.md` の migration は「保存済み row を version `N` から `N + 1` へ移す」ためのものである）。
- 上限がある Team では、開始・再開・引き継ぎと report のたびに Work Item の印の行を1件読む。開始・再開・引き継ぎは
  数えた Run を commit まで縛るため、最新 Run の行も1件読む。印が効いていればそれで判定し、Run と usage は
  読み直さない（Work Item の Project が変わっていれば印の行の Project を書き直すだけ）。
  印が効いていなければ Work Item の Run（最大 1,000 件）と読んだ位置の行を読み、各 Run の usage をその位置から読む。
  usage は Run ごとに1 query と、全 Run を合わせて最大 20 page の続きを読み、費用が上限に届いたところで止める。
  usage の Query は強整合なので、1 page の読み取り容量は結果整合の2倍になる。
  page の前に、読む Run の member ごとに遅れた usage の通し番号を強整合で1件ずつ読む。
  位置を進めた判定は位置の行を1件書く。費用を見られる manager の表示（`GET`）と保存（`PUT`）も、同じ読み取りを
  上限で止めずにする（`PUT` は判定と表示で2回）。
  `agent-context` は Team の印の行を全 page Query し、印が効いている Work Item の数だけ Work Item を読み直す。
  上限がない Team では読み取りは増えない。
- usage が 20 page を超えて残る Work Item では、数え終えるまで開始・再開・引き継ぎが 503 で失敗し、agent が
  再試行するたびに読み進む。同じ member が多くの instance を並べて動かす長い Run で起きる。停滞した Run の範囲は
  lease で終わるので、長く残っても読む量は増えない。
  位置までの行は読み直さないので、次からの判定は各 Run の位置から後、つまり直近 15 分ほどの行と新しい行だけを読む。
  1 page に収まらない大きな bucket も、位置をその bucket の途中（読んだ最後の行の sort key）に置くので 1 page ずつ
  進む。数え終わらないままになるのは、判定の 15 分前の境目より後の bucket だけで予算を超えるとき（時間がたてば
  境目が動いて進む）、遅れた usage が続いて位置が毎回捨てられるとき、そして sort key が 160 byte を超える行で
  page が切れる大きな bucket を1回の判定で読み切れないときに限られる。
  Run が 1,000 件近くある Work Item では、各 Run の最初の page だけで開始・再開・引き継ぎの 10 秒の期限に届きうる。
  その場合も期限で 503 を返し、そこまでに読み切った Run の位置を残す。1 page に収まる Run も、終わっていて範囲が
  境目より前なら読み切った位置を残し、次の判定はその Run の page を読まないので、再試行のたびに読む Run が減って
  数回で判定が出る。期限は費用を数える送信中の読み取りも打ち切るので、数える read 1 件が遅くても、それで 503 の
  応答が期限を越えることはない。位置の保存と印の書き込み（新しい印では宛先の読み取りを含む）、効いている印が
  残している通知のやり直し（これも宛先の読み取りを含む）は期限の外で行い、
  1 件ごとに 2 秒（`WORK_ITEM_AGENT_COST_CHECK_WRITE_TIMEOUT_MS`）と判定全体の合計予算の残りの短い方だけ待つ。
  Work Item 行の ConditionCheck を入れる書き込み（通知を伴う印と、世代の違う行への書き込み）も、その
  ConditionCheck を同じ transaction に入れた 1 件なので、待ちの数も読み取りの数も増えない。
  合計予算は開始・再開・引き継ぎで 12 秒、report のあとで 7 秒になる。
  開始・再開・引き継ぎは期限をすべての読み取りに渡すので、判定そのものが最初の読み取りから 12 秒で終わる。
  report のあとの 7 秒が区切るのは書き込みの待ちだけで、再送の判定が最初に読む Agent settings には期限を
  渡していないため、その読み取りが遅ければ判定は 7 秒を過ぎてから終わる（そのときは打ち切られた期限の下で
  何も読まない）。report の応答が待つのは別に 5 秒までである。
  これは判定だけの上限で、request の残りの処理は含まない（開始・再開・引き継ぎでは判定の前に認可と
  Work Item・settings の読み取り、判定の後に Run の読み取りと commit があり、report では認可・Run の読み取り・report
  の commit が判定の前にある）ので、request 全体が MCP の 15 秒に収まる保証ではない。
  manager が Web で費用を見るたびにも読み進むので、表示が開始の判定を先に進めることもある。
  manager の表示にこの期限はなく、数えているあいだも失敗せず、費用を下限として出す。
- 費用の帰属は「その Run が Work Item を持っていたあいだ」の member・instance の usage で決まる（決定 2）。
  agent が終えた Run は終了まで、agent が終えていない Run は終了と lease 切れの早いほうまでなので、instance が黙ったまま別の
  Work Item を始めても、lease が切れたあとの費用は元の Work Item には付かない。ただし lease は heartbeat と
  fence された変更のたびに延び、hooks からの heartbeat（`mcp.mjs --heartbeat`）はその instance が始めた `active` な
  Run をすべて延長するので（`heartbeatOwnRuns`）、Run を閉じないまま別の Work Item を進める instance では元の Run の
  lease も延び続け、そのあいだの費用は元の Work Item にも付く（次の1つ目の取り違え）。残る取り違えは次の3つで、
  どれも範囲の重なりの分だけに収まる。
  - 1つの instance が2つの Work Item の Run を lease が切れないうちに並行して持つと、その重なりのあいだの費用は
    両方の Work Item に数えられる。usage は Work Item を持たない（ADR 0061）ので読み取り時には分けられず、
    上限には安全側に倒れる。どの Run が使ったかは Run 一覧から分かる。
  - usage の読み取りは世代を見ないので、同じ ID で作り直した Work Item の最初の Run の開始 bucket に、同じ
    member・instance の前任の Run の usage があれば、その分も数える。10 秒 bucket 1つ分なので、前任が
    その bucket で使った額だけで後継に印が付くこともありうる。
  - lease が切れてからずっとあとに agent が `finish_run` でその Run を閉じると、範囲は終了の時刻まで伸びる。
    agent 自身の終了は「その時刻まで Work Item を持っていた」という申告として扱う（決定 2）ためで、lease 切れから
    終了までに同じ member・instance が別の Work Item で使った費用も、閉じた Run の Work Item に数える。
    別の Work Item に移る前に Run を閉じれば起きない。
- 費用は telemetry が届いた分だけなので、上限を少し超えてから止まる。位置より前の bucket は判定の 15 分前までに
  終わったものに限るので、event の時刻（agent の時計）から 14 分以内（受信側の 1 分の余裕を引いた分）に受信された
  usage は位置を捨てずに数える。
  それより遅れて保存された usage（受信側は 7 日前の event まで受け付ける。offline だった exporter の再送や、時計が
  大きく遅れた agent の分）は member の通し番号を上げるので、次の判定がその member の Run を最初から読んで数える。
  遅れた usage を受け付ける受信は、番号の行への更新が1件増える。usage の保持期間（400 日）を過ぎた分は、
  位置までの費用に入っていなければ数えなくなる。
- 費用は agent の client が OTLP で送る値で（ADR 0061）、受信側は形式・時刻・値域（1 request 10,000 USD まで）を
  確かめるが、金額の出所は確かめない。上限のある Team では、この送られた値が Work Item の受付を止める入力になる。
  有効な資格情報（`work-items:write`）を持ち続ける元担当者は、受信側が受け付ける 7 日のあいだ、自分の partition に、
  自分の過去の Run の範囲の時刻で usage を送れるので、もう担当していない Work Item にも印を付けられる。担当を外しても
  資格情報を失効させても、付いた印は消えない。書けるのは自分の partition だけなので、数えられるのは自分が動かした
  Run の範囲（終わった Run は開始から終了まで）に限られ、その費用は Run の一覧に Run ごとに出るので誰の Run かが分かる。
  manager は実効上限（Work Item に manager が決めた上限があればその上限（決定 7）、なければ Team の上限）を
  その費用より上に上げるか、Team の上限を外せば Run を再び始められる。今の担当者が自分の Run で同じことをできるのと同じ信頼で、usage の推定表示や Project 予算の
  閾値通知（ADR 0105・0119）も同じ送られた値を使うので、受け入れる。
- Work Item の Run は eventual consistency の GSI で一覧する。一覧の最初の page は最新の Run を強整合の最新 Run の行
  から補うが、それより前の Run は補わない。作られた直後の Run がまだ索引にないと、その Run の保存済みの usage は
  その判定で数えない。Work Item は active な Run を1つしか持たない（claim）ので、ある Run の次の Run の開始・再開・
  引き継ぎの判定では、その Run が最新の Run として強整合で読まれて数えられる。漏れるのは、さらにその次の Run の判定
  までに索引が追いつかなかったとき、つまり間の Run が作られてから終わるまでが索引の遅れ（ふつう 1 秒未満）に
  収まったときだけで、次の判定は索引が追いついたあとに数える。Run の連鎖は再開（`resumedFromRunId`）にしかなく、
  開始と引き継ぎの Run を強整合でたどる行はないので、届いていない telemetry と同じく、上限を少し超えうる幅として
  受け入れる。
- report のあとの判定は report の commit 後に最大 5 秒（`WORK_ITEM_AGENT_COST_REPORT_CHECK_TIMEOUT_MS`）応答を
  待たせる。MCP は 1 request を 15 秒で打ち切り、API の Lambda は 20 秒なので、report とリースの更新が保存されても
  MCP には応答が届かないことがある。保証するのは内容の方で、MCP が同じ引数と冪等キーで再送すると、report は二重に
  保存されず、Run がまだ `active` で、かつ再送した caller が今も新しい report を送れる（Work Item の今の担当者である）
  なら判定をやり直してから保存済みの応答を返す。そうでない再送は保存済みの応答だけを返す（決定 2）。担当を外れた
  元担当者が、自分の送った report の応答は受け取れても印は付けられないのは、新しい report を断られる相手に
  Work Item の受付状態を変えさせないためである。再送での判定は、最初の判定が
  付けられなかった印を付けるためのものなので残す。応答が届かないあいだも report と引き継ぎの内容は失われない。
  応答までの時間は保証しない。report の応答が判定を待つのは書き込みを含めて 5 秒まで（応答のあとに残った書き込みは
  判定の合計予算の 7 秒で待つのをやめる）だが、`authorizeReport` はその前に writer の解決と自分の Run の確認を
  読むので（`public-agent-run-service.ts`）、再送の全体が MCP の 15 秒に収まるとは限らず、
  再送がまた打ち切られることもある。印は次の開始・再開・引き継ぎの判定でも付くので、残り時間に合わせて期限を
  縮める仕組みは足さない。
- Public API の error reason が1つ増え、開始・再開・引き継ぎは費用を数えている途中に `503` を返すことがある。
  `agent-context` は追加 field なので古い MCP は無視する。
- 通知を書かない版が付けた印は、通知のないまま残る。通知は印と同じ transaction でしか書かず（決定 6）、判定は
  効いている印を読むとそこで止めて印を付け直さないので、通知を伴わない版（この版より前の版、deploy の途中で版が
  混ざっているあいだ、受信を止めずに前の版へ戻しているあいだ）が付けた印を、この版は「同じ世代・同じ実効上限の
  効いている印」（実効上限がその印の上限以下）として読み、担当者と manager には何も届かない。
  印が持つ field は「通知がまだ残っている」`announcementPending`（決定 6）で、通知を書かない版が付けた印はこれを
  持たないので未通知とは見なされない。向きを逆にして（持たない印を未通知と見なして）通知ごと置き換える手も
  取れるが、ここでは受け入れる。そうすると、通知を書かない deploy や宛先が 0 人のときに付いた印についても、
  効いている印を読む判定と一覧のたびに宛先を読み直すことになるからである。この repository はまだ一度も
  deploy しておらず、保存された印はどこにもないので、最初の deploy より前に通知のない印が作られることはなく、
  前の版へ戻す運用はそもそも支えない（次の項目）からである。通知が届かないあいだも、上限に達したことは
  決定 7 の `GET` の応答（`limited`）と agent の `cost_limit_exceeded` で分かり、manager が上限を印の上限より上げて
  費用がその新しい上限に届けば、次の判定が上限の上がった印を「新しい印」として置き換えて通知する（決定 6。
  上限を下げるだけでは印が効いたままなので通知は出ない）。
- 宛先を読めなかった印の通知は、次に効いている印を読むもの（断られる開始・再開・引き継ぎ、report のあとの
  判定、または決定 5 の `costLimitedWorkItemIds` の一覧）まで遅れる。印はその場で付くので、Work Item は
  上限に達した時点から断られ、`limited` にも
  `costLimitedWorkItemIds` にも出る（決定 6）。断るかどうかも表示も宛先の読み取りに依らなくなった代わりに、
  上限に達したことが通知だけ遅れて届く。
  一覧をやり直しの経路に入れるのは、判定だけでは通知が永久に残りうるからである。印が付いた Work Item は
  `get_next_task` が飛ばすので新しい Run の判定は来ず、Run の最後の report で印が付いたときはその Run が
  もう終わっているので report の判定も来ず、決定 7 の `GET` は読むだけなので、一時的な失敗 1 回で通知が
  届かないまま止まる。一覧は Team の印の行を
  どのみち全件読み、agent の `get_next_task` と report のたびに走るので、人が何もしなくても追いつく
  （決定 5。1 回の一覧で送るのは無作為な位置から選んだ 2 件までで、一覧の答えが決まったあとに、
  一覧を始めてから 1.5 秒までだけ待つので、一覧の latency の上限（3 秒）も答えも変わらない。早く答えが決まった一覧の応答が遅れる分、
  report の案内を1回逃しうることは受け入れる）。worker で追いかける手も取れるが、ここでは取らない。印の行を読み、
  Work Item を認可して読み直す経路がすでに `get_next_task` の側にあり、worker を足すと scheduler・
  Team ごとの走査・認可の再実装がいるからである。
  一覧に出ない Work Item（caller が Project を閲覧できないもの）の印は一覧からはやり直さないので、その印の通知は
  その Work Item を読める相手の判定まで遅れたままになる。遅れているあいだも、効いている印は `GET` の応答と
  agent の `cost_limit_exceeded` で分かる。
- 宛先を読めなかった印の通知は、manager がその印の上限より上に上限を上げると出ない。その印は効かなくなり、
  効いている印を読む判定と一覧だけが残った通知を送るからである。印が効かなくなっても `announcementPending` は行に
  残るので、manager が同じ印の上限以下へ戻すと、その時点でまた効く印の通知として届く。誰にもまだ知らせて
  いない上限到達なので、届くほうを正しいとする。上限を上げたときに行から消す手も取れるが、決定 7 の保存は
  manager の field しか書かず、印には触れない（印はそれで効かなくなる）ので、ここでは受け入れる。
- 逆に、この版の API が書いた上限到達の event を前の版の投影が読むと、宛先が決定 6 の範囲より広がりうる。前の版の
  投影はこの event type を知らず、宛先の再確認を一般の閲覧権限だけで済ませるので、認可の時点から Project の manager
  権限を失った候補にも届けてしまう（決定 6 の「少ないのは可、多いのは不可」に反する側）。API と投影
  （`CollaborationProjectionFunction`）は同じ stack（`MukurojiStack`）にあり 1 回の CDK deploy で入れ替わるが、
  投影は DynamoDB stream の consumer なので、入れ替えの途中に commit した event を前の版の投影が読む窓は残る。
  ここでは閉じない。この repository はまだ一度も deploy しておらず、前の版の投影が読む保存済みの event はない。
  上限に達するにはこの版の API が入ってから Team の上限が設定され費用が積み上がる必要があるので、最初の deploy の
  入れ替えの窓にこの event が commit されることはない。前の版へ戻す運用はそもそも支えない（下の項目）。
- manager が上限を上げた直後に、上げる前の判定の通知が届くことがある。判定は読んだ実効上限で費用を数え、印の
  transaction は行の `revision`（決定 7）も Team の Agent settings の revision も条件にしないので、数えている
  あいだに上限が上がっても、その判定は印と通知を書ける。印そのものは実効上限がその印の上限以下のときだけ効く
  （決定 4）ので、上がった上限のもとで Run は止まらず、`limited` も `costLimitedWorkItemIds` も上限に達して
  いないと答える。食い違うのは通知の文面だけである。印の条件に revision を足す手も取れるが、ここでは受け入れる。
  DynamoDB は1つの transaction で同じ行を2度扱えないので、印の行の revision は印自身の条件式に入れるほかなく、
  条件が落ちた理由（上限が上がった／すでに同じかそれ以上の印が効いている）を区別するには store の結果を増やして
  行を読み直すことになる。Team の settings の ConditionCheck を足せば 1 transaction の 100 件の枠が 1 件減り、
  `WORK_ITEM_AGENT_COST_MARK_MAX_ACTIVE_RUN_CHECKS` も下がる。そのうえでこの窓は閉じない。印の transaction が
  commit した直後に上限を上げても同じ通知が同じように残るので、縮むのは窓の幅だけだからである
  （決定 8 の「判定は fence しない」と同じ理由）。
- この ADR より前の版へ戻す運用は支えない。前の版は遅れた usage の通し番号を上げないので、この版が残した位置より
  前（位置が読み終えた bucket と key までの行）に usage を保存でき、また進めたあとの判定はその分を数え落とす。
  前の版は上限そのものを判定しないので戻しているあいだ Run は上限に関わらず始まり、前の版が Agent settings を保存すると
  全体の置き換えで `workItemCostLimitMicroUsd` が消える。どうしても戻すなら、切り替える前に Team の `acceptNewRuns` を
  切って受付を止め、また進めたあとで受付を再開する前に Team partition の `work-item-cost-read#` 行（位置）を消して
  すべての Run を最初から読ませ、Team の上限が残っているか確かめて、消えていれば入れ直す。
  receipt の `<export ID>#<区切りの番号>` も、区切りが 99 bucket から 98 bucket に変わって意味が変わるので、
  receipt の TTL（8 日）のあいだに版をまたいで再送された export は、同じ bucket を二重に足すか飛ばすことがある。
  食い違いが起きないと言えるのは最初の導入のときだけである。この repository はまだ一度も deploy していないので、
  99 bucket で区切った receipt はどこにも保存されておらず、入れる版がそうした receipt を読むことはありえない。
  いったんこの版を deploy したあとで前の版へ戻すなら、`acceptNewRuns` を切るだけでは足りない。それが止めるのは
  Run の開始・再開・引き継ぎだけで、usage の受信（`POST /api/v1/agent-telemetry/v1/logs`）は `work-items:write` を
  持つ member から受け付け続け、offline だった exporter の再送も止まらないからである。受信そのものを止める手段は
  2つある。範囲が狭いのは Software factory の module を落とすことで（CDK context の
  `mukuroji:softwareFactory=false`）、そのとき `/api/v1/agent-telemetry/*` は認証の前に
  `503 SoftwareFactoryNotDeployed` を返すので、exporter が再送しても usage も receipt も保存されない
  （`software-factory-middleware.ts`）。API の Lambda の `SOFTWARE_FACTORY=disabled` を手で書き換えても、次の
  CDK deploy が context から書き戻すので、前の版への切り替えとこの版へ戻す deploy のどちらでも context を
  false のままにする。`mukuroji:agentAnalytics` を有効にした環境では Software factory を落とすと synth が失敗し、
  agent analytics も外すと Firehose・Glue・Athena の resource が消えて分析用の bucket（RETAIN）が残り、戻しても
  新しい bucket になる。その場合はもう1つの手段、runtime control（ADR 0034）の `read-only` か `disabled` を使う。
  これは受信を含む POST を `503`（`Retry-After`）で断り、版の deploy に関係なく保たれるが、ほかの書き込みも
  すべて止める。telemetry の受信だけを止める switch はなく、資格情報の失効は上限のある Team の member 全員分を
  失効させないかぎり再送を止めない。どちらの手段でも Factory の開始・再開・引き継ぎは使えないので、切り戻しは
  環境を止めて行う作業になる。
  順序は、受信を止める → 前の版へ切り替える → 前の版のあいだも受信は止めたままにする → この版へ戻す →
  そのあとで受信を再開する、である。この版が書いた receipt が TTL（8 日）で消えるのを待つ必要はない。
  受信を止めているあいだ前の版は receipt を1件も読み書きしないので、前の版がこの版の 98 bucket の区切りの
  receipt を読むことはなく、受信を再開したあとこの版が読むのは自分が書いた receipt だけだからである。
  前の版のあいだに受信を戻すと、前の版が 99 bucket の区切りで receipt を書き、この版へ戻したあとの再送が
  その receipt を読むので、同じ bucket を二重に足すか飛ばす。受信を止めたままにできないなら戻さない。
  受信を止めているあいだに exporter が再送をあきらめた usage と、受信を再開した時点で event の時刻が 7 日より
  古くなった usage は戻らない（受信側が断る）。その分だけ費用の推定と上限は少なく数えるので、止めている時間は
  短くする。同じ入口は Run の活動の記録（ツールの結果・判断・依頼の event、ADR 0118 の分析の event）も受けるので、
  止めているあいだに再送をあきらめられた event は、上限のない Team の分も含めて戻らず、その期間の活動の集計と
  分析は欠ける。費用の分だけを止める switch はなく、receipt の食い違いを避けるにはこの入口ごと
  止めるしかない。切り戻しは例外的な運用なので、費用と活動の記録のこの取りこぼしは受け入れる。
  区切りの件数を将来また変えるときは、receipt の key に件数を持たせても足りない。相手の版は件数を持たない（または
  別の件数の）key を書くので、版をまたぐ再送は共通の receipt を1つも見つけられず、全 bucket を足し直して丸ごと
  二重に数えることになる。件数を変えるなら、receipt の TTL（8 日）のあいだ版をまたぐ再送が起きないようにする
  （切り替えの前に受付を止め、8 日のあいだ両方の版を並べない）か、receipt の単位を bucket ごとにするなど
  「何を受け取ったか」の記録そのものを変える。`usageBucketsPerTransaction` の定義にこの条件を書いておく。
- Work Item の上限の保存の receipt（`work-item-cost-limit-mutation#`）に世代を足したが、schema version は 1 のままにする。
  世代のない receipt の再送は整合性の誤りになるが、まだどこにも deploy していないので、そうした receipt は存在しない。
  この変更の Web と API は一緒に deploy する。この contract を持たない API に Web をつなぐ運用も、この変更をまたいで API を
  切り戻す運用も支えず、互換のための処理は足さない。版が食い違うあいだ、上限の表示と保存は版がそろうまで失敗するが、
  誤った Work Item に保存されることはない。切り戻し中に前の版の API が書いた receipt には世代がないので、この版へ戻しても
  その保存の結果は確かめられない（保存された上限と監査ログは残る）。
- 結果の分からない保存の request と key は、画面を閉じるか再読み込みすると失われる（決定 7）。`GET` は key を返さない
  ので、開き直した画面では自分の保存が commit したかを確かめられない。manager は表示された上限を見て、必要なら編集し
  直す。監査ログを見られる人は `work-item-cost-limit.updated` の event で、保存されたか、誰がどう変えたかを確かめられる。
  commit した上限も event も失われず、続けて編集しても `revision` の CAS が黙った上書きを防ぐ。request と key を browser に
  残せば確認を続けられるが、残した request の期限・破棄・別の利用者や tab との共有を決めることになり、まれな場合の
  ために見合わないので、受け入れる。
- 送り直しへの `409` が示すのは、答えた時点でその key の保存が commit していないことである。最初の送信がまだ処理中だと、
  そのあとに commit しうる。たとえば次の場合である。1つは、断る根拠になった状態がその処理のあいだに元へ戻る場合である
  （archive した Team・Project の復元、消した Team の上限の入れ直しなど）。もう1つは、送り直しが transaction の
  ConditionCheck で断られたが、保存はまだ許される値への変更で、まだその行を読んでいない最初の送信が変わったあとの値を
  読んで通る場合である。たとえば、別の manager が関係のない Agent settings の値を保存したとき、呼び出した人の member の
  version や Enterprise の権限の revision が権限を保ったまま上がったとき、タスクが Team の別の Project へ移り（Project
  から外れる・入るを含む）呼び出した人が移った先でも manager のままのときで、これらはほかの操作が1つ重なるだけで
  起きる。どれも、最初の送信が API の Lambda の timeout（20 秒）で終わるまでのあいだに限られる。保存された上限は監査ログに残り、続く編集は
  `revision` の CAS が守る。閉じるには断った key を記録する書き込みが要るので、受け入れる。
- Web から GitHub Actions へ Work Item を渡す dispatch（ADR 0147）は Run を始めないので、この判定を通らない。
  dispatch は上限に達した Work Item でも workflow を起動し、agent の `start_task` がこの判定で `409` を受ける。
  上限は守られるが、workflow の起動と Actions の実行時間はむだになり、member は失敗を workflow の結果で知る。
  dispatch を断るには dispatch を断る理由の contract に値を足し、dispatch の commit に印の行の確認を加える
  必要があり、ADR 0147 の判断に関わるので、この ADR では扱わない。
- 更新する文書: `docs/software-factory.md`、`docs/coding-agent-mcp.md`、`docs/notifications.md`、
  `docs/guide/coding-agent.md`、`docs/guide/admin.md`、`CHANGELOG.md`（`## [Unreleased]`）、`contracts/openapi/public-api-v1.json`。
