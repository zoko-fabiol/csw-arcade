/**
 * POST /api/netplay-report : un rapport anonyme par joueur et par match (envoyé via sendBeacon en fin de partie).
 * Stockage : Workers Analytics Engine (binding NETPLAY_AE) si configuré, sinon Workers Logs (observability).
 * Aucune IP ni identifiant joueur n'est stocké.
 *
 * Correspondance Analytics Engine (pour les requêtes SQL) :
 *   index1  = paire de pays triée (ex. "CM-FR")
 *   blob1..8   = ccA, ccB, netType, routingMode, p2pState, mainPath, role, colo (datacenter Cloudflare)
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
      blobs: [...STRING_FIELDS.map((k) => report[k]), colo],
      doubles: NUMBER_FIELDS.map(([k]) => report[k]),
    });
  } else {
    // Repli : visible dans Workers Logs (observability activée dans wrangler.jsonc)
    console.log(JSON.stringify({ event: 'netplay_report', pair, colo, ...report }));
  }
  return new Response(null, { status: 204, headers: cors });
}
