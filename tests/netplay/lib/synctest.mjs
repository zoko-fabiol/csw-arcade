// SyncTest sur le vrai cœur : le moteur rembobine régulièrement, rejoue, et compare l'état obtenu à celui
// de la première passe. Toute différence = le rollback n'est pas déterministe (désync assurée en ligne).
import { launchChromium } from './chromium.mjs';
import { startServer } from './server.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function runSyncTest({ rom, frames = 900, depth = 7, every = 9, port = 5199 }) {
  const server = await startServer(port);
  const browser = await launchChromium();
  const logs = [];
  try {
    const page = await browser.newPage();
    page.on('console', (m) => logs.push(`[${m.type()}] ${m.text()}`));
    page.on('pageerror', (e) => logs.push(`[pageerror] ${e.message}`));
    await page.goto(`http://127.0.0.1:${port}/__bench/solo.html?rom=${rom}`);
    const frame = await (await page.waitForSelector('#emu')).contentFrame();
    const t0 = Date.now();
    let ready = false;
    while (Date.now() - t0 < 90000) {
      ready = await frame
        .evaluate(() => {
          const m = typeof getWasmModule === 'function' ? getWasmModule() : null;
          return Boolean(window.EJS_emulator?.started && m?.MainLoop?.func && m?.AL?.currentCtx && window.__cswGgpoEngine);
        })
        .catch(() => false);
      if (ready) break;
      await sleep(500);
    }
    if (!ready) return { rom, verdict: 'ÉCHEC', error: 'le jeu ne démarre pas' };
    await sleep(5000); // passer l'écran de démarrage du jeu
    const rep = await frame.evaluate((o) => window.__cswGgpoEngine.runSyncTest(o), { frames, depth, every });
    const notes = logs.filter((l) => /SyncTest|Rollback interrompu|pageerror/.test(l) && !/Wake Lock/.test(l)).slice(0, 6);
    return { rom, ...rep, notes };
  } catch (e) {
    return { rom, verdict: 'ÉCHEC', error: e.message };
  } finally {
    await browser.close().catch(() => {});
    server.close();
  }
}
