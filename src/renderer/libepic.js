// Epic Games Launcher games: SwapDeck finds the installed ones but only adds the ones you pick, like modpacks.
// New games are offered under the bell (Library layout) or in a toast (Classic); "Choose games" in
// Settings adds or removes them any time. Games an added Epic account owns come in by themselves (libepicacct.js).
// Store covers are fetched after games are added.
import { html } from './vendor/htm-preact.js';
import { icon } from './libicons.js';

const on = app => app.state.settings.showEpic !== false;

// What the launcher has right now, refreshed at most every 15 seconds (the scan itself is cached in main too).
export function loadEpic(app, force) {
  if (!app.state.version || !on(app) || !window.api.epicFound) return;
  if (!force && app._epicAt && Date.now() - app._epicAt < 15000) return;
  app._epicAt = Date.now();
  window.api.epicFound().then(list => {
    if (!Array.isArray(list)) return;
    app.setState({ epicFound: list });
    offerInClassic(app, list);
    fetchCovers(app);
  }).catch(() => { app._epicAt = 0; });
}

// Store covers for added games that don't have them yet; the Library reloads when new ones arrive.
function fetchCovers(app) {
  if (app._epicArtOn || !window.api.epicArt || !app.state.lib.some(g => g.epic)) return;
  app._epicArtOn = true;
  // Main answers after a round of covers; ask again until there's nothing left to fetch.
  const round = () => window.api.epicArt().then(n => n > 0 ? app.reloadLib().then(round) : null);
  round().catch(() => {}).then(() => { app._epicArtOn = false; });
}

// Found, not added, and never offered before.
export function newEpic(app) {
  const S = app.state, seen = new Set(S.settings.epicSeen || []), added = new Set(S.settings.epicAdded || []);
  return !on(app) ? [] : (S.epicFound || []).filter(g => !added.has(g.id) && !seen.has(g.id));
}

const count = n => n + ' Epic game' + (n === 1 ? '' : 's');

export function epicNote(app) {
  loadEpic(app);
  const fresh = newEpic(app);
  if (!fresh.length) return null;
  return { id: 'epic-' + fresh.map(g => g.id).sort().join(','), kind: 'system', ic: 'rocket', tone: 'acc', title: 'Found ' + count(fresh.length), body: 'In the Epic Games Launcher. Pick the ones you want in your Library.', act: 'Review', go: () => openEpic(app) };
}

// Classic has no bell: offer new games once in a toast.
function offerInClassic(app, list) {
  if (app.state.ob) return; // not during the first-start screens
  // Switched to the Library layout meanwhile: nothing to offer here, and an open message goes away.
  const fresh = app.state.settings.layout === 'library' ? [] : newEpic({ state: { ...app.state, epicFound: list } });
  const key = fresh.map(g => g.id).sort().join(',');
  if (!fresh.length && app._epicToastId) { app.dismiss(app._epicToastId); app._epicToastId = null; app._epicToast = null; }
  if (!fresh.length || app._epicToast === key) return;
  app._epicToast = key;
  if (app._epicToastId) app.dismiss(app._epicToastId);
  app._epicToastId = app.toast('info', 'Found ' + count(fresh.length), 'Pick the ones you want in your Library.', { label: 'Review', fn: () => openEpic(app), stay: true });
}

export const openEpic = app => {
  const found = app.state.epicFound || [], cfg = app.state.settings, added = cfg.epicAdded || [], seen = cfg.epicSeen || [];
  // Ticked: what's in the Library now, plus games never offered before (you opened this to add them).
  app.setState({ epicPick: Object.fromEntries(found.map(g => [g.id, added.includes(g.id) || !seen.includes(g.id)])) });
  loadEpic(app, true);
};

export const epicLine = app => {
  // Games an added Epic account owns aren't in this list: they're in the Library already.
  const found = app.state.epicFound || [], f = found.length, n = found.filter(g => (app.state.settings.epicAdded || []).includes(g.id)).length;
  if (!f && app.epicAccts.length) return 'Every installed game belongs to an account you added.';
  return n + ' of ' + f + ' found ' + (f === 1 ? 'game is' : 'games are') + ' in your Library.';
};

export function epicVals(app) {
  const S = app.state, pick = S.epicPick;
  if (!pick) return null;
  const found = S.epicFound || [], addedNow = S.settings.epicAdded || [], seen = S.settings.epicSeen || [];
  const isOn = id => pick[id] ?? false, nOn = found.filter(g => isOn(g.id)).length;
  const close = () => app.setState({ epicPick: null });
  return {
    rows: found.map(g => ({ ...g, added: addedNow.includes(g.id), on: isOn(g.id), isNew: !addedNow.includes(g.id) && !seen.includes(g.id), toggle: () => app.setState(s => ({ epicPick: { ...s.epicPick, [g.id]: !isOn(g.id) } })) })),
    none: !found.length, owned: app.epicAccts.length > 0, nOn, close,
    all: () => app.setState({ epicPick: Object.fromEntries(found.map(g => [g.id, nOn < found.length])) }),
    allLabel: nOn < found.length ? 'Select all' : 'Select none',
    save: async () => {
      const added = found.filter(g => isOn(g.id)).map(g => g.id), before = new Set(addedNow);
      const gone = addedNow.filter(id => !added.includes(id) && found.some(g => g.id === id)).length;
      const kept = addedNow.filter(id => !found.some(g => g.id === id));
      close();
      if (app._epicToastId) { app.dismiss(app._epicToastId); app._epicToastId = null; }
      await app.setCfg({ epicAdded: [...kept, ...added], epicSeen: [...new Set([...seen, ...found.map(g => g.id)])] });
      loadEpic(app, true);
      const n = added.filter(id => !before.has(id)).length;
      app.toast('success', n ? (n === 1 ? '1 Epic game added' : n + ' Epic games added') : gone ? 'Epic games updated' : 'Epic games saved',
        n ? 'They\'re in your Library. Play starts them through the Epic Games Launcher.' : gone ? 'Removed games stay installed in Epic.' : 'Nothing changed in your Library.');
    },
  };
}

export function epicOverlay(P) {
  if (!P) return null;
  return html`<div class="tm-ov pk-rev" onClick=${e => { if (e.target === e.currentTarget) P.close(); }}><div class="tm" role="dialog" aria-modal="true" aria-label="Epic games">
<div class="tm-h"><h3>Epic games</h3><p>Games the Epic Games Launcher installed on this PC. Ticked ones are in your Library.</p></div>
<div class="tm-b">${P.none ? html`<div class="tm-mut">${P.owned ? 'Every installed Epic game belongs to an account you added, so it\'s in your Library already.' : 'No Epic games found. Install one in the Epic Games Launcher and it shows up here.'}</div>`
  : html`<div class="pk-list">${P.rows.map(r => html`<label class=${'pk-row' + (r.on ? ' on' : '')}><input type="checkbox" checked=${r.on} onChange=${r.toggle} />
<span class="pk-av" style=${r.icon ? 'background-image:url("' + r.icon + '")' : ''}>${r.icon ? null : icon('rocket', 18)}</span>
<span class="pk-m"><b>${r.name}</b><span>${r.label}${r.added ? ' · in your Library' : ''}</span></span>${r.isNew ? html`<em>NEW</em>` : null}<span class="pk-chk">${r.on ? icon('check', 13) : null}</span></label>`)}</div>`}</div>
<div class="tm-f">${P.none ? null : html`<button class="st-btn" onClick=${P.all}>${P.allLabel}</button>`}<span class="tm-sp"></span><button class="st-btn" onClick=${P.close}>Cancel</button><button class="st-btn p" disabled=${P.none} onClick=${P.save}>${P.nOn ? 'Save · ' + P.nOn + ' in Library' : 'Save'}</button></div></div></div>`;
}
