# 我们的树 · 一起把它养大

一个以「两个人共同照顾一棵树」为主题的轻量网页小游戏。原生 HTML/CSS/JavaScript，无前端构建步骤；新增零依赖 Node.js 服务端，支持**真实双人实时协作**与手机端使用。

## 功能

- 成长养成：7 个生长阶段、水分/养分/虫害、离线成长结算、程序化 SVG 树与 Canvas 粒子特效。
- 真实双人协作：创建房间获得 6 位房间码，另一人通过房间码或邀请链接加入；动作由服务端权威结算，双方状态与在线状态通过 SSE 实时同步。
- 双人规则：每人一个席位（最多 2 人）；120 秒内轮流照料可获得 +22 接力成长；同一次操作支持幂等重试，防止重复结算。
- 持久化：房间状态保存在 `data/rooms.json`（已加入 `.gitignore`），服务重启后继续恢复；个人身份令牌保存在浏览器 `localStorage`。
- 本机模式：直接打开 `index.html` 或点击“先在本机体验”时，仍使用 `localStorage` 离线运行。
- 手机端适配：`100dvh` 布局、底部抽屉式记录/设置、三列工具按钮、44px 级触控目标、安全区适配、输入框 16px 防缩放、放大的虫子点击热区、分享邀请链接（支持 `navigator.share`）。
- 可访问性：弹层 `inert`/焦点管理、Esc 关闭、键盘捕捉小虫、`prefers-reduced-motion` 降级。

## 启动

环境要求：Node.js 18 及以上（开发验证使用 Node.js 24）。

```bash
npm start
# 或
node server.js
```

默认监听 `0.0.0.0:3000`，启动后会打印：

- 本机访问：`http://localhost:3000`
- 手机访问：同一 Wi-Fi 下的 `http://<局域网 IP>:3000`

可用环境变量：

```bash
PORT=8080 HOST=0.0.0.0 node server.js
```

### 手机访问

1. 电脑与手机连接同一个 Wi-Fi。
2. 启动服务后，在手机浏览器打开终端打印的局域网地址。
3. 若无法访问，检查系统防火墙是否允许 Node.js 入站连接（Windows 首次启动通常会弹窗询问）。

### 两个人怎么一起养

1. 第一个人打开页面，点击「创建我们的树」，页面顶部会出现 6 位房间码。
2. 点击顶部房间码可再次打开邀请面板，复制房间码或邀请链接发给对方。
3. 第二个人打开邀请链接（或输入房间码）点击「加入」，双方即可实时看到同一棵树和彼此的在线状态。
4. 双人模式下每个人只能修改自己的名字；「重新种一棵树」会同时重置两个人的共享进度。
5. 设置里可以随时「离开双人房间，回到本机」。

房间在 120 天无活动后会被自动清理；所有房间最多保留 20000 个（超出时创建会返回服务繁忙）。

## 测试

```bash
npm test
# 等价于
node --test tests/**/*.test.cjs
```

- `tests/interaction.test.cjs`：本地模式交互、存档修复、延迟结算、移动端抽屉、弹层可访问性，以及**真实服务端 + 前端脚本**的双人端到端联机测试。
- `tests/server.test.cjs`：房间创建/加入上限、令牌鉴权、权威动作与幂等去重、接力奖励、SSE 实时同步、持久化重启恢复、时间成长与离线虫害结算、静态页面服务。

## 目录结构

```text
.
├── index.html                  # 单页应用（样式、结构、客户端逻辑）
├── server.js                   # 零依赖 Node HTTP 服务（API + SSE + 持久化）
├── package.json                # start / test 脚本
├── tests/
│   ├── interaction.test.cjs    # 前端逻辑与端到端联机测试
│   └── server.test.cjs         # 服务端测试
├── data/                       # 运行时房间存档（自动创建，已 gitignore）
└── README.md
```

## 服务端接口

除 `POST /api/rooms` 与 `POST /api/rooms/:id/join` 外，其余接口需要携带成员令牌：`Authorization: Bearer <token>`。

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| `GET` | `/` | 返回页面 |
| `GET` | `/api/health` | 健康检查 |
| `POST` | `/api/rooms` | 创建双人房间，返回 `roomId`、`token`、`role`、`state` |
| `POST` | `/api/rooms/:id/join` | 加入第二个席位，返回 `token`、`role`、`state` |
| `GET` | `/api/rooms/:id/state` | 拉取最新状态与在线状态 |
| `GET` | `/api/rooms/:id/events?token=...` | SSE 事件流：`state`、`presence` |
| `POST` | `/api/rooms/:id/actions` | 提交照料动作 `{ type, actionId, pestSlot? }` |
| `POST` | `/api/rooms/:id/name` | 修改自己的名字 `{ name }` |
| `POST` | `/api/rooms/:id/reset` | 重置共享树（保留双方名字） |

SSE 事件格式：

- `state`：`{ state, version }`
- `presence`：`{ online: [boolean, boolean] }`

## 部署说明

- 服务端无第三方依赖，可直接用 `node server.js` 运行，或交给 systemd/pm2 守护。
- 公网部署建议放在 HTTPS 反向代理（如 Caddy / Nginx）之后。SSE 需要关闭代理缓冲（服务端已返回 `X-Accel-Buffering: no`）。
- 成员令牌在 SSE 中以查询参数传递，HTTPS 可避免明文传输；不要把 `data/rooms.json` 提交到版本库或公开提供下载。
- `data/rooms.json` 为全量 JSON 持久化，适合该轻量场景；如需大规模或多实例部署，可替换为 SQLite/Redis 并共享房间状态。
