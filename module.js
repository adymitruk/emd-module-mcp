/**
 * Browser/Electron bridge module for the EMD MCP server.
 * Silently connects to ws://127.0.0.1:4789/ws (override via localStorage['emd-mcp-url'])
 * and forwards MCP JSON-RPC calls to window.emd / window.emdEdit / window.emdAnalyzer.
 */
(function () {
  const host = window.emdModules;
  if (!host) return;

  let session = null;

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
    if (typeof host.isEnabled === "function" && !host.isEnabled("edit")) {
      throw new Error("Edit module is disabled on this board.");
    }
    const edit = window.emdEdit;
    if (!edit || !edit.session) throw new Error("Edit module is not active.");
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
    return {
      edit: enabled("edit") && !!(window.emdEdit && window.emdEdit.session),
      analyzer: enabled("analyzer") && !!(window.emdAnalyzer && typeof window.emdAnalyzer.analyze === "function"),
      export: enabled("export") && !!window.emdExport,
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
      case "list_workflows":
        return api.listWorkflows();
      case "list_slices":
        return api.listSlices();
      case "list_users":
        return api.listUsers();
      case "list_services":
        return api.listServices();
      case "list_cards":
        return api.listCards(p);
      case "list_joins":
        return api.listJoins();
      case "get_property_flow":
        return api.getPropertyFlow(p);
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
          return { title };
        }
        document.title = title;
        const t = document.getElementById("emd-header-title");
        if (t) t.textContent = title;
        edit.commitNow();
        notifyBoardChanged();
        return { title };
      }
      case "edit_add_workflow": {
        const edit = requireEdit();
        const goal = String(p.goal || "New workflow");
        if (edit.canUsePureEvents && edit.canUsePureEvents()) {
          const nextSlc = edit.sliceCount(edit.session.root) + 1;
          runEventsEdit(edit, [{ type: "WorkflowAdded", goal }]);
          return { slc: nextSlc, goal };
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
        const edit = requireEdit();
        const wflIndex = Number(p.wflIndex);
        const goal = String(p.goal || "").trim();
        if (!Number.isFinite(wflIndex) || wflIndex < 0) throw new Error("Invalid wflIndex.");
        if (!goal) throw new Error("goal is required.");
        if (edit.canUsePureEvents && edit.canUsePureEvents()) {
          runEventsEdit(edit, [{ type: "WorkflowRenamed", wflIndex, goal }]);
          return { wflIndex, goal };
        }
        const wfls = edit.wflList(edit.session.board);
        const target = wfls[wflIndex];
        if (!target) throw new Error("Workflow not found at index " + wflIndex);
        const spanEl = target.querySelector("span") || target;
        spanEl.textContent = goal;
        edit.commitNow();
        notifyBoardChanged();
        return { wflIndex, goal };
      }
      case "edit_add_user": {
        const edit = requireEdit();
        const name = String(p.name || "").trim();
        if (!name) throw new Error("name is required.");
        if (edit.canUsePureEvents && edit.canUsePureEvents()) {
          runEventsEdit(edit, [{ type: "UserAdded", name }]);
          return { name };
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
        return { name };
      }
      case "edit_add_service": {
        const edit = requireEdit();
        const name = String(p.name || "").trim();
        if (!name) throw new Error("name is required.");
        if (edit.canUsePureEvents && edit.canUsePureEvents()) {
          runEventsEdit(edit, [{ type: "ServiceAdded", name }]);
          return { name };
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
        return { name };
      }
      case "edit_rename_lane": {
        const edit = requireEdit();
        const band = String(p.band || "").toLowerCase();
        const lane = String(p.lane || "").trim();
        const name = String(p.name || "").trim();
        if ((band !== "usr" && band !== "svc") || !lane || !name) {
          throw new Error("band ('usr'|'svc'), lane, and name are required.");
        }
        if (edit.canUsePureEvents && edit.canUsePureEvents()) {
          runEventsEdit(edit, [{ type: "LaneRenamed", band, lane, name }]);
          return { band, lane, name };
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
        return { band, lane, name };
      }
      case "edit_add_slice": {
        const edit = requireEdit();
        const { board, root } = edit.session;
        const wfls = edit.wflList(board);
        const wflIndex = Number.isFinite(Number(p.wflIndex))
          ? Number(p.wflIndex)
          : Math.max(0, wfls.length - 1);
        const owner = wfls[wflIndex] || null;
        const requestedAt = Number.isFinite(Number(p.at)) ? Number(p.at) : null;
        if (requestedAt != null && edit.isProSeam && edit.isProSeam(board, requestedAt)) {
          throw new Error("Cannot insert a slice between the two halves of a locked PRO unit.");
        }
        const st = p.type ? String(p.type).toLowerCase() : null;
        if (edit.canUsePureEvents && edit.canUsePureEvents()) {
          const insertAt =
            requestedAt != null
              ? requestedAt
              : owner
                ? (parseInt(owner.dataset.slc, 10) || 1) +
                  (parseInt(owner.dataset.span || "1", 10) || 1)
                : edit.sliceCount(root) + 1;
          const evs = [];
          let targetWflIdx = wflIndex;
          if (!owner) {
            targetWflIdx = 0;
            evs.push({ type: "WorkflowAdded", goal: "New workflow" });
          }
          evs.push({
            type: "SliceAdded",
            wflIndex: targetWflIdx,
            sliceType: st || undefined,
            at: insertAt,
            autoPlaceholder: true,
          });
          runEventsEdit(edit, evs);
          return st === "pro"
            ? { slc: insertAt, rightSlc: insertAt + 1, type: "pro" }
            : { slc: insertAt, type: st };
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
        const edit = requireEdit();
        const slc = Number(p.slc);
        if (!Number.isFinite(slc) || slc < 1) throw new Error("Valid 1-based slc is required.");
        if (edit.canUsePureEvents && edit.canUsePureEvents()) {
          runEventsEdit(edit, [{ type: "SliceRemoved", slc }]);
          return { removedSlc: slc };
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
        return { removedSlc: slc };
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
          return { id, slc, band, lane, kind, title };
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
          return { cardId, updatedEvents: evs.length };
        }
        edit.beginDraft();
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
      case "edit_remove_card": {
        const edit = requireEdit();
        const cardId = String(p.cardId || "").trim();
        if (!cardId) throw new Error("cardId is required.");
        if (!document.getElementById(cardId)) throw new Error("Card not found: " + cardId);
        if (edit.canUsePureEvents && edit.canUsePureEvents()) {
          runEventsEdit(edit, [{ type: "CardRemoved", cardId }]);
          return { removedCardId: cardId };
        }
        edit.beginDraft();
        const el = document.getElementById(cardId);
        if (el) el.remove();
        edit.commitNow();
        edit.retileNow();
        edit.afterPaint();
        notifyBoardChanged();
        return { removedCardId: cardId };
      }
      case "edit_add_join": {
        const edit = requireEdit();
        const fromId = String(p.fromId || "").trim();
        const toId = String(p.toId || "").trim();
        if (!fromId || !toId) throw new Error("fromId and toId are required.");
        if (!document.getElementById(fromId)) throw new Error("Source card not found: " + fromId);
        if (!document.getElementById(toId)) throw new Error("Target card not found: " + toId);
        if (edit.canUsePureEvents && edit.canUsePureEvents()) {
          runEventsEdit(edit, [{ type: "JoinAdded", fromId, toId }]);
          return { fromId, toId };
        }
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
        const edit = requireEdit();
        const targetId = String(p.targetId || "").trim();
        const target = document.getElementById(targetId);
        if (!target) throw new Error("Target card not found: " + targetId);
        const srcIds = Array.isArray(p.sourceIds) ? p.sourceIds.map(String) : [];
        if (edit.canUsePureEvents && edit.canUsePureEvents()) {
          runEventsEdit(edit, [{ type: "JoinsSet", targetId, sourceIds: srcIds }]);
          return { targetId, sourceIds: srcIds };
        }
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
          return { slc, text, cursor: edit.session.cursor };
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
        const edit = requireEdit();
        const cur = edit.currentHead();
        const maxLen = edit.headLength(cur);
        const target = Math.max(0, Math.min(Number(p.cursor) || 0, maxLen));
        edit.showStep(target);
        notifyBoardChanged();
        return { headId: cur ? cur.id : "main", cursor: edit.session.cursor, max: maxLen };
      }
      case "fork_branch": {
        const edit = requireEdit();
        edit.forkHere();
        const cur = edit.currentHead();
        if (cur && typeof p.name === "string" && p.name.trim()) {
          cur.name = p.name.trim();
          edit.persistHistory();
          edit.syncHistoryUi();
        }
        notifyBoardChanged();
        return { headId: cur ? cur.id : "", name: cur ? cur.name : "", cursor: edit.session.cursor };
      }
      case "switch_branch": {
        const edit = requireEdit();
        const headId = String(p.headId || "").trim();
        if (!headId) throw new Error("headId is required.");
        edit.switchHead(headId);
        notifyBoardChanged();
        return { headId, cursor: edit.session.cursor };
      }
      case "undo": {
        const edit = requireEdit();
        const cur = edit.currentHead();
        const next = Math.max(0, (edit.session.cursor || 0) - 1);
        edit.showStep(next);
        notifyBoardChanged();
        return { headId: cur ? cur.id : "main", cursor: edit.session.cursor };
      }
      case "redo": {
        const edit = requireEdit();
        const cur = edit.currentHead();
        const maxLen = edit.headLength(cur);
        const next = Math.min(maxLen, (edit.session.cursor || 0) + 1);
        edit.showStep(next);
        notifyBoardChanged();
        return { headId: cur ? cur.id : "main", cursor: edit.session.cursor };
      }
      case "export_diagram": {
        if (typeof host.isEnabled === "function" && !host.isEnabled("export")) {
          throw new Error("Export module is disabled on this board.");
        }
        if (!window.emdExport) throw new Error("Export module is not loaded.");
        const fmt = String(p.format || "").toLowerCase();
        switch (fmt) {
          case "svg":
            return { format: "svg", mime: "image/svg+xml", content: window.emdExport.toSvg() };
          case "mermaid":
            return { format: "mermaid", mime: "text/plain", content: window.emdExport.toMermaid() };
          case "drawio":
            return { format: "drawio", mime: "application/xml", content: window.emdExport.toDrawioXml() };
          case "excalidraw":
            return { format: "excalidraw", mime: "application/json", content: window.emdExport.toExcalidrawClipboardJson() };
          case "miro_tsv":
            return { format: "miro_tsv", mime: "text/tab-separated-values", content: window.emdExport.toMiroTsv() };
          case "miro_csv":
            return { format: "miro_csv", mime: "text/csv", content: window.emdExport.toMiroCsv() };
          case "lucid_html":
            return { format: "lucid_html", mime: "text/html", content: window.emdExport.toLucidClipboardHtml() };
          default:
            throw new Error("Unsupported export format: " + fmt);
        }
      }
      case "add_command_slice": {
        const edit = requireEdit(p);
        if (!edit.canUsePureEvents || !edit.canUsePureEvents()) {
          throw new Error("add_command_slice requires an event-sourced board store.");
        }
        const { board, root } = edit.session;
        const commandTitle = String(p.commandTitle || "").trim();
        if (!commandTitle) throw new Error("commandTitle is required.");
        const screenTitle = String(p.screenTitle || commandTitle);
        const eventTitle = String(p.eventTitle || commandTitle + " Done");
        const wfls = edit.wflList(board);
        const wflIndex = Number.isFinite(Number(p.wflIndex)) ? Number(p.wflIndex) : Math.max(0, wfls.length - 1);
        const owner = wfls[wflIndex] || null;
        const insertAt = Number.isFinite(Number(p.at))
          ? Number(p.at)
          : owner
            ? (parseInt(owner.dataset.slc, 10) || 1) + (parseInt(owner.dataset.span || "1", 10) || 1)
            : edit.sliceCount(root) + 1;
        const evs = [];
        let targetWfl = wflIndex;
        if (!owner) {
          targetWfl = 0;
          evs.push({ type: "WorkflowAdded", goal: "New workflow" });
        }
        const firstUba = api.listUsers()[0]?.lane || "";
        const firstLba = api.listServices()[0]?.lane || "";
        let userLane = p.userLane ? String(p.userLane) : firstUba;
        if (!userLane) {
          userLane = "user";
          evs.push({ type: "UserAdded", name: "User" });
        }
        let serviceLane = p.serviceLane ? String(p.serviceLane) : firstLba;
        if (!serviceLane) {
          serviceLane = "service";
          evs.push({ type: "ServiceAdded", name: "Service" });
        }
        const props = normalizeProps(p.props);
        const scrId = edit.uniqueId(board, "scr", screenTitle);
        const comId = edit.uniqueId(board, "com", commandTitle);
        const evtId = edit.uniqueId(board, "evt", eventTitle);
        evs.push(
          { type: "SliceAdded", wflIndex: targetWfl, sliceType: "com", at: insertAt, autoPlaceholder: false },
          { type: "CardAdded", id: scrId, slc: insertAt, band: "uba", lane: userLane, kind: "scr", title: screenTitle, props: [], collections: [] },
          { type: "CardAdded", id: comId, slc: insertAt, band: "mba", lane: "", kind: "com", title: commandTitle, props, collections: [] },
          { type: "CardAdded", id: evtId, slc: insertAt, band: "lba", lane: serviceLane, kind: "evt", title: eventTitle, props, collections: [] },
          { type: "JoinAdded", fromId: scrId, toId: comId },
          { type: "JoinAdded", fromId: comId, toId: evtId }
        );
        runEventsEdit(edit, evs);
        return { slc: insertAt, scrId, comId, evtId, cursor: edit.session.cursor };
      }
      case "add_read_model_slice": {
        const edit = requireEdit(p);
        if (!edit.canUsePureEvents || !edit.canUsePureEvents()) {
          throw new Error("add_read_model_slice requires an event-sourced board store.");
        }
        const { board, root } = edit.session;
        const rmoTitle = String(p.rmoTitle || "").trim();
        if (!rmoTitle) throw new Error("rmoTitle is required.");
        const wfls = edit.wflList(board);
        const wflIndex = Number.isFinite(Number(p.wflIndex)) ? Number(p.wflIndex) : Math.max(0, wfls.length - 1);
        const owner = wfls[wflIndex] || null;
        const insertAt = Number.isFinite(Number(p.at))
          ? Number(p.at)
          : owner
            ? (parseInt(owner.dataset.slc, 10) || 1) + (parseInt(owner.dataset.span || "1", 10) || 1)
            : edit.sliceCount(root) + 1;
        const evs = [];
        let targetWfl = wflIndex;
        if (!owner) {
          targetWfl = 0;
          evs.push({ type: "WorkflowAdded", goal: "New workflow" });
        }
        const props = normalizeProps(p.props);
        const rmoId = edit.uniqueId(board, "rmo", rmoTitle);
        evs.push(
          { type: "SliceAdded", wflIndex: targetWfl, sliceType: "rmo", at: insertAt, autoPlaceholder: false },
          { type: "CardAdded", id: rmoId, slc: insertAt, band: "mba", lane: "", kind: "rmo", title: rmoTitle, props, collections: [] }
        );
        for (const srcId of Array.isArray(p.sourceEventIds) ? p.sourceEventIds : []) {
          evs.push({ type: "JoinAdded", fromId: String(srcId), toId: rmoId });
        }
        let scrId = null;
        if (p.screenTitle) {
          let userLane = p.userLane ? String(p.userLane) : api.listUsers()[0]?.lane || "";
          if (!userLane) {
            userLane = "user";
            evs.push({ type: "UserAdded", name: "User" });
          }
          scrId = edit.uniqueId(board, "scr", String(p.screenTitle));
          evs.push(
            { type: "CardAdded", id: scrId, slc: insertAt, band: "uba", lane: userLane, kind: "scr", title: String(p.screenTitle), props: [], collections: [] },
            { type: "JoinAdded", fromId: rmoId, toId: scrId }
          );
        }
        runEventsEdit(edit, evs);
        return { slc: insertAt, rmoId, scrId, cursor: edit.session.cursor };
      }
      case "add_processor_unit": {
        const edit = requireEdit(p);
        if (!edit.canUsePureEvents || !edit.canUsePureEvents()) {
          throw new Error("add_processor_unit requires an event-sourced board store.");
        }
        const { board, root } = edit.session;
        const processorTitle = String(p.processorTitle || "").trim();
        const commandTitle = String(p.commandTitle || "").trim();
        if (!processorTitle || !commandTitle) throw new Error("processorTitle and commandTitle are required.");
        const todoTitle = String(p.todoTitle || "Pending " + processorTitle);
        const eventTitle = String(p.eventTitle || commandTitle + " Done");
        const wfls = edit.wflList(board);
        const wflIndex = Number.isFinite(Number(p.wflIndex)) ? Number(p.wflIndex) : Math.max(0, wfls.length - 1);
        const owner = wfls[wflIndex] || null;
        const insertAt = Number.isFinite(Number(p.at))
          ? Number(p.at)
          : owner
            ? (parseInt(owner.dataset.slc, 10) || 1) + (parseInt(owner.dataset.span || "1", 10) || 1)
            : edit.sliceCount(root) + 1;
        const evs = [];
        let targetWfl = wflIndex;
        if (!owner) {
          targetWfl = 0;
          evs.push({ type: "WorkflowAdded", goal: "New workflow" });
        }
        let userLane = p.userLane ? String(p.userLane) : api.listUsers()[0]?.lane || "";
        if (!userLane) {
          userLane = "system";
          evs.push({ type: "UserAdded", name: "System" });
        }
        let svcLane = p.targetServiceLane ? String(p.targetServiceLane) : api.listServices()[0]?.lane || "";
        if (!svcLane) {
          svcLane = "service";
          evs.push({ type: "ServiceAdded", name: "Service" });
        }
        const props = normalizeProps(p.props);
        const rmoId = edit.uniqueId(board, "rmo", todoTitle);
        const proLId = edit.uniqueId(board, "pro", processorTitle + "-l");
        const proRId = edit.uniqueId(board, "pro", processorTitle + "-r");
        const comId = edit.uniqueId(board, "com", commandTitle);
        const evtId = edit.uniqueId(board, "evt", eventTitle);
        evs.push(
          { type: "SliceAdded", wflIndex: targetWfl, sliceType: "rmo", at: insertAt, autoPlaceholder: false },
          { type: "SliceAdded", wflIndex: targetWfl, sliceType: "com", at: insertAt + 1, autoPlaceholder: false },
          { type: "CardAdded", id: rmoId, slc: insertAt, band: "mba", lane: "", kind: "rmo", title: todoTitle, props, collections: [] },
          { type: "CardAdded", id: proLId, slc: insertAt, band: "uba", lane: userLane, kind: "pro", title: processorTitle, props: [], collections: [] },
          { type: "CardAdded", id: proRId, slc: insertAt + 1, band: "uba", lane: userLane, kind: "pro", title: processorTitle, props: [], collections: [] },
          { type: "CardAdded", id: comId, slc: insertAt + 1, band: "mba", lane: "", kind: "com", title: commandTitle, props, collections: [] },
          { type: "CardAdded", id: evtId, slc: insertAt + 1, band: "lba", lane: svcLane, kind: "evt", title: eventTitle, props, collections: [] }
        );
        for (const srcId of Array.isArray(p.sourceEventIds) ? p.sourceEventIds : []) {
          evs.push({ type: "JoinAdded", fromId: String(srcId), toId: rmoId });
        }
        evs.push(
          { type: "JoinAdded", fromId: rmoId, toId: proLId },
          { type: "JoinAdded", fromId: proRId, toId: comId },
          { type: "JoinAdded", fromId: comId, toId: evtId }
        );
        runEventsEdit(edit, evs);
        return { slc: insertAt, rightSlc: insertAt + 1, rmoId, proLeftId: proLId, proRightId: proRId, comId, evtId, cursor: edit.session.cursor };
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

    ws.addEventListener("message", (event) => {
      let msg;
      try {
        msg = JSON.parse(String(event.data || ""));
      } catch (_) {
        return;
      }
      if (!msg || msg.id == null || !msg.method) return;
      try {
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
    const onModulesChanged = () => sendCapabilities();
    window.addEventListener("emd:modules-changed", onModulesChanged);
    session = { stopped: false, ws: null, timer: 0, delayMs: 1500, onModulesChanged };
    connect();
  }

  function uninstall() {
    if (!session) return;
    session.stopped = true;
    if (session.timer) clearTimeout(session.timer);
    if (session.onModulesChanged) {
      window.removeEventListener("emd:modules-changed", session.onModulesChanged);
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
