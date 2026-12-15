/**
 * Browser/Electron bridge module for the EMD MCP server.
 * Silently connects to ws://127.0.0.1:4789/ws (override via localStorage['emd-mcp-url'])
 * and forwards MCP JSON-RPC calls to window.emd / window.emdEdit / window.emdAnalyzer.
 */
(function () {
  const host = window.emdModules;
  if (!host) return;

  const mcpBase =
    typeof document !== "undefined" && document.currentScript && document.currentScript.src
      ? new URL("./", document.currentScript.src)
      : null;

  let session = null;
  let editLoadPromise = null;

  function loadHeadlessEditScripts() {
    if (window.emdEdit && window.emdEdit.session) {
      return Promise.resolve(window.emdEdit);
    }
    if (window.emdEdit && typeof window.emdEdit.installHeadless === "function") {
      const root = typeof document !== "undefined" ? document.querySelector("main.emd") : null;
      if (root) window.emdEdit.installHeadless({ root });
      return Promise.resolve(window.emdEdit);
    }
    if (!mcpBase || typeof document === "undefined" || !document.head) {
      return Promise.reject(new Error("Edit module scripts cannot be loaded in this environment."));
    }
    if (editLoadPromise) return editLoadPromise;
    const editBase = new URL("../edit/", mcpBase);
    const files = ["board.js", "chrome.js", "joins.js", "history.js", "session.js"];
    editLoadPromise = files
      .reduce(
        (chain, file) =>
          chain.then(
            () =>
              new Promise((resolve, reject) => {
                const script = document.createElement("script");
                script.src = new URL(file, editBase).href;
                script.onload = resolve;
                script.onerror = () => reject(new Error("Failed to load edit script: " + file));
                document.head.appendChild(script);
              })
          ),
        Promise.resolve()
      )
      .then(() => {
        const edit = window.emdEdit;
        if (edit && !edit.session && typeof edit.installHeadless === "function") {
          const root = document.querySelector("main.emd");
          if (root) edit.installHeadless({ root });
        }
        sendCapabilities();
        return edit;
      })
      .catch((err) => {
        editLoadPromise = null;
        throw err;
      });
    return editLoadPromise;
  }

  function queryParams() {
    try {
      return new URLSearchParams(location.search || "");
    } catch (_) {
      return new URLSearchParams();
    }
  }

  function bridgeUrl() {
    const qp = queryParams();
    const qUrl = qp.get("mcp");
    const tok = qp.get("mcpToken");
    let base = "ws://127.0.0.1:4789/ws";
    if (qUrl && (qUrl.startsWith("ws://") || qUrl.startsWith("wss://"))) {
      base = qUrl;
    } else {
      try {
        base = localStorage.getItem("emd-mcp-url") || base;
      } catch (_) {}
    }
    if (tok) {
      try {
        const u = new URL(base);
        u.searchParams.set("token", tok);
        return u.href;
      } catch (_) {}
    }
    return base;
  }

  function notifyBoardChanged() {
    window.dispatchEvent(new CustomEvent("emd:board-changed"));
  }

  function updateLiveBadge(connected) {
    const input = document.querySelector('#emd-modules-list input[data-module-id="mcp"]');
    if (!input) return;
    const label = input.closest("label");
    if (!label) return;
    let badge = label.querySelector(".emd-mcp-live-badge");
    if (connected) {
      if (!badge) {
        badge = document.createElement("span");
        badge.className = "emd-mcp-live-badge";
        badge.style.cssText =
          "margin-left:4px;padding:1px 5px;border-radius:3px;font-size:0.68rem;font-weight:700;background:#d1fae5;color:#065f46;border:1px solid #10b981;";
        badge.textContent = "Live ●";
        label.appendChild(badge);
      }
    } else if (badge) {
      badge.remove();
    }
  }

  function esc(str) {
    return String(str == null ? "" : str)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function normalizeProps(arr) {
    if (!Array.isArray(arr)) return [];
    return arr
      .filter((x) => x && typeof x.name === "string" && x.name.trim())
      .map((x) => ({ name: x.name.trim(), value: x.value == null ? "" : String(x.value) }));
  }

  function normalizeCollections(arr) {
    if (!Array.isArray(arr)) return [];
    return arr.map((c) => ({
      caption: String((c && c.caption) || "items"),
      showCaption: c && c.showCaption,
      headers: Array.isArray(c && c.headers) ? c.headers.map(String) : [],
      rows: Array.isArray(c && c.rows) ? c.rows : [],
    }));
  }

  function renderPropsIntoDom(article, props) {
    let wrap = article.querySelector(":scope > .props:not(:has(> table.collection))");
    if (!props.length) {
      if (wrap) wrap.remove();
      return;
    }
    if (!wrap) {
      wrap = document.createElement("div");
      wrap.className = "props";
      const h2 = article.querySelector(":scope > h2");
      if (h2) h2.after(wrap);
      else article.appendChild(wrap);
    }
    wrap.replaceChildren();
    for (const p of props) {
      const row = document.createElement("div");
      const k = document.createElement("span");
      k.className = "k";
      k.textContent = p.name;
      const v = document.createElement("span");
      v.className = "v";
      v.textContent = p.value;
      row.append(k, v);
      wrap.appendChild(row);
    }
  }

  function renderCollectionsIntoDom(article, collections) {
    article.querySelectorAll(":scope > .props:has(> table.collection)").forEach((el) => el.remove());
    for (const col of collections) {
      const wrap = document.createElement("div");
      wrap.className = "props";
      const tbl = document.createElement("table");
      tbl.className = "collection";
      if (col.caption) {
        const cap = document.createElement("caption");
        cap.textContent = col.caption;
        tbl.appendChild(cap);
      }
      if (col.headers && col.headers.length) {
        const thead = document.createElement("thead");
        const tr = document.createElement("tr");
        for (const h of col.headers) {
          const th = document.createElement("th");
          th.textContent = h;
          tr.appendChild(th);
        }
        thead.appendChild(tr);
        tbl.appendChild(thead);
      }
      const tbody = document.createElement("tbody");
      for (const row of col.rows || []) {
        const tr = document.createElement("tr");
        (Array.isArray(row) ? row : []).forEach((cell, ci) => {
          const td = document.createElement("td");
          const hdr = (col.headers && col.headers[ci]) || "";
          const name = cell && typeof cell === "object" ? cell.name || hdr : hdr;
          const val = cell && typeof cell === "object" ? cell.value || "" : String(cell || "");
          if (name) td.dataset.prop = name;
          td.textContent = val;
          tr.appendChild(td);
        });
        tbody.appendChild(tr);
      }
      tbl.appendChild(tbody);
      wrap.appendChild(tbl);
      article.appendChild(wrap);
    }
  }

  function requireEdit(params) {
    const edit = window.emdEdit;
    if (!edit) throw new Error("Edit runtime is not loaded yet.");
    if (!edit.session && typeof edit.installHeadless === "function") {
      const root = typeof document !== "undefined" ? document.querySelector("main.emd") : null;
      if (root) edit.installHeadless({ root });
    }
    if (!edit.session) throw new Error("Edit session is not active.");
    edit.rebindRoot();
    if (
      params &&
      params.expectedCursor != null &&
      Number.isFinite(Number(params.expectedCursor)) &&
      edit.session.cursor !== Number(params.expectedCursor)
    ) {
      throw new Error(
        `Cursor conflict: expectedCursor=${params.expectedCursor}, actual=${edit.session.cursor}.`
      );
    }
    return edit;
  }

  function currentCapabilities() {
    const enabled = typeof host.isEnabled === "function" ? (id) => host.isEnabled(id) : () => false;
    const canEdit =
      !!(window.emdEdit && window.emdEdit.session) ||
      !!(window.emdEdit && typeof window.emdEdit.installHeadless === "function") ||
      enabled("edit");
    return {
      edit: canEdit,
      analyzer: enabled("analyzer") && !!(window.emdAnalyzer && typeof window.emdAnalyzer.analyze === "function"),
      ai: enabled("ai"),
    };
  }

  function sendCapabilities() {
    if (!session || session.stopped || !session.ws || session.ws.readyState !== WebSocket.OPEN) return;
    try {
      session.ws.send(
        JSON.stringify({
          type: "capabilities",
          capabilities: currentCapabilities(),
        })
      );
    } catch (_) {}
  }

  function runEventsEdit(edit, events) {
    edit.appendEvents(events);
    edit.placeOverlays();
    edit.afterPaint();
    notifyBoardChanged();
  }

  function currentEventsSlice(edit) {
    const head = edit && typeof edit.currentHead === "function" ? edit.currentHead() : null;
    if (!head || !Array.isArray(head.events)) return [];
    const cur = edit.session && Number.isFinite(edit.session.cursor) ? edit.session.cursor : head.events.length;
    return head.events.slice(0, Math.max(0, Math.min(cur, head.events.length)));
  }

  function projectCurrentState(edit) {
    const events = currentEventsSlice(edit);
    if (window.emdBuilder && typeof window.emdBuilder.projectEvents === "function") {
      return window.emdBuilder.projectEvents(events);
    }
    return {
      slices: edit.sliceCount(edit.session.root),
      wfls: [],
      cardsById: {},
      joins: [],
      usrs: [],
      svcs: [],
    };
  }

  function stateSliceLabel(state, slc) {
    if (window.emdBuilder && typeof window.emdBuilder.sliceLabel === "function") {
      return window.emdBuilder.sliceLabel(slc, state.wfls || []);
    }
    const n = Number(slc) || 0;
    const wfls = Array.isArray(state && state.wfls) ? state.wfls : [];
    for (let i = 0; i < wfls.length; i += 1) {
      const w = wfls[i];
      if (w && w.end >= w.start && n >= w.start && n <= w.end) {
        return i + 1 + "." + (n - w.start + 1);
      }
    }
    return String(n || slc);
  }

  function isProSeamInState(state, at) {
    const pos = Number(at);
    if (!Number.isFinite(pos) || pos < 2 || !state || !state.cardsById) return false;
    const cards = Object.values(state.cardsById);
    const leftPros = cards.filter((c) => c.slc === pos - 1 && c.band === "uba" && c.kind === "pro");
    return leftPros.some((lp) =>
      cards.some((rp) => rp.slc === pos && rp.band === "uba" && rp.kind === "pro" && rp.lane === lp.lane)
    );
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
    let insertAt;
    if (p.at != null && String(p.at).trim() !== "") {
      const req = Number(p.at);
      if (!Number.isInteger(req) || req < 1 || req > totalSlices + 1) {
        throw new Error(`Invalid 'at' position ${p.at}; valid range is 1..${totalSlices + 1}.`);
      }
      if (isProSeamInState(state, req)) {
        throw new Error(`Cannot insert inside a locked PRO unit between SLC${stateSliceLabel(state, req - 1)} and SLC${stateSliceLabel(state, req)}.`);
      }
      if (p.strict === true && req <= totalSlices && p.insert !== true) {
        throw new Error(
          `Slice ${req} (SLC${stateSliceLabel(state, req)}) is already occupied (strict mode). Omit 'at' to append to workflow, or pass insert: true to shift existing slices right.`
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

  function validateCanonicalJoinInState(state, fromCard, toCard, incomingSourceIdsOverride) {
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
        `Connector from '${fromCard.title}' (SLC${stateSliceLabel(state, fromCard.slc)}) to '${toCard.title}' (SLC${stateSliceLabel(state, toCard.slc)}) must flow strictly left -> right (from.slc < to.slc).`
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
        return { type: "label", caption: caption ? `${caption}:` : "", text: val, dataProp: name || undefined, dataClass: dc || undefined };
      }
      if (kind === "button") {
        return { type: "button", text: caption || val || "Action", dataProp: name || undefined, dataClass: dc || undefined };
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

  function dispatch(method, params) {
    const p = params && typeof params === "object" ? params : {};
    const api = window.emd;
    if (!api) throw new Error("window.emd runtime API is not available yet.");

    switch (method) {
      case "get_ast":
        return api.getAst();
      case "get_board_html":
        return api.getBoardHtml();
      case "export_ast":
        return api.exportAst({ download: !!p.download });
      case "list_workflows": {
        const edit = window.emdEdit;
        if (edit && edit.session && edit.canUsePureEvents && edit.canUsePureEvents()) {
          const st = projectCurrentState(edit);
          return (st.wfls || []).map((w, i) => ({
            n: w.n || i + 1,
            goal: w.goal,
            start: w.start,
            end: w.end,
            span: w.end >= w.start && w.start >= 1 ? w.end - w.start + 1 : 0,
            startLabel: w.end >= w.start && w.start >= 1 ? stateSliceLabel(st, w.start) : "",
            endLabel: w.end >= w.start && w.start >= 1 ? stateSliceLabel(st, w.end) : "",
          }));
        }
        return api.listWorkflows();
      }
      case "list_slices":
        return api.listSlices();
      case "list_users": {
        const edit = window.emdEdit;
        if (edit && edit.session && edit.canUsePureEvents && edit.canUsePureEvents()) {
          const st = projectCurrentState(edit);
          return (st.usrs || []).map((u) => ({ name: u.name, lane: u.lane }));
        }
        return api.listUsers();
      }
      case "list_services": {
        const edit = window.emdEdit;
        if (edit && edit.session && edit.canUsePureEvents && edit.canUsePureEvents()) {
          const st = projectCurrentState(edit);
          return (st.svcs || []).map((s) => ({ name: s.name, lane: s.lane }));
        }
        return api.listServices();
      }
      case "list_cards":
        return api.listCards(p);
      case "list_joins":
        return api.listJoins();
      case "get_property_flow":
        return api.getPropertyFlow(p);
      case "search_board": {
        const query = String(p.query != null ? p.query : "").trim();
        if (!query) throw new Error("query is required.");
        const limit = Number.isFinite(Number(p.limit)) && Number(p.limit) > 0 ? Number(p.limit) : 200;
        const edit = window.emdEdit;
        let matches = [];
        if (window.emdBuilder && edit && edit.session && edit.canUsePureEvents && edit.canUsePureEvents()) {
          matches = window.emdBuilder.searchBoardState(projectCurrentState(edit), query, limit);
        } else {
          const needle = query.toLowerCase();
          const board = document.querySelector(".emd .board, .board");
          if (board) {
            board.querySelectorAll(".cell:not(.gwt) article[id]").forEach((card) => {
              if (matches.length >= limit) return;
              const slcEl = card.closest("[data-slc]");
              const slc = slcEl ? parseInt(slcEl.dataset.slc, 10) || 1 : 1;
              const cardKind = card.classList.contains("evt")
                ? "evt"
                : card.classList.contains("com")
                  ? "com"
                  : card.classList.contains("rmo")
                    ? "rmo"
                    : card.classList.contains("pro")
                      ? "pro"
                      : "scr";
              const kindU = cardKind.toUpperCase();
              const title = (card.querySelector(":scope > h2, :scope > h3, :scope > h4")?.textContent || card.id).trim();
              if (title.toLowerCase().includes(needle)) {
                matches.push({ matchKind: "card", slc, cardId: card.id, cardKind, cardTitle: title, label: `${kindU} ${title} (SLC${slc})`, matchText: title });
              }
              card.querySelectorAll("dl.props dt").forEach((dt) => {
                if (matches.length >= limit) return;
                const pName = (dt.textContent || "").trim();
                const dd = dt.nextElementSibling && dt.nextElementSibling.tagName === "DD" ? dt.nextElementSibling : null;
                const pVal = dd ? (dd.textContent || "").trim() : "";
                if (pName.toLowerCase().includes(needle) || pVal.toLowerCase().includes(needle)) {
                  matches.push({ matchKind: "prop", slc, cardId: card.id, cardKind, cardTitle: title, prop: pName, value: pVal, label: pVal ? `${title}: ${pName} = ${pVal} · ${kindU}` : `${title}: ${pName} · ${kindU}`, matchText: pVal ? `${pName} ${pVal}` : pName });
                }
              });
            });
          }
        }
        if (p.lockFirst && matches.length && api && typeof api.focusSearchMatch === "function") {
          api.focusSearchMatch(matches[0]);
        }
        return { query, count: matches.length, matches };
      }
      case "get_view_prefs":
        return api.getViewPrefs();
      case "set_view_prefs":
        return api.setViewPrefs(p);
      case "get_hover_lock":
        return api.getHoverLock();
      case "set_hover_lock":
        return api.setHoverLock(p);
      case "focus_locked_instance":
        return api.focusLockedInstance(p);
      case "open_rmo_replayer":
        return api.openRmoReplayer(p);
      case "seek_rmo_replayer":
        return api.seekRmoReplayer(p);
      case "scroll_connector_end":
        return api.scrollConnectorEnd(p);
      case "analyze_board": {
        if (typeof host.isEnabled === "function" && !host.isEnabled("analyzer")) {
          throw new Error("Analyzer module is disabled on this board.");
        }
        if (!window.emdAnalyzer || typeof window.emdAnalyzer.analyze !== "function") {
          throw new Error("Analyzer module is not enabled or loaded.");
        }
        return window.emdAnalyzer.analyze();
      }
      case "edit_set_board_title": {
        const edit = requireEdit(p);
        const title = String(p.title || "").trim();
        if (!title) throw new Error("title is required.");
        if (edit.canUsePureEvents && edit.canUsePureEvents()) {
          runEventsEdit(edit, [{ type: "BoardTitleSet", title }]);
          return { title, appliedCursor: edit.session.cursor };
        }
        document.title = title;
        const t = document.getElementById("emd-header-title");
        if (t) t.textContent = title;
        edit.commitNow();
        notifyBoardChanged();
        return { title };
      }
      case "edit_add_workflow": {
        const edit = requireEdit(p);
        const goal = String(p.goal || "New workflow");
        if (edit.canUsePureEvents && edit.canUsePureEvents()) {
          const stBefore = projectCurrentState(edit);
          const nextSlc = (stBefore.slices || 0) + 1;
          const wflIndex = (stBefore.wfls || []).length;
          runEventsEdit(edit, [{ type: "WorkflowAdded", goal }]);
          return {
            wflIndex,
            slc: nextSlc,
            goal,
            appliedCursor: edit.session.cursor,
            workflowCount: wflIndex + 1,
          };
        }
        const { board, root } = edit.session;
        edit.beginDraft();
        const at = edit.insertColumn(board, root, edit.sliceCount(root) + 1, {
          newWfl: true,
          goal,
        });
        if (at == null) {
          edit.endDraft(false);
          throw new Error("Failed to add workflow.");
        }
        edit.markTemplate(board, at);
        edit.commitNow();
        edit.afterPaint();
        notifyBoardChanged();
        return { slc: at, goal };
      }
      case "edit_rename_workflow": {
        const edit = requireEdit(p);
        const wflIndex = Number(p.wflIndex);
        const goal = String(p.goal || "").trim();
        if (!Number.isFinite(wflIndex) || wflIndex < 0) throw new Error("Invalid wflIndex.");
        if (!goal) throw new Error("goal is required.");
        if (edit.canUsePureEvents && edit.canUsePureEvents()) {
          runEventsEdit(edit, [{ type: "WorkflowRenamed", wflIndex, goal }]);
          return { wflIndex, goal, appliedCursor: edit.session.cursor };
        }
        const wfls = edit.wflList(edit.session.board);
        const target = wfls[wflIndex];
        if (!target) throw new Error("Workflow not found at index " + wflIndex);
        const spanEl = target.querySelector("span") || target;
        spanEl.textContent = goal;
        edit.commitNow();
        notifyBoardChanged();
        return { wflIndex, goal, appliedCursor: edit.session.cursor };
      }
      case "edit_add_user": {
        const edit = requireEdit(p);
        const name = String(p.name || "").trim();
        if (!name) throw new Error("name is required.");
        if (edit.canUsePureEvents && edit.canUsePureEvents()) {
          runEventsEdit(edit, [{ type: "UserAdded", name }]);
          return { name, appliedCursor: edit.session.cursor };
        }
        edit.beginDraft();
        const ok = edit.addUser(edit.session.board, edit.session.root, name);
        if (!ok) {
          edit.endDraft(false);
          throw new Error("Failed to add user lane.");
        }
        edit.commitNow();
        edit.retileNow();
        edit.afterPaint();
        notifyBoardChanged();
        return { name, appliedCursor: edit.session.cursor };
      }
      case "edit_add_service": {
        const edit = requireEdit(p);
        const name = String(p.name || "").trim();
        if (!name) throw new Error("name is required.");
        if (edit.canUsePureEvents && edit.canUsePureEvents()) {
          runEventsEdit(edit, [{ type: "ServiceAdded", name }]);
          return { name, appliedCursor: edit.session.cursor };
        }
        edit.beginDraft();
        const ok = edit.addService(edit.session.board, edit.session.root, name);
        if (!ok) {
          edit.endDraft(false);
          throw new Error("Failed to add service lane.");
        }
        edit.commitNow();
        edit.retileNow();
        edit.afterPaint();
        notifyBoardChanged();
        return { name, appliedCursor: edit.session.cursor };
      }
      case "edit_rename_lane": {
        const edit = requireEdit(p);
        const band = String(p.band || "").toLowerCase();
        const lane = String(p.lane || "").trim();
        const name = String(p.name || "").trim();
        if ((band !== "usr" && band !== "svc") || !lane || !name) {
          throw new Error("band ('usr'|'svc'), lane, and name are required.");
        }
        if (edit.canUsePureEvents && edit.canUsePureEvents()) {
          runEventsEdit(edit, [{ type: "LaneRenamed", band, lane, name }]);
          return { band, lane, name, appliedCursor: edit.session.cursor };
        }
        const row = edit
          .rowsOf(edit.session.board)
          .find((r) => edit.kindOf(r) === band && r.cells.some((c) => c.dataset.lane === lane));
        if (!row) throw new Error("Lane not found: " + lane);
        const lbl = row.lane.querySelector(".lane-label, .lba-head-label");
        if (lbl) lbl.textContent = name;
        edit.commitNow();
        if (typeof edit.refreshLaneMetrics === "function") edit.refreshLaneMetrics();
        notifyBoardChanged();
        return { band, lane, name, appliedCursor: edit.session.cursor };
      }
      case "edit_add_slice": {
        const edit = requireEdit(p);
        const { board, root } = edit.session;
        const st = p.type ? String(p.type).toLowerCase() : null;
        if (edit.canUsePureEvents && edit.canUsePureEvents()) {
          const curState = projectCurrentState(edit);
          const target = resolveMacroTarget(curState, p);
          const evs = [];
          if (target.needNewWfl) {
            evs.push({ type: "WorkflowAdded", goal: String(p.workflowGoal || "Workflow 1") });
          }
          evs.push({
            type: "SliceAdded",
            wflIndex: target.targetWfl,
            sliceType: st || undefined,
            at: target.insertAt,
            autoPlaceholder: true,
          });
          runEventsEdit(edit, evs);
          const nextState = projectCurrentState(edit);
          return st === "pro"
            ? {
                slc: target.insertAt,
                rightSlc: target.insertAt + 1,
                slcLabel: stateSliceLabel(nextState, target.insertAt),
                type: "pro",
                appliedCursor: edit.session.cursor,
                sliceCount: nextState.slices,
                workflowCount: (nextState.wfls || []).length,
              }
            : {
                slc: target.insertAt,
                slcLabel: stateSliceLabel(nextState, target.insertAt),
                type: st,
                appliedCursor: edit.session.cursor,
                sliceCount: nextState.slices,
                workflowCount: (nextState.wfls || []).length,
              };
        }
        const wfls = edit.wflList(board);
        const wflIndex = Number.isFinite(Number(p.wflIndex))
          ? Number(p.wflIndex)
          : Math.max(0, wfls.length - 1);
        const owner = wfls[wflIndex] || null;
        const requestedAt = Number.isFinite(Number(p.at)) ? Number(p.at) : null;
        if (requestedAt != null && edit.isProSeam && edit.isProSeam(board, requestedAt)) {
          throw new Error("Cannot insert a slice between the two halves of a locked PRO unit.");
        }
        edit.beginDraft();
        const at = owner
          ? edit.insertColumn(
              board,
              root,
              requestedAt != null
                ? requestedAt
                : (parseInt(owner.dataset.slc, 10) || 1) +
                    (parseInt(owner.dataset.span || "1", 10) || 1),
              { ownerWfl: owner }
            )
          : edit.insertColumn(board, root, edit.sliceCount(root) + 1, {
              newWfl: true,
              goal: "New workflow",
            });
        if (at == null) {
          edit.endDraft(false);
          throw new Error("Failed to insert slice.");
        }
        if (st) edit.applyType(board, root, at, st);
        else edit.markTemplate(board, at);
        edit.commitNow();
        edit.retileNow();
        edit.afterPaint();
        notifyBoardChanged();
        return st === "pro" ? { slc: at, rightSlc: at + 1, type: "pro" } : { slc: at, type: st };
      }
      case "edit_remove_slice": {
        const edit = requireEdit(p);
        const slc = Number(p.slc);
        if (!Number.isFinite(slc) || slc < 1) throw new Error("Valid 1-based slc is required.");
        if (edit.canUsePureEvents && edit.canUsePureEvents()) {
          runEventsEdit(edit, [{ type: "SliceRemoved", slc }]);
          return { removedSlc: slc, appliedCursor: edit.session.cursor };
        }
        edit.beginDraft();
        const ok = edit.removeColumn(edit.session.board, edit.session.root, slc);
        if (!ok) {
          edit.endDraft(false);
          throw new Error("Slice not found: " + slc);
        }
        edit.commitNow();
        edit.retileNow();
        edit.afterPaint();
        notifyBoardChanged();
        return { removedSlc: slc, appliedCursor: edit.session.cursor };
      }
      case "edit_add_card": {
        const edit = requireEdit();
        const slc = Number(p.slc);
        const kind = String(p.kind || "").toLowerCase();
        const title = String(p.title || "").trim();
        if (!Number.isFinite(slc) || slc < 1 || !kind || !title) {
          throw new Error("slc, kind, and title are required.");
        }
        const band =
          p.band ||
          (kind === "scr" || kind === "pro"
            ? "uba"
            : kind === "evt" || kind === "err"
              ? "lba"
              : "mba");
        const lane = p.lane ? String(p.lane) : "";
        const id = p.id
          ? String(p.id)
          : edit.uniqueId(edit.session.board, kind, title);
        const props = normalizeProps(p.props);
        if (kind === "scr" && props.length) {
          throw new Error(
            "SCR cards store example data in their wireframe ('wire' or macro 'screenFields'), not in card 'props'."
          );
        }
        const collections = normalizeCollections(p.collections);
        const wire = p.wire && typeof p.wire === "object" ? p.wire : undefined;
        if (edit.canUsePureEvents && edit.canUsePureEvents()) {
          runEventsEdit(edit, [
            {
              type: "CardAdded",
              id,
              slc,
              band,
              lane,
              kind,
              title,
              props,
              collections,
              wire,
            },
          ]);
          return { id, slc, band, lane, kind, title, appliedCursor: edit.session.cursor };
        }
        const cellSelector =
          band === "mba"
            ? `.cell.mba[data-slc="${slc}"]`
            : `.cell.${band}[data-slc="${slc}"]${lane ? `[data-lane="${lane}"]` : ""}`;
        const cell = edit.session.board.querySelector(cellSelector);
        if (!cell) throw new Error("Target cell not found for slice " + slc);
        edit.beginDraft();
        const card = edit.placeholder(kind, title, id);
        if (props.length) renderPropsIntoDom(card, props);
        if (collections.length) renderCollectionsIntoDom(card, collections);
        if (kind === "scr" && wire && window.emdBuilder && typeof window.emdBuilder.renderWireNode === "function") {
          const body = card.querySelector(".screen-body");
          if (body) body.innerHTML = window.emdBuilder.renderWireNode(wire);
        }
        cell.appendChild(card);
        edit.commitNow();
        edit.retileNow();
        edit.afterPaint();
        notifyBoardChanged();
        return { id, slc, band, lane, kind, title };
      }
      case "edit_update_card": {
        const edit = requireEdit();
        const cardId = String(p.cardId || "").trim();
        if (!cardId) throw new Error("cardId is required.");
        const el = document.getElementById(cardId);
        if (!el) throw new Error("Card not found: " + cardId);
        if (edit.canUsePureEvents && edit.canUsePureEvents()) {
          const evs = [];
          if (el.classList.contains("scr") && Array.isArray(p.props) && normalizeProps(p.props).length) {
            throw new Error(
              "SCR cards store example data in their wireframe ('wire' or macro 'screenFields'), not in card 'props'."
            );
          }
          if (typeof p.title === "string") {
            evs.push({ type: "CardRenamed", cardId, title: p.title });
          }
          if (typeof p.lane === "string" && p.lane.trim()) {
            evs.push({ type: "CardMovedLane", cardId, lane: p.lane.trim() });
          }
          if (Array.isArray(p.props)) {
            evs.push({ type: "CardPropsSet", cardId, props: normalizeProps(p.props) });
          }
          if (Array.isArray(p.collections)) {
            evs.push({
              type: "CardCollectionsSet",
              cardId,
              collections: normalizeCollections(p.collections),
            });
          }
          if (p.wire && typeof p.wire === "object") {
            evs.push({ type: "ScreenWireSet", cardId, wire: p.wire });
          }
          if (!evs.length) throw new Error("No update fields specified.");
          runEventsEdit(edit, evs);
          return { cardId, updatedEvents: evs.length, appliedCursor: edit.session.cursor };
        }
        edit.beginDraft();
        if (el.classList.contains("scr") && Array.isArray(p.props) && normalizeProps(p.props).length) {
          edit.endDraft(false);
          throw new Error(
            "SCR cards store example data in their wireframe ('wire' or macro 'screenFields'), not in card 'props'."
          );
        }
        if (typeof p.title === "string") {
          const hdr = el.classList.contains("scr")
            ? el.querySelector(".screen-bar")
            : el.querySelector(":scope > h2");
          if (hdr) {
            const firstText = [...hdr.childNodes].find((n) => n.nodeType === 3);
            if (firstText) firstText.textContent = p.title;
            else hdr.prepend(document.createTextNode(p.title));
          }
        }
        if (typeof p.lane === "string" && p.lane.trim()) {
          edit.moveCardToLane(edit.session.board, el, p.lane.trim());
        }
        if (Array.isArray(p.props)) {
          renderPropsIntoDom(el, normalizeProps(p.props));
        }
        if (Array.isArray(p.collections)) {
          renderCollectionsIntoDom(el, normalizeCollections(p.collections));
        }
        if (p.wire && typeof p.wire === "object" && window.emdBuilder) {
          const body = el.querySelector(".screen-body");
          if (body) body.innerHTML = window.emdBuilder.renderWireNode(p.wire);
        }
        edit.commitNow();
        edit.retileNow();
        edit.afterPaint();
        notifyBoardChanged();
        return { cardId, updated: true };
      }
      case "edit_rename_event": {
        const edit = requireEdit(p);
        const cardId = String(p.cardId || "").trim();
        const newTitle = String(p.newTitle != null ? p.newTitle : p.title || "").trim();
        if (!cardId || !newTitle) throw new Error("cardId and newTitle are required.");
        if (edit.canUsePureEvents && edit.canUsePureEvents()) {
          const st = projectCurrentState(edit);
          const card = st.cardsById && st.cardsById[cardId];
          if (!card) throw new Error("Card not found: " + cardId);
          if (String(card.kind || "").toLowerCase() !== "evt") {
            throw new Error(`Card ${cardId} is '${card.kind}', expected 'evt'.`);
          }
          const oldTitle = String(card.title || "").trim();
          const propagate = p.propagate !== false;
          if (oldTitle !== newTitle) {
            runEventsEdit(edit, [{ type: "EventRenamed", cardId, oldTitle, newTitle, propagate }]);
          }
          return { ok: true, cardId, oldTitle, newTitle, propagate, appliedCursor: edit.session.cursor };
        }
        const el = document.getElementById(cardId);
        if (!el || !el.classList.contains("evt")) throw new Error("EVT card not found: " + cardId);
        const hdr = el.querySelector(":scope > h2");
        const oldTitle = hdr ? hdr.textContent.trim() : "";
        edit.beginDraft();
        if (hdr) hdr.textContent = newTitle;
        edit.commitNow();
        edit.retileNow();
        edit.afterPaint();
        notifyBoardChanged();
        return { ok: true, cardId, oldTitle, newTitle, propagate: false, appliedCursor: edit.session.cursor };
      }
      case "edit_rename_property": {
        const edit = requireEdit(p);
        const cardId = String(p.cardId || "").trim();
        const oldName = String(p.oldName || "").trim();
        const newName = String(p.newName || "").trim();
        if (!cardId || !oldName || !newName) throw new Error("cardId, oldName, and newName are required.");
        if (!(edit.canUsePureEvents && edit.canUsePureEvents() && window.emdBuilder)) {
          throw new Error("edit_rename_property requires a pure-events board.");
        }
        const st = projectCurrentState(edit);
        if (!st.cardsById || !st.cardsById[cardId]) throw new Error("Card not found: " + cardId);
        const plan = window.emdBuilder.analyzePropertyRename(st, cardId, oldName, newName);
        if (oldName !== newName) {
          runEventsEdit(edit, [
            { type: "PropertyRenamed", cardId, oldName, newName, propagated: !!plan.propagated },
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
          appliedCursor: edit.session.cursor,
        };
      }
      case "edit_remove_card": {
        const edit = requireEdit(p);
        const cardId = String(p.cardId || "").trim();
        if (!cardId) throw new Error("cardId is required.");
        if (!document.getElementById(cardId)) throw new Error("Card not found: " + cardId);
        if (edit.canUsePureEvents && edit.canUsePureEvents()) {
          runEventsEdit(edit, [{ type: "CardRemoved", cardId }]);
          return { removedCardId: cardId, appliedCursor: edit.session.cursor };
        }
        edit.beginDraft();
        const el = document.getElementById(cardId);
        if (el) el.remove();
        edit.commitNow();
        edit.retileNow();
        edit.afterPaint();
        notifyBoardChanged();
        return { removedCardId: cardId, appliedCursor: edit.session.cursor };
      }
      case "edit_add_join": {
        const edit = requireEdit(p);
        const fromId = String(p.fromId || "").trim();
        const toId = String(p.toId || "").trim();
        if (!fromId || !toId) throw new Error("fromId and toId are required.");
        if (edit.canUsePureEvents && edit.canUsePureEvents()) {
          const st = projectCurrentState(edit);
          validateCanonicalJoinInState(
            st,
            st.cardsById && st.cardsById[fromId],
            st.cardsById && st.cardsById[toId]
          );
          runEventsEdit(edit, [{ type: "JoinAdded", fromId, toId }]);
          return { fromId, toId, appliedCursor: edit.session.cursor };
        }
        if (!document.getElementById(fromId)) throw new Error("Source card not found: " + fromId);
        if (!document.getElementById(toId)) throw new Error("Target card not found: " + toId);
        const pairs = (edit.session.root.dataset.joins || "").split(",").map((s) => s.trim()).filter(Boolean);
        const pair = fromId + ":" + toId;
        if (!pairs.includes(pair)) pairs.push(pair);
        edit.session.root.dataset.joins = pairs.join(", ");
        edit.commitNow();
        edit.retileNow();
        notifyBoardChanged();
        return { fromId, toId };
      }
      case "edit_set_joins": {
        const edit = requireEdit(p);
        const targetId = String(p.targetId || "").trim();
        if (!targetId) throw new Error("targetId is required.");
        const srcIds = Array.isArray(p.sourceIds) ? p.sourceIds.map(String) : [];
        if (edit.canUsePureEvents && edit.canUsePureEvents()) {
          const st = projectCurrentState(edit);
          const toCard = st.cardsById && st.cardsById[targetId];
          if (!toCard) throw new Error("Target card not found: " + targetId);
          for (const sid of srcIds) {
            validateCanonicalJoinInState(st, st.cardsById && st.cardsById[sid], toCard, srcIds);
          }
          runEventsEdit(edit, [{ type: "JoinsSet", targetId, sourceIds: srcIds }]);
          return { targetId, sourceIds: srcIds, appliedCursor: edit.session.cursor };
        }
        const target = document.getElementById(targetId);
        if (!target) throw new Error("Target card not found: " + targetId);
        if (target.classList.contains("rmo")) edit.setRmoJoins(target, srcIds);
        else if (target.classList.contains("scr")) edit.setScrJoins(target, srcIds);
        else throw new Error("Target card must be an RMO or SCR.");
        edit.commitNow();
        edit.retileNow();
        notifyBoardChanged();
        return { targetId, sourceIds: srcIds };
      }
      case "edit_add_map": {
        const edit = requireEdit(p);
        const slc = Number(p.slc);
        const text = String(p.text || "").trim();
        if (!Number.isFinite(slc) || slc < 1 || !text) {
          throw new Error("slc and text are required.");
        }
        if (edit.canUsePureEvents && edit.canUsePureEvents()) {
          runEventsEdit(edit, [{ type: "MapAdded", slc, text }]);
          return { slc, text, cursor: edit.session.cursor, appliedCursor: edit.session.cursor };
        }
        const cell = edit.session.board.querySelector(`.cell.mba[data-slc="${slc}"]`);
        if (!cell) throw new Error("MBA cell not found for slice " + slc);
        edit.beginDraft();
        const old = cell.querySelector(":scope > p.map");
        if (old) old.remove();
        cell.appendChild(edit.mapNote(text));
        edit.commitNow();
        edit.retileNow();
        notifyBoardChanged();
        return { slc, text };
      }
      case "edit_add_gwt": {
        const edit = requireEdit(p);
        if (!edit.canUsePureEvents || !edit.canUsePureEvents()) {
          throw new Error("edit_add_gwt requires an event-sourced board store.");
        }
        const st = projectCurrentState(edit);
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
        const gwtEvs = buildGwtTimelineEvents(
          rawInput,
          slc,
          !!p.isEmd,
          p.rmoId ? String(p.rmoId) : ""
        );
        const cardCount = gwtEvs.reduce((sum, ev) => sum + (ev.cards ? ev.cards.length : 0), 0);
        if (!cardCount) {
          throw new Error("Provide non-empty gwt ([{given, when, then}]) or cards ([{kind, title, props}]).");
        }
        runEventsEdit(edit, gwtEvs);
        const nextSt = projectCurrentState(edit);
        return {
          slc,
          slcLabel: stateSliceLabel(nextSt, slc),
          timelineCount: gwtEvs.length,
          cardCount,
          cursor: edit.session.cursor,
          appliedCursor: edit.session.cursor,
        };
      }
      case "export_events": {
        const edit = window.emdEdit;
        const head = edit && typeof edit.currentHead === "function" ? edit.currentHead() : null;
        const all = head && Array.isArray(head.events) ? head.events : [];
        const cur = edit && edit.session && Number.isFinite(edit.session.cursor) ? edit.session.cursor : all.length;
        return {
          headId: edit && edit.session && edit.session.history ? edit.session.history.headId : "main",
          cursor: cur,
          total: all.length,
          events: all.slice(0, Math.max(0, Math.min(cur, all.length))),
        };
      }
      case "export_pptx": {
        if (!window.emdExportModel || !window.emdExporters || typeof window.emdExporters.toPptxWithMeta !== "function") {
          throw new Error("Export module is not enabled or loaded on this board.");
        }
        const edit = window.emdEdit;
        const modelInput =
          window.emdBuilder && edit && edit.session && edit.canUsePureEvents && edit.canUsePureEvents()
            ? projectCurrentState(edit)
            : document.querySelector(".emd") || document.getElementById("emd");
        const model = window.emdExportModel.extractModel(modelInput);
        const { bytes, widthPx, heightPx } = window.emdExporters.toPptxWithMeta(model);
        let binStr = "";
        for (let i = 0; i < bytes.length; i++) {
          binStr += String.fromCharCode(bytes[i]);
        }
        return {
          pptxBase64: btoa(binStr),
          bytes: bytes.length,
          widthPx,
          heightPx,
        };
      }
      case "list_events": {
        const edit = window.emdEdit;
        const head = edit && typeof edit.currentHead === "function" ? edit.currentHead() : null;
        const events = head && Array.isArray(head.events) ? head.events : [];
        const off = Math.max(0, Number(p.offset) || 0);
        const lim = Number.isFinite(Number(p.limit)) && Number(p.limit) > 0 ? Number(p.limit) : events.length;
        return {
          headId: edit && edit.session && edit.session.history ? edit.session.history.headId : "main",
          cursor: edit && edit.session ? edit.session.cursor : events.length,
          total: events.length,
          events: events.slice(off, off + lim),
        };
      }
      case "list_branches": {
        const edit = window.emdEdit;
        const hist = edit && edit.session && edit.session.history ? edit.session.history : null;
        if (!hist) return { headId: "main", cursor: 0, heads: [] };
        return {
          headId: hist.headId,
          cursor: edit.session.cursor,
          heads: (hist.heads || []).map((h) => ({
            id: h.id,
            name: h.name,
            parentId: h.parentId || null,
            forkStep: h.forkStep != null ? h.forkStep : null,
            length: edit.headLength(h),
          })),
        };
      }
      case "seek_history": {
        const edit = requireEdit(p);
        const cur = edit.currentHead();
        const maxLen = edit.headLength(cur);
        const target = Math.max(0, Math.min(Number(p.cursor) || 0, maxLen));
        edit.showStep(target);
        notifyBoardChanged();
        return {
          headId: cur ? cur.id : "main",
          cursor: edit.session.cursor,
          appliedCursor: edit.session.cursor,
          max: maxLen,
        };
      }
      case "fork_branch": {
        const edit = requireEdit(p);
        edit.forkHere();
        const cur = edit.currentHead();
        if (cur && typeof p.name === "string" && p.name.trim()) {
          cur.name = p.name.trim();
          edit.persistHistory();
          edit.syncHistoryUi();
        }
        notifyBoardChanged();
        return {
          headId: cur ? cur.id : "",
          name: cur ? cur.name : "",
          cursor: edit.session.cursor,
          appliedCursor: edit.session.cursor,
        };
      }
      case "switch_branch": {
        const edit = requireEdit(p);
        const headId = String(p.headId || "").trim();
        if (!headId) throw new Error("headId is required.");
        edit.switchHead(headId);
        notifyBoardChanged();
        return {
          headId,
          cursor: edit.session.cursor,
          appliedCursor: edit.session.cursor,
        };
      }
      case "undo": {
        const edit = requireEdit(p);
        const cur = edit.currentHead();
        const next = Math.max(0, (edit.session.cursor || 0) - 1);
        edit.showStep(next);
        notifyBoardChanged();
        return {
          headId: cur ? cur.id : "main",
          cursor: edit.session.cursor,
          appliedCursor: edit.session.cursor,
        };
      }
      case "redo": {
        const edit = requireEdit(p);
        const cur = edit.currentHead();
        const maxLen = edit.headLength(cur);
        const next = Math.min(maxLen, (edit.session.cursor || 0) + 1);
        edit.showStep(next);
        notifyBoardChanged();
        return {
          headId: cur ? cur.id : "main",
          cursor: edit.session.cursor,
          appliedCursor: edit.session.cursor,
        };
      }
      case "add_command_slice": {
        const edit = requireEdit(p);
        if (!edit.canUsePureEvents || !edit.canUsePureEvents()) {
          throw new Error("add_command_slice requires an event-sourced board store.");
        }
        const { board } = edit.session;
        const commandTitle = String(p.commandTitle || "").trim();
        if (!commandTitle) throw new Error("commandTitle is required.");
        const screenTitle = String(p.screenTitle || commandTitle);
        const eventTitle = String(p.eventTitle || commandTitle + " Done");
        const curState = projectCurrentState(edit);
        const target = resolveMacroTarget(curState, p);
        const evs = [];
        if (target.needNewWfl) {
          evs.push({ type: "WorkflowAdded", goal: String(p.workflowGoal || "Workflow 1") });
        }
        const firstUba = curState.usrs && curState.usrs[0] ? curState.usrs[0].lane : api.listUsers()[0]?.lane || "";
        const firstLba = curState.svcs && curState.svcs[0] ? curState.svcs[0].lane : api.listServices()[0]?.lane || "";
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
        const scrId = edit.uniqueId(board, "scr", screenTitle);
        const comId = edit.uniqueId(board, "com", commandTitle);
        const evtId = edit.uniqueId(board, "evt", eventTitle);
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
        runEventsEdit(edit, evs);
        const nextState = projectCurrentState(edit);
        return {
          slc: target.insertAt,
          slcLabel: stateSliceLabel(nextState, target.insertAt),
          scrId,
          comId,
          evtId,
          cursor: edit.session.cursor,
          appliedCursor: edit.session.cursor,
          sliceCount: nextState.slices,
          workflowCount: (nextState.wfls || []).length,
        };
      }
      case "add_read_model_slice": {
        const edit = requireEdit(p);
        if (!edit.canUsePureEvents || !edit.canUsePureEvents()) {
          throw new Error("add_read_model_slice requires an event-sourced board store.");
        }
        const { board } = edit.session;
        const rmoTitle = String(p.rmoTitle || "").trim();
        if (!rmoTitle) throw new Error("rmoTitle is required.");
        const curState = projectCurrentState(edit);
        const target = resolveMacroTarget(curState, p);
        const props = normalizeProps(p.props);
        const collections = normalizeCollections(p.collections);
        const rmoId = edit.uniqueId(board, "rmo", rmoTitle);
        const srcIds = Array.isArray(p.sourceEventIds) ? p.sourceEventIds.map(String) : [];
        const virtualRmo = { id: rmoId, slc: target.insertAt, kind: "rmo", title: rmoTitle };
        for (const srcId of srcIds) {
          validateCanonicalJoinInState(curState, curState.cardsById && curState.cardsById[srcId], virtualRmo, srcIds);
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
          const firstUba = curState.usrs && curState.usrs[0] ? curState.usrs[0].lane : api.listUsers()[0]?.lane || "";
          let userLane = p.userLane ? String(p.userLane).trim() : firstUba;
          if (!userLane) {
            userLane = "user";
            evs.push({ type: "UserAdded", name: "User" });
          }
          const scrWire = buildWireFromParams(p, "", "");
          scrId = edit.uniqueId(board, "scr", String(p.screenTitle));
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
        runEventsEdit(edit, evs);
        const nextState = projectCurrentState(edit);
        return {
          slc: target.insertAt,
          slcLabel: stateSliceLabel(nextState, target.insertAt),
          rmoId,
          scrId,
          cursor: edit.session.cursor,
          appliedCursor: edit.session.cursor,
          sliceCount: nextState.slices,
          workflowCount: (nextState.wfls || []).length,
        };
      }
      case "add_processor_unit": {
        const edit = requireEdit(p);
        if (!edit.canUsePureEvents || !edit.canUsePureEvents()) {
          throw new Error("add_processor_unit requires an event-sourced board store.");
        }
        const { board } = edit.session;
        const processorTitle = String(p.processorTitle || "").trim();
        const commandTitle = String(p.commandTitle || "").trim();
        if (!processorTitle || !commandTitle) throw new Error("processorTitle and commandTitle are required.");
        const todoTitle = String(p.todoTitle || "Pending " + processorTitle);
        const eventTitle = String(p.eventTitle || commandTitle + " Done");
        const curState = projectCurrentState(edit);
        const target = resolveMacroTarget(curState, p);
        const rmoId = edit.uniqueId(board, "rmo", todoTitle);
        const srcIds = Array.isArray(p.sourceEventIds) ? p.sourceEventIds.map(String) : [];
        const virtualRmo = { id: rmoId, slc: target.insertAt, kind: "rmo", title: todoTitle };
        for (const srcId of srcIds) {
          validateCanonicalJoinInState(curState, curState.cardsById && curState.cardsById[srcId], virtualRmo, srcIds);
        }
        const evs = [];
        if (target.needNewWfl) {
          evs.push({ type: "WorkflowAdded", goal: String(p.workflowGoal || "Workflow 1") });
        }
        const firstUba = curState.usrs && curState.usrs[0] ? curState.usrs[0].lane : api.listUsers()[0]?.lane || "";
        const firstLba = curState.svcs && curState.svcs[0] ? curState.svcs[0].lane : api.listServices()[0]?.lane || "";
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
        const proLId = edit.uniqueId(board, "pro", processorTitle + "-l");
        const proRId = edit.uniqueId(board, "pro", processorTitle + "-r");
        const comId = edit.uniqueId(board, "com", commandTitle);
        const evtId = edit.uniqueId(board, "evt", eventTitle);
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
        runEventsEdit(edit, evs);
        const nextState = projectCurrentState(edit);
        return {
          slc: target.insertAt,
          rightSlc: target.insertAt + 1,
          slcLabel: stateSliceLabel(nextState, target.insertAt),
          rightSlcLabel: stateSliceLabel(nextState, target.insertAt + 1),
          rmoId,
          proLeftId: proLId,
          proRightId: proRId,
          comId,
          evtId,
          cursor: edit.session.cursor,
          appliedCursor: edit.session.cursor,
          sliceCount: nextState.slices,
          workflowCount: (nextState.wfls || []).length,
        };
      }
      default:
        throw new Error("Unknown MCP bridge method: " + method);
    }
  }

  function connect() {
    if (!session || session.stopped) return;
    if (typeof WebSocket !== "function") return;
    let ws;
    try {
      ws = new WebSocket(bridgeUrl());
    } catch (_) {
      scheduleReconnect();
      return;
    }
    session.ws = ws;

    ws.addEventListener("open", () => {
      if (!session || session.stopped) {
        ws.close();
        return;
      }
      session.delayMs = 1500;
      updateLiveBadge(true);
      try {
        ws.send(
          JSON.stringify({
            type: "hello",
            title: document.title,
            url: location.href,
            client: "browser",
            capabilities: currentCapabilities(),
          })
        );
      } catch (_) {}
    });

    ws.addEventListener("message", async (event) => {
      let msg;
      try {
        msg = JSON.parse(String(event.data || ""));
      } catch (_) {
        return;
      }
      if (!msg || msg.id == null || !msg.method) return;
      try {
        if (!window.emdEdit && typeof mcpBase !== "undefined" && mcpBase) {
          await loadHeadlessEditScripts();
        }
        const result = dispatch(msg.method, msg.params);
        ws.send(JSON.stringify({ id: msg.id, result }));
      } catch (err) {
        ws.send(
          JSON.stringify({
            id: msg.id,
            error: { message: err && err.message ? err.message : String(err) },
          })
        );
      }
    });

    const onEnd = () => {
      if (session && session.ws === ws) session.ws = null;
      updateLiveBadge(false);
      scheduleReconnect();
    };
    ws.addEventListener("close", onEnd);
    ws.addEventListener("error", () => {
      // Quiet backoff — MCP server may not be running locally.
    });
  }

  function scheduleReconnect() {
    if (!session || session.stopped || session.timer) return;
    const wait = session.delayMs;
    session.delayMs = Math.min(15000, Math.round(session.delayMs * 1.6));
    session.timer = setTimeout(() => {
      if (!session) return;
      session.timer = 0;
      connect();
    }, wait);
  }

  function install() {
    if (session) return;
    const syncBadge = () =>
      updateLiveBadge(!!(session && session.ws && session.ws.readyState === WebSocket.OPEN));
    const onModulesChanged = () => {
      sendCapabilities();
      syncBadge();
    };
    const onDocClick = () => setTimeout(syncBadge, 0);
    window.addEventListener("emd:modules-changed", onModulesChanged);
    if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
      document.addEventListener("click", onDocClick);
    }
    session = { stopped: false, ws: null, timer: 0, delayMs: 1500, onModulesChanged, onDocClick };
    if (!window.emdEdit || !window.emdEdit.session) {
      loadHeadlessEditScripts().catch(() => {});
    }
    connect();
  }

  function uninstall() {
    if (!session) return;
    session.stopped = true;
    if (session.timer) clearTimeout(session.timer);
    if (session.onModulesChanged) {
      window.removeEventListener("emd:modules-changed", session.onModulesChanged);
    }
    if (session.onDocClick && typeof document !== "undefined" && typeof document.removeEventListener === "function") {
      document.removeEventListener("click", session.onDocClick);
    }
    if (session.ws) {
      try {
        session.ws.close();
      } catch (_) {}
    }
    session = null;
    updateLiveBadge(false);
  }

  host.register({ id: "mcp", install, uninstall });
})();
