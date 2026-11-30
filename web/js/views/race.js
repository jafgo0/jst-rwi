/**
 * Race - the one-screen landing view for race day.
 * Headline sentence, four KPIs, Darwin -> Adelaide progress strip, the next
 * 3 h in 15-min columns, the next control stop and a mini cloud map around the
 * car. ML-01 (irradiance) and Airmar (wind) have no data source yet and say so;
 * nothing measured is ever filled in from a model.
 * @module views/race
 */
import { h, replace } from "../dom.js";
import { api } from "../api.js";
import { darkMapStyleUrl } from "../settings.js";
import { DASH, fmtNum, fmtUtc, fmtLocal, fmtEnergyWh, toMs, provenanceTitle } from "../format.js";
import { panel, kindChip, modeChip, chip, severityChip, positionUnknown, stateBox, details } from "../ui.js";
import {
  res, load, activeState, activePoint, effectiveTimeMs, isTimeFrozen, isSimulation, vehicleTimezone, displayRoute, signature, session, controlStops,
} from "../store.js";
import { loadRouteGeojson, loadProgress, loadEnergy, loadAlerts, loadTrajectory, loadRaceAhead, loadRaceBand, startDistance } from "../loaders.js";

const KEYS = ["state", "routes", "routeGeojson", "progress", "energy", "alerts", "trajectory", "routeWeather", "raceAhead", "raceCloud", "raceBand"];
const STOP_HOUR = 17; // BWSC daily driving ends 17:00 local (docs/research)
const BLANK_PNG = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";

export function create(root) {
  const body = h("div", { class: "race" });
  root.append(body);
  const mini = miniMap();
  let lastSig = "";
  const clock = setInterval(() => paint(body), 1000);
  return {
    update() {
      loadRouteGeojson(); loadProgress(); loadEnergy(); loadAlerts(); loadTrajectory(); loadRaceAhead(); loadRaceCloud();
      // Minute bucket: time-derived text (minutes to 17:00, alert ages) refreshes once a minute,
      // not on every poll (store.stableView keeps poll noise out of the signature).
      const sig = signature(KEYS, `${session.startDistanceKm}|${session.speedKmh}|${Math.floor(effectiveTimeMs() / 60e3)}`);
      if (sig !== lastSig) { lastSig = sig; replace(body, layout(mini)); paint(body); }
      mini.sync();
    },
    destroy() { clearInterval(clock); mini.destroy(); },
  };
}

function layout(mini) {
  return [
    headline(),
    h("div", { class: "race-kpis" }, ghiKpi(), powerKpi(), windKpi(), energyKpi()),
    progressStrip(),
    h("div", { class: "race-main" }, aheadPanel(), h("div", { class: "race-side" }, stopPanel(), mapPanel(mini))),
  ];
}

/* ---------------------------------------------------------------- helpers */

const nodata = (why) => h("span", { class: "race-na" }, "ingen data", h("small", null, " — " + why));
const vnum = (m) => (m && m.value !== null && m.value !== undefined && Number.isFinite(m.value) ? m.value : null);
const fmtClock = (ms, tz) => (tz ? fmtLocal(ms, tz, { timeOnly: true }) : fmtUtc(ms).slice(11, 16) + "Z");
const kw = (w) => (w === null || w === undefined || !Number.isFinite(w) ? DASH : fmtNum(w / 1000, 2));

function kpi(label, kind, main, sub, title) {
  return h("div", { class: "race-kpi", title: title || "" },
    h("div", { class: "race-l" }, label, kind ? [" ", kindChip(kind, { short: true })] : null),
    h("div", { class: "race-kv" }, main), sub ? h("div", { class: "race-sub" }, sub) : null);
}
const big = (v, unit) => h("span", { class: "race-big" }, v, unit ? h("small", null, " " + unit) : null);

/** Minutes from the effective time to 17:00 local at the vehicle, or null without a timezone. */
function minutesToStop(tz) {
  if (!tz) return null;
  const parts = new Intl.DateTimeFormat("en-GB", { timeZone: tz, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(new Date(effectiveTimeMs()));
  const hh = Number(parts.find((p) => p.type === "hour").value), mm = Number(parts.find((p) => p.type === "minute").value);
  return STOP_HOUR * 60 - (hh * 60 + mm);
}

/** The modelled power point nearest `ms` (within `tolMs`), or null. */
function powerAt(series, ms, tolMs) {
  let best = null, bd = Infinity;
  for (const p of series || []) { const d = Math.abs(toMs(p.time_utc) - ms); if (d < bd) { bd = d; best = p; } }
  return best && bd <= tolMs ? best : null;
}

const BAND_TOL_MS = 7.5 * 60e3; // half the 15-min step: the band was fetched for these points, maybe minutes earlier

/** Ensemble P10/P90 net-power band nearest `ms` (ADR 0018), or null when none was fetched. */
function bandAt(ms) {
  let best = null, bd = Infinity;
  for (const b of res("raceBand").data?.powerBands || []) { const d = Math.abs(toMs(b.valid_time_utc) - ms); if (d < bd) { bd = d; best = b; } }
  return best && bd <= BAND_TOL_MS ? best : null;
}
const bandText = (b) => `${kw(b.p10)}–${kw(b.p90)}`;

/** True along-track headwind (m/s, + = head) from a route sample: apparent airspeed minus ground speed. */
function sampleHeadwind(s) {
  const a = s?.relative_wind?.headwind_mps, v = s?.trajectory_point?.speed_mps;
  return Number.isFinite(a) && Number.isFinite(v) ? a - v : null;
}
const headText = (w) => (w === null ? DASH : Math.abs(w) < 0.05 ? "0,0" : fmtNum(Math.abs(w), 1));
const headWord = (w) => (w === null || Math.abs(w) < 0.05 ? "" : w > 0 ? "motvind" : "medvind");

function aheadRows() {
  const d = res("raceAhead").data;
  const samples = d?.samples || [];
  const power = d?.power || [];
  return samples.map((s) => {
    const eta = toMs(s.trajectory_point?.eta_utc);
    return { s, eta, km: s.trajectory_point.distance_m / 1000, p: powerAt(power, eta, 60e3), band: bandAt(eta), cloud: vnum(s.values?.cloud_cover), head: sampleHeadwind(s) };
  }).filter((r) => Number.isFinite(r.eta));
}

function paint(root) {
  const t = effectiveTimeMs();
  const { tz } = vehicleTimezone();
  const l = root.querySelector('[data-clock="local"]'), u = root.querySelector('[data-clock="utc"]'), s = root.querySelector('[data-clock="stop"]');
  if (l) l.textContent = tz ? fmtLocal(t, tz, { timeOnly: true, seconds: true }) : DASH;
  if (u) u.textContent = fmtUtc(t, { seconds: true }).slice(11, -1) + " UTC";
  if (s) {
    const m = minutesToStop(tz);
    s.textContent = m === null ? "" : m <= 0 ? "efter 17:00" : `${Math.floor(m / 60)} h ${String(m % 60).padStart(2, "0")} min till 17:00`;
  }
}

/* --------------------------------------------------------------- headline */

function headline() {
  const st = activeState();
  const { tz, source } = vehicleTimezone();
  const clocks = h("div", { class: "race-clocks" },
    h("div", { class: "race-clock", dataset: { clock: "local" }, title: tz ? `${tz} (${source})` : "ingen tidszon utan position" }, DASH),
    h("div", { class: "race-sub", dataset: { clock: "utc" } }, DASH),
    h("div", { class: "race-sub", dataset: { clock: "stop" } }, ""));
  const chips = h("div", { class: "race-row" }, st ? modeChip(st.mode) : null, isSimulation() ? chip("SIMULERING", "warn") : null,
    isTimeFrozen() ? chip("FRYST TID", "warn", "Vald tid, inte nu") : null);
  return h("div", { class: "race-head" }, h("div", { class: "race-headline" }, chips, sentence()), clocks);
}

/** The single most important change ahead: the worst urgent alert, else the largest modelled power change. */
function sentence() {
  const alerts = (res("alerts").data || []).filter((a) => a.severity === "critical" || a.severity === "warning")
    .sort((a, b) => (a.severity === "critical" ? 0 : 1) - (b.severity === "critical" ? 0 : 1));
  if (alerts.length) {
    const a = alerts[0];
    return h("div", { class: "race-sentence", title: provenanceTitle(a.provenance) }, severityChip(a.severity), " ", a.headline,
      a.recommended_action ? h("div", { class: "race-sub" }, a.recommended_action) : null,
      alerts.length > 1 ? h("div", { class: "race-sub" }, h("a", { href: "#/varningar" }, `${alerts.length - 1} varning(ar) till`)) : null);
  }
  const ra = res("raceAhead");
  const rows = aheadRows().filter((r) => r.p);
  if (rows.length < 2) {
    const why = ra.status === "blocked" ? "ange startavstånd eller position — rutten kan inte följas utan position"
      : ra.error?.message || (ra.status === "loading" ? "laddar ruttprognos…" : "ingen modellerad effekt längs rutten");
    return h("div", { class: "race-sentence dim" }, "Ingen förändring att beskriva: ", why, ".");
  }
  const r0 = rows[0];
  let best = rows[1];
  for (const r of rows.slice(1)) if (Math.abs(r.p.net_power_w - r0.p.net_power_w) > Math.abs(best.p.net_power_w - r0.p.net_power_w)) best = r;
  const dw = best.p.net_power_w - r0.p.net_power_w;
  const mins = Math.round((best.eta - r0.eta) / 60e3);
  const cloud = r0.cloud !== null && best.cloud !== null ? `, molnighet ${fmtNum(r0.cloud, 0)} → ${fmtNum(best.cloud, 0)} %` : "";
  const text = dw === 0
    ? `Modellerad effekt oförändrad ${kw(r0.p.net_power_w)} kW de närmaste ${Math.round((rows[rows.length - 1].eta - r0.eta) / 3600e3)} h${cloud}.`
    : `Effekten ${dw < 0 ? "faller" : "stiger"} från ${kw(r0.p.net_power_w)} till ${kw(best.p.net_power_w)} kW om ${mins} min (km ${fmtNum(best.km, 0)})${cloud}.`;
  return h("div", { class: "race-sentence" }, kindChip("physical_model", { short: true }), " ", text,
    h("div", { class: "race-sub" }, `Prognos och modell vid antagen fart ${session.speedKmh} km/h, inte mätning.`));
}

/* ------------------------------------------------------------------- KPIs */

function ghiKpi() {
  return kpi("Instrålning uppmätt (GHI)", null, nodata("ML-01 ej ansluten"), "Ingen modell visas i stället för mätning.");
}

function powerKpi() {
  const rows = aheadRows();
  let now = null, later = null, src = "", band = null;
  if (rows.length) {
    band = rows[0].band;
    const t0 = rows[0].eta;
    now = rows[0].p; later = powerAt(rows.map((r) => r.p).filter(Boolean), t0 + 3600e3, 10 * 60e3);
    src = "längs rutten vid antagen fart";
  }
  if (!now) {
    const en = res("energy").data?.power;
    const t = effectiveTimeMs();
    now = powerAt(en, t, 5400e3); later = powerAt(en, t + 3600e3, 5400e3);
    src = now ? "stillastående vid bilen (ingen ruttprognos)" : "";
  }
  if (!now) {
    const why = !activePoint() && startDistance().m === null ? "position okänd" : res("raceAhead").error?.message || res("energy").error?.message || "ingen effektprognos";
    return kpi("Effekt panel", "physical_model", nodata(why));
  }
  return kpi("Effekt panel", "physical_model",
    h("span", null, big(kw(now.net_power_w), "kW"),
      h("span", { class: "race-then" }, " → om 1 h ", later ? h("b", null, kw(later.net_power_w), " kW") : DASH)),
    band ? h("span", null, `${src} · P10–P90 `, h("b", null, bandText(band), " kW"), " (ensemble-GHI, ej kalibrerat)")
      : `${src} · osäkerhetsband ej hämtat (Nästa 3 h)`,
    provenanceTitle(now.provenance));
}

function windKpi() {
  const s0 = res("raceAhead").data?.samples?.[0];
  const w = sampleHeadwind(s0);
  const fc = w === null ? "prognos saknas (kräver ruttprognos)"
    : h("span", null, "Prognos: ", h("b", null, headText(w), " m/s"), " ", headWord(w), ` (km ${fmtNum(s0.trajectory_point.distance_m / 1000, 0)})`);
  return kpi("Motvind uppmätt", null, nodata("Airmar ej ansluten"), fc,
    s0?.values?.wind_speed_10m ? provenanceTitle(s0.values.wind_speed_10m.provenance) : "");
}

function energyKpi() {
  const { tz } = vehicleTimezone();
  if (!activePoint()) return kpi("Energi till 17:00", "physical_model", nodata("position okänd"));
  const m = minutesToStop(tz);
  if (m === null) return kpi("Energi till 17:00", "physical_model", nodata("ingen tidszon"));
  if (m <= 0) return kpi("Energi till 17:00", "physical_model", big("0", "Wh"), "Efter 17:00 lokal tid.");
  const en = res("energy");
  const pts = (en.data?.power || []).map((p) => ({ t: toMs(p.time_utc), w: p.net_power_w })).filter((p) => Number.isFinite(p.t) && Number.isFinite(p.w)).sort((a, b) => a.t - b.t);
  if (pts.length < 2) return kpi("Energi till 17:00", "physical_model", nodata(en.error?.message || en.blockedReason || "ingen effektserie"));
  const t0 = effectiveTimeMs();
  const t1 = t0 - (t0 % 60000) + m * 60000;
  const at = (t) => { for (let i = 1; i < pts.length; i++) if (pts[i].t >= t) { const a = pts[i - 1], b = pts[i]; return a.w + ((b.w - a.w) * (t - a.t)) / (b.t - a.t); } return null; };
  const lo = Math.max(t0, pts[0].t), hi = Math.min(t1, pts[pts.length - 1].t);
  if (hi <= lo) return kpi("Energi till 17:00", "physical_model", nodata("effektserien täcker inte tiden fram till 17:00"));
  const xs = [lo, ...pts.map((p) => p.t).filter((t) => t > lo && t < hi), hi];
  let wh = 0;
  for (let i = 1; i < xs.length; i++) wh += ((at(xs[i - 1]) + at(xs[i])) / 2) * ((xs[i] - xs[i - 1]) / 3600e3);
  const e = fmtEnergyWh(wh);
  const partial = hi < t1 ? ` · serien slutar ${fmtClock(hi, tz)}, resten saknas` : "";
  return kpi("Energi till 17:00", "physical_model", big(e.text, e.unit), `Stillastående vid bilen, nettoeffekt integrerad${partial}`,
    provenanceTitle(en.data.power[0]?.provenance));
}

/* --------------------------------------------------------- progress strip */

function progressStrip() {
  const dr = displayRoute();
  const total = dr?.info?.total_distance_m;
  if (!Number.isFinite(total) || total <= 0) return panel("Darwin → Adelaide", stateBox("unknown", "Ingen rutt", "GET /api/route gav ingen ruttlängd."));
  const stops = [...controlStops().stops].sort((a, b) => a.cumulative_distance_m - b.cumulative_distance_m);
  const sd = startDistance();
  const pct = (m) => `${Math.max(0, Math.min(100, (m / total) * 100))}%`;
  const bar = h("div", { class: "race-strip" },
    sd.m !== null ? h("div", { class: "race-strip-done", style: { width: pct(sd.m) } }) : null,
    stops.map((s, i) => h("div", { class: `race-stop${i % 2 ? " lo" : ""}${sd.m !== null && s.cumulative_distance_m <= sd.m ? " passed" : ""}`, style: { left: pct(s.cumulative_distance_m) }, title: `${s.name || "Namnlöst stopp"} · km ${fmtNum(s.cumulative_distance_m / 1000, 0)}` },
      h("i"), h("span", null, s.name || "?"))),
    sd.m !== null ? h("div", { class: "race-car", style: { left: pct(sd.m) }, title: `km ${fmtNum(sd.m / 1000, 1)} (${sd.source === "operator" ? "angivet av operatör" : "från position"})` }) : null);
  const right = sd.m === null ? chip("position okänd", "warn") : h("span", { class: "num" }, `${fmtNum(sd.m / 1000, 0)} / ${fmtNum(total / 1000, 0)} km`,
    sd.source === "operator" ? h("span", { class: "dim" }, " · angivet av operatör") : null);
  return panel("Darwin → Adelaide", bar, { right, cls: "race-strip-panel",
    footer: stops.length ? null : h("footer", { class: "prov" }, "Inga kontrollstopp i ruttdata.") });
}

/* --------------------------------------------------------------- 15 min */

function aheadPanel() {
  const ra = res("raceAhead");
  const rows = aheadRows().slice(0, 13);
  const { tz } = vehicleTimezone();
  if (!rows.length) {
    const why = ra.status === "blocked" ? "Ruttposition okänd och inget startavstånd angivet. Ange startavstånd under Operatör."
      : ra.error?.message || (ra.status === "loading" ? "laddar…" : "inga punkter");
    return panel("Nästa 3 h · 15 min", stateBox("unknown", "Ingen ruttprognos", why));
  }
  const line = (label, unit, cell) => h("tr", null, h("th", null, label, unit ? h("small", null, " " + unit) : null), rows.map((r) => h("td", { class: "num" }, cell(r))));
  const table = h("table", { class: "t race-t" }, h("tbody", null,
    line("ETA", tz ? "lokal" : "UTC", (r) => fmtClock(r.eta, tz)),
    line("Rutt", "km", (r) => fmtNum(r.km, 0)),
    line("Effekt", "kW", (r) => (r.p ? kw(r.p.net_power_w) : DASH)),
    rows.some((r) => r.band) ? line("P10–P90", "kW", (r) => (r.band ? bandText(r.band) : DASH)) : null,
    line("Moln", "%", (r) => (r.cloud === null ? DASH : fmtNum(r.cloud, 0))),
    line("Motvind", "m/s", (r) => (r.head === null ? DASH : (r.head < -0.05 ? "−" : "") + headText(r.head)))));
  const d = ra.data;
  const prov = d?.samples?.[0]?.values?.cloud_cover?.provenance;
  return panel("Nästa 3 h · 15 min", [table,
    details(`${d?.provider || ""}${d?.model_name ? " / " + d.model_name : ""} · antagen fart ${session.speedKmh} km/h`,
      h("ul", { class: "prov-lines" },
        h("li", null, "Effekt: pvlib-modell på prognosväder (net_power_w), inte mätt."),
        h("li", null, "P10–P90: ECMWF IFS-ensemblens GHI genom samma pvlib-kedja; temperatur och vind hålls fasta. Rå medlemsspridning, ej kalibrerad. Linjen kan ligga utanför bandet (olika körningar). ADR 0018."),
        ...(res("raceBand").data?.powerBandNotes || []).map((n) => h("li", null, n)),
        h("li", null, "Moln och vind: närmaste prognossteg till ankomsttiden, inte interpolerat."),
        h("li", null, "Motvind = sann vind längs färdriktningen (positiv mot, negativ med)."),
        prov ? h("li", null, provenanceTitle(prov)) : null,
        ...(d?.notes || []).map((n) => h("li", null, n)), ...(d?.powerNotes || []).map((n) => h("li", null, n))))], {
    right: h("span", { class: "race-row" }, bandButton(), kindChip("forecast", { short: true })), cls: "race-ahead",
  });
}

/** Operator-triggered band fetch; the label says what it costs and how old the band is. */
function bandButton() {
  const r = res("raceBand");
  const { tz } = vehicleTimezone();
  const busy = r.status === "loading";
  const label = busy ? "Hämtar band…" : r.loadedAt ? `Uppdatera P10/P90 (hämtat ${fmtClock(r.loadedAt, tz)})` : "Hämta P10/P90";
  const why = r.status === "error" ? ` · fel: ${r.error?.message}` : r.status === "blocked" ? ` · ${r.blockedReason}` : "";
  // The view still rebuilds on data changes and once a minute, which can swap this node
  // between mousedown and mouseup so no click fires. Act on pointerdown for mouse/touch;
  // keep click for keyboard activation (detail === 0).
  return h("button", { class: "btn sm", disabled: busy, type: "button",
    onpointerdown: (e) => { if (e.button === 0) loadRaceBand(); },
    onclick: (e) => { if (e.detail === 0) loadRaceBand(); },
    title: `Upp till 4 ensembleanrop mot Open-Meteo (delad dygnskvot)${why}` }, label, why ? " ⚠" : null);
}

/* ------------------------------------------------------------- next stop */

function stopPanel() {
  const title = "Nästa kontrollstopp";
  const stops = [...controlStops().stops].sort((a, b) => a.cumulative_distance_m - b.cumulative_distance_m);
  if (!stops.length) return panel(title, stateBox("unknown", "Inga kontrollstopp i ruttdata", ""));
  const prog = startDistance().m;
  if (prog === null) return panel(title, stateBox("unknown", "Ruttposition okänd", "Avstånd och ETA kräver position eller startavstånd."));
  const next = stops.find((c) => c.cumulative_distance_m > prog);
  if (!next) return panel(title, stateBox("", "Inga fler kontrollstopp", ""));
  const { tz } = vehicleTimezone();
  const samples = [...(res("raceAhead").data?.samples || []), ...(res("routeWeather").data?.samples || [])];
  const pts = [...samples.map((s) => s.trajectory_point), ...(res("trajectory").data?.points || [])].filter((p) => p && Number.isFinite(p.distance_m));
  pts.sort((a, b) => a.distance_m - b.distance_m);
  const i = pts.findIndex((p) => p.distance_m >= next.cumulative_distance_m);
  let eta = null;
  if (i > 0) {
    const a = pts[i - 1], b = pts[i], ta = toMs(a.eta_utc), tb = toMs(b.eta_utc);
    eta = b.distance_m === a.distance_m ? tb : ta + ((tb - ta) * (next.cumulative_distance_m - a.distance_m)) / (b.distance_m - a.distance_m);
  } else if (i === 0) eta = toMs(pts[0].eta_utc);
  let ws = null, gap = Infinity;
  for (const s of samples) { const g = Math.abs(s.trajectory_point.distance_m - next.cumulative_distance_m); if (g < gap) { gap = g; ws = s; } }
  const v = ws?.values || {};
  const wx = ws ? h("div", { class: "race-wx" },
    h("div", null, h("span", { class: "race-l" }, "Moln"), " ", vnum(v.cloud_cover) === null ? DASH : fmtNum(vnum(v.cloud_cover), 0) + " %"),
    h("div", null, h("span", { class: "race-l" }, "GHI"), " ", vnum(v.ghi) === null ? DASH : fmtNum(vnum(v.ghi), 0) + " W/m²"),
    h("div", null, h("span", { class: "race-l" }, "Temp"), " ", vnum(v.temperature_2m) === null ? DASH : fmtNum(vnum(v.temperature_2m), 0) + " °C"),
    h("div", null, h("span", { class: "race-l" }, "Motvind"), " ", sampleHeadwind(ws) === null ? DASH : `${headText(sampleHeadwind(ws))} m/s ${headWord(sampleHeadwind(ws))}`))
    : h("div", { class: "race-sub" }, "Väder vid ankomst: ingen ruttprognos når stoppet.");
  return panel(title, [
    h("div", { class: "race-name" }, next.name || "Namnlöst stopp",
      h("span", { class: "dim" }, ` · ${fmtNum((next.cumulative_distance_m - prog) / 1000, 0)} km kvar`)),
    h("div", { class: "race-sub" }, eta !== null ? h("span", null, "ETA ", h("b", { class: "num" }, fmtClock(eta, tz)), ` vid ${session.speedKmh} km/h (antagen)`) : "ETA bortom prognosfönstret",
      next.mandatory_dwell_s ? ` · stopp ${Math.round(next.mandatory_dwell_s / 60)} min` : ""),
    wx,
    ws ? h("div", { class: "race-sub faint" }, `Prognos vid km ${fmtNum(ws.trajectory_point.distance_m / 1000, 0)} (närmaste punkt), inte mätning.`) : null,
  ], { right: ws ? kindChip("forecast", { short: true }) : null });
}

/* ------------------------------------------------------------ mini map */

/** Fetch the cloud layer at the grid time nearest the effective time; AIFS first, IFS if AIFS has no grid. */
function loadRaceCloud() {
  const dr = displayRoute();
  const t = effectiveTimeMs();
  const pk = `${dr?.id || ""}|${Math.round(t / 1800e3)}`;
  const one = async (model) => {
    const base = { model, variable: "cloud", routeId: dr?.id };
    let L = await api.mapLayer(base);
    const times = L?.available ? L.valid_times_utc || [] : [];
    if (times.length) {
      let best = times[0];
      for (const v of times) if (Math.abs(toMs(v) - t) < Math.abs(toMs(best) - t)) best = v;
      if (toMs(best) !== toMs(L.valid_time_utc)) L = await api.mapLayer({ ...base, validTime: best });
    }
    return L;
  };
  return load("raceCloud", { endpoint: "GET /api/map/layer?variable=cloud", paramsKey: pk, ttlMs: 600000 }, async () => {
    let first = null;
    try { first = await one("aifs"); if (first?.available) return first; } catch (e) { first = null; }
    const second = await one("ifs");
    return second?.available || !first ? second : first;
  });
}

function mapPanel(mini) {
  const L = res("raceCloud");
  const d = L.data;
  const lg = d?.available ? d.legend : null;
  const legend = lg ? h("div", { class: "race-map-legend" },
    h("i", { class: "ramp", style: { background: lg.colours?.length > 1 ? `linear-gradient(90deg, ${lg.colours.join(", ")})` : `linear-gradient(90deg, rgba(255,255,255,0), ${lg.colours?.[0] || "#fff"})` } }),
    h("span", { class: "num" }, `${fmtNum(lg.vmin, 0)}–${fmtNum(lg.vmax, 0)} ${lg.unit || ""}`)) : null;
  const status = !activePoint() ? positionUnknown("Ingen position: kartan centreras inte på en gissad plats.")
    : d && !d.available ? stateBox("unknown", "Inget molnlager", d.message || "") : L.error ? stateBox("error", "Molnlager kunde inte laddas", L.error.message) : null;
  const sub = d?.available ? `${(d.model || "").toUpperCase()} · giltig ${fmtUtc(d.valid_time_utc).slice(0, 16)}Z` : "";
  const here = !!activePoint();
  return panel("Moln runt bilen", [status, here ? mini.wrap : null, here ? legend : null,
    here && d?.available ? details(sub, h("div", { class: "prov-lines" }, provenanceTitle(d.provenance) || "Källa: GridProvenance saknas")) : null], {
    right: d?.available ? kindChip("forecast", { short: true }) : null, cls: "race-mapp",
  });
}

/** One MapLibre map kept across re-renders; centred on the car, cloud raster from /api/map/layer. */
function miniMap() {
  const el = h("div", { class: "race-map" });
  const wrap = h("div", { class: "race-map-wrap" }, el);
  const ML = /** @type {any} */ (window).maplibregl;
  /** @type {any} */ let map = null; let loaded = false, fell = false, img = "", centred = "";
  /** @type {any} */ let marker = null; let ro = null;
  function ensure() {
    if (map || !ML) return;
    map = new ML.Map({ container: el, style: darkMapStyleUrl(), center: [0, 0], zoom: 1, attributionControl: { compact: true }, interactive: true });
    // [0,0] zoom 1 is a world view, not a position; sync() centres on the car fix.
    ro = new ResizeObserver(() => map.resize()); ro.observe(el);
    map.on("style.load", () => {
      loaded = true;
      if (!map.getSource("cloud")) {
        const before = (map.getStyle().layers || []).find((l) => l.type === "symbol")?.id;
        map.addSource("cloud", { type: "image", url: BLANK_PNG, coordinates: [[0, 1], [1, 1], [1, 0], [0, 0]] });
        map.addLayer({ id: "cloud-raster", type: "raster", source: "cloud", paint: { "raster-opacity": 0.75, "raster-fade-duration": 0 } }, before);
        map.addSource("route", { type: "geojson", data: { type: "FeatureCollection", features: [] } });
        map.addLayer({ id: "route-line", type: "line", source: "route", filter: ["==", ["geometry-type"], "LineString"], paint: { "line-color": "#8FD0FF", "line-width": 2 } });
      }
      img = ""; sync();
    });
    map.on("error", () => {
      if (!loaded && !fell) { fell = true; map.setStyle({ version: 8, sources: {}, layers: [{ id: "bg", type: "background", paint: { "background-color": "#0b0f14" } }] }); }
    });
  }
  function sync() {
    const p = activePoint();
    if (!p || !ML) return;
    ensure();
    if (!map) return;
    const key = `${p.lat.toFixed(4)},${p.lon.toFixed(4)}`;
    if (key !== centred) { centred = key; map.jumpTo({ center: [p.lon, p.lat], zoom: 6 }); }
    if (!marker) marker = new ML.Marker({ element: h("div", { class: "mk-car" }, h("i", { class: "car-dot" })), anchor: "center" });
    marker.setLngLat([p.lon, p.lat]).addTo(map);
    if (!loaded) return;
    const L = res("raceCloud").data;
    const ok = L?.available && L.image_url && L.coordinates?.length === 4;
    const k = ok ? `${L.image_url.length}|${L.valid_time_utc}|${L.model}` : "";
    if (k !== img) {
      img = k;
      if (ok) map.getSource("cloud").updateImage({ url: L.image_url, coordinates: L.coordinates });
      map.setLayoutProperty("cloud-raster", "visibility", ok ? "visible" : "none");
    }
    const g = res("routeGeojson").data;
    if (g && map.getSource("route")) map.getSource("route").setData(g);
    requestAnimationFrame(() => map?.resize());
  }
  function destroy() { ro?.disconnect(); marker?.remove(); map?.remove(); map = null; }
  return { wrap, sync, destroy };
}
