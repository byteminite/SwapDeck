// A modpack's worlds and servers (F-008), read from its game folder: saves\<world>\level.dat, servers.dat, and the
// "Connecting to <host>, <port>" lines in Minecraft's logs for when each server was played. Read only, nothing sent.

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const nbt = require('./nbt');

const MODES = ['Survival', 'Creative', 'Adventure', 'Spectator'];
const MAX_WORLDS = 200;
const MAX_LOGS = 500;
const DEFAULT_PORT = 25565;
// Only Minecraft's own join line; mods print look-alikes such as "Connecting to 'bugs.mojang.com' to cache…".
const JOIN = /^\[(\d\d):(\d\d):(\d\d)\] \[[^\]]*\/INFO\][^:]*: Connecting to ([A-Za-z0-9.\-:[\]]+), (\d{1,5})\s*$/;
const LAN = /^(localhost|127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|\[?::1\]?$)/i;

const exists = p => { try { return fs.existsSync(p); } catch { return false; } };

// Prism keeps the game in a .minecraft (or minecraft) folder inside the instance; the others use the folder itself.
function gameDir(folder) {
  for (const sub of ['.minecraft', 'minecraft']) if (exists(path.join(folder, sub, 'saves')) || exists(path.join(folder, sub, 'options.txt'))) return path.join(folder, sub);
  return folder;
}

function readWorld(dir, name) {
  const base = path.join(dir, name), out = { folder: name, name, mode: null, hardcore: false, cheats: false, version: null, lastPlayed: 0, icon: exists(path.join(base, 'icon.png')) };
  try {
    const d = (nbt.parse(fs.readFileSync(path.join(base, 'level.dat'))) || {}).Data || {};
    if (typeof d.LevelName === 'string' && d.LevelName.trim()) out.name = d.LevelName.trim();
    if (Number.isInteger(d.GameType)) out.mode = MODES[d.GameType] || null;
    out.hardcore = d.hardcore === 1;
    out.cheats = d.allowCommands === 1;
    if (d.Version && typeof d.Version.Name === 'string') out.version = d.Version.Name;
    if (Number.isFinite(d.LastPlayed)) out.lastPlayed = d.LastPlayed;
  } catch { /* a world that can't be read still shows by its folder name */ }
  if (!out.lastPlayed) { try { out.lastPlayed = fs.statSync(path.join(base, 'level.dat')).mtimeMs; } catch {} }
  return out;
}

function worlds(folder) {
  const dir = path.join(gameDir(folder), 'saves');
  if (!exists(dir)) return [];
  const names = fs.readdirSync(dir, { withFileTypes: true }).filter(e => e.isDirectory() && exists(path.join(dir, e.name, 'level.dat'))).map(e => e.name).slice(0, MAX_WORLDS);
  return names.map(n => readWorld(dir, n)).sort((a, b) => b.lastPlayed - a.lastPlayed);
}

// "host" or "host:port" with the default port dropped, lower case, so the list and the logs match up.
function normAddr(a) {
  let s = String(a || '').trim().toLowerCase();
  const m = /^(.*):(\d{1,5})$/.exec(s);
  if (m && !m[1].includes(':') && Number(m[2]) === DEFAULT_PORT) s = m[1];
  return s;
}

function serverList(dir) {
  try {
    const root = nbt.parse(fs.readFileSync(path.join(dir, 'servers.dat'))) || {};
    return (root.servers || []).filter(s => s && typeof s.ip === 'string' && s.ip.trim()).map(s => ({
      name: typeof s.name === 'string' && s.name.trim() ? s.name.trim() : s.ip.trim(),
      addr: s.ip.trim(), icon: typeof s.icon === 'string' && /^[A-Za-z0-9+/=]+$/.test(s.icon) && s.icon.length < 200000 ? s.icon : null,
    }));
  } catch { return []; }
}

// Each log file is read once and remembered by name and size: later opens only read new or grown logs.
const logCache = new Map(); // file -> { size, joins: [{ addr, at }] }
function joinsIn(file, day) {
  let st; try { st = fs.statSync(file); } catch { return []; }
  const hit = logCache.get(file);
  if (hit && hit.size === st.size) return hit.joins;
  let text = '';
  try { const raw = fs.readFileSync(file); text = file.endsWith('.gz') ? zlib.gunzipSync(raw).toString('utf8') : raw.toString('utf8'); } catch { return []; }
  const joins = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line.includes('Connecting to ')) continue;
    const m = JOIN.exec(line);
    if (!m) continue;
    const at = new Date(day.getFullYear(), day.getMonth(), day.getDate(), +m[1], +m[2], +m[3]).getTime();
    joins.push({ addr: normAddr(m[4] + ':' + m[5]), at });
  }
  logCache.set(file, { size: st.size, joins });
  return joins;
}

function history(dir) {
  const logs = path.join(dir, 'logs');
  if (!exists(logs)) return [];
  const files = fs.readdirSync(logs).filter(f => /^\d{4}-\d\d-\d\d-\d+\.log(\.gz)?$/.test(f) || f === 'latest.log').sort().slice(-MAX_LOGS);
  const out = [];
  for (const f of files) {
    const full = path.join(logs, f), m = /^(\d{4})-(\d\d)-(\d\d)/.exec(f);
    let day = m ? new Date(+m[1], +m[2] - 1, +m[3]) : null;
    if (!day) { try { day = new Date(fs.statSync(full).mtimeMs); } catch { continue; } }
    out.push(...joinsIn(full, day));
  }
  return out;
}

const dayKey = t => { const d = new Date(t); return d.getFullYear() + '-' + d.getMonth() + '-' + d.getDate(); };

// The Multiplayer list merged with the join history: one row per address, played ones first (newest first).
function servers(folder) {
  const dir = gameDir(folder), rows = new Map();
  for (const s of serverList(dir)) {
    const k = normAddr(s.addr);
    if (!rows.has(k)) rows.set(k, { addr: k, name: s.name, icon: s.icon, saved: true, lastPlayed: 0, days: new Set(), first: 0 });
  }
  for (const j of history(dir)) {
    let r = rows.get(j.addr);
    if (!r) { r = { addr: j.addr, name: j.addr, icon: null, saved: false, lastPlayed: 0, days: new Set(), first: 0 }; rows.set(j.addr, r); }
    r.lastPlayed = Math.max(r.lastPlayed, j.at);
    r.first = r.first ? Math.min(r.first, j.at) : j.at;
    r.days.add(dayKey(j.at));
  }
  return [...rows.values()].map(r => ({ addr: r.addr, name: r.name, icon: r.icon, saved: r.saved, lan: LAN.test(r.addr), lastPlayed: r.lastPlayed, firstPlayed: r.first, days: r.days.size }))
    .sort((a, b) => b.lastPlayed - a.lastPlayed);
}

// A world's own folder, only when it really is a direct child of the pack's saves folder.
function worldFolder(folder, name) {
  if (typeof name !== 'string' || !name || name !== path.basename(name) || name === '.' || name === '..') return null;
  const dir = path.join(gameDir(folder), 'saves', name);
  return exists(path.join(dir, 'level.dat')) ? dir : null;
}

module.exports = { worlds, servers, worldFolder, gameDir, normAddr };
