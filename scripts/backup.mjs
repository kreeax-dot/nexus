#!/usr/bin/env node
/**
 * Sauvegarde locale des données Firestore.
 *
 * Lecture seule : ne modifie RIEN dans la base. Écrit un fichier JSON
 * horodaté dans backups/ (dossier ignoré par git).
 *
 *   node scripts/backup.mjs
 *
 * Pour restaurer, il faudra un script d'écriture dédié — volontairement
 * absent pour qu'une restauration ne puisse jamais partir toute seule.
 */
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const src = readFileSync(join(root, "src", "App.jsx"), "utf8");

const pick = (n) => (src.match(new RegExp(`${n}:\\s*"([^"]+)"`)) || [])[1];
const apiKey = pick("apiKey");
const projectId = pick("projectId");
const uid = (src.match(/const UID\s*=\s*"([^"]+)"/) || [])[1];
const keys = [
  ...(src.match(/const DATA_KEYS\s*=\s*\[([\s\S]*?)\]/) || [, ""])[1].matchAll(/"([^"]+)"/g),
].map((m) => m[1]);

if (!apiKey || !projectId || !uid || !keys.length) {
  console.error("✗ Config Firebase illisible dans src/App.jsx");
  process.exit(1);
}

const base = `https://firestore.googleapis.com/v1/projects/${projectId}/databases/(default)/documents`;
const out = { savedAt: new Date().toISOString(), projectId, uid, documents: {} };

let ok = 0;
for (const key of keys) {
  const res = await fetch(`${base}/users/${uid}/data/${key}?key=${apiKey}`);
  if (res.status === 404) {
    console.log(`  ${key.padEnd(18)} absent`);
    continue;
  }
  if (!res.ok) {
    console.error(`✗ ${key} : HTTP ${res.status} — sauvegarde interrompue`);
    process.exit(1);
  }
  const doc = await res.json();
  out.documents[key] = doc;
  ok++;
  console.log(`  ${key.padEnd(18)} ✓`);
}

mkdirSync(join(root, "backups"), { recursive: true });
const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, "-");
const file = join(root, "backups", `nexus-${stamp}.json`);
writeFileSync(file, JSON.stringify(out, null, 2));

const kb = Math.round(JSON.stringify(out).length / 1024);
console.log(`\n${ok} documents sauvegardés (${kb} Ko) dans backups/nexus-${stamp}.json`);
