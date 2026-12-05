// Rapports de fin de match netplay (anonymes) lus dans Cloudflare Analytics Engine, regroupés pour comparer
// avant / après une modification du moteur.
//
//   npm run netplay:report                       par version du moteur, depuis 30 jours
//   npm run netplay:report -- --by=pair          par paire de pays (aussi : net, role, device, path, relay, colo, day, version)
//   npm run netplay:report -- --since=2026-12-05 --pair=CM-CM --net=4g
//   npm run netplay:report -- --last=10          les 10 derniers rapports, un par ligne
//   npm run netplay:report -- --json             données brutes
//
// Accès : variable CLOUDFLARE_API_TOKEN (droit « Account Analytics : Read »), sinon la connexion de wrangler
// (« npx wrangler login » dans cloudflare-worker/). Compte : CLOUDFLARE_ACCOUNT_ID, sinon le premier du jeton.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DATASET = 'csw_netplay_reports';
const API = 'https://api.cloudflare.com/client/v4';

const args = Object.fromEntries(
  process.argv.slice(2).map((a) => {
    const [k, ...v] = a.replace(/^--/, '').split('=');
    return [k, v.length ? v.join('=') : true];
  })
);

// Rapports envoyés avant l'étiquette de version (2026-12-05) : version déduite de la date de mise en ligne
const ERAS = [
  ['2026-12-05T08:13:00Z', 'p3 (déduit)'],
  ['2026-12-05T00:11:00Z', 'p2-fin (déduit)'],
  ['2026-12-04T21:24:00Z', 'p2 (déduit)'],
  ['2026-12-04T20:45:00Z', 'p1 (déduit)'],
  ['1970-01-01T00:00:00Z', 'avant p1'],
];

// ------------------------------------------------------------------------------------------------ accès
function wranglerConfigFiles() {
  const h = os.homedir();
  return [
    process.env.APPDATA && path.join(process.env.APPDATA, 'xdg.config', '.wrangler', 'config', 'default.toml'),
    process.env.XDG_CONFIG_HOME && path.join(process.env.XDG_CONFIG_HOME, '.wrangler', 'config', 'default.toml'),
    path.join(h, '.config', '.wrangler', 'config', 'default.toml'),
    path.join(h, 'Library', 'Preferences', '.wrangler', 'config', 'default.toml'),
    path.join(h, '.wrangler', 'config', 'default.toml'),
  ].filter(Boolean);
}

function readWranglerToken() {
  for (const f of wranglerConfigFiles()) {
    let toml;
    try {
      toml = fs.readFileSync(f, 'utf8');
    } catch {
      continue;
    }
    const token = /^oauth_token\s*=\s*"([^"]+)"/m.exec(toml)?.[1];
    const exp = /^expiration_time\s*=\s*"([^"]+)"/m.exec(toml)?.[1];
    if (token) return { token, expired: exp ? Date.parse(exp) < Date.now() + 60_000 : false };
  }
  return null;
}

function getToken() {
  if (process.env.CLOUDFLARE_API_TOKEN) return process.env.CLOUDFLARE_API_TOKEN;
  let t = readWranglerToken();
  if (t?.expired) {
    // « wrangler whoami » renouvelle le jeton OAuth expiré
    try {
      execSync('npx wrangler whoami', { cwd: path.join(REPO_ROOT, 'cloudflare-worker'), stdio: 'ignore', timeout: 120_000 });
    } catch {
      /* on tente quand même */
    }
    t = readWranglerToken();
  }
  if (!t) {
    console.error('Pas d’accès Cloudflare : lancez « npx wrangler login » dans cloudflare-worker/, ou définissez CLOUDFLARE_API_TOKEN.');
    process.exit(2);
  }
  return t.token;
}

async function cf(token, url, init = {}) {
  const r = await fetch(url, { ...init, headers: { Authorization: `Bearer ${token}`, ...(init.headers || {}) } });
  const text = await r.text();
  if (!r.ok) {
    console.error(`Cloudflare ${r.status} : ${text.slice(0, 300)}`);
    if (r.status === 401 || r.status === 403) console.error('Reconnectez wrangler (npx wrangler login) ou vérifiez le droit « Account Analytics : Read » du jeton.');
    process.exit(2);
  }
  return text;
}

// ------------------------------------------------------------------------------------------------ lecture
function sqlDate(s) {
  const d = new Date(s);
  if (Number.isNaN(d.getTime())) {
    console.error(`Date illisible : ${s}`);
    process.exit(2);
  }
  return d.toISOString().slice(0, 19).replace('T', ' ');
}

const since = args.since ? sqlDate(args.since) : sqlDate(Date.now() - 30 * 86400_000);
const token = getToken();
const accountId =
  process.env.CLOUDFLARE_ACCOUNT_ID || JSON.parse(await cf(token, `${API}/accounts?per_page=5`)).result?.[0]?.id;
if (!accountId) {
  console.error('Aucun compte Cloudflare accessible avec ce jeton.');
  process.exit(2);
}

const sql = `SELECT timestamp, index1 AS pair, blob3 AS net, blob4 AS routing, blob5 AS p2p, blob6 AS path, blob7 AS role,
  blob8 AS colo, blob9 AS version, blob10 AS device, blob11 AS extras,
  double1 AS durS, double2 AS frames, double3 AS rttAvg, double4 AS rttP95, double5 AS rttMax, double6 AS jitter,
  double7 AS delay, double8 AS rollbacks, double9 AS mispred, double10 AS lossPct, double11 AS extRecovered,
  double13 AS stallMs, double14 AS desyncReq, double15 AS frameMs, double19 AS aborted, double20 AS csBad
  FROM ${DATASET} WHERE timestamp >= toDateTime('${since}') ORDER BY timestamp FORMAT JSONEachRow`;
const text = await cf(token, `${API}/accounts/${accountId}/analytics_engine/sql`, { method: 'POST', body: sql });

const rows = text
  .split('\n')
  .filter((l) => l.trim())
  .map((l) => JSON.parse(l))
  .map((r) => {
    const n = (k) => Number(r[k] || 0);
    const extras = Object.fromEntries(String(r.extras || '').split(';').filter(Boolean).map((kv) => kv.split('=')).map(([k, v]) => [k, Number(v)]));
    const iso = `${r.timestamp.replace(' ', 'T')}Z`;
    const version = r.version || ERAS.find(([t]) => iso >= t)[1];
    // Phase 5 : distance aux relais (rt_<id>) et relais qui a porté le match (ru_<id>) ; avant, seul p2pState le dit
    const relayRtts = Object.fromEntries(Object.entries(extras).filter(([k]) => k.startsWith('rt_')).map(([k, v]) => [k.slice(3), v]));
    const relayUsed = Object.keys(extras).find((k) => k.startsWith('ru_'))?.slice(3) || '';
    const tagged = Object.keys(relayRtts).length > 0;
    const p2p = String(r.p2p || '');
    const link = relayUsed
      ? `relais ${relayUsed}`
      : tagged
        ? 'direct'
        : p2p === 'p2p-direct'
          ? 'direct'
          : p2p.startsWith('turn')
            ? 'relais ?'
            : r.path === 'dc'
              ? '?'
              : r.path || '?';
    return {
      ...r,
      iso,
      day: r.timestamp.slice(0, 10),
      version,
      device: r.device === 'm' ? 'téléphone' : r.device === 'd' ? 'ordinateur' : '?',
      durS: n('durS'), frames: n('frames'), rttAvg: n('rttAvg'), rttP95: n('rttP95'), rttMax: n('rttMax'), jitter: n('jitter'),
      delay: n('delay'), rollbacks: n('rollbacks'), mispred: n('mispred'), lossPct: n('lossPct'), extRecovered: n('extRecovered'),
      stallMs: n('stallMs'), desyncReq: n('desyncReq'), frameMs: n('frameMs'), aborted: n('aborted'), csBad: n('csBad'),
      csok: extras.csok, tsw: extras.tsw, ni: extras.ni, adv: extras.adv, ph: extras.ph, as: extras.as,
      relayRtts, relayUsed, link,
    };
  })
  .filter((r) => !args.pair || r.pair === String(args.pair).toUpperCase())
  .filter((r) => !args.net || r.net === args.net)
  .filter((r) => !args.role || r.role === args.role)
  .filter((r) => !args.version || r.version.startsWith(args.version));

if (args.json) {
  console.log(JSON.stringify(rows, null, 1));
  process.exit(0);
}
if (!rows.length) {
  console.log(`Aucun rapport depuis ${since} UTC avec ces filtres.`);
  process.exit(0);
}

// ------------------------------------------------------------------------------------------------ affichage
const pad = (s, n) => String(s).padEnd(n);
const lpad = (s, n) => String(s).padStart(n);
const r1 = (x) => Math.round(x * 10) / 10;

function table(header, lines) {
  const widths = header.map((h, i) => Math.max(String(h).length, ...lines.map((l) => String(l[i]).length)));
  const fmt = (l) => l.map((c, i) => (i === 0 ? pad(c, widths[i]) : lpad(c, widths[i]))).join('  ');
  console.log(fmt(header));
  console.log(widths.map((w) => '─'.repeat(w)).join('  '));
  for (const l of lines) console.log(fmt(l));
}

if (args.last) {
  const n = Number(args.last) || 10;
  table(
    ['date (UTC)', 'version', 'paire', 'rôle', 'réseau', 'app.', 'chemin', 'liaison', 'distance relais', 'cf', 'durée', 'ping', 'p95', 'gigue', 'pertes', 'gel', 'délai', 'rb/min', 'avance', 'attente', 'rythme', 'son étiré', 'désync', 'coupés', 'vérif.', 'frame'],
    rows.slice(-n).map((r) => [
      r.timestamp.slice(5, 16), r.version, r.pair, r.role, r.net || '?', r.device, r.path, r.link,
      Object.entries(r.relayRtts).filter(([id]) => id !== 'cf').map(([id, ms]) => `${id} ${ms}`).join(' · ') || '–',
      r.relayRtts.cf !== undefined ? `${r.relayRtts.cf} ${r.colo || ''}`.trim() : r.colo || '–',
      `${Math.round(r.durS / 6) / 10} min`,
      r.rttAvg, r.rttP95, r.jitter, `${r.lossPct} %`, `${r1((r.stallMs / Math.max(1, r.durS * 1000)) * 100)} %`, r.delay,
      r1(r.rollbacks / Math.max(1 / 60, r.durS / 60)), r.adv ?? '–', r.tsw ?? '–',
      r.ph === undefined ? '–' : `${r1((r.ph / Math.max(1, r.frames)) * 100)} %`,
      r.as === undefined ? '–' : `${r.as} %`, r.desyncReq + r.csBad, r.aborted, r.csok ?? '–', `${r.frameMs} ms`,
    ])
  );
  process.exit(0);
}

const by = String(args.by || 'version');
const keyOf = {
  version: (r) => r.version,
  pair: (r) => r.pair,
  net: (r) => r.net || '?',
  role: (r) => r.role,
  device: (r) => r.device,
  path: (r) => r.path,
  day: (r) => r.day,
  // Lien direct ou relais (lequel) : dit combien de matchs ont besoin d'un relais, et ce que chacun coûte en ping
  relay: (r) => r.link,
  // Centre Cloudflare où arrive le joueur (DLA Douala, JNB Johannesburg, AMS…) : indique le routage de son opérateur
  colo: (r) => r.colo || '?',
}[by];
if (!keyOf) {
  console.error(`--by inconnu : ${by} (version, pair, net, role, device, path, relay, colo, day)`);
  process.exit(2);
}

const groups = new Map();
for (const r of rows) {
  const k = keyOf(r);
  if (!groups.has(k)) groups.set(k, []);
  groups.get(k).push(r);
}

// Moyennes pondérées par la durée de jeu : un match de 10 min compte plus qu'un match de 30 s
function aggregate(list) {
  const durS = list.reduce((a, r) => a + r.durS, 0) || 1;
  const min = durS / 60;
  const w = (k) => list.reduce((a, r) => a + r[k] * r.durS, 0) / durS;
  const sum = (k) => list.reduce((a, r) => a + (r[k] || 0), 0);
  const tagged = list.filter((r) => r.csok !== undefined);
  const guests = tagged.filter((r) => r.role === 'guest');
  const guestMin = guests.reduce((a, r) => a + r.durS, 0) / 60;
  return {
    reports: list.length,
    minutes: r1(min),
    ping: Math.round(w('rttAvg')),
    p95: Math.round(w('rttP95')),
    jitter: Math.round(w('jitter')),
    loss: r1(w('lossPct')),
    stallPct: r1((sum('stallMs') / (durS * 1000)) * 100),
    delay: r1(w('delay')),
    rbPerMin: r1(sum('rollbacks') / min),
    desync: sum('desyncReq') + sum('csBad'),
    aborted: sum('aborted'),
    verifPerMin: guestMin > 0 ? r1(guests.reduce((a, r) => a + r.csok, 0) / guestMin) : '–',
    tswPerMin: tagged.length ? r1(tagged.reduce((a, r) => a + r.tsw, 0) / (tagged.reduce((a, r) => a + r.durS, 0) / 60)) : '–',
    // Avance moyenne de l'hôte sur l'invité (l'invité a l'avance opposée) : loin de 0 = déséquilibre
    hostAdv: (() => {
      const h = tagged.filter((r) => r.role === 'host' && Number.isFinite(r.adv));
      const d = h.reduce((a, r) => a + r.durS, 0);
      return d > 0 ? r1(h.reduce((a, r) => a + r.adv * r.durS, 0) / d) : '–';
    })(),
    frameMs: r1(w('frameMs')),
    // Distance moyenne des joueurs à chaque relais (rapports ≥ phase 5), « cf » = Cloudflare le plus proche
    relayDist: (() => {
      const acc = new Map();
      for (const r of list) for (const [id, ms] of Object.entries(r.relayRtts || {})) acc.set(id, [...(acc.get(id) || []), ms]);
      return [...acc].map(([id, v]) => `${id} ${Math.round(v.reduce((a, b) => a + b, 0) / v.length)}`).join(' · ') || '–';
    })(),
  };
}

const sorted = [...groups.entries()].sort((a, b) => (by === 'version' || by === 'day' ? a[1][0].iso.localeCompare(b[1][0].iso) : b[1].length - a[1].length));
console.log(`Rapports de fin de match depuis ${since} UTC, par ${by} (moyennes pondérées par la durée de jeu)\n`);
table(
  [by, 'rapports', 'minutes', 'ping', 'p95', 'gigue', 'pertes %', 'gel %', 'délai', 'rb/min', 'désync', 'coupés', 'vérif/min', 'attente/min', 'avance hôte', 'frame ms', 'distance relais'],
  sorted.map(([k, list]) => {
    const a = aggregate(list);
    return [k, a.reports, a.minutes, a.ping, a.p95, a.jitter, a.loss, a.stallPct, a.delay, a.rbPerMin, a.desync, a.aborted, a.verifPerMin, a.tswPerMin, a.hostAdv, a.frameMs, a.relayDist];
  })
);
console.log(`
ping / p95 / gigue en ms · gel % = part du match figée en attente du réseau · délai = délai d'entrée (frames)
rb/min = rollbacks par minute · désync = demandes de resync + sommes de contrôle fausses · coupés = rollbacks interrompus
vérif/min = sommes de contrôle vérifiées par minute côté invité (moteur ≥ p4 ; ~60 attendu, 0 = détection en panne)
attente/min = frames d'attente de la synchro du temps · avance hôte = frames d'avance moyenne de l'hôte sur l'invité
(proche de 0 = équilibré ; ces trois colonnes n'existent que pour le moteur ≥ p4) · un rapport par joueur et par match.
distance relais = aller-retour moyen des joueurs vers chaque relais (eu = VPS en Europe, cf = Cloudflare le plus proche),
mesuré au début du match (rapports depuis la phase 5) · --by=relay : lien direct ou relais utilisé · --by=colo : centre
Cloudflare du joueur (routage de son opérateur).`);
