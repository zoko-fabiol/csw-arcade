import test from 'node:test';
import assert from 'node:assert/strict';
import {
  classifyIceRouting,
  getRelayDelayForCandidate,
  PathArbiter,
} from '../src/services/netplayPathArbiter.js';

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
  arbiter.setPathStatus('cf-match', { open: true, buffered: 0 });
  arbiter.setPathStatus('vps-ws', { open: true, buffered: 0 });

  // P2P Direct prioritaire même si CF Edge semble plus bas ponctuellement
  arbiter.setDirectP2P(true);
  arbiter.recordRtt('dc', 55, now);
  arbiter.recordRtt('cf-match', 45, now);
  assert.equal(arbiter.selectPath(now), 'dc');

  // En mode relais (double CGNAT), choisit le chemin le plus rapide (CF Match Edge vs VPS vs TURN)
  arbiter.setDirectP2P(false);
  arbiter.recordRtt('dc', 260, now);
  arbiter.recordRtt('dc', 260, now + 10);
  arbiter.recordRtt('cf-match', 120, now);
  arbiter.recordRtt('vps-ws', 180, now);
  assert.equal(arbiter.selectPath(now + 20), 'cf-match');

  // Hystérésis : écart < 15 ms ne fait pas osciller sur vps-ws
  arbiter.recordRtt('vps-ws', 112, now + 100);
  assert.equal(arbiter.selectPath(now + 100), 'cf-match');

  // Failover < 250 ms si cf-match (sur lequel l'adversaire diffusait ses inputs) devient silencieux -> vps-ws (< dc)
  arbiter.recordRx('cf-match', now - 50);
  arbiter.recordRx('cf-match', now);
  arbiter.recordTx('cf-match', now + 260);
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
  arbiter.setPathStatus('cf-match', { open: true });
  arbiter.recordRtt('dc', 300, t0);
  arbiter.recordRtt('cf-match', 200, t0);
  assert.equal(arbiter.selectPath(t0), 'cf-match');
  // Seuls nos PONG reviennent sur cf-match (toutes les 500 ms) : 400 ms sans RX n'est PAS une coupure
  arbiter.recordRx('cf-match', t0);
  arbiter.recordTx('cf-match', t0 + 390);
  assert.equal(arbiter.selectPath(t0 + 400), 'cf-match');
  // … mais 1,7 s sans aucun PONG en est une
  arbiter.recordTx('cf-match', t0 + 1690);
  arbiter.recordRtt('dc', 300, t0 + 1690);
  assert.equal(arbiter.selectPath(t0 + 1700), 'dc');
});

test('PathArbiter : temps minimal sur une voie et marge de 20 % avant de rebasculer pour le RTT', () => {
  const arbiter = new PathArbiter();
  const t0 = 90000;
  arbiter.setPathStatus('dc', { open: true });
  arbiter.setPathStatus('cf-match', { open: true });
  arbiter.recordRtt('dc', 400, t0);
  arbiter.recordRtt('cf-match', 250, t0);
  assert.equal(arbiter.selectPath(t0), 'cf-match');
  // dc devient bien meilleur mais on vient de basculer : on reste (anti-oscillation)
  for (let i = 0; i < 6; i++) arbiter.recordRtt('dc', 120, t0 + 100);
  assert.equal(arbiter.selectPath(t0 + 1000), 'cf-match');
  // Après le temps minimal, un gain net (> 20 %) fait basculer
  arbiter.recordRtt('cf-match', 250, t0 + 3500);
  arbiter.recordRtt('dc', 120, t0 + 3500);
  assert.equal(arbiter.selectPath(t0 + 3500), 'dc');
  // Un gain faible (< 20 %) ne fait pas rebasculer, même après le temps minimal
  for (let i = 0; i < 8; i++) arbiter.recordRtt('cf-match', 105, t0 + 7000);
  arbiter.recordRtt('dc', 120, t0 + 7000);
  assert.equal(arbiter.selectPath(t0 + 7000), 'dc');
});
