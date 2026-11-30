/**
 * Entry point: chrome (top bar, banners, footer), hash router, polling, theme.
 *
 * Top bar (fas 4): logo · 8 vyer · prognos-ålder · sensorstatus · lokal klocka.
 *
 * Honesty rules owned here:
 *  - renderBanners(): SIMULERING banner (persistent, no dismiss control), API
 *    error banner, stale-position banner.
 *  - renderStatus(): "POSITION OKÄND" when no fix exists; sensor dots only show
 *    what the API actually reports (on-board telemetry is not exposed: grey).
 *  - renderClock(): vehicle-local time only when the vehicle timezone is known;
 *    otherwise UTC, labelled as such.
 * @module main
 */
import { h, replace } from "./dom.js";
import { cfg, apiBase } from "./settings.js";
import {
  res, subscribe, session, setSession, isSimulation, activeState, vehicleTimezone,
  effectiveTimeMs, isTimeFrozen, forecastRun,
} from "./store.js";
import { loadState, loadHealth, loadAlerts, loadRoutes } from "./loaders.js";
import { startTicker, ageSpan, modeChip, chip } from "./ui.js";
import {
  DASH, fmtDuration, limits, fixFreshness, getClockOffset, fmtLocal, fmtUtc, toMs, nowMs,
} from "./format.js";
import { tabbed } from "./views/composite.js";
import * as race from "./views/race.js";
import * as command from "./views/command.js";
import * as mapView from "./views/map.js";
import * as solar from "./views/solar.js";
import * as forecast from "./views/forecast.js";
import * as route from "./views/route.js";
import * as alerts from "./views/alerts.js";
import * as history from "./views/history.js";
import * as meteorologist from "./views/meteorologist.js";
import * as verifiering from "./views/verifiering.js";

const VIEWS = [
  { id: "race", title: "Race", mod: race },
  { id: "karta", title: "Karta", mod: mapView },
  { id: "varningar", title: "Varningar", mod: alerts },
  { id: "rutt", title: "Rutt", mod: route },
  { id: "prognos", title: "Prognos", mod: tabbed("prognos", [
    { id: "sol", label: "Sol", mod: solar },
    { id: "vader", label: "Väder", mod: forecast },
  ]) },
  { id: "briefing", title: "Briefing", mod: meteorologist },
  { id: "verifiering", title: "Verifiering", mod: verifiering },
  { id: "system", title: "System", mod: tabbed("system", [
    { id: "lage", label: "Läge", mod: command },
    { id: "arkiv", label: "Arkiv", mod: history },
  ]) },
];

/** Old hashes keep working (bookmarks, links in docs). Strategy is gone: lands on Race. */
const LEGACY = {
  map: "karta", alerts: "varningar", route: "rutt",
  solar: "prognos/sol", forecast: "prognos/vader", meteorologist: "briefing",
  command: "system/lage", history: "system/arkiv", strategy: "race",
};

let current = null;
let currentId = null;

/* ------------------------------------------------------------------ theme */

function applyTheme() {
  document.documentElement.setAttribute("data-theme", session.theme);
}

/* ------------------------------------------------------------------- chrome */

function renderNav() {
  const nav = document.getElementById("nav");
  const alertsList = res("alerts").data || [];
  const urgent = alertsList.filter((a) => a.severity === "critical" || a.severity === "warning").length;
  replace(nav, VIEWS.map((v) => h("a", { href: "#/" + v.id, class: v.id === currentId ? "active" : "", "aria-current": v.id === currentId ? "page" : null },
    v.title, v.id === "varningar" && urgent ? h("span", { class: "badge", title: `${urgent} varning(ar)/kritiska` }, urgent) : null)));
}

/** "AIFS 00Z · 3 h gammal": newest model run the UI has actually loaded. */
function forecastRunInfo() {
  if (forecastRun.initUtc) return { ...forecastRun };
  for (const key of ["forecast", "forecastNow"]) {
    const d = res(key).data;
    if (d?.model_init_time_utc) {
      return { model: d.model_name || d.provider, initUtc: d.model_init_time_utc, provider: d.provider, source: "GET /api/weather/forecast" };
    }
  }
  return null;
}

function renderRun() {
  const el = document.getElementById("run");
  const run = forecastRunInfo();
  if (!run) {
    replace(el, chip("Prognos: ingen körning laddad", "mute", "Ingen vy har laddat en modellkörning ännu."));
    return;
  }
  const init = toMs(run.initUtc);
  const ageH = Math.max(0, Math.floor((nowMs() - init) / 3_600_000));
  const hh = String(new Date(init).getUTCHours()).padStart(2, "0");
  const label = `${String(run.model || "modell").toUpperCase()} ${hh}Z · ${ageH} h gammal`;
  replace(el, chip(label, "run", `Modellkörning ${fmtUtc(run.initUtc)}${run.provider ? ` (${run.provider})` : ""}\nKälla: ${run.source}`));
}

function dot(state, label, title) {
  return h("span", { class: `sdot ${state}`, title }, h("i", { "aria-hidden": "true" }), label);
}

/** Header status: sensor dots (GPS, ombord, API, prognos-API), mode, position. */
function renderStatus() {
  const el = document.getElementById("status");
  const r = res("state");
  const s = r.data;
  const nodes = [];

  if (!s?.fix) nodes.push(dot("none", "GPS", "Ingen position (ingen fix)"));
  else {
    const f = fixFreshness(s.fix, s.mode);
    nodes.push(dot(f.state === "stale" ? "warn" : "ok", "GPS", `Senaste fix ${fmtDuration(f.ageS)} gammal (gräns ${f.limitS !== null ? fmtDuration(f.limitS) : DASH})`));
  }
  nodes.push(dot("none", "Ombord", "Ombordsensorer: ej exponerat i API"));
  const apiState = r.status === "error" ? "crit" : r.status === "ok" ? "ok" : "none";
  const apiAge = r.loadedAt !== null ? `senaste GET /api/state för ${fmtDuration(Math.max(0, (nowMs() - r.loadedAt) / 1000))} sedan` : "inget laddat ännu";
  nodes.push(dot(apiState, "API", r.status === "error" ? `Ej nåbart: ${r.error?.message}` : apiAge));
  const hl = res("health").data;
  if (hl?.providers?.length) {
    const up = hl.providers.filter((p) => p.reachable).length;
    const st = up === hl.providers.length ? "ok" : up === 0 ? "crit" : "warn";
    nodes.push(dot(st, `Väder ${up}/${hl.providers.length}`, hl.providers.map((p) => `${p.provider}: ${p.reachable ? "nåbar" : "EJ nåbar"}${p.message ? ` (${p.message})` : ""}`).join("\n")));
  } else nodes.push(dot("none", "Väder", "Leverantörsstatus ej laddad (GET /api/health)"));

  if (s) {
    nodes.push(modeChip(s.mode));
    if (!s.fix) nodes.push(chip("POSITION OKÄND", "warn", "Ingen fix: inget beräknas för en gissad position"));
  }
  replace(el, nodes);
}

/** Vehicle-local clock, ticks every second on its own interval. */
function renderClock() {
  const el = document.getElementById("clock");
  if (!el) return;
  const t = effectiveTimeMs();
  const { tz } = vehicleTimezone();
  const frozen = isTimeFrozen();
  const time = tz ? fmtLocal(t, tz, { seconds: true, timeOnly: true }) : fmtUtc(t, { seconds: true }).replace(/^.* /, "");
  const label = tz ? tz : "UTC (fordonets zon okänd)";
  replace(el, h("span", { class: "clock-time" }, time), h("span", { class: "clock-tz" }, label, frozen ? " · fryst" : ""));
  el.title = frozen ? "Vald tid (fryst), inte nu" : tz ? "Lokal tid vid fordonet" : "Ingen fordonstidszon: visar UTC";
}

function renderTools() {
  const el = document.getElementById("tools");
  replace(el,
    h("span", { class: "seg", title: "Tidsbas för diagramaxlar. Tabeller visar alltid lokal tid och UTC." },
      ["local", "utc"].map((b) => h("button", { class: session.timeBasis === b ? "on" : "", onclick: () => setSession({ timeBasis: b }) }, b === "local" ? "Lokal" : "UTC"))),
    h("button", { class: "btn", title: "Högkontrastläge för starkt solljus", onclick: () => { setSession({ theme: session.theme === "dark" ? "light" : "dark" }); applyTheme(); } },
      session.theme === "dark" ? "Sol-läge" : "Mörkt läge"));
}

/**
 * Persistent banners. The SIMULERING banner has no close control and is rebuilt
 * from the state on every render, so it cannot be hidden while mode is simulated.
 */
function renderBanners() {
  const el = document.getElementById("banners");
  const out = [];
  const s = activeState();
  if (isSimulation()) {
    out.push(h("div", { class: "banner sim", role: "alert" }, h("span", null, "SIMULERING"),
      h("small", null, `Positionsläget är ${s.mode === "historical_replay" ? "HISTORISK UPPSPELNING" : "RUTTSIMULERING"}: fordonets position, lokal tid vid fordonet och allt som härleds ur dem är INTE ett verkligt fordon.`)));
  }
  const hl = res("health").data;
  if (hl && hl.network_enabled === false) {
    out.push(h("div", { class: "banner warn", role: "alert" }, h("span", null, "OFFLINE-LÄGE"), h("small", null, "Backend har nätverket avstängt: väderleverantörer svarar från cache eller misslyckas; inget hämtas live.")));
  }
  const st = res("state");
  if (st.status === "error") {
    out.push(h("div", { class: "banner err", role: "alert" }, h("span", null, "API-FEL"),
      h("small", null, `${st.error?.endpoint || "GET /api/state"} på ${apiBase() || location.origin}: ${st.error?.message}. `, st.loadedAt !== null ? ["Visar data laddad för ", ageSpan(st.loadedAt), " sedan: INTE aktuell."] : "Inget har laddats ännu.")));
  }
  if (s?.fix) {
    const f = fixFreshness(s.fix, s.mode);
    if (f.state === "stale") {
      out.push(h("div", { class: "banner warn", role: "alert" }, h("span", null, "GAMMAL POSITION"),
        h("small", null, `Senaste GPS-fix är ${fmtDuration(f.ageS)} gammal (gräns ${fmtDuration(f.limitS)}, ${f.limitSource === "api" ? "från API" : "UI:ts standardgräns"}). Värdena nedan beskriver var fordonet VAR.`)));
    }
  }
  replace(el, out);
}

function renderFooter() {
  const el = document.getElementById("footer");
  const m = cfg.map;
  const health = res("health").data;
  const tz = vehicleTimezone();
  const src = (k) => (limits.source[k] === "api" ? "/api/health" : "UI-standard (health ej laddad)");
  replace(el,
    h("span", null, h("b", null, "Bakgrundskarta: "), m.providerName, " — ", m.licenceText, m.requiresOsmCredit ? " — © OpenStreetMap contributors" : "",
      " — MapLibre GL JS 4.7.1"),
    h("span", null, h("b", null, "API: "), apiBase() || location.origin, health ? ` — v${health.version}, uppe ${fmtDuration(health.uptime_s)}` : " — health ej laddad"),
    h("span", null, h("b", null, "Färskhetsgränser: "), `observation ${limits.observation !== null ? fmtDuration(limits.observation) : DASH} (${src("observation")}), prognos ${limits.forecast !== null ? fmtDuration(limits.forecast) : DASH} (${src("forecast")}), GPS ${limits.gps !== null ? fmtDuration(limits.gps) : DASH} (${src("gps")})`),
    h("span", null, h("b", null, "Fordonets tidszon: "), tz.tz || "okänd", ` (${tz.source})`),
    h("span", null, h("b", null, "Klocka: "), getClockOffset() ? `webbläsarklockan korrigerad ${(getClockOffset() / 1000).toFixed(1)} s mot API:ts Date-header` : "webbläsarklockan, okorrigerad"),
    h("span", null, "Endast beslutsstöd: plattformen rekommenderar, människor beslutar."));
}

function renderChrome() {
  renderNav(); renderRun(); renderStatus(); renderClock(); renderBanners(); renderFooter(); renderTools();
}

/* ------------------------------------------------------------------ router */

function parseHash() {
  const path = location.hash.replace(/^#\/?/, "");
  const id = path.split(/[/?]/)[0] || "race";
  if (LEGACY[id]) {
    location.replace("#/" + LEGACY[id] + path.slice(id.length));
    return null;
  }
  return VIEWS.find((v) => v.id === id) || VIEWS[0];
}

function mount() {
  const v = parseHash();
  if (!v) return; // redirected; the hashchange mounts the target
  if (current && currentId === v.id) { renderNav(); safeUpdate(); return; } // sub-tab change
  if (current) { try { current.destroy(); } catch (e) { console.error(e); } }
  currentId = v.id;
  const root = document.getElementById("view");
  root.replaceChildren();
  document.title = `${v.title} — JST-RWI`;
  current = v.mod.create(root);
  renderChrome();
  safeUpdate();
}

function safeUpdate() {
  if (!current) return;
  try { current.update(); } catch (e) {
    console.error("view update failed", e);
    const root = document.getElementById("view");
    root.prepend(h("div", { class: "state error" }, h("h3", null, "Fel vid rendering av vyn"), String(e?.stack || e)));
  }
}

/* ------------------------------------------------------------------- boot */

function boot() {
  applyTheme();
  startTicker();
  subscribe(() => { renderChrome(); safeUpdate(); });
  window.addEventListener("hashchange", mount);
  mount();

  const fast = () => loadState();
  const slow = () => { loadHealth(); loadAlerts(); loadRoutes(); };
  fast(); slow();
  setInterval(fast, cfg.pollStateMs);
  setInterval(slow, cfg.pollSlowMs);
  setInterval(renderClock, 1000);
  setInterval(renderRun, 60000);
  setInterval(safeUpdate, 15000); // lets TTL-expired views refetch
  window.__rwiBooted = true;
}

boot();
