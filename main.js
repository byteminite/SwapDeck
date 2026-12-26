const path = require('path');
const fs = require('fs');
const { pathToFileURL } = require('url');
const { app, BrowserWindow, Menu, Tray, nativeImage, ipcMain, dialog, shell, screen, protocol, net, systemPreferences } = require('electron');

// `npm run dev`: run from source with a separate profile (%APPDATA%\SwapDeck-dev), so development never
// touches the real settings and can run next to the installed app (the single-instance lock is per profile).
if (process.argv.includes('--dev-profile')) app.setPath('userData', path.join(app.getPath('appData'), 'SwapDeck-dev'));
const store = require('./src/main/store');
const steam = require('./src/main/steam');
const { fetchPublic } = require('./src/main/profile');
const link = require('./src/main/link');
const { fetchLinked } = require('./src/main/stats');
const updater = require('./src/main/updater');
const library = require('./src/main/library');
const display = require('./src/main/display');
const audio = require('./src/main/audio');
const { createPlayer } = require('./src/main/play');
const beforelaunch = require('./src/main/beforelaunch');
const mcworlds = require('./src/main/mcworlds');
const hotkey = require('./src/main/hotkey');
const { cleanTags, validRgb } = require('./src/main/tags');
const { steamPage, newsPage } = require('./src/main/steamlinks');
const steamweb = require('./src/main/steamweb');
const uiscale = require('./src/main/uiscale');
const connected = require('./src/main/connected');
const gameinfo = require('./src/main/gameinfo');
const modpacks = require('./src/main/modpacks');
const epic = require('./src/main/epic');
const epicart = require('./src/main/epicart');
const epicaccounts = require('./src/main/epicaccounts');
const achievements = require('./src/main/achievements');

// Local Steam library art and custom covers are served to the UI through sdimg://
protocol.registerSchemesAsPrivileged([{ scheme: 'sdimg', privileges: { standard: true, secure: true, supportFetchAPI: true } }]);

let win = null;
let loc = { exe: null, dir: null, checked: [] };
let lastStatus = { running: false, activeSid: null, autoLoginUser: '' };
let lastMtime = 0;
let busy = null;            // 'switch' | 'close' | 'start' | 'add' | 'forget'
let adding = null;          // { cancelled }
const fetching = new Set(); // sids with a stats refresh in flight

// Events go to the main window and, when it's open, the tray panel.
const send = (ch, ...args) => {
  if (ch === 'launch') setTrayPlaying(args[0] && args[0].running ? args[0].gid : null);
  if (ch === 'launch-end') setTrayPlaying(null);
  if (win && !win.isDestroyed()) win.webContents.send(ch, ...args);
  if (trayWin && !trayWin.isDestroyed()) trayWin.webContents.send(ch, ...args);
};

// ---------- tags ----------

// Tags are listed in first-used order, so a tag never jumps around when it is ticked or unticked.
function rememberTags(tags) {
  const known = store.settings().tagList || [], fresh = tags.filter(t => !known.includes(t));
  if (fresh.length) store.setSettings({ tagList: [...known, ...fresh].slice(-200) });
}
// Sets one tag's own colour ("r,g,b"), or with rgb null goes back to its built-in colour.
function withTagColor({ tag, rgb }) {
  const t = cleanTags([tag])[0], colors = { ...(store.settings().tagColors || {}) };
  if (!t) return colors;
  if (rgb == null) delete colors[t]; else if (validRgb(rgb)) colors[t] = rgb;
  return Object.fromEntries(Object.entries(colors).slice(-200));
}

// Tags manager. Names follow the same rules as the tag inputs (cleanTags); colours are "r,g,b".
function renameTag(from, to) {
  const a = cleanTags([from])[0], b = cleanTags([to])[0];
  if (!a || !b) return { ok: false, error: 'A tag needs a name.' };
  if (a === b) return { ok: true, tag: b };
  store.retag(tags => tags.map(t => t === a ? b : t));
  const s = store.settings(), colors = { ...(s.tagColors || {}) };
  if (a in colors && !(b in colors)) colors[b] = colors[a];
  delete colors[a];
  const swap = list => [...new Set((list || []).map(t => t === a ? b : t))];
  store.setSettings({ tagColors: colors, tagList: swap(s.tagList), tagMade: swap(s.tagMade) });
  return { ok: true, tag: b };
}
function deleteTag(tag) {
  const a = cleanTags([tag])[0];
  if (!a) return { ok: false };
  store.retag(tags => tags.filter(t => t !== a));
  const s = store.settings(), colors = { ...(s.tagColors || {}) };
  delete colors[a];
  store.setSettings({ tagColors: colors, tagList: (s.tagList || []).filter(t => t !== a), tagMade: (s.tagMade || []).filter(t => t !== a) });
  return { ok: true };
}
function createTag(name, rgb) {
  const t = cleanTags([name])[0];
  if (!t) return { ok: false, error: 'Give the tag a name.' };
  const s = store.settings(), colors = { ...(s.tagColors || {}) };
  if (validRgb(rgb)) colors[t] = rgb;
  store.setSettings({ tagColors: colors, tagMade: [...new Set([...(s.tagMade || []), t])].slice(-200) });
  rememberTags([t]);
  return { ok: true, tag: t };
}

// ---------- state ----------

function account(a) {
  const m = store.meta(a.sid);
  const c = store.cache(a.sid);
  return {
    sid: a.sid,
    login: a.login,
    name: a.persona,
    avatar: steam.avatar(loc.dir, a.sid) || (c.pub && c.pub.avatar) || null,
    avatarSrc: steam.avatar(loc.dir, a.sid) ? 'local' : (c.pub && c.pub.avatar) ? 'profile' : null,
    lastUsed: Math.max(m.lastUsed || 0, (a.timestamp || 0) * 1000),
    tags: m.tags, note: m.note, pinned: m.pinned, launch: m.launch,
    linked: store.isLinked(a.sid),
    hasCredentials: store.hasCredentials(a.sid),
    pub: c.pub || null, pubAt: c.pubAt || 0,
    stats: c.stats || null, statsAt: c.statsAt || 0,
  };
}

function accounts() {
  try { return steam.listAccounts(loc.dir).map(account); } catch (e) { console.error(e); return []; }
}
function oneAccount(sid) {
  return accounts().find(a => a.sid === sid) || null;
}

function steamState() {
  return {
    found: !!loc.exe, exe: loc.exe, checked: loc.checked,
    running: lastStatus.running, activeSid: lastStatus.activeSid, autoLoginUser: lastStatus.autoLoginUser,
    busy: busy === 'close' ? 'closing' : busy === 'start' ? 'starting' : null,
  };
}

async function detect() {
  loc = await steam.locate(store.settings().steamExe);
  if (loc.exe) lastStatus = await steam.status();
  lastMtime = loc.dir ? steam.loginUsersMtime(loc.dir) : 0;
}

let games = [];
function loadGames() { games = steam.installedGames(loc.dir); }

async function poll() {
  if (!loc.exe) return;
  try {
    const s = await steam.status();
    if (s.running !== lastStatus.running || s.activeSid !== lastStatus.activeSid || s.autoLoginUser !== lastStatus.autoLoginUser) {
      lastStatus = s;
      send('steam', steamState());
    }
    const mt = steam.loginUsersMtime(loc.dir);
    if (mt !== lastMtime) { lastMtime = mt; send('accounts', accounts()); }
  } catch (e) { console.error('poll', e); }
}

// Public profiles are cheap, so keep online status fresh in the background.
async function refreshPublicAll() {
  for (const a of accounts()) {
    if (Date.now() - a.pubAt < 10 * 60 * 1000 || fetching.has(a.sid)) continue;
    try {
      const pub = await fetchPublic(a.sid);
      store.setCache(a.sid, { pub, pubAt: Date.now() });
      send('account', oneAccount(a.sid));
    } catch {}
    await steam.sleep(400);
  }
}

// ---------- actions ----------

function launchOf(sid) {
  const m = store.meta(sid), s = store.settings();
  if (m.launch === 'none') return null;
  if (m.launch === 'default') return s.launchAfter && s.defaultGame ? s.defaultGame : null;
  return m.launch;
}
const gameName = appid => (games.find(g => g.appid === String(appid)) || {}).name || `App ${appid}`;

function guard(kind) {
  if (!loc.exe) { const e = new Error('Steam not found'); e.code = 'NOT_FOUND'; throw e; }
  if (busy) { const e = new Error('Steam is busy'); e.code = 'BUSY'; e.busy = busy; throw e; }
  busy = kind;
}

async function wrap(kind, fn) {
  try {
    guard(kind);
  } catch (e) {
    return { ok: false, code: e.code, error: e.message, busy: e.busy };
  }
  try {
    return { ok: true, ...(await fn()) };
  } catch (e) {
    console.error(kind, e);
    return { ok: false, code: e.code || 'ERROR', error: e.message };
  } finally {
    busy = null;
    lastStatus = await steam.status().catch(() => lastStatus);
    send('steam', steamState());
  }
}

// opts.forPlay: switching as part of launching a Library game, so no "game after switching"
// and no "close app after switching".
function switchTo(sid, opts = {}) {
  // Restarting Steam closes whatever game it's running, so don't while a SwapDeck session is active.
  if (!opts.forPlay && player.current()) return Promise.resolve({ ok: false, code: 'RUNNING', error: 'A game SwapDeck launched is still running. Restarting Steam now would close it, so quit the game (or press Stop) first.' });
  return wrap('switch', async () => {
    const acc = steam.listAccounts(loc.dir).find(a => a.sid === sid);
    if (!acc) throw new Error('That account is no longer in Steam\'s saved logins.');
    const appid = opts.forPlay ? null : launchOf(sid);
    const game = appid ? gameName(appid) : null;
    const running = await steam.isRunning();
    const steps = [];
    if (running) steps.push('Closing Steam…');
    steps.push(`Logging in as ${acc.persona}…`, 'Waiting for Steam to start…');
    if (game) steps.push(`Launching ${game}…`);
    steps.push('Done');
    let i = 0;
    const progress = () => send('switch', { sid, steps, step: i });

    progress();
    if (running) { await steam.shutdown(loc.exe); i++; progress(); }

    const chooserOff = steam.disableUserChooser(loc.dir);
    await steam.regSet('AutoLoginUser', 'REG_SZ', acc.login);
    await steam.regSet('RememberPassword', 'REG_DWORD', 1);
    steam.markMostRecent(loc.dir, sid);
    steam.start(loc.exe, store.settings().steamArgs);
    i++; progress();

    const target = String(steam.accountIdFromSid(sid));
    const signedIn = await steam.waitFor(async () => {
      const r = await steam.readSteamReg();
      return String(r.activeUser) === target;
    }, 90000, 1000);
    store.setMeta(sid, { lastUsed: Date.now() });
    applyCs2Autoexec(sid); // before any game starts on this account
    if (!signedIn) {
      return { warn: 'Steam started but hasn\'t signed in yet. If it asks for a password, the saved login expired; sign in once with "Remember me" ticked.', game: null, name: acc.persona, chooserOff };
    }
    i++; progress();

    if (appid) {
      await shell.openExternal(`steam://rungameid/${encodeURIComponent(appid)}`);
      await steam.sleep(1200);
      i++; progress();
    }
    const closing = !opts.forPlay && store.settings().closeAfter;
    if (closing) setTimeout(() => app.quit(), 2200);
    return { game, name: acc.persona, closing, chooserOff, signedIn: true };
  });
}

function closeSteam() {
  return wrap('close', async () => {
    send('steam', steamState());
    await steam.shutdown(loc.exe);
  });
}

function startSteam() {
  return wrap('start', async () => {
    send('steam', steamState());
    steam.start(loc.exe, store.settings().steamArgs);
    await steam.waitFor(() => steam.isRunning(), 20000, 700);
    await steam.waitFor(async () => (await steam.readSteamReg()).activeUser > 0, 30000, 1000);
  });
}

function addAccount() {
  return wrap('add', async () => {
    adding = { cancelled: false };
    const me = adding;
    const known = new Set(steam.listAccounts(loc.dir).map(a => a.sid));
    if (await steam.isRunning()) await steam.shutdown(loc.exe);
    if (me.cancelled) return { cancelled: true };
    await steam.regSet('AutoLoginUser', 'REG_SZ', '');
    steam.clearAutoLogin(loc.dir);
    steam.start(loc.exe, store.settings().steamArgs);

    const end = Date.now() + 10 * 60 * 1000;
    let seenAt = 0;
    while (Date.now() < end) {
      await steam.sleep(1500);
      if (me.cancelled) return { cancelled: true };
      const r = await steam.readSteamReg();
      if (!r.activeUser) continue;
      const sid = steam.sidFromAccountId(r.activeUser);
      const acc = steam.listAccounts(loc.dir).find(a => a.sid === sid);
      if (acc) {
        store.setMeta(sid, { lastUsed: Date.now() });
        return { sid, name: acc.persona, existing: known.has(sid) };
      }
      // Signed in, but Steam hasn't written loginusers.vdf yet.
      seenAt = seenAt || Date.now();
      if (Date.now() - seenAt > 20000) return { sid, name: 'New account', existing: false };
    }
    return { timeout: true };
  }).finally(() => { adding = null; });
}

function forget(sid) {
  return wrap('forget', async () => {
    const st = await steam.status();
    if (st.running) await steam.shutdown(loc.exe);
    const login = steam.removeAccount(loc.dir, sid);
    const reg = await steam.readSteamReg();
    if (login && reg.autoLoginUser.toLowerCase() === login.toLowerCase()) await steam.regSet('AutoLoginUser', 'REG_SZ', '');
    store.forget(sid);
    store.removeToken(sid);
    store.removeCredentials(sid);
    const restarted = st.running && st.activeSid && st.activeSid !== sid;
    if (restarted) steam.start(loc.exe, store.settings().steamArgs);
    return { restarted, wasCurrent: st.activeSid === sid };
  });
}

async function refreshStats(sid) {
  // Locked (Lock now): the saved sign-in can't be read, and must not be mistaken for a broken one and deleted.
  if (store.vault.isLocked()) return { ok: false, locked: true };
  if (fetching.has(sid)) return { ok: false, busy: true };
  fetching.add(sid);
  const warnings = [];
  const progress = step => send('stats', { sid, step });
  try {
    progress(0);
    try {
      const pub = await fetchPublic(sid);
      store.setCache(sid, { pub, pubAt: Date.now() });
    } catch (e) {
      warnings.push({ type: 'error', title: 'Public profile unavailable', msg: e.message });
    }
    let token = store.getToken(sid);
    if (!token && store.isLinked(sid)) {
      // Token exists but can't be decrypted (e.g. Windows profile changed).
      store.removeToken(sid);
      warnings.push({ type: 'error', title: 'Link expired', msg: 'The saved sign-in couldn\'t be read on this PC. Link the account again.' });
    }
    if (token) {
      progress(1);
      try {
        const prev = store.cache(sid).stats;
        let res;
        try {
          res = await fetchLinked(sid, token, s => progress(Math.min(3, s + 1)), t => store.setToken(sid, t));
        } catch (e) {
          // Token expired but we have stored credentials → mint a fresh one silently and retry once.
          if (e.code === 'relink' && store.hasCredentials(sid)) {
            const r = await link.silentRelink(sid);
            if (r.ok) { token = store.getToken(sid); res = await fetchLinked(sid, token, s => progress(Math.min(3, s + 1)), t => store.setToken(sid, t)); }
            else throw e;
          } else throw e;
        }
        if (!res.cs2 && prev && prev.cs2) res.cs2 = prev.cs2; // keep last known CS2 stats if we had to skip
        store.setCache(sid, { stats: res, statsAt: Date.now() });
        if (res.cs2Note === 'in-game') warnings.push({ type: 'warning', title: 'CS2 stats skipped', msg: 'This account is in a game right now, and asking CS2 would kick it. Showing the last known CS2 stats.' });
        if (res.cs2Note === 'gc-timeout') warnings.push({ type: 'warning', title: "CS2 didn't answer", msg: 'CS2\'s servers took too long. Try refreshing again in a bit.' });
      } catch (e) {
        if (e.code === 'relink') { store.removeToken(sid); store.dropStats(sid); }
        warnings.push({ type: 'error', title: e.code === 'relink' ? 'Link expired' : 'Couldn\'t fetch account stats', msg: e.message });
      }
    }
    return { ok: true, account: oneAccount(sid), warnings };
  } finally {
    fetching.delete(sid);
    send('stats', { sid, step: null });
  }
}

// Resolution profiles are made by the user; a game stores a profile id (or null for "don't change").
function cleanProfile(p) {
  const w = Math.round(+p.w), h = Math.round(+p.h), hz = Math.round(+p.hz) || 0;
  if (!(w >= 320 && w <= 16384 && h >= 200 && h <= 16384) || hz < 0 || hz > 1000) return null;
  return { id: /^r\d+$/.test(p.id) ? p.id : 'r' + Date.now(), name: String(p.name || '').trim().slice(0, 40) || w + '×' + h, w, h, hz, stretch: !!p.stretch };
}
const validRes = id => store.resProfiles().some(p => p.id === id) ? id : null;

const player = createPlayer({ getLoc: () => loc, accounts, switchTo, send, applyNormal: () => applyNormal(), beforeLaunch: (g, sid) => { if (String(g.appid) === '730') applyCs2Autoexec(sid); } });

// First run: the current layout is the normal one. While no game profile is active, remember where
// each switched-on monitor sits, so the normal setup can put monitors back in the same place.
// Monitor ids used to be Windows' DISPLAYn names, which can change; now they're hardware keys.
function migrateMonIds(monitors) {
  const map = Object.fromEntries(monitors.filter(m => m.id !== m.name).map(m => [m.name, m.id]));
  const fix = v => (v && map[v]) || v;
  const s = store.settings(), patch = {};
  if (s.normalMon && map[s.normalMon]) patch.normalMon = fix(s.normalMon);
  if (Array.isArray(s.normalOn) && s.normalOn.some(v => map[v])) patch.normalOn = [...new Set(s.normalOn.map(fix))];
  if (Object.keys(patch).length) store.setSettings(patch);
  const pos = store.monPos();
  if (Object.keys(pos).some(k => map[k])) store.setMonPos(Object.fromEntries(Object.entries(pos).map(([k, v]) => [fix(k), v])));
  for (const [gid, cfg] of Object.entries(store.allGameCfgs())) if (cfg.display && map[cfg.display.mon]) store.setGameCfg(gid, { display: { mon: fix(cfg.display.mon) } });
}

function rememberNormal(monitors) {
  migrateMonIds(monitors);
  const s = store.settings();
  if (!s.normalMon) { const p = monitors.find(x => x.primary); if (p) store.setSettings({ normalMon: p.id }); }
  if (!s.normalOn && monitors.length) store.setSettings({ normalOn: monitors.filter(x => x.attached).map(x => x.id) });
  if (store.displaySaved() || player.current()) return;
  const pos = { ...store.monPos() };
  let changed = false;
  for (const m of monitors) if (m.attached) {
    const p = { x: m.x, y: m.y, w: m.w, h: m.h, hz: m.hz, or: m.or }, o = pos[m.id];
    if (!o || o.x !== p.x || o.y !== p.y || o.w !== p.w || o.h !== p.h || o.hz !== p.hz || o.or !== p.or) { pos[m.id] = p; changed = true; }
  }
  if (changed) store.setMonPos(pos);
}

const applyNormal = () => { const s = store.settings(); return display.applyNormal(s.normalOn || [], s.normalMon, store.monPos()); };

function winAccent() {
  try { const c = systemPreferences.getAccentColor(); return c ? '#' + c.slice(0, 6) : null; } catch { return null; }
}

// --play=<gameId> from a desktop shortcut
const playArg = argv => { const a = (argv || []).find(x => /^--play=/.test(x)); return a ? a.slice(7) : null; };
// --script=<script id> or --script=ask (F-007). A game with scripts and no --script (older shortcuts) asks too.
const scriptArg = argv => { const a = (argv || []).find(x => /^--script=[a-z0-9]{1,16}$/.test(x)); return a ? a.slice(9) : null; };

// ---------- IPC ----------

const isEpicAcct = k => typeof k === 'string' && /^ea:[0-9a-f]{16}$/.test(k);

function ipc() {
  ipcMain.handle('state', async () => {
    await detect();
    loadGames();
    const v = store.vault.status();
    if (v.locked) return { locked: true, vault: v, version: app.getVersion(), zoom: zoomFactor };
    const accs = accounts();
    const monitors = await display.list().catch(() => []);
    rememberNormal(monitors);
    return {
      steam: steamState(), accounts: accs, games, settings: { ...store.settings(), startup: startsWithWindows(), hotkeyError: hotkey.error(), hotkeyDefault: hotkey.DEFAULT_KEY }, devProfile: process.argv.includes('--dev-profile'), version: app.getVersion(), busy, zoom: zoomFactor,
      update: updater.current(), vault: v, lib: library.build(loc.dir), monitors, winAccent: winAccent(), session: player.current(),
      displaySaved: !!store.displaySaved(), monPos: store.monPos(), resProfiles: store.resProfiles(), playLog: store.playLog(), sessions: store.sessions(), newInstall: !store.existedBefore(),
    };
  });
  ipcMain.handle('switch', (_, sid) => switchTo(String(sid)));
  ipcMain.handle('steam:close', () => closeSteam());
  ipcMain.handle('steam:start', () => startSteam());
  ipcMain.handle('add', () => addAccount());
  ipcMain.handle('add:cancel', () => { if (adding) adding.cancelled = true; });
  ipcMain.handle('forget', (_, sid) => player.current() ? { ok: false, code: 'RUNNING', error: 'A game SwapDeck launched is still running. Restarting Steam now would close it, so quit the game (or press Stop) first.' } : forget(String(sid)));
  ipcMain.handle('meta', (_, sid, patch) => {
    const allowed = {};
    for (const k of ['note', 'pinned', 'launch']) if (k in patch) allowed[k] = patch[k];
    if ('tags' in patch) { allowed.tags = cleanTags(patch.tags); rememberTags(allowed.tags); }
    if (allowed.note != null) allowed.note = String(allowed.note).slice(0, 140);
    store.setMeta(String(sid), allowed);
    return oneAccount(String(sid));
  });
  ipcMain.handle('settings', (_, patch) => {
    const allowed = {};
    for (const k of ['launchAfter', 'defaultGame', 'closeAfter', 'steamArgs', 'base', 'accent', 'customAccent', 'followTag', 'reduceMotion', 'normalMon']) if (k in patch) allowed[k] = patch[k];
    if ('startView' in patch) allowed.startView = patch.startView === 'lib' ? 'lib' : 'acc';
    if (typeof patch.lastSeenVersion === 'string' && /^\d+\.\d+\.\d+$/.test(patch.lastSeenVersion)) allowed.lastSeenVersion = patch.lastSeenVersion;
    if (Array.isArray(patch.favOrder)) allowed.favOrder = patch.favOrder.filter(x => typeof x === 'string' && x.length <= 80).slice(0, 1000);
    if (Array.isArray(patch.spRecent)) allowed.spRecent = patch.spRecent.filter(x => typeof x === 'string' && x.length <= 80).slice(0, 4);
    if (Array.isArray(patch.notesRead)) allowed.notesRead = patch.notesRead.filter(x => typeof x === 'string' && x.length <= 400).slice(-200);
    if (Array.isArray(patch.hiddenGames)) allowed.hiddenGames = patch.hiddenGames.filter(x => typeof x === 'string' && x.length <= 80).slice(0, 2000);
    if (Array.isArray(patch.hiddenAccts)) allowed.hiddenAccts = patch.hiddenAccts.filter(x => typeof x === 'string' && /^\d{1,20}$/.test(x)).slice(0, 200);
    if ('layout' in patch) allowed.layout = patch.layout === 'library' ? 'library' : 'classic';
    if ('accountStyle' in patch) allowed.accountStyle = patch.accountStyle === 'gallery' ? 'gallery' : 'grid';
    if ('tray' in patch) allowed.tray = !!patch.tray;
    if ('showNotInstalled' in patch) allowed.showNotInstalled = !!patch.showNotInstalled;
    if ('hideNames' in patch) allowed.hideNames = !!patch.hideNames;
    if ('obDone' in patch) allowed.obDone = !!patch.obDone;
    if ('showPacks' in patch) allowed.showPacks = !!patch.showPacks;
    // Modpacks the user added to the Library, and the ones SwapDeck already offered (so only new ones are offered again).
    for (const k of ['packsAdded', 'packsSeen']) if (Array.isArray(patch[k])) allowed[k] = [...new Set(patch[k].filter(x => typeof x === 'string' && /^mc:(modrinth|curseforge|prism):[0-9a-f]{16}$/.test(x)))].slice(0, 500);
    for (const k of ['showEpic', 'showEpicOwned']) if (k in patch) allowed[k] = !!patch[k];
    if (Array.isArray(patch.epicAcctSeen)) allowed.epicAcctSeen = [...new Set(patch.epicAcctSeen.filter(isEpicAcct))].slice(0, 100);
    for (const k of ['epicAdded', 'epicSeen']) if (Array.isArray(patch[k])) allowed[k] = [...new Set(patch[k].filter(x => typeof x === 'string' && /^epic:[0-9a-f]{16}$/.test(x)))].slice(0, 1000);
    if ('darkBase' in patch) allowed.darkBase = patch.darkBase === 'oled' ? 'oled' : 'dark';
    if ('stopPref' in patch) allowed.stopPref = ['ask', 'track', 'close'].includes(patch.stopPref) ? patch.stopPref : 'ask';
    if ('libStart' in patch) allowed.libStart = ['games', 'recent', 'fav', 'upd'].includes(patch.libStart) ? patch.libStart : 'games';
    if ('hotkeyOn' in patch) allowed.hotkeyOn = !!patch.hotkeyOn;
    if (patch.tagColor && typeof patch.tagColor === 'object') allowed.tagColors = withTagColor(patch.tagColor);
    let keyError = null;
    // A new key is only saved once Windows has accepted it, so a refused key leaves the old one in place.
    if ('hotkey' in patch) {
      const key = String(patch.hotkey), r = hotkey.keyProblem(key) ? { ok: false, error: hotkey.keyProblem(key) } : hotkey.apply({ ...store.settings(), ...allowed, hotkey: key });
      if (r.ok) allowed.hotkey = key; else keyError = r.error;
    }
    if ('startup' in patch) { try { setStartWithWindows(patch.startup); } catch (e) { store.logError && store.logError('startup', e); } }
    if (Array.isArray(patch.normalOn)) allowed.normalOn = patch.normalOn.map(String).slice(0, 16);
    if ('uiScale' in patch && (patch.uiScale === 'auto' || SCALES.includes(patch.uiScale))) allowed.uiScale = patch.uiScale;
    const s = { ...store.setSettings(allowed), startup: startsWithWindows() };
    if ('uiScale' in allowed) applyZoom(false);
    if ('tray' in allowed) updateTray();
    if ('tray' in allowed || 'hotkeyOn' in allowed) hotkey.apply(store.settings());
    return { ...s, hotkeyError: keyError || hotkey.error(), hotkeyDefault: hotkey.DEFAULT_KEY };
  });
  ipcMain.handle('steam:browse', async () => {
    const r = await dialog.showOpenDialog(win, {
      title: 'Find steam.exe', properties: ['openFile'],
      filters: [{ name: 'Steam', extensions: ['exe'] }],
      defaultPath: loc.exe || 'C:\\Program Files (x86)\\Steam\\steam.exe',
    });
    if (r.canceled || !r.filePaths[0]) return { ok: false };
    const p = r.filePaths[0];
    if (path.basename(p).toLowerCase() !== 'steam.exe') return { ok: false, error: 'That isn\'t steam.exe.' };
    store.setSettings({ steamExe: p });
    await detect();
    loadGames();
    return { ok: true, path: p };
  });
  ipcMain.handle('update:check', () => updater.check(true));
  // Installing quits SwapDeck, which would cut short putting the display and sound back after a game.
  ipcMain.handle('update:install', () => {
    if (player.current()) return { ok: false, error: 'A game SwapDeck launched is still running. Quit the game (or press Stop) first; the update also installs when you quit SwapDeck.' };
    updater.install();
    return { ok: true };
  });
  ipcMain.handle('vault:status', () => store.vault.status());
  ipcMain.handle('vault:unlock', (_, password) => store.vault.unlock(String(password)));
  ipcMain.handle('tags:rename', (_, from, to) => renameTag(String(from), String(to)));
  ipcMain.handle('tags:delete', (_, tag) => deleteTag(String(tag)));
  ipcMain.handle('tags:create', (_, name, rgb) => createTag(String(name), rgb == null ? null : String(rgb)));
  ipcMain.handle('vault:lock', () => { store.vault.lock(); return store.vault.status(); });
  ipcMain.handle('vault:set', (_, password, autoUnlock) => {
    if (store.vault.mode() === 'master') return { ok: false, error: 'A master password is already set.' };
    if (!password || String(password).length < 4) return { ok: false, error: 'Use at least 4 characters.' };
    try { store.reencryptAround(() => store.vault.enable(String(password), !!autoUnlock)); return { ok: true, vault: store.vault.status() }; }
    catch (e) { return { ok: false, error: e.message }; }
  });
  ipcMain.handle('vault:change', (_, oldPw, newPw) => {
    if (!newPw || String(newPw).length < 4) return { ok: false, error: 'Use at least 4 characters.' };
    let r;
    try { store.reencryptAround(() => { r = store.vault.change(String(oldPw), String(newPw)); if (!r.ok) throw new Error(r.error); }); }
    catch (e) { return { ok: false, error: e.message }; }
    return { ok: true, vault: store.vault.status() };
  });
  ipcMain.handle('vault:remove', (_, password) => {
    if (store.vault.mode() !== 'master') return { ok: false, error: 'No master password is set.' };
    const chk = store.vault.unlock(String(password));
    if (!chk.ok) return chk;
    try { store.reencryptAround(() => store.vault.disable()); return { ok: true, vault: store.vault.status() }; }
    catch (e) { return { ok: false, error: e.message }; }
  });
  ipcMain.handle('vault:autounlock', (_, on) => { store.vault.setAutoUnlock(!!on); return store.vault.status(); });
  ipcMain.handle('stats:refresh', (_, sid) => refreshStats(String(sid)));
  ipcMain.handle('link:qr', (_, sid) => link.startQR(String(sid), e => send('link', e), onLinked));
  ipcMain.handle('link:pw', (_, sid, login, pw, remember) => link.startPassword(String(sid), String(login), String(pw), e => send('link', e), onLinked, !!remember));
  ipcMain.handle('link:token', (_, sid, token) => link.pasteToken(String(sid), String(token), e => send('link', e), onLinked));
  ipcMain.handle('link:code', (_, code) => link.submitCode(String(code), e => send('link', e)));
  ipcMain.handle('link:cancel', () => link.cancel());
  ipcMain.handle('unlink', (_, sid) => { store.removeToken(String(sid)); store.removeCredentials(String(sid)); store.dropStats(String(sid)); return oneAccount(String(sid)); });
  ipcMain.handle('credentials:clear', (_, sid) => { store.removeCredentials(String(sid)); return oneAccount(String(sid)); });
  // Game details (Overview): what Steam keeps on this PC about a game. appid is checked before any file is read.
  const isAppid = v => /^\d{1,10}$/.test(String(v));
  ipcMain.handle('lib:updates', () => loc.dir ? gameinfo.updates(loc.dir) : {});
  ipcMain.handle('lib:updHistory', () => loc.dir ? gameinfo.recentUpdates(loc.dir, 30) : []);
  ipcMain.handle('game:status', (_, appid) => isAppid(appid) && loc.dir ? gameinfo.updateStatus(loc.dir, String(appid)) : { state: 'missing' });
  ipcMain.handle('game:local', (_, appid) => {
    if (!isAppid(appid) || !loc.dir) return null;
    const shots = accounts().map(a => {
      const acct = String(steam.accountIdFromSid(a.sid)), list = gameinfo.screenshots(loc.dir, acct, String(appid));
      return { sid: a.sid, acct, count: list.length, items: list.slice(0, 12), ach: achievements.summary(achievements.achievements(loc.dir, acct, String(appid))) };
    });
    return { workshop: gameinfo.workshop(loc.dir, String(appid)), shots };
  });
  // From Steam's public servers; each part fails on its own so one slow answer doesn't hide the other.
  ipcMain.handle('game:web', async (_, appid) => {
    if (!isAppid(appid)) return null;
    const [news, dlc] = await Promise.allSettled([steamweb.news(String(appid)), steamweb.dlc(loc.dir, String(appid))]);
    return { news: news.status === 'fulfilled' ? news.value : null, dlc: dlc.status === 'fulfilled' ? dlc.value : null };
  });
  // Connected accounts only: friends who play the game and which of its DLC the account owns.
  ipcMain.handle('game:connected', async (_, appid, sid) => {
    if (!isAppid(appid) || !/^\d{17}$/.test(String(sid))) return null;
    let token = null;
    try { token = store.getToken(String(sid)); } catch {}
    if (!token) return { linked: false };
    const dlc = await steamweb.dlc(loc.dir, String(appid)).catch(() => null);
    const res = await connected.forGame(String(sid), token, String(appid), dlc ? dlc.items.map(d => d.appid) : [], t2 => store.setToken(String(sid), t2));
    return { linked: true, ...res };
  });
  ipcMain.handle('steam:post', (_, appid, gid) => isAppid(appid) && /^\d{1,20}$/.test(String(gid)) ? steamweb.newsPost(String(appid), String(gid)).catch(() => null) : null);
  // Links inside a news post: https only. Steam's own pages open in the Steam client, everything else in the browser.
  ipcMain.handle('news:link', (_, url) => {
    let u;
    try { u = new URL(String(url).slice(0, 2000)); } catch { return { ok: false }; }
    if (u.protocol !== 'https:' || u.username || u.password) return { ok: false };
    const steamHost = ['store.steampowered.com', 'steamcommunity.com', 'help.steampowered.com'].includes(u.hostname);
    shell.openExternal(steamHost ? 'steam://openurl/' + u.href : u.href);
    return { ok: true };
  });
  ipcMain.handle('steam:news', (_, appid, gid) => {
    const url = newsPage(appid, gid);
    if (url) shell.openExternal(url);
    return { ok: !!url };
  });
  ipcMain.handle('game:achievements', (_, appid, sid) => {
    if (!isAppid(appid) || !/^\d{17}$/.test(String(sid)) || !loc.dir) return null;
    return achievements.achievements(loc.dir, String(steam.accountIdFromSid(String(sid))), String(appid));
  });
  // Bell > new patch notes: the newest announcement of up to 10 games (public, cached an hour, no sign-in).
  ipcMain.handle('news:latest', async (_, appids) => {
    if (!Array.isArray(appids)) return [];
    const ids = [...new Set(appids.map(String).filter(isAppid))].slice(0, 10), out = [];
    for (const id of ids) {
      const list = await steamweb.news(id).catch(() => null);
      if (list && list[0]) out.push({ appid: id, gid: list[0].gid, title: list[0].title, at: list[0].at, patch: !!list[0].patch });
    }
    return out;
  });
  ipcMain.handle('ach:rarity', (_, appid) => isAppid(appid) ? steamweb.rarity(String(appid)).catch(() => null) : null);
  ipcMain.handle('ach:recent', (_, appids) => {
    if (!loc.dir || !Array.isArray(appids)) return [];
    const ids = appids.map(String).filter(isAppid).slice(0, 20);
    const s = store.settings(), hidden = new Set(s.hiddenAccts || []);
    return achievements.recent(loc.dir, accounts().filter(a => s.layout !== 'library' || !hidden.has(a.sid)).map(a => ({ sid: a.sid, acct: String(steam.accountIdFromSid(a.sid)) })), ids);
  });
  ipcMain.handle('game:shotFolder', (_, appid, sid) => {
    if (!isAppid(appid) || !/^\d{17}$/.test(String(sid)) || !loc.dir) return { ok: false };
    const dir = gameinfo.screenshotFolder(loc.dir, steam.accountIdFromSid(String(sid)), String(appid));
    if (!fs.existsSync(dir)) return { ok: false };
    shell.openPath(dir);
    return { ok: true };
  });
  ipcMain.handle('steam:page', (_, kind, appid) => {
    const url = steamPage(String(kind), appid);
    if (url) shell.openExternal(url);
    return { ok: !!url };
  });
  ipcMain.handle('open', (_, url) => {
    if (/^https:\/\/steamcommunity\.com\/profiles\/\d{17}\/?$/.test(url) || url === 'https://github.com/byteminite/SwapDeck/releases' || url === 'https://github.com/byteminite/SwapDeck/issues/new' || url === 'https://store.steampowered.com/about/' || url === 'https://munderdiffl.in/' || url === 'https://pandaos.ai/') shell.openExternal(url);
  });

  // ---- library ----
  const findGame = id => library.build(loc.dir).find(g => g.id === id);
  ipcMain.handle('lib:list', () => library.build(loc.dir));
  // Every modpack the launchers have, added or not, for the review list (nothing here changes the Library).
  ipcMain.handle('packs:found', () => { const added = new Set(store.settings().packsAdded || []); return modpacks.scan(store.settings().showPacks !== false).map(p => ({ id: p.id, name: p.name, label: p.label, icon: p.icon ? 'sdimg://pack/' + p.id.split(':')[2] : null, added: added.has(p.id) })); });
  // Every game the Epic Games Launcher has installed, added or not, for the review list. Icons are read from the .exe.
  const epicOn = () => store.settings().showEpic !== false;
  ipcMain.handle('epic:found', async () => {
    // Games an added Epic account owns are in the Library anyway, so they aren't offered here.
    const added = new Set(store.settings().epicAdded || []), mine = epicaccounts.owned(), list = epic.scan(epicOn()).filter(g => !mine.has(g.id));
    await Promise.all(list.map(g => epicart.saveIcon(g, epic.keyOf(g.id)).catch(() => {})));
    return list.map(g => ({ id: g.id, name: g.name, label: g.label, icon: epicart.has(epic.keyOf(g.id), 'icon') ? 'sdimg://epic/' + epic.keyOf(g.id) + '/icon' : null, added: added.has(g.id) }));
  });
  // Store pictures for the Epic games in the Library that don't have them yet. Answers how many got new ones. With an
  // id: that game's banner too, for its page.
  const withPics = g => ({ ...g, pics: epicaccounts.pictures(g.itemId) });
  ipcMain.handle('epic:art', (_, id) => {
    if (store.vault.isLocked()) return 0;
    const list = library.epicList(), one = id && list.find(g => g.id === id);
    if (id) return one ? epicart.fetchStoreArt(withPics(one), epic.keyOf(one.id), true).then(Number).catch(() => 0) : 0;
    return epicart.ensure(list.map(withPics), epic.keyOf).catch(() => 0);
  });
  // Epic accounts: read from the launcher's own list on this PC (epicaccounts.js). Nothing is shown while SwapDeck is locked.
  ipcMain.handle('epic:accounts', () => epicOn() && !store.vault.isLocked() ? epicaccounts.sync() : null);
  ipcMain.handle('epic:addAccount', (_, key) => !store.vault.isLocked() && isEpicAcct(key) && epicaccounts.add(key));
  ipcMain.handle('epic:removeAccount', (_, key) => {
    if (store.vault.isLocked() || !isEpicAcct(key)) return false;
    // Games installed on this PC stay in the Library, as if you had picked them yourself.
    const here = new Set(epic.scan().map(g => g.id)), s = store.settings(), stay = epicaccounts.remove(key).filter(id => here.has(id));
    store.setSettings({ epicAdded: [...new Set([...(s.epicAdded || []), ...stay])], epicAcctSeen: [...new Set([...(s.epicAcctSeen || []), key])] });
    return store.settings();
  });
  ipcMain.handle('epic:openLauncher', () => shell.openExternal('com.epicgames.launcher://').then(() => true, () => false));
  ipcMain.handle('lib:addSteamGame', (_, appid, name) => {
    if (!isAppid(appid)) return null;
    const id = 'steam:' + appid;
    const lib = library.build(loc.dir);
    if (!lib.some(x => x.id === id)) {
      store.setGameCfg(id, { name: String(name || '').slice(0, 200) });
      return library.build(loc.dir).find(x => x.id === id) || null;
    }
    return lib.find(x => x.id === id);
  });
  // The parts of a game's setup that a script can also have its own copy of (Setup > Scripts > Custom options).
  const setupPatch = (g, patch) => {
    const allowed = {};
    if ('acct' in patch) allowed.acct = typeof patch.acct === 'string' && /^\d{17}$/.test(patch.acct) ? patch.acct : null;
    if ('opts' in patch) allowed.opts = String(patch.opts || '').slice(0, 400);
    if (patch.display) allowed.display = {
      ...('mon' in patch.display ? { mon: patch.display.mon || null } : {}),
      ...('mode' in patch.display ? { mode: patch.display.mode === 'only' ? 'only' : 'primary' } : {}),
      ...('restore' in patch.display ? { restore: !!patch.display.restore } : {}),
      ...('res' in patch.display ? { res: validRes(patch.display.res) } : {}),
    };
    if ('launcher' in patch) allowed.launcher = g.steam && typeof patch.launcher === 'string' && /\.exe$/i.test(patch.launcher) ? patch.launcher : null;
    if ('audio' in patch) allowed.audio = typeof patch.audio === 'string' && patch.audio ? patch.audio.slice(0, 300) : null;
    if (Array.isArray(patch.apps)) allowed.apps = patch.apps
      .filter(a => a && typeof a.path === 'string' && /.exe$/i.test(a.path))
      .slice(0, 8)
      .map(a => ({ path: a.path, args: String(a.args || '').slice(0, 300), close: a.close !== false }));
    return allowed;
  };
  const cleanScriptsOf = (g, list) => beforelaunch.cleanScripts(list, custom => setupPatch(g, custom));
  // A card changed on a script's own setup screen ("<game id>#sc:<script id>"): it's saved on that script, not the game.
  const setScriptSetup = (gid, sid, patch) => {
    const g = findGame(gid), sc = g && (g.scripts || []).find(s => s.id === sid);
    if (!sc) return null;
    const add = setupPatch(g, patch), custom = sc.custom || {};
    if (add.display) add.display = { ...(custom.display || g.display), ...add.display };
    library.setCfg(g, { scripts: cleanScriptsOf(g, g.scripts.map(s => s === sc ? { ...s, custom: { ...custom, ...add } } : s)) });
    return findGame(g.id);
  };
  ipcMain.handle('lib:set', (_, id, patch) => {
    const own = /^(.+)#sc:([a-z0-9]{1,16})$/.exec(String(id));
    if (own) return setScriptSetup(own[1], own[2], patch || {});
    const g = findGame(String(id)); if (!g) return null;
    const allowed = setupPatch(g, patch);
    if ('acct' in patch) allowed.acctSet = true;
    if ('tags' in patch) { allowed.tags = cleanTags(patch.tags); rememberTags(allowed.tags); }
    if ('fav' in patch) allowed.fav = !!patch.fav;
    if ('note' in patch) allowed.note = String(patch.note || '').slice(0, 1000);
    // Change artwork (Steam games): only files lib:pickImage copied into the covers folder, or null to go back.
    const artFile = v => typeof v === 'string' && /^c\d{10,16}\.(jpg|jpeg|png|webp)$/.test(v) ? v : null;
    if ((g.steam || g.pack || g.epic) && 'artCover' in patch) allowed.artCover = artFile(patch.artCover);
    if ((g.steam || g.pack || g.epic) && 'artHero' in patch) allowed.artHero = artFile(patch.artHero);
    if ('heroPos' in patch) allowed.heroPos = Math.max(0, Math.min(100, Math.round(Number(patch.heroPos) || 0)));
    if (Array.isArray(patch.scripts)) allowed.scripts = cleanScriptsOf(g, patch.scripts);
    library.setCfg(g, allowed);
    return findGame(g.id);
  });
  ipcMain.handle('lib:pickExe', async () => {
    const r = await dialog.showOpenDialog(win, { title: "Choose the game's .exe", properties: ['openFile'], filters: [{ name: 'Programs', extensions: ['exe'] }] });
    return r.canceled ? null : r.filePaths[0];
  });
  ipcMain.handle('lib:pickImage', async () => {
    const r = await dialog.showOpenDialog(win, { title: 'Choose a cover image', properties: ['openFile'], filters: [{ name: 'Images', extensions: ['jpg', 'jpeg', 'png', 'webp'] }] });
    if (r.canceled || !r.filePaths[0]) return null;
    const src = r.filePaths[0], dir = path.join(app.getPath('userData'), 'covers');
    fs.mkdirSync(dir, { recursive: true });
    const file = 'c' + Date.now() + path.extname(src).toLowerCase();
    fs.copyFileSync(src, path.join(dir, file));
    return { file, url: 'sdimg://cover/' + file, name: path.basename(src) };
  });
  ipcMain.handle('lib:saveCustom', (_, g) => {
    if (!g || !g.exe || !String(g.name || '').trim()) return null;
    const list = store.customGames().slice();
    const rec = { id: g.id && list.some(x => x.id === g.id) ? g.id : 'g' + Date.now(), name: String(g.name).trim().slice(0, 80), exe: String(g.exe), img: g.img || null, iconMode: g.iconMode === 'exe' ? 'exe' : 'gen' };
    const i = list.findIndex(x => x.id === rec.id);
    if (i >= 0) list[i] = rec; else list.push(rec);
    store.setCustomGames(list);
    store.setGameCfg(rec.id, { opts: String(g.opts || '').slice(0, 400) });
    return rec.id;
  });
  ipcMain.handle('lib:removeCustom', (_, id) => {
    const list = store.customGames(), rec = list.find(x => x.id === id);
    if (!rec) return null;
    store.setCustomGames(list.filter(x => x.id !== id));
    return { rec, cfg: store.gameCfg(id) };
  });
  ipcMain.handle('lib:restoreCustom', (_, saved) => {
    if (!saved || !saved.rec) return false;
    store.setCustomGames([...store.customGames().filter(x => x.id !== saved.rec.id), saved.rec]);
    if (saved.cfg) store.setGameCfg(saved.rec.id, saved.cfg);
    return true;
  });
  // dest: { world: <saves folder name> } or { server: <address> }; play.js checks it against the pack's own folder.
  const cleanDest = d => !d || typeof d !== 'object' ? null : typeof d.world === 'string' && d.world.length < 200 ? { world: d.world } : typeof d.server === 'string' && modpacks.SERVER_ADDR.test(d.server) ? { server: d.server } : null;
  ipcMain.handle('game:play', (_, id, asSid, script, dest) => player.play(String(id), /^\d{17}$/.test(String(asSid)) ? String(asSid) : null, typeof script === 'string' && /^[a-z0-9]{1,16}$/.test(script) ? script : null, cleanDest(dest)));
  // A modpack's worlds and servers (F-008), read from its folder on demand.
  const packOf = id => { const g = findGame(String(id)); return g && g.pack ? modpacks.scan(store.settings().showPacks !== false).find(p => p.id === g.id) || null : null; };
  ipcMain.handle('pack:places', (_, id) => {
    const p = packOf(id); if (!p) return null;
    const key = p.id.split(':')[2];
    const worlds = mcworlds.worlds(p.folder).map(w => ({ ...w, icon: w.icon ? 'sdimg://world/' + key + '/' + encodeURIComponent(w.folder) : null }));
    const servers = mcworlds.servers(p.folder).map(s => ({ ...s, icon: s.icon ? 'data:image/png;base64,' + s.icon : null }));
    return { worlds, servers, canJump: modpacks.canJump(p), launcher: p.launcher };
  });
  ipcMain.handle('pack:openWorld', (_, id, world) => {
    const p = packOf(id), dir = p && mcworlds.worldFolder(p.folder, world);
    if (!dir) return { ok: false };
    shell.openPath(dir);
    return { ok: true };
  });
  ipcMain.handle('game:scriptDecide', (_, choice) => player.decide(choice === 'anyway' ? 'anyway' : 'cancel'));
  // Setup > Scripts > Test: run one script now, the same way Play does, and say how it went.
  ipcMain.handle('lib:testScript', async (_, id, scriptId) => {
    const g = findGame(String(id)), sc = g && (g.scripts || []).find(x => x.id === scriptId);
    if (!sc) return { ok: false, error: "That script is no longer in this game's setup." };
    return beforelaunch.runWithLimit(sc).first;
  });
  // Right-click > Open folder: the game's install folder (Steam) or the folder its .exe is in.
  ipcMain.handle('game:folder', (_, id) => {
    const g = findGame(String(id)), dir = g && (g.steam || g.pack || g.epic ? g.folder : g.exe && path.dirname(g.exe));
    if (!dir || !fs.existsSync(dir)) return { ok: false };
    shell.openPath(dir);
    return { ok: true };
  });
  ipcMain.handle('game:stop', (_, mode) => mode === 'close' ? player.stopClose() : player.stop());
  ipcMain.handle('game:shortcut', (_, id, scriptId) => {
    const g = findGame(String(id)); if (!g) return { ok: false, error: 'Game not found.' };
    // A game with scripts: one shortcut per script, or one that asks which script every time.
    const sc = (g.scripts || []).find(s => s.id === scriptId), ask = !sc && (g.scripts || []).length > 0;
    const exe = process.env.PORTABLE_EXECUTABLE_FILE || process.execPath;
    const args = (app.isPackaged ? '' : '"' + app.getAppPath() + '" ') + '--play=' + g.id + (sc ? ' --script=' + sc.id : ask ? ' --script=ask' : '');
    const file = path.join(app.getPath('desktop'), (g.name + (sc ? ' (' + sc.name + ')' : '')).replace(/[\\/:*?"<>|]/g, '').trim() + '.lnk');
    const ok = shell.writeShortcutLink(file, { target: exe, args, description: 'Play ' + g.name + ' through SwapDeck', icon: g.steam ? exe : g.exe, iconIndex: 0 });
    return ok ? { ok: true, file: path.basename(file) } : { ok: false, error: "Windows didn't create the shortcut." };
  });

  // ---- displays ----
  ipcMain.handle('display:list', () => display.list().catch(() => []));
  ipcMain.handle('audio:list', () => audio.list().catch(() => []));
  ipcMain.handle('play:log', () => store.playLog());
  ipcMain.handle('play:sessions', () => store.sessions());
  ipcMain.handle('lib:steamOpts', (_, id) => {
    const g = findGame(String(id)); if (!g || !g.steam) return [];
    const names = Object.fromEntries(accounts().map(a => [a.sid, a.name]));
    return steam.steamLaunchOptions(loc.dir, g.appid).map(o => ({ ...o, name: names[o.sid] || 'another account' }));
  });
  // ---- CS2 per-account settings ----
  ipcMain.handle('cs2:info', (_, sid) => {
    sid = String(sid);
    const installed = !!cs2Folder();
    return {
      installed, autoexec: store.cs2Cfg(sid).autoexec || '', hasSettings: installed && steam.cs2HasSettings(loc.dir, sid),
      sources: installed ? accounts().filter(a => a.sid !== sid && steam.cs2HasSettings(loc.dir, a.sid)).map(a => ({ sid: a.sid, name: a.name })) : [],
    };
  });
  ipcMain.handle('cs2:autoexec', (_, sid, text) => {
    store.setCs2Cfg(String(sid), { autoexec: String(text || '').slice(0, 20000) });
    // Signed in on this account right now: put it in place straight away.
    if (lastStatus.running && lastStatus.activeSid === String(sid)) applyCs2Autoexec(String(sid));
    return true;
  });
  ipcMain.handle('cs2:copy', async (_, fromSid, toSid) => {
    const r = await steam.readSteamReg().catch(() => null);
    if (r && String(r.runningAppId) === '730') return { ok: false, error: 'Close CS2 first, it saves its settings when it exits.' };
    try { const res = steam.cs2CopySettings(loc.dir, String(fromSid), String(toSid)); return { ok: true, ...res }; }
    catch (e) { return { ok: false, error: e.message }; }
  });
  // ---- tray panel ----
  ipcMain.handle('tray:data', () => {
    const s = store.settings(), act = steamState().activeSid, hidden = new Set(s.layout === 'library' ? s.hiddenAccts || [] : []);
    // Lock now: the panel shows nothing about accounts or games until SwapDeck is unlocked.
    if (store.vault.isLocked()) return { locked: true, version: app.getVersion(), settings: { base: s.base, accent: s.accent, customAccent: s.customAccent, reduceMotion: s.reduceMotion } };
    const accs = accounts().filter(a => !hidden.has(a.sid) || a.sid === act), lib = library.build(loc.dir), upd = loc.dir ? gameinfo.updates(loc.dir) : {};
    return {
      steam: steamState(), version: app.getVersion(), session: player.current(), winAccent: winAccent(),
      settings: { base: s.base, accent: s.accent, customAccent: s.customAccent, reduceMotion: s.reduceMotion, stopPref: s.layout === 'library' ? s.stopPref || 'ask' : s.stopPref === 'close' ? 'close' : 'track' },
      accounts: accs.map(a => ({ sid: a.sid, name: s.hideNames ? a.name.split(/\s+/).map(w => w[0] || '').join('').slice(0, 2).toUpperCase() : a.name, login: a.login, avatar: a.avatar || null, lastUsed: a.lastUsed || 0, pinned: !!a.pinned })),
      // Every installed game SwapDeck knows (Steam and added ones), newest played first; the panel scrolls and searches.
      games: lib.filter(g => g.installed && !(s.layout === 'library' && (s.hiddenGames || []).includes(g.id))).sort((a, b) => b.lastPlayed - a.lastPlayed)
        .map(g => ({ id: g.id, name: g.name, cover: g.img || (g.steam ? g.cover : null), acct: g.acct, lastPlayed: g.lastPlayed, upd: (g.steam && upd[g.appid]) || null,
          scripts: (g.scripts || []).map(sc => ({ id: sc.id, name: sc.name })), lastScript: g.lastScript || null })),
    };
  });
  ipcMain.on('tray:size', (_, h) => { if (trayWin && !trayWin.isDestroyed() && trayWin.isVisible()) placeTrayPanel(Math.round(h)); });
  ipcMain.on('tray:open', () => { hideTrayPanel(); showWin(); });
  ipcMain.on('tray:hide', () => hideTrayPanel());
  ipcMain.on('tray:quit', () => { quitting = true; app.quit(); });
  ipcMain.handle('lib:pickScript', async () => {
    const r = await dialog.showOpenDialog(win, { title: 'Choose a script to run before the game', properties: ['openFile'], filters: [{ name: 'Scripts and programs', extensions: ['ps1', 'bat', 'cmd', 'exe'] }] });
    return r.canceled ? null : r.filePaths[0];
  });
  ipcMain.handle('lib:pickApp', async () => {
    const r = await dialog.showOpenDialog(win, { title: 'Choose an app to start with the game', properties: ['openFile'], filters: [{ name: 'Programs', extensions: ['exe'] }] });
    return r.canceled ? null : r.filePaths[0];
  });
  ipcMain.handle('backup:export', async () => {
    const d = new Date(), name = 'SwapDeck-backup-' + d.toISOString().slice(0, 10) + '.json';
    const r = await dialog.showSaveDialog(win, { title: 'Save a SwapDeck backup', defaultPath: path.join(app.getPath('documents'), name), filters: [{ name: 'SwapDeck backup', extensions: ['json'] }] });
    if (r.canceled || !r.filePath) return { ok: false };
    try { fs.writeFileSync(r.filePath, JSON.stringify(store.exportData(), null, 1)); return { ok: true, file: path.basename(r.filePath) }; }
    catch (e) { return { ok: false, error: e.message }; }
  });
  ipcMain.handle('backup:import', async () => {
    const r = await dialog.showOpenDialog(win, { title: 'Restore a SwapDeck backup', properties: ['openFile'], filters: [{ name: 'SwapDeck backup', extensions: ['json'] }] });
    if (r.canceled || !r.filePaths[0]) return { ok: false };
    try { store.importData(JSON.parse(fs.readFileSync(r.filePaths[0], 'utf8'))); applyZoom(false); updateTray(); applyHotkey(); return { ok: true, file: path.basename(r.filePaths[0]) }; }
    catch (e) { return { ok: false, error: e instanceof SyntaxError ? "That file isn't a SwapDeck backup." : e.message }; }
  });
  ipcMain.handle('display:modes', (_, id) => display.modes(String(id)).catch(() => []));
  ipcMain.handle('res:save', (_, p) => {
    const c = cleanProfile(p || {}); if (!c) return { ok: false, error: 'Use a width and height like 1280 × 960.' };
    const list = store.resProfiles().filter(x => x.id !== c.id);
    const i = store.resProfiles().findIndex(x => x.id === c.id);
    list.splice(i < 0 ? list.length : i, 0, c);
    store.setResProfiles(list);
    return { ok: true, profile: c, list };
  });
  ipcMain.handle('res:remove', (_, id) => {
    store.setResProfiles(store.resProfiles().filter(x => x.id !== id));
    for (const [gid, cfg] of Object.entries(store.allGameCfgs())) if (cfg.display && cfg.display.res === id) store.setGameCfg(gid, { display: { res: null } });
    return store.resProfiles();
  });
  ipcMain.handle('res:test', (_, id) => {
    const p = store.resProfiles().find(x => x.id === id);
    return p ? player.testRes(p) : { ok: false, error: 'Profile not found.' };
  });
  ipcMain.handle('display:test', (_, id) => player.test(String(id)));
  ipcMain.handle('display:restore', () => player.restoreNow());
  ipcMain.handle('display:normal', async () => {
    try { await applyNormal(); store.setDisplaySaved(null); return { ok: true, monitors: await display.list() }; }
    catch (e) { return { ok: false, error: e.message }; }
  });
  ipcMain.on('win', (_, a) => {
    if (!win) return;
    if (a === 'min') win.minimize();
    else if (a === 'max') win.isMaximized() ? win.unmaximize() : win.maximize();
    else if (a === 'close') win.close();
  });
  // Light / dark switch: a still picture of the window, shown over the app while the new colours are revealed.
  // Only the main window may ask, and only for itself.
  ipcMain.handle('win:snap', async e => {
    if (!win || e.sender !== win.webContents) return null;
    const img = await win.webContents.capturePage().catch(() => null);
    return img && !img.isEmpty() ? 'data:image/jpeg;base64,' + img.toJPEG(92).toString('base64') : null;
  });
}

function onLinked(sid) {
  send('account', oneAccount(sid));
}

// ---------- CS2 per-account autoexec ----------

// CS2 keeps most settings per account already; autoexec.cfg in the game folder is shared. An account can
// have its own autoexec text, written into place when SwapDeck switches to it or launches CS2 on it.
// The user's original autoexec.cfg is saved once as autoexec.swapdeck-original.cfg and put back for
// accounts without their own.
function cs2Folder() {
  const g = steam.installedGames(loc.dir).find(x => String(x.appid) === '730');
  return g ? g.folder : null;
}
function applyCs2Autoexec(sid) {
  try {
    const dir = cs2Folder(); if (!dir || !sid) return;
    const cfgDir = path.join(dir, 'game', 'csgo', 'cfg'), file = path.join(cfgDir, 'autoexec.cfg'), orig = path.join(cfgDir, 'autoexec.swapdeck-original.cfg');
    const text = store.cs2Cfg(sid).autoexec;
    if (text && text.trim()) {
      if (!fs.existsSync(orig)) fs.writeFileSync(orig, fs.existsSync(file) ? fs.readFileSync(file) : '');
      fs.writeFileSync(file, text.replace(/\r?\n/g, '\r\n'));
    } else if (fs.existsSync(orig)) {
      fs.copyFileSync(orig, file);
    }
  } catch (e) { send('notice', { type: 'warning', title: "Couldn't set the CS2 autoexec", msg: e.message }); }
}

// ---------- start with Windows ----------

// Windows starts SwapDeck with --startup; the portable build registers its own .exe, not the unpacked temp copy.
function loginOpts() {
  const exe = process.env.PORTABLE_EXECUTABLE_FILE || process.execPath;
  return { path: exe, args: [...(app.isPackaged ? [] : [app.getAppPath()]), '--startup'] };
}
const startsWithWindows = () => { try { return app.getLoginItemSettings(loginOpts()).openAtLogin; } catch { return false; } };
function setStartWithWindows(on) { app.setLoginItemSettings({ openAtLogin: !!on, ...loginOpts() }); }
// Started by Windows with the tray on: stay hidden in the tray instead of opening the window.
const startHidden = () => process.argv.includes('--startup') && !!store.settings().tray;

// ---------- tray ----------

let tray = null, trayWin = null, quitting = false, trayHiddenAt = 0;
const TRAY_W = 340;

// The tray panel: a small frameless window styled like the app, shown above the tray icon.
function trayPanel() {
  if (trayWin && !trayWin.isDestroyed()) return trayWin;
  trayWin = new BrowserWindow({
    width: TRAY_W, height: 460, show: false, frame: false, resizable: false, movable: false, minimizable: false, maximizable: false,
    fullscreenable: false, skipTaskbar: true, alwaysOnTop: true, transparent: true, backgroundColor: '#00000000', title: 'SwapDeck',
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false, sandbox: true },
  });
  trayWin.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  trayWin.webContents.on('will-navigate', e => e.preventDefault());
  trayWin.on('blur', () => hideTrayPanel());
  trayWin.on('closed', () => { trayWin = null; });
  trayWin.loadFile(path.join(__dirname, 'src', 'renderer', 'tray.html'));
  return trayWin;
}
function hideTrayPanel() {
  if (trayWin && !trayWin.isDestroyed() && trayWin.isVisible()) { trayWin.hide(); trayHiddenAt = Date.now(); }
}
function placeTrayPanel(h) {
  const w = trayPanel(), tb = tray ? tray.getBounds() : null;
  const pt = tb ? { x: tb.x + tb.width / 2, y: tb.y + tb.height / 2 } : screen.getCursorScreenPoint();
  const d = screen.getDisplayNearestPoint(pt), wa = d.workArea, H = Math.min(h || w.getBounds().height, wa.height - 16);
  let x = Math.round(pt.x - TRAY_W / 2), y;
  // Sit next to the taskbar, wherever it is.
  if (pt.y > wa.y + wa.height) y = wa.y + wa.height - H - 8;
  else if (pt.y < wa.y) y = wa.y + 8;
  else if (pt.x < wa.x || pt.x > wa.x + wa.width) { y = Math.round(pt.y - H / 2); x = pt.x < wa.x ? wa.x + 8 : wa.x + wa.width - TRAY_W - 8; }
  // The icon is inside the hidden-icons flyout (the ^), not on the taskbar: use the corner above the clock, like Windows' own popups.
  else { x = wa.x + wa.width - TRAY_W - 12; y = wa.y + wa.height - H - 12; }
  x = Math.max(wa.x + 8, Math.min(x, wa.x + wa.width - TRAY_W - 8));
  y = Math.max(wa.y + 8, Math.min(y, wa.y + wa.height - H - 8));
  w.setBounds({ x, y, width: TRAY_W, height: H });
}
function toggleTrayPanel() {
  const w = trayPanel();
  // A click on the tray icon blurs (and hides) the panel first; don't reopen it straight away.
  if (w.isVisible() || Date.now() - trayHiddenAt < 250) { hideTrayPanel(); return; }
  placeTrayPanel();
  updater.checkSoon();
  w.webContents.send('tray-show');
  w.show(); w.focus();
  // Taking focus again a moment later makes Windows close the hidden-icons flyout if the click came from there.
  setTimeout(() => { if (w.isVisible()) w.focus(); }, 120);
}

function showWin() {
  updater.checkSoon();
  if (!win) { createWindow(); return; }
  if (win.isMinimized()) win.restore();
  win.show(); win.focus();
}

// Tray icon, with a green dot in the corner while a game runs (drawn into the 16 px bitmap, BGRA).
let trayPlaying = null;
function trayImage(dot) {
  const img = nativeImage.createFromPath(path.join(__dirname, 'build', 'icon.png')).resize({ width: 16, height: 16 });
  if (!dot) return img;
  const px = Buffer.from(img.toBitmap()), cx = 12, cy = 12;
  for (let y = 7; y < 16; y++) for (let x = 7; x < 16; x++) {
    const d = Math.hypot(x + 0.5 - cx, y + 0.5 - cy), i = (y * 16 + x) * 4;
    if (d <= 3.6) { px[i] = 0x7e; px[i + 1] = 0xde; px[i + 2] = 0x4a; px[i + 3] = 255; } // #4ade7e
    else if (d <= 4.8) { px[i] = 0x14; px[i + 1] = 0x14; px[i + 2] = 0x14; px[i + 3] = 255; } // dark ring so it reads on any taskbar
  }
  return nativeImage.createFromBitmap(px, { width: 16, height: 16 });
}
function setTrayPlaying(gid) {
  if (gid === trayPlaying) return;
  trayPlaying = gid;
  if (!tray) return;
  tray.setImage(trayImage(!!gid));
  // The name lookup reads the library, so do it after the launch event has gone out.
  setImmediate(() => { if (!tray || trayPlaying !== gid) return; const g = gid && library.build(loc.dir).find(x => x.id === String(gid)); tray.setToolTip(g ? 'SwapDeck · playing ' + g.name : 'SwapDeck'); });
}

// The tray icon exists only while "Keep running in the tray" is on.
function updateTray() {
  const on = !!store.settings().tray;
  if (on && !tray) {
    tray = new Tray(trayImage(false));
    tray.setToolTip('SwapDeck');
    // Created while a game runs: set the dot and the "playing" tooltip now.
    const playing = trayPlaying; trayPlaying = null; if (playing) setTrayPlaying(playing);
    tray.on('click', toggleTrayPanel);
    tray.on('right-click', toggleTrayPanel);
  } else if (!on && tray) { tray.destroy(); tray = null; if (trayWin && !trayWin.isDestroyed()) trayWin.destroy(); }
}

// A backup from another PC can carry a malformed key (reset to the default) or one another program owns
// here (reported in Settings by hotkey.error()).
function applyHotkey() {
  if (!hotkey.isValidKey(store.settings().hotkey)) store.setSettings({ hotkey: hotkey.DEFAULT_KEY });
  hotkey.apply(store.settings());
}

// ---------- UI scale ----------

// The rules live in src/main/uiscale.js: "auto" follows the screen the window is on, not the window's size.
const { BASE_ZOOM, MIN_W, MIN_H } = uiscale;
const SCALES = store.SCALES;
let zoomFactor = 1; // user-facing scale (1 = 100%)

function applyZoom(announce) {
  if (!win || win.isDestroyed()) return;
  const [w, h] = win.getContentSize();
  const pref = store.settings().uiScale ?? 'auto';
  const d = screen.getDisplayMatching(win.getBounds()).size;
  const z = uiscale.zoomFor({ pref, w, h, screenSide: Math.min(d.width, d.height) });
  if (Math.abs(win.webContents.getZoomFactor() - z) > 0.004) win.webContents.setZoomFactor(z);
  zoomFactor = Math.round(z / BASE_ZOOM * 100) / 100;
  send('zoom', { pref, factor: zoomFactor, announce: !!announce });
}

function stepZoom(dir) {
  const cur = zoomFactor;
  const next = dir > 0 ? SCALES.find(s => s > cur + 0.01) : [...SCALES].reverse().find(s => s < cur - 0.01);
  if (next == null) return;
  store.setSettings({ uiScale: next });
  applyZoom(true);
}

// ---------- window ----------


// Last position/size, if it's still (mostly) on a connected screen. Otherwise null → centred default.
function savedBounds() {
  const s = store.windowState();
  if (!s || ![s.x, s.y, s.width, s.height].every(Number.isFinite)) return null;
  const wa = screen.getDisplayMatching(s).workArea;
  const visW = Math.min(s.x + s.width, wa.x + wa.width) - Math.max(s.x, wa.x);
  const visH = Math.min(s.y + s.height, wa.y + wa.height) - Math.max(s.y, wa.y);
  if (visW < 200 || visH < 100) return null;
  return {
    x: s.x, y: s.y,
    width: Math.min(Math.max(s.width, MIN_W), wa.width),
    height: Math.min(Math.max(s.height, MIN_H), wa.height),
    maximized: !!s.maximized,
  };
}

function trackBounds() {
  let t = null;
  const save = () => {
    if (!win || win.isDestroyed() || win.isMinimized() || win.isFullScreen()) return;
    // Normal bounds, so un-maximizing next session goes back to the size you had before maximizing.
    store.setWindowState({ ...win.getNormalBounds(), maximized: win.isMaximized() });
  };
  const later = () => { clearTimeout(t); t = setTimeout(save, 400); };
  for (const ev of ['resize', 'move', 'maximize', 'unmaximize']) win.on(ev, later);
  win.on('close', () => { clearTimeout(t); save(); });
}

function createWindow() {
  const b = savedBounds();
  win = new BrowserWindow({
    ...(b ? { x: b.x, y: b.y, width: b.width, height: b.height } : { ...uiscale.defaultSize(screen.getPrimaryDisplay().workArea), center: true }),
    minWidth: MIN_W, minHeight: MIN_H, useContentSize: true,
    frame: false, backgroundColor: '#0a0a0c', show: false, title: 'SwapDeck',
    icon: path.join(__dirname, 'build', 'icon.png'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true, nodeIntegration: false, sandbox: true,
    },
  });
  win.on('focus', () => updater.checkSoon());
  win.once('ready-to-show', () => { if (startHidden()) return; if (b && b.maximized) win.maximize(); win.show(); });
  trackBounds();
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', e => e.preventDefault());
  win.loadFile(path.join(__dirname, 'src', 'renderer', 'index.html'));
  // With the tray on, closing the window only hides it; Quit is in the tray menu.
  win.on('close', e => { if (tray && !quitting) { e.preventDefault(); win.hide(); } });
  win.on('closed', () => { win = null; });

  const wc = win.webContents;
  wc.setVisualZoomLevelLimits(1, 1);
  wc.on('did-finish-load', () => applyZoom(false));
  win.on('resize', () => applyZoom(false));
  // Dragged to another monitor, or Windows display settings changed: Auto follows the screen.
  win.on('moved', () => applyZoom(false));
  screen.on('display-metrics-changed', () => applyZoom(false));
  // Ctrl + mouse wheel
  wc.on('zoom-changed', (_, dir) => stepZoom(dir === 'in' ? 1 : -1));
  // Ctrl + / Ctrl - / Ctrl 0 (back to auto)
  wc.on('before-input-event', (e, input) => {
    if (input.type !== 'keyDown' || !input.control || input.alt) return;
    if (input.key === '=' || input.key === '+') { e.preventDefault(); stepZoom(1); }
    else if (input.key === '-' || input.key === '_') { e.preventDefault(); stepZoom(-1); }
    else if (input.key === '0') { e.preventDefault(); store.setSettings({ uiScale: 'auto' }); applyZoom(true); }
  });
}

// A desktop shortcut: play with its script, or let the window ask "Which script?" (the window is shown first).
function playFromShortcut(argv) {
  const id = playArg(argv), sc = scriptArg(argv);
  if (!id) return;
  const g = library.build(loc.dir).find(x => x.id === id);
  if (g && (g.scripts || []).length && (!sc || sc === 'ask')) { showWin(); send('play-ask', { id }); return; }
  player.play(id, null, sc || undefined);
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', (_, argv) => {
    showWin();
    playFromShortcut(argv);
  });
  // Windows shows notifications only for an app with its installed id (the same appId as the installer's shortcut).
  if (process.platform === 'win32') app.setAppUserModelId('app.swapdeck.switcher');
  app.whenReady().then(async () => {
    store.load();
    Menu.setApplicationMenu(null);
    ipc();
    await detect();
    protocol.handle('sdimg', req => {
      const u = new URL(req.url), parts = decodeURIComponent(u.pathname).split('/').filter(Boolean);
      let file = null;
      if (u.hostname === 'lc' && parts.length === 2 && /^\d+$/.test(parts[0]) && ['library_600x900.jpg', 'library_hero.jpg', 'logo.png'].includes(parts[1])) file = steam.artFile(loc.dir, parts[0], parts[1]);
      else if (u.hostname === 'cover' && parts.length === 1 && /^[\w.-]+$/.test(parts[0])) file = path.join(app.getPath('userData'), 'covers', parts[0]);
      else if (u.hostname === 'pack' && parts.length === 1 && /^[0-9a-f]{16}$/.test(parts[0])) file = modpacks.iconOf(parts[0]);
      else if (u.hostname === 'epic' && parts.length === 2 && /^[0-9a-f]{16}$/.test(parts[0])) file = epicart.fileOf(parts[0], parts[1]);
      else if (u.hostname === 'world' && parts.length === 2 && /^[0-9a-f]{16}$/.test(parts[0])) {
        const p = modpacks.scan().find(x => x.id.endsWith(':' + parts[0])), dir = p && mcworlds.worldFolder(p.folder, parts[1]);
        file = dir ? path.join(dir, 'icon.png') : null;
      }
      else if (u.hostname === 'shot' && parts.length >= 3) file = gameinfo.screenshotFile(loc.dir, parts[0], parts.slice(1).join('/'));
      if (!file || !fs.existsSync(file)) return new Response('', { status: 404 });
      return net.fetch(pathToFileURL(file).toString());
    });
    createWindow();
    updateTray();
    hotkey.init(toggleTrayPanel);
    applyHotkey();
    if (playArg(process.argv)) win.webContents.once('did-finish-load', () => setTimeout(() => playFromShortcut(process.argv), 1500));
    updater.init(s => send('update', s), { onNotifyClick: showWin, isVisible: () => !!win && win.isVisible() && !win.isMinimized() && win.isFocused() });
    setInterval(poll, 2500);
    setTimeout(refreshPublicAll, 2500);
    setInterval(refreshPublicAll, 5 * 60 * 1000);
  });
  app.on('window-all-closed', () => app.quit());
  app.on('will-quit', () => hotkey.stop());
  // Quitting mid-session: put the display and sound back and close companion apps first (the game keeps running).
  let stopping = false;
  app.on('before-quit', e => {
    quitting = true;
    if (player.current() && !stopping) {
      e.preventDefault(); stopping = true;
      Promise.race([player.stop(), new Promise(r => setTimeout(r, 15000))]).finally(() => app.quit());
      return;
    }
    link.cancel(); try { store.flush(); } catch {}
  });
}
