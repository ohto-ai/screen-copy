/**
 * ScreenCopy Worker
 *
 * 职责（全部只涉及信令，媒体流走 P2P，不经过本服务）：
 *  1. 托管 public/ 下的静态页面（assets 绑定）
 *  2. /ws —— WebSocket 信令：每个房间码一个 Durable Object 实例，
 *     在「共享端 host」和「观看端 guest」之间转发 SDP offer/answer 与 ICE 候选
 *
 * 信令消息协议（JSON）：
 *  服务端 → 客户端：
 *    {type:"welcome", role}            连接成功，告知自己的角色
 *    {type:"peer-joined"}              发给 host：观看端已就位，可以发起 offer
 *    {type:"peer-ready"}               发给 guest：已进入房间，等待画面
 *    {type:"peer-left"}                对方断开
 *    {type:"error", reason}            出错（如 role-taken：该角色已被占用）
 *  客户端 → 服务端（仅转发给对端，不解析内容）：
 *    {type:"sdp",  kind:"offer"|"answer", sdp:{...}}   非 trickle：ICE 收集完再发
 *    {type:"ice",  candidate:{...}}                    兜底的增量候选
 *    {type:"bye"}                                      主动挂断
 */

const MAX_MESSAGE_BYTES = 128 * 1024;
const RELAYED_TYPES = new Set(["sdp", "ice", "bye"]);

export class RoomDO {
  constructor(ctx, env) {
    this.ctx = ctx;
  }

  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname !== "/ws") return new Response("not found", { status: 404 });
    if (request.headers.get("Upgrade") !== "websocket") {
      return new Response("expected websocket upgrade", { status: 426 });
    }

    const role = url.searchParams.get("role") === "host" ? "host" : "guest";

    // 同角色重连（如页面刷新）：顶掉旧连接。
    // 旧 socket 的 close 事件可能晚于新连接到达 DO，若此时按 role-taken 拒绝，
    // 用户每次刷新都会随机失败。顶掉后客户端靠 5 秒宽限期自愈（见 index.html）。
    for (const old of this.ctx.getWebSockets(role)) {
      try {
        old.close(4002, "replaced");
      } catch {}
    }

    const pair = new WebSocketPair();
    this.ctx.acceptWebSocket(pair[1], [role]);
    pair[1].send(JSON.stringify({ type: "welcome", role }));

    // 两端都到齐：按角色通知（host 收 peer-joined 后发起 offer）
    const otherRole = role === "host" ? "guest" : "host";
    const peers = this.ctx.getWebSockets(otherRole);
    if (peers.length > 0) {
      const hostSock = role === "host" ? pair[1] : peers[0];
      const guestSock = role === "guest" ? pair[1] : peers[0];
      hostSock.send(JSON.stringify({ type: "peer-joined" }));
      guestSock.send(JSON.stringify({ type: "peer-ready" }));
    }

    return new Response(null, { status: 101, webSocket: pair[0] });
  }

  async webSocketMessage(ws, message) {
    if (typeof message !== "string" || message.length > MAX_MESSAGE_BYTES) return;
    let msg;
    try {
      msg = JSON.parse(message);
    } catch {
      return;
    }
    if (!RELAYED_TYPES.has(msg.type)) return;

    const otherRole = this.roleOf(ws) === "host" ? "guest" : "host";
    for (const peer of this.ctx.getWebSockets(otherRole)) {
      try {
        peer.send(message);
      } catch {
        // 对端已断开，忽略
      }
    }
  }

  async webSocketClose(ws, code) {
    // 4002 = 被同角色新连接顶掉（页面刷新），新连接会立刻重建，无需广播
    if (code === 4002) return;
    this.notifyPeerLeft(ws);
  }

  async webSocketError(ws) {
    this.notifyPeerLeft(ws);
  }

  roleOf(ws) {
    try {
      return this.ctx.getTags(ws).includes("host") ? "host" : "guest";
    } catch {
      return "guest";
    }
  }

  notifyPeerLeft(ws) {
    try {
      if (this.ctx.getTags(ws).includes("rejected")) return;
    } catch {
      return;
    }
    const otherRole = this.roleOf(ws) === "host" ? "guest" : "host";
    const data = JSON.stringify({ type: "peer-left" });
    for (const peer of this.ctx.getWebSockets(otherRole)) {
      try {
        peer.send(data);
      } catch {}
    }
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    // TURN 临时凭证签发（Cloudflare Realtime TURN，原 Calls TURN）：
    // 调用官方 API 生成 iceServers（含 username/credential），密钥只存在 Worker Secret。
    // TURN_KEY_ID 为非机密标识（wrangler.toml [vars]），TURN_KEY_API_TOKEN 为 Secret。
    // 未配置或 API 异常时返回 enabled:false，前端退回纯 STUN。
    if (url.pathname === "/turn-creds") {
      const keyId = env.TURN_KEY_ID;
      const apiToken = env.TURN_KEY_API_TOKEN;
      if (!keyId || !apiToken) {
        return Response.json({ enabled: false });
      }
      try {
        const resp = await fetch(
          `https://rtc.live.cloudflare.com/v1/turn/keys/${keyId}/credentials/generate-ice-servers`,
          {
            method: "POST",
            headers: {
              authorization: `Bearer ${apiToken}`,
              "content-type": "application/json",
            },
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

    // 信令入口：/ws?room=CODE&role=host|guest
    if (url.pathname === "/ws") {
      const room = url.searchParams.get("room") || "";
      if (!/^[A-Za-z0-9_-]{4,32}$/.test(room)) {
        return new Response("invalid room code", { status: 400 });
      }
      const id = env.ROOM.idFromName(room);
      return env.ROOM.get(id).fetch(request);
    }

    // 其余路径交给静态资源
    return env.ASSETS.fetch(request);
  },
};
