# Arena Clash — 連線架構（已實作）

- 遊戲類型：即時動作四人亂鬥（血量制、零擊退）
- 後端：Node.js + **Socket.IO v4**（`server-socketio.js`，2026-12-25 最終選型：rooms/ack/自動重連/connection state recovery 官方內置；raw ws 零依賴版 `server-authoritative.js` 保留做後備，遊戲邏輯共用）
- 前端：HTML5 Canvas

## 房間狀態機（server-authoritative.js）
```
        join(第1人)          start(seat0, ≥2真人或開AI補位)
  (冇房) ───────► lobby ─────────────────────► fight
                  ▲  │                            │
                  │  │ join/left → roster廣播      │ 得返1人存活 / 99秒到 / 真人唔夠
                  │  ▼                            ▼
                  └────────── over ◄──────────────┘
                     start(seat0) 可即刻再開一局
```
- lobby：等真人，roster 廣播名單同 hostSeat（最細 seat 做 Host）
- fight：server 60Hz 模擬、20Hz 廣播 state；client 只傳輸入
- over：廣播 winner；Host 撳 start／R 重開

## 斷線重連（保留席位）
- 對戰中斷線：席位保留 **20 秒**，角色企定唔郁；新人入房唔會攞到呢個位
- 20 秒內用返自己 playerId（client 存喺 sessionStorage）入同一房 → 即刻攞返席位
- 過時：角色出局；真人唔夠 2 個（又冇 AI 補位）→ 成局結束
- lobby 斷線：即刻刪位，roster 更新；Host 走咗由最細 seat 自動接任

## 前端同步三件套（Cinevva 寫法，已實作＋實測）
- **快照插值 buffer**：保留最近 10 份 state，畫面渲染「而家 − 100ms」嗰一刻，喺前後兩份快照之間插值（實測：對手喺 600→700 兩份快照中間，畫面出 650，唔係跳到 700）
- **Client prediction + server reconcile**：自己角色即刻用本地物理行先（唔等 server）；每份輸入有 seq 序號、20Hz 發送；server 喺 state 回報每位玩家已處理到嘅 seq（sq），client 收到快照就重置去 server 位置，再重播未確認嘅輸入（實測：server 喺 x=200 ack 到 seq 2，未 ack 嘅 2 份右行輸入重播後去到 228；全 ack 就完全跟 server）
- **GameConnection 指數退避重連**：斷線自動重連 1s→2s→4s→…上限 30s；配合 server 席位保留 20 秒＋playerId，返嚟攞返位
- **Ping 顯示**：每 2 秒 ping/pong，畫面顯示延遲 ms
- 自己角色以外嘅玩家唔做 prediction（只插值）；攻擊/血量/勝負永遠以 server 快照為準

## 防作弊（基本）
- client 永遠傳唔到位置/血量：server 只接受 6 個輸入欄位（0/1），其餘訊息一律唔理
- 攻擊冷卻、硬直、MP、勝負全部 server 計；單訊息大小上限＋每連線每秒訊息上限

## 點行
```
node server-authoritative.js        # http://localhost:8080（頁面+WS同port）
```
測試：tests/auth-test.js（多客戶端同步）、tests/hold-expiry-test.js（席位保留/過期）、tests/wstest.js（舊中繼版）
