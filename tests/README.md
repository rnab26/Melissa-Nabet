# Tests

Trois suites :

- `tests/realisations.test.mjs` — l'espace **Réalisations** dans le CRM (import, éditeur,
  rendu, synchronisation, sauvegarde, publication vers le site).
- `tests/import-gros-lot.test.mjs` — l'**import d'un gros lot** de photos (100 photos de téléphone
  d'un coup, envoi bloqué qui ne fige plus le lot, enregistrement photo par photo, reprise sans
  doublon, écran gardé allumé, Boutique sur le même moteur). Port 8899 :
  `node tests/import-gros-lot.test.mjs`.
- `tests/documents.test.mjs` — les **documents** des clients et des tâches : envoi raté marqué puis
  renvoyé tout seul, message clair et « Remettre le fichier » quand il manque partout, PDF ouvert par
  la visionneuse du CRM (pdf.js, même sans lecteur PDF comme sur Android), « Télécharger » seulement sur demande, trombone qui liste les documents d’une ligne. Port 8899 :
  `node tests/documents.test.mjs`.
- `tests/visionneuse.test.mjs` — la **visionneuse plein écran** de la galerie (balayer, double-toucher
  pour zoomer, bandeau de vignettes, clavier, « Retoucher », retour sur la dernière photo vue) et
  les **trois tailles de vignettes**. Port 8899 : `node tests/visionneuse.test.mjs`.
- `tests/import-drive.test.mjs` — la tuile **« Depuis Drive ou Fichiers »** : le sélecteur
  demande aussi un type non-image (sinon Chrome Android ouvre la galerie, sans Drive), seules
  les images atteignent l'import, les autres fichiers sont annoncés. Port 8899 :
  `node tests/import-drive.test.mjs`.
- `tests/connexion-expiree.test.mjs` — la **connexion qui expire en plein envoi** (refus
  « row-level security ») : session renouvelée avant un lot, refus en plein lot rattrapé seul,
  message clair si elle ne revient pas, synchro rattrapée sans bannière, lecture anonyme qui ne
  vide jamais l'écran. Port 8899 : `node tests/connexion-expiree.test.mjs`.
- `tests/pont-ia.test.mjs` — le **pont `photo-ia`**, côté serveur : la forme exacte de la
  requête envoyée au fournisseur (sur des schémas relevés sur l'API réelle de fal) et les URL
  de la **file d'attente** — un pont qui suivrait sans la filtrer une URL rendue par le
  navigateur irait chercher n'importe quelle adresse avec la clé du compte. Se lance avec
  `bun tests/pont-ia.test.mjs` (bun exécute le TypeScript du pont). Aucune dépense : ce sont
  des fonctions pures, aucun appel n'est émis.
- `tests/boutique.test.mjs` — la **boutique** : l'onglet du CRM (fiche produit, rayons, prix
  facultatif, hébreu dans la fiche) et la section « À la vente » du site, en français et en
  hébreu, bouton WhatsApp compris. Demande les DEUX serveurs (8899 et 8902) :
  `node tests/boutique.test.mjs`.
- `tests/categories.test.mjs` — les **catégories** : menu déroulant dans la fiche (plus de
  champ libre), liste modifiable depuis le CRM, renommage qui suit sur les réalisations,
  ordre publié dans le manifeste, et le bouton « + Nouvelle réalisation » visible sans
  défilement. Port 8899 : `node tests/categories.test.mjs`.
- `tests/langues.test.mjs` — la **traduction anglaise** : la langue de l'interface et la langue
  du devis sont indépendantes (devis anglais + écran français, et l'inverse), la langue du
  devis est enregistrée avec lui, les e-mails/WhatsApp suivent la langue du devis, tout le
  contenu standard (prestations, exclusions, conditions générales) a sa traduction, retour au
  français sans reste, téléphone. Port 8899 : `node tests/langues.test.mjs`.
- `tests/hebreu.test.mjs` — la **traduction hébraïque** et le **sens de lecture inversé** : tout
  texte traduit en anglais l'est aussi en hébreu (le test échoue sinon : à chaque ligne ajoutée
  à `UI_EN`, ajouter sa ligne dans `UI_HE`), `<html dir="rtl">`, mise en page retournée, retour
  au français sans reste, devis en hébreu (pages, fenêtre PDF, e-mail), indépendance des deux
  langues, aucun débordement sur téléphone. Port 8899 : `node tests/hebreu.test.mjs`.
- `tests/traduction-complete.test.mjs` — **aucun texte français en dur sans traduction** : lit
  `assets/crm.js` et `index.html` (analyse syntaxique, sans navigateur ni serveur), relève chaque
  message, confirmation, erreur, état vide et libellé, et échoue en les listant s'il manque une
  ligne dans `UI_EN` (`i18n.js`). Un texte qui ne s'affiche jamais (classe CSS, étiquette de
  console) se déclare avec sa raison dans `tests/i18n-hors-ecran.json`. Lancer :
  `node tests/traduction-complete.test.mjs` (`--lister` donne les manquants prêts à ranger).
- `tests/onglet-persistant.test.mjs` — l'onglet du CRM **survit au rechargement** (F5),
  via une route dans l'URL (`#/devis`, `#/clients`…) : Tableau de bord au tout premier
  chargement, même onglet après un rechargement, lien direct vers un onglet. Fichier à
  part parce qu'il fait de VRAIS `page.reload()`/`page.goto()`, ce qui efface tout mock
  injecté (Supabase, `window.__files`) — le faire dans `realisations.test.mjs` casserait
  les contrôles qui suivent. Port 8899 : `node tests/onglet-persistant.test.mjs`.
- `tests/estimation-sous-devis.test.mjs` — « Estimation » n'est plus un onglet à son
  propre niveau : c'est une sous-catégorie de **Devis**, renommée « Estimation du
  Projet » (menu, titre de la page). Bureau (menu déroulant Devis) et téléphone (menu
  Devis en modale), plus la vérification qu'un ancien lien `#/chantier` ouvre toujours
  l'écran. Port 8899 : `node tests/estimation-sous-devis.test.mjs`.
- `tests/site-sections.test.mjs` — le bloc **« Sections du site »** du panneau ⚙ Le site
  public : il doit expliquer, avec les chiffres réels, pourquoi le site n'affiche aucune
  section (rien de publié / aucune catégorie / une seule catégorie) et le confirmer quand
  elles existent. Port 8899 : `node tests/site-sections.test.mjs`.
- `tests/realisations-langues.test.mjs` — les **traductions d'une réalisation** (nom, lieu, mission, texte, légende de photo)
  saisies dans la fiche du CRM et publiées dans le manifeste ; le site, lui, est éprouvé par `tests/site.test.mjs`. Port 8899 :
  `node tests/realisations-langues.test.mjs`.
- `tests/site-langues.test.mjs` — les **langues et le journal** du site, réglés depuis le CRM
  (⚙ Le site public). Suit un texte écrit dans le panneau jusqu'au manifeste, et vérifie
  surtout qu'un champ **non traduit ne part pas vide** en ligne. Serveur sur le port 8899,
  comme la suite Réalisations : `node tests/site-langues.test.mjs`.
- `tests/site.test.mjs` — le **site vitrine public** (`site-vitrine/index.html`), servi
  depuis un banc d'essai local avec un faux manifeste. Vérifie notamment qu'aucune clé
  d'accès ne figure dans la page publique.
- `tests/bout-en-bout.test.mjs` — le **contrat entre les deux** : le CRM publie une vraie
  réalisation, et c'est le manifeste et les images RÉELLEMENT écrits qui sont servis au
  site. Les deux suites ci-dessus vérifient chacune un côté autour d'un manifeste écrit à
  la main : il suffisait qu'un champ soit renommé d'un côté pour que le site cesse de
  l'afficher sans qu'aucun test ne bronche. Se lance seul (il démarre son propre serveur
  sur le port 8903), il faut juste le serveur du CRM sur 8899 :
  `node tests/bout-en-bout.test.mjs`.
- `tests/session-separee.test.mjs` — la **session du CRM est séparée de celle de Jarvis** (même origine
  rnab26.github.io, même projet Supabase) : une session Jarvis présente sur l'appareil n'est pas reprise,
  aucune requête ne part avec son jeton, elle reste intacte, et les Réglages montrent le compte connecté et
  « Se déconnecter ». Charge le vrai supabase-js (réseau requis). Port 8899 :
  `node tests/session-separee.test.mjs`.
- `tests/pwa.test.mjs` — le CRM **s'installe comme une application** (Chrome, Android,
  ordinateur ; Safari sur iPhone) : manifeste, icônes (taille, fond, zone sûre de l'icône
  « maskable »), service worker, et surtout **Chromium lui-même** : `Page.getInstallabilityErrors`
  doit rendre une liste vide (sur `main` avant ce chantier : `no-manifest`), à la racine ET sous
  `/Melissa-Nabet/` comme sur GitHub Pages. Vérifie aussi que le service worker ne gêne rien
  (Supabase, détection de nouvelle version, aucun cache), qu'une nouvelle version s'affiche dès la
  réouverture malgré le `max-age=600` de Pages, la page « Pas de connexion » hors ligne, et le bloc
  « Application » des Réglages (invite réelle de Chrome, refus, échec, déjà installé, iPhone). Se
  lance SEUL : il démarre ses propres serveurs (ports libres) et un Chromium à profil jetable, aucun
  serveur à lancer avant, une dizaine de secondes : `node tests/pwa.test.mjs`.

La retouche IA est **entièrement interceptée** dans le test du navigateur : le faux pont
rejoue les trois temps de la file de fal (déposer, suivre, récupérer), y compris une demande
qui reste plusieurs sondages en file, une annulation refusée parce que trop tardive, une
demande expirée et une panne de réseau en cours de suivi. **Aucun crédit n'est dépensé.**

Le test ouvre l'appli dans un vrai navigateur avec WebGL, remplace Supabase par un
stockage en mémoire (aucun compte réel n'est nécessaire, aucune donnée réelle n'est
touchée), fabrique une photo de synthèse aux verticales fuyantes et à dominante chaude,
puis **mesure** le résultat du rendu — convergence des verticales, dominante couleur,
luminance, ratio de recadrage. C'est la méthode de vérification de référence pour ce
chantier : ne pas la remplacer par une relecture de code.

## Lancer

```sh
npm i playwright@1.49.1          # une seule fois
python3 -m http.server 8899      # depuis la racine du dépôt, dans un autre terminal
node tests/realisations.test.mjs
```

Pour la suite du site vitrine, construire d'abord son banc d'essai (page locale +
manifeste + dossier d'images), le servir sur le port 8902, puis lancer le test :

```sh
node tests/sitetest-build.mjs                    # construit /tmp/mn-sitetest
python3 -m http.server 8902 -d /tmp/mn-sitetest  # dans un autre terminal
node tests/site.test.mjs
```

`site.test.mjs` **reconstruit le banc d'essai lui-même** au démarrage : la première commande
n'est utile que pour créer le dossier avant de le servir. Sans cette reconstruction, une
modification de `site-vitrine/index.html` était éprouvée sur la copie précédente — un test
qui passe (ou échoue) sur du code qui n'est plus celui du dépôt.

`sitetest-build.mjs` recopie le VRAI `site-vitrine/index.html` en ne changeant que
l'adresse du stockage : le test porte donc bien sur la page publiée, pas sur une copie
qui aurait dérivé. Le manifeste de test contient une photo légendée et deux sans légende.

Le test suppose Chromium fourni par l'environnement (`/opt/pw-browsers/chromium`).
Sur une autre machine, retirer la ligne `executablePath` et lancer `npx playwright install chromium`.
