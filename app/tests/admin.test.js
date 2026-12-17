import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import express from 'express';
import { createHash } from 'node:crypto';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { openStore } from '../db.js';
import { createAuth } from '../admin/auth.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { berlinToday, createAdminRouter, ruleLocks } from '../admin/routes.js';
import { createThumbnailCache } from '../admin/thumbnails.js';

const ORIGINAL = await sharp({ create: { width: 3000, height: 2000, channels: 3, background: '#468' } }).png().toBuffer();

const listen = (handler) => new Promise((resolve) => {
  const server = http.createServer(handler).listen(0, '127.0.0.1', () => resolve(server));
});
const urlOf = (server) => `http://127.0.0.1:${server.address().port}`;

// A local stand-in for Keycloak: discovery, JWKS and a token endpoint that
// checks the client secret and PKCE, issuing tokens for the user `nextUser`.
async function fakeKeycloak() {
  const { publicKey, privateKey } = await generateKeyPair('RS256');
  const jwk = { ...(await exportJWK(publicKey)), kid: 'k1', alg: 'RS256', use: 'sig' };
  const codes = new Map();
  const provider = { nextUser: null, codes };
  const server = await listen(async (req, res) => {
    const url = new URL(req.url, 'http://x');
    const issuer = urlOf(server);
    if (url.pathname === '/.well-known/openid-configuration') {
      res.setHeader('Content-Type', 'application/json');
      return res.end(JSON.stringify({ issuer, authorization_endpoint: `${issuer}/auth`, token_endpoint: `${issuer}/token`, jwks_uri: `${issuer}/certs` }));
    }
    if (url.pathname === '/certs') {
      res.setHeader('Content-Type', 'application/json');
      return res.end(JSON.stringify({ keys: [jwk] }));
    }
    if (url.pathname === '/token' && req.method === 'POST') {
      let body = '';
      for await (const chunk of req) body += chunk;
      const form = new URLSearchParams(body);
      const grant = codes.get(form.get('code'));
      const challenge = grant && createHash('sha256').update(form.get('code_verifier') || '').digest('base64url');
      if (!grant || form.get('client_secret') !== 'secret' || challenge !== grant.challenge) {
        res.statusCode = 400;
        return res.end('{}');
      }
      const sign = (claims, audience) => new SignJWT(claims).setProtectedHeader({ alg: 'RS256', kid: 'k1' })
        .setIssuer(issuer).setAudience(audience).setIssuedAt().setExpirationTime('5m').sign(privateKey);
      const user = grant.user;
      res.setHeader('Content-Type', 'application/json');
      return res.end(JSON.stringify({
        id_token: await sign({ sub: user.sub, preferred_username: user.name, nonce: grant.nonce, azp: 'client' }, 'client'),
        access_token: await sign({ sub: user.sub, azp: 'client', resource_access: user.access }, 'account')
      }));
    }
    res.statusCode = 404;
    res.end();
  });
  provider.server = server;
  provider.issuer = urlOf(server);
  return provider;
}

const admin = { sub: 'u-admin', name: 'vincent', access: { 'realm-management': { roles: ['view-users', 'manage-users'] } } };
const plain = { sub: 'u-plain', name: 'guest', access: { account: { roles: ['manage-users'] }, 'realm-management': { roles: ['view-users'] } } };

const album = Array.from({ length: 12 }, (_, index) => ({
  id: `asset-${index}`, fileCreatedAt: '2026-01-01T00:00:00Z', originalMimeType: index === 0 ? 'image/heic' : 'image/jpeg'
}));

async function setup({ thumbnailStatus = 200 } = {}) {
  const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wp-thumbs-'));
  const keycloak = await fakeKeycloak();
  const store = openStore(':memory:');
  let base;
  const immichCalls = [];
  const fakeImmich = async (url) => {
    immichCalls.push(url);
    if (url.includes('/thumbnail') && thumbnailStatus !== 200) return new Response('{"message":"Missing required permission: asset.view"}', { status: thumbnailStatus });
    return new Response(ORIGINAL, { headers: { 'content-type': 'image/png' } });
  };
  const app = express();
  const server = await listen(app);
  base = urlOf(server);
  const auth = createAuth({ store, issuer: keycloak.issuer, clientId: 'client', clientSecret: 'secret', baseUrl: base, roleClient: 'realm-management', role: 'manage-users' });
  let changes = 0;
  const warnings = [];
  const thumbnails = createThumbnailCache({
    dir: cacheDir, fetchImpl: fakeImmich, immichBaseUrl: 'https://immich.test', immichApiKey: 'key',
    log: { warn: (message) => warnings.push(message), log: () => {} }
  });
  app.use('/admin', createAdminRouter({
    auth, store, loadAssets: async () => album, thumbnails, baseUrl: base, accessToken: 'tok', onRulesChanged: () => { changes += 1; }
  }));
  app.get('/', (req, res) => res.status(req.query.token === 'tok' ? 200 : 403).end());

  // Signs `user` in and returns the session cookie (or the final response).
  const signIn = async (user) => {
    const start = await fetch(`${base}/admin/login`, { redirect: 'manual' });
    const location = new URL(start.headers.get('location'));
    const flowCookie = start.headers.get('set-cookie').split(';')[0];
    const code = `code-${Math.random()}`;
    keycloak.codes.set(code, { user, nonce: location.searchParams.get('nonce'), challenge: location.searchParams.get('code_challenge') });
    const callback = await fetch(`${base}/admin/callback?${new URLSearchParams({ code, state: location.searchParams.get('state') })}`, {
      redirect: 'manual', headers: { Cookie: flowCookie }
    });
    const session = callback.headers.getSetCookie().find((cookie) => cookie.startsWith('wp_admin='));
    return { callback, cookie: session ? session.split(';')[0] : null };
  };
  const close = () => { server.close(); keycloak.server.close(); store.close(); fs.rmSync(cacheDir, { recursive: true, force: true }); };
  return { base, store, signIn, close, immichCalls, thumbnails, warnings, changes: () => changes };
}

test('only admins get a session; others see "not authorised"', async (t) => {
  const env = await setup();
  t.after(env.close);
  const denied = await env.signIn(plain);
  assert.equal(denied.callback.status, 403);
  assert.equal(denied.cookie, null);

  const allowed = await env.signIn(admin);
  assert.equal(allowed.callback.status, 303);
  assert.equal(allowed.callback.headers.get('location'), '/admin');
  const page = await fetch(`${env.base}/admin`, { headers: { Cookie: allowed.cookie } });
  assert.equal(page.status, 200);
  assert.match(await page.text(), /Wallpaper schedule/);
});

test('without a session pages redirect to the login and the API answers 401', async (t) => {
  const env = await setup();
  t.after(env.close);
  const page = await fetch(`${env.base}/admin`, { redirect: 'manual' });
  assert.equal(page.status, 302);
  assert.equal(page.headers.get('location'), '/admin/login');
  assert.equal((await fetch(`${env.base}/admin/api/state`)).status, 401);
  assert.equal((await fetch(`${env.base}/admin/assets/admin.css`)).status, 200);
});

test('a tampered state or replayed code is refused', async (t) => {
  const env = await setup();
  t.after(env.close);
  const start = await fetch(`${env.base}/admin/login`, { redirect: 'manual' });
  const flowCookie = start.headers.get('set-cookie').split(';')[0];
  const response = await fetch(`${env.base}/admin/callback?code=x&state=other`, { redirect: 'manual', headers: { Cookie: flowCookie } });
  assert.equal(response.status, 400);
});

test('state shows the client URLs with token and today\'s date', async (t) => {
  const env = await setup();
  t.after(env.close);
  env.store.seedOnce({ rules: [], presets: [
    { label: '16:9', query: 'height=9&width=16&darken=60' },
    { label: 'Phone', query: 'width=1008&height=2244&date=2020-01-01&darken=25' }
  ] });
  const { cookie } = await env.signIn(admin);
  const state = await (await fetch(`${env.base}/admin/api/state`, { headers: { Cookie: cookie } })).json();
  const today = berlinToday();
  assert.deepEqual(state.urls.map(({ url }) => url), [
    `${env.base}/?height=9&width=16&darken=60&token=tok`,
    `${env.base}/?width=1008&height=2244&date=${today}&darken=25&token=tok`
  ]);
});

test('rules: preview does not save, create needs same-origin JSON, past days stay locked', async (t) => {
  const env = await setup();
  t.after(env.close);
  const { cookie } = await env.signIn(admin);
  const today = berlinToday();
  const draft = { label: 'Fridays', kind: 'weekly', weekdays: [5], startDate: today, endDate: null, mode: 'forward' };
  const json = { Cookie: cookie, 'Content-Type': 'application/json', Origin: env.base };

  const from = today;
  const to = new Date(Date.parse(today) + 13 * 864e5).toISOString().slice(0, 10);
  const preview = await (await fetch(`${env.base}/admin/api/schedule/preview`, { method: 'POST', headers: json, body: JSON.stringify({ from, to, draft }) })).json();
  assert.equal(preview.days.length, 14);
  assert.ok(preview.days.some((day) => day.kind === 'break' && day.changed));
  assert.equal(env.store.listRules().length, 0);

  const crossSite = await fetch(`${env.base}/admin/api/rules`, { method: 'POST', headers: { ...json, Origin: 'https://evil.test' }, body: JSON.stringify(draft) });
  assert.equal(crossSite.status, 403);
  const form = await fetch(`${env.base}/admin/api/rules`, { method: 'POST', headers: { ...json, 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'label=x' });
  assert.equal(form.status, 403);

  const created = await fetch(`${env.base}/admin/api/rules`, { method: 'POST', headers: json, body: JSON.stringify(draft) });
  assert.equal(created.status, 201);
  const rule = await created.json();
  assert.equal(rule.effectiveDate, today, 'the server sets the effective date');
  assert.equal(rule.createdBy, 'vincent');
  assert.equal(env.changes(), 1);

  const schedule = await (await fetch(`${env.base}/admin/api/schedule?from=${from}&to=${to}`, { headers: { Cookie: cookie } })).json();
  assert.deepEqual(schedule.days.map(({ assetId }) => assetId), preview.days.map(({ assetId }) => assetId));

  // Seeded rule from long ago: cannot be deleted, only ended from yesterday on.
  const old = env.store.addRule({ label: 'Weekends', kind: 'weekly', weekdays: [0, 6], startDate: '2025-12-16', endDate: null, mode: 'retroactive', effectiveDate: '2026-11-23' }, 'seed');
  assert.equal((await fetch(`${env.base}/admin/api/rules/${old.id}`, { method: 'DELETE', headers: json })).status, 409);
  const tooEarly = await fetch(`${env.base}/admin/api/rules/${old.id}`, { method: 'PATCH', headers: json, body: JSON.stringify({ endDate: '2026-11-30' }) });
  assert.equal(tooEarly.status, 409);
  assert.equal((await fetch(`${env.base}/admin/api/rules/${rule.id}`, { method: 'DELETE', headers: json })).status, 204);
});

test('ruleLocks only allows changes from today on', () => {
  const today = '2026-12-17';
  assert.deepEqual(ruleLocks({ startDate: '2025-12-16', endDate: null, effectiveDate: '2026-11-23' }, today), { deletable: false, endable: true, minEndDate: '2026-12-16' });
  assert.deepEqual(ruleLocks({ startDate: '2026-12-17', endDate: '2027-01-03', effectiveDate: '2026-12-17' }, today), { deletable: true, endable: true, minEndDate: '2026-12-17' });
  assert.equal(ruleLocks({ startDate: '2026-01-01', endDate: '2026-02-01', effectiveDate: '2026-01-01' }, today).endable, false);
});

test('calendar images are small WebPs, made once per asset and size, for album assets only', async (t) => {
  const env = await setup();
  t.after(env.close);
  const { cookie } = await env.signIn(admin);
  const get = (id, size) => fetch(`${env.base}/admin/api/assets/${id}/image${size ? `?size=${size}` : ''}`, { headers: { Cookie: cookie } });
  const ok = await get('asset-3', 'thumbnail');
  assert.equal(ok.status, 200);
  assert.equal(ok.headers.get('content-type'), 'image/webp');
  assert.match(ok.headers.get('cache-control'), /immutable/);
  const meta = await sharp(Buffer.from(await ok.arrayBuffer())).metadata();
  assert.deepEqual([meta.format, meta.width, meta.height], ['webp', 480, 320]);
  assert.equal((await sharp(Buffer.from(await (await get('asset-0', 'preview')).arrayBuffer())).metadata()).width, 1600);
  await get('asset-1', 'original');
  await Promise.all([get('asset-3', 'thumbnail'), get('asset-3')]);
  assert.deepEqual(env.immichCalls, [
    'https://immich.test/api/assets/asset-3/thumbnail?size=thumbnail',
    'https://immich.test/api/assets/asset-0/thumbnail?size=preview',
    'https://immich.test/api/assets/asset-1/thumbnail?size=thumbnail'
  ]);
  assert.equal((await get('elsewhere')).status, 404);
});

test('without asset.view on the key, thumbnails are made from the original once', async (t) => {
  const env = await setup({ thumbnailStatus: 403 });
  t.after(env.close);
  const { cookie } = await env.signIn(admin);
  const response = await fetch(`${env.base}/admin/api/assets/asset-2/image?size=thumbnail`, { headers: { Cookie: cookie } });
  assert.equal(response.status, 200);
  assert.equal((await sharp(Buffer.from(await response.arrayBuffer())).metadata()).width, 480);
  assert.deepEqual(env.immichCalls, [
    'https://immich.test/api/assets/asset-2/thumbnail?size=thumbnail',
    'https://immich.test/api/assets/asset-2/original'
  ]);
  // The denial is remembered: warm() goes straight to the originals
  assert.deepEqual(await env.thumbnails.warm(album.map((asset) => asset.id)), { made: 11, failed: 0 });
  assert.equal(env.immichCalls.filter((url) => url.includes('/thumbnail')).length, 1);
  assert.equal(env.immichCalls.length, 13);
  assert.equal(env.warnings.length, 1);
  assert.deepEqual(await env.thumbnails.warm(album.map((asset) => asset.id)), { made: 0, failed: 0 });
  assert.equal(env.immichCalls.length, 13);
});

test('sign-out ends the session', async (t) => {
  const env = await setup();
  t.after(env.close);
  const { cookie } = await env.signIn(admin);
  const out = await fetch(`${env.base}/admin/logout`, { method: 'POST', headers: { Cookie: cookie, 'Content-Type': 'application/json', Origin: env.base }, body: '{}' });
  assert.equal(out.status, 204);
  assert.equal((await fetch(`${env.base}/admin/api/state`, { headers: { Cookie: cookie } })).status, 401);
});
