/**
 * Stateless OAuth 2.1 / OIDC login helper for admin consoles.
 *
 * The SSO handshake only proves the user's identity. Each app keeps its own
 * signed local admin session; no SSO tokens are stored in the browser.
 */
const STATE_COOKIE = 'sso_admin_state';
const STATE_TTL_MS = 10 * 60 * 1000;
const AUTH_TIMEOUT_MS = 10_000;
const DEFAULT_SCOPES = ['openid', 'profile', 'email'];
export function ssoConfigured(env) {
    return Boolean(env.SSO_ISSUER &&
        env.SSO_CLIENT_ID &&
        env.SSO_CLIENT_SECRET &&
        env.SSO_REDIRECT_URI &&
        env.SSO_INTERNAL_SECRET &&
        env.SSO_STATE_SECRET &&
        env.SSO_STATE_SECRET.length >= 16);
}
export function adminPermission(env) {
    return `${env.SSO_CLIENT_ID || 'screen-copy'}:admin:access`;
}
export function hasSsoPermission(user, permission) {
    if (!user || !Array.isArray(user.permissions) || !permission)
        return false;
    return user.permissions.some((granted) => granted === '*' ||
        granted === permission ||
        (granted.endsWith(':*') && permission.startsWith(granted.slice(0, -1))));
}
const permissionCache = new Map();
const PERMISSION_CACHE_MS = 30_000;
export async function checkSsoUserPermission(env, userId, permission) {
    if (!userId || !permission || !ssoConfigured(env))
        return false;
    const cfg = config(env);
    const cacheKey = `${cfg.issuer}|${cfg.clientId}|${userId}|${permission}`;
    const cached = permissionCache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now())
        return cached.allowed;
    try {
        const response = await authFetch(env, cfg, '/internal/user-permission', {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'X-Internal-Secret': cfg.internalSecret,
                'X-Expected-Client-Id': cfg.clientId,
            },
            body: JSON.stringify({ user_id: userId, permission }),
        });
        if (!response.ok)
            return false;
        const data = (await response.json());
        const allowed = data && data.allowed === true;
        if (permissionCache.size > 1000)
            permissionCache.clear();
        permissionCache.set(cacheKey, {
            allowed,
            expiresAt: Date.now() + PERMISSION_CACHE_MS,
        });
        return allowed;
    }
    catch {
        return false;
    }
}
export async function hasAdminPermission(env, user) {
    const required = adminPermission(env);
    if (hasSsoPermission(user, required))
        return true;
    return checkSsoUserPermission(env, user && user.sub, required);
}
function config(env) {
    if (!ssoConfigured(env)) {
        throw new Error('SSO 未配置');
    }
    return {
        issuer: normalizeIssuer(env.SSO_ISSUER),
        clientId: env.SSO_CLIENT_ID,
        clientSecret: env.SSO_CLIENT_SECRET,
        redirectUri: env.SSO_REDIRECT_URI,
        internalSecret: env.SSO_INTERNAL_SECRET,
        stateSecret: env.SSO_STATE_SECRET,
    };
}
export async function beginSsoLogin(env, request, requestedReturnTo = '/', fallbackPath = '/') {
    const cfg = config(env);
    const returnTo = resolveReturnTo(env, request, requestedReturnTo, fallbackPath);
    const state = randomToken(32);
    const verifier = randomToken(32);
    const challenge = await sha256Base64Url(verifier);
    const stateCookie = await signPayload({
        v: 1,
        state,
        verifier,
        returnTo,
        exp: Date.now() + STATE_TTL_MS,
    }, cfg.stateSecret);
    const url = new URL('/authorize', cfg.issuer);
    url.searchParams.set('client_id', cfg.clientId);
    url.searchParams.set('redirect_uri', cfg.redirectUri);
    url.searchParams.set('response_type', 'code');
    url.searchParams.set('scope', DEFAULT_SCOPES.join(' '));
    url.searchParams.set('state', state);
    url.searchParams.set('code_challenge', challenge);
    url.searchParams.set('code_challenge_method', 'S256');
    const headers = new Headers({
        Location: url.toString(),
        'Cache-Control': 'no-store',
    });
    headers.append('Set-Cookie', serializeCookie(STATE_COOKIE, stateCookie, 600, isSecureRequest(request)));
    return new Response(null, { status: 302, headers });
}
export async function finishSsoLogin(env, request) {
    const clearCookie = serializeCookie(STATE_COOKIE, '', 0, isSecureRequest(request));
    const failure = (error, description) => ({
        ok: false,
        error,
        description,
        setCookies: [clearCookie],
    });
    let cfg;
    try {
        cfg = config(env);
    }
    catch {
        return failure('sso_not_configured');
    }
    const url = new URL(request.url);
    const state = url.searchParams.get('state') || '';
    const rawCookie = parseCookie(request.headers.get('Cookie'), STATE_COOKIE);
    if (!rawCookie)
        return failure('invalid_state', '登录状态已丢失，请重试。');
    const payload = await verifyPayload(rawCookie, cfg.stateSecret);
    if (!payload ||
        payload.v !== 1 ||
        typeof payload.state !== 'string' ||
        typeof payload.verifier !== 'string' ||
        typeof payload.returnTo !== 'string' ||
        typeof payload.exp !== 'number' ||
        payload.exp <= Date.now()) {
        return failure('invalid_state', '登录请求已过期，请重试。');
    }
    if (!state || !timingSafeEqual(state, payload.state)) {
        return failure('invalid_state', 'state 校验失败，请重试。');
    }
    const issuerParam = url.searchParams.get('iss');
    if (issuerParam && normalizeIssuer(issuerParam) !== cfg.issuer) {
        return failure('invalid_issuer', '授权服务器 issuer 不匹配。');
    }
    const oauthError = url.searchParams.get('error');
    if (oauthError) {
        return failure(oauthError, url.searchParams.get('error_description') || undefined);
    }
    const code = url.searchParams.get('code');
    if (!code)
        return failure('missing_code', '没有收到授权码。');
    let tokens;
    try {
        const tokenResponse = await authFetch(env, cfg, '/token', {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body: new URLSearchParams({
                grant_type: 'authorization_code',
                code,
                redirect_uri: cfg.redirectUri,
                client_id: cfg.clientId,
                client_secret: cfg.clientSecret,
                code_verifier: payload.verifier,
            }).toString(),
        });
        if (!tokenResponse.ok) {
            console.error('SSO token exchange failed', tokenResponse.status, await tokenResponse.clone().text());
            return failure('token_exchange_failed', '授权码换取令牌失败。');
        }
        tokens = (await tokenResponse.json());
    }
    catch {
        return failure('sso_unavailable', '无法连接 SSO 授权服务器。');
    }
    if (!tokens.access_token) {
        return failure('token_exchange_failed', '授权服务器没有返回访问令牌。');
    }
    try {
        const validateResponse = await authFetch(env, cfg, '/internal/validate', {
            method: 'POST',
            headers: {
                Authorization: `Bearer ${tokens.access_token}`,
                'X-Internal-Secret': cfg.internalSecret,
                'X-Expected-Client-Id': cfg.clientId,
            },
        });
        if (!validateResponse.ok) {
            console.error('SSO token validation failed', validateResponse.status, await validateResponse.clone().text());
            return failure('invalid_token', '访问令牌校验失败。');
        }
        const identity = (await validateResponse.json());
        if (!identity.active || typeof identity.sub !== 'string') {
            return failure('invalid_token', '访问令牌无效。');
        }
        const now = Math.floor(Date.now() / 1000);
        if (
            typeof identity.sso_session_exp !== 'number' ||
            identity.sso_session_exp <= now
        ) {
            return failure('invalid_token', 'SSO 会话有效期无效。');
        }
        return {
            ok: true,
            user: {
                sub: identity.sub,
                email: identity.email,
                name: identity.name,
                scope: identity.scope || '',
                permissions: Array.isArray(identity.permissions)
                    ? identity.permissions.filter((item) => typeof item === 'string')
                    : [],
            },
            returnTo: payload.returnTo,
            sessionExpiresAt: identity.sso_session_exp,
            setCookies: [clearCookie],
        };
    }
    catch {
        return failure('sso_unavailable', '无法完成身份校验。');
    }
}
async function authFetch(env, cfg, path, init) {
    const url = new URL(path, cfg.issuer).toString();
    const options = {
        ...init,
        signal: AbortSignal.timeout(AUTH_TIMEOUT_MS),
    };
    const allowPublicFallback = env.SSO_ALLOW_PUBLIC_FALLBACK === 'true' || isLoopback(cfg.issuer);
    if (env.SSO_AUTH) {
        try {
            const response = await env.SSO_AUTH.fetch(new Request(url, options));
            // wrangler dev reports a disconnected local binding as a synthesized
            // 503. Local development may fall back to the public issuer.
            if (response.status !== 503 || !allowPublicFallback)
                return response;
            console.warn('SSO_AUTH binding returned 503, using public issuer');
        }
        catch (error) {
            if (!allowPublicFallback)
                throw error;
            console.warn('SSO_AUTH binding unavailable, using public issuer', error);
        }
    }
    else if (!allowPublicFallback) {
        throw new Error('SSO_AUTH Service Binding is required');
    }
    return fetch(url, options);
}
function resolveReturnTo(env, request, requested, fallbackPath) {
    const requestOrigin = new URL(request.url).origin;
    const fallback = new URL(fallbackPath, request.url).toString();
    let target;
    try {
        target = new URL(requested || fallbackPath, request.url);
    }
    catch {
        return fallback;
    }
    if (target.protocol !== 'http:' && target.protocol !== 'https:') {
        return fallback;
    }
    const allowed = new Set((env.SSO_ALLOWED_RETURN_ORIGINS || '')
        .split(',')
        .map((value) => value.trim())
        .filter(Boolean));
    if (target.origin !== requestOrigin && !allowed.has(target.origin)) {
        return fallback;
    }
    return target.toString();
}
function normalizeIssuer(value) {
    return value.replace(/\/+$/, '');
}
function isLoopback(issuer) {
    try {
        const host = new URL(issuer).hostname;
        return (host === 'localhost' ||
            host === '127.0.0.1' ||
            host === '[::1]' ||
            host === '::1');
    }
    catch {
        return false;
    }
}
function isSecureRequest(request) {
    try {
        return new URL(request.url).protocol === 'https:';
    }
    catch {
        return true;
    }
}
function randomToken(bytes) {
    const data = new Uint8Array(bytes);
    crypto.getRandomValues(data);
    return base64UrlEncode(data);
}
async function sha256Base64Url(value) {
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
    return base64UrlEncode(new Uint8Array(digest));
}
async function signPayload(payload, secret) {
    const body = base64UrlEncode(new TextEncoder().encode(JSON.stringify(payload)));
    return `${body}.${await hmacBase64Url(secret, body)}`;
}
async function verifyPayload(value, secret) {
    const dot = value.lastIndexOf('.');
    if (dot <= 0)
        return null;
    const body = value.slice(0, dot);
    const signature = value.slice(dot + 1);
    const expected = await hmacBase64Url(secret, body);
    if (!timingSafeEqual(signature, expected))
        return null;
    try {
        return JSON.parse(base64UrlDecodeToText(body));
    }
    catch {
        return null;
    }
}
async function hmacBase64Url(secret, value) {
    const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    const signature = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(value));
    return base64UrlEncode(new Uint8Array(signature));
}
function base64UrlEncode(bytes) {
    let binary = '';
    for (const byte of bytes)
        binary += String.fromCharCode(byte);
    return btoa(binary)
        .replace(/\+/g, '-')
        .replace(/\//g, '_')
        .replace(/=+$/g, '');
}
function base64UrlDecodeToText(value) {
    const normalized = value.replace(/-/g, '+').replace(/_/g, '/');
    const padded = normalized.padEnd(normalized.length + ((4 - (normalized.length % 4)) % 4), '=');
    return new TextDecoder().decode(Uint8Array.from(atob(padded), (char) => char.charCodeAt(0)));
}
function timingSafeEqual(a, b) {
    const aBytes = new TextEncoder().encode(a);
    const bBytes = new TextEncoder().encode(b);
    let diff = aBytes.length ^ bBytes.length;
    const length = Math.max(aBytes.length, bBytes.length);
    for (let i = 0; i < length; i += 1) {
        diff |= (aBytes[i] || 0) ^ (bBytes[i] || 0);
    }
    return diff === 0;
}
function parseCookie(header, name) {
    if (!header)
        return undefined;
    for (const part of header.split(';')) {
        const index = part.indexOf('=');
        if (index === -1)
            continue;
        if (part.slice(0, index).trim() !== name)
            continue;
        try {
            return decodeURIComponent(part.slice(index + 1).trim());
        }
        catch {
            return part.slice(index + 1).trim();
        }
    }
    return undefined;
}
function serializeCookie(name, value, maxAge, secure) {
    const parts = [
        `${name}=${encodeURIComponent(value)}`,
        'Path=/',
        `Max-Age=${Math.max(0, Math.floor(maxAge))}`,
        'HttpOnly',
        'SameSite=Lax',
    ];
    if (secure)
        parts.push('Secure');
    return parts.join('; ');
}
