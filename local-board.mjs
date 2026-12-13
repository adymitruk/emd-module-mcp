/**
 * Headless event-sourced board store for MCP.
 * Keeps every created/opened EMD backed by an append-only event log (with branches & cursor),
 * reuses diagram/builder.js, diagram/compile.js, board-parser.mjs, and analyzer/core.js.
 */
import zlib from "node:zlib";
import {
  getAst,
  getBoardHtml,
  listWorkflows,
  listSlices,
  listUsers,
  listServices,
  listCards,
  listJoins,
  getPropertyFlow,
} from "./board-parser.mjs";

const VIEWER_BASE_URL = "https://eventmodeling.ai/emd/";

export function viewerUrlForPayload(payload) {
  const json = typeof payload === "string" ? payload : JSON.stringify(payload);
  const gz = zlib.gzipSync(Buffer.from(json, "utf8")).toString("base64url");
  return `${VIEWER_BASE_URL}#events-gz=${gz}`;
}

function normalizeProps(raw) {
  if (!Array.isArray(raw)) return [];
  return raw
    .map((p) => ({
      name: String((p && p.name) || "").trim(),
      value: p && p.value != null ? String(p.value) : "",
    }))
    .filter((p) => p.name);
}

function normalizeCollections(raw) {
  if (!Array.isArray(raw)) return [];
  return raw
    .map((col) => {
      if (!col || typeof col !== "object") return null;
      const headers = Array.isArray(col.headers) ? col.headers.map((h) => String(h || "")) : [];
      const rows = Array.isArray(col.rows)
        ? col.rows.map((row) =>
            Array.isArray(row)
              ? row.map((cell) => {
                  if (cell && typeof cell === "object") {
                    return {
                      prop: cell.prop ? String(cell.prop) : "",
                      text: String(cell.text != null ? cell.text : cell.value != null ? cell.value : ""),
                    };
                  }
                  return String(cell != null ? cell : "");
                })
              : []
          )
        : [];
      return {
        name: String(col.name || col.title || "").trim(),
        headers,
        rows,
      };
    })
    .filter((c) => c && (c.name || c.headers.length || c.rows.length));
}

function buildWireFromParams(p, defaultDataClass, submitLabel) {
  if (p.wire && typeof p.wire === "object") return p.wire;
  const fields = Array.isArray(p.screenFields) ? p.screenFields : [];
  const areas = Array.isArray(p.screenAreas) ? p.screenAreas : [];
  if (!fields.length && !areas.length) return undefined;
  const nodeForField = (f) => {
    if (!f || typeof f !== "object") return null;
    const name = String(f.name || "").trim();
    const caption = f.caption != null ? String(f.caption) : name;
    const val = f.value == null ? "" : String(f.value);
    const kind = String(f.kind || (defaultDataClass === "com-data" ? "text" : "label")).toLowerCase();
    const dc = f.dataClass != null ? String(f.dataClass) : defaultDataClass;
    if (kind === "label" || kind === "display") {
      return {
        type: "label",
        caption: caption ? `${caption}:` : "",
        text: val,
        dataProp: name || undefined,
        dataClass: dc || undefined,
      };
    }
    if (kind === "button") {
      return {
        type: "button",
        text: caption || val || "Action",
        dataProp: name || undefined,
        dataClass: dc || undefined,
      };
    }
    return {
      type: kind === "date" ? "date" : "text",
      caption,
      value: val,
      dataProp: name || undefined,
      dataClass: dc || undefined,
      readonly: false,
    };
  };
  const children = [];
  for (const a of areas) {
    if (!a || typeof a !== "object") continue;
    const sub = Array.isArray(a.items) ? a.items : Array.isArray(a.fields) ? a.fields : [];
    children.push({
      type: "area",
      legend: String(a.title || a.legend || ""),
      children: sub.map(nodeForField).filter(Boolean),
    });
  }
  for (const f of fields) {
    const node = nodeForField(f);
    if (node) children.push(node);
  }
  if (submitLabel && fields.length) {
    children.push({ type: "row", align: "end", children: [{ type: "button", text: submitLabel }] });
  }
  return { type: "col", children };
}

function buildGwtTimelineEvents(gwtInput, insertAt, isEmd, rmoId) {
  const arr = Array.isArray(gwtInput) ? gwtInput : [];
  const evs = [];
  const explicitBuf = [];
  const pushAsCard = (entry, fallbackKind, out) => {
    if (!entry) return;
    if (typeof entry === "string" && entry.trim()) {
      out.push({ kind: fallbackKind, title: entry.trim(), props: [], collections: [] });
    } else if (typeof entry === "object") {
      const title = String(entry.title || entry.text || "").trim();
      const props = normalizeProps(entry.props);
      const collections = normalizeCollections(entry.collections);
      if (title || props.length || collections.length) {
        out.push({
          kind: String(entry.kind || fallbackKind).toLowerCase(),
          title: title || fallbackKind.toUpperCase(),
          props,
          collections,
        });
      }
    }
  };
  const flushExplicit = () => {
    if (explicitBuf.length) {
      evs.push({
        type: "GwtTimelineAdded",
        slc: insertAt,
        isEmd: !!isEmd,
        rmoId: rmoId || "",
        cards: explicitBuf.splice(0, explicitBuf.length),
      });
    }
  };
  const listOf = (v) => (Array.isArray(v) ? v : v != null ? [v] : []);
  for (const item of arr) {
    if (!item || typeof item !== "object") continue;
    if (item.kind && item.title) {
      pushAsCard(item, String(item.kind).toLowerCase(), explicitBuf);
      continue;
    }
    flushExplicit();
    const scenarioCards = [];
    listOf(item.given).forEach((g) => pushAsCard(g, "evt", scenarioCards));
    listOf(item.when).forEach((w) => pushAsCard(w, "com", scenarioCards));
    listOf(item.then).forEach((t) => pushAsCard(t, "evt", scenarioCards));
    if (!item.given && !item.when && !item.then && (item.title || item.text)) {
      pushAsCard(item, "evt", scenarioCards);
    }
    if (scenarioCards.length) {
      evs.push({
        type: "GwtTimelineAdded",
        slc: insertAt,
        isEmd: !!isEmd,
        rmoId: rmoId || "",
        cards: scenarioCards,
      });
    }
  }
  flushExplicit();
  return evs;
}

function appendAnnotationEvents(evs, insertAt, rmoId, p) {
  if (Array.isArray(p.maps)) {
    for (const m of p.maps) {
      const text = typeof m === "string" ? m.trim() : m && typeof m.text === "string" ? m.text.trim() : "";
      if (text) evs.push({ type: "MapAdded", slc: insertAt, text });
    }
  }
  if (Array.isArray(p.gwt) && p.gwt.length) {
    evs.push(...buildGwtTimelineEvents(p.gwt, insertAt, false, rmoId));
  }
}

export function createLocalBoardRegistry({ builder, renderEventsBoardHtml, analyzerCore }) {
  const sessions = new Map();
  let nextBoardNum = 1;
  let activeBoardId = null;

  function sliceLbl(state, slc) {
    if (typeof builder.sliceLabel === "function") {
      return builder.sliceLabel(slc, state.wfls || []);
    }
    const n = Number(slc) || 0;
    const wfls = Array.isArray(state && state.wfls) ? state.wfls : [];
    for (let i = 0; i < wfls.length; i += 1) {
      const w = wfls[i];
      if (w && w.end >= w.start && n >= w.start && n <= w.end) {
        return `${i + 1}.${n - w.start + 1}`;
      }
    }
    return String(n || slc);
  }

  function currentHead(session) {
    return session.history.heads.find((h) => h.id === session.history.headId) || session.history.heads[0];
  }

  function activeEvents(session) {
    const h = currentHead(session);
    const list = h && Array.isArray(h.events) ? h.events : [];
    const cur = Math.max(0, Math.min(session.cursor, list.length));
    return list.slice(0, cur);
  }

  function project(session) {
    return builder.projectEvents(activeEvents(session));
  }

  function renderHtml(session) {
    const events = activeEvents(session);
    return renderEventsBoardHtml(events, {
      diagramBase: session.diagramBase || "../../diagram/",
      embedEvents: true,
    });
  }

  function uniqueId(state, kind, title) {
    const existing = new Set(Object.keys((state && state.cardsById) || {}));
    const base = `${kind}-${builder.kebab(title)}`;
    if (!existing.has(base)) return base;
    let n = 2;
    while (existing.has(`${base}-${n}`)) n += 1;
    return `${base}-${n}`;
  }

  function appendEvents(session, evs) {
    const h = currentHead(session);
    if (session.cursor < h.events.length) {
      session.branchSeq += 1;
      const forkId = `branch-${session.branchSeq}`;
      const forked = {
        id: forkId,
        name: forkId,
        parentId: h.id,
        forkStep: session.cursor,
        events: h.events.slice(0, session.cursor).concat(evs),
        archived: false,
      };
      session.history.heads.push(forked);
      session.history.headId = forkId;
      session.cursor = forked.events.length;
    } else {
      h.events.push(...evs);
      session.cursor = h.events.length;
    }
    session.history.cursor = session.cursor;
    const st = project(session);
    if (st.title) session.title = st.title;
  }

  function resolveMacroTarget(state, p) {
    const wfls = Array.isArray(state && state.wfls) ? state.wfls : [];
    const hasWflIdx = p.wflIndex != null && String(p.wflIndex).trim() !== "";
    let needNewWfl = false;
    let targetWfl = 0;
    if (hasWflIdx) {
      const idx = Number(p.wflIndex);
      if (!Number.isInteger(idx) || idx < 0 || idx >= wfls.length) {
        throw new Error(
          `wflIndex ${p.wflIndex} is out of range (valid: ${wfls.length ? `0..${wfls.length - 1}` : "none yet"}). Call edit_add_workflow first.`
        );
      }
      targetWfl = idx;
    } else if (wfls.length > 0) {
      targetWfl = wfls.length - 1;
    } else {
      needNewWfl = true;
      targetWfl = 0;
    }

    const totalSlices = Number(state && state.slices) || 0;
    const cards = Object.values((state && state.cardsById) || {});
    const isSeam = (pos) => {
      if (!Number.isFinite(pos) || pos < 2) return false;
      const leftPros = cards.filter((c) => c.slc === pos - 1 && c.band === "uba" && c.kind === "pro");
      return leftPros.some((lp) =>
        cards.some((rp) => rp.slc === pos && rp.band === "uba" && rp.kind === "pro" && rp.lane === lp.lane)
      );
    };

    let insertAt;
    if (p.at != null && String(p.at).trim() !== "") {
      const req = Number(p.at);
      if (!Number.isInteger(req) || req < 1 || req > totalSlices + 1) {
        throw new Error(`Invalid 'at' position ${p.at}; valid range is 1..${totalSlices + 1}.`);
      }
      if (isSeam(req)) {
        throw new Error(
          `Cannot insert inside a locked PRO unit between SLC${sliceLbl(state, req - 1)} and SLC${sliceLbl(state, req)}.`
        );
      }
      if (p.strict === true && req <= totalSlices && p.insert !== true) {
        throw new Error(
          `Slice ${req} (SLC${sliceLbl(state, req)}) is already occupied (strict mode). Omit 'at' to append to workflow, or pass insert: true to shift existing slices right.`
        );
      }
      insertAt = req;
    } else if (needNewWfl) {
      insertAt = totalSlices + 1;
    } else {
      const owner = wfls[targetWfl];
      if (owner && owner.end >= owner.start) {
        insertAt = owner.end + 1;
      } else {
        let prevEnd = 0;
        for (let i = targetWfl - 1; i >= 0; i -= 1) {
          if (wfls[i] && wfls[i].end >= wfls[i].start) {
            prevEnd = wfls[i].end;
            break;
          }
        }
        insertAt = prevEnd + 1;
      }
    }

    return { needNewWfl, targetWfl, insertAt };
  }

  function validateCanonicalJoin(state, fromCard, toCard, incomingSourceIdsOverride) {
    if (!fromCard) throw new Error("Source card not found.");
    if (!toCard) throw new Error("Target card not found.");
    const fromKind = String(fromCard.kind || "").toLowerCase();
    const toKind = String(toCard.kind || "").toLowerCase();
    const fk = fromKind.toUpperCase();
    const tk = toKind.toUpperCase();
    const allowed =
      (fromKind === "evt" && toKind === "rmo") ||
      (fromKind === "rmo" && toKind === "scr") ||
      (fromKind === "err" && toKind === "scr");
    if (!allowed) {
      throw new Error(
        `Invalid join ${fk} '${fromCard.title}' -> ${tk} '${toCard.title}'. Only cross-slice EVT->RMO, RMO->SCR, and ERR->SCR connectors are stored; within-slice links (SCR->COM, COM->EVT, RMO->SCR, RMO->PRO, PRO->COM) are implicit.`
      );
    }
    if (!(fromCard.slc < toCard.slc)) {
      throw new Error(
        `Connector from '${fromCard.title}' (SLC${sliceLbl(state, fromCard.slc)}) to '${toCard.title}' (SLC${sliceLbl(state, toCard.slc)}) must flow strictly left -> right (from.slc < to.slc).`
      );
    }
    if (fromKind === "evt" && toKind === "rmo") {
      const srcIds = Array.isArray(incomingSourceIdsOverride)
        ? incomingSourceIdsOverride
        : (state.joins || [])
            .map((pair) => {
              if (typeof pair === "string") {
                const idx = pair.indexOf(":");
                return idx > 0 ? { fromId: pair.slice(0, idx), toId: pair.slice(idx + 1) } : null;
              }
              return pair;
            })
            .filter((j) => j && j.toId === toCard.id)
            .map((j) => j.fromId)
            .concat([fromCard.id]);
      const svcLanes = new Set();
      for (const sid of srcIds) {
        const sc = sid === fromCard.id ? fromCard : state.cardsById && state.cardsById[sid];
        if (sc && sc.kind === "evt" && sc.lane) svcLanes.add(sc.lane);
      }
      if (fromCard.lane) svcLanes.add(fromCard.lane);
      if (svcLanes.size > 1) {
        throw new Error(
          `RMO '${toCard.title}' may only project EVTs from one SVC lane (found: ${[...svcLanes].join(", ")}); use add_processor_unit to cross services.`
        );
      }
    }
  }

  function createSession({ events = [], filePath = null, diagramBase = "../../diagram/" }) {
    const boardId = `local-${nextBoardNum++}`;
    const list = Array.isArray(events) ? events.map((e) => ({ ...e })) : [];
    const st = builder.projectEvents(list);
    const session = {
      boardId,
      title: st.title || "Untitled EMD",
      filePath,
      diagramBase,
      cursor: list.length,
      branchSeq: 0,
      history: {
        version: 2,
        headId: "main",
        cursor: list.length,
        heads: [
          {
            id: "main",
            name: "main",
            parentId: null,
            forkStep: null,
            events: list,
            archived: false,
          },
        ],
      },
    };
    sessions.set(boardId, session);
    activeBoardId = boardId;
    return session;
  }

  function resolveSession(boardId) {
    const id = boardId || activeBoardId;
    if (id && sessions.has(id)) return sessions.get(id);
    if (!boardId && sessions.size > 0) {
      const first = sessions.values().next().value;
      activeBoardId = first.boardId;
      return first;
    }
    return null;
  }

  function assertCursor(session, p) {
    if (
      p &&
      p.expectedCursor != null &&
      Number.isFinite(Number(p.expectedCursor)) &&
      session.cursor !== Number(p.expectedCursor)
    ) {
      throw new Error(`Cursor conflict: expectedCursor=${p.expectedCursor}, actual=${session.cursor}.`);
    }
  }

  function dispatch(boardId, method, params) {
    const session = resolveSession(boardId);
    if (!session) throw new Error("No event-sourced board session open (call create_board or open_board first).");
    const p = params && typeof params === "object" ? params : {};

    switch (method) {
      case "get_ast":
      case "export_ast":
        return getAst(renderHtml(session));
      case "get_board_html":
        return getBoardHtml(renderHtml(session));
      case "list_workflows": {
        const st = project(session);
        return (st.wfls || []).map((w, i) => ({
          n: w.n || i + 1,
          goal: w.goal,
          start: w.start,
          end: w.end,
          span: w.end >= w.start && w.start >= 1 ? w.end - w.start + 1 : 0,
          startLabel: w.end >= w.start && w.start >= 1 ? sliceLbl(st, w.start) : "",
          endLabel: w.end >= w.start && w.start >= 1 ? sliceLbl(st, w.end) : "",
        }));
      }
      case "list_slices":
        return listSlices(renderHtml(session));
      case "list_users":
        return (project(session).usrs || []).map((u) => ({ name: u.name, lane: u.lane }));
      case "list_services":
        return (project(session).svcs || []).map((s) => ({ name: s.name, lane: s.lane }));
      case "list_cards":
        return listCards(renderHtml(session), p);
      case "list_joins":
        return listJoins(renderHtml(session));
      case "get_property_flow":
        return getPropertyFlow(renderHtml(session), p);
      case "search_board": {
        const query = String(p.query != null ? p.query : "").trim();
        if (!query) throw new Error("query is required.");
        const limit = Number.isFinite(Number(p.limit)) && Number(p.limit) > 0 ? Number(p.limit) : 200;
        const matches = builder.searchBoardState(project(session), query, limit);
        return { query, count: matches.length, matches };
      }
      case "analyze_board": {
        if (!analyzerCore) throw new Error("Analyzer core module is not available.");
        const st = project(session);
        return analyzerCore.analyzeState(analyzerCore.stateToAnalyzerInput(st));
      }
      case "export_events": {
        const h = currentHead(session);
        const evs = activeEvents(session);
        return {
          headId: h.id,
          cursor: session.cursor,
          total: h.events.length,
          events: evs,
          history: session.history,
          viewerUrl: viewerUrlForPayload(session.history.heads.length > 1 ? session.history : evs),
        };
      }
      case "list_events": {
        const h = currentHead(session);
        const all = h.events || [];
        const off = Math.max(0, Number(p.offset) || 0);
        const lim = Number.isFinite(Number(p.limit)) && Number(p.limit) > 0 ? Number(p.limit) : all.length;
        return {
          headId: h.id,
          cursor: session.cursor,
          total: all.length,
          events: all.slice(off, off + lim),
        };
      }
      case "list_branches":
        return {
          headId: session.history.headId,
          cursor: session.cursor,
          heads: session.history.heads.map((h) => ({
            id: h.id,
            name: h.name,
            parentId: h.parentId || null,
            forkStep: h.forkStep != null ? h.forkStep : null,
            length: h.events.length,
          })),
        };
      case "seek_history": {
        assertCursor(session, p);
        const h = currentHead(session);
        const maxLen = h.events.length;
        session.cursor = Math.max(0, Math.min(Number(p.cursor) || 0, maxLen));
        session.history.cursor = session.cursor;
        return {
          headId: h.id,
          cursor: session.cursor,
          appliedCursor: session.cursor,
          max: maxLen,
        };
      }
      case "fork_branch": {
        const h = currentHead(session);
        session.branchSeq += 1;
        const forkId = `branch-${session.branchSeq}`;
        const forkName = typeof p.name === "string" && p.name.trim() ? p.name.trim() : forkId;
        const forked = {
          id: forkId,
          name: forkName,
          parentId: h.id,
          forkStep: session.cursor,
          events: h.events.slice(0, session.cursor),
          archived: false,
        };
        session.history.heads.push(forked);
        session.history.headId = forkId;
        session.cursor = forked.events.length;
        session.history.cursor = session.cursor;
        return {
          headId: forkId,
          name: forkName,
          cursor: session.cursor,
          appliedCursor: session.cursor,
        };
      }
      case "switch_branch": {
        const targetId = String(p.headId || "").trim();
        const target = session.history.heads.find((h) => h.id === targetId);
        if (!target) throw new Error(`Branch not found: ${targetId}`);
        session.history.headId = targetId;
        session.cursor = target.events.length;
        session.history.cursor = session.cursor;
        return {
          headId: targetId,
          cursor: session.cursor,
          appliedCursor: session.cursor,
        };
      }
      case "undo": {
        const h = currentHead(session);
        session.cursor = Math.max(0, session.cursor - 1);
        session.history.cursor = session.cursor;
        return { headId: h.id, cursor: session.cursor, appliedCursor: session.cursor };
      }
      case "redo": {
        const h = currentHead(session);
        session.cursor = Math.min(h.events.length, session.cursor + 1);
        session.history.cursor = session.cursor;
        return { headId: h.id, cursor: session.cursor, appliedCursor: session.cursor };
      }
      case "edit_set_board_title": {
        assertCursor(session, p);
        const title = String(p.title || "").trim();
        if (!title) throw new Error("title is required.");
        appendEvents(session, [{ type: "BoardTitleSet", title }]);
        return { title, appliedCursor: session.cursor };
      }
      case "edit_add_workflow": {
        assertCursor(session, p);
        const stBefore = project(session);
        const goal = String(p.goal || "New workflow");
        const nextSlc = (stBefore.slices || 0) + 1;
        const wflIndex = (stBefore.wfls || []).length;
        appendEvents(session, [{ type: "WorkflowAdded", goal }]);
        return {
          wflIndex,
          slc: nextSlc,
          goal,
          appliedCursor: session.cursor,
          workflowCount: wflIndex + 1,
        };
      }
      case "edit_rename_workflow": {
        assertCursor(session, p);
        const wflIndex = Number(p.wflIndex);
        const goal = String(p.goal || "").trim();
        if (!Number.isFinite(wflIndex) || wflIndex < 0) throw new Error("Invalid wflIndex.");
        if (!goal) throw new Error("goal is required.");
        appendEvents(session, [{ type: "WorkflowRenamed", wflIndex, goal }]);
        return { wflIndex, goal, appliedCursor: session.cursor };
      }
      case "edit_add_user": {
        assertCursor(session, p);
        const name = String(p.name || "").trim();
        if (!name) throw new Error("name is required.");
        appendEvents(session, [{ type: "UserAdded", name }]);
        return { name, appliedCursor: session.cursor };
      }
      case "edit_add_service": {
        assertCursor(session, p);
        const name = String(p.name || "").trim();
        if (!name) throw new Error("name is required.");
        appendEvents(session, [{ type: "ServiceAdded", name }]);
        return { name, appliedCursor: session.cursor };
      }
      case "edit_rename_lane": {
        assertCursor(session, p);
        const band = String(p.band || "").toLowerCase();
        const lane = String(p.lane || "").trim();
        const name = String(p.name || "").trim();
        if ((band !== "usr" && band !== "svc") || !lane || !name) {
          throw new Error("band ('usr'|'svc'), lane, and name are required.");
        }
        appendEvents(session, [{ type: "LaneRenamed", band, lane, name }]);
        return { band, lane, name, appliedCursor: session.cursor };
      }
      case "edit_add_slice": {
        assertCursor(session, p);
        const curState = project(session);
        const target = resolveMacroTarget(curState, p);
        const stType = p.type ? String(p.type).toLowerCase() : undefined;
        const evs = [];
        if (target.needNewWfl) {
          evs.push({ type: "WorkflowAdded", goal: String(p.workflowGoal || "Workflow 1") });
        }
        evs.push({
          type: "SliceAdded",
          wflIndex: target.targetWfl,
          sliceType: stType,
          at: target.insertAt,
          autoPlaceholder: true,
        });
        appendEvents(session, evs);
        const nextState = project(session);
        return stType === "pro"
          ? {
              slc: target.insertAt,
              rightSlc: target.insertAt + 1,
              slcLabel: sliceLbl(nextState, target.insertAt),
              type: "pro",
              appliedCursor: session.cursor,
              sliceCount: nextState.slices,
              workflowCount: (nextState.wfls || []).length,
            }
          : {
              slc: target.insertAt,
              slcLabel: sliceLbl(nextState, target.insertAt),
              type: stType || null,
              appliedCursor: session.cursor,
              sliceCount: nextState.slices,
              workflowCount: (nextState.wfls || []).length,
            };
      }
      case "edit_remove_slice": {
        assertCursor(session, p);
        const slc = Number(p.slc);
        if (!Number.isFinite(slc) || slc < 1) throw new Error("Valid 1-based slc is required.");
        appendEvents(session, [{ type: "SliceRemoved", slc }]);
        return { removedSlc: slc, appliedCursor: session.cursor };
      }
      case "edit_add_card": {
        assertCursor(session, p);
        const st = project(session);
        const slc = Number(p.slc);
        const kind = String(p.kind || "").toLowerCase();
        const title = String(p.title || "").trim();
        if (!Number.isFinite(slc) || slc < 1 || !kind || !title) {
          throw new Error("slc, kind, and title are required.");
        }
        const band =
          p.band || (kind === "scr" || kind === "pro" ? "uba" : kind === "evt" || kind === "err" ? "lba" : "mba");
        const lane = p.lane ? String(p.lane) : "";
        const id = p.id ? String(p.id) : uniqueId(st, kind, title);
        const props = normalizeProps(p.props);
        if (kind === "scr" && props.length) {
          throw new Error(
            "SCR cards store example data in their wireframe ('wire' or macro 'screenFields'), not in card 'props'."
          );
        }
        const collections = normalizeCollections(p.collections);
        const wire = p.wire && typeof p.wire === "object" ? p.wire : undefined;
        appendEvents(session, [{ type: "CardAdded", id, slc, band, lane, kind, title, props, collections, wire }]);
        return { id, slc, band, lane, kind, title, appliedCursor: session.cursor };
      }
      case "edit_update_card": {
        assertCursor(session, p);
        const st = project(session);
        const cardId = String(p.cardId || "").trim();
        if (!cardId) throw new Error("cardId is required.");
        const card = st.cardsById && st.cardsById[cardId];
        if (!card) throw new Error(`Card not found: ${cardId}`);
        if (card.kind === "scr" && Array.isArray(p.props) && normalizeProps(p.props).length) {
          throw new Error(
            "SCR cards store example data in their wireframe ('wire' or macro 'screenFields'), not in card 'props'."
          );
        }
        const evs = [];
        if (typeof p.title === "string") evs.push({ type: "CardRenamed", cardId, title: p.title });
        if (typeof p.lane === "string" && p.lane.trim()) evs.push({ type: "CardMovedLane", cardId, lane: p.lane.trim() });
        if (Array.isArray(p.props)) evs.push({ type: "CardPropsSet", cardId, props: normalizeProps(p.props) });
        if (Array.isArray(p.collections)) {
          evs.push({ type: "CardCollectionsSet", cardId, collections: normalizeCollections(p.collections) });
        }
        if (p.wire && typeof p.wire === "object") evs.push({ type: "ScreenWireSet", cardId, wire: p.wire });
        if (!evs.length) throw new Error("No update fields specified.");
        appendEvents(session, evs);
        return { cardId, updatedEvents: evs.length, appliedCursor: session.cursor };
      }
      case "edit_rename_event": {
        assertCursor(session, p);
        const st = project(session);
        const cardId = String(p.cardId || "").trim();
        const newTitle = String(p.newTitle != null ? p.newTitle : p.title || "").trim();
        if (!cardId) throw new Error("cardId is required.");
        if (!newTitle) throw new Error("newTitle is required.");
        const card = st.cardsById && st.cardsById[cardId];
        if (!card) throw new Error(`Card not found: ${cardId}`);
        if (String(card.kind || "").toLowerCase() !== "evt") {
          throw new Error(`Card ${cardId} is '${card.kind}', expected 'evt'. Use edit_update_card for non-EVT titles.`);
        }
        const oldTitle = String(card.title || "").trim();
        const propagate = p.propagate !== false;
        if (oldTitle !== newTitle) {
          appendEvents(session, [{ type: "EventRenamed", cardId, oldTitle, newTitle, propagate }]);
        }
        return { ok: true, cardId, oldTitle, newTitle, propagate, appliedCursor: session.cursor };
      }
      case "edit_rename_property": {
        assertCursor(session, p);
        const st = project(session);
        const cardId = String(p.cardId || "").trim();
        const oldName = String(p.oldName || "").trim();
        const newName = String(p.newName || "").trim();
        if (!cardId || !oldName || !newName) throw new Error("cardId, oldName, and newName are required.");
        const card = st.cardsById && st.cardsById[cardId];
        if (!card) throw new Error(`Card not found: ${cardId}`);
        const plan = builder.analyzePropertyRename(st, cardId, oldName, newName);
        if (oldName !== newName) {
          appendEvents(session, [
            {
              type: "PropertyRenamed",
              cardId,
              oldName,
              newName,
              propagated: !!plan.propagated,
            },
          ]);
        }
        return {
          ok: true,
          cardId,
          oldName,
          newName,
          propagated: !!plan.propagated,
          reason: plan.reason,
          affectedCards: plan.affectedCards,
          affectedWireframes: plan.affectedWireframes,
          affectedMaps: plan.affectedMaps,
          affectedGwts: plan.affectedGwts,
          appliedCursor: session.cursor,
        };
      }
      case "edit_remove_card": {
        assertCursor(session, p);
        const st = project(session);
        const cardId = String(p.cardId || "").trim();
        if (!cardId) throw new Error("cardId is required.");
        if (!st.cardsById || !st.cardsById[cardId]) throw new Error(`Card not found: ${cardId}`);
        appendEvents(session, [{ type: "CardRemoved", cardId }]);
        return { removedCardId: cardId, appliedCursor: session.cursor };
      }
      case "edit_add_join": {
        assertCursor(session, p);
        const st = project(session);
        const fromId = String(p.fromId || "").trim();
        const toId = String(p.toId || "").trim();
        if (!fromId || !toId) throw new Error("fromId and toId are required.");
        validateCanonicalJoin(st, st.cardsById && st.cardsById[fromId], st.cardsById && st.cardsById[toId]);
        appendEvents(session, [{ type: "JoinAdded", fromId, toId }]);
        return { fromId, toId, appliedCursor: session.cursor };
      }
      case "edit_set_joins": {
        assertCursor(session, p);
        const st = project(session);
        const targetId = String(p.targetId || "").trim();
        if (!targetId) throw new Error("targetId is required.");
        const toCard = st.cardsById && st.cardsById[targetId];
        if (!toCard) throw new Error(`Target card not found: ${targetId}`);
        const srcIds = Array.isArray(p.sourceIds) ? p.sourceIds.map(String) : [];
        for (const sid of srcIds) {
          validateCanonicalJoin(st, st.cardsById && st.cardsById[sid], toCard, srcIds);
        }
        appendEvents(session, [{ type: "JoinsSet", targetId, sourceIds: srcIds }]);
        return { targetId, sourceIds: srcIds, appliedCursor: session.cursor };
      }
      case "edit_add_map": {
        assertCursor(session, p);
        const slc = Number(p.slc);
        const text = String(p.text || "").trim();
        if (!Number.isFinite(slc) || slc < 1 || !text) throw new Error("slc and text are required.");
        appendEvents(session, [{ type: "MapAdded", slc, text }]);
        return { slc, text, cursor: session.cursor, appliedCursor: session.cursor };
      }
      case "edit_add_gwt": {
        assertCursor(session, p);
        const st = project(session);
        const slc = Number(p.slc);
        if (!Number.isInteger(slc) || slc < 1 || slc > (st.slices || 0)) {
          throw new Error(`Invalid slc ${p.slc}; valid range is 1..${st.slices || 0}.`);
        }
        const rawInput = Array.isArray(p.cards)
          ? p.cards
          : Array.isArray(p.gwt)
            ? p.gwt
            : p.given || p.when || p.then
              ? [{ given: p.given, when: p.when, then: p.then }]
              : [];
        const gwtEvs = buildGwtTimelineEvents(rawInput, slc, !!p.isEmd, p.rmoId ? String(p.rmoId) : "");
        const cardCount = gwtEvs.reduce((sum, ev) => sum + (ev.cards ? ev.cards.length : 0), 0);
        if (!cardCount) throw new Error("Provide non-empty gwt ([{given, when, then}]) or cards.");
        appendEvents(session, gwtEvs);
        const nextSt = project(session);
        return {
          slc,
          slcLabel: sliceLbl(nextSt, slc),
          timelineCount: gwtEvs.length,
          cardCount,
          cursor: session.cursor,
          appliedCursor: session.cursor,
        };
      }
      case "add_command_slice": {
        assertCursor(session, p);
        const commandTitle = String(p.commandTitle || "").trim();
        if (!commandTitle) throw new Error("commandTitle is required.");
        const screenTitle = String(p.screenTitle || commandTitle);
        const eventTitle = String(p.eventTitle || `${commandTitle} Done`);
        const curState = project(session);
        const target = resolveMacroTarget(curState, p);
        const evs = [];
        if (target.needNewWfl) {
          evs.push({ type: "WorkflowAdded", goal: String(p.workflowGoal || "Workflow 1") });
        }
        const firstUba = curState.usrs && curState.usrs[0] ? curState.usrs[0].lane : "";
        const firstLba = curState.svcs && curState.svcs[0] ? curState.svcs[0].lane : "";
        let userLane = p.userLane ? String(p.userLane).trim() : firstUba;
        if (!userLane) {
          userLane = "user";
          evs.push({ type: "UserAdded", name: "User" });
        }
        let serviceLane = p.serviceLane ? String(p.serviceLane).trim() : firstLba;
        if (!serviceLane) {
          serviceLane = "service";
          evs.push({ type: "ServiceAdded", name: "Service" });
        }
        const props = normalizeProps(p.props);
        const comProps = Array.isArray(p.comProps) ? normalizeProps(p.comProps) : props;
        const evtProps = Array.isArray(p.evtProps) ? normalizeProps(p.evtProps) : props;
        const collections = normalizeCollections(p.collections);
        const scrWire = buildWireFromParams(p, "com-data", commandTitle);
        const scrId = uniqueId(curState, "scr", screenTitle);
        const comId = uniqueId(curState, "com", commandTitle);
        const evtId = uniqueId(curState, "evt", eventTitle);
        evs.push(
          { type: "SliceAdded", wflIndex: target.targetWfl, sliceType: "com", at: target.insertAt, autoPlaceholder: false },
          {
            type: "CardAdded",
            id: scrId,
            slc: target.insertAt,
            band: "uba",
            lane: userLane,
            kind: "scr",
            title: screenTitle,
            props: [],
            collections: [],
            wire: scrWire,
          },
          { type: "CardAdded", id: comId, slc: target.insertAt, band: "mba", lane: "", kind: "com", title: commandTitle, props: comProps, collections },
          { type: "CardAdded", id: evtId, slc: target.insertAt, band: "lba", lane: serviceLane, kind: "evt", title: eventTitle, props: evtProps, collections: [] }
        );
        appendAnnotationEvents(evs, target.insertAt, null, p);
        appendEvents(session, evs);
        const nextState = project(session);
        return {
          slc: target.insertAt,
          slcLabel: sliceLbl(nextState, target.insertAt),
          scrId,
          comId,
          evtId,
          cursor: session.cursor,
          appliedCursor: session.cursor,
          sliceCount: nextState.slices,
          workflowCount: (nextState.wfls || []).length,
        };
      }
      case "add_read_model_slice": {
        assertCursor(session, p);
        const rmoTitle = String(p.rmoTitle || "").trim();
        if (!rmoTitle) throw new Error("rmoTitle is required.");
        const curState = project(session);
        const target = resolveMacroTarget(curState, p);
        const props = normalizeProps(p.props);
        const collections = normalizeCollections(p.collections);
        const rmoId = uniqueId(curState, "rmo", rmoTitle);
        const srcIds = Array.isArray(p.sourceEventIds) ? p.sourceEventIds.map(String) : [];
        const virtualRmo = { id: rmoId, slc: target.insertAt, kind: "rmo", title: rmoTitle };
        for (const srcId of srcIds) {
          validateCanonicalJoin(curState, curState.cardsById && curState.cardsById[srcId], virtualRmo, srcIds);
        }
        const evs = [];
        if (target.needNewWfl) {
          evs.push({ type: "WorkflowAdded", goal: String(p.workflowGoal || "Workflow 1") });
        }
        evs.push(
          { type: "SliceAdded", wflIndex: target.targetWfl, sliceType: "rmo", at: target.insertAt, autoPlaceholder: false },
          { type: "CardAdded", id: rmoId, slc: target.insertAt, band: "mba", lane: "", kind: "rmo", title: rmoTitle, props, collections }
        );
        for (const srcId of srcIds) {
          evs.push({ type: "JoinAdded", fromId: srcId, toId: rmoId });
        }
        let scrId = null;
        if (p.screenTitle) {
          const firstUba = curState.usrs && curState.usrs[0] ? curState.usrs[0].lane : "";
          let userLane = p.userLane ? String(p.userLane).trim() : firstUba;
          if (!userLane) {
            userLane = "user";
            evs.push({ type: "UserAdded", name: "User" });
          }
          const scrWire = buildWireFromParams(p, "", "");
          scrId = uniqueId(curState, "scr", String(p.screenTitle));
          evs.push({
            type: "CardAdded",
            id: scrId,
            slc: target.insertAt,
            band: "uba",
            lane: userLane,
            kind: "scr",
            title: String(p.screenTitle),
            props: [],
            collections: [],
            wire: scrWire,
          });
        }
        appendAnnotationEvents(evs, target.insertAt, rmoId, p);
        appendEvents(session, evs);
        const nextState = project(session);
        return {
          slc: target.insertAt,
          slcLabel: sliceLbl(nextState, target.insertAt),
          rmoId,
          scrId,
          cursor: session.cursor,
          appliedCursor: session.cursor,
          sliceCount: nextState.slices,
          workflowCount: (nextState.wfls || []).length,
        };
      }
      case "add_processor_unit": {
        assertCursor(session, p);
        const processorTitle = String(p.processorTitle || "").trim();
        const commandTitle = String(p.commandTitle || "").trim();
        if (!processorTitle || !commandTitle) throw new Error("processorTitle and commandTitle are required.");
        const todoTitle = String(p.todoTitle || `Pending ${processorTitle}`);
        const eventTitle = String(p.eventTitle || `${commandTitle} Done`);
        const curState = project(session);
        const target = resolveMacroTarget(curState, p);
        const rmoId = uniqueId(curState, "rmo", todoTitle);
        const srcIds = Array.isArray(p.sourceEventIds) ? p.sourceEventIds.map(String) : [];
        const virtualRmo = { id: rmoId, slc: target.insertAt, kind: "rmo", title: todoTitle };
        for (const srcId of srcIds) {
          validateCanonicalJoin(curState, curState.cardsById && curState.cardsById[srcId], virtualRmo, srcIds);
        }
        const evs = [];
        if (target.needNewWfl) {
          evs.push({ type: "WorkflowAdded", goal: String(p.workflowGoal || "Workflow 1") });
        }
        const firstUba = curState.usrs && curState.usrs[0] ? curState.usrs[0].lane : "";
        const firstLba = curState.svcs && curState.svcs[0] ? curState.svcs[0].lane : "";
        let userLane = p.userLane ? String(p.userLane).trim() : firstUba;
        if (!userLane) {
          userLane = "system";
          evs.push({ type: "UserAdded", name: "System" });
        }
        let svcLane = p.targetServiceLane ? String(p.targetServiceLane).trim() : firstLba;
        if (!svcLane) {
          svcLane = "service";
          evs.push({ type: "ServiceAdded", name: "Service" });
        }
        const props = normalizeProps(p.props);
        const comProps = Array.isArray(p.comProps) ? normalizeProps(p.comProps) : props;
        const evtProps = Array.isArray(p.evtProps) ? normalizeProps(p.evtProps) : props;
        const todoProps = Array.isArray(p.todoProps) ? normalizeProps(p.todoProps) : props;
        const proProps = normalizeProps(p.proProps);
        const collections = normalizeCollections(p.collections);
        const proLId = uniqueId(curState, "pro", `${processorTitle}-l`);
        const proRId = uniqueId(curState, "pro", `${processorTitle}-r`);
        const comId = uniqueId(curState, "com", commandTitle);
        const evtId = uniqueId(curState, "evt", eventTitle);
        evs.push(
          { type: "SliceAdded", wflIndex: target.targetWfl, sliceType: "rmo", at: target.insertAt, autoPlaceholder: false },
          { type: "SliceAdded", wflIndex: target.targetWfl, sliceType: "com", at: target.insertAt + 1, autoPlaceholder: false },
          { type: "CardAdded", id: rmoId, slc: target.insertAt, band: "mba", lane: "", kind: "rmo", title: todoTitle, props: todoProps, collections },
          { type: "CardAdded", id: proLId, slc: target.insertAt, band: "uba", lane: userLane, kind: "pro", title: processorTitle, props: proProps, collections: [] },
          { type: "CardAdded", id: proRId, slc: target.insertAt + 1, band: "uba", lane: userLane, kind: "pro", title: processorTitle, props: proProps, collections: [] },
          { type: "CardAdded", id: comId, slc: target.insertAt + 1, band: "mba", lane: "", kind: "com", title: commandTitle, props: comProps, collections: [] },
          { type: "CardAdded", id: evtId, slc: target.insertAt + 1, band: "lba", lane: svcLane, kind: "evt", title: eventTitle, props: evtProps, collections: [] }
        );
        for (const srcId of srcIds) {
          evs.push({ type: "JoinAdded", fromId: srcId, toId: rmoId });
        }
        appendAnnotationEvents(evs, target.insertAt + 1, rmoId, p);
        appendEvents(session, evs);
        const nextState = project(session);
        return {
          slc: target.insertAt,
          rightSlc: target.insertAt + 1,
          slcLabel: sliceLbl(nextState, target.insertAt),
          rightSlcLabel: sliceLbl(nextState, target.insertAt + 1),
          rmoId,
          proLeftId: proLId,
          proRightId: proRId,
          comId,
          evtId,
          cursor: session.cursor,
          appliedCursor: session.cursor,
          sliceCount: nextState.slices,
          workflowCount: (nextState.wfls || []).length,
        };
      }
      default:
        throw new Error(`Unsupported MCP method on local board: ${method}`);
    }
  }

  return {
    createSession,
    hasSession: (boardId) => Boolean(boardId && sessions.has(boardId)),
    getSession: (boardId) => resolveSession(boardId),
    selectSession: (boardId) => {
      if (!sessions.has(boardId)) throw new Error(`Local board not found: ${boardId}`);
      activeBoardId = boardId;
      const s = sessions.get(boardId);
      return { boardId: s.boardId, title: s.title, client: "local-event-sourced" };
    },
    listSessions: () =>
      [...sessions.values()].map((s) => ({
        boardId: s.boardId,
        title: s.title,
        url: s.filePath ? `file://${s.filePath}` : "local://memory",
        client: "local-event-sourced",
        connectedAt: new Date().toISOString(),
        capabilities: { edit: true, analyzer: Boolean(analyzerCore), ai: false },
      })),
    dispatch,
    renderHtml,
    activeEvents: (boardId) => {
      const s = resolveSession(boardId);
      return s ? activeEvents(s) : [];
    },
  };
}
