/**
 * ScreenCopy's signed admin session for ohtoai SSO.
 *
 * The SSO handshake only proves the user's identity. The browser keeps a
 * signed, HttpOnly `screen_admin` cookie; no OAuth access/refresh tokens are
 * stored in the browser. Admin permission is re-checked live against SSO
 * (with a short cache) whenever the cookie is read.
 */

import { adminPermission, checkSsoUserPermission } from "./sso.js";

export async function hasAdminAccess(env, identity) {
  if (!identity || typeof identity.sub !== "string" || !identity.sub) return false;
  return checkSsoUserPermission(env, identity.sub, adminPermission(env));
}

const COOKIE = "screen_admin";

function base64url(bytes) {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function fromBase64url(value) {
  const normalized = value.replace(/-/g, "+").replace(/_/g, "/");
  const padded = normalized.padEnd(normalized.length + ((4 - (normalized.length % 4)) % 4), "=");
  return Uint8Array.from(atob(padded), (char) => char.charCodeAt(0));
}

async function hmac(secret, value) {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signature = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(value));
  return base64url(new Uint8Array(signature));
}

function equals(a, b) {
  const aa = new TextEncoder().encode(a);
  const bb = new TextEncoder().encode(b);
  let diff = aa.length ^ bb.length;
  for (let i = 0; i < Math.max(aa.length, bb.length); i += 1) {
    diff |= (aa[i] || 0) ^ (bb[i] || 0);
  }
  return diff === 0;
}

function parseCookie(header, name) {
  if (!header) return undefined;
  for (const part of header.split(";")) {
    const index = part.indexOf("=");
    if (index === -1) continue;
    if (part.slice(0, index).trim() !== name) continue;
    try {
      return decodeURIComponent(part.slice(index + 1).trim());
    } catch {
      return part.slice(index + 1).trim();
    }
  }
  return undefined;
}

function secret(env) {
  return env.SSO_STATE_SECRET && env.SSO_STATE_SECRET.length >= 16
    ? env.SSO_STATE_SECRET
    : null;
}

async function verifyToken(env, token) {
  const key = secret(env);
  if (!key || !token) return null;
  const dot = token.lastIndexOf(".");
  if (dot <= 0) return null;
  const body = token.slice(0, dot);
  const signature = token.slice(dot + 1);
  if (!equals(signature, await hmac(key, body))) return null;
  try {
    const payload = JSON.parse(new TextDecoder().decode(fromBase64url(body)));
    if (
      !payload ||
      payload.v !== 2 ||
      typeof payload.sub !== "string" ||
      !payload.sub ||
      typeof payload.email !== "string" ||
      !payload.email ||
      typeof payload.exp !== "number" ||
      payload.exp <= Date.now()
    ) {
      return null;
    }
    return { email: payload.email, sub: payload.sub, exp: payload.exp };
  } catch {
    return null;
  }
}

function serializeCookie(request, value, maxAge) {
  const attributes = [
    `${COOKIE}=${encodeURIComponent(value)}`,
    "Path=/",
    `Max-Age=${Math.max(0, Math.floor(maxAge))}`,
    "HttpOnly",
    "SameSite=Lax",
  ];
  if (new URL(request.url).protocol === "https:") attributes.push("Secure");
  return attributes.join("; ");
}

/** Create the Set-Cookie value for a freshly authenticated admin session. */
export async function createSsoCookie(request, env, user, sessionExpiresAt) {
  const key = secret(env);
  if (!key) throw new Error("SSO_STATE_SECRET is not configured");
  const expiresAtMs = sessionExpiresAt * 1000;
  const sub = user && typeof user.sub === "string" ? user.sub : "";
  const email = user && typeof user.email === "string" ? user.email : "";
  if (!sub || !email) throw new Error("SSO 用户信息不完整");
  const payload = {
    v: 2,
    sub: sub.slice(0, 320),
    email: email.slice(0, 320),
    exp: expiresAtMs,
  };
  const body = base64url(new TextEncoder().encode(JSON.stringify(payload)));
  return serializeCookie(
    request,
    `${body}.${await hmac(key, body)}`,
    Math.max(60, Math.floor((expiresAtMs - Date.now()) / 1000)),
  );
}

/** Verify the `screen_admin` cookie. Returns { email, sub, exp } or null. */
export async function readSsoIdentity(request, env) {
  const token = parseCookie(request.headers.get("Cookie"), COOKIE);
  if (!token) return null;
  return verifyToken(env, token);
}

/** Set-Cookie value that removes the admin session. */
export function clearSsoCookie(request) {
  return serializeCookie(request, "", 0);
}
