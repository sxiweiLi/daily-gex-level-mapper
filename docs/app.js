"use strict";

// ----------------------------------------------------------------------------
// Static GitHub Pages build: no backend. We fetch the CBOE chain through a public
// CORS proxy (CBOE has no CORS header), then run all GEX math in the browser
// (see gex.js). The full chain is cached in memory per ticker, so DTE/spot
// changes — including the spot-scrub slider — recompute instantly with no refetch.
// ----------------------------------------------------------------------------

const INDEX_TICKERS = new Set(["SPX", "VIX", "XSP", "NDX", "RUT", "DJX", "SPXW", "OEX"]);

// Tried in order; first one returning a valid chain wins. codetabs handles the
// large index chains (~13MB); allorigins/raw is a fallback for smaller tickers.
const PROXIES = [
  (u) => `https://api.codetabs.com/v1/proxy/?quest=${u}`,
  (u) => `https://api.allorigins.win/raw?url=${encodeURIComponent(u)}`,
];

function cboeUrl(ticker) {
  const t = ticker.trim().toUpperCase().replace(/^_/, "");
  const sym = INDEX_TICKERS.has(t) ? "_" + t : t;
  return `https://cdn.cboe.com/api/global/delayed_quotes/options/${sym}.json`;
}

const state = {
  ticker: "SPX",
  dte: "5",
  useSpot: false,
  spot: null,
  priorClose: null,
  rawByTicker: {},    // in-memory raw chain cache (too big for localStorage)
  parsedByTicker: {}, // parsed-once chain (so scrubs don't re-parse 30k contracts)
  last: null,
};

let chart = null;
let reqSeq = 0;
let scrubTimer = null;

const $ = (id) => document.getElementById(id);

// ----------------------------------------------------------------------------
// Fetch chain via proxy (only when ticker not already in memory)
// ----------------------------------------------------------------------------
async function fetchChain(ticker) {
  const key = ticker.toUpperCase().replace(/^_/, "");
  if (state.rawByTicker[key]) return state.rawByTicker[key];

  const url = cboeUrl(ticker);
  let lastErr = null;
  for (const proxy of PROXIES) {
    try {
      const resp = await fetch(proxy(url));
      if (!resp.ok) { lastErr = new Error(`proxy HTTP ${resp.status}`); continue; }
      const raw = await resp.json();
      if (!raw || !raw.data || !Array.isArray(raw.data.options) || raw.data.options.length === 0) {
        lastErr = new Error("proxy returned no chain (ticker invalid or proxy truncated)");
        continue;
      }
      state.rawByTicker[key] = raw;
      return raw;
    } catch (e) {
      lastErr = e;
    }
  }
  throw new Error(
    `Couldn't load ${key} via the public proxies (${lastErr ? lastErr.message : "unknown"}). ` +
    `Check the ticker, or the free proxy may be down/rate-limited — try again.`
  );
}

// ----------------------------------------------------------------------------
// Load (fetch if needed) then analyze + render
// ----------------------------------------------------------------------------
async function loadTicker() {
  const myseq = ++reqSeq;
  const key = state.ticker.toUpperCase().replace(/^_/, "");
  const cached = !!state.rawByTicker[key];
  setStatus(cached ? `Computing ${key}…` : `Fetching ${key} chain via public proxy — large index chains can take 10–20s…`, "loading");
  try {
    const raw = await fetchChain(state.ticker);
    if (myseq !== reqSeq) return;
    if (!state.parsedByTicker[key]) state.parsedByTicker[key] = GEX.parse(raw); // parse once
    state.priorClose = state.parsedByTicker[key].priorClose;
    analyzeAndRender();
    clearStatus();
  } catch (err) {
    if (myseq === reqSeq) showError(err.message);
  }
}

// Pure client-side recompute from the parsed-once chain (no network, no re-parse).
function analyzeAndRender() {
  const key = state.ticker.toUpperCase().replace(/^_/, "");
  const parsed = state.parsedByTicker[key];
  if (!parsed) return;
  try {
    const data = GEX.compute(parsed, key, {
      dte: state.dte,
      spotOverride: state.useSpot ? state.spot : null,
    });
    state.last = data;
    if (state.priorClose === null || !state.useSpot) state.priorClose = data.prior_close;
    initSpotControls(data);
    render(data);
    clearStatus();
  } catch (err) {
    showError(err.message);
  }
}

// Slider scrub: local recompute, throttled (~16ms). setTimeout (not rAF) so it
// still fires when the tab is backgrounded; always recomputes from the latest value.
function scrub(value) {
  state.spot = value;
  $("spotInput").value = value;
  if (scrubTimer) return;
  scrubTimer = setTimeout(() => { scrubTimer = null; analyzeAndRender(); }, 16);
}

// ----------------------------------------------------------------------------
// Spot controls
// ----------------------------------------------------------------------------
function initSpotControls(data) {
  const center = state.priorClose ?? data.spot_used;
  const slider = $("spotSlider");
  slider.min = +(center * 0.85).toFixed(2);
  slider.max = +(center * 1.15).toFixed(2);
  slider.step = Math.max(0.01, +(center * 0.0005).toFixed(2));
  if (!state.useSpot) {
    slider.value = center;
    $("spotInput").value = "";
    $("spotInput").placeholder = center.toFixed(2);
  } else {
    slider.value = state.spot ?? center;
  }
  $("spotHint").textContent = state.useSpot
    ? `Override active — gamma recomputed via Black-Scholes (r=${data.r}). Drag to scrub.`
    : "Using CBOE prior close — check the box to scrub a live premarket price.";
}

// ----------------------------------------------------------------------------
// Render (identical payload shape to the Flask version)
// ----------------------------------------------------------------------------
function render(d) {
  $("results").classList.remove("hidden");

  $("dataStamp").textContent =
    `${d.ticker}  ·  data: ${d.data_timestamp || "n/a"}\n` +
    `${d.n_contracts} contracts · ${d.n_expirations} expiries · DTE ${d.dte_filter}`;

  const banner = $("regimeBanner");
  banner.className = "regime " + d.regime.sign;
  banner.innerHTML =
    `<span class="net">NET GEX ${fmtBn(d.net_gex_bn)} $Bn</span>` +
    `<span class="label">${d.regime.label}</span> — <span class="desc">${d.regime.text}</span>`;

  const spotMeta = d.spot_source === "override" ? "override (BS recompute)" : "prior close";
  $("levelCards").innerHTML = [
    card("spot", "Spot used", fmtPx(d.spot_used), spotMeta),
    card("cw", "Call wall", d.call_wall != null ? fmtPx(d.call_wall) : "—", "resistance / pin magnet"),
    card("pw", "Put wall", d.put_wall != null ? fmtPx(d.put_wall) : "—", "downside support"),
    card("flip", "Gamma flip", d.gamma_flip != null ? fmtPx(d.gamma_flip) : "—",
         d.gamma_flip != null ? relTo(d.gamma_flip, d.spot_used) : "no crossing ±15%"),
  ].join("");

  renderTable(d);
  renderChart(d);
  renderCaveats(d);
}

function card(cls, k, v, meta) {
  return `<div class="card ${cls}"><div class="k">${k}</div><div class="v">${v}</div><div class="meta">${meta}</div></div>`;
}

function renderTable(d) {
  const body = $("topTable").querySelector("tbody");
  body.innerHTML = d.top10.map((r, i) => {
    const side = r.above_spot
      ? `<span class="side-pill above">above</span>`
      : `<span class="side-pill below">below</span>`;
    return `<tr>
      <td>${i + 1}</td>
      <td>${fmtPx(r.strike)}</td>
      <td class="${r.net_gex_bn >= 0 ? "pos" : "neg"}">${fmtBn(r.net_gex_bn)}</td>
      <td class="pos">${fmtBn(r.call_gex_bn)}</td>
      <td class="neg">${fmtBn(r.put_gex_bn)}</td>
      <td>${fmtBn(r.dist_pct)}%</td>
      <td>${side}</td>
    </tr>`;
  }).join("");
}

function renderCaveats(d) {
  $("caveats").innerHTML = d.warnings.map((w) => `<div class="warn">⚠ ${w}</div>`).join("");
}

// ----------------------------------------------------------------------------
// Chart — strikes on a linear x-axis, stacked call/put GEX bars,
// vertical level lines at spot / call wall / put wall / gamma flip.
// ----------------------------------------------------------------------------
function renderChart(d) {
  const spot = d.spot_used;
  const band = spot * 0.08;
  const keep = new Set([d.call_wall, d.put_wall, d.gamma_flip].filter((x) => x != null));
  let strikes = d.strikes.filter((s) => Math.abs(s.strike - spot) <= band || keep.has(s.strike));
  if (strikes.length < 4) strikes = d.strikes;
  strikes.sort((a, b) => a.strike - b.strike);

  const callData = strikes.map((s) => ({ x: s.strike, y: s.call_gex_bn }));
  const putData = strikes.map((s) => ({ x: s.strike, y: s.put_gex_bn }));

  const annos = {};
  addLine(annos, "spot", spot, "Spot " + fmtPx(spot), "#ffd23f", false, "end");
  if (d.call_wall != null) addLine(annos, "cw", d.call_wall, "Call wall " + fmtPx(d.call_wall), "#2ecc71", false, "start");
  if (d.put_wall != null) addLine(annos, "pw", d.put_wall, "Put wall " + fmtPx(d.put_wall), "#ff5b5b", false, "start");
  if (d.gamma_flip != null) addLine(annos, "flip", d.gamma_flip, "Flip " + fmtPx(d.gamma_flip), "#ff9f1c", true, "center");

  const cfg = {
    type: "bar",
    data: {
      datasets: [
        { label: "Call γ", data: callData, backgroundColor: "rgba(46,204,113,.75)", stack: "g", barPercentage: 0.9, categoryPercentage: 1.0 },
        { label: "Put γ", data: putData, backgroundColor: "rgba(255,91,91,.75)", stack: "g", barPercentage: 0.9, categoryPercentage: 1.0 },
      ],
    },
    options: {
      responsive: true, maintainAspectRatio: false, animation: false, parsing: false,
      scales: {
        x: { type: "linear", title: { display: true, text: "Strike", color: "#8b97a8" }, ticks: { color: "#8b97a8" }, grid: { color: "rgba(42,51,70,.5)" } },
        y: { stacked: true, title: { display: true, text: "Dealer GEX ($Bn per 1% move)", color: "#8b97a8" }, ticks: { color: "#8b97a8" }, grid: { color: "rgba(42,51,70,.5)" } },
      },
      plugins: {
        legend: { display: false },
        tooltip: { callbacks: { title: (it) => "Strike " + fmtPx(it[0].parsed.x), label: (it) => `${it.dataset.label}: ${fmtBn(it.parsed.y)} $Bn` } },
        annotation: { annotations: annos },
      },
    },
  };

  if (chart) { chart.data = cfg.data; chart.options = cfg.options; chart.update(); }
  else { chart = new Chart($("gexChart"), cfg); }
}

function addLine(annos, key, value, label, color, dashed, position) {
  annos[key] = {
    type: "line", xMin: value, xMax: value,
    borderColor: color, borderWidth: 2, borderDash: dashed ? [6, 4] : [],
    label: { display: true, content: label, position: position || "start", backgroundColor: color, color: "#0b0e14", font: { size: 10, weight: "bold" }, padding: 3 },
  };
}

// ----------------------------------------------------------------------------
// Formatting + status helpers
// ----------------------------------------------------------------------------
const fmtBn = (x) => (x >= 0 ? "+" : "") + x.toFixed(2);
const fmtPx = (x) => x.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const relTo = (a, b) => (a > b ? "above spot" : "below spot");

function setStatus(msg, cls) { const s = $("status"); s.className = "status " + (cls || ""); s.textContent = msg; }
function clearStatus() { const s = $("status"); s.className = "status"; s.textContent = ""; }
function showError(msg) { const s = $("status"); s.className = "status error"; s.textContent = "Error: " + msg; }

// ----------------------------------------------------------------------------
// Wiring
// ----------------------------------------------------------------------------
function wire() {
  $("loadBtn").onclick = () => { state.ticker = $("tickerInput").value.trim().toUpperCase(); loadTicker(); };
  $("tickerInput").addEventListener("keydown", (e) => {
    if (e.key === "Enter") { state.ticker = e.target.value.trim().toUpperCase(); loadTicker(); }
  });
  // Force a re-fetch (drop cached chain for this ticker)
  $("refreshBtn").onclick = () => {
    const key = state.ticker.toUpperCase().replace(/^_/, "");
    delete state.rawByTicker[key];
    delete state.parsedByTicker[key];
    loadTicker();
  };

  $("presets").addEventListener("click", (e) => {
    const t = e.target.getAttribute("data-t");
    if (!t) return;
    state.ticker = t; $("tickerInput").value = t; loadTicker();
  });

  $("dteSeg").addEventListener("click", (e) => {
    const dte = e.target.getAttribute("data-dte");
    if (!dte) return;
    [...$("dteSeg").children].forEach((b) => b.classList.toggle("active", b === e.target));
    state.dte = dte;
    analyzeAndRender(); // no refetch — chain already in memory
  });

  $("useSpot").addEventListener("change", (e) => {
    state.useSpot = e.target.checked;
    $("spotInput").disabled = !state.useSpot;
    $("spotSlider").disabled = !state.useSpot;
    if (state.useSpot) {
      state.spot = state.priorClose ?? (state.last ? state.last.spot_used : null);
      $("spotInput").value = state.spot != null ? state.spot.toFixed(2) : "";
      if (state.spot != null) $("spotSlider").value = state.spot;
    } else {
      state.spot = null;
    }
    analyzeAndRender();
  });

  $("spotSlider").addEventListener("input", (e) => scrub(parseFloat(e.target.value)));
  $("spotInput").addEventListener("change", (e) => {
    const v = parseFloat(e.target.value);
    if (!isNaN(v)) { $("spotSlider").value = v; scrub(v); }
  });
}

wire();
loadTicker();
