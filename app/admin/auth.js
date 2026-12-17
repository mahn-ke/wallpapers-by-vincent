// Admin sign-in: OIDC authorization-code flow (PKCE, state, nonce) against
// Keycloak with the confidential client from mahn-ke/repos (modules/oauth_client).
// Only accounts whose access token carries the client role ADMIN_ROLE of
// ADMIN_ROLE_CLIENT (default realm-management/manage-users) get a session;
// sessions are random cookies whose hashes live in SQLite (db.js).
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { createRemoteJWKSet, jwtVerify } from 'jose';

export const SESSION_TTL_MS = 8 * 60 * 60 * 1000;
const FLOW_TTL_MS = 10 * 60 * 1000;
const MAX_FLOWS = 500;

const random = () => randomBytes(32).toString('base64url');
export const same = (a, b) => typeof a === 'string' && typeof b === 'string' &&
  timingSafeEqual(createHash('sha256').update(a).digest(), createHash('sha256').update(b).digest());

export function parseCookies(req) {
  return Object.fromEntries((req.headers.cookie || '').split(';').map((pair) => {
    const index = pair.indexOf('=');
    return index < 0 ? [pair.trim(), ''] : [pair.slice(0, index).trim(), pair.slice(index + 1).trim()];
  }));
}

export function createAuth({ store, issuer, clientId, clientSecret, baseUrl, roleClient, role, now = Date.now, fetchImpl = fetch }) {
  const configured = Boolean(issuer && clientId && clientSecret && baseUrl);
  const base = configured ? baseUrl.replace(/\/+$/, '') : '';
  const origin = configured ? new URL(base).origin : '';
  const secure = base.startsWith('https:');
  const redirectUri = `${base}/admin/callback`;
  const sessionCookie = `${secure ? '__Host-' : ''}wp_admin`;
  const flowCookie = `${secure ? '__Host-' : ''}wp_admin_flow`;
  const flows = new Map();

  const cookie = (name, value, maxAgeMs) =>
    `${name}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${Math.floor(maxAgeMs / 1000)}${secure ? '; Secure' : ''}`;

  let discovery;
  const provider = () => {
    discovery ??= (async () => {
      const response = await fetchImpl(`${issuer.replace(/\/$/, '')}/.well-known/openid-configuration`, { signal: AbortSignal.timeout(10000) });
      if (!response.ok) throw new Error(`OIDC discovery answered ${response.status}`);
      const document = await response.json();
      if (document.issuer !== issuer) throw new Error('OIDC discovery names another issuer');
      return { ...document, keys: createRemoteJWKSet(new URL(document.jwks_uri)) };
    })().catch((error) => {
      discovery = undefined;
      throw error;
    });
    return discovery;
  };

  const dropExpiredFlows = () => {
    for (const [state, flow] of flows) if (flow.expiresAt <= now()) flows.delete(state);
  };

  // Plain page for sign-in problems; the admin app itself is static.
  const message = (res, status, title, text, action = { href: '/admin/login', label: 'Sign in' }) => {
    const escape = (value) => String(value).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
    res.status(status).set({ 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' }).send(
      `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">` +
      `<title>${escape(title)} · Wallpaper schedule</title><link rel="stylesheet" href="/admin/assets/admin.css"></head>` +
      `<body class="message"><main><h1>${escape(title)}</h1><p>${escape(text)}</p>` +
      (action ? `<p><a class="button" href="${escape(action.href)}">${escape(action.label)}</a></p>` : '') +
      `</main></body></html>`);
  };

  const session = (req) => store.getSession(parseCookies(req)[sessionCookie]);

  // Express middleware: an admin session or 401 (API) / sign-in redirect (pages).
  const requireAdmin = (req, res, next) => {
    if (!configured) return message(res, 503, 'Not configured', 'Sign-in is not configured on this server.', null);
    const current = session(req);
    if (current) {
      req.admin = current;
      return next();
    }
    if (req.path.startsWith('/api/')) return res.status(401).json({ error: 'Sign in again.' });
    return res.redirect(302, '/admin/login');
  };

  // Writes must be JSON from this origin: a cross-site form cannot send either.
  const requireSameOriginJson = (req, res, next) => {
    if (req.method === 'GET' || req.method === 'HEAD') return next();
    if (!/^application\/json(?:\s*;.*)?$/i.test(req.headers['content-type'] || '') || req.headers.origin !== origin) {
      return res.status(403).json({ error: 'Requests must be JSON from this page.' });
    }
    return next();
  };

  const login = async (req, res) => {
    if (!configured) return message(res, 503, 'Not configured', 'Sign-in is not configured on this server.', null);
    let oidc;
    try {
      oidc = await provider();
    } catch (error) {
      console.warn(`Admin login unavailable: ${error.message}`);
      return message(res, 502, 'Sign-in unavailable', 'The sign-in service is unreachable. Please try again later.');
    }
    dropExpiredFlows();
    while (flows.size >= MAX_FLOWS) flows.delete(flows.keys().next().value);
    const flow = { state: random(), nonce: random(), verifier: random(), expiresAt: now() + FLOW_TTL_MS };
    flows.set(flow.state, flow);
    const target = new URL(oidc.authorization_endpoint);
    for (const [name, value] of Object.entries({
      response_type: 'code', client_id: clientId, redirect_uri: redirectUri, scope: 'openid profile',
      state: flow.state, nonce: flow.nonce, code_challenge_method: 'S256',
      code_challenge: createHash('sha256').update(flow.verifier).digest('base64url')
    })) target.searchParams.set(name, value);
    res.set({ 'Cache-Control': 'no-store', 'Set-Cookie': cookie(flowCookie, flow.state, FLOW_TTL_MS) });
    return res.redirect(302, target.href);
  };

  const callback = async (req, res) => {
    if (!configured) return message(res, 503, 'Not configured', 'Sign-in is not configured on this server.', null);
    res.set('Set-Cookie', cookie(flowCookie, '', 0));
    const state = typeof req.query.state === 'string' ? req.query.state : '';
    const expected = parseCookies(req)[flowCookie];
    const flow = same(state, expected) ? flows.get(state) : undefined;
    flows.delete(state);
    if (!flow || flow.expiresAt <= now()) return message(res, 400, 'Sign-in expired', 'The sign-in expired or could not be verified. Please try again.');
    if (req.query.error || typeof req.query.code !== 'string') return message(res, 401, 'Sign-in failed', 'The sign-in failed.');

    let id;
    let access;
    try {
      const oidc = await provider();
      const response = await fetchImpl(oidc.token_endpoint, {
        method: 'POST',
        signal: AbortSignal.timeout(10000),
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
        body: new URLSearchParams({
          grant_type: 'authorization_code', code: req.query.code, redirect_uri: redirectUri,
          client_id: clientId, client_secret: clientSecret, code_verifier: flow.verifier
        })
      });
      if (!response.ok) throw new Error(`token endpoint answered ${response.status}`);
      const tokens = await response.json();
      const options = { issuer, algorithms: ['RS256'], currentDate: new Date(now()) };
      ({ payload: id } = await jwtVerify(String(tokens.id_token), oidc.keys, { ...options, audience: clientId, requiredClaims: ['sub', 'iat', 'exp', 'nonce'] }));
      if (!same(id.nonce, flow.nonce) || (id.azp !== undefined && id.azp !== clientId)) throw new Error('id_token nonce or azp mismatch');
      ({ payload: access } = await jwtVerify(String(tokens.access_token), oidc.keys, { ...options, requiredClaims: ['sub', 'exp'] }));
      if (access.azp !== clientId || access.sub !== id.sub) throw new Error('access token belongs to another client or user');
    } catch (error) {
      console.warn(`Admin login failed: ${error.message}`);
      return message(res, 401, 'Sign-in failed', 'The sign-in failed.');
    }

    const name = String(id.preferred_username || id.email || id.sub);
    const roles = access.resource_access?.[roleClient]?.roles;
    if (!Array.isArray(roles) || !roles.includes(role)) {
      console.warn(`Admin login refused for ${id.sub}: missing role ${roleClient}/${role}`);
      return message(res, 403, 'Not authorised', `${name} may not manage the wallpaper schedule.`, null);
    }
    store.pruneSessions();
    const value = store.createSession({ subject: id.sub, name }, SESSION_TTL_MS);
    res.set({ 'Cache-Control': 'no-store' });
    res.append('Set-Cookie', cookie(sessionCookie, value, SESSION_TTL_MS));
    return res.redirect(303, '/admin');
  };

  const logout = (req, res) => {
    store.deleteSession(parseCookies(req)[sessionCookie]);
    res.set({ 'Cache-Control': 'no-store', 'Set-Cookie': cookie(sessionCookie, '', 0) });
    return res.status(204).end();
  };

  return { configured, origin, requireAdmin, requireSameOriginJson, login, callback, logout };
}
