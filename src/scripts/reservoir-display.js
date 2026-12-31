/* ------------------------------------------------------------------
   Reservoir Gauge — reservoir-display.js

   Rice at a glance for a tablet left running unattended: it keeps itself
   current, keeps the screen on, and says so when its numbers are old.

   Add ?interact=false to the address to ignore taps, so nobody can
   wander off the page by accident.
------------------------------------------------------------------- */

import {
  DAY_MS,
  PREDICTION_MARGIN_FT,
  TREND_META,
  calendarDaysBetween,
  centralNow,
  computeSnow,
  computeSummary,
  computeWaterTemp,
  describeChange,
  fmt2,
  fmtDateTime,
  fmtFeet,
  loadDam,
  loadSnow,
  loadWeather,
  relativeToFull,
} from "./reservoir-data.js";

const REFRESH_INTERVAL_MS = 10 * 60 * 1000; // readings are hourly
const NUDGE_INTERVAL_MS = 3 * 60 * 1000;
const COMPASS = ["N", "NE", "E", "SE", "S", "SW", "W", "NW"];

const loadedAt = Date.now();
const data = { rows: [], weather: [], forecast: [], snow: [] };

const setText = (id, text) => { document.getElementById(id).textContent = text; };

function renderLevel() {
  const summary = computeSummary(data.rows);
  document.body.classList.toggle("is-stale", Boolean(summary?.isStale));
  if (!summary) {
    setText("as-of", "No readings available");
    return;
  }

  const { latest, level, isStale, trend, prediction } = summary;
  // iPhones write "Dec 31 at 12:00 AM", which is too wide to sit beside the title.
  const time = fmtDateTime(latest.datetime).replace(" at ", ", ");
  setText("as-of", `${isStale ? "Last known level" : "As of"} ${time}`);
  setText("level-value", fmt2(Math.abs(level)));
  setText("level-unit", `feet\n${relativeToFull(level)}`);

  document.getElementById("trend").className = trend ? trend.trend : "";
  setText("trend", trend ? `${TREND_META[trend.trend].arrow} ${TREND_META[trend.trend].label}` : "");
  setText("trend-detail", trend ? describeChange(trend.deltaHead, "7 days") : "");
  const day = prediction?.date.toLocaleString(undefined, { weekday: "long" });
  setText(
    "prediction",
    prediction
      ? `${fmtFeet(prediction.level)} ${relativeToFull(prediction.level)} by ${day} if this continues, \u00b1${PREDICTION_MARGIN_FT} ft`
      : ""
  );
}

// Only what's in season and recent enough to trust; the rest is left out.
function currentConditions() {
  const now = new Date(centralNow());
  const items = [];

  const today = data.forecast.find((r) => calendarDaysBetween(now, r.date) === 0);
  if (today) items.push(["Air, today\u2019s average", `${Math.round(today.temp)}\u00b0F`]);
  if (today && today.wind !== null) {
    const from = today.windFrom === null ? "" : `${COMPASS[Math.round(today.windFrom / 45) % 8]} `;
    items.push(["Wind, today\u2019s high", `${from}${Math.round(today.wind)} mph`]);
  }

  const snow = computeSnow(data.snow, now);
  if (snow && snow.depth !== null) items.push(["Snow on ground", `${Number(snow.depth.toFixed(1))} in`]);

  const water = computeWaterTemp(data.weather, now);
  if (water && !water.isStale) items.push(["Water, estimated", `${water.low}\u2013${water.high}\u00b0F`]);
  return items;
}

function renderConditions() {
  document.getElementById("conditions").replaceChildren(
    ...currentConditions().map(([label, value]) => {
      const item = document.createElement("div");
      for (const [tag, text] of [["dt", label], ["dd", value]]) {
        const el = document.createElement(tag);
        el.textContent = text;
        item.append(el);
      }
      return item;
    })
  );
}

async function refresh() {
  // A failed source keeps its last data. Rendering still runs, so old
  // readings get marked as old even while the Wi-Fi is down.
  const [dam, weather, snow] = await Promise.allSettled([loadDam("rice"), loadWeather(), loadSnow()]);
  if (dam.status === "fulfilled") data.rows = dam.value.rows;
  if (weather.status === "fulfilled") Object.assign(data, weather.value);
  if (snow.status === "fulfilled") data.snow = snow.value;
  for (const { reason } of [dam, weather, snow]) {
    if (reason) console.error("[reservoir-display] refresh failed:", reason);
  }

  // Pick up new versions of this page once a day, but only while online:
  // reloading offline would replace the numbers with a browser error.
  if (dam.status === "fulfilled" && Date.now() - loadedAt > DAY_MS) {
    location.reload();
    return;
  }
  renderLevel();
  renderConditions();
}

// Browsers drop the lock whenever the page is hidden, so ask again each time.
async function keepScreenOn() {
  if (document.visibilityState !== "visible") return;
  try {
    await navigator.wakeLock?.request("screen");
  } catch (err) {
    console.warn("[reservoir-display] can't keep the screen on:", err);
  }
}

// Shift everything slightly now and then so no pixel shows the same thing for months.
function nudge() {
  const offset = () => `${Math.round(Math.random() * 16 - 8)}px`;
  document.getElementById("display").style.transform = `translate(${offset()}, ${offset()})`;
}

if (new URLSearchParams(location.search).get("interact") === "false") {
  document.documentElement.classList.add("no-interact");
  document.addEventListener("contextmenu", (event) => event.preventDefault());
}

refresh();
keepScreenOn();
setInterval(refresh, REFRESH_INTERVAL_MS);
setInterval(nudge, NUDGE_INTERVAL_MS);
document.addEventListener("visibilitychange", () => {
  keepScreenOn();
  if (document.visibilityState === "visible") refresh();
});
document.addEventListener("click", keepScreenOn); // some browsers need a tap first
