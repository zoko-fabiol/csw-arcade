/**
 * Routeur adaptatif par distance (même pays vs intercontinental) et arbitre de chemin anti-flood 4G/5G/Wi-Fi.
 * - SAME_COUNTRY : WebRTC P2P Direct UDP prioritaire (candidats relay retenus 1.4s / 2.6s), 0 doublon WS quand P2P direct actif.
 * - CROSS_COUNTRY : Cloudflare Global Anycast (TURN + /ws/match/:matchId binaire) et assistance VPS immédiats (hold 0ms).
 * - PathArbiter : élit un seul chemin actif pour le 60 Hz (supprime le triple flood 180 pkt/s sur 4G) avec bascule < 250 ms.
 */

export const VPS_TURN_IP = '2.24.63.111';

const PATH_ORDER = ['dc', 'cf-match', 'vps-ws'];

function normalizeCc(raw) {
  const clean = String(raw || '').trim().toUpperCase();
  if (clean === 'LAN') return 'LAN';
  return /^[A-Z]{2}$/.test(clean) ? clean : '';
}

export function classifyIceRouting({
  countryCodeA = '',
  countryCodeB = '',
  regionA = '',
  regionB = '',
  forceRelay = false,
} = {}) {
  const ccA = normalizeCc(countryCodeA) || normalizeCc(regionA);
  const ccB = normalizeCc(countryCodeB) || normalizeCc(regionB);
  const isLan = ccA === 'LAN' || ccB === 'LAN';
  const sameCountry = Boolean(ccA && ccB && ccA === ccB);
  const confirmedCrossCountry = Boolean(!isLan && ccA && ccB && ccA !== ccB);
  const routingMode = confirmedCrossCountry ? 'cross_country' : 'same_country';

  if (forceRelay) {
    return {
      routingMode,
      sameCountry: !confirmedCrossCountry,
      useStunOnlyPhase1: false,
      phase1TimeoutMs: 0,
      vpsRelayHoldMs: 0,
      cfRelayHoldMs: 0,
    };
  }
  if (!confirmedCrossCountry) {
    // Même pays (ou pays inconnu) : Phase 1 100 % STUN-ONLY (0 serveur TURN dans RTCPeerConnection)
    // pour empêcher Chromium de nominer local-relay avant la perforation NAT directe Wi-Fi <-> 4G !
    return {
      routingMode: 'same_country',
      sameCountry: true,
      useStunOnlyPhase1: true,
      phase1TimeoutMs: isLan ? 2000 : 3200,
      vpsRelayHoldMs: 1400,
      cfRelayHoldMs: 2600,
    };
  }
  // Pays différents confirmés : Cloudflare Global Anycast TURN + VPS Coturn immédiats (hold 0ms)
  return {
    routingMode: 'cross_country',
    sameCountry: false,
    useStunOnlyPhase1: false,
    phase1TimeoutMs: 0,
    vpsRelayHoldMs: 0,
    cfRelayHoldMs: 0,
  };
}

export function getRelayDelayForCandidate(candidateText = '', candidateUrl = '', routingConfig = {}, forceRelay = false) {
  if (forceRelay || !/ typ relay/.test(String(candidateText || ''))) return 0;
  const isVps = String(candidateText).includes(VPS_TURN_IP) || String(candidateUrl || '').includes(VPS_TURN_IP);
  return isVps ? Number(routingConfig.vpsRelayHoldMs ?? 1400) : Number(routingConfig.cfRelayHoldMs ?? 2600);
}

export class PathArbiter {
  constructor({ hysteresisMs = 15, staleMs = 4500, rxSilenceFailoverMs = 250, maxBufferedBytes = 16384 } = {}) {
    this.hysteresisMs = hysteresisMs;
    this.staleMs = staleMs;
    this.rxSilenceFailoverMs = rxSilenceFailoverMs;
    this.maxBufferedBytes = maxBufferedBytes;
    this.activePath = 'dc';
    this.isDirectP2P = false;
    this.lastActiveTxAt = 0;
    this.paths = {
      dc: { open: false, rttMs: null, lastRttAt: 0, lastRxAt: 0, buffered: 0, silentUntil: 0 },
      'cf-match': { open: false, rttMs: null, lastRttAt: 0, lastRxAt: 0, buffered: 0, silentUntil: 0 },
      'vps-ws': { open: false, rttMs: null, lastRttAt: 0, lastRxAt: 0, buffered: 0, silentUntil: 0 },
    };
  }

  setPathStatus(name, { open, buffered = 0 } = {}) {
    const p = this.paths[name];
    if (!p) return;
    if (typeof open === 'boolean') p.open = open;
    if (typeof buffered === 'number') p.buffered = buffered;
  }

  setDirectP2P(isDirect) {
    this.isDirectP2P = Boolean(isDirect);
  }

  recordRtt(name, rttMs, now = Date.now()) {
    const p = this.paths[name];
    if (!p || !Number.isFinite(rttMs) || rttMs <= 0) return;
    p.rttMs = p.rttMs == null ? rttMs : Math.round(p.rttMs * 0.65 + rttMs * 0.35);
    p.lastRttAt = now;
  }

  recordRx(name, now = Date.now()) {
    const p = this.paths[name];
    if (p) {
      p.lastRxAt = now;
      p.silentUntil = 0;
    }
  }

  recordTx(name, now = Date.now()) {
    if (name === this.activePath) this.lastActiveTxAt = now;
  }

  _isHealthy(name, now) {
    const p = this.paths[name];
    if (!p || !p.open || p.buffered > this.maxBufferedBytes) return false;
    return true;
  }

  selectPath(now = Date.now()) {
    if (this.isDirectP2P && this._isHealthy('dc', now)) {
      this.activePath = 'dc';
      return 'dc';
    }

    const candidates = PATH_ORDER.filter((n) => this._isHealthy(n, now));
    if (candidates.length === 0) {
      const anyOpen = PATH_ORDER.find((n) => this.paths[n].open);
      this.activePath = anyOpen || 'vps-ws';
      return this.activePath;
    }

    // Détection de coupure silencieuse sur le chemin actif (> 250 ms sans RX malgré envoi actif)
    const cur = this.paths[this.activePath];
    const curSilent = Boolean(
      cur &&
      this.lastActiveTxAt > 0 &&
      now - this.lastActiveTxAt < 600 &&
      cur.lastRxAt > 0 &&
      now - cur.lastRxAt > this.rxSilenceFailoverMs
    );
    if (curSilent) {
      cur.silentUntil = now + 2000;
    }

    const nonSilent = candidates.filter((n) => now >= (this.paths[n]?.silentUntil || 0));
    const pool = nonSilent.length > 0 ? nonSilent : candidates;

    let best = pool.includes(this.activePath) && !curSilent ? this.activePath : pool[0];
    let bestRtt = this.paths[best]?.lastRttAt && now - this.paths[best].lastRttAt < this.staleMs ? this.paths[best].rttMs : null;

    for (const name of pool) {
      const p = this.paths[name];
      const fresh = p.lastRttAt > 0 && now - p.lastRttAt < this.staleMs;
      const rtt = fresh ? p.rttMs : null;
      if (rtt === null) continue;
      if (bestRtt === null || rtt + this.hysteresisMs < bestRtt) {
        best = name;
        bestRtt = rtt;
      }
    }

    if (best !== this.activePath) {
      this.lastActiveTxAt = 0;
    }
    this.activePath = best;
    return best;
  }

  getBestRttMs(now = Date.now()) {
    let min = null;
    for (const name of PATH_ORDER) {
      const p = this.paths[name];
      if (!p.open || p.rttMs === null || now - p.lastRttAt > this.staleMs) continue;
      if (min === null || p.rttMs < min) min = p.rttMs;
    }
    return min;
  }
}
