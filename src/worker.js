/**
 * ScreenCopy Worker
 *
 * 职责（信令面只涉及 SDP/ICE，媒体流走 P2P/TURN，不经过本服务）：
 *  1. 托管 public/ 下的静态页面（assets 绑定）
 *  2. /ws —— 房间信令：每房间一个 RoomDO，支持 1 host + N guest（mesh，各自独立 pc）
 *  3. /turn-creds —— Realtime TURN 临时凭证签发
 *  4. /admin/* —— 管理员：口令换令牌、房间列表（DirectoryDO）
 *
 * 信令消息协议（JSON）：
 *  服务端 → host：
 *    {type:"welcome", role:"host"}                 连接成功
 *    {type:"viewer-joined", id, admin}             观看端上线（admin 为隐身观看，UI 不显示）
 *    {type:"viewer-left", id}                      观看端下线
 *  服务端 → guest：
 *    {type:"welcome", role:"guest", id, admin}     id 为本连接的 viewerId
 *    {type:"host-ready"} / {type:"host-left"}      共享端在线状态
 *  双向（DO 路由）：
 *    host → {type:"sdp"|"ice"|"bye", to: id 或省略(广播)}   转给指定/全部观看端
 *    guest → {type:"sdp"|"ice"|"bye"}                       DO 盖上 from:id 后转给 host
 *    {type:"ping"}                                          心跳（host），仅刷新目录活跃时间，不转发
 *  错误：{type:"error", reason:"room-full"|"role-taken"}；admin 鉴权失败直接 HTTP 403
 */

const MAX_VIEWERS = 8;         // 普通观看端上限（管理员隐身观看不计入）
const ADMIN_TOKEN_TTL = 3600;  // 管理员令牌有效期（秒）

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

// ---------- 房间 DO：1 host + N guest 的信令交换机 ----------

export class RoomDO {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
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

    // 管理员：先验令牌，通过后视为带 admin 标记的观看端
    let isAdmin = false;
    let role = roleParam;
    if (roleParam === "admin") {
      if (!(await verifyAdminToken(this.env, url.searchParams.get("token") || ""))) {
        return new Response("forbidden", { status: 403 });
      }
      isAdmin = true;
      role = "guest";
    }

    // host 重连：顶掉旧连接（页面刷新场景）
    if (role === "host") {
      for (const old of this.ctx.getWebSockets("host")) {
        try { old.close(4002, "replaced"); } catch {}
      }
    }

    // 普通观看端容量检查（admin 不计入）
    if (roleParam === "guest") {
      const used = this.ctx.getWebSockets("guest").length - this.ctx.getWebSockets("admin").length;
      if (used >= MAX_VIEWERS) {
        const rej = new WebSocketPair();
        this.ctx.acceptWebSocket(rej[1], ["rejected"]);
        rej[1].send(JSON.stringify({ type: "error", reason: "room-full", max: MAX_VIEWERS }));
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
    }));

    const hosts = this.ctx.getWebSockets("host");
    if (role === "host") {
      if (!(await this.ctx.storage.get("created"))) {
        await this.ctx.storage.put("created", Date.now()); // 仅 host 首连创建：观看端据此区分「房间不存在」
      }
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
      await this.processPendingViewers(pair[1]);
      this.dir("register", { code: room }).catch(() => {});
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
      // host 心跳：仅刷新目录活跃时间
      this.dir("touch", { code: await this.roomCode(), viewers: this.viewerCount() }).catch(() => {});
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
        if (n >= 5) { try { ws.close(4005, "too many attempts"); } catch {} }
        try { ws.send(JSON.stringify({ type: "error", reason: "bad-pass" })); } catch {}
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

    if (!["sdp", "ice", "bye"].includes(msg.type)) return;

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

  // 目录（全局 DirectoryDO 单例）；内部调用，失败静默
  dir(action, body) {
    const stub = this.env.DIRECTORY.get(this.env.DIRECTORY.idFromName("global"));
    return stub.fetch(`https://directory.internal/${action}`, {
      method: "POST",
      body: JSON.stringify(body || {}),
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
    if (url.pathname === "/unregister") {
      sql.exec("DELETE FROM rooms WHERE code = ?", body.code);
      return Response.json({ ok: true });
    }
    if (url.pathname === "/list") {
      sql.exec("DELETE FROM rooms WHERE seen < ?", now - ROOM_FRESH_MS); // 顺带 GC
      const rows = sql.exec("SELECT code, viewers, seen FROM rooms ORDER BY seen DESC").toArray();
      return Response.json({ rooms: rows });
    }
    return new Response("not found", { status: 404 });
  }

  async alarm() {
    // 定时 GC：清理无心跳的死房间
    this.ctx.storage.sql.exec(
      "CREATE TABLE IF NOT EXISTS rooms (code TEXT PRIMARY KEY, viewers INTEGER, seen INTEGER)",
    );
    this.ctx.storage.sql.exec("DELETE FROM rooms WHERE seen < ?", Date.now() - ROOM_FRESH_MS);
    this.ctx.storage.setAlarm(Date.now() + ROOM_FRESH_MS).catch(() => {});
  }
}

// ---------- 入口路由 ----------

// 登录限流：每 isolate 每 IP 15 分钟最多 10 次（个人部署足够；如需更强可用 WAF 规则）
const loginAttempts = new Map();

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const ip = request.headers.get("cf-connecting-ip") || "local";

    // 管理员登录：口令 → 短时令牌
    if (url.pathname === "/admin/login" && request.method === "POST") {
      if (!env.ADMIN_PASSWORD) return Response.json({ enabled: false });
      const key = ip;
      const now = Date.now();
      const rec = loginAttempts.get(key) || { count: 0, reset: now + 15 * 60 * 1000 };
      if (now > rec.reset) { rec.count = 0; rec.reset = now + 15 * 60 * 1000; }
      rec.count++;
      loginAttempts.set(key, rec);
      if (rec.count > 10) return Response.json({ error: "too-many-attempts" }, { status: 429 });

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

    // 房间列表：验令牌后读目录
    if (url.pathname === "/admin/rooms") {
      if (!(await verifyAdminToken(env, url.searchParams.get("token") || ""))) {
        return Response.json({ error: "forbidden" }, { status: 403 });
      }
      const stub = env.DIRECTORY.get(env.DIRECTORY.idFromName("global"));
      return stub.fetch("https://directory.internal/list");
    }

    // TURN 临时凭证
    if (url.pathname === "/turn-creds") {
      const keyId = env.TURN_KEY_ID;
      const apiToken = env.TURN_KEY_API_TOKEN;
      if (!keyId || !apiToken) return Response.json({ enabled: false });
      try {
        const resp = await fetch(
          `https://rtc.live.cloudflare.com/v1/turn/keys/${keyId}/credentials/generate-ice-servers`,
          {
            method: "POST",
            headers: { authorization: `Bearer ${apiToken}`, "content-type": "application/json" },
            body: JSON.stringify({ ttl: 6 * 3600 }),
            signal: AbortSignal.timeout(8000),
          },
        );
        if (!resp.ok) {
          console.error(`TURN API ${resp.status}: ${(await resp.text()).slice(0, 200)}`);
          return Response.json({ enabled: false });
        }
        const data = await resp.json();
        if (!Array.isArray(data.iceServers) || data.iceServers.length === 0) {
          return Response.json({ enabled: false });
        }
        return Response.json(
          { enabled: true, iceServers: data.iceServers },
          { headers: { "cache-control": "no-store" } },
        );
      } catch (e) {
        console.error("TURN creds error:", e.message);
        return Response.json({ enabled: false });
      }
    }

    // 信令入口
    if (url.pathname === "/ws") {
      const room = url.searchParams.get("room") || "";
      if (!/^[A-Za-z0-9_-]{4,32}$/.test(room)) {
        return new Response("invalid room code", { status: 400 });
      }
      const id = env.ROOM.idFromName(room);
      return env.ROOM.get(id).fetch(request);
    }

    // 管理面板走同一 SPA
    if (url.pathname === "/admin") {
      return env.ASSETS.fetch(new Request(new URL("/index.html", url), { headers: request.headers }));
    }

    return env.ASSETS.fetch(request);
  },
};
