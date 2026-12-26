// Knowing when you're done with a game that starts through its own launcher (Content Manager for Assetto Corsa).
// The game closes every time you go back to pick another car or track, so the session lasts as long as the launcher
// or the game is open, and ends once both are closed.

const { findProcs, realPath } = require('./closegame');

const CHECK_MS = 2000;
const STUB_MS = 10000;         // a launcher gone this soon only handed over to another program...
const STUB_LOOK_MS = 15000;    // ...so look for it less often, and wait for the game itself
const CLOSED_MS = 3000;        // both closed for this long: done
const FIRST_START_MS = 15000;  // the launcher closed before the game was ever seen: it may still be starting it

const alive = pid => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };

// opts: { exe, pid, isCurrent(), gameOn() (true, false, or null when unknown), onGame(on, since), onDone() }.
// Returns a function that stops watching.
function watchLauncher(opts) {
  const exe = realPath(opts.exe), startedAt = Date.now();
  let pids = opts.pid ? [opts.pid] : [], openAt = startedAt, closedAt = 0, lookedAt = 0;
  let on = false, seen = false, offAt = 0, timer = null, stopped = false;
  const stop = () => { stopped = true; clearTimeout(timer); };
  const next = () => { if (!stopped) timer = setTimeout(tick, CHECK_MS); };
  const over = () => stopped || !opts.isCurrent();

  async function tick() {
    if (over()) return stop();
    const g = await opts.gameOn().catch(() => null);
    if (over()) return stop();
    if (g === true) { offAt = 0; if (!on) { on = seen = true; opts.onGame(true, Date.now()); } }
    else if (g === false && on) {
      // Two checks in a row, so one odd answer doesn't count as closing.
      if (!offAt) offAt = Date.now(); else { on = false; opts.onGame(false, offAt); offAt = 0; }
    }
    pids = pids.filter(alive);
    if (pids.length) { openAt = Date.now(); closedAt = 0; return next(); }
    if (on) { closedAt = 0; return next(); }

    // The copy SwapDeck knew has closed. Another one may be open: Content Manager hands over to a copy that was
    // already running, and restarts itself after an update.
    const stub = !seen && openAt - startedAt < STUB_MS;
    if (stub && closedAt && Date.now() - lookedAt < STUB_LOOK_MS) return next();
    lookedAt = Date.now();
    const found = await findProcs(exe).catch(() => null);
    if (over()) return stop();
    if (!found || g === null) return next(); // Windows or Steam couldn't be asked this time, which says nothing
    if (found.length) { pids = found; openAt = Date.now(); closedAt = 0; return next(); }
    if (!closedAt) closedAt = Date.now();
    if (!stub && Date.now() - closedAt >= (seen ? CLOSED_MS : FIRST_START_MS)) { stop(); return opts.onDone(); }
    next();
  }

  next();
  return stop;
}

module.exports = { watchLauncher };
