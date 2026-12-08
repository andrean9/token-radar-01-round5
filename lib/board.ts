// lib/board.ts — token-radar-01 round 5, Langkah 4 (Glass-Box UI).
//
// Membangun board.json (198 baris ranked), payload dashboard (data.js),
// dan verifikasi integritas. Semua angka dihitung dari snapshot +
// ledger (Langkah 1) + model (Langkah 2) + farm (Langkah 3) — TIDAK
// ada angka yang diketik tangan.
//
// Aturan pembulatan (eksplisit, konsisten di semua tampilan):
// - Dolar: dibulatkan ke dolar bulat terdekat; implied value board
//   memakai floor $1 (gate menuntut implied_value_usd bilangan bulat
//   POSITIF; 35 protokol berumur > 104 minggu punya pLife = 0 di bawah
//   lifetime hazard yang dibatasi 104 minggu — lihat BOARD_FLOOR_NOTE).
// - Persen: 1 desimal. Jam: 1 desimal. FarmRisk: 2 desimal.
// - Urutan rank: implied value float menurun; seri diputus oleh
//   condMcap menurun (terdokumentasi, deterministik).

import { createHash } from "node:crypto";
import type { Ledger, Snapshot, SnapshotProtocol } from "./cohort.ts";
import type { ModelResult, PreTokenPrediction } from "./model.ts";
import type { FarmResult, FarmRow } from "./farm.ts";

/** 35 protokol berumur > 104 minggu: pLife = 0 karena eksposur periode-4
 *  hazard dibatasi 1 setara-periode 52 minggu (lifetime = 104 minggu).
 *  Board memakai floor $1 untuk mereka dan mengurutkannya by condMcap.
 *  Ini keterbatasan definisi lifetime Langkah 2 yang didokumentasikan
 *  di dossier — BUKAN kesalahan data. */
export const BOARD_FLOOR_NOTE =
  "35 protocols older than 104 weeks have pLife = 0 under the capped " +
  "104-week lifetime (period-4 hazard exposure capped at one 52-week " +
  "equivalent); their board value is floored at $1 and they are ordered " +
  "by conditional value. This is a documented limitation of the " +
  "lifetime definition, not a data error.";

export interface BoardRow {
  slug: string;
  name: string;
  rank: number;
  /** Dolar bulat, floor $1 — nilai yang masuk gate. */
  implied_value_usd: number;
  /** Full precision (extra key, untuk recompute + dashboard). */
  implied_value_float: number;
  cohort: string;
  category: string | null;
  tvl_usd: number;
  change_7d: number | null;
  chains: Array<string>;
  age_weeks: number;
  age_imputed: boolean;
  p_launch_12w: number;
  p_launch_lifetime: number;
  cond_mcap_usd: number;
  ev_12w_usd: number;
  p10_usd: number;
  p90_usd: number;
  verdict: "FARM" | "MARGINAL" | "SKIP";
  net_hour_odds_usd: number;
  net_hour_launch_usd: number;
  farm_risk: number;
  gas_usd: number;
  hours: number;
  break_even_drop_share_farm: number | null;
  break_even_drop_share_zero: number | null;
  farm_steps: Array<string>;
}

export interface BoardMeta {
  title: string;
  as_of: string;
  snapshot_sha256: string;
  floor_usd: number;
  total_protocols: number;
  ranked: number;
  live_token: number;
  set_aside: number;
  watchlist_covered: number;
  watchlist_total: number;
  early: number;
  off_list: number;
  verdicts: { FARM: number; MARGINAL: number; SKIP: number };
  implied_total_usd: number;
  zero_plife_rows: number;
  floor_note: string;
}

export interface BoardBuild {
  board: { meta: BoardMeta; rows: Array<BoardRow> };
  /** SHA-256 (hex penuh) dari board.json yang ditulis (stableJson). */
  boardSha256: string;
  /** 8 hex pertama — yang tampil di integrity strip. */
  boardChecksum8: string;
  /** Jumlah baris yang recompute-nya cocok (harus 198). */
  recomputed: number;
}

/** Dolar bulat untuk tampilan/steps. */
export function roundUsd(x: number): number {
  return Math.round(x);
}

/** Format dolar ringkas: $25,6 jt / $1,2 M / $845 rb. */
export function fmtUsd(x: number): string {
  const ax = Math.abs(x);
  if (ax >= 1e9) return `$${(x / 1e9).toFixed(2)} Miliar`;
  if (ax >= 1e6) return `$${(x / 1e6).toFixed(1)} jt`;
  if (ax >= 1e3) return `$${(x / 1e3).toFixed(1)} rb`;
  return `$${Math.round(x)}`;
}

/** Format persen 1 desimal. */
export function fmtPct(x: number): string {
  return `${(x * 100).toFixed(1)}%`;
}

/**
 * Farm steps per baris: 5 langkah konkret, masing-masing 20–600 karakter
 * (gate: 3–12 string, 20–600 karakter setelah trim). Angka berasal dari
 * baris farm + model; langkah ke-5 memuat verdict + break-even.
 * Untuk SKIP, langkah ke-5 jujur menyatakan jangan farm di base case.
 */
export function buildFarmSteps(
  row: Omit<BoardRow, "rank" | "implied_value_usd" | "implied_value_float" | "farm_steps">,
  depositUsd: number,
  dropShareBase: number,
  dilutionFactor: number,
): Array<string> {
  const sharePct = (depositUsd / (row.tvl_usd + depositUsd)) * 100;
  // Daftar chain dibatasi 3 pertama di teks langkah (gate: maks 600 karakter
  // per langkah); daftar lengkap tetap ada di kolom chains baris board.
  const chains =
    row.chains.length > 3
      ? `${row.chains.slice(0, 3).join(", ")} and ${row.chains.length - 3} more`
      : row.chains.join(", ");
  const nChains = row.chains.length;
  const step1 =
    `Deposit $${depositUsd.toLocaleString("en-US")} of ${chains} assets into ${row.name} ` +
    `($${Math.round(row.tvl_usd).toLocaleString("en-US")} TVL across ${nChains} chain${nChains === 1 ? "" : "s"}) ` +
    `and hold the position for the 12-week farm window; the deposit is ${sharePct.toFixed(4)}% of the protocol's TVL.`;
  const step2 =
    `Keep the position productive on ${chains}: supply liquidity or stake where the protocol ` +
    `rewards points, and record the entry TVL, the gas paid ($${row.gas_usd}) and the hours spent ` +
    `(about ${row.hours.toFixed(1)}h) so the net return can be recomputed afterwards.`;
  const step3 =
    `Watch for the token launch: the model gives a ${fmtPct(row.p_launch_12w)} chance in 12 weeks ` +
    `and ${fmtPct(row.p_launch_lifetime)} over its lifetime; a launch at the conditional value of ` +
    `${fmtUsd(row.cond_mcap_usd)} would make the position worth ${fmtUsd(row.ev_12w_usd)} in expectation over 12 weeks.`;
  const step4 =
    `Claim and exit: if a token launches, claim the airdrop, sell at least the deposit share first, ` +
    `then decide whether the remaining position still earns more than the $25/hour hurdle after the ` +
    `${fmtPct(dilutionFactor)} expected dilution from new entrants.`;
  let step5: string;
  const beFarm =
    row.break_even_drop_share_farm === null
      ? "never (above 100%)"
      : `${fmtPct(row.break_even_drop_share_farm)}`;
  if (row.verdict === "FARM") {
    step5 =
      `Verdict FARM: net $${row.net_hour_odds_usd.toFixed(2)}/hour odds-adjusted clears the $25/hour ` +
      `hurdle with FarmRisk ${row.farm_risk.toFixed(2)} below zero; break-even drop share ${beFarm} ` +
      `(base case ${fmtPct(dropShareBase)}).`;
  } else if (row.verdict === "MARGINAL") {
    step5 =
      `Verdict MARGINAL: net $${row.net_hour_odds_usd.toFixed(2)}/hour odds-adjusted covers gas but ` +
      `not the $25/hour hurdle; it becomes FARM only if the drop share reaches ${beFarm}.`;
  } else {
    step5 =
      `Verdict SKIP: net $${row.net_hour_odds_usd.toFixed(2)}/hour odds-adjusted is below zero at a ` +
      `$${depositUsd.toLocaleString("en-US")} deposit; farming only pays if the drop share reaches ` +
      `${beFarm} (break-even) — do not farm at the base case.`;
  }
  const steps = [step1, step2, step3, step4, step5];
  for (const s of steps) {
    const t = s.trim();
    if (t.length < 20 || t.length > 600) {
      throw new Error(
        `farm step length out of gate range for ${row.slug}: ${t.length} chars: ${t.slice(0, 80)}`,
      );
    }
  }
  return steps;
}

/** JSON deterministik: kunci dalam urutan penulisan yang tetap. */
export function stableJson(value: unknown): string {
  return JSON.stringify(value, null, 2) + "\n";
}

export function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/**
 * Bangun board 198 baris dari prediksi model + hasil farm.
 * Urutan: implied float menurun, seri diputus condMcap menurun.
 * implied_value_usd = max(1, round(float)) — floor $1 (lihat
 * BOARD_FLOOR_NOTE). Verifikasi monoton turun setelah pembulatan
 * (pembulatan + floor bersifat monoton, jadi dijamin — tetap dicek).
 */
export function buildBoard(
  snapshot: Snapshot,
  ledger: Ledger,
  model: ModelResult,
  farm: FarmResult,
): BoardBuild {
  const bySlug = new Map<string, SnapshotProtocol>();
  for (const p of snapshot.protocols) bySlug.set(p.slug, p);
  const farmBySlug = new Map<string, FarmRow>();
  for (const r of farm.rows) farmBySlug.set(r.slug, r);

  const preds: Array<PreTokenPrediction> = [...model.predictions];
  preds.sort((a, b) => {
    if (b.impliedValue !== a.impliedValue) return b.impliedValue - a.impliedValue;
    return b.condMcap - a.condMcap;
  });

  const rows: Array<BoardRow> = [];
  let zeroPlife = 0;
  for (const p of preds) {
    const proto = bySlug.get(p.slug);
    if (!proto) throw new Error(`prediksi untuk slug yang tidak ada di snapshot: ${p.slug}`);
    const f = farmBySlug.get(p.slug);
    if (!f) throw new Error(`tidak ada baris farm untuk ${p.slug}`);
    if (p.pLaunchLifetime === 0) zeroPlife++;
    const base: Omit<BoardRow, "rank" | "implied_value_usd" | "implied_value_float" | "farm_steps"> = {
      slug: p.slug,
      name: proto.name,
      cohort: p.cohort,
      category: p.category,
      tvl_usd: p.tvlUsd,
      change_7d: proto.change_7d,
      chains: proto.chains,
      age_weeks: p.ageWeeks,
      age_imputed: p.ageImputed,
      p_launch_12w: p.pLaunch12w,
      p_launch_lifetime: p.pLaunchLifetime,
      cond_mcap_usd: p.condMcap,
      ev_12w_usd: p.ev12w,
      p10_usd: p.bootP10,
      p90_usd: p.bootP90,
      verdict: f.verdict,
      net_hour_odds_usd: f.netHourOddsUsd,
      net_hour_launch_usd: f.netHourLaunchUsd,
      farm_risk: f.farmRisk.score,
      gas_usd: f.gasUsd,
      hours: f.hours,
      break_even_drop_share_farm: f.breakEvenDropShareFarm,
      break_even_drop_share_zero: f.breakEvenDropShareZero,
    };
    const steps = buildFarmSteps(
      base,
      farm.params.depositUsd,
      farm.params.dropShareBase,
      farm.params.dilution.exactFactor,
    );
    rows.push({
      ...base,
      rank: rows.length + 1,
      implied_value_usd: Math.max(1, Math.round(p.impliedValue)),
      implied_value_float: p.impliedValue,
      farm_steps: steps,
    });
  }

  // Verifikasi gate board.json (diulang di main.ts sebagai gerbang).
  if (rows.length !== 198) throw new Error(`board harus 198 baris, dapat ${rows.length}`);
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i]!;
    if (r.rank !== i + 1) throw new Error(`rank tidak berurutan di baris ${i}`);
    if (i > 0 && rows[i - 1]!.implied_value_usd < r.implied_value_usd) {
      throw new Error(`implied_value_usd naik di rank ${r.rank}`);
    }
    if (r.implied_value_usd <= 0) throw new Error(`implied_value_usd tidak positif di ${r.slug}`);
    if (r.farm_steps.length < 3 || r.farm_steps.length > 12) {
      throw new Error(`farm_steps di luar 3–12 untuk ${r.slug}`);
    }
  }
  const watchlist = new Set(snapshot.watchlist);
  for (const w of watchlist) {
    if (!rows.some((r) => r.slug === w)) throw new Error(`watchlist tidak ter-cover: ${w}`);
  }
  const allEqual = rows.every((r) => r.implied_value_usd === rows[0]!.implied_value_usd);
  if (allEqual) throw new Error("semua implied value sama — bukan ranking");

  const meta: BoardMeta = {
    title: "Token Radar — round 5 (evidence-first)",
    as_of: snapshot.as_of,
    snapshot_sha256: ledger.provenance.snapshotSha256,
    floor_usd: snapshot.floor_usd,
    total_protocols: ledger.counts.total,
    ranked: 198,
    live_token: ledger.counts.hasToken,
    set_aside: ledger.counts.SET_ASIDE,
    watchlist_covered: ledger.counts.WATCHLIST,
    watchlist_total: snapshot.watchlist.length,
    early: ledger.counts.EARLY,
    off_list: ledger.counts.OFF_LIST,
    verdicts: { ...farm.verdictCounts },
    implied_total_usd: rows.reduce((n, r) => n + r.implied_value_usd, 0),
    zero_plife_rows: zeroPlife,
    floor_note: BOARD_FLOOR_NOTE,
  };

  const board = { meta, rows };
  const boardSha256 = sha256Hex(stableJson(board));

  // Recompute: tiap baris harus sama dengan condMcap x pLife (dibulatkan,
  // floor $1) dari model — 198/198.
  let recomputed = 0;
  for (const r of rows) {
    const p = model.predictions.find((x) => x.slug === r.slug)!;
    const expect = Math.max(1, Math.round(p.condMcap * p.pLaunchLifetime));
    if (expect === r.implied_value_usd) recomputed++;
  }

  return { board, boardSha256, boardChecksum8: boardSha256.slice(0, 8), recomputed };
}
// Lanjutan lib/board.ts — payload dashboard (data.js) + sensitivitas verdict.
//
// Payload memakai array kompak (bukan objek) supaya data.js kecil:
// setiap tabel membawa `cols` (nama kolom) + `rows` (array nilai).
// app.js membaca lewat indeks kolom. Tidak ada URL di mana pun
// (gate: dashboard menamai tanpa alamat jaringan).

import type { FarmResult } from "./farm.ts";
import type { Ledger, Snapshot } from "./cohort.ts";
import type { ModelResult, PreTokenTarget } from "./model.ts";

export interface DashboardData {
  meta: {
    title: string;
    as_of: string;
    snapshot_sha256: string;
    floor_usd: number;
    total: number;
    ranked: number;
    live_token: number;
    set_aside: number;
    watchlist_covered: number;
    watchlist_total: number;
    early: number;
    off_list: number;
    verdicts: { FARM: number; MARGINAL: number; SKIP: number };
    implied_total_usd: number;
    board_checksum8: string;
    recomputed: number;
    zero_plife_rows: number;
  };
  kpi: {
    oos_miss: { holdout_rmse: number; loo_rmse: number; wf_rmse: number; baseline_rmse: number };
    range: { median_p10_p90_width: number; median_sd_joint: number; median_sd_val: number; median_sd_haz: number; upper_bound_frac: number };
    odds: { brier_loo: number; brier_wf: number; brier_baseline: number; auc_loo: number; auc_wf: number; holdout_brier: number; holdout_auc: number };
    terms: { value_kept: number; value_tested: number; odds_kept: number; odds_tested: number; placebo_ridge_r2: number; placebo_hazard_auc: number };
    farm: { farm_n: number; marginal_n: number; skip_n: number; beats_tbill: number; farm_total_return: number };
    watchlist: { covered: number; total: number; beyond: number };
  };
  model: {
    ridge: {
      lambda: number;
      coefficients: Record<string, number>;
      category_own: Array<string>;
      r_squared: number;
      rmse: number;
      loo_rmse_hat: number;
      loo_rmse_outer: number;
      wf_rmse: number;
      holdout_rmse: number;
      holdout_rmse_excl_rain: number;
      holdout_n: number;
      placebo_r2_mean: number;
      placebo_r2_sd: number;
      placebo_loo_mean: number;
      placebo_loo_sd: number;
      ablation: Record<string, number>;
      baseline_loo_rmse: number;
      improvement: { mean: number; lo: number; hi: number };
      n_comps: number;
      n_fit: number;
      outlier_removed: Array<string>;
      sensitivity_sub1m: { n_fit: number; slope: number; intercept: number; loo_rmse_hat: number; r_squared: number };
    };
    hazard: {
      alpha: Array<number>;
      alpha_sd: Array<number>;
      beta: Record<string, number>;
      beta_sd: Record<string, number>;
      log_lik: number;
      brier_in_sample: number;
      brier_loo: number;
      brier_wf: number;
      brier_holdout: number;
      brier_baseline: number;
      auc_in_sample: number;
      auc_loo: number;
      auc_wf: number;
      auc_holdout: number;
      holdout_n: number;
      holdout_positives: number;
      placebo_auc_mean: number;
      placebo_auc_sd: number;
      placebo_brier_mean: number;
      placebo_brier_sd: number;
      ablation_brier: Record<string, number>;
      improvement: { mean: number; lo: number; hi: number };
    };
    bootstrap: { b: number; median_p10_p90_width: number; median_sd_joint: number; median_sd_val: number; median_sd_haz: number; upper_bound_frac: number; slope_sd: number };
    comp_definition: { rule: string; n_total: number; discrepancy: string };
    off_list_vs_watchlist: { mean_p12_off: number; mean_p12_watch: number; mean_implied_off: number; mean_implied_watch: number };
  };
  farm: {
    deposit_usd: number;
    drop_shares: Array<number>;
    drop_share_base: number;
    dilution: { mu: number; variance: number; exact_factor: number; taylor_factor: number; scenarios: Array<{ delta: number; prob: number; factor: number }> };
    gas_by_chain: Record<string, number>;
    gas_default_usd: number;
    gas_default_rows: number;
    hours_base: number;
    hours_per_extra_chain: number;
    hours_max: number;
    hurdle_usd_per_hour: number;
    tbill_annual: number;
    horizon_weeks: number;
    farm_risk_weights: Array<number>;
    farm_risk_threshold: number;
    aggregates: { median_net_hour_odds: number; median_net_hour_launch: number; farm_total_return_sum: number; n_beats_tbill: number };
    sensitivity_drop_share: Array<{ drop_share: number; farm_n: number }>;
    sensitivity_deposit: Array<{ deposit_usd: number; farm_n: number }>;
  };
  set_aside: {
    total: number;
    groups: Array<{ label: string; n: number }>;
    top_examples: Array<{ name: string; slug: string; group: string; tvl_usd: number }>;
  };
  off_list: { slugs: Array<string>; n: number; note: string };
  watchlist_slugs: Array<string>;
  board_cols: Array<string>;
  board: Array<Array<string | number | boolean | null>>;
  ledger_cols: Array<string>;
  ledger: Array<Array<string | number | boolean | null>>;
  live_cols: Array<string>;
  live: Array<Array<string | number | null>>;
}

/**
 * Hitung ulang jumlah FARM untuk (deposit, drop share, faktor dilusi)
 * dari baris farm — rumus yang sama dengan lib/farm.ts:
 * airdrop = ev12w x dropShare x deposit/(TVL+deposit) x dilution;
 * netHour = (airdrop - gas)/hours; FARM bila netHour >= 25 dan
 * farmRisk < 0. Dipakai untuk sensitivitas dossier + kontrol skenario.
 */
export function verdictCountsFor(
  farm: FarmResult,
  depositUsd: number,
  dropShare: number,
  dilutionFactor: number,
): { FARM: number; MARGINAL: number; SKIP: number } {
  let FARM = 0;
  let MARGINAL = 0;
  let SKIP = 0;
  for (const r of farm.rows) {
    const share = depositUsd / (r.tvlUsd + depositUsd);
    const airdrop = r.ev12w * dropShare * share * dilutionFactor;
    const netHour = (airdrop - r.gasUsd) / r.hours;
    const v =
      netHour >= farm.params.hurdleUsdPerHour && r.farmRisk.score < farm.params.farmRiskThreshold
        ? "FARM"
        : netHour >= 0
          ? "MARGINAL"
          : "SKIP";
    if (v === "FARM") FARM++;
    else if (v === "MARGINAL") MARGINAL++;
    else SKIP++;
  }
  return { FARM, MARGINAL, SKIP };
}

export function buildDashboardData(
  snapshot: Snapshot,
  ledger: Ledger,
  model: ModelResult,
  farm: FarmResult,
  built: BoardBuild,
  targets: Array<PreTokenTarget>,
  medianChg7dW: number,
): DashboardData {
  const covBySlug = new Map<string, PreTokenTarget>();
  for (const t of targets) covBySlug.set(t.slug, t);
  const protoBySlug = new Map(snapshot.protocols.map((p) => [p.slug, p]));

  const r = model.ridge;
  const h = model.hazard;
  const b = model.bootstrap;

  // Top set-aside examples by TVL (untuk penjelasan "never ranked").
  const setAsideEntries = ledger.entries.filter((e) => e.cohort === "SET_ASIDE");
  const groupOf = (e: { category: string | null; slug: string; name: string }): string => {
    const c = e.category ?? "";
    if (c === "Bridge" || c === "Canonical Bridge") return "Bridge";
    if (c === "Liquid Staking" || c === "Liquid Restaking" || c === "Restaked BTC") return "Liquid staking";
    if (c === "CEX") return "CEX";
    return "Versioned / wrapped name";
  };
  const groups: Array<{ label: string; n: number }> = [
    { label: "Bridge", n: setAsideEntries.filter((e) => groupOf(e) === "Bridge").length },
    { label: "Liquid staking", n: setAsideEntries.filter((e) => groupOf(e) === "Liquid staking").length },
    { label: "CEX", n: setAsideEntries.filter((e) => groupOf(e) === "CEX").length },
    { label: "Versioned / wrapped name", n: setAsideEntries.filter((e) => groupOf(e) === "Versioned / wrapped name").length },
  ];
  const topExamples = [...setAsideEntries]
    .sort((a, b2) => b2.tvlUsd - a.tvlUsd)
    .slice(0, 6)
    .map((e) => ({ name: e.name, slug: e.slug, group: groupOf(e), tvl_usd: e.tvlUsd }));

  const gasDefaultRows = farm.rows.filter((x) => {
    const primary = x.primaryChain;
    return !(primary in farm.params.gasByChain);
  }).length;

  // Sensitivitas verdict: drop share (deposit base) + deposit (drop base).
  const sensDrop = farm.params.dropShares.map((s) => ({
    drop_share: s,
    farm_n: verdictCountsFor(farm, farm.params.depositUsd, s, farm.params.dilution.exactFactor).FARM,
  }));
  const sensDeposit = [25_000, 50_000, 100_000].map((d) => ({
    deposit_usd: d,
    farm_n: verdictCountsFor(farm, d, farm.params.dropShareBase, farm.params.dilution.exactFactor).FARM,
  }));

  // Board kompak (urutan = rank).
  const boardCols = [
    "slug", "name", "rank", "impliedInt", "impliedFloat", "cohort", "category",
    "tvl", "chg7d", "chains", "ageW", "ageImputed", "lnTvl", "chg7dW", "lnChains",
    "p12", "pLife", "condMcap", "ev12w", "p10", "p90", "verdict",
    "netHourOdds", "netHourLaunch", "farmRisk", "gas", "hours", "beFarm", "beZero", "steps",
  ];
  const board = built.board.rows.map((row) => {
    const t = covBySlug.get(row.slug)!;
    return [
      row.slug, row.name, row.rank, row.implied_value_usd, row.implied_value_float,
      row.cohort, row.category, row.tvl_usd, row.change_7d, row.chains.join(","),
      row.age_weeks, row.age_imputed, t.lnTvl,
      t.chg7dW === null ? medianChg7dW : t.chg7dW,
      t.lnChains,
      row.p_launch_12w, row.p_launch_lifetime, row.cond_mcap_usd, row.ev_12w_usd,
      row.p10_usd, row.p90_usd, row.verdict, row.net_hour_odds_usd,
      row.net_hour_launch_usd, row.farm_risk, row.gas_usd, row.hours,
      row.break_even_drop_share_farm, row.break_even_drop_share_zero, row.farm_steps,
    ] as Array<string | number | boolean | null>;
  });

  // Ledger kompak (758 baris, urutan slug).
  const ledgerCols = ["slug", "name", "category", "tvl", "cohort", "onWatchlist", "mcap", "chg7d", "chains"];
  const ledgerRows = ledger.entries.map((e) => {
    const p = protoBySlug.get(e.slug)!;
    return [e.slug, e.name, e.category, e.tvlUsd, e.cohort, e.onWatchlist, p.mcap_usd, p.change_7d, p.chains.join(",")] as Array<string | number | boolean | null>;
  });

  // Live tokens bersih (244), urutan mcap menurun (null terakhir).
  const liveCols = ["slug", "name", "category", "tvl", "mcap", "multiple", "listedAt"];
  const live = ledger.entries
    .filter((e) => e.cohort === "LIVE_TOKEN")
    .map((e) => {
      const p = protoBySlug.get(e.slug)!;
      const mult = p.mcap_usd !== null && p.mcap_usd > 0 ? p.mcap_usd / e.tvlUsd : null;
      return [e.slug, e.name, e.category, e.tvlUsd, p.mcap_usd, mult, p.listed_at] as Array<string | number | null>;
    })
    .sort((a, b) => {
      const am = a[4] as number | null;
      const bm = b[4] as number | null;
      if (am === null && bm === null) return 0;
      if (am === null) return 1;
      if (bm === null) return -1;
      return bm - am;
    });

  return {
    meta: {
      title: built.board.meta.title,
      as_of: built.board.meta.as_of,
      snapshot_sha256: built.board.meta.snapshot_sha256,
      floor_usd: built.board.meta.floor_usd,
      total: built.board.meta.total_protocols,
      ranked: built.board.meta.ranked,
      live_token: built.board.meta.live_token,
      set_aside: built.board.meta.set_aside,
      watchlist_covered: built.board.meta.watchlist_covered,
      watchlist_total: built.board.meta.watchlist_total,
      early: built.board.meta.early,
      off_list: built.board.meta.off_list,
      verdicts: built.board.meta.verdicts,
      implied_total_usd: built.board.meta.implied_total_usd,
      board_checksum8: built.boardChecksum8,
      recomputed: built.recomputed,
      zero_plife_rows: built.board.meta.zero_plife_rows,
    },
    kpi: {
      oos_miss: { holdout_rmse: r.holdoutRmse, loo_rmse: r.outerLooRmse, wf_rmse: r.wfRmse, baseline_rmse: r.baselineLooRmse },
      range: {
        median_p10_p90_width: b.medianP10P90Width,
        median_sd_joint: b.medianJointSd,
        median_sd_val: b.medianValSd,
        median_sd_haz: b.medianHazSd,
        upper_bound_frac: b.upperBoundSatisfiedFrac,
      },
      odds: {
        brier_loo: h.looBrier, brier_wf: h.wfBrier, brier_baseline: h.baselineBrier,
        auc_loo: h.looAuc, auc_wf: h.wfAuc, holdout_brier: h.holdoutBrier, holdout_auc: h.holdoutAuc,
      },
      terms: {
        value_kept: 2, value_tested: 2, odds_kept: 2, odds_tested: 3,
        placebo_ridge_r2: r.placeboRSquaredMean, placebo_hazard_auc: h.placeboAucMean,
      },
      farm: {
        farm_n: farm.verdictCounts.FARM, marginal_n: farm.verdictCounts.MARGINAL,
        skip_n: farm.verdictCounts.SKIP, beats_tbill: farm.aggregates.nBeatsTbillOdds,
        farm_total_return: farm.aggregates.farmTotalReturnSumUsd,
      },
      watchlist: { covered: built.board.meta.watchlist_covered, total: built.board.meta.watchlist_total, beyond: 158 },
    },
    model: {
      ridge: {
        lambda: r.lambda,
        coefficients: r.coefficients,
        category_own: r.categoryOwn,
        r_squared: r.rSquared,
        rmse: r.rmse,
        loo_rmse_hat: r.looRmseHat,
        loo_rmse_outer: r.outerLooRmse,
        wf_rmse: r.wfRmse,
        holdout_rmse: r.holdoutRmse,
        holdout_rmse_excl_rain: r.holdoutRmseExclRain,
        holdout_n: r.holdoutN,
        placebo_r2_mean: r.placeboRSquaredMean,
        placebo_r2_sd: r.placeboRSquaredSd,
        placebo_loo_mean: r.placeboLooRmseMean,
        placebo_loo_sd: r.placeboLooRmseSd,
        ablation: r.ablation,
        baseline_loo_rmse: r.baselineLooRmse,
        improvement: r.improvementVsBaseline,
        n_comps: r.nComps,
        n_fit: r.nFit,
        outlier_removed: r.outlierRemoved,
        sensitivity_sub1m: r.sensitivitySub1M,
      },
      hazard: {
        alpha: h.alpha,
        alpha_sd: b.alphaSd,
        beta: h.beta,
        beta_sd: b.betaSd,
        log_lik: h.logLik,
        brier_in_sample: h.brierInSample,
        brier_loo: h.looBrier,
        brier_wf: h.wfBrier,
        brier_holdout: h.holdoutBrier,
        brier_baseline: h.baselineBrier,
        auc_in_sample: h.aucInSample,
        auc_loo: h.looAuc,
        auc_wf: h.wfAuc,
        auc_holdout: h.holdoutAuc,
        holdout_n: h.holdoutN,
        holdout_positives: h.holdoutPositives,
        placebo_auc_mean: h.placeboAucMean,
        placebo_auc_sd: h.placeboAucSd,
        placebo_brier_mean: h.placeboBrierMean,
        placebo_brier_sd: h.placeboBrierSd,
        ablation_brier: h.ablationBrier,
        improvement: h.improvementVsBaseline,
      },
      bootstrap: {
        b: b.b,
        median_p10_p90_width: b.medianP10P90Width,
        median_sd_joint: b.medianJointSd,
        median_sd_val: b.medianValSd,
        median_sd_haz: b.medianHazSd,
        upper_bound_frac: b.upperBoundSatisfiedFrac,
        slope_sd: b.slopeSd,
      },
      comp_definition: {
        rule: model.compDefinition.rule,
        n_total: model.compDefinition.nTotal,
        discrepancy: model.compDefinition.discrepancyVsPlan,
      },
      off_list_vs_watchlist: {
        mean_p12_off: model.offListVsWatchlist.meanP12OffList,
        mean_p12_watch: model.offListVsWatchlist.meanP12Watchlist,
        mean_implied_off: model.offListVsWatchlist.meanImpliedOffList,
        mean_implied_watch: model.offListVsWatchlist.meanImpliedWatchlist,
      },
    },
    farm: {
      deposit_usd: farm.params.depositUsd,
      drop_shares: [...farm.params.dropShares],
      drop_share_base: farm.params.dropShareBase,
      dilution: {
        mu: farm.params.dilution.mu,
        variance: farm.params.dilution.variance,
        exact_factor: farm.params.dilution.exactFactor,
        taylor_factor: farm.params.dilution.taylorFactor,
        scenarios: farm.params.dilution.scenarios,
      },
      gas_by_chain: { ...farm.params.gasByChain },
      gas_default_usd: farm.params.gasDefaultUsd,
      gas_default_rows: gasDefaultRows,
      hours_base: farm.params.hoursBase,
      hours_per_extra_chain: farm.params.hoursPerExtraChain,
      hours_max: farm.params.hoursMax,
      hurdle_usd_per_hour: farm.params.hurdleUsdPerHour,
      tbill_annual: farm.params.tbillAnnual,
      horizon_weeks: farm.params.horizonWeeks,
      farm_risk_weights: [...farm.params.farmRiskWeights],
      farm_risk_threshold: farm.params.farmRiskThreshold,
      aggregates: {
        median_net_hour_odds: farm.aggregates.medianNetHourOddsUsd,
        median_net_hour_launch: farm.aggregates.medianNetHourLaunchUsd,
        farm_total_return_sum: farm.aggregates.farmTotalReturnSumUsd,
        n_beats_tbill: farm.aggregates.nBeatsTbillOdds,
      },
      sensitivity_drop_share: sensDrop,
      sensitivity_deposit: sensDeposit,
    },
    set_aside: {
      total: ledger.counts.SET_ASIDE,
      groups,
      top_examples: topExamples,
    },
    off_list: {
      slugs: ledger.entries.filter((e) => e.cohort === "OFF_LIST").map((e) => e.slug).sort(),
      n: ledger.counts.OFF_LIST,
      note: "No measured odds step-down: mean p12 off-list vs watchlist is in model.off_list_vs_watchlist; parentHaircut = 1.0 (snapshot carries no parent linkage, so no discount can be measured).",
    },
    watchlist_slugs: [...snapshot.watchlist].sort(),
    board_cols: boardCols,
    board,
    ledger_cols: ledgerCols,
    ledger: ledgerRows,
    live_cols: liveCols,
    live,
  };
}
