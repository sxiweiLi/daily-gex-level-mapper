"use strict";
/*
 * gex.js — client-side port of gex_core.py (the Python backend's math).
 *
 * Dealer convention (SqueezeMetrics): dealers LONG calls, SHORT puts.
 *   GEX_call = gamma * OI * 100 * spot^2 * 0.01            (positive)
 *   GEX_put  = gamma * OI * 100 * spot^2 * 0.01 * (-1)     (negative)
 * `100` = contract multiplier; `spot^2 * 0.01` = dollar-gamma per 1% move.
 *
 * On a spot override we recompute gamma with Black-Scholes at the new price
 * (the feed gamma is only valid at CBOE's prior close):
 *   gamma = N'(d1) / (S * sigma * sqrt(T))
 *
 * analyze() returns the SAME payload shape as the Flask /api/gex endpoint so
 * the UI render code is identical to the server version.
 */

const DEFAULT_R = 0.045; // update from the 3-month T-bill when it drifts
const CONTRACT_MULTIPLIER = 100;
const OSI_RE = /^(.+?)(\d{6})([CP])(\d{8})$/;
const ET = "America/New_York";
const MS_PER_YEAR = 365 * 24 * 3600 * 1000;

// ---- timezone helpers (expiries are at 16:00 ET) ---------------------------
// Intl.DateTimeFormat construction is very expensive, so formatters are built
// once and the per-expiry-date ET instant is memoized (a chain has ~30 distinct
// expiries, not 30k). Without this, the spot-scrub hot path constructs thousands
// of formatters per recompute and stalls for seconds.
const _fmtCache = {};
function _fmt(opts) {
  const k = JSON.stringify(opts);
  return _fmtCache[k] || (_fmtCache[k] = new Intl.DateTimeFormat("en-US", opts));
}
function tzOffsetMs(tz, date) {
  const dtf = _fmt({
    timeZone: tz, hour12: false,
    year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit",
  });
  const p = Object.fromEntries(dtf.formatToParts(date).map((x) => [x.type, x.value]));
  let h = p.hour === "24" ? "00" : p.hour;
  const asUTC = Date.UTC(+p.year, +p.month - 1, +p.day, +h, +p.minute, +p.second);
  return asUTC - date.getTime();
}
function zonedInstantMs(y, mo, d, hh, mm, tz) {
  const guess = Date.UTC(y, mo - 1, d, hh, mm, 0);
  return guess - tzOffsetMs(tz, new Date(guess)); // epoch ms for that ET wall-clock time
}
const _expiryInstant = new Map();
function expiryInstantMs(y, mo, d) {
  const k = y * 10000 + mo * 100 + d;
  let v = _expiryInstant.get(k);
  if (v === undefined) { v = zonedInstantMs(y, mo, d, 16, 0, ET); _expiryInstant.set(k, v); }
  return v;
}
function etTodayParts() {
  const dtf = _fmt({ timeZone: ET, year: "numeric", month: "2-digit", day: "2-digit" });
  const p = Object.fromEntries(dtf.formatToParts(new Date()).map((x) => [x.type, x.value]));
  return { y: +p.year, m: +p.month, d: +p.day };
}

// ---- math primitives -------------------------------------------------------
function normPdf(x) { return Math.exp(-0.5 * x * x) / Math.sqrt(2 * Math.PI); }

// Black-Scholes gamma (calls == puts). Returns 0 for degenerate inputs.
function bsGamma(S, K, T, sigma, r = DEFAULT_R, q = 0) {
  if (!(T > 0) || !(sigma > 0) || !(S > 0) || !(K > 0)) return 0;
  const sqrtT = Math.sqrt(T);
  const d1 = (Math.log(S / K) + (r - q + 0.5 * sigma * sigma) * T) / (sigma * sqrtT);
  return normPdf(d1) / (S * sigma * sqrtT);
}

// ---- validation + parse ----------------------------------------------------
function validateShape(raw) {
  if (!raw || typeof raw !== "object" || !raw.data) throw new Error("CBOE schema changed: 'data' missing.");
  if (raw.data.current_price == null) throw new Error("CBOE schema changed: 'data.current_price' missing.");
  if (!Array.isArray(raw.data.options)) throw new Error("CBOE schema changed: 'data.options' is not a list.");
  if (raw.data.options.length === 0) throw new Error("Empty options chain returned by CBOE.");
  const s = raw.data.options[0];
  for (const f of ["option", "gamma", "open_interest", "iv"]) {
    if (!(f in s)) throw new Error(`CBOE schema changed: contracts missing '${f}'.`);
  }
}

function parseContracts(raw) {
  const out = [];
  for (const o of raw.data.options) {
    const m = OSI_RE.exec(o.option || "");
    if (!m) continue;
    const yy = +m[2].slice(0, 2), mo = +m[2].slice(2, 4), dd = +m[2].slice(4, 6);
    const iv = +o.iv || 0;
    if (!(iv > 0)) continue; // drop dead strikes
    out.push({
      symbol: o.option,
      expY: 2000 + yy, expM: mo, expD: dd,
      type: m[3],
      strike: parseInt(m[4], 10) / 1000,
      gamma: +o.gamma || 0,
      iv,
      oi: +o.open_interest || 0,
    });
  }
  if (out.length === 0) throw new Error("No parseable contracts with iv > 0.");
  return out;
}

// ---- DTE filter ------------------------------------------------------------
function filterDte(contracts, dte) {
  const t = etTodayParts();
  const todayUTC = Date.UTC(t.y, t.m - 1, t.d);
  let filtered;
  if (String(dte).toLowerCase() === "all") {
    filtered = contracts;
  } else {
    const n = parseInt(dte, 10);
    filtered = contracts.filter((c) => {
      const days = Math.round((Date.UTC(c.expY, c.expM - 1, c.expD) - todayUTC) / 86400000);
      return n === 0 ? days === 0 : days >= 0 && days <= n;
    });
  }
  if (filtered.length === 0) throw new Error(`No contracts expire within DTE window (${dte}). Try a larger value or 'all'.`);
  const exps = new Set(filtered.map((c) => `${c.expY}-${c.expM}-${c.expD}`));
  return { filtered, nExp: exps.size, nContracts: filtered.length };
}

function tYears(c, nowMs) {
  return (expiryInstantMs(c.expY, c.expM, c.expD) - nowMs) / MS_PER_YEAR;
}

// ---- GEX -------------------------------------------------------------------
function computeGex(contracts, spot, recompute, r) {
  const nowMs = Date.now();
  const rows = [];
  for (const c of contracts) {
    let gamma;
    if (recompute) {
      const T = tYears(c, nowMs);
      if (!(T > 0)) continue; // drop expired
      gamma = bsGamma(spot, c.strike, T, c.iv, r);
    } else {
      gamma = c.gamma;
    }
    const sign = c.type === "C" ? 1 : -1;
    const gex = gamma * c.oi * CONTRACT_MULTIPLIER * spot * spot * 0.01 * sign;
    rows.push({ strike: c.strike, type: c.type, gex });
  }
  if (rows.length === 0) throw new Error("All contracts expired (T <= 0).");
  return rows;
}

function aggregateByStrike(rows) {
  const map = new Map();
  for (const row of rows) {
    let a = map.get(row.strike);
    if (!a) { a = { strike: row.strike, call_gex: 0, put_gex: 0 }; map.set(row.strike, a); }
    if (row.type === "C") a.call_gex += row.gex; else a.put_gex += row.gex;
  }
  const agg = [...map.values()].sort((a, b) => a.strike - b.strike);
  for (const a of agg) a.net_gex = a.call_gex + a.put_gex;
  return agg;
}

// ---- gamma flip (zero-gamma) ----------------------------------------------
// Proper, spot-dependent: sweep candidate spots, recompute every contract's BS
// gamma at each candidate S (iv & OI fixed, and the S^2 dollar term moves too),
// sum net GEX, interpolate the zero crossing nearest spot.
//
// Hot path (runs on every spot-scrub frame), so the inner loop is hand-optimized:
// all per-contract constants are precomputed, and S and 1/sqrt(2π) are factored
// out of the contract sum. Net GEX at candidate S simplifies to
//   net(S) = (1/sqrt(2π)) * S * Σ_j  w[j] * exp(-d1_j^2 / 2)
// with d1_j = (ln S + b[j]) * inv[j],  w[j] = OI*100*0.01*sign / (σ·√T),
//      b[j] = (r + σ²/2)·T − ln K.
function findGammaFlip(contracts, spot, r, span = 0.15, n = 200) {
  const nowMs = Date.now();
  const N = contracts.length;
  const b = new Float64Array(N), inv = new Float64Array(N), w = new Float64Array(N);
  let m = 0;
  for (const c of contracts) {
    const T = tYears(c, nowMs);
    if (!(T > 0) || !(c.iv > 0)) continue;
    const sig = c.iv, sigSqrtT = sig * Math.sqrt(T);
    b[m] = (r + 0.5 * sig * sig) * T - Math.log(c.strike);
    inv[m] = 1 / sigSqrtT;
    w[m] = (c.oi * CONTRACT_MULTIPLIER * 0.01 * (c.type === "C" ? 1 : -1)) / sigSqrtT;
    m++;
  }
  if (m === 0) return null;

  const INV_SQRT_2PI = 0.3989422804014327;
  const lo = spot * (1 - span), hi = spot * (1 + span), step = (hi - lo) / (n - 1);
  const cand = new Float64Array(n), net = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const S = lo + step * i;
    const lnS = Math.log(S);
    let acc = 0;
    for (let j = 0; j < m; j++) {
      const d1 = (lnS + b[j]) * inv[j];
      acc += w[j] * Math.exp(-0.5 * d1 * d1);
    }
    cand[i] = S;
    net[i] = acc * S * INV_SQRT_2PI;
  }
  const crossings = [];
  for (let i = 0; i < n - 1; i++) {
    const a = net[i], bb = net[i + 1];
    if (a === 0) crossings.push(cand[i]);
    else if (a * bb < 0) crossings.push(cand[i] + (a / (a - bb)) * (cand[i + 1] - cand[i]));
  }
  if (crossings.length === 0) return null;
  return crossings.reduce((best, x) => (Math.abs(x - spot) < Math.abs(best - spot) ? x : best));
}

// ---- levels + regime -------------------------------------------------------
function keyLevels(agg, spot, topN = 10) {
  let callWall = null, pw = null, maxNet = -Infinity, minNet = Infinity;
  for (const a of agg) {
    if (a.net_gex > 0 && a.net_gex > maxNet) { maxNet = a.net_gex; callWall = a.strike; }
    if (a.net_gex < 0 && a.net_gex < minNet) { minNet = a.net_gex; pw = a.strike; }
  }
  const top = [...agg].sort((x, y) => Math.abs(y.net_gex) - Math.abs(x.net_gex)).slice(0, topN)
    .map((a) => ({
      strike: a.strike,
      call_gex_bn: a.call_gex / 1e9,
      put_gex_bn: a.put_gex / 1e9,
      net_gex_bn: a.net_gex / 1e9,
      dist_pct: ((a.strike - spot) / spot) * 100,
      above_spot: a.strike >= spot,
    }));
  return { call_wall: callWall, put_wall: pw, top };
}

function regime(net) {
  return net >= 0
    ? { sign: "positive", label: "POSITIVE GAMMA", text: "vol suppression, dealers fade moves, expect pinning/mean-reversion" }
    : { sign: "negative", label: "NEGATIVE GAMMA", text: "vol amplification, dealers chase moves, expect trending/squeezes" };
}

// ---- orchestration ---------------------------------------------------------
// Parse the full chain ONCE per ticker (regex + allocation over the whole chain
// is the expensive part). The result is reused by every compute() so the
// spot-scrub slider only pays for filter + GEX + flip, not re-parsing.
function parse(raw) {
  validateShape(raw);
  return {
    contracts: parseContracts(raw),
    priorClose: +raw.data.current_price,
    dataTimestamp: raw.timestamp || (raw.data && raw.data.last_trade_time) || "",
  };
}

// compute() takes a parsed chain and returns the payload (same shape as the
// Python backend). This is the hot path called on every DTE/spot change.
function compute(parsed, ticker, { dte = "5", spotOverride = null, r = DEFAULT_R } = {}) {
  const { contracts, priorClose, dataTimestamp } = parsed;
  const { filtered, nExp, nContracts } = filterDte(contracts, dte);

  const recompute = spotOverride != null;
  const spot = recompute ? +spotOverride : priorClose;

  const rows = computeGex(filtered, spot, recompute, r);
  const agg = aggregateByStrike(rows);
  const netDollars = agg.reduce((s, a) => s + a.net_gex, 0);
  const levels = keyLevels(agg, spot);
  const flip = findGammaFlip(filtered, spot, r);

  const warnings = [];
  if (!recompute) warnings.push("Levels are based on CBOE's prior-session close, not live premarket spot. Toggle 'Override spot' to recompute gamma at the real price.");
  warnings.push("Open interest is prior-day OCC settlement (published overnight). This is correct and expected premarket — there is no intraday OI.");

  return {
    ticker: ticker.toUpperCase().replace(/^_/, ""),
    data_timestamp: dataTimestamp,
    from_cache: false,
    spot_used: spot,
    spot_source: recompute ? "override" : "prior_close",
    prior_close: priorClose,
    r,
    dte_filter: String(dte),
    n_expirations: nExp,
    n_contracts: nContracts,
    net_gex_bn: netDollars / 1e9,
    regime: regime(netDollars),
    call_wall: levels.call_wall,
    put_wall: levels.put_wall,
    gamma_flip: flip,
    top10: levels.top,
    strikes: agg.map((a) => ({
      strike: a.strike,
      call_gex_bn: a.call_gex / 1e9,
      put_gex_bn: a.put_gex / 1e9,
      net_gex_bn: a.net_gex / 1e9,
      dist_pct: ((a.strike - spot) / spot) * 100,
      above_spot: a.strike >= spot,
    })),
    warnings,
  };
}

// Convenience: parse + compute in one call (used for one-off analysis / tests).
function analyze(raw, ticker, opts) { return compute(parse(raw), ticker, opts); }

window.GEX = { parse, compute, analyze, DEFAULT_R };
