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

    const pair = new WebSocketPair();
    this.ctx.acceptWebSocket(pair[1], tags);
    pair[1].send(JSON.stringify({
      type: "welcome",
      role: role === "host" ? "host" : "guest",
      id,
      admin: isAdmin,
    }));

    const hosts = this.ctx.getWebSockets("host");
    if (role === "host") {
      // host 上线：为每个先于 host 到场的观看端补发 viewer-joined（复用 host 既有协商流程）
      for (const v of this.ctx.getWebSockets("guest")) {
        const vid = this.idOf(v);
        if (!vid) continue;
        pair[1].send(JSON.stringify({ type: "viewer-joined", id: vid, admin: this.isAdmin(v) }));
        try { v.send(JSON.stringify({ type: "host-ready" })); } catch {}
      }
      this.dir("register", { code: room }).catch(() => {});
    } else if (hosts.length > 0) {
      hosts[0].send(JSON.stringify({ type: "viewer-joined", id, admin: isAdmin }));
      try { pair[1].send(JSON.stringify({ type: "host-ready" })); } catch {}
      this.dir("touch", { code: room, viewers: this.viewerCount() }).catch(() => {});
    } else {
      // 共享端不在线：让观看端/管理员有明确预期，而不是无限等待
      try { pair[1].send(JSON.stringify({ type: "host-offline" })); } catch {}
    }

    return new Response(null, { status: 101, webSocket: pair[0] });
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
      const hosts = this.ctx.getWebSockets("host");
      if (hosts.length > 0) {
        const data = JSON.stringify({ type: "viewer-left", id: this.idOf(ws) });
        for (const h of hosts) {
          try { h.send(data); } catch {}
        }
      }
      this.dir("touch", { code: await this.roomCode(), viewers: this.viewerCount() }).catch(() => {});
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
      sql.exec(
        "INSERT INTO rooms (code, viewers, seen) VALUES (?, ?, ?) " +
        "ON CONFLICT(code) DO UPDATE SET seen = excluded.seen, viewers = excluded.viewers",
        body.code, body.viewers ?? 0, now,
      );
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
