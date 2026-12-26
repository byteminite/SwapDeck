// Epic accounts: which games each account owns, read from the list the Epic Games Launcher keeps on this PC. You sign
// in inside the launcher; SwapDeck never signs in to Epic, asks Epic for nothing here, and only reads files.
// Of the signed-in account it reads the display name and nothing else. It keeps its own copy of each added account
// (name and game list, under a hash of the account id), so an account stays when another one signs in.
// Only Epic's rebuilt launcher keeps such a list; the classic one doesn't.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const store = require('./store');
const epic = require('./epic');

const MAX_BYTES = 64 * 1024 * 1024, MAX_GAMES = 5000;
const NO_NAME = 'Epic account';
const isObj = v => !!v && typeof v === 'object' && !Array.isArray(v);
const keyOf = accountId => 'ea:' + crypto.createHash('sha1').update('epic-account:' + accountId).digest('hex').slice(0, 16);
const changedAt = file => { try { return fs.statSync(file).mtimeMs; } catch { return 0; } };

// These files are looked at every few seconds, so each one is only parsed again after it changed.
const parsed = new Map();
function readJson(file) {
  let st;
  try { st = fs.statSync(file); } catch { return null; }
  if (st.size > MAX_BYTES) return null;
  const hit = parsed.get(file);
  if (hit && hit.at === st.mtimeMs && hit.size === st.size) return hit.data;
  let data = null;
  try { data = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; } // half-written: read again next time
  parsed.set(file, { at: st.mtimeMs, size: st.size, data });
  return data;
}

function catalog(dir) {
  const c = dir && readJson(path.join(dir, 'cache', 'prod', 'catalog-cache.json'));
  return c && isObj(c.items) ? c.items : {};
}

// One entry of the launcher's list to one game, or null for add-ons, engines, tools and anything that looks wrong.
function toGame(it, items) {
  if (!isObj(it) || it.owned !== true || !isObj(it.appId)) return null;
  if (it.recordType && it.recordType !== 'APPLICATION') return null;
  const { namespaceId: ns, itemId, appName: app } = it.appId;
  if (!epic.isSafe(app) || !epic.isSafe(ns) || !epic.isSafe(itemId) || ns === 'ue') return null;
  const info = isObj(items[itemId]) && isObj(items[itemId].item) ? items[itemId].item : null;
  if (info && Array.isArray(info.categories) && info.categories.length && !info.categories.some(c => c && c.path === 'games')) return null;
  if (info && isObj(info.mainGameItem) && info.mainGameItem.id && info.mainGameItem.id !== itemId) return null;
  const name = [it.title, info && info.title].find(t => typeof t === 'string' && t.trim());
  return name ? { id: epic.idOf(app), name: name.trim().slice(0, 200), ns, itemId, app } : null;
}

// The games in one account's list, or null when the file can't be read or isn't what it used to be.
function gamesOf(raw, items) {
  if (!isObj(raw) || !Array.isArray(raw.items)) return null;
  const known = raw.items.filter(x => isObj(x) && isObj(x.appId) && 'owned' in x);
  if (raw.items.length && !known.length) return null;
  const seen = new Map();
  for (const x of known.slice(0, MAX_GAMES)) {
    const g = toGame(x, items);
    if (g && !seen.has(g.id)) seen.set(g.id, g);
  }
  return [...seen.values()].sort((a, b) => a.name.localeCompare(b.name));
}

// The display name of the account signed in to the launcher. The file has no account id. It also holds the email
// address, so what was read is never kept: only the name leaves this function.
function signedInName(dir) {
  let a = null;
  try { a = JSON.parse(fs.readFileSync(path.join(dir, 'auth', 'auth.json'), 'utf8')); } catch { return null; }
  const info = a && isObj(a.prod) && isObj(a.prod.account_info) ? a.prod.account_info : null;
  return info && typeof info.display_name === 'string' && info.display_name.trim() ? info.display_name.trim().slice(0, 64) : null;
}

// Everything the launcher knows right now: { launcher, accounts: [{ key, name, current, listAt, games }] }.
function readLauncher() {
  const dir = process.platform === 'win32' ? epic.newDataDir() : null, root = dir && path.join(dir, 'cache', 'prod', 'account');
  let ids = [];
  try { ids = fs.readdirSync(root).filter(n => /^[0-9a-f]{32}$/i.test(n)); } catch { return { launcher: !!dir && fs.existsSync(dir), accounts: [] }; }
  const items = catalog(dir), saved = store.epicAccts();
  const accounts = ids.map(id => {
    const file = path.join(root, id, 'library-cache.json'), key = keyOf(id);
    return { key, name: null, current: false, listAt: changedAt(file), games: gamesOf(readJson(file), items) };
  }).filter(a => a.listAt);
  // The name belongs to the account whose list the launcher wrote last, once that is newer than the sign-in itself.
  // Before that (just signed in, list not loaded yet) only an account SwapDeck already knows by that name counts.
  const name = signedInName(dir);
  if (name) {
    const newest = accounts.reduce((a, b) => !a || b.listAt > a.listAt ? b : a, null);
    const same = accounts.filter(a => saved[a.key] && saved[a.key].name === name);
    const cur = newest && newest.listAt >= changedAt(path.join(dir, 'auth', 'auth.json')) ? newest : same.length === 1 ? same[0] : null;
    if (cur) { cur.name = name; cur.current = true; }
  }
  return { launcher: true, accounts };
}

// Brings the saved copies up to date and says what the screens need. A list that can't be read, or that is suddenly
// empty, never replaces a good one.
function sync() {
  const L = readLauncher(), saved = store.epicAccts(), next = { ...saved };
  let changed = false, dirty = false;
  for (const a of L.accounts) {
    const s = saved[a.key];
    if (!s) continue;
    const n = { ...s, name: a.name || s.name };
    if (a.games && (a.games.length || !s.games.length)) { n.games = a.games; n.listAt = a.listAt; }
    const differs = n.name !== s.name || JSON.stringify(n.games) !== JSON.stringify(s.games);
    if (!differs && n.listAt === s.listAt) continue;
    next[a.key] = n;
    dirty = true;
    changed = changed || differs;
  }
  if (dirty) store.setEpicAccts(next);
  const live = key => L.accounts.find(a => a.key === key);
  return {
    launcher: L.launcher, changed,
    accounts: Object.entries(next).sort((a, b) => a[1].addedAt - b[1].addedAt)
      .map(([key, s]) => ({ id: key, name: s.name || NO_NAME, current: !!(live(key) && live(key).current), listAt: s.listAt, games: s.games.length })),
    found: L.accounts.filter(a => !next[a.key] && a.games).sort((a, b) => (+b.current - +a.current) || b.listAt - a.listAt)
      .map(a => ({ id: a.key, name: a.name || NO_NAME, current: a.current, listAt: a.listAt, games: a.games.length })),
  };
}

// The account removed last, so Undo works even when the launcher no longer has its list.
let removed = null;
function add(key) {
  const back = removed && removed.key === key ? removed.rec : null, a = readLauncher().accounts.find(x => x.key === key && x.games);
  if (!a && !back) return false;
  const rec = a ? { name: a.name || (back && back.name) || null, addedAt: back ? back.addedAt : Date.now(), listAt: a.listAt, games: a.games.length || !back ? a.games : back.games } : back;
  store.setEpicAccts({ ...store.epicAccts(), [key]: rec });
  removed = null;
  return true;
}
// Forgets SwapDeck's copy: the name and the list. Answers the ids of the games no other added account owns.
function remove(key) {
  const { [key]: rec, ...rest } = store.epicAccts();
  if (!rec) return [];
  removed = { key, rec };
  store.setEpicAccts(rest);
  const others = owned();
  return rec.games.filter(g => !others.has(g.id)).map(g => g.id);
}

// Game id -> { id, name, ns, itemId, app, owners } for every game the added accounts own. Only the saved copies.
function owned() {
  const out = new Map();
  for (const [key, s] of Object.entries(store.epicAccts())) {
    for (const g of s.games) {
      const o = out.get(g.id);
      if (o) o.owners.push(key); else out.set(g.id, { ...g, owners: [key] });
    }
  }
  return out;
}

// Opens the launcher's own install window for a game. SwapDeck never installs anything itself.
const installUrl = g => ![g.ns, g.itemId, g.app].every(epic.isSafe) ? null : 'com.epicgames.launcher://apps/' + g.ns + ':' + g.itemId + ':' + g.app + '?action=install';

// Picture links from the launcher's catalog, for exactly this item. epicart.js checks where they point.
const TALL = ['DieselGameBoxTall', 'OfferImageTall', 'DieselStoreFrontTall'], WIDE = ['DieselGameBox', 'OfferImageWide', 'DieselStoreFrontWide'];
function pictures(itemId) {
  const it = (catalog(epic.newDataDir())[itemId] || {}).item, imgs = it && Array.isArray(it.keyImages) ? it.keyImages.filter(isObj) : [];
  const pick = types => { for (const t of types) { const i = imgs.find(x => x.type === t && typeof x.url === 'string'); if (i) return i.url; } return null; };
  return { cover: pick(TALL), hero: pick(WIDE) };
}

module.exports = { sync, add, remove, owned, installUrl, pictures, readLauncher, keyOf };
