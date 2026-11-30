/**
 * System / Översikt: sensorer (ombord via kantspoolen), väderkällornas
 * färskhet, Starlink, arkiv och ML, och en händelselogg. Allt som API:t inte exponerar visas som "ej
 * ansluten" eller "ej exponerad av API:t", aldrig som påhittade värden.
 * @module views/system
 */
import { h, replace } from "../dom.js";
import { DASH, fmtNum, fmtUtc, fmtDuration, toMs } from "../format.js";
import { panel, kv, chip, textCell, numCell, stateBox, table, details, ageSpan, withResource } from "../ui.js";
import { res, signature, events } from "../store.js";
import { loadState, loadHealth, loadArchive, loadMlScores, loadSatelliteStatus, loadSensors } from "../loaders.js";

const KEYS = ["state", "health", "archive", "mlScores", "satStatus", "sensors"];
const ONBOARD = "jst-onboard";

export function create(root) {
  const body = h("div");
  root.append(h("div", { class: "view-head" }, h("h1", null, "System · Översikt"),
    h("span", { class: "sub" }, "Sensorer, källor, länk, arkiv och vad som hänt under sessionen")), body);
  let lastSig = "";
  return {
    update() {
      loadState(); loadHealth(); loadArchive(); loadMlScores(); loadSatelliteStatus(); loadSensors();
      const sig = signature(KEYS, `${events.length}|${events[0]?.atMs ?? 0}`);
      if (sig === lastSig) return;
      lastSig = sig;
      replace(body, h("div", null,
        sensorPanel(),
        h("div", { class: "grid", style: { gridTemplateColumns: "minmax(0, 1fr) minmax(0, 1fr)" } }, sourcesPanel(), starlinkPanel()),
        h("div", { class: "grid", style: { gridTemplateColumns: "minmax(0, 1fr) minmax(0, 1fr)" } }, archivePanel(), eventPanel())));
    },
    destroy() {},
  };
}

const n0 = (v) => (Number.isFinite(v) ? v.toLocaleString("sv-SE") : DASH);
const fmtBytes = (b) => (!Number.isFinite(b) ? null : b < 1e6 ? `${fmtNum(b / 1e3, 0)} kB` : `${fmtNum(b / 1e6, 1)} MB`);
const statusChip = (text, cls, title) => chip(text, cls, title);

/* ------------------------------------------------------------- sensorer */

function sensorPanel() {
  const st = res("state");
  const health = res("health").data;
  const gpsLimit = health?.freshness_limits_s?.gps ?? null;
  const fix = st.data?.fix || null;
  const fixAgeS = fix?.received_at_utc ? (Date.now() - toMs(fix.received_at_utc)) / 1000 : null;

  let gpsStatus;
  if (st.status === "error" && !st.data) gpsStatus = statusChip("FEL", "crit", st.error?.message || "");
  else if (!st.data) gpsStatus = statusChip("LADDAR", "mute");
  else if (!fix) gpsStatus = statusChip("INGEN FIX", "warn", "POSITION_UNKNOWN");
  else if (st.data.suspect_fix) gpsStatus = statusChip("MISSTÄNKT", "warn", "API:t flaggar fixen som misstänkt");
  else if (gpsLimit != null && fixAgeS != null && fixAgeS > gpsLimit) gpsStatus = statusChip("INAKTUELL", "warn", `äldre än ${gpsLimit} s (gräns från API:t)`);
  else gpsStatus = statusChip("OK", "ok");

  const onboard = (res("archive").data?.coverage?.providers || []).find((p) => p.provider === ONBOARD);
  const sr = res("sensors");
  const sd = sr.data;
  const byStream = new Map((sd?.sensors || []).map((s) => [s.stream, s]));
  const onboardRow = (stream, name, primary) => sensorRow(sr, byStream.get(stream), name, primary);
  const extra = (sd?.sensors || []).filter((s) => !KNOWN_STREAMS.includes(s.stream));
  const rows = [
    { name: "GPS / position", value: fix ? h("span", null, `${fix.mode || "?"} · ${fix.source || "?"}`, fix.satellites != null ? h("span", { class: "dim" }, ` · ${fix.satellites} sat`) : null) : textCell(null, "ingen fix"),
      rate: textCell(null, "ej exponerad av API:t"), seen: fix?.received_at_utc ? ageSpan(fix.received_at_utc, gpsLimit != null ? { limitS: gpsLimit, limitSource: "api" } : {}) : textCell(null, "aldrig"), status: gpsStatus },
    onboardRow(ML01_STREAM, "EKO ML-01 (pyranometer)", ["irradiance_wm2"]),
    onboardRow(AIRMAR_STREAM, "Airmar 200WX (väder)", ["air_temperature_degc", "true_wind_speed_mps"]),
    ...extra.map((s) => sensorRow(sr, s, s.label, [])),
    { name: "MPPT", value: textCell(null, "ej ansluten"), rate: DASH, seen: DASH, status: statusChip("EJ ANSLUTEN", "mute") },
    { name: "Starlink", value: textCell(null, "ej ansluten"), rate: DASH, seen: DASH, status: statusChip("EJ ANSLUTEN", "mute") },
  ];
  return panel("Sensorer", [
    table([
      { h: "Sensor", cell: (r) => h("b", null, r.name) },
      { h: "Värde", cell: (r) => r.value },
      { h: "Takt", cell: (r) => r.rate },
      { h: "Senast sedd", cell: (r) => r.seen },
      { h: "Status", cell: (r) => r.status },
    ], rows, { detail: (r) => r.detail || null }),
    details(onboard ? `${n0(onboard.value_count)} ombordvärden i arkivet` : "Ombordtelemetri",
      h("div", { class: "note" }, "Värde, takt och senast sedd för EKO ML-01 och Airmar läses ur kantspoolen (",
        h("code", null, sd?.spool_path || "sensors.sqlite3"), ") via ", h("code", null, "GET /api/telemetry/sensors"),
        ". Värdena är råa 1 s-fönstermedel: QC-flaggor och ML-01:s nivågrind sätts först när fönstret arkiveras, så de visas som ej validerade."),
      sd ? h("div", { class: "note" }, sd.onboard_enabled ? "Ombordläsaren är påslagen i backend." : "Ombordläsaren är avstängd i backend (onboard_sensors_enabled = false); spoolen fylls inte av denna process.",
        sd.spool_exists ? "" : " Spoolfilen finns inte.", sd.spool_error ? ` Spoolfel: ${sd.spool_error}` : "",
        ` Inaktuell efter ${fmtDuration(sd.stale_limit_s)} (gräns från API:t).`) : null,
      h("div", { class: "note" }, "Arkivet under leverantören ", h("code", null, ONBOARD),
        onboard ? `: ${n0(onboard.series_count)} serier, ${n0(onboard.value_count)} värden.` : ": inga värden i arkivet än."),
      fix ? h("div", { class: "note" }, `Fix: kvalitet ${fix.fix_quality ?? DASH}, noggrannhet ${fix.accuracy_m != null ? fmtNum(fix.accuracy_m, 0) + " m" : DASH}, GPS-tid ${fix.gps_time_utc ? fmtUtc(fix.gps_time_utc, { seconds: true }) : DASH}.`) : null),
  ]);
}

const ML01_STREAM = "eko-ml01";
const AIRMAR_STREAM = "airmar-200wx";
const KNOWN_STREAMS = [ML01_STREAM, AIRMAR_STREAM];
const UNIT_SV = { "W/m2": "W/m²", degC: "°C", deg: "°", "%": "%" };
const unitSv = (u) => (u == null ? "" : UNIT_SV[u] ?? u);

/** One on-board sensor row from GET /api/telemetry/sensors; nothing is shown that the spool did not hold. */
function sensorRow(sr, s, name, primaryKeys) {
  if (!s) {
    const status = sr.status === "error" && !sr.data ? statusChip("FEL", "crit", sr.error?.message || "")
      : !sr.data ? statusChip("LADDAR", "mute") : statusChip("OKÄND", "mute", "API:t listade inte strömmen");
    const why = sr.status === "error" ? "sensorstatus ej nåbar" : "laddar";
    return { name, value: textCell(null, why), rate: DASH, seen: DASH, status };
  }
  const limit = res("sensors").data?.stale_limit_s;
  const vals = s.values || [];
  const shown = (primaryKeys.length ? primaryKeys.map((k) => vals.find((v) => v.key === k)).filter(Boolean) : vals.slice(0, 2));
  const cell = (v) => numCell(v.value, unitSv(v.unit), { digits: 1, prov: s.provenance, quality: s.quality, extra: [v.key, "rått spoolfönster, ej validerat"] });
  let status;
  if (!s.window_count) status = s.configured ? statusChip("INGA DATA", "warn", "Konfigurerad men inga fönster i spoolen") : statusChip("EJ KONFIGURERAD", "mute", "Inget serienummer satt i backend");
  else if (s.stale) status = statusChip("INAKTUELL", "warn", `äldre än ${fmtDuration(limit)} (gräns från API:t)`);
  else status = statusChip("LEVERERAR", "ok", "Nya fönster i spoolen; värdena är ej validerade");
  return {
    name: h("span", null, name, s.serial ? h("span", { class: "dim" }, ` · ${s.serial}`) : null),
    value: shown.length ? h("span", null, shown.flatMap((v, i) => (i ? [" · ", cell(v)] : [cell(v)])), " ", chip("EJ VALIDERAD", "mute", "QC sätts vid arkivering")) : textCell(null, s.window_count ? "inga värden i fönstret" : "inga fönster"),
    rate: s.window_count ? textCell(`${fmtNum(s.windows_per_s, 2)} /s`, null, `${s.recent_window_count} fönster senaste ${s.recent_span_s} s; ${n0(s.window_count)} i spoolen`) : textCell(null, "inga fönster"),
    seen: s.last_end_utc ? ageSpan(s.last_end_utc, Number.isFinite(limit) ? { limitS: limit, limitSource: "api" } : {}) : textCell(null, "aldrig"),
    status,
    detail: vals.length ? details(`alla ${vals.length} värden i senaste fönstret`,
      kv(vals.map((v) => [v.key, numCell(v.value, unitSv(v.unit), { digits: 2, reason: "ingen enhet" })]), "tight"),
      h("div", { class: "note" }, `${s.sample_count ?? DASH} sampel i senaste fönstret`,
        s.fix_method ? `, position via ${s.fix_method}` : "", s.satellites != null ? `, ${s.satellites} sat` : "",
        s.notes?.length ? `. Noter: ${s.notes.join("; ")}` : "", "."),
      Object.keys(s.forwarded || {}).length ? h("div", { class: "note" }, "Vidarebefordrat: ",
        Object.entries(s.forwarded).map(([sink, o]) => `${sink} (${Object.entries(o).map(([k, n]) => `${k} ${n0(n)}`).join(", ")})`).join("; ")) : null) : null,
  };
}

/* ------------------------------------------------------ väderkällor */

function sourcesPanel() {
  const hr = res("health");
  const providers = withResource(hr, (d) => {
    const list = d.providers || [];
    if (!list.length) return stateBox("unknown", "Inga leverantörer rapporterade", d.network_enabled === false ? "Nätverk är avstängt i backend." : "API:t listade inga leverantörer.");
    return table([
      { h: "Källa", cell: (p) => h("b", null, p.provider) },
      { h: "Nåbar", cell: (p) => (p.reachable ? chip("JA", "ok") : chip("NEJ", "crit", p.message || "")) },
      { h: "Latens", cell: (p) => numCell(p.latency_ms, "ms", { digits: 0, reason: "ej mätt" }) },
      { h: "Kontrollerad", cell: (p) => (p.checked_at_utc ? ageSpan(p.checked_at_utc) : textCell(null, "aldrig")) },
      { h: "Nästa körning", cell: () => textCell(null, "ej angiven av API:t") },
    ], list, { detail: (p) => (p.message && !p.reachable ? h("div", { class: "note" }, p.message) : null) });
  }, { label: "hälsa" });

  const sr = res("satStatus");
  const sat = withResource(sr, (d) => {
    if (!d.available) return stateBox("unknown", `${d.satellite || "Satellit"} ej tillgänglig`, d.message || "ingen orsak angiven");
    const next = d.latest_slot_utc && Number.isFinite(d.cadence_s) ? toMs(d.latest_slot_utc) + d.cadence_s * 1000 : null;
    return [
      kv([
        [`${d.satellite} senaste slot`, h("span", null, fmtUtc(d.latest_slot_utc), " (", ageSpan(d.latest_slot_utc), ")")],
        ["Nominell kadens", textCell(Number.isFinite(d.cadence_s) ? fmtDuration(d.cadence_s) : null, "ej angiven")],
        ["Nästa förväntade slot", next != null ? h("span", null, fmtUtc(next), " ", chip("HÄRLEDD", "mute", "senaste slot + nominell kadens; publiceringen sker med fördröjning")) : textCell(null, "kan ej härledas")],
        ["Ruttens rutor per slot", textCell(`${(d.tiles_for_route || []).length} st, ${fmtNum((d.bytes_per_slot ?? 0) / 1e6, 1)} MB`)],
      ], "tight"),
      details("Förbehåll och källa", d.caveat ? h("div", { class: "note" }, d.caveat) : null, h("div", { class: "note" }, d.attribution || "")),
    ];
  }, { label: "satellitstatus" });

  return panel("Väderkällor: färskhet", [providers,
    h("h3", { style: { margin: "10px 0 4px" } }, "Satellit"), sat,
    details("Om nästa körning",
      h("div", { class: "note" }, "NWP-leverantörernas körschema exponeras inte (update_interval_s saknas i /api/weather/providers), så nästa modellkörning visas inte. Satellitens nästa slot är härledd ur kadensen, inte rapporterad."),
      hr.data?.freshness_limits_s ? h("div", { class: "note" }, `Färskhetsgränser: observation ${fmtDuration(hr.data.freshness_limits_s.observation)}, prognos ${fmtDuration(hr.data.freshness_limits_s.forecast)}, GPS ${fmtDuration(hr.data.freshness_limits_s.gps)}.`) : null)]);
}

/* ------------------------------------------------------------- Starlink */

function starlinkPanel() {
  return panel("Starlink", [
    stateBox("unknown", "Ej ansluten", "Ingen Starlink-endpoint finns i API:t, så latens och dataförbrukning visas inte."),
    kv([["Latens", textCell(null, "ej ansluten")], ["Data använd", textCell(null, "ej ansluten")]], "tight"),
  ]);
}

/* ------------------------------------------------------- arkiv och ML */

function archivePanel() {
  const ar = res("archive");
  const archive = withResource(ar, (d) => {
    if (!d.available) return stateBox("error", "Arkivet ej tillgängligt", d.message || "ingen orsak angiven");
    const c = d.coverage || {};
    return [
      kv([
        ["Prognos / observation", textCell(`${n0(c.forecast_value_count)} / ${n0(c.observation_value_count)} värden`)],
        ["Par prognos/observation", textCell(n0(c.pairs?.pair_count ?? 0))],
        ["Giltighetstid", textCell(c.earliest_valid_time_utc ? `${fmtUtc(c.earliest_valid_time_utc, { dateOnly: true })} – ${fmtUtc(c.latest_valid_time_utc, { dateOnly: true })}` : null, "tomt")],
        ["Storlek", textCell(fmtBytes(c.file_size_bytes), "ej angiven")],
        ["Insamling", d.capture_enabled ? h("span", null, chip("PÅ", "ok"), ` var ${fmtDuration(d.capture_interval_s)}`) : chip("AV", "warn")],
      ], "tight"),
      details(`${(c.providers || []).length} leverantörer`, table([
        { h: "Leverantör", cell: (p) => p.provider },
        { h: "Serier", cell: (p) => n0(p.series_count) },
        { h: "Värden", cell: (p) => n0(p.value_count) },
      ], c.providers || []), h("div", { class: "note" }, h("code", null, c.path || ""), ` · schema ${c.schema_version ?? DASH}`)),
    ];
  }, { label: "arkiv" });

  const ml = withResource(res("mlScores"), (list) => {
    if (!list.length) return kv([["ML-modeller", textCell(null, "ingen tränad än")]], "tight");
    const latest = list[list.length - 1];
    return kv([
      ["ML-modeller", textCell(`${list.length} versioner, ${new Set(list.map((m) => m.variable)).size} variabler`)],
      ["Senaste", h("span", null, h("code", null, latest.model_version), ` (${latest.variable}, stopp ${fmtUtc(latest.training_cutoff_utc, { dateOnly: true })})`)],
    ], "tight");
  }, { label: "ML-modeller" });

  return panel("Arkiv och ML", [archive, h("h3", { style: { margin: "10px 0 4px" } }, "ML"), ml,
    h("div", { class: "note" }, h("a", { href: "#/system/arkiv" }, "Arkivdetaljer"), " · ", h("a", { href: "#/verifiering" }, "Modellversioner"))]);
}

/* ------------------------------------------------------- händelselogg */

const EVENT_CHIP = { error: ["FEL", "crit"], ok: ["ÅTER", "ok"], info: ["INFO", "info"] };

function eventPanel() {
  const body = events.length
    ? table([
      { h: "Tid (UTC)", cell: (e) => fmtUtc(e.atMs, { seconds: true }) },
      { h: "", cell: (e) => { const [t, c] = EVENT_CHIP[e.kind] || [e.kind, "mute"]; return chip(t, c); } },
      { h: "Händelse", cell: (e) => e.text },
    ], events, { maxHeight: "320px" })
    : stateBox("unknown", "Inga händelser än", "Inga anrop har fallerat och positionskällan har inte bytts sedan sidan laddades.");
  return panel("Händelselogg (denna webbläsarsession)", [body,
    details(null, h("div", { class: "note" }, "Backend har ingen händelselogg. Listan visar bara vad den här fliken själv sett: endpoints som slutat eller börjat svara, och byte av positionskälla. Den töms vid omladdning."))]);
}
