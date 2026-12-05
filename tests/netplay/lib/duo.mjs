// Un match netplay complet sur le vrai cœur FBNeo : hôte et invité dans deux onglets (processus séparés),
// réseau simulé par le relais, robots d'entrée des deux côtés, mesures prises à chaque rafraîchissement d'écran.
import { launchChromium } from './chromium.mjs';
import { startServer } from './server.mjs';

const ROLES = ['host', 'guest'];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Messages de console qui signalent un vrai problème (le reste est du bruit normal)
const ALARM = /Rollback interrompu|Première divergence|Resync|RESYNC|Erreur|pageerror/i;
const BENIGN = /Wake Lock/i;

// Sonde injectée dans chaque iframe : compte les frames émulées par rafraîchissement, mesure le coût des
// frames et des rollbacks, l'avance du son, et pilote un robot qui joue (directions + boutons, START à 9 s).
function probe() {
  const eng = window.__cswGgpoEngine;
  const m = getWasmModule();
  if (window.__benchR) return;
  const R = (window.__benchR = {
    t0: performance.now(), f0: eng.currentFrame, vs: 0, d: {}, ticks: 0, frames: 0, rbFrames: 0, rbCount: 0,
    sleeps: 0, fMs: [], under: 0, leadSum: 0, leadN: 0, leadMin: 9, longVs: 0, maxVsGap: 0, inRb: false, rbMs: [],
    zRun: 0, freezes: 0, maxFreeze: 0,
    s0: { ...eng.stats },
  });
  const origTick = eng.onMainLoopTick;
  eng.onMainLoopTick = function () { R.ticks += 1; return origTick.call(this); };
  const origFn = eng.originalMainLoopFunc;
  eng.originalMainLoopFunc = function () {
    const t = performance.now();
    origFn();
    const dt = performance.now() - t;
    if (R.inRb) { R.rbFrames += 1; return; }
    R.frames += 1;
    R.fMs.push(dt);
    if (eng.isWasmAsyncifyBusy()) R.sleeps += 1;
  };
  // Coût des snapshots hors rollback (une par frame non confirmée) : une part cachée du coût d'une frame
  R.snaps = 0;
  R.snapMs = 0;
  const origSnap = eng.captureSnapshot;
  eng.captureSnapshot = function (...a) {
    if (R.inRb) return origSnap.apply(this, a);
    const t = performance.now();
    try { return origSnap.apply(this, a); } finally { R.snaps += 1; R.snapMs += performance.now() - t; }
  };
  // Temps total passé dans la boucle du moteur par seconde (émulation + snapshots + rollbacks + réseau)
  R.tickMs = 0;
  const origTick2 = eng.onMainLoopTick;
  eng.onMainLoopTick = function () {
    const t = performance.now();
    try { return origTick2.call(this); } finally { R.tickMs += performance.now() - t; }
  };
  // Temps passé à étirer le son (moteur ≥ p6)
  R.asMs = 0;
  const origAs = eng.stretchNewAudio;
  if (typeof origAs === 'function') {
    eng.stretchNewAudio = function (...a) {
      const t = performance.now();
      try { return origAs.apply(this, a); } finally { R.asMs += performance.now() - t; }
    };
  }
  // Part de silence réelle : temps couvert par du son planifié (union des intervalles), source arrêtée comprise.
  // Tampons OpenAL (sauf les silences joués à la place pendant l'étirement) + file de son étiré du moteur (p6).
  R.iv = [];
  R.ac0 = 0;
  try {
    const AL = m.AL;
    const ac = AL.currentCtx.audioCtx;
    R.ac0 = ac.currentTime;
    const tag = Symbol('bench');
    const origSched = AL.scheduleSourceAudio;
    AL.scheduleSourceAudio = function (src, ...rest) {
      const ret = origSched.call(this, src, ...rest);
      try {
        const silent = eng.asSilence ? new Set(eng.asSilence.values()) : null;
        for (const node of src.audioQueue || []) {
          if (node[tag]) continue;
          node[tag] = 1;
          if (silent && silent.has(node.buffer)) continue;
          R.iv.push([node._startTime, node._startTime + node._duration]);
        }
      } catch {}
      return ret;
    };
    const origPlay = eng.playStretched;
    if (typeof origPlay === 'function') {
      eng.playStretched = function (ctx, ...rest) {
        const before = Math.max(this.asNext || 0, ctx.currentTime);
        const ret = origPlay.call(this, ctx, ...rest);
        if (this.asNext > before) R.iv.push([before, this.asNext]);
        return ret;
      };
    }
  } catch {}
  const origRb = eng.executeRollback;
  eng.executeRollback = function (...a) {
    R.inRb = true;
    R.rbCount += 1;
    const t = performance.now();
    try { return origRb.apply(this, a); } finally { R.inRb = false; R.rbMs.push(performance.now() - t); }
  };
  let lastF = eng.currentFrame;
  let lastT = 0;
  const loop = (t) => {
    if (lastT) {
      const gap = t - lastT;
      if (gap > R.maxVsGap) R.maxVsGap = gap;
      if (gap > 25) R.longVs += 1;
    }
    lastT = t;
    const f = eng.currentFrame;
    const dd = f - lastF;
    lastF = f;
    R.vs += 1;
    R.d[dd] = (R.d[dd] || 0) + 1;
    // Gel visible = au moins 3 rafraîchissements d'affilée sans image nouvelle (≥ 50 ms) ; une frame retenue isolée
    // (synchro du temps) n'en est pas un
    if (dd === 0) R.zRun += 1;
    else {
      if (R.zRun >= 3) R.freezes += 1;
      if (R.zRun > R.maxFreeze) R.maxFreeze = R.zRun;
      R.zRun = 0;
    }
    try {
      const actx = m.AL.currentCtx;
      const ac = actx.audioCtx.currentTime;
      for (const s of Object.values(actx.sources)) {
        if (!s || s.state !== 0x1012) continue;
        const q = s.audioQueue || [];
        let lead = -0.001;
        if (q.length) { const last = q[q.length - 1]; lead = last._startTime + last._duration - ac; }
        if (lead <= 0.003) R.under += 1;
        R.leadMin = Math.min(R.leadMin, lead);
        R.leadSum += lead;
        R.leadN += 1;
      }
    } catch {}
    if (!R.stop) requestAnimationFrame(loop);
  };
  requestAnimationFrame(loop);
  let next = 0;
  R.bot = setInterval(() => {
    const now = performance.now();
    const el = now - R.t0;
    if (el > 9000 && el < 9400) eng.localLiveMask |= 8; else eng.localLiveMask &= ~8;
    if (now < next) return;
    const dirs = [0, 0x10, 0x20, 0x40, 0x80, 0x50, 0x90, 0x60, 0xa0];
    const btn = Math.random() < 0.45 ? 1 << [0, 1, 8, 9][Math.floor(Math.random() * 4)] : 0;
    eng.localLiveMask = (eng.localLiveMask & 0x000c) | dirs[Math.floor(Math.random() * dirs.length)] | btn;
    next = now + 50 + Math.random() * 250;
  }, 8);
}

function collect() {
  const R = window.__benchR;
  const eng = window.__cswGgpoEngine;
  const m = getWasmModule();
  R.stop = true;
  clearInterval(R.bot);
  const el = (performance.now() - R.t0) / 1000;
  const q = (arr, p) => { if (!arr.length) return 0; const a = [...arr].sort((x, y) => x - y); return Math.round(a[Math.floor(p * (a.length - 1))] * 10) / 10; };
  const r1 = (x) => Math.round(x * 10) / 10;
  const s = eng.stats;
  const d = (k) => (s[k] || 0) - (R.s0[k] || 0);
  const tot = R.vs || 1;
  let twoPlus = 0;
  for (const k of Object.keys(R.d)) if (Number(k) >= 2) twoPlus += R.d[k];
  const ctl = window.parent.__ctl || {};
  return {
    engineVersion: s.engineVersion || '',
    // Compteurs libres d'une variante injectée par --patch (window.__benchPatchStats)
    patch: window.__benchPatchStats ?? null,
    sec: r1(el),
    framesAdvanced: eng.currentFrame - R.f0,
    fps: r1(R.frames / el),
    ticksPerS: Math.round(R.ticks / el),
    vsync: {
      n: R.vs, okPct: r1(((R.d[1] || 0) / tot) * 100), repeat: R.d[0] || 0, skip: twoPlus, longGaps: R.longVs, maxGapMs: Math.round(R.maxVsGap),
      freezesPerMin: r1((R.freezes / el) * 60), maxFreezeMs: Math.round(R.maxFreeze * 16.7),
    },
    frameMs: { p50: q(R.fMs, 0.5), p95: q(R.fMs, 0.95), p99: q(R.fMs, 0.99) },
    cost: { snapsPerS: r1(R.snaps / el), snapMsPerS: r1(R.snapMs / el), loopMsPerS: Math.round(R.tickMs / el), rbMsPerS: Math.round(R.rbMs.reduce((a, b) => a + b, 0) / el), stretchMsPerS: r1(R.asMs / el) },
    audio: {
      silencePct: (() => {
        try {
          const now = m.AL.currentCtx.audioCtx.currentTime;
          const el = now - R.ac0;
          const iv = R.iv.map(([s, e]) => [Math.max(s, R.ac0), Math.min(e, now)]).filter(([s, e]) => e > s).sort((a, b) => a[0] - b[0]);
          let covered = 0;
          let until = R.ac0;
          for (const [s, e] of iv) {
            const from = Math.max(s, until);
            if (e > from) covered += e - from;
            if (e > until) until = e;
          }
          return el > 0 ? r1(Math.max(0, 100 * (1 - covered / el))) : null;
        } catch { return null; }
      })(),
      stretchPct: s.audioStretchPct ?? null, stretchRatio: s.audioStretchRatio ?? null, stretchStarved: d('audioStretchStarved'),
      underruns: R.under,leadAvgMs: Math.round((R.leadSum / Math.max(1, R.leadN)) * 1000), leadMinMs: Math.round(R.leadMin * 1000), asyncSleepPct: r1((R.sleeps / Math.max(1, R.frames)) * 100) },
    rollback: { count: R.rbCount, frames: R.rbFrames, framesPerS: r1(R.rbFrames / el), avgDepth: r1(R.rbFrames / Math.max(1, R.rbCount)), msP50: q(R.rbMs, 0.5), msP95: q(R.rbMs, 0.95), aborted: d('rollbackAborted') },
    net: { stallMs: Math.round(d('stallMs')), stallPct: r1((d('stallMs') / (el * 1000)) * 100), timeSyncWaitFrames: d('timeSyncWaitFrames'), interruptions: d('netInterruptions'), inputDelay: eng.INPUT_DELAY, maxRollback: eng.MAX_ROLLBACK, pktLost: d('pktLost'), avgAdv: s.avgLocalAdv ?? null, paceHoldsPerS: r1(d('paceHoldFrames') / el), paceRatePct: s.paceRatePct ?? null },
    sync: {
      checksumMismatches: s.checksumMismatches || 0, checksumsVerified: s.checksumsVerified || 0, lastSyncOkFrame: s.lastSyncOkFrame,
      desyncRequests: s.desyncRequests || 0, frame: eng.currentFrame, resyncExports: ctl.resyncExports || 0, peerTimeout: Boolean(ctl.peerTimeout),
    },
  };
}

/**
 * @param {object} o
 * @param {string} o.rom           ROM (public/roms/<rom>.zip)
 * @param {object} o.net           réglages du relais (voir harness/relay-worker.js)
 * @param {number} [o.cpuHost]     ralentissement processeur de l'hôte (1 = aucun, 3 ≈ téléphone milieu de gamme)
 * @param {number} [o.cpuGuest]
 * @param {number} o.durS          durée mesurée (après la synchro Frame 0)
 * @param {number} [o.port]
 * @param {number} [o.hideAtS]     onglet invité masqué à cet instant (0 = jamais), pendant hideForS secondes
 * @param {number} [o.hideForS]
 * @param {string} [o.patchSrc]    JS évalué dans chaque iframe dès que le moteur existe (variante à tester)
 */
export async function runDuo({ rom, net, cpuHost = 1, cpuGuest = 1, durS, port = 5201, hideAtS = 0, hideForS = 5, patchSrc = '' }) {
  const server = await startServer(port);
  const browser = await launchChromium();
  const logs = { host: [], guest: [] };
  try {
    const ctx = await browser.newContext();
    const pages = {};
    const cdp = {};
    for (const role of ROLES) {
      const p = await ctx.newPage();
      p.on('console', (msg) => logs[role].push(`[${msg.type()}] ${msg.text()}`));
      p.on('pageerror', (e) => logs[role].push(`[pageerror] ${e.message}`));
      const rate = role === 'host' ? cpuHost : cpuGuest;
      cdp[role] = await ctx.newCDPSession(p);
      if (rate > 1) await cdp[role].send('Emulation.setCPUThrottlingRate', { rate });
      pages[role] = p;
    }
    const pingMs = Math.round(2 * (net.owd || 0) + (net.jitter || 0) * 2 + 10);
    for (const role of ROLES) await pages[role].goto(`http://127.0.0.1:${port}/__bench/duo.html?role=${role}&rom=${rom}&ping=${pingMs}`);
    await pages.host.evaluate((c) => window.__setRelayCfg(c), net);
    const frames = {};
    for (const role of ROLES) frames[role] = await (await pages[role].waitForSelector('#emu')).contentFrame();

    if (patchSrc) {
      for (const role of ROLES) {
        const t0 = Date.now();
        while (Date.now() - t0 < 60000 && !(await frames[role].evaluate(() => Boolean(window.__cswGgpoEngine)).catch(() => false))) await sleep(200);
        await frames[role].evaluate(patchSrc);
      }
    }

    // Démarrage : chargement du cœur + synchro Frame 0 (jusqu'à 150 s sur une machine lente)
    const tWait = Date.now();
    let started = false;
    while (Date.now() - tWait < 150000) {
      const st = await Promise.all(ROLES.map((r) => frames[r].evaluate(() => window.__cswGgpoEngine?.currentFrame || 0).catch(() => 0)));
      if (st[0] > 30 && st[1] > 30) { started = true; break; }
      await sleep(500);
    }
    if (!started) {
      return { started: false, alarms: ROLES.flatMap((r) => logs[r].filter((l) => /CSW|error/i.test(l)).slice(-10).map((l) => `${r} ${l}`)) };
    }
    const bootS = Math.round((Date.now() - tWait) / 1000);

    await Promise.all(ROLES.map((r) => frames[r].evaluate(probe)));
    let hidden = null;
    if (hideAtS > 0) {
      await sleep(hideAtS * 1000);
      const setHidden = (h) =>
        frames.guest.evaluate((h) => {
          Object.defineProperty(document, 'hidden', { get: () => h, configurable: true });
          document.dispatchEvent(new Event('visibilitychange'));
        }, h);
      await setHidden(true);
      await sleep(1500);
      const a = await frames.guest.evaluate(() => ({ vsync: window.__cswGgpoEngine.loopVsync, mode: getWasmModule().MainLoop.timingMode, f: window.__cswGgpoEngine.currentFrame, t: performance.now() }));
      await sleep(Math.max(0, hideForS * 1000 - 1500));
      const b = await frames.guest.evaluate(() => ({ f: window.__cswGgpoEngine.currentFrame, t: performance.now() }));
      await setHidden(false);
      await sleep(1000);
      const c = await frames.guest.evaluate(() => ({ vsync: window.__cswGgpoEngine.loopVsync, mode: getWasmModule().MainLoop.timingMode }));
      hidden = { loopWhileHidden: a.mode, fpsWhileHidden: Math.round(((b.f - a.f) / (b.t - a.t)) * 10000) / 10, loopAfter: c.mode, vsyncAfter: c.vsync };
      await sleep(Math.max(0, (durS - hideAtS - hideForS - 1) * 1000));
    } else if (process.env.NETPLAY_PROFILE && durS >= 25) {
      // Profil processeur de l'invité au milieu du match (outil de mise au point) : NETPLAY_PROFILE=chemin.cpuprofile
      await sleep(10000);
      await cdp.guest.send('Profiler.enable');
      await cdp.guest.send('Profiler.setSamplingInterval', { interval: 200 });
      await cdp.guest.send('Profiler.start');
      await sleep((durS - 20) * 1000);
      const { profile } = await cdp.guest.send('Profiler.stop');
      (await import('node:fs')).writeFileSync(process.env.NETPLAY_PROFILE, JSON.stringify(profile));
      await sleep(10000);
    } else {
      await sleep(durS * 1000);
    }

    const res = {};
    for (const r of ROLES) res[r] = await frames[r].evaluate(collect);
    const relay = await pages.host.evaluate(() => window.__relayCounters());
    const alarms = ROLES.flatMap((r) => logs[r].filter((l) => ALARM.test(l) && !BENIGN.test(l)).map((l) => `${r} ${l}`));
    return { started: true, bootS, ...res, relay: relay.counters, hidden, alarms: alarms.slice(0, 12), alarmCount: alarms.length };
  } finally {
    await browser.close().catch(() => {});
    server.close();
  }
}
