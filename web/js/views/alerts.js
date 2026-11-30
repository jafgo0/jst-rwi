/**
 * Varningar. Hazard alerts ordered by when they reach the car (valid window, else
 * the route table ETA at the alert's distance), each with where (km + nearest named
 * place), impact (only what the evidence states in W/m², W or Wh), source and
 * confidence. Data alerts (position, data quality, provider) are a separate list.
 * Acknowledgement is stored in this browser only; a higher severity re-opens it.
 * @module views/alerts
 */
import { h, replace } from "../dom.js";
import { DASH, fmtNum, fmtUtc, fmtLocal, fmtLatLon, toMs, provenanceLines } from "../format.js";
import { panel, chip, withResource, stateBox, ageSpan, kindChip, table, details } from "../ui.js";
import { res, signature, notify, vehicleTimezone } from "../store.js";
import { prefs } from "../settings.js";
import { loadAlerts, loadHealth, loadRegulations, loadRoutes, loadRouteGeojson, loadRouteTable } from "../loaders.js";

const SEV_RANK = { critical: 0, warning: 1, watch: 2, info: 3 };
const SEV_SV = { critical: ["KRITISK", "crit"], warning: ["VARNING", "warn"], watch: ["BEVAKA", "watch"], info: ["INFO", "info"] };
const CAT_SV = {
  wind: "Vind", gust: "Byar", crosswind: "Sidvind", precipitation: "Nederbörd", thunderstorm: "Åska", visibility: "Sikt",
  heat: "Värme", irradiance_drop: "Instrålningsfall", energy_deficit: "Energiunderskott", data_quality: "Datakvalitet",
  position: "Position", provider: "Leverantör",
};
const DATA_CATS = new Set(["data_quality", "provider", "position"]);
const PLACE_KINDS = new Set(["start", "finish", "control_stop", "town", "waypoint"]);
const NOT_GIVEN = "anges inte av API:t";

/** Swedish severity chip. */
export function sevChip(sev) {
  const [t, c] = SEV_SV[sev] || [String(sev || "okänd").toUpperCase(), "info"];
  return chip(t, c);
}

/* ---------------------------------------------------------------- acknowledgement */

function ackMap() {
  try { const v = JSON.parse(prefs.get("ackAlerts", "{}") || "{}"); return v && typeof v === "object" ? v : {}; } catch { return {}; }
}
function setAck(id, sev) {
  const m = ackMap();
  if (sev === null) delete m[id]; else m[id] = sev;
  prefs.set("ackAlerts", JSON.stringify(m));
  notify();
}
/** Acknowledged at this or a higher severity (an escalation re-opens the alert). */
function isAcked(a, m) {
  const s = m[a.id];
  return s !== undefined && (SEV_RANK[a.severity] ?? 9) >= (SEV_RANK[s] ?? 9);
}

/* ------------------------------------------------------------------ when / where */

/** Route table samples ordered by distance, with numeric ETA. */
function tableSamples() {
  return (res("routeTable").data?.samples || [])
    .map((s) => ({ d: s.trajectory_point?.distance_m, eta: toMs(s.trajectory_point?.eta_utc), v: s.trajectory_point?.speed_mps }))
    .filter((s) => Number.isFinite(s.d) && s.eta !== null)
    .sort((a, b) => a.d - b.d);
}

/**
 * When the alert reaches the car: its valid window start, else the route table ETA at
 * its distance (counted back from the next sample at that sample's speed, so dwell and
 * the overnight stop before it are respected). null with a reason when neither exists.
 */
function whenFor(a, samples) {
  const vw = toMs(a.valid_window?.start_utc);
  if (vw !== null) return { ms: vw, how: "giltighetsfönstrets start (API)" };
  const d = a.distance_along_route_m;
  if (d === null || d === undefined) return { ms: null, how: "API:t anger varken giltighetsfönster eller ruttavstånd" };
  if (!samples.length) return { ms: null, how: `ruttabellen (ETA) är inte laddad: ${res("routeTable").blockedReason || res("routeTable").error?.message || "väntar"}` };
  const next = samples.find((s) => s.d >= d);
  if (!next) return { ms: null, how: `km ${fmtNum(d / 1000, 0)} ligger bortom tabellens ${fmtNum(samples.at(-1).d / 1000, 0)} km` };
  if (next.d === d || !(next.v > 0)) return { ms: next.eta, how: "ETA vid ruttpunkten (GET /api/route/{id}/weather)" };
  if (d < samples[0].d) return { ms: null, how: "punkten ligger bakom bilen" };
  return { ms: next.eta - ((next.d - d) / next.v) * 1000, how: "ETA interpolerad bakåt från nästa ruttpunkt vid konstant fart" };
}

function namedMarkers() {
  return (res("routeGeojson").data?.features || [])
    .filter((f) => f.geometry?.type === "Point" && f.properties?.name && PLACE_KINDS.has(f.properties.kind ?? f.properties.type))
    .map((f) => ({ name: f.properties.name, d: f.properties.cumulative_distance_m, lat: f.geometry.coordinates[1], lon: f.geometry.coordinates[0] }));
}

function haversineKm(lat1, lon1, lat2, lon2) {
  const r = Math.PI / 180, dLat = (lat2 - lat1) * r, dLon = (lon2 - lon1) * r;
  const x = Math.sin(dLat / 2) ** 2 + Math.cos(lat1 * r) * Math.cos(lat2 * r) * Math.sin(dLon / 2) ** 2;
  return 2 * 6371.0088 * Math.asin(Math.sqrt(x));
}

/** "km 412 · 23 km efter Tennant Creek", or a straight-line distance when only a location is given. */
function whereFor(a, markers) {
  const d = a.distance_along_route_m;
  const loc = a.location;
  if (d !== null && d !== undefined) {
    const withD = markers.filter((m) => Number.isFinite(m.d));
    let best = null;
    for (const m of withD) if (!best || Math.abs(m.d - d) < Math.abs(best.d - d)) best = m;
    const km = `km ${fmtNum(d / 1000, 0)}`;
    if (!best) return { text: km, sub: "ortsnamn saknas (rutt-GeoJSON ej laddad)" };
    const off = (d - best.d) / 1000;
    const rel = Math.abs(off) < 1 ? `vid ${best.name}` : `${fmtNum(Math.abs(off), 0)} km ${off > 0 ? "efter" : "före"} ${best.name}`;
    return { text: km, sub: rel };
  }
  if (loc) {
    let best = null, bestKm = Infinity;
    for (const m of markers) { const k = haversineKm(loc.latitude_deg, loc.longitude_deg, m.lat, m.lon); if (k < bestKm) { bestKm = k; best = m; } }
    return { text: fmtLatLon(loc.latitude_deg, loc.longitude_deg, 3), sub: best ? `${fmtNum(bestKm, 0)} km fågelväg från ${best.name}; ruttavstånd ${NOT_GIVEN}` : `ruttavstånd ${NOT_GIVEN}` };
  }
  return { text: null, sub: `plats ${NOT_GIVEN}` };
}

/** Evidence lines that state an energy quantity (W/m², W, kW, Wh). Nothing is derived here. */
function impactLines(a) {
  const unit = /-?\d+(?:\.\d+)?\s*(?:W\/m2|W\/m²|kWh|Wh|kW|W)(?![a-z/])/i;
  const key = /\b\w*_(?:wh|w|w_m2)=-?\d/i;
  return (a.evidence || []).filter((e) => unit.test(e) || key.test(e));
}

const IMPACT_VAR_SV = { ghi: "GHI", net_power: "nettoeffekt" };

/** Alert.impact (ADR 0018) as text; the sign is kept (negative = loss). */
function impactNode(a) {
  const im = a.impact;
  if (!im) return null;
  const v = im.unit === "W" && Math.abs(im.value) >= 1000 ? `${fmtNum(im.value / 1000, 2)} kW` : `${fmtNum(im.value, 0)} ${im.unit === "W/m2" ? "W/m²" : im.unit}`;
  return h("span", { title: provenanceLines(im.provenance).join("\n") },
    h("b", { class: "tn" }, (im.value > 0 ? "+" : "") + v), ` ${IMPACT_VAR_SV[im.variable] || im.variable}`,
    h("span", { class: "faint" }, ` · ${im.method} · `), kindChip(im.provenance?.kind, { short: true }));
}

/** Alert.confidence (ADR 0018): a probability only when one exists, otherwise the stated reason. */
function confidenceNode(a) {
  const c = a.confidence;
  if (!c) return h("span", { class: "faint" }, `${NOT_GIVEN} (larmtypen anger ingen)`);
  const cal = c.calibrated ? "kalibrerad" : "ej kalibrerad";
  if (c.probability === null || c.probability === undefined) {
    return h("span", null, h("span", { class: "faint" }, "ingen sannolikhet · "), c.note || c.method);
  }
  return h("span", { title: c.note || "" }, h("b", { class: "tn" }, `${fmtNum(c.probability * 100, 0)} %`),
    h("span", { class: "faint" }, ` · ${c.method}${c.sample_size ? `, n=${c.sample_size}` : ""} · ${cal}`));
}

/* ------------------------------------------------------------------------- view */

export function create(root) {
  const body = h("div");
  root.append(h("div", { class: "view-head" }, h("h1", null, "Varningar"),
    h("span", { class: "sub" }, "Vad som når bilen, när och var, och hälsan hos datan bakom")), body);
  let lastSig = "";
  return {
    update() {
      loadAlerts(); loadHealth(); loadRegulations(); loadRoutes(); loadRouteGeojson(); loadRouteTable();
      const sig = signature(["alerts", "health", "state", "regulations", "routeGeojson", "routeTable"], `${prefs.get("ackAlerts", "")}|${Math.floor(Date.now() / 60e3)}`);
      if (sig === lastSig) return;
      lastSig = sig;
      replace(body, layout());
    },
    destroy() {},
  };
}

function layout() {
  const r = res("alerts");
  const { tz } = vehicleTimezone();
  const main = withResource(r, (list) => {
    const acks = ackMap();
    const samples = tableSamples();
    const markers = namedMarkers();
    const rows = list.map((a) => ({ a, when: whenFor(a, samples), where: whereFor(a, markers), acked: isAcked(a, acks) }));
    const hazards = rows.filter((x) => !DATA_CATS.has(x.a.category) && !x.acked)
      .sort((x, y) => (x.when.ms ?? Infinity) - (y.when.ms ?? Infinity) || (SEV_RANK[x.a.severity] ?? 9) - (SEV_RANK[y.a.severity] ?? 9));
    const data = rows.filter((x) => DATA_CATS.has(x.a.category) && !x.acked)
      .sort((x, y) => (SEV_RANK[x.a.severity] ?? 9) - (SEV_RANK[y.a.severity] ?? 9) || (toMs(y.a.issued_at_utc) ?? 0) - (toMs(x.a.issued_at_utc) ?? 0));
    const acked = rows.filter((x) => x.acked);
    const out = [];
    out.push(panel(`Väderrisker längs rutten (${hazards.length})`, hazards.length
      ? hazards.map((x) => alertCard(x, tz))
      : stateBox("", "Inga aktiva väderrisker", "GET /api/alerts har ingen okvitterad risk. Tom lista betyder att ingen regel slog till; den bevisar inte att datan bakom reglerna är komplett eller färsk. Se datalarm och leverantörshälsa."),
    { right: h("span", { class: "note" }, "sorterat efter när det når bilen") }));
    out.push(panel(`Datalarm (${data.length})`, data.length
      ? data.map((x) => alertCard(x, tz))
      : stateBox("", "Inga datalarm", "Inga aktiva larm om position, datakvalitet eller leverantörer.")));
    if (acked.length) {
      out.push(h("details", { class: "acked" }, h("summary", null, `Kvitterade (${acked.length})`),
        acked.map((x) => alertCard(x, tz))));
    }
    out.push(h("div", { class: "note" }, "Kvittering sparas bara i den här webbläsaren. Ett larm som höjs i allvarlighet visas igen."));
    return out;
  }, { label: "varningar" });
  return h("div", { class: "alerts-grid" }, h("div", { class: "alerts-main" }, main),
    h("div", { class: "alerts-side" }, healthPanel(), regulationsNote()));
}

/** One alert: what, when, where, impact, source/confidence, action, details. */
function alertCard({ a, when, where, acked }, tz) {
  const impact = impactLines(a);
  const p = a.provenance;
  const whenNode = when.ms === null
    ? h("span", { class: "val missing" }, h("span", { class: "n" }, "tid okänd"), h("span", { class: "why" }, when.how))
    : h("span", { title: `${fmtUtc(when.ms)}\n${when.how}` }, h("b", { class: "tn" }, tz ? fmtLocal(when.ms, tz) : fmtUtc(when.ms)),
      h("span", { class: "faint" }, tz ? ` · ${fmtUtc(when.ms).slice(11)}` : " (lokal tid okänd: position saknas)"),
      a.valid_window?.end_utc ? h("span", { class: "faint" }, ` → ${tz ? fmtLocal(a.valid_window.end_utc, tz, { timeOnly: true }) : fmtUtc(a.valid_window.end_utc)}`) : null);
  const mapHref = a.location ? `#/karta?lat=${a.location.latitude_deg.toFixed(5)}&lon=${a.location.longitude_deg.toFixed(5)}&label=${encodeURIComponent(CAT_SV[a.category] || a.category)}` : null;
  const ackBtn = acked
    ? h("button", { class: "btn sm", onclick: () => setAck(a.id, null) }, "Ångra kvittering")
    : h("button", { class: "btn sm primary", onclick: () => setAck(a.id, a.severity), title: "Sparas bara i den här webbläsaren" }, "Kvittera");
  return h("article", { class: `alert sev-${a.severity}${acked ? " is-acked" : ""}` },
    h("h3", null, sevChip(a.severity), chip(CAT_SV[a.category] || a.category, DATA_CATS.has(a.category) ? "mute" : "info"), h("span", null, a.headline)),
    h("dl", { class: "alert-facts" },
      h("dt", null, "När"), h("dd", null, whenNode),
      h("dt", null, "Var"), h("dd", null, where.text ? h("b", { class: "tn" }, where.text) : null, h("span", { class: where.text ? "faint" : "val missing" }, where.text ? ` · ${where.sub}` : where.sub)),
      h("dt", null, "Påverkan"), h("dd", null, impactNode(a) || (impact.length ? impact.map((t, i) => [i ? "; " : "", h("span", { class: "tn" }, t)])
        : h("span", { class: "faint" }, `i W/m² eller W ${NOT_GIVEN}`))),
      h("dt", null, "Källa"), h("dd", null, p ? [kindChip(p.kind, { short: true }), " ", `${p.provider || DASH}/${p.dataset || DASH}`, p.processing ? h("span", { class: "faint" }, ` · ${p.processing}`) : null] : h("span", { class: "faint" }, NOT_GIVEN)),
      h("dt", null, "Konfidens"), h("dd", null, confidenceNode(a))),
    a.recommended_action ? h("div", { class: "act" }, h("b", null, "Åtgärd: "), a.recommended_action) : null,
    h("div", { class: "alert-actions" }, ackBtn, mapHref ? h("a", { class: "btn sm", href: mapHref }, "Visa på kartan")
      : h("span", { class: "note" }, "Ingen position i larmet; kan inte visas på kartan.")),
    details(h("span", { class: "faint" }, `utfärdat ${fmtUtc(a.issued_at_utc)}`),
      h("div", null, a.detail),
      a.evidence?.length ? [h("b", null, "Underlag"), h("ul", { class: "plain" }, a.evidence.map((e) => h("li", null, h("code", null, e))))] : h("div", { class: "note" }, "Inget underlag angivet."),
      h("div", { class: "note" }, "Utfärdat ", ageSpan(a.issued_at_utc), " sedan · id ", h("code", null, a.id)),
      p ? h("ul", { class: "prov-lines" }, provenanceLines(p).map((l) => h("li", null, l))) : null));
}

function healthPanel() {
  const r = res("health");
  return panel("Leverantörshälsa", withResource(r, (hl) => [
    h("div", { style: { marginBottom: "6px" } }, "API-status ", chip(String(hl.status).toUpperCase(), hl.status === "ok" ? "ok" : "warn"), h("span", { class: "note" }, `  v${hl.version}`)),
    hl.providers.length ? table([
      { h: "Leverantör", cell: (p) => p.provider },
      { h: "Läge", cell: (p) => (p.reachable ? chip("NÅS", "ok") : chip("NÅS INTE", "crit")) },
      { h: "Svarstid", cls: "r", cell: (p) => (p.latency_ms != null ? `${fmtNum(p.latency_ms, 0)} ms` : DASH) },
      { h: "Kollad", cell: (p) => ageSpan(p.checked_at_utc, { limitS: 300 }) },
      { h: "Meddelande", cell: (p) => p.message || DASH },
    ], hl.providers) : stateBox("unknown", "Inga leverantörer rapporterade", "GET /api/health listar ingen leverantör."),
    h("div", { class: "note" }, "'Kollad' blir STALE efter 5 min (gränssnittets standard; API:t anger ingen gräns)."),
  ], { label: "hälsa" }));
}

/** What the regulations do not publish or are silent on, so a quiet list is not read as "all clear". */
function regulationsNote() {
  const r = res("regulations");
  return panel("Vad larmen inte täcker (reglemente)", withResource(r, (g) => [
    h("div", { class: "note" }, `BWSC 2027-reglementet ${g.version || ""}${g.read_on ? ", läst " + g.read_on : ""}. Larmen använder bara gränser som plattformen har verifierat; paragrafnummer står i larmtexten där backend citerar dem.`),
    h("h3", { style: { margin: "8px 0 4px" } }, "Inte publicerat än"), h("ul", { class: "plain" }, (g.not_yet_published || []).map((t) => h("li", null, t))),
    h("h3", { style: { margin: "8px 0 4px" } }, "Reglementet säger inget om"), h("ul", { class: "plain" }, (g.silent_in_regulations || []).map((t) => h("li", null, t))),
  ], { label: "reglemente" }), { footer: r.data?.url ? h("footer", { class: "prov" }, "Källa: ", r.data.url) : null });
}
