/**
 * Application store: every API resource (data, status, error, last-good time),
 * plus the derived "active state" facts all views share (position, timezone,
 * simulation flag, effective time) and persisted UI preferences.
 *
 * A failed refresh keeps the previous `data` and records `error`, so views can
 * show the error AND how old the last successful load is (see ui.withResource).
 * @module store
 */
import { nowMs, setLimits, limits, validTimezone, toMs } from "./format.js";
import { cfg, prefs } from "./settings.js";

/**
 * @typedef {Object} Resource
 * @property {string} key
 * @property {"idle"|"loading"|"ok"|"error"|"blocked"} status
 * @property {any} data last successful payload (kept across failures)
 * @property {import("./api.js").ApiError|null} error
 * @property {number|null} loadedAt ms epoch of last success
 * @property {number|null} requestedAt
 * @property {string} endpoint human label of the call, e.g. "GET /api/state"
 * @property {string|null} paramsKey
 * @property {string|null} blockedReason why no request was made (e.g. position unknown)
 */

const listeners = new Set();
/** @type {Map<string, Resource>} */
const resources = new Map();
const inflight = new Map();
let notifyQueued = false;

function blank(key) {
  return { key, status: "idle", data: null, error: null, loadedAt: null, requestedAt: null, endpoint: "", paramsKey: null, blockedReason: null, _sig: "" };
}

/** @returns {Resource} */
export function res(key) {
  if (!resources.has(key)) resources.set(key, blank(key));
  return resources.get(key);
}

export function subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); }

/** Coalesced notification (one per 20 ms; setTimeout rather than rAF so hidden/throttled tabs still update). */
export function notify() {
  if (notifyQueued) return;
  notifyQueued = true;
  setTimeout(() => { notifyQueued = false; for (const fn of [...listeners]) { try { fn(); } catch (e) { console.error("store listener failed", e); } } }, 20);
}

/**
 * Load a resource, de-duplicating in-flight calls and honouring a TTL.
 * @param {string} key
 * @param {{endpoint:string, paramsKey?:string, ttlMs?:number, force?:boolean}} o
 * @param {() => Promise<any>} fetcher
 * @returns {Promise<Resource>}
 */
export async function load(key, o, fetcher) {
  const r = res(key);
  const pk = o.paramsKey ?? "";
  const fresh = r.loadedAt !== null && r.paramsKey === pk && nowMs() - r.loadedAt < (o.ttlMs ?? 0);
  if (!o.force && fresh && r.status !== "error") return r;
  // Do not hammer a failing endpoint: retry no sooner than 10 s after the last attempt.
  if (!o.force && r.paramsKey === pk && r.status === "error" && r.requestedAt !== null && nowMs() - r.requestedAt < 10000) return r;
  if (inflight.has(key) && r.paramsKey === pk) return inflight.get(key);
  r.endpoint = o.endpoint;
  const paramsChanged = r.paramsKey !== pk;
  r.paramsKey = pk;
  r.requestedAt = nowMs();
  r.blockedReason = null;
  const prevStatus = r.status;
  if (r.data === null || paramsChanged) { r.status = "loading"; if (paramsChanged) { r.data = null; r.loadedAt = null; r.error = null; r._sig = ""; } }
  if (prevStatus !== r.status) notify();
  const p = (async () => {
    try {
      const data = await fetcher();
      if (r.paramsKey !== pk) return r; // superseded by a newer request
      const sig = safeSig(stableView(key, data));
      const changed = sig !== r._sig || r.error !== null || r.status !== "ok";
      if (key === "state") noteFixChange(r.data, data);
      r.data = data; r._sig = sig; r.error = null; r.status = "ok"; r.loadedAt = nowMs();
      noteOutcome(key, o.endpoint, null);
      if (changed) notify();
    } catch (e) {
      if (r.paramsKey !== pk) return r;
      r.error = e; r.status = "error";
      noteOutcome(key, o.endpoint, e);
      notify();
    } finally {
      inflight.delete(key);
    }
    return r;
  })();
  inflight.set(key, p);
  return p;
}

function safeSig(d) { try { return JSON.stringify(d); } catch { return String(Math.random()); } }

/**
 * Fields that change on every poll without changing what a view shows (server
 * clock, fix age, re-issue stamps). Left in the change signature they make
 * views rebuild on every poll, which swaps buttons out mid-click and resets
 * scroll. Ages on screen come from timestamps via ui.ageSpan, not from these.
 * The digits in alert texts ("Position 42 s old") are collapsed too: views that
 * show such text add a coarse time bucket to their own signature instead.
 */
const VOLATILE_STATE = ["server_time_utc", "position_age_s", "effective_time_utc", "local_time"];
const digits = (v) => (typeof v === "string" ? v.replace(/\d+(\.\d+)?/g, "#") : v);
function stableView(key, data) {
  if (!data || typeof data !== "object") return data;
  if (key === "state") {
    const d = { ...data };
    for (const f of VOLATILE_STATE) delete d[f];
    return d;
  }
  if (key === "alerts" && Array.isArray(data)) {
    return data.map((a) => {
      const { issued_at_utc: _i, provenance, headline, detail, evidence, ...rest } = a || {};
      const { retrieved_at_utc: _r, ...prov } = provenance || {};
      return { ...rest, provenance: prov, headline: digits(headline), detail: digits(detail),
        evidence: Array.isArray(evidence) ? evidence.map(digits) : evidence };
    });
  }
  return data;
}

/* ---------------------------------------------------------------- event log */

/**
 * Browser-session event log: endpoint failures and recoveries, and position
 * fix mode/source changes, newest first. The backend has no event log; this
 * records only what this tab itself observed while it was open.
 * @type {{atMs:number, kind:"error"|"ok"|"info", text:string, key:string}[]}
 */
export const events = [];
const EVENT_CAP = 200;
const lastOutcome = new Map();

/** Append one event (newest first, capped). */
export function logEvent(kind, text, key = "") {
  events.unshift({ atMs: Date.now(), kind, text, key });
  if (events.length > EVENT_CAP) events.length = EVENT_CAP;
}

function noteOutcome(key, endpoint, err) {
  const prev = lastOutcome.get(key);
  if (err) {
    if (prev !== "error") logEvent("error", `${endpoint} misslyckades: ${err.message || err.kind || "okänt fel"}`, key);
    lastOutcome.set(key, "error");
  } else {
    if (prev === "error") logEvent("ok", `${endpoint} svarar igen`, key);
    lastOutcome.set(key, "ok");
  }
}

function noteFixChange(before, after) {
  const a = before?.fix, b = after?.fix;
  const was = a ? `${a.mode || "?"}/${a.source || "?"}` : "ingen fix";
  const now = b ? `${b.mode || "?"}/${b.source || "?"}` : "ingen fix";
  if (before && was !== now) logEvent("info", `Positionskälla ändrad: ${was} → ${now}`, "state");
  else if (!before) logEvent("info", `Positionskälla vid start: ${now}`, "state");
}

/** Mark a resource as intentionally not requested (e.g. no position). */
export function block(key, reason, endpoint = "") {
  const r = res(key);
  if (r.status === "blocked" && r.blockedReason === reason) return;
  r.status = "blocked"; r.blockedReason = reason; r.error = null; r.data = null; r.loadedAt = null; r.paramsKey = null;
  if (endpoint) r.endpoint = endpoint;
  notify();
}

/* ------------------------------------------------------------- derived facts */

/** @returns {import("./api.js").ActiveState|null} */
export function activeState() { return res("state").data; }

/** @returns {{lat:number, lon:number, elev:(number|null)}|null}  null = position unknown; never a default. */
export function activePoint() {
  const f = activeState()?.fix;
  if (!f?.point || !Number.isFinite(f.point.latitude_deg) || !Number.isFinite(f.point.longitude_deg)) return null;
  return { lat: f.point.latitude_deg, lon: f.point.longitude_deg, elev: f.point.elevation_m ?? null };
}

export function isSimulation() {
  const s = activeState();
  if (!s) return false;
  if (s.is_simulated) return true;
  return s.mode === "route_sim" || s.mode === "historical_replay" || s.fix?.mode === "route_sim" || s.fix?.mode === "historical_replay" || s.fix?.fix_quality === "simulated";
}

/**
 * Timezone of the vehicle's own position: the zone the API reports on /api/state,
 * else the zone reported on /api/solar/day for the same point. null when neither
 * is available (local time is then shown as unavailable, never guessed).
 * @returns {{tz:string|null, source:string}}
 */
export function vehicleTimezone() {
  const s = activeState();
  if (!s?.fix) return { tz: null, source: "position unknown" };
  if (s?.timezone && validTimezone(s.timezone)) return { tz: s.timezone, source: "GET /api/state" };
  const d = res("solarDay").data;
  if (d?.timezone_name && validTimezone(d.timezone_name)) return { tz: d.timezone_name, source: "GET /api/solar/day" };
  return { tz: null, source: "not reported by the API" };
}

/**
 * Distance along the route: the state's own value, else the backend projection of
 * the fix onto the route (GET /api/route/{id}/progress) when the fix is on the route.
 * @returns {{m:number|null, source:"state"|"projection"|"none", crossTrackM:(number|null), offRoute:boolean}}
 */
export function routeProgress() {
  const s = activeState();
  if (s?.route_distance_m !== null && s?.route_distance_m !== undefined) return { m: s.route_distance_m, source: "state", crossTrackM: null, offRoute: false };
  const pr = res("progress").data;
  if (pr?.projection) {
    const off = pr.projection.is_on_route === false;
    return { m: off ? null : pr.projection.distance_along_m, source: off ? "none" : "projection", crossTrackM: pr.projection.cross_track_m ?? null, offRoute: off };
  }
  return { m: null, source: "none", crossTrackM: null, offRoute: false };
}

/** Instant all calculations use: selected (frozen) time if set, else now. */
export function effectiveTimeMs() {
  const sel = toMs(activeState()?.selected_time_utc);
  return sel !== null ? sel : nowMs();
}
export function isTimeFrozen() { return toMs(activeState()?.selected_time_utc) !== null; }

/** Active route id: the state's route, else null (views may offer the first listed route explicitly). */
export function activeRouteId() {
  return activeState()?.route_id || null;
}
/** Route used for display: state route, else first listed route, flagged `assumed`. */
export function displayRoute() {
  const list = res("routes").data || [];
  const id = activeRouteId();
  if (id) return { id, info: list.find((r) => r.id === id) || null, assumed: false };
  if (list.length) return { id: list[0].id, info: list[0], assumed: true };
  return null;
}

/**
 * Control stops of the display route. The route list (GET /api/route) only
 * carries a count in the implemented backend, so the stops come from the route
 * GeoJSON marker features (properties.kind === "control_stop").
 * @returns {{stops:{name:(string|null), cumulative_distance_m:number, mandatory_dwell_s:(number|null), point:{latitude_deg:number, longitude_deg:number}}[], source:string, declaredCount:(number|null)}}
 */
export function controlStops() {
  const gj = res("routeGeojson").data;
  const info = displayRoute()?.info || null;
  const declaredCount = info?.control_stop_count ?? null;
  const fromGj = (gj?.features || [])
    .filter((f) => f.geometry?.type === "Point" && (f.properties?.kind ?? f.properties?.type) === "control_stop")
    .map((f) => ({
      name: f.properties.name ?? null, cumulative_distance_m: f.properties.cumulative_distance_m ?? NaN,
      mandatory_dwell_s: f.properties.mandatory_dwell_s ?? null, point: { latitude_deg: f.geometry.coordinates[1], longitude_deg: f.geometry.coordinates[0] },
    }));
  if (fromGj.length) return { stops: fromGj, source: "route GeoJSON", declaredCount };
  return { stops: [], source: gj ? "route GeoJSON (no control_stop features)" : "route GeoJSON not loaded", declaredCount };
}

/** Push the backend's freshness limits (GET /api/health freshness_limits_s) into format.js. The UI defaults stay only as fallback. */
export function absorbLimits() {
  const l = res("health").data?.freshness_limits_s;
  if (l && typeof l === "object") setLimits({ observation: l.observation, forecast: l.forecast, gps: l.gps }, "api");
}
setLimits(cfg.freshnessDefaultsS, "ui");

/* ------------------------------------------------------------------- prefs */

export const session = {
  theme: prefs.get("theme", "dark") === "light" ? "light" : "dark",
  /** "local" = vehicle-local time on chart axes; "utc" */
  timeBasis: prefs.get("timeBasis", "local") === "utc" ? "utc" : "local",
  speedKmh: Number(prefs.get("speedKmh", cfg.defaultSpeedKmh)) || cfg.defaultSpeedKmh,
  startDistanceKm: prefs.get("startDistanceKm", ""),
  routeHours: Number(prefs.get("routeHours", 10)) || 10,
  forecastHours: Number(prefs.get("forecastHours", 48)) || 48,
  provider: prefs.get("provider", ""),
  /** Solar view: 0 = local day of the effective time, 1 = next day, ... (forecast covers 48 h) */
  solarDayOffset: Number(prefs.get("solarDayOffset", 0)) || 0,
};

/**
 * Newest model run the dashboard has actually loaded (top-bar age chip). Set by the
 * map grid loader from GridProvenance; null fields mean nothing has been loaded yet.
 */
export const forecastRun = { model: null, initUtc: null, provider: null, source: null };

/** Record a loaded model run; ignored when the run has no init time. */
export function noteForecastRun({ model, initUtc, provider, source }) {
  if (!initUtc) return;
  if (forecastRun.model === model && forecastRun.initUtc === initUtc) return;
  Object.assign(forecastRun, { model: model || null, initUtc, provider: provider || null, source: source || null });
  notify();
}

export function setSession(patch) {
  Object.assign(session, patch);
  for (const [k, v] of Object.entries(patch)) prefs.set(k, v);
  notify();
}

/**
 * Change signature of a set of resources + theme/time basis. Views use it to
 * skip a full re-render (and so keep charts, scroll and tooltips) when nothing
 * they display has changed.
 * @param {string[]} keys
 */
export function signature(keys, extra = "") {
  return keys.map((k) => { const r = res(k); return `${k}:${r.status}:${r.error ? r.error.message : ""}:${r._sig}`; }).join("|") + `|${session.theme}|${session.timeBasis}|${limits.observation}/${limits.forecast}/${limits.gps}/${limits.source.observation}|${extra}`;
}
