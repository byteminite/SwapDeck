// Knowing when an Epic game runs and when it closes. The launcher starts the game after signing in (and sometimes
// after an update), so SwapDeck looks for any program running from the game's own install folder. Many games
// start through a small helper .exe that hands over to the real game, so when the programs it saw are gone it
// looks once more before deciding the game has closed.

const { findProcs } = require('./closegame');

const LOOK_MS = 4000;          // how often to look while the game hasn't started yet
const CHECK_MS = 2000;         // how often to check the game is still there once it runs
const GIVE_UP_MS = 5 * 60000;  // no game after this long: stop looking and tell the user

const alive = pid => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };

// opts: { folder, isCurrent(), onSeen(pid), onGone(), onNotSeen() }. Returns a function that stops watching.
function watchEpic(opts) {
  const startedAt = Date.now();
  let pids = [], looking = false, misses = 0, warned = false, timer = null, stopped = false;
  const stop = () => { stopped = true; clearTimeout(timer); };
  const next = ms => { if (!stopped) timer = setTimeout(tick, ms); };

  async function look() {
    looking = true;
    const found = await findProcs(opts.folder).catch(() => []);
    looking = false;
    return found;
  }

  let seen = false;
  async function tick() {
    if (stopped || !opts.isCurrent()) return stop();
    if (seen) {
      pids = pids.filter(alive);
      if (pids.length) { misses = 0; return next(CHECK_MS); }
      // Everything SwapDeck saw has closed: look again in case it handed over to another program.
      const again = looking ? [] : await look();
      if (stopped || !opts.isCurrent()) return stop();
      if (again.length) { pids = again; misses = 0; return next(CHECK_MS); }
      if (++misses >= 2) { stop(); return opts.onGone(); }
      return next(CHECK_MS);
    }
    const found = looking ? [] : await look();
    if (stopped || !opts.isCurrent()) return stop();
    if (found.length) { pids = found; seen = true; misses = 0; opts.onSeen(found[0]); return next(CHECK_MS); }
    if (!warned && Date.now() - startedAt > GIVE_UP_MS) { warned = true; opts.onNotSeen(); }
    // Still updating or signing in after the warning: keep looking, just less often.
    return next(warned ? 15000 : LOOK_MS);
  }

  next(LOOK_MS);
  return stop;
}

module.exports = { watchEpic };
