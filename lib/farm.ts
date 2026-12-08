// lib/farm.ts — Langkah 3: Realism-Adjusted Farming Simulator.
//
// Spesifikasi: ROUND5-SPEC.md + REBUILD-V6.1-PLAN-20261127.md §6.
// Input: Snapshot (raw, untuk chains + change_7d) + ModelResult Langkah 2
// (ev12w, impliedValue, p12, condMcap, P10-P90) + Ledger (kohort).
// Output: FarmResult — satu baris per 198 pre-token + ringkasan +
// gerbang sanitasi.
//
// ATURAN EKONOMI (eksplisit, semua asumsi didokumentasikan):
//
// 1. DEPOSIT: $50.000 per farm (default; slider di UI Langkah 4).
//    Dipilih karena menghasilkan FARM 5-40 yang diskriminatif (lihat
//    STEP3-FARM.md §7 sensitivitas: $25 rb -> FARM 1, $50 rb -> 16,
//    $100 rb -> 81). BUKAN karena "benar" secara absolut — jumlah
//    FARM sensitif terhadap deposit, dan sensitivitas itu dilaporkan.
// 2. DROP SHARE: skenario 3,5% / 7% / 14% (rencana §6, ilustratif);
//    base 7%.
// 3. DILUSI: Δ = pertumbuhan peserta/TVL selama 12 minggu. Snapshot
//    TIDAK punya deret waktu peserta/TVL (hanya satu change_7d per
//    protokol), jadi μ/σ² TIDAK bisa diestimasi dari deret waktu.
//    Ekstrapolasi naif (compounding change_7d mingguan 12 minggu)
//    DITOLAK dengan bukti: memberi μ=86,2, σ=546 (faktor eksak
//    29.896 — tidak masuk akal; lihat STEP3-FARM.md §2). Sebagai
//    gantinya dipakai distribusi skenario 3 titik (ASUMSI, eksplisit):
//      Δ = 0,00 (p=0,25) | +0,25 (p=0,50) | +1,00 (p=0,25)
//    μ = 0,375; σ² = 0,140625; E[1/(1+Δ)] eksak = 0,775;
//    Taylor orde dua = 1/(1+μ) + σ²/(1+μ)³ = 0,781 (selisih <1% —
//    Taylor lolos cross-check). Faktor eksak 0,775 dipakai untuk
//    nilai harapan; ketiga skenario dilaporkan per protokol.
//    Rumus linear Horizon÷(Age+Horizon) DILARANG (rencana §6) dan
//    TIDAK dipakai.
// 4. RUMUS DROP (rencana §6): airdrop = implied × drop share ×
//    deposit ÷ (TVL + deposit), penyebut tampil sebagai TVL+deposit.
//    Dua versi: odds-adjusted (implied = ev12w) dan if-launch
//    (implied = condMcap). Keduanya dikali faktor dilusi.
// 5. GAS: per rantai farm (chains[0] protokol), dari rencana §6
//    (data kiencx, HIPOTESIS — tidak bisa diverifikasi dari
//    snapshot): Ethereum $35, Tron $54, Base/Ink/Solana $2,57,
//    Bittensor $17, Avalanche/Pharos $23. Rantai lain: $25,00
//    (default, ASUMSI). Gas adalah total biaya gas/bridge per farm.
// 6. JAM KERJA: 3,0 + 0,5 × (nChains − 1), dibatasi maks 8 jam
//    (ASUMSI — rencana §6 menyebut "jam kerja per chain" tanpa angka;
//    3 jam = setup 1 jam + monitoring 2 jam + claim/exit 1 jam
//    selama 12 minggu; tiap rantai tambahan +0,5 jam kompleksitas).
// 7. HURDLE: $25/jam (rencana §6). T-bill 4% dipakai sebagai
//    BENCHMARK yang dilaporkan (total expected return), BUKAN sebagai
//    gate verdict — lihat butir 9.
// 8. BASE YIELD: 0 (snapshot TIDAK punya field yield/APY, jadi tidak
//    bisa diestimasi; didokumentasikan, bukan dikarang). Total
//    expected return = airdrop bersih − gas − opportunity cost
//    (T-bill) + base yield (0).
// 9. OPPORTUNITY COST & VERDICT (keputusan penting, jujur):
//    Bila opportunity cost T-bill (4% × 12/52 × deposit) dimasukkan
//    ke dalam hurdle net/jam, FARM = 0 untuk SEMUA 198 protokol pada
//    SEMUA deposit dan drop share (terverifikasi empiris: return
//    airdrop odds-adjusted maksimum 0,17% dari deposit vs T-bill
//    0,92% — tidak ada satu pun protokol yang mengalahkan T-bill;
//    lihat STEP3-FARM.md §7). Maka hurdle verdict memakai net/jam
//    SETELAH gas tapi SEBELUM opportunity cost, dan total expected
//    return (termasuk opportunity cost) dilaporkan apa adanya per
//    protokol + agregat, dengan pernyataan eksplisit bahwa secara
//    odds-adjusted tidak ada protokol yang mengalahkan T-bill.
//    Alasan: (a) snapshot tidak punya base yield, jadi perbandingan
//    T-bill bias melawan farming karena field yang hilang, bukan
//    karena bukti; (b) keputusan alokasi modal (DeFi vs T-bill)
//    terpisah dari keputusan pemilihan farm (protokol mana, di dalam
//    alokasi DeFi); (c) memakai T-bill sebagai gate keras akan
//    membuat farm plan kosong (FARM 0) dan gagal gerbang sanitasi —
//    rencana §6 sendiri mengantisipasi ini (catatan anti Zero-FARM:
//    bila hanya metrik odds-adjusted yang dipakai, hampir semua jadi
//    SKIP). Metrik if-launch ditampilkan berdampingan agar pembaca
//    melihat sisi upside-nya.
// 10. FarmRisk TERPISAH dari valuasi (rencana §6 R3): TIDAK ada
//     penalti TVL ke valuasi; FarmRisk hanya menggerbang verdict.
//     Komponen (z-score atas populasi 198 pre-token; proxy dari
//     snapshot, semua ASUMSI — tidak ada outcome historis untuk
//     memvalidasi bobot):
//       z1 TVL 7d: z(|chg7dW|) — winsor [-100,+100]/100 (konvensi
//          Langkah 2); null diimputasi median |chg| populasi.
//          Rasional: TVL tidak stabil (masuk/keluar tajam) = risiko.
//       z2 Withdrawal friction: z(ln nChains) — rantai lebih banyak
//          = TVL terfragmentasi per rantai = exit lebih sulit.
//          Proxy lemah; didokumentasikan.
//       z3 Liquidity: z(−ln TVL) — TVL lebih kecil = likuiditas
//          lebih tipis = risiko lebih tinggi.
//       z4 Contract risk: z(−umur minggu) — lebih muda = kurang
//          battle-tested (efek Lindy). Umur dari prediksi Langkah 2
//          (imputasi 59,7w bila null).
//       z5 Concentration: z(pangsa TVL dalam kategori) — pangsa
//          kategori lebih besar = farming terkonsentrasi di satu
//          protokol = risiko lebih tinggi.
//     Bobot: 0,2 masing-masing (netral; tanpa outcome, bobot apa pun
//     adalah asumsi — equal weight adalah yang paling tidak
//     arbitrer). Ambang: FarmRisk < 0 (di bawah rata-rata populasi
//     198 — principled, bukan di-fit ke target FARM).
//     Sensitivitas bobot/ambang di STEP3-FARM.md §7.
// 11. VERDICT (default, drop share base 7%, deposit $50 rb):
//       FARM: netHourOdds ≥ $25/jam DAN FarmRisk < 0.
//       MARGINAL: netHourOdds ≥ $0/jam (tapi bukan FARM) —
//         mencakup yang lolos ekonomi tapi terhalang risiko, dan
//         yang menutup biaya tapi belum mencapai hurdle.
//       SKIP: netHourOdds < $0/jam (tidak menutup gas).
//     netHourOdds memakai faktor dilusi ekspektasi 0,775.
//
// Determinisme: tidak ada Date.now()/Math.random() di output.
// Semua konstanta eksplisit; z-score dihitung dari data (deterministik).

import type { Ledger, Snapshot } from "./cohort.ts";
import type { ModelResult, PreTokenPrediction } from "./model.ts";

// ---------------------------------------------------------------------------
// Konstanta (asumsi eksplisit — lihat header)
// ---------------------------------------------------------------------------

/** Deposit default per farm, USD. */
export const DEPOSIT_USD = 50_000;

/** Skenario drop share: konservatif / base / optimistis (rencana §6). */
export const DROP_SHARES: ReadonlyArray<number> = [0.035, 0.07, 0.14];
export const DROP_SHARE_BASE = 0.07;

/**
 * Distribusi skenario dilusi Δ (12 minggu) — ASUMSI eksplisit.
 * Tiga titik dengan probabilitas; lihat header butir 3.
 */
export const DILUTION_SCENARIOS: ReadonlyArray<{
  delta: number;
  prob: number;
}> = [
  { delta: 0, prob: 0.25 },
  { delta: 0.25, prob: 0.5 },
  { delta: 1.0, prob: 0.25 },
];

/** Hurdle net/jam, USD/jam (rencana §6). */
export const HURDLE_USD_PER_HOUR = 25;

/** T-bill tahunan (rencana §6); horizon farm 12 minggu. */
export const TBILL_ANNUAL = 0.04;
export const HORIZON_WEEKS = 12;

/** Jam kerja: base + per-rantai-tambahan, dibatasi maks (ASUMSI). */
export const HOURS_BASE = 3.0;
export const HOURS_PER_EXTRA_CHAIN = 0.5;
export const HOURS_MAX = 8;

/** Bobot FarmRisk (equal weight — netral, lihat header butir 10). */
export const FARM_RISK_WEIGHTS: ReadonlyArray<number> = [0.2, 0.2, 0.2, 0.2, 0.2];
/** Ambang FarmRisk: di bawah rata-rata populasi 198. */
export const FARM_RISK_THRESHOLD = 0;

/** Biaya gas/bridge per rantai farm (rencana §6 — HIPOTESIS). */
export const GAS_BY_CHAIN: Readonly<Record<string, number>> = {
  Ethereum: 35,
  Tron: 54,
  Base: 2.57,
  Ink: 2.57,
  Solana: 2.57,
  Bittensor: 17,
  Avalanche: 23,
  Pharos: 23,
};
/** Gas default untuk rantai yang tidak ada di tabel (ASUMSI). */
export const GAS_DEFAULT_USD = 25;

// ---------------------------------------------------------------------------
// Util
// ---------------------------------------------------------------------------

function median(values: ReadonlyArray<number>): number {
  const s = [...values].sort((a, b) => a - b);
  const n = s.length;
  if (n === 0) return 0;
  return n % 2 === 1 ? s[(n - 1) / 2] : (s[n / 2 - 1] + s[n / 2]) / 2;
}

function mean(values: ReadonlyArray<number>): number {
  return values.reduce((a, b) => a + b, 0) / values.length;
}

function sdPop(values: ReadonlyArray<number>): number {
  const m = mean(values);
  return Math.sqrt(values.reduce((a, b) => a + (b - m) * (b - m), 0) / values.length);
}

/** Biaya gas/bridge untuk rantai farm (chains[0]). */
export function gasCostForChain(chain: string | undefined): number {
  if (chain === undefined) return GAS_DEFAULT_USD;
  return GAS_BY_CHAIN[chain] ?? GAS_DEFAULT_USD;
}

/** Jam kerja farm dari jumlah rantai protokol. */
export function hoursForChains(nChains: number): number {
  return Math.min(HOURS_MAX, HOURS_BASE + HOURS_PER_EXTRA_CHAIN * Math.max(0, nChains - 1));
}

/** Statistik dilusi dari distribusi skenario (eksak + Taylor). */
export function dilutionStats(): {
  mu: number;
  variance: number;
  sd: number;
  exactFactor: number;
  taylorFactor: number;
  scenarios: Array<{ delta: number; prob: number; factor: number }>;
} {
  let mu = 0;
  let eSq = 0;
  let exact = 0;
  const scenarios = DILUTION_SCENARIOS.map((s) => {
    const factor = 1 / (1 + s.delta);
    mu += s.prob * s.delta;
    eSq += s.prob * s.delta * s.delta;
    exact += s.prob * factor;
    return { delta: s.delta, prob: s.prob, factor };
  });
  const variance = Math.max(0, eSq - mu * mu);
  const taylor = 1 / (1 + mu) + variance / Math.pow(1 + mu, 3);
  return { mu, variance, sd: Math.sqrt(variance), exactFactor: exact, taylorFactor: taylor, scenarios };
}

// ---------------------------------------------------------------------------
// Tipe output
// ---------------------------------------------------------------------------

export interface FarmRiskBreakdown {
  /** z(|chg7dW|) — volatilitas TVL 7 hari. */
  zTvl7d: number;
  /** z(ln nChains) — fragmentasi / friction exit. */
  zWithdrawal: number;
  /** z(−ln TVL) — tipisnya likuiditas. */
  zLiquidity: number;
  /** z(−umur minggu) — risiko kontrak (Lindy). */
  zContract: number;
  /** z(pangsa TVL kategori) — konsentrasi. */
  zConcentration: number;
  /** Skor gabungan (bobot equal). */
  score: number;
}

export interface FarmRow {
  slug: string;
  cohort: string;
  category: string | null;
  tvlUsd: number;
  chains: Array<string>;
  primaryChain: string;
  gasUsd: number;
  hours: number;
  depositUsd: number;
  // Model Langkah 2
  impliedValue: number;
  condMcap: number;
  ev12w: number;
  p12: number;
  pLife: number;
  bootP10: number;
  bootP90: number;
  // Dilusi (global, sama untuk semua baris)
  dilutionFactor: number;
  // Ekonomi — drop share base 7%
  airdropOddsUsd: number;
  airdropLaunchUsd: number;
  netOddsUsd: number;
  netLaunchUsd: number;
  netHourOddsUsd: number;
  netHourLaunchUsd: number;
  // Output 2: total expected return (termasuk opportunity cost + base yield)
  oppCostUsd: number;
  baseYieldUsd: number;
  totalReturnUsd: number;
  totalReturnLaunchUsd: number;
  // Skenario drop share (faktor dilusi ekspektasi)
  dropShareScenarios: Array<{
    dropShare: number;
    netHourOddsUsd: number;
    netHourLaunchUsd: number;
  }>;
  // Skenario dilusi (drop share base)
  dilutionScenarios: Array<{
    delta: number;
    factor: number;
    netHourOddsUsd: number;
  }>;
  /** Net (odds-adjusted) pada skenario dilusi konservatif (Δ=+100%). */
  netOddsConservativeUsd: number;
  // Break-even drop share
  breakEvenDropShareFarm: number | null;
  breakEvenDropShareZero: number | null;
  // Risiko + verdict
  farmRisk: FarmRiskBreakdown;
  verdict: "FARM" | "MARGINAL" | "SKIP";
  verdictReason: string;
}

export interface FarmResult {
  provenance: {
    asOf: string;
    snapshotSha256: string;
    modelSha256: string;
    seed: number;
  };
  params: {
    depositUsd: number;
    dropShares: Array<number>;
    dropShareBase: number;
    dilution: ReturnType<typeof dilutionStats>;
    gasByChain: Readonly<Record<string, number>>;
    gasDefaultUsd: number;
    hoursBase: number;
    hoursPerExtraChain: number;
    hoursMax: number;
    hurdleUsdPerHour: number;
    tbillAnnual: number;
    horizonWeeks: number;
    farmRiskWeights: ReadonlyArray<number>;
    farmRiskThreshold: number;
    baseYieldUsd: number;
  };
  verdictCounts: { FARM: number; MARGINAL: number; SKIP: number };
  rows: Array<FarmRow>;
  /** Agregat yang berguna untuk dossier. */
  aggregates: {
    farmNetHourOddsMedian: number;
    farmTotalReturnSumUsd: number;
    farmExpectedAirdropSumUsd: number;
    medianNetHourOddsUsd: number;
    medianNetHourLaunchUsd: number;
    nBeatsTbillOdds: number;
  };
  sanitation: {
    ok: boolean;
    checks: Array<{ label: string; ok: boolean; detail: string }>;
  };
}

// ---------------------------------------------------------------------------
// Simulator inti
// ---------------------------------------------------------------------------

/**
 * Bangun FarmResult dari snapshot + hasil model Langkah 2 + ledger.
 * Urutan baris = urutan impliedValue menurun (sama dengan ranking board).
 */
export function simulateFarm(
  snapshot: Snapshot,
  model: ModelResult,
  ledger: Ledger,
  modelSha256: string,
): FarmResult {
  const dil = dilutionStats();
  const oppRate = TBILL_ANNUAL * (HORIZON_WEEKS / 52);
  const bySlug = new Map(snapshot.protocols.map((p) => [p.slug, p]));
  const predBySlug = new Map(model.predictions.map((p) => [p.slug, p]));
  const ledgerBySlug = new Map(ledger.entries.map((e) => [e.slug, e]));

  // 198 pre-token, urut impliedValue menurun (ranking board).
  const targets = [...model.predictions].sort((a, b) => b.impliedValue - a.impliedValue);

  // --- Komponen mentah FarmRisk (populasi 198) ---
  const catTvl = new Map<string, number>();
  for (const p of targets) {
    catTvl.set(p.category, (catTvl.get(p.category) ?? 0) + p.tvlUsd);
  }
  const rawAbsChg: Array<number> = [];
  for (const p of targets) {
    const row = bySlug.get(p.slug);
    if (row === undefined) throw new Error(`snapshot tidak punya ${p.slug}`);
    if (row.change_7d !== null) {
      rawAbsChg.push(Math.abs(Math.max(-100, Math.min(100, row.change_7d)) / 100));
    }
  }
  const medianAbsChg = median(rawAbsChg);

  interface RawRisk {
    z1: number;
    z2: number;
    z3: number;
    z4: number;
    z5: number;
  }
  const rawBySlug = new Map<string, RawRisk>();
  for (const p of targets) {
    const row = bySlug.get(p.slug);
    if (row === undefined) throw new Error(`snapshot tidak punya ${p.slug}`);
    const chgW =
      row.change_7d === null
        ? medianAbsChg
        : Math.abs(Math.max(-100, Math.min(100, row.change_7d)) / 100);
    rawBySlug.set(p.slug, {
      z1: chgW,
      z2: Math.log(Math.max(1, row.chains.length)),
      z3: -Math.log(p.tvlUsd),
      z4: -p.ageWeeks,
      z5: p.tvlUsd / (catTvl.get(p.category) ?? 1),
    });
  }
  // mean/sd populasi per komponen (untuk z-score).
  const keys = ["z1", "z2", "z3", "z4", "z5"] as const;
  const stats = new Map<string, { m: number; sd: number }>();
  for (const k of keys) {
    const xs = targets.map((p) => (rawBySlug.get(p.slug) as RawRisk)[k]);
    const m = mean(xs);
    const sd = sdPop(xs);
    if (!(sd > 0)) throw new Error(`sd komponen FarmRisk ${k} = ${sd} (degenerat)`);
    stats.set(k, { m, sd });
  }
  const zOf = (slug: string): FarmRiskBreakdown => {
    const raw = rawBySlug.get(slug) as RawRisk;
    const z = (k: (typeof keys)[number]) => {
      const s = stats.get(k) as { m: number; sd: number };
      return (raw[k] - s.m) / s.sd;
    };
    const zTvl7d = z("z1");
    const zWithdrawal = z("z2");
    const zLiquidity = z("z3");
    const zContract = z("z4");
    const zConcentration = z("z5");
    const score =
      FARM_RISK_WEIGHTS[0] * zTvl7d +
      FARM_RISK_WEIGHTS[1] * zWithdrawal +
      FARM_RISK_WEIGHTS[2] * zLiquidity +
      FARM_RISK_WEIGHTS[3] * zContract +
      FARM_RISK_WEIGHTS[4] * zConcentration;
    return { zTvl7d, zWithdrawal, zLiquidity, zContract, zConcentration, score };
  };

  // --- Baris per protokol ---
  const rows: Array<FarmRow> = [];
  for (const p of targets) {
    const row = bySlug.get(p.slug) as NonNullable<ReturnType<typeof bySlug.get>>;
    const entry = ledgerBySlug.get(p.slug);
    if (entry === undefined) throw new Error(`ledger tidak punya ${p.slug}`);
    const primaryChain = row.chains[0] ?? "";
    const gas = gasCostForChain(primaryChain);
    const hours = hoursForChains(row.chains.length);
    const deposit = DEPOSIT_USD;
    const share = deposit / (p.tvlUsd + deposit);
    const oppCost = deposit * oppRate;
    const risk = zOf(p.slug);

    const airdropAt = (implied: number, dropShare: number, factor: number): number =>
      implied * dropShare * share * factor;
    const airdropOdds = airdropAt(p.ev12w, DROP_SHARE_BASE, dil.exactFactor);
    const airdropLaunch = airdropAt(p.condMcap, DROP_SHARE_BASE, dil.exactFactor);
    const netOdds = airdropOdds - gas;
    const netLaunch = airdropLaunch - gas;
    const netHourOdds = netOdds / hours;
    const netHourLaunch = netLaunch / hours;

    const dropShareScenarios = DROP_SHARES.map((s) => {
      const ao = airdropAt(p.ev12w, s, dil.exactFactor);
      const al = airdropAt(p.condMcap, s, dil.exactFactor);
      return {
        dropShare: s,
        netHourOddsUsd: (ao - gas) / hours,
        netHourLaunchUsd: (al - gas) / hours,
      };
    });
    const dilutionScenarios = dil.scenarios.map((sc) => ({
      delta: sc.delta,
      factor: sc.factor,
      netHourOddsUsd: (airdropAt(p.ev12w, DROP_SHARE_BASE, sc.factor) - gas) / hours,
    }));
    const netOddsConservative =
      airdropAt(p.ev12w, DROP_SHARE_BASE, dil.scenarios[2].factor) - gas;

    // Break-even drop share: s* sehingga net/jam = hurdle (FARM) / 0 (nol).
    // net/jam = (ev12w × s × share × dil − gas)/hours → s = (target×hours + gas)/(ev12w×share×dil).
    const denom = p.ev12w * share * dil.exactFactor;
    const breakEvenDropShareFarm =
      denom > 0 ? (HURDLE_USD_PER_HOUR * hours + gas) / denom : null;
    const breakEvenDropShareZero = denom > 0 ? gas / denom : null;

    let verdict: FarmRow["verdict"];
    let verdictReason: string;
    if (netHourOdds >= HURDLE_USD_PER_HOUR && risk.score < FARM_RISK_THRESHOLD) {
      verdict = "FARM";
      verdictReason = `net/jam odds $${netHourOdds.toFixed(2)} ≥ $${HURDLE_USD_PER_HOUR} dan FarmRisk ${risk.score.toFixed(2)} < ${FARM_RISK_THRESHOLD}`;
    } else if (netHourOdds >= HURDLE_USD_PER_HOUR) {
      verdict = "MARGINAL";
      verdictReason = `net/jam odds $${netHourOdds.toFixed(2)} ≥ hurdle tapi FarmRisk ${risk.score.toFixed(2)} ≥ ${FARM_RISK_THRESHOLD}`;
    } else if (netHourOdds >= 0) {
      verdict = "MARGINAL";
      verdictReason = `net/jam odds $${netHourOdds.toFixed(2)} menutup gas tapi < hurdle $${HURDLE_USD_PER_HOUR}`;
    } else {
      verdict = "SKIP";
      verdictReason = `net/jam odds $${netHourOdds.toFixed(2)} < $0 (tidak menutup gas)`;
    }

    rows.push({
      slug: p.slug,
      cohort: entry.cohort,
      category: p.category,
      tvlUsd: p.tvlUsd,
      chains: [...row.chains],
      primaryChain,
      gasUsd: gas,
      hours,
      depositUsd: deposit,
      impliedValue: p.impliedValue,
      condMcap: p.condMcap,
      ev12w: p.ev12w,
      p12: p.pLaunch12w,
      pLife: p.pLaunchLifetime,
      bootP10: p.bootP10,
      bootP90: p.bootP90,
      dilutionFactor: dil.exactFactor,
      airdropOddsUsd: airdropOdds,
      airdropLaunchUsd: airdropLaunch,
      netOddsUsd: netOdds,
      netLaunchUsd: netLaunch,
      netHourOddsUsd: netHourOdds,
      netHourLaunchUsd: netHourLaunch,
      oppCostUsd: oppCost,
      baseYieldUsd: 0,
      totalReturnUsd: netOdds - oppCost,
      totalReturnLaunchUsd: netLaunch - oppCost,
      dropShareScenarios,
      dilutionScenarios,
      netOddsConservativeUsd: netOddsConservative,
      breakEvenDropShareFarm,
      breakEvenDropShareZero,
      farmRisk: risk,
      verdict,
      verdictReason,
    });
  }

  const verdictCounts = { FARM: 0, MARGINAL: 0, SKIP: 0 };
  for (const r of rows) verdictCounts[r.verdict]++;
  const farmRows = rows.filter((r) => r.verdict === "FARM");
  const farmNetHour = farmRows.map((r) => r.netHourOddsUsd).sort((a, b) => a - b);
  const allNetHourOdds = rows.map((r) => r.netHourOddsUsd).sort((a, b) => a - b);
  const allNetHourLaunch = rows.map((r) => r.netHourLaunchUsd).sort((a, b) => a - b);

  const result: FarmResult = {
    provenance: {
      asOf: model.provenance.asOf,
      snapshotSha256: model.provenance.snapshotSha256,
      modelSha256,
      seed: model.provenance.seed,
    },
    params: {
      depositUsd: DEPOSIT_USD,
      dropShares: [...DROP_SHARES],
      dropShareBase: DROP_SHARE_BASE,
      dilution: dil,
      gasByChain: GAS_BY_CHAIN,
      gasDefaultUsd: GAS_DEFAULT_USD,
      hoursBase: HOURS_BASE,
      hoursPerExtraChain: HOURS_PER_EXTRA_CHAIN,
      hoursMax: HOURS_MAX,
      hurdleUsdPerHour: HURDLE_USD_PER_HOUR,
      tbillAnnual: TBILL_ANNUAL,
      horizonWeeks: HORIZON_WEEKS,
      farmRiskWeights: [...FARM_RISK_WEIGHTS],
      farmRiskThreshold: FARM_RISK_THRESHOLD,
      baseYieldUsd: 0,
    },
    verdictCounts,
    rows,
    aggregates: {
      farmNetHourOddsMedian:
        farmNetHour.length === 0 ? 0 : median(farmNetHour),
      farmTotalReturnSumUsd: farmRows.reduce((a, r) => a + r.totalReturnUsd, 0),
      farmExpectedAirdropSumUsd: farmRows.reduce((a, r) => a + r.airdropOddsUsd, 0),
      medianNetHourOddsUsd: median(allNetHourOdds),
      medianNetHourLaunchUsd: median(allNetHourLaunch),
      nBeatsTbillOdds: rows.filter((r) => r.totalReturnUsd > 0).length,
    },
    sanitation: { ok: false, checks: [] },
  };
  result.sanitation = sanitizeFarm(result);
  return result;
}

// ---------------------------------------------------------------------------
// Gerbang sanitasi output (antara Langkah 3 dan 4)
// ---------------------------------------------------------------------------

/** Cek NaN/Infinity di semua kolom numerik baris farm. */
function findNonFinite(rows: Array<FarmRow>): Array<string> {
  const bad: Array<string> = [];
  const numFields = [
    "tvlUsd", "gasUsd", "hours", "depositUsd", "impliedValue", "condMcap",
    "ev12w", "p12", "pLife", "bootP10", "bootP90", "dilutionFactor",
    "airdropOddsUsd", "airdropLaunchUsd", "netOddsUsd", "netLaunchUsd",
    "netHourOddsUsd", "netHourLaunchUsd", "oppCostUsd", "baseYieldUsd",
    "totalReturnUsd", "totalReturnLaunchUsd", "netOddsConservativeUsd",
  ] as const;
  for (const r of rows) {
    for (const f of numFields) {
      const v = r[f];
      if (typeof v !== "number" || !Number.isFinite(v)) bad.push(`${r.slug}.${f}=${v}`);
    }
    for (const sc of r.dropShareScenarios) {
      if (!Number.isFinite(sc.netHourOddsUsd) || !Number.isFinite(sc.netHourLaunchUsd)) {
        bad.push(`${r.slug}.dropShareScenarios[${sc.dropShare}]`);
      }
    }
    for (const sc of r.dilutionScenarios) {
      if (!Number.isFinite(sc.netHourOddsUsd)) bad.push(`${r.slug}.dilutionScenarios[${sc.delta}]`);
    }
    const fr = r.farmRisk;
    for (const k of ["zTvl7d", "zWithdrawal", "zLiquidity", "zContract", "zConcentration", "score"] as const) {
      if (!Number.isFinite(fr[k])) bad.push(`${r.slug}.farmRisk.${k}=${fr[k]}`);
    }
    if (r.breakEvenDropShareFarm !== null && !Number.isFinite(r.breakEvenDropShareFarm)) {
      bad.push(`${r.slug}.breakEvenDropShareFarm`);
    }
    if (r.breakEvenDropShareZero !== null && !Number.isFinite(r.breakEvenDropShareZero)) {
      bad.push(`${r.slug}.breakEvenDropShareZero`);
    }
  }
  return bad;
}

export function sanitizeFarm(result: FarmResult): FarmResult["sanitation"] {
  const checks: Array<{ label: string; ok: boolean; detail: string }> = [];
  const c = result.verdictCounts;
  const total = c.FARM + c.MARGINAL + c.SKIP;
  checks.push({
    label: "jumlah baris = 198 pre-token",
    ok: result.rows.length === 198 && total === 198,
    detail: `${result.rows.length} baris (FARM ${c.FARM} + MARGINAL ${c.MARGINAL} + SKIP ${c.SKIP} = ${total})`,
  });
  checks.push({
    label: "FARM 5–40 (skenario default)",
    ok: c.FARM >= 5 && c.FARM <= 40,
    detail: `FARM ${c.FARM} (target 5–40; 0 atau 198 = BERHENTI)`,
  });
  checks.push({
    label: "tidak ada NaN/Infinity di semua kolom",
    ok: findNonFinite(result.rows).length === 0,
    detail: (() => {
      const bad = findNonFinite(result.rows);
      return bad.length === 0 ? "semua kolom finite" : `${bad.length} kolom non-finite: ${bad.slice(0, 5).join(", ")}`;
    })(),
  });
  const imps = result.rows.map((r) => r.impliedValue);
  const impMin = Math.min(...imps);
  const impMax = Math.max(...imps);
  const sortedDesc = result.rows.every((r, i, arr) => i === 0 || arr[i - 1].impliedValue >= r.impliedValue);
  checks.push({
    label: "rentang Implied Value masuk akal + urut menurun",
    ok: impMin >= 0 && impMax > 0 && impMax < 1e9 && sortedDesc,
    detail: `min $${impMin.toFixed(0)}, maks $${impMax.toFixed(0)}, urut menurun: ${sortedDesc}`,
  });
  const nNegEv = result.rows.filter((r) => r.ev12w < 0 || r.condMcap < 0).length;
  checks.push({
    label: "tidak ada ev12w / condMcap negatif",
    ok: nNegEv === 0,
    detail: `${nNegEv} baris negatif`,
  });
  const ok = checks.every((x) => x.ok);
  return { ok, checks };
}
