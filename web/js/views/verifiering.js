/**
 * Verifiering: how good were the forecasts? Measured skill against archived
 * observations, and the NASA SatCORPS satellite cross-check at the car.
 * Nothing here is an accuracy claim unless the API computed it from pairs.
 * @module views/verifiering
 */
import { h, replace } from "../dom.js";
import { panel, kv, numCell, textCell, kindChip, chip, withResource, positionUnknown } from "../ui.js";
import { res, signature } from "../store.js";
import { loadArchive, loadVerification, loadSatcorps } from "../loaders.js";
import { qualityState, qualitySignature, verificationPanel } from "./forecastquality.js";

const KEYS = ["state", "archive", "verification", "satcorps"];

export function create(root) {
  const body = h("div");
  root.append(h("div", { class: "view-head" }, h("h1", null, "Verifiering"),
    h("span", { class: "sub" }, "Prognos mot mätning i efterhand, och satellitens bild av molnen vid bilen")), body);
  let lastSig = "";
  return {
    update() {
      loadArchive(); loadVerification({ days: qualityState.days }); loadSatcorps();
      const sig = signature(KEYS, qualitySignature());
      if (sig === lastSig) return;
      lastSig = sig;
      replace(body, h("div", { class: "grid", style: { gridTemplateColumns: "minmax(0, 1fr) 340px" } },
        verificationPanel(), satcorpsPanel()));
    },
    destroy() {},
  };
}

function satcorpsPanel() {
  const r = res("satcorps");
  return panel("NASA SatCORPS cross-check", withResource(r, (d) => {
    const v = d.values || {};
    const ageH = d.age_s != null ? (d.age_s / 3600) : null;
    const phaseLbl = d.cloud_phase_label || (v.cloud_phase != null ? `code ${v.cloud_phase}` : null);
    return [
      h("div", { style: { marginBottom: "6px" } },
        v.cloud_phase === 4 ? chip("CLEAR SKY", "ok", "SatCORPS phase 4") :
        v.cloud_phase === 1 || v.cloud_phase === 2 ? chip(phaseLbl?.toUpperCase() || "CLOUDY", "warn") :
        chip(phaseLbl?.toUpperCase() || "NO RETRIEVAL", "mute"),
        " ", kindChip("derived")),
      kv([
        ["Cloud phase", textCell(phaseLbl)],
        ["Cloud optical depth (VIS)", numCell(v.cloud_visible_optical_depth, "", { digits: 2, reason: "clear pixel or no retrieval" })],
        ["Cloud top height", numCell(v.cloud_top_height, "km", { digits: 2, reason: "clear pixel or no retrieval" })],
        ["Cloud top temperature", numCell(v.cloud_top_temperature, "K", { digits: 1, reason: "clear pixel or no retrieval" })],
        ["Broadband SW albedo", numCell(v.broadband_shortwave_albedo, "%", { digits: 1, reason: "no retrieval" })],
        ["Scene time (UTC)", textCell(d.scene_time_utc)],
        ["Age (NASA latency)", ageH != null ? textCell(`${ageH.toFixed(1)} h`) : textCell(null, "not computed")],
      ], "tight"),
      h("div", { class: "note" }, d.caveat || ""),
    ];
  }, { blockedNode: () => positionUnknown("SatCORPS reads the pixel at the car's position; without a fix there is no point to read.") }),
  { footer: r.data ? h("span", { class: "faint" }, r.data.attribution || r.data.source || "") : null });
}

