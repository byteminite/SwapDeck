// Covers for Epic games: the tall cover and the wide banner from the game's Epic Store page, saved once into
// SwapDeck's own folder so they show offline. The store page is found from the game's name and only used when
// its catalog namespace matches the installed game's, so a similar name never brings in another game's art.
// Games from a rebuilt launcher come with their own picture links (its catalog cache), so those are used first.
// Whenever that fails, the game's own .exe icon is used instead (and your own picture always wins).

const fs = require('fs');
const path = require('path');
const { app } = require('electron');

const STORE = 'https://store-content-ipv4.ak.epicgames.com/api/en-US/content/products/';
const ART_HOSTS = /(^|\.)(unrealengine\.com|epicgames\.com)$/i;
const RETRY_MS = 3 * 24 * 3600 * 1000; // a game the store didn't know is asked about again after a few days
const OFFLINE_MS = 10 * 60000;         // no answer (offline, store down): ask again this soon, or after a restart
const MAX_BYTES = 8 * 1024 * 1024;
const ROUND = 12; // games per round: covers of a big library appear while the rest still loads
// Epic's picture server sends a smaller copy when asked (a cover is about 40 KB instead of 450).
const SIZE = { cover: '?h=800&quality=medium&resize=1&w=600', hero: '?h=720&quality=medium&resize=1&w=1280' };
const KINDS = { cover: 'cover.jpg', hero: 'hero.jpg', icon: 'icon.png' };

const dir = () => path.join(app.getPath('userData'), 'epic-art');
const fileOf = (key, kind) => /^[0-9a-f]{16}$/.test(key) && KINDS[kind] ? path.join(dir(), key + '-' + KINDS[kind]) : null;
const has = (key, kind) => { const f = fileOf(key, kind); try { return !!f && fs.statSync(f).size > 0; } catch { return false; } };

const triedFile = () => path.join(dir(), 'tried.json');
function readTried() { try { return JSON.parse(fs.readFileSync(triedFile(), 'utf8')) || {}; } catch { return {}; } }
function markTried(key) { const t = readTried(); t[key] = Date.now(); try { fs.writeFileSync(triedFile(), JSON.stringify(t)); } catch { /* only costs a retry */ } }

// "Alan Wake 2: Deluxe Edition™" -> ["alan-wake-2-deluxe-edition", "alan-wake-2"]
function slugsOf(name) {
  // The ™ goes before NFKD, which would otherwise turn it into the letters "TM".
  const slug = s => s.replace(/[™®©'’]/g, '').normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  const full = slug(name), short = slug(name.split(/\s[-–:]\s|:\s/)[0]);
  return [...new Set([full, short])].filter(s => s.length > 1 && s.length < 120);
}

async function getJson(url) {
  const r = await fetch(url, { signal: AbortSignal.timeout(15000), headers: { 'User-Agent': 'SwapDeck' } });
  if (r.status === 404) return null; // the store doesn't know it
  if (!r.ok) throw new Error('store answered ' + r.status);
  return r.json();
}

// The product's home page first; otherwise the first page that has both pictures.
function picturesOf(product) {
  const pages = Array.isArray(product.pages) ? product.pages : [];
  const pics = p => { const h = p && p.data && p.data.hero; return h ? { cover: h.portraitBackgroundImageUrl, hero: h.backgroundImageUrl } : {}; };
  const home = pages.find(p => p.type === 'productHome');
  const best = [home, ...pages].map(pics).find(x => x.cover || x.hero);
  return best || {};
}

async function storePictures(game) {
  if (!game.namespace) return {};
  for (const s of slugsOf(game.name)) {
    const product = await getJson(STORE + s);
    if (product && product.namespace === game.namespace) return picturesOf(product);
  }
  return {};
}

async function download(url, file) {
  let u;
  try { u = new URL(url); } catch { return false; }
  if (u.protocol !== 'https:' || !ART_HOSTS.test(u.hostname)) return false;
  const r = await fetch(u, { signal: AbortSignal.timeout(30000) });
  if (!r.ok || !/^image\//.test(r.headers.get('content-type') || '')) return false;
  const buf = Buffer.from(await r.arrayBuffer());
  if (!buf.length || buf.length > MAX_BYTES) return false;
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, buf);
  fs.renameSync(tmp, file);
  return true;
}

// The .exe's own icon, as a fallback picture (and for the "Found Epic games" list).
async function saveIcon(game, key) {
  if (has(key, 'icon') || !game.exe || !fs.existsSync(game.exe)) return;
  const img = await app.getFileIcon(game.exe, { size: 'large' }).catch(() => null);
  if (!img || img.isEmpty()) return;
  fs.mkdirSync(dir(), { recursive: true });
  fs.writeFileSync(fileOf(key, 'icon'), img.toPNG());
}

// Store art for one game, once. Returns true when a new picture was saved. A game that isn't installed only gets its
// banner when its page is opened (wantHero). game.pics are the launcher's own links for exactly this game. Only a real
// answer counts as asked: when Epic can't be reached, the game is tried again soon.
const offlineAt = new Map();
async function fetchStoreArt(game, key, wantHero) {
  const missing = () => (wantHero ? ['cover', 'hero'] : ['cover']).filter(k => !has(key, k));
  if (!missing().length) return false;
  const mark = wantHero ? key : key + ':cover', last = readTried()[mark];
  if ((last && Date.now() - last < RETRY_MS) || Date.now() - (offlineAt.get(key) || 0) < OFFLINE_MS) return false;
  fs.mkdirSync(dir(), { recursive: true });
  let got = false, reached = true;
  const failed = () => { reached = false; offlineAt.set(key, Date.now()); return false; };
  const save = async (kind, url) => { got = (await download(url, fileOf(key, kind)).catch(failed)) || got; };
  for (const kind of missing()) if (game.pics && game.pics[kind]) await save(kind, game.pics[kind].split('?')[0] + SIZE[kind]);
  if (reached && missing().length) {
    const pics = await storePictures(game).catch(failed) || {};
    for (const kind of missing()) if (pics[kind]) await save(kind, pics[kind]);
  }
  if (reached && missing().length) markTried(mark);
  return got;
}

// Fetches what's missing for these games, a round at a time. Resolves to how many games got new pictures; ask again
// while it isn't 0.
let running = null;
function ensure(games, keyOf) {
  if (running) return running;
  running = (async () => {
    let n = 0;
    for (const g of games) {
      const key = keyOf(g.id);
      await saveIcon(g, key).catch(() => {});
      if (await fetchStoreArt(g, key, !!g.exe).catch(() => false) && ++n >= ROUND) break;
    }
    return n;
  })().finally(() => { running = null; });
  return running;
}

module.exports = { has, fileOf, ensure, fetchStoreArt, saveIcon, slugsOf };
