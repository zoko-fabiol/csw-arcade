/**
 * Relais TURN du mode réseau « VPS » (phase 5) : le coturn du VPS, plus d'éventuels relais ajoutés ailleurs
 * (Afrique…), tous réglés avec le même secret partagé (identifiants éphémères HMAC-SHA1, « use-auth-secret »).
 *
 * Liste : fichier /etc/csw-arcade/relays.json (ou NETPLAY_RELAYS_FILE), relu au plus toutes les 60 s, sans redémarrage :
 *   [{ "id": "eu", "ip": "2.24.63.111", "name": "Europe" }, { "id": "za", "ip": "203.0.113.7", "name": "Le Cap" }]
 * Sans fichier : le seul relais du VPS (TURN_PUBLIC_IP, sinon 2.24.63.111). Chaque joueur mesure sa distance à chaque
 * relais et passe d'abord par le plus proche (src/services/netplayRelays.js).
 */
import fs from 'node:fs';
import crypto from 'node:crypto';

export const DEFAULT_RELAYS_FILE = '/etc/csw-arcade/relays.json';
const MAX_RELAYS = 6;

const IPV4 = /^(25[0-5]|2[0-4]\d|1?\d?\d)(\.(25[0-5]|2[0-4]\d|1?\d?\d)){3}$/;

/** Valide une liste brute : id court en minuscules, IPv4 publique, nom lisible. Les doublons sont écartés. */
export function sanitizeRelays(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  const seen = new Set();
  for (const r of raw) {
    const id = String(r?.id || '').trim().toLowerCase();
    const ip = String(r?.ip || '').trim();
    if (!/^[a-z]{2,4}$/.test(id) || !IPV4.test(ip) || seen.has(id) || seen.has(ip)) continue;
    seen.add(id);
    seen.add(ip);
    const name = String(r?.name || id).replace(/[^\p{L}\p{N} .'-]/gu, '').slice(0, 32) || id;
    out.push({ id, ip, name });
    if (out.length >= MAX_RELAYS) break;
  }
  return out;
}

export function defaultRelays(env = process.env) {
  return [{ id: 'eu', ip: env.TURN_PUBLIC_IP || '2.24.63.111', name: 'Europe' }];
}

let cache = { at: 0, file: '', relays: null };

/** Relais configurés (fichier JSON relu au plus toutes les 60 s), sinon le relais du VPS. */
export function loadRelays({ env = process.env, now = Date.now(), file } = {}) {
  const path = file || env.NETPLAY_RELAYS_FILE || DEFAULT_RELAYS_FILE;
  if (cache.relays && cache.file === path && now - cache.at < 60_000) return cache.relays;
  let relays = [];
  try {
    relays = sanitizeRelays(JSON.parse(fs.readFileSync(path, 'utf8')));
  } catch {
    relays = [];
  }
  if (relays.length === 0) relays = defaultRelays(env);
  cache = { at: now, file: path, relays };
  return relays;
}

/**
 * Serveurs ICE du mode « VPS » : pour chaque relais, son STUN (sert aussi à mesurer la distance) et son TURN UDP + TCP,
 * marqués « relayId » (RTCPeerConnection ignore les champs inconnus). Même identifiant pour tous : même secret.
 */
export function buildVpsIceServers(relays, secret, { now = Date.now(), ttl = 86400 } = {}) {
  const iceServers = [];
  let username = '';
  let credential = '';
  if (secret) {
    username = `${Math.floor(now / 1000) + ttl}:cswplayer`;
    credential = crypto.createHmac('sha1', secret).update(username).digest('base64');
  }
  for (const r of relays) {
    iceServers.push({ urls: `stun:${r.ip}:3478`, relayId: r.id });
    if (secret) {
      iceServers.push({
        urls: [`turn:${r.ip}:3478?transport=udp`, `turn:${r.ip}:3478?transport=tcp`],
        username,
        credential,
        relayId: r.id,
      });
    }
  }
  iceServers.push({ urls: 'stun:stun.l.google.com:19302' });
  return iceServers;
}
