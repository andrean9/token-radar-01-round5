// Model dua tahap + validasi leakage-safe — token-radar-01 round 5,
// Langkah 2.
//
// Arsitektur (rencana v6.1 §3.1 + §5, spesifikasi ROUND5-SPEC.md):
//   E[MC] = P(launch) x E[MC|launch]
//   E[MC|launch] = TVL x exp(a + b*ln(TVL/$100M) + efek_kategori)
//     (ridge: efek kategori di-shrink, lambda dipilih inner LOO-CV)
//   P(launch) = discrete-time hazard logit per horizon (12/26/52 minggu,
//     lifetime), intercept terpisah, beta shared:
//     h_j(X) = sigmoid(a_j + b'X), S(a|X) = prod (1-h_j)^eksposur.
//   EV farm 12 minggu memakai p_launch(12 mgg) — BUKAN lifetime.
//
// Data: snapshot DefiLlama 2026-11-14 (758 protokol) + ledger MECE
// Langkah 1 (lib/cohort.ts). SEMUA koefisien di-fit dari data ini —
// TIDAK ada koefisien/rumus yang disalin dari kiencx atau entri lain.
//
// Determinisme: tidak ada Date.now() / Math.random(). Bootstrap dan
// placebo memakai PRNG seeded (mulberry32, seed tetap). Dua run atas
// snapshot yang sama menghasilkan byte yang identik.
//
// Sintaks: hanya erasable TypeScript (Node 22 type stripping) — tanpa
// enum / namespace / parameter-property.

import type { Ledger, Snapshot, SnapshotProtocol } from "./cohort.ts";

// ---------------------------------------------------------------------------
// Konstanta model (keputusan desain — lihat STEP2-MODEL.md)
// ---------------------------------------------------------------------------

/** Seed PRNG untuk bootstrap + placebo (tetap — deterministik). */
export const MODEL_SEED = 0x524435; // "R5" hex-ish

/** Jumlah resample bootstrap. Rencana §5 menargetkan B=1.000, tetapi
 *  B=1.000 butuh ~4,3 detik di Node (hazard Newton warm-start 3,2 dtk)
 *  — melebihi anggaran browser ~1–2 detik. B=500 dipilih: runtime
 *  ~2,1 detik, dan galat Monte Carlo pada SD hanya ~3% (vs ~2% pada
 *  B=1.000) — tidak material untuk P10–P90 yang dilaporkan. Bila
 *  browser memakai Web Worker (Langkah 4), B=1.000 bisa dipakai lagi.
 *  Verifikasi: SD pada B=500 vs B=1.000 berbeda <3% (STEP2-MODEL.md).
 */
export const BOOTSTRAP_B = 500;

/** Jumlah replikasi placebo. */
export const PLACEBO_REPS = 20;

/** Ukuran temporal holdout (rencana §5: 15–20 token terbaru). */
export const HOLDOUT_N = 18;

/** Jendela observasi minimum holdout hazard (minggu). */
export const HOLDOUT_MIN_AGE_WEEKS = 12;

/** Ambang outlier: |ln(mult) - median| > k x 1.4826 x MAD. */
export const OUTLIER_ROBUST_SD = 3;

/** Winsor change_7d ke [-W, +W] (persen) untuk hazard. */
export const CHG7D_WINSOR = 100;

/** Periode hazard (minggu): (0,12], (12,26], (26,52], (52,inf). */
export const HAZARD_PERIOD_ENDS_WEEKS: ReadonlyArray<number> = [12, 26, 52, Infinity];

/** Kategori comps minimum untuk dummy sendiri; sisanya digabung "Other". */
export const CATEGORY_MIN_COMPS = 3;

/** Grid lambda ridge (inner LOO-CV). Grid kasar untuk bootstrap. */
export const RIDGE_LAMBDA_GRID: ReadonlyArray<number> = [0.1, 0.3, 1, 3, 10, 30, 100, 300];
export const RIDGE_LAMBDA_GRID_BOOTSTRAP: ReadonlyArray<number> = [0.3, 1, 3, 10, 30, 100];

/** Iterasi maksimum Newton (hazard). */
export const NEWTON_MAX_ITER = 100;
export const NEWTON_BOOTSTRAP_MAX_ITER = 4;

/** Regularisasi MAP hazard (lihat STEP2-MODEL.md §4.2): MLE tanpa
 *  penalti degenerat — alpha periode 2–3 -> -inf (hazard 0), sehingga
 *  p_launch(12 mgg) = 0 untuk protokol umur menengah. Penalti ridge
 *  lemah pada alpha (pusat -1.5, prior SD 1) dan beta (pusat 0, prior
 *  SD 2) mencegah hazard nol sambil hampir tidak mengubah fit ketika
 *  data informatif. Penalti dipakai di SEMUA fit hazard (konsisten).
 *  logLik yang dilaporkan adalah log-likelihood MURNI (tanpa penalti).
 */
export const HAZARD_PENALTY_LAMBDA_ALPHA = 1.0;
export const HAZARD_PENALTY_ALPHA_CENTER = -1.5;
export const HAZARD_PENALTY_LAMBDA_BETA = 0.25;

/** Umur imputasi pre-token null listed_at = median umur pre-token
 *  berumur diketahui (59,7 minggu — terverifikasi eksplorasi). */
export const IMPUTED_PRETOKEN_AGE_WEEKS = 59.7;

// ---------------------------------------------------------------------------
// PRNG deterministik (mulberry32)
// ---------------------------------------------------------------------------

export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return function () {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ---------------------------------------------------------------------------
// Helper matematika
// ---------------------------------------------------------------------------

export function sigmoid(x: number): number {
  if (x >= 0) {
    const e = Math.exp(-x);
    return 1 / (1 + e);
  }
  const e = Math.exp(x);
  return e / (1 + e);
}

/** log(1 + exp(x)) yang stabil numerik. */
export function softplus(x: number): number {
  if (x > 35) return x;
  if (x < -35) return Math.exp(x);
  return Math.log1p(Math.exp(x));
}

export function median(values: ReadonlyArray<number>): number {
  const s = values.slice().sort((a, b) => a - b);
  const n = s.length;
  if (n === 0) throw new Error("median of empty array");
  return n % 2 === 1 ? s[(n - 1) / 2] : (s[n / 2 - 1] + s[n / 2]) / 2;
}

export function mean(values: ReadonlyArray<number>): number {
  let s = 0;
  for (const v of values) s += v;
  return s / values.length;
}

export function sd(values: ReadonlyArray<number>): number {
  const m = mean(values);
  let s = 0;
  for (const v of values) s += (v - m) * (v - m);
  return Math.sqrt(s / values.length);
}

export function clamp(x: number, lo: number, hi: number): number {
  return x < lo ? lo : x > hi ? hi : x;
}

/** Menyelesaikan A x = b (A simetris definit positif, n kecil)
 *  dengan eliminasi Gauss + partial pivot. */
export function solveLinear(aIn: Array<Array<number>>, bIn: Array<number>): Array<number> {
  const n = bIn.length;
  const a: Array<Array<number>> = aIn.map((row) => row.slice());
  const b: Array<number> = bIn.slice();
  for (let col = 0; col < n; col++) {
    let piv = col;
    for (let r = col + 1; r < n; r++) {
      if (Math.abs(a[r][col]) > Math.abs(a[piv][col])) piv = r;
    }
    if (Math.abs(a[piv][col]) < 1e-12) throw new Error("solveLinear: singular matrix");
    if (piv !== col) {
      const tmp = a[col];
      a[col] = a[piv];
      a[piv] = tmp;
      const tb = b[col];
      b[col] = b[piv];
      b[piv] = tb;
    }
    for (let r = col + 1; r < n; r++) {
      const f = a[r][col] / a[col][col];
      for (let c = col; c < n; c++) a[r][c] -= f * a[col][c];
      b[r] -= f * b[col];
    }
  }
  const x: Array<number> = new Array<number>(n).fill(0);
  for (let r = n - 1; r >= 0; r--) {
    let s = b[r];
    for (let c = r + 1; c < n; c++) s -= a[r][c] * x[c];
    x[r] = s / a[r][r];
  }
  return x;
}

// ---------------------------------------------------------------------------
// Input model (dibangun dari snapshot + ledger Langkah 1)
// ---------------------------------------------------------------------------

export interface PricedComp {
  slug: string;
  category: string;
  tvlUsd: number;
  mcapUsd: number;
  /** ln(mcap/TVL) — target ridge. */
  lnMult: number;
  /** ln(TVL / $100M). */
  lnTvl: number;
  listedAt: string | null;
  /** Umur (minggu) sejak listed_at; null bila listed_at null. */
  ageWeeks: number | null;
}

export interface HazardRow {
  slug: string;
  cohort: string;
  /** 1 bila bertoken (launch teramati), 0 bila pre-token (tersensor). */
  launched: number;
  /** Umur (minggu) — null bila listed_at null (tidak ikut fit). */
  ageWeeks: number | null;
  lnTvl: number;
  /** change_7d (persen) winsor [-100,100] / 100; null bila aslinya null. */
  chg7dW: number | null;
  lnChains: number;
}

export interface PreTokenTarget {
  slug: string;
  cohort: string;
  category: string | null;
  tvlUsd: number;
  lnTvl: number;
  chg7dW: number | null;
  lnChains: number;
  /** Umur untuk hazard — imputasi median bila listed_at null. */
  ageWeeks: number;
  ageImputed: boolean;
}

export interface ModelInputs {
  /** Snapshot as_of (ISO date) — untuk hitung umur. */
  asOf: string;
  /** Semua priced comps (bertoken bersih mcap>0) = 92. */
  comps: Array<PricedComp>;
  /** Universe (442) untuk hazard — hanya yang berumur diketahui ikut fit. */
  hazardRows: Array<HazardRow>;
  /** 198 pre-token (target prediksi). */
  preToken: Array<PreTokenTarget>;
  /** Median change_7d universe (untuk imputasi 2 protokol null). */
  medianChg7d: number;
  /** Median umur pre-token berumur diketahui (imputasi null-age). */
  medianPreTokenAgeWeeks: number;
}

const MS_PER_WEEK = 7 * 24 * 60 * 60 * 1000;

export function ageWeeksBetween(listedAt: string, asOfIso: string): number {
  const listed = Date.parse(listedAt + "T00:00:00Z");
  const asOf = Date.parse(asOfIso + "T00:00:00Z");
  return (asOf - listed) / MS_PER_WEEK;
}

/**
 * Membangun input model dari snapshot + ledger. TIDAK mengubah
 * ledger; hanya membaca. Kohort diambil dari ledger (join by slug).
 */
export function buildModelInputs(snapshot: Snapshot, ledger: Ledger): ModelInputs {
  const cohortBySlug = new Map<string, string>();
  for (const e of ledger.entries) cohortBySlug.set(e.slug, e.cohort);
  const asOf = snapshot.as_of;

  const chgValues: Array<number> = [];
  for (const p of snapshot.protocols) {
    if (p.change_7d !== null) chgValues.push(p.change_7d);
  }
  const medianChg7d = median(chgValues);

  const preTokenAges: Array<number> = [];
  for (const p of snapshot.protocols) {
    const cohort = cohortBySlug.get(p.slug);
    // HANYA kohort pre-token bersih (WATCHLIST/EARLY/OFF_LIST) — BUKAN
    // semua no-token: set-aside (bridge/lstaking/CEX/nama-flag) bukan
    // bagian universe pemodelan dan akan menggeser median (73,3w vs
    // 59,7w). Median terverifikasi 59,7w (n=191) = konstanta
    // IMPUTED_PRETOKEN_AGE_WEEKS.
    if (
      (cohort === "WATCHLIST" || cohort === "EARLY" || cohort === "OFF_LIST") &&
      p.listed_at !== null
    ) {
      preTokenAges.push(ageWeeksBetween(p.listed_at, asOf));
    }
  }
  const medianPreTokenAgeWeeks = median(preTokenAges);

  const comps: Array<PricedComp> = [];
  const hazardRows: Array<HazardRow> = [];
  const preToken: Array<PreTokenTarget> = [];

  const sorted = snapshot.protocols.slice().sort((a, b) => (a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0));
  for (const p of sorted) {
    const cohort = cohortBySlug.get(p.slug) ?? "?";
    const lnTvl = Math.log(p.tvl_usd / 100_000_000);
    const lnChains = Math.log(Math.max(1, p.chains.length));
    const chg7dW = p.change_7d === null ? null : clamp(p.change_7d, -CHG7D_WINSOR, CHG7D_WINSOR) / 100;
    const age = p.listed_at === null ? null : ageWeeksBetween(p.listed_at, asOf);

    if (cohort === "LIVE_TOKEN" && p.mcap_usd !== null && p.mcap_usd > 0) {
      comps.push({
        slug: p.slug,
        category: p.category ?? "Unknown",
        tvlUsd: p.tvl_usd,
        mcapUsd: p.mcap_usd,
        lnMult: Math.log(p.mcap_usd / p.tvl_usd),
        lnTvl,
        listedAt: p.listed_at,
        ageWeeks: age,
      });
    }

    if (cohort === "WATCHLIST" || cohort === "EARLY" || cohort === "OFF_LIST" || cohort === "LIVE_TOKEN") {
      hazardRows.push({
        slug: p.slug,
        cohort,
        launched: cohort === "LIVE_TOKEN" ? 1 : 0,
        ageWeeks: age,
        lnTvl,
        chg7dW,
        lnChains,
      });
    }

    if (cohort === "WATCHLIST" || cohort === "EARLY" || cohort === "OFF_LIST") {
      preToken.push({
        slug: p.slug,
        cohort,
        category: p.category,
        tvlUsd: p.tvl_usd,
        lnTvl,
        chg7dW,
        lnChains,
        ageWeeks: age === null ? medianPreTokenAgeWeeks : age,
        ageImputed: age === null,
      });
    }
  }

  return { asOf, comps, hazardRows, preToken, medianChg7d, medianPreTokenAgeWeeks };
}

// ---------------------------------------------------------------------------
// Aturan outlier (pre-registered): |ln(mult) - median| > 3 x 1.4826 x MAD,
// median/MAD dihitung pada TRAINING SET fit itu. Diterapkan identik di
// setiap refit (LOO/WF/bootstrap/full). Holdout TIDAK pernah dibuang
// dari evaluasi (ia test set) — bila holdout adalah outlier, ia tetap
// dievaluasi dan dilaporkan sebagai diagnostik.
// ---------------------------------------------------------------------------

export interface OutlierRule {
  median: number;
  mad: number;
  threshold: number;
  /** Slug yang dibuang dari training set oleh aturan ini. */
  removed: Array<string>;
}

export function applyOutlierRule(comps: Array<PricedComp>): { kept: Array<PricedComp>; rule: OutlierRule } {
  const values = comps.map((c) => c.lnMult);
  const med = median(values);
  const mad = median(values.map((v) => Math.abs(v - med)));
  const threshold = OUTLIER_ROBUST_SD * 1.4826 * mad;
  const kept: Array<PricedComp> = [];
  const removed: Array<string> = [];
  for (const c of comps) {
    if (Math.abs(c.lnMult - med) > threshold) removed.push(c.slug);
    else kept.push(c);
  }
  return { kept, rule: { median: med, mad, threshold, removed } };
}

// ---------------------------------------------------------------------------
// Pengelompokan kategori (struktur model — ditetapkan dari data penuh,
// dipakai identik di semua refit): kategori dengan >=3 comps dapat
// dummy sendiri; sisanya digabung "Other". Semua efek kategori
// di-ridge (di-shrink ke 0 = ke rata-rata global).
// ---------------------------------------------------------------------------

export interface CategoryScheme {
  /** Kategori yang dapat dummy sendiri (terurut). */
  own: Array<string>;
  /** Nama grup gabungan untuk kategori langka. */
  otherName: string;
}

export function buildCategoryScheme(comps: Array<PricedComp>): CategoryScheme {
  const counts = new Map<string, number>();
  for (const c of comps) counts.set(c.category, (counts.get(c.category) ?? 0) + 1);
  const own: Array<string> = [];
  for (const [cat, n] of counts) {
    if (n >= CATEGORY_MIN_COMPS) own.push(cat);
  }
  own.sort();
  return { own, otherName: "Other" };
}

export function categoryGroup(cat: string, scheme: CategoryScheme): string {
  return scheme.own.includes(cat) ? cat : scheme.otherName;
}

// ---------------------------------------------------------------------------
// Ridge — valuasi E[MC|launch]
//   ln(mcap/TVL) = a + b*ln(TVL/$100M) + efek_kategori
// Penalti hanya pada efek kategori (intercept + slope tidak dipenalti).
// Lambda dipilih inner LOO-CV (rumus hat-matrix eksak — tanpa refit).
// ---------------------------------------------------------------------------

export interface RidgeDesign {
  /** Matriks desain: [1, lnTvl, dummy_kategori...]. */
  x: Array<Array<number>>;
  y: Array<number>;
  /** Nama kolom (untuk laporan koefisien). */
  columns: Array<string>;
  /** 1 bila kolom dipenalti (dummy kategori), 0 bila tidak. */
  penalized: Array<number>;
}

export function buildRidgeDesign(
  comps: Array<PricedComp>,
  scheme: CategoryScheme,
): RidgeDesign {
  const groups: Array<string> = scheme.own.concat([scheme.otherName]);
  const columns: Array<string> = ["intercept", "lnTvl"].concat(
    groups.map((g) => `cat:${g}`),
  );
  const penalized: Array<number> = [0, 0].concat(groups.map(() => 1));
  const x: Array<Array<number>> = [];
  const y: Array<number> = [];
  for (const c of comps) {
    const g = categoryGroup(c.category, scheme);
    const row: Array<number> = [1, c.lnTvl];
    for (const grp of groups) row.push(grp === g ? 1 : 0);
    x.push(row);
    y.push(c.lnMult);
  }
  return { x, y, columns, penalized };
}

export interface RidgeFit {
  beta: Array<number>;
  lambda: number;
  fitted: Array<number>;
  residuals: Array<number>;
  /** Diagonal hat matrix H = X (X'X + lam D)^-1 X' (untuk LOO eksak). */
  hatDiag: Array<number>;
  /** LOO MSE via rumus hat (tanpa refit). */
  looMse: number;
  rmse: number;
}

function ridgeSolve(
  x: Array<Array<number>>,
  y: Array<number>,
  penalized: Array<number>,
  lambda: number,
): { beta: Array<number>; hatDiag: Array<number> } {
  const n = x.length;
  const p = x[0].length;
  // XtX + lambda*D dan XtY.
  const xtx: Array<Array<number>> = [];
  for (let i = 0; i < p; i++) {
    xtx.push(new Array<number>(p).fill(0));
  }
  const xty: Array<number> = new Array<number>(p).fill(0);
  for (let r = 0; r < n; r++) {
    for (let i = 0; i < p; i++) {
      xty[i] += x[r][i] * y[r];
      for (let j = 0; j < p; j++) xtx[i][j] += x[r][i] * x[r][j];
    }
  }
  for (let i = 0; i < p; i++) xtx[i][i] += lambda * penalized[i];
  const beta = solveLinear(xtx, xty);
  // Invers (XtX + lam D) untuk hat diagonal: selesaikan untuk tiap basis.
  const inv: Array<Array<number>> = [];
  for (let i = 0; i < p; i++) {
    const e: Array<number> = new Array<number>(p).fill(0);
    e[i] = 1;
    inv.push(solveLinear(xtx, e));
  }
  // inv[k] = kolom k dari invers; hat_ii = x_i' inv x_i.
  const hatDiag: Array<number> = [];
  for (let r = 0; r < n; r++) {
    let h = 0;
    for (let i = 0; i < p; i++) {
      let s = 0;
      for (let j = 0; j < p; j++) s += inv[j][i] * x[r][j];
      h += x[r][i] * s;
    }
    hatDiag.push(h);
  }
  return { beta, hatDiag };
}

export function ridgeFit(
  design: RidgeDesign,
  lambda: number,
): RidgeFit {
  const { beta, hatDiag } = ridgeSolve(design.x, design.y, design.penalized, lambda);
  const n = design.x.length;
  const fitted: Array<number> = [];
  const residuals: Array<number> = [];
  let sse = 0;
  let looSse = 0;
  for (let r = 0; r < n; r++) {
    let f = 0;
    for (let j = 0; j < beta.length; j++) f += design.x[r][j] * beta[j];
    fitted.push(f);
    const e = design.y[r] - f;
    residuals.push(e);
    sse += e * e;
    const denom = 1 - hatDiag[r];
    const looE = denom > 1e-9 ? e / denom : e;
    looSse += looE * looE;
  }
  return {
    beta,
    lambda,
    fitted,
    residuals,
    hatDiag,
    looMse: looSse / n,
    rmse: Math.sqrt(sse / n),
  };
}

/** Pilih lambda dengan LOO MSE terkecil (grid). Mengembalikan lambda
 *  + LOO MSE tiap lambda (untuk laporan). */
export function ridgeSelectLambda(
  design: RidgeDesign,
  grid: ReadonlyArray<number>,
): { lambda: number; looByLambda: Array<{ lambda: number; looMse: number }> } {
  let bestLambda = grid[0];
  let bestMse = Infinity;
  const looByLambda: Array<{ lambda: number; looMse: number }> = [];
  for (const lambda of grid) {
    const fit = ridgeFit(design, lambda);
    looByLambda.push({ lambda, looMse: fit.looMse });
    if (fit.looMse < bestMse) {
      bestMse = fit.looMse;
      bestLambda = lambda;
    }
  }
  return { lambda: bestLambda, looByLambda };
}

export function ridgePredict(beta: Array<number>, row: Array<number>): number {
  let s = 0;
  for (let j = 0; j < beta.length; j++) s += beta[j] * row[j];
  return s;
}

/** Baris desain untuk satu protokol (pre-token) — kategori via scheme. */
export function ridgeRowFor(lnTvl: number, category: string | null, scheme: CategoryScheme): Array<number> {
  const groups: Array<string> = scheme.own.concat([scheme.otherName]);
  const g = categoryGroup(category ?? "Unknown", scheme);
  const row: Array<number> = [1, lnTvl];
  for (const grp of groups) row.push(grp === g ? 1 : 0);
  return row;
}

// ---------------------------------------------------------------------------
// Hazard — P(launch) diskret per horizon
//   Periode (minggu): P1 (0,12], P2 (12,26], P3 (26,52], P4 (52,inf).
//   h_j(X) = sigmoid(a_j + b'X), b shared antar periode.
//   S(a|X) = prod_j (1 - h_j)^e_j(a), e_j = fraksi eksposur periode j
//     (hazard piecewise-constant; periode lifetime P4 dibatasi eksposur
//      1 setara-periode = 52 minggu agar S tidak -> 0 untuk umur tua).
//   Data adalah current-status: y=1 (bertoken) berarti launch pada umur
//     <= a; y=0 berarti belum launch sampai umur a. Likelihood:
//     y=1 -> log F(a), y=0 -> log S(a), F = 1 - S.
//   Fit: Newton-Raphson dengan gradien + Hessian analitik + damping
//     Levenberg + line search (backtracking). Deterministik: init
//     tetap (a_j = -1.5, b = 0), tidak ada acak.
//   Guard numerik: logS dibatasi <= -1e-9 (agar F > 0); rasio S/F
//     dibatasi <= 1e6 (agar gradien/Hessian tidak overflow).
// ---------------------------------------------------------------------------

export interface HazardTheta {
  /** Intercept per periode (4). */
  alpha: Array<number>;
  /** Koefisien kovariat (shared). Urutan: [lnTvl, chg7dW, lnChains]. */
  beta: Array<number>;
}

export const HAZARD_COVARIATES: ReadonlyArray<string> = ["lnTvl", "chg7dW", "lnChains"];

/** Fraksi eksposur tiap periode untuk umur a (minggu). */
export function hazardExposures(ageWeeks: number): Array<number> {
  const a = Math.max(0, ageWeeks);
  const e1 = Math.min(a, 12) / 12;
  const e2 = Math.max(0, Math.min(a, 26) - 12) / 14;
  const e3 = Math.max(0, Math.min(a, 52) - 26) / 26;
  const e4 = Math.max(0, Math.min(a - 52, 52)) / 52;
  return [e1, e2, e3, e4];
}

/** log S(a|X) untuk satu protokol. */
export function hazardLogS(theta: HazardTheta, x: Array<number>, ageWeeks: number): number {
  const e = hazardExposures(ageWeeks);
  let logS = 0;
  for (let j = 0; j < 4; j++) {
    let u = theta.alpha[j];
    for (let m = 0; m < theta.beta.length; m++) u += theta.beta[m] * x[m];
    logS -= e[j] * softplus(u);
  }
  return Math.min(logS, -1e-9);
}

/** S(a|X) dan F(a|X) = 1 - S. */
export function hazardSurvival(theta: HazardTheta, x: Array<number>, ageWeeks: number): { s: number; f: number } {
  const logS = hazardLogS(theta, x, ageWeeks);
  const s = Math.exp(logS);
  return { s, f: 1 - s };
}

/** p_launch(12 minggu | belum launch sampai umur a). */
export function hazardPLaunch12w(theta: HazardTheta, x: Array<number>, ageWeeks: number): number {
  const sA = hazardSurvival(theta, x, ageWeeks).s;
  const sA12 = hazardSurvival(theta, x, ageWeeks + 12).s;
  if (sA <= 0) return 1;
  return 1 - sA12 / sA;
}

/** p_launch(lifetime | belum launch sampai umur a) = 1 - S(inf)/S(a).
 *  S(inf) = prod (1-h_j) penuh (eksposur P4 = 1). */
export function hazardPLaunchLifetime(theta: HazardTheta, x: Array<number>, ageWeeks: number): number {
  const sA = hazardSurvival(theta, x, ageWeeks).s;
  // S(inf): eksposur penuh semua periode.
  let logSInf = 0;
  for (let j = 0; j < 4; j++) {
    let u = theta.alpha[j];
    for (let m = 0; m < theta.beta.length; m++) u += theta.beta[m] * x[m];
    logSInf -= softplus(u);
  }
  const sInf = Math.exp(Math.min(logSInf, -1e-9));
  if (sA <= 0) return 1;
  return 1 - sInf / sA;
}

interface HazardFitData {
  /** Kovariat per protokol (sudah bersih: chg7d terimputasi median bila null). */
  x: Array<Array<number>>;
  y: Array<number>;
  age: Array<number>;
  n: number;
  m: number;
}

/**
 * Log-likelihood + gradien + Hessian untuk theta (vektor gabungan
 * [alpha(4), beta(m)]). Mengembalikan {ll, llPure, grad, hess} dengan
 * hess adalah matriks (4+m)x(4+m).
 * `ll` = log-likelihood TERPENALTI (objektif MAP — dipakai line search);
 * `llPure` = log-likelihood murni (untuk pelaporan). Penalti MAP ridge
 * lemah mencegah MLE degenerat: tanpa penalti, alpha periode 2–3 ->
 * -inf (hazard 0) sehingga p_launch(12 mgg)=0 untuk protokol umur
 * menengah. Penalti: alpha -> pusat -1.5 (lambda 1.0), beta -> 0
 * (lambda 0.25); dipakai di SEMUA fit hazard (konsisten).
 */
export function hazardLogLikGradHess(
  thetaVec: Array<number>,
  data: HazardFitData,
): { ll: number; llPure: number; grad: Array<number>; hess: Array<Array<number>> } {
  const p = 4 + data.m;
  const grad: Array<number> = new Array<number>(p).fill(0);
  const hess: Array<Array<number>> = [];
  for (let i = 0; i < p; i++) hess.push(new Array<number>(p).fill(0));
  let ll = 0;
  const alpha = thetaVec.slice(0, 4);
  const beta = thetaVec.slice(4);

  for (let i = 0; i < data.n; i++) {
    const x = data.x[i];
    const y = data.y[i];
    const age = data.age[i];
    const e = hazardExposures(age);
    // u_j dan h_j. Satu exp(-u) dipakai untuk sigmoid dan softplus:
    // sigmoid(u) = 1/(1+exp(-u)) ; softplus(u) = u + log1p(exp(-u)).
    const u: Array<number> = [0, 0, 0, 0];
    const h: Array<number> = [0, 0, 0, 0];
    let logS = 0;
    for (let j = 0; j < 4; j++) {
      let uj = alpha[j];
      for (let m = 0; m < data.m; m++) uj += beta[m] * x[m];
      u[j] = uj;
      const z = Math.exp(-uj);
      h[j] = 1 / (1 + z);
      logS -= e[j] * (uj + Math.log1p(z));
    }
    logS = Math.min(logS, -1e-9);
    const s = Math.exp(logS);
    const f = 1 - s;
    // Log-likelihood.
    if (y === 1) {
      ll += Math.log(-Math.expm1(logS)); // log(1 - S), stabil.
    } else {
      ll += logS;
    }
    // d(l)/d(u_j): y=0 -> -e_j h_j ; y=1 -> (S/F) e_j h_j.
    const r = y === 1 ? Math.min(s / Math.max(f, 1e-12), 1e6) : 0;
    const dldU: Array<number> = [0, 0, 0, 0];
    for (let j = 0; j < 4; j++) {
      dldU[j] = e[j] * h[j] * (y === 1 ? r : -1);
    }
    // Gradien: d/d(alpha_j) = dldU_j ; d/d(beta_m) = sum_j dldU_j x_m
    // (x_m keluar dari penjumlahan atas j).
    let sumDldU = 0;
    for (let j = 0; j < 4; j++) {
      grad[j] += dldU[j];
      sumDldU += dldU[j];
    }
    for (let m = 0; m < data.m; m++) grad[4 + m] += sumDldU * x[m];
    // Hessian terhadap u (4x4): H_u.
    // y=0: H_u = -diag(e_j h_j (1-h_j)).
    // y=1: H_u = -(S/F^2) q q' + (S/F) diag(e_j h_j (1-h_j)), q_j = e_j h_j.
    const q: Array<number> = [0, 0, 0, 0];
    for (let j = 0; j < 4; j++) q[j] = e[j] * h[j];
    const hu: Array<Array<number>> = [];
    for (let j = 0; j < 4; j++) hu.push(new Array<number>(4).fill(0));
    if (y === 1) {
      const sOverF2 = r / Math.max(f, 1e-12);
      for (let j = 0; j < 4; j++) {
        for (let k = 0; k < 4; k++) {
          hu[j][k] -= sOverF2 * q[j] * q[k];
        }
        hu[j][j] += r * e[j] * h[j] * (1 - h[j]);
      }
    } else {
      for (let j = 0; j < 4; j++) hu[j][j] -= e[j] * h[j] * (1 - h[j]);
    }
    // H_theta = J' H_u J ; J: u_j = alpha_j + sum_m beta_m x_m.
    // Blok alpha-alpha: hu. Blok alpha-beta: x_m * (sum_k hu[j][k]).
    // Blok beta-beta: x_m * x_n * (sum_jk hu[j][k]) — x keluar dari
    // penjumlahan atas j,k, jadi bukan 16 perkalian per (m,n).
    let sumHu = 0;
    for (let j = 0; j < 4; j++) {
      let rowSum = 0;
      for (let k = 0; k < 4; k++) {
        hess[j][k] += hu[j][k];
        rowSum += hu[j][k];
      }
      sumHu += rowSum;
      for (let m = 0; m < data.m; m++) {
        const sAB = rowSum * x[m];
        hess[j][4 + m] += sAB;
        hess[4 + m][j] += sAB;
      }
    }
    for (let m = 0; m < data.m; m++) {
      for (let n = 0; n < data.m; n++) {
        hess[4 + m][4 + n] += sumHu * x[m] * x[n];
      }
    }
  }
  // Penalti MAP (ridge lemah): alpha -> pusat -1.5, beta -> 0.
  const llPure = ll;
  let penalty = 0;
  for (let j = 0; j < 4; j++) {
    const d = thetaVec[j] - HAZARD_PENALTY_ALPHA_CENTER;
    penalty += (HAZARD_PENALTY_LAMBDA_ALPHA / 2) * d * d;
    grad[j] -= HAZARD_PENALTY_LAMBDA_ALPHA * d;
    hess[j][j] -= HAZARD_PENALTY_LAMBDA_ALPHA;
  }
  for (let m = 0; m < data.m; m++) {
    penalty +=
      (HAZARD_PENALTY_LAMBDA_BETA / 2) * thetaVec[4 + m] * thetaVec[4 + m];
    grad[4 + m] -= HAZARD_PENALTY_LAMBDA_BETA * thetaVec[4 + m];
    hess[4 + m][4 + m] -= HAZARD_PENALTY_LAMBDA_BETA;
  }
  return { ll: llPure - penalty, llPure, grad, hess };
}

/** Fit hazard dengan Newton + damping + line search. Mengembalikan
 *  theta + info konvergensi. */
export function hazardFit(
  data: HazardFitData,
  opts?: { maxIter?: number; initAlpha?: number },
): { theta: HazardTheta; logLik: number; iterations: number; gradNorm: number; converged: boolean } {
  const maxIter = opts?.maxIter ?? NEWTON_MAX_ITER;
  const initAlpha = opts?.initAlpha ?? -1.5;
  const p = 4 + data.m;
  let theta: Array<number> = [];
  for (let j = 0; j < 4; j++) theta.push(initAlpha);
  for (let m = 0; m < data.m; m++) theta.push(0);

  let cur = hazardLogLikGradHess(theta, data);
  let lambda = 1e-6;
  let converged = false;
  let iter = 0;
  for (iter = 0; iter < maxIter; iter++) {
    let gradNorm = 0;
    for (const g of cur.grad) gradNorm = Math.max(gradNorm, Math.abs(g));
    if (gradNorm < 1e-6) {
      converged = true;
      break;
    }
    // Langkah Newton dengan damping: selesaikan (H - lam I) z = g,
    // arah d = -z (naik, karena H - lam I definit negatif).
    let stepped = false;
    let lam = lambda;
    for (let attempt = 0; attempt < 12 && !stepped; attempt++) {
      const a: Array<Array<number>> = [];
      for (let i = 0; i < p; i++) {
        const row = cur.hess[i].slice();
        row[i] -= lam;
        a.push(row);
      }
      let z: Array<number>;
      try {
        z = solveLinear(a, cur.grad);
      } catch {
        lam *= 10;
        continue;
      }
      const d: Array<number> = z.map((v) => -v);
      // Line search: t = 1, 1/2, 1/4, ...
      let t = 1;
      for (let ls = 0; ls < 20; ls++) {
        const cand: Array<number> = theta.map((v, i) => v + t * d[i]);
        const trial = hazardLogLikGradHess(cand, data);
        if (Number.isFinite(trial.ll) && trial.ll >= cur.ll - 1e-9) {
          theta = cand;
          cur = trial;
          stepped = true;
          lambda = Math.max(lam / 3, 1e-9);
          break;
        }
        t /= 2;
      }
      if (!stepped) lam *= 10;
    }
    if (!stepped) break; // tidak bisa memperbaiki — berhenti.
  }
  let gradNorm = 0;
  for (const g of cur.grad) gradNorm = Math.max(gradNorm, Math.abs(g));
  return {
    theta: { alpha: theta.slice(0, 4), beta: theta.slice(4) },
    logLik: cur.llPure,
    iterations: iter,
    gradNorm,
    converged,
  };
}

/** Membangun HazardFitData dari baris (imputasi chg7d null dengan
 *  median yang diberikan; baris berumur null DIBUANG dari fit). */
export function buildHazardFitData(
  rows: Array<HazardRow>,
  medianChg7dW: number,
): HazardFitData {
  const x: Array<Array<number>> = [];
  const y: Array<number> = [];
  const age: Array<number> = [];
  for (const r of rows) {
    if (r.ageWeeks === null) continue;
    const chg = r.chg7dW === null ? medianChg7dW : r.chg7dW;
    x.push([r.lnTvl, chg, r.lnChains]);
    y.push(r.launched);
    age.push(r.ageWeeks);
  }
  return { x, y, age, n: x.length, m: 3 };
}

/** Fit hazard dengan warm start (untuk LOO/WF/bootstrap — optimum
 *  dekat, jadi iterasi sedikit). */
export function hazardFitWarm(
  data: HazardFitData,
  initTheta: HazardTheta,
  maxIter: number,
): { theta: HazardTheta; logLik: number; iterations: number; gradNorm: number; converged: boolean } {
  const p = 4 + data.m;
  let theta: Array<number> = initTheta.alpha.concat(initTheta.beta);
  let cur = hazardLogLikGradHess(theta, data);
  let lambda = 1e-6;
  let converged = false;
  let iter = 0;
  for (iter = 0; iter < maxIter; iter++) {
    let gradNorm = 0;
    for (const g of cur.grad) gradNorm = Math.max(gradNorm, Math.abs(g));
    // Toleransi 1e-3 (bukan 1e-4): error theta ~ grad/H ~ 1e-5,
    // jauh di bawah SD bootstrap (~0.06–0.93) — cukup untuk bootstrap.
    if (gradNorm < 1e-3) {
      converged = true;
      break;
    }
    let stepped = false;
    let lam = lambda;
    for (let attempt = 0; attempt < 8 && !stepped; attempt++) {
      const a: Array<Array<number>> = [];
      for (let i = 0; i < p; i++) {
        const row = cur.hess[i].slice();
        row[i] -= lam;
        a.push(row);
      }
      let z: Array<number>;
      try {
        z = solveLinear(a, cur.grad);
      } catch {
        lam *= 10;
        continue;
      }
      const d: Array<number> = z.map((v) => -v);
      let t = 1;
      for (let ls = 0; ls < 12; ls++) {
        const cand: Array<number> = theta.map((v, i) => v + t * d[i]);
        const trial = hazardLogLikGradHess(cand, data);
        if (Number.isFinite(trial.ll) && trial.ll >= cur.ll - 1e-9) {
          theta = cand;
          cur = trial;
          stepped = true;
          lambda = Math.max(lam / 3, 1e-9);
          break;
        }
        t /= 2;
      }
      if (!stepped) lam *= 10;
    }
    if (!stepped) break;
  }
  let gradNorm = 0;
  for (const g of cur.grad) gradNorm = Math.max(gradNorm, Math.abs(g));
  return {
    theta: { alpha: theta.slice(0, 4), beta: theta.slice(4) },
    logLik: cur.llPure,
    iterations: iter,
    gradNorm,
    converged,
  };
}

// ---------------------------------------------------------------------------
// Metrik validasi
// ---------------------------------------------------------------------------

export function brierScore(pred: Array<number>, y: Array<number>): number {
  let s = 0;
  for (let i = 0; i < y.length; i++) s += (pred[i] - y[i]) * (pred[i] - y[i]);
  return s / y.length;
}

/** AUC (Mann-Whitney). Mengembalikan 0.5 bila hanya satu kelas. */
export function aucScore(pred: Array<number>, y: Array<number>): number {
  const pos: Array<number> = [];
  const neg: Array<number> = [];
  for (let i = 0; i < y.length; i++) {
    if (y[i] === 1) pos.push(pred[i]);
    else neg.push(pred[i]);
  }
  if (pos.length === 0 || neg.length === 0) return 0.5;
  let wins = 0;
  for (const p of pos) {
    for (const n of neg) {
      if (p > n) wins += 1;
      else if (p === n) wins += 0.5;
    }
  }
  return wins / (pos.length * neg.length);
}

export function rmse(pred: Array<number>, y: Array<number>): number {
  let s = 0;
  for (let i = 0; i < y.length; i++) s += (pred[i] - y[i]) * (pred[i] - y[i]);
  return Math.sqrt(s / y.length);
}

/** R^2 (1 - SSE/SST). */
export function rSquared(pred: Array<number>, y: Array<number>): number {
  const m = mean(y);
  let sse = 0;
  let sst = 0;
  for (let i = 0; i < y.length; i++) {
    sse += (pred[i] - y[i]) * (pred[i] - y[i]);
    sst += (y[i] - m) * (y[i] - m);
  }
  return sst > 0 ? 1 - sse / sst : 0;
}

/** Interval keyakinan 95% normal-approx untuk rata-rata selisih
 *  berpasangan (untuk CI perbaikan vs baseline). */
export function pairedMeanCI(diffs: Array<number>): { mean: number; lo: number; hi: number; se: number } {
  const m = mean(diffs);
  const s = sd(diffs);
  const se = s / Math.sqrt(diffs.length);
  return { mean: m, lo: m - 1.96 * se, hi: m + 1.96 * se, se };
}

/** Kuantil (interpolasi linear) dari array terurut. */
export function quantile(sorted: Array<number>, q: number): number {
  if (sorted.length === 0) throw new Error("quantile of empty array");
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  if (lo === hi) return sorted[lo];
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
}

// ---------------------------------------------------------------------------
// Pemilihan temporal holdout (TERKUNCI sebelum model selection)
//   - Valuasi: 18 priced comps terbaru berdasarkan listed_at (yang
//     listed_at-nya null tidak bisa diurutkan -> tetap di training).
//   - Hazard: 18 protokol universe terbaru (umur >= 12 minggu).
//   Holdout didefinisikan dari listed_at/umurnya SAJA (bukan dari
//   outcome), jadi tidak ada kebocoran.
// ---------------------------------------------------------------------------

export function selectValuationHoldout(
  comps: Array<PricedComp>,
): { holdout: Array<PricedComp>; train: Array<PricedComp> } {
  const dated = comps.filter((c) => c.listedAt !== null);
  const sorted = dated.slice().sort((a, b) => {
    if (a.listedAt !== b.listedAt) return a.listedAt < b.listedAt ? 1 : -1;
    return a.slug < b.slug ? -1 : 1;
  });
  const holdout = sorted.slice(0, HOLDOUT_N);
  const holdSet = new Set(holdout.map((c) => c.slug));
  const train = comps.filter((c) => !holdSet.has(c.slug));
  return { holdout, train };
}

export function selectHazardHoldout(
  rows: Array<HazardRow>,
): { holdout: Array<HazardRow>; train: Array<HazardRow> } {
  const cand = rows.filter(
    (r) => r.ageWeeks !== null && r.ageWeeks >= HOLDOUT_MIN_AGE_WEEKS,
  );
  // Termuda dulu = listed_at terbaru.
  const sorted = cand.slice().sort((a, b) => {
    const da = (a.ageWeeks ?? 0) - (b.ageWeeks ?? 0);
    if (da !== 0) return da;
    return a.slug < b.slug ? -1 : 1;
  });
  const holdout = sorted.slice(0, HOLDOUT_N);
  const holdSet = new Set(holdout.map((r) => r.slug));
  const train = rows.filter((r) => !holdSet.has(r.slug));
  return { holdout, train };
}

// ---------------------------------------------------------------------------
// Hasil model (JSON-serializable — ditulis ke model.json oleh main.ts)
// ---------------------------------------------------------------------------

export interface RidgeReport {
  nComps: number;
  nFit: number;
  lambda: number;
  looByLambda: Array<{ lambda: number; looMse: number }>;
  /** Koefisien: {nama_kolom: nilai} — full precision. */
  coefficients: Record<string, number>;
  rmse: number;
  rSquared: number;
  looRmseHat: number;
  outlierRemoved: Array<string>;
  categoryOwn: Array<string>;
  /** LOO luar (refit per titik). */
  outerLooRmse: number;
  /** Walk-forward (2 fold). */
  wfRmse: number;
  wfFolds: Array<{ trainN: number; testN: number; rmse: number }>;
  /** Holdout 18 comps terbaru. */
  holdoutRmse: number;
  holdoutRmseExclRain: number;
  holdoutN: number;
  /** Placebo (20x shuffle target): R^2 + LOO RMSE. */
  placeboRSquaredMean: number;
  placeboRSquaredSd: number;
  placeboLooRmseMean: number;
  placeboLooRmseSd: number;
  /** Ablation (LOO RMSE via hat): full / tanpa lnTvl / tanpa kategori /
   *  intercept saja. */
  ablation: Record<string, number>;
  /** Baseline intercept-saja: LOO RMSE + CI perbaikan berpasangan. */
  baselineLooRmse: number;
  improvementVsBaseline: { mean: number; lo: number; hi: number };
  /** Sensitivitas sub-$1M: fit ulang hanya pada comps mcap >= $1M
   *  (79 comps). Bila slope/LOO berubah besar, model sensitif terhadap
   *  13 comps sub-$1M yang dikeep. */
  sensitivitySub1M: {
    nFit: number;
    slope: number;
    intercept: number;
    looRmseHat: number;
    rSquared: number;
  };
}

export interface HazardReport {
  nFit: number;
  nTrain: number;
  alpha: Array<number>;
  beta: Record<string, number>;
  logLik: number;
  iterations: number;
  gradNorm: number;
  converged: boolean;
  /** Brier + AUC: in-sample, LOO luar, WF, holdout. */
  brierInSample: number;
  aucInSample: number;
  looBrier: number;
  looAuc: number;
  looLogLoss: number;
  wfBrier: number;
  wfAuc: number;
  wfFolds: Array<{ trainN: number; testN: number; brier: number; auc: number }>;
  holdoutBrier: number;
  holdoutAuc: number;
  holdoutLogLoss: number;
  holdoutN: number;
  holdoutPositives: number;
  /** Placebo (20x shuffle label): AUC + Brier vs label SHUFFLE
   *  in-sample (bukan vs label asli — lihat catatan confound tren umur). */
  placeboAucMean: number;
  placeboAucSd: number;
  placeboBrierMean: number;
  placeboBrierSd: number;
  /** Ablation (5-fold CV Brier): full / tanpa tiap kovariat / intercept saja. */
  ablationBrier: Record<string, number>;
  ablationAuc: Record<string, number>;
  baselineBrier: number;
  baselineAuc: number;
  baseRateBrier: number;
  improvementVsBaseline: { mean: number; lo: number; hi: number };
  /** Sensitivitas null-age: fit ulang dengan SEMUA baris null-age
   *  dimasukkan (umur imputasi median PER KOHORT: bertoken pakai median
   *  umur bertoken, pre-token pakai median umur pre-token 59,7w).
   *  n=442 (383 + 52 bertoken null-age + 7 pre-token null-age).
   *  Bila beta berubah besar, fit sensitif terhadap pengecualian
   *  null-age. */
  sensitivityNullAge: {
    nFit: number;
    alpha: Array<number>;
    beta: Record<string, number>;
    logLik: number;
  };
}

export interface BootstrapReport {
  b: number;
  /** Median (lintas 198 pre-token) lebar P10–P90 implied value (joint). */
  medianP10P90Width: number;
  medianJointSd: number;
  medianValSd: number;
  medianHazSd: number;
  /** Fraksi protokol yang memenuhi upper bound
   *  sigma_joint^2 <= (sigma_val + sigma_haz)^2. */
  upperBoundSatisfiedFrac: number;
  /** SD bootstrap koefisien kunci. */
  slopeSd: number;
  betaSd: Record<string, number>;
  /** SD bootstrap alpha hazard (4 periode). */
  alphaSd: Array<number>;
  // TIDAK ada runtimeMs di sini: waktu wall-clock tidak deterministik
  // dan akan merusak byte-identik model.json. Runtime dilaporkan lewat
  // console (main.ts), bukan di artefak JSON.
}

export interface PreTokenPrediction {
  slug: string;
  cohort: string;
  category: string | null;
  tvlUsd: number;
  ageWeeks: number;
  ageImputed: boolean;
  /** E[MC|launch] = TVL x exp(ridge). */
  condMcap: number;
  condMultiple: number;
  pLaunch12w: number;
  pLaunchLifetime: number;
  /** Implied value (ranking board) = pLife x condMcap. */
  impliedValue: number;
  /** EV farm 12 minggu = p12 x condMcap. */
  ev12w: number;
  bootP10: number;
  bootP50: number;
  bootP90: number;
  bootSdJoint: number;
  bootSdVal: number;
  bootSdHaz: number;
}

export interface ModelResult {
  provenance: {
    asOf: string;
    snapshotSha256: string;
    seed: number;
  };
  compDefinition: {
    rule: string;
    nTotal: number;
    nSub1M: number;
    nListedNull: number;
    discrepancyVsPlan: string;
  };
  ridge: RidgeReport;
  hazard: HazardReport;
  bootstrap: BootstrapReport;
  predictions: Array<PreTokenPrediction>;
  /** Perbandingan odds off-list vs watchlist (deskriptif, tanpa
   *  koefisien hardcoded — lihat STEP2-MODEL.md). */
  offListVsWatchlist: {
    meanP12OffList: number;
    meanP12Watchlist: number;
    meanImpliedOffList: number;
    meanImpliedWatchlist: number;
  };
  // TIDAK ada runtimeMs di sini (lihat BootstrapReport): waktu
  // wall-clock tidak deterministik dan akan merusak byte-identik.
}

// ---------------------------------------------------------------------------
// Orkestrator Langkah 2
// ---------------------------------------------------------------------------

export function fitModel(inputs: ModelInputs, snapshotSha256: string): ModelResult {
  const rng = mulberry32(MODEL_SEED);

  // ---- Skema kategori + holdout (terkunci sebelum selection). ----
  const scheme = buildCategoryScheme(inputs.comps);
  const valHold = selectValuationHoldout(inputs.comps);
  const hazHold = selectHazardHoldout(inputs.hazardRows);

  // ---- RIDGE: full fit (91 comps pasca-outlier). ----
  const outFull = applyOutlierRule(inputs.comps);
  const designFull = buildRidgeDesign(outFull.kept, scheme);
  const selFull = ridgeSelectLambda(designFull, RIDGE_LAMBDA_GRID);
  const fitFull = ridgeFit(designFull, selFull.lambda);
  const coef: Record<string, number> = {};
  for (let j = 0; j < designFull.columns.length; j++) coef[designFull.columns[j]] = fitFull.beta[j];

  // ---- RIDGE: training fit (74 comps, holdout dikeluarkan). ----
  const outTrain = applyOutlierRule(valHold.train);
  const designTrain = buildRidgeDesign(outTrain.kept, scheme);
  const selTrain = ridgeSelectLambda(designTrain, RIDGE_LAMBDA_GRID);
  const fitTrain = ridgeFit(designTrain, selTrain.lambda);

  // ---- RIDGE: outer LOO pada 74 training comps. ----
  const looPred: Array<number> = new Array<number>(valHold.train.length).fill(0);
  const looY: Array<number> = valHold.train.map((c) => c.lnMult);
  for (let i = 0; i < valHold.train.length; i++) {
    const rest = valHold.train.filter((_, k) => k !== i);
    const out = applyOutlierRule(rest);
    const d = buildRidgeDesign(out.kept, scheme);
    const sel = ridgeSelectLambda(d, RIDGE_LAMBDA_GRID);
    const f = ridgeFit(d, sel.lambda);
    const row = ridgeRowFor(valHold.train[i].lnTvl, valHold.train[i].category, scheme);
    looPred[i] = ridgePredict(f.beta, row);
  }
  const outerLooRmse = rmse(looPred, looY);

  // ---- RIDGE: walk-forward (hanya comps ber-listed_at, 52). ----
  const datedTrain = valHold.train.filter((c) => c.listedAt !== null).sort((a, b) =>
    a.listedAt !== b.listedAt ? (a.listedAt < b.listedAt ? -1 : 1) : a.slug < b.slug ? -1 : 1,
  );
  const wfFolds: Array<{ trainN: number; testN: number; rmse: number }> = [];
  const wfPred: Array<number> = [];
  const wfY: Array<number> = [];
  const wfCuts: Array<[number, number]> = [
    [26, 13],
    [39, 13],
  ];
  for (const [nTrain, nTest] of wfCuts) {
    const tr = datedTrain.slice(0, nTrain);
    const te = datedTrain.slice(nTrain, nTrain + nTest);
    if (te.length === 0) continue;
    const out = applyOutlierRule(tr);
    const d = buildRidgeDesign(out.kept, scheme);
    const sel = ridgeSelectLambda(d, RIDGE_LAMBDA_GRID);
    const f = ridgeFit(d, sel.lambda);
    const preds: Array<number> = [];
    const ys: Array<number> = [];
    for (const c of te) {
      preds.push(ridgePredict(f.beta, ridgeRowFor(c.lnTvl, c.category, scheme)));
      ys.push(c.lnMult);
    }
    wfFolds.push({ trainN: tr.length, testN: te.length, rmse: rmse(preds, ys) });
    wfPred.push(...preds);
    wfY.push(...ys);
  }
  const wfRmse = wfPred.length > 0 ? rmse(wfPred, wfY) : NaN;

  // ---- RIDGE: holdout (18 comps terbaru, dengan training fit). ----
  const holdPred: Array<number> = [];
  const holdY: Array<number> = [];
  for (const c of valHold.holdout) {
    holdPred.push(ridgePredict(fitTrain.beta, ridgeRowFor(c.lnTvl, c.category, scheme)));
    holdY.push(c.lnMult);
  }
  const holdoutRmse = rmse(holdPred, holdY);
  const noRain = valHold.holdout.map((c, i) => ({ c, i })).filter(({ c }) => c.slug !== "rain");
  const holdoutRmseExclRain = rmse(
    noRain.map(({ i }) => holdPred[i]),
    noRain.map(({ i }) => holdY[i]),
  );

  // ---- RIDGE: placebo (20x shuffle target pada 74 training comps).
  //   R^2 + LOO RMSE dari fit atas target acak (harus ~nol/sederajat
  //   dengan varians target — tidak ada sinyal yang bisa ditemukan).
  const placeboR2: Array<number> = [];
  const placeboLoo: Array<number> = [];
  for (let rep = 0; rep < PLACEBO_REPS; rep++) {
    const shuffled = valHold.train.map((c) => c.lnMult).slice();
    for (let i = shuffled.length - 1; i > 0; i--) {
      const j = Math.floor(rng() * (i + 1));
      const tmp = shuffled[i];
      shuffled[i] = shuffled[j];
      shuffled[j] = tmp;
    }
    const fake = valHold.train.map((c, i) => ({ ...c, lnMult: shuffled[i] }));
    const out = applyOutlierRule(fake);
    const d = buildRidgeDesign(out.kept, scheme);
    const sel = ridgeSelectLambda(d, RIDGE_LAMBDA_GRID);
    const f = ridgeFit(d, sel.lambda);
    placeboR2.push(rSquared(f.fitted, d.y));
    placeboLoo.push(Math.sqrt(f.looMse));
  }

  // ---- RIDGE: ablation (hat-LOO pada 74 training comps). ----
  const ablation: Record<string, number> = {};
  ablation["full"] = Math.sqrt(fitTrain.looMse);
  // Tanpa lnTvl: desain [1, dummy kategori].
  {
    const d = buildRidgeDesignNoSlope(outTrain.kept, scheme);
    const sel = ridgeSelectLambda(d, RIDGE_LAMBDA_GRID);
    ablation["no_lnTvl"] = Math.sqrt(ridgeFit(d, sel.lambda).looMse);
  }
  // Tanpa kategori: desain [1, lnTvl].
  {
    const d = buildRidgeDesignNoCategory(outTrain.kept);
    const sel = ridgeSelectLambda(d, RIDGE_LAMBDA_GRID);
    ablation["no_category"] = Math.sqrt(ridgeFit(d, sel.lambda).looMse);
  }
  // Intercept saja.
  {
    const d = buildRidgeDesignInterceptOnly(outTrain.kept);
    const sel = ridgeSelectLambda(d, RIDGE_LAMBDA_GRID);
    ablation["intercept_only"] = Math.sqrt(ridgeFit(d, sel.lambda).looMse);
  }
  // Baseline + CI perbaikan berpasangan (outer LOO vs mean LOO).
  // Baseline = prediktor mean leave-one-out (bukan mean in-sample),
  // jadi sama-sama out-of-sample dan nilainya cocok dengan ablation
  // "intercept_only" (hat-LOO) — keduanya prediktor mean.
  const totalLnMult = looY.reduce((a, b) => a + b, 0);
  const nLoo = looY.length;
  const basePred = looY.map((y) => (totalLnMult - y) / (nLoo - 1));
  const baseLooRmse = rmse(basePred, looY);
  const diffs = looY.map((y, i) => (basePred[i] - y) * (basePred[i] - y) - (looPred[i] - y) * (looPred[i] - y));
  const impCI = pairedMeanCI(diffs);

  // Sensitivitas sub-$1M: fit ulang hanya pada comps mcap >= $1M.
  const compsGe1M = inputs.comps.filter((c) => c.mcapUsd >= 1_000_000);
  const outGe1M = applyOutlierRule(compsGe1M);
  const designGe1M = buildRidgeDesign(outGe1M.kept, scheme);
  const selGe1M = ridgeSelectLambda(designGe1M, RIDGE_LAMBDA_GRID);
  const fitGe1M = ridgeFit(designGe1M, selGe1M.lambda);
  const sensitivitySub1M = {
    nFit: outGe1M.kept.length,
    slope: fitGe1M.beta[designGe1M.columns.indexOf("lnTvl")],
    intercept: fitGe1M.beta[designGe1M.columns.indexOf("intercept")],
    looRmseHat: Math.sqrt(fitGe1M.looMse),
    rSquared: rSquared(fitGe1M.fitted, designGe1M.y),
  };

  const ridgeReport: RidgeReport = {
    nComps: inputs.comps.length,
    nFit: outFull.kept.length,
    lambda: selFull.lambda,
    looByLambda: selFull.looByLambda,
    coefficients: coef,
    rmse: fitFull.rmse,
    rSquared: rSquared(fitFull.fitted, designFull.y),
    looRmseHat: Math.sqrt(fitFull.looMse),
    outlierRemoved: outFull.rule.removed,
    categoryOwn: scheme.own,
    outerLooRmse,
    wfRmse,
    wfFolds,
    holdoutRmse,
    holdoutRmseExclRain,
    holdoutN: valHold.holdout.length,
    placeboRSquaredMean: mean(placeboR2),
    placeboRSquaredSd: sd(placeboR2),
    placeboLooRmseMean: mean(placeboLoo),
    placeboLooRmseSd: sd(placeboLoo),
    ablation,
    baselineLooRmse: baseLooRmse,
    improvementVsBaseline: { mean: impCI.mean, lo: impCI.lo, hi: impCI.hi },
    sensitivitySub1M,
  };

  // ---- HAZARD: fit penuh (383 berumur diketahui) + training (365). ----
  const medianChg = median(
    inputs.hazardRows.filter((r) => r.chg7dW !== null).map((r) => r.chg7dW as number),
  );
  const hazFullData = buildHazardFitData(inputs.hazardRows, medianChg);
  const hazFull = hazardFit(hazFullData);
  const hazTrainRows = inputs.hazardRows.filter((r) => !hazHold.holdout.some((h) => h.slug === r.slug));
  const hazTrainData = buildHazardFitData(hazTrainRows, medianChg);
  const hazTrain = hazardFit(hazTrainData);

  const thetaTrain: HazardTheta = hazTrain.theta;
  const predF = (rows: Array<HazardRow>, theta: HazardTheta): Array<number> =>
    rows.map((r) => {
      const x = [
        r.lnTvl,
        r.chg7dW === null ? medianChg : r.chg7dW,
        r.lnChains,
      ];
      return hazardSurvival(theta, x, r.ageWeeks ?? inputs.medianPreTokenAgeWeeks).f;
    });

  const hazTrainRowsKnown = hazTrainRows.filter((r) => r.ageWeeks !== null);
  const trainPred = predF(hazTrainRowsKnown, thetaTrain);
  const trainY = hazTrainRowsKnown.map((r) => r.launched);
  const brierInSample = brierScore(trainPred, trainY);
  const aucInSample = aucScore(trainPred, trainY);
  const logLoss = (pred: Array<number>, y: Array<number>): number => {
    let s = 0;
    for (let i = 0; i < y.length; i++) {
      const p = Math.min(Math.max(pred[i], 1e-9), 1 - 1e-9);
      s += y[i] === 1 ? -Math.log(p) : -Math.log(1 - p);
    }
    return s / y.length;
  };

  // ---- HAZARD: outer LOO pada 365 (warm start). ----
  const looPredH: Array<number> = new Array<number>(hazTrainRowsKnown.length).fill(0);
  for (let i = 0; i < hazTrainRowsKnown.length; i++) {
    const rest = hazTrainRowsKnown.filter((_, k) => k !== i);
    const d = buildHazardFitData(rest, medianChg);
    const f = hazardFitWarm(d, thetaTrain, NEWTON_BOOTSTRAP_MAX_ITER);
    const r = hazTrainRowsKnown[i];
    const x = [r.lnTvl, r.chg7dW === null ? medianChg : r.chg7dW, r.lnChains];
    looPredH[i] = hazardSurvival(f.theta, x, r.ageWeeks as number).f;
  }
  const looBrier = brierScore(looPredH, trainY);
  const looAuc = aucScore(looPredH, trainY);
  const looLogLoss = logLoss(looPredH, trainY);

  // ---- HAZARD: walk-forward (urut listed_at menaik = umur menurun). ----
  const hazSorted = hazTrainRowsKnown.slice().sort((a, b) => (b.ageWeeks as number) - (a.ageWeeks as number));
  const hazWfFolds: Array<{ trainN: number; testN: number; brier: number; auc: number }> = [];
  const hazWfPred: Array<number> = [];
  const hazWfY: Array<number> = [];
  const hazWfCuts: Array<[number, number]> = [
    [182, 91],
    [273, 92],
  ];
  for (const [nTrain, nTest] of hazWfCuts) {
    const tr = hazSorted.slice(0, nTrain);
    const te = hazSorted.slice(nTrain, nTrain + nTest);
    if (te.length === 0) continue;
    const d = buildHazardFitData(tr, medianChg);
    const f = hazardFitWarm(d, thetaTrain, NEWTON_BOOTSTRAP_MAX_ITER);
    const preds = predF(te, f.theta);
    const ys = te.map((r) => r.launched);
    hazWfFolds.push({ trainN: tr.length, testN: te.length, brier: brierScore(preds, ys), auc: aucScore(preds, ys) });
    hazWfPred.push(...preds);
    hazWfY.push(...ys);
  }
  const wfBrierH = hazWfPred.length > 0 ? brierScore(hazWfPred, hazWfY) : NaN;
  const wfAucH = hazWfPred.length > 0 ? aucScore(hazWfPred, hazWfY) : NaN;

  // ---- HAZARD: holdout (18 terbaru, umur >= 12w). ----
  const holdRowsKnown = hazHold.holdout.filter((r) => r.ageWeeks !== null);
  const holdPredH = predF(holdRowsKnown, thetaTrain);
  const holdYH = holdRowsKnown.map((r) => r.launched);
  const holdoutBrierH = brierScore(holdPredH, holdYH);
  const holdoutAucH = aucScore(holdPredH, holdYH);
  const holdoutLogLossH = logLoss(holdPredH, holdYH);

  // ---- HAZARD: placebo (20x shuffle label, evaluasi vs label SHUFFLE
  //   in-sample). WAJIB vs label shuffle, BUKAN vs label asli: model
  //   yang di-fit pada label acak tetap memprediksi naik dengan umur
  //   (hazard periode-1 menyesuaikan base rate ~52%), dan label asli
  //   juga naik dengan umur — evaluasi vs label asli memberi AUC ~0.59
  //   semu (confound tren umur), bukan sinyal. Vs label shuffle,
  //   AUC ~0.53 = bias overfitting in-sample 7 parameter/365 titik.
  const placeboAuc: Array<number> = [];
  const placeboBrier: Array<number> = [];
  for (let rep = 0; rep < PLACEBO_REPS; rep++) {
    const ys = trainY.slice();
    for (let i = ys.length - 1; i > 0; i--) {
      const j = Math.floor(rng() * (i + 1));
      const tmp = ys[i];
      ys[i] = ys[j];
      ys[j] = tmp;
    }
    const fakeData: HazardFitData = {
      x: hazTrainData.x,
      y: ys,
      age: hazTrainData.age,
      n: hazTrainData.n,
      m: hazTrainData.m,
    };
    const f = hazardFit(fakeData);
    const preds = predF(hazTrainRowsKnown, f.theta);
    placeboAuc.push(aucScore(preds, ys));
    placeboBrier.push(brierScore(preds, ys));
  }

  // ---- HAZARD: ablation (5-fold CV Brier) + baseline. ----
  const hazAblationBrier: Record<string, number> = {};
  const hazAblationAuc: Record<string, number> = {};
  const kfold = 5;
  const foldOf = (i: number): number => i % kfold;
  // Urutan deterministik: by slug (agar fold stabil).
  const hazOrder = hazTrainRowsKnown
    .map((r, i) => ({ r, i }))
    .sort((a, b) => (a.r.slug < b.r.slug ? -1 : 1));
  const cvBrier = (keep: Array<number>): { brier: number; auc: number } => {
    const preds: Array<number> = new Array<number>(hazTrainRowsKnown.length).fill(0);
    for (let fold = 0; fold < kfold; fold++) {
      const trIdx = hazOrder.filter((o) => foldOf(o.i) !== fold).map((o) => o.r);
      const teIdx = hazOrder.filter((o) => foldOf(o.i) === fold).map((o) => o.r);
      const d = buildHazardFitDataSubset(trIdx, medianChg, keep);
      const f = hazardFit(d);
      const teData = buildHazardFitDataSubset(teIdx, medianChg, keep);
      for (let k = 0; k < teIdx.length; k++) {
        const x = teData.x[k];
        const thetaK: HazardTheta = { alpha: f.theta.alpha, beta: f.theta.beta };
        preds[hazTrainRowsKnown.indexOf(teIdx[k])] = hazardSurvival(thetaK, x, teData.age[k]).f;
      }
    }
    return { brier: brierScore(preds, trainY), auc: aucScore(preds, trainY) };
  };
  const fullCV = cvBrier([0, 1, 2]);
  hazAblationBrier["full"] = fullCV.brier;
  hazAblationAuc["full"] = fullCV.auc;
  const noTvl = cvBrier([1, 2]);
  hazAblationBrier["no_lnTvl"] = noTvl.brier;
  hazAblationAuc["no_lnTvl"] = noTvl.auc;
  const noChg = cvBrier([0, 2]);
  hazAblationBrier["no_chg7dW"] = noChg.brier;
  hazAblationAuc["no_chg7dW"] = noChg.auc;
  const noChains = cvBrier([0, 1]);
  hazAblationBrier["no_lnChains"] = noChains.brier;
  hazAblationAuc["no_lnChains"] = noChains.auc;
  const intOnly = cvBrier([]);
  hazAblationBrier["intercept_only"] = intOnly.brier;
  hazAblationAuc["intercept_only"] = intOnly.auc;
  // Baseline: intercept-only + base rate (leave-one-out, bukan
  // in-sample) — sama-sama out-of-sample dengan looPredH.
  const baseRate = mean(trainY);
  const baseRateBrier = brierScore(trainY.map(() => baseRate), trainY);
  const totalY = trainY.reduce((a, b) => a + b, 0);
  const nTrainY = trainY.length;
  const basePredH = trainY.map((y) => (totalY - y) / (nTrainY - 1));
  const baseLooBrierH = brierScore(basePredH, trainY);
  const diffsH = trainY.map((y, i) => (basePredH[i] - y) * (basePredH[i] - y) - (looPredH[i] - y) * (looPredH[i] - y));
  const impCIH = pairedMeanCI(diffsH);

  // Sensitivitas null-age: fit ulang dengan SEMUA baris null-age
  // dimasukkan (umur imputasi median PER KOHORT — bukan satu median
  // global). Baris null-age dibuang dari fit utama; di sini disertakan
  // untuk menguji apakah pengecualian itu mengubah beta. n=442
  // (383 berumur diketahui + 52 bertoken null-age + 7 pre-token
  // null-age).
  const medianAgeLive = median(
    inputs.hazardRows.filter((r) => r.launched === 1 && r.ageWeeks !== null).map((r) => r.ageWeeks as number),
  );
  const medianAgePre = inputs.medianPreTokenAgeWeeks;
  const hazRowsWithNullAge: Array<HazardRow> = inputs.hazardRows.map((r) => ({
    ...r,
    ageWeeks:
      r.ageWeeks === null
        ? r.launched === 1
          ? medianAgeLive
          : medianAgePre
        : r.ageWeeks,
  }));
  const hazSensData = buildHazardFitData(hazRowsWithNullAge, medianChg);
  const hazSens = hazardFit(hazSensData);
  const sensitivityNullAge = {
    nFit: hazSensData.n,
    alpha: hazSens.theta.alpha,
    beta: {
      lnTvl: hazSens.theta.beta[0],
      chg7dW: hazSens.theta.beta[1],
      lnChains: hazSens.theta.beta[2],
    },
    logLik: hazSens.logLik,
  };

  const hazardReport: HazardReport = {
    nFit: hazFullData.n,
    nTrain: hazTrainData.n,
    alpha: hazFull.theta.alpha,
    beta: {
      lnTvl: hazFull.theta.beta[0],
      chg7dW: hazFull.theta.beta[1],
      lnChains: hazFull.theta.beta[2],
    },
    logLik: hazFull.logLik,
    iterations: hazFull.iterations,
    gradNorm: hazFull.gradNorm,
    converged: hazFull.converged,
    brierInSample,
    aucInSample,
    looBrier,
    looAuc,
    looLogLoss,
    wfBrier: wfBrierH,
    wfAuc: wfAucH,
    wfFolds: hazWfFolds,
    holdoutBrier: holdoutBrierH,
    holdoutAuc: holdoutAucH,
    holdoutLogLoss: holdoutLogLossH,
    holdoutN: holdRowsKnown.length,
    holdoutPositives: holdYH.reduce((a, b) => a + b, 0),
    placeboAucMean: mean(placeboAuc),
    placeboAucSd: sd(placeboAuc),
    placeboBrierMean: mean(placeboBrier),
    placeboBrierSd: sd(placeboBrier),
    ablationBrier: hazAblationBrier,
    ablationAuc: hazAblationAuc,
    baselineBrier: baseLooBrierH,
    baselineAuc: aucScore(trainY.map(() => baseRate), trainY),
    baseRateBrier,
    improvementVsBaseline: { mean: impCIH.mean, lo: impCIH.lo, hi: impCIH.hi },
    sensitivityNullAge,
  };

  // ---- BOOTSTRAP B=500 (joint / val-only / haz-only). ----
  const thetaFullHaz = hazFull.theta;
  const betaFullRidge = fitFull.beta;
  const bootJoint: Array<Array<number>> = inputs.preToken.map(() => []);
  const bootVal: Array<Array<number>> = inputs.preToken.map(() => []);
  const bootHaz: Array<Array<number>> = inputs.preToken.map(() => []);
  const bootSlopes: Array<number> = [];
  const bootBetas: Array<Array<number>> = [[], [], []];
  const bootAlphas: Array<Array<number>> = [[], [], [], []];
  const rngBoot = mulberry32(MODEL_SEED + 1);
  for (let b = 0; b < BOOTSTRAP_B; b++) {
    // Resample independen: 74 training comps + 365 training protokol.
    const resampleComps: Array<PricedComp> = [];
    for (let i = 0; i < valHold.train.length; i++) {
      resampleComps.push(valHold.train[Math.floor(rngBoot() * valHold.train.length)]);
    }
    const resampleHazRows: Array<HazardRow> = [];
    for (let i = 0; i < hazTrainRowsKnown.length; i++) {
      resampleHazRows.push(hazTrainRowsKnown[Math.floor(rngBoot() * hazTrainRowsKnown.length)]);
    }
    // Ridge bootstrap (grid kasar).
    const outB = applyOutlierRule(resampleComps);
    const dB = buildRidgeDesign(outB.kept, scheme);
    const selB = ridgeSelectLambda(dB, RIDGE_LAMBDA_GRID_BOOTSTRAP);
    const fB = ridgeFit(dB, selB.lambda);
    // Hazard bootstrap (warm start dari training fit).
    const dHB = buildHazardFitData(resampleHazRows, medianChg);
    const fHB = hazardFitWarm(dHB, thetaTrain, NEWTON_BOOTSTRAP_MAX_ITER);
    bootSlopes.push(fB.beta[1]);
    for (let m = 0; m < 3; m++) bootBetas[m].push(fHB.theta.beta[m]);
    for (let j = 0; j < 4; j++) bootAlphas[j].push(fHB.theta.alpha[j]);
    // Prediksi 3 varian per pre-token.
    for (let k = 0; k < inputs.preToken.length; k++) {
      const t = inputs.preToken[k];
      const row = ridgeRowFor(t.lnTvl, t.category, scheme);
      const x = [t.lnTvl, t.chg7dW === null ? medianChg : t.chg7dW, t.lnChains];
      const condBoot = t.tvlUsd * Math.exp(ridgePredict(fB.beta, row));
      const condFull = t.tvlUsd * Math.exp(ridgePredict(betaFullRidge, row));
      const pLifeBoot = hazardPLaunchLifetime(fHB.theta, x, t.ageWeeks);
      const pLifeFull = hazardPLaunchLifetime(thetaFullHaz, x, t.ageWeeks);
      bootJoint[k].push(pLifeBoot * condBoot);
      bootVal[k].push(pLifeFull * condBoot);
      bootHaz[k].push(pLifeBoot * condFull);
    }
  }

  // ---- Prediksi final (full fits) + interval bootstrap. ----
  const predictions: Array<PreTokenPrediction> = [];
  let upperOk = 0;
  const widths: Array<number> = [];
  const sdJ: Array<number> = [];
  const sdV: Array<number> = [];
  const sdH: Array<number> = [];
  for (let k = 0; k < inputs.preToken.length; k++) {
    const t = inputs.preToken[k];
    const row = ridgeRowFor(t.lnTvl, t.category, scheme);
    const condMult = Math.exp(ridgePredict(betaFullRidge, row));
    const condMcap = t.tvlUsd * condMult;
    const x = [t.lnTvl, t.chg7dW === null ? medianChg : t.chg7dW, t.lnChains];
    const p12 = hazardPLaunch12w(thetaFullHaz, x, t.ageWeeks);
    const pLife = hazardPLaunchLifetime(thetaFullHaz, x, t.ageWeeks);
    const jSorted = bootJoint[k].slice().sort((a, b) => a - b);
    const vSorted = bootVal[k].slice().sort((a, b) => a - b);
    const hSorted = bootHaz[k].slice().sort((a, b) => a - b);
    const p10 = quantile(jSorted, 0.1);
    const p50 = quantile(jSorted, 0.5);
    const p90 = quantile(jSorted, 0.9);
    const sJ = sd(bootJoint[k]);
    const sV = sd(bootVal[k]);
    const sH = sd(bootHaz[k]);
    widths.push(p90 - p10);
    sdJ.push(sJ);
    sdV.push(sV);
    sdH.push(sH);
    if (sJ * sJ <= (sV + sH) * (sV + sH) + 1e-12) upperOk++;
    predictions.push({
      slug: t.slug,
      cohort: t.cohort,
      category: t.category,
      tvlUsd: t.tvlUsd,
      ageWeeks: t.ageWeeks,
      ageImputed: t.ageImputed,
      condMcap,
      condMultiple: condMult,
      pLaunch12w: p12,
      pLaunchLifetime: pLife,
      impliedValue: pLife * condMcap,
      ev12w: p12 * condMcap,
      bootP10: p10,
      bootP50: p50,
      bootP90: p90,
      bootSdJoint: sJ,
      bootSdVal: sV,
      bootSdHaz: sH,
    });
  }

  const bootstrapReport: BootstrapReport = {
    b: BOOTSTRAP_B,
    medianP10P90Width: median(widths),
    medianJointSd: median(sdJ),
    medianValSd: median(sdV),
    medianHazSd: median(sdH),
    upperBoundSatisfiedFrac: upperOk / inputs.preToken.length,
    slopeSd: sd(bootSlopes),
    betaSd: {
      lnTvl: sd(bootBetas[0]),
      chg7dW: sd(bootBetas[1]),
      lnChains: sd(bootBetas[2]),
    },
    alphaSd: [sd(bootAlphas[0]), sd(bootAlphas[1]), sd(bootAlphas[2]), sd(bootAlphas[3])],
  };

  // ---- Perbandingan off-list vs watchlist (deskriptif). ----
  const offList = predictions.filter((p) => p.cohort === "OFF_LIST");
  const watchlist = predictions.filter((p) => p.cohort === "WATCHLIST");
  const offListVsWatchlist = {
    meanP12OffList: mean(offList.map((p) => p.pLaunch12w)),
    meanP12Watchlist: mean(watchlist.map((p) => p.pLaunch12w)),
    meanImpliedOffList: mean(offList.map((p) => p.impliedValue)),
    meanImpliedWatchlist: mean(watchlist.map((p) => p.impliedValue)),
  };

  // ---- Definisi priced comps (dokumentasi selisih vs rencana). ----
  const nSub1M = inputs.comps.filter((c) => c.mcapUsd < 1_000_000).length;
  const nListedNull = inputs.comps.filter((c) => c.listedAt === null).length;

  return {
    provenance: { asOf: inputs.asOf, snapshotSha256, seed: MODEL_SEED },
    compDefinition: {
      rule: "bertoken + bersih (bukan kategori eksklusi/nama-flag) + mcap_usd > 0; outlier |ln(mult)-median| > 3x1.4826xMAD dibuang dari fit (1: rain, ada di holdout valuasi)",
      nTotal: inputs.comps.length,
      nSub1M,
      nListedNull,
      discrepancyVsPlan:
        "Rencana v6.1 mengklaim 110 -> 98 priced comps; hitungan terverifikasi: 92 (bertoken bersih mcap>0) / 102 (bertoken bersih mcap non-null) / 70 (92 + listed_at non-null). Tidak ada definisi yang menghasilkan 110 atau 98. Dipakai 92 (91 pasca-outlier). Selisih didokumentasikan, TIDAK dipaksa cocok.",
    },
    ridge: ridgeReport,
    hazard: hazardReport,
    bootstrap: bootstrapReport,
    predictions,
    offListVsWatchlist,
  };
}

/** Desain ridge tanpa kolom slope lnTvl (untuk ablation). */
function buildRidgeDesignNoSlope(
  comps: Array<PricedComp>,
  scheme: CategoryScheme,
): RidgeDesign {
  const groups: Array<string> = scheme.own.concat([scheme.otherName]);
  const columns: Array<string> = ["intercept"].concat(groups.map((g) => `cat:${g}`));
  const penalized: Array<number> = [0].concat(groups.map(() => 1));
  const x: Array<Array<number>> = [];
  const y: Array<number> = [];
  for (const c of comps) {
    const g = categoryGroup(c.category, scheme);
    const row: Array<number> = [1];
    for (const grp of groups) row.push(grp === g ? 1 : 0);
    x.push(row);
    y.push(c.lnMult);
  }
  return { x, y, columns, penalized };
}

/** Desain ridge tanpa dummy kategori (untuk ablation). */
function buildRidgeDesignNoCategory(comps: Array<PricedComp>): RidgeDesign {
  const x: Array<Array<number>> = [];
  const y: Array<number> = [];
  for (const c of comps) {
    x.push([1, c.lnTvl]);
    y.push(c.lnMult);
  }
  return { x, y, columns: ["intercept", "lnTvl"], penalized: [0, 0] };
}

/** Desain ridge intercept saja (untuk ablation/baseline). */
function buildRidgeDesignInterceptOnly(comps: Array<PricedComp>): RidgeDesign {
  const x: Array<Array<number>> = [];
  const y: Array<number> = [];
  for (const c of comps) {
    x.push([1]);
    y.push(c.lnMult);
  }
  return { x, y, columns: ["intercept"], penalized: [0] };
}

/** HazardFitData dengan subset kovariat (indeks ke [lnTvl, chg7dW,
 *  lnChains]). Untuk ablation hazard. */
function buildHazardFitDataSubset(
  rows: Array<HazardRow>,
  medianChg7dW: number,
  keep: Array<number>,
): HazardFitData {
  const x: Array<Array<number>> = [];
  const y: Array<number> = [];
  const age: Array<number> = [];
  for (const r of rows) {
    if (r.ageWeeks === null) continue;
    const full = [
      r.lnTvl,
      r.chg7dW === null ? medianChg7dW : r.chg7dW,
      r.lnChains,
    ];
    x.push(keep.map((k) => full[k]));
    y.push(r.launched);
    age.push(r.ageWeeks);
  }
  return { x, y, age, n: x.length, m: keep.length };
}
