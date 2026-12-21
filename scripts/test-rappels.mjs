// Les rappels posés sur une tâche : QUI part, et QUAND.
//
// C'est la deuxième partie de l'application qu'on ne peut pas vérifier en
// regardant l'écran. Un rappel qui ne part pas ne laisse aucune trace : il
// n'y a rien à voir, et on s'en aperçoit le jour où l'on rate la chose qu'il
// devait rappeler. Les cas qui comptent sont les bords — avant l'heure, une
// heure après, un autre jour, une tâche faite, une tâche qui revient.
//
// Aucune base n'est touchée : la fonction ne lit qu'un tableau qu'on lui donne.
import { rappelsTaches } from "../api/_rappel-texte.js";

let ko = 0;
const dit = (nom, ok, vu) => {
  if (!ok) { ko++; console.log(`  ✗ ${nom}` + (vu !== undefined ? ` — vu : ${JSON.stringify(vu)}` : "")); }
  else console.log(`  ✓ ${nom}`);
};

const JOUR = "2026-12-22";
const h = (hh, mm = 0) => hh * 60 + mm;
const cles = (taches, minutes, jour = JOUR) => rappelsTaches(taches, minutes, jour).map(r => r.cle);

const simple = {
  id: "a1", title: "Appeler le garage", done: false,
  scheduledFor: JOUR, rappel: { heure: "09:00", date: "" },
};

console.log("\nL'heure");
dit("pile à l'heure, il part",            cles([simple], h(9)).length === 1);
dit("une minute avant, rien",             cles([simple], h(8, 59)).length === 0);
dit("une demi-heure après, il part encore", cles([simple], h(9, 30)).length === 1);
dit("une heure après, c'est fini",        cles([simple], h(10)).length === 0);

console.log("\nLe jour");
dit("un autre jour, rien", cles([simple], h(9), "2026-12-23").length === 0);
dit("la date du rappel gagne sur le jour prévu",
  cles([{ ...simple, scheduledFor: "2026-12-30", rappel: { heure: "09:00", date: JOUR } }], h(9)).length === 1);
dit("sans date ni jour prévu, rien",
  cles([{ ...simple, scheduledFor: "", rappel: { heure: "09:00", date: "" } }], h(9)).length === 0);

console.log("\nCe qui ne part jamais");
dit("une tâche faite",        cles([{ ...simple, done: true }], h(9)).length === 0);
dit("sans heure",             cles([{ ...simple, rappel: { heure: "", date: "" } }], h(9)).length === 0);
dit("sans rappel du tout",    cles([{ ...simple, rappel: null }], h(9)).length === 0);
dit("une heure illisible",    cles([{ ...simple, rappel: { heure: "neuf heures" } }], h(9)).length === 0);
dit("un titre vide",          cles([{ ...simple, title: " " }], h(9)).length === 0);
dit("une liste absente",      rappelsTaches(null, h(9), JOUR).length === 0);

console.log("\nUne tâche qui revient");
// Elle ignore `rappel.date` : elle se rappelle le jour où elle est prévue,
// à chaque fois. Sans ça il faudrait poser trente dates à la main.
const revient = {
  id: "b2", title: "Réviser le VTC", done: false,
  scheduledFor: JOUR, repete: { jours: [0,1,2,3,4,5,6], fin: "2027-01-21" },
  rappel: { heure: "20:00", date: "2026-01-01" },
};
dit("le jour où elle revient, il part", cles([revient], h(20)).length === 1);
dit("une date ancienne ne la bloque pas", cles([revient], h(20), JOUR).length === 1);
dit("un jour où elle ne revient pas, rien",
  cles([{ ...revient, scheduledFor: "2026-12-25" }], h(20)).length === 0);

console.log("\nLe texte");
const r = rappelsTaches([{ ...simple, project: "Voiture", due: JOUR }], h(9), JOUR)[0];
dit("le titre est celui de la tâche", r.titre === "Appeler le garage", r?.titre);
dit("le corps dit le projet et la limite", r.corps === "Voiture · dernier jour", r?.corps);
const r2 = rappelsTaches([simple], h(9), JOUR)[0];
dit("sans rien à dire, une phrase plutôt qu'un vide", r2.corps === "C'est l'heure.", r2?.corps);
const r3 = rappelsTaches([{ ...simple, due: "2027-01-05" }], h(9), JOUR)[0];
dit("une limite à venir est datée", r3.corps === "jusqu'au mar. 5 janv.", r3?.corps);

console.log("\nPlusieurs");
dit("chacun sa clé",
  cles([simple, { ...simple, id: "a2", rappel: { heure: "09:15", date: "" } }], h(9, 15)).join(",") === "t:a1,t:a2");

console.log(ko ? `\n✗ ${ko} test(s) en échec\n` : "\n✓ tout passe\n");
process.exit(ko ? 1 : 0);
