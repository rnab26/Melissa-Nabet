// Documents clients et tâches (23 déc. 2026) : document resté sur l'appareil renvoyé tout seul,
// message clair quand il manque partout (avec « Remettre le fichier »), PDF ouvrable sur Android.
// Port 8899 : `node tests/documents.test.mjs`.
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
  // Faux cloud : un seau en mémoire, envois refusables à la demande.
  const seau = new Map(); let refuser = false, envois = 0;
  window.sb = sb = { storage: { from: () => ({
    upload: async (path, blob) => { if (refuser) return { error: { message: 'réseau coupé' } }; envois++; seau.set(path, blob); return { error: null }; },
    download: async (path) => seau.has(path) ? { data: seau.get(path), error: null } : { data: null, error: { message: 'Object not found' } },
    list: async (dossier, o) => ({ data: [...seau.keys()].filter(k => k.startsWith(dossier + '/') && k.includes(o.search || '')).map(k => ({ name: k.slice(dossier.length + 1) })), error: null }),
    remove: async (paths) => { paths.forEach(p => seau.delete(p)); return { error: null }; } }) } };
  sbUser = { id: 'u' }; ownerId = 'u';
  const pdf = (nom) => new File(['%PDF-1.4 test ' + nom], nom, { type: 'application/pdf' });
  const c = { id: 'cli1', name: 'Dylan Test', docs: [] }; clients.push(c);

  // 1. Envoi qui échoue → marqué « seulement sur l'appareil »
  refuser = true;
  await attachFiles(c, null, [pdf('facture.pdf')]);
  const d1 = c.docs[0];
  const marque = d1.nuage === false;
  const badge = (() => { const g = buildDocGallery(c); return !!g.querySelector('.doc-local'); })();
  // 2. Le réseau revient → renvoyé tout seul
  refuser = false;
  const n = await renvoyerDocsLocaux();
  const renvoye = n === 1 && seau.has('u/' + d1.id) && d1.nuage === true;
  // 3. Un ancien document sans marque, avec copie locale, absent du cloud → renvoyé aussi ;
  //    un ancien déjà présent → seulement marqué, pas renvoyé.
  await store.set('mn_doc_ancien1', { type: 'image/jpeg', dataUri: 'data:image/jpeg;base64,/9j/4AAQ' });
  await store.set('mn_doc_ancien2', { type: 'image/jpeg', dataUri: 'data:image/jpeg;base64,/9j/4AAQ' });
  seau.set('u/ancien2', new Blob(['x']));
  c.docs.push({ id: 'ancien1', name: 'plan.jpg', type: 'image/jpeg' }, { id: 'ancien2', name: 'photo.jpg', type: 'image/jpeg' });
  const avant = envois;
  const n2 = await renvoyerDocsLocaux();
  const anciens = n2 === 1 && seau.has('u/ancien1') && envois === avant + 1 && c.docs.every(d => d.nuage === true);

  // 4. Document absent partout → message clair, et « Remettre le fichier » le répare à sa place
  c.docs.push({ id: 'perdu', name: 'Facture comission.pdf', type: 'application/pdf' });
  await openDoc(c.docs[3]);
  await new Promise(r => setTimeout(r, 100));
  const titre = (document.querySelector('#modal h3') || {}).textContent || '';
  const texte = (document.querySelector('#modal') || {}).textContent || '';
  const vraiChoisir = window.choisirFichiers;
  window.choisirFichiers = choisirFichiers = (o, cb) => cb([pdf('Facture comission.pdf')]);
  document.querySelector('#modal [data-remettre]').click();
  await new Promise(r => setTimeout(r, 300));
  window.choisirFichiers = choisirFichiers = vraiChoisir;
  const repare = seau.has('u/perdu') && c.docs[3].nuage === true && c.docs.length === 4;

  // 5. PDF : ouvert par une adresse blob: (pas une iframe data:), téléchargé sans lecteur PDF
  const vraiOpen = window.open; let ouvert = null;
  window.open = (u) => { ouvert = u; return {}; };
  await openDoc(c.docs[0]);
  window.open = vraiOpen;
  Object.defineProperty(navigator, 'pdfViewerEnabled', { value: false, configurable: true });
  let telecharge = null; const vraiClick = HTMLAnchorElement.prototype.click;
  HTMLAnchorElement.prototype.click = function () { telecharge = { href: this.href, nom: this.download }; };
  window.open = () => { throw new Error('ne doit pas ouvrir'); };
  await openDoc(c.docs[0]);
  window.open = vraiOpen; HTMLAnchorElement.prototype.click = vraiClick;

  // 6. Document de tâche : ouvert depuis la vraie fiche (réparable à sa place)
  const t = { id: 'tache1', title: 'Rappeler', docs: [{ id: 'perdu2', name: 'devis.pdf', type: 'application/pdf' }] };
  tasks.push(t);
  window.choisirFichiers = choisirFichiers = (o, cb) => cb([pdf('devis.pdf')]);
  openTaskDoc('tache1', 'perdu2'); await new Promise(r => setTimeout(r, 100));
  document.querySelector('#modal [data-remettre]').click(); await new Promise(r => setTimeout(r, 300));
  window.choisirFichiers = choisirFichiers = vraiChoisir;
  const tache = seau.has('u/perdu2') && t.docs[0].nuage === true;

  return { marque, badge, renvoye, anciens, titre, texte: texte.slice(0, 260), repare, ouvert, telecharge, tache };
});

check('Envoi raté : le document est marqué « seulement sur l’appareil »', res.marque && res.badge);
check('Au retour du réseau, il est renvoyé tout seul dans le cloud', res.renvoye);
check('Anciens documents : renvoyé s’il manque au cloud, simplement marqué s’il y est', res.anciens);
check('Absent partout : « Document indisponible », avec la raison', /indisponible/.test(res.titre) && /jamais été envoyé/.test(res.texte), res.titre);
check('« Remettre le fichier » le remet à sa place et l’envoie', res.repare);
check('PDF : ouvert par une adresse de fichier (blob:), pas une page intégrée', typeof res.ouvert === 'string' && res.ouvert.startsWith('blob:'), String(res.ouvert).slice(0, 40));
check('PDF sans lecteur dans le navigateur (Android) : téléchargé', res.telecharge && res.telecharge.href.startsWith('blob:') && res.telecharge.nom === 'facture.pdf', JSON.stringify(res.telecharge));
check('Document de tâche : réparable depuis la vraie fiche', res.tache);
check('Aucune erreur JavaScript', !errors.length, errors.join(' | '));

await browser.close();
console.log(`\n===== DOCUMENTS : ${ok.length} OK, ${ko.length} ECHEC =====`);
process.exit(ko.length ? 1 : 0);
