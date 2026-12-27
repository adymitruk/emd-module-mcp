(function (rootScope, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) {
    module.exports = api;
  }
  if (rootScope) {
    rootScope.emdExportModel = api;
  }
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  const PALETTE = {
    scr: { fill: "#ffffff", hdrFill: "#e9edf3", stroke: "#475569" },
    pro: { fill: "#ececec", hdrFill: "#dcdcdc", stroke: "#525252" },
    com: { fill: "#c5e8f8", hdrFill: "#7ebfe0", stroke: "#1f76a8" },
    rmo: { fill: "#d8f3df", hdrFill: "#8dcea4", stroke: "#2b7a4b" },
    evt: { fill: "#ffe0c2", hdrFill: "#f0b07a", stroke: "#b85d19" },
    err: { fill: "#f8d0d0", hdrFill: "#e8a0a0", stroke: "#b91c1c" },
    map: { fill: "#fff6b8", hdrFill: "#fff6b8", stroke: "#ca8a04" },
  };

  function cleanText(s) {
    return String(s || "")
      .replace(/\s+/g, " ")
      .trim();
  }

  function wireNodeLines(node, depth) {
    if (!node || typeof node !== "object") return [];
    const pad = depth > 0 ? "  ".repeat(depth) : "";
    const out = [];
    const kind = node.kind || node.type || "";
    switch (kind) {
      case "heading":
        if (node.text) out.push(cleanText(node.text));
        break;
      case "label":
        if (node.text) out.push(pad + cleanText(node.text));
        break;
      case "input": {
        const lbl = cleanText(node.label || node.prop || "input");
        const val = cleanText(node.value || "");
        out.push(val ? `${pad}${lbl}: ${val}` : `${pad}[${lbl}]`);
        break;
      }
      case "button":
        if (node.label || node.text) out.push(`${pad}[${cleanText(node.label || node.text)}]`);
        break;
      case "radio":
      case "check":
        out.push(`${pad}${node.checked ? "[x]" : "[ ]"} ${cleanText(node.label || node.value || "")}`);
        break;
      case "table": {
        const headers = (node.headers || []).map((h) => cleanText(typeof h === "string" ? h : h.text || ""));
        if (headers.length) out.push(`${pad}${headers.join(" | ")}`);
        for (const r of node.rows || []) {
          const vals = (r || []).map((c) => cleanText(typeof c === "string" ? c : c.text || c.value || ""));
          if (vals.length) out.push(`${pad}${vals.join(" | ")}`);
        }
        break;
      }
      case "col":
      case "row":
      case "area":
      case "group":
        if (node.title || node.legend) out.push(`${pad}[${cleanText(node.title || node.legend)}]`);
        for (const ch of node.children || []) {
          out.push(...wireNodeLines(ch, node.title || node.legend ? depth + 1 : depth));
        }
        break;
      default:
        for (const ch of node.children || []) {
          out.push(...wireNodeLines(ch, depth));
        }
        break;
    }
    return out;
  }

  function stateCardBodyLines(card) {
    const lines = [];
    if (Array.isArray(card.props)) {
      for (const p of card.props) {
        if (!p) continue;
        const k = cleanText(p.name);
        const v = cleanText(p.value);
        if (k || v) lines.push(v ? `${k}: ${v}` : k);
      }
    }
    if (Array.isArray(card.collections)) {
      for (const col of card.collections) {
        if (!col) continue;
        const cap = cleanText(col.caption);
        const hdrs = (col.headers || []).map(cleanText).filter(Boolean);
        lines.push(cap ? `${cap} [${hdrs.join(", ")}]` : `[${hdrs.join(", ")}]`);
        for (const r of col.rows || []) {
          const vals = (r || []).map((cell) => {
            if (typeof cell === "string") return cleanText(cell);
            return cleanText(cell && (cell.value != null ? cell.value : cell.name || ""));
          });
          if (vals.some(Boolean)) lines.push(`  ${vals.join(" | ")}`);
        }
      }
    }
    if (card.wire) {
      lines.push(...wireNodeLines(card.wire, 0));
    }
    return lines;
  }

  function domArticleBodyLines(article, kind) {
    const lines = [];
    const props = article.querySelector(":scope > .props");
    if (props) {
      props.querySelectorAll(":scope > div").forEach((row) => {
        const dt = row.querySelector("dt");
        const dd = row.querySelector("dd");
        const k = cleanText(dt ? dt.textContent : "");
        const v = cleanText(dd ? dd.textContent : "");
        if (k || v) lines.push(v ? `${k}: ${v}` : k);
      });
      props.querySelectorAll(":scope > table.collection").forEach((tbl) => {
        const cap = cleanText(tbl.querySelector("caption")?.textContent || "");
        const hdrs = [...tbl.querySelectorAll("thead th")].map((th) => cleanText(th.textContent)).filter(Boolean);
        if (cap || hdrs.length) {
          lines.push(cap ? `${cap} [${hdrs.join(", ")}]` : `[${hdrs.join(", ")}]`);
        }
        tbl.querySelectorAll("tbody tr").forEach((tr) => {
          const vals = [...tr.querySelectorAll("td")].map((td) => cleanText(td.textContent));
          if (vals.some(Boolean)) lines.push(`  ${vals.join(" | ")}`);
        });
      });
    }
    const wire = article.querySelector(":scope > .wire");
    if (wire && kind === "scr") {
      wire.querySelectorAll("p.heading, p.label, legend").forEach((el) => {
        const t = cleanText(el.textContent);
        if (t && !lines.includes(t)) lines.push(t);
      });
      wire.querySelectorAll("input, select, button").forEach((el) => {
        const tag = el.tagName.toLowerCase();
        if (tag === "button") {
          const t = cleanText(el.textContent);
          if (t) lines.push(`[${t}]`);
        } else if (el.type === "radio" || el.type === "checkbox") {
          const lbl = cleanText(el.closest("label")?.textContent || "");
          if (lbl) lines.push(`${el.checked ? "[x]" : "[ ]"} ${lbl}`);
        } else {
          const prop = el.dataset.prop || cleanText(el.closest("label")?.textContent || "");
          const val = cleanText(el.value || "");
          if (prop || val) lines.push(val ? `${prop}: ${val}` : prop);
        }
      });
      wire.querySelectorAll("table").forEach((tbl) => {
        const hdrs = [...tbl.querySelectorAll("thead th")].map((th) => cleanText(th.textContent));
        if (hdrs.some(Boolean)) lines.push(hdrs.join(" | "));
        tbl.querySelectorAll("tbody tr").forEach((tr) => {
          const vals = [...tr.querySelectorAll("td")].map((td) => cleanText(td.textContent));
          if (vals.some(Boolean)) lines.push(`  ${vals.join(" | ")}`);
        });
      });
    }
    return lines;
  }

  function rawFromDom(root) {
    const board = root.querySelector(":scope > .sheet > .board") || root.querySelector(".board") || root;
    const title = cleanText((typeof document !== "undefined" && document.title) || "Event Model Diagram") || "Event Model Diagram";
    const wfls = [];
    board.querySelectorAll(":scope > .wfl").forEach((el) => {
      const start = parseInt(el.dataset.slc || "0", 10);
      const span = parseInt(el.dataset.span || "1", 10);
      const goal = cleanText(el.querySelector(":scope > span")?.textContent || el.textContent);
      if (start > 0 && goal) {
        wfls.push({ start, end: start + Math.max(1, span) - 1, goal });
      }
    });

    const usrs = [];
    const svcs = [];
    const seenUsr = new Set();
    const seenSvc = new Set();
    board.querySelectorAll(":scope > .cell.uba").forEach((cell) => {
      const lane = cell.dataset.lane || "user";
      if (!seenUsr.has(lane)) {
        seenUsr.add(lane);
        usrs.push({ lane, name: lane });
      }
    });
    board.querySelectorAll(":scope > .cell.lba").forEach((cell) => {
      const lane = cell.dataset.lane || "svc";
      if (!seenSvc.has(lane)) {
        seenSvc.add(lane);
        svcs.push({ lane, name: lane });
      }
    });

    // Resolve human-readable lane labels from .lane chips preceding band cells
    const children = [...board.children];
    for (let i = 0; i < children.length; i++) {
      const el = children[i];
      if (!el.classList || !el.classList.contains("lane") || !el.classList.contains("open")) continue;
      const chip = el.querySelector(".lane-label, .lba-head-label");
      const label = cleanText(chip ? chip.textContent : el.textContent);
      if (!label) continue;
      for (let j = i + 1; j < children.length; j++) {
        const next = children[j];
        if (!next.classList) continue;
        if (next.classList.contains("uba") && next.dataset.lane) {
          const u = usrs.find((x) => x.lane === next.dataset.lane);
          if (u) u.name = label;
          break;
        }
        if (next.classList.contains("lba") && next.dataset.lane) {
          const s = svcs.find((x) => x.lane === next.dataset.lane);
          if (s) s.name = label;
          break;
        }
        if (next.classList.contains("lane")) break;
      }
    }

    const cards = [];
    const maps = [];
    let autoIdx = 1;
    board.querySelectorAll(":scope > .cell.uba, :scope > .cell.mba, :scope > .cell.lba").forEach((cell) => {
      const slc = parseInt(cell.dataset.slc || "0", 10);
      if (!slc) return;
      const band = cell.classList.contains("uba") ? "uba" : cell.classList.contains("mba") ? "mba" : "lba";
      const lane = cell.dataset.lane || "";
      if (band === "mba") {
        const mapEl = cell.querySelector(":scope > p.map");
        if (mapEl) {
          maps.push({ slc, text: cleanText(mapEl.textContent) });
        }
      }
      const arts =
        band === "uba"
          ? cell.querySelectorAll(":scope > article, :scope > .pro-dock > article")
          : cell.querySelectorAll(":scope > article");
      arts.forEach((art) => {
        const kind = ["scr", "pro", "com", "rmo", "evt", "err"].find((k) => art.classList.contains(k));
        if (!kind) return;
        const id = art.id || `${kind}-${slc}-${autoIdx++}`;
        const h2 = art.querySelector(":scope > h2");
        const titleTxt = cleanText(h2 ? h2.textContent : kind.toUpperCase());
        const domProps = [];
        const domCols = [];
        const propsEl = art.querySelector(":scope > .props");
        if (propsEl) {
          propsEl.querySelectorAll(":scope > div").forEach((row) => {
            const k = cleanText(row.querySelector("dt")?.textContent || "");
            const v = cleanText(row.querySelector("dd")?.textContent || "");
            if (k || v) domProps.push({ name: k, value: v });
          });
          propsEl.querySelectorAll(":scope > table.collection").forEach((tbl) => {
            const caption = cleanText(tbl.querySelector("caption")?.textContent || "");
            const headers = [...tbl.querySelectorAll("thead th")].map((th) => cleanText(th.textContent));
            const rows = [...tbl.querySelectorAll("tbody tr")].map((tr) =>
              [...tr.querySelectorAll("td")].map((td) => cleanText(td.textContent))
            );
            domCols.push({ caption, headers, rows });
          });
        }
        cards.push({
          id,
          kind,
          slc,
          band,
          lane,
          title: titleTxt,
          props: domProps,
          collections: domCols,
          wire: null,
          bodyLines: domArticleBodyLines(art, kind),
        });
      });
    });

    const joins = [];
    const rawJoins = root.getAttribute("data-joins") || "";
    rawJoins
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean)
      .forEach((pair) => {
        const idx = pair.indexOf(":");
        if (idx > 0) {
          joins.push({ from: pair.slice(0, idx).trim(), to: pair.slice(idx + 1).trim() });
        }
      });

    const slices = Math.max(
      parseInt(root.style.getPropertyValue("--slices") || "0", 10) || 0,
      cards.reduce((m, c) => Math.max(m, c.slc), 0),
      wfls.reduce((m, w) => Math.max(m, w.end), 0)
    );

    return { title, slices, wfls, usrs, svcs, cards, maps, gwts: [], joins };
  }

  function rawFromState(state) {
    const title = cleanText(state.title || "Event Model Diagram") || "Event Model Diagram";
    const wfls = (state.wfls || []).map((w) => ({
      start: w.start,
      end: w.end,
      goal: cleanText(w.goal),
    }));
    const usrs = (state.usrs || []).map((u) => ({ lane: u.lane, name: cleanText(u.name || u.lane) }));
    const svcs = (state.svcs || []).map((s) => ({ lane: s.lane, name: cleanText(s.name || s.lane) }));
    const rawCards = Array.isArray(state.cards)
      ? state.cards
      : state.cardsById
        ? Object.values(state.cardsById)
        : [];
    const cards = rawCards.map((c) => ({
      id: c.id,
      kind: c.kind,
      slc: c.slc,
      band: c.band,
      lane: c.lane || "",
      title: cleanText(c.title),
      props: Array.isArray(c.props) ? c.props : [],
      collections: Array.isArray(c.collections) ? c.collections : [],
      wire: c.wire || null,
      bodyLines: stateCardBodyLines(c),
    }));
    const maps = (state.maps || []).map((m) => ({ slc: m.slc, text: cleanText(m.text) }));
    const gwts = (state.gwts || [])
      .filter((g) => g && !g.isEmd && Array.isArray(g.cards) && g.cards.length)
      .map((g, i) => ({
        id: g.id || `gwt-${g.slc}-${i + 1}`,
        slc: g.slc,
        cards: g.cards,
      }));
    const joins = (state.joins || [])
      .map((j) => {
        if (typeof j === "string") {
          const idx = j.indexOf(":");
          return idx > 0 ? { from: j.slice(0, idx).trim(), to: j.slice(idx + 1).trim() } : null;
        }
        return j ? { from: j.from || j.fromId || j.from_id, to: j.to || j.toId || j.to_id } : null;
      })
      .filter((j) => j && j.from && j.to);
    const slices = Math.max(
      state.slices || 0,
      cards.reduce((m, c) => Math.max(m, c.slc), 0),
      wfls.reduce((m, w) => Math.max(m, w.end), 0)
    );
    return { title, slices, wfls, usrs, svcs, cards, maps, gwts, joins };
  }

  function wireCellStr(cell) {
    if (cell == null) return "";
    if (typeof cell === "string") return cleanText(cell);
    if (typeof cell === "object") {
      if (cell.value != null && String(cell.value)) return cleanText(cell.value);
      if (cell.text != null && String(cell.text)) return cleanText(cell.text);
      if (cell.content) return wireCellStr(cell.content);
      if (cell.type || cell.kind) return wireNodeLines(cell, 0).join(" ");
    }
    return "";
  }

  function collectionBoxSize(col) {
    const hdrs = Array.isArray(col.headers) ? col.headers : [];
    const rows = Array.isArray(col.rows) ? col.rows : [];
    const cols = Math.max(1, hdrs.length, rows.reduce((m, r) => Math.max(m, (r || []).length), 0));
    const capH = cleanText(col.caption) ? 18 : 0;
    const hdrH = hdrs.some((h) => cleanText(h)) ? 20 : 0;
    const rowsH = rows.length * 20;
    const hdrChars = hdrs.reduce((s, h) => s + String(h || "").length, 0);
    const maxRowChars = rows.reduce(
      (m, r) => Math.max(m, (r || []).reduce((s, c) => s + wireCellStr(c).length, 0)),
      0
    );
    const w = Math.max(170, Math.min(420, Math.max(cols * 56, Math.round(Math.max(hdrChars, maxRowChars) * 7.2) + cols * 14 + 24)));
    return [w, capH + hdrH + rowsH + 6];
  }

  function wireBoxSize(node) {
    if (!node || typeof node !== "object") return [120, 20];
    const kind = node.kind || node.type || "";
    switch (kind) {
      case "heading":
        return [Math.max(120, Math.min(400, Math.round(cleanText(node.text).length * 8 + 20))), 22];
      case "label":
      case "span": {
        const len = cleanText(node.caption).length + cleanText(node.text).length + 2;
        return [Math.max(100, Math.min(380, Math.round(len * 7.2 + 20))), 20];
      }
      case "radio":
      case "check": {
        const t = cleanText(wireCellStr(node.label) || node.value || "");
        return [Math.max(110, Math.min(360, Math.round(t.length * 7.2 + 36))), 20];
      }
      case "text":
      case "date":
      case "input":
      case "dropdown": {
        const lbl = cleanText(node.caption || node.label || node.dataProp || node.prop || "");
        const val = cleanText(node.value || node.selected || "");
        return [Math.max(130, Math.min(380, Math.round((lbl.length + val.length + 5) * 7.4 + 28))), 26];
      }
      case "button":
        return [Math.max(72, Math.min(240, Math.round(cleanText(node.text || node.label).length * 7.8 + 26))), 24];
      case "table": {
        const hdrs = Array.isArray(node.headers) ? node.headers : [];
        const rows = Array.isArray(node.rows) ? node.rows : [];
        const cols = Math.max(1, hdrs.length, rows.reduce((m, r) => Math.max(m, (r || []).length), 0));
        const hdrChars = hdrs.reduce((s, h) => s + wireCellStr(h).length, 0);
        const rowChars = rows.reduce((m, r) => Math.max(m, (r || []).reduce((s, c) => s + wireCellStr(c).length, 0)), 0);
        const w = Math.max(160, Math.min(420, Math.max(cols * 56, Math.round(Math.max(hdrChars, rowChars) * 7.2) + cols * 14 + 16)));
        return [w, (hdrs.length ? 20 : 0) + rows.length * 20 + 6];
      }
      case "col": {
        let mw = 120;
        let th = 0;
        const ch = node.children || [];
        ch.forEach((c, i) => {
          const [cw, chh] = wireBoxSize(c);
          mw = Math.max(mw, cw);
          th += chh + (i + 1 < ch.length ? 4 : 0);
        });
        return [mw, th];
      }
      case "row": {
        let sw = 0;
        let mh = 22;
        const ch = node.children || [];
        ch.forEach((c, i) => {
          const [cw, chh] = wireBoxSize(c);
          sw += cw + (i + 1 < ch.length ? 6 : 0);
          mh = Math.max(mh, chh);
        });
        return [Math.max(120, Math.min(420, sw)), mh];
      }
      case "area":
      case "group": {
        const leg = cleanText(node.legend || node.title || "");
        let mw = 140;
        let th = leg ? 20 : 6;
        const ch = node.children || [];
        ch.forEach((c, i) => {
          const [cw, chh] = wireBoxSize(c);
          mw = Math.max(mw, cw + 12);
          th += chh + (i + 1 < ch.length ? 4 : 0);
        });
        return [Math.max(150, Math.min(420, mw)), th + 6];
      }
      default:
        return [140, 22];
    }
  }

  function buildNormalizedModel(raw) {
    const sliceCount = Math.max(1, raw.slices);
    const colGap = 36;
    const rowGap = 56;
    const laneGutterW = 160;
    const padX = 24;
    const padTop = 24;
    const wflRowH = 44;
    const hdrH = 38;

    const usrs = raw.usrs.length ? raw.usrs : raw.cards.some((c) => c.band === "uba") ? [{ lane: "user", name: "User" }] : [];
    const svcs = raw.svcs.length ? raw.svcs : raw.cards.some((c) => c.band === "lba") ? [{ lane: "system", name: "System" }] : [];

    // Detect 2-slice PRO units (left RMO+PRO slice -> right COM+PRO slice in same UBA lane).
    const proPairs = [];
    const hiddenLeftProIds = new Set();
    const rightProPairById = new Map();
    for (let s = 1; s < sliceCount; s++) {
      const rmo = raw.cards.find((c) => c.slc === s && c.band === "mba" && c.kind === "rmo");
      const com = raw.cards.find((c) => c.slc === s + 1 && c.band === "mba" && c.kind === "com");
      if (!rmo || !com) continue;
      raw.cards
        .filter((c) => c.slc === s && c.band === "uba" && c.kind === "pro")
        .forEach((lp) => {
          const rp = raw.cards.find(
            (c) => c.slc === s + 1 && c.band === "uba" && c.kind === "pro" && c.lane === lp.lane
          );
          if (rp) {
            const pair = { leftSlc: s, rightSlc: s + 1, leftProId: lp.id, rightProId: rp.id, rmoId: rmo.id, comId: com.id };
            proPairs.push(pair);
            hiddenLeftProIds.add(lp.id);
            rightProPairById.set(rp.id, pair);
          }
        });
    }

    // Estimate each card width & height from title + bodyLines
    const sizedCards = raw.cards
      .filter((c) => !hiddenLeftProIds.has(c.id))
      .map((c) => {
        const pal = PALETTE[c.kind] || PALETTE.scr;
        const lines = c.bodyLines || [];
        const props = Array.isArray(c.props) ? c.props : [];
        const collections = Array.isArray(c.collections) ? c.collections : [];
        const maxChars = Math.max(
          c.title.length,
          lines.reduce((m, l) => Math.max(m, l.length), 0),
          14
        );
        const pair = rightProPairById.get(c.id) || null;
        const hasBody = lines.length > 0 || props.length > 0 || collections.length > 0 || !!c.wire;
        let structW = Math.max(190, Math.min(360, maxChars * 7.6 + 32));
        let structH = 0;
        if (c.wire) {
          const [ww, wh] = wireBoxSize(c.wire);
          structW = Math.min(440, Math.max(structW, ww + 20));
          structH += wh + 10;
        }
        if (props.length) {
          structH += props.length * 16 + 6;
        }
        for (const col of collections) {
          const [cw, ch] = collectionBoxSize(col);
          structW = Math.min(440, Math.max(structW, cw + 20));
          structH += ch + 6;
        }
        if (structH === 0 && lines.length) {
          structH = lines.length * 18;
        }
        const w = c.kind === "pro" && !hasBody ? 136 : structW;
        const h =
          c.kind === "pro" && !hasBody
            ? pair
              ? 78
              : 72
            : hasBody
              ? Math.max(hdrH + 14 + lines.length * 18, hdrH + 12 + structH)
              : 54;
        return {
          ...c,
          w: Math.round(w),
          h: Math.round(h),
          hdrH: hasBody ? hdrH : Math.round(h),
          hasBody,
          fill: c.kind === "pro" && hasBody ? "#ffffff" : pal.fill,
          hdrFill: c.kind === "pro" && hasBody ? "#f8fafc" : pal.hdrFill,
          stroke: pal.stroke,
          pair,
        };
      });

    const colWidths = new Array(sliceCount + 1).fill(210);
    for (const c of sizedCards) {
      if (c.slc >= 1 && c.slc <= sliceCount) {
        colWidths[c.slc] = Math.max(colWidths[c.slc], c.w);
      }
    }
    const colX = new Array(sliceCount + 2).fill(0);
    colX[1] = padX + laneGutterW + colGap;
    for (let s = 1; s <= sliceCount; s++) {
      colX[s + 1] = colX[s] + colWidths[s] + colGap;
    }

    // Band rows from top to bottom
    const bands = [];
    for (let i = 0; i < usrs.length; i++) {
      bands.push({ key: `uba:${usrs[i].lane}`, band: "uba", lane: usrs[i].lane, name: usrs[i].name });
    }
    bands.push({ key: "mba:", band: "mba", lane: "", name: "Command / Read Model" });
    for (let i = 0; i < svcs.length; i++) {
      bands.push({ key: `lba:${svcs[i].lane}`, band: "lba", lane: svcs[i].lane, name: svcs[i].name });
    }
    const visibleGwts = (raw.gwts || []).filter((g) => g.slc >= 1 && g.slc <= sliceCount);
    if (visibleGwts.length) {
      bands.push({ key: "gwt:", band: "gwt", lane: "gwt", name: "GWT" });
    }

    const cardBandKey = (c) => {
      if (c.band === "mba") return "mba:";
      if (c.band === "uba") return `uba:${c.lane || (usrs[0] && usrs[0].lane) || "user"}`;
      return `lba:${c.lane || (svcs[0] && svcs[0].lane) || "system"}`;
    };

    const rowY = {};
    const rowH = {};
    let curY = padTop + wflRowH + 24;
    for (const b of bands) {
      let maxH = 80;
      const inBand = sizedCards.filter((c) => cardBandKey(c) === b.key);
      // Group stacked cards in the same slice (e.g. PRO + COM / multiple cards)
      const bySlice = new Map();
      for (const c of inBand) {
        if (!bySlice.has(c.slc)) bySlice.set(c.slc, []);
        bySlice.get(c.slc).push(c);
      }
      for (const arr of bySlice.values()) {
        const sumH =
          arr.reduce((sum, c) => sum + c.h + (c.kind === "pro" && c.hasBody ? 54 : 0), 0) +
          Math.max(0, arr.length - 1) * 14;
        maxH = Math.max(maxH, sumH);
      }
      if (b.band === "mba" && raw.maps.length) {
        maxH = Math.max(maxH, 120);
      }
      if (b.band === "gwt") {
        let gwtMax = 80;
        for (const g of visibleGwts) {
          let gh = 8;
          for (const gc of g.cards || []) {
            const pLen = Array.isArray(gc.props) ? gc.props.length : 0;
            gh += (pLen ? 22 + pLen * 14 : 26) + 4;
          }
          gwtMax = Math.max(gwtMax, gh);
        }
        maxH = Math.max(maxH, gwtMax);
      }
      rowY[b.key] = curY;
      rowH[b.key] = maxH;
      curY += maxH + rowGap;
    }

    // Place cards in 2D coordinates centered within their slice column
    const placedByBandSlice = new Map();
    const cards = sizedCards.map((c) => {
      const bKey = cardBandKey(c);
      const cellKey = `${bKey}:${c.slc}`;
      const stackY = placedByBandSlice.get(cellKey) || 0;
      placedByBandSlice.set(cellKey, stackY + c.h + 14);
      const cx = c.pair
        ? (colX[c.pair.leftSlc] + colWidths[c.pair.leftSlc] + colX[c.pair.rightSlc]) / 2 - c.w / 2
        : colX[c.slc] + (colWidths[c.slc] - c.w) / 2;
      const cy = (rowY[bKey] || curY) + stackY;
      return {
        ...c,
        x: Math.round(cx),
        y: Math.round(cy),
      };
    });

    const cardMap = new Map(cards.map((c) => [c.id, c]));
    proPairs.forEach((p) => {
      const rc = cardMap.get(p.rightProId);
      if (rc) cardMap.set(p.leftProId, rc);
    });

    const workflows = raw.wfls
      .filter((w) => w.start >= 1 && w.end >= w.start)
      .map((w, idx) => {
        const x0 = colX[w.start];
        const x1 = colX[Math.min(w.end, sliceCount) + 1] - colGap;
        return {
          id: `wfl-${idx + 1}`,
          goal: w.goal,
          start: w.start,
          end: Math.min(w.end, sliceCount),
          x: Math.round(x0),
          y: padTop,
          w: Math.max(120, Math.round(x1 - x0)),
          h: wflRowH,
        };
      });

    const lanes = bands.map((b, idx) => ({
      id: `lane-${idx + 1}`,
      band: b.band,
      lane: b.lane,
      name: b.name,
      x: padX,
      y: rowY[b.key],
      w: laneGutterW,
      h: Math.max(54, rowH[b.key]),
      rowX: colX[1] - 12,
      rowW: Math.max(240, colX[sliceCount + 1] - colX[1]),
    }));

    const maps = raw.maps.map((m, idx) => {
      const rmo = cards.find((c) => c.slc === m.slc && c.band === "mba");
      const mw = Math.max(130, Math.min(260, m.text.length * 7.2 + 24));
      const mx = colX[m.slc] + (colWidths[m.slc] - mw) / 2;
      const my = rmo ? rmo.y + rmo.h + 12 : (rowY["mba:"] || curY) + 92;
      return {
        id: `map-${m.slc}-${idx + 1}`,
        slc: m.slc,
        text: m.text,
        x: Math.round(mx),
        y: Math.round(my),
        w: Math.round(mw),
        h: 32,
      };
    });

    // Derive intra-slice + inter-slice connector edges
    const flows = [];
    const seenEdge = new Set();
    function pushFlow(fromId, toId, label, kind) {
      const src = cardMap.get(fromId);
      const dst = cardMap.get(toId);
      if (!src || !dst || src.id === dst.id) return;
      const key = `${src.id}->${dst.id}`;
      if (seenEdge.has(key)) return;
      seenEdge.add(key);
      flows.push({
        id: `edge-${flows.length + 1}`,
        fromId: src.id,
        toId: dst.id,
        label: label || "",
        edgeKind: kind,
      });
    }

    proPairs.forEach((p) => {
      pushFlow(p.rmoId, p.rightProId, "", "pro-in");
      pushFlow(p.rightProId, p.comId, "", "pro-out");
    });

    for (let s = 1; s <= sliceCount; s++) {
      const sliceCards = cards.filter((c) => c.slc === s);
      const com = sliceCards.find((c) => c.band === "mba" && c.kind === "com");
      if (com) {
        sliceCards
          .filter((c) => c.band === "uba" && (c.kind === "scr" || c.kind === "pro"))
          .forEach((u) => pushFlow(u.id, com.id, "", "write-in"));
        sliceCards
          .filter((c) => c.band === "lba" && (c.kind === "evt" || c.kind === "err"))
          .forEach((l) => pushFlow(com.id, l.id, l.kind === "err" ? "error" : "", "write-out"));
      }
    }

    const mapBySlice = new Map(maps.map((m) => [m.slc, m.text]));
    for (const j of raw.joins) {
      const src = cardMap.get(j.from);
      const dst = cardMap.get(j.to);
      if (!src || !dst) continue;
      const mapLabel = src.kind === "evt" && dst.kind === "rmo" ? mapBySlice.get(dst.slc) || "" : "";
      pushFlow(src.id, dst.id, mapLabel, "join");
    }

    const slices = [];
    for (let s = 1; s <= sliceCount; s++) {
      slices.push({
        slc: s,
        x: colX[s],
        w: colWidths[s],
      });
    }

    const gwtBaseY = rowY["gwt:"] || curY;
    const gwts = visibleGwts.map((g) => {
      const s = Math.max(1, Math.min(sliceCount, g.slc));
      const gw = Math.max(170, colWidths[s] - 8);
      const gx = Math.round(colX[s] + (colWidths[s] - gw) / 2);
      let gh = 8;
      for (const gc of g.cards || []) {
        const pLen = Array.isArray(gc.props) ? gc.props.length : 0;
        gh += (pLen ? 22 + pLen * 14 : 26) + 4;
      }
      return {
        id: g.id,
        slc: s,
        cards: g.cards,
        x: gx,
        y: gwtBaseY,
        w: Math.round(gw),
        h: Math.max(40, gh),
      };
    });

    const totalW = colX[sliceCount + 1] + padX;
    const totalH = curY + 24;

    return {
      title: raw.title,
      slices,
      workflows,
      lanes,
      cards,
      maps,
      gwts,
      flows,
      bounds: { w: Math.round(totalW), h: Math.round(totalH) },
    };
  }

  function extractModel(input) {
    if (!input) return buildNormalizedModel(rawFromState({ title: "Event Model Diagram", slices: 0 }));
    if (typeof input.querySelectorAll === "function") {
      return buildNormalizedModel(rawFromDom(input));
    }
    return buildNormalizedModel(rawFromState(input));
  }

  return {
    PALETTE,
    extractModel,
  };
});
