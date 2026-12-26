// Knowing when an Epic game runs and when it closes. The launcher starts the game after signing in (and sometimes
// after an update), so SwapDeck looks for any program running from the game's own install folder. Many games
// start through a small helper .exe that hands over to the real game, and a first start often runs an installer
// (DirectX, Visual C++) from the same folder, so when the programs it saw are gone it looks again before deciding
// the game has closed.

const { findProcs } = require('./closegame');

const LOOK_MS = 4000;          // how often to look while the game hasn't started yet
const CHECK_MS = 2000;         // how often to check the game is still there once it runs
const SHORT_MS = 60000;        // gone again this soon: it may have been only a helper or an installer...
const HANDOVER_MS = 15000;     // ...so give the real game this long to appear
const GIVE_UP_MS = 5 * 60000;  // no game after this long: stop looking and tell the user

const alive = pid => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };

// opts: { folder, isCurrent(), onSeen(pid), onGone(), onNotSeen() }. Returns a function that stops watching.
function watchEpic(opts) {
  const startedAt = Date.now();
  let pids = [], looking = false, misses = 0, seenAt = 0, goneAt = 0, warned = false, timer = null, stopped = false;
  const stop = () => { stopped = true; clearTimeout(timer); };
  const next = ms => { if (!stopped) timer = setTimeout(tick, ms); };

  async function look() {
    looking = true;
    // null: Windows couldn't be asked this time, which says nothing about the game.
    const found = await findProcs(opts.folder).catch(() => null);
    looking = false;
    return found;
  }

  let seen = false;
  async function tick() {
    if (stopped || !opts.isCurrent()) return stop();
    if (seen) {
      pids = pids.filter(alive);
      if (pids.length) { misses = goneAt = 0; return next(CHECK_MS); }
      if (!goneAt) goneAt = Date.now();
      // Everything SwapDeck saw has closed: look again in case it handed over to another program.
      const again = looking ? null : await look();
      if (stopped || !opts.isCurrent()) return stop();
      if (!again) return next(CHECK_MS);
      if (again.length) { pids = again; misses = goneAt = 0; return next(CHECK_MS); }
      const waitMs = goneAt - seenAt < SHORT_MS ? HANDOVER_MS : 0;
      if (++misses >= 2 && Date.now() - goneAt >= waitMs) { stop(); return opts.onGone(); }
      return next(CHECK_MS);
    }
    const found = (looking ? null : await look()) || [];
    if (stopped || !opts.isCurrent()) return stop();
    if (found.length) { pids = found; seen = true; seenAt = Date.now(); misses = 0; opts.onSeen(found[0]); return next(CHECK_MS); }
    if (!warned && Date.now() - startedAt > GIVE_UP_MS) { warned = true; opts.onNotSeen(); }
    // Still updating or signing in after the warning: keep looking, just less often.
    return next(warned ? 15000 : LOOK_MS);
  }

  next(LOOK_MS);
  return stop;
}

module.exports = { watchEpic };
