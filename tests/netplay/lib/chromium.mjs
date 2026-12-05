// Chromium sans écran pour le banc netplay, via playwright-core (pas une dépendance du projet :
// le déploiement n'a pas à le télécharger). Ordre de recherche :
//   1. variable d'environnement PLAYWRIGHT_CORE (chemin du dossier playwright-core) ;
//   2. playwright-core ou playwright installés dans node_modules ;
//   3. le cache npx (après un « npx playwright-core install chromium »).
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);

function fromNpxCache() {
  const roots = [
    process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'npm-cache', '_npx'),
    path.join(os.homedir(), '.npm', '_npx'),
  ].filter(Boolean);
  const found = [];
  for (const root of roots) {
    let dirs = [];
    try {
      dirs = fs.readdirSync(root);
    } catch {
      continue;
    }
    for (const d of dirs) {
      const pkg = path.join(root, d, 'node_modules', 'playwright-core');
      try {
        found.push({ pkg, mtime: fs.statSync(path.join(pkg, 'package.json')).mtimeMs });
      } catch {
        /* pas de playwright-core ici */
      }
    }
  }
  found.sort((a, b) => b.mtime - a.mtime);
  return found.map((f) => f.pkg);
}

// Toutes les versions de Playwright trouvées (plusieurs peuvent coexister, chacune attend SON navigateur)
let modules = null;
export function loadPlaywright() {
  if (modules) return modules;
  const candidates = [process.env.PLAYWRIGHT_CORE, 'playwright-core', 'playwright', ...fromNpxCache()].filter(Boolean);
  const found = [];
  for (const c of candidates) {
    try {
      const pw = require(c);
      if (pw?.chromium && !found.includes(pw)) found.push(pw);
    } catch {
      /* candidat suivant */
    }
  }
  if (!found.length) {
    throw new Error(
      'playwright-core introuvable. Installez-le une fois avec : npx -y playwright-core install chromium\n' +
        '(ou indiquez son dossier dans la variable PLAYWRIGHT_CORE).'
    );
  }
  return (modules = found);
}

// Lance le premier Playwright dont le navigateur est déjà téléchargé (aucun téléchargement automatique)
let working = null;
export async function launchChromium() {
  const list = working ? [working] : loadPlaywright();
  let lastErr = null;
  for (const pw of list) {
    try {
      const browser = await pw.chromium.launch(LAUNCH_OPTIONS);
      working = pw;
      return browser;
    } catch (e) {
      lastErr = e;
      if (!/Executable doesn't exist|playwright install/i.test(e.message)) throw e;
    }
  }
  throw new Error(
    `Aucun navigateur Playwright téléchargé : npx -y playwright-core install chromium\n(${String(lastErr?.message || '').split('\n')[0]})`
  );
}

const LAUNCH_OPTIONS = {
  headless: true,
  args: [
    '--autoplay-policy=no-user-gesture-required',
    // Rendu WebGL logiciel : identique sur toutes les machines, un peu pessimiste
    '--use-angle=swiftshader',
    '--enable-unsafe-swiftshader',
    '--ignore-gpu-blocklist',
    // Deux joueurs = deux onglets en arrière-plan l'un de l'autre : ne pas les ralentir
    '--disable-background-timer-throttling',
    '--disable-renderer-backgrounding',
    '--disable-backgrounding-occluded-windows',
  ],
};
