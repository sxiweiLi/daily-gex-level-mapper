"use strict";

// ----------------------------------------------------------------------------
// State
// ----------------------------------------------------------------------------
const state = {
  ticker: "SPX",
  dte: "5",
  useSpot: false,
  spot: null,        // override value when useSpot is true
  priorClose: null,  // from last successful load; centers the slider
  last: null,        // last result payload
};

let chart = null;
let sliderTimer = null;
let reqSeq = 0; // monotonic id so a slow earlier response can't overwrite a newer one

const $ = (id) => document.getElementById(id);

// ----------------------------------------------------------------------------
// Fetch + render orchestration
// ----------------------------------------------------------------------------
async function load({ refresh = false } = {}) {
  const params = new URLSearchParams({ ticker: state.ticker, dte: state.dte });
  if (state.useSpot && state.spot != null) params.set("spot", state.spot);
  if (refresh) params.set("refresh", "1");

  const myseq = ++reqSeq;
  setStatus("Loading " + state.ticker + " …", "loading");
  try {
    const resp = await fetch("/api/gex?" + params.toString());
    const data = await resp.json();
    if (myseq !== reqSeq) return; // a newer request superseded this one — discard
    if (!resp.ok) throw new Error(data.error || ("HTTP " + resp.status));
    state.last = data;
    if (state.priorClose === null || !state.useSpot) {
      state.priorClose = data.prior_close;
    }
    initSpotControls(data);
    render(data);
    clearStatus();
  } catch (err) {
    if (myseq === reqSeq) showError(err.message);
  }
}

// Re-fetch with a new spot only (slider scrub) — keeps the chain cached server-side.
function scrub(value) {
  state.spot = value;
  $("spotInput").value = value;
  clearTimeout(sliderTimer);
  sliderTimer = setTimeout(() => load(), 140);
}

// ----------------------------------------------------------------------------
// Spot controls
// ----------------------------------------------------------------------------
function initSpotControls(data) {
  const center = state.priorClose ?? data.spot_used;
  const slider = $("spotSlider");
  const lo = +(center * 0.85).toFixed(2);
  const hi = +(center * 1.15).toFixed(2);
  slider.min = lo;
  slider.max = hi;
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
// Render
// ----------------------------------------------------------------------------
function render(d) {
  $("results").classList.remove("hidden");

  // data stamp
  $("dataStamp").textContent =
    `${d.ticker}  ·  data: ${d.data_timestamp || "n/a"}${d.from_cache ? "  (cached)" : ""}\n` +
    `${d.n_contracts} contracts · ${d.n_expirations} expiries · DTE ${d.dte_filter}`;

  // regime banner
  const banner = $("regimeBanner");
  banner.className = "regime " + d.regime.sign;
  banner.innerHTML =
    `<span class="net">NET GEX ${fmtBn(d.net_gex_bn)} $Bn</span>` +
    `<span class="label">${d.regime.label}</span> — <span class="desc">${d.regime.text}</span>`;

  // level cards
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
  $("caveats").innerHTML = d.warnings
    .map((w) => `<div class="warn">⚠ ${w}</div>`)
    .join("");
}

// ----------------------------------------------------------------------------
// Chart — strikes on a linear x-axis, stacked call/put GEX bars,
// vertical level lines at spot / call wall / put wall / gamma flip.
// ----------------------------------------------------------------------------
function renderChart(d) {
  const spot = d.spot_used;
  // Window strikes to a readable band around spot, but always keep the walls/flip.
  const band = spot * 0.08;
  const keep = new Set([d.call_wall, d.put_wall, d.gamma_flip].filter((x) => x != null));
  let strikes = d.strikes.filter(
    (s) => Math.abs(s.strike - spot) <= band || keep.has(s.strike)
  );
  if (strikes.length < 4) strikes = d.strikes; // tiny chains: show everything
  strikes.sort((a, b) => a.strike - b.strike);

  const callData = strikes.map((s) => ({ x: s.strike, y: s.call_gex_bn }));
  const putData = strikes.map((s) => ({ x: s.strike, y: s.put_gex_bn }));

  // Stagger label positions so clustered levels don't overprint each other.
  const annos = {};
  addLine(annos, "spot", spot, "Spot " + fmtPx(spot), "#ffd23f", false, "end");
  if (d.call_wall != null) addLine(annos, "cw", d.call_wall, "Call wall " + fmtPx(d.call_wall), "#2ecc71", false, "start");
  if (d.put_wall != null) addLine(annos, "pw", d.put_wall, "Put wall " + fmtPx(d.put_wall), "#ff5b5b", false, "start");
  if (d.gamma_flip != null) addLine(annos, "flip", d.gamma_flip, "Flip " + fmtPx(d.gamma_flip), "#ff9f1c", true, "center");

  const cfg = {
    type: "bar",
    data: {
      datasets: [
        { label: "Call γ", data: callData, backgroundColor: "rgba(46,204,113,.75)", stack: "g" },
        { label: "Put γ", data: putData, backgroundColor: "rgba(255,91,91,.75)", stack: "g" },
      ],
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      animation: false,
      parsing: false,
      scales: {
        x: {
          type: "linear",
          title: { display: true, text: "Strike", color: "#8b97a8" },
          ticks: { color: "#8b97a8" },
          grid: { color: "rgba(42,51,70,.5)" },
        },
        y: {
          stacked: true,
          title: { display: true, text: "Dealer GEX ($Bn per 1% move)", color: "#8b97a8" },
          ticks: { color: "#8b97a8" },
          grid: { color: "rgba(42,51,70,.5)" },
        },
      },
      plugins: {
        legend: { display: false },
        tooltip: {
          callbacks: {
            title: (items) => "Strike " + fmtPx(items[0].parsed.x),
            label: (it) => `${it.dataset.label}: ${fmtBn(it.parsed.y)} $Bn`,
          },
        },
        annotation: { annotations: annos },
      },
    },
  };

  // Bar width on a linear axis: flex-fill the spacing between strikes.
  cfg.data.datasets.forEach((ds) => { ds.barPercentage = 0.9; ds.categoryPercentage = 1.0; });

  if (chart) {
    chart.data = cfg.data;
    chart.options = cfg.options;
    chart.update();
  } else {
    chart = new Chart($("gexChart"), cfg);
  }
}

function addLine(annos, key, value, label, color, dashed, position) {
  annos[key] = {
    type: "line",
    xMin: value,
    xMax: value,
    borderColor: color,
    borderWidth: 2,
    borderDash: dashed ? [6, 4] : [],
    label: {
      display: true,
      content: label,
      position: position || "start",
      backgroundColor: color,
      color: "#0b0e14",
      font: { size: 10, weight: "bold" },
      padding: 3,
    },
  };
}

// ----------------------------------------------------------------------------
// Formatting helpers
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
  $("loadBtn").onclick = () => { state.priorClose = null; load(); };
  $("refreshBtn").onclick = () => { state.priorClose = null; load({ refresh: true }); };

  $("tickerInput").addEventListener("keydown", (e) => {
    if (e.key === "Enter") { state.ticker = e.target.value.trim().toUpperCase(); state.priorClose = null; load(); }
  });
  $("loadBtn").addEventListener("click", () => { state.ticker = $("tickerInput").value.trim().toUpperCase(); });

  $("presets").addEventListener("click", (e) => {
    const t = e.target.getAttribute("data-t");
    if (!t) return;
    state.ticker = t; $("tickerInput").value = t; state.priorClose = null; load();
  });

  $("dteSeg").addEventListener("click", (e) => {
    const dte = e.target.getAttribute("data-dte");
    if (!dte) return;
    [...$("dteSeg").children].forEach((b) => b.classList.toggle("active", b === e.target));
    state.dte = dte; load();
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
    load();
  });

  $("spotSlider").addEventListener("input", (e) => scrub(parseFloat(e.target.value)));
  $("spotInput").addEventListener("change", (e) => {
    const v = parseFloat(e.target.value);
    if (!isNaN(v)) { $("spotSlider").value = v; scrub(v); }
  });
}

wire();
load();
