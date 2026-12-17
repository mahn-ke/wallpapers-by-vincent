// The admin page at /admin: break rules, a calendar preview and the client
// URLs. Everything but the static assets requires an admin session (auth.js).
import express from 'express';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Readable } from 'node:stream';
import { normalizeRule, scheduleForRange, toDateString } from '../utils/schedule.js';

const PUBLIC_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'public');
const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_RANGE_DAYS = 62;
const ALBUM_CACHE_MS = 60 * 1000;
// Sizes Immich generates for every asset anyway: thumbnail (WebP, ~250 px)
// for the calendar cells, preview (JPEG, ~1440 px) for a single day.
const IMAGE_SIZES = new Set(['thumbnail', 'preview']);
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

export function berlinToday(now = new Date()) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Berlin', year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
}

const addDays = (date, days) => toDateString(Date.parse(date) + days * DAY_MS);

// A rule may only change days from today on: rules not in effect before today
// can be deleted, and an end date can only move between yesterday and later.
export function ruleLocks(rule, today) {
  const yesterday = addDays(today, -1);
  const started = rule.effectiveDate < today && rule.startDate < today;
  return {
    deletable: !started,
    endable: rule.endDate === null || rule.endDate >= yesterday,
    minEndDate: rule.startDate > yesterday ? rule.startDate : yesterday
  };
}

function presetUrl(baseUrl, preset, token, today) {
  const params = new URLSearchParams(preset.query);
  params.delete('token');
  if (params.has('date')) params.set('date', today);
  if (token) params.set('token', token);
  return `${baseUrl}/?${params.toString()}`;
}

function serializeDays(days) {
  return days.map(({ asset, ...day }) => ({ ...day, assetId: asset?.id ?? asset?.assetId ?? null }));
}

export function createAdminRouter({ auth, store, loadAssets, fetchImpl = fetch, immichBaseUrl, immichApiKey, baseUrl, accessToken, onRulesChanged = () => {}, now = () => new Date() }) {
  const router = express.Router();
  let albumCache = null;
  let warnedMissingView = false;

  const assets = async () => {
    if (albumCache && albumCache.expiresAt > Date.now()) return albumCache.assets;
    const loaded = await loadAssets();
    albumCache = { assets: loaded, expiresAt: Date.now() + ALBUM_CACHE_MS };
    return loaded;
  };

  const securityHeaders = (req, res, next) => {
    res.set({
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      'X-Frame-Options': 'DENY',
      'Content-Security-Policy': "default-src 'none'; img-src 'self'; style-src 'self'; script-src 'self'; connect-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'"
    });
    next();
  };

  router.use(securityHeaders);
  router.use('/assets', express.static(path.join(PUBLIC_DIR, 'assets'), { maxAge: '1h' }));
  router.get('/login', auth.login);
  router.get('/callback', auth.callback);

  router.use(auth.requireAdmin);
  router.use(auth.requireSameOriginJson);
  router.use(express.json({ limit: '16kb' }));

  router.get('/', (req, res) => {
    res.set('Cache-Control', 'no-store').sendFile(path.join(PUBLIC_DIR, 'index.html'));
  });
  router.post('/logout', auth.logout);

  const readRange = (source) => {
    const { from, to } = source;
    if (!DATE_PATTERN.test(from || '') || !DATE_PATTERN.test(to || '')) throw new Error('from and to must be YYYY-MM-DD');
    const days = (Date.parse(to) - Date.parse(from)) / DAY_MS + 1;
    if (!(days >= 1 && days <= MAX_RANGE_DAYS)) throw new Error(`the range must cover 1 to ${MAX_RANGE_DAYS} days`);
    return { from, to };
  };

  const draftRule = (body, today) => {
    const rule = {
      label: String(body.label || '').trim().slice(0, 80) || 'Break',
      kind: body.kind,
      weekdays: body.kind === 'weekly' ? body.weekdays : null,
      startDate: body.startDate,
      endDate: body.endDate || null,
      mode: body.mode,
      effectiveDate: today
    };
    normalizeRule(rule);
    return rule;
  };

  const handle = (fn) => async (req, res) => {
    try {
      await fn(req, res);
    } catch (error) {
      const status = error.status || 400;
      if (status >= 500) console.error(error);
      res.status(status).json({ error: error.message });
    }
  };

  router.get('/api/state', handle(async (req, res) => {
    const today = berlinToday(now());
    res.set('Cache-Control', 'no-store').json({
      today,
      user: req.admin.name,
      rules: store.listRules().map((rule) => ({ ...rule, ...ruleLocks(rule, today) })),
      urls: store.listPresets().map((preset) => ({ label: preset.label, url: presetUrl(baseUrl, preset, accessToken, today) }))
    });
  }));

  router.get('/api/schedule', handle(async (req, res) => {
    const { from, to } = readRange(req.query);
    const days = scheduleForRange(await assets(), store.listRules(), from, to);
    res.set('Cache-Control', 'no-store').json({ days: serializeDays(days) });
  }));

  router.post('/api/schedule/preview', handle(async (req, res) => {
    const { from, to } = readRange(req.body || {});
    const today = berlinToday(now());
    const draft = draftRule(req.body?.draft || {}, today);
    const images = await assets();
    const current = scheduleForRange(images, store.listRules(), from, to);
    const preview = scheduleForRange(images, [...store.listRules(), draft], from, to);
    res.set('Cache-Control', 'no-store').json({
      days: serializeDays(preview).map((day, index) => ({ ...day, changed: day.assetId !== (current[index].asset?.id ?? null) }))
    });
  }));

  router.post('/api/rules', handle(async (req, res) => {
    const rule = store.addRule(draftRule(req.body || {}, berlinToday(now())), req.admin.name);
    onRulesChanged();
    res.status(201).json(rule);
  }));

  router.patch('/api/rules/:id', handle(async (req, res) => {
    const rule = store.getRule(Number(req.params.id));
    if (!rule) return res.status(404).json({ error: 'No such rule.' });
    const locks = ruleLocks(rule, berlinToday(now()));
    const endDate = req.body?.endDate || null;
    if (!locks.endable || (endDate !== null && endDate < locks.minEndDate)) {
      return res.status(409).json({ error: `Only days from today on can change: the end date must be ${locks.minEndDate} or later.` });
    }
    const updated = store.setRuleEnd(rule.id, endDate);
    onRulesChanged();
    res.json(updated);
  }));

  router.delete('/api/rules/:id', handle(async (req, res) => {
    const rule = store.getRule(Number(req.params.id));
    if (!rule) return res.status(404).json({ error: 'No such rule.' });
    if (!ruleLocks(rule, berlinToday(now())).deletable) {
      return res.status(409).json({ error: 'This rule already changed past days; end it instead.' });
    }
    store.deleteRule(rule.id);
    onRulesChanged();
    res.status(204).end();
  }));

  // One of Immich's ready-made sizes, passed through unchanged; the calendar
  // crops it with CSS. Originals are far too large for a month view.
  router.get('/api/assets/:id/image', handle(async (req, res) => {
    const size = IMAGE_SIZES.has(req.query.size) ? req.query.size : 'thumbnail';
    const asset = (await assets()).find((candidate) => candidate.id === req.params.id);
    if (!asset) return res.status(404).json({ error: 'Not in the album.' });
    const assetUrl = `${immichBaseUrl}/api/assets/${encodeURIComponent(asset.id)}`;
    const headers = { 'x-api-key': immichApiKey };
    let upstream = await fetchImpl(`${assetUrl}/thumbnail?size=${size}`, { headers });
    if (upstream.status === 403) {
      // The API key lacks asset.view: slow, but the calendar still works
      if (!warnedMissingView) console.warn('IMMICH_API_KEY lacks the asset.view permission; the admin calendar falls back to originals');
      warnedMissingView = true;
      await upstream.body?.cancel?.();
      upstream = await fetchImpl(`${assetUrl}/original`, { headers });
    }
    if (!upstream.ok || !upstream.body) {
      const error = new Error(`Immich answered ${upstream.status}`);
      error.status = 502;
      throw error;
    }
    res.set({
      'Content-Type': upstream.headers.get('content-type') || 'application/octet-stream',
      'Cache-Control': 'private, max-age=31536000, immutable'
    });
    const length = upstream.headers.get('content-length');
    if (length) res.set('Content-Length', length);
    const body = typeof upstream.body.getReader === 'function' ? Readable.fromWeb(upstream.body) : upstream.body;
    body.on('error', () => res.destroy());
    body.pipe(res);
  }));

  return router;
}
