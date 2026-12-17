// Le lecteur Health Auto Export, éprouvé hors ligne sur le format documenté
// par HealthyApps (help.healthyapps.dev/en/health-auto-export/export-format).
// Aucune base n'est touchée : ce fichier ne fait que lire une enveloppe.
import { lireHealthAutoExport } from "../api/health.js";

let ko = 0;
const dit = (nom, ok, vu) => {
  if (!ok) { ko++; console.log(`  ✗ ${nom}` + (vu !== undefined ? ` — vu : ${JSON.stringify(vu)}` : "")); }
  else console.log(`  ✓ ${nom}`);
};

// ── Le format exact de la documentation ────────────────────────────────────
const envoi = { data: { metrics: [
  { name: "step_count", units: "count", data: [
    { qty: 8500, date: "2026-12-16 00:00:00 +0100", source: "iPhone" },
    { qty: 6210, date: "2026-12-17 00:00:00 +0100", source: "iPhone" },
  ]},
  // sleep_analysis, units « hr » : des HEURES décimales, pas des minutes.
  { name: "sleep_analysis", units: "hr", data: [
    { date: "2026-12-16 00:00:00 +0100", totalSleep: 7.5, asleep: 1.2, core: 4.1,
      deep: 1.0, rem: 1.2, inBed: 8.1, awake: 0.4,
      sleepStart: "2026-12-15 23:40:00 +0100", sleepEnd: "2026-12-16 07:46:00 +0100",
      source: "Apple Watch" },
    { date: "2026-12-17 00:00:00 +0100", totalSleep: 6.0,
      sleepStart: "2026-12-17 00:10:00 +0100", sleepEnd: "2026-12-17 06:40:00 +0100" },
  ]},
  { name: "resting_heart_rate", units: "count/min", data: [
    { qty: 58, date: "2026-12-17 00:00:00 +0100" } ]},
]}};

console.log("Health Auto Export — le format documenté");
const r = lireHealthAutoExport(envoi);
dit("deux jours lus, dans l'ordre", Array.isArray(r) && r.length === 2
  && r[0].date === "2026-12-16" && r[1].date === "2026-12-17", r && r.map(x => x.date));
dit("7,5 h devient 450 min", r?.[0]?.sleepMin === 450, r?.[0]?.sleepMin);
dit("les pas suivent leur propre jour", r?.[0]?.steps === 8500 && r?.[1]?.steps === 6210,
  [r?.[0]?.steps, r?.[1]?.steps]);
dit("l'horodatage est conservé", !!r?.[0]?.sleepStart && !!r?.[0]?.sleepEnd);
dit("au lit et éveil en minutes", r?.[0]?.inBedMin === 486 && r?.[0]?.awakeMin === 24,
  [r?.[0]?.inBedMin, r?.[0]?.awakeMin]);
dit("la FC au repos est lue", r?.[1]?.restingHr === 58, r?.[1]?.restingHr);
dit("le brut est gardé", typeof r?.[0]?.raw === "string" && r[0].raw.length > 0);

// ── Sans totalSleep : les stades s'additionnent ────────────────────────────
const stades = lireHealthAutoExport({ data: { metrics: [
  { name: "sleep_analysis", data: [
    { date: "2026-12-17 00:00:00 +0100", core: 4, deep: 1.5, rem: 1.5 } ]}]}});
dit("core+deep+rem = 7 h", stades?.[0]?.sleepMin === 420, stades?.[0]?.sleepMin);

// ── « Batch Requests » : un tableau d'enveloppes ───────────────────────────
const lot = lireHealthAutoExport([
  { data: { metrics: [{ name: "step_count", data: [{ qty: 100, date: "2026-12-16 00:00:00 +0100" }] }] } },
  { data: { metrics: [{ name: "step_count", data: [{ qty: 200, date: "2026-12-17 00:00:00 +0100" }] }] } },
]);
dit("un lot de deux enveloppes est lu", Array.isArray(lot) && lot.length === 2, lot?.length);

// ── Ce qui ne doit RIEN renvoyer, pour ne pas détourner le raccourci ───────
dit("un corps de raccourci n'est pas pris pour du HAE",
  lireHealthAutoExport({ sleepRaw: "Profond\nParadoxal", steps: "9000" }) === null);
dit("une enveloppe vide ne renvoie rien", lireHealthAutoExport({ data: { metrics: [] } }) === null);
dit("une mesure inconnue seule ne renvoie rien",
  lireHealthAutoExport({ data: { metrics: [
    { name: "mindful_minutes", data: [{ qty: 5, date: "2026-12-17 00:00:00 +0100" }] }]}}) === null);

console.log(ko ? `\n✗ ${ko} échec(s)` : "\n✓ tout passe");
process.exit(ko ? 1 : 0);
