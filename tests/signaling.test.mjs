/**
 * ScreenCopy 信令仿真测试 —— 在 Node 里用最小桩复现 Workers 运行时
 * （WebSocketPair / 101 Response / ctx.storage / ctx.storage.sql），直接驱动
 * src/worker.js 的 RoomDO、DirectoryDO 与入口 fetch，不需要真实 Workers 环境。
 *
 * 运行：npm test（node --test tests/）
 * 覆盖点与 worker.js 顶部的协议注释对应：v2 消息、口令登记窗口、bad-pass 先发错
 * 再断开、ping 走 register 自愈目录、host resumed 恢复广播、容量上限与限流上界。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import worker, { RoomDO, DirectoryDO, makeIconPng } from "../src/worker.js";
import { createSsoCookie, readSsoIdentity, clearSsoCookie } from "../src/sso-session.js";

// ---------- Workers 运行时桩 ----------

// Node 的 Response 构造器不允许 101，需要换成可携带 webSocket 的桩；其余委托原生实现
const RealResponse = globalThis.Response;
class StubResponse {
  constructor(body, init = {}) {
    if (init.webSocket) {
      this.status = init.status ?? 101;
      this.webSocket = init.webSocket;
      this.headers = new Headers(init.headers);
      this.ok = false;
    } else {
      return new RealResponse(body, init);
    }
  }
  static json(data, init) { return RealResponse.json(data, init); }
}
globalThis.Response = StubResponse;

// DO 里的 5 秒口令登记兜底定时器不应拖住测试进程退出
const realSetTimeout = globalThis.setTimeout;
globalThis.setTimeout = (fn, ms, ...args) => {
  const t = realSetTimeout(fn, ms, ...args);
  t.unref?.();
  return t;
};

class FakeSocket {
  constructor(side, peer = null) {
    this.side = side;
    this.peer = peer;
    this.tags = [];
    this.messages = [];   // 服务端发来的文本帧（JSON 字符串）
    this.closeFrames = []; // { code, reason }
    this.readyState = "open";
    this.onclosed = null; // 桩挂的 close 事件派发钩子
  }
  send(data) {
    if (this.readyState !== "open") throw new Error("send on closed socket");
    if (this.side === "server") this.peer.messages.push(String(data));
    else throw new Error("测试不应从客户端侧发送");
  }
  close(code = 1000, reason = "") {
    if (this.readyState !== "open") return;
    this.readyState = "closed";
    this.peer.readyState = "closed";
    this.closeFrames.push({ code, reason });
    this.peer.closeFrames.push({ code, reason }); // 双侧都能观察到同一 close 帧
    const target = this.side === "client" ? this.peer : this;
    queueMicrotask(() => target.onclosed?.());
  }
}

// Workers 的 WebSocketPair：[0] 给运行时/客户端，[1] 是 DO 操作的服务端
class WebSocketPair {
  constructor() {
    const client = new FakeSocket("client");
    const server = new FakeSocket("server", client);
    client.peer = server;
    this[0] = client;
    this[1] = server;
  }
}
globalThis.WebSocketPair = WebSocketPair;

class FakeRequest {
  constructor(url, init = {}) {
    this.url = url;
    this.method = init.method || "GET";
    this.headers = new Headers(init.headers || {});
    this._body = init.body ?? null;
    this.signal = init.signal;
  }
  async json() {
    if (this._body == null) return {};
    return JSON.parse(this._body);
  }
}

class FakeStorage {
  constructor() { this.map = new Map(); }
  async get(k) { return this.map.get(k); }
  async put(k, v) { this.map.set(k, v); }
  async delete(k) { this.map.delete(k); }
  async list({ prefix } = {}) {
    const out = new Map();
    for (const [k, v] of this.map) if (!prefix || k.startsWith(prefix)) out.set(k, v);
    return out;
  }
}

// DirectoryDO 的 ctx.storage.sql：用 node:sqlite 提供真实的 SQLite 语义
function sqliteStorage() {
  const db = new DatabaseSync(":memory:");
  return {
    alarms: [],
    async setAlarm(t) { this.alarms.push(t); },
    sql: {
      exec(sqlText, ...params) {
        const isQuery = /^\s*(SELECT|WITH)\b/i.test(sqlText);
        if (!isQuery && params.length === 0) return db.exec(sqlText);
        const stmt = db.prepare(sqlText);
        if (isQuery) return { toArray: () => stmt.all(...params) };
        stmt.run(...params);
        return undefined;
      },
    },
  };
}

// close 事件语义（与 worker.js 注释一致）：派发回调时 socket 仍在 getWebSockets
// 列表里，回调完成后再移除
class FakeCtx {
  constructor(doInstance, storage, idName = "") {
    this._do = doInstance;
    this.storage = storage;
    this.id = idName ? { name: idName } : undefined; // RoomDO 用实例名前缀判断 live / remote
    this.sockets = new Set();
  }
  acceptWebSocket(sock, tags = []) {
    sock._do = this._do;
    sock.tags = [...tags];
    this.sockets.add(sock);
    sock.onclosed = async () => {
      const last = sock.closeFrames.at(-1) ?? {};
      try {
        // 与真实运行时一致：close 回调带 (code, reason, wasClean)
        await this._do.webSocketClose(sock, last.code ?? 0, last.reason ?? "", true);
      } finally {
        this.sockets.delete(sock);
      }
    };
  }
  getWebSockets(tag) {
    const all = [...this.sockets];
    return tag ? all.filter((s) => s.tags.includes(tag)) : all;
  }
  getTags(sock) { return sock.tags ?? []; }
}

// ---------- 测试装置 ----------

class Harness {
  constructor() {
    this.rooms = new Map();
    this.dirs = new Map(); // 直播与协助使用独立目录实例（global / remote:global）
    this.hostSecrets = new Map(); // DO 实例名 → host secret（模拟客户端 localStorage 持久化）
    this._env = {
      ADMIN_PASSWORD: "test-admin-pass",
      DIRECTORY: {
        idFromName: (n) => n,
        get: (id) => ({ fetch: (url, init) => this.dirInstance(id).fetch(new FakeRequest(url, init)) }),
      },
    };
    // 兼容旧测试：directory/dirCtx 指向直播目录单例
    this.directory = this.dirInstance("global");
    this.dirCtx = this.directory.ctx;
  }
  dirInstance(name = "global") {
    if (!this.dirs.has(name)) {
      const ctx = new FakeCtx(null, sqliteStorage());
      const inst = new DirectoryDO(ctx, {});
      ctx._do = inst;
      this.dirs.set(name, inst);
    }
    return this.dirs.get(name);
  }
  room(name) {
    if (!this.rooms.has(name)) {
      const ctx = new FakeCtx(null, new FakeStorage(), name);
      const inst = new RoomDO(ctx, this._env);
      ctx._do = inst;
      this.rooms.set(name, inst);
    }
    return this.rooms.get(name);
  }
  env() { return this._env; }
  async dirFetch(path, body, name = "global") {
    const init = body ? { method: "POST", body: JSON.stringify(body) } : {};
    const res = await this.dirInstance(name).fetch(new FakeRequest(`https://directory.internal${path}`, init));
    return res.json();
  }
}

const flush = () => new Promise((r) => realSetTimeout(r, 0));
const msgs = (sock) => sock.messages.map((m) => JSON.parse(m));
const ofType = (sock, type) => msgs(sock).filter((m) => m.type === type);

async function connect(h, room, role, opts = {}) {
  const key = opts.doName || room;
  let url = `https://worker.local/ws?room=${encodeURIComponent(room)}`;
  if (role) url += `&role=${encodeURIComponent(role)}`;
  if (opts.token) url += `&token=${encodeURIComponent(opts.token)}`;
  if (role === "host") {
    // 与真实客户端一致：出示持久化的 host secret；opts.hostSecret === null 表示不带（旧客户端）
    const hs = opts.hostSecret === undefined ? h.hostSecrets.get(key) : opts.hostSecret;
    if (hs) url += `&hs=${encodeURIComponent(hs)}`;
  }
  const req = new FakeRequest(url, {
    headers: { Upgrade: "websocket", ...(opts.headers || {}) },
  });
  // 生产环境由 Worker 以 `${mode}:${room}` 作为 DO 实例名；测试可直接指定。
  const res = await h.room(key).fetch(req);
  if (res.status !== 101) return { status: res.status };
  const server = res.webSocket.peer;
  // host 鉴权失败等场景：只收到 error，连接已被服务端关闭，不发 room-pass
  if (server.readyState !== "open") {
    await flush();
    return { status: 101, client: res.webSocket, server, rejected: true };
  }
  if (role === "host" && !opts.deferPass) {
    // 与真实客户端一致：welcome 后立即登记口令（无口令即 null），关闭登记窗口
    await server._do.webSocketMessage(server, JSON.stringify({ type: "room-pass", pass: null }));
  }
  await flush();
  // 记录服务端代生成的 host secret，供后续连接复用（模拟客户端持久化）
  const welcome = msgs(res.webSocket)[0];
  if (role === "host" && welcome?.hostSecret) h.hostSecrets.set(key, welcome.hostSecret);
  return { status: 101, client: res.webSocket, server };
}

async function send(serverSock, obj) {
  await serverSock._do.webSocketMessage(serverSock, JSON.stringify(obj));
  await flush();
}

async function sendRaw(serverSock, text) {
  await serverSock._do.webSocketMessage(serverSock, text);
  await flush();
}

// 与 worker.js 相同的管理员令牌格式：`${expiry}.${hmac_sha1(password, expiry)}`（base64url）
async function adminToken(password) {
  const expiry = Math.floor(Date.now() / 1000) + 600;
  const key = await crypto.subtle.importKey(
    "raw", new TextEncoder().encode(password), { name: "HMAC", hash: "SHA-1" }, false, ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(String(expiry)));
  const b64 = btoa(String.fromCharCode(...new Uint8Array(sig)))
    .replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  return `${expiry}.${b64}`;
}

// ---------- RoomDO：基础信令 ----------

test("无口令房间：host 首连注册目录，guest 即连即通告", async () => {
  const h = new Harness();
  const host = await connect(h, "basic", "host");
  assert.equal(host.status, 101);
  const welcome = msgs(host.client)[0];
  assert.equal(welcome.type, "welcome");
  assert.equal(welcome.role, "host");
  assert.equal(welcome.admin, false);
  assert.equal(welcome.needPass, false);
  assert.match(welcome.id, /^[0-9a-f]{8}$/);

  const list = await h.dirFetch("/list");
  assert.equal(list.rooms.length, 1);
  assert.equal(list.rooms[0].code, "basic");

  const g = await connect(h, "basic", "guest");
  const gw = msgs(g.client)[0];
  assert.equal(gw.type, "welcome");
  assert.equal(gw.needPass, false);
  assert.equal(gw.admin, false);
  const gid = gw.id;

  const vj = ofType(host.client, "viewer-joined");
  assert.equal(vj.length, 1);
  assert.equal(vj[0].id, gid);
  assert.equal(vj[0].admin, false);
  assert.deepEqual(ofType(g.client, "host-ready"), [{ type: "host-ready" }]);

  const list2 = await h.dirFetch("/list");
  assert.equal(list2.rooms[0].viewers, 1);
  // 认证标记写入 storage：host 刷新后观看端免重输口令
  assert.ok(await h.room("basic").ctx.storage.get("ann:" + gid));
});

test("信令路由：指定 to 单播并剥掉 to、广播、guest 消息盖 from", async () => {
  const h = new Harness();
  const host = await connect(h, "route", "host");
  const g1 = await connect(h, "route", "guest");
  const g2 = await connect(h, "route", "guest");
  const id1 = msgs(g1.client)[0].id;
  const id2 = msgs(g2.client)[0].id;
  assert.notEqual(id1, id2);

  await send(host.server, { type: "sdp", to: id2, sdp: "offer-v2" });
  assert.deepEqual(ofType(g1.client, "sdp"), []);
  const g2sdp = ofType(g2.client, "sdp");
  assert.equal(g2sdp.length, 1);
  assert.equal(g2sdp[0].sdp, "offer-v2");
  assert.ok(!("to" in g2sdp[0]));

  await send(host.server, { type: "ice", candidate: "cand" });
  assert.equal(ofType(g1.client, "ice").length, 1);
  assert.equal(ofType(g2.client, "ice").length, 1);

  await send(g1.server, { type: "sdp", sdp: "answer-g1" });
  const toHost = ofType(host.client, "sdp");
  assert.equal(toHost.length, 1);
  assert.equal(toHost[0].from, id1);
  assert.equal(toHost[0].sdp, "answer-g1");

  await send(g2.server, { type: "bye" });
  const bye = ofType(host.client, "bye");
  assert.equal(bye.length, 1);
  assert.equal(bye[0].from, id2);

  await send(host.server, { type: "audio-state", on: true });
  assert.equal(ofType(g1.client, "audio-state").length, 1);
  assert.equal(ofType(g2.client, "audio-state").length, 1);

  // 未知类型、坏 JSON、超长消息一律忽略
  await send(g1.server, { type: "hack" });
  await sendRaw(g1.server, "{oops");
  await sendRaw(g1.server, "x".repeat(128 * 1024 + 1));
  await send(g1.server, { type: "sdp", sdp: "still-alive" });
  assert.deepEqual(ofType(g1.client, "error"), []);
  const still = ofType(host.client, "sdp");
  assert.equal(still.length, 2);
  assert.equal(still[1].sdp, "still-alive");
});

test("连接关闭：guest 断开通知 host 并清认证标记；host 断开广播 host-left 并注销目录", async () => {
  const h = new Harness();
  const host = await connect(h, "lifecycle", "host");
  const g1 = await connect(h, "lifecycle", "guest");
  const g2 = await connect(h, "lifecycle", "guest"); // 保持在线，用于观察 host 离场广播
  const gid = msgs(g1.client)[0].id;

  g1.client.close(1000, "gone");
  await flush();
  assert.deepEqual(ofType(host.client, "viewer-left").map((m) => m.id), [gid]);
  assert.equal(await h.room("lifecycle").ctx.storage.get("ann:" + gid), undefined);

  host.client.close(1000, "done");
  await flush();
  assert.equal(ofType(g2.client, "host-left").length, 1);
  assert.equal((await h.dirFetch("/list")).rooms.length, 0);
});

test("房间不存在与共享端离线的区分", async () => {
  const h = new Harness();
  const ghost = await connect(h, "ghost", "guest");
  const gm = msgs(ghost.client);
  assert.equal(gm[0].type, "welcome"); // welcome 先发，随后才是房间不存在
  assert.deepEqual(gm[1], { type: "room-not-found" });
  assert.deepEqual(ghost.client.closeFrames, [{ code: 4004, reason: "room not found" }]);

  const host = await connect(h, "offline", "host");
  host.client.close(1000, "done");
  await flush();
  const g = await connect(h, "offline", "guest");
  assert.deepEqual(ofType(g.client, "host-offline"), [{ type: "host-offline" }]);
  assert.equal(g.client.closeFrames.length, 0);
});

test("容量上限：8 个观看端后 room-full(4003)，管理员隐身不占座", async () => {
  const h = new Harness();
  const host = await connect(h, "full", "host");
  for (let i = 0; i < 8; i++) {
    const g = await connect(h, "full", "guest");
    assert.equal(ofType(g.client, "host-ready").length, 1);
  }
  const ninth = await connect(h, "full", "guest");
  assert.deepEqual(msgs(ninth.client), [{ type: "error", reason: "room-full", max: 8 }]);
  assert.deepEqual(ninth.client.closeFrames, [{ code: 4003, reason: "room full" }]);

  const admin = await connect(h, "full", "admin", { token: await adminToken("test-admin-pass") });
  const aw = msgs(admin.client)[0];
  assert.equal(aw.admin, true);
  const vj = ofType(host.client, "viewer-joined").at(-1);
  assert.equal(vj.admin, true);
  assert.equal((await h.dirFetch("/list")).rooms[0].viewers, 8);
});

// ---------- RoomDO：host 鉴权 ----------

test("host 鉴权：首连绑定 secret，缺失/错误拒绝(4006)，正确 secret 顶替重连", async () => {
  const h = new Harness();
  const host1 = await connect(h, "auth", "host");
  const secret = msgs(host1.client)[0].hostSecret;
  assert.match(secret, /^[0-9a-f]{64}$/); // 助手未带 hs：服务端代生成并绑定

  const host2 = await connect(h, "auth", "host"); // 助手自动出示 secret → 顶替成功
  assert.deepEqual(host1.client.closeFrames, [{ code: 4002, reason: "replaced" }]);
  assert.equal(host2.status, 101);
  assert.equal(msgs(host2.client)[0].hostSecret, undefined); // 已绑定：welcome 不再下发

  // 错误 secret：先发 error 再 close(4006)
  const bad = await connect(h, "auth", "host", { hostSecret: "f".repeat(64) });
  assert.deepEqual(msgs(bad.client), [{ type: "error", reason: "host-auth-failed" }]);
  assert.deepEqual(bad.client.closeFrames, [{ code: 4006, reason: "host auth failed" }]);

  // 缺失 secret（旧客户端 / 只知道房间码的陌生人）：同样拒绝，且在座共享端不受影响
  const missing = await connect(h, "auth", "host", { hostSecret: null });
  assert.deepEqual(msgs(missing.client), [{ type: "error", reason: "host-auth-failed" }]);
  assert.equal(host2.client.closeFrames.length, 0); // 鉴权失败不踢在座共享端

  // 客户端自带 secret 的房间：首连即绑定客户端提供的值
  const h2 = new Harness();
  const own = await connect(h2, "own", "host", { hostSecret: "a".repeat(64) });
  assert.equal(msgs(own.client)[0].hostSecret, undefined);
  const again = await connect(h2, "own", "host", { hostSecret: "a".repeat(64) });
  assert.equal(again.status, 101);
  const wrongOwn = await connect(h2, "own", "host", { hostSecret: "b".repeat(64) });
  assert.deepEqual(msgs(wrongOwn.client), [{ type: "error", reason: "host-auth-failed" }]);

  // guest 连接不受 host 鉴权影响
  const g = await connect(h2, "own", "guest");
  assert.equal(ofType(g.client, "host-ready").length, 1);
});

// ---------- RoomDO：房间口令 ----------

test("房间口令：认证成功与失败、重复 join-pass 不重复通告", async () => {
  const h = new Harness();
  const host = await connect(h, "pass", "host");
  await send(host.server, { type: "room-pass", pass: "abcd" });

  const g1 = await connect(h, "pass", "guest");
  assert.equal(msgs(g1.client)[0].needPass, true);
  assert.equal(ofType(host.client, "viewer-joined").length, 0);
  assert.equal(ofType(g1.client, "host-ready").length, 0);

  // 错误口令：回 bad-pass，第 1 次不断线
  await send(g1.server, { type: "join-pass", pass: "wrong" });
  assert.deepEqual(ofType(g1.client, "error"), [{ type: "error", reason: "bad-pass" }]);
  assert.equal(g1.client.closeFrames.length, 0);

  await send(g1.server, { type: "join-pass", pass: "abcd" });
  assert.equal(ofType(host.client, "viewer-joined").length, 1);
  assert.equal(ofType(g1.client, "host-ready").length, 1);

  // 已认证后重复认证不重复通告
  await send(g1.server, { type: "join-pass", pass: "abcd" });
  assert.equal(ofType(host.client, "viewer-joined").length, 1);
});

test("口令登记窗口：guest 落窗暂缓，room-pass 到达后统一 need-pass", async () => {
  const h = new Harness();
  const host = await connect(h, "pass-window", "host", { deferPass: true });
  const g = await connect(h, "pass-window", "guest");
  // host 已连接但尚未登记口令：观看端暂缓通告
  assert.equal(ofType(host.client, "viewer-joined").length, 0);
  await send(host.server, { type: "room-pass", pass: "xyzw" });
  assert.deepEqual(ofType(g.client, "need-pass"), [{ type: "need-pass" }]);
  assert.equal(ofType(host.client, "viewer-joined").length, 0);
  await send(g.server, { type: "join-pass", pass: "xyzw" });
  assert.equal(ofType(host.client, "viewer-joined").length, 1);
});

test("口令连错 5 次：错误消息先于 close(4005) 帧", async () => {
  const h = new Harness();
  const host = await connect(h, "brute", "host");
  await send(host.server, { type: "room-pass", pass: "xyzw" });
  const g = await connect(h, "brute", "guest");
  for (let i = 0; i < 5; i++) await send(g.server, { type: "join-pass", pass: "bad" });
  assert.equal(ofType(g.client, "error").length, 5);
  assert.deepEqual(g.client.closeFrames, [{ code: 4005, reason: "too many attempts" }]);
});

// ---------- RoomDO：管理员 ----------

test("管理员隐身：令牌校验、绕过口令、按 guest 路由", async () => {
  const h = new Harness();
  const host = await connect(h, "adm", "host");
  await send(host.server, { type: "room-pass", pass: "abcd" });

  const bad = await connect(h, "adm", "admin", { token: "garbage" });
  assert.equal(bad.status, 403);

  const admin = await connect(h, "adm", "admin", { token: await adminToken("test-admin-pass") });
  const aw = msgs(admin.client)[0];
  assert.equal(aw.admin, true);
  assert.equal(aw.needPass, false);
  const vj = ofType(host.client, "viewer-joined").at(-1);
  assert.equal(vj.admin, true);

  // admin 的媒体信令按 guest 路由（盖 from）
  await send(admin.server, { type: "sdp", sdp: "admin-answer" });
  const toHost = ofType(host.client, "sdp").at(-1);
  assert.equal(toHost.from, aw.id);
});

// ---------- RoomDO：host 会话恢复 ----------

test("host 刷新顶替：旧连接 4002，不广播 host-left/resumed，靠 rejoin 重建", async () => {
  const h = new Harness();
  const host1 = await connect(h, "refresh", "host");
  const g = await connect(h, "refresh", "guest");
  const gid = msgs(g.client)[0].id;
  assert.equal(ofType(host1.client, "viewer-joined").length, 1);

  const host2 = await connect(h, "refresh", "host");
  assert.deepEqual(host1.client.closeFrames, [{ code: 4002, reason: "replaced" }]);
  await flush();
  assert.equal(ofType(g.client, "host-left").length, 0);
  assert.equal(ofType(g.client, "host-ready").length, 1); // 仅首连那一次
  assert.equal(ofType(host2.client, "viewer-joined").length, 0); // 已认证的不重复通告
  assert.equal((await h.dirFetch("/list")).rooms.length, 1); // 顶替不注销目录

  await send(g.server, { type: "rejoin" });
  const vj = ofType(host2.client, "viewer-joined");
  assert.equal(vj.length, 1);
  assert.equal(vj[0].id, gid);
});

test("全新 host 会话：向已认证观看端广播 host-ready(resumed)", async () => {
  const h = new Harness();
  const host1 = await connect(h, "resume", "host");
  const g1 = await connect(h, "resume", "guest");
  const g2 = await connect(h, "resume", "guest");
  assert.equal(ofType(host1.client, "viewer-joined").length, 2);

  host1.client.close(1000, "bye");
  await flush();
  assert.equal(ofType(g1.client, "host-left").length, 1);
  assert.equal(ofType(g2.client, "host-left").length, 1);

  const host2 = await connect(h, "resume", "host");
  await flush();
  assert.equal(ofType(g1.client, "host-ready").at(-1).resumed, true);
  assert.equal(ofType(g2.client, "host-ready").at(-1).resumed, true);
  assert.equal(ofType(host2.client, "viewer-joined").length, 0);

  // 新观看端随后正常加入，不受 resumed 广播影响
  const g3 = await connect(h, "resume", "guest");
  assert.equal(ofType(host2.client, "viewer-joined").length, 1);
  assert.equal(ofType(g3.client, "host-ready").length, 1);
});

// ---------- RoomDO：封面帧与心跳 ----------

test("封面帧：仅 host 可传、受限格式与大小、存入目录", async () => {
  const h = new Harness();
  const host = await connect(h, "cover", "host");
  const g = await connect(h, "cover", "guest");
  const tinyJpeg = "data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/";

  await send(g.server, { type: "cover", data: tinyJpeg }); // guest 传 → 忽略
  await send(host.server, { type: "cover", data: "data:text/html;base64,PGI+" }); // 格式拒绝
  await send(host.server, { type: "cover", data: "data:image/jpeg;base64," + "A".repeat(80_000) }); // 超限
  assert.equal((await h.dirFetch("/list")).rooms[0].cover ?? null, null);

  await send(host.server, { type: "cover", data: tinyJpeg });
  assert.equal((await h.dirFetch("/list")).rooms[0].cover, tinyJpeg);
});

test("ping 心跳：host 走 register 自愈目录，guest 只 touch 不建条目", async () => {
  const h = new Harness();
  const host = await connect(h, "ping", "host");
  const g = await connect(h, "ping", "guest");
  assert.equal((await h.dirFetch("/list")).rooms.length, 1);

  // 模拟旧 host 连接的 unregister 晚到把条目删掉
  await h.dirFetch("/unregister", { code: "ping" });
  assert.deepEqual(await h.dirFetch("/exists", { code: "ping" }), { exists: false });

  await send(g.server, { type: "ping" });
  assert.deepEqual(await h.dirFetch("/exists", { code: "ping" }), { exists: false });

  await send(host.server, { type: "ping" });
  assert.deepEqual(await h.dirFetch("/exists", { code: "ping" }), { exists: true });
});

// ---------- DirectoryDO ----------

test("目录 DO：register/touch/exists/cover/unregister/list 与 20 分钟 GC", async () => {
  const h = new Harness();
  await h.dirFetch("/register", { code: "dir-a", viewers: 2 });
  await h.dirFetch("/register", { code: "dir-b", viewers: 0 });
  let list = await h.dirFetch("/list");
  assert.deepEqual(new Set(list.rooms.map((r) => r.code)), new Set(["dir-a", "dir-b"]));

  // touch 不得凭空创建条目
  await h.dirFetch("/touch", { code: "ghost-room", viewers: 3 });
  assert.equal((await h.dirFetch("/list")).rooms.length, 2);
  await h.dirFetch("/touch", { code: "dir-a", viewers: 5 });
  assert.equal((await h.dirFetch("/list")).rooms.find((r) => r.code === "dir-a").viewers, 5);

  // 封面：合法写入并 join 进 list，非法格式拒绝
  const img = "data:image/png;base64,iVBORw0KGgo=";
  assert.deepEqual(await h.dirFetch("/cover", { code: "dir-a", data: img }), { ok: true });
  assert.equal((await h.dirFetch("/list")).rooms.find((r) => r.code === "dir-a").cover, img);
  assert.deepEqual(await h.dirFetch("/cover", { code: "dir-a", data: "data:text/plain;base64,aGk=" }), { ok: false });
  assert.deepEqual(await h.dirFetch("/cover", { data: img }), { ok: false }); // 缺房间码

  assert.deepEqual(await h.dirFetch("/exists", { code: "dir-a" }), { exists: true });

  // 时间前移 21 分钟：list GC 清掉两个房间（连同封面）
  const realNow = Date.now;
  try {
    Date.now = () => realNow() + 21 * 60 * 1000;
    assert.equal((await h.dirFetch("/list")).rooms.length, 0);
    assert.deepEqual(await h.dirFetch("/exists", { code: "dir-a" }), { exists: false });
  } finally {
    Date.now = realNow;
  }
  assert.deepEqual(await h.dirFetch("/unregister", { code: "dir-a" }), { ok: true });
});

test("目录 DO：alarm 定时 GC 清理失效房间", async () => {
  const h = new Harness();
  await h.dirFetch("/register", { code: "stale", viewers: 1 });
  const realNow = Date.now;
  try {
    Date.now = () => realNow() + 21 * 60 * 1000;
    await h.directory.alarm();
    assert.equal((await h.dirFetch("/list")).rooms.length, 0);
    assert.ok(h.dirCtx.storage.alarms.length >= 2); // 构造时 + alarm 末尾各排一次
  } finally {
    Date.now = realNow;
  }
});

// ---------- 远程协助模式（remote.ohtoai.top） ----------

test("远程协助：1 对 1 容量、独立目录、拒绝管理员隐身", async () => {
  const h = new Harness();
  const host = await connect(h, "assist", "host", { doName: "remote:assist" });
  const welcome = msgs(host.client)[0];
  assert.equal(welcome.mode, "remote");
  assert.equal(welcome.max, 1);

  const g = await connect(h, "assist", "guest", { doName: "remote:assist" });
  assert.equal(ofType(g.client, "host-ready").length, 1);
  assert.equal(ofType(host.client, "viewer-joined").length, 1);

  const second = await connect(h, "assist", "guest", { doName: "remote:assist" });
  assert.deepEqual(msgs(second.client), [{ type: "error", reason: "room-full", max: 1 }]);
  assert.deepEqual(second.client.closeFrames, [{ code: 4003, reason: "room full" }]);

  // 协助会话只登记在 remote:global，不进入管理台使用的直播目录
  assert.equal((await h.dirFetch("/list")).rooms.length, 0);
  const remoteList = await h.dirFetch("/list", null, "remote:global");
  assert.equal(remoteList.rooms.length, 1);
  assert.equal(remoteList.rooms[0].code, "assist");

  // 即使持有合法管理员令牌，也不能隐身进入协助房间
  const admin = await connect(h, "assist", "admin", {
    doName: "remote:assist",
    token: await adminToken("test-admin-pass"),
  });
  assert.equal(admin.status, 403);
});

test("远程协助：封面帧被忽略，且不同步到直播目录", async () => {
  const h = new Harness();
  const tinyJpeg = "data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/";
  const host = await connect(h, "assist-cover", "host", { doName: "remote:assist-cover" });
  await send(host.server, { type: "cover", data: tinyJpeg });

  const remoteList = await h.dirFetch("/list", null, "remote:global");
  assert.equal(remoteList.rooms[0].cover ?? null, null);
  assert.equal((await h.dirFetch("/list")).rooms.length, 0);
});

test("远程协助：同一房间码在 live / remote 下是不同 DO，互不串线", async () => {
  const h = new Harness();
  const liveHost = await connect(h, "same-code", "host");
  assert.equal(msgs(liveHost.client)[0].mode, "live");

  const remoteHost = await connect(h, "same-code", "host", { doName: "remote:same-code" });
  assert.equal(msgs(remoteHost.client)[0].mode, "remote");
  assert.equal(msgs(remoteHost.client)[0].max, 1);
  assert.notEqual(msgs(liveHost.client)[0].hostSecret, msgs(remoteHost.client)[0].hostSecret);

  // live 端仍可满 8 人；remote 房间不受影响且上限为 1
  const liveGuest = await connect(h, "same-code", "guest");
  assert.equal(ofType(liveGuest.client, "host-ready").length, 1);
  const remoteGuest = await connect(h, "same-code", "guest", { doName: "remote:same-code" });
  assert.equal(ofType(remoteGuest.client, "host-ready").length, 1);

  // 真实隔离证据：两份独立 storage，一侧登记的口令哈希对另一侧不可见
  await send(liveHost.server, { type: "room-pass", pass: "livepass" });
  const liveHash = await h.room("same-code").ctx.storage.get("passHash");
  assert.match(liveHash, /^[0-9a-f]{64}$/);
  assert.equal(await h.room("remote:same-code").ctx.storage.get("passHash"), null);
});

// ---------- Worker 入口 ----------

test("Worker 入口：/ws 房间码校验、admin 登录限流、/admin/rooms 鉴权", async () => {
  const h = new Harness();
  const env = {
    ...h.env(),
    ROOM: { idFromName: (n) => n, get: (id) => ({ fetch: (req) => h.room(id).fetch(req) }) },
  };

  const badRoom = await worker.fetch(new FakeRequest("https://worker.local/ws?room=ab"), env);
  assert.equal(badRoom.status, 400);

  // 未配置管理员密码：登录功能关闭
  const noAdmin = await worker.fetch(
    new FakeRequest("https://worker.local/admin/login", { method: "POST", body: JSON.stringify({ password: "x" }) }),
    { ...env, ADMIN_PASSWORD: undefined },
  );
  assert.deepEqual(await noAdmin.json(), { enabled: false });

  const login = await worker.fetch(
    new FakeRequest("https://worker.local/admin/login", { method: "POST", body: JSON.stringify({ password: "test-admin-pass" }) }),
    env,
  );
  assert.equal(login.status, 200);
  const { token } = await login.json();
  assert.match(token, /^\d+\.[A-Za-z0-9_-]+$/);

  const forbidden = await worker.fetch(new FakeRequest("https://worker.local/admin/rooms"), env);
  assert.equal(forbidden.status, 403);
  await connect(h, "entry", "host");
  const rooms = await worker.fetch(
    new FakeRequest(`https://worker.local/admin/rooms?token=${encodeURIComponent(token)}`),
    env,
  );
  assert.equal((await rooms.json()).rooms[0].code, "entry");

  // 登录限流：每 IP 15 分钟 10 次（上面已用 1 次），第 11 次起 429
  let last;
  for (let i = 0; i < 9; i++) {
    last = await worker.fetch(
      new FakeRequest("https://worker.local/admin/login", { method: "POST", body: JSON.stringify({ password: "wrong" }) }),
      env,
    );
  }
  assert.equal(last.status, 401);
  const over = await worker.fetch(
    new FakeRequest("https://worker.local/admin/login", { method: "POST", body: JSON.stringify({ password: "wrong" }) }),
    env,
  );
  assert.equal(over.status, 429);
});

test("Worker 入口：TURN 凭证在未配置时返回 enabled:false", async () => {
  const h = new Harness();
  const res = await worker.fetch(new FakeRequest("https://worker.local/turn-creds?room=abcdef"), h.env());
  assert.deepEqual(await res.json(), { enabled: false });
});

test("Worker 入口：TURN 凭证只发活跃房间并按模式打 customIdentifier", async () => {
  const h = new Harness();
  await connect(h, "turnroom", "host");                                 // 注册进直播目录 global
  await connect(h, "turnroom", "host", { doName: "remote:turnroom" });  // 注册进协助目录 remote:global
  const env = { ...h.env(), TURN_KEY_ID: "test-key", TURN_KEY_API_TOKEN: "test-token" };
  const calls = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    calls.push({ url: String(url), body: JSON.parse(init.body) });
    return new RealResponse(JSON.stringify({ iceServers: [{ urls: "turn:test" }] }), { status: 200 });
  };
  try {
    const live = await worker.fetch(new FakeRequest("https://worker.local/turn-creds?room=turnroom"), env);
    assert.deepEqual(await live.json(), { enabled: true, iceServers: [{ urls: "turn:test" }] });
    const remote = await worker.fetch(new FakeRequest("https://remote.ohtoai.top/turn-creds?room=turnroom"), env);
    assert.deepEqual(await remote.json(), { enabled: true, iceServers: [{ urls: "turn:test" }] });
    // 未注册房间不签发
    const ghost = await worker.fetch(new FakeRequest("https://worker.local/turn-creds?room=ghostroom"), env);
    assert.deepEqual(await ghost.json(), { enabled: false, reason: "room-not-active" });
  } finally {
    globalThis.fetch = realFetch;
  }
  assert.equal(calls.length, 2);
  assert.deepEqual(calls.map((c) => c.body.customIdentifier), ["room:turnroom", "remote:room:turnroom"]);
  assert.ok(calls.every((c) => c.url.startsWith("https://rtc.live.cloudflare.com/")));
});

test("Worker 入口：remote 域名使用独立 DO 且 /admin/* 一律 404", async () => {
  const h = new Harness();
  const env = {
    ...h.env(),
    ROOM: { idFromName: (n) => n, get: (id) => ({ fetch: (req) => h.room(id).fetch(req) }) },
  };
  for (const path of ["/admin", "/admin/login", "/admin/rooms", "/admin/turn-usage"]) {
    const res = await worker.fetch(new FakeRequest("https://remote.ohtoai.top" + path), env);
    assert.equal(res.status, 404);
  }

  const res = await worker.fetch(
    new FakeRequest("https://remote.ohtoai.top/ws?room=assist-code", { headers: { Upgrade: "websocket" } }),
    env,
  );
  assert.equal(res.status, 101);
  const welcome = JSON.parse(res.webSocket.messages[0]);
  assert.equal(welcome.mode, "remote");
  assert.equal(welcome.max, 1);
  assert.ok(h.rooms.has("remote:assist-code")); // DO 实例名带模式前缀
});

// ---------- ohtoai SSO ----------

function ssoEnv() {
  return {
    SSO_ISSUER: "https://sso.example",
    SSO_CLIENT_ID: "screen-copy",
    SSO_CLIENT_SECRET: "client-secret",
    SSO_REDIRECT_URI: "https://live.ohtoai.top/api/sso/callback",
    SSO_INTERNAL_SECRET: "internal-secret",
    SSO_STATE_SECRET: "state-secret-0123456789abcdef",
  };
}

function ssoAuthBinding(allowed = true) {
  return {
    async fetch(request) {
      const url = new URL(request.url);
      if (url.pathname === "/internal/user-permission") {
        const body = await request.json().catch(() => ({}));
        const ok = allowed && body.permission === "screen-copy:admin:access";
        return new RealResponse(JSON.stringify({ allowed: ok }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new RealResponse("Not Found", { status: 404 });
    },
  };
}

function cookieHeader(setCookie) {
  return setCookie.split(";")[0];
}

test("SSO 会话 Cookie：HMAC 签名、随 SSO 过期、篡改/换密钥拒绝、HTTPS 加 Secure", async () => {
  const env = { ...ssoEnv(), SSO_AUTH: ssoAuthBinding(true) };
  const https = new FakeRequest("https://live.ohtoai.top/admin");
  const expiresAt = Math.floor(Date.now() / 1000) + 7 * 86400;
  const cookie = await createSsoCookie(
    https,
    env,
    { sub: "user-1", email: "admin@example.com" },
    expiresAt,
  );
  assert.match(cookie, /^screen_admin=/);
  assert.match(cookie, /Path=\//);
  assert.match(cookie, /Max-Age=60479[89]/);
  assert.match(cookie, /HttpOnly/);
  assert.match(cookie, /SameSite=Lax/);
  assert.match(cookie, /Secure/);

  const header = cookieHeader(cookie);
  const [name, value] = header.split("=");
  const read = (cookieValue, readEnv = env) => readSsoIdentity(
    new FakeRequest("https://live.ohtoai.top/admin", {
      headers: { Cookie: `${name}=${cookieValue}` },
    }),
    readEnv,
  );
  const identity = await read(value);
  assert.equal(identity.email, "admin@example.com");
  assert.equal(identity.sub, "user-1");
  assert.ok(identity.exp > Date.now() + 6.9 * 24 * 3600 * 1000);

  // 签名或密钥不匹配一律拒绝
  const tampered = value.slice(0, -1) + (value.endsWith("A") ? "B" : "A");
  assert.equal(await read(tampered), null);
  assert.equal(await read(value, { SSO_STATE_SECRET: "another-secret-0123456789" }), null);
  assert.equal(await read(value, {}), null);
  // 无 Cookie / 坏 Cookie
  assert.equal(await readSsoIdentity(https, env), null);
  assert.equal(await read("garbage"), null);

  // 本地 http 不加 Secure；clear 立即过期
  const local = await createSsoCookie(
    new FakeRequest("http://127.0.0.1:8798/admin"),
    env,
    { sub: "user-1", email: "local@example.com" },
    expiresAt,
  );
  assert.ok(!/;\s*Secure/.test(local));
  const cleared = clearSsoCookie(https);
  assert.match(cleared, /^screen_admin=;/);
  assert.match(cleared, /Max-Age=0/);
});

test("Worker SSO：status、/admin/* 接受同源 Cookie、logout 清除 Cookie", async () => {
  const h = new Harness();
  const env = {
    ...h.env(),
    ...ssoEnv(),
    SSO_AUTH: ssoAuthBinding(true),
    ROOM: { idFromName: (n) => n, get: (id) => ({ fetch: (req) => h.room(id).fetch(req) }) },
  };
  await connect(h, "sso-api", "host");

  const anonymous = await worker.fetch(new FakeRequest("https://worker.local/api/sso/status"), env);
  assert.deepEqual(await anonymous.json(), { authenticated: false, authorized: false, email: null, enabled: true });

  const setCookie = await createSsoCookie(
    new FakeRequest("https://worker.local/admin"),
    env,
    { sub: "user-1", email: "admin@example.com" },
    Math.floor(Date.now() / 1000) + 7 * 86400,
  );
  const cookie = cookieHeader(setCookie);
  const status = await worker.fetch(
    new FakeRequest("https://worker.local/api/sso/status", { headers: { Cookie: cookie } }),
    env,
  );
  assert.deepEqual(await status.json(), {
    authenticated: true, authorized: true, email: "admin@example.com", enabled: true,
  });

  // 同源 Cookie：不带 token 也能读房间列表
  const rooms = await worker.fetch(
    new FakeRequest("https://worker.local/admin/rooms", { headers: { Cookie: cookie } }),
    env,
  );
  assert.equal(rooms.status, 200);
  assert.equal((await rooms.json()).rooms[0].code, "sso-api");
  const turn = await worker.fetch(
    new FakeRequest("https://worker.local/admin/turn-usage", { headers: { Cookie: cookie } }),
    env,
  );
  assert.equal(turn.status, 200); // 未配置分析凭据 → enabled:false，但鉴权已通过
  assert.equal((await turn.json()).enabled, false);

  // 跨源 Cookie（Origin/Sec-Fetch-Site）拒绝
  const crossOrigin = await worker.fetch(
    new FakeRequest("https://worker.local/admin/rooms", {
      headers: { Cookie: cookie, Origin: "https://evil.example" },
    }),
    env,
  );
  assert.equal(crossOrigin.status, 403);
  const crossSite = await worker.fetch(
    new FakeRequest("https://worker.local/admin/rooms", {
      headers: { Cookie: cookie, "Sec-Fetch-Site": "cross-site" },
    }),
    env,
  );
  assert.equal(crossSite.status, 403);

  // 登出：返回 JSON 并下发 Max-Age=0 的 screen_admin
  const logout = await worker.fetch(
    new FakeRequest("https://worker.local/api/sso/logout", {
      method: "POST",
      headers: { Cookie: cookie },
    }),
    env,
  );
  assert.equal(logout.status, 200);
  assert.deepEqual(await logout.json(), { ok: true });
  const cleared = logout.headers.getSetCookie();
  assert.ok(cleared.some((c) => c.startsWith("screen_admin=;") && /Max-Age=0/.test(c)));
});

test("Worker SSO：登录返回 302 与 state Cookie；未配置/远程域名回退", async () => {
  const env = ssoEnv();
  const login = await worker.fetch(
    new FakeRequest("https://live.ohtoai.top/api/sso/login", {
      headers: { Accept: "text/html" },
    }),
    env,
  );
  assert.equal(login.status, 302);
  const target = new URL(login.headers.get("Location"));
  assert.equal(target.origin, "https://sso.example");
  assert.equal(target.pathname, "/authorize");
  assert.equal(target.searchParams.get("client_id"), "screen-copy");
  assert.equal(target.searchParams.get("redirect_uri"), "https://live.ohtoai.top/api/sso/callback");
  assert.equal(target.searchParams.get("response_type"), "code");
  assert.equal(target.searchParams.get("code_challenge_method"), "S256");
  assert.ok(target.searchParams.get("state"));
  assert.ok(target.searchParams.get("code_challenge"));
  const stateCookies = login.headers.getSetCookie();
  assert.ok(stateCookies.some((c) => c.startsWith("sso_admin_state=") && /HttpOnly/.test(c)));

  // 未配置：回管理页并带错误码
  const off = await worker.fetch(new FakeRequest("https://live.ohtoai.top/api/sso/login"), {});
  assert.equal(off.status, 302);
  assert.equal(off.headers.get("Location"), "/admin?sso_error=sso_not_configured");

  // 回调失败（缺少 state Cookie）也应回 /admin?sso_error=…
  const callback = await worker.fetch(
    new FakeRequest("https://live.ohtoai.top/api/sso/callback?state=x&code=y"),
    env,
  );
  assert.equal(callback.status, 302);
  assert.match(callback.headers.get("Location"), /^\/admin\?sso_error=/);

  // SSO 路由只属于直播 origin
  for (const path of ["/api/sso/login", "/api/sso/callback", "/api/sso/status", "/api/sso/logout"]) {
    const res = await worker.fetch(new FakeRequest("https://remote.ohtoai.top" + path), env);
    assert.equal(res.status, 404);
  }
});

test("Worker SSO：回调兑换 code、校验身份并签发 screen_admin", async () => {
  const h = new Harness();
  const env = {
    ...h.env(),
    SSO_ISSUER: "http://127.0.0.1:9999",
    SSO_CLIENT_ID: "screen-copy",
    SSO_CLIENT_SECRET: "client-secret",
    SSO_REDIRECT_URI: "http://127.0.0.1:8798/api/sso/callback",
    SSO_INTERNAL_SECRET: "internal-secret",
    SSO_STATE_SECRET: "state-secret-0123456789abcdef",
    ROOM: { idFromName: (n) => n, get: (id) => ({ fetch: (req) => h.room(id).fetch(req) }) },
  };
  await connect(h, "sso-cb", "host");

  const login = await worker.fetch(new FakeRequest("http://127.0.0.1:8798/api/sso/login"), env);
  assert.equal(login.status, 302);
  const stateCookie = login.headers.getSetCookie()
    .find((c) => c.startsWith("sso_admin_state="));
  assert.ok(stateCookie);
  const state = new URL(login.headers.get("Location")).searchParams.get("state");
  assert.ok(state);

  const calls = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    calls.push({ url: String(url), body: String(init.body || "") });
    if (String(url).endsWith("/token")) {
      return new RealResponse(JSON.stringify({ access_token: "test-access-token" }), { status: 200 });
    }
    if (String(url).endsWith("/internal/validate")) {
      return new RealResponse(
        JSON.stringify({
          active: true,
          sub: "user-1",
          email: "admin@example.com",
          permissions: ["screen-copy:admin:access"],
          sso_session_exp: Math.floor(Date.now() / 1000) + 7 * 86400,
        }),
        { status: 200 },
      );
    }
    throw new Error("unexpected fetch " + url);
  };
  let callback;
  try {
    callback = await worker.fetch(
      new FakeRequest(
        `http://127.0.0.1:8798/api/sso/callback?state=${encodeURIComponent(state)}&code=test-code`,
        { headers: { Cookie: stateCookie.split(";")[0] } },
      ),
      env,
    );
  } finally {
    globalThis.fetch = realFetch;
  }

  assert.equal(callback.status, 302);
  assert.equal(callback.headers.get("Location"), "/admin");
  const setCookies = callback.headers.getSetCookie();
  const adminCookie = setCookies.find((c) => c.startsWith("screen_admin="));
  assert.ok(adminCookie);
  assert.match(adminCookie, /Max-Age=60479[89]/);
  assert.match(adminCookie, /HttpOnly/);
  assert.match(adminCookie, /SameSite=Lax/);
  assert.ok(setCookies.some((c) => c.startsWith("sso_admin_state=;") && /Max-Age=0/.test(c)));

  // 兑换与身份校验都打到 issuer（本地回环 → 测试桩 fetch）
  assert.equal(calls.length, 2);
  assert.ok(calls[0].url.endsWith("/token"));
  assert.match(calls[0].body, /grant_type=authorization_code/);
  assert.match(calls[0].body, /code=test-code/);
  assert.ok(calls[1].url.endsWith("/internal/validate"));

  // 回调签发的 Cookie 可用于 status / 管理接口
  env.SSO_AUTH = ssoAuthBinding(true);
  const adminHeader = adminCookie.split(";")[0];
  const status = await worker.fetch(
    new FakeRequest("http://127.0.0.1:8798/api/sso/status", { headers: { Cookie: adminHeader } }),
    env,
  );
  assert.deepEqual(await status.json(), {
    authenticated: true, authorized: true, email: "admin@example.com", enabled: true,
  });
  const rooms = await worker.fetch(
    new FakeRequest("http://127.0.0.1:8798/admin/rooms", { headers: { Cookie: adminHeader } }),
    env,
  );
  assert.equal(rooms.status, 200);
  assert.equal((await rooms.json()).rooms[0].code, "sso-cb");
});

test("RoomDO 管理员：接受同源 screen_admin Cookie，拒绝跨源 Cookie", async () => {
  const h = new Harness();
  Object.assign(h.env(), ssoEnv(), { SSO_AUTH: ssoAuthBinding(true) });
  const host = await connect(h, "sso-adm", "host");
  const cookie = cookieHeader(await createSsoCookie(
    new FakeRequest("https://worker.local/admin"),
    h.env(),
    { sub: "user-1", email: "admin@example.com" },
    Math.floor(Date.now() / 1000) + 7 * 86400,
  ));

  const cross = await connect(h, "sso-adm", "admin", {
    headers: { Cookie: cookie, Origin: "https://evil.example" },
  });
  assert.equal(cross.status, 403);

  const admin = await connect(h, "sso-adm", "admin", {
    headers: { Cookie: cookie, Origin: "https://worker.local" },
  });
  assert.equal(admin.status, 101);
  const welcome = msgs(admin.client)[0];
  assert.equal(welcome.admin, true);
  assert.equal(welcome.needPass, false);
  assert.equal(ofType(host.client, "viewer-joined").at(-1).admin, true);
});

// ---------- PWA 图标 ----------

test("PWA 图标运行时兜底：makeIconPng 产出合法 PNG", async () => {
  for (const [size, maskable] of [[192, false], [512, true]]) {
    const png = await makeIconPng(size, maskable);
    assert.ok(png instanceof Uint8Array);
    assert.deepEqual([...png.slice(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10]);
    assert.ok(png.length > size);
  }
});
