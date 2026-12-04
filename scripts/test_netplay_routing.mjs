import test from 'node:test';
import assert from 'node:assert/strict';
import {
  classifyIceRouting,
  getRelayDelayForCandidate,
  PathArbiter,
} from '../src/services/netplayPathArbiter.js';
import {
  describeNetplayRoute,
  keepVpsIceServersOnly,
  pickProbeTurnServers,
} from '../src/services/netplayTransportMode.js';

const ICE_MIX = [
  { urls: 'stun:stun.cloudflare.com:3478' },
  { urls: ['turn:turn.cloudflare.com:3478?transport=udp'], username: 'cf', credential: 'x' },
  { urls: ['turn:2.24.63.111:3478?transport=udp', 'turn:2.24.63.111:3478?transport=tcp'], username: 'v', credential: 'y' },
];

test('Mode VPS : aucun relais TURN Cloudflare dans les serveurs ICE (match et sonde du salon)', () => {
  const kept = keepVpsIceServersOnly(ICE_MIX);
  assert.equal(kept.length, 2);
  assert.ok(kept.some((e) => String(e.urls).startsWith('stun:')));
  assert.ok(!JSON.stringify(kept).includes('turn.cloudflare.com'));
  assert.ok(JSON.stringify(kept).includes('turn:2.24.63.111'));

  assert.deepEqual(pickProbeTurnServers(ICE_MIX, true).map((e) => e.username), ['v']);
  assert.deepEqual(pickProbeTurnServers(ICE_MIX, false).map((e) => e.username), ['cf']);
});

test('Badge 2P en mode VPS : uniquement « P2P » ou « VPS »', () => {
  const vps = (s) => describeNetplayRoute({ transportMode: 'vps', ...s }).short;
  assert.equal(vps({ activePath: 'dc', p2pState: 'p2p-direct' }), 'P2P');
  assert.equal(vps({ activePath: 'dc', p2pState: 'turn-vps' }), 'VPS');
  assert.equal(vps({ activePath: 'dc', p2pState: 'turn-tcp' }), 'VPS');
  assert.equal(vps({ activePath: 'match', p2pState: 'match-bin' }), 'VPS');
  assert.equal(vps({ activePath: 'vps-ws', p2pState: 'edge-relay' }), 'VPS');
  assert.equal(vps({ activePath: 'dc', p2pState: 'connecting' }), '');
  // Le mode Cloudflare garde ses anciens libellés pour comparer
  const cf = (s) => describeNetplayRoute({ transportMode: 'cloudflare', ...s }).short;
  assert.equal(cf({ activePath: 'match', p2pState: 'match-bin' }), 'CF-EDGE');
  assert.equal(cf({ activePath: 'dc', p2pState: 'turn-udp' }), 'TURN-CF');
});

test('classifyIceRouting : même pays priorise WebRTC direct, intercontinental libère TURN immédiatement', () => {
  const sameCountry = classifyIceRouting({ countryCodeA: 'cm', countryCodeB: 'CM' });
  assert.equal(sameCountry.routingMode, 'same_country');
  assert.equal(sameCountry.sameCountry, true);
  assert.equal(sameCountry.useStunOnlyPhase1, true);
  assert.equal(sameCountry.phase1TimeoutMs, 3200);

  const cross = classifyIceRouting({ countryCodeA: 'CM', countryCodeB: 'CA' });
  assert.equal(cross.routingMode, 'cross_country');
  assert.equal(cross.sameCountry, false);
  assert.equal(cross.useStunOnlyPhase1, false);
  assert.equal(cross.vpsRelayHoldMs, 0);
  assert.equal(cross.cfRelayHoldMs, 0);

  const forced = classifyIceRouting({ countryCodeA: 'FR', countryCodeB: 'FR', forceRelay: true });
  assert.equal(forced.vpsRelayHoldMs, 0);
  assert.equal(forced.cfRelayHoldMs, 0);
});

test('getRelayDelayForCandidate : srflx/host immédiats, VPS puis Cloudflare en même pays', () => {
  const sc = classifyIceRouting({ countryCodeA: 'CM', countryCodeB: 'CM' });
  assert.equal(getRelayDelayForCandidate('candidate:1 1 UDP 2122252543 192.168.1.2 50000 typ host', '', sc), 0);
  assert.equal(getRelayDelayForCandidate('candidate:2 1 UDP 1686052863 41.202.1.2 50000 typ srflx', '', sc), 0);
  assert.equal(getRelayDelayForCandidate('candidate:3 1 UDP 41885695 2.24.63.111 49152 typ relay', '', sc), 1400);
  assert.equal(getRelayDelayForCandidate('candidate:4 1 UDP 41885695 162.159.1.2 49152 typ relay', '', sc), 2600);
});

test('PathArbiter : P2P Direct verrouille dc, bascule auto Cloudflare Edge <-> VPS <-> TURN sans flood', () => {
  const arbiter = new PathArbiter({ hysteresisMs: 15, staleMs: 4500, rxSilenceFailoverMs: 250 });
  const now = 10000;
  arbiter.setPathStatus('dc', { open: true, buffered: 0 });
  arbiter.setPathStatus('match', { open: true, buffered: 0 });
  arbiter.setPathStatus('vps-ws', { open: true, buffered: 0 });

  // P2P Direct prioritaire même si CF Edge semble plus bas ponctuellement
  arbiter.setDirectP2P(true);
  arbiter.recordRtt('dc', 55, now);
  arbiter.recordRtt('match', 45, now);
  assert.equal(arbiter.selectPath(now), 'dc');

  // En mode relais (double CGNAT), choisit le chemin le plus rapide (CF Match Edge vs VPS vs TURN)
  arbiter.setDirectP2P(false);
  arbiter.recordRtt('dc', 260, now);
  arbiter.recordRtt('dc', 260, now + 10);
  arbiter.recordRtt('match', 120, now);
  arbiter.recordRtt('vps-ws', 180, now);
  assert.equal(arbiter.selectPath(now + 20), 'match');

  // Hystérésis : écart < 15 ms ne fait pas osciller sur vps-ws
  arbiter.recordRtt('vps-ws', 112, now + 100);
  assert.equal(arbiter.selectPath(now + 100), 'match');

  // Failover < 250 ms si match (sur lequel l'adversaire diffusait ses inputs) devient silencieux -> vps-ws (< dc)
  arbiter.recordRx('match', now - 50);
  arbiter.recordRx('match', now);
  arbiter.recordTx('match', now + 260);
  assert.equal(arbiter.selectPath(now + 300), 'vps-ws');

  // Retour sur dc si le DataChannel congestionne vps-ws
  arbiter.setPathStatus('vps-ws', { open: true, buffered: 32000 });
  arbiter.recordRx('dc', now + 350);
  assert.equal(arbiter.selectPath(now + 350), 'dc');
});

test("PathArbiter : pas d'oscillation quand l'adversaire n'envoie que des PONG sur la voie active", () => {
  const arbiter = new PathArbiter();
  const t0 = 50000;
  arbiter.setPathStatus('dc', { open: true });
  arbiter.setPathStatus('match', { open: true });
  arbiter.recordRtt('dc', 300, t0);
  arbiter.recordRtt('match', 200, t0);
  assert.equal(arbiter.selectPath(t0), 'match');
  // Seuls nos PONG reviennent sur match (toutes les 500 ms) : 400 ms sans RX n'est PAS une coupure
  arbiter.recordRx('match', t0);
  arbiter.recordTx('match', t0 + 390);
  assert.equal(arbiter.selectPath(t0 + 400), 'match');
  // … mais 1,7 s sans aucun PONG en est une
  arbiter.recordTx('match', t0 + 1690);
  arbiter.recordRtt('dc', 300, t0 + 1690);
  assert.equal(arbiter.selectPath(t0 + 1700), 'dc');
});

test('PathArbiter : temps minimal sur une voie et marge de 20 % avant de rebasculer pour le RTT', () => {
  const arbiter = new PathArbiter();
  const t0 = 90000;
  arbiter.setPathStatus('dc', { open: true });
  arbiter.setPathStatus('match', { open: true });
  arbiter.recordRtt('dc', 400, t0);
  arbiter.recordRtt('match', 250, t0);
  assert.equal(arbiter.selectPath(t0), 'match');
  // dc devient bien meilleur mais on vient de basculer : on reste (anti-oscillation)
  for (let i = 0; i < 6; i++) arbiter.recordRtt('dc', 120, t0 + 100);
  assert.equal(arbiter.selectPath(t0 + 1000), 'match');
  // Après le temps minimal, un gain net (> 20 %) fait basculer
  arbiter.recordRtt('match', 250, t0 + 3500);
  arbiter.recordRtt('dc', 120, t0 + 3500);
  assert.equal(arbiter.selectPath(t0 + 3500), 'dc');
  // Un gain faible (< 20 %) ne fait pas rebasculer, même après le temps minimal
  for (let i = 0; i < 8; i++) arbiter.recordRtt('match', 105, t0 + 7000);
  arbiter.recordRtt('dc', 120, t0 + 7000);
  assert.equal(arbiter.selectPath(t0 + 7000), 'dc');
});

test('PathArbiter mode VPS : ordre fixe dc > match > vps-ws, sans course au RTT', () => {
  const arbiter = new PathArbiter({ priorityMode: true });
  const t0 = 200000;
  // Avant l'ouverture du DataChannel : la salle de match du VPS
  arbiter.setPathStatus('match', { open: true });
  arbiter.setPathStatus('vps-ws', { open: true });
  arbiter.recordRtt('vps-ws', 90, t0);
  arbiter.recordRtt('match', 160, t0);
  assert.equal(arbiter.selectPath(t0), 'match');

  // DataChannel ouvert mais encore muet : on ne quitte pas une voie qui marche pour une voie qui n'a rien reçu
  arbiter.setPathStatus('dc', { open: true });
  arbiter.recordRx('match', t0 + 3500);
  assert.equal(arbiter.selectPath(t0 + 3500), 'match');

  // dc répond (PONG des sondes) et le temps minimal est écoulé : retour sur dc même si son RTT est plus haut
  arbiter.recordRtt('dc', 240, t0 + 3600);
  arbiter.recordRx('dc', t0 + 3600);
  assert.equal(arbiter.selectPath(t0 + 3600), 'dc');

  // Sur dc, une voie plus rapide ne fait jamais quitter dc tant qu'il répond
  for (let i = 0; i < 6; i++) arbiter.recordRtt('match', 80, t0 + 9000);
  arbiter.recordRx('dc', t0 + 9000);
  assert.equal(arbiter.selectPath(t0 + 9000), 'dc');
});

test('PathArbiter mode VPS : bascule seulement sur une vraie coupure, puis retour après le temps minimal', () => {
  const arbiter = new PathArbiter({ priorityMode: true });
  const t0 = 300000;
  arbiter.setPathStatus('dc', { open: true });
  arbiter.setPathStatus('match', { open: true });
  arbiter.recordRx('dc', t0);
  arbiter.recordRx('match', t0);
  assert.equal(arbiter.selectPath(t0), 'dc');

  // L'adversaire diffuse sur dc puis plus rien depuis 300 ms alors qu'on envoie : coupure -> salle de match
  arbiter.recordRx('dc', t0 + 16);
  arbiter.recordRx('match', t0 + 200);
  arbiter.recordTx('dc', t0 + 300);
  assert.equal(arbiter.selectPath(t0 + 320), 'match');

  // dc revient 1 s plus tard : on attend le temps minimal (3 s) avant d'y retourner
  arbiter.recordRx('dc', t0 + 1300);
  arbiter.recordRx('match', t0 + 1300);
  assert.equal(arbiter.selectPath(t0 + 1300), 'match');
  arbiter.recordRx('dc', t0 + 3400);
  arbiter.recordRx('match', t0 + 3400);
  assert.equal(arbiter.selectPath(t0 + 3400), 'dc');

  // DataChannel fermé : salle de match immédiatement
  arbiter.setPathStatus('dc', { open: false });
  assert.equal(arbiter.selectPath(t0 + 3410), 'match');
});
