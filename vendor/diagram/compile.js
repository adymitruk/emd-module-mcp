/**
 * Deterministic EMD.md -> event stream (emdToEvents) -> .emd / .emd.html compiler.
 * Dual-mode: works in browsers (window.emdCompile) and Node.js (module.exports).
 */
(function (rootScope) {
  const builder =
    typeof require === "function"
      ? require("./builder.js")
      : rootScope.emdBuilder;

  function kebab(str) {
    return builder
      ? builder.kebab(str)
      : String(str || "").trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "item";
  }

  function laneKeyOf(label) {
    return builder
      ? builder.laneKeyOf(label)
      : kebab(String(label || "").replace(/\s*\(.*$/, "").trim() || label);
  }

  function splitCsvTop(str) {
    return String(str || "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
  }

  function parseKvList(raw) {
    const pairs = [];
    let text = String(raw || "").trim();
    if (!text || /^\(empty\)$/i.test(text)) return pairs;
    // Strip trailing `→ SCR ...` annotation on ERR lines and parenthetical notes
    text = text.replace(/\s*→\s*(?:SCR|COM|EVT|RMO|ERR|PRO)\b.*$/i, "").trim();
    const parts = text.split(/,\s*(?=[A-Za-z0-9_.-]+\s*=)/);
    for (const part of parts) {
      const eq = part.indexOf("=");
      if (eq <= 0) continue;
      const name = part.slice(0, eq).trim();
      let value = part.slice(eq + 1).trim();
      if (/^\(empty\)$/i.test(value)) value = "";
      if (value.startsWith('"') && value.endsWith('"') && value.length >= 2) {
        value = value.slice(1, -1);
      }
      pairs.push({ name, value });
    }
    return pairs;
  }

  function stripCardNote(cellText) {
    let s = String(cellText || "").trim();
    s = s.replace(/\s*←\s*MAP\s+.+$/i, "").trim();
    s = s.replace(/\s*\((?:title|summary)\)\s*$/i, "").trim();
    return s;
  }

  function parseDiagramCellCards(cellText) {
    const cleaned = stripCardNote(cellText);
    if (!cleaned) return [];
    const items = [];
    const parts = cleaned.split(/,\s*(?=(?:SCR|PRO|COM|RMO|EVT|ERR)\b)/);
    for (const part of parts) {
      const m = part.trim().match(/^(SCR|PRO|COM|RMO|EVT|ERR)\s+(.+)$/);
      if (m) items.push({ kind: m[1].toLowerCase(), title: m[2].trim() });
    }
    return items;
  }

  function parseEmd(markdown) {
    const lines = String(markdown || "").replace(/\r\n/g, "\n").split("\n");
    const ast = {
      title: "EMD",
      usrs: [],
      svcs: [],
      comCatalog: new Map(),
      evtCatalog: new Map(),
      rmoCatalog: new Map(),
      wfls: [],
      maps: [],
      errs: [],
      slices: 0,
      diagram: {
        wflRow: [],
        ubaRows: [],
        mbaRow: [],
        lbaRows: [],
        gwtRow: [],
      },
      arrows: [],
      sliceProps: {},
    };

    let section = "";
    let currentCatalogItem = null;
    let currentCatalogKind = "";
    let currentSlc = 0;
    let currentPropCtx = null; // { type: 'scr' | 'gwt' | 'rmo', obj }
    let currentArea = null;
    let wflCursor = 1;
    const slcTokMap = new Map();

    function resolveSlcToken(tok) {
      const t = String(tok || "").trim().replace(/^SLC/i, "");
      if (!t) return 0;
      if (slcTokMap.has(t)) return slcTokMap.get(t);
      const dm = t.match(/^(\d+)\.(\d+)$/);
      if (dm) {
        const wn = parseInt(dm[1], 10);
        const sn = parseInt(dm[2], 10);
        const w = ast.wfls.find((x) => x.n === wn);
        if (w && w.start >= 1) return w.start + sn - 1;
        return sn;
      }
      const fm = t.match(/^\d+$/);
      return fm ? parseInt(t, 10) : 0;
    }

    function ensureSliceProps(slc) {
      if (!ast.sliceProps[slc]) {
        ast.sliceProps[slc] = {
          scrs: [],
          pros: [],
          coms: [],
          rmos: [],
          evts: [],
          errs: [],
          maps: [],
          gwts: [],
        };
      }
      return ast.sliceProps[slc];
    }

    for (let idx = 0; idx < lines.length; idx += 1) {
      const line = lines[idx];
      const trimmed = line.trim();
      if (!trimmed) continue;

      const titleMatch = trimmed.match(/^#\s+EMD:\s*(.+)$/);
      if (titleMatch && ast.title === "EMD") {
        ast.title = titleMatch[1].trim();
        continue;
      }

      const usrMatch = trimmed.match(/^\*\*USRs:\*\*\s*(.+)$/);
      if (usrMatch) {
        const val = usrMatch[1].trim();
        if (!/^\(none\)$/i.test(val)) {
          ast.usrs = splitCsvTop(val).map((name) => ({ name, lane: laneKeyOf(name) }));
        }
        continue;
      }
      const svcMatch = trimmed.match(/^\*\*SVCs:\*\*\s*(.+)$/);
      if (svcMatch) {
        const val = svcMatch[1].trim();
        if (!/^\(none\)$/i.test(val)) {
          ast.svcs = splitCsvTop(val).map((name) => ({ name, lane: laneKeyOf(name) }));
        }
        continue;
      }

      const secMatch = trimmed.match(
        /^\*\*(COMs|EVTs|RMOs|WFLs|MAPs|ERRs|Diagram|Slice types|Arrows between SLCs|Properties):\*\*(.*)$/
      );
      if (secMatch) {
        section = secMatch[1];
        currentCatalogItem = null;
        currentCatalogKind = "";
        currentPropCtx = null;
        currentArea = null;
        continue;
      }

      if (section === "COMs" || section === "EVTs" || section === "RMOs") {
        const top = line.match(/^-\s+(COM|EVT|RMO)\s+(.+)$/);
        if (top) {
          const kind = top[1];
          let rest = top[2].trim();
          let svc = "";
          const svcParen = rest.match(/^(.+?)\s*\(([^)]+)\)\s*$/);
          if (svcParen && kind !== "COM") {
            rest = svcParen[1].trim();
            svc = svcParen[2].trim();
          }
          const item = { title: rest, svc, props: [], collections: [], from: "", to: "", fails: "" };
          if (kind === "COM") ast.comCatalog.set(rest, item);
          if (kind === "EVT") ast.evtCatalog.set(rest, item);
          if (kind === "RMO") ast.rmoCatalog.set(rest, item);
          currentCatalogItem = item;
          currentCatalogKind = kind;
          continue;
        }
        const sub = line.match(/^\s+-\s+(properties|collections|from|to|fails):\s*(.+)$/);
        if (sub && currentCatalogItem) {
          const key = sub[1];
          const val = sub[2].trim();
          if (key === "collections") {
            val.split(";").forEach((seg) => {
              const cm = seg.trim().match(/^(?:([A-Za-z0-9 _:-]+?)\s+)?\[([^\]]+)\]/);
              if (cm) {
                currentCatalogItem.collections.push({
                  caption: cm[1] ? cm[1].trim() : "",
                  headers: cm[2].split(",").map((h) => h.trim()).filter(Boolean),
                });
              }
            });
          } else if (key === "properties") {
            const bm = val.match(/^\[([^\]]+)\]/);
            if (bm && currentCatalogKind === "RMO") {
              currentCatalogItem.collections.push({
                caption: "",
                headers: bm[1].split(",").map((h) => h.trim()).filter(Boolean),
              });
            } else if (!/^\(none\)$/i.test(val)) {
              currentCatalogItem.props = val
                .replace(/\s*\([^)]*\)\s*$/, "")
                .split(",")
                .map((p) => p.trim())
                .filter(Boolean);
            }
          } else {
            currentCatalogItem[key] = val;
          }
          continue;
        }
      }

      if (section === "WFLs") {
        const wm = trimmed.match(
          /^-\s+WFL(\d+)\s+(.+?):\s*SLC(\d+(?:\.\d+)?)(?:[–-]SLC(\d+(?:\.\d+)?))?/
        );
        if (wm) {
          const wn = parseInt(wm[1], 10);
          const sTok = wm[3];
          const eTok = wm[4] || wm[3];
          let start = 0;
          let end = 0;
          if (sTok.includes(".")) {
            const k1 = parseInt(sTok.split(".")[1], 10) || 1;
            const k2 = eTok.includes(".")
              ? parseInt(eTok.split(".")[1], 10) || k1
              : parseInt(eTok, 10) || k1;
            const span = Math.max(1, k2 - k1 + 1);
            start = wflCursor;
            end = start + span - 1;
            wflCursor = end + 1;
          } else {
            start = parseInt(sTok, 10);
            end = parseInt(eTok, 10) || start;
            wflCursor = Math.max(wflCursor, end + 1);
          }
          const span = Math.max(1, end - start + 1);
          ast.wfls.push({
            n: wn,
            goal: wm[2].trim(),
            start,
            end,
            span,
          });
          for (let s = start; s <= end; s += 1) {
            slcTokMap.set(wn + "." + (s - start + 1), s);
          }
        }
        continue;
      }

      if (section === "MAPs") {
        const mm = trimmed.match(/^-\s+MAP\s+([^:]+):\s*(.+?)\s*→\s*([^,]+)(?:,\s*on\s+(.+))?$/);
        if (mm) {
          const slcM = (mm[4] || "").match(/SLC(\d+(?:\.\d+)?)/);
          ast.maps.push({
            name: mm[1].trim(),
            inputs: mm[2].trim(),
            outputs: mm[3].trim(),
            on: (mm[4] || "").trim(),
            slcTok: slcM ? slcM[1] : "",
            slc: slcM ? resolveSlcToken(slcM[1]) : 0,
          });
        }
        continue;
      }

      if (section === "ERRs") {
        const em = trimmed.match(/^-\s+ERR\s+([^,]+)(?:,\s*on\s+(.+))?$/);
        if (em) ast.errs.push({ title: em[1].trim(), detail: (em[2] || "").trim() });
        continue;
      }

      if (section === "Diagram" && trimmed.startsWith("|")) {
        const cells = trimmed.slice(1, trimmed.endsWith("|") ? -1 : undefined).split("|").map((c) => c.trim());
        if (!cells.length) continue;
        if (cells.every((c) => /^:?-+:?$/.test(c))) continue;
        const head = cells[0];
        if (!head && cells.slice(1).some((c) => /^SLC\d+(?:\.\d+)?$/i.test(c))) {
          cells.slice(1).forEach((c, ci) => {
            const hm = c.match(/^SLC(\d+\.\d+)$/i);
            if (hm) slcTokMap.set(hm[1], ci + 1);
          });
          ast.slices = Math.max(ast.slices, cells.length - 1);
          continue;
        }
        const rowCells = cells.slice(1);
        ast.slices = Math.max(ast.slices, rowCells.length);
        if (head === "**WFL**") {
          ast.diagram.wflRow = rowCells;
        } else if (head.startsWith("**UBA:")) {
          const usrName = head.replace(/^\*\*UBA:\s*/, "").replace(/\*\*$/, "").trim();
          const lane = laneKeyOf(usrName);
          if (!ast.usrs.some((u) => u.lane === lane)) {
            ast.usrs.push({ name: usrName, lane });
          }
          ast.diagram.ubaRows.push({ name: usrName, lane, cells: rowCells });
        } else if (head === "**MBA**") {
          ast.diagram.mbaRow = rowCells;
        } else if (head.startsWith("**LBA:")) {
          const svcName = head.replace(/^\*\*LBA:\s*/, "").replace(/\*\*$/, "").trim();
          const lane = laneKeyOf(svcName);
          if (!ast.svcs.some((s) => s.lane === lane)) {
            ast.svcs.push({ name: svcName, lane });
          }
          ast.diagram.lbaRows.push({ name: svcName, lane, cells: rowCells });
        } else if (head === "**GWT**") {
          ast.diagram.gwtRow = rowCells;
        }
        continue;
      }

      if (section === "Arrows between SLCs") {
        const am = trimmed.match(
          /^-\s+(EVT|RMO|ERR)\s+(.+?)\s+\(SLC(\d+(?:\.\d+)?)\)\s*→(?:\s*MAP\s+[^→]+→)?\s*(RMO|SCR|PRO)\s+(.+?)\s+\(SLC(\d+(?:\.\d+)?)\)/
        );
        if (am) {
          let toTitle = am[5].trim();
          let toUsr = "";
          const usrHint = toTitle.match(/^(.+?)\s*\(([^)]+)\)\s*$/);
          if (usrHint) {
            toTitle = usrHint[1].trim();
            toUsr = usrHint[2].trim();
          }
          ast.arrows.push({
            fromKind: am[1].toLowerCase(),
            fromTitle: am[2].trim(),
            fromSlcTok: am[3],
            fromSlc: resolveSlcToken(am[3]),
            toKind: am[4].toLowerCase(),
            toTitle,
            toUsr,
            toSlcTok: am[6],
            toSlc: resolveSlcToken(am[6]),
          });
        }
        continue;
      }

      if (section === "Properties") {
        const slcHead = trimmed.match(/^\*\*SLC(\d+(?:\.\d+)?)\b/);
        if (slcHead) {
          currentSlc = resolveSlcToken(slcHead[1]);
          ast.slices = Math.max(ast.slices, currentSlc);
          ensureSliceProps(currentSlc);
          currentPropCtx = null;
          currentArea = null;
          continue;
        }
        if (/^\*\*WFL\d+/.test(trimmed) || /^\*\*\(unassigned slices\)/.test(trimmed)) {
          currentPropCtx = null;
          currentArea = null;
          continue;
        }
        if (!currentSlc) continue;
        const slcBucket = ensureSliceProps(currentSlc);

        const topBullet = line.match(/^-\s+(.+)$/);
        if (topBullet) {
          currentPropCtx = null;
          currentArea = null;
          const body = topBullet[1].trim();

          const gwtM = body.match(/^(EMD\s+GWT|GWT)\s+timeline(?:\s*\(([^)]+)\))?.*:\s*$/i);
          if (gwtM) {
            const gwtObj = {
              isEmd: /^EMD/i.test(gwtM[1]),
              idHint: gwtM[2] ? gwtM[2].trim() : "",
              cards: [],
            };
            slcBucket.gwts.push(gwtObj);
            currentPropCtx = { type: "gwt", obj: gwtObj };
            continue;
          }

          const scrM = body.match(/^SCR\s+(.+?)(?:\s*\(([^)]+)\))?(?:\s*—.*)?:\s*(.*)$/);
          if (scrM) {
            const scrObj = {
              title: scrM[1].trim(),
              usr: scrM[2] ? scrM[2].trim() : "",
              summary: scrM[3] ? scrM[3].trim() : "",
              areas: [],
              flat: [],
              lines: [],
            };
            slcBucket.scrs.push(scrObj);
            currentPropCtx = { type: "scr", obj: scrObj };
            continue;
          }

          const proM = body.match(/^PRO\s+(.+?)(?:\s*\(([^)]+)\))?(?::\s*(.*))?$/);
          if (proM) {
            const rest = proM[3] ? proM[3].trim() : "";
            slcBucket.pros.push({
              title: proM[1].trim(),
              usr: proM[2] ? proM[2].trim() : "",
              props: parseKvList(rest),
            });
            continue;
          }

          const cardM = body.match(/^(COM|RMO|EVT|ERR)\s+(.+?)(?:\s*\(([^)]+)\))?(?::\s*(.*))?$/);
          if (cardM) {
            const kind = cardM[1].toLowerCase();
            const title = cardM[2].trim();
            const paren = cardM[3] ? cardM[3].trim() : "";
            const rest = cardM[4] ? cardM[4].trim() : "";
            const obj = {
              title,
              svc: paren,
              raw: rest,
              props: parseKvList(rest),
              empty: /^\(empty\)$/i.test(rest),
              rows: [],
              subLines: [],
            };
            slcBucket[kind + "s"].push(obj);
            if (kind === "rmo") currentPropCtx = { type: "rmo", obj };
            continue;
          }

          const mapM = body.match(/^MAP\s+([^:]+):\s*(.+)$/);
          if (mapM) {
            const cleanOut = mapM[2].replace(/,\s*on\s+.+$/i, "").trim();
            slcBucket.maps.push(mapM[1].trim() + ": " + cleanOut);
            continue;
          }
          continue;
        }

        const indentM = line.match(/^(\s+)-\s+(.+)$/);
        if (indentM && currentPropCtx) {
          const indent = indentM[1].length;
          const body = indentM[2].trim();
          if (currentPropCtx.type === "gwt") {
            const gm = body.match(/^(COM|RMO|EVT|ERR)\s+([^:(]+?)(?:\s*\(([^)]+)\))?(?:,\s*EVT[^:]+)?(?::\s*(.*))?$/);
            if (gm) {
              currentPropCtx.obj.cards.push({
                kind: gm[1].toLowerCase(),
                title: gm[2].trim(),
                raw: gm[4] ? gm[4].trim() : "",
                props: parseKvList(gm[4] || ""),
              });
            }
            continue;
          }
          if (currentPropCtx.type === "rmo") {
            currentPropCtx.obj.subLines.push(body);
            if (body.includes("|")) {
              currentPropCtx.obj.rows.push(body.split("|").map((x) => x.trim()));
            }
            continue;
          }
          if (currentPropCtx.type === "scr") {
            currentPropCtx.obj.lines.push({ indent, text: body });
            const areaM = body.match(/^area\s+([^:(]+?)(?:\s*\(([^)]*)\))?(?::\s*(.*))?$/i);
            if (areaM && indent <= 4) {
              currentArea = {
                legend: areaM[1].trim(),
                status: areaM[2] ? areaM[2].trim() : "",
                inline: areaM[3] ? areaM[3].trim() : "",
                items: [],
              };
              currentPropCtx.obj.areas.push(currentArea);
              continue;
            }
            if (currentArea && indent >= 4) {
              currentArea.items.push(body);
            } else {
              currentPropCtx.obj.flat.push(body);
            }
          }
        }
      }
    }

    if (!ast.wfls.length && ast.diagram.wflRow.length) {
      let cur = null;
      ast.diagram.wflRow.forEach((cell, idx) => {
        const slc = idx + 1;
        const m = cell.match(/^WFL(\d+)\s+(.+)$/);
        if (m) {
          if (cur) ast.wfls.push(cur);
          cur = { n: parseInt(m[1], 10), goal: m[2].trim(), start: slc, end: slc, span: 1 };
        } else if (cur && /^WFL\d+$/.test(cell)) {
          cur.end = slc;
          cur.span = cur.end - cur.start + 1;
        }
      });
      if (cur) ast.wfls.push(cur);
    }

    // Populate any missing WFL label mappings and re-resolve tokens in case Diagram arrived after MAPs
    ast.wfls.forEach((w) => {
      for (let s = w.start; s <= w.end; s += 1) {
        slcTokMap.set(w.n + "." + (s - w.start + 1), s);
      }
    });
    ast.maps.forEach((m) => {
      if (m.slcTok) m.slc = resolveSlcToken(m.slcTok);
    });
    ast.arrows.forEach((a) => {
      if (a.fromSlcTok) a.fromSlc = resolveSlcToken(a.fromSlcTok);
      if (a.toSlcTok) a.toSlc = resolveSlcToken(a.toSlcTok);
    });

    return ast;
  }

  function wireNodeFromLine(line, sliceType) {
    const s = String(line || "").trim();
    if (!s || /^\(/.test(s)) return null;
    if (/^(column|row,\s*right-aligned)$/i.test(s)) return null;
    const defaultClass = sliceType === "com" ? "com-data" : sliceType === "rmo" ? "rmo-data" : "";

    const headM = s.match(/^heading\s+(.+)$/i);
    if (headM) return { type: "heading", text: headM[1].trim() };

    const btnM = s.match(/^button\s+([^→(]+?)(?:\s*\((pressed)\))?(?:\s*→.*)?$/i);
    if (btnM) {
      const isCom = !!btnM[2] || (sliceType === "com" && /→\s*COM/i.test(s));
      return { type: "button", text: btnM[1].trim(), dataClass: isCom ? "com-data" : "" };
    }

    const dropM = s.match(/^dropdown\s+([^(]*?)\(([^)]+)\)(?:\s*=\s*(.*))?$/i);
    if (dropM) {
      const caption = dropM[1].trim() || dropM[2].trim();
      const prop = dropM[2].trim();
      const sel = (dropM[3] || "").trim();
      return {
        type: "dropdown",
        caption,
        dataProp: prop,
        dataClass: defaultClass,
        options: sel ? [sel] : [""],
        selected: sel,
      };
    }

    const inputM = s.match(/^(text box|date picker)\s+([^(]*?)\(([^)]+)\)(?:\s*=\s*(.*))?$/i);
    if (inputM) {
      const kind = /^date/i.test(inputM[1]) ? "date" : "text";
      const caption = inputM[2].trim() || inputM[3].trim();
      const prop = inputM[3].trim();
      let val = (inputM[4] || "").trim();
      if (/^\(empty\)$/i.test(val)) val = "";
      return {
        type: kind,
        caption,
        value: val,
        dataProp: prop,
        dataClass: defaultClass,
      };
    }

    const labM = s.match(/^label\s+([^(]*?)\(([^)]+)\)(?:\s*=\s*(.*))?$/i);
    if (labM) {
      const caption = labM[1].trim();
      const prop = labM[2].trim();
      const val = (labM[3] || "").trim();
      return {
        type: "label",
        caption,
        text: val,
        dataProp: prop,
        dataClass: sliceType === "rmo" && prop !== "qr" ? "rmo-data" : "",
      };
    }

    // Exported inline `title empty (idle)`
    const idleM = s.match(/^([A-Za-z0-9_.-]+)\s+empty(?:\s*\([^)]*\))?$/i);
    if (idleM) {
      return { type: "text", caption: idleM[1], value: "", dataProp: idleM[1] };
    }

    // `empty table (col1 | col2 | ...)`
    const emptyTblM = s.match(/^empty table\s*\(([^)]+)\)$/i);
    if (emptyTblM) {
      const cols = emptyTblM[1].split("|").map((c) => c.trim());
      const headers = cols.map((c, idx) => (idx === cols.length - 1 && /^[A-Z]/.test(c) && !/^[a-z]/.test(c) ? "" : c));
      return { type: "table", headers, rows: [] };
    }

    // `row T-1 | Buy milk | Complete → COM ...`
    const rowM = s.match(/^row\s+(.+)$/i);
    if (rowM) {
      const cols = rowM[1].split("|").map((c) => c.trim());
      const row = cols.map((c) => {
        const bm = c.match(/^([^→]+?)\s*→\s*COM\b/i);
        if (bm) return { type: "button", text: bm[1].trim(), dataClass: sliceType === "com" ? "com-data" : "" };
        return { text: c, dataClass: sliceType === "rmo" ? "rmo-data" : "" };
      });
      return { type: "__row", row };
    }

    // `Attendees = 3`
    const kvM = s.match(/^([A-Za-z0-9_ .-]+?)\s*=\s*(.*)$/);
    if (kvM) {
      const k = kvM[1].trim();
      const v = kvM[2].trim();
      const prop = k.toLowerCase().replace(/\s+/g, "");
      return { type: "label", caption: k, text: v, dataProp: prop };
    }

    // Exported `Caption (prop) = val`
    const expM = s.match(/^([^(]+?)\s*\(([^)]+)\)(?:\s*=\s*(.*))?$/);
    if (expM) {
      return {
        type: "text",
        caption: expM[1].trim(),
        value: (expM[3] || "").trim(),
        dataProp: expM[2].trim(),
        dataClass: defaultClass,
      };
    }

    return { type: "label", text: s };
  }

  function buildGenericScrWire(scrInfo, title, sliceType, carriedAreasByTitle) {
    if (!scrInfo) {
      return { type: "col", children: [{ type: "heading", text: title }] };
    }

    // Special: `table Name: Pat Lee; Riley Ng; Jordan Ortiz`
    const tblFlat = scrInfo.flat.find((l) => /^table\s+[^:]+:/i.test(l));
    if (tblFlat) {
      const m = tblFlat.match(/^table\s+([^:]+):\s*(.+)$/i);
      const colName = m[1].trim();
      const prop = colName.toLowerCase();
      const vals = m[2].split(";").map((x) => x.trim()).filter(Boolean);
      const heading = scrInfo.flat.map((l) => wireNodeFromLine(l, sliceType)).find((n) => n && n.type === "heading");
      return {
        type: "col",
        children: [
          heading || { type: "heading", text: title },
          {
            type: "table",
            headers: [colName],
            rows: vals.map((v) => [{ cellType: "td", content: { type: "span", text: v, dataProp: prop, dataClass: "rmo-data" } }]),
          },
        ],
      };
    }

    if (scrInfo.areas.length) {
      const headingLine = scrInfo.flat.map((l) => wireNodeFromLine(l, sliceType)).find((n) => n && n.type === "heading");
      const children = [];
      if (headingLine) children.push(headingLine);
      const prevAreas = carriedAreasByTitle.get(title) || new Map();

      scrInfo.areas.forEach((area) => {
        let areaChildren = [];
        const rawItems = area.items.length
          ? area.items
          : area.inline && !/^\(empty\)$/i.test(area.inline)
            ? area.inline.split(";").map((x) => x.trim()).filter(Boolean)
            : [];

        if (!rawItems.length && /\bdone\b/i.test(area.status) && prevAreas.has(area.legend)) {
          areaChildren = prevAreas.get(area.legend);
        } else {
          let pendingBtns = [];
          rawItems.forEach((item) => {
            const node = wireNodeFromLine(item, sliceType);
            if (!node) return;
            if (node.type === "__row") {
              const lastTbl = [...areaChildren].reverse().find((c) => c.type === "table");
              if (lastTbl) {
                const filledRow = node.row.map((cell, ci) => {
                  const hdr = lastTbl.headers[ci];
                  if (hdr && !cell.type) return { ...cell, dataProp: hdr, dataClass: sliceType === "com" ? "com-data" : sliceType === "rmo" ? "rmo-data" : "" };
                  return cell;
                });
                lastTbl.rows.push(filledRow);
              }
              return;
            }
            if (node.type === "button") {
              pendingBtns.push(node);
            } else {
              if (pendingBtns.length) {
                areaChildren.push({ type: "row", align: "end", children: pendingBtns });
                pendingBtns = [];
              }
              areaChildren.push(node);
            }
          });
          if (pendingBtns.length) {
            areaChildren.push({ type: "row", align: "end", children: pendingBtns });
          }
          // Save summary labels for done-area carry-forward (skip blank inputs)
          const summaryLabels = areaChildren
            .filter(
              (n) =>
                (n.type === "label" && (n.text || "") !== "") ||
                ((n.type === "text" || n.type === "date") && (n.value || "") !== "")
            )
            .map((n) => ({
              type: "label",
              caption: n.caption || "",
              text: n.value != null ? n.value : n.text || "",
              dataProp: n.dataProp || "",
              dataClass: "",
            }));
          if (summaryLabels.length) prevAreas.set(area.legend, summaryLabels);
        }

        children.push({ type: "area", legend: area.legend, children: areaChildren });
      });

      carriedAreasByTitle.set(title, prevAreas);
      return { type: "col", children };
    }

    const children = [];
    let pendingBtns = [];
    scrInfo.flat.forEach((line) => {
      const node = wireNodeFromLine(line, sliceType);
      if (!node) return;
      if (node.type === "button") {
        pendingBtns.push(node);
      } else {
        if (pendingBtns.length) {
          children.push({ type: "row", align: "end", children: pendingBtns });
          pendingBtns = [];
        }
        children.push(node);
      }
    });
    if (pendingBtns.length) {
      children.push({ type: "row", align: "end", children: pendingBtns });
    }
    return { type: "col", children: children.length ? children : [{ type: "heading", text: title }] };
  }

  /**
   * Project an RMO's feeding EVTs in story order into collections/props.
   * Supports both domain-specific unconference projections and generic key/value merges.
   */
  function applyEvtToRmoSnapshot(rmoTitle, snap, evt) {
    const propsMap = new Map((evt.props || []).map((p) => [p.name, p.value]));
    const eTitle = evt.title;
    const isSetup = rmoTitle === "Conference Setup";
    const isReg = rmoTitle === "Registrations";
    const isBallot = rmoTitle === "Topic Ballot";
    const isBuilder = rmoTitle === "Agenda Builder";
    const isAgenda = rmoTitle === "Agenda";

    if (isSetup) {
      if (eTitle === "Conference Dates Set") {
        snap.props = [
          { name: "startDate", value: propsMap.get("startDate") || "" },
          { name: "endDate", value: propsMap.get("endDate") || "" },
        ];
      } else if (eTitle === "Conference Room Added") {
        const rooms = snap.collections.find((c) => c.caption === "rooms");
        if (rooms) rooms.rows.push([{ name: "room", value: propsMap.get("room") || "" }]);
      } else if (eTitle === "Session Span Added") {
        const spans = snap.collections.find((c) => c.caption === "spans");
        if (spans) {
          spans.rows.push([
            { name: "spanId", value: propsMap.get("spanId") || "" },
            { name: "label", value: propsMap.get("label") || "" },
            { name: "startTime", value: propsMap.get("startTime") || "" },
            { name: "endTime", value: propsMap.get("endTime") || "" },
          ]);
        }
      }
      return;
    }

    if (isReg) {
      if (eTitle === "Attendee Registered") {
        const col = snap.collections[0];
        if (col) {
          col.rows.push([
            { name: "attendeeId", value: propsMap.get("attendeeId") || "" },
            { name: "name", value: propsMap.get("name") || "" },
            { name: "eventId", value: propsMap.get("eventId") || "" },
          ]);
        }
      }
      return;
    }

    if (rmoTitle === "TODO: Payments" || rmoTitle === "Pending Payments") {
      const col = snap.collections[0];
      const po = propsMap.get("poNumber") || propsMap.get("paymentId") || "";
      if (eTitle === "Payment Submitted" && col) {
        col.rows.push([
          { name: "poNumber", value: po },
          { name: "amount", value: propsMap.get("amount") || "" },
          { name: "cardLast4", value: propsMap.get("cardLast4") || "" },
          { name: "result", value: "Pending" },
        ]);
      } else if ((eTitle === "Payment Succeeded" || eTitle === "Payment Processed") && col) {
        const nextVal = propsMap.get("confirmationNumber") || propsMap.get("status") || "Confirmed";
        const resIdx = (col.headers || []).indexOf("result");
        col.rows.forEach((r) => {
          if (r[0] && r[0].value === po && resIdx >= 0 && r[resIdx]) {
            r[resIdx].value = nextVal;
          }
        });
      } else if (eTitle === "Payment Failed" && col) {
        const nextVal = propsMap.get("failureReason") || "Failed";
        const resIdx = (col.headers || []).indexOf("result");
        col.rows.forEach((r) => {
          if (r[0] && r[0].value === po && resIdx >= 0 && r[resIdx]) {
            r[resIdx].value = nextVal;
          }
        });
      }
      return;
    }

    if (rmoTitle === "Payment Confirmation") {
      const prevMap = new Map((snap.props || []).map((p) => [p.name, p.value]));
      if (eTitle === "Payment Submitted") {
        snap.props = [
          { name: "poNumber", value: propsMap.get("poNumber") || prevMap.get("poNumber") || "" },
          { name: "amount", value: propsMap.get("amount") || prevMap.get("amount") || "" },
          { name: "cardLast4", value: propsMap.get("cardLast4") || prevMap.get("cardLast4") || "" },
          { name: "confirmationNumber", value: prevMap.get("confirmationNumber") || "" },
        ];
      } else if (eTitle === "Payment Succeeded" || eTitle === "Payment Processed") {
        snap.props = [
          { name: "poNumber", value: propsMap.get("poNumber") || prevMap.get("poNumber") || "" },
          { name: "amount", value: propsMap.get("amount") || prevMap.get("amount") || "" },
          { name: "cardLast4", value: propsMap.get("cardLast4") || prevMap.get("cardLast4") || "" },
          { name: "confirmationNumber", value: propsMap.get("confirmationNumber") || prevMap.get("confirmationNumber") || "" },
        ];
      }
      return;
    }

    if (rmoTitle === "Payment Failure") {
      const prevMap = new Map((snap.props || []).map((p) => [p.name, p.value]));
      if (eTitle === "Payment Submitted") {
        snap.props = [
          { name: "poNumber", value: propsMap.get("poNumber") || prevMap.get("poNumber") || "" },
          { name: "amount", value: propsMap.get("amount") || prevMap.get("amount") || "" },
          { name: "cardLast4", value: propsMap.get("cardLast4") || prevMap.get("cardLast4") || "" },
          { name: "errorCode", value: prevMap.get("errorCode") || "" },
          { name: "failureReason", value: prevMap.get("failureReason") || "" },
        ];
      } else if (eTitle === "Payment Failed") {
        snap.props = [
          { name: "poNumber", value: propsMap.get("poNumber") || prevMap.get("poNumber") || "" },
          { name: "amount", value: propsMap.get("amount") || prevMap.get("amount") || "" },
          { name: "cardLast4", value: propsMap.get("cardLast4") || prevMap.get("cardLast4") || "" },
          { name: "errorCode", value: propsMap.get("errorCode") || prevMap.get("errorCode") || "" },
          { name: "failureReason", value: propsMap.get("failureReason") || prevMap.get("failureReason") || "" },
        ];
      }
      return;
    }

    if (isBallot) {
      const ballot = snap.collections.find((c) => c.caption === "Topic Ballot") || snap.collections[0];
      const lookups = snap.collections.find((c) => c.caption === "lookups");
      if (eTitle === "Attendee Registered" && lookups) {
        lookups.rows.push([
          { name: "attendeeId", value: propsMap.get("attendeeId") || "" },
          { name: "name", value: propsMap.get("name") || "" },
        ]);
      } else if (eTitle === "Topic Suggested" && ballot) {
        const aid = propsMap.get("attendeeId") || "";
        let name = aid;
        if (lookups) {
          const hit = lookups.rows.find((r) => r[0] && r[0].value === aid);
          if (hit && hit[1]) name = hit[1].value;
        }
        ballot.rows.push([
          { name: "topicId", value: propsMap.get("topicId") || "" },
          { name: "title", value: propsMap.get("title") || "" },
          { name: "kind", value: propsMap.get("kind") || "" },
          { name: "name", value: name },
        ]);
      }
      return;
    }

    if (isBuilder) {
      const dates = snap.collections.find((c) => c.caption === "dates");
      const rooms = snap.collections.find((c) => c.caption === "rooms");
      const spans = snap.collections.find((c) => c.caption === "spans");
      const unassigned = snap.collections.find((c) => c.caption === "unassigned");
      const schedule = snap.collections.find((c) => c.caption === "schedule");

      if (eTitle === "Conference Dates Set" && dates) {
        const sd = propsMap.get("startDate") || "";
        const ed = propsMap.get("endDate") || "";
        if (sd) dates.rows.push([{ name: "date", value: sd }]);
        if (ed && ed !== sd) dates.rows.push([{ name: "date", value: ed }]);
      } else if (eTitle === "Conference Room Added" && rooms) {
        rooms.rows.push([{ name: "room", value: propsMap.get("room") || "" }]);
      } else if (eTitle === "Session Span Added" && spans) {
        spans.rows.push([
          { name: "spanId", value: propsMap.get("spanId") || "" },
          { name: "label", value: propsMap.get("label") || "" },
          { name: "startTime", value: propsMap.get("startTime") || "" },
          { name: "endTime", value: propsMap.get("endTime") || "" },
        ]);
      } else if (eTitle === "Topic Suggested" && unassigned) {
        unassigned.rows.push([
          { name: "topicId", value: propsMap.get("topicId") || "" },
          { name: "title", value: propsMap.get("title") || "" },
          { name: "kind", value: propsMap.get("kind") || "" },
          { name: "voteCount", value: "0" },
        ]);
      } else if (eTitle === "Topic Voted" && unassigned) {
        const tid = propsMap.get("topicId") || "";
        const row = unassigned.rows.find((r) => r[0] && r[0].value === tid);
        if (row && row[3]) {
          row[3].value = String((parseInt(row[3].value, 10) || 0) + 1);
        }
        unassigned.rows.sort((a, b) => (parseInt(b[3]?.value, 10) || 0) - (parseInt(a[3]?.value, 10) || 0));
      } else if (eTitle === "Session Scheduled" && schedule) {
        const tid = propsMap.get("topicId") || "";
        let title = tid;
        if (unassigned) {
          const idx = unassigned.rows.findIndex((r) => r[0] && r[0].value === tid);
          if (idx >= 0) {
            title = unassigned.rows[idx][1]?.value || tid;
            unassigned.rows.splice(idx, 1);
          }
        }
        schedule.rows.push([
          { name: "date", value: propsMap.get("date") || "" },
          { name: "spanId", value: propsMap.get("spanId") || "" },
          { name: "room", value: propsMap.get("room") || "" },
          { name: "topicId", value: tid },
          { name: "title", value: title },
        ]);
      }
      return;
    }

    if (isAgenda) {
      const agenda = snap.collections.find((c) => c.caption === "Agenda");
      const lookups = snap.collections.find((c) => c.caption === "lookups");
      const dates = snap.collections.find((c) => c.caption === "dates");
      const rooms = snap.collections.find((c) => c.caption === "rooms");
      const spans = snap.collections.find((c) => c.caption === "spans");

      if (eTitle === "Conference Dates Set" && dates) {
        const sd = propsMap.get("startDate") || "";
        const ed = propsMap.get("endDate") || "";
        if (sd) dates.rows.push([{ name: "date", value: sd }]);
        if (ed && ed !== sd) dates.rows.push([{ name: "date", value: ed }]);
      } else if (eTitle === "Conference Room Added" && rooms) {
        rooms.rows.push([{ name: "room", value: propsMap.get("room") || "" }]);
      } else if (eTitle === "Session Span Added" && spans) {
        spans.rows.push([
          { name: "spanId", value: propsMap.get("spanId") || "" },
          { name: "label", value: propsMap.get("label") || "" },
        ]);
      } else if (eTitle === "Topic Suggested" && lookups) {
        lookups.rows.push([
          { name: "topicId", value: propsMap.get("topicId") || "" },
          { name: "title", value: propsMap.get("title") || "" },
          { name: "kind", value: propsMap.get("kind") || "" },
        ]);
      } else if (eTitle === "Session Scheduled" && agenda) {
        const tid = propsMap.get("topicId") || "";
        const hit = lookups ? lookups.rows.find((r) => r[0] && r[0].value === tid) : null;
        agenda.rows.push([
          { name: "date", value: propsMap.get("date") || "" },
          { name: "spanId", value: propsMap.get("spanId") || "" },
          { name: "room", value: propsMap.get("room") || "" },
          { name: "topicId", value: tid },
          { name: "title", value: hit && hit[1] ? hit[1].value : tid },
          { name: "kind", value: hit && hit[2] ? hit[2].value : "" },
        ]);
      }
      return;
    }

    // Generic fallback: merge EVT props onto RMO props (preserving explicit target props if present)
    if (snap.props && snap.props.length) {
      const byName = new Map(snap.props.map((p) => [p.name, p]));
      (evt.props || []).forEach((ep) => {
        if (byName.has(ep.name)) {
          byName.get(ep.name).value = ep.value;
        }
      });
    } else if (snap.collections && snap.collections.length && snap.collections[0].headers.length) {
      const col = snap.collections[0];
      col.rows.push(col.headers.map((h) => ({ name: h, value: propsMap.get(h) || "" })));
    } else if (!snap.collections.length) {
      snap.props = (evt.props || []).map((p) => ({ ...p }));
    }
  }

  function cloneSnap(s) {
    return JSON.parse(JSON.stringify(s));
  }

  function emdToEvents(markdown) {
    const ast = parseEmd(markdown);
    const events = [];
    const slices = Math.max(1, ast.slices || 0);

    events.push({ type: "BoardTitleSet", title: ast.title || "EMD" });
    // Ensure a default System (Automation) UBA lane when any PRO has no explicit USR or missing USR lane.
    let needsDefaultProLane = false;
    for (let s = 1; s <= slices; s += 1) {
      const sp = ast.sliceProps[s];
      if (!sp || !sp.pros || !sp.pros.length) continue;
      sp.pros.forEach((p) => {
        if (!p.usr) {
          needsDefaultProLane = true;
        } else {
          const lk = laneKeyOf(p.usr);
          if (!ast.usrs.some((u) => u.lane === lk)) {
            ast.usrs.push({ name: p.usr, lane: lk });
          }
        }
      });
    }
    if (needsDefaultProLane && !ast.usrs.some((u) => u.lane === "system" || /automation|system/i.test(u.name))) {
      ast.usrs.push({ name: "System (Automation)", lane: "system" });
    }
    ast.usrs.forEach((u) => events.push({ type: "UserAdded", name: u.name, lane: u.lane }));
    ast.svcs.forEach((s) => events.push({ type: "ServiceAdded", name: s.name, lane: s.lane }));

    // Workflows
    const wfls = ast.wfls.length
      ? ast.wfls
      : [{ n: 1, goal: ast.title || "Workflow", start: 1, end: slices, span: slices }];
    wfls.forEach((w) => events.push({ type: "WorkflowAdded", goal: w.goal }));

    function wflIndexFor(slc) {
      const idx = wfls.findIndex((w) => slc >= w.start && slc <= w.end);
      return idx >= 0 ? idx : 0;
    }

    // Pre-assign unique IDs across all slices in story order
    const usedIds = new Set();
    function allocId(prefix, title) {
      const base = prefix + "-" + kebab(title);
      if (!usedIds.has(base)) {
        usedIds.add(base);
        return base;
      }
      let n = 2;
      while (usedIds.has(base + "-" + n)) n += 1;
      const id = base + "-" + n;
      usedIds.add(id);
      return id;
    }

    const sliceKind = {};
    for (let s = 1; s <= slices; s += 1) {
      const mbaCards = parseDiagramCellCards(ast.diagram.mbaRow[s - 1] || "");
      const sp = ast.sliceProps[s] || {};
      if (mbaCards.some((c) => c.kind === "com") || (sp.coms && sp.coms.length)) {
        sliceKind[s] = (sp.errs && sp.errs.length) ? "err" : "com";
      } else if (mbaCards.some((c) => c.kind === "rmo") || (sp.rmos && sp.rmos.length)) {
        sliceKind[s] = "rmo";
      } else {
        sliceKind[s] = "nav";
      }
    }

    const ubaPlacements = new Map();
    const mbaPlacements = new Map();
    const lbaPlacements = new Map();
    const cardsBySlc = {};
    const cardsById = new Map();
    for (let s = 1; s <= slices; s += 1) cardsBySlc[s] = [];

    const hasUbaTable = ast.diagram.ubaRows.length > 0;
    const explicitUbaBySlc = {};
    for (let s = 1; s <= slices; s += 1) {
      const sp = ast.sliceProps[s];
      if (!sp) continue;
      const explicit = [];
      (sp.scrs || []).forEach((x) => {
        if (!x.usr) return;
        // Handle shared `"Pat / Riley / Jordan"` vs single `"Pat"`
        const parts = x.usr.split("/").map((p) => p.trim()).filter(Boolean);
        parts.forEach((p) => explicit.push({ kind: "scr", title: x.title, lane: laneKeyOf(p) }));
      });
      const defaultProLane =
        (ast.usrs.find((u) => u.lane === "system" || /automation|system/i.test(u.name)) || ast.usrs[0] || { lane: "system" }).lane;
      (sp.pros || []).forEach((x) => {
        explicit.push({ kind: "pro", title: x.title, lane: x.usr ? laneKeyOf(x.usr) : defaultProLane });
      });
      if (explicit.length) explicitUbaBySlc[s] = explicit;
    }

    ast.usrs.forEach((usr, uIdx) => {
      const row = ast.diagram.ubaRows[uIdx];
      for (let s = 1; s <= slices; s += 1) {
        let items = row ? parseDiagramCellCards(row.cells[s - 1] || "") : [];
        const exp = explicitUbaBySlc[s];
        if (exp && exp.length) {
          items = exp.filter((c) => c.lane === usr.lane).map(({ kind, title }) => ({ kind, title }));
        } else if (!hasUbaTable && uIdx === 0 && ast.sliceProps[s]) {
          if (ast.sliceProps[s].scrs.length) items = ast.sliceProps[s].scrs.map((x) => ({ kind: "scr", title: x.title }));
          else if (ast.sliceProps[s].pros.length) items = ast.sliceProps[s].pros.map((x) => ({ kind: "pro", title: x.title }));
        }
        const placed = items.map((c) => {
          const id = allocId(c.kind, c.title);
          const rec = { ...c, id, band: "uba", slc: s, usr: usr.name, lane: usr.lane };
          cardsBySlc[s].push(rec);
          cardsById.set(id, rec);
          return rec;
        });
        ubaPlacements.set(usr.lane + ":" + s, placed);
      }
    });

    for (let s = 1; s <= slices; s += 1) {
      let items = parseDiagramCellCards(ast.diagram.mbaRow[s - 1] || "");
      if (!items.length && ast.sliceProps[s]) {
        if (ast.sliceProps[s].coms.length) items = ast.sliceProps[s].coms.map((x) => ({ kind: "com", title: x.title }));
        else if (ast.sliceProps[s].rmos.length) items = ast.sliceProps[s].rmos.map((x) => ({ kind: "rmo", title: x.title }));
      }
      const placed = items.map((c) => {
        const id = allocId(c.kind, c.title);
        const rec = { ...c, id, band: "mba", slc: s, lane: "" };
        cardsBySlc[s].push(rec);
        cardsById.set(id, rec);
        return rec;
      });
      mbaPlacements.set(s, placed);
    }

    // Complete 2-slice PRO units whenever an RMO slice immediately precedes a PRO+COM slice.
    for (let s = 1; s < slices; s += 1) {
      const hasRmo = (mbaPlacements.get(s) || []).some((c) => c.kind === "rmo");
      const hasCom = (mbaPlacements.get(s + 1) || []).some((c) => c.kind === "com");
      if (!hasRmo || !hasCom) continue;
      const rightPros = (cardsBySlc[s + 1] || []).filter((c) => c.band === "uba" && c.kind === "pro");
      rightPros.forEach((rp) => {
        const hasLeft = (cardsBySlc[s] || []).some(
          (c) => c.band === "uba" && c.kind === "pro" && c.lane === rp.lane
        );
        if (!hasLeft) {
          const id = allocId("pro", rp.title);
          const rec = { kind: "pro", title: rp.title, id, band: "uba", slc: s, usr: rp.usr, lane: rp.lane };
          cardsBySlc[s].push(rec);
          cardsById.set(id, rec);
          const key = rp.lane + ":" + s;
          const prev = ubaPlacements.get(key) || [];
          ubaPlacements.set(key, [...prev, rec]);
        }
      });
    }

    const hasLbaTable = ast.diagram.lbaRows.length > 0;
    ast.svcs.forEach((svc, lIdx) => {
      const row = ast.diagram.lbaRows[lIdx];
      for (let s = 1; s <= slices; s += 1) {
        let items = row ? parseDiagramCellCards(row.cells[s - 1] || "") : [];
        if (!hasLbaTable && lIdx === 0 && ast.sliceProps[s]) {
          if (ast.sliceProps[s].evts.length) items = ast.sliceProps[s].evts.map((x) => ({ kind: "evt", title: x.title }));
          else if (ast.sliceProps[s].errs.length) items = ast.sliceProps[s].errs.map((x) => ({ kind: "err", title: x.title }));
        }
        const placed = items.map((c) => {
          const id = allocId(c.kind, c.title);
          const sp = ast.sliceProps[s] || {};
          const list = c.kind === "err" ? sp.errs || [] : sp.evts || [];
          const info = list.find((x) => x.title === c.title) || list[0];
          const cat = c.kind === "evt" ? ast.evtCatalog.get(c.title) : null;
          const props = info && info.props.length ? info.props : cat ? cat.props.map((n) => ({ name: n, value: "" })) : [];
          const rec = { ...c, id, band: "lba", slc: s, svc: svc.name, lane: svc.lane, props };
          cardsBySlc[s].push(rec);
          cardsById.set(id, rec);
          return rec;
        });
        lbaPlacements.set(svc.lane + ":" + s, placed);
      }
    });

    function findPlaced(slc, kind, title, usrHint) {
      const list = (cardsBySlc[slc] || []).filter((c) => c.kind === kind);
      if (!list.length) return null;
      const byTitle = list.filter((c) => c.title.toLowerCase() === title.toLowerCase());
      const pool = byTitle.length ? byTitle : list;
      if (usrHint) {
        const lk = laneKeyOf(usrHint);
        const hit = pool.find((c) => c.lane === lk);
        if (hit) return hit;
      }
      return pool[0];
    }

    // Resolve joins & map feeding EVTs per RMO
    const joins = [];
    const joinSeen = new Set();
    const feedingEvtsByRmo = new Map();
    const joinsByTarget = new Map();
    ast.arrows.forEach((a) => {
      const from = findPlaced(a.fromSlc, a.fromKind, a.fromTitle);
      const to = findPlaced(a.toSlc, a.toKind, a.toTitle, a.toUsr);
      if (!from || !to) return;
      // Adjacent RMO -> PRO COM is wired via the flush split-gear dock; avoid emitting a redundant upper join wire.
      if (
        from.kind === "rmo" &&
        to.kind === "pro" &&
        to.slc === from.slc + 1 &&
        (cardsBySlc[from.slc] || []).some(
          (c) => c.band === "uba" && c.kind === "pro" && c.lane === to.lane
        )
      ) {
        return;
      }
      const pair = from.id + ":" + to.id;
      if (!joinSeen.has(pair)) {
        joinSeen.add(pair);
        const j = { fromId: from.id, toId: to.id };
        joins.push(j);
        if (!joinsByTarget.has(to.id)) joinsByTarget.set(to.id, []);
        joinsByTarget.get(to.id).push(j);
        if (from.kind === "evt" && to.kind === "rmo") {
          if (!feedingEvtsByRmo.has(to.id)) feedingEvtsByRmo.set(to.id, []);
          feedingEvtsByRmo.get(to.id).push(from);
        }
      }
    });

    const addedCards = new Set();
    const emittedJoins = new Set();
    function emitReadyJoinsForTarget(targetId) {
      const list = joinsByTarget.get(targetId);
      if (!list) return;
      list.forEach((j) => {
        const key = j.fromId + ":" + j.toId;
        if (!emittedJoins.has(key) && addedCards.has(j.fromId) && addedCards.has(j.toId)) {
          emittedJoins.add(key);
          events.push({ type: "JoinAdded", fromId: j.fromId, toId: j.toId });
        }
      });
    }

    // Track cumulative RMO family snapshots and schedule/unassigned state for grid SCRs
    const lastFamilySnap = new Map(); // rmoTitle -> snap
    const carriedAreasByTitle = new Map();
    let ballotRowsSnapshot = [];
    let agendaBuilderSnap = null;
    let agendaSnap = null;
    const scheduledSlots = new Map(); // `${date}|${spanId}|${room}` -> title
    const scheduledTopics = new Set();

    for (let s = 1; s <= slices; s += 1) {
      const sp = ast.sliceProps[s] || {};
      const st = sliceKind[s];
      events.push({
        type: "SliceAdded",
        wflIndex: wflIndexFor(s),
        sliceType: st,
        autoPlaceholder: false,
      });

      // Emit LBA cards first? Let's emit MBA/LBA/UBA per slice cleanly; keep track of RMO state for SCRs in this slice!
      const mbaCards = mbaPlacements.get(s) || [];
      const slcRmoProjected = new Map();

      mbaCards.forEach((c) => {
        events.push({
          type: "CardAdded",
          slc: s,
          band: "mba",
          lane: "",
          kind: c.kind,
          id: c.id,
          title: c.title,
        });
        addedCards.add(c.id);
        if (c.kind === "rmo") {
          emitReadyJoinsForTarget(c.id);
        }

        if (c.kind === "com") {
          const comInfo = (sp.coms || []).find((x) => x.title === c.title) || (sp.coms || [])[0];
          const cat = ast.comCatalog.get(c.title);
          const props = comInfo && comInfo.props.length ? comInfo.props : cat ? cat.props.map((n) => ({ name: n, value: "" })) : [];
          if (props.length) {
            events.push({ type: "CardPropsSet", cardId: c.id, props });
          }
          if (c.title === "Schedule Session" && comInfo) {
            const pMap = new Map(props.map((p) => [p.name, p.value]));
            const slotKey = (pMap.get("date") || "") + "|" + (pMap.get("spanId") || "") + "|" + (pMap.get("room") || "");
            const tid = pMap.get("topicId") || "";
            const unRow = agendaBuilderSnap?.collections?.find((col) => col.caption === "unassigned")?.rows?.find((r) => r[0]?.value === tid);
            const topicTitle = unRow?.[1]?.value || tid;
            c._scheduledSlot = slotKey;
            c._scheduledTopic = tid;
            // Snapshot pre-COM grid before adding this slot, then update after SCR emit
            c._preSlots = new Map(scheduledSlots);
            c._preTopics = new Set(scheduledTopics);
            scheduledSlots.set(slotKey, topicTitle);
            if (tid) scheduledTopics.add(tid);
          }
          return;
        }

        // RMO
        const rmoInfo = (sp.rmos || []).find((x) => x.title === c.title) || (sp.rmos || [])[0];
        const cat = ast.rmoCatalog.get(c.title);
        const feeds = (feedingEvtsByRmo.get(c.id) || []).slice().sort((a, b) => a.slc - b.slc);
        const hasEmdGwt = (sp.gwts || []).some((g) => g.isEmd);

        // Initialize starting snapshot (either prior family state or empty structure)
        let startSnap;
        if (
          lastFamilySnap.has(c.title) &&
          c.title !== "Payment Confirmation" &&
          c.title !== "Payment Failure"
        ) {
          startSnap = cloneSnap(lastFamilySnap.get(c.title));
        } else {
          const initProps = [];
          const initCols = [];
          if (cat && cat.collections && cat.collections.length) {
            if (c.title === "Conference Setup") {
              initProps.push({ name: "startDate", value: "" }, { name: "endDate", value: "" });
            }
            cat.collections.forEach((col) => {
              initCols.push({
                caption: col.caption || (cat.collections.length === 1 ? c.title : ""),
                headers: col.headers,
                rows: [],
                showCaption: true,
              });
            });
          } else if (rmoInfo && rmoInfo.props.length) {
            rmoInfo.props.forEach((p) => initProps.push({ name: p.name, value: "" }));
          } else if (cat && cat.props.length) {
            cat.props.forEach((n) => initProps.push({ name: n, value: "" }));
          }
          startSnap = { props: initProps, collections: initCols };
        }

        const gwtCards = [];
        const curSnap = cloneSnap(startSnap);

        const isCollectionRmo = !!(cat && cat.collections && cat.collections.length);
        if (rmoInfo && rmoInfo.props.length && !isCollectionRmo) {
          // Explicit flat props (e.g. RMO Signup QR, RMO Open Todos)
          if (hasEmdGwt) {
            gwtCards.push({ kind: "rmo", title: c.title, props: cloneSnap(startSnap.props), collections: cloneSnap(startSnap.collections) });
            feeds.forEach((evCard) => {
              gwtCards.push({ kind: "evt", title: evCard.title, props: cloneSnap(evCard.props) });
              applyEvtToRmoSnapshot(c.title, curSnap, evCard);
              const midSnap = cloneSnap(curSnap);
              // Apply explicit RMO final values on last feed (handles MAP renames like signupToken -> signupUrl)
              if (evCard === feeds[feeds.length - 1]) {
                midSnap.props = cloneSnap(rmoInfo.props);
              }
              gwtCards.push({ kind: "rmo", title: c.title, props: midSnap.props, collections: midSnap.collections });
            });
          }
          curSnap.props = cloneSnap(rmoInfo.props);
        } else if (rmoInfo && rmoInfo.empty) {
          curSnap.props = [];
        } else if (feeds.length) {
          if (hasEmdGwt) {
            gwtCards.push({ kind: "rmo", title: c.title, props: cloneSnap(startSnap.props), collections: cloneSnap(startSnap.collections) });
          }
          feeds.forEach((evCard) => {
            applyEvtToRmoSnapshot(c.title, curSnap, evCard);
            if (hasEmdGwt) {
              gwtCards.push({ kind: "evt", title: evCard.title, props: cloneSnap(evCard.props) });
              gwtCards.push({ kind: "rmo", title: c.title, props: cloneSnap(curSnap.props), collections: cloneSnap(curSnap.collections) });
            }
          });
        } else if (rmoInfo && rmoInfo.rows && rmoInfo.rows.length && curSnap.collections.length) {
          const col = curSnap.collections[0];
          col.rows = rmoInfo.rows.map((r) =>
            r.map((val, ci) => ({ name: col.headers[ci] || "", value: val }))
          );
        }

        lastFamilySnap.set(c.title, cloneSnap(curSnap));
        slcRmoProjected.set(c.title, curSnap);
        if (c.title === "Topic Ballot" && curSnap.collections[0]) {
          ballotRowsSnapshot = curSnap.collections[0].rows;
        }
        if (c.title === "Agenda Builder") agendaBuilderSnap = cloneSnap(curSnap);
        if (c.title === "Agenda") agendaSnap = cloneSnap(curSnap);

        if (curSnap.props.length) {
          events.push({ type: "CardPropsSet", cardId: c.id, props: curSnap.props });
        }
        if (curSnap.collections.length) {
          events.push({ type: "CardCollectionsSet", cardId: c.id, collections: curSnap.collections });
        }
        if (hasEmdGwt && gwtCards.length) {
          events.push({
            type: "GwtTimelineAdded",
            slc: s,
            id: "emd-gwt-" + c.id,
            isEmd: true,
            rmoId: c.id,
            cards: gwtCards,
          });
        }
      });

      // MAPs on slice
      (sp.maps || []).forEach((mText) => {
        events.push({ type: "MapAdded", slc: s, text: mText });
      });

      // LBA cards
      ast.svcs.forEach((svc) => {
        const lbaCards = lbaPlacements.get(svc.lane + ":" + s) || [];
        lbaCards.forEach((c) => {
          events.push({
            type: "CardAdded",
            slc: s,
            band: "lba",
            lane: svc.lane,
            kind: c.kind,
            id: c.id,
            title: c.title,
          });
          addedCards.add(c.id);
          emitReadyJoinsForTarget(c.id);
          if (c.props && c.props.length) {
            events.push({ type: "CardPropsSet", cardId: c.id, props: c.props });
          }
        });
      });

      // Non-EMD GWT timelines (COM GWTs)
      (sp.gwts || [])
        .filter((g) => !g.isEmd && g.cards && g.cards.length)
        .forEach((g) => {
          events.push({
            type: "GwtTimelineAdded",
            slc: s,
            isEmd: false,
            cards: g.cards.map((gc) => ({ kind: gc.kind, title: gc.title, props: gc.props || [] })),
          });
        });

      // UBA cards
      ast.usrs.forEach((usr) => {
        const ubaCards = ubaPlacements.get(usr.lane + ":" + s) || [];
        ubaCards.forEach((c) => {
          events.push({
            type: "CardAdded",
            slc: s,
            band: "uba",
            lane: usr.lane,
            kind: c.kind,
            id: c.id,
            title: c.title,
          });
          addedCards.add(c.id);
          emitReadyJoinsForTarget(c.id);
          if (c.kind === "pro") {
            const proInfo =
              (sp.pros || []).find((x) => (!x.usr || laneKeyOf(x.usr) === usr.lane) && x.title === c.title) ||
              (sp.pros || []).find((x) => !x.usr || laneKeyOf(x.usr) === usr.lane) ||
              null;
            if (proInfo && proInfo.props && proInfo.props.length) {
              events.push({ type: "CardPropsSet", cardId: c.id, props: proInfo.props });
            }
            return;
          }

          let wire = null;
          const comCard = mbaCards.find((m) => m.kind === "com");
          const scrInfo =
            (sp.scrs || []).find((x) => (!x.usr || laneKeyOf(x.usr) === usr.lane) && x.title === c.title) ||
            (sp.scrs || []).find((x) => !x.usr || laneKeyOf(x.usr) === usr.lane) ||
            null;

          if (c.title === "Topic Ballot" && ballotRowsSnapshot.length) {
            const isVoteCom = comCard && comCard.title === "Cast Vote";
            const votedTopicId = isVoteCom
              ? ((sp.coms[0]?.props || []).find((p) => p.name === "topicId")?.value || "")
              : "";
            wire = {
              type: "col",
              children: [
                { type: "heading", text: "Topics" },
                {
                  type: "table",
                  headers: ["Topic", "Kind", "Suggested by", ""],
                  rows: ballotRowsSnapshot.map((r) => {
                    const tid = r[0]?.value || "";
                    const isPicked = isVoteCom && tid === votedTopicId;
                    const cellCls = !isVoteCom ? "rmo-data" : "";
                    return [
                      { text: r[1]?.value || "", dataProp: "title", dataClass: cellCls },
                      { text: r[2]?.value || "", dataProp: "kind", dataClass: cellCls },
                      { text: r[3]?.value || "", dataProp: "name", dataClass: cellCls },
                      { type: "button", text: "Vote", dataClass: isPicked ? "com-data" : "" },
                    ];
                  }),
                },
              ],
            };
          } else if (c.title === "Agenda Builder" && agendaBuilderSnap) {
            const dates = (agendaBuilderSnap.collections.find((x) => x.caption === "dates")?.rows || []).map((r) => r[0]?.value || "");
            const rooms = (agendaBuilderSnap.collections.find((x) => x.caption === "rooms")?.rows || []).map((r) => r[0]?.value || "");
            const spans = (agendaBuilderSnap.collections.find((x) => x.caption === "spans")?.rows || []).map((r) => ({
              id: r[0]?.value || "",
              label: r[1]?.value || "",
            }));
            const initialUnassigned = agendaBuilderSnap.collections.find((x) => x.caption === "unassigned")?.rows || [];
            const isRmoSlice = st === "rmo";
            const isSchedCom = comCard && comCard.title === "Schedule Session";
            const activeSlot = isSchedCom ? comCard._scheduledSlot : "";
            const activeTopic = isSchedCom ? comCard._scheduledTopic : "";
            const useSlots = isSchedCom ? comCard._preSlots : scheduledSlots;
            const useTopics = isSchedCom ? comCard._preTopics : scheduledTopics;
            const remaining = isRmoSlice && mbaCards[0] && slcRmoProjected.has("Agenda Builder")
              ? slcRmoProjected.get("Agenda Builder").collections.find((x) => x.caption === "unassigned")?.rows || initialUnassigned
              : initialUnassigned.filter((r) => !useTopics.has(r[0]?.value));
            const finalSlots = isRmoSlice && mbaCards[0] && slcRmoProjected.has("Agenda Builder")
              ? new Map(
                  (slcRmoProjected.get("Agenda Builder").collections.find((x) => x.caption === "schedule")?.rows || []).map((r) => [
                    (r[0]?.value || "") + "|" + (r[1]?.value || "") + "|" + (r[2]?.value || ""),
                    r[4]?.value || "",
                  ])
                )
              : useSlots;

            const scheduleGroups = dates.map((d) => ({
              type: "group",
              legend: d,
              dataProp: isRmoSlice && s === 43 ? "date" : "",
              dataClass: isRmoSlice && s === 43 ? "rmo-data" : "",
              children: [
                {
                  type: "table",
                  headers: [
                    "",
                    ...rooms.map((rm) =>
                      isRmoSlice && s === 43
                        ? { type: "span", text: rm, dataProp: "room", dataClass: "rmo-data" }
                        : rm
                    ),
                  ],
                  rows: spans.map((spn) => [
                    isRmoSlice && s === 43
                      ? { type: "span", text: spn.label, dataProp: "label", dataClass: "rmo-data" }
                      : spn.label,
                    ...rooms.map((rm) => {
                      const key = d + "|" + spn.id + "|" + rm;
                      const filled = finalSlots.get(key);
                      if (filled) return filled;
                      const checked = key === activeSlot;
                      return {
                        type: "radio",
                        name: "cell",
                        value: key,
                        checked,
                        dataClass: checked ? "com-data" : "",
                      };
                    }),
                  ]),
                },
              ],
            }));

            const unassignedArea = {
              type: "area",
              legend: "Unassigned",
              children: remaining.map((r) => {
                const tid = r[0]?.value || "";
                const tTitle = r[1]?.value || "";
                const votes = r[3]?.value || "0";
                const checked = tid === activeTopic;
                return {
                  type: "radio",
                  name: "topic",
                  value: tTitle,
                  checked,
                  dataProp: "title",
                  dataClass: checked ? "com-data" : isRmoSlice && s === 43 ? "rmo-data" : "",
                  label: tTitle + " (" + votes + ")",
                };
              }),
            };

            wire = {
              type: "col",
              children: [
                { type: "heading", text: "Build Agenda" },
                { type: "area", legend: "Schedule", children: scheduleGroups },
                unassignedArea,
                {
                  type: "row",
                  align: "end",
                  children: [{ type: "button", text: "Schedule", dataClass: isSchedCom ? "com-data" : "" }],
                },
              ],
            };
          } else if (c.title === "Agenda" && agendaSnap) {
            const dates = (agendaSnap.collections.find((x) => x.caption === "dates")?.rows || []).map((r) => r[0]?.value || "");
            const rooms = (agendaSnap.collections.find((x) => x.caption === "rooms")?.rows || []).map((r) => r[0]?.value || "");
            const spans = (agendaSnap.collections.find((x) => x.caption === "spans")?.rows || []).map((r) => ({
              id: r[0]?.value || "",
              label: r[1]?.value || "",
            }));
            const rows = agendaSnap.collections.find((x) => x.caption === "Agenda")?.rows || [];
            const slotMap = new Map(
              rows.map((r) => [
                (r[0]?.value || "") + "|" + (r[1]?.value || "") + "|" + (r[2]?.value || ""),
                r[4]?.value || "",
              ])
            );
            wire = {
              type: "col",
              children: [
                { type: "heading", text: "Agenda" },
                ...dates.map((d) => ({
                  type: "group",
                  legend: d,
                  dataProp: "date",
                  dataClass: "rmo-data",
                  children: [
                    {
                      type: "table",
                      headers: [
                        "",
                        ...rooms.map((rm) => ({ type: "span", text: rm, dataProp: "room", dataClass: "rmo-data" })),
                      ],
                      rows: spans.map((spn) => [
                        { type: "span", text: spn.label, dataProp: "label", dataClass: "rmo-data" },
                        ...rooms.map((rm) => ({
                          type: "span",
                          text: slotMap.get(d + "|" + spn.id + "|" + rm) || "",
                          dataProp: "title",
                          dataClass: "rmo-data",
                        })),
                      ]),
                    },
                  ],
                })),
              ],
            };
          } else {
            wire = buildGenericScrWire(scrInfo, c.title, st === "err" ? "com" : st, carriedAreasByTitle);
            if (c.title === "Close Registration" && wire && Array.isArray(wire.children)) {
              const hasTitle = wire.children.some((n) => n.dataProp === "title");
              const regTitle = (ast.sliceProps[9]?.coms?.[0]?.props || []).find((p) => p.name === "title")?.value;
              if (!hasTitle && regTitle) {
                const headIdx = wire.children.findIndex((n) => n.type === "heading");
                wire.children.splice(headIdx + 1, 0, { type: "label", text: regTitle, dataProp: "title" });
              }
            }
          }

          events.push({ type: "ScreenWireSet", cardId: c.id, wire });
        });
      });
    }

    // Fallback for any remaining joins not already emitted progressively
    joins.forEach((j) => {
      const key = j.fromId + ":" + j.toId;
      if (!emittedJoins.has(key)) {
        emittedJoins.add(key);
        events.push({ type: "JoinAdded", fromId: j.fromId, toId: j.toId });
      }
    });

    return events;
  }

  function compileBoard(markdown) {
    const events = emdToEvents(markdown);
    const state = builder.projectEvents(events);
    return builder.renderStateToBoardHtml(state);
  }

  function renderEventsBoardHtml(events, opts) {
    const list = Array.isArray(events) ? events : [];
    const state = builder.projectEvents(list);
    const base = (opts && opts.diagramBase) || "../../diagram/";
    const prefix = base.endsWith("/") ? base : base + "/";
    const escTitle = String(state.title || "EMD")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;");
    const board = builder.renderStateToBoardHtml(state);
    const embed = !opts || opts.embedEvents !== false;
    const eventsTag = embed
      ? '<script type="application/json" id="emd-events">' +
        JSON.stringify(list).replace(/<\/script>/gi, "<\\/script>") +
        "</script>\n"
      : "";
    return (
      "<!DOCTYPE html>\n" +
      '<html lang="en">\n' +
      "<head>\n" +
      '  <meta charset="utf-8">\n' +
      '  <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">\n' +
      "  <title>" +
      escTitle +
      "</title>\n" +
      '  <link rel="stylesheet" href="' +
      prefix +
      'diagram.css?v=mod10">\n' +
      "</head>\n" +
      "<body>\n" +
      board +
      "\n" +
      eventsTag +
      '<script src="' +
      prefix +
      'builder.js?v=mod10"></script>\n' +
      '<script src="' +
      prefix +
      'connectors.js?v=mod10"></script>\n' +
      '<script src="' +
      prefix +
      'settings.js?v=mod10"></script>\n' +
      '<script src="' +
      prefix +
      'modules.js?v=mod10"></script>\n' +
      "</body>\n" +
      "</html>\n"
    );
  }

  function compileHtml(markdown, opts) {
    const events = emdToEvents(markdown);
    return renderEventsBoardHtml(events, {
      diagramBase: (opts && opts.diagramBase) || "../../diagram/",
      embedEvents: !opts || opts.embedEvents !== false,
    });
  }

  const api = {
    parseEmd,
    emdToEvents,
    compileAst: (ast) => {
      // Compatibility wrapper if called with parsed AST
      return compileBoard(ast && ast._rawMarkdown ? ast._rawMarkdown : "");
    },
    compileBoard,
    compileHtml,
    renderEventsBoardHtml,
  };

  if (typeof window !== "undefined") {
    window.emdCompile = api;
    if (window.emdBuilder) window.emdBuilder.emdToEvents = emdToEvents;
  }
  if (typeof module !== "undefined" && module.exports) {
    module.exports = api;
  }
})(typeof globalThis !== "undefined" ? globalThis : this);
