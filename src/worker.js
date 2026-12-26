/**
 * ScreenCopy Worker
 *
 * 职责（信令面只涉及 SDP/ICE，媒体流走 P2P/TURN，不经过本服务）：
 *  1. 托管 public/ 下的静态页面（assets 绑定）
 *  2. /ws —— 房间信令：每房间一个 RoomDO，支持 1 host + N guest（mesh，各自独立 pc）
 *  3. /turn-creds —— Realtime TURN 临时凭证签发
 *  4. /admin/* —— 管理员：口令换令牌、房间列表（DirectoryDO）、TURN 用量（Cloudflare GraphQL）
 *  5. /api/sso/* —— ohtoai SSO 登录（直播域名专用；成功后签发 screen_admin 会话 Cookie）
 *  6. /icon-*.png —— 运行时生成的 PWA 图标（无需在仓库里提交二进制文件）
 *
 * 双模式（同仓库、同 Worker、一次部署，两个自定义域名 / 两个独立 origin）：
 *   live.ohtoai.top   mode=live：单向直播，1 host + 最多 8 个观看端，只在管理目录可见
 *   remote.ohtoai.top mode=remote：1 对 1 远程协助，双向语音 + 键鼠控制（控制走 DataChannel）
 * 模式由 hostname 决定（本地开发仅 localhost 可用 ?mode=remote 模拟），并体现在：
 *  - RoomDO 实例名前缀：live:CODE / remote:CODE，同一房间码在两种模式下互不相通；
 *  - 独立 DirectoryDO 实例：global（管理员列表）/ remote:global（协助会话不出现在管理台、不上传封面）；
 *  - remote 模式容量 1、无管理员隐身、/admin/* 直接 404。
 *
 * host 鉴权：role=host 的连接必须出示与房间绑定的 host secret（`?hs=`，客户端
 * 生成并按房间码持久化；首连绑定，之后不匹配一律 error:host-auth-failed +
 * close(4006)。防止知道房间码的人顶替共享端。
 *
 * 信令消息协议（JSON）：
 *  服务端 → host：
 *    {type:"welcome", role:"host"}                 连接成功
 *    {type:"viewer-joined", id, admin}             观看端上线（admin 为隐身观看，UI 不显示）
 *    {type:"viewer-left", id}                      观看端下线
 *  服务端 → guest：
 *    {type:"welcome", role:"guest", id, admin}     id 为本连接的 viewerId
 *    {type:"host-ready"} / {type:"host-left"}      共享端在线状态（host-ready 带 resumed:true = 新 host 会话的恢复广播）
 *  双向（DO 路由）：
 *    host → {type:"sdp"|"ice"|"bye", to: id 或省略(广播)}   转给指定/全部观看端
 *    host → {type:"audio-state", on}                        系统音频开/关，广播给所有观看端
 *    guest → {type:"sdp"|"ice"|"bye"}                       DO 盖上 from:id 后转给 host
 *    host → {type:"cover", data}                            管理员列表封面帧，只存入目录，不转发
 *    {type:"ping"}                                          心跳（host），仅刷新目录活跃时间，不转发
 *  错误：{type:"error", reason:"room-full"|"role-taken"|"host-auth-failed"}；admin 鉴权失败直接 HTTP 403
 */

import { beginSsoLogin, finishSsoLogin, hasAdminPermission, ssoConfigured } from "./sso.js";
import { createSsoCookie, readSsoIdentity, clearSsoCookie } from "./sso-session.js";

const MAX_VIEWERS = 8;         // 普通观看端上限（管理员隐身观看不计入）
const MAX_REMOTE_VIEWERS = 1;  // 远程协助：同一时刻只允许一个控制端
const ADMIN_TOKEN_TTL = 3600;  // 管理员令牌有效期（秒）

// 远程协助独立域名。其余自定义域名 / workers.dev 均视为直播模式。
const REMOTE_HOST = "remote.ohtoai.top";

function normalizeHost(hostname) {
  return String(hostname || "").toLowerCase().replace(/\.$/, ""); // 容忍 FQDN 末尾的点
}

function isLocalHost(hostname) {
  const h = normalizeHost(hostname);
  return h === "localhost" || h === "127.0.0.1" || h === "[::1]" || h === "::1";
}

// 请求模式：以 origin 为准，客户端不可在正式域名上用 query 参数切换。
// 本地开发允许 localhost?mode=remote，便于在一个 `npm run dev` 里测试两种模式。
function requestMode(request) {
  const url = new URL(request.url);
  const host = normalizeHost(url.hostname);
  if (host === REMOTE_HOST) return "remote";
  if (isLocalHost(host) && url.searchParams.get("mode") === "remote") return "remote";
  return "live";
}

function directoryName(mode) {
  return mode === "remote" ? "remote:global" : "global";
}

function b64(buf) {
  let s = "";
  for (const b of new Uint8Array(buf)) s += String.fromCharCode(b);
  return btoa(s);
}

async function hmacSha1(secret, msg) {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-1" },
    false,
    ["sign"],
  );
  // base64url：令牌会出现在 URL query 中，+ / = 会被 query 解码破坏
  return b64(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(msg)))
    .replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function sha256Hex(s) {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// 管理员令牌：`${expiry}.${hmac_sha1(ADMIN_PASSWORD, expiry)}` —— 与登录口令同源派生，无需第二个密钥
async function makeAdminToken(env) {
  const expiry = Math.floor(Date.now() / 1000) + ADMIN_TOKEN_TTL;
  return { token: `${expiry}.${await hmacSha1(env.ADMIN_PASSWORD, String(expiry))}`, expiry };
}

async function verifyAdminToken(env, token) {
  if (!env.ADMIN_PASSWORD || typeof token !== "string") return false;
  const dot = token.lastIndexOf(".");
  if (dot <= 0) return false;
  const expiry = Number(token.slice(0, dot));
  if (!Number.isFinite(expiry) || expiry < Date.now() / 1000) return false;
  const sig = await hmacSha1(env.ADMIN_PASSWORD, String(expiry));
  return sig === token.slice(dot + 1); // 比对对象为等长 HMAC 摘要，无时序泄露风险
}

// 把 ws/wss Origin 归一成 http/https，便于 WebSocket 握手与页面 Origin 比较。
function normalizedOrigin(value) {
  try {
    const url = new URL(value);
    if (url.protocol === "wss:") url.protocol = "https:";
    else if (url.protocol === "ws:") url.protocol = "http:";
    return url.origin;
  } catch {
    return null;
  }
}

// SSO 会话 Cookie 只在同源请求中生效：浏览器会为跨源 fetch/WebSocket 带上 Origin，
// 这里显式比对；没有这些头的一般是非浏览器客户端（仍需持有 HttpOnly Cookie 本身）。
function isSameOriginRequest(request) {
  const expected = normalizedOrigin(request.url);
  if (!expected) return false;
  const origin = request.headers.get("Origin");
  if (origin) return normalizedOrigin(origin) === expected;
  const referer = request.headers.get("Referer");
  if (referer) return normalizedOrigin(referer) === expected;
  const site = request.headers.get("Sec-Fetch-Site");
  if (site && site !== "same-origin" && site !== "none") return false;
  return true;
}

// 管理接口鉴权：保持旧的 `?token=` 口令令牌，或接受同源的 ohtoai SSO 会话 Cookie。
export async function isAdminRequest(request, env) {
  const token = new URL(request.url).searchParams.get("token") || "";
  if (token && (await verifyAdminToken(env, token))) return true;
  if (!isSameOriginRequest(request)) return false;
  return Boolean(await readSsoIdentity(request, env));
}

// ---------- 房间 DO：1 host + N guest 的信令交换机 ----------

export class RoomDO {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
    // DO 实例名由 Worker 以 `${mode}:${room}` 生成；同一房间码在两种模式下互不相通。
    // 测试桩没有 ctx.id 时按 live 处理。
    this.mode = String(ctx.id?.name || "").startsWith("remote:") ? "remote" : "live";
    this.passAttempts = new Map(); // 每连接的口令错误计数（内存级，够用）
    this.hostAwaitPass = false;    // host 已连接但尚未登记口令：此窗口内的观看端暂缓通告
  }

  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname !== "/ws") return new Response("not found", { status: 404 });
    if (request.headers.get("Upgrade") !== "websocket") {
      return new Response("expected websocket upgrade", { status: 426 });
    }

    const roleParam = url.searchParams.get("role") || "guest";
    const room = url.searchParams.get("room") || "";
    await this.ctx.storage.put("code", room); // hibernation 唤醒后目录调用仍能拿到房间码

    // 管理员：先验口令令牌，或接受同源的 ohtoai SSO 会话 Cookie，通过后视为带
    // admin 标记的观看端。远程协助涉及敏感屏幕与键鼠权限，远程房间拒绝任何隐身旁观。
    let isAdmin = false;
    let role = roleParam;
    if (roleParam === "admin") {
      if (this.mode === "remote") return new Response("forbidden", { status: 403 });
      const tokenOk = await verifyAdminToken(this.env, url.searchParams.get("token") || "");
      const ssoOk = !tokenOk && isSameOriginRequest(request) &&
        Boolean(await readSsoIdentity(request, this.env));
      if (!tokenOk && !ssoOk) {
        return new Response("forbidden", { status: 403 });
      }
      isAdmin = true;
      role = "guest";
    }

    // host 鉴权：首连绑定 host secret（客户端生成、localStorage 按房间码持久化），
    // 之后所有 host 连接必须出示 `hs` 参数。防止任何知道房间码的人以 role=host
    // 顶替共享端（直播里捣乱；协助模式更可借此截获控制端输入/语音）。
    // 必须在踢旧 host 之前完成：鉴权失败不得影响在座的共享端。
    let bindSecret = null;
    if (role === "host") {
      const provided = url.searchParams.get("hs") || "";
      const storedHash = await this.ctx.storage.get("hostSecretHash");
      if (storedHash) {
        if (!provided || (await sha256Hex(provided + "|" + room)) !== storedHash) {
          const rej = new WebSocketPair();
          this.ctx.acceptWebSocket(rej[1], ["rejected"]);
          rej[1].send(JSON.stringify({ type: "error", reason: "host-auth-failed" }));
          rej[1].close(4006, "host auth failed");
          return new Response(null, { status: 101, webSocket: rej[0] });
        }
      } else if (provided) {
        await this.ctx.storage.put("hostSecretHash", await sha256Hex(provided + "|" + room));
      } else {
        // 客户端无法本地持久化时由服务端代生成，经 welcome.hostSecret 下发
        bindSecret = crypto.randomUUID().replace(/-/g, "") + crypto.randomUUID().replace(/-/g, "");
        await this.ctx.storage.put("hostSecretHash", await sha256Hex(bindSecret + "|" + room));
      }
    }

    // host 重连：顶掉旧连接（页面刷新场景）。
    // hadHostBefore 记录连接前是否已有 host：刷新顶替为 true，全新的 host 会话为 false。
    const hadHostBefore = role === "host" && this.ctx.getWebSockets("host").length > 0;
    if (role === "host") {
      for (const old of this.ctx.getWebSockets("host")) {
        try { old.close(4002, "replaced"); } catch {}
      }
    }

    // 普通观看端容量检查（admin 不计入）；远程协助严格 1 对 1
    if (roleParam === "guest") {
      const max = this.mode === "remote" ? MAX_REMOTE_VIEWERS : MAX_VIEWERS;
      const used = this.ctx.getWebSockets("guest").length - this.ctx.getWebSockets("admin").length;
      if (used >= max) {
        const rej = new WebSocketPair();
        this.ctx.acceptWebSocket(rej[1], ["rejected"]);
        rej[1].send(JSON.stringify({ type: "error", reason: "room-full", max }));
        rej[1].close(4003, "room full");
        return new Response(null, { status: 101, webSocket: rej[0] });
      }
    }

    const id = crypto.randomUUID().slice(0, 8);
    const tags = ["v:" + id, role === "host" ? "host" : "guest"];
    if (isAdmin) tags.push("admin");

    const passHash = await this.ctx.storage.get("passHash");
    const pair = new WebSocketPair();
    this.ctx.acceptWebSocket(pair[1], tags);
    pair[1].send(JSON.stringify({
      type: "welcome",
      role: role === "host" ? "host" : "guest",
      id,
      admin: isAdmin,
      needPass: role !== "host" && !isAdmin && !!passHash,
      mode: this.mode,
      max: this.mode === "remote" ? MAX_REMOTE_VIEWERS : MAX_VIEWERS,
      hostSecret: bindSecret ?? undefined, // 仅服务端代生成时下发；JSON.stringify 会丢弃 undefined
    }));

    const hosts = this.ctx.getWebSockets("host");
    if (role === "host") {
      if (!(await this.ctx.storage.get("created"))) {
        await this.ctx.storage.put("created", Date.now()); // 仅 host 首连创建：观看端据此区分「房间不存在」
      }
      // 先确保目录已注册：/turn-creds 只给活跃房间签发凭证，而观看端收到
      // viewer-joined 后会立刻取凭证，不能与注册写入产生竞态
      await this.dir("register", { code: room }).catch(() => {});
      // 口令登记窗口：等 host 的 room-pass 到达后再通告观看端，杜绝"先连进来绕过口令"
      this.hostAwaitPass = true;
      setTimeout(() => {
        // 兜底：客户端异常未发送 room-pass 时，5 秒后按无口令放行
        if (this.hostAwaitPass) {
          this.hostAwaitPass = false;
          this.processPendingViewers().catch(() => {});
        }
      }, 5000);
      // 已存续的观看端（ann 已标记或无口令）立即通告；其余等 processPendingViewers 处理
      const preAnnounced = await this.announcedIds();
      await this.processPendingViewers(pair[1]);
      // 全新 host 会话（旧 host 已彻底离场，如"停止共享后重新开始"）：向此前已认证的
      // 观看端广播恢复信号。这些观看端收到过 bye、pc 已关，不会再有 ICE 事件触发
      // rejoin，只能靠这条 host-ready(resumed) 恢复。刷新顶替（hadHostBefore）不广播，
      // 走观看端 ICE 自愈，避免重复 offer。只广播本次连接前已通告的，防止重复通告。
      if (!hadHostBefore) {
        for (const v of this.ctx.getWebSockets("guest")) {
          const vid = this.idOf(v);
          if (vid && preAnnounced.has(vid)) {
            try { v.send(JSON.stringify({ type: "host-ready", resumed: true })); } catch {}
          }
        }
      }
    } else if (hosts.length > 0) {
      if (this.hostAwaitPass && !isAdmin) {
        // 口令登记窗口内：普通观看端暂缓通告，room-pass 到达后统一处理
      } else if (isAdmin || !passHash) {
        await this.announceViewer(pair[1], id, isAdmin); // 无口令房间或管理员：直接进
      }
      // 有口令：等 join-pass 认证（welcome.needPass 已提示）
    } else {
      // 共享端不在线 / 房间从未存在
      if (!(await this.ctx.storage.get("created"))) {
        try { pair[1].send(JSON.stringify({ type: "room-not-found" })); } catch {}
        pair[1].close(4004, "room not found");
      } else {
        try { pair[1].send(JSON.stringify({ type: "host-offline" })); } catch {}
      }
    }

    return new Response(null, { status: 101, webSocket: pair[0] });
  }

  async announcedIds() {
    const map = await this.ctx.storage.list({ prefix: "ann:" });
    return new Set([...map.keys()].map((k) => k.slice(4)));
  }

  // 处理所有待通告观看端：无口令直接放行；有口令未认证的发 need-pass。
  // exclude 可选：刚接入、由调用方自行处理的连接。
  async processPendingViewers(exclude) {
    const passHash = await this.ctx.storage.get("passHash");
    const announced = await this.announcedIds();
    const hostSock = this.ctx.getWebSockets("host")[0];
    for (const v of this.ctx.getWebSockets("guest")) {
      if (v === exclude) continue;
      const vid = this.idOf(v);
      if (this.isAdmin(v) || !vid || announced.has(vid)) continue;
      if (!hostSock) continue;
      if (passHash) {
        try { v.send(JSON.stringify({ type: "need-pass" })); } catch {}
        continue;
      }
      try { hostSock.send(JSON.stringify({ type: "viewer-joined", id: vid, admin: false })); } catch {}
      try { v.send(JSON.stringify({ type: "host-ready" })); } catch {}
      await this.ctx.storage.put("ann:" + vid, Date.now());
    }
    this.dir("touch", { code: await this.roomCode(), viewers: this.viewerCount() }).catch(() => {});
  }

  // 通知 host 有观看端就绪，并给观看端回执；记录 ann 标记（host 刷新后免重输口令）
  async announceViewer(v, id, admin) {
    const hosts = this.ctx.getWebSockets("host");
    if (hosts.length === 0) {
      try { v.send(JSON.stringify({ type: "host-offline" })); } catch {}
      return;
    }
    try { hosts[0].send(JSON.stringify({ type: "viewer-joined", id, admin })); } catch {}
    try { v.send(JSON.stringify({ type: "host-ready" })); } catch {}
    if (id) await this.ctx.storage.put("ann:" + id, Date.now());
    this.dir("touch", { code: await this.roomCode(), viewers: this.viewerCount() }).catch(() => {});
  }

  idOf(ws) {
    try {
      const t = this.ctx.getTags(ws).find((x) => x.startsWith("v:"));
      return t ? t.slice(2) : null;
    } catch {
      return null;
    }
  }

  isAdmin(ws) {
    try { return this.ctx.getTags(ws).includes("admin"); } catch { return false; }
  }

  isHost(ws) {
    try { return this.ctx.getTags(ws).includes("host"); } catch { return false; }
  }

  viewerCount() {
    return this.ctx.getWebSockets("guest").length - this.ctx.getWebSockets("admin").length;
  }

  async webSocketMessage(ws, message) {
    if (typeof message !== "string" || message.length > 128 * 1024) return;
    let msg;
    try { msg = JSON.parse(message); } catch { return; }

    if (msg.type === "ping") {
      // host 心跳：用 register 而非 touch 自愈目录——旧 host 连接的 unregister 可能
      // 晚于新 host 的 register 到达目录，把活跃房间条目删掉；touch 不创建条目，
      // 房间会一直缺席目录（管理员列表 + TURN 签发都依赖它）。host 在线时补注册
      // 无副作用。非 host 的 ping 仍只 touch，保持"观看端心跳不得凭空创建目录条目"。
      const body = { code: await this.roomCode(), viewers: this.viewerCount() };
      if (this.isHost(ws)) this.dir("register", body).catch(() => {});
      else this.dir("touch", body).catch(() => {});
      return;
    }

    if (msg.type === "room-pass") {
      // host 设置房间口令（null = 无口令）；登记窗口关闭，统一处理等待中的观看端
      if (!this.isHost(ws)) return;
      const pass = typeof msg.pass === "string" && msg.pass.length >= 4 && msg.pass.length <= 32 ? msg.pass : null;
      const hash = pass ? await sha256Hex(pass + "|" + (await this.roomCode())) : null;
      await this.ctx.storage.put("passHash", hash);
      this.hostAwaitPass = false;
      await this.processPendingViewers();
      return;
    }

    if (msg.type === "join-pass") {
      // 观看端口令认证（限 5 次防爆破）
      if (this.isHost(ws) || this.isAdmin(ws)) return;
      const id = this.idOf(ws);
      if (!id) return;
      if ((await this.announcedIds()).has(id)) return;
      const hash = await this.ctx.storage.get("passHash");
      const n = (this.passAttempts.get(ws) || 0) + 1;
      this.passAttempts.set(ws, n);
      const ok = !!hash && typeof msg.pass === "string" &&
        (await sha256Hex(msg.pass + "|" + (await this.roomCode()))) === hash;
      if (!ok) {
        // 先发错误再断开：close 帧先出会让客户端只看到"连接断开"，收不到 bad-pass
        try { ws.send(JSON.stringify({ type: "error", reason: "bad-pass" })); } catch {}
        if (n >= 5) { try { ws.close(4005, "too many attempts"); } catch {} }
        return;
      }
      this.passAttempts.delete(ws);
      await this.announceViewer(ws, id, false);
      return;
    }

    if (msg.type === "rejoin") {
      // 观看端 ICE 断线自愈：重新通告同 id → host 发全新 offer 完整重建
      if (this.isHost(ws)) return;
      const id = this.idOf(ws);
      const hosts = this.ctx.getWebSockets("host");
      if (id && hosts.length > 0) {
        try { hosts[0].send(JSON.stringify({ type: "viewer-joined", id, admin: this.isAdmin(ws) })); } catch {}
      }
      return;
    }

    if (msg.type === "cover") {
      // 共享端上传的管理员列表封面（320×180 JPEG data URL）；只接受受限格式与大小。
      // 远程协助会话属于隐私场景：不接受封面，也不进管理员目录。
      if (this.mode === "remote") return;
      if (!this.isHost(ws)) return;
      const data = typeof msg.data === "string" ? msg.data : "";
      if (data.length > 80_000 || !/^data:image\/(?:jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(data)) return;
      this.dir("cover", { code: await this.roomCode(), data }).catch(() => {});
      return;
    }

    if (!["sdp", "ice", "bye", "audio-state"].includes(msg.type)) return;

    if (this.isHost(ws)) {
      const viewers = this.ctx.getWebSockets("guest");
      const targets = msg.to && msg.to !== "*"
        ? viewers.filter((v) => this.idOf(v) === msg.to)
        : viewers;
      const out = JSON.stringify({ ...msg, to: undefined });
      for (const v of targets) {
        try { v.send(out); } catch {}
      }
    } else {
      const hosts = this.ctx.getWebSockets("host");
      if (hosts.length === 0) return;
      const out = JSON.stringify({ ...msg, from: this.idOf(ws) });
      for (const h of hosts) {
        try { h.send(out); } catch {}
      }
    }
  }

  async webSocketClose(ws, code) {
    if (code === 4002) return; // 被同角色新连接顶掉，新连接会立刻重建
    if (this.isHost(ws)) {
      const data = JSON.stringify({ type: "host-left" });
      for (const v of this.ctx.getWebSockets("guest")) {
        try { v.send(data); } catch {}
      }
      this.dir("unregister", { code: await this.roomCode() }).catch(() => {});
    } else if (this.idOf(ws)) {
      const id = this.idOf(ws);
      const hosts = this.ctx.getWebSockets("host");
      if (hosts.length > 0) {
        const data = JSON.stringify({ type: "viewer-left", id });
        for (const h of hosts) {
          try { h.send(data); } catch {}
        }
      }
      await this.ctx.storage.delete("ann:" + id); // 清认证标记
      this.passAttempts.delete(ws);
      // 关闭回调触发时该 socket 可能尚未从列表移除，统计时排除自己
      const viewers = this.ctx.getWebSockets("guest").filter((x) => x !== ws && !this.isAdmin(x)).length;
      this.dir("touch", { code: await this.roomCode(), viewers }).catch(() => {});
    }
  }

  async webSocketError(ws) {
    await this.webSocketClose(ws, 0);
  }

  async roomCode() {
    return (await this.ctx.storage.get("code")) || "";
  }

  // 目录（DirectoryDO 单例）；直播与协助使用独立实例，协助会话不会出现在管理员房间列表。
  dir(action, body) {
    const stub = this.env.DIRECTORY.get(this.env.DIRECTORY.idFromName(directoryName(this.mode)));
    return stub.fetch(`https://directory.internal/${action}`, {
      method: "POST",
      body: JSON.stringify(body || {}),
      signal: AbortSignal.timeout(3000), // 目录是辅助设施，不能阻塞房间信令
    });
  }
}

// ---------- 全局房间目录：注册 / 心跳保活 / 列表（SQLite 存储） ----------

const ROOM_FRESH_MS = 20 * 60 * 1000; // 超过 20 分钟无心跳视为失效

export class DirectoryDO {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
    this.ctx.storage.setAlarm(Date.now() + ROOM_FRESH_MS).catch(() => {});
  }

  async fetch(request) {
    const url = new URL(request.url);
    const sql = this.ctx.storage.sql;
    const body = request.method === "POST" ? await request.json().catch(() => ({})) : {};
    const now = Date.now();

    sql.exec(
      "CREATE TABLE IF NOT EXISTS rooms (code TEXT PRIMARY KEY, viewers INTEGER, seen INTEGER)",
    );
    sql.exec(
      "CREATE TABLE IF NOT EXISTS covers (code TEXT PRIMARY KEY, data TEXT NOT NULL, updated INTEGER NOT NULL)",
    );

    if (url.pathname === "/register") {
      sql.exec(
        "INSERT INTO rooms (code, viewers, seen) VALUES (?, ?, ?) " +
        "ON CONFLICT(code) DO UPDATE SET seen = excluded.seen, viewers = excluded.viewers",
        body.code, body.viewers ?? 0, now,
      );
      return Response.json({ ok: true });
    }
    if (url.pathname === "/touch") {
      // 只更新已注册的房间：观看端连接/断开的心跳不得凭空创建目录条目
      // （否则随便改 URL 访问不存在的房间码也会被记录进管理员列表）
      sql.exec("UPDATE rooms SET seen = ?, viewers = ? WHERE code = ?", now, body.viewers ?? 0, body.code);
      return Response.json({ ok: true });
    }
    if (url.pathname === "/exists") {
      // /turn-creds 校验：只给仍在活跃窗口内的房间签发 TURN 凭证
      const row = sql.exec(
        "SELECT 1 AS ok FROM rooms WHERE code = ? AND seen >= ?",
        body.code, now - ROOM_FRESH_MS,
      ).toArray()[0];
      return Response.json({ exists: !!row });
    }
    if (url.pathname === "/cover") {
      // 管理员列表封面：受限格式/大小的位图 data URL，替代旧图并刷新房间活跃时间
      const data = typeof body.data === "string" ? body.data : "";
      if (!body.code || data.length > 80_000 ||
          !/^data:image\/(?:jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(data)) {
        return Response.json({ ok: false });
      }
      sql.exec(
        "INSERT INTO covers (code, data, updated) VALUES (?, ?, ?) " +
        "ON CONFLICT(code) DO UPDATE SET data = excluded.data, updated = excluded.updated",
        body.code, data, now,
      );
      sql.exec("UPDATE rooms SET seen = ? WHERE code = ?", now, body.code);
      return Response.json({ ok: true });
    }
    if (url.pathname === "/unregister") {
      sql.exec("DELETE FROM rooms WHERE code = ?", body.code);
      sql.exec("DELETE FROM covers WHERE code = ?", body.code);
      return Response.json({ ok: true });
    }
    if (url.pathname === "/list") {
      sql.exec("DELETE FROM rooms WHERE seen < ?", now - ROOM_FRESH_MS); // 顺带 GC
      sql.exec("DELETE FROM covers WHERE updated < ? OR code NOT IN (SELECT code FROM rooms)", now - ROOM_FRESH_MS);
      const rows = sql.exec(
        "SELECT r.code, r.viewers, r.seen, c.data AS cover " +
        "FROM rooms r LEFT JOIN covers c ON c.code = r.code ORDER BY r.seen DESC",
      ).toArray();
      return Response.json({ rooms: rows });
    }
    return new Response("not found", { status: 404 });
  }

  async alarm() {
    // 定时 GC：清理无心跳的死房间与过期封面
    this.ctx.storage.sql.exec(
      "CREATE TABLE IF NOT EXISTS rooms (code TEXT PRIMARY KEY, viewers INTEGER, seen INTEGER)",
    );
    this.ctx.storage.sql.exec(
      "CREATE TABLE IF NOT EXISTS covers (code TEXT PRIMARY KEY, data TEXT NOT NULL, updated INTEGER NOT NULL)",
    );
    this.ctx.storage.sql.exec("DELETE FROM rooms WHERE seen < ?", Date.now() - ROOM_FRESH_MS);
    this.ctx.storage.sql.exec(
      "DELETE FROM covers WHERE updated < ? OR code NOT IN (SELECT code FROM rooms)",
      Date.now() - ROOM_FRESH_MS,
    );
    this.ctx.storage.setAlarm(Date.now() + ROOM_FRESH_MS).catch(() => {});
  }
}

// ---------- PWA 图标：优先静态文件，缺失时运行时生成（无需仓库提交二进制） ----------

const ICON_ROUTES = {
  "/icon-192.png": { size: 192, maskable: false },
  "/icon-512.png": { size: 512, maskable: false },
  "/icon-maskable-192.png": { size: 192, maskable: true },
  "/icon-maskable-512.png": { size: 512, maskable: true },
  "/apple-touch-icon.png": { size: 180, maskable: false },
};

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(bytes) {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length);
  out.set(new TextEncoder().encode(type), 4);
  out.set(data, 8);
  view.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)));
  return out;
}

// 无 CompressionStream 时的兜底：非压缩 deflate 块（文件较大但绝不失败）
function zlibStored(bytes) {
  const max = 65535;
  const blocks = Math.max(1, Math.ceil(bytes.length / max));
  const out = new Uint8Array(2 + blocks * 5 + bytes.length + 4);
  out[0] = 0x78;
  out[1] = 0x01;
  let o = 2;
  if (bytes.length === 0) {
    out.set([1, 0, 0, 0xff, 0xff], o);
    o += 5;
  } else {
    for (let off = 0; off < bytes.length; off += max) {
      const len = Math.min(max, bytes.length - off);
      const final = off + len >= bytes.length ? 1 : 0;
      out[o++] = final;
      out[o++] = len & 0xff;
      out[o++] = (len >>> 8) & 0xff;
      out[o++] = ~len & 0xff;
      out[o++] = (~len >>> 8) & 0xff;
      out.set(bytes.subarray(off, off + len), o);
      o += len;
      if (final) break;
    }
  }
  let a = 1, b = 0;
  for (let i = 0; i < bytes.length; i++) {
    a = (a + bytes[i]) % 65521;
    b = (b + a) % 65521;
  }
  const adler = ((b << 16) | a) >>> 0;
  out[o++] = (adler >>> 24) & 0xff;
  out[o++] = (adler >>> 16) & 0xff;
  out[o++] = (adler >>> 8) & 0xff;
  out[o++] = adler & 0xff;
  return out;
}

async function zlibDeflate(bytes) {
  if (typeof CompressionStream === "function") {
    try {
      const stream = new Blob([bytes]).stream().pipeThrough(new CompressionStream("deflate"));
      const out = new Uint8Array(await new Response(stream).arrayBuffer());
      // 确认是 zlib 包装（CM=8 且 FCHECK 校验通过），否则退回非压缩块
      if (out.length > 2 && (out[0] & 0x0f) === 8 && (((out[0] << 8) | out[1]) % 31) === 0) {
        return out;
      }
    } catch {}
  }
  return zlibStored(bytes);
}

function sdRoundRect(x, y, rx, ry, w, h, r) {
  const qx = Math.abs(x - (rx + w / 2)) - (w / 2 - r);
  const qy = Math.abs(y - (ry + h / 2)) - (h / 2 - r);
  const ox = Math.max(qx, 0), oy = Math.max(qy, 0);
  return Math.min(Math.max(qx, qy), 0) + Math.sqrt(ox * ox + oy * oy) - r;
}

// 画布逻辑坐标固定为 512×512；maskable 时把图形缩进中心 82%，避开系统裁切
function renderIcon(size, maskable) {
  const raw = new Uint8Array(size * (1 + size * 4));
  const scale = 512 / size;
  const zoom = maskable ? 0.82 : 1;
  const unitPx = scale / zoom;
  let pr = 0, pg = 0, pb = 0;
  const paint = (sd, cr, cg, cb) => {
    const a = Math.max(0, Math.min(1, 0.5 - sd / unitPx));
    if (a > 0) {
      pr += (cr - pr) * a;
      pg += (cg - pg) * a;
      pb += (cb - pb) * a;
    }
  };
  let o = 0;
  for (let y = 0; y < size; y++) {
    raw[o++] = 0; // PNG 行过滤器：None
    const bt = (y + 0.5) / size;
    for (let x = 0; x < size; x++) {
      const X = 256 + ((x + 0.5) * scale - 256) / zoom;
      const Y = 256 + ((y + 0.5) * scale - 256) / zoom;
      // 背景：深色纵向渐变 + 中央微弱蓝光
      pr = 27 + (15 - 27) * bt;
      pg = 34 + (17 - 34) * bt;
      pb = 48 + (21 - 48) * bt;
      const gx = X - 256, gy = Y - 236;
      const d2 = gx * gx + gy * gy;
      if (d2 < 360 * 360) {
        const glow = (1 - Math.sqrt(d2) / 360) * 0.16;
        pr += (79 - pr) * glow;
        pg += (140 - pg) * glow;
        pb += (255 - pb) * glow;
      }
      // 渐变强调色（蓝 → 绿）
      const at = Math.max(0, Math.min(1, ((X - 96) + (Y - 100)) / 544));
      const ar = 79 + (52 - 79) * at;
      const ag = 140 + (199 - 140) * at;
      const ab = 255 + (123 - 255) * at;
      paint(sdRoundRect(X, Y, 96, 100, 320, 224, 40), ar, ag, ab);   // 显示器边框
      paint(sdRoundRect(X, Y, 118, 122, 276, 180, 24), 11, 14, 20);  // 屏幕
      paint(sdRoundRect(X, Y, 158, 156, 140, 86, 14), 52, 199, 123); // 后窗口
      paint(sdRoundRect(X, Y, 194, 190, 140, 86, 14), 79, 140, 255); // 前窗口
      paint(sdRoundRect(X, Y, 208, 206, 78, 11, 5.5), 255, 255, 255);
      paint(sdRoundRect(X, Y, 208, 225, 50, 11, 5.5), 255, 255, 255);
      paint(sdRoundRect(X, Y, 246, 324, 20, 62, 8), ar, ag, ab);     // 支架
      paint(sdRoundRect(X, Y, 196, 384, 120, 20, 10), ar, ag, ab);   // 底座
      raw[o++] = pr;
      raw[o++] = pg;
      raw[o++] = pb;
      raw[o++] = 255;
    }
  }
  return raw;
}

export async function makeIconPng(size, maskable) {
  const idat = await zlibDeflate(renderIcon(size, maskable));
  const ihdr = new Uint8Array(13);
  const view = new DataView(ihdr.buffer);
  view.setUint32(0, size);
  view.setUint32(4, size);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  const sig = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
  const parts = [sig, pngChunk("IHDR", ihdr), pngChunk("IDAT", idat), pngChunk("IEND", new Uint8Array(0))];
  let total = 0;
  for (const p of parts) total += p.length;
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) { out.set(p, off); off += p.length; }
  return out;
}

const iconCache = new Map();
function iconPng(name) {
  if (!iconCache.has(name)) {
    const spec = ICON_ROUTES[name];
    const p = makeIconPng(spec.size, spec.maskable).catch((err) => {
      iconCache.delete(name);
      throw err;
    });
    iconCache.set(name, p);
  }
  return iconCache.get(name);
}

// ---------- TURN 用量：Cloudflare GraphQL Analytics（需 Account Analytics:Read 令牌） ----------

const TURN_QUOTA_BYTES = 1000 * 1e9; // 免费额度 1TB/月（出站计费；与账号内 SFU 共享）
const TURN_USAGE_QUERY = `
query TurnUsage($accountTag: String!, $dateFrom: Date!, $dateTo: Date!, $keyId: String!) {
  viewer {
    accounts(filter: { accountTag: $accountTag }) {
      callsTurnUsageAdaptiveGroups(
        limit: 1000
        filter: { date_geq: $dateFrom, date_leq: $dateTo, keyId: $keyId }
        orderBy: [datetimeHour_ASC]
      ) {
        dimensions { datetimeHour }
        sum { egressBytes ingressBytes }
      }
    }
  }
}`;

const turnUsageCache = new Map(); // 缓存键 → { at, data }（5 分钟，避免频繁打 API）

async function getTurnUsage(env) {
  const now = new Date();
  const dateFrom = `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, "0")}-01`;
  const dateTo = now.toISOString().slice(0, 10);
  const cacheKey = `${env.CF_ACCOUNT_ID}:${env.TURN_KEY_ID}:${dateFrom}:${dateTo}`;
  const hit = turnUsageCache.get(cacheKey);
  if (hit && Date.now() - hit.at < 5 * 60 * 1000) {
    return { ...hit.data, cached: true };
  }

  const resp = await fetch("https://api.cloudflare.com/client/v4/graphql", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${env.CF_ANALYTICS_TOKEN}`,
    },
    body: JSON.stringify({
      query: TURN_USAGE_QUERY,
      variables: { accountTag: env.CF_ACCOUNT_ID, dateFrom, dateTo, keyId: env.TURN_KEY_ID },
    }),
    signal: AbortSignal.timeout(10000),
  });
  const body = await resp.json().catch(() => null);
  if (!resp.ok) {
    throw new Error(`Cloudflare API ${resp.status}: ${JSON.stringify(body).slice(0, 300)}`);
  }
  if (body && Array.isArray(body.errors) && body.errors.length) {
    throw new Error(body.errors.map((e) => e.message).join("; ").slice(0, 300));
  }
  const groups = body?.data?.viewer?.accounts?.[0]?.callsTurnUsageAdaptiveGroups;
  if (!Array.isArray(groups)) throw new Error("analytics 返回格式异常");

  let egressBytes = 0, ingressBytes = 0;
  for (const g of groups) {
    egressBytes += Number(g?.sum?.egressBytes) || 0;
    ingressBytes += Number(g?.sum?.ingressBytes) || 0;
  }
  const data = {
    enabled: true,
    egressBytes,
    ingressBytes,
    quotaBytes: TURN_QUOTA_BYTES,
    dateFrom,
    dateTo,
    keyId: env.TURN_KEY_ID,
  };
  turnUsageCache.set(cacheKey, { at: Date.now(), data });
  return { ...data, cached: false };
}

// ---------- 入口路由 ----------

// 每 isolate 每 IP 简易限流（个人部署足够；如需更强可用 WAF 规则）。
// 条目有清理上界：数量过多时先剔除已过窗口的记录，防止轮换 IP 撑爆内存。
function rateLimit(map, ip, max, windowMs) {
  const now = Date.now();
  if (map.size > 5000) {
    for (const [key, rec] of map) {
      if (rec.reset < now) map.delete(key);
    }
  }
  const rec = map.get(ip) || { count: 0, reset: now + windowMs };
  if (now > rec.reset) {
    rec.count = 0;
    rec.reset = now + windowMs;
  }
  rec.count++;
  map.set(ip, rec);
  return rec.count <= max;
}

// 登录限流：每 IP 15 分钟最多 10 次
const loginAttempts = new Map();

// TURN 凭证限流：每 IP 15 分钟最多 20 次。
// 配合"只给活跃房间签发"与 customIdentifier，显著抬高刷免费额度的成本。
const turnCredAttempts = new Map();

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const ip = request.headers.get("cf-connecting-ip") || "local";
    const mode = requestMode(request);

    // 管理面板只属于直播域名；远程协助 origin 上完全不暴露管理入口与 SSO 路由
    if (mode === "remote" && (url.pathname.startsWith("/admin") || url.pathname.startsWith("/api/sso"))) {
      return new Response("not found", { status: 404 });
    }

    // ---------- ohtoai SSO（仅在直播 origin 注册；远程协助域名上面已 404） ----------
    // 无状态 OAuth 2.1 + PKCE；登录握手只证明身份，不把 SSO 令牌留在浏览器。
    // 成功回调写入 HttpOnly 的 screen_admin 签名 Cookie，失败回 /admin?sso_error=…
    if (url.pathname.startsWith("/api/sso")) {
      if (url.pathname === "/api/sso/login") {
        if (request.method !== "GET") return new Response("method not allowed", { status: 405 });
        if (!ssoConfigured(env)) {
          return new Response(null, {
            status: 302,
            headers: { Location: "/admin?sso_error=sso_not_configured", "Cache-Control": "no-store" },
          });
        }
        return beginSsoLogin(env, request, "/admin", "/admin");
      }

      if (url.pathname === "/api/sso/callback") {
        if (request.method !== "GET") return new Response("method not allowed", { status: 405 });
        const failure = (error) => new Response(null, {
          status: 302,
          headers: { Location: `/admin?sso_error=${encodeURIComponent(error)}`, "Cache-Control": "no-store" },
        });
        if (!ssoConfigured(env)) return failure("sso_not_configured");
        const result = await finishSsoLogin(env, request);
        if (!result.ok) {
          const headers = new Headers({
            Location: `/admin?sso_error=${encodeURIComponent(result.error)}`,
            "Cache-Control": "no-store",
          });
          for (const cookie of result.setCookies) headers.append("Set-Cookie", cookie);
          return new Response(null, { status: 302, headers });
        }
        if (!(await hasAdminPermission(env, result.user))) {
          const headers = new Headers({
            Location: "/admin?sso_error=no_permission",
            "Cache-Control": "no-store",
          });
          headers.append("Set-Cookie", clearSsoCookie(request));
          for (const cookie of result.setCookies) headers.append("Set-Cookie", cookie);
          return new Response(null, { status: 302, headers });
        }
        const headers = new Headers({ Location: "/admin", "Cache-Control": "no-store" });
        headers.append(
          "Set-Cookie",
          await createSsoCookie(
            request,
            env,
            result.user,
            result.sessionExpiresAt,
          ),
        );
        for (const cookie of result.setCookies) headers.append("Set-Cookie", cookie);
        return new Response(null, { status: 302, headers });
      }

      if (url.pathname === "/api/sso/status") {
        if (request.method !== "GET") return new Response("method not allowed", { status: 405 });
        const identity = await readSsoIdentity(request, env);
        return Response.json(
          {
            authenticated: Boolean(identity),
            email: identity?.email || null,
            enabled: ssoConfigured(env),
          },
          { headers: { "cache-control": "no-store" } },
        );
      }

      if (url.pathname === "/api/sso/logout") {
        if (request.method !== "POST") return new Response("method not allowed", { status: 405 });
        const headers = new Headers({
          "content-type": "application/json; charset=utf-8",
          "cache-control": "no-store",
        });
        headers.append("Set-Cookie", clearSsoCookie(request));
        return new Response(JSON.stringify({ ok: true }), { status: 200, headers });
      }

      return new Response("not found", { status: 404 });
    }

    // 管理员登录：口令 → 短时令牌
    if (url.pathname === "/admin/login" && request.method === "POST") {
      if (!env.ADMIN_PASSWORD) return Response.json({ enabled: false });
      if (!rateLimit(loginAttempts, ip, 10, 15 * 60 * 1000)) {
        return Response.json({ error: "too-many-attempts" }, { status: 429 });
      }

      const { password } = await request.json().catch(() => ({}));
      const a = new TextEncoder().encode(String(password ?? ""));
      const b = new TextEncoder().encode(String(env.ADMIN_PASSWORD));
      // 不同长度直接拒绝；等长时比较 SHA-256 摘要（等长、抗时序）
      const ok = a.length === b.length &&
        b64(await crypto.subtle.digest("SHA-256", a)) === b64(await crypto.subtle.digest("SHA-256", b));
      if (!ok) return Response.json({ error: "bad-password" }, { status: 401 });
      const { token, expiry } = await makeAdminToken(env);
      return Response.json({ token, expiresIn: expiry - Math.floor(Date.now() / 1000) });
    }

    // 房间列表：验口令令牌或同源 SSO 会话 Cookie 后读目录
    if (url.pathname === "/admin/rooms") {
      if (!(await isAdminRequest(request, env))) {
        return Response.json({ error: "forbidden" }, { status: 403 });
      }
      const stub = env.DIRECTORY.get(env.DIRECTORY.idFromName("global"));
      return stub.fetch("https://directory.internal/list");
    }

    // TURN 用量：本月出站/入站字节（Cloudflare GraphQL Analytics）
    if (url.pathname === "/admin/turn-usage") {
      if (!(await isAdminRequest(request, env))) {
        return Response.json({ error: "forbidden" }, { status: 403 });
      }
      if (!env.CF_ACCOUNT_ID || !env.CF_ANALYTICS_TOKEN || !env.TURN_KEY_ID) {
        return Response.json(
          { enabled: false, reason: "not-configured" },
          { headers: { "cache-control": "no-store" } },
        );
      }
      try {
        return Response.json(await getTurnUsage(env), {
          headers: { "cache-control": "no-store" },
        });
      } catch (e) {
        console.error("TURN usage error:", e.message);
        return Response.json(
          { enabled: false, reason: "api-error", detail: String(e.message || e).slice(0, 300) },
          { status: 502 },
        );
      }
    }

    // PWA 图标：优先静态文件（scripts/gen-icons.mjs 生成），缺失时运行时兜底生成
    if (ICON_ROUTES[url.pathname]) {
      const asset = await env.ASSETS.fetch(request);
      // 只信任真正的 PNG 静态文件；防止 SPA 回退把 index.html 当成图标
      if (asset.ok && (asset.headers.get("content-type") || "").startsWith("image/png")) return asset;
      try {
        const png = await iconPng(url.pathname);
        return new Response(png, {
          headers: { "content-type": "image/png", "cache-control": "public, max-age=86400" },
        });
      } catch (e) {
        console.error("icon generation error:", e.message);
        return new Response("icon generation failed", { status: 500 });
      }
    }

    // Service Worker / manifest 不做长缓存：部署后立即生效，并显式给出正确 MIME
    if (url.pathname === "/sw.js" || url.pathname === "/manifest.webmanifest") {
      const res = await env.ASSETS.fetch(request);
      const headers = new Headers(res.headers);
      headers.set("cache-control", "no-cache");
      headers.set(
        "content-type",
        url.pathname === "/sw.js"
          ? "text/javascript; charset=utf-8"
          : "application/manifest+json; charset=utf-8",
      );
      return new Response(res.body, { status: res.status, headers });
    }

    // TURN 临时凭证：只给活跃房间、每 IP 限流、凭证打房间标识（防免费额度被刷）
    if (url.pathname === "/turn-creds") {
      const keyId = env.TURN_KEY_ID;
      const apiToken = env.TURN_KEY_API_TOKEN;
      const noStore = { headers: { "cache-control": "no-store" } };
      if (!keyId || !apiToken) return Response.json({ enabled: false }, noStore);

      // 先限流再校验房间码：无效/探测请求同样消耗配额
      if (!rateLimit(turnCredAttempts, ip, 20, 15 * 60 * 1000)) {
        return Response.json(
          { enabled: false, reason: "rate-limited" },
          { status: 429, headers: { "cache-control": "no-store" } },
        );
      }
      const room = url.searchParams.get("room") || "";
      if (!/^[A-Za-z0-9_-]{4,32}$/.test(room)) {
        return Response.json({ enabled: false, reason: "bad-room" }, noStore);
      }
      try {
        const dir = env.DIRECTORY.get(env.DIRECTORY.idFromName(directoryName(mode)));
        const check = await dir.fetch("https://directory.internal/exists", {
          method: "POST",
          body: JSON.stringify({ code: room }),
          signal: AbortSignal.timeout(3000),
        });
        const checkData = await check.json().catch(() => ({}));
        if (!checkData.exists) {
          return Response.json({ enabled: false, reason: "room-not-active" }, noStore);
        }
      } catch {
        // 目录不可用时宁可不发凭证，退回纯 STUN
        return Response.json({ enabled: false, reason: "directory-unavailable" }, noStore);
      }

      try {
        const resp = await fetch(
          `https://rtc.live.cloudflare.com/v1/turn/keys/${keyId}/credentials/generate-ice-servers`,
          {
            method: "POST",
            headers: { authorization: `Bearer ${apiToken}`, "content-type": "application/json" },
            body: JSON.stringify({
              ttl: 6 * 3600,
              // 直播保持原有的 room:<code> 便于沿用旧统计；协助单独打标
              customIdentifier: mode === "remote" ? `remote:room:${room}` : `room:${room}`,
            }),
            signal: AbortSignal.timeout(8000),
          },
        );
        if (!resp.ok) {
          console.error(`TURN API ${resp.status}: ${(await resp.text()).slice(0, 200)}`);
          return Response.json({ enabled: false }, noStore);
        }
        const data = await resp.json();
        if (!Array.isArray(data.iceServers) || data.iceServers.length === 0) {
          return Response.json({ enabled: false }, noStore);
        }
        return Response.json({ enabled: true, iceServers: data.iceServers }, noStore);
      } catch (e) {
        console.error("TURN creds error:", e.message);
        return Response.json({ enabled: false }, noStore);
      }
    }

    // 信令入口：DO 实例名带模式前缀，直播与协助的房间码互不相通
    if (url.pathname === "/ws") {
      const room = url.searchParams.get("room") || "";
      if (!/^[A-Za-z0-9_-]{4,32}$/.test(room)) {
        return new Response("invalid room code", { status: 400 });
      }
      const id = env.ROOM.idFromName(`${mode}:${room}`);
      return env.ROOM.get(id).fetch(request);
    }

    // 管理面板走同一 SPA
    if (url.pathname === "/admin") {
      return env.ASSETS.fetch(new Request(new URL("/index.html", url), { headers: request.headers }));
    }

    return env.ASSETS.fetch(request);
  },
};
