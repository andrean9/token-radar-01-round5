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
// Determinisme: tidak ada jam acak / Math.random() di output.
// Date.now() hanya dipakai untuk mencetak waktu ke console (bukan
// ke JSON) — output JSON tetap byte-identik antar run. Output JSON
// ditulis dengan kunci berurutan tetap, jadi dua run atas snapshot
// yang sama menghasilkan byte yang identik.

import { createHash } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  buildLedger,
  loadSnapshot,
  reconcile,
  type Ledger,
  type Snapshot,
} from "./lib/cohort.ts";
import {
  buildModelInputs,
  fitModel,
  median,
  type ModelInputs,
  type ModelResult,
} from "./lib/model.ts";
import {
  simulateFarm,
  type FarmResult,
} from "./lib/farm.ts";
import {
  buildBoard,
  buildDashboardData,
  sha256Hex,
  type BoardBuild,
  type DashboardData,
} from "./lib/board.ts";
import { buildEvidence } from "./lib/evidence.ts";
import { buildDossier } from "./vendor/makefun-board.ts";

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

function printModelSummary(result: ModelResult): void {
  const r = result.ridge;
  const h = result.hazard;
  const b = result.bootstrap;
  console.log("token-radar-01 round 5 — Langkah 2: Two-Stage Model + Nested CV");
  console.log(`priced comps : ${r.nComps} (fit ${r.nFit} pasca-outlier: ${r.outlierRemoved.join(", ") || "tidak ada"})`);
  console.log(`ridge lambda : ${r.lambda} | slope lnTvl ${r.coefficients["lnTvl"].toFixed(4)} | intercept ${r.coefficients["intercept"].toFixed(4)}`);
  console.log(`ridge R2     : ${r.rSquared.toFixed(3)} | RMSE ${r.rmse.toFixed(3)} | LOO(hat) ${r.looRmseHat.toFixed(3)} | LOO(luar) ${r.outerLooRmse.toFixed(3)} | WF ${r.wfRmse.toFixed(3)} | holdout ${r.holdoutRmse.toFixed(3)} (tanpa rain ${r.holdoutRmseExclRain.toFixed(3)})`);
  console.log(`ridge placebo: R2 ${r.placeboRSquaredMean.toFixed(3)}±${r.placeboRSquaredSd.toFixed(3)} | LOO ${r.placeboLooRmseMean.toFixed(3)}±${r.placeboLooRmseSd.toFixed(3)}`);
  console.log(`ridge ablation (LOO): full ${r.ablation["full"].toFixed(3)} | tanpa lnTvl ${r.ablation["no_lnTvl"].toFixed(3)} | tanpa kategori ${r.ablation["no_category"].toFixed(3)} | intercept saja ${r.ablation["intercept_only"].toFixed(3)} | baseline ${r.baselineLooRmse.toFixed(3)}`);
  console.log(`ridge sens sub-$1M: n=${r.sensitivitySub1M.nFit} | slope ${r.sensitivitySub1M.slope.toFixed(4)} | intercept ${r.sensitivitySub1M.intercept.toFixed(4)} | LOO ${r.sensitivitySub1M.looRmseHat.toFixed(3)} | R2 ${r.sensitivitySub1M.rSquared.toFixed(3)}`);
  console.log(`hazard beta  : lnTvl ${h.beta["lnTvl"].toFixed(4)} | chg7dW ${h.beta["chg7dW"].toFixed(4)} | lnChains ${h.beta["lnChains"].toFixed(4)} | alpha [${h.alpha.map((a) => a.toFixed(3)).join(", ")}]`);
  console.log(`hazard betaSD : lnTvl ${b.betaSd["lnTvl"].toFixed(4)} | chg7dW ${b.betaSd["chg7dW"].toFixed(4)} | lnChains ${b.betaSd["lnChains"].toFixed(4)} | alphaSD [${b.alphaSd.map((a) => a.toFixed(3)).join(", ")}]`);
  console.log(`hazard fit  : logLik ${h.logLik.toFixed(1)} | iter ${h.iterations} | |grad| ${h.gradNorm.toExponential(2)} | converged ${h.converged}`);
  console.log(`hazard Brier: in-sample ${h.brierInSample.toFixed(4)} | LOO ${h.looBrier.toFixed(4)} | WF ${h.wfBrier.toFixed(4)} | holdout ${h.holdoutBrier.toFixed(4)} (n=${h.holdoutN}, pos=${h.holdoutPositives}) | baseline ${h.baselineBrier.toFixed(4)} | base-rate ${h.baseRateBrier.toFixed(4)}`);
  console.log(`hazard AUC  : in-sample ${h.aucInSample.toFixed(3)} | LOO ${h.looAuc.toFixed(3)} | WF ${h.wfAuc.toFixed(3)} | holdout ${h.holdoutAuc.toFixed(3)} | baseline ${h.baselineAuc.toFixed(3)}`);
  console.log(`hazard placebo: AUC ${h.placeboAucMean.toFixed(3)}±${h.placeboAucSd.toFixed(3)} | Brier ${h.placeboBrierMean.toFixed(4)}±${h.placeboBrierSd.toFixed(4)}`);
  console.log(`hazard ablation (5-fold Brier): full ${h.ablationBrier["full"].toFixed(4)} | tanpa lnTvl ${h.ablationBrier["no_lnTvl"].toFixed(4)} | tanpa chg7dW ${h.ablationBrier["no_chg7dW"].toFixed(4)} | tanpa lnChains ${h.ablationBrier["no_lnChains"].toFixed(4)} | intercept saja ${h.ablationBrier["intercept_only"].toFixed(4)}`);
  console.log(`hazard sens null-age: n=${h.sensitivityNullAge.nFit} | beta lnTvl ${h.sensitivityNullAge.beta["lnTvl"].toFixed(4)} | chg7dW ${h.sensitivityNullAge.beta["chg7dW"].toFixed(4)} | lnChains ${h.sensitivityNullAge.beta["lnChains"].toFixed(4)} | logLik ${h.sensitivityNullAge.logLik.toFixed(1)}`);
  console.log(`bootstrap B=${b.b} : median lebar P10-P90 $${b.medianP10P90Width.toFixed(0)} | sd joint $${b.medianJointSd.toFixed(0)} | sd val $${b.medianValSd.toFixed(0)} | sd haz $${b.medianHazSd.toFixed(0)} | upper-bound ok ${(b.upperBoundSatisfiedFrac * 100).toFixed(0)}% | slope sd ${b.slopeSd.toFixed(4)}`);
  console.log(`off-list vs watchlist: mean p12 ${result.offListVsWatchlist.meanP12OffList.toFixed(3)} vs ${result.offListVsWatchlist.meanP12Watchlist.toFixed(3)} | mean implied $${result.offListVsWatchlist.meanImpliedOffList.toFixed(0)} vs $${result.offListVsWatchlist.meanImpliedWatchlist.toFixed(0)}`);
}

function printFarmSummary(result: FarmResult): void {
  const c = result.verdictCounts;
  const d = result.params.dilution;
  console.log("token-radar-01 round 5 — Langkah 3: Realism-Adjusted Farming Simulator");
  console.log(`deposit    : $${result.params.depositUsd.toLocaleString("en-US")} | drop share base ${(result.params.dropShareBase * 100).toFixed(1)}% (skenario ${(result.params.dropShares.map((s) => (s * 100).toFixed(1)).join("/") )}%) | horizon ${result.params.horizonWeeks} minggu`);
  console.log(`dilusi     : μ=${d.mu.toFixed(3)} σ²=${d.variance.toFixed(4)} | E[1/(1+Δ)] eksak ${d.exactFactor.toFixed(3)} | Taylor ${d.taylorFactor.toFixed(3)} | skenario Δ ${d.scenarios.map((s) => `${(s.delta * 100).toFixed(0)}% (p=${s.prob}, f=${s.factor.toFixed(2)})`).join(", ")}`);
  console.log(`hurdle     : $${result.params.hurdleUsdPerHour}/jam | T-bill ${(result.params.tbillAnnual * 100).toFixed(0)}% (benchmark, bukan gate verdict) | base yield $0 (tidak ada di snapshot)`);
  console.log(`FarmRisk   : bobot equal ${result.params.farmRiskWeights.join("/")} | ambang < ${result.params.farmRiskThreshold} | FARM ${c.FARM} | MARGINAL ${c.MARGINAL} | SKIP ${c.SKIP}`);
  console.log(`agregat    : median net/jam odds $${result.aggregates.medianNetHourOddsUsd.toFixed(2)} | median net/jam launch $${result.aggregates.medianNetHourLaunchUsd.toFixed(2)} | FARM total return (vs T-bill) $${result.aggregates.farmTotalReturnSumUsd.toFixed(0)} | protokol yang mengalahkan T-bill (odds): ${result.aggregates.nBeatsTbillOdds}/198`);
  for (const x of result.sanitation.checks) {
    console.log(`  [${x.ok ? "OK " : "FAIL"}] ${x.label} (${x.detail})`);
  }
  console.log(`sanitasi: ${result.sanitation.ok ? "PASS" : "FAIL"}`);
  if (!result.sanitation.ok) {
    throw new Error("gerbang sanitasi Langkah 3 FAILED — build berhenti, jangan lanjut ke Langkah 4");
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

  // Langkah 2 — Two-Stage Model + Nested CV.
  // (Waktu diukur di sini, BUKAN di model.json — wall-clock tidak
  // deterministik dan akan merusak byte-identik.)
  const tModel0 = Date.now();
  const inputs = buildModelInputs(snapshot, ledger);
  const result = fitModel(inputs, sha256);
  const modelMs = Date.now() - tModel0;
  printModelSummary(result);
  console.log(`waktu Langkah 2 (fit + validasi + bootstrap): ${modelMs} ms`);
  writeFileSync(join(args.output, "model.json"), stableJson(result), "utf8");
  console.log(`wrote ${join(args.output, "model.json")}`);

  // Langkah 3 — Farming Simulator.
  const tFarm0 = Date.now();
  // SHA-256 dari ISI FILE model.json persis (stableJson + newline),
  // supaya provenance farm.json cocok dengan file yang ditulis.
  const modelSha256 = createHash("sha256").update(stableJson(result), "utf8").digest("hex");
  const farm = simulateFarm(snapshot, result, ledger, modelSha256);
  printFarmSummary(farm);
  console.log(`waktu Langkah 3: ${Date.now() - tFarm0} ms`);
  writeFileSync(join(args.output, "farm.json"), stableJson(farm), "utf8");
  console.log(`wrote ${join(args.output, "farm.json")}`);

  // Langkah 4 — Glass-Box UI + dossier evidence-first.
  runStep4(args, snapshot, ledger, result, farm, inputs);
}

/**
 * Langkah 4 — bangun board.json + dashboard + dossier.json.
 * Urutan penting: board.json ditulis dulu, lalu dashboard/ (dengan
 * data.js + 00-evidence.md), lalu screenshots/ disalin, baru
 * buildDossier membaca output dir dan menulis dossier.json.
 * Tidak ada jam/timestamp di output — dua run byte-identik.
 */
function runStep4(
  args: Args,
  snapshot: Snapshot,
  ledger: Ledger,
  result: ModelResult,
  farm: FarmResult,
  inputs: ModelInputs,
): void {
  const t0 = Date.now();
  const built = buildBoard(snapshot, ledger, result, farm);
  // Median chg7dW yang SAMA dengan yang dipakai fitModel untuk prediksi
  // (median atas hazardRows non-null) — dipakai untuk imputasi 2 baris
  // null di data.js, supaya mirror hazard di browser cocok dengan server.
  const medianChg7dW = median(
    inputs.hazardRows.filter((r) => r.chg7dW !== null).map((r) => r.chg7dW as number),
  );
  const data = buildDashboardData(snapshot, ledger, result, farm, built, inputs.preToken, medianChg7dW);
  const snapshotBytes = statSync(args.input).size;
  const evidence = buildEvidence(snapshot, ledger, result, farm, built, data, snapshotBytes);

  writeFileSync(join(args.output, "board.json"), stableJson(built.board), "utf8");
  console.log(`wrote ${join(args.output, "board.json")}`);

  // dashboard/ — disalin dari repo (relatif terhadap lokasi main.ts),
  // data.js + 00-evidence.md ditulis dari angka terhitung.
  const repoRoot = dirname(fileURLToPath(import.meta.url));
  const dashOut = join(args.output, "dashboard");
  mkdirSync(dashOut, { recursive: true });
  for (const name of ["index.html", "app.css", "app.js"]) {
    copyFileSync(join(repoRoot, "dashboard", name), join(dashOut, name));
  }
  // data.js pretty-print (indent 1): satu baris per nilai, supaya
  // buildDossier yang memotong pada baris utuh terakhir tetap membaca
  // kepala data.js (meta, KPI, model, slug, baris board teratas) sebelum
  // cap 65.536 byte — JSON satu baris 407 KB tidak terbaca sama sekali.
  writeFileSync(join(dashOut, "data.js"), `window.RADAR = ${JSON.stringify(data, null, 1)};\n`, "utf8");
  writeFileSync(join(dashOut, "00-evidence.md"), evidence, "utf8");
  console.log(`wrote ${dashOut} (index.html, app.css, app.js, data.js, 00-evidence.md)`);

  // screenshots/ — disalin dari repo bila sudah ada (run pertama:
  // kosong; ambil screenshot, lalu jalankan ulang).
  const shotsOut = join(args.output, "screenshots");
  mkdirSync(shotsOut, { recursive: true });
  const shotsRepo = join(repoRoot, "screenshots");
  let shotNames: Array<string> = [];
  if (existsSync(shotsRepo)) {
    shotNames = readdirSync(shotsRepo)
      .filter((n) => /\.(png|jpe?g)$/i.test(n))
      .sort();
    for (const n of shotNames) copyFileSync(join(shotsRepo, n), join(shotsOut, n));
  }
  console.log(
    `screenshots: ${shotNames.length} disalin (${shotNames.join(", ") || "belum ada — ambil screenshot lalu jalankan ulang"})`,
  );

  // dossier.json — vendor buildDossier membaca dashboard/ + screenshots/.
  // buildDossier WAJIB minimal 1 screenshot (cover). Bila belum ada,
  // dossier ditunda: ambil screenshot dari output/dashboard, simpan ke
  // repo screenshots/, lalu jalankan ulang — run ke-2 membangun dossier.
  let dossierBytes: Uint8Array | null = null;
  if (shotNames.length === 0) {
    console.log("dossier.json DITUNDA: belum ada screenshot (buildDossier butuh minimal 1 cover).");
    console.log("  Ambil screenshot dari output/dashboard, simpan ke repo screenshots/, jalankan ulang.");
  } else {
    dossierBytes = buildDossier(args.output, {
      text_max_bytes: 65536,
      screenshots: { max: 4, max_bytes: 524288 },
      dashboard: { max_files: 400, max_bytes: 4194304 },
    });
    writeFileSync(join(args.output, "dossier.json"), dossierBytes);
    console.log(`wrote ${join(args.output, "dossier.json")} (${dossierBytes.length} byte)`);
  }
  console.log(`waktu Langkah 4: ${Date.now() - t0} ms`);

  verifyStep4(args, built, data, dossierBytes);
}

/** Cari teks dossier di dalam dossier.json (bentuk vendor: objek JSON). */
function findDossierText(value: unknown): string | null {
  if (typeof value === "string" && value.includes("WATCHLIST COVERED")) return value;
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = findDossierText(item);
      if (found !== null) return found;
    }
  } else if (value !== null && typeof value === "object") {
    for (const v of Object.values(value as Record<string, unknown>)) {
      const found = findDossierText(v);
      if (found !== null) return found;
    }
  }
  return null;
}

/** Gerbang verifikasi Langkah 4 — throw bila ada yang gagal.
 *  Bila dossierBytes null (belum ada screenshot), bagian dossier dilewati
 *  dan dicatat sebagai DITUNDA, bukan PASS. */
function verifyStep4(
  args: Args,
  built: BoardBuild,
  data: DashboardData,
  dossierBytes: Uint8Array | null,
): void {
  const failures: Array<string> = [];
  const check = (cond: boolean, label: string): void => {
    console.log(`  [${cond ? "OK " : "FAIL"}] ${label}`);
    if (!cond) failures.push(label);
  };
  console.log("token-radar-01 round 5 — Langkah 4: verifikasi");

  // 1. board.json — round-trip dari disk.
  const boardPath = join(args.output, "board.json");
  const boardBytes = readFileSync(boardPath);
  const boardOnDisk = JSON.parse(boardBytes.toString("utf8")) as { rows: Array<{ slug: string; implied_value_usd: number }> };
  check(boardOnDisk.rows.length === 198, `board.json 198 baris (dapat ${boardOnDisk.rows.length})`);
  check(
    sha256Hex(boardBytes.toString("utf8")) === built.boardSha256,
    `checksum board.json di disk = ${built.boardChecksum8}`,
  );
  check(built.recomputed === 198, `recompute 198/198 dari condMcap x pLife`);
  check(
    data.board.every((row, i) => row[0] === boardOnDisk.rows[i]!.slug && row[3] === boardOnDisk.rows[i]!.implied_value_usd),
    `data.js board 198/198 cocok dengan board.json (slug + implied value)`,
  );

  // 2. dossier.json — ukuran + posisi byte bukti kunci dalam teks yang dibaca juri.
  //    Bila belum ada screenshot, dossier DITUNDA (bukan PASS).
  if (dossierBytes === null) {
    console.log("  [SKIP] dossier.json DITUNDA — belum ada screenshot (bukan PASS)");
  } else {
    const dossierSize = dossierBytes.length;
    check(dossierSize <= 1_572_864, `dossier.json ${dossierSize} byte <= 1.5 MiB (batas kit)`);
    const dossierJson = JSON.parse(new TextDecoder().decode(dossierBytes)) as unknown;
    console.log(`  kunci dossier.json: ${Object.keys(dossierJson as Record<string, unknown>).join(", ")}`);
    const text = findDossierText(dossierJson);
    if (text === null) {
      check(false, "teks dossier ditemukan di dossier.json");
    } else {
      const textBytes = Buffer.byteLength(text, "utf8");
      console.log(`  teks dossier: ${textBytes} byte (cap baca juri 65.536)`);
      const markers = [
        "WATCHLIST COVERED",
        "PROTOCOL ACCOUNTING",
        "INTEGRITY",
        "SIX MEASURED CARDS",
        "VALUE MODEL",
        "TOKEN ODDS",
        "FARM PLAN",
        "LIMITATIONS",
      ];
      let lastByte = 0;
      for (const marker of markers) {
        const idx = text.indexOf(marker);
        const bytePos = idx < 0 ? -1 : Buffer.byteLength(text.slice(0, idx), "utf8");
        console.log(`  bukti "${marker}": ${bytePos < 0 ? "TIDAK ADA" : "byte " + bytePos}`);
        if (bytePos < 0) failures.push(`marker hilang: ${marker}`);
        else lastByte = Math.max(lastByte, bytePos);
      }
      check(lastByte > 0 && lastByte < 65536, `bukti kunci terakhir di byte ${lastByte} (< 65.536)`);
      const dataJsHead = text.indexOf("data.js");
      console.log(`  data.js mulai dibaca di byte ${dataJsHead < 0 ? "?" : Buffer.byteLength(text.slice(0, dataJsHead), "utf8")} (kepala board pertama)`);
    }
  }

  // 3. Dashboard — tanpa alamat jaringan, dalam batas ukuran.
  const dashFiles = ["index.html", "app.css", "app.js", "data.js", "00-evidence.md"];
  let dashBytes = 0;
  for (const name of dashFiles) {
    const content = readFileSync(join(args.output, "dashboard", name), "utf8");
    dashBytes += Buffer.byteLength(content, "utf8");
    check(!/(https?:\/\/|www\.|:\/\/)/i.test(content), `${name}: tanpa alamat jaringan`);
  }
  check(dashBytes <= 4_194_304, `dashboard total ${dashBytes} byte <= 4 MiB (${dashFiles.length} file <= 400)`);

  // 4. Screenshot — jumlah + ukuran.
  const shotDir = join(args.output, "screenshots");
  const shots = existsSync(shotDir)
    ? readdirSync(shotDir).filter((n) => /\.(png|jpe?g)$/i.test(n)).sort()
    : [];
  check(shots.length <= 4, `screenshot ${shots.length} <= 4`);
  for (const n of shots) {
    const size = statSync(join(shotDir, n)).size;
    check(size <= 524288, `screenshot ${n} ${size} byte <= 512 KiB`);
  }

  console.log(`verifikasi Langkah 4: ${failures.length === 0 ? "PASS" : "FAIL"}`);
  if (failures.length > 0) {
    throw new Error(`verifikasi Langkah 4 FAILED: ${failures.join("; ")}`);
  }
}

main();
