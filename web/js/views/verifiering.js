/**
 * Verifiering: hur bra var prognoserna? Uppmätt fel mot arkiverade
 * observationer per ledtid och modell, ML-modellversioner, och NASA:s
 * satellitbild (SatCORPS) samt historisk GHI-bias mot SILO.
 * Ingen siffra här är ett noggrannhetspåstående om inte API:t räknat fram den
 * ur par; källor som saknas visas som "ej ansluten", aldrig som syntetisk data.
 * @module views/verifiering
 */
import { h, replace } from "../dom.js";
import { DASH, fmtNum, fmtUtc, fmtDuration, varLabel, varUnit } from "../format.js";
import { panel, kv, numCell, textCell, kindChip, chip, stateBox, table, details, ageSpan, withResource, positionUnknown } from "../ui.js";
import { res, signature, notify, displayRoute } from "../store.js";
import { loadArchive, loadVerification, loadSatcorps, loadGhiBias, loadMlScores, loadTruthVerification, loadBsrn } from "../loaders.js";
import { MIN_SAMPLES, qualityState, qualitySignature, isProvisional } from "./forecastquality.js";

const KEYS = ["state", "routes", "archive", "verification", "satcorps", "ghiBias", "mlScores", "truthVerification", "bsrn"];

export function create(root) {
  const body = h("div");
  root.append(h("div", { class: "view-head" }, h("h1", null, "Verifiering"),
    h("span", { class: "sub" }, "Prognos mot mätning i efterhand, modellversioner och NASA:s bild av molnen vid bilen")), body);
  let lastSig = "";
  return {
    update() {
      loadArchive(); loadVerification({ days: qualityState.days, routeId: displayRoute()?.id || "", segmentKm: segState.km }); loadSatcorps(); loadGhiBias();
      loadMlScores(); loadTruthVerification(); loadBsrn();
      const sig = signature(KEYS, `${qualitySignature()}|${JSON.stringify(segState)}`);
      if (sig === lastSig) return;
      lastSig = sig;
      replace(body, h("div", null,
        leadPanel(),
        h("div", { class: "grid", style: { gridTemplateColumns: "minmax(0, 1fr) minmax(0, 1fr)" } }, segmentPanel(), energyPanel()),
        mlPanel(),
        h("div", { class: "grid", style: { gridTemplateColumns: "minmax(0, 1fr) 360px" } }, nasaPanel(), satcorpsPanel())));
    },
    destroy() {},
  };
}

/* ----------------------------------------------------------------- helpers */

const n0 = (v) => (Number.isFinite(v) ? v.toLocaleString("sv-SE") : DASH);
const unitLabel = (u) => (u === "W/m2" || u === "W/m^2" ? "W/m²" : u === "degC" ? "°C" : u === "percent" ? "%" : u === "deg" ? "°" : u || "");
const bucketLabel = ([lo, hi]) => `${fmtNum(lo / 3600, 0)}–${fmtNum(hi / 3600, 0)} h`;

const select = (options, value, onchange) => h("select", { class: "ctl", onchange },
  options.map(([v, t]) => h("option", { value: v, selected: String(v) === String(value) ? "" : null }, t)));

/** Skill mot persistens med tecken. Negativ = sämre än att anta att inget ändras. */
function skillNode(skill) {
  if (skill === null || skill === undefined || !Number.isFinite(skill)) return textCell(null, "ingen persistensreferens");
  const txt = (skill > 0 ? "+" : skill < 0 ? "−" : "") + fmtNum(Math.abs(skill), 2);
  if (skill < 0) return h("span", null, chip("SÄMRE ÄN PERSISTENS", "crit"), " ", h("b", { class: "num", style: { color: "var(--crit)" } }, txt));
  if (skill > 0) return h("span", null, chip("SLÅR PERSISTENS", "ok"), " ", h("b", { class: "num" }, txt));
  return h("span", null, chip("LIKA MED PERSISTENS", "mute"), " ", h("b", { class: "num" }, txt));
}

/** En verifieringscell: MAE med enhet, n, PRELIMINÄR under MIN_SAMPLES, skill med tecken. */
function scoreCell(sc) {
  if (!sc) return textCell(null, "inga par");
  const prov = isProvisional(sc);
  const dec = Math.abs(sc.mean_absolute_error ?? 0) < 10 ? 2 : 1;
  const u = unitLabel(sc.unit || varUnit(sc.variable));
  const f = (v) => (v == null ? DASH : fmtNum(v, dec));
  return h("div", { class: prov ? "provisional" : "" },
    h("div", null, h("span", { class: "dim" }, "MAE "), numCell(sc.mean_absolute_error, u, { digits: dec, reason: "ingen MAE" })),
    h("div", null, h("span", { class: "dim" }, `n = ${sc.sample_count} `),
      prov ? chip(`PRELIMINÄR (<${MIN_SAMPLES})`, "warn", `Färre än ${MIN_SAMPLES} par prognos/observation: inget belägg för träffsäkerhet`) : chip(`n ≥ ${MIN_SAMPLES}`, "mute")),
    h("div", null, skillNode(sc.skill_vs_persistence)),
    details(null, h("div", { class: "note" }, `bias ${f(sc.bias)} ${u} · RMSE ${f(sc.root_mean_square_error)} ${u} · persistens-MAE ${f(sc.persistence_mae)} ${u}`)));
}

/** Varför arkiverade prognoser går eller inte går att poängsätta (archive coverage.pairs). */
function pairsWhy(coverage) {
  const p = coverage?.pairs;
  if (!p) return textCell(null, "arkivets parstatistik är inte laddad");
  const li = [];
  if (p.unmatched_forecasts > 0) li.push(h("li", null, h("b", null, `${n0(p.unmatched_forecasts)} prognoser väntar`), " på en observation att matchas mot (t.ex. har tiden de förutsäger inte kommit än). De blir poängsättningsbara av sig själva."));
  if (p.dropped_no_init_time > 0) li.push(h("li", null, h("b", null, `${n0(p.dropped_no_init_time)} kan aldrig poängsättas`), ": modellen publicerar ingen körtid, så ledtiden är okänd (docs/science/capture.md)."));
  if (p.dropped_recorded_after_valid > 0) li.push(h("li", null, h("b", null, `${n0(p.dropped_recorded_after_valid)} uteslöts av läckageskyddet`), ": de sparades efter tiden de förutsäger."));
  if (p.dropped_negative_lead > 0) li.push(h("li", null, h("b", null, `${n0(p.dropped_negative_lead)} hade negativ ledtid`), " och uteslöts."));
  if (p.dropped_duplicate_run > 0) li.push(h("li", null, h("b", null, `${n0(p.dropped_duplicate_run)} var dubbletter`), ": samma körning hämtad både live och via backfill (ADR 0019); live-kopian poängsattes."));
  return h("div", null,
    h("div", { class: "note" }, `${n0(p.pair_count)} par av ${n0(p.forecast_values_considered)} prövade prognosvärden (inom ${fmtNum((p.max_separation_m ?? 0) / 1000, 0)} km och ${fmtNum((p.max_time_offset_s ?? 0) / 60, 0)} min från en observation).`),
    li.length ? h("ul", { class: "plain" }, li) : h("div", { class: "note" }, "API:t angav inga uteslutningsorsaker."));
}

/* ------------------------------------------------- 1. fel per ledtid och modell */

function leadPanel() {
  const r = res("verification");
  const period = h("div", { class: "field" }, h("label", null, "Period"),
    select([[7, "7 dagar"], [30, "30 dagar"], [90, "90 dagar"], [365, "365 dagar"]], qualityState.days, (e) => { qualityState.days = Number(e.target.value); notify(); }));
  const body = withResource(r, (rep) => {
    const out = [];
    const span = rep.period ? `${fmtUtc(rep.period.start_utc, { dateOnly: true })} – ${fmtUtc(rep.period.end_utc, { dateOnly: true })} UTC` : "period ej angiven";
    out.push(h("div", { class: "row", style: { gap: "16px", marginBottom: "6px" } },
      h("span", null, h("b", null, rep.scores.length), " poäng"), h("span", null, h("b", null, n0(rep.pair_count)), " par prognos/observation"),
      h("span", { class: "dim" }, span), h("span", { class: "dim" }, "beräknad ", ageSpan(rep.computed_at_utc))));
    if (!rep.scores.length) {
      out.push(stateBox("unknown", "Inget verifieringsunderlag än",
        `0 poäng ur ${n0(rep.pair_count)} par. Ingen träffsäkerhet visas eller antyds. Poängsättning kräver prognoser som arkiverats INNAN observationen de förutsäger.`));
    } else {
      const buckets = [...new Map(rep.scores.map((s) => [s.lead_time_bucket_s[0], s.lead_time_bucket_s])).values()].sort((a, b) => a[0] - b[0]);
      const rows = new Map();
      for (const s of rep.scores) {
        const k = `${s.variable}|${s.provider}|${s.model_name || ""}`;
        if (!rows.has(k)) rows.set(k, { variable: s.variable, provider: s.provider, model: s.model_name, cells: new Map() });
        rows.get(k).cells.set(s.lead_time_bucket_s[0], s);
      }
      out.push(table([
        { h: "Variabel / modell", cell: (x) => h("div", null, h("b", null, varLabel(x.variable)), h("div", { class: "note" }, `${x.provider}${x.model ? " / " + x.model : ""}`)) },
        ...buckets.map((b) => ({ h: `Ledtid ${bucketLabel(b)}`, cell: (x) => scoreCell(x.cells.get(b[0])) })),
      ], [...rows.values()]));
      const prov = rep.scores.filter(isProvisional).length;
      out.push(h("div", { class: "note" }, `${prov} av ${rep.scores.length} poäng är PRELIMINÄRA (färre än ${MIN_SAMPLES} par). Skill = 1 − MAE / persistens-MAE; positiv slår "inget ändras", negativ är sämre.`));
    }
    const a = res("archive").data;
    out.push(details(`Varför ${n0(rep.pair_count)} par`,
      a?.available ? pairsWhy(a.coverage) : textCell(null, a ? `arkivet ej tillgängligt: ${a.message || "ingen orsak angiven"}` : "arkivstatus ej laddad"),
      rep.notes.length ? [h("h3", null, "Anteckningar från verifieringen"), h("ul", { class: "plain" }, rep.notes.map((n) => h("li", null, n)))] : null,
      h("div", { class: "note" }, h("code", null, "GET /api/forecast/verification"), " · ", h("a", { href: "#/system/arkiv" }, "Arkivstatus"))));
    return out;
  }, { label: "verifiering" });
  return panel("Fel per ledtid och modell", body, { right: period });
}

/* ------------------------------------------------- 2. fel per ruttsegment */

/** Heatmap choices; variable/source fall back to the first present when the chosen one has no scores. */
const segState = { km: 100, variable: "", source: "" };
const segLabel = ([a, b]) => `${fmtNum(a / 1000, 0)}–${fmtNum(b / 1000, 0)} km`;
const srcKey = (s) => `${s.provider}|${s.model_name || ""}`;

/** One heatmap cell: MAE shaded against the table's largest evidenced MAE; provisional cells stay unshaded. */
function heatCell(sc, maxMae) {
  if (!sc) return textCell(null, "inga par");
  const prov = isProvisional(sc);
  const u = unitLabel(sc.unit || varUnit(sc.variable));
  const dec = Math.abs(sc.mean_absolute_error ?? 0) < 10 ? 2 : 1;
  const f = (v) => (v == null || !Number.isFinite(v) ? DASH : fmtNum(v, dec));
  const share = !prov && maxMae > 0 && Number.isFinite(sc.mean_absolute_error) ? sc.mean_absolute_error / maxMae : null;
  const style = share == null
    ? { outline: "1px dashed var(--border)", padding: "2px 4px" }
    : { background: `color-mix(in srgb, var(--crit) ${Math.round(8 + 52 * share)}%, transparent)`, padding: "2px 4px" };
  const skill = sc.skill_vs_persistence;
  return h("div", { style, title: `bias ${f(sc.bias)} ${u} · RMSE ${f(sc.root_mean_square_error)} ${u} · persistens-MAE ${f(sc.persistence_mae)} ${u}\n${sc.provenance?.processing || ""}` },
    h("div", null, h("b", { class: "num" }, f(sc.mean_absolute_error)), ` ${u}`),
    h("div", { class: "note" }, `n = ${sc.sample_count}`, prov ? " · PRELIMINÄR" : "",
      Number.isFinite(skill) && skill < 0 ? h("span", { style: { color: "var(--crit)" } }, ` · skill −${fmtNum(-skill, 2)}`) : ""));
}

function segmentPanel() {
  const dr = displayRoute();
  const right = h("div", { class: "field" }, h("label", null, "Segment"),
    select([[25, "25 km"], [50, "50 km"], [100, "100 km"], [250, "250 km"]], segState.km, (e) => { segState.km = Number(e.target.value); notify(); }));
  if (!dr) {
    return panel("Fel per ruttsegment", stateBox("unknown", "Ingen rutt", "Ingen aktiv rutt i tillståndet och ingen rutt listad: paren kan inte placeras längs vägen, så ingen värmekarta ritas."), { right });
  }
  const body = withResource(res("verification"), (rep) => {
    const seg = (rep.segment_scores || []).filter((s) => s.route_id === dr.id && s.route_segment_m);
    const routeNote = h("div", { class: "note" }, "Rutt ", h("b", null, dr.id),
      dr.assumed ? [" ", chip("ANTAGEN RUTT", "warn", "Ingen aktiv rutt i tillståndet; första listade rutten används")] : "",
      `. Paret placeras där observationen gjordes, projicerat på rutten; observationer längre bort än toleransen räknas inte till något segment.`);
    const offNotes = (rep.notes || []).filter((n) => n.includes("from route"));
    const why = offNotes.length ? details("Par utanför rutten", h("ul", { class: "plain" }, offNotes.map((n) => h("li", null, n)))) : null;
    if (!seg.length) {
      return [stateBox("unknown", "Ingen värmekarta än",
        `0 segmentpoäng längs ${dr.id} ur ${n0(rep.pair_count)} par. Antingen finns inga poängsättningsbara par, eller så gjordes ingen av observationerna nära vägen. Inget fel per segment visas eller antyds.`), routeNote, why];
    }
    const vars = [...new Set(seg.map((s) => s.variable))];
    const variable = vars.includes(segState.variable) ? segState.variable : vars[0];
    const srcs = [...new Set(seg.filter((s) => s.variable === variable).map(srcKey))];
    const source = srcs.includes(segState.source) ? segState.source : srcs[0];
    const mine = seg.filter((s) => s.variable === variable && srcKey(s) === source);
    const buckets = [...new Map(mine.map((s) => [s.lead_time_bucket_s[0], s.lead_time_bucket_s])).values()].sort((a, b) => a[0] - b[0]);
    const rows = new Map();
    for (const s of mine) {
      const k = s.route_segment_m[0];
      if (!rows.has(k)) rows.set(k, { span: s.route_segment_m, cells: new Map() });
      rows.get(k).cells.set(s.lead_time_bucket_s[0], s);
    }
    const evidenced = mine.filter((s) => !isProvisional(s) && Number.isFinite(s.mean_absolute_error));
    const maxMae = evidenced.length ? Math.max(...evidenced.map((s) => s.mean_absolute_error)) : 0;
    const u = unitLabel(mine[0]?.unit || varUnit(variable));
    const pickers = h("div", { class: "row", style: { gap: "12px", marginBottom: "6px" } },
      h("div", { class: "field" }, h("label", null, "Variabel"),
        select(vars.map((v) => [v, varLabel(v)]), variable, (e) => { segState.variable = e.target.value; notify(); })),
      h("div", { class: "field" }, h("label", null, "Modell"),
        select(srcs.map((k) => [k, k.replace("|", " / ").replace(/ \/ $/, "")]), source, (e) => { segState.source = e.target.value; notify(); })));
    return [pickers,
      table([
        { h: "Segment", cell: (x) => h("b", null, segLabel(x.span)) },
        ...buckets.map((b) => ({ h: `Ledtid ${bucketLabel(b)}`, cell: (x) => heatCell(x.cells.get(b[0]), maxMae) })),
      ], [...rows.values()].sort((a, b) => a.span[0] - b.span[0])),
      h("div", { class: "note" }, evidenced.length
        ? `MAE i ${u}. Färgstyrka = MAE relativt tabellens största belagda MAE (${fmtNum(maxMae, 2)} ${u}). Streckad ram = PRELIMINÄR (färre än ${MIN_SAMPLES} par), ofärgad eftersom den inte är belägg.`
        : `Alla celler är PRELIMINÄRA (färre än ${MIN_SAMPLES} par): ingen färgskala, eftersom inget segment har belägg för träffsäkerhet än.`),
      routeNote, why];
  }, { label: "segmentverifiering" });
  return panel("Fel per ruttsegment", body, { right });
}

/* ------------------------------------------------- 3. dagsenergi prognos mot utfall */

function energyPanel() {
  return panel("Dagsenergi: prognos mot utfall", [
    stateBox("unknown", "MPPT ej ansluten", "Utfallet ska komma från MPPT-loggen (uppmätt laddeffekt integrerad per dag). Ingen MPPT-ström finns i API:t, så ingen jämförelse visas."),
    details("Vad som finns ombord idag",
      h("div", { class: "note" }, "Ombordtelemetrin skriver bara EKO ML-01 (pyranometer) och Airmar 200WX (väder) till arkivet under leverantören jst-onboard. Instrålning är inte energi: prognosen ska jämföras mot uppmätt elenergi, inte mot en modell av den.")),
  ]);
}

/* ------------------------------------------------- 4. ML-modellversioner */

const STATUS_SV = { ok: ["VERIFIERAD", "ok"], no_truth: ["INGEN SANNING", "mute"], no_model: ["INGEN MODELL", "mute"], no_holdout: ["INGET HOLDOUT", "warn"] };

function mlPanel() {
  const r = res("mlScores");
  const tv = res("truthVerification");
  const versions = withResource(r, (list) => {
    if (!list.length) return stateBox("unknown", "Ingen modell tränad än", "Modellregistret är tomt. Banden i Prognos kommer då direkt från leverantörernas ensemble, utan ML-efterbehandling.");
    const rows = [...list].reverse();
    return table([
      { h: "Variabel", cell: (m) => h("b", null, varLabel(m.variable)) },
      { h: "Version", cell: (m) => h("div", null, h("code", null, m.model_version), h("div", { class: "note" }, m.model_id)) },
      { h: "Träningsstopp", cell: (m) => fmtUtc(m.training_cutoff_utc, { dateOnly: true }) },
      { h: "n träning / holdout", cell: (m) => `${n0(m.n_train)} / ${n0(m.n_holdout)}` },
      { h: "Kalibrerad", cell: (m) => (m.calibrated ? chip("JA", "ok") : chip("NEJ", "warn", "Banden är inte kalibrerade mot utfall")) },
      { h: "Mått (holdout)", cell: (m) => metricsNode(m.metrics, m.variable) },
    ], rows, { maxHeight: "320px" });
  }, { label: "ML-modeller" });
  const perVar = withResource(tv, (d) => table([
    { h: "Variabel", cell: (v) => varLabel(v.variable) },
    { h: "Status", cell: (v) => { const [t, c] = STATUS_SV[v.status] || [v.status, "mute"]; return chip(t, c, v.reason || ""); } },
    { h: "Modell", cell: (v) => textCell(v.model_version, "ingen") },
    { h: "Sanningskällor (rader)", cell: (v) => { const e = Object.entries(v.truth_sources || {}); return e.length ? e.map(([k, n]) => `${k} ${n0(n)}`).join(", ") : textCell(null, "inga"); } },
    { h: "n holdout", cell: (v) => n0(v.n_holdout) },
  ], d.variables, { detail: (v) => (v.reason ? h("div", { class: "note" }, v.reason) : null) }), { label: "sanningsverifiering" });
  return panel("ML-modellversioner", [versions,
    details("Verifiering mot sanningskällor per variabel", perVar,
      h("div", { class: "note" }, "Sanning enligt ADR 0011 §3: ombordmätning (jst-onboard) före BoM för GHI och temperatur, annars BoM. ", h("code", null, "GET /api/v1/verification"), " · ", h("code", null, "GET /api/ml/scores")))]);
}

function metricsNode(metrics, variable) {
  const e = Object.entries(metrics || {});
  if (!e.length) return textCell(null, "inga mått");
  const u = unitLabel(varUnit(variable));
  return h("span", { class: "note" }, e.map(([k, v]) => `${k} ${v == null ? DASH : fmtNum(v, 2)}${/mae|rmse|bias|crps/i.test(k) && u ? " " + u : ""}`).join(" · "));
}

/* ------------------------------------------------- 5. NASA / BSRN */

function nasaPanel() {
  const r = res("ghiBias");
  const bias = withResource(r, (d) => {
    const b = d.bias_vs_truth || {};
    const u = unitLabel(d.unit);
    return [
      h("div", { class: "row", style: { gap: "8px", marginBottom: "6px" } }, kindChip("derived"),
        d.relevant === false ? chip("LÅNGT FRÅN BILEN", "warn", "Närmaste tabellpunkt ligger långt från aktuell position") : null,
        h("span", { class: "dim" }, `närmaste tabellpunkt ${fmtNum(d.distance_km, 0)} km bort`)),
      kv([
        ["ECMWF mot SILO", numCell(b.ecmwf, u, { digits: 1, reason: "ej tabellerad" })],
        ["NASA POWER mot SILO", numCell(b.power, u, { digits: 1, reason: "ej tabellerad" })],
        ["MERRA-2 mot SILO", numCell(b.merra2, u, { digits: 1, reason: "ej tabellerad" })],
        ["Median / medel", h("span", null, numCell(b.median, u, { digits: 1, reason: "—" }), " / ", numCell(b.mean, u, { digits: 1, reason: "—" }))],
      ], "tight"),
      h("div", { class: "note warn" }, "Historisk bias från BWSC 2025-fönstret, inte dagens prognosfel."),
      details("Källa och förbehåll",
        h("div", { class: "note" }, `Sanning: ${d.truth || "ej angiven"}.`),
        d.window_utc ? h("div", { class: "note" }, `Fönster: ${fmtUtc(d.window_utc.start, { dateOnly: true })} – ${fmtUtc(d.window_utc.end, { dateOnly: true })} UTC`) : null,
        d.note ? h("div", { class: "note" }, d.note) : null,
        d.caveat ? h("div", { class: "note" }, d.caveat) : null),
    ];
  }, { label: "GHI-bias", blockedNode: () => positionUnknown("Biastabellen slås upp vid närmaste ruttpunkt; utan position finns ingen punkt.") });
  return panel("NASA / BSRN: vår GHI mot referenser", [bias,
    h("h3", { style: { margin: "10px 0 4px" } }, "Referenskällor"),
    kv([
      ["MERRA-2 (NASA reanalys)", h("span", null, chip("HISTORISK", "info"), " endast i biastabellen ovan")],
      ["SatCORPS (CERES GEO Ed4)", h("span", null, chip("ANSLUTEN", "ok"), " molnpixel vid bilen, panelen bredvid")],
      ["CERES SYN/EBAF strålning", h("span", null, chip("EJ ANSLUTEN", "mute"), " ingen endpoint i API:t")],
      ["BSRN Alice Springs", bsrnChip(res("bsrn"))],
    ], "tight"),
    h("h3", { style: { margin: "10px 0 4px" } }, "BSRN Alice Springs (ASP)"), bsrnBlock(res("bsrn")),
    details("Om BSRN och sanning",
      h("div", { class: "note" }, "BSRN-rapporten räknas offline av scripts/truth/compare_truth.py ur filer hämtade med fetch_bsrn.py; API:t serverar bara den sparade rapporten och räknar inget om. ML-verifieringen använder ombordmätning och BoM som sanning, inte BSRN."))]);
}

function bsrnChip(r) {
  if (!r.data) return h("span", null, chip(r.status === "error" ? "FEL" : "LADDAR", r.status === "error" ? "crit" : "mute", r.error?.message || ""));
  return r.data.available ? h("span", null, chip("RAPPORT", "ok"), ` ${r.data.files.length} filer`) : h("span", null, chip("INGEN RAPPORT", "mute"), " se nedan");
}

function agreementRows(a, label) {
  const u = unitLabel(a.unit);
  return [
    [`${label}: medelbias`, numCell(a.mean_bias, u, { digits: 1 })],
    [`${label}: MAE / RMSE`, h("span", null, numCell(a.mae, u, { digits: 1 }), " / ", numCell(a.rmse, u, { digits: 1 }))],
    [`${label}: relativ bias`, numCell(Number.isFinite(a.relative_bias) ? a.relative_bias * 100 : null, "%", { digits: 1, reason: "ej definierad" })],
    [`${label}: energikvot`, numCell(a.energy_ratio, "", { digits: 3, reason: "ej definierad" })],
    [`${label}: n`, textCell(n0(a.n))],
  ];
}

function bsrnBlock(r) {
  return withResource(r, (d) => {
    if (!d.available) return stateBox("unknown", "Ingen BSRN-rapport", d.reason || "ingen orsak angiven");
    const cs = d.clear_sky_august;
    return [
      h("div", { class: "row", style: { gap: "8px", marginBottom: "6px" } }, kindChip("derived"),
        h("span", { class: "dim" }, d.written_at_utc ? h("span", null, "rapport skriven ", ageSpan(d.written_at_utc)) : "skrivtid okänd")),
      cs ? [
        h("div", { class: "note" }, `Klarhimmel augusti, ${fmtUtc(cs.first_utc, { dateOnly: true })} – ${fmtUtc(cs.last_utc, { dateOnly: true })}: ${n0(cs.n_clear_minutes)} klara av ${n0(cs.n_lit_minutes)} soliga minuter. Modell mot BSRN-mätning.`),
        kv([...agreementRows(cs.ghi, "GHI"), ...(cs.dni ? agreementRows(cs.dni, "DNI") : [])], "tight"),
        cs.linke_turbidity_note ? h("div", { class: "note" }, cs.linke_turbidity_note) : null,
      ] : stateBox("unknown", "Ingen klarhimmelskontroll i rapporten", "compare_truth.py skrev ingen augustikontroll"),
      d.bias.length ? table([
        { h: "Kandidat", cell: (b) => h("b", null, b.candidate) },
        { h: "Avstånd", cell: (b) => numCell(b.separation_m / 1000, "km", { digits: 1 }) },
        { h: "Medelbias", cell: (b) => numCell(b.agreement.mean_bias, unitLabel(b.agreement.unit), { digits: 1 }) },
        { h: "RMSE", cell: (b) => numCell(b.agreement.rmse, unitLabel(b.agreement.unit), { digits: 1 }) },
        { h: "n", cell: (b) => textCell(n0(b.n_common_steps)) },
      ], d.bias) : h("div", { class: "note" }, "Inga kandidatjämförelser i rapporten."),
      details("Licens och källa", h("div", { class: "note" }, d.license), h("div", { class: "note" }, d.source_url),
        h("div", { class: "note" }, `Filer: ${d.files.join(", ") || DASH}`)),
    ];
  }, { label: "BSRN" });
}

function satcorpsPanel() {
  const r = res("satcorps");
  return panel("NASA SatCORPS vid bilen", withResource(r, (d) => {
    const v = d.values || {};
    const ageH = d.age_s != null ? d.age_s / 3600 : null;
    const phase = d.cloud_phase_label || (v.cloud_phase != null ? `kod ${v.cloud_phase}` : null);
    const why = "klar pixel eller ingen retrieval";
    return [
      h("div", { style: { marginBottom: "6px" } },
        v.cloud_phase === 4 ? chip("KLAR HIMMEL", "ok", "SatCORPS fas 4") :
        v.cloud_phase === 1 || v.cloud_phase === 2 ? chip((phase || "MOLNIGT").toUpperCase(), "warn", `SatCORPS fas ${v.cloud_phase}`) :
        chip("INGEN RETRIEVAL", "mute", phase || ""),
        " ", kindChip("derived")),
      kv([
        ["Molnfas", textCell(phase, "ej angiven")],
        ["Optiskt djup (VIS)", numCell(v.cloud_visible_optical_depth, "", { digits: 2, reason: why })],
        ["Molntoppshöjd", numCell(v.cloud_top_height, "km", { digits: 2, reason: why })],
        ["Molntoppstemperatur", numCell(v.cloud_top_temperature, "K", { digits: 1, reason: why })],
        ["Kortvågsalbedo", numCell(v.broadband_shortwave_albedo, "%", { digits: 1, reason: "ingen retrieval" })],
        ["Scentid (UTC)", textCell(d.scene_time_utc ? fmtUtc(d.scene_time_utc) : null, "ej angiven")],
        ["Ålder (NASA-latens)", ageH != null ? textCell(fmtDuration(ageH * 3600)) : textCell(null, "ej beräknad")],
      ], "tight"),
      details("Förbehåll och källa",
        d.caveat ? h("div", { class: "note" }, d.caveat) : null,
        h("div", { class: "note" }, d.attribution || d.source || "källa ej angiven"),
        h("div", { class: "note" }, h("code", null, "GET /api/satellite/satcorps-crosscheck"))),
    ];
  }, { label: "SatCORPS", blockedNode: () => positionUnknown("SatCORPS läser pixeln vid bilens position; utan position finns ingen punkt att läsa.") }));
}
