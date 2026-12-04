/**
 * Placement géographique de la salle de match (Durable Object /ws/match/:matchId).
 *
 * Sans indication, Cloudflare crée le Durable Object près du PREMIER joueur qui se connecte :
 * pour un match Douala <-> Paris, le relais peut finir loin du second joueur.
 * On choisit ici la région Durable Object qui minimise le PIRE trajet des deux joueurs (minimax),
 * à partir d'une matrice de RTT approximative entre grandes zones réseau.
 *
 * Les zones « wafr » (Afrique du Nord/Ouest/Centrale) et « sas » (Asie du Sud) n'existent pas comme
 * régions Durable Object : leur trafic transite surtout par l'Europe (wafr) ou Dubaï/Singapour (sas).
 */

// Régions acceptées par `locationHint` des Durable Objects
export const DO_HINTS = ['wnam', 'enam', 'sam', 'weur', 'eeur', 'me', 'afr', 'apac', 'oc'];

const ZONE_COUNTRIES = {
  enam: 'US CA MX GT BZ SV HN NI CR PA CU JM HT DO PR BS BB TT AG DM GD KN LC VC BM KY TC VG VI AW CW SX BQ MQ GP BL MF PM GL',
  sam: 'BR AR CL CO PE VE EC BO PY UY GY SR GF FK',
  weur: 'FR GB IE BE NL LU DE CH AT ES PT IT MC AD SM VA LI MT IS DK NO SE FI FO GI IM JE GG AX',
  eeur: 'PL CZ SK HU RO BG GR CY TR UA BY MD RU EE LV LT SI HR BA RS ME MK AL XK GE AM AZ KZ UZ TM KG TJ',
  me: 'AE SA QA KW BH OM YE IQ IR JO LB SY IL PS AF',
  wafr: 'MA DZ TN LY EG EH MR SN GM GW GN SL LR CI GH TG BJ NG NE ML BF CV CM TD CF GQ GA CG CD ST SD',
  afr: 'ZA NA BW ZW ZM MZ MW TZ KE UG RW BI ET SO DJ ER MG MU SC KM LS SZ AO SS RE YT SH',
  sas: 'IN PK LK NP BT MV BD',
  apac: 'CN JP KR KP TW HK MO SG MY TH VN PH ID KH LA MM BN TL MN',
  oc: 'AU NZ FJ PG NC PF SB VU WS TO KI FM MH NR PW TV CK NU GU MP AS',
};

const COUNTRY_ZONE = (() => {
  const map = new Map();
  for (const [zone, list] of Object.entries(ZONE_COUNTRIES)) {
    for (const cc of list.split(/\s+/)) map.set(cc, zone);
  }
  return map;
})();

const CONTINENT_ZONE = { EU: 'weur', NA: 'enam', SA: 'sam', AS: 'apac', OC: 'oc', AF: 'wafr', AN: 'oc' };

// RTT typiques (ms) d'une zone joueur vers une région Durable Object. Ordre des colonnes = DO_HINTS.
//                 wnam enam  sam weur eeur   me  afr apac   oc
const RTT = {
  wnam: [15, 65, 170, 140, 160, 230, 280, 150, 150],
  enam: [65, 15, 120, 80, 100, 180, 230, 220, 200],
  sam: [170, 120, 15, 190, 210, 290, 300, 300, 290],
  weur: [140, 80, 190, 15, 30, 110, 160, 170, 270],
  eeur: [160, 100, 210, 30, 15, 100, 180, 180, 280],
  me: [230, 180, 290, 110, 100, 15, 140, 90, 180],
  afr: [280, 230, 300, 160, 180, 140, 20, 260, 300],
  wafr: [230, 160, 220, 90, 110, 150, 180, 250, 330],
  sas: [220, 200, 300, 120, 130, 50, 170, 70, 150],
  apac: [150, 220, 300, 170, 180, 90, 260, 20, 100],
  oc: [150, 200, 290, 270, 280, 180, 300, 100, 20],
};

function cleanCc(raw) {
  const s = String(raw || '').trim().toUpperCase();
  return /^[A-Z]{2}$/.test(s) ? s : '';
}

/**
 * Zone réseau d'un joueur.
 * @param {string} cc code pays ISO-2
 * @param {{ continent?: string, longitude?: number|string }} [cf] infos `request.cf` (uniquement pour le joueur qui se connecte)
 */
export function zoneForCountry(cc, cf = null) {
  const code = cleanCc(cc);
  // Amérique du Nord : la côte Ouest est à 65 ms de la côte Est, on affine avec la longitude quand on la connaît
  if ((code === 'US' || code === 'CA' || code === 'MX') && cf && Number(cf.longitude) < -100) return 'wnam';
  if (code && COUNTRY_ZONE.has(code)) return COUNTRY_ZONE.get(code);
  const cont = String(cf?.continent || '').toUpperCase();
  return CONTINENT_ZONE[cont] || null;
}

/**
 * Région Durable Object minimisant le pire RTT des deux joueurs (égalité : somme la plus faible).
 * Retourne null si aucune zone n'est connue (Cloudflare garde alors son placement par défaut).
 */
export function pickLocationHint(zoneA, zoneB) {
  const a = RTT[zoneA] ? zoneA : null;
  const b = RTT[zoneB] ? zoneB : null;
  if (!a && !b) return null;
  const za = a || b;
  const zb = b || a;
  let best = null;
  let bestWorst = Infinity;
  let bestSum = Infinity;
  for (let i = 0; i < DO_HINTS.length; i++) {
    const ra = RTT[za][i];
    const rb = RTT[zb][i];
    const worst = Math.max(ra, rb);
    const sum = ra + rb;
    if (worst < bestWorst || (worst === bestWorst && sum < bestSum)) {
      best = DO_HINTS[i];
      bestWorst = worst;
      bestSum = sum;
    }
  }
  return best;
}

/** Calcule le locationHint d'une salle de match à partir de la requête WebSocket entrante. */
export function locationHintForMatchRequest(request, url) {
  const cf = request.cf || {};
  const selfZone = zoneForCountry(cf.country, cf);
  const peerZone = zoneForCountry(url.searchParams.get('pcc'));
  return pickLocationHint(selfZone, peerZone);
}
