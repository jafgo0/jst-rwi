/**
 * View 5 - Prognos (replaces the separate Sol / Väder / Meteorolog tabs).
 *
 * Honesty rules owned here:
 *  - Measured is solid, forecast dashed, clear-sky dotted. A measured line is drawn
 *    only from a source GET /api/weather/observable says MEASURES the variable; with
 *    no such source the panel says which sensor is missing (ML-01, Airmar) instead of
 *    showing a model in its place.
 *  - The 48 h P10-P90 band is raw, uncalibrated ensemble spread (ADR 0018), fetched
 *    only on an operator click because it spends the shared daily ensemble quota.
 *  - The satellite nowcast is DERIVED and NOT VALIDATED; its validation_status and
 *    limitations are always visible, and its 3 h horizon is stated as the API cap.
 *  - A skill score below MIN_SAMPLES pairs is PRELIMINÄR; negative skill is "sämre
 *    än persistens"; zero scores is a stated no-evidence state.
 * @module views/prognos
 */
import { h, replace } from "../dom.js";
import { DASH, fmtNum, fmtUtc, fmtLocal, fmtDuration, toMs, toDisplay, varUnit, varLabel, VARS, localDate } from "../format.js";
import { panel, kv, stateBox, chip, kindChip, numCell, textCell, table, details, positionUnknown, withResource, ageSpan } from "../ui.js";
import { res, activePoint, vehicleTimezone, effectiveTimeMs, session, signature, notify } from "../store.js";
import { loadForecast, loadObservations, loadObservable, loadSolarDay, loadModels, loadNowcast, loadVerification, loadTrajectoryBand, loadProgress } from "../loaders.js";
import { chartHost, styleLegend } from "../charts.js";
import { alignMaps, pointsOf } from "../seriesutil.js";
import { MIN_SAMPLES, isProvisional } from "./forecastquality.js";

const KEYS = ["state", "observable", "prognosFc", "prognosObs", "solarDay:0", "clearskyDay:0", "models", "nowcast", "skill7", "trajBand"];
const MODEL_VARS = ["ghi", "cloud_cover", "wind_speed_10m", "temperature_2m"];
const ui = { modelVar: "ghi" };
const SV = { ghi: "Instrålning (GHI)", cloud_cover: "Molntäcke", wind_speed_10m: "Vind 10 m", temperature_2m: "Lufttemperatur 2 m" };
const svLabel = (v) => SV[v] || varLabel(v);

const clock = (ms, tz) => (tz ? fmtLocal(ms, tz, { timeOnly: true }) : fmtUtc(ms).slice(11, 16) + "Z");
const kw = (w) => (w === null || w === undefined || !Number.isFinite(w) ? null : w / 1000);

export function create(root) {
  const body = h("div");
  root.append(h("div", { class: "view-head" }, h("h1", null, "Prognos"),
    h("span", { class: "sub" }, "Uppmätt heldragen, prognos streckad, klarhimmel prickad. Träffsäkerhet i detalj: se Verifiering.")), body);
  const charts = chartHost();
  let lastSig = "";
  const rerender = () => { lastSig = ""; notify(); };

  return {
    update() {
      loadObservable();
      loadProgress(); // the band button needs route progress before the click
      loadForecast({ hours: 48, key: "prognosFc" });
      loadObservations({ hours: 24, key: "prognosObs" });
      loadSolarDay(0);
      loadModels({ variable: ui.modelVar, hours: 48 });
      loadNowcast();
      loadVerification({ days: 7, key: "skill7" });
      const sig = signature(KEYS, ui.modelVar + "|" + Math.floor(effectiveTimeMs() / 300e3));
      if (sig === lastSig) return;
      lastSig = sig; charts.destroyAll();
      replace(body, layout(charts, rerender));
    },
    destroy() { charts.destroyAll(); },
  };
}

function layout(charts, rerender) {
  if (!activePoint()) return positionUnknown("Prognoser hämtas bara för en känd position.");
  const { tz } = vehicleTimezone();
  const utc = session.timeBasis === "utc" || !tz;
  return h("div", { style: { display: "flex", flexDirection: "column", gap: "12px" } },
    h("div", { class: "grid g-2" }, ghiPanel(charts, tz, utc), windPanel(charts, tz, utc)),
    bandPanel(charts, tz, utc),
    h("div", { class: "grid g-2" }, modelsPanel(charts, tz, utc, rerender), nowcastPanel(charts, tz, utc)),
    h("div", { class: "grid g-2" }, skillPanel(), sunPanel(tz)));
}

/* --------------------------------------------------------------- helpers */

/** Local (or UTC, when no zone) calendar day of an epoch-ms instant. */
function dayOf(ms, tz) { return (tz && localDate(ms, tz)) || fmtUtc(ms, { dateOnly: true }); }

/** Keep only map entries whose instant falls on `day`. */
function onDay(map, day, tz) { return new Map([...map].filter(([s]) => dayOf(s * 1000, tz) === day)); }

/** Providers that MEASURE `variable` according to GET /api/weather/observable. */
function measuredBy(variable) {
  const m = res("observable").data || {};
  return Object.entries(m).filter(([, vars]) => (vars || []).includes(variable)).map(([p]) => p);
}

/** Mean of (obs - fcst) over identical timestamps, or null with no overlap. */
function meanDiff(obs, fc) {
  let s = 0, n = 0;
  for (const [t, v] of obs) if (fc.has(t) && fc.get(t) !== null) { s += v - fc.get(t); n++; }
  return n ? { mean: s / n, n } : null;
}

const nowBoundary = (x) => { const n = effectiveTimeMs() / 1000; return x.length && n >= x[0] && n <= x[x.length - 1] ? n : null; };

/** Measured-vs-forecast chart for one variable today; clear-sky optional. */
function todayChart(charts, { variable, color, sensor, clear, tz, utc }) {
  const day = dayOf(effectiveTimeMs(), tz);
  const fcR = res("prognosFc"), obR = res("prognosObs");
  const fc = onDay(pointsOf(fcR.data, variable).map, day, tz);
  const ob = obR.data ? onDay(pointsOf(obR.data, variable).map, day, tz) : new Map();
  const maps = [fc], meta = [{ label: `${svLabel(variable)} prognos`, kind: "fcst", color }];
  if (ob.size) { maps.push(ob); meta.push({ label: `${svLabel(variable)} uppmätt (${obR.data.provider})`, kind: "obs", color }); }
  if (clear?.size) { maps.push(clear); meta.push({ label: "Klarhimmel (övre gräns)", kind: "clear", color: "--series-6" }); }
  const { x, values } = alignMaps(maps);
  const unit = varUnit(variable);
  const div = h("div", { class: "chart" });
  charts.add(div, { x, tz, utc, height: 200, boundarySec: nowBoundary(x), boundaryLabels: ["FÖRE", "EFTER"], yLabel: `${svLabel(variable)} (${unit})`,
    series: meta.map((m, i) => ({ ...m, unit, values: values[i], digits: VARS[variable]?.digits ?? 1 })),
    emptyText: fcR.status === "error" ? "INGEN DATA: prognosleverantören svarar inte. Tom graf = avbrott, inte lugnt väder." : "Ingen prognos laddad för i dag." });

  const legend = styleLegend([{ color, kind: "fcst", text: "Prognos" }, ...(ob.size ? [{ color, kind: "obs", text: "Uppmätt" }] : []), ...(clear?.size ? [{ color: "--series-6", kind: "clear", text: "Klarhimmel" }] : [])]);
  const notes = [];
  const sources = measuredBy(variable);
  if (!ob.size) {
    notes.push(h("div", { class: "note warn" }, h("b", null, `${sensor} ej ansluten.`), " ",
      sources.length ? `${sources.join(", ")} mäter ${svLabel(variable).toLowerCase()}, men inga mätpunkter finns för i dag${obR.status === "error" ? ` (${obR.error?.message})` : ""}.`
        : "Ingen konfigurerad källa mäter denna storhet. Ingen modell visas i stället för mätning."));
  } else {
    const d = meanDiff(ob, fc);
    notes.push(kv([["Mätkälla", [kindChip("observation", { short: true }), ` ${obR.data.provider} / ${obR.data.dataset} (inte ${sensor})`]],
      ["Uppmätt − prognos i dag", d ? `${d.mean >= 0 ? "+" : "−"}${fmtNum(Math.abs(d.mean), VARS[variable]?.digits ?? 1)} ${unit} i medel över ${d.n} gemensamma tidpunkter` : textCell(null, "inga gemensamma tidpunkter")]]));
  }
  if (fcR.status === "error") notes.push(withResource(fcR, () => h("span"), { label: "prognos" }));
  const f = fcR.data;
  const footer = h("footer", { class: "prov" }, f ? details([kindChip("forecast", { short: true }), ` ${f.provider} / ${f.dataset}${f.model_name ? " / " + f.model_name : ""}  ·  hämtad `, ageSpan(f.retrieved_at_utc)],
    h("ul", { class: "prov-lines" }, f.model_init_time_utc ? h("li", null, `Modellkörning ${fmtUtc(f.model_init_time_utc)}`) : null,
      h("li", null, `Dag: ${day} (${tz ? tz : "UTC, tidszon okänd"}).`), h("li", null, "Uppmätt och prognos jämförs bara vid identiska tidsstämplar; inget interpoleras."))) : "Ingen prognos laddad.");
  return { div, legend, notes, footer };
}

/* ---------------------------------------------------------------- panels */

function ghiPanel(charts, tz, utc) {
  const cs = res("clearskyDay:0").data;
  const clear = new Map((Array.isArray(cs) ? cs : []).filter((p) => Number.isFinite(p.ghi_w_m2)).map((p) => [Math.round(toMs(p.time_utc) / 1000), p.ghi_w_m2]));
  const c = todayChart(charts, { variable: "ghi", color: "--series-4", sensor: "ML-01", clear, tz, utc });
  return panel("Instrålning i dag · GHI", [c.div, c.legend, ...c.notes,
    clear.size ? null : h("div", { class: "note" }, "Klarhimmelskurvan saknas: ", res("clearskyDay:0").error?.message || res("clearskyDay:0").blockedReason || "laddas")], { footer: c.footer });
}

function windPanel(charts, tz, utc) {
  const c = todayChart(charts, { variable: "wind_speed_10m", color: "--series-2", sensor: "Airmar", tz, utc });
  return panel("Vind i dag · 10 m", [c.div, c.legend, ...c.notes], { footer: c.footer });
}

/** Operator-triggered 48 h band; the label says what it costs and how old the band is. */
function bandButton(tz) {
  const r = res("trajBand");
  const busy = r.status === "loading";
  const label = busy ? "Hämtar band…" : r.loadedAt ? `Uppdatera (hämtat ${clock(r.loadedAt, tz)})` : "Hämta 48 h P10–P90";
  // The view may rebuild between mousedown and mouseup; act on pointerdown, keep click for keyboard.
  return h("button", { class: "btn sm", disabled: busy, type: "button",
    onpointerdown: (e) => { if (e.button === 0) loadTrajectoryBand(); },
    onclick: (e) => { if (e.detail === 0) loadTrajectoryBand(); },
    title: "Upp till 4 ensembleanrop mot Open-Meteo (delad dygnskvot)" }, label);
}

function bandPanel(charts, tz, utc) {
  const title = "Nettoeffekt 48 h längs rutten · P10–P90";
  const r = res("trajBand");
  const right = bandButton(tz);
  if (r.status === "idle") return panel(title, stateBox("", "Inte hämtat", "Bandet kostar ensembleanrop ur en delad dygnskvot och hämtas därför bara på knapptryck."), { right });
  if (r.status === "blocked") return panel(title, stateBox("unknown", "Inte hämtat", r.blockedReason === "route progress is unknown and no start distance was entered" ? "Ruttposition okänd och inget startavstånd angivet. Ange startavstånd under Operatör." : r.blockedReason), { right });
  if (r.status === "loading" && !r.data) return panel(title, stateBox("loading", "Hämtar…", "Ruttprognos 48 h med ensembleband."), { right });
  const d = r.data;
  const det = new Map((d?.power || []).filter((p) => kw(p.net_power_w) !== null).map((p) => [Math.round(toMs(p.time_utc) / 1000), kw(p.net_power_w)]));
  const bands = d?.powerBands || [];
  const at = (f) => new Map(bands.filter((b) => Number.isFinite(b[f])).map((b) => [Math.round(toMs(b.valid_time_utc) / 1000), b[f] / 1000]));
  const { x, values } = alignMaps([at("p90"), at("p10"), at("p50"), det]);
  const div = h("div", { class: "chart" });
  const series = [
    { label: "P90", unit: "kW", color: "--series-4", kind: "edge", values: values[0], digits: 2 },
    { label: "P10", unit: "kW", color: "--series-4", kind: "edge", values: values[1], digits: 2 },
    { label: "P50 (ensemble)", unit: "kW", color: "--series-4", kind: "fcst", values: values[2], digits: 2 },
    { label: "Deterministisk", unit: "kW", color: "--series-1", kind: "fcst", values: values[3], digits: 2 },
  ];
  charts.add(div, { x, tz, utc, height: 220, series, fans: bands.length ? [{ upper: 0, lower: 1 }] : [], boundarySec: nowBoundary(x), boundaryLabels: ["FÖRE", "EFTER"], yLabel: "Nettoeffekt (kW)",
    emptyText: "Ruttprognosen gav inga effektpunkter." });
  return panel(title, [
    r.status === "error" ? withResource(r, () => h("span")) : null,
    div,
    styleLegend([{ color: "--series-4", kind: "fcst", text: "P10–P90 (fält) och P50" }, { color: "--series-1", kind: "fcst", text: "Deterministisk prognos" }]),
    h("div", { class: "note" }, kindChip("physical_model", { short: true }), ` Modellerad effekt längs rutten vid antagen fart ${session.speedKmh} km/h, inte mätt. Bandet är rå ensemblespridning, ej kalibrerad.`),
    bands.length ? null : h("div", { class: "note warn" }, "Inget P10–P90-band i svaret; se Detaljer."),
    details(`${d?.provider || ""}${d?.model_name ? " / " + d.model_name : ""} · ${x.length} tidpunkter`,
      h("ul", { class: "prov-lines" },
        h("li", null, "P10–P90: ECMWF IFS-ensemblens GHI genom samma pvlib-kedja; temperatur och vind hålls fasta. Deterministisk linje kan ligga utanför bandet (olika körningar). ADR 0018."),
        h("li", null, "Steg 2 h, upp till 25 punkter; längre rutter glesas ut av API:t."),
        ...(d?.powerBandNotes || []).map((n) => h("li", null, n)),
        ...(d?.powerNotes || []).map((n) => h("li", null, n)),
        ...(d?.notes || []).map((n) => h("li", null, n)))),
  ], { right });
}

function modelsPanel(charts, tz, utc, rerender) {
  const v = ui.modelVar;
  const sel = h("select", { class: "ctl", onchange: (e) => { ui.modelVar = e.target.value; rerender(); } },
    MODEL_VARS.map((m) => h("option", { value: m, selected: m === v ? "" : null }, svLabel(m))));
  const r = res("models");
  return panel("Är modellerna överens?", withResource(r, (d) => {
    const names = Object.keys(d.series_by_model || {});
    if (!names.length) return stateBox("unknown", "Inga modellserier", (d.notes || []).join(" ") || "API:t returnerade inga modeller.");
    const unit = varUnit(v), dig = VARS[v]?.digits ?? 1;
    const all = d.disagreements || [];
    const sig = all.filter((g) => g.is_significant);
    const first = sig[0];
    const verdict = !all.length ? h("div", { class: "note" }, "Ingen jämförelse per tidpunkt i svaret; se Detaljer.")
      : sig.length ? h("div", { class: "state warn" }, h("h3", null, `Oense vid ${sig.length} av ${all.length} tidpunkter`),
        `Första: ${clock(toMs(first.valid_time_utc), tz)}, spridning ${fmtNum(toDisplay(v, first.spread), dig)} ${unit} över tröskeln ${fmtNum(toDisplay(v, first.threshold), dig)} ${unit}.`)
        : h("div", { class: "state ok" }, h("h3", null, "Överens"), `Spridningen ligger under tröskeln vid alla ${all.length} jämförda tidpunkter.`);
    const maps = names.map((n) => new Map(d.series_by_model[n].filter(([, val]) => val !== null).map(([t, val]) => [Math.round(toMs(t) / 1000), toDisplay(v, val)])));
    const { x, values } = alignMaps(maps);
    const palette = ["--series-1", "--series-2", "--series-3", "--series-5", "--series-6"];
    const div = h("div", { class: "chart" });
    charts.add(div, { x, tz, utc, height: 190, boundarySec: nowBoundary(x), boundaryLabels: ["FÖRE", "EFTER"], yLabel: `${svLabel(v)} (${unit})`,
      bands: sig.map((g) => { const t = Math.round(toMs(g.valid_time_utc) / 1000); return [t - 1800, t + 1800, "--crit"]; }),
      series: names.map((n, i) => ({ label: n, unit, color: palette[i % palette.length], kind: "fcst", values: values[i], digits: dig })) });
    return [verdict, div,
      kv([["Föredragen modell", d.preferred_model ? [d.preferred_model, d.preference_basis ? h("small", { class: "dim" }, ` — ${d.preference_basis}`) : null] : textCell(null, d.preference_basis || "ingen vald av API:t")]]),
      details(`${names.length} modeller · alla är prognoser, ingen är facit`, h("ul", { class: "prov-lines" },
        h("li", null, "Röda fält: tidpunkter där spridningen överstiger API:ts tröskel (is_significant)."),
        ...(d.notes || []).map((n) => h("li", null, n))))];
  }, { label: "modeller" }), { right: sel });
}

function nowcastPanel(charts, tz, utc) {
  const title = "Molnnowcast 0–3 h · satellit";
  const r = res("nowcast");
  if (r.status === "error" && r.error?.kind === "provider" && !r.data) {
    return panel(title, stateBox("unknown", "Ingen satellitbild tillgänglig", `${r.error.message} (HTTP 503). Ingen nowcast visas.`));
  }
  return panel(title, withResource(r, (d) => {
    const t = (d.valid_times_utc || []).map((s) => Math.round(toMs(s) / 1000));
    const div = h("div", { class: "chart" });
    charts.add(div, { x: t, tz, utc, height: 180, boundarySec: nowBoundary(t), boundaryLabels: ["FÖRE", "EFTER"], yLabel: "GHI (W/m²)",
      series: [
        { label: "Nowcast GHI", unit: "W/m²", color: "--series-4", kind: "fcst", values: d.ghi_w_m2 || [], digits: 0 },
        { label: "Klarhimmel", unit: "W/m²", color: "--series-6", kind: "clear", values: d.clear_sky_ghi_w_m2 || [], digits: 0 },
      ] });
    const k = d.clear_sky_index || [];
    const m = d.motion;
    return [
      h("div", { class: "note warn" }, kindChip(d.kind, { short: true }), " ", d.validation_status),
      div,
      styleLegend([{ color: "--series-4", kind: "fcst", text: "Nowcast (härledd)" }, { color: "--series-6", kind: "clear", text: "Klarhimmel" }]),
      kv([
        ["Utfärdad", [clock(toMs(d.issued_at_utc), tz), " (", ageSpan(d.issued_at_utc), ")"]],
        ["Horisont", `${fmtDuration(d.horizon_s)} — API:ets max är 3 h; 4 h finns inte`],
        ["Klarhimmelsindex", k.length ? `${fmtNum(k[0], 2)} nu → ${fmtNum(k[k.length - 1], 2)} vid horisonten` : textCell(null, "saknas")],
        ["Molnrörelse", m ? `${fmtNum(m.speed_m_s, 1)} m/s mot ${fmtNum(m.direction_to_deg, 0)}°` : textCell(null, "ingen rörelse beräknad (persistens)")],
      ]),
      h("ul", { class: "prov-lines" }, (d.limitations || []).map((l) => h("li", null, l))),
      details(d.method, h("ul", { class: "prov-lines" }, m ? h("li", null, `Rörelse: ${m.method}, konfidens ${fmtNum(m.confidence, 2)}`) : null,
        d.provenance ? h("li", null, `${d.provenance.provider} / ${d.provenance.dataset || ""}`) : null)),
    ];
  }, { label: "nowcast" }));
}

function skillPanel() {
  const r = res("skill7");
  return panel("Modellträffsäkerhet · senaste 7 dygnen", withResource(r, (d) => {
    const scores = d.scores || [];
    if (!scores.length) return [stateBox("unknown", "Inget underlag", `Arkivet har inga verifierade par för perioden (${d.pair_count ?? 0} par). Ingen träffsäkerhet visas.`),
      (d.notes || []).length ? details("", h("ul", { class: "prov-lines" }, d.notes.map((n) => h("li", null, n)))) : null];
    const dec = (s) => (Math.abs(s.mean_absolute_error ?? 0) < 10 ? 2 : 1);
    const rows = [...scores].sort((a, b) => a.variable.localeCompare(b.variable) || a.lead_time_bucket_s[0] - b.lead_time_bucket_s[0]);
    return [table([
      { h: "Storhet", cell: (s) => [svLabel(s.variable), h("small", { class: "dim" }, ` ${s.provider}${s.model_name ? "/" + s.model_name : ""}`)] },
      { h: "Ledtid", cell: (s) => `${fmtNum(s.lead_time_bucket_s[0] / 3600, 0)}–${fmtNum(s.lead_time_bucket_s[1] / 3600, 0)} h` },
      { h: "MAE", cls: "r", cell: (s) => numCell(s.mean_absolute_error, s.unit, { digits: dec(s), reason: "saknas" }) },
      { h: "Bias", cls: "r", cell: (s) => numCell(s.bias, s.unit, { digits: dec(s), reason: "saknas" }) },
      { h: "n", cls: "r", cell: (s) => [String(s.sample_count ?? DASH), isProvisional(s) ? [" ", chip("PRELIMINÄR", "warn", `färre än ${MIN_SAMPLES} par`)] : null] },
      { h: "Skill mot persistens", cls: "r", cell: (s) => (s.skill_vs_persistence == null ? textCell(null, "ingen persistensreferens")
        : s.skill_vs_persistence < 0 ? chip(`${fmtNum(s.skill_vs_persistence, 2)} SÄMRE ÄN PERSISTENS`, "crit") : fmtNum(s.skill_vs_persistence, 2)) },
    ], rows, { maxHeight: "260px" }),
    details(`${d.pair_count ?? DASH} par · beräknad ${d.computed_at_utc ? fmtUtc(d.computed_at_utc) : DASH}`, h("ul", { class: "prov-lines" },
      h("li", null, "Skill = 1 − MAE / MAE(persistens). Över 0 slår prognosen persistens; under 0 gör den det inte."),
      h("li", null, `Färre än ${MIN_SAMPLES} par per rad: PRELIMINÄR, inte ett mått på modellen.`),
      ...(d.notes || []).map((n) => h("li", null, n))))];
  }, { label: "verifiering" }));
}

function sunPanel(tz) {
  const r = res("solarDay:0");
  return panel("Soltider i dag", withResource(r, (d) => {
    if (d.is_polar_night) return stateBox("", "Polarnatt", "Solen går inte upp i dag.");
    if (d.is_polar_day) return stateBox("", "Midnattssol", "Solen går inte ned i dag.");
    const t = (s) => (s ? [clock(toMs(s), tz), h("small", { class: "dim" }, `  ${fmtUtc(s).slice(11, 16)}Z`)] : textCell(null, "inträffar inte"));
    return [kv([["Soluppgång", t(d.sunrise_utc)], ["Solens högsta läge", t(d.solar_noon_utc)], ["Solnedgång", t(d.sunset_utc)],
      ["Dagslängd", d.day_length_s == null ? DASH : fmtDuration(d.day_length_s)], ["Max solhöjd", d.transit_elevation_deg == null ? DASH : `${fmtNum(d.transit_elevation_deg, 1)}°`]]),
    details(`pvlib NREL SPA · ${d.timezone_name || tz || "UTC"}`, h("div", { class: "note" }, "Lokal tid härleds från aktiv position; ingen tidszon är hårdkodad."))];
  }, { label: "soltider" }));
}

