# Growth — le système visuel

Noir et or. Une seule couleur d'accent, du mouvement sobre, et rien qui
ralentisse le défilement.

Ce fichier est la référence : avant d'ajouter une couleur, une taille de texte
ou un rayon, on regarde ici. Tout ce qui n'y figure pas est une dérive.

---

## Les trois règles

**1. Un seul accent.** L'or dit « fait, acquis, récompense ». Le rouge dit
« manqué, en retard ». Tout le reste est du blanc à différentes opacités.
C'est cette retenue qui rend l'interface sobre — pas le nombre d'effets.

**2. Le flou coûte cher.** `backdrop-filter` oblige le navigateur à refiltrer
le fond à chaque image. Sur une liste de vingt lignes qui défile, un téléphone
décroche. Donc : flou uniquement sur le châssis fixe et peu nombreux
(en-tête, barre d'onglets, feuilles, calques modaux) → classe `.glass`.
Les cartes et les lignes de liste utilisent `.surface` : un dégradé opaque et
un filet. Sur fond noir l'œil ne fait pas la différence.

**3. On n'anime que `transform` et `opacity`.** Ce sont les deux seules
propriétés que le compositeur traite sans refaire la mise en page. Une seule
courbe, `--spring` (celle d'iOS), pour que tout le mouvement vienne de la
même main.

---

## Couleurs — `C` dans `src/App.jsx`

| Rôle | Jeton | Valeur |
|---|---|---|
| Fond de page | `C.bg` | `#08080A` |
| Champs de saisie | `C.bg2` | `#111114` |
| Carte opaque | `C.cardS` | `#17171B` |
| Carte imbriquée | `C.card2` | `#121216` |
| Filet | `C.border` | `rgba(255,255,255,.07)` |
| Filet appuyé | `C.border2` | `rgba(255,255,255,.13)` |
| Texte | `C.text` → `C.text4` | `#F5F5F7` → `#48484E` |
| **Accent** | `C.gold` | `#FFC94A` |
| Accent profond | `C.goldD` | `#E0A52E` |
| Accent pâle | `C.goldL` | `#FFE8A8` |
| Négatif | `C.red` | `#FF453A` |
| Priorité moyenne | `C.orange` | `#FF8A3D` |

`C.green`, `C.greenD`, `C.greenG` sont des **alias historiques de l'or**.
Des dizaines d'endroits disent `C.green` pour « bon » ; les renommer un par un
n'apporterait rien et risquerait d'en oublier un.

Texte posé sur un fond or : **toujours `ON_GOLD` (`#1A1300`)**, jamais blanc,
jamais un `#0a0a0a` neutre qui tire au gris sur du doré.

`GOLD_RGB = "255,201,74"` sert à écrire les `rgba()` des lueurs.

---

## Typographie

```js
const FONT = '-apple-system, BlinkMacSystemFont, "SF Pro Text", …'
```

**SF Pro**, la police d'iOS, déjà installée sur iPhone et sur Mac : on la
demande par son nom système et on l'obtient, à l'identique, sans télécharger
un octet.

**Inter a été retirée volontairement.** Très bonne police, mais devenue la
signature des interfaces générées : la voir, c'est déjà deviner comment la
page a été faite. Elle coûtait en plus une requête bloquante vers Google
Fonts à chaque ouverture. Ne pas la réintroduire.

Échelle `T` : `large` 32 · `title` 22 · `head` 17 · `body` 15 · `sub` 13 ·
`foot` 12 · `caption` 11. Le suivi se resserre quand la taille monte.

**Plancher à 11 px.** C'est Caption 2, le plus petit style d'iOS. Rien en
dessous — du 9 px dans une interface, c'est illisible et ça se voit.

`T.num` (`tabular-nums`) sur tout chiffre qui change : sans ça, un score qui
passe de 9 à 10 fait sauter toute la ligne.

---

## Formes et mouvement

Rayons `R` : `sm` 10 · `md` 14 · `lg` 18 · `xl` 24 · `pill` 999.

Courbes : `--spring: cubic-bezier(.32,.72,0,1)` pour tout ce qui arrive ou
glisse ; `--quick: cubic-bezier(.4,0,.2,1)` pour l'enfoncement d'un bouton.
Enfoncement : `scale(.965)` en 130 ms. Entrée d'écran : `.stagger`, les blocs
arrivent décalés de 40 ms — c'est le décalage qui donne la fluidité, pas la
durée.

`prefers-reduced-motion` coupe tout, sans rien casser.

Cibles tactiles : 42 px minimum (`Btn`), 44 px pour un contrôle isolé.
Champs de saisie à **16 px minimum** : en dessous, iOS zoome à la saisie.

**Toujours l'unité.** `margin-bottom:14` n'est pas une marge de 14 px, c'est
une déclaration invalide : le navigateur la jette en entier, en silence. La
jauge de catégorie est restée collée à la première habitude à cause de ça.
Un espacement qui « ne prend pas » : regarder l'unité avant tout le reste.

**Pas d'accent grave dans un commentaire CSS.** La feuille vit dans un
littéral de gabarit à l'intérieur de `src/App.jsx` ; un accent grave, même
en commentaire, le ferme et casse le build.

---

## Les pièces

- **`.surface`** — la matière de tous les jours (cartes, lignes).
- **`.glass`** — le vrai verre, châssis fixe uniquement.
- **`.pill-row`** — une ligne d'habitude : libellé, puis une coche ronde.
  `.done` l'éclaire de l'intérieur par la gauche.
- **`.hero` / `.hero-aura`** — la signature, en haut de l'accueil. Deux
  états, **pas un dégradé continu** :
  - sous 70 % c'est la **nuit** — fond noir, lueur dorée sourde, encre claire ;
  - à partir de 70 % **le jour se lève** — fond jaune-blanc sur toute la
    hauteur du héros, fondu au noir pile à la jonction des habitudes, encre
    sombre.

  **Pourquoi une bascule et pas un dégradé.** Un chiffre géant posé sur un
  fond dont la clarté suit ce même chiffre est illisible quelque part : il
  existe forcément un point où le fond n'est ni assez clair pour de l'encre
  sombre, ni assez sombre pour de l'encre claire. Mesuré à 75 % avec un
  dégradé continu : brun-olive, score illisible. La bascule supprime le
  problème — les deux états sont lisibles, seule la demi-seconde de
  transition ne l'est pas, et on ne s'arrête pas dans une transition.
  Effet voulu : franchir 70 % allume l'écran.

  L'intensité varie quand même À L'INTÉRIEUR de chaque état (`force`), donc
  100 % brille plus que 75 %, et 50 % rayonne plus que 10 %.

  Les deux couches du dégradé tiennent leur valeur sur un **plateau** (44 %
  et 40 %) avant de s'éteindre : sans lui, un dégradé radial perd la moitié
  de son opacité à mi-rayon et le fond derrière le chiffre devient sale.

  Variables : `--aura-h`, `--aura-a`, `--aura-white`, `--aura-rgb`.

- **`PageHero`** — le même héros, en version sobre, en haut de Tâches,
  Le soir, Analyse et Moi. Une page qui s'ouvre sur un titre de 22 px aligné
  à gauche, à côté d'une page qui s'ouvre sur un chiffre centré de 100 px,
  ne se ressemblent pas : l'application a l'air faite en deux fois. Sans
  valeur, le titre passe en 30 px centré (`.page-titre`).
- **La semaine** (`.hero-week`) remplace les flèches de navigation : sept
  jours **glissants** qui finissent par aujourd'hui, teintés par leur score,
  qui montrent ET qui naviguent. Pas la semaine du calendrier : elle est à
  moitié vide le mardi et ne répond pas à la question qu'on se pose en
  ouvrant l'app — est-ce que je fais mieux que ces derniers jours ?
- **`.cat-grid`** — les domaines en cases, deux par ligne, repliées par
  défaut ; la case ouverte prend toute la largeur **à sa place dans la
  grille**, pour que rien ne saute.
- **`.seg`** — segmenté iOS : la pastille **glisse**, elle n'apparaît pas.
- **Barre d'onglets** — **cinq** pastilles rondes posées sur le noir. Elles
  ont été six avec le Jardin, le temps que « Moi » en sorte : six obligeaient
  à les rogner à 52 px sur un iPhone mini, cinq tiennent à 58. Le profil est
  devenu **`.hero-moi`**, un bouton rond en haut à droite de l'accueil — la
  place où l'on cherche son avatar. Il emprunte la matière de `.hero-chip`
  (noir translucide, texte clair) pour la même raison : lisible sur la nuit
  comme sur l'or vif du mode jour, sans un seul conditionnel. Il disparaît
  ≥ 980 px, où la barre latérale reprend les six destinations.
  L'onglet actif est **or**. Il a été blanc tant que l'assistant occupait la barre
  (deux pastilles dorées voisines sont indistinguables) ; l'assistant parti,
  la raison tombe.
  Une feuille ouverte fait **descendre la barre hors de l'écran**
  (`body.feuille-ouverte`) : elle recouvrait les boutons de validation, qui
  étaient affichés mais inatteignables.

- **Le jardin** (onglet Jardin) — cinq parcelles, une par domaine, et un
  ciel qui suit la semaine. Deux règles de dessin y tiennent tout :
  - **il est OR, pas vert.** Un carré de verdure dans une application noir et
    or serait une pièce rapportée ; les feuilles sont en or sombre, les
    fleurs en or vif. Sur du noir, c'est de la feuille d'or.
  - **le cadre de chaque plante suit la plante** (`viewBox` calculée) et la
    grille aligne les buttes par le bas (`align-items:end`). Avec un cadre
    fixe, une graine flottait au milieu de 80 % de vide : les parcelles
    s'éloignaient et le jardin redevenait une liste.

  Le ciel est un seul dessin piloté par un seul nombre, de 0 à 1 : étoiles,
  halo, lune et nuages en découlent. Les nuages sont **floutés**
  (`feGaussianBlur`) — sans ça, le banc qui passe devant la lune se lit
  comme un anneau de Saturne.

- **Les cartes de liens** (`.lien`, Analyse) — une carte dit UNE chose, dans
  cet ordre : le titre en langue naturelle, la phrase avec les deux chiffres,
  deux barres qui montrent l'écart, l'expérience à faire, puis les réserves
  en petit. Le coefficient de corrélation est le dernier élément, derrière un
  bouton : c'est la justification, pas l'information.
  Les barres sont **relatives l'une à l'autre**, pas à un maximum absolu —
  ce qu'on compare, c'est l'écart entre les deux groupes.

- **Le récap** (`.rec-*`, en haut d'Analyse) — un segment Semaine / Mois, une
  navigation ‹ ›, puis **deux colonnes avant tout tableau** : ce qui a
  progressé en or, ce qui a reculé en rouge. C'est l'ordre qui compte : un
  tableau de vingt lignes ne se lit pas, et ce qu'on veut savoir en ouvrant
  la page, c'est où regarder. Le détail complet est derrière un « Voir les
  N mesures » — il est là pour vérifier, pas pour être lu.
  La couleur suit le `sens` de la mesure, pas le signe de l'écart : une
  tension qui baisse est **or**.

- **« Croiser deux mesures »** (`.croix-*`, sous les cartes) — deux listes
  groupées par monde, un segment même jour / la veille, puis la réponse. Elle
  s'ouvre par un **verdict en un mot** (Net, Visible, Une tendance, Rien de
  visible) et non par un chiffre : c'est l'état de la question, et le r et le
  p viennent après, en petit. Les deux sens de lecture sont deux blocs
  distincts, avec leur étiquette en capitales — c'est la même statistique vue
  des deux bouts, et les séparer est la seule façon de rendre l'ambiguïté
  visible plutôt que de choisir un sens à la place du lecteur.
  Le nuage de points **disparaît quand les deux mesures sont des oui/non** :
  quatre points dans quatre coins ont l'air d'une information et n'en sont
  pas une.

- **Pas de barre en haut.** Elle floutait le contenu qui passait dessous et
  coupait l'aurore à l'endroit où elle doit être la plus vive. La marge haute
  de toutes les pages est la variable **`--top`**, encoche comprise ; le
  héros l'annule par une marge négative pour aller toucher le bord de
  l'écran. C'est la seule valeur à changer pour régler la respiration du
  haut.

---

## La marque

Une pousse : une tige qui monte, deux feuilles qui s'ouvrent, en ruban doré
(bord sombre, cœur vif, reflet pâle). La feuille droite est plus haute et plus
grande — une plante n'est jamais symétrique, et c'est ce déséquilibre qui
l'empêche de ressembler à un pictogramme.

- `public/icon.svg` — tuile arrondie, pour le favicon et le manifeste.
- `public/apple-touch-icon.png` — **tuile carrée** : iOS applique lui-même son
  masque arrondi, et une icône déjà arrondie se retrouve rognée deux fois,
  avec un liseré noir sur l'écran d'accueil.
- `Logo` dans `App.jsx` — par défaut la pousse **seule**, sans tuile : à 28 px
  sur un en-tête noir, une tuile noire ne se voit pas.

Regénérer les PNG depuis le SVG (macOS, aucun outil à installer) :

```bash
qlmanage -t -s 1024 -o /tmp public/icon.svg && sips -Z 512 /tmp/icon.svg.png --out public/icon-512.png
```

---

## À éviter — relevé sur [impeccable.style/slop](https://impeccable.style/slop)

Ces motifs trahissent une interface produite sans décision :

- du verre partout plutôt qu'au bon endroit ;
- un filet d'un pixel doublé d'une ombre large et diffuse sur chaque carte ;
- des cartes dans des cartes dans des cartes ;
- une étiquette minuscule en capitales posée au-dessus de chaque titre ;
- du texte d'interface sous 11 px ;
- un bandeau de couleur sur le côté d'un élément déjà arrondi ;
- la même information dite trois fois (une pastille, un liseré, un badge) ;
- des dégradés violet-bleu, des lueurs néon.

Le dernier point est le plus utile au quotidien : **avant d'ajouter un signal
visuel, vérifier que l'information n'est pas déjà donnée ailleurs.**

## Le resserrage du 19 décembre 2026

Nour a envoyé un guide de style « Linear » en demandant de s'en inspirer. Il
contredisait la charte sur trois points — Inter, un primaire violet, un accent
bleu — et DESIGN.md relève justement les dégradés violet-bleu comme un motif
d'interface produite sans décision. On n'a donc rien pris de sa palette ni de
sa typographie. Ce qu'il fait bien, en revanche, c'est le *métier* : des
surfaces sombres qui ne brillent pas, un filet d'un pixel qui se voit, des
angles francs, et une réponse immédiate à la souris. Quatre réglages, tous
dans les jetons :

- **Rayons resserrés d'environ 20 %** : `R` passe de 10/14/18/24 à
  8/12/16/20. C'est le réglage qui change le plus l'impression d'ensemble —
  un angle franc se lit comme un outil, un angle très rond comme un jouet.
  On ne descend pas aux 6/8/12 d'une application de bureau : Growth s'ouvre
  sur un iPhone, et les formes d'iOS restent la référence.
- **Filets relevés** : `.07` → `.09`, `.13` → `.16`. À 7 % le filet
  disparaissait sur le noir et c'était l'ombre qui faisait le bord, donc un
  bord flou.
- **`.surface` aplatie** : l'arête de lumière intérieure est retirée et le
  dégradé réduit de moitié. Elle disait la même chose quatre fois — dégradé,
  filet, arête, ombre — ce qui est précisément le motif « un filet d'un pixel
  doublé d'une ombre large » listé plus bas.
- **Survol réservé à la souris** (`@media (hover:hover) and (pointer:fine)`).
  Sur un téléphone un `:hover` se colle après le tap et la ligne reste
  allumée. Le geste est le plus discret possible : le filet s'éclaire, rien
  ne bouge — sur une liste de vingt lignes, un soulèvement fait une vague.

**Et le bandeau de priorité des tâches est parti.** Chaque carte portait un
liseré de trois pixels, rouge ou orange, à côté d'une pastille qui disait
déjà « HAUTE » ou « MOYENNE ». La même information deux fois, et quinze
lignes rayées de rouge font une liste qu'on cesse de lire. La pastille suffit.
L'étiquette « en retard » reste : elle, dit autre chose.

## Le toucher (17 décembre 2026)

Chaque bouton s'enfonce de 3 % sous le doigt (`button:active{transform:
scale(.97)}`), les parcelles du jardin de 6 %, les médailles de 10 %.
`-webkit-tap-highlight-color:transparent` et `touch-action:manipulation`
sur tous les boutons : sans eux, iOS pose un carré gris sur chaque appui et
attend 300 ms pour voir si c'est un double-tap.

C'est la différence la plus visible entre une page web et une application,
et elle ne coûte pas un octet de JavaScript. Toutes ces règles sont annulées
sous `prefers-reduced-motion`.

## Pastilles de verdict

Un titre de section peut porter une pastille qui tranche en deux mots —
« Ça tient » (or), « En chemin » (neutre), « Ça décroche » (rouge). Elle
vient avant le détail : on veut savoir si c'est bon avant de lire pourquoi.
Une seule par section, jamais deux.

## Les courbes

Une courbe se dessine à l'affichage (`stroke-dasharray` + `stroke-dashoffset`
animé) : on regarde la ligne monter au lieu de lire un graphique déjà fini.
Un seul trait d'or par courbe — plusieurs séries demanderaient plusieurs
couleurs, et l'accent unique est la règle. Chaque dégradé porte un
identifiant unique par `useId()`, sans quoi le second ne se peint pas.
