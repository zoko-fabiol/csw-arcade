// Profils réseau du banc. owd = latence aller simple, donc ping ≈ 2 × owd.
//   ordered: false = DataChannel (direct ou relais TURN UDP du VPS) : un paquet perdu l'est pour de bon,
//                    le moteur rattrape les inputs par redondance
//   ordered: true  = WebSocket via le VPS (dernier recours) : rien n'est perdu, mais une retransmission
//                    bloque tout ce qui suit
// Seuils de performance : relevés sur le banc du 2026-12-05 (moteur p4) avec une marge. Un ⚠ veut dire
// « moins bien que ce moteur-là » ; il dépend de la machine. Les contrôles de justesse (désync, rollbacks
// coupés, gel total, erreurs) n'en dépendent pas.
//   minFps        images/s minimales des deux joueurs
//   maxRbPerS     frames rejouées par seconde (les robots changent de touche toutes les 50 à 300 ms)
//   maxStallPct   part du match figée en attente du pair
//   minVsyncOk    part des rafraîchissements d'écran avec exactement une image nouvelle
//   maxAbsAdv     avance moyenne maximale d'un joueur sur l'autre (régulateur de rythme, profils téléphone)
export const PROFILES = {
  lan: {
    label: 'Réseau local (10 ms)',
    net: { owd: 5, jitter: 1, ordered: false },
    minFps: 58, maxRbPerS: 12, maxStallPct: 1,
  },
  'wifi-wifi': {
    label: 'Wi-Fi ↔ Wi-Fi, même ville (30 ms, 0,5 % de pertes)',
    net: { owd: 15, jitter: 5, loss: 0.005, burst: 2, ordered: false },
    minFps: 58, maxRbPerS: 14, maxStallPct: 1,
  },
  'wifi-sature': {
    label: 'Wi-Fi saturé (50 ms, forte gigue, pertes, pointes de 150 ms)',
    net: { owd: 25, jitter: 25, loss: 0.01, burst: 3, ordered: false, spikeEveryMs: 5000, spikeMs: 150 },
    minFps: 57, maxRbPerS: 20, maxStallPct: 2,
  },
  '4g': {
    label: '4G (80 ms ± 30, 2 % de pertes en rafales)',
    net: { owd: 40, jitter: 15, loss: 0.02, burst: 4, ordered: false },
    minFps: 57, maxRbPerS: 15, maxStallPct: 2,
  },
  'cameroun-mobile': {
    // Calé sur les vrais matchs CM-CM en 3G/4G du 2026-12-05 (rapports de fin de match) :
    // ping moyen ≈ 160 ms, p95 ≈ 400 ms, gigue ≈ 50 ms, pertes ≈ 1,5 %, pointes à 2 s
    label: 'Cameroun 3G/4G, chiffres réels (160 ms, p95 400 ms, 1,5 % de pertes, pointes)',
    net: { owd: 65, jitter: 35, loss: 0.015, burst: 3, ordered: false, spikeEveryMs: 12000, spikeMs: 400 },
    minFps: 52, maxRbPerS: 30, maxStallPct: 12,
  },
  'coupures-4g': {
    label: '4G avec coupures de 300 ms toutes les 4 s',
    net: { owd: 40, jitter: 15, ordered: false, spikeEveryMs: 4000, spikeMs: 300 },
    minFps: 55, maxRbPerS: 15, maxStallPct: 6, minVsyncOk: 92,
  },
  intercontinental: {
    label: 'Intercontinental (250 ms)',
    net: { owd: 125, jitter: 10, loss: 0.005, ordered: false },
    minFps: 57, maxRbPerS: 32, maxStallPct: 1,
  },
  'vps-douala': {
    label: 'Douala ↔ Douala via le relais UDP du VPS en Europe (320 ms, 1 % de pertes)',
    net: { owd: 160, jitter: 20, loss: 0.01, burst: 2, ordered: false },
    minFps: 52, maxRbPerS: 40, maxStallPct: 10,
  },
  'vps-ws-douala': {
    label: 'Douala ↔ Douala via le WebSocket du VPS, dernier recours (320 ms, 1 % de retransmissions)',
    net: { owd: 160, jitter: 20, loss: 0.01, burst: 2, ordered: true },
    minFps: 44, maxRbPerS: 40, maxStallPct: 25, minVsyncOk: 75,
  },
  'telephone-4g': {
    label: 'Téléphone lent (processeur ÷ 3) ↔ PC en 4G, coupures de 200 ms',
    net: { owd: 50, jitter: 15, ordered: false, spikeEveryMs: 7000, spikeMs: 200 },
    cpuGuest: 3,
    minFps: 44, maxRbPerS: 30, maxStallPct: 5, minVsyncOk: 78, maxAbsAdv: 4,
  },
  'telephone-sature': {
    label: 'Téléphone saturé (processeur ÷ 4) ↔ PC en 4G',
    net: { owd: 50, jitter: 15, ordered: false },
    cpuGuest: 4,
    // Avec le régulateur (p5) : avance du PC ≈ 3 f, PC figé ≈ 2 % ; sans : ≈ 8 f et 23-25 % (variantes/sans-regulateur.js)
    minFps: 40, maxRbPerS: 30, maxStallPct: 4, minVsyncOk: 70, maxAbsAdv: 4,
  },
  'onglet-masque': {
    label: 'Onglet de l’invité masqué 6 s en plein match (réseau local)',
    net: { owd: 5, jitter: 1, ordered: false },
    hideAtS: 12, hideForS: 6,
    minFps: 57, maxRbPerS: 16, maxStallPct: 1, minVsyncOk: 80,
  },
};

export const SETS = {
  // Avant un push qui touche au netplay : ≈ 6 min
  quick: { durS: 30, profiles: ['lan', '4g', 'cameroun-mobile', 'vps-douala', 'telephone-sature'] },
  // Avant une version : ≈ 15 min
  full: { durS: 45, profiles: Object.keys(PROFILES) },
  // Match de 5 minutes par profil : ≈ 1 h
  long: { durS: 300, profiles: Object.keys(PROFILES) },
};

export const SYNCTEST_ROMS = ['2020bb', 'mslug'];
