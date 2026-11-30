/**
 * View 6 - Briefing (evening briefing for tomorrow; replaces the Meteorolog tab).
 *
 * Every sentence is built deterministically from numbers on screen; no LLM writes
 * the briefing. Honesty rules owned here:
 *  - Tomorrow = the next local calendar day at the vehicle (UTC with a label when the
 *    zone is unknown). Weather and power are the API's route projection over the BWSC
 *    08:00-17:00 driving window at the operator's assumed speed: modelled, not measured.
 *  - Energy is the trapezoid of the hourly modelled net power inside that window. The
 *    P10-P90 band is the same integral of the ensemble P10/P90 power (ADR 0018), fetched
 *    only on a click; summing hourly quantiles is NOT the quantile of the daily sum, and
 *    the panel says so.
 *  - Day blocks are display groupings of the hourly points, not thresholds.
 *  - The ask panel and the cited risk-ahead briefing come from views/meteorologist.js.
 * @module views/briefing
 */
import { h, replace } from "../dom.js";
import { DASH, fmtNum, fmtUtc, fmtLocal, fmtDuration, toMs, localDate } from "../format.js";
import { panel, kv, stateBox, chip, kindChip, textCell, table, details, positionUnknown, withResource, ageSpan } from "../ui.js";
import { res, activePoint, vehicleTimezone, effectiveTimeMs, signature } from "../store.js";
import { loadSolarDay, loadBriefRoute, loadBriefing, solarDate } from "../loaders.js";
import { askPanel, askState, briefingView } from "./meteorologist.js";

const KEYS = ["state", "briefRoute", "briefBand", "solarDay:1", "briefing:risk-ahead"];
const BLOCKS = [[8, 10], [10, 12], [12, 14], [14, 17]];

const vnum = (m) => (m && m.value !== null && m.value !== undefined && Number.isFinite(m.value) ? m.value : null);
const clock = (ms, tz) => (tz ? fmtLocal(ms, tz, { timeOnly: true }) : fmtUtc(ms).slice(11, 16) + "Z");
const dayOf = (ms, tz) => (tz && localDate(ms, tz)) || fmtUtc(ms, { dateOnly: true });
const hourOf = (ms, tz) => Number(clock(ms, tz).slice(0, 2));
const kWh = (wh) => fmtNum(wh / 1000, 1);
const mean = (xs) => { const v = xs.filter((x) => x !== null); return v.length ? v.reduce((a, b) => a + b, 0) / v.length : null; };
const max = (xs) => { const v = xs.filter((x) => x !== null); return v.length ? Math.max(...v) : null; };

export function create(root) {
  const body = h("div");
  root.append(h("div", { class: "view-head" }, h("h1", null, "Kvällsbriefing"),
    h("span", { class: "sub" }, "Inför i morgon. All text räknas fram ur siffrorna nedan; ingen språkmodell skriver briefingen."),
    h("button", { class: "btn sm no-print", type: "button", style: { marginLeft: "auto" }, onclick: () => window.print(), title: "Skriv ut eller spara som PDF via webbläsarens utskriftsdialog" }, "Skriv ut / PDF")), body);
  let lastSig = "";
  return {
    update() {
      loadBriefRoute();
      loadSolarDay(1);
      loadBriefing("risk-ahead");
      const sig = signature(KEYS, `${solarDate(1).date}|${askState().sig}|${Math.floor(effectiveTimeMs() / 300e3)}`);
      if (sig === lastSig) return;
      lastSig = sig;
      replace(body, layout());
    },
    destroy() {},
  };
}

/* ------------------------------------------------------------------ data */

/** Hourly points of tomorrow inside the driving window, with modelled weather and power. */
function tomorrowRows(d, day, tz) {
  const power = new Map((d?.power || []).map((p) => [Math.round(toMs(p.time_utc) / 60000), p.net_power_w]));
  return (d?.samples || []).map((s) => {
    const t = toMs(s.trajectory_point?.eta_utc);
    const w = power.get(Math.round(t / 60000));
    return { t, km: (s.trajectory_point?.distance_m ?? NaN) / 1000, stop: s.trajectory_point?.waypoint?.kind === "control_stop" ? s.trajectory_point.waypoint.name : null,
      ghi: vnum(s.values?.ghi), cloud: vnum(s.values?.cloud_cover), wind: vnum(s.values?.wind_speed_10m), temp: vnum(s.values?.temperature_2m),
      w: Number.isFinite(w) ? w : null };
  }).filter((r) => Number.isFinite(r.t) && dayOf(r.t, tz) === day).sort((a, b) => a.t - b.t);
}

/** Trapezoid integral (Wh) over consecutive points at most 90 min apart; gaps are not bridged. */
function integrate(pts) {
  let wh = 0, n = 0;
  for (let i = 1; i < pts.length; i++) {
    const a = pts[i - 1], b = pts[i];
    if (a.w === null || b.w === null || b.t - a.t > 5400e3) continue;
    wh += ((b.t - a.t) / 3600e3) * (a.w + b.w) / 2; n++;
  }
  return n ? { wh, intervals: n } : null;
}

function blocksOf(rows, tz) {
  return BLOCKS.map(([a, b]) => {
    const rs = rows.filter((r) => { const hh = hourOf(r.t, tz); return hh >= a && hh < b; });
    return { a, b, rs, cloud: mean(rs.map((r) => r.cloud)), ghi: mean(rs.map((r) => r.ghi)), wind: mean(rs.map((r) => r.wind)), temp: max(rs.map((r) => r.temp)), kw: mean(rs.map((r) => (r.w === null ? null : r.w / 1000))),
      km0: rs.length ? rs[0].km : null, km1: rs.length ? rs[rs.length - 1].km : null };
  });
}

/** Energy P10/P50/P90 for tomorrow from the clicked ensemble band, or null. */
function bandEnergy(day, tz) {
  const bands = res("briefBand").data?.powerBands || [];
  const pts = (f) => bands.map((b) => ({ t: toMs(b.valid_time_utc), w: Number.isFinite(b[f]) ? b[f] : null })).filter((p) => Number.isFinite(p.t) && dayOf(p.t, tz) === day).sort((a, b) => a.t - b.t);
  const [p10, p50, p90] = ["p10", "p50", "p90"].map((f) => integrate(pts(f)));
  return p10 && p90 ? { p10: p10.wh, p50: p50?.wh ?? null, p90: p90.wh } : null;
}

/* ---------------------------------------------------------------- layout */

function layout() {
  if (!activePoint()) return positionUnknown("Briefingen behöver en känd position för rutt, tidszon och soltider.");
  const { tz } = vehicleTimezone();
  const day = solarDate(1).date;
  const r = res("briefRoute");
  const ask = askState();
  const head = h("div", { class: "note" }, `I morgon: ${day} (${tz || "UTC, tidszon okänd"}). Skapad ${clock(effectiveTimeMs(), tz)}.`);
  const route = r.status === "blocked"
    ? stateBox("unknown", "Ingen ruttprognos", r.blockedReason === "route progress is unknown and no start distance was entered" ? "Ruttposition okänd och inget startavstånd angivet. Ange startavstånd under Rutt." : r.blockedReason)
    : null;
  const rows = tomorrowRows(r.data, day, tz);
  const blocks = blocksOf(rows, tz);
  const det = integrate(rows);
  const band = bandEnergy(day, tz);
  return h("div", { class: "briefing", style: { display: "flex", flexDirection: "column", gap: "12px" } },
    head,
    route || withResource(r, () => rows.length ? keyPoints(rows, blocks, det, band, tz)
      : stateBox("unknown", "Prognosen når inte i morgon", `Ruttprognosen har inga punkter i körfönstret ${day}. Rutten kan vara slut eller prognosen för kort.`), { label: "ruttprognos" }),
    h("div", { class: "grid g-2" }, energyPanel(det, band, rows, tz, r.status), dawnPanel(rows, blocks, band, tz)),
    rows.length ? blocksPanel(blocks, rows, tz) : null,
    h("div", { class: "grid g-2" }, sunPanel(tz), riskPanel()),
    h("div", { class: "no-print" }, askPanel(), ask.data ? briefingView(ask.data, `Svar: ${ask.question}`) : null));
}

/** Three sentences, each tied to a number in the tables below. */
function keyPoints(rows, blocks, det, band, tz) {
  const pts = [];
  pts.push(det
    ? `Förväntad energi i körfönstret: ${kWh(det.wh)} kWh${band ? ` (P10–P90 ${kWh(band.p10)}–${kWh(band.p90)} kWh)` : " (band ej hämtat)"}.`
    : "Energi kan inte räknas: effektprognosen saknar sammanhängande punkter i morgon.");
  const withCloud = blocks.filter((b) => b.cloud !== null);
  if (withCloud.length) {
    const hi = withCloud.reduce((a, b) => (b.cloud > a.cloud ? b : a));
    const lo = withCloud.reduce((a, b) => (b.cloud < a.cloud ? b : a));
    pts.push(hi === lo ? `Molntäcke ${fmtNum(hi.cloud, 0)} % i medel ${hi.a}–${hi.b}; bara ett block har molndata.`
      : `Molnigast ${hi.a}–${hi.b} (km ${fmtNum(hi.km0, 0)}–${fmtNum(hi.km1, 0)}, ${fmtNum(hi.cloud, 0)} %); klarast ${lo.a}–${lo.b} (${fmtNum(lo.cloud, 0)} %).`);
  } else pts.push("Inget molntäcke i prognosen för i morgon.");
  const windy = rows.filter((r) => r.wind !== null);
  if (windy.length) {
    const w = windy.reduce((a, b) => (b.wind > a.wind ? b : a));
    pts.push(`Starkast vind ${fmtNum(w.wind, 1)} m/s kl. ${clock(w.t, tz)} vid km ${fmtNum(w.km, 0)} (10 m, inte riktning mot bilen).`);
  } else pts.push("Ingen vind i prognosen för i morgon.");
  return panel("Tre saker inför i morgon", [
    h("ol", { class: "brief-points" }, pts.map((p) => h("li", null, p))),
    h("div", { class: "note" }, kindChip("forecast", { short: true }), " ", kindChip("physical_model", { short: true }), " Prognos och modellerad effekt, inget är uppmätt."),
  ]);
}

function bandButton(tz) {
  const r = res("briefBand");
  const busy = r.status === "loading";
  const label = busy ? "Hämtar band…" : r.loadedAt ? `Uppdatera band (hämtat ${clock(r.loadedAt, tz)})` : "Hämta P10–P90";
  return h("button", { class: "btn sm no-print", disabled: busy, type: "button",
    onpointerdown: (e) => { if (e.button === 0) loadBriefRoute({ band: true }); },
    onclick: (e) => { if (e.detail === 0) loadBriefRoute({ band: true }); },
    title: "Upp till 4 ensembleanrop mot Open-Meteo (delad dygnskvot)" }, label);
}

function energyPanel(det, band, rows, tz, routeStatus) {
  const br = res("briefBand");
  const first = rows[0], last = rows[rows.length - 1];
  return panel("Förväntad energi i morgon", [
    det ? h("div", { class: "big-num" }, h("b", null, kWh(det.wh)), " kWh")
      : h("div", { class: "note warn" }, routeStatus === "ok" ? "Ingen energi: för få sammanhängande effektpunkter i morgon." : "Ingen energi: ruttprognosen saknas (se ovan)."),
    kv([
      ["P10–P90", band ? `${kWh(band.p10)}–${kWh(band.p90)} kWh${band.p50 !== null ? ` (P50 ${kWh(band.p50)})` : ""}`
        : br.status === "error" ? textCell(null, br.error?.message || "fel") : br.status === "blocked" ? textCell(null, br.blockedReason) : textCell(null, "ej hämtat")],
      ["Fönster", rows.length ? `${clock(first.t, tz)}–${clock(last.t, tz)}, km ${fmtNum(first.km, 0)}–${fmtNum(last.km, 0)}` : DASH],
      ["Punkter", `${rows.length} timvisa${det ? `, ${det.intervals} intervall integrerade` : ""}`],
    ]),
    details("Hur siffran räknas", h("ul", { class: "prov-lines" },
      h("li", null, "Trapetsintegral av modellerad nettoeffekt per timme längs rutten, bara inom körfönstret 08–17. Laddning före 08 och efter 17 ingår inte."),
      h("li", null, "Luckor över 90 min (t.ex. utglesade punkter) överbryggas inte; energin blir då för låg, inte gissad."),
      h("li", null, "P10–P90: ECMWF IFS-ensemblens GHI genom samma pvlib-kedja; temperatur och vind hålls fasta. Rå medlemsspridning, ej kalibrerad. ADR 0018."),
      h("li", null, "Summan av timvisa P10/P90 är inte P10/P90 för dygnsenergin; bandet överskattar troligen spridningen."),
      ...(br.data?.powerBandNotes || []).map((n) => h("li", null, n)),
      ...(res("briefRoute").data?.powerNotes || []).map((n) => h("li", null, n)))),
  ], { right: bandButton(tz) });
}

function blocksPanel(blocks, rows, tz) {
  const d = res("briefRoute").data;
  const stops = rows.filter((r) => r.stop);
  return panel("Dagen i block", [
    table([
      { h: "Tid", cell: (b) => `${String(b.a).padStart(2, "0")}–${String(b.b).padStart(2, "0")}` },
      { h: "Sträcka", cell: (b) => (b.km0 === null ? textCell(null, "inga punkter") : `km ${fmtNum(b.km0, 0)}–${fmtNum(b.km1, 0)}`) },
      { h: "Moln", cls: "r", cell: (b) => (b.cloud === null ? DASH : `${fmtNum(b.cloud, 0)} %`) },
      { h: "GHI", cls: "r", cell: (b) => (b.ghi === null ? DASH : `${fmtNum(b.ghi, 0)} W/m²`) },
      { h: "Vind", cls: "r", cell: (b) => (b.wind === null ? DASH : `${fmtNum(b.wind, 1)} m/s`) },
      { h: "Max temp", cls: "r", cell: (b) => (b.temp === null ? DASH : `${fmtNum(b.temp, 0)} °C`) },
      { h: "Nettoeffekt", cls: "r", cell: (b) => (b.kw === null ? DASH : `${fmtNum(b.kw, 2)} kW`) },
    ], blocks),
    stops.length ? h("div", { class: "note" }, "Kontrollstopp: ", stops.map((s) => `${s.stop} ~${clock(s.t, tz)}`).join(", ")) : null,
    details([`${d?.provider || DASH}${d?.model_name ? " / " + d.model_name : ""} · ${rows.length} punkter · beräknad `, d?.generated_at_utc ? ageSpan(d.generated_at_utc) : DASH],
      h("ul", { class: "prov-lines" },
        h("li", null, "Medelvärden av timvisa punkter i blocket (max för temperatur). Blocken är bara en gruppering, inga trösklar."),
        h("li", null, "Position per timme är en projektion vid antagen fart; verklig fart flyttar molnen i tid och rum."),
        ...(d?.notes || []).map((n) => h("li", null, n)))),
  ]);
}

/** What to re-check at dawn: built from tomorrow's numbers and the cited watch list. */
function dawnPanel(rows, blocks, band, tz) {
  const items = [];
  const det = integrate(rows);
  items.push(det ? `Ny modellkörning: jämför energin mot kvällens ${kWh(det.wh)} kWh.` : "Ny modellkörning: kvällens prognos räckte inte till en energisiffra.");
  if (!band) items.push("Hämta P10–P90-bandet; kvällens briefing saknar det.");
  const withCloud = blocks.filter((b) => b.cloud !== null);
  if (withCloud.length) {
    const hi = withCloud.reduce((a, b) => (b.cloud > a.cloud ? b : a));
    items.push(`Satellit (Prognos → Molnnowcast): stämmer molnen vid km ${fmtNum(hi.km0, 0)}–${fmtNum(hi.km1, 0)} (${hi.a}–${hi.b}, ${fmtNum(hi.cloud, 0)} %)?`);
  }
  const sun = res("solarDay:1").data;
  if (sun?.sunrise_utc) items.push(`Första satellitbild efter soluppgång ${clock(toMs(sun.sunrise_utc), tz)}: avvikelse mot prognosen?`);
  const watch = res("briefing:risk-ahead").data?.watch_next || [];
  for (const w of watch.slice(0, 3)) items.push(`${w.what} (${w.when}): ${w.trigger}`);
  return panel("Kolla i gryningen", [
    h("ul", { class: "plain dawn" }, items.map((t) => h("li", null, h("span", { class: "chk" }, "☐ "), t))),
    watch.length ? details("Från citerad briefing (risk framåt)", h("div", { class: "note" }, `${watch.length} bevakningspunkter; de tre första visas.`)) : null,
  ]);
}

function sunPanel(tz) {
  const r = res("solarDay:1");
  return panel("Soltider i morgon", withResource(r, (d) => {
    if (d.is_polar_night) return stateBox("", "Polarnatt", "Solen går inte upp i morgon.");
    if (d.is_polar_day) return stateBox("", "Midnattssol", "Solen går inte ned i morgon.");
    const t = (s) => (s ? [clock(toMs(s), tz), h("small", { class: "dim" }, `  ${fmtUtc(s).slice(11, 16)}Z`)] : textCell(null, "inträffar inte"));
    return [kv([["Soluppgång", t(d.sunrise_utc)], ["Solens högsta läge", t(d.solar_noon_utc)], ["Solnedgång", t(d.sunset_utc)],
      ["Dagslängd", d.day_length_s == null ? DASH : fmtDuration(d.day_length_s)], ["Max solhöjd", d.transit_elevation_deg == null ? DASH : `${fmtNum(d.transit_elevation_deg, 1)}°`]]),
    details(`pvlib NREL SPA · ${d.timezone_name || tz || "UTC"} · vid nuvarande position`, h("div", { class: "note" }, "Beräknat för bilens position nu, inte för morgondagens sträcka; skillnaden är några minuter per 100 km öst–väst."))];
  }, { label: "soltider" }));
}

function riskPanel() {
  const r = res("briefing:risk-ahead");
  return panel("Citerad bedömning · risk framåt", withResource(r, (b) => [
    h("div", null, b.assessment),
    h("div", { class: "meta" }, "Skapad ", fmtUtc(b.asked_at_utc), " (", ageSpan(b.asked_at_utc), ")"),
    (b.warnings_and_limits || []).length ? h("ul", { class: "plain" }, b.warnings_and_limits.map((w) => h("li", null, chip("BEGRÄNSNING", "warn"), " ", w))) : null,
    details("Hela den citerade briefingen", briefingView(b)),
  ], { label: "briefing" }));
}
