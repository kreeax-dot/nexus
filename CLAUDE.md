# Growth / Nexus — mémoire projet pour Claude Code

À lire EN PREMIER quand une session Claude Code s'ouvre sur ce projet.
Rapatrié sur le MacBook le 6 décembre 2026 depuis GitHub, après la perte
d'accès au PC Windows d'origine.

---

## Le projet

Application personnelle de suivi d'habitudes et de progression, en français.
Le repo s'appelle `nexus`, l'application s'appelle **Growth** — c'est le même
projet, ne pas chercher un second repo.

Mono-utilisateur : il n'y a pas de compte, pas de connexion, pas de rôles.
Un seul identifiant fixe, `ndz_nexus`, codé en dur.

- Repo : https://github.com/kreeax-dot/nexus (**public**)
- En ligne : https://nexus-sigma-ochre.vercel.app
- Branche de production : `main`, déploiement automatique Vercel
- Une seule branche distante, rien en attente de fusion

## Stack réelle

| | |
|---|---|
| Framework | React 19 + Vite 8 (`@vitejs/plugin-react`) |
| Langage | **JavaScript**, pas TypeScript — il n'y a donc PAS de `tsc` |
| Base de données | Firebase Firestore (SDK web v12) |
| Authentification | aucune |
| Style | Jetons `C`/`T`/`R` + feuille injectée dans `src/App.jsx` — voir `DESIGN.md` |
| Hébergement | Vercel, preset Vite, Node 24 |

Tout le code applicatif tient dans **un seul fichier** : `src/App.jsx`.
Seule exception, et elle est voulue : `src/stats.js`, le calcul des
associations — du calcul pur, sans React ni dates, pour qu'il soit testable
depuis Node. Les cinq onglets (Today, Tasks, Soir, Analytics, Me), l'agent IA
flottant, la configuration Firebase et les composants y sont tous.
`src/main.jsx` ne fait que monter `<App/>`.

À côté, `api/ai.js` est une **fonction serverless** (relais IA) servie par
Vercel en production et montée par un petit plugin de `vite.config.js` en
développement — le même fichier dans les deux cas, pour ne jamais tester un
chemin différent de celui qui tourne en ligne.

## Commandes

```bash
npm install                      # une fois
npm run dev                      # serveur local (http://localhost:5173)
npm run build                    # build de production
npm run lint                     # ESLint
npm run preview                  # servir le build
node scripts/check-firestore.mjs # contrôle de la connexion à la base
```

`npm test` lance `scripts/test-stats.mjs`, `test-health.mjs` et
`test-rappels.mjs`. Le premier couvre les tests du moteur
d'associations (`src/stats.js`), le deuxième la lecture des exports de
santé, le troisième les rappels posés sur une tâche. **Ce sont les parties
qui ne se vérifient pas en regardant l'écran** — un filtre statistique mal posé
affiche des liens inventés avec le même aplomb que les vrais. Les tests
vérifient les deux sens : qu'un vrai lien planté est trouvé, et qu'un faux
(bruit pur, tendance commune, un seul jour extrême) est rejeté. Ils ont déjà
attrapé un bug réel : la correction pour tests multiples portait sur les
vingt paires retenues au lieu des huit cents testées, et quatorze liens de
bruit pur passaient.

Il n'y a **pas** de typecheck : le projet est en JavaScript. Le contrôle
avant de pousser, c'est `npm run build` **et** `npm test`.

`npm run lint` remonte **5 erreurs et 5 avertissements** — c'est la
référence : si le compte monte, c'est que le changement en cours en a ajouté.
Elles sont antérieures au rapatriement (essentiellement
`react-hooks/set-state-in-effect`) et ne bloquent pas le build. Ne pas les « corriger » en
masse sans raison : ce sont des appels `setState` dans des effets qui
fonctionnent, et y toucher à l'aveugle casserait des écrans.

## Le design : noir et or

**`DESIGN.md` est la référence.** Avant d'ajouter une couleur, une taille de
texte ou un rayon, on regarde là. Les points qui coûtent le plus cher si on
les ignore :

- **Un seul accent, l'or** (`C.gold`). `C.green` est un **alias de l'or** :
  des dizaines d'endroits disent `C.green` pour « bon ». Ne pas les renommer.
- **Le flou est réservé au châssis fixe** (en-tête, barre d'onglets, feuilles)
  via `.glass`. Les cartes et les lignes utilisent `.surface`, sans flou.
  Sur une liste qui défile, `backdrop-filter` fait décrocher un téléphone.
- **Pas d'Inter, pas de police téléchargée.** L'interface utilise SF Pro par
  le nom système : déjà présente sur iPhone et sur Mac, zéro requête. Inter a
  été retirée volontairement (c'est la signature des interfaces générées).
- **Plancher du texte à 11 px.**
- **L'onglet actif est blanc, pas or** — l'assistant juste à côté est or.
- **`.aura`** : la lueur derrière le score suit le pourcentage du jour. C'est
  déjà la « météo » demandée pour le jardin ; le jardin pourra s'y brancher
  via `--aura-rgb`.

### Ajouté le 6 décembre 2026 avec le design

- `public/icon.svg`, `apple-touch-icon.png`, `icon-192/512.png`,
  `site.webmanifest` : l'application s'ajoute à l'écran d'accueil et s'ouvre
  en plein écran, sans la barre de Safari.
- `index.html` : `viewport-fit=cover` — **sans ça iOS renvoie 0 pour
  `env(safe-area-inset-*)`** et la barre d'onglets passe sous la barre
  gestuelle.
- `src/App.css` supprimé : c'était le CSS d'exemple de Vite, jamais importé.

## La montre (Fitbit Air → Apple Santé → Growth)

Chemin : la Fitbit Air parle à l'app Google Health, qui recopie dans Apple
Santé (synchronisation deux sens depuis la version 5.05), et un raccourci iOS
lit Apple Santé puis appelle `/api/health` une fois par jour.

- **`api/health.js`** reçoit, analyse et écrit. Le raccourci reste bête : il
  envoie les échantillons bruts, et tout le calcul est côté serveur, dans du
  code qu'on peut tester. Raccourcis sait lire Santé mais calcule très mal —
  additionner une nuit (une dizaine d'échantillons : Profond, Paradoxal,
  Éveillé…) y demanderait une boucle à la main.
- **Fermé par défaut** : sans `HEALTH_TOKEN` en variable d'environnement
  Vercel, l'adresse répond 503 et n'écrit rien. Le raccourci envoie le même
  jeton dans l'en-tête `x-growth-token`.
- Les données vont dans un **15e document**, `health`, et PAS dans `body` :
  l'application ne l'écrit jamais, elle ne fait que le lire. C'est ce qui
  garantit qu'une écriture de l'app (qui réécrit le document entier, sans
  fusion) ne peut pas effacer une nuit enregistrée par le raccourci.
- Le brut est conservé à côté du résultat : si l'analyse se trompe, la nuit
  n'est pas perdue et on peut la rejouer.
- `HEALTH_DOC` permet d'éprouver la fonction de bout en bout sur un document
  jetable. `node` + le script de test en scratch écrit dans `health_test`,
  vérifie, puis supprime — les vraies données ne sont jamais touchées.

## Déploiement

Le dossier est relié au projet Vercel `nexus` (`vercel link` fait le
6 décembre 2026 ; le dossier `.vercel/` est ignoré par git).

Pousser sur `main` déclenche un déploiement en production dans la minute.
Donc : `npm run build` **toujours** avant `git push origin main`.

Aucune variable d'environnement n'est définie sur Vercel, et l'application
n'en a besoin d'aucune pour fonctionner.

## Variables d'environnement

Toutes facultatives, décrites dans `.env.example`. L'application tourne sans
aucune d'elles.

Côté navigateur (préfixe `VITE_`, **visible en clair dans le bundle** — jamais
de clé ici) : `VITE_AI_API_URL` (défaut `/api/ai`), `VITE_AI_MODEL`.

Côté serveur, lues par `api/ai.js` et jamais envoyées au navigateur :
`AI_API_URL` (défaut `https://text.pollinations.ai/openai`), `AI_MODEL`,
`AI_API_KEY` (si un jour on passe à un fournisseur payant).

`.env.local` existe mais ne contient qu'un `VERCEL_OIDC_TOKEN` créé
automatiquement par la CLI Vercel. Il est ignoré par git. Ne jamais le
commiter, ne jamais recopier son contenu ailleurs.

## Données (Firestore)

Pas de migrations SQL, pas de schéma : Firestore est sans schéma. Les
données vivent dans **16 documents** sous `users/ndz_nexus/data/{clé}`,
chacun contenant un champ unique `v` :

```
habits  completions  tasks   projects  body    work    journal
profile sports       goals   activeDay personalRoutines notes finance
health  streaks
```

`health` est écrit par le raccourci (jamais par l'application) et `streaks`
porte les compteurs « depuis combien de jours ». La liste de référence est
`DATA_KEYS` dans `src/App.jsx` : **`scripts/backup.mjs` la relit dans ce
fichier**, donc une clé oubliée là est une clé non sauvegardée. C'est ce qui
est arrivé à `health` — la montre écrivait des nuits que la sauvegarde ne
ramassait pas, et c'est justement la donnée qu'on ne peut pas ressaisir.

État constaté le 6 décembre 2026 : les 14 documents existent, environ 126 Ko
au total (`journal` est créé mais encore vide — il se remplira au premier
debrief du soir). `node scripts/check-firestore.mjs` réaffiche ce tableau
à la demande — s'en servir plutôt que de supposer que la base répond.

## L'IA : comment elle est branchée

Le navigateur n'appelle plus le fournisseur directement. Il appelle `/api/ai`,
sur son propre domaine, et le relais fait suivre.

**Pourquoi** : depuis décembre 2026, Pollinations répond
`403 Missing Turnstile token` à toute requête venant d'une page web. Le même
appel passe depuis un serveur. Sans le relais, l'agent flottant ET l'analyse du
soir sont morts.

**Limite restante** : en gratuit, Pollinations n'accepte **qu'une réponse
toutes les 45 secondes par adresse IP** (`402 FREE_LIMIT`). L'interface le dit
explicitement au lieu d'afficher une erreur opaque. En production, les requêtes
sortent des adresses de Vercel, partagées entre nombre de clients : la limite y
sera atteinte bien plus souvent que depuis une connexion personnelle. Si
l'analyse devient capricieuse en ligne, ce n'est pas un bug — c'est qu'il faut
une clé (`AI_API_KEY` côté serveur), et rien d'autre à changer dans le code.

## Le verrou : un code à quatre chiffres (et Face ID)

À l'ouverture, l'application demande un code. Il est posé **sans rien
demander** à la première ouverture (`0302`, choisi par Nour) et se change
dans Moi → Sécurité. Face ID passe par WebAuthn, proposé une seule fois
après le premier code juste, et uniquement si le téléphone sait le faire.

Le code n'est **pas redemandé avant deux heures** (`REPIT_MS`) : Growth
s'ouvre dix fois par jour — cocher une habitude, ajouter une tâche — et un
code à chaque fois est exactement ce qui fait qu'on arrête d'ouvrir une
application. Le verrou protège contre un téléphone qui change de mains, pas
contre son propriétaire. Une date d'ouverture située dans le futur (horloge
reculée) est refusée, sinon elle ouvrirait pour l'éternité.

Trois choses à ne pas défaire :

- **Il échoue toujours OUVERT.** Si `localStorage` est indisponible, il n'y
  a pas de verrou du tout. Être enfermé dehors de ses propres données est un
  dégât bien pire que la gêne qu'on évite.
- **La feuille de style est un composant (`Feuille`), rendu AUSSI derrière le
  verrou.** Rendue seulement dans l'écran principal, elle laissait l'écran de
  code sans une seule règle : des touches grises empilées. Un écran de
  connexion qui a l'air cassé fait croire que l'application l'est.
- **Ce verrou garde l'écran, pas la base.** Firestore reste ouvert à qui
  connaît le chemin et le dépôt est public. Le dire dans l'interface
  (Moi → Sécurité le dit) plutôt que de laisser croire que c'est réglé. La
  vraie serrure reste à faire : authentification Firebase + règles qui
  l'exigent.

WebAuthn est fait pour authentifier auprès d'un serveur ; ici on ne vérifie
aucune signature, on constate seulement que le téléphone a accepté d'en
produire une — ce qui n'arrive qu'après un visage reconnu. Suffisant pour un
écran, insuffisant pour un compte.

## Les deux routines personnelles (matin / soir)

`personalRoutines` porte deux textes libres — la douaa du matin
(« Raditou Billahi Rabban… ») et les trois sourates du soir. 48 matins et
44 soirs validés jusqu'en septembre 2026, puis **plus rien** : elles étaient
déclenchées par le réglage du réveil et du coucher, partis avec la carte
Sommeil. Elles reviennent aux deux moments où elles servent :

- **Le matin**, en fenêtre, à la première ouverture de la journée. Jugée sur
  la DATE RÉELLE et non sur le jour actif — si le jour actif a du retard, le
  rappel du matin doit quand même arriver ce matin-là.
- **Le soir**, dans la fenêtre de clôture.

Pas d'effet React : la fenêtre du matin est **dérivée** de l'état (« pas
validée aujourd'hui, pas écartée pendant cette visite »). Un `useEffect` qui
appelle `setState` au montage est exactement ce que le lint reproche partout
ailleurs dans ce fichier, et il n'apporterait rien.

La clôture ne demande plus « gratitudes » ni « victoire du jour ». Nour ne
les remplissait pas, et le vrai debrief (cinq notes, texte libre, analyse)
vit dans l'onglet Soir depuis le 6 décembre : deux endroits pour écrire la
même chose, c'est un endroit où l'on n'écrit jamais. Les anciennes valeurs
restent dans `journal`, rien n'est effacé.

## Les notifications (vraies, sans Raccourcis)

Moi → Notifications → un bouton. Depuis iOS 16.4 une application web peut
recevoir des notifications **à condition d'avoir été ajoutée à l'écran
d'accueil** — dans Safari, `window.Notification` n'existe même pas. L'écran
le dit au lieu d'afficher un bouton qui ne marcherait pas.

Les pièces :

- **`public/sw.js`** — le service worker. Il ne met **rien** en cache, et
  c'est volontaire : un service worker qui sert une vieille version est la
  première cause de « j'ai corrigé le bug mais il est toujours là ».
- **`api/push-subscribe.js`** — garde l'abonnement dans le document `push`.
  **Seul le serveur écrit ce document** : chaque document est réécrit en
  entier ici, donc deux onglets qui s'inscrivent en même temps s'effaceraient.
  Il est dans `DATA_KEYS` pour que la sauvegarde le ramasse, mais l'app ne
  l'ouvre jamais en `useFS`.
- **`api/push.js`** — l'envoi. `?slot=matin|soir`, `?auto=1` (décide d'après
  l'heure de Paris), `?test=1` (jeton exigé).
- **`api/_rappel-texte.js`** — la formulation, partagée avec `/api/rappel`.

Trois décisions à ne pas défaire :

- **Deux planificateurs, et c'est voulu.** Vercel (`vercel.json`) déclenche à
  heure fixe mais avec jusqu'à une heure de retard en gratuit, et compte en
  UTC — donc décale d'une heure l'été. GitHub Actions
  (`.github/workflows/rappels.yml`) passe tous les quarts d'heure et vise
  l'heure de Paris, donc tombe juste, mais **GitHub endort une planification
  dont le dépôt est resté soixante jours sans activité**. Les deux tirent sur
  la même adresse.
- **Un envoi par jour et par créneau**, noté dans `push.envoyes`. C'est ce
  dédoublonnage qui permet les deux planificateurs — le premier arrivé
  envoie, l'autre ne fait rien.
- **`/api/push` n'a pas de jeton, sauf `test`.** Elle ne peut écrire qu'aux
  appareils déjà inscrits, et une seule fois par jour : un inconnu qui la
  trouverait ne pourrait que déclencher, à l'heure prévue, la notification
  qui partait de toute façon. Un jeton obligerait à le confier aussi à GitHub
  Actions — un secret de plus à poser et à perdre, pour empêcher ce qui n'est
  pas une nuisance.

`VAPID_PRIVATE_KEY` est sur Vercel (production) et n'est **pas** dans le
dépôt. La clé publique, elle, est en dur dans `src/App.jsx` et dans
`api/push.js` : c'est son rôle, elle ne permet que de recevoir.

`web-push` doit être importé en **espace de noms statique**
(`import * as webpush from "web-push"`). C'est un module CommonJS sans export
par défaut, et un `createRequire` marche en local puis donne « Cannot find
module 'web-push' » une fois déployé : Vercel lit les imports pour savoir
quoi embarquer, et ne voit pas un require résolu à l'exécution.

Les heures (7 h 30 / 21 h 30) sont dans `CRENEAUX` (`api/push.js`) et dans
`vercel.json`. **Les trois endroits doivent concorder.**

## `/api/rappel` — le texte d'une notification

iOS ne laisse pas une application web poser une notification à heure fixe.
Ce qui en est capable sur l'iPhone, c'est **Raccourcis** : une automatisation
à heure fixe appelle une adresse et affiche ce qu'elle renvoie.

`GET /api/rappel?quand=matin|soir`, en-tête `x-growth-token` (le **même**
jeton que `/api/health` : un jeton de plus serait un jeton de plus à perdre).
Réponse en **texte brut**, pas en JSON, pour la même raison que `/api/health` :
à l'autre bout il y a un humain qui lit une notification, et chaque action
ajoutée dans Raccourcis est une occasion de se tromper.

- `matin` → la routine du matin, les tâches du jour, puis celles en retard.
- `soir` → la routine du soir, et les tâches de **demain** — un rappel la
  veille laisse le temps de s'organiser, ce qu'un rappel le jour même ne fait
  pas.

**Lecture seule. Cette adresse n'écrit jamais rien.**

## Le rituel du soir (onglet « Soir »)

Une page, deux gestes, puis une analyse :

1. **Cinq notes de 0 à 10** — énergie, humeur, tension, satisfaction, maîtrise.
   Inspirées du PANAS court (affect positif / négatif), réduites pour tenir en
   vingt secondes. Elles sont **fixes** : changer les questions rendrait les
   comparaisons dans le temps illisibles, ce qui est tout leur intérêt.
2. **Un debrief libre**, tapé ou dicté. La dictée longue passe par
   `useDictation` (et non `useVoiceInput`, qui ne sert qu'aux commandes courtes
   de l'agent) : le navigateur coupe la reconnaissance après quelques secondes
   de silence, donc on la relance à chaque `onend` tant que l'utilisateur n'a
   pas arrêté.
3. **L'analyse** renvoie trois blocs — constat, piste, question — et demande à
   Nour ce qu'il en pense. Sa réponse est conservée et réinjectée dans les
   analyses des jours suivants, pour que l'IA cesse de reproposer un angle
   déjà exploré.

**La réponse de Nour est une impression, jamais un verdict**, et c'est
délibéré. Trois niveaux : « Je pense que oui » / « Peut-être » / « Je pense
que non », plus un champ libre toujours disponible. Il l'a demandé en ces
termes : l'IA a les faits, lui n'a qu'un ressenti, et aucun des deux ne peut
trancher seul. Ne pas « simplifier » en un oui/non binaire : le prompt dit
explicitement à l'IA qu'une piste écartée peut rester vraie, et qu'elle doit
chercher un autre angle plutôt que d'abandonner.

Les données vont dans `journal[jour]` : `{checkin, text, ai, feedback,
feedbackNote, at}`. L'énergie est **aussi** recopiée dans `body[jour].energy` :
la tuile « Énergie moyenne » d'Analytics lisait déjà ce champ, que rien
n'écrivait — elle était vide depuis toujours.

La page travaille sur le **jour actif**, pas sur la date du calendrier, parce
que c'est sur le jour actif que sont cochées les habitudes et enregistré le
sommeil. Si le jour actif a pris du retard, un bandeau le signale et propose de
revenir à aujourd'hui.

## Dictée rapide d'une tâche (onglet « Tâches »)

Bouton **Dicter** à côté de « Tâche ». On parle, on appuie sur « Terminer », la
tâche est créée. Une dictée = une tâche.

Le décodage (`parseSpokenTask`) est **local, pas IA** : importance
(« important », « urgent » → haute ; « si j'ai le temps » → basse), échéance
(« demain », « après-demain », « aujourd'hui », « la semaine prochaine », un
jour de la semaine), puis nettoyage des amorces parlées (« faut pas que
j'oublie de… »). C'est délibéré : instantané, gratuit, et ça marche quand l'IA
est hors quota. Le but n'est pas de deviner juste à tous les coups, c'est que
rien ne se perde entre la pensée et l'écran.

Garde-fous : le dit exact est toujours recopié dans les notes de la tâche, et
si le nettoyage a tout emporté, on garde le texte brut. La tâche porte
`draft: true` et un badge **BROUILLON** jusqu'à la première édition.

## Les tâches : DEUX dates, et un ordre à la main

- **`scheduledFor` — « À faire le »** : le jour où Nour s'y met. C'est elle
  qui pose la tâche sur l'accueil (`todayFor` fait la même chose, à la main,
  sans toucher aux dates) et qui déclenche le rappel du matin.
- **`due` — « Échéance »** : la limite, après quoi c'est trop tard.

Son exemple, mot pour mot : rentré à Nice le 8, avion le 10, des choses à
faire le 8 ou le 9 avec une limite au 10. Une seule date ne pouvait pas dire
ça — et comme c'était `scheduledFor` qui portait l'étiquette « Échéance »,
une tâche planifiée tôt avait l'air en retard dès le lendemain.

**Le retard se juge sur `due` quand elle existe**, sinon sur `scheduledFor`.
Une tâche prévue lundi et faisable jusqu'à vendredi n'est PAS en retard
mardi : l'afficher en rouge apprendrait à ignorer le rouge.

**`ordre`** porte le rangement manuel, et « Mon ordre » est le tri par
défaut : c'est la question que Nour se pose en ouvrant la page. Une tâche
sans `ordre` (donc toute tâche neuve) passe devant.

Le glisser-déposer se fait par une **poignée**, pas par un appui long
sur la carte : sur un téléphone, un appui long qui devient un glissement se
bat avec le défilement, et on déplace une tâche en voulant faire défiler. La
poignée porte `touch-action:none` ; partout ailleurs la page défile.

**La poignée fait 42 px de large et toute la hauteur de la carte**, séparée
du reste par un filet, et elle est dessinée en six points SVG — pas le
caractère `⠿`, qui rendait minuscule et pâle. La première version faisait
dix-neuf pixels et **touchait la case à cocher** : le 8 décembre 2026, un
doigt qui visait la poignée a terminé « Se libérer des 4M, gameplan », qui a
quitté la liste sans un mot. Nour l'a cherchée une journée en croyant l'avoir
perdue. Deux parades, et il faut les deux :

- la poignée est grande et à l'écart (douze pixels de marge avant la case) ;
- **cocher une tâche est rattrapable** : un bandeau « Annuler » s'affiche sept
  secondes et dit où elle est partie (« Rangée dans Terminées »). Il s'efface
  par une **animation CSS** (`@keyframes repris` + `onAnimationEnd`), pas par
  un `setTimeout` : aucun effet React à écrire, rien à nettoyer si l'onglet
  change avant la fin. Le bandeau ne peut pas être centré par
  `translateX(-50%)` — l'animation anime `transform` et l'écraserait ; il est
  centré par `left/right` + `margin:auto`.

Pendant le glissement, le doigt qui approche d'un bord fait défiler la page
(`defilerAuBord`). Sans ça on ne peut déplacer une tâche que dans ce qui tient
à l'écran, c'est-à-dire trois lignes sur un iPhone.

Pendant le geste on ne garde **aucune copie** de l'ordre : chaque échange
écrit `ordre` sur les tâches, donc la liste affichée EST l'ordre courant.
C'est ce qui permet qu'elle bouge sous le doigt sans se désynchroniser.

`Card` accepte `...reste` pour que `data-tache` arrive dans le DOM — sans ça
il disparaissait en silence et le glisser ne trouvait jamais la ligne
survolée.

## Une tâche qui revient, et un rappel posé dessus (21 décembre 2026)

Nour : « je dois réviser mon examen VTC pendant 1 mois, que ça revienne tous
les jours, je peux choisir le nombre de jours par semaine, et je mets la date
limite. » Et : « je choisis quand je suis sur une tâche si je fais envoyer une
notification, et je peux set up la date et l'heure. »

### Ça revient (`repete`, `faits`)

`repete: {jours:[0..6, lundi = 0], fin:"YYYY-MM-DD"}` dans la fiche de la
tâche, avec sept pastilles et une date de fin.

- **Ce n'est PAS une habitude, et c'est lui qui l'a dit.** Une habitude est ce
  qu'on tient pour toujours : elle entre dans le score, dans le jardin, dans
  les médailles, et elle n'a pas de fin. Réviser un examen pendant un mois
  gonflerait son score quatre semaines puis laisserait un trou le jour de
  l'examen. Une tâche qui revient n'entre dans aucun compte.
- **UNE SEULE tâche, qui se déplace.** Cocher ne la range pas dans
  « Terminées » : la date est notée dans `faits` et « À faire le » avance au
  prochain jour prévu (`prochaineFois`). Elle ne finit qu'à la dernière fois.
  Trente lignes dans la liste, personne ne les relit.
- **Une date de fin est obligatoire** : l'écran le dit, et dit pourquoi — sans
  fin, c'est une habitude, et sa place est dans les routines.
- **La carte annonce ce qui reste** (« en semaine · reste 23 »), pas la date
  de fin seule : un compte à rebours dit si l'on est au début ou à la fin.
- **Rattraper ne remet pas dans le passé.** Si le jour prévu est déjà passé,
  la prochaine fois se cherche à partir d'aujourd'hui.

`cocher(t, jour)` porte cette règle **à un seul endroit**. L'accueil et
l'onglet Tâches la cochaient chacun à leur façon, et celui de l'accueil
oubliait `doneAt` — une tâche finie depuis l'accueil ne comptait pas dans la
revue. Ne pas réécrire la règle ailleurs.

**Le bandeau « Annuler » défait TOUT** : la date, la fois comptée, l'épingle
du jour. Un simple `done:false` laisserait la tâche avancée d'un jour sans
que rien ne le dise — le contraire de ce que le bandeau promet. L'état
d'avant voyage dans `onFaite(tache, avant)`.

### Me prévenir (`rappel`)

`rappel: {heure:"HH:MM", date:"YYYY-MM-DD"}`. Le jour est `rappel.date` s'il
est posé, sinon le jour où la tâche est prévue. **Une tâche qui revient ignore
`date`** et se rappelle à chaque fois qu'elle revient : poser trente dates à
la main serait exactement ce qu'on cherche à éviter.

- **L'heure se choisit par quarts d'heure** (`step={900}`). Le planificateur
  passe tous les quarts d'heure : un rappel posé à 9 h 07 ne partirait pas à
  9 h 07. On ne promet pas une précision qui n'existe pas, et l'écran dit
  « elle arrive dans le quart d'heure qui suit ».
- **La fenêtre est d'une heure** (`FENETRE_RAPPEL`, dans `_rappel-texte.js`).
  GitHub Actions peut sauter un passage ; un rappel en retard vaut mieux qu'un
  rappel perdu, et le dédoublonnage interdit le doublon.
- **Le dédoublonnage s'est élargi.** `push.envoyes[jour]` portait
  `{matin, soir}` ; il porte maintenant une clé par envoi, `t:<id>` pour une
  tâche. C'est ce qui permet toujours aux deux planificateurs de tirer sur la
  même adresse.
- **`/api/push?auto=1` ne sort plus tôt hors créneau** : les rappels de tâches
  tombent à n'importe quelle heure, et c'est le même passage qui les porte.
  Donc l'adresse fait désormais quelque chose aux 96 passages de la journée,
  pas seulement aux deux créneaux.

`scripts/test-rappels.mjs` (lancé par `npm test`) éprouve la sélection : avant
l'heure, une heure après, un autre jour, une tâche faite, une tâche qui
revient. **C'est la troisième partie de l'application qu'on ne peut pas
vérifier en regardant l'écran** — un rappel qui ne part pas ne laisse aucune
trace, et on s'en aperçoit le jour où l'on rate la chose qu'il devait
rappeler.

## La fiche d'une tâche s'ouvre aussi depuis l'accueil (22 décembre 2026)

Sur l'accueil, la case coche et le NOM ouvre la fiche : deux boutons côte à
côte, plus un seul qui cochait partout. `FicheTache` est la même feuille que
dans l'onglet Tâches ; ne pas en refaire une seconde. Deux différences :
`notesDabord` remonte les notes sous le titre (on l'ouvre pour lire), et
« Mettre dans le carnet » n'y est pas, le carnet n'étant pas sur cette page.

## Le carnet : ce qui n'est pas encore une tâche (18 décembre 2026)

Nour : « il y a des choses que je mets dans Tâches mais qui n'en sont pas,
des notes, des choses à faire mais pas encore organisées. Et j'aime bien
comment je peux les noter dans Tâches au lieu du bloc-notes. » Sa capture :
une tâche « Camelia » dont les notes contiennent « faire des vidéos sur fond
Mera School » — quelque chose qu'il pourrait faire un jour, sans date ni
contour, qui encombre une liste censée dire quoi faire aujourd'hui.

L'onglet Tâches porte donc **deux vues**, une bascule en haut (`.seg`) :
« Tâches » et « Carnet », chacune avec son compte. Le carnet écrit dans le
document **`notes`**, celui qui existait déjà.

Quatre décisions à ne pas défaire :

- **Le carnet remonte ici, et l'ancienne porte est fermée.** L'espace de
  notes vivait derrière Moi → Projets depuis mai : **deux entrées en sept
  mois, dont une vide**. Enterré à trois taps, il n'a jamais servi.
  `NotesSection` et son entrée dans `MeHub` sont retirées. Deux portes pour
  la même pièce, c'est une porte que l'on n'ouvre jamais.
- **La même façon d'écrire que pour une tâche** — titre, projet, un grand
  champ de notes, un bouton Enregistrer. C'est exactement ce qu'il dit
  préférer au bloc-notes, et c'est ce qui fait qu'on y range quelque chose
  au lieu d'y penser. Pas d'enregistrement à chaque frappe comme dans
  l'ancien écran : une écriture Firestore par caractère, pour un document
  réécrit en entier à chaque fois.
- **Ce qui n'a pas de date n'en reçoit pas.** Une note ne porte ni
  `scheduledFor` ni `due`, ne va jamais sur l'accueil, ne déclenche aucun
  rappel, n'entre dans aucun score ni dans aucune médaille. C'est toute la
  différence avec une tâche : elle attend sans rien réclamer.
- **Les deux sens du passage, et le second compte autant que le premier.**
  « En faire une tâche » sort une note du carnet ; **« Mettre dans le
  carnet », dans la fiche d'une tâche, y range une fausse tâche**. Sans lui,
  celles qui ont motivé la demande resteraient des fausses tâches. Le
  passage conserve le titre, les notes et le projet, et l'écran bascule sur
  la vue d'arrivée : une chose qui disparaît d'une liste sans qu'on voie où
  elle va est une chose perdue (c'est la leçon du bandeau « Annuler »).

L'unique hiérarchie du carnet est **l'épingle** (`epingle`), un filet d'or à
gauche de la carte — pas un fond doré, qui remplirait l'écran de jaune dès
qu'il y a trois notes importantes. Le tri : épinglées d'abord, puis la plus
récemment modifiée.

Le champ `description` des anciennes notes n'est plus proposé à la saisie
mais reste affiché s'il existe : rien n'est migré, rien n'est perdu.

## Les objectifs ont une année (1er janvier 2027)

Nour : « remplacer la page 2026 des objectifs, la laisser toujours visible,
mais mettre 2027 principal ». L'année principale est celle du calendrier
(`anneeEnCours`), les années passées restent affichées dessous : en janvier
2028 la page tourne seule.

- Un objectif porte `annee`. Ceux d'avant 2027 ne l'ont pas :
  `anneeObjectif` la lit dans `createdAt`. Rien n'a été migré.
- **« Reprendre en 2027 » COPIE**, ne déplace pas : 2026 garde son résultat.
  La fiche s'ouvre avant d'enregistrer, sans l'ancienne échéance.
- L'assistant ne reçoit que les objectifs de l'année en cours.

## La montre est débranchée des statistiques (1er janvier 2027)

Nour : « si c'est toujours pas bon, enlève-le des statistiques ». Relevés du
9 au 31 décembre 2026 : 12 500 à 25 700 pas chaque jour reçu, nuits de 2 h 41
à 10 h 55. `MONTRE_FIABLE = false` (`src/App.jsx`) coupe tout à la source :
revue, liens, mois, assistant, rituel du soir, et le bandeau hebdomadaire
« note ton sommeil et tes pas » (jamais rempli, même source).

- **Rien n'est effacé** : `/api/health` continue d'écrire dans `health`.
- Les 48 nuits saisies à la main (avril à septembre 2026) comptent toujours.
- Ne remettre à `true` qu'après avoir comparé une semaine entière au téléphone.
  Les sections plus bas qui décrivent la montre valent pour ce jour-là.

## Ce qui se dit à l'écran, et ce qui n'a rien à y faire

Règle de Nour, le 7 décembre 2026 : **l'application doit se lire comme si
elle était présentée sur l'App Store.** Rien sur la plomberie — ni Raccourcis,
ni le serveur, ni Firestore, ni les abonnements. « Qu'est-ce que quelqu'un
aurait à faire de cette info ? »

Ce qui reste à l'écran, c'est ce qui change quelque chose pour lui :
l'écran Notifications dit les heures des rappels et, dans Safari, qu'il faut
ajouter Growth à l'écran d'accueil (sans ça le bouton ne marcherait pas). Le
bandeau d'erreur dit que les données sont intactes et que rien ne sera
écrasé ; le chemin Firebase exact est là mais en petit, parce qu'il est le
seul à pouvoir débloquer ça. Tout le « pourquoi c'est construit comme ça »
vit ici, dans ce fichier, et dans les commentaires du code.

## Rythmes d'habitudes (`freq`)

Trois formes, dans l'éditeur de routine :

- `daily` — tous les jours.
- `specific` + `days[]` — des jours précis (0 = dimanche).
- `quota` + `target` — **un rythme sans jour fixe** : « du sport trois fois
  par semaine ». Proposée chaque jour tant que l'objectif de la semaine n'est
  pas atteint, puis elle s'efface de la liste.

Une quatrième forme s'ajoute : `dates` + `dates[]` — **des dates saisies à la
main**, pour les trois jours de jeûne mensuels, qui ne tombent ni le même jour
de semaine ni la même date d'un mois sur l'autre. Rien n'est calculé, donc
rien ne peut se tromper ; en contrepartie, la liste est à remplir en début de
mois (l'éditeur affiche combien de dates restent à venir).

La semaine va de **lundi à dimanche** (`dowMon` ramène le dimanche en septième
position). Elle allait de dimanche à samedi jusqu'au 7 décembre 2026 : un
dimanche ouvrait une semaine neuve et remettait à zéro un objectif tenu du
lundi au samedi.

Deux fonctions, et il ne faut pas les confondre :

- `isApplicable(h, dk, comps)` — **proposée** : visible et cochable ce jour-là.
- `countsOn(h, dk, comps)` — **comptée** : entre dans le score de ce jour-là.

Pour `daily` et `specific` elles sont équivalentes. Pour `quota`, une habitude
non faite ne compte QUE si `quotaMustDo` est vrai, c'est-à-dire s'il ne reste
plus assez de jours dans la semaine pour tenir l'objectif. Sans cette
distinction, faire son sport lundi-mardi-jeudi ferait compter mercredi,
vendredi, samedi et dimanche comme des échecs — le score mentirait et
deviendrait décourageant. **Tout nouveau calcul sur les habitudes doit passer
par `countsOn`, jamais par `isApplicable`.**

`quotaDoneIn` compte la semaine ENTIÈRE, pas seulement jusqu'au jour affiché :
cocher après coup un jour passé doit libérer les jours suivants.

## Mettre une habitude de côté : pause, pas suppression

L'interrupteur de la liste des routines (`toggleActive`) ferme la période
active (`activeRanges`) et rouvre une nouvelle période à la réactivation.
Les jours de pause sortent du dénominateur du score : une blessure ou un
voyage ne dégrade donc rien. C'est le bon geste, et il ne fausse rien.

Ne jamais conseiller « laisse la case décochée » à la place : un jour décoché
est un échec comptabilisé.

La corbeille (`removeHabit`) est définitive et retire aussi les cases cochées
de cette habitude dans tout l'historique — sinon elles s'accumulent dans la
base sans que plus rien ne les lise.

## Le jardin (onglet « Jardin »)

Cinq plantes, une par domaine (`CATS`), qui poussent quand on tient et qui
fanent quand on lâche. Tout est recalculé à l'affichage : **rien n'est
stocké**, donc rien à migrer et rien à réparer si la règle change.

La règle, par domaine et par jour suivi : **≥ 60 % → +1**, **25–60 % → 0**,
**< 25 % → −3**. Le −3 est la demande de Nour mot pour mot (« si je me rate
une fois, je dois rattraper trois fois »). Paliers à 0/3/8/15/24/34, plafond
à 40.

Quatre décisions à ne pas défaire :

- **Un jour non suivi ne compte pas.** Un jour sans une seule case cochée et
  sans note du soir est neutre. Mesuré sur les vraies données : soixante-huit
  jours d'affilée en octobre-novembre 2026 sans ouvrir l'application. Les
  compter comme des échecs rendait le jardin mort au premier affichage, donc
  inutile. Rien n'est gagné à sauter un jour — la plante ne pousse pas non
  plus.
- **Le jour actif n'est jugé qu'à moitié.** Seul le bonus s'applique tant
  qu'il n'est pas clos : franchir 60 % fait pousser tout de suite, une
  journée encore vide ne fane pas à neuf heures du matin.
- **Un domaine sans habitude active aujourd'hui est en jachère**, jamais une
  plante morte — et on y affiche en transparence le palier qu'il avait
  atteint. Mettre ses routines de sport en pause ne doit rien détruire :
  c'est déjà vrai pour le score (`activeRanges`), ça doit l'être ici.
- **Les seuils ont été calés sur les vraies données**, pas choisis au doigt
  mouillé (`scripts/backup.mjs` puis rejeu hors ligne). Les relever rendrait
  le jardin inatteignable, les baisser le rendrait gratuit. Au 6 décembre
  2026 : Spiritual 34/40 (Fleur), Sport en jachère après être monté à 38,
  Health 1 (record 24), Discipline 0 (record 9), Business libre.

### Rendre l'évolution visible (17 décembre 2026)

« C'est bien parti mais je clique rarement dessus, ça ne me captive pas, je
ne sens pas l'évolution. » Il avait raison, et la cause était simple : la
page ne montrait que l'ÉTAT DU JOUR. Un palier bouge une fois tous les huit
jours ; entre les deux, l'écran était rigoureusement identique. Quatre
ajouts, et chacun répond à un manque précis :

- **Une jauge sous chaque plante** (`parcelle-jauge`) et « 5 vers Pousse ».
  « Germe » tout seul ne dit pas si on est au début du germe ou à un point
  de la pousse.
- **« Encore jouable ce soir »** : les domaines qui peuvent encore gagner
  leur point aujourd'hui, avec le nombre d'habitudes qui manquent
  (`manqueJour`, qui existait déjà et ne servait que dans la fiche). C'est
  la seule chose qui donne une raison de rouvrir la page avant minuit.
- **« La croissance »** : les cinq plantes **additionnées**, une seule ligne
  d'or sur tous les jours suivis, avec la variation sur trente jours. Une
  ligne par domaine avait été essayée : trois des cinq domaines partagent le
  même gris dans `CATS` et deux l'or, donc la légende était illisible — et
  DESIGN.md ne veut qu'un accent. Le détail d'un domaine vit dans sa fiche,
  avec ses paliers en traits horizontaux (là, ils ont un sens ; sous un
  total qui monte à deux cents, non).
- **Les médailles** (`medaillesDe`) : dix jalons calculés sur les données
  existantes, rien n'est stocké. L'important n'est pas celles qui sont
  gagnées, c'est **la prochaine** — celle dont il reste proportionnellement
  le moins à faire, avec sa jauge. Un jeton déjà gagné ne motive personne.
  Elles sont **touchables** : `title` ne s'affiche jamais sur un téléphone.

`e.trace` garde `[date, points]` par jour suivi. Les traces des cinq
domaines n'ont pas la même longueur (un domaine né plus tard en a moins) :
on les aligne **par la fin**, c'est-à-dire sur aujourd'hui.

Le ciel suit la **moyenne des sept derniers jours** (jour actif compris, donc
il s'éclaircit à mesure qu'on coche) : c'est ce que Nour a demandé, et c'est
la bonne échelle — une journée ratée ne doit pas effacer une semaine gagnée.

La barre d'onglets est repassée à **cinq pastilles** le 7 décembre 2026 :
« Moi » en est sorti (c'est le profil, on y va une fois par semaine) et vit
désormais en **bouton rond en haut à droite de l'accueil**, `.hero-moi`, là
où l'on cherche son avatar. Il est masqué ≥ 980 px, où la barre latérale
affiche les six destinations (`TABS` pour le côté, `TABS_BAS` pour le bas).
Les cinq pastilles tiennent à 58 px sur un iPhone mini : 5×58 + 4×8 + 2×12 =
346 px. Une sixième destination quotidienne redemanderait du rognage.

## L'accueil : une mosaïque, pas une liste (17 décembre 2026)

« J'ai vu aucune différence sur le UI » — et il avait raison : la refonte du
17 décembre avait porté sur Analyse et Jardin, pas sur l'accueil, la page
qu'il ouvre dix fois par jour. Elle était une LISTE : un chiffre, une ligne
de tâches, cinq cases grises portant un ratio et une barre.

Ce qui a été repris du planner de la vidéo (`growth-video-reference` en
mémoire), transposé au noir et or — sa charte passe avant la référence :

- **La mosaïque** (`.bento`) : deux colonnes, et une carte prend la largeur
  (`.l2`) quand son contenu la demande. C'est ce qui remplit l'écran sans
  l'allonger : la même matière sur deux colonnes tient sur moitié moins de
  hauteur.
- **Les cinq prières en haut**, sur toute la largeur, avec la rangée des
  sept jours (`SemaineJalons`, reprise de « /7 days this week »). C'est sa
  priorité numéro un et elle était noyée dans « Spiritual 2/5 ».
- **La frise des jalons** (`FriseJalons` : 1j · 3j · 7j · 14j · 30j · 90j)
  sur la série. Elle remplace la barre vers le record, qui était trompeuse
  au début : à 1 jour avec un record de 1, elle était PLEINE. Un chemin avec
  une prochaine étape dit la vérité et donne quelque chose à viser.
- **Le verre a vécu une journée.** Il se remplissait des pas, par analogie
  avec l'eau de la vidéo. Nour l'a fait retirer le soir même : « enlève les
  pas avec le verre, rends la nuit en plus petit car c'est toujours pas
  fiable, rends le discret. » Il a raison — un bel objet qui affiche un
  chiffre faux est pire qu'une ligne grise, parce qu'il le rend crédible.
  À la place, **`.veille`** : une ligne sobre, centrée, en gris, qui mène à
  Moi → Santé. Elle disparaît entièrement quand rien n'est arrivé ; une case
  vide inviterait à aller réparer une plomberie dont il ne veut plus
  entendre parler. Ne pas remettre un chiffre de montre en gros caractères
  tant que la source n'est pas horodatée.
- **Les habitudes dans la case repliée** (`.cat-apercu`), cochables sur
  place. Les cinq cases de domaine étaient la partie la plus pauvre de la
  page ; elles montrent maintenant leur liste, comme chaque carte de la
  vidéo montre la sienne. Le tap sur une ligne coche (`stopPropagation`),
  le tap sur l'en-tête ouvre la case.

La ligne de la montre sous le héros a été retirée : les cartes « Pas » et
« Nuit », juste en dessous, disent la même chose en mieux.

## Les médailles : des paliers par thème, et on n'en perd jamais une

Demandé le 17 décembre : « on ne peut pas perdre une médaille mais on peut en
chercher d'autres lorsqu'on en a eu une — si j'ai réussi l'abstinence 3 jours,
je vais chercher 7 jours, ensuite 10, ensuite 15 », et « on voit par colonne
chacun des domaines avec toutes les médailles que je peux explorer ».

Dix thèmes, une colonne chacun, avec son échelle de paliers : les prières, le
Fajr, le Coran, l'abstinence, No D, le sport, la constance, les soirs, le
jardin, les tâches. Les cinq premiers sont ceux qu'il a nommés. Rien n'est
stocké — tout est recalculé à l'affichage, comme le jardin.

Trois règles, et il ne faut en défaire aucune :

1. **Une médaille gagnée l'est pour toujours.** Toutes les mesures sont donc
   des RECORDS ou des TOTAUX, jamais un état courant. La première version
   calculait la meilleure série « sur les soixante derniers jours » : une
   série de dix jours en septembre sortait de la fenêtre en novembre et la
   médaille disparaissait. `meilleureSerieHabitude` balaie maintenant TOUT
   l'historique, et les jours où l'habitude n'était pas due ne cassent pas la
   série — mettre une routine en pause ne détruit rien, c'est déjà vrai pour
   le score et pour le jardin.
2. **Un thème, une échelle.** `PALIERS_SERIE` (3 · 7 · 14 · 30 · 60 · 100 ·
   180 · 365) pour des jours d'affilée, `PALIERS_TOTAL` (10 · 25 · 50 · 100 ·
   250 · 500) pour un cumul. On ne mélange pas les deux dans une colonne :
   l'une se perd quand on rate un jour, l'autre non. Les paliers sont
   resserrés au début — il faut qu'une médaille tombe dans la première
   semaine, sinon rien ne démarre.
3. **La prochaine d'abord.** Chaque colonne met en avant le palier visé, avec
   sa jauge, et « Au plus près » nomme le plus proche tous thèmes confondus.
   Un jeton déjà gagné ne motive personne.

**L'abstinence a deux colonnes, et c'est voulu.** « L'abstinence » compte la
plus longue SÉRIE (`streaks`, la profondeur) ; « No D » compte le TOTAL de
jours tenus (l'habitude cochée, le volume). Une rupture coupe la première et
ne touche pas la seconde : c'est ce qui fait qu'un mauvais mois n'efface rien.

`CIBLES_MED` fait la correspondance entre les thèmes et les habitudes réelles,
par leur nom — même principe que `PILIERS`. Un thème dont l'habitude n'existe
pas ne s'affiche pas du tout.

## Les trois familles de médailles (18 décembre 2026)

Nour, devant « LE FAJR — 10 jours d'affilée » : « ça veut dire que mon
maximum a été 10 jours, ou que je suis à 10 jours d'affilée ? Je ne suis pas
à 10 jours d'affilée de Fajr. Est-ce bien de faire que des streaks ? »

Il avait raison deux fois.

**Un : l'écran ne disait pas lequel des deux.** C'était le RECORD ; sa série
en cours était de 1. Chaque échelle affiche maintenant son chiffre vivant
sous le record — « en ce moment 1 » pour une série, « ces 30 jours 7 » pour
un rythme. Le chiffre vivant ne gagne et ne retire aucune médaille : il situe.

**Piège réglé au passage : le jour en cours ne casse pas la série.** Tant
qu'aujourd'hui n'est pas coché, la série repart de la veille. Sans cette
exception, une série de douze jours s'affichait à zéro tous les matins —
exactement le contraire de ce qu'une série doit faire.

**Deux : le tout-série est injuste.** Soixante et un Fajr derrière lui, et un
tableau qui ne compte que les suites lui répond « 1 ». Pire, le sport est en
`quota` (trois fois par semaine) : une série de jours consécutifs n'y veut
rien dire, et son « record » de 6 était un accident de calendrier.

Trois familles, donc, et chacune répond à une question différente :

| Famille | La question | Paliers |
|---|---|---|
| **Série** | Jusqu'où d'un seul tenant ? | 3 · 7 · 14 · 30 · 60 · 100 · 180 · 365 |
| **Meilleur mois** | Le plus de fois en 30 jours glissants | 10 · 15 · 20 · 25 · 30 |
| **Total** | Le cumul depuis l'ère | 10 · 25 · 50 · 100 · 250 · 500 |

Les trois sont des **records ou des cumuls**, donc la règle d'origine tient :
une médaille gagnée l'est pour toujours. Le meilleur mois est un record lui
aussi — dix-neuf Fajr en avril restent acquis en décembre.

Qui prend quoi (`medaillesDe`) :

| Thème | Série | Mois | Total |
|---|:-:|:-:|:-:|
| Les prières · Le Fajr · Le Coran | ● | ● | |
| L'abstinence | ● | | |
| No D | | ● | ● |
| Le sport | — | ● | ● |
| Les bonnes journées | | ● | ● |
| Les tâches | | | ● |

**Deux échelles par thème au maximum.** Une troisième tiendrait à l'écran et
ne dirait rien de neuf. L'abstinence garde la seule série (la profondeur) et
No D le volume : une rupture coupe la première et ne touche pas le second.

**Une quatrième échelle a été écartée après mesure : « ta meilleure
semaine » (3 · 5 · 7).** Sur ses vraies données elle est déjà à 7/7 pour les
prières, le Fajr ET le Coran — elle offrirait neuf médailles d'un coup sans
rien demander. Une récompense qu'on ne peut pas rater ne récompense rien.
Ne pas la remettre.

`meilleureFenetre(estFait, debut, ancre, largeur)` est une somme glissante
sur un tableau de 0/1, donc linéaire : elle tourne sur tout l'historique à
chaque rendu sans qu'on la remarque. Elle prend un prédicat et non une
habitude, pour servir aussi aux bonnes journées.

Vérifié dans l'application au moment du changement : prières 21 (en ce
moment 2) et meilleur mois 28 ; Fajr 10 (1) et 19 ; Coran 18 (13) et 29 ;
No D meilleur mois 19, total 12 ; sport meilleur mois 21 séances, total 0.
28 médailles gagnées sur 86.

## Sur ordinateur, la colonne s'élargit

Capture à l'appui, le 17 décembre : « le jaune est que sur une partie, c'est
pas beau, élargis tout proprement sur web pc. » `.growth-main` était bloqué à
920 px quelle que soit la largeur de l'écran. Sur un écran de 2 000 px avec la
barre latérale, le bandeau doré du héros flottait au milieu d'un grand vide
noir : il avait l'air d'une bande posée là par erreur, pas d'un en-tête.

1 200 px → colonne de 1 200 px ; 1 560 px → 1 440 px. **Le héros saigne
jusqu'aux bords de la colonne** par des marges négatives égales au padding :
les trois réglages (`.growth-main`, `.hero`, `.ciel`) doivent donc rester
accordés à chaque palier, sinon l'or déborde ou laisse une bande noire. Les
grilles s'élargissent en même temps (`.cat-grid`, `.med-grille`, `.bento`) :
sans ça les cartes s'étirent jusqu'à devenir des bandeaux vides.

## Le sommeil et les pas : la semaine, à la main (17 décembre 2026, le soir)

Après trois tentatives de synchronisation automatique — raccourci iOS,
plausibilité à la lecture, Health Auto Export — Nour a tranché : « enlève
sommeil et pas, avec le truc qu'on avait setup qui calcule. Maintenant chaque
fin de semaine tu me fais un rappel sur l'application, une bande tout en haut,
pour me dire d'envoyer mon screen de sommeil et de pas hebdomadaire moyenne
sur Google Health. »

Ce qui a été retiré de l'écran : la ligne de veille sur l'accueil, la carte
« Ta nuit » du rituel du soir (`ChoixNuit`), et l'écran Moi → Santé.
**Rien n'a été supprimé côté données ni côté serveur** : `/api/health`, le
document `health` et `lireHealthAutoExport` sont intacts, avec leurs tests.
Le jour où une source horodatée arrive, il n'y a qu'à rebrancher l'affichage.
Les 48 nuits saisies à la main entre avril et septembre continuent
d'alimenter le moteur d'associations par `sommeilH`.

Ce qui l'a remplacé : le document **`semaines`**, clé = le lundi
(`lundiDe`), valeur `{sommeil, pas, at}`. Il est dans `DATA_KEYS`, donc la
sauvegarde le ramasse.

Quatre décisions à ne pas défaire :

- **Deux champs, pas une photo.** Il a demandé à envoyer la capture et que
  l'application la lise. Le fournisseur gratuit annonce `"vision": false` et
  ne reçoit que du texte (vérifié sur `text.pollinations.ai/models` : un
  seul modèle, `openai-fast`). Construire l'envoi d'image aurait donné un
  bouton qui échoue une fois sur deux — exactement ce qui l'a épuisé avec
  Raccourcis. Il recopie deux nombres : quinze secondes, et ça ne peut pas
  se tromper. Un lecteur d'image se posera par-dessus sans toucher au
  stockage, le jour où une IA qui voit est branchée.
- **La semaine, pas le jour.** Google Health donne la moyenne hebdomadaire
  d'un coup d'oeil ; sept chiffres par semaine, personne ne les saisit.
- **Ces moyennes n'entrent PAS dans le moteur d'associations.** Une moyenne
  de semaine étalée sur sept jours fabriquerait sept valeurs identiques :
  une variable sans variance à l'intérieur d'une semaine, qui inventerait
  des paliers. Elles vivent dans `CorpsSection`, deuxième section de
  l'onglet Analyse, et chaque ligne se rouvre pour corriger une faute.
- **Le bandeau ne réclame qu'une semaine la première fois**
  (`semaineADemander`). Réclamer trois semaines d'affilée à quelqu'un qui
  n'en a jamais noté une, c'est un bandeau qu'on apprend à fermer sans le
  lire. Une fois qu'il en a noté une, on rattrape jusqu'à trois semaines en
  arrière, mais jamais avant la première renseignée. « Plus tard » n'écarte
  que pour la visite en cours : rien n'est stocké, donc rien à nettoyer.

## L'ère des médailles, et ce qui a été retiré

Nour, le 17 décembre : « y a beaucoup de choses qui étaient comptées avant la
nouvelle version de Growth, des stats que j'ai pas envie de réellement
compter ».

**`ERE = "2026-12-06"`** — la reprise de l'application, et aussi la date de
`streaks.abstinence.debut`, donc une seule origine partout.

- **Les TOTAUX repartent de l'ère** : No D, le sport, les bonnes journées,
  les tâches. La fiche de chaque colonne le dit à l'écran — sans ça, « No D
  12 » après « 57 » la veille passe pour une perte de données.
- **Les RECORDS courent sur tout l'historique** : vingt et un jours de
  prières d'affilée, c'est un fait, pas un cumul gonflé par un suivi
  approximatif. Effacer un record serait une punition.

Vérifié sur les vraies données au moment du changement : No D 57 au total →
**12 depuis l'ère**, donc le palier 10 gagné et 25 visé — exactement ce que
Nour décrivait. Les tâches ne portent `doneAt` que depuis le 17 décembre :
le compteur démarre donc à 0 et ne ment pas, au lieu d'afficher 69 tâches
dont aucune n'est datée.

**« Jours suivis » est devenu « Les bonnes journées » (≥ 75 %).** Sa
remarque : « juste un cocher je sais pas si c'est utile ». Il a raison — ça
récompensait l'ouverture de l'application, pas la journée tenue. 75 % est son
chiffre, et il est au-dessus du seuil de 70 % du récap : une bonne journée
doit vouloir dire quelque chose de plus que « correcte ». Échelle propre
(`PALIERS_JOURNEES` : 5 · 15 · 30 · 60 · 120 · 250), sinon la première
médaille est hors de portée pendant des mois. Mesuré : 8 depuis l'ère.

**Retirés** : « Les soirs » et « Le jardin ». Sa règle, et elle vaut pour
tout le reste : « on n'est pas là pour faire une application remplie d'infos
juste pour remplir, on veut l'essentiel ».

## L'accueil vivant (17 décembre 2026)

- **Les prières tiennent sur UNE ligne** (`.bt-serre`). La lettre du jour vit
  DANS la pastille, qui se remplit d'or quand c'est fait : 57 px au lieu de
  110 pour la même information. Dans une ligne serrée c'est le titre qui se
  faisait rogner en « PRIÈR… » — `.bt-serre .bt-t` ne cède plus, ce sont les
  pastilles qui rétrécissent.
- **L'aurore respire** : 18 s par cycle, 4,5 % d'amplitude. Plus rapide ou
  plus ample, ça devient un clignotement et ça fatigue en trois jours.
- **Un halo très lent derrière toute la page** (`.growth-column::before`,
  34 s) : on ne le voit pas, il empêche le noir d'être plat.
- **Le score monte** jusqu'à sa valeur en 600 ms (`useCompteur`), à
  l'ouverture et à chaque case cochée. C'est le SEUL chiffre animé de
  l'application : le score du jour est ce qu'on vient chercher.
- Les deux animations de fond s'arrêtent sous `prefers-reduced-motion`.

## Santé : montrer la matière brute — RETIRÉ le 17 décembre au soir

*L'écran a vécu quelques heures ; il est parti avec le reste de la montre.
Le texte reste ici parce que le raisonnement vaudra encore si la mesure
automatique revient un jour.*

« Même les pas n'étaient pas cohérents, c'était beaucoup trop, et même le
sommeil trop par rapport à ce qui était réellement. » Il avait raison, et il
ne pouvait pas le vérifier : les chiffres s'affichaient sans jamais dire d'où
ils venaient. `SanteSection` montre les quatorze derniers jours reçus, avec
ce que Growth en a fait — retenu, ou écarté, et pourquoi. C'est la seule
façon honnête de répondre à « es-tu sûr que ça va bien tracker » : il compare
avec l'app Santé, et on voit.

**La fenêtre d'une nuit sans horodatage est passée de 3 h – 14 h à
4 h – 10 h** (`NUIT_MIN` / `NUIT_MAX`, et les mêmes bornes dans
`api/health.js`). Les deux erreurs existent et viennent de la même cause —
des durées sans dates : une nuit coupée en deux donne 3 h 06, deux nuits
additionnées ou « au lit » compté comme dormi donne 10 h 55. Une nuit
**horodatée** (Health Auto Export) n'est jamais filtrée : on sait quand elle
commence et quand elle finit, donc il n'y a rien à deviner.

## La page Analyse : l'ordre, et pourquoi

Refondue le 17 décembre 2026. Elle faisait **onze écrans** (mesuré :
8 816 px sur un iPhone) ; elle en fait **2,4**. Tout ce qu'elle disait était
juste — et c'était le problème. Nour a écrit « je n'ai ni review hebdomadaire
ni mensuelle » alors que le récap existait depuis dix jours : il arrivait au
deuxième écran, sous le héros du mois, et il ne l'a jamais vu.

L'ordre, et il ne faut pas le défaire :

1. **« Ta semaine » / « Ton mois »** — la revue, avec un verdict en deux mots
   et les **conseils**. C'est la réponse à « comment je vais ».
2. **« Tes soirs »** — les cinq notes dans la durée et ses debriefs
   relisibles. Sa question, mot pour mot : « tous les soirs je donne des
   analyses de la journée, je ne sais pas où elles partent ». Elles partaient
   dans `journal` et plus personne ne les relisait. Un rituel qui ne rend
   rien s'arrête, et ce n'est pas de la paresse.
3. **« Tes tâches »** — trois chiffres et la plus vieille qui traîne.
4. **« Ce que je remarque »** — le moteur de liens.
5. **« Le détail du mois »**, replié — calendrier, habitudes, comparaison.

`periodeDe(echelle, recul, ancre)` calcule la période à **un seul endroit**,
dans `AnalyseTab`, et la passe au récap, aux soirs, aux tâches et aux
conseils. Deux calculs séparés, ce sont deux semaines différentes sur la même
page, et plus personne ne sait laquelle il lit.

## Les conseils : calculés, pas écrits par une IA

`conseilsDu()` rend **trois conseils au plus**. Déterministes, locaux,
gratuits, donc affichés à chaque ouverture. Une IA aurait pu les écrire ;
elle aurait aussi pu inventer un chiffre, et elle aurait coûté un quota.

**Leur ordre suit la hiérarchie de Nour (`PROFIL_NOUR`), pas l'amplitude des
écarts.** Une prière manquée passe devant un score de sport en hausse,
toujours. `PILIERS` fait la correspondance entre ses habitudes réelles et les
trois piliers : les prières (`5 Prières`, `Réveil Fajr`, `1 Verset`,
`Dhikr`…), l'abstinence (`No D`), l'action (`1h Work, Actions Concrètes`).

Trois choses à ne pas défaire :

- **Le conseil des prières nomme l'habitude « 5 Prières », pas le bloc.**
  Une première version additionnait les cinq habitudes spirituelles et
  affichait « 10 manquées sur 20 » : un chiffre qui ne désigne rien.
- **Il ne propose jamais la posture ni la récitation** tant qu'il en manque.
  C'est son échelle, dans ses mots : n'en rater aucune → toutes à l'heure →
  seulement ensuite la qualité.
- **`ruptureEtPrieres()`** croise la série d'abstinence et les prières sur
  **90 jours** — volontairement plus large que la période affichée, parce
  qu'une semaine où tout est tombé n'offre aucun jour sans rupture à quoi
  comparer. Cinq jours exigés de chaque côté, quinze points d'écart minimum.
  En deçà ce n'est pas un motif, c'est du bruit. C'est la question que Nour
  pose lui-même (« la masturbation je sais que ça joue beaucoup ») : on y
  répond avec ses jours, pas avec une opinion.

## Les analyses : « Ce que je remarque »

En haut de l'onglet Analyse. Le moteur croise toutes les mesures deux à deux
et n'affiche que les liens qui tiennent debout. Calcul **local, instantané,
gratuit, déterministe** : il tourne à chaque ouverture de la page, sans IA et
sans quota. L'IA pourra commenter plus tard ; elle ne calcule rien ici.

Variables (`variablesQuotidiennes`, dans `App.jsx`) : score global et par
domaine, les cinq notes du soir, sommeil / éveil nocturne / heure de réveil /
pas / énergie active / minutes d'exercice / FC au repos / VFC / respiration /
SpO2, travail profond, sport, dépenses, série d'abstinence, et les habitudes
une par une. Une variable n'entre que si elle est mesurée ≥ 25 jours et
qu'elle varie ; une binaire doit avoir au moins 8 jours dans chaque cas.

**Deux croisements ne sont JAMAIS testés**, parce qu'ils sont vrais sans rien
apprendre. C'est Nour qui l'a vu : « si je coche NO D, mon score de la
catégorie au-dessus augmente, ça paraît logique ».

1. **Une habitude avec un score, quel qu'il soit.** L'habitude est DANS le
   score global, et les scores de domaine montent ensemble les bons jours.
   Chaque habitude déclare donc `contient: tousScores`. (C'était déjà exclu
   pour son propre domaine ; les quatre autres passaient encore.)
2. **Deux choses qu'il décide toutes les deux** (monde `conduite`) qui ne
   résistent pas à la neutralisation décrite plus bas.

Chaque mesure porte un **`monde`** : `corps` (la montre), `ressenti` (les cinq
notes du soir), `conduite` (habitudes, scores, travail profond, sport,
abstinence), `argent`. Un lien qui TRAVERSE deux mondes apprend quelque chose ;
un lien à l'intérieur de `conduite` est presque toujours l'effet « ce jour-là
j'étais lancé ». L'ordre d'affichage suit ça : croisé d'abord, même monde
ensuite, deux habitudes en dernier.

Les filtres (`trouverLiens`, dans `stats.js`), et il ne faut en retirer
aucun :

1. **Benjamini-Hochberg sur TOUS les croisements tentés**, pas sur ceux qui
   ont passé le seuil de r. Mille croisements à 5 % = cinquante découvertes
   inventées. Le seuil d'amplitude (|r| ≥ 0,30) s'applique APRÈS la
   correction, jamais avant — sinon on corrige sur vingt tests au lieu de
   mille. C'est exactement le bug que les tests ont attrapé.
2. **Retrait du jour le plus extrême** : une seule journée bizarre suffit à
   créer un lien.
3. **Retrait de la tendance commune** : deux choses qui montent toutes les
   deux au fil des mois sont corrélées sans avoir de rapport.
4. **Neutralisation de l'effet « bonne journée »** (corrélation partielle
   `partielle()`, contrôle = le score global du jour de X). C'est le
   quatrième filtre, ajouté le 7 décembre 2026. Il est **obligatoire** pour
   une paire `conduite` × `conduite` — sans contrôle disponible, elle est
   refusée (échec fermé : afficher par défaut reviendrait à afficher
   exactement ce qu'on écarte). Pour une paire qui traverse deux mondes il
   est **calculé et dit sur la carte, sans filtrer** : le score du jour y est
   souvent un maillon de la chaîne (je me lève tôt → je coche plus → je dors
   mieux) et non un facteur caché ; neutraliser un maillon efface un lien
   réel. On ne neutralise jamais une paire qui contient déjà un score.

**« Croiser deux mesures »** (sous les cartes) ne filtre rien, et c'est
correct : quand Nour choisit lui-même la paire, il n'y a qu'UN test, donc
aucune pénalité pour tests multiples à appliquer — elle n'existait que parce
que la machine en avait fait huit cents. C'est ce qui répond à ses questions
précises (« mon sommeil joue-t-il sur mon humeur ») là où l'exploration se
tait. Les deux sens de lecture sont affichés, parce que c'est ainsi qu'il les
formule, et le calcul ne sait pas les distinguer. S'il choisit une paire
arithmétique (une habitude et un score), un bandeau rouge le dit.

**« Ce qui manque encore »** liste les mesures écartées faute de jours
(« Sommeil · 1/25 j »). Sans ça la page répond « aucun lien » à une question
qu'elle n'a jamais pu poser.

La fenêtre est **adaptative** : elle part de 90 jours et recule depuis le
jour actif jusqu'au dernier jour suivi trouvé, au maximum un an
(`LIENS_JOURS` = 90, `LIENS_JOURS_MAX` = 365). Une fenêtre fixe de 90 jours
ne trouvait rien, parce que les trois derniers mois de 2026 étaient presque
vides — alors que six mois de données existaient juste derrière. Une
première version s'arrêtait dès qu'elle tenait 60 jours suivis : elle
coupait au 27 juillet, c'est-à-dire **juste avant** les 48 nuits saisies à
la main. Ne pas remettre de plafond sur le nombre de jours suivis — le coût
du calcul est négligeable et la donnée manquante, elle, ne revient pas.

Chaque mesure porte aussi un **`sens`** (+1 monter est un progrès, −1
descendre l'est, 0 on ne juge pas). Il sert à l'expérience proposée sous
chaque carte : sans lui, une carte qui venait de montrer « se coucher tard
= prières manquées » proposait d'aller se coucher ENCORE plus tard. Un
conseil à l'envers est pire qu'une absence de conseil.

Deux habitudes cochées dans la même séance sont fortement liées sans rien
apprendre : elles ne sont pas cachées, mais passent après les liens qui
traversent deux domaines.

## Le récap (haut de l'onglet Analyse)

Une semaine ou un mois, comparé au précédent. Répond à la question de Nour
« tous les combien de temps il fait les analyses » : **il n'y a rien à
déclencher**, tout est recalculé à l'ouverture, comme le jardin. Rien n'est
stocké — donc rien à migrer, et une semaine de novembre consultée en mars
sera la vraie semaine de novembre, pas ce qu'on en avait cru sur le moment.

Quatre décisions à ne pas défaire :

- **Tout est en moyenne PAR JOUR**, jamais en total, sauf les comptages
  (jours suivis, jours ≥ 70 %, ruptures) qui portent `estCompte`. La semaine
  en cours a trois jours, celle d'avant en a sept : des totaux feraient
  reculer toutes les mesures du lundi au samedi, chaque semaine,
  mécaniquement. Les jours non écoulés sont exclus et la période est marquée
  « en cours ».
- **Chaque mesure porte un `sens`** : +1 quand monter est un progrès, −1
  quand c'est descendre (tension, éveil nocturne, FC au repos, dépenses,
  ruptures), 0 quand on ne juge pas (heure de réveil). Sans lui, « tension
  4,2 → 3,1 » s'afficherait en rouge alors que c'est exactement le but.
- **Trois jours mesurés de chaque côté au minimum** (`RECAP_MIN_JOURS`). Une
  moyenne de sommeil sur une nuit comparée à une moyenne sur trente donne un
  écart juste et mensonger.
- **L'écart se dit de trois façons**, et le pourcentage n'est le bon que dans
  un cas : en clair pour un comptage (« 1 j », pas « +9 % »), dans l'unité de
  la mesure quand on partait de zéro, en « ×15,6 » au-delà du triple.

Le classement se fait sur la variation RELATIVE : c'est la seule façon de
mettre dans la même liste +1 sur une note de 0 à 10 et +1000 pas.

Le bloc mensuel qui existait déjà plus bas (régularité, catégories,
habitudes) n'est pas touché : il compare les HABITUDES d'un mois à l'autre.
Le récap, lui, met côte à côte les quatre mondes — c'est ce que Nour
demandait (« est-ce que mon sommeil a de l'impact fort sur mon travail »).

## Ce que Growth sait de Nour (`PROFIL_NOUR`, dans `src/App.jsx`)

Dicté par Nour le 7 décembre 2026, dans ses mots. Ce texte part dans **tous**
les prompts — l'agent flottant et l'analyse du soir. Sans lui, l'IA traite
« les cinq prières » et « ranger la chambre » comme deux cases de même poids.

Sa hiérarchie, dans l'ordre :

1. **Les cinq prières, et de loin.** Obligation, et pour lui la source de
   toute réussite. L'échelle, sans sauter de marche : n'en rater aucune →
   toutes à l'heure → seulement ensuite la qualité (posture, récitation).
   Ne pas lui proposer de travailler la posture tant qu'il en rate.
2. **La masturbation et le porno** (les deux vont ensemble). C'est ce que
   mesure la série « abstinence » — l'étiquette reste neutre à l'écran parce
   que la carte est sur l'accueil, mais l'IA, elle, sait de quoi il s'agit.
   Il veut la ralentir en parallèle des prières, et pense lui-même que ça
   pèse sur le reste.
3. **Passer à l'action sur ses projets.** Son défaut, nommé par lui : il
   perfectionne au lieu de lancer, et reste inactif. Ce qu'il veut, c'est se
   jeter dans le travail — sites, communication, marketing, clients —
   plutôt que peaufiner. Une proposition qui ajoute de la préparation au
   lieu d'une action va contre ce qu'il demande.

Ne pas reformuler ce texte en « bonnes pratiques » ni l'adoucir : c'est son
jugement sur sa propre vie. S'il change, c'est lui qui le dira.

## Les compteurs de série (`streaks`)

`{abstinence: {debut, chutes:[dates]}}`. On stocke **la liste des chutes, pas
le compteur** : un compteur se désynchronise dès qu'on corrige le passé, la
liste se recalcule toujours juste. Une chute n'efface pas le record — c'est
tout l'intérêt. La carte est sur l'accueil, sous les routines : une série ne
vit que si on la voit tous les jours. La longueur de série alimente le moteur
d'associations (`abstinenceAu`).

**Piège, et il a déjà mordu deux fois :** `calcAbstinence` prend la SÉRIE
(`{debut, chutes}`), pas le document `streaks` qui la contient. Passé le
document, elle ne trouve pas `debut`, rend `null`, et la mesure disparaît des
analyses **sans le moindre message**. La série n'a donc jamais été croisée
avec rien jusqu'au 7 décembre 2026. Tout ce qui lit `streaks` passe désormais
par `serieAbstinence(streaks, jour)` ou `abstinenceAu(streaks, jour)`, qui
font le déballage ; ne pas appeler `calcAbstinence` directement depuis un
endroit qui a le document.

## Routines temporaires

Une routine peut porter `until` (une date). Après cette date, `isActiveOn`
renvoie faux : elle disparaît toute seule, sans rien supprimer, et le passé
reste vrai. Dans le gestionnaire elles vont dans un bloc « Terminées »
replié — **jamais barrées au milieu des autres** : une liste pleine de lignes
barrées pousse à supprimer, donc à perdre l'historique. Le barré a aussi été
retiré des routines en pause.

## Le sommeil : pourquoi dix nuits étaient fausses

Constaté le 17 décembre 2026 en relisant la base. Le raccourci tournait bien
— six jours entre le 6 et le 15 — mais le sommeil était faux sans que rien
ne le dise : **1 h 48 le 11 décembre, 3 h 06 le 14, 10 h 55 le 15**.

La cause n'est pas un réglage : **le raccourci envoie des DURÉES SANS
DATES** (« 4:00 », « 7:15:00 »…). Rien ne dit à quelle nuit un échantillon
appartient. Quand Apple Santé coupe une nuit en deux par un marqueur « au
lit », `parseSleepListes` ne retient que la dernière session — c'est-à-dire
la fin de la nuit. Aucun réglage dans Raccourcis ne corrige ça.

Trois réponses, et il faut les trois :

1. **On ne devine pas.** Une nuit sans horodatage dont le total sort de
   `NUIT_MIN`–`NUIT_MAX` (3 h – 14 h) est écartée **à la lecture**, par
   `nuitFiable()`. Rien n'est détruit : la nuit reste entière en base avec
   son brut, et le jour où on saura la relire elle revient toute seule.
   Le serveur marque en plus `douteux` à l'écriture, avec la raison.
   **Tout ce qui lit une nuit de la montre doit passer par `nuitFiable`** —
   l'accueil et l'agent IA affichaient « 1 h 48 dormi » sans sourciller.
2. **Health Auto Export.** `/api/health` lit son JSON
   (`lireHealthAutoExport`) : des mesures horodatées, postées toutes seules,
   sans Raccourcis. Le format est celui de HealthyApps
   (`help.healthyapps.dev/en/health-auto-export/export-format`), vérifié et
   figé par `scripts/test-health.mjs`, que `npm test` lance :
   `{data:{metrics:[{name, units, data:[{qty, date, …}]}]}}`, la date en
   `yyyy-MM-dd HH:mm:ss Z`, et `sleep_analysis` en **heures décimales**
   (`totalSleep`, `asleep`, `core`, `deep`, `rem`, `inBed`, `awake`,
   `sleepStart`, `sleepEnd`).
   Trois choses à ne pas défaire :
   - **Le lecteur rend UN OBJET PAR JOUR**, pas seulement le dernier. Un
     envoi qui couvre une semaine comble la semaine : c'est ce qui rattrape
     une coupure sans rien relancer à la main.
   - **La date est prise telle que le téléphone l'a écrite** (`jourHAE` ne
     garde que `yyyy-MM-dd`). La convertir en UTC ferait basculer la veille
     une nuit sur deux.
   - **Il reste tolérant et garde le brut dans `raw`** : plusieurs noms
     acceptés par champ, et une donnée mal lue n'est jamais une donnée
     perdue.
   Côté iPhone : Export → Automated → New Automation → **REST API** +
   **JSON**, Data Type **Health Metrics**, **Summarize Data** activé avec un
   regroupement **par jour** (c'est ce réglage qui supprime le double
   comptage), **Batch Requests** activé, le jeton dans **HTTP Headers**
   (`x-growth-token`). Les automatisations demandent la version **Premium**
   de l'app (24,99 $ à vie ou 6,99 $/an) — l'export manuel, lui, est inclus
   dans Basic.
3. **La saisie à la main revient**, dans le rituel du soir (`ChoixNuit`,
   carte « Ta nuit »). Depuis le 6 décembre il n'y avait plus AUCUN moyen de
   noter une nuit : la carte Sommeil avait quitté l'accueil et la montre
   devait prendre le relais. Deux taps, à la demi-heure près, là où Nour est
   déjà tous les soirs. Écrit dans `body[jour].sleep`, là où vivent déjà les
   48 nuits d'avril à septembre — pas un nouveau champ : une deuxième façon
   de noter la même chose est une façon de ne plus savoir laquelle fait foi.

## Montrer l'application à quelqu'un (19 décembre 2026)

Nour : « au cas où je suis avec quelqu'un à qui je veux présenter l'app et je
ne veux pas montrer la partie abstinence, et pareil pour prière, les faire
cacher ensemble. » Un interrupteur dans Moi → Sécurité (`DISCRET_CLE`), et
trois décisions :

- **Un seul interrupteur pour les deux cartes.** Au moment où l'on tend
  l'écran, on n'ouvre pas un panneau de réglages pour cocher ligne par ligne.
- **On cache, on n'efface pas.** Les cases restent cochées, la série continue
  de courir, les scores, le jardin, les médailles et les analyses ne bougent
  pas d'un chiffre. Une démonstration de deux minutes ne doit pas trouer
  l'historique.
- **En local, par appareil**, comme le code et le répit. Le rideau tiré sur
  le téléphone qu'on tend ne se tire pas sur les autres, et rien de ce sujet
  n'a besoin de partir dans la base. L'interrupteur prévient à l'écran qu'il
  reste tiré jusqu'à ce qu'on le rouvre.

## Pièges connus

- **Une transformation identité casse `position:fixed`.** Les blocs de la
  mosaïque entrent par l'animation `fadeIn`, qui finit sur `transform:none` —
  mais le navigateur calcule `matrix(1, 0, 0, 1, 0, 0)`, une identité qui ne
  déplace rien et qui suffit pourtant à faire de la cellule le repère de tout
  ce qui est `fixed` dedans. La feuille de l'abstinence s'ouvrait donc à
  cheval sur l'écran : mesurée à 544 × 250 px au lieu de 594 × 869, avec un
  panneau de 799 px qui débordait au-dessus, sans titre ni bouton de
  fermeture. **`Modal` est posé dans `<body>` par `createPortal`**, hors de
  portée de tout ancêtre. Ne pas « simplifier » en le remettant dans l'arbre :
  la prochaine carte animée ramènerait le bug, ailleurs.

- **`useFS` écrit SANS `{ merge: true }`, et c'est voulu.** Firestore fusionne
  les maps en profondeur : avec `merge`, une clé retirée de l'objet local
  restait indéfiniment en base. On écrivait des suppressions qui ne
  supprimaient rien — une journée effacée revenait au rechargement, et la
  tuile Énergie gardait des valeurs orphelines. Le document ne contient qu'un
  champ `v`, toujours réécrit en entier : l'écraser est exact. Ne pas
  « rétablir » le merge. Le garde-fou contre l'écrasement n'est pas le merge,
  c'est le refus d'écrire tant que l'état local n'est pas hydraté.

- **Le jour actif n'avance qu'à la clôture d'une journée** (modal de l'onglet
  Today). Si Nour cesse de clore, tout ce qu'il note part à l'ancienne date.
  Au 6 décembre 2026, son jour actif accusait 68 jours de retard.

- **La base est unique.** Le serveur local et le site déployé écrivent dans
  le MÊME Firestore, sur le MÊME identifiant `ndz_nexus`. Il n'y a pas de
  base de test. Toute case cochée en local modifie les vraies données.
  Ne jamais lancer un script d'écriture « pour voir ».

- **Sonder le bon chemin.** Interroger `users/ndz_nexus` renvoie un 403
  trompeur : les règles Firestore couvrent `users/{uid}/data/{clé}`, pas le
  document parent. Un contrôle doit viser un document de données réel.
  C'est l'erreur qu'a faite la première version du script de contrôle.

- **La configuration Firebase est en dur dans `src/App.jsx`** (lignes 9-16).
  C'est normal et voulu pour une application web Firebase : ces valeurs sont
  publiques par conception, la protection vient des règles Firestore, pas du
  secret de la clé. Ne pas « sécuriser » ça en les déplaçant dans un `.env` :
  Vite les réinjecterait de toute façon en clair dans le bundle.

- **En revanche, la base est ouverte en lecture sans authentification.**
  Le repo est public, le chemin est donc connu de tous. Tant qu'il n'y a pas
  d'authentification, n'importe qui peut lire ces données. À arbitrer avec
  Nour avant d'y mettre quoi que ce soit de sensible.

- **Cache local IndexedDB.** `useFS` hydrate d'abord depuis le cache, puis
  depuis le serveur, et REFUSE toute écriture tant qu'aucun instantané réel
  n'est arrivé. C'est le garde-fou qui empêche les valeurs par défaut
  d'écraser les données du cloud. Ne pas le contourner.

- **Bandeau d'état.** Si Firestore refuse la lecture, l'application affiche
  un bandeau rouge « Accès Firestore refusé » avec la marche à suivre, et
  bloque les écritures. Pas de bandeau = tout va bien.

- **Deux SVG identiques sur la même page = le second est invisible.** Les
  dégradés sont référencés par `url(#id)`. Deux instances du même composant
  déclarent le même identifiant, le navigateur retient le premier — et si ce
  premier est dans un bloc `display:none` (la barre latérale sous 980 px), la
  peinture n'existe pas : l'élément est là, à la bonne taille, et ne se voit
  pas. C'est arrivé au logo. La parade est dans `Logo` : un identifiant par
  instance, avec `useId()`.

- **Un style inline bat toujours la feuille.** Le bouton flottant posait
  `display:"flex"` en inline ; le `display:none` de la règle média ne le
  cachait pas. Si un élément refuse de disparaître, chercher l'inline.

- **Le rechargement à chaud ne marche pas sur `src/App.jsx`.** Firebase y est
  initialisé au niveau du module ; au rechargement Vite, `initializeFirestore`
  relance et lève, le module n'est pas remplacé, et **la page continue de
  tourner sur l'ancien code**. On croit alors qu'une correction n'a rien
  changé alors qu'elle n'a jamais été chargée. Après chaque modification :
  rechargement COMPLET de la page.

- **ESLint ne détecte pas les variables non définies ici.** `no-undef` n'est
  pas actif : un `today` oublié passe le lint et casse l'écran à l'exécution.
  Le vrai contrôle, c'est d'ouvrir la page.

- **La carte Sommeil a quitté l'accueil** (6 décembre 2026). Avec elle sont
  parties les fonctions qui réglaient réveil et coucher — et qui
  déclenchaient les fenêtres de routine matin/soir, aujourd'hui
  inaccessibles. Le modèle de données est intact : tout revient avec la
  section sommeil alimentée par la montre. Le code est dans l'historique git.

- **Le sommeil a DEUX sources, et il faut toujours passer par les
  fonctions.** `health[jour].sleepMin` (la montre) et `body[jour].sleep` /
  `bedTime` / `wakeTime` (saisi à la main, du temps où la carte Sommeil
  existait). Tout ce qui lit une nuit passe par `sommeilH(dk, health, body)`,
  `leverH(...)` ou `coucherH(...)` : la montre d'abord, la saisie manuelle
  ensuite. Le code qui ne regardait que `health` ignorait **48 nuits
  saisies à la main entre le 23 avril et le 29 septembre 2026** — la tuile
  « Sommeil moyen » affichait « — » depuis toujours, l'agent IA répondait
  « ? » quand on lui demandait le sommeil, et le moteur d'associations n'a
  jamais vu une seule nuit. La donnée était là, intacte, depuis des mois.
  `coucherH` décale les heures de 18 h (`DEPUIS`) pour que minuit et demi
  soit « plus tard » que 23 h et non « seize heures plus tôt » ; `fmtCoucher`
  fait le chemin inverse pour l'affichage.

- **Les tâches ne portaient pas de date de fin.** `doneAt` n'est écrit que
  depuis le 17 décembre 2026 : avant, rien ne notait QUAND une tâche avait
  été cochée, donc « terminées cette semaine » n'était pas calculable. Tout
  ce qui compte des tâches finies doit vérifier qu'au moins une porte
  `doneAt`, sinon il affiche « — » au lieu de zéro.

- **Un seul fichier de 7 800 lignes.** Avant d'éditer `src/App.jsx`, repérer
  la section par `grep -n` plutôt que de lire le fichier entier.

- **Le bundle fait 786 Ko** (235 Ko gzip) et Vite le signale à chaque build.
  C'est connu, ce n'est pas une régression.

- **Une longueur sans unité en CSS fait jeter la déclaration ENTIÈRE**, sans
  le moindre message. `margin-bottom:14` (au lieu de `14px`) ne met pas de
  marge et n'en signale rien : la jauge de catégorie est restée collée à la
  première habitude. Si un espacement « ne prend pas », vérifier l'unité
  avant de chercher ailleurs.

- **Un accent grave dans un commentaire CSS casse le build.** La feuille est
  injectée par un littéral `<style>{` + accent grave + `…}`. Un accent grave
  à l'intérieur — même dans un commentaire — ferme le littéral et le build
  échoue sur une erreur de syntaxe sans rapport apparent.

## Sauvegardes

`node scripts/backup.mjs` écrit un JSON horodaté dans `backups/` (ignoré par
git). Lecture seule, ne touche à rien. À lancer avant tout changement qui
touche à la façon dont les données sont écrites.

Il n'existe **volontairement pas** de script de restauration : une
restauration ne doit jamais pouvoir partir toute seule.

## Ce que Nour doit faire lui-même

1. **Protéger la base.** L'application n'a aucune authentification : les règles
   Firestore autorisent forcément la lecture ET l'écriture à qui connaît le
   chemin, et le repo est public. Un mot de passe est prévu, après les
   améliorations en cours. En attendant, les sauvegardes sont le filet.
2. **Remettre son jour actif à aujourd'hui** s'il veut que ce qu'il note
   tombe à la bonne date (bouton dans l'onglet Soir).
3. **Décider pour l'IA** : rester en gratuit avec une analyse toutes les
   45 secondes, ou poser une `AI_API_KEY` sur Vercel.
4. **Déployé le 6 décembre 2026** (commit `a2ff7c7`) : rituel du soir, dictée
   de tâches, relais IA, correction du merge. Vérifié en ligne, relais IA
   compris. Rappel : tout push sur `main` redéploie dans la minute.

## Ce qui reste à construire (demandé, pas encore fait)

- **Gamification** : une maison / un être vivant qui se construit ou se
  dégrade selon la régularité, pour rendre la progression visible.
- **Montre connectée** : récupérer le sommeil et l'activité. Attention, c'est
  un chantier administratif autant que technique — l'ancienne API Fitbit est
  **fermée depuis le 2 novembre 2026**, remplacée par la Google Health API,
  dont les autorisations sont « restreintes » et demandent une vérification
  Google. Les anciens jetons ne sont pas réutilisables.
- **Un commentaire d'IA sur le récap** : les chiffres et les comparaisons
  sont faits et justes ; ce qui manque, c'est la phrase qui les relie. À ne
  brancher qu'après une clé payante (le gratuit est à une réponse toutes les
  45 secondes) et à conserver par période, sinon chaque ouverture rebrûle du
  quota pour redire la même chose.

## Note sur la machine précédente

Développé sur un PC Windows auquel Nour n'a plus accès. Le clone GitHub
donne 100 % du code : une seule branche, aucun secret hors du repo, aucune
variable d'environnement sur Vercel. Rien n'a été perdu, hormis d'éventuels
commits jamais poussés depuis ce PC.
