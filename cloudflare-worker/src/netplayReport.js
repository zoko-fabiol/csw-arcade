/**
 * POST /api/netplay-report : un rapport anonyme par joueur et par match (envoyé via sendBeacon en fin de partie).
 * Stockage : Workers Analytics Engine (binding NETPLAY_AE) si configuré, sinon Workers Logs (observability).
 * Aucune IP ni identifiant joueur n'est stocké.
 *
 * Correspondance Analytics Engine (pour les requêtes SQL) :
 *   index1  = paire de pays triée (ex. "CM-FR")
 *   blob1..8   = ccA, ccB, netType, routingMode, p2pState, mainPath, role, colo (datacenter Cloudflare)
 *   blob9      = engineVersion (version du moteur netplay, vide avant 2026-12-05)
 *   blob10     = device ("m" téléphone / tablette, "d" ordinateur)
 *   blob11     = compteurs supplémentaires "csok=<sommes vérifiées>;tsw=<frames d'attente synchro>;ni=<coupures>;
 *                adv=<avance moyenne en frames>;ph=<frames retenues par le régulateur de rythme>;as=<% son étiré>
 *                [;rt_<relais>=<distance ms>…][;ru_<relais>=1 si le match est passé par ce relais]"
 *                (les 20 doubles d'Analytics Engine sont tous pris)
 *   double1..20 = durationS, frames, rttAvg, rttP95, rttMax, jitter, inputDelay, rollbacks, mispredictions,
 *                 lossPct, extFramesRecovered, holeFillFrames, stallMs, desyncRequests, avgFrameMs,
 *                 pathShareDc, pathShareCf, pathShareVps, rollbackAborted, checksumMismatches
 */

const MAX_BODY_BYTES = 4096;

const STRING_FIELDS = ['ccA', 'ccB', 'netType', 'routingMode', 'p2pState', 'mainPath', 'role'];
const NUMBER_FIELDS = [
  ['durationS', 0, 86400],
  ['frames', 0, 6_000_000],
  ['rttAvg', 0, 5000],
  ['rttP95', 0, 5000],
  ['rttMax', 0, 5000],
  ['jitter', 0, 5000],
  ['inputDelay', 0, 15],
  ['rollbacks', 0, 10_000_000],
  ['mispredictions', 0, 10_000_000],
  ['lossPct', 0, 100],
  ['extFramesRecovered', 0, 10_000_000],
  ['holeFillFrames', 0, 10_000_000],
  ['stallMs', 0, 86_400_000],
  ['desyncRequests', 0, 100_000],
  ['avgFrameMs', 0, 1000],
  ['pathShareDc', 0, 100],
  ['pathShareCf', 0, 100],
  ['pathShareVps', 0, 100],
  // Rollbacks dont la resimulation a été coupée (émulateur occupé) et sommes de contrôle hôte ≠ invité
  ['rollbackAborted', 0, 10_000_000],
  ['checksumMismatches', 0, 100_000],
];

// Compteurs rangés dans blob11 (clé courte, champ du rapport, bornes, décimales)
const EXTRA_FIELDS = [
  ['csok', 'checksumsVerified', 0, 1_000_000, 0],
  ['tsw', 'timeSyncWaitFrames', 0, 10_000_000, 0],
  ['ni', 'netInterruptions', 0, 100_000, 0],
  // Avance moyenne de ce joueur sur l'autre (frames) : très positive = il attend l'autre / fait les rollbacks
  ['adv', 'avgLocalAdv', -60, 60, 1],
  // Frames retenues par le régulateur de rythme (pair plus lent, moteur ≥ p5)
  ['ph', 'paceHoldFrames', 0, 10_000_000, 0],
  // Part du match où le son a été étiré (match sous 60 images/s, moteur ≥ p6), en %
  ['as', 'audioStretchPct', 0, 100, 1],
];

function cleanString(v, max = 24) {
  return String(v ?? '')
    .replace(/[^a-zA-Z0-9_.-]/g, '')
    .slice(0, max);
}

function cleanNumber(v, min, max) {
  const n = Number(v);
  if (!Number.isFinite(n)) return 0;
  return Math.min(max, Math.max(min, n));
}

/** Valide et normalise un rapport brut. Retourne null s'il est inutilisable. */
export function sanitizeNetplayReport(raw) {
  if (!raw || typeof raw !== 'object' || raw.v !== 1) return null;
  const out = {};
  for (const key of STRING_FIELDS) out[key] = cleanString(raw[key]);
  out.ccA = out.ccA.toUpperCase().slice(0, 2);
  out.ccB = out.ccB.toUpperCase().slice(0, 2);
  for (const [key, min, max] of NUMBER_FIELDS) out[key] = cleanNumber(raw[key], min, max);
  if (out.frames <= 0) return null;
  out.engineVersion = cleanString(raw.engineVersion);
  out.device = raw.device === 'm' || raw.device === 'd' ? raw.device : '';
  out.extras = [
    ...EXTRA_FIELDS.map(([short, key, min, max, dec]) => {
      const f = 10 ** dec;
      return `${short}=${Math.round(cleanNumber(raw[key], min, max) * f) / f}`;
    }),
    ...relayExtras(raw),
  ].join(';');
  return out;
}

// Phase 5 : distance du joueur à chaque relais « rt_<relais>=<ms> » (ex. rt_eu=135 ; « cf » = Cloudflare le plus proche)
// et relais qui a porté le match « ru_<relais>=1 » (absent = lien direct). Identifiants de 2 à 4 lettres, 6 au plus.
function relayExtras(raw) {
  const out = [];
  const rtts = raw.relayRtts && typeof raw.relayRtts === 'object' && !Array.isArray(raw.relayRtts) ? raw.relayRtts : {};
  for (const [id, ms] of Object.entries(rtts).slice(0, 6)) {
    if (/^[a-z]{2,4}$/.test(id) && Number.isFinite(Number(ms)) && Number(ms) > 0) {
      out.push(`rt_${id}=${Math.round(cleanNumber(ms, 0, 5000))}`);
    }
  }
  const used = String(raw.relayUsed ?? '');
  if (/^[a-z]{2,4}$/.test(used)) out.push(`ru_${used}=1`);
  return out;
}

export async function handleNetplayReport(request, env, cors) {
  if (request.method !== 'POST') {
    return Response.json({ error: 'POST only.' }, { status: 405, headers: cors });
  }
  const text = await request.text();
  if (text.length > MAX_BODY_BYTES) {
    return Response.json({ error: 'Too large.' }, { status: 413, headers: cors });
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return Response.json({ error: 'Bad JSON.' }, { status: 400, headers: cors });
  }
  const report = sanitizeNetplayReport(parsed);
  if (!report) {
    return Response.json({ error: 'Invalid report.' }, { status: 400, headers: cors });
  }
  const colo = cleanString(request.cf?.colo, 8);
  const pair = [report.ccA || '??', report.ccB || '??'].sort().join('-');

  if (env.NETPLAY_AE && typeof env.NETPLAY_AE.writeDataPoint === 'function') {
    env.NETPLAY_AE.writeDataPoint({
      indexes: [pair],
      blobs: [...STRING_FIELDS.map((k) => report[k]), colo, report.engineVersion, report.device, report.extras],
      doubles: NUMBER_FIELDS.map(([k]) => report[k]),
    });
  } else {
    // Repli : visible dans Workers Logs (observability activée dans wrangler.jsonc)
    console.log(JSON.stringify({ event: 'netplay_report', pair, colo, ...report }));
  }
  return new Response(null, { status: 204, headers: cors });
}
