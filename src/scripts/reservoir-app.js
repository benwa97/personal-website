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

const SOURCES = {
  rice: { label: "Rice Reservoir", color: "#2C6E7F" },
  willow: { label: "Willow Reservoir", color: "#4B7F52" },
};

const REFRESH_INTERVAL_MS = 5 * 60 * 1000; // re-check the API every 5 minutes
const SYNC_STALE_AFTER_MS = 60 * 60 * 1000; // flag as stale if we haven't synced with WVIC in 60min (3 missed 20-min cycles)

const state = {
  activeDam: "rice",
  range: "7",
  data: {}, // dam key -> array of row objects
  daily: {}, // dam key -> array of once-a-day records
  lastSynced: {}, // dam key -> Date | null (when we last successfully reached WVIC)
};

let levelChart = null;
let flowChart = null;

function toNumber(v) {
  if (v === undefined || v === null || v === "") return null;
  const n = parseFloat(String(v).replace(/,/g, ""));
  return Number.isNaN(n) ? null : n;
}

// Every time on this page is shown in Central time (where the dams are),
// regardless of the visitor's own timezone.
//
// Source datetimes look like "07/24/2026 20:00" -- Central wall-clock time,
// no TZ. They're parsed into Dates whose *local* fields hold that Central
// time, so formatting and chart axes show Central without conversion. That
// means they aren't true instants: compare them with centralNow(), never
// with Date.now().
function parseSiteDatetime(s) {
  const m = /^(\d{2})\/(\d{2})\/(\d{4})\s+(\d{2}):(\d{2})$/.exec(s || "");
  if (!m) return null;
  const [, mo, d, y, h, mi] = m;
  return new Date(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi));
}

// Daily records are keyed by plain dates like "2026-12-30".
function parseSiteDay(s) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s || "");
  return m ? new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])) : null;
}

const CENTRAL_FORMAT = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/Chicago",
  year: "numeric", month: "2-digit", day: "2-digit",
  hour: "2-digit", minute: "2-digit", hourCycle: "h23",
});

// Converts a true instant to the same Central wall-clock form as the readings.
function toCentral(instant) {
  const p = {};
  for (const { type, value } of CENTRAL_FORMAT.formatToParts(instant)) p[type] = value;
  return parseSiteDatetime(`${p.month}/${p.day}/${p.year} ${p.hour}:${p.minute}`);
}

const centralNow = () => toCentral(new Date()).getTime();

// ---------------------------------------------------------------
// Data loading
// ---------------------------------------------------------------

async function loadDam(key) {
  let res = await fetch(`/api/reservoir?dam=${key}`, { cache: "no-store" });

  // The real endpoint is a Cloudflare Pages Function (functions/api/reservoir.js),
  // which `astro dev` doesn't serve -- fall back to local fixtures so the page is
  // visible while developing. import.meta.env.DEV is statically replaced with
  // `false` in production builds, so this whole branch is dead-code-eliminated
  // and never ships.
  if (import.meta.env.DEV && !res.ok) {
    res = await fetch(`/reservoir/mock/${key}.json`, { cache: "no-store" });
  }

  if (!res.ok) throw new Error(`Could not load data for ${key} (${res.status})`);
  const raw = await res.json();

  const rows = (raw.readings || [])
    .map((r) => ({
      datetime: parseSiteDatetime(r.datetime),
      head_level: toNumber(r.head_level),
      gate_flow: toNumber(r.gate_flow),
      feet_below_maximum: toNumber(r.feet_below_maximum),
      last_updated: r.last_updated || "",
    }))
    .filter((r) => r.datetime !== null)
    .sort((a, b) => a.datetime - b.datetime);

  const daily = (raw.daily || [])
    .map((r) => ({
      date: parseSiteDay(r.date),
      storage: toNumber(r.storage_mcf),
      outflow: toNumber(r.outflow_cfs),
    }))
    .filter((r) => r.date !== null)
    .sort((a, b) => a.date - b.date);

  const lastSynced = raw.last_synced ? new Date(raw.last_synced) : null;

  return { rows, daily, lastSynced };
}

async function loadAll() {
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

const fmt1 = (n) => (n === null || n === undefined ? "\u2014" : n.toFixed(1));
const fmt2 = (n) => (n === null || n === undefined ? "\u2014" : n.toFixed(2));
const fmt0 = (n) => (n === null || n === undefined ? "\u2014" : Math.round(n).toString());

// Expects a Central wall-clock Date (a reading's datetime, or toCentral(...)).
function fmtDateTime(d) {
  if (!d) return "\u2014";
  const text = d.toLocaleString(undefined, {
    month: "short", day: "numeric", hour: "numeric", minute: "2-digit",
  });
  return `${text} CT`;
}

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

const LEVEL_DEADBAND_FT = 0.05; // ignore changes smaller than this as "steady"
const LEVEL_ALERT_DROP_FT = 0.14; // ~1ft/week pace sustained over 24h

const TREND_WINDOWS = [
  { key: "24h", hours: 24 },
  { key: "3d", hours: 72 },
  { key: "7d", hours: 168 },
];

const TREND_META = {
  rising: { arrow: "\u25b2", label: "Rising" },
  falling: { arrow: "\u25bc", label: "Falling" },
  steady: { arrow: "\u25cf", label: "Steady" },
};

// Looks back `windowHours` from the latest reading and reports how much the
// level/freeboard moved over that window, plus a naive same-length forward
// projection (i.e. "if the last N hours repeat, where does it end up").
function computeTrendForWindow(rows, windowHours, asOfIndex = rows.length - 1) {
  if (rows.length === 0 || asOfIndex < 0 || asOfIndex >= rows.length) return null;

  const latest = rows[asOfIndex];
  if (latest.head_level === null || latest.feet_below_maximum === null) return null;

  const cutoff = latest.datetime.getTime() - windowHours * 60 * 60 * 1000;
  if (rows[0].datetime.getTime() > cutoff) return null; // not enough history yet

  let reference = rows[0];
  for (let i = asOfIndex; i >= 0; i--) {
    if (rows[i].datetime.getTime() <= cutoff) {
      reference = rows[i];
      break;
    }
  }
  if (
    reference === latest ||
    reference.head_level === null ||
    reference.feet_below_maximum === null
  ) {
    return null;
  }

  const deltaHead = latest.head_level - reference.head_level;
  const deltaFbm = latest.feet_below_maximum - reference.feet_below_maximum;

  let trend = "steady";
  if (Math.abs(deltaHead) >= LEVEL_DEADBAND_FT) trend = deltaHead > 0 ? "rising" : "falling";

  return {
    trend,
    deltaHead,
    projectedFbm: latest.feet_below_maximum + deltaFbm,
  };
}

// ---------------------------------------------------------------
// Forecast backtesting -- the forecast is a pure function of history up
// to a point in time, so we don't need to log predictions and wait for
// them to mature. Instead, for every past reading we already have, we
// recompute what the forecast would have said back then (using only
// data available as of that reading) and compare it to the reading that
// actually arrived one window later. Logged to the console rather than
// shown in the UI -- this is a QA/maintenance tool, not something site
// visitors need.
// ---------------------------------------------------------------

const BACKTEST_MATCH_TOLERANCE_MS = 90 * 60 * 1000; // accept an actual reading up to 90min off the exact horizon

// Binary search for the reading closest to `targetMs` (rows sorted ascending).
function closestRowTo(rows, targetMs) {
  let lo = 0, hi = rows.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (rows[mid].datetime.getTime() < targetMs) lo = mid + 1;
    else hi = mid;
  }
  if (lo > 0 && Math.abs(rows[lo - 1].datetime.getTime() - targetMs) < Math.abs(rows[lo].datetime.getTime() - targetMs)) {
    return rows[lo - 1];
  }
  return rows[lo];
}

function backtestWindow(rows, windowHours) {
  const lastMs = rows[rows.length - 1].datetime.getTime();
  let n = 0, sumAbsError = 0, sumSquaredError = 0, correctDirection = 0;

  for (let i = 0; i < rows.length; i++) {
    const targetMs = rows[i].datetime.getTime() + windowHours * 60 * 60 * 1000;
    if (targetMs > lastMs) break; // this and every later `i` also hasn't happened yet

    const forecast = computeTrendForWindow(rows, windowHours, i);
    if (!forecast) continue;

    const actual = closestRowTo(rows, targetMs);
    if (!actual || actual.head_level === null || actual.feet_below_maximum === null) continue;
    if (Math.abs(actual.datetime.getTime() - targetMs) > BACKTEST_MATCH_TOLERANCE_MS) continue;

    const actualDeltaHead = actual.head_level - rows[i].head_level;
    let actualTrend = "steady";
    if (Math.abs(actualDeltaHead) >= LEVEL_DEADBAND_FT) actualTrend = actualDeltaHead > 0 ? "rising" : "falling";

    const error = actual.feet_below_maximum - forecast.projectedFbm;
    n++;
    sumAbsError += Math.abs(error);
    sumSquaredError += error * error;
    if (actualTrend === forecast.trend) correctDirection++;
  }

  if (n === 0) return null;
  return {
    sampleCount: n,
    meanAbsErrorFt: sumAbsError / n,
    rmseFt: Math.sqrt(sumSquaredError / n),
    directionAccuracyPct: (correctDirection / n) * 100,
  };
}

function logForecastBacktest(key) {
  const rows = state.data[key] || [];
  if (rows.length === 0) return;

  const table = {};
  TREND_WINDOWS.forEach(({ key: windowKey, hours }) => {
    const r = backtestWindow(rows, hours);
    table[windowKey] = r
      ? {
          samples: r.sampleCount,
          "mean abs error (ft)": r.meanAbsErrorFt.toFixed(3),
          "rmse (ft)": r.rmseFt.toFixed(3),
          "direction correct": `${r.directionAccuracyPct.toFixed(0)}%`,
        }
      : { samples: 0, "mean abs error (ft)": "—", "rmse (ft)": "—", "direction correct": "—" };
  });

  console.groupCollapsed(`[reservoir-forecast] ${key}: backtested forecast accuracy`);
  console.table(table);
  console.groupEnd();
}

// ---------------------------------------------------------------
// Noise floor -- empirical grounding for LEVEL_DEADBAND_FT. Compares the
// base hour-to-hour sensor jitter against the 24h deltas the deadband is
// actually applied to, so the threshold can be picked from real data
// instead of a guess.
// ---------------------------------------------------------------

function summarizeAbsDeltas(values) {
  if (values.length === 0) return null;
  const abs = values.map(Math.abs).sort((a, b) => a - b);
  const n = abs.length;
  const pick = (p) => abs[Math.min(n - 1, Math.floor(n * p))];
  return {
    n,
    mean: abs.reduce((sum, v) => sum + v, 0) / n,
    median: pick(0.5),
    p90: pick(0.9),
    max: abs[n - 1],
  };
}

function logNoiseFloor(key) {
  const rows = state.data[key] || [];
  if (rows.length < 2) return;

  // Base sensor/reporting jitter: consecutive ~hourly readings.
  const hourlyDeltas = [];
  for (let i = 0; i < rows.length - 1; i++) {
    const a = rows[i], b = rows[i + 1];
    if (a.head_level === null || b.head_level === null) continue;
    const hours = (b.datetime.getTime() - a.datetime.getTime()) / (60 * 60 * 1000);
    if (hours < 0.5 || hours > 1.5) continue; // skip gaps -- not a clean hourly pair
    hourlyDeltas.push(b.head_level - a.head_level);
  }

  // The actual 24h deltas the Level Trend gauge/deadband compare against,
  // computed at every point in history (same helper the backtest uses).
  const dailyDeltas = [];
  for (let i = 0; i < rows.length; i++) {
    const r = computeTrendForWindow(rows, 24, i);
    if (r) dailyDeltas.push(r.deltaHead);
  }

  const hourly = summarizeAbsDeltas(hourlyDeltas);
  const daily = summarizeAbsDeltas(dailyDeltas);
  if (!hourly || !daily) return;

  const steadyPct = (dailyDeltas.filter((d) => Math.abs(d) < LEVEL_DEADBAND_FT).length / dailyDeltas.length) * 100;

  console.groupCollapsed(`[reservoir-forecast] ${key}: level-change noise floor`);
  console.table({
    "hour-to-hour |Δ| (ft)": { samples: hourly.n, mean: hourly.mean.toFixed(3), median: hourly.median.toFixed(3), p90: hourly.p90.toFixed(3), max: hourly.max.toFixed(3) },
    "24h |Δ| (ft)": { samples: daily.n, mean: daily.mean.toFixed(3), median: daily.median.toFixed(3), p90: daily.p90.toFixed(3), max: daily.max.toFixed(3) },
  });
  console.log(`Current deadband (${LEVEL_DEADBAND_FT} ft) calls ${steadyPct.toFixed(0)}% of all 24h windows in history "steady".`);
  console.groupEnd();
}

function renderLevelTrend(key) {
  const rows = state.data[key] || [];
  const arrow = document.getElementById("trend-arrow-head");
  const value = document.getElementById("value-head-trend");
  const detail = document.getElementById("value-head-trend-detail");

  const lt = computeTrendForWindow(rows, 24);
  arrow.classList.remove("rising", "falling", "steady");

  if (!lt) {
    arrow.textContent = "\u2014";
    value.textContent = "\u2014";
    detail.textContent = "Not enough data yet";
    return;
  }

  const meta = TREND_META[lt.trend];
  arrow.classList.add(lt.trend);
  arrow.textContent = meta.arrow;
  value.textContent = meta.label;

  const sign = lt.deltaHead >= 0 ? "+" : "\u2212";
  detail.textContent = `${sign}${fmt2(Math.abs(lt.deltaHead))} ft over 24h`;
}

function renderLevelAlert(key) {
  const rows = state.data[key] || [];
  const banner = document.getElementById("level-alert");
  const text = document.getElementById("level-alert-text");

  const lt = computeTrendForWindow(rows, 24);
  const isSharpDrop = lt && lt.trend === "falling" && Math.abs(lt.deltaHead) >= LEVEL_ALERT_DROP_FT;

  banner.hidden = !isSharpDrop;
  if (isSharpDrop) {
    text.textContent = `Level dropping sharply \u2014 down ${fmt2(Math.abs(lt.deltaHead))} ft in the last 24 hours.`;
  }
}

function renderTrendForecastRow(windowKey, result) {
  const arrow = document.getElementById(`trend-fc-${windowKey}-arrow`);
  const status = document.getElementById(`trend-fc-${windowKey}-status`);
  const change = document.getElementById(`trend-fc-${windowKey}-change`);
  const forecast = document.getElementById(`trend-fc-${windowKey}-forecast`);

  arrow.classList.remove("rising", "falling", "steady");
  forecast.classList.remove("trend-forecast-warning");

  if (!result) {
    arrow.textContent = "\u2014";
    status.textContent = "\u2014";
    change.textContent = "Not enough data yet";
    forecast.textContent = "\u2014";
    return;
  }

  const meta = TREND_META[result.trend];
  arrow.classList.add(result.trend);
  arrow.textContent = meta.arrow;
  status.textContent = meta.label;

  const sign = result.deltaHead >= 0 ? "+" : "\u2212";
  change.textContent = `${sign}${fmt2(Math.abs(result.deltaHead))} ft`;

  // Displayed as a negative "water level" reading (0 = max), matching the
  // chart -- projectedFbm itself stays in the original positive-below-max
  // convention since that's what the <= 0 warning check below needs.
  forecast.textContent = `${fmt2(-result.projectedFbm)} ft`;
  // <= 0 means the projection has the lake crossing above maximum elevation.
  if (result.projectedFbm <= 0) forecast.classList.add("trend-forecast-warning");
}

function renderTrendForecastPanel(key) {
  const rows = state.data[key] || [];
  TREND_WINDOWS.forEach(({ key: windowKey, hours }) => {
    renderTrendForecastRow(windowKey, computeTrendForWindow(rows, hours));
  });
}

function renderGauges(key) {
  const rows = state.data[key] || [];
  const latest = rows[rows.length - 1];

  renderLevelTrend(key);
  renderLevelAlert(key);
  document.getElementById("value-flow").textContent = latest ? fmt0(latest.gate_flow) : "\u2014";
  document.getElementById("value-fbm").textContent =
    latest && latest.feet_below_maximum !== null ? fmt2(-latest.feet_below_maximum) : "\u2014";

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
    label.textContent = `Last synced ${fmtDateTime(toCentral(syncedAt))} — may be stuck`;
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
const DAY_MS = 24 * 60 * 60 * 1000;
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
  if (!canvas) return;

  if (netFlowChart) {
    netFlowChart.destroy();
    netFlowChart = null;
  }

  const series = computeNetFlowSeries(key);
  if (series.length < 2) return; // not enough points to draw a meaningful line

  const moss = "#4B7F52";
  const rust = "#A13D2E";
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
            borderColor: (c) => (bothPositive(c) ? moss : bothNegative(c) ? rust : "#4C625F"),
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

function renderFlowBalance(key) {
  const fb = computeFlowBalance(key);
  const icon = document.getElementById("trend-icon");
  const trendLabel = document.getElementById("trend-label");
  icon.classList.remove("rising", "falling", "steady");

  if (!fb) {
    icon.textContent = "\u2014";
    trendLabel.textContent = "Not enough data yet";
    document.getElementById("value-net-flow").textContent = "\u2014";
    document.getElementById("bar-inflow").style.width = "0%";
    document.getElementById("bar-outflow").style.width = "0%";
    document.getElementById("value-inflow").textContent = "\u2014";
    document.getElementById("value-outflow-balance").textContent = "\u2014";
    document.getElementById("balance-summary").textContent =
      "Not enough data yet to compare inflow and outflow.";
    document.getElementById("balance-period").textContent = "";
    renderNetFlowSparkline(key);
    return;
  }

  const maxVal = Math.max(fb.inflow, fb.outflow, 1);
  document.getElementById("bar-inflow").style.width = `${(Math.max(fb.inflow, 0) / maxVal) * 100}%`;
  document.getElementById("bar-outflow").style.width = `${(fb.outflow / maxVal) * 100}%`;
  document.getElementById("value-inflow").textContent = `${fmt0(fb.inflow)} cfs`;
  document.getElementById("value-outflow-balance").textContent = `${fmt0(fb.outflow)} cfs`;

  const trendMeta = {
    rising: { arrow: "\u25B2", label: "Gaining water" },
    falling: { arrow: "\u25BC", label: "Losing water" },
    steady: { arrow: "\u25CF", label: "Holding steady" },
  }[fb.trend];
  icon.classList.add(fb.trend);
  icon.textContent = trendMeta.arrow;
  trendLabel.textContent = trendMeta.label;

  const netSign = fb.netFlow >= 0 ? "+" : "\u2212";
  document.getElementById("value-net-flow").textContent = `${netSign}${fmt0(Math.abs(fb.netFlow))}`;

  let pctText = "Inflow and outflow are about even";
  if (fb.trend !== "steady") {
    pctText = fb.netFlow > 0 ? "More water is coming in than going out" : "More water is going out than coming in";
  }
  if (fb.pctDiff !== null && fb.trend !== "steady") {
    pctText =
      fb.pctDiff > 0
        ? `Outflow is ${fmt1(Math.abs(fb.pctDiff))}% higher than inflow`
        : `Inflow is ${fmt1(Math.abs(fb.pctDiff))}% higher than outflow`;
  }
  document.getElementById("balance-summary").textContent = pctText;
  document.getElementById("balance-period").textContent = `Average over the ${fb.days} days ending ${fb.date.toLocaleString(
    undefined, { month: "short", day: "numeric" }
  )}`;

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

function renderCharts(key) {
  const rows = filteredRows(key);
  const color = SOURCES[key].color;
  const labels = rows.map((r) => r.datetime);

  const levelCtx = document.getElementById("chart-level").getContext("2d");
  const flowCtx = document.getElementById("chart-flow").getContext("2d");

  if (levelChart) levelChart.destroy();
  if (flowChart) flowChart.destroy();

  const gridColor = "rgba(22,50,58,0.08)";
  const tickColor = "#4C625F";
  const fontFamily = "'IBM Plex Mono', monospace";

  levelChart = new Chart(levelCtx, {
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
          label: "Water Level (ft below max)",
          data: rows.map((r) => (r.feet_below_maximum === null ? null : -r.feet_below_maximum)),
          borderColor: "#B5793C",
          backgroundColor: "#B5793C22",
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
          position: "top",
          align: "end",
          labels: { color: tickColor, font: { family: fontFamily, size: 11 }, boxWidth: 12 },
        },
        tooltip: {
          titleFont: { family: fontFamily },
          bodyFont: { family: fontFamily },
        },
      },
      scales: {
        x: {
          type: "time",
          time: { unit: state.range === "7" ? "day" : "week" },
          grid: { color: gridColor },
          ticks: { color: tickColor, font: { family: fontFamily, size: 10 } },
        },
        yFbm: {
          position: "left",
          grid: { color: gridColor },
          ticks: { color: tickColor, font: { family: fontFamily, size: 10 } },
          title: { display: true, text: "water level (ft below max)", color: tickColor, font: { family: fontFamily, size: 10 } },
        },
        yLevel: {
          position: "right",
          grid: { display: false },
          ticks: { color: tickColor, font: { family: fontFamily, size: 10 } },
          title: { display: true, text: "ft NGVD 29", color: tickColor, font: { family: fontFamily, size: 10 } },
        },
      },
    },
  });

  flowChart = new Chart(flowCtx, {
    type: "line",
    data: {
      labels,
      datasets: [
        {
          label: "Gate Flow (cfs)",
          data: rows.map((r) => r.gate_flow),
          borderColor: "#B5793C",
          backgroundColor: "#B5793C22",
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
          time: { unit: state.range === "7" ? "day" : "week" },
          grid: { color: gridColor },
          ticks: { color: tickColor, font: { family: fontFamily, size: 10 } },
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
  renderTrendForecastPanel(state.activeDam);
  renderFlowBalance(state.activeDam);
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

function wireRangeToggle() {
  document.querySelectorAll(".range-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      document.querySelectorAll(".range-btn").forEach((b) => b.classList.remove("is-active"));
      btn.classList.add("is-active");
      state.range = btn.dataset.range;
      renderCharts(state.activeDam);
      renderTable(state.activeDam);
    });
  });
}

// ---------------------------------------------------------------
// Boot
// ---------------------------------------------------------------

function logAllForecastBacktests() {
  Object.keys(SOURCES).forEach((key) => {
    logForecastBacktest(key);
    logNoiseFloor(key);
  });
}

async function init() {
  wireTabs();
  wireRangeToggle();
  try {
    await loadAll();
    renderAll();
    logAllForecastBacktests();
  } catch (err) {
    console.error(err);
    document.getElementById("freshness-label").textContent = "Failed to load data";
    document.getElementById("freshness-dot").classList.add("is-stale");
  }

  setInterval(async () => {
    try {
      await loadAll();
      renderAll();
      logAllForecastBacktests();
    } catch (err) {
      console.error("[reservoir-gauge] refresh failed:", err);
    }
  }, REFRESH_INTERVAL_MS);
}

document.addEventListener("DOMContentLoaded", init);
