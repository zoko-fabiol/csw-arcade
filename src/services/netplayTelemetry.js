/**
 * Télémétrie de fin de match netplay (anonyme : aucun uid, aucun nom, aucune IP envoyés par le client).
 * Agrège pendant le match puis envoie UN seul rapport au Worker Cloudflare (/api/netplay-report)
 * via navigator.sendBeacon (survit à la fermeture de l'onglet).
 */

export const NETPLAY_REPORT_URL = 'https://csw-arcade-signaling.clausephwandji044.workers.dev/api/netplay-report';

// Histogramme RTT (bornes hautes en ms) pour un p95 sans stocker tous les échantillons
const RTT_BUCKETS = [20, 40, 60, 80, 100, 130, 160, 200, 250, 300, 400, 600, 1000, 2500];
// En dessous de ~20 s de jeu effectif, le rapport n'apporte rien (menus, abandon immédiat)
const MIN_FRAMES_FOR_REPORT = 1200;

function cleanCc(raw) {
  const s = String(raw || '').trim().toUpperCase();
  return /^[A-Z]{2}$/.test(s) ? s : '';
}

// Classe d'appareil grossière (« m » téléphone / tablette, « d » ordinateur) : rien d'identifiant
function detectDeviceClass() {
  try {
    if (typeof navigator === 'undefined') return '';
    if (typeof navigator.userAgentData?.mobile === 'boolean') return navigator.userAgentData.mobile ? 'm' : 'd';
    return /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent || '') ? 'm' : 'd';
  } catch {
    return '';
  }
}

export class NetplayTelemetry {
  constructor({ countryCodeA = '', countryCodeB = '', isHost = false, transportMode = '' } = {}) {
    this.startedAt = Date.now();
    this.isHost = Boolean(isHost);
    this.transportMode = transportMode === 'cloudflare' ? 'cf' : transportMode === 'vps' ? 'vps' : '';
    this.ccA = cleanCc(countryCodeA);
    this.ccB = cleanCc(countryCodeB);
    this.rttCount = 0;
    this.rttSum = 0;
    this.rttMax = 0;
    this.rttHist = new Array(RTT_BUCKETS.length).fill(0);
    this.pathTx = { dc: 0, match: 0, 'vps-ws': 0 };
    this.emuStats = null;
    this.sent = false;
  }

  setCountries(ccA, ccB) {
    if (cleanCc(ccA)) this.ccA = cleanCc(ccA);
    if (cleanCc(ccB)) this.ccB = cleanCc(ccB);
  }

  addRtt(ms) {
    if (!Number.isFinite(ms) || ms <= 0) return;
    this.rttCount += 1;
    this.rttSum += ms;
    if (ms > this.rttMax) this.rttMax = ms;
    let i = RTT_BUCKETS.findIndex((b) => ms <= b);
    if (i < 0) i = RTT_BUCKETS.length - 1;
    this.rttHist[i] += 1;
  }

  addTx(path) {
    if (path in this.pathTx) this.pathTx[path] += 1;
  }

  /** Phase 5 : distance (ms) de ce joueur à chaque relais, et au Cloudflare le plus proche (« cf », pour comparer). */
  setRelayRtts(rtts) {
    if (!rtts || typeof rtts !== 'object') return;
    const clean = {};
    for (const [id, ms] of Object.entries(rtts)) {
      if (/^[a-z]{2,4}$/.test(id) && Number.isFinite(ms) && ms > 0) clean[id] = Math.min(5000, Math.round(ms));
    }
    this.relayRtts = clean;
  }

  /** Relais vu sur la liaison à chaque relevé de la paire ICE (vide = lien direct) : le plus souvent vu l'emporte. */
  setRelayUsed(id) {
    const key = /^[a-z]{2,4}$/.test(String(id || '')) ? String(id) : '';
    if (!this.relaySeen) this.relaySeen = new Map();
    this.relaySeen.set(key, (this.relaySeen.get(key) || 0) + 1);
    this.relayUsed = [...this.relaySeen].sort((a, b) => b[1] - a[1])[0][0];
  }

  setEmuStats(stats) {
    if (stats && typeof stats === 'object') this.emuStats = { ...stats };
  }

  _percentile(p) {
    if (!this.rttCount) return 0;
    const target = Math.ceil(this.rttCount * p);
    let acc = 0;
    for (let i = 0; i < RTT_BUCKETS.length; i++) {
      acc += this.rttHist[i];
      if (acc >= target) return RTT_BUCKETS[i];
    }
    return RTT_BUCKETS[RTT_BUCKETS.length - 1];
  }

  buildReport(engineStats = {}) {
    const emu = this.emuStats || {};
    const frames = Number(emu.currentFrame || engineStats.currentFrame || 0);
    const totalTx = Object.values(this.pathTx).reduce((a, b) => a + b, 0);
    let mainPath = 'none';
    if (totalTx > 0) {
      mainPath = Object.entries(this.pathTx).sort((a, b) => b[1] - a[1])[0][0];
    }
    const recv = Number(emu.pktRecv || 0);
    const lost = Number(emu.pktLost || 0);
    return {
      v: 1,
      durationS: Math.round((Date.now() - this.startedAt) / 1000),
      frames,
      role: this.isHost ? 'host' : 'guest',
      ccA: this.ccA,
      ccB: this.ccB,
      netType: String(engineStats.networkType || ''),
      // Mode réseau en préfixe (« vps.same_country », « cf.cross_country ») : pas de nouveau champ côté Worker
      routingMode: `${this.transportMode ? `${this.transportMode}.` : ''}${String(engineStats.routingMode || '')}`,
      p2pState: String(engineStats.p2pState || ''),
      mainPath,
      pathShareDc: totalTx ? Math.round((this.pathTx.dc / totalTx) * 100) : 0,
      // Part de la salle de match binaire (sur le VPS en mode « vps », sur Cloudflare en mode « cf »)
      pathShareCf: totalTx ? Math.round((this.pathTx.match / totalTx) * 100) : 0,
      pathShareVps: totalTx ? Math.round((this.pathTx['vps-ws'] / totalTx) * 100) : 0,
      rttAvg: this.rttCount ? Math.round(this.rttSum / this.rttCount) : 0,
      rttP95: Math.min(this._percentile(0.95), Math.round(this.rttMax)),
      rttMax: Math.round(this.rttMax),
      jitter: Math.round(Number(engineStats.jitterMs || 0)),
      inputDelay: Number(engineStats.inputDelay || 0),
      rollbacks: Number(emu.totalRollbacks || 0),
      mispredictions: Number(emu.mispredictions || 0),
      lossPct: recv + lost > 0 ? Math.round((lost / (recv + lost)) * 1000) / 10 : 0,
      extFramesRecovered: Number(emu.extFramesRecovered || 0),
      holeFillFrames: Number(emu.holeFillFrames || 0),
      stallMs: Math.round(Number(emu.stallMs || 0)),
      desyncRequests: Number(emu.desyncRequests || 0),
      avgFrameMs: Math.round(Number(emu.avgFrameMs || 0) * 10) / 10,
      rollbackAborted: Number(emu.rollbackAborted || 0),
      checksumMismatches: Number(emu.checksumMismatches || 0),
      // Version du moteur (comparaison avant / après une modification) et classe d'appareil
      engineVersion: String(emu.engineVersion || ''),
      device: detectDeviceClass(),
      checksumsVerified: Number(emu.checksumsVerified || 0),
      timeSyncWaitFrames: Number(emu.timeSyncWaitFrames || 0),
      netInterruptions: Number(emu.netInterruptions || 0),
      avgLocalAdv: Number(emu.avgLocalAdv || 0),
      paceHoldFrames: Number(emu.paceHoldFrames || 0),
      audioStretchPct: Number(emu.audioStretchPct || 0),
      relayRtts: this.relayRtts || {},
      relayUsed: this.relayUsed || '',
    };
  }

  /** Envoie le rapport une seule fois. Retourne le rapport envoyé (ou null). */
  flush(engineStats = {}, url = NETPLAY_REPORT_URL) {
    if (this.sent) return null;
    const report = this.buildReport(engineStats);
    if (report.frames < MIN_FRAMES_FOR_REPORT) return null;
    this.sent = true;
    try {
      const body = JSON.stringify(report);
      // text/plain = requête CORS « simple » : aucune pré-requête OPTIONS, sendBeacon accepté hors origine
      const blob = new Blob([body], { type: 'text/plain' });
      if (typeof navigator !== 'undefined' && typeof navigator.sendBeacon === 'function' && navigator.sendBeacon(url, blob)) {
        return report;
      }
      if (typeof fetch === 'function') {
        fetch(url, { method: 'POST', body, keepalive: true, headers: { 'Content-Type': 'text/plain' } }).catch(() => {});
      }
    } catch {
      /* la télémétrie ne doit jamais casser la fin de match */
    }
    return report;
  }
}
