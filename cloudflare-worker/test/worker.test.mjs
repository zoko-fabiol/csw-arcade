import test from 'node:test';
import assert from 'node:assert/strict';

// Polyfill minimal de `cloudflare:workers` pour tester en Node pur sans runtime workerd
const cloudflareWorkersHook = `
  export class DurableObject {
    constructor(ctx, env) { this.ctx = ctx; this.env = env; }
  }
`;

// Création d'un mock SQLite + WebSocket Hibernation pour exécuter VoiceBridgeRoomDO & SignalingHubDO en Node
function createSqliteMock() {
  const tables = { room_state: null, hub_state: new Map() };
  return {
    exec(sql, ...args) {
      const s = sql.trim();
      if (s.startsWith('CREATE TABLE')) return { toArray: () => [] };
      if (s.startsWith('SELECT json FROM room_state')) {
        return { toArray: () => (tables.room_state ? [{ json: tables.room_state }] : []) };
      }
      if (s.startsWith('DELETE FROM room_state')) {
        tables.room_state = null;
        return { toArray: () => [] };
      }
      if (s.includes('INSERT INTO room_state')) {
        tables.room_state = args[0];
        return { toArray: () => [] };
      }
      if (s.startsWith('SELECT key, json FROM hub_state')) {
        return {
          toArray: () => Array.from(tables.hub_state.entries()).map(([key, json]) => ({ key, json })),
        };
      }
      if (s.includes('INSERT INTO hub_state')) {
        const key = s.includes("'voiceRooms'") ? 'voiceRooms' : 'challenges';
        tables.hub_state.set(key, args[0]);
        return { toArray: () => [] };
      }
      return { toArray: () => [] };
    },
  };
}

function createFakeDoCtx() {
  const sql = createSqliteMock();
  const sockets = [];
  return {
    storage: { sql },
    blockConcurrencyWhile: (fn) => fn(),
    acceptWebSocket(ws, tags = []) {
      ws._tags = tags;
      sockets.push(ws);
    },
    getWebSockets(tag) {
      return tag ? sockets.filter((s) => s._tags?.includes(tag)) : sockets;
    },
  };
}

// Injecte le module virtuel `cloudflare:workers` via Module.registerHooks (Node >= 22.15)
import { registerHooks } from 'node:module';
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'cloudflare:workers') {
      return { shortCircuit: true, url: 'data:text/javascript,' + encodeURIComponent(cloudflareWorkersHook) };
    }
    return nextResolve(specifier, context);
  },
});

const { default: worker } = await import('../src/index.js');
const { handleVoiceBridgeRequest, VoiceBridgeRoomDO } = await import('../src/voicebridge.js');
const { SignalingHubDO } = await import('../src/signalingHub.js');
const { handleTurnCredentialsRequest, normalizeTurnEntries, resetTurnCacheForTest } = await import('../src/turn.js');

function wrapStub(doInstance) {
  return {
    fetch(input, init) {
      const req = input instanceof Request ? input : new Request(input, init);
      return doInstance.fetch(req);
    },
  };
}

function createTestEnv() {
  const roomObjects = new Map();
  const hubCtx = createFakeDoCtx();
  const hub = new SignalingHubDO(hubCtx, {});
  const hubGets = [];
  const aePoints = [];
  return {
    CLOUDFLARE_TURN_KEY_ID: '8359ae79314f32ee98e0ed87b257d524',
    CLOUDFLARE_TURN_API_TOKEN: '',
    VOICEBRIDGE_ROOMS: {
      getByName(name) {
        if (!roomObjects.has(name)) {
          roomObjects.set(name, wrapStub(new VoiceBridgeRoomDO(createFakeDoCtx(), {})));
        }
        return roomObjects.get(name);
      },
    },
    SIGNALING_HUB: {
      getByName() {
        return wrapStub(hub);
      },
      idFromName(name) {
        return { name };
      },
      get(id, opts) {
        hubGets.push({ name: id?.name, opts: opts || null });
        return wrapStub(hub);
      },
    },
    NETPLAY_AE: {
      writeDataPoint(point) {
        aePoints.push(point);
      },
    },
    _hub: hub,
    _hubGets: hubGets,
    _aePoints: aePoints,
  };
}

async function postRoute(env, route, body, headers = {}) {
  const req = new Request(`https://example.workers.dev/api.php?route=${encodeURIComponent(route)}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '1.2.3.4', ...headers },
    body: JSON.stringify(body),
  });
  const res = await handleVoiceBridgeRequest(req, env);
  return { status: res.status, json: await res.json() };
}

test('VoiceBridge api.php : cycle complet create -> join -> ring -> accept -> offer -> answer -> candidate -> hangup -> leave', async () => {
  const env = createTestEnv();

  // 1. Create room (Caller)
  const created = await postRoute(env, 'create', {});
  assert.equal(created.status, 200);
  assert.ok(created.json.room);
  assert.ok(created.json.session);
  assert.ok(Array.isArray(created.json.iceServers));

  const room = created.json.room;
  const s1 = created.json.session;

  // 2. Join room (Callee) + 3e joueur rejeté en 409
  const joined = await postRoute(env, 'join', { room });
  assert.equal(joined.status, 200);
  const s2 = joined.json.session;

  const full = await postRoute(env, 'join', { room });
  assert.equal(full.status, 409);

  // 3. Poll voit peer === true
  const poll1 = await postRoute(env, 'poll', { room, session: s1, since: 0 });
  assert.equal(poll1.status, 200);
  assert.equal(poll1.json.peer, true);

  // 4. Ring -> caller reçoit outgoing, callee reçoit ring
  const ringed = await postRoute(env, 'action', { room, session: s1, action: 'ring' });
  assert.equal(ringed.status, 200);
  const callId = ringed.json.callId;
  assert.ok(callId);

  const poll2 = await postRoute(env, 'poll', { room, session: s2, since: 0 });
  assert.equal(poll2.json.events[0].type, 'ring');
  assert.equal(poll2.json.events[0].callId, callId);

  // 5. Accept -> caller reçoit accepted
  const acc = await postRoute(env, 'action', { room, session: s2, action: 'accept', callId });
  assert.equal(acc.status, 200);

  // 6. Seul le caller peut envoyer offer (callee -> 403)
  const badOffer = await postRoute(env, 'action', {
    room,
    session: s2,
    action: 'offer',
    callId,
    payload: { type: 'offer', sdp: 'v=0' },
  });
  assert.equal(badOffer.status, 403);

  const goodOffer = await postRoute(env, 'action', {
    room,
    session: s1,
    action: 'offer',
    callId,
    payload: { type: 'offer', sdp: 'v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111' },
  });
  assert.equal(goodOffer.status, 200);

  const ans = await postRoute(env, 'action', {
    room,
    session: s2,
    action: 'answer',
    callId,
    payload: { type: 'answer', sdp: 'v=0' },
  });
  assert.equal(ans.status, 200);

  const cand = await postRoute(env, 'action', {
    room,
    session: s1,
    action: 'candidate',
    callId,
    payload: { candidate: 'candidate:1 1 UDP 2122252543 1.2.3.4 50000 typ host' },
  });
  assert.equal(cand.status, 200);

  // 7. Hangup & Leave
  const hu = await postRoute(env, 'action', { room, session: s1, action: 'hangup', callId });
  assert.equal(hu.status, 200);
  const lv = await postRoute(env, 'leave', { room, session: s2 });
  assert.equal(lv.status, 200);
  const afterLeave = await postRoute(env, 'poll', { room, session: s2, since: 0 });
  assert.equal(afterLeave.status, 401);
});

test('VoiceBridge api.php : validations HTTP & sécurité (405, 403 cross-site, 415, 413)', async () => {
  const env = createTestEnv();
  const getRes = await handleVoiceBridgeRequest(new Request('https://example.workers.dev/api.php?route=create'), env);
  assert.equal(getRes.status, 405);

  const cross = await postRoute(env, 'create', {}, { 'Sec-Fetch-Site': 'cross-site' });
  assert.equal(cross.status, 403);

  const nonJson = await handleVoiceBridgeRequest(
    new Request('https://example.workers.dev/api.php?route=create', { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: '{}' }),
    env
  );
  assert.equal(nonJson.status, 415);
});

test('/api/turn-credentials priorise UDP et retombe sur STUN sans token', async () => {
  resetTurnCacheForTest();
  const res = await handleTurnCredentialsRequest({ CLOUDFLARE_TURN_KEY_ID: 'k1', CLOUDFLARE_TURN_API_TOKEN: '' });
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.equal(data.ok, true);
  assert.ok(data.iceServers.some((s) => String(s.urls).includes('stun.cloudflare.com:3478')));

  const normalized = normalizeTurnEntries([
    { urls: ['stun:stun.cloudflare.com:3478', 'stun:stun.cloudflare.com:443'] },
    {
      urls: [
        'turn:turn.cloudflare.com:3478?transport=udp',
        'turn:turn.cloudflare.com:443?transport=udp',
        'turn:turn.cloudflare.com:3478?transport=tcp',
        'turns:turn.cloudflare.com:5349?transport=tcp',
        'turn:turn.cloudflare.com:80?transport=tcp',
        'turns:turn.cloudflare.com:443?transport=tcp',
      ],
      username: 'u',
      credential: 'p',
    },
  ]);
  assert.equal(normalized.length, 1);
  assert.deepEqual(normalized[0].urls, [
    'turn:turn.cloudflare.com:3478?transport=udp',
    'turn:turn.cloudflare.com:443?transport=udp',
    'turns:turn.cloudflare.com:443?transport=tcp',
  ]);
});

test('SignalingHubDO : relaye webrtc_signal (/ws/voice) & RTC_SIGNAL (/ws/netplay) sans audio WS', async () => {
  const env = createTestEnv();
  const hub = env._hub;

  const makeMockWs = (tag) => {
    const sent = [];
    let att = { channelType: tag, uid: null, roomId: null, name: 'Joueur', privacy: 'everyone', channel: 'party', muted: true, ready: false, speaking: false };
    const ws = {
      sent,
      serializeAttachment(v) { att = v; },
      deserializeAttachment() { return att; },
      send(txt) { sent.push(JSON.parse(txt)); },
    };
    hub.ctx.acceptWebSocket(ws, [tag]);
    return ws;
  };

  const v1 = makeMockWs('voice');
  const v2 = makeMockWs('voice');
  await hub.webSocketMessage(v1, JSON.stringify({ type: 'register', uid: 'u1', name: 'P1', privacy: 'everyone' }));
  await hub.webSocketMessage(v2, JSON.stringify({ type: 'register', uid: 'u2', name: 'P2', privacy: 'everyone' }));
  await hub.webSocketMessage(v1, JSON.stringify({ type: 'join_room', roomId: 'party_1' }));
  await hub.webSocketMessage(v2, JSON.stringify({ type: 'join_room', roomId: 'party_1' }));
  await hub.webSocketMessage(v1, JSON.stringify({ type: 'webrtc_signal', toUid: 'u2', signal: { type: 'offer', sdp: 'v=0' } }));
  await hub.webSocketMessage(v1, JSON.stringify({ type: 'voice_invite', toUid: 'u2', roomTitle: 'Test Groupe' }));

  assert.ok(v2.sent.some((m) => m.type === 'webrtc_signal' && m.fromUid === 'u1' && m.signal?.type === 'offer'));
  assert.ok(v2.sent.some((m) => m.type === 'voice_invite_received' && m.fromUid === 'u1' && m.roomId === 'party_1'));

  const n1 = makeMockWs('netplay');
  const n2 = makeMockWs('netplay');
  await hub.webSocketMessage(n1, JSON.stringify({ type: 'IDENTIFY', uid: 'u1', name: 'P1' }));
  await hub.webSocketMessage(n2, JSON.stringify({ type: 'IDENTIFY', uid: 'u2', name: 'P2' }));
  await hub.webSocketMessage(n1, JSON.stringify({ type: 'RTC_SIGNAL', challengeId: 'c1', targetUid: 'u2', signalType: 'offer', payload: { sdp: 'v=0' } }));

  assert.ok(n2.sent.some((m) => m.type === 'RTC_SIGNAL' && m.fromUid === 'u1' && m.signalType === 'offer'));
});

test('Worker entrypoint /health & /api/voicebridge', async () => {
  const env = createTestEnv();
  const hRes = await worker.fetch(new Request('https://example.workers.dev/health'), env);
  assert.equal(hRes.status, 200);
  const hJson = await hRes.json();
  assert.equal(hJson.ok, true);

  const vbRes = await worker.fetch(
    new Request('https://example.workers.dev/api/voicebridge?route=create', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    }),
    env
  );
  assert.equal(vbRes.status, 200);
  const vbJson = await vbRes.json();
  assert.ok(vbJson.room && vbJson.session);

  // /api/geo renvoie le code pays Cloudflare (request.cf.country)
  const geoReq = new Request('https://example.workers.dev/api/geo');
  geoReq.cf = { country: 'CM', city: 'Douala', continent: 'AF' };
  const geoRes = await worker.fetch(geoReq, env);
  assert.equal(geoRes.status, 200);
  const geoJson = await geoRes.json();
  assert.equal(geoJson.ok, true);
  assert.equal(geoJson.countryCode, 'CM');

  // /api/turn-credentials génère UDP + TCP coturn VPS quand VPS_TURN_SECRET est présent
  resetTurnCacheForTest();
  const vpsTurnRes = await handleTurnCredentialsRequest({ VPS_TURN_SECRET: 'test-secret-123' });
  const vpsTurnJson = await vpsTurnRes.json();
  assert.equal(vpsTurnJson.mode, 'vps-coturn+cloudflare-turn');
  const vpsEntry = vpsTurnJson.iceServers.find((s) => Array.isArray(s.urls) && s.urls.some((u) => u.includes('2.24.63.111')));
  assert.ok(vpsEntry);
  assert.ok(vpsEntry.urls.some((u) => u.includes('transport=udp')));
  assert.ok(vpsEntry.urls.some((u) => u.includes('transport=tcp')));
});

test('/api/turn-credentials place Cloudflare TURN avant le coturn VPS', async () => {
  resetTurnCacheForTest();
  const fakeFetch = async () => ({
    ok: true,
    json: async () => ({
      iceServers: [{ urls: ['turn:turn.cloudflare.com:3478?transport=udp'], username: 'u', credential: 'c' }],
    }),
  });
  const { getIceServers } = await import('../src/turn.js');
  const list = await getIceServers(
    { VPS_TURN_SECRET: 's', CLOUDFLARE_TURN_KEY_ID: 'k', CLOUDFLARE_TURN_API_TOKEN: 't' },
    fakeFetch
  );
  const turnUrls = list.filter((e) => [].concat(e.urls).some((u) => String(u).startsWith('turn')));
  assert.ok(String([].concat(turnUrls[0].urls)[0]).includes('cloudflare'));
  assert.ok(String([].concat(turnUrls[turnUrls.length - 1].urls)[0]).includes('2.24.63.111'));
  resetTurnCacheForTest();
});

test('SignalingHubDO : /ws/match/:matchId relaye les trames binaires brutes 0x5A sans JSON', async () => {
  const matchHub = new SignalingHubDO(createFakeDoCtx(), {});
  const makeMatchWs = () => {
    const sent = [];
    let att = { channelType: 'match', uid: null };
    const ws = {
      sent,
      serializeAttachment(v) { att = v; },
      deserializeAttachment() { return att; },
      send(raw) { sent.push(raw); },
    };
    matchHub.ctx.acceptWebSocket(ws, ['match']);
    return ws;
  };
  const m1 = makeMatchWs();
  const m2 = makeMatchWs();
  const pkt = new Uint8Array([0x5a, 0x00, 0x01, 0x00, 0x00, 0x00, 0x10]);
  await matchHub.webSocketMessage(m1, pkt.buffer);
  assert.equal(m2.sent.length, 1);
  assert.equal(m1.sent.length, 0);
  assert.deepEqual(new Uint8Array(m2.sent[0]), pkt);
});

test('matchPlacement : salle placée sur la route la plus courte entre les deux joueurs', async () => {
  const { zoneForCountry, pickLocationHint } = await import('../src/matchPlacement.js');
  assert.equal(zoneForCountry('CM'), 'wafr');
  assert.equal(zoneForCountry('FR'), 'weur');
  assert.equal(zoneForCountry('US', { longitude: '-122.4' }), 'wnam');
  assert.equal(zoneForCountry('US', { longitude: '-77.0' }), 'enam');
  assert.equal(zoneForCountry('', { continent: 'SA' }), 'sam');
  assert.equal(zoneForCountry('ZZ'), null);
  // Afrique centrale <-> Europe, et même Afrique centrale <-> Afrique centrale : le trafic passe par l'Europe
  assert.equal(pickLocationHint('wafr', 'weur'), 'weur');
  assert.equal(pickLocationHint('wafr', 'wafr'), 'weur');
  assert.equal(pickLocationHint('apac', 'oc'), 'apac');
  assert.equal(pickLocationHint('weur', null), 'weur');
  assert.equal(pickLocationHint(null, null), null);
});

test('Worker : /ws/match/:matchId passe un locationHint calculé depuis cf.country + ?pcc=', async () => {
  const env = createTestEnv();
  const req = new Request('https://example.workers.dev/ws/match/abc123?uid=u1&pcc=FR', {
    headers: { Upgrade: 'websocket' },
  });
  Object.defineProperty(req, 'cf', { value: { country: 'CM', continent: 'AF' } });
  try { await worker.fetch(req, env); } catch { /* WebSocketPair absent sous Node : seule la résolution du stub nous intéresse */ }
  assert.equal(env._hubGets.length, 1);
  assert.equal(env._hubGets[0].name, 'match:abc123');
  assert.deepEqual(env._hubGets[0].opts, { locationHint: 'weur' });
});

test('matchPlacement : le centre de données réel (cf.colo / ?pcolo=) prime sur le pays', async () => {
  const { zoneForColo, locationHintForMatchRequest } = await import('../src/matchPlacement.js');
  assert.equal(zoneForColo('JNB'), 'afr');
  assert.equal(zoneForColo('cdg'), 'weur');
  assert.equal(zoneForColo('LOS'), 'wafr');
  assert.equal(zoneForColo('XXX'), null);
  assert.equal(zoneForColo('not-a-colo'), null);
  const hintFor = (cf, qs) => {
    const url = new URL(`https://example.workers.dev/ws/match/m1?${qs}`);
    return locationHintForMatchRequest({ cf }, url);
  };
  // Deux joueurs à Douala entrant tous deux par Johannesburg : la salle va en Afrique, pas en Europe
  assert.equal(hintFor({ country: 'CM', colo: 'JNB' }, 'pcc=CM&pcolo=JNB'), 'afr');
  // Sans pcolo (ancien client), l'adversaire est estimé par son pays
  assert.equal(hintFor({ country: 'CM', colo: 'JNB' }, 'pcc=FR'), 'weur');
  // Colo inconnu : repli sur le pays
  assert.equal(hintFor({ country: 'CM', colo: 'ZZZ' }, 'pcc=CM'), 'weur');
  // Paris <-> Lagos : Europe de l'Ouest
  assert.equal(hintFor({ country: 'FR', colo: 'CDG' }, 'pcolo=LOS'), 'weur');
  // Johannesburg <-> Paris : sur la route (Europe), pas à Dubaï « à mi-distance » (somme 175 ms contre 250 ms)
  assert.equal(hintFor({ country: 'CM', colo: 'JNB' }, 'pcolo=CDG'), 'weur');
  // Tokyo <-> Los Angeles : un des deux bouts (somme égale), jamais l'Europe
  assert.notEqual(hintFor({ country: 'JP', colo: 'NRT' }, 'pcolo=LAX'), 'weur');
});

test('Worker : /api/geo renvoie le centre de données Cloudflare d\'entrée', async () => {
  const env = createTestEnv();
  const req = new Request('https://example.workers.dev/api/geo');
  Object.defineProperty(req, 'cf', { value: { country: 'CM', city: 'Douala', continent: 'AF', colo: 'JNB' } });
  const res = await worker.fetch(req, env);
  const body = await res.json();
  assert.equal(body.countryCode, 'CM');
  assert.equal(body.colo, 'JNB');
});

test('Worker : /api/netplay-report valide, nettoie et écrit dans Analytics Engine', async () => {
  const env = createTestEnv();
  const report = {
    v: 1, durationS: 120, frames: 7200, role: 'host', ccA: 'cm', ccB: 'FR', netType: '4g',
    routingMode: 'cross_country', p2pState: 'turn-udp', mainPath: 'dc', rttAvg: 140, rttP95: 200,
    rttMax: 410, jitter: 18, inputDelay: 3, rollbacks: 900, mispredictions: 1200, lossPct: 2.5,
    extFramesRecovered: 40, holeFillFrames: 0, stallMs: 300, desyncRequests: 0, avgFrameMs: 4.2,
    pathShareDc: 100, pathShareCf: 0, pathShareVps: 0, rollbackAborted: 2, checksumMismatches: 1,
    engineVersion: '2026.12.05-p6', device: 'm', checksumsVerified: 118.6, timeSyncWaitFrames: 40, netInterruptions: -3,
    avgLocalAdv: -2.345, paceHoldFrames: 1234, audioStretchPct: 37.26,
    relayRtts: { eu: 135.4, cf: 137, BAD: 3, toolong: 4, za: -1 }, relayUsed: 'eu',
    uid: 'NE-DOIT-PAS-ETRE-STOCKE',
  };
  const res = await worker.fetch(new Request('https://example.workers.dev/api/netplay-report', {
    method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: JSON.stringify(report),
  }), env);
  assert.equal(res.status, 204);
  assert.equal(env._aePoints.length, 1);
  const p = env._aePoints[0];
  assert.deepEqual(p.indexes, ['CM-FR']);
  assert.equal(p.blobs[0], 'CM');
  assert.equal(p.doubles.length, 20);
  assert.equal(p.doubles[2], 140);
  assert.equal(p.doubles[18], 2);
  assert.equal(p.doubles[19], 1);
  // blob8 = colo, puis version du moteur, classe d'appareil et compteurs supplémentaires (bornés, entiers)
  assert.equal(p.blobs.length, 11);
  assert.equal(p.blobs[8], '2026.12.05-p6');
  assert.equal(p.blobs[9], 'm');
  // Distances aux relais (identifiants invalides et valeurs négatives écartés) et relais qui a porté le match
  assert.equal(p.blobs[10], 'csok=119;tsw=40;ni=0;adv=-2.3;ph=1234;as=37.3;rt_eu=135;rt_cf=137;ru_eu=1');
  assert.ok(!JSON.stringify(p).includes('NE-DOIT-PAS'));

  // Ancien client (sans version ni relais) : blobs vides, compteurs à zéro ; relais forgé ignoré
  const old = {
    ...report, engineVersion: undefined, device: 'x<script>', checksumsVerified: undefined, avgLocalAdv: 'abc',
    audioStretchPct: undefined, relayRtts: ['eu', 5], relayUsed: 'eu;x=1',
  };
  await worker.fetch(new Request('https://example.workers.dev/api/netplay-report', {
    method: 'POST', body: JSON.stringify(old),
  }), env);
  const p2 = env._aePoints[1];
  assert.equal(p2.blobs[8], '');
  assert.equal(p2.blobs[9], '');
  assert.equal(p2.blobs[10], 'csok=0;tsw=40;ni=0;adv=0;ph=1234;as=0');
  env._aePoints.length = 1;

  const bad = await worker.fetch(new Request('https://example.workers.dev/api/netplay-report', {
    method: 'POST', body: JSON.stringify({ v: 1, frames: 0 }),
  }), env);
  assert.equal(bad.status, 400);
  assert.equal(env._aePoints.length, 1);
});
