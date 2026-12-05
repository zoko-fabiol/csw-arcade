/**
 * Mode réseau du multijoueur.
 *
 * - 'vps' (défaut) : une seule route, comme aux débuts du projet. Lien WebRTC direct (STUN) en priorité ; s'il ne
 *   passe pas, relais TURN du VPS (coturn) ; en dernier recours, la salle de match binaire du VPS (/ws/match/:id).
 *   Cloudflare ne transporte aucun paquet de jeu (il ne reçoit que le rapport anonyme de fin de match).
 * - 'cloudflare' : ancien mode multi-chemins (TURN Cloudflare Anycast + salle Durable Object + VPS), gardé pour comparer.
 *
 * Choix : `?netplay=cloudflare` ou `?netplay=vps` dans l'URL (mémorisé), sinon localStorage, sinon 'vps'.
 * Les deux joueurs doivent être dans le même mode pour que la salle de match relaie (le lien direct marche dans tous les cas).
 */

import { isOurRelayEntry } from './netplayRelays.js';

export const NETPLAY_TRANSPORT_KEY = 'csw_netplay_transport';

const isTurnEntry = (e) => Boolean(e?.username && e?.credential);
// Nos relais : le coturn du VPS et ceux ajoutés en phase 5 (entrées marquées « relayId » par le serveur)
const isVpsEntry = (e) => isOurRelayEntry(e);

/** Mode « VPS » : seulement les serveurs STUN et nos relais TURN (coturn du VPS et relais ajoutés) — aucun TURN Cloudflare. */
export function keepVpsIceServersOnly(servers = []) {
  return (Array.isArray(servers) ? servers : []).filter((e) => !isTurnEntry(e) || isVpsEntry(e));
}

/**
 * Relais TURN de la sonde de ping du salon : le même que celui du match (coturn VPS en mode « vps »,
 * Cloudflare Anycast en mode « cloudflare »).
 */
export function pickProbeTurnServers(list, vpsOnly = isVpsOnlyTransport()) {
  if (!Array.isArray(list)) return [];
  return list.filter((e) => {
    if (!isTurnEntry(e)) return false;
    const urls = Array.isArray(e.urls) ? e.urls : [e.urls];
    return urls.some((u) => String(u).startsWith('turn')) && (vpsOnly ? isVpsEntry(e) : !isVpsEntry(e));
  });
}

let cachedMode = null;

function normalize(raw) {
  const s = String(raw || '').trim().toLowerCase();
  if (s === 'cloudflare' || s === 'cf') return 'cloudflare';
  if (s === 'vps') return 'vps';
  return '';
}

export function getNetplayTransportMode() {
  if (cachedMode) return cachedMode;
  let mode = '';
  try {
    if (typeof window !== 'undefined' && window.location?.search) {
      mode = normalize(new URLSearchParams(window.location.search).get('netplay'));
      if (mode) {
        try { localStorage.setItem(NETPLAY_TRANSPORT_KEY, mode); } catch {}
      }
    }
  } catch {}
  if (!mode) {
    try {
      if (typeof localStorage !== 'undefined') mode = normalize(localStorage.getItem(NETPLAY_TRANSPORT_KEY));
    } catch {}
  }
  cachedMode = mode || 'vps';
  return cachedMode;
}

export function isVpsOnlyTransport() {
  return getNetplayTransportMode() === 'vps';
}

/**
 * Libellés de la route réellement utilisée par les inputs (voie active de l'arbitre + type de paire ICE).
 * short : badge « 2P » (mode VPS : uniquement « P2P » ou « VPS ») ; long : panneau netplay.
 */
export function describeNetplayRoute(stats = {}) {
  const mode = stats?.transportMode || getNetplayTransportMode();
  const st = String(stats?.p2pState || '');
  const path = String(stats?.activePath || 'dc');
  const ice = `${stats?.icePairLabel || '?'} · ICE ${stats?.iceRttMs || '?'}ms`;
  const isTurn = st === 'turn-vps' || st === 'turn-udp' || st === 'turn-tcp';

  if (mode === 'vps') {
    if (path === 'dc' && st === 'p2p-direct') return { short: 'P2P', long: '⚡ P2P direct (UDP)' };
    if (path === 'dc' && isTurn) {
      // Phase 5 : nom du relais utilisé (eu = VPS en Europe, ou un relais ajouté plus près des joueurs)
      const relay = stats?.relayId && stats.relayId !== 'eu' ? `relais ${stats.relayId}` : 'relais';
      return { short: 'VPS', long: `🌐 VPS — ${relay} TURN ${st === 'turn-tcp' ? 'TCP' : 'UDP'} (${ice})` };
    }
    if (path === 'match') return { short: 'VPS', long: '🌐 VPS — salle de match (WebSocket binaire)' };
    if (path === 'vps-ws') return { short: 'VPS', long: '🌐 VPS — relais WebSocket (secours)' };
    return { short: '', long: '⏳ Connexion…' };
  }

  if (st === 'p2p-direct') return { short: 'P2P', long: '⚡ P2P Direct UDP' };
  if (path === 'match' || st === 'match-bin') return { short: 'CF-EDGE', long: '☁️ Cloudflare Match Edge (Binaire)' };
  if (st === 'turn-vps') return { short: 'TURN-VPS', long: `🌐 Relais VPS unique (${ice})` };
  if (st === 'turn-udp') return { short: 'TURN-CF', long: '☁️ TURN Cloudflare Anycast UDP' };
  if (st === 'turn-tcp') return { short: 'TURN-TCP', long: '🛡️ TURN TCP/TLS Pare-feu' };
  if (st === 'edge-relay' || st === 'relay-vps') return { short: 'EDGE', long: '🛡️ Edge Relay' };
  return { short: '', long: '⏳ Négociation ICE…' };
}
