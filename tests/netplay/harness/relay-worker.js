// SharedWorker : réseau simulé entre l'hôte et l'invité, sur son propre thread.
//   owd          latence aller simple (ms)
//   jitter       gigue (ms) : retard supplémentaire tiré selon une loi exponentielle de moyenne « jitter »
//   loss, burst  pertes (0..1) en rafales (modèle de Gilbert : « burst » paquets perdus d'affilée en moyenne)
//   ordered      true = comme un WebSocket (TCP) : rien n'est perdu, un paquet « perdu » est retransmis
//                après « rto » ms et bloque ceux qui suivent ; false = comme le DataChannel non fiable
//   spikeEveryMs, spikeMs  coupures périodiques façon 4G : tout est retenu spikeMs puis livré d'un coup
const peers = {}; // role -> { ctl: MessagePort, pkt: MessagePort }
let cfg = { owd: 0, jitter: 0, loss: 0, burst: 1, ordered: true, rto: 0, spikeEveryMs: 0, spikeMs: 0 };
const lastDeliver = { host: 0, guest: 0 };
const lossState = { host: false, guest: false }; // true = en rafale de pertes
const counters = { host: { sent: 0, lost: 0, retransmitted: 0 }, guest: { sent: 0, lost: 0, retransmitted: 0 } };
const pendingCtl = { host: [], guest: [] };
const other = (r) => (r === 'host' ? 'guest' : 'host');
const t0 = performance.now();

function delayMs() {
  let d = cfg.owd;
  if (cfg.jitter > 0) d += Math.min(cfg.jitter * 5, -Math.log(1 - Math.random()) * cfg.jitter);
  if (cfg.spikeEveryMs > 0 && cfg.spikeMs > 0) {
    const ph = (performance.now() - t0) % cfg.spikeEveryMs;
    if (ph < cfg.spikeMs) d += cfg.spikeMs - ph;
  }
  return d;
}

// Modèle de Gilbert à deux états : perte moyenne « loss », longueur moyenne des rafales « burst »
function isLost(from) {
  if (!(cfg.loss > 0)) return false;
  const burst = Math.max(1, cfg.burst || 1);
  const toGood = 1 / burst;
  const toBad = Math.min(1, (cfg.loss * toGood) / Math.max(1e-6, 1 - cfg.loss));
  lossState[from] = lossState[from] ? Math.random() >= toGood : Math.random() < toBad;
  return lossState[from];
}

function deliver(from, fn, extraMs = 0) {
  const to = other(from);
  let at = performance.now() + delayMs() + extraMs;
  if (cfg.ordered) at = Math.max(at, lastDeliver[to]);
  lastDeliver[to] = Math.max(lastDeliver[to], at);
  setTimeout(fn, Math.max(0, at - performance.now()));
}

function onPacket(from, buf) {
  counters[from].sent += 1;
  let extra = 0;
  if (isLost(from)) {
    if (!cfg.ordered) {
      counters[from].lost += 1;
      return;
    }
    // TCP : retransmission (≈ un aller-retour, au moins 200 ms par défaut si rien n'est précisé)
    counters[from].retransmitted += 1;
    extra = cfg.rto > 0 ? cfg.rto : Math.max(200, 2 * cfg.owd + 4 * cfg.jitter);
  }
  deliver(
    from,
    () => {
      const p = peers[other(from)];
      if (p?.pkt) p.pkt.postMessage(buf, [buf]);
    },
    extra
  );
}

onconnect = (e) => {
  const ctl = e.ports[0];
  ctl.onmessage = (ev) => {
    const m = ev.data || {};
    if (m.kind === 'hello') {
      peers[m.role] = { ctl, pkt: m.port };
      m.port.onmessage = (pe) => onPacket(m.role, pe.data);
      m.port.start();
      for (const msg of pendingCtl[m.role].splice(0)) ctl.postMessage({ kind: 'ctl', msg });
    } else if (m.kind === 'cfg') {
      cfg = { ...cfg, ...m.cfg };
      ctl.postMessage({ kind: 'cfg-ack', cfg });
    } else if (m.kind === 'pkt') {
      onPacket(m.role, m.buf);
    } else if (m.kind === 'ctl') {
      // Messages de contrôle (synchro Frame 0) : fiables et ordonnés, mais avec la latence du profil
      const to = other(m.role);
      deliver(m.role, () => {
        if (peers[to]?.ctl) peers[to].ctl.postMessage({ kind: 'ctl', msg: m.msg });
        else pendingCtl[to].push(m.msg);
      });
    } else if (m.kind === 'counters') {
      ctl.postMessage({ kind: 'counters', counters, cfg });
    }
  };
  ctl.start();
};
