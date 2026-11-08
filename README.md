# ScreenCopy · P2P 屏幕共享

[![CI](https://github.com/ohto-ai/screen-copy/actions/workflows/ci.yml/badge.svg)](https://github.com/ohto-ai/screen-copy/actions/workflows/ci.yml)
[![Deploy](https://github.com/ohto-ai/screen-copy/actions/workflows/deploy.yml/badge.svg)](https://github.com/ohto-ai/screen-copy/actions/workflows/deploy.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-green.svg)](LICENSE)

> 两台电脑（不限局域网）之间直连屏幕共享：**画面点对点传输，服务器不转发任何媒体数据**。

**在线体验：<https://live.ohtoai.top>** · 免安装，浏览器打开即用

| 落地页 | 共享端 | 观看端 |
|---|---|---|
| ![落地页](docs/screenshots/landing.png) | ![共享端](docs/screenshots/host.png) | ![观看端](docs/screenshots/viewer.png) |

观看端右下角实时显示连接路径（`内网/本机 ↔ 公网打洞`）、码率、RTT 与分辨率/帧率，方便确认媒体确实走的是 P2P 直连。

部署在 Cloudflare 上，只需一个 Worker：

- **静态页面**：共享端 / 观看端界面
- **Durable Object 房间信令**：只转发 SDP offer/answer 和 ICE 候选（每次连接约几 KB），WebRTC 连接建立后就完全闲置
- **STUN**：`stun.cloudflare.com:3478`（公共免费，仅用于探测公网地址）
- **媒体流**：浏览器 `getDisplayMedia` 采集 → WebRTC 打洞后 P2P 直传，全程 DTLS-SRTP 加密

## 本地开发

```bash
npm install
npm run dev          # http://localhost:8787
```

测试连通性无需真实共享屏幕：打开 `http://localhost:8787/?demo=1`，勾选"演示模式"后开始共享，
它发送一个测试动画画面，用于验证信令与 P2P 链路。

## 部署到 Cloudflare

```bash
npx wrangler login   # 浏览器授权一次
npm run deploy       # 部署为 Worker
```

当前已部署并绑定自定义域名：**https://live.ohtoai.top**（配置见 `wrangler.toml` 的 `routes`，
换成别的子域名改一行重新 `npm run deploy` 即可）。绑定自定义域名后 `*.workers.dev` 地址会自动停用。

> 国内网络访问 `*.workers.dev` 通常不稳定，自定义域名（走 Cloudflare CDN）更可靠。

## 项目结构

```
screen_copy/
├─ src/worker.js               # Worker：静态托管 + RoomDO 房间信令
├─ public/index.html           # 共享端 / 观看端单页应用（含演示模式）
├─ wrangler.toml               # Cloudflare Workers 配置（DO 绑定 / assets / 自定义域名）
└─ .github/workflows/
   ├─ ci.yml                   # push/PR 时干跑构建校验
   └─ deploy.yml               # push 到 main 时自动部署（需配置 secrets）
```

## GitHub Actions 自动部署（可选）

推送代码到 Cloudflare 也可以交给 CI：在仓库
**Settings → Secrets and variables → Actions** 添加：

| Secret | 说明 |
|---|---|
| `CLOUDFLARE_API_TOKEN` | 使用权限模板 "Edit Cloudflare Workers" 创建的 API Token |
| `CLOUDFLARE_ACCOUNT_ID` | Cloudflare Dashboard 首页右侧的账号 ID |

未配置时 Deploy 工作流会自动跳过，不影响 CI，可继续用本地 `npx wrangler deploy`。

## 使用

1. **共享端**：打开网站 → 开始共享 → 选择屏幕 → 复制观看链接发给对方
2. **观看端**：点开链接即看（或手动输入房间码）；支持**多人同时观看**（上限 8 人，每人独立连接，互不影响）
3. 共享端标签页意外刷新后，页面会出现**「恢复共享」**按钮——同房间码继续，观看端自动重连

### 管理员控制台（可选）

打开 **`/admin`**（如 `https://live.ohtoai.top/admin`），用管理员密码登录后可以：

- 查看当前所有活跃房间（房间码、观看人数、活跃时间）
- **隐身加入**任意房间观看——不显示在共享端界面、不计入观看人数与上限

启用方式：`npx wrangler secret put ADMIN_PASSWORD` 设置密码（未设置时 `/admin` 登录功能关闭）。
登录令牌 1 小时有效，仅存于页面内存。

**画质调节**：共享端可选「高清 / 均衡 / 流畅」，共享过程中也能即时切换。
- 高清（默认）：提高码率上限至 6 Mbps + 保分辨率降帧率（`degradationPreference: maintain-framerate`）+ `contentHint: detail`，文字最锐利
- 流畅：降低码率，弱网下更稳定
- 注意：画质档位影响的是编码策略；共享端真实采集不受后台标签限流影响，可放心把窗口切到后台。

## 连接失败排查

观看端状态栏会显示连接路径，`媒体统计` 徽标里的字样含义：

| 显示 | 含义 |
|---|---|
| 内网/本机 ↔ 内网/本机 | 同一局域网，host 候选直连 |
| 公网打洞 ↔ 公网打洞 | 跨网打洞成功（srflx 候选），最常见路径 |
| 公网打洞 ↔ 中继 | 经 TURN 中继（本项目未配置 TURN，不会出现） |

打洞失败（`P2P 连接失败`）最常见原因：

1. **双方都处于对称型 NAT / CGNAT**（移动宽带、公司网络常见）——约占 10–15%。
   最快的验证方法：一方换网络（如手机热点）再试。
2. **本机代理的 TUN 模式接管了 UDP**——表现为 ICE 一直卡在 checking 后失败，
   关闭 TUN 模式或把 UDP 设为直连。
3. 公共 STUN 不可达——可在 `public/index.html` 的 `iceConfig` 里更换 STUN 服务器。

## TURN 中继兜底（可选，推荐开启）

打不通洞的会话需要经 TURN 服务器中继才能 100% 连通。本项目内置
[Cloudflare Realtime TURN](https://developers.cloudflare.com/realtime/turn/)（原 Calls TURN，
免费 1TB 中继流量/月；只有打洞失败的会话才走中继，能直连的仍然 P2P）：

1. Dashboard → **Realtime → TURN** → 创建 Key（如 `live-turn`），得到 **Turn 令牌 ID** 和 **API Token**
2. 把令牌 ID 写入 `wrangler.toml` 的 `[vars]`：
   ```toml
   [vars]
   TURN_KEY_ID = "你的令牌ID"
   ```
3. 本地运行 `npx wrangler secret put TURN_KEY_API_TOKEN`，粘贴 API Token
4. `git push`（自动部署）——观看端统计中出现"中继"字样即表示该会话走了兜底

原理：Worker 的 `/turn-creds` 调用 Cloudflare 官方 API 签发**临时凭证**（API Token 保存在
Worker Secret，不下发浏览器），客户端凭此连接 `turn.cloudflare.com`（anycast 就近接入）。
未配置时自动退回纯 STUN 模式。凭证 6 小时有效，不影响已建立的连接。

## 技术要点

- 非 trickle ICE：ICE 候选收集完成后一次性交换 SDP，信令只需一来一回，抗弱网。
  3 秒兜底：收集未完成时也会发送已收集到的部分候选。
- 演示模式：`canvas.captureStream()` 代替 `getDisplayMedia`，用于无屏幕采集环境下验证全链路。
- 关键实现细节：发送 SDP 必须在发送那一刻读取 `pc.localDescription`
  （候选是收集过程中逐个填入的，提前捕获的快照里没有候选——详见 `public/index.html` 中的注释）。

## 后续可扩展

功能完善计划（多观看端、房间口令、远程控制等）见 **[ROADMAP.md](ROADMAP.md)**。

## 协议

[MIT](LICENSE)
