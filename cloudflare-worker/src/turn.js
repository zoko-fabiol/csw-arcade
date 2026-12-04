/**
 * Génération & mise en cache des identifiants Cloudflare Anycast TURN + STUN
 * Remplace la lecture statique de config.php tout en priorisant le relais UDP.
 */

const VPS_TURN_HOST = '2.24.63.111:3478';

const BASE_STUN_SERVERS = [
  { urls: `stun:${VPS_TURN_HOST}` },
  { urls: 'stun:stun.cloudflare.com:3478' },
  { urls: 'stun:stun.l.google.com:19302' },
];

const TURN_CACHE_TTL_MS = 10 * 3600 * 1000;
let cachedTurnServers = null;
let cachedTurnExpiresAt = 0;

export function normalizeTurnEntries(cfList) {
  const built = [];
  for (const entry of cfList) {
    const rawUrls = Array.isArray(entry?.urls)
      ? entry.urls
      : entry?.urls
        ? [entry.urls]
        : [];
    // Garder uniquement les URLs TURN UDP rapides + 1 seul repli TLS 443 (évite les paires ICE TCP redondantes)
    const udpUrls = rawUrls.filter((u) => String(u).startsWith('turn') && String(u).includes('transport=udp'));
    const tls443 = rawUrls.find((u) => String(u).startsWith('turns:') && String(u).includes(':443'));
    const chosen = [...udpUrls, ...(tls443 ? [tls443] : [])];
    if (chosen.length > 0) {
      built.push({ ...entry, urls: chosen });
    }
  }
  return built;
}

// Identifiants éphémères coturn (TURN REST API, HMAC-SHA1) pour le relais unique du VPS
export async function buildVpsTurnEntry(env, nowSec = Math.floor(Date.now() / 1000)) {
  const secret = env?.VPS_TURN_SECRET || '';
  if (!secret || !globalThis.crypto?.subtle) return null;
  const username = `${nowSec + 86400}:csw`;
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-1' }, false, ['sign']);
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', key, enc.encode(username)));
  let bin = '';
  for (const b of sig) bin += String.fromCharCode(b);
  return {
    urls: [`turn:${VPS_TURN_HOST}?transport=udp`, `turn:${VPS_TURN_HOST}?transport=tcp`],
    username,
    credential: btoa(bin),
  };
}

const isTurnEntry = (e) => (Array.isArray(e.urls) ? e.urls : [e.urls]).some((u) => String(u).startsWith('turn'));

export async function getIceServers(env, fetchImpl = fetch) {
  const vps = await buildVpsTurnEntry(env).catch(() => null);
  const servers = await getCloudflareIceServers(env, fetchImpl);
  if (!vps) return servers;
  // Ordre = priorité ICE locale (Chromium) : Cloudflare Anycast TURN (PoP le plus proche, ~94 ms mesurés)
  // AVANT le coturn VPS unique (~202 ms). Le VPS reste un dernier recours si Cloudflare est injoignable.
  return [...servers.filter((e) => !isTurnEntry(e)), ...servers.filter(isTurnEntry), vps];
}

async function getCloudflareIceServers(env, fetchImpl = fetch) {
  const cfKeyId = env?.CLOUDFLARE_TURN_KEY_ID || '';
  const cfToken = env?.CLOUDFLARE_TURN_API_TOKEN || '';

  if (cfKeyId && cfToken) {
    if (cachedTurnServers && Date.now() < cachedTurnExpiresAt) {
      return [...BASE_STUN_SERVERS, ...cachedTurnServers];
    }
    try {
      const cfRes = await fetchImpl(
        `https://rtc.live.cloudflare.com/v1/turn/keys/${encodeURIComponent(cfKeyId)}/credentials/generate-ice-servers`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${cfToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ ttl: 86400 }),
        }
      );
      if (cfRes.ok) {
        const cfJson = await cfRes.json();
        const rawList = Array.isArray(cfJson?.iceServers)
          ? cfJson.iceServers
          : cfJson?.iceServers
            ? [cfJson.iceServers]
            : [];
        const built = normalizeTurnEntries(rawList);
        if (built.some((e) => e.urls.some((u) => String(u).startsWith('turn')))) {
          cachedTurnServers = built;
          cachedTurnExpiresAt = Date.now() + TURN_CACHE_TTL_MS;
          return [...BASE_STUN_SERVERS, ...built];
        }
      }
    } catch {
      /* repli sur STUN direct si l'API TURN est temporairement injoignable */
    }
  }

  return [...BASE_STUN_SERVERS];
}

export async function handleTurnCredentialsRequest(env, corsHeaders = {}) {
  const iceServers = await getIceServers(env);
  const hasTurn = iceServers.some((e) => {
    const urls = Array.isArray(e.urls) ? e.urls : [e.urls];
    return urls.some((u) => String(u).startsWith('turn'));
  });
  return new Response(
    JSON.stringify({
      ok: true,
      mode: !hasTurn ? 'stun-only' : env?.VPS_TURN_SECRET ? 'vps-coturn+cloudflare-turn' : 'cloudflare-anycast-turn',
      iceServers,
    }),
    {
      status: 200,
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
        ...corsHeaders,
      },
    }
  );
}

export function resetTurnCacheForTest() {
  cachedTurnServers = null;
  cachedTurnExpiresAt = 0;
}
