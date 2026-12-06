#!/usr/bin/env node
/**
 * Contrôle de connexion Firestore.
 *
 * Ne suppose rien : lit la config Firebase directement dans src/App.jsx
 * (c'est la source de vérité — elle y est codée en dur, ce qui est normal
 * pour une app web Firebase : ces valeurs sont publiques par conception,
 * la sécurité vient des règles Firestore), puis interroge l'API REST.
 *
 *   node scripts/check-firestore.mjs
 *
 * Sortie : état du projet, et pour chaque clé de données si elle existe,
 * sa taille et sa date de dernière écriture.
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const src = readFileSync(join(root, "src", "App.jsx"), "utf8");

const pick = (name) => {
  const m = src.match(new RegExp(`${name}:\\s*"([^"]+)"`));
  return m ? m[1] : null;
};
const apiKey = pick("apiKey");
const projectId = pick("projectId");
const uidMatch = src.match(/const UID\s*=\s*"([^"]+)"/);
const uid = uidMatch ? uidMatch[1] : null;
const keysMatch = src.match(/const DATA_KEYS\s*=\s*\[([\s\S]*?)\]/);
const keys = keysMatch
  ? [...keysMatch[1].matchAll(/"([^"]+)"/g)].map((m) => m[1])
  : [];

if (!apiKey || !projectId || !uid) {
  console.error("✗ Impossible de lire la config Firebase dans src/App.jsx");
  process.exit(1);
}

console.log(`Projet Firebase : ${projectId}`);
console.log(`Utilisateur     : ${uid}`);
console.log(`Chemin          : users/${uid}/data/{clé}`);
console.log(`Clés attendues  : ${keys.length}`);
console.log("");

const base = `https://firestore.googleapis.com/v1/projects/${projectId}/databases/(default)/documents`;

// 1) Le projet répond-il, et les règles laissent-elles lire ?
//    On sonde un VRAI document de données : les règles Firestore couvrent
//    users/{uid}/data/{key}, pas forcément le document parent users/{uid}.
//    Sonder le parent donnait un 403 trompeur.
const probe = await fetch(`${base}/users/${uid}/data/${keys[0]}?key=${apiKey}`);
if ([400, 401, 403].includes(probe.status)) {
  const body = await probe.json().catch(() => ({}));
  const msg = body?.error?.message || probe.statusText;
  console.error(`✗ L'API Firestore refuse la requête (HTTP ${probe.status}) : ${msg}`);
  if (/API key not valid/i.test(msg)) {
    console.error("  → La clé API ne correspond pas à ce projet, ou le projet n'existe plus.");
  } else if (/permission/i.test(msg)) {
    console.error("  → Le projet répond mais les règles Firestore bloquent la lecture.");
    console.error("    Console Firebase → Firestore → Règles → autoriser users/" + uid + "/data/{key}.");
  }
  process.exit(1);
}
if (!probe.ok && probe.status !== 404) {
  console.error(`✗ Réponse inattendue : HTTP ${probe.status}`);
  process.exit(1);
}
console.log("✓ L'API Firestore répond et autorise la lecture.");
console.log("");

// 2) Chaque document de données
let found = 0;
let total = 0;
const rows = [];
for (const key of keys) {
  const res = await fetch(`${base}/users/${uid}/data/${key}?key=${apiKey}`);
  if (res.status === 404) {
    rows.push([key, "—", "absent"]);
    continue;
  }
  if (!res.ok) {
    rows.push([key, "—", `HTTP ${res.status}`]);
    continue;
  }
  const doc = await res.json();
  const size = JSON.stringify(doc.fields ?? {}).length;
  total += size;
  found++;
  const when = doc.updateTime ? doc.updateTime.slice(0, 16).replace("T", " ") : "?";
  rows.push([key, `${size} o`, when]);
}

const w = Math.max(...rows.map((r) => r[0].length));
for (const [k, size, when] of rows) {
  console.log(`  ${k.padEnd(w)}  ${String(size).padStart(9)}  ${when}`);
}
console.log("");
console.log(`${found}/${keys.length} documents présents, ${total} octets de données au total.`);
if (found === 0) {
  console.log("Aucune donnée : soit la base est vide, soit les règles masquent tout.");
}
