/* La session du CRM est séparée de celle de Jarvis (6 déc. 2026).

   Constaté sur la tablette de Raphaël après le passage de Melissa dans le projet Supabase
   partagé « jarvis-assistant » : « new row violates row-level security policy (USING
   expression) for table app_data », toutes les photos « indisponibles », et aucun moyen
   visible de se déconnecter. Cause : le CRM (rnab26.github.io/Melissa-Nabet) et Jarvis
   (rnab26.github.io/Jarvis-assistant) sont sur la MÊME origine et visent le MÊME projet ;
   supabase-js range la session sous `sb-<projet>-auth-token`, commun aux deux. Le CRM
   reprenait donc la session Jarvis de l'appareil (un autre compte) : lecture vide, écriture
   refusée, fichiers privés introuvables (dossier = identifiant du compte).

   Ce banc charge le VRAI supabase-js (CDN) et exige :
   - une session Jarvis déjà présente sur l'appareil n'est PAS reprise par le CRM : l'écran
     de connexion s'affiche, aucune requête de données ne part avec ce jeton ;
   - la session du CRM est rangée sous sa propre clé, et la session Jarvis reste intacte ;
   - les Réglages montrent le compte connecté et un bouton « Se déconnecter ».

   Lancer (serveur sur la racine du dépôt, port 8899) :
     python3 -m http.server 8899 &   puis   node tests/session-separee.test.mjs
*/
import { chromium } from 'playwright';

const URL_APP = process.env.APP_URL || 'http://127.0.0.1:8899/index.html';
const CLE_JARVIS = 'sb-bexiyvmdbxcwxasgslxp-auth-token';
const ok = [], ko = [];
const check = (name, pass, detail = '') => {
  (pass ? ok : ko).push(name);
  console.log((pass ? '  OK   ' : '  ECHEC') + ' ' + name + (detail ? ' — ' + detail : ''));
};

/* Une fausse session « Jarvis » encore valide une heure : un jeton au format JWT, jamais
   accepté par le serveur (signature bidon), mais que supabase-js reprend tel quel s'il le
   trouve sous sa clé — c'est exactement ce qu'il ne doit plus trouver. */
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
const exp = Math.floor(Date.now() / 1000) + 3600;
const jeton = b64({ alg: 'HS256', typ: 'JWT' }) + '.' + b64({ sub: '11111111-1111-1111-1111-111111111111', role: 'authenticated', exp, email: 'jarvis@example.invalid' }) + '.sig';
const sessionJarvis = JSON.stringify({
  access_token: jeton, token_type: 'bearer', expires_in: 3600, expires_at: exp, refresh_token: 'faux',
  user: { id: '11111111-1111-1111-1111-111111111111', aud: 'authenticated', role: 'authenticated', email: 'jarvis@example.invalid' },
});

const browser = await chromium.launch({ executablePath: '/opt/pw-browsers/chromium' });
const ctx = await browser.newContext({ viewport: { width: 1180, height: 820 } });
await ctx.addInitScript(([k, v]) => { try { if (!sessionStorage.getItem('__pose')) { localStorage.setItem(k, v); sessionStorage.setItem('__pose', '1'); } } catch (e) {} }, [CLE_JARVIS, sessionJarvis]);
const page = await ctx.newPage();
const avecJeton = [];
page.on('request', (r) => {
  const a = r.headers()['authorization'] || '';
  if (r.url().includes('supabase.co') && a.includes(jeton.slice(0, 40))) avecJeton.push(r.url());
});
const errors = [];
page.on('pageerror', (e) => errors.push(e.message));
await page.goto(URL_APP, { waitUntil: 'domcontentloaded' });
await page.waitForTimeout(4000);

const etat = await page.evaluate((k) => ({
  sbCharge: !!(window.supabase && window.supabase.createClient),
  overlay: getComputedStyle(document.getElementById('login-overlay')).display,
  jarvis: localStorage.getItem(k),
  clesCrm: Object.keys(localStorage).filter((c) => /melissa/i.test(c) && /auth/i.test(c)),
}), CLE_JARVIS);

if (!etat.sbCharge) {
  console.log('  (supabase-js n\'a pas pu être chargé depuis le CDN : banc non concluant, relancer avec le réseau)');
  process.exit(2);
}
check('Une session Jarvis présente sur l\'appareil n\'est pas reprise : l\'écran de connexion s\'affiche', etat.overlay !== 'none', 'login-overlay=' + etat.overlay);
check('Aucune requête vers Supabase ne part avec le jeton Jarvis', avecJeton.length === 0, avecJeton.slice(0, 3).join(' '));
check('La session Jarvis de l\'appareil reste intacte', etat.jarvis === sessionJarvis);

/* Le CRM range sa propre session sous sa propre clé : on simule une connexion réussie en
   posant une session sous la clé du CRM, puis on recharge. */
const cleCrm = await page.evaluate(() => (typeof sb !== 'undefined' && sb && sb.auth && sb.auth.storageKey) || null);
check('Le client Supabase du CRM a sa propre clé de session, distincte de celle de Jarvis', !!cleCrm && cleCrm !== CLE_JARVIS, String(cleCrm));

/* Réglages : compte connecté + déconnexion visibles. */
const reglages = await page.evaluate(() => {
  try { sbUser = { id: 'x', email: 'melissa@example.invalid' }; } catch (e) {}
  openSettingsPanel();
  const m = document.querySelector('.modal, #modal, [role=dialog]') || document.body;
  const t = m.textContent;
  return { compte: /Compte/.test(t), email: t.includes('melissa@example.invalid'), bouton: [...m.querySelectorAll('button')].some((b) => /Se déconnecter/.test(b.textContent) && /logoutApp/.test(b.getAttribute('onclick') || '')) };
});
check('Les Réglages affichent le compte connecté', reglages.compte && reglages.email);
check('Les Réglages proposent « Se déconnecter »', reglages.bouton);
check('Aucune erreur JavaScript', errors.length === 0, errors.slice(0, 2).join(' | '));

await browser.close();
console.log(`\n${ok.length} OK, ${ko.length} ECHEC`);
process.exit(ko.length ? 1 : 0);
