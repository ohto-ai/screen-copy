# ScreenCopy · P2P 屏幕共享

[![CI](https://github.com/ohto-ai/screen-copy/actions/workflows/ci.yml/badge.svg)](https://github.com/ohto-ai/screen-copy/actions/workflows/ci.yml)
[![Deploy](https://github.com/ohto-ai/screen-copy/actions/workflows/deploy.yml/badge.svg)](https://github.com/ohto-ai/screen-copy/actions/workflows/deploy.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-green.svg)](LICENSE)

> 两台电脑（不限局域网）之间直连屏幕共享：**画面点对点传输，服务器不转发任何媒体数据**（管理员房间列表的封面缩略图除外，见「管理员控制台」）。

**在线体验：<https://live.ohtoai.top>** · 免安装，浏览器打开即用

同一份代码、同一个 Worker 还部署了 **<https://remote.ohtoai.top>**：1 对 1 远程协助，
支持双向语音与“经被控端明确允许后”的键鼠控制。两个域名是**相互独立的 origin**，
权限、localStorage、Service Worker 天然隔离；直播域名保持纯单向，不会请求麦克风或控制权限。
键鼠注入需要被控端安装桌面端（见 [`desktop/`](desktop/)），纯浏览器仍可共享屏幕和双向语音。

| 落地页 | 共享端 | 观看端 | 管理台 |
|---|---|---|---|
| ![落地页](docs/screenshots/landing.png) | ![共享端](docs/screenshots/host.png) | ![观看端](docs/screenshots/viewer.png) | ![管理台](docs/screenshots/admin.png) |

> 截图抓拍自一次本地实测：共享端共享的是 VS Code 真实窗口（非演示模式），观看端与管理台为同一会话的实时画面，连接详情里的指标都是当时采集到的真实数值。

右下角常驻「连接详情」面板：ICE 候选路径/协议（`内网/本机 ↔ 公网打洞`）、RTT、丢包、抖动、码率、分辨率/帧率与协商到的音视频编解码器，方便确认媒体确实走的是 P2P 直连（窄屏默认折叠）。

支持画质自动挡（按丢包/RTT 自适应）、AV1 编码优先、多观看端、录制（AV1 → VP9 → VP8）、全屏/画中画、观看端音量滑杆/静音、共享中增删系统音频、自定义房间码、中英双语界面、移动端横屏提示，并可安装为 PWA 独立窗口应用。

部署在 Cloudflare 上，只需一个 Worker：

- **静态页面**：共享端 / 观看端界面
- **Durable Object 房间信令**：只转发 SDP offer/answer 和 ICE 候选（每次连接约几 KB），WebRTC 连接建立后就完全闲置
- **STUN**：`stun.cloudflare.com:3478`（公共免费，仅用于探测公网地址）
- **媒体流**：浏览器 `getDisplayMedia` 采集 → WebRTC 打洞后 P2P 直传，全程 DTLS-SRTP 加密

## 本地开发

```bash
npm install
npm test            # 信令仿真测试（RoomDO / DirectoryDO / 入口路由，无需真实 Workers 运行时）
npm run dev          # http://localhost:8787
```

测试连通性无需真实共享屏幕：打开 `http://localhost:8787/?demo=1`，勾选"演示模式"后开始共享，
它发送一个测试动画画面，用于验证信令与 P2P 链路。

本地调试远程协助：打开 `http://localhost:8787/?mode=remote`（只在 localhost 生效）会进入
控制端 / 下载页；要调试被控端，另开终端运行 `npm run desktop:dev`，桌面端会把窗口指向
同一个 dev server。生成的协助链接会自动带 `mode=remote`。

## 部署到 Cloudflare

```bash
npx wrangler login   # 浏览器授权一次
npm run deploy       # 部署为 Worker（predeploy 会先生成 PWA 图标）
```

当前已部署并绑定两个自定义域名：**https://live.ohtoai.top**（直播）与
**https://remote.ohtoai.top**（远程协助），配置见 `wrangler.toml` 的 `routes`。
两条路由指向**同一个 Worker、同一份代码**，一次 `npm run deploy` 同时生效；
Cloudflare 会按 hostname 自动创建/续期证书。绑定自定义域名后 `*.workers.dev` 地址会自动停用。

> 国内网络访问 `*.workers.dev` 通常不稳定，自定义域名（走 Cloudflare CDN）更可靠。

## 项目结构

```
screen_copy/
├─ src/worker.js               # Worker：静态托管 + RoomDO 信令 + TURN 凭证/用量（live / remote 双模式）
├─ public/index.html           # 单页应用（直播共享端 / 观看端 / 远程协助 / 管理面板）
├─ public/manifest.webmanifest # PWA 清单（仅直播域名注册 Service Worker）
├─ public/sw.js                # Service Worker（离线外壳，API 不缓存）
├─ public/icon.svg             # 矢量图标
├─ desktop/                    # 被控端 Tauri 桌面端（Windows 键鼠注入，可选安装）
│  ├─ src-tauri/               # Rust：原生确认框 + SendInput 注入
│  └─ web-shell/               # Tauri 构建期占位页面
├─ scripts/gen-icons.mjs       # 生成 PWA PNG 图标（Worker 在缺失时可运行时兜底）
├─ tests/signaling.test.mjs    # 信令仿真测试（含 live / remote 隔离与容量）
├─ wrangler.toml               # Cloudflare Workers 配置（DO 绑定 / assets / 两个自定义域名）
└─ .github/workflows/
   ├─ ci.yml                   # push/PR 时干跑构建 + 信令仿真测试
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

**桌面端构建与发布**：`.github/workflows/desktop.yml` 会在 `desktop/**` 变化时用
`windows-latest` 构建 MSI / NSIS，并把固定文件名的安装包覆盖上传到 `desktop-latest`
滚动 Release。它使用仓库内置的 `GITHUB_TOKEN`（需要 workflow 的 `contents: write`），
不需要额外 secrets；网页上的下载按钮直接指向该 Release 的固定资源名。

## 使用

1. **共享端**：打开网站 → 开始共享 → 选择屏幕 → 复制观看链接发给对方
2. **观看端**：点开链接即看（或手动输入房间码）；支持**多人同时观看**（上限 8 人，每人独立连接，互不影响）
3. 共享端标签页意外刷新后，页面会出现**「恢复共享」**按钮——同房间码继续，观看端自动重连
4. **共享中调整声音**：共享端工具栏「系统音频」可在共享过程中开启/关闭音频（开启时需在系统选择器中再次确认共享来源；音频通过预建音轨替换，观看端不重连），观看端开启声音后有音量滑杆与一键静音
5. **自定义房间码**：开始共享前可填 4-32 位易记房间码（留空自动生成）；房间码不区分大小写，建议同时设置口令
6. **中英切换**：右上角 `EN / 中文` 按钮切换界面语言，选择记忆在本机
7. **安装为应用**：Chrome/Edge 地址栏右侧（或页面右上角「安装应用」）可安装为独立窗口应用；iOS Safari 用「添加到主屏幕」。安装后离线也能打开界面外壳

### 远程协助（remote.ohtoai.top）

直播域名保持**纯单向**；需要通话或控制时使用协助域名。两者房间码、目录、配额统计完全隔离。

1. **被控端**：在 <https://remote.ohtoai.top> 下载 Windows 桌面端 → 打开应用 → 开始远程协助 →
   **选择“整个屏幕”**（可选系统音频）→ 把协助链接发给对方
2. **控制端**：打开链接即可看画面；点「开麦」双方可通话；点「请求控制」后，被控端会看到确认框
3. **被控端确认**：网页弹窗 + 操作系统原生确认框（30 分钟有效）。允许后控制端可操作键鼠；按 `Esc` 或点「断开控制」立即收回
4. **角色分工**：网页端只做控制端，**不提供浏览器被控/创建协助**；被控端必须使用桌面端。
   这样从入口就避免“浏览器共享了但无法被控”的无效会话
5. 协助会话**不会**出现在管理员房间列表、不上传封面、不允许管理员隐身加入
6. **共享端鉴权**：首次共享时浏览器生成 host 密钥并按房间码保存在本机，之后所有
   `role=host` 的信令连接必须出示（直播与协助均生效），防止知道房间码的人顶替共享端
7. **桌面端分发**：源码见 [`desktop/README.md`](desktop/README.md)；GitHub Actions 会自动构建
   MSI / NSIS 并覆盖到滚动 Release，网页下载按钮固定指向
   `releases/download/desktop-latest/ScreenCopyRemoteAgent_x64-setup.exe`（或 `.msi`）

> 键鼠控制的原生能力在 `desktop/`（Tauri + Windows SendInput）。控制事件走该会话已有的
> DataChannel（可靠通道传点击/按键，不可靠通道传鼠标移动），不经过信令服务器。
> **协助模式只允许“整个屏幕”**：浏览器选择器仍会列出窗口/标签页，但页面会在拿到轨道后
> 校验 `displaySurface`，不是整屏就停止采集并提示重选，避免坐标空间不一致导致误操作。
>
> **通话回声提示**：如果同时共享系统音频又外放对方语音，共享端的系统音频采集可能把
> 对方声音再传回去形成回授。建议戴耳机，或只开麦克风、不勾选系统音频。

### 管理员控制台（可选）

打开 **`/admin`**（如 `https://live.ohtoai.top/admin`），用 **ohtoai SSO** 或管理员密码登录后可以：

- 查看当前所有活跃房间（房间码、观看人数、活跃时间、**画面封面缩略图**）
- **隐身加入**任意房间观看——不显示在共享端界面、不计入观看人数与上限
- 查看本月 TURN 中继用量与 1TB 免费额度剩余（需配置 `CF_ACCOUNT_ID` / `CF_ANALYTICS_TOKEN`，见下文）

> 封面缩略图为 320×180 JPEG，由共享端每 60 秒截取一张有效帧（自动跳过黑屏/纯色），
> 暂存于房间目录 DO，**仅供管理员列表展示，不转发给观看端**；房间失效后自动清理。

**ohtoai SSO（推荐）**：`wrangler.toml` 的 `[vars]` 已配置 `SSO_ISSUER` / `SSO_CLIENT_ID` /
`SSO_REDIRECT_URI`，`[[services]]` 把 `SSO_AUTH` 绑定到同账号的 `sso-auth` Worker。部署前再设置三个
secret（不要写进仓库）：

```bash
npx wrangler secret put SSO_CLIENT_SECRET
npx wrangler secret put SSO_INTERNAL_SECRET
npx wrangler secret put SSO_STATE_SECRET
```

已注册的回调地址为 `https://live.ohtoai.top/api/sso/callback`。登录成功后 Worker 写入
HttpOnly 的 `screen_admin` 签名会话 Cookie（HMAC-SHA256，到期时间与 SSO 会话一致，SameSite=Lax，HTTPS 下带 Secure）；
`/admin/rooms`、`/admin/turn-usage` 和管理员 WebSocket 同时接受该 Cookie 或原来的 `?token=`。
页面会先请求 `/api/sso/status`，已登录则直接显示房间列表，且不会把哨兵值当令牌发给 API/WebSocket。
SSO 路由只在直播域名可用；`remote.ohtoai.top` 的 `/admin/*` 与 `/api/sso/*` 一律 404。

本地开发把同一组变量写入 `.dev.vars`（不提交）：`SSO_REDIRECT_URI=http://127.0.0.1:8798/api/sso/callback`；
`SSO_ALLOW_PUBLIC_FALLBACK=true` 让本地 Service Binding 不可用时直连公网 issuer。

**密码兜底**：`npx wrangler secret put ADMIN_PASSWORD` 设置密码后仍可用原来的登录框
（未设置时仅 SSO 登录可用）。密码登录令牌 1 小时有效，仅存于页面内存；「退出登录」会同时
清除记住的密码与 SSO Cookie。

**画质调节**：共享端可选「自动 / 高清 / 均衡 / 流畅」，共享过程中也能即时切换。
- **自动（默认）**：共享端每 2 秒采样所有观看端的丢包率与 RTT（取最差者），连续变差自动逐级降档；稳定约 16 秒后逐级回升。带滞回与冷却，避免档位抖动。状态栏会显示当前自动档位与实时指标
- 高清：提高码率上限至 6 Mbps + 保分辨率降帧率（`degradationPreference: maintain-framerate`）+ `contentHint: detail`，文字最锐利
- 流畅：降低码率，弱网下更稳定
- 单独选某一档即退出自动挡（选择会记在本机 localStorage）
- 注意：画质档位影响的是编码策略；共享端真实采集不受后台标签限流影响，可放心把窗口切到后台。

## 连接失败排查

观看端右下角「连接详情」面板会显示连接路径，路径里的字样含义：

| 显示 | 含义 |
|---|---|
| 内网/本机 ↔ 内网/本机 | 同一局域网，host 候选直连 |
| 公网打洞 ↔ 公网打洞 | 跨网打洞成功（srflx 候选），最常见路径 |
| 公网打洞 ↔ 中继 | 打洞失败，经 TURN 中继（需配置 TURN，见下文） |

打洞失败（`P2P 连接失败`）最常见原因：

1. **双方都处于对称型 NAT / CGNAT**（移动宽带、公司网络常见）——约占 10–15%。
   最快的验证方法：一方换网络（如手机热点）再试。
2. **本机代理的 TUN 模式接管了 UDP**——表现为 ICE 一直卡在 checking 后失败，
   关闭 TUN 模式或把 UDP 设为直连。
3. 公共 STUN 不可达——可在 `public/index.html` 的 `iceConfig` 里更换 STUN 服务器。

如果控制台/页面提示 **`RTCPeerConnection is not a constructor`**：说明当前浏览器环境禁用了
WebRTC（常见于公司安全软件、隐私扩展、Chrome/Edge 企业策略或 IE 兼容模式），不是网络问题。
用最新版 Chrome/Edge 直接打开 HTTPS 地址，并用无痕窗口/禁用扩展交叉验证；企业电脑可在
`chrome://policy` 搜索 WebRTC 策略。页面启动时会自动探测，不可用时直接给出提示。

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
4. `git push`（自动部署）——观看端连接详情路径或网络徽标中出现"中继"字样即表示该会话走了兜底
5. **用量监控（可选）**：管理员面板显示本月 TURN 出站/入站流量与免费额度进度条。
   在 `wrangler.toml` 的 `[vars]` 加上 `CF_ACCOUNT_ID = "你的账号ID"`，再执行
   `npx wrangler secret put CF_ANALYTICS_TOKEN`（API 令牌需 **Account Analytics: Read** 权限）。
   Worker 通过 Cloudflare GraphQL Analytics 的 `callsTurnUsageAdaptiveGroups` 数据集按 TURN Key 汇总本月用量

> `/turn-creds` 只给目录中仍活跃的房间签发凭证，并对每个 IP 限流（15 分钟 20 次）；
> 凭证带 `customIdentifier: room:<房间码>`，可在 TURN Analytics 中按房间追踪。客户端在真正
> 建立 PeerConnection 时才取凭证（观看端还要先通过房间口令），避免未认证连接消耗额度。

原理：Worker 的 `/turn-creds` 调用 Cloudflare 官方 API 签发**临时凭证**（API Token 保存在
Worker Secret，不下发浏览器），客户端凭此连接 `turn.cloudflare.com`（anycast 就近接入）。
未配置时自动退回纯 STUN 模式。凭证 6 小时有效，不影响已建立的连接。

## 技术要点

- 非 trickle ICE：ICE 候选收集完成后一次性交换 SDP，信令只需一来一回，抗弱网。
  3 秒兜底：收集未完成时也会发送已收集到的部分候选。
- **AV1 编码优先**：协商前通过 `RTCRtpSender.getCapabilities()` 重排编解码器，
  把 AV1 排到最前，其余编码器保持浏览器默认顺序。RTX/RED 等伴随条目跟随主编码器
  整体移动，不破坏 apt 关联；不支持 AV1 的浏览器行为不变。连接详情面板会显示实际协商到的编码器。
- **自动画质**：共享端读取 `remote-inbound-rtp` 的 `packetsLost`/`roundTripTime`
  与 `outbound-rtp.qualityLimitationReason`，对多观看端取最差值，经指数平滑与滞回后
  调整发送端 `maxBitrate` / `degradationPreference`，无需重新协商。
- **系统音频增删**：每条连接预建 audio transceiver，先发 `AudioContext` 生成的静音轨；
  共享过程中开启/关闭系统音频只对 audio sender `replaceTrack`，不触发重新协商，
  观看端画面不中断。共享端用信令 `audio-state` 广播当前音频开关，观看端据此显示音量控件。
- **连接详情**：每 2 秒采样 `candidate-pair`、`outbound/inbound-rtp`、`remote-inbound-rtp`
  与 codec 统计，按采样增量计算丢包率与实时码率；`relay` 候选会自动把网络徽标标记为 TURN 中继。
- **移动端**：竖屏时显示可关闭的横屏提示；iOS 全屏交给系统播放器（`webkitEnterFullscreen`），
  桌面/Android 用整个舞台进入全屏并尝试锁定横屏；`viewport-fit=cover` 适配刘海安全区。
- **PWA**：manifest + Service Worker（导航网络优先、静态资源缓存优先），
  安装后以独立窗口运行；`/ws`、`/turn-creds`、`/admin/*` 永不进入缓存。
- **双模式隔离**：Worker 按 hostname 决定 `live` / `remote`，DO 实例名带
  `${mode}:${room}` 前缀，目录用 `global` / `remote:global` 两个实例；协助会话
  不进管理员列表、不接收封面、容量固定 1，`/admin/*` 在协助域名直接 404。
- **共享端鉴权**：`role=host` 连接须出示与房间绑定的 host 密钥（客户端生成、
  localStorage 按房间码持久化），不匹配返回 `host-auth-failed` 并断开(4006)。
- **远程协助数据面**：每条连接在首次 offer 前预建 `ctl`（可靠有序）与
  `input`（不可靠、零重传）两个 DataChannel；控制授权、鼠标/键盘事件都走这里，
  不经过信令服务器，也不需要重新协商。
- **双向语音**：共享端在 offer 里预建一条 `sendrecv` audio m-line，先挂静音轨；
  任一端开麦只对该 sender `replaceTrack`。控制端把所有远端音轨聚合进一个
  `MediaStream`，避免系统音频与语音两条 m-line 互相覆盖。
- 演示模式：`canvas.captureStream()` 代替 `getDisplayMedia`，用于无屏幕采集环境下验证全链路。
- 关键实现细节：发送 SDP 必须在发送那一刻读取 `pc.localDescription`
  （候选是收集过程中逐个填入的，提前捕获的快照里没有候选——详见 `public/index.html` 中的注释）。

## 后续可扩展

功能完善计划（多观看端、房间口令、远程控制等）见 **[ROADMAP.md](ROADMAP.md)**。

## 协议

[MIT](LICENSE)
