## 概要
- GitHub への要求に時間の上限が無く、応答が無いと 1 回で約 5 分待つ。その間、そのプロジェクトの処理が止まる
- 端末のウィンドウを閉じる（SIGHUP）と、`snpa start` と sandbox が後始末をせずに終わる

## やること
- orchestrator の GitHub への要求に、30 秒の上限を付ける。切れたら、今の取得の失敗と同じ扱いにする
- `snpa start` と sandbox の CLI で、SIGHUP を SIGINT / SIGTERM と同じに扱う

## 完了の条件
- 応答しないサーバーに対して、上限で失敗し、次の機会にやり直す
- SIGHUP で、sandbox を止めてから終わる。コンテナが残らない
- `docs/orchestrator.md` に書く
