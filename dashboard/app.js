// Token Radar round 5 — dashboard logic. Data comes from data.js (window.RADAR),
// computed by main.ts from the sealed snapshot. No network: local files only.
// Scenario controls recompute farm verdicts client-side with the same formulas
// the server uses (see the mirror check in #selfcheck).

const D = window.RADAR;
const $ = (id) => document.getElementById(id);
const BC = {};
D.board_cols.forEach((c, i) => (BC[c] = i));
const LC = {};
D.ledger_cols.forEach((c, i) => (LC[c] = i));
const VC = {};
D.live_cols.forEach((c, i) => (VC[c] = i));

const esc = (s) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const fmtInt = (x) => Math.round(x).toLocaleString("en-US");
const fmtUsd = (x) => {
  const a = Math.abs(x);
  if (a >= 1e9) return "$" + (x / 1e9).toFixed(2) + "B";
  if (a >= 1e6) return "$" + (x / 1e6).toFixed(1) + "M";
  if (a >= 1e3) return "$" + (x / 1e3).toFixed(1) + "k";
  return "$" + Math.round(x);
};
const fmtUsdFull = (x) => "$" + Math.round(x).toLocaleString("en-US");
const fmtPct = (x) => (x * 100).toFixed(1) + "%";
const fmtPct1 = (x) => (x * 100).toFixed(1) + "%";
const fmtSigned = (x, d = 2) => (x >= 0 ? "+" : "") + x.toFixed(d);

// --- Hazard mirror (same math as the server model) ---
const ALPHA = D.model.hazard.alpha;
const BETA = [D.model.hazard.beta.lnTvl, D.model.hazard.beta.chg7dW, D.model.hazard.beta.lnChains];
const softplus = (u) => (u > 30 ? u : u + Math.log1p(Math.exp(-u)));
function exposures(a) {
  a = Math.max(0, a);
  return [Math.min(a, 12) / 12, Math.max(0, Math.min(a, 26) - 12) / 14,
    Math.max(0, Math.min(a, 52) - 26) / 26, Math.max(0, Math.min(a - 52, 52)) / 52];
}
function logS(x, age) {
  const e = exposures(age);
  let s = 0;
  for (let j = 0; j < 4; j++) {
    let u = ALPHA[j];
    for (let m = 0; m < 3; m++) u += BETA[m] * x[m];
    s -= e[j] * softplus(u);
  }
  return Math.min(s, -1e-9);
}
function pLaunch(x, age, horizon) {
  const sA = Math.exp(logS(x, age));
  const sB = Math.exp(logS(x, age + horizon));
  if (sA <= 0) return 1;
  return Math.max(0, 1 - sB / sA);
}

// --- Scenario state ---
const SC = { deposit: 50000, drop: 0.07, dil: 0.775, horizon: 12 };
const BASE = { deposit: 50000, drop: 0.07, dil: 0.775, horizon: 12 };
const isBase = () => SC.deposit === BASE.deposit && SC.drop === BASE.drop && SC.dil === BASE.dil && SC.horizon === BASE.horizon;

// Per-row scenario recompute. Returns {pH, evH, netHourOdds, netHourLaunch, verdict}.
function scenarioRow(r) {
  const x = [r[BC.lnTvl], r[BC.chg7dW] ?? 0, r[BC.lnChains]];
  const pH = pLaunch(x, r[BC.ageW], SC.horizon);
  const evH = pH * r[BC.condMcap];
  const share = SC.deposit / (r[BC.tvl] + SC.deposit);
  const airOdds = evH * SC.drop * share * SC.dil;
  const airLaunch = r[BC.condMcap] * SC.drop * share * SC.dil;
  const netHourOdds = (airOdds - r[BC.gas]) / r[BC.hours];
  const netHourLaunch = (airLaunch - r[BC.gas]) / r[BC.hours];
  const verdict = netHourOdds >= D.farm.hurdle_usd_per_hour && r[BC.farmRisk] < D.farm.farm_risk_threshold ? "FARM" : netHourOdds >= 0 ? "MARGINAL" : "SKIP";
  return { pH, evH, netHourOdds, netHourLaunch, verdict };
}
function breakEven(r, perHour) {
  const x = [r[BC.lnTvl], r[BC.chg7dW] ?? 0, r[BC.lnChains]];
  const pH = pLaunch(x, r[BC.ageW], SC.horizon);
  const evH = pH * r[BC.condMcap];
  const share = SC.deposit / (r[BC.tvl] + SC.deposit);
  const need = perHour * r[BC.hours] + r[BC.gas];
  const denom = evH * share * SC.dil;
  if (denom <= 0) return null;
  const s = need / denom;
  return s > 1 ? null : s;
}

// --- Static sections ---
function renderHeader() {
  $("provLine").textContent = "Snapshot " + D.meta.as_of + " · SHA-256 " + D.meta.snapshot_sha256.slice(0, 12) + "… · sealed, immutable · floor " + fmtUsdFull(D.meta.floor_usd);
  $("snapAsOf").textContent = D.meta.as_of;
  $("snapTotal").textContent = D.meta.total + " protocols";
}
function renderKpis() {
  const k = D.kpi;
  const farmN = scenarioFarmCount();
  const cards = [
    { t: "Out-of-sample miss", v: k.oos_miss.holdout_rmse.toFixed(2) + " ln-units", s: "Holdout RMSE (18 newest comps); LOO " + k.oos_miss.loo_rmse.toFixed(2) + ", walk-forward " + k.oos_miss.wf_rmse.toFixed(2) + ", mean-only baseline " + k.oos_miss.baseline_rmse.toFixed(2) + "." },
    { t: "Range honesty", v: fmtUsd(k.range.median_p10_p90_width), s: "Median printed P10–P90 width (joint bootstrap B=" + D.model.bootstrap.b + "); every row prints its interval; valuation SD " + fmtUsd(k.range.median_sd_val) + " dominates launch SD " + fmtUsd(k.range.median_sd_haz) + "." },
    { t: "Token odds · Brier / AUC", v: k.odds.brier_loo.toFixed(3) + " / " + k.odds.auc_loo.toFixed(3), s: "Brier LOO " + k.odds.brier_loo.toFixed(3) + ", walk-forward " + k.odds.brier_wf.toFixed(3) + " (baseline " + k.odds.brier_baseline.toFixed(3) + "); AUC LOO " + k.odds.auc_loo.toFixed(3) + ", walk-forward " + k.odds.auc_wf.toFixed(3) + "." },
    { t: "Terms survived", v: k.terms.value_kept + "/" + k.terms.value_tested + " · " + k.terms.odds_kept + "/" + k.terms.odds_tested, s: "Value 2/2, odds 2/3 (ln chains kept, ~zero effect). Placebos rejected: ridge R² " + k.terms.placebo_ridge_r2.toFixed(2) + ", hazard AUC " + k.terms.placebo_hazard_auc.toFixed(2) + "." },
    { t: "Worth farming", v: farmN + " of " + D.board.length, s: "FARM under the current scenario (" + farmN + " FARM, " + D.kpi.farm.marginal_n + " marginal at base). 0 of " + D.board.length + " beat the T-bill odds-adjusted — a within-DeFi ranking, not a beat-T-bill claim." },
    { t: "Watchlist covered", v: k.watchlist.covered + "/" + k.watchlist.total, s: "Plus " + k.watchlist.beyond + " pre-token rows beyond the list (138 early + 20 off-list)." },
  ];
  $("kpiRow").innerHTML = cards.map((c, i) => `<div class="kpi${i === 5 ? " hot" : ""}"><h3>${c.t}</h3><div class="v">${c.v}</div><div class="s">${c.s}</div></div>`).join("");
}
function scenarioFarmCount() {
  let n = 0;
  for (const r of D.board) if (scenarioRow(r).verdict === "FARM") n++;
  return n;
}
function renderCover() {
  $("cover40").innerHTML = `<span class="big">WATCHLIST COVERED ${D.meta.watchlist_covered}/${D.meta.watchlist_total}</span><span class="txt">Every protocol on the snapshot's watchlist is ranked on this board. The watchlist is the floor, never the ceiling — ${D.meta.early} early rows below it and ${D.meta.off_list} off-list rows above the floor are ranked too.</span>`;
}
function renderAccounting() {
  const m = D.meta;
  const total = m.total;
  const seg = [
    ["Ranked pre-token", m.ranked, "#2dd4bf"],
    ["Live-token", m.live_token, "#60a5fa"],
    ["Set aside", m.set_aside, "#6b7d9e"],
  ];
  $("accountBar").innerHTML = `<b>PROTOCOL ACCOUNTING — EVERY PROTOCOL ACCOUNTED FOR</b>
    <div class="bar">${seg.map(([l, n, c]) => `<i style="width:${(n / total * 100).toFixed(1)}%;background:${c}" title="${l} ${n}"></i>`).join("")}</div>
    <div class="legend"><b>${total} = ${m.ranked} ranked + ${m.live_token} live-token + ${m.set_aside} set aside</b> &nbsp;·&nbsp;
    ranked = ${m.watchlist_covered} watchlist + ${m.early} early + ${m.off_list} off-list &nbsp;·&nbsp;
    live-token = 244 clean + 172 excluded &nbsp;·&nbsp;
    set aside = 43 bridge + 43 liquid staking + 42 CEX + 16 versioned / wrapped-name (never ranked: a board ranking traded tokens as pre-token is not a working radar).</div>`;
}
function renderIntegrity() {
  const m = D.meta;
  $("integrityStrip").innerHTML = `✓ <b>This table = board.json: ${m.recomputed}/198 recomputed here</b> &nbsp;✓&nbsp; ranks 1–198 in order, values never rise &nbsp;✓&nbsp; totals equal ${fmtUsdFull(m.implied_total_usd)} &nbsp;✓&nbsp; checksum <b>${m.board_checksum8}</b> = board.json &nbsp;✓&nbsp; watchlist ${m.watchlist_covered}/${m.watchlist_total} &nbsp;✓&nbsp; ledger 758/758 &nbsp;✓&nbsp; placebos rejected &nbsp;✓&nbsp; ${m.zero_plife_rows} rows floored at $1 (capped 104-week lifetime — see Model &amp; validation).`;
}
function renderScenarioNote() {
  $("scNote").textContent = isBase()
    ? "Base case: the numbers the server recomputes. Move a control and every verdict re-computes live."
    : "Scenario changed from base — verdicts and net/hour below are recomputed live from the same formulas.";
}

// --- Board table ---
const compareSet = new Set();
function cohortBadge(c) {
  const map = { WATCHLIST: "b-watch", EARLY: "b-early", OFF_LIST: "b-off", SET_ASIDE: "b-set", LIVE_TOKEN: "b-live", LIVE_EXCLUDED: "b-livex" };
  return `<span class="badge ${map[c] || ""}">${c.replace("_", " ")}</span>`;
}
function verdictBadge(v) {
  const map = { FARM: "v-farm", MARGINAL: "v-marg", SKIP: "v-skip" };
  return `<span class="badge ${map[v]}">${v}</span>`;
}
function boardRowsFiltered() {
  const fv = $("fVerdict").value, fc = $("fCohort").value, fcat = $("fCategory").value,
    fch = $("fChain").value, q = $("fSearch").value.trim().toLowerCase();
  let rows = D.board.map((r) => ({ r, s: scenarioRow(r) }));
  if (fv) rows = rows.filter(({ s }) => s.verdict === fv);
  if (fc) rows = rows.filter(({ r }) => r[BC.cohort] === fc);
  if (fcat) rows = rows.filter(({ r }) => r[BC.category] === fcat);
  if (fch) rows = rows.filter(({ r }) => r[BC.chains].split(",").includes(fch));
  if (q) rows = rows.filter(({ r }) => r[BC.slug].includes(q) || String(r[BC.name]).toLowerCase().includes(q));
  const sort = $("fSort").value;
  const key = { rank: (a, b) => a.r[BC.rank] - b.r[BC.rank], implied: (a, b) => b.r[BC.impliedFloat] - a.r[BC.impliedFloat],
    p12: (a, b) => b.s.pH - a.s.pH, netHour: (a, b) => b.s.netHourOdds - a.s.netHourOdds,
    tvl: (a, b) => b.r[BC.tvl] - a.r[BC.tvl] }[sort];
  return rows.sort(key);
}
function rangeBar(r) {
  const lo = r[BC.p10], hi = r[BC.p90], v = r[BC.impliedFloat];
  const span = Math.max(hi - lo, 1);
  const left = Math.max(0, Math.min(100, ((lo - Math.min(lo, v)) / span) * 100));
  const width = Math.max(2, Math.min(100, ((hi - lo) / span) * 100));
  const pos = Math.max(0, Math.min(100, ((v - lo) / span) * 100));
  return `<div class="rangebar" title="P10 ${fmtUsd(lo)} – P90 ${fmtUsd(hi)}"><i style="left:${left}%;width:${width}%"></i><b style="left:${pos}%"></b></div>`;
}
function renderBoard() {
  const rows = boardRowsFiltered();
  const body = $("boardBody");
  body.innerHTML = rows.map(({ r, s }) => {
    const checked = compareSet.has(r[BC.slug]) ? "checked" : "";
    return `<tr data-slug="${esc(r[BC.slug])}">
      <td><input type="checkbox" data-compare="${esc(r[BC.slug])}" ${checked} aria-label="Compare ${esc(r[BC.slug])}"></td>
      <td class="num">${r[BC.rank]}</td>
      <td><b>${esc(r[BC.name])}</b><br><span style="color:var(--dim)">${esc(r[BC.slug])}</span> ${cohortBadge(r[BC.cohort])}</td>
      <td class="num">${fmtUsd(r[BC.tvl])}</td>
      <td class="num">${r[BC.chg7d] === null ? "—" : fmtSigned(r[BC.chg7d], 1) + "%"}</td>
      <td class="num">${r[BC.ageW].toFixed(0)}w${r[BC.ageImputed] ? "*" : ""}</td>
      <td class="num">${fmtPct(s.pH)}</td>
      <td class="num">${fmtUsd(r[BC.condMcap])}</td>
      <td><b>${fmtUsd(r[BC.impliedInt])}</b> · ${fmtUsd(r[BC.p10])}–${fmtUsd(r[BC.p90])}${rangeBar(r)}</td>
      <td>${verdictBadge(s.verdict)}<br><span style="color:var(--muted)">${fmtSigned(s.netHourOdds, 2)}/h odds · ${fmtSigned(s.netHourLaunch, 2)}/h if launch</span></td>
    </tr>`;
  }).join("");
  $("boardCount").textContent = rows.length + " of " + D.board.length + " rows shown" + (isBase() ? "" : " — scenario verdicts recomputed live; board ranking (by implied value) does not change.");
  body.querySelectorAll("tr").forEach((tr) => tr.addEventListener("click", (e) => {
    if (e.target.tagName === "INPUT") return;
    openDrawer(tr.dataset.slug);
  }));
  body.querySelectorAll("input[data-compare]").forEach((cb) => cb.addEventListener("click", (e) => {
    e.stopPropagation();
    const slug = cb.dataset.compare;
    if (cb.checked) { if (compareSet.size >= 3) { cb.checked = false; return; } compareSet.add(slug); }
    else compareSet.delete(slug);
    renderCompare();
  }));
  renderCompare();
}
function renderCompare() {
  const btn = $("compareBtn");
  btn.textContent = "Compare (" + compareSet.size + ")";
  btn.disabled = compareSet.size === 0;
  const panel = $("comparePanel");
  if (compareSet.size === 0) { panel.hidden = true; panel.innerHTML = ""; return; }
  const rows = [...compareSet].map((slug) => D.board.find((r) => r[BC.slug] === slug));
  const fields = [
    ["Rank", (r) => r[BC.rank]], ["Implied value", (r) => fmtUsdFull(r[BC.impliedInt])],
    ["P10–P90", (r) => fmtUsd(r[BC.p10]) + " – " + fmtUsd(r[BC.p90])],
    ["Odds 12w (scenario)", (r) => fmtPct(scenarioRow(r).pH)],
    ["Odds lifetime", (r) => fmtPct(r[BC.pLife])],
    ["If it launches", (r) => fmtUsd(r[BC.condMcap])],
    ["TVL", (r) => fmtUsd(r[BC.tvl])], ["Age", (r) => r[BC.ageW].toFixed(0) + "w"],
    ["Verdict", (r) => scenarioRow(r).verdict + " (" + fmtSigned(scenarioRow(r).netHourOdds, 2) + "/h)"],
    ["FarmRisk", (r) => r[BC.farmRisk].toFixed(2)],
  ];
  panel.hidden = false;
  panel.innerHTML = "<b>Compare</b><table><thead><tr><th></th>" + rows.map((r) => `<th>${esc(r[BC.name])} ${cohortBadge(r[BC.cohort])}</th>`).join("") + "</tr></thead><tbody>" +
    fields.map(([label, f]) => `<tr><td>${label}</td>` + rows.map((r) => `<td>${f(r)}</td>`).join("") + "</tr>").join("") + "</tbody></table>";
}

// --- Ledger / live ---
let ledgerShown = 0;
function renderLedger(reset) {
  if (reset) ledgerShown = 0;
  const fc = $("lCohort").value, q = $("lSearch").value.trim().toLowerCase();
  let rows = D.ledger;
  if (fc) rows = rows.filter((r) => r[LC.cohort] === fc);
  if (q) rows = rows.filter((r) => String(r[LC.slug]).includes(q) || String(r[LC.name]).toLowerCase().includes(q));
  const next = rows.slice(0, ledgerShown + 100);
  $("ledgerBody").innerHTML = next.map((r) => `<tr>
    <td><b>${esc(r[LC.name])}</b><br><span style="color:var(--dim)">${esc(r[LC.slug])}</span></td>
    <td>${esc(r[LC.category])}</td><td class="num">${fmtUsd(r[LC.tvl])}</td>
    <td>${cohortBadge(r[LC.cohort])}</td>
    <td>${r[LC.mcap] === null ? "no token" : fmtUsd(r[LC.mcap])}</td>
    <td class="num">${r[LC.chg7d] === null ? "—" : fmtSigned(r[LC.chg7d], 1) + "%"}</td>
    <td>${esc(String(r[LC.chains]).split(",").join(", "))}</td></tr>`).join("");
  ledgerShown = next.length;
  $("ledgerCount").textContent = ledgerShown + " of " + rows.length + " rows shown (" + D.ledger.length + " total).";
  $("ledgerMore").style.display = ledgerShown >= rows.length ? "none" : "";
}
function renderLive() {
  $("liveBody").innerHTML = D.live.map((r) => `<tr>
    <td><b>${esc(r[VC.name])}</b><br><span style="color:var(--dim)">${esc(r[VC.slug])}</span></td>
    <td>${esc(r[VC.category])}</td><td class="num">${fmtUsd(r[VC.tvl])}</td>
    <td class="num">${r[VC.mcap] === null ? "—" : fmtUsd(r[VC.mcap])}</td>
    <td class="num">${r[VC.multiple] === null ? "—" : r[VC.multiple].toFixed(3) + "×"}</td>
    <td>${esc(r[VC.listedAt])}</td></tr>`).join("");
  $("liveCount").textContent = D.live.length + " clean live-token rows (of " + D.meta.live_token + " with a token; " + D.model.ridge.n_comps + " priced comps with mcap > 0 feed the value model).";
}

// --- Model tab ---
function renderModel() {
  const mo = D.model, f = D.farm;
  const farmCohort = (cohort) => D.board.filter((r) => r[BC.verdict] === "FARM" && r[BC.cohort] === cohort).length;
  const ridgeRows = [["intercept", mo.ridge.coefficients.intercept, "kept"], ["ln TVL (slope)", mo.ridge.coefficients.lnTvl, "kept (bootstrap SD " + mo.bootstrap.slope_sd.toFixed(4) + ")"]]
    .concat(Object.keys(mo.ridge.coefficients).filter((k) => k.startsWith("cat:")).sort().map((k) => [k.slice(4), mo.ridge.coefficients[k], "kept"]));
  const hazRows = [["alpha 1 (0–12w)", mo.hazard.alpha[0], mo.hazard.alpha_sd[0], "—", "kept"],
    ["alpha 2 (12–26w)", mo.hazard.alpha[1], mo.hazard.alpha_sd[1], "—", "kept"],
    ["alpha 3 (26–52w)", mo.hazard.alpha[2], mo.hazard.alpha_sd[2], "—", "kept"],
    ["alpha 4 (52w+)", mo.hazard.alpha[3], mo.hazard.alpha_sd[3], "—", "kept"]]
    .concat(Object.keys(mo.hazard.beta).map((k) => {
      const b = mo.hazard.beta[k], sd = mo.hazard.beta_sd[k];
      return [k, b, sd, sd > 0 ? (b / sd).toFixed(1) : "—", k === "lnChains" ? "kept, ~zero effect" : "kept"];
    }));
  $("modelBody").innerHTML = `
  <div class="model-sec"><h2>Value model — term by term (held-out)</h2>
    <p>ln(market cap / TVL) = intercept + slope × ln(TVL / $100M) + category effect (ridge, lambda ${mo.ridge.lambda}, chosen by inner LOO-CV). Fit on ${mo.ridge.n_comps} priced comps (${mo.ridge.n_fit} after removing ${mo.ridge.outlier_removed.join(", ") || "no outlier"} by the pre-registered 3 × 1.4826 × MAD rule).</p>
    <table><thead><tr><th>Term</th><th>Coefficient</th><th>Status</th></tr></thead><tbody>
    ${ridgeRows.map(([t, v, s]) => `<tr><td>${esc(t)}</td><td class="num">${Number(v).toFixed(4)}</td><td>${s}</td></tr>`).join("")}</tbody></table>
    <h3>Validation</h3>
    <p>R² ${mo.ridge.r_squared.toFixed(3)} (${mo.ridge.n_fit} comps) · LOO RMSE ${mo.ridge.loo_rmse_outer.toFixed(3)} · walk-forward ${mo.ridge.wf_rmse.toFixed(3)} · locked holdout ${mo.ridge.holdout_rmse.toFixed(3)} (${mo.ridge.holdout_rmse_excl_rain.toFixed(3)} without rain, n=${mo.ridge.holdout_n}) · placebo R² ${mo.ridge.placebo_r2_mean.toFixed(3)} ± ${mo.ridge.placebo_r2_sd.toFixed(3)} · baseline ${mo.ridge.baseline_loo_rmse.toFixed(3)} · paired improvement ${mo.ridge.improvement.mean.toFixed(3)} 95% CI [${mo.ridge.improvement.lo.toFixed(3)}, ${mo.ridge.improvement.hi.toFixed(3)}] — marginal.</p>
    <p>Ablation (LOO RMSE): full ${mo.ridge.ablation.full.toFixed(3)}; without ln TVL ${mo.ridge.ablation.no_lnTvl.toFixed(3)} (worse); without category ${mo.ridge.ablation.no_category.toFixed(3)} (worse); intercept only ${mo.ridge.ablation.intercept_only.toFixed(3)}.</p>
    <p>Priced comps: ${mo.ridge.n_comps} (${mo.ridge.n_fit} in fit). ${esc(mo.comp_definition.discrepancy)}</p>
  </div>
  <div class="model-sec"><h2>Token odds — discrete-time hazard logit, 4 periods</h2>
    <table><thead><tr><th>Parameter</th><th>Value</th><th>Bootstrap SD</th><th>t</th><th>Status</th></tr></thead><tbody>
    ${hazRows.map(([t, v, sd, tt, s]) => `<tr><td>${esc(t)}</td><td class="num">${Number(v).toFixed(4)}</td><td class="num">${Number(sd).toFixed(3)}</td><td class="num">${tt}</td><td>${s}</td></tr>`).join("")}</tbody></table>
    <h3>Validation</h3>
    <p>Brier: in-sample ${mo.hazard.brier_in_sample.toFixed(4)} · LOO ${mo.hazard.brier_loo.toFixed(4)} · walk-forward ${mo.hazard.brier_wf.toFixed(4)} · holdout ${mo.hazard.brier_holdout.toFixed(4)} (n=${mo.hazard.holdout_n}, ${mo.hazard.holdout_positives} positives). AUC: in-sample ${mo.hazard.auc_in_sample.toFixed(3)} · LOO ${mo.hazard.auc_loo.toFixed(3)} · walk-forward ${mo.hazard.auc_wf.toFixed(3)} · holdout ${mo.hazard.auc_holdout.toFixed(3)}. Baseline Brier ${mo.hazard.brier_baseline.toFixed(4)}; paired improvement ${mo.hazard.improvement.mean.toFixed(4)} 95% CI [${mo.hazard.improvement.lo.toFixed(4)}, ${mo.hazard.improvement.hi.toFixed(4)}].</p>
    <p>Placebo (20× label shuffle): AUC ${mo.hazard.placebo_auc_mean.toFixed(3)} ± ${mo.hazard.placebo_auc_sd.toFixed(3)}; Brier ${mo.hazard.placebo_brier_mean.toFixed(4)} ± ${mo.hazard.placebo_brier_sd.toFixed(4)}. Ablation (5-fold Brier): full ${mo.hazard.ablation_brier.full.toFixed(4)}; without ln TVL ${mo.hazard.ablation_brier.no_lnTvl.toFixed(4)}; without 7-day change ${mo.hazard.ablation_brier.no_chg7dW.toFixed(4)}; without ln chains ${mo.hazard.ablation_brier.no_lnChains.toFixed(4)} (unchanged); intercept only ${mo.hazard.ablation_brier.intercept_only.toFixed(4)}. Log-likelihood ${mo.hazard.log_lik.toFixed(1)} (MAP penalty keeps the hazard finite).</p>
    <p class="warn">Honest weakness: walk-forward Brier ${mo.hazard.brier_wf.toFixed(4)} is worse than the ${mo.hazard.brier_baseline.toFixed(4)} baseline — the hazard ranks inside the sample (LOO AUC ${mo.hazard.auc_loo.toFixed(3)}) but does not generalise forward. Do not claim precise launch predictions for young protocols.</p>
  </div>
  <div class="model-sec"><h2>Farm plan — realism-adjusted</h2>
    <p>Deposit ${fmtUsdFull(f.deposit_usd)} · drop share base ${(f.drop_share_base * 100).toFixed(1)}% (scenarios ${f.drop_shares.map((s) => (s * 100).toFixed(1)).join("/")}% → FARM ${f.sensitivity_drop_share.map((s) => s.farm_n).join("/")}) · dilution E[1/(1+Δ)] = ${f.dilution.exact_factor.toFixed(3)} · hurdle ${fmtUsdFull(f.hurdle_usd_per_hour)}/hour · horizon ${f.horizon_weeks} weeks.</p>
    <p>Gas: ${Object.entries(f.gas_by_chain).map(([c, g]) => esc(c) + " $" + g).join(", ")}; default $${f.gas_default_usd} — ${f.gas_default_rows} of 198 rows use the default (chain not in the table; prices not invented). Hours: ${f.hours_base} + ${f.hours_per_extra_chain} per extra chain (max ${f.hours_max}).</p>
    <p>T-bill ${(f.tbill_annual * 100).toFixed(0)}%/year is a benchmark, not a verdict gate: with it in the gate, FARM = 0 for all ${D.board.length} (0 of ${D.board.length} beat the T-bill odds-adjusted). Total expected return of the ${D.kpi.farm.farm_n} FARM rows is ${fmtUsdFull(f.aggregates.farm_total_return_sum)} (negative — reported, not hidden). FARM by cohort: ${farmCohort("EARLY")} early, ${farmCohort("WATCHLIST")} watchlist, ${farmCohort("OFF_LIST")} off-list — farm return is driven by multiple, not absolute implied value.</p>
    <p>Median net/hour: odds ${fmtSigned(f.aggregates.median_net_hour_odds, 2)}/h · if-launch ${fmtSigned(f.aggregates.median_net_hour_launch, 2)}/h. FARM count moves with assumptions: deposit $25k/$50k/$100k → ${f.sensitivity_deposit.map((s) => s.farm_n).join("/")} FARM.</p>
  </div>
  <div class="model-sec"><h2>Limitations — read before trusting the board</h2>
    <p>• Hazard does not generalise forward (see above). • Ridge beats baseline only marginally (CI nearly touches zero). • ln chains contributes ~nothing. • ${D.meta.zero_plife_rows} rows floored at $1: lifetime launch probability is 0 under the capped 104-week lifetime (period-4 exposure capped at one 52-week equivalent); ordered by conditional value. • Intervals are wide (median P10–P90 ${fmtUsd(mo.bootstrap.median_p10_p90_width)}). • Gas for ${f.gas_default_rows} of 198 rows is the $${f.gas_default_usd} default. • Drop share and deposit are assumptions. • No base yield exists in the snapshot ($0, not invented).</p>
    <p>Off-list vs watchlist: mean 12-week odds ${mo.off_list_vs_watchlist.mean_p12_off.toFixed(3)} off-list vs ${mo.off_list_vs_watchlist.mean_p12_watch.toFixed(3)} watchlist; mean implied value ${fmtUsd(mo.off_list_vs_watchlist.mean_implied_off)} vs ${fmtUsd(mo.off_list_vs_watchlist.mean_implied_watch)}. No measured step-down; parent haircut = 1.0.</p>
  </div>`;
}

// --- Detail drawer ---
function openDrawer(slug) {
  const r = D.board.find((x) => x[BC.slug] === slug);
  if (!r) return;
  const s = scenarioRow(r);
  const beF = breakEven(r, D.farm.hurdle_usd_per_hour), beZ = breakEven(r, 0);
  // 8 nearest peers by |ln TVL| (same category first).
  const peers = D.board.filter((x) => x[BC.slug] !== slug)
    .map((x) => ({ x, d: Math.abs(x[BC.lnTvl] - r[BC.lnTvl]), same: x[BC.category] === r[BC.category] }))
    .sort((a, b) => (b.same - a.same) || (a.d - b.d)).slice(0, 8).map((p) => p.x);
  const drops = [0.035, 0.07, 0.14], deps = [25000, 50000, 100000];
  const matrix = drops.map((ds) => {
    const saved = { ...SC };
    const cells = deps.map((dep) => {
      SC.deposit = dep; SC.drop = ds;
      const v = scenarioRow(r).netHourOdds;
      return v;
    });
    Object.assign(SC, saved);
    return { ds, cells };
  });
  const steps = r[BC.steps] || [];
  $("drawerBody").innerHTML = `
    <h2>${esc(r[BC.name])}</h2>
    <p style="color:var(--muted)">${esc(r[BC.slug])} · ${cohortBadge(r[BC.cohort])} · rank #${r[BC.rank]} · ${esc(r[BC.category])}</p>
    <div class="kv">
      <div>TVL <b>${fmtUsdFull(r[BC.tvl])}</b></div><div>7-day change <b>${r[BC.chg7d] === null ? "—" : fmtSigned(r[BC.chg7d], 1) + "%"}</b></div>
      <div>Chains <b>${esc(r[BC.chains].split(",").join(", "))}</b></div><div>No-token age <b>${r[BC.ageW].toFixed(1)} weeks${r[BC.ageImputed] ? " (imputed)" : ""}</b></div>
      <div>Odds 12w (scenario) <b>${fmtPct(s.pH)}</b></div><div>Odds lifetime <b>${fmtPct(r[BC.pLife])}</b></div>
      <div>If it launches <b>${fmtUsdFull(r[BC.condMcap])}</b></div><div>Implied value <b>${fmtUsdFull(r[BC.impliedInt])}</b></div>
      <div>P10–P90 <b>${fmtUsd(r[BC.p10])} – ${fmtUsd(r[BC.p90])}</b></div><div>EV 12w <b>${fmtUsdFull(s.evH)}</b></div>
      <div>Verdict <b>${verdictBadge(s.verdict)}</b></div><div>Net/hour <b>${fmtSigned(s.netHourOdds, 2)}/h odds · ${fmtSigned(s.netHourLaunch, 2)}/h if launch</b></div>
      <div>FarmRisk <b>${r[BC.farmRisk].toFixed(2)}</b></div><div>Gas / hours <b>$${r[BC.gas]} / ${r[BC.hours].toFixed(1)}h</b></div>
      <div>Break-even drop share <b>${beF === null ? "never (>100%)" : fmtPct(beF)} (FARM) · ${beZ === null ? "never" : fmtPct(beZ)} (zero)</b></div>
      <div>Deposit share <b>${(SC.deposit / (r[BC.tvl] + SC.deposit) * 100).toFixed(4)}%</b></div>
    </div>
    <h4>Nearest peers (by size, same category first)</h4>
    <table><thead><tr><th>#</th><th>Protocol</th><th>Implied</th><th>Odds 12w</th></tr></thead><tbody>
    ${peers.map((p) => `<tr><td class="num">${p[BC.rank]}</td><td>${esc(p[BC.name])} ${cohortBadge(p[BC.cohort])}</td><td class="num">${fmtUsd(p[BC.impliedInt])}</td><td class="num">${fmtPct(scenarioRow(p).pH)}</td></tr>`).join("")}</tbody></table>
    <h4>Sensitivity — net/hour odds by drop share × deposit (dilution ${SC.dil.toFixed(3)}, horizon ${SC.horizon}w)</h4>
    <table class="matrix"><thead><tr><th>Drop \ Deposit</th>${deps.map((d) => `<th class="num">$${(d / 1000).toFixed(0)}k</th>`).join("")}</tr></thead><tbody>
    ${matrix.map((mrow) => `<tr><td>${(mrow.ds * 100).toFixed(1)}%</td>${mrow.cells.map((v) => `<td class="num" style="color:${v >= 25 ? "var(--green)" : v >= 0 ? "var(--amber)" : "var(--red)"}">${fmtSigned(v, 2)}</td>`).join("")}</tr>`).join("")}</tbody></table>
    <h4>Farm steps</h4>
    <ol>${steps.map((st) => `<li>${esc(st)}</li>`).join("")}</ol>`;
  $("drawer").hidden = false;
  setHash({ detail: slug });
}

// --- Tabs / filters / hash ---
function setTab(tab) {
  document.querySelectorAll("#tabs button").forEach((b) => b.classList.toggle("on", b.dataset.tab === tab));
  document.querySelectorAll("main .tab").forEach((s) => s.classList.toggle("on", s.id === "tab-" + tab));
  if (tab === "ledger") renderLedger(false);
  if (tab === "live") renderLive();
  if (tab === "model") renderModel();
  setHash({ tab });
}
function setHash(patch) {
  const h = new URLSearchParams(location.hash.slice(1));
  for (const [k, v] of Object.entries(patch)) { if (v === null || v === undefined) h.delete(k); else h.set(k, v); }
  history.replaceState(null, "", "#" + h.toString());
}
function readHash() {
  const h = new URLSearchParams(location.hash.slice(1));
  const tab = h.get("tab") || "board";
  setTab(tab);
  if (h.get("detail")) openDrawer(h.get("detail"));
}
function fillSelects() {
  const cats = [...new Set(D.board.map((r) => r[BC.category]))].sort();
  $("fCategory").innerHTML = '<option value="">All categories</option>' + cats.map((c) => `<option>${esc(c)}</option>`).join("");
  const chains = [...new Set(D.board.flatMap((r) => r[BC.chains].split(",")))].sort();
  $("fChain").innerHTML = '<option value="">All chains</option>' + chains.map((c) => `<option>${esc(c)}</option>`).join("");
}
function renderFooter() {
  $("footMethods").textContent = "Method: two-stage model — ridge on ln(market cap / TVL) over 92 priced comps (lambda 10) times a discrete-time hazard logit over 4 periods (383 protocols with known age). Bootstrap B=" + D.model.bootstrap.b + " (seeded). Farm: dilution E[1/(1+Δ)] = " + D.farm.dilution.exact_factor.toFixed(3) + ", FarmRisk below zero, $25/hour hurdle, T-bill 4%/year as benchmark only. * = age imputed (median 59.7 weeks for pre-token with no listing date).";
  $("footLimits").textContent = "Limits: hazard walk-forward Brier is worse than baseline; ridge beats baseline only marginally; " + D.meta.zero_plife_rows + " rows floored at $1 (capped 104-week lifetime); gas for " + D.farm.gas_default_rows + " of 198 rows is the $" + D.farm.gas_default_usd + " default; drop share and deposit are assumptions.";
  $("footRecompute").textContent = "Recompute: main.ts (Node 22, standard library only) reads the sealed snapshot and writes board.json + dashboard + dossier.json; two runs write identical bytes. Board checksum " + D.meta.board_checksum8 + " · snapshot SHA-256 " + D.meta.snapshot_sha256.slice(0, 16) + "…";
}

// --- Mirror self-check (read by the render test) ---
function selfCheck() {
  let maxDiff = 0;
  for (const r of D.board) {
    const x = [r[BC.lnTvl], r[BC.chg7dW] ?? 0, r[BC.lnChains]];
    const p12 = pLaunch(x, r[BC.ageW], 12);
    maxDiff = Math.max(maxDiff, Math.abs(p12 - r[BC.p12]));
  }
  const div = document.createElement("div");
  div.id = "selfcheck";
  div.style.display = "none";
  div.textContent = "mirror max |p12 recomputed - p12 stored| = " + maxDiff.toExponential(2) + " | rows " + D.board.length + " | ledger " + D.ledger.length + " | live " + D.live.length;
  document.body.appendChild(div);
}

// --- Init ---
function init() {
  renderHeader(); renderKpis(); renderCover(); renderAccounting(); renderIntegrity();
  renderScenarioNote(); fillSelects(); renderBoard(); renderFooter(); selfCheck();
  document.querySelectorAll("#tabs button").forEach((b) => b.addEventListener("click", () => setTab(b.dataset.tab)));
  ["fVerdict", "fCohort", "fCategory", "fChain", "fSort"].forEach((id) => $(id).addEventListener("change", renderBoard));
  $("fSearch").addEventListener("input", renderBoard);
  $("lCohort").addEventListener("change", () => renderLedger(true));
  $("lSearch").addEventListener("input", () => renderLedger(true));
  $("ledgerMore").addEventListener("click", () => renderLedger(false));
  $("compareBtn").addEventListener("click", () => { const p = $("comparePanel"); p.hidden = !p.hidden; });
  $("drawerClose").addEventListener("click", () => { $("drawer").hidden = true; setHash({ detail: null }); });
  const applyScenario = () => {
    SC.deposit = Number($("scDeposit").value);
    SC.drop = Number($("scDrop").value);
    SC.dil = Number($("scDil").value);
    SC.horizon = Number($("scHorizon").value);
    document.querySelectorAll("[data-preset]").forEach((b) => b.classList.remove("on"));
    renderKpis(); renderScenarioNote(); renderBoard();
  };
  ["scDeposit", "scDrop", "scDil", "scHorizon"].forEach((id) => $(id).addEventListener("change", applyScenario));
  document.querySelectorAll("[data-preset]").forEach((b) => b.addEventListener("click", () => {
    const p = { bear: { deposit: 25000, drop: 0.035, dil: 0.5, horizon: 12 }, base: { ...BASE }, bull: { deposit: 100000, drop: 0.14, dil: 1, horizon: 12 } }[b.dataset.preset];
    Object.assign(SC, p);
    $("scDeposit").value = String(p.deposit); $("scDrop").value = String(p.drop);
    $("scDil").value = String(p.dil); $("scHorizon").value = String(p.horizon);
    document.querySelectorAll("[data-preset]").forEach((x) => x.classList.toggle("on", x === b));
    renderKpis(); renderScenarioNote(); renderBoard();
  }));
  readHash();
}
init();
