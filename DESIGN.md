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

---

## Les pièces

- **`.surface`** — la matière de tous les jours (cartes, lignes).
- **`.glass`** — le vrai verre, châssis fixe uniquement.
- **`.pill-row`** — une ligne d'habitude : libellé, puis une coche ronde.
  `.done` l'éclaire de l'intérieur par la gauche.
- **`.aura`** — la signature. Une lueur en haut d'un bloc dont la hauteur et
  l'intensité suivent le score du jour. Journée pleine : elle monte haut et
  vire au blanc chaud. Journée creuse : elle reste basse, l'écran redevient
  noir. C'est la météo, et elle ne coûte qu'un dégradé.
  Variables : `--aura-h`, `--aura-a`, `--aura-white`, `--aura-rgb`.
- **`.seg`** — segmenté iOS : la pastille **glisse**, elle n'apparaît pas.
- **Barre d'onglets** — des pastilles rondes posées sur le noir. L'onglet
  actif est **blanc**, jamais or : l'assistant juste à côté est or, et deux
  pastilles dorées voisines sont impossibles à distinguer.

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
