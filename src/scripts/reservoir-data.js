/* ------------------------------------------------------------------
   Reservoir Gauge — reservoir-data.js

   Loading and calculations shared by the reservoir page
   (reservoir-app.js) and the big-number display (reservoir-display.js),
   so the two always agree. Nothing here touches the page.
------------------------------------------------------------------- */

export const HOUR_MS = 60 * 60 * 1000;
export const DAY_MS = 24 * HOUR_MS;

export function toNumber(v) {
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
export function parseSiteDay(s) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s || "");
  return m ? new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])) : null;
}

const CENTRAL_FORMAT = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/Chicago",
  year: "numeric", month: "2-digit", day: "2-digit",
  hour: "2-digit", minute: "2-digit", hourCycle: "h23",
});

// Converts a true instant to the same Central wall-clock form as the readings.
export function toCentral(instant) {
  const p = {};
  for (const { type, value } of CENTRAL_FORMAT.formatToParts(instant)) p[type] = value;
  return parseSiteDatetime(`${p.month}/${p.day}/${p.year} ${p.hour}:${p.minute}`);
}

export const centralNow = () => toCentral(new Date()).getTime();

// ---------------------------------------------------------------
// Data loading
// ---------------------------------------------------------------

export async function fetchReservoirData(key) {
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
  return res.json();
}

const FORECAST_USABLE_MS = DAY_MS; // don't show a forecast older than this

export async function loadWeather() {
  const raw = await fetchReservoirData("weather");
  const parse = (rows) =>
    (rows || [])
      .map((r) => ({
        date: parseSiteDay(r.date),
        temp: toNumber(r.avg_temp_f),
        wind: toNumber(r.wind_max_mph),
        gust: toNumber(r.wind_gust_mph),
        windFrom: toNumber(r.wind_from_deg),
      }))
      .filter((r) => r.date !== null && r.temp !== null)
      .sort((a, b) => a.date - b.date);
  const isFresh = Date.now() - Date.parse(raw.last_synced) < FORECAST_USABLE_MS;
  return { weather: parse(raw.daily), forecast: isFresh ? parse(raw.forecast) : [] };
}

export async function loadSnow() {
  const raw = await fetchReservoirData("snow");
  return (raw.daily || [])
    .map((r) => ({ date: parseSiteDay(r.date), snowfall: toNumber(r.snowfall_in), depth: toNumber(r.depth_in) }))
    .filter((r) => r.date !== null)
    .sort((a, b) => a.date - b.date);
}

export async function loadDam(key) {
  const raw = await fetchReservoirData(key);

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

  addTrendLevels(rows);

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

export const fmt2 = (n) => (n === null || n === undefined ? "\u2014" : n.toFixed(2));

// Expects a Central wall-clock Date (a reading's datetime, or toCentral(...)).
export function fmtDateTime(d) {
  if (!d) return "\u2014";
  const text = d.toLocaleString(undefined, {
    month: "short", day: "numeric", hour: "numeric", minute: "2-digit",
  });
  return `${text} CT`;
}

// ---------------------------------------------------------------
// Trend and prediction
//
// The page gives one trend (the past 7 days) and one prediction (that
// trend continued for 3 more days). Backtesting on Nov-Dec 2026 readings
// showed the 7-day trend predicting better than a 24h or 3d one, and
// errors more than doubling between 3 and 7 days out.
// ---------------------------------------------------------------

export const TREND_HOURS = 7 * 24;
export const PREDICTION_HOURS = 3 * 24;
// About 80% of backtested 3-day predictions landed within this. Recheck it
// against the backtest logged to the console, especially after spring runoff.
export const PREDICTION_MARGIN_FT = 0.15;

const LEVEL_DEADBAND_FT = 0.05; // ignore changes smaller than this as "steady"
export const LEVEL_ALERT_DROP_FT = 0.14; // ~1ft/week pace sustained over 24h
const REFERENCE_TOLERANCE_MS = 12 * HOUR_MS; // how far off the window's start a reading may be
const READINGS_STALE_AFTER_MS = DAY_MS; // too old to call "now" or predict from

// Sensor adjustments. WVIC occasionally recalibrates a level sensor, which
// makes the readings step by a tenth of a foot or more at once and stay there
// (both dams did on 12/07/2026). That isn't water moving, so trends are worked
// out from `trend_level`: head_level with everything before a step shifted to
// match the readings after it. Tables and history show the raw readings.
const SENSOR_STEP_FT = 0.08; // far more than these lakes really move in an hour
const SENSOR_STEP_MAX_HOURS = 2; // a longer run of jumps is treated as real
const SENSOR_STEP_COMPARE = 6; // readings either side used to confirm it stuck

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function addTrendLevels(rows) {
  const valid = rows.filter((r) => r.head_level !== null);
  const isJump = (i) =>
    i > 0 &&
    i < valid.length &&
    valid[i].datetime - valid[i - 1].datetime <= 1.5 * HOUR_MS &&
    Math.abs(valid[i].head_level - valid[i - 1].head_level) >= SENSOR_STEP_FT - 1e-9;

  const stepAt = new Map(); // index of the first reading after a step -> its size
  for (let i = 1; i < valid.length; i++) {
    if (!isJump(i)) continue;
    const first = i;
    while (isJump(i + 1)) i++;
    if (i - first + 1 > SENSOR_STEP_MAX_HOURS) continue;

    const before = valid.slice(Math.max(0, first - SENSOR_STEP_COMPARE), first).map((r) => r.head_level);
    const after = valid.slice(i, i + SENSOR_STEP_COMPARE).map((r) => r.head_level);
    if (before.length < 3 || after.length < 3) continue;
    const step = median(after) - median(before);
    if (Math.abs(step) >= SENSOR_STEP_FT) stepAt.set(i, step); // otherwise just a brief spike
  }

  let shift = 0;
  for (let i = valid.length - 1; i >= 0; i--) {
    valid[i].trend_level = valid[i].head_level + shift;
    shift += stepAt.get(i) || 0;
  }
}

export const TREND_META = {
  rising: { arrow: "\u25b2", label: "Rising" },
  falling: { arrow: "\u25bc", label: "Falling" },
  steady: { arrow: "\u25cf", label: "Steady" },
};

// How the level moved over the `windowHours` before a reading, or null if
// there's no reading close enough to the start of that window.
// Pass field "head_level" to use raw readings.
export function computeTrend(rows, windowHours, asOfIndex = rows.length - 1, field = "trend_level") {
  const latest = rows[asOfIndex];
  if (!latest || latest.head_level === null || latest.feet_below_maximum === null) return null;

  const startMs = latest.datetime.getTime() - windowHours * HOUR_MS;
  const reference = closestRowTo(rows, startMs);
  if (
    reference.head_level === null ||
    Math.abs(reference.datetime.getTime() - startMs) > REFERENCE_TOLERANCE_MS
  ) {
    return null;
  }

  const hours = (latest.datetime.getTime() - reference.datetime.getTime()) / HOUR_MS;
  if (hours <= 0) return null;
  const deltaHead = latest[field] - reference[field];

  let trend = "steady";
  if (Math.abs(deltaHead) >= LEVEL_DEADBAND_FT) trend = deltaHead > 0 ? "rising" : "falling";

  return { trend, deltaHead, ftPerHour: deltaHead / hours };
}

// Everything the summary shows, or null with no usable latest reading.
// `level` is relative to full: negative = below, as plotted on the charts.
export function computeSummary(rows) {
  const latest = rows[rows.length - 1];
  if (!latest || latest.feet_below_maximum === null) return null;

  const level = -latest.feet_below_maximum;
  const isStale = centralNow() - latest.datetime.getTime() > READINGS_STALE_AFTER_MS;
  const trend = isStale ? null : computeTrend(rows, TREND_HOURS);
  const prediction = trend && {
    date: new Date(latest.datetime.getTime() + PREDICTION_HOURS * HOUR_MS),
    level: level + trend.ftPerHour * PREDICTION_HOURS,
  };
  return { latest, level, isStale, trend, prediction };
}

// Binary search for the reading closest to `targetMs` (rows sorted ascending).
export function closestRowTo(rows, targetMs) {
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

// e.g. "up 0.10 ft in 7 days"
export function describeChange(deltaFt, period) {
  const change = fmt2(Math.abs(deltaFt));
  if (change === "0.00") return `no change in ${period}`;
  return `${deltaFt > 0 ? "up" : "down"} ${change} ft in ${period}`;
}

export const fmtFeet = (n) => `${fmt2(Math.abs(n))} ft`;

export const relativeToFull = (level) => (level > 0 ? "above full" : "below full");

export const isWinter = (now) => now.getMonth() >= 10 || now.getMonth() <= 3; // Nov-Apr
export const isSummer = (now) => !isWinter(now); // May-Oct

const startOfDay = (d) => new Date(d.getFullYear(), d.getMonth(), d.getDate());
export const calendarDaysBetween = (a, b) => Math.round((startOfDay(b) - startOfDay(a)) / DAY_MS);

const WEATHER_STALE_AFTER_DAYS = 3;

export const isWeatherStale = (latest, now) => now - latest.date > (WEATHER_STALE_AFTER_DAYS + 1) * DAY_MS;

export const SNOW_DAYS = 7;
const SNOW_MIN_REPORTS = 5;
const SNOW_STALE_AFTER_DAYS = 3;

// Null outside November-April, or without enough recent reports.
export function computeSnow(rows, now) {
  const reports = rows.filter((r) => r.snowfall !== null);
  const latest = reports[reports.length - 1];
  if (!isWinter(now) || !latest || calendarDaysBetween(latest.date, now) > SNOW_STALE_AFTER_DAYS) return null;
  const week = reports.filter((r) => calendarDaysBetween(r.date, latest.date) < SNOW_DAYS);
  if (week.length < SNOW_MIN_REPORTS) return null;
  return {
    total: week.reduce((sum, r) => sum + r.snowfall, 0),
    isComplete: week.length === SNOW_DAYS,
    depth: latest.depth,
    latest,
  };
}

// ---------------------------------------------------------------
// Water temperature -- surface estimate from recent air temperatures.
//
// Fitted to USGS daily readings from Lake Clara near Tomahawk (1982-86) and
// Little Rock Lake near Woodruff (1984-86), May-October. On years left out
// of the fit it was within 4 F on 86% of days. Trout Lake, large and deep,
// ran about 3 F colder than this. Rice and Willow themselves have never been
// checked: compare with real readings and adjust when there are some.
// ---------------------------------------------------------------

const WATER_TEMP_OFFSET_F = -1.66;
const WATER_TEMP_SLOPE = 1.14;
const WATER_TEMP_SMOOTHING_DAYS = 7; // recent days count most
const WATER_TEMP_WINDOW_DAYS = 21;
const WATER_TEMP_MIN_DAYS = 18; // allows for a few missing days
const WATER_TEMP_MARGIN_F = 4;
const WATER_TEMP_TREND_F = 2; // change over a week that counts as a trend
export const COLD_WATER_F = 60;

export function estimateWaterTemp(weather, endDate) {
  let sum = 0;
  let weights = 0;
  let count = 0;
  for (const { date, temp } of weather) {
    const age = Math.round((endDate - date) / DAY_MS);
    if (age < 0 || age >= WATER_TEMP_WINDOW_DAYS) continue;
    const weight = Math.exp(-age / WATER_TEMP_SMOOTHING_DAYS);
    sum += weight * temp;
    weights += weight;
    count++;
  }
  if (count < WATER_TEMP_MIN_DAYS) return null;
  return WATER_TEMP_OFFSET_F + WATER_TEMP_SLOPE * (sum / weights);
}

export const waterTrend = (change) =>
  change >= WATER_TEMP_TREND_F ? "warming" : change <= -WATER_TEMP_TREND_F ? "cooling" : null;

// Null outside May-October, or without enough temperatures.
export function computeWaterTemp(weather, now) {
  const latest = weather[weather.length - 1];
  if (!isSummer(now) || !latest) return null;
  const temp = estimateWaterTemp(weather, latest.date);
  if (temp === null) return null;

  const weekAgo = estimateWaterTemp(weather, new Date(latest.date.getTime() - 7 * DAY_MS));
  const change = weekAgo === null ? 0 : temp - weekAgo;
  return {
    temp,
    low: Math.max(32, Math.round(temp - WATER_TEMP_MARGIN_F)),
    high: Math.round(temp + WATER_TEMP_MARGIN_F),
    trend: waterTrend(change),
    isStale: isWeatherStale(latest, now),
  };
}
