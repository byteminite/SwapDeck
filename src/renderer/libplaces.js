// Minecraft modpacks (F-008): the pack's worlds and servers on its Overview tab, and "Where to?" (a cover button
// and right-click Play in) that starts a Modrinth pack straight into a world or onto a server.
import { html } from './vendor/htm-preact.js';
import { icon } from './libicons.js';

const RELOAD_MS = 15000;
const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

const canJump = g => !!(g && g.pack && g.pack.launcher === 'modrinth' && g.installed);
const day = t => { const d = new Date(t); return d.getDate() + ' ' + MON[d.getMonth()] + (d.getFullYear() !== new Date().getFullYear() ? ' ' + d.getFullYear() : ''); };
const clock = t => { const d = new Date(t); return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0'); };
function ago(t) {
  const days = Math.floor((new Date().setHours(0, 0, 0, 0) - new Date(t).setHours(0, 0, 0, 0)) / 864e5);
  if (days <= 0) return 'today';
  if (days === 1) return 'yesterday';
  if (days < 30) return days + ' days ago';
  const months = Math.round(days / 30.4);
  return months < 12 ? (months === 1 ? 'a month ago' : months + ' months ago') : 'over a year ago';
}
// The address as people know it: "This PC" for localhost, the LAN address under "Home network".
const serverTitle = s => s.lan ? (/^(localhost|127\.)/.test(s.addr) ? 'This PC' : 'Home network') : s.name;

export function loadPlaces(app, gid, force) {
  const g = app.gfind(gid);
  if (!g || !g.pack || !window.api.packPlaces) return;
  const cur = (app.state.places || {})[gid];
  if (!force && cur && Date.now() - cur.at < RELOAD_MS) return;
  window.api.packPlaces(gid).then(r => { if (r) app.setState(s => ({ places: { ...(s.places || {}), [gid]: { ...r, at: Date.now() } } })); }).catch(() => {});
}

function play(app, g, dest) { app.setState({ where: null }); app.play(g.id, undefined, undefined, dest); }

function worldRow(app, g, w, jump) {
  const tags = [w.hardcore ? ['Hardcore', 'h'] : w.mode ? [w.mode, w.mode === 'Creative' ? 'c' : w.mode === 'Survival' ? 's' : ''] : null, w.cheats ? ['Cheats on', ''] : null, w.version ? ['Minecraft ' + w.version, ''] : null].filter(Boolean);
  const open = () => window.api.openWorld(g.id, w.folder).then(r => { if (!r || !r.ok) app.toast('warning', "Couldn't open the folder", 'The world may have been moved or deleted.'); });
  return html`<div class="pl-row"><span class=${'pl-thumb' + (w.icon ? '' : ' none')} style=${w.icon ? 'background-image:url("' + w.icon + '")' : ''}>${w.icon ? null : icon('mountain', 18)}</span>
<span class="pl-m"><b title=${w.name}>${w.name}</b><span class="pl-tags">${tags.map(([t, c]) => html`<span class=${'pl-tg ' + c}>${t}</span>`)}</span></span>
<span class="pl-r"><b>Last played</b><span>${w.lastPlayed ? day(w.lastPlayed) + ' · ' + ago(w.lastPlayed) : 'Not yet'}</span></span>
<button class="su-btn pl-btn" onClick=${open}>${icon('folder', 13)}Open folder</button>
${jump ? html`<button class="pl-go" onClick=${() => play(app, g, { world: w.folder })}>${icon('play', 12)}Play</button>` : null}</div>`;
}

function serverRow(app, g, s, jump) {
  const copy = () => navigator.clipboard.writeText(s.addr).then(() => app.toast('success', 'Address copied', s.addr));
  return html`<div class="pl-row"><span class=${'pl-sic' + (s.icon ? '' : ' none')} style=${s.icon ? 'background-image:url("' + s.icon + '")' : ''}>${s.icon ? null : icon(s.lan ? 'wifi' : 'server', 17)}</span>
<span class="pl-m"><b title=${s.name}>${serverTitle(s)}${s.lan ? html`<span class="pl-tg">LAN</span>` : null}</b><span class="pl-addr" title=${s.addr}>${s.addr}</span></span>
<span class="pl-r">${s.lastPlayed ? html`<b>${day(s.lastPlayed)}, ${clock(s.lastPlayed)}</b><span>${ago(s.lastPlayed)} · played on ${s.days} ${s.days === 1 ? 'day' : 'days'}</span>` : html`<span class="pl-no">Not played yet</span>`}</span>
<button class="su-btn pl-btn ic" aria-label=${'Copy address ' + s.addr} title="Copy address" onClick=${copy}>${icon('copy', 13)}</button>
${jump ? html`<button class="pl-go" onClick=${() => play(app, g, { server: s.addr })}>${icon('play', 12)}Join</button>` : null}</div>`;
}

export function placesCards(app, g) {
  const P = (app.state.places || {})[g.id];
  if (!P) return html`<div class="pl"><div class="su-box"><div class="su-hint">Looking for this pack's worlds and servers…</div></div></div>`;
  const jump = P.canJump && canJump(g), played = P.servers.filter(s => s.lastPlayed), unplayed = P.servers.filter(s => !s.lastPlayed);
  const count = (n, one, many) => n ? n + ' ' + (n === 1 ? one : many) : '';
  const worlds = html`<div class="su-box"><div class="su-l"><span>Worlds</span><em class="pl-n">${count(P.worlds.length, 'world', 'worlds')}</em></div>
${P.worlds.length ? P.worlds.map(w => worldRow(app, g, w, jump)) : html`<div class="sx-empty">No worlds yet. Make one in Minecraft and it shows up here.</div>`}
${P.worlds.length ? html`<div class="su-hint">${jump ? 'Play starts ' + g.name + ' with its setup and opens the world straight away. ' : ''}Open folder is handy for backups.</div>` : null}</div>`;
  const servers = html`<div class="su-box"><div class="su-l"><span>Servers</span><em class="pl-n">${count(P.servers.length, 'server', 'servers')}</em></div>
${P.servers.length ? html`${played.map(s => serverRow(app, g, s, jump))}${unplayed.length ? html`<div class="su-k">IN YOUR LIST, NOT PLAYED</div>${unplayed.map(s => serverRow(app, g, s, jump))}` : null}` : html`<div class="sx-empty">No servers yet. Add one in Minecraft's Multiplayer screen, or join one, and it shows up here.</div>`}
${P.servers.length && !jump ? html`<div class="pl-note">${icon('info', 14)}<span>${g.pack.label} can only start the pack, not a world or server, so join from Minecraft's menu as usual.</span></div>` : null}
${P.servers.length ? html`<div class="pl-note">${icon('info', 14)}<span>Your Multiplayer list, plus when you played on each server. That comes from Minecraft's own logs on your PC: SwapDeck only reads the lines where it joins a server.</span></div>` : null}</div>`;
  return html`<div class="pl">${worlds}${servers}</div>`;
}

// ---- Where to? ----

export function openWhere(app, gid) {
  loadPlaces(app, gid, true);
  app.setState({ where: { gid, pick: null }, gm: null });
}
export const whereButton = g => canJump(g);

function whereRows(P) {
  const servers = P.servers.filter(s => s.lastPlayed || s.saved).map(s => ({ id: 's:' + s.addr, kind: 'server', title: serverTitle(s), sub: s.addr + (s.lastPlayed ? ' · played ' + ago(s.lastPlayed) : ''), icon: s.icon, lan: s.lan, at: s.lastPlayed, dest: { server: s.addr } }));
  const worlds = P.worlds.map(w => ({ id: 'w:' + w.folder, kind: 'world', title: w.name, sub: [w.hardcore ? 'Hardcore' : w.mode, w.lastPlayed ? 'played ' + ago(w.lastPlayed) : null].filter(Boolean).join(' · '), icon: w.icon, at: w.lastPlayed, dest: { world: w.folder } }));
  return { servers, worlds };
}

export function whereVals(app) {
  const W = app.state.where, g = W && app.gfind(W.gid), P = g && (app.state.places || {})[g.id];
  if (!g) return null;
  const close = () => app.setState({ where: null });
  if (!P) return { name: g.name, cap: app.cardBg(g), loading: true, close };
  const { servers, worlds } = whereRows(P), all = [...servers, ...worlds];
  const latest = all.reduce((b, r) => (!b || r.at > b.at ? r : b), null);
  const pick = all.some(r => r.id === W.pick) ? W.pick : latest ? latest.id : null, cur = all.find(r => r.id === pick);
  const setPick = id => app.setState(s => ({ where: s.where && { ...s.where, pick: id } }));
  const move = d => { const i = all.findIndex(r => r.id === pick); if (all.length) setPick(all[(i + d + all.length) % all.length].id); };
  const go = id => { const r = all.find(x => x.id === (id || pick)); if (r) play(app, g, r.dest); };
  return { name: g.name, cap: app.cardBg(g), servers, worlds, pick, lastId: latest && latest.at ? latest.id : null, goLabel: cur && cur.kind === 'server' ? 'Join' : 'Play', setPick, move, go, close, empty: !all.length, onPlain: () => { close(); app.play(g.id); } };
}

const focusPicked = el => { if (el) setTimeout(() => { const b = el.querySelector('.sa-o.on'); if (b && document.activeElement !== b) b.focus(); }, 0); };
function onKey(P, e) {
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); P.move(e.key === 'ArrowDown' ? 1 : -1); focusPicked(e.currentTarget); return; }
  if (e.key === 'Enter' && e.target.closest('.sc-list')) { e.preventDefault(); P.go(); }
}

export function whereOverlay(P) {
  const opt = r => html`<button class=${'sa-o pl-o' + (P.pick === r.id ? ' on' : '')} role="radio" aria-checked=${P.pick === r.id} tabindex=${P.pick === r.id ? 0 : -1} onClick=${() => P.setPick(r.id)} onFocus=${() => P.pick !== r.id && P.setPick(r.id)} onDblClick=${() => P.go(r.id)}>
<span class=${(r.kind === 'world' ? 'pl-thumb sm' : 'pl-sic') + (r.icon ? '' : ' none')} style=${r.icon ? 'background-image:url("' + r.icon + '")' : ''}>${r.icon ? null : icon(r.kind === 'world' ? 'mountain' : r.lan ? 'wifi' : 'server', 16)}</span>
<div class="sa-m"><b>${r.title}${P.lastId === r.id ? html`<em>LAST PLAYED</em>` : null}</b><span class="sc-sub">${r.sub}</span></div><span class="sa-rd"></span></button>`;
  const body = P.loading ? html`<div class="su-hint">Looking for worlds and servers…</div>`
    : P.empty ? html`<div class="sx-empty">This pack has no worlds or servers yet. Play it once and make a world or join a server, and they show up here.</div>`
      : html`<div class="sc-list" role="radiogroup" aria-label="Worlds and servers" ref=${focusPicked}>${P.servers.length ? html`<div class="su-k">SERVERS</div>${P.servers.map(opt)}` : null}${P.worlds.length ? html`<div class="su-k">WORLDS</div>${P.worlds.map(opt)}` : null}</div>`;
  return html`<div class="tm-ov" onClick=${e => { if (e.target === e.currentTarget) P.close(); }}><div class="sa" role="dialog" aria-modal="true" aria-label=${'Where to in ' + P.name} onKeyDown=${e => onKey(P, e)}>
<div class="sa-h"><span class="sa-cap pl-cap" style=${'background:' + P.cap}></span><div><h3>Where to?</h3><span>${P.name} · starts straight into it</span></div></div>
${body}
<div class="sa-f">${P.empty ? html`<span class="tm-sp"></span><button class="st-btn" onClick=${P.close}>Cancel</button><button class="st-btn p sc-go" onClick=${P.onPlain}>${icon('play', 13)}Just play</button>`
    : html`<span class="sc-keys">Arrows to pick, Enter to play</span><span class="tm-sp"></span><button class="st-btn" onClick=${P.close}>Cancel</button><button class="st-btn p sc-go" disabled=${P.loading} onClick=${() => P.go()}>${icon('play', 13)}${P.goLabel || 'Play'}</button>`}</div></div></div>`;
}
