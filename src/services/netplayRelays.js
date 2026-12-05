/**
 * Relais TURN du mode réseau « VPS » (phase 5).
 *
 * - Le serveur (/api/turn-credentials?mode=vps) renvoie, pour chaque relais, son STUN et son TURN marqués « relayId »
 *   (« eu » = le VPS en Europe, plus d'éventuels relais ajoutés, voir src/server/netplayRelays.js).
 * - Au début d'un match, chaque joueur mesure sa distance (aller-retour STUN) à chaque relais, et au Cloudflare le plus
 *   proche à titre de repère (aucun paquet de jeu n'y passe en mode « VPS »).
 * - Les relais sont rangés du plus proche au plus lointain : Chrome donne la priorité au premier serveur TURN de la
 *   liste, donc un match qui doit être relayé passe par le relais le plus proche. Le lien direct reste prioritaire.
 * - Les distances et le relais utilisé partent dans le rapport anonyme de fin de match : c'est ce qui dit si un relais
 *   ailleurs (Afrique…) raccourcirait vraiment les matchs.
 */
import { VPS_TURN_IP } from './netplayPathArbiter.js';

const CACHE_KEY = 'csw_relay_rtt_v1';
const CACHE_MS = 10 * 60 * 1000;
const PROBE_TIMEOUT_MS = 1500;
export const CF_REFERENCE = { id: 'cf', stun: 'stun:stun.cloudflare.com:3478' };

const relayIps = new Map([[VPS_TURN_IP, 'eu']]);

const urlsOf = (e) => (Array.isArray(e?.urls) ? e.urls : e?.urls ? [e.urls] : []);
export function hostOfIceUrl(u) {
  const m = /^(?:stun|turns?):([^:?]+)/.exec(String(u || ''));
  return m ? m[1] : '';
}

/** Retient les adresses de nos relais (entrées marquées relayId) pour les reconnaître dans les paires ICE. */
export function registerRelays(iceServers = []) {
  for (const e of Array.isArray(iceServers) ? iceServers : []) {
    if (!e?.relayId) continue;
    for (const u of urlsOf(e)) {
      const ip = hostOfIceUrl(u);
      if (ip) relayIps.set(ip, String(e.relayId));
    }
  }
}

export function relayIdOfIp(ip) {
  return relayIps.get(String(ip || '')) || '';
}

export function relayIdOfEntry(e) {
  if (e?.relayId) return String(e.relayId);
  for (const u of urlsOf(e)) {
    const id = relayIdOfIp(hostOfIceUrl(u));
    if (id) return id;
  }
  return '';
}

export const isOurRelayEntry = (e) => Boolean(relayIdOfEntry(e));

/** Range les serveurs TURN du plus proche au plus lointain (tri stable ; sans mesure, l'ordre reste inchangé). */
export function orderTurnServersByRtt(turnServers = [], rtts = null) {
  if (!rtts || typeof rtts !== 'object') return [...turnServers];
  const key = (e) => {
    const v = rtts[relayIdOfEntry(e)];
    return Number.isFinite(v) ? v : 1e6;
  };
  return turnServers.map((e, i) => [e, i]).sort((a, b) => key(a[0]) - key(b[0]) || a[1] - b[1]).map(([e]) => e);
}

/** Aller-retour vers un serveur STUN : temps entre le début de la collecte ICE et le candidat « srflx ». */
function stunRttOnce(stunUrl) {
  return new Promise((resolve) => {
    let pc = null;
    let done = false;
    let t0 = 0;
    const finish = (v) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try { pc?.close(); } catch {}
      resolve(v);
    };
    const timer = setTimeout(() => finish(null), PROBE_TIMEOUT_MS);
    try {
      pc = new RTCPeerConnection({ iceServers: [{ urls: stunUrl }] });
      pc.createDataChannel('rtt');
      pc.onicecandidate = (e) => {
        if (e.candidate && / typ srflx/.test(e.candidate.candidate || '') && t0 > 0) finish(performance.now() - t0);
      };
      pc.createOffer()
        .then((offer) => {
          t0 = performance.now();
          return pc.setLocalDescription(offer);
        })
        .catch(() => finish(null));
    } catch {
      finish(null);
    }
  });
}

function readCache() {
  try {
    const c = JSON.parse(sessionStorage.getItem(CACHE_KEY) || 'null');
    if (c && c.at > Date.now() - CACHE_MS && c.rtts && typeof c.rtts === 'object') return c.rtts;
  } catch {}
  return null;
}

let lastRtts = null;
let pending = null;

/** Dernières distances connues (cette page ou cet onglet, moins de 10 min), sinon null. */
export function getKnownRelayRtts() {
  return lastRtts || readCache();
}

/**
 * Mesure la distance (ms) à chaque relais présent dans la liste ICE, plus le repère Cloudflare. Trois passes, on garde
 * la meilleure : un datagramme STUN perdu est renvoyé par le navigateur après ~250 ms et fausserait la mesure (vu sur
 * une connexion camerounaise : 130-160 ms d'habitude, 440 ms une fois sur six). Résultat : { eu: 135, cf: 137, … }.
 */
export function measureRelayRtts(iceServers = [], { force = false } = {}) {
  registerRelays(iceServers);
  const targets = new Map();
  for (const e of Array.isArray(iceServers) ? iceServers : []) {
    const id = relayIdOfEntry(e);
    const stun = urlsOf(e).find((u) => String(u).startsWith('stun:'));
    if (id && stun && !targets.has(id)) targets.set(id, stun);
  }
  if (!targets.has('eu')) targets.set('eu', `stun:${VPS_TURN_IP}:3478`);
  targets.set(CF_REFERENCE.id, CF_REFERENCE.stun);
  if (!force) {
    // Mesure récente qui couvre tous les relais de la liste : rien à refaire
    const known = getKnownRelayRtts();
    if (known && [...targets.keys()].every((id) => id in known || id === CF_REFERENCE.id)) return Promise.resolve(known);
  }
  if (pending) return pending;
  if (typeof RTCPeerConnection === 'undefined') return Promise.resolve(null);
  pending = (async () => {
    const best = {};
    for (let pass = 0; pass < 3; pass++) {
      const res = await Promise.all([...targets].map(([id, url]) => stunRttOnce(url).then((ms) => [id, ms])));
      for (const [id, ms] of res) {
        if (Number.isFinite(ms) && ms > 0 && (best[id] === undefined || ms < best[id])) best[id] = Math.round(ms);
      }
    }
    if (Object.keys(best).length === 0) return null;
    lastRtts = best;
    try { sessionStorage.setItem(CACHE_KEY, JSON.stringify({ at: Date.now(), rtts: best })); } catch {}
    return best;
  })().finally(() => {
    pending = null;
  });
  return pending;
}
