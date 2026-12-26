// Epic accounts: the games an Epic account owns, read from the list the Epic Games Launcher keeps on this PC. You
// sign in inside the launcher, never in SwapDeck, and SwapDeck can't switch Epic accounts. In here: the rows in the
// account menu, the Add windows, the account's page, the Settings section and Classic's settings rows.
import { html } from './vendor/htm-preact.js';
import { icon } from './libicons.js';
import { row, btn, tg, badge } from './libsetui.js';
import { openEpic, epicLine, loadEpic } from './libepic.js';
import { libList } from './libgamesvals.js';

export const isEpicId = id => typeof id === 'string' && id.startsWith('ea:');
const info = app => app.state.epicAccts || { launcher: false, accounts: [], found: [] };
const isOn = app => app.state.settings.showEpic !== false;
const plural = (n, one) => n + ' ' + one + (n === 1 ? '' : 's');
const midnight = t => new Date(t).setHours(0, 0, 0, 0);

// "today, 18:07", "yesterday", "3 days ago", "8 Oct 2026"
function when(ms) {
  if (!ms) return 'unknown';
  const d = Math.round((midnight(Date.now()) - midnight(ms)) / 86400000), t = new Date(ms);
  return d < 1 ? 'today, ' + t.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : d === 1 ? 'yesterday' : d < 30 ? d + ' days ago' : t.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });
}
const cap = s => s[0].toUpperCase() + s.slice(1);

// What the launcher knows right now, asked at most every 10 seconds (main only reads files that changed).
export function loadEpicAccts(app, force) {
  if (!app.state.version || !window.api.epicAccounts || (!force && app._eaAt && Date.now() - app._eaAt < 10000)) return Promise.resolve();
  app._eaAt = Date.now();
  return window.api.epicAccounts().then(r => {
    const next = r || null, same = JSON.stringify(next) === JSON.stringify(app.state.epicAccts || null);
    const offer = () => { if (next) offerInClassic(app); };
    if (same) offer(); else app.setState({ epicAccts: next }, offer); // once the new list is in the state
    if (next && next.changed) { app.reloadLib(); loadEpic(app, true); }
  }).catch(() => { app._eaAt = 0; });
}

// ---- adding ----

const fresh = app => { const seen = new Set(app.state.settings.epicAcctSeen || []); return isOn(app) ? info(app).found.filter(a => !seen.has(a.id)).map(a => app.epicLook(a)) : []; };
const markSeen = app => {
  const seen = app.state.settings.epicAcctSeen || [], ids = info(app).found.map(a => a.id).filter(id => !seen.includes(id));
  if (ids.length) app.setCfg({ epicAcctSeen: [...seen, ...ids] });
};
const FOUND = 'Add it to see every game it owns in your Library.';

// The bell offers a newly found account until you've looked at it once.
export function epicAcctNote(app) {
  const list = fresh(app);
  if (!list.length) return null;
  return { id: 'ea-' + list.map(a => a.id).sort().join(','), kind: 'account', ic: 'rocket', tone: 'acc', title: list.length === 1 ? 'Found an Epic account: ' + list[0].name : 'Found ' + list.length + ' Epic accounts', body: list.length === 1 ? FOUND : 'Add them to see every game they own in your Library.', act: 'Review', go: () => openEpicAdd(app) };
}
// Classic has no bell: a toast, once.
function offerInClassic(app) {
  const S = app.state, list = fresh(app), key = list.map(a => a.id).join(',');
  if (S.settings.layout === 'library' || S.ob || S.locked || S.epAdd || !list.length || app._eaToast === key) return;
  app._eaToast = key;
  app.toast('info', list.length === 1 ? 'Found an Epic account: ' + list[0].name : 'Found ' + list.length + ' Epic accounts', FOUND, { label: 'Review', fn: () => openEpicAdd(app), stay: true });
}

// Library layout, Add account: Steam or Epic. Without Epic's rebuilt launcher there's nothing to choose.
export function openAddAcct(app) {
  if (isOn(app) && info(app).launcher) app.setState({ epAdd: 'pick' }); else app.addAcc();
}
// While the window is open SwapDeck looks every 3 seconds, so an account shows up right after signing in to Epic.
export function openEpicAdd(app) {
  app.setState({ epAdd: 'epic', eaDone: [], eaMore: false });
  Promise.resolve(isOn(app) ? null : app.setCfg({ showEpic: true })).then(() => loadEpicAccts(app, true)).then(() => markSeen(app));
  clearInterval(app._eaT);
  app._eaT = setInterval(() => app.state.epAdd === 'epic' ? loadEpicAccts(app, true) : clearInterval(app._eaT), 3000);
}
export const closeEpicAdd = app => { clearInterval(app._eaT); markSeen(app); app.setState({ epAdd: null, eaDone: [], eaMore: false }); };
// Add in the window: the window itself says it worked, then asks about another one.
async function addHere(app, a) {
  app.setState(s => ({ eaDone: [...(s.eaDone || []).filter(id => id !== a.id), a.id], eaMore: false }));
  if (!await addEpicAcct(app, a, true)) app.setState(s => ({ eaDone: (s.eaDone || []).filter(id => id !== a.id) }));
}

export async function addEpicAcct(app, a, quiet) {
  const ok = await window.api.epicAddAccount(a.id).catch(() => false);
  if (!ok) { app.toast('error', "Couldn't add " + a.name, "The Epic Games Launcher's game list couldn't be read. Open the launcher with this account and try again."); return false; }
  await loadEpicAccts(app, true);
  await app.reloadLib();
  loadEpic(app, true);
  if (!quiet) app.toast('success', a.name + ' added', a.games ? (a.games === 1 ? 'Its game is' : 'Its ' + a.games + ' games are') + ' in your Library.' : 'It has no games yet. New ones show up by themselves.');
  return true;
}

export async function removeEpicAcct(app, a) {
  const settings = await window.api.epicRemoveAccount(a.id).catch(() => false);
  if (!settings) return app.toast('error', "Couldn't remove " + a.name, 'Try again in a moment.');
  app.setState(s => ({ settings, eaRmAsk: null, drawerId: s.drawerId === a.id ? null : s.drawerId, lsAcct: s.lsAcct === a.id ? null : s.lsAcct }));
  await loadEpicAccts(app, true);
  app.reloadLib();
  loadEpic(app, true);
  app.toast('info', a.name + ' removed from SwapDeck', 'Your Epic account and installed games stay as they are.', { label: 'Undo', fn: () => addEpicAcct(app, a, true) });
}

const openLauncher = app => window.api.epicOpenLauncher().then(ok => { if (!ok) app.toast('error', "Couldn't open the Epic Games Launcher", 'Is it installed on this PC?'); });

export function epicAddOverlay(app) {
  const m = app.state.epAdd;
  if (!m) return null;
  const close = () => closeEpicAdd(app);
  const frame = (label, body) => html`<div class="tm-ov pk-rev" onClick=${e => { if (e.target === e.currentTarget) close(); }}><div class="tm" role="dialog" aria-modal="true" aria-label=${label}>${body}</div></div>`;
  if (m === 'pick') return frame('Add an account', html`<div class="tm-h"><h3>Add an account</h3><p>Which one do you want to add?</p></div><div class="tm-b">
<button class="ea-o" onClick=${() => { close(); app.addAcc(); }}><span>${icon('gamepad', 20)}</span><div><b>Steam</b><em>Sign in once in Steam, then switch to it with a click</em></div>${icon('chevron', 16)}</button>
<button class="ea-o" onClick=${() => openEpicAdd(app)}><span>${icon('rocket', 20)}</span><div><b>Epic Games</b><em>Sign in once in the Epic Games Launcher, then see its games here</em></div>${icon('chevron', 16)}</button></div>
<div class="tm-f"><span class="tm-sp"></span><button class="st-btn" onClick=${close}>Cancel</button></div>`);
  const I = info(app), found = I.found.map(a => app.epicLook(a)), step = (n, b, s) => html`<div class="ea-s"><i>${n}</i><div><b>${b}</b><em>${s}</em></div></div>`;
  const line = (a, sub, end) => html`<div class="pk-row ea-f"><span class="ea-av" style=${'background:' + a.grad}>${a.ini}</span><span class="pk-m"><b>${a.name}</b><span>${sub}</span></span>${end}</div>`;
  const offers = html`<div class="pk-list">${found.map(a => line(a, plural(a.games, 'game') + (a.current ? ' · signed in to the launcher' : ''), html`<button class="st-btn p sm" onClick=${() => addHere(app, a)}>Add</button>`))}</div>`;
  const done = (app.state.eaDone || []).map(id => app.findEpic(id)).filter(Boolean), last = done[done.length - 1];
  if (last && !app.state.eaMore) return frame('Epic account added', html`<div class="tm-h" role="status"><h3>${last.name} is added</h3><p>${last.games ? (last.games === 1 ? 'Its game is' : 'Its ' + last.games + ' games are') + ' in your Library now.' : 'It has no games yet. New ones show up by themselves.'} ${found.length ? '' : 'Do you want to add another Epic account?'}</p></div><div class="tm-b">
<div class="pk-list">${done.map(a => line(a, plural(a.games, 'game'), html`<span class="ea-ok">${icon('check2', 16)}Added</span>`))}</div>
${found.length ? html`<div class="ea-more">Also found on this PC</div>${offers}` : null}</div>
<div class="tm-f"><button class="st-btn" onClick=${() => app.setState({ eaMore: true })}>${icon('userplus', 15)}Add another</button><span class="tm-sp"></span><button class="st-btn p" onClick=${close}>Done</button></div>`);
  const here = app.epicAccts.find(a => a.current);
  const steps = html`${step(1, 'Open the Epic Games Launcher', 'If another account is signed in there, sign it out first. SwapDeck remembers the accounts you added.')}
${step(2, 'Sign in with the account you want to add', "On Epic's own page, as usual. Then open your library there once.")}
${step(3, 'Come back here', 'The account shows up in this window, ready to add.')}`;
  return frame('Add an Epic account', html`<div class="tm-h"><h3>Add an Epic account</h3><p>You sign in with Epic itself. SwapDeck only reads the list of games the launcher keeps on this PC.</p></div><div class="tm-b">
${found.length ? html`${offers}
<div class="ea-more">Want to add another one?</div>${steps}`
  : I.launcher ? html`${steps}<div class="ea-w"><span class="ln-spin"></span>${here ? here.name + ' is signed in to the launcher and already added. Waiting for another account' : 'Waiting for an account in the Epic Games Launcher'}</div>`
    : html`<div class="ea-w">${icon('alert', 16)}<span>This needs Epic's rebuilt launcher, which Epic still calls a preview. The older launcher doesn't keep a list of the games you own. Games it installed work in SwapDeck either way.</span></div>`}
<div class="ea-p">${icon('lock', 14)}<span>SwapDeck never sees your Epic password and saves no Epic sign-in.</span></div></div>
<div class="tm-f"><button class="st-btn" onClick=${close}>${found.length || done.length ? 'Done' : 'Cancel'}</button><span class="tm-sp"></span><button class=${'st-btn' + (found.length ? '' : ' p')} onClick=${() => openLauncher(app)}>${icon('external', 15)}Open the launcher</button></div>`);
}

// ---- account menu ----

export function epicMenuRows(app) {
  return app.epicAccts.map(a => html`<div class="am-row" role="button" tabindex="0" aria-label=${'Details for ' + a.name} onClick=${() => openEpicAcct(app, a.id)} onKeyDown=${e => { if (e.key === 'Enter') openEpicAcct(app, a.id); }}>
<span class="am-av" style=${'background:' + a.grad}>${a.ini}<s class="ea-b">${icon('rocket', 9)}</s></span><div class="am-m"><b>${a.name}</b><span>${plural(a.games, 'game')}</span></div>
${a.current ? html`<span class="am-cb ea-now">IN LAUNCHER</span>` : null}<span class="am-ib">${icon('info', 14)}</span></div>`);
}
export const openEpicAcct = (app, id) => app.setState({ lsMenu: false, setOpen: false, gd: null, apAll: false, eaRmAsk: null, drawerId: id });

// ---- the account's page (Library layout) ----

export function epicAcctPage(app) {
  const S = app.state, a = app.findEpic(S.drawerId);
  if (!a) return null;
  const list = libList(app).filter(g => g.epic && (g.owners || []).includes(a.id)).sort((x, y) => (+y.installed - +x.installed) || x.name.localeCompare(y.name));
  const inst = list.filter(g => g.installed), hours = inst.reduce((t, g) => t + (g.hours || 0), 0), rows = S.apAll ? list : list.slice(0, 12), gone = a.games - list.length;
  const stat = (l, v) => html`<div class="ap-stat"><label>${l}</label><b>${v}</b></div>`;
  const game = g => html`<button class="ap-g" onClick=${() => app.openGame(g.id)}><span class="ap-gcap" style=${'background:' + app.cardBg(g)}></span><span class="ap-gm"><b>${g.name}</b><span>${g.installed ? (g.hours ? g.hours + ' h through SwapDeck' : 'Installed') : 'Not installed'}</span></span></button>`;
  return html`<div class="ap"><div class="ap-head"><button class="ap-back" aria-label="Back" onClick=${() => app.setState({ drawerId: null })}>${icon('back', 18)}</button>
<span class="ap-av" style=${'background:' + a.grad}>${a.ini}</span>
<div class="ap-id"><h1>${a.name}</h1><div class="ap-st"><span class="ap-chip">${icon('rocket', 12)}Epic Games</span><span class=${'ap-chip' + (a.current ? ' cur' : '')}>${a.current ? 'Signed in to the launcher' : 'Not signed in to the launcher'}</span></div></div>
<div class="ap-acts"><button class="ap-btn" onClick=${() => openLauncher(app)}>${icon('external', 16)}Open Epic Games Launcher</button></div></div>
<div class="ap-stats">${stat('Games owned', a.games)}${stat('Installed', inst.length)}${stat('Hours through SwapDeck', Math.round(hours * 10) / 10)}${stat('Game list from', cap(when(a.listAt)))}</div>
<div class="ap-cols"><div><div class="ap-card"><h3>Games on this account<span class="ap-hr"><small>${plural(a.games, 'game')} · ${inst.length} installed</small></span></h3>
${rows.length ? rows.map(game) : html`<div class="ap-mut">No games to show.</div>`}
${list.length > 12 ? html`<button class="ap-more" onClick=${() => app.setState({ apAll: !S.apAll })}>${S.apAll ? 'Show fewer' : 'See all ' + list.length + ' games'}</button>` : null}
${gone > 0 ? html`<div class="ap-mut ea-gone">${plural(gone, 'more game')} ${gone === 1 ? "isn't" : "aren't"} shown because of your Library settings.</div>` : null}</div></div>
<div><div class="ap-card"><h3>Where this comes from</h3><div class="ap-mut">The Epic Games Launcher keeps this account's game list on your PC. SwapDeck reads it, and it updates while the launcher is signed in with this account.</div></div>
<div class="ap-card"><div class="ap-danger">${S.eaRmAsk === a.id ? html`<div class="ap-cm"><b>Remove ${a.name} from SwapDeck?</b><span>Its games that aren't installed leave your Library. Your setups are kept.</span></div><button class="ap-sm" onClick=${() => app.setState({ eaRmAsk: null })}>Cancel</button><button class="ap-sm d" onClick=${() => removeEpicAcct(app, a)}>Remove</button>`
  : html`<div class="ap-cm"><b>Remove from SwapDeck</b><span>Takes this account's game list out of SwapDeck. Epic and your installed games stay as they are.</span></div><button class="ap-sm" onClick=${() => app.setState({ eaRmAsk: a.id })}>Remove</button>`}</div></div></div></div></div>`;
}

// ---- settings ----

const acctLine = a => plural(a.games, 'game') + ' · list from ' + when(a.listAt);
const ADD_SUB = 'Sign in once in the Epic Games Launcher, and every game you own there shows up here.';

export function epicSec(app) {
  const cfg = app.state.settings, on = isOn(app);
  return { k: 'epic', title: 'Epic Games', sub: 'Games and accounts from the Epic Games Launcher on this PC.', rows: [
    row('Look for Epic games', 'Finds games the Epic Games Launcher installed on this PC. You pick which ones go in your Library.', tg(on, () => app.setCfg({ showEpic: !on }), 'Look for Epic games'), '', 'epic games launcher store look'),
    on ? row('Installed games', epicLine(app), btn('Choose games', () => openEpic(app), { ic: 'rocket' }), '', 'epic games choose add remove installed') : null,
    on && app.epicAccts.length ? row("Owned games that aren't installed", 'Shows them as Not installed, like your Steam games.', tg(cfg.showEpicOwned !== false, () => app.setCfg({ showEpicOwned: cfg.showEpicOwned === false }), "Owned Epic games that aren't installed"), '', 'epic games owned not installed') : null,
    ...(on ? app.epicAccts.map(a => row(a.name, acctLine(a), html`<div class="st-ctl">${a.current ? badge('IN LAUNCHER') : null}${btn('Details', () => openEpicAcct(app, a.id))}${btn('Remove', () => removeEpicAcct(app, a))}</div>`, '', 'epic account ' + a.name)) : []),
    on ? row('Add an Epic account', ADD_SUB, btn('Add account', () => openEpicAdd(app), { p: !app.epicAccts.length, ic: 'userplus' }), '', 'epic account add sign in') : null,
  ].filter(Boolean) };
}

// Classic's settings window (General): the same things in Classic's own look.
export function epicClassicRows(app) {
  if (!isOn(app)) return null;
  const S = app.state, hidden = S.lib.filter(g => g.epic && (S.settings.hiddenGames || []).includes(g.id));
  const line = (title, sub, label, fn) => html`<div style="display:flex;align-items:center;gap:14px;padding:12px 0;border-bottom:1px solid rgba(var(--fg-rgb),.06)"><div style="flex:1;min-width:0"><div style="font:500 13px 'Geist',sans-serif;color:var(--text)">${title}</div><div style="font:400 11.5px 'Geist',sans-serif;color:var(--text-subtle);margin-top:2px">${sub}</div></div><button style="padding:7px 13px;border-radius:9px;border:1px solid rgba(var(--fg-rgb),.14);background:transparent;color:var(--text-soft);font:500 12px 'Geist',sans-serif;cursor:pointer;flex:none" onClick=${fn} class="dcha">${label}</button></div>`;
  return html`${app.epicAccts.map(a => line(a.name, 'Epic account · ' + acctLine(a) + (a.current ? ' · signed in to the launcher' : ''), 'Remove', () => removeEpicAcct(app, a)))}
${line('Add an Epic account', ADD_SUB, 'Add account', () => openEpicAdd(app))}
${hidden.length ? line('Hidden Epic games', hidden.map(g => g.name).join(', '), 'Show again', () => app.setCfg({ hiddenGames: (S.settings.hiddenGames || []).filter(id => !hidden.some(g => g.id === id)) })) : null}`;
}

// ---- playing ----

// The launcher starts a game with whoever is signed in there. Says so when that account doesn't own it; when SwapDeck
// can't tell who is signed in, it just starts. Returns true when it stopped to ask.
export function wrongEpicAcct(app, g, go) {
  const own = (g.owners || []).map(id => app.findEpic(id)).filter(Boolean);
  const cur = [...info(app).accounts, ...info(app).found].find(a => a.current);
  if (!own.length || !cur || own.some(a => a.id === cur.id)) return false;
  const names = own.map(a => a.name).join(' or ');
  app.toast('warning', 'Sign in as ' + names + ' first', names + ' owns ' + g.name + ', but the Epic Games Launcher is signed in as ' + app.epicLook(cur).name + '. Change the account in the launcher, then press ' + (g.installed ? 'Play' : 'Install') + ' again.', { label: g.installed ? 'Start anyway' : 'Install anyway', fn: go, stay: true });
  return true;
}
