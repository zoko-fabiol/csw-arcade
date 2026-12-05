// Tests de l'étirement du son (CswAudioStretcher, extrait tel quel de emu-frame.html) : node --test tests/netplay/etirement-son.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const html = fs.readFileSync(path.join(here, '../../public/app/stages/emu-frame.html'), 'utf8');
const start = html.indexOf('class CswAudioStretcher');
const end = html.indexOf('class CswGgpoEngine');
assert.ok(start > 0 && end > start, 'CswAudioStretcher introuvable dans emu-frame.html');
const CswAudioStretcher = new Function(`${html.slice(start, end)}; return CswAudioStretcher;`)();

const SR = 44100;
const CHUNK = 256; // taille des tampons OpenAL de RetroArch

// Musique de synthèse : accord + vibrato + attaques, stéréo
function signal(seconds) {
  const n = Math.round(seconds * SR);
  const l = new Float32Array(n);
  const r = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const t = i / SR;
    const env = 0.6 + 0.4 * Math.exp(-((t * 4) % 1) * 6);
    const v = Math.sin(2 * Math.PI * 220 * t + 0.5 * Math.sin(2 * Math.PI * 5 * t)) * 0.3 +
      Math.sin(2 * Math.PI * 330 * t) * 0.2 + Math.sin(2 * Math.PI * 523 * t) * 0.1;
    l[i] = v * env;
    r[i] = (v * 0.8 + Math.sin(2 * Math.PI * 110 * t) * 0.1) * env;
  }
  return [l, r];
}

function run(ratio, seconds, { drain = false } = {}) {
  const [l, r] = signal(seconds);
  const st = new CswAudioStretcher(SR, 2);
  const outL = [];
  const outR = [];
  let ms = 0;
  for (let i = 0; i + CHUNK <= l.length; i += CHUNK) {
    const t0 = performance.now();
    st.push([l.subarray(i, i + CHUNK), r.subarray(i, i + CHUNK)], CHUNK);
    st.process(1 / ratio);
    const n = st.outLen;
    const dst = [new Float32Array(n), new Float32Array(n)];
    st.pull(dst, n);
    ms += performance.now() - t0;
    outL.push(dst[0]);
    outR.push(dst[1]);
  }
  if (drain) {
    const rest = st.drainAll();
    outL.push(rest[0]);
    outR.push(rest[1]);
  }
  const cat = (parts) => {
    const n = parts.reduce((a, p) => a + p.length, 0);
    const x = new Float32Array(n);
    let o = 0;
    for (const p of parts) { x.set(p, o); o += p.length; }
    return x;
  };
  return { inL: l, inR: r, outL: cat(outL), outR: cat(outR), ms, st };
}

const maxStep = (x) => {
  let m = 0;
  for (let i = 1; i < x.length; i++) m = Math.max(m, Math.abs(x[i] - x[i - 1]));
  return m;
};

test('×1 : le son ressort identique (aucune altération quand le match tourne à vitesse normale)', () => {
  const { inL, inR, outL, outR } = run(1, 2, { drain: true });
  const n = Math.floor(inL.length / CHUNK) * CHUNK;
  assert.equal(outL.length, n);
  let err = 0;
  for (let i = 0; i < n; i++) err = Math.max(err, Math.abs(outL[i] - inL[i]), Math.abs(outR[i] - inR[i]));
  assert.ok(err < 1e-6, `écart max ${err}`);
});

for (const ratio of [1.3, 1.7, 2.2]) {
  test(`×${ratio} : durée étirée d'autant, sans claquement`, () => {
    const { inL, outL, outR, ms } = run(ratio, 6);
    const got = outL.length / inL.length;
    assert.ok(Math.abs(got - ratio) / ratio < 0.03, `étirement obtenu ×${got.toFixed(3)}`);
    // Un raccord mal placé se voit comme un saut d'un échantillon à l'autre bien plus grand que dans le signal d'origine
    const ref = maxStep(inL);
    assert.ok(maxStep(outL) < ref * 1.6, `saut max ${maxStep(outL).toFixed(4)} contre ${ref.toFixed(4)} à l'origine`);
    assert.ok(maxStep(outR) < ref * 1.6);
    const msPerSec = ms / 6;
    console.log(`  ×${ratio} : ${msPerSec.toFixed(2)} ms de calcul par seconde de son`);
    assert.ok(msPerSec < 20, `trop coûteux : ${msPerSec.toFixed(1)} ms/s`);
  });
}

test('sortie entrelacée (envoi au fil audio) : mêmes échantillons que la sortie par canal', () => {
  const [l, r] = signal(1);
  const a = new CswAudioStretcher(SR, 2);
  const b = new CswAudioStretcher(SR, 2);
  for (let i = 0; i + CHUNK <= l.length; i += CHUNK) {
    for (const st of [a, b]) {
      st.push([l.subarray(i, i + CHUNK), r.subarray(i, i + CHUNK)], CHUNK);
      st.process(1 / 1.5);
    }
    const n = a.outLen;
    assert.equal(b.outLen, n);
    const planar = [new Float32Array(n), new Float32Array(n)];
    a.pull(planar, n);
    const inter = new Float32Array(2 * n);
    b.pullInterleaved(inter, n);
    for (let k = 0; k < n; k++) {
      assert.equal(inter[2 * k], planar[0][k]);
      assert.equal(inter[2 * k + 1], planar[1][k]);
    }
  }
});

test('fin de l’étirement : raccord sans trou ni saut avec le son qui suit', () => {
  const [l, r] = signal(3);
  const st = new CswAudioStretcher(SR, 2);
  const outs = [];
  const cut = 300 * CHUNK; // ~1,7 s étiré, puis retour au son normal
  for (let i = 0; i < cut; i += CHUNK) {
    st.push([l.subarray(i, i + CHUNK), r.subarray(i, i + CHUNK)], CHUNK);
    st.process(1 / 1.6);
    const n = st.outLen;
    const d = [new Float32Array(n), new Float32Array(n)];
    st.pull(d, n);
    outs.push(d[0]);
  }
  outs.push(st.drainAll()[0]);
  outs.push(l.subarray(cut)); // la suite, telle quelle
  const all = new Float32Array(outs.reduce((a, p) => a + p.length, 0));
  let o = 0;
  for (const p of outs) { all.set(p, o); o += p.length; }
  assert.ok(maxStep(all) < maxStep(l) * 1.6, `saut max ${maxStep(all).toFixed(4)}`);
  assert.equal(st.inLen, 0);
  assert.equal(st.outLen, 0);
});
