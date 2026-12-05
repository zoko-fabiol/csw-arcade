// Tests des relais du mode « VPS » (phase 5), côté serveur et côté client : node --test tests/netplay/relais.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { sanitizeRelays, buildVpsIceServers, loadRelays } from '../../src/server/netplayRelays.js';
import {
  registerRelays,
  relayIdOfIp,
  relayIdOfEntry,
  orderTurnServersByRtt,
  hostOfIceUrl,
} from '../../src/services/netplayRelays.js';
import { keepVpsIceServersOnly } from '../../src/services/netplayTransportMode.js';

test('liste des relais : identifiants, adresses et doublons invalides écartés, 6 au plus', () => {
  const r = sanitizeRelays([
    { id: 'eu', ip: '2.24.63.111', name: 'Europe' },
    { id: 'ZA', ip: '203.0.113.7', name: 'Le Cap <script>' },
    { id: 'eu', ip: '198.51.100.1' }, // id déjà pris
    { id: 'ng', ip: '2.24.63.111' }, // adresse déjà prise
    { id: 'toolong', ip: '198.51.100.2' },
    { id: 'ci', ip: '300.1.1.1' },
    { id: 'gh', ip: 'relais.example.com' },
    { id: 'sn', ip: '198.51.100.3' },
  ]);
  assert.deepEqual(r.map((x) => x.id), ['eu', 'za', 'sn']);
  assert.equal(r[1].name, 'Le Cap script');
  assert.equal(sanitizeRelays('pas une liste').length, 0);
  const many = Array.from({ length: 9 }, (_, i) => ({ id: `r${String.fromCharCode(97 + i)}`, ip: `198.51.100.${10 + i}` }));
  assert.equal(sanitizeRelays(many).length, 6);
});

test('serveurs ICE : STUN + TURN UDP/TCP par relais, même identifiant HMAC pour tous', () => {
  const relays = [{ id: 'eu', ip: '2.24.63.111', name: 'Europe' }, { id: 'za', ip: '203.0.113.7', name: 'Le Cap' }];
  const now = Date.UTC(2026, 11, 5);
  const ice = buildVpsIceServers(relays, 'secret-de-test', { now });
  const turns = ice.filter((e) => e.username);
  assert.equal(turns.length, 2);
  assert.deepEqual(turns.map((e) => e.relayId), ['eu', 'za']);
  assert.deepEqual(turns[1].urls, ['turn:203.0.113.7:3478?transport=udp', 'turn:203.0.113.7:3478?transport=tcp']);
  // Identifiant éphémère coturn « use-auth-secret » : expiration:nom, mot de passe = HMAC-SHA1(secret, nom) en base64
  const expected = crypto.createHmac('sha1', 'secret-de-test').update(turns[0].username).digest('base64');
  assert.equal(turns[0].credential, expected);
  assert.equal(turns[1].credential, expected);
  assert.equal(turns[0].username, `${now / 1000 + 86400}:cswplayer`);
  assert.deepEqual(ice.filter((e) => !e.username).map((e) => e.urls), ['stun:2.24.63.111:3478', 'stun:203.0.113.7:3478', 'stun:stun.l.google.com:19302']);
  // Sans secret : STUN seul
  assert.equal(buildVpsIceServers(relays, '').filter((e) => e.username).length, 0);
});

test('fichier de relais : lu s’il est valide, sinon le seul relais du VPS', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'csw-relais-'));
  const file = path.join(dir, 'relays.json');
  fs.writeFileSync(file, JSON.stringify([{ id: 'eu', ip: '2.24.63.111' }, { id: 'za', ip: '203.0.113.7', name: 'Le Cap' }]));
  assert.deepEqual(loadRelays({ file, now: 1 }).map((r) => r.id), ['eu', 'za']);
  fs.writeFileSync(file, '{cassé');
  assert.deepEqual(loadRelays({ file, now: 1 + 61_000, env: {} }), [{ id: 'eu', ip: '2.24.63.111', name: 'Europe' }]);
  assert.deepEqual(loadRelays({ file: path.join(dir, 'absent.json'), env: { TURN_PUBLIC_IP: '198.51.100.9' } }), [
    { id: 'eu', ip: '198.51.100.9', name: 'Europe' },
  ]);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('client : nos relais reconnus par leur marque ou leur adresse, Cloudflare écarté en mode VPS', () => {
  const ice = buildVpsIceServers([{ id: 'eu', ip: '2.24.63.111' }, { id: 'za', ip: '203.0.113.7' }], 's');
  registerRelays(ice);
  assert.equal(relayIdOfIp('203.0.113.7'), 'za');
  assert.equal(relayIdOfIp('2.24.63.111'), 'eu');
  assert.equal(relayIdOfIp('198.51.100.200'), '');
  assert.equal(hostOfIceUrl('turn:203.0.113.7:3478?transport=udp'), '203.0.113.7');
  // Ancien cache sans marque : reconnu par l'adresse
  assert.equal(relayIdOfEntry({ urls: ['turn:203.0.113.7:3478?transport=udp'], username: 'u', credential: 'c' }), 'za');
  const cf = { urls: ['turn:turn.cloudflare.com:3478?transport=udp'], username: 'u', credential: 'c' };
  const kept = keepVpsIceServersOnly([...ice, cf, { urls: 'stun:stun.cloudflare.com:3478' }]);
  assert.ok(!kept.includes(cf));
  assert.equal(kept.filter((e) => e.username).length, 2);
  assert.ok(kept.some((e) => e.urls === 'stun:stun.cloudflare.com:3478'));
});

test('client : relais rangés du plus proche au plus lointain, ordre inchangé sans mesure', () => {
  const ice = buildVpsIceServers([{ id: 'eu', ip: '2.24.63.111' }, { id: 'za', ip: '203.0.113.7' }, { id: 'ng', ip: '198.51.100.7' }], 's');
  const turns = ice.filter((e) => e.username);
  assert.deepEqual(orderTurnServersByRtt(turns, { eu: 135, za: 87, ng: 124, cf: 60 }).map((e) => e.relayId), ['za', 'ng', 'eu']);
  // Relais non mesuré (injoignable) : en dernier
  assert.deepEqual(orderTurnServersByRtt(turns, { eu: 135, ng: 124 }).map((e) => e.relayId), ['ng', 'eu', 'za']);
  assert.deepEqual(orderTurnServersByRtt(turns, null).map((e) => e.relayId), ['eu', 'za', 'ng']);
  assert.notEqual(orderTurnServersByRtt(turns, null), turns); // copie, la liste d'origine n'est pas modifiée
});
