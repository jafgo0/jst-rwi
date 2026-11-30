/**
 * A top-level view made of sub-tabs (#/<view>/<tab>). Each tab is an ordinary
 * view module ({create(root) → {update, destroy}}); only the active one is mounted.
 * @module views/composite
 */
import { h, replace } from "../dom.js";

/**
 * @param {string} viewId hash segment of the parent view
 * @param {{id: string, label: string, mod: {create: Function}}[]} tabs first tab is the default
 */
export function tabbed(viewId, tabs) {
  return {
    create(root) {
      const bar = h("nav", { class: "subtabs", role: "tablist" });
      const body = h("div");
      root.append(bar, body);
      let cur = null;
      let curId = null;
      const active = () => {
        const seg = location.hash.replace(/^#\/?/, "").split(/[/?]/)[1];
        return tabs.find((t) => t.id === seg) || tabs[0];
      };
      function sync() {
        const t = active();
        if (cur && curId === t.id) return;
        if (cur) { try { cur.destroy(); } catch (e) { console.error(e); } }
        curId = t.id;
        body.replaceChildren();
        replace(bar, tabs.map((x) => h("a", {
          href: `#/${viewId}/${x.id}`, class: x.id === t.id ? "active" : "", role: "tab", "aria-selected": String(x.id === t.id),
        }, x.label)));
        cur = t.mod.create(body);
      }
      return {
        update() { sync(); cur.update(); },
        destroy() { if (cur) { try { cur.destroy(); } catch (e) { console.error(e); } } cur = null; curId = null; },
      };
    },
  };
}
