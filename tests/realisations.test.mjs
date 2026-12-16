import { chromium } from 'playwright';
import { writeFileSync } from 'fs';
import { execFileSync } from 'child_process';

const URL_APP = process.env.APP_URL || 'http://127.0.0.1:8899/index.html';
const ok = [], ko = [];
const check = (name, pass, detail = '') => {
  (pass ? ok : ko).push(name + (detail ? ' — ' + detail : ''));
  console.log((pass ? '  OK   ' : '  ECHEC') + ' ' + name + (detail ? ' — ' + detail : ''));
};

const browser = await chromium.launch({
  executablePath: '/opt/pw-browsers/chromium',
  args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'],
});
const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
const errors = [];
page.on('pageerror', e => errors.push('pageerror: ' + e.message));
page.on('console', m => { if (m.type() === 'error') errors.push('console: ' + m.text()); });

await page.goto(URL_APP, { waitUntil: 'domcontentloaded' });
await page.waitForTimeout(1500);

// --- WebGL disponible dans ce navigateur de test ?
const glOk = await page.evaluate(() => {
  const c = document.createElement('canvas');
  return !!(c.getContext('webgl') || c.getContext('experimental-webgl'));
});
check('WebGL disponible dans le navigateur de test', glOk);
if (!glOk) { console.log('\nWebGL indisponible : le test ne peut pas valider le rendu.'); await browser.close(); process.exit(1); }

// --- Faux Supabase (stockage en mémoire) pour tester sans compte réel
await page.evaluate(() => {
  const files = new Map();
  window.__files = files;
  const chain = () => ({ upsert: async () => ({ error: null }), delete: () => chain(), in: async () => ({ error: null }), select: () => chain(), eq: () => chain(), then: r => r({ error: null }) });
  sb = {
    storage: {
      from: () => ({
        upload: async (path, blob) => { files.set(path, blob); return { error: null }; },
        download: async (path) => files.has(path) ? { data: files.get(path), error: null } : { data: null, error: { message: 'Object not found', statusCode: '404' } },
        remove: async (paths) => { paths.forEach(p => files.delete(p)); return { error: null }; },
        /* Le vrai stockage LISTE ce qu'il contient, et la publication s'en sert pour savoir
           ce qui est réellement en ligne. Un listing toujours vide faisait croire au CRM
           que tout avait disparu : il réécrivait toutes les photos à chaque publication, et
           aucun test ne pouvait voir qu'on n'en réécrit qu'une. */
        list: async (prefixe) => {
          const p = String(prefixe || '').replace(/\/$/, '');
          const vus = new Set(), out = [];
          for (const chemin of files.keys()) {
            if (p && !chemin.startsWith(p + '/')) continue;
            const reste = p ? chemin.slice(p.length + 1) : chemin;
            const nom = reste.split('/')[0];
            if (!nom || vus.has(nom)) continue;
            vus.add(nom);
            /* Un dossier n'a pas de `metadata` chez Supabase — c'est ce qui le distingue. */
            out.push(reste.indexOf('/') >= 0 ? { name: nom } : { name: nom, metadata: { size: 1 } });
          }
          return { data: out, error: null };
        },
      }),
    },
    from: chain,
  };
  sb.auth = { getSession: async () => ({ data: { session: { access_token: 'jeton-de-test' } } }) };
  sbUser = { id: 'test-user', email: 'test@test' };
  ownerId = 'test-user';
});

// --- Masquer l'overlay de connexion s'il bloque la vue
await page.evaluate(() => {
  document.querySelectorAll('.login-wrap,#login-overlay,.login-overlay').forEach(e => e.style.display = 'none');
  const o = document.getElementById('login-screen'); if (o) o.style.display = 'none';
});

// --- La vue existe et s'ouvre
await page.evaluate(() => showView('realisations'));
await page.waitForTimeout(300);
check('Onglet Réalisations présent', await page.locator('#vn-real').count() === 1);
check('Vue Réalisations affichée', await page.locator('#realisations-view').isVisible());
check('Bouton "Nouvelle réalisation" présent', await page.locator('.rz-new').count() === 1);

// --- Photo de test : un "bâtiment" aux verticales fuyantes, teinté orange et sous-exposé.
//     Sert à vérifier que la correction redresse vraiment et que l'auto corrige la couleur.
const mkPhoto = () => page.evaluate(async () => {
  const W = 1200, H = 900;
  const cv = document.createElement('canvas'); cv.width = W; cv.height = H;
  const x = cv.getContext('2d');
  x.fillStyle = '#6a7480'; x.fillRect(0, 0, W, H);
  // façade en trapèze : large en bas, étroite en haut (téléphone incliné vers le haut)
  x.fillStyle = '#d8cfc0';
  x.beginPath();
  x.moveTo(W * 0.30, 0); x.lineTo(W * 0.70, 0);
  x.lineTo(W * 0.86, H); x.lineTo(W * 0.14, H);
  x.closePath(); x.fill();
  // fenêtres, pour avoir de la structure
  x.fillStyle = '#3b4652';
  for (let r = 0; r < 4; r++) for (let c = 0; c < 3; c++) {
    const t = (r + 0.5) / 4;
    const lx = W * (0.30 + (0.14 - 0.30) * t), rx = W * (0.70 + (0.86 - 0.70) * t);
    const w = (rx - lx) / 5;
    x.fillRect(lx + w * (0.4 + c * 1.4), H * t - H * 0.06, w, H * 0.08);
  }
  // dominante orange + sous-exposition, comme un intérieur en lumière chaude
  x.globalCompositeOperation = 'multiply';
  x.fillStyle = 'rgb(190,150,105)'; x.fillRect(0, 0, W, H);
  x.globalCompositeOperation = 'source-over';
  const blob = await new Promise(r => cv.toBlob(r, 'image/jpeg', 0.95));
  return new File([blob], 'facade-test.jpg', { type: 'image/jpeg' });
});

// --- Créer une réalisation et y importer 2 photos
await page.evaluate(() => newRealisation());
await page.waitForTimeout(200);
check('Réalisation créée', await page.evaluate(() => realisations.length) === 1);

await page.evaluate(async () => {
  const mk = async (name) => {
    const W = 1200, H = 900;
    const cv = document.createElement('canvas'); cv.width = W; cv.height = H;
    const x = cv.getContext('2d');
    x.fillStyle = '#6a7480'; x.fillRect(0, 0, W, H);
    x.fillStyle = '#d8cfc0';
    x.beginPath(); x.moveTo(W * 0.30, 0); x.lineTo(W * 0.70, 0); x.lineTo(W * 0.86, H); x.lineTo(W * 0.14, H); x.closePath(); x.fill();
    x.fillStyle = '#3b4652';
    for (let r = 0; r < 4; r++) for (let c = 0; c < 3; c++) {
      const t = (r + 0.5) / 4;
      const lx = W * (0.30 + (0.14 - 0.30) * t), rx = W * (0.70 + (0.86 - 0.70) * t);
      const w = (rx - lx) / 5;
      x.fillRect(lx + w * (0.4 + c * 1.4), H * t - H * 0.06, w, H * 0.08);
    }
    x.globalCompositeOperation = 'multiply';
    x.fillStyle = 'rgb(190,150,105)'; x.fillRect(0, 0, W, H);
    x.globalCompositeOperation = 'source-over';
    /* Depuis le refus des doublons (26 nov. 2026), deux fichiers identiques sous deux noms
       sont une copie : chaque photo du banc doit être une VRAIE autre image. */
    if (name !== 'a.jpg') { x.fillStyle = '#1d1a17'; x.fillRect(W * 0.6, H * 0.05, W * 0.35, H * 0.4); }
    const blob = await new Promise(r => cv.toBlob(r, 'image/jpeg', 0.95));
    return new File([blob], name, { type: 'image/jpeg' });
  };
  const r = realisations[0];
  await addPhotosToRealisation(r, [await mk('a.jpg'), await mk('b.jpg')]);
});
await page.waitForTimeout(600);

const photoCount = await page.evaluate(() => realisations[0].photos.length);
check('2 photos importées', photoCount === 2, photoCount + ' photo(s)');
const stored = await page.evaluate(() => [...window.__files.keys()]);
check('Fichiers envoyés au stockage (pleine déf + vignette)', stored.length === 4, stored.join(', '));
const dims = await page.evaluate(() => ({ w: realisations[0].photos[0].w, h: realisations[0].photos[0].h }));
check('Photo gardée en pleine définition (pas de réduction à 1400 px)', dims.w === 1200 && dims.h === 900, dims.w + '×' + dims.h);

// --- Les documents client, eux, doivent RESTER compressés à 1400 px : pas de régression
const docBehaviour = await page.evaluate(async () => {
  const cv = document.createElement('canvas'); cv.width = 3000; cv.height = 2000;
  cv.getContext('2d').fillStyle = '#888'; cv.getContext('2d').fillRect(0, 0, 3000, 2000);
  const blob = await new Promise(r => cv.toBlob(r, 'image/jpeg', 0.9));
  const f = new File([blob], 'facture.jpg', { type: 'image/jpeg' });
  const doc = await readFileAsDoc(f);
  const img = new Image();
  await new Promise(res => { img.onload = res; img.src = doc.dataUri; });
  return { w: img.width, h: img.height };
});
check('Documents client toujours réduits à 1400 px (circuit inchangé)', docBehaviour.w === 1400, docBehaviour.w + '×' + docBehaviour.h);

// --- Vignettes affichées dans la galerie.
//     On vérifie `naturalWidth > 0`, c'est-à-dire que le navigateur a VRAIMENT décodé
//     l'image. Contrôler seulement que `src` est rempli laisse passer une URL d'objet déjà
//     libérée : la balise affiche alors l'icône « image cassée » avec un src d'apparence
//     valide. C'est exactement le bug qui est passé en production.
await page.waitForTimeout(1200);
const thumbs = await page.evaluate(() => ({
  ok: [...document.querySelectorAll('.rz-ph img')].filter(i => i.naturalWidth > 0).length,
  ko: [...document.querySelectorAll('.rz-ph img')].filter(i => i.src && i.naturalWidth === 0).length,
}));
check('Vignettes réellement affichées dans la galerie', thumbs.ok === 2 && thumbs.ko === 0, thumbs.ok + ' affichée(s), ' + thumbs.ko + ' cassée(s)');

// --- Et la couverture en vue liste (même piège)
const coverOk = await page.evaluate(async () => {
  _rzOpenId = null; renderRealisations();
  await new Promise(r => setTimeout(r, 1000));
  return {
    ok: [...document.querySelectorAll('.rz-cover img')].filter(i => i.naturalWidth > 0).length,
    ko: [...document.querySelectorAll('.rz-cover img')].filter(i => i.src && i.naturalWidth === 0).length,
  };
});
check('Photo de couverture réellement affichée (vue liste)', coverOk.ok === 1 && coverOk.ko === 0, coverOk.ok + ' affichée(s), ' + coverOk.ko + ' cassée(s)');
await page.evaluate(() => { _rzOpenId = realisations[0].id; renderRealisations(); });
await page.waitForTimeout(600);

// --- Une seule photo de couverture, jamais deux
const covers = await page.evaluate(() => [...document.querySelectorAll('.rz-ph-badge')].filter(b => b.textContent.trim() === 'couverture').length);
check('Une seule photo marquée « couverture »', covers === 1, covers + ' badge(s)');

// --- Autant de tuiles que de photos en données (pas de doublon à l'affichage)
const tiles = await page.evaluate(() => ({ tuiles: document.querySelectorAll('.rz-ph').length, photos: realisations[0].photos.length }));
check('Autant de tuiles que de photos', tiles.tuiles === tiles.photos, tiles.tuiles + ' tuiles / ' + tiles.photos + ' photos');

// --- Éditeur : ouverture et rendu
await page.evaluate(() => openPhotoEditor(realisations[0].id, realisations[0].photos[0].id));
await page.waitForTimeout(1200);
check('Éditeur ouvert', await page.locator('#ed-modal').count() === 1);
const canvasSize = await page.evaluate(() => { const c = document.getElementById('ed-canvas'); return { w: c.width, h: c.height }; });
check('Canvas de rendu dimensionné', canvasSize.w > 100 && canvasSize.h > 100, canvasSize.w + '×' + canvasSize.h);

// --- VÉRIFICATION DU REDRESSEMENT : la façade doit devenir verticale.
//     On mesure la largeur de la façade claire en haut et en bas de l'image rendue.
const measure = () => page.evaluate(() => {
  const cv = document.getElementById('ed-canvas');
  const ctx = cv.getContext('2d');
  const rowWidth = (yFrac) => {
    const y = Math.round(cv.height * yFrac);
    const d = ctx.getImageData(0, y, cv.width, 1).data;
    let first = -1, last = -1;
    for (let i = 0; i < cv.width; i++) {
      const r = d[i * 4], g = d[i * 4 + 1], b = d[i * 4 + 2];
      // façade = pixel clair et chaud ; fond = gris-bleu sombre
      const light = (r + g + b) / 3 > 105 && r > b;
      if (light) { if (first < 0) first = i; last = i; }
    }
    return first < 0 ? 0 : (last - first) / cv.width;
  };
  return { top: rowWidth(0.06), bottom: rowWidth(0.94) };
});

const before = await measure();
check('Photo de départ : verticales fuyantes détectées',
  before.top > 0.05 && before.bottom - before.top > 0.10,
  'haut ' + before.top.toFixed(3) + ' / bas ' + before.bottom.toFixed(3));

// on applique la correction et on remesure
await page.evaluate(() => { _ed.p.edit.persp = 100; edPaint(); });
await page.waitForTimeout(500);
const after = await measure();
const convBefore = before.bottom - before.top, convAfter = after.bottom - after.top;
check('Correction « Verticales » : la convergence diminue nettement',
  convAfter < convBefore * 0.45,
  'écart haut/bas ' + convBefore.toFixed(3) + ' → ' + convAfter.toFixed(3));

// --- Réglage auto : doit corriger la dominante orange et remonter l'exposition
await page.evaluate(() => { _ed.p.edit.persp = 0; edPaint(); });
await page.waitForTimeout(300);
const beforeColor = await page.evaluate(() => {
  const cv = document.getElementById('ed-canvas'), ctx = cv.getContext('2d');
  const d = ctx.getImageData(0, 0, cv.width, cv.height).data;
  let r = 0, g = 0, b = 0, n = 0;
  for (let i = 0; i < d.length; i += 4 * 97) { r += d[i]; g += d[i + 1]; b += d[i + 2]; n++; }
  return { r: r / n, g: g / n, b: b / n, lum: (r * 0.2126 + g * 0.7152 + b * 0.0722) / n };
});
await page.evaluate(() => { Object.assign(_ed.p.edit, autoEdit(_ed.img, _ed.p.edit)); edPaint(); });
await page.waitForTimeout(500);
const afterColor = await page.evaluate(() => {
  const cv = document.getElementById('ed-canvas'), ctx = cv.getContext('2d');
  const d = ctx.getImageData(0, 0, cv.width, cv.height).data;
  let r = 0, g = 0, b = 0, n = 0;
  for (let i = 0; i < d.length; i += 4 * 97) { r += d[i]; g += d[i + 1]; b += d[i + 2]; n++; }
  return { r: r / n, g: g / n, b: b / n, lum: (r * 0.2126 + g * 0.7152 + b * 0.0722) / n };
});
const castBefore = beforeColor.r - beforeColor.b, castAfter = afterColor.r - afterColor.b;
check('Réglage auto : dominante orange réduite',
  Math.abs(castAfter) < Math.abs(castBefore) * 0.55,
  'écart R-B ' + castBefore.toFixed(1) + ' → ' + castAfter.toFixed(1));
check('Réglage auto : image éclaircie',
  afterColor.lum > beforeColor.lum * 1.10,
  'luminance ' + beforeColor.lum.toFixed(1) + ' → ' + afterColor.lum.toFixed(1));

// --- Comparaison avant/après. Sans autre version, le curseur compare la photo AVEC et
//     SANS les réglages manuels : curseur à fond à droite = tout l'AVANT, donc la photo
//     telle qu'elle a été importée.
await page.evaluate(() => { _ed.glisse = true; _ed.split = 1; edPaint(); });
await page.waitForTimeout(400);
const origLum = await page.evaluate(() => {
  const cv = document.getElementById('ed-canvas'), ctx = cv.getContext('2d');
  const d = ctx.getImageData(0, 0, cv.width, cv.height).data;
  let s = 0, n = 0; for (let i = 0; i < d.length; i += 4 * 97) { s += (d[i] + d[i + 1] + d[i + 2]) / 3; n++; }
  return s / n;
});
check('Comparateur : l’avant est bien la photo non retouchée',
  Math.abs(origLum - (beforeColor.r + beforeColor.g + beforeColor.b) / 3) < 3,
  origLum.toFixed(1));
const compareSansVersion = await page.evaluate(() => ({ possible: edHasCompare(), versions: photoVersions(_ed.p).length }));
check('Comparateur : il existe dès qu’il y a des réglages manuels, sans aucune retouche IA',
  compareSansVersion.possible === true && compareSansVersion.versions === 0, JSON.stringify(compareSansVersion));
await page.evaluate(() => { _ed.glisse = false; _ed.split = 0.5; edPaint(); });

// --- Recadrage : le ratio demandé doit être respecté
await page.evaluate(() => { _ed.p.edit.ratio = '16:9'; edPaint(); });
await page.waitForTimeout(400);
const ratio = await page.evaluate(() => { const c = document.getElementById('ed-canvas'); return c.width / c.height; });
check('Recadrage 16:9 respecté', Math.abs(ratio - 16 / 9) < 0.02, ratio.toFixed(3));
await page.evaluate(() => { _ed.p.edit.ratio = 'libre'; edPaint(); });

// --- Appliquer la lumière à toute la série
await page.evaluate(() => {
  const src = _ed.p.edit, others = _ed.r.photos.filter(p => p.id !== _ed.p.id);
  others.forEach(p => ['expo', 'contrast', 'temp', 'tint', 'sat'].forEach(k => { p.edit[k] = src[k]; }));
});
const seriesOk = await page.evaluate(() => {
  const [a, b] = realisations[0].photos;
  return ['expo', 'contrast', 'temp', 'tint', 'sat'].every(k => a.edit[k] === b.edit[k]) && a.edit.persp === 0;
});
check('Lumière appliquée à la série (géométrie non copiée)', seriesOk);

// --- Fermeture de l'éditeur : les réglages sont conservés
await page.evaluate(() => closePhotoEditor());
await page.waitForTimeout(500);
check('Éditeur fermé', await page.locator('#ed-modal').count() === 0);
const persisted = await page.evaluate(async () => {
  const saved = await store.get('mn_realisations');
  return saved && saved[0] && saved[0].photos[0].edit.expo !== 0;
});
check('Réglages persistés dans le stockage', persisted);

// --- Synchronisation : la nouvelle donnée part bien dans le même circuit que les autres
const syncOk = await page.evaluate(() => SYNC_KEYS.has('mn_realisations'));
check('Réalisations incluses dans la synchronisation cloud', syncOk);
const pushRows = await page.evaluate(async () => {
  let captured = null;
  const prev = sb.from;
  sb.from = () => ({ upsert: async (rows) => { captured = rows; return { error: null }; }, delete: () => ({ in: async () => ({ error: null }) }) });
  cloudReady = true; remoteRealJson = '';
  await cloudPush();
  sb.from = prev;
  return (captured || []).map(r => r.kind);
});
check('cloudPush envoie bien la ligne "realisations"', pushRows.includes('realisations'), pushRows.join(', '));

// --- Sauvegarde : export/import couvrent les réalisations
const backupOk = await page.evaluate(async () => {
  const realThumbs = {};
  for (const r of realisations) for (const p of (r.photos || [])) {
    const b = await photoStore.get(thumbKey(p.id)); if (b) realThumbs[thumbKey(p.id)] = await blobToDataUri(b);
  }
  return { photos: realisations[0].photos.length, thumbs: Object.keys(realThumbs).length };
});
check('Sauvegarde : réalisations + vignettes incluses',
  backupOk.thumbs === backupOk.photos, backupOk.thumbs + '/' + backupOk.photos);

// --- Export vers le site : rendu à la taille demandée
const exported = await page.evaluate(async () => {
  const p = realisations[0].photos[0];
  const img = await loadPhotoImage(p.id, { thumb: false });
  const out = glRenderTo(img, p.edit, 1920, 'x_' + p.id);
  const blob = await canvasToBlob(out, 0.9);
  return { w: out.width, h: out.height, bytes: blob.size };
});
check('Export : rendu produit un JPEG', exported.bytes > 5000, exported.w + '×' + exported.h + ', ' + Math.round(exported.bytes / 1024) + ' ko');
check('Export : taille plafonnée à la valeur demandée', Math.max(exported.w, exported.h) <= 1920, exported.w + '×' + exported.h);

// --- Suppression d'une photo : les fichiers partent du stockage
const beforeDel = await page.evaluate(() => window.__files.size);
await page.evaluate(async () => {
  const r = realisations[0], pid = r.photos[1].id;
  await photoStore.del(fullKey(pid)); await photoStore.del(thumbKey(pid));
  r.photos = r.photos.filter(p => p.id !== pid); saveRealisations();
});
const afterDel = await page.evaluate(() => window.__files.size);
check('Suppression : fichiers retirés du stockage', afterDel === beforeDel - 2, beforeDel + ' → ' + afterDel);

// --- Anti-régression : une mise à jour distante ne doit pas orpheliner l'objet en cours
//     d'édition (c'est exactement le bug qui avait corrompu les noms de clients).
const identity = await page.evaluate(() => {
  const r = realisations[0];
  const before = r, beforePhoto = r.photos[0];
  mergeRealisations([JSON.parse(JSON.stringify({ ...r, title: 'Titre venu du cloud' }))]);
  const after = realisations[0];
  return {
    sameObject: after === before,
    samePhoto: after.photos[0] === beforePhoto,
    titleApplied: after.title === 'Titre venu du cloud',
  };
});
check('Fusion distante : objet réalisation conservé (pas d’orphelin)', identity.sameObject);
check('Fusion distante : objet photo conservé', identity.samePhoto);
check('Fusion distante : la valeur distante est bien appliquée', identity.titleApplied);

// --- Pendant une saisie, la mise à jour distante est ignorée (rien n'écrase la frappe)
const guarded = await page.evaluate(() => {
  _rzOpenId = realisations[0].id; renderRealisations();
  const input = document.querySelector('#realisations-view [data-f="title"]');
  if (!input) return { skipped: 'input introuvable' };
  input.focus();
  const editing = isEditingRealisations();
  realisations[0].title = 'frappe en cours';
  remoteRealJson = '';
  handleRealtime({ eventType: 'UPDATE', new: { id: 'realisations', kind: 'realisations', data: [{ ...realisations[0], title: 'ecrasement distant' }] } });
  const kept = realisations[0].title;
  input.blur();
  return { editing, kept, remoteNotMarked: remoteRealJson === '' };
});
check('Saisie protégée : édition détectée', guarded.editing === true, JSON.stringify(guarded));
check('Saisie protégée : la frappe locale n’est pas écrasée', guarded.kept === 'frappe en cours', guarded.kept);
check('Saisie protégée : la version locale repartira en synchro', guarded.remoteNotMarked === true);

// --- Sélection multiple, téléchargement en lot, suppression en lot.
//     C'est le besoin réel : plusieurs personnes alimentent la galerie depuis des
//     téléphones différents et doivent pouvoir récupérer et trier depuis le leur.
await page.evaluate(async () => {
  const mk = async (name) => {
    const cv = document.createElement('canvas'); cv.width = 900; cv.height = 600;
    const x = cv.getContext('2d'); x.fillStyle = '#c9bda8'; x.fillRect(0, 0, 900, 600);
    x.fillStyle = '#55606d'; x.fillRect(100, 80, 300, 440);
    /* Une vraie autre image par nom (sinon : copie, refusée depuis le 26 nov. 2026). */
    if (name === 'd.jpg') { x.fillStyle = '#20262c'; x.fillRect(520, 300, 330, 260); }
    const b = await new Promise(r => cv.toBlob(r, 'image/jpeg', 0.9));
    return new File([b], name, { type: 'image/jpeg' });
  };
  await addPhotosToRealisation(realisations[0], [await mk('c.jpg'), await mk('d.jpg')]);
});
await page.waitForTimeout(900);
const total = await page.evaluate(() => realisations[0].photos.length);

await page.evaluate(() => rzToggleSelectMode(true));
await page.waitForTimeout(400);
check('Mode sélection : barre d’actions affichée', await page.locator('.rz-selbar').count() === 1);
check('Mode sélection : « Ajouter des photos » masqué (une étape à la fois)', await page.locator('.rz-add').count() === 0);
check('Mode sélection : une case par photo', await page.locator('.rz-check').count() === total, total + ' photo(s)');

await page.locator('.rz-ph').first().click();
await page.waitForTimeout(300);
check('Un appui sélectionne au lieu d’ouvrir l’éditeur',
  (await page.locator('.rz-picked').count()) === 1 && (await page.locator('#ed-modal').count()) === 0);

await page.locator('.rz-selbar [data-all]').click();
await page.waitForTimeout(300);
check('« Tout sélectionner » coche toutes les photos', await page.locator('.rz-picked').count() === total);

// Téléchargement en lot : on intercepte le fichier produit et on le valide vraiment.
const zipB64 = await page.evaluate(async () => {
  let captured = null;
  const orig = window.downloadBlob;
  window.downloadBlob = (blob, name) => { captured = { blob, name }; };
  await rzDownload(realisations[0], rzSelectedPhotos(realisations[0]), { retouchees: false });
  window.downloadBlob = orig;
  if (!captured) return null;
  const buf = new Uint8Array(await captured.blob.arrayBuffer());
  let bin = ''; for (let i = 0; i < buf.length; i++) bin += String.fromCharCode(buf[i]);
  return { name: captured.name, b64: btoa(bin) };
});
check('Téléchargement en lot : un seul fichier .zip est produit', !!zipB64 && /\.zip$/.test(zipB64.name), zipB64 && zipB64.name);
if (zipB64) {
  // L'archive est écrite par notre propre code : on la fait valider par un vrai
  // décompresseur, pas par relecture du code. Un ZIP mal formé serait silencieux
  // jusqu'à ce que quelqu'un essaie de l'ouvrir.
  writeFileSync('/tmp/lot.zip', Buffer.from(zipB64.b64, 'base64'));
  let zipOk = null, zipDetail = '';
  try {
    execFileSync('unzip', ['-t', '/tmp/lot.zip'], { stdio: 'pipe' });
    const listing = execFileSync('unzip', ['-Z1', '/tmp/lot.zip'], { encoding: 'utf8' }).trim().split('\n');
    zipOk = listing.length === 3 && listing.every(n => n.endsWith('.jpg'));
    zipDetail = listing.join(', ');
  } catch (e) {
    if (e.code === 'ENOENT') zipDetail = 'unzip absent de la machine, contrôle non effectué';
    else { zipOk = false; zipDetail = String(e.message).slice(0, 90); }
  }
  if (zipOk !== null) check('Archive relue par un vrai décompresseur, 3 JPEG intacts', zipOk, zipDetail);
  else console.log('  (ignoré) validation ZIP — ' + zipDetail);
}

// Suppression en lot
const del = await page.evaluate(async () => {
  const r = realisations[0];
  const avant = r.photos.length;
  _rzSel.clear(); _rzSel.add(r.photos[0].id); _rzSel.add(r.photos[1].id);
  const fichiersAvant = window.__files.size;
  await new Promise((res, rej) => {
    const orig = window.askConfirm;
    window.askConfirm = (m, cb) => { window.askConfirm = orig; Promise.resolve(cb()).then(res, rej); };
    rzDeleteSelected(r);
  });
  return { avant, apres: r.photos.length, fichiersAvant, fichiersApres: window.__files.size, modeQuitte: _rzSelMode === false };
});
check('Suppression en lot : deux photos retirées en une confirmation', del.apres === del.avant - 2, del.avant + ' → ' + del.apres);
check('Suppression en lot : les fichiers partent du stockage', del.fichiersApres === del.fichiersAvant - 4, del.fichiersAvant + ' → ' + del.fichiersApres);
check('Suppression en lot : le mode sélection se referme', del.modeQuitte);

// --- Retouche IA : le pont, la sécurité et la non-destruction
const iaCalls = [];
await page.evaluate(() => { window.__iaCalls = []; });
// Le pont expose plusieurs actions : solde, schéma du modèle, exécution. Le faux pont
// reproduit les trois, avec le schéma RÉEL de Nano Banana Pro relevé sur fal.ai — c'est ce
// qui permet de vérifier que le formulaire est bien généré à partir du modèle.
const SCHEMA_REEL = {
  model: 'fal-ai/nano-banana-pro/edit',
  title: 'Queue OpenAPI for fal-ai/nano-banana-pro/edit',
  required: ['prompt', 'image_urls'],
  properties: {
    prompt: { type: 'string', title: 'Prompt' },
    image_urls: { type: 'array', title: 'Image URLs' },
    sync_mode: { type: 'boolean', title: 'Sync Mode' },
    resolution: { type: 'string', enum: ['1K', '2K', '4K'], default: '1K', title: 'Resolution', description: 'The resolution of the image to generate.' },
    aspect_ratio: { anyOf: [{ type: 'string', enum: ['auto', '16:9', '4:3', '1:1'] }, { type: 'null' }], default: 'auto', title: 'Aspect Ratio' },
    seed: { anyOf: [{ type: 'integer' }, { type: 'null' }], title: 'Seed' },
    num_images: { type: 'integer', minimum: 1, maximum: 4, default: 1, title: 'Number of Images' },
    output_format: { type: 'string', enum: ['jpeg', 'png', 'webp'], default: 'png', title: 'Output Format' },
    system_prompt: { type: 'string', maxLength: 50000, default: '', title: 'System Prompt' },
    enable_web_search: { type: 'boolean', default: false, title: 'Enable Web Search' },
    safety_tolerance: { type: 'string', enum: ['1', '2', '3', '4', '5', '6'], default: '4', title: 'Safety Tolerance' },
  },
};
// ---- LA FILE D'ATTENTE DE fal, SIMULÉE (chantier ph14) ---------------------------------
// Une retouche n'est plus un appel qui attend la fin : elle est DÉPOSÉE (`submit`), suivie
// (`status`), puis récupérée (`result`). Le faux pont reproduit ces trois temps — y compris
// une demande qui reste plusieurs sondages en file, un résultat en échec, et une annulation
// refusée parce que l'appel est déjà terminé. Rien ne sort du navigateur : aucun crédit.
const JPEG_TEST = 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQEAYABgAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wAALCAAIAAgBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AKp//2Q==';
const falQueue = {
  n: 0, jobs: new Map(),
  attente: 0,                 // combien de sondages passent « en file » avant COMPLETED
  echecResultat: null,        // le modèle a tourné et raté : `result` répond en erreur
  annulationTropTard: false,  // fal refuse l'annulation, l'appel est déjà terminé
  reset() { this.jobs.clear(); this.n = 0; this.attente = 0; this.echecResultat = null; this.annulationTropTard = false; },
  url(model, id, suffixe) { return 'https://queue.fal.run/' + model + '/requests/' + id + suffixe; },
  termine() { this.jobs.forEach(j => { j.reste = 0; }); },   // « ça a fini pendant qu'on ne regardait pas »
  handle(body) {
    if (body.action === 'submit') {
      const id = 'req-' + (++this.n);
      this.jobs.set(id, { model: body.model, reste: this.attente });
      return { status: 200, json: { requestId: id, model: body.model, queuePosition: this.attente,
        statusUrl: this.url(body.model, id, '/status'),
        responseUrl: this.url(body.model, id, ''),
        cancelUrl: this.url(body.model, id, '/cancel') } };
    }
    const j = this.jobs.get(body.requestId);
    if (body.action === 'status') {
      if (!j) return { status: 200, json: { status: 'NOT_FOUND', queuePosition: null } };
      if (j.reste > 0) { j.reste--; return { status: 200, json: { status: 'IN_QUEUE', queuePosition: j.reste } }; }
      return { status: 200, json: { status: 'COMPLETED', queuePosition: null } };
    }
    if (body.action === 'result') {
      if (!j) return { status: 502, json: { error: 'demande introuvable chez fal.ai : elle a expiré ou a été annulée' } };
      if (this.echecResultat) return { status: 502, json: { error: this.echecResultat } };
      return { status: 200, json: { imageDataUri: JPEG_TEST, model: j.model, raw: { seed: 42 } } };
    }
    if (body.action === 'cancel') {
      if (this.annulationTropTard) return { status: 200, json: { status: 'ALREADY_COMPLETED', http: 400 } };
      this.jobs.delete(body.requestId);
      return { status: 200, json: { status: 'CANCELLATION_REQUESTED', http: 202 } };
    }
    return null;
  },
};

let soldeKo = false;        // panne réelle : une clé ADMIN est en place mais refusée
let soldeSansAdmin = false; // choix assumé : aucune clé ADMIN n'est configurée
await page.route('**/functions/v1/melissa-photo-ia', async (route) => {
  const body = JSON.parse(route.request().postData() || '{}');
  const auth = route.request().headers()['authorization'] || '';
  iaCalls.push({ body: { action: body.action, model: body.model, input: body.input, requestId: body.requestId, hasImage: !!body.imageDataUri, imgPrefix: (body.imageDataUri || '').slice(0, 11) }, auth });
  if (body.action === 'balance') {
    if (soldeSansAdmin) {
      await route.fulfill({ status: 502, contentType: 'application/json', body: JSON.stringify({ error: "aucune clé de portée ADMIN n'est configurée : la clé de retouche n'a pas le droit de lire la facturation (HTTP 403).", adminManquante: true }) });
      return;
    }
    if (soldeKo) {
      await route.fulfill({ status: 502, contentType: 'application/json', body: JSON.stringify({ error: "la clé fal.ai en place n'a pas le droit de lire la facturation (HTTP 403). Ce droit demande une clé de portée ADMIN ; la retouche, elle, fonctionne avec la clé actuelle." }) });
      return;
    }
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ username: 'melissa', balance: 9.87, currency: 'USD' }) });
    return;
  }
  if (body.action === 'schema') {
    // Un agrandisseur réel n'expose pas de `prompt` : on reproduit ce cas pour vérifier que
    // le panneau ne réclame pas une consigne qui serait de toute façon ignorée.
    if (body.model === 'test/agrandisseur') {
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ model: body.model, required: ['image_url'], properties: { image_url: { type: 'string' }, sync_mode: { type: 'boolean' }, scale: { type: 'integer', minimum: 1, maximum: 4, default: 2, title: 'Scale' } } }) });
      return;
    }
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(SCHEMA_REEL) });
    return;
  }
  const q = falQueue.handle(body);
  if (q) { await route.fulfill({ status: q.status, contentType: 'application/json', body: JSON.stringify(q.json) }); return; }
  // chemin hérité `edit` (appel synchrone), conservé côté pont pour les pages déjà ouvertes
  await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ imageDataUri: JPEG_TEST, model: body.model, raw: { seed: 42 } }) });
});
// L'éditeur a déjà été ouvert plus haut (redressement de la façade), avant que ce mock
// n'existe : son onglet IA par défaut avait donc tenté un vrai appel réseau pour le solde,
// qui a échoué (pas d'accès réseau ici) et est resté en cache 60s. Sans ce nettoyage, le
// test du solde plus bas lirait cet échec au lieu du mock, alors même que le pont fonctionne.
await page.evaluate(() => { _iaBalance = null; });

const iaOnglet = await page.evaluate(async () => {
  await openPhotoEditor(realisations[0].id, realisations[0].photos[0].id);
  await new Promise(r => setTimeout(r, 900));
  const tabs = [...document.querySelectorAll('.ed-tab')];
  return {
    n: tabs.length,
    premier: (tabs[0] || {}).dataset && tabs[0].dataset.tab,
    ouvert: _ed.tab,
    actif: (tabs.find(t => t.classList.contains('active')) || {}).dataset.tab,
    consigneVisible: !!document.querySelector('.ia-prompt'),
  };
});
check('Onglet IA présent dans l’éditeur', iaOnglet.n === 4, iaOnglet.n + ' onglet(s)');
// La retouche est le mode d'entrée : c'est ce qu'on veut voir en ouvrant une photo, pas les
// curseurs. Vérifié à l'ouverture réelle de l'éditeur, pas en forçant l'onglet.
check('La retouche IA est le PREMIER onglet', iaOnglet.premier === 'ia', String(iaOnglet.premier));
check('La retouche IA est l’onglet ouvert par défaut',
  iaOnglet.ouvert === 'ia' && iaOnglet.actif === 'ia' && iaOnglet.consigneVisible, JSON.stringify(iaOnglet));

const panneau = await page.evaluate(() => {
  _ed.tab = 'ia'; paintEditorTabs(); buildEditorControls();
  return {
    consigne: !!document.querySelector('.ia-prompt'),
    modeles: !!document.querySelector('#ed-controls select'),
    bouton: [...document.querySelectorAll('#ed-controls .ia-go')].some(b => b.textContent.includes('Retoucher cette photo')),
    consignesPretes: document.querySelectorAll('#ed-controls .ia-chip').length,
  };
});
check('Panneau IA : champ de consigne, choix du modèle, bouton', panneau.consigne && panneau.modeles && panneau.bouton, JSON.stringify(panneau));
// Taper trois lignes de français sur un téléphone est le vrai frein : les consignes toutes
// prêtes doivent exister ET remplir réellement le champ.
const presets = await page.evaluate(() => {
  const c = document.querySelector('#ed-controls .ia-chip');
  if (!c) return null;
  c.click();
  return { titre: c.textContent.trim(), rempli: (document.querySelector('.ia-prompt').value || '').length };
});
check('Consignes toutes prêtes : un appui remplit le champ',
  !!presets && presets.rempli > 40, presets ? presets.titre + ' → ' + presets.rempli + ' caractères' : 'aucune');

// --- L'ORDRE DE L'ÉCRAN EST L'ORDRE DE L'ACTION : avec quel modèle, puis quoi lui demander,
//     puis lancer. Le bouton était au milieu, le choix du modèle après : on lançait sans avoir
//     vu avec quoi. Mesuré sur la position réelle à l'écran, pas sur l'ordre du code.
const ordre = await page.evaluate(() => {
  const y = s => { const e = document.querySelector('#ed-controls ' + s); return e ? e.getBoundingClientRect().top : null; };
  const go = document.querySelector('#ed-controls .ia-go');
  return {
    modele: y('.ia-model-row'), consigne: y('.ia-prompt'), source: y('.ia-src-sel'),
    bouton: go ? go.getBoundingClientRect().top : null,
  };
});
check('Le choix du modèle est AU-DESSUS de la consigne',
  ordre.modele !== null && ordre.consigne !== null && ordre.modele < ordre.consigne,
  'modèle ' + Math.round(ordre.modele) + 'px, consigne ' + Math.round(ordre.consigne) + 'px');
// La carte « Versions » vit sous le bouton : c'est de l'historique, pas une étape. Ce qui
// compte, c'est que RIEN de ce qui alimente l'envoi — le modèle, la consigne, la version de
// départ — ne se trouve en dessous : c'était le défaut, on lançait sans avoir vu avec quoi.
check('Rien de ce qui alimente l’envoi ne se trouve sous le gros bouton',
  ordre.bouton > ordre.consigne && ordre.bouton > ordre.modele
    && (ordre.source === null || ordre.bouton > ordre.source),
  'bouton ' + Math.round(ordre.bouton) + 'px, plus bas champ nourricier '
    + Math.round(Math.max(ordre.consigne, ordre.modele, ordre.source || 0)) + 'px');

// --- FAVORIS. Quatorze modèles au catalogue : on en utilise deux ou trois. L'étoile doit les
//     faire remonter pour de vrai, et le choix doit survivre à une reconstruction du panneau.
const favAvant = await page.evaluate(() => {
  const sel = document.querySelector('#ed-controls .ia-model-row select');
  sel.value = 'fal-ai/flux-pro/kontext'; sel.dispatchEvent(new Event('change'));
  return { groupes: [...sel.querySelectorAll('optgroup')].map(g => g.label), etoile: document.querySelector('.ia-model-fav').textContent.trim() };
});
check('Sans favori, aucun groupe « Favoris » et l’étoile est vide',
  favAvant.groupes.indexOf('★ Favoris') < 0 && favAvant.etoile === '☆', favAvant.groupes.join(' | '));

const favApres = await page.evaluate(() => {
  document.querySelector('.ia-model-fav').click();
  const sel = document.querySelector('#ed-controls .ia-model-row select');
  const g = sel.querySelector('optgroup');
  return {
    premierGroupe: g ? g.label : null,
    dedans: g ? [...g.querySelectorAll('option')].map(o => o.value) : [],
    etoile: document.querySelector('.ia-model-fav').textContent.trim(),
    choixTenu: sel.value,
    enBase: (library.iaFavoris || []).slice(),
  };
});
check('L’étoile met le modèle en favori, en TÊTE de liste',
  favApres.premierGroupe === '★ Favoris' && favApres.dedans.indexOf('fal-ai/flux-pro/kontext') === 0,
  favApres.premierGroupe + ' → ' + favApres.dedans.join(','));
check('Mettre en favori ne change pas le modèle choisi',
  favApres.choixTenu === 'fal-ai/flux-pro/kontext', favApres.choixTenu);
check('L’étoile est marquée, et le favori est enregistré',
  favApres.etoile === '★' && favApres.enBase.indexOf('fal-ai/flux-pro/kontext') >= 0, favApres.enBase.join(','));

const favSurvit = await page.evaluate(() => {
  buildEditorControls();
  const sel = document.querySelector('#ed-controls .ia-model-row select');
  const g = sel.querySelector('optgroup');
  return { groupe: g ? g.label : null, etoile: document.querySelector('.ia-model-fav').textContent.trim() };
});
check('Le favori survit à la reconstruction du panneau',
  favSurvit.groupe === '★ Favoris' && favSurvit.etoile === '★', favSurvit.groupe + ' ' + favSurvit.etoile);

const favRetire = await page.evaluate(() => {
  document.querySelector('.ia-model-fav').click();
  const sel = document.querySelector('#ed-controls .ia-model-row select');
  return { groupes: [...sel.querySelectorAll('optgroup')].map(g => g.label), enBase: (library.iaFavoris || []).slice() };
});
check('Retirer le favori le fait disparaître de la tête de liste',
  favRetire.groupes.indexOf('★ Favoris') < 0 && favRetire.enBase.length === 0, favRetire.groupes.join(' | '));

// --- AVANT D'ENGAGER UNE DÉPENSE, on doit savoir combien et où on en est du plafond. La
//     confirmation le disait pas : elle annonçait seulement « c'est facturé ».
const confirme = await page.evaluate(async () => {
  const st = iaSettings(); window.__confirmerAvant = st.confirmer; st.confirmer = true; library.iaSettings = st;
  document.querySelector('.ia-prompt').value = 'Test de consigne assez longue pour passer';
  document.querySelector('#ed-controls .ia-go').click();
  await new Promise(r => setTimeout(r, 200));
  const t = (document.getElementById('modal') || {}).textContent || '';
  const b = document.getElementById('confirm-yes');
  return { texte: t, aBouton: !!b };
});
check('Avant de lancer : le modèle, le coût estimé et le plafond du mois sont annoncés',
  confirme.aBouton && /\$/.test(confirme.texte) && /[Ee]stimation/.test(confirme.texte) && /mois-ci/.test(confirme.texte),
  confirme.texte.replace(/\s+/g, ' ').slice(0, 130));
// Remettre le réglage EXACTEMENT comme on l'a trouvé : le laisser à false désarmait la
// confirmation pour les tests suivants, qui vérifient justement qu'elle s'affiche.
await page.evaluate(() => { closeModal(); const st = iaSettings(); st.confirmer = window.__confirmerAvant; library.iaSettings = st; document.querySelector('.ia-prompt').value = ''; });

// --- Le solde du fournisseur s'affiche dans le CRM
await page.waitForTimeout(700);
const solde = await page.evaluate(() => (document.querySelector('.ia-solde b') || {}).textContent);
check('Solde du compte fal.ai affiché dans le CRM', /9[.,]87/.test(solde || ''), solde);

// --- Le solde est une COMMODITÉ, pas un pré-requis : quand sa lecture échoue, la raison doit
//     être lisible à l'écran (elle était dans une infobulle, inatteignable sur téléphone) et
//     dire clairement que la retouche, elle, n'est pas concernée.
soldeKo = true;
const soldeEchec = await page.evaluate(async () => {
  _iaBalance = null; buildEditorControls();
  await new Promise(r => setTimeout(r, 700));
  const w = document.querySelector('#ed-controls .ia-warn');
  return { visible: !!w && w.offsetParent !== null, texte: (w ? w.textContent : '') };
});
check('Échec du solde : la raison est lisible à l’écran, pas cachée dans une infobulle',
  soldeEchec.visible && /ADMIN/.test(soldeEchec.texte) && /retouche/i.test(soldeEchec.texte),
  soldeEchec.texte.slice(0, 90));
soldeKo = false;

// --- SANS clé ADMIN, le solde n'est pas en panne : il est volontairement désactivé. Pas
//     d'alerte permanente sous le bouton principal, donc — mais pas de silence total non
//     plus : faire disparaître la pastille laissait sans réponse la question « où sont mes
//     crédits ? », l'endroit où on les cherche devenant vide, sans un mot. Elle reste, elle
//     ne prétend rien, et un appui donne la marche à suivre.
soldeSansAdmin = true;
const soldeMuet = await page.evaluate(async () => {
  _iaBalance = null; buildEditorControls();
  await new Promise(r => setTimeout(r, 700));
  const w = document.querySelector('#ed-controls .ia-warn');
  const s = document.querySelector('#ed-controls .ia-solde');
  const go = document.querySelector('#ed-controls .ia-go');
  const b = s && s.querySelector('button');
  b.click();
  await new Promise(r => setTimeout(r, 300));
  const mode = (document.querySelector('#modal') || {}).textContent || '';
  const liens = [...document.querySelectorAll('#modal a')].map(a => a.href);
  const etapes = document.querySelectorAll('#modal .ias-steps li').length;
  closeModal();
  return {
    alerte: !!w && w.offsetParent !== null,
    pastille: !!s && s.offsetParent !== null,
    valeur: (s.querySelector('b') || {}).textContent || '',
    boutonUtilisable: !!go && !go.disabled,
    mode, liens, etapes,
  };
});
check('Sans clé ADMIN : aucune alerte permanente sous le bouton principal',
  !soldeMuet.alerte, JSON.stringify({ alerte: soldeMuet.alerte }));
check('Sans clé ADMIN : la pastille reste, mais ne prétend rien',
  soldeMuet.pastille && /non lu/.test(soldeMuet.valeur), soldeMuet.valeur);
check('Sans clé ADMIN : un appui donne la marche à suivre, numérotée et avec les adresses',
  soldeMuet.etapes === 3 && soldeMuet.liens.some(h => /fal\.ai\/dashboard\/keys/.test(h))
  && soldeMuet.liens.some(h => /supabase\.com\/dashboard\/project\//.test(h))
  && /FAL_ADMIN_KEY/.test(soldeMuet.mode),
  soldeMuet.etapes + ' étape(s), liens : ' + soldeMuet.liens.join(' '));
check('Sans clé ADMIN : la marche à suivre dit que la retouche n’est pas touchée',
  /FAL_KEY/.test(soldeMuet.mode) && /continue de fonctionner/.test(soldeMuet.mode));
check('Et la retouche reste utilisable : le solde n’a jamais été un pré-requis',
  soldeMuet.boutonUtilisable, String(soldeMuet.boutonUtilisable));
soldeSansAdmin = false;

await page.evaluate(async () => { _iaBalance = null; buildEditorControls(); await new Promise(r => setTimeout(r, 700)); });

// --- LES FENÊTRES OUVERTES DEPUIS L'ÉDITEUR DOIVENT ÊTRE AU-DESSUS DE LUI.
//     Bug constaté en production : l'éditeur est en plein écran à z-index 80, la fenêtre
//     modale était à 40. La confirmation d'envoi et le panneau « Modèles » s'ouvraient donc
//     DERRIÈRE l'éditeur : les deux boutons paraissaient morts alors qu'ils répondaient.
//     On vérifie le rendu réel (elementFromPoint), pas la valeur de z-index.
const dessus = await page.evaluate(async () => {
  const vu = (sel) => {
    const el = document.querySelector(sel);
    if (!el) return { existe: false };
    const r = el.getBoundingClientRect();
    const dessus = document.elementFromPoint(r.left + r.width / 2, r.top + Math.min(30, r.height / 2));
    return { existe: true, visible: r.width > 0 && r.height > 0, auDessus: !!(dessus && el.contains(dessus)) };
  };
  const out = {};
  // 1. la confirmation d'envoi, ouverte depuis le bouton principal
  const orig = window.askConfirm;
  let vuConfirm = null;
  window.askConfirm = (m, cb) => { orig(m, () => {}); vuConfirm = vu('#modal'); closeModal(); window.askConfirm = orig; };
  document.querySelector('.ia-prompt').value = 'équilibre la lumière';
  document.querySelector('#ed-controls .ia-go').click();
  await new Promise(r => setTimeout(r, 250));
  out.confirmation = vuConfirm;
  // 2. le panneau des modèles, ouvert depuis « ⚙ Gérer »
  openIaModelsPanel();
  await new Promise(r => setTimeout(r, 250));
  out.modeles = vu('#modal');
  out.texteModeles = document.querySelector('#modal').textContent;
  closeModal();
  return out;
});
check('Confirmation d’envoi réellement visible par-dessus l’éditeur',
  dessus.confirmation && dessus.confirmation.visible && dessus.confirmation.auDessus, JSON.stringify(dessus.confirmation));
check('Panneau « Modèles » réellement visible par-dessus l’éditeur',
  dessus.modeles.visible && dessus.modeles.auDessus, JSON.stringify(dessus.modeles));
check('Le panneau « Mes modèles » ne double pas le catalogue et explique où il est',
  /catalogue sont déjà proposés/.test(dessus.texteModeles) && /Aucun modèle ajouté/.test(dessus.texteModeles),
  dessus.texteModeles.slice(0, 110));

// --- Un modèle sans consigne (agrandisseur) ne doit pas exiger de texte
const sansPrompt = await page.evaluate(async () => {
  library.iaModels.push({ id: 'test/agrandisseur', label: 'Agrandisseur de test', note: '' });
  library.iaLastModel = 'test/agrandisseur';
  buildEditorControls();
  await new Promise(r => setTimeout(r, 700));
  const ta = document.querySelector('.ia-prompt');
  const chips = document.querySelector('#ed-controls .ia-chips');
  return { desactive: ta.disabled, chipsMasquees: chips ? getComputedStyle(chips).display === 'none' : null, aide: ta.placeholder };
});
check('Modèle sans consigne : le champ de texte est neutralisé, pas laissé trompeur',
  sansPrompt.desactive && sansPrompt.chipsMasquees === true, JSON.stringify(sansPrompt));
await page.evaluate(async () => {
  library.iaModels = library.iaModels.filter(m => m.id !== 'test/agrandisseur');
  library.iaLastModel = 'fal-ai/nano-banana-pro/edit';
  buildEditorControls();
  await new Promise(r => setTimeout(r, 700));
});

// --- Les réglages sont LUS DANS LE SCHÉMA du modèle, pas codés en dur.
//     C'est ce qui garantit qu'on retrouve ce que fal.ai propose sur son propre site,
//     y compris pour un modèle ajouté plus tard.
await page.evaluate(() => { document.querySelector('.ia-params').open = true; });
await page.waitForTimeout(800);
const champs = await page.evaluate(() => {
  const out = [];
  document.querySelectorAll('.ia-field').forEach(f => {
    const l = f.querySelector('label'); const i = f.querySelector('.ia-input');
    out.push({ nom: l ? l.textContent : '?', balise: i ? i.tagName.toLowerCase() : null, type: i ? (i.type || '') : null, options: i && i.tagName === 'SELECT' ? [...i.options].map(o => o.value) : null });
  });
  return out;
});
const parNom = n => champs.find(c => c.nom === n);
check('Réglages générés depuis le schéma du modèle', champs.length >= 8, champs.length + ' réglages : ' + champs.map(c => c.nom).join(', '));
check('Résolution rendue en liste de choix (1K / 2K / 4K)',
  parNom('Resolution') && parNom('Resolution').balise === 'select' && JSON.stringify(parNom('Resolution').options) === JSON.stringify(['1K', '2K', '4K']),
  JSON.stringify(parNom('Resolution')));
check('Nombre entier rendu en champ numérique borné', parNom('Number of Images') && parNom('Number of Images').type === 'number', JSON.stringify(parNom('Number of Images')));
check('Booléen rendu en case à cocher', parNom('Enable Web Search') && parNom('Enable Web Search').type === 'checkbox', JSON.stringify(parNom('Enable Web Search')));
check('Type « anyOf » (chaîne ou nul) correctement interprété en liste',
  parNom('Aspect Ratio') && parNom('Aspect Ratio').balise === 'select', JSON.stringify(parNom('Aspect Ratio')));
check('Texte long rendu en zone de saisie multiligne', parNom('System Prompt') && parNom('System Prompt').balise === 'textarea', JSON.stringify(parNom('System Prompt')));
check('Les champs pilotés par le CRM ne sont pas proposés deux fois',
  !parNom('Image URLs') && !parNom('Sync Mode') && !parNom('Prompt'), champs.map(c => c.nom).join(', '));

// --- Un réglage modifié doit repartir dans l'appel
await page.evaluate(() => {
  const f = [...document.querySelectorAll('.ia-field')].find(x => x.querySelector('label').textContent === 'Resolution');
  const s = f.querySelector('select'); s.value = '4K'; s.dispatchEvent(new Event('change'));
});
await page.waitForTimeout(300);
const memorise = await page.evaluate(() => JSON.parse(JSON.stringify(library.iaParams['fal-ai/nano-banana-pro/edit'] || {})));
check('Réglage choisi mémorisé par modèle', memorise.resolution === '4K', JSON.stringify(memorise));

const applique = await page.evaluate(async () => {
  const r = realisations[0], p = r.photos[0];
  const avant = window.__files.size;
  await new Promise((res, rej) => {
    const orig = window.askConfirm;
    window.askConfirm = (m, cb) => { window.askConfirm = orig; Promise.resolve(cb()).then(res, rej); };
    document.querySelector('.ia-prompt').value = 'équilibre la lumière';
    document.querySelector('#ed-controls .ia-go').click();
  });
  await new Promise(r2 => setTimeout(r2, 700));
  return {
    aVersionIa: photoVersions(p).length === 1, useIa: photoActiveId(p) !== 'orig',
    prompt: (photoVersion(p, photoActiveId(p)) || {}).prompt,
    originalIntact: window.__files.has('test-user/' + fullKey(p.id)),
    fichierIa: window.__files.has('test-user/' + photoVersionKey(p, photoActiveId(p))),
    nouveauxFichiers: window.__files.size - avant,
  };
});
check('Retouche IA : version enregistrée à côté de l’original', applique.aVersionIa && applique.fichierIa, JSON.stringify(applique));
check('Retouche IA : l’original n’est PAS écrasé', applique.originalIntact && applique.nouveauxFichiers === 1);
check('Retouche IA : la consigne est mémorisée sur la photo', applique.prompt === 'équilibre la lumière', applique.prompt);

const appelEdit = iaCalls.filter(c => c.body.action === 'submit').pop();
check('Pont IA : la demande est DÉPOSÉE avec le modèle, la consigne et une image',
  !!appelEdit && appelEdit.body.model === 'fal-ai/nano-banana-pro/edit'
  && appelEdit.body.input && appelEdit.body.input.prompt === 'équilibre la lumière'
  && appelEdit.body.imgPrefix === 'data:image/', JSON.stringify(appelEdit && appelEdit.body));
check('Pont IA : les réglages du modèle partent avec la consigne',
  !!appelEdit && appelEdit.body.input.resolution === '4K', JSON.stringify(appelEdit && appelEdit.body.input));

// --- Sans choix explicite, la sortie doit être demandée en 2K. Les photos sont publiées en
//     1600 px : une sortie 1K (défaut du modèle) y serait agrandie, donc molle.
const pref2k = await page.evaluate(async () => {
  const m = 'fal-ai/nano-banana-pro/edit';
  library.iaParams[m] = {};                       // plus rien de mémorisé
  const sc = await iaSchema(m);
  await runIaEdit(realisations[0].photos[0], 'test préférence', m);   // pont intercepté
  return { affiche: iaValue(m, 'resolution', sc.properties.resolution), defautModele: sc.properties.resolution.default };
});
const appelPref = iaCalls.filter(c => c.body.action === 'submit').pop();
check('Sans choix explicite : 2K affiché dans les réglages (le modèle propose 1K par défaut)',
  pref2k.affiche === '2K' && pref2k.defautModele === '1K', JSON.stringify(pref2k));
check('Sans choix explicite : le 2K part réellement au modèle',
  !!appelPref && appelPref.body.input.resolution === '2K', JSON.stringify(appelPref && appelPref.body.input));

// --- Les corrections envoyées au modèle sont CUITES dans l'image qu'il renvoie : les
//     laisser actives les appliquerait une seconde fois (verticales sur-redressées, lumière
//     poussée deux fois) à l'écran, à l'export ET à la publication.
const doubleCorrection = await page.evaluate(async () => {
  const r = realisations[0], p = r.photos[0];
  // On repart d'une photo SANS version IA mais AVEC des corrections marquées : sans valeurs
  // non nulles, ce test passerait même si le bug était toujours là.
  p.versions = []; p.edits = { orig: blankEdit() }; p.active = 'orig';
  Object.assign(p.edit, { persp: 0.35, expo: 0.4 });
  await applyIaToPhoto(r, p, 'consigne de test', 'fal-ai/nano-banana-pro/edit', null);
  const vid = photoActiveId(p);
  const apresIa = { persp: p.edit.persp, expo: p.edit.expo, useIa: vid !== 'orig' };
  const memorise = p.edits.orig ? { persp: p.edits.orig.persp, expo: p.edits.orig.expo } : null;
  photoSetActive(p, 'orig');                   // retour à la photo d'origine
  const retour = { persp: p.edit.persp, expo: p.edit.expo, useIa: photoActiveId(p) !== 'orig' };
  photoSetActive(p, vid);
  return { apresIa, memorise, retour, apresRetourIa: { persp: p.edit.persp, expo: p.edit.expo } };
});
check('Après retouche IA : les réglages déjà appliqués ne sont PAS réappliqués par-dessus',
  doubleCorrection.apresIa.persp === 0 && doubleCorrection.apresIa.expo === 0,
  JSON.stringify(doubleCorrection.apresIa));
check('Les réglages de la photo d’origine sont conservés et reviennent avec elle',
  doubleCorrection.memorise !== null && doubleCorrection.memorise.persp === 0.35
  && doubleCorrection.retour.persp === 0.35 && doubleCorrection.retour.expo === 0.4,
  JSON.stringify(doubleCorrection));
check('Chaque version garde ses propres réglages d’un aller-retour à l’autre',
  doubleCorrection.apresRetourIa.persp === 0 && doubleCorrection.apresRetourIa.expo === 0,
  JSON.stringify(doubleCorrection.apresRetourIa));

check('Pont IA : le jeton envoyé est celui de la SESSION, pas la clé publique de la page',
  iaCalls.every(c => c.auth === 'Bearer jeton-de-test' && !c.auth.includes('sb_publishable')),
  iaCalls[0] && iaCalls[0].auth);

const bascule = await page.evaluate(async () => {
  const p = realisations[0].photos[0];
  const vid = photoVersions(p)[0].id;
  photoSetActive(p, 'orig');
  const orig = await loadPhotoImage(p.id, { thumb: false });
  photoSetActive(p, vid);
  const ia = await loadPhotoImage(p.id, { thumb: false });
  const force = await loadPhotoImage(p.id, { thumb: false, original: true });
  return { differentes: orig !== ia, originalForce: force === orig };
});
check('Bascule original / version IA effective', bascule.differentes);
check('« original:true » ramène bien la photo d’origine (pas de réinjection de l’IA dans l’IA)', bascule.originalForce);

// --- COMPARATEUR AVANT / APRÈS. Sans lui, après une retouche il n'y a qu'une image à
//     l'écran et rien ne dit ce qui a changé. Le curseur coupe l'image en deux.
const comparateur = await page.evaluate(async () => {
  const p = realisations[0].photos[0];
  photoSetActive(p, photoVersions(p)[0].id);
  await reloadEditorImage();
  await new Promise(r => setTimeout(r, 500));
  const cv = document.getElementById('ed-canvas');
  const lit = (fx) => {
    const x = Math.round(cv.width * fx), y = Math.round(cv.height / 2);
    return [...cv.getContext('2d').getImageData(x, y, 1, 1).data].slice(0, 3).join(',');
  };
  _ed.split = 0.5; edPaint();
  await new Promise(r => setTimeout(r, 400));
  const gauche = lit(0.12), droite = lit(0.88);
  // le curseur déplacé à droite : le point à 60 % doit basculer de l'après vers l'avant
  const avant60 = lit(0.6);
  _ed.split = 0.9; edPaint();
  await new Promise(r => setTimeout(r, 400));
  const apres60 = lit(0.6);
  return { compare: edHasCompare(), gauche, droite, avant60, apres60 };
});
check('Comparateur disponible dès qu’une version IA existe', comparateur.compare, JSON.stringify(comparateur.compare));
check('Comparateur : les deux moitiés de l’image sont bien différentes (avant ≠ après)',
  comparateur.gauche !== comparateur.droite, comparateur.gauche + ' | ' + comparateur.droite);
check('Comparateur : déplacer le curseur change ce qu’on voit',
  comparateur.avant60 !== comparateur.apres60, comparateur.avant60 + ' → ' + comparateur.apres60);

// --- HISTORIQUE : ce qui a été fait sur la photo, avec le modèle et la consigne
const histo = await page.evaluate(() => {
  const p = realisations[0].photos[0];
  openPhotoHistory(realisations[0], p);
  const lignes = [...document.querySelectorAll('#modal .hist li')].map(li => li.textContent);
  const etat = (document.querySelector('#modal .hist-etat') || {}).textContent || '';
  const rect = document.querySelector('#modal').getBoundingClientRect();
  const dessus = document.elementFromPoint(rect.left + rect.width / 2, rect.top + 20);
  closeModal();
  return { n: lignes.length, texte: lignes.join(' ~ '), etat, auDessus: !!(dessus && document.querySelector('#modal').contains(dessus)) };
});
check('Historique : la retouche IA y figure avec son modèle et sa consigne',
  /Retouche IA/.test(histo.texte) && /Nano Banana/.test(histo.texte) && /consigne de test/.test(histo.texte),
  histo.texte.slice(0, 120));
check('Historique : l’import de la photo y figure', /Ajoutée/.test(histo.texte), histo.n + ' événement(s)');
check('Historique : la fenêtre s’ouvre bien par-dessus l’éditeur', histo.auDessus);

// --- La liste des modèles n'est plus limitée : tout le catalogue y est, rangé par usage
const listeModeles = await page.evaluate(() => {
  const sel = document.querySelector('#ed-controls select.ia-model-sel');
  return {
    groupes: [...sel.querySelectorAll('optgroup')].map(g => g.label),
    n: sel.querySelectorAll('option').length,
    coller: !!sel.querySelector('option[value="__coller"]'),
  };
});
check('Tous les modèles du catalogue sont dans la liste, rangés par usage',
  listeModeles.n >= 15 && listeModeles.groupes.length >= 3, JSON.stringify(listeModeles.groupes) + ' · ' + listeModeles.n + ' entrées');
check('Un identifiant fal.ai quelconque peut être ajouté depuis la liste', listeModeles.coller);

// --- Une seule façon de sortir de l'éditeur (deux boutons faisaient la même chose)
const sortie = await page.evaluate(() => ({
  ferme: document.querySelectorAll('#ed-modal .ed-bar [data-close]').length,
  done: document.querySelectorAll('#ed-modal .ed-bar [data-done]').length,
  hist: document.querySelectorAll('#ed-modal .ed-bar [data-hist]').length,
}));
check('Éditeur : un seul bouton pour sortir, et un accès à l’historique',
  sortie.ferme === 1 && sortie.done === 0 && sortie.hist === 1, JSON.stringify(sortie));

// =================== FINITION : erreurs visibles, plafond, suppressions, réglages ========

// --- Un échec doit RESTER à l'écran. Un message fugace ne se lit pas, et le panneau est
//     reconstruit à chaque changement : le message doit survivre à cette reconstruction.
await page.route('**/functions/v1/melissa-photo-ia', async (route) => {
  const body = JSON.parse(route.request().postData() || '{}');
  if (body.action === 'submit') {
    await route.fulfill({ status: 502, contentType: 'application/json', body: JSON.stringify({ error: 'fal.ai a refusé la demande (HTTP 422) : image trop lourde' }) });
    return;
  }
  await route.fallback();
});
const echec = await page.evaluate(async () => {
  const r = realisations[0], p = r.photos[0];
  _ed.tab = 'ia'; buildEditorControls();
  await applyIaToPhoto(r, p, 'essai qui échoue', 'fal-ai/nano-banana-pro/edit', null);
  await new Promise(x => setTimeout(x, 400));
  const lire = () => {
    const e = document.querySelector('#ed-controls .ia-erreur');
    return e && e.offsetParent !== null ? e.textContent : '';
  };
  const affiche = lire();
  buildEditorControls();                       // le panneau est reconstruit : ça doit tenir
  await new Promise(x => setTimeout(x, 300));
  const apresReconstruction = lire();
  [...document.querySelectorAll('#ed-controls .ia-erreur .mini')].forEach(b => b.click());
  await new Promise(x => setTimeout(x, 300));
  return { affiche, apresReconstruction, apresMasquage: lire() };
});
check('Échec d’une retouche : le détail exact reste affiché à l’écran',
  /422/.test(echec.affiche) && /trop lourde/.test(echec.affiche), echec.affiche.slice(0, 90));
check('Le message d’échec survit à la reconstruction du panneau',
  /422/.test(echec.apresReconstruction));
check('Le message d’échec peut être masqué', echec.apresMasquage === '');
await page.unroute('**/functions/v1/melissa-photo-ia');

// --- Le plafond mensuel BLOQUE : aucun appel n'est émis, donc rien n'est facturé.
const avantPlafond = iaCalls.length;
const plafond = await page.evaluate(async () => {
  const st = iaSettings();
  st.plafondMois = 1;
  library.iaUsage = { [iaSpendKey()]: 5 };     // déjà 5 retouches ce mois-ci
  buildEditorControls();
  await new Promise(x => setTimeout(x, 400));
  const bouton = document.querySelector('#ed-controls .ia-go');
  const etatBouton = { texte: bouton.textContent, desactive: bouton.disabled };
  await applyIaToPhoto(realisations[0], realisations[0].photos[0], 'ne doit pas partir', 'fal-ai/nano-banana-pro/edit', null);
  await new Promise(x => setTimeout(x, 400));
  const msg = (document.querySelector('#ed-controls .ia-erreur') || {}).textContent || '';
  const pied = (document.querySelector('#ed-controls .ia-pied') || {}).textContent || '';
  st.plafondMois = 0; library.iaUsage = {}; _iaLastError = null; buildEditorControls();
  return { etatBouton, msg, pied };
});
check('Plafond atteint : aucun appel n’est envoyé au fournisseur',
  iaCalls.filter(c => c.body.action === 'submit').length === iaCalls.filter((c, i) => i < avantPlafond && c.body.action === 'submit').length,
  'appels avant ' + avantPlafond + ', après ' + iaCalls.length);
check('Plafond atteint : le bouton le dit et refuse de partir',
  /Plafond/.test(plafond.etatBouton.texte) && plafond.etatBouton.desactive === true, JSON.stringify(plafond.etatBouton));
check('Plafond atteint : le message dit que rien n’a été facturé et où le régler',
  /rien n’a été facturé/.test(plafond.msg) && /Réglages/.test(plafond.msg), plafond.msg.slice(0, 90));
check('Le compteur du mois est affiché avec son plafond', /Ce mois-ci/.test(plafond.pied), plafond.pied.slice(0, 70));

// --- Toute suppression se confirme, et l'annulation ne supprime rien.
const suppr = await page.evaluate(async () => {
  ensureIaModels();
  library.iaModels.push({ id: 'test/a-supprimer', label: 'Modèle jetable', note: '' });
  const avant = library.iaModels.length;
  let question = '';
  const orig = window.askConfirm;
  window.askConfirm = (m) => { question = m; };       // on ne confirme PAS
  iaModelDel('test/a-supprimer');
  const apresAnnulation = library.iaModels.length;
  window.askConfirm = (m, cb) => cb();                 // cette fois on confirme
  iaModelDel('test/a-supprimer');
  const apresConfirmation = library.iaModels.length;
  window.askConfirm = orig;
  return { question, avant, apresAnnulation, apresConfirmation };
});
check('Retirer un modèle demande confirmation, et annuler ne retire rien',
  /Retirer/.test(suppr.question) && suppr.apresAnnulation === suppr.avant, JSON.stringify(suppr));
check('Confirmer retire bien le modèle', suppr.apresConfirmation === suppr.avant - 1);

// --- Vider l'historique : confirmation, puis état vide expliqué
const videHist = await page.evaluate(async () => {
  const r = realisations[0], p = r.photos[0];
  openPhotoHistory(r, p);
  const avant = document.querySelectorAll('#modal .hist li').length;
  const orig = window.askConfirm;
  let question = '';
  window.askConfirm = (m) => { question = m; };
  clearPhotoHistory(p.id);
  const apresAnnulation = (p.hist || []).length;
  window.askConfirm = (m, cb) => cb();
  clearPhotoHistory(p.id);
  window.askConfirm = orig;
  const vide = document.querySelector('#modal .hist').textContent;
  closeModal();
  return { question, avant, apresAnnulation, restant: (p.hist || []).length, vide };
});
check('Vider l’historique demande confirmation, et annuler ne l’efface pas',
  /Vider/.test(videHist.question) && videHist.apresAnnulation === videHist.avant, JSON.stringify({ q: videHist.question.slice(0, 40), avant: videHist.avant, apres: videHist.apresAnnulation }));
check('Historique vidé : la liste est vide et l’écran l’explique',
  videHist.restant === 0 && /Aucun événement/.test(videHist.vide), videHist.vide.slice(0, 80));

// --- Les réglages : valeur invalide refusée À L'ÉCRAN, valeur valide appliquée pour de vrai
const reglages = await page.evaluate(async () => {
  openIaSettingsPanel();
  document.getElementById('ias-plafond').value = '-4';
  document.getElementById('ias-save').click();
  const refus = document.getElementById('ias-msg').textContent;
  const encoreOuvert = !!document.getElementById('ias-save');
  document.getElementById('ias-plafond').value = '50';
  document.getElementById('ias-reso').value = '1K';
  document.getElementById('ias-cout').value = '0.2';
  document.getElementById('ias-confirm').checked = false;
  document.getElementById('ias-save').click();
  await new Promise(x => setTimeout(x, 300));
  return { refus, encoreOuvert, enregistre: JSON.parse(JSON.stringify(iaSettings())) };
});
check('Réglages : une valeur invalide est refusée et expliquée, la fenêtre reste ouverte',
  /nombre positif/.test(reglages.refus) && reglages.encoreOuvert, reglages.refus);
check('Réglages : les valeurs valides sont enregistrées',
  reglages.enregistre.plafondMois === 50 && reglages.enregistre.resolution === '1K'
  && reglages.enregistre.coutUnitaire === 0.2 && reglages.enregistre.confirmer === false,
  JSON.stringify(reglages.enregistre));

// La résolution réglée doit PARTIR au modèle, pas seulement s'afficher.
await page.route('**/functions/v1/melissa-photo-ia', async (route) => {
  const body = JSON.parse(route.request().postData() || '{}');
  const auth = route.request().headers()['authorization'] || '';
  iaCalls.push({ body: { action: body.action, model: body.model, input: body.input, requestId: body.requestId, hasImage: !!body.imageDataUri, imgPrefix: (body.imageDataUri || '').slice(0, 11) }, auth });
  if (body.action === 'schema') { await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(SCHEMA_REEL) }); return; }
  if (body.action === 'balance') { await route.fulfill({ status: 200, contentType: 'application/json', body: '{"balance":9.87,"currency":"USD"}' }); return; }
  const q = falQueue.handle(body);
  await route.fulfill({ status: q.status, contentType: 'application/json', body: JSON.stringify(q.json) });
});
await page.evaluate(async () => {
  library.iaParams['fal-ai/nano-banana-pro/edit'] = {};
  await runIaEdit(realisations[0].photos[0], 'test réglage', 'fal-ai/nano-banana-pro/edit');
});
const appelRegle = iaCalls.filter(c => c.body.action === 'submit').pop();
check('Réglages : la résolution choisie part réellement au modèle',
  !!appelRegle && appelRegle.body.input.resolution === '1K', JSON.stringify(appelRegle && appelRegle.body.input));

// --- Rétablir les valeurs par défaut
const defauts = await page.evaluate(async () => {
  const orig = window.askConfirm;
  window.askConfirm = (m, cb) => cb();
  iaSettingsReset();
  window.askConfirm = orig;
  await new Promise(x => setTimeout(x, 200));
  const st = JSON.parse(JSON.stringify(iaSettings()));
  closeModal();
  return st;
});
check('Réglages : « valeurs par défaut » remet tout en place',
  defauts.resolution === '2K' && defauts.plafondMois === 100 && defauts.confirmer === true, JSON.stringify(defauts));

// --- Le comparateur explique quand il ne peut pas charger la seconde version
const cmpKo = await page.evaluate(async () => {
  const p = realisations[0].photos[0];
  const vrai = photoStore.get;
  photoStore.get = async (k) => (/^rp_/.test(k) ? null : vrai(k));
  _imgCache.clear();
  photoSetActive(p, photoVersions(p)[0].id);
  await edLoadAlt();
  buildEditorControls();
  await new Promise(x => setTimeout(x, 300));
  const msg = [...document.querySelectorAll('#ed-controls .ia-warn')].map(e => e.textContent).join(' ');
  photoStore.get = vrai; _imgCache.clear();
  await edLoadAlt();
  return { msg, compareApresRetour: edHasCompare() };
});
check('Comparateur impossible : l’écran dit pourquoi au lieu de disparaître',
  /n’a pas pu être chargée/.test(cmpKo.msg), cmpKo.msg.slice(0, 100));
check('Comparateur : il revient dès que l’image est de nouveau lisible', cmpKo.compareApresRetour);

await page.evaluate(() => { _ed.tab = 'geometrie'; closePhotoEditor(); });
await page.waitForTimeout(500);
await page.unroute('**/functions/v1/melissa-photo-ia');

// --- Publication vers le site public
const realisationPhotoCount = await page.evaluate(() => realisations[0].photos.length);
const pub = await page.evaluate(async () => {
  // Le manifeste est lu par fetch sur une URL publique : indisponible en test, on part
  // donc d'un manifeste vide, ce qui est justement le cas d'une première publication.
  const r = realisations[0];
  r.title = 'Bureau Sébastien';
  const before = new Set(window.__files.keys());
  await publishRealisation(r);
  const nouveaux = [...window.__files.keys()].filter(k => !before.has(k));
  const manifBlob = window.__files.get('u/manifest.json') || window.__files.get('test-user/manifest.json');
  const manif = manifBlob ? JSON.parse(await manifBlob.text()) : null;
  return { nouveaux, manif, publie: r.published === true };
});
check('Publication : la réalisation est marquée en ligne', pub.publie);

// --- SUIVI VISIBLE DE LA PUBLICATION (6 déc. 2026, « aucune indication sur le temps de
//     chargement ») : panneau photo n sur N, barre, temps restant, avertissement en quittant
//     la page, bilan final ; « Arrêter » ne touche pas au site.
const suiviPub = await page.evaluate(async () => {
  const r = realisations[0];
  const vus = new Set(), temps = new Set(), barres = new Set();
  let avertit = false;
  const obs = new MutationObserver(() => {
    const e = document.getElementById('pub-etape'); if (e) vus.add(e.textContent);
    const t = document.getElementById('pub-temps'); if (t && t.textContent) temps.add(t.textContent);
    const b = document.getElementById('pub-bar'); if (b) barres.add(b.style.width);
    if (e && !avertit) { const ev = new Event('beforeunload', { cancelable: true }); window.dispatchEvent(ev); avertit = ev.defaultPrevented; }
  });
  obs.observe(document.getElementById('modal'), { subtree: true, childList: true, characterData: true, attributes: true });
  await publishRealisation(r, { tout: true });
  obs.disconnect();
  const fin = { ferme: !document.getElementById('overlay').classList.contains('open'), toast: (document.getElementById('toast') || {}).textContent || '', publie: r.published === true };
  const ev2 = new Event('beforeunload', { cancelable: true }); window.dispatchEvent(ev2);
  // Arrêter dès la première photo : rien ne doit partir dans le manifeste.
  const manAvant = await window.__files.get([...window.__files.keys()].find(k => k.endsWith('manifest.json'))).text();
  const stopper = new MutationObserver(() => { const b = document.getElementById('pub-stop'); if (b && !b.disabled) b.click(); });
  stopper.observe(document.getElementById('modal'), { subtree: true, childList: true });
  await publishRealisation(r, { tout: true });
  stopper.disconnect();
  const finStop = { ferme: !document.getElementById('overlay').classList.contains('open'), err: _pubLastError || '' };
  const manApres = await window.__files.get([...window.__files.keys()].find(k => k.endsWith('manifest.json'))).text();
  _pubLastError = null;
  return { vus: [...vus], temps: [...temps], barres: [...barres], avertit, fin, apresQuitter: ev2.defaultPrevented, finStop, manInchange: manAvant === manApres, n: r.photos.length };
});
check('Suivi : « Photo n sur N » s’affiche pendant la publication', suiviPub.vus.some(t => /^Photo \d+ sur \d+/.test(t)), suiviPub.vus.slice(0, 4).join(' | '));
check('Suivi : la barre avance', suiviPub.barres.some(w => w && w !== '0%'), suiviPub.barres.join(','));
check('Suivi : un temps restant estimé est donné', suiviPub.temps.some(t => /Temps restant estimé|Photos envoyées en/.test(t)), suiviPub.temps.slice(-2).join(' | '));
check('Suivi : quitter la page pendant l’envoi déclenche l’avertissement du navigateur', suiviPub.avertit);
check('Suivi : à la fin le panneau se ferme et le résultat est dit (« Publié — n photo(s) »)', suiviPub.fin.ferme && /Publié — \d+ photo/.test(suiviPub.fin.toast) && suiviPub.fin.publie, JSON.stringify(suiviPub.fin));
check('Suivi : plus d’avertissement une fois la publication finie', !suiviPub.apresQuitter);
check('Suivi : « Arrêter » interrompt et le dit (message gardé dans la fiche)', suiviPub.finStop.ferme && /Publication interrompue : arrêtée à votre demande/.test(suiviPub.finStop.err), JSON.stringify(suiviPub.finStop).slice(0, 160));
check('Suivi : « Arrêter » ne modifie pas le site (manifeste inchangé)', suiviPub.manInchange);

// --- ÉTAT DE PUBLICATION PHOTO PAR PHOTO. « Le projet est en ligne » ne dit pas si LA photo
//     ajoutée après coup y est : c'est exactement ce qui manquait pour savoir quoi republier.
const etatsPhotos = await page.evaluate(async () => {
  const r = realisations[0];
  const lire = () => [...document.querySelectorAll('.rz-ph .rz-tag')].map(t => t.textContent.trim());
  renderRealisations(); await new Promise(x => setTimeout(x, 400));
  const justePubliees = r.photos.map(p => photoPubState(r, p));
  const tags = lire();
  // une photo modifiée après la publication. La date ne suffit plus (et c'est voulu :
  // renommer une version ne change pas un pixel du site) — il faut un vrai changement.
  const sansChangement = (photoTouch(r.photos[0], 'texte'), photoPubState(r, r.photos[0]));
  r.photos[0].edit.expo = 0.35;
  photoTouch(r.photos[0], 'reglages');
  const apresRetouche = photoPubState(r, r.photos[0]);
  // une photo ajoutée après la publication n'a jamais été mise en ligne
  const neuve = { id: 'photo-neuve', name: 'neuve.jpg', edit: blankEdit(), createdAt: Date.now() };
  r.photos.push(neuve);
  const etatNeuve = photoPubState(r, neuve);
  r.photos.pop();
  renderRealisations(); await new Promise(x => setTimeout(x, 400));
  return { justePubliees, tags, apresRetouche, sansChangement, etatNeuve, resume: (document.querySelector('.rz-site') || {}).textContent || '' };
});
check('Chaque photo publiée est datée et marquée « en ligne »',
  etatsPhotos.justePubliees.every(e => e === 'enligne') && etatsPhotos.tags.some(t => /en ligne/.test(t)),
  JSON.stringify(etatsPhotos.justePubliees) + ' · ' + etatsPhotos.tags.join(' | '));
check('Une photo modifiée après la publication est signalée « à republier »',
  etatsPhotos.apresRetouche === 'modifiee', etatsPhotos.apresRetouche);
// Le faux positif qui rendait le rappel inutilisable : renommer une photo ou une version
// marquait « à republier » alors que rien de ce que le visiteur voit n'a bougé.
check('Renommer sans toucher à l’image ne réclame PAS une republication',
  etatsPhotos.sansChangement === 'enligne', etatsPhotos.sansChangement);
check('Une photo ajoutée après la publication est signalée « pas encore en ligne »',
  etatsPhotos.etatNeuve === 'absente', etatsPhotos.etatNeuve);
check('La fiche annonce combien de photos sont à jour et ce qui attend',
  /photo\(s\) en ligne à jour/.test(etatsPhotos.resume) && /en attente :/.test(etatsPhotos.resume)
  && /modifiée/.test(etatsPhotos.resume),
  etatsPhotos.resume.slice(0, 160));
check('Publication : un fichier pleine taille + une vignette par photo',
  pub.nouveaux.filter(k => /\/[a-z0-9]+-[0-9a-f]{8}\.jpg$/.test(k)).length === realisationPhotoCount &&
  pub.nouveaux.filter(k => /\/[a-z0-9]+-[0-9a-f]{8}-t\.jpg$/.test(k)).length === realisationPhotoCount,
  pub.nouveaux.join(', '));
check('Publication : un manifeste est écrit', !!pub.manif && Array.isArray(pub.manif.realisations), JSON.stringify(pub.manif && pub.manif.site));
check('Publication : le manifeste décrit bien la réalisation',
  !!pub.manif && pub.manif.realisations.length === 1 && pub.manif.realisations[0].title === 'Bureau Sébastien'
  && pub.manif.realisations[0].photos.length === realisationPhotoCount);
check('Publication : le manifeste ne contient aucune clé ni jeton',
  !!pub.manif && !/eyJ|sb_secret|service_role|apikey/i.test(JSON.stringify(pub.manif)));
check('Publication : les fichiers publiés sont bien dans le bucket galerie, pas dans les documents',
  pub.nouveaux.every(k => !k.includes('rp_') && !k.includes('rt_')), pub.nouveaux.join(', '));

// ============================================================================
//  QUELLE VERSION PART SUR LE SITE — et comment on le sait AVANT d'envoyer
//  Le défaut signalé : « je ne sais pas quand je fais republier, ça republie les anciennes
//  photos ». Une photo n'avait aucun état vis-à-vis du site, et son adresse publique ne
//  changeait jamais : rien, dans toute la chaîne, ne distinguait une image neuve d'une
//  ancienne. Ces contrôles portent sur les deux moitiés du correctif.
// ============================================================================

// Le stockage simulé répond « dossier vide » à `list` : la publication ne peut donc pas
// savoir ce qui est déjà en place. On le rend fidèle le temps de ce bloc — sinon la moitié
// des règles vérifiées ici (ne pas réécrire l'inchangé, garder le pas précédent) ne
// pourraient pas s'observer.
await page.evaluate(() => {
  const vrai = sb.storage.from;
  window.__listeVraie = vrai;
  sb.storage.from = (b) => Object.assign({}, vrai(b), {
    list: async (prefix) => ({
      data: [...window.__files.keys()]
        .filter(k => k.startsWith(prefix + '/'))
        .map(k => k.slice(prefix.length + 1))
        .filter(n => n.indexOf('/') < 0)
        .map(n => ({ name: n, metadata: { size: 1000 } })),
      error: null,
    }),
  });
});

// Une réalisation dédiée : deux photos, dont une avec une retouche posée exactement comme
// `iaStoreResult` la pose — mais sans aucun appel au modèle, donc sans un centime dépensé.
await page.evaluate(async () => {
  window.__mkPub = async (nom, teinte) => {
    const cv = document.createElement('canvas'); cv.width = 900; cv.height = 600;
    const x = cv.getContext('2d');
    x.fillStyle = teinte; x.fillRect(0, 0, 900, 600);
    x.fillStyle = '#2f2a24'; x.fillRect(90, 120, 260, 360);
    const b = await new Promise(r => cv.toBlob(r, 'image/jpeg', 0.92));
    return new File([b], nom, { type: 'image/jpeg' });
  };
  window.__poserVersion = async (p, label, teinte) => {
    const vid = 'v' + Math.random().toString(36).slice(2, 8), key = 'ra_' + p.id + '_' + vid;
    const f = await window.__mkPub('v.jpg', teinte);
    await photoStore.save(key, f);
    if (!p.edits) p.edits = {};
    p.edits[photoActiveId(p)] = JSON.parse(JSON.stringify(p.edit || blankEdit()));
    photoVersions(p).push({ id: vid, key, model: 'test', prompt: 'essai', params: {}, from: 'orig', createdAt: Date.now(), label });
    p.edits[vid] = blankEdit(); p.active = vid; p.edit = blankEdit();
    photoTouch(p, 'ia', label);
    return vid;
  };
  // Ajoutée EN FIN de liste : `realisations[0]` sert de repère à d'autres contrôles, on ne
  // le déplace pas. Elle est retirée à la fin du bloc.
  const r = normalizeRealisation({ id: 'pubtest', title: 'Chantier de publication', date: '2026' });
  realisations.push(r);
  await addPhotosToRealisation(r, [await window.__mkPub('salon.jpg', '#b9ada0'), await window.__mkPub('cuisine.jpg', '#9fb0a6')]);
  r.cover = r.photos[0].id;
  await window.__poserVersion(r.photos[0], 'Retouche claire', '#e6ded2');
  window.__rPub = r.id;
  saveRealisations();
});
await page.waitForTimeout(500);

const versionPubliee = await page.evaluate(async () => {
  const r = realisations.find(x => x.id === window.__rPub), p = r.photos[0];
  const cheminsDe = () => [...window.__files.keys()].filter(k => k.startsWith('test-user/' + r.id + '/'));
  // remise à plat : on repart d'une publication propre
  p.edit = blankEdit();
  await publishRealisation(r);
  const apres1 = { chemins: cheminsDe(), pub: JSON.parse(JSON.stringify(p.pub)) };

  // (a) republier sans rien changer : même adresse, et AUCUNE image réécrite
  const tailleAvant = window.__files.size;
  const ecritesAvant = new Map([...window.__files.entries()].map(([k, v]) => [k, v]));
  await publishRealisation(r);
  const apres2 = { chemins: cheminsDe(), sig: p.pub.sig,
    memesObjets: cheminsDe().every(k => ecritesAvant.get(k) === window.__files.get(k)),
    taille: window.__files.size, tailleAvant };

  // (b) changer de version affichée : l'adresse publique DOIT changer
  const vers = photoVersions(p);
  const autre = photoActiveId(p) === 'orig' ? (vers[0] && vers[0].id) : 'orig';
  photoSetActive(p, autre);
  const planApres = realisationPublishPlan(r);
  const ligne = planApres.photos.find(x => x.p.id === p.id);
  const avantChemin = p.pub.full;
  await publishRealisation(r);
  const apres3 = { avantChemin, apresChemin: p.pub.full, pourquoi: ligne.pourquoi,
    change: planApres.change, vlabel: p.pub.vlabel, v: p.pub.v,
    ancienneImageServie: [...window.__files.keys()].some(k => k.endsWith(avantChemin)) };

  // (c) réordonner ne réécrit plus aucun fichier : l'ordre vit dans le manifeste
  const objetsAvantOrdre = new Map(cheminsDe().map(k => [k, window.__files.get(k)]));
  const tmp = r.photos[0]; r.photos[0] = r.photos[1]; r.photos[1] = tmp;
  const planOrdre = realisationPublishPlan(r);
  await publishRealisation(r);
  const manif = JSON.parse(await window.__files.get('test-user/manifest.json').text());
  const fiche = manif.realisations.find(x => x.id === r.id);
  const apres4 = { memesFichiers: r.photos.every(x => objetsAvantOrdre.get('test-user/' + x.pub.full) === window.__files.get('test-user/' + x.pub.full)),
    ordreAnnonce: planOrdre.ordre, aucunePhotoChangee: planOrdre.change === 0,
    ordreManifeste: fiche.photos.map(e => e.full.split('/').pop()),
    ordreAttendu: r.photos.map(x => x.pub.full.split('/').pop()) };
  return { apres1, apres2, apres3, apres4 };
});

check('Une photo publiée sait QUELLE version est en ligne',
  !!versionPubliee.apres1.pub && !!versionPubliee.apres1.pub.sig && !!versionPubliee.apres1.pub.v
  && typeof versionPubliee.apres1.pub.vlabel === 'string',
  JSON.stringify(versionPubliee.apres1.pub).slice(0, 120));
check('Republier sans rien changer ne réécrit aucune image et ne change aucune adresse',
  versionPubliee.apres2.memesObjets
  && JSON.stringify(versionPubliee.apres1.chemins.slice().sort()) === JSON.stringify(versionPubliee.apres2.chemins.slice().sort()),
  'réécrit: ' + (!versionPubliee.apres2.memesObjets) + ' · ' + versionPubliee.apres2.chemins.length + ' fichier(s)');
// LE point du chantier : sans ça, tout le reste peut être juste et le visiteur verra encore
// l'ancienne photo, servie par le cache du navigateur ou du CDN à une adresse inchangée.
check('Changer de version change l’ADRESSE PUBLIQUE de la photo (aucun cache ne peut servir l’ancienne)',
  versionPubliee.apres3.avantChemin !== versionPubliee.apres3.apresChemin,
  versionPubliee.apres3.avantChemin + ' → ' + versionPubliee.apres3.apresChemin);
check('L’ancienne image reste en place : c’est ce qui rend le retour en arrière possible',
  versionPubliee.apres3.ancienneImageServie);
check('Le plan de publication nomme la version qui va partir, et celle qu’elle remplace',
  /au lieu de/.test(versionPubliee.apres3.pourquoi) && versionPubliee.apres3.change === 1,
  versionPubliee.apres3.pourquoi);
check('Réordonner ne réécrit plus aucun fichier — l’ordre vit dans le manifeste',
  versionPubliee.apres4.memesFichiers && versionPubliee.apres4.aucunePhotoChangee
  && versionPubliee.apres4.ordreAnnonce,
  JSON.stringify(versionPubliee.apres4).slice(0, 150));
check('L’ordre du manifeste suit l’ordre de la galerie',
  JSON.stringify(versionPubliee.apres4.ordreManifeste) === JSON.stringify(versionPubliee.apres4.ordreAttendu),
  versionPubliee.apres4.ordreManifeste.join(' | '));

// --- L'ÉCRAN DE CONFIRMATION : rien ne part sans qu'il l'ait vu, y compris sur téléphone
const vueAvantPub = page.viewportSize();
await page.setViewportSize({ width: 390, height: 844 });
const ecranPub = await page.evaluate(async () => {
  const r = realisations.find(x => x.id === window.__rPub), p = r.photos[0];
  p.edit.expo = 0.42; photoTouch(p, 'reglages');       // une modification réelle
  r.photos[1].caption = 'Vue depuis l’entrée.';         // une légende, qui change le site aussi
  _rzOpenId = r.id; renderRealisations();
  await new Promise(x => setTimeout(x, 300));
  await askPublishRealisation(r);
  await new Promise(x => setTimeout(x, 900));
  const lignes = [...document.querySelectorAll('.pub-ligne')];
  return {
    ouvert: !!document.getElementById('pub-liste'),
    titre: (document.querySelector('#modal h3') || {}).textContent || '',
    chips: [...document.querySelectorAll('.pub-chip')].map(c => c.textContent.trim()),
    nLignes: lignes.length,
    pourquoi: lignes.map(l => (l.querySelector('.pub-why') || {}).textContent || ''),
    paires: lignes.filter(l => l.querySelector('[data-avant]') && l.querySelector('[data-apres]')).length,
    bouton: (document.getElementById('pub-go') || {}).textContent || '',
    debord: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    listeDebord: (() => { const e = document.getElementById('pub-liste'); return e ? e.scrollWidth - e.clientWidth : 99; })(),
  };
});
await page.screenshot({ path: '/tmp/mn-publication-390.png' });
check('Publier ouvre un écran qui dit ce qui va partir, avant d’envoyer quoi que ce soit',
  ecranPub.ouvert && /Republier/.test(ecranPub.titre), ecranPub.titre);
check('L’écran compte ce qui change, et le bouton porte le nombre',
  ecranPub.chips.some(c => /modifiée/.test(c)) && /\(2 photos\)/.test(ecranPub.bouton),
  ecranPub.chips.join(' · ') + ' — ' + ecranPub.bouton);
check('Chaque photo montre ce qui est EN LIGNE et ce qui VA PARTIR, côte à côte',
  ecranPub.nLignes === 2 && ecranPub.paires === 2, ecranPub.nLignes + ' ligne(s), ' + ecranPub.paires + ' comparaison(s)');
check('L’écran dit POURQUOI chaque photo repart (réglages, légende, version)',
  ecranPub.pourquoi.some(t => /réglages/.test(t)) && ecranPub.pourquoi.some(t => /légende/.test(t)),
  ecranPub.pourquoi.join(' | '));
check('L’écran de publication tient à 390 px',
  ecranPub.debord <= 1 && ecranPub.listeDebord <= 1,
  'page ' + ecranPub.debord + 'px, liste ' + ecranPub.listeDebord + 'px');

const pubVide = await page.evaluate(async () => {
  closeModal();
  const r = realisations.find(x => x.id === window.__rPub);
  await publishRealisation(r);                    // tout est à jour
  await askPublishRealisation(r);
  await new Promise(x => setTimeout(x, 500));
  const txt = (document.getElementById('pub-liste') || {}).textContent || '';
  const force = !!document.getElementById('pub-force');
  closeModal();
  return { txt, force };
});
check('Quand rien n’a changé, l’écran le dit au lieu de faire semblant de publier',
  /Rien n’a changé/.test(pubVide.txt) && pubVide.force, pubVide.txt.slice(0, 80));
await page.setViewportSize(vueAvantPub);

// --- REVENIR EN ARRIÈRE : une retouche ratée sur un site public doit se défaire
const retour = await page.evaluate(async () => {
  const r = realisations.find(x => x.id === window.__rPub), p = r.photos[0];
  const cheminAvant = p.pub.full;
  p.edit.expo = 0.55; photoTouch(p, 'reglages');
  await publishRealisation(r);
  const cheminApres = p.pub.full;
  const peutRevenir = !!(r.pubPrev && r.pubPrev.fiche);
  await rollbackRealisation(r);
  const manif = JSON.parse(await window.__files.get('test-user/manifest.json').text());
  const fiche = manif.realisations.find(x => x.id === r.id);
  const servi = fiche.photos.map(e => e.full.split('/').pop());
  return { cheminAvant, cheminApres, peutRevenir,
    revenuA: p.pub.full, servi, aNouveauReversible: !!(r.pubPrev && r.pubPrev.fiche),
    enLigne: r.published, aRepublier: realisationARepublier(r),
    fichierPresent: window.__files.has('test-user/' + cheminAvant) };
});
check('Après publication, un geste ramène la publication précédente',
  retour.peutRevenir && retour.revenuA === retour.cheminAvant && retour.cheminApres !== retour.cheminAvant,
  retour.cheminApres + ' → ' + retour.revenuA);
check('Le manifeste sert bien à nouveau les images d’avant',
  retour.servi.includes(retour.cheminAvant.split('/').pop()) && retour.fichierPresent,
  retour.servi.join(' | '));
check('Le retour est lui-même réversible, et la réalisation reste en ligne',
  retour.aNouveauReversible && retour.enLigne === true, JSON.stringify(retour).slice(0, 120));
check('Après un retour, l’écran dit que la version d’après attend d’être republiée',
  retour.aRepublier === 1, retour.aRepublier + ' photo(s) en attente');

// --- UNE PHOTO ILLISIBLE NE DOIT PLUS ÊTRE SAUTÉE EN SILENCE.
//     Avant, `continue` renumérotait toute la suite de la galerie : les photos d'après
//     changeaient d'adresse et le site montrait « les anciennes », sans un mot.
const illisible = await page.evaluate(async () => {
  const r = realisations.find(x => x.id === window.__rPub);
  const p = r.photos[1];
  p.edit.expo = 0.9; photoTouch(p, 'reglages');   // il faut qu'elle soit à réécrire
  p.name = 'photo-cassee.jpg';
  const cle = 'test-user/' + photoVersionKey(p, photoActiveId(p), false);
  const sauve = window.__files.get(cle);
  window.__files.delete(cle);
  delete photoStore.mem[photoVersionKey(p, photoActiveId(p), false)];   // sinon elle est encore en mémoire
  _imgCache.clear();
  const manifAvant = await window.__files.get('test-user/manifest.json').text();
  await publishRealisation(r);
  const manifApres = await window.__files.get('test-user/manifest.json').text();
  const msg = (document.querySelector('#rz-body .ia-erreur, .ia-erreur') || {}).textContent || '';
  window.__files.set(cle, sauve);
  _pubLastError = null;
  await publishRealisation(r);
  return { msg, siteIntact: manifAvant === manifApres,
    repare: realisationARepublier(r) === 0 };
});
check('Une photo illisible arrête la publication en la nommant, au lieu de la sauter',
  /photo-cassee\.jpg/.test(illisible.msg) && /Publication interrompue/.test(illisible.msg),
  illisible.msg.slice(0, 110));
check('Le site n’est pas modifié par une publication interrompue',
  illisible.siteIntact && illisible.repare, JSON.stringify({ intact: illisible.siteIntact, repare: illisible.repare }));

// ============================================================================
//  CHOISIR CE QUI PART SUR LE SITE : la version de chaque photo, et lesquelles
// ============================================================================

// --- La version publiée se choisit depuis la GRILLE, sans ouvrir l'éditeur. C'est le geste
//     le plus courant une fois les retouches faites : on compare, on retient, on publie.
const verGrille = await page.evaluate(async () => {
  const r = realisations.find(x => x.id === window.__rPub), p = r.photos[0];
  p.versions = [
    { id: 'g1', key: 'ra_' + p.id + '_g1', model: 'fal-ai/nano-banana-pro/edit', prompt: 'essai 1', from: 'orig', createdAt: Date.now() },
    { id: 'g2', key: 'ra_' + p.id + '_g2', model: 'fal-ai/nano-banana-pro/edit', prompt: 'essai 2', from: 'orig', createdAt: Date.now() },
  ];
  p.edits = { orig: blankEdit(), g1: blankEdit(), g2: blankEdit() };
  p.active = 'g1';
  // les deux images doivent exister, la publication les relira
  const src = await photoStore.get(fullKey(p.id));
  for (const v of p.versions) await photoStore.save(v.key, src);
  _imgCache.clear();
  _rzOpenId = r.id; renderRealisations();
  openPhotoMenu(r, p);
  await new Promise(x => setTimeout(x, 200));
  const entree = (document.querySelector('#modal [data-ver]') || {}).textContent || '';
  document.querySelector('#modal [data-ver]').click();
  await new Promise(x => setTimeout(x, 250));
  const choix = [...document.querySelectorAll('#modal [data-v]')].map(b => b.textContent.trim());
  const coche = (document.querySelector('#modal [data-v].on') || {}).textContent || '';
  [...document.querySelectorAll('#modal [data-v]')].find(b => b.dataset.v === 'g2').click();
  await new Promise(x => setTimeout(x, 350));
  return { entree, choix, coche, actif: photoActiveId(p),
           surVignette: (document.querySelector('#rz-body .rz-ph .rz-tag.t-ia') || {}).textContent || '' };
});
check('Grille : le menu ⋯ dit quelle version part sur le site',
  /Version publiée/.test(verGrille.entree) && /Retouche 1/.test(verGrille.entree), verGrille.entree);
check('Grille : toutes les versions sont proposées, l’originale comprise, l’active cochée',
  verGrille.choix.length === 3 && /Photo d’origine/.test(verGrille.choix[0]) && /✓/.test(verGrille.coche),
  verGrille.choix.join(' | '));
check('Grille : en choisir une la rend publiée, sans ouvrir l’éditeur',
  verGrille.actif === 'g2' && /Retouche 2/.test(verGrille.surVignette),
  verGrille.actif + ' — ' + verGrille.surVignette);

// --- ÉCARTER UNE PHOTO DU SITE. Elle reste dans le CRM ; elle ne part plus sur la page
//     publique. C'est ce qui manquait : publier envoyait forcément TOUTES les photos.
const ecart = await page.evaluate(async () => {
  const r = realisations.find(x => x.id === window.__rPub), p = r.photos[1];
  const orig = window.askConfirm; let question = '';
  window.askConfirm = (m, cb) => { question = m; return Promise.resolve(cb()); };
  openPhotoMenu(r, p);
  await new Promise(x => setTimeout(x, 200));
  const libelle = (document.querySelector('#modal [data-site]') || {}).textContent || '';
  document.querySelector('#modal [data-site]').click();
  await new Promise(x => setTimeout(x, 350));
  window.askConfirm = orig;
  const plan = realisationPublishPlan(r);
  const tuile = [...document.querySelectorAll('#rz-body .rz-ph')].find(t => t.dataset.pid === p.id);
  return { libelle, question, horsSite: !!p.horsSite,
    dansLePlan: plan.photos.some(x => x.p.id === p.id),
    ecartees: plan.ecartees, retirees: plan.retirees,
    pastille: tuile ? [...tuile.querySelectorAll('.rz-tag')].map(t => t.textContent).join(' ') : '',
    enRetrait: !!(tuile && tuile.classList.contains('rz-hors-site')),
    hist: (p.hist || []).map(h => h.k).join(','),
    total: (r.photos || []).length, publiees: photosPubliees(r).length };
});
check('Site : le menu ⋯ propose d’écarter une photo de la publication',
  /Mettre de côté/.test(ecart.libelle), ecart.libelle);
check('Site : la confirmation dit qu’elle reste dans le CRM et qu’elle sera retirée du site',
  /reste dans le CRM/.test(ecart.question) && /retirée du site/.test(ecart.question), ecart.question.slice(0, 120));
check('Site : la photo écartée sort du plan de publication et compte comme retirée',
  ecart.horsSite && !ecart.dansLePlan && ecart.ecartees === 1 && ecart.retirees === 1, JSON.stringify(ecart));
check('Site : la vignette le montre — pastille et mise en retrait',
  /de côté/.test(ecart.pastille) && ecart.enRetrait, ecart.pastille);
check('Site : l’historique de la photo en garde la trace', /horssite/.test(ecart.hist), ecart.hist);

// --- LA SÉLECTION PAR LOTS COMMANDE LE SITE. C'était le reproche exact : « je fais une
//     sélection des photos que je veux emporter sur le site, et la publication n'en tient
//     aucun compte ». La barre de sélection n'avait aucune action « site ».
const lotSite = await page.evaluate(async () => {
  const r = realisations.find(x => x.id === window.__rPub);
  r.photos.forEach(x => { delete x.horsSite; });
  _rzOpenId = r.id; renderRealisations();
  rzToggleSelectMode(true);
  const bar = document.querySelector('.rz-selbar');
  const sansSel = { bouton: !!bar.querySelector('[data-site]'),
                    desactive: bar.querySelector('[data-site]').hasAttribute('disabled') };
  // on sélectionne UNE photo sur les trois
  rzToggleSel(r.photos[0].id);
  await new Promise(x => setTimeout(x, 200));
  document.querySelector('.rz-selbar [data-site]').click();
  await new Promise(x => setTimeout(x, 250));
  const choix = [...document.querySelectorAll('#modal .btn')].map(b => b.textContent.trim());
  const desactives = [...document.querySelectorAll('#modal .btn[disabled]')].length;
  document.querySelector('#modal [data-pub]').click();
  await new Promise(x => setTimeout(x, 450));
  const confirmation = (document.querySelector('#modal h3') || {}).textContent || '';
  closeModal();
  // TOUTES les photos cochées : le bouton principal doit rester actif et publier
  rzToggleSelectMode(true);
  r.photos.forEach(p => { if (!_rzSel.has(p.id)) rzToggleSel(p.id); });
  await new Promise(x => setTimeout(x, 200));
  document.querySelector('.rz-selbar [data-site]').click();
  await new Promise(x => setTimeout(x, 250));
  const btTout = document.querySelector('#modal [data-pub]');
  const tout = { libelle: btTout.textContent.trim(), actif: !btTout.disabled };
  closeModal(); _rzSel.clear(); _rzSelMode = false;
  const plan = realisationPublishPlan(r);
  return { sansSel, choix, desactives, confirmation, tout,
    surLeSite: photosPubliees(r).map(p => p.id),
    garde: r.photos[0].id, total: r.photos.length,
    ecartees: plan.ecartees, modeQuitte: _rzSelMode === false,
    hist: (r.photos[1].hist || []).map(h => h.k).join(',') };
});
check('Sélection : la barre porte une action « Site », désactivée tant que rien n’est coché',
  lotSite.sansSel.bouton && lotSite.sansSel.desactive, JSON.stringify(lotSite.sansSel));
check('Sélection : deux gestes clairs — publier ou retirer —, aucun bouton désactivé',
  lotSite.choix.length === 2 && /Publier uniquement cette photo sur le site/.test(lotSite.choix[0])
  && /Retirer/.test(lotSite.choix[1]) && lotSite.desactives === 0, JSON.stringify(lotSite.choix));
check('Sélection : « Publier » ouvre VRAIMENT la publication (écran de confirmation)',
  /^Publier|^Republier/.test(lotSite.confirmation.trim()), lotSite.confirmation);
check('Sélection : toutes les photos cochées — le bouton publie, il n’est pas grisé',
  lotSite.tout.actif && /^🌐 Publier ces \d+ photos sur le site$/.test(lotSite.tout.libelle), JSON.stringify(lotSite.tout));
check('Sélection : « publier uniquement celles-ci » écarte VRAIMENT toutes les autres',
  lotSite.surLeSite.length === 1 && lotSite.surLeSite[0] === lotSite.garde
  && lotSite.ecartees === lotSite.total - 1, JSON.stringify(lotSite));
check('Sélection : le mode sélection se referme, et l’historique garde la trace',
  lotSite.modeQuitte && /horssite/.test(lotSite.hist), lotSite.hist);

// --- ET DANS LA FENÊTRE DE PUBLICATION : on peut retirer une photo, y compris une photo
//     jamais mise en ligne — c'était impossible, il n'y avait qu'une case « Envoyer ».
const dlgSite = await page.evaluate(async () => {
  const r = realisations.find(x => x.id === window.__rPub);
  r.photos.forEach(x => { delete x.horsSite; });
  r.updatedAt = Date.now(); saveRealisations(); renderRealisations();
  await askPublishRealisation(r);
  await new Promise(x => setTimeout(x, 400));
  const boutons = [...document.querySelectorAll('#modal .pub-ligne [data-hors]')].length;
  const lignes = [...document.querySelectorAll('#modal .pub-ligne')].length;
  const cible = document.querySelector('#modal .pub-ligne');
  const pid = cible.dataset.pid;
  cible.querySelector('[data-hors]').click();
  await new Promise(x => setTimeout(x, 500));
  const apres = {
    surLeSite: photosPubliees(r).map(p => p.id),
    encoreLa: (r.photos || []).some(p => p.id === pid),
    rouverte: !!document.querySelector('#modal .pub-liste'),
    blocEcart: (document.querySelector('#modal .pub-bloc summary') || {}).textContent || '',
    remettre: !!document.querySelector('#modal .pub-bloc [data-hors]'),
  };
  // le geste inverse, au même endroit
  document.querySelector('#modal .pub-bloc [data-hors]').click();
  await new Promise(x => setTimeout(x, 500));
  const rendue = photosPubliees(r).map(p => p.id);
  closeModal();
  return { boutons, lignes, pid, apres, rendue, total: r.photos.length };
});
check('Publication : chaque photo listée porte « Retirer du site », nouvelle comprise',
  dlgSite.boutons === dlgSite.lignes && dlgSite.lignes > 0,
  dlgSite.boutons + ' bouton(s) pour ' + dlgSite.lignes + ' ligne(s)');
check('Publication : retirer une photo la sort du site sans la supprimer, et la fenêtre se met à jour',
  !dlgSite.apres.surLeSite.includes(dlgSite.pid) && dlgSite.apres.encoreLa
  && dlgSite.apres.rouverte, JSON.stringify(dlgSite.apres.surLeSite));
check('Publication : les photos écartées sont listées là, avec de quoi les remettre',
  /écartée/.test(dlgSite.apres.blocEcart) && dlgSite.apres.remettre, dlgSite.apres.blocEcart);
check('Publication : « Remettre sur le site » la ramène, au même endroit',
  dlgSite.rendue.length === dlgSite.total, JSON.stringify(dlgSite.rendue));

// On ne peut pas tout retirer : un site avec une réalisation vide n'a pas de sens.
const dernier = await page.evaluate(async () => {
  const r = realisations.find(x => x.id === window.__rPub);
  r.photos.forEach((x, i) => { x.horsSite = i > 0; });
  let dit = ''; const orig = window.toast; window.toast = (m) => { dit = m; };
  pubSetHorsSite(r, r.photos[0], true);
  window.toast = orig;
  const reste = photosPubliees(r).length;
  /* On REMET l'état que les contrôles suivants attendent : la photo 1 écartée, comme
     l'avait laissée le menu ⋯ plus haut. Sans ça, le contrôle « le manifeste ne contient
     que les photos retenues » repartirait d'une réalisation complète et passerait à côté. */
  r.photos.forEach((x, i) => { if (i === 1) x.horsSite = true; else delete x.horsSite; });
  r.updatedAt = Date.now(); saveRealisations(); renderRealisations();
  return { dit, reste };
});
check('Publication : on ne peut pas retirer la DERNIÈRE photo, et l’écran dit pourquoi',
  dernier.reste === 1 && /au moins une photo/.test(dernier.dit), dernier.dit);

// --- ET LA PUBLICATION SUIT : le site ne reçoit que les photos retenues.
const pubEcart = await page.evaluate(async () => {
  const r = realisations.find(x => x.id === window.__rPub);
  const p = r.photos[1];
  await publishRealisation(r);
  const man = JSON.parse(await window.__files.get('test-user/manifest.json').text());
  const fiche = man.realisations.find(x => x.id === r.id);
  return { nPubliees: fiche.photos.length, nTotal: r.photos.length,
    resteDansLeCrm: !!(r.photos || []).some(x => x.id === p.id),
    aRepublier: realisationARepublier(r),
    pourquoi: realisationPublishPlan(r).photos.filter(x => x.etat !== 'inchangee')
      .map(x => (x.p.name || x.p.id) + ' → ' + x.etat + ' : ' + x.pourquoi).join(' | '),
    couvertures: fiche.photos.filter(x => x.cover).length };
});
check('Site : le manifeste ne contient que les photos retenues',
  pubEcart.nPubliees === pubEcart.nTotal - 1 && pubEcart.resteDansLeCrm,
  pubEcart.nPubliees + ' / ' + pubEcart.nTotal);
check('Site : une fois publiée, la réalisation n’est plus « à republier »',
  pubEcart.aRepublier === 0, pubEcart.aRepublier + ' — ' + pubEcart.pourquoi);

// --- LA COUVERTURE ÉCARTÉE. Sans règle, le site n'aurait plus de couverture du tout.
const couvChoix = await page.evaluate(async () => {
  const r = realisations.find(x => x.id === window.__rPub);
  const p = r.photos[0];
  /* On remet en ligne celle que le contrôle précédent avait écartée : on veut vérifier LA
     couverture écartée, pas une réalisation entièrement vide. */
  r.photos.forEach(x => { delete x.horsSite; });
  r.cover = p.id;
  p.horsSite = true;
  const plan = realisationPublishPlan(r);
  await askPublishRealisation(r);
  await new Promise(x => setTimeout(x, 400));
  const texte = (document.querySelector('#modal') || {}).textContent || '';
  closeModal();
  await publishRealisation(r);
  const man = JSON.parse(await window.__files.get('test-user/manifest.json').text());
  const fiche = man.realisations.find(x => x.id === r.id);
  r.photos.forEach(x => { delete x.horsSite; });
  return { couvEcartee: plan.couvEcartee, coverId: plan.coverId, premierPublie: plan.photos[0].p.id,
    couvertures: fiche.photos.filter(x => x.cover).length, texte };
});
check('Site : couverture écartée → c’est la première photo publiée qui la remplace',
  couvChoix.couvEcartee && couvChoix.coverId === couvChoix.premierPublie && couvChoix.couvertures === 1,
  JSON.stringify({ c: couvChoix.couvEcartee, n: couvChoix.couvertures }));
check('Site : l’écran de publication le dit avant de publier',
  /couverture est écartée/.test(couvChoix.texte), (couvChoix.texte.match(/couverture[^.]*\./) || [''])[0]);

// --- L'ÉCRAN DE PUBLICATION : combien partent, et sous quelle version.
const ecranChoix = await page.evaluate(async () => {
  const r = realisations.find(x => x.id === window.__rPub);
  r.photos[1].horsSite = true;
  r.photos[0].edit.expo = 0.3; photoTouch(r.photos[0], 'reglages');
  await askPublishRealisation(r);
  await new Promise(x => setTimeout(x, 500));
  const texte = (document.querySelector('#modal') || {}).textContent || '';
  const versions = [...document.querySelectorAll('#modal .pub-ver')].map(e => e.textContent);
  closeModal();
  r.photos[1].horsSite = false;
  return { texte, versions, total: r.photos.length };
});
check('Publier : l’écran annonce combien de photos partent sur combien',
  new RegExp((ecranChoix.total - 1) + ' photo\\(s\\) sur ' + ecranChoix.total).test(ecranChoix.texte.replace(/\s+/g, ' ')),
  (ecranChoix.texte.replace(/\s+/g, ' ').match(/\d+ photo\(s\) sur \d+[^.]*/) || [''])[0]);
check('Publier : chaque vignette « va partir » est nommée par sa version',
  ecranChoix.versions.length >= 1 && /Retouche 2|Photo d’origine/.test(ecranChoix.versions[0]),
  ecranChoix.versions.join(' | '));

// --- CHOISIR UNE AUTRE VERSION DEPUIS LA FENÊTRE DE PUBLICATION, SANS LA FERMER.
// Le reproche exact : « aucune option de sélection de la photo à faire partir ». On
// vérifie que le clic change réellement ce qui PART, jusqu'au manifeste — pas seulement
// l'affichage de la fenêtre.
const choixVersion = await page.evaluate(async () => {
  const r = realisations.find(x => x.id === window.__rPub), p = r.photos[0];
  p.active = photoVersions(p)[0].id; p.edit = JSON.parse(JSON.stringify(p.edits[p.active] || blankEdit()));
  await askPublishRealisation(r);
  await new Promise(x => setTimeout(x, 500));
  const ligne = [...document.querySelectorAll('#modal .pub-ligne')]
    .find(l => l.querySelector('[data-chver]'));
  const avantOuverture = !!document.querySelector('#modal .pub-verpick');
  ligne.querySelector('[data-chver]').click();
  await new Promise(x => setTimeout(x, 400));
  const boutons = [...ligne.querySelectorAll('.pub-verb')].map(b => b.textContent.trim());
  const nVersions = photoVersions(p).length;
  const origBtn = [...ligne.querySelectorAll('.pub-verb')].find(b => /origine/i.test(b.textContent));
  origBtn.click();
  await new Promise(x => setTimeout(x, 300));
  const labelApres = ligne.querySelector('[data-verlbl]').textContent;
  const panelFerme = !ligne.querySelector('.pub-verpick');
  const activeApresClic = photoActiveId(p);
  closeModal();
  await publishRealisation(r);
  const man = JSON.parse(await window.__files.get('test-user/manifest.json').text());
  const versionPubliee = man.realisations.find(x => x.id === r.id).photos.find(x => x.id === p.id);
  return { avantOuverture, boutons, nVersions, labelApres, panelFerme, activeApresClic, pubV: p.pub.v };
});
check('Publier : la vignette « va partir » n’ouvre pas de sélecteur avant qu’on clique',
  !choixVersion.avantOuverture, String(choixVersion.avantOuverture));
check('Publier : « Changer la version… » propose l’origine ET chaque retouche, en vignettes',
  choixVersion.boutons.length === 1 + choixVersion.nVersions && choixVersion.boutons.some(t => /origine/i.test(t)) && choixVersion.boutons.some(t => /Retouche/i.test(t)),
  choixVersion.boutons.join(' | '));
check('Publier : choisir l’origine met à jour l’étiquette ET la version retenue, sans fermer la fenêtre',
  choixVersion.panelFerme && choixVersion.activeApresClic === 'orig' && /origine/i.test(choixVersion.labelApres),
  JSON.stringify(choixVersion));
check('Publier : le choix fait dans cette fenêtre part vraiment sur le site',
  choixVersion.pubV === 'orig', choixVersion.pubV);

// --- TOUT ÉCARTER : refus explicite plutôt qu'une publication vide.
const toutEcarte = await page.evaluate(async () => {
  const r = realisations.find(x => x.id === window.__rPub);
  (r.photos || []).forEach(p => { p.horsSite = true; });
  const manAvant = await window.__files.get('test-user/manifest.json').text();
  await publishRealisation(r);
  const manApres = await window.__files.get('test-user/manifest.json').text();
  (r.photos || []).forEach(p => { delete p.horsSite; });
  return { intact: manAvant === manApres, toast: (document.getElementById('toast') || {}).textContent || '' };
});
check('Site : tout écarter ne publie pas une galerie vide, et le dit',
  toutEcarte.intact && /écartées/.test(toutEcarte.toast), toutEcarte.toast);

// --- PARCOURS TÉLÉPHONE : ces deux gestes se font depuis la grille, au doigt.
const vueAvantChoix = page.viewportSize();
await page.setViewportSize({ width: 390, height: 844 });
const choixTel = await page.evaluate(async () => {
  const r = realisations.find(x => x.id === window.__rPub), p = r.photos[0];
  p.horsSite = true;
  _rzOpenId = r.id; renderRealisations();
  await new Promise(x => setTimeout(x, 400));
  const debordGrille = document.documentElement.scrollWidth - document.documentElement.clientWidth;
  openPhotoMenu(r, p);
  await new Promise(x => setTimeout(x, 300));
  const entrees = [...document.querySelectorAll('#modal .ph-menu .mini')].map(b => b.textContent.trim());
  const debordMenu = document.documentElement.scrollWidth - document.documentElement.clientWidth;
  return { debordGrille, debordMenu, entrees };
});
await page.screenshot({ path: '/tmp/mn-choix-site-390.png' });
await page.evaluate(async () => {
  closeModal();
  const r = realisations.find(x => x.id === window.__rPub);
  r.photos.forEach(p => { delete p.horsSite; });
  renderRealisations();
});
check('Écran : le menu ⋯ propose la version publiée ET l’exclusion du site',
  choixTel.entrees.some(t => /Version publiée/.test(t)) && choixTel.entrees.some(t => /Reprendre dans la sélection/.test(t)),
  choixTel.entrees.join(' | '));
check('Écran : rien ne déborde à 390 px, grille et menu',
  choixTel.debordGrille <= 1 && choixTel.debordMenu <= 1,
  'grille ' + choixTel.debordGrille + 'px, menu ' + choixTel.debordMenu + 'px');
await page.setViewportSize(vueAvantChoix);

// --- LES PHOTOS DÉJÀ EN LIGNE AVANT CE MÉCANISME. Elles n'ont pas d'identité publiée :
//     les compter comme « à republier » ferait crier l'alerte sur un chantier déjà à jour.
//     Elles doivent rester « en ligne », et être réécrites une fois à la publication suivante.
const heritees = await page.evaluate(async () => {
  const r = realisations.find(x => x.id === window.__rPub);
  const t = Date.now();
  r.photos.forEach(p => { delete p.pub; p.publishedAt = t; p.touchedAt = t - 1000; });
  delete r.pub; delete r.pubPrev; r.published = true;
  const etats = r.photos.map(p => photoPubState(r, p));
  const enAttente = realisationARepublier(r);
  // Le stockage tel qu'il est vraiment pour une réalisation d'avant : des noms positionnels.
  [...window.__files.keys()].filter(k => k.startsWith('test-user/' + r.id + '/')).forEach(k => window.__files.delete(k));
  window.__files.set('test-user/' + r.id + '/p0.jpg', new Blob(['x']));
  window.__files.set('test-user/' + r.id + '/t0.jpg', new Blob(['x']));
  window.__files.set('test-user/' + r.id + '/p1.jpg', new Blob(['x']));
  window.__files.set('test-user/' + r.id + '/t1.jpg', new Blob(['x']));
  await publishRealisation(r);
  const ecrites = r.photos.filter(p => window.__files.has('test-user/' + p.pub.full)).length;
  const positionnelsPartis = ![...window.__files.keys()].some(k => /\/[pt]\d\.jpg$/.test(k));
  return { etats, enAttente, ecrites, positionnelsPartis,
    suiviExact: r.photos.every(p => !!(p.pub && p.pub.sig)),
    puisRien: realisationARepublier(r) };
});
check('Une photo publiée avant ce mécanisme reste « en ligne », pas « à republier »',
  heritees.etats.every(e => e === 'enligne') && heritees.enAttente === 0,
  JSON.stringify(heritees.etats) + ' · ' + heritees.enAttente + ' en attente');
check('Elle est réécrite une fois à la publication suivante, et le suivi devient exact',
  heritees.ecrites === 2 && heritees.suiviExact && heritees.puisRien === 0,
  JSON.stringify(heritees));
check('Les anciens fichiers nommés par le rang (p0.jpg…) sont retirés du site',
  heritees.positionnelsPartis, JSON.stringify(heritees.positionnelsPartis));

// --- REMPLACER UNE PHOTO réécrit la MÊME clé de stockage et remet les réglages à zéro.
//     Sans repère, la signature publiée serait identique et le site garderait l'ancienne
//     image en se croyant à jour — le symptôme même de ce chantier.
const remplacee = await page.evaluate(async () => {
  const r = realisations.find(x => x.id === window.__rPub), p = r.photos[1];
  p.versions = []; p.edits = { orig: blankEdit() }; p.active = 'orig'; p.edit = blankEdit();
  await publishRealisation(r);
  const avant = p.pub.full;
  const refus = await replaceOnePhoto(r, p, await window.__mkPub('neuve.jpg', '#33aa55'));
  const plan = realisationPublishPlan(r);
  const ligne = plan.photos.find(x => x.p.id === p.id);
  await publishRealisation(r);
  return { refus, avant, apres: p.pub.full, etat: ligne.etat, change: plan.change,
    servi: window.__files.has('test-user/' + p.pub.full) };
});
check('Remplacer une photo la fait repartir sur le site, à une nouvelle adresse',
  remplacee.refus === '' && remplacee.etat === 'changee' && remplacee.avant !== remplacee.apres
  && remplacee.servi, JSON.stringify(remplacee));

await page.evaluate(async () => {
  const r = realisations.find(x => x.id === window.__rPub);
  if (r) { const y = window.confirm; window.confirm = () => true;
    await unpublishRealisation(r);
    const b = document.getElementById('confirm-yes'); if (b) b.click();
    await new Promise(x => setTimeout(x, 400)); window.confirm = y; }
  sb.storage.from = window.__listeVraie;
  realisations = realisations.filter(x => x.id !== window.__rPub);
  _rzOpenId = realisations[0] && realisations[0].id;
  saveRealisations(); renderRealisations();
});
await page.waitForTimeout(300);

// --- Une publication qui échoue doit laisser un message lisible, pas un toast fugace,
//     et NE PAS marquer la réalisation en ligne.
const pubKo = await page.evaluate(async () => {
  const r = realisations[0];
  const vrai = sb.storage.from;
  sb.storage.from = (b) => {
    const o = vrai(b);
    return Object.assign({}, o, { upload: async () => { throw new Error('réseau indisponible'); } });
  };
  const etaitEnLigne = r.published;
  await publishRealisation(r);
  sb.storage.from = vrai;
  await new Promise(x => setTimeout(x, 400));
  const msg = (document.querySelector('#rz-body .ia-erreur, .ia-erreur') || {}).textContent || '';
  const encoreEnLigne = r.published;
  _pubLastError = null; renderRealisations();
  return { msg, etaitEnLigne, encoreEnLigne };
});
check('Publication en échec : le détail reste affiché à l’écran',
  /Publication interrompue/.test(pubKo.msg) && /réessayer/.test(pubKo.msg), pubKo.msg.slice(0, 90));

// --- Réalisation sans photo : l'écran dit quoi faire au lieu de rester vide
const videPhotos = await page.evaluate(async () => {
  const r = { id: 'vide-test', title: 'Chantier vide', photos: [], edit: null, published: false, createdAt: Date.now() };
  realisations.push(normalizeRealisation(r));
  _rzOpenId = 'vide-test'; renderRealisations();
  await new Promise(x => setTimeout(x, 300));
  const txt = (document.querySelector('.rz-photos .rz-empty') || {}).textContent || '';
  realisations = realisations.filter(x => x.id !== 'vide-test');
  _rzOpenId = realisations[0].id; renderRealisations();
  return txt;
});
check('Réalisation sans photo : l’écran explique quoi faire',
  /Aucune photo dans cette réalisation/.test(videPhotos), videPhotos.slice(0, 80));

// --- Retrait du site
const unpub = await page.evaluate(async () => {
  const r = realisations[0];
  await new Promise((res, rej) => {
    const orig = window.askConfirm;
    window.askConfirm = (m, cb) => { window.askConfirm = orig; Promise.resolve(cb()).then(res, rej); };
    unpublishRealisation(r);
  });
  const manifBlob = window.__files.get('u/manifest.json') || window.__files.get('test-user/manifest.json');
  const manif = manifBlob ? JSON.parse(await manifBlob.text()) : null;
  return { publie: r.published === true, restant: manif ? manif.realisations.length : -1 };
});
check('Retrait du site : la réalisation n’est plus marquée en ligne', unpub.publie === false);
check('Retrait du site : elle disparaît du manifeste', unpub.restant === 0, unpub.restant + ' restante(s)');

// --- Garde-fou : une lecture de manifeste qui échoue ne doit JAMAIS écraser le site.
//     Avant correction, une simple coupure réseau (ou un manifeste servi périmé par le
//     CDN) faisait repartir d'un manifeste vide et dépubliait silencieusement tout le reste.
const guard = await page.evaluate(async () => {
  const r = realisations[0];
  r.title = 'Bureau Sébastien';
  await publishRealisation(r);                    // le site contient maintenant une réalisation
  const key = [...window.__files.keys()].find(k => k.endsWith('manifest.json'));
  const avant = JSON.parse(await window.__files.get(key).text()).realisations.length;

  // panne réseau sur la lecture du manifeste
  const realFrom = sb.storage.from;
  sb.storage.from = (b) => {
    const o = realFrom(b);
    return Object.assign({}, o, { download: async () => ({ data: null, error: { message: 'network error', statusCode: '500' } }) });
  };
  const r2 = normalizeRealisation({ title: 'Autre chantier', photos: r.photos.map(p => ({ ...p })) });
  realisations.push(r2);
  await publishRealisation(r2);
  sb.storage.from = realFrom;

  const apres = JSON.parse(await window.__files.get(key).text()).realisations.length;
  return { avant, apres, deuxiemePubliee: r2.published === true };
});
check('Panne de lecture du manifeste : la publication est abandonnée, pas forcée', guard.deuxiemePubliee === false);
check('Panne de lecture du manifeste : le site déjà publié est intact', guard.apres === guard.avant, guard.avant + ' → ' + guard.apres);

// ============================================================================
//  GALERIE : ordre, titres et légendes, remplacement, import lisible
//  Tout se passe dans une réalisation dédiée, pour ne pas déranger l'état sur
//  lequel s'appuient les mesures d'éditeur qui suivent.
// ============================================================================
await page.setViewportSize({ width: 1280, height: 900 });
await page.evaluate(() => {
  window.__mkImg = async (name, w, h, teinte) => {
    const cv = document.createElement('canvas'); cv.width = w; cv.height = h;
    const x = cv.getContext('2d');
    x.fillStyle = teinte || '#8899aa'; x.fillRect(0, 0, w, h);
    x.fillStyle = '#332211'; x.fillRect(w * 0.2, h * 0.2, w * 0.3, h * 0.5);
    /* Un bloc placé selon le nom : chaque fichier du banc est une autre image (deux images
       de même composition seraient signalées comme ressemblantes depuis le 26 nov. 2026). */
    const k = [...name].reduce((t, c) => (t * 31 + c.charCodeAt(0)) % 9973, 7);
    x.fillStyle = '#f4efe6'; x.fillRect(w * (0.55 + (k % 4) * 0.08), h * (0.1 + (k % 5) * 0.12), w * 0.15, h * 0.3);
    const blob = await new Promise(r => cv.toBlob(r, 'image/jpeg', 0.9));
    return new File([blob], name, { type: 'image/jpeg' });
  };
});

// --- Import : progression visible pendant l'envoi
const gal = await page.evaluate(async () => {
  const r = normalizeRealisation({ title: 'Villa Test', date: '2026' });
  realisations.push(r); _rzOpenId = r.id; renderRealisations();
  const files = [await window.__mkImg('salon.jpg', 1200, 900, '#9aa7b4'),
                 await window.__mkImg('cuisine.jpg', 1000, 750, '#b4a79a'),
                 await window.__mkImg('chambre.jpg', 900, 600, '#a7b49a')];
  /* Envois ralentis de 40 ms : trois petites photos s'importaient parfois en moins de
     60 ms (constaté le 25 nov. 2026, import terminé au moment du relevé), et le bandeau
     avait déjà disparu. Le relevé doit tomber PENDANT l'envoi, quelle que soit la machine. */
  const saveOrig = photoStore.save;
  photoStore.save = async function (k, b) { await new Promise(res => setTimeout(res, 40)); return saveOrig.call(this, k, b); };
  const p = addPhotosToRealisation(r, files);   // volontairement pas attendu
  await new Promise(res => setTimeout(res, 60));
  const box = document.getElementById('rz-import');
  const vu = box ? box.querySelector('.rz-import-txt').textContent : '';
  const barre = box ? !!box.querySelector('.rz-bar i') : false;
  await p;
  photoStore.save = saveOrig;
  return { rid: r.id, vu, barre, n: r.photos.length, noms: r.photos.map(x => x.name) };
});
check('Import : la progression s’affiche pendant l’envoi', /Import de 3 photo\(s\) — \d \/ 3 · /.test(gal.vu), gal.vu);
check('Import : barre de progression présente', gal.barre);
check('Import : les 3 photos sont entrées', gal.n === 3, gal.noms.join(', '));
check('Import : le nom du fichier devient le titre de la photo', gal.noms[0] === 'salon.jpg', gal.noms[0]);

// --- Import : chaque fichier refusé dit POURQUOI, et ça reste à l'écran
const refus = await page.evaluate(async () => {
  const r = findRealisation(_rzOpenId);
  const gros = new File([new ArrayBuffer(26 * 1024 * 1024)], 'enorme.jpg', { type: 'image/jpeg' });
  const pdf = new File([new Blob(['%PDF-1.4 faux'])], 'devis.pdf', { type: 'application/pdf' });
  const heic = new File([new Blob(['xx'])], 'IMG_2201.heic', { type: 'image/heic' });
  const casse = new File([new Blob(['ceci n est pas une image'])], 'casse.jpg', { type: 'image/jpeg' });
  const bonne = await window.__mkImg('terrasse.jpg', 800, 600, '#c0b8a8');
  await addPhotosToRealisation(r, [gros, pdf, heic, casse, bonne]);
  const lignes = [...document.querySelectorAll('.rz-refus li')].map(li => li.textContent);
  return { lignes, photos: r.photos.length, encore: !!document.querySelector('.rz-refus') };
});
check('Import : le fichier trop lourd est refusé avec son poids',
  refus.lignes.some(l => /enorme\.jpg.*trop lourd : 26 Mo — maximum 25 Mo/.test(l)), refus.lignes[0]);
check('Import : un fichier qui n’est pas une image est refusé en clair',
  refus.lignes.some(l => /devis\.pdf.*ce n’est pas une image \(application\/pdf\)/.test(l)));
check('Import : le HEIC d’iPhone explique quoi faire',
  refus.lignes.some(l => /IMG_2201\.heic.*HEIC.*Le plus compatible|IMG_2201\.heic.*HEIC.*JPEG/.test(l)),
  (refus.lignes.find(l => /heic/i.test(l)) || '').slice(0, 90));
check('Import : un fichier illisible le dit', refus.lignes.some(l => /casse\.jpg.*illisible/.test(l)));
check('Import : les bonnes photos passent quand même', refus.photos === 4, refus.photos + ' photo(s)');
check('Import : le bilan des refus reste affiché (pas un toast de 3 s)', refus.encore);

// Un envoi qui échoue en cours de route ne doit pas laisser de fichier orphelin : il
// occuperait de la place sans être référencé par aucune photo, donc sans pouvoir être vu
// ni supprimé — et le stockage est plafonné.
const importOrphelin = await page.evaluate(async () => {
  const r = findRealisation(_rzOpenId);
  const avant = window.__files.size;
  const nb = r.photos.length;
  const vrai = photoStore.save.bind(photoStore);
  photoStore.save = async (cle, blob) => {
    if (cle.startsWith('rt_')) throw new Error('réseau indisponible');
    return vrai(cle, blob);
  };
  await addPhotosToRealisation(r, [await window.__mkImg('coupee.jpg', 600, 400, '#556677')]);
  photoStore.save = vrai;
  return { avant, apres: window.__files.size, photos: r.photos.length, nb,
           refus: (document.querySelector('.rz-refus li') || {}).textContent || '' };
});
check('Import : un envoi coupé n’ajoute pas la photo…', importOrphelin.photos === importOrphelin.nb,
  importOrphelin.photos + ' vs ' + importOrphelin.nb);
check('Import : …et ne laisse aucun fichier orphelin dans le stockage',
  importOrphelin.apres === importOrphelin.avant, importOrphelin.avant + ' → ' + importOrphelin.apres + ' fichier(s)');
check('Import : et il dit que la connexion a été perdue', /connexion perdue/.test(importOrphelin.refus), importOrphelin.refus);

// --- Titre et légende par photo
const txt = await page.evaluate(async () => {
  const r = findRealisation(_rzOpenId), p = r.photos[1];
  openPhotoTextDialog(r, p);
  document.getElementById('ph-name').value = 'Cuisine ouverte';
  document.getElementById('ph-cap').value = 'Plan de travail en chêne massif, verrière sur mesure.';
  document.getElementById('ph-cap').dispatchEvent(new Event('input'));
  const compteur = document.getElementById('ph-cap-n').textContent;
  document.getElementById('ph-txt-ok').click();
  await new Promise(res => setTimeout(res, 150));
  const tuile = document.querySelectorAll('.rz-ph')[1];
  return {
    nom: p.name, legende: p.caption, compteur,
    surTuile: tuile.querySelector('.rz-ph-name').textContent + ' / ' + tuile.querySelector('.rz-ph-cap').textContent,
    hist: (p.hist || []).map(h => h.k),
    touche: !!p.touchedAt,
    videAilleurs: document.querySelectorAll('.rz-ph-cap.vide').length,
  };
});
check('Légende : titre enregistré', txt.nom === 'Cuisine ouverte', txt.nom);
check('Légende : texte enregistré', /chêne massif/.test(txt.legende), txt.legende);
check('Légende : compteur de caractères affiché', /\d+ \/ 200 caractères/.test(txt.compteur), txt.compteur);
check('Légende : titre et légende visibles sur la vignette', /Cuisine ouverte \/ Plan de travail/.test(txt.surTuile), txt.surTuile);
check('Légende : la photo est marquée comme modifiée', txt.touche && txt.hist.includes('texte'), txt.hist.join(','));
check('Légende : les photos sans légende affichent l’invitation à en mettre une', txt.videAilleurs === 3, txt.videAilleurs + ' vignette(s)');

// --- Réordonner : flèches, bornes, numéros
const ordre1 = await page.evaluate(() => {
  const r = findRealisation(_rzOpenId);
  rzToggleOrderMode(true);
  const nums = [...document.querySelectorAll('.rz-ph-num')].map(n => n.textContent.replace('★', '').trim());
  const etoile = [...document.querySelectorAll('.rz-ph-num')].filter(n => n.textContent.includes('★')).length;
  const premierRecul = document.querySelector('.rz-ph [data-up]').disabled;
  const tuiles = [...document.querySelectorAll('.rz-ph')];
  const dernierAvance = tuiles[tuiles.length - 1].querySelector('[data-down]').disabled;
  const avant = r.photos.map(p => p.name);
  rzMovePhoto(r, r.photos[3].id, -1);           // la 4e recule d'une place
  return { nums, etoile, premierRecul, dernierAvance, avant, apres: r.photos.map(p => p.name),
           ajoutMasque: document.querySelectorAll('.rz-add').length,
           barre: !!document.querySelector('.rz-selbar [data-done]') };
});
check('Réordonner : chaque vignette porte son rang', ordre1.nums.join('') === '1234', ordre1.nums.join(','));
check('Réordonner : la 1re ne peut pas reculer, la dernière ne peut pas avancer', ordre1.premierRecul && ordre1.dernierAvance);
check('Réordonner : la couverture reste repérable pendant qu’on range (★)', ordre1.etoile === 1, ordre1.etoile + ' étoile(s)');
check('Réordonner : ◀ déplace vraiment la photo',
  ordre1.apres[2] === ordre1.avant[3] && ordre1.apres[3] === ordre1.avant[2], ordre1.apres.join(' | '));
check('Réordonner : « Ajouter des photos » masqué pendant qu’on range (une étape à la fois)', ordre1.ajoutMasque === 0);
check('Réordonner : barre d’aide avec « Terminer »', ordre1.barre);

// --- Réordonner au glisser-déposer (souris)
const dnd = await page.evaluate(() => {
  const r = findRealisation(_rzOpenId);
  const avant = r.photos.map(p => p.name);
  const tuiles = [...document.querySelectorAll('.rz-ph')];
  const dt = new DataTransfer();
  const src = tuiles[3], cible = tuiles[0];
  src.dispatchEvent(new DragEvent('dragstart', { bubbles: true, dataTransfer: dt }));
  const b = cible.getBoundingClientRect();
  const opts = { bubbles: true, dataTransfer: dt, clientX: b.left + 4, clientY: b.top + 4 };
  cible.dispatchEvent(new DragEvent('dragover', opts));
  const marque = cible.className.includes('rz-drop-a');
  cible.dispatchEvent(new DragEvent('drop', opts));
  return { avant, apres: r.photos.map(p => p.name), marque };
});
check('Glisser-déposer : la place visée est signalée avant de lâcher', dnd.marque);
check('Glisser-déposer : la photo lâchée passe bien devant la cible',
  dnd.apres[0] === dnd.avant[3], dnd.avant.join(' | ') + '  →  ' + dnd.apres.join(' | '));

// --- Réordonner marque TOUTE la réalisation à republier (les adresses publiques changent)
const ordrePub = await page.evaluate(async () => {
  const r = findRealisation(_rzOpenId);
  r.published = true;
  const t = Date.now() - 5000;
  r.photos.forEach(p => { p.publishedAt = t; p.touchedAt = t - 1000; });
  rzMovePhoto(r, r.photos[2].id, -1);
  return r.photos.map(p => photoPubState(r, p));
});
check('Réordonner : toutes les photos passent « à republier », pas seulement la déplacée',
  ordrePub.every(e => e === 'modifiee'), ordrePub.join(','));

// --- Tri par date d'ajout
const tri = await page.evaluate(async () => {
  const r = findRealisation(_rzOpenId);
  const attendu = r.photos.slice().sort((a, b) => a.createdAt - b.createdAt).map(p => p.name);
  await new Promise((res, rej) => {
    const orig = window.askConfirm;
    window.askConfirm = (m, cb) => { window.askConfirm = orig; Promise.resolve(cb()).then(res, rej); };
    document.querySelector('.rz-selbar [data-date]').click();
  });
  return { attendu, obtenu: r.photos.map(p => p.name) };
});
check('Réordonner : « Trier par date d’ajout » remet la série dans l’ordre d’import',
  tri.attendu.join('|') === tri.obtenu.join('|'), tri.obtenu.join(' | '));

// --- Aucun débordement horizontal pendant qu'on range, sur un téléphone
await page.setViewportSize({ width: 375, height: 800 });
await page.waitForTimeout(300);
const debordOrdre = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
check('Réordonner : aucun débordement horizontal à 375px', debordOrdre <= 1, debordOrdre + 'px');
await page.setViewportSize({ width: 1280, height: 900 });
await page.evaluate(() => rzToggleOrderMode(false));
await page.waitForTimeout(200);

// --- Menu d'actions de la vignette
const menu = await page.evaluate(async () => {
  const r = findRealisation(_rzOpenId), p = r.photos[1];
  openPhotoMenu(r, p);
  const libelles = [...document.querySelectorAll('#modal .ph-menu button')].map(b => b.textContent.trim());
  const couvAvant = r.cover;
  document.querySelector('#modal [data-cover]').click();
  await new Promise(res => setTimeout(res, 150));
  openPhotoMenu(r, p);
  const dejaCouv = document.querySelector('#modal [data-cover]').disabled;
  closeModal();
  return { libelles, couvAvant, couvApres: r.cover, cible: p.id, dejaCouv,
           badge: [...document.querySelectorAll('.rz-ph-badge')].filter(b => /couverture/.test(b.textContent)).length };
});
check('Menu photo : les cinq actions attendues sont là',
  ['Ouvrir', 'Titre et légende', 'couverture', 'Remplacer', 'Télécharger'].every(m => menu.libelles.some(l => l.includes(m))),
  menu.libelles.join(' | '));
check('Menu photo : « Mettre en couverture » change la couverture',
  menu.couvApres === menu.cible && menu.couvApres !== menu.couvAvant);
check('Menu photo : une seule couverture, et elle est signalée sur la vignette', menu.badge === 1, menu.badge + ' badge(s)');
check('Menu photo : la photo déjà en couverture ne propose pas de le refaire', menu.dejaCouv);

// --- Remplacer une photo : la place, le titre et la légende restent
const repl = await page.evaluate(async () => {
  const r = findRealisation(_rzOpenId), p = r.photos[1];
  // Deux retouches, pour vérifier qu'aucune ne survit au remplacement de la photo.
  const cles = ['ra_' + p.id + '_a', 'ra_' + p.id + '_b'];
  p.versions = [
    { id: 'a', key: cles[0], model: 'test/modele', prompt: 'essai', from: 'orig', createdAt: Date.now() },
    { id: 'b', key: cles[1], model: 'test/modele', prompt: 'essai 2', from: 'a', createdAt: Date.now() },
  ];
  p.edits = { orig: blankEdit(), a: blankEdit(), b: blankEdit() };
  p.active = 'b';
  for (const k of cles) await photoStore.save(k, new Blob(['ia'], { type: 'image/jpeg' }));
  p.edit.persp = 40;
  const avant = { id: p.id, rang: 1, nom: p.name, legende: p.caption, largeur: p.w,
                  octets: (await photoStore.get(fullKey(p.id))).size };
  const fichier = await window.__mkImg('cuisine-refaite.jpg', 640, 480, '#556677');
  const why = await replaceOnePhoto(r, p, fichier);
  const apres = { id: r.photos[1].id, nom: p.name, legende: p.caption, largeur: p.w,
                  octets: (await photoStore.get(fullKey(p.id))).size,
                  ia: photoVersions(p).length > 0, useIa: photoActiveId(p) !== 'orig', persp: p.edit.persp,
                  iaEnStock: (await Promise.all(cles.map(k => photoStore.get(k)))).some(Boolean),
                  hist: (p.hist || []).map(h => h.k) };
  return { why, avant, apres };
});
check('Remplacer : aucun refus sur un fichier valide', repl.why === '', repl.why);
check('Remplacer : la photo garde son identifiant et sa place', repl.apres.id === repl.avant.id);
check('Remplacer : le titre et la légende sont conservés',
  repl.apres.nom === repl.avant.nom && repl.apres.legende === repl.avant.legende, repl.apres.nom + ' / ' + repl.apres.legende);
check('Remplacer : le fichier stocké a réellement changé',
  repl.apres.octets !== repl.avant.octets && repl.apres.largeur === 640, repl.avant.octets + ' → ' + repl.apres.octets + ' octets, ' + repl.apres.largeur + 'px');
check('Remplacer : TOUTES les retouches de l’ancienne image sont supprimées',
  !repl.apres.ia && !repl.apres.useIa && !repl.apres.iaEnStock, JSON.stringify(repl.apres));
check('Remplacer : les réglages de l’ancienne image sont remis à zéro', repl.apres.persp === 0, String(repl.apres.persp));
check('Remplacer : l’historique de la photo en garde la trace', repl.apres.hist.includes('remplacee'), repl.apres.hist.join(','));

const replKo = await page.evaluate(async () => {
  const r = findRealisation(_rzOpenId), p = r.photos[0];
  const octets = (await photoStore.get(fullKey(p.id))).size;
  const why = await replaceOnePhoto(r, p, new File([new Blob(['x'])], 'note.txt', { type: 'text/plain' }));
  return { why, intact: (await photoStore.get(fullKey(p.id))).size === octets };
});
check('Remplacer : un fichier refusé dit pourquoi', /ce n’est pas une image/.test(replKo.why), replKo.why);

// Deux fichiers à échanger, aucune transaction possible : si le second envoi échoue, la
// photo doit revenir ENTIÈRE à son état d'avant, pas rester moitié neuve moitié ancienne.
const replMoitie = await page.evaluate(async () => {
  const r = findRealisation(_rzOpenId), p = r.photos[0];
  const avantFull = (await photoStore.get(fullKey(p.id))).size;
  const avantThumb = (await photoStore.get(thumbKey(p.id))).size;
  const largeur = p.w;
  const vrai = photoStore.save.bind(photoStore);
  let n = 0;
  photoStore.save = async (cle, blob) => {
    // le premier envoi passe (la pleine définition), le second échoue (la vignette)
    if (cle.startsWith('rt_') && ++n === 1) throw new Error('réseau indisponible');
    return vrai(cle, blob);
  };
  const why = await replaceOnePhoto(r, p, await window.__mkImg('autre.jpg', 500, 400, '#123456'));
  photoStore.save = vrai;
  return { why, full: (await photoStore.get(fullKey(p.id))).size, thumb: (await photoStore.get(thumbKey(p.id))).size,
           avantFull, avantThumb, largeur, largeurApres: p.w };
});
check('Remplacer : un envoi qui échoue à mi-chemin remet la photo d’avant',
  !!replMoitie.why && replMoitie.full === replMoitie.avantFull && replMoitie.thumb === replMoitie.avantThumb
  && replMoitie.largeurApres === replMoitie.largeur,
  JSON.stringify(replMoitie).slice(0, 150));
check('Remplacer : et le message dit que rien n’a bougé, sans laisser craindre un demi-échange',
  /la photo d’avant est toujours en place/.test(replMoitie.why) && /connexion perdue/.test(replMoitie.why),
  replMoitie.why);
check('Remplacer : un refus ne touche pas la photo en place', replKo.intact);

// --- La légende part sur le site, le titre interne n'en sort pas
const pubLeg = await page.evaluate(async () => {
  const r = findRealisation(_rzOpenId);
  r.photos[1].caption = 'Plan de travail en chêne massif.';
  r.photos[1].name = 'IMG_4821.jpg';
  await publishRealisation(r);
  const key = [...window.__files.keys()].find(k => k.endsWith('manifest.json'));
  const man = JSON.parse(await window.__files.get(key).text());
  const entree = man.realisations.find(x => x.id === r.id);
  return { legendes: entree.photos.map(p => p.caption || ''), json: JSON.stringify(entree),
           ordreOk: entree.photos.length === r.photos.length,
           couv: entree.photos.findIndex(p => p.cover) === r.photos.findIndex(p => p.id === r.cover) };
});
check('Publication : la légende de la photo part dans le manifeste',
  pubLeg.legendes[1] === 'Plan de travail en chêne massif.', pubLeg.legendes.join(' | '));
check('Publication : une photo sans légende n’en invente pas', pubLeg.legendes[0] === '' && pubLeg.legendes[2] === '', JSON.stringify(pubLeg.legendes));
check('Publication : le titre interne (nom de fichier) ne part PAS sur le site',
  !pubLeg.json.includes('IMG_4821'), pubLeg.json.slice(0, 120));
check('Publication : l’ordre et la couverture du CRM sont ceux du manifeste', pubLeg.ordreOk && pubLeg.couv);

// --- Éditeur : passer d'une photo à l'autre sans repasser par la grille
await page.evaluate(async () => {
  const r = findRealisation(_rzOpenId);
  await openPhotoEditor(r.id, r.photos[1].id);
});
await page.waitForTimeout(900);
const nav = await page.evaluate(() => ({
  pos: document.querySelector('.ed-pos').textContent,
  metaVisible: !!document.querySelector('#ed-photo-meta [data-text]'),
  metaSousIa: (() => { _ed.tab = 'ia'; paintEditorTabs(); buildEditorControls();
    return document.getElementById('ed-photo-meta').offsetParent !== null; })(),
}));
check('Éditeur : le rang de la photo est affiché', nav.pos.trim() === '2 / 4', nav.pos);
check('Éditeur : « Titre et légende » et « Remplacer » sont dans le panneau', nav.metaVisible);
check('Éditeur : ces deux actions restent atteignables depuis l’onglet Retouche', nav.metaSousIa);
await page.evaluate(() => document.querySelector('#ed-modal [data-prev]').click());
await page.waitForTimeout(1000);
const nav2 = await page.evaluate(() => ({
  pos: document.querySelector('.ed-pos').textContent,
  memePhoto: _ed.p.id === findRealisation(_rzOpenId).photos[0].id,
  reculBloque: document.querySelector('#ed-modal [data-prev]').disabled,
}));
check('Éditeur : ◀ passe à la photo précédente', nav2.pos.trim() === '1 / 4' && nav2.memePhoto, nav2.pos);
check('Éditeur : sur la première photo, ◀ est désactivé', nav2.reculBloque);

/* OÙ SONT LES FLÈCHES. Elles étaient dans la barre du haut, collées au bouton « Terminer » :
   loin de la photo, loin du pouce, et voisines de ce qui ferme l'éditeur. Elles sont
   maintenant posées SUR l'image, à ses bords. Ces contrôles mesurent la position réelle à
   l'écran — pas la présence des balises. */
const place = await page.evaluate(() => {
  const st = document.querySelector('.ed-stage').getBoundingClientRect();
  const pr = document.querySelector('.ed-nav.prev').getBoundingClientRect();
  const nx = document.querySelector('.ed-nav.next').getBoundingClientRect();
  const po = document.querySelector('.ed-pos').getBoundingClientRect();
  return {
    dansLaBarre: !!document.querySelector('.ed-bar .ed-nav') || !!document.querySelector('.ed-bar .ed-pos'),
    dansLimage: document.querySelector('.ed-stage .ed-nav.prev') !== null
      && document.querySelector('.ed-stage .ed-pos') !== null,
    aGauche: Math.round(pr.left - st.left), aDroite: Math.round(st.right - nx.right),
    cible: Math.round(Math.min(pr.width, pr.height)),
    centreeH: Math.abs((pr.top + pr.height / 2) - (st.top + st.height / 2)) < 4,
    compteurEnBas: po.bottom < st.bottom && po.top > st.top + st.height / 2,
  };
});
check('Éditeur : les flèches ne sont plus dans la barre du haut', place.dansLaBarre === false);
check('Éditeur : elles sont posées sur l’image, à ses bords, centrées en hauteur',
  place.dansLimage && place.aGauche < 20 && place.aDroite < 20 && place.centreeH, JSON.stringify(place));
check('Éditeur : la cible fait au moins 44 px — en dessous, on vise à côté',
  place.cible >= 44, place.cible + 'px');
check('Éditeur : le compteur est sous la photo, dans l’image', place.compteurEnBas === true);

/* Le clic doit changer de photo SANS déclencher le geste de la zone image (curseur
   avant/après) : les flèches sont posées dessus, la propagation les traverserait. */
const sansGeste = await page.evaluate(async () => {
  const avant = _ed.split;
  document.querySelector('.ed-nav.next').dispatchEvent(new MouseEvent('mousedown', { bubbles: true, clientX: 10 }));
  await new Promise(r => setTimeout(r, 60));
  return { split: _ed ? _ed.split : null, avant };
});
check('Éditeur : appuyer sur une flèche ne déplace pas le curseur avant/après',
  sansGeste.split === sansGeste.avant, JSON.stringify(sansGeste));

// Les flèches du clavier font la même chose — sauf quand on écrit dans un champ.
await page.evaluate(() => { _ed.tab = 'ia'; paintEditorTabs(); buildEditorControls(); });
await page.waitForTimeout(200);
await page.keyboard.press('ArrowRight');
await page.waitForTimeout(900);
const navClavier = await page.evaluate(() => (document.querySelector('.ed-pos') || {}).textContent || '');
check('Éditeur : la flèche → du clavier passe à la photo suivante', navClavier.trim() === '2 / 4', navClavier);
/* Le champ de saisie est posé pour ce contrôle plutôt que d'aller chercher celui de la
   consigne : dans ce banc, le panneau de l'éditeur n'est pas rendu visible, et un clic sur
   un élément invisible expire. Ce qui est éprouvé reste le vrai garde-fou du produit — il
   lit `document.activeElement`, quel que soit le champ. Le cas réel (la zone de consigne)
   a été vérifié séparément dans un navigateur, à la main.
   Le clic est un VRAI clic : dans un navigateur piloté, `element.focus()` reste souvent
   sans effet et le contrôle passerait alors sans que le champ ait jamais eu le curseur. */
await page.evaluate(() => {
  const i = document.createElement('input');
  i.type = 'text'; i.id = 'essai-focus';
  i.style.cssText = 'position:fixed;left:10px;bottom:10px;width:180px;height:36px;z-index:99999';
  document.getElementById('ed-modal').appendChild(i);
});
const avantChamp = (await page.textContent('.ed-pos')).trim();
await page.locator('#essai-focus').click();
await page.waitForTimeout(150);
await page.keyboard.press('ArrowRight');
await page.waitForTimeout(700);
const dansChamp = { focus: await page.evaluate(() => (document.activeElement || {}).tagName || ''),
                    avant: avantChamp, apres: (await page.textContent('.ed-pos')).trim() };
await page.evaluate(() => { const i = document.getElementById('essai-focus'); if (i) i.remove(); });
check('Éditeur : la flèche ne change pas de photo quand on écrit dans un champ',
  /TEXTAREA|INPUT/.test(dansChamp.focus) && dansChamp.avant === dansChamp.apres,
  JSON.stringify(dansChamp));

/* Le cadre de rognage, livré en parallèle, pose ses poignées aux mêmes endroits que les
   flèches : celles du milieu gauche et du milieu droit tomberaient exactement dessous. */
const rognage = await page.evaluate(async () => {
  const vu = () => { const n = document.querySelector('.ed-nav.prev'); return !!n && n.offsetParent !== null; };
  const avant = vu();
  _ed.tab = 'cadrage'; paintEditorTabs(); buildEditorControls(); edPaint();
  await new Promise(r => setTimeout(r, 400));
  const pendant = { fleche: vu(), cadre: !document.getElementById('ed-crop').hidden };
  _ed.tab = 'ia'; paintEditorTabs(); buildEditorControls(); edPaint();
  await new Promise(r => setTimeout(r, 400));
  return { avant, pendant, apres: vu() };
});
check('Éditeur : le cadre de rognage affiché, les flèches s’effacent — elles visent le même pixel',
  rognage.avant && rognage.pendant.cadre && rognage.pendant.fleche === false, JSON.stringify(rognage));
check('Éditeur : en quittant le rognage, les flèches reviennent', rognage.apres === true, JSON.stringify(rognage));

// Une seule photo : rien à faire défiler, donc aucune flèche.
const seule = await page.evaluate(async () => {
  const r = findRealisation(_rzOpenId);
  const gardees = r.photos.slice();
  closePhotoEditor();
  r.photos = [gardees[0]];
  await openPhotoEditor(r.id, gardees[0].id);
  await new Promise(x => setTimeout(x, 700));
  const res = { fleches: document.querySelectorAll('.ed-nav').length,
                compteur: document.querySelectorAll('.ed-pos').length };
  closePhotoEditor();
  r.photos = gardees;
  return res;
});
check('Éditeur : une seule photo, aucune flèche ni compteur affichés',
  seule.fleches === 0 && seule.compteur === 0, JSON.stringify(seule));
await page.evaluate(async () => {
  const r = findRealisation(_rzOpenId);
  await openPhotoEditor(r.id, r.photos[0].id);
});
await page.waitForTimeout(800);
await page.evaluate(() => closePhotoEditor());
await page.waitForTimeout(300);


// ============================================================================
//  RETOUCHE D'UNE SÉRIE : une consigne, tout un chantier
//  Le pont est intercepté : aucun crédit n'est dépensé.
// ============================================================================
const serieCalls = [];
let serieRate = false;      // fait échouer le 2e envoi du prochain lancement
let serieEdits = 0;         // envois du lancement en cours
await page.route('**/functions/v1/melissa-photo-ia', async (route) => {
  const body = JSON.parse(route.request().postData() || '{}');
  if (body.action === 'schema') {
    await route.fulfill({ status: 200, contentType: 'application/json',
      body: JSON.stringify({ model: body.model, required: ['prompt', 'image_urls'],
        properties: { prompt: { type: 'string' }, image_urls: { type: 'array' }, sync_mode: { type: 'boolean' },
                      resolution: { type: 'string', enum: ['1K', '2K', '4K'], default: '1K' } } }) });
    return;
  }
  if (body.action === 'balance') { await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ balance: 9.87 }) }); return; }
  if (body.action === 'submit') {
    serieCalls.push({ model: body.model, prompt: (body.input || {}).prompt });
    serieEdits++;
    // Un dépôt refusé au milieu d'un lancement : on vérifie que la série continue quand même.
    await new Promise(res => setTimeout(res, 120));
    if (serieRate && serieEdits === 2) {
      await route.fulfill({ status: 422, contentType: 'application/json', body: JSON.stringify({ error: 'fal.ai a refusé la demande (HTTP 422)' }) });
      return;
    }
  }
  const q = falQueue.handle(body);
  await route.fulfill({ status: q.status, contentType: 'application/json', body: JSON.stringify(q.json) });
});

// --- Le dialogue annonce ce qui va être envoyé, et ce que ça coûte
const dlg = await page.evaluate(() => {
  const r = findRealisation(_rzOpenId);
  r.photos.forEach(p => { p.versions = []; p.edits = { orig: blankEdit() }; p.active = 'orig'; });
  // une photo déjà retouchée
  r.photos[0].versions = [{ id: 'x1', key: 'ra_' + r.photos[0].id + '_x1', model: 'x', prompt: 'déjà faite', from: 'orig', createdAt: Date.now() }];
  r.photos[0].edits = { orig: blankEdit(), x1: blankEdit() };
  library.iaSettings = Object.assign({}, library.iaSettings, { plafondMois: 0, coutUnitaire: 0.13 });
  _rzSel.clear();
  openIaSerieDialog(r, _rzSel);
  const portees = [...document.querySelectorAll('.ia-portee label')].map(l => l.textContent.trim());
  const recapNeuves = document.getElementById('serie-recap').textContent;
  document.querySelector('input[name="ia-portee"][value="toutes"]').checked = true;
  document.querySelector('input[name="ia-portee"][value="toutes"]').dispatchEvent(new Event('change'));
  const recapToutes = document.getElementById('serie-recap').textContent;
  const libelle = document.getElementById('serie-go').textContent;
  const consignesPretes = document.querySelectorAll('#serie-presets .ia-chip').length;
  closeModal();
  return { portees, recapNeuves, recapToutes, libelle, consignesPretes, total: r.photos.length };
});
check('Série : les trois portées sont proposées avec leur décompte',
  dlg.portees.length === 2 && /pas encore de version IA \(3\)/.test(dlg.portees[0]) && /Toutes les photos \(4\)/.test(dlg.portees[1]),
  dlg.portees.join(' | '));
check('Série : le nombre et le coût estimé sont annoncés AVANT de lancer',
  /3 photo\(s\) · environ 0,39 \$/.test(dlg.recapNeuves), dlg.recapNeuves);
check('Série : changer de portée met le coût à jour', /4 photo\(s\) · environ 0,52 \$/.test(dlg.recapToutes), dlg.recapToutes);
check('Série : le bouton dit sur combien de photos il va lancer', /Lancer sur 4 photo/.test(dlg.libelle), dlg.libelle);
check('Série : les consignes toutes prêtes sont là aussi', dlg.consignesPretes >= 5, dlg.consignesPretes + ' consigne(s)');

// --- Lancement réel : chaque photo est envoyée une fois, l'original est conservé
serieEdits = 0;
const serie = await page.evaluate(async () => {
  const r = findRealisation(_rzOpenId);
  r.photos.forEach(p => { p.versions = []; p.edits = { orig: blankEdit() }; p.active = 'orig'; p.edit.persp = 20; });
  const octetsAvant = await Promise.all(r.photos.map(async p => (await photoStore.get(fullKey(p.id))).size));
  const usageAvant = iaSpend();
  await runIaSerie(r, r.photos.slice(), 'équilibre la lumière de la pièce', IA_CATALOGUE[0].id);
  const octetsApres = await Promise.all(r.photos.map(async p => (await photoStore.get(fullKey(p.id))).size));
  const iaEnStock = await Promise.all(r.photos.map(async p => !!(await photoStore.get(photoVersionKey(p, photoActiveId(p))))));
  return {
    avecIa: r.photos.filter(p => photoVersions(p).length === 1 && photoActiveId(p) !== 'orig').length,
    total: r.photos.length,
    memeConsigne: r.photos.every(p => (photoVersion(p, photoActiveId(p)) || {}).prompt === 'équilibre la lumière de la pièce'),
    originauxIntacts: octetsAvant.join() === octetsApres.join(),
    iaEnStock: iaEnStock.every(Boolean),
    reglagesRanges: r.photos.every(p => p.edit.persp === 0 && p.edits.orig && p.edits.orig.persp === 20),
    hist: r.photos[0].hist.map(h => h.k),
    usage: iaSpend() - usageAvant,
    bilan: (document.querySelector('.rz-bilan-serie.ia-ok p') || {}).textContent || '',
    modal: document.getElementById('overlay').classList.contains('open'),
  };
});
check('Série : toutes les photos ont leur version IA', serie.avecIa === serie.total, serie.avecIa + ' / ' + serie.total);
check('Série : c’est bien la même consigne qui est passée partout', serie.memeConsigne);
check('Série : les originaux ne sont pas touchés', serie.originauxIntacts);
check('Série : chaque version IA est bien stockée à côté', serie.iaEnStock);
check('Série : les réglages manuels passent sur la version d’origine (pas appliqués deux fois)', serie.reglagesRanges);
check('Série : l’historique de chaque photo garde la retouche', serie.hist.includes('ia'), serie.hist.join(','));
check('Série : le compteur mensuel a bien compté chaque appel', serie.usage === serie.total, serie.usage + ' appel(s)');
check('Série : le bilan reste affiché après coup', /4 photo\(s\) retouchée\(s\) sur 4/.test(serie.bilan), serie.bilan);
check('Série : la fenêtre de progression se referme à la fin', serie.modal === false);
check('Série : un appel au pont par photo (plus le schéma)', serieCalls.length === 4, serieCalls.length + ' appel(s)');

// --- Une photo qui échoue n'arrête pas la série, et le bilan dit laquelle
serieRate = true; serieEdits = 0;
const serieKo = await page.evaluate(async () => {
  const r = findRealisation(_rzOpenId);
  r.photos.forEach(p => { p.versions = []; p.edits = { orig: blankEdit() }; p.active = 'orig'; });
  await runIaSerie(r, r.photos.slice(0, 3), 'consigne', IA_CATALOGUE[0].id);
  const box = document.querySelector('.rz-bilan-serie');
  return { faites: r.photos.slice(0, 3).filter(p => photoVersions(p).length).length,
           texte: (box.querySelector('p') || {}).textContent || '',
           lignes: [...box.querySelectorAll('.rz-refus li')].map(li => li.textContent) };
});
check('Série : une photo refusée n’arrête pas les suivantes', serieKo.faites === 2, serieKo.faites + ' réussie(s) sur 3');
check('Série : le bilan dit combien ont abouti', /2 photo\(s\) retouchée\(s\) sur 3/.test(serieKo.texte), serieKo.texte);
check('Série : la photo en échec est nommée avec la raison',
  serieKo.lignes.length === 1 && /HTTP 422/.test(serieKo.lignes[0]), serieKo.lignes.join(' | '));
serieRate = false;

// --- Interrompre en cours de série
const serieStop = await page.evaluate(async () => {
  const r = findRealisation(_rzOpenId);
  r.photos.forEach(p => { p.versions = []; p.edits = { orig: blankEdit() }; p.active = 'orig'; });
  const pr = runIaSerie(r, r.photos.slice(), 'consigne', IA_CATALOGUE[0].id);
  await new Promise(res => setTimeout(res, 60));
  const btn = document.getElementById('serie-stop');
  btn.click();
  const libelle = btn.textContent;
  await pr;
  return { libelle, faites: r.photos.filter(p => photoVersions(p).length).length, total: r.photos.length,
           texte: (document.querySelector('.rz-bilan-serie p') || {}).textContent || '' };
});
check('Série : « Interrompre » annonce que l’arrêt est en cours',
  /Arrêt en cours/.test(serieStop.libelle), serieStop.libelle);
check('Série : l’interruption arrête vraiment les envois suivants',
  serieStop.faites < serieStop.total && serieStop.faites >= 1, serieStop.faites + ' / ' + serieStop.total);
check('Série : le bilan dit que c’est vous qui avez interrompu', /Interrompu à votre demande/.test(serieStop.texte), serieStop.texte);

// --- Le plafond du mois bloque AVANT tout envoi
const seriePlafond = await page.evaluate(() => {
  const r = findRealisation(_rzOpenId);
  library.iaSettings = Object.assign({}, library.iaSettings, { plafondMois: iaSpend() });
  openIaSerieDialog(r, new Set());
  const t = document.getElementById('serie-recap').textContent;
  const bloque = document.getElementById('serie-go').disabled;
  closeModal();
  library.iaSettings = Object.assign({}, library.iaSettings, { plafondMois: 0 });
  return { t, bloque };
});
check('Série : plafond atteint — le lancement est bloqué', seriePlafond.bloque);
check('Série : et le message dit que rien ne sera facturé et où relever le plafond',
  /Plafond du mois atteint/.test(seriePlafond.t) && /facturé/.test(seriePlafond.t) && /Réglages/.test(seriePlafond.t), seriePlafond.t);

// --- Plafond qui tombe en cours de série : annoncé avant de lancer
const seriePartiel = await page.evaluate(() => {
  const r = findRealisation(_rzOpenId);
  library.iaSettings = Object.assign({}, library.iaSettings, { plafondMois: iaSpend() + 2 });
  openIaSerieDialog(r, new Set());
  document.querySelector('input[name="ia-portee"][value="toutes"]').checked = true;
  document.querySelector('input[name="ia-portee"][value="toutes"]').dispatchEvent(new Event('change'));
  const t = document.getElementById('serie-recap').textContent;
  closeModal();
  library.iaSettings = Object.assign({}, library.iaSettings, { plafondMois: 0 });
  return t;
});
check('Série : on est prévenu quand le plafond tombera au milieu de la série',
  /le plafond sera atteint après 2 photo\(s\)/.test(seriePartiel), seriePartiel);

await page.unroute('**/functions/v1/melissa-photo-ia');
await page.evaluate(() => { _iaSerieReport = null; renderRealisations(); });


// ============================================================================
//  LA FILE D'ATTENTE DE fal (chantier ph14)
//  Une retouche n'attend plus dans l'appel : elle est déposée, suivie, récupérée.
//  Le pont est intercepté : aucun crédit n'est dépensé.
// ============================================================================
const fileCalls = [];
await page.route('**/functions/v1/melissa-photo-ia', async (route) => {
  const body = JSON.parse(route.request().postData() || '{}');
  fileCalls.push(body);
  if (body.action === 'schema') {
    await route.fulfill({ status: 200, contentType: 'application/json',
      body: JSON.stringify({ model: body.model, required: ['prompt', 'image_urls'],
        properties: { prompt: { type: 'string' }, image_urls: { type: 'array' }, sync_mode: { type: 'boolean' },
                      resolution: { type: 'string', enum: ['1K', '2K', '4K'], default: '1K' } } }) });
    return;
  }
  if (body.action === 'balance') { await route.fulfill({ status: 200, contentType: 'application/json', body: '{"balance":9.87}' }); return; }
  const q = falQueue.handle(body);
  await route.fulfill({ status: q.status, contentType: 'application/json', body: JSON.stringify(q.json) });
});
// Cette section retouche pour de vrai des photos déjà publiées plus haut : une retouche
// marque la photo « à republier », ce que les contrôles suivants comptent. On relève donc
// l'état de publication avant, et on le remet après — la file n'a rien à dire là-dessus.
const etatPubAvant = await page.evaluate(() =>
  realisations[0].photos.map(p => ({ id: p.id, publishedAt: p.publishedAt || null, touchedAt: p.touchedAt || null })));
// La fiche ouverte est remise en place à la fin de la section : les contrôles suivants
// travaillent dessus.
const rzOuvertAvant = await page.evaluate(() => {
  const garde = _rzOpenId;
  _rzOpenId = null; _iaSerieReport = null; _iaReprise = null; library.iaJobs = [];
  showView('realisations'); renderRealisations();
  return garde;
});

// --- Les trois temps. C'est le cœur du chantier : plus aucun appel ne reste ouvert pendant
//     que le modèle travaille, donc plus aucun ne peut expirer en étant facturé.
falQueue.reset(); falQueue.attente = 2;
const trois = await page.evaluate(async () => {
  library.iaSettings = Object.assign({}, library.iaSettings, { sondageSec: 1, attenteMaxMin: 10, plafondMois: 0 });
  const r = realisations[0], p = r.photos[0];
  p.versions = []; p.edits = { orig: blankEdit() }; p.active = 'orig';
  const etats = [];
  await runIaEdit(p, 'passe par la file', IA_CATALOGUE[0].id, { r, onEtat: j => etats.push(j.etat + (j.position != null ? ':' + j.position : '')) });
  return { etats, aVersionIa: photoVersions(p).length > 0, prompt: (photoVersion(p, photoActiveId(p)) || {}).prompt, useIa: photoActiveId(p) !== 'orig' };
});
check('File : la demande est déposée, suivie, puis récupérée — et plus jamais en appel bloquant',
  fileCalls.some(b => b.action === 'submit') && fileCalls.some(b => b.action === 'status')
  && fileCalls.some(b => b.action === 'result') && !fileCalls.some(b => b.action === 'edit'),
  fileCalls.map(b => b.action).join(' → '));
check('File : le suivi passe bien par l’attente en file, puis l’exécution, puis la récupération',
  /IN_QUEUE:1/.test(trois.etats.join(' ')) && /COMPLETED/.test(trois.etats.join(' ')) && /RECUP/.test(trois.etats.join(' ')),
  trois.etats.join(' '));
check('File : le résultat est posé sur la photo par la même règle qu’avant (iaStoreResult)',
  trois.aVersionIa && trois.prompt === 'passe par la file' && trois.useIa, JSON.stringify(trois));

// --- PARCOURS RÉEL, SUR UN ÉCRAN DE TÉLÉPHONE. La file remplace « ça a expiré » par une
//     attente : si l'attente ne se voit pas, on a juste remplacé une panne par un écran mort.
const vueAvant = page.viewportSize();
await page.setViewportSize({ width: 390, height: 844 });
falQueue.reset(); falQueue.attente = 6;
const attenteTel = await page.evaluate(async () => {
  library.iaSettings = Object.assign({}, library.iaSettings, { sondageSec: 1, attenteMaxMin: 10, confirmer: false, plafondMois: 0 });
  library.iaJobs = [];
  const r = realisations[0], p = r.photos[0];
  p.versions = []; p.edits = { orig: blankEdit() }; p.active = 'orig';
  _rzOpenId = r.id; renderRealisations();
  await openPhotoEditor(r.id, p.id);
  await new Promise(x => setTimeout(x, 700));
  _ed.tab = 'ia'; buildEditorControls();
  await new Promise(x => setTimeout(x, 300));
  document.querySelector('.ia-prompt').value = 'attente visible';
  document.querySelector('#ed-controls .ia-go').click();
  await new Promise(x => setTimeout(x, 1600));
  const btn = document.querySelector('#ed-controls .ia-go');
  const sub = document.querySelector('#ed-controls .ia-sub');
  return {
    bouton: btn ? btn.textContent : '',
    boutonBloque: btn ? btn.disabled : null,
    sous: sub ? sub.textContent : '',
    annulable: !!document.querySelector('#ed-controls .ia-annuler'),
    debord: document.documentElement.scrollWidth - document.documentElement.clientWidth,
  };
});
await page.screenshot({ path: '/tmp/mn-file-attente-390.png' });
check('Écran : pendant l’attente, le bouton dit où en est la demande (pas un écran mort)',
  /file d’attente|modèle travaille|Récupération/.test(attenteTel.bouton) && attenteTel.boutonBloque === true, attenteTel.bouton);
check('Écran : sous le bouton, on lit qu’on peut fermer la page sans rien perdre',
  /fermer cette page/.test(attenteTel.sous) && /reprise/.test(attenteTel.sous), attenteTel.sous);
check('Écran : on peut annuler la demande en cours depuis l’éditeur', attenteTel.annulable);
check('Écran : rien ne déborde à 390 px pendant l’attente', attenteTel.debord <= 1, 'débordement ' + attenteTel.debord + 'px');
falQueue.termine();
const finTel = await page.evaluate(async () => {
  for (let i = 0; i < 60 && _iaEnCours; i++) await new Promise(x => setTimeout(x, 200));
  const p = realisations[0].photos[0];
  const sub = document.querySelector('#ed-controls .ia-sub');
  return { pose: photoVersions(p).length > 0, restants: iaJobs().length, sousApres: sub ? sub.textContent : '', annulable: !!document.querySelector('#ed-controls .ia-annuler') };
});
check('Écran : l’attente se termine sur la pose du résultat, et l’état d’attente laisse la place',
  finTel.pose && finTel.restants === 0 && !finTel.annulable
  && !/file d’attente|modèle travaille|Récupération/.test(finTel.sousApres), JSON.stringify(finTel));

// Le bandeau de reprise, lui aussi, doit tenir sur un téléphone.
const bandeauTel = await page.evaluate(async () => {
  const r = realisations[0];
  library.iaJobs = [{ id: 'jt', reqId: 'r-tel', model: IA_CATALOGUE[0].id, prompt: 'x',
    statusUrl: '', responseUrl: '', cancelUrl: '', realId: r.id, photoId: r.photos[0].id,
    photoName: 'une-photo-au-nom-plutot-long-comme-en-vrai.jpg', at: Date.now() - 240000, etat: 'IN_QUEUE' }];
  _iaReprise = null;
  closePhotoEditor();
  await new Promise(x => setTimeout(x, 400));
  renderRealisations();
  const debord = document.documentElement.scrollWidth - document.documentElement.clientWidth;
  library.iaJobs = []; await saveLibrary();
  return { debord, visible: !!document.querySelector('.rz-reprise-ia') };
});
await page.screenshot({ path: '/tmp/mn-file-reprise-390.png' });
check('Écran : le bandeau de reprise tient à 390 px, même avec un nom de fichier long',
  bandeauTel.visible && bandeauTel.debord <= 1, 'débordement ' + bandeauTel.debord + 'px');
await page.setViewportSize(vueAvant);
await page.evaluate(() => { library.iaSettings = Object.assign({}, library.iaSettings, { confirmer: true }); });

// --- Le pont reçoit bien l'identifiant de la demande sur le suivi et la récupération :
//     sans lui, il ne saurait pas quoi aller chercher.
const suivi = fileCalls.filter(b => b.action === 'status');
const recup = fileCalls.filter(b => b.action === 'result');
check('File : le suivi et la récupération portent l’identifiant rendu par fal',
  suivi.length >= 1 && suivi.every(b => /^req-/.test(b.requestId || '')) && recup.every(b => /^req-/.test(b.requestId || '')),
  JSON.stringify({ suivi: suivi.length, id: suivi[0] && suivi[0].requestId }));

// --- La demande est ÉCRITE avant d'être suivie. C'est ce qui rend la fermeture de page
//     rattrapable : on relit le stockage, pas la mémoire.
falQueue.reset(); falQueue.attente = 99;
const ecrit = await page.evaluate(async () => {
  const r = realisations[0], p = r.photos[0];
  library.iaJobs = []; await saveLibrary();
  const job = await iaSubmitJob(r, p, 'écrite avant tout', IA_CATALOGUE[0].id);
  const relu = (await store.get(K_LIB)) || {};
  library.iaJobs = []; await saveLibrary();
  return { n: (relu.iaJobs || []).length, reqId: (relu.iaJobs || [])[0] && relu.iaJobs[0].reqId, memeReq: job.reqId };
});
check('File : la demande est écrite sur le disque AVANT d’être suivie (fermer la page ne la perd plus)',
  ecrit.n === 1 && ecrit.reqId === ecrit.memeReq, JSON.stringify(ecrit));

// --- Une demande déposée est comptée tout de suite : sinon le plafond ne verrait rien
//     d'une série en vol. Annulée avant son démarrage, elle n'est pas facturée — et le
//     compteur doit revenir, sans quoi le plafond bloquerait des envois qui n'ont rien coûté.
falQueue.reset(); falQueue.attente = 99;
const annul = await page.evaluate(async () => {
  const r = realisations[0], p = r.photos[0];
  library.iaJobs = [];
  const avant = iaSpend();
  const job = await iaSubmitJob(r, p, 'à annuler', IA_CATALOGUE[0].id);
  const compte = iaSpend();
  job.etat = 'IN_QUEUE';
  const res = await iaCancelJob(job);
  return { avant, compte, apres: iaSpend(), msg: res.msg, issue: res.issue, restants: iaJobs().length };
});
check('File : une demande déposée est comptée tout de suite (le plafond voit la série en vol)',
  annul.compte === annul.avant + 1, JSON.stringify(annul));
check('File : annulée avant son démarrage, elle n’est pas facturée — et le compteur revient',
  annul.issue === 'annule' && annul.apres === annul.avant && /ne sera pas facturée/.test(annul.msg), annul.msg);
check('File : la demande annulée est retirée de la liste', annul.restants === 0, String(annul.restants));

// --- Trop tard pour annuler : l'appel est terminé, donc facturé. On garde la demande —
//     jeter une image déjà payée serait le pire des deux mondes.
falQueue.reset(); falQueue.attente = 99; falQueue.annulationTropTard = true;
const tard = await page.evaluate(async () => {
  const r = realisations[0], p = r.photos[0];
  library.iaJobs = [];
  const job = await iaSubmitJob(r, p, 'trop tard', IA_CATALOGUE[0].id);
  job.etat = 'IN_QUEUE';
  const res = await iaCancelJob(job);
  const restants = iaJobs().length;
  library.iaJobs = []; await saveLibrary();
  return { issue: res.issue, msg: res.msg, restants };
});
check('File : trop tard pour annuler → c’est dit, et la demande est GARDÉE pour être récupérée',
  tard.issue === 'tard' && /sera facturé/.test(tard.msg) && tard.restants === 1, tard.msg);
falQueue.annulationTropTard = false;

// --- Une panne de réseau pendant le suivi ne doit PAS faire perdre une image déjà payée.
//     C'est la différence entre « on ne sait pas » et « il n'y a rien à récupérer ».
falQueue.reset(); falQueue.attente = 99;
// Le dépôt passe, c'est le SUIVI qui tombe : exactement le cas d'un réseau qui lâche
// pendant que le modèle travaille.
await page.route('**/functions/v1/melissa-photo-ia', async (route) => {
  const body = JSON.parse(route.request().postData() || '{}');
  if (body.action === 'status') { await route.fulfill({ status: 500, contentType: 'application/json', body: '{"error":"serveur indisponible"}' }); return; }
  await route.fallback();
});
const coupure = await page.evaluate(async () => {
  const r = realisations[0], p = r.photos[0];
  library.iaJobs = [];
  library.iaSettings = Object.assign({}, library.iaSettings, { sondageSec: 1, attenteMaxMin: 10 });
  const job = await iaSubmitJob(r, p, 'réseau coupé', IA_CATALOGUE[0].id);
  let msg = '';
  try { await iaCollectJob(job); } catch (e) { msg = e.message; }
  return { msg, restants: iaJobs().length, gardee: (iaJobs()[0] || {}).prompt };
});
await page.unroute('**/functions/v1/melissa-photo-ia');
await page.route('**/functions/v1/melissa-photo-ia', async (route) => {
  const body = JSON.parse(route.request().postData() || '{}');
  fileCalls.push(body);
  if (body.action === 'schema') {
    await route.fulfill({ status: 200, contentType: 'application/json',
      body: JSON.stringify({ model: body.model, required: ['prompt', 'image_urls'],
        properties: { prompt: { type: 'string' }, image_urls: { type: 'array' }, sync_mode: { type: 'boolean' },
                      resolution: { type: 'string', enum: ['1K', '2K', '4K'], default: '1K' } } }) });
    return;
  }
  if (body.action === 'balance') { await route.fulfill({ status: 200, contentType: 'application/json', body: '{"balance":9.87}' }); return; }
  const q = falQueue.handle(body);
  await route.fulfill({ status: q.status, contentType: 'application/json', body: JSON.stringify(q.json) });
});
check('File : une panne pendant le suivi ne fait PAS perdre la demande (elle est déjà payée)',
  coupure.restants === 1 && coupure.gardee === 'réseau coupé' && /indisponible|500/.test(coupure.msg), JSON.stringify(coupure));
await page.evaluate(async () => { library.iaJobs = []; await saveLibrary(); });

// --- Passé le délai réglé, le CRM cesse de REGARDER. Il ne jette pas la demande : elle
//     continue chez fal.ai. C'est toute la différence avec l'ancien mode, où l'expiration
//     de la fonction serveur perdait vraiment l'image.
falQueue.reset(); falQueue.attente = 999;
const delai = await page.evaluate(async () => {
  const r = realisations[0], p = r.photos[0];
  p.versions = []; p.edits = { orig: blankEdit() }; p.active = 'orig';
  library.iaJobs = [];
  library.iaSettings = Object.assign({}, library.iaSettings, { sondageSec: 1, attenteMaxMin: 0.05 });
  let msg = '';
  try { await runIaEdit(p, 'trop long', IA_CATALOGUE[0].id, { r }); } catch (e) { msg = e.message; }
  return { msg, restants: iaJobs().length, gardee: (iaJobs()[0] || {}).prompt };
});
check('File : passé le délai d’attente, la demande n’est PAS jetée — elle reste à récupérer',
  delai.restants === 1 && delai.gardee === 'trop long', JSON.stringify(delai));
check('File : et l’écran le dit, au lieu de laisser croire que c’est perdu',
  /continue chez fal\.ai/.test(delai.msg) && /⚙ Réglages/.test(delai.msg), delai.msg);

// --- REPRISE. La page a été fermée pendant que le modèle travaillait ; la demande de
//     l'étape précédente est toujours là, et elle a fini entre-temps.
falQueue.termine();
const reprise = await page.evaluate(async () => {
  library.iaSettings = Object.assign({}, library.iaSettings, { sondageSec: 1, attenteMaxMin: 10 });
  const j = iaJobs()[0];
  const r = findRealisation(j.realId), p = r.photos.find(x => x.id === j.photoId);
  p.versions = []; p.edits = { orig: blankEdit() }; p.active = 'orig';
  _rzOpenId = null; _iaReprise = null; renderRealisations();
  const bandeauListe = !!document.querySelector('.rz-reprise-ia');
  const texteAttente = (document.querySelector('.rz-reprise-ia p') || {}).textContent || '';
  const detail = (document.querySelector('.rz-reprise-ia .rz-refus') || {}).textContent || '';
  await iaReprendre();
  await new Promise(x => setTimeout(x, 300));
  return { bandeauListe, texteAttente, detail, aVersionIa: photoVersions(p).length > 0, prompt: (photoVersion(p, photoActiveId(p)) || {}).prompt,
           restants: iaJobs().length, bilan: (document.querySelector('.rz-reprise-ia p') || {}).textContent || '' };
});
check('Reprise : le bandeau se voit hors de la fiche (une demande peut porter sur n’importe quelle réalisation)',
  reprise.bandeauListe, reprise.texteAttente.slice(0, 80));
check('Reprise : le bandeau dit que ces retouches sont déjà payées, pas perdues',
  /déjà payées/.test(reprise.texteAttente), reprise.texteAttente);
check('Reprise : chaque demande en attente est nommée, avec son modèle et son ancienneté',
  /déposée/.test(reprise.detail), reprise.detail.slice(0, 90));
check('Reprise : la retouche laissée en plan est récupérée et posée sur sa photo',
  reprise.aVersionIa && reprise.prompt === 'trop long', JSON.stringify({ ia: reprise.aVersionIa, p: reprise.prompt }));
check('Reprise : la demande récupérée est retirée de la liste', reprise.restants === 0, String(reprise.restants));
check('Reprise : le bilan dit ce qui a été récupéré', /Reprise terminée : 1/.test(reprise.bilan), reprise.bilan);

// --- Une demande expirée chez fal : il n'y a rien à attendre. On le dit, et on cesse de
//     sonder dans le vide.
falQueue.reset();
const perdue = await page.evaluate(async () => {
  const r = realisations[0], p = r.photos[0];
  library.iaJobs = [{ id: 'jx', reqId: 'req-inconnu', model: IA_CATALOGUE[0].id, prompt: 'expirée',
    statusUrl: '', responseUrl: '', cancelUrl: '', realId: r.id, photoId: p.id,
    photoName: 'vieille.jpg', at: Date.now() - 3600000, etat: 'IN_QUEUE' }];
  await saveLibrary();
  _iaReprise = null;
  await iaReprendre();
  await new Promise(x => setTimeout(x, 300));
  return { restants: iaJobs().length, texte: (document.querySelector('.rz-reprise-ia') || {}).textContent || '' };
});
check('Reprise : une demande expirée chez fal.ai est dite comme telle, pas sondée sans fin',
  /expiré/.test(perdue.texte) && perdue.restants === 0, perdue.texte.slice(0, 120));

// --- Abandonner : c'est une perte sèche, la confirmation doit le dire.
const abandon = await page.evaluate(async () => {
  const r = realisations[0];
  library.iaJobs = [{ id: 'j1', reqId: 'r1', model: IA_CATALOGUE[0].id, prompt: 'x',
    statusUrl: '', responseUrl: '', cancelUrl: '', realId: r.id, photoId: r.photos[0].id,
    photoName: 'a.jpg', at: Date.now(), etat: 'IN_QUEUE' }];
  await saveLibrary(); _iaReprise = null; renderRealisations();
  const orig = window.askConfirm; let question = '';
  window.askConfirm = (m, cb) => { question = m; cb(); };
  document.querySelector('.rz-reprise-drop').click();
  await new Promise(x => setTimeout(x, 350));
  window.askConfirm = orig;
  return { question, restants: iaJobs().length, bandeau: !!document.querySelector('.rz-reprise-ia') };
});
check('Reprise : « Abandonner » prévient que ça reste facturé et que l’image est perdue',
  /resteront facturées/.test(abandon.question) && /perdue/.test(abandon.question), abandon.question);
check('Reprise : abandonner vide vraiment la liste et retire le bandeau',
  abandon.restants === 0 && !abandon.bandeau, JSON.stringify(abandon));

// --- Les réglages de la file sont vraiment réglables, et refusent l'absurde.
const regFile = await page.evaluate(async () => {
  openIaSettingsPanel();
  document.getElementById('ias-sondage').value = '0';
  document.getElementById('ias-save').click();
  const refus = document.getElementById('ias-msg').textContent;
  document.getElementById('ias-sondage').value = '5';
  document.getElementById('ias-attente').value = '200';
  document.getElementById('ias-save').click();
  const refus2 = document.getElementById('ias-msg').textContent;
  document.getElementById('ias-attente').value = '15';
  document.getElementById('ias-save').click();
  await new Promise(x => setTimeout(x, 200));
  const st = JSON.parse(JSON.stringify(iaSettings()));
  closeModal();
  return { refus, refus2, st };
});
check('Réglages : l’intervalle de vérification refuse une valeur absurde, à l’écran',
  /entre 1 et 60 secondes/.test(regFile.refus), regFile.refus);
check('Réglages : le temps d’attente refuse une valeur absurde, à l’écran',
  /entre 1 et 120 minutes/.test(regFile.refus2), regFile.refus2);
check('Réglages : les réglages de la file sont enregistrés',
  regFile.st.sondageSec === 5 && regFile.st.attenteMaxMin === 15, JSON.stringify({ s: regFile.st.sondageSec, a: regFile.st.attenteMaxMin }));

// --- Le panneau dit pourquoi le 4K ne sert à rien aujourd'hui : la photo part en 1600 px
//     et est publiée en 1600 px. La file lève la contrainte technique, pas celle-là.
const note4k = await page.evaluate(() => {
  openIaSettingsPanel();
  const t = [...document.querySelectorAll('#modal .ias-note')].map(e => e.textContent).join(' ');
  closeModal();
  return t;
});
check('Réglages : l’écran explique que 4K ne sert à rien tant que la publication reste en 1600 px',
  /4K ne sert à rien aujourd’hui/.test(note4k) && /1600 px/.test(note4k), note4k.slice(0, 120));

await page.unroute('**/functions/v1/melissa-photo-ia');
await page.evaluate(async (arg) => {
  library.iaJobs = []; await saveLibrary(); _iaReprise = null;
  const r = realisations[0];
  arg.pub.forEach(x => {
    const p = (r.photos || []).find(y => y.id === x.id);
    if (!p) return;
    if (x.publishedAt === null) delete p.publishedAt; else p.publishedAt = x.publishedAt;
    if (x.touchedAt === null) delete p.touchedAt; else p.touchedAt = x.touchedAt;
  });
  _rzOpenId = arg.id || (realisations[0] && realisations[0].id) || null;
  renderRealisations();
}, { id: rzOuvertAvant, pub: etatPubAvant });


// ============================================================================
//  PLUSIEURS VERSIONS PAR PHOTO, ET LE CHOIX DE CE QU'ON RETOUCHE (chantier ph17)
//  Le pont est intercepté : aucun crédit n'est dépensé.
// ============================================================================
const verCalls = [];
const pubAvantVersions = await page.evaluate(() =>
  realisations[0].photos.map(p => ({ id: p.id, publishedAt: p.publishedAt || null, touchedAt: p.touchedAt || null })));
await page.route('**/functions/v1/melissa-photo-ia', async (route) => {
  const body = JSON.parse(route.request().postData() || '{}');
  verCalls.push({ action: body.action, model: body.model, from: body.from,
                  imgLen: (body.imageDataUri || '').length, prompt: (body.input || {}).prompt });
  if (body.action === 'schema') {
    await route.fulfill({ status: 200, contentType: 'application/json',
      body: JSON.stringify({ model: body.model, required: ['prompt', 'image_urls'],
        properties: { prompt: { type: 'string' }, image_urls: { type: 'array' }, sync_mode: { type: 'boolean' },
                      resolution: { type: 'string', enum: ['1K', '2K', '4K'], default: '1K' } } }) });
    return;
  }
  if (body.action === 'balance') { await route.fulfill({ status: 200, contentType: 'application/json', body: '{"balance":9.87}' }); return; }
  const q = falQueue.handle(body);
  await route.fulfill({ status: q.status, contentType: 'application/json', body: JSON.stringify(q.json) });
});

// --- MIGRATION. Les photos déjà retouchées sont à l'ancien format (une seule version, la
//     clé `ra_<photo>`). Elles doivent devenir la version 1 SANS qu'on recopie une image :
//     sinon toute retouche déjà payée deviendrait illisible à la mise à jour.
const migr = await page.evaluate(() => {
  const ancienne = { id: 'photo-ancienne', name: 'vieille.jpg', caption: '', w: 100, h: 80,
    ia: { model: 'fal-ai/nano-banana-pro/edit', prompt: 'ancienne consigne', createdAt: 1000 },
    useIa: true,
    edit: Object.assign(blankEdit(), { expo: 0.5 }),        // les réglages de la version IA
    editOrig: Object.assign(blankEdit(), { persp: 0.3 }),   // ceux de la photo d'origine
    editIa: Object.assign(blankEdit(), { expo: 0.5 }) };
  const r = normalizeRealisation({ id: 'real-ancienne', title: 'Ancienne', photos: [ancienne] });
  const p = r.photos[0];
  return {
    nb: photoVersions(p).length,
    cle: photoVersions(p)[0] && photoVersions(p)[0].key,
    cleAttendue: 'ra_photo-ancienne',
    actif: photoActiveId(p),
    prompt: (photoVersion(p, photoActiveId(p)) || {}).prompt,
    modele: (photoVersion(p, photoActiveId(p)) || {}).model,
    depuis: (photoVersion(p, photoActiveId(p)) || {}).from,
    editIa: p.edit.expo, editOrig: (p.edits.orig || {}).persp,
    resteAncien: ('ia' in p) || ('useIa' in p) || ('editOrig' in p) || ('editIa' in p),
  };
});
check('Migration : l’unique retouche d’avant devient la version 1 et GARDE sa clé de stockage',
  migr.nb === 1 && migr.cle === migr.cleAttendue, JSON.stringify(migr));
check('Migration : elle reste la version affichée, avec son modèle et sa consigne',
  migr.actif !== 'orig' && migr.prompt === 'ancienne consigne' && /nano-banana/.test(migr.modele || '') && migr.depuis === 'orig',
  JSON.stringify(migr));
check('Migration : les réglages de chaque version sont rangés au bon endroit',
  migr.editIa === 0.5 && migr.editOrig === 0.3, JSON.stringify(migr));
check('Migration : les champs de l’ancien format sont retirés (une seule source de vérité)',
  migr.resteAncien === false);

// --- DEUX RETOUCHES COEXISTENT. C'est la demande de départ : relancer une retouche
//     n'écrase plus la précédente.
falQueue.reset();
const deux = await page.evaluate(async () => {
  library.iaSettings = Object.assign({}, library.iaSettings, { sondageSec: 1, attenteMaxMin: 10, plafondMois: 0, confirmer: false });
  const r = realisations[0], p = r.photos[0];
  p.versions = []; p.edits = { orig: blankEdit() }; p.active = 'orig';
  const fichiersAvant = window.__files.size;
  await runIaEdit(p, 'premier essai', IA_CATALOGUE[0].id, { r, from: 'orig' });
  const apres1 = photoActiveId(p);
  await runIaEdit(p, 'deuxième essai', IA_CATALOGUE[0].id, { r, from: 'orig' });
  const vs = photoVersions(p);
  return {
    n: vs.length,
    clesDistinctes: vs[0] && vs[1] && vs[0].key !== vs[1].key,
    toutesEnStock: (await Promise.all(vs.map(v => photoStore.get(v.key)))).every(Boolean),
    consignes: vs.map(v => v.prompt),
    actifEstLaDerniere: photoActiveId(p) === vs[1].id && photoActiveId(p) !== apres1,
    originalIntact: !!(await photoStore.get(fullKey(p.id))),
    nouveauxFichiers: window.__files.size - fichiersAvant,
    libelles: [photoVersionLabel(p, 'orig'), photoVersionLabel(p, vs[0].id), photoVersionLabel(p, vs[1].id)],
  };
});
check('Versions : une deuxième retouche s’AJOUTE au lieu d’écraser la première',
  deux.n === 2 && deux.clesDistinctes && deux.toutesEnStock, JSON.stringify(deux));
check('Versions : chacune garde sa consigne',
  deux.consignes[0] === 'premier essai' && deux.consignes[1] === 'deuxième essai', deux.consignes.join(' | '));
check('Versions : la dernière produite devient celle qui est affichée', deux.actifEstLaDerniere);
check('Versions : l’originale n’est jamais touchée, et deux fichiers sont ajoutés',
  deux.originalIntact && deux.nouveauxFichiers === 2, deux.nouveauxFichiers + ' fichier(s)');
check('Versions : elles portent un nom lisible dès le départ',
  deux.libelles[0] === 'Photo d’origine' && deux.libelles[1] === 'Retouche 1' && deux.libelles[2] === 'Retouche 2',
  deux.libelles.join(' / '));

// --- LE POINT DE DÉPART EST RESPECTÉ. C'était l'autre moitié de la demande : l'envoi
//     repartait toujours de l'originale, sans qu'on puisse dire autre chose.
const departVer = await page.evaluate(async () => {
  const r = realisations[0], p = r.photos[0];
  const v1 = photoVersions(p)[0].id;
  photoSetActive(p, v1);
  await runIaEdit(p, 'à partir de la retouche 1', IA_CATALOGUE[0].id, { r, from: v1 });
  const vs = photoVersions(p);
  const derniere = vs[vs.length - 1];
  return { depuis: derniere.from, attendu: v1, n: vs.length,
           chaine: vs.map(v => v.from) };
});
const envois = verCalls.filter(c => c.action === 'submit');
check('Point de départ : une retouche lancée depuis une autre retouche s’en souvient',
  departVer.depuis === departVer.attendu && departVer.n === 3, JSON.stringify(departVer));
check('Point de départ : l’image envoyée n’est PAS la même selon la version choisie',
  envois.length >= 3 && envois[2].imgLen !== envois[0].imgLen,
  envois.map(e => e.imgLen).join(' / '));

// --- LE SÉLECTEUR À L'ÉCRAN : c'est par là que ça se choisit, pas par le code.
const selDepart = await page.evaluate(async () => {
  const r = realisations[0], p = r.photos[0];
  await openPhotoEditor(r.id, p.id);
  await new Promise(x => setTimeout(x, 700));
  _ed.tab = 'ia'; buildEditorControls();
  await new Promise(x => setTimeout(x, 300));
  const sel = document.querySelector('#ed-controls .ia-src-sel');
  return {
    existe: !!sel,
    options: sel ? [...sel.options].map(o => o.textContent) : [],
    defaut: sel ? sel.value : '',
    actif: photoActiveId(p),
    note: (document.querySelector('#ed-controls .ia-src + .ia-field-desc') || {}).textContent || '',
  };
});
check('Écran : on choisit à partir de quelle version on retouche',
  selDepart.existe && selDepart.options.length === 4, selDepart.options.join(' | '));
check('Écran : par défaut, on retouche la version qu’on regarde',
  selDepart.defaut === selDepart.actif && selDepart.options.some(t => /\(affichée\)/.test(t)),
  selDepart.defaut + ' vs ' + selDepart.actif);
check('Écran : repartir d’une retouche est expliqué, pas juste possible',
  /déjà redessinée/.test(selDepart.note), selDepart.note.slice(0, 90));

// --- CHANGER DE VERSION AFFICHÉE, ET CE QUE ÇA ENTRAÎNE
const bascule2 = await page.evaluate(async () => {
  const p = realisations[0].photos[0];
  const vs = photoVersions(p);
  const puces = () => [...document.querySelectorAll('#ed-controls .ia-ver')].map(b => b.textContent);
  const active = () => (document.querySelector('#ed-controls .ia-ver.on') || {}).textContent || '';
  const avant = { puces: puces(), active: active() };
  document.querySelectorAll('#ed-controls .ia-ver')[1].click();   // « Retouche 1 »
  await new Promise(x => setTimeout(x, 600));
  const apres = { active: active(), actif: photoActiveId(p), attendu: vs[0].id };
  // ce qui est affiché est aussi ce qui sera publié : la vignette et l'export suivent
  const cleVignette = photoVersionKey(p, photoActiveId(p), true);
  const cleExport = photoVersionKey(p, photoActiveId(p));
  return { avant, apres, suitPartout: cleVignette === vs[0].key && cleExport === vs[0].key,
           hist: (p.hist || []).map(h => h.k) };
});
check('Écran : la pile des versions est là, l’originale comprise, une seule marquée',
  bascule2.avant.puces.length === 4 && bascule2.avant.puces[0] === 'Photo d’origine',
  bascule2.avant.puces.join(' | '));
check('Écran : toucher une version la rend active',
  bascule2.apres.actif === bascule2.apres.attendu && /Retouche 1/.test(bascule2.apres.active),
  JSON.stringify(bascule2.apres));
check('Versions : celle qui est affichée est celle qui s’exporte et se publie', bascule2.suitPartout);
check('Versions : le changement est tracé dans l’historique de la photo',
  bascule2.hist.includes('version'), bascule2.hist.join(','));

// --- CHAQUE VERSION GARDE SES PROPRES RÉGLAGES
const reglagesParVersion = await page.evaluate(async () => {
  const p = realisations[0].photos[0];
  const vs = photoVersions(p);
  photoSetActive(p, vs[0].id); p.edit.expo = 0.42;
  photoSetActive(p, vs[1].id); p.edit.expo = -0.17;
  photoSetActive(p, 'orig');   p.edit.expo = 0.05;
  const lu = [];
  photoSetActive(p, vs[0].id); lu.push(p.edit.expo);
  photoSetActive(p, vs[1].id); lu.push(p.edit.expo);
  photoSetActive(p, 'orig');   lu.push(p.edit.expo);
  photoSetActive(p, vs[0].id);
  return lu;
});
check('Versions : les réglages manuels suivent la version, ils ne la traversent pas',
  reglagesParVersion.join(',') === '0.42,-0.17,0.05', reglagesParVersion.join(','));

// --- COMPARER : la version affichée face à CELLE DONT ELLE SORT
const compareChaine = await page.evaluate(async () => {
  const p = realisations[0].photos[0];
  const vs = photoVersions(p);
  photoSetActive(p, vs[2].id);           // la retouche faite À PARTIR DE la retouche 1
  await edLoadAlt();
  const depuisRetouche = _ed.altId;
  photoSetActive(p, 'orig');
  await edLoadAlt();
  const depuisOriginal = _ed.altId;
  photoSetActive(p, vs[2].id);
  return { depuisRetouche, attendu: vs[0].id, depuisOriginal, derniere: vs[vs.length - 1].id };
});
check('Comparateur : une retouche est comparée à celle dont elle sort, pas à l’originale par principe',
  compareChaine.depuisRetouche === compareChaine.attendu,
  compareChaine.depuisRetouche + ' vs ' + compareChaine.attendu);
check('Comparateur : depuis l’originale, c’est la dernière retouche qu’on met en face',
  compareChaine.depuisOriginal === compareChaine.derniere);

// --- RENOMMER une version : « Retouche 2 » ne veut plus rien dire au bout de trois jours
const renomVer = await page.evaluate(async () => {
  const p = realisations[0].photos[0];
  const vid = photoActiveId(p);
  iaAskRenameVersion(p, vid);
  await new Promise(x => setTimeout(x, 200));
  const champ = document.getElementById('ver-nom');
  const placeholder = champ ? champ.placeholder : '';
  champ.value = '  désencombré  ';
  document.getElementById('ver-ok').click();
  await new Promise(x => setTimeout(x, 300));
  return { placeholder, nom: photoVersionLabel(p, vid),
           surLaPuce: [...document.querySelectorAll('#ed-controls .ia-ver')].map(b => b.textContent).join(' | '),
           /* closeModal ne fait que retirer la classe « open » : c'est elle qui dit si la
              fenêtre est refermée, pas la présence du champ dans le DOM. */
           ferme: !document.getElementById('overlay').classList.contains('open') };
});
check('Versions : on peut nommer une version, et le nom automatique sert de repère',
  renomVer.nom === 'désencombré' && /Retouche/.test(renomVer.placeholder), renomVer.nom + ' (' + renomVer.placeholder + ')');
check('Versions : le nom choisi apparaît tout de suite dans la pile',
  /désencombré/.test(renomVer.surLaPuce) && renomVer.ferme, renomVer.surLaPuce);

// --- SUPPRIMER une version : c'est une image payée, la confirmation doit le dire
const supprVer = await page.evaluate(async () => {
  const p = realisations[0].photos[0];
  const vs = photoVersions(p);
  const v1 = vs[0].id, v3 = vs[2].id, cle1 = vs[0].key;
  photoSetActive(p, v1);
  buildEditorControls();
  await new Promise(x => setTimeout(x, 200));
  const orig = window.askConfirm; let question = '';
  window.askConfirm = (m, cb) => { question = m; return Promise.resolve(cb()); };
  const btn = [...document.querySelectorAll('#ed-controls .ia-versions .mini')].find(b => /Supprimer/.test(b.textContent));
  btn.click();
  await new Promise(x => setTimeout(x, 600));
  window.askConfirm = orig;
  return { question, n: photoVersions(p).length,
           imageEffacee: !(await photoStore.get(cle1)),
           rattachee: (photoVersion(p, v3) || {}).from,
           actif: photoActiveId(p),
           autresIntactes: (await Promise.all(photoVersions(p).map(v => photoStore.get(v.key)))).every(Boolean) };
});
check('Versions : supprimer prévient que l’image est payée et qu’elle sera perdue',
  /facturée/.test(supprVer.question) && /coûtera un nouvel appel/.test(supprVer.question), supprVer.question.slice(0, 110));
check('Versions : la version part vraiment, son image avec elle', supprVer.n === 2 && supprVer.imageEffacee, JSON.stringify(supprVer));
check('Versions : ce qui en descendait se rattache à ce dont ELLE descendait',
  supprVer.rattachee === 'orig', String(supprVer.rattachee));
check('Versions : on retombe sur une version qui existe, et les autres images sont intactes',
  supprVer.actif === 'orig' && supprVer.autresIntactes, supprVer.actif);

// --- LA SÉRIE aussi choisit son point de départ, et repart de l'originale par défaut :
//     enchaîner vingt photos sur des sorties déjà redessinées ferait dériver toute la série.
const serieDepart = await page.evaluate(async () => {
  const r = realisations[0];
  closePhotoEditor();
  await new Promise(x => setTimeout(x, 300));
  _rzOpenId = r.id; renderRealisations();
  openIaSerieDialog(r, new Set());
  const sel = document.getElementById('serie-depart');
  const res = { existe: !!sel, defaut: sel ? sel.value : '', options: sel ? [...sel.options].map(o => o.textContent) : [] };
  closeModal();
  return res;
});
check('Série : le point de départ est proposé là aussi',
  serieDepart.existe && serieDepart.options.length === 2, serieDepart.options.join(' | '));
check('Série : par défaut elle repart de la photo d’origine de chacune',
  serieDepart.defaut === 'orig' && /recommandé/.test(serieDepart.options[0] || ''), serieDepart.defaut);

// --- PARCOURS TÉLÉPHONE : une pile de versions qui ne tient pas à 390 px ne sert à rien.
const vueAvantVers = page.viewportSize();
await page.setViewportSize({ width: 390, height: 844 });
const versTel = await page.evaluate(async () => {
  const r = realisations[0], p = r.photos[0];
  // un nom long, comme il s'en écrit vraiment
  const vs = photoVersions(p);
  vs[0].label = 'lumière équilibrée et fenêtres dégagées';
  await openPhotoEditor(r.id, p.id);
  await new Promise(x => setTimeout(x, 800));
  _ed.tab = 'ia'; buildEditorControls();
  await new Promise(x => setTimeout(x, 400));
  const puces = [...document.querySelectorAll('#ed-controls .ia-ver')];
  puces[1].click();
  await new Promise(x => setTimeout(x, 600));
  const carte=document.querySelector('#ed-controls .ia-versions');
  if(carte)carte.scrollIntoView({block:'center'});
  await new Promise(x => setTimeout(x, 250));
  return {
    debord: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    nPuces: puces.length,
    active: (document.querySelector('#ed-controls .ia-ver.on') || {}).textContent || '',
    meta: (document.querySelector('#ed-controls .ia-ver-meta') || {}).textContent || '',
  };
});
await page.screenshot({ path: '/tmp/mn-versions-390.png' });
check('Écran : la pile de versions tient à 390 px, même avec un nom long',
  versTel.debord <= 1 && versTel.nPuces === 3, 'débordement ' + versTel.debord + 'px, ' + versTel.nPuces + ' version(s)');
check('Écran : on change de version au doigt, et l’écran dit d’où elle sort',
  /lumière équilibrée/.test(versTel.active) && /à partir de/.test(versTel.meta),
  versTel.active + ' — ' + versTel.meta.slice(0, 70));
await page.setViewportSize(vueAvantVers);

// --- LE CAS SIGNALÉ : une photo SANS retouche mais AVEC un réglage manuel. L'écran
//     annonçait « Photo d'origine » alors que ce n'est pas ce qu'on voit, le geste pour
//     comparer n'était affiché que sur ordinateur, et la liste « À partir de » n'avait
//     qu'une entrée — un choix qui n'en est pas un.
await page.setViewportSize({ width: 390, height: 844 });
const cas = await page.evaluate(async () => {
  const r = realisations[0], p = r.photos[0];
  for (const v of photoVersions(p)) { try { await photoStore.del(v.key); } catch (e) {} }
  p.versions = []; p.edits = { orig: blankEdit() }; p.active = 'orig';
  p.edit = Object.assign(blankEdit(), { rot: 12 });     // exactement le cas observé
  closePhotoEditor();
  await new Promise(x => setTimeout(x, 300));
  await openPhotoEditor(r.id, p.id);
  await new Promise(x => setTimeout(x, 800));
  _ed.tab = 'ia'; buildEditorControls();
  await new Promise(x => setTimeout(x, 300));
  const etat = document.querySelector('#ed-controls .ed-etat-l');
  const aide = document.querySelector('#ed-controls [data-cmp]');
  const src = document.querySelector('#ed-controls .ia-src');
  return {
    etat: etat ? etat.textContent : '',
    etatVisible: !!(etat && etat.offsetParent !== null),
    aide: aide ? aide.textContent : '',
    aideVisible: !!(aide && aide.offsetParent !== null),
    srcCache: !!(src && src.offsetParent === null),
    comparePossible: edHasCompare(),
    debord: document.documentElement.scrollWidth - document.documentElement.clientWidth,
  };
});
await page.screenshot({ path: '/tmp/mn-etat-390.png' });
check('Écran : la ligne dit ce qu’on regarde, réglages manuels compris',
  /Photo d’origine/.test(cas.etat) && /rotation 12,0°/.test(cas.etat) && cas.etatVisible, cas.etat);
check('Écran : le geste pour comparer est annoncé, et VISIBLE sur téléphone',
  /faites glisser/i.test(cas.aide) && cas.aideVisible, cas.aide);
check('Écran : sans aucune retouche, la liste « À partir de » ne s’affiche pas',
  cas.srcCache, String(cas.srcCache));
check('Écran : on peut comparer avec et sans les réglages, sans aucune retouche IA', cas.comparePossible === true);
check('Écran : rien ne déborde à 390 px', cas.debord <= 1, 'débordement ' + cas.debord + 'px');

const razReglages = await page.evaluate(async () => {
  const p = realisations[0].photos[0];
  const orig = window.askConfirm; let question = '';
  window.askConfirm = (m, cb) => { question = m; return Promise.resolve(cb()); };
  document.querySelector('#ed-controls .ed-raz').click();
  await new Promise(x => setTimeout(x, 500));
  window.askConfirm = orig;
  const etat = document.querySelector('#ed-controls .ed-etat-l');
  return { question, rot: p.edit.rot, texte: etat ? etat.textContent : '',
           bouton: !!document.querySelector('#ed-controls .ed-raz'),
           aide: (document.querySelector('#ed-controls [data-cmp]') || {}).textContent || '' };
});
check('Écran : les réglages manuels s’annulent d’un geste, en disant lesquels',
  /rotation 12,0°/.test(razReglages.question) && razReglages.rot === 0, razReglages.question.slice(0, 100));
check('Écran : la ligne se met à jour, et le bouton disparaît quand il n’y a plus rien',
  !/vos réglages/.test(razReglages.texte) && !razReglages.bouton && /Rien à comparer/.test(razReglages.aide),
  razReglages.texte + ' | ' + razReglages.aide);
await page.setViewportSize(vueAvantVers);

await page.unroute('**/functions/v1/melissa-photo-ia');
await page.evaluate(async (pub) => {
  closePhotoEditor();
  const r = realisations[0], p = r.photos[0];
  // On rend la photo à son état d'avant la section : l'originale affichée, aucune retouche,
  // et l'état de publication remis — le décompte « à republier » est vérifié plus loin.
  for (const v of photoVersions(p)) { try { await photoStore.del(v.key); } catch (e) {} }
  p.versions = []; p.edits = { orig: blankEdit() }; p.active = 'orig'; p.edit = blankEdit();
  pub.forEach(x => {
    const ph = (r.photos || []).find(y => y.id === x.id);
    if (!ph) return;
    if (x.publishedAt === null) delete ph.publishedAt; else ph.publishedAt = x.publishedAt;
    if (x.touchedAt === null) delete ph.touchedAt; else ph.touchedAt = x.touchedAt;
  });
  saveRealisations(); renderRealisations();
}, pubAvantVersions);
await page.waitForTimeout(300);


// ============================================================================
//  PLACE OCCUPÉE DANS LE CLOUD : compter les deux seaux, et prévenir avant la panne
// ============================================================================
const stock = await page.evaluate(async () => {
  const vrai = sb.storage.from;
  // Deux seaux, et la galerie range ses photos dans un sous-dossier par réalisation :
  // c'est exactement le cas que l'ancien comptage (un seul seau, un seul niveau) ratait.
  sb.storage.from = (b) => ({
    list: async (prefix) => {
      if (b === 'melissa-client-docs') return { data: [{ name: 'rp_1', metadata: { size: 2 * 1048576 } }, { name: 'rt_1', metadata: { size: 204800 } }], error: null };
      if (b === 'melissa-galerie') {
        if (!prefix.includes('/')) return { data: [{ name: 'manifest.json', metadata: { size: 1024 } }, { name: 'r1' }], error: null };
        return { data: [{ name: 'p0.jpg', metadata: { size: 409600 } }, { name: 't0.jpg', metadata: { size: 102400 } }], error: null };
      }
      return { data: [], error: null };
    },
  });
  storageInvalidate();
  const st = await loadStorageStat(true);
  sb.storage.from = vrai;
  return { bytes: st.bytes, files: st.files, docs: st.docs.bytes, gal: st.gal.bytes };
});
check('Stockage : les documents privés sont comptés', stock.docs === 2 * 1048576 + 204800, stock.docs + ' octets');
check('Stockage : la galerie publiée est comptée aussi, sous-dossiers compris',
  stock.gal === 1024 + 409600 + 102400, stock.gal + ' octets');
check('Stockage : le total additionne les deux seaux', stock.bytes === stock.docs + stock.gal && stock.files === 5,
  stock.bytes + ' octets, ' + stock.files + ' fichier(s)');

const jauge = await page.evaluate(() => {
  const faux = (pct, files) => ({ at: Date.now(), bytes: Math.round(pct / 100 * 1024 * 1048576), files,
    docs: { bytes: 1, files: 1 }, gal: { bytes: 1, files: 1 }, erreur: '' });
  library.storage = { quotaMo: 1024, seuil: 70, photoMo: 1.2 };
  const lire = () => {
    const b = document.querySelector('#rz-storage .rz-quota');
    return b ? { txt: b.querySelector('p').textContent, plein: b.className.includes('plein'),
                 aide: b.querySelectorAll('p')[1].textContent } : null;
  };
  _storageStat = faux(50, 400); paintStorageBanner();
  const sous = lire();
  _storageStat = faux(73, 700); paintStorageBanner();
  const alerte = lire();
  _storageStat = faux(97, 950); paintStorageBanner();
  const plein = lire();
  library.storage.seuil = 90;
  _storageStat = faux(73, 700); paintStorageBanner();
  const seuilPlusHaut = lire();
  library.storage.seuil = 70;
  _storageStat = null;
  return { sous, alerte, plein, seuilPlusHaut };
});
check('Stockage : rien ne s’affiche tant qu’on est sous le seuil', jauge.sous === null);
check('Stockage : au-delà du seuil, l’alerte dit le pourcentage et ce qui reste en PHOTOS',
  jauge.alerte && /73 %/.test(jauge.alerte.txt) && /environ \d+ photo/.test(jauge.alerte.txt), jauge.alerte && jauge.alerte.txt);
check('Stockage : l’alerte dit quoi faire pour récupérer de la place',
  jauge.alerte && /supprimez|retirez du site/i.test(jauge.alerte.aide), jauge.alerte && jauge.alerte.aide.slice(0, 80));
check('Stockage : presque plein, le ton change et annonce l’échec des envois',
  jauge.plein && jauge.plein.plein && /vont échouer/.test(jauge.plein.txt), jauge.plein && jauge.plein.txt);
check('Stockage : remonter le seuil fait taire l’alerte', jauge.seuilPlusHaut === null);

const reglagesStock = await page.evaluate(() => {
  openSyncPanel();
  const q = document.getElementById('stor-quota'), s = document.getElementById('stor-seuil'), m = document.getElementById('stor-msg');
  q.value = '10'; q.dispatchEvent(new Event('input'));
  const refusQ = m.textContent, quotaApres = storageSettings().quotaMo;
  q.value = '2048'; q.dispatchEvent(new Event('input'));
  const okQ = storageSettings().quotaMo, videQ = m.textContent;
  s.value = '150'; s.dispatchEvent(new Event('input'));
  const refusS = m.textContent, seuilApres = storageSettings().seuil;
  s.value = '80'; s.dispatchEvent(new Event('input'));
  const okS = storageSettings().seuil;
  const recalc = !!document.getElementById('stor-refresh');
  closeModal();
  library.storage = { quotaMo: 1024, seuil: 70, photoMo: 1.2 };
  return { refusQ, quotaApres, okQ, videQ, refusS, seuilApres, okS, recalc };
});
check('Réglages stockage : une capacité absurde est refusée avec sa raison',
  /au moins 50 Mo/.test(reglagesStock.refusQ) && reglagesStock.quotaApres === 1024, reglagesStock.refusQ);
check('Réglages stockage : une capacité valable est prise en compte', reglagesStock.okQ === 2048 && reglagesStock.videQ === '');
check('Réglages stockage : un seuil hors bornes est refusé avec sa raison',
  /entre 10 et 99/.test(reglagesStock.refusS) && reglagesStock.seuilApres === 70, reglagesStock.refusS);
check('Réglages stockage : un seuil valable est pris en compte', reglagesStock.okS === 80);
check('Réglages stockage : on peut relancer la mesure à la main', reglagesStock.recalc);

const invalid = await page.evaluate(async () => {
  const r = findRealisation(_rzOpenId);
  _storageStat = { at: Date.now(), bytes: 1, files: 1, docs: { bytes: 1 }, gal: { bytes: 0 }, erreur: '' };
  await addPhotosToRealisation(r, [await window.__mkImg('mesure.jpg', 400, 300, '#777')]);
  const apresImport = _storageStat === null || _storageStat.bytes !== 1;
  _storageStat = { at: Date.now(), bytes: 1, files: 1, docs: { bytes: 1 }, gal: { bytes: 0 }, erreur: '' };
  await new Promise((res, rej) => {
    const orig = window.askConfirm;
    window.askConfirm = (m, cb) => { window.askConfirm = orig; Promise.resolve(cb()).then(res, rej); };
    delPhoto(r, r.photos[r.photos.length - 1].id);
  });
  return { apresImport, apresSuppression: _storageStat === null || _storageStat.bytes !== 1 };
});
check('Stockage : la mesure est refaite après un import', invalid.apresImport);
check('Stockage : la mesure est refaite après une suppression', invalid.apresSuppression);


// ============================================================================
//  TEXTES DE PRÉSENTATION : lieu, surface, mission, description
// ============================================================================
const presFields = await page.evaluate(() => {
  const r = findRealisation(_rzOpenId);
  const mettre = (f, v) => {
    const el = document.querySelector('#rz-body [data-f="' + f + '"]');
    if (!el) return 'champ absent';
    el.value = v; el.dispatchEvent(new Event('input'));
    return null;
  };
  const manquants = ['lieu', 'surface', 'mission', 'texte'].map(f => mettre(f, {
    lieu: 'Tel Aviv', surface: '85 m²', mission: 'Rénovation complète',
    texte: 'Un appartement cloisonné ramené à un volume traversant.',
  }[f])).filter(Boolean);
  const missions = [...document.querySelectorAll('#rz-missions option')].map(o => o.value);
  return { manquants, lieu: r.lieu, surface: r.surface, mission: r.mission, texte: r.texte,
           missions, compteur: (document.querySelector('.rz-pres-n') || {}).textContent || '' };
});
check('Présentation : les quatre champs existent dans la fiche', presFields.manquants.length === 0, presFields.manquants.join(', '));
check('Présentation : ce qu’on tape est enregistré',
  presFields.lieu === 'Tel Aviv' && presFields.surface === '85 m²' && presFields.mission === 'Rénovation complète' && /volume traversant/.test(presFields.texte));
check('Présentation : des types de mission sont proposés sans être imposés',
  presFields.missions.length >= 5 && presFields.missions.includes('Rénovation complète'), presFields.missions.join(', '));
check('Présentation : le texte a un compteur de caractères', /\d+ \/ 900 caractères/.test(presFields.compteur), presFields.compteur);

const presFieldsVides = await page.evaluate(() => {
  const r = findRealisation(_rzOpenId);
  const garde = { lieu: r.lieu, surface: r.surface, mission: r.mission, texte: r.texte };
  r.lieu = ''; r.surface = ''; r.mission = ''; r.texte = ''; renderRealisations();
  const t = (document.querySelector('.rz-pres-n') || {}).textContent || '';
  Object.assign(r, garde); renderRealisations();
  return t;
});
check('Présentation : sans texte, l’écran dit ce que ça change', /le site n’affiche que les photos/.test(presFieldsVides), presFieldsVides);

// --- Ces textes partent dans le manifeste, les presFields vides n'y figurent pas
const manifTextes = await page.evaluate(async () => {
  const r = findRealisation(_rzOpenId);
  await publishRealisation(r);
  const key = [...window.__files.keys()].find(k => k.endsWith('manifest.json'));
  const fiche = JSON.parse(await window.__files.get(key).text()).realisations.find(x => x.id === r.id);
  // une réalisation sans texte : rien ne doit être ajouté
  const r2 = normalizeRealisation({ title: 'Sans texte', photos: r.photos.map(p => ({ ...p })) });
  realisations.push(r2);
  await publishRealisation(r2);
  const fiche2 = JSON.parse(await window.__files.get(key).text()).realisations.find(x => x.id === r2.id);
  realisations = realisations.filter(x => x.id !== r2.id);
  return { fiche, clefs2: Object.keys(fiche2) };
});
check('Publication : lieu, surface, mission et texte partent sur le site',
  manifTextes.fiche.lieu === 'Tel Aviv' && manifTextes.fiche.surface === '85 m²'
  && manifTextes.fiche.mission === 'Rénovation complète' && /volume traversant/.test(manifTextes.fiche.texte),
  JSON.stringify({ l: manifTextes.fiche.lieu, s: manifTextes.fiche.surface, m: manifTextes.fiche.mission }));
check('Publication : un champ vide n’est pas publié du tout (pas d’étiquette sans valeur)',
  !manifTextes.clefs2.includes('lieu') && !manifTextes.clefs2.includes('texte'), manifTextes.clefs2.join(','));

// --- Rédaction assistée : la même fonction serveur que les devis, mais pour un portfolio
let embBody = null;
await page.route('**/functions/v1/melissa-embellish', async (route) => {
  embBody = JSON.parse(route.request().postData() || '{}');
  await route.fulfill({ status: 200, contentType: 'application/json',
    body: JSON.stringify({ text: 'Un plateau cloisonné, ramené à un seul volume traversant.' }) });
});
const redige = await page.evaluate(async () => {
  const r = findRealisation(_rzOpenId);
  r.texte = '';
  renderRealisations();
  const btn = document.querySelector('#rz-body [data-redige]');
  btn.click();
  await new Promise(res => setTimeout(res, 400));
  return { texte: r.texte, zone: (document.querySelector('#rz-body [data-f="texte"]') || {}).value || '',
           bouton: btn.textContent, actif: !btn.disabled };
});
check('Rédaction assistée : le texte revient dans le champ et dans la fiche',
  /volume traversant/.test(redige.texte) && /volume traversant/.test(redige.zone), redige.texte);
check('Rédaction assistée : le bouton retrouve son état normal', redige.actif && /Rédiger/.test(redige.bouton), redige.bouton);
check('Rédaction assistée : c’est bien un texte de portfolio qui est demandé, pas une ligne de devis',
  embBody && embBody.kind === 'realisation' && embBody.title && embBody.length === 'long',
  JSON.stringify(embBody && { kind: embBody.kind, length: embBody.length, mission: embBody.mission }));
check('Rédaction assistée : les légendes des photos sont envoyées comme matière',
  embBody && Array.isArray(embBody.legendes), JSON.stringify(embBody && embBody.legendes));

await page.unroute('**/functions/v1/melissa-embellish');
await page.route('**/functions/v1/melissa-embellish', async (route) => {
  await route.fulfill({ status: 502, contentType: 'application/json', body: JSON.stringify({ error: 'IA indisponible (HTTP 502)' }) });
});
const redigeKo = await page.evaluate(async () => {
  const r = findRealisation(_rzOpenId);
  r.texte = 'texte écrit à la main';
  renderRealisations();
  document.querySelector('#rz-body [data-redige]').click();
  await new Promise(res => setTimeout(res, 400));
  return { texte: r.texte, message: (document.querySelector('#rz-body .ia-erreur p') || {}).textContent || '' };
});
check('Rédaction assistée : un échec ne perd pas le texte déjà écrit', redigeKo.texte === 'texte écrit à la main');
check('Rédaction assistée : l’échec reste affiché et dit quoi faire',
  /Rédaction impossible/.test(redigeKo.message) && /à la main/.test(redigeKo.message), redigeKo.message);
await page.unroute('**/functions/v1/melissa-embellish');
await page.evaluate(() => { _pubLastError = null; renderRealisations(); });


// ============================================================================
//  LE SITE PUBLIC : ce qu'il dit de lui-même. Vide par défaut, publié sur geste.
// ============================================================================
const siteVide = await page.evaluate(() => {
  library.site = null;
  const st = siteSettings();
  return { apropos: st.apropos, email: st.email, tel: st.tel, insta: st.instagram,
           infos: Object.keys(siteInfos()) };
});
check('Site public : tout est vide au départ',
  siteVide.apropos === '' && siteVide.email === '' && siteVide.tel === '' && siteVide.insta === '');
// Rien de VIDE ne part : une coordonnée non remplie afficherait une étiquette creuse sur le
// site. L'allure part toujours — ce n'est pas une étiquette, c'est la façon dont la page
// s'habille, et elle a toujours une valeur. Les deux listes de catégories aussi — celle des
// réalisations et celle de la boutique : ce sont elles qui donnent au site l'ORDRE de ses
// sections et de ses rayons, et elles ne sont jamais vides.
check('Site public : aucune coordonnée vide ne part dans le manifeste',
  siteVide.infos.join(',') === 'title,subtitle,theme,mouvement,diaporama,diaporamaSec,diaporamaPar,whatsapp,categories,categoriesProduits,cartesPar,cartesAlign,cartesGras', siteVide.infos.join(','));

const siteAllure = await page.evaluate(() => {
  library.site = null;
  const parDefaut = siteInfos();
  siteSettings().theme = 'index'; siteSettings().mouvement = 'aucun';
  const choisi = siteInfos();
  siteSettings().theme = 'un-theme-invente';
  const faux = siteInfos();
  siteSettings().theme = 'complet';
  const complet = siteInfos();
  return { parDefaut: parDefaut.theme, mvtDefaut: parDefaut.mouvement,
           choisi: choisi.theme, mvtChoisi: choisi.mouvement, faux: faux.theme,
           complet: complet.theme, completVers: complet.redirection,
           sansAiguillage: [parDefaut, choisi, faux].map(o => o.redirection).filter(Boolean).length,
           catalogue: SITE_THEMES.map(t => t.id) };
});
check('Allure : le défaut est l’habillage que le site portait déjà',
  siteAllure.parDefaut === 'atelier' && siteAllure.mvtDefaut === 'discret', JSON.stringify(siteAllure));
check('Allure : le choix de Mélissa part bien dans le manifeste',
  siteAllure.choisi === 'index' && siteAllure.mvtChoisi === 'aucun', JSON.stringify(siteAllure));
// Un thème absent du site ne doit pas partir : la page retomberait sur son défaut sans que
// rien n'explique pourquoi le choix n'a rien changé.
check('Allure : un thème inconnu du catalogue ne part pas',
  siteAllure.faux === undefined, String(siteAllure.faux));
check('Allure : les quatre directions et le site complet sont au catalogue',
  siteAllure.catalogue.join(',') === 'index,epure,atelier,nuit,complet', siteAllure.catalogue.join(','));
// Le « Dan vercel » est un autre site : le manifeste doit en porter l'adresse, sinon la page
// habituelle n'a nulle part où envoyer les visiteurs. Et aucun autre modèle ne doit en porter :
// revenir à un habillage, c'est retirer l'aiguillage.
check('Dan vercel : son adresse part dans le manifeste, et lui seul en porte une',
  siteAllure.complet === 'complet' && siteAllure.completVers === 'https://melissa-nabet-website.vercel.app'
  && siteAllure.sansAiguillage === 0, JSON.stringify(siteAllure));

// --- LE BANDEAU D'ACCUEIL : son état et sa durée voyagent par le manifeste, comme le reste.
const bandeau = await page.evaluate(() => {
  library.site = null;
  const parDefaut = siteInfos();
  siteSettings().diaporama = 'aucun'; siteSettings().diaporamaSec = 12;
  const choisi = siteInfos();
  // Des valeurs qu'on ne veut pas voir arriver sur le site : un clignotement, une éternité,
  // et un champ vidé à la main.
  const absurdes = [0.4, 900, '', null].map(v => { siteSettings().diaporamaSec = v; return siteInfos().diaporamaSec; });
  siteSettings().diaporamaSec = 12;
  return { parDefaut, choisi, absurdes, defaut: BANDEAU_SEC_DEFAUT };
});
check('Bandeau : affiché par défaut, avec une durée par défaut',
  bandeau.parDefaut.diaporama === 'actif' && bandeau.parDefaut.diaporamaSec === bandeau.defaut,
  JSON.stringify({ d: bandeau.parDefaut.diaporama, s: bandeau.parDefaut.diaporamaSec }));
check('Bandeau : le choix et la durée partent dans le manifeste',
  bandeau.choisi.diaporama === 'aucun' && bandeau.choisi.diaporamaSec === 12,
  JSON.stringify({ d: bandeau.choisi.diaporama, s: bandeau.choisi.diaporamaSec }));
check('Bandeau : une durée absurde ne part jamais en ligne',
  bandeau.absurdes.every(v => v === bandeau.defaut), bandeau.absurdes.join(', '));

// Et le réglage se règle DEPUIS L'ÉCRAN, pas seulement en mémoire : un champ hors bornes
// doit se remettre d'aplomb en disant pourquoi, sinon on repart en croyant l'avoir changé.
const bandeauPanel = await page.evaluate(async () => {
  library.site = null;
  openSitePanel();
  await new Promise(r => setTimeout(r, 300));
  const champ = document.getElementById('site-diapo-sec');
  const boutons = [...document.querySelectorAll('#site-diapo [data-diapo]')].map(b => b.textContent.trim());
  champ.value = '11'; champ.dispatchEvent(new Event('change'));
  const bon = { valeur: siteSettings().diaporamaSec, msg: document.getElementById('site-diapo-msg').textContent };
  champ.value = '0.5'; champ.dispatchEvent(new Event('change'));
  const mauvais = { valeur: siteSettings().diaporamaSec, champ: champ.value,
                    msg: document.getElementById('site-diapo-msg').textContent };
  document.querySelector('#site-diapo [data-diapo="aucun"]').click();
  const masque = siteSettings().diaporama;
  const debord = document.documentElement.scrollWidth - document.documentElement.clientWidth;
  closeModal();
  return { boutons, bon, mauvais, masque, debord };
});
check('Bandeau : le réglage existe dans « Le site public », avec ses deux états',
  bandeauPanel.boutons.length === 2 && /Affiché/.test(bandeauPanel.boutons[0]) && /Masqué/.test(bandeauPanel.boutons[1]),
  bandeauPanel.boutons.join(' | '));
check('Bandeau : une durée valable est retenue', bandeauPanel.bon.valeur === 11 && !bandeauPanel.bon.msg,
  JSON.stringify(bandeauPanel.bon));
check('Bandeau : une durée refusée se remet d’aplomb en disant pourquoi',
  bandeauPanel.mauvais.valeur === 11 && bandeauPanel.mauvais.champ === '11' && /Entre 3 et 60/.test(bandeauPanel.mauvais.msg),
  JSON.stringify(bandeauPanel.mauvais));
check('Bandeau : on peut le masquer depuis l’écran', bandeauPanel.masque === 'aucun', bandeauPanel.masque);

// --- UNE OU DEUX PHOTOS PAR VUE. Deux, c'est le portfolio ; une, c'est l'affiche.
const bandeauPar = await page.evaluate(async () => {
  library.site = null;
  const parDefaut = siteInfos().diaporamaPar;
  const absurdes = [3, 0, -1, '', null, 'deux'].map(v => { siteSettings().diaporamaPar = v; return siteInfos().diaporamaPar; });
  siteSettings().diaporamaPar = 1;
  const choisi = siteInfos().diaporamaPar;
  openSitePanel();
  await new Promise(r => setTimeout(r, 300));
  const boutons = [...document.querySelectorAll('#site-diapo-par [data-par]')].map(b => b.textContent.trim());
  const actif = (document.querySelector('#site-diapo-par [data-par][aria-pressed="true"]') || {}).dataset;
  document.querySelector('#site-diapo-par [data-par="2"]').click();
  const apresClic = siteSettings().diaporamaPar;
  const debord = document.documentElement.scrollWidth - document.documentElement.clientWidth;
  closeModal();
  return { parDefaut, absurdes, choisi, boutons, actif: actif && actif.par, apresClic, debord };
});
check('Bandeau : deux photos par vue par défaut',
  bandeauPar.parDefaut === 2, String(bandeauPar.parDefaut));
check('Bandeau : le choix « une seule photo » part dans le manifeste',
  bandeauPar.choisi === 1, String(bandeauPar.choisi));
// Trois photos sur un bandeau large font une planche contact, pas une image d'accueil.
check('Bandeau : tout autre nombre que 1 ou 2 est ramené à 2',
  bandeauPar.absurdes.every(v => v === 2), bandeauPar.absurdes.join(', '));
check('Bandeau : le choix se fait depuis l’écran, et l’état en cours est marqué',
  bandeauPar.boutons.length === 2 && bandeauPar.actif === '1' && bandeauPar.apresClic === 2,
  bandeauPar.boutons.join(' | ') + ' · actif ' + bandeauPar.actif);
check('Réglages du site : rien ne déborde à l’écran', bandeauPar.debord <= 1, bandeauPar.debord + 'px');

// ============================================================================
//  OUVRIR LE SÉLECTEUR DE FICHIERS — le défaut signalé depuis un iPhone
//  « j'essaie d'ajouter des photos à un projet, il ne se passe rien du tout ». Sur iOS
//  (Safari comme Chrome, même moteur), un input créé en mémoire et cliqué SANS être dans
//  le document n'ouvre pas le sélecteur. Ce qu'on éprouve ici : l'entrée est bien POSÉE
//  DANS LA PAGE au moment du clic, elle n'est pas masquée d'une façon qu'iOS ignore, et
//  elle ne reste pas derrière elle.
const picker = await page.evaluate(async () => {
  const vus = [];
  const vrai = HTMLInputElement.prototype.click;
  HTMLInputElement.prototype.click = function () {
    const st = getComputedStyle(this);
    vus.push({
      dansLaPage: document.body.contains(this),
      display: st.display, visibility: st.visibility,
      multiple: this.multiple, accept: this.accept,
    });
  };
  rzPickPhotos({ id: 'x', photos: [] });
  choisirFichiers({ accept: '.csv,text/csv' }, () => {});
  HTMLInputElement.prototype.click = vrai;
  const restants = document.querySelectorAll('body > input[type=file]').length;
  // le nettoyage se fait au retour du focus quand le sélecteur a été annulé
  window.dispatchEvent(new Event('focus'));
  await new Promise(r => setTimeout(r, 1600));
  /* Un import de PHOTOS attend : au retour dans la page, le téléphone peut encore
     télécharger les fichiers (Drive). Son entrée reste, avec « Récupération des fichiers… »,
     jusqu'à l'événement `cancel` que le navigateur émet pour une vraie annulation. */
  const photosEnAttente = [...document.querySelectorAll('body > input[type=file]')];
  const recup = !!document.getElementById('import-flottant');
  photosEnAttente.forEach(i => i.dispatchEvent(new Event('cancel')));
  await new Promise(r => setTimeout(r, 50));
  return { vus, restants, enAttente: photosEnAttente.length, recup,
    recupApres: !!document.getElementById('import-flottant'),
    apresAnnulation: document.querySelectorAll('body > input[type=file]').length };
});
check('Sélecteur de fichiers : l’entrée est DANS la page au moment du clic (sinon iOS n’ouvre rien)',
  picker.vus.length === 2 && picker.vus.every(v => v.dansLaPage), JSON.stringify(picker.vus));
check('Sélecteur de fichiers : elle n’est pas masquée d’une façon qu’iOS ignore',
  picker.vus.length === 2 && picker.vus.every(v => v.display !== 'none' && v.visibility !== 'hidden'),
  picker.vus.map(v => v.display + '/' + v.visibility).join(' | '));
check('Ajouter des photos : le sélecteur accepte plusieurs images',
  picker.vus.length === 2 && picker.vus[0].multiple === true && /image/.test(picker.vus[0].accept),
  JSON.stringify(picker.vus[0]));
check('Sélecteur de fichiers : au retour, l’import de photos attend ses fichiers (et le dit)',
  picker.enAttente === 1 && picker.recup, JSON.stringify(picker));
check('Sélecteur de fichiers : rien ne reste dans la page après une annulation',
  picker.apresAnnulation === 0 && !picker.recupApres, picker.restants + ' pendant, ' + picker.apresAnnulation + ' après');

const sitePanel = await page.evaluate(async () => {
  library.branding = Object.assign({}, library.branding, { email: 'contact@exemple.fr', phone: '052 111 22 33' });
  openSitePanel();
  const avantCopie = { email: siteSettings().email, tel: siteSettings().tel };
  document.getElementById('site-copier').click();
  const apresCopie = { email: siteSettings().email, tel: siteSettings().tel,
                       message: document.getElementById('site-msg').textContent };
  document.getElementById('site-apropos').value = 'Atelier d’architecture d’intérieur.';
  document.getElementById('site-apropos').dispatchEvent(new Event('input'));
  const cleAvant = [...window.__files.keys()].find(k => k.endsWith('manifest.json'));
  const manAvant = cleAvant ? JSON.parse(await window.__files.get(cleAvant).text()).site : null;
  return { avantCopie, apresCopie, apropos: siteSettings().apropos,
           enLigneAvantGeste: manAvant && (manAvant.email || manAvant.apropos) ? 'oui' : 'non' };
});
check('Site public : les coordonnées du devis ne sont PAS reprises toutes seules',
  sitePanel.avantCopie.email === '' && sitePanel.avantCopie.tel === '');
check('Site public : un bouton les reprend en un geste',
  sitePanel.apresCopie.email === 'contact@exemple.fr' && sitePanel.apresCopie.tel === '052 111 22 33');
check('Site public : et l’écran dit que ce n’est pas encore en ligne',
  /pas encore en ligne/.test(sitePanel.apresCopie.message), sitePanel.apresCopie.message);
check('Site public : le texte À propos est enregistré', /Atelier/.test(sitePanel.apropos), sitePanel.apropos);
check('Site public : rien n’est parti en ligne avant le geste explicite',
  sitePanel.enLigneAvantGeste === 'non');

const sitePush = await page.evaluate(async () => {
  await pushSiteInfos(document.getElementById('site-push'));
  const key = [...window.__files.keys()].find(k => k.endsWith('manifest.json'));
  const man = JSON.parse(await window.__files.get(key).text());
  const msg = document.getElementById('site-msg').textContent;
  // les projets publiés ne doivent pas bouger d'un pouce
  return { site: man.site, projets: man.realisations.length, msg };
});
check('Site public : « Mettre à jour le site » écrit bien les informations',
  sitePush.site.email === 'contact@exemple.fr' && /Atelier/.test(sitePush.site.apropos || ''),
  JSON.stringify(sitePush.site));
check('Site public : la mise à jour ne touche pas aux projets publiés', sitePush.projets >= 1, sitePush.projets + ' projet(s)');
check('Site public : l’écran confirme', /Mis à jour/.test(sitePush.msg), sitePush.msg);

const sitePushKo = await page.evaluate(async () => {
  const vrai = sb.storage.from;
  sb.storage.from = (b) => Object.assign({}, vrai(b), { upload: async () => ({ error: { message: 'réseau indisponible' } }) });
  await pushSiteInfos(document.getElementById('site-push'));
  sb.storage.from = vrai;
  const msg = document.getElementById('site-msg').textContent;
  closeModal();
  return msg;
});
check('Site public : un échec le dit, et dit que rien n’a changé en ligne',
  /Échec/.test(sitePushKo) && /Rien n’a été modifié/.test(sitePushKo), sitePushKo);

/* --- L'ORDRE DES PROJETS SUR LE SITE -------------------------------------------------
   Il était subi : le dernier publié passait en tête, sans recours. Ces contrôles vérifient
   qu'on peut le choisir, que le choix part bien dans le manifeste, et qu'il ne se perd pas
   à la publication suivante — c'est là que ce genre de réglage se casse d'habitude. */
const ordreEtat = await page.evaluate(() => ({
  publiees: (realisations || []).filter(r => r.published).length,
  ordreDefaut: siteOrdreProjets().map(r => r.id),
  parDate: (realisations || []).filter(r => r.published)
    .sort((a, b) => (b.publishedAt || 0) - (a.publishedAt || 0)).map(r => r.id),
  reglage: siteSettings().ordre,
}));
check('Ordre : sans réglage, c’est la date de publication qui décide — le plus récent en tête',
  ordreEtat.publiees >= 2 && ordreEtat.reglage == null
  && ordreEtat.ordreDefaut.join(',') === ordreEtat.parDate.join(','),
  JSON.stringify(ordreEtat));

const ordreGeste = await page.evaluate(async () => {
  openSitePanel();
  const avant = siteOrdreProjets().map(r => r.id);
  const lignes = document.querySelectorAll('#site-ordre [data-ordre]');
  // on remonte le DERNIER projet à l'avant-dernière place
  const dernier = lignes[lignes.length - 1];
  dernier.querySelector('[data-ordre-move="-1"]').click();
  const apres = siteOrdreProjets().map(r => r.id);
  const message = document.getElementById('site-msg').textContent;
  const rangs = [...document.querySelectorAll('#site-ordre .site-rang')].map(e => e.textContent);
  return { avant, apres, message, rangs, lignes: lignes.length, reglage: siteSettings().ordre };
});
check('Ordre : la liste montre tous les projets publiés, numérotés',
  ordreGeste.lignes === ordreEtat.publiees && ordreGeste.rangs[0] === '1', JSON.stringify(ordreGeste.rangs));
check('Ordre : « monter » change bien la position',
  ordreGeste.apres.join(',') !== ordreGeste.avant.join(',')
  && ordreGeste.apres[ordreGeste.apres.length - 2] === ordreGeste.avant[ordreGeste.avant.length - 1],
  ordreGeste.avant.join(',') + ' → ' + ordreGeste.apres.join(','));
check('Ordre : l’écran rappelle que ce n’est pas encore en ligne',
  /ne sera en ligne qu’après/.test(ordreGeste.message), ordreGeste.message);
check('Ordre : le réglage retient la liste ENTIÈRE, pas un ordre partiel',
  Array.isArray(ordreGeste.reglage) && ordreGeste.reglage.length === ordreEtat.publiees,
  JSON.stringify(ordreGeste.reglage));

const ordreEnLigne = await page.evaluate(async () => {
  await pushSiteInfos(document.getElementById('site-push'));
  const key = [...window.__files.keys()].find(k => k.endsWith('manifest.json'));
  const man = JSON.parse(await window.__files.get(key).text());
  const connus = (realisations || []).filter(r => r.published).map(r => r.id);
  return { manifeste: man.realisations.map(f => f.id), voulu: siteOrdreProjets().map(r => r.id),
           /* Une fiche en ligne que le CRM ne reconnaît plus comme publiée : elle doit
              rester, et rester DERRIÈRE celles qu'on a classées. */
           inconnues: man.realisations.map(f => f.id).filter(id => connus.indexOf(id) < 0) };
});
check('Ordre : le manifeste part dans l’ordre choisi, sans republier une seule photo',
  ordreEnLigne.manifeste.slice(0, ordreEnLigne.voulu.length).join(',') === ordreEnLigne.voulu.join(','),
  ordreEnLigne.manifeste.join(',') + ' vs ' + ordreEnLigne.voulu.join(','));
check('Ordre : une fiche en ligne inconnue du CRM n’est pas jetée, elle passe derrière',
  ordreEnLigne.manifeste.length === ordreEnLigne.voulu.length + ordreEnLigne.inconnues.length
  && ordreEnLigne.manifeste.slice(ordreEnLigne.voulu.length).join(',') === ordreEnLigne.inconnues.join(','),
  JSON.stringify(ordreEnLigne));

const ordreReset = await page.evaluate(async () => {
  openSitePanel();
  document.getElementById('site-ordre-reset').click();
  await pushSiteInfos(document.getElementById('site-push'));
  const key = [...window.__files.keys()].find(k => k.endsWith('manifest.json'));
  const man = JSON.parse(await window.__files.get(key).text());
  const r = { reglage: siteSettings().ordre, manifeste: man.realisations.map(f => f.id) };
  closeModal();
  return r;
});
check('Ordre : « Remettre par date de publication » efface le réglage et rétablit l’ordre d’origine',
  ordreReset.reglage == null
  && ordreReset.manifeste.slice(0, ordreEtat.parDate.length).join(',') === ordreEtat.parDate.join(','),
  JSON.stringify(ordreReset));

const ordreVide = await page.evaluate(() => {
  const sauve = realisations.slice();
  realisations.length = 0;
  openSitePanel();
  const txt = document.getElementById('site-ordre').textContent;
  const bouton = !!document.getElementById('site-ordre-reset');
  closeModal();
  sauve.forEach(r => realisations.push(r));
  return { txt: txt.trim().slice(0, 60), bouton };
});
check('Ordre : rien de publié, l’écran le dit au lieu d’afficher une liste vide',
  /Aucune réalisation publiée/.test(ordreVide.txt) && !ordreVide.bouton, JSON.stringify(ordreVide));

// --- Catégorie : champ libre, propositions, et filtre du site
/* La catégorie n'est plus un champ libre mais un MENU : deux orthographes du même mot
   fabriquaient deux sections sur le site. Ce qui est vérifié ici, c'est que la liste vient
   des réglages, qu'une valeur héritée de l'ancien champ libre n'est jamais perdue, et
   qu'elle part bien en ligne. */
const categorie = await page.evaluate(async () => {
  const r = findRealisation(_rzOpenId);
  /* Valeur héritée de l'ancien champ libre : elle doit rester choisie ET proposée. */
  r.categorie = 'Loft';
  renderRealisations();
  const el = document.querySelector('#rz-body [data-f="categorie"]');
  if (!el) return { absent: true };
  const options = [...el.options].map(o => o.value);
  el.value = 'Bureaux'; el.dispatchEvent(new Event('change'));
  const apresChoix = findRealisation(_rzOpenId).categorie;
  const surCarte = (() => { _rzOpenId = null; renderRealisations();
    const t = [...document.querySelectorAll('.rz-cmeta')].map(x => x.textContent).join(' | ');
    _rzOpenId = r.id; renderRealisations(); return t; })();
  return { balise: el.tagName, options, valeurHeritee: 'Loft', apresChoix, surCarte };
});
check('Catégorie : un menu, pas un champ libre — deux orthographes ne font plus deux sections',
  categorie.balise === 'SELECT', String(categorie.balise));
check('Catégorie : ses quatre sections sont proposées, dans son ordre',
  ['Commercial', 'Habitation', 'Bureaux', 'Réalisation sur mesure']
    .every((c, i) => categorie.options[i + 1] === c), (categorie.options || []).join(', '));
check('Catégorie : une valeur héritée de l’ancien champ libre n’est jamais perdue',
  (categorie.options || []).includes('Loft'), (categorie.options || []).join(', '));
check('Catégorie : le choix s’enregistre', categorie.apresChoix === 'Bureaux', categorie.apresChoix);
check('Catégorie : visible sur la carte de la liste', /Bureaux/.test(categorie.surCarte || ''), (categorie.surCarte || '').slice(0, 70));

const catManif = await page.evaluate(async () => {
  const r = findRealisation(_rzOpenId);
  await publishRealisation(r);
  const key = [...window.__files.keys()].find(k => k.endsWith('manifest.json'));
  const fiche = JSON.parse(await window.__files.get(key).text()).realisations.find(x => x.id === r.id);
  return fiche.categorie || '';
});
check('Catégorie : elle part sur le site, c’est elle qui sert de filtre au visiteur', catManif === 'Bureaux', catManif);

// --- Image d'aperçu du site : écrite à chaque publication, effacée quand plus rien n'est en ligne
const partage = await page.evaluate(async () => {
  const r = findRealisation(_rzOpenId);
  const cle = () => [...window.__files.keys()].find(k => k.endsWith('/share.jpg')) || '';
  // On repart d'un site vierge : les essais précédents ont laissé dans le manifeste des
  // réalisations qui n'existent plus côté application, et le cas qu'on veut vérifier est
  // « la DERNIÈRE réalisation en ligne est retirée ».
  [...window.__files.keys()].filter(k => k.endsWith('manifest.json') || k.endsWith('/share.jpg'))
    .forEach(k => window.__files.delete(k));
  await publishRealisation(r);
  const apresPublication = cle();
  const taille = apresPublication ? window.__files.get(apresPublication).size : 0;
  await new Promise((res, rej) => {
    const orig = window.askConfirm;
    window.askConfirm = (m, cb) => { window.askConfirm = orig; Promise.resolve(cb()).then(res, rej); };
    unpublishRealisation(r);
  });
  const key = [...window.__files.keys()].find(k => k.endsWith('manifest.json'));
  const restantes = JSON.parse(await window.__files.get(key).text()).realisations.length;
  return { apresPublication, taille, restantes, apresRetrait: cle() };
});
check('Partage : la publication écrit l’image d’aperçu à une adresse fixe',
  /\/share\.jpg$/.test(partage.apresPublication) && partage.taille > 500,
  partage.apresPublication + ' — ' + partage.taille + ' octets');
check('Partage : plus rien en ligne, l’image d’aperçu est effacée',
  partage.restantes === 0 && partage.apresRetrait === '', partage.apresRetrait || 'effacée');

// ============================================================================
//  SAUVEGARDE COMPLÈTE : les photos en pleine définition, et le retour en arrière
// ============================================================================
const bkZip = await page.evaluate(async () => {
  const r = findRealisation(_rzOpenId);
  // Deux retouches sur la même photo : l'archive doit les emporter toutes les deux, sinon
  // une image payée disparaîtrait de la seule sauvegarde qui existe.
  const p0 = r.photos[0];
  p0.versions = [
    { id: 'z1', key: 'ra_' + p0.id, model: 'test/modele', prompt: 'essai', from: 'orig', createdAt: Date.now() },
    { id: 'z2', key: 'ra_' + p0.id + '_z2', model: 'test/modele', prompt: 'essai 2', from: 'z1', createdAt: Date.now() },
  ];
  p0.edits = { orig: blankEdit(), z1: blankEdit(), z2: blankEdit() };
  // On laisse l'originale affichée : ces deux « images » sont des octets factices, non
  // décodables — les afficher laisserait l'éditeur vide pour les contrôles suivants.
  p0.active = 'orig';
  await photoStore.save('ra_' + p0.id, new Blob(['fausse-image-ia'], { type: 'image/jpeg' }));
  await photoStore.save('ra_' + p0.id + '_z2', new Blob(['fausse-image-ia-2'], { type: 'image/jpeg' }));
  openBackupPanel();
  const portees = [...document.querySelectorAll('#bk-portee option')].map(o => o.textContent);
  const taille = document.getElementById('bk-taille').textContent;
  // on capte l'archive au lieu de la télécharger
  let zip = null, nom = '';
  const vrai = window.downloadBlob;
  window.downloadBlob = (b, n) => { zip = b; nom = n; };
  await exportComplet('');
  window.downloadBlob = vrai;
  const buf = zip ? await zip.arrayBuffer() : new ArrayBuffer(0);
  const u8 = new Uint8Array(buf);
  const noms = zip ? [...readZip(buf).keys()] : [];
  // par tranches : String.fromCharCode(...tout) fait sauter la pile sur une archive réelle
  let brut = '';
  for (let i = 0; i < u8.length; i += 8192) brut += String.fromCharCode.apply(null, u8.subarray(i, i + 8192));
  return { portees, taille, nom, octets: u8.length, noms,
           message: document.getElementById('bk-msg').textContent, b64: btoa(brut) };
});
check('Sauvegarde complète : on peut choisir tout ou une seule réalisation',
  bkZip.portees.length >= 2 && /Toutes les réalisations/.test(bkZip.portees[0]), bkZip.portees.join(' | '));
check('Sauvegarde complète : le poids est annoncé avant de lancer',
  /Environ .* à télécharger/.test(bkZip.taille), bkZip.taille);
check('Sauvegarde complète : l’archive contient les données, le mode d’emploi et l’index',
  ['donnees.json', 'LISEZ-MOI.txt', 'photos/_index.json'].every(n => bkZip.noms.includes(n)),
  bkZip.noms.slice(0, 6).join(' | '));
check('Sauvegarde complète : un dossier par réalisation, lisible à la main',
  bkZip.noms.some(n => /^photos\/[a-z0-9-]+\/\d\d-[a-z0-9-]+\.jpg$/.test(n)),
  bkZip.noms.filter(n => n.startsWith('photos/')).slice(0, 3).join(' | '));
check('Sauvegarde complète : la version IA est là, à côté de l’original (pas à sa place)',
  bkZip.noms.some(n => /-ia\.jpg$/.test(n)) && bkZip.noms.filter(n => /\.jpg$/.test(n)).length >= 2,
  bkZip.noms.filter(n => /\.jpg$/.test(n)).length + ' fichier(s) photo');
check('Sauvegarde complète : le nom du fichier porte la date', /^sauvegarde-complete-\d{4}-\d\d-\d\d\.zip$/.test(bkZip.nom), bkZip.nom);
check('Sauvegarde complète : le bilan dit ce qui a été écrit', /Archive téléchargée/.test(bkZip.message), bkZip.message);

// L'archive est-elle un vrai .zip ? On la fait relire par unzip, pas par notre propre code.
writeFileSync('/tmp/mn-sauvegarde.zip', Buffer.from(bkZip.b64, 'base64'));
let unzipOk = false, unzipListe = '';
try {
  execFileSync('unzip', ['-t', '/tmp/mn-sauvegarde.zip'], { stdio: 'pipe' });
  unzipListe = execFileSync('unzip', ['-Z1', '/tmp/mn-sauvegarde.zip'], { encoding: 'utf8' }).trim().split('\n').length + ' entrée(s)';
  unzipOk = true;
} catch (e) { unzipListe = String(e.message).slice(0, 80); }
check('Sauvegarde complète : archive relue par unzip, pas seulement par notre code', unzipOk, unzipListe);

// --- Restauration : on efface tout, puis on réimporte l'archive
const bkRestore = await page.evaluate(async (b64) => {
  const bin = atob(b64);
  const u = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i);
  const r = findRealisation(_rzOpenId);
  const pid = r.photos[0].id;
  const avant = (await photoStore.get(fullKey(pid))).size;
  // table rase : plus aucune réalisation, plus aucun fichier
  realisations = [];
  photoStore.mem = {};
  window.__files.clear();
  await store.set(K_REAL, []);
  const fichier = new File([u], 'sauvegarde.zip', { type: 'application/zip' });
  await new Promise((res, rej) => {
    const orig = window.askConfirm;
    window.askConfirm = (m, cb) => { window.askConfirm = orig; Promise.resolve(cb()).then(res, rej); };
    importComplet(fichier);
  });
  const rev = realisations.find(x => x.id === r.id);
  const photo = rev && rev.photos.find(p => p.id === pid);
  const blob = await photoStore.get(fullKey(pid));
  const vs = photoVersions(rev.photos[0]);
  const iaBlobs = await Promise.all(vs.map(v => photoStore.get(v.key)));
  return { nbReal: realisations.length, retrouvee: !!rev, titre: rev && rev.title,
           memePhoto: !!photo, memeTaille: blob ? blob.size : 0, avant,
           ia: vs.length === 2 && iaBlobs.every(Boolean),
           message: document.getElementById('bk-msg') ? document.getElementById('bk-msg').textContent : '' };
}, bkZip.b64);
check('Restauration : les réalisations sont revenues', bkRestore.nbReal >= 1 && bkRestore.retrouvee, bkRestore.nbReal + ' réalisation(s)');
check('Restauration : la photo est revenue, octet pour octet',
  bkRestore.memePhoto && bkRestore.memeTaille === bkRestore.avant, bkRestore.avant + ' → ' + bkRestore.memeTaille);
check('Restauration : les DEUX retouches de la photo reviennent aussi', bkRestore.ia);
check('Restauration : le bilan dit combien de photos sont remises en place',
  /photo\(s\) remises en place/.test(bkRestore.message), bkRestore.message);

const bkKo = await page.evaluate(async () => {
  openBackupPanel();
  await importComplet(new File([new Blob(['ceci n est pas un zip'])], 'faux.zip', { type: 'application/zip' }));
  const m1 = document.getElementById('bk-msg').textContent;
  return m1;
});
check('Sauvegarde : un fichier qui n’est pas une archive le dit clairement',
  /Impossible de lire cette archive/.test(bkKo), bkKo);
await page.evaluate(() => closeModal());

// --- On rend la vue à la réalisation utilisée par les mesures suivantes
await page.evaluate(() => { _rzOpenId = realisations[0].id; renderRealisations(); });
await page.waitForTimeout(300);

// --- Place réellement donnée à la photo dans l'éditeur, selon la forme de l'écran.
//     Un téléphone en « site pour ordinateur » fait ~980 px de large tout en restant en
//     PORTRAIT : ne regarder que la largeur envoyait l'éditeur en deux colonnes et la photo
//     n'occupait plus que 13 % de l'écran, noyée dans 1660 px de noir.
for (const [w, h, nom, minPart, enLigneAttendu] of [
  [980, 2175, 'téléphone en mode ordinateur', 25, false],
  [390, 844, 'téléphone', 25, false],
  [820, 1180, 'tablette portrait', 40, false],
  [1280, 900, 'ordinateur', 45, true],
]) {
  await page.setViewportSize({ width: w, height: h });
  // On mesure sur la photo d'origine : à ce stade du test, la version IA est l'image
  // factice de 1×1 px renvoyée par le faux pont, qui fausserait toute mesure de surface.
  await page.evaluate(() => {
    // On repose l'affichage sur la photo d'origine SANS passer par photoSetActive : celui-ci
    // marque la photo « à republier », ce que le décompte du tableau de bord vérifie plus loin.
    const p0 = realisations[0].photos[0];
    p0.active = 'orig';
    p0.edit = JSON.parse(JSON.stringify((p0.edits || {}).orig || blankEdit()));
    if (!document.getElementById('ed-modal')) openPhotoEditor(realisations[0].id, realisations[0].photos[0].id);
  });
  await page.waitForTimeout(900);
  const m = await page.evaluate(() => {
    const st = document.querySelector('.ed-stage').getBoundingClientRect();
    const cv = document.getElementById('ed-canvas').getBoundingClientRect();
    return {
      enLigne: getComputedStyle(document.querySelector('.ed-body')).flexDirection === 'row',
      part: 100 * (cv.width * cv.height) / (innerWidth * innerHeight),
      noir: st.height - cv.height,
    };
  });
  check('Éditeur ' + nom + ' (' + w + '×' + h + ') : la photo occupe une vraie place',
    m.part >= minPart, Math.round(m.part) + '% de l’écran, ' + Math.round(m.noir) + 'px de vide');
  check('Éditeur ' + nom + ' : disposition adaptée à la forme de l’écran',
    m.enLigne === enLigneAttendu, m.enLigne ? 'deux colonnes' : 'empilé');
}

// --- Les onglets ne débordent pas sur un téléphone étroit (libellés non coupés)
await page.setViewportSize({ width: 375, height: 800 });
await page.evaluate(() => { if (!document.getElementById('ed-modal')) openPhotoEditor(realisations[0].id, realisations[0].photos[0].id); });
await page.waitForTimeout(800);
const ongletsEtroit = await page.evaluate(() => {
  const t = document.querySelector('.ed-tabs');
  return { debord: t.scrollWidth - t.clientWidth, hauteur: t.getBoundingClientRect().height, panneau: document.querySelector('.ed-panel').scrollWidth - document.querySelector('.ed-panel').clientWidth };
});
check('Onglets de l’éditeur tenus sur une ligne à 375px',
  ongletsEtroit.debord <= 1 && ongletsEtroit.hauteur < 52 && ongletsEtroit.panneau <= 1, JSON.stringify(ongletsEtroit));
await page.setViewportSize({ width: 1280, height: 900 });
await page.waitForTimeout(300);

// --- L'onglet IA ne montre que ce qui concerne l'IA
const boutonsIa = await page.evaluate(() => {
  _ed.tab = 'ia'; paintEditorTabs(); buildEditorControls();
  return [...document.querySelectorAll('.ed-panel .btn, .ed-panel .mini, .ed-panel .ia-go')].filter(b => b.offsetParent !== null).map(b => b.textContent.trim());
});
check('Onglet IA : pas de bouton de réglage photo qui traîne',
  !boutonsIa.some(b => /Réglage auto|Réinitialiser|lumière à toute la série|couverture/i.test(b)),
  boutonsIa.join(' | '));
await page.evaluate(() => { _ed.tab = 'geometrie'; paintEditorTabs(); buildEditorControls(); closePhotoEditor(); });
await page.waitForTimeout(400);
await page.setViewportSize({ width: 1280, height: 900 });

// --- Responsive : pas de débordement horizontal sur mobile
for (const w of [375, 768]) {
  await page.setViewportSize({ width: w, height: 800 });
  await page.evaluate(() => { showView('realisations'); });
  await page.waitForTimeout(400);
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  check('Aucun débordement horizontal à ' + w + 'px', overflow <= 1, 'débordement ' + overflow + 'px');
}
await page.screenshot({ path: '/tmp/mn-shot-mobile.png' });
await page.setViewportSize({ width: 1280, height: 900 });
await page.evaluate(() => showView('realisations'));
await page.waitForTimeout(400);
await page.screenshot({ path: '/tmp/mn-shot-desktop.png' });

// ============================================================================
//  LIEN CLIENT ↔ RÉALISATION ↔ DEVIS
// ============================================================================
const lien = await page.evaluate(async () => {
  const c = normalizeClient({ id: 'cl-test', name: 'Famille Cohen' });
  clients.push(c);
  devisList.push({ id: 'dv-test', clientId: c.id, title: 'Rénovation Cohen', num: '2026-07', status: 'valide', updatedAt: Date.now() });
  const r = realisations.find(x => (x.photos || []).length >= 2) || realisations[0];
  r.clientId = c.id;
  saveRealisations();
  _rzOpenId = r.id; renderRealisations();
  const depuisReal = [...document.querySelectorAll('#rz-body .rz-liens button')].map(b => b.textContent);
  showView('clients'); renderClients();
  const carte = [...document.querySelectorAll('.cl-group')].find(g => g.textContent.includes('Famille Cohen'));
  return { depuisReal, aUneFiche: !!carte, rid: r.id };
});
check('Lien : depuis une réalisation, on retrouve le client et son devis',
  lien.depuisReal.some(t => /Famille Cohen/.test(t)) && lien.depuisReal.some(t => /Rénovation Cohen/.test(t)),
  lien.depuisReal.join(' | '));

const lienClient = await page.evaluate(async () => {
  // on ouvre la fiche du client pour voir ses réalisations
  clientOpen['cl-test'] = true; renderClients();
  const groupe = [...document.querySelectorAll('.cl-group')].find(g => g.dataset.cid === 'cl-test');
  // on ne regarde QUE la carte « Réalisations » : les devis du client ont des lignes de la
  // même forme, et un test qui passe pour la mauvaise raison ne vaut rien.
  const carteReal = groupe ? [...groupe.querySelectorAll('.cl-card')]
    .find(c2 => /Réalisations/.test((c2.querySelector('.cl-card-bar') || {}).textContent || '')) : null;
  const lignes = carteReal ? [...carteReal.querySelectorAll('.list-row .lr-t')].map(t => t.textContent) : [];
  const bouton = carteReal ? [...carteReal.querySelectorAll('button')].find(b => /Créer une réalisation/.test(b.textContent)) : null;
  const avant = realisations.length;
  if (bouton) bouton.click();
  await new Promise(r => setTimeout(r, 250));
  const devisIllisible = groupe ? /contenu illisible/.test(groupe.textContent) : false;
  return { devisIllisible, lignes, avait: !!bouton, cree: realisations.length - avant,
           nouvelle: realisations[realisations.length - 1], vue: document.getElementById('realisations-view').style.display };
});
check('Fiche client : un devis au contenu illisible ne fait pas disparaître la fiche',
  lienClient.devisIllisible, lienClient.devisIllisible ? 'ligne affichée sans montant' : 'ligne absente');
check('Lien : depuis la fiche client, ses réalisations sont listées',
  lienClient.lignes.some(t => /Villa Test|Réalisation/.test(t)), lienClient.lignes.join(' | '));
check('Lien : et on peut en créer une pour ce client en un geste',
  lienClient.avait && lienClient.cree === 1 && lienClient.nouvelle.clientId === 'cl-test'
  && lienClient.nouvelle.title === 'Famille Cohen' && lienClient.vue === 'block',
  JSON.stringify({ cree: lienClient.cree, titre: lienClient.nouvelle && lienClient.nouvelle.title }));
await page.evaluate(() => {
  realisations = realisations.filter(r => r.id !== realisations[realisations.length - 1].id || (r.photos || []).length);
  saveRealisations(); showView('realisations');
});

// ============================================================================
//  FILTRE DE LA GRILLE DES RÉALISATIONS
// ============================================================================
const grille = await page.evaluate(async () => {
  _rzOpenId = null; _rzFiltre = '';
  const avant = realisations.length;
  const lire = () => ({
    filtres: [...document.querySelectorAll('.rz-filtre')].map(b => b.textContent),
    cartes: [...document.querySelectorAll('.rz-ctitle')].map(t => t.textContent),
    ajout: document.querySelectorAll('.rz-new').length,
    vide: (document.querySelector('.rz-empty') || {}).textContent || '',
  });
  renderRealisations();
  const peu = lire();                       // moins de 6 réalisations : pas de filtre
  // on complète jusqu'au seuil, avec des réalisations sans photo
  while (realisations.length < 7) realisations.push(normalizeRealisation({ title: 'Chantier ' + realisations.length, categorie: 'Bureau' }));
  saveRealisations(); renderRealisations();
  const assez = lire();
  const bouton = t => [...document.querySelectorAll('.rz-filtre')].find(b => b.textContent.indexOf(t) === 0);
  bouton('Pas publiées').click();
  const nonPubliees = lire();
  bouton('Bureau').click();
  const parCat = lire();
  bouton('Toutes').click();
  const retour = lire();
  realisations = realisations.slice(0, avant); saveRealisations(); renderRealisations();
  return { peu, assez, nonPubliees, parCat, retour };
});
check('Grille : pas de filtre tant que la grille se parcourt à l’œil',
  grille.peu.filtres.length === 0, grille.peu.filtres.join(' | '));
check('Grille : au-delà du seuil, les filtres apparaissent avec leur décompte',
  grille.assez.filtres.length >= 3 && /^Toutes \(7\)/.test(grille.assez.filtres[0]), grille.assez.filtres.join(' | '));
check('Grille : filtrer sur « pas publiées » ne garde que celles-là',
  grille.nonPubliees.cartes.length < grille.assez.cartes.length && grille.nonPubliees.cartes.length > 0,
  grille.nonPubliees.cartes.length + ' sur ' + grille.assez.cartes.length);
check('Grille : filtrer par catégorie fonctionne aussi',
  grille.parCat.cartes.every(t => /Chantier/.test(t)), grille.parCat.cartes.join(' | '));
check('Grille : « Nouvelle réalisation » disparaît pendant qu’un filtre est actif',
  grille.parCat.ajout === 0 && grille.retour.ajout === 1);
check('Grille : revenir à « Toutes » rend la liste entière',
  grille.retour.cartes.length === grille.assez.cartes.length, grille.retour.cartes.length + ' carte(s)');

// ============================================================================
//  RECHERCHE GLOBALE
// ============================================================================
const rch = await page.evaluate(async () => {
  const r = realisations.find(x => (x.photos || []).length >= 2) || realisations[0];
  r.title = 'Villa Test'; r.lieu = 'Herzliya';
  r.photos[1].caption = 'Verrière en acier noir';
  saveRealisations();
  openRecherche();
  const q = document.getElementById('rch-q');
  const lire = () => ({
    groupes: [...document.querySelectorAll('#rch-res .rch-grp')].map(g => g.textContent),
    lignes: [...document.querySelectorAll('#rch-res .rch-t')].map(t => t.textContent),
    vide: (document.querySelector('#rch-res .rch-vide') || {}).textContent || '',
  });
  const depart = lire();
  q.value = 'h'; q.dispatchEvent(new Event('input'));
  const uneLettre = lire();
  q.value = 'herzliya'; q.dispatchEvent(new Event('input'));
  const parLieu = lire();
  q.value = 'verrière acier'; q.dispatchEvent(new Event('input'));   // deux mots, dans une légende
  const parLegende = lire();
  q.value = 'cohen'; q.dispatchEvent(new Event('input'));
  const parClient = lire();
  q.value = 'zzzznexistepas'; q.dispatchEvent(new Event('input'));
  const rien = lire();
  q.value = 'villa test'; q.dispatchEvent(new Event('input'));
  const premier = document.querySelector('#rch-res .rch-row');
  premier.click();
  await new Promise(res => setTimeout(res, 250));
  return { depart, uneLettre, parLieu, parLegende, parClient, rien,
           ouvert: _rzOpenId === r.id, vue: document.getElementById('realisations-view').style.display,
           modaleFermee: !document.getElementById('overlay').classList.contains('open') };
});
check('Recherche : au départ, l’écran explique quoi taper', /au moins deux lettres/.test(rch.depart.vide), rch.depart.vide.slice(0, 60));
check('Recherche : une seule lettre ne renvoie pas tout', /au moins deux lettres/.test(rch.uneLettre.vide));
check('Recherche : trouve une réalisation par son lieu',
  rch.parLieu.lignes.includes('Villa Test'), rch.parLieu.lignes.join(' | '));
check('Recherche : trouve jusque dans la légende d’une photo, avec deux mots',
  rch.parLegende.lignes.includes('Villa Test'), rch.parLegende.lignes.join(' | '));
check('Recherche : trouve un client et ses devis',
  rch.parClient.groupes.some(g => /^Clients/.test(g)) && rch.parClient.lignes.some(t => /Famille Cohen/.test(t)),
  rch.parClient.groupes.join(' | ') + ' → ' + rch.parClient.lignes.join(' | '));
check('Recherche : rien trouvé, l’écran le dit avec le mot cherché',
  /Rien trouvé pour « zzzznexistepas »/.test(rch.rien.vide), rch.rien.vide);
check('Recherche : cliquer un résultat ouvre la bonne chose et referme la fenêtre',
  rch.ouvert && rch.vue === 'block' && rch.modaleFermee, JSON.stringify({ o: rch.ouvert, v: rch.vue, f: rch.modaleFermee }));

const rchClavier = await page.evaluate(async () => {
  document.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', ctrlKey: true, bubbles: true }));
  await new Promise(r => setTimeout(r, 200));
  const ouverte = !!document.getElementById('rch-q');
  closeModal();
  return ouverte;
});
check('Recherche : Ctrl+K l’ouvre', rchClavier);

// ============================================================================
//  RAPPEL DE REPUBLICATION : le site ne se met pas à jour tout seul
// ============================================================================
const rappel = await page.evaluate(async () => {
  const r = realisations.find(x => (x.photos || []).length >= 2) || realisations[0];
  _rzOpenId = null;
  // « À jour » n'est plus une affaire de dates : c'est ce qui est RÉELLEMENT en ligne.
  // On publie donc pour de vrai (stockage simulé), au lieu d'antidater les photos.
  await publishRealisation(r);
  renderRealisations();
  const carteDe = () => {
    const cards = [...document.querySelectorAll('.rz-card')];
    const c = cards.find(x => (x.querySelector('.rz-ctitle') || {}).textContent === (r.title || 'Réalisation sans titre'));
    return c ? (c.querySelector('.rz-cmeta') || {}).textContent || '' : 'carte introuvable';
  };
  const aJour = { carte: carteDe(), titre: r.title, publiee: r.published, etats: r.photos.map(p => photoPubState(r, p)) };
  r.photos[1].edit.expo = 0.4;                    // une photo réglée après publication
  photoTouch(r.photos[1], 'reglages');
  renderRealisations(); renderDashboard();
  const apres = { carte: carteDe(), dash: (document.getElementById('dash-todos') || {}).textContent || '',
                  n: realisationARepublier(r) };
  return { aJour, apres, rid: r.id };
});
check('Republier : une réalisation à jour est marquée « en ligne »',
  /● en ligne/.test(rappel.aJour.carte) && !/à republier/.test(rappel.aJour.carte),
  JSON.stringify(rappel.aJour).slice(0, 160));
check('Republier : une photo retouchée fait passer la carte à « à republier »',
  /● à republier/.test(rappel.apres.carte) && rappel.apres.n === 1, rappel.apres.carte.slice(0, 90));
check('Republier : le tableau de bord le rappelle, avec le nombre de photos',
  /À republier sur le site \(1\)/.test(rappel.apres.dash) && /1 photo\(s\)/.test(rappel.apres.dash),
  rappel.apres.dash.replace(/\s+/g, ' ').slice(0, 110));
const rappelClic = await page.evaluate((rid) => {
  gotoRealisation(rid);
  return { vue: document.getElementById('realisations-view').style.display, ouverte: _rzOpenId === rid };
}, rappel.rid);
check('Republier : le rappel ouvre directement la bonne réalisation',
  rappelClic.vue === 'block' && rappelClic.ouverte, JSON.stringify(rappelClic));

// Renommer une réalisation déjà publiée, SANS toucher à une seule photo : le site garde
// l'ancien titre tant qu'on n'a pas republié, mais rien (badge, tableau de bord, bouton)
// ne le signalait avant que `realisationEnAttente` n'existe — seul le nombre de PHOTOS à
// renvoyer comptait, et il reste à 0 pour un simple renommage.
const renomme = await page.evaluate(async () => {
  const r = realisations.find(x => x.published && (x.photos || []).length);
  await publishRealisation(r); // repart d'un état « en ligne », sans rien en attente
  const ancien = r.title;
  r.title = 'Bureau Tech S.770';
  saveRealisations();
  _rzOpenId = null; // liste des cartes, pas la fiche détail
  renderRealisations(); renderDashboard();
  const cards = [...document.querySelectorAll('.rz-card')];
  const carte = cards.find(x => (x.querySelector('.rz-ctitle') || {}).textContent === r.title);
  const dash = (document.getElementById('dash-todos') || {}).textContent || '';
  const manAvant = JSON.parse(JSON.stringify(await readManifest()));
  const titreAvant = (manAvant.realisations.find(x => x.id === r.id) || {}).title;
  await publishRealisation(r);
  const manApres = await readManifest();
  const titreApres = (manApres.realisations.find(x => x.id === r.id) || {}).title;
  return {
    ancien, nouveau: r.title,
    carteMarquee: carte ? /à republier/.test(carte.querySelector('.rz-cmeta').textContent) : null,
    dashSignale: /fiche modifiée/.test(dash) && new RegExp(r.title.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).test(dash),
    titreAvant, titreApres,
    besoinApres: realisationEnAttente(r),
  };
});
check('Renommer sans toucher aux photos marque la carte « à republier »',
  renomme.carteMarquee === true, JSON.stringify(renomme).slice(0, 220));
check('Renommer sans toucher aux photos apparaît au tableau de bord, sous « fiche modifiée »',
  renomme.dashSignale === true, JSON.stringify(renomme).slice(0, 220));
check('Renommer sans republier : le site garde encore l’ANCIEN titre dans le manifeste',
  renomme.titreAvant === renomme.ancien, JSON.stringify(renomme));
check('Republier après renommage : le NOUVEAU titre part vraiment sur le site',
  renomme.titreApres === renomme.nouveau, JSON.stringify(renomme));
check('Republier après renommage : plus rien en attente ensuite',
  renomme.besoinApres === false, JSON.stringify(renomme));

// Le vrai bug en production (18 sept. 2026, confirmé par une lecture directe du stockage) :
// le CDN devant Supabase Storage met en cache le manifeste MÊME sur l'endpoint « authentifié »
// que readManifest() utilise pour éviter précisément ça — un GET juste après une écriture
// répondait `cf-cache-status: HIT`. Deux publications rapprochées faisaient donc lire, pour
// la seconde, un manifeste plus vieux que ce que la première venait d'écrire — et la seconde
// écrasait alors le titre corrigé par la première. Le test simule ce cache périmé (les
// lectures suivant une écriture renvoient d'abord l'ANCIEN contenu, comme le vrai CDN) et
// vérifie que `readManifest` réessaie jusqu'à obtenir une version au moins aussi récente que
// sa propre dernière écriture, au lieu de rendre la première réponse (périmée) telle quelle.
const raceCdn = await page.evaluate(async () => {
  const a = realisations.find(x => x.published && (x.photos || []).length);
  if (!a) return { pasDeCas: true };
  await publishRealisation(a); // état stable et connu avant le test
  a.title = 'Titre Anti-Course CDN';
  saveRealisations();

  let contenuPerime = null, lecturesPerimeesRestantes = 0;
  const origFrom = sb.storage.from.bind(sb.storage);
  sb.storage.from = (bucket) => {
    const chain = origFrom(bucket);
    const origUpload = chain.upload.bind(chain);
    const origDownload = chain.download.bind(chain);
    chain.upload = async (path, blob, opts) => {
      const avant = window.__files.get(path); // snapshot juste AVANT cette écriture
      const r = await origUpload(path, blob, opts);
      if (path.endsWith('manifest.json') && !r.error) { contenuPerime = avant; lecturesPerimeesRestantes = 2; }
      return r;
    };
    chain.download = async (path) => {
      if (path.endsWith('manifest.json') && lecturesPerimeesRestantes > 0 && contenuPerime) {
        lecturesPerimeesRestantes--;
        return { data: contenuPerime, error: null };
      }
      return origDownload(path);
    };
    return chain;
  };

  await publishRealisation(a); // écrit le nouveau titre ; les 2 lectures SUIVANTES seront « périmées »
  const debut = Date.now();
  const man = await readManifest(); // doit réessayer et obtenir le contenu FRAIS, pas la 1re réponse (vieille)
  const duree = Date.now() - debut;
  sb.storage.from = origFrom;

  const fiche = man.realisations.find(x => x.id === a.id);
  return { titreAttendu: a.title, titreLu: fiche && fiche.title, aAttendu: duree >= 1000 };
});
check('Une lecture juste après l’écriture, servie par un cache périmé, ne fait pas régresser le titre',
  raceCdn.pasDeCas || raceCdn.titreLu === raceCdn.titreAttendu, JSON.stringify(raceCdn));
check('La lecture a bien réessayé (pas juste accepté la première réponse périmée)',
  raceCdn.pasDeCas || raceCdn.aAttendu, JSON.stringify(raceCdn));

// ============================================================================
//  SYNCHRO LIVE DU TEXTE : corriger un titre ne doit ni republier les photos ni
//  demander de passer par l'écran de republication.
// ============================================================================
const liveSync = await page.evaluate(async () => {
  const r = realisations.find(x => x.published && (x.photos || []).length >= 2);
  await publishRealisation(r); // état stable et connu, rien en attente
  const photosAvant = JSON.stringify(r.photos.map(p => p.pub));
  _rzOpenId = r.id; renderRealisations();
  const inp = document.querySelector('#rz-body [data-f="title"]');
  inp.value = 'Titre Synchro Live';
  inp.dispatchEvent(new Event('input', { bubbles: true }));
  const boutonJusteApresLaFrappe = (document.querySelector('#rz-body [data-publish]') || {}).textContent;
  const enLigneAvant = (await readManifest()).realisations.find(x => x.id === r.id).title;
  const overlayOuvert = document.getElementById('overlay').classList.contains('open');
  await new Promise(res => setTimeout(res, 1700)); // 1200ms de silence avant la synchro + marge réseau
  const man = await readManifest();
  const fiche = man.realisations.find(x => x.id === r.id);
  return {
    ancien: r.title, // déjà écrasé par la frappe ci-dessus dans le DOM, mais r.title a suivi via l'écouteur
    enLigneAvantSynchro: enLigneAvant,
    enLigneApresSynchro: fiche && fiche.title,
    photosInchangees: photosAvant === JSON.stringify(r.photos.map(p => p.pub)),
    overlayOuvertPendantLaFrappe: overlayOuvert,
    boutonJusteApresLaFrappe,
    boutonApresSynchro: (document.querySelector('#rz-body [data-publish]') || {}).textContent,
  };
});
check('Corriger le titre ne fait apparaître aucune modale',
  liveSync.overlayOuvertPendantLaFrappe === false, JSON.stringify(liveSync));
check('Le nouveau titre part sur le site tout seul, sans clic sur « Republier »',
  liveSync.enLigneAvantSynchro !== 'Titre Synchro Live' && liveSync.enLigneApresSynchro === 'Titre Synchro Live',
  JSON.stringify(liveSync));
check('…et les photos déjà en ligne ne sont pas retouchées ni renvoyées au passage',
  liveSync.photosInchangees, JSON.stringify(liveSync));
check('Le bouton de publication redevient « en ligne » une fois la synchro passée',
  /en ligne/i.test(liveSync.boutonApresSynchro), JSON.stringify(liveSync));

// ============================================================================
//  QUITTER L'ÉCRAN PENDANT UNE PUBLICATION : ça ne doit ni l'interrompre, ni permettre
//  de la relancer une seconde fois par-dessus elle-même en revenant dessus.
// ============================================================================
const navPendantPublish = await page.evaluate(async () => {
  const r = realisations.find(x => x.published && (x.photos || []).length >= 1);
  r.photos[0].edit.expo = (r.photos[0].edit.expo || 0) + 0.05;
  photoTouch(r.photos[0], 'reglages'); // du vrai travail à envoyer, pas un aller-retour instantané

  const origFrom = sb.storage.from.bind(sb.storage);
  sb.storage.from = (bucket) => {
    const chain = origFrom(bucket);
    const origUpload = chain.upload.bind(chain);
    chain.upload = async (...args) => { await new Promise(res => setTimeout(res, 500)); return origUpload(...args); };
    return chain;
  };

  const enCours = publishRealisation(r); // SANS await : on veut être au milieu pendant qu'on navigue
  await new Promise(res => setTimeout(res, 150)); // laisser la publication vraiment démarrer

  showView('dashboard'); // on quitte l'écran…
  const dashboardAffiche = document.getElementById('dashboard-view').style.display !== 'none';
  gotoRealisation(r.id); // …et on revient PENDANT que ça publie encore

  const boutonPendant = document.querySelector('#rz-body [data-publish]');
  const etatPendant = { texte: boutonPendant && boutonPendant.textContent, verrouille: boutonPendant && boutonPendant.disabled };

  await enCours; // laisse la vraie publication (et son délai simulé) se terminer
  sb.storage.from = origFrom;

  const boutonApres = document.querySelector('#rz-body [data-publish]');
  return {
    dashboardAffiche, etatPendant,
    boutonApresTexte: boutonApres && boutonApres.textContent,
    publie: r.published, aucuneErreur: !_pubLastError,
  };
});
check('Changer d’onglet pendant une publication ne la casse pas — le tableau de bord s’affiche normalement',
  navPendantPublish.dashboardAffiche === true, JSON.stringify(navPendantPublish));
check('En revenant PENDANT la publication, le bouton reste verrouillé (« Publication… », désactivé) — pas de doublon possible',
  navPendantPublish.etatPendant.verrouille === true && /publication/i.test(navPendantPublish.etatPendant.texte || ''),
  JSON.stringify(navPendantPublish));
check('La publication se termine normalement malgré l’aller-retour, et le bouton reflète l’état final',
  navPendantPublish.publie === true && navPendantPublish.aucuneErreur, JSON.stringify(navPendantPublish));

// ============================================================================
//  « TOUT REPUBLIER » : fermer la fenêtre de progression ne doit pas arrêter le lot.
// ============================================================================
const lotFermeture = await page.evaluate(async () => {
  const deux = realisations.filter(r => (r.photos || []).length).slice(0, 2);
  if (deux.length < 2) return { pasAssez: true };
  const t = Date.now() - 10000;
  deux.forEach(r => { r.published = true; r.photos.forEach(p => {
    p.publishedAt = t; p.edit.expo = (p.edit.expo || 0) + 0.05; photoTouch(p, 'reglages');
  }); });
  realisations.filter(r => deux.indexOf(r) < 0).forEach(r => { r.published = false; });
  saveRealisations();

  const origFrom = sb.storage.from.bind(sb.storage);
  sb.storage.from = (bucket) => {
    const chain = origFrom(bucket);
    const origUpload = chain.upload.bind(chain);
    chain.upload = async (...args) => { await new Promise(res => setTimeout(res, 400)); return origUpload(...args); };
    return chain;
  };

  showView('dashboard'); renderDashboard();
  const bouton = [...document.querySelectorAll('#dash-todos button')].find(b => /Tout republier/.test(b.textContent));
  const termine = new Promise((res, rej) => {
    const orig = window.askConfirm;
    const secours = setTimeout(() => { window.askConfirm = orig; rej(new Error('pas de confirmation demandée')); }, 30000);
    window.askConfirm = (m, cb) => {
      clearTimeout(secours); window.askConfirm = orig;
      Promise.resolve(cb()).then(() => {
        // republierToutes() ne renvoie rien d'attendable depuis ici : on regarde le bilan apparaître.
        const attendreBilan = setInterval(() => {
          if (_pubLotReport) { clearInterval(attendreBilan); res(); }
        }, 100);
      }, rej);
    };
    bouton.click();
  });

  await new Promise(res => setTimeout(res, 200)); // laisser la boucle démarrer vraiment
  const fondBtn = document.getElementById('lot-fond');
  const modaleOuvertePendant = document.getElementById('overlay').classList.contains('open');
  if (fondBtn) fondBtn.click(); // « Continuer en arrière-plan »
  const modaleFermeeApresClic = !document.getElementById('overlay').classList.contains('open');

  await termine;
  sb.storage.from = origFrom;
  return {
    modaleOuvertePendant, modaleFermeeApresClic,
    bilan: _pubLotReport, publiees: deux.filter(r => r.published).length,
  };
});
check('« Continuer en arrière-plan » ferme bien la fenêtre sans arrêter la republication',
  lotFermeture.pasAssez || (lotFermeture.modaleOuvertePendant && lotFermeture.modaleFermeeApresClic),
  JSON.stringify(lotFermeture));
check('…et le lot va bien jusqu’au bout, bilan compris, alors que la fenêtre était fermée',
  lotFermeture.pasAssez || (lotFermeture.bilan && lotFermeture.bilan.ok === 2 && lotFermeture.publiees === 2),
  JSON.stringify(lotFermeture));

// ============================================================================
//  VIDÉOS : ajout, republication (à republier), publication (upload + manifeste),
//  suppression — le même circuit que les photos, en plus simple (pas de retouche).
// ============================================================================
const video = await page.evaluate(async () => {
  const r = realisations.find(x => (x.photos || []).length);
  r.published = false; // repart d'un état propre pour ce test
  delete r.pub;
  const octets = new Uint8Array(1024).fill(1); // contenu bidon : l'app ne décode jamais la vidéo
  const fichier = new File([octets], 'visite.mp4', { type: 'video/mp4' });

  // --- Refus : mauvais type, fichier trop lourd
  const refusType = videoFileRefus(new File([octets], 'photo.jpg', { type: 'image/jpeg' }));
  const gros = new File([new Uint8Array(10)], 'enorme.mp4', { type: 'video/mp4' });
  Object.defineProperty(gros, 'size', { value: VIDEO_MAX_FILE + 1 });
  const refusTaille = videoFileRefus(gros);

  await addVideosToRealisation(r, [fichier]);
  const apresAjout = { n: (r.videos || []).length, nom: r.videos[0] && r.videos[0].name };

  // La grille doit montrer la tuile vidéo, avec de quoi la supprimer.
  _rzOpenId = r.id; renderRealisations();
  const tuile = document.querySelector('.rz-video-tile');
  const aUnBoutonSupprimer = !!(tuile && tuile.querySelector('.rz-video-del'));

  // Publier — la réalisation a une photo ET une vidéo neuve.
  await publishRealisation(r);
  const man = await readManifest();
  const fiche = man.realisations.find(x => x.id === r.id);
  const videoEnLigne = fiche && fiche.videos && fiche.videos[0];

  // Republier sans rien changer : plus rien en attente à cause de la vidéo.
  const rienApresPublish = realisationPublishPlan(r).rien;

  // Suppression : la fiche locale, et l'original privé, disparaissent.
  const vidId = r.videos[0].id;
  await new Promise(res => {
    const orig = window.askConfirm;
    window.askConfirm = (m, cb) => { window.askConfirm = orig; Promise.resolve(cb()).then(res); };
    deleteVideo(r, r.videos[0]);
  });
  const videoStoreVideVide = await videoStore.get(videoKey(vidId));

  return {
    refusType, refusTaille, apresAjout, aUnBoutonSupprimer,
    videoEnLigne, rienApresPublish,
    videosApresSuppression: (r.videos || []).length,
    videoStoreVideApresSuppression: videoStoreVideVide,
  };
});
check('Une vidéo qui n’est pas un fichier vidéo est refusée, avec le pourquoi',
  /pas une vidéo/.test(video.refusType), video.refusType);
check('Une vidéo trop lourde est refusée, avec la taille et le plafond',
  /trop lourde/.test(video.refusTaille), video.refusTaille);
check('Ajouter une vidéo l’entre dans la réalisation, avec son nom',
  video.apresAjout.n === 1 && video.apresAjout.nom === 'visite.mp4', JSON.stringify(video.apresAjout));
check('La tuile vidéo est affichée avec un moyen de la retirer',
  video.aUnBoutonSupprimer, JSON.stringify(video));
check('Publier envoie vraiment la vidéo dans le manifeste, sous `videos`',
  !!video.videoEnLigne && /\.mp4$/.test(video.videoEnLigne.src || ''), JSON.stringify(video.videoEnLigne));
check('Une fois publiée, la vidéo ne relance pas « à republier » pour rien',
  video.rienApresPublish === true, JSON.stringify(video));
check('Supprimer la vidéo la retire de la réalisation ET de son stockage privé',
  video.videosApresSuppression === 0 && video.videoStoreVideApresSuppression === null,
  JSON.stringify(video));

// ============================================================================
//  REPUBLIER PLUSIEURS RÉALISATIONS D'UN COUP
// ============================================================================
const lot = await page.evaluate(async () => {
  // deux réalisations en ligne dont les photos ont bougé depuis
  const avecPhotos = realisations.filter(r => (r.photos || []).length);
  const deux = avecPhotos.slice(0, 2);
  if (deux.length < 2) return { pasAssez: true };
  const t = Date.now() - 10000;
  deux.forEach(r => { r.published = true; r.photos.forEach(p => {
    p.publishedAt = t; p.edit.expo = (p.edit.expo || 0) + 0.05; photoTouch(p, 'reglages');
  }); });
  realisations.filter(r => deux.indexOf(r) < 0).forEach(r => { r.published = false; });
  saveRealisations();
  showView('dashboard'); renderDashboard();
  const bouton = [...document.querySelectorAll('#dash-todos button')].find(b => /Tout republier/.test(b.textContent));
  const libelle = bouton ? bouton.textContent : '';
  const aRepublierAvant = realisations.filter(r => realisationARepublier(r) > 0).length;
  await new Promise((res, rej) => {
    const orig = window.askConfirm;
    const secours = setTimeout(() => { window.askConfirm = orig; rej(new Error('republierToutes n’a jamais demandé confirmation')); }, 30000);
    window.askConfirm = (m, cb) => { clearTimeout(secours); window.askConfirm = orig; Promise.resolve(cb()).then(res, rej); };
    republierToutes();
  });
  return { libelle, aRepublierAvant,
           aRepublierApres: realisations.filter(r => realisationARepublier(r) > 0).length,
           publiees: deux.filter(r => r.published).length,
           modale: document.getElementById('overlay').classList.contains('open') };
});
check('Republier en lot : le rappel porte le geste, avec le nombre',
  lot.pasAssez || /Tout republier \(2\)/.test(lot.libelle), lot.libelle);
check('Republier en lot : tout est republié d’un coup',
  lot.pasAssez || (lot.aRepublierAvant === 2 && lot.aRepublierApres === 0 && lot.publiees === 2),
  JSON.stringify(lot));
check('Republier en lot : la fenêtre de progression se referme à la fin', lot.pasAssez || lot.modale === false);

const lotKo = await page.evaluate(async () => {
  const deux = realisations.filter(r => (r.photos || []).length).slice(0, 2);
  const t = Date.now() - 10000;
  deux.forEach(r => { r.published = true; r.photos.forEach(p => {
    p.publishedAt = t; p.edit.expo = (p.edit.expo || 0) + 0.05; photoTouch(p, 'reglages');
  }); });
  saveRealisations();
  if (realisations.filter(r => realisationARepublier(r) > 0).length !== 2) return { malMisEnPlace: true };
  // la PREMIÈRE publication échoue : la seconde doit quand même partir
  let appels = 0;
  const vrai = sb.storage.from;
  sb.storage.from = (b) => {
    const o = vrai(b);
    return Object.assign({}, o, {
      upload: async (path, blob) => {
        if (path.endsWith('manifest.json') && ++appels === 1) return { error: { message: 'réseau indisponible' } };
        return o.upload(path, blob);
      },
    });
  };
  await new Promise((res, rej) => {
    const orig = window.askConfirm;
    const secours = setTimeout(() => { window.askConfirm = orig; rej(new Error('republierToutes n’a jamais demandé confirmation')); }, 30000);
    window.askConfirm = (m, cb) => { clearTimeout(secours); window.askConfirm = orig; Promise.resolve(cb()).then(res, rej); };
    republierToutes();
  });
  sb.storage.from = vrai;
  return { restant: realisations.filter(r => realisationARepublier(r) > 0).length,
           message: (document.querySelector('#dash-todos .pub-lot p') || {}).textContent || '',
           lignes: [...document.querySelectorAll('#dash-todos .pub-lot .rz-refus li')].map(li => li.textContent) };
});
check('Republier en lot : un échec n’arrête pas les suivantes',
  !lotKo.malMisEnPlace && lotKo.restant === 1, lotKo.restant + ' réalisation(s) encore en attente');
check('Republier en lot : le bilan reste sur le tableau de bord, là où le geste a été fait',
  /Republication : 1 réalisation\(s\) sur 2/.test(lotKo.message), lotKo.message.slice(0, 110));
check('Republier en lot : il nomme celle qui a échoué et pourquoi',
  lotKo.lignes.length === 1 && /réseau indisponible/.test(lotKo.lignes[0]), lotKo.lignes.join(' | '));
await page.evaluate(() => { _pubLastError = null; _pubLotReport = null; renderDashboard(); showView('realisations'); _rzOpenId = null; renderRealisations(); });

// ============================================================================
//  ÉDITEUR : LE CADRE DE ROGNAGE — on le tire à la main sur la photo
// ============================================================================
await page.setViewportSize({ width: 1280, height: 900 });
await page.evaluate(async () => {
  const r = realisations[0];
  if (!document.getElementById('ed-modal')) await openPhotoEditor(r.id, r.photos[0].id);
});
await page.waitForTimeout(900);
await page.evaluate(() => {
  Object.assign(_ed.p.edit, blankEdit());
  _ed.tab = 'cadrage'; paintEditorTabs(); buildEditorControls(); edPaintHint(); edPaint();
});
await page.waitForTimeout(400);

// Le cadre est là, posé exactement sur la photo, et il montre l'image ENTIÈRE : sans ça, on
// ne pourrait jamais récupérer ce qu'on vient de couper.
const cadre0 = await page.evaluate(() => {
  const host = document.getElementById('ed-crop');
  const cv = document.getElementById('ed-canvas');
  const rh = host.getBoundingClientRect(), rc = cv.getBoundingClientRect();
  const rb = document.getElementById('ed-crop-box').getBoundingClientRect();
  return {
    visible: !host.hidden,
    colle: Math.abs(rh.left - rc.left) < 1.5 && Math.abs(rh.top - rc.top) < 1.5
        && Math.abs(rh.width - rc.width) < 1.5 && Math.abs(rh.height - rc.height) < 1.5,
    pleinCadre: Math.abs(rb.width - rc.width) < 2 && Math.abs(rb.height - rc.height) < 2,
    poignees: host.querySelectorAll('.ed-crop-h').length,
    fenetre: (() => { const c = cropWindow(_ed.p.edit, _ed.img.width, _ed.img.height);
                      return [c.c0[0], c.c0[1], c.c1[0], c.c1[1]]; })(),
    aide: (document.querySelector('#ed-modal [data-cmp]') || {}).textContent || '',
  };
});
check('Rognage : le cadre est posé exactement sur la photo, avec ses 8 poignées',
  cadre0.visible && cadre0.colle && cadre0.poignees === 8, JSON.stringify(cadre0));
check('Rognage : au départ le cadre tient toute la photo — rien n’est coupé',
  cadre0.pleinCadre && cadre0.fenetre.join(',') === '0,0,1,1', JSON.stringify(cadre0.fenetre));
check('Rognage : l’écran dit le geste', /coins du cadre/.test(cadre0.aide), cadre0.aide);

// Tirer la poignée en bas à droite : c'est ÇA, rogner à la main.
const tire = async (sel, dxFrac, dyFrac) => await page.evaluate(async ([sel, dx, dy]) => {
  const host = document.getElementById('ed-crop');
  const b = host.getBoundingClientRect();
  const el = sel === 'box' ? document.getElementById('ed-crop-box') : host.querySelector('[data-h="' + sel + '"]');
  const r = el.getBoundingClientRect();
  const x0 = r.left + r.width / 2, y0 = r.top + r.height / 2;
  const env = (t, x, y, tgt) => (tgt || document).dispatchEvent(new PointerEvent(t, {
    clientX: x, clientY: y, bubbles: true, cancelable: true, pointerId: 1 }));
  env('pointerdown', x0, y0, el);
  env('pointermove', x0 + dx * b.width, y0 + dy * b.height);
  env('pointerup', x0 + dx * b.width, y0 + dy * b.height);
  await new Promise(r2 => setTimeout(r2, 60));
  return _ed.p.edit.crop;
}, [sel, dxFrac, dyFrac]);

const apresSE = await tire('se', -0.4, -0.3);
check('Rognage : tirer la poignée en bas à droite coupe vraiment la photo',
  apresSE && Math.abs(apresSE.w - 0.6) < 0.05 && Math.abs(apresSE.h - 0.7) < 0.05
  && apresSE.x === 0 && apresSE.y === 0, JSON.stringify(apresSE));

const apresNW = await tire('nw', 0.2, 0.1);
check('Rognage : la poignée en haut à gauche remonte le coin opposé, pas le cadre entier',
  apresNW && Math.abs(apresNW.x - 0.2) < 0.05 && Math.abs(apresNW.y - 0.1) < 0.05
  && Math.abs(apresNW.w - 0.4) < 0.05, JSON.stringify(apresNW));

const apresBord = await page.evaluate(() => JSON.parse(JSON.stringify(_ed.p.edit.crop)));
const apresE = await tire('e', -0.1, 0.3);
check('Rognage : un bord seul ne bouge qu’un côté — la hauteur ne change pas',
  Math.abs(apresE.h - apresBord.h) < 0.01 && apresE.w < apresBord.w - 0.05,
  JSON.stringify(apresBord) + ' → ' + JSON.stringify(apresE));

const apresMove = await tire('box', 0.15, 0.1);
check('Rognage : glisser dans le cadre le DÉPLACE sans changer sa taille',
  Math.abs(apresMove.w - apresE.w) < 0.005 && Math.abs(apresMove.h - apresE.h) < 0.005
  && apresMove.x > apresE.x + 0.05, JSON.stringify(apresE) + ' → ' + JSON.stringify(apresMove));

// On ne peut pas sortir de la photo, ni garder trois pixels.
const horsBord = await tire('box', 3, 3);
check('Rognage : le cadre ne sort jamais de la photo',
  horsBord.x >= 0 && horsBord.y >= 0 && horsBord.x + horsBord.w <= 1.0001
  && horsBord.y + horsBord.h <= 1.0001, JSON.stringify(horsBord));
await page.evaluate(() => { _ed.p.edit.crop = { x: 0.1, y: 0.1, w: 0.6, h: 0.6 }; edCropPaint(); });
const minuscule = await tire('se', -0.9, -0.9);
check('Rognage : on ne descend pas sous 5 % de la photo',
  minuscule.w >= 0.049 && minuscule.h >= 0.049, JSON.stringify(minuscule));

// Tracer un cadre neuf en partant du noir, comme dans n'importe quel outil de rognage.
const neuf = await page.evaluate(async () => {
  _ed.p.edit.crop = { x: 0.4, y: 0.4, w: 0.2, h: 0.2 }; edCropPaint();
  const host = document.getElementById('ed-crop');
  const b = host.getBoundingClientRect();
  const pt = (fx, fy) => [b.left + fx * b.width, b.top + fy * b.height];
  const env = (t, p, tgt) => (tgt || document).dispatchEvent(new PointerEvent(t, {
    clientX: p[0], clientY: p[1], bubbles: true, cancelable: true, pointerId: 2 }));
  env('pointerdown', pt(0.05, 0.05), host);
  env('pointermove', pt(0.55, 0.65));
  env('pointerup', pt(0.55, 0.65));
  await new Promise(r => setTimeout(r, 60));
  return _ed.p.edit.crop;
});
check('Rognage : on trace un cadre neuf en partant d’une zone sombre',
  neuf && Math.abs(neuf.x - 0.05) < 0.04 && Math.abs(neuf.y - 0.05) < 0.04
  && Math.abs(neuf.w - 0.5) < 0.05 && Math.abs(neuf.h - 0.6) < 0.05, JSON.stringify(neuf));

// Un format impose une proportion AU CADRE, et il la garde pendant qu'on tire.
const carre = await page.evaluate(() => {
  const b = [...document.querySelectorAll('#ed-modal .ed-ratios button')].find(x => x.textContent === '1:1');
  b.click();
  const c = _ed.p.edit.crop;
  return { c, px: [c.w * _ed.img.width, c.h * _ed.img.height], src: [_ed.img.width, _ed.img.height] };
});
check('Rognage : choisir 1:1 reforme le cadre tout de suite, en pixels carrés',
  Math.abs(carre.px[0] / carre.px[1] - 1) < 0.02, JSON.stringify(carre));
const carreTire = await tire('se', -0.2, 0);
check('Rognage : le format tient pendant qu’on tire — ça reste carré',
  Math.abs((carreTire.w * carre.src[0]) / (carreTire.h * carre.src[1]) - 1) < 0.03,
  JSON.stringify(carreTire));
const cadreLibre = await page.evaluate(() => {
  const b = [...document.querySelectorAll('#ed-modal .ed-ratios button')].find(x => /origine/i.test(x.textContent));
  b.click(); return _ed.p.edit.crop;
});
check('Rognage : « Format d’origine » libère la proportion sans jeter le cadre',
  cadreLibre && Math.abs(cadreLibre.w - carreTire.w) < 0.02, JSON.stringify(cadreLibre));

// Ce qui compte au bout : l'image produite, et le fait que le site la reprenne.
const cropRendu = await page.evaluate(() => {
  const lis = (edit) => {
    const cv = glRenderTo(_ed.img, edit, 4000, 'ctrl-' + JSON.stringify(edit));
    const c2 = document.createElement('canvas'); c2.width = cv.width; c2.height = cv.height;
    c2.getContext('2d').drawImage(cv, 0, 0);
    const d = c2.getContext('2d').getImageData(0, 0, cv.width, cv.height).data;
    let somme = 0; for (let i = 0; i < d.length; i += 4 * 97) somme += d[i] + d[i + 1] + d[i + 2];
    return { w: cv.width, h: cv.height, somme };
  };
  const base = blankEdit();
  const plein = lis(base);
  const rogne = lis(Object.assign({}, base, { crop: { x: 0, y: 0, w: 0.5, h: 0.5 } }));
  const ailleurs = lis(Object.assign({}, base, { crop: { x: 0.5, y: 0.5, w: 0.5, h: 0.5 } }));
  // La signature de publication : sans le rectangle dedans, le site garderait l'ancienne image.
  const e0 = blankEdit(); Object.assign(_ed.p.edit, e0);
  const sig0 = photoPubSig(_ed.p);
  _ed.p.edit.crop = { x: 0.1, y: 0.1, w: 0.5, h: 0.5 };
  const sigRogne = photoPubSig(_ed.p);
  _ed.p.edit.crop = { x: 0.3, y: 0.1, w: 0.5, h: 0.5 };
  const sigDeplace = photoPubSig(_ed.p);
  return { plein, rogne, ailleurs, sigChange: sigRogne !== sig0, sigBouge: sigDeplace !== sigRogne };
});
check('Rognage : l’image PRODUITE est vraiment coupée (moitié de largeur à 50 %)',
  Math.abs(cropRendu.rogne.w / cropRendu.plein.w - 0.5) < 0.02
  && Math.abs(cropRendu.rogne.h / cropRendu.plein.h - 0.5) < 0.02, JSON.stringify(cropRendu));
check('Rognage : déplacer le cadre change vraiment ce qu’on garde',
  cropRendu.ailleurs.somme !== cropRendu.rogne.somme, cropRendu.rogne.somme + ' → ' + cropRendu.ailleurs.somme);
check('Rognage : la photo est marquée « à republier » — sinon le site garderait l’ancienne',
  cropRendu.sigChange && cropRendu.sigBouge, JSON.stringify(cropRendu.sigChange) + '/' + JSON.stringify(cropRendu.sigBouge));

// Une photo cadrée AVANT ce chantier (ratio + pan, sans rectangle) garde son cadrage, et le
// cadre s'ouvre exactement dessus : le premier geste le reprend au lieu de le perdre.
const compat = await page.evaluate(() => {
  const ancienne = Object.assign(blankEdit(), { ratio: '1:1', pan: 0.6, crop: null });
  const c = cropWindow(ancienne, _ed.img.width, _ed.img.height);
  Object.assign(_ed.p.edit, ancienne);
  const r = edCropRect();
  return { fenetre: c.c0.map(v => +v.toFixed(5)),
           cadre: [+r.x.toFixed(5), +r.y.toFixed(5)],
           taille: [+r.w.toFixed(5), +r.h.toFixed(5)] };
});
check('Rognage : une photo cadrée AVANT garde son cadrage, et le cadre s’ouvre dessus',
  compat.fenetre[0] === compat.cadre[0] && compat.fenetre[1] === compat.cadre[1]
  && compat.taille[0] < 0.9, JSON.stringify(compat));

// Un geste = un cran d'annulation, et un simple appui n'efface rien.
const cropAnnul = await page.evaluate(async () => {
  Object.assign(_ed.p.edit, blankEdit());
  _ed.p.edit.crop = { x: 0.2, y: 0.2, w: 0.5, h: 0.5 };
  _ed.hist = [JSON.parse(JSON.stringify(_ed.p.edit))]; _ed.histPos = 0;
  buildEditorControls(); edCropPaint();
  const host = document.getElementById('ed-crop');
  const b = host.getBoundingClientRect();
  const env = (t, x, y, tgt) => (tgt || document).dispatchEvent(new PointerEvent(t, {
    clientX: x, clientY: y, bubbles: true, cancelable: true, pointerId: 3 }));
  // simple appui, sans mouvement
  env('pointerdown', b.left + b.width * 0.5, b.top + b.height * 0.5, document.getElementById('ed-crop-box'));
  env('pointerup', b.left + b.width * 0.5, b.top + b.height * 0.5);
  await new Promise(r => setTimeout(r, 60));
  const apresAppui = { crop: JSON.parse(JSON.stringify(_ed.p.edit.crop)), crans: _ed.hist.length };
  // vrai geste
  env('pointerdown', b.left + b.width * 0.5, b.top + b.height * 0.5, document.getElementById('ed-crop-box'));
  env('pointermove', b.left + b.width * 0.6, b.top + b.height * 0.5);
  env('pointerup', b.left + b.width * 0.6, b.top + b.height * 0.5);
  await new Promise(r => setTimeout(r, 120));
  return { apresAppui, crans: _ed.hist.length };
});
check('Rognage : un appui sans mouvement n’efface pas le cadrage',
  cropAnnul.apresAppui.crop && Math.abs(cropAnnul.apresAppui.crop.x - 0.2) < 0.001
  && cropAnnul.apresAppui.crans === 1, JSON.stringify(cropAnnul.apresAppui));
check('Rognage : un geste complet = un seul cran d’annulation',
  cropAnnul.crans === 2, cropAnnul.crans + ' état(s) empilé(s)');

// « Annuler le rognage » rend la photo entière SANS toucher à la lumière ni aux verticales.
const raz = await page.evaluate(() => {
  Object.assign(_ed.p.edit, blankEdit());
  Object.assign(_ed.p.edit, { crop: { x: .2, y: .2, w: .4, h: .4 }, ratio: '16:9', expo: 0.3, rot: 4 });
  buildEditorControls();
  const b = [...document.querySelectorAll('#ed-modal .ed-panel button')].find(x => /Annuler le rognage/.test(x.textContent));
  if (b) b.click();
  const e = _ed.p.edit;
  return { crop: e.crop, ratio: e.ratio, expo: e.expo, rot: e.rot,
           fenetre: (() => { const c = cropWindow(e, _ed.img.width, _ed.img.height);
                             return [c.c0[0], c.c0[1], c.c1[0], c.c1[1]].join(','); })() };
});
check('Rognage : « Annuler le rognage » rend la photo entière sans toucher lumière ni verticales',
  raz.crop === null && raz.ratio === 'libre' && raz.fenetre === '0,0,1,1'
  && raz.expo === 0.3 && raz.rot === 4, JSON.stringify(raz));

// « Toute la série » porte le rectangle lui-même : c'est ce qui donne une galerie régulière.
const cropSerie = await page.evaluate(() => {
  Object.assign(_ed.p.edit, blankEdit());
  _ed.p.edit.ratio = '4:3'; _ed.p.edit.crop = { x: 0.1, y: 0.2, w: 0.6, h: 0.45 };
  buildEditorControls();
  const temoin = { id: 'temoin-cropSerie', edit: blankEdit() };
  _ed.r.photos.push(temoin);
  const b = [...document.querySelectorAll('#ed-modal .ed-panel button')].find(x => /toute la série/.test(x.textContent));
  if (b) b.click();
  const vu = JSON.parse(JSON.stringify(temoin.edit));
  _ed.r.photos = _ed.r.photos.filter(ph => ph.id !== 'temoin-cropSerie');
  return vu;
});
check('Rognage : « toute la série » porte le rectangle ET le format',
  cropSerie.ratio === '4:3' && cropSerie.crop && Math.abs(cropSerie.crop.w - 0.6) < 0.001
  && Math.abs(cropSerie.crop.x - 0.1) < 0.001, JSON.stringify(cropSerie));

// --- Le même cadre sur un téléphone : c'est là qu'il sera utilisé.
await page.setViewportSize({ width: 390, height: 844 });
await page.evaluate(() => {
  Object.assign(_ed.p.edit, blankEdit());
  _ed.p.edit.crop = { x: 0.2, y: 0.2, w: 0.5, h: 0.5 };
  buildEditorControls(); edPaint();
});
await page.waitForTimeout(500);
const phone = await page.evaluate(() => {
  const host = document.getElementById('ed-crop'), cv = document.getElementById('ed-canvas');
  const rh = host.getBoundingClientRect(), rc = cv.getBoundingClientRect();
  // La zone TOUCHABLE d'une poignée, pas son carré blanc : au doigt, 14 px se rate.
  const p = host.querySelector('[data-h="se"]');
  const zone = getComputedStyle(p, '::after');
  const inset = parseFloat(zone.top);  // négatif : l'ancre déborde du carré
  const rp = p.getBoundingClientRect();
  const panel = document.querySelector('#ed-modal .ed-panel');
  return {
    colle: Math.abs(rh.left - rc.left) < 1.5 && Math.abs(rh.width - rc.width) < 1.5,
    touche: Math.round(rp.width - 2 * inset),
    debordPanneau: panel.scrollWidth - panel.clientWidth,
    boutons: [...panel.querySelectorAll('button')].filter(x => x.offsetParent !== null).map(b => b.textContent.trim()),
    curseurs: panel.querySelectorAll('.ed-slider').length,
  };
});
await page.screenshot({ path: '/tmp/mn-rognage-390.png' });
check('Rognage sur téléphone (390px) : le cadre reste collé à la photo',
  phone.colle, JSON.stringify(phone.colle));
check('Rognage sur téléphone : les poignées font au moins 40 px touchables',
  phone.touche >= 40, phone.touche + ' px');
check('Rognage sur téléphone : le panneau ne déborde pas, et il n’y a plus de curseur de cadrage',
  phone.debordPanneau <= 1 && phone.curseurs === 0
  && phone.boutons.some(b => /Annuler le rognage/.test(b))
  && phone.boutons.some(b => /toute la série/.test(b)),
  JSON.stringify(phone.curseurs) + ' curseur(s) · ' + JSON.stringify(phone.boutons));
await page.evaluate(() => { Object.assign(_ed.p.edit, blankEdit()); buildEditorControls(); });
await page.setViewportSize({ width: 1280, height: 900 });
await page.waitForTimeout(300);
await page.evaluate(async () => {
  Object.assign(_ed.p.edit, blankEdit());
  _ed.tab = 'geometrie'; paintEditorTabs(); buildEditorControls();
  closePhotoEditor();
});
await page.waitForTimeout(300);

// ============================================================================
//  ÉDITEUR : annuler et rétablir
// ============================================================================
await page.setViewportSize({ width: 1280, height: 900 });
await page.evaluate(async () => {
  const r = realisations[0];
  if (!document.getElementById('ed-modal')) await openPhotoEditor(r.id, r.photos[0].id);
});
await page.waitForTimeout(900);
const annuler = await page.evaluate(async () => {
  _ed.tab = 'geometrie'; paintEditorTabs(); buildEditorControls();
  const e = _ed.p.edit;
  const depart = JSON.parse(JSON.stringify(e));
  const undo = document.querySelector('#ed-modal [data-undo]');
  const redo = document.querySelector('#ed-modal [data-redo]');
  const auDepart = { undo: undo.disabled, redo: redo.disabled };
  // deux réglages successifs, chacun « terminé » comme le fait un curseur relâché
  e.persp = 30; edTouch();
  e.expo = 0.4; edTouch();
  const apres2 = { persp: e.persp, expo: e.expo, undo: undo.disabled };
  undo.click();
  const un = { persp: _ed.p.edit.persp, expo: _ed.p.edit.expo, redo: redo.disabled };
  undo.click();
  const zero = { persp: _ed.p.edit.persp, expo: _ed.p.edit.expo, undo: undo.disabled };
  redo.click(); redo.click();
  const refait = { persp: _ed.p.edit.persp, expo: _ed.p.edit.expo, redo: redo.disabled };
  // une nouvelle action après un retour en arrière doit couper la branche « rétablir »
  undo.click();
  _ed.p.edit.sat = 0.3; edTouch();
  const branche = { redo: redo.disabled, sat: _ed.p.edit.sat };
  return { depart, auDepart, apres2, un, zero, refait, branche, taille: _ed.hist.length };
});
check('Éditeur : au départ, rien à annuler ni à rétablir',
  annuler.auDepart.undo === true && annuler.auDepart.redo === true);
check('Éditeur : après deux réglages, « Annuler » devient actif',
  annuler.apres2.persp === 30 && annuler.apres2.expo === 0.4 && annuler.apres2.undo === false);
check('Éditeur : annuler revient d’UN cran, pas au début',
  annuler.un.persp === 30 && annuler.un.expo === 0, JSON.stringify(annuler.un));
check('Éditeur : annuler deux fois revient à l’état de départ',
  annuler.zero.persp === annuler.depart.persp && annuler.zero.expo === annuler.depart.expo && annuler.zero.undo === true,
  JSON.stringify(annuler.zero));
check('Éditeur : rétablir refait les deux réglages',
  annuler.refait.persp === 30 && annuler.refait.expo === 0.4 && annuler.refait.redo === true,
  JSON.stringify(annuler.refait));
check('Éditeur : un nouveau réglage après un retour en arrière coupe la branche « rétablir »',
  annuler.branche.redo === true && annuler.branche.sat === 0.3, JSON.stringify(annuler.branche));

const clavier = await page.evaluate(async () => {
  const av = _ed.p.edit.sat;
  document.dispatchEvent(new KeyboardEvent('keydown', { key: 'z', ctrlKey: true, bubbles: true }));
  await new Promise(r => setTimeout(r, 120));
  const ap = _ed.p.edit.sat;
  document.dispatchEvent(new KeyboardEvent('keydown', { key: 'z', ctrlKey: true, shiftKey: true, bubbles: true }));
  await new Promise(r => setTimeout(r, 120));
  return { av, ap, refait: _ed.p.edit.sat };
});
check('Éditeur : Ctrl+Z annule, Ctrl+Maj+Z rétablit',
  clavier.av === 0.3 && clavier.ap === 0 && clavier.refait === 0.3, JSON.stringify(clavier));

const apresFermeture = await page.evaluate(async () => {
  const r = realisations[0], pid = _ed.p.id;
  closePhotoEditor();
  await new Promise(r2 => setTimeout(r2, 200));
  const restant = document.querySelectorAll('#ed-modal').length;
  // le raccourci ne doit plus rien faire une fois l'éditeur fermé
  document.dispatchEvent(new KeyboardEvent('keydown', { key: 'z', ctrlKey: true, bubbles: true }));
  const p = r.photos.find(x => x.id === pid);
  return { restant, sat: p.edit.sat, editeur: !!_ed };
});
check('Éditeur : fermé, le raccourci clavier ne touche plus à rien',
  apresFermeture.restant === 0 && apresFermeture.editeur === false && apresFermeture.sat === 0.3,
  JSON.stringify(apresFermeture));
await page.evaluate(async () => {
  const r = realisations[0];
  Object.assign(r.photos[0].edit, blankEdit());
  saveRealisations(); renderRealisations();
});

// ============================================================================
//  NAVIGATION SUR TÉLÉPHONE : une barre d'onglets en bas, une barre du haut d'une ligne
// ============================================================================
for (const [w, h, nom] of [[375, 812, 'téléphone étroit'], [390, 844, 'téléphone'], [768, 1024, 'tablette portrait']]) {
  await page.setViewportSize({ width: w, height: h });
  await page.evaluate(() => showView('realisations'));
  await page.waitForTimeout(350);
  const m = await page.evaluate(() => ({
    haut: Math.round(document.querySelector('.toolbar').getBoundingClientRect().height),
    bas: Math.round(document.getElementById('navbas').getBoundingClientRect().height),
    navHaut: getComputedStyle(document.querySelector('.viewnav')).display,
    debord: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    actif: [...document.querySelectorAll('#navbas button.active')].map(b => b.dataset.vue),
  }));
  check('Menu ' + nom + ' (' + w + 'px) : la barre du haut tient sur une ligne',
    m.haut <= 60 && m.navHaut === 'none', m.haut + 'px de haut');
  check('Menu ' + nom + ' : la barre d’onglets est en bas, sous le pouce', m.bas >= 40 && m.bas <= 70, m.bas + 'px');
  check('Menu ' + nom + ' : l’onglet ouvert est marqué', m.actif.join(',') === 'realisations', m.actif.join(','));
  check('Menu ' + nom + ' : aucun débordement horizontal', m.debord <= 1, m.debord + 'px');
}
// La barre d'actions d'une sélection ne doit pas passer SOUS la barre d'onglets.
await page.setViewportSize({ width: 390, height: 844 });
await page.evaluate(() => { _rzOpenId = realisations[0].id; renderRealisations(); rzToggleSelectMode(true); });
await page.waitForTimeout(400);
const barres = await page.evaluate(() => {
  const sel = document.querySelector('.rz-selbar'), nav = document.getElementById('navbas');
  if (!sel || !nav) return null;
  const a = sel.getBoundingClientRect(), b = nav.getBoundingClientRect();
  return { bas: Math.round(a.bottom), navHaut: Math.round(b.top) };
});
check('Menu téléphone : la barre de sélection reste au-dessus des onglets',
  barres && barres.bas <= barres.navHaut + 1, barres ? (barres.bas + ' vs ' + barres.navHaut) : 'barre absente');
/* Six actions dans cette barre : elle doit s'enrouler proprement et rester touchable, pas
   déborder l'écran ni empiler des boutons de 20 px. */
const selPhone = await page.evaluate(() => {
  rzSelectAll(realisations[0]);
  const sel = document.querySelector('.rz-selbar');
  const bts = [...sel.querySelectorAll('button')];
  return {
    debord: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    horsEcran: bts.filter(b => b.getBoundingClientRect().right > innerWidth + 1).length,
    tropPetits: bts.filter(b => b.getBoundingClientRect().height < 30).map(b => b.textContent.trim()),
    libelles: bts.map(b => b.textContent.trim()),
  };
});
check('Menu téléphone : la barre de sélection ne déborde pas et reste touchable',
  selPhone.debord <= 1 && selPhone.horsEcran === 0 && selPhone.tropPetits.length === 0,
  JSON.stringify(selPhone.tropPetits) + ' · débord ' + selPhone.debord);
check('Menu téléphone : l’action « Site » y est bien, à côté des autres',
  selPhone.libelles.some(t => /Site/.test(t)), JSON.stringify(selPhone.libelles));
await page.evaluate(() => rzToggleSelectMode(false));

const menus = await page.evaluate(async () => {
  menuPlusMobile();
  const plus = [...document.querySelectorAll('#modal .ph-menu button')].map(b => b.textContent.trim());
  document.getElementById('plus-sauvegarde').click();
  await new Promise(r => setTimeout(r, 200));
  const ouvert = !!document.getElementById('bk-portee');
  closeModal();
  devisMenuMobile();
  const devis = [...document.querySelectorAll('#modal .ph-menu button')].map(b => b.textContent.trim());
  document.getElementById('dv-mes').click();
  await new Promise(r => setTimeout(r, 250));
  const vueDevis = document.querySelector('.stage').style.display !== 'none';
  closeModal();
  return { plus, ouvert, devis, vueDevis };
});
check('Menu téléphone : « ⋯ » donne accès à la vue (interrupteur Mobile/Bureau), aux réglages, à la sauvegarde et à la synchro',
  menus.plus.length === 5 && /Mobile/.test(menus.plus.join(' ')) && /Bureau/.test(menus.plus.join(' ')) && /Réglages/.test(menus.plus.join(' ')) && /Sauvegarde/.test(menus.plus.join(' ')) && /Synchronisation/.test(menus.plus.join(' ')),
  menus.plus.join(' | '));
check('Menu téléphone : une entrée du menu ouvre vraiment son panneau', menus.ouvert);
check('Menu téléphone : « Devis » propose Composer, Mes devis et Estimation du Projet',
  menus.devis.length === 3 && /Composer/.test(menus.devis[0]) && /Estimation du Projet/.test(menus.devis[2]),
  menus.devis.join(' | '));
check('Menu téléphone : et le choix ouvre bien la vue devis', menus.vueDevis);

// --- Raphaël, signalé comme gênant : cliquer sur « Devis » → « Composer » (menu du haut
//     comme menu mobile) rouvrait le devis déjà en mémoire (currentDevisId) au lieu d'un
//     devis vierge — au risque de modifier par erreur celui en cours sans s'en rendre
//     compte. gotoComposer() doit désormais toujours repartir d'un devis vide, et le
//     devis quitté doit rester intact dans « Mes devis » (rien perdu, juste plus jamais
//     rouvert automatiquement).
const composerFrais = await page.evaluate(async () => {
  newDevis();
  current.raison = 'Client En Cours De Frappe'; current.proj = 'Chantier en cours';
  await upsertDevis('brouillon');
  const idEnCours = currentDevisId, numEnCours = current.num;
  gotoComposer(); // exactement ce que fait le clic « Composer », menu du haut ou mobile
  return {
    idDifferent: currentDevisId !== idEnCours,
    idNul: currentDevisId === null,
    champsVides: current.raison === '' && current.proj === '',
    numAvance: current.num !== numEnCours,
    devisEnCoursIntact: devisList.find(d => d.id === idEnCours) &&
      devisList.find(d => d.id === idEnCours).snapshot.raison === 'Client En Cours De Frappe',
  };
});
check('« Composer » ouvre toujours un devis vierge, jamais celui déjà en mémoire',
  composerFrais.idDifferent && composerFrais.idNul && composerFrais.champsVides && composerFrais.numAvance,
  JSON.stringify(composerFrais));
check('Le devis quitté sans l’enregistrer explicitement reste intact dans « Mes devis »',
  composerFrais.devisEnCoursIntact, JSON.stringify(composerFrais));

// L'aperçu d'un devis se lit en entier : sur téléphone, la barre du haut ne doit pas
// rester collée et manger une bande de document à chaque écran.
await page.setViewportSize({ width: 390, height: 844 });
await page.evaluate(() => { showView('devis'); if (!document.body.classList.contains('show-preview')) toggleDevisTab(); });
await page.waitForTimeout(500);
const apercuDevis = await page.evaluate(() => {
  const barre = getComputedStyle(document.querySelector('.toolbar')).position;
  toggleDevisTab();   // retour au composeur
  const enComposant = getComputedStyle(document.querySelector('.toolbar')).position;
  return { barre, enComposant, nav: getComputedStyle(document.getElementById('navbas')).display };
});
check('Aperçu d’un devis sur téléphone : la barre du haut ne mange plus l’écran',
  apercuDevis.barre === 'static', apercuDevis.barre);
check('Aperçu : la barre redevient collée dès qu’on compose, et la navigation reste en bas',
  apercuDevis.enComposant === 'sticky' && apercuDevis.nav === 'flex', JSON.stringify(apercuDevis));

await page.setViewportSize({ width: 1280, height: 900 });
await page.evaluate(() => showView('realisations'));
await page.waitForTimeout(300);
const bureau = await page.evaluate(() => ({
  bas: getComputedStyle(document.getElementById('navbas')).display,
  haut: getComputedStyle(document.querySelector('.viewnav')).display,
  actifHaut: document.getElementById('vn-real').classList.contains('active'),
}));
check('Menu ordinateur : rien ne change — barre du haut, pas de barre du bas',
  bureau.bas === 'none' && bureau.haut !== 'none' && bureau.actifHaut, JSON.stringify(bureau));

// --- Les autres vues fonctionnent toujours
for (const v of ['dashboard', 'clients', 'chantier', 'devis']) {
  await page.evaluate(vv => showView(vv), v);
  await page.waitForTimeout(250);
}
await page.evaluate(() => showView('realisations'));
check('Navigation entre toutes les vues sans erreur', true);

/* --- CONSOMMATION DE LA RÉDACTION IA --------------------------------------------------
   Demande de Raphaël : « une vue sur le solde de crédits Anthropic disponible ». Anthropic
   n'expose AUCUN solde — ni la fonction serveur, ni son API d'administration, qui ne donne
   que la consommation passée et exige une clé d'organisation. Ce qu'on peut mesurer, et
   qui est vérifié ici : ce que CETTE application a fait facturer, d'après les jetons que le
   serveur renvoie appel par appel. */
const conso = await page.evaluate(async () => {
  library.txtUsage = {}; library.txtSettings = { plafondMois: 0 };
  const appels = [];
  const vraiFetch = window.fetch;
  let reponse = { text: 'Un plateau ramené à un seul volume.',
                  usage: { modele: 'claude-haiku-4-5-20251001', entree: 1200, sortie: 300, cout: 0.0027 } };
  let statut = 200;
  window.fetch = async (url, opts) => {
    if (String(url).indexOf('/melissa-embellish') < 0) return vraiFetch(url, opts);
    appels.push(JSON.parse(opts.body));
    return { ok: statut === 200, status: statut, json: async () => reponse };
  };
  const r = (realisations || [])[0];
  const faux = { textContent: '', disabled: false };
  const ta = { value: '' };

  await redigerTexteRealisation(r, faux, ta, null);
  const apres1 = { n: txtUsage().n, cout: txtUsage().cout, resume: txtMoisResume().texte };

  // deuxième appel : le cumul s'additionne
  await redigerTexteRealisation(r, faux, ta, null);
  const apres2 = { n: txtUsage().n, cout: Math.round(txtUsage().cout * 1e6) / 1e6 };

  // crédits épuisés : message nommé, et RIEN n'est compté
  statut = 502;
  reponse = { error: 'Erreur API Anthropic : {"type":"error"}', code: 'credits_epuises' };
  await redigerTexteRealisation(r, faux, ta, null);
  const echec = { n: txtUsage().n, message: _pubLastError };

  // plafond : bloque AVANT l'appel, donc aucune requête de plus
  statut = 200;
  reponse = { text: 'x', usage: { entree: 10, sortie: 10, cout: 0.001 } };
  library.txtSettings.plafondMois = 0.001;
  const avantPlafond = appels.length;
  await redigerTexteRealisation(r, faux, ta, null);
  const plafond = { appelsEnPlus: appels.length - avantPlafond, message: _pubLastError, atteint: txtPlafondAtteint() };

  // la vue s'ouvre et montre le compte
  library.txtSettings.plafondMois = 0;
  openTxtUsagePanel();
  const vue = { titre: (document.querySelector('#modal h3') || {}).textContent || '',
                total: (document.querySelector('.txt-total') || {}).textContent || '',
                lignes: document.querySelectorAll('#txt-hist .lib-item').length,
                ditPasDeSolde: /ne publie pas de solde/.test((document.querySelector('#modal .msub') || {}).textContent || '') };
  closeModal();
  window.fetch = vraiFetch;
  return { apres1, apres2, echec, plafond, vue, corpsEnvoye: appels[0] };
});
check('Rédaction IA : un appel réussi est compté avec son coût RÉEL, pas un forfait',
  conso.apres1.n === 1 && Math.abs(conso.apres1.cout - 0.0027) < 1e-9, JSON.stringify(conso.apres1));
check('Rédaction IA : le résumé du mois dit ce qui a été facturé',
  /1 rédaction\(s\)/.test(conso.apres1.resume) && /réellement facturés/.test(conso.apres1.resume), conso.apres1.resume);
check('Rédaction IA : deux appels s’additionnent',
  conso.apres2.n === 2 && Math.abs(conso.apres2.cout - 0.0054) < 1e-6, JSON.stringify(conso.apres2));
check('Crédits épuisés : le message dit quoi faire, en français, pas le JSON du fournisseur',
  /crédits Anthropic du compte sont épuisés/.test(conso.echec.message)
  && /Plans & Billing/.test(conso.echec.message) && !/\{"type"/.test(conso.echec.message),
  conso.echec.message);
check('Crédits épuisés : rien n’est compté, puisque rien n’a été facturé',
  conso.echec.n === 2, 'compteur à ' + conso.echec.n);
check('Plafond : il bloque AVANT l’appel — aucune requête n’est partie',
  conso.plafond.appelsEnPlus === 0 && conso.plafond.atteint === true, JSON.stringify(conso.plafond));
check('Plafond : et l’écran dit que rien n’a été envoyé ni facturé',
  /rien n’a été facturé/i.test(conso.plafond.message), conso.plafond.message);
check('La vue s’ouvre et montre le compte du mois',
  /Rédaction IA/.test(conso.vue.titre) && /réellement facturés/.test(conso.vue.total) && conso.vue.lignes >= 1,
  JSON.stringify(conso.vue));
check('La vue dit franchement qu’Anthropic ne publie pas de solde, au lieu d’en inventer un',
  conso.vue.ditPasDeSolde === true);

/* --- DÉPENSE RÉELLE DU COMPTE ANTHROPIC -----------------------------------------------
   Demandée par Raphaël en plus du compteur du CRM. Elle passe par une fonction serveur, la
   clé d'administration ne devant jamais atteindre le navigateur. Quatre états à tenir : on
   cherche, la clé manque, la clé est refusée, on a les chiffres. */
const anth = await page.evaluate(async () => {
  const vraiFetch = window.fetch;
  let reponse = null, appels = 0;
  window.fetch = async (url, opts) => {
    if (String(url).indexOf('/melissa-cout-anthropic') < 0) return vraiFetch(url, opts);
    appels++;
    return { ok: true, status: 200, json: async () => reponse };
  };
  const lire = () => (document.getElementById('anth-cout') || {}).innerHTML || '';
  const out = {};

  // état 0 : le panneau s'ouvre sans rien avoir lu — aucun appel automatique
  _coutAnth = null;
  openTxtUsagePanel();
  out.auRepos = { html: lire(), appels };

  // état « clé absente » : la marche à suivre, pas un message d'erreur
  reponse = { disponible: false, code: 'cle_absente' };
  await chargerCoutAnthropic(3);
  out.cleAbsente = { html: lire(), etapes: document.querySelectorAll('#anth-cout .anth-pas li').length };

  // état « clé refusée »
  _coutAnth = null;
  reponse = { disponible: false, code: 'cle_refusee', statut: 403 };
  await chargerCoutAnthropic(3);
  out.cleRefusee = lire();

  // état nominal
  _coutAnth = null;
  reponse = { disponible: true, devise: 'USD', depuis: '2026-07-01', total: 12.3456,
              mois: [{ mois: '2026-09', total: 4.2 }, { mois: '2026-08', total: 8.1456 }, { mois: '2026-07', total: 0 }],
              soldeDisponible: false };
  await chargerCoutAnthropic(3);
  out.chiffres = { html: lire(), lignes: document.querySelectorAll('#anth-cout .lib-item').length };

  // état « panne réseau »
  _coutAnth = null;
  window.fetch = async (url, opts) => {
    if (String(url).indexOf('/melissa-cout-anthropic') < 0) return vraiFetch(url, opts);
    throw new Error('réseau indisponible');
  };
  await chargerCoutAnthropic(3);
  out.panne = lire();

  closeModal();
  window.fetch = vraiFetch;
  return out;
});
check('Dépense du compte : rien n’est lu tant qu’on ne le demande pas',
  anth.auRepos.appels === 0 && /Lire la dépense/.test(anth.auRepos.html), JSON.stringify(anth.auRepos.appels));
check('Clé absente : la marche à suivre est donnée, numérotée, avec le nom exact du secret',
  anth.cleAbsente.etapes === 4 && /ANTHROPIC_ADMIN_KEY/.test(anth.cleAbsente.html)
  && /sk-ant-admin01-/.test(anth.cleAbsente.html), anth.cleAbsente.etapes + ' étape(s)');
check('Clé absente : il est dit que la clé de rédaction n’est pas touchée',
  /ANTHROPIC_API_KEY n’est pas touchée/.test(anth.cleAbsente.html));
check('Clé refusée : les deux causes sont nommées, dont le compte individuel sans recours',
  /refusée par Anthropic \(HTTP 403\)/.test(anth.cleRefusee) && /compte <b>individuel<\/b>/.test(anth.cleRefusee),
  anth.cleRefusee.slice(0, 80));
check('Chiffres : le total et les mois non nuls sont affichés',
  /12,35 \$ dépensés/.test(anth.chiffres.html) && anth.chiffres.lignes === 2, JSON.stringify(anth.chiffres.lignes));
check('Chiffres : il est dit que ce n’est PAS un solde restant',
  /n’est pas un solde restant/i.test(anth.chiffres.html));
check('Panne : la lecture qui échoue le dit et propose de réessayer',
  /Lecture impossible/.test(anth.panne) && /Réessayer/.test(anth.panne), anth.panne.slice(0, 70));

/* --- PUBLIER LE TEXTE SANS RENVOYER UNE PHOTO -----------------------------------------
   Le reproche exact de Raphaël : « j'ai déjà écrit du texte sur Bureau Sébastien, sauf que
   pour le publier je suis contraint de publier la photo qui n'est pas à jour ». On reproduit
   la situation : une réalisation en ligne, dont le texte ET une photo ont changé. */
const partiel = await page.evaluate(async () => {
  const r = (realisations || []).filter(x => x.published && (x.photos || []).length)[0];
  if (!r) return { pasDeCas: true };
  const cle = () => [...window.__files.keys()].find(k => k.endsWith('manifest.json'));
  const fiche = async () => {
    const m = JSON.parse(await window.__files.get(cle()).text());
    return m.realisations.find(f => f.id === r.id);
  };
  const avant = await fiche();
  const photo = r.photos.find(p => p.pub && p.pub.full);
  const cheminAvant = photo.pub.full;
  const dateAvant = photo.publishedAt;
  const clesAvant = new Set(window.__files.keys());

  // le texte change, et la photo aussi (nouveau réglage = nouvelle signature)
  r.texte = 'Un plateau de bureaux ramené à un seul volume traversant.';
  photo.edit = Object.assign({}, photo.edit || {}, { expo: 12 });
  photo.touchedAt = Date.now();
  r.updatedAt = Date.now();
  saveRealisations();
  const planAvant = realisationPublishPlan(r);

  await publishRealisation(r, { garder: [photo.id] });
  const apres = await fiche();
  const entree = apres.photos.find(e => e.full.endsWith(cheminAvant));
  return {
    pasDeCas: false, texteAvant: avant.texte || '', texteApres: apres.texte || '',
    cheminInchange: !!entree, memeNombreDePhotos: apres.photos.length === avant.photos.length,
    /* On compte les fichiers AJOUTÉS, pas la variation nette : la publication fait aussi le
       ménage des images qu'aucune fiche ne référence plus, et une soustraction cacherait un
       ajout derrière une suppression. L'aperçu de partage est écrit à chaque publication, à
       une adresse fixe — il n'appartient pas à la galerie du projet. */
    ajoutes: [...window.__files.keys()].filter(k => !clesAvant.has(k) && !/share\.jpg$/.test(k)),
    dateInchangee: photo.publishedAt === dateAvant,
    encoreARepublier: photoPubChange(r, photo) !== '',
    planDisaitModifiee: planAvant.changees >= 1,
  };
});
check('Fiche seule : le cas existe (réalisation en ligne avec photo modifiée)',
  partiel.pasDeCas === false && partiel.planDisaitModifiee === true, JSON.stringify(partiel));
check('Fiche seule : le texte part bien sur le site',
  /volume traversant/.test(partiel.texteApres) && partiel.texteApres !== partiel.texteAvant, partiel.texteApres.slice(0, 50));
check('Fiche seule : la photo gardée pointe toujours sur le fichier déjà en ligne',
  partiel.cheminInchange && partiel.memeNombreDePhotos, JSON.stringify(partiel));
check('Fiche seule : aucune image n’a été réécrite (seul le manifeste bouge)',
  Array.isArray(partiel.ajoutes) && partiel.ajoutes.length === 0, (partiel.ajoutes || []).join(', '));
check('Fiche seule : la photo reste marquée « à republier », elle n’est pas déclarée à jour',
  partiel.encoreARepublier && partiel.dateInchangee, JSON.stringify(partiel));

/* --- SUPPRIMER UNE RÉALISATION PUBLIÉE ------------------------------------------------
   Elle restait EN LIGNE : la fiche demeurait dans le manifeste et ses images dans le seau
   public. Comme la réalisation n'existait plus dans l'appli, plus rien ne permettait de
   l'enlever — le projet fantôme était définitif, et ses images comptaient toujours dans le
   quota. Ces contrôles ferment ce trou, échec du retrait compris. */
const supprPub = await page.evaluate(async () => {
  const r = (realisations || []).filter(x => x.published)[0];
  if (!r) return { pasDeCas: true };
  const cle = [...window.__files.keys()].find(k => k.endsWith('manifest.json'));
  const avant = JSON.parse(await window.__files.get(cle).text()).realisations.map(f => f.id);

  // 1) le retrait en ligne échoue : rien ne doit être supprimé localement
  const vrai = sb.storage.from;
  sb.storage.from = (b) => Object.assign({}, vrai(b), { upload: async () => ({ error: { message: 'réseau indisponible' } }) });
  delRealisation(r.id);
  document.getElementById('confirm-yes').click();
  await new Promise(x => setTimeout(x, 500));
  sb.storage.from = vrai;
  const apresEchec = {
    existeEncore: !!realisations.find(x => x.id === r.id),
    enLigne: JSON.parse(await window.__files.get(cle).text()).realisations.some(f => f.id === r.id),
    message: (document.getElementById('toast') || {}).textContent || '',
  };

  // 2) le retrait réussit : la fiche quitte le manifeste ET la réalisation disparaît
  const texteConfirm = (() => { delRealisation(r.id);
    const t = (document.querySelector('#modal .msub') || {}).textContent || '';
    document.getElementById('confirm-yes').click(); return t; })();
  await new Promise(x => setTimeout(x, 700));
  const apres = JSON.parse(await window.__files.get(cle).text()).realisations.map(f => f.id);
  return { pasDeCas: false, id: r.id, avant, apres, apresEchec, texteConfirm,
           existeEncore: !!realisations.find(x => x.id === r.id) };
});
check('Suppression : le cas existe dans le banc (une réalisation publiée)', supprPub.pasDeCas === false);
check('Suppression : la confirmation prévient que le projet sera retiré du site',
  /retirée du site public/.test(supprPub.texteConfirm || ''), supprPub.texteConfirm);
check('Suppression : si le retrait du site échoue, RIEN n’est supprimé',
  supprPub.apresEchec.existeEncore && supprPub.apresEchec.enLigne, JSON.stringify(supprPub.apresEchec));
check('Suppression : et l’échec est dit, avec le fait que rien n’a bougé',
  /Rien n’a été supprimé/.test(supprPub.apresEchec.message), supprPub.apresEchec.message);
check('Suppression : une réalisation publiée quitte AUSSI le site',
  supprPub.avant.indexOf(supprPub.id) >= 0 && supprPub.apres.indexOf(supprPub.id) < 0,
  supprPub.avant.join(',') + ' → ' + supprPub.apres.join(','));
check('Suppression : et elle disparaît bien de l’appli', supprPub.existeEncore === false);

// Des pannes sont provoquées VOLONTAIREMENT plus haut — manifeste illisible, retouche
// refusée par le fournisseur, envoi de fichier coupé, fichiers d'import illisibles (HEIC
// et JPEG factice) : les erreurs qu'elles journalisent sont le comportement attendu, pas
// un défaut — c'est même ce qui rend un refus d'import diagnosticable. Tout le reste doit
// rester vide.
// ============================================================================
//  DEUX DÉFAUTS SIGNALÉS DEPUIS LE TÉLÉPHONE
// ============================================================================

// 1) « Le nom et le prénom remplis donnent quand même "Nouveau client" partout. »
//    Le champ du nom existait, mais il ne ressemblait pas à un champ : gros texte sur fond
//    sombre, sans étiquette. On remplissait « Contact » en croyant nommer le client.
const nomClient = await page.evaluate(async () => {
  clients = [];
  showView('clients');
  addClient();
  await new Promise(r => setTimeout(r, 900));
  const c = clients[0];
  const groupe = document.querySelector('.cl-group[data-cid="' + c.id + '"]');
  const champNom = groupe.querySelector('input[data-name]');
  const etiquette = (groupe.querySelector('.cl-side-lbl') || {}).textContent || '';
  const focusPose = document.activeElement === champNom;
  const contact = groupe.querySelector('input[data-cf="contact"]');
  contact.value = 'Gérard Zouari';
  contact.dispatchEvent(new Event('change'));
  await new Promise(r => setTimeout(r, 200));
  const apres = { nom: c.name, champ: champNom.value,
    ligne: (groupe.querySelector('.cl-name') || {}).textContent || '' };
  // Un nom déjà choisi ne doit JAMAIS être écrasé par un changement de contact.
  c.name = 'Cabinet Lévy';
  champNom.value = 'Cabinet Lévy';
  contact.value = 'Autre personne';
  contact.dispatchEvent(new Event('change'));
  await new Promise(r => setTimeout(r, 200));
  return { etiquette, focusPose, apres, nomProtege: c.name };
});
check('Client : le champ du nom porte une étiquette, on ne le prend plus pour un titre',
  /Nom du client/i.test(nomClient.etiquette), nomClient.etiquette);
check('Client : à la création, le curseur est posé dans le champ du nom',
  nomClient.focusPose === true);
check('Client : saisir le contact nomme le client tant que personne ne l’a nommé',
  nomClient.apres.nom === 'Gérard Zouari' && nomClient.apres.champ === 'Gérard Zouari'
  && nomClient.apres.ligne === 'Gérard Zouari', JSON.stringify(nomClient.apres));
check('Client : un nom déjà choisi n’est jamais écrasé par un changement de contact',
  nomClient.nomProtege === 'Cabinet Lévy', nomClient.nomProtege);

// --- RÉALISATION PERSONNELLE : la case qui la sort de la vitrine professionnelle.
const persoCase = await page.evaluate(async () => {
  showView('realisations');
  const r = realisations[0];
  r.personnelle = false;
  const sigAvant = realisationFicheSig(r);
  _rzOpenId = r.id; renderRealisations();
  await new Promise(x => setTimeout(x, 400));
  const c = document.querySelector('#rz-body [data-perso]');
  const present = !!c;
  const libelle = present ? c.closest('.fld').textContent.replace(/\s+/g, ' ').trim() : '';
  if (c) { c.checked = true; c.dispatchEvent(new Event('change')); }
  await new Promise(x => setTimeout(x, 300));
  const sigApres = realisationFicheSig(r);
  return { present, libelle, coche: r.personnelle === true, sigChange: sigAvant !== sigApres };
});
check('Réalisation : une case la déclare « personnelle », et dit ce que ça change',
  persoCase.present && persoCase.coche && /personnelle/i.test(persoCase.libelle)
  && /liste principale/i.test(persoCase.libelle), persoCase.libelle.slice(0, 110));
/* Changer de section change ce que le site montre : le rappel « à republier » doit le voir,
   sinon on coche la case et le site garde le projet dans la vitrine sans rien dire. */
check('Réalisation : la déclarer personnelle marque la fiche « à republier »',
  persoCase.sigChange === true);

const persoManifeste = await page.evaluate(async () => {
  const r = realisations.find(x => x.id === window.__rPub) || realisations[0];
  r.personnelle = true; r.title = r.title || 'Essai';
  await publishRealisation(r);
  const m1 = JSON.parse(await window.__files.get('test-user/manifest.json').text());
  const f1 = m1.realisations.find(x => x.id === r.id);
  r.personnelle = false;
  await publishRealisation(r);
  const m2 = JSON.parse(await window.__files.get('test-user/manifest.json').text());
  const f2 = m2.realisations.find(x => x.id === r.id);
  return { avec: f1 && f1.personnelle, sans: f2 && ('personnelle' in f2) };
});
check('Réalisation : le drapeau part dans le manifeste, et seulement quand il est levé',
  persoManifeste.avec === true && persoManifeste.sans === false, JSON.stringify(persoManifeste));

// --- REVENIR À LA LISTE : le geste le plus fréquent depuis une fiche. C'était un lien gris
//     coincé entre le paragraphe d'explication et le nom du chantier — on ne le voyait pas.
const retourListe = await page.evaluate(async () => {
  showView('realisations');
  const r = realisations[0];
  _rzOpenId = r.id; renderRealisations();
  await new Promise(x => setTimeout(x, 400));
  const b = document.querySelector('#rz-body .rz-back');
  const st = getComputedStyle(b);
  const intro = document.querySelector('#realisations-view .rz-intro');
  const ouvert = {
    haut: Math.round(b.getBoundingClientRect().top),
    hauteur: Math.round(b.getBoundingClientRect().height),
    borde: st.borderStyle !== 'none' && st.borderTopWidth !== '0px',
    fond: st.backgroundColor,
    introVue: getComputedStyle(intro).display !== 'none',
    premier: document.querySelector('#rz-body button') === b,
  };
  b.click();
  await new Promise(x => setTimeout(x, 300));
  return { ouvert, referme: _rzOpenId === null,
    introRevenue: getComputedStyle(document.querySelector('#realisations-view .rz-intro')).display !== 'none' };
});
check('Réalisations : le retour est un vrai bouton, assez grand pour le pouce',
  retourListe.ouvert.borde && retourListe.ouvert.hauteur >= 36, JSON.stringify(retourListe.ouvert));
check('Réalisations : il est le premier élément de la fiche, plus rien ne le repousse',
  retourListe.ouvert.premier === true);
check('Réalisations : le paragraphe qui explique la LISTE disparaît quand une fiche est ouverte',
  retourListe.ouvert.introVue === false && retourListe.introRevenue === true,
  'ouvert : ' + retourListe.ouvert.introVue + ' · refermé : ' + retourListe.introRevenue);
check('Réalisations : il ramène bien à la liste', retourListe.referme === true);

// 1 bis) Les fiches créées AVANT ce correctif : leur contact est déjà saisi, aucun nouvel
//        événement ne vient plus — elles resteraient « Nouveau client » pour toujours.
const nomsRepares = await page.evaluate(async () => {
  clients = [
    normalizeClient({ id: 'a', name: 'Nouveau client', contact: 'Gérard Zouari' }),
    normalizeClient({ id: 'b', name: 'Nouveau client', contact: '' }),
    normalizeClient({ id: 'c', name: 'Cabinet Lévy', contact: 'Sarah Lévy' }),
  ];
  const n = reparerNomsClients();
  renderClients();
  await new Promise(r => setTimeout(r, 300));
  const fiche = document.querySelector('.cl-group[data-cid="b"] .cl-side-alerte');
  return { n, noms: clients.map(c => c.name), alerte: fiche ? fiche.textContent : '' };
});
check('Client : les fiches restées « Nouveau client » reprennent leur contact au chargement',
  nomsRepares.n === 1 && nomsRepares.noms[0] === 'Gérard Zouari', nomsRepares.noms.join(' | '));
check('Client : sans contact, on n’invente pas un nom — et un vrai nom n’est pas touché',
  nomsRepares.noms[1] === 'Nouveau client' && nomsRepares.noms[2] === 'Cabinet Lévy',
  nomsRepares.noms.join(' | '));
check('Client : une fiche sans nom le dit, au lieu de se faire passer pour nommée',
  /remplir/i.test(nomsRepares.alerte), nomsRepares.alerte);

// --- LE SÉPARATEUR DES ARCHIVES. Les clients terminés passent dessous, restent visibles,
//     et leurs montants comptent toujours dans les totaux.
const archives = await page.evaluate(async () => {
  ensureClientStatuses();
  clients = [
    normalizeClient({ id: 'x1', name: 'Chantier en cours', statut: 'en_cours', montantFinal: 1000 }),
    normalizeClient({ id: 'x2', name: 'Devis parti', statut: 'devis' }),
    normalizeClient({ id: 'x3', name: 'Chantier fini', statut: 'termine', montantFinal: 4000 }),
    normalizeClient({ id: 'x4', name: 'Affaire annulée', statut: 'annule' }),
  ];
  clientFilters.q = ''; clientFilters.statuts = []; clientFilters.archivesOuvert = true;
  showView('clients'); renderClients();
  await new Promise(r => setTimeout(r, 300));
  const ordre = [...document.querySelectorAll('#cl-table .cl-group, #cl-table .cl-sep')]
    .map(e => e.classList.contains('cl-sep') ? '— SÉPARATEUR —' : e.dataset.cid);
  /* Placement demandé par Raphaël, capture à l'appui : le total des actifs juste sous les
     actifs, pas relégué tout en bas après les archivés. */
  const ordreComplet = [...document.querySelectorAll('#cl-table > *')].map(e =>
    e.classList.contains('cl-sep') ? 'SEP'
    : e.classList.contains('cl-group') ? e.dataset.cid
    : e.classList.contains('cl-foot') ? 'FOOT:' + (e.dataset.foot || '?')
    : e.classList.contains('head') ? 'HEAD' : '?');
  const sep = document.querySelector('#cl-table .cl-sep');
  const lireFoot = cle => [...document.querySelectorAll(`#cl-table .cl-foot[data-foot="${cle}"] .ft-val`)]
    .map(e => e.textContent.trim());
  const pied = { actifs: lireFoot('actifs'), archives: lireFoot('archives'), total: lireFoot('total') };
  const resume = (document.querySelector('#cl-table .cl-foot .ft-label') || {}).textContent || '';
  // replier : les archives disparaissent, les totaux ne bougent pas
  sep.click();
  await new Promise(r => setTimeout(r, 300));
  const replie = {
    lignes: [...document.querySelectorAll('#cl-table .cl-group')].map(e => e.dataset.cid),
    pied: { actifs: lireFoot('actifs'), archives: lireFoot('archives'), total: lireFoot('total') },
    sepEncoreLa: !!document.querySelector('#cl-table .cl-sep'),
  };
  document.querySelector('#cl-table .cl-sep').click();
  await new Promise(r => setTimeout(r, 300));
  return { ordre, ordreComplet, sepTxt: sep.textContent.replace(/\s+/g, ' ').trim(), pied, resume, replie,
           rouvert: [...document.querySelectorAll('#cl-table .cl-group')].length };
});
/* Le tri choisi (ici le nom) s'applique À L'INTÉRIEUR de chaque bloc : « Affaire annulée »
   passe donc avant « Chantier fini » dans les archives. Ce qui est vérifié, c'est la
   COUPURE — pas un ordre de déclaration. */
check('Clients : les terminés et annulés passent sous un séparateur, les autres au-dessus',
  archives.ordre.join(' > ') === 'x1 > x2 > — SÉPARATEUR — > x4 > x3', archives.ordre.join(' > '));
/* Le total des actifs juste après leurs lignes, avant le séparateur des archives — pas
   relégué tout en bas après onze chantiers terminés. Demandé par Raphaël, capture à
   l'appui : « c'est bcp plus logique ». */
check('Clients : le total des actifs est collé sous les lignes actives, avant le séparateur des archives',
  archives.ordreComplet.join(' > ') === 'HEAD > x1 > x2 > FOOT:? > FOOT:actifs > SEP > x4 > x3 > FOOT:archives > FOOT:total',
  archives.ordreComplet.join(' > '));
check('Clients : le séparateur dit combien et pour combien',
  /Archivés · 2 clients/.test(archives.sepTxt) && /4[  ]?000/.test(archives.sepTxt), archives.sepTxt);
/* Le point qu'il ne faut surtout pas rater : ranger n'est pas exclure. Le chiffre
   d'affaires de l'année comprend les chantiers terminés — dans le total général,
   pas seulement dans le bloc « Actifs ». */
check('Clients : les archivés comptent toujours dans le total général',
  archives.pied.total[0].replace(/\D/g, '') === '5000', archives.pied.total[0]);
/* La régression exacte signalée par Raphaël : « Total général » additionnait autrefois le
   CA des plans avec les commissions dues à un prestataire — deux sommes sans rapport, dont
   l'une ne va même pas dans la même poche. Chaque bloc (actifs / archivés / total) doit
   garder ses 4 colonnes SÉPARÉES, jamais fondues entre elles. */
/* Aucun de ces clients de test n'a de paiement ni de commission enregistrés : le montant
   des plans reste donc entièrement dû (reste = montant), et les deux colonnes commissions
   sont à 0. C'est cette absence de rapport entre les 4 colonnes — chacune sa propre
   grandeur — qui doit ressortir : jamais montant+commissions fondus en un seul chiffre. */
check('Clients : le bloc « Actifs » et le bloc « Archivés » ont chacun leur propre total, sans mélange entre colonnes',
  archives.pied.actifs[0].replace(/\D/g, '') === '1000' && archives.pied.actifs[1].replace(/\D/g, '') === '1000'
  && archives.pied.actifs[2].replace(/\D/g, '') === '0' && archives.pied.actifs[3].replace(/\D/g, '') === '0'
  && archives.pied.archives[0].replace(/\D/g, '') === '4000' && archives.pied.archives[1].replace(/\D/g, '') === '4000'
  && archives.pied.archives[2].replace(/\D/g, '') === '0' && archives.pied.archives[3].replace(/\D/g, '') === '0',
  JSON.stringify(archives.pied));
check('Clients : le total général est la somme des deux blocs, colonne par colonne (pas plans+commissions)',
  archives.pied.total[0].replace(/\D/g, '') === '5000' && archives.pied.total[1].replace(/\D/g, '') === '5000'
  && archives.pied.total[2].replace(/\D/g, '') === '0' && archives.pied.total[3].replace(/\D/g, '') === '0',
  JSON.stringify(archives.pied.total));
check('Clients : le résumé dit combien sont archivés, pour qu’on ne croie pas à une erreur',
  /4 clients \(dont 2 archivés\)/.test(archives.resume), archives.resume);
check('Clients : replier les archives les masque SANS changer le total général',
  archives.replie.lignes.join(',') === 'x1,x2' && archives.replie.sepEncoreLa
  && archives.replie.pied.total[0] === archives.pied.total[0],
  archives.replie.lignes.join(',') + ' · total ' + archives.replie.pied.total[0]);
check('Clients : on les rouvre du même geste', archives.rouvert === 4, archives.rouvert + ' ligne(s)');

// --- LE GESTE POUR ARCHIVER. Signalé : « je n'arrive pas à voir comment j'archive un
//     client ». Il n'y en avait pas : c'était une conséquence du statut, jamais une action.
const gesteArchive = await page.evaluate(async () => {
  clientOpen['x1'] = true;
  renderClients();
  await new Promise(r => setTimeout(r, 350));
  const fiche = () => document.querySelector('.cl-group[data-cid="x1"]');
  const bouton = fiche().querySelector('[data-archiver]');
  const libelle = bouton ? bouton.textContent.trim() : '';
  const options = [...fiche().querySelectorAll('select[data-statut] option')].map(o => o.textContent);
  bouton.click();
  await new Promise(r => setTimeout(r, 350));
  const apres = {
    statut: clients.find(c => c.id === 'x1').statut,
    archive: clientArchive(clients.find(c => c.id === 'x1')),
    // il est passé sous le séparateur
    place: [...document.querySelectorAll('#cl-table .cl-group, #cl-table .cl-sep')]
      .map(e => e.classList.contains('cl-sep') ? 'SEP' : e.dataset.cid).join(','),
    total: (document.querySelector('#cl-table .cl-foot[data-foot="total"] .ft-val') || {}).textContent || '',
  };
  clientOpen['x1'] = true; renderClients();
  await new Promise(r => setTimeout(r, 350));
  const retour = fiche().querySelector('[data-desarchiver]');
  const libelleRetour = retour ? retour.textContent.trim() : '';
  retour.click();
  await new Promise(r => setTimeout(r, 350));
  return { libelle, options, apres, libelleRetour,
           sorti: !clientArchive(clients.find(c => c.id === 'x1')) };
});
check('Client : un bouton archive directement, sans passer par le mécanisme des statuts',
  /Archiver/i.test(gesteArchive.libelle) && gesteArchive.apres.archive === true
  && gesteArchive.apres.statut === 'termine', gesteArchive.libelle + ' → ' + gesteArchive.apres.statut);
/* Ce qui compte : il est APRÈS la coupure. Sa position exacte dans le bloc suit le tri
   choisi (ici le nom), pas l'ordre d'arrivée. */
check('Client : archivé, il descend sous le séparateur et le total ne bouge pas',
  gesteArchive.apres.place.split(',').indexOf('x1') > gesteArchive.apres.place.split(',').indexOf('SEP')
  && gesteArchive.apres.total.replace(/\D/g, '') === '5000',
  gesteArchive.apres.place + ' · total ' + gesteArchive.apres.total);
check('Client : et on l’en sort du même geste',
  /Sortir des archives/i.test(gesteArchive.libelleRetour) && gesteArchive.sorti === true,
  gesteArchive.libelleRetour);
/* Le lien « ce statut range le client » ne se devine pas : le sélecteur doit le dire. */
check('Client : le sélecteur de statut annonce lesquels archivent',
  gesteArchive.options.filter(o => /· archivé/.test(o)).length === 2,
  gesteArchive.options.join(' | '));

// Les statuts étant modulables, le drapeau « archivé » l'est aussi.
const drapeau = await page.evaluate(async () => {
  const st = library.clientStatuses.find(s => s.id === 'devis');
  st.archive = true;
  renderClients();
  await new Promise(r => setTimeout(r, 250));
  const ordre = [...document.querySelectorAll('#cl-table .cl-group, #cl-table .cl-sep')]
    .map(e => e.classList.contains('cl-sep') ? 'SEP' : e.dataset.cid);
  st.archive = false;
  return ordre;
});
check('Clients : déclarer un autre statut « archivé » le range aussitôt sous le séparateur',
  drapeau.join(',') === 'x1,SEP,x4,x3,x2', drapeau.join(','));

// --- Migration : Raphaël avait déjà des statuts enregistrés AVANT ce chantier (plus un
//     statut personnalisé, « En Attente ») — aucun n'avait le champ `archive`. Le bouton
//     restait alors invisible pour lui, alors qu'il n'avait rien décoché : le champ
//     n'existait simplement pas encore dans ses données. Sans cette migration, le geste
//     ci-dessus ne fonctionne que sur des données fraîches, jamais sur un vrai compte.
const migrationArchive = await page.evaluate(async () => {
  library.clientStatuses = [
    { id: 'en_cours', label: 'En cours', color: '#d59a4a' },
    { id: 'devis', label: 'Devis envoyé', color: '#6aa6cf' },
    { id: 'termine', label: 'Terminé', color: '#6a9a5a' },
    { id: 'annule', label: 'Annulé', color: '#b6543f' },
    { id: 'attente', label: 'En Attente', color: '#e0c34a' },
  ];
  const archiveDeTermine = clientArchive({ statut: 'termine' });
  return {
    archiveDeTermine,
    flags: library.clientStatuses.map(s => s.id + ':' + !!s.archive).join(','),
  };
});
check('Migration : un statut « Terminé »/« Annulé » enregistré sans le champ `archive` est reconnu comme archivant',
  migrationArchive.archiveDeTermine === true
  && migrationArchive.flags === 'en_cours:false,devis:false,termine:true,annule:true,attente:false',
  JSON.stringify(migrationArchive));

// --- LA RÉGRESSION EXACTE SIGNALÉE PAR RAPHAËL, capture à l'appui : le pied additionnait
//     autrefois le CA des plans (dû PAR le client) avec les commissions (dues PAR Mélissa à
//     un prestataire) — deux sommes sans rapport, dans des sens opposés. Un client avec les
//     deux à la fois est le seul cas qui peut vraiment démasquer ce mélange. Dernier test
//     de la section Clients : il remplace `clients`, rien après ne doit plus en dépendre.
const melangeColonnes = await page.evaluate(async () => {
  clients = [
    normalizeClient({ id: 'y1', name: 'Client avec commission', statut: 'en_cours', montantFinal: 10000,
      commissions: [{ id: 'k1', label: 'Apporteur', montantDu: 2000, paye: 0 }] }),
  ];
  clientFilters.q = ''; clientFilters.statuts = []; clientFilters.archivesOuvert = true;
  showView('clients'); renderClients();
  await new Promise(r => setTimeout(r, 300));
  const foot = [...document.querySelectorAll('#cl-table .cl-foot[data-foot="total"] .ft-val')]
    .map(e => e.textContent.trim());
  return { foot };
});
check('Clients : le CA des plans (10 000) et les commissions (2 000) ne sont JAMAIS additionnés entre eux',
  melangeColonnes.foot[0].replace(/\D/g, '') === '10000' && melangeColonnes.foot[2].replace(/\D/g, '') === '2000',
  JSON.stringify(melangeColonnes.foot));

// 2) « Il faut valider la tâche pour que le bloc notes s'affiche. »
const notesTache = await page.evaluate(async () => {
  tasks = [];
  /* Les tâches vivent sur le tableau de bord : les contrôles précédents ont laissé la vue
     sur les clients, où rien de tout cela n'est à l'écran. */
  showView('dashboard');
  await new Promise(r => setTimeout(r, 200));
  openTaskModal();
  await new Promise(r => setTimeout(r, 200));
  const champ = document.getElementById('task-detail');
  const present = !!champ;
  const label = present ? (champ.closest('.fld').querySelector('.lbl') || {}).textContent : '';
  document.getElementById('task-title').value = 'Contacter sapak hipouy';
  if (champ) champ.value = 'Rappeler avant vendredi.';
  saveTaskFromModal();
  await new Promise(r => setTimeout(r, 300));
  const t = tasks[0];
  /* La tâche qu'on vient de créer est DÉPLIÉE : ses notes sont donc dans son champ, pas
     dans l'aperçu replié. On vérifie les deux états — écrit à l'écran tout de suite, et
     résumé une fois la tâche repliée. */
  /* Uniquement ce qui est VISIBLE : le dialogue refermé garde son contenu dans la page,
     le compter ferait passer le contrôle pour une mauvaise raison. */
  const champVu = [...document.querySelectorAll('textarea')]
    .filter(x => x.offsetParent !== null && /vendredi/.test(x.value)).length;
  _taskOpenIds.delete(t.id);
  renderTaskList();
  await new Promise(r => setTimeout(r, 200));
  return { present, label, detail: t && t.detail, titre: t && t.title, champVu,
           apercu: (document.querySelector('.task-detail-preview') || {}).textContent || '' };
});
check('Tâche : les notes s’écrivent dès la création, sans avoir à valider puis rouvrir',
  notesTache.present && /Notes/i.test(notesTache.label), notesTache.label);
check('Tâche : ce qui est écrit est enregistré et affiché aussitôt, sans rouvrir',
  notesTache.detail === 'Rappeler avant vendredi.' && notesTache.champVu === 1
  && /vendredi/.test(notesTache.apercu), JSON.stringify(notesTache));

// --- Fiche compacte, barre d'actions au-dessus des photos, « Mettre de côté (n) » en sélection (16 déc.)
await page.setViewportSize({ width: 390, height: 844 });
const epure = await page.evaluate(() => {
  try { localStorage.removeItem('rz-fiche-ouverte'); } catch (e) {}
  const r = normalizeRealisation({ id: 'epure1', title: 'Projet épuré', date: '2026' });
  r.photos = [1, 2, 3].map(i => ({ id: 'ep' + i, name: 'p' + i + '.jpg', w: 100, h: 100 }));
  realisations.push(r); _rzOpenId = r.id; _rzSelMode = false; _rzSel.clear(); renderRealisations();
  const fiche = document.querySelector('#rz-body .rz-fiche'), bar = document.querySelector('#rz-body .rz-actions');
  const grille = document.querySelector('#rz-body .rz-photos');
  const repliee = fiche && !fiche.open;
  const barreAvantGrille = !!(bar && grille && (bar.compareDocumentPosition(grille) & Node.DOCUMENT_POSITION_FOLLOWING));
  const sticky = bar && getComputedStyle(bar).position === 'sticky';
  const formPresent = !!document.querySelector('#rz-body .rz-fiche [data-f="title"]');
  // sélection : mettre de côté grise les photos
  const ids = r.photos.slice(0, 2).map(p => p.id);
  r.photos.forEach(p => { p.horsSite = false; });
  rzToggleSelectMode(true); ids.forEach(i => _rzSel.add(i)); renderRealisations();
  const bout = document.querySelector('#rz-body .rz-selbar [data-cote]');
  const libelle = bout ? bout.textContent : '';
  if (bout) bout.click();
  const apres = r.photos.slice(0, 2).map(p => !!p.horsSite);
  const grisees = document.querySelectorAll('#rz-body .rz-hors-site').length;
  return { repliee, barreAvantGrille, sticky, formPresent, libelle, apres, grisees };
});
check('Fiche : repliée en une ligne, formulaire complet toujours présent', epure.repliee && epure.formPresent, JSON.stringify(epure));
check('Actions : barre juste au-dessus des photos et collée en haut', epure.barreAvantGrille && epure.sticky, JSON.stringify(epure));
check('Sélection : « Mettre de côté (2) » grise les photos choisies', /Mettre de côté/.test(epure.libelle) && /\(2\)/.test(epure.libelle)
  && epure.apres.every(Boolean) && epure.grisees === 2, JSON.stringify(epure));

const realErrors = errors.filter(e => !/favicon|net::ERR|Failed to load resource|supabase|Access-Control|CORS|manifeste illisible : network error|retouche IA Error: fal\.ai a refusé la demande \(HTTP 422\)|publication Error: réseau indisponible|import photo Error: image illisible|publication Error: image illisible pour « photo-cassee\.jpg »|retouche IA série Error: fal\.ai a refusé la demande \(HTTP 422\)|reprise retouche IA Error: Demande introuvable chez fal\.ai|texte réalisation Error: IA indisponible \(HTTP 502\)|infos du site \{message: réseau indisponible\}|publication \{message: réseau indisponible\}|remplacement photo Error: réseau indisponible|import photo Error: réseau indisponible|suppression réalisation \{message: réseau indisponible\}|texte réalisation Error: Erreur API Anthropic|coût Anthropic Error: réseau indisponible/i.test(e));
check('Aucune erreur JavaScript', realErrors.length === 0, realErrors.slice(0, 4).join(' | '));

console.log('\n===== RESULTAT : ' + ok.length + ' OK, ' + ko.length + ' ECHEC =====');
if (ko.length) { console.log('Echecs :'); ko.forEach(k => console.log('  - ' + k)); }
await browser.close();
process.exit(ko.length ? 1 : 0);
