/**
 * Routeur adaptatif par distance (même pays vs intercontinental) et arbitre de chemin anti-flood 4G/5G/Wi-Fi.
 * - SAME_COUNTRY : WebRTC P2P Direct UDP prioritaire (candidats relay retenus 1.4s / 2.6s), 0 doublon WS quand P2P direct actif.
 * - CROSS_COUNTRY : relais TURN immédiats (hold 0ms).
 * - PathArbiter : élit un seul chemin actif pour le 60 Hz (supprime le triple flood 180 pkt/s sur 4G) avec bascule < 250 ms.
 *
 * Chemins : 'dc' (DataChannel WebRTC, direct ou via relais TURN), 'match' (salle de match binaire /ws/match/:id,
 * sur le VPS en mode réseau « VPS », sur Cloudflare en mode « cloudflare »), 'vps-ws' (relais JSON du WebSocket VPS).
 */

export const VPS_TURN_IP = '2.24.63.111';

const PATH_ORDER = ['dc', 'match', 'vps-ws'];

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
  constructor({
    hysteresisMs = 15,
    staleMs = 4500,
    rxSilenceFailoverMs = 250,
    pingSilenceFailoverMs = 1600,
    minDwellMs = 3000,
    maxBufferedBytes = 16384,
    // Mode « priorité » (réseau VPS) : ordre fixe dc > match > vps-ws, sans course au RTT. On ne quitte une voie que
    // sur une vraie coupure (silence ou fermeture), et on ne revient sur une voie prioritaire qu'après minDwellMs.
    priorityMode = false,
  } = {}) {
    this.priorityMode = Boolean(priorityMode);
    this.hysteresisMs = hysteresisMs;
    this.staleMs = staleMs;
    this.rxSilenceFailoverMs = rxSilenceFailoverMs;
    // Chemin qui ne reçoit que des PONG (l'adversaire envoie ses inputs ailleurs) : silence jugé sur la cadence des sondes
    this.pingSilenceFailoverMs = pingSilenceFailoverMs;
    // Durée minimale sur une voie avant de rebasculer pour une simple différence de RTT (anti-oscillation 4G)
    this.minDwellMs = minDwellMs;
    this.maxBufferedBytes = maxBufferedBytes;
    this.activePath = 'dc';
    this.isDirectP2P = false;
    this.lastActiveTxAt = 0;
    this.lastSwitchAt = 0;
    const mk = () => ({ open: false, rttMs: null, lastRttAt: 0, lastRxAt: 0, buffered: 0, silentUntil: 0, streamingUntil: 0 });
    this.paths = { dc: mk(), match: mk(), 'vps-ws': mk() };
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
      // Réceptions rapprochées (< 100 ms) = l'adversaire diffuse ses inputs 60 Hz sur CE chemin
      if (p.lastRxAt > 0 && now - p.lastRxAt < 100) p.streamingUntil = now + 1000;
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

    // Détection de coupure silencieuse sur le chemin actif malgré envoi actif. Le seuil court (250 ms) ne vaut que si
    // l'adversaire diffuse ses inputs sur ce chemin ; sinon on n'y reçoit que nos PONG (toutes les 500 ms) et un seuil
    // court faisait osciller la voie en permanence dès que les deux joueurs n'avaient pas choisi le même chemin.
    const cur = this.paths[this.activePath];
    const silenceMs = cur && now < (cur.streamingUntil || 0) ? this.rxSilenceFailoverMs : this.pingSilenceFailoverMs;
    const curSilent = Boolean(
      cur &&
      this.lastActiveTxAt > 0 &&
      now - this.lastActiveTxAt < 600 &&
      cur.lastRxAt > 0 &&
      now - cur.lastRxAt > silenceMs
    );
    if (curSilent) {
      cur.silentUntil = now + 2000;
    }

    const nonSilent = candidates.filter((n) => now >= (this.paths[n]?.silentUntil || 0));
    const pool = nonSilent.length > 0 ? nonSilent : candidates;
    const curUsable = pool.includes(this.activePath) && !curSilent;

    if (this.priorityMode) {
      // pool est dans l'ordre de priorité. Une voie « vivante » a reçu quelque chose récemment (inputs ou PONG des sondes).
      const alive = (n) => {
        const p = this.paths[n];
        return p.lastRxAt > 0 && now - p.lastRxAt < this.pingSilenceFailoverMs;
      };
      let next;
      if (curUsable) {
        next = this.activePath;
        // Retour vers une voie prioritaire : seulement si elle répond, et après un temps minimal sur la voie actuelle
        const dwellOk = this.lastSwitchAt === 0 || now - this.lastSwitchAt >= this.minDwellMs;
        if (dwellOk) next = pool.find((n) => n === this.activePath || alive(n)) || this.activePath;
      } else {
        // Vraie coupure : la première voie qui répond, sinon la première ouverte
        next = pool.find(alive) || pool[0];
      }
      if (next !== this.activePath) {
        this.lastActiveTxAt = 0;
        this.lastSwitchAt = now;
      }
      this.activePath = next;
      return next;
    }

    let best = curUsable ? this.activePath : pool[0];
    let bestRtt = this.paths[best]?.lastRttAt && now - this.paths[best].lastRttAt < this.staleMs ? this.paths[best].rttMs : null;

    // Voie active saine : on n'en change pour un meilleur RTT qu'après un temps minimal, et seulement si le gain dépasse
    // max(hystérésis, 20 % du RTT) — sur 4G le RTT fluctue de ±30 % et chaque bascule désordonne les paquets.
    const dwellLocked = curUsable && this.lastSwitchAt > 0 && now - this.lastSwitchAt < this.minDwellMs;
    if (!dwellLocked) {
      for (const name of pool) {
        const p = this.paths[name];
        const fresh = p.lastRttAt > 0 && now - p.lastRttAt < this.staleMs;
        const rtt = fresh ? p.rttMs : null;
        if (rtt === null) continue;
        // Marge uniquement pour PROTÉGER une voie active saine ; si on doit la quitter, on prend simplement la plus rapide
        const margin = bestRtt === null || !curUsable ? 0 : Math.max(this.hysteresisMs, Math.round(bestRtt * 0.2));
        if (bestRtt === null || rtt + margin < bestRtt) {
          best = name;
          bestRtt = rtt;
        }
      }
    }

    if (best !== this.activePath) {
      this.lastActiveTxAt = 0;
      this.lastSwitchAt = now;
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
