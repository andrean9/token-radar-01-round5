// main.ts — token-radar-01 round 5 (entrypoint, Node 22, stdlib only).
//
// Pipeline 7 langkah (ROUND5-SPEC.md). Kerangka Langkah 1: memuat
// snapshot yang disegel, membangun ledger 758 MECE, merekonsiliasi,
// dan menulis ledger.json ke output dir. Langkah 2 (model dua tahap),
// Langkah 3 (farming simulator), dan Langkah 4 (Glass-Box UI +
// dossier) menyusul dan menyambung di titik yang ditandai di bawah.
//
// Pemakaian:
//   node main.ts --input <snapshot.json> --output <dir>
//   MAKEFUN_OUTPUT_DIR=<dir> node main.ts --input <snapshot.json>
// Default input: /input/snapshot.json (path sandbox).
// Default output: $MAKEFUN_OUTPUT_DIR, bila tidak ada `out`.
//
// Determinisme: tidak ada jam acak / Date.now() / Math.random().
// Output JSON ditulis dengan kunci berurutan tetap, jadi dua run
// atas snapshot yang sama menghasilkan byte yang identik.

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  buildLedger,
  loadSnapshot,
  reconcile,
  type Ledger,
} from "./lib/cohort.ts";

interface Args {
  input: string;
  output: string;
}

function parseArgs(argv: string[]): Args {
  let input = "/input/snapshot.json";
  let output = process.env.MAKEFUN_OUTPUT_DIR ?? "out";
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--input" && i + 1 < argv.length) input = argv[++i];
    else if (argv[i] === "--output" && i + 1 < argv.length) output = argv[++i];
  }
  return { input, output };
}

/** JSON deterministik: kunci objek dalam urutan penulisan yang tetap. */
function stableJson(value: unknown): string {
  return JSON.stringify(value, null, 2) + "\n";
}

function printReconciliation(ledger: Ledger): void {
  const rec = reconcile(ledger);
  const c = ledger.counts;
  console.log("token-radar-01 round 5 — Langkah 1: Cohort & Data Integrity");
  console.log(`snapshot : ${ledger.provenance.snapshotPath}`);
  console.log(`sha256   : ${ledger.provenance.snapshotSha256}`);
  console.log(`as_of    : ${ledger.provenance.asOf} (floor $${ledger.provenance.floorUsd.toLocaleString("en-US")})`);
  console.log("ledger   :");
  console.log(`  total        ${c.total}`);
  console.log(`  no-token     ${c.noToken}  (= ${c.cleanPreToken} clean + ${c.SET_ASIDE} set-aside)`);
  console.log(`  has-token    ${c.hasToken}  (= ${c.LIVE_TOKEN} clean + ${c.LIVE_EXCLUDED} excluded)`);
  console.log(`  clean pre    ${c.cleanPreToken}  (= ${c.WATCHLIST} watchlist + ${c.EARLY} early + ${c.OFF_LIST} off-list)`);
  console.log(`  universe     ${c.modelUniverse}  (198 + 244, Langkah 2)`);
  console.log(`  priced comps ${c.pricedCompEligible} eligible (mcap>0, clean, bertoken)`);
  console.log(`  mcap quirk   ${c.mcapQuirk} (mcap 0/-1, dibuang dari comps)`);
  console.log(`  listed null  ${c.listedAtNull}`);
  for (const e of rec.equations) {
    console.log(`  [${e.ok ? "OK " : "FAIL"}] ${e.label}: ${e.left} vs ${e.right}`);
  }
  for (const x of rec.crossChecks) {
    console.log(`  [${x.ok ? "OK " : "FAIL"}] ${x.label} (${x.detail})`);
  }
  console.log(`reconcile: ${rec.ok ? "PASS" : "FAIL"}`);
  if (!rec.ok) {
    throw new Error("ledger reconciliation FAILED — build berhenti");
  }
}

function main(): void {
  const args = parseArgs(process.argv.slice(2));

  // Langkah 1 — Cohort & Data Integrity Engine.
  const { snapshot, sha256 } = loadSnapshot(args.input);
  const ledger = buildLedger(snapshot, sha256, args.input);
  printReconciliation(ledger);

  mkdirSync(args.output, { recursive: true });
  writeFileSync(join(args.output, "ledger.json"), stableJson(ledger), "utf8");
  console.log(`wrote ${join(args.output, "ledger.json")}`);

  // Langkah 2 — Two-Stage Model + Nested CV (menyusul).
  // Langkah 3 — Farming Simulator (menyusul).
  // Langkah 4 — Glass-Box UI + dossier (menyusul).
}

main();
