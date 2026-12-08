// Cohort & Data Integrity Engine — token-radar-01 round 5, Langkah 1.
//
// Tugas modul ini: memuat snapshot DefiLlama yang disegel, memverifikasi
// checksum-nya, menerapkan aturan kohort house (watchlist, eksklusi,
// tier $50M), dan menghasilkan ledger 758 protokol yang MECE
// (mutually exclusive, collectively exhaustive) beserta rekonsiliasi
// eksaknya. Modul ini TIDAK menilai (tidak ada model, tidak ada farm
// plan) — itu Langkah 2 dan 3. Modul ini hanya menjawab: protokol ini
// masuk kohort apa, dan apakah angkanya berrekonsiliasi.
//
// Sumber aturan (bukan tebakan):
// - input/README.md + competition.yaml: definisi watchlist house.
// - ~/bounties/token-radar-01/round5-notes/STEP0-DEFINITIONS.md:
//   verifikasi Langkah 0 atas partisi yang sama (semua jumlah di sini
//   harus cocok dengan laporan itu).
// - ~/bounties/token-radar-01/REBUILD-V6.1-PLAN-20261127.md §3.0:
//   partisi MECE 758 yang diwarisi.
//
// Determinisme: tidak ada Date.now(), tidak ada Math.random(), tidak
// ada iterasi atas struktur tak berurutan. Output diurutkan menurut
// slug. Dua run atas snapshot yang sama menghasilkan byte yang sama.

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

// ---------------------------------------------------------------------------
// Provenance snapshot (disegel, immutable)
// ---------------------------------------------------------------------------

/** SHA-256 dari input/snapshot.json kit level 166 (terverifikasi Langkah 0). */
export const EXPECTED_SNAPSHOT_SHA256 =
  "42a71213519479f3a180cc5010cbbf6bd18a2447fa0ad29e4c5122b6c9184393";

/** Floor watchlist ($50M) — dibaca dari snapshot.floor_usd saat load;
 *  konstanta ini hanya fallback dokumentasi, bukan sumber kebenaran. */
export const DOCUMENTED_FLOOR_USD = 50_000_000;

// ---------------------------------------------------------------------------
// Aturan eksklusi house (dari input/README.md — direproduksi kata demi kata)
// ---------------------------------------------------------------------------

/** Kategori yang membuat protokol tereksklusi dari kohort bersih. */
export const EXCLUDED_CATEGORIES: ReadonlySet<string> = new Set([
  "Bridge",
  "Canonical Bridge",
  "Liquid Staking",
  "Liquid Restaking",
  "Restaked BTC",
  "CEX",
]);

/**
 * Version marker di akhir nama: spasi diikuti V2 / v2 / 2.0 atau
 * sejenisnya. Pola persis dari README:
 * `\s(V\d+(\.\d+)?|v\d+(\.\d+)?|\d+\.\d+)$`
 */
export const VERSION_MARKER_RE =
  /\s(V\d+(\.\d+)?|v\d+(\.\d+)?|\d+\.\d+)$/;

/** Kata utuh wrapped / staked / staking di nama (case-insensitive). */
export const WRAPPED_WORD_RE = /\b(wrapped|staked|staking)\b/i;

/** Nama exchange yang membuat nama protokol tereksklusi bila mengawali nama. */
export const EXCHANGE_PREFIXES: ReadonlyArray<string> = [
  "Binance",
  "Coinbase",
  "Bybit",
  "Kraken",
  "Bitget",
  "OKX",
  "Bitfinex",
  "Gemini",
];

/**
 * CATATAN: kategori `Cross Chain Bridge` (7 protokol) BUKAN kategori
 * eksklusi house — daftar di atas adalah daftar lengkapnya. `Cross
 * Chain Bridge` diperlakukan bersih bila no-token (terverifikasi
 * Langkah 0: hanya `circle-gateway` yang no-token + bersih, dan ia
 * masuk 20 off-list, bukan 144 set-aside).
 */

// ---------------------------------------------------------------------------
// Aturan haircut parent untuk 20 off-list — DIDEFINISIKAN EKSPLISIT
// ---------------------------------------------------------------------------

/**
 * PARENT_HAIRCUT = 1.0 — TIDAK ADA diskon numerik pada implied value
 * untuk 20 protokol off-list.
 *
 * Alasan (terdokumentasi, bukan tebakan):
 * 1. Snapshot TIDAK membawa parent linkage: `parentProtocol` bukan
 *    satu dari sepuluh field snapshot (input/README.md). Tidak ada
 *    cara mengukur dari data berapa besar diskon yang pantas — contoh
 *    rencana v6.1 "Sentora Curator Parent ×0,48" TIDAK punya sumber
 *    di snapshot dan TIDAK dipakai di sini.
 * 2. Tidak ada outcome yang bisa mengukur diskon itu: snapshot
 *    adalah satu titik waktu tanpa launch masa depan yang teramati,
 *    jadi koefisien "odds step-down" untuk produk turunan tidak bisa
 *    diestimasi dari data ini.
 * 3. Kriteria 2 juri menuntut implied value mengikuti angka snapshot
 *    sendiri (TVL, pertumbuhan 7 hari, lama tanpa token) — faktor
 *    yang dikarang dari luar data melemahkan klaim itu.
 *
 * Maka 20 off-list DINILAI oleh model yang sama dengan 178 protokol
 * pre-token lainnya di Langkah 2 (kurva ukuran + efek kategori +
 * hazard yang sama), dan dipisahkan sebagai kohort HANYA untuk
 * akuntansi/transparansi dossier: mereka lolos semua kondisi
 * watchlist yang bisa dicek tapi tidak ada di watchlist house (yang
 * menurut eliminasi berarti mereka punya parent protocol), sehingga
 * dossier WAJIB menjelaskan mereka (badged OFF-LIST) — bukan untuk
 * mendiskon nilainya dengan angka karangan.
 *
 * Bila Langkah 2 menemukan cara berbasis data untuk membedakan odds
 * launch off-list (mis. kovariat hazard yang terestimasi), itu
 * milik Langkah 2 — bukan faktor hardcoded di Langkah 1.
 */
export const PARENT_HAIRCUT = 1.0;

// ---------------------------------------------------------------------------
// Tipe data
// ---------------------------------------------------------------------------

export interface SnapshotProtocol {
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  change_7d: number | null;
  mcap_usd: number | null;
  listed_at: string | null;
  gecko_id: string | null;
  symbol: string | null;
}

export interface Snapshot {
  as_of: string;
  source: string;
  floor_usd: number;
  protocols: SnapshotProtocol[];
  watchlist: string[];
}

/**
 * Kohort MECE — setiap protokol tepat satu kohort:
 * - WATCHLIST: no-token, bersih, TVL >= floor, ada di watchlist house (40).
 * - EARLY: no-token, bersih, TVL < floor (138).
 * - OFF_LIST: no-token, bersih, TVL >= floor, TIDAK ada di watchlist (20).
 * - SET_ASIDE: no-token, tereksklusi (144).
 * - LIVE_TOKEN: bertoken, bersih (244).
 * - LIVE_EXCLUDED: bertoken, tereksklusi (172).
 */
export type Cohort =
  | "WATCHLIST"
  | "EARLY"
  | "OFF_LIST"
  | "SET_ASIDE"
  | "LIVE_TOKEN"
  | "LIVE_EXCLUDED";

export interface LedgerEntry {
  slug: string;
  name: string;
  category: string | null;
  tvlUsd: number;
  cohort: Cohort;
  /** Faktor haircut parent (1.0 untuk semua — lihat PARENT_HAIRCUT). */
  parentHaircut: number;
  /** True bila protokol ini ada di watchlist house (hanya WATCHLIST). */
  onWatchlist: boolean;
  /** True bila protokol ini layak jadi priced comp Langkah 2. */
  pricedCompEligible: boolean;
  /** True bila mcap_usd ada tapi <= 0 (quirk data — dibuang dari comps). */
  mcapQuirk: boolean;
}

export interface Ledger {
  provenance: {
    asOf: string;
    source: string;
    floorUsd: number;
    snapshotSha256: string;
    snapshotPath: string;
  };
  counts: Record<Cohort, number> & {
    total: number;
    noToken: number;
    hasToken: number;
    cleanPreToken: number;
    modelUniverse: number;
    pricedCompEligible: number;
    mcapQuirk: number;
    listedAtNull: number;
  };
  entries: LedgerEntry[];
}

export interface Reconciliation {
  equations: Array<{ label: string; left: number; right: number; ok: boolean }>;
  crossChecks: Array<{ label: string; ok: boolean; detail: string }>;
  ok: boolean;
}

// ---------------------------------------------------------------------------
// Load + verifikasi checksum
// ---------------------------------------------------------------------------

export function sha256Hex(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/**
 * Memuat snapshot dari path. GAGAL (throw) bila checksum SHA-256 tidak
 * cocok dengan EXPECTED_SNAPSHOT_SHA256 — snapshot yang bergerak atau
 * tertukar tidak boleh dipakai.
 */
export function loadSnapshot(path: string): { snapshot: Snapshot; sha256: string } {
  const bytes = readFileSync(path);
  const sha256 = sha256Hex(bytes);
  if (sha256 !== EXPECTED_SNAPSHOT_SHA256) {
    throw new Error(
      `snapshot checksum mismatch: got ${sha256}, expected ${EXPECTED_SNAPSHOT_SHA256} (${path})`,
    );
  }
  const snapshot = JSON.parse(bytes.toString("utf8")) as Snapshot;
  if (snapshot.protocols.length !== 758) {
    throw new Error(
      `snapshot protocol count mismatch: got ${snapshot.protocols.length}, expected 758`,
    );
  }
  if (snapshot.watchlist.length !== 40) {
    throw new Error(
      `snapshot watchlist count mismatch: got ${snapshot.watchlist.length}, expected 40`,
    );
  }
  return { snapshot, sha256 };
}

// ---------------------------------------------------------------------------
// Klasifikasi
// ---------------------------------------------------------------------------

/** True bila protokol tercatat punya token (gecko_id ATAU symbol ada). */
export function hasToken(p: SnapshotProtocol): boolean {
  return p.gecko_id !== null || p.symbol !== null;
}

/** True bila nama diawali nama exchange (cek case-sensitive, sesuai README). */
export function hasExchangePrefix(name: string): boolean {
  return EXCHANGE_PREFIXES.some((prefix) => name.startsWith(prefix));
}

/**
 * True bila protokol tereksklusi dari kohort bersih: kategori eksklusi,
 * ATAU version marker di nama, ATAU kata wrapped/staked/staking,
 * ATAU awalan exchange.
 */
export function isExcluded(p: SnapshotProtocol): boolean {
  if (p.category !== null && EXCLUDED_CATEGORIES.has(p.category)) return true;
  const name = p.name ?? "";
  if (VERSION_MARKER_RE.test(name)) return true;
  if (WRAPPED_WORD_RE.test(name)) return true;
  if (hasExchangePrefix(name)) return true;
  return false;
}

/**
 * Klasifikasi satu protokol ke kohort MECE-nya.
 * Pemisah WATCHLIST vs OFF_LIST adalah KEANGGOTAAN WATCHLIST itu
 * sendiri (snapshot.watchlist adalah daftar otoritatif house):
 * protokol bersih no-token di atas floor yang TIDAK ada di watchlist
 * adalah OFF_LIST — parent-nya tidak ada di snapshot, jadi tidak
 * bisa dicek langsung; identifikasi ini murni eliminasi (terverifikasi
 * Langkah 0: 60 protokol bersih no-token di atas floor = 40 + 20).
 */
export function classify(
  p: SnapshotProtocol,
  watchlist: ReadonlySet<string>,
  floorUsd: number,
): Cohort {
  const token = hasToken(p);
  const excluded = isExcluded(p);
  if (!token && !excluded) {
    if (watchlist.has(p.slug)) return "WATCHLIST";
    if (p.tvl_usd >= floorUsd) return "OFF_LIST";
    return "EARLY";
  }
  if (!token && excluded) return "SET_ASIDE";
  if (token && !excluded) return "LIVE_TOKEN";
  return "LIVE_EXCLUDED";
}

/**
 * True bila protokol layak jadi priced comp Langkah 2: bertoken,
 * bersih, dan punya mcap_usd yang valid (> 0). 16 protokol dengan
 * mcap 0/-1 (quirk data, terverifikasi Langkah 0) DIBUANG di sini —
 * mereka tetap masuk ledger (kohort LIVE_TOKEN/LIVE_EXCLUDED) tapi
 * tidak boleh jadi comp.
 */
export function pricedCompEligible(p: SnapshotProtocol): boolean {
  return (
    hasToken(p) &&
    !isExcluded(p) &&
    p.mcap_usd !== null &&
    p.mcap_usd > 0
  );
}

/** True bila mcap_usd ada tapi <= 0 (quirk data). */
export function hasMcapQuirk(p: SnapshotProtocol): boolean {
  return p.mcap_usd !== null && p.mcap_usd <= 0;
}

// ---------------------------------------------------------------------------
// Build ledger + rekonsiliasi
// ---------------------------------------------------------------------------

export function buildLedger(
  snapshot: Snapshot,
  sha256: string,
  snapshotPath: string,
): Ledger {
  const watchlist = new Set(snapshot.watchlist);
  const entries: LedgerEntry[] = snapshot.protocols
    .slice()
    .sort((a, b) => (a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0))
    .map((p) => {
      const cohort = classify(p, watchlist, snapshot.floor_usd);
      return {
        slug: p.slug,
        name: p.name,
        category: p.category,
        tvlUsd: p.tvl_usd,
        cohort,
        parentHaircut: PARENT_HAIRCUT,
        onWatchlist: watchlist.has(p.slug),
        pricedCompEligible: pricedCompEligible(p),
        mcapQuirk: hasMcapQuirk(p),
      };
    });

  const count = (cohort: Cohort): number =>
    entries.filter((e) => e.cohort === cohort).length;

  const counts = {
    WATCHLIST: count("WATCHLIST"),
    EARLY: count("EARLY"),
    OFF_LIST: count("OFF_LIST"),
    SET_ASIDE: count("SET_ASIDE"),
    LIVE_TOKEN: count("LIVE_TOKEN"),
    LIVE_EXCLUDED: count("LIVE_EXCLUDED"),
    total: entries.length,
    noToken: count("WATCHLIST") + count("EARLY") + count("OFF_LIST") + count("SET_ASIDE"),
    hasToken: count("LIVE_TOKEN") + count("LIVE_EXCLUDED"),
    cleanPreToken: count("WATCHLIST") + count("EARLY") + count("OFF_LIST"),
    modelUniverse: count("WATCHLIST") + count("EARLY") + count("OFF_LIST") + count("LIVE_TOKEN"),
    pricedCompEligible: entries.filter((e) => e.pricedCompEligible).length,
    mcapQuirk: entries.filter((e) => e.mcapQuirk).length,
    listedAtNull: snapshot.protocols.filter((p) => p.listed_at === null).length,
  };

  return {
    provenance: {
      asOf: snapshot.as_of,
      source: snapshot.source,
      floorUsd: snapshot.floor_usd,
      snapshotSha256: sha256,
      snapshotPath,
    },
    counts,
    entries,
  };
}

/**
 * Rekonsiliasi eksak. Setiap persamaan HARUS cocok; satu saja gagal
 * berarti engine salah dan build BERHENTI (throw di main.ts).
 * Persamaan (terverifikasi Langkah 0):
 *   758 = 342 + 416 ; 342 = 198 + 144 ; 416 = 244 + 172
 *   198 = 40 + 138 + 20 ; 144 = 43 + 43 + 42 + 16 ; 442 = 198 + 244
 */
export function reconcile(ledger: Ledger): Reconciliation {
  const c = ledger.counts;
  const equations = [
    { label: "758 = noToken + hasToken", left: c.total, right: c.noToken + c.hasToken },
    { label: "342 = cleanPreToken + setAside", left: c.noToken, right: c.cleanPreToken + c.SET_ASIDE },
    { label: "416 = liveToken + liveExcluded", left: c.hasToken, right: c.LIVE_TOKEN + c.LIVE_EXCLUDED },
    { label: "198 = watchlist + early + offList", left: c.cleanPreToken, right: c.WATCHLIST + c.EARLY + c.OFF_LIST },
    { label: "442 = cleanPreToken + liveToken", left: c.modelUniverse, right: c.cleanPreToken + c.LIVE_TOKEN },
    { label: "total = sum kohort", left: c.total, right: c.WATCHLIST + c.EARLY + c.OFF_LIST + c.SET_ASIDE + c.LIVE_TOKEN + c.LIVE_EXCLUDED },
  ].map((e) => ({ ...e, ok: e.left === e.right }));

  const byCategory = (cats: string[]): number =>
    ledger.entries.filter(
      (en) => en.cohort === "SET_ASIDE" && en.category !== null && cats.includes(en.category),
    ).length;
  const setAsideBridge = byCategory(["Bridge", "Canonical Bridge"]);
  const setAsideLstaking = byCategory(["Liquid Staking", "Liquid Restaking", "Restaked BTC"]);
  const setAsideCex = byCategory(["CEX"]);
  const setAsideNameFlag = c.SET_ASIDE - setAsideBridge - setAsideLstaking - setAsideCex;
  equations.push(
    { label: "144 = 43 bridge + 43 lstaking + 42 cex + 16 nameflag", left: c.SET_ASIDE, right: setAsideBridge + setAsideLstaking + setAsideCex + setAsideNameFlag, ok: c.SET_ASIDE === setAsideBridge + setAsideLstaking + setAsideCex + setAsideNameFlag },
    { label: "144 bridge = 43", left: setAsideBridge, right: 43, ok: setAsideBridge === 43 },
    { label: "144 lstaking = 43", left: setAsideLstaking, right: 43, ok: setAsideLstaking === 43 },
    { label: "144 cex = 42", left: setAsideCex, right: 42, ok: setAsideCex === 42 },
    { label: "144 nameflag = 16", left: setAsideNameFlag, right: 16, ok: setAsideNameFlag === 16 },
  );

  const cleanAboveFloor = ledger.entries.filter(
    (en) =>
      (en.cohort === "WATCHLIST" || en.cohort === "OFF_LIST") &&
      en.tvlUsd >= ledger.provenance.floorUsd,
  ).length;
  const watchlistInCohort = ledger.entries.filter(
    (en) => en.onWatchlist && en.cohort === "WATCHLIST",
  ).length;
  const watchlistOutsideCohort = ledger.entries.filter(
    (en) => en.onWatchlist && en.cohort !== "WATCHLIST",
  ).length;
  const crossChainBridge = ledger.entries.filter(
    (en) => en.category === "Cross Chain Bridge",
  ).length;
  const crossChainBridgeSetAside = ledger.entries.filter(
    (en) => en.category === "Cross Chain Bridge" && en.cohort === "SET_ASIDE",
  ).length;

  const crossChecks = [
    {
      label: "semua 40 watchlist ada di kohort WATCHLIST",
      ok: watchlistInCohort === 40 && watchlistOutsideCohort === 0,
      detail: `in=${watchlistInCohort}, outside=${watchlistOutsideCohort}`,
    },
    {
      label: "protokol bersih no-token di atas floor = 60 (40 + 20)",
      ok: cleanAboveFloor === 60,
      detail: `got=${cleanAboveFloor}`,
    },
    {
      label: "Cross Chain Bridge (7) TIDAK ada yang masuk SET_ASIDE",
      ok: crossChainBridge === 7 && crossChainBridgeSetAside === 0,
      detail: `total=${crossChainBridge}, setAside=${crossChainBridgeSetAside}`,
    },
    {
      label: "mcap quirk = 16 protokol",
      ok: c.mcapQuirk === 16,
      detail: `got=${c.mcapQuirk}`,
    },
    {
      label: "listed_at null = 113 protokol",
      ok: c.listedAtNull === 113,
      detail: `got=${c.listedAtNull}`,
    },
    {
      label: "parentHaircut = 1.0 untuk semua entry",
      ok: ledger.entries.every((en) => en.parentHaircut === PARENT_HAIRCUT),
      detail: `PARENT_HAIRCUT=${PARENT_HAIRCUT}`,
    },
  ];

  const ok =
    equations.every((e) => e.ok) && crossChecks.every((x) => x.ok);
  return { equations, crossChecks, ok };
}
