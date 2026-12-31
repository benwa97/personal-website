/* ------------------------------------------------------------------
   Reservoir Gauge — reservoir-app.js

   Fetches JSON from /api/reservoir?dam=rice|willow (a Cloudflare Pages
   Function backed by KV, populated hourly by wvic-data-collector) and
   renders current readings, trend charts, and a recent-readings table.

   Chart.js is imported as a proper npm dependency (run `npm install
   chart.js` in the project root) and bundled by Astro/Vite at build
   time -- no external CDN script tag, no runtime dependency on a
   third-party host being reachable.
------------------------------------------------------------------- */

import Chart from "chart.js/auto";
import "chartjs-adapter-date-fns";
import {
  HOUR_MS,
  DAY_MS,
  toNumber,
  parseSiteDay,
  toCentral,
  centralNow,
  fetchReservoirData,
  loadWeather,
  loadSnow,
  loadDam,
  fmt2,
  fmtDateTime,
  TREND_HOURS,
  PREDICTION_HOURS,
  PREDICTION_MARGIN_FT,
  LEVEL_ALERT_DROP_FT,
  TREND_META,
  computeTrend,
  computeSummary,
  closestRowTo,
  describeChange,
  fmtFeet,
  relativeToFull,
  isWinter,
  isSummer,
  calendarDaysBetween,
  isWeatherStale,
  SNOW_DAYS,
  computeSnow,
  COLD_WATER_F,
  estimateWaterTemp,
  waterTrend,
  computeWaterTemp,
} from "./reservoir-data.js";

const SOURCES = {
  rice: { label: "Rice Reservoir", color: "river" },
  willow: { label: "Willow Reservoir", color: "moss" },
};

const REFRESH_INTERVAL_MS = 5 * 60 * 1000; // re-check the API every 5 minutes
const SYNC_STALE_AFTER_MS = 60 * 60 * 1000; // flag as stale if we haven't synced with WVIC in 60min (3 missed 20-min cycles)

const state = {
  activeDam: "rice",
  range: "30",
  data: {}, // dam key -> array of row objects
  river: [], // once-a-day Wisconsin River flow at Merrill vs. WVIC's target
  weather: [], // once-a-day average air temperature at Rice
  forecast: [], // the same for today onward, plus wind
  snow: [], // once-a-day snow measured at Rice
  daily: {}, // dam key -> array of once-a-day records
  lastSynced: {}, // dam key -> Date | null (when we last successfully reached WVIC)
};

// Chart colors come from the variables in reservoir.css, so they follow its
// light and dark themes. Keep those as 6-digit hex: charts append an opacity.
let colors = readColors();

function readColors() {
  const styles = getComputedStyle(document.documentElement);
  const read = (name) => styles.getPropertyValue(name).trim();
  return {
    river: read("--river"),
    moss: read("--moss"),
    brass: read("--brass"),
    rust: read("--rust"),
    text: read("--ink-soft"),
    grid: read("--chart-grid"),
  };
}

let summaryChart = null;
let riverChart = null;
let levelChart = null;
let flowChart = null;

async function loadRiver() {
  const raw = await fetchReservoirData("merrill");
  return (raw.daily || [])
    .map((r) => ({
      date: parseSiteDay(r.date),
      flow: toNumber(r.flow_cfs),
      target: toNumber(r.target_cfs),
      lower: toNumber(r.target_lower_cfs),
      upper: toNumber(r.target_upper_cfs),
    }))
    .filter((r) => r.date !== null)
    .sort((a, b) => a.date - b.date);
}

async function loadAll() {
  // Background details, so the page doesn't wait for them.
  loadRiver()
    .then((rows) => {
      state.river = rows;
      renderRiver();
    })
    .catch((err) => console.error("[reservoir-gauge] failed to load river flow:", err));
  loadWeather()
    .then((loaded) => {
      Object.assign(state, loaded);
      renderConditions();
    })
    .catch((err) => console.error("[reservoir-gauge] failed to load weather:", err));
  loadSnow()
    .then((rows) => {
      state.snow = rows;
      renderConditions();
    })
    .catch((err) => console.error("[reservoir-gauge] failed to load snow:", err));

  const results = await Promise.allSettled(
    Object.keys(SOURCES).map((k) => loadDam(k))
  );
  Object.keys(SOURCES).forEach((k, idx) => {
    const r = results[idx];
    if (r.status === "fulfilled") {
      state.data[k] = r.value.rows;
      state.daily[k] = r.value.daily;
      state.lastSynced[k] = r.value.lastSynced;
    } else {
      console.error(`[reservoir-gauge] failed to load ${k}:`, r.reason);
    }
  });
}

// ---------------------------------------------------------------
// Formatting helpers
// ---------------------------------------------------------------

const fmt0 = (n) => (n === null || n === undefined ? "\u2014" : Math.round(n).toString());

function fmtTableDate(d) {
  if (!d) return "\u2014";
  return d.toLocaleString(undefined, {
    month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false,
  });
}

// ---------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------

function filteredRows(key) {
  const rows = state.data[key] || [];
  if (state.range === "all") return rows;
  const days = Number(state.range);
  const cutoff = centralNow() - days * 24 * 60 * 60 * 1000;
  return rows.filter((r) => r.datetime.getTime() >= cutoff);
}

// ---------------------------------------------------------------
// Backtesting -- the prediction is a pure function of history up to a
// point in time, so for every past reading we recompute what we would
// have predicted then and compare it with what actually happened. Logged
// to the console: this is a maintenance tool, not something visitors need.
// ---------------------------------------------------------------

const BACKTEST_MATCH_TOLERANCE_MS = 90 * 60 * 1000; // accept an actual reading up to 90min off the exact horizon

function backtestPrediction(rows, horizonHours) {
  const lastMs = rows[rows.length - 1].datetime.getTime();
  const errors = [];
  const noChangeErrors = [];

  for (let i = 0; i < rows.length; i++) {
    const targetMs = rows[i].datetime.getTime() + horizonHours * HOUR_MS;
    if (targetMs > lastMs) break; // this and every later `i` hasn't happened yet

    const trend = computeTrend(rows, TREND_HOURS, i);
    const actual = closestRowTo(rows, targetMs);
    if (!trend || actual.head_level === null) continue;
    if (Math.abs(actual.datetime.getTime() - targetMs) > BACKTEST_MATCH_TOLERANCE_MS) continue;

    const actualDelta = actual.trend_level - rows[i].trend_level;
    errors.push(Math.abs(trend.ftPerHour * horizonHours - actualDelta));
    noChangeErrors.push(Math.abs(actualDelta));
  }

  if (errors.length === 0) return null;
  const mean = (a) => a.reduce((sum, v) => sum + v, 0) / a.length;
  errors.sort((a, b) => a - b);
  return {
    samples: errors.length,
    "mean error (ft)": mean(errors).toFixed(3),
    "80% within (ft)": errors[Math.floor((errors.length - 1) * 0.8)].toFixed(2),
    "mean error if assuming no change (ft)": mean(noChangeErrors).toFixed(3),
  };
}

function logPredictionBacktest(key) {
  const rows = state.data[key] || [];
  if (rows.length === 0) return;

  const table = {};
  [24, PREDICTION_HOURS, 7 * 24].forEach((hours) => {
    table[`${hours / 24}d ahead`] = backtestPrediction(rows, hours) || { samples: 0 };
  });
  console.groupCollapsed(`[reservoir-forecast] ${key}: backtested prediction accuracy`);
  console.table(table);
  console.groupEnd();
}

function renderLevelAlert(key) {
  const rows = state.data[key] || [];
  const banner = document.getElementById("level-alert");
  const text = document.getElementById("level-alert-text");

  // Raw readings on purpose: a real sudden drop must never be explained away
  // as a sensor adjustment here.
  const lt = computeTrend(rows, 24, rows.length - 1, "head_level");
  const isSharpDrop = lt && lt.trend === "falling" && Math.abs(lt.deltaHead) >= LEVEL_ALERT_DROP_FT;

  banner.hidden = !isSharpDrop;
  if (isSharpDrop) {
    text.textContent = `Level dropping sharply \u2014 down ${fmt2(Math.abs(lt.deltaHead))} ft in the last 24 hours.`;
  }
}

const fmtDay = (d) => d.toLocaleString(undefined, { weekday: "short", month: "short", day: "numeric" });
// Levels are plotted as negative feet so up means fuller, but labeled as
// plain feet below full ("+" if above).
const fmtAxisFeet = (v) => (v > 0 ? `+${v.toFixed(2)}` : Math.abs(v).toFixed(2));
function renderSummary(key) {
  const setText = (id, text) => { document.getElementById(id).textContent = text; };
  const summary = computeSummary(state.data[key] || []);
  const { latest, level, isStale, trend, prediction } = summary || {};

  setText("now-label", isStale ? "Last known level" : "Water level now");
  setText("now-time", latest ? ` \u00b7 ${fmtDateTime(latest.datetime)}` : "");
  setText("now-value", summary ? fmtFeet(level) : "\u2014");
  setText("now-detail", summary ? relativeToFull(level) : "No readings yet");

  const trendEl = document.getElementById("trend-value");
  trendEl.classList.remove("rising", "falling", "steady");
  if (trend) {
    const { arrow, label } = TREND_META[trend.trend];
    trendEl.classList.add(trend.trend);
    setText("trend-value", `${arrow} ${label}`);
    setText("trend-detail", describeChange(trend.deltaHead, "7 days"));
  } else {
    setText("trend-value", "\u2014");
    setText("trend-detail", isStale ? "Waiting for data" : "Needs 7 days of data");
  }

  document.getElementById("prediction-value").classList.toggle("is-over", Boolean(prediction && prediction.level > 0));
  // The calendar date is hidden on phones, where the weekday is enough.
  setText("prediction-day", prediction ? `By ${prediction.date.toLocaleString(undefined, { weekday: "short" })}` : "");
  setText(
    "prediction-date",
    prediction ? `, ${prediction.date.toLocaleString(undefined, { month: "short", day: "numeric" })}` : ""
  );
  setText("prediction-label", prediction ? ", if this continues" : "If this continues");
  setText("prediction-value", prediction ? fmtFeet(prediction.level) : "\u2014");
  setText(
    "prediction-detail",
    prediction
      ? `${relativeToFull(prediction.level)}, \u00b1${PREDICTION_MARGIN_FT} ft`
      : "Not enough data"
  );
  const fullLevel =
    latest && latest.head_level !== null ? ` (${fmt2(latest.head_level + latest.feet_below_maximum)} ft above sea level)` : "";
  document.querySelectorAll(".full-level").forEach((el) => { el.textContent = fullLevel; });

  renderSummaryChart(key, summary);
}

// The one-line answer beside each supporting section's title, so it's
// useful even when collapsed.
function renderRowFacts(key) {
  const setText = (id, text) => { document.getElementById(id).textContent = text; };
  const rows = state.data[key] || [];
  const latest = rows[rows.length - 1];
  const balance = computeFlowBalance(key);

  setText("fact-level", state.range === "all" ? "All data" : `${state.range}-day chart`);
  setText("fact-flow", latest && latest.gate_flow !== null ? `${fmt0(latest.gate_flow)} cfs` : "");
  setText("fact-readings", latest ? "Last 24 hours" : "");

  let balanceFact = "";
  if (balance) {
    if (balance.trend === "steady") balanceFact = "About even";
    else {
      const amount = balance.pctDiff === null ? "More" : `${fmt0(Math.abs(balance.pctDiff))}% more`;
      balanceFact = `${amount} ${balance.trend === "rising" ? "in" : "out"}`;
    }
  }
  setText("fact-balance", balanceFact);
}

function renderSummaryChart(key, summary) {
  const canvas = document.getElementById("chart-summary");
  if (summaryChart) {
    summaryChart.destroy();
    summaryChart = null;
  }
  if (!summary) return;

  const { latest, level, prediction } = summary;
  const startMs = latest.datetime.getTime() - TREND_HOURS * HOUR_MS;
  const measured = state.data[key]
    .filter((r) => r.datetime.getTime() >= startMs && r.head_level !== null)
    .map((r) => ({ x: r.datetime, y: level + (r.trend_level - latest.trend_level) }));
  const now = { x: latest.datetime, y: level };
  const color = colors[SOURCES[key].color];
  const { brass } = colors;
  const tickColor = colors.text;
  const font = { family: "'IBM Plex Mono', monospace", size: 11 };

  const datasets = [
    {
      label: "Measured",
      data: measured,
      borderColor: color,
      backgroundColor: color,
      borderWidth: 2.5,
      clip: 8,
      tension: 0.15,
      pointRadius: measured.map((_, i) => (i === measured.length - 1 ? 5 : 0)),
    },
  ];
  if (prediction) {
    const end = (offset) => ({ x: prediction.date, y: prediction.level + offset });
    const edge = { borderWidth: 0, pointRadius: 0, pointHitRadius: 0, backgroundColor: brass + "2E" };
    datasets.push(
      {
        label: "If this continues",
        data: [now, end(0)],
        borderColor: brass,
        backgroundColor: brass,
        borderWidth: 2.5,
        borderDash: [6, 5],
        clip: 8, // keep the end dot whole at the chart's edge
        pointRadius: [0, 5],
      },
      { ...edge, label: "margin", data: [now, end(PREDICTION_MARGIN_FT)], fill: false },
      { ...edge, label: "margin", data: [now, end(-PREDICTION_MARGIN_FT)], fill: "-1" }
    );
  }

  canvas.setAttribute(
    "aria-label",
    `Water level over the past 7 days, now ${fmtFeet(level)} ${relativeToFull(level)}` +
      (prediction ? `, projected ${fmtFeet(prediction.level)} ${relativeToFull(prediction.level)} by ${fmtDay(prediction.date)}` : "")
  );

  summaryChart = new Chart(canvas.getContext("2d"), {
    type: "line",
    data: { datasets },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      interaction: { mode: "nearest", axis: "x", intersect: false },
      plugins: {
        legend: { display: false },
        tooltip: {
          titleFont: font,
          bodyFont: font,
          filter: (item) => item.dataset.label !== "margin",
          callbacks: {
            label: (item) => `${item.dataset.label}: ${fmtFeet(item.parsed.y)} ${relativeToFull(item.parsed.y)}`,
          },
        },
      },
      scales: {
        x: {
          type: "time",
          min: startMs,
          max: prediction ? prediction.date.getTime() : latest.datetime.getTime(),
          time: { unit: "day" },
          grid: { color: colors.grid },
          ticks: { color: tickColor, font, maxRotation: 0, autoSkipPadding: 12 },
        },
        y: {
          grace: "10%",
          grid: { color: colors.grid },
          ticks: { color: tickColor, font, maxTicksLimit: 6, callback: fmtAxisFeet },
          title: { display: true, text: "ft below full", color: tickColor, font },
        },
      },
    },
  });
}

function renderGauges(key) {
  const rows = state.data[key] || [];
  const latest = rows[rows.length - 1];

  renderSummary(key);
  renderLevelAlert(key);

  // "As of" = the most recent hour WVIC itself has published.
  document.getElementById("as-of-time").textContent = latest ? fmtDateTime(latest.datetime) : "\u2014";

  // "Synced" = when WE last successfully checked WVIC's site, which can
  // be more recent than the data itself if WVIC hasn't published a new
  // hour yet -- these are deliberately two different clocks.
  const syncedAt = state.lastSynced[key];
  const dot = document.getElementById("freshness-dot");
  const label = document.getElementById("freshness-label");

  if (!syncedAt) {
    dot.classList.add("is-stale");
    label.textContent = "Sync status unknown";
    return;
  }

  const age = Date.now() - syncedAt.getTime();
  if (age > SYNC_STALE_AFTER_MS) {
    dot.classList.add("is-stale");
    const since = fmtDateTime(toCentral(syncedAt));
    const text = (className, content) => Object.assign(document.createElement("span"), { className, textContent: content });
    label.replaceChildren(
      text("wide-only", `Last synced ${since} \u2014 may be stuck`),
      text("phone-only", `No update since ${since}`) // short enough for one line
    );
  } else {
    dot.classList.remove("is-stale");
    label.textContent = `Synced ${fmtDateTime(toCentral(syncedAt))}`;
  }
}

// ---------------------------------------------------------------
// Flow balance
//
// WVIC doesn't publish inflow, but it does publish each lake's storage
// volume once a day. Whatever came in either went out through the gates
// or stayed in the lake, so:
//
//   inflow = outflow + change in storage
//
// Storage is derived from a lake level rounded to 0.01 ft, which makes any
// single day noisy, so everything here is averaged over a week.
// ---------------------------------------------------------------

const FLOW_DEADBAND_CFS = 10; // ignore differences smaller than this as "steady"
const BALANCE_WINDOW_DAYS = 7;
const BALANCE_MIN_DAYS = 3; // don't estimate from less history than this
const NET_FLOW_HISTORY_DAYS = 30;
const CFS_PER_MCF_PER_DAY = 1e6 / 86400; // million cubic ft per day -> cubic ft per second

const daysBetween = (a, b) => Math.round((b.getTime() - a.getTime()) / DAY_MS);

// Average flows over the window ending at rows[endIdx], or null if there
// isn't enough history. `rows` is daily rows with storage, oldest first.
function balanceEndingAt(rows, endIdx) {
  const end = rows[endIdx];
  const window = rows
    .slice(0, endIdx + 1)
    .filter((r) => daysBetween(r.date, end.date) <= BALANCE_WINDOW_DAYS);
  const start = window[0];
  const days = daysBetween(start.date, end.date);
  const outflows = window.slice(1).map((r) => r.outflow).filter((v) => v !== null);
  if (days < BALANCE_MIN_DAYS || outflows.length === 0) return null;

  const outflow = outflows.reduce((sum, v) => sum + v, 0) / outflows.length;
  const netFlow = ((end.storage - start.storage) / days) * CFS_PER_MCF_PER_DAY;
  return { date: end.date, days, outflow, netFlow, inflow: outflow + netFlow };
}

function dailyRowsWithStorage(key) {
  return (state.daily[key] || []).filter((r) => r.storage !== null);
}

function computeFlowBalance(key) {
  const rows = dailyRowsWithStorage(key);
  const balance = rows.length > 0 ? balanceEndingAt(rows, rows.length - 1) : null;
  if (!balance) return null;

  const { inflow, outflow, netFlow } = balance;
  let trend = "steady";
  if (Math.abs(netFlow) >= FLOW_DEADBAND_CFS) {
    trend = netFlow > 0 ? "rising" : "falling";
  }
  // "X is N% higher than Y", so N is relative to the smaller of the two.
  const smaller = Math.min(inflow, outflow);
  const pctDiff = smaller > 0 ? ((outflow - inflow) / smaller) * 100 : null;
  return { ...balance, pctDiff, trend };
}

function computeNetFlowSeries(key) {
  const rows = dailyRowsWithStorage(key);
  const cutoff = centralNow() - NET_FLOW_HISTORY_DAYS * DAY_MS;
  return rows
    .map((r, i) => (r.date.getTime() >= cutoff ? balanceEndingAt(rows, i) : null))
    .filter((b) => b !== null)
    .map((b) => ({ x: b.date, y: b.netFlow }));
}

let netFlowChart = null;

function renderNetFlowSparkline(key) {
  const canvas = document.getElementById("chart-netflow");
  if (!canvas || !canvas.closest("details").open) return; // drawn when its row opens

  if (netFlowChart) {
    netFlowChart.destroy();
    netFlowChart = null;
  }

  const series = computeNetFlowSeries(key);
  if (series.length < 2) return; // not enough points to draw a meaningful line

  const { moss, rust, text } = colors;
  const bothPositive = (c) => c.p0.parsed.y >= 0 && c.p1.parsed.y >= 0;
  const bothNegative = (c) => c.p0.parsed.y < 0 && c.p1.parsed.y < 0;

  netFlowChart = new Chart(canvas.getContext("2d"), {
    type: "line",
    data: {
      datasets: [
        {
          data: series,
          borderWidth: 1.75,
          pointRadius: 0,
          tension: 0.2,
          fill: { target: { value: 0 } },
          segment: {
            borderColor: (c) => (bothPositive(c) ? moss : bothNegative(c) ? rust : text),
            backgroundColor: (c) => (bothPositive(c) ? moss + "26" : rust + "26"),
          },
        },
      ],
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      animation: false,
      plugins: { legend: { display: false }, tooltip: { enabled: false } },
      scales: {
        x: { type: "time", display: false },
        y: { display: false },
      },
    },
  });
}

// Deliberately worded as "how has the past week gone", with rounded
// averages, so it can't be mistaken for a live reading like Gate Flow.
function describeBalance({ trend, pctDiff }) {
  if (trend === "steady") return "About as much water came in as went out";
  const amount = pctDiff === null ? "More water" : `About ${fmt0(Math.abs(pctDiff))}% more water`;
  return trend === "rising" ? `${amount} came in than went out` : `${amount} went out than came in`;
}

const fmtApproxCfs = (n) => `~${Math.round(n / 10) * 10} cfs`;

function renderFlowBalance(key) {
  const fb = computeFlowBalance(key);
  const setText = (id, text) => { document.getElementById(id).textContent = text; };
  const setBar = (id, value, max) => {
    document.getElementById(id).style.width = `${(Math.max(value, 0) / max) * 100}%`;
  };
  if (fb) {
    const through = fb.date.toLocaleString(undefined, { month: "short", day: "numeric" });
    setText("balance-summary", `${describeBalance(fb)} over the ${fb.days} days through ${through}.`);

    const max = Math.max(fb.inflow, fb.outflow, 1);
    setBar("bar-inflow", fb.inflow, max);
    setBar("bar-outflow", fb.outflow, max);
    setText("value-inflow", fmtApproxCfs(Math.max(fb.inflow, 0)));
    setText("value-outflow-balance", fmtApproxCfs(fb.outflow));
  } else {
    setText("balance-summary", "Not enough daily records yet to compare.");
    setBar("bar-inflow", 0, 1);
    setBar("bar-outflow", 0, 1);
    setText("value-inflow", "\u2014");
    setText("value-outflow-balance", "\u2014");
  }

  renderNetFlowSparkline(key);
}

function renderTable(key) {
  const rows = filteredRows(key).slice(-24).reverse();
  const tbody = document.getElementById("readings-tbody");
  tbody.innerHTML = "";

  if (rows.length === 0) {
    tbody.innerHTML = '<tr><td colspan="4" class="empty-row">No readings in this range.</td></tr>';
    return;
  }

  const frag = document.createDocumentFragment();
  rows.forEach((r) => {
    const tr = document.createElement("tr");
    tr.innerHTML = `
      <td>${fmtTableDate(r.datetime)}</td>
      <td>${fmt2(r.head_level)}</td>
      <td>${fmt0(r.gate_flow)}</td>
      <td>${fmt2(r.feet_below_maximum)}</td>
    `;
    frag.appendChild(tr);
  });
  tbody.appendChild(frag);
}

// Matches the phone breakpoint in reservoir.css.
const phoneLayout = window.matchMedia("(max-width: 640px)");

function renderCharts(key) {
  const rows = filteredRows(key);
  const color = colors[SOURCES[key].color];
  const labels = rows.map((r) => r.datetime);

  const levelCtx = document.getElementById("chart-level").getContext("2d");
  const flowCtx = document.getElementById("chart-flow").getContext("2d");

  if (levelChart) levelChart.destroy();
  if (flowChart) flowChart.destroy();
  levelChart = null;
  flowChart = null;

  // A chart can't size itself inside a closed row, so each is drawn when
  // its row opens (see wireRows).
  const isOpen = (ctx) => ctx.canvas.closest("details").open;

  const gridColor = colors.grid;
  const tickColor = colors.text;
  const fontFamily = "'IBM Plex Mono', monospace";

  if (isOpen(levelCtx)) levelChart = new Chart(levelCtx, {
    type: "line",
    data: {
      labels,
      datasets: [
        {
          // Primary series -- this is "how full is the lake" in the form
          // an average visitor actually reads at a glance, so it gets the
          // solid filled line and the primary (left) axis. It's really
          // feet-below-maximum negated (0 = at max, -3 = 3ft below), which
          // makes the line move the same direction as the lake filling
          // without needing a reversed axis -- but it's presented here as
          // the water level itself, not framed around the max line.
          label: "Water Level (ft below full)",
          data: rows.map((r) => (r.feet_below_maximum === null ? null : -r.feet_below_maximum)),
          borderColor: colors.brass,
          backgroundColor: colors.brass + "22",
          borderWidth: 2,
          pointRadius: 0,
          tension: 0.15,
          // Fill down to the bottom of the axis so it reads like a tank
          // filling up, not "headroom left at the top."
          fill: "start",
          yAxisID: "yFbm",
        },
        {
          label: "Head Level (ft)",
          data: rows.map((r) => r.head_level),
          borderColor: color,
          borderWidth: 1.5,
          borderDash: [3, 3],
          pointRadius: 0,
          tension: 0.15,
          yAxisID: "yLevel",
        },
      ],
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      interaction: { mode: "index", intersect: false },
      plugins: {
        legend: {
          display: !phoneLayout.matches, // the axis title says it on phones
          position: "top",
          align: "end",
          labels: { color: tickColor, font: { family: fontFamily, size: 11 }, boxWidth: 12 },
        },
        tooltip: {
          titleFont: { family: fontFamily },
          bodyFont: { family: fontFamily },
          callbacks: {
            label: (item) =>
              item.dataset.yAxisID === "yFbm"
                ? `Water level: ${fmtFeet(item.parsed.y)} ${relativeToFull(item.parsed.y)}`
                : `Head level: ${fmt2(item.parsed.y)} ft`,
          },
        },
      },
      scales: {
        x: {
          type: "time",
          time: { unit: state.range === "7" ? "day" : "week", displayFormats: { week: "MMM d" } },
          grid: { color: gridColor },
          ticks: { color: tickColor, font: { family: fontFamily, size: 10 }, maxRotation: 0, maxTicksLimit: phoneLayout.matches ? 3 : 11 },
        },
        yFbm: {
          position: "left",
          grid: { color: gridColor },
          ticks: { color: tickColor, font: { family: fontFamily, size: 10 }, callback: fmtAxisFeet },
          title: { display: true, text: "ft below full", color: tickColor, font: { family: fontFamily, size: 10 } },
        },
        yLevel: {
          // No room on phones; head level is still in the tooltip.
          display: !phoneLayout.matches,
          position: "right",
          grid: { display: false },
          ticks: { color: tickColor, font: { family: fontFamily, size: 10 } },
          title: { display: true, text: "ft NGVD 29", color: tickColor, font: { family: fontFamily, size: 10 } },
        },
      },
    },
  });

  if (isOpen(flowCtx)) flowChart = new Chart(flowCtx, {
    type: "line",
    data: {
      labels,
      datasets: [
        {
          label: "Gate Flow (cfs)",
          data: rows.map((r) => r.gate_flow),
          borderColor: colors.brass,
          backgroundColor: colors.brass + "22",
          borderWidth: 2,
          stepped: true,
          pointRadius: 0,
          fill: true,
        },
      ],
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      interaction: { mode: "index", intersect: false },
      plugins: {
        legend: { display: false },
        tooltip: { titleFont: { family: fontFamily }, bodyFont: { family: fontFamily } },
      },
      scales: {
        x: {
          type: "time",
          time: { unit: state.range === "7" ? "day" : "week", displayFormats: { week: "MMM d" } },
          grid: { color: gridColor },
          ticks: { color: tickColor, font: { family: fontFamily, size: 10 }, maxRotation: 0, maxTicksLimit: phoneLayout.matches ? 3 : 11 },
        },
        y: {
          grid: { color: gridColor },
          ticks: { color: tickColor, font: { family: fontFamily, size: 10 } },
          title: { display: true, text: "cfs", color: tickColor, font: { family: fontFamily, size: 10 } },
        },
      },
    },
  });
}

function renderAll() {
  renderGauges(state.activeDam);
  renderRowFacts(state.activeDam);
  renderFlowBalance(state.activeDam);
  renderRiver();
  renderConditions();
  renderCharts(state.activeDam);
  renderTable(state.activeDam);
}

// ---------------------------------------------------------------
// Interaction wiring
// ---------------------------------------------------------------

function wireTabs() {
  document.querySelectorAll(".dam-tab").forEach((btn) => {
    btn.addEventListener("click", () => {
      document.querySelectorAll(".dam-tab").forEach((b) => b.setAttribute("aria-selected", "false"));
      btn.setAttribute("aria-selected", "true");
      state.activeDam = btn.dataset.dam;
      renderAll();
    });
  });
}

// ---------------------------------------------------------------
// River flow goal -- the same for every reservoir
// ---------------------------------------------------------------

const RIVER_HISTORY_DAYS = 30;
const RIVER_STALE_AFTER_DAYS = 3;
const fmtCfs = (n) => `${Math.round(n).toLocaleString("en-US")} cfs`;

function renderRiver() {
  const setText = (id, text) => { document.getElementById(id).textContent = text; };
  const cutoff = centralNow() - RIVER_HISTORY_DAYS * DAY_MS;
  const rows = state.river.filter((r) => r.date.getTime() >= cutoff);
  const latest = rows.findLast((r) => r.flow !== null && r.target !== null && r.lower !== null && r.upper !== null);

  if (!latest) {
    setText("fact-river", "No recent data");
    setText("river-summary", "No recent river flow data.");
  } else {
    const position = latest.flow > latest.upper ? "above" : latest.flow < latest.lower ? "below" : "within";
    const isStale = centralNow() - latest.date.getTime() > (RIVER_STALE_AFTER_DAYS + 1) * DAY_MS;
    const phrase = position === "within" ? "within WVIC's target range" : `${position} WVIC's target range`;
    const day = latest.date.toLocaleString(undefined, { month: "short", day: "numeric" });
    setText("fact-river", isStale ? "No recent data" : `${position[0].toUpperCase()}${position.slice(1)} target`);
    setText(
      "river-summary",
      `The Wisconsin River at Merrill averaged ${fmtCfs(latest.flow)} as of ${day}, ${phrase} of ` +
        `${Math.round(latest.lower).toLocaleString("en-US")}\u2013${fmtCfs(latest.upper)}.`
    );
  }
  renderRiverChart(rows);
}

function renderRiverChart(rows) {
  const canvas = document.getElementById("chart-river");
  document.getElementById("river-chart-block").hidden = rows.length === 0;
  if (riverChart) {
    riverChart.destroy();
    riverChart = null;
  }
  if (!canvas.closest("details").open || rows.length === 0) return; // drawn when its row opens

  // WVIC sometimes skips the range for a day or two. While the target is
  // unchanged, draw the last published range rather than a hole.
  let last = null;
  const drawn = rows.map((r) => {
    if (r.lower !== null && r.upper !== null) last = r;
    else if (last && last.target === r.target) return { ...r, lower: last.lower, upper: last.upper };
    return r;
  });
  const line = (field) => drawn.map((r) => ({ x: r.date, y: r[field] }));
  const { brass } = colors;
  const tickColor = colors.text;
  const font = { family: "'IBM Plex Mono', monospace", size: 10 };
  const edge = { borderWidth: 0, pointRadius: 0, pointHitRadius: 0, backgroundColor: brass + "2E" };

  riverChart = new Chart(canvas.getContext("2d"), {
    type: "line",
    data: {
      datasets: [
        { label: "River flow", data: line("flow"), borderColor: colors.river, backgroundColor: colors.river, borderWidth: 2, pointRadius: 0, tension: 0.15 },
        { label: "Target", data: line("target"), borderColor: brass, backgroundColor: brass, borderWidth: 1.5, borderDash: [6, 5], pointRadius: 0 },
        { ...edge, label: "range", data: line("upper"), fill: false },
        { ...edge, label: "range", data: line("lower"), fill: "-1" },
      ],
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      interaction: { mode: "index", intersect: false },
      plugins: {
        legend: { display: false },
        tooltip: {
          titleFont: font,
          bodyFont: font,
          filter: (item) => item.dataset.label !== "range",
          callbacks: {
            title: (items) => (items.length ? fmtDay(new Date(items[0].parsed.x)) : ""),
            label: (item) => `${item.dataset.label}: ${fmtCfs(item.parsed.y)}`,
          },
        },
      },
      scales: {
        x: {
          type: "time",
          time: { unit: "week", displayFormats: { week: "MMM d" } },
          grid: { color: colors.grid },
          ticks: { color: tickColor, font, maxRotation: 0, maxTicksLimit: phoneLayout.matches ? 3 : 11 },
        },
        y: {
          beginAtZero: true,
          grid: { color: colors.grid },
          ticks: { color: tickColor, font, maxTicksLimit: 6 },
          title: { display: true, text: "cfs", color: tickColor, font },
        },
      },
    },
  });
}

// ---------------------------------------------------------------
// Seasonal conditions -- each row shows only when it has something to say,
// and each section only when it has a row to show.
// ---------------------------------------------------------------

function renderConditions() {
  const now = new Date(centralNow());
  const sections = {
    "winter-section": { "ice-row": renderIce(now), "snow-row": renderSnow(now) },
    "summer-section": { "water-row": renderWaterTemp(now), "wind-row": renderWind(now) },
  };
  for (const [sectionId, rows] of Object.entries(sections)) {
    for (const [rowId, isShown] of Object.entries(rows)) document.getElementById(rowId).hidden = !isShown;
    document.getElementById(sectionId).hidden = !Object.values(rows).some(Boolean);
  }
}

// The forecast for today and the 6 days after, or null if any are missing.
function weekAhead(forecast, now) {
  const week = forecast.filter((r) => calendarDaysBetween(now, r.date) >= 0 && calendarDaysBetween(now, r.date) < 7);
  return week.length === 7 ? week : null;
}

// ---------------------------------------------------------------
// Freezing trend -- is the weather building or melting ice? Deliberately
// never a thickness: weather alone can't say whether ice is safe.
// ---------------------------------------------------------------

const FREEZING_F = 32;
const ICE_TREND_DAYS = 7;
// Within this many degrees of freezing, ice neither builds nor melts much.
const ICE_TREND_MARGIN_F = 3;
function iceWeather(week) {
  const avgTemp = week.reduce((sum, r) => sum + r.temp, 0) / week.length;
  let trend = "holding";
  if (avgTemp <= FREEZING_F - ICE_TREND_MARGIN_F) trend = "building";
  else if (avgTemp >= FREEZING_F + ICE_TREND_MARGIN_F) trend = "melting";
  return { avgTemp, trend };
}

// Null outside November-April, or without a full week of temperatures.
function computeIceTrend(weather, now) {
  const latest = weather[weather.length - 1];
  if (!isWinter(now) || !latest) return null;
  const week = weather.filter((r) => latest.date - r.date < (ICE_TREND_DAYS - 0.5) * DAY_MS);
  if (week.length < ICE_TREND_DAYS) return null;

  return { ...iceWeather(week), latest, isStale: isWeatherStale(latest, now) };
}

const ICE_TREND_TEXT = {
  building: { fact: "Building ice", summary: "cold enough to build ice" },
  holding: { fact: "Near freezing", summary: "close to freezing, so ice is unlikely to change much" },
  melting: { fact: "Melting ice", summary: "warm enough to melt ice" },
};

function describeIceOutlook(week) {
  if (!week) return "";
  const { avgTemp, trend } = iceWeather(week);
  const firstThaw = week.find((r) => r.temp > FREEZING_F);
  let text = `The next 7 days look ${ICE_TREND_TEXT[trend].summary}, averaging ${Math.round(avgTemp)}\u00b0F.`;
  if (trend !== "melting" && firstThaw) {
    text += ` ${firstThaw.date.toLocaleString(undefined, { weekday: "long" })} may average above freezing.`;
  }
  return text;
}

function renderIce(now) {
  const ice = computeIceTrend(state.weather, now);
  if (!ice) return false;
  const text = ICE_TREND_TEXT[ice.trend];
  const through = ice.latest.date.toLocaleString(undefined, { month: "short", day: "numeric" });
  document.getElementById("fact-ice").textContent = ice.isStale ? "No recent data" : text.fact;
  document.getElementById("ice-summary").textContent =
    `The ${ICE_TREND_DAYS} days through ${through} averaged ${Math.round(ice.avgTemp)}\u00b0F, ${text.summary}.`;
  document.getElementById("ice-outlook").textContent = describeIceOutlook(weekAhead(state.forecast, now));
  return true;
}

// ---------------------------------------------------------------
// Recent snow -- measured, so days the observer missed are really missing
// ---------------------------------------------------------------

function renderSnow(now) {
  const snow = computeSnow(state.snow, now);
  if (!snow) return false;
  const inches = (n) => `${Number(n.toFixed(1))} ${Number(n.toFixed(1)) === 1 ? "inch" : "inches"}`;
  const through = snow.latest.date.toLocaleString(undefined, { month: "short", day: "numeric" });
  const hasSnow = snow.total >= 0.05;
  const amount = hasSnow ? `${snow.isComplete ? "" : "At least "}${inches(snow.total)} of new snow` : "No new snow";
  const depth = snow.depth === null ? "" : `, with ${snow.depth > 0 ? inches(snow.depth) : "none"} on the ground`;
  document.getElementById("fact-snow").textContent = hasSnow ? `${inches(snow.total)} this week` : "None this week";
  document.getElementById("snow-summary").textContent = `${amount} in the ${SNOW_DAYS} days through ${through}${depth}.`;
  return true;
}

// ---------------------------------------------------------------
// Water temperature -- the estimate itself is in reservoir-data.js
// ---------------------------------------------------------------

function describeWaterOutlook(water, week) {
  if (!week || water.isStale) return "";
  const lastDay = week[week.length - 1].date;
  const ahead = estimateWaterTemp([...state.weather.filter((r) => r.date < week[0].date), ...week], lastDay);
  if (ahead === null) return "";
  const trend = waterTrend(ahead - water.temp);
  if (!trend) return "It will probably stay about the same over the next 7 days.";
  const verb = trend === water.trend ? `keep ${trend}` : trend === "warming" ? "warm up" : "cool down";
  return `It will probably ${verb} over the next 7 days.`;
}

function renderWaterTemp(now) {
  const water = computeWaterTemp(state.weather, now);
  if (!water) return false;
  const range = `${water.low}\u2013${water.high}\u00b0F`;
  document.getElementById("fact-water").textContent = water.isStale ? "No recent data" : `About ${range}`;
  document.getElementById("water-summary").textContent = water.isStale
    ? "No recent air temperatures to estimate from."
    : `The surface is probably around ${range}${water.trend ? ` and ${water.trend}` : ""}.`;
  document.getElementById("water-outlook").textContent = describeWaterOutlook(water, weekAhead(state.forecast, now));
  document.getElementById("cold-water-note").hidden = water.isStale || water.low >= COLD_WATER_F;
  return true;
}

// ---------------------------------------------------------------
// Wind
// ---------------------------------------------------------------

const COMPASS = ["north", "northeast", "east", "southeast", "south", "southwest", "west", "northwest"];

function describeWind({ wind, gust, windFrom }) {
  const from = windFrom === null ? "" : ` from the ${COMPASS[Math.round(windFrom / 45) % 8]}`;
  const gusts = gust === null ? "" : `, gusts to ${Math.round(gust)}`;
  return `up to ${Math.round(wind)} mph${from}${gusts}`;
}

function renderWind(now) {
  const day = (offset) => state.forecast.find((r) => calendarDaysBetween(now, r.date) === offset && r.wind !== null);
  const today = day(0);
  if (!isSummer(now) || !today) return false;
  const tomorrow = day(1);
  document.getElementById("fact-wind").textContent = `Up to ${Math.round(today.wind)} mph`;
  document.getElementById("wind-summary").textContent =
    `Today: ${describeWind(today)}.` + (tomorrow ? ` Tomorrow: ${describeWind(tomorrow)}.` : "");
  return true;
}

function markNewSections() {
  document.querySelectorAll("[data-new-until]").forEach((section) => {
    const lastDay = parseSiteDay(section.dataset.newUntil);
    section.classList.toggle("is-new", centralNow() < lastDay.getTime() + DAY_MS);
  });
}

function wireRows() {
  document.querySelectorAll(".data-row").forEach((row) => {
    row.addEventListener("toggle", () => {
      if (!row.open || !row.querySelector("canvas")) return;
      renderCharts(state.activeDam);
      renderNetFlowSparkline(state.activeDam);
      renderRiver();
    });
  });
}

function wirePhoneLayout() {
  phoneLayout.addEventListener("change", () => {
    renderCharts(state.activeDam);
    renderRiver();
  });
}

function wireTheme() {
  document.addEventListener("reservoir-theme", () => {
    colors = readColors();
    renderAll();
  });
}

function wireRangeToggle() {
  document.querySelectorAll(".range-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      document.querySelectorAll(".range-btn").forEach((b) => b.classList.remove("is-active"));
      btn.classList.add("is-active");
      state.range = btn.dataset.range;
      renderRowFacts(state.activeDam);
      renderCharts(state.activeDam);
      renderTable(state.activeDam);
    });
  });
}

// ---------------------------------------------------------------
// Boot
// ---------------------------------------------------------------

function logAllBacktests() {
  Object.keys(SOURCES).forEach((key) => {
    logPredictionBacktest(key);
  });
}

async function init() {
  wireTabs();
  wireRangeToggle();
  wirePhoneLayout();
  wireTheme();
  wireRows();
  markNewSections();
  try {
    await loadAll();
    renderAll();
    logAllBacktests();
  } catch (err) {
    console.error(err);
    document.getElementById("freshness-label").textContent = "Failed to load data";
    document.getElementById("freshness-dot").classList.add("is-stale");
  }

  setInterval(async () => {
    try {
      await loadAll();
      renderAll();
      logAllBacktests();
    } catch (err) {
      console.error("[reservoir-gauge] refresh failed:", err);
    }
  }, REFRESH_INTERVAL_MS);
}

document.addEventListener("DOMContentLoaded", init);
