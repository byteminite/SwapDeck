// Games installed with the Epic Games Launcher, listed as games. Everything here only reads the launcher's own
// install manifests (one .item JSON file per installed game). Games are started through the launcher's link,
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
  let list = [];
  try { list = readManifests(); } catch { list = []; }
  cache = list.map(g => ({ ...g, id: 'epic:' + hash(g.appName), label: LABEL }));
  cacheAt = Date.now();
  return cache;
}
const keyOf = id => String(id).split(':')[1] || '';
const byKey = key => (cache || scan()).find(g => keyOf(g.id) === key) || null;

// The launcher's own link. Newer launchers want namespace:catalog:app; the plain app name still works for old ones.
function launchUrl(g) {
  if (!isSafe(g.appName)) return null;
  const id = g.namespace && g.catalogId ? g.namespace + '%3A' + g.catalogId + '%3A' + g.appName : g.appName;
  return 'com.epicgames.launcher://apps/' + id + '?action=launch&silent=true';
}

async function launch(g) {
  const url = launchUrl(g);
  if (!url) throw new Error("This game's Epic id doesn't look right.");
  try { await shell.openExternal(url); }
  catch { throw new Error("Windows couldn't open the Epic Games Launcher. Is it still installed?"); }
}

module.exports = { scan, byKey, keyOf, launch, launchUrl, fromManifest, LABEL };
