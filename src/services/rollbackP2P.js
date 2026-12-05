/**
 * Pilier 3B : Moteur WebRTC DataChannel (UDP-like) + Buffer Circulaire Rollback (8 frames).
 */

import {
  VPS_TURN_IP,
  PathArbiter,
  classifyIceRouting,
  getRelayDelayForCandidate,
} from './netplayPathArbiter';
import { NetplayTelemetry } from './netplayTelemetry';
import { getNetplayTransportMode, keepVpsIceServersOnly } from './netplayTransportMode';
import {
  registerRelays,
  relayIdOfIp,
  isOurRelayEntry,
  orderTurnServersByRtt,
  measureRelayRtts,
  getKnownRelayRtts,
} from './netplayRelays';

function buildIceServers() {
  const servers = [
    { urls: 'stun:stun.cloudflare.com:3478' },
    { urls: 'stun:stun.l.google.com:19302' },
    { urls: `stun:${VPS_TURN_IP}:3478` },
    { urls: 'stun:stun1.l.google.com:19302' },
  ];
  try {
    const turnUrlsRaw = import.meta?.env?.VITE_TURN_URLS || '';
    const turnUser = import.meta?.env?.VITE_TURN_USERNAME || '';
    const turnCred = import.meta?.env?.VITE_TURN_CREDENTIAL || '';
    if (turnUrlsRaw) {
      const urls = String(turnUrlsRaw)
        .split(',')
        .map((u) => u.trim())
        .filter(Boolean);
      if (urls.length > 0) {
        servers.push({
          urls,
          ...(turnUser ? { username: turnUser } : {}),
          ...(turnCred ? { credential: turnCred } : {}),
        });
      }
    }
  } catch {
    /* ignore non-vite env */
  }
  // Ne pas injecter de relais TURN public gratuit (openrelay.metered.ca) par défaut :
  // il ajoute +250 à +350 ms de latence. Sans VITE_TURN_URLS (coturn sur votre VPS),
  // WebRTC tente d'abord le P2P direct (STUN) puis bascule sur le relais VPS rapide.
  return servers;
}

const ICE_SERVERS = buildIceServers();

const TRANSPORT_MODE = getNetplayTransportMode();
const VPS_ONLY = TRANSPORT_MODE === 'vps';

// Cache séparé par mode : un cache du mode Cloudflare ne doit jamais remettre des relais Cloudflare en mode VPS
const TURN_STORAGE_KEY = VPS_ONLY ? 'csw_vps_turn_cache_v1' : 'csw_cf_turn_cache_v2';
let cachedDynamicTurnServers = null;
let dynamicTurnFetchPromise = null;

try {
  if (typeof localStorage !== 'undefined') {
    const saved = JSON.parse(localStorage.getItem(TURN_STORAGE_KEY) || 'null');
    if (saved && Array.isArray(saved.iceServers) && saved.iceServers.length > 0 && saved.expiresAt > Date.now()) {
      registerRelays(saved.iceServers);
      cachedDynamicTurnServers = compactIceServers(VPS_ONLY ? keepVpsIceServersOnly(saved.iceServers) : saved.iceServers);
    }
  }
} catch {}

function compactIceServers(servers = []) {
  const seenStun = new Set();
  const out = [];
  for (const entry of servers) {
    const raw = Array.isArray(entry?.urls) ? entry.urls : entry?.urls ? [entry.urls] : [];
    const hasTurnCred = Boolean(entry?.username && entry?.credential);
    if (!hasTurnCred) {
      const freshStun = raw.filter((u) => {
        const s = String(u);
        if (!s.startsWith('stun:') || seenStun.has(s)) return false;
        seenStun.add(s);
        return true;
      });
      if (freshStun.length > 0) out.push({ ...entry, urls: freshStun.length === 1 ? freshStun[0] : freshStun });
      continue;
    }
    const udpTurn = raw.filter((u) => String(u).startsWith('turn') && String(u).includes('transport=udp'));
    const tls443 = raw.find((u) => String(u).startsWith('turns:') && String(u).includes(':443'));
    const tcpTurn = !tls443 ? raw.find((u) => String(u).startsWith('turn:') && String(u).includes('transport=tcp')) : null;
    const chosen = [...udpTurn, ...(tls443 ? [tls443] : tcpTurn ? [tcpTurn] : [])];
    if (chosen.length > 0) {
      out.push({ ...entry, urls: chosen });
    }
  }
  return out;
}

const DEFAULT_CF_TURN_URL = 'https://csw-arcade-signaling.clausephwandji044.workers.dev/api/turn-credentials';

export async function fetchDynamicTurnServers() {
  if (cachedDynamicTurnServers) return cachedDynamicTurnServers;
  if (typeof fetch !== 'function') return [];
  if (!dynamicTurnFetchPromise) {
    // Mode VPS : identifiants du coturn demandés au VPS lui-même (Worker Cloudflare seulement en secours, filtré)
    let primaryUrl = VPS_ONLY ? '/api/turn-credentials?mode=vps' : DEFAULT_CF_TURN_URL;
    let secondaryUrl = VPS_ONLY ? DEFAULT_CF_TURN_URL : '/api/turn-credentials';
    try {
      const override = import.meta?.env?.VITE_TURN_API_URL;
      if (override && !VPS_ONLY) primaryUrl = override;
    } catch {}
    const fetchTurnJson = async (url) => {
      const r = await fetch(url);
      return r.ok ? r.json() : null;
    };
    const hasTurn = (data) =>
      data?.ok && Array.isArray(data.iceServers) && data.iceServers.some((e) => e?.username && e?.credential);
    dynamicTurnFetchPromise = fetchTurnJson(primaryUrl)
      .catch(() => null)
      .then((data) => (hasTurn(data) ? data : fetchTurnJson(secondaryUrl).catch(() => null)))
      .then((data) => {
        if (data?.ok && Array.isArray(data.iceServers) && VPS_ONLY) {
          data = { ...data, iceServers: keepVpsIceServersOnly(data.iceServers) };
        }
        if (data?.ok && Array.isArray(data.iceServers) && data.iceServers.length > 0) {
          registerRelays(data.iceServers);
          cachedDynamicTurnServers = compactIceServers(data.iceServers);
          try {
            if (typeof localStorage !== 'undefined') {
              localStorage.setItem(
                TURN_STORAGE_KEY,
                JSON.stringify({ iceServers: data.iceServers, expiresAt: Date.now() + 10 * 3600 * 1000 })
              );
            }
          } catch {}
          setTimeout(() => {
            cachedDynamicTurnServers = null;
          }, 10 * 3600 * 1000);
          return data.iceServers;
        }
        return [];
      })
      .catch(() => [])
      .finally(() => {
        dynamicTurnFetchPromise = null;
      });
  }
  return dynamicTurnFetchPromise;
}

// Pré-chauffage immédiat dès l'ouverture (0 ms d'attente au lancement d'un match ou d'un appel vocal)
if (typeof window !== 'undefined' && typeof fetch === 'function' && !cachedDynamicTurnServers) {
  fetchDynamicTurnServers().catch(() => {});
}

const MAX_ROLLBACK_FRAMES = 8;
const PACKET_BTN_MASK_SYNC = 0xb1;
const PACKET_PING_BIN = 0xee;
const PACKET_PONG_BIN = 0xef;

export class RollbackP2PEngine {
  constructor({
    isHost,
    inputDelay = 1,
    countryCodeA = '',
    countryCodeB = '',
    regionA = '',
    regionB = '',
    onSignalIce,
    onRenegotiateOffer,
    onStateChange,
    onRemoteInput,
    onRemoteButton,
    onFrame0State,
    onGuestReady,
    onRemoteMediaStream,
    onStats,
  }) {
    this.isHost = Boolean(isHost);
    this.inputDelay = Math.min(4, Math.max(0, Number(inputDelay) || 0));
    this.onSignalIce = onSignalIce;
    this.onRenegotiateOffer = onRenegotiateOffer;
    this.onStateChange = onStateChange;
    this.onRemoteInput = onRemoteInput;
    this.onRemoteButton = onRemoteButton;
    this.onFrame0State = onFrame0State;
    this.onGuestReady = onGuestReady;
    this.onRemoteMediaStream = onRemoteMediaStream;
    this.onStats = onStats;

    this.routingConfig = classifyIceRouting({ countryCodeA, countryCodeB, regionA, regionB });
    this.transportMode = TRANSPORT_MODE;
    this.pathArbiter = new PathArbiter({ priorityMode: VPS_ONLY });
    this.telemetry = new NetplayTelemetry({ countryCodeA, countryCodeB, isHost, transportMode: TRANSPORT_MODE });
    this.onMatchEdgeSendBinary = null;
    this.isMatchEdgeOpenFn = null;
    this.getMatchEdgeBufferedFn = null;
    this.onVpsConnectedFn = null;
    this.seenRemoteCandidates = new Set();

    this.pc = null;
    this.udpChannel = null; // { ordered: false, maxRetransmits: 0 }
    this.reliableChannel = null; // { ordered: true }
    this.directPort = null; // MessagePort zéro-copie direct vers emu-frame.html
    this.pingInterval = null;
    this.iceRestartTimer = null;
    this.connectTimeoutTimer = null;
    this.p2pUpgradeRetryTimer = null;
    this.p2pSecondRetryTimer = null;
    this.pendingCandidates = [];
    this.localCandidates = [];
    this.localOffer = null;
    this.onRequestOffer = null;
    this.pendingFrame0State = null;
    this.cleanupCallbacks = [];
    this.hasRemoteDesc = false;
    this.processingRemoteDesc = false;
    this.makingOffer = false;
    this.polite = !this.isHost;
    this.disconnectedAtMs = 0;
    this.onIceRecovered = null;
    this.initialOfferSent = false;
    this.lastRenegotiateTs = 0;
    this.destroyed = false;

    this.currentFrame = 0;
    this.inputSeq = 0;
    this.localBtnMask = 0;
    this.remoteBtnMask = 0;
    this.lastRemoteSeq = 0;
    this.stateRing = new Map(); // frame % 8 -> stateBase64/bytes
    this.remoteInputs = new Map(); // frame -> bitmask
    this.localInputs = new Map(); // frame -> bitmask
    this.lastConfirmedRemoteFrame = -1;
    this.incomingStateTransfers = new Map(); // transferId -> { total, syncFrame, chunks: Map }
    this.lastDeliveredTransferId = null;
    this.deliveredEventIds = new Set();

    this.onGgpoPacket = null;
    this.onFrame0Ack = null;
    this.onFrame0Go = null;
    this.onNetplayEvent = null;
    this.frame0FallbackTimer = null;

    this.rttSamples = [];
    this.smoothedRttMs = 0;
    this.jitterMs = 0;
    this.lastAutoDelayAdjustMs = 0;
    this.regionalProfile = {
      tier: 'same_continent',
      label: 'Auto',
      minDelay: 0,
      maxDelay: 4,
      recommendedDelay: this.inputDelay,
      jitterMarginMs: 12,
      ewmaAlpha: 0.25,
    };
    this.stats = {
      pingMs: 0,
      jitterMs: 0,
      regionTier: 'Auto',
      routingMode: this.routingConfig.routingMode,
      transportMode: TRANSPORT_MODE,
      activePath: 'dc',
      networkType: typeof navigator !== 'undefined' ? (navigator.connection?.effectiveType || 'wifi') : 'wifi',
      rollbackFrames: 0,
      totalRollbacks: 0,
      frameAdvantage: 0,
      currentFrame: 0,
      syncStatus: '100%',
      p2pState: 'connecting',
      inputDelay: this.inputDelay,
      recommendedDelay: this.inputDelay,
    };
  }

  applyRegionalProfile(profile) {
    if (!profile || typeof profile !== 'object') return;
    this.regionalProfile = { ...this.regionalProfile, ...profile };
    this.telemetry?.setCountries(profile.countryCode1, profile.countryCode2);
    this.routingConfig = classifyIceRouting({
      countryCodeA: profile.countryCode1 || '',
      countryCodeB: profile.countryCode2 || '',
      regionA: profile.c1 || '',
      regionB: profile.c2 || '',
      forceRelay: false,
    });
    this.stats.regionTier = this.regionalProfile.label || 'Auto';
    this.stats.routingMode = this.routingConfig.routingMode;
    const target = Math.max(
      this.regionalProfile.minDelay || 0,
      Math.min(this.regionalProfile.maxDelay || 4, Number(this.regionalProfile.recommendedDelay ?? this.inputDelay))
    );
    // Baisse autorisée avant Frame 0 dès que le délai vient d'un ping réellement mesuré (même pays OU international)
    if ((profile.sameCountry || profile.rttMeasured) && target < this.inputDelay && this.currentFrame === 0) {
      this.setInputDelay(target);
    } else if (target > this.inputDelay && this.currentFrame === 0) {
      this.setInputDelay(target);
    } else {
      this.emitStats();
    }
  }

  resetPingAfterBoot() {
    this.rttSamples = [];
    this.smoothedRttMs = 0;
    this.jitterMs = 0;
  }

  _refreshIcePathType() {
    if (!this.pc || typeof this.pc.getStats !== 'function' || this.destroyed) return;
    this.pc.getStats().then((report) => {
      if (this.destroyed) return;
      // La paire RÉELLEMENT utilisée (transport.selectedCandidatePairId) : après un redémarrage ICE, d'anciennes paires
      // « succeeded + nominated » restent dans le rapport avec un RTT périmé (ex. 2 ms) qui faussait ping et délai.
      let nominatedPair = null;
      report.forEach((stat) => {
        if (stat.type === 'transport' && stat.selectedCandidatePairId) {
          const sel = report.get(stat.selectedCandidatePairId);
          if (sel) nominatedPair = sel;
        }
      });
      if (!nominatedPair) {
        report.forEach((stat) => {
          if (stat.type === 'candidate-pair' && stat.state === 'succeeded' && stat.nominated && stat.selected !== false) {
            if (!nominatedPair || (stat.lastPacketReceivedTimestamp || 0) > (nominatedPair.lastPacketReceivedTimestamp || 0)) {
              nominatedPair = stat;
            }
          }
        });
      }
      if (!nominatedPair) return;
      const localCand = report.get(nominatedPair.localCandidateId);
      const remoteCand = report.get(nominatedPair.remoteCandidateId);
      const isRelay = localCand?.candidateType === 'relay' || remoteCand?.candidateType === 'relay';
      const relayProto = (localCand?.relayProtocol || localCand?.protocol || remoteCand?.protocol || '').toLowerCase();
      const relayAddr = String(localCand?.address || localCand?.ip || '');
      // L'adresse d'un candidat « relay » est celle du relais TURN : on reconnaît ainsi lequel de nos relais sert,
      // que ce soit le nôtre ou celui de l'adversaire (avant, un relais côté adversaire seul était compté « turn-udp »)
      const ourRelayId =
        (localCand?.candidateType === 'relay' && relayIdOfIp(relayAddr)) ||
        (remoteCand?.candidateType === 'relay' && relayIdOfIp(remoteCand?.address || remoteCand?.ip)) ||
        '';
      const isVpsRelay =
        isRelay && (Boolean(ourRelayId) || relayAddr === VPS_TURN_IP || String(localCand?.url || '').includes(VPS_TURN_IP));
      // Relais qui n'est pas à nous : TURN Cloudflare (seulement en mode réseau « cloudflare »)
      this.stats.relayId = isRelay ? ourRelayId || (isVpsRelay ? 'eu' : 'cf') : '';
      this.telemetry?.setRelayUsed(this.stats.relayId);
      const resolvedState = isRelay
        ? relayProto === 'tcp' || relayProto === 'tls'
          ? 'turn-tcp'
          : isVpsRelay
            ? 'turn-vps'
            : 'turn-udp'
        : 'p2p-direct';
      this.icePathState = resolvedState;
      this.pathArbiter.setDirectP2P(resolvedState === 'p2p-direct');
      this.pathArbiter.setPathStatus('dc', {
        open: this.udpChannel?.readyState === 'open',
        buffered: this.udpChannel?.bufferedAmount || 0,
      });
      this.stats.activePath = this.pathArbiter.selectPath();
      this.stats.iceRttMs = Math.round((nominatedPair.currentRoundTripTime || 0) * 1000);
      this._iceRttAt = performance.now();
      this.stats.icePairLabel = `${localCand?.candidateType || '?'}->${remoteCand?.candidateType || '?'}`;
      if (this.udpChannel?.readyState === 'open' || this.stats.p2pState === 'connected' || this.stats.p2pState === 'turn-udp' || this.stats.p2pState === 'turn-vps' || this.stats.p2pState === 'turn-tcp' || this.stats.p2pState === 'p2p-direct') {
        if (this.stats.p2pState !== resolvedState || true) {
          this.stats.p2pState = resolvedState;
          this.emitStats(true);
        }
      }
    }).catch(() => {});
  }

  _syncPathStatuses() {
    this.pathArbiter.setPathStatus('dc', {
      open: this.udpChannel?.readyState === 'open',
      buffered: this.udpChannel?.bufferedAmount || 0,
    });
    this.pathArbiter.setPathStatus('match', {
      open: Boolean(this.isMatchEdgeOpenFn?.()),
      buffered: Number(this.getMatchEdgeBufferedFn?.() || 0),
    });
    this.pathArbiter.setPathStatus('vps-ws', {
      open: Boolean(this.onVpsConnectedFn ? this.onVpsConnectedFn() : this.onRelayButtonFallback),
      buffered: 0,
    });
    this.stats.activePath = this.pathArbiter.selectPath();
  }

  _recordRttSample(rawRttMs, src = 'dc') {
    // Ignorer les pics SCTP pendant et juste après l'envoi du savestate Frame 0 (drainage buffer 4G)
    const sctpDraining =
      this.isSendingFrame0 ||
      (src === 'dc' && (this.reliableChannel?.bufferedAmount || 0) > 0) ||
      (src === 'dc' && this._frame0FinishedAt && performance.now() - this._frame0FinishedAt < 1500);
    if (sctpDraining && rawRttMs > 350) return;
    const clampedSrc = Math.max(1, Math.min(2500, Math.round(rawRttMs)));
    this.pathArbiter.recordRtt(src, clampedSrc);
    this._syncPathStatuses();
    // Le ping affiché ET le délai d'input doivent refléter le chemin qui transporte réellement les inputs (voie active).
    // Les sondes des autres chemins ne servent qu'à l'arbitre : les mélanger faisait sauter le ping d'un chemin à l'autre.
    const activeName = this.pathArbiter.activePath;
    if (activeName !== this._pingWindowPath) {
      // Changement de voie : la fenêtre de mesure repart de zéro (sinon le minimum de l'ancien chemin reste affiché)
      this._pingWindowPath = activeName;
      this.rttSamples = [];
    }
    if (src !== activeName && this.rttSamples.length > 0) return;
    // Un PONG en retard à cause d'un thread JS saturé (émulateur) n'est PAS de la latence réseau :
    // on le borne avec le RTT ICE natif — UNIQUEMENT pour le DataChannel (la paire ICE ne décrit pas Cloudflare/VPS WS).
    const iceRtt = Number(this.stats.iceRttMs || 0);
    if (
      src === 'dc' &&
      activeName === 'dc' &&
      iceRtt >= 5 &&
      performance.now() - (this._iceRttAt || 0) < 6000 &&
      rawRttMs > iceRtt * 1.45 + 45
    ) {
      rawRttMs = iceRtt + Math.min(45, Number(this.stats.loopLagMs || 0));
    }
    const clamped = Math.max(1, Math.min(2500, Math.round(rawRttMs)));
    this.telemetry?.addRtt(clamped);
    this.rttSamples.push(clamped);
    if (this.rttSamples.length > 12) this.rttSamples.shift();
    const sorted = [...this.rttSamples].sort((a, b) => a - b);
    // Le RTT réseau est un PLANCHER : les échantillons plus hauts viennent surtout du thread JS occupé (émulation,
    // rollback, rendu React) chez l'un ou l'autre joueur. On affiche donc le minimum glissant (~6 s), et la
    // dispersion au-dessus de ce plancher (p75 - min) sert de jitter pour la marge du délai d'input.
    const floor = sorted[0];
    const p75 = sorted[Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * 0.75))];

    if (!this.smoothedRttMs) {
      this.smoothedRttMs = floor;
      this.jitterMs = 0;
    } else {
      this.smoothedRttMs = Math.round(this.smoothedRttMs * 0.6 + floor * 0.4);
    }
    this.jitterMs = Math.round(this.jitterMs * 0.6 + Math.max(0, p75 - floor) * 0.4);

    const effectiveRtt = this.smoothedRttMs + Math.round(this.jitterMs * 1.1);
    this.stats.delayRttMs = effectiveRtt;
    // Courbe Fightcade 2 : 0f < 28ms, 1f < 65ms, 2f < 115ms, 3f < 170ms, 4f > 170ms
    const rawRec = effectiveRtt <= 28 ? 0 : effectiveRtt <= 65 ? 1 : effectiveRtt <= 115 ? 2 : effectiveRtt <= 170 ? 3 : 4;
    const minD = Number(this.regionalProfile?.minDelay || 0);
    const maxD = Number(this.regionalProfile?.maxDelay || 4);
    const stabilizedRec = Math.max(minD, Math.min(maxD, rawRec));

    this.stats.pingMs = this.smoothedRttMs;
    this.stats.jitterMs = this.jitterMs;
    this.stats.recommendedDelay = stabilizedRec;
    // Ne JAMAIS muter this.inputDelay en plein match (casse l'alignement des frames déjà planifiées et crée des faux rollbacks)
    this.emitStats();
  }

  addCleanup(fn) {
    if (typeof fn === 'function') {
      this.cleanupCallbacks.push(fn);
    }
  }

  setInputDelay(delay) {
    this.inputDelay = Math.min(6, Math.max(0, Number(delay) || 0));
    this.stats.inputDelay = this.inputDelay;
    this.emitStats(true);
  }

  subscribeStats(cb) {
    if (!this.statsListeners) this.statsListeners = new Set();
    if (typeof cb === 'function') {
      this.statsListeners.add(cb);
      cb({ ...this.stats });
    }
    return () => this.statsListeners?.delete(cb);
  }

  emitStats(force = false) {
    const now = performance.now();
    const stateChanged = this._lastEmittedP2pState !== this.stats.p2pState;
    if (!force && !stateChanged && this._lastStatsEmitMs && now - this._lastStatsEmitMs < 950) {
      return;
    }
    this._lastStatsEmitMs = now;
    this._lastEmittedP2pState = this.stats.p2pState;
    const snap = { ...this.stats };
    this.onStats?.(snap);
    if (this.statsListeners) {
      for (const cb of this.statsListeners) {
        try { cb(snap); } catch {}
      }
    }
  }

  /**
   * Attache un MessageChannel dédié zéro-copie directement à l'iframe emu-frame.html
   * pour court-circuiter React et éviter tout clonage postMessage à 60 Hz.
   */
  attachDirectIframeWindow(iframeWin, targetOrigin = '*') {
    if (!iframeWin || typeof MessageChannel === 'undefined') return false;
    try {
      if (this.directPort) {
        try { this.directPort.close(); } catch {}
        this.directPort = null;
      }
      const ch = new MessageChannel();
      this.directPort = ch.port1;
      this.directPort.onmessage = (e) => {
        if (e.data instanceof ArrayBuffer || ArrayBuffer.isView(e.data)) {
          this.sendGgpoPacket(e.data);
        }
      };
      this.directPort.start?.();
      iframeWin.postMessage({ type: 'ATTACH_NETPLAY_PORT' }, targetOrigin, [ch.port2]);
      return true;
    } catch {
      return false;
    }
  }

  async initConnection({ forceRelay = false } = {}) {
    const dynTurn = await Promise.race([
      fetchDynamicTurnServers(),
      new Promise((r) => setTimeout(() => r([]), 2500)),
    ]);
    let merged = [...ICE_SERVERS, ...(Array.isArray(dynTurn) ? dynTurn : [])];
    if (VPS_ONLY) merged = keepVpsIceServersOnly(merged);
    const stunOnly = merged.filter((e) => !(e?.username && e?.credential));
    const turnOnly = merged.filter((e) => Boolean(e?.username && e?.credential));
    // En phase TURN, placer Cloudflare Anycast (94ms mesurés) avant Coturn VPS (202ms)
    const cfTurns = turnOnly.filter((e) => !isOurRelayEntry(e));
    const vpsTurns = turnOnly.filter((e) => isOurRelayEntry(e));
    this._stunOnlyServers = stunOnly;
    this._cfTurnServers = cfTurns;
    this._ourTurnServers = vpsTurns;
    const startStunOnly = !forceRelay && Boolean(this.routingConfig?.useStunOnlyPhase1);
    // Phase 5 : distance à chaque relais (et au Cloudflare le plus proche, pour comparer), mesurée en parallèle de la
    // connexion. Nos relais passent du plus proche au plus lointain. Si TURN sert tout de suite (pays différents) et
    // qu'aucune mesure récente n'existe, on l'attend au plus 600 ms.
    const relayProbe = measureRelayRtts(merged)
      .then((rtts) => {
        this._setRelayRtts(rtts);
        return rtts;
      })
      .catch(() => null);
    if (!getKnownRelayRtts() && !startStunOnly && this._ourTurnServers.length > 1) {
      await Promise.race([relayProbe, new Promise((r) => setTimeout(r, 600))]);
    } else {
      this._setRelayRtts(getKnownRelayRtts());
    }
    this._lastIceServers = this._orderedIceServers();
    this._turnEnabled = !startStunOnly;
    const initialServers = startStunOnly ? this._stunOnlyServers : this._lastIceServers;

    this.pc = new RTCPeerConnection({
      iceServers: initialServers,
      iceCandidatePoolSize: 6,
      iceTransportPolicy: forceRelay ? 'relay' : 'all',
      bundlePolicy: 'max-bundle',
      rtcpMuxPolicy: 'require',
    });

    // En Phase 1 STUN-only (même pays), aucun serveur TURN n'existe dans pc -> Chromium ne peut PAS
    // allouer ni nominer local-relay avant la perforation NAT directe Wi-Fi (Cone) <-> 4G !
    this.pc.onicecandidate = (e) => {
      if (!e.candidate) return;
      const json = e.candidate.toJSON();
      if (this.destroyed) return;
      this.localCandidates.push(json);
      this.onSignalIce?.(json);
    };

    // Bascule immédiate si l'appareil change d'interface (Wi-Fi <-> 4G <-> 5G) en plein match
    if (typeof window !== 'undefined' && !this._netHandoverHandler) {
      this._netHandoverHandler = () => {
        this.stats.networkType = navigator.connection?.effectiveType || 'online';
        if (this._netHandoverTimer) clearTimeout(this._netHandoverTimer);
        this._netHandoverTimer = setTimeout(() => {
          if (this.destroyed || !this.pc) return;
          this.restartIceConnection({ forceRelay: false });
        }, 400);
      };
      window.addEventListener('online', this._netHandoverHandler);
      try { navigator.connection?.addEventListener?.('change', this._netHandoverHandler); } catch {}
    }

    this.pc.onnegotiationneeded = async () => {
      if (!this.isHost || !this.initialOfferSent || this.destroyed || !this.pc || this.makingOffer) return;
      if (this.pc.signalingState !== 'stable') return;
      this.makingOffer = true;
      try {
        const offer = await this.pc.createOffer();
        await this.pc.setLocalDescription(offer);
        this.onRenegotiateOffer?.(offer);
      } catch {
        /* noop */
      } finally {
        this.makingOffer = false;
      }
    };

    // Laisser 7s à WebRTC (STUN + Cloudflare Anycast TURN UDP + signalisation Edge) avant d'afficher edge-relay
    if (this.connectTimeoutTimer) clearTimeout(this.connectTimeoutTimer);
    this.connectTimeoutTimer = setTimeout(() => {
      if (this.destroyed || !this.pc) return;
      if (this.udpChannel?.readyState !== 'open') {
        this.stats.p2pState = 'edge-relay';
        this.emitStats();
        this.startPingLoop();
      }
    }, 7000);

    // Laisser ICE (iceTransportPolicy: 'all') négocier P2P Direct ET TURN UDP en parallèle sans jamais forcer 'relay' prématurément !
    const scheduleP2pRecovery = (delayMs, timerKey) => {
      if (this[timerKey]) clearTimeout(this[timerKey]);
      this[timerKey] = setTimeout(async () => {
        if (this.destroyed || !this.pc) return;
        if (this.udpChannel?.readyState === 'open') return;
        const iceState = this.pc.iceConnectionState;
        if (iceState === 'checking' || iceState === 'connected' || iceState === 'completed') return;
        await this.restartIceConnection({ forceRelay: false });
      }, delayMs);
    };
    scheduleP2pRecovery(7500, 'p2pUpgradeRetryTimer');
    scheduleP2pRecovery(16000, 'p2pSecondRetryTimer');

    this.pc.oniceconnectionstatechange = () => {
      const s = this.pc?.iceConnectionState || 'closed';
      if (s === 'connected' || s === 'completed') {
        const downtimeMs = this.disconnectedAtMs > 0 ? performance.now() - this.disconnectedAtMs : 0;
        this.disconnectedAtMs = 0;
        this.stats.p2pState = this.icePathState || 'connected';
        this._refreshIcePathType();
        if (downtimeMs >= 1800) {
          this.onIceRecovered?.(Math.round(downtimeMs));
        }
      } else if (this.udpChannel?.readyState !== 'open') {
        this.stats.p2pState = s;
      }
      this.emitStats();
      this.onStateChange?.(s);

      if ((s === 'disconnected' || s === 'failed') && !this.destroyed) {
        if (!this.disconnectedAtMs) this.disconnectedAtMs = performance.now();
        if (this.iceRestartTimer) clearTimeout(this.iceRestartTimer);
        // Si Phase 1 STUN-only échoue immédiatement (double CGNAT symétrique), passer tout de suite en Phase 2 TURN !
        if (s === 'failed' && !this._turnEnabled) {
          this._upgradeToTurnFallback();
          return;
        }
        const restartDelay = s === 'failed' ? 500 : 1500;
        this.iceRestartTimer = setTimeout(() => {
          if (this.destroyed || !this.pc) return;
          const cur = this.pc.iceConnectionState;
          if (cur === 'disconnected' || cur === 'failed') {
            this.restartIceConnection({ forceRelay: false });
          }
        }, restartDelay);
      } else if (s === 'connected' || s === 'completed') {
        if (this.turnFallbackTimer) {
          clearTimeout(this.turnFallbackTimer);
          this.turnFallbackTimer = null;
        }
        if (this.iceRestartTimer) {
          clearTimeout(this.iceRestartTimer);
          this.iceRestartTimer = null;
        }
        if (this.connectTimeoutTimer) {
          clearTimeout(this.connectTimeoutTimer);
          this.connectTimeoutTimer = null;
        }
      }
    };

    this.pc.ontrack = (e) => {
      const stream = e.streams?.[0] || new MediaStream([e.track]);
      this.onRemoteMediaStream?.(stream);
    };

    if (this.isHost) {
      const udp = this.pc.createDataChannel('fc-udp-inputs', {
        ordered: false,
        maxRetransmits: 0,
        priority: 'high',
      });
      this.attachUdpChannel(udp);

      const rel = this.pc.createDataChannel('fc-reliable-state', { ordered: true });
      this.attachReliableChannel(rel);

      const offer = await this.pc.createOffer();
      await this.pc.setLocalDescription(offer);
      this.localOffer = offer;
      this.initialOfferSent = true;
      return offer;
    }

    this.pc.ondatachannel = (e) => {
      if (e.channel.label === 'fc-udp-inputs') {
        this.attachUdpChannel(e.channel);
      } else if (e.channel.label === 'fc-reliable-state') {
        this.attachReliableChannel(e.channel);
      }
    };
    return null;
  }

  /** STUN, puis TURN Cloudflare (mode « cloudflare » seulement), puis nos relais du plus proche au plus lointain. */
  _orderedIceServers() {
    return [
      ...(this._stunOnlyServers || []),
      ...(this._cfTurnServers || []),
      ...orderTurnServersByRtt(this._ourTurnServers || [], this._relayRtts),
    ];
  }

  _setRelayRtts(rtts) {
    if (!rtts || typeof rtts !== 'object') return;
    this._relayRtts = rtts;
    this.stats.relayRtts = { ...rtts };
    this.telemetry?.setRelayRtts(rtts);
  }

  _applyTurnConfigToPc(forceRelay = false) {
    if (!this.pc || !this._lastIceServers || typeof this.pc.setConfiguration !== 'function') return;
    // Les mesures de distance sont en général arrivées entre-temps (phase 1 directe de 2 à 3 s) : ordre à jour
    if (this._ourTurnServers) this._lastIceServers = this._orderedIceServers();
    this._turnEnabled = true;
    try {
      this.pc.setConfiguration({
        iceServers: this._lastIceServers,
        iceCandidatePoolSize: 6,
        iceTransportPolicy: forceRelay ? 'relay' : 'all',
        bundlePolicy: 'max-bundle',
        rtcpMuxPolicy: 'require',
      });
    } catch {}
  }

  _schedulePhase2TurnFallback() {
    if (this._turnEnabled || this.destroyed || !this.isHost) return;
    if (this.turnFallbackTimer) clearTimeout(this.turnFallbackTimer);
    const waitMs = Number(this.routingConfig?.phase1TimeoutMs || 3200);
    this.turnFallbackTimer = setTimeout(() => {
      this.turnFallbackTimer = null;
      if (this.destroyed || !this.pc || this._turnEnabled) return;
      const st = this.pc.iceConnectionState;
      if (st === 'connected' || st === 'completed' || this.udpChannel?.readyState === 'open') return;
      this._upgradeToTurnFallback();
    }, waitMs);
  }

  async _upgradeToTurnFallback() {
    if (this.destroyed || !this.pc || this._turnEnabled) return;
    this._applyTurnConfigToPc(false);
    if (this.isHost) {
      this.onRelayButtonFallback?.({ syncType: 'ENABLE_TURN_FALLBACK' });
      await this.restartIceConnection({ forceRelay: false });
    } else {
      this.onRelayButtonFallback?.({ syncType: 'ENABLE_TURN_FALLBACK' });
    }
  }

  /**
   * Relance ICE immédiatement (modèle VoiceBridge) ; si forceRelay=true, force Cloudflare Anycast TURN UDP.
   */
  async restartIceConnection({ forceRelay = false } = {}) {
    if (this.destroyed || !this.pc) return false;
    if (forceRelay || !this._turnEnabled) {
      this._applyTurnConfigToPc(Boolean(forceRelay));
    }
    if (!this.isHost) {
      this.onRelayButtonFallback?.({ syncType: 'REQUEST_OFFER', forceRelay: Boolean(forceRelay) });
      return true;
    }
    if (this.makingOffer) return false;
    this.makingOffer = true;
    try {
      if (typeof this.pc.restartIce === 'function') this.pc.restartIce();
      if (this.pc.signalingState !== 'stable') {
        try { await this.pc.setLocalDescription({ type: 'rollback' }); } catch {}
      }
      const offer = await this.pc.createOffer({ iceRestart: true });
      await this.pc.setLocalDescription(offer);
      this.localOffer = offer;
      this.onRenegotiateOffer?.(offer);
      return true;
    } catch {
      return false;
    } finally {
      this.makingOffer = false;
    }
  }

  async acceptRenegotiateOffer(offer) {
    if (!this.pc || this.destroyed || !offer || this.processingRemoteDesc) return null;
    if (offer.ts && offer.ts <= this.lastRenegotiateTs) return null;
    if (!this._turnEnabled) this._applyTurnConfigToPc(false);
    const offerCollision = this.makingOffer || this.pc.signalingState !== 'stable';
    if (offerCollision && !this.polite) return null;
    this.lastRenegotiateTs = offer.ts || Date.now();
    this.processingRemoteDesc = true;
    try {
      if (offerCollision) {
        try { await this.pc.setLocalDescription({ type: 'rollback' }); } catch {}
      }
      await this.pc.setRemoteDescription(new RTCSessionDescription({ type: offer.type, sdp: offer.sdp }));
      this.hasRemoteDesc = true;
      await this.flushCandidates();
      const answer = await this.pc.createAnswer();
      await this.pc.setLocalDescription(answer);
      return answer;
    } catch {
      return null;
    } finally {
      this.processingRemoteDesc = false;
    }
  }

  async acceptRenegotiateAnswer(answer) {
    if (!this.pc || this.destroyed || !answer || this.processingRemoteDesc) return;
    if (answer.ts && answer.ts <= this.lastRenegotiateTs) return;
    if (this.pc.signalingState !== 'have-local-offer') return;
    this.lastRenegotiateTs = answer.ts || Date.now();
    this.processingRemoteDesc = true;
    try {
      await this.pc.setRemoteDescription(new RTCSessionDescription({ type: answer.type, sdp: answer.sdp }));
      await this.flushCandidates();
    } catch {
      /* noop */
    } finally {
      this.processingRemoteDesc = false;
    }
  }

  async acceptOfferAndCreateAnswer(offer) {
    if (!this.pc || this.destroyed || this.hasRemoteDesc || this.processingRemoteDesc) return null;
    this.processingRemoteDesc = true;
    try {
      await this.pc.setRemoteDescription(new RTCSessionDescription(offer));
      this.hasRemoteDesc = true;
      await this.flushCandidates();
      const answer = await this.pc.createAnswer();
      await this.pc.setLocalDescription(answer);
      return answer;
    } finally {
      this.processingRemoteDesc = false;
    }
  }

  async acceptAnswer(answer) {
    if (!this.pc || this.destroyed || this.hasRemoteDesc || this.processingRemoteDesc) return;
    if (this.pc.signalingState !== 'have-local-offer') return;
    this.processingRemoteDesc = true;
    try {
      await this.pc.setRemoteDescription(new RTCSessionDescription(answer));
      this.hasRemoteDesc = true;
      await this.flushCandidates();
      // Démarrer le compte à rebours Phase 1 (STUN-only P2P Direct) UNIQUEMENT après réception de la réponse P2
      this._schedulePhase2TurnFallback();
    } finally {
      this.processingRemoteDesc = false;
    }
  }

  async addRemoteCandidate(cand) {
    if (!cand) return;
    const candKey = typeof cand === 'string' ? cand : String(cand.candidate || '') + '|' + String(cand.sdpMid || '');
    if (candKey !== '|') {
      if (this.seenRemoteCandidates.has(candKey)) return;
      this.seenRemoteCandidates.add(candKey);
    }
    if (!this.hasRemoteDesc || !this.pc) {
      this.pendingCandidates.push(cand);
      return;
    }
    try {
      await this.pc.addIceCandidate(new RTCIceCandidate(cand));
    } catch {
      /* ignore stale ICE */
    }
  }

  async flushCandidates() {
    const list = [...this.pendingCandidates];
    this.pendingCandidates = [];
    for (const c of list) {
      await this.addRemoteCandidate(c);
    }
  }

  attachUdpChannel(dc) {
    this.udpChannel = dc;
    dc.binaryType = 'arraybuffer';
    dc.onopen = () => {
      if (this.connectTimeoutTimer) {
        clearTimeout(this.connectTimeoutTimer);
        this.connectTimeoutTimer = null;
      }
      if (this.p2pUpgradeRetryTimer) {
        clearTimeout(this.p2pUpgradeRetryTimer);
        this.p2pUpgradeRetryTimer = null;
      }
      if (this.p2pSecondRetryTimer) {
        clearTimeout(this.p2pSecondRetryTimer);
        this.p2pSecondRetryTimer = null;
      }
      // Réinitialiser les échantillons RTT du relais WS pour afficher immédiatement le vrai ping P2P UDP (< 50ms / 3-6ms)
      this.rttSamples = [];
      this.smoothedRttMs = 0;
      this.jitterMs = 0;
      this.stats.p2pState = 'connected';
      this.emitStats();
      // Envoyer un premier PING binaire immédiatement sans attendre le prochain tick setInterval
      try {
        const pBuf = new ArrayBuffer(9);
        const pView = new DataView(pBuf);
        pView.setUint8(0, PACKET_PING_BIN);
        pView.setFloat64(1, performance.now(), false);
        dc.send(pBuf);
      } catch {}
      this.startPingLoop();
      // Détecter le vrai type de candidat ICE actif (P2P direct vs TURN UDP Cloudflare), puis revérifier après nomination
      this._refreshIcePathType();
      setTimeout(() => this._refreshIcePathType(), 1500);
      setTimeout(() => this._refreshIcePathType(), 4500);
    };
    dc.onmessage = (e) => {
      if (e.data instanceof ArrayBuffer) {
        this.handleBinaryPacket(e.data);
        return;
      }
      try {
        const msg = JSON.parse(e.data);
        if (msg.type === 'PING') {
          dc.send(JSON.stringify({ type: 'PONG', t: msg.t }));
        } else if (msg.type === 'PONG') {
          this.stats.pingMs = Math.max(1, Math.round((performance.now() - msg.t) / 2));
          this.emitStats();
        } else if (msg.type === 'BTN') {
          this.onRemoteButton?.({
            buttonIdx: Number(msg.b),
            pressed: Boolean(msg.p),
            frame: Number(msg.f || 0),
          });
        }
      } catch {
        /* noop */
      }
    };
  }

  attachReliableChannel(dc) {
    this.reliableChannel = dc;
    dc.binaryType = 'arraybuffer';
    try {
      dc.bufferedAmountLowThreshold = 32768;
    } catch {}
    dc.onopen = () => {
      if (!this.isHost && this.guestEmuReady) {
        try {
          dc.send(JSON.stringify({ type: 'GUEST_READY' }));
        } catch {
          /* noop */
        }
      }
      if (this.pendingFrame0State && !this._activeFrame0Transport) {
        const { stateBase64, syncFrame, syncGen } = this.pendingFrame0State;
        this.pendingFrame0State = null;
        this.sendFrame0State(stateBase64, syncFrame, syncGen || 0);
      }
    };
    dc.onmessage = (e) => {
      if (e.data instanceof ArrayBuffer) {
        this._handleIncomingBinaryStateChunk(e.data);
        return;
      }
      try {
        const msg = JSON.parse(e.data);
        if (msg.type === 'FRAME0_STATE' && msg.stateBase64) {
          this._deliverFrame0State(msg.stateBase64, Number(msg.syncFrame || 0), Number(msg.syncGen || 0));
        } else if (msg.type === 'FRAME0_CHUNK') {
          this._handleIncomingChunk(msg.transferId, msg.index, msg.total, msg.chunk, msg.syncFrame, Number(msg.syncGen || 0));
        } else if (msg.type === 'GUEST_READY') {
          this.onGuestReady?.();
        } else if (msg.type === 'EMU_READY') {
          this.onPeerEmuReady?.(Boolean(msg.isHost));
        } else if (msg.type === 'FRAME0_ACK') {
          this.pendingFrame0State = null;
          this.pendingAckTransferId = null;
          if (this.frame0FallbackTimer) {
            clearTimeout(this.frame0FallbackTimer);
            this.frame0FallbackTimer = null;
          }
          this.onFrame0Ack?.(Number(msg.syncFrame || 0), msg.syncGen ?? null);
        } else if (msg.type === 'FRAME0_GO') {
          this.onFrame0Go?.(Number(msg.syncFrame || 0), msg.syncGen ?? null);
        } else if (msg.type === 'NETPLAY_EVENT' && msg.eventData) {
          this._deliverNetplayEvent(msg.eventData);
        }
      } catch {
        /* noop */
      }
    };
  }

  _deliverNetplayEvent(eventData) {
    if (!eventData || !eventData.event) return;
    if (eventData.eventId) {
      if (this.deliveredEventIds.has(eventData.eventId)) return;
      this.deliveredEventIds.add(eventData.eventId);
    }
    this.onNetplayEvent?.(eventData);
  }

  sendNetplayEvent(eventData = {}) {
    if (!eventData || !eventData.event) return;
    const payload = {
      ...eventData,
      eventId: eventData.eventId || `ev_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
      ts: Date.now(),
    };
    if (this.reliableChannel?.readyState === 'open') {
      try {
        this.reliableChannel.send(JSON.stringify({ type: 'NETPLAY_EVENT', eventData: payload }));
      } catch {
        /* noop */
      }
    }
    this.onRelayButtonFallback?.({ syncType: 'NETPLAY_EVENT', eventData: payload });
  }

  notifyEmuReady(isHost) {
    this.localEmuReady = true;
    const payload = { type: 'EMU_READY', isHost: Boolean(isHost) };
    if (this.reliableChannel?.readyState === 'open') {
      try {
        this.reliableChannel.send(JSON.stringify(payload));
      } catch {
        /* noop */
      }
    }
    this.onRelayButtonFallback?.({ syncType: 'EMU_READY', isHost: Boolean(isHost) });
  }

  notifyGuestEmuReady() {
    this.guestEmuReady = true;
    this.notifyEmuReady(false);
    if (this.reliableChannel?.readyState === 'open') {
      try {
        this.reliableChannel.send(JSON.stringify({ type: 'GUEST_READY' }));
      } catch {
        /* noop */
      }
    }
    this.onRelayButtonFallback?.({ syncType: 'GUEST_READY' });
  }

  sendFrame0Ack(syncFrame = 0, syncGen = 0) {
    this.pendingAckTransferId = null;
    if (this.frame0FallbackTimer) {
      clearTimeout(this.frame0FallbackTimer);
      this.frame0FallbackTimer = null;
    }
    const cleanGen = Number(syncGen || 0) & 0xff;
    if (this.reliableChannel?.readyState === 'open') {
      try {
        this.reliableChannel.send(JSON.stringify({ type: 'FRAME0_ACK', syncFrame, syncGen: cleanGen }));
      } catch {
        /* noop */
      }
    }
    this.onRelayButtonFallback?.({ syncType: 'FRAME0_ACK', syncFrame, syncGen: cleanGen });
  }

  sendFrame0Go(syncFrame = 0, syncGen = 0) {
    const cleanGen = Number(syncGen || 0) & 0xff;
    if (this.reliableChannel?.readyState === 'open') {
      try {
        this.reliableChannel.send(JSON.stringify({ type: 'FRAME0_GO', syncFrame, syncGen: cleanGen }));
      } catch {
        /* noop */
      }
    }
    this.onRelayButtonFallback?.({ syncType: 'FRAME0_GO', syncFrame, syncGen: cleanGen });
  }

  updateRollbackTelemetry(emuStats = {}) {
    this.telemetry?.setEmuStats(emuStats);
    if (typeof emuStats.lastRollbackDistance === 'number') {
      this.stats.rollbackFrames = emuStats.lastRollbackDistance;
    }
    if (typeof emuStats.totalRollbacks === 'number') {
      this.stats.totalRollbacks = emuStats.totalRollbacks;
    }
    if (typeof emuStats.frameAdvantage === 'number') {
      this.stats.frameAdvantage = emuStats.frameAdvantage;
    }
    if (typeof emuStats.smoothedRift === 'number') {
      this.stats.smoothedRift = emuStats.smoothedRift;
    }
    if (typeof emuStats.rollbackMode === 'string') {
      this.stats.rollbackMode = emuStats.rollbackMode;
    }
    if (typeof emuStats.currentFrame === 'number') {
      this.stats.currentFrame = emuStats.currentFrame;
    }
    if (typeof emuStats.avgFrameMs === 'number') {
      this.stats.avgFrameMs = emuStats.avgFrameMs;
    }
    if (emuStats.syncStatus) {
      this.stats.syncStatus = emuStats.syncStatus;
    }
    // Diagnostic panneau 2P : paquets d'inputs du pair réellement reçus par le moteur + RTT par chemin
    this.stats.diag = {
      pktRecv: Number(emuStats.pktRecv || 0),
      pktLost: Number(emuStats.pktLost || 0),
      remoteFrame: Number(emuStats.remoteContigFrame ?? -1),
      remoteAdv: Number(emuStats.remoteAdvFrame ?? -1),
      engineDelay: Number(emuStats.inputDelayEngine ?? -1),
      ack: Number(emuStats.peerAckSupport || 0),
      mispred: Number(emuStats.mispredictions || 0),
      tsWait: Number(emuStats.timeSyncWaitFrames || 0),
      stallMs: Math.round(Number(emuStats.stallMs || 0)),
      netCuts: Number(emuStats.netInterruptions || 0),
      rbCut: Number(emuStats.rollbackAborted || 0),
      csBad: Number(emuStats.checksumMismatches || 0),
      // Sommes de contrôle vérifiées (invité : ~1/s ; hôte : 0, c'est l'invité qui compare) et version du moteur
      csOk: Number(emuStats.checksumsVerified || 0),
      avgAdv: Number(emuStats.avgLocalAdv || 0),
      // Régulateur de rythme face à un pair plus lent : frames retenues et part retenue en ce moment (%)
      paceHold: Number(emuStats.paceHoldFrames || 0),
      paceRate: Number(emuStats.paceRatePct || 0),
      // Étirement du son (match sous 60 images/s) : taux en ce moment (1 = son normal) et part du match étirée (%)
      asRatio: Number(emuStats.audioStretchRatio || 1),
      asPct: Number(emuStats.audioStretchPct || 0),
      // Phase 5 : relais utilisé (vide = lien direct) et distance de ce joueur à chaque relais (ms)
      relay: String(this.stats.relayId || ''),
      relayRtts: this.stats.relayRtts ? { ...this.stats.relayRtts } : null,
      ver: String(emuStats.engineVersion || ''),
      rtt: Object.fromEntries(
        Object.entries(this.pathArbiter?.paths || {}).map(([k, p]) => [k, p.open ? (p.rttMs ?? '?') : 'x'])
      ),
    };
    this.emitStats();
  }

  _sendOverVpsRelay(rawBuf) {
    if (!this.onRelayButtonFallback) return false;
    const bytes = new Uint8Array(rawBuf);
    let binStr = '';
    for (let i = 0; i < bytes.length; i++) {
      binStr += String.fromCharCode(bytes[i]);
    }
    try {
      this.onRelayButtonFallback({ packetB64: btoa(binStr), preferredTransport: 'vps' });
      return true;
    } catch {
      return false;
    }
  }

  _sendBinaryPing(targetPath) {
    const pBuf = new ArrayBuffer(9);
    const pView = new DataView(pBuf);
    pView.setUint8(0, PACKET_PING_BIN);
    pView.setFloat64(1, performance.now(), false);
    if (targetPath === 'dc' && this.udpChannel?.readyState === 'open') {
      this.udpChannel.send(pBuf);
      return true;
    }
    if (targetPath === 'match' && this.onMatchEdgeSendBinary) {
      return Boolean(this.onMatchEdgeSendBinary(pBuf));
    }
    return false;
  }

  onMatchEdgeReady() {
    if (this.destroyed) return;
    this._syncPathStatuses();
    try { this._sendBinaryPing('match'); } catch {}
    if (this.onRelayButtonFallback) {
      try { this.onRelayButtonFallback({ syncType: 'PING', t: performance.now(), preferredTransport: 'vps' }); } catch {}
    }
    if (!this.pingInterval) {
      this.startPingLoop();
    }
  }

  handleMatchEdgeBinary(buffer) {
    if (!buffer || this.destroyed) return;
    if (buffer instanceof ArrayBuffer) {
      this.handleBinaryPacket(buffer, 'match');
    } else if (ArrayBuffer.isView(buffer)) {
      this.handleBinaryPacket(buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength), 'match');
    }
  }

  sendGgpoPacket(buffer) {
    if (!buffer) return;
    const rawBuf =
      buffer instanceof ArrayBuffer
        ? buffer
        : ArrayBuffer.isView(buffer)
          ? buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength)
          : null;
    if (!rawBuf || rawBuf.byteLength < 1) return;

    const bytes = new Uint8Array(rawBuf);
    const magic = bytes[0];
    const isInputPacket = magic === 0x5a || magic === 0x5d;

    // Paquets critiques (0x5B ACK / 0x5C GO / 0xCC Resync / 0xCB Checksum) : canal fiable + secours
    if (!isInputPacket) {
      let sent = false;
      if ((magic === 0x5b || magic === 0x5c || magic === 0xcc) && this.reliableChannel?.readyState === 'open') {
        try { this.reliableChannel.send(rawBuf); sent = true; } catch {}
      }
      if (this.udpChannel?.readyState === 'open') {
        try { this.udpChannel.send(rawBuf); sent = true; } catch {}
      }
      if (!sent && this.onMatchEdgeSendBinary?.(rawBuf)) sent = true;
      if (!sent) this._sendOverVpsRelay(rawBuf);
      return;
    }

    // Paquets d'inputs 60 Hz : Arbitre Actif -> 1 seul chemin vainqueur (zéro triple flood sur 4G/5G !)
    this._syncPathStatuses();
    const chosen = this.pathArbiter.selectPath();
    let delivered = false;
    if (chosen === 'dc' && this.udpChannel?.readyState === 'open') {
      try { this.udpChannel.send(rawBuf); delivered = true; } catch {}
    } else if (chosen === 'match' && this.onMatchEdgeSendBinary?.(rawBuf)) {
      delivered = true;
    } else if (chosen === 'vps-ws') {
      delivered = this._sendOverVpsRelay(rawBuf);
    }

    // Failover instantané si le chemin choisi a échoué à l'envoi
    if (!delivered) {
      if (this.udpChannel?.readyState === 'open') {
        try { this.udpChannel.send(rawBuf); delivered = true; } catch {}
      }
      if (!delivered && this.onMatchEdgeSendBinary?.(rawBuf)) delivered = true;
      if (!delivered) this._sendOverVpsRelay(rawBuf);
    } else {
      this.pathArbiter.recordTx(chosen);
      this.telemetry?.addTx(chosen);
    }
  }

  _deliverFrame0State(stateBase64, syncFrame = 0, syncGen = 0) {
    if (!stateBase64) return;
    const cleanGen = Number(syncGen || 0) & 0xff;
    if (typeof this.onFrame0State === 'function') {
      this.pendingIncomingFrame0 = null;
      this.onFrame0State(stateBase64, Number(syncFrame || 0), cleanGen);
    } else {
      this.pendingIncomingFrame0 = { stateBase64, syncFrame: Number(syncFrame || 0), syncGen: cleanGen };
    }
  }

  _handleIncomingBinaryStateChunk(buffer) {
    if (!buffer || buffer.byteLength < 13) return;
    const view = new DataView(buffer);
    const magic = view.getUint8(0);
    if (magic !== 0xf0 && magic !== 0xf1) return;
    const transferNum = view.getUint32(1, false);
    const syncGen = (transferNum >>> 24) & 0xff;
    const index = view.getUint16(5, false);
    const total = view.getUint16(7, false);
    const syncFrame = view.getUint32(9, false);
    if (!total || index >= total) return;

    const baseId = `f0bin_${transferNum}`;
    if (this.lastDeliveredTransferId === baseId) return;

    let entry = this.incomingStateTransfers.get(baseId);
    if (!entry) {
      entry = { total, syncFrame, syncGen, magic, chunks: new Map(), totalBytes: 0 };
      this.incomingStateTransfers.set(baseId, entry);
    }
    const payload = new Uint8Array(buffer, 13);
    if (!entry.chunks.has(index)) {
      entry.chunks.set(index, new Uint8Array(payload));
      entry.totalBytes += payload.byteLength;
    }

    if (entry.chunks.size === entry.total) {
      const merged = new Uint8Array(entry.totalBytes);
      let offset = 0;
      for (let i = 0; i < entry.total; i++) {
        const part = entry.chunks.get(i);
        if (!part) return;
        merged.set(part, offset);
        offset += part.byteLength;
      }
      this.incomingStateTransfers.delete(baseId);
      this.lastDeliveredTransferId = baseId;

      let reconstructed = '';
      if (entry.magic === 0xf0) {
        // Reconstruire "GZ:" + Base64 à partir des octets gzip bruts (-33% de bande passante réseau !)
        const STEP = 0x8000;
        const b64Parts = [];
        for (let i = 0; i < merged.length; i += STEP) {
          b64Parts.push(String.fromCharCode.apply(null, merged.subarray(i, i + STEP)));
        }
        reconstructed = 'GZ:' + btoa(b64Parts.join(''));
      } else {
        reconstructed = new TextDecoder().decode(merged);
      }
      this._deliverFrame0State(reconstructed, entry.syncFrame, entry.syncGen);
    }
  }

  _handleIncomingChunk(transferId, index, total, chunk, syncFrame = 0, syncGen = 0) {
    if (!transferId || typeof index !== 'number' || !total || !chunk) return;
    const baseId = String(transferId).replace(/_(rtc|ws)$/, '');
    if (this.lastDeliveredTransferId === baseId) return;
    let entry = this.incomingStateTransfers.get(transferId);
    if (!entry) {
      entry = { total, syncFrame: Number(syncFrame || 0), syncGen: Number(syncGen || 0) & 0xff, chunks: new Map() };
      this.incomingStateTransfers.set(transferId, entry);
    }
    entry.chunks.set(index, chunk);
    if (entry.chunks.size === entry.total) {
      const parts = [];
      for (let i = 0; i < entry.total; i++) {
        if (!entry.chunks.has(i)) return;
        parts.push(entry.chunks.get(i));
      }
      this.incomingStateTransfers.delete(transferId);
      this.incomingStateTransfers.delete(`${baseId}_rtc`);
      this.incomingStateTransfers.delete(`${baseId}_ws`);
      this.lastDeliveredTransferId = baseId;
      this._deliverFrame0State(parts.join(''), entry.syncFrame, entry.syncGen);
    }
  }

  handleRelayData(data) {
    if (!data) return;
    if (data.syncType === 'ENABLE_TURN_FALLBACK') {
      if (!this._turnEnabled) {
        this._applyTurnConfigToPc(false);
        if (this.isHost && this.udpChannel?.readyState !== 'open') {
          this.restartIceConnection({ forceRelay: false });
        }
      }
      return;
    }
    if (data.syncType === 'REQUEST_OFFER') {
      if (this.isHost) {
        if (data.forceRelay) {
          this.restartIceConnection({ forceRelay: true });
        } else {
          this.onRequestOffer?.();
        }
      }
      return;
    }
    if (data.syncType === 'PING' && typeof data.t === 'number') {
      this.onRelayButtonFallback?.({ syncType: 'PONG', t: data.t });
      return;
    }
    if (data.syncType === 'PONG' && typeof data.t === 'number') {
      const wsRtt = performance.now() - data.t;
      this.pathArbiter.recordRx('vps-ws');
      if (this.udpChannel?.readyState !== 'open') {
        this.stats.p2pState = this.isMatchEdgeOpenFn?.() ? 'match-bin' : 'edge-relay';
      }
      this._recordRttSample(wsRtt, 'vps-ws');
      return;
    }
    if (data.syncType === 'NETPLAY_EVENT' && data.eventData) {
      this._deliverNetplayEvent(data.eventData);
      return;
    }
    if (data.syncType === 'EMU_READY') {
      this.onPeerEmuReady?.(Boolean(data.isHost));
      return;
    }
    if (data.syncType === 'GUEST_READY') {
      this.onGuestReady?.();
      return;
    }
    if (data.syncType === 'FRAME0_ACK') {
      this.pendingFrame0State = null;
      this.pendingAckTransferId = null;
      if (this.frame0FallbackTimer) {
        clearTimeout(this.frame0FallbackTimer);
        this.frame0FallbackTimer = null;
      }
      this.onFrame0Ack?.(Number(data.syncFrame || 0), data.syncGen ?? null);
      return;
    }
    if (data.syncType === 'FRAME0_GO') {
      this.onFrame0Go?.(Number(data.syncFrame || 0), data.syncGen ?? null);
      return;
    }
    if (data.syncType === 'FRAME0_CHUNK' && data.stateBase64) {
      this._handleIncomingChunk(
        data.transferId,
        data.chunkIndex,
        data.chunkTotal,
        data.stateBase64,
        data.syncFrame,
        data.syncGen || 0
      );
      return;
    }
    if (data.syncType === 'FRAME0_STATE' && data.stateBase64) {
      if (data.transferId && this.lastDeliveredTransferId === data.transferId) return;
      if (data.transferId) this.lastDeliveredTransferId = data.transferId;
      this._deliverFrame0State(data.stateBase64, Number(data.syncFrame || 0));
      return;
    }
    if (typeof data.packetB64 === 'string' && data.packetB64.length >= 2) {
      try {
        const binStr = atob(data.packetB64);
        const bytes = new Uint8Array(binStr.length);
        for (let i = 0; i < binStr.length; i++) {
          bytes[i] = binStr.charCodeAt(i);
        }
        this.handleBinaryPacket(bytes.buffer, 'vps-ws');
      } catch {}
      return;
    }
    if (typeof data.packetHex === 'string' && data.packetHex.length >= 2) {
      const hex = data.packetHex;
      const len = hex.length >> 1;
      const bytes = new Uint8Array(len);
      for (let i = 0; i < len; i++) {
        bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16) || 0;
      }
      this.handleBinaryPacket(bytes.buffer);
      return;
    }
    if (typeof data.buttonIdx === 'number') {
      this.onRemoteButton?.({
        buttonIdx: data.buttonIdx,
        pressed: Boolean(data.pressed),
        frame: Number(data.frame || 0),
      });
    }
  }

  startPingLoop() {
    if (this.pingInterval) clearInterval(this.pingInterval);
    // Diagnostic : mesure le retard de la boucle d'événements JS (émulateur surchargé => faux ping élevé)
    if (this.lagInterval) clearInterval(this.lagInterval);
    let lagLast = performance.now();
    let lagMax = 0;
    this.lagInterval = setInterval(() => {
      const now = performance.now();
      lagMax = Math.max(lagMax, now - lagLast - 250);
      lagLast = now;
    }, 250);
    let tick = 0;
    let halfTick = 0;
    this.pingInterval = setInterval(() => {
      if (this.destroyed) return;
      halfTick += 1;
      // Toutes les 500 ms : sonde de la voie active (9 octets). Donne assez d'échantillons pour un plancher de ping
      // fiable, et garantit un PONG régulier sur la voie active même si l'adversaire envoie ses inputs ailleurs.
      const activeNow = this.pathArbiter.activePath;
      if (activeNow === 'dc' && this.udpChannel?.readyState === 'open') {
        try { this._sendBinaryPing('dc'); } catch {}
      } else if (activeNow === 'match') {
        try { this._sendBinaryPing('match'); } catch {}
      } else if (activeNow === 'vps-ws' && this.onRelayButtonFallback) {
        try { this.onRelayButtonFallback({ syncType: 'PING', t: performance.now(), preferredTransport: 'vps' }); } catch {}
      }
      if (halfTick % 2 !== 0) return;
      tick += 1;
      this.stats.loopLagMs = Math.max(0, Math.round(lagMax));
      lagMax = 0;
      this._syncPathStatuses();
      if (tick % 2 === 0) this._refreshIcePathType();
      if (this.udpChannel?.readyState === 'open') {
        try {
          if (activeNow !== 'dc') this._sendBinaryPing('dc');
          // Keepalive bitmask uniquement si le canal GGPO direct (0x5A @ 60 Hz) n'est pas actif
          if (!this.directPort) {
            const buf = new ArrayBuffer(7);
            const view = new DataView(buf);
            view.setUint8(0, PACKET_BTN_MASK_SYNC);
            view.setUint32(1, this.inputSeq, false);
            view.setUint16(5, this.localBtnMask & 0xffff, false);
            this.udpChannel.send(buf);
          }
        } catch {
          /* noop */
        }
      }
      // Sonde légère des chemins auxiliaires toutes les 2s uniquement si pas en P2P Direct (arbitrage CF Edge vs VPS)
      const needAuxProbe = !this.icePathState || this.icePathState !== 'p2p-direct' || this.udpChannel?.readyState !== 'open';
      if (needAuxProbe && (tick % 2 === 1 || this.udpChannel?.readyState !== 'open')) {
        if (activeNow !== 'match') {
          try { this._sendBinaryPing('match'); } catch {}
        }
        if (activeNow !== 'vps-ws' && this.onRelayButtonFallback) {
          try { this.onRelayButtonFallback({ syncType: 'PING', t: performance.now(), preferredTransport: 'vps' }); } catch {}
        }
      }
    }, 500);
  }

  sendButtonEvent(buttonIdx, pressed) {
    const idx = Number(buttonIdx);
    if (idx < 0 || idx > 15) return;
    this.currentFrame += 1;
    this.inputSeq += 1;
    if (pressed) {
      this.localBtnMask |= 1 << idx;
    } else {
      this.localBtnMask &= ~(1 << idx);
    }

    let sentP2P = false;
    if (this.udpChannel?.readyState === 'open') {
      try {
        // Paquet binaire d'état complet 7 octets [0xB1 | seq(4B) | fullBitmask(2B)]
        // Résistant aux paquets hors-ordre et aux pertes de keyup
        const buf = new ArrayBuffer(7);
        const view = new DataView(buf);
        view.setUint8(0, PACKET_BTN_MASK_SYNC);
        view.setUint32(1, this.inputSeq, false);
        view.setUint16(5, this.localBtnMask & 0xffff, false);
        this.udpChannel.send(buf);
        // Double envoi sur relâchement (keyup) pour fiabilité quasi-100% en UDP
        if (!pressed) {
          this.udpChannel.send(buf);
        }
        sentP2P = true;
      } catch {
        /* noop */
      }
    }
    // Secours WebSocket VPS garanti : si le canal UDP direct WebRTC n'est pas prêt ou bloqué par le NAT
    if (!sentP2P && this.onRelayButtonFallback) {
      try {
        this.onRelayButtonFallback({
          buttonIdx: idx,
          pressed: Boolean(pressed),
          frame: this.currentFrame + this.inputDelay,
        });
      } catch {}
    }
  }

  attachMediaStream(stream) {
    if (!this.pc || !stream) return;
    try {
      stream.getTracks().forEach((t) => this.pc.addTrack(t, stream));
    } catch {
      /* noop */
    }
  }

  // Envoie un paquet binaire compact (6 octets : uint32 frame + uint16 bitmask)
  sendLocalInput(frame, bitmask) {
    const targetFrame = frame + this.inputDelay;
    this.localInputs.set(targetFrame, bitmask);
    if (this.localInputs.size > 240) {
      const cutoff = targetFrame - 180;
      for (const k of this.localInputs.keys()) {
        if (k < cutoff) this.localInputs.delete(k);
        else break;
      }
    }
    if (this.udpChannel?.readyState === 'open') {
      const buf = new ArrayBuffer(6);
      const view = new DataView(buf);
      view.setUint32(0, targetFrame, false);
      view.setUint16(4, bitmask & 0xffff, false);
      try {
        this.udpChannel.send(buf);
      } catch {
        /* noop */
      }
    }
  }

  sendFrame0State(stateBase64, syncFrame = 0, syncGen = 0) {
    if (!stateBase64) return;
    if (this.frame0FallbackTimer) {
      clearTimeout(this.frame0FallbackTimer);
      this.frame0FallbackTimer = null;
    }
    const cleanSyncFrame = Number(syncFrame || 0);
    const cleanGen = Number(syncGen || 0) & 0xff;
    // Encodage de syncGen dans les 8 bits de poids fort de transferNum (rétrocompatible, 0 octet en plus)
    const transferNum = (((cleanGen << 24) | ((Date.now() ^ ((cleanSyncFrame & 0xffff) << 4)) & 0x00ffffff)) >>> 0);
    const transferId = `f0bin_${transferNum}`;
    this.pendingAckTransferId = transferId;
    this._activeFrame0Transport = null;

    const sendBinaryChunksOn = async (dcOrFn, { throttleMs = 0, useBufferedWait = false, tag = 'rtc' } = {}) => {
      this._activeFrame0Transport = tag;
      this.isSendingFrame0 = true;
      try {
        if (useBufferedWait && dcOrFn) {
          try { dcOrFn.bufferedAmountLowThreshold = 16384; } catch {}
        }
        const isGz = stateBase64.startsWith('GZ:');
        let rawBytes;
        if (isGz) {
          const binStr = atob(stateBase64.slice(3));
          rawBytes = new Uint8Array(binStr.length);
          for (let k = 0; k < binStr.length; k++) rawBytes[k] = binStr.charCodeAt(k);
        } else {
          rawBytes = new TextEncoder().encode(stateBase64);
        }
        const BIN_CHUNK = 16384;
        const binTotal = Math.max(1, Math.ceil(rawBytes.byteLength / BIN_CHUNK));
        const magic = isGz ? 0xf0 : 0xf1;

        for (let i = 0; i < binTotal; i++) {
          if (this.destroyed || this.pendingAckTransferId !== transferId) break;
          if (useBufferedWait) {
            if (dcOrFn.readyState !== 'open') break;
            let waitLoops = 0;
            while (dcOrFn.bufferedAmount > 32768 && waitLoops < 20 && !this.destroyed && dcOrFn.readyState === 'open') {
              waitLoops += 1;
              await new Promise((resolve) => {
                let done = false;
                const finish = () => {
                  if (done) return;
                  done = true;
                  dcOrFn.removeEventListener?.('bufferedamountlow', finish);
                  resolve();
                };
                dcOrFn.addEventListener?.('bufferedamountlow', finish);
                setTimeout(finish, 180);
              });
            }
          } else if (tag === 'match' && Number(this.getMatchEdgeBufferedFn?.() || 0) > 65536) {
            await new Promise((r) => setTimeout(r, 40));
          }
          const slice = rawBytes.subarray(i * BIN_CHUNK, Math.min(rawBytes.byteLength, (i + 1) * BIN_CHUNK));
          const pkt = new ArrayBuffer(13 + slice.byteLength);
          const hdr = new DataView(pkt);
          hdr.setUint8(0, magic);
          hdr.setUint32(1, transferNum, false);
          hdr.setUint16(5, i, false);
          hdr.setUint16(7, binTotal, false);
          hdr.setUint32(9, cleanSyncFrame, false);
          new Uint8Array(pkt, 13).set(slice);
          if (useBufferedWait) {
            dcOrFn.send(pkt);
          } else {
            dcOrFn(pkt);
          }
          if (throttleMs > 0 && i + 1 < binTotal) {
            await new Promise((r) => setTimeout(r, throttleMs));
          }
        }
      } catch {
        this.pendingFrame0State = { stateBase64, syncFrame: cleanSyncFrame, syncGen: cleanGen };
      } finally {
        this.isSendingFrame0 = false;
        this._frame0FinishedAt = performance.now();
      }
    };

    const dispatchWsChunks = async () => {
      if (!this.onRelayButtonFallback || this.destroyed) return;
      if (this._activeFrame0Transport === 'rtc' && this.reliableChannel?.readyState === 'open' && !this.frame0FallbackTimer) return;
      // Préférer la salle de match binaire /ws/match/:matchId (-33 % bande passante 4G vs JSON Base64) si disponible
      if (this.isMatchEdgeOpenFn?.() && this.onMatchEdgeSendBinary) {
        await sendBinaryChunksOn(this.onMatchEdgeSendBinary, { throttleMs: 8, tag: 'match' });
        return;
      }
      const WS_CHUNK = 16384; // 16 Ko cadencés pour laisser passer les touches & pings sans latence
      const wsTotal = Math.ceil(stateBase64.length / WS_CHUNK);
      const wsTransferId = `${transferId}_ws`;
      try {
        for (let i = 0; i < wsTotal; i++) {
          if (this.destroyed || this.pendingAckTransferId !== transferId) break;
          if (this._activeFrame0Transport === 'rtc' && this.reliableChannel?.readyState === 'open') break;
          const chunk = stateBase64.slice(i * WS_CHUNK, (i + 1) * WS_CHUNK);
          this.onRelayButtonFallback({
            syncType: 'FRAME0_CHUNK',
            transferId: wsTransferId,
            chunkIndex: i,
            chunkTotal: wsTotal,
            stateBase64: chunk,
            syncFrame: cleanSyncFrame,
            syncGen: cleanGen,
          });
          if (i + 1 < wsTotal) {
            await new Promise((r) => setTimeout(r, 16));
          }
        }
      } catch {
        /* noop */
      }
    };

    let sentOverRtc = false;
    if (this.reliableChannel?.readyState === 'open') {
      sentOverRtc = true;
      sendBinaryChunksOn(this.reliableChannel, { useBufferedWait: true, tag: 'rtc' });
    } else {
      this.pendingFrame0State = { stateBase64, syncFrame: cleanSyncFrame, syncGen: cleanGen };
    }

    // Si WebRTC fiable est ouvert, ne basculer sur le relais que si l'ACK tarde vraiment (> 4500ms) sans jamais doubler l'upload 4G.
    if (!sentOverRtc) {
      dispatchWsChunks();
    } else if (this.onRelayButtonFallback || this.onMatchEdgeSendBinary) {
      this.frame0FallbackTimer = setTimeout(() => {
        this.frame0FallbackTimer = null;
        if (this.reliableChannel?.readyState === 'open' && this.reliableChannel.bufferedAmount > 0) {
          this.frame0FallbackTimer = setTimeout(() => {
            this.frame0FallbackTimer = null;
            this._activeFrame0Transport = 'fallback';
            dispatchWsChunks();
          }, 3000);
          return;
        }
        this._activeFrame0Transport = 'fallback';
        dispatchWsChunks();
      }, 4500);
    }
  }

  saveCircularState(frame, stateBase64) {
    const slot = frame % MAX_ROLLBACK_FRAMES;
    this.stateRing.set(slot, { frame, stateBase64 });
  }

  getCircularState(frame) {
    const slot = frame % MAX_ROLLBACK_FRAMES;
    const entry = this.stateRing.get(slot);
    return entry && entry.frame === frame ? entry.stateBase64 : null;
  }

  handleBinaryPacket(buffer, src = 'dc') {
    if (!buffer || buffer.byteLength < 1) return;
    this.pathArbiter.recordRx(src);
    const view = new DataView(buffer);
    const magic = view.getUint8(0);

    // Paquet chunk savestate Frame 0 reçu par canal binaire Edge (/ws/match/:matchId)
    if (magic === 0xf0 || magic === 0xf1) {
      this._handleIncomingBinaryStateChunk(buffer);
      return;
    }

    // Paquets binaires PING/PONG 9 octets (zéro surcharge JSON sur UDP / Edge binaire)
    if (buffer.byteLength === 9 && magic === PACKET_PING_BIN) {
      const ts = view.getFloat64(1, false);
      const pongBuf = new ArrayBuffer(9);
      const pView = new DataView(pongBuf);
      pView.setUint8(0, PACKET_PONG_BIN);
      pView.setFloat64(1, ts, false);
      if (src === 'match' && this.onMatchEdgeSendBinary) {
        try { this.onMatchEdgeSendBinary(pongBuf); } catch {}
      } else if (this.udpChannel?.readyState === 'open') {
        try { this.udpChannel.send(pongBuf); } catch {}
      }
      return;
    }
    if (buffer.byteLength === 9 && magic === PACKET_PONG_BIN) {
      const ts = view.getFloat64(1, false);
      if (this.udpChannel?.readyState !== 'open' && src === 'match') {
        this.stats.p2pState = 'match-bin';
      } else if (this.stats.p2pState !== 'turn-udp' && this.stats.p2pState !== 'turn-vps' && this.stats.p2pState !== 'p2p-direct') {
        this.stats.p2pState = this.icePathState || 'connected';
      }
      this._recordRttSample(performance.now() - ts, src);
      return;
    }

    // Paquets binaires GGPO Fightcade :
    // 0x5A = Input Frame + Redondance N-3 (15 octets, 2J)
    // 0x5D = Input Frame Multi-Joueurs 4J+ avec octet playerIndex (16 octets)
    // 0x5B = Frame-0 / Sync ACK (5 octets)
    // 0x5C = Frame-0 / Simultaneous GO (5 octets)
    // 0xCB = Checksum RAM 68000 (9 octets)
    // 0xCC = Demande d'Auto-Resync sur divergence checksum (5 octets)
    if (magic === 0x5a || magic === 0x5d || magic === 0x5b || magic === 0x5c || magic === 0xcb || magic === 0xcc) {
      if (magic === 0x5b && buffer.byteLength >= 5) {
        const ackFrame = view.getUint32(1, false);
        this.pendingFrame0State = null;
        this.pendingAckTransferId = null;
        if (this.frame0FallbackTimer) {
          clearTimeout(this.frame0FallbackTimer);
          this.frame0FallbackTimer = null;
        }
        this.onFrame0Ack?.(ackFrame);
      } else if (magic === 0x5c && buffer.byteLength >= 5) {
        const goFrame = view.getUint32(1, false);
        this.onFrame0Go?.(goFrame);
      }
      if (this.directPort) {
        try {
          const copy = buffer.slice(0);
          this.directPort.postMessage(copy, [copy]);
          return;
        } catch {}
      }
      this.onGgpoPacket?.(buffer);
      return;
    }

    if (buffer.byteLength === 7 && magic === PACKET_BTN_MASK_SYNC) {
      const seq = view.getUint32(1, false);
      const mask = view.getUint16(5, false);
      if (seq < this.lastRemoteSeq) return; // Ignorer les paquets UDP hors-ordre obsolètes
      this.lastRemoteSeq = seq;
      const diff = mask ^ this.remoteBtnMask;
      if (diff !== 0) {
        this.remoteBtnMask = mask;
        for (let i = 0; i < 16; i++) {
          if ((diff >> i) & 1) {
            this.onRemoteButton?.({
              buttonIdx: i,
              pressed: Boolean((mask >> i) & 1),
              frame: seq,
            });
          }
        }
      }
      return;
    }
    if (buffer.byteLength < 6) return;
    const frame = view.getUint32(0, false);
    const bitmask = view.getUint16(4, false);

    const predicted = this.remoteInputs.get(frame);
    this.remoteInputs.set(frame, bitmask);
    if (frame > this.lastConfirmedRemoteFrame) {
      this.lastConfirmedRemoteFrame = frame;
    }
    if (this.remoteInputs.size > 240) {
      const cutoff = frame - 180;
      for (const k of this.remoteInputs.keys()) {
        if (k < cutoff) this.remoteInputs.delete(k);
        else break;
      }
    }

    if (predicted !== undefined && predicted !== bitmask && frame < this.currentFrame) {
      const rollbackDepth = Math.min(MAX_ROLLBACK_FRAMES, this.currentFrame - frame);
      this.stats.rollbackFrames = rollbackDepth;
      this.emitStats();
    }

    this.onRemoteInput?.({ frame, bitmask });
  }

  destroy() {
    if (!this.destroyed) {
      try { this.telemetry?.flush(this.stats); } catch { /* jamais bloquant */ }
    }
    this.destroyed = true;
    if (this._netHandoverTimer) clearTimeout(this._netHandoverTimer);
    if (this._netHandoverHandler && typeof window !== 'undefined') {
      window.removeEventListener('online', this._netHandoverHandler);
      try { navigator.connection?.removeEventListener?.('change', this._netHandoverHandler); } catch {}
    }
    this._netHandoverHandler = null;
    this._netHandoverTimer = null;
    if (this.turnFallbackTimer) clearTimeout(this.turnFallbackTimer);
    this.turnFallbackTimer = null;
    if (this.pingInterval) clearInterval(this.pingInterval);
    if (this.lagInterval) clearInterval(this.lagInterval);
    this.lagInterval = null;
    if (this.iceRestartTimer) clearTimeout(this.iceRestartTimer);
    if (this.connectTimeoutTimer) clearTimeout(this.connectTimeoutTimer);
    if (this.p2pUpgradeRetryTimer) clearTimeout(this.p2pUpgradeRetryTimer);
    if (this.p2pSecondRetryTimer) clearTimeout(this.p2pSecondRetryTimer);
    if (this.frame0FallbackTimer) clearTimeout(this.frame0FallbackTimer);
    this.pingInterval = null;
    this.iceRestartTimer = null;
    this.connectTimeoutTimer = null;
    this.p2pUpgradeRetryTimer = null;
    this.p2pSecondRetryTimer = null;
    this.frame0FallbackTimer = null;

    const cleanups = [...this.cleanupCallbacks];
    this.cleanupCallbacks = [];
    for (const fn of cleanups) {
      try {
        fn();
      } catch {
        /* noop */
      }
    }

    this.onRemoteButton = null;
    this.onRemoteInput = null;
    this.onGgpoPacket = null;
    this.onFrame0State = null;
    this.onFrame0Ack = null;
    this.onFrame0Go = null;
    this.onGuestReady = null;
    this.onRelayButtonFallback = null;
    this.onStats = null;
    this.onStateChange = null;

    try {
      this.directPort?.close();
      this.udpChannel?.close();
      this.reliableChannel?.close();
      this.pc?.close();
    } catch {
      /* noop */
    }
    this.directPort = null;
    this.pc = null;
    this.udpChannel = null;
    this.reliableChannel = null;
    this.pendingFrame0State = null;
    this.incomingStateTransfers.clear();
    this.localInputs.clear();
    this.remoteInputs.clear();
    this.stateRing.clear();
  }
}
