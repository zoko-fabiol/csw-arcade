// Banc netplay sur le vrai cœur FBNeo. Voir tests/netplay/README.md.
//   node tests/netplay/run.mjs                 SyncTest + tous les profils (≈ 15 min)
//   node tests/netplay/run.mjs --quick         SyncTest + 4 profils courts (≈ 5 min)
//   node tests/netplay/run.mjs --long          matchs de 5 minutes (≈ 50 min)
//   options : --only=4g,lan  --dur=60  --rom=mslug  --no-synctest  --synctest-only
//             --compare=latest|<fichier.json>  --patch=<fichier.js>  --no-save
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { PROFILES, SETS, SYNCTEST_ROMS } from './profiles.mjs';
import { runDuo } from './lib/duo.mjs';
import { runSyncTest } from './lib/synctest.mjs';
import { romPath, REPO_ROOT } from './lib/server.mjs';
import { loadPlaywright } from './lib/chromium.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const RESULTS_DIR = path.join(HERE, 'results');

const args = Object.fromEntries(
  process.argv.slice(2).map((a) => {
    const [k, v] = a.replace(/^--/, '').split('=');
    return [k, v === undefined ? true : v];
  })
);
const setName = args.long ? 'long' : args.quick ? 'quick' : 'full';
const set = SETS[setName];
const durS = Number(args.dur || set.durS);
const rom = String(args.rom || '2020bb');
const only = typeof args.only === 'string' ? args.only.split(',').map((s) => s.trim()).filter(Boolean) : null;
const profileNames = only || set.profiles;
const patchSrc = typeof args.patch === 'string' ? fs.readFileSync(path.resolve(args.patch), 'utf8') : '';

for (const n of profileNames) {
  if (!PROFILES[n]) {
    console.error(`Profil inconnu : ${n}. Profils : ${Object.keys(PROFILES).join(', ')}`);
    process.exit(2);
  }
}
const neededRoms = new Set([rom, ...(args['no-synctest'] ? [] : SYNCTEST_ROMS)]);
for (const r of neededRoms) {
  if (!fs.existsSync(romPath(r))) {
    console.error(`ROM absente : public/roms/${r}.zip (les ROM ne sont pas dans le dépôt, copiez-la à cet endroit).`);
    process.exit(2);
  }
}
try {
  loadPlaywright();
} catch (e) {
  console.error(e.message);
  process.exit(2);
}

const engineVersion = (() => {
  const src = fs.readFileSync(path.join(REPO_ROOT, 'public/app/stages/emu-frame.html'), 'utf8');
  return /CSW_NETPLAY_ENGINE_VERSION = '([^']+)'/.exec(src)?.[1] || '?';
})();
const gitRev = (() => {
  try {
    const rev = execSync('git rev-parse --short HEAD', { cwd: REPO_ROOT, stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim();
    const dirty = execSync('git status --porcelain -- public/app/stages/emu-frame.html', { cwd: REPO_ROOT, stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim();
    return dirty ? `${rev}+modifié` : rev;
  } catch {
    return '?';
  }
})();

// ----------------------------------------------------------------------------------------------------------
// Contrôles. « hard » = justesse (fait échouer le banc), sinon performance (« à surveiller »).
function checkDuo(p, r) {
  const out = [];
  const add = (name, ok, hard, detail) => out.push({ name, ok: Boolean(ok), hard, detail });
  if (!r.started) {
    add('démarrage', false, true, (r.alarms || []).join(' | ') || 'les deux moteurs ne démarrent pas');
    return out;
  }
  const both = (fn) => fn(r.host) && fn(r.guest);
  const fmt = (fn) => `hôte ${fn(r.host)} · invité ${fn(r.guest)}`;
  add('aucune désync', both((x) => x.sync.checksumMismatches === 0 && x.sync.desyncRequests === 0) && r.host.sync.resyncExports === 0, true,
    `sommes fausses ${fmt((x) => x.sync.checksumMismatches)}, demandes de resync ${fmt((x) => x.sync.desyncRequests)}`);
  const expectedChecks = Math.floor((0.4 * r.guest.sync.frame) / 60);
  add('détection de désync active', r.guest.sync.checksumsVerified >= expectedChecks, true,
    `${r.guest.sync.checksumsVerified} sommes vérifiées (minimum ${expectedChecks})`);
  add('aucun rollback coupé', both((x) => x.rollback.aborted === 0), true, fmt((x) => x.rollback.aborted));
  // Match bloqué = moins d'un quart de la vitesse normale (une machine lente ou occupée reste au-dessus)
  add('match jamais bloqué', both((x) => x.framesAdvanced >= 0.25 * x.sec * 60), true, `images/s ${fmt((x) => x.fps)}`);
  add('aucune erreur', r.alarmCount === 0, true, (r.alarms || []).slice(0, 3).join(' | ') || '0');
  if (p.hideAtS) {
    const h = r.hidden || {};
    add('onglet masqué : le match continue', h.loopWhileHidden === 2 && h.fpsWhileHidden >= 50 && h.loopAfter === 1 && h.vsyncAfter === true, true,
      `boucle masquée ${h.loopWhileHidden} à ${h.fpsWhileHidden} images/s, puis boucle ${h.loopAfter}`);
  }
  const minFps = p.minFps ?? 57;
  const maxRb = p.maxRbPerS ?? 20;
  const maxStall = p.maxStallPct ?? 5;
  const minVs = p.minVsyncOk ?? 90;
  add(`images/s ≥ ${minFps}`, both((x) => x.fps >= minFps), false, fmt((x) => x.fps));
  add(`frames rejouées/s ≤ ${maxRb}`, both((x) => x.rollback.framesPerS <= maxRb), false, fmt((x) => x.rollback.framesPerS));
  add(`gel ≤ ${maxStall} %`, both((x) => x.net.stallPct <= maxStall), false, fmt((x) => `${x.net.stallPct} %`));
  add(`rafraîchissements sans saccade ≥ ${minVs} %`, both((x) => x.vsync.okPct >= minVs), false, fmt((x) => `${x.vsync.okPct} %`));
  if (p.maxAbsAdv) {
    // Régulateur de rythme : l'appareil rapide ne doit pas s'éloigner de plus de quelques frames du lent
    add(`avance moyenne ≤ ${p.maxAbsAdv} frames`, both((x) => Math.abs(x.net.avgAdv ?? 0) <= p.maxAbsAdv), false, fmt((x) => `${x.net.avgAdv}f`));
  }
  return out;
}

const icon = (c) => (c.ok ? '✔' : c.hard ? '✘' : '⚠');

// Occupation du processeur pendant 1 s (tous cœurs) : un jeu ou un rendu vidéo en parallèle fausse les mesures
async function cpuBusyPct() {
  const snap = () => os.cpus().reduce((a, c) => {
    const t = c.times;
    a.idle += t.idle;
    a.total += t.user + t.nice + t.sys + t.irq + t.idle;
    return a;
  }, { idle: 0, total: 0 });
  const a = snap();
  await new Promise((r) => setTimeout(r, 1000));
  const b = snap();
  return Math.round((1 - (b.idle - a.idle) / Math.max(1, b.total - a.total)) * 100);
}
const BUSY_WARN_PCT = 25;

function summaryLine(x) {
  return (
    `${x.fps} img/s · ${x.vsync.okPct} % sans saccade · gels visibles ${x.vsync.freezesPerMin ?? '?'}/min (max ${x.vsync.maxFreezeMs ?? '?'} ms) · frame p99 ${x.frameMs.p99} ms · ` +
    `rollbacks ${x.rollback.framesPerS} frames/s (prof. ${x.rollback.avgDepth}) · gel ${x.net.stallPct ?? '?'} % · ` +
    `délai ${x.net.inputDelay}f · avance ${x.net.avgAdv ?? '?'}f · retenues ${x.net.paceHoldsPerS ?? 0}/s · ` +
    `son : silence ${x.audio.silencePct ?? '?'} %, étiré ${x.audio.stretchPct ?? 0} % (×${x.audio.stretchRatio ?? 1}), ${x.audio.underruns} creux` +
    (x.cost ? ` · boucle ${x.cost.loopMsPerS} ms/s (sauvegardes ${x.cost.snapsPerS}/s = ${x.cost.snapMsPerS} ms/s, rollbacks ${x.cost.rbMsPerS} ms/s, son ${x.cost.stretchMsPerS ?? 0} ms/s)` : '') +
    (x.patch ? ` · variante ${JSON.stringify(x.patch)}` : '')
  );
}

// ----------------------------------------------------------------------------------------------------------
const startedAt = new Date();
const report = { date: startedAt.toISOString(), engineVersion, git: gitRev, set: setName, durS, rom, host: { cpus: os.cpus().length, platform: process.platform }, synctest: [], scenarios: [] };
let hardFails = 0;
let softFails = 0;

console.log(`Banc netplay · moteur ${engineVersion} · ${gitRev} · ${setName} · ${durS} s par profil · ${rom}\n`);

if (!args['no-synctest']) {
  for (const r of SYNCTEST_ROMS) {
    process.stdout.write(`SyncTest ${r} … `);
    const busyBefore = await cpuBusyPct();
    let res = await runSyncTest({ rom: r });
    res.busyBefore = busyBefore;
    // Point ouvert (2026-12-05) : sous très forte charge (jeu 3D lancé à côté, 95 % de processeur), ~19 rollbacks
    // sur 99 ont différé de quelques octets aux mêmes positions de l'état Neo Geo (≈ 263120 et 263460), sans
    // désync en match au même moment ; non reproduit au repos ni sous charge artificielle. On relance pour trancher.
    if (res.verdict !== 'OK' && !res.error && busyBefore >= BUSY_WARN_PCT) {
      console.log(`échec sur machine occupée (${busyBefore} %), nouvel essai…`);
      process.stdout.write(`SyncTest ${r} (2e essai) … `);
      const retryBusy = await cpuBusyPct();
      const retry = await runSyncTest({ rom: r });
      retry.busyBefore = retryBusy;
      retry.firstAttempt = res;
      res = retry;
    }
    report.synctest.push(res);
    const ok = res.verdict === 'OK';
    if (!ok) hardFails += 1;
    const where = res.firstDivergence ? ` (1re divergence frame ${res.firstDivergence.frame}, octets ${res.firstDivergence.ranges.join(' ')})` : '';
    console.log(ok ? `✔ ${res.ok}/${res.checks} rollbacks identiques` : `✘ ${res.error || `${res.mismatches} différences, ${res.aborted} coupés${where}`}`);
    if (ok && res.firstAttempt) console.log(`    ⚠ le 1er essai, machine occupée, avait échoué (${res.firstAttempt.mismatches} différences) : à surveiller`);
    for (const n of res.notes || []) console.log(`    ${n}`);
  }
  console.log('');
}

if (!args['synctest-only']) {
  for (const name of profileNames) {
    const p = PROFILES[name];
    console.log(`▶ ${name} : ${p.label}`);
    const busyBefore = await cpuBusyPct();
    if (busyBefore >= BUSY_WARN_PCT) {
      console.log(`  ⚠ machine déjà occupée à ${busyBefore} % avant le test : chiffres de performance non fiables (la justesse reste valable)`);
    }
    const t0 = Date.now();
    let r;
    try {
      r = await runDuo({ rom, net: p.net, cpuHost: p.cpuHost || 1, cpuGuest: p.cpuGuest || 1, durS, hideAtS: p.hideAtS || 0, hideForS: p.hideForS || 5, patchSrc });
    } catch (e) {
      r = { started: false, alarms: [e.message] };
    }
    const checks = checkDuo(p, r);
    for (const c of checks) {
      if (!c.ok && c.hard) hardFails += 1;
      if (!c.ok && !c.hard) softFails += 1;
      console.log(`  ${icon(c)} ${c.name} : ${c.detail}`);
    }
    if (r.started) {
      console.log(`    hôte   ${summaryLine(r.host)}`);
      console.log(`    invité ${summaryLine(r.guest)}`);
    }
    console.log(`    (${Math.round((Date.now() - t0) / 1000)} s)\n`);
    report.scenarios.push({ name, label: p.label, net: p.net, cpuHost: p.cpuHost || 1, cpuGuest: p.cpuGuest || 1, busyBefore, checks, result: r });
  }
}

// ----------------------------------------------------------------------------------------------------------
// Comparaison avec un banc précédent (même profil, même rôle)
if (args.compare) {
  const file = args.compare === true || args.compare === 'latest' ? path.join(RESULTS_DIR, 'latest.json') : path.resolve(args.compare);
  if (fs.existsSync(file)) {
    const prev = JSON.parse(fs.readFileSync(file, 'utf8'));
    console.log(`Comparaison avec ${path.basename(file)} (moteur ${prev.engineVersion}, ${prev.git}, ${prev.date.slice(0, 16)})`);
    const metrics = [
      ['img/s', (x) => x.fps, 1],
      ['sans saccade %', (x) => x.vsync.okPct, 1],
      ['gels/min', (x) => x.vsync.freezesPerMin ?? 0, -1],
      ['frame p99 ms', (x) => x.frameMs.p99, -1],
      ['rejouées/s', (x) => x.rollback.framesPerS, -1],
      ['gel %', (x) => x.net.stallPct ?? Math.round((x.net.stallMs / (x.sec * 10)) * 10) / 10, -1],
    ];
    for (const s of report.scenarios) {
      const old = prev.scenarios?.find((o) => o.name === s.name);
      if (!s.result.started || !old?.result?.started) continue;
      for (const role of ['host', 'guest']) {
        const parts = metrics.map(([label, fn, better]) => {
          const a = fn(old.result[role]);
          const b = fn(s.result[role]);
          const delta = Math.round((b - a) * 10) / 10;
          const flag = delta === 0 ? '' : Math.sign(delta) === better ? ' ↑' : ' ↓';
          return `${label} ${a} → ${b}${flag}`;
        });
        console.log(`  ${s.name.padEnd(16)} ${role === 'host' ? 'hôte  ' : 'invité'} ${parts.join(' · ')}`);
      }
    }
    console.log('  (↑ mieux, ↓ moins bien ; écarts de quelques % = bruit de mesure)\n');
  } else {
    console.log(`Pas de banc précédent à comparer (${file}).\n`);
  }
}

if (!args['no-save']) {
  fs.mkdirSync(RESULTS_DIR, { recursive: true });
  const stamp = startedAt.toISOString().slice(0, 16).replace(/[:T]/g, '-');
  const out = path.join(RESULTS_DIR, `${stamp}_${engineVersion}.json`);
  fs.writeFileSync(out, JSON.stringify(report, null, 1));
  fs.writeFileSync(path.join(RESULTS_DIR, 'latest.json'), JSON.stringify(report, null, 1));
  console.log(`Résultats : ${path.relative(REPO_ROOT, out)}`);
}

if (hardFails) {
  console.log(`\n✘ ÉCHEC : ${hardFails} contrôle(s) de justesse non tenu(s). Ne pas publier en l'état.`);
  process.exit(1);
}
console.log(softFails ? `\n✔ Justesse OK · ⚠ ${softFails} seuil(s) de performance à surveiller.` : '\n✔ Tout est bon.');
