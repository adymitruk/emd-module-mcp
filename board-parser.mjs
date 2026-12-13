/**
 * Zero-dependency HTML parser & offline inspector for .emd / .emd.html files.
 * Mirrors diagram/ast.js and diagram/connectors.js property-flow semantics.
 */
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const __bpDir = path.dirname(fileURLToPath(import.meta.url));
const bpRequire = createRequire(import.meta.url);
let cachedBuilder = null;
function getBuilder() {
  if (!cachedBuilder) {
    cachedBuilder = bpRequire(path.resolve(__bpDir, "..", "..", "diagram", "builder.js"));
  }
  return cachedBuilder;
}

const VOID_TAGS = new Set([
  "area", "base", "br", "col", "embed", "hr", "img", "input",
  "link", "meta", "param", "source", "track", "wbr",
]);

const RAW_TEXT_TAGS = new Set(["script", "style"]);

function decodeEntities(str) {
  return String(str || "").replace(/&(#x[0-9a-fA-F]+|#[0-9]+|[a-zA-Z]+);/g, (m, ent) => {
    if (ent === "amp") return "&";
    if (ent === "lt") return "<";
    if (ent === "gt") return ">";
    if (ent === "quot") return '"';
    if (ent === "apos" || ent === "#39") return "'";
    if (ent === "nbsp") return " ";
    if (ent.startsWith("#x") || ent.startsWith("#X")) {
      const cp = parseInt(ent.slice(2), 16);
      return Number.isFinite(cp) ? String.fromCodePoint(cp) : m;
    }
    if (ent.startsWith("#")) {
      const cp = parseInt(ent.slice(1), 10);
      return Number.isFinite(cp) ? String.fromCodePoint(cp) : m;
    }
    return m;
  });
}

function parseAttrs(raw) {
  const attrs = {};
  const re = /([A-Za-z_:][A-Za-z0-9_.:-]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  let m;
  while ((m = re.exec(raw))) {
    const name = m[1].toLowerCase();
    const val = m[2] !== undefined ? m[2] : m[3] !== undefined ? m[3] : m[4] !== undefined ? m[4] : "";
    attrs[name] = decodeEntities(val);
  }
  return attrs;
}

export function parseHtmlTree(html) {
  const src = String(html || "");
  const root = { tag: "#document", attrs: {}, children: [], parent: null };
  const stack = [root];
  let i = 0;

  while (i < src.length) {
    const lt = src.indexOf("<", i);
    if (lt < 0) {
      const txt = src.slice(i);
      if (txt) stack[stack.length - 1].children.push({ text: decodeEntities(txt), parent: stack[stack.length - 1] });
      break;
    }
    if (lt > i) {
      const txt = src.slice(i, lt);
      stack[stack.length - 1].children.push({ text: decodeEntities(txt), parent: stack[stack.length - 1] });
    }
    if (src.startsWith("<!--", lt)) {
      const end = src.indexOf("-->", lt + 4);
      i = end < 0 ? src.length : end + 3;
      continue;
    }
    if (src.startsWith("<!", lt) || src.startsWith("<?", lt)) {
      const end = src.indexOf(">", lt + 2);
      i = end < 0 ? src.length : end + 1;
      continue;
    }
    const gt = src.indexOf(">", lt + 1);
    if (gt < 0) break;

    const rawTag = src.slice(lt + 1, gt).trim();
    i = gt + 1;
    if (!rawTag) continue;

    if (rawTag.startsWith("/")) {
      const closeTag = rawTag.slice(1).trim().toLowerCase();
      for (let k = stack.length - 1; k >= 1; k--) {
        if (stack[k].tag === closeTag) {
          stack.length = k;
          break;
        }
      }
      continue;
    }

    const selfClosing = rawTag.endsWith("/");
    const inner = selfClosing ? rawTag.slice(0, -1).trim() : rawTag;
    const sp = inner.search(/\s/);
    const tag = (sp < 0 ? inner : inner.slice(0, sp)).toLowerCase();
    const attrStr = sp < 0 ? "" : inner.slice(sp + 1);
    const attrs = parseAttrs(attrStr);
    const node = {
      tag,
      attrs,
      classes: new Set((attrs.class || "").split(/\s+/).filter(Boolean)),
      children: [],
      parent: stack[stack.length - 1],
      rawStart: lt,
      rawEnd: gt + 1,
    };
    stack[stack.length - 1].children.push(node);

    if (RAW_TEXT_TAGS.has(tag) && !selfClosing) {
      const closeRe = new RegExp(`</${tag}\\s*>`, "i");
      const rest = src.slice(i);
      const cm = closeRe.exec(rest);
      if (cm) {
        node.children.push({ text: rest.slice(0, cm.index), parent: node });
        i += cm.index + cm[0].length;
      } else {
        i = src.length;
      }
      continue;
    }

    if (!selfClosing && !VOID_TAGS.has(tag)) {
      stack.push(node);
    }
  }
  return root;
}

function isEl(n) {
  return n && typeof n.tag === "string" && n.tag !== "#document";
}

function hasClass(el, cls) {
  return isEl(el) && el.classes.has(cls);
}

function childEls(el) {
  return (el && el.children ? el.children : []).filter(isEl);
}

function findFirst(root, pred) {
  for (const ch of childEls(root)) {
    if (pred(ch)) return ch;
    const hit = findFirst(ch, pred);
    if (hit) return hit;
  }
  return null;
}

function findAll(root, pred, out = []) {
  for (const ch of childEls(root)) {
    if (pred(ch)) out.push(ch);
    findAll(ch, pred, out);
  }
  return out;
}

function closest(el, pred) {
  let cur = el;
  while (cur && isEl(cur)) {
    if (pred(cur)) return cur;
    cur = cur.parent;
  }
  return null;
}

function textOf(node) {
  if (!node) return "";
  if (typeof node.text === "string") return node.text;
  return (node.children || []).map(textOf).join("");
}

function cleanText(node) {
  return textOf(node).replace(/\s+/g, " ").trim();
}

function cardTitle(article) {
  const head = childEls(article).find((c) => hasClass(c, "pro-card-head"));
  const h2 =
    childEls(article).find((c) => c.tag === "h2") ||
    (head && childEls(head).find((c) => c.tag === "h2"));
  if (!h2) return "";
  // Ignore embedded button/edit chrome inside h2
  const parts = [];
  for (const ch of h2.children || []) {
    if (typeof ch.text === "string") parts.push(ch.text);
    else if (isEl(ch) && ch.tag !== "button" && !hasClass(ch, "emd-rmo-replay-btn")) {
      parts.push(textOf(ch));
    }
  }
  return parts.join("").replace(/\s+/g, " ").trim();
}

function kindOf(article) {
  if (!isEl(article)) return "";
  for (const k of ["scr", "pro", "com", "rmo", "evt", "err"]) {
    if (hasClass(article, k)) return k;
  }
  return "";
}

function sliceOf(el) {
  const cell = closest(el, (n) => n.attrs && n.attrs["data-slc"] != null);
  return cell ? parseInt(cell.attrs["data-slc"], 10) || 0 : 0;
}

function propPairs(card) {
  const out = [];
  for (const ch of childEls(card)) {
    if ((ch.tag === "dl" || ch.tag === "div") && hasClass(ch, "props")) {
      for (const row of childEls(ch)) {
        if (row.tag !== "div") continue;
        const dt = childEls(row).find((c) => c.tag === "dt");
        const dd = childEls(row).find((c) => c.tag === "dd");
        if (dt) out.push({ name: cleanText(dt), value: dd ? cleanText(dd) : "" });
      }
    }
  }
  return out;
}

function collections(card) {
  const out = [];
  for (const ch of childEls(card)) {
    if ((ch.tag === "div" || ch.tag === "dl") && hasClass(ch, "props")) {
      for (const table of childEls(ch)) {
        if (table.tag !== "table" || !hasClass(table, "collection")) continue;
        const cap = childEls(table).find((c) => c.tag === "caption");
        const thead = childEls(table).find((c) => c.tag === "thead");
        const tbody = childEls(table).find((c) => c.tag === "tbody");
        const headers = thead ? findAll(thead, (c) => c.tag === "th").map(cleanText).filter(Boolean) : [];
        const rows = tbody
          ? childEls(tbody)
              .filter((r) => r.tag === "tr")
              .map((tr) =>
                childEls(tr)
                  .filter((td) => td.tag === "td")
                  .map((td) => ({
                    name: (td.attrs["data-prop"] || "").trim(),
                    value: cleanText(td),
                  }))
              )
          : [];
        out.push({ caption: cap ? cleanText(cap) : "", headers, rows });
      }
    }
  }
  return out;
}

function parseMap(raw) {
  const m = String(raw || "").match(/^([^:]+):\s*(.+?)\s*→\s*(.+)$/);
  if (!m) return { raw, name: raw, inputs: "", outputs: "" };
  return { raw, name: m[1].trim(), inputs: m[2].trim(), outputs: m[3].trim() };
}

function parseMapNote(text) {
  const raw = String(text || "").replace(/\s+/g, " ").trim();
  const arrow = raw.indexOf("→");
  if (arrow < 0) return { inputs: [], outputs: [] };
  let left = raw.slice(0, arrow).trim();
  const right = raw.slice(arrow + 1).trim();
  const colon = left.indexOf(":");
  if (colon >= 0) left = left.slice(colon + 1).trim();
  const splitProps = (s) => s.split(",").map((p) => p.trim()).filter(Boolean);
  return { inputs: splitProps(left), outputs: splitProps(right) };
}

function extractMainHtml(rawHtml) {
  const src = String(rawHtml || "");
  const m = src.match(/<main\b[^>]*class=["'][^"']*\bemd\b[^"']*["'][^>]*>[\s\S]*?<\/main>/i);
  if (m) {
    const isZero = /--slices\s*:\s*0\b/.test(m[0]);
    const evM = src.match(/<script\b[^>]*id=["']emd-events["'][^>]*>([\s\S]*?)<\/script>/i);
    if (isZero && evM && evM[1].trim()) {
      try {
        const parsed = JSON.parse(evM[1].replace(/<\\\/script>/gi, "</script>"));
        const events = Array.isArray(parsed) ? parsed : parsed && Array.isArray(parsed.events) ? parsed.events : null;
        if (events && events.length) {
          const b = getBuilder();
          return b.renderStateToBoardHtml(b.projectEvents(events));
        }
      } catch (_) {}
    }
    return m[0];
  }
  return src.trim();
}

export function analyzeHtml(html) {
  const tree = parseHtmlTree(html);
  const titleEl = findFirst(tree, (n) => n.tag === "title");
  let root = findFirst(tree, (n) => n.tag === "main" && hasClass(n, "emd"));
  if (!root) {
    throw new Error("No <main class=\"emd\"> element found.");
  }
  const styleRaw = root.attrs.style || "";
  const isZero = /--slices\s*:\s*0\b/.test(styleRaw);
  const evScript = findFirst(tree, (n) => n.tag === "script" && n.attrs.id === "emd-events");
  let seededState = null;
  if (evScript) {
    const rawJson = textOf(evScript).trim();
    if (rawJson) {
      try {
        const parsed = JSON.parse(rawJson.replace(/<\\\/script>/gi, "</script>"));
        const events = Array.isArray(parsed) ? parsed : parsed && Array.isArray(parsed.events) ? parsed.events : null;
        if (events && events.length) {
          const b = getBuilder();
          seededState = b.projectEvents(events);
          if (isZero) {
            const projectedHtml = b.renderStateToBoardHtml(seededState);
            const pTree = parseHtmlTree(projectedHtml);
            const pRoot = findFirst(pTree, (n) => n.tag === "main" && hasClass(n, "emd"));
            if (pRoot) root = pRoot;
          }
        }
      } catch (_) {}
    }
  }
  const board = findFirst(root, (n) => hasClass(n, "board")) || root;

  const styleAttr = root.attrs.style || "";
  const sliceStyleMatch = styleAttr.match(/--slices\s*:\s*(\d+)/);
  const sliceCount = sliceStyleMatch ? parseInt(sliceStyleMatch[1], 10) : 0;
  const maxSlc = Math.max(
    0,
    ...findAll(board, (n) => n.attrs && n.attrs["data-slc"] != null).map((n) => parseInt(n.attrs["data-slc"], 10) || 0)
  );
  const slices = sliceCount || maxSlc;

  // Lanes
  const boardKids = childEls(board);
  const usrs = [];
  const svcs = [];
  const usrLanes = [];
  const svcLanes = [];
  for (let i = 0; i < boardKids.length; i++) {
    const cell = boardKids[i];
    if (!hasClass(cell, "lane") || !hasClass(cell, "open") || hasClass(cell, "emd-corner")) continue;
    const chip = childEls(cell).find((c) => hasClass(c, "lane-label") || hasClass(c, "lba-head-label"));
    const label = cleanText(chip || cell);
    if (!label || label === "GWT") continue;
    let j = i + 1;
    while (j < boardKids.length && hasClass(boardKids[j], "lane")) j++;
    const next = boardKids[j];
    if (!next) continue;
    const laneKey = (next.attrs["data-lane"] || "").trim();
    if (hasClass(next, "uba")) {
      usrs.push(label);
      usrLanes.push({ name: label, lane: laneKey });
    } else if (hasClass(next, "lba")) {
      if (!svcs.includes(label)) {
        svcs.push(label);
        svcLanes.push({ name: label, lane: laneKey });
      }
    }
  }

  // WFLs (skip empty/filler cells without span or goal text)
  const wfls = boardKids
    .filter((c) => hasClass(c, "wfl") && (c.attrs["data-span"] != null || cleanText(c)))
    .map((w, i) => {
      const start = parseInt(w.attrs["data-slc"] || "1", 10) || 1;
      const span = parseInt(w.attrs["data-span"] || "1", 10) || 1;
      const end = start + span - 1;
      const spanEl = childEls(w).find((c) => c.tag === "span") || w;
      return {
        n: i + 1,
        goal: cleanText(spanEl),
        start,
        end,
        span,
        startLabel: (i + 1) + ".1",
        endLabel: (i + 1) + "." + span,
      };
    });
  if (seededState) {
    if (!usrLanes.length && Array.isArray(seededState.usrs)) {
      seededState.usrs.forEach((u) => {
        usrs.push(u.name);
        usrLanes.push({ name: u.name, lane: u.lane });
      });
    }
    if (!svcLanes.length && Array.isArray(seededState.svcs)) {
      seededState.svcs.forEach((s) => {
        svcs.push(s.name);
        svcLanes.push({ name: s.name, lane: s.lane });
      });
    }
    if (Array.isArray(seededState.wfls) && seededState.wfls.length > wfls.length) {
      for (let i = wfls.length; i < seededState.wfls.length; i += 1) {
        const w = seededState.wfls[i];
        wfls.push({
          n: w.n || i + 1,
          goal: w.goal,
          start: w.start,
          end: w.end,
          span: w.end >= w.start && w.start >= 1 ? w.end - w.start + 1 : 0,
          startLabel: "",
          endLabel: "",
        });
      }
    }
  }
  const wflFor = (slc) => wfls.find((w) => slc >= w.start && slc <= w.end) || null;
  const slcLbl = (slc) => {
    const w = wflFor(slc);
    return w ? w.n + "." + (slc - w.start + 1) : String(slc);
  };

  // Index byId and bySlice
  const byId = new Map();
  findAll(root, (n) => !!n.attrs.id).forEach((n) => {
    if (!byId.has(n.attrs.id)) byId.set(n.attrs.id, n);
  });

  const mbaBySlc = {};
  const lbaBySlc = {};
  const ubaBySlc = {};
  const mapsBySlc = {};
  for (let s = 1; s <= slices; s++) {
    mbaBySlc[s] = [];
    lbaBySlc[s] = [];
    ubaBySlc[s] = [];
    mapsBySlc[s] = [];
  }

  for (const cell of boardKids) {
    const s = parseInt(cell.attrs["data-slc"] || "0", 10);
    if (!s) continue;
    if (hasClass(cell, "mba")) {
      if (!mbaBySlc[s]) mbaBySlc[s] = [];
      if (!mapsBySlc[s]) mapsBySlc[s] = [];
      for (const ch of childEls(cell)) {
        if (ch.tag === "article") mbaBySlc[s].push(ch);
        if (hasClass(ch, "map")) mapsBySlc[s].push(ch);
      }
    } else if (hasClass(cell, "lba")) {
      if (!lbaBySlc[s]) lbaBySlc[s] = [];
      const lane = cell.attrs["data-lane"] || "";
      for (const ch of childEls(cell)) {
        if (ch.tag === "article") {
          ch._svcLane = lane;
          lbaBySlc[s].push(ch);
        }
      }
    } else if (hasClass(cell, "uba")) {
      if (!ubaBySlc[s]) ubaBySlc[s] = [];
      const lane = cell.attrs["data-lane"] || "";
      let usr = usrs.find((u) => u.toLowerCase().startsWith(lane.replace(/-/g, " "))) || "";
      if (!usr) {
        usr =
          usrs.find((u) => u.replace(/\s*\(.*$/, "").trim().toLowerCase().replace(/\s+/g, "-") === lane) ||
          "";
      }
      for (const ch of childEls(cell)) {
        if (ch.tag === "article") {
          ch._usr = usr;
          ch._usrLane = lane;
          ubaBySlc[s].push(ch);
        } else if (hasClass(ch, "pro-dock")) {
          for (const sub of childEls(ch)) {
            if (sub.tag === "article") {
              sub._usr = usr;
              sub._usrLane = lane;
              ubaBySlc[s].push(sub);
            }
          }
        }
      }
    }
  }

  const svcNameFor = (card) => {
    const lane = card._svcLane || "";
    if (!lane) return svcs[0] || "";
    return svcs.find((s) => s.toLowerCase().replace(/\s+/g, "-") === lane) || lane;
  };

  const cards = [];
  const sliceMeta = [];
  for (let s = 1; s <= slices; s++) {
    const sLbl = slcLbl(s);
    for (const a of ubaBySlc[s]) {
      cards.push({
        id: a.attrs.id || "",
        kind: kindOf(a).toUpperCase(),
        title: cardTitle(a),
        slc: s,
        slcLabel: sLbl,
        lane: a._usrLane || "",
        props: propPairs(a),
        collections: collections(a),
        el: a,
      });
    }
    for (const a of mbaBySlc[s]) {
      cards.push({
        id: a.attrs.id || "",
        kind: kindOf(a).toUpperCase(),
        title: cardTitle(a),
        slc: s,
        slcLabel: sLbl,
        lane: "",
        props: propPairs(a),
        collections: collections(a),
        el: a,
      });
    }
    for (const a of lbaBySlc[s]) {
      cards.push({
        id: a.attrs.id || "",
        kind: kindOf(a).toUpperCase(),
        title: cardTitle(a),
        slc: s,
        slcLabel: sLbl,
        lane: a._svcLane || "",
        props: propPairs(a),
        collections: collections(a),
        el: a,
      });
    }
    const hasCom = mbaBySlc[s].some((a) => kindOf(a) === "com");
    const hasRmo = mbaBySlc[s].some((a) => kindOf(a) === "rmo");
    const hasErr = lbaBySlc[s].some((a) => kindOf(a) === "err");
    const wfl = wflFor(s);
    sliceMeta.push({
      slc: s,
      slcLabel: sLbl,
      type: hasCom ? "COM" : hasRmo ? "RMO" : "NAV",
      hasErr,
      wfl: wfl ? wfl.n : null,
    });
  }

  const joins = [];
  const joinsRaw = (root.attrs["data-joins"] || "").split(",").map((s) => s.trim()).filter(Boolean);
  joinsRaw.forEach((pair, idx) => {
    const [fromId, toId] = pair.split(":").map((s) => s.trim());
    if (!fromId || !toId) return;
    const fromEl = byId.get(fromId);
    const toEl = byId.get(toId);
    if (!fromEl || !toEl) return;
    const fk = kindOf(fromEl);
    const tk = kindOf(toEl);
    const fs = sliceOf(fromEl);
    const ts = sliceOf(toEl);
    joins.push({
      joinId: String(idx + 1),
      fromId,
      toId,
      fromKind: fk.toUpperCase(),
      toKind: tk.toUpperCase(),
      fromTitle: cardTitle(fromEl),
      toTitle: cardTitle(toEl),
      fromSlc: fs,
      fromSlcLabel: slcLbl(fs),
      toSlc: ts,
      toSlcLabel: slcLbl(ts),
      band: fk === "rmo" && tk === "scr" && ts > fs ? "upper" : "lower",
      fromEl,
      toEl,
    });
  });

  const title = (titleEl && cleanText(titleEl)) || (wfls[0] && wfls[0].goal) || "EMD";

  return {
    title,
    root,
    board,
    boardKids,
    slices,
    usrs,
    svcs,
    usrLanes,
    svcLanes,
    wfls,
    wflFor,
    slcLbl,
    mbaBySlc,
    lbaBySlc,
    ubaBySlc,
    mapsBySlc,
    svcNameFor,
    cards,
    sliceMeta,
    joins,
    byId,
  };
}

export function getBoardHtml(html) {
  return extractMainHtml(html);
}

export function listWorkflows(html) {
  return analyzeHtml(html).wfls;
}

export function listSlices(html) {
  return analyzeHtml(html).sliceMeta;
}

export function listUsers(html) {
  return analyzeHtml(html).usrLanes;
}

export function listServices(html) {
  return analyzeHtml(html).svcLanes;
}

export function listCards(html, filter) {
  let list = analyzeHtml(html).cards.map(({ el, ...rest }) => rest);
  if (filter && typeof filter === "object") {
    if (filter.kind) {
      const k = String(filter.kind).toUpperCase();
      list = list.filter((c) => c.kind === k);
    }
    if (filter.slc != null) {
      const s = Number(filter.slc);
      list = list.filter((c) => c.slc === s);
    }
    if (filter.lane) {
      const l = String(filter.lane);
      list = list.filter((c) => c.lane === l);
    }
    if (filter.title) {
      const q = String(filter.title).toLowerCase();
      list = list.filter((c) => c.title.toLowerCase().includes(q));
    }
  }
  return list;
}

export function listJoins(html) {
  return analyzeHtml(html).joins.map(({ fromEl, toEl, joinId, ...rest }) => rest);
}

export function searchBoard(html, params) {
  const p = params && typeof params === "object" ? params : {};
  const query = String(p.query != null ? p.query : "").trim();
  const limit = Number.isFinite(Number(p.limit)) && Number(p.limit) > 0 ? Number(p.limit) : 200;
  if (!query) return { query: "", count: 0, matches: [] };
  const evMatch = String(html || "").match(/<script\b[^>]*id=["']emd-events["'][^>]*>([\s\S]*?)<\/script>/i);
  if (evMatch) {
    try {
      const parsed = JSON.parse(evMatch[1].replace(/<\\\/script>/gi, "</script>"));
      const events = Array.isArray(parsed) ? parsed : parsed && Array.isArray(parsed.events) ? parsed.events : null;
      if (events && events.length) {
        const b = getBuilder();
        const matches = b.searchBoardState(b.projectEvents(events), query, limit);
        return { query, count: matches.length, matches };
      }
    } catch (_) {}
  }
  const info = analyzeHtml(html);
  const needle = query.toLowerCase();
  const matches = [];
  const push = (m) => {
    if (matches.length < limit) matches.push(m);
  };
  (info.wfls || []).forEach((w) => {
    const goal = String(w.goal || "").trim();
    if (goal.toLowerCase().includes(needle)) {
      const slc = Number(w.start) || 1;
      push({
        matchKind: "workflow",
        slc,
        cardId: null,
        cardTitle: goal,
        label: `WFL (${info.slcLbl(slc)}): ${goal}`,
        matchText: goal,
      });
    }
  });
  (info.cards || []).forEach((c) => {
    const slc = Number(c.slc) || 1;
    const slcLabel = info.slcLbl(slc);
    const cardKind = String(c.kind || "").toLowerCase();
    const kindU = cardKind.toUpperCase();
    if (String(c.title || "").toLowerCase().includes(needle)) {
      push({
        matchKind: "card",
        slc,
        cardId: c.id,
        cardKind,
        cardTitle: c.title,
        label: `${kindU} ${c.title} (${slcLabel})`,
        matchText: c.title,
      });
    }
    propPairs(c.el).forEach((pr) => {
      if (pr.name.toLowerCase().includes(needle) || pr.value.toLowerCase().includes(needle)) {
        push({
          matchKind: "prop",
          slc,
          cardId: c.id,
          cardKind,
          cardTitle: c.title,
          prop: pr.name,
          value: pr.value,
          label: pr.value ? `${c.title}: ${pr.name} = ${pr.value} · ${kindU}` : `${c.title}: ${pr.name} · ${kindU}`,
          matchText: pr.value ? `${pr.name} ${pr.value}` : pr.name,
        });
      }
    });
    collections(c.el).forEach((col) => {
      col.rows.forEach((row) => {
        row.forEach((cell) => {
          const hit = cell.name.toLowerCase().includes(needle) || cell.value.toLowerCase().includes(needle);
          if (hit) {
            push({
              matchKind: cell.name ? "prop" : "card",
              slc,
              cardId: c.id,
              cardKind,
              cardTitle: c.title,
              prop: cell.name || "",
              value: cell.value || "",
              label: cell.name ? `${c.title}: ${cell.name} = ${cell.value} · ${kindU}` : `${kindU} ${c.title}: ${cell.value}`,
              matchText: cell.name ? `${cell.name} ${cell.value}` : cell.value,
            });
          }
        });
      });
    });
    findAll(c.el, (el) => el.attrs && (el.attrs["data-prop"] || hasClass(el, "wire-field") || hasClass(el, "wire-chip") || hasClass(el, "wire-btn"))).forEach((el) => {
      const pName = (el.attrs && el.attrs["data-prop"]) || "";
      const txt = cleanText(el) || (el.attrs && el.attrs.value) || "";
      if (pName.toLowerCase().includes(needle) || txt.toLowerCase().includes(needle)) {
        push({
          matchKind: pName ? "prop" : "card",
          slc,
          cardId: c.id,
          cardKind,
          cardTitle: c.title,
          prop: pName || undefined,
          value: txt || undefined,
          label: pName ? `${c.title}: ${pName}${txt ? ` = ${txt}` : ""} · ${kindU}` : `${kindU} ${c.title} (${txt})`,
          matchText: pName ? `${pName} ${txt}` : txt,
        });
      }
    });
  });
  return { query, count: matches.length, matches };
}

function scrPropSites(scr) {
  const sites = [];
  findAll(scr, (el) => el.attrs && el.attrs["data-prop"] != null).forEach((el) => {
    const name = (el.attrs["data-prop"] || "").trim();
    if (name) sites.push({ name, el });
  });
  if (sites.length) return sites;
  findAll(
    scr,
    (el) =>
      el.tag === "label" &&
      ["text", "date", "dropdown", "check", "radio"].some((c) => hasClass(el, c))
  ).forEach((lab) => {
    const ctrl = findFirst(lab, (c) => c.tag === "input" || c.tag === "select");
    if (!ctrl) return;
    const firstTxt = (lab.children || []).find((c) => typeof c.text === "string");
    const name = firstTxt ? firstTxt.text.trim() : "";
    if (name) sites.push({ name, el: ctrl });
  });
  findAll(scr, (el) => el.tag === "table").forEach((table) => {
    const thead = childEls(table).find((c) => c.tag === "thead");
    const tbody = childEls(table).find((c) => c.tag === "tbody");
    const headers = thead ? findAll(thead, (c) => c.tag === "th").map(cleanText) : [];
    if (!tbody) return;
    childEls(tbody)
      .filter((r) => r.tag === "tr")
      .forEach((tr) => {
        childEls(tr).forEach((td, i) => {
          if (td.tag === "td" && headers[i]) sites.push({ name: headers[i], el: td });
        });
      });
  });
  return sites;
}

function propValueOf(el) {
  if (!el) return "";
  if (el.tag === "input" || el.tag === "select" || el.tag === "textarea") {
    return String(el.attrs.value || "").trim();
  }
  if (el.tag === "td") return cleanText(el);
  if (el.tag === "dd") return cleanText(el);
  const dd = childEls(el).find((c) => c.tag === "dd");
  if (dd) return cleanText(dd);
  return cleanText(el);
}

function propSitesOn(card, prop, wantVal = null) {
  const sites = [];
  for (const ch of childEls(card)) {
    if ((ch.tag === "dl" || ch.tag === "div") && hasClass(ch, "props")) {
      for (const row of childEls(ch)) {
        if (row.tag === "div") {
          const dt = childEls(row).find((c) => c.tag === "dt");
          if (dt && cleanText(dt) === prop) {
            const val = propValueOf(row);
            if (wantVal == null || val === wantVal) sites.push({ el: row, prop, value: val });
          }
        } else if (row.tag === "table" && hasClass(row, "collection")) {
          findAll(row, (td) => td.tag === "td" && (td.attrs["data-prop"] || "").trim() === prop).forEach((td) => {
            const val = cleanText(td);
            if (wantVal == null || val === wantVal) sites.push({ el: td, prop, value: val });
          });
        }
      }
    }
  }
  if (hasClass(card, "scr")) {
    const matches = findAll(card, (el) => (el.attrs["data-prop"] || "").trim() === prop);
    let candidates = matches;
    if (wantVal == null) {
      const live = matches.filter((el) => hasClass(el, "com-data") || hasClass(el, "rmo-data"));
      if (live.length) candidates = live;
    }
    candidates.forEach((el) => {
      const val = propValueOf(el);
      if (wantVal == null || val === wantVal) sites.push({ el, prop, value: val });
    });
  }
  return sites;
}

function propNamesOn(card) {
  if (hasClass(card, "scr")) {
    return [...new Set(scrPropSites(card).map((s) => s.name).filter(Boolean))];
  }
  const names = [];
  propPairs(card).forEach((p) => {
    if (p.name) names.push(p.name);
  });
  collections(card).forEach((c) => {
    c.rows.forEach((r) =>
      r.forEach((cell) => {
        if (cell.name) names.push(cell.name);
      })
    );
  });
  return [...new Set(names)];
}

export function getPropertyFlow(html, filter) {
  const info = analyzeHtml(html);
  const nodesMap = new Map();
  const edges = [];
  const seenEdges = new Set();

  function keyOf(card, prop, val) {
    return (card.attrs.id || "") + "\0" + prop + "\0" + String(val ?? "");
  }

  function ensureNode(card, prop, value) {
    const k = keyOf(card, prop, value);
    if (!nodesMap.has(k)) {
      nodesMap.set(k, {
        key: k,
        cardId: card.attrs.id || "",
        kind: kindOf(card).toUpperCase(),
        title: cardTitle(card),
        slc: sliceOf(card),
        prop,
        value,
      });
    }
    return k;
  }

  function linkSites(aCard, aProp, aValue, bCard, bProp, bValue, joinId, mapEl) {
    if (!aCard || !bCard || !aProp || !bProp) return;
    const a = ensureNode(aCard, aProp, aValue);
    const b = ensureNode(bCard, bProp, bValue);
    const pairKey = [a, b, String(joinId || "")].sort().join("|");
    if (seenEdges.has(pairKey)) return;
    seenEdges.add(pairKey);
    edges.push({
      from: a,
      to: b,
      joinId: joinId || null,
      map: mapEl ? cleanText(mapEl) : null,
    });
  }

  function linkCardPair(fromEl, toEl, joinId, mapEl) {
    const { inputs, outputs } = mapEl ? parseMapNote(cleanText(mapEl)) : { inputs: [], outputs: [] };
    const fromNames = propNamesOn(fromEl);
    const toNames = propNamesOn(toEl);
    const mappedIn = new Set(inputs);
    const mappedOut = new Set(outputs);

    inputs.forEach((inp) => {
      const fromSites = propSitesOn(fromEl, inp);
      outputs.forEach((out) => {
        const toSites = propSitesOn(toEl, out);
        fromSites.forEach((fs) => {
          toSites.forEach((ts) => linkSites(fromEl, inp, fs.value, toEl, out, ts.value, joinId, mapEl));
        });
      });
    });

    fromNames.forEach((p) => {
      if (!toNames.includes(p)) return;
      if (mappedIn.has(p) && mappedOut.size && !mappedOut.has(p)) return;
      const fromSites = propSitesOn(fromEl, p);
      const toSites = propSitesOn(toEl, p);
      fromSites.forEach((fs) => {
        toSites
          .filter((ts) => ts.value === fs.value)
          .forEach((ts) => linkSites(fromEl, p, fs.value, toEl, p, ts.value, joinId, null));
      });
    });
  }

  for (const j of info.joins) {
    const s = sliceOf(hasClass(j.fromEl, "com") ? j.fromEl : j.toEl);
    const mapEl = (info.mapsBySlc[s] || [])[0] || null;
    linkCardPair(j.fromEl, j.toEl, j.joinId, mapEl);
  }

  // Same-slice SCR <-> COM/RMO
  for (let s = 1; s <= info.slices; s++) {
    const host = info.mbaBySlc[s].find((a) => hasClass(a, "com") || hasClass(a, "rmo"));
    if (!host) continue;
    const hostNames = new Set(propNamesOn(host));
    const wantClass = hasClass(host, "com") ? "com-data" : "rmo-data";
    for (const scr of info.ubaBySlc[s].filter((a) => hasClass(a, "scr"))) {
      const sites = scrPropSites(scr);
      const liveByName = new Map();
      sites.forEach((st) => {
        if (hasClass(st.el, wantClass)) liveByName.set(st.name, true);
      });
      sites.forEach(({ name, el }) => {
        if (!hostNames.has(name)) return;
        if (liveByName.has(name) && !hasClass(el, wantClass)) return;
        const val = propValueOf(el);
        propSitesOn(host, name, val).forEach((hs) => {
          linkSites(scr, name, val, host, name, hs.value, null, null);
        });
      });
    }
    // Bridge 2-slice PRO unit properties (TODO RMO on slice s -> COM on slice s+1)
    if (hasClass(host, "rmo") && s < info.slices) {
      const hasLeftPro = info.ubaBySlc[s].some((a) => hasClass(a, "pro"));
      const hasRightPro = info.ubaBySlc[s + 1].some((a) => hasClass(a, "pro"));
      const nextCom = info.mbaBySlc[s + 1].find((a) => hasClass(a, "com"));
      if (hasLeftPro && hasRightPro && nextCom) {
        const comNames = new Set(propNamesOn(nextCom));
        propNamesOn(host).forEach((name) => {
          if (!comNames.has(name)) return;
          propSitesOn(host, name).forEach((rs) => {
            propSitesOn(nextCom, name, rs.value).forEach((cs) => {
              linkSites(host, name, rs.value, nextCom, name, cs.value, null, null);
            });
          });
        });
      }
    }
    // Implicit same-slice COM -> EVT/ERR write edge
    if (hasClass(host, "com")) {
      const mapEl = (info.mapsBySlc[s] || [])[0] || null;
      for (const lba of info.lbaBySlc[s] || []) {
        if (hasClass(lba, "evt") || hasClass(lba, "err")) {
          linkCardPair(host, lba, null, mapEl);
        }
      }
    }
  }

  let nodes = [...nodesMap.values()];
  let outEdges = edges;
  const fProp = filter && filter.prop ? String(filter.prop).trim() : "";
  const fCard = filter && filter.cardId ? String(filter.cardId).trim() : "";
  if (fProp || fCard) {
    const keep = new Set(
      nodes
        .filter((n) => (!fProp || n.prop === fProp) && (!fCard || n.cardId === fCard))
        .map((n) => n.key)
    );
    outEdges = edges.filter((e) => keep.has(e.from) || keep.has(e.to));
    const connected = new Set(keep);
    outEdges.forEach((e) => {
      connected.add(e.from);
      connected.add(e.to);
    });
    nodes = nodes.filter((n) => connected.has(n.key));
  }
  return { nodes, edges: outEdges };
}

export function getAst(html) {
  const info = analyzeHtml(html);
  const {
    title,
    slices,
    usrs,
    svcs,
    wfls,
    wflFor,
    slcLbl,
    mbaBySlc,
    lbaBySlc,
    ubaBySlc,
    mapsBySlc,
    svcNameFor,
    joins,
  } = info;

  function schemaNames(card) {
    const pairs = propPairs(card);
    if (pairs.length) return pairs.map((p) => p.name).join(", ");
    const cols = collections(card);
    if (!cols.length) return "";
    if (cols.length === 1) return "[" + cols[0].headers.join(", ") + "]";
    return cols.map((c) => (c.caption || "collection") + " [" + c.headers.join(", ") + "]").join("; ");
  }

  function cardLine(kind, card, sideName) {
    const head = "- " + kind.toUpperCase() + " " + cardTitle(card);
    const side = sideName ? " (" + sideName + ")" : "";
    const cols = collections(card);
    if (cols.length) {
      const body = cols
        .map((c) => {
          const name = c.caption ? c.caption + " " : "";
          if (!c.rows.length) return name + "(empty) [" + c.headers.join(", ") + "]";
          return (
            name +
            c.rows
              .map((row) => row.map((cell, i) => (cell.name || c.headers[i] || "") + " = " + cell.value).join(", "))
              .join("; ")
          );
        })
        .join("; ");
      return head + side + ": " + body;
    }
    const pairs = propPairs(card);
    if (pairs.length) return head + side + ": " + pairs.map((p) => p.name + " = " + p.value).join(", ");
    return head + side;
  }

  function hasAncestor(node, pred) {
    let cur = node && node.parent;
    while (cur && isEl(cur)) {
      if (pred(cur)) return true;
      cur = cur.parent;
    }
    return false;
  }

  function scrWireLines(card, who) {
    const outLines = [];
    outLines.push("- SCR " + cardTitle(card) + who + ":");
    const wire = findFirst(card, (n) => hasClass(n, "wire"));
    if (!wire) return outLines;
    const areas = findAll(wire, (n) => n.tag === "fieldset" && hasClass(n, "area"));
    if (areas.length) {
      areas.forEach((area) => {
        const legendEl = childEls(area).find((c) => c.tag === "legend");
        const legend = (legendEl ? cleanText(legendEl) : "") || "area";
        const bits = [];
        findAll(
          area,
          (el) =>
            el.tag === "label" ||
            (el.tag === "p" && hasClass(el, "label")) ||
            el.tag === "button" ||
            (el.tag === "td" && el.attrs["data-prop"] != null) ||
            (el.tag === "span" && el.attrs["data-prop"] != null)
        ).forEach((el) => {
          if (el.tag === "button") {
            bits.push("button " + cleanText(el));
            return;
          }
          if (el.tag === "span") {
            if (hasAncestor(el, (p) => p.tag === "label" || (p.tag === "p" && hasClass(p, "label")) || p.tag === "td")) {
              return;
            }
            const prop = (el.attrs["data-prop"] || "").trim();
            const val = cleanText(el);
            bits.push((prop || "field") + (val !== "" && val !== prop ? " = " + val : ""));
            return;
          }
          if (el.tag === "p" && hasClass(el, "label")) {
            const span = findFirst(el, (c) => c.attrs && c.attrs["data-prop"] != null);
            const prop = span ? (span.attrs["data-prop"] || "").trim() : "";
            const val = span ? cleanText(span) : "";
            const full = cleanText(el);
            const rawCap = (span && val ? full.slice(0, full.length - val.length) : full)
              .replace(/:\s*$/, "")
              .trim();
            const cap = prop && rawCap.toLowerCase() !== prop.toLowerCase() ? rawCap : "";
            if (cap && prop) {
              bits.push(cap + " (" + prop + ")" + (val !== "" ? " = " + val : ""));
            } else {
              bits.push((prop || rawCap || "field") + (val !== "" ? " = " + val : ""));
            }
            return;
          }
          if (el.tag === "label") {
            const input = findFirst(el, (c) => c.tag === "input" || c.tag === "select" || c.tag === "textarea");
            const prop = input ? (input.attrs["data-prop"] || "").trim() : "";
            let val = "";
            if (input && input.tag === "input") val = String(input.attrs.value || "").trim();
            else if (input && input.tag === "select") {
              const opt = findFirst(input, (o) => o.tag === "option" && o.attrs.selected != null) || findFirst(input, (o) => o.tag === "option");
              val = opt ? cleanText(opt) : "";
            }
            const labelBits = cleanText(el);
            const label = (prop ? labelBits.replace(new RegExp("\\b" + prop + "\\b", "i"), "").trim() : labelBits) || prop || "field";
            bits.push(label + (prop ? " (" + prop + ")" : "") + (val !== "" ? " = " + val : ""));
            return;
          }
          if (el.tag === "td") {
            const prop = (el.attrs["data-prop"] || "").trim();
            const val = cleanText(el);
            bits.push((prop || "field") + (val !== "" ? " = " + val : ""));
          }
        });
        outLines.push("  - area " + legend + ": " + (bits.length ? bits.join("; ") : "(empty)"));
      });
      return outLines;
    }
    const bits = [];
    findAll(wire, (el) => (el.attrs && el.attrs["data-prop"] != null) || el.tag === "button").forEach((el) => {
      if (el.tag === "button") {
        bits.push("button " + cleanText(el));
        return;
      }
      const prop = (el.attrs["data-prop"] || "").trim();
      const val =
        el.tag === "input"
          ? String(el.attrs.value || "").trim()
          : cleanText(el);
      let cap = "";
      if (el.parent && el.parent.tag === "p" && hasClass(el.parent, "label")) {
        const full = cleanText(el.parent);
        const rawCap = (val ? full.slice(0, full.length - val.length) : full).replace(/:\s*$/, "").trim();
        if (rawCap && rawCap.toLowerCase() !== prop.toLowerCase()) cap = rawCap;
      }
      bits.push((cap ? cap + " (" + prop + ")" : prop) + (val !== "" ? " = " + val : ""));
    });
    if (bits.length) outLines.push("  - " + bits.join("; "));
    return outLines;
  }

  function gwtCellLines(cell) {
    const outLines = [];
    if (!cell) return outLines;
    const timelines = findAll(cell, (n) => hasClass(n, "timeline"));
    if (!timelines.length) {
      const cards = childEls(cell).filter((n) => n.tag === "article");
      if (!cards.length) return outLines;
      outLines.push("- GWT timeline:");
      cards.forEach((c) => outLines.push("  " + cardLine(kindOf(c), c, "")));
      return outLines;
    }
    timelines.forEach((tl, i) => {
      const isEmd = hasClass(tl, "emd-gwt");
      const id = (tl.attrs && tl.attrs.id) || "";
      const label = isEmd
        ? "EMD GWT timeline" + (id ? " (" + id + ")" : "")
        : timelines.length > 1
          ? "GWT timeline " + String.fromCharCode(65 + i)
          : "GWT timeline";
      outLines.push("- " + label + ":");
      childEls(tl)
        .filter((n) => n.tag === "article")
        .forEach((c) => outLines.push("  " + cardLine(kindOf(c), c, "")));
    });
    return outLines;
  }

  const comCat = new Map();
  const evtCat = new Map();
  const rmoCat = new Map();
  const errCat = new Map();
  const mapCat = [];

  for (let s = 1; s <= slices; s++) {
    for (const card of mbaBySlc[s]) {
      const k = kindOf(card);
      const t = cardTitle(card);
      if (k === "com" && !comCat.has(t)) {
        const from = ubaBySlc[s].find((a) => kindOf(a) === "scr" || kindOf(a) === "pro");
        const to = lbaBySlc[s].find((a) => kindOf(a) === "evt" || kindOf(a) === "err");
        comCat.set(t, {
          title: t,
          props: schemaNames(card),
          from: from ? kindOf(from).toUpperCase() + " " + cardTitle(from) : "",
          to: to ? kindOf(to).toUpperCase() + " " + cardTitle(to) : "",
          fails: "",
        });
        mapsBySlc[s].forEach((m) => {
          const parsed = parseMap(cleanText(m));
          mapCat.push({
            ...parsed,
            on: "COM " + t + " → " + (to ? kindOf(to).toUpperCase() + " " + cardTitle(to) : "?") + " (SLC" + slcLbl(s) + ")",
          });
        });
      }
      if (k === "rmo" && !rmoCat.has(t)) {
        const schema = schemaNames(card);
        const isColl = schema.includes("[");
        rmoCat.set(t, {
          title: t,
          props: isColl ? "" : schema,
          collections: isColl ? schema : "",
          from: [],
          to: "",
          svc: svcs[0] || "",
        });
        mapsBySlc[s].forEach((m) => {
          const parsed = parseMap(cleanText(m));
          mapCat.push({ ...parsed, on: "→ RMO " + t + " (SLC" + slcLbl(s) + ")" });
        });
      }
    }
    for (const card of lbaBySlc[s]) {
      const k = kindOf(card);
      const t = cardTitle(card);
      if (k === "evt" && !evtCat.has(t)) {
        const fromCom = mbaBySlc[s].find((a) => kindOf(a) === "com");
        evtCat.set(t, {
          title: t,
          svc: svcNameFor(card),
          props: schemaNames(card),
          from: fromCom ? "COM " + cardTitle(fromCom) : "",
          to: [],
        });
      }
      if (k === "err" && !errCat.has(t)) {
        const fromCom = mbaBySlc[s].find((a) => kindOf(a) === "com");
        errCat.set(t, {
          title: t,
          on: fromCom ? "COM " + cardTitle(fromCom) + " (SLC" + slcLbl(s) + ")" : "SLC" + slcLbl(s),
          to: "",
          slc: s,
        });
      }
    }
  }

  const arrows = [];
  for (const j of joins) {
    arrows.push(
      j.fromKind + " " + j.fromTitle + " (SLC" + slcLbl(j.fromSlc) + ") → " + j.toKind + " " + j.toTitle + " (SLC" + slcLbl(j.toSlc) + ")"
    );
    if (j.fromKind === "EVT" && j.toKind === "RMO") {
      if (evtCat.has(j.fromTitle) && !evtCat.get(j.fromTitle).to.includes("RMO " + j.toTitle)) {
        evtCat.get(j.fromTitle).to.push("RMO " + j.toTitle);
      }
      if (rmoCat.has(j.toTitle) && !rmoCat.get(j.toTitle).from.includes("EVT " + j.fromTitle)) {
        rmoCat.get(j.toTitle).from.push("EVT " + j.fromTitle);
      }
    }
    if (j.fromKind === "RMO" && j.toKind === "SCR" && rmoCat.has(j.fromTitle)) {
      rmoCat.get(j.fromTitle).to = "SCR " + j.toTitle;
    }
    if (j.fromKind === "ERR" && j.toKind === "SCR" && errCat.has(j.fromTitle)) {
      errCat.get(j.fromTitle).to = "SCR " + j.toTitle + " (SLC" + slcLbl(j.toSlc) + ")";
      const com = mbaBySlc[errCat.get(j.fromTitle).slc]?.find((a) => kindOf(a) === "com");
      if (com && comCat.has(cardTitle(com))) {
        const c = comCat.get(cardTitle(com));
        const fail = "ERR " + j.fromTitle + " → SCR " + j.toTitle;
        c.fails = c.fails ? c.fails + "; " + fail : fail;
      }
    }
  }

  rmoCat.forEach((meta) => {
    if (meta.to) return;
    for (let s = 1; s <= slices; s++) {
      if (!mbaBySlc[s].some((a) => kindOf(a) === "rmo" && cardTitle(a) === meta.title)) continue;
      const scr = ubaBySlc[s].find((a) => kindOf(a) === "scr" || kindOf(a) === "pro");
      if (scr) {
        meta.to = kindOf(scr).toUpperCase() + " " + cardTitle(scr);
        break;
      }
    }
  });
  evtCat.forEach((meta) => {
    if (!meta.to.length) meta.to = ["none"];
  });

  const out = [];
  out.push("# EMD: " + title);
  out.push("");
  out.push("**USRs:** " + (usrs.length ? usrs.join(", ") : "(none)"));
  out.push("**SVCs:** " + (svcs.length ? svcs.join(", ") : "(none)"));
  out.push("");

  out.push("**COMs:**");
  if (!comCat.size) out.push("(none)");
  comCat.forEach((c) => {
    out.push("- COM " + c.title);
    out.push("  - properties: " + (c.props || "(none)"));
    if (c.from) out.push("  - from: " + c.from);
    if (c.to) out.push("  - to: " + c.to);
    if (c.fails) out.push("  - fails: " + c.fails);
  });

  out.push("**EVTs:**");
  if (!evtCat.size) out.push("(none)");
  evtCat.forEach((e) => {
    out.push("- EVT " + e.title + " (" + e.svc + ")");
    out.push("  - properties: " + (e.props || "(none)"));
    if (e.from) out.push("  - from: " + e.from);
    out.push("  - to: " + e.to.join(", "));
  });

  out.push("**RMOs:**");
  if (!rmoCat.size) out.push("(none)");
  rmoCat.forEach((r) => {
    out.push("- RMO " + r.title + (r.svc ? " (" + r.svc + ")" : ""));
    if (r.collections) out.push("  - collections: " + r.collections);
    else out.push("  - properties: " + (r.props || "(none)"));
    out.push("  - from: " + (r.from.length ? r.from.join(", ") : "none"));
    if (r.to) out.push("  - to: " + r.to);
  });

  out.push("");
  out.push("**WFLs:**");
  if (!wfls.length) out.push("(none)");
  wfls.forEach((w) => out.push("- WFL" + w.n + " " + w.goal + ": SLC" + slcLbl(w.start) + "–SLC" + slcLbl(w.end)));

  out.push("");
  out.push("**MAPs:**");
  if (!mapCat.length) out.push("(none)");
  else mapCat.forEach((m) => out.push("- MAP " + m.name + ": " + m.inputs + " → " + m.outputs + ", on " + m.on));

  out.push("");
  out.push("**ERRs:**");
  if (!errCat.size) out.push("(none)");
  else errCat.forEach((e) => out.push("- ERR " + e.title + ", on " + e.on + (e.to ? " → " + e.to : "")));

  out.push("");
  out.push("**Diagram:**");
  out.push("");
  out.push("| | " + Array.from({ length: slices }, (_, i) => "SLC" + slcLbl(i + 1)).join(" | ") + " |");
  out.push("|" + Array.from({ length: slices + 1 }, () => "---").join("|") + "|");

  const wflRow = ["| **WFL** |"];
  for (let s = 1; s <= slices; s++) {
    const w = wflFor(s);
    wflRow.push(!w ? " |" : s === w.start ? " WFL" + w.n + " " + w.goal + " |" : " WFL" + w.n + " |");
  }
  out.push(wflRow.join(""));

  usrs.forEach((usr) => {
    const lk = usr.replace(/\s*\(.*$/, "").trim().toLowerCase().replace(/\s+/g, "-");
    const row = ["| **UBA: " + usr + "** |"];
    for (let s = 1; s <= slices; s++) {
      const use = ubaBySlc[s].filter((a) => a._usrLane === lk || a._usr === usr);
      row.push(use.length ? " " + use.map((a) => kindOf(a).toUpperCase() + " " + cardTitle(a)).join(", ") + " |" : " |");
    }
    out.push(row.join(""));
  });

  const mbaRow = ["| **MBA** |"];
  for (let s = 1; s <= slices; s++) {
    const cards = mbaBySlc[s];
    if (!cards.length) {
      mbaRow.push(" |");
      continue;
    }
    const maps = mapsBySlc[s].map((m) => "MAP " + parseMap(cleanText(m)).name);
    mbaRow.push(
      " " +
        cards.map((a) => kindOf(a).toUpperCase() + " " + cardTitle(a)).join(", ") +
        (maps.length ? " ← " + maps.join(", ") : "") +
        " |"
    );
  }
  out.push(mbaRow.join(""));

  svcs.forEach((svc) => {
    const lk = svc.toLowerCase().replace(/\s+/g, "-");
    const row = ["| **LBA: " + svc + "** |"];
    for (let s = 1; s <= slices; s++) {
      const use = lbaBySlc[s].filter((a) => a._svcLane === lk);
      row.push(use.length ? " " + use.map((a) => kindOf(a).toUpperCase() + " " + cardTitle(a)).join(", ") + " |" : " |");
    }
    out.push(row.join(""));
  });

  const gwtCells = info.boardKids.filter((c) => hasClass(c, "gwt"));
  const gwtRow = ["| **GWT** |"];
  for (let s = 1; s <= slices; s++) {
    const cell = gwtCells.find((c) => parseInt(c.attrs["data-slc"] || "0", 10) === s);
    const has = cell && findFirst(cell, (n) => n.tag === "article");
    gwtRow.push(has ? " yes |" : " |");
  }
  out.push(gwtRow.join(""));

  out.push("");
  out.push("**Slice types:**");
  const comS = info.sliceMeta.filter((m) => m.type === "COM").map((m) => (m.hasErr ? "SLC" + (m.slcLabel || m.slc) + " (ERR)" : "SLC" + (m.slcLabel || m.slc)));
  const rmoS = info.sliceMeta.filter((m) => m.type === "RMO").map((m) => "SLC" + (m.slcLabel || m.slc));
  const navS = info.sliceMeta.filter((m) => m.type === "NAV").map((m) => "SLC" + (m.slcLabel || m.slc));
  if (comS.length) out.push("- COM slices: " + comS.join(", "));
  if (rmoS.length) out.push("- RMO slices: " + rmoS.join(", "));
  if (navS.length) out.push("- NAV slices: " + navS.join(", "));

  out.push("");
  out.push("**Arrows between SLCs:**");
  if (!arrows.length) out.push("(none)");
  else arrows.forEach((a) => out.push("- " + a));

  out.push("");
  out.push("**Properties:**");
  out.push("");
  wfls.forEach((w) => {
    out.push("**WFL" + w.n + " " + w.goal + " (SLC" + slcLbl(w.start) + "–SLC" + slcLbl(w.end) + ")**");
    out.push("");
    for (let s = w.start; s <= w.end; s++) {
      const m = info.sliceMeta[s - 1];
      const kindLbl = m.type === "COM" ? (m.hasErr ? "COM slice, ERR" : "COM slice") : m.type === "RMO" ? "RMO slice" : "NAV slice";
      out.push("**SLC" + slcLbl(s) + " (" + kindLbl + ")**");
      ubaBySlc[s].forEach((a) => {
        const who = a._usr ? " (" + a._usr.replace(/\s*\(.*$/, "").trim() + ")" : "";
        if (kindOf(a) === "scr") {
          scrWireLines(a, who).forEach((l) => out.push(l));
        } else {
          const pairs = kindOf(a) === "pro" ? propPairs(a) : [];
          const propTail = pairs.length ? ": " + pairs.map((p) => p.name + (p.value ? " = " + p.value : "")).join(", ") : "";
          out.push("- " + kindOf(a).toUpperCase() + " " + cardTitle(a) + who + propTail);
        }
      });
      mbaBySlc[s].forEach((a) => {
        out.push(cardLine(kindOf(a), a, kindOf(a) === "rmo" ? svcs[0] || "" : ""));
      });
      mapsBySlc[s].forEach((mp) => {
        const parsed = parseMap(cleanText(mp));
        out.push("  - MAP " + parsed.name + ": " + parsed.inputs + " → " + parsed.outputs);
      });
      lbaBySlc[s].forEach((a) => {
        out.push(cardLine(kindOf(a), a, svcNameFor(a)));
      });
      const gCell = gwtCells.find((c) => parseInt(c.attrs["data-slc"] || "0", 10) === s);
      gwtCellLines(gCell).forEach((l) => out.push(l));
      out.push("");
    }
  });

  return out.join("\n").replace(/\n{3,}/g, "\n\n") + "\n";
}
