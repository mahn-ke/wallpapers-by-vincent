// Small images for the admin calendar, cached on disk. Assets never change
// under their id, so a cached file stays valid for good.
//
// Immich's own thumbnails need the asset.view permission. Without it the only
// source is the original (often 5–15 MB, a few MB/s from Immich), so each
// original is downloaded once, shrunk with sharp and kept here; warm() fills
// the cache in the background so the calendar never waits for an original.
import fs from 'node:fs/promises';
import path from 'node:path';
import sharp from 'sharp';

// Longest side in px: cells are ~190 CSS px wide, so 480 covers 2x screens;
// preview is the double-click view.
const SIZES = { thumbnail: { edge: 480, quality: 72 }, preview: { edge: 1600, quality: 82 } };
const RETRY_THUMBNAIL_MS = 60 * 60 * 1000;
const ID_PATTERN = /^[A-Za-z0-9-]+$/;

export const THUMBNAIL_SIZES = Object.keys(SIZES);

async function shrink(input, size) {
  const { edge, quality } = SIZES[size];
  return sharp(input, { failOn: 'none' })
    .rotate()
    .resize(edge, edge, { fit: 'inside', withoutEnlargement: true })
    .webp({ quality })
    .toBuffer();
}

// At most `limit` tasks at a time; the rest wait in order.
function limiter(limit) {
  let active = 0;
  const waiting = [];
  const next = () => {
    if (active >= limit || waiting.length === 0) return;
    active += 1;
    const { task, resolve, reject } = waiting.shift();
    task().then(resolve, reject).finally(() => { active -= 1; next(); });
  };
  return (task) => new Promise((resolve, reject) => { waiting.push({ task, resolve, reject }); next(); });
}

export function createThumbnailCache({ dir, fetchImpl = fetch, immichBaseUrl, immichApiKey, concurrency = 3, log = console }) {
  const pending = new Map();
  const immich = limiter(concurrency);
  let thumbnailsDeniedUntil = 0;

  const fileFor = (id, size) => path.join(dir, size, `${id}.webp`);

  const download = async (url) => {
    const response = await fetchImpl(url, { headers: { 'x-api-key': immichApiKey } });
    if (!response.ok) {
      await response.body?.cancel?.();
      return { status: response.status };
    }
    return { status: response.status, bytes: Buffer.from(await response.arrayBuffer()) };
  };

  const fromImmich = (id, size) => immich(async () => {
    const assetUrl = `${immichBaseUrl}/api/assets/${encodeURIComponent(id)}`;
    if (Date.now() >= thumbnailsDeniedUntil) {
      const ready = await download(`${assetUrl}/thumbnail?size=${size}`);
      if (ready.bytes) return ready.bytes;
      if (ready.status !== 403) throw Object.assign(new Error(`Immich answered ${ready.status}`), { status: 502 });
      if (thumbnailsDeniedUntil === 0) log.warn('IMMICH_API_KEY lacks the asset.view permission; admin thumbnails are made from originals');
      thumbnailsDeniedUntil = Date.now() + RETRY_THUMBNAIL_MS;
    }
    const original = await download(`${assetUrl}/original`);
    if (!original.bytes) throw Object.assign(new Error(`Immich answered ${original.status}`), { status: 502 });
    return original.bytes;
  });

  const build = async (id, size) => {
    const file = fileFor(id, size);
    try {
      return await fs.readFile(file);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    const image = await shrink(await fromImmich(id, size), size);
    await fs.mkdir(path.dirname(file), { recursive: true });
    const partial = `${file}.${process.pid}.part`;
    await fs.writeFile(partial, image);
    await fs.rename(partial, file);
    return image;
  };

  // The WebP bytes for an asset; concurrent calls for one image share the work.
  const get = (id, size = 'thumbnail') => {
    if (!SIZES[size] || !ID_PATTERN.test(id)) return Promise.reject(new Error('invalid image request'));
    const key = `${size}/${id}`;
    if (!pending.has(key)) pending.set(key, build(id, size).finally(() => pending.delete(key)));
    return pending.get(key);
  };

  // Makes every missing thumbnail, one or two at a time so the calendar's own
  // requests still get through.
  const warm = async (ids) => {
    let made = 0;
    let failed = 0;
    const missing = [];
    for (const id of ids) {
      if (!ID_PATTERN.test(id)) continue;
      try {
        await fs.access(fileFor(id, 'thumbnail'));
      } catch {
        missing.push(id);
      }
    }
    const started = Date.now();
    const worker = async () => {
      while (missing.length) {
        const id = missing.shift();
        try {
          await get(id, 'thumbnail');
          made += 1;
        } catch (error) {
          failed += 1;
          log.warn(`Admin thumbnail for ${id} failed: ${error.message}`);
        }
      }
    };
    await Promise.all([worker(), worker()]);
    if (made || failed) log.log(`Admin thumbnails: made ${made}, failed ${failed} in ${Math.round((Date.now() - started) / 1000)} s`);
    return { made, failed };
  };

  return { get, warm };
}
