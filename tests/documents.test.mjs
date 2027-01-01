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
// Chromium du conteneur ne fait pas confiance au proxy TLS : pdf.js passe par Node (qui vérifie le certificat).
await page.route('https://cdn.jsdelivr.net/npm/pdfjs-dist@**', async route => {
  try { const r = await fetch(route.request().url()); route.fulfill({ status: r.status, body: Buffer.from(await r.arrayBuffer()), headers: { 'content-type': 'application/javascript', 'access-control-allow-origin': '*' } }); }
  catch (e) { route.abort(); }
});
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

  // 5. PDF (31 déc. 2026) : affiché DANS le CRM (visionneuse pdf.js), jamais téléchargé d'office,
  //    « Télécharger » à côté ; un vrai PDF d'une page, comme ceux de Raphaël.
  const vraiPdf = '%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj\n3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 300 200]/Contents 4 0 R/Resources<</Font<</F1 5 0 R>>>>/Annots[6 0 R]>>endobj\n4 0 obj<</Length 44>>stream\nBT /F1 24 Tf 40 100 Td (Facture test) Tj ET\nendstream endobj\n5 0 obj<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>endobj\n6 0 obj<</Type/Annot/Subtype/Link/Rect[30 90 210 130]/A<</S/URI/URI(https://exemple.test/visite)>>>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF';
  await attachFiles(c, 'ligne1', [new File([vraiPdf], 'facture.pdf', { type: 'application/pdf' })]);
  const dPdf = c.docs[c.docs.length - 1];
  Object.defineProperty(navigator, 'pdfViewerEnabled', { value: false, configurable: true });
  let ouvert = null, telecharge = null; const vraiOpen = window.open, vraiClick = HTMLAnchorElement.prototype.click;
  window.open = (u) => { ouvert = u; return {}; };
  HTMLAnchorElement.prototype.click = function () { telecharge = { href: this.href.slice(0, 30), nom: this.download }; };
  await openDoc(dPdf);
  for (let i = 0; i < 50 && !document.querySelector('#modal canvas.vis-page'); i++) await new Promise(r => setTimeout(r, 200));
  const pages = document.querySelectorAll('#modal canvas.vis-page').length;
  // Les liens du PDF restent cliquables (1er janv. 2027 : bouton « Ouvrir la visite » muet).
  for (let i = 0; i < 25 && !document.querySelector('#modal a.vis-lien'); i++) await new Promise(r => setTimeout(r, 200));
  const lien = document.querySelector('#modal a.vis-lien');
  const lienOk = !!lien && lien.href === 'https://exemple.test/visite' && lien.target === '_blank' && lien.offsetWidth > 100 && lien.offsetHeight > 20;
  const sansTelechargement = !telecharge && !ouvert;
  document.querySelector('#modal [data-dl]').click();
  const telechargeSurDemande = telecharge && telecharge.nom === 'facture.pdf';
  window.open = vraiOpen; HTMLAnchorElement.prototype.click = vraiClick; closeModal();
  // Le trombone d'une ligne qui a des documents les montre au lieu de rouvrir le choix de fichier.
  c.paiements = [{ id: 'ligne1', label: 'Vir. Finale', montant: 7000, categorie: 'Architecture' }];
  let choixOuvert = false; window.choisirFichiers = choisirFichiers = () => { choixOuvert = true; };
  const liste = buildSubList(c, 'paiements', '', true);
  liste.querySelector('.doc-btn').click();
  const listeOk = !choixOuvert && /facture\.pdf/.test(document.querySelector('#modal').textContent);
  window.choisirFichiers = choisirFichiers = vraiChoisir; closeModal();

  // 6. Document de tâche : ouvert depuis la vraie fiche (réparable à sa place)
  const t = { id: 'tache1', title: 'Rappeler', docs: [{ id: 'perdu2', name: 'devis.pdf', type: 'application/pdf' }] };
  tasks.push(t);
  window.choisirFichiers = choisirFichiers = (o, cb) => cb([pdf('devis.pdf')]);
  openTaskDoc('tache1', 'perdu2'); await new Promise(r => setTimeout(r, 100));
  document.querySelector('#modal [data-remettre]').click(); await new Promise(r => setTimeout(r, 300));
  window.choisirFichiers = choisirFichiers = vraiChoisir;
  const tache = seau.has('u/perdu2') && t.docs[0].nuage === true;

  return { marque, badge, renvoye, anciens, titre, texte: texte.slice(0, 260), repare, pages, lienOk, sansTelechargement, telechargeSurDemande, listeOk, tache };
});

check('Envoi raté : le document est marqué « seulement sur l’appareil »', res.marque && res.badge);
check('Au retour du réseau, il est renvoyé tout seul dans le cloud', res.renvoye);
check('Anciens documents : renvoyé s’il manque au cloud, simplement marqué s’il y est', res.anciens);
check('Absent partout : « Document indisponible », avec la raison', /indisponible/.test(res.titre) && /jamais été envoyé/.test(res.texte), res.titre);
check('« Remettre le fichier » le remet à sa place et l’envoie', res.repare);
check('PDF affiché dans la visionneuse du CRM, même sans lecteur PDF (Android)', res.pages === 1, 'pages : ' + res.pages);
check('PDF : un lien du document est cliquable, à sa place', res.lienOk);
check('PDF : rien n’est téléchargé tant qu’on ne le demande pas', res.sansTelechargement);
check('« Télécharger » donne le fichier avec son nom', res.telechargeSurDemande);
check('Trombone d’une ligne avec documents : liste des documents, pas le choix de fichier', res.listeOk);
check('Document de tâche : réparable depuis la vraie fiche', res.tache);
check('Aucune erreur JavaScript', !errors.length, errors.join(' | '));

await browser.close();
console.log(`\n===== DOCUMENTS : ${ok.length} OK, ${ko.length} ECHEC =====`);
process.exit(ko.length ? 1 : 0);
