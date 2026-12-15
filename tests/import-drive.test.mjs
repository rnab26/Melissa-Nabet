// Import « Depuis Drive ou Fichiers » (15 déc. 2026).
// Sur Android, Chrome n'ouvre le sélecteur de FICHIERS (celui qui propose Google Drive) que si
// l'un des types acceptés n'est pas une image. Ce test vérifie la tuile, le type demandé au
// sélecteur, et que seuls les fichiers images atteignent l'import.
// Port 8899 : `node tests/import-drive.test.mjs`.
import { chromium } from 'playwright';

const URL_APP = process.env.APP_URL || 'http://127.0.0.1:8899/index.html';
const ok = [], ko = [];
const check = (name, pass, detail = '') => {
  (pass ? ok : ko).push(name);
  console.log((pass ? '  OK   ' : '  ECHEC') + ' ' + name + (detail ? ' — ' + detail : ''));
};

const browser = await chromium.launch({ executablePath: '/opt/pw-browsers/chromium' });
const page = await browser.newPage({ viewport: { width: 412, height: 900 } });
const errors = [];
page.on('pageerror', e => errors.push(e.message));
await page.goto(URL_APP, { waitUntil: 'domcontentloaded' });
await page.waitForTimeout(1500);

const res = await page.evaluate(async () => {
  document.querySelectorAll('.login-wrap,#login-overlay,.login-overlay,#login-screen').forEach(e => e.style.display = 'none');
  const r = normalizeRealisation ? normalizeRealisation({ title: 'Test Drive' }) : { id: 'rtest', title: 'Test Drive', photos: [] };
  realisations.push(r); _rzOpenId = r.id;
  try { showTab && showTab('realisations'); } catch (e) {}
  renderRealisations();
  const tuiles = [...document.querySelectorAll('.rz-add')].map(b => b.textContent.trim());

  // On intercepte l'entrée fichier au moment où elle est cliquée.
  let capte = null;
  const clickOrig = HTMLInputElement.prototype.click;
  HTMLInputElement.prototype.click = function () { if (this.type === 'file') capte = this; else clickOrig.call(this); };
  let recus = null;
  const addOrig = window.addPhotosToRealisation;
  window.addPhotosToRealisation = async (_r, files) => { recus = Array.from(files).map(f => f.name); };
  document.querySelector('.rz-add-drive').click();
  HTMLInputElement.prototype.click = clickOrig;
  const accept = capte ? capte.accept : '';
  const multiple = capte ? capte.multiple : false;

  const dt = new DataTransfer();
  dt.items.add(new File(['x'], 'salon.jpg', { type: 'image/jpeg' }));
  dt.items.add(new File(['x'], 'plan.pdf', { type: 'application/pdf' }));
  dt.items.add(new File(['x'], 'cuisine.HEIC', { type: '' }));
  dt.items.add(new File(['x'], 'notes.txt', { type: '' }));
  capte.files = dt.files;
  capte.dispatchEvent(new Event('change'));
  await new Promise(x => setTimeout(x, 100));
  const toastTxt = (document.getElementById('toast') || {}).textContent || '';
  window.addPhotosToRealisation = addOrig;

  // Le bouton habituel ne change pas : galerie de photos.
  let capte2 = null;
  HTMLInputElement.prototype.click = function () { if (this.type === 'file') capte2 = this; else clickOrig.call(this); };
  document.querySelector('.rz-add:not(.rz-add-drive)').click();
  HTMLInputElement.prototype.click = clickOrig;
  return { tuiles, accept, multiple, recus, toastTxt, acceptGalerie: capte2 ? capte2.accept : '' };
});

check('La tuile « Depuis Drive ou Fichiers » suit « Ajouter des photos »',
  /Ajouter des photos/.test(res.tuiles[0]) && /Depuis Drive ou Fichiers/.test(res.tuiles[1]), JSON.stringify(res.tuiles));
check('Le sélecteur Drive demande aussi un type non-image (sinon Android ouvre la galerie)',
  /image\/\*/.test(res.accept) && res.accept.split(',').some(t => !/^image\//.test(t.trim())), res.accept);
check('Plusieurs fichiers à la fois', res.multiple === true);
check('Seules les images atteignent l’import (JPEG typé, HEIC sans type)',
  JSON.stringify(res.recus) === JSON.stringify(['salon.jpg', 'cuisine.HEIC']), JSON.stringify(res.recus));
check('Les fichiers écartés sont annoncés', /2 fichiers ignorés/.test(res.toastTxt), res.toastTxt);
check('Le bouton habituel reste sur la galerie (image/* seul)', res.acceptGalerie === 'image/*', res.acceptGalerie);

// --- SUIVI FLOTTANT (15 déc. 2026) : visible où qu'on soit dans la page, y compris pendant
//     que le téléphone récupère les fichiers (Drive) avant de les remettre à la page.
const suivi = await page.evaluate(async () => {
  const vu = () => { const e = document.getElementById('import-flottant'); if (!e) return null;
    const b = e.getBoundingClientRect();
    return { txt: e.querySelector('.if-txt').textContent, sub: e.querySelector('.if-sub').textContent,
             dansEcran: b.top >= 0 && b.bottom <= innerHeight && b.height > 0 }; };
  // 1. sélecteur refermé, fichiers pas encore arrivés
  let capte = null;
  const clickOrig = HTMLInputElement.prototype.click;
  HTMLInputElement.prototype.click = function () { if (this.type === 'file') capte = this; else clickOrig.call(this); };
  document.querySelector('.rz-add-drive').click();
  HTMLInputElement.prototype.click = clickOrig;
  window.dispatchEvent(new Event('focus'));
  await new Promise(x => setTimeout(x, 900));
  const attente = vu();
  const entreeGardee = !!capte.parentNode;
  // 2. annulation réelle : le panneau s'en va
  capte.dispatchEvent(new Event('cancel'));
  await new Promise(x => setTimeout(x, 50));
  const apresAnnul = vu();
  // 3. import en cours, page défilée tout en bas puis tout en haut
  _rzImport = { total: 80, done: 0, name: 'IMG_0001.jpg', etape: 'Préparation de l’import de 80 photos…' };
  paintImportProgress();
  const prep = vu();
  _rzImport.etape = ''; _rzImport.debut = Date.now() - 20000; _rzImport.done = 10; _rzImport.name = 'IMG_0011.jpg';
  window.scrollTo(0, document.body.scrollHeight); paintImportProgress();
  const enBas = vu();
  window.scrollTo(0, 0); await new Promise(x => setTimeout(x, 50));
  const enHaut = vu();
  _rzImport = null; importFlottant();
  return { attente, entreeGardee, apresAnnul, prep, enBas, enHaut, fin: vu() };
});
check('Retour du sélecteur sans fichiers : « Récupération des fichiers… » s’affiche',
  suivi.attente && /Récupération/.test(suivi.attente.txt) && suivi.attente.dansEcran, JSON.stringify(suivi.attente));
check('L’entrée fichier est gardée pendant l’attente (un fichier de Drive arrive tard)', suivi.entreeGardee);
check('Annulation du sélecteur : le panneau disparaît', suivi.apresAnnul === null);
check('Préparation annoncée avant la première photo', suivi.prep && /Préparation/.test(suivi.prep.txt), JSON.stringify(suivi.prep));
check('Pendant l’import : « Photo 11 sur 80 », temps restant, visible en bas de page',
  suivi.enBas && /Photo 11 sur 80/.test(suivi.enBas.txt) && /encore environ/.test(suivi.enBas.sub) && suivi.enBas.dansEcran, JSON.stringify(suivi.enBas));
check('… et toujours visible en haut de page', suivi.enHaut && suivi.enHaut.dansEcran);
check('Fin de l’import : le panneau flottant s’en va', suivi.fin === null);

// --- IMPORT EN PARALLÈLE (15 déc. 2026) : 3 photos préparées à la fois, inscrites dans
//     l'ordre de la sélection, plus vite qu'une à une quand le réseau est lent.
const para = await page.evaluate(async () => {
  const jpeg = async (i) => { const c = document.createElement('canvas'); c.width = 64 + i; c.height = 48;
    const g = c.getContext('2d'); g.fillStyle = `hsl(${i * 47},70%,50%)`; g.fillRect(0, 0, c.width, c.height);
    g.fillStyle = '#000'; g.fillRect(i * 3, 5, 10, 10 + i);
    const b = await new Promise(r => c.toBlob(r, 'image/jpeg', 0.9)); return new File([b], `photo-${i}.jpg`, { type: 'image/jpeg' }); };
  const files = []; for (let i = 0; i < 9; i++) files.push(await jpeg(i));
  files.push(new File([await files[4].arrayBuffer()], 'copie-de-4.jpg', { type: 'image/jpeg' }));
  let enVol = 0, maxVol = 0;
  window.sb = sb = { storage: { from: () => ({
    upload: async () => { enVol++; maxVol = Math.max(maxVol, enVol); await new Promise(r => setTimeout(r, 150)); enVol--; return { error: null }; },
    remove: async () => ({ error: null }), download: async () => ({ data: null, error: 'x' }) }) } };
  sbUser = { id: 'u' }; ownerId = 'u';
  window.assurerSession = assurerSession = async () => {};
  const mesure = async (parallele) => {
    IMPORT_PARALLELE = parallele;
    const r = normalizeRealisation({ title: 'Parallèle ' + parallele }); realisations.push(r);
    const t0 = Date.now(); await importerLotPhotos(r, files, () => {}, () => {}); const ms = Date.now() - t0;
    return { ms, noms: r.photos.map(p => p.name), rapport: _rzImportReport };
  };
  const seul = await mesure(1); maxVol = 0;
  const trois = await mesure(3);
  return { seul: seul.ms, trois: trois.ms, maxVol, noms: trois.noms, doublons: (trois.rapport && trois.rapport.doublons || []).map(d => d.name) };
});
check('Parallèle : jusqu’à 3 envois en même temps', para.maxVol >= 2 && para.maxVol <= 6, 'max simultanés : ' + para.maxVol);
check('Parallèle : nettement plus rapide qu’une à une', para.trois < para.seul * 0.6, para.seul + ' ms → ' + para.trois + ' ms');
check('Parallèle : la galerie garde l’ordre de la sélection',
  JSON.stringify(para.noms) === JSON.stringify([0,1,2,3,4,5,6,7,8].map(i => `photo-${i}.jpg`)), JSON.stringify(para.noms));
check('Parallèle : une copie du même fichier dans le lot n’entre pas deux fois',
  para.doublons.includes('copie-de-4.jpg'), JSON.stringify(para.doublons));

check('Aucune erreur JavaScript', !errors.length, errors.join(' | '));

await browser.close();
console.log(`\n===== IMPORT DRIVE : ${ok.length} OK, ${ko.length} ECHEC =====`);
process.exit(ko.length ? 1 : 0);
