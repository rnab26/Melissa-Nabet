/* La connexion qui expire en plein envoi (28 nov. 2026).

   Constaté sur l'iPhone de Raphaël : « new row violates row-level security policy » sur 29
   photos d'un lot de 65, et la même chose sur la synchro, levée à chaque fois par
   « Réessayer ». Cause lue dans supabase-js 2.119.2 : quand la session ne peut pas être lue
   (expirée, renouvellement lent ou raté), la requête part avec la clé publique, et le
   serveur refuse l'écriture d'un anonyme. Ce banc rejoue ces refus et exige :
   - une session qui expire bientôt est renouvelée AVANT le lot ;
   - un refus « connexion » en plein lot : la session est renouvelée et la photo renvoyée,
     aucune photo perdue, rien à toucher ;
   - si la connexion ne revient jamais : un message clair (pas « fichier illisible ») ;
   - la synchro refusée une fois repasse seule, sans bannière ;
   - une lecture anonyme (zéro ligne, zéro erreur) ne vide JAMAIS l'écran.

   Lancer (serveur sur la racine du dépôt, port 8899) :
     python3 -m http.server 8899 &   puis   node tests/connexion-expiree.test.mjs
*/
import { chromium } from 'playwright';

const URL_APP = process.env.APP_URL || 'http://127.0.0.1:8899/index.html';
const ok = [], ko = [];
const check = (name, pass, detail = '') => {
  (pass ? ok : ko).push(name);
  console.log((pass ? '  OK   ' : '  ECHEC') + ' ' + name + (detail ? ' — ' + detail : ''));
};

const browser = await chromium.launch({ executablePath: '/opt/pw-browsers/chromium' });
const page = await browser.newPage({ viewport: { width: 1180, height: 820 } });
const errors = [];
page.on('pageerror', e => errors.push('pageerror: ' + e.message));
await page.goto(URL_APP, { waitUntil: 'domcontentloaded' });
await page.waitForTimeout(1500);

/* Faux Supabase : une session qu'on fait expirer, et un serveur qui refuse l'écriture
   « anonyme » tant que la session n'a pas été renouvelée. */
await page.evaluate(() => {
  const files = new Map();
  window.__files = files;
  window.__etat = { perdue: false, renouvellements: 0, renouvellementPossible: true, expireDansS: 3600 };
  const refus = () => ({ error: { message: 'new row violates row-level security policy', statusCode: '403' } });
  window.__session = () => ({ access_token: 'jeton', expires_at: Math.floor(Date.now() / 1000) + window.__etat.expireDansS, user: { id: 'test-user' } });
  sb = {
    storage: {
      from: () => ({
        upload: async (path, blob) => {
          if (window.__etat.perdue) return refus();
          files.set(path, blob); return { error: null };
        },
        download: async (path) => files.has(path) ? { data: files.get(path), error: null } : { data: null, error: { message: 'Object not found' } },
        remove: async (paths) => { paths.forEach(p => files.delete(p)); return { error: null }; },
        list: async () => ({ data: [], error: null }),
      }),
    },
    from: () => ({ upsert: async () => ({ error: null }), delete: () => ({ in: async () => ({ error: null }) }), select: async () => ({ data: [], error: null }) }),
    auth: {
      getSession: async () => ({ data: { session: window.__etat.perdue ? null : window.__session() } }),
      refreshSession: async () => {
        window.__etat.renouvellements++;
        if (!window.__etat.renouvellementPossible) return { data: { session: null }, error: { message: 'réseau' } };
        window.__etat.perdue = false; window.__etat.expireDansS = 3600;
        return { data: { session: window.__session() }, error: null };
      },
    },
  };
  sbUser = { id: 'test-user', email: 'test@test' };
  ownerId = 'test-user';
  photoStore.attentesConnexion = [40, 80, 120, 200];   // le vrai calendrier dure ~40 s
  document.querySelectorAll('.login-wrap,#login-overlay,.login-overlay,#login-screen').forEach(e => e.style.display = 'none');
  showView('realisations'); newRealisation();
  _rzOpenId = realisations[0].id;
  window.__lot = async (prefixe, n, depart) => {
    const out = [];
    for (let i = 0; i < n; i++) {
      let s = (depart + i + 1) * 9301 + 49297; const a = () => (s = (s * 9301 + 49297) % 233280) / 233280;
      const c = document.createElement('canvas'); c.width = 1600; c.height = 1200; const x = c.getContext('2d');
      x.fillStyle = `hsl(${a() * 360},25%,65%)`; x.fillRect(0, 0, 1600, 1200);
      for (let k = 0; k < 8; k++) { x.fillStyle = `hsl(${a() * 360},30%,${15 + a() * 70}%)`; x.fillRect(a() * 1600, a() * 1200, 200 + a() * 600, 200 + a() * 500); }
      out.push(new File([await new Promise(r => c.toBlob(r, 'image/jpeg', 0.9))], `${prefixe}-${i + 1}.jpeg`, { type: 'image/jpeg' }));
      c.width = c.height = 0;
    }
    return out;
  };
});

// ── 1. SESSION QUI EXPIRE BIENTÔT : renouvelée AVANT le lot ──────────────────
const avant = await page.evaluate(async () => {
  window.__etat.expireDansS = 120;              // plus que 2 minutes
  const lot = await window.__lot('avant', 2, 0);
  await addPhotosToRealisation(realisations[0], lot);
  return { renouv: window.__etat.renouvellements, n: realisations[0].photos.length, bilan: _rzImportReport };
});
check('une session qui expire dans 2 min est renouvelée avant le lot', avant.renouv === 1, JSON.stringify(avant));
check('et les photos entrent', avant.n === 2 && !avant.bilan, String(avant.n));

// ── 2. CONNEXION PERDUE EN PLEIN LOT : renouvelée, la photo est renvoyée ──────
const milieu = await page.evaluate(async () => {
  const r = realisations[0], avantN = r.photos.length, renouvAvant = window.__etat.renouvellements;
  const lot = await window.__lot('milieu', 5, 10);
  /* Après la 2e photo, la session « tombe » : les envois partent anonymes et sont refusés. */
  const save = photoStore.save; let envois = 0;
  photoStore.save = async function (k, b) { envois++; if (envois === 5) window.__etat.perdue = true; return save.call(this, k, b); };
  await addPhotosToRealisation(r, lot);
  photoStore.save = save;
  return { ajoutees: r.photos.length - avantN, refus: (_rzImportReport && _rzImportReport.refus) || [], renouv: window.__etat.renouvellements - renouvAvant };
});
check('connexion perdue en plein lot : aucune photo refusée', milieu.refus.length === 0, JSON.stringify(milieu.refus));
check('les 5 photos sont entrées', milieu.ajoutees === 5, String(milieu.ajoutees));
check('la session a été renouvelée par l’app, sans « Réessayer »', milieu.renouv >= 1, milieu.renouv + ' renouvellement(s)');

// ── 3. LA CONNEXION NE REVIENT JAMAIS : un message clair ─────────────────────
const jamais = await page.evaluate(async () => {
  const r = realisations[0];
  window.__etat.perdue = true; window.__etat.renouvellementPossible = false;
  const lot = await window.__lot('jamais', 1, 20);
  await addPhotosToRealisation(r, lot);
  window.__etat.perdue = false; window.__etat.renouvellementPossible = true;
  return (_rzImportReport && _rzImportReport.refus) || [];
});
check('connexion jamais revenue : la raison dit « connexion à renouveler », pas « fichier illisible »',
  jamais.length === 1 && /connexion à renouveler/.test(jamais[0].why) && !/illisible/.test(jamais[0].why), JSON.stringify(jamais));

// ── 4. LA SYNCHRO REFUSÉE UNE FOIS REPASSE SEULE, SANS BANNIÈRE ──────────────
const synchro = await page.evaluate(async () => {
  let appels = 0;
  sb.from = () => ({
    upsert: async () => { appels++; return appels === 1 ? { error: { message: 'new row violates row-level security policy for table "app_data"', code: '42501' } } : { error: null }; },
    delete: () => ({ in: async () => ({ error: null }) }),
    select: async () => ({ data: [], error: null }),
  });
  cloudReady = true; lastSyncError = '';
  realisations[0].title = 'Titre changé pour la synchro';
  await cloudPush();
  const barre = document.getElementById('sync-error-bar');
  return { appels, erreur: lastSyncError, banniere: !!(barre && barre.classList.contains('show')) };
});
check('synchro refusée une fois : renvoyée tout de suite après renouvellement', synchro.appels === 2 && synchro.erreur === '', JSON.stringify(synchro));
check('et aucune bannière « Synchronisation impossible »', !synchro.banniere);

// ── 5. UNE LECTURE ANONYME NE VIDE JAMAIS L'ÉCRAN ────────────────────────────
const lecture = await page.evaluate(async () => {
  const client = { id: 'cl-dupont', name: 'Dupont' };
  clients = [client]; remoteClients = { 'cl-dupont': jsonStable(normalizeClient(client)) };
  sb.from = () => ({ select: async () => ({ data: [], error: null }), upsert: async () => ({ error: null }), delete: () => ({ in: async () => ({ error: null }) }) });
  window.__etat.renouvellementPossible = false;
  await loadAll();
  const r = { reste: clients.map(c => c.id), erreur: lastSyncError };
  window.__etat.renouvellementPossible = true;
  return r;
});
check('lecture anonyme (zéro ligne, zéro erreur) : les clients restent à l’écran', lecture.reste.includes('cl-dupont'), JSON.stringify(lecture));
check('et l’erreur est dite', /connexion à renouveler/.test(lecture.erreur), lecture.erreur);

check('aucune erreur JavaScript', errors.length === 0, errors.slice(0, 3).join(' | '));
await browser.close();
console.log(`\n${ok.length} OK, ${ko.length} échec(s)`);
process.exit(ko.length ? 1 : 0);
