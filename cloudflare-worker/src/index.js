/**
 * Point d'entrée Cloudflare Worker :
 *  - POST /api.php?route=... & /api/voicebridge?route=... -> Traduction complète VoiceBridge (Durable Objects SQLite)
 *  - GET  /api/turn-credentials -> Identifiants éphémères Cloudflare Anycast TURN + STUN
 *  - GET  /ws/voice & /ws/netplay -> WebSocket Hibernation sur Durable Object (`SignalingHubDO`)
 *  - GET  /ws/match/:matchId?pcc=XX -> Relais binaire du match, placé entre les deux joueurs (locationHint)
 *  - POST /api/netplay-report -> Télémétrie anonyme de fin de match (Analytics Engine)
 *  - GET  /health -> Vérification d'état edge
 */

import { handleTurnCredentialsRequest } from './turn.js';
import { handleVoiceBridgeRequest, VoiceBridgeRoomDO } from './voicebridge.js';
import { SignalingHubDO } from './signalingHub.js';
import { locationHintForMatchRequest } from './matchPlacement.js';
import { handleNetplayReport } from './netplayReport.js';

export { VoiceBridgeRoomDO, SignalingHubDO };

function getCorsHeaders(request) {
  const origin = request.headers.get('Origin') || '*';
  return {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    Vary: 'Origin',
  };
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const cors = getCorsHeaders(request);

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: cors });
    }

    if (url.pathname === '/health') {
      return Response.json(
        { ok: true, mode: 'cloudflare-worker-webrtc-p2p', edge: true, matchRooms: true, relayFullSync: true, matchPlacement: true, netplayReport: true },
        { headers: cors }
      );
    }

    if (url.pathname === '/api/geo') {
      const cf = request.cf || {};
      const countryCode = cf.country ? String(cf.country).toUpperCase().slice(0, 2) : null;
      return Response.json(
        {
          ok: Boolean(countryCode),
          countryCode,
          countryName: cf.country || '',
          city: cf.city || '',
          continent: cf.continent || '',
          // Centre de données Cloudflare par lequel ce joueur entre réellement (placement des salles de match)
          colo: cf.colo ? String(cf.colo).toUpperCase().slice(0, 3) : '',
          edge: true,
        },
        { headers: { ...cors, 'Cache-Control': 'no-store' } }
      );
    }

    if (url.pathname === '/api/turn-credentials') {
      return handleTurnCredentialsRequest(env, cors);
    }

    if (url.pathname === '/api.php' || url.pathname === '/api/voicebridge') {
      return handleVoiceBridgeRequest(request, env, cors);
    }

    if (url.pathname.startsWith('/ws/match/')) {
      const matchId = decodeURIComponent(url.pathname.slice('/ws/match/'.length)).replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 64);
      if (!matchId) {
        return Response.json({ error: 'Missing matchId.' }, { status: 400, headers: cors });
      }
      // locationHint n'agit qu'à la CRÉATION de l'objet (premier joueur connecté) : on le calcule à partir des
      // deux pays pour que la salle soit placée à mi-chemin, et non à côté de celui qui arrive en premier.
      const id = env.SIGNALING_HUB.idFromName(`match:${matchId}`);
      const locationHint = locationHintForMatchRequest(request, url);
      const matchStub = locationHint ? env.SIGNALING_HUB.get(id, { locationHint }) : env.SIGNALING_HUB.get(id);
      return matchStub.fetch(request);
    }

    if (url.pathname === '/api/netplay-report') {
      return handleNetplayReport(request, env, cors);
    }

    if (url.pathname === '/ws/voice' || url.pathname === '/ws/netplay') {
      const hubStub = env.SIGNALING_HUB.getByName('global-hub');
      return hubStub.fetch(request);
    }

    return Response.json({ error: 'Unknown endpoint.' }, { status: 404, headers: cors });
  },
};
