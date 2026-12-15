// Visionneuse plein écran et taille des vignettes de la galerie (15 déc. 2026).
// Port 8899 : `node tests/visionneuse.test.mjs`. Captures : SHOTS=dossier node tests/visionneuse.test.mjs
import { chromium, devices } from 'playwright';

const URL_APP = process.env.APP_URL || 'http://127.0.0.1:8899/index.html';
const SHOTS = process.env.SHOTS || '';
const ok = [], ko = [];
const check = (name, pass, detail = '') => {
  (pass ? ok : ko).push(name);
  console.log((pass ? '  OK   ' : '  ECHEC') + ' ' + name + (detail ? ' — ' + detail : ''));
};

const browser = await chromium.launch({ executablePath: '/opt/pw-browsers/chromium',
  args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'] });
const ctx = await browser.newContext({ ...devices['Pixel 5'] });
const page = await ctx.newPage();
const errors = [];
page.on('pageerror', e => errors.push(e.message));
await page.goto(URL_APP, { waitUntil: 'domcontentloaded' });
await page.waitForTimeout(1500);

// Une réalisation de 12 photos, fichiers en mémoire (pas de cloud).
await page.evaluate(async () => {
  document.querySelectorAll('.login-wrap,#login-overlay,.login-overlay,#login-screen').forEach(e => e.style.display = 'none');
  store.set = async () => {};
  const jpeg = async (i, w, h) => { const c = document.createElement('canvas'); c.width = w; c.height = h;
    const g = c.getContext('2d'); const gr = g.createLinearGradient(0, 0, w, h);
    gr.addColorStop(0, `hsl(${i * 30},45%,72%)`); gr.addColorStop(1, `hsl(${i * 30 + 40},35%,38%)`);
    g.fillStyle = gr; g.fillRect(0, 0, w, h); g.fillStyle = 'rgba(255,255,255,.9)'; g.font = `bold ${h / 4}px sans-serif`;
    g.fillText(String(i + 1), w * 0.4, h * 0.6);
    return await new Promise(r => c.toBlob(r, 'image/jpeg', 0.85)); };
  const r = normalizeRealisation({ title: 'Penthouse test' });
  for (let i = 0; i < 12; i++) {
    const pid = 'ph' + i, port = i % 3 === 1;
    const [w, h] = port ? [960, 1280] : [1280, 960];
    photoStore._keep(fullKey(pid), await jpeg(i, w, h));
    photoStore._keep(thumbKey(pid), await jpeg(i, w / 4, h / 4));
    r.photos.push({ id: pid, name: `IMG_06${10 + i}.jpeg`, caption: i === 2 ? 'Salon, vue sur la mer' : '', w, h, edit: blankEdit(), createdAt: Date.now() });
  }
  r.cover = 'ph0';
  realisations.push(r); window.__rid = r.id; _rzOpenId = r.id;
  showView('realisations'); renderRealisations();
});
await page.waitForTimeout(600);

// --- Taille des vignettes
const tailles = await page.evaluate(() => {
  const seg = [...document.querySelectorAll('.rz-taille-seg button')].map(b => b.textContent.trim());
  const cols = () => getComputedStyle(document.querySelector('#rz-body .rz-photos')).gridTemplateColumns.split(' ').length;
  const avant = cols();
  document.querySelector('[data-taille="petites"]').click(); const petites = cols();
  document.querySelector('[data-taille="grandes"]').click(); const grandes = cols();
  let garde = ''; try { garde = localStorage.getItem('rz-taille-vignettes'); } catch (e) {}
  return { seg, avant, petites, grandes, garde, n: document.querySelector('.rz-taille-n').textContent };
});
check('Galerie : trois tailles de vignettes proposées', JSON.stringify(tailles.seg) === '["Petites","Moyennes","Grandes"]', JSON.stringify(tailles.seg));
check('Galerie : « Petites » montre plus de photos par ligne, « Grandes » une seule sur téléphone',
  tailles.petites > tailles.avant && tailles.grandes === 1, `${tailles.avant} → ${tailles.petites} / ${tailles.grandes}`);
check('Galerie : le choix est gardé sur l’appareil', tailles.garde === 'grandes', tailles.garde);
check('Galerie : le nombre de photos est affiché', /12 photos/.test(tailles.n), tailles.n);
if (SHOTS) {
  await page.evaluate(() => document.querySelector('[data-taille="petites"]').click());
  await page.evaluate(() => document.querySelector('.rz-taille').scrollIntoView({ block: 'start' }));
  await page.waitForTimeout(500);
  await page.screenshot({ path: SHOTS + '/galerie-petites.png' });
  await page.evaluate(() => document.querySelector('[data-taille="moyennes"]').click());
}

// --- Toucher une photo ouvre la visionneuse, pas l'éditeur
await page.evaluate(() => document.querySelectorAll('#rz-body .rz-ph .rz-ph-vue')[2].click());
await page.waitForTimeout(900);
const ouvert = await page.evaluate(() => {
  const v = document.getElementById('visio'); if (!v) return null;
  const im = v.querySelector('.visio-img').getBoundingClientRect();
  return { pos: v.querySelector('.visio-pos').textContent, editeur: !!document.getElementById('ed-modal'),
    legende: v.querySelector('.visio-legende').textContent, largeur: im.width, hauteur: im.height,
    ecranL: innerWidth, ecranH: innerHeight, pleine: v.querySelector('.visio-img').src.startsWith('blob:') && !v.querySelector('.visio-img').classList.contains('flou'),
    minis: v.querySelectorAll('.visio-mini').length, active: v.querySelector('.visio-mini.on') && v.querySelector('.visio-mini.on').dataset.pid };
});
check('Toucher une photo ouvre la visionneuse plein écran (et pas l’éditeur)', ouvert && !ouvert.editeur, JSON.stringify(ouvert));
check('La photo occupe toute la largeur de l’écran', ouvert && ouvert.largeur >= ouvert.ecranL - 2, ouvert && `${Math.round(ouvert.largeur)} px sur ${ouvert.ecranL}`);
check('Position « 3 / 12 » et légende affichées', ouvert && ouvert.pos === '3 / 12' && ouvert.legende === 'Salon, vue sur la mer', ouvert && ouvert.pos + ' · ' + ouvert.legende);
check('La pleine définition remplace la vignette', ouvert && ouvert.pleine);
check('Bandeau : une vignette par photo, la photo affichée en surbrillance', ouvert && ouvert.minis === 12 && ouvert.active === 'ph2');
if (SHOTS) await page.screenshot({ path: SHOTS + '/visionneuse.png' });

// --- Balayer à gauche → photo suivante ; à droite → précédente
const balayer = (dx) => page.evaluate(async (dx) => {
  const sc = document.querySelector('.visio-scene'); const R = sc.getBoundingClientRect();
  const y = R.top + R.height / 2, x0 = R.left + R.width / 2;
  const t = (x) => new Touch({ identifier: 1, target: sc, clientX: x, clientY: y });
  sc.dispatchEvent(new TouchEvent('touchstart', { touches: [t(x0)], changedTouches: [t(x0)], bubbles: true, cancelable: true }));
  for (let k = 1; k <= 5; k++) sc.dispatchEvent(new TouchEvent('touchmove', { touches: [t(x0 + dx * k / 5)], changedTouches: [t(x0 + dx * k / 5)], bubbles: true, cancelable: true }));
  sc.dispatchEvent(new TouchEvent('touchend', { touches: [], changedTouches: [t(x0 + dx)], bubbles: true, cancelable: true }));
  await new Promise(r => setTimeout(r, 500));
  return document.querySelector('.visio-pos').textContent;
}, dx);
const apresGauche = await balayer(-160);
const apresDroite = await balayer(160);
check('Balayer vers la gauche : photo suivante', apresGauche === '4 / 12', apresGauche);
check('Balayer vers la droite : photo précédente', apresDroite === '3 / 12', apresDroite);
const petitGeste = await balayer(-20);
check('Un petit glissement ne change pas de photo', petitGeste === '3 / 12', petitGeste);

// --- Double-toucher : zoom, puis retour
const zoom = await page.evaluate(async () => {
  const sc = document.querySelector('.visio-scene'); const R = sc.getBoundingClientRect();
  const tap = () => { const t = new Touch({ identifier: 2, target: sc, clientX: R.left + R.width / 2, clientY: R.top + R.height / 2 });
    sc.dispatchEvent(new TouchEvent('touchstart', { touches: [t], changedTouches: [t], bubbles: true, cancelable: true }));
    sc.dispatchEvent(new TouchEvent('touchend', { touches: [], changedTouches: [t], bubbles: true, cancelable: true })); };
  tap(); await new Promise(r => setTimeout(r, 80)); tap();
  await new Promise(r => setTimeout(r, 300));
  const z1 = _visio.zoom;
  tap(); await new Promise(r => setTimeout(r, 80)); tap();
  await new Promise(r => setTimeout(r, 300));
  return { z1, z2: _visio.zoom };
});
check('Double-toucher zoome, double-toucher à nouveau revient', zoom.z1 > 2 && zoom.z2 === 1, JSON.stringify(zoom));

// --- Bandeau, clavier, Retoucher, fermeture
const nav = await page.evaluate(async () => {
  document.querySelectorAll('.visio-mini')[9].click(); await new Promise(r => setTimeout(r, 300));
  const viaBande = document.querySelector('.visio-pos').textContent;
  document.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight' })); await new Promise(r => setTimeout(r, 300));
  const viaClavier = document.querySelector('.visio-pos').textContent;
  document.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight' })); await new Promise(r => setTimeout(r, 300));
  document.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight' })); await new Promise(r => setTimeout(r, 300));
  const butee = document.querySelector('.visio-pos').textContent;
  const suivantCache = document.querySelector('[data-next]').disabled;
  document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })); await new Promise(r => setTimeout(r, 300));
  const ferme = !document.getElementById('visio');
  const surligne = document.querySelector('#rz-body .rz-ph.rz-vu');
  return { viaBande, viaClavier, butee, suivantCache, ferme, revient: surligne && surligne.dataset.pid };
});
check('Bandeau : toucher une vignette y va directement', nav.viaBande === '10 / 12', nav.viaBande);
check('Clavier : flèche droite → suivante, s’arrête à la dernière', nav.viaClavier === '11 / 12' && nav.butee === '12 / 12' && nav.suivantCache, JSON.stringify(nav));
check('Échap ferme, et la galerie revient sur la dernière photo regardée', nav.ferme && nav.revient === 'ph11', nav.revient);

const retouche = await page.evaluate(async () => {
  openVisionneuse(window.__rid, 'ph5'); await new Promise(r => setTimeout(r, 400));
  document.querySelector('#visio [data-retoucher]').click(); await new Promise(r => setTimeout(r, 900));
  const ed = !!document.getElementById('ed-modal'), visio = !!document.getElementById('visio');
  const titre = (document.querySelector('#ed-modal .ed-title') || {}).textContent;
  closePhotoEditor();
  return { ed, visio, titre };
});
check('« ✎ Retoucher » ouvre l’éditeur sur la photo affichée', retouche.ed && !retouche.visio && retouche.titre === 'IMG_0615.jpeg', JSON.stringify(retouche));
check('Aucune erreur JavaScript', !errors.length, errors.join(' | '));

await browser.close();
console.log(`\n===== VISIONNEUSE : ${ok.length} OK, ${ko.length} ECHEC =====`);
process.exit(ko.length ? 1 : 0);
