/**
 * Rutt. 960 km ahead in 40 km columns inside the BWSC driving window (the night is
 * skipped by the API), rows ETA / GHI with its uncertainty / cloud / head wind /
 * cross wind / temperature / events, and one card per control stop with the
 * forecast at arrival. Every value is a forecast at the predicted arrival time.
 * @module views/route
 */
import { h, replace } from "../dom.js";
import { DASH, fmtNum, fmtUtc, fmtDuration, toMs } from "../format.js";
import { panel, kv, valueCell, numCell, textCell, kindChip, chip, stateBox, ageSpan, details, provFooter, errorPanel } from "../ui.js";
import { res, displayRoute, controlStops, session, setSession, signature } from "../store.js";
import { loadRoutes, loadRouteTable, loadAlerts, loadRouteGeojson, startDistance } from "../loaders.js";
import { sevChip } from "./alerts.js";

const KEYS = ["state", "routes", "progress", "routeTable", "alerts", "routeGeojson"];
/** Alerts are listed in a column when within half the 40 km column spacing (display grouping, not a physical limit). */
const EVENT_HALF_WINDOW_M = 20000;

export function create(root) {
  const speed = h("input", { type: "number", min: "10", max: "130", step: "1", value: session.speedKmh });
  const start = h("input", { type: "number", min: "0", step: "0.1", placeholder: "km", value: session.startDistanceKm });
  const hint = h("span", { class: "note" });
  const apply = () => {
    const sp = parseFloat(speed.value);
    if (!(sp >= 1 && sp <= 200)) { hint.textContent = "Ange en fart mellan 1 och 200 km/h."; return; }
    setSession({ speedKmh: sp, startDistanceKm: start.value });
    loadRouteTable(true);
    hint.textContent = "Beräknas om…";
  };
  const onKey = (e) => { if (e.key === "Enter") apply(); };
  speed.addEventListener("keydown", onKey); start.addEventListener("keydown", onKey);
  const controls = h("div", { class: "row", style: { marginBottom: "10px" } },
    h("div", { class: "field" }, h("label", null, "Antagen fart (km/h)"), speed),
    h("div", { class: "field" }, h("label", null, "Startavstånd (km)"), start),
    h("button", { class: "btn primary", onclick: apply }, "Beräkna om"), hint);
  const body = h("div");
  root.append(h("div", { class: "view-head" }, h("h1", null, "Rutt"),
    h("span", { class: "sub" }, "960 km framåt i 40 km-steg, bara inom körfönstret 08–17")), controls, body);
  let lastSig = "";
  return {
    update() {
      loadRoutes(); loadRouteGeojson(); loadRouteTable(); loadAlerts();
      const sd = startDistance();
      start.disabled = sd.source === "state";
      if (sd.source === "state") start.value = String(Math.round(sd.m / 100) / 10);
      start.placeholder = sd.source === "projection" ? `projicerat ${Math.round(sd.m / 100) / 10}` : "km";
      const sig = signature(KEYS, `${session.speedKmh}|${sd.source}${sd.m}`);
      if (sig === lastSig) return;
      lastSig = sig; hint.textContent = "";
      replace(body, layout(sd));
    },
    destroy() {},
  };
}

function layout(sd) {
  const wrap = h("div", { class: "route-view" });
  const dr = displayRoute();
  const r = res("routeTable");
  wrap.append(h("div", { class: "note" }, dr ? `Rutt: ${dr.info?.name || dr.id}${dr.assumed ? " (ingen aktiv rutt i state; första listade rutten används)" : ""}` : "Ingen rutt tillgänglig från GET /api/route."));

  if (r.status === "blocked") {
    const why = sd.m === null
      ? "Bilens läge längs rutten är okänt: ingen fix på rutten och inget startavstånd. Var bilen är gissas inte; ange ett startavstånd ovan för en hypotetisk tabell."
      : r.blockedReason;
    wrap.append(stateBox("unknown", "Ruttabellen är inte beräknad", why));
    wrap.append(stopCards(null, sd));
    return wrap;
  }
  if (sd.source === "operator") {
    wrap.append(h("div", { class: "banner warn", style: { borderRadius: "4px" } }, h("span", null, "HYPOTETISK"),
      h("small", null, `Startavståndet ${fmtNum(sd.m / 1000, 1)} km är inmatat av operatören; plattformen vet inte att bilen står där.`)));
  }
  if (r.status === "error") wrap.append(errorPanel(r));
  if (r.data === null) {
    if (r.status !== "error") wrap.append(stateBox("loading", "Hämtar ruttabellen…", h("code", null, r.endpoint || "GET /api/route/{id}/weather")));
    return wrap;
  }
  const t = r.data;
  const samples = t.samples || [];
  if (!samples.length) {
    wrap.append(stateBox("unknown", "Inga ruttpunkter", (t.notes || []).join(" ") || "GET /api/route/{id}/weather returnerade inga punkter."));
    wrap.append(stopCards(t, sd));
    return wrap;
  }
  wrap.append(panel(`Väder vid ankomst, ${fmtNum(samples[0].trajectory_point.distance_m / 1000, 0)}–${fmtNum(samples.at(-1).trajectory_point.distance_m / 1000, 0)} km`,
    [h("div", { class: "note", style: { marginBottom: "6px" } }, kindChip("forecast"),
      " Varje kolumn är prognosen vid beräknad ankomsttid, inte en observation. Lokal tid är API:ts tid för just den punkten. Håll muspekaren över ett värde för källa och modellkörning."),
    routeTable(t),
    details(h("span", { class: "faint" }, `${samples.length} punkter · ${t.provider || DASH} · beräknad `, ageSpan(t.generated_at_utc)),
      t.notes?.length ? [h("b", null, "Anmärkningar från API:t"), h("ul", { class: "plain" }, t.notes.map((n) => h("li", null, n)))] : null,
      assumptionsNode(t.assumptions))],
    { footer: provFooter(samples.find((s) => s.values?.ghi)?.values.ghi.provenance) }));
  wrap.append(stopCards(t, sd));
  return wrap;
}

/* ---------------------------------------------------------------- route table */

/** Local "HH:MM" and date from the API's ISO string with offset (zone is the API's, per point). */
function localParts(iso) {
  if (!iso || typeof iso !== "string" || iso.length < 16) return null;
  const off = (/([+-]\d\d:\d\d|Z)$/.exec(iso) || [])[1] || "";
  return { time: iso.slice(11, 16), date: iso.slice(0, 10), off: off === "Z" ? "+00:00" : off };
}

function trueHead(s) {
  const rw = s.relative_wind, v = s.trajectory_point?.speed_mps;
  return rw && Number.isFinite(rw.headwind_mps) && Number.isFinite(v) ? rw.headwind_mps - v : null;
}

function routeTable(t) {
  const samples = t.samples;
  const locals = t.local_arrival_times || [];
  const alerts = (res("alerts").data || []).filter((a) => Number.isFinite(a.distance_along_route_m));
  const etaMs = samples.map((s) => toMs(s.trajectory_point?.eta_utc));
  // A new day column: the API's local date changes from the previous column (the overnight stop lies between).
  const newDay = samples.map((_, i) => i > 0 && localParts(locals[i])?.date !== localParts(locals[i - 1])?.date);

  const rows = [
    ["ETA (lokal)", "Ankomsttid vid punkten i API:ts lokala tid för den punkten; UTC i verktygstipset.", (s, i) => {
      const lp = localParts(locals[i]);
      if (!lp) return etaMs[i] !== null ? h("span", { class: "tn", title: "lokal tid saknas från API:t" }, fmtUtc(etaMs[i]).slice(11)) : textCell(null, "ETA saknas");
      return h("span", { class: "tn", title: `${fmtUtc(etaMs[i])}\nlokal ${lp.date} ${lp.time} (UTC${lp.off})` }, h("b", null, lp.time),
        i === 0 || newDay[i] ? h("small", { class: "faint" }, ` ${lp.date.slice(8, 10)}/${lp.date.slice(5, 7)}`) : null);
    }],
    ["GHI", "Global horisontell instrålning, prognos (inte klarhimmel). Osäkerhet visas bara om API:t anger den.", (s) => {
      const m = s.values?.ghi;
      const u = m?.uncertainty;
      const unc = u && Number.isFinite(u.lower) && Number.isFinite(u.upper)
        ? h("small", { class: "faint", title: u.method || "" }, `${fmtNum(u.lower, 0)}–${fmtNum(u.upper, 0)}`)
        : u && Number.isFinite(u.standard_deviation) ? h("small", { class: "faint", title: u.method || "" }, `±${fmtNum(u.standard_deviation, 0)} (1σ)`)
          : m ? h("small", { class: "faint unc-missing", title: `Leverantören anger ingen osäkerhet. Ledtid ${fmtDuration(s.lead_time_s)}.` }, "osäkerhet saknas") : null;
      return h("span", { class: "stack" }, valueCell(m, { variable: "ghi", compactStale: true, absentReason: "ej i prognosen" }), unc);
    }],
    ["Moln", "Total molntäckning, prognos.", (s) => valueCell(s.values?.cloud_cover, { variable: "cloud_cover", compactStale: true, absentReason: "ej i prognosen" })],
    ["Motvind", "Sann vind längs färdriktningen (relativ motvind minus bilens fart). + = motvind, − = medvind.", (s) => {
      const v = trueHead(s);
      return numCell(v, "m/s", { digits: 1, reason: s.relative_wind ? "fart saknas" : "vind saknas", prov: s.values?.wind_speed_10m?.provenance });
    }],
    ["Sidvind", "Vindkomponent tvärs bilen. Sidan anger varifrån vinden kommer.", (s) => {
      const c = s.relative_wind?.crosswind_mps;
      if (!Number.isFinite(c)) return textCell(null, "vind saknas");
      return h("span", null, numCell(Math.abs(c), "m/s", { digits: 1, prov: s.values?.wind_speed_10m?.provenance }),
        Math.abs(c) >= 0.05 ? h("small", { class: "faint" }, c > 0 ? " från vänster" : " från höger") : null);
    }],
    ["Temperatur", "Lufttemperatur 2 m, prognos.", (s) => valueCell(s.values?.temperature_2m, { variable: "temperature_2m", compactStale: true, absentReason: "ej i prognosen" })],
    ["Händelser", `Ruttpunkt vid kolumnen och larm inom ±${EVENT_HALF_WINDOW_M / 1000} km (halva kolumnavståndet).`, (s) => {
      const d = s.trajectory_point?.distance_m;
      const wp = s.trajectory_point?.waypoint;
      const near = alerts.filter((a) => Math.abs(a.distance_along_route_m - d) <= EVENT_HALF_WINDOW_M);
      const kids = [];
      if (wp) kids.push(h("div", null, wp.kind === "control_stop" ? chip("KONTROLL", "watch") : null, " ", wp.name || wp.kind));
      for (const a of near) kids.push(h("div", { title: a.detail || "" }, sevChip(a.severity), " ", h("a", { href: "#/varningar" }, a.headline)));
      return kids.length ? kids : h("span", { class: "faint" }, DASH);
    }],
  ];

  const thead = h("thead", null, h("tr", null, h("th", { class: "rt-label" }, "km"),
    samples.map((s, i) => h("th", { class: `r${newDay[i] ? " new-day" : ""}${s.trajectory_point?.waypoint?.kind === "control_stop" ? " is-stop" : ""}`, title: newDay[i] ? "Ny dag: övernattning mellan kolumnerna" : undefined },
      newDay[i] ? h("small", { class: "night" }, "natt ▸") : null, fmtNum(s.trajectory_point.distance_m / 1000, 0)))));
  const tbody = h("tbody", null, rows.map(([label, title, cell]) => h("tr", null,
    h("th", { class: "rt-label", title }, label),
    samples.map((s, i) => h("td", { class: `r${newDay[i] ? " new-day" : ""}${s.trajectory_point?.waypoint?.kind === "control_stop" ? " is-stop" : ""}` }, cell(s, i))))));
  return h("div", { class: "tbl-wrap route-tbl" }, h("table", { class: "t" }, thead, tbody));
}

function assumptionsNode(a) {
  const ent = Object.entries(a || {});
  if (!ent.length) return h("div", { class: "note" }, "API:t angav inga antaganden.");
  const flat = [];
  for (const [k, v] of ent) {
    if (v && typeof v === "object" && !Array.isArray(v)) for (const [k2, v2] of Object.entries(v)) flat.push([`${k} · ${k2}`, v2]);
    else flat.push([k, v]);
  }
  return [h("b", null, "Antaganden från API:t"), kv(flat.map(([k, v]) => [k.replace(/_/g, " "), h("span", { style: { whiteSpace: "normal" } }, Array.isArray(v) ? v.join("; ") : String(v))]), "tight")];
}

/* ------------------------------------------------------------------ stop cards */

function stopCards(t, sd) {
  const cs = controlStops();
  const samples = t?.samples || [];
  const locals = t?.local_arrival_times || [];
  if (!cs.stops.length) {
    return panel("Kontrollstopp", stateBox("unknown", "Inga kontrollstopp att visa", `Källa: ${cs.source || DASH}.`));
  }
  const first = samples[0]?.trajectory_point?.distance_m, last = samples.at(-1)?.trajectory_point?.distance_m;
  const cards = cs.stops.map((st) => {
    const idx = samples.findIndex((s) => s.trajectory_point?.waypoint?.kind === "control_stop"
      && (s.trajectory_point.waypoint.name === st.name || Math.abs(s.trajectory_point.distance_m - st.cumulative_distance_m) < 1000));
    const s = idx >= 0 ? samples[idx] : null;
    const km = st.cumulative_distance_m / 1000;
    const passed = sd.m !== null && st.cumulative_distance_m < sd.m;
    let why = null;
    if (!s) {
      why = passed ? "redan passerat"
        : !t ? "ruttabellen är inte beräknad"
          : Number.isFinite(last) && st.cumulative_distance_m > last ? `bortom tabellens ${fmtNum(last / 1000, 0)} km`
            : Number.isFinite(first) && st.cumulative_distance_m < first ? "bakom tabellens start" : "ingen punkt från API:t";
    }
    const lp = s ? localParts(locals[idx]) : null;
    const eta = s ? toMs(s.trajectory_point.eta_utc) : null;
    const dwell = s?.trajectory_point?.waypoint?.mandatory_dwell_s ?? st.mandatory_dwell_s;
    return h("article", { class: `stop-card${passed ? " passed" : ""}` },
      h("h3", null, st.name || "Kontrollstopp", h("span", { class: "faint tn" }, ` km ${fmtNum(km, 0)}`)),
      kv([
        ["Ankomst", s ? h("span", { class: "tn", title: fmtUtc(eta) }, lp ? `${lp.date.slice(8, 10)}/${lp.date.slice(5, 7)} ${lp.time} (UTC${lp.off})` : fmtUtc(eta)) : textCell(null, why)],
        ["Uppehåll", Number.isFinite(dwell) ? fmtDuration(dwell) : textCell(null, "anges inte i rutten")],
        ["GHI", s ? valueCell(s.values?.ghi, { variable: "ghi", absentReason: "ej i prognosen" }) : textCell(null, why)],
        ["Moln", s ? valueCell(s.values?.cloud_cover, { variable: "cloud_cover", absentReason: "ej i prognosen" }) : textCell(null, why)],
        ["Temperatur", s ? valueCell(s.values?.temperature_2m, { variable: "temperature_2m", absentReason: "ej i prognosen" }) : textCell(null, why)],
        ["Vind", s ? valueCell(s.values?.wind_speed_10m, { variable: "wind_speed_10m", absentReason: "ej i prognosen" }) : textCell(null, why)],
      ], "tight"));
  });
  const note = cs.declaredCount != null && cs.declaredCount !== cs.stops.length
    ? h("div", { class: "note warn" }, `Rutten anger ${cs.declaredCount} kontrollstopp men ${cs.stops.length} har position.`) : null;
  return panel(`Kontrollstopp (${cs.stops.length})`, [note, h("div", { class: "stop-cards" }, cards),
    h("div", { class: "note" }, "Uppehållstiden läggs till efter ankomsten (API:ts ETA-semantik). Vädret gäller ankomsttiden.")]);
}
