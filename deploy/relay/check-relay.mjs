// Vérifie un relais TURN de CSW-Arcade (phase 5) : il répond en STUN (et en combien de temps depuis ce poste), et,
// si le secret est fourni sur l'entrée standard, il accepte les identifiants éphémères du jeu (allocation TURN UDP).
//
//   node deploy/relay/check-relay.mjs 203.0.113.7
//   ssh root@2.24.63.111 cat /etc/coturn.secret | node deploy/relay/check-relay.mjs 203.0.113.7
//
// Le secret n'est jamais affiché ; l'allocation d'essai est libérée tout de suite.
import dgram from 'node:dgram';
import crypto from 'node:crypto';

const host = process.argv[2];
const port = Number(process.argv[3] || 3478);
if (!host) {
  console.error('Usage : node deploy/relay/check-relay.mjs <ip> [port]   (secret TURN facultatif sur l’entrée standard)');
  process.exit(2);
}

const MAGIC = 0x2112a442;
const ATTR = { USERNAME: 0x0006, MESSAGE_INTEGRITY: 0x0008, ERROR_CODE: 0x0009, REALM: 0x0014, NONCE: 0x0015, XOR_RELAYED_ADDRESS: 0x0016, REQUESTED_TRANSPORT: 0x0019, XOR_MAPPED_ADDRESS: 0x0020, LIFETIME: 0x000d, FINGERPRINT: 0x8028 };

function attr(type, value) {
  const pad = (4 - (value.length % 4)) % 4;
  const b = Buffer.alloc(4 + value.length + pad);
  b.writeUInt16BE(type, 0);
  b.writeUInt16BE(value.length, 2);
  value.copy(b, 4);
  return b;
}

function message(type, attrs, { key } = {}) {
  const tid = crypto.randomBytes(12);
  let body = Buffer.concat(attrs);
  const header = Buffer.alloc(20);
  header.writeUInt16BE(type, 0);
  header.writeUInt32BE(MAGIC, 4);
  tid.copy(header, 8);
  if (key) {
    // MESSAGE-INTEGRITY : HMAC-SHA1 sur l'en-tête (longueur comptant cet attribut) et les attributs qui précèdent
    header.writeUInt16BE(body.length + 24, 2);
    const mac = crypto.createHmac('sha1', key).update(Buffer.concat([header, body])).digest();
    body = Buffer.concat([body, attr(ATTR.MESSAGE_INTEGRITY, mac)]);
  }
  header.writeUInt16BE(body.length, 2);
  return { buf: Buffer.concat([header, body]), tid };
}

function parse(buf) {
  const type = buf.readUInt16BE(0);
  const len = buf.readUInt16BE(2);
  const tid = buf.subarray(8, 20);
  const attrs = new Map();
  for (let o = 20; o + 4 <= 20 + len; ) {
    const t = buf.readUInt16BE(o);
    const l = buf.readUInt16BE(o + 2);
    attrs.set(t, buf.subarray(o + 4, o + 4 + l));
    o += 4 + l + ((4 - (l % 4)) % 4);
  }
  return { type, tid, attrs };
}

function xorAddress(v) {
  const p = v.readUInt16BE(2) ^ (MAGIC >>> 16);
  const ip = [0, 1, 2, 3].map((i) => v[4 + i] ^ ((MAGIC >>> (24 - 8 * i)) & 0xff)).join('.');
  return `${ip}:${p}`;
}

const sock = dgram.createSocket('udp4');
function request(msg, timeoutMs = 2000) {
  return new Promise((resolve) => {
    const t0 = process.hrtime.bigint();
    const onMsg = (buf) => {
      if (buf.length < 20 || !buf.subarray(8, 20).equals(msg.tid)) return;
      cleanup();
      resolve({ ...parse(buf), ms: Number(process.hrtime.bigint() - t0) / 1e6 });
    };
    const timer = setTimeout(() => {
      cleanup();
      resolve(null);
    }, timeoutMs);
    const cleanup = () => {
      clearTimeout(timer);
      sock.off('message', onMsg);
    };
    sock.on('message', onMsg);
    sock.send(msg.buf, port, host);
  });
}

async function readStdinSecret() {
  if (process.stdin.isTTY) return '';
  const chunks = [];
  for await (const c of process.stdin) chunks.push(c);
  return Buffer.concat(chunks).toString('utf8').trim();
}

// Requête avec nouvel essai : un datagramme UDP perdu ne doit pas faire conclure à une panne
async function requestRetry(build, tries = 3) {
  for (let i = 0; i < tries; i++) {
    const r = await request(build());
    if (r) return r;
  }
  return null;
}

let ok = true;
const rtts = [];
for (let i = 0; i < 5; i++) {
  const r = await request(message(0x0001, []));
  if (r && r.type === 0x0101) rtts.push(r.ms);
}
if (rtts.length === 0) {
  console.log(`✘ STUN : aucune réponse de ${host}:${port} (UDP bloqué par le pare-feu du fournisseur, ou coturn arrêté)`);
  ok = false;
} else {
  rtts.sort((a, b) => a - b);
  console.log(`✔ STUN : ${host}:${port} répond, aller-retour ${Math.round(rtts[0])} ms (médiane ${Math.round(rtts[Math.floor(rtts.length / 2)])} ms) depuis ce poste`);
}

const secret = await readStdinSecret();
if (!secret) {
  console.log('  (TURN non testé : passez le secret sur l’entrée standard pour vérifier les identifiants du jeu)');
} else if (ok) {
  const username = `${Math.floor(Date.now() / 1000) + 600}:cswcheck`;
  const password = crypto.createHmac('sha1', secret).update(username).digest('base64');
  const transport = attr(ATTR.REQUESTED_TRANSPORT, Buffer.from([17, 0, 0, 0]));
  const first = await requestRetry(() => message(0x0003, [transport]));
  const realm = first?.attrs.get(ATTR.REALM);
  const nonce = first?.attrs.get(ATTR.NONCE);
  if (process.env.CHECK_RELAY_DEBUG) console.log('  défi :', first && first.type.toString(16), [...(first?.attrs.keys() || [])].map((k) => k.toString(16)));
  if (!first || !realm || !nonce) {
    console.log(first ? '✘ TURN : pas de défi d’authentification (ce serveur n’est pas un relais TURN configuré)' : '✘ TURN : aucune réponse à la demande d’allocation');
    ok = false;
  } else {
    const key = crypto.createHash('md5').update(`${username}:${realm.toString()}:${password}`).digest();
    const auth = [attr(ATTR.USERNAME, Buffer.from(username)), attr(ATTR.REALM, realm), attr(ATTR.NONCE, nonce)];
    const r = await requestRetry(() => message(0x0003, [transport, ...auth], { key }));
    if (process.env.CHECK_RELAY_DEBUG) console.log('  réponse :', r && r.type.toString(16), [...(r?.attrs.keys() || [])].map((k) => k.toString(16)));
    if (r?.type === 0x0103) {
      const relayed = r.attrs.get(ATTR.XOR_RELAYED_ADDRESS);
      console.log(`✔ TURN : allocation acceptée avec les identifiants du jeu (realm ${realm.toString()}), adresse relayée ${relayed ? xorAddress(relayed) : '?'}`);
      const lifetime0 = attr(ATTR.LIFETIME, Buffer.from([0, 0, 0, 0]));
      await request(message(0x0004, [lifetime0, ...auth], { key }), 1000);
    } else {
      const err = r?.attrs.get(ATTR.ERROR_CODE);
      const code = err ? err[2] * 100 + err[3] : '?';
      console.log(`✘ TURN : allocation refusée (code ${code}${code === 401 ? ' : secret différent de celui du VPS principal' : ''})`);
      ok = false;
    }
  }
}
sock.close();
process.exit(ok ? 0 : 1);
