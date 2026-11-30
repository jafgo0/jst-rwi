/**
 * Karta: weather map over the race route.
 *
 * One weather variable at a time (Moln, Instrålning, Vind, Temperatur) is
 * rendered server-side by GET /api/map/layer: PNG + legend + isobars (with H/L
 * centres) + isotherms. Wind streamlines are traced client-side from the same
 * forecast grid (GET /api/map/grid), which also feeds the point probe and the
 * 12 h meteogram at the car. Optional layers: Himawari-9 cloud index, FIRMS
 * hotspots, cold-front passage at the control stops.
 *
 * Nothing here is a measurement: grid values are forecasts, Himawari is a
 * satellite retrieval, FIRMS is a satellite detection. The car marker and the
 * meteogram exist only while the API reports a fix; no default position.
 * If AIFS has no data the view switches to IFS and says so.
 * @module views/map
 */
import { h, replace } from "../dom.js";
import { api } from "../api.js";
import { cfg, darkMapStyleUrl, prefs } from "../settings.js";
import { DASH, compass, fmtDistanceKm, fmtLocal, fmtNum, fmtUtc, nowMs, toMs } from "../format.js";
import { res, activePoint, activeState, displayRoute, controlStops, vehicleTimezone, routeProgress, signature, effectiveTimeMs, noteForecastRun } from "../store.js";
import { loadRoutes, loadRouteGeojson, loadTrajectory, loadAlerts } from "../loaders.js";
import { chip, details, kv, stateBox } from "../ui.js";
import { makeChart } from "../charts.js";

const KEYS = ["state", "routes", "routeGeojson", "trajectory", "progress", "alerts"];
const GRID_REFRESH_MS = 15 * 60 * 1000;
const SAT_REFRESH_MS = 10 * 60 * 1000;
const PLAY_MS = 900;
const WINDOW_H = 48;
const METEO_H = 12;
/** Daily finish of driving, BWSC 2027 regulations (docs/research/bwsc-2027-regulations.md). */
const DAILY_STOP_LOCAL_H = 17;
const BLANK_PNG = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";

const MODELS = [
  { id: "aifs", label: "AIFS" },
  { id: "ifs", label: "IFS (Open-Meteo)" },
];
const VARIABLES = [
  { id: "cloud", label: "Moln" },
  { id: "ghi", label: "Instrålning" },
  { id: "wind", label: "Vind" },
  { id: "temperature", label: "Temperatur" },
];
const TOGGLES = [
  { id: "isobars", label: "Isobarer", on: true },
  { id: "fires", label: "Bränder", on: false },
  { id: "front", label: "Kallfront", on: false },
  { id: "sat", label: "Himawari-9", on: false },
];

const empty = () => ({ type: "FeatureCollection", features: [] });
const unitText = (u) => ({ degC: "°C", "W/m2": "W/m²" })[u] || u || "";

/* ------------------------------------------------------------- pure helpers */

/** Bilinear value of field[t] at (lat, lon); null outside the grid or next to a null node. */
export function sampleGrid(grid, name, t, lat, lon) {
  const f = grid?.fields?.[name]?.[t];
  if (!f) return null;
  const { lats, lons } = grid;
  if (lats.length < 1 || lons.length < 1) return null;
  const step = grid.provenance?.grid_step_deg || (lats[1] - lats[0]) || 1;
  const fi = (lat - lats[0]) / step, fj = (lon - lons[0]) / step;
  if (!(fi >= 0 && fj >= 0 && fi <= lats.length - 1 && fj <= lons.length - 1)) return null;
  const i0 = Math.floor(fi), j0 = Math.floor(fj);
  const i1 = Math.min(i0 + 1, lats.length - 1), j1 = Math.min(j0 + 1, lons.length - 1);
  const a = f[i0][j0], b = f[i0][j1], c = f[i1][j0], d = f[i1][j1];
  if ([a, b, c, d].some((x) => x === null || x === undefined)) return null;
  const di = fi - i0, dj = fj - j0;
  if (name === "wind_direction_deg") { // circular: interpolate the unit vector
    const rad = (x) => (x * Math.PI) / 180;
    const w = [(1 - di) * (1 - dj), (1 - di) * dj, di * (1 - dj), di * dj];
    const s = [a, b, c, d].reduce((acc, x, k) => acc + w[k] * Math.sin(rad(x)), 0);
    const co = [a, b, c, d].reduce((acc, x, k) => acc + w[k] * Math.cos(rad(x)), 0);
    return ((Math.atan2(s, co) * 180) / Math.PI + 360) % 360;
  }
  return (1 - di) * ((1 - dj) * a + dj * b) + di * ((1 - dj) * c + dj * d);
}

/** Great-circle distance in metres (spherical, R = 6 371 km). */
function haversineM(a, b) {
  const R = 6371000, rad = Math.PI / 180;
  const dLat = (b[1] - a[1]) * rad, dLon = (b[0] - a[0]) * rad;
  const s = Math.sin(dLat / 2) ** 2 + Math.cos(a[1] * rad) * Math.cos(b[1] * rad) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(s)));
}

/** Route coordinates in order (LineStrings and MultiLineStrings concatenated). */
function routeCoords(gj) {
  const out = [];
  for (const f of gj?.features || []) {
    const g = f.geometry; if (!g) continue;
    if (g.type === "LineString") out.push(...g.coordinates);
    else if (g.type === "MultiLineString") for (const l of g.coordinates) out.push(...l);
  }
  return out;
}

/** Split the route at `m` metres along it: [driven, remaining]. m = null → nothing driven. */
export function splitRoute(coords, m) {
  if (coords.length < 2 || m === null || m === undefined || !Number.isFinite(m) || m <= 0) return [[], coords];
  let acc = 0;
  for (let i = 1; i < coords.length; i++) {
    const d = haversineM(coords[i - 1], coords[i]);
    if (acc + d >= m) {
      const f = d > 0 ? (m - acc) / d : 0;
      const cut = [coords[i - 1][0] + f * (coords[i][0] - coords[i - 1][0]), coords[i - 1][1] + f * (coords[i][1] - coords[i - 1][1])];
      return [[...coords.slice(0, i), cut], [cut, ...coords.slice(i)]];
    }
    acc += d;
  }
  return [coords, []];
}

/** ETA (ms) at route distance `m` by linear interpolation in the trajectory; null outside it. */
export function etaAt(points, m) {
  if (!points?.length || !Number.isFinite(m)) return null;
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1], b = points[i];
    if (m >= a.distance_m && m <= b.distance_m) {
      const ta = toMs(a.eta_utc), tb = toMs(b.eta_utc);
      if (ta === null || tb === null) return null;
      const f = b.distance_m > a.distance_m ? (m - a.distance_m) / (b.distance_m - a.distance_m) : 0;
      return ta + f * (tb - ta);
    }
  }
  return null;
}

/** Offset (ms) of `tz` from UTC at instant `ms`. */
function tzOffsetMs(tz, ms) {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone: tz, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" })
    .formatToParts(new Date(ms)).map((x) => [x.type, x.value]));
  return Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour % 24, +p.minute, +p.second) - Math.floor(ms / 1000) * 1000;
}

/** Instants of HH:00 local time in `tz` between t0 and t1 (ms). */
export function localHourInstants(tz, hour, t0, t1) {
  const out = [];
  for (let day = t0 - 86400000; day <= t1 + 86400000; day += 86400000) {
    const off = tzOffsetMs(tz, day);
    const loc = new Date(day + off);
    const guess = Date.UTC(loc.getUTCFullYear(), loc.getUTCMonth(), loc.getUTCDate(), hour) - off;
    const t = guess - (tzOffsetMs(tz, guess) - off);
    if (t >= t0 && t <= t1 && !out.includes(t)) out.push(t);
  }
  return out;
}

/** Wind streamlines from the grid at time index t: RK2 traces seeded on grid nodes. */
export function streamlines(grid, t, maxSeeds = 500) {
  const lats = grid?.lats || [], lons = grid?.lons || [];
  if (!grid?.fields?.wind_speed_kmh?.[t] || lats.length < 2 || lons.length < 2) return [];
  const step = grid.provenance?.grid_step_deg || Math.abs(lats[1] - lats[0]) || 1;
  const k = Math.max(1, Math.ceil(Math.sqrt((lats.length * lons.length) / maxSeeds)));
  const ds = 0.25 * step;
  const vel = (lat, lon) => {
    const s = sampleGrid(grid, "wind_speed_kmh", t, lat, lon), d = sampleGrid(grid, "wind_direction_deg", t, lat, lon);
    if (s === null || d === null) return null;
    const to = ((d + 180) * Math.PI) / 180; // meteorological "from" → direction of travel
    return { s, dx: Math.sin(to) / Math.max(0.2, Math.cos((lat * Math.PI) / 180)), dy: Math.cos(to) };
  };
  const lines = [];
  for (let i = 0; i < lats.length; i += k) for (let j = 0; j < lons.length; j += k) {
    let lat = lats[i] + (step * k) / 2, lon = lons[j] + (step * k) / 2;
    const v0 = vel(lat, lon); if (!v0) continue;
    const n = Math.max(3, Math.round(Math.min(1, v0.s / 50) * 20));
    const pts = [[lon, lat]];
    for (let s = 0; s < n; s++) {
      const a = vel(lat, lon); if (!a) break;
      const b = vel(lat + (a.dy * ds) / 2, lon + (a.dx * ds) / 2); if (!b) break;
      lat += b.dy * ds; lon += b.dx * ds; pts.push([lon, lat]);
    }
    if (pts.length < 3) continue;
    const [p, q] = [pts[pts.length - 2], pts[pts.length - 1]];
    const brg = (Math.atan2((q[0] - p[0]) * Math.cos((q[1] * Math.PI) / 180), q[1] - p[1]) * 180) / Math.PI;
    lines.push({ coords: pts, spd: v0.s, end: q, brg: (brg + 360) % 360 });
  }
  return lines;
}

/** Corner coordinates for an image source covering node-centred cells. */
function boundsCorners(la0, lo0, la1, lo1) { return [[lo0, la1], [lo1, la1], [lo1, la0], [lo0, la0]]; }

/** Paint a north-first value array into a smooth, upscaled data URL. */
function rasterUrl(rows, colour) {
  const nr = rows.length, nc = nr ? rows[0].length : 0;
  if (!nr || !nc) return null;
  const small = document.createElement("canvas"); small.width = nc; small.height = nr;
  const sx = small.getContext("2d"); const img = sx.createImageData(nc, nr);
  for (let r = 0; r < nr; r++) for (let c = 0; c < nc; c++) {
    const v = rows[r][c]; const o = (r * nc + c) * 4;
    if (v === null || v === undefined || !Number.isFinite(v)) { img.data[o + 3] = 0; continue; }
    const [R, G, B, A] = colour(v);
    img.data[o] = R; img.data[o + 1] = G; img.data[o + 2] = B; img.data[o + 3] = A;
  }
  sx.putImageData(img, 0, 0);
  const k = Math.max(1, Math.min(16, Math.floor(1024 / Math.max(nr, nc))));
  const big = document.createElement("canvas"); big.width = nc * k; big.height = nr * k;
  const bx = big.getContext("2d"); bx.imageSmoothingEnabled = true; bx.imageSmoothingQuality = "high";
  bx.drawImage(small, 0, 0, big.width, big.height);
  return big.toDataURL("image/png");
}
const satColour = (v) => [222, 236, 255, Math.round(Math.max(0, Math.min(1, v)) * 215)];

/* --------------------------------------------------------------------- view */

export function create(root) {
  const ML = /** @type {any} */ (window).maplibregl;
  let model = prefs.get("map.model", "aifs");
  if (!MODELS.some((m) => m.id === model)) model = "aifs";
  let variable = prefs.get("map.variable", "cloud");
  if (!VARIABLES.some((v) => v.id === variable)) variable = "cloud";
  const on = {};
  for (const T of TOGGLES) on[T.id] = prefs.get("map2.layer." + T.id, T.on ? "1" : "0") === "1";

  /** @type {any} */ let grid = null;
  let shownModel = model, fallbackWhy = "", gridErr = "", gridLoading = false, gridAt = 0, gridKey = "";
  /** @type {any} */ let layer = null;
  let layerErr = "", layerLoading = false, layerSeq = 0, layerTimer = null;
  const layerCache = new Map();
  /** @type {number[]} */ let win = [];
  let tIdx = 0, playing = false, playTimer = null;
  /** @type {any} */ let sat = null; let satErr = "", satLoading = false, satAt = 0, satCentreUsed = null;
  /** @type {any} */ let fires = null; let firesErr = "", firesLoading = false, firesAt = 0;
  /** @type {any} */ let fronts = null; let frontsErr = "", frontsLoading = false, frontsAt = 0;
  let loaded = false, styleFallback = false, destroyed = false, fitted = false, lastSig = "", meteoSig = "";
  /** @type {any} */ let map = null; let resizeObs = null; let styleTimer = null; let probeRaf = 0;
  /** @type {any[]} */ let pcMarkers = [], stopMarkers = [], frontMarkers = []; /** @type {any} */ let carMarker = null;
  let charts = [];

  /* ---- DOM */
  const mapDiv = h("div", { class: "mapfull-canvas" });
  const notice = h("div", { class: "map-toast", hidden: true });
  const rail = h("div", { class: "map-rail", role: "group", "aria-label": "Kartlager" });
  const legend = h("div", { class: "map-legend" });
  const north = h("button", { class: "map-north", title: "Norr upp", "aria-label": "Vrid kartan norr upp", onclick: () => map?.resetNorth() }, h("span", { class: "n-arrow" }), h("b", null, "N"));
  const probe = h("div", { class: "map-probe", hidden: true });
  const timeLabel = h("div", { class: "map-time-label" });
  const slider = h("input", { type: "range", min: "0", max: "0", step: "1", value: "0", class: "map-slider", "aria-label": "Prognostid" });
  const marks = h("div", { class: "map-marks", "aria-hidden": "true" });
  const playBtn = h("button", { class: "map-play", "aria-label": "Spela upp", onclick: () => setPlaying(!playing) }, "▶");
  const fitBtn = h("button", { class: "map-pill ghost", onclick: () => fitRoute(true) }, "Hela rutten");
  const modelSw = h("div", { class: "map-seg", role: "group", "aria-label": "Prognosmodell" });
  const banner = h("div", { class: "map-banner", hidden: true });
  const meteo = h("div", { class: "map-meteo" });
  const along = h("div", { class: "map-along" });
  const detBox = h("div", { class: "map-det" });

  root.append(h("div", { class: "mapwrap" },
    h("div", { class: "mapfull" }, mapDiv,
      h("div", { class: "map-top" }, rail, h("div", { class: "map-top-right" }, fitBtn)),
      north, legend, notice, probe,
      h("div", { class: "map-timebar" }, playBtn, h("div", { class: "map-time-main" }, timeLabel, h("div", { class: "map-slider-wrap" }, marks, slider)))),
    h("aside", { class: "map-side", "aria-label": "Kartpanel" },
      h("section", null, h("h4", null, "Modell"), modelSw, banner),
      h("section", null, h("h4", null, `Vid bilen — ${METEO_H} h`), meteo),
      h("section", null, h("h4", null, "Längs rutten"), along),
      detBox)));

  slider.addEventListener("input", () => { setPlaying(false); setTime(win[Number(slider.value)] ?? 0); });

  /* ---- map setup */
  if (!ML) {
    mapDiv.append(stateBox("error", "Kartbiblioteket laddades inte", "MapLibre GL JS 4.7.1 saknas i vendor/."));
  } else {
    map = new ML.Map({ container: mapDiv, style: darkMapStyleUrl(), center: [0, 0], zoom: 1, attributionControl: { compact: true }, hash: false });
    // [0,0] zoom 1 is a world view, not a position; the view fits the route once it loads.
    /** @type {any} */ (window).__rwiMap = map;
    resizeObs = new ResizeObserver(() => map.resize());
    resizeObs.observe(mapDiv);
    map.addControl(new ML.NavigationControl({ showCompass: false }), "bottom-right");
    map.addControl(new ML.ScaleControl({ unit: "metric" }), "bottom-left");
    map.on("style.load", () => { loaded = true; clearTimeout(styleTimer); setupOverlays(); paintAll(); });
    map.on("error", (e) => {
      const msg = e?.error?.message || String(e?.error || e);
      if (!loaded && !styleFallback) fallbackStyle(msg);
    });
    map.on("moveend", () => { if (on.sat) maybeLoadSat(); });
    map.on("rotate", paintBearing);
    map.on("mousemove", (e) => {
      cancelAnimationFrame(probeRaf);
      probeRaf = requestAnimationFrame(() => paintProbe(e.point, e.lngLat));
    });
    map.getCanvas()?.addEventListener("mouseleave", () => { probe.hidden = true; });
    const canvas = map.getCanvas();
    canvas?.setAttribute("tabindex", "0");
    canvas?.setAttribute("aria-label", "Väderkarta. Piltangenter panorerar, plus och minus zoomar.");
    styleTimer = setTimeout(() => { if (!loaded && !styleFallback) fallbackStyle("stilen laddades inte inom 25 s"); }, 25000);
  }

  function fallbackStyle(reason) {
    styleFallback = true;
    toast(`Bakgrundskarta otillgänglig (${reason}). Lagren ritas på mörk bakgrund utan geografi.`, "err");
    map.setStyle({ version: 8, sources: {}, layers: [{ id: "bg", type: "background", paint: { "background-color": "#0b0f14" } }] });
  }

  function toast(text, cls = "warn") {
    notice.hidden = !text; notice.className = `map-toast ${cls}`; notice.textContent = text || "";
  }

  /* ---- overlays */
  function firstSymbolId() {
    return (map.getStyle().layers || []).find((l) => l.type === "symbol")?.id;
  }

  function setupOverlays() {
    if (map.getSource("route-todo")) return;
    const before = firstSymbolId();
    const corners = [[0, 1], [1, 1], [1, 0], [0, 0]];
    map.addSource("img-layer", { type: "image", url: BLANK_PNG, coordinates: corners });
    map.addSource("img-sat", { type: "image", url: BLANK_PNG, coordinates: corners });
    for (const id of ["isobars", "isotherms", "streams", "stream-heads", "route-done", "route-todo", "fires"]) map.addSource(id, { type: "geojson", data: empty() });
    map.addLayer({ id: "layer-raster", type: "raster", source: "img-layer", paint: { "raster-opacity": 0.8, "raster-fade-duration": 0, "raster-resampling": "linear" } }, before);
    map.addLayer({ id: "sat-raster", type: "raster", source: "img-sat", paint: { "raster-opacity": 0.85, "raster-fade-duration": 0 } }, before);
    map.addLayer({ id: "isotherms-line", type: "line", source: "isotherms", paint: { "line-color": "#FFB86B", "line-width": 1, "line-opacity": 0.75, "line-dasharray": [3, 2] } });
    map.addLayer({ id: "isobars-line", type: "line", source: "isobars", paint: { "line-color": "#E8EEF5", "line-width": ["case", ["==", ["%", ["get", "level"], 10], 0], 1.6, 0.9], "line-opacity": 0.6 } });
    if (map.getStyle().glyphs) {
      map.addLayer({ id: "isobars-label", type: "symbol", source: "isobars", layout: { "symbol-placement": "line", "text-field": ["to-string", ["get", "level"]], "text-size": 10, "text-font": ["Noto Sans Regular"], "symbol-spacing": 320 },
        paint: { "text-color": "#E8EEF5", "text-halo-color": "#0B0F14", "text-halo-width": 1.2 } });
      map.addLayer({ id: "isotherms-label", type: "symbol", source: "isotherms", layout: { "symbol-placement": "line", "text-field": ["concat", ["to-string", ["get", "level"]], "°"], "text-size": 10, "text-font": ["Noto Sans Regular"], "symbol-spacing": 360 },
        paint: { "text-color": "#FFB86B", "text-halo-color": "#0B0F14", "text-halo-width": 1.2 } });
    }
    map.addLayer({ id: "streams-line", type: "line", source: "streams", layout: { "line-cap": "round", "line-join": "round" }, paint: { "line-color": ["get", "col"], "line-width": 1.4, "line-opacity": 0.9 } });
    ensureArrow();
    map.addLayer({ id: "streams-head", type: "symbol", source: "stream-heads", layout: { "icon-image": "wind-arrow", "icon-rotate": ["get", "brg"], "icon-rotation-alignment": "map", "icon-size": 0.42, "icon-allow-overlap": true, "icon-ignore-placement": true },
      paint: { "icon-color": ["get", "col"] } });
    map.addLayer({ id: "route-done-line", type: "line", source: "route-done", layout: { "line-cap": "round", "line-join": "round" }, paint: { "line-color": "#6B7684", "line-width": 3, "line-opacity": 0.9 } });
    map.addLayer({ id: "route-todo-glow", type: "line", source: "route-todo", layout: { "line-cap": "round", "line-join": "round" }, paint: { "line-color": "#4DA3FF", "line-width": 11, "line-opacity": 0.22, "line-blur": 6 } });
    map.addLayer({ id: "route-todo-line", type: "line", source: "route-todo", layout: { "line-cap": "round", "line-join": "round" }, paint: { "line-color": "#8FD0FF", "line-width": 3.5 } });
    map.addLayer({ id: "fires-circle", type: "circle", source: "fires", paint: {
      "circle-radius": ["interpolate", ["linear"], ["coalesce", ["get", "frp_mw"], 0], 0, 3.5, 100, 9],
      "circle-color": ["interpolate", ["linear"], ["coalesce", ["get", "frp_mw"], 0], 0, "#FFD166", 20, "#FF8A3D", 100, "#FF3D3D"],
      "circle-stroke-color": "#0B0F14", "circle-stroke-width": 1, "circle-opacity": 0.95 } });
    map.on("click", "fires-circle", (e) => firePopup(e.features?.[0], e.lngLat));
    map.on("mouseenter", "fires-circle", () => { map.getCanvas().style.cursor = "pointer"; });
    map.on("mouseleave", "fires-circle", () => { map.getCanvas().style.cursor = ""; });
  }

  function ensureArrow() {
    if (map.hasImage("wind-arrow")) return;
    const S = 48, c = document.createElement("canvas"); c.width = S; c.height = S;
    const x = c.getContext("2d"); x.fillStyle = "#fff";
    x.beginPath(); x.moveTo(S / 2, 6); x.lineTo(S / 2 + 14, 34); x.lineTo(S / 2 - 14, 34); x.closePath(); x.fill();
    map.addImage("wind-arrow", x.getImageData(0, 0, S, S), { pixelRatio: 2, sdf: true });
  }

  function vis(id, show) { if (map?.getLayer(id)) map.setLayoutProperty(id, "visibility", show ? "visible" : "none"); }
  function setData(id, data) { map?.getSource(id)?.setData(data); }

  /* ---- data: grid (with AIFS → IFS fallback) */
  async function fetchGrid(m, routeId) {
    try { return await api.mapGrid({ model: m, routeId: routeId || undefined }); } catch (e) { return { available: false, message: e?.message || String(e), valid_times_utc: [] }; }
  }

  async function loadGrid(force = false) {
    const routeId = displayRoute()?.id || "";
    const key = `${model}|${routeId}`;
    if (gridLoading || (!force && key === gridKey && nowMs() - gridAt < GRID_REFRESH_MS)) return;
    const keepTime = grid?.valid_times_utc?.[tIdx];
    gridLoading = true; gridKey = key; paintTime(); paintModel();
    let g = await fetchGrid(model, routeId), used = model, why = "";
    if ((!g.available || !g.valid_times_utc?.length) && model === "aifs") {
      why = g.message || "inga prognostider";
      const alt = await fetchGrid("ifs", routeId);
      if (alt.available && alt.valid_times_utc?.length) { g = alt; used = "ifs"; } else why = "";
    }
    gridLoading = false; gridAt = nowMs();
    if (destroyed || gridKey !== key) return;
    grid = g; shownModel = used; fallbackWhy = used !== model ? why : "";
    gridErr = g.available ? "" : (g.message || "modellen är inte tillgänglig");
    if (g.available) noteForecastRun({ model: g.provenance?.model_name, initUtc: g.provenance?.init_time_utc, provider: g.provenance?.provider, source: "GET /api/map/grid" });
    buildWindow();
    tIdx = pickTime(keepTime);
    meteoSig = "";
    paintAll(); loadLayer();
  }

  /** Grid indices from one step before the effective time to +48 h; the first 48 h if none. */
  function buildWindow() {
    const ts = (grid?.available && grid.valid_times_utc) || [];
    const now = effectiveTimeMs(), stepMs = (grid?.provenance?.temporal_step_h || 1) * 3600000;
    win = ts.map((t, i) => [Date.parse(t), i]).filter(([t]) => t >= now - stepMs && t <= now + WINDOW_H * 3600000).map(([, i]) => i);
    if (!win.length && ts.length) {
      const t0 = Date.parse(ts[0]);
      win = ts.map((t, i) => [Date.parse(t), i]).filter(([t]) => t <= t0 + WINDOW_H * 3600000).map(([, i]) => i);
    }
  }

  /** Index of the preferred valid time if it is in the window, else the time nearest to now. */
  function pickTime(prefer) {
    const ts = grid?.valid_times_utc || [];
    if (!win.length) return 0;
    if (prefer) { const i = ts.indexOf(prefer); if (win.includes(i)) return i; }
    const now = effectiveTimeMs(); let best = win[0], bd = Infinity;
    for (const i of win) { const d = Math.abs(Date.parse(ts[i]) - now); if (d < bd) { bd = d; best = i; } }
    return best;
  }

  /* ---- data: server-rendered layer */
  function loadLayer(delayMs = 0) {
    clearTimeout(layerTimer);
    layerTimer = setTimeout(fetchLayer, delayMs);
  }

  async function fetchLayer() {
    const t = grid?.valid_times_utc?.[tIdx];
    if (!grid?.available || !t) { layer = null; paintLayer(); return; }
    const routeId = displayRoute()?.id || "";
    const key = `${shownModel}|${variable}|${t}|${routeId}`;
    if (layerCache.has(key)) { layer = layerCache.get(key); layerErr = layer.available ? "" : (layer.message || "lagret är inte tillgängligt"); paintLayer(); return; }
    const seq = ++layerSeq;
    layerLoading = true; paintTime();
    try {
      const L = await api.mapLayer({ model: shownModel, variable, validTime: t, routeId: routeId || undefined });
      if (destroyed || seq !== layerSeq) return;
      layerCache.set(key, L);
      if (layerCache.size > 80) layerCache.delete(layerCache.keys().next().value);
      layer = L; layerErr = L.available ? "" : (L.message || "lagret är inte tillgängligt");
    } catch (e) {
      if (destroyed || seq !== layerSeq) return;
      layer = null; layerErr = e?.message || String(e);
    } finally {
      if (seq === layerSeq) layerLoading = false;
    }
    paintLayer(); paintTime();
  }

  /* ---- data: Himawari, FIRMS, fronts */
  function satCentre() {
    const p = activePoint();
    if (p) return { lat: p.lat, lon: p.lon, at: "bilen" };
    if (map && fitted) { const c = map.getCenter(); return { lat: c.lat, lon: c.lng, at: "kartans mitt" }; }
    return null;
  }

  async function maybeLoadSat(force = false) {
    const c = satCentre();
    if (!c || satLoading) return;
    const moved = !satCentreUsed || Math.hypot(c.lat - satCentreUsed.lat, c.lon - satCentreUsed.lon) > 3;
    if (!force && !moved && nowMs() - satAt < SAT_REFRESH_MS) return;
    satLoading = true;
    try { sat = await api.satelliteField({ lat: c.lat, lon: c.lon, regionKm: 1500, cells: 96 }); sat._at = c.at; satErr = ""; } catch (e) { sat = null; satErr = e?.message || String(e); }
    satLoading = false; satAt = nowMs(); satCentreUsed = c;
    if (!destroyed) { paintSat(); paintDetails(); }
  }

  async function loadFires(force = false) {
    if (firesLoading || (!force && nowMs() - firesAt < SAT_REFRESH_MS)) return;
    firesLoading = true;
    try {
      fires = await api.mapFires({ routeId: displayRoute()?.id || undefined }); firesErr = "";
      if (!fires.configured) toast(`Bränder: FIRMS är inte konfigurerat (saknar ${(fires.missing_settings || []).join(", ") || "inställningar"}).`);
      else if (!fires.available) toast(`Bränder: ${fires.message || "inga data"}`);
    } catch (e) { fires = null; firesErr = e?.message || String(e); toast(`Bränder: ${firesErr}`, "err"); }
    firesLoading = false; firesAt = nowMs();
    if (!destroyed) { paintFires(); paintDetails(); }
  }

  async function loadFronts(force = false) {
    const names = controlStops().stops.map((s) => (s.name || "").replace(/\s+control stop$/i, "").trim()).filter(Boolean);
    if (!names.length || frontsLoading || (!force && nowMs() - frontsAt < GRID_REFRESH_MS)) return;
    frontsLoading = true; paintDetails();
    try { fronts = await api.fronts({ stops: names.join(","), hours: WINDOW_H }); frontsErr = ""; } catch (e) { fronts = null; frontsErr = e?.message || String(e); toast(`Kallfront: ${frontsErr}`); }
    frontsLoading = false; frontsAt = nowMs();
    if (!destroyed) { paintFronts(); paintMarks(); paintDetails(); }
  }

  /* ---- painting */
  function paintAll() {
    paintRail(); paintModel(); paintRoute(); paintLayer(); paintStreams(); paintSat(); paintFires(); paintFronts();
    paintTime(); paintMarks(); paintAlong(); paintMeteo(); paintDetails(); paintBearing();
  }

  function paintRail() {
    const btn = (id, label, isOn, onclick) => h("button", { class: "map-pill" + (isOn ? " on" : ""), "aria-pressed": String(isOn), onclick }, label);
    replace(rail,
      h("div", { class: "map-rail-group" }, ...VARIABLES.map((V) => btn(V.id, V.label, variable === V.id, () => {
        if (variable === V.id) return;
        variable = V.id; prefs.set("map.variable", variable); paintRail(); paintStreams(); loadLayer();
      }))),
      h("div", { class: "map-rail-group" }, ...TOGGLES.map((T) => btn(T.id, T.label, on[T.id], () => {
        on[T.id] = !on[T.id]; prefs.set("map2.layer." + T.id, on[T.id] ? "1" : "0");
        if (T.id === "sat" && on.sat) maybeLoadSat();
        if (T.id === "fires" && on.fires) loadFires(); else if (T.id === "fires") toast("");
        if (T.id === "front" && on.front) loadFronts();
        paintRail(); paintLayer(); paintSat(); paintFires(); paintFronts(); paintMarks(); paintDetails();
      }))));
  }

  function paintModel() {
    replace(modelSw, ...MODELS.map((m) => h("button", {
      class: "map-seg-btn" + (m.id === model ? " on" : ""), "aria-pressed": String(m.id === model),
      onclick: () => { if (m.id === model) return; model = m.id; prefs.set("map.model", model); loadGrid(true); paintModel(); },
    }, m.label)));
    const shown = MODELS.find((m) => m.id === shownModel)?.label || shownModel;
    if (gridLoading) { banner.hidden = false; banner.className = "map-banner dim"; banner.textContent = "Hämtar prognos…"; }
    else if (fallbackWhy) { banner.hidden = false; banner.className = "map-banner warn"; banner.textContent = `Visar ${shown} — AIFS saknar data (${fallbackWhy}).`; }
    else if (gridErr) { banner.hidden = false; banner.className = "map-banner err"; banner.textContent = `Ingen prognos: ${gridErr}`; }
    else { banner.hidden = false; banner.className = "map-banner dim"; banner.textContent = `Visar ${shown}.`; }
  }

  function paintRoute() {
    if (!loaded) return;
    const coords = routeCoords(res("routeGeojson").data);
    const [done, todo] = splitRoute(coords, routeProgress().m);
    const line = (c) => (c.length > 1 ? { type: "FeatureCollection", features: [{ type: "Feature", properties: {}, geometry: { type: "LineString", coordinates: c } }] } : empty());
    setData("route-done", line(done)); setData("route-todo", line(todo));
    paintStops(); paintCar();
    fitRoute(false);
  }

  /** Control stops with their ETA (trajectory) and status relative to the car. */
  function stopRows() {
    const pts = res("trajectory").data?.points || [];
    const m = routeProgress().m;
    let nextSet = false;
    return controlStops().stops.map((s) => {
      const passed = m !== null && Number.isFinite(s.cumulative_distance_m) && s.cumulative_distance_m <= m;
      let status = passed ? "Passerad" : "Kommande";
      if (!passed && m !== null && !nextSet) { status = "Nästa"; nextSet = true; }
      return { ...s, passed, status, eta: passed ? null : etaAt(pts, s.cumulative_distance_m) };
    });
  }

  function paintStops() {
    for (const mk of stopMarkers) mk.remove();
    stopMarkers = [];
    if (!ML || !map) return;
    const { tz } = vehicleTimezone();
    for (const s of stopRows()) {
      const eta = s.eta !== null ? (tz ? fmtLocal(s.eta, tz, { timeOnly: true }) : fmtUtc(s.eta)) : null;
      const el = h("div", { class: "mk-stop" + (s.passed ? " passed" : ""), title: `Kontrollstopp ${s.name || ""}` },
        h("i", { class: "mk-diamond" }), h("span", null, `${s.name || "Kontrollstopp"}${eta ? " · " + eta : ""}`));
      stopMarkers.push(new ML.Marker({ element: el, anchor: "left", offset: [-7, 0] }).setLngLat([s.point.longitude_deg, s.point.latitude_deg]).addTo(map));
    }
  }

  function paintCar() {
    carMarker?.remove(); carMarker = null;
    const p = activePoint();
    if (!p || !ML || !map) return;
    const st = activeState();
    const spd = st?.fix?.speed_mps;
    const hdg = st?.fix?.course_deg ?? st?.heading_deg ?? null;
    const el = h("div", { class: "mk-car" },
      h("i", { class: hdg === null ? "car-dot" : "car-arrow", "data-hdg": hdg === null ? "" : String(hdg) }),
      h("span", null, spd === null || spd === undefined ? "fart okänd" : `${fmtNum(spd * 3.6, 0)} km/h`));
    carMarker = new ML.Marker({ element: el, anchor: "center" }).setLngLat([p.lon, p.lat]).addTo(map);
    paintBearing();
  }

  function paintBearing() {
    const b = map ? map.getBearing() : 0;
    /** @type {any} */ (north.firstChild).style.transform = `rotate(${-b}deg)`;
    const arrow = carMarker?.getElement()?.querySelector(".car-arrow");
    if (arrow) arrow.style.transform = `rotate(${Number(arrow.dataset.hdg) - b}deg)`;
  }

  function fitRoute(force) {
    if (!map || !loaded || (fitted && !force)) return;
    const coords = routeCoords(res("routeGeojson").data);
    if (!coords.length) return;
    const b = coords.reduce((acc, c) => [Math.min(acc[0], c[0]), Math.min(acc[1], c[1]), Math.max(acc[2], c[0]), Math.max(acc[3], c[1])], [Infinity, Infinity, -Infinity, -Infinity]);
    map.fitBounds([[b[0], b[1]], [b[2], b[3]]], { padding: { top: 90, bottom: 120, left: 40, right: 40 }, duration: force ? 600 : 0 });
    fitted = true;
    if (!force) focusFromHash();
    if (on.sat) maybeLoadSat();
  }

  /** `#/karta?lat=…&lon=…&label=…` (from Varningar "Visa på kartan"): centre there and mark the point. */
  function focusFromHash() {
    const q = new URLSearchParams(location.hash.split("?")[1] || "");
    const lat = parseFloat(q.get("lat") ?? ""), lon = parseFloat(q.get("lon") ?? "");
    if (!Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180) return;
    const label = q.get("label") || "vald punkt";
    map.jumpTo({ center: [lon, lat], zoom: Math.max(map.getZoom(), 8) });
    const el = h("div", { class: "mk-focus", title: `${label}\n${fmtNum(lat, 4)}, ${fmtNum(lon, 4)}` }, h("i"), h("span", null, label));
    new ML.Marker({ element: el, anchor: "bottom" }).setLngLat([lon, lat]).addTo(map);
  }

  function paintLayer() {
    if (loaded) {
      const ok = layer?.available && layer.image_url && layer.coordinates?.length === 4;
      if (ok) map.getSource("img-layer").updateImage({ url: layer.image_url, coordinates: layer.coordinates });
      vis("layer-raster", Boolean(ok));
      setData("isobars", on.isobars && layer?.isobars ? layer.isobars : empty());
      setData("isotherms", layer?.isotherms || empty());
      for (const id of ["isobars-line", "isobars-label"]) vis(id, on.isobars);
      for (const mk of pcMarkers) mk.remove();
      pcMarkers = [];
      if (ML && on.isobars) for (const f of layer?.pressure_centres?.features || []) {
        const k = f.properties?.kind;
        const el = h("div", { class: `mk-pc ${k === "H" ? "hi" : "lo"}`, title: `${k === "H" ? "Högtryck" : "Lågtryck"} ${fmtNum(f.properties?.value, 0)} hPa` },
          h("b", null, k), h("span", null, fmtNum(f.properties?.value, 0)));
        pcMarkers.push(new ML.Marker({ element: el }).setLngLat(f.geometry.coordinates).addTo(map));
      }
    }
    paintLegend();
  }

  function paintStreams() {
    if (!loaded) return;
    const show = variable === "wind" && grid?.available;
    const lines = show ? streamlines(grid, tIdx) : [];
    const cols = layer?.variable === "wind" ? layer.legend?.colours : null;
    const vmax = layer?.legend?.vmax || 50;
    const col = (s) => (cols?.length ? cols[Math.min(cols.length - 1, Math.max(0, Math.floor((s / vmax) * cols.length)))] : "#E8EEF5");
    // Over the coloured wind raster the lines are drawn light so they stay readable.
    const lineCol = (s) => (on.isobars || layer?.available ? "#F4F7FB" : col(s));
    setData("streams", { type: "FeatureCollection", features: lines.map((l) => ({ type: "Feature", properties: { col: lineCol(l.spd) }, geometry: { type: "LineString", coordinates: l.coords } })) });
    setData("stream-heads", { type: "FeatureCollection", features: lines.map((l) => ({ type: "Feature", properties: { col: lineCol(l.spd), brg: l.brg }, geometry: { type: "Point", coordinates: l.end } })) });
  }

  function paintSat() {
    if (!loaded) return;
    const ok = on.sat && sat?.usable && sat.cloud_index?.length;
    if (ok) {
      const [la0, lo0, la1, lo1] = sat.bounds;
      const url = rasterUrl(sat.cloud_index, satColour);
      if (url) map.getSource("img-sat").updateImage({ url, coordinates: boundsCorners(la0, lo0, la1, lo1) });
    }
    vis("sat-raster", Boolean(ok));
  }

  function paintFires() {
    if (!loaded) return;
    setData("fires", on.fires && fires?.available ? { type: "FeatureCollection", features: fires.features || [] } : empty());
  }

  function firePopup(f, lngLat) {
    if (!f || !ML) return;
    const p = f.properties || {};
    const { tz } = vehicleTimezone();
    new ML.Popup({ closeButton: true, className: "map-popup", maxWidth: "260px" }).setLngLat(lngLat).setDOMContent(h("div", null,
      h("div", { class: "map-popup-head" }, h("b", null, "Värmekälla (FIRMS)"), h("span", { class: "dim" }, " · satellitdetektion")),
      kv([
        ["Detekterad", p.acquired_utc ? (tz ? `${fmtLocal(p.acquired_utc, tz)} lokal` : fmtUtc(p.acquired_utc)) : DASH],
        ["Effekt (FRP)", p.frp_mw === null || p.frp_mw === undefined ? DASH : `${fmtNum(p.frp_mw, 1)} MW`],
        ["Längs rutten", p.along_km === null || p.along_km === undefined ? DASH : `km ${fmtNum(p.along_km, 0)}`],
        ["Från rutten", p.offset_km === null || p.offset_km === undefined ? DASH : `${fmtNum(p.offset_km, 1)} km`],
        ["Säkerhet", p.confidence ?? DASH], ["Satellit", [p.satellite, p.instrument].filter(Boolean).join(" · ") || DASH],
      ], "map-kv"))).addTo(map);
  }

  /** Cold-front passage at each control stop: marker with P50 time and P10–P90 spread. No front line is drawn — the API gives none. */
  function frontRows() {
    return (fronts?.stops || []).filter((s) => !s.error && s.p50_utc && s.point);
  }

  function paintFronts() {
    for (const mk of frontMarkers) mk.remove();
    frontMarkers = [];
    if (!ML || !map || !on.front) return;
    const { tz } = vehicleTimezone();
    const tf = (t) => (tz ? fmtLocal(t, tz, { timeOnly: true }) : fmtUtc(t));
    for (const s of frontRows()) {
      const prob = s.probability === null || s.probability === undefined ? "" : `, ${fmtNum(s.probability * 100, 0)} %`;
      const spread = s.p10_utc && s.p90_utc ? ` (${tf(s.p10_utc)}–${tf(s.p90_utc)}${prob})` : prob ? ` (${prob.slice(2)})` : "";
      const el = h("div", { class: "mk-front", title: `Kallfrontspassage vid ${s.name}: prognos, inte observation` }, h("i", null, "▲"), h("span", null, `Kallfront ~${tf(s.p50_utc)}${spread}`));
      frontMarkers.push(new ML.Marker({ element: el, anchor: "right", offset: [-8, -14] }).setLngLat([s.point.longitude_deg, s.point.latitude_deg]).addTo(map));
    }
  }

  function legendRamp(lg) {
    if (!lg?.colours?.length) return h("i", { class: "ramp" });
    const bg = lg.colours.length === 1 ? `linear-gradient(90deg, rgba(255,255,255,0), ${lg.colours[0]})` : `linear-gradient(90deg, ${lg.colours.join(", ")})`;
    return h("i", { class: "ramp", style: `background:${bg}` });
  }

  function paintLegend() {
    const parts = [];
    const lg = layer?.available ? layer.legend : null;
    const V = VARIABLES.find((v) => v.id === variable);
    if (lg) parts.push(h("div", { class: "lg-row" }, h("span", null, V?.label || variable), legendRamp(lg), h("span", { class: "dim" }, `${fmtNum(lg.vmin, 0)}–${fmtNum(lg.vmax, 0)} ${unitText(lg.unit)}`)));
    else parts.push(h("div", { class: "lg-row" }, h("span", null, V?.label || variable), h("span", { class: "dim" }, layerLoading ? "hämtar…" : layerErr || DASH)));
    if (on.isobars && layer?.isobars?.features?.length) parts.push(h("div", { class: "lg-row" }, h("span", null, "Isobarer"), h("i", { class: "lg-line" }), h("span", { class: "dim" }, "2 hPa · H/L = hög/låg")));
    if (layer?.isotherms?.features?.length) parts.push(h("div", { class: "lg-row" }, h("span", null, "Isotermer"), h("i", { class: "lg-line dashed" }), h("span", { class: "dim" }, "5 °C")));
    if (variable === "wind") parts.push(h("div", { class: "lg-row" }, h("span", null, "Strömlinjer"), h("i", { class: "lg-line" }), h("span", { class: "dim" }, "längd ∝ vindfart")));
    if (on.sat) parts.push(h("div", { class: "lg-row" }, h("span", null, "Himawari"), h("i", { class: "ramp sat" }), h("span", { class: "dim" }, "klart–tjockt (senaste bild)")));
    if (on.fires) parts.push(h("div", { class: "lg-row" }, h("span", null, "Bränder"), h("i", { class: "ramp fire" }), h("span", { class: "dim" }, "FRP 0–100 MW")));
    parts.push(h("div", { class: "lg-foot dim" }, "Prognos, inte mätning"));
    replace(legend, ...parts);
  }

  function timeText(t) {
    if (!t) return DASH;
    const { tz } = vehicleTimezone();
    const main = tz ? `${fmtLocal(t, tz)} lokal` : fmtUtc(t);
    const lead = Math.round((Date.parse(t) - effectiveTimeMs()) / 3600000);
    const rel = lead === 0 ? "nu" : lead > 0 ? `+${lead} h` : `${lead} h`;
    return `${main} (${rel})`;
  }

  function paintTime() {
    const ts = grid?.available ? grid.valid_times_utc : [];
    const pos = Math.max(0, win.indexOf(tIdx));
    slider.max = String(Math.max(0, win.length - 1));
    slider.value = String(pos);
    slider.disabled = win.length < 2;
    playBtn.disabled = win.length < 2;
    const label = gridLoading ? "Hämtar prognos…" : ts.length ? timeText(ts[tIdx]) : gridErr ? "Ingen prognos" : DASH;
    const shown = MODELS.find((m) => m.id === shownModel)?.label || shownModel;
    replace(timeLabel, h("b", null, label), ts.length ? h("span", { class: "dim" }, ` · ${shown}${layerLoading ? " · ritar…" : ""}`) : null);
  }

  /** Event marks above the slider: control-stop ETAs, 17:00 stops, irradiance-drop alerts, front P50. */
  function paintMarks() {
    const ts = grid?.valid_times_utc || [];
    if (win.length < 2) { replace(marks); return; }
    const t0 = Date.parse(ts[win[0]]), t1 = Date.parse(ts[win[win.length - 1]]);
    const items = [];
    const add = (t, cls, title) => { if (t !== null && t >= t0 && t <= t1) items.push(h("i", { class: `mk ${cls}`, style: `left:${((t - t0) / (t1 - t0)) * 100}%`, title })); };
    const { tz } = vehicleTimezone();
    const tf = (t) => (tz ? `${fmtLocal(t, tz, { timeOnly: true })} lokal` : fmtUtc(t));
    for (const s of stopRows()) if (s.eta !== null) add(s.eta, "stop", `${s.name || "Kontrollstopp"} · ETA ${tf(s.eta)}`);
    if (tz) for (const t of localHourInstants(tz, DAILY_STOP_LOCAL_H, t0, t1)) add(t, "day", `Dagens stopp 17:00 lokal (${tz})`);
    const ad = res("alerts").data;
    const alerts = Array.isArray(ad) ? ad : ad?.alerts || ad?.items || [];
    for (const a of alerts) if (a.category === "irradiance_drop") add(toMs(a.valid_window?.start_utc), "cloud", `${a.headline || "Molnvarning"} · ${tf(toMs(a.valid_window?.start_utc))}`);
    if (on.front) for (const s of frontRows()) add(toMs(s.p50_utc), "front", `Kallfront vid ${s.name} ~${tf(toMs(s.p50_utc))}`);
    replace(marks, ...items);
  }

  function setTime(i) {
    if (!win.length) return;
    tIdx = i;
    paintTime(); paintStreams(); paintMeteoCursor();
    loadLayer(150);
  }

  function setPlaying(go) {
    playing = go && win.length > 1;
    clearInterval(playTimer); playTimer = null;
    if (playing) playTimer = setInterval(() => {
      if (layerLoading) return; // wait for the frame before advancing
      const pos = win.indexOf(tIdx);
      setTime(win[(pos + 1) % win.length]);
    }, PLAY_MS);
    playBtn.textContent = playing ? "❚❚" : "▶";
    playBtn.setAttribute("aria-label", playing ? "Pausa" : "Spela upp");
  }

  /* ---- point probe */
  function paintProbe(pt, ll) {
    if (!grid?.available) { probe.hidden = true; return; }
    const v = (n) => sampleGrid(grid, n, tIdx, ll.lat, ll.lng);
    const cc = v("cloud_cover"), ghi = v("ghi"), ws = v("wind_speed_kmh"), wd = v("wind_direction_deg"), tc = v("temperature_c"), p = v("pressure_msl_hpa");
    if ([cc, ghi, ws, tc, p].every((x) => x === null)) { probe.hidden = true; return; }
    const f = (x, d) => (x === null ? DASH : fmtNum(x, d));
    replace(probe,
      h("div", { class: "pr-row" }, h("span", null, "Moln"), h("b", null, `${f(cc, 0)} %`)),
      h("div", { class: "pr-row" }, h("span", null, "GHI"), h("b", null, `${f(ghi, 0)} W/m²`)),
      h("div", { class: "pr-row" }, h("span", null, "Vind"), h("b", null, `${f(ws, 0)} km/h${ws !== null && wd !== null ? " från " + compass(wd) : ""}`)),
      h("div", { class: "pr-row" }, h("span", null, "Temp"), h("b", null, `${f(tc, 0)} °C`)),
      h("div", { class: "pr-row" }, h("span", null, "Tryck"), h("b", null, `${f(p, 0)} hPa`)));
    probe.hidden = false;
    const W = mapDiv.clientWidth;
    probe.style.left = `${pt.x + 14 + 170 > W ? pt.x - 184 : pt.x + 14}px`;
    probe.style.top = `${pt.y + 14}px`;
  }

  /* ---- right panel */
  function paintMeteo() {
    const p = activePoint();
    const sig = `${p ? p.lat.toFixed(3) + "," + p.lon.toFixed(3) : "none"}|${grid?.provenance?.init_time_utc}|${shownModel}|${Math.floor(effectiveTimeMs() / 600000)}`;
    if (sig === meteoSig) return;
    meteoSig = sig;
    for (const c of charts) c.destroy();
    charts = [];
    if (!p) { replace(meteo, stateBox("", "Position okänd", "Ingen fix från API:t — inget meteogram beräknas för en gissad plats.")); return; }
    if (!grid?.available) { replace(meteo, stateBox("", "Ingen prognos", gridLoading ? "Hämtar…" : gridErr || DASH)); return; }
    const now = effectiveTimeMs(), stepMs = (grid.provenance?.temporal_step_h || 1) * 3600000;
    const idx = grid.valid_times_utc.map((t, i) => [Date.parse(t), i]).filter(([t]) => t >= now - stepMs && t <= now + METEO_H * 3600000);
    if (!idx.length) { replace(meteo, stateBox("", "Utanför prognosen", "Prognosen täcker inte de närmaste 12 timmarna.")); return; }
    const x = idx.map(([t]) => t / 1000);
    const at = (n) => idx.map(([, i]) => sampleGrid(grid, n, i, p.lat, p.lon));
    const { tz } = vehicleTimezone();
    const c1 = h("div", { class: "map-chart" }), c2 = h("div", { class: "map-chart" });
    replace(meteo, c1, c2, h("p", { class: "dim small" }, `${MODELS.find((m) => m.id === shownModel)?.label || shownModel}-prognos vid bilens fix. GHI är modellerad, inte uppmätt.`));
    const empty = "Inga värden vid bilen (utanför rutnätet).";
    charts.push(makeChart(c1, { x, tz, height: 130, yLabel: "W/m²", y2Label: "%", emptyText: empty, series: [
      { label: "GHI", unit: "W/m²", color: "#F5B841", kind: "fcst", values: at("ghi"), digits: 0 },
      { label: "Moln", unit: "%", color: "#E8EEF5", kind: "fcst", values: at("cloud_cover"), digits: 0, scale: "y2" }] }));
    charts.push(makeChart(c2, { x, tz, height: 130, yLabel: "°C", y2Label: "km/h", emptyText: empty, series: [
      { label: "Temp", unit: "°C", color: "#F2A65A", kind: "fcst", values: at("temperature_c"), digits: 1 },
      { label: "Vind", unit: "km/h", color: "#3BA99C", kind: "fcst", values: at("wind_speed_kmh"), digits: 0, scale: "y2" }] }));
  }

  function paintMeteoCursor() { /* charts show the full 12 h; the map time is in the time bar */ }

  function paintAlong() {
    const rows = stopRows();
    if (!rows.length) { replace(along, h("p", { class: "dim" }, "Inga kontrollstopp i ruttens GeoJSON.")); return; }
    const { tz } = vehicleTimezone();
    const traj = res("trajectory");
    const cls = { Passerad: "mute", Nästa: "info", Kommande: "forecast" };
    replace(along,
      h("table", { class: "map-along-t" },
        h("thead", null, h("tr", null, h("th", null, "ETA"), h("th", null, "Plats"), h("th", { class: "num" }, "km"), h("th", null, "Status"))),
        h("tbody", null, ...rows.map((s) => h("tr", { class: s.passed ? "passed" : "" },
          h("td", { class: "mono" }, s.eta === null ? DASH : tz ? fmtLocal(s.eta, tz, { timeOnly: true }) : fmtUtc(s.eta)),
          h("td", null, s.name || "Kontrollstopp"),
          h("td", { class: "num mono" }, Number.isFinite(s.cumulative_distance_m) ? fmtDistanceKm(s.cumulative_distance_m, 0).replace(/\s*km$/, "") : DASH),
          h("td", null, chip(s.status, cls[s.status])))))),
      h("p", { class: "dim small" }, routeProgress().m === null
        ? "Ruttposition okänd — status och ETA kan inte beräknas."
        : traj.data ? `ETA från planerad trajektoria${tz ? ", lokal tid" : ", UTC"}.` : `ETA saknas: ${traj.error?.message || traj.blocked || "trajektorian inte laddad"}.`));
  }

  function paintDetails() {
    const p = grid?.provenance;
    const kids = [h("h4", null, "Prognosrutnät")];
    if (p) {
      kids.push(kv([
        ["Leverantör", p.provider || DASH], ["Dataset", p.dataset || DASH], ["Modell", `${p.model_name || DASH}${p.model_version ? " · " + p.model_version : ""}`],
        ["Typ", p.kind || DASH], ["Körning", p.init_time_utc ? fmtUtc(p.init_time_utc) : "okänd"], ["Hämtad", p.retrieved_at_utc ? fmtUtc(p.retrieved_at_utc) : DASH],
        ["Rutnät", `${p.grid_step_deg}° · ${grid.lats.length}×${grid.lons.length} noder`], ["Tidssteg", p.temporal_step_h ? `${p.temporal_step_h} h` : DASH],
        ["Licens", p.license || DASH],
      ], "map-kv"));
      if (p.notes?.length) kids.push(h("ul", { class: "map-notes" }, ...p.notes.map((n) => h("li", null, n))));
    } else kids.push(h("p", { class: "dim" }, gridErr || "Ingen prognos laddad."));
    const lp = layer?.provenance;
    kids.push(h("h4", null, "Kartlager"));
    kids.push(layer ? kv([["Variabel", layer.variable || variable], ["Giltig", layer.valid_time_utc ? fmtUtc(layer.valid_time_utc) : DASH], ["Typ", lp?.kind || DASH],
      ["Källa", lp ? `${lp.provider || ""} ${lp.model_name || ""}`.trim() || DASH : DASH]], "map-kv") : h("p", { class: "dim" }, layerErr || DASH));
    if (lp?.notes?.length) kids.push(h("ul", { class: "map-notes" }, ...lp.notes.map((n) => h("li", null, n))));
    kids.push(h("h4", null, "Himawari-9"));
    if (!on.sat) kids.push(h("p", { class: "dim" }, "Lagret är av."));
    else if (satLoading) kids.push(h("p", { class: "dim" }, "Hämtar senaste bilden…"));
    else if (satErr) kids.push(h("p", { class: "warn-text" }, satErr));
    if (on.sat && sat) {
      kids.push(kv([["Satellit", `${sat.satellite} · ${sat.band}`], ["Bild", fmtUtc(sat.slot_time_utc)], ["Ålder", `${Math.round(sat.image_age_s / 60)} min`],
        ["Centrerad på", sat._at], ["Typ", "satellithärledning (molnindex), inte mätning"], ["Attribution", sat.attribution || DASH]], "map-kv"));
      if (!sat.usable) kids.push(h("p", { class: "warn-text" }, `Inte användbar: ${sat.unusable_reason || "okänd orsak"}`));
      kids.push(h("p", { class: "dim" }, "Visar alltid senaste bilden, oberoende av tidsreglaget."));
    }
    kids.push(h("h4", null, "Bränder (FIRMS)"));
    if (!on.fires) kids.push(h("p", { class: "dim" }, "Lagret är av."));
    else if (firesErr) kids.push(h("p", { class: "warn-text" }, firesErr));
    else if (fires) kids.push(kv([["Konfigurerat", fires.configured ? "ja" : `nej (saknar ${(fires.missing_settings || []).join(", ")})`], ["Detektioner", String(fires.features?.length ?? 0)],
      ["Buffert", fires.buffer_km ? `${fires.buffer_km} km från rutten` : DASH], ["Meddelande", fires.message || DASH]], "map-kv"));
    kids.push(h("h4", null, "Kallfront"));
    if (!on.front) kids.push(h("p", { class: "dim" }, "Lagret är av."));
    else if (frontsLoading) kids.push(h("p", { class: "dim" }, "Beräknar passage vid kontrollstoppen…"));
    else if (frontsErr) kids.push(h("p", { class: "warn-text" }, frontsErr));
    else if (fronts) kids.push(h("p", { class: "dim" }, `${frontRows().length} av ${fronts.stops?.length ?? 0} stopp har en prognostiserad passage inom ${WINDOW_H} h. Ingen frontlinje ritas — bara passagetid per stopp.`));
    kids.push(h("h4", null, "Bakgrundskarta"), h("p", { class: "dim" }, styleFallback ? "Ej tillgänglig — mörk bakgrund utan geografi." : cfg.map.providerName || DASH));
    replace(detBox, details(null, ...kids));
  }

  paintAll();

  return {
    update() {
      loadRoutes(); loadRouteGeojson(); loadTrajectory(); loadAlerts();
      loadGrid();
      if (on.sat) maybeLoadSat();
      if (on.fires) loadFires();
      if (on.front) loadFronts();
      const sig = signature(KEYS, model);
      if (sig === lastSig) return;
      lastSig = sig;
      if (grid?.available) { const keep = grid.valid_times_utc[tIdx]; buildWindow(); tIdx = pickTime(keep); }
      paintRoute(); paintTime(); paintMarks(); paintAlong(); paintMeteo();
    },
    destroy() {
      destroyed = true; clearTimeout(styleTimer); clearTimeout(layerTimer); clearInterval(playTimer); cancelAnimationFrame(probeRaf);
      for (const c of charts) c.destroy();
      resizeObs?.disconnect(); if (map) map.remove();
    },
  };
}
