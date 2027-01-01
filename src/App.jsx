import { Fragment, useId, useState, useEffect, useRef, useCallback, useMemo } from "react";
// Les feuilles sont posées dans <body> et non la ou le code les ecrit : voir
// le commentaire de Modal. Sans ca, une feuille ouverte depuis une carte de
// la mosaique s'affiche a cheval sur l'ecran.
import { createPortal } from "react-dom";
// Le calcul des associations vit à part : c'est la seule partie de
// l'application qu'on ne peut pas vérifier en regardant l'écran, donc la
// seule qui a des tests (node scripts/test-stats.mjs).
import { moy, trouverLiens, croiser, comparerPeriodes,
         LIENS_MIN_JOURS, CROISE_MIN_JOURS, RECAP_MIN_JOURS } from "./stats.js";
import { initializeApp } from "firebase/app";
import {
  initializeFirestore, persistentLocalCache, persistentMultipleTabManager,
  doc, setDoc, getDocFromCache, onSnapshot,
} from "firebase/firestore";

// ─── FIREBASE ─────────────────────────────────────────────────────────────────
const FIREBASE_CONFIG = {
  apiKey: "AIzaSyAbWHgp0DZVSorRYoqC_mudYaSN32uZBoU",
  authDomain: "nexus-3ffb3.firebaseapp.com",
  projectId: "nexus-3ffb3",
  storageBucket: "nexus-3ffb3.firebasestorage.app",
  messagingSenderId: "511048180759",
  appId: "1:511048180759:web:cf9a009006ca0e7884e852"
};
const app = initializeApp(FIREBASE_CONFIG);

// IndexedDB cache — last-known-good copy of every document is held locally so
// even if Firestore is unreachable on boot, useFS can hydrate from cache
// rather than from in-memory defaults. This is the safety net that prevents
// the "default-overwrites-cloud" failure mode we hit before.
let db;
try {
  db = initializeFirestore(app, {
    localCache: persistentLocalCache({ tabManager: persistentMultipleTabManager() }),
  });
} catch (e) {
  // Some browsers / private modes refuse IndexedDB — fall back gracefully.
  console.warn("[firebase] persistent cache unavailable, falling back to memory:", e?.code || e?.message || e);
  db = initializeFirestore(app, {});
}
const UID = "ndz_nexus";
// La liste sert au diagnostic de démarrage ET à la sauvegarde
// (scripts/backup.mjs la relit dans ce fichier). « health » y manquait : la
// montre écrivait des nuits que la sauvegarde ne ramassait pas — c'est
// justement la donnée qu'on ne peut pas ressaisir à la main.
const DATA_KEYS = [
  "habits","completions","tasks","projects","body","work","journal",
  "profile","sports","goals","activeDay","personalRoutines","notes","finance",
  "health","streaks",
  // Les moyennes hebdomadaires de sommeil et de pas, relevées à la main sur
  // Google Health. Clé = le lundi de la semaine (voir SEMAINES plus bas).
  "semaines",
  // Écrit par le serveur seulement (/api/push-subscribe), jamais par
  // l'application : deux onglets qui s'inscrivent en même temps
  // s'effaceraient l'un l'autre, puisque chaque document est réécrit en
  // entier. Il est listé ici pour que la sauvegarde le ramasse.
  "push",
];

// ─── CE QUE GROWTH SAIT DE NOUR ─────────────────────────────────────────────
// Dicté par Nour le 7 décembre 2026, dans ses mots. C'est la hiérarchie de
// sa vie, et sans elle l'IA traite les cinq prières et « ranger la chambre »
// comme deux cases à cocher de même poids. Ce texte part dans TOUS les
// prompts (l'agent flottant et l'analyse du soir).
//
// Ne pas le reformuler en « bonnes pratiques » ni l'adoucir : c'est son
// jugement sur sa propre vie, pas une suggestion. Si ça change, c'est lui
// qui le dit.
const PROFIL_NOUR = [
  "CE QUE TU SAIS DE NOUR — sa hiérarchie, dans ses mots. Elle prime sur tout score.",
  "",
  "1. LES CINQ PRIÈRES, et de loin. C'est pour lui une obligation et la source de",
  "   toute réussite. L'échelle, dans cet ordre, sans sauter une marche :",
  "   d'abord n'en rater AUCUNE, puis les faire toutes À L'HEURE, puis seulement",
  "   la qualité (posture, récitation). Ne lui propose pas de travailler la",
  "   posture tant qu'il en rate encore.",
  "2. LA MASTURBATION ET LE PORNO (les deux vont ensemble ; c'est ce que mesure",
  "   la série « abstinence »). Il veut la ralentir, en parallèle des prières,",
  "   et il pense lui-même que ça pèse sur le reste.",
  "3. PASSER À L'ACTION sur ses projets. Son défaut, nommé par lui : il",
  "   perfectionne au lieu de lancer, et il reste inactif. Ce qu'il veut, c'est",
  "   se jeter dans le travail, tenter, livrer — sites, communication,",
  "   marketing, clients — plutôt que de peaufiner. Une proposition qui ajoute",
  "   de la préparation au lieu d'une action va contre ce qu'il demande.",
  "",
  "Lis ses données à travers cette hiérarchie. Une journée à 80 % avec une",
  "prière manquée n'est pas une bonne journée ; une journée à 50 % où il a",
  "prié cinq fois et expédié un travail en est une.",
].join("\n");


// One-time boot diagnostic — visible in DevTools so we can verify we're
// talking to the right project / UID / path.
if (typeof window !== "undefined" && !window.__growthDiagPrinted) {
  window.__growthDiagPrinted = true;
  console.log("%c[Growth] Firestore connection", "color:#FFC94A;font-weight:bold",
    { projectId: FIREBASE_CONFIG.projectId, uid: UID, basePath: `users/${UID}/data/{key}` });
}

function useFS(key, def) {
  const [val, setVal] = useState(def);
  const [rdy, setRdy] = useState(false);
  // syncedRef = true ONLY once we've received a real snapshot (from cache OR
  // server). Writes are refused otherwise so defaults can never clobber
  // remote data. We also track WHICH source the data came from so the UI can
  // show a clear status banner.
  const syncedRef = useRef(false);
  const [synced, setSynced] = useState(false);
  const [source, setSource] = useState("loading"); // loading | cache | server | error
  const ref = doc(db, "users", UID, "data", key);

  useEffect(() => {
    let cancelled = false;

    // 1) Try cache FIRST — instant hydration with last-known-good data.
    //    With IndexedDB persistence enabled, this returns data even fully
    //    offline. We treat the cached value as "synced" for write-safety so
    //    edits made offline are queued and replayed on reconnect.
    (async () => {
      try {
        const cached = await getDocFromCache(ref);
        if (cancelled) return;
        if (cached.exists()) {
          setVal(cached.data().v ?? def);
          syncedRef.current = true;
          setSynced(true);
          setSource("cache");
          setRdy(true);
        }
      } catch {
        // Cache miss is expected on first ever load — no-op.
      }
    })();

    // 2) Live subscription. Each event includes metadata.fromCache so we
    //    can distinguish cache-only emissions from server-confirmed ones.
    //    `includeMetadataChanges` keeps us notified when the connection
    //    flips between offline (cache) and online (server).
    const fallback = setTimeout(() => setRdy(prev => prev || true), 8000);
    const unsub = onSnapshot(
      ref,
      { includeMetadataChanges: true },
      snap => {
        if (cancelled) return;
        if (snap.exists()) setVal(snap.data().v ?? def);
        else if (!syncedRef.current) setVal(def); // first time ever: doc absent → use default
        syncedRef.current = true;
        setSynced(true);
        setSource(snap.metadata.fromCache ? "cache" : "server");
        setRdy(true);
        clearTimeout(fallback);
      },
      err => {
        if (cancelled) return;
        console.warn("[useFS] subscribe error for", key, err?.code || err?.message || err);
        setRdy(true);
        setSource("error");
        // syncedRef intentionally NOT set on error: writes stay blocked
        // when only the error path has fired (no cache hit either).
        clearTimeout(fallback);
      }
    );
    return () => { cancelled = true; clearTimeout(fallback); unsub(); };
  }, [key]);

  const set = useCallback(async (v) => {
    if (!syncedRef.current) {
      console.warn("[useFS] write to", key, "BLOCKED — not yet hydrated from cache or server; refusing to overwrite remote data");
      return;
    }
    const next = typeof v === "function" ? v(val) : v;
    setVal(next);
    // PAS de { merge: true } : Firestore fusionne les maps en profondeur, donc
    // une clé retirée de l'objet local resterait indéfiniment en base. On
    // écrivait alors des suppressions qui ne supprimaient rien (une journée
    // effacée revenait au rechargement). Le document ne contient qu'un seul
    // champ `v`, qu'on réécrit toujours en entier : l'écraser est exact, et
    // c'est la seule façon qu'une suppression soit vraiment enregistrée.
    // L'écriture est de toute façon refusée tant que l'état local n'a pas été
    // hydraté (garde ci-dessus), donc on n'écrase jamais avec des valeurs par défaut.
    try { await setDoc(ref, { v: next }); }
    catch (err) { console.warn("[useFS] write error for", key, err?.code || err?.message || err); }
  }, [val, ref]);

  return [val, set, rdy, synced, source];
}

// ─── DESIGN TOKENS — NOIR + OR ───────────────────────────────────────────────
// Un seul accent : l'or. C'est ce qui rend l'interface sobre — la couleur ne
// sert qu'à dire « fait / en cours / récompense », jamais à décorer. Tout le
// reste est du blanc à différentes opacités, comme sur iOS.
//
// Les clés `green*` existent encore et pointent sur l'or : des dizaines
// d'endroits dans ce fichier disent `C.green` pour signifier « bon ». Les
// renommer un par un n'apporterait rien et risquerait d'en oublier un.
const C = {
  // Fonds — noir profond, très légèrement chaud (jamais bleu froid)
  bg:     "#08080A",
  bg2:    "#111114",                  // champs de saisie
  card:   "rgba(30, 30, 34, 0.55)",   // verre (exige backdrop-filter)
  cardS:  "#17171B",                  // carte opaque, pour les petits éléments
  card2:  "#121216",                  // cartes imbriquées
  border: "rgba(255,255,255,0.09)",   // filet
  border2:"rgba(255,255,255,0.16)",   // filet appuyé

  // Texte — quatre niveaux, comme les labels iOS
  text:   "#F5F5F7",
  text2:  "#A1A1A8",
  text3:  "#6E6E76",
  text4:  "#48484E",

  // L'or — accent unique
  gold:   "#FFC94A",
  goldD:  "#E0A52E",
  goldL:  "#FFE8A8",
  green:  "#FFC94A",                  // alias historique de `gold`
  greenD: "#E0A52E",
  greenG: "#FFE8A8",

  // Sémantique
  red:    "#FF453A",                  // iOS systemRed (sombre)
  orange: "#FF8A3D",                  // priorité moyenne — distinct de l'or
  grey:   "#6E6E76",
};
// Composantes de l'or, pour écrire des rgba() dans les ombres et les lueurs.
const GOLD_RGB = "255,201,74";
// Texte posé SUR un fond or : jamais blanc, toujours le noir du fond.
const ON_GOLD = "#1A1300";

// Échelle typographique — reprise des styles texte iOS. Le suivi (letterSpacing)
// se resserre quand la taille monte : c'est ce détail qui fait qu'un titre a
// l'air dessiné et non juste agrandi.
const T = {
  large:   {fontSize:32, fontWeight:800, letterSpacing:-0.9, lineHeight:1.1},
  title:   {fontSize:22, fontWeight:700, letterSpacing:-0.5, lineHeight:1.2},
  head:    {fontSize:17, fontWeight:600, letterSpacing:-0.3, lineHeight:1.3},
  body:    {fontSize:15, fontWeight:500, letterSpacing:-0.15,lineHeight:1.45},
  sub:     {fontSize:13, fontWeight:500, letterSpacing:-0.05,lineHeight:1.4},
  foot:    {fontSize:12, fontWeight:600, letterSpacing:0,    lineHeight:1.35},
  caption: {fontSize:11, fontWeight:600, letterSpacing:0.5,  lineHeight:1.3},
  // Pour les chiffres qui changent (scores, compteurs) : chasse fixe, sinon
  // la valeur tremble d'un rendu à l'autre.
  num:     {fontVariantNumeric:"tabular-nums", fontFeatureSettings:'"tnum"'},
};

// Rayons — alignés sur les formes iOS (continues, généreuses).
const R = {sm:8, md:12, lg:16, xl:20, pill:999};

// La police de l'interface de référence est SF Pro — celle d'iOS. Sur
// l'iPhone et sur le Mac elle est déjà installée : on la demande par son nom
// système et on l'obtient, à l'identique, sans télécharger un seul octet.
//
// Inter a été retirée volontairement. C'est une très bonne police, mais elle
// est devenue la signature des interfaces générées : la voir, c'est déjà
// deviner comment la page a été faite. Et elle coûtait une requête bloquante
// vers Google Fonts à chaque ouverture.
const FONT = '-apple-system, BlinkMacSystemFont, "SF Pro Text", "SF Pro Display", "Segoe UI Variable Text", "Segoe UI", system-ui, sans-serif';

// ─── ICON SYSTEM (thin SVG, consistent stroke) ───────────────────────────────
const ICONS = {
  sun: <><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M4.93 19.07l1.41-1.41M17.66 6.34l1.41-1.41"/></>,
  moon: <path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"/>,
  check: <polyline points="20 6 9 17 4 12"/>,
  checkCircle: <><circle cx="12" cy="12" r="10"/><polyline points="16 10 11 15 8 12"/></>,
  checkSquare: <><polyline points="9 11 12 14 22 4"/><path d="M21 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11"/></>,
  listCheck: <><line x1="8" y1="6" x2="21" y2="6"/><line x1="8" y1="12" x2="21" y2="12"/><line x1="8" y1="18" x2="21" y2="18"/><polyline points="3 6 4 7 6 5"/><polyline points="3 12 4 13 6 11"/><polyline points="3 18 4 19 6 17"/></>,
  bar: <><line x1="18" y1="20" x2="18" y2="10"/><line x1="12" y1="20" x2="12" y2="4"/><line x1="6" y1="20" x2="6" y2="14"/></>,
  sparkles: <><path d="M12 3l1.6 4.4L18 9l-4.4 1.6L12 15l-1.6-4.4L6 9l4.4-1.6z"/><path d="M19 15l.8 2.2L22 18l-2.2.8L19 21l-.8-2.2L16 18l2.2-.8z"/></>,
  user: <><path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2"/><circle cx="12" cy="7" r="4"/></>,
  plus: <><line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/></>,
  edit: <><path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/><path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z"/></>,
  trash: <><polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/><path d="M10 11v6M14 11v6"/><path d="M9 6V4a2 2 0 0 1 2-2h2a2 2 0 0 1 2 2v2"/></>,
  calendar: <><rect x="3" y="4" width="18" height="18" rx="2"/><line x1="16" y1="2" x2="16" y2="6"/><line x1="8" y1="2" x2="8" y2="6"/><line x1="3" y1="10" x2="21" y2="10"/></>,
  calendarPlus: <><rect x="3" y="4" width="18" height="18" rx="2"/><line x1="16" y1="2" x2="16" y2="6"/><line x1="8" y1="2" x2="8" y2="6"/><line x1="3" y1="10" x2="21" y2="10"/><line x1="12" y1="14" x2="12" y2="18"/><line x1="10" y1="16" x2="14" y2="16"/></>,
  clock: <><circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/></>,
  bell: <><path d="M18 8a6 6 0 0 0-12 0c0 7-3 9-3 9h18s-3-2-3-9"/><path d="M13.7 21a2 2 0 0 1-3.4 0"/></>,
  target: <><circle cx="12" cy="12" r="10"/><circle cx="12" cy="12" r="6"/><circle cx="12" cy="12" r="2"/></>,
  flame: <path d="M8.5 14.5A2.5 2.5 0 0 0 11 12c0-1.38-.5-2-1-3-1.07-2.14-.22-4.05 2-6 .5 2.5 2 4.9 4 6.5 2 1.6 3 3.5 3 5.5a7 7 0 1 1-14 0c0-1.15.43-2.3 1-3a2.5 2.5 0 0 0 2.5 2.5z"/>,
  droplet: <path d="M12 2.69l5.66 5.66a8 8 0 1 1-11.31 0z"/>,
  activity: <polyline points="22 12 18 12 15 21 9 3 6 12 2 12"/>,
  briefcase: <><rect x="2" y="7" width="20" height="14" rx="2"/><path d="M16 21V5a2 2 0 0 0-2-2h-4a2 2 0 0 0-2 2v16"/></>,
  book: <><path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20"/><path d="M4 19.5A2.5 2.5 0 0 0 6.5 22H20V2H6.5A2.5 2.5 0 0 0 4 4.5v15z"/></>,
  play: <polygon points="6 4 20 12 6 20 6 4"/>,
  stop: <rect x="6" y="6" width="12" height="12" rx="1"/>,
  x: <><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></>,
  arrowUp: <><line x1="12" y1="19" x2="12" y2="5"/><polyline points="5 12 12 5 19 12"/></>,
  chevL: <polyline points="15 18 9 12 15 6"/>,
  chevR: <polyline points="9 18 15 12 9 6"/>,
  chevD: <polyline points="6 9 12 15 18 9"/>,
  sunrise: <><path d="M17 18a5 5 0 0 0-10 0"/><line x1="12" y1="2" x2="12" y2="9"/><line x1="4.22" y1="10.22" x2="5.64" y2="11.64"/><line x1="1" y1="18" x2="3" y2="18"/><line x1="21" y1="18" x2="23" y2="18"/><line x1="18.36" y1="11.64" x2="19.78" y2="10.22"/><line x1="23" y1="22" x2="1" y2="22"/><polyline points="8 6 12 2 16 6"/></>,
  bed: <><path d="M2 4v16"/><path d="M2 8h18a4 4 0 0 1 4 4v8"/><path d="M2 17h22"/><path d="M7 8V5a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v3"/></>,
  alert: <><circle cx="12" cy="12" r="10"/><line x1="12" y1="8" x2="12" y2="12"/><line x1="12" y1="16" x2="12.01" y2="16"/></>,
  trendUp: <><polyline points="23 6 13.5 15.5 8.5 10.5 1 18"/><polyline points="17 6 23 6 23 12"/></>,
  trendDown: <><polyline points="23 18 13.5 8.5 8.5 13.5 1 6"/><polyline points="17 18 23 18 23 12"/></>,
  rotate: <><polyline points="1 4 1 10 7 10"/><path d="M3.51 15a9 9 0 1 0 2.13-9.36L1 10"/></>,
  filter: <polygon points="22 3 2 3 10 12.5 10 19 14 21 14 12.5 22 3"/>,
  settings: <><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/></>,
  dumbbell: <><path d="M6.5 6.5L17.5 17.5"/><path d="M21 21l-1-1M3 3l1 1"/><path d="M18 22l4-4"/><path d="M2 6l4-4"/><path d="M3 10l7-7 4 4-7 7-4-4z"/><path d="M14 21l7-7-4-4-7 7 4 4z"/></>,
  mic: <><path d="M12 1a3 3 0 0 0-3 3v8a3 3 0 0 0 6 0V4a3 3 0 0 0-3-3z"/><path d="M19 10v2a7 7 0 0 1-14 0v-2"/><line x1="12" y1="19" x2="12" y2="23"/><line x1="8" y1="23" x2="16" y2="23"/></>,
  send: <><line x1="22" y1="2" x2="11" y2="13"/><polygon points="22 2 15 22 11 13 2 9 22 2"/></>,
  shield: <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/>,
  sprout: <><path d="M12 21V11"/><path d="M12 11C12 11 11 4 4 4c0 6 5 7 8 7z"/><path d="M12 13c0 0 .6-5 6-5 0 4.6-3.6 5-6 5z"/></>,
  sortDesc: <><line x1="11" y1="5" x2="20" y2="5"/><line x1="11" y1="12" x2="17" y2="12"/><line x1="11" y1="19" x2="14" y2="19"/><polyline points="3 8 6 5 9 8"/><line x1="6" y1="5" x2="6" y2="19"/></>,
};

const Icon = ({name, size=18, stroke=1.7, color="currentColor", style={}}) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke={color}
    strokeWidth={stroke} strokeLinecap="round" strokeLinejoin="round"
    style={{flexShrink:0, display:"inline-block", verticalAlign:"middle", ...style}}>
    {ICONS[name] || null}
  </svg>
);

// ─── CATEGORIES ──────────────────────────────────────────────────────────────
const CATS = {
  Spiritual:  { color: C.text2,  icon: "moon" },
  Sport:      { color: C.green,  icon: "activity" },
  Business:   { color: C.gold,   icon: "briefcase" },
  Health:     { color: C.text2,  icon: "droplet" },
  Discipline: { color: C.red,    icon: "flame" },
};
const CAT_ALIAS = { Spirituality:"Spiritual", Fitness:"Sport", Work:"Business", Mind:"Discipline", Personal:"Discipline" };
const normCat = c => CAT_ALIAS[c] || (CATS[c] ? c : "Discipline");

// ─── PRIORITY ────────────────────────────────────────────────────────────────
const PRIORITY = {
  high:   { label: "Haute",   color: C.red,    order: 1 },
  medium: { label: "Moyenne", color: C.orange, order: 2 },
  low:    { label: "Basse",   color: C.grey,   order: 3 },
};
const PRIO_ALIAS = { critique:"high", haute:"high", moyenne:"medium", basse:"low" };
const normPrio = p => PRIO_ALIAS[p] || (PRIORITY[p] ? p : "medium");

// ─── DEFAULTS ────────────────────────────────────────────────────────────────
const DEFAULT_HABITS = [
  { id:"h1",  label:"Réveil Fajr",    cat:"Spiritual",  freq:"daily", nn:true  },
  { id:"h2",  label:"5 Prières",      cat:"Spiritual",  freq:"daily", nn:true  },
  { id:"h3",  label:"1 Verset",       cat:"Spiritual",  freq:"daily", nn:false },
  { id:"h4",  label:"Dhikr",          cat:"Spiritual",  freq:"daily", nn:false },
  { id:"h5",  label:"Gym",            cat:"Sport",      freq:"specific", days:[0,2,3], nn:false },
  { id:"h6",  label:"Boxe",           cat:"Sport",      freq:"specific", days:[1,4,6], nn:false },
  { id:"h7",  label:"Course",         cat:"Sport",      freq:"specific", days:[0,3,5], nn:false },
  { id:"h8",  label:"Work Deep 2h",   cat:"Business",   freq:"daily", nn:true  },
  { id:"h9",  label:"Prospection",    cat:"Business",   freq:"daily", nn:false },
  { id:"h10", label:"Cold Shower",    cat:"Health",     freq:"daily", nn:false },
  { id:"h11", label:"Hydratation 2L", cat:"Health",     freq:"daily", nn:false },
  { id:"h12", label:"Sommeil 7h+",    cat:"Health",     freq:"daily", nn:true  },
  { id:"h13", label:"No Music",       cat:"Discipline", freq:"daily", nn:false },
  { id:"h14", label:"30m Max Insta",  cat:"Discipline", freq:"daily", nn:false },
  { id:"h15", label:"Lecture 30min",  cat:"Discipline", freq:"daily", nn:false },
];

const SPORT_TYPES = ["Course","Gym","Boxe","Vélo","Natation","Yoga","Marche","Autre"];
const DAY_NAMES   = ["D","L","M","Me","J","V","S"];
const DAY_FULL    = ["Dimanche","Lundi","Mardi","Mercredi","Jeudi","Vendredi","Samedi"];

// ─── HELPERS ──────────────────────────────────────────────────────────────────
const todayStr = () => new Date().toISOString().split("T")[0];
const parseDate = d => new Date(d + "T12:00");
const addDays = (d, n) => { const x = parseDate(d); x.setDate(x.getDate()+n); return x.toISOString().split("T")[0]; };
const diffDays = (a, b) => Math.round((parseDate(b) - parseDate(a)) / 86400000);
const fmtDate = d => parseDate(d).toLocaleDateString("fr-FR",{weekday:"long",day:"numeric",month:"long"});
const fmtShort = d => parseDate(d).toLocaleDateString("fr-FR",{day:"numeric",month:"short"});
const fmtMin = m => m >= 60 ? `${Math.floor(m/60)}h${m%60>0?String(m%60).padStart(2,"0"):""}` : `${m}m`;
const lastN = n => Array.from({length:n},(_,i)=>{ const d=new Date(); d.setDate(d.getDate()-(n-1-i)); return d.toISOString().split("T")[0]; });
// ─── Tâche dictée : en tirer l'essentiel, sans passer par l'IA ──────────────
// Volontairement local : instantané, gratuit, et ça marche même quand l'IA est
// hors quota. Le but n'est pas de deviner juste à tous les coups, c'est que
// RIEN ne se perde entre la pensée et l'écran. Ce qui est mal rangé se corrige
// en deux secondes ; une idée oubliée ne revient pas.
const SPOKEN_DAYS = ["dimanche","lundi","mardi","mercredi","jeudi","vendredi","samedi"];

function parseSpokenTask(raw) {
  const original = (raw || "").trim();
  if (!original) return null;
  let s = original;

  // Importance
  let priority = "medium";
  if (/\b(important|importante|urgent|urgente|absolument|surtout|vital|primordial)\b/i.test(s)) priority = "high";
  else if (/\b(si j'ai le temps|pas urgent|quand je peux|un de ces jours)\b/i.test(s)) priority = "low";

  // Échéance
  const t0 = todayStr();
  let scheduledFor = "";
  if (/\bapr[èe]s[- ]demain\b/i.test(s))                      scheduledFor = addDays(t0, 2);
  else if (/\bdemain\b/i.test(s))                             scheduledFor = addDays(t0, 1);
  else if (/\baujourd'?hui\b/i.test(s))                       scheduledFor = t0;
  else if (/\b(semaine prochaine|la semaine qui vient)\b/i.test(s)) scheduledFor = addDays(t0, 7);
  else {
    const m = s.toLowerCase().match(/\b(dimanche|lundi|mardi|mercredi|jeudi|vendredi|samedi)\b/);
    if (m) {
      const cur = parseDate(t0).getDay();
      let delta = (SPOKEN_DAYS.indexOf(m[1]) - cur + 7) % 7;
      if (delta === 0) delta = 7;  // « mardi » dit un mardi, c'est mardi prochain
      scheduledFor = addDays(t0, delta);
    }
  }

  // Ménage : on enlève les amorces parlées et les mots déjà convertis en
  // champs, pour que le titre soit l'action et rien d'autre.
  s = s
    .replace(/^(alors|bon|euh|donc|voil[àa])[,\s]+/i, "")
    .replace(/\bfaut\s+pas\s+(que\s+)?j'?\s*oublie\s+(de\s+|d')?/gi, "")
    .replace(/\bil\s+faut\s+(que\s+)?je\s+/gi, "")
    .replace(/\bn'?oublie\s+pas\s+(de\s+|d')?/gi, "")
    .replace(/\b(je dois|j'?ai besoin de|je veux|penser [àa]|pense [àa]|rappelle[- ]moi de)\s*/gi, "")
    .replace(/\b(important|importante|urgent|urgente|absolument|surtout|vital|primordial)\b/gi, "")
    .replace(/\b(si j'ai le temps|pas urgent|quand je peux|un de ces jours)\b/gi, "")
    .replace(/\b(la\s+)?(apr[èe]s[- ]demain|demain|aujourd'?hui|semaine prochaine|semaine qui vient)\b/gi, "")
    .replace(/\b(dimanche|lundi|mardi|mercredi|jeudi|vendredi|samedi)\b/gi, "")
    .replace(/\s{2,}/g, " ")
    .replace(/^[\s,;.:'’-]+|[\s,;.:'’-]+$/g, "")
    // Les mots retirés laissent parfois une préposition orpheline en tête
    // (« …j'oublie DEMAIN DE faire X » → « de faire X »).
    .replace(/^(de\s+|d'\s*|[àa]\s+|que\s+)/i, "")
    .replace(/^[\s,;.:'’-]+/g, "")
    .trim();

  // Si le ménage a tout emporté, on garde le dit brut : mieux vaut un titre
  // maladroit qu'une tâche vide.
  if (s.length < 2) s = original;

  return { title: s.charAt(0).toUpperCase() + s.slice(1), priority, scheduledFor };
}

const monthRange = (year, month) => {
  const days = new Date(year, month+1, 0).getDate();
  return Array.from({length:days},(_,i)=>`${year}-${String(month+1).padStart(2,"0")}-${String(i+1).padStart(2,"0")}`);
};
// Habit lifecycle model — visibility rule for ANY day `dk`:
//   • freq + day-of-week must match
//   • dk >= createdAt (when set) — newly-added habits never appear in the past
//   • If activeRanges exist (cycle of deactivate/reactivate), dk must fall
//     in one of them. Otherwise we fall back to:
//   • dk <= deactivatedAt (when set) — habit visible up to and including the
//     last active day; days AFTER deactivation are hidden.
// Legacy habits (no createdAt, no activeRanges, no deactivatedAt) remain
// universally visible. Past days are NEVER mutated by these checks — they
// always evaluate against the same stored history.
const isActiveOn = (h, dk) => {
  // Une routine temporaire : « réviser le code VTC jusqu'à l'examen de
  // janvier ». Elle s'arrête toute seule le jour dit, et c'est tout —
  // rien à supprimer, rien à barrer. Le passé reste vrai : en mars on
  // pourra toujours voir qu'elle a été tenue 18 jours sur 20 en décembre.
  // C'est la même mécanique que la pause (activeRanges), sauf que la date
  // est connue d'avance, donc on n'a pas à y penser le jour venu.
  if (h.until && dk > h.until) return false;
  if (Array.isArray(h.activeRanges) && h.activeRanges.length > 0) {
    return h.activeRanges.some(r => dk >= r.from && (!r.to || dk <= r.to));
  }
  if (h.deactivatedAt && dk > h.deactivatedAt) return false;
  return true;
};
// ─── RYTHME HEBDOMADAIRE (freq "quota") ─────────────────────────────────────
// Certaines habitudes n'ont pas de jour : « du sport trois fois par semaine ».
// Les imposer un jour précis est faux (on n'a pas toujours le choix du jour),
// et les laisser en quotidien l'est aussi (quatre jours comptés comme ratés
// alors que l'objectif est tenu). On raisonne donc par semaine.
//
// La semaine va de LUNDI à DIMANCHE. getDay() renvoie 0 pour dimanche : on
// le ramène en septième position avant de reculer jusqu'au lundi. Sans cette
// conversion, un dimanche ouvrirait une semaine neuve et un objectif tenu du
// lundi au samedi repasserait à zéro la veille au soir.
const dowMon      = (dk) => (parseDate(dk).getDay() + 6) % 7;   // 0 = lundi

// ─── UNE TÂCHE QUI REVIENT ────────────────────────────────────────────────────
// Nour, le 21 décembre 2026 : « je dois réviser mon examen VTC pendant 1 mois,
// que ça revienne tous les jours, je peux choisir le nombre de jours par
// semaine, et je mets la date limite. »
//
// C'est une routine, mais ce n'est PAS une habitude, et il a raison de le dire
// lui-même. Une habitude est ce qu'il veut tenir pour toujours : elle entre
// dans le score, dans le jardin, dans les médailles, et elle n'a pas de fin.
// Réviser un examen pendant un mois n'a rien à y faire — ça gonflerait son
// score pendant quatre semaines puis laisserait un trou le jour de l'examen.
//
// Donc : UNE SEULE tâche, qui se déplace. Quand il la coche, elle ne part pas
// dans « Terminées » : la date du jour est notée dans `faits` et « À faire le »
// avance au prochain jour prévu. Elle ne finit vraiment qu'à la dernière
// occurrence. Une seule ligne dans la liste au lieu de trente, rien à nettoyer
// quand c'est passé, et le compte des fois faites tient dans la tâche.
//
//   repete : { jours: [0..6, lundi = 0], fin: "YYYY-MM-DD" }
//   faits  : ["2026-12-21", …]
const JOURS_L = ["L", "M", "M", "J", "V", "S", "D"];

// Le prochain jour prévu APRÈS celui-ci. On ne cherche pas plus loin que deux
// semaines : au-delà, c'est que la liste des jours est vide, donc qu'il n'y a
// pas de prochaine fois.
const prochaineFois = (r, apres) => {
  if (!r || !Array.isArray(r.jours) || !r.jours.length) return "";
  for (let i = 1; i <= 14; i++) {
    const j = addDays(apres, i);
    if (r.fin && j > r.fin) return "";
    if (r.jours.includes(dowMon(j))) return j;
  }
  return "";
};

// Combien de fois elle revient encore, bornes comprises. Sert à écrire
// « reste 18 fois » : un compte à rebours dit mieux qu'une date si l'on est au
// début ou à la fin.
const foisRestantes = (r, depuis) => {
  if (!r || !Array.isArray(r.jours) || !r.jours.length || !r.fin || depuis > r.fin) return 0;
  let n = 0;
  for (let j = depuis; j <= r.fin && n < 500; j = addDays(j, 1))
    if (r.jours.includes(dowMon(j))) n++;
  return n;
};

// Cocher une tâche, la règle complète et au SEUL endroit : l'accueil et
// l'onglet Tâches la cochaient chacun à leur façon, et celui de l'accueil
// oubliait même `doneAt` — donc la revue ne comptait pas une tâche finie
// depuis l'accueil.
const cocher = (t, jour) => {
  if (t.done) return {...t, done:false, doneAt:""};
  if (t.repete) {
    const faits = (t.faits || []).includes(jour) ? t.faits : [...(t.faits||[]), jour];
    const base = t.scheduledFor && t.scheduledFor > jour ? t.scheduledFor : jour;
    const suivant = prochaineFois(t.repete, base);
    return suivant
      ? {...t, faits, scheduledFor: suivant, todayFor: ""}
      : {...t, faits, done:true, doneAt:jour};
  }
  return {...t, done:true, doneAt:jour};
};

const resumeRepete = (r) => {
  if (!r || !Array.isArray(r.jours) || !r.jours.length) return "";
  if (r.jours.length === 7) return "tous les jours";
  if (r.jours.length === 5 && [0,1,2,3,4].every(j => r.jours.includes(j))) return "en semaine";
  return `${r.jours.length}× par semaine`;
};
const weekStartOf = (dk) => addDays(dk, -dowMon(dk));
const weekDaysOf  = (dk) => { const st = weekStartOf(dk); return Array.from({length:7},(_,i)=>addDays(st,i)); };
const daysLeftIn  = (dk) => 7 - dowMon(dk);   // dk inclus

/* ── LE SOMMEIL : UNE SEULE SOURCE ───────────────────────────────────
   Le sommeil vit à DEUX endroits, et il faut lire les deux :

   — `health[jour]`, écrit par la montre depuis le 6 décembre 2026 ;
   — `body[jour].sleep` / `.bedTime` / `.wakeTime`, saisis à la main du
     23 avril au 29 septembre 2026. Plus rien ne les écrit depuis que la
     carte Sommeil a quitté l'accueil — mais **48 nuits y dorment**.

   Tout ce qui ne lisait que `health` les ignorait : la tuile « Sommeil
   moyen » restait vide, l'agent répondait « ? » et renvoyait vers un écran
   qui n'existe plus, et le moteur d'associations n'a JAMAIS pu croiser le
   sommeil avec quoi que ce soit — alors que c'est la première question de
   Nour. C'est le troisième cas du même genre, après `body[].energy` et la
   série d'abstinence : un champ lu d'un seul côté, et la mesure disparaît
   sans le moindre message.

   Les trois fonctions décrivent LA MÊME NUIT : celle qui s'est TERMINÉE le
   matin du jour demandé. C'est déjà la convention de `health` et celle de
   l'ancienne saisie (coucher la veille au soir, réveil le matin même) ; les
   mélanger donnerait un « coucher » décalé d'un jour selon la source. */
const hhmmEnH = (t) => {
  if (typeof t !== "string") return null;
  const m = t.match(/^(\d{1,2}):(\d{2})/);
  if (!m) return null;
  const h = Number(m[1]) + Number(m[2]) / 60;
  return isFinite(h) ? h : null;
};
const isoEnH = (iso) => {
  if (!iso) return null;
  const t = new Date(iso);
  return isNaN(t) ? null : t.getHours() + t.getMinutes() / 60;
};

// Durée de la nuit terminée le matin de `dk`, en heures.
// Une nuit de la montre n'est retenue que si elle tient debout. Le raccourci
// envoie des durées SANS DATES : quand Apple Santé coupe une nuit en deux, le
// serveur n'en voit que la fin et enregistre 1 h 48. Dix jours de décembre
// 2026 sont dans ce cas, et personne ne pouvait le voir — le chiffre
// s'affichait comme les autres.
// Le filtre est posé ICI, à la LECTURE, et pas en corrigeant la base : rien
// n'est détruit, les nuits restent entières dans `health` avec leur brut, et
// le jour où on saura les relire elles reviendront toutes seules.
// Une nuit horodatée (`sleepStart` + `sleepEnd`) échappe au filtre : là, on
// sait de quelle nuit on parle.
// Ce qu'une nuit peut durer quand RIEN ne dit à quelle nuit elle appartient.
// La fenêtre était 3 h – 14 h ; elle est passée à 4 h – 10 h le 17 décembre,
// après que Nour a signalé que le sommeil était « trop par rapport à ce qui
// était réellement ». Les deux erreurs existent et viennent de la même cause
// — des durées sans dates : une nuit coupée en deux donne 3 h 06, deux nuits
// additionnées ou « au lit » compté comme dormi donne 10 h 55. Aucune des
// deux n'est écrasée ni perdue ; elles sortent seulement des calculs.
// Une nuit HORODATÉE (Health Auto Export) n'est jamais filtrée : on sait
// quand elle commence et quand elle finit, donc il n'y a rien à deviner.

// LA MONTRE EST DÉBRANCHÉE DES STATISTIQUES depuis le 1er janvier 2027.
// Trois semaines de relevés : 12 500 à 25 700 pas TOUS les jours suivis
// depuis le 9 décembre, des nuits de 2 h 41 à 10 h 55. Le filtre des nuits ne suffit pas :
// un total faux peut très bien tomber entre quatre et dix heures. Nour :
// « si c'est toujours pas bon, enlève-le des statistiques ».
// Cet interrupteur coupe tout à la source (revue, liens, mois, assistant,
// rituel du soir, rappel hebdomadaire). Les relevés restent en base. Ne le
// repasser à true qu'après avoir comparé une semaine entière au téléphone.
const MONTRE_FIABLE = false;
const AUCUNE_MESURE = {};

const NUIT_MIN = 240, NUIT_MAX = 600;   // 4 h et 10 h
const nuitFiable = (h) => {
  if (!h || h.sleepMin == null || !isFinite(h.sleepMin)) return false;
  if (h.douteux) return false;
  if (h.sleepStart && h.sleepEnd) return true;
  return h.sleepMin >= NUIT_MIN && h.sleepMin <= NUIT_MAX;
};
const sommeilH = (dk, health, body) => {
  const h = health?.[dk];
  if (nuitFiable(h)) return h.sleepMin / 60;
  const m = Number(body?.[dk]?.sleep);
  // Une nuit de 22,8 h a été saisie par erreur : au-delà de 14 h, on écarte.
  return isFinite(m) && m > 0 && m <= 14 ? m : null;
};
// Heure de réveil ce matin-là, en heures décimales.
const leverH = (dk, health, body) =>
  isoEnH(health?.[dk]?.sleepEnd) ?? hhmmEnH(body?.[dk]?.wakeTime);
// Heure de coucher de la veille au soir, comptée EN HEURES DEPUIS 18 H.
// Sans ce décalage, 23 h 30 vaut 23,5 et 0 h 30 vaut 0,5 : la moyenne de deux
// nuits voisines tomberait à midi, et la corrélation lirait un coucher tardif
// comme un coucher tôt. Depuis 18 h, 23 h 30 → 5,5 et 0 h 30 → 6,5 : plus
// tard est toujours plus grand.
const DEPUIS = 18;
const coucherH = (dk, health, body) => {
  const h = isoEnH(health?.[dk]?.sleepStart) ?? hhmmEnH(body?.[addDays(dk, -1)]?.bedTime);
  return h == null ? null : ((h - DEPUIS) + 24) % 24;
};
// « 02 h 29 » et non « 2 h 29 » : avec deux chiffres on lit une heure de la
// nuit, avec un seul on lit une durée. Et on arrondit les MINUTES TOTALES,
// sinon 1 h 59,7 devient « 1 h 00 » au lieu de « 2 h 00 ».
const fmtCoucher = (x) => {
  const tot = Math.round((((x + DEPUIS) % 24 + 24) % 24) * 60) % (24 * 60);
  return `${String(Math.floor(tot / 60)).padStart(2, "0")} h ${String(tot % 60).padStart(2, "0")}`;
};
const quotaTarget = (h)  => Math.max(1, Number(h.target) || 1);

// Fois cochées dans la semaine de dk. On compte la semaine ENTIÈRE, pas
// seulement jusqu'à dk : cocher après coup un jour passé doit libérer les
// jours suivants, sinon l'habitude réapparaît alors que l'objectif est tenu.
const quotaDoneIn = (h, dk, comps) =>
  weekDaysOf(dk).filter(d => (comps?.[d] || {})[h.id]).length;

// Doit-elle absolument être faite CE jour pour que la semaine tienne ?
// Vrai seulement quand il ne reste plus assez de jours : trois séances à caser
// et trois jours restants. C'est ce qui évite de pénaliser un mercredi de
// repos quand on est dans les clous.
const quotaMustDo = (h, dk, comps) => {
  const before = weekDaysOf(dk).filter(d => d < dk && (comps?.[d] || {})[h.id]).length;
  const remaining = quotaTarget(h) - before;
  return remaining > 0 && remaining >= daysLeftIn(dk);
};

// Socle commun : l'habitude existe-t-elle et est-elle active ce jour-là ?
const habitLive = (h, dk) => {
  if (h.createdAt && dk < h.createdAt) return false; // pas de rétroactif
  if (!isActiveOn(h, dk)) return false;              // respecte activeRanges / pause
  return true;
};

// PROPOSÉE : apparaît dans la liste du jour, cochable.
// Une habitude à rythme libre est proposée tous les jours tant que son
// objectif de la semaine n'est pas atteint, puis elle disparaît.
const isApplicable = (h, dk, comps) => {
  if (!habitLive(h, dk)) return false;
  if (h.freq === "quota") {
    if ((comps?.[dk] || {})[h.id]) return true;              // déjà faite : reste visible
    return quotaDoneIn(h, dk, comps) < quotaTarget(h);
  }
  // Des dates fixées à la main, mois par mois : les trois jours blancs du
  // calendrier lunaire ne tombent pas le même jour de semaine ni la même
  // date d'un mois sur l'autre. Ni « quotidien » ni « des jours précis » ne
  // savent dire ça ; une liste de dates, si — et elle reste juste pour
  // toujours, puisque rien n'est calculé.
  if (h.freq === "dates") return (h.dates || []).includes(dk);
  const dow = parseDate(dk).getDay();
  return h.freq === "daily" || (h.freq === "specific" && (h.days || []).includes(dow));
};

// COMPTÉE : entre-t-elle dans le score de ce jour-là ?
// Pour une habitude à rythme libre, seulement si elle est faite (réussite) ou
// si elle était obligatoire ce jour-là (échec). Sinon elle est neutre : ni au
// numérateur ni au dénominateur. Sans cette distinction, le score punirait
// les jours de repos et deviendrait un mensonge.
const countsOn = (h, dk, comps) => {
  if (!habitLive(h, dk)) return false;
  if (h.freq === "quota") {
    if ((comps?.[dk] || {})[h.id]) return true;
    return quotaMustDo(h, dk, comps);
  }
  return isApplicable(h, dk, comps);
};
// Calculate sleep duration from wake & bed times (bed is previous evening)
// Heatmap color: smooth red → neutral → green
const heatColor = (pct, hasData) => {
  if (!hasData) return C.border;
  if (pct < 20)  return "#48161A";   // journée vraiment mauvaise : on la voit
  if (pct < 40)  return "#52301A";
  if (pct < 55)  return "#664814";
  if (pct < 70)  return "#8E6A1A";
  if (pct < 85)  return "#BC9226";
  if (pct < 95)  return "#E2B236";
  return C.gold;
};
const heatTextColor = pct => pct >= 85 ? ON_GOLD : C.text2;

// ─── UI PRIMITIVES ────────────────────────────────────────────────────────────
// Card: glass surface with subtle gradient + hairline border.
// `glow` adds a soft neon green halo for emphasis (hero cards, today score).
// `...reste` existe pour les attributs `data-*` : sans lui, un `data-tache`
// posé par l'appelant disparaissait en silence, et le glisser-déposer des
// tâches ne trouvait jamais la ligne survolée.
const Card = ({children,style={},glow=false,onClick,className="",...reste}) => (
  // Le verre lui-même (fond, flou, filet, ombres) vit dans la classe CSS
  // `.glass`, pas ici : un pseudo-élément est le seul moyen d'avoir une arête
  // haute éclairée, et un style inline ne peut pas en poser. Ce qui reste en
  // inline (padding, rayon, surcharges du site d'appel) garde la priorité.
  <div onClick={onClick} className={`growth-card glass${glow?" glass-gold":""} ${className}`}
    style={{padding:16, borderRadius:R.lg, ...style}} {...reste}>{children}</div>
);

const Btn = ({children,onClick,variant="primary",style={},disabled=false,type="button"}) => {
  const styles = {
    primary: {background:`linear-gradient(180deg, ${C.gold}, ${C.goldD})`,color:ON_GOLD,fontWeight:700,
              boxShadow:`0 1px 0 rgba(255,255,255,0.35) inset, 0 8px 20px -10px rgba(${GOLD_RGB},0.50)`},
    green:   {background:`linear-gradient(180deg, ${C.gold}, ${C.goldD})`,color:ON_GOLD,fontWeight:700,
              boxShadow:`0 1px 0 rgba(255,255,255,0.35) inset, 0 8px 20px -10px rgba(${GOLD_RGB},0.50)`},
    ghost:   {background:"rgba(255,255,255,0.07)",color:C.text,fontWeight:600,border:`1px solid ${C.border}`,
              backdropFilter:"blur(12px)",WebkitBackdropFilter:"blur(12px)"},
    outline: {background:"transparent",color:C.text,fontWeight:600,border:`1px solid ${C.border2}`},
    danger:  {background:`${C.red}14`,color:C.red,fontWeight:600,border:`1px solid ${C.red}33`},
  };
  return <button type={type} onClick={onClick} disabled={disabled} className="growth-btn" style={{
    ...styles[variant],
    border:styles[variant].border||"1px solid transparent",
    borderRadius:R.sm+2,
    // ~42 px de haut : assez pour le pouce sans alourdir les lignes denses.
    padding:"11px 17px",fontSize:14,minHeight:42,
    cursor:disabled?"not-allowed":"pointer",fontFamily:FONT,
    letterSpacing:-0.2,
    opacity:disabled?0.42:1,
    display:"inline-flex",alignItems:"center",justifyContent:"center",gap:7,
    ...style
  }}>{children}</button>;
};

// Les trois champs partagent exactement le même habillage : un seul objet,
// sinon ils divergent au premier correctif.
const fieldStyle = {
  background:C.bg2,
  border:`1px solid ${C.border2}`,
  borderRadius:R.sm,
  color:C.text,
  padding:"12px 14px",
  fontSize:16,              // 16 px minimum : en dessous, iOS zoome à la saisie
  outline:"none",
  fontFamily:FONT,
  width:"100%",
  letterSpacing:-0.2,
};
const fieldLabel = {...T.caption, color:C.text3, textTransform:"uppercase"};

const FInput = ({label,value,onChange,type="text",placeholder="",style={}}) => (
  <div style={{display:"flex",flexDirection:"column",gap:7}}>
    {label && <span style={fieldLabel}>{label}</span>}
    <input type={type} value={value} onChange={onChange} placeholder={placeholder}
      style={{...fieldStyle,...style}} />
  </div>
);

const FText = ({label,value,onChange,rows=2,placeholder=""}) => (
  <div style={{display:"flex",flexDirection:"column",gap:7}}>
    {label && <span style={fieldLabel}>{label}</span>}
    <textarea value={value} onChange={onChange} rows={rows} placeholder={placeholder}
      style={{...fieldStyle,resize:"vertical",lineHeight:1.5}}/>
  </div>
);

const FSelect = ({label,value,onChange,options,style={}}) => (
  <div style={{display:"flex",flexDirection:"column",gap:7}}>
    {label && <span style={fieldLabel}>{label}</span>}
    <select value={value} onChange={onChange} style={{...fieldStyle,...style}}>
      {options.map(o => <option key={o.value??o} value={o.value??o}>{o.label??o}</option>)}
    </select>
  </div>
);

const PBar = ({value,max=100,color=C.gold,h=5}) => (
  <div style={{background:C.border,borderRadius:99,height:h,overflow:"hidden"}}>
    <div style={{width:`${Math.min((value/max)*100,100)}%`,height:"100%",background:color,borderRadius:99,transition:"width .8s ease"}}/>
  </div>
);

const Badge = ({children,color,style={}}) => (
  <span style={{background:color+"18",color,border:`1px solid ${color}30`,borderRadius:20,padding:"2px 8px",fontSize:11,fontWeight:600,whiteSpace:"nowrap",letterSpacing:0.2,...style}}>{children}</span>
);

const IconBtn = ({name,onClick,title,color=C.text3,size=16,style={}}) => (
  <button onClick={onClick} title={title} style={{
    background:"none",border:"none",cursor:"pointer",padding:6,color,fontFamily:FONT,
    display:"inline-flex",alignItems:"center",justifyContent:"center",borderRadius:6,
    transition:"all .15s",...style
  }} onMouseEnter={e=>e.currentTarget.style.background=C.border} onMouseLeave={e=>e.currentTarget.style.background="none"}>
    <Icon name={name} size={size}/>
  </button>
);

// Combien de feuilles sont ouvertes. Un simple booléen ne suffit pas : si
// une feuille en ouvre une seconde, la fermeture de la première rendrait le
// menu alors que l'autre est encore là.
let feuillesOuvertes = 0;

const Modal = ({title,onClose,children,wide=false}) => {
  // Le menu du bas passait AU-DESSUS des boutons d'une feuille : « Confirmer »,
  // « Enregistrer » et « Annuler » étaient affichés, mais le doigt tombait sur
  // une pastille de navigation. Plutôt que de décaler chaque feuille d'une
  // hauteur de menu — ce qui en remonterait certaines sous l'encoche — on
  // efface le menu : dans une feuille on n'en a pas besoin, et il redescend
  // tout seul à la fermeture.
  useEffect(() => {
    feuillesOuvertes++;
    document.body.classList.add("feuille-ouverte");
    return () => {
      feuillesOuvertes = Math.max(0, feuillesOuvertes - 1);
      if (!feuillesOuvertes) document.body.classList.remove("feuille-ouverte");
    };
  }, []);

  // POURQUOI UN PORTAIL, et c'est un vrai bug qui a mordu le 19 decembre 2026.
  // `position:fixed` ne se repere sur l'ecran QUE si aucun ancetre ne porte
  // une transformation. Or les blocs de la mosaique entrent par l'animation
  // `fadeIn`, qui finit sur `transform:none` mais que le navigateur calcule
  // comme `matrix(1,0,0,1,0,0)` — une identite, qui ne deplace rien et qui
  // suffit pourtant a faire de la cellule le repere de tout ce qui est fixe
  // dedans. Mesure faite sur la feuille de l'abstinence : au lieu de couvrir
  // 594x869, elle occupait 544x250 a 410 px du haut, et son panneau de 799 px
  // debordait au-dessus de l'ecran. On voyait le contenu a cheval sur la page,
  // sans titre ni bouton de fermeture.
  //
  // Decaler l'animation ou retirer le transform marcherait le temps qu'on
  // oublie : la prochaine carte animee ramenerait le bug. Poser la feuille
  // dans <body> la met hors de portee de tout ancetre, pour toujours et pour
  // toutes les feuilles de l'application.
  const vue = (
  <div style={{position:"fixed",inset:0,background:"rgba(2,4,8,0.74)",backdropFilter:"blur(10px)",WebkitBackdropFilter:"blur(10px)",zIndex:500,display:"flex",alignItems:"flex-end",justifyContent:"center",animation:"fadeIn .18s ease-out"}} onClick={onClose}>
    <div style={{
      background:C.card,
      borderRadius:"24px 24px 0 0",
      // La marge basse inclut la zone du geste d'accueil : le menu s'étant
      // effacé, plus rien n'écarte le dernier bouton du bord de l'écran.
      padding:"24px 24px calc(24px + env(safe-area-inset-bottom,0px))",
      width:"100%",maxWidth:wide?780:640,maxHeight:"92vh",overflowY:"auto",
      border:`1px solid ${C.border2}`,borderBottom:"none",fontFamily:FONT,
      backdropFilter:"blur(20px)",WebkitBackdropFilter:"blur(20px)",
      boxShadow:"0 -24px 80px -20px rgba(0,0,0,0.7)",
      animation:"sheetUp .3s cubic-bezier(.2,.8,.2,1)",
    }} onClick={e=>e.stopPropagation()}>
      <div style={{width:38,height:4,borderRadius:99,background:C.border2,margin:"0 auto 16px"}}/>
      <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:18}}>
        <span style={{fontWeight:700,fontSize:18,letterSpacing:-0.3}}>{title}</span>
        <IconBtn name="x" onClick={onClose} size={18}/>
      </div>
      {children}
    </div>
  </div>
  );
  return typeof document === "undefined" ? vue : createPortal(vue, document.body);
};

// Le haut de TOUTES les pages, calqué sur l'accueil : la même aurore, le
// même centrage, la même échelle. Une page qui s'ouvre sur un titre de 22 px
// aligné à gauche, à côté d'une page qui s'ouvre sur un chiffre de 100 px
// centré, ne se ressemblent pas — et l'application a l'air faite en deux
// fois. Ici `force` (0 à 1) règle l'intensité de la lueur : les pages sans
// score prennent une valeur basse et constante.
const PageHero = ({titre, valeur, sous, force = 0.22, children}) => (
  <div className="hero">
    <div className="hero-aura" style={{
      "--aura-h": `${Math.round(210 + force * 130)}px`,
      "--aura-a": (0.09 + force * 0.30).toFixed(3),
      "--aura-white": "0",
    }}/>
    <div className="hero-inner">
      {valeur != null ? (
        <>
          <div className="hero-label" style={{color:C.text3}}>{titre}</div>
          <div className="hero-score" style={{color:C.text}}>{valeur}</div>
        </>
      ) : (
        <div className="page-titre">{titre}</div>
      )}
      {sous && <div className="hero-sub" style={{color:C.text3}}>{sous}</div>}
      {children}
    </div>
  </div>
);

const Sparkline = ({data,color=C.gold,h=50}) => {
  if (!data||data.length<2) return <div style={{height:h,background:C.bg2,borderRadius:8}}/>;
  const max=Math.max(...data,1),min=Math.min(...data,0),range=max-min||1;
  const W=300,H=h;
  const pts=data.map((v,i)=>`${(i/(data.length-1))*W},${H-((v-min)/range)*(H-6)-3}`).join(" ");
  const gid = "sg_"+color.replace("#","");
  return (
    <svg viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" style={{width:"100%",height:h,overflow:"visible"}}>
      <defs>
        <linearGradient id={gid} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor={color} stopOpacity="0.28"/>
          <stop offset="100%" stopColor={color} stopOpacity="0"/>
        </linearGradient>
      </defs>
      <polyline points={`0,${H} ${pts} ${W},${H}`} fill={`url(#${gid})`} stroke="none"/>
      <polyline points={pts} fill="none" stroke={color} strokeWidth={2.2} strokeLinecap="round" strokeLinejoin="round"/>
    </svg>
  );
};

const FilterChip = ({children,active,onClick,color}) => (
  <button onClick={onClick} style={{
    padding:"6px 12px",borderRadius:20,border:`1px solid ${active?(color||C.gold):C.border2}`,
    background: active ? (color||C.gold)+"18" : "transparent",
    color: active ? (color||C.gold) : C.text3,
    fontSize:12,fontWeight:600,cursor:"pointer",fontFamily:FONT,display:"inline-flex",alignItems:"center",gap:6
  }}>{children}</button>
);

const navArrow = {
  width:34,height:34,borderRadius:10,border:`1px solid ${C.border2}`,
  background:C.card2,color:C.text2,cursor:"pointer",fontFamily:FONT,
  display:"flex",alignItems:"center",justifyContent:"center"
};

// ─── LOGO ─────────────────────────────────────────────────────────────────────
// La marque : la même pousse que l'icône de l'application, pour qu'on la
// retrouve à l'identique sur l'écran d'accueil, dans l'onglet du navigateur
// et dans l'en-tête.
//
// Par défaut, la pousse SEULE, sans sa tuile : à 28 px sur un en-tête noir,
// une tuile noire ne se voit pas — elle n'a de sens que posée sur un fond
// inconnu (écran d'accueil, favicon). D'où le drapeau `tile`.
const Logo = ({size=32, tile=false}) => {
  // Un identifiant par instance. Sans ça, les deux logos de la page (barre
  // latérale et en-tête) déclarent le même dégradé ; le navigateur retient le
  // premier, et comme la barre latérale est masquée sous 980 px, le dégradé
  // n'existe pas — le logo de l'en-tête se peignait avec du vide. Il était
  // bien là, de la bonne taille, simplement invisible.
  const uid = useId().replace(/:/g, "");
  const gold = `gold-${uid}`, tileG = `tile-${uid}`, halo = `halo-${uid}`;
  return (
  <svg width={size} height={size}
    viewBox={tile ? "0 0 512 512" : "112 134 286 262"}
    fill="none" aria-hidden="true">
    <defs>
      <linearGradient id={gold} x1="0.1" y1="1" x2="0.9" y2="0">
        <stop offset="0%"   stopColor="#B88518"/>
        <stop offset="35%"  stopColor="#F0BB3C"/>
        <stop offset="70%"  stopColor="#FFF2C8"/>
        <stop offset="100%" stopColor="#D9A42A"/>
      </linearGradient>
      {tile && <>
        <linearGradient id={tileG} x1="0" y1="0" x2="0.3" y2="1">
          <stop offset="0%" stopColor="#1A1813"/><stop offset="100%" stopColor="#060605"/>
        </linearGradient>
        <radialGradient id={halo} cx="50%" cy="36%" r="62%">
          <stop offset="0%" stopColor="#FFC94A" stopOpacity="0.30"/>
          <stop offset="100%" stopColor="#000000" stopOpacity="0"/>
        </radialGradient>
      </>}
    </defs>
    {tile && <>
      <rect width="512" height="512" rx="114" fill={`url(#${tileG})`}/>
      <rect width="512" height="512" rx="114" fill={`url(#${halo})`}/>
      <rect x="1" y="1" width="510" height="510" rx="113" fill="none" stroke="#FFFFFF" strokeOpacity="0.09"/>
    </>}
    <g transform="translate(256 262) scale(0.92) translate(-260 -288)">
      <path d="M256 412 C 256 358 251 330 256 288 C 259 258 263 234 265 210"
            fill="none" stroke={`url(#${gold})`} strokeWidth="23" strokeLinecap="round"/>
      <path d="M250 300 C 208 258 158 216 120 232 C 142 282 196 318 250 300 Z" fill={`url(#${gold})`}/>
      <path d="M264 256 C 314 202 358 156 400 168 C 392 224 330 268 264 256 Z" fill={`url(#${gold})`}/>
    </g>
  </svg>
  );
};

// ─── TABS ─────────────────────────────────────────────────────────────────────
const TABS = [
  {id:"today",   icon:"sun",          l:"Jour"},
  {id:"tasks",   icon:"listCheck",    l:"Tâches"},
  {id:"jardin",  icon:"sprout",       l:"Jardin"},
  {id:"soir",    icon:"moon",         l:"Soir"},
  {id:"analyse", icon:"bar",          l:"Analyse"},
  {id:"me",      icon:"user",         l:"Moi"},
];

// La barre du bas n'en montre que CINQ. « Moi » est le profil : on y va une
// fois par semaine, pas six fois par jour. Il occupait une pastille sur six
// dans la seule barre où la place est comptée (6×52 + 5×6 + 2×12 = 366 px,
// la largeur d'un iPhone mini) et poussait les cinq destinations
// quotidiennes à 44 px sur les petits écrans. Il est désormais un bouton en
// haut à droite de l'accueil, là où l'on cherche son propre avatar.
// La barre latérale (≥ 980 px) le garde : là, la place ne manque pas.
const TABS_BAS = TABS.filter(t => t.id !== "me");

// ─── FOCUS TIMER (global, persistent) ────────────────────────────────────────
// Elapsed is derived from Date.now() - startTs so it is:
//   • correct after navigating between tabs (state lives at App root)
//   • correct after refresh / reopen (state restored from localStorage)
// The ticker only exists to force re-renders; it never accumulates state.
const TIMER_KEY = "growth.focusTimer.v1";
function useFocusTimer(setWorkSess) {
  const load = () => {
    try {
      const raw = localStorage.getItem(TIMER_KEY);
      if (!raw) return null;
      const v = JSON.parse(raw);
      if (!v || typeof v !== "object" || !v.running || !v.startTs) return null;
      return v;
    } catch { return null; }
  };
  const [state, setState] = useState(() => load() || {
    running:false, startTs:null, targetMin:0, selTask:"", focus:"",
  });
  const [, forceTick] = useState(0);

  // Persist every state change.
  useEffect(() => {
    try {
      if (state.running) localStorage.setItem(TIMER_KEY, JSON.stringify(state));
      else localStorage.removeItem(TIMER_KEY);
    } catch {/* ignore quota / private-mode errors */}
  }, [state]);

  // Tick (1s) only while running — advances the displayed elapsed.
  useEffect(() => {
    if (!state.running) return;
    const id = setInterval(() => forceTick(x => (x + 1) & 0xffff), 1000);
    return () => clearInterval(id);
  }, [state.running]);

  // Sync across tabs / windows.
  useEffect(() => {
    const onStorage = (e) => {
      if (e.key !== TIMER_KEY) return;
      const v = load();
      if (v) setState(v);
      else setState(s => ({...s, running:false, startTs:null}));
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, []);

  const elapsedSec = state.running && state.startTs
    ? Math.max(0, Math.floor((Date.now() - state.startTs) / 1000))
    : 0;

  const start = (targetMin = 0, opts = {}) => {
    setState({
      running:true,
      startTs: Date.now(),
      targetMin,
      selTask: opts.selTask ?? state.selTask ?? "",
      focus:   opts.focus   ?? state.focus   ?? "",
    });
  };

  const stop = (dateKey) => {
    if (!state.running || !state.startTs) {
      setState(s => ({...s, running:false, startTs:null, targetMin:0}));
      return 0;
    }
    const dur = Math.round((Date.now() - state.startTs) / 60000);
    if (dur > 0 && typeof setWorkSess === "function") {
      setWorkSess(prev => [...(prev||[]), {
        id: Date.now().toString(),
        date: dateKey,
        duration: dur,
        task: state.selTask || "",
        focus: state.focus || "",
      }]);
    }
    setState(s => ({...s, running:false, startTs:null, targetMin:0}));
    return dur;
  };

  const updateMeta = (patch) => setState(s => ({...s, ...patch}));

  // DECREASE-ONLY edit while running: reset elapsed to a smaller value (in seconds)
  // by shifting startTs forward. Returns true if applied, false if rejected.
  // Increasing elapsed is mathematically refused so the user cannot inflate data.
  const adjustElapsed = (newSec) => {
    if (!state.running || !state.startTs) return false;
    const cur = Math.floor((Date.now() - state.startTs) / 1000);
    const safe = Math.max(0, Math.floor(newSec));
    if (safe > cur) return false; // refuse increases
    setState(s => ({...s, startTs: Date.now() - safe * 1000}));
    return true;
  };

  // Auto-stop when a timed session reaches its target (checked on every tick).
  useEffect(() => {
    if (!state.running || !state.targetMin) return;
    if (elapsedSec >= state.targetMin * 60) stop(todayStr());
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [elapsedSec, state.running, state.targetMin]);

  return { state, elapsedSec, start, stop, updateMeta, adjustElapsed };
}


// La feuille de style de toute l'application. Elle est un composant à part
// parce qu'elle doit être rendue DERRIÈRE LE VERROU aussi : rendue seulement
// dans l'écran principal, l'écran de code s'affichait sans une seule règle,
// touches grises empilées sur fond noir. Un écran de connexion qui a l'air
// cassé donne l'impression que l'application l'est.
const Feuille = () => (
      <style>{`
        /* ══════════════════════════════════════════════════════════════════
           GROWTH — SYSTÈME VISUEL : NOIR + OR
           ------------------------------------------------------------------
           Trois règles, et tout le reste en découle :

           1. UN SEUL ACCENT. L'or dit « fait, acquis, récompense ». Le reste
              est du blanc à différentes opacités. C'est ce qui rend sobre.

           2. LE FLOU COÛTE CHER. backdrop-filter force le navigateur à
              refiltrer le fond à chaque image. Sur une liste de vingt lignes
              qui défile, un téléphone décroche. Donc : flou UNIQUEMENT sur
              les éléments fixes et peu nombreux (en-tête, barre d'onglets,
              feuilles, calques modaux) — classe .glass. Les cartes et les
              lignes de liste utilisent .surface : un dégradé opaque + un
              filet. Sur fond noir l'œil ne fait pas la différence, et ça
              défile à 60 images par seconde.

           3. ON N'ANIME QUE transform ET opacity. Ce sont les deux seules
              propriétés que le compositeur traite sans refaire la mise en
              page. Une seule courbe, celle d'iOS, pour que tout le mouvement
              de l'application ait l'air de venir de la même main.
           ══════════════════════════════════════════════════════════════════ */

        :root{
          --gold:${C.gold};
          --gold-rgb:${GOLD_RGB};
          --spring:cubic-bezier(.32,.72,0,1);   /* la courbe iOS */
          --quick:cubic-bezier(.4,0,.2,1);
        }

        *{box-sizing:border-box}
        html,body{
          margin:0;background:${C.bg};font-family:${FONT};
          -webkit-font-smoothing:antialiased;-moz-osx-font-smoothing:grayscale;
          text-rendering:optimizeLegibility;
          /* Chasse fixe sur les chiffres : sans ça un score qui passe de 9 à
             10 fait sauter toute la ligne. */
          font-variant-numeric:tabular-nums;
          /* Pas de flash gris au toucher, et pas d'attente de 300 ms. */
          -webkit-tap-highlight-color:transparent;
          touch-action:manipulation;
          overscroll-behavior-y:none;
        }
        body{background:${C.bg};background-attachment:fixed}
        input,select,textarea,button{font-family:${FONT};font-variant-numeric:tabular-nums}
        ::selection{background:rgba(${GOLD_RGB},.26);color:${C.text}}
        ::-webkit-scrollbar{width:6px;height:6px}
        ::-webkit-scrollbar-thumb{background:${C.border2};border-radius:99px}
        ::-webkit-scrollbar-thumb:hover{background:${C.text4}}
        ::-webkit-scrollbar-track{background:transparent}

        /* Anneau de focus visible au clavier seulement — jamais à la souris. */
        :focus{outline:none}
        :focus-visible{outline:2px solid rgba(${GOLD_RGB},.75);outline-offset:2px;border-radius:6px}

        input[type=range]{-webkit-appearance:none;width:100%;height:4px;border-radius:99px;outline:none;background:${C.border2}}
        input[type=range]::-webkit-slider-thumb{-webkit-appearance:none;width:22px;height:22px;border-radius:50%;cursor:pointer;background:${C.gold};box-shadow:0 2px 8px rgba(0,0,0,.5), 0 0 0 1px rgba(255,255,255,.25) inset}
        input[type=date],input[type=time]{color-scheme:dark}
        input:focus,select:focus,textarea:focus{
          border-color:rgba(${GOLD_RGB},.55)!important;
          box-shadow:0 0 0 3px rgba(${GOLD_RGB},.13);
        }
        input::placeholder,textarea::placeholder{color:${C.text4}}

        /* ── Les deux matières ────────────────────────────────────────────── */

        /* .surface — la matière de tous les jours. Aucun flou : un dégradé
           très léger de haut en bas (la lumière vient d'en haut), un filet
           clair, une ombre portée courte. */
        .surface{
          background:
            linear-gradient(180deg, rgba(255,255,255,0.032), rgba(255,255,255,0.010) 52%, rgba(255,255,255,0)),
            ${C.cardS};
          border:1px solid ${C.border};
          box-shadow:0 8px 20px -18px rgba(0,0,0,.95);
        }

        /* .glass — le vrai verre, réservé au châssis fixe. La saturation
           poussée est ce qui distingue le verre d'un simple voile gris. */
        .glass{
          background:rgba(22,22,26,0.62);
          backdrop-filter:blur(24px) saturate(180%);
          -webkit-backdrop-filter:blur(24px) saturate(180%);
          border:1px solid ${C.border2};
          box-shadow:
            0 1px 0 rgba(255,255,255,.08) inset,
            0 -1px 0 rgba(0,0,0,.5) inset,
            0 20px 48px -24px rgba(0,0,0,.9);
        }

        /* Teinte or : pour la carte du jour, une réussite, un élément actif. */
        .glass-gold, .surface-gold{
          border-color:rgba(${GOLD_RGB},.26);
          box-shadow:
            0 1px 0 rgba(255,255,255,.07) inset,
            0 0 0 1px rgba(${GOLD_RGB},.07),
            0 18px 46px -26px rgba(${GOLD_RGB},.42);
        }

        /* Les cartes partagent la matière bon marché. */
        .growth-card{ }
        .growth-card.glass{
          background:
            linear-gradient(180deg, rgba(255,255,255,0.032), rgba(255,255,255,0.010) 52%, rgba(255,255,255,0)),
            ${C.cardS};
          backdrop-filter:none;-webkit-backdrop-filter:none;
          border:1px solid ${C.border};
          box-shadow:0 8px 20px -18px rgba(0,0,0,.95);
        }
        button, .growth-card[role="button"], [role="button"]{
          -webkit-tap-highlight-color:transparent;
          touch-action:manipulation;
        }
        button:not(:disabled):active{transform:scale(.97)}
        .parcelle:active{transform:scale(.94)}
        .med:active{transform:scale(.9)}
        .growth-card.lift:active{transform:scale(.985)}
        @media (prefers-reduced-motion:reduce){
          button:not(:disabled):active,.parcelle:active,.med:active,
          .growth-card.lift:active{transform:none}
        }
        .growth-card.lift{transition:transform .18s var(--spring), border-color .14s var(--quick)}

        @media (hover:hover) and (pointer:fine){
          .growth-card.lift:hover{transform:translateY(-2px);border-color:${C.border2}}
          /* Toute surface sur laquelle on peut cliquer repond au survol.
             C'est la difference la plus nette entre une page et une
             application sur un ordinateur, et elle ne coute rien au
             telephone, qui n'entre jamais dans cette regle. */
          .surface[role="button"]:hover, button.surface:hover,
          .growth-card[role="button"]:hover{
            border-color:${C.border2};
            background:
              linear-gradient(180deg, rgba(255,255,255,0.055), rgba(255,255,255,0.020) 52%, rgba(255,255,255,0.004)),
              ${C.cardS};
          }
          .surface[role="button"], button.surface, .growth-card[role="button"]{
            transition:border-color .14s var(--quick), background .14s var(--quick);
          }
        }

        /* ── L'AURORE ──────────────────────────────────────────────────────
           La signature de l'application. Une lueur qui monte du haut de
           l'écran et dont la hauteur et l'intensité suivent le score du jour.
           Journée pleine : elle monte haut et vire au blanc chaud. Journée
           creuse : elle reste basse et sourde. C'est la météo, et elle ne
           coûte qu'un dégradé — aucun calcul, aucune image.
           Les variables sont posées en style inline par le composant. */
        .aura{
          position:absolute; left:50%; top:0; transform:translateX(-50%);
          width:160%; height:var(--aura-h,260px);
          pointer-events:none; z-index:0;
          background:
            radial-gradient(60% 100% at 50% 0%,
              rgba(255,255,255,var(--aura-white,0)) 0%,
              rgba(var(--aura-rgb,${GOLD_RGB}),var(--aura-a,.22)) 38%,
              rgba(var(--aura-rgb,${GOLD_RGB}),0) 72%);
          filter:blur(var(--aura-blur,18px));
          opacity:var(--aura-o,1);
          transition:height .9s var(--spring), opacity .9s var(--spring);
          /* Elle respire. Dix-huit secondes par cycle, deux pour cent
             d'amplitude : on ne la voit pas bouger, on sent que l'ecran est
             vivant. Plus rapide ou plus ample, ca devient un clignotement et
             ca fatigue en trois jours. */
          animation:respire 18s ease-in-out infinite;
        }
        @keyframes respire{
          0%,100%{transform:translateX(-50%) scale(1);opacity:var(--aura-o,1)}
          50%{transform:translateX(-50%) scale(1.045);
              opacity:calc(var(--aura-o,1) * .88)}
        }
        /* Un halo tres lent derriere toute la page : il ne se voit pas, il
           empeche le noir d'etre plat. */
        .growth-column{position:relative}
        .growth-column::before{
          content:"";position:fixed;inset:-20% -20% auto -20%;height:70vh;
          pointer-events:none;z-index:0;
          background:radial-gradient(45% 55% at 30% 0%,
            rgba(${GOLD_RGB},.05) 0%, rgba(${GOLD_RGB},0) 70%);
          animation:derive 34s ease-in-out infinite;
        }
        @keyframes derive{
          0%,100%{transform:translate3d(0,0,0)}
          50%{transform:translate3d(9%,2%,0)}
        }
        @media (prefers-reduced-motion:reduce){
          .aura,.growth-column::before{animation:none}
        }

        /* ── Boutons ──────────────────────────────────────────────────────── */
        button{-webkit-tap-highlight-color:transparent}
        .growth-btn{
          transition:transform .13s var(--quick), filter .18s, box-shadow .22s;
        }
        .growth-btn:hover:not(:disabled){filter:brightness(1.07)}
        /* L'enfoncement : léger, rapide, et il revient en ressort. */
        .growth-btn:active:not(:disabled){transform:scale(.965)}

        /* ── Lignes de liste en gélule (cf. l'app de référence) ───────────── */
        .pill-row{
          display:flex;align-items:center;gap:13px;
          padding:11px 13px;border-radius:${R.pill}px;
          background:linear-gradient(180deg, rgba(255,255,255,.055), rgba(255,255,255,.012)), ${C.cardS};
          border:1px solid ${C.border};
          box-shadow:0 1px 0 rgba(255,255,255,.05) inset, 0 8px 20px -16px rgba(0,0,0,.9);
          transition:transform .16s var(--quick), box-shadow .3s var(--spring), border-color .25s;
          cursor:pointer;
        }
        .pill-row:active{transform:scale(.985)}
        /* Faite : la gélule s'éclaire de l'intérieur, par la gauche. */
        .pill-row.done{
          border-color:rgba(${GOLD_RGB},.30);
          background:
            radial-gradient(130% 150% at 0% 50%, rgba(${GOLD_RGB},.20), rgba(${GOLD_RGB},.04) 55%, transparent 78%),
            linear-gradient(180deg, rgba(255,255,255,.05), rgba(255,255,255,.01)),
            ${C.cardS};
          box-shadow:0 1px 0 rgba(255,255,255,.06) inset, 0 10px 28px -18px rgba(${GOLD_RGB},.5);
        }
        .pill-icon{
          width:42px;height:42px;border-radius:50%;flex-shrink:0;
          display:flex;align-items:center;justify-content:center;
          background:rgba(255,255,255,.055);
          border:1px solid rgba(255,255,255,.07);
          color:${C.text2};
        }
        .pill-row.done .pill-icon{color:${C.gold};border-color:rgba(${GOLD_RGB},.28);background:rgba(${GOLD_RGB},.10)}
        /* La coche : un cercle vide qui se remplit. Le trait se dessine. */
        .pill-check{
          width:28px;height:28px;border-radius:50%;flex-shrink:0;
          border:1.8px solid ${C.border2};background:transparent;
          display:flex;align-items:center;justify-content:center;
          color:transparent;
          transition:background .25s var(--spring), border-color .25s, color .2s, transform .2s var(--spring);
        }
        .pill-row.done .pill-check{
          background:${C.gold};border-color:${C.gold};color:${"#1A1300"};
          box-shadow:0 0 16px -2px rgba(${GOLD_RGB},.6);
        }
        .pill-row:active .pill-check{transform:scale(.88)}

        /* ── Segmenté, façon iOS : la pastille glisse, elle n'apparaît pas ── */
        .seg{
          position:relative;display:flex;padding:3px;border-radius:${R.pill}px;
          background:rgba(255,255,255,.055);border:1px solid ${C.border};
        }
        .seg-thumb{
          position:absolute;top:3px;bottom:3px;border-radius:${R.pill}px;
          background:${C.gold};
          box-shadow:0 2px 10px -2px rgba(${GOLD_RGB},.55);
          transition:left .34s var(--spring), width .34s var(--spring);
          z-index:0;
        }
        .seg-item{
          position:relative;z-index:1;flex:1;border:none;background:none;cursor:pointer;
          padding:8px 10px;font-size:13px;font-weight:600;letter-spacing:-.2px;
          color:${C.text3};transition:color .25s;font-family:${FONT};
        }
        .seg-item.on{color:${"#1A1300"}}

        /* ══ LE HÉROS ════════════════════════════════════════════════════
           Le haut de l'écran d'accueil. Il sort du cadre : les marges
           négatives annulent exactement le padding de .growth-main, pour que
           l'aurore aille toucher les bords de l'écran. Si ce padding change,
           ces marges doivent changer avec lui. */
        .hero{
          position:relative; isolation:isolate; overflow:hidden;
          margin:calc(-1 * var(--top)) -16px 0;
          padding:calc(var(--top) + 8px) 18px 22px;
        }
        @media (min-width:520px){ .hero{margin:calc(-1 * var(--top)) -22px 0; padding:calc(var(--top) + 10px) 24px 24px} }
        @media (min-width:980px){ .hero{margin:calc(-1 * var(--top)) -32px 0; padding:calc(var(--top) + 10px) 32px 28px} }

        /* L'aurore : deux lueurs superposées — l'or d'abord, le blanc par
           dessus, qui n'arrive qu'aux scores élevés. Posée derrière le
           contenu par z-index négatif, contenue par isolation:isolate. */
        .hero-aura{
          position:absolute; left:50%; top:0; transform:translateX(-50%);
          width:180%; height:var(--aura-h,260px); z-index:-1; pointer-events:none;
          /* Les deux couches tiennent leur valeur sur un plateau avant de
             s'éteindre. Sans ce plateau, un dégradé radial perd la moitié de
             son opacité à mi-rayon : la lueur paraissait vive tout en haut et
             sale derrière le chiffre, qui est pourtant l'endroit qui compte. */
          background:
            radial-gradient(78% 94% at 50% 2%,
              rgba(255,255,255,var(--aura-white,0)) 0%,
              rgba(255,255,255,var(--aura-white,0)) 44%,
              rgba(255,255,255,0) 88%),
            radial-gradient(86% 108% at 50% 0%,
              rgba(var(--aura-rgb,${GOLD_RGB}),var(--aura-a,.3)) 0%,
              rgba(var(--aura-rgb,${GOLD_RGB}),var(--aura-a,.3)) 40%,
              rgba(var(--aura-rgb,${GOLD_RGB}),0) 86%);
          filter:blur(26px);
          /* La bascule nuit/jour dure une demi-seconde : assez lente pour
             qu'on la voie, assez rapide pour qu'on ne s'arrête pas dans la
             zone illisible du milieu. */
          transition:height .6s var(--spring), background .55s linear;
        }
        .hero-inner{position:relative}

        .hero-top{display:flex;align-items:center;justify-content:space-between;gap:10px;min-height:28px}
        /* Pastilles sombres translucides : lisibles aussi bien sur le noir
           que sur l'or vif, donc aucun conditionnel à maintenir. */
        .hero-chip{
          display:inline-flex;align-items:center;gap:5px;
          padding:6px 12px;border-radius:${R.pill}px;
          background:rgba(0,0,0,.40);border:1px solid rgba(255,255,255,.12);
          backdrop-filter:blur(10px);-webkit-backdrop-filter:blur(10px);
          font-size:12px;font-weight:600;letter-spacing:-.1px;color:#EDEDF0;
        }
        /* La majuscule n'est juste que sur une date (« 7 déc. ») ; sur une
           phrase elle capitalise chaque mot. */
        .hero-chip-date{text-transform:capitalize}
        .hero-chip-btn{cursor:pointer;font-family:inherit;transition:transform .15s var(--quick)}
        .hero-chip-btn:active{transform:scale(.94)}
        /* Le bouton « Moi ». Il est rond et il est seul à l'être dans le
           héros : c'est ce qui le fait lire comme un avatar et pas comme une
           étiquette. Il ne prend pas l'or — l'or, dans le héros, dit « tenu ». */
        .hero-moi{
          flex:0 0 auto;width:32px;height:32px;border-radius:50%;
          display:inline-flex;align-items:center;justify-content:center;
          /* Même matière que .hero-chip — sombre et translucide — pour la
             même raison : lisible sur le noir comme sur l'or vif du mode
             jour, sans un seul conditionnel à maintenir. Un fond blanc
             translucide disparaîtrait dès que le jour se lève. */
          background:rgba(0,0,0,.40);border:1px solid rgba(255,255,255,.12);
          backdrop-filter:blur(10px);-webkit-backdrop-filter:blur(10px);
          color:#EDEDF0;cursor:pointer;font-family:inherit;
          transition:transform .15s var(--quick), background .2s;
        }
        .hero-moi:active{transform:scale(.9)}
        @media (min-width:980px){ .hero-moi{display:none} }

        /* ── Le verrou ────────────────────────────────────────────────────
           Plein écran, noir, le logo et rien d'autre. Les touches font 68 px
           de côté : on tape son code d'une main, souvent en marchant, et une
           touche manquée fait recommencer les quatre chiffres. */
        .verrou{position:fixed;inset:0;z-index:300;background:#000;
          display:flex;align-items:center;justify-content:center;
          padding:max(24px, env(safe-area-inset-top)) 24px max(24px, env(safe-area-inset-bottom));}
        .verrou::before{content:"";position:absolute;inset:-20% -20% 40% -20%;
          background:radial-gradient(60% 50% at 50% 0%, rgba(255,201,74,.16), transparent 70%);
          pointer-events:none;}
        .verrou-boite{position:relative;display:flex;flex-direction:column;align-items:center;gap:0;width:100%;max-width:300px}
        .verrou-titre{font-size:22px;font-weight:800;letter-spacing:-.6px;color:#fff;margin-top:16px}
        .verrou-sous{font-size:13px;color:rgba(255,255,255,.45);margin-top:4px}
        .verrou-err{font-size:12px;color:#FF6B6B;margin-top:12px;text-align:center;line-height:1.45}
        .verrou-points{display:flex;gap:16px;margin:28px 0 34px}
        .verrou-points span{width:13px;height:13px;border-radius:999px;
          border:1.5px solid rgba(255,255,255,.28);transition:all .16s}
        .verrou-points span.plein{background:rgb(255,201,74);border-color:rgb(255,201,74);
          box-shadow:0 0 14px rgba(255,201,74,.55)}
        .verrou-points.faux{animation:secoue .42s}
        @keyframes secoue{10%,90%{transform:translateX(-3px)}30%,70%{transform:translateX(6px)}50%{transform:translateX(-6px)}}
        .verrou-pave{display:grid;grid-template-columns:repeat(3,68px);gap:16px;justify-content:center}
        .verrou-pave button{width:68px;height:68px;border-radius:999px;border:1px solid rgba(255,255,255,.10);
          background:rgba(255,255,255,.055);color:#fff;font-family:inherit;font-size:25px;font-weight:500;
          cursor:pointer;display:flex;align-items:center;justify-content:center;transition:transform .12s, background .12s}
        .verrou-pave button:active{transform:scale(.93);background:rgba(255,255,255,.14)}
        .verrou-pave button.vide{background:transparent;border-color:transparent;font-size:21px;color:rgba(255,255,255,.55)}
        .verrou-cta{margin-top:26px;width:100%;padding:15px;border-radius:14px;border:none;font-family:inherit;
          font-size:15px;font-weight:700;color:#1A1300;background:linear-gradient(135deg,#FFC94A,#FFC94Add);cursor:pointer}
        .verrou-plat{margin-top:10px;width:100%;padding:13px;border-radius:14px;background:transparent;
          border:1px solid rgba(255,255,255,.12);color:rgba(255,255,255,.6);font-family:inherit;font-size:14px;cursor:pointer}
        @media (prefers-reduced-motion:reduce){ .verrou-points.faux{animation:none} }

        .hero-label{
          text-align:center;margin-top:10px;transition:color .55s linear;
          font-size:15px;font-weight:600;letter-spacing:-.2px;text-transform:capitalize;
        }
        .hero-score{
          text-align:center;
          font-size:clamp(66px, 24vw, 108px);
          font-weight:800;line-height:.9;letter-spacing:-.055em;
          font-variant-numeric:tabular-nums;
          transition:color .55s linear;
        }
        .hero-pct{font-size:.42em;font-weight:700;letter-spacing:-.02em;opacity:.5}
        .hero-sub{transition:color .55s linear;text-align:center;margin-top:8px;font-size:12px;font-weight:600;letter-spacing:-.1px}

        /* La semaine : sept pastilles qui montrent ET qui naviguent. */
        .hero-week{display:grid;grid-template-columns:repeat(7,1fr);gap:5px;margin-top:18px}
        .hero-day{
          display:flex;flex-direction:column;align-items:center;justify-content:center;gap:1px;
          padding:8px 0 9px;border-radius:15px;border:1px solid;cursor:pointer;
          font-family:inherit;
          transition:transform .18s var(--spring), background .35s var(--spring), color .35s;
        }
        .hero-day:disabled{cursor:default}
        .hero-day:active:not(:disabled){transform:scale(.9)}
        .hero-day-n{font-size:11px;font-weight:600;opacity:.7;line-height:1}
        .hero-day-d{font-size:15px;font-weight:700;line-height:1.15;font-variant-numeric:tabular-nums}

        .hero-actions{display:flex;gap:8px;margin-top:14px}
        .hero-btn{
          flex:1;display:inline-flex;align-items:center;justify-content:center;gap:7px;
          min-height:44px;padding:0 14px;border-radius:${R.pill}px;
          background:rgba(0,0,0,.40);border:1px solid rgba(255,255,255,.13);
          backdrop-filter:blur(10px);-webkit-backdrop-filter:blur(10px);
          color:#F2F2F5;font-size:14px;font-weight:600;letter-spacing:-.2px;
          font-family:inherit;cursor:pointer;
          transition:transform .13s var(--quick), background .25s;
        }
        .hero-btn:active{transform:scale(.97)}
        /* Trois faits, une ligne, sans cadre : le chiffre d'abord, le mot
           ensuite. Des cartes autour auraient dit trois fois « ceci est une
           donnée » pour trois nombres qui tiennent sur une ligne. */
        .analyse-faits{
          display:grid;grid-template-columns:repeat(3,1fr);gap:10px;margin-top:18px;text-align:center;
        }
        .analyse-faits div{display:flex;flex-direction:column;gap:3px;min-width:0}
        .analyse-faits b{font-size:21px;font-weight:800;letter-spacing:-.5px;color:${C.gold};
                         font-variant-numeric:tabular-nums;line-height:1}
        .analyse-faits span{font-size:11px;font-weight:600;color:${C.text3};line-height:1.25}
        .page-titre{
          text-align:center;font-size:30px;font-weight:800;letter-spacing:-.03em;
          line-height:1.1;
        }
        .hero-watch{
          display:flex;flex-wrap:wrap;justify-content:center;align-items:center;gap:4px 14px;
          margin-top:14px;font-size:12px;font-weight:600;letter-spacing:-.1px;
        }

        /* ── Les domaines en cases ────────────────────────────────────────
           Deux par ligne. La case ouverte s'étend sur toute la largeur, à sa
           place dans la grille : rien ne saute, la liste se déplie sur place. */
        .cat-grid{display:grid;grid-template-columns:1fr 1fr;gap:10px;align-items:start}
        .cat-case{margin:0}
        .cat-case.ouverte{grid-column:1 / -1}
        /* L'apercu dans la case repliee : les habitudes du domaine,
           cochables sur place. C'est ce qui remplit la case au lieu d'un
           ratio et d'une barre, et ca evite un aller-retour pour cocher. */
        /* ── LA BASCULE TACHES / CARNET ──────────────────────────────
           Deux pastilles dans un rail. Chacune porte son compte : il faut
           qu'on voie que le carnet existe et ce qu'il contient, sans y
           aller. */
        .seg{display:flex;gap:4px;padding:4px;border-radius:999px;
          background:${C.card2};border:1px solid ${C.border};
          align-self:flex-start}
        .seg button{display:inline-flex;align-items:center;gap:7px;
          padding:7px 15px;border-radius:999px;border:none;background:transparent;
          color:${C.text3};font-size:13px;font-weight:600;cursor:pointer;
          font-family:inherit;transition:background .18s, color .18s}
        .seg button.on{background:${C.gold};color:${ON_GOLD};font-weight:800}
        .seg button i{font-style:normal;font-size:11px;font-weight:700;
          color:${C.text4};padding:1px 6px;border-radius:999px;
          background:rgba(255,255,255,.05)}
        .seg button.on i{color:${ON_GOLD};background:rgba(0,0,0,.14)}

        /* ── LE CARNET ───────────────────────────────────────────────── */
        .carnet-liste{display:flex;flex-direction:column;gap:8px}
        @media (min-width:760px){
          .carnet-liste{display:grid;grid-template-columns:1fr 1fr;gap:10px;
            align-items:start}
        }
        @media (min-width:1200px){
          .carnet-liste{grid-template-columns:repeat(3,1fr)}
        }
        .cn-l{display:flex;flex-direction:column;gap:6px;text-align:left;
          background:${C.card};border:1px solid ${C.border};
          border-radius:${R.md}px;padding:14px;cursor:pointer;
          font-family:inherit;color:${C.text};
          transition:border-color .2s, transform .18s var(--spring)}
        .cn-l:active{transform:scale(.99)}
        /* Une note epinglee porte un filet d'or a gauche. Pas un fond dore :
           plusieurs notes importantes rempliraient l'ecran de jaune. */
        .cn-l.pin{border-left:2px solid ${C.gold};padding-left:13px}
        .cn-ent{display:flex;align-items:flex-start;gap:8px}
        .cn-t{flex:1;min-width:0;font-size:14.5px;font-weight:700;
          letter-spacing:-.2px;color:${C.text};line-height:1.35}
        .cn-pin{flex-shrink:0;width:26px;height:26px;margin:-4px -4px 0 0;
          display:inline-flex;align-items:center;justify-content:center;
          border-radius:50%}
        .cn-d{font-size:12px;color:${C.text3}}
        .cn-b{font-size:12.5px;color:${C.text4};line-height:1.55;
          display:-webkit-box;-webkit-line-clamp:3;-webkit-box-orient:vertical;
          overflow:hidden}
        .cn-pied{display:flex;align-items:center;gap:8px;margin-top:2px;
          font-size:11px;color:${C.text4};font-weight:500}
        .cn-pied > span:last-child{margin-left:auto}
        .cn-proj{padding:2px 8px;border-radius:999px;
          border:1px solid ${C.border2};color:${C.text3};font-weight:600}

        /* ── LES MEDAILLES : une colonne par theme ──────────────────── */
        .med-grille{display:grid;grid-template-columns:repeat(2,1fr);gap:8px;
          margin-top:12px}
        @media (min-width:560px){ .med-grille{grid-template-columns:repeat(3,1fr)} }
        @media (min-width:900px){ .med-grille{grid-template-columns:repeat(5,1fr)} }
        .med-col{display:flex;flex-direction:column;gap:8px;text-align:left;
          background:${C.card2};border:1px solid ${C.border};border-radius:${R.sm}px;
          padding:11px 10px;cursor:pointer;font-family:inherit;
          transition:border-color .18s, transform .18s var(--spring)}
        .med-col:active{transform:scale(.97)}
        .mc-ent{display:flex;align-items:center;gap:6px;min-width:0}
        .mc-nom{font-size:10.5px;font-weight:800;letter-spacing:.7px;
          text-transform:uppercase;color:${C.text3};
          overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
        /* Une ligne par echelle dans la colonne. Un filet les separe :
           deux series de jetons collees se lisent comme une seule. */
        .mc-ech{display:flex;flex-direction:column;gap:5px;padding-top:7px;
          border-top:1px solid ${C.border}}
        .mc-ech:first-of-type{padding-top:0;border-top:none}
        .mc-fam{font-size:9px;font-weight:800;letter-spacing:.8px;
          text-transform:uppercase;color:${C.text4}}
        .mc-val{font-size:10.5px;color:${C.text4};line-height:1.3}
        .mc-val b{font-size:17px;font-weight:800;color:${C.text};
          letter-spacing:-.5px;margin-right:3px}
        /* Le chiffre d'aujourd'hui, a cote du record. Sans lui, « 10 jours
           d'affilee » ne dit pas si c'est le maximum atteint ou la serie en
           cours — Nour a pose exactement cette question. */
        .mc-vif{font-size:10px;color:${C.text4};line-height:1.2}
        .mc-vif b{font-weight:800;color:rgba(${GOLD_RGB},.95);margin-left:2px}
        .mc-paliers{display:flex;flex-wrap:wrap;gap:4px}
        .mf-fam{font-size:10px;font-weight:800;letter-spacing:1px;
          text-transform:uppercase;color:${C.gold}}
        /* Un jeton par palier. Gagne = plein ; vise = cercle d'or avec sa
           jauge ; a venir = sobre. On ne voit jamais un palier barre : une
           medaille ne se perd pas, elle n'est pas encore atteinte. */
        .mc-p{position:relative;min-width:26px;height:20px;border-radius:999px;
          display:inline-flex;align-items:center;justify-content:center;
          border:1px solid ${C.border2};background:transparent;overflow:hidden}
        .mc-p i{font-style:normal;font-size:9.5px;font-weight:700;
          color:${C.text4};position:relative;z-index:2;padding:0 5px}
        .mc-p.on{background:${C.gold};border-color:${C.gold}}
        .mc-p.on i{color:${ON_GOLD}}
        .mc-p.vise{border-color:rgba(${GOLD_RGB},.55)}
        .mc-p.vise i{color:${C.gold}}
        .mc-p em{position:absolute;inset:0;display:block}
        .mc-p em u{display:block;height:100%;text-decoration:none;
          background:rgba(${GOLD_RGB},.2);
          transition:width .7s cubic-bezier(.2,.8,.2,1)}

        .mf-l{display:flex;align-items:center;gap:10px;padding:9px 11px;
          border-radius:${R.sm}px;background:${C.card2};
          border:1px solid ${C.border}}
        .mf-l.on{border-color:rgba(${GOLD_RGB},.32);
          background:rgba(${GOLD_RGB},.07)}
        .mf-j{width:18px;height:18px;border-radius:50%;flex-shrink:0;
          border:1.5px solid ${C.border2};display:flex;align-items:center;
          justify-content:center;color:${ON_GOLD}}
        .mf-l.on .mf-j{background:${C.gold};border-color:${C.gold}}
        .mf-t{font-size:12.5px;font-weight:600;color:${C.text2}}
        .mf-e{margin-left:auto;font-size:11px;color:${C.text4}}
        .mf-l.on .mf-e{color:${C.gold}}

        /* ── LE RAPPEL DE FIN DE SEMAINE ─────────────────────────────── */
        .bandeau-sem{display:flex;align-items:center;gap:11px;margin-bottom:14px;
          padding:11px 12px;border-radius:${R.sm}px;
          background:linear-gradient(135deg, rgba(${GOLD_RGB},.13), rgba(${GOLD_RGB},.04));
          border:1px solid rgba(${GOLD_RGB},.26);
          animation:fadeIn .4s var(--spring) both}
        .bs-txt{flex:1;min-width:0;display:flex;flex-direction:column;gap:2px}
        .bs-txt b{font-size:12.5px;font-weight:700;color:${C.text}}
        .bs-txt span{font-size:11px;color:${C.text3};line-height:1.4}
        .bs-ok{flex-shrink:0;background:${C.gold};color:${ON_GOLD};border:none;
          border-radius:999px;padding:7px 14px;font-size:12px;font-weight:700;
          font-family:inherit;cursor:pointer}
        .bs-non{flex-shrink:0;background:none;border:none;padding:4px;
          cursor:pointer;color:${C.text4};display:flex}

        /* Les deux champs de la semaine. */
        .ch-l{display:flex;flex-direction:column;gap:7px}
        .ch-l > span{font-size:12px;font-weight:600;color:${C.text2}}
        .ch-r{display:flex;align-items:center;gap:9px;background:${C.card2};
          border:1px solid ${C.border2};border-radius:${R.sm}px;padding:0 13px}
        .ch-r input{flex:1;min-width:0;background:none;border:none;outline:none;
          font-family:inherit;font-size:21px;font-weight:700;color:${C.text};
          padding:13px 0;letter-spacing:-.4px}
        .ch-r i{font-style:normal;font-size:12px;color:${C.text4};flex-shrink:0}

        .corps-liste{margin-top:14px;padding-top:11px;
          border-top:1px solid ${C.border}}
        .cl-l{display:grid;grid-template-columns:58px 1fr 1fr 14px;gap:8px;
          align-items:center;width:100%;background:none;border:none;
          padding:8px 0;cursor:pointer;font-family:inherit;text-align:left}
        .cl-d{font-size:11px;color:${C.text4}}
        .cl-v{font-size:12.5px;color:${C.text2}}

        .corps-haut{display:grid;grid-template-columns:1fr 1fr;gap:14px}
        .corps-m{display:flex;flex-direction:column;gap:5px;min-width:0}
        .cm-n{font-size:10.5px;font-weight:800;letter-spacing:.9px;
          text-transform:uppercase;color:${C.text4}}
        .cm-v{font-size:25px;font-weight:800;letter-spacing:-1px;line-height:1}
        .cm-v i{font-style:normal;font-size:13px;font-weight:600;
          color:${C.text4};margin-left:2px}
        .cm-e{font-size:11px;color:${C.text4};line-height:1.4}

        .cat-apercu{display:flex;flex-direction:column;gap:2px;margin-top:10px;
          padding-top:9px;border-top:1px solid ${C.border}}
        .ca-l{display:flex;align-items:center;gap:7px;width:100%;background:none;
          border:none;padding:5px 0;cursor:pointer;font-family:inherit;text-align:left}
        .ca-p{width:16px;height:16px;border-radius:50%;flex-shrink:0;
          border:1.5px solid ${C.border2};display:flex;align-items:center;
          justify-content:center;color:${ON_GOLD};transition:all .18s var(--spring)}
        .ca-l.ok .ca-p{background:${C.gold};border-color:${C.gold}}
        .ca-n{font-size:11.5px;color:${C.text3};line-height:1.3;
          overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
        .ca-l.ok .ca-n{color:${C.text2}}
        .ca-plus{background:none;border:none;padding:4px 0 0;cursor:pointer;
          font-family:inherit;font-size:10.5px;color:${C.text4};text-align:left}
        .cat-tete{display:flex;flex-direction:column;gap:7px;text-align:left}
        /* ATTENTION : 14 sans unité est invalide pour une marge, et le
           navigateur jette la déclaration entière — sans un mot. La barre de
           progression se retrouvait donc collée à la première habitude, et
           la règle avait l'air écrite. Toujours une unité, même ici. */
        .cat-tete.ouverte{margin-bottom:16px}
        .cat-haut{display:flex;align-items:center;justify-content:space-between}
        .cat-nom{font-size:12px;font-weight:700;letter-spacing:.7px;text-transform:uppercase;
                 overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
        .cat-compte{font-size:19px;font-weight:700;letter-spacing:-.5px;font-variant-numeric:tabular-nums;line-height:1}
        .cat-jauge{height:5px;border-radius:99px;background:${C.border};overflow:hidden;margin-top:4px}
        @media (min-width:700px){ .cat-grid{grid-template-columns:repeat(3,1fr)} }

        /* ── LE JARDIN ─────────────────────────────────────────────────────
           Le ciel occupe le haut de la page comme le héros occupe celui de
           l'accueil : même marge négative, même bord à bord. Il se fond au
           noir à sa base pour qu'aucune ligne ne sépare le ciel de la terre.
           Le dégradé de fond double le SVG : si le SVG met un temps à peindre,
           le haut de la page n'est jamais un rectangle vide. */
        .ciel{
          position:relative;overflow:hidden;
          margin:calc(-1 * var(--top)) -16px 14px;
          height:calc(var(--top) + 178px);
          background:radial-gradient(120% 90% at 76% 18%, #14121A 0%, #0B0A0E 58%, ${C.bg} 100%);
        }
        @media (min-width:520px){ .ciel{margin:calc(-1 * var(--top)) -22px 14px} }
        @media (min-width:980px){ .ciel{margin:calc(-1 * var(--top)) -32px 16px; height:calc(var(--top) + 196px)} }
        .ciel-svg{position:absolute;inset:0;width:100%;height:100%;display:block}
        /* Le fondu au noir : sans lui la colline se termine par une arête
           nette contre la page, et le ciel a l'air collé par-dessus. */
        .ciel::after{
          content:"";position:absolute;left:0;right:0;bottom:0;height:70px;
          background:linear-gradient(180deg, rgba(8,8,10,0), ${C.bg});pointer-events:none;
        }
        .ciel-texte{position:absolute;left:0;right:0;bottom:12px;z-index:2;text-align:center;padding:0 18px}
        .ciel-nom{font-size:17px;font-weight:700;letter-spacing:-.3px;color:${C.text}}
        .ciel-sous{font-size:12px;font-weight:600;color:${C.text3};margin-top:3px}
        .ciel-pluie{animation:pluie 1.1s linear infinite}
        @keyframes pluie{from{transform:translate(0,0)}to{transform:translate(-5px,15px)}}

        /* La terre. Les sillons sont un dégradé répété, pas vingt éléments :
           une texture ne doit rien coûter au défilement. */
        .sol{
          position:relative;border-radius:${R.xl}px;padding:14px 10px 10px;
          background:
            repeating-linear-gradient(180deg, rgba(255,255,255,.022) 0 1px, transparent 1px 9px),
            linear-gradient(180deg, #14110C 0%, #0E0C09 60%, #0A0908 100%);
          border:1px solid rgba(255,255,255,.055);
          box-shadow:0 26px 60px -40px #000 inset, 0 1px 0 rgba(255,255,255,.035) inset;
        }
        /* Deux rangées : trois parcelles au fond, deux devant. Une grille de
           six colonnes donne les deux rythmes sans media query et sans que
           rien ne saute quand un domaine disparaît. */
        /* align-items:end est la clé du dessin : les buttes de toutes les
           parcelles d'une rangée se posent sur la même ligne, quelle que soit
           la hauteur de la plante. Sans ça, une graine flotte au milieu de sa
           case et le sol n'existe plus. La hauteur minimale garde au jardin
           une présence même quand tout n'est que graines. */
        .sol-grille{display:grid;grid-template-columns:repeat(6,1fr);gap:2px;
                    align-items:end;grid-auto-rows:minmax(76px,auto)}
        .parcelle{
          grid-column:span 2;
          display:flex;flex-direction:column;align-items:center;justify-content:flex-end;gap:1px;
          background:none;border:none;padding:4px 2px 8px;cursor:pointer;
          font-family:${FONT};border-radius:${R.md}px;
          transition:transform .2s var(--spring), background .2s;
        }
        .parcelle:nth-child(4),.parcelle:nth-child(5){grid-column:span 3}
        /* Les trois du fond sont plus petites : c'est la seule profondeur du
           dessin, et elle suffit à ce que ce soit un lieu et pas une liste. */
        .parcelle:nth-child(-n+3) .plante{width:76%}
        .parcelle:nth-child(-n+3){padding-bottom:14px}
        .parcelle:active{transform:scale(.95)}
        .parcelle:hover{background:rgba(255,255,255,.028)}
        .plante{width:92%;max-width:104px;height:auto;display:block;
                transition:transform .5s var(--spring)}
        .parcelle:hover .plante{transform:translateY(-2px)}
        .parcelle-nom{
          display:inline-flex;align-items:center;gap:4px;
          font-size:11px;font-weight:700;color:${C.text2};letter-spacing:-.1px;
          max-width:100%;overflow:hidden;white-space:nowrap;
        }
        .parcelle-etat{font-size:11px;font-weight:600;color:${C.text4}}
        .parcelle.ok .parcelle-etat{color:${C.goldD}}
        .parcelle.brulee .parcelle-etat{color:${C.red}}

        .jardin-bilan{
          text-align:center;font-size:12px;font-weight:600;color:${C.text3};
          margin:12px 4px 0;line-height:1.5;
        }
        .jauge{height:7px;border-radius:99px;background:${C.border};overflow:hidden}
        .jauge span{display:block;height:100%;border-radius:99px;
          background:linear-gradient(90deg, ${C.goldD}, ${C.gold} 70%, ${C.goldL});
          transition:width .6s var(--spring)}
        .jardin-alerte{
          font-size:12.5px;line-height:1.5;color:${C.text2};
          padding:11px 13px;border-radius:${R.sm}px;
          background:${C.card2};border:1px solid ${C.border2};
        }
        .jardin-faits{display:grid;grid-template-columns:repeat(4,1fr);gap:8px;text-align:center}
        .jardin-faits div{display:flex;flex-direction:column;gap:2px;min-width:0}
        .jardin-faits b{font-size:17px;font-weight:800;letter-spacing:-.4px;color:${C.gold};
                        font-variant-numeric:tabular-nums}
        .jardin-faits span{font-size:11px;font-weight:600;color:${C.text3};line-height:1.2}
        .jardin-aujourdhui{
          font-size:13px;line-height:1.5;color:${C.text2};text-align:center;
          padding:11px 13px;border-radius:${R.sm}px;background:rgba(${GOLD_RGB},.06);
          border:1px solid rgba(${GOLD_RGB},.16);
        }
        .jardin-regle{display:flex;flex-direction:column;gap:9px}
        .jardin-regle div{display:flex;align-items:flex-start;gap:10px}
        .jardin-regle i{flex:0 0 auto;width:9px;height:9px;border-radius:50%;margin-top:4px}
        .jardin-regle span{font-size:12.5px;line-height:1.45;color:${C.text2}}
        .jardin-regle b{color:${C.text}}
        @media (prefers-reduced-motion:reduce){ .ciel-pluie{animation:none} }

        /* ── CE QUE JE REMARQUE ────────────────────────────────────────────
           Deux colonnes dès qu'il y a la place : les liens se lisent en
           parallèle, pas en file. Sur téléphone, une seule — une carte
           coupée en deux ne se lit pas du tout. */
        .section-titre{
          font-size:19px;font-weight:800;letter-spacing:-.45px;color:${C.text};
          margin:4px 2px 10px;
        }
        .liens-grille{display:grid;grid-template-columns:1fr;gap:12px;align-items:start}
        @media (min-width:860px){ .liens-grille{grid-template-columns:1fr 1fr} }
        .lien-tete{display:flex;align-items:flex-start;gap:10px;margin-bottom:8px}
        .lien-titre{font-size:14.5px;font-weight:700;color:${C.text};letter-spacing:-.2px;line-height:1.35;flex:1;min-width:0}
        .lien-tag{
          flex:0 0 auto;font-size:10.5px;font-weight:700;letter-spacing:.3px;
          padding:3px 8px;border-radius:${R.pill}px;color:${C.goldD};
          background:rgba(${GOLD_RGB},.10);border:1px solid rgba(${GOLD_RGB},.22);
        }
        .lien-phrase{font-size:12.5px;line-height:1.55;color:${C.text2}}
        .lien-phrase b{color:${C.text};font-weight:700}
        /* Les deux barres. Elles sont relatives l'une à l'autre et pas à un
           maximum absolu : ce qu'on compare, c'est l'écart entre les deux
           groupes, et c'est lui qui doit sauter aux yeux. */
        .lien-barres{margin:12px 0 2px;display:flex;flex-direction:column;gap:9px}
        .lien-barres > div{display:grid;grid-template-columns:1fr auto;gap:2px 10px;align-items:baseline}
        .lien-barres span{font-size:11.5px;color:${C.text3};font-weight:600;min-width:0}
        .lien-barres b{font-size:14px;font-weight:800;color:${C.text};font-variant-numeric:tabular-nums}
        .lien-barres i{
          grid-column:1 / -1;height:5px;border-radius:99px;display:block;margin-top:3px;
          background:linear-gradient(90deg, ${C.goldD}, ${C.gold});
          transition:width .5s var(--spring);
        }
        .lien-barres > div:last-child i{background:${C.border2}}
        .lien-exp{
          margin-top:12px;font-size:12px;line-height:1.5;color:${C.text2};
          padding:10px 12px;border-radius:${R.sm}px;
          background:rgba(${GOLD_RGB},.06);border:1px solid rgba(${GOLD_RGB},.16);
        }
        .lien-exp b{color:${C.gold}}
        .lien-notes{margin:10px 0 0;padding-left:16px;display:flex;flex-direction:column;gap:5px}
        .lien-notes li{font-size:11.5px;line-height:1.45;color:${C.text4}}
        .lien-plus{
          margin-top:10px;background:none;border:none;padding:4px 0;cursor:pointer;
          font-family:${FONT};font-size:12px;font-weight:600;color:${C.goldD};
          display:inline-flex;align-items:center;gap:6px;
        }
        .nuage{margin-top:8px;padding:10px 4px 2px;border-top:1px solid ${C.border}}
        .nuage-leg{display:flex;flex-wrap:wrap;gap:4px 14px;margin-top:6px;
                   font-size:11px;color:${C.text4};font-weight:600}

        /* ── Croiser deux mesures : la question qu'on pose soi-même ───────── */
        /* ── Le récap de période ──────────────────────────────── */
        .rec-nav{display:grid;grid-template-columns:34px 1fr 34px;align-items:center;gap:8px}
        .rec-nav button{
          width:34px;height:34px;border-radius:50%;display:inline-flex;
          align-items:center;justify-content:center;cursor:pointer;
          background:${C.bg2};border:1px solid ${C.border};color:${C.text2};
          transition:transform .15s var(--quick), opacity .2s;
        }
        .rec-nav button:active{transform:scale(.9)}
        .rec-nav button:disabled{opacity:.3;cursor:default}
        .rec-nav > div{text-align:center;min-width:0}
        .rec-nav b{display:block;font-size:14px;font-weight:700;color:${C.text};letter-spacing:-.2px}
        .rec-nav span{display:block;font-size:11.5px;color:${C.text4};margin-top:2px}

        /* Titres de section de la page Analyse. Ils remplacent les cartes
           empilees sans hierarchie : on doit pouvoir sauter une section d'un
           coup d'oeil au lieu de tout lire. */
        /* ── LA MOSAIQUE DE L'ACCUEIL ───────────────────────────────────
           Deux colonnes sur telephone. Une carte qui a besoin de place en
           prend deux. C'est ce qui remplit l'ecran sans l'allonger : la
           meme matiere sur deux colonnes tient sur moitie moins de hauteur,
           et on voit tout sans faire defiler. */
        .bento{display:grid;grid-template-columns:1fr 1fr;gap:10px;align-items:start}
        .bento > .l2{grid-column:span 2}
        @media (min-width:700px){
          .bento{grid-template-columns:repeat(4,1fr)}
          .bento > .l2{grid-column:span 2}
          .bento > .l4{grid-column:span 4}
        }
        .bt{padding:14px}
        .bt-serre{padding:9px 12px}
        /* Dans une ligne serrée, c'est le titre qui se faisait rogner en
           « PRIÈR… » : il ne cède plus, ce sont les pastilles qui s'ajustent. */
        .bt-serre .bt-t{flex-shrink:0;overflow:visible}
        .bt-serre .sj-j{width:23px;height:23px}
        .sj-compte{font-size:13px;font-weight:800;color:${C.text};
          flex-shrink:0;letter-spacing:-.3px;margin-left:2px}
        .sj-compte i{font-style:normal;font-size:11px;font-weight:600;
          color:${C.text4}}
        .bt-ent{display:flex;align-items:center;gap:7px;margin-bottom:10px;min-height:20px}
        .bt-t{font-size:10.5px;font-weight:800;letter-spacing:1px;color:${C.text3};
          text-transform:uppercase;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
        .bt-ent .past{margin-left:auto}
        .past{font-size:10px;font-weight:700;padding:3px 8px;border-radius:999px;
          white-space:nowrap;border:1px solid transparent;flex-shrink:0}
        .past-neutre{color:${C.text3};background:${C.card2};border-color:${C.border}}
        .past-or{color:${C.gold};background:rgba(${GOLD_RGB},.13);
          border-color:rgba(${GOLD_RGB},.3)}
        .past-rouge{color:${C.red};background:rgba(255,69,58,.1);
          border-color:rgba(255,69,58,.26)}

        /* La rangee des sept jours, sur une seule ligne. */
        .sj{display:flex;gap:5px;margin-left:auto}
        .sj-j{width:25px;height:25px;flex-shrink:0;border-radius:50%;
          display:flex;align-items:center;justify-content:center;
          background:${C.card2};border:1.5px solid ${C.border};
          color:${C.text4};font-size:10.5px;font-weight:700;
          font-family:inherit;padding:0;cursor:pointer;
          transition:background .25s var(--spring), border-color .25s,
                     color .25s, transform .25s var(--spring)}
        .sj-j.ok{background:${C.gold};border-color:${C.gold};color:${ON_GOLD}}
        .sj-j.rate{border-color:rgba(255,69,58,.38);color:rgba(255,120,110,.8)}
        .sj-j.ici{box-shadow:0 0 0 2px rgba(${GOLD_RGB},.35)}
        .sj-j:active{transform:scale(.88)}
        @media (max-width:340px){ .sj-j{width:22px;height:22px;font-size:10px} }

        /* La frise des jalons d'une serie. */
        .frise{margin-top:12px}
        .frise-rail{height:4px;border-radius:2px;background:rgba(255,255,255,.07);
          overflow:hidden}
        .frise-rail i{display:block;height:100%;border-radius:2px;
          background:linear-gradient(90deg, rgba(${GOLD_RGB},.5), ${C.gold});
          transition:width .8s cubic-bezier(.2,.8,.2,1)}
        .frise-pts{position:relative;height:16px;margin-top:5px}
        .frise-p{position:absolute;transform:translateX(-50%);font-size:9.5px;
          color:${C.text4};font-weight:700;white-space:nowrap}
        .frise-p.on{color:${C.gold}}
        .frise-dit{font-size:11px;color:${C.text3};margin-top:4px;line-height:1.45}
        .frise-dit b{color:${C.text2}}

        /* Le verre : le niveau monte en une seconde a l'ouverture, pour
           qu'on le VOIE se remplir au lieu de le trouver deja plein. */
        /* La ligne de veille : sobre, grise, sans chiffre mis en avant. */
        .veille{display:flex;align-items:center;justify-content:center;gap:14px;
          background:none;border:none;padding:2px 0 4px;cursor:pointer;
          font-family:inherit;color:${C.text4};font-size:11.5px}
        .veille span{position:relative}
        .veille span + span::before{content:"";position:absolute;left:-7px;
          top:50%;width:2px;height:2px;border-radius:50%;background:${C.text4}}

        .bt-gros{font-size:30px;font-weight:800;letter-spacing:-1.2px;line-height:1}
        .bt-sous{font-size:11px;color:${C.text4};margin-top:3px;line-height:1.45}

        .sec-ent{display:flex;align-items:flex-start;justify-content:space-between;gap:12px}
        .verdict{flex-shrink:0;margin-top:3px;font-size:11px;font-weight:700;
          padding:5px 11px;border-radius:999px;white-space:nowrap;
          border:1px solid transparent}
        .verdict.bon{color:${C.gold};background:rgba(${GOLD_RGB},.12);
          border-color:rgba(${GOLD_RGB},.28)}
        .verdict.moyen{color:${C.text2};background:${C.card2};border-color:${C.border}}
        .verdict.bas{color:${C.red};background:rgba(255,69,58,.1);
          border-color:rgba(255,69,58,.25)}
        .sec-h2{font-size:19px;font-weight:800;letter-spacing:-.3px;margin:0}
        .sec-sous{font-size:12px;color:${C.text4};margin-top:3px}

        /* LE JARDIN — rendre la pousse visible entre deux paliers. */
        .parcelle-jauge{display:block;width:62%;max-width:92px;height:3px;
          margin:6px auto 0;border-radius:2px;background:rgba(255,255,255,.07);
          overflow:hidden}
        .parcelle-jauge i{display:block;height:100%;border-radius:2px;
          background:linear-gradient(90deg, rgba(${GOLD_RGB},.55), ${C.gold});
          transition:width .6s cubic-bezier(.2,.8,.2,1)}
        .parcelle-reste{display:block;font-size:9.5px;color:${C.text4};margin-top:4px}

        .jardin-ce-soir, .jardin-courbe{margin:14px 12px 0;padding:14px;
          border-radius:${R.lg}px;border:1px solid ${C.border};background:${C.card}}
        .jcs-t{font-size:10.5px;font-weight:800;letter-spacing:1.1px;
          color:${C.text3};text-transform:uppercase;margin-bottom:10px}
        .jcs-l{display:flex;gap:8px;align-items:flex-start;font-size:12.5px;
          color:${C.text2};line-height:1.5;padding:4px 0}
        .jcs-l b{color:${C.text}}
        .jcs-ent{display:flex;align-items:center;justify-content:space-between;
          gap:10px;margin-bottom:10px}
        .jcs-ent .jcs-t{margin-bottom:0}
        .jc-var{display:inline-flex;align-items:center;gap:4px;font-size:11px;
          font-weight:700;padding:3px 9px;border-radius:999px;white-space:nowrap}
        .jc-var.haut{color:${C.gold};background:rgba(${GOLD_RGB},.12)}
        .jc-var.bas{color:${C.red};background:rgba(255,69,58,.12)}

        /* LES MEDAILLES. Gagnee : pleine, doree. A gagner : un contour, et
           on voit donc combien il en reste a aller chercher. */
        .med-rang{display:flex;flex-wrap:wrap;gap:8px}
        .med{width:38px;height:38px;border-radius:50%;display:inline-flex;
          align-items:center;justify-content:center;flex-shrink:0;
          border:1px solid ${C.border};background:${C.card2};color:${C.text4};
          transition:transform .18s var(--spring), background .18s}
        .med.on{background:linear-gradient(145deg, ${C.gold}, rgba(${GOLD_RGB},.72));
          border-color:transparent;color:${ON_GOLD};
          box-shadow:0 2px 12px rgba(${GOLD_RGB},.26)}
        .med{cursor:pointer;font-family:inherit;padding:0}
        .med.on:hover{transform:translateY(-2px) scale(1.06)}
        .med.vue{outline:2px solid rgba(${GOLD_RGB},.55);outline-offset:2px}
        .med-suiv{margin-top:14px;padding-top:12px;border-top:1px solid ${C.border};
          display:flex;flex-direction:column;gap:3px}
        .med-suiv b{font-size:12.5px;color:${C.text}}
        .med-suiv span{font-size:11.5px;color:${C.text3};line-height:1.5}
        .med-jauge{display:block;height:4px;border-radius:2px;margin-top:7px;
          background:rgba(255,255,255,.07);overflow:hidden}
        .med-jauge i{display:block;height:100%;border-radius:2px;background:${C.gold};
          transition:width .7s cubic-bezier(.2,.8,.2,1)}
        .jc-pied{font-size:10.5px;color:${C.text4};margin-top:8px}
        /* Le trait se dessine de gauche a droite : on regarde la plante
           monter au lieu de lire un graphique deja fini. */
        .jc-trait{stroke-dasharray:1000;stroke-dashoffset:1000;
          animation:jcTrace 1.1s cubic-bezier(.25,.8,.3,1) forwards}
        @keyframes jcTrace{to{stroke-dashoffset:0}}
        @media (prefers-reduced-motion:reduce){
          .jc-trait{animation:none;stroke-dashoffset:0}
        }

        .nuit-rang{display:grid;grid-template-columns:repeat(7,1fr);gap:6px}
        .nuit-b{height:46px;border-radius:12px;border:1px solid ${C.border};
          background:${C.card2};color:${C.text2};font-size:14px;font-weight:700;
          font-family:inherit;cursor:pointer;transition:all .14s}
        .nuit-b.on{background:${C.gold};border-color:${C.gold};color:${ON_GOLD}}
        .nuit-pied{display:flex;align-items:center;justify-content:space-between;
          margin-top:10px;gap:10px}
        .nuit-demi{border-radius:999px;border:1px solid ${C.border};
          background:transparent;color:${C.text3};font-size:12px;font-weight:600;
          padding:7px 13px;font-family:inherit;cursor:pointer;transition:all .14s}
        .nuit-demi.on{border-color:rgba(${GOLD_RGB},.5);color:${C.gold};
          background:rgba(${GOLD_RGB},.1)}
        .nuit-demi:disabled{opacity:.4;cursor:default}
        .nuit-pied span{font-size:12px;color:${C.text4}}

        .soir-ligne{display:grid;grid-template-columns:76px 1fr 38px 40px;
          align-items:center;gap:8px;padding:7px 0;border-bottom:1px solid ${C.border}}
        .soir-ligne:last-of-type{border-bottom:none}
        .soir-nom{font-size:12.5px;color:${C.text2}}
        .soir-trace{min-width:0;opacity:.85}
        .soir-val{font-size:14px;font-weight:700;text-align:right}
        .soir-delta{font-size:11.5px;text-align:right;font-weight:600}
        .soir-pied{font-size:11px;color:${C.text4};line-height:1.5;margin-top:10px}
        .soir-titre{font-size:11px;font-weight:700;letter-spacing:.6px;
          color:${C.text3};text-transform:uppercase;margin-bottom:8px}
        .soir-item{display:flex;align-items:center;gap:8px;width:100%;
          background:none;border:none;border-bottom:1px solid ${C.border};
          padding:9px 0;cursor:pointer;text-align:left;font-family:inherit;color:inherit}
        .soir-item:last-of-type{border-bottom:none}
        .soir-date{font-size:11px;color:${C.text4};flex:0 0 52px}
        .soir-extrait{flex:1;min-width:0;font-size:12.5px;color:${C.text2};
          white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
        .soir-pastille{font-size:11.5px;color:${C.text3};background:${C.card2};
          border:1px solid ${C.border};border-radius:999px;padding:4px 9px}
        .soir-pastille b{color:${C.text};margin-left:3px}
        .soir-ia{border-left:2px solid rgba(${GOLD_RGB},.35);padding-left:12px}
        .soir-ia-t{font-size:11px;font-weight:700;letter-spacing:.6px;
          color:${C.text3};text-transform:uppercase;margin-bottom:7px}
        .soir-ia p{font-size:13px;color:${C.text2};line-height:1.6;margin:0 0 8px}
        .soir-reponse{font-size:12.5px;color:${C.text3};margin-top:4px}
        .soir-reponse b{color:${C.text2}}

        .tache-chiffres{display:grid;grid-template-columns:repeat(3,1fr);
          gap:8px;text-align:center}
        .tache-n{font-size:26px;font-weight:800;letter-spacing:-1px;line-height:1.1}
        .tache-l{font-size:11px;color:${C.text4};margin-top:2px}
        .tache-vieille{display:flex;gap:9px;align-items:flex-start;margin-top:14px;
          padding-top:12px;border-top:1px solid ${C.border};
          font-size:12.5px;color:${C.text2};line-height:1.55}

        /* Le detail du mois, replie. Il repond a « montre-moi tout », pas a
           « comment je vais » : il n'a rien a faire en haut de page. */
        .detail-btn{display:flex;align-items:center;justify-content:space-between;
          width:100%;background:none;border:none;padding:0;cursor:pointer;
          font-family:inherit;color:${C.text2};font-size:14px;font-weight:600}
        .rec-cols{display:grid;grid-template-columns:1fr;gap:16px}
        @media (min-width:700px){ .rec-cols{grid-template-columns:1fr 1fr;gap:22px} }
        .rec-col-titre{font-size:11px;font-weight:700;letter-spacing:.6px;
                       text-transform:uppercase;margin-bottom:9px}
        .rec-mieux{color:${C.gold}}
        .rec-moins{color:${C.red}}
        .rec-rien{font-size:12px;color:${C.text4};padding:2px 0}

        /* Une ligne de mouvement : le nom, la valeur, ce qu'elle valait, et
           l'écart. Quatre colonnes et pas une de plus — un tableau qui
           explique se lit moins bien qu'un tableau qui montre. */
        .rec-mouv{display:grid;grid-template-columns:1fr auto;gap:1px 10px;
                  padding:7px 0;border-bottom:1px solid ${C.border}}
        .rec-mouv:last-child{border-bottom:none}
        .rec-mouv > span{font-size:12.5px;color:${C.text2};font-weight:600;min-width:0}
        .rec-mouv > b{font-size:13.5px;font-weight:800;color:${C.text};
                      font-variant-numeric:tabular-nums;text-align:right}
        .rec-mouv > i{font-size:11px;font-style:normal;color:${C.text4}}
        .rec-mouv > .rec-delta{text-align:right}

        .rec-pied{margin-top:12px;padding-top:10px;border-top:1px solid ${C.border};
                  font-size:11px;line-height:1.5;color:${C.text4}}

        .rec-groupe{margin-top:14px}
        .rec-groupe-titre{font-size:10.5px;font-weight:700;letter-spacing:.5px;
                          text-transform:uppercase;color:${C.text4};margin-bottom:5px}
        .rec-ligne{display:grid;grid-template-columns:1fr auto auto auto;gap:10px;
                   align-items:baseline;padding:6px 0;border-bottom:1px solid ${C.border}}
        .rec-ligne:last-child{border-bottom:none}
        .rec-nom{font-size:12.5px;color:${C.text2};font-weight:600;min-width:0}
        .rec-nom i{font-style:normal;font-size:10.5px;color:${C.text4}}
        .rec-ligne > b{font-size:13px;font-weight:800;color:${C.text};font-variant-numeric:tabular-nums}
        .rec-avant{font-size:11.5px;color:${C.text4};font-variant-numeric:tabular-nums}
        .rec-delta{font-size:11.5px;font-weight:700;white-space:nowrap;min-width:54px;text-align:right}
        .rec-delta-haut{color:${C.gold}}
        .rec-delta-bas{color:${C.red}}
        .rec-delta-nc{color:${C.text4}}

        .croix-choix{display:grid;grid-template-columns:1fr auto 1fr;gap:8px;align-items:center}
        .croix-et{font-size:12px;font-weight:700;color:${C.text4};padding:0 2px}
        .croix-quand{display:flex;gap:6px;margin-top:10px}
        .croix-quand button{
          flex:1;padding:8px 6px;border-radius:${R.sm}px;cursor:pointer;
          font-family:${FONT};font-size:11.5px;font-weight:600;
          background:${C.bg2};border:1px solid ${C.border};color:${C.text3};
          transition:color .2s, background .2s, border-color .2s;
        }
        .croix-quand button.on{
          background:rgba(${GOLD_RGB},.10);border-color:rgba(${GOLD_RGB},.3);color:${C.goldL};
        }
        .croix-verdict{
          display:flex;align-items:baseline;gap:9px;margin:14px 0 2px;
        }
        .croix-verdict b{font-size:15px;font-weight:800;letter-spacing:-.2px;color:${C.text}}
        .croix-verdict b.on{color:${C.gold}}
        .croix-verdict span{font-size:12px;color:${C.text3};line-height:1.45}
        .croix-sens{
          margin-top:11px;padding:10px 12px;border-radius:${R.sm}px;
          background:${C.card2};border:1px solid ${C.border};
          font-size:12.5px;line-height:1.55;color:${C.text2};
        }
        .croix-sens b{color:${C.text};font-weight:700}
        .croix-sens em{display:block;font-style:normal;font-size:10.5px;font-weight:700;
                       letter-spacing:.4px;text-transform:uppercase;color:${C.text4};margin-bottom:4px}

        /* ── Châssis ──────────────────────────────────────────────────────── */
        .growth-app{
          min-height:100vh;background:transparent;color:${C.text};font-family:${FONT};
          display:flex;letter-spacing:-0.1px;
          --top:calc(env(safe-area-inset-top,0px) + 14px);
        }
        @media (min-width:980px){.growth-app{--top:28px}}
        .growth-side{
          display:none;width:224px;flex-direction:column;padding:18px 12px;
          border-right:1px solid ${C.border};
          position:sticky;top:0;height:100vh;
          background:rgba(16,16,19,0.5);
          backdrop-filter:blur(20px) saturate(170%);
          -webkit-backdrop-filter:blur(20px) saturate(170%);
        }
        .growth-side-tab{
          display:flex;align-items:center;gap:12px;
          padding:11px 14px;margin-bottom:4px;
          border:none;background:none;cursor:pointer;border-radius:${R.sm+2}px;
          text-align:left;font-family:${FONT};
          transition:background .2s, color .2s, transform .15s var(--quick);
        }
        .growth-side-tab:hover{background:${C.border}!important}
        .growth-side-tab:active{transform:scale(.98)}
        .growth-column{flex:1;display:flex;flex-direction:column;min-width:0;max-width:100%}
        /* --top : la marge haute de toutes les pages, encoche comprise. Le
           héros l'annule par une marge négative pour aller toucher le bord
           de l'écran ; c'est la SEULE valeur à changer si la respiration du
           haut doit bouger. */
        .growth-main{
          flex:1;padding:var(--top) 16px 104px;overflow-y:auto;
          max-width:920px;width:100%;margin:0 auto;-webkit-overflow-scrolling:touch;
        }
        @media (min-width:520px){.growth-main{padding:var(--top) 22px 104px}}

        /* ── Barre d'onglets : des boutons ronds posés sur le noir ────────── */
        .growth-bottom{
          position:fixed;left:0;right:0;bottom:0;z-index:100;
          padding:10px 12px calc(10px + env(safe-area-inset-bottom,0px));
          pointer-events:none;
          transition:transform .34s var(--spring), opacity .2s linear;
          /* Un voile noir sous la barre : le contenu s'y éteint au lieu de
             passer derrière les boutons. */
          background:linear-gradient(180deg, transparent, rgba(8,8,10,.82) 55%, ${C.bg});
        }
        .growth-bottom-inner{
          pointer-events:auto;
          display:flex;justify-content:center;align-items:center;gap:8px;
          max-width:460px;margin:0 auto;
        }
        .growth-bottom-tab{
          flex:0 0 auto;
          display:flex;flex-direction:column;align-items:center;justify-content:center;gap:2px;
          width:58px;height:58px;border-radius:50%;
          background:rgba(24,24,28,0.74);
          border:1px solid ${C.border};
          backdrop-filter:blur(20px) saturate(170%);
          -webkit-backdrop-filter:blur(20px) saturate(170%);
          box-shadow:0 10px 26px -14px rgba(0,0,0,.95), 0 1px 0 rgba(255,255,255,.05) inset;
          cursor:pointer;color:${C.text3};font-family:${FONT};
          transition:transform .18s var(--spring), color .22s, background .25s, box-shadow .3s;
        }
        .growth-bottom-tab-icon{display:inline-flex;align-items:center;justify-content:center}

        /* L'onglet actif passe à l'or. C'était le blanc tant que l'assistant
           occupait la barre — deux pastilles dorées côte à côte étaient
           impossibles à distinguer. L'assistant parti, la raison tombe, et
           l'or redevient ce qu'il est partout ailleurs : « tu es ici ». */
        .growth-bottom-tab.on{
          color:${ON_GOLD};
          background:linear-gradient(180deg, ${C.goldL}, ${C.gold} 55%, ${C.goldD});
          border-color:rgba(${GOLD_RGB},.5);
          box-shadow:0 0 30px -6px rgba(${GOLD_RGB},.55), 0 10px 26px -14px rgba(0,0,0,.9), 0 1px 0 rgba(255,255,255,.45) inset;
        }
        .growth-bottom-tab:active{transform:scale(.9)}
        /* CINQ pastilles. Elles étaient six avec le Jardin, et « Moi » a pris
           la porte : 5×58 + 4×8 + 2×12 = 346 px, donc elles tiennent à leur
           taille pleine sur un iPhone mini (375) au lieu d'être rabotées à
           52 px. C'est la limite de la barre : une sixième destination
           quotidienne redemanderait du rognage. */
        @media (max-width:374px){
          .growth-bottom-tab{width:52px;height:52px}
          .growth-bottom-inner{gap:6px}
        }
        @media (max-width:330px){
          .growth-bottom-tab{width:46px;height:46px}
          .growth-bottom-inner{gap:5px}
        }

        /* Une feuille est ouverte : le menu descend hors de l'écran. Il
           recouvrait les boutons de validation, qui devenaient inatteignables. */
        body.feuille-ouverte .growth-bottom{
          transform:translateY(130%);opacity:0;pointer-events:none;
        }

        @media (min-width: 980px) {
          .growth-side{display:flex}
          .growth-bottom{display:none}
          .growth-main{padding:var(--top) 32px 40px}
        }
        /* ── SUR ORDINATEUR, LA COLONNE S'ELARGIT ────────────────────────
           Nour, le 17 decembre, capture a l'appui : « le jaune est que sur
           une partie, c'est pas beau, elargis tout proprement sur web pc ».
           La colonne etait bloquee a 920 px quelle que soit la largeur de
           l'ecran : sur un 2000 px avec la barre laterale, le bandeau dore
           du heros flottait au milieu d'un grand vide noir, et il avait
           l'air d'une bande posee la par erreur plutot que d'un en-tete.
           Le heros saigne jusqu'aux bords de la colonne (marges negatives
           egales au padding) : elargir la colonne elargit donc l'or avec
           elle, et les trois reglages doivent rester accordes. */
        @media (min-width:1200px){
          .growth-main{max-width:1200px;padding:var(--top) 40px 48px}
          .hero{margin:calc(-1 * var(--top)) -40px 0;
                padding:calc(var(--top) + 12px) 40px 30px}
          .ciel{margin:calc(-1 * var(--top)) -40px 18px}
        }
        @media (min-width:1560px){
          .growth-main{max-width:1440px;padding:var(--top) 56px 56px}
          .hero{margin:calc(-1 * var(--top)) -56px 0;
                padding:calc(var(--top) + 14px) 56px 34px}
          .ciel{margin:calc(-1 * var(--top)) -56px 20px}
        }
        /* Une colonne plus large veut plus de colonnes, sinon les cartes
           s'etirent jusqu'a devenir des bandeaux vides. */
        @media (min-width:1200px){
          .cat-grid{grid-template-columns:repeat(4,1fr)}
          .med-grille{grid-template-columns:repeat(5,1fr)}
        }
        @media (min-width:1560px){
          .cat-grid{grid-template-columns:repeat(5,1fr)}
          .bento{grid-template-columns:repeat(6,1fr)}
          .bento > .l2{grid-column:span 3}
          .bento > .l4{grid-column:span 6}
        }

        /* Sommeil — deux colonnes égales, jamais de débordement */
        .sleep-times{display:grid;gap:10px;grid-template-columns:1fr 1fr;min-width:0}
        .sleep-times .sleep-cell{min-width:0}
        .sleep-times input[type="time"]{max-width:100%}
        @media (max-width: 360px){
          .sleep-reset-label{display:none}
        }

        /* Carte de chaleur — la date au-dessus, le pourcentage dessous. */
        @media (max-width: 420px){
          .hm-cell .hm-day{font-size:11px}
          .hm-cell .hm-pct{font-size:11px;margin-top:0}
        }
        @media (max-width: 340px){
          .hm-cell .hm-day{font-size:11px}
          .hm-cell .hm-pct{font-size:11px}
        }

        /* ── Mouvement ────────────────────────────────────────────────────── */
        @keyframes b{0%,100%{transform:translateY(0)}50%{transform:translateY(-4px)}}
        @keyframes fadeIn{from{opacity:0;transform:translateY(6px)}to{opacity:1;transform:none}}
        @keyframes pulse{0%,100%{opacity:1}50%{opacity:.35}}
        @keyframes pulseRing{0%{box-shadow:0 0 0 0 rgba(255,69,58,.55)}70%{box-shadow:0 0 0 12px rgba(255,69,58,0)}100%{box-shadow:0 0 0 0 rgba(255,69,58,0)}}
        @keyframes agentSlideUp{from{opacity:0;transform:translateY(24px) scale(.98)}to{opacity:1;transform:translateY(0) scale(1)}}
        @keyframes popIn{from{opacity:0;transform:translateY(-4px) scale(.97)}to{opacity:1;transform:translateY(0) scale(1)}}
        @keyframes sheetUp{from{opacity:0;transform:translateY(28px)}to{opacity:1;transform:translateY(0)}}
        /* Le bandeau « Annuler » apres une tache cochee. Il s'efface tout
           seul au bout de sept secondes, par l'animation et non par une
           minuterie : onAnimationEnd range l'etat, donc aucun effet React a
           ecrire et rien a nettoyer si la page change d'onglet avant. */
        @keyframes repris{0%{opacity:0;transform:translateY(14px)}8%,86%{opacity:1;transform:none}100%{opacity:0;transform:translateY(8px)}}
        @keyframes glow{0%,100%{box-shadow:0 0 0 0 rgba(${GOLD_RGB},0)}50%{box-shadow:0 0 24px 2px rgba(${GOLD_RGB},.22)}}

        /* L'entrée d'un écran : les blocs arrivent l'un après l'autre, très
           vite. C'est ce décalage qui donne l'impression de fluidité — pas la
           durée, qui reste courte. */
        .stagger > *{animation:fadeIn .38s var(--spring) both}
        .stagger > *:nth-child(1){animation-delay:.00s}
        .stagger > *:nth-child(2){animation-delay:.04s}
        .stagger > *:nth-child(3){animation-delay:.08s}
        .stagger > *:nth-child(4){animation-delay:.12s}
        .stagger > *:nth-child(5){animation-delay:.16s}
        .stagger > *:nth-child(6){animation-delay:.20s}
        .stagger > *:nth-child(n+7){animation-delay:.24s}

        /* Assistant IA flottant */
        .growth-fab{
          position:fixed; right:24px; bottom:24px; z-index:60;
          width:56px; height:56px; border-radius:50%;
          background:linear-gradient(180deg, ${C.goldL}, ${C.gold} 50%, ${C.goldD});
          color:${"#1A1300"}; border:none; cursor:pointer;
          box-shadow:0 0 30px -4px rgba(${GOLD_RGB},.55), 0 14px 36px -12px rgba(0,0,0,.9), 0 1px 0 rgba(255,255,255,.45) inset;
          display:flex; align-items:center; justify-content:center;
          transition:transform .22s var(--spring), box-shadow .22s;
        }
        .growth-fab:hover{ transform:translateY(-2px) scale(1.05); box-shadow:0 0 38px -2px rgba(${GOLD_RGB},.65), 0 18px 44px -12px rgba(0,0,0,.9), 0 1px 0 rgba(255,255,255,.45) inset; }
        .growth-fab:active{ transform:translateY(0) scale(.94); }
        .growth-agent-panel{
          position:fixed; right:24px; bottom:24px; z-index:60;
          width:min(420px, calc(100vw - 32px));
          height:min(640px, calc(100vh - 48px));
          background:rgba(20,20,24,0.72); border:1px solid ${C.border2};
          border-radius:26px; overflow:hidden;
          box-shadow:0 32px 80px rgba(0,0,0,.8), 0 0 0 1px rgba(${GOLD_RGB},.05);
          display:flex; flex-direction:column;
          backdrop-filter:blur(28px) saturate(180%); -webkit-backdrop-filter:blur(28px) saturate(180%);
        }
        /* Sous 980 px la barre du bas porte l'assistant : le bouton flottant
           n'a plus de raison d'être, et il recouvrait des cibles de clic. */
        .growth-fab{display:flex}
        @media (max-width: 979px){ .growth-fab{ display:none } }
        @media (max-width: 900px){
          .growth-agent-panel{
            right:10px; left:10px; bottom:calc(92px + env(safe-area-inset-bottom,0px));
            width:auto; height:min(76vh, 620px);
            border-radius:24px;
          }
        }

        /* Mouvement réduit : on coupe tout, sans rien casser. */
        @media (prefers-reduced-motion: reduce){
          *,*::before,*::after{animation-duration:.001ms!important;animation-iteration-count:1!important;transition-duration:.001ms!important}
        }
      `}</style>
);

// ═══════════════════════════════════════════════════════════════════════════════
// LE VERROU — un code à quatre chiffres, et Face ID si le téléphone sait
// ═══════════════════════════════════════════════════════════════════════════════
//
// CE QUE CE VERROU PROTÈGE, ET CE QU'IL NE PROTÈGE PAS. Il protège l'écran :
// quelqu'un qui prend le téléphone en main ne lit pas le journal du soir. Il
// ne protège PAS la base : Firestore reste ouvert à qui connaît le chemin, et
// le dépôt est public. La vraie serrure, c'est une authentification Firebase
// et des règles qui l'exigent ; celle-ci est une porte, pas un coffre. Ne pas
// la présenter comme autre chose.
//
// Il échoue TOUJOURS OUVERT. Si `localStorage` est indisponible (navigation
// privée, stockage plein, réglage exotique), on n'affiche pas de verrou du
// tout. Être enfermé dehors de ses propres données serait un dégât bien pire
// que la gêne qu'on évite.
const PIN_CLE   = "growth_pin";
const BIO_CLE   = "growth_bio";
const BIO_NON   = "growth_bio_refuse";
const VU_CLE    = "growth_vu";
const PIN_DEFAUT = "0302";

// ── LE MODE DISCRET ────────────────────────────────────────────────────
// Nour montre Growth a quelqu'un, et deux cartes de l'accueil ne regardent
// que lui : la serie d'abstinence et les cinq prieres. L'une dit une lutte
// intime, l'autre une pratique religieuse — on n'a pas a choisir entre
// tendre son telephone et les exposer.
//
// Trois decisions :
//  * UN seul interrupteur pour les deux. Il l'a demande ainsi, et c'est
//    juste : au moment ou l'on tend l'ecran, on n'ouvre pas un panneau de
//    reglages pour cocher ligne par ligne.
//  * ON CACHE, ON N'EFFACE PAS. Les cases restent cochees, la serie continue
//    de courir, les scores, le jardin, les medailles et les analyses ne
//    bougent pas d'un chiffre. C'est un rideau, pas une suppression — sinon
//    une demonstration de deux minutes trouerait l'historique.
//  * EN LOCAL, par appareil (comme le code et le repit). Le rideau tire sur
//    le telephone qu'on tend ne doit pas se tirer sur les autres, et rien de
//    ce qui touche a ce sujet n'a besoin de partir dans la base.
const DISCRET_CLE = "growth_discret";
const estDiscret = () => ls.get(DISCRET_CLE) === "1";

// Un petit abonnement maison : l'interrupteur vit dans Moi > Securite et ce
// qu'il cache vit sur l'accueil. Sans ca il faudrait recharger la page pour
// voir l'effet, et on ne saurait pas si le rideau est bien tire avant de
// tendre le telephone.
const ecouteursDiscret = new Set();
const poserDiscret = (v) => {
  if (v) ls.set(DISCRET_CLE, "1"); else ls.del(DISCRET_CLE);
  for (const f of ecouteursDiscret) f(v);
};
const useDiscret = () => {
  const [v, setV] = useState(estDiscret);
  useEffect(() => { ecouteursDiscret.add(setV); return () => { ecouteursDiscret.delete(setV); }; }, []);
  return v;
};
// UNE SEMAINE, par appareil. C'était deux heures ; Nour l'a redemandé le
// 17 décembre 2026 parce que c'était encore trop souvent. Growth s'ouvre dix
// fois par jour — cocher une habitude, ajouter une tâche — et un code à
// chaque fois est exactement ce qui fait qu'on arrête d'ouvrir une
// application. Le verrou protège contre un téléphone qui change de mains,
// pas contre son propriétaire ; et le répit est stocké en local, donc il est
// bien par appareil : un autre téléphone redemande le code.
const REPIT_MS = 7 * 24 * 60 * 60 * 1000;
const dansLeRepit = () => {
  const t = Number(ls.get(VU_CLE) || 0);
  // Une date future (horloge reculée, ou valeur trafiquée) ne doit pas
  // ouvrir pour l'éternité.
  return t > 0 && t <= Date.now() && Date.now() - t < REPIT_MS;
};

const ls = {
  get(k){ try { return localStorage.getItem(k); } catch { return null; } },
  set(k,v){ try { localStorage.setItem(k,v); return true; } catch { return false; } },
  del(k){ try { localStorage.removeItem(k); } catch { /* rien */ } },
};

// Le code est posé à la première ouverture, sans rien demander. Nour l'a
// voulu ainsi — « mets 0302 directement, comme ça je me casse pas la tête » —
// et un écran « choisis un code » au tout premier lancement est précisément
// le genre d'obstacle qui fait abandonner une application le jour où on
// l'installe. Il se change depuis l'onglet Moi.
const codeActuel = () => {
  let p = ls.get(PIN_CLE);
  if (p == null) { if (!ls.set(PIN_CLE, PIN_DEFAUT)) return null; p = PIN_DEFAUT; }
  return p;
};

const b64 = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf)));
const deB64 = (t) => Uint8Array.from(atob(t), c => c.charCodeAt(0));
const alea = (n) => { const a = new Uint8Array(n); crypto.getRandomValues(a); return a; };

// Face ID passe par WebAuthn, qui est fait pour authentifier auprès d'un
// SERVEUR : il signe un défi, et c'est le serveur qui vérifie la signature.
// Ici il n'y a pas de serveur, donc on ne vérifie rien — on se contente de
// constater que le téléphone a accepté de produire une signature, ce qui
// n'arrive qu'après un visage ou un doigt reconnu. C'est suffisant pour
// déverrouiller un écran, et ça ne le serait pas pour protéger un compte.
async function bioPossible() {
  try {
    return !!(window.PublicKeyCredential
      && await window.PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable());
  } catch { return false; }
}
const bioPosee = () => !!ls.get(BIO_CLE);

async function bioInscrire() {
  const cred = await navigator.credentials.create({ publicKey: {
    challenge: alea(32),
    rp: { name: "Growth" },               // pas d'`id` : le domaine courant
    user: { id: new TextEncoder().encode("ndz_nexus"), name: "ndz_nexus", displayName: "Nour" },
    pubKeyCredParams: [{type:"public-key",alg:-7},{type:"public-key",alg:-257}],
    authenticatorSelection: { authenticatorAttachment:"platform", userVerification:"required" },
    attestation: "none", timeout: 60000,
  }});
  if (!cred) return false;
  ls.set(BIO_CLE, b64(cred.rawId));
  ls.del(BIO_NON);
  return true;
}

async function bioDemander() {
  const id = ls.get(BIO_CLE);
  if (!id) return false;
  const a = await navigator.credentials.get({ publicKey: {
    challenge: alea(32),
    allowCredentials: [{ type:"public-key", id: deB64(id) }],
    userVerification: "required", timeout: 60000,
  }});
  return !!a;
}

function Verrou({ onOuvrir }) {
  // Toute ouverture passe par ici : c'est le seul endroit qui note l'heure,
  // donc le seul à pouvoir se tromper.
  const ouvrir = () => { ls.set(VU_CLE, String(Date.now())); onOuvrir(); };
  const [saisie, setSaisie]   = useState("");
  const [faux, setFaux]       = useState(false);
  const [etape, setEtape]     = useState("code");   // "code" | "bio"
  const [bioOk, setBioOk]     = useState(false);
  const [erreur, setErreur]   = useState("");
  const posee = bioPosee();

  // On ne demande au système s'il sait faire Face ID qu'une fois, et on ne
  // touche à rien d'autre : pas de setState en cascade, pas de boucle.
  useEffect(() => { let vivant = true;
    bioPossible().then(v => { if (vivant) setBioOk(v); });
    return () => { vivant = false; };
  }, []);

  const valider = (code) => {
    if (code !== codeActuel()) {
      setFaux(true); setSaisie("");
      setTimeout(() => setFaux(false), 450);
      return;
    }
    // Première fois avec un téléphone qui sait : on propose, une seule fois.
    if (bioOk && !posee && !ls.get(BIO_NON)) { setEtape("bio"); return; }
    ouvrir();
  };

  const taper = (d) => {
    const n = (saisie + d).slice(0, 4);
    setSaisie(n);
    if (n.length === 4) setTimeout(() => valider(n), 90);
  };

  const parFace = async () => {
    setErreur("");
    try { if (await bioDemander()) ouvrir(); }
    catch { setErreur("Face ID n'a pas répondu — tape ton code."); }
  };

  const activerFace = async () => {
    setErreur("");
    try { await bioInscrire(); ouvrir(); }
    catch { setErreur("Impossible d'activer Face ID ici."); ls.set(BIO_NON,"1"); ouvrir(); }
  };

  if (etape === "bio") return (
    <div className="verrou">
      <div className="verrou-boite">
        <Logo size={46}/>
        <div className="verrou-titre">Ouvrir avec Face ID ?</div>
        <div className="verrou-sous">Plus besoin du code à chaque ouverture. Il reste là si Face ID échoue.</div>
        {erreur && <div className="verrou-err">{erreur}</div>}
        <button className="verrou-cta" onClick={activerFace}>Activer Face ID</button>
        <button className="verrou-plat" onClick={()=>{ ls.set(BIO_NON,"1"); ouvrir(); }}>Plus tard</button>
      </div>
    </div>
  );

  return (
    <div className="verrou">
      <div className="verrou-boite">
        <Logo size={46}/>
        <div className="verrou-titre">Growth</div>
        <div className="verrou-sous">Entre ton code</div>
        <div className={`verrou-points ${faux ? "faux" : ""}`}>
          {[0,1,2,3].map(i => <span key={i} className={saisie.length > i ? "plein" : ""}/>)}
        </div>
        {erreur && <div className="verrou-err">{erreur}</div>}
        <div className="verrou-pave">
          {[1,2,3,4,5,6,7,8,9].map(n => (
            <button key={n} onClick={()=>taper(String(n))}>{n}</button>
          ))}
          <button className="vide" onClick={posee ? parFace : undefined} aria-label={posee?"Face ID":undefined}>
            {posee ? <Icon name="shield" size={21}/> : ""}
          </button>
          <button onClick={()=>taper("0")}>0</button>
          <button className="vide" onClick={()=>setSaisie(s=>s.slice(0,-1))} aria-label="Effacer">⌫</button>
        </div>
      </div>
    </div>
  );
}

// ═══════════════════════════════════════════════════════════════════════════════
// ROOT
// ═══════════════════════════════════════════════════════════════════════════════
export default function App() {
  // Le verrou est posé avant tout le reste. `codeActuel()` rend `null` quand
  // le navigateur ne sait pas stocker : dans ce cas il n'y a pas de verrou.
  const [ouvert, setOuvert] = useState(() => codeActuel() == null || dansLeRepit());
  const [tab, setTab] = useState("today");
  // L'assistant s'ouvre depuis la barre du bas, donc son état vit ici.
  const [agentOpen, setAgentOpen] = useState(false);
  const [habits,      setHabits,     h_rdy, h_sync, h_source] = useFS("habits", DEFAULT_HABITS);
  const [completions, setComp,       c_rdy]  = useFS("completions", {});
  const [tasks,       setTasks,      t_rdy]  = useFS("tasks",       []);
  const [projects,    setProjects,   pr_rdy] = useFS("projects",    []);
  const [body,        setBody,       b_rdy]  = useFS("body",        {});
  const [workSess,    setWorkSess,   w_rdy]  = useFS("work",        []);
  const [journal,     setJournal,    j_rdy]  = useFS("journal",     {});
  const [profile,     setProfile,    p_rdy]  = useFS("profile",     {weight:"",age:"",goal:""});
  const [sportLog,    setSportLog,   sl_rdy] = useFS("sports",      []);
  const [goals,       setGoals,      g_rdy]  = useFS("goals",       []);
  const [activeDayKey,setActiveDayKey,adk_rdy]= useFS("activeDay",  todayStr());
  // Personal morning/evening routines — purely informational, never feeds score/analytics.
  const [persRoutines,setPersRoutines,prr_rdy]= useFS("personalRoutines", {
    morning: {active:false, content:""},
    evening: {active:false, content:""},
    done:    {morning:{}, evening:{}},
  });
  // Free-form notes / projects — a thinking space. Not tasks, not habits, never scored.
  const [notes, setNotes, nt_rdy] = useFS("notes", []);
  // Personal finance — transactions {id, type:"income"|"expense", amount, category, date, note}
  const [finance, setFinance, fin_rdy] = useFS("finance", []);
  // Les compteurs « depuis combien de jours » : on stocke la date de départ
  // et la liste des ruptures, jamais le compteur lui-même — il se recalcule.
  // Le document est une map pour pouvoir en accueillir d'autres plus tard
  // sans migration.
  const [streaks, setStreaks, str_rdy] = useFS("streaks", {abstinence:{debut:null, chutes:[]}});
  // Les mesures de la montre, déposées par /api/health. L'application ne les
  // écrit JAMAIS — elle ne fait que les lire. C'est ce qui garantit qu'une
  // écriture de l'app ne peut pas effacer une nuit enregistrée par le
  // raccourci (useFS réécrit le document entier, sans fusion).
  const [healthBrut] = useFS("health", {});
  const health = MONTRE_FIABLE ? healthBrut : AUCUNE_MESURE;
  // Les moyennes hebdomadaires, posées à la main. Clé = le lundi.
  const [semaines, setSemaines] = useFS("semaines", {});

  const ready = h_rdy && c_rdy && t_rdy && pr_rdy && b_rdy && w_rdy && j_rdy && p_rdy && sl_rdy && g_rdy && adk_rdy && prr_rdy && nt_rdy && fin_rdy && str_rdy;

  const nHabits = useMemo(()=> (habits||[]).map(h => ({...h, cat: normCat(h.cat)})), [habits]);

  // Le rappel de fin de semaine. Jugé sur la DATE RÉELLE et non sur le jour
  // actif : si le jour actif a du retard, la semaine écoulée l'est quand
  // même, et c'est bien celle-là qu'il faut noter.
  const [semOuverte, setSemOuverte] = useState(null);
  const [semEcartee, setSemEcartee] = useState(false);
  const semADemander = useMemo(
    () => MONTRE_FIABLE ? semaineADemander(semaines, todayStr()) : null, [semaines]);

  // Data cutoff — everything before this date is treated as "no data".
  // Prevents false-negative stats on days the app wasn't being used.
  const dataStartDate = profile?.dataStartDate || "";

  const score = useCallback((dk) => {
    // Before the data-cutoff → act as if the user simply wasn't tracking.
    if (dataStartDate && dk < dataStartDate) {
      return {pct:0,done:0,total:0,nnOk:true,nnDone:0,nnTotal:0};
    }
    const comp = completions[dk] || {};
    const applicable = nHabits.filter(h => countsOn(h, dk, completions));
    if (!applicable.length) return {pct:0,done:0,total:0,nnOk:true,nnDone:0,nnTotal:0};
    // ─── WEIGHTED SCORE (internal) ─────────────────────────────────────────────
    // Non-negotiables count double so that missing one drops the score harder
    // and completing one lifts it more. No cap — score is a free 0–100%.
    // UI-facing counts (done / total / nnDone / nnTotal) remain raw integers so
    // existing labels and rendering stay identical — the weighting is purely
    // internal to the percentage.
    const weightOf = h => h.nn ? 2 : 1;
    const totalWeight = applicable.reduce((s,h) => s + weightOf(h), 0);
    const doneWeight  = applicable.reduce((s,h) => s + (comp[h.id] ? weightOf(h) : 0), 0);
    const pct = totalWeight ? Math.round((doneWeight / totalWeight) * 100) : 0;
    // Raw counts kept for UI compatibility (badges, "x/y" strings, NN hero card).
    const done = applicable.filter(h=>comp[h.id]).length;
    const nn = applicable.filter(h=>h.nn);
    const nnDone = nn.filter(h=>comp[h.id]).length;
    const nnBroken = nn.length > 0 && nnDone < nn.length;
    return {pct,done,total:applicable.length,nnOk:!nnBroken,nnDone,nnTotal:nn.length};
  }, [nHabits, completions, dataStartDate]);

  const habitRate = useCallback((habit, windowDays=30, endKey=todayStr()) => {
    const id = habit.id;
    const firstDates = Object.keys(completions).filter(dk => completions[dk]?.[id]).sort();
    if (!firstDates.length) return {rate:0,done:0,total:0,firstSeen:null};
    const first = firstDates[0];
    const windowStart = addDays(endKey, -(windowDays-1));
    const start = first > windowStart ? first : windowStart;
    const totalDaysInRange = diffDays(start, endKey) + 1;
    let applicable = 0, done = 0;
    for (let i = 0; i < totalDaysInRange; i++) {
      const dk = addDays(start, i);
      if (!countsOn(habit, dk, completions)) continue;
      applicable++;
      if (completions[dk]?.[id]) done++;
    }
    const rate = applicable ? Math.round((done / applicable) * 100) : 0;
    return {rate, done, total:applicable, firstSeen:first};
  }, [completions]);

  // Rate over an explicit date-range. Denominator = every day in the range
  // where the habit was ACTIVE (createdAt + activeRanges + frequency rule),
  // NOT only days from first completion onward. A habit completed once in a
  // 7-day active window is therefore 1/7 ≈ 14 %, not 100 %.
  // Legacy habits with no createdAt are treated as having existed for the
  // whole range (isApplicable returns true since the createdAt gate is
  // skipped when the field is absent).
  const habitRateRange = useCallback((habit, dayKeys) => {
    if (!dayKeys.length) return {rate:0,done:0,total:0,firstSeen:null};
    const id = habit.id;
    // firstSeen is kept ONLY for the "depuis X" display — never used to clamp the denominator.
    const firstDates = Object.keys(completions).filter(dk => completions[dk]?.[id]).sort();
    const firstSeen = firstDates[0] || null;
    let applicable = 0, done = 0;
    for (const dk of dayKeys) {
      if (dataStartDate && dk < dataStartDate) continue; // respect analytics cutoff
      if (!countsOn(habit, dk, completions)) continue;   // respecte createdAt, pause et rythme
      applicable++;
      if (completions[dk]?.[id]) done++;
    }
    const rate = applicable ? Math.round((done / applicable) * 100) : 0;
    return {rate, done, total:applicable, firstSeen};
  }, [completions, dataStartDate]);

  // Lifetime rate — from the habit's creation (or first completion) up to a
  // given end date. Used as a fallback for deactivated habits with no active
  // days in the current period: they STILL appear in analytics with their
  // historical performance instead of vanishing into a "—".
  const habitLifetimeRate = useCallback((habit, endKey) => {
    if (!habit) return {rate:0,done:0,total:0,firstSeen:null};
    const id = habit.id;
    const firstDates = Object.keys(completions).filter(dk => completions[dk]?.[id]).sort();
    const firstSeen = firstDates[0] || null;
    const start = habit.createdAt || firstSeen;
    if (!start) return {rate:0,done:0,total:0,firstSeen:null};
    const span = Math.max(0, diffDays(start, endKey)) + 1;
    let applicable = 0, done = 0;
    for (let i = 0; i < span; i++) {
      const dk = addDays(start, i);
      if (dataStartDate && dk < dataStartDate) continue;
      if (!countsOn(habit, dk, completions)) continue;
      applicable++;
      if (completions[dk]?.[id]) done++;
    }
    const rate = applicable ? Math.round((done / applicable) * 100) : 0;
    return {rate, done, total:applicable, firstSeen};
  }, [completions, dataStartDate]);

  const toggle = useCallback((id, dk) => {
    const k = dk || activeDayKey;
    setComp(prev => ({...prev, [k]: {...(prev[k]||{}), [id]: !(prev[k]||{})[id]}}));
  }, [activeDayKey, setComp]);

  // Global focus timer — persists across tab navigation AND refresh (localStorage-backed).
  const focusTimer = useFocusTimer(setWorkSess);

  if (!ready) return (
    <div style={{minHeight:"100vh",background:C.bg,display:"flex",alignItems:"center",justifyContent:"center",flexDirection:"column",gap:14,fontFamily:FONT}}>
      <Logo size={48}/>
      <div style={{color:C.text3,fontSize:11,letterSpacing:3,fontWeight:700,marginTop:4}}>GROWTH</div>
      <div style={{width:24,height:24,border:`2px solid ${C.gold}`,borderTopColor:"transparent",borderRadius:"50%",animation:"sp 1s linear infinite"}}/>
      <style>{`@keyframes sp{to{transform:rotate(360deg)}}`}</style>
    </div>
  );

  const todayScore = score(activeDayKey);

  const shared = {
    habits:nHabits, setHabits, completions, setComp, toggle, score, habitRate, habitRateRange, habitLifetimeRate,
    tasks, setTasks, projects, setProjects, body, setBody,
    workSess, setWorkSess, journal, setJournal, profile, setProfile,
    sportLog, setSportLog, goals, setGoals,
    activeDayKey, setActiveDayKey, setTab,
    focusTimer,
    persRoutines, setPersRoutines,
    notes, setNotes,
    finance, setFinance,
    streaks, setStreaks,
    health, semaines, setSemaines, ouvrirSemaine:setSemOuverte,
  };

  // Après tous les hooks, jamais avant : React exige que leur nombre et leur
  // ordre ne changent pas d'un rendu à l'autre.
  if (!ouvert) return <><Feuille/><Verrou onOuvrir={()=>setOuvert(true)}/></>;

  return (
    <div className="growth-app">
      <aside className="growth-side">
        <div style={{display:"flex",alignItems:"center",gap:10,padding:"4px 8px 22px"}}>
          <Logo size={32}/>
          <div style={{fontWeight:800,fontSize:19,letterSpacing:-0.6,color:C.text}}>Growth</div>
        </div>
        {TABS.map(t=>{
          const on = tab===t.id;
          return (
            <button key={t.id} onClick={()=>setTab(t.id)} className="growth-side-tab" style={{
              background: on ? `linear-gradient(90deg, ${C.green}14, transparent 80%)` : "transparent",
              color: on ? C.green : C.text2,
              boxShadow: on ? `inset 2px 0 0 ${C.green}` : "inset 2px 0 0 transparent",
            }}>
              <Icon name={t.icon} size={17}/>
              <span style={{fontSize:13,fontWeight:on?600:500,letterSpacing:-0.1}}>{t.l}</span>
            </button>
          );
        })}
        <div style={{flex:1}}/>
        <div style={{padding:"14px 12px",fontSize:11,color:C.text4,borderTop:`1px solid ${C.border}`,marginTop:8}}>
          <div style={{marginBottom:6,fontWeight:600,letterSpacing:0.6,textTransform:"uppercase",fontSize:11,color:C.text3}}>Score du jour</div>
          <div style={{fontSize:28,fontWeight:800,color:todayScore.nnOk?C.green:C.red,letterSpacing:-0.6,textShadow:todayScore.nnOk?`0 0 24px ${C.green}55`:"none"}}>{todayScore.pct}%</div>
          <div style={{fontSize:11,color:C.text3,marginTop:2,fontWeight:500}}>{todayScore.done}/{todayScore.total} complétés</div>
        </div>
      </aside>

      <div className="growth-column">
        {/* Plus de barre en haut. Elle floutait le contenu qui passait
            dessous et coupait l'aurore en deux à l'endroit exact où elle
            doit être la plus vive. Le nom et le score qu'elle portait sont
            déjà dans le héros, en plus grand : la barre ne disait rien de
            neuf et coûtait une bande de vingt pixels sur chaque page. */}

        <main className="growth-main">
          {/* Connection banner — adapts to the actual error state.
              • source === "error" → Firestore REFUSED the read (rules / network).
                Tell the user EXACTLY what to do.
              • !h_sync (still loading) → spinner banner, writes blocked.
              • otherwise → app is fully connected, no banner. */}
          {h_source === "error" ? (
            <div style={{
              background:`linear-gradient(135deg, ${C.red}22, ${C.red}0a)`,
              border:`1px solid ${C.red}66`, borderRadius:12,
              padding:"12px 14px", marginBottom:14,
              fontSize:12, color:C.text, fontWeight:500,
              display:"flex", alignItems:"flex-start", gap:10,
            }}>
              <Icon name="alert" size={16} color={C.red} style={{flexShrink:0,marginTop:1}}/>
              <div style={{lineHeight:1.55,minWidth:0}}>
                <div style={{fontWeight:700,color:C.red,marginBottom:4}}>Connexion refusée</div>
                <div style={{color:C.text2}}>
                  Tes données sont intactes, mais Growth n'y a pas accès pour l'instant.
                  Rien ne sera enregistré tant que ce n'est pas rétabli — donc rien ne peut être écrasé.
                </div>
                {/* Le chemin technique, en petit : Nour est le seul à pouvoir
                    débloquer ça, et sans l'adresse exacte il est coincé. Mais
                    ce n'est pas la première chose à lire. */}
                <div style={{color:C.text4,fontSize:11,marginTop:8,lineHeight:1.5}}>
                  console.firebase.google.com → nexus-3ffb3 → Firestore → Rules →
                  autoriser <code style={{background:C.bg2,padding:"1px 5px",borderRadius:4,fontSize:11}}>users/ndz_nexus/data/{`{key}`}</code>
                </div>
              </div>
            </div>
          ) : !h_sync ? (
            <div style={{
              background:`linear-gradient(135deg, ${C.gold}18, ${C.gold}08)`,
              border:`1px solid ${C.gold}55`, borderRadius:12,
              padding:"10px 14px", marginBottom:14,
              fontSize:12, color:C.gold, fontWeight:600,
              display:"flex", alignItems:"center", gap:10,
            }}>
              <div style={{width:14,height:14,border:`2px solid ${C.gold}`,borderTopColor:"transparent",borderRadius:"50%",animation:"sp 1s linear infinite",flexShrink:0}}/>
              <div style={{lineHeight:1.45}}>
                Chargement de tes données…
              </div>
            </div>
          ) : null}
          {/* LE RAPPEL DE FIN DE SEMAINE. Tout en haut, au-dessus de
              l'onglet courant, parce que c'est une chose à faire une fois
              et qu'on ne doit pas aller la chercher. « Plus tard » ne
              l'écarte que pour cette visite : rien n'est stocké, donc rien
              à nettoyer, et il revient à la prochaine ouverture tant que la
              semaine n'est pas notée. */}
          {semADemander && !semEcartee && (
            <BandeauSemaine semaine={semADemander}
              onOuvrir={()=>setSemOuverte(semADemander)}
              onPlusTard={()=>setSemEcartee(true)}/>
          )}
          {semOuverte && (
            <FeuilleSemaine semaine={semOuverte}
              valeur={(semaines || {})[semOuverte.lundi]}
              onPoser={(lundi, v)=>setSemaines(p => ({
                ...(p || {}), [lundi]: { ...v, at: new Date().toISOString() },
              }))}
              onEffacer={(lundi)=>setSemaines(p => {
                const c = { ...(p || {}) }; delete c[lundi]; return c;
              })}
              onFermer={()=>setSemOuverte(null)}/>
          )}
          {tab==="today"   && <TodayTab {...shared}/>}
          {tab==="tasks"   && <TasksTab {...shared}/>}
          {tab==="jardin"  && <GardenTab {...shared}/>}
          {tab==="soir"    && <EveningTab key={activeDayKey} {...shared}/>}
          {tab==="analyse" && <AnalyseTab {...shared}/>}
          {tab==="me"      && <MeTab {...shared}/>}
        </main>

        <nav className="growth-bottom" aria-label="Navigation principale">
          <div className="growth-bottom-inner">
            {TABS_BAS.map(t=>(
              <Fragment key={t.id}>
                {/* Pas d'étiquette sous l'icône : à cette taille elle se
                    coupait (« Tâc… », « Ana… »), ce qui est pire que pas de
                    texte du tout. Le nom reste lu par les lecteurs d'écran et
                    s'affiche au survol. */}
                <button onClick={()=>setTab(t.id)}
                  className={`growth-bottom-tab ${tab===t.id?"on":""}`}
                  aria-label={t.l} title={t.l}
                  aria-current={tab===t.id?"page":undefined}>
                  <span className="growth-bottom-tab-icon"><Icon name={t.icon} size={22}/></span>
                </button>
              </Fragment>
            ))}
            {/* L'assistant a quitté la barre : tant qu'il ne sait que
                répondre, il n'a pas sa place à côté de cinq destinations.
                Il reste joignable depuis le bouton flottant sur grand écran,
                et l'or qu'il occupait revient à l'onglet actif. */}
          </div>
        </nav>
      </div>

      {/* Global floating AI assistant — available on every page */}
      <FloatingAgent {...shared} open={agentOpen} setOpen={setAgentOpen}/>

      <Feuille/>
    </div>
  );
}

// Le texte d'une routine personnelle, tel qu'il a été écrit. `pre-wrap`
// conserve les retours à la ligne, et `direction:rtl` n'est PAS forcé : le
// contenu mélange arabe, translittération et français, et le navigateur
// place chaque morceau correctement tout seul dès lors qu'on ne lui impose
// rien.
const BlocRoutine = ({quoi, contenu}) => {
  const matin = quoi === "morning";
  const accent = matin ? C.gold : C.green;
  return (
    <div>
      <div style={{display:"flex",alignItems:"center",gap:10,marginBottom:10}}>
        <div style={{width:32,height:32,borderRadius:10,background:accent+"14",
                     border:`1px solid ${accent}30`,display:"flex",alignItems:"center",justifyContent:"center"}}>
          <Icon name={matin?"sunrise":"moon"} size={16} color={accent}/>
        </div>
        <div style={{fontSize:11,color:C.text3,fontWeight:600,letterSpacing:0.5,textTransform:"uppercase"}}>
          {matin ? "Routine du matin" : "Routine du soir"}
        </div>
      </div>
      <div style={{
        background:C.bg2,border:`1px solid ${C.border2}`,borderRadius:12,padding:"14px 16px",
        fontSize:15,lineHeight:1.75,color:C.text,whiteSpace:"pre-wrap",
      }}>
        {contenu}
      </div>
    </div>
  );
};

// ═══════════════════════════════════════════════════════════════════════════════
// TODAY
// ═══════════════════════════════════════════════════════════════════════════════
// ═══════════════════════════════════════════════════════════════════════════
// LES BRIQUES DE L'ACCUEIL — reprises de la vidéo que Nour a envoyée
// ═══════════════════════════════════════════════════════════════════════════
// Sa remarque, le 17 décembre : « son app est bien remplie, je veux que la
// mienne soit bien remplie visuellement, satisfaisante ». L'accueil de Growth
// était une liste : un chiffre, une ligne de tâches, quatre petites cases.
// Le planner de la vidéo est une MOSAÏQUE : des cartes de tailles
// différentes, chacune un objet complet avec son icône, son titre, ses
// pastilles d'état et son visuel propre.
//
// Ce qui a été repris, et transposé au noir et or (sa charte passe avant la
// référence — DESIGN.md) :
//   — la mosaïque à deux colonnes, avec des cartes qui s'étendent ;
//   — les pastilles d'état en haut à droite de chaque carte ;
//   — la rangée de sept jours à cocher (« /7 days this week ») ;
//   — le médaillon de série et la frise des jalons (1j · 3j · 7j · 14j…).
//
// Le verre rempli par les pas a existé une journée, le 17 décembre, puis
// Nour l'a fait retirer : « c'est toujours pas fiable, rends le discret ».
// Un bel objet qui affiche un chiffre faux est pire qu'une ligne grise.

// Les buts du jour. Dix mille pas est le repère commun ; sept heures et
// demie est la nuit que Nour visait quand il la notait à la main.

// Un nombre qui monte jusqu'a sa valeur au lieu de l'afficher d'un coup.
// Six dixiemes de seconde : assez pour qu'on voie le mouvement, trop court
// pour qu'on attende. C'est le seul endroit ou Growth anime un chiffre — le
// score du jour est ce qu'on vient chercher en ouvrant l'application.
const useCompteur = (cible, duree = 600) => {
  const [v, setV] = useState(cible);
  const depart = useRef(cible);
  useEffect(() => {
    const de = depart.current, a = cible;
    if (de === a) return;
    let brut = 0;
    const t0 = performance.now();
    const pas = (t) => {
      const k = Math.min(1, (t - t0) / duree);
      // Ralenti a l'arrivee : un nombre qui s'arrete net a l'air casse.
      const e = 1 - Math.pow(1 - k, 3);
      setV(Math.round(de + (a - de) * e));
      if (k < 1) brut = requestAnimationFrame(pas);
      else depart.current = a;
    };
    brut = requestAnimationFrame(pas);
    return () => cancelAnimationFrame(brut);
  }, [cible, duree]);
  return v;
};

const Pastille = ({ children, ton = "neutre" }) => (
  <span className={`past past-${ton}`}>{children}</span>
);

// Les sept jours de la semaine en cours pour UNE habitude. Lundi en premier,
// comme partout dans l'app depuis le 7 décembre.
// La semaine tient sur UNE LIGNE depuis le 17 décembre. Nour : « les cinq
// prières sur l'accueil, je trouve que ça prend de la place pour rien
// comment c'est affiché. » La version précédente empilait la lettre du jour
// au-dessus d'une grosse pastille : deux étages et cent dix pixels pour sept
// informations binaires. La lettre vit maintenant DANS la pastille, qui se
// remplit d'or quand c'est fait — on lit la semaine d'un coup d'oeil sur
// quarante pixels.
const LETTRES_SEM = ["L", "M", "M", "J", "V", "S", "D"];
const SemaineJalons = ({ habit, completions, jour, onJour }) => {
  const jours = semaineDe(jour);
  const today = todayStr();
  return (
    <div className="sj">
      {jours.map((d, i) => {
        const du = habit ? countsOn(habit, d, completions) : false;
        const fait = habit && !!((completions?.[d] || {})[habit.id]);
        const futur = d > today;
        const etat = fait ? "ok" : futur || !du ? "vide" : "rate";
        return (
          <button key={d} className={`sj-j ${etat} ${d === jour ? "ici" : ""}`}
            onClick={() => onJour && onJour(d)}
            aria-label={`${fmtShort(d)} — ${fait ? "fait" : futur ? "à venir" : "manqué"}`}>
            {fait ? <Icon name="check" size={11} stroke={3.4}/> : LETTRES_SEM[i]}
          </button>
        );
      })}
    </div>
  );
};

// La frise des jalons d'une série. Reprise telle quelle de la vidéo
// (« 1d 3d 7d 14d 30d 90d · Next medal at 7 days ») : elle transforme un
// compteur, qui ne dit rien, en un chemin avec une prochaine étape.
const JALONS = [1, 3, 7, 14, 30, 90];
const FriseJalons = ({ jours }) => {
  const suivant = JALONS.find(j => j > jours);
  const der = JALONS[JALONS.length - 1];
  const pos = (j) => (Math.log(j + 1) / Math.log(der + 1)) * 100;
  const avance = Math.min(100, pos(Math.max(0, jours)));
  return (
    <div className="frise">
      <div className="frise-rail"><i style={{width:`${avance}%`}}/></div>
      <div className="frise-pts">
        {JALONS.map(j => (
          <span key={j} className={`frise-p ${jours >= j ? "on" : ""}`}
                style={{left:`${pos(j)}%`}}>{j}j</span>
        ))}
      </div>
      <div className="frise-dit">
        {suivant
          ? <>Prochaine médaille à <b>{suivant} jour{suivant > 1 ? "s" : ""}</b> — encore {suivant - jours}.</>
          : <>Tous les jalons franchis.</>}
      </div>
    </div>
  );
};


// ═══════════════════════════════════════════════════════════════════════════
// LA SEMAINE EN DEUX CHIFFRES — sommeil et pas, relevés à la main
// ═══════════════════════════════════════════════════════════════════════════
// Nour, le 17 décembre, après trois tentatives de synchronisation
// automatique : « enlève sommeil et pas, avec le truc qu'on avait setup qui
// calcule. Maintenant chaque fin de semaine tu me fais un rappel sur
// l'application, une bande tout en haut, pour me dire d'envoyer mon screen de
// sommeil et de pas hebdomadaire moyenne sur Google Health. »
//
// POURQUOI DEUX CHAMPS ET PAS UNE PHOTO. Il a demandé à envoyer la capture
// et que l'application la lise. Le fournisseur d'IA gratuit annonce
// explicitement `"vision": false` : il ne reçoit que du texte. Construire
// l'envoi d'image aurait donné un bouton qui échoue une fois sur une — très
// exactement ce qui l'a épuisé avec Raccourcis. Il lit les deux nombres sur
// sa capture et les pose : quinze secondes, une fois par semaine, et ça ne
// peut pas se tromper. Le jour où une IA qui voit est branchée, le lecteur
// se pose par-dessus sans rien changer au stockage.
//
// POURQUOI LA SEMAINE ET PAS LE JOUR. Google Health donne la moyenne de la
// semaine d'un coup d'oeil ; sept chiffres par semaine, personne ne les
// saisit. Et une moyenne hebdomadaire est la bonne échelle pour ce qu'il en
// fait : voir si son sommeil monte ou descend d'une semaine à l'autre.

const BUT_SOMMEIL = 7.5, BUT_PAS_SEM = 8000;

// La semaine qu'on doit encore demander : la plus récente qui soit finie ou
// qui se termine aujourd'hui, et qui n'a rien. On remonte trois semaines, pas
// plus — au-delà, personne ne se souvient de sa moyenne, et un bandeau qui
// réclame indéfiniment finit par être ignoré, y compris le jour où il a
// raison.
function semaineADemander(semaines, aujourdhui) {
  const connues = Object.keys(semaines || {}).sort();
  // La première fois, on ne demande QUE la dernière semaine finie. Réclamer
  // trois semaines d'affilée à quelqu'un qui n'en a jamais noté une seule,
  // c'est un bandeau qu'on apprend à fermer sans le lire. Une fois qu'il en
  // a noté une, on peut rattraper celles qui manquent — mais jamais
  // au-delà de la première qu'il a renseignée : tout ce qui précède est
  // d'avant l'habitude, et ne reviendra pas.
  const recul = connues.length ? 3 : 1;
  for (let k = 0; k < recul; k++) {
    const lundi = lundiDe(addDays(aujourdhui, -7 * k));
    const dimanche = addDays(lundi, 6);
    if (dimanche > aujourdhui) continue;          // semaine pas finie
    if ((semaines || {})[lundi]) continue;        // déjà renseignée
    if (connues.length && lundi < connues[0]) continue;
    return { lundi, dimanche };
  }
  return null;
}

const BandeauSemaine = ({ semaine, onOuvrir, onPlusTard }) => (
  <div className="bandeau-sem">
    <Icon name="activity" size={14} color={C.gold}/>
    <div className="bs-txt">
      <b>Ta semaine du {fmtShort(semaine.lundi)} au {fmtShort(semaine.dimanche)}</b>
      <span>Note ton sommeil et tes pas moyens, lus sur Google Health.</span>
    </div>
    <button className="bs-ok" onClick={onOuvrir}>Noter</button>
    <button className="bs-non" onClick={onPlusTard} aria-label="Plus tard">
      <Icon name="x" size={14}/>
    </button>
  </div>
);

// La fenêtre de saisie. Deux champs, rien d'autre, et le chemin exact où
// lire les nombres — sans ça on ouvre Google Health et on cherche.
const FeuilleSemaine = ({ semaine, valeur, onPoser, onEffacer, onFermer }) => {
  const [sommeil, setSommeil] = useState(valeur?.sommeil != null ? String(valeur.sommeil) : "");
  const [pas, setPas] = useState(valeur?.pas != null ? String(valeur.pas) : "");
  const nb = (v) => {
    const n = parseFloat(String(v).replace(",", ".").replace(/[^\d.]/g, ""));
    return isFinite(n) && n > 0 ? n : null;
  };
  const valider = () => {
    onPoser(semaine.lundi, { sommeil: nb(sommeil), pas: nb(pas) == null ? null : Math.round(nb(pas)) });
    onFermer();
  };
  return (
    <Modal title={`Semaine du ${fmtShort(semaine.lundi)}`} onClose={onFermer}>
      <div style={{display:"flex",flexDirection:"column",gap:16}}>
        <div style={{fontSize:12.5,color:C.text3,lineHeight:1.6}}>
          Dans Google Health, onglet du bas puis <b style={{color:C.text2}}>Semaine</b> :
          la moyenne s'affiche en haut de chaque carte. Recopie-la ici.
        </div>
        <label className="ch-l">
          <span>Sommeil moyen par nuit</span>
          <div className="ch-r">
            <input inputMode="decimal" value={sommeil} placeholder="7,2"
              onChange={e=>setSommeil(e.target.value)}/>
            <i>heures</i>
          </div>
        </label>
        <label className="ch-l">
          <span>Pas moyens par jour</span>
          <div className="ch-r">
            <input inputMode="numeric" value={pas} placeholder="8 400"
              onChange={e=>setPas(e.target.value)}/>
            <i>pas</i>
          </div>
        </label>
        <Btn onClick={valider} disabled={!nb(sommeil) && !nb(pas)}>Enregistrer</Btn>
        {valeur && (
          <button onClick={()=>{ onEffacer(semaine.lundi); onFermer(); }}
            style={{background:"none",border:"none",padding:"4px 0",cursor:"pointer",
                    fontFamily:FONT,fontSize:12,color:C.text4}}>
            Effacer cette semaine
          </button>
        )}
        <div className="soir-pied">
          Un seul des deux suffit. Ce qui est noté entre dans l'analyse ; ce
          qui ne l'est pas reste vide, sans rien inventer.
        </div>
      </div>
    </Modal>
  );
};

function TodayTab({habits,completions,toggle,activeDayKey,setActiveDayKey,score,body,tasks,setTasks,workSess,persRoutines,setPersRoutines,streaks,setStreaks,setTab,projects}) {
  const [fiche, setFiche] = useState(null);   // la tâche ouverte depuis l'accueil
  const [viewDay, setViewDay] = useState(activeDayKey);
  const today = todayStr();
  // Le rideau de Moi > Sécurité. Il ne cache que l'affichage : tout ce qui
  // est compté continue de l'être.
  const discret = useDiscret();
  // Les cinq prières : l'habitude elle-même, et la semaine en cours. On
  // nomme l'habitude, pas le bloc spirituel — « 2 sur 20 » ne désigne rien.
  const hPriere = useMemo(
    () => (habits || []).find(h => /^\s*5\s*pri[eè]res?/i.test(h.label || "")),
    [habits]);
  const priSem = useMemo(() => {
    if (!hPriere) return { faites:0, dues:0, rates:0 };
    let faites = 0, dues = 0, rates = 0;
    for (const d of semaineDe(viewDay)) {
      if (!countsOn(hPriere, d, completions)) continue;
      dues++;
      if ((completions?.[d] || {})[hPriere.id]) faites++;
      else if (d <= today) rates++;
    }
    return { faites, dues, rates };
  }, [hPriere, completions, viewDay, today]);

  useEffect(()=>{ setViewDay(activeDayKey); }, [activeDayKey]);

  const [closeModal, setCloseModal] = useState(false);
  // Replié par défaut. Déplié, l'accueil devenait un rouleau de trente lignes
  // où l'on ne voyait jamais ni le haut ni le bas : la seule question du
  // matin — où j'en suis, par domaine — demandait de faire défiler. Replié,
  // chaque domaine est une case ; on ouvre celle qu'on veut traiter.
  const [collapsed, setCollapsed] = useState({});
  const estReplie = (cat) => collapsed[cat] === undefined ? true : !!collapsed[cat];
  // La routine du matin s'ouvre d'elle-même à la première ouverture de la
  // journée. Elle ne passe PAS par un effet : un effet qui appelle setState
  // au montage est exactement ce que le lint reproche partout ailleurs dans
  // ce fichier, et il n'apporte rien ici. On dérive l'état de l'affichage —
  // « pas encore validée aujourd'hui, pas encore écartée pendant cette
  // visite » — et la fenêtre apparaît toute seule.
  const [matinEcarte, setMatinEcarte] = useState(false);
  // ─── PREVIEW MODE state — defined here, derived values built below once
  // `todayComp` and `sc` are in scope. NEVER writes to real completions.
  const [preview, setPreview] = useState(false);
  const [previewOverrides, setPreviewOverrides] = useState({}); // {habitId: bool}

  const dayBody = body[viewDay] || {};
  // Sleep on day N = bedTime stored on day N-1 (previous evening) + wakeTime on day N (this morning).
  const isActive = viewDay === activeDayKey;
  const todayComp = completions[viewDay] || {};
  const sc = score(viewDay);
  const workMin = workSess.filter(s=>s.date===viewDay).reduce((a,b)=>a+(b.duration||0),0);

  // ─── Preview mode wiring (depends on todayComp + sc) ──────────────────────
  // Preview lets the user simulate the day's end-of-day score without ever
  // writing to `completions`. Toggling exits/restores the real state instantly.
  const togglePreviewMode = () => {
    setPreview(p => !p);
    setPreviewOverrides({});
  };
  const togglePreviewHabit = (id) => {
    setPreviewOverrides(prev => {
      const realVal    = !!todayComp[id];
      const currentEff = id in prev ? prev[id] : realVal;
      const nextEff    = !currentEff;
      if (nextEff === realVal) {
        const cp = {...prev}; delete cp[id]; return cp;
      }
      return {...prev, [id]: nextEff};
    });
  };
  // In normal mode this points at `todayComp` (no copy). In preview it overlays
  // overrides on top — used by the UI for checkboxes and the simulated score.
  const effectiveComp = preview ? {...todayComp, ...previewOverrides} : todayComp;
  // Score reflecting the on-screen state — real `sc` if not in preview.
  const liveSc = (() => {
    if (!preview) return sc;
    const simComps = {...completions, [viewDay]: effectiveComp};
    const applicable = habits.filter(h => countsOn(h, viewDay, simComps));
    if (!applicable.length) return {pct:0,done:0,total:0,nnOk:true,nnDone:0,nnTotal:0};
    const weightOf = h => h.nn ? 2 : 1;
    const totalW = applicable.reduce((s,h) => s + weightOf(h), 0);
    const doneW  = applicable.reduce((s,h) => s + (effectiveComp[h.id] ? weightOf(h) : 0), 0);
    const pct = totalW ? Math.round((doneW / totalW) * 100) : 0;
    const done = applicable.filter(h => effectiveComp[h.id]).length;
    const nn = applicable.filter(h => h.nn);
    const nnDone = nn.filter(h => effectiveComp[h.id]).length;
    const nnBroken = nn.length > 0 && nnDone < nn.length;
    return {pct,done,total:applicable.length,nnOk:!nnBroken,nnDone,nnTotal:nn.length};
  })();
  // Le score monte jusqu'à sa valeur à l'ouverture, et à chaque case cochée.
  const pctAnime = useCompteur(liveSc.pct);
  // Today bucket = explicit "add to today" (todayFor) OR naturally due (scheduledFor).
  // todayFor is set by the "Add to today" action and never mutates the due date.
  // Always sorted by IMPORTANCE: high → medium → low. Done tasks pushed to bottom.
  const dayTasks = tasks
    .filter(t => t.todayFor === viewDay || t.scheduledFor === viewDay)
    .slice()
    .sort((a, b) => {
      if (!!a.done !== !!b.done) return a.done ? 1 : -1;
      const oa = PRIORITY[normPrio(a.priority||a.urgency)].order;
      const ob = PRIORITY[normPrio(b.priority||b.urgency)].order;
      return oa - ob;
    });

  const byCategory = habits.reduce((acc,h) => {
    if (!isApplicable(h, viewDay, completions)) return acc;
    (acc[h.cat] = acc[h.cat]||[]).push(h);
    return acc;
  },{});

  const relativeLabel = () => {
    if (viewDay === today) return "Aujourd'hui";
    const d = diffDays(viewDay, today);
    if (d === 1) return "Hier";
    if (d === -1) return "Demain";
    if (d > 0) return `Il y a ${d} jours`;
    return `Dans ${-d} jours`;
  };

  // La carte Sommeil a quitté l'accueil : plus rien ici ne règle le réveil
  // ni le coucher, et les fonctions qui le faisaient (updateBody,
  // handleSetWake, handleSetBed, handleResetSleep) ont été retirées avec
  // elle. Elles déclenchaient aussi les fenêtres de routine matin/soir, qui
  // sont donc inaccessibles pour l'instant. Le modèle de données est intact
  // (body[jour].sleep / bedTime / wakeTime) : tout revient avec la section
  // sommeil alimentée par la montre. Le code est dans l'historique git.

  // La clôture ne demande plus « de quoi es-tu reconnaissant » ni « ta
  // victoire du jour » : Nour ne les remplissait pas, et le vrai debrief
  // (cinq notes + texte libre + analyse) vit dans l'onglet Soir depuis le
  // 6 décembre. Deux endroits pour écrire la même chose, c'est un endroit
  // où l'on n'écrit jamais. Ce qui s'affiche à la place, c'est la routine du
  // soir — les trois sourates — parce que c'est le moment où elle sert.
  // Les anciennes valeurs restent dans `journal`, rien n'est effacé.
  const handleClose = () => {
    if (rSoirActive) marquerRoutine("evening", activeDayKey);
    const next = addDays(activeDayKey, 1);
    setActiveDayKey(next);
    setCloseModal(false);
  };

  // ── Les deux routines personnelles ───────────────────────────────────────
  // Elles existent depuis toujours (`personalRoutines`), mais plus rien ne
  // les ouvrait depuis que la carte Sommeil a quitté l'accueil : elles
  // étaient déclenchées par le réglage du réveil et du coucher. 48 matins et
  // 44 soirs validés, puis plus rien. Elles reviennent aux deux moments où
  // elles ont un sens : la première ouverture du jour, et la clôture.
  const rMatin = (persRoutines||{}).morning || {};
  const rSoir  = (persRoutines||{}).evening || {};
  const faite  = (quoi, jour) => !!((persRoutines?.done?.[quoi])||{})[jour];
  const marquerRoutine = (quoi, jour) => setPersRoutines(prev => {
    const cur = prev || {}, dn = cur.done || {}, slot = dn[quoi] || {};
    return {...cur, done: {...dn, [quoi]: {...slot, [jour]: true}}};
  });
  const rMatinActive = !!(rMatin.active && String(rMatin.content||"").trim());
  const rSoirActive  = !!(rSoir.active  && String(rSoir.content ||"").trim());
  // Le matin se juge sur la DATE RÉELLE, pas sur le jour actif : si le jour
  // actif a pris du retard, le rappel du matin doit quand même arriver ce
  // matin-ci.
  const ouvrirMatin = rMatinActive && !matinEcarte && !faite("morning", today);

  const toggleCat = c => setCollapsed(p => ({...p, [c]: !p[c]}));
  const toggleTask = (id) => setTasks(p => (p||[]).map(t => t.id===id ? cocher(t, todayStr()) : t));

  return (
    <div style={{display:"flex",flexDirection:"column",gap:14,animation:"fadeIn .3s"}}>
      {/* ══ LE HÉROS ══════════════════════════════════════════════════════
          Tout le haut de l'écran : la date, le score en très grand, la
          semaine, et deux actions. Derrière, « l'aurore » — une lueur qui
          monte depuis le haut, d'autant plus haute et plus claire que la
          journée est pleine, et qui se fond dans le noir juste avant les
          habitudes.

          C'est la météo du jour : on sait où on en est avant d'avoir lu un
          chiffre. Et ça ne coûte qu'un dégradé.

          Le score passe du blanc au noir quand le fond s'éclaircit, sinon il
          deviendrait illisible sur la partie claire. Le seuil a été réglé en
          mesurant le contraste réel à l'écran, pas à l'estime. */}
      {(() => {
        const p = Math.max(0, Math.min(1, liveSc.pct / 100));

        // DEUX ÉTATS, PAS UN DÉGRADÉ CONTINU.
        //
        // Un chiffre géant posé sur un fond dont la clarté suit ce même
        // chiffre est illisible quelque part : il existe forcément un point
        // où le fond n'est ni assez clair pour de l'encre sombre, ni assez
        // sombre pour de l'encre claire. Mesuré à 75 % : brun-olive, score
        // illisible.
        //
        // Donc le fond bascule d'un coup au seuil, au lieu de traverser
        // lentement cette zone. En dessous : nuit, texte clair. Au-dessus :
        // le jour se lève, fond jaune-blanc, encre sombre. Les deux états
        // sont lisibles ; seule la demi-seconde de transition ne l'est pas,
        // et une transition n'est pas un état où l'on s'arrête.
        //
        // Effet secondaire voulu : franchir 70 % allume l'écran. C'est une
        // récompense qu'on voit, pas un chiffre qu'on lit.
        const SEUIL = 0.70;
        const jour = p >= SEUIL;
        // L'intensité continue de varier À L'INTÉRIEUR de chaque état : 100 %
        // brille plus que 75 %, et 50 % rayonne plus que 10 %.
        const force = jour ? (p - SEUIL) / (1 - SEUIL) : p / SEUIL;
        const encre  = jour ? "#17150C" : C.text;
        const encre2 = jour ? "#574E36" : C.text3;
        // Sept jours GLISSANTS qui se terminent par aujourd'hui, et non la
        // semaine du calendrier. Une semaine calendaire est à moitié vide le
        // mardi et ne dit rien ; sept jours glissants répondent à la seule
        // question qu'on se pose en ouvrant l'app : est-ce que je fais mieux
        // que ces derniers jours ? Aujourd'hui est tout à droite, là où le
        // regard finit.
        // Si le jour consulté sort de la fenêtre — jour actif en retard, ou
        // navigation dans le passé — la fenêtre se recentre sur lui, sinon
        // il serait sélectionné sans être visible.
        const ancre = (viewDay > today || diffDays(viewDay, today) > 6) ? viewDay : today;
        const semaine = Array.from({length:7}, (_,i) => addDays(ancre, i - 6));

        return (
          <div className="hero">
            <div className={`hero-aura${jour?" jour":""}`} style={{
              // En mode jour la lueur doit couvrir TOUT le héros, sinon la
              // ligne de détail et la semaine retombent dans le fondu avec
              // une encre sombre — illisibles. Le passage au noir se fait
              // alors pile à la jonction avec les habitudes, comme sur la
              // référence. En mode nuit, tout est en encre claire : une
              // lueur plus courte suffit.
              "--aura-h": `${Math.round(jour ? 390 + force * 90 : 250 + force * 120)}px`,
              "--aura-a": (jour ? 0.62 + force * 0.30 : 0.08 + force * 0.34).toFixed(3),
              "--aura-white": (jour ? 0.74 + force * 0.22 : 0).toFixed(3),
            }}/>

            <div className="hero-inner">
              <div className="hero-top">
                <span className="hero-chip hero-chip-date">{fmtShort(viewDay)}</span>
                <div style={{display:"flex",alignItems:"center",gap:8}}>
                  {!isActive && (
                    <button onClick={()=>setViewDay(activeDayKey)} className="hero-chip hero-chip-btn"
                      title="Revenir au jour actif">
                      <Icon name="rotate" size={12}/> Jour actif
                    </button>
                  )}
                  {/* « Moi » est ici et nulle part ailleurs sur téléphone : c'est
                      le profil, on y va une fois par semaine. En haut à droite
                      de l'accueil, c'est là que tout le monde cherche son
                      avatar — et ça rend une pastille à la barre du bas. */}
                  <button onClick={()=>setTab("me")} className="hero-moi"
                    aria-label="Moi" title="Moi">
                    <Icon name="user" size={16}/>
                  </button>
                </div>
              </div>

              <div className="hero-label" style={{color:encre2}}>
                {relativeLabel()}
              </div>
              <div className="hero-score" style={{color:encre}}>
                {pctAnime}<span className="hero-pct">%</span>
              </div>
              <div className="hero-sub" style={{color:encre2}}>
                {liveSc.done}/{liveSc.total} tenues · non-négociables {liveSc.nnDone}/{liveSc.nnTotal}
              </div>

              {/* La semaine remplace les deux flèches : on voit où on en est
                  ET on navigue, au même endroit. Chaque pastille se teinte du
                  score de son jour. */}
              <div className="hero-week">
                {semaine.map((d) => {
                  const sd = score(d);
                  const futur = d > today;
                  const sel = d === viewDay;
                  const f = sd.total ? sd.pct / 100 : 0;
                  return (
                    <button key={d} onClick={()=>!futur && setViewDay(d)} disabled={futur}
                      className={`hero-day${sel?" sel":""}`}
                      aria-current={sel?"date":undefined}
                      aria-label={`${DAY_FULL[parseDate(d).getDay()]} ${d}${sd.total?` · ${sd.pct}%`:""}`}
                      style={{
                        opacity: futur ? .3 : 1,
                        background: sel ? (jour ? "#1C1910" : "#FFFFFF")
                          : sd.total ? (jour ? `rgba(90,70,14,${(0.10 + f*0.30).toFixed(2)})`
                                             : `rgba(${GOLD_RGB},${(0.10 + f*0.50).toFixed(2)})`)
                          : (jour ? "rgba(0,0,0,.08)" : "rgba(255,255,255,.05)"),
                        color: sel ? (jour ? "#FFF2C8" : ON_GOLD) : encre2,
                        borderColor: sel ? "transparent"
                          : jour ? "rgba(0,0,0,.14)" : "rgba(255,255,255,.10)",
                      }}>
                      <span className="hero-day-n">{DAY_NAMES[parseDate(d).getDay()]}</span>
                      <span className="hero-day-d">{Number(d.slice(8))}</span>
                    </button>
                  );
                })}
              </div>

              <div className="hero-actions">
                <button onClick={togglePreviewMode} className="hero-btn"
                  title={preview ? "Quitter l'aperçu" : "Simuler le score sans rien enregistrer"}
                  style={preview ? {background:C.gold, color:ON_GOLD, borderColor:"transparent"} : undefined}>
                  <Icon name={preview?"x":"sparkles"} size={15}/>
                  {preview ? "Quitter l'aperçu" : "Aperçu"}
                </button>
                {isActive ? (
                  <button onClick={()=>setCloseModal(true)} className="hero-btn">
                    <Icon name="moon" size={15}/> Clôturer
                  </button>
                ) : viewDay < activeDayKey ? (
                  /* Clôturer fait avancer le jour actif, et plus rien ne
                     ramenait en arrière : une clôture par mégarde fermait la
                     journée pour de bon, debrief du soir compris. Rouvrir
                     remet simplement le jour actif sur ce jour-là — rien
                     n'est effacé, ni les cases cochées ni les notes. */
                  <button onClick={()=>setActiveDayKey(viewDay)} className="hero-btn"
                    title="Remettre le jour actif sur cette journée">
                    <Icon name="rotate" size={15}/> Rouvrir
                  </button>
                ) : null}
              </div>

              {/* La ligne de la montre a quitte le heros le 17 decembre :
                  les cartes « Pas » et « Nuit » de la mosaique, juste en
                  dessous, disent la meme chose en mieux. Deux fois la meme
                  donnee sur un ecran, c'est une de trop. */}
            </div>
          </div>
        );
      })()}

      {preview && (
        <div style={{
          background:`rgba(${GOLD_RGB},.10)`,
          border:`1px solid rgba(${GOLD_RGB},.32)`,
          borderRadius:R.md,padding:"11px 14px",
          display:"flex",alignItems:"center",gap:10,
        }}>
          <Icon name="sparkles" size={15} color={C.gold}/>
          <div style={{...T.sub,color:C.text2,lineHeight:1.45}}>
            <b style={{color:C.gold}}>Mode aperçu.</b> Coche et décoche pour simuler — rien n'est enregistré.
          </div>
        </div>
      )}

      {/* Morning/Evening routines render ONLY as popups (handleSetWake / handleSetBed
          → routineModal). No inline section in Today, by design. */}

      {/* ── LA MOSAÏQUE ────────────────────────────────────────────────────
          Ce que Nour voulait en montrant la vidéo : un écran REMPLI, où
          chaque chose est un objet avec sa forme propre, au lieu d'une liste
          de lignes grises. Deux colonnes, et une carte prend la largeur
          quand son contenu la demande. */}
      <div className="bento stagger">

        {/* LES CINQ PRIÈRES, en haut et sur toute la largeur. C'est sa
            priorité numéro un, et elle était noyée dans « Spiritual 2/5 ».
            La rangée des sept jours est reprise de la vidéo : on voit la
            semaine d'un coup, et on touche un jour pour y aller. */}
        {hPriere && !discret && (
          <Card className="bt bt-serre l2">
            <div className="bt-ent" style={{marginBottom:0}}>
              <Icon name="moon" size={13} color={C.gold}/>
              <span className="bt-t">Prières</span>
              <SemaineJalons habit={hPriere} completions={completions}
                             jour={viewDay} onJour={setViewDay}/>
              <b className="sj-compte">{priSem.faites}<i>/{priSem.dues || 7}</i></b>
            </div>
          </Card>
        )}

        {/* LA SÉRIE, avec sa frise de jalons. Cachée en mode discret, avec
            les prières : voir DISCRET_CLE. Rien n'est effacé, le compteur
            continue de courir derrière le rideau. */}
        {!discret && (
          <div className="l2">
            <AbstinenceCard streaks={streaks} setStreaks={setStreaks} jour={viewDay}/>
          </div>
        )}

        {workMin > 0 && (
          <Card className="bt l2">
            <div className="bt-ent">
              <Icon name="briefcase" size={13} color={C.gold}/>
              <span className="bt-t">Travail profond</span>
              <Pastille ton="or">aujourd'hui</Pastille>
            </div>
            <div className="bt-gros" style={{color:C.gold}}>{fmtMin(workMin)}</div>
          </Card>
        )}
      </div>

      {/* Today's tasks */}
      {dayTasks.length > 0 && (
        <Card>
          <div style={{fontSize:11,fontWeight:700,color:C.text3,letterSpacing:0.8,marginBottom:12,display:"flex",alignItems:"center",gap:6,textTransform:"uppercase"}}>
            <Icon name="listCheck" size={12}/> Tâches du jour · {dayTasks.filter(t=>!t.done).length}/{dayTasks.length}
          </div>
          <div style={{display:"flex",flexDirection:"column",gap:8}}>
            {dayTasks.map(t => {
              const prio = normPrio(t.priority||t.urgency);
              const p = PRIORITY[prio];
              // Consistent with TasksTab: red/orange/grey left accent for all 3 levels.
              const accent = prio === "high" ? C.red : prio === "medium" ? C.orange : C.grey + "66";
              return (
                <div key={t.id} style={{
                  display:"flex",alignItems:"stretch",
                  background: t.done ? C.bg2 : C.card2,
                  border:`1px solid ${t.done ? C.border : C.border2}`,
                  borderLeft: t.done ? `1px solid ${C.border}` : `3px solid ${accent}`,
                  borderRadius:12,color:C.text,
                  transition:"border-color .2s, background .2s",
                }}>
                  {/* Deux zones : la case coche, le nom ouvre la fiche. La
                      case garde 44 px de large pour le pouce. */}
                  <button onClick={()=>toggleTask(t.id)}
                    aria-label={`${t.done?"Marquer comme à faire":"Marquer comme faite"} : ${t.title}`}
                    style={{background:"none",border:"none",padding:0,width:44,minHeight:44,flexShrink:0,
                            cursor:"pointer",display:"flex",alignItems:"center",justifyContent:"center"}}>
                  <div style={{
                    width:19,height:19,borderRadius:6,
                    border:`1.5px solid ${t.done?C.green:C.border2}`,
                    background:t.done?C.green:"transparent",
                    flexShrink:0,display:"flex",alignItems:"center",justifyContent:"center",
                    boxShadow: t.done?`0 0 0 3px ${C.green}22`:"none",transition:"all .2s"
                  }}>
                    {t.done && <Icon name="check" size={11} color={ON_GOLD} stroke={3}/>}
                  </div>
                  </button>
                  <button onClick={()=>setFiche(t)} aria-label={`Ouvrir : ${t.title}`}
                    style={{background:"none",border:"none",padding:"11px 13px 11px 0",flex:1,minWidth:0,
                            display:"flex",alignItems:"center",gap:11,cursor:"pointer",
                            color:C.text,fontFamily:FONT,textAlign:"left"}}>
                  <span style={{flex:1,fontSize:13,fontWeight:500,textDecoration:t.done?"line-through":"none",color:t.done?C.text3:C.text,minWidth:0,overflow:"hidden",textOverflow:"ellipsis"}}>{t.title}</span>
                  {/* Importance dot + tiny label — same visual language as the Tasks page */}
                  {!t.done && prio !== "low" && (
                    <span title={`Importance ${p.label.toLowerCase()}`} style={{
                      width:6,height:6,borderRadius:"50%",background:p.color,flexShrink:0,
                      boxShadow:`0 0 0 3px ${p.color}22`,
                    }}/>
                  )}
                  {t.project && <span style={{fontSize:11,color:C.text3,fontWeight:600,display:"inline-flex",alignItems:"center",gap:4,flexShrink:0}}><span style={{width:4,height:4,borderRadius:"50%",background:C.gold}}/>{t.project}</span>}
                  </button>
                </div>
              );
            })}
          </div>
        </Card>
      )}

      {fiche && (
        <FicheTache key={fiche.id} tache={fiche} notesDabord setTasks={setTasks}
          projets={[...new Set([...(projects||[]), ...tasks.map(t => t.project).filter(Boolean)])]}
          onClose={()=>setFiche(null)}/>
      )}

      {/* Habit categories — premium collapsible sections. In preview mode the
          checkboxes use effectiveComp (overlay) and clicks route to
          togglePreviewHabit so they never touch the persisted completions. */}
      {/* Les domaines en CASES, deux par ligne. Celui qu'on ouvre prend
          toute la largeur et pousse les autres en dessous : on garde la vue
          d'ensemble et on travaille dans un seul endroit à la fois. */}
      <div className="cat-grid">
      {Object.entries(byCategory).map(([cat,hs])=>{
        const c = CATS[cat]||{color:C.text3,icon:"check"};
        const doneCount = hs.filter(h=>effectiveComp[h.id]).length;
        const isCollapsed = estReplie(cat);
        const pct = hs.length ? Math.round((doneCount/hs.length)*100) : 0;
        return (
          <Card key={cat} className={isCollapsed?"cat-case":"cat-case ouverte"} style={{padding:14,overflow:"hidden"}}>
            <button onClick={()=>toggleCat(cat)} className={`cat-tete${isCollapsed?"":" ouverte"}`}
              aria-expanded={!isCollapsed}
              style={{background:"none",border:"none",padding:0,cursor:"pointer",color:C.text,fontFamily:FONT,width:"100%"}}>
              <div className="cat-haut">
                <div style={{width:30,height:30,borderRadius:9,display:"flex",alignItems:"center",justifyContent:"center",background:c.color+"14",border:`1px solid ${c.color}26`,flexShrink:0}}>
                  <Icon name={c.icon} size={15} color={c.color}/>
                </div>
                {/* Le chevron ne s'affiche qu'une fois la case ouverte : sur une
                    grille de cases, six chevrons répètent ce que la grille dit
                    déjà — qu'on peut cliquer. */}
                {!isCollapsed && <Icon name="chevD" size={14} color={C.text3}/>}
              </div>
              <div className="cat-nom" style={{color:c.color}}>{cat}</div>
              <div className="cat-compte">
                <b style={{color:doneCount===hs.length?c.color:C.text2,fontWeight:700}}>{doneCount}</b>
                <span style={{color:C.text4}}>/{hs.length}</span>
              </div>
              <div className="cat-jauge">
                <div style={{width:`${pct}%`,height:"100%",background:c.color,borderRadius:99,transition:"width .5s var(--spring)",boxShadow:`0 0 8px ${c.color}66`}}/>
              </div>
            </button>
            {isCollapsed && hs.length > 0 && (
              <div className="cat-apercu">
                {hs.slice(0, 4).map(h => {
                  const ok = !!effectiveComp[h.id];
                  return (
                    <button key={h.id} className={`ca-l ${ok ? "ok" : ""}`}
                      onClick={(e)=>{ e.stopPropagation(); toggle(h.id, viewDay); }}
                      aria-label={`${h.label} — ${ok ? "fait" : "à faire"}`}>
                      <span className="ca-p">{ok && <Icon name="check" size={10} stroke={3.6}/>}</span>
                      <span className="ca-n">{h.label}</span>
                    </button>
                  );
                })}
                {hs.length > 4 && (
                  <button className="ca-plus" onClick={()=>toggleCat(cat)}>
                    + {hs.length - 4} autre{hs.length - 4 > 1 ? "s" : ""}
                  </button>
                )}
              </div>
            )}
            {!isCollapsed && (
              <div style={{display:"flex",flexDirection:"column",gap:7,animation:"fadeIn .25s cubic-bezier(.2,.8,.2,1)"}}>
                {hs.map(h=>{
                  const checked = !!effectiveComp[h.id];
                  // Dashed border in preview = visual cue that this state is
                  // simulated and won't be persisted.
                  return (
                    <button
                      key={h.id}
                      onClick={()=> preview ? togglePreviewHabit(h.id) : toggle(h.id, viewDay)}
                      className={`pill-row${checked?" done":""}`}
                      style={{
                        width:"100%",color:C.text,fontFamily:FONT,textAlign:"left",
                        borderStyle: preview ? "dashed" : "solid",
                      }}>
                      {/* Pas de texte barré quand c'est fait : sur une liste
                          entière ça devient illisible. C'est la gélule qui
                          s'allume, et la coche qui se remplit. */}
                      <span style={{flex:1,minWidth:0,...T.body,
                        overflow:"hidden",textOverflow:"ellipsis",whiteSpace:"nowrap"}}>{h.label}</span>
                      {h.freq==="quota" && (() => {
                        // Où en est la semaine, et cette séance-ci est-elle celle
                        // qu'on ne peut plus reporter ? Le savoir d'un coup d'œil
                        // évite d'avoir à compter de tête.
                        const comps = preview ? {...completions, [viewDay]: effectiveComp} : completions;
                        const n = quotaDoneIn(h, viewDay, comps);
                        const t = quotaTarget(h);
                        const must = !checked && quotaMustDo(h, viewDay, comps);
                        return (
                          <span title={must ? "Dernier jour possible pour tenir la semaine" : `${n} sur ${t} cette semaine`}
                            style={{
                              fontSize:11,fontWeight:800,letterSpacing:0.4,flexShrink:0,
                              color: must ? C.orange : (n>=t ? c.color : C.text3),
                              background: must ? C.orange+"18" : "transparent",
                              border:`1px solid ${must ? C.orange+"50" : C.border2}`,
                              borderRadius:6,padding:"2px 6px",
                            }}>
                            {n}/{t}{must ? " · aujourd'hui" : ""}
                          </span>
                        );
                      })()}
                      {h.nn && <Badge color={C.red}>NN</Badge>}
                      <span className="pill-check"><Icon name="check" size={15} stroke={3.2}/></span>
                    </button>
                  );
                })}
              </div>
            )}
          </Card>
        );
      })}
      </div>


      {/* (Evening routine inline section removed — popup only.) */}

      {closeModal && (
        <Modal title="Clôture de journée" onClose={()=>setCloseModal(false)}>
          <div style={{display:"flex",flexDirection:"column",gap:14}}>
            <div style={{background:C.bg2,borderRadius:12,padding:14,textAlign:"center"}}>
              <div style={{fontSize:12,color:C.text3,marginBottom:4,fontWeight:500}}>Score du jour</div>
              <div style={{fontSize:40,fontWeight:800,color:sc.nnOk?C.gold:C.red,letterSpacing:-1.5}}>{sc.pct}%</div>
              {dayBody.sleep && <div style={{fontSize:12,color:C.text3,marginTop:6}}>Sommeil: <b style={{color:C.green}}>{dayBody.sleep}h</b></div>}
            </div>
            {rSoirActive && <BlocRoutine quoi="evening" contenu={rSoir.content}/>}
            <Btn onClick={handleClose} style={{width:"100%",padding:"14px",fontSize:14}}>Confirmer &amp; ouvrir demain →</Btn>
          </div>
        </Modal>
      )}

      {/* La routine du matin, à la première ouverture de la journée. Fermer
          la fenêtre ne la valide pas : elle reviendra au prochain lancement
          tant qu'elle n'a pas été validée. C'est un rappel, pas une case à
          cocher de plus — rien de tout ceci n'entre dans le score. */}
      {ouvrirMatin && (
        <Modal title="Ce matin" onClose={()=>setMatinEcarte(true)}>
          <div style={{display:"flex",flexDirection:"column",gap:16}}>
            <BlocRoutine quoi="morning" contenu={rMatin.content}/>
            <Btn onClick={()=>{ marquerRoutine("morning", today); setMatinEcarte(true); }}
                 style={{width:"100%",padding:"14px",fontSize:14}}>
              <Icon name="check" size={15}/> C'est fait
            </Btn>
          </div>
        </Modal>
      )}
    </div>
  );
}

// ═══════════════════════════════════════════════════════════════════════════════
// TASKS
// ═══════════════════════════════════════════════════════════════════════════════
// ═══════════════════════════════════════════════════════════════════════════
// LE CARNET — ce qui n'est pas encore une tâche
// ═══════════════════════════════════════════════════════════════════════════
// Nour, le 18 décembre : « il y a des choses que je mets dans Tâches mais qui
// n'en sont pas, des notes, des choses à faire mais pas encore organisées. Et
// j'aime bien comment je peux les noter dans Tâches au lieu du bloc-notes. »
// Sa capture : une tâche « Camelia » dont les notes contiennent « faire des
// vidéos sur fond Mera School » — quelque chose qu'il pourrait faire un jour,
// qui n'a ni date ni contour.
//
// Quatre décisions, et aucune n'est cosmétique :
//
// 1. **Le carnet vit dans l'onglet Tâches, pas ailleurs.** Un espace de notes
//    existait déjà — Moi → Projets, le document `notes`, créé en mai. Il
//    contient DEUX entrées en sept mois, dont une vide : enterré à trois taps
//    du bout du pouce, il n'a jamais servi. Il est remonté ici, et l'entrée
//    de Moi est retirée : deux portes pour la même pièce, c'est une porte que
//    l'on n'ouvre jamais.
// 2. **La même façon d'écrire que pour une tâche** — titre, projet, un grand
//    champ de notes. C'est exactement ce qu'il dit préférer au bloc-notes, et
//    c'est ce qui fait qu'on y range quelque chose au lieu d'y penser.
// 3. **Ce qui n'a pas de date n'a pas à en avoir une.** Une note du carnet ne
//    porte ni « à faire le » ni « échéance », ne va jamais sur l'accueil, ne
//    déclenche aucun rappel, n'entre dans aucun score et dans aucune médaille.
//    C'est ce qui la distingue d'une tâche : elle attend sans rien réclamer.
// 4. **Les deux sens du passage.** « En faire une tâche » sort une note du
//    carnet ; « Mettre dans le carnet » y range une tâche. Sans le second, les
//    fausses tâches déjà écrites resteraient des fausses tâches — et c'est
//    précisément celles-là qui ont motivé la demande. Le passage conserve le
//    titre ET les notes, et l'écran bascule sur la vue d'arrivée pour qu'on
//    voie où la chose est partie.
// « 14 déc. » pour cette année, « 17 mai 2026 » au-delà : une note peut
// dormir longtemps, et un jour-mois seul ne dit alors plus rien.
const fmtDateNote = (iso) => {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const memeAnnee = d.getFullYear() === new Date().getFullYear();
  return d.toLocaleDateString("fr-FR",
    memeAnnee ? {day:"numeric",month:"short"} : {day:"numeric",month:"short",year:"numeric"});
};

const Carnet = ({ notes, setNotes, projets, onEnTache }) => {
  const liste = Array.isArray(notes) ? notes : [];
  const [ouvert, setOuvert] = useState(null);     // id en cours d'édition
  const [d, setD] = useState({ title:"", project:"", body:"" });
  const [filtre, setFiltre] = useState("all");

  const neuve = () => {
    setD({ title:"", project:"", body:"" });
    setOuvert("neuve");
  };
  const editer = (n) => {
    setD({ title:n.title||"", project:n.project||"", body:n.body||"" });
    setOuvert(n.id);
  };
  const fermer = () => { setOuvert(null); setD({ title:"", project:"", body:"" }); };

  const enregistrer = () => {
    if (!d.title.trim() && !d.body.trim()) { fermer(); return; }
    const t = new Date().toISOString();
    if (ouvert === "neuve") {
      setNotes(p => [...(p||[]), {
        id: "n" + Date.now(), title: d.title.trim() || "Sans titre",
        project: d.project, body: d.body, createdAt: t, updatedAt: t,
      }]);
    } else {
      setNotes(p => (p||[]).map(n => n.id === ouvert
        ? { ...n, title: d.title.trim() || "Sans titre", project: d.project, body: d.body, updatedAt: t }
        : n));
    }
    fermer();
  };

  const supprimer = (id) => {
    if (!confirm("Supprimer cette note ?")) return;
    setNotes(p => (p||[]).filter(n => n.id !== id));
    fermer();
  };

  // Épinglée : remonte en tête. La seule hiérarchie du carnet, et elle suffit
  // — « des informations utiles-importantes », ce sont celles-là.
  const epingler = (id) => setNotes(p => (p||[]).map(n =>
    n.id === id ? { ...n, epingle: !n.epingle } : n));

  const enTache = (n) => {
    onEnTache({ title: n.title, notes: n.body, project: n.project || "" });
    setNotes(p => (p||[]).filter(x => x.id !== n.id));
    fermer();
  };

  const tousProjets = [...new Set(liste.map(n => n.project).filter(Boolean))];
  let vues = filtre === "all" ? liste : liste.filter(n => n.project === filtre);
  vues = [...vues].sort((a, b) => {
    if (!!a.epingle !== !!b.epingle) return a.epingle ? -1 : 1;
    return String(b.updatedAt||b.createdAt||"").localeCompare(String(a.updatedAt||a.createdAt||""));
  });

  const enEdition = ouvert !== null;
  const courante = ouvert && ouvert !== "neuve" ? liste.find(n => n.id === ouvert) : null;

  return (
    <>
      <div style={{display:"flex",gap:6,flexWrap:"wrap",alignItems:"center"}}>
        {tousProjets.length > 0 && (
          <>
            <FilterChip active={filtre==="all"} onClick={()=>setFiltre("all")}>Tout</FilterChip>
            {tousProjets.map(p =>
              <FilterChip key={p} active={filtre===p} onClick={()=>setFiltre(p)}>{p}</FilterChip>
            )}
          </>
        )}
        <div style={{flex:1}}/>
        <Btn onClick={neuve} style={{padding:"8px 14px"}}><Icon name="plus" size={14}/> Note</Btn>
      </div>

      {vues.length === 0 ? (
        <Card style={{padding:30,textAlign:"center",color:C.text3}}>
          <Icon name="book" size={30} color={C.text4} style={{marginBottom:10}}/>
          <div style={{fontSize:14,fontWeight:600,color:C.text2}}>Le carnet est vide</div>
          <div style={{fontSize:12.5,color:C.text4,marginTop:6,lineHeight:1.55,maxWidth:320,margin:"6px auto 0"}}>
            Tout ce qui n'a pas encore de date : une idée, une information à
            garder, quelque chose à faire un jour. Rien d'ici n'ira sur ton
            accueil tant que tu n'en auras pas fait une tâche.
          </div>
        </Card>
      ) : (
        <div className="carnet-liste">
          {vues.map(n => {
            const apercu = (n.body||"").trim().replace(/\s+/g, " ").slice(0, 170);
            return (
              <button key={n.id} className={`cn-l ${n.epingle ? "pin" : ""}`} onClick={()=>editer(n)}>
                <div className="cn-ent">
                  <span className="cn-t">{n.title || "Sans titre"}</span>
                  <span className="cn-pin" role="presentation"
                    onClick={(e)=>{ e.stopPropagation(); epingler(n.id); }}
                    title={n.epingle ? "Ne plus épingler" : "Épingler"}>
                    <Icon name="sparkles" size={13} color={n.epingle ? C.gold : C.text4}/>
                  </span>
                </div>
                {n.description && <div className="cn-d">{n.description}</div>}
                {apercu && <div className="cn-b">{apercu}</div>}
                <div className="cn-pied">
                  {n.project && <span className="cn-proj">{n.project}</span>}
                  <span>{fmtDateNote(n.updatedAt || n.createdAt)}</span>
                </div>
              </button>
            );
          })}
        </div>
      )}

      {enEdition && (
        <Modal wide title={courante ? "La note" : "Nouvelle note"} onClose={fermer}>
          <div style={{display:"flex",flexDirection:"column",gap:12}}>
            <FInput label="TITRE" value={d.title}
              onChange={e=>setD(p=>({...p,title:e.target.value}))}
              placeholder="De quoi s'agit-il ?"/>
            <FSelect label="PROJET" value={d.project}
              onChange={e=>setD(p=>({...p,project:e.target.value}))}
              options={[{value:"",label:"— Aucun —"}, ...(projets||[]).map(p=>({value:p,label:p}))]}/>
            <div>
              <div style={{fontSize:11,color:C.text3,fontWeight:600,letterSpacing:0.4,marginBottom:7}}>NOTES</div>
              <textarea
                value={d.body}
                onChange={e=>setD(p=>({...p,body:e.target.value}))}
                rows={14}
                placeholder="Une idée, une information à garder, quelque chose à faire un jour…"
                style={{
                  background:C.bg2,border:`1px solid ${C.border2}`,borderRadius:R.sm,color:C.text,
                  padding:"13px 14px",fontSize:16,outline:"none",fontFamily:FONT,width:"100%",
                  lineHeight:1.65,resize:"vertical",minHeight:220,boxSizing:"border-box",
                }}/>
            </div>
            <div style={{display:"flex",gap:10}}>
              <Btn onClick={fermer} variant="ghost" style={{flex:1}}>Annuler</Btn>
              <Btn onClick={enregistrer} style={{flex:2}}>Enregistrer</Btn>
            </div>
            {courante && (
              <>
                <Btn variant="ghost" style={{width:"100%"}}
                  onClick={()=>enTache({ ...courante, title:d.title, body:d.body, project:d.project })}>
                  <Icon name="checkSquare" size={14}/> En faire une tâche
                </Btn>
                <div style={{fontSize:11.5,color:C.text4,lineHeight:1.5,marginTop:-4}}>
                  Elle quitte le carnet et part dans tes tâches, avec ses notes.
                  C'est là que tu lui donneras une date.
                </div>
                <Btn variant="danger" style={{width:"100%"}} onClick={()=>supprimer(courante.id)}>
                  <Icon name="trash" size={14}/> Supprimer la note
                </Btn>
              </>
            )}
          </div>
        </Modal>
      )}
    </>
  );
};

// ─── LA FICHE D'UNE TÂCHE ─────────────────────────────────────────────────────
// La même feuille depuis l'onglet Tâches et depuis l'accueil : deux fiches
// finiraient par ne plus proposer les mêmes champs.
//   notesDabord — l'accueil l'ouvre pour LIRE la description, donc elle passe
//     juste sous le titre au lieu d'attendre en bas de la feuille.
//   onCarnet    — absent sur l'accueil : le carnet n'y est pas, la tâche
//     disparaîtrait sans qu'on voie où elle va.
const TACHE_VIDE = {title:"",priority:"medium",project:"",scheduledFor:"",due:"",notes:"",repete:null,rappel:null};

function FicheTache({tache, projets, setTasks, onClose, onCarnet, notesDabord=false}) {
  const [d, setD] = useState(() => !tache ? TACHE_VIDE : {
    title:tache.title||"", priority:normPrio(tache.priority||tache.urgency), project:tache.project||"",
    scheduledFor:tache.scheduledFor||"", due:tache.due||"", notes:tache.notes||"",
    repete:tache.repete||null, rappel:tache.rappel||null,
  });

  const save = () => {
    if (!d.title.trim()) return;
    if (tache) {
      setTasks(p => p.map(t => t.id === tache.id ? {...t, ...d, priority:normPrio(d.priority), draft:false} : t));
    } else {
      setTasks(p => [...(p||[]), {...d, id:Date.now().toString(), done:false, createdAt:todayStr(), priority:normPrio(d.priority)}]);
    }
    onClose();
  };

  const champNotes = (
    <div>
              <div style={{fontSize:11,color:C.text3,fontWeight:600,letterSpacing:0.4,marginBottom:7}}>NOTES</div>
              <textarea
                value={d.notes}
                onChange={e=>setD(p=>({...p,notes:e.target.value}))}
                rows={notesDabord ? 6 : 12}
                placeholder="Tout ce qu'il faut savoir pour la faire : liens, numéros, étapes, ce que tu as déjà tenté…"
                style={{
                  background:C.bg2,border:`1px solid ${C.border2}`,borderRadius:R.sm,color:C.text,
                  padding:"13px 14px",fontSize:16,outline:"none",fontFamily:FONT,width:"100%",
                  lineHeight:1.65,resize:"vertical",minHeight: notesDabord ? 130 : 200,boxSizing:"border-box",
                }}/>
            </div>
  );

  return (
    <Modal wide title={tache?"La tâche":"Nouvelle tâche"} onClose={onClose}>
      <div style={{display:"flex",flexDirection:"column",gap:12}}>
        <FInput label="TITRE *" value={d.title} onChange={e=>setD(p=>({...p,title:e.target.value}))} placeholder="Que faut-il faire ?"/>
        {notesDabord && champNotes}
        <div style={{display:"grid",gridTemplateColumns:"1fr 1fr",gap:10}}>
          <FSelect label="IMPORTANCE" value={d.priority} onChange={e=>setD(p=>({...p,priority:e.target.value}))} options={Object.entries(PRIORITY).map(([k,v])=>({value:k,label:v.label}))}/>
          <FSelect label="PROJET" value={d.project} onChange={e=>setD(p=>({...p,project:e.target.value}))} options={[{value:"",label:"— Aucun —"},...projets.map(p=>({value:p,label:p}))]}/>
        </div>

        {/* Les deux dates côte à côte, avec ce qu'elles veulent dire écrit
            dessous. Séparées, elles n'ont plus besoin d'être expliquées à
            chaque fois — mais la première fois, si. */}
        <div style={{display:"grid",gridTemplateColumns:"1fr 1fr",gap:10}}>
          <ChampDate
            label="À FAIRE LE" aide="Le jour où tu t'y mets. C'est lui qui met la tâche sur ton accueil et déclenche le rappel."
            value={d.scheduledFor} onChange={v=>setD(p=>({...p,scheduledFor:v}))}/>
          <ChampDate
            label="ÉCHÉANCE" aide="La limite. Après, c'est trop tard."
            value={d.due} onChange={v=>setD(p=>({...p,due:v}))}/>
        </div>
        {d.scheduledFor && d.due && d.due < d.scheduledFor && (
          <div style={{fontSize:12,color:C.orange,lineHeight:1.5}}>
            La limite tombe avant le jour prévu — tu t'y mettrais après qu'il soit trop tard.
          </div>
        )}

        {/* ÇA REVIENT. Une tâche qui dure un mois et revient certains
            jours : réviser un examen, une rééducation, un traitement.
            C'est une routine à durée déterminée, et c'est justement
            pourquoi ce n'est pas une habitude — voir « UNE TÂCHE QUI
            REVIENT » en haut du fichier. */}
        <Bascule titre="Ça revient" actif={!!d.repete}
          onChange={v=>setD(p=>({...p, repete: v
            ? {jours:[0,1,2,3,4,5,6], fin: p.due || addDays(todayStr(), 30)}
            : null}))}>
          <div style={{display:"flex",gap:6,marginBottom:12}}>
            {JOURS_L.map((lettre, i) => {
              const choisi = (d.repete?.jours || []).includes(i);
              return (
                <button key={i} onClick={()=>setD(p=>{
                    const j = p.repete?.jours || [];
                    const suite = choisi ? j.filter(x=>x!==i) : [...j, i].sort((a,b)=>a-b);
                    return {...p, repete:{...p.repete, jours: suite}};
                  })}
                  aria-label={["lundi","mardi","mercredi","jeudi","vendredi","samedi","dimanche"][i]}
                  style={{
                    flex:1,height:40,borderRadius:R.sm,cursor:"pointer",fontFamily:FONT,
                    fontSize:13,fontWeight:700,
                    background: choisi ? C.gold : C.bg2,
                    color: choisi ? ON_GOLD : C.text3,
                    border:`1px solid ${choisi ? C.gold : C.border2}`,
                    transition:"background .15s, color .15s, border-color .15s",
                  }}>{lettre}</button>
              );
            })}
          </div>
          <ChampDate label="JUSQU'AU" value={d.repete?.fin || ""}
            onChange={v=>setD(p=>({...p, repete:{...p.repete, fin: v}}))}/>
          {(() => {
            const r = d.repete;
            if (!r?.jours?.length) return (
              <div style={{fontSize:12,color:C.orange,marginTop:10,lineHeight:1.5}}>
                Choisis au moins un jour, sinon elle ne reviendra jamais.
              </div>
            );
            if (!r.fin) return (
              <div style={{fontSize:12,color:C.orange,marginTop:10,lineHeight:1.5}}>
                Mets une date de fin : une tâche qui revient pour toujours,
                c'est une habitude, et sa place est dans tes routines.
              </div>
            );
            const n = foisRestantes(r, d.scheduledFor || todayStr());
            return (
              <div style={{fontSize:12,color:C.text3,marginTop:10,lineHeight:1.55}}>
                Elle revient <strong style={{color:C.text2}}>{resumeRepete(r)}</strong> jusqu'au{" "}
                {fmtShort(r.fin)} — <strong style={{color:C.gold}}>{n} fois</strong>.
                Quand tu la coches, elle ne part pas dans « Terminées » : elle
                se replace au prochain jour prévu.
              </div>
            );
          })()}
        </Bascule>

        {/* ME PRÉVENIR. Le rappel part de l'application, pas de Raccourcis. */}
        <Bascule titre="Me prévenir" actif={!!d.rappel}
          onChange={v=>setD(p=>({...p, rappel: v ? {heure:"09:00", date: p.scheduledFor || ""} : null}))}>
          <div style={{display:"grid",gridTemplateColumns: d.repete ? "1fr" : "1fr 1fr",gap:10}}>
            <ChampHeure label="À" value={d.rappel?.heure || ""}
              onChange={v=>setD(p=>({...p, rappel:{...p.rappel, heure: v}}))}/>
            {!d.repete && (
              <ChampDate label="LE" value={d.rappel?.date || ""}
                onChange={v=>setD(p=>({...p, rappel:{...p.rappel, date: v}}))}/>
            )}
          </div>
          <div style={{fontSize:12,color:C.text3,marginTop:10,lineHeight:1.55}}>
            {d.repete
              ? "Chaque jour où elle revient, à cette heure-là."
              : (d.rappel?.date
                  ? "Une notification ce jour-là, à cette heure-là."
                  : "Choisis le jour, sinon aucune notification ne partira.")}
            {" "}Elle arrive dans le quart d'heure qui suit.
          </div>
        </Bascule>

        {!notesDabord && champNotes}

        <div style={{display:"flex",gap:10}}>
          <Btn onClick={onClose} variant="ghost" style={{flex:1}}>Annuler</Btn>
          <Btn onClick={save} style={{flex:2}}>Enregistrer</Btn>
        </div>
        {tache && (
          <>
            {onCarnet && <>
            {/* La sortie de secours pour une fausse tâche : elle repart
                dans le carnet avec son titre et ses notes, et cesse de
                réclamer une date qu'elle n'a pas. */}
            <Btn variant="ghost" style={{width:"100%"}}
              onClick={()=>onCarnet({...tache, title:d.title, notes:d.notes, project:d.project})}>
              <Icon name="book" size={14}/> Mettre dans le carnet
            </Btn>
            <div style={{fontSize:11.5,color:C.text4,lineHeight:1.5,marginTop:-4}}>
              Pour ce qui n'est pas vraiment une tâche. Elle quitte la
              liste, garde ses notes, et n'ira plus sur ton accueil.
            </div>
            </>}
            <Btn onClick={()=>{setTasks(p=>p.filter(x=>x.id!==tache.id));onClose();}} variant="danger" style={{width:"100%"}}><Icon name="trash" size={14}/> Supprimer la tâche</Btn>
          </>
        )}
      </div>
    </Modal>
  );
}

function TasksTab({tasks,setTasks,projects,setProjects,notes,setNotes}) {
  const [form, setForm] = useState(null);
  const [editTask, setEditTask] = useState(null);
  const [projectForm, setProjectForm] = useState(false);
  const [gestionProjets, setGestionProjets] = useState(false);
  const [renomme, setRenomme] = useState(null);   // {ancien, valeur}
  const [newProject, setNewProject] = useState("");
  const [filter, setFilter] = useState("all");
  const [showDone, setShowDone] = useState(false);
  // Default sort: IMPORTANCE (high → medium → low) per product spec.
  // « Mon ordre » par défaut : c'est la question que Nour se pose en ouvrant
  // la page — dans quel ordre je fais ça — et aucun tri automatique n'y
  // répond à sa place.
  const [sortBy, setSortBy] = useState("manuel"); // manuel | priority | project | date_asc | date_desc | due
  const [sortOpen, setSortOpen] = useState(false);

  // DEUX DATES, et elles ne disent pas la même chose.
  //   scheduledFor — le jour où Nour a décidé de s'y mettre. C'est elle qui
  //     fait apparaître la tâche sur l'accueil et qui déclenche le rappel.
  //   due          — la limite, après quoi il est trop tard.
  // Son exemple : rentré à Nice le 8, avion le 10. Des tâches à faire le 8 ou
  // le 9, échéance le 10. Une seule date ne pouvait pas dire ça — et comme
  // c'est `scheduledFor` qui portait l'étiquette « Échéance », une tâche
  // planifiée tôt avait l'air en retard dès le lendemain.

  // Deux vues pour un même endroit : ce qui a une date, et ce qui n'en a pas
  // encore. Voir « LE CARNET » juste au-dessus pour le pourquoi.
  const [vue, setVue] = useState("taches");
  const carnet = Array.isArray(notes) ? notes : [];

  // Une note du carnet devient une tâche : elle garde son titre, ses notes et
  // son projet, et c'est seulement ici qu'on lui donnera une date.
  const depuisCarnet = (n) => {
    setTasks(p => [...(p||[]), {
      ...TACHE_VIDE, title: n.title || "Sans titre", notes: n.notes || "",
      project: n.project || "", id: Date.now().toString(), done: false,
      createdAt: todayStr(), priority: "medium",
    }]);
    setVue("taches");
  };

  // Et le passage inverse, celui qui a motivé la demande : une tâche qui n'en
  // était pas une repart dans le carnet, avec tout ce qui était écrit dedans.
  const versCarnet = (t) => {
    const stamp = new Date().toISOString();
    setNotes(p => [...(p||[]), {
      id: "n" + Date.now(), title: t.title || "Sans titre",
      project: t.project || "", body: t.notes || "",
      createdAt: stamp, updatedAt: stamp,
    }]);
    setTasks(p => (p||[]).filter(x => x.id !== t.id));
    setForm(null); setEditTask(null);
    setVue("carnet");
  };


  // ── Capture vocale d'une tâche ────────────────────────────────────────────
  // Une dictée = une tâche. On range d'abord, on trie ensuite : la tâche est
  // créée telle quelle, marquée brouillon, et le dit exact est conservé dans
  // les notes au cas où le décodage ait raté quelque chose.
  const taskDict = useDictation();
  const [heard, setHeard] = useState("");
  const heardRef = useRef("");

  const startDictation = () => {
    heardRef.current = ""; setHeard("");
    taskDict.start(chunk => {
      heardRef.current = (heardRef.current ? heardRef.current + " " : "") + chunk;
      setHeard(heardRef.current);
    });
  };

  const stopDictation = () => {
    // La phrase en cours n'est pas toujours finalisée au moment du stop :
    // on la récupère avant que le hook ne la jette.
    const tail = taskDict.partial;
    taskDict.stop();
    const raw = `${heardRef.current} ${tail || ""}`.trim();
    heardRef.current = ""; setHeard("");
    const parsed = parseSpokenTask(raw);
    if (!parsed) return;
    setTasks(prev => [...(prev || []), {
      ...parsed,
      id: Date.now().toString(),
      project: "",
      notes: raw,
      done: false,
      draft: true,
      createdAt: todayStr(),
    }]);
  };

  // TOGGLE: clicking always flips whether this task is pinned to today.
  // Never touches `scheduledFor` (due date) or any other field — only `todayFor`.
  // When already in today for today's date → clear it. Otherwise → pin to today.
  const toggleTaskToday = (id) => {
    const t0 = todayStr();
    setTasks(p => (p||[]).map(t => {
      if (t.id !== id) return t;
      const pinned = t.todayFor === t0;
      return {...t, todayFor: pinned ? "" : t0};
    }));
  };
  // Backwards-compat alias for older call-sites.
  const assignToToday = toggleTaskToday;

  // ── Ranger à la main ─────────────────────────────────────────────────────
  // Une poignée, et pas un appui long sur la carte entière : sur un téléphone,
  // un appui long qui se transforme en glissement se bat avec le défilement de
  // la page, et on finit par déplacer une tâche en voulant simplement faire
  // défiler. La poignée porte `touch-action:none`, donc le doigt qui s'y pose
  // ne fait jamais défiler — et partout ailleurs la page défile normalement.
  const [glisse, setGlisse] = useState(null);     // id en cours de déplacement
  // Ce qui vient d'être coché, pour pouvoir le reprendre. Nour a cru perdre
  // une tâche : elle était simplement passée dans « Terminées » parce que son
  // doigt avait trouvé la case ronde au lieu de la poignée, juste à côté.
  // Une tâche qui disparaît de la liste sans un mot, c'est une tâche perdue,
  // même quand la donnée est intacte.
  const [repris, setRepris] = useState(null);     // {id, titre}

  // On n'garde AUCUNE copie de l'ordre pendant le geste. Chaque échange écrit
  // `ordre` sur les tâches, donc la liste affichée EST l'ordre courant : la
  // relire à chaque mouvement évite la copie qui se désynchronise, et c'est
  // ce qui permet que la liste bouge sous le doigt.
  const poserOrdre = (ids) => setTasks(prev => (prev||[]).map(t => {
    const i = ids.indexOf(t.id);
    return i === -1 ? t : {...t, ordre: i};
  }));

  const debutGlisse = (e, id) => {
    e.preventDefault();
    setGlisse(id);
    try { e.target.setPointerCapture(e.pointerId); } catch { /* sans capture, ça marche aussi */ }
    if (navigator.vibrate) navigator.vibrate(8);
  };

  // Faire défiler quand le doigt approche d'un bord. Sans ça on ne peut
  // déplacer une tâche que dans ce qui tient à l'écran — avec six tâches sur
  // un iPhone, c'est déjà trop peu.
  const BORD = 110;
  const defilerAuBord = (y) => {
    const h = window.innerHeight;
    if (y < BORD) window.scrollBy({ top: -Math.ceil((BORD - y) / 6) });
    else if (y > h - BORD) window.scrollBy({ top: Math.ceil((y - (h - BORD)) / 6) });
  };

  const pendantGlisse = (e, ids) => {
    if (!glisse) return;
    defilerAuBord(e.clientY);
    const sous = document.elementFromPoint(e.clientX, e.clientY);
    const ligne = sous && sous.closest("[data-tache]");
    const cible = ligne && ligne.getAttribute("data-tache");
    if (!cible || cible === glisse) return;
    const l = [...ids];
    const de = l.indexOf(glisse), vers = l.indexOf(cible);
    if (de === -1 || vers === -1) return;
    l.splice(vers, 0, l.splice(de, 1)[0]);
    poserOrdre(l);
  };

  const finGlisse = () => setGlisse(null);

  const addProject = () => {
    const v = newProject.trim();
    if (!v) return;
    setProjects(p => [...new Set([...(p||[]), v])]);
    setNewProject(""); setProjectForm(false);
  };

  // Supprimer un projet ne supprime PAS ses tâches : elles repassent en
  // « Sans projet ». Un projet est un classement, pas un conteneur — perdre
  // dix tâches parce qu'on range autrement serait une très mauvaise surprise.
  const removeProject = name => {
    setProjects(p => (p||[]).filter(x => x !== name));
    setTasks(p => (p||[]).map(t => t.project === name ? {...t, project:""} : t));
    setFilter(f => f === name ? "all" : f);
  };

  // Renommer touche les deux endroits où le nom existe : la liste des projets
  // et le champ `project` de chaque tâche. Oublier le second laisserait les
  // tâches rattachées à un nom qui n'existe plus, donc invisibles au filtre.
  const renameProject = (ancien, brut) => {
    const nouveau = (brut || "").trim();
    if (!nouveau || nouveau === ancien) { setRenomme(null); return; }
    setProjects(p => {
      const l = (p || []).map(x => (x === ancien ? nouveau : x));
      if (!l.includes(nouveau)) l.push(nouveau);
      return [...new Set(l)];
    });
    setTasks(p => (p || []).map(t => (t.project === ancien ? {...t, project:nouveau} : t)));
    setFilter(f => (f === ancien ? nouveau : f));
    setRenomme(null);
  };

  const active = tasks.filter(t => !t.done);
  const done = tasks.filter(t => t.done);
  const allProjects = [...new Set([...(projects||[]), ...tasks.map(t => t.project).filter(Boolean)])];

  let displayed = showDone ? done : active;
  if (filter !== "all") displayed = displayed.filter(t => t.project === filter);

  const FAR = "9999-12-31";
  // Creation-order key: `id` is Date.now().toString() → deterministic timestamp.
  // Falls back to createdAt (date-only on old tasks) if id isn't numeric.
  const createdKey = (t) => {
    const n = Number(t.id);
    if (!Number.isNaN(n) && n > 0) return n;
    return Date.parse(t.createdAt || "") || 0;
  };
  displayed = [...displayed].sort((a,b)=>{
    if (sortBy === "priority") {
      const pa = PRIORITY[normPrio(a.priority||a.urgency)].order;
      const pb = PRIORITY[normPrio(b.priority||b.urgency)].order;
      if (pa !== pb) return pa - pb;
      return createdKey(b) - createdKey(a);
    }
    // Date sorts = CREATION DATE ONLY
    if (sortBy === "date_asc")  return createdKey(a) - createdKey(b); // oldest first
    if (sortBy === "date_desc") return createdKey(b) - createdKey(a); // newest first
    // Mon ordre : celui que Nour a posé à la main. Une tâche jamais rangée
    // (donc toute tâche neuve) passe devant — c'est ce qu'on vient d'écrire,
    // on veut le voir.
    if (sortBy === "manuel") {
      const oa = Number.isFinite(a.ordre) ? a.ordre : -1;
      const ob = Number.isFinite(b.ordre) ? b.ordre : -1;
      if (oa !== ob) return oa - ob;
      return createdKey(b) - createdKey(a);
    }
    // Échéance = la limite d'abord, et à défaut le jour prévu.
    if (sortBy === "due")
      return (a.due||a.scheduledFor||FAR).localeCompare(b.due||b.scheduledFor||FAR);
    // project: priority then creation order inside each group
    const pa = PRIORITY[normPrio(a.priority||a.urgency)].order;
    const pb = PRIORITY[normPrio(b.priority||b.urgency)].order;
    if (pa !== pb) return pa - pb;
    return createdKey(b) - createdKey(a);
  });

  const byProject = sortBy === "project" && filter === "all" && !showDone
    ? displayed.reduce((acc,t)=>{ const k = t.project||"Sans projet"; (acc[k]=acc[k]||[]).push(t); return acc; }, {})
    : null;

  const SORTS = [
    {id:"manuel",    label:"Mon ordre",      icon:"filter"},
    {id:"project",   label:"Projet",         icon:"briefcase"},
    {id:"date_asc",  label:"Date ↑ (anciens)", icon:"calendar"},
    {id:"date_desc", label:"Date ↓ (récents)", icon:"calendar"},
    {id:"due",       label:"Échéance",       icon:"clock"},
    {id:"priority",  label:"Importance",     icon:"alert"},
  ];
  const activeSort = SORTS.find(s => s.id === sortBy) || SORTS[0];

  // La bascule entre les deux vues. Deux pastilles, avec leur compte : il faut
  // qu'on voie du premier coup d'oeil que le carnet existe et ce qu'il contient.
  const bascule = (
    <div className="seg">
      <button className={vue==="taches" ? "on" : ""} onClick={()=>setVue("taches")}>
        Tâches <i>{active.length}</i>
      </button>
      <button className={vue==="carnet" ? "on" : ""} onClick={()=>setVue("carnet")}>
        Carnet <i>{carnet.length}</i>
      </button>
    </div>
  );

  // LE CARNET. Un écran à part entière, pas un repli en bas de la page des
  // tâches : ce qui n'a pas de date ne doit pas se lire comme un reste.
  if (vue === "carnet") return (
    <div style={{display:"flex",flexDirection:"column",gap:14,animation:"fadeIn .3s"}}>
      <PageHero titre="Le carnet"
        sous="Ce qui n'a pas encore de date : idées, informations, choses à faire un jour."/>
      {bascule}
      <Carnet notes={notes} setNotes={setNotes}
              projets={[...new Set([...(projects||[]), ...tasks.map(t=>t.project).filter(Boolean)])]}
              onEnTache={depuisCarnet}/>
    </div>
  );


  return (
    <div style={{display:"flex",flexDirection:"column",gap:14,animation:"fadeIn .3s"}}>
      <PageHero titre="Tâches"
        sous={`${active.length} active${active.length>1?"s":""} · ${done.length} terminée${done.length>1?"s":""}`}>
        <div className="hero-actions" style={{flexWrap:"wrap"}}>
          <Btn onClick={()=>{setEditTask(null);setForm("new");}} style={{padding:"8px 14px"}}><Icon name="plus" size={14}/> Tâche</Btn>
          <Btn onClick={()=>setGestionProjets(true)} variant="ghost" style={{padding:"8px 14px"}}><Icon name="briefcase" size={14}/> Projets</Btn>
          {taskDict.supported && (
            <Btn onClick={taskDict.recording ? stopDictation : startDictation}
                 variant={taskDict.recording ? "danger" : "ghost"}
                 style={{padding:"8px 14px"}}>
              <Icon name={taskDict.recording ? "stop" : "mic"} size={14}/>
              {taskDict.recording ? "Terminer" : "Dicter"}
            </Btn>
          )}
        </div>
      </PageHero>

      {bascule}

      {taskDict.recording && (
        <Card style={{padding:"12px 14px",borderColor:`${C.red}44`}}>
          <div style={{display:"flex",alignItems:"center",gap:8,marginBottom:6}}>
            <span style={{width:7,height:7,borderRadius:"50%",background:C.red,animation:"pulse 1.4s ease-in-out infinite"}}/>
            <div style={{fontSize:11,fontWeight:800,letterSpacing:1.2,color:C.red}}>J'ÉCOUTE</div>
          </div>
          <div style={{fontSize:14,color:heard||taskDict.partial?C.text:C.text4,lineHeight:1.55,minHeight:22}}>
            {heard}{taskDict.partial ? (heard ? " " : "") + taskDict.partial : ""}
            {!heard && !taskDict.partial && "Dis ce que tu as à faire…"}
          </div>
          <div style={{fontSize:11,color:C.text4,marginTop:8}}>
            « Terminer » crée la tâche. « Demain », « important », un jour de la semaine : c'est rangé tout seul.
          </div>
        </Card>
      )}
      {taskDict.error && (
        <div style={{fontSize:11,color:C.red}}>{taskDict.error}</div>
      )}

      <div style={{display:"flex",gap:6,flexWrap:"wrap",alignItems:"center"}}>
        <FilterChip active={filter==="all"} onClick={()=>setFilter("all")}>Toutes</FilterChip>
        {allProjects.map(p =>
          <FilterChip key={p} active={filter===p} color={C.gold} onClick={()=>setFilter(p)}>{p}</FilterChip>
        )}
        <div style={{flex:1}}/>
        <FilterChip active={showDone} onClick={()=>setShowDone(x=>!x)} color={C.green}>{showDone?"Terminées":"Actives"}</FilterChip>
      </div>

      {/* Sort — collapsed into a single button with popover */}
      <div style={{position:"relative",alignSelf:"flex-start"}}>
        <button
          onClick={()=>setSortOpen(o=>!o)}
          aria-haspopup="listbox"
          aria-expanded={sortOpen}
          style={{
            display:"inline-flex",alignItems:"center",gap:8,
            padding:"7px 12px",borderRadius:999,
            background: sortOpen ? C.card2 : "transparent",
            border:`1px solid ${sortOpen?C.gold+"50":C.border2}`,
            color:C.text2,fontSize:12,fontWeight:600,cursor:"pointer",fontFamily:FONT,
            transition:"all .18s",
          }}>
          <Icon name="sortDesc" size={13} color={C.text3}/>
          <span style={{color:C.text4}}>Tri ·</span>
          <span style={{color:C.gold}}>{activeSort.label}</span>
          <Icon name="chevD" size={12} color={C.text3} style={{transform:sortOpen?"rotate(180deg)":"none",transition:"transform .18s"}}/>
        </button>
        {sortOpen && (
          <>
            <div onClick={()=>setSortOpen(false)} style={{position:"fixed",inset:0,zIndex:40}}/>
            <div role="listbox" style={{
              position:"absolute",top:"calc(100% + 6px)",left:0,zIndex:41,minWidth:240,
              background:"rgba(14,18,26,0.92)",border:`1px solid ${C.border2}`,borderRadius:16,padding:6,
              boxShadow:"0 20px 50px -14px rgba(0,0,0,0.75), 0 0 0 1px rgba(255,201,74,0.05)",
              backdropFilter:"blur(16px)",WebkitBackdropFilter:"blur(16px)",
              animation:"popIn .18s cubic-bezier(.2,.8,.2,1)",
              fontFamily:FONT,
            }}>
              {SORTS.map(s => {
                const on = sortBy === s.id;
                return (
                  <button key={s.id} onClick={()=>{setSortBy(s.id);setSortOpen(false);}} style={{
                    display:"flex",alignItems:"center",gap:10,width:"100%",
                    padding:"9px 10px",borderRadius:10,border:"none",
                    background: on ? C.gold+"14" : "transparent",
                    color: on ? C.gold : C.text2,
                    fontSize:13,fontWeight:on?600:500,cursor:"pointer",fontFamily:FONT,
                    textAlign:"left",transition:"background .12s",
                  }}
                  onMouseEnter={e=>{ if(!on) e.currentTarget.style.background=C.card2; }}
                  onMouseLeave={e=>{ if(!on) e.currentTarget.style.background="transparent"; }}>
                    <Icon name={s.icon} size={14}/>
                    <span style={{flex:1}}>{s.label}</span>
                    {on && <Icon name="check" size={13}/>}
                  </button>
                );
              })}
            </div>
          </>
        )}
      </div>

      {displayed.length === 0 && (
        <Card style={{padding:30,textAlign:"center",color:C.text3}}>
          <Icon name="checkCircle" size={32} color={C.text4} style={{marginBottom:10}}/>
          <div style={{fontSize:14,fontWeight:600}}>{showDone?"Aucune tâche terminée":"Aucune tâche active"}</div>
          <div style={{fontSize:12,color:C.text4,marginTop:4}}>Ajoute ta première tâche pour commencer</div>
        </Card>
      )}

      {byProject ? Object.entries(byProject).map(([proj, ts])=>{
        const ids = ts.map(x=>x.id);
        return (
        <div key={proj}>
          <div style={{fontSize:11,fontWeight:600,color:C.text3,letterSpacing:0.6,marginBottom:8,padding:"0 4px",display:"flex",justifyContent:"space-between",alignItems:"center"}}>
            <span>{proj === "Sans projet" ? "SANS PROJET" : proj.toUpperCase()} · {ts.length}</span>
            {/* Plus de « supprimer projet » ici : il n'apparaissait que si le
                projet figurait dans la liste enregistrée, donc jamais pour un
                projet créé à la volée depuis une tâche. Tout se passe
                maintenant dans la feuille Projets, qui les voit tous. */}
          </div>
          <div style={{display:"flex",flexDirection:"column",gap:8}}>
            {ts.map(t => <TaskCard key={t.id} task={t} setTasks={setTasks} onAssignToday={()=>assignToToday(t.id)}
              onEdit={()=>{setEditTask(t);setForm("edit");}}
              triable={sortBy==="manuel"} glisse={glisse===t.id}
              onPoignee={e=>debutGlisse(e, t.id)} onFaite={(x,avant)=>setRepris({id:x.id,titre:x.title,avant})}
              onBouge={e=>pendantGlisse(e, ids)} onLache={finGlisse}/>)}
          </div>
        </div>
      );}) : (() => { const ids = displayed.map(x=>x.id); return (
        <div style={{display:"flex",flexDirection:"column",gap:8}}>
          {displayed.map(t => <TaskCard key={t.id} task={t} setTasks={setTasks} onAssignToday={()=>assignToToday(t.id)}
              onEdit={()=>{setEditTask(t);setForm("edit");}}
              triable={sortBy==="manuel"} glisse={glisse===t.id}
              onPoignee={e=>debutGlisse(e, t.id)} onFaite={(x,avant)=>setRepris({id:x.id,titre:x.title,avant})}
              onBouge={e=>pendantGlisse(e, ids)} onLache={finGlisse}/>)}
        </div>
      ); })()}

      {/* Une tâche cochée quitte la liste sur-le-champ. Si le doigt a visé la
          poignée et trouvé la case, elle a l'air d'avoir disparu — Nour l'a
          cherchée une journée. Ce bandeau la rend d'un geste, et dit où elle
          est partie pour les fois où on le verra trop tard. */}
      {repris && (
        <div className="glass" onAnimationEnd={()=>setRepris(null)}
          style={{
            position:"fixed",left:16,right:16,margin:"0 auto",
            bottom:"calc(92px + env(safe-area-inset-bottom,0px))",zIndex:70,
            maxWidth:420,
            display:"flex",alignItems:"center",gap:10,
            padding:"11px 12px",borderRadius:R.lg,
            border:`1px solid ${C.border}`,boxShadow:"0 10px 30px rgba(0,0,0,.45)",
            animation:"repris 7s forwards",
          }}>
          <Icon name="checkCircle" size={16} color={C.gold}/>
          <div style={{flex:1,minWidth:0}}>
            <div style={{fontSize:13,fontWeight:600,color:C.text,whiteSpace:"nowrap",overflow:"hidden",textOverflow:"ellipsis"}}>
              {repris.titre || "Tâche"}
            </div>
            <div style={{fontSize:11,color:C.text4}}>
              {repris.avant?.repete
                ? "Comptée — elle revient au prochain jour prévu"
                : "Rangée dans « Terminées »"}
            </div>
          </div>
          <button onClick={()=>{
              // Défaire remet TOUT ce que cocher avait changé : la date, la
              // fois comptée, l'épingle du jour. Un simple `done:false`
              // laisserait une tâche qui revient avancée d'un jour sans que
              // rien ne le dise — le contraire de ce qu'« Annuler » promet.
              const av = repris.avant;
              setTasks(ts=>(ts||[]).map(t=>t.id!==repris.id ? t : {
                ...t, done:false, doneAt:"",
                ...(av ? {scheduledFor: av.scheduledFor, todayFor: av.todayFor, faits: av.faits} : {}),
              }));
              setRepris(null);
            }}
            style={{
              flexShrink:0,background:`rgba(${GOLD_RGB},.14)`,border:`1px solid rgba(${GOLD_RGB},.3)`,
              color:C.gold,borderRadius:999,padding:"7px 14px",
              fontSize:12,fontWeight:700,cursor:"pointer",fontFamily:FONT,
            }}>Annuler</button>
        </div>
      )}

      {form && (
        <FicheTache key={editTask?.id || "neuve"} tache={editTask}
          projets={allProjects} setTasks={setTasks} onCarnet={versCarnet}
          onClose={()=>{setForm(null);setEditTask(null);}}/>
      )}

      {gestionProjets && (
        <Modal title="Projets" onClose={()=>{setGestionProjets(false);setRenomme(null);}}>
          <div style={{display:"flex",flexDirection:"column",gap:10}}>
            {allProjects.length === 0 && (
              <div style={{fontSize:13,color:C.text3,lineHeight:1.55}}>
                Aucun projet pour l'instant. Un projet sert à regrouper des tâches
                qui vont ensemble — tu peux t'en passer tant que la liste est courte.
              </div>
            )}

            {allProjects.map(nom => {
              const n = tasks.filter(t => t.project === nom).length;
              const enEdition = renomme?.ancien === nom;
              return (
                <div key={nom} className="surface" style={{borderRadius:R.md,padding:12}}>
                  {enEdition ? (
                    <div style={{display:"flex",flexDirection:"column",gap:10}}>
                      <input autoFocus value={renomme.valeur}
                        onChange={e=>setRenomme(r=>({...r, valeur:e.target.value}))}
                        onKeyDown={e=>{ if (e.key==="Enter") renameProject(nom, renomme.valeur);
                                        if (e.key==="Escape") setRenomme(null); }}
                        style={fieldStyle} aria-label={`Nouveau nom pour ${nom}`}/>
                      <div style={{display:"flex",gap:8}}>
                        <Btn variant="ghost" onClick={()=>setRenomme(null)} style={{flex:1}}>Annuler</Btn>
                        <Btn onClick={()=>renameProject(nom, renomme.valeur)} style={{flex:1}}>Renommer</Btn>
                      </div>
                    </div>
                  ) : (
                    <div style={{display:"flex",alignItems:"center",gap:10}}>
                      <div style={{flex:1,minWidth:0}}>
                        <div style={{...T.body,fontWeight:600,overflow:"hidden",textOverflow:"ellipsis",whiteSpace:"nowrap"}}>{nom}</div>
                        <div style={{fontSize:11,color:C.text3,marginTop:2,fontWeight:500}}>
                          {n === 0 ? "aucune tâche" : `${n} tâche${n>1?"s":""}`}
                        </div>
                      </div>
                      <IconBtn name="edit" title="Renommer"
                        onClick={()=>setRenomme({ancien:nom, valeur:nom})}/>
                      <IconBtn name="trash" title="Supprimer" color={C.red}
                        onClick={()=>{
                          // On dit ce qui arrive AUX TÂCHES, pas « êtes-vous
                          // sûr ? » : c'est la seule chose que l'utilisateur
                          // ne peut pas deviner.
                          const suite = n === 0
                            ? `Supprimer le projet « ${nom} » ?`
                            : `Supprimer le projet « ${nom} » ?\n\nSes ${n} tâche${n>1?"s":""} ne sont PAS supprimées : elles repassent en « Sans projet ».`;
                          if (confirm(suite)) removeProject(nom);
                        }}/>
                    </div>
                  )}
                </div>
              );
            })}

            <Btn onClick={()=>{setGestionProjets(false);setProjectForm(true);}} variant="ghost" style={{marginTop:4}}>
              <Icon name="plus" size={14}/> Nouveau projet
            </Btn>
          </div>
        </Modal>
      )}

      {projectForm && (
        <Modal title="Nouveau projet" onClose={()=>setProjectForm(false)}>
          <div style={{display:"flex",flexDirection:"column",gap:12}}>
            <FInput label="NOM DU PROJET" value={newProject} onChange={e=>setNewProject(e.target.value)} placeholder="Agency 5Stars, Visa Focus..."/>
            <div style={{display:"flex",gap:10}}>
              <Btn onClick={()=>setProjectForm(false)} variant="ghost" style={{flex:1}}>Annuler</Btn>
              <Btn onClick={addProject} style={{flex:2}}>Créer le projet</Btn>
            </div>
          </div>
        </Modal>
      )}
    </div>
  );
}

// Un champ date avec son bouton « retirer » : il y en a deux maintenant, et
// deux copies du même bloc divergent au premier correctif.
const ChampDate = ({label, aide, value, onChange}) => (
  <div>
    <div style={{display:"flex",alignItems:"center",justifyContent:"space-between",gap:6,marginBottom:6}}>
      <div style={{fontSize:11,color:C.text3,fontWeight:600,letterSpacing:0.4}}>{label}</div>
      {value && (
        <button type="button" onClick={()=>onChange("")} aria-label={`Retirer ${label.toLowerCase()}`}
          style={{background:"transparent",border:"none",color:C.text4,cursor:"pointer",
                  padding:2,fontFamily:FONT,display:"inline-flex",alignItems:"center"}}>
          <Icon name="x" size={12}/>
        </button>
      )}
    </div>
    <input type="date" value={value||""} onChange={e=>onChange(e.target.value)}
      style={{background:C.bg2,border:`1px solid ${C.border2}`,borderRadius:10,color:C.text,
              padding:"11px 12px",fontSize:15,outline:"none",fontFamily:FONT,width:"100%",
              colorScheme:"dark",boxSizing:"border-box"}}/>
    {aide && <div style={{fontSize:11,color:C.text4,marginTop:6,lineHeight:1.45}}>{aide}</div>}
  </div>
);

// Un interrupteur avec son titre : la même pièce pour « ça revient » et pour
// « me prévenir ». Toute la ligne est le bouton — viser une pastille de
// quarante pixels avec le pouce, sur un formulaire, ne marche pas.
const Bascule = ({titre, actif, onChange, children}) => (
  <div className="surface" style={{borderRadius:R.md, padding:12}}>
    <button onClick={()=>onChange(!actif)} style={{
        width:"100%",display:"flex",alignItems:"center",gap:10,
        background:"none",border:"none",padding:0,cursor:"pointer",fontFamily:FONT,textAlign:"left",
      }}>
      <span style={{
        flex:1,fontSize:11,fontWeight:700,letterSpacing:0.5,
        color: actif ? C.gold : C.text3, textTransform:"uppercase",
      }}>{titre}</span>
      <span style={{
        width:42,height:25,borderRadius:999,flexShrink:0,position:"relative",
        background: actif ? C.gold : C.bg2,
        border:`1px solid ${actif ? C.gold : C.border2}`,
        transition:"background .18s, border-color .18s",
      }}>
        <span style={{
          position:"absolute",top:2.5,left: actif ? 20 : 2.5,
          width:18,height:18,borderRadius:"50%",
          background: actif ? ON_GOLD : C.text3, transition:"left .18s",
        }}/>
      </span>
    </button>
    {actif && <div style={{marginTop:12}}>{children}</div>}
  </div>
);

const ChampHeure = ({label, value, onChange}) => (
  <div>
    <div style={{fontSize:11,color:C.text3,fontWeight:600,letterSpacing:0.4,marginBottom:7}}>{label}</div>
    <input type="time" step={900} value={value||""} onChange={e=>onChange(e.target.value)}
      style={{background:C.bg2,border:`1px solid ${C.border2}`,borderRadius:10,color:C.text,
              padding:"11px 12px",fontSize:15,outline:"none",fontFamily:FONT,width:"100%",
              colorScheme:"dark",boxSizing:"border-box"}}/>
  </div>
);

const TaskCard = ({task,setTasks,onEdit,onAssignToday,triable=false,glisse=false,onPoignee,onBouge,onLache,onFaite}) => {
  const prio = normPrio(task.priority||task.urgency);
  const p = PRIORITY[prio];
  const faire = task.scheduledFor;          // le jour où je m'y mets
  const limite = task.due;                  // après, c'est trop tard
  const today = todayStr();
  // Le retard se juge sur la LIMITE. Une tâche prévue lundi et faisable
  // jusqu'à vendredi n'est pas en retard mardi : elle est seulement
  // repoussée, et l'afficher en rouge apprendrait à ignorer le rouge.
  const enRetard = !task.done && (limite ? limite < today : faire && faire < today);
  const urgent = !task.done && limite && limite >= today && diffDays(today, limite) <= 1;
  // Priority color system: high=red, medium=orange, low=grey (neutral).
  // Dimmed when task is completed.
  const prioColor = task.done ? C.text4 : p.color;
  return (
    <Card style={{
      padding:12,
      position:"relative",
      // PAS de bandeau de couleur sur le cote. L'importance est deja dite par
      // sa pastille, juste a cote du titre : un liseré de trois pixels en plus
      // est la meme information une seconde fois, et quinze lignes rayees de
      // rouge et d'orange font une liste qu'on ne lit plus. DESIGN.md le
      // releve nommement — « un bandeau de couleur sur le cote d'un element
      // deja arrondi » et « la meme information dite trois fois ». Le retard,
      // lui, garde son etiquette : c'est une autre information.
      opacity: glisse ? 0.55 : 1,
      transform: glisse ? "scale(1.02)" : "none",
      boxShadow: glisse ? `0 14px 34px -14px rgba(0,0,0,.8)` : undefined,
      transition: "transform .14s, opacity .14s",
    }} data-tache={task.id}>
      <div style={{display:"flex",alignItems:"flex-start",gap:10}}>
        {/* LA POIGNÉE. Elle faisait dix-neuf pixels de côté et touchait la
            case à cocher : un doigt qui la manquait terminait la tâche, qui
            quittait la liste. Elle fait maintenant toute la hauteur de la
            carte, quarante-deux pixels de large, et un filet la sépare du
            reste. Le pouce ne peut plus se tromper de zone. */}
        {triable && !task.done && (
          <button
            aria-label="Déplacer la tâche"
            onPointerDown={onPoignee} onPointerMove={onBouge}
            onPointerUp={onLache} onPointerCancel={onLache}
            style={{
              alignSelf:"stretch",minHeight:46,width:42,flexShrink:0,
              margin:"-12px 2px -12px -10px",
              display:"flex",alignItems:"center",justifyContent:"center",
              background: glisse ? `rgba(${GOLD_RGB},.16)` : C.card2,
              border:"none",borderRight:`1px solid ${C.border}`,
              borderRadius:`${R.lg}px 0 0 ${R.lg}px`,
              padding:0,cursor:glisse?"grabbing":"grab",touchAction:"none",
              color: glisse ? C.gold : C.text3,
              transition:"background .15s, color .15s",
            }}>
            {/* Six points dessinés plutôt que le caractère ⠿ : il rendait
                minuscule et pâle selon la police, et une poignée qu'on ne
                voit pas est une poignée qu'on ne vise pas. */}
            <svg width="11" height="18" viewBox="0 0 11 18" aria-hidden="true">
              {[0,1,2].map(r => [0,1].map(c => (
                <circle key={`${r}-${c}`} cx={2.2 + c*6.6} cy={2.6 + r*6.4} r="1.7" fill="currentColor"/>
              )))}
            </svg>
          </button>
        )}
        <button onClick={()=>{
            const jour = todayStr();
            // Une tâche qui revient ne part pas dans « Terminées » : elle se
            // replace au prochain jour prévu. Elle ne finit qu'à la dernière
            // fois. Le bandeau « Annuler » garde l'état d'avant au complet,
            // parce que défaire ici veut dire remettre la date ET retirer la
            // fois comptée : un simple `done:false` laisserait la tâche
            // avancée d'un jour, sans rien dire.
            if (!task.done && onFaite) onFaite(task, {
              scheduledFor: task.scheduledFor || "",
              todayFor: task.todayFor || "",
              faits: task.faits || [],
              repete: !!task.repete,
            });
            // On note QUAND : sans ça, « terminées cette semaine » n'est pas
            // calculable, et la revue ne peut rien dire des tâches.
            setTasks(ts=>ts.map(t=>t.id===task.id ? cocher(t, jour) : t));
          }}
          aria-label={task.done?"Marquer comme à faire":"Marquer comme faite"} style={{
          width:24,height:24,borderRadius:"50%",
          border:`1.8px solid ${task.done?C.gold:C.border2}`,
          background:task.done?C.gold:"transparent",cursor:"pointer",flexShrink:0,marginTop:1,
          display:"flex",alignItems:"center",justifyContent:"center",padding:0,
          boxShadow: task.done ? `0 0 14px -2px rgba(${GOLD_RGB},.55)` : "none",
          transition:"background .25s var(--spring), border-color .25s, box-shadow .25s"
        }}>
          {task.done && <Icon name="check" size={13} color={ON_GOLD} stroke={3.2}/>}
        </button>
        <div style={{flex:1,minWidth:0}}>
          <div style={{display:"flex",alignItems:"center",gap:6}}>
            {task.draft && !task.done && (
              <span title="Dictée à relire" style={{
                fontSize:11,fontWeight:800,letterSpacing:0.6,color:C.gold,
                background:`${C.gold}1a`,border:`1px solid ${C.gold}40`,
                borderRadius:5,padding:"1px 5px",flexShrink:0,
              }}>BROUILLON</span>
            )}
            {/* Le titre ouvre la fiche. Toute la ligne serait un piège : on
                cocherait une tâche en voulant la lire. */}
            <button onClick={onEdit} style={{
              background:"none",border:"none",padding:0,margin:0,textAlign:"left",cursor:"pointer",
              fontFamily:FONT,fontWeight:500,fontSize:14,
              textDecoration:task.done?"line-through":"none",
              color:task.done?C.text3:C.text,minWidth:0,flex:1,overflow:"hidden",textOverflow:"ellipsis",
              whiteSpace:"nowrap",
            }}>{task.title}</button>
          </div>
          <div style={{display:"flex",flexWrap:"wrap",gap:10,marginTop:5,alignItems:"center",fontSize:11,color:C.text3,fontWeight:500}}>
            {/* Priority badge — always visible for non-done tasks (subtle for low) */}
            {!task.done && (
              <span title={`Importance ${p.label.toLowerCase()}`} style={{
                display:"inline-flex",alignItems:"center",gap:4,
                padding:"2px 7px",borderRadius:999,
                color: prioColor,
                background: prio === "low" ? "transparent" : prioColor + "14",
                border: `1px solid ${prio === "low" ? C.border2 : prioColor + "38"}`,
                fontSize:11,fontWeight:700,letterSpacing:0.3,textTransform:"uppercase",
              }}>
                <span style={{width:5,height:5,borderRadius:"50%",background:prioColor,display:"inline-block"}}/>
                {p.label}
              </span>
            )}
            {task.project && (
              <span style={{display:"inline-flex",alignItems:"center",gap:4}}>
                <span style={{width:5,height:5,borderRadius:"50%",background:C.gold,display:"inline-block"}}/>
                {task.project}
              </span>
            )}
            {faire && (
              <span style={{color:faire===today?C.green:C.text3,fontWeight:600,display:"inline-flex",alignItems:"center",gap:4}}>
                <Icon name="calendar" size={10}/> {faire===today ? "à faire aujourd'hui" : `à faire ${fmtShort(faire)}`}
              </span>
            )}
            {limite && (
              <span style={{color:enRetard?C.red:urgent?C.orange:C.text3,fontWeight:600,display:"inline-flex",alignItems:"center",gap:4}}>
                <Icon name="clock" size={10}/> {enRetard ? `dépassé ${fmtShort(limite)}` : `jusqu'au ${fmtShort(limite)}`}
              </span>
            )}
            {!limite && enRetard && (
              <span style={{color:C.red,fontWeight:600,display:"inline-flex",alignItems:"center",gap:4}}>
                <Icon name="clock" size={10}/> en retard
              </span>
            )}
            {task.repete && !task.done && (
              <span style={{color:C.text3,fontWeight:600,display:"inline-flex",alignItems:"center",gap:4}}>
                <Icon name="rotate" size={10}/> {resumeRepete(task.repete)}
                {task.repete.fin && ` · reste ${foisRestantes(task.repete, faire || today)}`}
              </span>
            )}
            {task.rappel?.heure && !task.done && (
              <span style={{color:C.text3,fontWeight:600,display:"inline-flex",alignItems:"center",gap:4}}>
                <Icon name="bell" size={10}/> {task.rappel.heure}
              </span>
            )}
            {task.todayFor === today && faire !== today && (
              <span style={{color:C.green,fontWeight:600,display:"inline-flex",alignItems:"center",gap:4}}>
                <Icon name="sun" size={10}/> Aujourd'hui
              </span>
            )}
          </div>
          {/* Deux lignes de notes au maximum sur la carte : la liste doit
              rester une liste. Le texte entier est dans la fiche. */}
          {task.notes && (
            <div style={{
              fontSize:12,color:C.text3,marginTop:6,lineHeight:1.5,
              display:"-webkit-box",WebkitLineClamp:2,WebkitBoxOrient:"vertical",overflow:"hidden",
            }}>{task.notes}</div>
          )}
        </div>
        <div style={{display:"flex",gap:1,flexShrink:0}}>
          {/* Today toggle — ALWAYS visible for non-done tasks. Active state shows
              a filled green pin; inactive shows a neutral calendar-plus. Toggling
              never touches the due date, only the `todayFor` field. */}
          {!task.done && (() => {
            const pinnedToday = task.todayFor === today;
            return (
              <IconBtn
                name={pinnedToday ? "sun" : "calendarPlus"}
                onClick={onAssignToday}
                title={pinnedToday ? "Retirer d'aujourd'hui" : "Ajouter à aujourd'hui"}
                color={pinnedToday ? C.green : C.gold}
              />
            );
          })()}
          <IconBtn name="edit" onClick={onEdit} title="Modifier"/>
          <IconBtn name="trash" onClick={()=>setTasks(p=>p.filter(x=>x.id!==task.id))} title="Supprimer"/>
        </div>
      </div>
    </Card>
  );
};

// ═══════════════════════════════════════════════════════════════════════════════
// ANALYTICS
// ═══════════════════════════════════════════════════════════════════════════════

// Pure helper: aggregates day-level metrics for a given range (array of date keys).
// `health` est arrivé ici le 7 décembre 2026 : sans lui la tuile « Sommeil
// moyen » et la ligne « Sommeil » de la comparaison mensuelle lisaient le seul
// `body[d].sleep`, que plus rien n'écrit — elles affichaient « — » pour
// toujours, y compris sur les mois où les nuits existaient.
function computePeriodStats(days, score, body, workSess, health) {
  const scores = days.map(d => ({d, ...score(d)}));
  const withData = scores.filter(s => s.total > 0);
  const avg = withData.length ? Math.round(withData.reduce((a,b)=>a+b.pct,0) / withData.length) : 0;
  const perfectDays = withData.filter(s => s.pct >= 90).length;
  const best = withData.reduce((b,s) => s.pct > (b?.pct || 0) ? s : b, null);

  const nuits = days.map(d => sommeilH(d, health, body)).filter(h => h != null);
  const avgSleep = nuits.length ? (nuits.reduce((a, b) => a + b, 0) / nuits.length).toFixed(1) : "—";
  const bodyDays = days.filter(d => body[d]);
  const energyDays = bodyDays.filter(d => body[d].energy != null);
  const avgEnergy = energyDays.length
    ? (energyDays.reduce((a,d) => a + body[d].energy, 0) / energyDays.length).toFixed(1)
    : "—";

  const workMin = days.reduce((a,d) =>
    a + (workSess||[]).filter(s => s.date === d).reduce((x,y) => x + (y.duration || 0), 0)
  , 0);

  return {scores, avg, perfectDays, best, avgSleep, avgEnergy, workMin, nDays: days.length};
}

/* ══════════════════════════════════════════════════════════════════════════
   CE QUE JE REMARQUE — le moteur d'associations
   ──────────────────────────────────────────────────────────────────────────
   Un tableau de bord dit ce qui s'est passé. Ça ne dit pas ce qui marche.
   Ici on croise toutes les mesures deux à deux et on ne garde que les liens
   qui tiennent debout — pour transformer « j'ai l'impression que je bosse
   mieux quand je dors » en un chiffre, puis en une expérience à faire.

   ── Pourquoi ce n'est PAS « corrélation = causalité » ─────────────────────
   Ça ne l'est jamais, et on ne fait pas semblant. Chaque carte dit le sens
   possible de l'inverse, et propose une expérience : quatorze jours où on
   pousse une seule variable, puis on compare. C'est la seule façon honnête
   de passer d'un lien à une cause, et c'est à portée de main.

   ── Trois filtres, et c'est ce qui fait la différence ─────────────────────
   Croiser trente mesures, c'est près de mille cinq cents tests. À ce
   compte-là, le hasard seul produit des dizaines de « découvertes ». Donc :

   1. **Correction pour tests multiples** (Benjamini-Hochberg). Sans elle,
      5 % de mille cinq cents = soixante-quinze liens inventés.
   2. **Retrait du jour le plus extrême.** Une seule journée bizarre (une
      nuit blanche, un déménagement) suffit à créer un lien qui n'existe pas.
      Si le lien meurt quand on l'enlève, il n'était porté que par elle.
   3. **Retrait de la tendance commune.** Deux choses qui s'améliorent
      toutes les deux au fil des mois sont corrélées sans avoir de rapport.
      On enlève la pente du temps des deux côtés avant de reconclure.

   Ce qui survit aux trois est affiché. Le reste est tu — c'est le plus
   important : cent liens plausibles valent moins que cinq qui tiennent.

   ── Quand ça tourne ───────────────────────────────────────────────────────
   À chaque ouverture de la page, sur les 90 derniers jours. C'est du calcul
   local, instantané et gratuit : pas d'IA, pas de quota, pas d'attente, et
   le même jeu de données donne toujours le même résultat. L'IA, elle, sert
   à commenter — pas à calculer.
   ══════════════════════════════════════════════════════════════════════ */

const LIENS_JOURS     = 90;  // fenêtre minimale
const LIENS_JOURS_MAX = 365; // on ne remonte jamais plus loin qu'un an
// LIENS_MIN_JOURS, LIENS_R_MIN et LIENS_FDR vivent dans src/stats.js, avec le
// calcul qu'ils règlent — et avec les tests qui vérifient qu'ils font ce
// qu'on croit.

// ─── LES VARIABLES ───────────────────────────────────────────────────────────
// Tout ce que l'application sait d'une journée, ramené à un nombre par jour.
// Une variable n'entre dans le jeu que si elle est mesurée assez souvent ET
// si elle varie : une mesure constante ne peut rien expliquer.
//
// CHAQUE MESURE PORTE SON MONDE, et ce n'est pas décoratif :
//
//   corps     — ce que la montre mesure pendant que Nour dort ou marche.
//               Il ne le décide pas.
//   ressenti  — les cinq notes du soir. Il les donne, il ne les fabrique pas.
//   conduite  — ce qu'il DÉCIDE de faire : cocher une habitude, travailler,
//               faire du sport, tenir sa série. Les scores en font partie :
//               ce sont des sommes de conduites.
//   argent    — les dépenses.
//
// Un lien qui TRAVERSE deux mondes apprend quelque chose : « quand je prie le
// fajr à l'heure, je dors mieux » relie une décision à une mesure. Un lien
// à l'intérieur du monde « conduite » n'apprend presque jamais rien : les
// jours où on est lancé, on coche tout. C'est ce que `monde` permet de
// distinguer — voir trouverLiens dans stats.js.
function variablesQuotidiennes({ habits, completions, journal, workSess, finance, health, body, streaks, sportLog, score, jours }) {
  const out = [];
  // Ce qui a été écarté, et pourquoi. Sans ça, une mesure qui n'a pas assez de
  // jours disparaît en silence : la page répond « aucun lien » à une question
  // qu'elle n'a jamais pu poser. Nour demande « est-ce que mon sommeil joue
  // sur mon humeur » ; il doit lire « sommeil : 6 jours sur 25 », pas rien.
  const manquent = [];
  const suivi = (d) => {
    const c = completions?.[d];
    return (c && Object.values(c).some(Boolean)) || !!journal?.[d];
  };
  const ajoute = (id, label, unite, fmt, vals, extra = {}) => {
    const n = Object.keys(vals).length;
    // Montre débranchée : ces mesures ne se rempliront plus, donc les
    // annoncer « pas encore assez de jours » serait une promesse fausse.
    if (n < LIENS_MIN_JOURS && extra.monde === "corps" && !MONTRE_FIABLE) return;
    if (n < LIENS_MIN_JOURS) { manquent.push({ id, label, n, pourquoi: "jours" }); return; }
    const arr = Object.values(vals);
    const niveaux = new Set(arr);
    if (niveaux.size < 2) { manquent.push({ id, label, n, pourquoi: "fixe" }); return; }
    // Une habitude vaut 0 ou 1 : c'est une variable parfaitement valable (la
    // corrélation revient à comparer les deux groupes), à condition que les
    // deux cas existent vraiment. Une habitude cochée trois fois sur soixante
    // jours ne porte aucune information, elle porte trois anecdotes.
    if (niveaux.size === 2) {
      const [a0] = [...niveaux];
      const k = arr.filter(v => v === a0).length;
      const rare = Math.min(k, n - k);
      if (rare < 8) { manquent.push({ id, label, n, pourquoi: "rare" }); return; }
    }
    out.push({ id, label, unite, fmt, vals, binaire: niveaux.size === 2 && [...niveaux].every(v => v === 0 || v === 1),
               monde: extra.monde || "conduite",
               // Dans quel SENS cette mesure s'améliore. Sans ça, la carte
               // proposait « 14 jours où tu pousses Heure de coucher au-dessus
               // de 2 h 38 » — c'est-à-dire l'expérience inverse de ce que le
               // lien venait de montrer. Un conseil à l'envers est pire
               // qu'une absence de conseil.
               sens: extra.sens == null ? 1 : extra.sens,
               famille: extra.famille || id, contient: extra.contient || [] });
  };

  const parJour = (fn, filtre = () => true) => {
    const v = {};
    for (const d of jours) { if (!filtre(d)) continue; const x = fn(d); if (x != null && isFinite(x)) v[d] = x; }
    return v;
  };

  const n1 = (x) => Math.round(x * 10) / 10;
  const hhmm = (x) => `${Math.floor(x)} h ${String(Math.round((x % 1) * 60)).padStart(2, "0")}`;

  // Score global et par domaine.
  //
  // Tous les scores portent la MÊME famille, donc aucun n'est croisé avec un
  // autre : corréler une somme avec un de ses termes ne dit rien.
  //
  // Et SURTOUT : plus bas, chaque habitude déclare `contient` TOUS les scores,
  // pas seulement celui de son domaine. C'est la remarque de Nour, mot pour
  // mot : « si je coche NO D, mon score de la catégorie au-dessus augmente,
  // ça paraît logique ». C'était déjà exclu pour le domaine de l'habitude,
  // ça ne l'était pas pour les quatre autres — or ils montent ensemble les
  // bons jours, donc la machine « trouvait » « Score Health ↑ va avec
  // 10 pompes », qui n'est rien d'autre que « ce jour-là j'étais lancé ».
  // Le score garde en revanche le droit d'être croisé avec le corps, le
  // ressenti et l'argent — là, il y a quelque chose à apprendre.
  const domaines = Object.keys(CATS);
  const tousScores = ["score", ...domaines.map(c => "score_" + c)];
  ajoute("score", "Score du jour", "%", v => `${Math.round(v)} %`,
    parJour(d => score(d).pct, suivi), { famille: "score" });
  for (const cat of domaines) {
    ajoute("score_" + cat, `Score ${cat}`, "%", v => `${Math.round(v)} %`,
      parJour(d => {
        const comp = completions?.[d] || {};
        const app = habits.filter(h => h.cat === cat && countsOn(h, d, completions));
        if (!app.length) return null;
        const t = app.reduce((s, h) => s + (h.nn ? 2 : 1), 0);
        const f = app.reduce((s, h) => s + (comp[h.id] ? (h.nn ? 2 : 1) : 0), 0);
        return t ? (f / t) * 100 : null;
      }, suivi), { famille: "score" });
  }

  // Les cinq notes du soir.
  for (const c of CHECKIN) {
    ajoute("ck_" + c.id, c.l, "/10", v => `${n1(v)} /10`,
      parJour(d => { const x = journal?.[d]?.checkin?.[c.id]; return x == null ? null : Number(x); }),
      { famille: "checkin", monde: "ressenti", sens: c.pos ? 1 : -1 });
  }

  // La montre. Sommeil et temps éveillé sont mécaniquement liés : on les
  // marque de la même famille pour ne pas « découvrir » qu'ils vont ensemble.
  const H = health || {};
  // Sommeil, coucher et réveil passent par les accesseurs communs : ils
  // lisent la montre ET les 48 nuits saisies à la main jusqu'en septembre.
  // Sans eux, la première question de Nour — « mon sommeil joue-t-il sur mon
  // humeur » — restait sans réponse alors que les données étaient là.
  const B = body || {};
  ajoute("sommeil", "Sommeil", "h", hhmm, parJour(d => sommeilH(d, H, B)), { famille: "nuit", monde: "corps" });
  ajoute("eveil", "Éveil nocturne", "min", v => `${Math.round(v)} min`, parJour(d => H[d]?.awakeMin ?? null), { famille: "nuit", monde: "corps", sens: -1 });
  ajoute("lever", "Heure de réveil", "h", hhmm, parJour(d => leverH(d, H, B)), { famille: "nuit", monde: "corps", sens: 0 });
  ajoute("coucher", "Heure de coucher", "h", fmtCoucher, parJour(d => coucherH(d, H, B)), { famille: "nuit", monde: "corps", sens: -1 });
  ajoute("pas", "Pas", "pas", v => `${Math.round(v).toLocaleString("fr-FR")} pas`, parJour(d => H[d]?.steps ?? null), { monde: "corps" });
  ajoute("kcal", "Énergie active", "kcal", v => `${Math.round(v)} kcal`, parJour(d => H[d]?.activeKcal ?? null), { monde: "corps" });
  ajoute("exo", "Minutes d'exercice", "min", v => `${Math.round(v)} min`, parJour(d => H[d]?.exerciseMin ?? null), { monde: "corps" });
  ajoute("fcrepos", "FC au repos", "bpm", v => `${Math.round(v)} bpm`, parJour(d => H[d]?.restingHr ?? null), { monde: "corps", sens: -1 });
  ajoute("hrv", "Variabilité cardiaque", "ms", v => `${Math.round(v)} ms`, parJour(d => H[d]?.hrv ?? null), { monde: "corps" });
  ajoute("resp", "Fréquence respiratoire", "/min", v => `${n1(v)} /min`, parJour(d => H[d]?.respRate ?? null), { monde: "corps", sens: 0 });
  ajoute("spo2", "Oxygène du sang", "%", v => `${n1(v)} %`, parJour(d => H[d]?.spo2 ?? null), { monde: "corps" });

  // Travail profond : zéro est une vraie valeur un jour suivi.
  const wByDay = {};
  for (const s of workSess || []) wByDay[s.date] = (wByDay[s.date] || 0) + (s.duration || 0);
  ajoute("deep", "Travail profond", "min", v => `${Math.round(v)} min`, parJour(d => wByDay[d] || 0, suivi));

  // Sport : minutes déclarées.
  const spByDay = {};
  for (const s of sportLog || []) spByDay[s.date] = (spByDay[s.date] || 0) + (Number(s.duration) || 0);
  ajoute("sport", "Sport (déclaré)", "min", v => `${Math.round(v)} min`, parJour(d => spByDay[d] || 0, suivi));

  // Dépenses : zéro seulement entre la première et la dernière transaction,
  // sinon on inventerait des journées à 0 € avant même d'avoir commencé.
  const fin = (finance || []).filter(t => t.type === "expense" && t.date);
  if (fin.length) {
    const dates = fin.map(t => t.date).sort();
    const a = dates[0], b = dates[dates.length - 1];
    const parDate = {};
    for (const t of fin) parDate[t.date] = (parDate[t.date] || 0) + (Number(t.amount) || 0);
    ajoute("depenses", "Dépenses", "€", v => `${Math.round(v)} €`,
      parJour(d => (d >= a && d <= b) ? (parDate[d] || 0) : null), { monde: "argent", sens: -1 });
  }

  // La série d'abstinence — c'est-à-dire, dit par Nour : la masturbation,
  // et le porno qui va avec. L'étiquette reste « Abstinence » à l'écran :
  // ces cartes s'affichent sur l'accueil et il n'y a aucune raison de les
  // rendre illisibles pour qui regarderait par-dessus son épaule. Le sens
  // exact est dans PROFIL_NOUR, donc l'IA le sait, elle.
  ajoute("abstinence", "Abstinence (jours)", "j", v => `${Math.round(v)} j`,
    parJour(d => abstinenceAu(streaks, d)));

  // Les habitudes, une par une, mais seulement celles assez présentes pour
  // dire quelque chose. Une habitude est 0 ou 1 : la corrélation d'une
  // binaire avec une continue reste parfaitement lisible (c'est exactement
  // la différence de moyennes entre les deux groupes).
  const candidates = habits
    .map(h => {
      const vals = parJour(d => countsOn(h, d, completions) ? ((completions?.[d] || {})[h.id] ? 1 : 0) : null, suivi);
      return { h, vals, n: Object.keys(vals).length };
    })
    .filter(x => x.n >= 30 && new Set(Object.values(x.vals)).size === 2)
    .sort((a, b) => b.n - a.n)
    .slice(0, 12);
  for (const { h, vals } of candidates) {
    ajoute("hab_" + h.id, h.label, "", v => (v >= 0.5 ? "fait" : "pas fait"), vals,
      { famille: "hab_" + h.id, contient: tousScores });
  }

  return { vars: out, manquent };
}

// ─── LE NUAGE DE POINTS ──────────────────────────────────────────────────────
const NuagePoints = ({ xs, ys, labelX, labelY }) => {
  const u = useId().replace(/:/g, "");
  const W = 320, Hh = 200, P = 34;
  const xmin = Math.min(...xs), xmax = Math.max(...xs);
  const ymin = Math.min(...ys), ymax = Math.max(...ys);
  const sx = v => P + ((v - xmin) / (xmax - xmin || 1)) * (W - P - 8);
  const sy = v => (Hh - 24) - ((v - ymin) / (ymax - ymin || 1)) * (Hh - 24 - 8);
  const mx = moy(xs), my = moy(ys);
  let num = 0, den = 0;
  for (let i = 0; i < xs.length; i++) { num += (xs[i] - mx) * (ys[i] - my); den += (xs[i] - mx) ** 2; }
  const b = den ? num / den : 0, a = my - b * mx;
  // Les points identiques se superposent : on les compte pour grossir le
  // disque, sinon trente jours à « 6/10 » ressemblent à un seul jour.
  const paquets = new Map();
  for (let i = 0; i < xs.length; i++) {
    const k = `${Math.round(sx(xs[i]))},${Math.round(sy(ys[i]))}`;
    paquets.set(k, (paquets.get(k) || 0) + 1);
  }
  return (
    <div className="nuage">
      <svg viewBox={`0 0 ${W} ${Hh}`} style={{width:"100%",height:"auto",display:"block"}}>
        <line x1={P} y1={Hh - 24} x2={W - 6} y2={Hh - 24} stroke={C.border2} strokeWidth="1"/>
        <line x1={P} y1="6" x2={P} y2={Hh - 24} stroke={C.border2} strokeWidth="1"/>
        <line x1={sx(xmin)} y1={sy(a + b * xmin)} x2={sx(xmax)} y2={sy(a + b * xmax)}
              stroke={C.text3} strokeWidth="1.3" strokeDasharray="5 4"/>
        {[...paquets.entries()].map(([k, c]) => {
          const [px, py] = k.split(",").map(Number);
          return <circle key={k} cx={px} cy={py} r={3 + Math.min(3, (c - 1) * 1.2)}
                         fill={`rgba(${GOLD_RGB},${Math.min(0.95, 0.5 + c * 0.12)})`}/>;
        })}
        <text x={P} y={Hh - 9} fill={C.text4} fontSize="9" fontFamily={FONT}>{Math.round(xmin * 10) / 10}</text>
        <text x={W - 6} y={Hh - 9} fill={C.text4} fontSize="9" fontFamily={FONT} textAnchor="end">{Math.round(xmax * 10) / 10}</text>
        <text x={P - 5} y="11" fill={C.text4} fontSize="9" fontFamily={FONT} textAnchor="end">{Math.round(ymax * 10) / 10}</text>
        <text x={P - 5} y={Hh - 26} fill={C.text4} fontSize="9" fontFamily={FONT} textAnchor="end">{Math.round(ymin * 10) / 10}</text>
      </svg>
      <div className="nuage-leg">
        <span>horizontal : {labelX}</span><span>vertical : {labelY}</span>
        <span>— — tendance</span>
      </div>
      <span hidden id={`n${u}`}/>
    </div>
  );
};

// ─── UNE CARTE ───────────────────────────────────────────────────────────────
// Un coefficient dit à la française : « +0,42 », pas « 0.42 ». Et toujours
// deux décimales : « +0,3 » à côté de « +0,44 » se lit comme une autre
// précision, alors que c'est le même calcul.
const rr = (x) => (x > 0 ? "+" : x < 0 ? "\u2212" : "") + Math.abs(x).toFixed(2).replace(".", ",");

const CarteLien = ({ l }) => {
  const [voir, setVoir] = useState(false);
  // De quel côté de la médiane envoyer Nour ? Trois règles, dans cet ordre :
  //   1. si la mesure sait dans quel sens elle s'améliore, on suit ce sens
  //      (se coucher plus TÔT, pas plus tard) ;
  //   2. sinon, on vise le côté qui tire l'autre mesure vers son mieux à elle
  //      (se lever plus tôt parce que le score monte) ;
  //   3. sinon seulement, le côté haut, faute de mieux.
  const viser = l.X.sens ? l.X.sens
              : l.Y.sens ? Math.sign(l.r) * l.Y.sens
              : 1;
  // Une habitude vaut 0 ou 1 : « 10 abdos valait en moyenne pas fait » ne
  // veut rien dire. Côté Y on passe donc en pourcentage de jours faits, et
  // côté X on dit « les jours où tu l'as faite » plutôt qu'un seuil. C'est la
  // même statistique, dite dans la langue de la mesure.
  const vY = (v) => l.Y.binaire ? `${Math.round(v * 100)} %` : l.Y.fmt(v);
  const hautLbl = l.X.binaire ? "fait" : `> ${l.X.fmt(l.med)}`;
  const basLbl  = l.X.binaire ? "pas fait" : `≤ ${l.X.fmt(l.med)}`;
  const plus = l.hautY >= l.basY;
  const pct = (a, b) => Math.max(6, Math.round((a / (Math.max(Math.abs(a), Math.abs(b)) || 1)) * 100));
  return (
    <Card className="lien">
      <div className="lien-tete">
        <div className="lien-titre">
          {l.X.binaire ? <>{l.X.label} fait</> : <>{l.X.label} ↑</>} va avec{" "}
          {l.Y.binaire
            ? <>{l.Y.label} {l.r > 0 ? "plus souvent fait" : "plus souvent manqué"}</>
            : <>{l.Y.label} {l.r > 0 ? "↑" : "↓"}</>}
        </div>
        <span className="lien-tag">{l.force >= 0.55 ? "forte" : l.force >= 0.42 ? "nette" : "modérée"}</span>
      </div>

      <div className="lien-phrase">
        {l.decale ? "Le lendemain des jours" : "Les jours"} où{" "}
        {l.X.binaire
          ? <>tu as fait <b>{l.X.label}</b></>
          : <><b>{l.X.label}</b> dépassait <b>{l.X.fmt(l.med)}</b></>}
        , {l.Y.binaire
          ? <><b>{l.Y.label}</b> était fait <b style={{color:C.gold}}>{vY(l.hautY)}</b> du temps, contre <b>{vY(l.basY)}</b></>
          : <><b>{l.Y.label}</b> valait en moyenne <b style={{color:C.gold}}>{vY(l.hautY)}</b>, contre <b>{vY(l.basY)}</b></>}
        {" "}les autres jours ({l.hautN} j vs {l.basN} j).
      </div>

      <div className="lien-barres">
        <div>
          <span>{l.X.label} {hautLbl} · {l.hautN} j</span>
          <b>{vY(l.hautY)}</b>
          <i style={{width:`${plus ? 100 : pct(l.hautY, l.basY)}%`}}/>
        </div>
        <div>
          <span>{l.X.label} {basLbl} · {l.basN} j</span>
          <b>{vY(l.basY)}</b>
          <i style={{width:`${plus ? pct(l.basY, l.hautY) : 100}%`}}/>
        </div>
      </div>

      <div className="lien-exp">
        <b>À tester :</b> 14 jours où tu {l.X.binaire
          ? <>tiens <b>{l.X.label}</b> tous les jours</>
          : viser > 0
            ? <>pousses <b>{l.X.label}</b> au-dessus de {l.X.fmt(l.med)}</>
            : <>tiens <b>{l.X.label}</b> en dessous de {l.X.fmt(l.med)}</>}, puis compare{" "}
        <b>{l.Y.label}</b> aux 14 jours d'avant.
      </div>

      <ul className="lien-notes">
        {l.decale
          ? <li>Lien décalé : c'est la valeur de la veille, comparée à celle du lendemain. Le sens est donc moins ambigu — mais un facteur commun reste possible.</li>
          : <li>Même jour : le sens peut être l'inverse ({l.Y.label} pourrait tirer {l.X.label}).</li>}
        <li>Tient sans le jour le plus extrême (r {rr(l.r2)}) et sans la tendance du temps (r {rr(l.r3)}).</li>
        {/* L'effet « bonne journée » est la première chose à savoir d'un lien :
            si le lien s'évapore dès qu'on retire la qualité globale du jour,
            il ne disait rien de plus que « ce jour-là j'étais lancé ». */}
        {l.rp != null && (
          Math.abs(l.rp) >= 0.18 && Math.sign(l.rp) === Math.sign(l.r)
            ? <li>Tient encore quand on retire la qualité générale de la journée
                (r {rr(l.rp)}) : ce n'est pas seulement « j'étais lancé ce jour-là ».</li>
            : <li>En revanche il s'efface quand on retire la qualité générale de la
                journée (r {rr(l.rp)}) : les deux montent surtout les bons jours,
                pas forcément l'un à cause de l'autre.</li>
        )}
      </ul>

      <button className="lien-plus" onClick={() => setVoir(v => !v)}>
        <Icon name={voir ? "chevD" : "chevR"} size={12}/>
        {voir ? "Masquer" : `Voir les ${l.n} jours`} · r = {rr(l.r)}
      </button>
      {voir && <NuagePoints xs={l.xs} ys={l.ys} labelX={l.X.label} labelY={l.Y.label}/>}
    </Card>
  );
};

// ─── LE RÉCAP : UNE SEMAINE, UN MOIS ───────────────────────────────
// « Tous les combien de temps ? » — la question de Nour, et la réponse est :
// il n'y a rien à déclencher. Le récap est RECALCULÉ à l'ouverture, comme le
// jardin. Rien n'est stocké, donc rien à migrer, rien à réparer si la règle
// change, et surtout aucun « instantané » qui se désynchronise dès qu'on
// corrige une journée passée. Une semaine de novembre consultée en mars sera
// la vraie semaine de novembre, pas ce qu'on en avait cru en novembre.
//
// TOUT EST EN MOYENNE PAR JOUR, jamais en total — sauf les comptages, qui
// sont marqués comme tels. La semaine en cours a trois jours, celle d'avant
// en a sept : comparer des totaux ferait reculer toutes les mesures du
// lundi au samedi, chaque semaine, mécaniquement.

// Les jours d'une semaine lundi→dimanche contenant `dk`.
const semaineDe = (dk) => {
  const lundi = addDays(dk, -dowMon(dk));
  return Array.from({ length: 7 }, (_, i) => addDays(lundi, i));
};
// Le lundi de la semaine d'un jour : c'est la clé sous laquelle vit une
// semaine dans le document `semaines`.
const lundiDe = (dk) => addDays(dk, -dowMon(dk));

// Les jours du mois calendaire contenant `dk`.
const moisDe = (dk) => {
  const d = parseDate(dk);
  return monthRange(d.getFullYear(), d.getMonth());
};

// Une mesure du récap : son identité, son monde, et le `sens` qui dit si
// monter est un progrès. Voir comparerPeriodes dans stats.js.
function mesuresPeriode({ jours, habits, completions, journal, workSess, sportLog, finance, health, body, streaks, score }) {
  const out = [];
  const suivi = (d) => {
    const c = completions?.[d];
    return (c && Object.values(c).some(Boolean)) || !!journal?.[d];
  };
  const jSuivis = jours.filter(suivi);
  const H = health || {}, B = body || {};

  const n1   = (x) => Math.round(x * 10) / 10;
  const hhmm = (x) => `${Math.floor(x)} h ${String(Math.round((x % 1) * 60)).padStart(2, "0")}`;

  // `src` par défaut : les jours SUIVIS. Une journée où Nour n'a pas ouvert
  // l'application n'est pas une journée à zéro, c'est une journée sans
  // mesure — la même règle que le jardin.
  const add = (id, label, monde, sens, fmt, fn, src = jSuivis, extra = {}) => {
    const v = src.map(fn).filter(x => x != null && isFinite(x));
    if (!v.length) return;
    out.push({ id, label, monde, sens, fmt, val: moy(v), n: v.length, ...extra });
  };
  // Un comptage : il vaut pour la période entière, pas par jour. On garde
  // `n` égal au nombre de jours écoulés pour que la comparaison reste
  // possible, et on le marque pour que l'écran le dise.
  const compte = (id, label, monde, sens, val, suffixe = "j") => {
    out.push({ id, label, monde, sens, val, n: jours.length, estCompte: true,
               fmt: (x) => `${Math.round(x)}${suffixe ? " " + suffixe : ""}` });
  };

  // ── Repères de la période ────────────────────────────────────────────────
  compte("suivis", "Jours suivis", "repere", 1, jSuivis.length);
  compte("bons",   "Jours ≥ 70 %", "repere", 1, jSuivis.filter(d => score(d).pct >= 70).length);

  // ── Ce qu'il décide ──────────────────────────────────────────────────────
  add("score", "Score du jour", "conduite", 1, v => `${Math.round(v)} %`, d => score(d).pct);
  for (const cat of Object.keys(CATS)) {
    add("score_" + cat, `Score ${cat}`, "conduite", 1, v => `${Math.round(v)} %`, d => {
      const comp = completions?.[d] || {};
      const app = habits.filter(h => h.cat === cat && countsOn(h, d, completions));
      if (!app.length) return null;
      const t = app.reduce((a, h) => a + (h.nn ? 2 : 1), 0);
      const f = app.reduce((a, h) => a + (comp[h.id] ? (h.nn ? 2 : 1) : 0), 0);
      return t ? (f / t) * 100 : null;
    });
  }
  const wByDay = {};
  for (const w of workSess || []) wByDay[w.date] = (wByDay[w.date] || 0) + (w.duration || 0);
  add("deep", "Travail profond", "conduite", 1, v => `${Math.round(v)} min/j`, d => wByDay[d] || 0);
  const spByDay = {};
  for (const w of sportLog || []) spByDay[w.date] = (spByDay[w.date] || 0) + (Number(w.duration) || 0);
  add("sport", "Sport", "conduite", 1, v => `${Math.round(v)} min/j`, d => spByDay[d] || 0);

  // L'abstinence : la série au dernier jour de la période, et les ruptures
  // tombées dedans. Une rupture de moins est un progrès, d'où le sens −1.
  const dernier = jours[jours.length - 1];
  const ab = serieAbstinence(streaks, dernier);
  if (ab) {
    out.push({ id: "abstinence", label: "Série d'abstinence", monde: "conduite", sens: 1,
               val: ab.actuelle, n: jours.length, fmt: (x) => `${Math.round(x)} j`,
               estCompte: true, note: "au dernier jour de la période" });
    compte("chutes", "Ruptures", "conduite", -1,
           (ab.chutes || []).filter(c => c >= jours[0] && c <= dernier).length, "");
  }

  // ── Ce qu'il ressent ─────────────────────────────────────────────────────
  for (const c of CHECKIN) {
    add("ck_" + c.id, c.l, "ressenti", c.pos ? 1 : -1, v => `${n1(v)} /10`,
        d => { const x = journal?.[d]?.checkin?.[c.id]; return x == null ? null : Number(x); }, jours);
  }

  // ── Ce que mesure la montre ──────────────────────────────────────────────
  add("sommeil", "Sommeil", "corps", 1, hhmm, d => sommeilH(d, H, B), jours);
  add("eveil", "Éveil nocturne", "corps", -1, v => `${Math.round(v)} min`, d => H[d]?.awakeMin ?? null, jours);
  add("lever", "Heure de réveil", "corps", 0, hhmm, d => leverH(d, H, B), jours);
  // Se coucher plus tôt est un progrès, et l'échelle part de 18 h : plus
  // petit est donc mieux.
  add("coucher", "Heure de coucher", "corps", -1, fmtCoucher, d => coucherH(d, H, B), jours);
  add("pas", "Pas", "corps", 1, v => `${Math.round(v).toLocaleString("fr-FR")} /j`, d => H[d]?.steps ?? null, jours);
  add("kcal", "Énergie active", "corps", 1, v => `${Math.round(v)} kcal/j`, d => H[d]?.activeKcal ?? null, jours);
  add("exo", "Minutes d'exercice", "corps", 1, v => `${Math.round(v)} min/j`, d => H[d]?.exerciseMin ?? null, jours);
  add("fcrepos", "FC au repos", "corps", -1, v => `${Math.round(v)} bpm`, d => H[d]?.restingHr ?? null, jours);
  add("hrv", "Variabilité cardiaque", "corps", 1, v => `${Math.round(v)} ms`, d => H[d]?.hrv ?? null, jours);
  add("resp", "Fréquence respiratoire", "corps", 0, v => `${n1(v)} /min`, d => H[d]?.respRate ?? null, jours);
  add("spo2", "Oxygène du sang", "corps", 1, v => `${n1(v)} %`, d => H[d]?.spo2 ?? null, jours);

  // ── L'argent ─────────────────────────────────────────────────────────────
  const dep = {};
  for (const t of finance || []) if (t.type === "expense" && t.date) dep[t.date] = (dep[t.date] || 0) + (Number(t.amount) || 0);
  const aDesDepenses = jours.some(d => dep[d] != null);
  if (aDesDepenses) add("depenses", "Dépenses", "argent", -1,
    v => `${v >= 10 ? Math.round(v) : Math.round(v * 10) / 10} €/j`.replace(".", ","),
    d => dep[d] || 0, jours);

  return out;
}

const MONDES_RECAP = [
  ["repere",   "La période"],
  ["conduite", "Ce que je fais"],
  ["ressenti", "Ce que je ressens"],
  ["corps",    "Le corps"],
  ["argent",   "Argent"],
];

// Une flèche, un écart, une couleur. L'or dit « mieux », le rouge « moins
// bien », et le gris « ça a bougé mais je ne juge pas » (l'heure de réveil).
const DeltaRecap = ({ l }) => {
  if (!l.comparable) {
    return <span className="rec-delta rec-delta-nc" title={
      l.avantVal == null ? "rien à comparer sur la période précédente"
                         : `moins de ${RECAP_MIN_JOURS} jours mesurés d'un côté`}>—</span>;
  }
  if (l.delta === 0) return <span className="rec-delta rec-delta-nc">=</span>;
  const cls = l.mieux === true ? "rec-delta-haut" : l.mieux === false ? "rec-delta-bas" : "rec-delta-nc";
  const signe = l.delta > 0 ? "↗" : "↘";
  // Trois façons de dire l'écart, et le pourcentage n'est la bonne que dans
  // un cas sur trois :
  //   — un comptage (jours suivis, ruptures) se dit en clair : « 1 j de plus »
  //     veut dire quelque chose, « +9 % » sur douze jours, non ;
  //   — partir de zéro n'a pas de pourcentage, et « +1461 % » sur des
  //     dépenses de 0,47 €/j est un chiffre juste et illisible ;
  //   — au-delà du triple, « ×4 » se lit, « +300 % » se calcule.
  const ecart = (l.estCompte || l.depuisZero)
    ? l.fmt(Math.abs(l.delta))
    : Math.abs(l.rel) >= 3
      ? `\u00d7${Math.round((Math.abs(l.val) / Math.abs(l.avantVal)) * 10) / 10}`.replace(".", ",")
      : `${Math.abs(Math.round(l.rel * 100))} %`;
  return <span className={`rec-delta ${cls}`}>{signe} {ecart}</span>;
};

// La période affichée, calculée à UN SEUL endroit. Le récap, les soirs, les
// tâches et les conseils doivent tous parler de la MÊME semaine : deux
// calculs séparés, ce sont deux semaines différentes sur une même page, et
// plus personne ne sait laquelle il est en train de lire.
// L'ancre est le JOUR ACTIF, pas la date du calendrier — comme partout
// ailleurs. C'est sur le jour actif que les habitudes sont cochées ; si Nour
// a pris du retard, « cette semaine » au calendrier serait vide.
function periodeDe(echelle, recul, ancre) {
  const decale = (dk, n) => echelle === "semaine"
    ? addDays(dk, n * 7)
    : (() => { const d = parseDate(dk); d.setDate(1); d.setMonth(d.getMonth() + n); return d.toISOString().split("T")[0]; })();
  const bornes = (dk) => (echelle === "semaine" ? semaineDe : moisDe)(dk);

  const refA = decale(ancre, -recul);
  const jours = bornes(refA);
  const joursAvant = bornes(decale(refA, -1));

  // La période en cours n'est pas finie : on ne compte que les jours écoulés.
  // Sinon la semaine commence chaque lundi par un effondrement.
  const fin = jours.filter(d => d <= ancre);
  const enCours = fin.length > 0 && fin.length < jours.length;
  const ecoules = fin.length ? fin : jours;
  return { jours, ecoules, joursAvant, enCours };
}

function RecapSection({ habits, completions, journal, workSess, sportLog, finance, health, body, streaks, score, activeDayKey,
                        echelle, setEchelle, recul, setRecul, conseils }) {
  const [toutVoir, setToutVoir] = useState(false);
  const ancre = activeDayKey || todayStr();

  const R = useMemo(() => {
    const { jours, ecoules, joursAvant, enCours } = periodeDe(echelle, recul, ancre);
    const arg = { habits, completions, journal, workSess, sportLog, finance, health, body, streaks, score };
    const a = mesuresPeriode({ ...arg, jours: ecoules });
    const b = mesuresPeriode({ ...arg, jours: joursAvant });
    return { ...comparerPeriodes(a, b), jours, ecoules, joursAvant, enCours,
             vide: ecoules.length === 0 };
  }, [echelle, recul, ancre, habits, completions, journal, workSess, sportLog, finance, health, body, streaks, score]);

  const titre = (() => {
    const d = R.ecoules[0] || R.jours[0];
    if (echelle === "mois") {
      const t = parseDate(d).toLocaleDateString("fr-FR", { month: "long", year: "numeric" });
      return t.charAt(0).toUpperCase() + t.slice(1);
    }
    return `Semaine du ${fmtShort(R.jours[0])} au ${fmtShort(R.jours[6])}`;
  })();

  const suivis = R.lignes.find(l => l.id === "suivis");
  const parMonde = MONDES_RECAP
    .map(([m, lab]) => [lab, R.lignes.filter(l => l.monde === m)])
    .filter(([, l]) => l.length);
  const bouge = R.hausses.length + R.baisses.length;

  // Le verdict : la moyenne des jours suivis de la periode. C'est la mesure
  // que Nour lit deja partout ailleurs, donc la seule qui ne demande aucune
  // explication. En dessous de trois jours mesures on ne tranche pas.
  const verdict = useMemo(() => {
    const suivisN = R.ecoules.filter(d => {
      const c = completions?.[d];
      return (c && Object.values(c).some(Boolean)) || !!journal?.[d];
    });
    if (suivisN.length < 3) return null;
    const moyenne = suivisN.reduce((a, d) => a + score(d).pct, 0) / suivisN.length;
    if (moyenne >= 75) return { mot:"Ça tient", ton:"bon" };
    if (moyenne >= 50) return { mot:"En chemin", ton:"moyen" };
    return { mot:"Ça décroche", ton:"bas" };
  }, [R.ecoules, completions, journal, score]);

  return (
    <div>
      <div className="sec-ent">
        <div>
          <h2 className="sec-h2">{echelle === "semaine" ? "Ta semaine" : "Ton mois"}</h2>
          <div className="sec-sous">Tout est recalculé à l'ouverture : il n'y a rien à lancer.</div>
        </div>
        {verdict && <span className={`verdict ${verdict.ton}`}>{verdict.mot}</span>}
      </div>

      <Card style={{marginTop:12}}>
        {/* Deux échelles, et deux seulement. La semaine pour corriger le tir,
            le mois pour voir une tendance : entre les deux il n'y a rien à
            apprendre, et au-delà c'est le moteur de liens qui prend le
            relais. */}
        <div className="seg" style={{marginBottom:12}}>
          <div className="seg-thumb" style={{
            left: `calc(3px + (100% - 6px) * ${echelle === "mois" ? 0.5 : 0})`,
            width: "calc((100% - 6px) / 2)",
          }}/>
          <button className={`seg-item ${echelle === "semaine" ? "on" : ""}`}
            onClick={() => { setEchelle("semaine"); setRecul(0); }}>Semaine</button>
          <button className={`seg-item ${echelle === "mois" ? "on" : ""}`}
            onClick={() => { setEchelle("mois"); setRecul(0); }}>Mois</button>
        </div>

        <div className="rec-nav">
          <button onClick={() => setRecul(r => r + 1)} aria-label="Période précédente">
            <Icon name="chevL" size={15}/>
          </button>
          <div>
            <b>{titre}</b>
            <span>
              {R.vide ? "aucun jour écoulé"
                : <>{suivis ? `${Math.round(suivis.val)} jour${suivis.val > 1 ? "s" : ""} suivi${suivis.val > 1 ? "s" : ""}` : ""}
                   {" sur "}{R.ecoules.length} {R.enCours ? "écoulés · en cours" : ""}</>}
            </span>
          </div>
          <button onClick={() => setRecul(r => Math.max(0, r - 1))} disabled={recul === 0}
            aria-label="Période suivante"><Icon name="chevR" size={15}/></button>
        </div>
      </Card>

      {/* LES CONSEILS, tout de suite après la période. C'est la réponse à
          « comment je vais » ; les mesures qui suivent sont la preuve. Leur
          ordre suit la hiérarchie de Nour, pas l'amplitude des écarts. */}
      <ConseilsSection conseils={conseils || []}/>

      {/* CE QUI A BOUGÉ, avant le tableau. Un tableau de vingt lignes ne se
          lit pas : ce qu'on veut savoir en l'ouvrant, c'est où regarder. */}
      {bouge > 0 ? (
        <Card style={{marginTop:12}}>
          <div className="rec-cols">
            <div>
              <div className="rec-col-titre rec-mieux">Ce qui a progressé</div>
              {R.hausses.length
                ? R.hausses.slice(0, 5).map(l => <LigneRecap key={l.id} l={l}/>)
                : <div className="rec-rien">Rien de net cette fois.</div>}
            </div>
            <div>
              <div className="rec-col-titre rec-moins">Ce qui a reculé</div>
              {R.baisses.length
                ? R.baisses.slice(0, 5).map(l => <LigneRecap key={l.id} l={l}/>)
                : <div className="rec-rien">Rien n'a reculé.</div>}
            </div>
          </div>
          <div className="rec-pied">
            Comparé {echelle === "semaine" ? "à la semaine" : "au mois"} d'avant
            ({fmtShort(R.joursAvant[0])} – {fmtShort(R.joursAvant[R.joursAvant.length - 1])}).
            Tout est en moyenne par jour, sauf les comptages : une période en cours
            serait sinon toujours perdante.
          </div>
        </Card>
      ) : (
        <Card style={{marginTop:12}}>
          <div style={{fontSize:12.5,color:C.text3,lineHeight:1.55}}>
            Rien à comparer pour l'instant : il faut au moins {RECAP_MIN_JOURS} jours
            mesurés de chaque côté. Le tableau ci-dessous montre quand même ce que
            vaut la période.
          </div>
        </Card>
      )}

      {/* LE TABLEAU, replié. Il est là pour vérifier, pas pour être lu. */}
      <Card style={{marginTop:12}}>
        <button className="lien-plus" onClick={() => setToutVoir(v => !v)}>
          <Icon name={toutVoir ? "chevD" : "chevR"} size={12}/>
          {toutVoir ? "Masquer le détail" : `Voir les ${R.lignes.length} mesures`}
        </button>
        {toutVoir && parMonde.map(([lab, lignes]) => (
          <div key={lab} className="rec-groupe">
            <div className="rec-groupe-titre">{lab}</div>
            {lignes.map(l => (
              <div key={l.id} className="rec-ligne">
                <span className="rec-nom">
                  {l.label}
                  {!l.estCompte && l.n < RECAP_MIN_JOURS && <i> · {l.n} j seulement</i>}
                </span>
                <b>{l.fmt(l.val)}</b>
                <span className="rec-avant">{l.avantVal != null ? l.fmt(l.avantVal) : "—"}</span>
                <DeltaRecap l={l}/>
              </div>
            ))}
          </div>
        ))}
      </Card>
    </div>
  );
}

const LigneRecap = ({ l }) => (
  <div className="rec-mouv">
    <span>{l.label}</span>
    <b>{l.fmt(l.val)}</b>
    <i>avant {l.fmt(l.avantVal)}</i>
    <DeltaRecap l={l}/>
  </div>
);

// ─── CE QUI MANQUE ENCORE ────────────────────────────────────────
// Une mesure écartée disparaît sans un mot : la page répond « aucun lien »
// à une question qu'elle n'a jamais pu poser. Nour demande si son sommeil
// joue sur son humeur ; tant que la montre n'a envoyé que six nuits, il doit
// lire « sommeil : 6 jours sur 25 », et pas le silence.
const CeQuiManque = ({ manquent }) => {
  const l = (manquent || []).filter(m => m.pourquoi === "jours").sort((a, b) => b.n - a.n);
  if (!l.length) return null;
  return (
    <Card style={{marginTop:12}}>
      <div style={{fontSize:13,fontWeight:700,color:C.text,marginBottom:4}}>Ce qui manque encore</div>
      <div style={{fontSize:11.5,color:C.text4,lineHeight:1.5,marginBottom:9}}>
        Ces mesures existent mais n'ont pas encore {LIENS_MIN_JOURS} jours : elles ne
        sont croisées avec rien. C'est la seule raison pour laquelle une question
        peut rester sans réponse ici.
      </div>
      <div style={{display:"flex",flexWrap:"wrap",gap:6}}>
        {l.map(m => (
          <span key={m.id} style={{
            fontSize:11.5,fontWeight:600,padding:"4px 9px",borderRadius:R.pill,
            background:C.bg2,border:`1px solid ${C.border}`,color:C.text3,
          }}>{m.label} · <b style={{color:C.text2}}>{m.n}</b>/{LIENS_MIN_JOURS} j</span>
        ))}
      </div>
    </Card>
  );
};

// ─── CROISER DEUX MESURES, À LA MAIN ───────────────────────────────
// Le moteur au-dessus cherche à l'aveugle, donc il doit être sévère : huit
// cents croisements, une correction pour tests multiples, un seuil élevé — et
// au bout, six cartes. C'est la bonne manière de CHERCHER, et c'est aussi la
// raison pour laquelle il ne répond pas à « est-ce que mon sommeil joue sur
// mon humeur » : il ne montre un lien que s'il est assez net pour survivre
// à la pénalité des sept cent quatre-vingt-dix-neuf autres.
//
// Ici, Nour choisit les deux mesures. Il n'y a donc qu'UN test, et la pénalité
// pour tests multiples ne s'applique pas : elle n'existait que parce que la
// machine en avait fait huit cents. C'est le même calcul, honnête, mais posé
// sur une question et pas sur un balayage — et c'est exactement la différence
// entre explorer et vérifier une idée.
const MONDES_LBL = [
  ["conduite", "Ce que je fais"],
  ["ressenti", "Ce que je ressens le soir"],
  ["corps",    "Le corps"],
  ["argent",   "Argent"],
];

function Croisement({ vars, jours, controle }) {
  const [xid, setXid] = useState("");
  const [yid, setYid] = useState("");
  const [decale, setDecale] = useState(false);

  // La paire de départ est la question que Nour a posée lui-même : le sommeil
  // et l'humeur. Tant qu'elles n'ont pas assez de jours, on se rabat sur une
  // paire du même genre — jamais sur deux scores, qui est précisément le
  // croisement dont il a dit qu'il n'apprenait rien.
  const prem = (...choix) => {
    for (const c of choix) { const v = typeof c === "function" ? vars.find(c) : vars.find(x => x.id === c); if (v) return v.id; }
    return undefined;
  };
  const a = prem("sommeil", "ck_energy", v => v.monde === "corps", v => v.monde === "ressenti",
                 v => v.id.startsWith("hab_"), () => true);
  const b = prem(...["ck_mood", "ck_energy", "sommeil"].map(id => (v) => v.id === id && v.id !== a),
                 v => v.monde === "ressenti" && v.id !== a,
                 v => v.monde === "corps" && v.id !== a,
                 v => v.id.startsWith("hab_") && v.id !== a,
                 v => v.id !== a);

  const X = vars.find(v => v.id === xid) || vars.find(v => v.id === a);
  const Y = vars.find(v => v.id === yid) || vars.find(v => v.id === b);

  const res = useMemo(
    () => (X && Y && X.id !== Y.id)
      ? croiser(X, Y, jours, (d) => addDays(d, -1), { controle, decale })
      : null,
    [X, Y, jours, controle, decale]);

  if (vars.length < 2) return null;

  const liste = (exclu) => MONDES_LBL.map(([m, lab]) => {
    const l = vars.filter(v => v.monde === m && v.id !== exclu);
    return l.length
      ? <optgroup key={m} label={lab}>{l.map(v => <option key={v.id} value={v.id}>{v.label}</option>)}</optgroup>
      : null;
  });

  const verdict = !res ? null
    : !res.assez
      ? { t: "Pas assez de jours", on: false,
          d: `Il faut au moins ${CROISE_MIN_JOURS} jours où les deux mesures existent ; il y en a ${res.n}.` }
    : res.p < 0.01 ? { t: "Net", on: true,  d: "Les deux bougent ensemble, et ce n'est très probablement pas le hasard." }
    : res.p < 0.05 ? { t: "Visible", on: true, d: "Le lien se voit. Reste à savoir dans quel sens il va." }
    : res.p < 0.20 ? { t: "Une tendance", on: false, d: "Ça penche, mais pas assez pour s'y fier. Plus de jours trancheront." }
    : { t: "Rien de visible", on: false, d: "Sur ces jours, ces deux mesures ne bougent pas ensemble. C'est une réponse aussi." };

  // Nour peut choisir ici une paire que le moteur refuse de tester : une
  // habitude et un score qui la contient. On ne l'en empêche pas — c'est sa
  // question — mais on dit pourquoi la réponse est garantie d'avance.
  const arithmetique = !!X && !!Y &&
    ((X.famille === "score" && Y.id.startsWith("hab_")) ||
     (Y.famille === "score" && X.id.startsWith("hab_")));

  const fmtDe = (V) => (v) => V.binaire ? `${Math.round(v * 100)} % des jours` : V.fmt(v);
  const seuilDe = (V, med) => V.binaire ? "était fait" : `dépassait ${V.fmt(med)}`;

  return (
    <Card style={{marginTop:14}}>
      <div style={{fontSize:13,fontWeight:700,color:C.text,marginBottom:3}}>Croiser deux mesures</div>
      <div style={{fontSize:11.5,color:C.text4,lineHeight:1.5,marginBottom:11}}>
        Pose ta question toi-même. Comme il n'y a qu'un seul croisement à juger,
        la règle est moins sévère qu'au-dessus — et c'est légitime.
      </div>

      <div className="croix-choix">
        <select value={X?.id || ""} onChange={e => setXid(e.target.value)} style={{...fieldStyle, fontSize:13}}>
          {liste(Y?.id)}
        </select>
        <span className="croix-et">et</span>
        <select value={Y?.id || ""} onChange={e => setYid(e.target.value)} style={{...fieldStyle, fontSize:13}}>
          {liste(X?.id)}
        </select>
      </div>

      <div className="croix-quand">
        <button className={decale ? "" : "on"} onClick={() => setDecale(false)}>Le même jour</button>
        <button className={decale ? "on" : ""} onClick={() => setDecale(true)}>
          La veille → le lendemain
        </button>
      </div>

      {arithmetique && (
        <div style={{marginTop:12,padding:"9px 11px",borderRadius:R.sm,
                     background:"rgba(255,69,58,.08)",border:`1px solid rgba(255,69,58,.22)`,
                     fontSize:11.5,lineHeight:1.5,color:C.text2}}>
          Cette habitude est comptée <b>dans</b> ce score. Le lien est donc
          arithmétique : la cocher fait monter le score, forcément. C'est pour
          ça que le moteur au-dessus ne teste jamais cette paire.
        </div>
      )}

      {verdict && (
        <div className="croix-verdict">
          <b className={verdict.on ? "on" : ""}>{verdict.t}</b>
          <span>{verdict.d}</span>
        </div>
      )}

      {res?.assez && (
        <>
          {/* LES DEUX SENS DE LECTURE. C'est la même statistique vue des deux
              bouts, et la seconde formulation est celle que Nour a employée
              pour décrire ce qu'il voulait : « toutes les fois où j'avais noté
              mon humeur au-dessus de 8, j'avais dormi 7-8 h ». Le calcul ne
              sait pas distinguer les deux sens ; l'afficher dans les deux
              rend cette ambiguïté visible au lieu de la cacher. */}
          {res.sens1 && (
            <div className="croix-sens">
              <em>{decale ? "la veille → le lendemain" : "dans ce sens"}</em>
              {decale ? "Le lendemain des jours" : "Les jours"} où <b>{X.label}</b>{" "}
              {seuilDe(X, res.sens1.med)}, <b>{Y.label}</b> valait{" "}
              <b style={{color:C.gold}}>{fmtDe(Y)(res.sens1.hautY)}</b>, contre{" "}
              <b>{fmtDe(Y)(res.sens1.basY)}</b> les autres jours
              {" "}({res.sens1.hautN} j vs {res.sens1.basN} j).
              <div className="lien-barres">
                <div>
                  <span>{X.label} {X.binaire ? "fait" : `> ${X.fmt(res.sens1.med)}`} · {res.sens1.hautN} j</span>
                  <b>{fmtDe(Y)(res.sens1.hautY)}</b>
                  <i style={{width:`${res.sens1.hautY >= res.sens1.basY ? 100 : Math.max(6, Math.round(Math.abs(res.sens1.hautY / (Math.abs(res.sens1.basY) || 1)) * 100))}%`}}/>
                </div>
                <div>
                  <span>{X.label} {X.binaire ? "pas fait" : `≤ ${X.fmt(res.sens1.med)}`} · {res.sens1.basN} j</span>
                  <b>{fmtDe(Y)(res.sens1.basY)}</b>
                  <i style={{width:`${res.sens1.basY > res.sens1.hautY ? 100 : Math.max(6, Math.round(Math.abs(res.sens1.basY / (Math.abs(res.sens1.hautY) || 1)) * 100))}%`}}/>
                </div>
              </div>
            </div>
          )}

          {res.sens2 && !decale && (
            <div className="croix-sens">
              <em>et dans l'autre sens</em>
              Les jours où <b>{Y.label}</b> {seuilDe(Y, res.sens2.med)}, <b>{X.label}</b> valait{" "}
              <b style={{color:C.gold}}>{fmtDe(X)(res.sens2.hautY)}</b>, contre{" "}
              <b>{fmtDe(X)(res.sens2.basY)}</b> les autres jours
              {" "}({res.sens2.hautN} j vs {res.sens2.basN} j).
            </div>
          )}

          <ul className="lien-notes">
            <li>{res.n} jours où les deux mesures existent · r = {rr(res.r)} · p ≈{" "}
              {res.p < 0.001 ? "< 0,001" : (Math.round(res.p * 1000) / 1000).toString().replace(".", ",")}.</li>
            {res.rp != null && (
              Math.abs(res.rp) >= 0.18 && Math.sign(res.rp) === Math.sign(res.r)
                ? <li>Tient quand on retire la qualité générale de la journée (r {rr(res.rp)}).</li>
                : <li>S'efface quand on retire la qualité générale de la journée (r {rr(res.rp)}) :
                      les deux suivent surtout les bons jours.</li>
            )}
            <li>Sans la tendance du temps : r {rr(res.rT)}.</li>
            {!decale && <li>Même jour : le sens peut être l'inverse. Essaie
              « la veille → le lendemain » pour lever une partie du doute.</li>}
          </ul>

          {/* Deux mesures qui ne valent que 0 ou 1 donnent un nuage à quatre
              points dans les quatre coins : un dessin qui a l'air d'une
              information et n'en est pas une. Les deux barres au-dessus
              disent déjà tout ce qu'il y a à dire. */}
          {!(X.binaire && Y.binaire) &&
            <NuagePoints xs={res.xs} ys={res.ys} labelX={X.label} labelY={Y.label}/>}
        </>
      )}
    </Card>
  );
}

// ─── LA SECTION ──────────────────────────────────────────────────────────────
function LiensSection({ habits, completions, journal, workSess, finance, health, body, streaks, sportLog, score, activeDayKey }) {
  const [tout, setTout] = useState(false);

  const { liens, testes, nVars, span, suivis, vars, jours: fenetre, controle, manquent } = useMemo(() => {
    const fin = activeDayKey || todayStr();
    // La fenêtre s'adapte au lieu d'être figée à 90 jours. Sur les vraies
    // données, les trois derniers mois contenaient soixante-huit jours sans
    // une seule coche : une fenêtre fixe n'y trouvait rien à croiser et la
    // page affichait « pas assez de mesures » alors que six mois de données
    // existaient juste derrière. On recule donc jusqu'à tenir assez de jours
    // SUIVIS, sans jamais dépasser un an. Les trous restent des trous — une
    // paire n'est calculée que sur les jours où les deux mesures existent.
    const estSuivi = (d) => {
      const c = completions?.[d];
      return (c && Object.values(c).some(Boolean)) || !!journal?.[d] || !!health?.[d];
    };
    // On remonte jusqu'au PLUS ANCIEN jour suivi de la dernière année, et on
    // s'arrête là : des mois antérieurs à ses débuts n'ajouteraient que du
    // vide.
    //
    // La règle précédente s'arrêtait dès qu'elle tenait soixante jours
    // suivis. Elle paraîssait prudente et elle coûtait cher : la fenêtre
    // s'arrêtait fin juillet, et les quarante-sept nuits de sommeil notées
    // d'avril à juin tombaient juste derrière le bord. Le moteur répondait
    // « Sommeil : 1/25 jours » sur des données qui existaient.
    //
    // Élargir ne fausse rien : une paire n'est calculée que sur les jours où
    // les DEUX mesures existent, son `n` est affiché, la correction de
    // Benjamini-Hochberg tient compte du nombre de tests, et le retrait de la
    // tendance commune neutralise la dérive lente sur un an.
    let dernier = LIENS_JOURS - 1;
    for (let i = 0; i < LIENS_JOURS_MAX; i++) if (estSuivi(addDays(fin, -i))) dernier = i;
    const span = Math.min(LIENS_JOURS_MAX, Math.max(LIENS_JOURS, dernier + 1));
    const jours = Array.from({ length: span }, (_, k) => addDays(fin, k - (span - 1)));
    const suivis = jours.filter(estSuivi).length;
    const { vars, manquent } = variablesQuotidiennes({ habits, completions, journal, workSess, finance, health, body, streaks, sportLog, score, jours });
    // La série de contrôle : le score global du jour. Elle n'est pas croisée,
    // elle est RETIRÉE — c'est elle qui porte l'effet « ce jour-là j'étais
    // lancé », qui faisait paraître lié tout ce que Nour décide.
    const controle = {};
    for (const d of jours) {
      if (!estSuivi(d)) continue;
      const v = score(d).pct;
      if (v != null && isFinite(v)) controle[d] = v;
    }
    if (vars.length < 2) return { liens: [], testes: 0, nVars: vars.length, span, suivis, vars, jours, controle, manquent };
    const r = trouverLiens(vars, jours, (d) => addDays(d, -1), { controle });
    return { ...r, nVars: vars.length, span, suivis, vars, jours, controle, manquent };
  }, [habits, completions, journal, workSess, finance, health, body, streaks, sportLog, score, activeDayKey]);

  const montres = tout ? liens : liens.slice(0, 6);

  return (
    <div>
      <div className="section-titre">Ce que je remarque</div>

      <Card style={{marginBottom:12}}>
        <div style={{fontSize:13,fontWeight:700,color:C.text,marginBottom:6}}>Un lien n'est pas une cause</div>
        <div style={{fontSize:12,color:C.text3,lineHeight:1.55}}>
          Une association peut venir d'un facteur commun, du sens inverse, ou du hasard.
          {testes > 0 && <> {testes} croisements ont été testés sur {span} jours, dont {suivis} suivis
          ({nVars} mesures, même jour et « la veille → le lendemain ») ; seuls ceux qui résistent
          à la correction pour tests multiples, au retrait du jour le plus extrême et à la
          tendance du temps sont affichés.</>}{" "}
          Sers-t'en pour formuler une hypothèse, puis fais l'expérience proposée.
        </div>
        {/* Les deux règles ajoutées après la remarque de Nour : « score Health
            va avec NO D » n'apprenait rien, puisque NO D est DANS le score. */}
        <div style={{fontSize:11.5,color:C.text4,lineHeight:1.5,marginTop:9,
                     paddingTop:9,borderTop:`1px solid ${C.border}`}}>
          Deux liens ne sont jamais montrés, parce qu'ils sont vrais sans rien
          apprendre : une habitude avec un score (l'habitude est <i>dans</i> le
          score), et deux choses que tu décides toutes les deux — cocher,
          travailler, faire du sport — qui ne tiennent plus dès qu'on retire la
          qualité générale de la journée. Les jours où l'on est lancé, tout monte
          ensemble : ce n'est pas une découverte, c'est le jour.
        </div>
      </Card>

      {liens.length === 0 ? (
        <Card>
          <div style={{fontSize:13,color:C.text2,lineHeight:1.6}}>
            {nVars < 4
              ? <>Pas encore assez de mesures différentes pour croiser quoi que ce soit.
                  Il en faut au moins quatre qui bougent sur {LIENS_MIN_JOURS} jours :
                  les notes du soir sont les plus rentables.</>
              : <>Aucun lien ne survit aux trois filtres pour l'instant. Ce n'est pas un bug :
                  c'est le résultat honnête sur {span} jours, dont {suivis} suivis. Plus de jours
                  suivis d'affilée, et des mesures qui varient vraiment, feront apparaître les vrais liens.</>}
          </div>
        </Card>
      ) : (
        <>
          <div className="liens-grille">
            {montres.map((l, i) => <CarteLien key={l.X.id + l.Y.id + (l.decale ? "d" : "") + i} l={l}/>)}
          </div>
          {liens.length > 6 && (
            <div style={{display:"flex",justifyContent:"center",marginTop:12}}>
              <button className="hero-chip hero-chip-btn" onClick={() => setTout(t => !t)}>
                {tout ? "Voir moins" : `Voir les ${liens.length - 6} autres`}
              </button>
            </div>
          )}
        </>
      )}

      {vars && vars.length >= 2 &&
        <Croisement vars={vars} jours={fenetre} controle={controle}/>}

      <CeQuiManque manquent={manquent}/>
    </div>
  );
}

// ═══════════════════════════════════════════════════════════════════════════
// CE QU'IL FAUT REGARDER — des conseils calculés, pas écrits par une IA
// ═══════════════════════════════════════════════════════════════════════════
// Nour demandait « les conseils ». Il y a deux façons de les faire : demander
// à l'IA, ou les déduire. On déduit, et c'est un choix :
//   — c'est instantané et gratuit, donc ça s'affiche à chaque ouverture ;
//   — c'est déterministe, donc le même état donne toujours la même phrase, et
//     une phrase fausse se corrige dans le code au lieu de se reposer ;
//   — ça ne peut pas inventer un chiffre, ce qu'une IA fait très bien.
// Et surtout : l'ordre des conseils suit la hiérarchie que Nour a dictée
// (PROFIL_NOUR), pas l'ordre des écarts. Une prière manquée passe devant un
// score de sport en hausse, toujours.
const PILIERS = [
  { id:"prieres", titre:"Les prières",
    motifs:[/pri[eè]re/i, /fajr/i, /verset/i, /dhikr/i, /sourate/i, /odho/i, /wudu/i, /salat/i] },
  { id:"nod", titre:"L'abstinence",
    motifs:[/^\s*no\s*d\s*$/i, /^\s*no\s*m\s*$/i] },
  { id:"action", titre:"Passer à l'action",
    motifs:[/work/i, /action/i] },
];

const JOURS_SEM = ["dimanche","lundi","mardi","mercredi","jeudi","vendredi","samedi"];

// Pour un pilier : combien de fois c'était dû, combien de fois c'est fait, et
// quel jour de la semaine lâche le plus. Le jour le plus faible n'est nommé
// que s'il a été dû au moins deux fois — sinon « tu lâches le mardi » décrit
// un seul mardi, ce qui n'est pas un motif, c'est un accident.
function bilanPilier(pilier, habits, completions, jours) {
  const miens = (habits||[]).filter(h => pilier.motifs.some(m => m.test(h.label||"")));
  if (!miens.length) return null;
  let du = 0, fait = 0;
  const parJour = {};               // 0..6 -> {du, fait}
  const ratesParHabitude = new Map();
  for (const h of miens) {
    let hdu = 0, hfait = 0;
    for (const d of jours) {
      if (!countsOn(h, d, completions)) continue;
      const ok = !!((completions?.[d] || {})[h.id]);
      du++; hdu++; if (ok) { fait++; hfait++; }
      const dow = parseDate(d).getDay();
      const c = parJour[dow] || (parJour[dow] = { du:0, fait:0 });
      c.du++; if (ok) c.fait++;
    }
    if (hdu) ratesParHabitude.set(h, { du:hdu, fait:hfait, taux:hfait/hdu });
  }
  if (!du) return null;
  let faible = null;
  for (const [dow, c] of Object.entries(parJour)) {
    if (c.du < 2) continue;
    const t = c.fait / c.du;
    if (!faible || t < faible.taux) faible = { dow:Number(dow), taux:t, ...c };
  }
  // Le jour faible n'est un motif que s'il décroche vraiment.
  if (faible && (faible.taux >= 0.7 || faible.taux >= fait/du - 0.15)) faible = null;
  const pire = [...ratesParHabitude.entries()].sort((a,b)=>a[1].taux-b[1].taux)[0];
  return { pilier, du, fait, taux: fait/du, faible, habitudes: ratesParHabitude,
           pire: pire && pire[1].taux < 1 ? { h: pire[0], ...pire[1] } : null };
}

// Les conseils. Au plus trois : au-delà, on ne choisit plus, on survole.
function conseilsDu({ habits, completions, jours, streaks, tasks, ancre }) {
  const out = [];
  const pct = x => Math.round(x * 100);
  const bil = {};
  for (const p of PILIERS) bil[p.id] = bilanPilier(p, habits, completions, jours);

  // ── 1. LES PRIÈRES. Toujours en premier quand il en manque. L'échelle de
  // Nour, sans sauter de marche : n'en rater aucune → toutes à l'heure →
  // seulement ensuite la qualité. Ne jamais lui parler de posture ici.
  const pr = bil.prieres;
  const hPrieres = (habits || []).find(h => /^\s*5\s*pri[eè]res?/i.test(h.label || ""));
  const cinq = pr && hPrieres ? pr.habitudes.get(hPrieres) : null;
  if (cinq) {
    const manques = cinq.du - cinq.fait;
    // Le reste du bloc spirituel (réveil Fajr, verset, dhikr…) : nommé en
    // second, et seulement s'il lâche plus que les prières elles-mêmes.
    const autour = pr.pire && pr.pire.h !== hPrieres && pr.pire.taux < cinq.taux ? pr.pire : null;
    if (manques > 0) {
      let txt = `Tenues ${cinq.fait} jour${cinq.fait > 1 ? "s" : ""} sur ${cinq.du}.`;
      if (pr.faible) txt += ` C'est le ${JOURS_SEM[pr.faible.dow]} que ça tombe le plus souvent.`;
      if (autour) txt += ` Autour, c'est ${autour.h.label} qui lâche le plus (${pct(autour.taux)} %).`;
      txt += " La marche du moment reste la première : n'en rater aucune. L'heure et la qualité viennent après, pas avant.";
      out.push({ id:"prieres", ton: cinq.taux < 0.7 ? "urgent" : "attention", icon:"moon",
                 titre: manques === 1 ? "Un jour sans les cinq prières" : `${manques} jours sans les cinq prières`,
                 texte: txt });
    } else if (cinq.du >= 3) {
      out.push({ id:"prieres", ton:"bien", icon:"moon", titre:`Les cinq prières, ${cinq.du} jours sur ${cinq.du}`,
                 texte: autour
                   ? `Rien de manqué. Autour, ${autour.h.label} suit à ${pct(autour.taux)} %.`
                   : "Rien de manqué. La marche suivante est l'heure, pas la quantité : c'est maintenant qu'elle devient la bonne question." });
    }
  } else if (pr && pr.taux < 1) {
    const manques = pr.du - pr.fait;
    out.push({ id:"prieres", ton:"attention", icon:"moon", titre:`${manques} rendez-vous spirituels manqués`,
               texte:`${pr.fait} sur ${pr.du} tenus cette période.${pr.pire ? ` Celui qui lâche le plus : ${pr.pire.h.label} (${pct(pr.pire.taux)} %).` : ""}` });
  }

  // ── 2. L'ABSTINENCE. Jamais un jugement, jamais un encouragement appuyé :
  // un fait et un repère. C'est ce que Nour a demandé pour cette carte.
  const serie = serieAbstinence(streaks, ancre);
  if (serie && serie.actuelle != null) {
    const chutesIci = ((streaks?.abstinence?.chutes) || []).filter(d => jours.includes(d));
    if (chutesIci.length) {
      out.push({ id:"nod", ton:"attention", icon:"flame", titre:"La série est repartie de zéro",
                 texte:`${chutesIci.length === 1 ? "Une rupture" : chutesIci.length + " ruptures"} cette période. Tu es à ${serie.actuelle} j${serie.record ? `, le record est ${serie.record} j` : ""}. Le record ne s'efface pas : il reste à battre.` });
      const lien = ruptureEtPrieres(habits, completions, streaks, ancre);
      if (lien) out.push({ id:"nod_prieres", ton:"attention", icon:"alert",
        titre:"Les jours de rupture, les prières tombent aussi",
        texte:`Sur ${lien.fenetre} jours : ${pct(lien.avec)} % de tes prières les jours où la série casse, contre ${pct(lien.sans)} % les autres. C'est ce que tu disais toi-même ; voilà le chiffre.` });
    } else if (serie.actuelle >= 3) {
      out.push({ id:"nod", ton:"bien", icon:"flame", titre:`${serie.actuelle} jours sans rupture`,
                 texte: serie.record && serie.actuelle >= serie.record
                   ? "C'est ton record, en ce moment même."
                   : `Record à battre : ${serie.record || "—"} j.` });
    }
  }

  // ── 3. PASSER À L'ACTION. Son défaut nommé par lui : il prépare au lieu de
  // lancer. Le signe mesurable, c'est l'écart entre ce qu'il ajoute et ce
  // qu'il termine — une liste qui grossit est une liste qu'on ne fait pas.
  const T = tasks || [];
  const dans = (d) => d && jours.includes(d);
  const creees = T.filter(t => dans((t.createdAt || "").slice(0, 10))).length;
  // `doneAt` n'existe que depuis le 17 décembre 2026 : avant, rien ne notait
  // QUAND une tâche avait été cochée. On ne compte donc que celles qui en
  // portent une — mieux vaut ne rien dire que compter faux.
  const finies = T.filter(t => t.done && dans((t.doneAt || "").slice(0, 10))).length;
  const aucuneDateDeFin = !T.some(t => t.done && t.doneAt);
  const enRetard = T.filter(t => !t.done && (t.due || t.scheduledFor) && (t.due || t.scheduledFor) < ancre).length;
  const ac = bil.action;
  if (ac && ac.taux < 0.5 && ac.du >= 3) {
    out.push({ id:"action", ton:"attention", icon:"briefcase", titre:"Le travail concret a sauté",
               texte:`${ac.fait} sur ${ac.du} jours. ${enRetard ? `Et ${enRetard} tâche${enRetard>1?"s":""} ${enRetard>1?"ont":"a"} dépassé la date.` : ""} Une heure posée vaut mieux qu'un plan de plus.` });
  } else if (creees >= 3 && finies * 2 < creees && !aucuneDateDeFin) {
    out.push({ id:"action", ton:"attention", icon:"listCheck", titre:"La liste grossit plus vite qu'elle ne descend",
               texte:`${creees} tâches ajoutées, ${finies} terminée${finies>1?"s":""} cette période. Choisis-en une et finis-la aujourd'hui, même petite.` });
  } else if (finies >= 3 && !aucuneDateDeFin) {
    out.push({ id:"action", ton:"bien", icon:"listCheck", titre:`${finies} tâches terminées`,
               texte: enRetard ? `Il en reste ${enRetard} qui ont dépassé la date.` : "Rien n'a dépassé sa date." });
  } else if (enRetard >= 3) {
    out.push({ id:"action", ton:"attention", icon:"listCheck", titre:`${enRetard} tâches ont dépassé leur date`,
               texte:"Soit tu les refais tomber à une date tenable, soit tu les sors de la liste. Une date dépassée qu'on relit tous les jours finit par ne plus rien vouloir dire." });
  }

  // ── 4. LE SOMMEIL, seulement s'il est mesuré et qu'il y a quelque chose à
  // en dire. Sans mesure on se tait : une phrase sur un sommeil qu'on ne
  // connaît pas est une phrase inventée.
  return out.slice(0, 3);
}

// Les jours de rupture tiennent-ils moins les prières ? Fenêtre large (90
// jours) et cinq jours exigés de chaque côté : en dessous, l'écart existe
// toujours et ne veut rien dire. On ne l'affiche qu'au-delà de quinze points
// d'écart — en deçà, ce n'est pas un motif, c'est du bruit.
function ruptureEtPrieres(habits, completions, streaks, ancre) {
  const h = (habits || []).find(x => /^\s*5\s*pri[eè]res?/i.test(x.label || ""));
  if (!h) return null;
  const chutes = new Set((streaks?.abstinence?.chutes) || []);
  if (!chutes.size) return null;
  const a = { n:0, ok:0 }, b = { n:0, ok:0 };
  for (let i = 0; i < 90; i++) {
    const d = addDays(ancre, -i);
    if (!countsOn(h, d, completions)) continue;
    const c = (completions?.[d] || {})[h.id] ? 1 : 0;
    const cible = chutes.has(d) ? a : b;
    cible.n++; cible.ok += c;
  }
  if (a.n < 5 || b.n < 5) return null;
  const avec = a.ok / a.n, sans = b.ok / b.n;
  if (sans - avec < 0.15) return null;
  return { avec, sans, fenetre: a.n + b.n };
}

const TONS = {
  urgent:    { bord:C.red,  fond:"255,69,58" },
  attention: { bord:C.red,  fond:"255,69,58" },
  bien:      { bord:C.gold, fond:GOLD_RGB },
};

// Un bloc qu'on ouvre. La page Analyse faisait onze écrans de haut : tout y
// était vrai, et c'est bien le problème — on ne lit pas onze écrans, donc on
// ne lisait rien. Ce qui répond à « montre-moi tout » vit désormais ici,
// fermé par défaut.
const Replie = ({ titre, sous, children, ouvertParDefaut = false }) => {
  const [ouvert, setOuvert] = useState(ouvertParDefaut);
  return (
    <div style={{marginTop:26}}>
      <Card>
        <button className="detail-btn" onClick={()=>setOuvert(o=>!o)}>
          <span>
            {titre}
            {sous && <span style={{display:"block",fontSize:11,color:C.text4,fontWeight:400,marginTop:2}}>{sous}</span>}
          </span>
          <Icon name={ouvert ? "chevD" : "chevR"} size={14} color={C.text3}/>
        </button>
      </Card>
      {ouvert && <div style={{display:"flex",flexDirection:"column",gap:14,marginTop:14}}>{children}</div>}
    </div>
  );
};

const ConseilsSection = ({ conseils }) => {
  if (!conseils.length) return null;
  return (
    <div style={{display:"flex",flexDirection:"column",gap:8,marginTop:12}}>
      {conseils.map(c => {
        const t = TONS[c.ton] || TONS.attention;
        return (
          <Card key={c.id} style={{
            padding:"13px 14px",
            borderLeft:`3px solid ${t.bord}`,
            background:`linear-gradient(100deg, rgba(${t.fond},.07), transparent 62%)`,
          }}>
            <div style={{display:"flex",gap:10,alignItems:"flex-start"}}>
              <Icon name={c.icon} size={15} color={t.bord} style={{marginTop:2,flexShrink:0}}/>
              <div style={{minWidth:0}}>
                <div style={{fontSize:14,fontWeight:700,color:C.text,marginBottom:3}}>{c.titre}</div>
                <div style={{fontSize:12.5,color:C.text2,lineHeight:1.55}}>{c.texte}</div>
              </div>
            </div>
          </Card>
        );
      })}
    </div>
  );
};

// ═══════════════════════════════════════════════════════════════════════════
// TES SOIRS — où partent les debriefs
// ═══════════════════════════════════════════════════════════════════════════
// Nour, mot pour mot : « tous les soirs je donne des analyses de la journée,
// je ne sais pas où elles partent, et où elles se calculent ». Elles partaient
// dans `journal`, et plus personne ne les relisait. Un rituel qu'on fait tous
// les soirs sans jamais en revoir la trace finit par s'arrêter — ce n'est pas
// de la paresse, c'est qu'il ne rend rien.
// Cette section est la contrepartie du rituel : les cinq notes sur la durée,
// et ses propres textes, relisibles.

// Une ligne, sans dégradé : deux dégradés SVG de même couleur sur une page
// partagent leur identifiant et le second ne se peint pas (c'est arrivé au
// logo). Ici il y en a cinq ; pas de dégradé, pas de problème.
const MiniLigne = ({ vals, couleur = C.gold, h = 22 }) => {
  const pts = (vals || []).filter(v => v != null);
  if (pts.length < 2) return <div style={{height:h}}/>;
  const W = 100, max = 10, min = 0;
  const d = pts.map((v, i) =>
    `${(i / (pts.length - 1)) * W},${h - ((v - min) / (max - min)) * (h - 4) - 2}`).join(" ");
  return (
    <svg viewBox={`0 0 ${W} ${h}`} preserveAspectRatio="none"
         style={{width:"100%",height:h,display:"block",overflow:"visible"}}>
      <polyline points={d} fill="none" stroke={couleur} strokeWidth="1.6"
                strokeLinecap="round" strokeLinejoin="round" vectorEffect="non-scaling-stroke"/>
    </svg>
  );
};

// ═══ TON CORPS — les moyennes hebdomadaires, semaine après semaine ═══════
// C'est ici qu'arrive ce que Nour relève le dimanche. Il avait demandé que
// sa capture « soit ajoutée à l'analyse » : la voilà, à la deuxième place de
// la page, juste sous la revue.
//
// On ne verse PAS ces moyennes dans le moteur d'associations. Une moyenne de
// semaine étalée sur sept jours fabriquerait sept valeurs identiques : une
// variable sans variance à l'intérieur d'une semaine, qui inventerait des
// liens là où il n'y a qu'un palier. Les 48 nuits saisies jour par jour
// entre avril et septembre, elles, continuent d'alimenter le moteur.
function CorpsSection({ semaines, ouvrirSemaine }) {
  const lignes = Object.keys(semaines || {}).sort().slice(-10)
    .map(l => ({ lundi: l, ...(semaines[l] || {}) }));
  if (!lignes.length) return null;

  const der = lignes[lignes.length - 1];
  const avant = lignes.length > 1 ? lignes[lignes.length - 2] : null;
  const mesures = [
    { cle:"sommeil", nom:"Sommeil", unite:"h", but:BUT_SOMMEIL, dec:1 },
    { cle:"pas",     nom:"Pas",     unite:"",  but:BUT_PAS_SEM, dec:0 },
  ];

  return (
    <div style={{marginTop:22}}>
      <div className="sec-ent">
        <div>
          <h2 className="sec-h2">Ton corps</h2>
          <div className="sec-sous">Tes moyennes, semaine par semaine.</div>
        </div>
      </div>
      <Card>
        <div className="corps-haut">
          {mesures.map(m => {
            const v = der[m.cle], a = avant ? avant[m.cle] : null;
            const ecart = v != null && a != null ? v - a : null;
            const serie = lignes.map(l => l[m.cle]).filter(x => x != null);
            return (
              <div key={m.cle} className="corps-m">
                <span className="cm-n">{m.nom}</span>
                <b className="cm-v" style={{color: v == null ? C.text4 : C.text}}>
                  {v == null ? "—"
                    : m.cle === "pas" ? Math.round(v).toLocaleString("fr-FR")
                    : v.toFixed(m.dec).replace(".", ",")}
                  {m.unite && <i>{m.unite}</i>}
                </b>
                {serie.length > 1 && <MiniLigne vals={serie} h={22}/>}
                <span className="cm-e">
                  {ecart == null ? <>sur {serie.length} semaine{serie.length > 1 ? "s" : ""}</>
                    : Math.abs(ecart) < (m.cle === "pas" ? 150 : 0.15) ? "stable"
                    : <>{ecart > 0 ? "+" : "−"}{m.cle === "pas"
                        ? Math.round(Math.abs(ecart)).toLocaleString("fr-FR")
                        : Math.abs(ecart).toFixed(1).replace(".", ",")} vs semaine d&apos;avant</>}
                </span>
              </div>
            );
          })}
        </div>
        <div className="corps-liste">
          {[...lignes].reverse().map(l => (
            <button key={l.lundi} className="cl-l"
              onClick={()=>ouvrirSemaine({ lundi: l.lundi, dimanche: addDays(l.lundi, 6) })}>
              <span className="cl-d">{fmtShort(l.lundi)}</span>
              <span className="cl-v">{l.sommeil != null ? `${String(l.sommeil).replace(".", ",")} h` : "—"}</span>
              <span className="cl-v">{l.pas != null ? `${Math.round(l.pas).toLocaleString("fr-FR")} pas` : "—"}</span>
              <Icon name="chevR" size={12} color={C.text4}/>
            </button>
          ))}
        </div>
        <div className="soir-pied">
          Relevé à la main sur Google Health, une fois par semaine. Rien n'est
          estimé : une semaine non notée reste vide. Touche une ligne pour la
          corriger.
        </div>
      </Card>
    </div>
  );
}

function SoirsSection({ journal, jours, joursAvant }) {
  const [ouvert, setOuvert] = useState(null);   // la date du soir qu'on relit
  const [tout, setTout] = useState(false);

  const J = journal || {};
  const notes = jours.filter(d => J[d]?.checkin);
  const ecrits = jours.filter(d => (J[d]?.text || "").trim()).reverse();

  const moy5 = (ds, id) => {
    const v = ds.map(d => J[d]?.checkin?.[id]).filter(x => x != null).map(Number);
    return v.length ? v.reduce((a, b) => a + b, 0) / v.length : null;
  };

  if (!notes.length) {
    return (
      <div style={{marginTop:26}}>
        <h2 className="sec-h2">Tes soirs</h2>
        <Card style={{marginTop:12,padding:18}}>
          <div style={{fontSize:13,color:C.text2,lineHeight:1.6}}>
            Rien de noté sur cette période. Les cinq notes du soir prennent vingt
            secondes, et ce sont elles qui permettent à tout le reste de cette
            page de dire quelque chose : sans elles, il n'y a que des cases cochées.
          </div>
        </Card>
      </div>
    );
  }

  const lignes = CHECKIN.map(c => {
    const a = moy5(notes, c.id), b = moy5(joursAvant, c.id);
    const serie = jours.map(d => { const x = J[d]?.checkin?.[c.id]; return x == null ? null : Number(x); })
                       .filter(x => x != null);
    const delta = (a != null && b != null) ? a - b : null;
    // `pos:false` (la tension) : descendre est un progrès. Sans ça, « tension
    // 4,2 → 3,1 » s'afficherait en rouge alors que c'est exactement le but.
    const bon = (delta == null || Math.abs(delta) < 0.05) ? null : (c.pos ? delta > 0 : delta < 0);
    return { c, a, b, serie, delta, bon };
  });

  const e = ouvert ? (J[ouvert] || {}) : null;

  return (
    <div style={{marginTop:26}}>
      <h2 className="sec-h2">Tes soirs</h2>
      <div className="sec-sous">
        {notes.length} soir{notes.length > 1 ? "s" : ""} noté{notes.length > 1 ? "s" : ""} sur {jours.length} jour{jours.length > 1 ? "s" : ""}
        {ecrits.length ? ` · ${ecrits.length} debrief${ecrits.length > 1 ? "s" : ""} écrit${ecrits.length > 1 ? "s" : ""}` : ""}
      </div>

      <Card style={{marginTop:12}}>
        {lignes.map(({ c, a, serie, delta, bon }) => (
          <div key={c.id} className="soir-ligne">
            <span className="soir-nom">{c.l}</span>
            <div className="soir-trace"><MiniLigne vals={serie} couleur={C.text4}/></div>
            <b className="soir-val">{a == null ? "—" : a.toFixed(1).replace(".", ",")}</b>
            <span className="soir-delta" style={{color: bon == null ? C.text4 : bon ? C.gold : C.red}}>
              {bon == null ? "—"
                : `${delta > 0 ? "+" : "−"}${Math.abs(delta).toFixed(1).replace(".", ",")}`}
            </span>
          </div>
        ))}
        <div className="soir-pied">Moyenne sur la période, comparée à la précédente. Pour la tension, descendre est un progrès.</div>
      </Card>

      {ecrits.length > 0 && (
        <Card style={{marginTop:10}}>
          <div className="soir-titre">Ce que tu as écrit</div>
          {(tout ? ecrits : ecrits.slice(0, 4)).map(d => {
            const v = J[d] || {};
            return (
              <button key={d} className="soir-item" onClick={()=>setOuvert(d)}>
                <span className="soir-date">{fmtShort(d)}</span>
                <span className="soir-extrait">{(v.text || "").trim().slice(0, 110)}</span>
                {v.ai && <Icon name="sparkles" size={11} color={C.gold} style={{flexShrink:0}}/>}
                <Icon name="chevR" size={12} color={C.text4} style={{flexShrink:0}}/>
              </button>
            );
          })}
          {ecrits.length > 4 && (
            <button className="lien-plus" onClick={()=>setTout(t=>!t)}>
              <Icon name={tout ? "chevD" : "chevR"} size={12}/>
              {tout ? "Masquer" : `Voir les ${ecrits.length} debriefs`}
            </button>
          )}
        </Card>
      )}

      {ouvert && e && (
        <Modal wide title={`Soir du ${fmtShort(ouvert)}`} onClose={()=>setOuvert(null)}>
          <div style={{display:"flex",flexWrap:"wrap",gap:6,marginBottom:14}}>
            {CHECKIN.map(c => {
              const v = e.checkin?.[c.id];
              if (v == null) return null;
              return (
                <span key={c.id} className="soir-pastille">
                  {c.l} <b>{v}</b>
                </span>
              );
            })}
          </div>
          {e.text && (
            <div style={{fontSize:13.5,color:C.text,lineHeight:1.65,whiteSpace:"pre-wrap",marginBottom:16}}>
              {e.text}
            </div>
          )}
          {e.ai && (
            <div className="soir-ia">
              <div className="soir-ia-t">Ce que l'analyse avait relevé</div>
              {e.ai.constat && <p>{e.ai.constat}</p>}
              {e.ai.hypothese && <p style={{color:C.gold}}>{e.ai.hypothese}</p>}
              {e.feedback && (
                <div className="soir-reponse">
                  Ta réponse : <b>{e.feedback === "oui" ? "Je pense que oui"
                    : e.feedback === "non" ? "Je pense que non" : "Peut-être"}</b>
                  {e.feedbackNote ? ` — ${e.feedbackNote}` : ""}
                </div>
              )}
            </div>
          )}
        </Modal>
      )}
    </div>
  );
}

// ═══════════════════════════════════════════════════════════════════════════
// TES TÂCHES — ce que la période a produit
// ═══════════════════════════════════════════════════════════════════════════
// Volontairement court. Trois chiffres et la plus vieille tâche qui traîne :
// c'est la seule chose qu'une liste de tâches puisse reprocher à quelqu'un.
function TachesSection({ tasks, jours, ancre }) {
  const T = tasks || [];
  if (!T.length) return null;
  const dans = d => d && jours.includes(d);
  const creees = T.filter(t => dans((t.createdAt || "").slice(0, 10)));
  const finies = T.filter(t => t.done && dans((t.doneAt || "").slice(0, 10)));
  const jamaisDeDateDeFin = !T.some(t => t.done && t.doneAt);
  const ouvertes = T.filter(t => !t.done);
  const retard = ouvertes.filter(t => { const l = t.due || t.scheduledFor; return l && l < ancre; });
  const vieille = ouvertes
    .filter(t => t.createdAt)
    .sort((a, b) => (a.createdAt < b.createdAt ? -1 : 1))[0];
  const age = vieille ? diffDays(vieille.createdAt, ancre) : 0;

  const cases = [
    { v: creees.length, l: "ajoutées" },
    { v: jamaisDeDateDeFin ? null : finies.length, l: "terminées" },
    { v: retard.length, l: "en retard", rouge: retard.length > 0 },
  ];

  return (
    <div style={{marginTop:26}}>
      <h2 className="sec-h2">Tes tâches</h2>
      <div className="sec-sous">{ouvertes.length} ouverte{ouvertes.length > 1 ? "s" : ""} en tout</div>
      <Card style={{marginTop:12}}>
        <div className="tache-chiffres">
          {cases.map(c => (
            <div key={c.l}>
              <div className="tache-n" style={{color: c.rouge ? C.red : C.text}}>
                {c.v == null ? "—" : c.v}
              </div>
              <div className="tache-l">{c.l}</div>
            </div>
          ))}
        </div>
        {jamaisDeDateDeFin && (
          <div className="soir-pied">
            Les tâches cochées avant aujourd'hui ne portaient pas de date de fin :
            le compteur « terminées » démarre maintenant.
          </div>
        )}
        {vieille && age >= 21 && (
          <div className="tache-vieille">
            <Icon name="clock" size={13} color={C.orange} style={{flexShrink:0}}/>
            <span>
              <b>{vieille.title}</b> attend depuis {age} jours. Si elle n'a pas bougé
              en {age} jours, elle ne bougera pas la semaine prochaine non plus :
              fais-la, découpe-la, ou enlève-la.
            </span>
          </div>
        )}
      </Card>
    </div>
  );
}

function AnalyseTab({habits, completions, body, workSess, score, habitRateRange, habitLifetimeRate, profile, setProfile,
                     journal, finance, health, streaks, sportLog, activeDayKey, tasks, semaines, ouvrirSemaine}) {
  // La période de la revue vit ICI et non dans le récap : les soirs, les
  // tâches et les conseils doivent afficher la même semaine que lui.
  const [echelle, setEchelle] = useState("semaine");
  const [recul, setRecul] = useState(0);
  const ancreRevue = activeDayKey || todayStr();
  const P = useMemo(()=> periodeDe(echelle, recul, ancreRevue), [echelle, recul, ancreRevue]);
  const conseils = useMemo(()=> conseilsDu({
    habits, completions, jours: P.ecoules, streaks, tasks, ancre: ancreRevue,
  }), [habits, completions, P, streaks, tasks, ancreRevue]);

  const [monthOffset, setMonthOffset] = useState(0); // 0 = current month
  const [compare, setCompare] = useState(false);
  const [filter, setFilter] = useState("all");

  const todayKey = todayStr();
  const now = new Date();
  const curMonth  = useMemo(()=> new Date(now.getFullYear(), now.getMonth() + monthOffset, 1), [monthOffset]);
  const prevMonth = useMemo(()=> new Date(now.getFullYear(), now.getMonth() + monthOffset - 1, 1), [monthOffset]);
  const isCurrentMonth = monthOffset === 0;
  const canGoForward = monthOffset < 0;

  const curY = curMonth.getFullYear(), curM = curMonth.getMonth();
  const prevY = prevMonth.getFullYear(), prevM = prevMonth.getMonth();

  // Full grid + past-or-today slice for aggregates
  const fullMonthDays = useMemo(()=> monthRange(curY, curM), [curY, curM]);
  const periodDays    = useMemo(()=> fullMonthDays.filter(d => d <= todayKey), [fullMonthDays, todayKey]);
  // Previous month — ALWAYS the full month. The earlier "fair-window" slicing
  // (clip to current month's day count) hid real activity that lived outside
  // the sliced range: e.g., on May 5 we'd only see April 1-5 and miss data
  // logged on April 22, falsely triggering "Pas de données précédentes" AND
  // skewing the avg downward. The intuitive contract — and the one the user
  // asks for ("April = 77 %, May so far = 60 % → −17 % vs Avril") — is
  // "current month-so-far vs full previous month".
  const prevPeriodDays = useMemo(()=> monthRange(prevY, prevM), [prevY, prevM]);

  const monthName = curMonth.toLocaleDateString("fr-FR",{month:"long",year:"numeric"});
  const prevMonthName = prevMonth.toLocaleDateString("fr-FR",{month:"long",year:"numeric"});
  // Lundi en première colonne, comme le reste de l'app depuis que la semaine
  // va de lundi à dimanche. getDay() rend 0 pour dimanche : on le décale.
  const firstDow = (new Date(curY, curM, 1).getDay() + 6) % 7;
  const ORDRE_SEMAINE = [1, 2, 3, 4, 5, 6, 0];

  // ─── Period aggregates (all sections derive from these) ─────────
  const stats     = useMemo(()=> computePeriodStats(periodDays, score, body, workSess, health), [periodDays, score, body, workSess, health]);
  const prevStats = useMemo(()=> computePeriodStats(prevPeriodDays, score, body, workSess, health), [prevPeriodDays, score, body, workSess, health]);
  const diff = stats.avg - prevStats.avg;

  // ─── Habit rates for this period ────────────────────────────────
  // 1) Compute the period rate (denominator respects createdAt + activeRanges).
  // 2) If the habit had NO active days in this period (typically because it
  //    was deactivated before the period started), fall back to its LIFETIME
  //    rate so historical performance never disappears from analytics.
  // The `scope` field tags how the displayed rate was computed so the UI
  // can label it ("Cumul historique" vs "Ce mois").
  const periodEndKey = periodDays[periodDays.length - 1] || todayKey;
  const habitRates = useMemo(()=>
    habits.map(h => {
      const periodStats = habitRateRange(h, periodDays);
      if (periodStats.total > 0) return {...h, ...periodStats, scope:"period"};
      const lifetimeStats = habitLifetimeRate(h, periodEndKey);
      return {...h, ...lifetimeStats, scope:"lifetime"};
    })
    .sort((a,b) => (b.total > 0 ? b.rate : -1) - (a.total > 0 ? a.rate : -1))
  , [habits, habitRateRange, habitLifetimeRate, periodDays, periodEndKey]);

  const prevPeriodEndKey = prevPeriodDays[prevPeriodDays.length - 1] || periodEndKey;
  const prevHabitRates = useMemo(()=>
    habits.map(h => {
      const periodStats = habitRateRange(h, prevPeriodDays);
      if (periodStats.total > 0) return {...h, ...periodStats, scope:"period"};
      const lifetimeStats = habitLifetimeRate(h, prevPeriodEndKey);
      return {...h, ...lifetimeStats, scope:"lifetime"};
    })
  , [habits, habitRateRange, habitLifetimeRate, prevPeriodDays, prevPeriodEndKey]);

  const filtered = filter === "all" ? habitRates : habitRates.filter(h => h.cat === filter);

  // Habit-level change vs previous period — only meaningful if BOTH periods
  // have real-period stats (not the lifetime fallback). Otherwise we can't
  // claim a comparable delta.
  const habitDeltas = useMemo(()=>{
    const prevById = new Map(prevHabitRates.map(h => [h.id, h]));
    return habitRates
      .filter(h => h.scope === "period")
      .map(h => {
        const p = prevById.get(h.id);
        const prevRate = p && p.scope === "period" ? p.rate : null;
        const delta = prevRate != null ? h.rate - prevRate : null;
        return {...h, prevRate, delta};
      });
  }, [habitRates, prevHabitRates]);

  // ─── Category averages for this period ──────────────────────────
  // Weighted by importance: non-negotiables count double — keeps the same
  // weighting model as score() so the two views agree.
  const wAvg = (hs) => {
    if (!hs.length) return 0;
    const totalW = hs.reduce((a,h)=>a + (h.nn?2:1), 0);
    const sumW   = hs.reduce((a,h)=>a + h.rate * (h.nn?2:1), 0);
    return totalW ? Math.round(sumW / totalW) : 0;
  };
  // Category % reflects the CURRENT period only — habits that fell back to
  // lifetime stats are excluded so the per-category number stays a faithful
  // snapshot of "this month" rather than mixing in old historical averages.
  const catAvg = useMemo(()=> Object.keys(CATS).map(cat => {
    const hs = habitRates.filter(h => h.cat === cat && h.scope === "period");
    return {
      cat,
      avg:   wAvg(hs),
      color: CATS[cat].color,
      icon:  CATS[cat].icon,
      count: hs.length,
    };
  }).filter(c => c.count > 0).sort((a,b)=>b.avg-a.avg), [habitRates]);

  const prevCatAvg = useMemo(()=>{
    const map = {};
    Object.keys(CATS).forEach(cat => {
      const hs = prevHabitRates.filter(h => h.cat === cat && h.scope === "period");
      map[cat] = wAvg(hs);
    });
    return map;
  }, [prevHabitRates]);

  // ─── Improvement list: bottom 5, NN-weighted (NN habits surface ~20pts earlier) ──
  // Limited to currently-ACTIVE habits with real period data — improvement
  // suggestions must be actionable. Inactive habits remain visible in the
  // list above but are not surfaced here.
  const improvementList = useMemo(()=>
    habitRates
      .filter(h => h.active !== false && h.scope === "period" && h.total >= 3 && h.rate < 80)
      .map(h => ({...h, adjusted: h.rate - (h.nn ? 20 : 0)}))
      .sort((a,b) => a.adjusted - b.adjusted)
      .slice(0, 5)
  , [habitRates]);


  return (
    <div style={{display:"flex",flexDirection:"column",gap:14,animation:"fadeIn .3s"}}>
      {/* L'ORDRE DE LA PAGE, et c'est tout le sujet de cette refonte :
          1. la revue de la période, avec les conseils — « comment je vais » ;
          2. les soirs, pour que le rituel du soir rende quelque chose ;
          3. les tâches ;
          4. les liens, « qu'est-ce qui marche chez moi » ;
          5. le détail du mois, replié, pour « montre-moi tout ».
          Avant, la page s'ouvrait sur le héros du mois et le récap arrivait
          au deuxième écran : Nour a cru qu'il n'avait pas de revue. */}
      <RecapSection habits={habits} completions={completions} journal={journal}
                    workSess={workSess} sportLog={sportLog} finance={finance}
                    health={health} body={body} streaks={streaks} score={score}
                    activeDayKey={activeDayKey}
                    echelle={echelle} setEchelle={setEchelle}
                    recul={recul} setRecul={setRecul} conseils={conseils}/>

      <CorpsSection semaines={semaines} ouvrirSemaine={ouvrirSemaine}/>

      <SoirsSection journal={journal} jours={P.ecoules} joursAvant={P.joursAvant}/>

      <TachesSection tasks={tasks} jours={P.ecoules} ancre={ancreRevue}/>

      {/* LE DÉTAIL DU MOIS, replié. Tout ce qui suit est juste et utile — et
          faisait huit écrans que personne n'ouvrait jamais, parce qu'ils
          arrivaient AVANT la réponse à « comment je vais ». Replié, le bloc
          reste à un geste, et la page s'ouvre sur ce qu'on vient y chercher. */}
      <Replie titre="Le détail du mois"
              sous="Le calendrier, chaque habitude, la comparaison d'un mois à l'autre">
      <PageHero
        titre={monthName}
        valeur={<>{stats.avg}<span className="hero-pct">%</span></>}
        force={Math.max(0, Math.min(1, stats.avg / 100))}
        sous={(() => {
          // « Pas de données précédentes » uniquement si le mois d'avant est
          // VRAIMENT vide. Les anciens contrôles regardaient les scores
          // calculés et rataient les mois où tout était coché à faux ; on
          // regarde donc les objets stockés eux-mêmes.
          const cutoff = profile?.dataStartDate || "";
          const hasPrev = prevPeriodDays.some(dk => {
            if (cutoff && dk < cutoff) return false;
            const c = completions[dk];
            if (c && Object.keys(c).length > 0) return true;
            const b = body[dk];
            if (b && Object.keys(b).length > 0) return true;
            if ((workSess||[]).some(s => s.date === dk)) return true;
            return false;
          });
          if (!hasPrev) return `${periodDays.length} jour${periodDays.length>1?"s":""} · rien avant pour comparer`;
          const sign = diff > 0 ? "+" : diff < 0 ? "−" : "±";
          return `${periodDays.length} jour${periodDays.length>1?"s":""} · ${sign}${Math.abs(diff)} points vs ${prevMonthName}`;
        })()}>

        <div className="analyse-faits">
          <div><b>{stats.perfectDays}</b><span>jours parfaits</span></div>
          <div><b>{stats.best?.pct||0}%</b><span>meilleur jour</span></div>
          <div><b>{stats.scores.filter(x=>x.pct>=70).length}</b><span>jours au-dessus de 70%</span></div>
        </div>

        <div style={{marginTop:16}}>
          <Sparkline data={stats.scores.map(s=>s.pct)} color={C.gold} h={54}/>
        </div>

        <div className="hero-actions">
          <button onClick={()=>setMonthOffset(o=>o-1)} className="hero-btn" title="Mois précédent" style={{flex:"0 0 52px"}}>
            <Icon name="chevL" size={15}/>
          </button>
          <button onClick={()=>setMonthOffset(0)} disabled={monthOffset===0} className="hero-btn"
            style={{opacity:monthOffset===0?.45:1}}>Mois en cours</button>
          <button onClick={()=>setMonthOffset(o=>Math.min(0,o+1))} disabled={!canGoForward} className="hero-btn"
            title="Mois suivant" style={{flex:"0 0 52px",opacity:canGoForward?1:.45}}>
            <Icon name="chevR" size={15}/>
          </button>
        </div>

        <div style={{display:"flex",justifyContent:"center",marginTop:10}}>
          <button onClick={()=>setCompare(c=>!c)} className="hero-chip hero-chip-btn"
            style={compare?{background:C.gold,color:ON_GOLD,borderColor:"transparent"}:undefined}>
            <Icon name={compare?"trendUp":"bar"} size={12}/> {compare?"Masquer la comparaison":"Comparer au mois d'avant"}
          </button>
        </div>
      </PageHero>

      <LiensSection habits={habits} completions={completions} journal={journal}
                    workSess={workSess} finance={finance} health={health} body={body}
                    streaks={streaks} sportLog={sportLog} score={score}
                    activeDayKey={activeDayKey}/>

      {/* Compare block */}
      {compare && (
        <Card style={{border:`1px solid ${C.gold}30`,background:`linear-gradient(135deg, ${C.gold}08, transparent)`}}>
          <div style={{fontSize:11,fontWeight:700,color:C.gold,letterSpacing:0.8,marginBottom:14,display:"inline-flex",alignItems:"center",gap:6,textTransform:"uppercase"}}>
            <Icon name="bar" size={12}/> Comparaison · <span style={{color:C.text2,textTransform:"capitalize"}}>{monthName}</span> vs <span style={{color:C.text3,textTransform:"capitalize"}}>{prevMonthName}</span>
          </div>

          {/* Headline metrics deltas */}
          <div style={{display:"grid",gridTemplateColumns:"repeat(auto-fit, minmax(130px, 1fr))",gap:8,marginBottom:16}}>
            <CompareMetric label="Score"         cur={stats.avg}          prev={prevStats.avg}          suffix="%"/>
            <CompareMetric label="Jours parfaits" cur={stats.perfectDays}  prev={prevStats.perfectDays}  suffix=""/>
            <CompareMetric label="Focus"          cur={Math.round(stats.workMin/60*10)/10}  prev={Math.round(prevStats.workMin/60*10)/10} suffix="h"/>
            {(stats.avgSleep !== "—" || prevStats.avgSleep !== "—") && <CompareMetric label="Sommeil"        cur={stats.avgSleep}     prev={prevStats.avgSleep}     suffix="h"/>}
          </div>

          {/* Per-category deltas */}
          {catAvg.length>0 && (
            <>
              <div style={{fontSize:11,color:C.text4,fontWeight:600,letterSpacing:0.6,marginBottom:8}}>PAR CATÉGORIE</div>
              {catAvg.map(c => {
                const prev = prevCatAvg[c.cat] || 0;
                const d = c.avg - prev;
                return (
                  <div key={c.cat} style={{display:"flex",alignItems:"center",gap:10,padding:"7px 0",borderBottom:`1px solid ${C.border}`}}>
                    <Icon name={c.icon} size={13} color={c.color}/>
                    <span style={{flex:1,fontSize:13,fontWeight:500}}>{c.cat}</span>
                    <span style={{fontSize:11,color:C.text4,fontWeight:500,minWidth:44,textAlign:"right"}}>{prev}%</span>
                    <Icon name="chevR" size={11} color={C.text4}/>
                    <span style={{fontSize:13,fontWeight:700,color:c.color,minWidth:44,textAlign:"right"}}>{c.avg}%</span>
                    <span style={{fontSize:11,fontWeight:700,color:d>=0?C.green:C.red,minWidth:44,textAlign:"right",display:"inline-flex",alignItems:"center",justifyContent:"flex-end",gap:2}}>
                      <Icon name={d>=0?"trendUp":"trendDown"} size={10}/>{d>0?"+":""}{d}
                    </span>
                  </div>
                );
              })}
            </>
          )}

          {/* Habit-level improved / declined / stable */}
          {habitDeltas.length > 0 && (() => {
            const improved = habitDeltas.filter(h => h.delta > 3).sort((a,b)=>b.delta-a.delta).slice(0,5);
            const declined = habitDeltas.filter(h => h.delta < -3).sort((a,b)=>a.delta-b.delta).slice(0,5);
            const stable   = habitDeltas.filter(h => h.delta != null && Math.abs(h.delta) <= 3).length;
            return (
              <div style={{marginTop:16,display:"grid",gridTemplateColumns:"1fr 1fr",gap:10}}>
                <div>
                  <div style={{fontSize:11,fontWeight:700,color:C.green,letterSpacing:0.6,marginBottom:8,display:"inline-flex",alignItems:"center",gap:4}}>
                    <Icon name="trendUp" size={11}/> EN PROGRÈS · {improved.length}
                  </div>
                  {improved.length === 0 ? (
                    <div style={{fontSize:11,color:C.text4}}>—</div>
                  ) : improved.map(h => (
                    <div key={h.id} style={{fontSize:12,padding:"4px 0",display:"flex",justifyContent:"space-between",gap:6}}>
                      <span style={{overflow:"hidden",textOverflow:"ellipsis",whiteSpace:"nowrap"}}>{h.label}</span>
                      <span style={{color:C.green,fontWeight:700,flexShrink:0}}>+{h.delta}%</span>
                    </div>
                  ))}
                </div>
                <div>
                  <div style={{fontSize:11,fontWeight:700,color:C.red,letterSpacing:0.6,marginBottom:8,display:"inline-flex",alignItems:"center",gap:4}}>
                    <Icon name="trendDown" size={11}/> EN BAISSE · {declined.length}
                  </div>
                  {declined.length === 0 ? (
                    <div style={{fontSize:11,color:C.text4}}>—</div>
                  ) : declined.map(h => (
                    <div key={h.id} style={{fontSize:12,padding:"4px 0",display:"flex",justifyContent:"space-between",gap:6}}>
                      <span style={{overflow:"hidden",textOverflow:"ellipsis",whiteSpace:"nowrap"}}>{h.label}</span>
                      <span style={{color:C.red,fontWeight:700,flexShrink:0}}>{h.delta}%</span>
                    </div>
                  ))}
                </div>
                <div style={{gridColumn:"1 / -1",fontSize:11,color:C.text4,fontWeight:500,marginTop:4}}>
                  · {stable} habitude{stable>1?"s":""} stable{stable>1?"s":""} (±3%)
                </div>
              </div>
            );
          })()}
        </Card>
      )}

      {/* Heatmap (in sync with selected month) */}
      <Card>
        <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:12,flexWrap:"wrap",gap:8}}>
          <div style={{fontSize:11,fontWeight:600,color:C.text3,letterSpacing:0.6,display:"inline-flex",alignItems:"center",gap:6}}>
            <Icon name="calendar" size={12}/> RÉGULARITÉ · <span style={{textTransform:"capitalize",color:C.text2,fontWeight:700}}>{monthName}</span>
          </div>
          {/* Reset-before-date: any day strictly before this is treated as "no data" everywhere. */}
          <div style={{display:"inline-flex",alignItems:"center",gap:6,fontSize:11,color:C.text4,fontWeight:500}}>
            <span title="Ignorer les jours avant cette date">Reset avant</span>
            <input
              type="date"
              value={profile?.dataStartDate||""}
              onChange={e=>setProfile(p=>({...p, dataStartDate:e.target.value||""}))}
              style={{background:C.bg2,border:`1px solid ${C.border2}`,borderRadius:8,color:C.text2,padding:"4px 7px",fontSize:11,outline:"none",fontFamily:FONT,colorScheme:"dark"}}/>
            {profile?.dataStartDate && (
              <button onClick={()=>setProfile(p=>({...p, dataStartDate:""}))}
                title="Annuler le reset"
                style={{background:"transparent",border:"none",color:C.text3,cursor:"pointer",padding:0,display:"inline-flex",alignItems:"center"}}>
                <Icon name="x" size={12}/>
              </button>
            )}
          </div>
        </div>
        <div style={{display:"grid",gridTemplateColumns:"repeat(7, 1fr)",gap:4,marginBottom:8}}>
          {ORDRE_SEMAINE.map(i=><div key={i} style={{fontSize:11,color:C.text4,textAlign:"center",fontWeight:600,padding:"3px 0"}}>{DAY_NAMES[i]}</div>)}
          {Array.from({length:firstDow}).map((_,i)=><div key={"e"+i}/>)}
          {fullMonthDays.map(dk=>{
            const s = score(dk);
            const today = dk === todayKey;
            const future = dk > todayKey;
            const cutoff = profile?.dataStartDate || "";
            const beforeCutoff = cutoff && dk < cutoff;
            // Before cutoff → pretend there's no data, no matter what was logged.
            const hasData = !beforeCutoff && ((completions[dk] && Object.values(completions[dk]).some(v=>v)) || body[dk]);
            const bg = (future || beforeCutoff) ? C.bg2 : heatColor(s.pct, hasData);
            const txt = (future || beforeCutoff) ? C.text4 : heatTextColor(s.pct);
            const dayNum = new Date(dk+"T12:00").getDate();
            const showInner = !future && !beforeCutoff && hasData;
            return (
              <div key={dk} title={`${fmtShort(dk)}: ${future?"—":beforeCutoff?"reset":hasData?s.pct+"%":"—"}`} className="hm-cell" style={{
                aspectRatio:"1", borderRadius:6, background:bg,
                display:"flex",flexDirection:"column",alignItems:"center",justifyContent:"center",
                color: txt,
                border: today ? `2px solid ${C.gold}` : "none",
                opacity: future?0.4:beforeCutoff?0.35:1,
                lineHeight:1, padding:"1px 2px", overflow:"hidden",
              }}>
                {showInner && (
                  <>
                    <span className="hm-day" style={{fontSize:12,fontWeight:700,letterSpacing:-0.2}}>{dayNum}</span>
                    <span className="hm-pct" style={{fontSize:11,fontWeight:700,opacity:0.92,marginTop:1,letterSpacing:-0.1,fontVariantNumeric:"tabular-nums"}}>{s.pct}%</span>
                  </>
                )}
              </div>
            );
          })}
        </div>
        <div style={{display:"flex",gap:6,marginTop:14,alignItems:"center",fontSize:11,color:C.text4,flexWrap:"wrap"}}>
          <span style={{fontWeight:600}}>Faible</span>
          {[0, 25, 45, 65, 80, 95].map(v => <div key={v} style={{width:14,height:14,borderRadius:3,background:heatColor(v, v>0)}}/>)}
          <span style={{fontWeight:600}}>Élevé</span>
          <div style={{flex:1}}/>
          {isCurrentMonth && <div style={{display:"inline-flex",alignItems:"center",gap:4}}><div style={{width:10,height:10,borderRadius:3,border:`2px solid ${C.gold}`}}/> Aujourd'hui</div>}
        </div>
      </Card>

      {/* KPI row (synced) — every value is real or shows "—" when no data exists. */}
      <div style={{display:"grid",gridTemplateColumns:"repeat(auto-fit, minmax(140px, 1fr))",gap:8}}>
        {(() => {
          const hasFocus  = stats.workMin > 0;
          const hasEnergy = stats.avgEnergy !== "—";
          const hasSleep  = stats.avgSleep  !== "—";
          return [
            {l:"Focus",            v: hasFocus  ? fmtMin(stats.workMin) : "—",       c:C.gold,  icon:"clock",    tip:"Total des sessions de focus enregistrées sur la période."},
            {l:"Énergie moyenne",  v: hasEnergy ? `${stats.avgEnergy}/10` : "—",     c:C.gold,  icon:"activity", tip:"Moyenne de ton niveau d'énergie quotidien (échelle 0–10)."},
            {l:"Sommeil moyen",    v: hasSleep  ? `${stats.avgSleep}h` : "—",        c:C.green, icon:"moon",     tip:"Moyenne des durées de sommeil enregistrées.", cache: !hasSleep},
            {l:"Jours ≥ 90 %",     v: String(stats.perfectDays),                     c:C.green, icon:"target",   tip:"Nombre de jours où le score quotidien a atteint 90 % ou plus."},
          ].filter(m => !m.cache).map(m => (
            <Card key={m.l} style={{padding:14,textAlign:"center"}} title={m.tip}>
              <Icon name={m.icon} size={14} color={m.c} style={{marginBottom:6}}/>
              <div style={{fontSize:22,fontWeight:800,color:m.v==="—"?C.text4:m.c,letterSpacing:-0.5}}>{m.v}</div>
              <div style={{fontSize:11,fontWeight:600,color:C.text4,marginTop:2}}>{m.l}</div>
            </Card>
          ));
        })()}
      </div>

      {/* Category breakdown (synced) */}
      {catAvg.length > 0 && (
        <Card>
          <div style={{fontSize:11,fontWeight:600,color:C.text3,letterSpacing:0.6,marginBottom:12,textTransform:"uppercase"}}>
            Par catégorie · {monthName}
          </div>
          {catAvg.map(c=>(
            <div key={c.cat} style={{marginBottom:12}}>
              <div style={{display:"flex",justifyContent:"space-between",fontSize:13,marginBottom:5,alignItems:"center"}}>
                <span style={{display:"inline-flex",alignItems:"center",gap:8,fontWeight:500}}><Icon name={c.icon} size={13} color={c.color}/>{c.cat}</span>
                <span style={{fontWeight:700,color:c.color,letterSpacing:-0.2}}>{c.avg}%</span>
              </div>
              <PBar value={c.avg} color={c.color} h={6}/>
            </div>
          ))}
        </Card>
      )}

      {/* Habit rates (synced) */}
      <Card>
        <div style={{fontSize:11,fontWeight:600,color:C.text3,letterSpacing:0.6,marginBottom:8,textTransform:"uppercase"}}>
          Habitudes · {monthName}
        </div>
        <div style={{fontSize:11,color:C.text4,marginBottom:12,lineHeight:1.5}}>
          Taux de complétion sur {periodDays.length} jour{periodDays.length>1?"s":""}, uniquement depuis la première complétion de chaque habitude.
        </div>
        <div style={{display:"flex",gap:6,flexWrap:"wrap",marginBottom:14}}>
          <FilterChip active={filter==="all"} onClick={()=>setFilter("all")}>Toutes</FilterChip>
          {Object.keys(CATS).map(cat=>(
            <FilterChip key={cat} active={filter===cat} onClick={()=>setFilter(cat)} color={CATS[cat].color}>
              <Icon name={CATS[cat].icon} size={11} color={filter===cat?CATS[cat].color:C.text3}/> {cat}
            </FilterChip>
          ))}
        </div>
        {filtered.map((h,i)=>{
          const hasStats = h.total > 0;
          const isInactive = h.active === false;
          const isLifetime = h.scope === "lifetime";
          const rateColor = !hasStats ? C.text4 : h.rate>=80 ? C.green : h.rate>=50 ? C.gold : C.red;
          return (
            <div key={h.id} style={{marginBottom:12,opacity:hasStats?1:0.45}}>
              <div style={{display:"flex",justifyContent:"space-between",fontSize:13,marginBottom:4}}>
                <div style={{display:"flex",gap:8,alignItems:"center",flex:1,minWidth:0}}>
                  <span style={{color:C.text4,fontSize:11,width:18,flexShrink:0,fontWeight:500}}>{i+1}</span>
                  <span style={{fontWeight:500,overflow:"hidden",textOverflow:"ellipsis",whiteSpace:"nowrap",textDecoration:isInactive?"line-through":"none",color:isInactive?C.text3:undefined}}>{h.label}</span>
                  {h.nn && <Badge color={C.red}>NN</Badge>}
                  {isInactive && <Badge color={C.grey}>Inactive</Badge>}
                </div>
                <span style={{fontWeight:700,color:rateColor,marginLeft:8,letterSpacing:-0.2}}>
                  {hasStats ? `${h.rate}%` : "—"}
                </span>
              </div>
              <PBar value={hasStats?h.rate:0} color={rateColor} h={4}/>
              {hasStats && (
                <div style={{fontSize:11,color:C.text4,marginTop:3,fontWeight:500}}>
                  {isLifetime ? "Cumul historique · " : ""}
                  {h.done}/{h.total} jour{h.total>1?"s":""} actif{h.total>1?"s":""}
                  {h.firstSeen && ` · 1ʳᵉ complétion ${fmtShort(h.firstSeen)}`}
                </div>
              )}
            </div>
          );
        })}
      </Card>

      {/* Improvement list: NN-weighted bottom 5 (synced) */}
      {improvementList.length > 0 && (
        <Card style={{border:`1px solid ${C.red}30`}}>
          <div style={{fontSize:11,fontWeight:600,color:C.red,letterSpacing:0.6,marginBottom:4,display:"inline-flex",alignItems:"center",gap:6,textTransform:"uppercase"}}>
            <Icon name="alert" size={12}/> À améliorer · {monthName}
          </div>
          <div style={{fontSize:11,color:C.text4,marginBottom:10,fontWeight:500}}>
            Classement pondéré : les non-négociables remontent de +20 points dans la priorité.
          </div>
          {improvementList.map(h=>(
            <div key={h.id} style={{display:"flex",justifyContent:"space-between",alignItems:"center",padding:"9px 0",borderBottom:`1px solid ${C.border}`,gap:8}}>
              <div style={{display:"flex",gap:6,alignItems:"center",flex:1,minWidth:0}}>
                <div style={{fontSize:13,fontWeight:500,overflow:"hidden",textOverflow:"ellipsis",whiteSpace:"nowrap"}}>{h.label}</div>
                {h.nn && <Badge color={C.red}>NN</Badge>}
                <span style={{color:C.text4,fontSize:11}}>· {h.cat}</span>
              </div>
              <Badge color={C.red}>{h.rate}%</Badge>
            </div>
          ))}
        </Card>
      )}
      </Replie>
    </div>
  );
}

// Compact compare-metric block (current vs prev + delta arrow)
const CompareMetric = ({label, cur, prev, suffix}) => {
  const curN = typeof cur === "number" ? cur : parseFloat(cur);
  const prevN = typeof prev === "number" ? prev : parseFloat(prev);
  const hasDelta = !isNaN(curN) && !isNaN(prevN);
  const d = hasDelta ? Math.round((curN - prevN) * 10) / 10 : null;
  const up = d != null && d >= 0;
  return (
    <div style={{background:C.card2,border:`1px solid ${C.border}`,borderRadius:10,padding:"10px 12px"}}>
      <div style={{fontSize:11,color:C.text4,fontWeight:600,letterSpacing:0.4,textTransform:"uppercase"}}>{label}</div>
      <div style={{display:"flex",alignItems:"baseline",gap:6,marginTop:4}}>
        <div style={{fontSize:18,fontWeight:800,color:C.text,letterSpacing:-0.4}}>{cur}{suffix}</div>
        <div style={{fontSize:11,color:C.text4,fontWeight:500}}>vs {prev}{suffix}</div>
      </div>
      {d != null && (
        <div style={{fontSize:11,fontWeight:700,color:up?C.green:C.red,marginTop:3,display:"inline-flex",alignItems:"center",gap:3}}>
          <Icon name={up?"trendUp":"trendDown"} size={10}/>{up?"+":""}{d}{suffix}
        </div>
      )}
    </div>
  );
};

// ═══════════════════════════════════════════════════════════════════════════════
// AI AGENT (actionable + sport tracking)
// ═══════════════════════════════════════════════════════════════════════════════

// Sport keywords for natural language detection
const SPORT_KEYWORDS = [
  {type:"Course",   re:/\b(cours[eu]|run(?:ning|)|jog|footing)\b/i},
  {type:"Gym",      re:/\b(gym|muscu(?:lation|)|pecs?|chest|dos|back|bras|arms|leg|jambes?|workout|seance)\b/i},
  {type:"Boxe",     re:/\b(bo?xe?|boxing|sparring|sacs?|sac de frappe|round)/i},
  {type:"Vélo",     re:/\b(v[eé]lo|bike|cycling|cyclisme)\b/i},
  {type:"Natation", re:/\b(nat[ae]tion|swim|piscine|nag[eé])/i},
  {type:"Yoga",     re:/\b(yoga|stretch|[eé]tirement)/i},
  {type:"Marche",   re:/\b(march[eé]|walk|randonn[eé]e)\b/i},
];

const detectSport = (msg) => {
  const hit = SPORT_KEYWORDS.find(s => s.re.test(msg));
  if (!hit) return null;
  // distance (km)
  const distM = msg.match(/(\d+(?:[.,]\d+)?)\s*k(?:m|ilom)/i);
  // duration (min / h)
  const durMinM = msg.match(/(\d+)\s*(?:min|minutes?)\b/i);
  const durHM = msg.match(/(\d+(?:[.,]\d+)?)\s*h(?:eures?|)\b/i);
  // rounds
  const roundM = msg.match(/(\d+)\s*(?:rounds?|reprises?)/i);
  // intensity words
  let intensity = 3;
  if (/intense|dur|hard|max|pr|record/i.test(msg)) intensity = 5;
  else if (/facile|easy|light|chill|recup/i.test(msg)) intensity = 2;
  else if (/moyen|medium|normal/i.test(msg)) intensity = 3;

  const distance = distM ? parseFloat(distM[1].replace(",",".")) : 0;
  let duration = 0;
  if (durMinM) duration = parseInt(durMinM[1],10);
  else if (durHM) duration = Math.round(parseFloat(durHM[1].replace(",","."))*60);

  return {
    type: hit.type,
    distance,
    duration,
    intensity,
    rounds: roundM ? parseInt(roundM[1],10) : 0,
    notes: msg.length > 120 ? msg.slice(0,120)+"…" : msg,
  };
};

// Mock AI fallback — triggered silently when the AI endpoint is unreachable.
// Uses real user data to produce coherent, contextual replies without network.
function mockReply(msg, sc, bodyT, tasks, sportLog, habits, nuitH) {
  const m = msg.toLowerCase();
  const activeTasks = (tasks||[]).filter(t=>!t.done);
  const urg = activeTasks.filter(t=>normPrio(t.priority||t.urgency)==="high");
  const recentSport = (sportLog||[]).slice(0,3);

  if (/bonjour|salut|hello|hey|coucou/.test(m))
    return `Salut. Score du jour : **${sc.pct}%** (${sc.done}/${sc.total}). ${sc.nnOk?"Les non-négos tiennent.":"⚠ Un non-négo est cassé."} Tu veux analyser ta journée ou ajouter une tâche ?`;

  if (/analyse|7 jours|semaine|7 derniers/.test(m))
    return `Analyse rapide :\n• Score du jour : **${sc.pct}%**\n• Non-négo : ${sc.nnDone}/${sc.nnTotal}\n• Sommeil : ${nuitH != null ? `${Math.round(nuitH * 10) / 10}h` : "pas encore mesur\u00e9"}\n• Tâches actives : ${activeTasks.length} (dont ${urg.length} urgentes)\n• Sport récent : ${recentSport.length} séance${recentSport.length>1?"s":""}\n\n${sc.pct>=80?"Momentum solide — continue.":sc.pct>=60?"Correct. Verrouille les non-négos demain.":"Priorité : lock les non-négos avant tout le reste."}`;

  if (/priorité|urgent|important|aujourd'?hui/.test(m)) {
    if (urg.length === 0) return activeTasks.length ? `Aucune tâche urgente. Tu as ${activeTasks.length} tâches actives — attaque la première : **${activeTasks[0].title}**.` : "Aucune tâche urgente ni active. Journée ouverte — concentre-toi sur les non-négos.";
    return `Priorités du jour (${urg.length} urgentes) :\n${urg.slice(0,5).map((t,i)=>`${i+1}. **${t.title}**${t.project?` · ${t.project}`:""}`).join("\n")}\n\nCommence par la 1.`;
  }

  if (/sommeil|sleep|dormi|fatigue/.test(m)) {
    // Le texte renvoyait vers « coucher + réveil en haut de Today » : cet
    // écran n'existe plus depuis le 6 décembre 2026. Dire la vérité — la
    // nuit vient de la montre — au lieu d'envoyer Nour chercher un bouton
    // qu'il ne trouvera pas.
    const h = nuitH != null ? Math.round(nuitH * 10) / 10 : null;
    if (!h) return "Je ne suis pas ton sommeil en ce moment, donc je n'ai pas de chiffre fiable à te donner.";
    if (h >= 7.5) return `**${h}h** de sommeil — parfait. Tu as le carburant pour performer.`;
    if (h >= 6) return `**${h}h** — acceptable mais pas optimal. Vise 7h30 min.`;
    return `**${h}h** — dette de sommeil. Couche-toi 30min plus tôt ce soir.`;
  }

  if (/sport|entr[aâ]in|workout|training/.test(m)) {
    if (!recentSport.length) return "Aucune séance loggée récemment. Tape par ex. *\"j'ai couru 5km\"* ou *\"séance boxe 6 rounds\"* pour logger.";
    return `Dernières séances :\n${recentSport.map(s=>`• ${s.type} · ${s.date}${s.distance?` · ${s.distance}km`:""}${s.duration?` · ${s.duration}min`:""} · intensité ${s.intensity}/5`).join("\n")}`;
  }

  if (/conseil|aide|tip|recommande/.test(m)) {
    const weak = (habits||[]).filter(h=>h.nn).slice(0,3).map(h=>h.label).join(", ");
    return `Focus simple :\n1. Ferme les non-négos d'abord${weak?` (${weak})`:""}\n2. Un bloc focus de 90min avant midi\n3. Sommeil avant 23h\n\nLa discipline sur ces 3 points fait 80% des résultats.`;
  }

  return `Je peux toujours exécuter des commandes sans réseau :\n• *ajoute une tâche : ...*\n• *crée une habitude : ...*\n• *j'ai couru 5km* (tracking sport auto)\n• *mes priorités* · *analyse ma semaine* · *mon sommeil*`;
}

// ─── Backend IA : via notre propre relais /api/ai ────────────────────────────
// On n'appelle PLUS le fournisseur directement depuis le navigateur. Depuis
// décembre 2026 Pollinations répond « Missing Turnstile token » (403) à tout
// appel venant d'une page web ; le même appel passe depuis un serveur. Le
// relais vit dans api/ai.js (fonction Vercel en production, middleware Vite en
// développement — le même fichier dans les deux cas).
// VITE_AI_API_URL reste possible pour viser un autre endpoint, mais attention :
// tout ce qui est préfixé VITE_ est visible dans le bundle. Une clé se pose
// côté serveur, dans AI_API_KEY, jamais ici.
const AI_URL   = import.meta.env.VITE_AI_API_URL   || "/api/ai";
// Le navigateur ne choisit PLUS le modèle : c'est le relais qui tranche.
// Une page ouverte depuis des jours garde son ancien bundle, donc un nom écrit
// ici survit à sa correction — et le 18 décembre 2026 c'est exactement ce qui
// a cassé l'analyse du soir, l'alias "openai" ayant cessé d'exister chez le
// fournisseur. VITE_AI_MODEL reste là pour forcer un modèle en essai.
const AI_MODEL = import.meta.env.VITE_AI_MODEL || null;

async function callAI({system, history, signal}) {
  const messages = [
    { role: "system", content: system },
    ...history.map(m => ({ role: m.role, content: m.content })),
  ];
  const res = await fetch(AI_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ...(AI_MODEL ? { model: AI_MODEL } : {}), messages, max_tokens: 500 }),
    signal,
  });
  if (!res.ok) {
    // Le relais nous renvoie un objet d'erreur structuré. On le rattache à
    // l'exception pour que l'appelant puisse distinguer « limite atteinte,
    // réessaie dans 20 s » d'une vraie panne.
    let info = {};
    try { info = await res.json(); } catch { /* réponse non JSON */ }
    const err = new Error(info.error || `HTTP ${res.status}`);
    err.status = res.status;
    err.code = info.code || null;
    err.retryAfter = info.retryAfter || null;
    throw err;
  }
  const data = await res.json();
  return (
    data?.choices?.[0]?.message?.content ||
    data?.content ||
    (typeof data === "string" ? data : "")
  );
}

// ─── Voice input hook (Web Speech API, FR) ───────────────────────────────────
function useVoiceInput({ onResult, lang = "fr-FR" } = {}) {
  const [state, setState] = useState("idle"); // idle | recording | processing
  const [partial, setPartial] = useState("");
  const recRef = useRef(null);

  const supported = typeof window !== "undefined" &&
    !!(window.SpeechRecognition || window.webkitSpeechRecognition);

  const start = useCallback(() => {
    if (!supported) return;
    const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
    const rec = new SR();
    rec.lang = lang;
    rec.interimResults = true;
    rec.continuous = false;
    let finalText = "";

    rec.onresult = (e) => {
      let interim = "";
      for (let i = e.resultIndex; i < e.results.length; i++) {
        const t = e.results[i][0].transcript;
        if (e.results[i].isFinal) finalText += t;
        else interim += t;
      }
      setPartial(finalText + interim);
    };
    rec.onerror = () => { setState("idle"); setPartial(""); };
    rec.onend = () => {
      const text = (finalText || "").trim();
      setState("idle");
      setPartial("");
      if (text && onResult) onResult(text);
    };

    recRef.current = rec;
    try { rec.start(); setState("recording"); }
    catch { setState("idle"); }
  }, [supported, lang, onResult]);

  const stop = useCallback(() => {
    if (recRef.current) {
      setState("processing");
      try { recRef.current.stop(); } catch {/*noop*/}
    }
  }, []);

  useEffect(() => () => {
    try { recRef.current?.stop(); } catch {/*noop*/}
  }, []);

  return { supported, state, partial, start, stop };
}

// ─── Dictée longue (Web Speech API) ──────────────────────────────────────────
// `useVoiceInput` au-dessus sert aux commandes courtes de l'agent : une phrase,
// puis il coupe. Le debrief du soir dure 5 à 15 minutes, et le navigateur coupe
// la reconnaissance tout seul après quelques secondes de silence. On relance
// donc une nouvelle session à chaque `onend` tant que l'utilisateur n'a pas
// appuyé sur stop. Chaque bout de phrase définitif est remonté par `onChunk`
// et ajouté au texte : rien n'est gardé en mémoire volatile, donc une coupure
// réseau ou un onglet qui se recharge ne perd que la phrase en cours.
function useDictation({ lang = "fr-FR" } = {}) {
  const [recording, setRecording] = useState(false);
  const [partial, setPartial] = useState("");
  const [error, setError] = useState("");
  const recRef = useRef(null);
  const wantRef = useRef(false);
  const chunkRef = useRef(null);

  const supported = typeof window !== "undefined" &&
    !!(window.SpeechRecognition || window.webkitSpeechRecognition);

  const start = useCallback((onChunk) => {
    if (!supported || wantRef.current) return;
    chunkRef.current = onChunk;
    wantRef.current = true;
    setError("");
    const SR = window.SpeechRecognition || window.webkitSpeechRecognition;

    const spin = () => {
      const rec = new SR();
      rec.lang = lang;
      rec.interimResults = true;
      rec.continuous = true;

      rec.onresult = (e) => {
        let interim = "", final = "";
        for (let i = e.resultIndex; i < e.results.length; i++) {
          const t = e.results[i][0].transcript;
          if (e.results[i].isFinal) final += t; else interim += t;
        }
        if (final.trim()) chunkRef.current?.(final.trim());
        setPartial(interim);
      };

      rec.onerror = (e) => {
        // not-allowed / service-not-allowed = refus explicite : inutile d'insister.
        // no-speech / network / aborted = incidents normaux d'une longue dictée,
        // onend relancera.
        if (e?.error === "not-allowed" || e?.error === "service-not-allowed") {
          wantRef.current = false;
          setError("Le micro est bloqué. Autorise-le dans les réglages du navigateur.");
        }
      };

      rec.onend = () => {
        setPartial("");
        if (!wantRef.current) { setRecording(false); return; }
        try { spin(); } catch { wantRef.current = false; setRecording(false); }
      };

      recRef.current = rec;
      rec.start();
    };

    try { spin(); setRecording(true); }
    catch { wantRef.current = false; setRecording(false); }
  }, [supported, lang]);

  const stop = useCallback(() => {
    wantRef.current = false;
    try { recRef.current?.stop(); } catch { /* noop */ }
    setRecording(false);
    setPartial("");
  }, []);

  useEffect(() => () => {
    wantRef.current = false;
    try { recRef.current?.stop(); } catch { /* noop */ }
  }, []);

  return { supported, recording, partial, error, start, stop };
}

// ─── AgentChat: the chat panel itself (used inside FloatingAgent) ────────────
function AgentChat({habits,setHabits,completions,toggle,body,health,tasks,setTasks,profile,score,activeDayKey,sportLog,setSportLog,goals}) {
  const [msgs, setMsgs] = useState([]);
  const [input, setInput] = useState("");
  const [loading, setLoading] = useState(false);
  const abortRef = useRef(null);
  const bottom = useRef(null);

  useEffect(()=>bottom.current?.scrollIntoView({behavior:"smooth"}),[msgs,loading]);
  useEffect(()=> () => abortRef.current?.abort(), []);

  const parseAction = (msg) => {
    const m = msg.toLowerCase().trim();
    let r = msg.match(/^(?:ajoute|crée|create|add)\s+(?:une\s+)?t[âa]che\s*[:-]?\s+(.+)$/i);
    if (r) return {type:"add_task", title: r[1].trim()};
    r = msg.match(/^(?:ajoute|crée|create|add)\s+(?:une\s+)?(?:habitude|routine)\s*[:-]?\s+(.+)$/i);
    if (r) {
      const rest = r[1].trim();
      let cat = "Discipline";
      for (const k of Object.keys(CATS)) if (m.includes(k.toLowerCase())) cat = k;
      return {type:"add_habit", label: rest, cat, nn: /non.?n[ée]go/.test(m), freq:"daily"};
    }
    r = msg.match(/^(?:supprime|enlève|retire|remove|delete)\s+(?:l['’]\s*)?(?:habitude|routine)\s*[:-]?\s+(.+)$/i);
    if (r) return {type:"remove_habit", label: r[1].trim()};
    r = msg.match(/^(?:retire|enlève|supprime)\s+(.+?)\s+(?:le\s+)?(dimanche|lundi|mardi|mercredi|jeudi|vendredi|samedi)s?$/i);
    if (r) {
      const day = ["dimanche","lundi","mardi","mercredi","jeudi","vendredi","samedi"].indexOf(r[2].toLowerCase());
      return {type:"remove_habit_day", label: r[1].trim(), day};
    }
    r = msg.match(/^(?:marque|rend[rs]?)\s+(.+?)\s+(?:comme\s+)?non[-\s]?n[ée]go(?:ciable)?$/i);
    if (r) return {type:"toggle_nn", label: r[1].trim()};
    r = msg.match(/^(?:valide|complete|coche|marque)\s+(.+?)(?:\s+(?:aujourd'?hui|today))?$/i);
    if (r && !/^(?:valide|complete|coche|marque)\s*$/i.test(msg)) {
      return {type:"complete_habit", label: r[1].trim()};
    }
    const sport = detectSport(msg);
    if (sport) {
      const {type:sportType, ...rest} = sport;
      return {type:"log_sport", sportType, ...rest};
    }
    return null;
  };

  const executeAction = (action) => {
    if (!action) return null;
    try {
      if (action.type === "add_task") {
        setTasks(p => [...(p||[]), {id:Date.now().toString(), title:action.title, priority:"medium", project:"", done:false, createdAt:todayStr()}]);
        return `✓ Tâche ajoutée : **${action.title}**`;
      }
      if (action.type === "add_habit") {
        setHabits(p => [...(p||[]), {id:"h"+Date.now(), label:action.label, cat:normCat(action.cat), freq:action.freq||"daily", nn:!!action.nn}]);
        return `✓ Habitude créée : **${action.label}** (${action.cat})${action.nn?" · non-négociable":""}`;
      }
      if (action.type === "remove_habit") {
        const target = habits.find(h => h.label.toLowerCase().includes(action.label.toLowerCase()));
        if (!target) return `Habitude "${action.label}" non trouvée.`;
        setHabits(p => (p||[]).filter(h => h.id !== target.id));
        return `✓ Habitude supprimée : **${target.label}**`;
      }
      if (action.type === "remove_habit_day") {
        const target = habits.find(h => h.label.toLowerCase().includes(action.label.toLowerCase()));
        if (!target) return `Habitude "${action.label}" non trouvée.`;
        const days = (target.days || []).filter(d => d !== action.day);
        setHabits(p => (p||[]).map(h => h.id===target.id ? {...h, freq:"specific", days} : h));
        return `✓ **${target.label}** retiré des ${DAY_FULL[action.day].toLowerCase()}s`;
      }
      if (action.type === "toggle_nn") {
        const target = habits.find(h => h.label.toLowerCase().includes(action.label.toLowerCase()));
        if (!target) return `Habitude "${action.label}" non trouvée.`;
        setHabits(p => (p||[]).map(h => h.id===target.id ? {...h, nn:!h.nn} : h));
        return `✓ **${target.label}** ${target.nn?"n'est plus":"est maintenant"} non-négociable`;
      }
      if (action.type === "complete_habit") {
        const target = habits.find(h => h.label.toLowerCase().includes(action.label.toLowerCase()));
        if (!target) return `Habitude "${action.label}" non trouvée.`;
        if (completions[activeDayKey]?.[target.id]) return `**${target.label}** est déjà validée aujourd'hui`;
        toggle(target.id, activeDayKey);
        return `✓ **${target.label}** validée aujourd'hui`;
      }
      if (action.type === "log_sport") {
        const entry = {
          id:Date.now().toString(),
          type:action.sportType || "Autre",
          date:activeDayKey,
          distance:action.distance||0,
          duration:action.duration||0,
          intensity:action.intensity||3,
          rounds:action.rounds||0,
          notes:action.notes||"",
        };
        setSportLog(p => [entry, ...(p||[])]);
        const hist = (sportLog||[]).filter(s => s.type === entry.type);
        const total = hist.length;
        const lastSame = hist[0];
        let detail = [];
        if (entry.distance) detail.push(`${entry.distance}km`);
        if (entry.duration) detail.push(`${entry.duration}min`);
        if (entry.rounds) detail.push(`${entry.rounds} rounds`);
        const detailStr = detail.length ? " · "+detail.join(" · ") : "";
        let suggestion = "";
        if (total > 0 && lastSame) {
          const days = diffDays(lastSame.date, activeDayKey);
          suggestion = `\n\n${total+1}ème séance de ${entry.type.toLowerCase()} · dernière il y a ${days}j`;
          if (entry.distance && lastSame.distance) {
            const d = entry.distance - lastSame.distance;
            suggestion += d>0?` · progression +${d.toFixed(1)}km`:d<0?` · ${d.toFixed(1)}km vs dernière`:"";
          }
        } else {
          suggestion = `\n\nPremière séance de ${entry.type.toLowerCase()} enregistrée.`;
        }
        return `✓ Séance loggée : **${entry.type}**${detailStr} · intensité ${entry.intensity}/5${suggestion}`;
      }
    } catch (e) {
      return `Erreur: ${e.message}`;
    }
    return null;
  };

  const buildCtx = useCallback(()=>{
    const sc = score(activeDayKey);
    // Le contexte envoyé à l'IA disait « Sommeil: ?h » tous les jours : il
    // lisait `body[].sleep`, que plus rien n'écrit. L'IA raisonnait donc
    // sans jamais connaître une seule nuit.
    const nuitH  = sommeilH(activeDayKey, health, body);
    const couche = coucherH(activeDayKey, health, body);
    const leve   = leverH(activeDayKey, health, body);
    const urgTasks = tasks.filter(t=>!t.done && normPrio(t.priority||t.urgency)==="high");
    const recentSport = (sportLog||[]).slice(0,5).map(s=>`${s.type} ${s.date}${s.distance?` ${s.distance}km`:""}${s.duration?` ${s.duration}min`:""}${s.rounds?` ${s.rounds}rounds`:""}`).join(" | ");
    const habitList = habits.map(h=>`${h.label} (${h.cat}${h.nn?", NN":""})`).join(", ");
    return `Tu es Growth Agent — assistant de performance. Parle français, direct et actionnable. Réponses courtes et précises (4-6 phrases max).

${PROFIL_NOUR}

CONTEXTE ${activeDayKey}:
- Score: ${sc.pct}% (${sc.done}/${sc.total}) | Non-négo: ${sc.nnDone}/${sc.nnTotal} ${!sc.nnOk?"[broken]":"OK"}
- Sommeil: ${nuitH != null ? `${Math.round(nuitH * 10) / 10}h` : "non mesuré"} (couché ${couche != null ? fmtCoucher(couche) : "?"}, levé ${leve != null ? `${Math.floor(leve)} h ${String(Math.round((leve % 1) * 60)).padStart(2, "0")}` : "?"})
- Profil: ${profile.age||"?"}a ${profile.weight||"?"}kg | Objectif: ${profile.goal||"—"}

HABITUDES: ${habitList}
SCORES 7J: ${lastN(7).map(d=>`${d.slice(5)}:${score(d).pct}%`).join(" ")}
TÂCHES URGENTES: ${urgTasks.map(t=>t.title).join(", ")||"Aucune"}
SPORT RÉCENT: ${recentSport||"Aucun"}
OBJECTIFS ${anneeEnCours()}: ${(goals||[]).filter(g=>anneeObjectif(g)===anneeEnCours()).map(g=>`[${g.level}] ${g.title}${g.target?` ${g.current||0}/${g.target} ${g.metric||""}`:""}`).join(" | ")||"Pas encore définis"}

Sois précis, basé sur les vraies données.`;
  },[score,activeDayKey,body,health,tasks,sportLog,profile,habits,goals]);

  const send = async (overrideInput) => {
    const msg = overrideInput || input;
    if (!msg.trim() || loading) return;
    const userMsg = {role:"user", content:msg};
    setMsgs(prev => [...prev, userMsg]);
    if (!overrideInput) setInput("");

    // Local action parsing first — no network needed
    const action = parseAction(msg);
    if (action) {
      const result = executeAction(action);
      if (result) {
        setMsgs(prev => [...prev, {role:"assistant", content:result, action:true}]);
        return;
      }
    }

    // Free AI endpoint — with silent fallback to mock
    setLoading(true);
    const controller = new AbortController();
    abortRef.current = controller;
    try {
      const reply = await callAI({
        system: buildCtx(),
        history: [...msgs, userMsg],
        signal: controller.signal,
      });
      const clean = (reply || "").trim();
      if (clean) {
        setMsgs(prev => [...prev, {role:"assistant", content: clean}]);
      } else {
        throw new Error("empty reply");
      }
    } catch {
      // Silent fallback — never show a raw error
      setMsgs(prev => [...prev, {role:"assistant", content: mockReply(msg, score(activeDayKey), body[activeDayKey]||{}, tasks, sportLog, habits, sommeilH(activeDayKey, health, body))}]);
    } finally {
      setLoading(false);
    }
  };

  // Voice input
  const voice = useVoiceInput({
    onResult: (text) => {
      setInput(text);
      // Auto-send after transcription
      setTimeout(() => send(text), 50);
    }
  });
  const recording = voice.state === "recording";

  const QUICK = [
    "Analyse ma semaine",
    "Mes priorités urgentes",
    "ajoute une tâche : appeler fournisseur",
  ];

  return (
    <div style={{display:"flex",flexDirection:"column",height:"100%",fontFamily:FONT}}>
      <div style={{flex:1,overflowY:"auto",display:"flex",flexDirection:"column",gap:10,padding:"4px 2px 8px"}}>
        {msgs.length === 0 && (
          <div style={{display:"flex",flexDirection:"column",gap:10,animation:"fadeIn .3s"}}>
            <div style={{textAlign:"center",padding:"20px 8px 6px"}}>
              <div style={{display:"inline-flex",width:44,height:44,borderRadius:14,background:`linear-gradient(135deg, ${C.gold}22, ${C.green}16)`,border:`1px solid ${C.gold}30`,alignItems:"center",justifyContent:"center",marginBottom:10}}>
                <Icon name="sparkles" size={20} color={C.gold}/>
              </div>
              <div style={{fontSize:18,fontWeight:700,letterSpacing:-0.4,color:C.text}}>How can I help you?</div>
              <div style={{fontSize:12,color:C.text3,marginTop:6,lineHeight:1.6}}>Écris ou parle — je peux créer des tâches, habitudes, logger tes séances sport et analyser ta performance.</div>
            </div>
            <div style={{display:"flex",flexDirection:"column",gap:6}}>
              {QUICK.map(q=>(
                <button key={q} onClick={()=>send(q)} style={{textAlign:"left",padding:"10px 14px",borderRadius:10,background:C.card2,border:`1px solid ${C.border}`,color:C.text2,fontSize:13,cursor:"pointer",fontFamily:FONT}}>{q}</button>
              ))}
            </div>
          </div>
        )}
        {msgs.map((m,i)=>(
          <div key={i} style={{display:"flex",justifyContent:m.role==="user"?"flex-end":"flex-start"}}>
            <div style={{
              maxWidth:"88%",padding:"11px 14px",
              borderRadius:m.role==="user"?"14px 14px 4px 14px":"14px 14px 14px 4px",
              background: m.role==="user" ? C.gold : m.action ? C.green+"14" : C.card,
              color: m.role==="user" ? ON_GOLD : C.text,
              border: m.role==="assistant" ? `1px solid ${m.action?C.green+"30":C.border}` : "none",
              fontSize:14,lineHeight:1.55,whiteSpace:"pre-wrap",fontFamily:FONT
            }}>
              {m.content.split(/(\*\*[^*]+\*\*)/g).map((part,i)=>
                part.startsWith("**")
                  ? <b key={i} style={{color:m.role==="user"?ON_GOLD:C.gold,fontWeight:700}}>{part.slice(2,-2)}</b>
                  : <span key={i}>{part}</span>
              )}
            </div>
          </div>
        ))}
        {loading && (
          <div style={{display:"flex"}}>
            <div style={{padding:"12px 16px",background:C.cardS,border:`1px solid ${C.border}`,borderRadius:"14px 14px 14px 4px",display:"flex",gap:5,alignItems:"center"}}>
              {[0,1,2].map(i=><span key={i} style={{width:6,height:6,borderRadius:"50%",background:C.gold,display:"inline-block",animation:`b .8s ${i*.15}s infinite`}}/>)}
            </div>
          </div>
        )}
        {recording && (
          <div style={{display:"flex",justifyContent:"center"}}>
            <div style={{padding:"10px 14px",background:C.red+"14",border:`1px solid ${C.red}40`,borderRadius:20,fontSize:12,color:C.red,fontWeight:600,display:"inline-flex",alignItems:"center",gap:8}}>
              <span style={{width:8,height:8,borderRadius:"50%",background:C.red,animation:"pulse 1.2s infinite"}}/>
              Écoute… {voice.partial && <span style={{color:C.text2,fontWeight:500,fontStyle:"italic"}}>"{voice.partial}"</span>}
            </div>
          </div>
        )}
        <div ref={bottom}/>
      </div>

      <div style={{display:"flex",gap:8,paddingTop:10,borderTop:`1px solid ${C.border}`,background:"transparent",alignItems:"center"}}>
        <input
          value={input}
          onChange={e=>setInput(e.target.value)}
          onKeyDown={e=>e.key==="Enter"&&!e.shiftKey&&send()}
          disabled={recording}
          placeholder={recording ? "Écoute en cours…" : "Message ou commande…"}
          style={{flex:1,background:C.bg2,border:`1px solid ${C.border2}`,borderRadius:10,color:C.text,padding:"11px 14px",fontSize:14,outline:"none",fontFamily:FONT}}
        />
        {voice.supported && (
          <button
            type="button"
            onClick={recording ? voice.stop : voice.start}
            disabled={loading}
            title={recording ? "Arrêter" : "Voix"}
            aria-label={recording ? "Arrêter l'enregistrement" : "Entrée vocale"}
            style={{
              width:42,height:42,borderRadius:12,
              border:`1px solid ${recording?C.red:C.border2}`,
              background: recording ? C.red+"1a" : "transparent",
              color: recording ? C.red : C.text2,
              cursor:"pointer",display:"inline-flex",alignItems:"center",justifyContent:"center",
              transition:"all .15s",flexShrink:0,fontFamily:FONT,
              animation: recording ? "pulseRing 1.4s infinite" : "none",
            }}>
            <Icon name="mic" size={18}/>
          </button>
        )}
        <button
          onClick={()=>send()}
          disabled={loading || !input.trim()}
          aria-label="Envoyer"
          style={{
            width:42,height:42,borderRadius:12,border:"none",
            background: (loading||!input.trim()) ? C.border : `linear-gradient(135deg, ${C.gold}, ${C.goldD})`,
            color:ON_GOLD,cursor:(loading||!input.trim())?"not-allowed":"pointer",
            display:"inline-flex",alignItems:"center",justifyContent:"center",
            flexShrink:0,fontFamily:FONT,transition:"all .15s"
          }}>
          <Icon name="send" size={16}/>
        </button>
      </div>
    </div>
  );
}

// ─── Global FloatingAgent: FAB + slide-up drawer, available on every page ──
function FloatingAgent({open, setOpen, ...shared}) {

  // Fermeture à l'Échap
  useEffect(() => {
    if (!open) return;
    const onKey = (e) => { if (e.key === "Escape") setOpen(false); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, setOpen]);

  return (
    <>
      {/* Floating action button — hidden while chat is open to avoid
          overlapping the send button. Use the top-right X inside the drawer to close. */}
      {!open && (
        <button
          onClick={()=>setOpen(true)}
          aria-label="Ouvrir l'assistant"
          className="growth-fab"
          style={{
            position:"fixed", zIndex:420,
            width:56, height:56, borderRadius:"50%",
            background:`linear-gradient(135deg, ${C.gold}, ${C.goldD})`,
            border:"none",
            cursor:"pointer", alignItems:"center", justifyContent:"center",
            boxShadow:"0 14px 36px -10px rgba(245,192,86,0.5), 0 0 0 4px rgba(245,192,86,0.08)",
            transition:"transform .2s cubic-bezier(.2,.8,.2,1), box-shadow .2s",
            fontFamily: FONT,
          }}>
          <Icon name="sparkles" size={22} color={ON_GOLD}/>
        </button>
      )}

      {/* Backdrop + panel */}
      {open && (
        <>
          <div
            onClick={()=>setOpen(false)}
            style={{
              position:"fixed", inset:0, zIndex:410,
              background:"rgba(0,0,0,0.55)", backdropFilter:"blur(4px)",
              animation:"fadeIn .18s ease-out",
            }}/>
          <div
            role="dialog"
            aria-label="Assistant IA"
            className="growth-agent-panel"
            onClick={e=>e.stopPropagation()}
            style={{
              position:"fixed", zIndex:415,
              background:C.card, border:`1px solid ${C.border2}`,
              display:"flex", flexDirection:"column",
              animation:"agentSlideUp .24s cubic-bezier(.2,.8,.2,1)",
              fontFamily: FONT,
            }}>
            <div style={{
              display:"flex",alignItems:"center",justifyContent:"space-between",
              padding:"14px 16px",borderBottom:`1px solid ${C.border}`
            }}>
              <div style={{display:"flex",alignItems:"center",gap:10,minWidth:0}}>
                <Icon name="sparkles" size={18} color={C.gold}/>
                <div style={{minWidth:0}}>
                  <div style={{fontWeight:700,fontSize:15,letterSpacing:-0.3,color:C.text}}>Growth Agent</div>
                  <div style={{fontSize:11,color:C.text4,fontWeight:500,letterSpacing:0.3}}>Voix · Texte · Actions</div>
                </div>
              </div>
              <IconBtn name="x" onClick={()=>setOpen(false)} size={18}/>
            </div>
            <div style={{flex:1,minHeight:0,padding:"10px 14px 14px",display:"flex",flexDirection:"column"}}>
              <AgentChat {...shared}/>
            </div>
          </div>
        </>
      )}
    </>
  );
}

// ═══════════════════════════════════════════════════════════════════════════════
// ME (HUB)
// ═══════════════════════════════════════════════════════════════════════════════

// ─── SOIR : debrief + check-in émotionnel ────────────────────────────────────
// Un seul rituel, une seule page, deux gestes :
//   1) cinq notes de 0 à 10 — cinq, pas quinze, pour que ça tienne en 20 s ;
//   2) un debrief libre, dicté ou tapé.
// Puis l'IA relit l'ensemble et propose UNE hypothèse, qu'elle soumet à Nour.
// Sa réponse est conservée et renvoyée dans les analyses suivantes : c'est ce
// qui empêche l'IA de ressasser une théorie déjà démentie.
//
// Les cinq axes s'inspirent du PANAS court (affect positif / affect négatif,
// Watson & Clark), réduit et traduit : on garde l'activation (énergie), la
// valence (humeur), la tension (affect négatif), plus deux axes propres au
// suivi de Nour (satisfaction, maîtrise). Ils sont FIXES — changer les
// questions d'un mois à l'autre rendrait les comparaisons dans le temps
// illisibles, ce qui est tout l'intérêt de les noter.
const CHECKIN = [
  {id:"energy",       l:"Énergie",      q:"Ton niveau d'énergie sur la journée",      lo:"À plat",      hi:"Plein",      pos:true},
  {id:"mood",         l:"Humeur",       q:"Comment tu t'es senti, globalement",       lo:"Mauvaise",    hi:"Excellente", pos:true},
  {id:"tension",      l:"Tension",      q:"À quel point tu t'es senti tendu, stressé",lo:"Serein",      hi:"Très tendu", pos:false},
  {id:"satisfaction", l:"Satisfaction", q:"Satisfait de ce que tu as fait aujourd'hui",lo:"Pas du tout",hi:"Totalement", pos:true},
  {id:"control",      l:"Maîtrise",     q:"Tu as mené ta journée, ou tu l'as subie",  lo:"Subie",       hi:"Menée",      pos:true},
];

// Rangée 0–10. Un tap, pas un glissement : sur téléphone le glissement rate
// une fois sur trois et transforme un geste de 2 s en corvée.
const Scale = ({value, onChange, pos}) => {
  const col = pos ? C.green : C.orange;
  return (
    <div style={{display:"flex",gap:3}}>
      {Array.from({length:11},(_,n)=>{
        const on = value === n;
        return (
          <button key={n} type="button"
            onClick={()=>onChange(on ? null : n)}
            aria-pressed={on}
            style={{
              flex:1, minWidth:0, height:34, cursor:"pointer",
              fontFamily:FONT, fontSize:11, fontWeight:on?800:600,
              color: on ? "#05070b" : C.text3,
              background: on ? col : C.bg2,
              border:`1px solid ${on ? col : C.border}`,
              borderRadius:8, padding:0,
              transition:"background .15s, color .15s, border-color .15s",
            }}>
            {n}
          </button>
        );
      })}
    </div>
  );
};

function EveningTab({journal, setJournal, body, setBody, activeDayKey, setActiveDayKey, health,
                     score, habits, completions, sportLog}) {
  // On débriefe le JOUR ACTIF, pas la date du calendrier : c'est sur le jour
  // actif que sont cochées les habitudes et enregistré le sommeil. Débriefer
  // « aujourd'hui » pendant que le reste de l'app travaille sur un autre jour
  // produirait une analyse qui parle d'une journée vide.
  const day = activeDayKey;
  const late = diffDays(day, todayStr());
  const saved0 = (journal && journal[day]) || {};

  const [marks, setMarks] = useState(saved0.checkin || {});
  const [text, setText]   = useState(saved0.text || "");
  const [ai, setAi]       = useState(saved0.ai || null);
  const [feedback, setFeedback] = useState(saved0.feedback || null);
  const [why, setWhy]     = useState(saved0.feedbackNote || "");
  const [busy, setBusy]   = useState(false);
  const [err, setErr]     = useState("");
  const [dirty, setDirty] = useState(false);

  const taRef    = useRef(null);
  const pending  = useRef({});
  const timerRef = useRef(null);
  const abortRef = useRef(null);

  // Enregistrement différé. On n'écrit pas à chaque frappe (chaque écriture est
  // un aller-retour Firestore) mais on n'attend pas non plus un geste explicite :
  // un debrief perdu parce que l'onglet s'est fermé, et le rituel est mort.
  const flush = useCallback(() => {
    const patch = pending.current;
    pending.current = {};
    if (!Object.keys(patch).length) return;
    setJournal(prev => ({
      ...(prev || {}),
      [day]: {...((prev || {})[day] || {}), ...patch, at: new Date().toISOString()},
    }));
    setDirty(false);
  }, [day, setJournal]);

  const queue = useCallback((patch) => {
    pending.current = {...pending.current, ...patch};
    setDirty(true);
    clearTimeout(timerRef.current);
    timerRef.current = setTimeout(flush, 900);
  }, [flush]);

  useEffect(() => () => { clearTimeout(timerRef.current); abortRef.current?.abort(); }, []);

  const dict = useDictation();

  const appendChunk = useCallback((chunk) => {
    setText(prev => {
      const next = (prev ? prev.replace(/\s+$/, "") + " " : "") + chunk;
      pending.current = {...pending.current, text: next};
      return next;
    });
    setDirty(true);
    clearTimeout(timerRef.current);
    timerRef.current = setTimeout(flush, 900);
  }, [flush]);

  const setMark = (id, v) => {
    const next = {...marks};
    if (v == null) delete next[id]; else next[id] = v;
    setMarks(next);
    queue({checkin: next});
    // L'énergie alimente aussi body[jour].energy : la tuile « Énergie moyenne »
    // d'Analytics lisait déjà ce champ, que rien n'écrivait. Elle se remplit enfin.
    if (id === "energy") {
      setBody(prev => {
        const d = {...((prev || {})[day] || {})};
        if (v == null) delete d.energy; else d.energy = v;
        return {...(prev || {}), [day]: d};
      });
    }
  };

  const answered = CHECKIN.filter(c => marks[c.id] != null).length;
  const sc = score(day);
  const dayBody = (body || {})[day] || {};

  // ── Contexte envoyé à l'IA ────────────────────────────────────────────────
  // Uniquement des faits déjà dans l'app. Jamais de données inventées, et rien
  // qui ne soit pas du jour analysé ou des sept jours qui le précèdent.
  const buildContext = () => {
    const comp = (completions || {})[day] || {};
    const applicable = (habits || []).filter(h => countsOn(h, day, completions));
    const missed = applicable.filter(h => !comp[h.id]).map(h => h.label).filter(Boolean);
    const done   = applicable.filter(h =>  comp[h.id]).map(h => h.label).filter(Boolean);
    const sport  = (sportLog || []).filter(s => s.date === day);

    const history = [];
    for (let i = 1; i <= 7; i++) {
      const k = addDays(day, -i);
      const e = (journal || {})[k];
      const s = score(k);
      const b = (body || {})[k] || {};
      const hm = (health || {})[k] || {};
      const nuitOk = nuitFiable(hm);
      if (!e?.checkin && !s.total && b.sleep == null && !nuitOk) continue;
      history.push([
        fmtShort(k),
        s.total ? `score ${s.pct}%` : null,
        b.sleep != null ? `sommeil noté ${b.sleep}h` : null,
        nuitOk ? `sommeil mesuré ${(hm.sleepMin/60).toFixed(1)}h` : null,
        hm.steps != null ? `${Math.round(hm.steps)} pas` : null,
        e?.checkin ? CHECKIN.filter(c => e.checkin[c.id] != null)
          .map(c => `${c.l.toLowerCase()} ${e.checkin[c.id]}/10`).join(", ") : null,
      ].filter(Boolean).join(" · "));
    }

    // Hypothèses déjà soumises et jugées : on les renvoie pour que l'IA ne
    // repropose pas une piste que Nour a explicitement écartée.
    const judged = [];
    for (let i = 1; i <= 14 && judged.length < 3; i++) {
      const e = (journal || {})[addDays(day, -i)];
      if (e?.ai?.hypothese && e.feedback) {
        const dit = {
          oui: "il penche plutôt pour",
          "peut-etre": "il n'est pas sûr",
          non: "il n'y croit pas trop",
        }[e.feedback] || e.feedback;
        judged.push(`« ${e.ai.hypothese} » → ${dit}${e.feedbackNote ? ` (${e.feedbackNote})` : ""}`);
      }
    }

    return [
      `Date : ${fmtDate(day)}`,
      sc.total ? `Score d'habitudes : ${sc.pct}% (${sc.done}/${sc.total}), non-négociables ${sc.nnDone}/${sc.nnTotal}` : null,
      dayBody.sleep != null ? `Sommeil : ${dayBody.sleep} h` : null,
      dayBody.wakeTime ? `Réveil : ${dayBody.wakeTime}` : null,
      done.length   ? `Habitudes tenues : ${done.join(", ")}` : null,
      missed.length ? `Habitudes manquées : ${missed.join(", ")}` : null,
      sport.length  ? `Sport : ${sport.map(s => s.type || "séance").join(", ")}` : "Sport : aucune séance enregistrée",
      answered ? `Auto-évaluation (0–10) : ${CHECKIN.filter(c => marks[c.id] != null)
        .map(c => `${c.l.toLowerCase()} ${marks[c.id]}`).join(", ")}` : null,
      text.trim() ? `Debrief de Nour :\n"""\n${text.trim()}\n"""` : null,
      history.length ? `Sept jours précédents :\n${history.join("\n")}` : null,
      judged.length  ? `Hypothèses déjà soumises :\n${judged.join("\n")}` : null,
    ].filter(Boolean).join("\n");
  };

  const SYSTEM = [
    "Tu es l'analyste personnel de Nour dans son application de suivi Growth.",
    "Il vient de clore sa journée. Tu reçois ses données et son debrief.",
    "",
    PROFIL_NOUR,
    "",
    "Réponds en français, en le tutoyant, sans flatterie, sans morale, sans conseil générique.",
    "Trois blocs, rien d'autre, exactement dans ce format :",
    "CONSTAT: une seule phrase sur ce qui ressort de la journée.",
    "HYPOTHESE: une seule phrase reliant deux éléments concrets de ses données, formulée comme une piste et non comme une certitude.",
    "QUESTION: une seule question courte demandant à Nour si cette piste lui parle.",
    "",
    "N'invente aucune donnée : si une information manque, ne la mentionne pas.",
    "Les réponses passées de Nour à tes hypothèses sont des IMPRESSIONS, pas des verdicts :",
    "tu as les chiffres, lui a le vécu. Une piste à laquelle il n'a pas cru peut rester vraie,",
    "mais ne la repropose pas telle quelle — cherche un autre angle.",
    "Formule la QUESTION pour lui demander son impression, jamais pour lui faire valider un fait.",
    "Pas de liste à puces, pas de titre, pas d'introduction.",
  ].join("\n");

  const analyse = async () => {
    setErr(""); setBusy(true);
    flush();
    abortRef.current?.abort();
    abortRef.current = new AbortController();
    try {
      const raw = await callAI({
        system: SYSTEM,
        history: [{role:"user", content: buildContext()}],
        signal: abortRef.current.signal,
      });
      const grab = (tag) => {
        const m = raw.match(new RegExp(`${tag}\\s*:?\\s*([\\s\\S]*?)(?=\\n\\s*(?:CONSTAT|HYPOTH[ÈE]SE|QUESTION)\\s*:|$)`, "i"));
        return m ? m[1].trim() : "";
      };
      const parsed = {
        constat:   grab("CONSTAT"),
        hypothese: grab("HYPOTH[ÈE]SE"),
        question:  grab("QUESTION"),
        at: new Date().toISOString(),
      };
      // Si le modèle n'a pas respecté le format, on montre sa réponse brute
      // plutôt que d'afficher trois blocs vides.
      if (!parsed.constat && !parsed.hypothese) parsed.constat = (raw || "").trim();
      setAi(parsed);
      setFeedback(null); setWhy("");
      queue({ai: parsed, feedback: null, feedbackNote: ""});
    } catch (e) {
      if (e?.name !== "AbortError") {
        // L'IA gratuite est limitée à une réponse toutes les 45 s par adresse IP.
        // Ce n'est pas une panne : le dire, plutôt que laisser croire à un bug.
        if (e?.code === "FREE_LIMIT" || e?.status === 402) {
          setErr(e?.retryAfter
            ? `L'IA gratuite accepte une analyse toutes les 45 s. Réessaie dans ${e.retryAfter} s — ton debrief est enregistré.`
            : "L'IA gratuite accepte une analyse toutes les 45 s. Réessaie dans un instant — ton debrief est enregistré.");
        } else {
          setErr("L'analyse n'a pas abouti — ton debrief est enregistré, tu peux réessayer.");
        }
      }
    } finally { setBusy(false); }
  };

  const judge = (v) => { setFeedback(v); queue({feedback: v}); };

  const wipe = () => {
    if (!confirm("Effacer tes notes, ton debrief et l'analyse de cette journée ?")) return;
    clearTimeout(timerRef.current);
    pending.current = {};
    setMarks({}); setText(""); setAi(null); setFeedback(null); setWhy(""); setErr(""); setDirty(false);
    setJournal(prev => {
      const next = {...(prev || {})};
      delete next[day];
      return next;
    });
    // L'énergie était recopiée dans body pour alimenter Analytics : on la retire
    // aussi, sans toucher au reste de la journée (sommeil, poids…).
    setBody(prev => {
      const d = {...((prev || {})[day] || {})};
      if (!("energy" in d)) return prev;
      delete d.energy;
      return {...(prev || {}), [day]: d};
    });
  };


  const canAnalyse = (answered > 0 || text.trim().length > 20) && !busy;

  return (
    <div style={{display:"flex",flexDirection:"column",gap:14,animation:"fadeIn .3s"}}>
      {/* Pas de date : c'est toujours le jour actif, celui que l'accueil
          affiche déjà en grand. La répéter n'apprend rien. Le seul cas où
          elle compte — le jour actif a pris du retard — est déjà traité par
          le bandeau juste en dessous. */}
      <PageHero titre="Le soir"
        sous={dirty ? "enregistrement…"
          : (saved0.at || Object.keys(marks).length || text) ? "enregistré" : "rien de noté pour l'instant"}/>

      {/* Le jour actif n'avance que lorsqu'on clôt une journée. S'il a pris du
          retard, tout ce qu'on note ici est rangé à la mauvaise date — et
          l'analyse comparerait des journées décalées. On le dit, et on offre
          le rattrapage en un geste. */}
      {late > 0 && (
        <Card style={{padding:"12px 14px",borderColor:`${C.gold}44`}}>
          <div style={{display:"flex",alignItems:"flex-start",gap:10,flexWrap:"wrap"}}>
            <Icon name="alert" size={15} color={C.gold} style={{flexShrink:0,marginTop:2}}/>
            <div style={{flex:1,minWidth:180}}>
              <div style={{fontSize:12,color:C.text,fontWeight:600,lineHeight:1.5}}>
                Ton jour actif est en retard de {late} jour{late>1?"s":""}.
              </div>
              <div style={{fontSize:11,color:C.text3,marginTop:3,lineHeight:1.5}}>
                Ce que tu notes ici sera rangé au {fmtShort(day)}, pas à aujourd'hui.
              </div>
            </div>
            <Btn variant="ghost" style={{padding:"7px 13px",fontSize:12}}
                 onClick={()=>setActiveDayKey(todayStr())}>
              Reprendre aujourd'hui
            </Btn>
          </div>
        </Card>
      )}

      {/* ── 1. Check-in ──────────────────────────────────────────────────── */}
      <Card>
        <div style={{display:"flex",alignItems:"center",justifyContent:"space-between",marginBottom:4}}>
          <div style={{display:"flex",alignItems:"center",gap:8}}>
            <Icon name="activity" size={15} color={C.green}/>
            <div style={{fontSize:11,fontWeight:800,letterSpacing:1.2,color:C.green}}>COMMENT ÇA S'EST PASSÉ</div>
          </div>
          <div style={{fontSize:11,color:C.text4,fontWeight:600}}>{answered}/{CHECKIN.length}</div>
        </div>
        <div style={{fontSize:11,color:C.text4,marginBottom:14}}>Vingt secondes. Un chiffre par ligne, rien à rédiger.</div>

        <div style={{display:"flex",flexDirection:"column",gap:16}}>
          {CHECKIN.map(c => (
            <div key={c.id}>
              <div style={{display:"flex",justifyContent:"space-between",alignItems:"baseline",marginBottom:6,gap:8}}>
                <div style={{fontSize:13,fontWeight:700,color:C.text}}>{c.l}</div>
                <div style={{fontSize:11,color:C.text3,textAlign:"right",minWidth:0}}>{c.q}</div>
              </div>
              <Scale value={marks[c.id] ?? null} onChange={v=>setMark(c.id, v)} pos={c.pos}/>
              <div style={{display:"flex",justifyContent:"space-between",marginTop:4}}>
                <div style={{fontSize:11,color:C.text4}}>{c.lo}</div>
                <div style={{fontSize:11,color:C.text4}}>{c.hi}</div>
              </div>
            </div>
          ))}
        </div>
      </Card>

      
      {/* ── 2. Debrief ───────────────────────────────────────────────────── */}
      <Card>
        <div style={{display:"flex",alignItems:"center",gap:8,marginBottom:4}}>
          <Icon name="moon" size={15} color={C.gold}/>
          <div style={{fontSize:11,fontWeight:800,letterSpacing:1.2,color:C.gold}}>TON DEBRIEF</div>
        </div>
        <div style={{fontSize:11,color:C.text4,marginBottom:12}}>
          Parle ou écris, comme ça vient. Personne ne lit ça à part toi et Growth.
        </div>

        <textarea
          ref={taRef}
          value={text}
          onChange={e=>{ setText(e.target.value); queue({text:e.target.value}); }}
          onBlur={flush}
          rows={7}
          placeholder="Ce qui s'est passé, ce qui a coincé, ce que tu en retiens…"
          style={{
            width:"100%", background:C.bg2, border:`1px solid ${C.border}`, borderRadius:12,
            padding:"12px 14px", fontFamily:FONT, fontSize:14, color:C.text, lineHeight:1.6,
            outline:"none", resize:"vertical", minHeight:120,
          }}/>

        {dict.recording && dict.partial && (
          <div style={{fontSize:13,color:C.text3,fontStyle:"italic",marginTop:8,lineHeight:1.5}}>
            {dict.partial}…
          </div>
        )}
        {dict.error && (
          <div style={{fontSize:11,color:C.red,marginTop:8}}>{dict.error}</div>
        )}

        <div style={{display:"flex",alignItems:"center",gap:10,marginTop:12,flexWrap:"wrap"}}>
          {dict.supported ? (
            <button type="button"
              onClick={()=> dict.recording ? dict.stop() : dict.start(appendChunk)}
              style={{
                display:"inline-flex",alignItems:"center",gap:8,
                background: dict.recording ? C.red : C.bg2,
                border:`1px solid ${dict.recording ? C.red : C.border2}`,
                color: dict.recording ? "#fff" : C.text2,
                borderRadius:999, padding:"9px 16px", cursor:"pointer",
                fontFamily:FONT, fontSize:13, fontWeight:700,
              }}>
              <Icon name={dict.recording ? "stop" : "mic"} size={15}/>
              {dict.recording ? "Arrêter la dictée" : "Dicter"}
            </button>
          ) : (
            <div style={{fontSize:11,color:C.text4}}>
              La dictée n'est pas disponible dans ce navigateur — écris simplement.
            </div>
          )}
          {dict.recording && (
            <div style={{display:"flex",alignItems:"center",gap:6,fontSize:11,color:C.red,fontWeight:600}}>
              <span style={{width:7,height:7,borderRadius:"50%",background:C.red,animation:"pulse 1.4s ease-in-out infinite"}}/>
              j'écoute
            </div>
          )}
          <div style={{marginLeft:"auto",fontSize:11,color:C.text4}}>
            {text.trim() ? `${text.trim().split(/\s+/).length} mots` : ""}
          </div>
        </div>
      </Card>

      {/* ── 3. Analyse ───────────────────────────────────────────────────── */}
      <Card>
        <div style={{display:"flex",alignItems:"center",gap:8,marginBottom:12}}>
          <Icon name="sparkles" size={15} color={C.green}/>
          <div style={{fontSize:11,fontWeight:800,letterSpacing:1.2,color:C.green}}>CE QUE GROWTH EN TIRE</div>
        </div>

        {!ai && !busy && (
          <div style={{fontSize:12,color:C.text3,marginBottom:12,lineHeight:1.6}}>
            Growth relit ta journée — tes notes, ton debrief, ton sommeil, tes habitudes —
            et te propose une piste. À toi de dire s'il voit juste.
          </div>
        )}

        {busy && (
          <div style={{display:"flex",alignItems:"center",gap:10,color:C.text3,fontSize:13,padding:"8px 0"}}>
            <div style={{width:14,height:14,border:`2px solid ${C.green}`,borderTopColor:"transparent",borderRadius:"50%",animation:"sp 1s linear infinite"}}/>
            Il relit ta journée…
          </div>
        )}

        {err && <div style={{fontSize:12,color:C.red,marginBottom:12}}>{err}</div>}

        {ai && !busy && (
          <div style={{display:"flex",flexDirection:"column",gap:14}}>
            {ai.constat && (
              <div>
                <div style={{fontSize:11,fontWeight:800,letterSpacing:1,color:C.text4,marginBottom:4}}>CONSTAT</div>
                <div style={{fontSize:14,color:C.text,lineHeight:1.6}}>{ai.constat}</div>
              </div>
            )}
            {ai.hypothese && (
              <div style={{background:C.card2,border:`1px solid ${C.border}`,borderRadius:12,padding:"12px 14px"}}>
                <div style={{fontSize:11,fontWeight:800,letterSpacing:1,color:C.gold,marginBottom:4}}>PISTE</div>
                <div style={{fontSize:14,color:C.text,lineHeight:1.6}}>{ai.hypothese}</div>
              </div>
            )}
            {ai.question && (
              <div>
                <div style={{fontSize:13,color:C.text2,lineHeight:1.6,marginBottom:10}}>{ai.question}</div>
                <div style={{fontSize:11,color:C.text4,marginBottom:8,lineHeight:1.5}}>
                  Lui a les chiffres, toi tu as le vécu. Ton impression suffit — tu n'as pas à trancher.
                </div>
                <div style={{display:"flex",gap:8,flexWrap:"wrap"}}>
                  {[{v:"oui",l:"Je pense que oui",c:C.green},
                    {v:"peut-etre",l:"Peut-être",c:C.gold},
                    {v:"non",l:"Je pense que non",c:C.text3}].map(b=>(
                    <button key={b.v} type="button" onClick={()=>judge(b.v)}
                      style={{
                        background: feedback===b.v ? b.c : "transparent",
                        color: feedback===b.v ? "#05070b" : b.c,
                        border:`1px solid ${feedback===b.v ? b.c : C.border2}`,
                        borderRadius:999, padding:"7px 15px", cursor:"pointer",
                        fontFamily:FONT, fontSize:12, fontWeight:700,
                      }}>{b.l}</button>
                  ))}
                </div>
                {feedback && (
                  <input
                    value={why}
                    onChange={e=>{ setWhy(e.target.value); queue({feedbackNote:e.target.value}); }}
                    onBlur={flush}
                    placeholder={feedback === "non"
                      ? "Ce qui cloche, selon toi (il s'en servira demain)"
                      : "Ce que tu ajouterais (facultatif)"}
                    style={{
                      width:"100%",marginTop:10,background:C.bg2,border:`1px solid ${C.border}`,
                      borderRadius:10,padding:"9px 12px",fontFamily:FONT,fontSize:13,
                      color:C.text,outline:"none",
                    }}/>
                )}
              </div>
            )}
          </div>
        )}

        <div style={{marginTop:ai||busy?16:0}}>
          <Btn onClick={analyse} disabled={!canAnalyse} variant={ai?"ghost":"primary"}>
            {ai ? "Relancer l'analyse" : "Analyser ma journée"}
          </Btn>
          {!canAnalyse && !busy && (
            <div style={{fontSize:11,color:C.text4,marginTop:8}}>
              Note au moins un axe, ou écris quelques lignes.
            </div>
          )}
          {(saved0.at || ai || text || Object.keys(marks).length > 0) && (
            <button type="button" onClick={wipe}
              style={{
                display:"block",marginTop:14,background:"none",border:"none",padding:0,
                color:C.text4,fontFamily:FONT,fontSize:11,cursor:"pointer",textDecoration:"underline",
              }}>
              Effacer cette journée
            </button>
          )}
        </div>
      </Card>
    </div>
  );
}

/* ══════════════════════════════════════════════════════════════════════════
   LE JARDIN
   ──────────────────────────────────────────────────────────────────────────
   Un score est un chiffre, et un chiffre ne donne pas envie de se lever.
   Le jardin est la même information, mais sous une forme qu'on regarde :
   cinq plantes, une par domaine, qui poussent quand on tient et qui fanent
   quand on lâche. Rien d'aléatoire, rien de décoratif — tout ce qui bouge
   ici est calculé à partir des habitudes cochées.

   ── La règle, en une ligne ────────────────────────────────────────────────
   Chaque jour SUIVI rapporte ou coûte des points à son domaine :

       ≥ 60 % du domaine fait  →  +1   la plante pousse
       25 % à 60 %             →   0   elle tient
       < 25 %                  →  −3   elle fane

   Le −3 est la demande de Nour, mot pour mot : « si je me rate une fois,
   je dois rattraper trois fois ». C'est ce qui empêche le jardin d'être un
   jouet : on met un mois à faire une fleur, et dix jours blancs la ramènent
   à la tige.

   ── Un jour non suivi ne compte PAS ───────────────────────────────────────
   C'est la décision la plus importante du fichier. Relevé sur les vraies
   données : entre fin septembre et début décembre 2026, soixante-huit jours
   sans une seule case cochée — non pas soixante-huit échecs, mais soixante-
   huit jours où l'application n'a pas été ouverte. Les compter comme des
   échecs rendait le jardin mort au premier affichage, donc inutile. Un jour
   sans aucune coche ET sans note du soir est donc neutre : le jardin ne
   bouge pas. Rien n'est gagné à sauter un jour — la plante ne pousse pas
   non plus — et on garde le droit de partir une semaine.

   ── Le jour actif est à moitié jugé ───────────────────────────────────────
   Tant que la journée en cours n'est pas close, seul le bonus s'applique :
   franchir 60 % fait pousser la plante tout de suite, mais une journée
   encore vide ne la fane pas à neuf heures du matin. Le malus tombe quand
   le jour est passé.

   ── Un domaine sans habitude active est une parcelle VIDE ─────────────────
   Pas une plante morte. Business n'a aujourd'hui aucune habitude active :
   afficher un cadavre serait un mensonge, et un reproche pour rien.

   ── Le ciel, c'est la semaine ─────────────────────────────────────────────
   La météo suit la moyenne des sept derniers jours, pas celle du jour :
   c'est ce que Nour a demandé, et c'est aussi la bonne échelle. Une journée
   ratée ne doit pas effacer un ciel gagné en six jours ; une bonne semaine,
   si. Le jour actif y entre tel quel — le ciel s'éclaircit à mesure qu'on
   coche, et c'est voulu.

   ── Les couleurs ──────────────────────────────────────────────────────────
   Le jardin est OR, pas vert. Une seule couleur d'accent, c'est la première
   règle de DESIGN.md, et un carré de verdure collé dans une application
   noir et or aurait l'air d'une pièce rapportée. Les feuilles sont en or
   sombre (olive doré), les fleurs en or vif : sur du noir, c'est de la
   feuille d'or, et c'est exactement le registre du reste.
   ══════════════════════════════════════════════════════════════════════ */

const JARDIN_MAX   = 40;    // plafond : au-delà, une plante ne gagne plus rien
const SEUIL_POUSSE = 0.60;  // le domaine est tenu : +1
const SEUIL_TIENT  = 0.25;  // en dessous : −MALUS
const MALUS        = 3;     // un jour manqué coûte trois jours de pousse
const FENETRE_FEU  = 14;    // jours suivis sur lesquels on cherche un effondrement
const CHUTE_FEU    = 12;    // points perdus sur cette fenêtre = incendie

// Les paliers. Le seuil de la fleur (34) est calé sur les données réelles :
// il représente un domaine tenu pendant plus d'un mois, pas un trophée offert.
// Cinq lignes qui montent, tracées à l'ouverture. Chaque domaine a son
// identifiant de dégradé propre (useId) : deux dégradés SVG de même nom sur
// une page et le second ne se peint pas — c'est déjà arrivé au logo.
// ═══ LES MÉDAILLES ════════════════════════════════════════════════════════
// La « gamification » demandée depuis le début, et reprise de la vidéo que
// Nour a envoyée : une rangée de jetons gagnés, et surtout LE PROCHAIN, avec
// ce qu'il reste à faire. Un jeton déjà gagné ne motive personne — c'est
// celui qu'on peut atteindre cette semaine qui fait revenir.
//
// Toutes se calculent sur des données qui existent déjà : rien n'est stocké,
// donc rien à migrer, et une médaille reste vraie si on corrige le passé.
// Les seuils suivent la hiérarchie de Nour : les prières d'abord.
// ═══════════════════════════════════════════════════════════════════════════
// LES MÉDAILLES — des paliers par thème, et on n'en perd jamais une
// ═══════════════════════════════════════════════════════════════════════════
// Demandé par Nour le 17 décembre : « on ne peut pas perdre une médaille mais
// on peut en chercher d'autres lorsqu'on en a eu une — si j'ai réussi
// l'abstinence 3 jours, je vais chercher 7 jours, ensuite 10, ensuite 15 ».
//
// Trois règles, et il ne faut en défaire aucune :
//
// 1. **Une médaille gagnée l'est pour toujours.** Toutes les mesures sont
//    donc des RECORDS ou des TOTAUX, jamais un état courant. La première
//    version calculait la meilleure série « sur les soixante derniers
//    jours » : une série de dix jours en septembre sortait de la fenêtre en
//    novembre et la médaille disparaissait de l'écran. C'était exactement ce
//    qu'il ne veut pas. Les séries se mesurent maintenant sur TOUT
//    l'historique.
// 2. **Une échelle dit UNE chose, et elle le dit à l'écran.** « Sept jours
//    d'affilée » et « cinquante fois en tout » ne se mélangent jamais dans
//    la même rangée de jetons : l'une se perd quand on rate un jour, l'autre
//    non. Un thème peut porter deux échelles, mais chacune garde sa ligne,
//    son nom de famille et ses paliers à elle.
// 3. **La prochaine d'abord.** Ce qui motive, c'est le palier suivant, pas le
//    tas de jetons déjà gagnés. Chaque colonne met donc en avant celui qu'on
//    est en train de chercher, avec sa jauge.
//
// Rien n'est stocké : tout est recalculé à l'affichage, comme le jardin.
// ── LES TROIS FAMILLES ───────────────────────────────────────────────────
// Nour, le 18 décembre, devant « LE FAJR — 10 jours d'affilée » : « ça veut
// dire que mon maximum a été 10 jours, ou que je suis à 10 jours d'affilée ?
// Est-ce bien de faire que des streaks ? »
//
// Il a raison deux fois. D'abord l'affichage ne disait pas lequel des deux
// (c'était le RECORD ; sa série en cours était de 1). Ensuite le tout-série
// est injuste : il a soixante et un Fajr derrière lui, et un tableau qui ne
// compte que les suites lui répond « 1 ». Pire, le sport n'a pas de jour
// fixe — une série de jours consécutifs n'y veut rien dire.
//
// Trois familles, donc, et chaque thème ne prend que celles qui lui vont :
//
//   LA SÉRIE   — jusqu'où d'un seul tenant. Tout ou rien.
//   LE MOIS    — le plus de fois en trente jours glissants. Pardonne un trou.
//   LE TOTAL   — le cumul depuis l'ère. Ne fait que monter.
//
// Les trois sont des RECORDS : aucune médaille ne se perd jamais.
//
// Une quatrième échelle avait été envisagée, « ta meilleure semaine » (3 · 5
// · 7). Mesurée sur ses vraies données, elle est déjà à 7/7 pour les prières,
// le Fajr ET le Coran : elle offrirait neuf médailles d'un coup sans rien
// demander. Une récompense qu'on ne peut pas rater ne récompense rien.

// Les paliers d'une série de jours consécutifs. Resserrés au début — il faut
// qu'une médaille tombe dans la première semaine, sinon rien ne démarre — et
// espacés ensuite.
const PALIERS_SERIE = [3, 7, 14, 30, 60, 100, 180, 365];
// Le meilleur mois d'une habitude quotidienne : sur trente jours, trente est
// le plafond, donc l'échelle s'arrête là.
const PALIERS_MOIS = [10, 15, 20, 25, 30];
// Le sport ne se fait pas tous les jours : son meilleur mois se joue plus
// bas. Son record réel est de vingt et une séances en trente jours.
const PALIERS_MOIS_SEANCES = [8, 12, 16, 20, 25];
// Les bonnes journées sont plus rares encore.
const PALIERS_MOIS_JOURNEES = [5, 10, 15, 20, 25];
// Les paliers d'un total cumulé, où chaque jour compte même isolé.
const PALIERS_TOTAL = [10, 25, 50, 100, 250, 500];
// Les bonnes journées sont plus rares qu'un jour coché : l'échelle part plus
// bas, sinon la première médaille est hors de portée pendant des mois.
const PALIERS_JOURNEES = [5, 15, 30, 60, 120, 250];

// ── L'ÈRE ────────────────────────────────────────────────────────────────
// Nour, le 17 décembre : « y a beaucoup de choses qui étaient comptées avant
// la nouvelle version de Growth, des stats que j'ai pas envie de réellement
// compter. » Les TOTAUX repartent donc du 6 décembre 2026, le jour où
// l'application a été reprise (c'est aussi la date de `streaks.abstinence.
// debut`, donc la même origine partout).
//
// Les RECORDS, eux, courent sur tout l'historique : vingt et un jours de
// prières d'affilée, c'est un fait, pas un cumul gonflé par un suivi
// approximatif. Effacer un record serait une punition ; effacer un total
// remet simplement les compteurs à ce qu'il croit.
const ERE = "2026-12-06";

// La plus longue série de jours consécutifs d'une habitude, sur TOUT
// l'historique. Les jours où l'habitude n'était pas due ne cassent pas la
// série : mettre une routine en pause ne doit rien détruire, c'est déjà vrai
// pour le score et pour le jardin.
// La plus longue série de jours consécutifs d'une habitude, sur TOUT
// l'historique, et la série EN COURS. Les jours où l'habitude n'était pas due
// ne cassent pas la série : mettre une routine en pause ne doit rien
// détruire, c'est déjà vrai pour le score et pour le jardin.
function meilleureSerieHabitude(h, completions, ancre) {
  if (!h) return { record: 0, actuelle: 0 };
  const jours = Object.keys(completions || {}).sort();
  if (!jours.length) return { record: 0, actuelle: 0 };
  let d = jours[0], record = 0, suite = 0;
  while (d <= ancre) {
    if (countsOn(h, d, completions)) {
      if ((completions[d] || {})[h.id]) { suite++; if (suite > record) record = suite; }
      else suite = 0;
    }
    d = addDays(d, 1);
  }
  // LA SÉRIE EN COURS, et c'est elle que Nour cherchait des yeux. Le jour en
  // cours n'est pas fini : tant qu'il n'est pas coché, il ne casse rien — on
  // repart de la veille. Sans cette exception, une série de douze jours
  // s'affiche à zéro tous les matins au réveil, ce qui est exactement le
  // contraire de ce qu'une série doit faire.
  let fin = ancre;
  if (countsOn(h, ancre, completions) && !(completions[ancre] || {})[h.id]) fin = addDays(ancre, -1);
  let actuelle = 0, e = fin;
  while (e >= jours[0]) {
    if (countsOn(h, e, completions)) {
      if ((completions[e] || {})[h.id]) actuelle++;
      else break;
    }
    e = addDays(e, -1);
  }
  return { record, actuelle };
}

// Le nombre de fois qu'une habitude a été cochée depuis l'ère.
function totalHabitude(h, completions) {
  if (!h) return 0;
  let n = 0;
  for (const d of Object.keys(completions || {})) {
    if (d >= ERE && (completions[d] || {})[h.id]) n++;
  }
  return n;
}

// LE MEILLEUR MOIS : le plus grand nombre de jours retenus dans une fenêtre
// de trente jours qui glisse, sur tout l'historique — et, à côté, ce que
// valent les trente derniers jours.
//
// C'est la réponse à « 3 Fajr en 1 semaine, 15 en 1 mois » : un jour manqué
// ne remet rien à zéro, seule la densité compte. Et comme c'est un RECORD au
// même titre que la série, il ne se perd jamais : dix-neuf Fajr en avril
// restent dix-neuf Fajr en décembre.
function meilleureFenetre(estFait, debut, ancre, largeur = 30) {
  if (!debut || debut > ancre) return { record: 0, actuel: 0 };
  const faits = [];
  let d = debut;
  while (d <= ancre) { faits.push(estFait(d) ? 1 : 0); d = addDays(d, 1); }
  let somme = 0, record = 0;
  for (let i = 0; i < faits.length; i++) {
    somme += faits[i];
    if (i >= largeur) somme -= faits[i - largeur];
    if (somme > record) record = somme;
  }
  let actuel = 0;
  for (let i = Math.max(0, faits.length - largeur); i < faits.length; i++) actuel += faits[i];
  return { record, actuel };
}

// Les BONNES journées : celles tenues à 75 % ou plus. « Jours suivis »
// comptait toute journée où une case avait été cochée — Nour : « juste un
// cocher je sais pas si c'est utile ». Il a raison : ça récompensait
// l'ouverture de l'application, pas la journée. Soixante-quinze pour cent
// est son chiffre, et il est au-dessus du seuil de 70 % du récap : une
// bonne journée doit vouloir dire quelque chose de plus que « correcte ».
function bonnesJournees(completions, score, ancre) {
  let n = 0;
  for (const d of Object.keys(completions || {})) {
    if (d < ERE || d > ancre) continue;
    const sc = score(d);
    if (sc && sc.total > 0 && sc.pct >= 75) n++;
  }
  return n;
}

// Les habitudes visées, reconnues par leur nom. Le même principe que PILIERS :
// Nour a écrit ses routines à sa façon, et le code s'adapte à elles plutôt
// que l'inverse.
const CIBLES_MED = {
  prieres: [/^\s*5\s*pri[eè]res?/i],
  fajr:    [/fajr/i],
  verset:  [/verset/i, /coran/i],
  sport:   [/^\s*sport\s*$/i, /pompes/i, /abdos/i, /muscu/i, /course/i],
  nod:     [/^\s*no\s*d\s*$/i, /^\s*no\s*m\s*$/i],
};
const trouveHab = (habits, cle) => {
  const motifs = CIBLES_MED[cle] || [];
  for (const m of motifs) {
    const h = (habits || []).find(x => m.test(x.label || ""));
    if (h) return h;
  }
  return null;
};

function medaillesDe({ habits, completions, streaks, tasks, score, ancre }) {
  const joursConnus = Object.keys(completions || {}).sort();
  const debut = joursConnus[0] || ancre;
  const bonneJournee = (d) => {
    const sc = score(d);
    return !!(sc && sc.total > 0 && sc.pct >= 75);
  };
  const bonnes = bonnesJournees(completions, score, ancre);
  const bonnesMois = meilleureFenetre(bonneJournee, debut, ancre);
  // Les tâches ne portent une date de fin que depuis le 17 décembre : on ne
  // compte donc que celles qui en ont une, à partir de l'ère. Le compteur
  // démarre à zéro et ne ment pas, au lieu d'afficher soixante-neuf tâches
  // dont aucune n'est datée.
  const faites = (tasks || []).filter(t => t.done && t.doneAt && t.doneAt >= ERE).length;

  const hPri = trouveHab(habits, "prieres");
  const hFajr = trouveHab(habits, "fajr");
  const hVerset = trouveHab(habits, "verset");
  const hSport = trouveHab(habits, "sport");
  const hNod = trouveHab(habits, "nod");

  const serieAbs = serieAbstinence(streaks, ancre);
  const coche = (h) => (d) => !!((completions[d] || {})[h.id]);
  const mois = (h) => meilleureFenetre(coche(h), debut, ancre);
  const mNod = hNod ? mois(hNod) : null;
  const mSport = hSport ? mois(hSport) : null;

  // « mesure » dit en trois mots ce qu'on compte : sans ça, « 7 » peut
  // vouloir dire sept jours d'affilée ou sept fois en tout. « mesure » et
  // « unite » arrivent en deux formes, singulier puis pluriel : « 1 jours
  // d'affilée » et « 1 paliers » se lisaient comme un bug, et un écran qui a
  // l'air cassé fait douter de tout ce qu'il affiche.
  const ac = (paire, n) => (n < 2 ? paire[0] : paire[1]);

  // Une ÉCHELLE : une façon de mesurer un thème, avec ses paliers à elle.
  // `valeur` est toujours un record ou un total — jamais un état courant,
  // sinon la médaille se reprendrait. `vivant` est le chiffre d'aujourd'hui,
  // affiché à côté pour situer, mais il ne gagne ni ne retire rien.
  const echelle = (idT, cle, fam, mesure, unite, valeur, vivant, paliers) => ({
    cle, fam, valeur, vivant, mesure: ac(mesure, valeur),
    paliers: paliers.map(cible => ({
      id: `${idT}${cle}${cible}`, cible,
      titre: `${cible} ${ac(unite, cible)}`,
      gagnee: valeur >= cible,
      reste: Math.max(0, cible - valeur),
      part: Math.min(1, cible ? valeur / cible : 0),
    })),
  });

  const JOURS = ["jour", "jours"];
  const SERIE_DIT = ["jour d'affilée", "jours d'affilée"];
  const MOIS_DIT = ["jour en 30 j", "jours en 30 j"];

  // Une habitude quotidienne : la série pour la profondeur, le meilleur mois
  // pour la densité. Pas de total en plus — sur trente jours glissants il
  // dirait presque la même chose, et on ne remplit pas pour remplir.
  const quotidienne = (id, h, nom, icon, note) => {
    if (!h) return null;
    const s = meilleureSerieHabitude(h, completions, ancre);
    const m = mois(h);
    return {
      id, nom, icon, note,
      echelles: [
        echelle(id, "serie", "Série", SERIE_DIT, JOURS, s.record, s.actuelle, PALIERS_SERIE),
        echelle(id, "mois", "Meilleur mois", MOIS_DIT, JOURS, m.record, m.actuel, PALIERS_MOIS),
      ],
    };
  };

  const brut = [
    quotidienne("pri", hPri, "Les prières", "moon",
      "Les cinq prières, sans en rater une seule journée."),
    quotidienne("fajr", hFajr, "Le Fajr", "sun",
      "Levé pour le Fajr, jour après jour."),
    quotidienne("verset", hVerset, "Le Coran", "book",
      "Un verset chaque jour."),
    // L'abstinence n'a que la série, et c'est voulu : elle mesure la
    // profondeur. Le volume, c'est No D juste à côté — une rupture coupe la
    // première et ne touche pas le second.
    serieAbs && {
      id: "abs", nom: "L'abstinence", icon: "flame",
      note: "La plus longue série tenue. Une rupture ne l'efface pas : le record reste.",
      echelles: [
        echelle("abs", "serie", "Série", SERIE_DIT, JOURS,
          serieAbs.record || 0, serieAbs.actuelle || 0, PALIERS_SERIE),
      ],
    },
    hNod && {
      id: "nod", nom: "No D", icon: "shield", depuisEre: true,
      note: "Le volume : chaque journée tenue compte, isolée ou non.",
      echelles: [
        echelle("nod", "mois", "Meilleur mois", MOIS_DIT, JOURS,
          mNod.record, mNod.actuel, PALIERS_MOIS),
        echelle("nod", "total", "Total", ["jour en tout", "jours en tout"], JOURS,
          totalHabitude(hNod, completions), null, PALIERS_TOTAL),
      ],
    },
    // Le sport se fait trois fois par semaine : une série de jours consécutifs
    // n'y veut rien dire, et son « record » de six était un accident de
    // calendrier. Il garde la densité et le volume, les deux seules choses
    // qu'un rythme libre peut mesurer honnêtement.
    hSport && {
      id: "sport", nom: "Le sport", icon: "activity", depuisEre: true,
      note: "Pas de série ici : le sport n'a pas de jour fixe. Ce qui compte, c'est la densité et le nombre.",
      echelles: [
        echelle("sport", "mois", "Meilleur mois", ["séance en 30 j", "séances en 30 j"],
          ["séance", "séances"], mSport.record, mSport.actuel, PALIERS_MOIS_SEANCES),
        echelle("sport", "total", "Total", ["séance en tout", "séances en tout"],
          ["séance", "séances"], totalHabitude(hSport, completions), null, PALIERS_TOTAL),
      ],
    },
    {
      id: "bonnes", nom: "Les bonnes journées", icon: "check", depuisEre: true,
      note: "Les journées tenues à 75 % ou plus. Pas « ouvert l'application » : tenue.",
      echelles: [
        echelle("bonnes", "mois", "Meilleur mois", ["journée en 30 j", "journées en 30 j"],
          ["journée", "journées"], bonnesMois.record, bonnesMois.actuel, PALIERS_MOIS_JOURNEES),
        echelle("bonnes", "total", "Total", ["journée en tout", "journées en tout"],
          ["journée", "journées"], bonnes, null, PALIERS_JOURNEES),
      ],
    },
    {
      id: "taches", nom: "Les tâches", icon: "listCheck", depuisEre: true,
      note: "Les tâches terminées, comptées depuis qu'une date de fin est notée.",
      echelles: [
        echelle("taches", "total", "Total", ["terminée", "terminées"],
          ["tâche", "tâches"], faites, null, PALIERS_TOTAL),
      ],
    },
  ].filter(Boolean);

  // Chaque colonne porte sa prochaine marche : c'est elle qui motive.
  for (const t of brut) {
    t.paliers = t.echelles.flatMap(e => e.paliers);
    t.gagnees = t.paliers.filter(p => p.gagnee).length;
    for (const e of t.echelles) e.prochain = e.paliers.find(p => !p.gagnee) || null;
    t.prochain = t.echelles.map(e => e.prochain).filter(Boolean)
      .sort((a, b) => b.part - a.part)[0] || null;
    t.viseFam = (t.echelles.find(e => e.prochain === t.prochain) || {}).fam || "";
  }
  return brut;
}

// Ce qu'une famille d'échelle mesure, dit une fois pour toutes dans la fiche.
const FAMILLES = {
  "Série": "Des jours d'affilée. Un jour manqué repart de zéro — mais le record, lui, est gagné pour toujours.",
  "Meilleur mois": "Le plus grand nombre de fois dans une fenêtre de trente jours, sur tout ton historique. Un trou ne casse rien : seule la densité compte.",
  "Total": "Le cumul depuis le 6 décembre. Il ne fait que monter, jamais l'inverse.",
};

// La grille des médailles. Une COLONNE par thème, comme Nour l'a demandé :
// « on voit par colonne chacun des domaines avec toutes les médailles que je
// peux explorer ». Deux colonnes sur téléphone, autant que la place le permet
// sur un écran large. Dans la colonne, une ligne par échelle — et sous le
// record, le chiffre d'aujourd'hui, parce que « 10 jours d'affilée » sans
// préciser lequel des deux ne veut rien dire.
const Medailles = ({ liste }) => {
  const [ouvert, setOuvert] = useState(null);
  const gagnees = liste.reduce((n, t) => n + t.gagnees, 0);
  const total = liste.reduce((n, t) => n + t.paliers.length, 0);
  // La plus proche, tous thèmes confondus : la seule à mettre en tête.
  const viser = liste
    .filter(t => t.prochain)
    .map(t => ({ t, p: t.prochain }))
    .sort((a, b) => b.p.part - a.p.part)[0];
  const fiche = ouvert ? liste.find(t => t.id === ouvert) : null;

  return (
    <div className="jardin-courbe">
      <div className="jcs-ent">
        <span className="jcs-t">Médailles</span>
        <span className="jc-var haut">{gagnees} / {total}</span>
      </div>

      {viser && (
        <div className="med-suiv">
          <b>Au plus près : {viser.t.nom} — {viser.p.titre}</b>
          <span>{viser.t.viseFam.toLowerCase()} · il en reste {viser.p.reste}.</span>
          <span className="med-jauge"><i style={{width:`${Math.round(viser.p.part * 100)}%`}}/></span>
        </div>
      )}

      <div className="med-grille">
        {liste.map(t => (
          <button key={t.id} className="med-col" onClick={()=>setOuvert(t.id)}>
            <div className="mc-ent">
              <Icon name={t.icon} size={13} color={t.gagnees ? C.gold : C.text4}/>
              <span className="mc-nom">{t.nom}</span>
            </div>
            {t.echelles.map(e => (
              <div key={e.cle} className="mc-ech">
                <div className="mc-fam">{e.fam}</div>
                <div className="mc-val"><b>{e.valeur}</b> {e.mesure}</div>
                {e.vivant != null && (
                  <div className="mc-vif">
                    {e.cle === "serie"
                      ? <>en ce moment <b>{e.vivant}</b></>
                      : <>ces 30 jours <b>{e.vivant}</b></>}
                  </div>
                )}
                <div className="mc-paliers">
                  {e.paliers.map(p => (
                    <span key={p.id}
                      className={`mc-p ${p.gagnee ? "on" : p === e.prochain ? "vise" : ""}`}>
                      <i>{p.cible}</i>
                      {p === e.prochain && (
                        <em><u style={{width:`${Math.round(p.part * 100)}%`}}/></em>
                      )}
                    </span>
                  ))}
                </div>
              </div>
            ))}
          </button>
        ))}
      </div>

      {fiche && (
        <Modal title={fiche.nom} onClose={()=>setOuvert(null)}>
          <div style={{display:"flex",flexDirection:"column",gap:16}}>
            <div style={{fontSize:13,color:C.text2,lineHeight:1.6}}>{fiche.note}</div>
            {fiche.depuisEre && (
              <div style={{fontSize:11.5,color:C.text4,lineHeight:1.55}}>
                Les totaux sont comptés depuis le 6 décembre 2026, la reprise
                de Growth. Ce qui a été coché avant n'entre pas : tu ne voulais
                pas de ces anciens cumuls, et un chiffre auquel on ne croit pas
                ne sert à rien. Les records, eux, gardent tout ton historique.
              </div>
            )}
            {fiche.echelles.map(e => (
              <div key={e.cle} style={{display:"flex",flexDirection:"column",gap:8}}>
                <div className="mf-fam">{e.fam}</div>
                <div style={{fontSize:12.5,color:C.text3,lineHeight:1.55}}>{FAMILLES[e.fam]}</div>
                <div style={{display:"flex",alignItems:"baseline",gap:10,flexWrap:"wrap"}}>
                  <div style={{fontSize:28,fontWeight:800,letterSpacing:-1,color:C.gold}}>
                    {e.valeur} <span style={{fontSize:13,fontWeight:600,color:C.text3}}>{e.mesure}</span>
                  </div>
                  {e.vivant != null && (
                    <div style={{fontSize:12.5,color:C.text3}}>
                      {e.cle === "serie" ? "en ce moment" : "ces 30 derniers jours"} <b style={{color:C.text}}>{e.vivant}</b>
                    </div>
                  )}
                </div>
                {e.paliers.map(p => (
                  <div key={p.id} className={`mf-l ${p.gagnee ? "on" : ""}`}>
                    <span className="mf-j">{p.gagnee ? <Icon name="check" size={12} stroke={3.4}/> : null}</span>
                    <span className="mf-t">{p.titre}</span>
                    <span className="mf-e">
                      {p.gagnee ? "gagnée" : `il en reste ${p.reste}`}
                    </span>
                  </div>
                ))}
              </div>
            ))}
            <div className="soir-pied">
              Une médaille gagnée l'est pour toujours. Les trois familles
              mesurent un record ou un cumul, jamais un état du moment : un
              mauvais mois ne peut rien te reprendre.
            </div>
          </div>
        </Modal>
      )}
    </div>
  );
};

const CourbeJardin = ({ pts, max, haut = 104, repere = true }) => {
  const id = useId();
  const W = 300, H = haut;
  if (!pts || pts.length < 2) return null;
  const y = v => H - (v / max) * (H - 10) - 5;
  const chemin = pts.map((v, i) => `${(i / (pts.length - 1)) * W},${y(v)}`).join(" ");
  return (
    <svg viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none"
         style={{width:"100%",height:H,display:"block",overflow:"visible"}}>
      <defs>
        <linearGradient id={`jc${id}`} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor={C.gold} stopOpacity=".26"/>
          <stop offset="100%" stopColor={C.gold} stopOpacity="0"/>
        </linearGradient>
      </defs>
      {repere && PALIERS.filter(p => p.min > 0 && p.min <= max).map(p => (
        <line key={p.nom} x1="0" x2={W} y1={y(p.min)} y2={y(p.min)}
              stroke="rgba(255,255,255,.06)" strokeWidth="1" vectorEffect="non-scaling-stroke"/>
      ))}
      <polyline points={`0,${H} ${chemin} ${W},${H}`} fill={`url(#jc${id})`} stroke="none"/>
      <polyline className="jc-trait" points={chemin} fill="none" stroke={C.gold}
                strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"
                vectorEffect="non-scaling-stroke"/>
    </svg>
  );
};

const PALIERS = [
  { nom:"Graine", min:0,  dit:"semée, rien ne dépasse encore" },
  { nom:"Germe",  min:3,  dit:"elle perce la terre" },
  { nom:"Pousse", min:8,  dit:"elle monte" },
  { nom:"Tige",   min:15, dit:"elle tient debout" },
  { nom:"Bouton", min:24, dit:"elle est prête à fleurir" },
  { nom:"Fleur",  min:34, dit:"en fleur" },
];
const palierDe = (p) => { let i = 0; for (let k = 0; k < PALIERS.length; k++) if (p >= PALIERS[k].min) i = k; return i; };

const METEOS = [
  { min:75, id:"aube",   nom:"L'aube se lève", mot:"Une semaine de plus à ce rythme et le jardin change de saison." },
  { min:55, id:"claire", nom:"Nuit claire",    mot:"Le ciel est dégagé. Les plantes travaillent." },
  { min:35, id:"voilee", nom:"Ciel voilé",     mot:"Un voile passe devant la lune." },
  { min:15, id:"couvert",nom:"Couvert",        mot:"Les nuages ont pris toute la place." },
  { min:0,  id:"orage",  nom:"Orage",          mot:"Il pleut sur le jardin. Sept bons jours suffisent à le dégager." },
];
const meteoDe = (pct) => METEOS.find(m => pct >= m.min) || METEOS[METEOS.length - 1];

// ─── LE CIEL ─────────────────────────────────────────────────────────────────
// Une seule image, pilotée par un seul nombre : `clair`, de 0 à 1. Les étoiles
// s'allument, la lune se découvre, les nuages s'effacent — et sous 15 % il
// pleut. Positions fixes, jamais tirées au hasard : un ciel qui change de
// constellation à chaque rendu n'est pas un lieu.
const ETOILES = [
  [18,26,1.4],[47,41,1.0],[74,17,1.7],[103,49,1.1],[131,29,1.5],[159,55,0.9],
  [187,21,1.3],[213,45,1.0],[242,33,1.6],[268,58,1.1],[293,23,1.2],[318,47,1.5],
  [341,35,1.0],[61,65,1.2],[127,70,0.9],[205,67,1.3],[282,74,1.0],[33,53,1.1],
  [150,39,1.4],[256,19,0.9],
];

const Ciel = ({ clair }) => {
  const u = useId().replace(/:/g, "");
  const c = Math.max(0, Math.min(1, clair));
  const voile = 1 - c;                 // 0 = ciel pur, 1 = bouché
  const pluie = c < 0.15;
  return (
    <svg className="ciel-svg" viewBox="0 0 360 180" preserveAspectRatio="xMidYMax slice" aria-hidden="true">
      <defs>
        <radialGradient id={`ha${u}`} cx="76%" cy="24%" r="56%">
          <stop offset="0%"   stopColor={`rgba(${GOLD_RGB},${(0.34 * c + 0.03).toFixed(3)})`}/>
          <stop offset="46%"  stopColor={`rgba(${GOLD_RGB},${(0.11 * c + 0.01).toFixed(3)})`}/>
          <stop offset="100%" stopColor="rgba(0,0,0,0)"/>
        </radialGradient>
        <radialGradient id={`lu${u}`} cx="38%" cy="34%" r="72%">
          <stop offset="0%"   stopColor="#FFF8E4"/>
          <stop offset="58%"  stopColor={C.goldL}/>
          <stop offset="100%" stopColor={C.goldD}/>
        </radialGradient>
        <linearGradient id={`co${u}`} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor="#1B1B22"/>
          <stop offset="100%" stopColor="#0A0A0D"/>
        </linearGradient>
        {/* Le flou fait toute la différence entre un nuage et une ellipse.
            Sans lui, le banc qui passe devant la lune se lit comme un anneau
            de Saturne : un trait net en travers d'un disque net. */}
        <filter id={`fl${u}`} x="-25%" y="-80%" width="150%" height="300%">
          <feGaussianBlur stdDeviation="5.5"/>
        </filter>
      </defs>

      {/* le halo de la lune : c'est lui qui porte la lumière de la semaine */}
      <rect x="0" y="0" width="360" height="180" fill={`url(#ha${u})`}/>

      {ETOILES.map(([x, y, r], i) => (
        <circle key={i} cx={x} cy={y} r={r * (0.55 + 0.45 * c)}
          fill={i % 3 === 0 ? C.goldL : "#FFFFFF"}
          opacity={(0.10 + 0.72 * c) * (i % 4 === 0 ? 0.7 : 1)}/>
      ))}

      <g opacity={(0.30 + 0.70 * c).toFixed(2)}>
        <circle cx="277" cy="44" r={20 + 3 * c} fill={`url(#lu${u})`}/>
        <circle cx="271" cy="38" r="4.2" fill="#000" opacity=".07"/>
        <circle cx="284" cy="51" r="2.8" fill="#000" opacity=".06"/>
        <circle cx="281" cy="35" r="1.9" fill="#000" opacity=".05"/>
      </g>

      {/* les nuages : trois bancs, de plus en plus présents à mesure que la
          semaine se dégrade. Celui du milieu passe devant la lune. */}
      <g opacity={(voile * 0.95).toFixed(2)} fill={`url(#co${u})`} filter={`url(#fl${u})`}>
        {/* Celui-ci passe sous la lune et la mange par le bas quand la semaine
            se dégrade — jamais en travers, ce serait une rayure. */}
        <g>
          <ellipse cx="268" cy="60" rx="44" ry="16"/><ellipse cx="296" cy="53" rx="30" ry="13"/>
          <ellipse cx="243" cy="52" rx="25" ry="12"/><ellipse cx="277" cy="46" rx="21" ry="11"/>
        </g>
        <g opacity=".88">
          <ellipse cx="92"  cy="36" rx="44" ry="15"/><ellipse cx="124" cy="29" rx="29" ry="12"/>
          <ellipse cx="66"  cy="28" rx="23" ry="11"/>
        </g>
        <g opacity=".72">
          <ellipse cx="178" cy="78" rx="52" ry="15"/><ellipse cx="208" cy="71" rx="33" ry="12"/>
        </g>
      </g>

      {pluie && (
        <g className="ciel-pluie" stroke={`rgba(${GOLD_RGB},.20)`} strokeWidth="1.1" strokeLinecap="round">
          {Array.from({length:22},(_,i)=>{ const x = 6 + i * 16.4, y = (i * 37) % 120;
            return <line key={i} x1={x} y1={y} x2={x - 5} y2={y + 15}/>; })}
        </g>
      )}

      {/* deux collines : elles ferment le ciel et donnent la profondeur */}
      <path d="M0,146 C46,118 84,132 126,116 C168,100 196,124 240,112 C286,100 322,122 360,110 L360,180 L0,180 Z"
            fill="#101016" opacity=".9"/>
      <path d="M0,162 C54,142 96,156 150,146 C206,136 250,158 300,148 C330,142 346,150 360,146 L360,180 L0,180 Z"
            fill="#08080C"/>
    </svg>
  );
};

// ─── UNE PLANTE ──────────────────────────────────────────────────────────────
// Un seul dessin paramétré, pas six dessins. La hauteur, le nombre de feuilles
// et le sommet (rien / bouton / fleur) découlent du palier ; l'état (fanée,
// brûlée) ne change que les couleurs et l'inclinaison. Six SVG dessinés à la
// main auraient divergé au premier ajustement.
const PLANTE_H   = [8, 19, 33, 51, 65, 77];
const PLANTE_FEU = [              // [hauteur depuis le sol, longueur, épaisseur]
  [], [[13,9,5]],
  [[16,13,6],[27,10,5]],
  [[18,16,7],[30,14,6],[41,11,5]],
  [[20,17,7],[33,15,6],[45,12,5]],
  [[22,18,8],[35,16,7],[48,13,6]],
];
const traitFeuille = (x, y, dir, len, ep) =>
  `M${x},${y} C${(x + dir*len*0.30).toFixed(1)},${(y - ep).toFixed(1)} ${(x + dir*len*0.78).toFixed(1)},${(y - ep*0.95).toFixed(1)} ${(x + dir*len).toFixed(1)},${(y - ep*0.15).toFixed(1)} C${(x + dir*len*0.70).toFixed(1)},${(y + ep*0.40).toFixed(1)} ${(x + dir*len*0.30).toFixed(1)},${(y + ep*0.35).toFixed(1)} ${x},${y} Z`;

const Plante = ({ palier, etat = "ok" }) => {
  const u = useId().replace(/:/g, "");
  const vide    = etat === "vide";
  const jachere = etat === "jachere";
  const brulee  = etat === "brulee";
  const fanee   = etat === "fanee" || jachere;
  const H = PLANTE_H[palier] || 0;

  // Le cadre suit la plante. Une graine dans un cadre de fleur, c'est 80 % de
  // vide au-dessus d'un point doré : les parcelles s'éloignaient les unes des
  // autres et le jardin devenait une liste. Ici la vue se resserre sur ce
  // qu'il y a à voir, et la grille aligne les buttes par le bas.
  const vue = Math.max(36, H + 30);

  const cTige   = brulee ? "#352E26" : fanee ? "#5B5242" : "#8C7532";
  const cFeuille= brulee ? `url(#pb${u})` : fanee ? `url(#pf${u})` : `url(#po${u})`;
  const cFleur  = brulee ? "#4A3A24" : fanee ? "#6B6353" : `url(#pl${u})`;
  const cCoeur  = brulee ? "#2A2118" : fanee ? "#8A8273" : "#FFF4D2";

  return (
    <svg viewBox={`0 ${112 - vue} 90 ${vue}`} className="plante" aria-hidden="true">
      <defs>
        <linearGradient id={`po${u}`} x1="0" y1="1" x2="1" y2="0">
          <stop offset="0%" stopColor="#6B5519"/><stop offset="55%" stopColor="#A5862C"/><stop offset="100%" stopColor="#D6B255"/>
        </linearGradient>
        <linearGradient id={`pf${u}`} x1="0" y1="1" x2="1" y2="0">
          <stop offset="0%" stopColor="#403A2D"/><stop offset="100%" stopColor="#6A6251"/>
        </linearGradient>
        <linearGradient id={`pb${u}`} x1="0" y1="1" x2="1" y2="0">
          <stop offset="0%" stopColor="#201B16"/><stop offset="100%" stopColor="#3D332A"/>
        </linearGradient>
        <linearGradient id={`pl${u}`} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor="#FFF0C4"/><stop offset="60%" stopColor={C.gold}/><stop offset="100%" stopColor={C.goldD}/>
        </linearGradient>
        <radialGradient id={`pg${u}`} cx="50%" cy="50%" r="50%">
          <stop offset="0%" stopColor={`rgba(${GOLD_RGB},.34)`}/><stop offset="100%" stopColor="rgba(0,0,0,0)"/>
        </radialGradient>
      </defs>

      {/* la fleur éclaire sa parcelle — c'est la récompense, elle doit se voir */}
      {palier === 5 && !brulee && !fanee && <circle cx="45" cy={96 - H} r="30" fill={`url(#pg${u})`}/>}

      {/* la butte de terre, toujours là : une parcelle vide reste une parcelle */}
      <ellipse cx="45" cy="97" rx="21" ry="6"
               fill={brulee ? "#161210" : "#1B1712"} stroke={brulee ? "rgba(255,69,58,.18)" : "rgba(255,255,255,.05)"}/>
      <ellipse cx="45" cy="95.6" rx="15" ry="3.6" fill={brulee ? "#231A14" : "#262016"} opacity=".9"/>

      {vide ? (
        // Rien n'est planté ici : deux creux dans la terre, pas un cadavre.
        <g opacity=".5" stroke="rgba(255,255,255,.14)" strokeWidth="1.1" fill="none">
          <path d="M38,95 a3,1.6 0 1,0 6,0 a3,1.6 0 1,0 -6,0"/>
          <path d="M47,96.5 a2.6,1.4 0 1,0 5.2,0 a2.6,1.4 0 1,0 -5.2,0"/>
        </g>
      ) : (
        <g opacity={jachere ? 0.26 : 1}
           transform={`translate(45,96) ${fanee ? "rotate(9) scale(.96,.9)" : brulee ? "rotate(13) scale(.9,.8)" : ""}`}>
          {palier === 0 ? (
            <g>
              <ellipse cx="0" cy="-5" rx="3.8" ry="5" fill={brulee ? "#3A2F22" : C.goldD} transform="rotate(-12)"/>
              <ellipse cx="-1" cy="-6.5" rx="1.3" ry="1.9" fill={brulee ? "#4A3C2C" : C.goldL} opacity=".8" transform="rotate(-12)"/>
            </g>
          ) : (
            <>
              <path d={`M0,0 C-2.4,${-H*0.35} 2.8,${-H*0.68} 0.6,${-H}`}
                    stroke={cTige} strokeWidth={palier >= 4 ? 3 : 2.3} fill="none" strokeLinecap="round"/>
              {PLANTE_FEU[palier].map(([y, len, ep], i) => (
                <g key={i}>
                  <path d={traitFeuille(-0.4, -y,      -1, len, ep)} fill={cFeuille}/>
                  <path d={traitFeuille( 0.4, -y - 3.5, 1, len * 0.92, ep)} fill={cFeuille} opacity=".92"/>
                </g>
              ))}
              {palier === 4 && (
                <g transform={`translate(0.6,${-H})`}>
                  <ellipse cx="0" cy="-5.5" rx="5" ry="8.6" fill={cFleur}/>
                  <path d="M-4.6,-2 C-3.4,-7.4 3.4,-7.4 4.6,-2 C2.6,-4.4 -2.6,-4.4 -4.6,-2 Z" fill={cTige}/>
                </g>
              )}
              {palier === 5 && (
                <g transform={`translate(0.6,${-H})`}>
                  {[0,60,120,180,240,300].map(a => (
                    <ellipse key={a} cx="0" cy="-7.6" rx="4.7" ry="8.2" transform={`rotate(${a})`} fill={cFleur} opacity=".96"/>
                  ))}
                  <circle r="4" fill={cCoeur}/>
                </g>
              )}
            </>
          )}
          {brulee && (
            <g>
              <circle cx="-6" cy="-6" r="1.5" fill={C.red} opacity=".55"/>
              <circle cx="5"  cy="-13" r="1.1" fill={C.orange} opacity=".5"/>
            </g>
          )}
        </g>
      )}
    </svg>
  );
};

// ─── L'ONGLET ────────────────────────────────────────────────────────────────
function GardenTab({ habits, completions, journal, profile, activeDayKey, score, setTab, streaks, tasks }) {
  const [ouvert, setOuvert] = useState(null);   // domaine dont la fiche est ouverte

  const jardin = useMemo(() => {
    const cats = Object.keys(CATS);
    const vide = { pts:0, record:0, serie:0, record_serie:0, bons:0, manques:0, suivis:0,
                   suite:[], jamais:true, ratioJour:null, manqueJour:0, etat:"vide" };
    const etat = {}; cats.forEach(c => { etat[c] = { ...vide, suite:[], trace:[] }; });

    // Point de départ : le plus tardif entre la coupure d'analyse, la première
    // coche connue et un an en arrière. Balayer plus loin ne change rien au
    // résultat (les points sont bornés) et coûte des millisecondes à chaque
    // rendu.
    const clesComp = Object.keys(completions || {});
    const premiere = clesComp.length ? clesComp.slice().sort()[0] : activeDayKey;
    const bornes = [premiere, addDays(activeDayKey, -365)];
    if (profile?.dataStartDate) bornes.push(profile.dataStartDate);
    let debut = bornes.sort().pop();
    if (debut > activeDayKey) debut = activeDayKey;

    const n = Math.max(0, diffDays(debut, activeDayKey));
    const jours = Array.from({ length: n + 1 }, (_, i) => addDays(debut, i));

    // Jour suivi = au moins une case cochée, ou une note du soir. Voir l'en-tête.
    const suivi = (dk) => {
      const c = completions?.[dk];
      if (c && Object.values(c).some(Boolean)) return true;
      return !!journal?.[dk];
    };

    for (const dk of jours) {
      const traque = suivi(dk);
      const comp = completions?.[dk] || {};
      const dernier = dk === activeDayKey;

      // Un seul passage sur les habitudes, réparti par domaine : countsOn est
      // la fonction la plus chère du fichier (une habitude à rythme libre
      // balaie sa semaine), on ne l'appelle pas cinq fois par jour.
      const seau = {};
      const reste = {};
      for (const h of habits) {
        if (!countsOn(h, dk, completions)) continue;
        const s = seau[h.cat] || (seau[h.cat] = [0, 0]);
        const p = h.nn ? 2 : 1;
        s[0] += p;
        if (comp[h.id]) s[1] += p; else (reste[h.cat] || (reste[h.cat] = [])).push(p);
      }

      for (const cat of cats) {
        const e = etat[cat];
        const s = seau[cat];
        if (!s || !s[0]) continue;              // rien à faire dans ce domaine ce jour-là
        e.jamais = false;
        if (!traque) continue;                  // jour non suivi : le jardin ne bouge pas
        const r = s[1] / s[0];

        if (dernier) {
          // Journée en cours : seul le bonus s'applique, et on prépare le
          // « il te manque X » affiché sur la fiche.
          e.ratioJour = r;
          if (r >= SEUIL_POUSSE) { e.pts = Math.min(JARDIN_MAX, e.pts + 1); }
          else {
            let manque = Math.ceil(SEUIL_POUSSE * s[0]) - s[1];
            let k = 0;
            for (const p of (reste[cat] || []).slice().sort((a, b) => b - a)) {
              if (manque <= 0) break; manque -= p; k++;
            }
            e.manqueJour = k;
          }
        } else {
          e.suivis++;
          if (r >= SEUIL_POUSSE)      { e.pts = Math.min(JARDIN_MAX, e.pts + 1); e.bons++; e.serie++; }
          else if (r >= SEUIL_TIENT)  { e.serie = 0; }
          else                        { e.pts = Math.max(0, e.pts - MALUS); e.manques++; e.serie = 0; }
          e.record_serie = Math.max(e.record_serie, e.serie);
          e.suite.push(e.pts);
          e.trace.push([dk, e.pts]);
        }
        e.record = Math.max(e.record, e.pts);
      }
    }

    for (const cat of cats) {
      const e = etat[cat];
      e.palier = palierDe(e.pts);
      e.palierRecord = palierDe(e.record);
      // Le domaine a-t-il encore une habitude debout AUJOURD'HUI ? C'est ce
      // qui décide d'une parcelle vide, pas l'historique : mettre toutes ses
      // habitudes de sport en pause, c'est laisser la parcelle en jachère —
      // pas tuer la plante. L'interrupteur des routines sort déjà ces jours
      // du score, il doit les sortir du jardin de la même façon.
      e.debout = habits.some(h => h.cat === cat && habitLive(h, activeDayKey));
      const fen = e.suite.slice(-FENETRE_FEU);
      const haut = fen.length ? Math.max(...fen) : 0;
      e.etat = !e.debout ? (e.palierRecord > 0 ? "jachere" : "vide")
             : (haut - e.pts) >= CHUTE_FEU ? "brulee"
             : e.palier < e.palierRecord ? "fanee"
             : "ok";
      // En jachère on montre ce qu'elle était, en transparence : la plante
      // n'a pas disparu, elle attend. Une parcelle rase effacerait six mois.
      e.palierVu = e.etat === "jachere" ? e.palierRecord : e.palier;
      const suiv = PALIERS[e.palier + 1];
      e.versSuivant = suiv ? suiv.min - e.pts : 0;
      e.suivant = suiv ? suiv.nom : null;
      // Au dernier palier, la question n'est plus « combien pour monter » mais
      // « combien avant de retomber » : c'est le seul chiffre qui reste utile.
      e.marge = e.pts - PALIERS[e.palier].min;
    }

    // Le ciel : la moyenne des sept derniers jours SUIVIS, jour actif compris.
    const sept = jours.slice(-7).filter(suivi);
    const moy = sept.length ? Math.round(sept.reduce((a, dk) => a + score(dk).pct, 0) / sept.length) : null;

    return { etat, cats, meteo: moy, joursCiel: sept.length, debut };
  }, [habits, completions, journal, profile, activeDayKey, score]);

  const { etat, cats, meteo } = jardin;
  const m = meteoDe(meteo == null ? 0 : meteo);
  const clair = meteo == null ? 0.1 : Math.max(0, Math.min(1, meteo / 85));
  const vivantes = cats.filter(c => etat[c].debout);
  const enFleur  = vivantes.filter(c => etat[c].palier === 5).length;

  // Ce qui est encore jouable aujourd'hui : les domaines debout qui n'ont pas
  // encore franchi le seuil, avec le nombre d'habitudes qui manquent.
  const aujourdhui = cats
    .filter(c => etat[c].debout && etat[c].manqueJour > 0)
    .map(c => ({ cat:c, manque: etat[c].manqueJour }))
    .sort((a, b) => a.manque - b.manque)
    .slice(0, 3);

  // La courbe : le jardin entier, jour suivi par jour suivi. Les traces des
  // cinq domaines n'ont pas la même longueur (un domaine né plus tard en a
  // moins) : on les aligne par la FIN, c'est-à-dire sur aujourd'hui.
  const courbe = useMemo(() => {
    const traces = cats.map(c => etat[c].trace.map(t => t[1])).filter(t => t.length);
    if (!traces.length) return { total: [], jours: 0, max: 8, var: 0 };
    const jours = Math.max(...traces.map(t => t.length));
    const total = [];
    for (let i = 0; i < jours; i++) {
      let somme = 0;
      for (const t of traces) {
        const k = i - (jours - t.length);          // aligné par la fin
        if (k >= 0) somme += t[k];
      }
      total.push(somme);
    }
    const recul = total.length > 30 ? total[total.length - 31] : total[0];
    return { total, jours, max: Math.max(10, ...total),
             var: total[total.length - 1] - recul };
  }, [cats, etat]);

  const medailles = useMemo(() => medaillesDe({
    habits, completions, streaks, tasks, score, ancre: activeDayKey || todayStr(),
  }), [habits, completions, streaks, tasks, score, activeDayKey]);

  const fiche = ouvert ? etat[ouvert] : null;
  const habitsDuDomaine = ouvert
    ? habits.filter(h => h.cat === ouvert && isActiveOn(h, activeDayKey))
    : [];

  return (
    <div className="stagger">
      {/* ── LE CIEL ───────────────────────────────────────────────────────── */}
      <div className="ciel">
        <Ciel clair={clair}/>
        <div className="ciel-texte">
          <div className="ciel-nom">{m.nom}</div>
          <div className="ciel-sous">
            {meteo == null
              ? "Aucun jour suivi cette semaine — le jardin attend."
              : `Semaine à ${meteo} % · ${jardin.joursCiel} jour${jardin.joursCiel > 1 ? "s" : ""} suivi${jardin.joursCiel > 1 ? "s" : ""}`}
          </div>
        </div>
      </div>

      {/* ── LE JARDIN ─────────────────────────────────────────────────────── */}
      <div className="sol">
        <div className="sol-grille">
          {cats.map((cat, i) => {
            const e = etat[cat];
            const c = CATS[cat] || {};
            return (
              <button key={cat} className={`parcelle p${i} ${e.etat}`} onClick={() => setOuvert(cat)}
                      aria-label={`${cat} — ${e.debout ? PALIERS[e.palier].nom : "parcelle au repos"}`}>
                <Plante palier={e.palierVu} etat={e.etat}/>
                <span className="parcelle-nom">
                  <Icon name={c.icon || "check"} size={11}/> {cat}
                </span>
                <span className="parcelle-etat">
                  {e.etat === "vide"    ? "libre"
                 : e.etat === "jachere" ? "en jachère"
                 : PALIERS[e.palier].nom}
                  {e.etat === "fanee"  && " · fanée"}
                  {e.etat === "brulee" && " · brûlée"}
                </span>
                {/* LA JAUGE. C'est elle qui manquait : « Germe » tout seul ne
                    dit pas si on est au début du germe ou à un point de la
                    pousse. Nour disait ne pas sentir l'évolution — il n'y
                    avait rien à sentir, le palier ne bouge qu'une fois tous
                    les huit jours et entre les deux l'écran était identique. */}
                {e.debout && e.suivant && (
                  <span className="parcelle-jauge" title={`${e.versSuivant} vers ${e.suivant}`}>
                    <i style={{width:`${Math.round(100 * (e.pts - PALIERS[e.palier].min) /
                        Math.max(1, PALIERS[e.palier + 1].min - PALIERS[e.palier].min))}%`}}/>
                  </span>
                )}
                {e.debout && e.suivant && (
                  <span className="parcelle-reste">{e.versSuivant} vers {e.suivant}</span>
                )}
              </button>
            );
          })}
        </div>
      </div>

      {/* CE QU'IL RESTE À FAIRE CE SOIR. Le jardin ne disait que le passé.
          Ici il dit ce qui est encore jouable aujourd'hui — c'est la seule
          chose qui donne envie de rouvrir la page avant minuit. */}
      {aujourdhui.length > 0 && (
        <div className="jardin-ce-soir">
          <div className="jcs-t">Encore jouable ce soir</div>
          {aujourdhui.map(x => (
            <div key={x.cat} className="jcs-l">
              <Icon name={(CATS[x.cat] || {}).icon || "check"} size={12} color={C.gold}/>
              <span><b>{x.cat}</b> — encore {x.manque} habitude{x.manque > 1 ? "s" : ""} et la plante pousse d'un point.</span>
            </div>
          ))}
        </div>
      )}

      {/* LA COURBE. « Je ne sens pas l'évolution » : il n'y avait aucun
          avant/après à l'écran, juste l'état du jour. Cinq lignes sur les
          jours suivis, et six mois de constance deviennent visibles d'un
          coup d'oeil. */}
      {courbe.jours > 2 && (
        <div className="jardin-courbe">
          <div className="jcs-ent">
            <span className="jcs-t">La croissance</span>
            <span className={`jc-var ${courbe.var >= 0 ? "haut" : "bas"}`}>
              <Icon name={courbe.var >= 0 ? "trendUp" : "trendDown"} size={11}/>
              {courbe.var >= 0 ? "+" : "−"}{Math.abs(courbe.var)} sur 30 jours
            </span>
          </div>
          <CourbeJardin pts={courbe.total} max={courbe.max} repere={false}/>
          <div className="jc-pied">
            Les cinq plantes additionnées, sur {courbe.jours} jours suivis.
            Le détail d'un domaine est dans sa parcelle.
          </div>
        </div>
      )}

      <Medailles liste={medailles}/>

      <div className="jardin-bilan">
        {vivantes.length === 0
          ? "Aucune routine active : tout le jardin est au repos. Va planter dans Moi → Routines."
          : enFleur > 0
            ? `${enFleur} plante${enFleur > 1 ? "s" : ""} en fleur sur ${vivantes.length} cultivée${vivantes.length > 1 ? "s" : ""}. Touche une parcelle pour voir ce qu'il lui faut.`
            : "Touche une parcelle pour voir ce qu'il lui faut."}
      </div>

      {/* ── LA FICHE D'UNE PARCELLE ───────────────────────────────────────── */}
      {fiche && (
        <Modal title={ouvert} onClose={() => setOuvert(null)}>
          {!fiche.debout ? (
            <div>
              <div style={{display:"flex",alignItems:"center",gap:16,marginBottom:16}}>
                <div style={{width:92,flex:"0 0 92px"}}><Plante palier={fiche.palierVu} etat={fiche.etat}/></div>
                <div style={{minWidth:0}}>
                  <div style={{fontSize:20,fontWeight:800,color:C.text,letterSpacing:-.3}}>
                    {fiche.etat === "jachere" ? "En jachère" : "Parcelle libre"}
                  </div>
                  <div style={{fontSize:13,color:C.text3,marginTop:3,lineHeight:1.45}}>
                    Aucune habitude active dans ce domaine aujourd'hui.
                  </div>
                </div>
              </div>
              <div style={{color:C.text2,fontSize:13.5,lineHeight:1.55}}>
                {fiche.etat === "jachere"
                  ? <>Elle était montée jusqu'à <b style={{color:C.gold}}>{PALIERS[fiche.palierRecord].nom}</b>, puis les routines ont été mises en pause. Une pause ne fane rien : ces jours-là ne comptent pas contre toi, et la plante reprend là où elle s'est arrêtée.</>
                  : <>Rien n'a jamais été planté ici. Une parcelle libre ne compte pas contre toi.</>}
              </div>
              <Btn style={{marginTop:16}} onClick={() => { setOuvert(null); setTab("me"); }}>
                <Icon name="plus" size={14}/> {fiche.etat === "jachere" ? "Réactiver les routines" : "Planter une routine"}
              </Btn>
            </div>
          ) : (
            <div style={{display:"flex",flexDirection:"column",gap:16}}>
              <div style={{display:"flex",alignItems:"center",gap:16}}>
                <div style={{width:92,flex:"0 0 92px"}}><Plante palier={fiche.palier} etat={fiche.etat}/></div>
                <div style={{minWidth:0}}>
                  <div style={{fontSize:20,fontWeight:800,color:C.text,letterSpacing:-.3}}>{PALIERS[fiche.palier].nom}</div>
                  <div style={{fontSize:13,color:C.text3,marginTop:2}}>{PALIERS[fiche.palier].dit}</div>
                  <div style={{fontSize:12,color:C.gold,marginTop:8,fontWeight:700,...T.num}}>
                    {fiche.pts} / {JARDIN_MAX} points
                  </div>
                </div>
              </div>

              {/* La jauge vers le palier suivant : le seul chiffre qui dit quoi faire. */}
              <div>
                <div className="jauge"><span style={{width:`${Math.round((fiche.pts / JARDIN_MAX) * 100)}%`}}/></div>
                <div style={{fontSize:12,color:C.text3,marginTop:8,lineHeight:1.5}}>
                  {fiche.suivant
                    ? <>Encore <b style={{color:C.text}}>{fiche.versSuivant} jour{fiche.versSuivant > 1 ? "s" : ""} tenu{fiche.versSuivant > 1 ? "s" : ""}</b> pour atteindre <b style={{color:C.text}}>{fiche.suivant}</b>.</>
                    : <>Palier maximum. <b style={{color:C.text}}>{fiche.marge} point{fiche.marge > 1 ? "s" : ""} de marge</b> avant de redescendre — soit {Math.ceil(fiche.marge / MALUS)} jour{Math.ceil(fiche.marge / MALUS) > 1 ? "s" : ""} manqué{Math.ceil(fiche.marge / MALUS) > 1 ? "s" : ""}.</>}
                </div>
              </div>

              {fiche.etat === "brulee" && (
                <div className="jardin-alerte" style={{borderColor:"rgba(255,69,58,.3)",color:"#FFB4AE"}}>
                  Elle a brûlé : {fiche.record - fiche.pts} points perdus en deux semaines.
                  La terre s'en souvient — elle repart du même endroit, pas de zéro.
                </div>
              )}
              {fiche.etat === "fanee" && (
                <div className="jardin-alerte">
                  Elle était montée jusqu'à <b>{PALIERS[fiche.palierRecord].nom}</b>. Rien n'est perdu : le palier revient au même prix qu'il a coûté.
                </div>
              )}

              {/* La courbe du domaine, avec ses paliers. Ici elle a un sens :
                  on voit à quel moment la plante a franchi chaque étage, et
                  combien de fois elle est retombée. C'est l'histoire de la
                  parcelle, pas son état d'aujourd'hui. */}
              {fiche.trace.length > 2 && (
                <div style={{margin:"4px 0 16px"}}>
                  <CourbeJardin pts={fiche.trace.map(t => t[1])}
                                max={Math.max(10, fiche.record)} haut={74}/>
                  <div className="jc-pied">
                    {fiche.trace.length} jours suivis · record {fiche.record} pts
                    ({PALIERS[fiche.palierRecord].nom})
                  </div>
                </div>
              )}

              <div className="jardin-faits">
                <div><b>{fiche.ratioJour == null ? "—" : Math.round(fiche.ratioJour * 100) + " %"}</b><span>aujourd'hui</span></div>
                <div><b>{fiche.serie}</b><span>d'affilée</span></div>
                <div><b>{fiche.record_serie}</b><span>record</span></div>
                <div><b>{fiche.bons}/{fiche.suivis}</b><span>tenus</span></div>
              </div>

              <div className="jardin-aujourdhui">
                {fiche.ratioJour == null
                  ? "Rien à faire dans ce domaine aujourd'hui."
                  : fiche.ratioJour >= SEUIL_POUSSE
                    ? "La journée est tenue : la plante a déjà poussé d'un cran."
                    : fiche.manqueJour > 0
                      ? <>Encore <b style={{color:C.gold}}>{fiche.manqueJour} habitude{fiche.manqueJour > 1 ? "s" : ""}</b> aujourd'hui et elle pousse.</>
                      : "La journée n'est pas encore tenue."}
              </div>

              {habitsDuDomaine.length > 0 && (
                <div>
                  <div style={{fontSize:11,letterSpacing:1.2,color:C.text4,fontWeight:700,marginBottom:8}}>CE QUI LA NOURRIT</div>
                  <div style={{display:"flex",flexDirection:"column",gap:6}}>
                    {habitsDuDomaine.map(h => {
                      const fait = !!(completions?.[activeDayKey] || {})[h.id];
                      const compte = countsOn(h, activeDayKey, completions);
                      return (
                        <div key={h.id} style={{
                          display:"flex",alignItems:"center",gap:10,padding:"9px 12px",borderRadius:R.sm,
                          background:C.card2,border:`1px solid ${C.border}`,opacity:compte ? 1 : .45,
                        }}>
                          <Icon name={fait ? "checkCircle" : "clock"} size={15} color={fait ? C.gold : C.text4}/>
                          <span style={{fontSize:13,color:fait ? C.text : C.text2,flex:1,minWidth:0}}>{h.label}</span>
                          {h.nn && <span style={{fontSize:10,fontWeight:800,color:C.goldD,letterSpacing:.6}}>×2</span>}
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}

              <Btn variant="ghost" onClick={() => { setOuvert(null); setTab("today"); }}>
                <Icon name="check" size={14}/> Aller cocher
              </Btn>
            </div>
          )}
        </Modal>
      )}

      {/* ── LA RÈGLE, ÉCRITE ──────────────────────────────────────────────── */}
      <Card style={{marginTop:14}}>
        <div style={{fontSize:11,letterSpacing:1.2,color:C.text4,fontWeight:700,marginBottom:10}}>LA RÈGLE DU JARDIN</div>
        <div className="jardin-regle">
          <div><i style={{background:C.gold}}/><span><b>60 % d'un domaine tenu</b> dans la journée : la plante gagne un point.</span></div>
          <div><i style={{background:C.text4}}/><span><b>Entre 25 et 60 %</b> : elle ne bouge pas.</span></div>
          <div><i style={{background:C.red}}/><span><b>Moins de 25 %</b> : elle perd trois points. Un jour manqué, trois jours à rattraper.</span></div>
          <div><i style={{background:"transparent",border:`1px dashed ${C.border2}`}}/><span><b>Un jour non suivi</b> ne compte pas — ni pour, ni contre.</span></div>
        </div>
        <div style={{fontSize:12,color:C.text4,marginTop:12,lineHeight:1.5}}>
          Le ciel suit la moyenne des sept derniers jours. Une bonne semaine le dégage ; une seule journée ne le gâche pas.
        </div>
      </Card>
    </div>
  );
}

/* ══════════════════════════════════════════════════════════════════════════
   LA SÉRIE D'ABSTINENCE
   ──────────────────────────────────────────────────────────────────────────
   Une habitude cochée répond à « est-ce que je l'ai fait aujourd'hui ». Ici
   la question est l'inverse : « depuis combien de jours je ne l'ai pas
   fait ». Une case à cocher ne sait pas dire ça — elle redemande chaque
   matin, et un jour oublié ressemble à une rechute.

   Donc un seul geste, et seulement quand ça arrive : « j'ai craqué ». Le
   reste se compte tout seul. Il n'y a rien à faire les bons jours, ce qui
   est exactement la bonne charge mentale pour ce sujet-là.

   Ce qui est stocké : une date de départ et la LISTE DES CHUTES. Pas le
   compteur — un compteur se désynchronise dès qu'on corrige le passé, alors
   que la liste des chutes se recalcule toujours juste. Et c'est elle qui
   porte l'information utile : les records, et le fait de voir que les
   séries s'allongent même quand on rechute.

   Une chute n'efface pas le record. C'est tout l'intérêt : tenir 21 jours
   puis tomber, ce n'est pas revenir au point de départ.
   ══════════════════════════════════════════════════════════════════════ */

// Tout se déduit de {debut, chutes}. Une chute le jour C veut dire : la série
// s'est arrêtée à C, et la suivante repart le lendemain.
const calcAbstinence = (st, jour) => {
  const debut = st?.debut || null;
  if (!debut) return null;
  const chutes = [...new Set((st?.chutes || []).filter(Boolean))]
    .filter(c => c >= debut && c <= jour).sort();
  const series = [];
  let ancre = debut;
  for (const c of chutes) { series.push(Math.max(0, diffDays(ancre, c))); ancre = addDays(c, 1); }
  const actuelle = jour >= ancre ? diffDays(ancre, jour) + 1 : 0;
  const record = Math.max(actuelle, 0, ...series);
  const moyenne = series.length ? Math.round(series.reduce((a, b) => a + b, 0) / series.length) : null;
  return { debut, chutes, series, actuelle, record, moyenne, depuis: ancre, ruptures: chutes.length };
};

// ATTENTION, et deux appels s'y sont déjà trompés en silence : `calcAbstinence`
// prend la SÉRIE (`{debut, chutes}`), pas le document `streaks` qui la
// contient. Passé le document, elle ne trouvait pas `debut`, rendait null, et
// la mesure disparaîssait des analyses sans le moindre message — la série
// d'abstinence n'a donc jamais été croisée avec quoi que ce soit, alors que
// c'est précisément une des questions de Nour.
//
// D'où ces deux accesseurs : ils prennent le DOCUMENT et font le déballage.
// Tout ce qui lit `streaks` passe par eux.
const serieAbstinence = (streaks, jour) => calcAbstinence(streaks?.abstinence, jour);

// La longueur de série à une date quelconque — c'est cette fonction que lit
// le moteur de corrélations, pour pouvoir répondre à « est-ce que ça joue sur
// la prière, sur le sommeil, sur l'humeur ».
const abstinenceAu = (streaks, jour) => {
  const a = serieAbstinence(streaks, jour);
  return a ? a.actuelle : null;
};

const AbstinenceCard = ({ streaks, setStreaks, jour }) => {
  const [ouvert, setOuvert] = useState(false);
  const st = streaks?.abstinence || {};
  const a = calcAbstinence(st, jour);

  const demarrer = (d) => setStreaks(p => ({ ...(p || {}), abstinence: { ...(p?.abstinence || {}), debut: d, chutes: (p?.abstinence?.chutes) || [] } }));
  const noter = (d) => setStreaks(p => {
    const prev = p?.abstinence || {};
    const l = [...new Set([...(prev.chutes || []), d])].sort();
    return { ...(p || {}), abstinence: { ...prev, debut: prev.debut || d, chutes: l } };
  });
  const retirer = (d) => setStreaks(p => {
    const prev = p?.abstinence || {};
    return { ...(p || {}), abstinence: { ...prev, chutes: (prev.chutes || []).filter(x => x !== d) } };
  });

  const craque = () => {
    if (!confirm(`Noter une rupture au ${fmtShort(jour)} ?\n\nTa série repart demain. Ton record, lui, reste.`)) return;
    noter(jour);
  };
  const chuteAujourdhui = (st.chutes || []).includes(jour);

  return (
    <>
      <Card style={{padding:16}}>
        <div style={{display:"flex",alignItems:"center",gap:10,marginBottom:a ? 12 : 10}}>
          <Icon name="shield" size={15} color={C.gold}/>
          <span style={{fontSize:11,fontWeight:700,color:C.text3,letterSpacing:1.1}}>ABSTINENCE</span>
          {a && (
            <button onClick={()=>setOuvert(true)} title="Voir les séries"
              style={{marginLeft:"auto",background:"none",border:"none",padding:0,cursor:"pointer",
                      color:C.text4,fontSize:11,fontWeight:600,fontFamily:FONT,
                      display:"inline-flex",alignItems:"center",gap:4}}>
              détail <Icon name="chevR" size={12}/>
            </button>
          )}
        </div>

        {!a ? (
          <div>
            <div style={{fontSize:13,color:C.text2,lineHeight:1.55,marginBottom:14}}>
              Un compteur, un seul geste : tu n'as rien à faire les jours où tu tiens,
              seulement à dire quand tu craques. Le record reste même après une rupture.
            </div>
            <Btn onClick={()=>demarrer(jour)}><Icon name="play" size={14}/> Démarrer aujourd'hui</Btn>
          </div>
        ) : (
          <>
            <div style={{display:"flex",alignItems:"baseline",justifyContent:"center",gap:8}}>
              <span style={{fontSize:54,fontWeight:800,letterSpacing:-2.4,
                            color:chuteAujourdhui ? C.text3 : C.gold,
                            textShadow:chuteAujourdhui ? "none" : `0 0 36px rgba(${GOLD_RGB},.3)`,
                            ...T.num}}>{a.actuelle}</span>
              <span style={{fontSize:14,fontWeight:600,color:C.text3}}>
                {a.actuelle > 1 ? "jours" : "jour"}
              </span>
            </div>
            <div style={{textAlign:"center",fontSize:12,color:C.text3,fontWeight:600,marginTop:2}}>
              {chuteAujourdhui
                ? "Rupture notée aujourd'hui. Ça repart demain."
                : a.actuelle >= a.record && a.record > 0
                  ? "C'est ton record, là, maintenant."
                  : <>record <b style={{color:C.text2}}>{a.record} j</b>
                     {a.ruptures > 0 && <> · {a.ruptures} rupture{a.ruptures > 1 ? "s" : ""}</>}</>}
            </div>
            {/* LA FRISE DES JALONS, reprise de la vidéo (« 1d 3d 7d 14d 30d
                90d · Next medal at 7 days »). Elle remplace la barre vers le
                record, qui était trompeuse au début : à 1 jour avec un record
                de 1, elle était PLEINE — on avait l'air arrivé alors qu'on
                commence. Un chemin avec une prochaine étape dit la vérité et
                donne quelque chose à viser. */}
            <FriseJalons jours={chuteAujourdhui ? 0 : a.actuelle}/>
            {!chuteAujourdhui && (
              <button onClick={craque} style={{
                marginTop:14,width:"100%",padding:"11px 0",borderRadius:R.sm,
                border:`1px solid ${C.border2}`,background:"transparent",
                color:C.text3,fontSize:12.5,fontWeight:600,cursor:"pointer",fontFamily:FONT,
              }}>J'ai craqué</button>
            )}
          </>
        )}
      </Card>

      {ouvert && a && (
        <Modal title="Abstinence" onClose={()=>setOuvert(false)}>
          <div style={{display:"flex",flexDirection:"column",gap:16}}>
            <div className="jardin-faits">
              <div><b>{a.actuelle}</b><span>en cours</span></div>
              <div><b>{a.record}</b><span>record</span></div>
              <div><b>{a.moyenne ?? "—"}</b><span>moyenne</span></div>
              <div><b>{a.ruptures}</b><span>ruptures</span></div>
            </div>

            <div>
              <div style={{fontSize:11,letterSpacing:1.2,color:C.text4,fontWeight:700,marginBottom:8}}>DEPUIS LE DÉBUT</div>
              <input type="date" value={a.debut} max={jour}
                onChange={e=>e.target.value && demarrer(e.target.value)}
                style={fieldStyle} aria-label="Premier jour du compteur"/>
              <div style={{fontSize:11,color:C.text4,marginTop:7,lineHeight:1.5}}>
                Recule cette date si tu tenais déjà avant d'installer le compteur.
              </div>
            </div>

            {a.series.length > 0 && (() => {
              const iRecord = a.record > 0 ? a.series.indexOf(a.record) : -1;
              return (
              <div>
                <div style={{fontSize:11,letterSpacing:1.2,color:C.text4,fontWeight:700,marginBottom:8}}>LES SÉRIES</div>
                <div style={{display:"flex",flexDirection:"column",gap:6}}>
                  {a.chutes.map((c, i) => (
                    <div key={c} style={{
                      display:"flex",alignItems:"center",gap:10,padding:"9px 12px",borderRadius:R.sm,
                      background:C.card2,border:`1px solid ${C.border}`,
                    }}>
                      <span style={{fontSize:15,fontWeight:800,color:i === iRecord ? C.gold : C.text2,
                                    minWidth:34,...T.num}}>{a.series[i]} j</span>
                      <span style={{fontSize:12,color:C.text3,flex:1,minWidth:0}}>
                        rupture le {fmtShort(c)}
                        {i === iRecord && " · meilleure série"}
                      </span>
                      <IconBtn name="x" onClick={()=>retirer(c)} title="Retirer cette rupture (erreur de saisie)"/>
                    </div>
                  ))}
                  <div style={{
                    display:"flex",alignItems:"center",gap:10,padding:"9px 12px",borderRadius:R.sm,
                    background:`rgba(${GOLD_RGB},.06)`,border:`1px solid rgba(${GOLD_RGB},.18)`,
                  }}>
                    <span style={{fontSize:15,fontWeight:800,color:C.gold,minWidth:34,...T.num}}>{a.actuelle} j</span>
                    <span style={{fontSize:12,color:C.text2}}>en cours, depuis le {fmtShort(a.depuis)}</span>
                  </div>
                </div>
              </div>
            );})()}

            <div style={{fontSize:12,color:C.text4,lineHeight:1.55}}>
              Le compteur alimente les analyses : tu verras si tes séries vont avec
              ton sommeil, ta prière, ton humeur ou ton travail — sans avoir à le deviner.
            </div>
          </div>
        </Modal>
      )}
    </>
  );
};

function MeTab(props) {
  const [section, setSection] = useState("hub");
  if (section === "hub") return <MeHub setSection={setSection} {...props}/>;
  if (section === "routines") return <RoutineSection back={()=>setSection("hub")} {...props}/>;
  if (section === "focus") return <FocusSection back={()=>setSection("hub")} {...props}/>;
  if (section === "profile") return <ProfileSection back={()=>setSection("hub")} {...props}/>;
  if (section === "goals") return <GoalsSection back={()=>setSection("hub")} {...props}/>;
  if (section === "finance") return <FinanceSection back={()=>setSection("hub")} {...props}/>;
  if (section === "securite") return <SecuriteSection back={()=>setSection("hub")}/>;
  if (section === "notifs") return <NotificationsSection back={()=>setSection("hub")}/>;
  return null;
}

function MeHub({setSection, habits, goals, profile, workSess, finance}) {
  const focusMin = workSess.filter(s=>s.date===todayStr()).reduce((a,b)=>a+(b.duration||0),0);
  const txs = Array.isArray(finance) ? finance : [];
  const balance = txs.reduce((a,t) => a + (t.type==="income" ? +t.amount||0 : -(+t.amount||0)), 0);
  const an = anneeEnCours();
  const nAn = (goals||[]).filter(g => anneeObjectif(g) === an).length;
  const cards = [
    {id:"routines", icon:"rotate",    title:"Routines",  sub:`${habits.length} habitudes · ${habits.filter(h=>h.nn).length} NN`, color:C.green},
    {id:"focus",    icon:"clock",     title:"Focus",     sub:`${fmtMin(focusMin)||"0m"} aujourd'hui`, color:C.gold},
    {id:"finance",  icon:"briefcase", title:"Finance",   sub:txs.length?`${balance>=0?"+":""}${balance.toLocaleString("fr-FR")} € · ${txs.length} tx`:"Suivi argent", color:C.gold},
    {id:"profile",  icon:"user",      title:"Profil",    sub:profile.age?`${profile.age} ans · ${profile.weight||"?"}kg`:"À compléter", color:C.text2},
    {id:"goals",    icon:"target",    title:`Objectifs ${an}`, sub:nAn?`${nAn} objectif${nAn>1?"s":""} défini${nAn>1?"s":""}`:"À définir", color:C.gold},
    {id:"notifs",   icon:"alert",     title:"Notifications", sub:"Rappels du matin et du soir", color:C.gold},
    {id:"securite", icon:"shield",    title:"Sécurité",  sub:"Code d'accès et Face ID", color:C.text2},
  ];
  return (
    <div style={{display:"flex",flexDirection:"column",gap:14,animation:"fadeIn .3s"}}>
      <PageHero titre="Moi" sous="Routines, objectifs et profil"/>
      <div style={{display:"grid",gridTemplateColumns:"repeat(auto-fit, minmax(180px, 1fr))",gap:10}}>
        {cards.map(c=>(
          <button key={c.id} onClick={()=>setSection(c.id)} style={{
            background:C.card,border:`1px solid ${C.border}`,borderRadius:18,padding:18,cursor:"pointer",
            textAlign:"left",fontFamily:FONT,color:C.text,
            backdropFilter:"blur(14px)",WebkitBackdropFilter:"blur(14px)",
            boxShadow:"0 10px 30px -18px rgba(0,0,0,0.6), inset 0 1px 0 rgba(255,255,255,0.03)",
            transition:"transform .18s cubic-bezier(.2,.8,.2,1), border-color .2s, box-shadow .25s",
          }} onMouseEnter={e=>{e.currentTarget.style.borderColor=c.color+"50";e.currentTarget.style.transform="translateY(-1px)";e.currentTarget.style.boxShadow=`0 18px 40px -18px ${c.color}44, inset 0 1px 0 rgba(255,255,255,0.04)`;}}
             onMouseLeave={e=>{e.currentTarget.style.borderColor=C.border;e.currentTarget.style.transform="";e.currentTarget.style.boxShadow="0 10px 30px -18px rgba(0,0,0,0.6), inset 0 1px 0 rgba(255,255,255,0.03)";}}>
            <div style={{marginBottom:12}}><Icon name={c.icon} size={22} color={c.color}/></div>
            <div style={{fontSize:15,fontWeight:700,color:c.color,marginBottom:3,letterSpacing:-0.3}}>{c.title}</div>
            <div style={{fontSize:12,color:C.text3,fontWeight:500}}>{c.sub}</div>
          </button>
        ))}
      </div>
    </div>
  );
}


// Le code d'accès et Face ID. Tout est local au téléphone : rien de ce qui
// est réglé ici ne part dans Firestore, et changer de téléphone remet le
// code par défaut. C'est voulu — un code synchronisé dans une base lisible
// par tous ne protégerait rien du tout.
function SecuriteSection({back}) {
  const [etape, setEtape]   = useState("vue");   // "vue" | "ancien" | "neuf" | "encore"
  const [buf, setBuf]       = useState("");
  const [neuf, setNeuf]     = useState("");
  const [msg, setMsg]       = useState("");
  const [bioOk, setBioOk]   = useState(false);
  const [posee, setPosee]   = useState(bioPosee());
  const discret = useDiscret();

  useEffect(() => { let vivant = true;
    bioPossible().then(v => { if (vivant) setBioOk(v); });
    return () => { vivant = false; };
  }, []);

  const champ = (titre, sous) => (
    <div style={{textAlign:"center",padding:"8px 0 4px"}}>
      <div style={{fontSize:15,fontWeight:700,marginBottom:4}}>{titre}</div>
      <div style={{fontSize:12,color:C.text3,marginBottom:18}}>{sous}</div>
      <input
        inputMode="numeric" autoFocus value={buf} maxLength={4}
        onChange={e=>{
          const v = e.target.value.replace(/\D/g,"").slice(0,4);
          setBuf(v); setMsg("");
          if (v.length < 4) return;
          if (etape === "ancien") {
            if (v !== codeActuel()) { setMsg("Ce n'est pas le code actuel."); setBuf(""); return; }
            setBuf(""); setEtape("neuf"); return;
          }
          if (etape === "neuf") { setNeuf(v); setBuf(""); setEtape("encore"); return; }
          if (etape === "encore") {
            if (v !== neuf) { setMsg("Les deux codes diffèrent."); setBuf(""); setEtape("neuf"); return; }
            ls.set(PIN_CLE, neuf);
            setBuf(""); setNeuf(""); setEtape("vue"); setMsg("Code changé.");
          }
        }}
        style={{
          width:170,textAlign:"center",fontSize:30,letterSpacing:14,padding:"12px 0 12px 14px",
          background:C.bg2,border:`1px solid ${C.border2}`,borderRadius:14,color:C.text,
          fontFamily:FONT,fontWeight:700,outline:"none",
        }}/>
      {msg && <div style={{fontSize:12,color:C.red,marginTop:12}}>{msg}</div>}
      <div style={{marginTop:18}}>
        <button onClick={()=>{setEtape("vue");setBuf("");setNeuf("");setMsg("");}}
          style={{background:"transparent",border:`1px solid ${C.border2}`,color:C.text3,
                  padding:"10px 18px",borderRadius:12,fontFamily:FONT,fontSize:13,cursor:"pointer"}}>
          Annuler
        </button>
      </div>
    </div>
  );

  return (
    <div style={{display:"flex",flexDirection:"column",gap:14,animation:"fadeIn .3s"}}>
      <BackBtn back={back} title="Sécurité"/>

      {etape !== "vue" ? (
        <Card>{champ(
          etape === "ancien" ? "Code actuel" : etape === "neuf" ? "Nouveau code" : "Encore une fois",
          etape === "ancien" ? "Pour vérifier que c'est bien toi" : "Quatre chiffres"
        )}</Card>
      ) : (
        <>
          <Card>
            <div style={{display:"flex",alignItems:"center",gap:12,marginBottom:4}}>
              <Icon name="shield" size={18} color={C.gold}/>
              <div style={{fontSize:14,fontWeight:700}}>Code d'accès</div>
            </div>
            <div style={{fontSize:12,color:C.text3,lineHeight:1.55,margin:"8px 0 14px"}}>
              Demandé à chaque ouverture de l'application. Il est posé sur ce téléphone
              uniquement : il ne part pas dans la base.
            </div>
            {msg && <div style={{fontSize:12,color:C.green,marginBottom:12}}>{msg}</div>}
            <Btn onClick={()=>{setEtape("ancien");setMsg("");}} style={{width:"100%"}}>Changer le code</Btn>
          </Card>

          <Card>
            <div style={{display:"flex",alignItems:"center",gap:12,marginBottom:4}}>
              <Icon name="moon" size={18} color={C.gold}/>
              <div style={{fontSize:14,fontWeight:700}}>Montrer l'application</div>
            </div>
            <div style={{fontSize:12,color:C.text3,lineHeight:1.55,margin:"8px 0 14px"}}>
              Cache la série d'abstinence et les cinq prières sur l'accueil, le temps
              de tendre ton téléphone à quelqu'un. Rien n'est effacé : les cases
              restent cochées, la série continue, tes scores et tes médailles ne
              bougent pas.
            </div>
            <button onClick={()=>poserDiscret(!discret)} style={{
              width:"100%",display:"flex",alignItems:"center",justifyContent:"space-between",
              gap:12,padding:"12px 14px",borderRadius:R.sm,fontFamily:FONT,cursor:"pointer",
              background: discret ? `rgba(${GOLD_RGB},.10)` : "transparent",
              border:`1px solid ${discret ? `rgba(${GOLD_RGB},.32)` : C.border2}`,
            }}>
              <span style={{fontSize:13,fontWeight:700,color: discret ? C.gold : C.text2}}>
                {discret ? "Les deux cartes sont cachées" : "Tout est visible"}
              </span>
              <span aria-hidden="true" style={{
                width:42,height:25,borderRadius:99,flexShrink:0,position:"relative",
                background: discret ? C.gold : C.border2,
                transition:"background .22s var(--spring)",
              }}>
                <span style={{
                  position:"absolute",top:3,left:3,width:19,height:19,borderRadius:"50%",
                  background: discret ? ON_GOLD : C.text3,
                  transform: discret ? "translateX(17px)" : "none",
                  transition:"transform .22s var(--spring), background .22s",
                }}/>
              </span>
            </button>
            <div style={{fontSize:11,color:C.text4,marginTop:10,lineHeight:1.5}}>
              Le rideau ne vaut que sur ce téléphone, et il reste tiré jusqu'à ce que
              tu le rouvres ici.
            </div>
          </Card>

          <Card>
            <div style={{display:"flex",alignItems:"center",gap:12,marginBottom:4}}>
              <Icon name="user" size={18} color={C.gold}/>
              <div style={{fontSize:14,fontWeight:700}}>Face ID</div>
            </div>
            <div style={{fontSize:12,color:C.text3,lineHeight:1.55,margin:"8px 0 14px"}}>
              {!bioOk
                ? "Ce navigateur ne propose pas Face ID. Sur iPhone, ajoute Growth à l'écran d'accueil et rouvre-la depuis là."
                : posee
                  ? "Activé. Le code reste disponible si Face ID échoue."
                  : "Ouvre l'application d'un regard, sans taper le code."}
            </div>
            {bioOk && (posee
              ? <Btn variant="ghost" onClick={()=>{ ls.del(BIO_CLE); setPosee(false); }} style={{width:"100%"}}>Désactiver Face ID</Btn>
              : <Btn onClick={async()=>{ try { await bioInscrire(); setPosee(true); } catch { setMsg("Face ID a refusé."); } }} style={{width:"100%"}}>Activer Face ID</Btn>
            )}
          </Card>

          {/* Dire la vérité ici plutôt que de laisser croire que tout est
              protégé : le verrou garde l'écran, pas la base. */}
          <Card>
            <div style={{fontSize:12,color:C.text3,lineHeight:1.6}}>
              <b style={{color:C.text2}}>Ce que ce verrou ne fait pas.</b> Il empêche quelqu'un
              qui prend ton téléphone de lire tes journées. Il ne protège pas la base elle-même,
              qui reste accessible à qui connaît son adresse. La vraie serrure demande une
              authentification Firebase — c'est le chantier suivant.
            </div>
          </Card>
        </>
      )}
    </div>
  );
}


// ═══════════════════════════════════════════════════════════════════════════════
// LES NOTIFICATIONS
// ═══════════════════════════════════════════════════════════════════════════════
//
// Sur iPhone, une application web ne peut recevoir de notification QUE si
// elle a été ajoutée à l'écran d'accueil et ouverte depuis là. Dans Safari,
// `window.Notification` n'existe même pas — ce n'est pas un réglage à
// trouver, c'est une limite d'iOS. L'écran le dit au lieu d'afficher un
// bouton qui ne marcherait pas.
//
// La clé publique part dans le navigateur, c'est son rôle : elle ne permet
// que de recevoir. La privée est sur le serveur et n'en sort jamais.
const VAPID_PUBLIC = "BK_F-5ggRcSXatpsMNKTrQzIxX-i3caBf4QhEb9YvllG5OrcXezvd19l4W_Pz_VMjzRQzJ1Oq3oCAtDLhCJWSEo";

const clefEnOctets = (b64) => {
  const net = (b64 + "=".repeat((4 - (b64.length % 4)) % 4)).replace(/-/g, "+").replace(/_/g, "/");
  const brut = atob(net);
  const out = new Uint8Array(brut.length);
  for (let i = 0; i < brut.length; i++) out[i] = brut.charCodeAt(i);
  return out;
};

const surEcranAccueil = () =>
  window.matchMedia?.("(display-mode: standalone)").matches || window.navigator.standalone === true;

const notifsPossibles = () =>
  typeof window !== "undefined" && "Notification" in window
  && "serviceWorker" in navigator && "PushManager" in window;

async function abonnementActuel() {
  if (!notifsPossibles()) return null;
  const reg = await navigator.serviceWorker.getRegistration();
  return reg ? await reg.pushManager.getSubscription() : null;
}

async function activerNotifs() {
  if (!notifsPossibles()) throw new Error("indisponible");
  // La demande de permission DOIT partir d'un geste de l'utilisateur : iOS
  // refuse silencieusement une demande faite au chargement de la page.
  const perm = await Notification.requestPermission();
  if (perm !== "granted") throw new Error("refus");

  const reg = await navigator.serviceWorker.register("/sw.js");
  await navigator.serviceWorker.ready;
  const sub = await reg.pushManager.subscribe({
    userVisibleOnly: true,
    applicationServerKey: clefEnOctets(VAPID_PUBLIC),
  });
  const r = await fetch("/api/push-subscribe", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ subscription: sub.toJSON(), appareil: navigator.userAgent.slice(0, 120) }),
  });
  if (!r.ok) throw new Error("serveur");
  return true;
}

async function couperNotifs() {
  const sub = await abonnementActuel();
  if (!sub) return true;
  await fetch("/api/push-subscribe", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ retirer: sub.endpoint }),
  }).catch(() => {});
  await sub.unsubscribe().catch(() => {});
  return true;
}

function NotificationsSection({back}) {
  const [etat, setEtat] = useState("?");   // "?" | "non" | "oui"
  const [msg, setMsg]   = useState("");
  const [occupe, setOccupe] = useState(false);
  const possible = notifsPossibles();
  const installee = surEcranAccueil();

  useEffect(() => { let vivant = true;
    abonnementActuel().then(s => { if (vivant) setEtat(s ? "oui" : "non"); });
    return () => { vivant = false; };
  }, []);

  const activer = async () => {
    setOccupe(true); setMsg("");
    try { await activerNotifs(); setEtat("oui"); setMsg("C'est bon. Le prochain rappel arrivera à 7 h 30."); }
    catch (e) {
      const quoi = String(e?.message);
      setMsg(quoi === "refus"
        ? "iOS a refusé. Réglages → Notifications → Growth pour les réautoriser."
        : "Ça n'a pas marché. Ferme Growth complètement et rouvre-la depuis l'écran d'accueil.");
    }
    setOccupe(false);
  };

  const couper = async () => {
    setOccupe(true); setMsg("");
    await couperNotifs();
    setEtat("non"); setMsg("Coupées sur cet appareil.");
    setOccupe(false);
  };

  return (
    <div style={{display:"flex",flexDirection:"column",gap:14,animation:"fadeIn .3s"}}>
      <BackBtn back={back} title="Notifications"/>

      <Card>
        <div style={{display:"flex",alignItems:"center",gap:12,marginBottom:4}}>
          <Icon name="alert" size={18} color={C.gold}/>
          <div style={{fontSize:14,fontWeight:700}}>Deux rappels par jour</div>
        </div>
        <div style={{fontSize:12,color:C.text3,lineHeight:1.6,margin:"10px 0 16px"}}>
          <b style={{color:C.text2}}>7 h 30</b> — ta douaa du matin, tes tâches du jour, et ce qui traîne.<br/>
          <b style={{color:C.text2}}>21 h 30</b> — les trois sourates, et les tâches de demain.
        </div>

        {!possible ? (
          <div style={{fontSize:12,color:C.text3,lineHeight:1.6}}>
            {installee
              ? "Ce navigateur ne sait pas recevoir de notifications."
              : <>Sur iPhone, il faut d'abord <b style={{color:C.gold}}>ajouter Growth à l'écran d'accueil</b> :
                 bouton Partager dans Safari → « Sur l'écran d'accueil ». Ouvre ensuite Growth depuis
                 l'icône, et reviens ici. C'est une limite d'iOS, pas un réglage à trouver.</>}
          </div>
        ) : etat === "oui" ? (
          <Btn variant="ghost" onClick={couper} disabled={occupe} style={{width:"100%"}}>
            Couper les notifications
          </Btn>
        ) : (
          <Btn onClick={activer} disabled={occupe || etat === "?"} style={{width:"100%"}}>
            {occupe ? "Un instant…" : "Activer les notifications"}
          </Btn>
        )}
        {msg && <div style={{fontSize:12,color:C.text3,marginTop:12,lineHeight:1.55}}>{msg}</div>}
      </Card>

    </div>
  );
}

const BackBtn = ({back,title}) => (
  <div style={{display:"flex",alignItems:"center",gap:12}}>
    <button onClick={back} style={{...navArrow,width:34,height:34}}><Icon name="chevL" size={18}/></button>
    <div style={{fontWeight:700,fontSize:22,letterSpacing:-0.5}}>{title}</div>
  </div>
);

// Editor for the two personal routines (Morning + Evening). These never feed
// the score/heatmap/analytics — they're purely user-facing reminders.
function PersonalRoutinesEditor({persRoutines, setPersRoutines}) {
  const update = (key, patch) => setPersRoutines(prev => ({
    ...(prev||{}),
    [key]: {...((prev||{})[key]||{}), ...patch},
  }));
  const sections = [
    {key:"morning", title:"Morning Routine", icon:"sunrise", color:C.gold,
     placeholder:"Tes invocations, intentions, rappels du matin…"},
    {key:"evening", title:"Evening Routine", icon:"moon",    color:C.green,
     placeholder:"Ce que tu veux faire avant de dormir…"},
  ];
  return (
    <div style={{display:"flex",flexDirection:"column",gap:10}}>
      {sections.map(s => {
        const r = (persRoutines||{})[s.key] || {active:false, content:""};
        const active = !!r.active;
        return (
          <Card key={s.key} style={{padding:14,opacity:active?1:0.85}}>
            <div style={{display:"flex",alignItems:"center",justifyContent:"space-between",gap:10,marginBottom:active?10:0}}>
              <div style={{display:"flex",alignItems:"center",gap:9,minWidth:0}}>
                <div style={{width:26,height:26,borderRadius:8,background:s.color+"14",border:`1px solid ${s.color}26`,display:"flex",alignItems:"center",justifyContent:"center",flexShrink:0}}>
                  <Icon name={s.icon} size={13} color={s.color}/>
                </div>
                <div style={{fontSize:13,fontWeight:700,color:C.text,letterSpacing:-0.2}}>{s.title}</div>
              </div>
              <button
                onClick={()=>update(s.key, {active:!active})}
                title={active?"Désactiver":"Activer"}
                aria-label={active?"Désactiver la routine":"Activer la routine"}
                style={{
                  position:"relative",width:34,height:20,borderRadius:999,
                  background:active?s.color+"40":C.border2,
                  border:`1px solid ${active?s.color+"66":C.border2}`,
                  cursor:"pointer",transition:"all .2s",flexShrink:0,padding:0,
                }}>
                <span style={{
                  position:"absolute",top:1,left:active?15:1,width:16,height:16,borderRadius:"50%",
                  background:active?s.color:C.text4,
                  transition:"left .2s, background .2s",
                  boxShadow:active?`0 0 8px ${s.color}aa`:"none",
                }}/>
              </button>
            </div>
            {active && (
              <textarea
                value={r.content||""}
                onChange={e=>update(s.key, {content:e.target.value})}
                placeholder={s.placeholder}
                rows={3}
                style={{
                  width:"100%",resize:"vertical",minHeight:72,
                  background:C.bg2,border:`1px solid ${C.border2}`,borderRadius:10,
                  color:C.text,padding:"10px 12px",fontSize:13,outline:"none",
                  fontFamily:FONT,lineHeight:1.5,boxSizing:"border-box",
                }}/>
            )}
          </Card>
        );
      })}
    </div>
  );
}

function RoutineSection({back, habits, setHabits, setComp, persRoutines, setPersRoutines}) {
  const [form, setForm] = useState(null);
  const [voirFinies, setVoirFinies] = useState(false);
  const empty = {label:"",cat:"Discipline",freq:"daily",days:[],dates:[],target:3,nn:false,until:""};
  const [d, setD] = useState(empty);

  const save = () => {
    if (!d.label.trim()) return;
    if (d.id) {
      setHabits(p => p.map(h => h.id===d.id ? {...h, ...d} : h));
    } else {
      // New habit: stamp creation date AND open the first active range so it
      // NEVER counts against days before it existed. deactivatedAt is null at
      // birth — the field is reserved for the deactivate action.
      const today = todayStr();
      setHabits(p => [...(p||[]), {
        ...d,
        id:"h"+Date.now(),
        createdAt: today,
        active: true,
        activeRanges: [{from: today, to: null}],
        deactivatedAt: null,
      }]);
    }
    setForm(null); setD(empty);
  };

  // Supprimer pour de bon. On enlève aussi les cases cochées de cette habitude
  // dans tout l'historique : plus rien ne les lit une fois l'habitude partie,
  // et sans ce ménage elles s'accumulent indéfiniment dans la base.
  // Pour mettre une habitude de côté sans rien perdre, c'est l'interrupteur
  // juste à côté, pas ce bouton.
  const removeHabit = (habit) => {
    if (!confirm(`Supprimer « ${habit.label} » et tout son historique ?\n\nPour la mettre simplement en pause, utilise l'interrupteur à côté.`)) return;
    setHabits(p => (p || []).filter(x => x.id !== habit.id));
    setComp(prev => {
      const next = {};
      let touched = false;
      for (const [day, marks] of Object.entries(prev || {})) {
        if (marks && habit.id in marks) {
          const copy = {...marks};
          delete copy[habit.id];
          next[day] = copy;
          touched = true;
        } else next[day] = marks;
      }
      return touched ? next : prev;
    });
  };

  // Toggle active/inactive — preserves the past completely.
  //   DEACTIVATE: stamp deactivatedAt = yesterday so today and forward are
  //     hidden, but every past day on which the habit existed is still visible
  //     (carrying its real completion state). If the habit had an open
  //     activeRanges entry, it's closed at yesterday so cycle history is kept.
  //   REACTIVATE: clear deactivatedAt. If the habit had been deactivated AND
  //     has no activeRanges yet, migrate the previous active span into
  //     activeRanges so the deactivation gap stays inactive forever — past
  //     days during the gap will not suddenly become "active" again. Then
  //     push a fresh range starting today.
  const toggleActive = (habit) => {
    const today = todayStr();
    const yesterday = addDays(today, -1);
    setHabits(p => (p||[]).map(h => {
      if (h.id !== habit.id) return h;
      const wasActive = h.active !== false;
      const ranges = Array.isArray(h.activeRanges) ? [...h.activeRanges] : [];
      if (wasActive) {
        // DEACTIVATE
        if (ranges.length > 0) {
          const idx = ranges.findIndex(r => !r.to);
          if (idx >= 0) ranges[idx] = {...ranges[idx], to: yesterday};
        }
        return {...h, active:false, activeRanges:ranges, deactivatedAt: yesterday};
      }
      // REACTIVATE
      // Migrate the previous "always active until deactivatedAt" span into
      // activeRanges so the gap (deactivatedAt+1 → yesterday) stays hidden.
      if (h.deactivatedAt && ranges.length === 0) {
        const from = h.createdAt || "1970-01-01"; // sentinel so legacy past stays visible
        ranges.push({from, to: h.deactivatedAt});
      }
      const hasOpen = ranges.some(r => !r.to);
      if (!hasOpen) ranges.push({from: today, to: null});
      return {
        ...h,
        active: true,
        activeRanges: ranges,
        deactivatedAt: null,
        createdAt: h.createdAt || today,
      };
    }));
  };

  // Les routines datées dont la date est passée sortent de la liste des
  // domaines et vont dans un bloc « Terminées », replié. Elles ne sont ni
  // barrées ni grisées au milieu des autres : une liste pleine de lignes
  // barrées, c'est du bruit qu'on finit par ne plus lire — et c'est ce qui
  // pousse à supprimer, donc à perdre l'historique.
  const auj = todayStr();
  const estTerminee = (h) => !!(h.until && h.until < auj);
  const terminees = habits.filter(estTerminee);
  const grouped = habits.filter(h => !estTerminee(h)).reduce((acc,h)=>{
    (acc[h.cat] = acc[h.cat]||[]).push(h); return acc;
  },{});

  return (
    <div style={{display:"flex",flexDirection:"column",gap:14,animation:"fadeIn .3s"}}>
      <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",gap:10}}>
        <BackBtn back={back} title="Routines"/>
        <Btn onClick={()=>{setD(empty);setForm("new");}}><Icon name="plus" size={14}/> Ajouter</Btn>
      </div>

      {/* Personal morning/evening routines — informational only, no scoring impact. */}
      <PersonalRoutinesEditor persRoutines={persRoutines} setPersRoutines={setPersRoutines}/>

      {Object.entries(grouped).map(([cat,hs])=>{
        const c = CATS[cat]||{color:C.text3,icon:"check"};
        return (
          <Card key={cat}>
            <div style={{display:"flex",alignItems:"center",gap:10,marginBottom:10}}>
              <Icon name={c.icon} size={15} color={c.color}/>
              <span style={{fontSize:12,fontWeight:700,color:c.color,letterSpacing:0.6}}>{cat.toUpperCase()}</span>
              <span style={{fontSize:11,color:C.text4,marginLeft:"auto",fontWeight:500}}>{hs.length}</span>
            </div>
            {hs.map(h=>{
              const isActive = h.active !== false;
              return (
                <div key={h.id} style={{display:"flex",alignItems:"center",gap:10,padding:"10px 0",borderTop:`1px solid ${C.border}`,opacity:isActive?1:0.55}}>
                  <div style={{width:3,height:30,background:isActive?c.color:C.grey,borderRadius:99,flexShrink:0}}/>
                  <div style={{flex:1,minWidth:0}}>
                    <div style={{fontWeight:500,fontSize:14,color:isActive?C.text:C.text3}}>{h.label}</div>
                    <div style={{fontSize:11,color:C.text3,marginTop:2}}>
                      {h.freq==="daily" ? "Quotidien"
                        : h.freq==="quota" ? `${quotaTarget(h)}× par semaine · jours libres`
                        : h.freq==="dates" ? (() => {
                            const futurs = (h.dates||[]).filter(x => x >= todayStr()).sort();
                            return futurs.length
                              ? `Dates choisies · prochaine le ${fmtShort(futurs[0])}`
                              : "Dates choisies · aucune à venir";
                          })()
                        : (h.days||[]).map(i=>DAY_NAMES[i]).join(" · ")||"—"}
                      {h.nn && " · Non-négociable"}
                      {h.until && ` · jusqu'au ${fmtShort(h.until)}`}
                      {!isActive && " · en pause"}
                    </div>
                  </div>
                  {/* Active toggle — INACTIVE hides from Today going forward without touching history */}
                  <button
                    onClick={()=>toggleActive(h)}
                    title={isActive?"Désactiver (masquer d'aujourd'hui)":"Réactiver"}
                    aria-label={isActive?"Désactiver":"Activer"}
                    style={{
                      position:"relative",width:34,height:20,borderRadius:999,
                      background:isActive?C.green+"40":C.border2,
                      border:`1px solid ${isActive?C.green+"66":C.border2}`,
                      cursor:"pointer",transition:"all .2s",flexShrink:0,padding:0,
                    }}>
                    <span style={{
                      position:"absolute",top:1,left:isActive?15:1,width:16,height:16,borderRadius:"50%",
                      background:isActive?C.green:C.text4,
                      transition:"left .2s, background .2s",
                      boxShadow:isActive?`0 0 8px ${C.green}aa`:"none",
                    }}/>
                  </button>
                  <IconBtn name="edit" onClick={()=>{setD({...h,days:h.days||[],dates:h.dates||[]});setForm("edit");}} title="Modifier"/>
                  <IconBtn name="trash" onClick={()=>removeHabit(h)} title="Supprimer"/>
                </div>
              );
            })}
          </Card>
        );
      })}

      {terminees.length > 0 && (
        <Card>
          <button type="button" onClick={()=>setVoirFinies(v=>!v)}
            style={{display:"flex",alignItems:"center",gap:10,width:"100%",background:"none",
                    border:"none",padding:0,cursor:"pointer",fontFamily:FONT,textAlign:"left"}}>
            <Icon name="check" size={15} color={C.text4}/>
            <span style={{fontSize:12,fontWeight:700,color:C.text3,letterSpacing:0.6}}>TERMINÉES</span>
            <span style={{fontSize:11,color:C.text4,marginLeft:"auto",fontWeight:500,display:"inline-flex",alignItems:"center",gap:6}}>
              {terminees.length}<Icon name={voirFinies?"chevD":"chevR"} size={13}/>
            </span>
          </button>
          {voirFinies && (
            <>
              <div style={{fontSize:11,color:C.text4,marginTop:10,lineHeight:1.5}}>
                Leur date est passée : elles ne sont plus proposées et ne comptent plus.
                Les jours où tu les as tenues restent dans l'historique, le score et le jardin.
              </div>
              {terminees.map(h => (
                <div key={h.id} style={{display:"flex",alignItems:"center",gap:10,padding:"10px 0",borderTop:`1px solid ${C.border}`}}>
                  <div style={{width:3,height:30,background:C.border2,borderRadius:99,flexShrink:0}}/>
                  <div style={{flex:1,minWidth:0}}>
                    <div style={{fontWeight:500,fontSize:14,color:C.text3}}>{h.label}</div>
                    <div style={{fontSize:11,color:C.text4,marginTop:2}}>
                      {h.cat} · terminée le {fmtShort(h.until)}
                    </div>
                  </div>
                  <IconBtn name="rotate" title="Relancer : repousser la date de fin"
                    onClick={()=>{setD({...h,days:h.days||[],dates:h.dates||[],until:""});setForm("edit");}}/>
                  <IconBtn name="trash" onClick={()=>removeHabit(h)} title="Supprimer définitivement"/>
                </div>
              ))}
            </>
          )}
        </Card>
      )}

      {form && (
        <Modal title={d.id?"Modifier la routine":"Nouvelle routine"} onClose={()=>setForm(null)}>
          <div style={{display:"flex",flexDirection:"column",gap:12}}>
            <FInput label="NOM *" value={d.label} onChange={e=>setD(p=>({...p,label:e.target.value}))} placeholder="Ex: Méditation 10min"/>
            <FSelect label="CATÉGORIE" value={d.cat} onChange={e=>setD(p=>({...p,cat:e.target.value}))} options={Object.keys(CATS).map(k=>({value:k,label:k}))}/>
            <FSelect label="FRÉQUENCE" value={d.freq} onChange={e=>setD(p=>({...p,freq:e.target.value}))} options={[{value:"daily",label:"Tous les jours"},{value:"specific",label:"Des jours précis"},{value:"quota",label:"Un rythme, sans jour fixe"},{value:"dates",label:"Des dates que je choisis"}]}/>
            {d.freq==="quota" && (
              <div>
                <div style={{fontSize:11,color:C.text3,fontWeight:600,marginBottom:8,letterSpacing:0.4}}>
                  COMBIEN DE FOIS PAR SEMAINE
                </div>
                <div style={{display:"flex",gap:6}}>
                  {[1,2,3,4,5,6,7].map(n=>{
                    const on = quotaTarget(d) === n;
                    return (
                      <button key={n} type="button" onClick={()=>setD(p=>({...p,target:n}))} style={{
                        flex:1,padding:"10px 0",borderRadius:8,
                        border:`1px solid ${on?C.green:C.border2}`,
                        background:on?C.green+"18":"transparent",
                        color:on?C.green:C.text3,fontSize:13,fontWeight:on?800:600,
                        cursor:"pointer",fontFamily:FONT,
                      }}>{n}</button>
                    );
                  })}
                </div>
                <div style={{fontSize:11,color:C.text4,marginTop:8,lineHeight:1.5}}>
                  Proposée chaque jour tant que l'objectif de la semaine n'est pas atteint,
                  puis elle s'efface. Les jours où tu ne la fais pas ne comptent pas contre toi —
                  sauf s'il ne reste plus assez de jours pour tenir l'objectif.
                </div>
              </div>
            )}
            {d.freq==="dates" && (() => {
              // Une liste de dates qu'on remplit à la main, en début de mois.
              // C'est le rythme des trois jours blancs : ni un jour de la
              // semaine, ni un nombre de fois — des dates, et elles changent
              // chaque mois. On les garde telles quelles, triées, sans rien
              // calculer : ce qui n'est pas calculé ne peut pas se tromper.
              const dates = [...(d.dates||[])].sort();
              const aVenir = dates.filter(x => x >= todayStr());
              const ajouter = (v) => {
                if (!v || dates.includes(v)) return;
                setD(p=>({...p, dates:[...(p.dates||[]), v].sort()}));
              };
              return (
                <div>
                  <div style={{fontSize:11,color:C.text3,fontWeight:600,marginBottom:8,letterSpacing:0.4}}>
                    LES JOURS CONCERNÉS
                  </div>
                  <input type="date" value="" onChange={e=>ajouter(e.target.value)}
                    style={{...fieldStyle, marginBottom:10}} aria-label="Ajouter une date"/>
                  {dates.length === 0 ? (
                    <div style={{fontSize:12,color:C.text4,lineHeight:1.5}}>
                      Aucune date pour l'instant. Ajoute-les en début de mois :
                      l'habitude n'apparaîtra que ces jours-là, et les autres jours
                      ne compteront pas contre toi.
                    </div>
                  ) : (
                    <div style={{display:"flex",flexWrap:"wrap",gap:6}}>
                      {dates.map(x => {
                        const passe = x < todayStr();
                        return (
                          <button key={x} type="button"
                            onClick={()=>setD(p=>({...p, dates:(p.dates||[]).filter(y=>y!==x)}))}
                            title="Retirer cette date"
                            style={{
                              display:"inline-flex",alignItems:"center",gap:6,
                              padding:"7px 10px",borderRadius:R.pill,
                              border:`1px solid ${passe?C.border2:C.gold+"66"}`,
                              background:passe?"transparent":C.gold+"14",
                              color:passe?C.text4:C.gold,
                              fontSize:12,fontWeight:600,cursor:"pointer",fontFamily:FONT,
                            }}>
                            {fmtShort(x)}<Icon name="x" size={11}/>
                          </button>
                        );
                      })}
                    </div>
                  )}
                  <div style={{fontSize:11,color:C.text4,marginTop:8,lineHeight:1.5}}>
                    {aVenir.length
                      ? `${aVenir.length} date${aVenir.length>1?"s":""} encore à venir.`
                      : "Toutes les dates sont passées — pense à remplir le mois suivant."}
                  </div>
                </div>
              );
            })()}
            {d.freq==="specific" && (
              <div>
                <div style={{fontSize:11,color:C.text3,fontWeight:600,marginBottom:8,letterSpacing:0.4}}>JOURS</div>
                <div style={{display:"flex",gap:6}}>
                  {DAY_NAMES.map((n,i)=>(
                    <button key={i} onClick={()=>setD(p=>({...p,days:p.days.includes(i)?p.days.filter(x=>x!==i):[...p.days,i]}))} style={{flex:1,padding:"8px 0",borderRadius:8,border:`1px solid ${d.days.includes(i)?C.gold:C.border2}`,background:d.days.includes(i)?C.gold+"18":"transparent",color:d.days.includes(i)?C.gold:C.text3,fontSize:11,fontWeight:600,cursor:"pointer",fontFamily:FONT}}>{n}</button>
                  ))}
                </div>
              </div>
            )}
            {/* Une fin, facultative. Le champ est en bas parce qu'il ne
                concerne qu'une routine sur dix — mais quand il concerne,
                il évite de devoir se souvenir d'aller supprimer quoi que
                ce soit, et donc d'abîmer l'historique pour faire le ménage. */}
            <div>
              <div style={{fontSize:11,color:C.text3,fontWeight:600,marginBottom:8,letterSpacing:0.4}}>
                JUSQU'À QUAND <span style={{color:C.text4,fontWeight:500,letterSpacing:0}}>· facultatif</span>
              </div>
              <div style={{display:"flex",gap:8,alignItems:"center"}}>
                <input type="date" value={d.until||""} min={todayStr()}
                  onChange={e=>setD(p=>({...p,until:e.target.value}))}
                  style={{...fieldStyle, flex:1}} aria-label="Dernier jour de la routine"/>
                {d.until && (
                  <IconBtn name="x" onClick={()=>setD(p=>({...p,until:""}))} title="Sans fin"/>
                )}
              </div>
              <div style={{fontSize:11,color:C.text4,marginTop:8,lineHeight:1.5}}>
                {d.until
                  ? <>Elle disparaîtra d'elle-même après le {fmtShort(d.until)}. Rien à supprimer : les jours déjà tenus restent comptés, et les jours d'après ne compteront pas contre toi.</>
                  : <>Laisse vide pour une routine sans fin. Mets une date pour un objectif daté — réviser un examen, une cure, un défi d'un mois.</>}
              </div>
            </div>
            <button onClick={()=>setD(p=>({...p,nn:!p.nn}))} style={{padding:"12px",borderRadius:10,border:`1px solid ${d.nn?C.red:C.border2}`,background:d.nn?C.red+"14":"transparent",color:d.nn?C.red:C.text3,fontSize:12,fontWeight:600,cursor:"pointer",fontFamily:FONT,textAlign:"left"}}>
              <div style={{fontWeight:700,display:"inline-flex",alignItems:"center",gap:6}}>
                {d.nn && <Icon name="check" size={12}/>}Non-négociable
              </div>
              <div style={{fontSize:11,fontWeight:400,marginTop:3,opacity:0.85}}>Compte double dans le score</div>
            </button>
            <div style={{display:"flex",gap:10}}>
              <Btn onClick={()=>setForm(null)} variant="ghost" style={{flex:1}}>Annuler</Btn>
              <Btn onClick={save} style={{flex:2}}>Enregistrer</Btn>
            </div>
          </div>
        </Modal>
      )}
    </div>
  );
}

function FocusSection({back, workSess, setWorkSess, tasks, activeDayKey, focusTimer}) {
  // Timer state is global (lives at App root, persists to localStorage) — survives
  // tab navigation AND browser refresh. We only hold transient UI state here.
  const { state: tState, elapsedSec: elapsed, start: tStart, stop: tStop, updateMeta, adjustElapsed } = focusTimer;
  const running   = tState.running;
  const targetMin = tState.targetMin || 0;
  const selTask   = tState.selTask || "";
  const focus     = tState.focus || "";
  const [custom,setCustom] = useState("");
  // Edit dialogs for decrease-only correction of timer / saved sessions.
  const [editLive,setEditLive] = useState(false);   // edit currently-running elapsed
  const [editSess,setEditSess] = useState(null);    // edit a saved session row { id, duration }

  const fmt = s=>`${String(Math.floor(s/3600)).padStart(2,"0")}:${String(Math.floor((s%3600)/60)).padStart(2,"0")}:${String(s%60).padStart(2,"0")}`;
  const todayMin = workSess.filter(s=>s.date===activeDayKey).reduce((a,b)=>a+(b.duration||0),0);
  const weekMin = workSess.filter(s=>(new Date()-parseDate(s.date))/86400000<=7).reduce((a,b)=>a+(b.duration||0),0);

  const start = (min=0) => tStart(min, { selTask, focus });
  const stop  = () => tStop(activeDayKey);

  const pct = targetMin > 0 ? Math.min((elapsed/(targetMin*60))*100,100) : 0;
  const last7Work = lastN(7).map(d=>({d,min:workSess.filter(s=>s.date===d).reduce((a,b)=>a+(b.duration||0),0)}));

  return (
    <div style={{display:"flex",flexDirection:"column",gap:14,animation:"fadeIn .3s"}}>
      <BackBtn back={back} title="Focus"/>
      <div style={{display:"grid",gridTemplateColumns:"1fr 1fr",gap:10}}>
        <Card style={{textAlign:"center",padding:14}}><div style={{fontSize:26,fontWeight:800,color:C.gold,letterSpacing:-0.7}}>{fmtMin(todayMin)||"0m"}</div><div style={{fontSize:11,color:C.text4,fontWeight:500,marginTop:3}}>Aujourd'hui</div></Card>
        <Card style={{textAlign:"center",padding:14}}><div style={{fontSize:26,fontWeight:800,color:C.green,letterSpacing:-0.7}}>{fmtMin(weekMin)||"0m"}</div><div style={{fontSize:11,color:C.text4,fontWeight:500,marginTop:3}}>Cette semaine</div></Card>
      </div>
      <Card glow>
        {targetMin>0 && <div style={{marginBottom:12}}><PBar value={pct} color={C.gold} h={6}/><div style={{fontSize:11,color:C.text3,textAlign:"right",marginTop:3}}>{Math.round(pct)}% · {fmtMin(Math.max(0,targetMin-Math.floor(elapsed/60)))} restant</div></div>}
        <div style={{display:"flex",alignItems:"center",gap:10,marginBottom:16}}>
          <div style={{fontSize:40,fontWeight:800,fontVariantNumeric:"tabular-nums",flex:1,color:running?C.gold:C.text,letterSpacing:-1.5}}>{fmt(elapsed)}</div>
          {running && elapsed > 0 && (
            <IconBtn name="edit" onClick={()=>setEditLive(true)} title="Corriger le temps (réduction uniquement)"/>
          )}
          {running ? <Btn onClick={()=>stop()} variant="danger" style={{padding:"10px 18px"}}><Icon name="stop" size={14}/> Stop</Btn>
                   : <Btn onClick={()=>start()} style={{padding:"10px 18px"}}><Icon name="play" size={14}/> Start</Btn>}
        </div>
        <div style={{display:"flex",flexDirection:"column",gap:10,marginBottom:14}}>
          <FSelect label="TÂCHE LIÉE" value={selTask} onChange={e=>updateMeta({selTask:e.target.value})} options={[{value:"",label:"— Libre —"},...tasks.filter(t=>!t.done).map(t=>({value:t.title,label:t.title}))]}/>
          <FInput label="FOCUS" value={focus} onChange={e=>updateMeta({focus:e.target.value})} placeholder="Sur quoi tu te concentres ?"/>
        </div>
        <div style={{fontSize:11,fontWeight:600,color:C.text3,marginBottom:8,letterSpacing:0.4}}>BLOC RAPIDE</div>
        <div style={{display:"grid",gridTemplateColumns:"repeat(3,1fr)",gap:8,marginBottom:8}}>
          {[30,60,120].map(m=><Btn key={m} onClick={()=>start(m)} variant="ghost" disabled={running} style={{padding:"12px",fontSize:14,fontWeight:700}}>{m<60?`${m}m`:`${m/60}h`}</Btn>)}
        </div>
        <div style={{display:"flex",gap:8}}>
          <input value={custom} onChange={e=>setCustom(e.target.value)} type="number" placeholder="Personnalisé (min)" style={{flex:1,background:C.bg2,border:`1px solid ${C.border2}`,borderRadius:10,color:C.text,padding:"10px 14px",fontSize:14,outline:"none",fontFamily:FONT}}/>
          <Btn onClick={()=>custom&&start(Number(custom))} disabled={running} variant="ghost" style={{padding:"10px 14px"}}><Icon name="play" size={14}/></Btn>
        </div>
      </Card>
      <Card>
        <div style={{fontSize:11,fontWeight:600,color:C.text3,letterSpacing:0.6,marginBottom:12}}>FOCUS · 7 JOURS</div>
        <div style={{display:"flex",alignItems:"flex-end",gap:6,height:80}}>
          {last7Work.map(({d,min})=>{
            const maxM=Math.max(...last7Work.map(x=>x.min),120);
            return (
              <div key={d} style={{flex:1,textAlign:"center"}}>
                <div style={{height:`${Math.max(min>0?(min/maxM)*66:0,min>0?4:0)}px`,background:min>=120?C.gold:min>0?C.gold+"60":C.border,borderRadius:"4px 4px 0 0",marginBottom:4,transition:"height .5s"}}/>
                <div style={{fontSize:11,color:C.text4,fontWeight:500}}>{DAY_NAMES[parseDate(d).getDay()]}</div>
                {min>0&&<div style={{fontSize:11,color:C.text3}}>{fmtMin(min)}</div>}
              </div>
            );
          })}
        </div>
      </Card>
      {workSess.filter(s=>s.date===activeDayKey).length>0 && (
        <Card>
          <div style={{fontSize:11,fontWeight:600,color:C.text3,letterSpacing:0.6,marginBottom:10}}>SESSIONS DU JOUR</div>
          {workSess.filter(s=>s.date===activeDayKey).map(s=>(
            <div key={s.id} style={{display:"flex",justifyContent:"space-between",alignItems:"center",padding:"8px 0",borderBottom:`1px solid ${C.border}`,fontSize:13,gap:8}}>
              <div style={{flex:1,minWidth:0}}>
                <div style={{fontWeight:500,overflow:"hidden",textOverflow:"ellipsis",whiteSpace:"nowrap"}}>{s.task||s.focus||"Session libre"}</div>
                {s.focus&&s.task&&<div style={{fontSize:11,color:C.text3}}>{s.focus}</div>}
              </div>
              <span style={{color:C.gold,fontWeight:700}}>{fmtMin(s.duration)}</span>
              <IconBtn name="edit" onClick={()=>setEditSess({id:s.id, duration:s.duration||0})} title="Corriger (réduction uniquement)"/>
            </div>
          ))}
        </Card>
      )}

      {/* Edit running elapsed — DECREASE ONLY. */}
      {editLive && (
        <DecreaseDurationModal
          title="Corriger le temps"
          captionHint="Tu ne peux que réduire — pour éviter toute inflation des données."
          current={elapsed}
          unit="seconds"
          onClose={()=>setEditLive(false)}
          onSubmit={(secs)=>{
            const ok = adjustElapsed(secs);
            if (ok) setEditLive(false);
            return ok;
          }}/>
      )}

      {/* Edit saved session — DECREASE ONLY. */}
      {editSess && (
        <DecreaseDurationModal
          title="Corriger la session"
          captionHint="La durée ne peut être que réduite."
          current={editSess.duration}
          unit="minutes"
          onClose={()=>setEditSess(null)}
          onSubmit={(mins)=>{
            if (mins > editSess.duration) return false;
            setWorkSess(prev => (prev||[]).map(x => x.id === editSess.id ? {...x, duration: mins} : x));
            setEditSess(null);
            return true;
          }}/>
      )}
    </div>
  );
}

// Reusable decrease-only duration editor. Refuses any value > current.
// `unit` switches the input granularity: seconds (live timer) or minutes (saved session).
function DecreaseDurationModal({title, captionHint, current, unit, onClose, onSubmit}) {
  const isSec = unit === "seconds";
  const initMins = isSec ? Math.floor(current / 60) : current;
  const initSecs = isSec ? current % 60 : 0;
  const [mins, setMins] = useState(String(initMins));
  const [secs, setSecs] = useState(String(initSecs));
  const [err, setErr]   = useState("");

  const submit = () => {
    const m = Math.max(0, parseInt(mins, 10) || 0);
    const s = isSec ? Math.max(0, parseInt(secs, 10) || 0) : 0;
    const total = isSec ? (m * 60 + s) : m;
    if (total > current) {
      setErr("Valeur supérieure au temps actuel — augmentation interdite.");
      return;
    }
    setErr("");
    const ok = onSubmit(total);
    if (!ok) setErr("Refusé — la durée ne peut qu'être réduite.");
  };

  const fmtCur = isSec
    ? `${String(Math.floor(current/3600)).padStart(2,"0")}:${String(Math.floor((current%3600)/60)).padStart(2,"0")}:${String(current%60).padStart(2,"0")}`
    : fmtMin(current) || "0m";

  return (
    <Modal title={title} onClose={onClose}>
      <div style={{display:"flex",flexDirection:"column",gap:14}}>
        <div style={{background:C.bg2,borderRadius:10,padding:"10px 14px",fontSize:12,color:C.text3,lineHeight:1.5}}>
          <span style={{color:C.gold,fontWeight:600}}>Actuel · {fmtCur}</span>
          <div style={{marginTop:4}}>{captionHint}</div>
        </div>
        <div style={{display:"grid",gridTemplateColumns: isSec ? "1fr 1fr" : "1fr", gap:10}}>
          <FInput label={isSec?"MINUTES":"DURÉE (MINUTES)"} type="number" value={mins} onChange={e=>setMins(e.target.value)} placeholder="0"/>
          {isSec && <FInput label="SECONDES" type="number" value={secs} onChange={e=>setSecs(e.target.value)} placeholder="0"/>}
        </div>
        {err && <div style={{fontSize:11,color:C.red,fontWeight:600}}><Icon name="alert" size={11}/> {err}</div>}
        <div style={{display:"flex",gap:10}}>
          <Btn onClick={onClose} variant="ghost" style={{flex:1}}>Annuler</Btn>
          <Btn onClick={submit} style={{flex:2}}>Appliquer</Btn>
        </div>
      </div>
    </Modal>
  );
}

function ProfileSection({back, profile, setProfile, habits, setHabits, completions, setComp,
  tasks, setTasks, projects, setProjects, body, setBody, workSess, setWorkSess,
  journal, setJournal, sportLog, setSportLog, goals, setGoals,
  persRoutines, setPersRoutines, notes, setNotes, finance, setFinance}) {

  // Snapshot of every Firestore-backed slot, used by export.
  const allData = {
    habits, completions, tasks, projects, body, workSess, journal,
    profile, sportLog, goals, persRoutines, notes, finance,
  };
  const setters = {
    habits:setHabits, completions:setComp, tasks:setTasks, projects:setProjects,
    body:setBody, workSess:setWorkSess, journal:setJournal, profile:setProfile,
    sportLog:setSportLog, goals:setGoals, persRoutines:setPersRoutines,
    notes:setNotes, finance:setFinance,
  };

  const exportData = () => {
    const payload = {
      version: 1,
      exportedAt: new Date().toISOString(),
      uid: UID,
      project: FIREBASE_CONFIG.projectId,
      data: allData,
    };
    const blob = new Blob([JSON.stringify(payload, null, 2)], {type:"application/json"});
    const url  = URL.createObjectURL(blob);
    const a    = document.createElement("a");
    a.href = url;
    a.download = `growth-backup-${new Date().toISOString().slice(0,19).replace(/[:T]/g,"-")}.json`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  };

  const fileRef = useRef(null);
  const importData = async (file) => {
    if (!file) return;
    try {
      const text = await file.text();
      const obj  = JSON.parse(text);
      const data = obj?.data || obj;
      if (!data || typeof data !== "object") throw new Error("Format invalide");
      const keys = Object.keys(data).filter(k => k in setters);
      if (!keys.length) throw new Error("Aucune donnée reconnue");
      const summary = keys.map(k => {
        const v = data[k];
        const n = Array.isArray(v) ? v.length : (v && typeof v === "object" ? Object.keys(v).length : "—");
        return `• ${k} : ${n}`;
      }).join("\n");
      if (!confirm(`Restaurer ces données ?\n\n${summary}\n\n⚠️ Cela écrasera les données actuelles sur le cloud.`)) return;
      for (const k of keys) {
        try { await setters[k](data[k]); }
        catch (e) { console.warn("[restore] failed key", k, e); }
      }
      alert("Restauration terminée. Les données sont en cours de synchro vers Firestore.");
    } catch (e) {
      alert("Import impossible : " + (e?.message || e));
    }
  };

  const summary = Object.entries(allData).map(([k,v]) => {
    const n = Array.isArray(v) ? v.length : (v && typeof v === "object" ? Object.keys(v).length : 0);
    return {k, n};
  });

  return (
    <div style={{display:"flex",flexDirection:"column",gap:14,animation:"fadeIn .3s"}}>
      <BackBtn back={back} title="Profil"/>
      <Card>
        <div style={{fontSize:11,fontWeight:600,color:C.text3,letterSpacing:0.6,marginBottom:14}}>DONNÉES PERSONNELLES</div>
        <div style={{display:"flex",flexDirection:"column",gap:12}}>
          <div style={{display:"grid",gridTemplateColumns:"1fr 1fr",gap:10}}>
            <FInput label="ÂGE" value={profile.age||""} onChange={e=>setProfile(p=>({...p,age:e.target.value}))} type="number" placeholder="25"/>
            <FInput label="POIDS (KG)" value={profile.weight||""} onChange={e=>setProfile(p=>({...p,weight:e.target.value}))} type="number" placeholder="75"/>
          </div>
          <FInput label="TAILLE (CM)" value={profile.height||""} onChange={e=>setProfile(p=>({...p,height:e.target.value}))} type="number" placeholder="180"/>
          <FText label="OBJECTIF PRINCIPAL" value={profile.goal||""} onChange={e=>setProfile(p=>({...p,goal:e.target.value}))} placeholder="Monaco-Nice, développer mon business…"/>
          <FInput label="BUSINESS / PROJETS ACTIFS" value={profile.business||""} onChange={e=>setProfile(p=>({...p,business:e.target.value}))} placeholder="Agency 5Stars, Visa Focus…"/>
        </div>
      </Card>

      {/* Backup & restore — safety net. Export downloads a full JSON of every
          Firestore-backed slot; Import restores from such a file. Useful
          BOTH for routine backups AND for recovering from incidents. */}
      <Card>
        <div style={{fontSize:11,fontWeight:600,color:C.text3,letterSpacing:0.6,marginBottom:6}}>SAUVEGARDE LOCALE</div>
        <div style={{fontSize:12,color:C.text3,lineHeight:1.55,marginBottom:14}}>
          Télécharge un fichier JSON contenant TOUTES tes données (habitudes, jours, tâches, sommeil, finances…). À garder précieusement.
        </div>
        <div style={{display:"grid",gridTemplateColumns:"1fr 1fr",gap:8,marginBottom:12}}>
          <Btn onClick={exportData}><Icon name="arrowUp" size={14} style={{transform:"rotate(180deg)"}}/> Exporter</Btn>
          <Btn onClick={()=>fileRef.current?.click()} variant="ghost"><Icon name="arrowUp" size={14}/> Importer</Btn>
          <input ref={fileRef} type="file" accept="application/json,.json" style={{display:"none"}} onChange={e=>{ const f = e.target.files?.[0]; if (f) importData(f); e.target.value = ""; }}/>
        </div>
        <div style={{display:"grid",gridTemplateColumns:"repeat(auto-fit, minmax(120px, 1fr))",gap:6}}>
          {summary.map(({k,n}) => (
            <div key={k} style={{background:C.bg2,border:`1px solid ${C.border2}`,borderRadius:8,padding:"6px 8px"}}>
              <div style={{fontSize:11,color:C.text4,fontWeight:600,letterSpacing:0.3,textTransform:"uppercase"}}>{k}</div>
              <div style={{fontSize:13,fontWeight:700,color:n>0?C.green:C.text4,letterSpacing:-0.2,marginTop:1}}>{n}</div>
            </div>
          ))}
        </div>
        <div style={{fontSize:11,color:C.text4,marginTop:10,fontWeight:500,lineHeight:1.5}}>
          Conseil : exporte une sauvegarde MAINTENANT, puis 1 fois par semaine.
        </div>
      </Card>

      <Card style={{background:C.green+"0a",border:`1px solid ${C.green}25`,fontSize:12,color:C.text2,lineHeight:1.6,display:"flex",alignItems:"flex-start",gap:10}}>
        <Icon name="sparkles" size={14} color={C.green} style={{flexShrink:0,marginTop:2}}/>
        <div>Ces données personnalisent les conseils de Growth Agent en temps réel — il les utilise dans chaque réponse.</div>
      </Card>
    </div>
  );
}

// L'espace de notes vivait ici, derrière Moi → Projets. Il a été remonté
// dans l'onglet Tâches le 18 décembre 2026 : voir « LE CARNET ». Deux
// portes pour la même pièce, c'est une porte que l'on n'ouvre jamais —
// celle-ci avait recueilli deux notes en sept mois, dont une vide.

// ═══════════════════════════════════════════════════════════════════════════════
// FINANCE — personal income/expense tracker. Independent of any other state.
// Never feeds score, analytics, or any tracking surface.
// ═══════════════════════════════════════════════════════════════════════════════
const FIN_EXPENSE_CATS = [
  {id:"food",     label:"Alimentation", icon:"droplet",   color:C.green},
  {id:"sport",    label:"Sport",        icon:"dumbbell",  color:C.gold},
  {id:"business", label:"Business",     icon:"briefcase", color:"#8db4ff"},
  {id:"personal", label:"Personnel",    icon:"user",      color:"#c79bff"},
  {id:"other",    label:"Autre",        icon:"book",      color:C.text3},
];
const FIN_INCOME_CATS = [
  {id:"business", label:"Business",  icon:"briefcase", color:C.green},
  {id:"salary",   label:"Salaire",   icon:"check",     color:C.gold},
  {id:"freelance",label:"Freelance", icon:"sparkles",  color:"#8db4ff"},
  {id:"other",    label:"Autre",     icon:"book",      color:C.text3},
];
const finCatOf = (type, id) => {
  const list = type === "income" ? FIN_INCOME_CATS : FIN_EXPENSE_CATS;
  return list.find(c => c.id === id) || list[list.length - 1];
};
const finFmt = n => {
  const v = Number(n) || 0;
  return v.toLocaleString("fr-FR", {minimumFractionDigits: v % 1 === 0 ? 0 : 2, maximumFractionDigits: 2});
};

function FinanceSection({back, finance, setFinance}) {
  const txs = Array.isArray(finance) ? finance : [];
  // Period filter — this month / last month / 3m / all time.
  const [period,   setPeriod]   = useState("month");   // month | last | quarter | all
  const [typeFilt, setTypeFilt] = useState("all");     // all | income | expense
  const [catFilt,  setCatFilt]  = useState("all");
  const [form,     setForm]     = useState(null);      // null | "new" | "edit"
  const [edit,     setEdit]     = useState(null);
  const empty = {type:"expense", amount:"", category:"food", date: todayStr(), note:""};
  const [d, setD] = useState(empty);

  const todayKey = todayStr();
  const now = new Date();
  const periodRange = useMemo(() => {
    if (period === "all")    return null;
    if (period === "month")  return {from: monthRange(now.getFullYear(), now.getMonth())[0],   to: todayKey};
    if (period === "last") {
      const prev = new Date(now.getFullYear(), now.getMonth()-1, 1);
      const arr  = monthRange(prev.getFullYear(), prev.getMonth());
      return {from: arr[0], to: arr[arr.length-1]};
    }
    if (period === "quarter") return {from: addDays(todayKey, -89), to: todayKey};
    return null;
  }, [period, todayKey]);

  const inRange = (t) => !periodRange || (t.date >= periodRange.from && t.date <= periodRange.to);
  const matchesType = (t) => typeFilt === "all" || t.type === typeFilt;
  const matchesCat  = (t) => catFilt  === "all" || t.category === catFilt;

  const filtered = txs.filter(t => inRange(t) && matchesType(t) && matchesCat(t));
  const sorted   = filtered.slice().sort((a,b) => String(b.date).localeCompare(String(a.date)));

  // Aggregates — full period (income/expense filters do not apply here)
  const periodTxs   = txs.filter(inRange);
  const income      = periodTxs.filter(t => t.type === "income" ).reduce((a,t) => a + (+t.amount||0), 0);
  const expense     = periodTxs.filter(t => t.type === "expense").reduce((a,t) => a + (+t.amount||0), 0);
  const balance     = income - expense;
  // Net wealth (all time) — what the user actually has on hand assuming nothing is hidden.
  const allBalance  = txs.reduce((a,t) => a + (t.type==="income" ? +t.amount||0 : -(+t.amount||0)), 0);

  // Per-category breakdown for current period (expenses only — most useful insight).
  const catBreakdown = FIN_EXPENSE_CATS.map(c => {
    const sum = periodTxs.filter(t => t.type==="expense" && t.category===c.id).reduce((a,t) => a + (+t.amount||0), 0);
    return {...c, sum, pct: expense > 0 ? Math.round(sum/expense*100) : 0};
  }).filter(c => c.sum > 0).sort((a,b) => b.sum - a.sum);

  const openNew = () => { setEdit(null); setD(empty); setForm("new"); };
  const openEdit = (t) => {
    setEdit(t);
    setD({type:t.type, amount:String(t.amount||""), category:t.category, date:t.date, note:t.note||""});
    setForm("edit");
  };
  const save = () => {
    const amt = parseFloat(d.amount);
    if (!isFinite(amt) || amt <= 0) return;
    const row = {
      id: edit?.id || ("f"+Date.now()),
      type: d.type,
      amount: amt,
      category: d.category,
      date: d.date || todayStr(),
      note: (d.note||"").trim(),
    };
    if (edit) setFinance(prev => (prev||[]).map(t => t.id===edit.id ? row : t));
    else      setFinance(prev => [...(prev||[]), row]);
    setForm(null); setEdit(null); setD(empty);
  };
  const remove = (id) => {
    if (!confirm("Supprimer cette transaction ?")) return;
    setFinance(prev => (prev||[]).filter(t => t.id !== id));
  };

  // When user flips type in the modal, reset category to a sensible default
  // so the dropdown never displays an invalid value.
  const setType = (t) => {
    const list = t === "income" ? FIN_INCOME_CATS : FIN_EXPENSE_CATS;
    setD(p => ({...p, type:t, category: list.some(c => c.id===p.category) ? p.category : list[0].id}));
  };

  const periodLabel = period === "month" ? "Ce mois" : period === "last" ? "Mois dernier" : period === "quarter" ? "90 jours" : "Tout";
  const cats = d.type === "income" ? FIN_INCOME_CATS : FIN_EXPENSE_CATS;

  return (
    <div style={{display:"flex",flexDirection:"column",gap:14,animation:"fadeIn .3s"}}>
      <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",gap:10}}>
        <BackBtn back={back} title="Finance"/>
        <Btn onClick={openNew}><Icon name="plus" size={14}/> Ajouter</Btn>
      </div>

      {/* Hero — net balance + period summary */}
      <Card glow style={{padding:18}}>
        <div style={{fontSize:11,color:C.text3,fontWeight:700,letterSpacing:0.8,marginBottom:6}}>SOLDE NET</div>
        <div style={{fontSize:36,fontWeight:800,color: allBalance>=0?C.green:C.red, letterSpacing:-1.2,lineHeight:1}}>
          {allBalance>=0?"+":""}{finFmt(allBalance)} €
        </div>
        <div style={{fontSize:11,color:C.text4,fontWeight:500,marginTop:6}}>Toutes transactions · {txs.length}</div>
        <div style={{display:"grid",gridTemplateColumns:"1fr 1fr 1fr",gap:8,marginTop:16}}>
          <div style={{padding:"10px 12px",borderRadius:10,background:C.green+"0e",border:`1px solid ${C.green}24`}}>
            <div style={{fontSize:11,color:C.text3,fontWeight:700,letterSpacing:0.5}}>REVENUS</div>
            <div style={{fontSize:15,fontWeight:800,color:C.green,letterSpacing:-0.3,marginTop:2}}>+{finFmt(income)}€</div>
          </div>
          <div style={{padding:"10px 12px",borderRadius:10,background:C.red+"0e",border:`1px solid ${C.red}24`}}>
            <div style={{fontSize:11,color:C.text3,fontWeight:700,letterSpacing:0.5}}>DÉPENSES</div>
            <div style={{fontSize:15,fontWeight:800,color:C.red,letterSpacing:-0.3,marginTop:2}}>−{finFmt(expense)}€</div>
          </div>
          <div style={{padding:"10px 12px",borderRadius:10,background:C.bg2,border:`1px solid ${C.border2}`}}>
            <div style={{fontSize:11,color:C.text3,fontWeight:700,letterSpacing:0.5}}>SOLDE</div>
            <div style={{fontSize:15,fontWeight:800,color:balance>=0?C.green:C.red,letterSpacing:-0.3,marginTop:2}}>{balance>=0?"+":""}{finFmt(balance)}€</div>
          </div>
        </div>
        <div style={{fontSize:11,color:C.text4,marginTop:8,fontWeight:500}}>Période : {periodLabel}</div>
      </Card>

      {/* Period selector */}
      <Card style={{padding:10}}>
        <div style={{display:"flex",gap:6,flexWrap:"wrap"}}>
          {[{id:"month",l:"Ce mois"},{id:"last",l:"Mois dernier"},{id:"quarter",l:"90 jours"},{id:"all",l:"Tout"}].map(p => (
            <FilterChip key={p.id} active={period===p.id} onClick={()=>setPeriod(p.id)}>{p.l}</FilterChip>
          ))}
        </div>
      </Card>

      {/* Expense breakdown — only for the current period */}
      {catBreakdown.length > 0 && (
        <Card>
          <div style={{fontSize:11,fontWeight:600,color:C.text3,letterSpacing:0.6,marginBottom:12,textTransform:"uppercase"}}>
            Dépenses par catégorie · {periodLabel}
          </div>
          {catBreakdown.map(c => (
            <div key={c.id} style={{marginBottom:10}}>
              <div style={{display:"flex",justifyContent:"space-between",fontSize:13,marginBottom:5,alignItems:"center"}}>
                <span style={{display:"inline-flex",alignItems:"center",gap:8,fontWeight:500}}>
                  <Icon name={c.icon} size={13} color={c.color}/>{c.label}
                </span>
                <span style={{fontWeight:700,color:c.color,letterSpacing:-0.2}}>{finFmt(c.sum)}€ <span style={{color:C.text4,fontWeight:500,fontSize:11}}>· {c.pct}%</span></span>
              </div>
              <PBar value={c.pct} color={c.color} h={5}/>
            </div>
          ))}
        </Card>
      )}

      {/* Filters + transaction list */}
      <Card>
        <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:12,gap:10,flexWrap:"wrap"}}>
          <div style={{fontSize:11,fontWeight:600,color:C.text3,letterSpacing:0.6,textTransform:"uppercase"}}>
            Historique · {sorted.length} tx
          </div>
        </div>
        <div style={{display:"flex",gap:6,flexWrap:"wrap",marginBottom:10}}>
          <FilterChip active={typeFilt==="all"}     onClick={()=>{setTypeFilt("all");setCatFilt("all");}}>Toutes</FilterChip>
          <FilterChip active={typeFilt==="income"}  onClick={()=>{setTypeFilt("income");setCatFilt("all");}} color={C.green}>Revenus</FilterChip>
          <FilterChip active={typeFilt==="expense"} onClick={()=>{setTypeFilt("expense");setCatFilt("all");}} color={C.red}>Dépenses</FilterChip>
        </div>
        {typeFilt !== "all" && (
          <div style={{display:"flex",gap:6,flexWrap:"wrap",marginBottom:14}}>
            <FilterChip active={catFilt==="all"} onClick={()=>setCatFilt("all")}>Toutes catégories</FilterChip>
            {(typeFilt==="income" ? FIN_INCOME_CATS : FIN_EXPENSE_CATS).map(c => (
              <FilterChip key={c.id} active={catFilt===c.id} onClick={()=>setCatFilt(c.id)} color={c.color}>
                <Icon name={c.icon} size={10} color={catFilt===c.id?c.color:C.text3}/> {c.label}
              </FilterChip>
            ))}
          </div>
        )}

        {sorted.length === 0 ? (
          <div style={{padding:"24px 12px",textAlign:"center",fontSize:12,color:C.text3}}>
            Aucune transaction sur cette période. <button onClick={openNew} style={{background:"none",border:"none",color:C.gold,cursor:"pointer",fontFamily:FONT,fontWeight:600,padding:0,fontSize:12}}>En ajouter une ?</button>
          </div>
        ) : (
          <div style={{display:"flex",flexDirection:"column"}}>
            {sorted.map(t => {
              const c = finCatOf(t.type, t.category);
              const isIn = t.type === "income";
              return (
                <button key={t.id} onClick={()=>openEdit(t)} style={{
                  display:"flex",alignItems:"center",gap:11,padding:"10px 4px",
                  borderBottom:`1px solid ${C.border}`,
                  background:"none",border:"none",borderRadius:0,cursor:"pointer",
                  color:C.text,fontFamily:FONT,textAlign:"left",
                  borderTop:"none",borderLeft:"none",borderRight:"none",
                }}>
                  <div style={{width:34,height:34,borderRadius:10,background:c.color+"14",border:`1px solid ${c.color}26`,display:"flex",alignItems:"center",justifyContent:"center",flexShrink:0}}>
                    <Icon name={c.icon} size={14} color={c.color}/>
                  </div>
                  <div style={{flex:1,minWidth:0}}>
                    <div style={{fontSize:13,fontWeight:600,letterSpacing:-0.2,overflow:"hidden",textOverflow:"ellipsis",whiteSpace:"nowrap"}}>
                      {t.note ? t.note : c.label}
                    </div>
                    <div style={{fontSize:11,color:C.text4,fontWeight:500,marginTop:2}}>
                      {c.label} · {fmtShort(t.date)}
                    </div>
                  </div>
                  <span style={{fontWeight:700,color:isIn?C.green:C.red,letterSpacing:-0.2,fontSize:14,fontVariantNumeric:"tabular-nums"}}>
                    {isIn?"+":"−"}{finFmt(t.amount)} €
                  </span>
                </button>
              );
            })}
          </div>
        )}
      </Card>

      {/* Add / edit modal */}
      {form && (
        <Modal title={edit?"Modifier la transaction":"Nouvelle transaction"} onClose={()=>{setForm(null);setEdit(null);}}>
          <div style={{display:"flex",flexDirection:"column",gap:12}}>
            {/* Type toggle */}
            <div style={{display:"grid",gridTemplateColumns:"1fr 1fr",gap:8}}>
              <button onClick={()=>setType("expense")} style={{
                padding:"12px",borderRadius:10,fontFamily:FONT,fontWeight:700,fontSize:13,cursor:"pointer",
                border:`1px solid ${d.type==="expense"?C.red+"66":C.border2}`,
                background:d.type==="expense"?C.red+"14":"transparent",
                color:d.type==="expense"?C.red:C.text3,
                transition:"all .15s",
              }}>− Dépense</button>
              <button onClick={()=>setType("income")} style={{
                padding:"12px",borderRadius:10,fontFamily:FONT,fontWeight:700,fontSize:13,cursor:"pointer",
                border:`1px solid ${d.type==="income"?C.green+"66":C.border2}`,
                background:d.type==="income"?C.green+"14":"transparent",
                color:d.type==="income"?C.green:C.text3,
                transition:"all .15s",
              }}>+ Revenu</button>
            </div>
            <div style={{display:"grid",gridTemplateColumns:"1fr 1fr",gap:10}}>
              <FInput label="MONTANT (€) *" type="number" value={d.amount} onChange={e=>setD(p=>({...p,amount:e.target.value}))} placeholder="0"/>
              <FInput label="DATE" type="date" value={d.date} onChange={e=>setD(p=>({...p,date:e.target.value}))}/>
            </div>
            <FSelect label={d.type==="income"?"SOURCE":"CATÉGORIE"} value={d.category} onChange={e=>setD(p=>({...p,category:e.target.value}))} options={cats.map(c=>({value:c.id,label:c.label}))}/>
            <FInput label="DESCRIPTION (OPTIONNEL)" value={d.note} onChange={e=>setD(p=>({...p,note:e.target.value}))} placeholder={d.type==="income"?"Mission X, salaire…":"Café, abonnement…"}/>
            <div style={{display:"flex",gap:10}}>
              <Btn onClick={()=>{setForm(null);setEdit(null);}} variant="ghost" style={{flex:1}}>Annuler</Btn>
              <Btn onClick={save} style={{flex:2}}>Enregistrer</Btn>
            </div>
            {edit && (
              <Btn onClick={()=>{remove(edit.id);setForm(null);setEdit(null);}} variant="danger" style={{width:"100%"}}>
                <Icon name="trash" size={14}/> Supprimer
              </Btn>
            )}
          </div>
        </Modal>
      )}
    </div>
  );
}

const GOAL_LEVELS = [
  {id:"short", label:"Court terme", sub:"1-3 mois", color:C.green},
  {id:"mid",   label:"Moyen terme", sub:"3-12 mois", color:C.gold},
  {id:"long",  label:"Long terme",  sub:"toute l'année", color:C.text2},
];

// Un objectif appartient à une ANNÉE. Ceux d'avant 2027 ne portent pas le
// champ : leur date de création le dit, donc rien à migrer. L'année
// principale est celle du calendrier : en janvier 2028 la page tourne seule.
const anneeObjectif = (g) => Number(g.annee) || Number(String(g.createdAt || "").slice(0, 4)) || 2026;
const anneeEnCours = () => Number(todayStr().slice(0, 4));

function GoalCard({g, color, onEdit, onDelete, onProgress, onReprendre}) {
  const t = parseFloat(g.target) || 0;
  const cu = parseFloat(g.current) || 0;
  const pct = t ? Math.min(Math.round((cu/t)*100), 100) : 0;
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(String(cu));

  useEffect(()=>{ setDraft(String(cu)); }, [cu]);

  const commit = () => {
    const v = parseFloat(draft);
    if (!isNaN(v) && v >= 0) onProgress(Math.round(v*100)/100);
    setEditing(false);
  };
  const step = (delta) => {
    const unit = t > 1000 ? 100 : t > 100 ? 10 : 1;
    const next = Math.max(0, Math.round((cu + delta*unit)*100)/100);
    onProgress(next);
  };

  return (
    <Card style={{padding:14}}>
      <div style={{display:"flex",justifyContent:"space-between",alignItems:"flex-start",gap:10,marginBottom:8}}>
        <div style={{flex:1,minWidth:0}}>
          <div style={{fontWeight:600,fontSize:15,letterSpacing:-0.2}}>{g.title}</div>
          {g.why && <div style={{fontSize:12,color:C.text3,marginTop:4,fontStyle:"italic"}}>"{g.why}"</div>}
        </div>
        <div style={{display:"flex",gap:1,flexShrink:0}}>
          <IconBtn name="edit" onClick={onEdit}/>
          <IconBtn name="trash" onClick={onDelete}/>
        </div>
      </div>
      {t > 0 && (
        <>
          <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",fontSize:11,color:C.text3,marginBottom:6,gap:8}}>
            <span style={{textTransform:"capitalize"}}>{g.metric||"Progression"}</span>
            <div style={{display:"inline-flex",alignItems:"center",gap:6}}>
              <button onClick={()=>step(-1)} title="Diminuer" style={{
                width:26,height:26,borderRadius:8,border:`1px solid ${C.border2}`,
                background:C.card2,color:C.text2,cursor:"pointer",fontFamily:FONT,fontSize:14,fontWeight:700,padding:0
              }}>−</button>
              {editing ? (
                <input
                  autoFocus
                  value={draft}
                  onChange={e=>setDraft(e.target.value)}
                  onBlur={commit}
                  onKeyDown={e=>{ if(e.key==="Enter") commit(); if(e.key==="Escape"){ setDraft(String(cu)); setEditing(false);} }}
                  type="number"
                  style={{
                    width:72,background:C.bg2,border:`1px solid ${color}60`,borderRadius:8,
                    color:color,padding:"4px 8px",fontSize:13,fontWeight:700,outline:"none",
                    textAlign:"center",fontFamily:FONT
                  }}/>
              ) : (
                <button onClick={()=>setEditing(true)} title="Modifier" style={{
                  minWidth:72,padding:"4px 10px",borderRadius:8,border:`1px solid ${C.border2}`,
                  background:"transparent",color:color,fontSize:13,fontWeight:700,cursor:"pointer",
                  fontFamily:FONT,letterSpacing:-0.2
                }}>{cu}<span style={{color:C.text4,fontWeight:500}}>/{t}</span></button>
              )}
              <button onClick={()=>step(1)} title="Augmenter" style={{
                width:26,height:26,borderRadius:8,border:`1px solid ${C.border2}`,
                background:C.card2,color:C.text2,cursor:"pointer",fontFamily:FONT,fontSize:14,fontWeight:700,padding:0
              }}>+</button>
              <span style={{fontWeight:700,color:color,marginLeft:4,letterSpacing:-0.2}}>{pct}%</span>
            </div>
          </div>
          <PBar value={pct} color={color} h={5}/>
        </>
      )}
      {g.dueDate && <div style={{fontSize:11,color:C.text4,marginTop:8,display:"inline-flex",alignItems:"center",gap:4}}><Icon name="calendar" size={11}/> {fmtShort(g.dueDate)}</div>}
      {onReprendre && (
        <button onClick={onReprendre} style={{
          display:"flex",alignItems:"center",gap:6,minHeight:36,marginTop:6,padding:0,
          background:"none",border:"none",cursor:"pointer",fontFamily:FONT,
          fontSize:13,fontWeight:600,color:C.gold,
        }}><Icon name="rotate" size={13}/> Reprendre en {anneeEnCours()}</button>
      )}
    </Card>
  );
}

function GoalsSection({back, goals, setGoals}) {
  const [form, setForm] = useState(null);
  const empty = {title:"",why:"",metric:"",target:"",current:"0",level:"short",dueDate:""};
  const [d, setD] = useState(empty);
  const annee = anneeEnCours();

  const save = () => {
    if (!d.title.trim()) return;
    if (d.id) setGoals(p => p.map(g => g.id===d.id ? d : g));
    else setGoals(p => [...(p||[]), {...d, annee, id:Date.now().toString(), createdAt:todayStr()}]);
    setForm(null); setD(empty);
  };

  const deLAnnee = goals.filter(g => anneeObjectif(g) >= annee);
  const grouped = GOAL_LEVELS.map(lv => ({...lv, items: deLAnnee.filter(g => g.level === lv.id)}));
  // Les années passées restent visibles sous l'année en cours, la plus
  // récente d'abord.
  const passees = [...new Set(goals.map(anneeObjectif))].filter(a => a < annee).sort((a, b) => b - a);
  const ouvrir = (level) => { setD({...empty, level}); setForm("new"); };
  // Reprendre COPIE l'objectif : l'année passée garde son résultat. La fiche
  // s'ouvre avant d'enregistrer, pour ajuster la cible ; l'ancienne échéance
  // est retirée puisqu'elle est dépassée.
  const reprendre = (g) => {
    setD({...empty, title:g.title||"", why:g.why||"", metric:g.metric||"", target:g.target||"",
          current:g.current||"0", level:g.level||"short"});
    setForm("new");
  };
  const carte = (g, color, extra = {}) => (
    <GoalCard key={g.id} g={g} color={color} {...extra}
      onEdit={()=>{setD({...g});setForm("edit");}}
      onDelete={()=>setGoals(p=>p.filter(x=>x.id!==g.id))}
      onProgress={(v)=>setGoals(p=>p.map(x=>x.id===g.id?{...x,current:String(v)}:x))}/>
  );

  return (
    <div style={{display:"flex",flexDirection:"column",gap:14,animation:"fadeIn .3s"}}>
      <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",gap:10}}>
        <BackBtn back={back} title={`Objectifs ${annee}`}/>
        <Btn onClick={()=>ouvrir("short")}><Icon name="plus" size={14}/> Objectif</Btn>
      </div>

      {grouped.map(lv => (
        <div key={lv.id}>
          <div style={{display:"flex",alignItems:"center",gap:8,marginBottom:10,padding:"0 4px"}}>
            <div style={{width:6,height:6,borderRadius:"50%",background:lv.color}}/>
            <div style={{fontSize:12,fontWeight:700,color:lv.color,letterSpacing:0.6}}>{lv.label.toUpperCase()}</div>
            <div style={{fontSize:11,color:C.text4,fontWeight:500}}>· {lv.sub}</div>
            <div style={{fontSize:11,color:C.text4,marginLeft:"auto",fontWeight:500}}>{lv.items.length}</div>
          </div>
          {lv.items.length === 0 ? (
            <button onClick={()=>ouvrir(lv.id)} style={{
              width:"100%",minHeight:48,borderRadius:R.md,cursor:"pointer",fontFamily:FONT,
              background:"transparent",border:`1px dashed ${C.border2}`,color:C.text3,
              fontSize:13,fontWeight:600,display:"flex",alignItems:"center",justifyContent:"center",gap:7,
            }}><Icon name="plus" size={13}/> Ajouter un objectif</button>
          ) : (
            <div style={{display:"flex",flexDirection:"column",gap:8}}>
              {lv.items.map(g => carte(g, lv.color))}
            </div>
          )}
        </div>
      ))}

      {passees.map(a => {
        const liste = GOAL_LEVELS.flatMap(lv => goals.filter(g => anneeObjectif(g) === a && g.level === lv.id));
        return (
          <section key={a} style={{marginTop:18,paddingTop:20,borderTop:`1px solid ${C.border}`}}>
            <div style={{display:"flex",alignItems:"baseline",gap:8,marginBottom:12,padding:"0 4px"}}>
              <h2 style={{margin:0,fontSize:18,fontWeight:700,color:C.text2,letterSpacing:-0.3}}>{a}</h2>
              <span style={{fontSize:12,color:C.text4,fontWeight:500}}>{liste.length} objectif{liste.length>1?"s":""}</span>
            </div>
            <div style={{display:"flex",flexDirection:"column",gap:8}}>
              {liste.map(g => carte(g, C.text2, {onReprendre:()=>reprendre(g)}))}
            </div>
          </section>
        );
      })}

      {form && (
        <Modal title={d.id?"Modifier l'objectif":"Nouvel objectif"} onClose={()=>setForm(null)} wide>
          <div style={{display:"flex",flexDirection:"column",gap:12}}>
            <div style={{background:C.green+"0a",border:`1px solid ${C.green}25`,borderRadius:10,padding:"10px 14px",fontSize:12,color:C.text2,lineHeight:1.6,display:"flex",alignItems:"flex-start",gap:8}}>
              <Icon name="sparkles" size={13} color={C.green} style={{flexShrink:0,marginTop:2}}/>
              <div><b>Un bon objectif est spécifique et mesurable.</b> Pas "gagner plus" mais "5 nouveaux clients d'ici juin".</div>
            </div>
            <FInput label="OBJECTIF *" value={d.title} onChange={e=>setD(p=>({...p,title:e.target.value}))} placeholder="Ex: Courir 180km au total (Monaco-Nice)"/>
            <FSelect label="HORIZON" value={d.level} onChange={e=>setD(p=>({...p,level:e.target.value}))} options={GOAL_LEVELS.map(l=>({value:l.id,label:`${l.label} · ${l.sub}`}))}/>
            <FText label="POURQUOI C'EST IMPORTANT ?" value={d.why} onChange={e=>setD(p=>({...p,why:e.target.value}))} placeholder="Raison profonde, motivation…" rows={2}/>
            <div style={{display:"grid",gridTemplateColumns:"2fr 1fr 1fr",gap:10}}>
              <FInput label="UNITÉ" value={d.metric} onChange={e=>setD(p=>({...p,metric:e.target.value}))} placeholder="km, clients, €…"/>
              <FInput label="CIBLE" value={d.target} onChange={e=>setD(p=>({...p,target:e.target.value}))} type="number" placeholder="180"/>
              <FInput label="ACTUEL" value={d.current} onChange={e=>setD(p=>({...p,current:e.target.value}))} type="number" placeholder="0"/>
            </div>
            <FInput label="ÉCHÉANCE" value={d.dueDate} onChange={e=>setD(p=>({...p,dueDate:e.target.value}))} type="date"/>
            <div style={{display:"flex",gap:10}}>
              <Btn onClick={()=>setForm(null)} variant="ghost" style={{flex:1}}>Annuler</Btn>
              <Btn onClick={save} style={{flex:2}}>Enregistrer</Btn>
            </div>
          </div>
        </Modal>
      )}
    </div>
  );
}
