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

  // Failover < 250 ms si cf-match devient silencieux en réception -> bascule sur vps-ws (< dc)
  arbiter.recordRx('cf-match', now);
  arbiter.recordTx('cf-match', now + 260);
  assert.equal(arbiter.selectPath(now + 300), 'vps-ws');

  // Retour sur dc si le DataChannel congestionne vps-ws
  arbiter.setPathStatus('vps-ws', { open: true, buffered: 32000 });
  arbiter.recordRx('dc', now + 350);
  assert.equal(arbiter.selectPath(now + 350), 'dc');
});
