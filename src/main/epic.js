// Games installed with the Epic Games Launcher, listed as games. Everything here only reads the launcher's own
// list of installed games: the classic launcher keeps one .item JSON file per game (newer versions one .egi
// file), the rebuilt one (in preview since October 2026) a single installations.jsonl. Games are started through the launcher's link,
// the same way its own desktop shortcuts do it, so Epic signs in and starts anti-cheat as usual. SwapDeck never
// runs the game's .exe itself and never touches the Epic account.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { shell } = require('electron');

const LABEL = 'Epic Games';
const exists = p => { try { return !!p && fs.existsSync(p); } catch { return false; } };
const hash = s => crypto.createHash('sha1').update(s).digest('hex').slice(0, 16);
// Ids from the manifests end up in a link: letters, digits, dot, dash and underscore only.
const SAFE = /^[A-Za-z0-9._-]{1,128}$/;
const isSafe = s => typeof s === 'string' && SAFE.test(s);
const idOf = appName => 'epic:' + hash(appName);

const manifestsDir = () => path.join(process.env.ProgramData || 'C:\\ProgramData', 'Epic', 'EpicGamesLauncher', 'Data', 'Manifests');

// One manifest to one game, or null for DLC, engines, plugins and half-finished installs.
function fromManifest(m) {
  if (!m || typeof m !== 'object' || m.bIsIncompleteInstall === true) return null;
  if (!isSafe(m.AppName) || typeof m.InstallLocation !== 'string' || typeof m.LaunchExecutable !== 'string' || !m.LaunchExecutable) return null;
  if (Array.isArray(m.AppCategories) && !m.AppCategories.includes('games')) return null;
  if (m.MainGameAppName && m.MainGameAppName !== m.AppName) return null;
  const folder = path.resolve(m.InstallLocation).replace(/\\+$/, '');
  // The game's folder must be a real folder of its own, never a drive root (it's watched and closed as a whole).
  if (!path.isAbsolute(folder) || folder.toLowerCase() === path.parse(folder).root.replace(/\\+$/, '').toLowerCase()) return null;
  const exe = path.resolve(folder, m.LaunchExecutable);
  if (!exe.toLowerCase().startsWith(folder.toLowerCase() + '\\')) return null;
  return {
    appName: m.AppName, name: String(m.DisplayName || m.AppName).slice(0, 200), folder, exe,
    namespace: isSafe(m.CatalogNamespace) ? m.CatalogNamespace : null,
    catalogId: isSafe(m.CatalogItemId) ? m.CatalogItemId : null,
  };
}

// The rebuilt launcher's data folder. It's installed per user and has no ProgramData folder at all.
const newDataDir = () => process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'com.epicgames.eglv2') : null;
// Epic's classic launcher can write a file as UTF-16 when a name needs it.
const readText = f => { const b = fs.readFileSync(f); return b.toString(b[0] === 0xff && b[1] === 0xfe ? 'utf16le' : 'utf8').replace(/^\uFEFF/, ''); };
const readJson = f => { try { return JSON.parse(readText(f)); } catch { return null; } };
// "alan-wake-2" -> "Alan Wake 2"
const fromSlug = s => typeof s === 'string' && s ? s.split('-').filter(Boolean).map(w => w[0].toUpperCase() + w.slice(1)).join(' ') : null;

// installations.jsonl is a log: a header, then one line per change. The newest line of an install counts; the line
// a removed game gets has no folder, so it drops out. Names and categories come from the launcher's catalog cache.
function readInstallations() {
  const dir = newDataDir(), file = dir && path.join(dir, 'installations.jsonl');
  if (!exists(file)) return [];
  const last = new Map();
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    try { const r = JSON.parse(line); if (r && typeof r.installationId === 'string') last.set(r.installationId, r); } catch { /* half-written line */ }
  }
  if (!last.size) return [];
  const items = (readJson(path.join(dir, 'cache', 'prod', 'catalog-cache.json')) || {}).items || {};
  const slugs = (readJson(path.join(dir, 'cache', 'prod', 'product-mapping-cache.json')) || {}).mapping || {};
  const out = [];
  for (const r of last.values()) {
    // Add-ons, Fab assets and Unreal Engine aren't games. An update leaves the installed version in place, a first download has none.
    if (r.parentInstallationId || r.isFab || r.namespace === 'ue' || (r.complete === false && !r.version)) continue;
    const it = (items[r.itemId] || {}).item || {}, cats = (Array.isArray(it.categories) ? it.categories : []).map(c => c && c.path);
    if (it.mainGameItem && it.mainGameItem.id && it.mainGameItem.id !== r.itemId) continue;
    const g = fromManifest({
      AppName: r.artifactId, InstallLocation: r.dir, LaunchExecutable: r.launchExecutable, CatalogNamespace: r.namespace, CatalogItemId: r.itemId,
      DisplayName: it.title || fromSlug(slugs[r.namespace]) || path.basename(String(r.dir || '')), AppCategories: cats.length ? cats : null,
    });
    if (g) out.push({ ...g, rebuilt: true });
  }
  return out;
}

// Newer classic launchers (20.x) have no Manifests folder: one .egi file per install, with only its state, folder and app
// name. The rest comes from the launcher's catalog cache (JSON in base64), matched by app name.
function readInstalledItems() {
  const root = path.join(process.env.ProgramData || 'C:\\ProgramData', 'Epic'), dir = path.join(root, 'EpicOnlineServicesShared', 'InstallHelper', 'InstalledItems');
  if (!exists(dir)) return [];
  const here = fs.readdirSync(dir).filter(f => /\.egi$/i.test(f)).map(f => (readJson(path.join(dir, f)) || {}).v4)
    .filter(v => v && /^installed$/i.test(v.state) && typeof v.dir === 'string' && typeof v.artifactId === 'string');
  if (!here.length) return [];
  const list = JSON.parse(Buffer.from(readText(path.join(root, 'EpicGamesLauncher', 'Data', 'Catalog', 'catcache.bin')), 'base64').toString('utf8'));
  const out = [];
  for (const v of here) {
    const rel = it => it && Array.isArray(it.releaseInfo) ? it.releaseInfo.filter(Boolean) : [];
    const it = list.find(x => rel(x).some(r => r.appId === v.artifactId));
    // Not in the catalog: nothing says whether it's a game. Add-ons and Unreal Engine plugins aren't.
    if (!it || (it.mainGameItem && it.mainGameItem.id && it.mainGameItem.id !== it.id)) continue;
    if (rel(it).some(r => Array.isArray(r.compatibleApps) && r.compatibleApps.some(a => String(a).startsWith('UE_')))) continue;
    const g = fromManifest({
      AppName: v.artifactId, InstallLocation: v.dir, LaunchExecutable: 'game.exe', CatalogNamespace: it.namespace, CatalogItemId: it.id,
      DisplayName: it.title, AppCategories: (Array.isArray(it.categories) ? it.categories : []).map(c => c && c.path),
    });
    if (g) out.push({ ...g, exe: mainExe(g.folder) || g.folder });
  }
  return out;
}

// The .egi doesn't name the game's .exe. SwapDeck only needs it for the icon and to see that the game is still there, so
// the biggest .exe nearest the top of the folder will do. It's never started.
const exeOf = new Map();
function mainExe(folder) {
  if (exists(exeOf.get(folder))) return exeOf.get(folder);
  let level = [folder], found = null;
  for (let depth = 0; depth < 4 && level.length && !found; depth++) {
    const next = [], exes = [];
    for (const d of level.slice(0, 60)) {
      let items = [];
      try { items = fs.readdirSync(d, { withFileTypes: true }); } catch { /* not readable */ }
      for (const x of items) {
        const f = path.join(d, x.name);
        if (x.isDirectory()) { if (!/redist|prereq|directx|crash|easyanticheat|battleye|^\.egstore$/i.test(x.name)) next.push(f); }
        else if (/\.exe$/i.test(x.name) && !/unins|crash|setup|redist|prereq|anticheat/i.test(x.name)) { try { exes.push([fs.statSync(f).size, f]); } catch { /* gone */ } }
      }
    }
    found = exes.length ? exes.sort((a, b) => b[0] - a[0])[0][1] : null;
    level = next;
  }
  if (found) exeOf.set(folder, found);
  return found;
}

function readManifests() {
  const dir = manifestsDir();
  if (!exists(dir)) return [];
  const out = [], seen = new Set();
  for (const f of fs.readdirSync(dir)) {
    if (!/\.item$/i.test(f)) continue;
    try {
      const g = fromManifest(JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')));
      if (g && !seen.has(g.appName)) { seen.add(g.appName); out.push(g); }
    } catch { /* a broken or half-written manifest never hides the others */ }
  }
  return out;
}

// Scans are cheap but the library is rebuilt often, so keep the result for a few seconds.
let cache = null, cacheAt = 0;
function scan(enabled = true) {
  if (!enabled || process.platform !== 'win32') return [];
  if (cache && Date.now() - cacheAt < 15000) return cache;
  const list = [];
  for (const read of [readInstallations, readInstalledItems, readManifests]) {
    let found = [];
    try { found = read(); } catch { /* the other launcher's games still show */ }
    // A game both launchers list (moved over to the rebuilt one) shows once, from the list where it's really there.
    for (const g of found) {
      const i = list.findIndex(x => x.appName === g.appName);
      if (i < 0) list.push(g); else if (!exists(list[i].exe) && exists(g.exe)) list[i] = g;
    }
  }
  cache = list.map(g => ({ ...g, id: idOf(g.appName), label: LABEL }));
  cacheAt = Date.now();
  return cache;
}
const keyOf = id => String(id).split(':')[1] || '';
const byKey = key => (cache || scan()).find(g => keyOf(g.id) === key) || null;

// The launcher's own link, written the way each launcher's desktop shortcuts write it. Old installs without the
// namespace and catalog id still work with the plain app name.
function launchUrl(g) {
  if (!isSafe(g.appName)) return null;
  if (g.rebuilt && g.namespace && g.catalogId) return 'com.epicgames.launcher://apps/' + g.namespace + ':' + g.catalogId + ':' + g.appName + '?action=launch';
  const id = g.namespace && g.catalogId ? g.namespace + '%3A' + g.catalogId + '%3A' + g.appName : g.appName;
  return 'com.epicgames.launcher://apps/' + id + '?action=launch&silent=true';
}

async function launch(g) {
  const url = launchUrl(g);
  if (!url) throw new Error("This game's Epic id doesn't look right.");
  try { await shell.openExternal(url); }
  catch { throw new Error("Windows couldn't open the Epic Games Launcher. Is it still installed?"); }
}

module.exports = { scan, byKey, keyOf, idOf, isSafe, newDataDir, launch, launchUrl, fromManifest, LABEL };
