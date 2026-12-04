/**
 * Placement géographique de la salle de match (Durable Object /ws/match/:matchId).
 *
 * Sans indication, Cloudflare crée le Durable Object près du PREMIER joueur qui se connecte :
 * pour un match Douala <-> Paris, le relais peut finir loin du second joueur.
 * On choisit ici la région Durable Object sur la route la plus courte entre les deux joueurs (somme des
 * deux trajets minimale), à partir d'une matrice de RTT approximative entre grandes zones réseau.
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

// Centre de données Cloudflare (code IATA de `request.cf.colo`) -> zone réseau.
// Le pays ne suffit pas : un même pays entre chez Cloudflare par des villes très différentes selon l'opérateur
// (mesuré : Wi-Fi à Douala -> JNB Johannesburg, alors que « Cameroun » était supposé passer par l'Europe).
// Ce qui compte pour la salle de match, c'est le trajet colo d'entrée -> région Durable Object sur le réseau Cloudflare.
const ZONE_COLOS = {
  wnam: 'SEA PDX SFO SJC OAK LAX SAN SNA LAS PHX TUS DEN SLC YVR YYC YEG ABQ SMF FAT ANC HNL BOI RNO GEG',
  enam: 'IAD EWR JFK LGA BOS ATL MIA FLL TPA MCO JAX ORD DFW IAH AUS SAT YYZ YUL YOW YHZ YWG CLT PHL PIT CLE CMH DTW IND MCI MSP STL MEM BNA RIC ORF RDU BUF OMA OKC CHS SDF MEX QRO GDL MTY PTY SJO SJU GUA SAP TGU MGA SAL SDQ KIN NAS PAP POS BGI CUR',
  sam: 'GRU GIG VCP POA CWB FOR REC SSA BEL MAO BSB CNF FLN GYN EZE AEP COR NQN SCL ARI LIM BOG MDE CLO BAQ UIO GYE CCS ASU MVD LPB VVI GEO PBM CAY',
  weur: 'LHR LGW MAN EDI BHX DUB ORK CDG ORY MRS LYS TLS BOD NCE AMS RTM BRU LUX FRA DUS HAM MUC BER TXL STR CGN ZRH GVA BSL VIE MAD BCN VLC AGP LIS OPO MXP LIN FCO PMO NAP CPH OSL BGO ARN GOT HEL KEF MLA',
  eeur: 'WAW KRK PRG BUD OTP CLJ SOF ATH SKG IST ESB ADB KBP KIV RIX TLL VNO ZAG BEG LJU SKP TIA TBS EVN GYD ALA NQZ TAS DME SVO LED KZN SVX OVB KJA MSQ BTS LCA',
  me: 'DXB AUH DOH BAH KWI MCT RUH JED DMM AMM BEY TLV HFA BGW BSR EBL NJF ISU CAI HBE',
  wafr: 'LOS ABV ACC DKR ABJ OUA COO LFW BKO NIM DLA NSI LBV SSG CMN RBA RAK ALG ORN TUN TIP NKC CKY FNA ROB BJL NDJ BGF BZV PNR',
  afr: 'JNB CPT DUR PLZ NBO MBA KGL DAR EBB ADD MPM HRE LUN GBE WDH TNR MRU RUN LAD FIH JUB BJM LLW',
  sas: 'BOM DEL MAA BLR HYD CCU AMD COK NAG PAT IXC KHI LHE ISB CMB KTM DAC CGP MLE PBH',
  apac: 'SIN KUL JHB PEN BKK CNX HKT SGN HAN DAD MNL CEB CGK SUB DPS HKG TPE KHH NRT HND KIX FUK OKA CTS ICN PUS MFM PNH RGN VTE ULN PEK PVG SHA CAN SZX CTU XIY',
  oc: 'SYD MEL BNE PER ADL CBR HBA DRW AKL WLG CHC NOU PPT NAN SUV GUM POM',
};

const COLO_ZONE = (() => {
  const map = new Map();
  for (const [zone, list] of Object.entries(ZONE_COLOS)) {
    for (const code of list.split(/\s+/)) map.set(code, zone);
  }
  return map;
})();

function cleanColo(raw) {
  const s = String(raw || '').trim().toUpperCase();
  return /^[A-Z]{3}$/.test(s) ? s : '';
}

/** Zone réseau d'après le centre de données Cloudflare d'entrée (null si code inconnu). */
export function zoneForColo(colo) {
  const code = cleanColo(colo);
  return code ? COLO_ZONE.get(code) || null : null;
}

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
 * Région Durable Object minimisant la SOMME des deux trajets (égalité : le pire trajet le plus court).
 * Avec un relais, les inputs de A vont A -> salle -> B et ceux de B font l'inverse : le ping de bout en bout vaut
 * RTT(A, salle) + RTT(salle, B) pour LES DEUX joueurs. Il est donc toujours équilibré ; ce qu'il faut minimiser,
 * c'est la somme, c'est-à-dire placer la salle sur la route la plus courte entre eux (minimiser le pire trajet
 * envoyait par ex. Johannesburg <-> Paris à Dubaï : 250 ms au lieu de 175 ms).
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
    if (sum < bestSum || (sum === bestSum && worst < bestWorst)) {
      best = DO_HINTS[i];
      bestWorst = worst;
      bestSum = sum;
    }
  }
  return best;
}

/**
 * Calcule le locationHint d'une salle de match à partir de la requête WebSocket entrante.
 * Joueur qui se connecte : son vrai centre de données d'entrée (`cf.colo`), sinon son pays.
 * Adversaire : son centre de données d'entrée transmis par le client (`?pcolo=`), sinon son pays (`?pcc=`).
 */
export function locationHintForMatchRequest(request, url) {
  const cf = request.cf || {};
  const selfZone = zoneForColo(cf.colo) || zoneForCountry(cf.country, cf);
  const peerZone = zoneForColo(url.searchParams.get('pcolo')) || zoneForCountry(url.searchParams.get('pcc'));
  return pickLocationHint(selfZone, peerZone);
}
