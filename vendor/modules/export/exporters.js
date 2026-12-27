(function (rootScope, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) {
    module.exports = api;
  }
  if (rootScope) {
    rootScope.emdExporters = api;
  }
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  function escXml(s) {
    return String(s || "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&apos;");
  }

  function escHtml(s) {
    return String(s || "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function hex8(hex) {
    const clean = String(hex || "#ffffff").trim();
    if (/^#[0-9a-fA-F]{6}$/.test(clean)) return clean.toLowerCase() + "ff";
    if (/^#[0-9a-fA-F]{8}$/.test(clean)) return clean.toLowerCase();
    return "#ffffffff";
  }

  function csvCell(v) {
    const s = String(v == null ? "" : v);
    if (/[",\r\n]/.test(s)) return '"' + s.replace(/"/g, '""') + '"';
    return s;
  }

  function encodeUtf8(str) {
    if (typeof TextEncoder !== "undefined") {
      return new TextEncoder().encode(str);
    }
    return Uint8Array.from(Buffer.from(str, "utf8"));
  }

  // Standard IEEE 802.3 CRC-32 for uncompressed ZIP archives
  const CRC_TABLE = (() => {
    const t = new Uint32Array(256);
    for (let i = 0; i < 256; i++) {
      let c = i;
      for (let k = 0; k < 8; k++) {
        c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      }
      t[i] = c >>> 0;
    }
    return t;
  })();

  function crc32(bytes) {
    let c = 0xffffffff;
    for (let i = 0; i < bytes.length; i++) {
      c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
    }
    return (c ^ 0xffffffff) >>> 0;
  }

  function buildZip(entries) {
    const localParts = [];
    const centralParts = [];
    let offset = 0;

    for (const entry of entries) {
      const nameBytes = encodeUtf8(entry.name);
      const dataBytes =
        entry.data instanceof Uint8Array ? entry.data : encodeUtf8(String(entry.data || ""));
      const crc = crc32(dataBytes);

      const lh = new Uint8Array(30 + nameBytes.length);
      const lv = new DataView(lh.buffer);
      lv.setUint32(0, 0x04034b50, true);
      lv.setUint16(4, 20, true);
      lv.setUint16(6, 0, true);
      lv.setUint16(8, 0, true); // store (method 0)
      lv.setUint16(10, 0, true);
      lv.setUint16(12, 0x4821, true);
      lv.setUint32(14, crc, true);
      lv.setUint32(18, dataBytes.length, true);
      lv.setUint32(22, dataBytes.length, true);
      lv.setUint16(26, nameBytes.length, true);
      lv.setUint16(28, 0, true);
      lh.set(nameBytes, 30);

      localParts.push(lh, dataBytes);

      const ch = new Uint8Array(46 + nameBytes.length);
      const cv = new DataView(ch.buffer);
      cv.setUint32(0, 0x02014b50, true);
      cv.setUint16(4, 20, true);
      cv.setUint16(6, 20, true);
      cv.setUint16(8, 0, true);
      cv.setUint16(10, 0, true);
      cv.setUint16(12, 0, true);
      cv.setUint16(14, 0x4821, true);
      cv.setUint32(16, crc, true);
      cv.setUint32(20, dataBytes.length, true);
      cv.setUint32(24, dataBytes.length, true);
      cv.setUint16(28, nameBytes.length, true);
      cv.setUint16(30, 0, true);
      cv.setUint16(32, 0, true);
      cv.setUint16(34, 0, true);
      cv.setUint16(36, 0, true);
      cv.setUint32(38, 0, true);
      cv.setUint32(42, offset, true);
      ch.set(nameBytes, 46);

      centralParts.push(ch);
      offset += lh.length + dataBytes.length;
    }

    const centralSize = centralParts.reduce((s, p) => s + p.length, 0);
    const eocd = new Uint8Array(22);
    const ev = new DataView(eocd.buffer);
    ev.setUint32(0, 0x06054b50, true);
    ev.setUint16(4, 0, true);
    ev.setUint16(6, 0, true);
    ev.setUint16(8, entries.length, true);
    ev.setUint16(10, entries.length, true);
    ev.setUint32(12, centralSize, true);
    ev.setUint32(16, offset, true);
    ev.setUint16(20, 0, true);

    const totalLen = offset + centralSize + eocd.length;
    const out = new Uint8Array(totalLen);
    let pos = 0;
    for (const p of localParts) {
      out.set(p, pos);
      pos += p.length;
    }
    for (const p of centralParts) {
      out.set(p, pos);
      pos += p.length;
    }
    out.set(eocd, pos);
    return out;
  }

  function lucidTextSpec(text, bold, fontSize) {
    const t = String(text || "");
    const m = [];
    if (bold) m.push({ s: 0, n: "b", v: true, e: t.length });
    m.push({ s: 0, n: "c", v: "#111111ff", e: t.length });
    m.push({ s: 0, n: "s", v: fontSize || 16, e: t.length });
    m.push({ s: 0, n: "p", v: 1.2 });
    return { t, m };
  }

  function lucidProcessBlock(id, x, y, w, h, fill, stroke, text, opts) {
    const o = opts || {};
    return {
      id,
      IsBlock: true,
      Action: {
        Action: "CreateBlock",
        Class: "ProcessBlock",
        Properties: {
          BG: 0,
          DisabledFeatures: [],
          Hidden: 0,
          Opacity: 100,
          Restrictions: {},
          RuleList: [],
          ZOrder: o.z || 10,
          BoundingBox: { x, y, w, h },
          DataSyncStateIconPosition: null,
          FillColor: hex8(fill),
          FlipX: false,
          FlipY: false,
          GutterPadding: 5,
          IgnoreTheme: {},
          ImageFillProps: false,
          InsetMargin: 10,
          LineColor: hex8(stroke),
          LineWidth: o.lineWidth != null ? o.lineWidth : 2,
          NoteHint: "",
          Rotation: 0,
          Rounding: o.rounding != null ? o.rounding : 8,
          StrokeStyle: o.strokeStyle || "solid",
          TextAlign: o.align || "left",
          TRotation: 0,
          TextVAlign: o.valign || "middle",
          TextWrap: "fit",
          TraitsKeySourceCache: [],
          TraitsLucidFieldToSourceCache: [],
          DefaultTextStyle: o.bold ? { bold: true } : {},
          Text: lucidTextSpec(text, !!o.bold, o.fontSize || 16),
        },
      },
    };
  }

  function lucidBrowserBlock(id, x, y, w, h, title, bodyText, z) {
    return {
      id,
      IsBlock: true,
      Action: {
        Action: "CreateBlock",
        Class: "UI2BrowserBlock",
        Properties: {
          BG: 0,
          DisabledFeatures: [],
          Hidden: 0,
          Opacity: 100,
          Restrictions: {},
          RuleList: [],
          ZOrder: z || 10,
          BoundingBox: { x, y, w, h },
          DataSyncStateIconPosition: null,
          FillColor: "#ffffffff",
          FlipX: false,
          FlipY: false,
          GutterPadding: 5,
          IgnoreTheme: {},
          ImageFillProps: false,
          InsetMargin: 0,
          LineColor: "#475569ff",
          LineWidth: 2,
          NoteHint: "",
          Rotation: 0,
          Rounding: 10,
          StrokeStyle: "solid",
          TextAlign: "left",
          TRotation: 0,
          TextVAlign: "top",
          TextWrap: "fit",
          TraitsKeySourceCache: [],
          TraitsLucidFieldToSourceCache: [],
          DefaultTextStyle: {},
          ContainedItemIds: [],
          Title: { t: title, m: [{ s: 0, n: "s", v: 18, e: title.length }, { s: 0, n: "p", v: 1.2 }] },
          URL: { t: "", m: [] },
          Text: lucidTextSpec(bodyText, false, 15),
        },
      },
    };
  }

  function toLucidClipboardHtml(model) {
    const objects = [];
    const copiedIds = [];
    const cardAnchor = new Map();
    let z = 1;

    // Workflow header blocks
    for (const w of model.workflows) {
      const id = `emd.${w.id}`;
      objects.push(
        lucidProcessBlock(id, w.x, w.y, w.w, w.h, "#eff6ffff", "#2563ebff", w.goal, {
          z: z++,
          bold: true,
          align: "left",
          valign: "middle",
          fontSize: 16,
        })
      );
      copiedIds.push(id);
    }

    // Swimlane labels
    for (const lane of model.lanes) {
      const id = `emd.${lane.id}`;
      objects.push(
        lucidProcessBlock(id, lane.x, lane.y, lane.w, 42, "#f8fafcff", "#cbd5e1ff", lane.name, {
          z: z++,
          bold: true,
          align: "center",
          valign: "middle",
          fontSize: 15,
        })
      );
      copiedIds.push(id);
    }

    // Cards
    for (const c of model.cards) {
      const safeId = `emd.card.${c.id.replace(/[^A-Za-z0-9_.-]/g, "_")}`;
      const bodyStr = (c.bodyLines || []).join("\n");
      if (c.kind === "scr") {
        objects.push(lucidBrowserBlock(safeId, c.x, c.y, c.w, c.h, c.title, bodyStr, z++));
        copiedIds.push(safeId);
        cardAnchor.set(c.id, {
          topId: safeId,
          botId: safeId,
          topBox: { x: c.x, y: c.y, w: c.w, h: c.h },
          botBox: { x: c.x, y: c.y, w: c.w, h: c.h },
        });
      } else if (c.kind === "pro" && !c.hasBody) {
        objects.push(
          lucidProcessBlock(safeId, c.x, c.y, c.w, c.h, c.fill, c.stroke, c.title, {
            z: z++,
            bold: true,
            align: "center",
            valign: "middle",
            rounding: 999,
            fontSize: 16,
          })
        );
        copiedIds.push(safeId);
        cardAnchor.set(c.id, {
          topId: safeId,
          botId: safeId,
          topBox: { x: c.x, y: c.y, w: c.w, h: c.h },
          botBox: { x: c.x, y: c.y, w: c.w, h: c.h },
        });
      } else if (!c.hasBody) {
        objects.push(
          lucidProcessBlock(safeId, c.x, c.y, c.w, c.h, c.hdrFill, c.stroke, c.title, {
            z: z++,
            bold: true,
            align: "left",
            valign: "middle",
            fontSize: 16,
          })
        );
        copiedIds.push(safeId);
        cardAnchor.set(c.id, {
          topId: safeId,
          botId: safeId,
          topBox: { x: c.x, y: c.y, w: c.w, h: c.h },
          botBox: { x: c.x, y: c.y, w: c.w, h: c.h },
        });
      } else {
        const hdrId = `${safeId}.hdr`;
        const bodyId = `${safeId}.body`;
        const bodyH = Math.max(40, c.h - c.hdrH);
        objects.push(
          lucidProcessBlock(hdrId, c.x, c.y, c.w, c.hdrH, c.hdrFill, c.stroke, c.title, {
            z: z++,
            bold: true,
            align: "left",
            valign: "middle",
            fontSize: 16,
          })
        );
        objects.push(
          lucidProcessBlock(bodyId, c.x, c.y + c.hdrH, c.w, bodyH, c.fill, c.stroke, bodyStr, {
            z: z++,
            bold: false,
            align: "left",
            valign: "top",
            fontSize: 14,
          })
        );
        copiedIds.push(hdrId, bodyId);
        cardAnchor.set(c.id, {
          topId: hdrId,
          botId: bodyId,
          topBox: { x: c.x, y: c.y, w: c.w, h: c.hdrH },
          botBox: { x: c.x, y: c.y + c.hdrH, w: c.w, h: bodyH },
        });
      }
    }

    // MAP sticky notes
    for (const m of model.maps) {
      const id = `emd.${m.id}`;
      objects.push(
        lucidProcessBlock(id, m.x, m.y, m.w, m.h, "#fff6b8ff", "#ca8a04ff", m.text, {
          z: z++,
          bold: false,
          align: "left",
          valign: "middle",
          fontSize: 14,
        })
      );
      copiedIds.push(id);
    }

    // Elbow connector lines
    for (const f of model.flows) {
      const src = cardAnchor.get(f.fromId);
      const dst = cardAnchor.get(f.toId);
      if (!src || !dst) continue;
      const upFlow = dst.topBox.y < src.botBox.y;
      const sx = src.botBox.x + src.botBox.w / 2;
      const sy = upFlow ? src.topBox.y : src.botBox.y + src.botBox.h;
      const tx = dst.topBox.x + dst.topBox.w / 2;
      const ty = upFlow ? dst.botBox.y + dst.botBox.h : dst.topBox.y;
      const lineId = `emd.line.${f.id}`;
      objects.push({
        id: lineId,
        IsLine: true,
        Action: {
          Action: "CreateLine",
          Properties: {
            BG: 0,
            DisabledFeatures: [],
            Hidden: 0,
            Opacity: 100,
            Restrictions: {},
            RuleList: [],
            ZOrder: z++,
            AutoLink: false,
            AutoRoute: false,
            BezierJoints: [],
            BoundingBox: { x: 0, y: 0, w: 1, h: 1 },
            ControlPoints: {},
            DoubleLine: false,
            Endpoint1: {
              x: sx,
              y: sy,
              Style: "None",
              Block: upFlow ? src.topId : src.botId,
              Inside: false,
              AutoLink: false,
              LinkX: 0.5,
              LinkY: upFlow ? 0 : 1,
              Padding: null,
              Line: null,
              LineP: null,
              AutoAdjust: false,
            },
            Endpoint2: {
              x: tx,
              y: ty,
              Style: "Arrow",
              Block: upFlow ? dst.botId : dst.topId,
              Inside: false,
              AutoLink: false,
              LinkX: 0.5,
              LinkY: upFlow ? 1 : 0,
              Padding: null,
              Line: null,
              LineP: null,
            },
            IgnoreTheme: {},
            Inset: 0,
            Joints: [],
            LineColor: "#1f2937ff",
            LineJumps: true,
            LineStylePresetId: "ls_presetLineStyle1",
            LineWidth: 2,
            LineOffsets: [0],
            Shape: "elbow",
            Rounding: null,
            StrokeStyle: "solid",
            TextAreas: f.label
              ? { IsFullPropSettings: true, Areas: [{ Text: lucidTextSpec(f.label, false, 13) }] }
              : { IsFullPropSettings: true },
            TraitsKeySourceCache: [],
            TraitsLucidFieldToSourceCache: [],
            LineTextWrap: "wrap",
            TextAlign: "center",
          },
        },
        AdditionalData: {},
      });
      copiedIds.push(lineId);
    }

    const payload = {
      Objects: objects,
      Base: { x: model.bounds.w / 2, y: model.bounds.h / 2 },
      Page: "0_0",
      Elements: {},
      Pages: {},
      Size: { w: model.bounds.w, h: model.bounds.h },
      Plugins: ["/js/plugins/v2/flowchart.js", "/js/plugins/v2/ui2.js"],
      Document: "emd-export",
      Panel: "",
      PanelOffset: { x: 0, y: 0 },
      BCUVersion: 164,
      CopiedItemIds: copiedIds,
    };

    return `<span data-lucid-type="application/vnd.lucid.chart.objects" data-lucid-content="${escHtml(JSON.stringify(payload))}"> </span>`;
  }

  function toLucidStandardJson(model) {
    const shapes = [];
    const lines = [];

    for (const w of model.workflows) {
      shapes.push({
        id: w.id,
        type: "rectangle",
        text: w.goal,
        boundingBox: { x: w.x, y: w.y, w: w.w, h: w.h },
        style: {
          fill: { type: "color", color: "#eff6ff" },
          stroke: { color: "#2563eb", width: 2, style: "solid" },
        },
      });
    }

    for (const lane of model.lanes) {
      shapes.push({
        id: lane.id,
        type: "rectangle",
        text: lane.name,
        boundingBox: { x: lane.x, y: lane.y, w: lane.w, h: 42 },
        style: {
          fill: { type: "color", color: "#f8fafc" },
          stroke: { color: "#cbd5e1", width: 1, style: "solid" },
        },
      });
    }

    for (const c of model.cards) {
      const bodyStr = (c.bodyLines || []).join("\n");
      shapes.push({
        id: c.id,
        type: c.kind === "pro" && !c.hasBody ? "oval" : "rectangle",
        text: bodyStr ? `${c.title}\n---\n${bodyStr}` : c.title,
        boundingBox: { x: c.x, y: c.y, w: c.w, h: c.h },
        style: {
          fill: { type: "color", color: c.fill },
          stroke: { color: c.stroke, width: 2, style: "solid" },
        },
      });
    }

    for (const m of model.maps) {
      shapes.push({
        id: m.id,
        type: "rectangle",
        text: m.text,
        boundingBox: { x: m.x, y: m.y, w: m.w, h: m.h },
        style: {
          fill: { type: "color", color: "#fff6b8" },
          stroke: { color: "#ca8a04", width: 1, style: "solid" },
        },
      });
    }

    const cardMap = new Map(model.cards.map((c) => [c.id, c]));
    for (const f of model.flows) {
      const src = cardMap.get(f.fromId);
      const dst = cardMap.get(f.toId);
      if (!src || !dst) continue;
      const upFlow = dst.y < src.y;
      const line = {
        id: f.id,
        endpoint1: { shapeId: src.id, connection: upFlow ? "top" : "bottom" },
        endpoint2: { shapeId: dst.id, connection: upFlow ? "bottom" : "top" },
        style: {
          stroke: { color: "#1f2937", width: 2 },
          lineStyle: "orthogonal",
          endArrow: "triangle",
        },
      };
      if (f.label) {
        line.text = [{ text: f.label, position: 0.5, side: "middle" }];
      }
      lines.push(line);
    }

    return JSON.stringify(
      {
        title: model.title,
        version: 1,
        pages: [
          {
            id: "page_1",
            title: model.title,
            settings: { size: { type: "letter", format: "landscape" } },
            shapes,
            lines,
          },
        ],
      },
      null,
      2
    );
  }

  function toLucidZip(model) {
    return buildZip([{ name: "document.json", data: toLucidStandardJson(model) }]);
  }

  function toDrawioXml(model) {
    const cells = [];
    let nextId = 2;
    const idOf = new Map();

    for (const w of model.workflows) {
      const cid = `w${nextId++}`;
      cells.push(
        `        <mxCell id="${cid}" value="${escXml(w.goal)}" style="rounded=1;whiteSpace=wrap;html=1;fillColor=#eff6ff;strokeColor=#2563eb;fontStyle=1;fontColor=#1d4ed8;" vertex="1" parent="1">\n          <mxGeometry x="${w.x}" y="${w.y}" width="${w.w}" height="${w.h}" as="geometry"/>\n        </mxCell>`
      );
    }

    for (const lane of model.lanes) {
      const cid = `l${nextId++}`;
      cells.push(
        `        <mxCell id="${cid}" value="${escXml(lane.name)}" style="rounded=1;whiteSpace=wrap;html=1;fillColor=#f8fafc;strokeColor=#cbd5e1;fontStyle=1;fontColor=#1f2937;" vertex="1" parent="1">\n          <mxGeometry x="${lane.x}" y="${lane.y}" width="${lane.w}" height="40" as="geometry"/>\n        </mxCell>`
      );
    }

    for (const c of model.cards) {
      const cid = `c${nextId++}`;
      idOf.set(c.id, cid);
      const bodyStr = (c.bodyLines || []).map(escHtml).join("<br/>");
      const label = bodyStr ? `<b>${escHtml(c.title)}</b><hr/>${bodyStr}` : `<b>${escHtml(c.title)}</b>`;
      const shapeStyle = c.kind === "pro" && !c.hasBody ? "ellipse;" : "rounded=1;";
      cells.push(
        `        <mxCell id="${cid}" value="${escXml(label)}" style="${shapeStyle}whiteSpace=wrap;html=1;align=left;verticalAlign=top;spacing=6;fillColor=${c.fill};strokeColor=${c.stroke};fontColor=#111827;" vertex="1" parent="1">\n          <mxGeometry x="${c.x}" y="${c.y}" width="${c.w}" height="${c.h}" as="geometry"/>\n        </mxCell>`
      );
    }

    for (const m of model.maps) {
      const cid = `m${nextId++}`;
      cells.push(
        `        <mxCell id="${cid}" value="${escXml(m.text)}" style="rounded=1;whiteSpace=wrap;html=1;fillColor=#fff6b8;strokeColor=#ca8a04;fontColor=#111827;" vertex="1" parent="1">\n          <mxGeometry x="${m.x}" y="${m.y}" width="${m.w}" height="${m.h}" as="geometry"/>\n        </mxCell>`
      );
    }

    for (const f of model.flows) {
      const src = idOf.get(f.fromId);
      const dst = idOf.get(f.toId);
      if (!src || !dst) continue;
      const eid = `e${nextId++}`;
      cells.push(
        `        <mxCell id="${eid}" value="${escXml(f.label)}" style="edgeStyle=orthogonalEdgeStyle;rounded=0;orthogonalLoop=1;jettySize=auto;html=1;strokeColor=#1f2937;endArrow=classic;" edge="1" parent="1" source="${src}" target="${dst}">\n          <mxGeometry relative="1" as="geometry"/>\n        </mxCell>`
      );
    }

    return [
      `<mxfile host="app.diagrams.net" modified="2026-12-08T00:00:00.000Z" agent="event-model-diagram-maker" version="24.0.0">`,
      `  <diagram name="${escXml(model.title)}" id="emd-page-1">`,
      `    <mxGraphModel dx="1400" dy="900" grid="1" gridSize="10" guides="1" tooltips="1" connect="1" arrows="1" fold="1" page="0" pageScale="1" math="0" shadow="0">`,
      `      <root>`,
      `        <mxCell id="0"/>`,
      `        <mxCell id="1" parent="0"/>`,
      ...cells,
      `      </root>`,
      `    </mxGraphModel>`,
      `  </diagram>`,
      `</mxfile>`,
    ].join("\n");
  }

  function toExcalidrawClipboardJson(model) {
    const elements = [];
    const cardMap = new Map(model.cards.map((c) => [c.id, c]));
    let seed = 100;

    function pushBox(id, x, y, w, h, bg, stroke, label, opts) {
      const o = opts || {};
      const tid = `${id}-txt`;
      elements.push({
        id,
        type: o.ellipse ? "ellipse" : "rectangle",
        x,
        y,
        width: w,
        height: h,
        angle: 0,
        strokeColor: stroke,
        backgroundColor: bg,
        fillStyle: "solid",
        strokeWidth: 2,
        strokeStyle: "solid",
        roughness: 0,
        opacity: 100,
        groupIds: [],
        roundness: { type: 3 },
        seed: seed++,
        version: 1,
        isDeleted: false,
        boundElements: [{ id: tid, type: "text" }],
      });
      elements.push({
        id: tid,
        type: "text",
        x: x + 8,
        y: y + 8,
        width: Math.max(40, w - 16),
        height: Math.max(20, h - 16),
        angle: 0,
        strokeColor: "#111827",
        backgroundColor: "transparent",
        fillStyle: "solid",
        strokeWidth: 1,
        roughness: 0,
        opacity: 100,
        text: label,
        fontSize: o.fontSize || 13,
        fontFamily: 2,
        textAlign: o.align || "left",
        verticalAlign: o.valign || "top",
        containerId: id,
        originalText: label,
        lineHeight: 1.25,
        seed: seed++,
        version: 1,
        isDeleted: false,
      });
    }

    for (const w of model.workflows) {
      pushBox(w.id, w.x, w.y, w.w, w.h, "#eff6ff", "#2563eb", w.goal, { valign: "middle" });
    }
    for (const l of model.lanes) {
      pushBox(l.id, l.x, l.y, l.w, 40, "#f8fafc", "#cbd5e1", l.name, { align: "center", valign: "middle" });
    }
    for (const c of model.cards) {
      const txt = c.bodyLines && c.bodyLines.length ? `${c.title}\n${c.bodyLines.join("\n")}` : c.title;
      pushBox(c.id, c.x, c.y, c.w, c.h, c.fill, c.stroke, txt, {
        ellipse: c.kind === "pro" && !c.hasBody,
        valign: c.hasBody ? "top" : "middle",
      });
    }
    for (const m of model.maps) {
      pushBox(m.id, m.x, m.y, m.w, m.h, "#fff6b8", "#ca8a04", m.text, { fontSize: 12, valign: "middle" });
    }

    for (const f of model.flows) {
      const src = cardMap.get(f.fromId);
      const dst = cardMap.get(f.toId);
      if (!src || !dst) continue;
      const upFlow = dst.y < src.y;
      const sx = src.x + src.w / 2;
      const sy = upFlow ? src.y : src.y + src.h;
      const tx = dst.x + dst.w / 2;
      const ty = upFlow ? dst.y + dst.h : dst.y;
      const dx = tx - sx;
      const dy = ty - sy;
      elements.push({
        id: f.id,
        type: "arrow",
        x: sx,
        y: sy,
        width: Math.abs(dx) || 1,
        height: Math.abs(dy) || 1,
        angle: 0,
        strokeColor: "#1f2937",
        backgroundColor: "transparent",
        fillStyle: "solid",
        strokeWidth: 2,
        strokeStyle: "solid",
        roughness: 0,
        opacity: 100,
        points: [
          [0, 0],
          [0, Math.round(dy / 2)],
          [Math.round(dx), Math.round(dy / 2)],
          [Math.round(dx), Math.round(dy)],
        ],
        startArrowhead: null,
        endArrowhead: "arrow",
        startBinding: { elementId: src.id, focus: 0, gap: 4 },
        endBinding: { elementId: dst.id, focus: 0, gap: 4 },
        seed: seed++,
        version: 1,
        isDeleted: false,
      });
    }

    return JSON.stringify({ type: "excalidraw/clipboard", elements, files: {} });
  }

  function toExcalidrawFileJson(model) {
    const clip = JSON.parse(toExcalidrawClipboardJson(model));
    return JSON.stringify(
      {
        type: "excalidraw",
        version: 2,
        source: "event-model-diagram-maker",
        elements: clip.elements,
        appState: { viewBackgroundColor: "#ffffff" },
        files: {},
      },
      null,
      2
    );
  }

  function toMiroGridRows(model) {
    const rows = [];
    const header = ["Lane / Slice", ...model.slices.map((s) => `SLC ${s.slc}`)];
    rows.push(header);

    const wflRow = ["WFL"];
    for (const s of model.slices) {
      const w = model.workflows.find((wf) => wf.start === s.slc);
      wflRow.push(w ? w.goal : "");
    }
    rows.push(wflRow);

    for (const lane of model.lanes) {
      const row = [lane.name];
      for (const s of model.slices) {
        const matches = model.cards.filter(
          (c) =>
            c.slc === s.slc &&
            c.band === lane.band &&
            (lane.band === "mba" || c.lane === lane.lane || !c.lane)
        );
        row.push(
          matches
            .map((c) => {
              const prefix = c.kind.toUpperCase();
              const body = c.bodyLines && c.bodyLines.length ? "\n" + c.bodyLines.join("; ") : "";
              return `${prefix}: ${c.title}${body}`;
            })
            .join("\n---\n")
        );
      }
      rows.push(row);
    }
    return rows;
  }

  function toMiroTsv(model) {
    const rows = toMiroGridRows(model);
    return rows
      .map((r) => r.map((cell) => String(cell || "").replace(/\t/g, " ").replace(/\r?\n/g, " · ")).join("\t"))
      .join("\n");
  }

  function toMiroClipboardHtml(model) {
    const rows = toMiroGridRows(model);
    const trs = rows
      .map((r, ri) => {
        const tag = ri === 0 ? "th" : "td";
        return (
          "<tr>" +
          r.map((cell) => `<${tag}>${escHtml(cell).replace(/\n/g, "<br>")}</${tag}>`).join("") +
          "</tr>"
        );
      })
      .join("");
    return `<table><tbody>${trs}</tbody></table>`;
  }

  function toMiroCsv(model) {
    const out = [["Slice", "Band", "Lane", "Type", "Title", "Fields"]];
    for (const c of model.cards) {
      out.push([
        String(c.slc),
        c.band.toUpperCase(),
        c.lane || "",
        c.kind.toUpperCase(),
        c.title,
        (c.bodyLines || []).join(" | "),
      ]);
    }
    return out.map((r) => r.map(csvCell).join(",")).join("\n");
  }

  function toMermaid(model) {
    const lines = [
      "flowchart LR",
      "  classDef scr fill:#ffffff,stroke:#475569,color:#111827,stroke-width:2px;",
      "  classDef com fill:#c5e8f8,stroke:#1f76a8,color:#0c4a6e,stroke-width:2px;",
      "  classDef rmo fill:#d8f3df,stroke:#2b7a4b,color:#14532d,stroke-width:2px;",
      "  classDef evt fill:#ffe0c2,stroke:#b85d19,color:#7c2d12,stroke-width:2px;",
      "  classDef err fill:#f8d0d0,stroke:#b91c1c,color:#7f1d1d,stroke-width:2px;",
      "  classDef pro fill:#ececec,stroke:#525252,color:#111827,stroke-width:2px;",
    ];
    const mmdId = new Map();
    model.cards.forEach((c, idx) => {
      mmdId.set(c.id, `N${idx + 1}`);
    });

    const usedCards = new Set();
    const renderNode = (c) => {
      const nid = mmdId.get(c.id);
      const lbl = `${c.kind.toUpperCase()}: ${c.title}`.replace(/"/g, "'");
      if (c.kind === "pro") return `    ${nid}(("${lbl}")):::pro`;
      return `    ${nid}["${lbl}"]:::${c.kind}`;
    };

    model.workflows.forEach((w, wi) => {
      lines.push(`  subgraph WFL${wi + 1}["${w.goal.replace(/"/g, "'")}"]`);
      lines.push("    direction TB");
      model.cards
        .filter((c) => c.slc >= w.start && c.slc <= w.end)
        .forEach((c) => {
          usedCards.add(c.id);
          lines.push(renderNode(c));
        });
      lines.push("  end");
    });

    model.cards
      .filter((c) => !usedCards.has(c.id))
      .forEach((c) => {
        lines.push("  " + renderNode(c).trim());
      });

    for (const f of model.flows) {
      const s = mmdId.get(f.fromId);
      const t = mmdId.get(f.toId);
      if (!s || !t) continue;
      if (f.label) {
        lines.push(`  ${s} -->|"${f.label.replace(/"/g, "'")}"| ${t}`);
      } else {
        lines.push(`  ${s} --> ${t}`);
      }
    }
    return lines.join("\n");
  }

  function toSvg(model) {
    const W = Math.max(640, model.bounds.w);
    const H = Math.max(360, model.bounds.h);
    const cardMap = new Map(model.cards.map((c) => [c.id, c]));
    const parts = [
      `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" style="font-family:system-ui,-apple-system,sans-serif;background:#ffffff">`,
      `  <defs>`,
      `    <marker id="emd-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">`,
      `      <path d="M 0 1.5 L 10 5 L 0 8.5 z" fill="#1f2937"/>`,
      `    </marker>`,
      `    <marker id="emd-wfl-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto">`,
      `      <path d="M 0 1 L 10 5 L 0 9 z" fill="#2563eb"/>`,
      `    </marker>`,
      `  </defs>`,
      `  <rect width="${W}" height="${H}" fill="#ffffff"/>`,
    ];

    // Swimlane subtle bands & labels
    for (const lane of model.lanes) {
      parts.push(
        `  <rect x="${lane.rowX}" y="${lane.y}" width="${lane.rowW}" height="${lane.h}" rx="6" fill="#f8fafc" stroke="#e2e8f0" stroke-width="1"/>`
      );
      parts.push(
        `  <rect x="${lane.x}" y="${lane.y}" width="${lane.w}" height="38" rx="6" fill="#ffffff" stroke="#cbd5e1" stroke-width="1"/>`
      );
      parts.push(
        `  <text x="${lane.x + lane.w / 2}" y="${lane.y + 23}" text-anchor="middle" font-size="12" font-weight="600" fill="#1e293b">${escXml(lane.name)}</text>`
      );
    }

    // Workflow arrows
    for (const w of model.workflows) {
      parts.push(
        `  <text x="${w.x + 2}" y="${w.y + 16}" font-size="13" font-weight="700" fill="#111827">${escXml(w.goal)}</text>`
      );
      parts.push(
        `  <line x1="${w.x}" y1="${w.y + 30}" x2="${w.x + w.w}" y2="${w.y + 30}" stroke="#2563eb" stroke-width="3" marker-end="url(#emd-wfl-arrow)"/>`
      );
    }

    // Flows behind cards
    for (const f of model.flows) {
      const src = cardMap.get(f.fromId);
      const dst = cardMap.get(f.toId);
      if (!src || !dst) continue;
      let d;
      if (dst.kind === "pro" && dst.hasBody) {
        const sx = Math.round(src.x + src.w / 2);
        const sy = src.y;
        const tx = Math.round(dst.x + dst.w / 2 - 21);
        const ty = dst.y + dst.h + 30;
        d = `M ${sx} ${sy} L ${sx} ${ty} L ${tx} ${ty}`;
      } else if (src.kind === "pro" && src.hasBody) {
        const sx = Math.round(src.x + src.w / 2 + 21);
        const sy = src.y + src.h + 30;
        const tx = Math.round(dst.x + dst.w / 2);
        const ty = dst.y;
        d = `M ${sx} ${sy} L ${tx} ${sy} L ${tx} ${ty}`;
      } else {
        const upFlow = dst.y < src.y;
        const sx = Math.round(src.x + src.w / 2);
        const sy = upFlow ? src.y : src.y + src.h;
        const tx = Math.round(dst.x + dst.w / 2);
        const ty = upFlow ? dst.y + dst.h : dst.y;
        const midY = Math.round((sy + ty) / 2);
        d =
          sx === tx
            ? `M ${sx} ${sy} L ${tx} ${ty}`
            : `M ${sx} ${sy} L ${sx} ${midY} L ${tx} ${midY} L ${tx} ${ty}`;
      }
      parts.push(
        `  <path d="${d}" fill="none" stroke="#1f2937" stroke-width="1.6" marker-end="url(#emd-arrow)"/>`
      );
    }

    // Cards
    for (const c of model.cards) {
      if (c.kind === "pro" && !c.hasBody) {
        const cx = c.x + c.w / 2;
        const cy = c.y + c.h / 2 + 10;
        const gx = Math.round(cx - 24);
        const gy = Math.round(cy - 24);
        parts.push(
          `  <text x="${cx}" y="${c.y + 14}" text-anchor="middle" font-size="12.5" font-weight="700" fill="#111827">${escXml(c.title)}</text>`
        );
        parts.push(
          `  <g transform="translate(${gx},${gy})"><path fill="#334155" fill-rule="evenodd" d="M39.10 20.51 L44.74 20.71 L44.74 27.29 L39.10 27.49 L37.14 32.21 L40.99 36.34 L36.34 40.99 L32.21 37.14 L27.49 39.10 L27.29 44.74 L20.71 44.74 L20.51 39.10 L15.79 37.14 L11.66 40.99 L7.01 36.34 L10.86 32.21 L8.90 27.49 L3.26 27.29 L3.26 20.71 L8.90 20.51 L10.86 15.79 L7.01 11.66 L11.66 7.01 L15.79 10.86 L20.51 8.90 L20.71 3.26 L27.29 3.26 L27.49 8.90 L32.21 10.86 L36.34 7.01 L40.99 11.66 L37.14 15.79 Z M24 17 A7 7 0 1 0 24 31 A7 7 0 1 0 24 17 Z"/><line x1="24" y1="2" x2="24" y2="46" stroke="#ffffff" stroke-opacity="0.45" stroke-width="1"/></g>`
        );
        continue;
      }
      parts.push(
        `  <rect x="${c.x}" y="${c.y}" width="${c.w}" height="${c.h}" rx="6" fill="${c.fill}" stroke="${c.stroke}" stroke-width="1.5"/>`
      );
      if (c.hasBody) {
        parts.push(
          `  <rect x="${c.x}" y="${c.y}" width="${c.w}" height="${c.hdrH}" rx="6" fill="${c.hdrFill}" stroke="${c.stroke}" stroke-width="1.5"/>`
        );
      }
      parts.push(
        `  <text x="${c.x + 10}" y="${c.y + 24}" font-size="12.5" font-weight="700" fill="#111827">${escXml(c.title)}</text>`
      );
      (c.bodyLines || []).forEach((line, li) => {
        const ly = c.y + c.hdrH + 18 + li * 18;
        parts.push(
          `  <text x="${c.x + 10}" y="${ly}" font-size="11.5" fill="#1f2937">${escXml(line)}</text>`
        );
      });
      if (c.kind === "pro" && c.hasBody) {
        const cx = Math.round(c.x + c.w / 2);
        const gx = Math.round(cx - 24);
        const gy = Math.round(c.y + c.h + 6);
        parts.push(
          `  <g transform="translate(${gx},${gy})"><path fill="#334155" fill-rule="evenodd" d="M39.10 20.51 L44.74 20.71 L44.74 27.29 L39.10 27.49 L37.14 32.21 L40.99 36.34 L36.34 40.99 L32.21 37.14 L27.49 39.10 L27.29 44.74 L20.71 44.74 L20.51 39.10 L15.79 37.14 L11.66 40.99 L7.01 36.34 L10.86 32.21 L8.90 27.49 L3.26 27.29 L3.26 20.71 L8.90 20.51 L10.86 15.79 L7.01 11.66 L11.66 7.01 L15.79 10.86 L20.51 8.90 L20.71 3.26 L27.29 3.26 L27.49 8.90 L32.21 10.86 L36.34 7.01 L40.99 11.66 L37.14 15.79 Z M24 17 A7 7 0 1 0 24 31 A7 7 0 1 0 24 17 Z"/><line x1="24" y1="2" x2="24" y2="46" stroke="#ffffff" stroke-opacity="0.45" stroke-width="1"/></g>`
        );
      }
    }

    // MAP sticky notes
    for (const m of model.maps) {
      parts.push(
        `  <rect x="${m.x}" y="${m.y}" width="${m.w}" height="${m.h}" rx="4" fill="#fff6b8" stroke="#ca8a04" stroke-width="1.2"/>`
      );
      parts.push(
        `  <text x="${m.x + 8}" y="${m.y + 20}" font-size="11" fill="#713f12">${escXml(m.text)}</text>`
      );
    }

    parts.push("</svg>");
    return parts.join("\n");
  }

  // ---- Google Drawings / Slides (.pptx) OOXML Vector Exporter ----
  function srgbHex(hex) {
    const h = String(hex || "").trim().replace(/^#/, "");
    return h.length >= 6 ? h.slice(0, 6).toUpperCase() : "FFFFFF";
  }

  function cleanStr(s) {
    return String(s || "").replace(/\s+/g, " ").trim();
  }

  function dataClassColors(dc, defFill, defStroke) {
    const cls = String(dc || "");
    if (cls.includes("com-data")) return ["DCEEFF", "2563EB"];
    if (cls.includes("rmo-data")) return ["DCFCE7", "16A34A"];
    return [srgbHex(defFill), srgbHex(defStroke)];
  }

  function wireCellStr(cell) {
    if (cell == null) return "";
    if (typeof cell === "string") return cleanStr(cell);
    if (typeof cell === "object") {
      if (cell.value != null && String(cell.value)) return cleanStr(cell.value);
      if (cell.text != null && String(cell.text)) return cleanStr(cell.text);
      if (cell.content) return wireCellStr(cell.content);
    }
    return "";
  }

  function wireCellClass(cell) {
    if (!cell || typeof cell !== "object") return "";
    if (cell.dataClass) return cell.dataClass;
    if (cell.content) return wireCellClass(cell.content);
    return "";
  }

  function pptxPalette(kind) {
    const p = {
      scr: { fill: "FFFFFF", hdrFill: "E9EDF3", stroke: "475569" },
      pro: { fill: "ECECEC", hdrFill: "DCDCDC", stroke: "525252" },
      com: { fill: "C5E8F8", hdrFill: "7EBFE0", stroke: "1F76A8" },
      rmo: { fill: "D8F3DF", hdrFill: "8DCEA4", stroke: "2B7A4B" },
      evt: { fill: "FFE0C2", hdrFill: "F0B07A", stroke: "B85D19" },
      err: { fill: "F8D0D0", hdrFill: "E8A0A0", stroke: "B91C1C" },
    };
    return p[kind] || p.scr;
  }

  function wireHeightEst(node) {
    if (!node || typeof node !== "object") return 22;
    const k = node.kind || node.type || "";
    switch (k) {
      case "heading": return 22;
      case "label":
      case "span":
      case "radio":
      case "check": return 20;
      case "text":
      case "date":
      case "input":
      case "dropdown": return 26;
      case "button": return 24;
      case "table": {
        const hdrs = Array.isArray(node.headers) ? node.headers.length : 0;
        const rows = Array.isArray(node.rows) ? node.rows.length : 0;
        return (hdrs ? 20 : 0) + rows * 20 + 6;
      }
      case "col":
        return (node.children || []).reduce((s, c, i, a) => s + wireHeightEst(c) + (i + 1 < a.length ? 4 : 0), 0);
      case "row":
        return (node.children || []).reduce((m, c) => Math.max(m, wireHeightEst(c)), 22);
      case "area":
      case "group": {
        const leg = cleanStr(node.legend || node.title);
        return (leg ? 20 : 6) + (node.children || []).reduce((s, c, i, a) => s + wireHeightEst(c) + (i + 1 < a.length ? 4 : 0), 0) + 6;
      }
      default: return 22;
    }
  }

  function toPptxWithMeta(model) {
    const EMU_PER_PX = 9525;
    const MAX_SLIDE_EMU = 45720000;
    const widthPx = Math.max(640, Math.round((model.bounds && model.bounds.w) || 640));
    const heightPx = Math.max(360, Math.round((model.bounds && model.bounds.h) || 360));
    const rawW = widthPx * EMU_PER_PX;
    const rawH = heightPx * EMU_PER_PX;
    const scale = Math.min(1, MAX_SLIDE_EMU / rawW, MAX_SLIDE_EMU / rawH);
    const slideCx = Math.max(1, Math.round(rawW * scale));
    const slideCy = Math.max(1, Math.round(rawH * scale));

    const emu = (px) => Math.max(0, Math.round(px * EMU_PER_PX * scale));
    const pt = (v) => Math.max(150, Math.round(v * scale));
    const strokeEmu = (pxW) => Math.max(6350, Math.round(pxW * EMU_PER_PX * scale));

    let nextId = 2;
    const allocId = () => nextId++;
    const chunks = [];

    const xfrmXml = (x, y, w, h, flipH, flipV) =>
      `<a:xfrm${flipH ? ' flipH="1"' : ""}${flipV ? ' flipV="1"' : ""}><a:off x="${emu(x)}" y="${emu(y)}"/><a:ext cx="${emu(w)}" cy="${emu(h)}"/></a:xfrm>`;

    function pushRectShape(prst, name, x, y, w, h, fillHex, strokeHex, strokePx, paragraphs, vAnchor, pad) {
      const id = allocId();
      const avLst = prst === "roundRect" ? '<a:avLst><a:gd name="adj" fmla="val 6000"/></a:avLst>' : "<a:avLst/>";
      const fillXml = fillHex ? `<a:solidFill><a:srgbClr val="${srgbHex(fillHex)}"/></a:solidFill>` : "<a:noFill/>";
      const lnXml =
        strokeHex && strokePx > 0
          ? `<a:ln w="${strokeEmu(strokePx)}"><a:solidFill><a:srgbClr val="${srgbHex(strokeHex)}"/></a:solidFill></a:ln>`
          : "<a:ln><a:noFill/></a:ln>";
      const hIns = emu(pad ? pad[0] : 0);
      const vIns = emu(pad ? pad[1] : 0);
      let pXml = '<a:p><a:endParaRPr lang="en-US"/></a:p>';
      if (paragraphs && paragraphs.length) {
        pXml = paragraphs
          .map(
            ([txt, bold, colHex, sz, algn]) =>
              `<a:p><a:pPr algn="${algn || "l"}"/><a:r><a:rPr lang="en-US" sz="${pt(sz || 950)}"${bold ? ' b="1"' : ""}><a:solidFill><a:srgbClr val="${srgbHex(colHex)}"/></a:solidFill><a:latin typeface="Arial"/><a:cs typeface="Arial"/></a:rPr><a:t>${escXml(txt)}</a:t></a:r></a:p>`
          )
          .join("");
      }
      chunks.push(
        `<p:sp><p:nvSpPr><p:cNvPr id="${id}" name="${escXml(name)}"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr>${xfrmXml(x, y, Math.max(2, w), Math.max(2, h))}<a:prstGeom prst="${prst}">${avLst}</a:prstGeom>${fillXml}${lnXml}</p:spPr><p:txBody><a:bodyPr wrap="square" lIns="${hIns}" tIns="${vIns}" rIns="${hIns}" bIns="${vIns}" anchor="${vAnchor || "t"}"><a:noAutofit/></a:bodyPr><a:lstStyle/>${pXml}</p:txBody></p:sp>`
      );
    }

    function pushConnector(name, x1, y1, x2, y2, strokeHex, strokePx, arrowEnd) {
      const id = allocId();
      const x = Math.min(x1, x2);
      const y = Math.min(y1, y2);
      const cx = Math.abs(x2 - x1);
      const cy = Math.abs(y2 - y1);
      const tail = arrowEnd ? '<a:tailEnd type="triangle" w="med" len="med"/>' : "";
      chunks.push(
        `<p:cxnSp><p:nvCxnSpPr><p:cNvPr id="${id}" name="${escXml(name)}"/><p:cNvCxnSpPr/><p:nvPr/></p:nvCxnSpPr><p:spPr>${xfrmXml(x, y, cx, cy, x2 < x1, y2 < y1)}<a:prstGeom prst="straightConnector1"><a:avLst/></a:prstGeom><a:ln w="${strokeEmu(strokePx)}"><a:solidFill><a:srgbClr val="${srgbHex(strokeHex)}"/></a:solidFill>${tail}</a:ln></p:spPr></p:cxnSp>`
      );
    }

    function beginGroup(name, x, y, w, h) {
      const id = allocId();
      const ex = emu(x);
      const ey = emu(y);
      const ew = emu(Math.max(2, w));
      const eh = emu(Math.max(2, h));
      chunks.push(
        `<p:grpSp><p:nvGrpSpPr><p:cNvPr id="${id}" name="${escXml(name)}"/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr><a:xfrm><a:off x="${ex}" y="${ey}"/><a:ext cx="${ew}" cy="${eh}"/><a:chOff x="${ex}" y="${ey}"/><a:chExt cx="${ew}" cy="${eh}"/></a:xfrm></p:grpSpPr>`
      );
    }

    function endGroup() {
      chunks.push("</p:grpSp>");
    }

    function pushGear(cxPx, cyPx) {
      const size = 44;
      const gx = cxPx - size / 2;
      const gy = cyPx - size / 2;
      const verts = [
        [39100, 20510], [44740, 20710], [44740, 27290], [39100, 27490],
        [37140, 32210], [40990, 36340], [36340, 40990], [32210, 37140],
        [27490, 39100], [27290, 44740], [20710, 44740], [20510, 39100],
        [15790, 37140], [11660, 40990], [7010, 36340], [10860, 32210],
        [8900, 27490], [3260, 27290], [3260, 20710], [8900, 20510],
        [10860, 15790], [7010, 11660], [11660, 7010], [15790, 10860],
        [20510, 8900], [20710, 3260], [27290, 3260], [27490, 8900],
        [32210, 10860], [36340, 7010], [40990, 11660], [37140, 15790],
      ];
      const pathCmds =
        `<a:moveTo><a:pt x="${verts[0][0]}" y="${verts[0][1]}"/></a:moveTo>` +
        verts.slice(1).map(([px, py]) => `<a:lnTo><a:pt x="${px}" y="${py}"/></a:lnTo>`).join("") +
        "<a:close/>";
      const id = allocId();
      chunks.push(
        `<p:sp><p:nvSpPr><p:cNvPr id="${id}" name="PRO Gear"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr>${xfrmXml(gx, gy, size, size)}<a:custGeom><a:avLst/><a:gdLst/><a:ahLst/><a:cxnLst/><a:rect l="0" t="0" r="r" b="b"/><a:pathLst><a:path w="48000" h="48000">${pathCmds}</a:path></a:pathLst></a:custGeom><a:solidFill><a:srgbClr val="334155"/></a:solidFill><a:ln w="6350"><a:solidFill><a:srgbClr val="1E293B"/></a:solidFill></a:ln></p:spPr></p:sp>`
      );
      const hole = 13;
      pushRectShape("ellipse", "PRO Gear Hub", cxPx - hole / 2, cyPx - hole / 2, hole, hole, "FFFFFF", "334155", 1.0, [], "ctr", [0, 0]);
      pushConnector("PRO Seam", cxPx, gy + 2, cxPx, gy + size - 2, "FFFFFF", 1.0, false);
    }

    function pushTableGrid(prefix, x, y, w, headers, rows, hdrFill, stroke) {
      const cols = Math.max(1, headers.length, rows.reduce((m, r) => Math.max(m, r.length), 0));
      const colW = w / cols;
      let cy = y;
      if (headers.length) {
        headers.forEach((ht, ci) => {
          pushRectShape("rect", `${prefix} hdr ${ci}`, x + ci * colW, cy, colW, 20, hdrFill, stroke, 0.75, [[ht, true, "111827", 900, "l"]], "ctr", [4, 1]);
        });
        cy += 20;
      }
      rows.forEach((row, ri) => {
        for (let ci = 0; ci < cols; ci++) {
          const cell = row[ci] || { txt: "", dc: "" };
          const [cf, cs] = dataClassColors(cell.dc, "FFFFFF", stroke);
          pushRectShape("rect", `${prefix} r${ri}c${ci}`, x + ci * colW, cy, colW, 20, cf, cs, 0.75, [[cell.txt, false, "1F2937", 900, "l"]], "ctr", [4, 1]);
        }
        cy += 20;
      });
      return cy;
    }

    function pushWireNode(node, x, y, w, cardTitle) {
      if (!node || typeof node !== "object") return y;
      const k = node.kind || node.type || "";
      switch (k) {
        case "heading": {
          const t = cleanStr(node.text);
          if (!t) return y;
          pushRectShape("rect", `${cardTitle} Heading`, x, y, w, 22, null, null, 0, [[t, true, "0F172A", 1050, "l"]], "ctr", [2, 1]);
          return y + 22;
        }
        case "label":
        case "span": {
          const c = cleanStr(node.caption);
          const t = cleanStr(node.text);
          const line = c && t ? `${c}: ${t}` : c || t;
          if (!line) return y;
          const hasCls = /com-data|rmo-data/.test(node.dataClass || "");
          const [fill, stroke] = dataClassColors(node.dataClass, "FFFFFF", "CBD5E1");
          pushRectShape(hasCls ? "roundRect" : "rect", `${cardTitle} Label`, x, y, w, 20, hasCls ? fill : null, hasCls ? stroke : null, 0.75, [[line, false, "1E293B", 950, "l"]], "ctr", [4, 1]);
          return y + 20;
        }
        case "radio":
        case "check": {
          const mark = node.checked ? "[x]" : "[ ]";
          const txt = cleanStr(wireCellStr(node.label) || node.value || "");
          const full = txt ? `${mark} ${txt}` : mark;
          const hasCls = /com-data|rmo-data/.test(node.dataClass || "");
          const [fill, stroke] = dataClassColors(node.dataClass, "FFFFFF", "CBD5E1");
          pushRectShape("roundRect", `${cardTitle} Radio`, x, y, w, 20, hasCls ? fill : null, hasCls ? stroke : null, 0.75, [[full, false, "1E293B", 950, "l"]], "ctr", [4, 1]);
          return y + 20;
        }
        case "text":
        case "date":
        case "input": {
          const lbl = cleanStr(node.caption || node.label || node.dataProp || node.prop || "input");
          const val = cleanStr(node.value);
          const txt = val ? `${lbl}: ${val}` : lbl;
          const [fill, stroke] = dataClassColors(node.dataClass, "FFFFFF", "94A3B8");
          pushRectShape("roundRect", `${cardTitle} Input`, x, y, w, 24, fill, stroke, 1.0, [[txt, false, "0F172A", 950, "l"]], "ctr", [6, 2]);
          return y + 26;
        }
        case "dropdown": {
          const lbl = cleanStr(node.caption || node.dataProp || "select");
          const sel = cleanStr(node.selected);
          const txt = sel ? `${lbl}: ${sel} v` : `${lbl} v`;
          const [fill, stroke] = dataClassColors(node.dataClass, "FFFFFF", "94A3B8");
          pushRectShape("roundRect", `${cardTitle} Select`, x, y, w, 24, fill, stroke, 1.0, [[txt, false, "0F172A", 950, "l"]], "ctr", [6, 2]);
          return y + 26;
        }
        case "button": {
          const lbl = cleanStr(node.text || node.label);
          if (!lbl) return y;
          const [fill, stroke] = dataClassColors(node.dataClass, "E2E8F0", "475569");
          const bw = Math.min(w, Math.max(64, lbl.length * 8 + 24));
          pushRectShape("roundRect", `${cardTitle} Button`, x, y, bw, 22, fill, stroke, 1.0, [[lbl, true, "0F172A", 950, "ctr"]], "ctr", [4, 1]);
          return y + 24;
        }
        case "table": {
          const hdrs = (node.headers || []).map(wireCellStr);
          const rows = (node.rows || []).map((r) => (r || []).map((c) => ({ txt: wireCellStr(c), dc: wireCellClass(c) })));
          return pushTableGrid(`${cardTitle} WireTable`, x, y, w, hdrs, rows, "E2E8F0", "94A3B8") + 4;
        }
        case "col": {
          let cy = y;
          (node.children || []).forEach((ch, i, arr) => {
            cy = pushWireNode(ch, x, cy, w, cardTitle);
            if (i + 1 < arr.length) cy += 2;
          });
          return cy;
        }
        case "row": {
          const children = node.children || [];
          if (!children.length) return y;
          const gap = 4;
          const cw = Math.max(36, (w - gap * (children.length - 1)) / children.length);
          let maxY = y;
          children.forEach((ch, i) => {
            maxY = Math.max(maxY, pushWireNode(ch, x + i * (cw + gap), y, cw, cardTitle));
          });
          return maxY;
        }
        case "area":
        case "group": {
          const estH = Math.max(28, wireHeightEst(node));
          pushRectShape("roundRect", `${cardTitle} Area`, x, y, w, estH, "F8FAFC", "CBD5E1", 1.0, [], "t", [0, 0]);
          let cy = y + 4;
          const leg = cleanStr(node.legend || node.title);
          if (leg) {
            pushRectShape("rect", `${cardTitle} Legend`, x + 6, cy, Math.max(20, w - 12), 16, null, null, 0, [[leg, true, "475569", 900, "l"]], "ctr", [2, 0]);
            cy += 16;
          }
          (node.children || []).forEach((ch) => {
            cy = pushWireNode(ch, x + 6, cy, Math.max(40, w - 12), cardTitle);
          });
          return y + Math.max(estH, cy - y + 4);
        }
        default:
          return y;
      }
    }

    function pushStandardCard(c, overrideColors) {
      const pal = overrideColors || pptxPalette(c.kind);
      const cx = c.x;
      const cy = c.y;
      const cw = c.w;
      const ch = c.h;
      beginGroup(`Card: ${c.title}`, cx, cy, cw, ch);
      pushRectShape("roundRect", `${c.title} bg`, cx, cy, cw, ch, pal.fill, pal.stroke, 1.5, [], "t", [0, 0]);
      const hh = c.hasBody ? c.hdrH : ch;
      pushRectShape("roundRect", `${c.title} header`, cx, cy, cw, hh, c.hasBody ? pal.hdrFill : pal.fill, pal.stroke, 1.5, [[c.title, true, "111827", 1100, "l"]], "ctr", [8, 2]);
      let curY = cy + hh + 6;
      const innerW = Math.max(40, cw - 16);
      const props = Array.isArray(c.props) ? c.props : [];
      const collections = Array.isArray(c.collections) ? c.collections : [];
      if (c.kind === "scr" && c.wire) {
        curY = pushWireNode(c.wire, cx + 8, curY, innerW, c.title);
      } else if (props.length) {
        const lines = props
          .map((p) => {
            const k = cleanStr(p && p.name);
            const v = cleanStr(p && p.value);
            return k || v ? (v ? `${k}: ${v}` : k) : "";
          })
          .filter(Boolean);
        if (lines.length) {
          const ph = lines.length * 16 + 4;
          pushRectShape("rect", `${c.title} props`, cx + 6, curY, Math.max(20, cw - 12), ph, null, null, 0, lines.map((l) => [l, false, "1F2937", 950, "l"]), "t", [4, 1]);
          curY += ph + 2;
        }
      }
      collections.forEach((col, ci) => {
        const cap = cleanStr(col && col.caption);
        if (cap) {
          pushRectShape("rect", `${c.title} col ${ci} cap`, cx + 8, curY, innerW, 16, null, null, 0, [[cap, true, "1F2937", 900, "l"]], "ctr", [2, 0]);
          curY += 16;
        }
        const hdrs = (col.headers || []).map(cleanStr).filter(Boolean).length ? (col.headers || []).map(cleanStr) : [];
        const rows = (col.rows || []).map((r) =>
          (r || []).map((cell) => ({
            txt: cleanStr(typeof cell === "string" ? cell : cell && (cell.value != null ? cell.value : cell.name || "")),
            dc: "",
          }))
        );
        curY = pushTableGrid(`${c.title} col ${ci}`, cx + 8, curY, innerW, hdrs, rows, pal.hdrFill, pal.stroke) + 4;
      });
      if (!c.wire && !props.length && !collections.length && Array.isArray(c.bodyLines) && c.bodyLines.length) {
        pushRectShape("rect", `${c.title} lines`, cx + 6, curY, Math.max(20, cw - 12), Math.max(20, ch - hh - 8), null, null, 0, c.bodyLines.map((l) => [l, false, "1F2937", 950, "l"]), "t", [4, 1]);
      }
      endGroup();
    }

    // 1. Background lanes
    for (const lane of model.lanes || []) {
      const totalW = Math.max(lane.w, lane.rowX + lane.rowW - lane.x);
      beginGroup(`Lane: ${lane.name}`, lane.x, lane.y, totalW, lane.h);
      pushRectShape("roundRect", `${lane.name} band`, lane.rowX, lane.y, lane.rowW, lane.h, "F8FAFC", "E2E8F0", 1.0, [], "t", [0, 0]);
      pushRectShape("roundRect", `${lane.name} chip`, lane.x, lane.y, lane.w, 38, "FFFFFF", "CBD5E1", 1.25, [[lane.name, true, "1E293B", 1050, "ctr"]], "ctr", [6, 2]);
      endGroup();
    }

    // 2. Connectors behind cards
    const cardMap = new Map((model.cards || []).map((c) => [c.id, c]));
    (model.flows || []).forEach((f, idx) => {
      const src = cardMap.get(f.fromId);
      const dst = cardMap.get(f.toId);
      if (!src || !dst) return;
      const stagger = ((idx % 5) - 2) * 4;
      let pts;
      if (dst.kind === "pro" && dst.hasBody) {
        const sx = src.x + src.w / 2;
        const sy = src.y;
        const tx = dst.x + dst.w / 2 - 22;
        const ty = dst.y + dst.h + 28;
        pts = [[sx, sy], [sx, ty], [tx, ty]];
      } else if (src.kind === "pro" && src.hasBody) {
        const sx = src.x + src.w / 2 + 22;
        const sy = src.y + src.h + 28;
        const tx = dst.x + dst.w / 2;
        const ty = dst.y;
        pts = [[sx, sy], [tx, sy], [tx, ty]];
      } else {
        const up = dst.y < src.y;
        const sx = src.x + src.w / 2;
        const sy = up ? src.y : src.y + src.h;
        const tx = dst.x + dst.w / 2;
        const ty = up ? dst.y + dst.h : dst.y;
        if (Math.abs(sx - tx) < 1) {
          pts = [[sx, sy], [tx, ty]];
        } else {
          const midY = Math.max(8, (sy + ty) / 2 + stagger);
          pts = [[sx, sy], [sx, midY], [tx, midY], [tx, ty]];
        }
      }
      const segs = [];
      for (let i = 0; i + 1 < pts.length; i++) {
        const [x1, y1] = pts[i];
        const [x2, y2] = pts[i + 1];
        if (Math.abs(x2 - x1) >= 0.5 || Math.abs(y2 - y1) >= 0.5) segs.push([x1, y1, x2, y2]);
      }
      if (!segs.length) return;
      const color = dst.kind === "err" || src.kind === "err" ? "B91C1C" : "334155";
      if (segs.length === 1) {
        pushConnector(`Flow ${f.id}`, segs[0][0], segs[0][1], segs[0][2], segs[0][3], color, 1.5, true);
      } else {
        const minX = Math.min(...segs.map((s) => Math.min(s[0], s[2])));
        const minY = Math.min(...segs.map((s) => Math.min(s[1], s[3])));
        const maxX = Math.max(...segs.map((s) => Math.max(s[0], s[2])));
        const maxY = Math.max(...segs.map((s) => Math.max(s[1], s[3])));
        beginGroup(`Flow ${f.id}`, minX, minY, Math.max(4, maxX - minX), Math.max(4, maxY - minY));
        segs.forEach(([x1, y1, x2, y2], si) => {
          pushConnector(`Flow ${f.id} seg ${si}`, x1, y1, x2, y2, color, 1.5, si + 1 === segs.length);
        });
        endGroup();
      }
    });

    // 3. Workflows
    for (const wf of model.workflows || []) {
      beginGroup(`WFL: ${wf.goal}`, wf.x, wf.y, wf.w, wf.h);
      pushRectShape("roundRect", `WFL box: ${wf.goal}`, wf.x, wf.y, wf.w, Math.max(24, wf.h - 12), "EFF6FF", "2563EB", 1.25, [[wf.goal, true, "1D4ED8", 1100, "l"]], "ctr", [8, 2]);
      pushConnector(`WFL arrow: ${wf.goal}`, wf.x, wf.y + wf.h - 6, wf.x + wf.w, wf.y + wf.h - 6, "2563EB", 2.25, true);
      endGroup();
    }

    // 4. Cards & PRO gears
    for (const c of model.cards || []) {
      if (c.kind === "pro" && !c.hasBody) {
        const gh = Math.max(72, c.h);
        beginGroup(`PRO: ${c.title}`, c.x, c.y, c.w, gh);
        pushRectShape("rect", `${c.title} title`, c.x, c.y, c.w, 22, null, null, 0, [[c.title, true, "111827", 1050, "ctr"]], "ctr", [2, 0]);
        pushGear(c.x + c.w / 2, c.y + gh - 24);
        endGroup();
      } else if (c.kind === "pro") {
        beginGroup(`PRO: ${c.title}`, c.x, c.y, c.w, c.h + 52);
        pushStandardCard(c, { fill: "FFFFFF", hdrFill: "F8FAFC", stroke: "525252" });
        pushGear(c.x + c.w / 2, c.y + c.h + 28);
        endGroup();
      } else {
        pushStandardCard(c);
      }
    }

    // 5. MAP notes
    for (const m of model.maps || []) {
      pushRectShape("roundRect", `MAP: ${m.text}`, m.x, m.y, m.w, m.h, "FFF6B8", "CA8A04", 1.2, [[m.text, true, "713F12", 950, "ctr"]], "ctr", [6, 2]);
    }

    // 6. GWT timelines (only if present)
    for (const g of model.gwts || []) {
      beginGroup(`GWT: ${g.id}`, g.x, g.y, g.w, g.h);
      pushRectShape("roundRect", `${g.id} frame`, g.x, g.y, g.w, g.h, "F8FAFC", "CBD5E1", 1.0, [], "t", [0, 0]);
      let cy = g.y + 4;
      const cw = Math.max(40, g.w - 8);
      (g.cards || []).forEach((gc, idx) => {
        const pal = pptxPalette(gc.kind);
        const lines = (gc.props || []).map((p) => (p.value ? `${cleanStr(p.name)}: ${cleanStr(p.value)}` : cleanStr(p.name))).filter(Boolean);
        const ch = lines.length ? 22 + lines.length * 14 : 26;
        pushRectShape("roundRect", `GWT card ${idx}: ${gc.title}`, g.x + 4, cy, cw, ch, pal.fill, pal.stroke, 1.0, [], "t", [0, 0]);
        const paras = [[cleanStr(gc.title), true, "111827", 950, "l"], ...lines.map((l) => [l, false, "1F2937", 850, "l"])];
        pushRectShape("rect", `GWT text ${idx}`, g.x + 6, cy + 2, cw - 4, ch - 4, null, null, 0, paras, "t", [4, 1]);
        cy += ch + 4;
      });
      endGroup();
    }

    const slideXml =
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n` +
      `<p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"><p:cSld><p:bg><p:bgPr><a:solidFill><a:srgbClr val="FFFFFF"/></a:solidFill><a:effectLst/></p:bgPr></p:bg><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr>${chunks.join("")}</p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sld>`;

    const presentationXml =
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n` +
      `<p:presentation xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" saveSubsetFonts="1"><p:sldMasterIdLst><p:sldMasterId id="2147483648" r:id="rId1"/></p:sldMasterIdLst><p:sldIdLst><p:sldId id="256" r:id="rId2"/></p:sldIdLst><p:sldSz cx="${slideCx}" cy="${slideCy}" type="custom"/><p:notesSz cx="6858000" cy="9144000"/></p:presentation>`;

    const contentTypesXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/><Override PartName="/ppt/slideMasters/slideMaster1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideMaster+xml"/><Override PartName="/ppt/slideLayouts/slideLayout1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideLayout+xml"/><Override PartName="/ppt/theme/theme1.xml" ContentType="application/vnd.openxmlformats-officedocument.theme+xml"/><Override PartName="/ppt/slides/slide1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/></Types>`;
    const rootRelsXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="ppt/presentation.xml"/></Relationships>`;
    const presRelsXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster" Target="slideMasters/slideMaster1.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide1.xml"/><Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/theme" Target="theme/theme1.xml"/></Relationships>`;
    const masterRelsXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout1.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/theme" Target="../theme/theme1.xml"/></Relationships>`;
    const layoutRelsXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster" Target="../slideMasters/slideMaster1.xml"/></Relationships>`;
    const slideRelsXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout1.xml"/></Relationships>`;
    const masterXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<p:sldMaster xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"><p:cSld><p:bg><p:bgPr><a:solidFill><a:srgbClr val="FFFFFF"/></a:solidFill><a:effectLst/></p:bgPr></p:bg><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr></p:spTree></p:cSld><p:clrMap bg1="lt1" tx1="dk1" bg2="lt2" tx2="dk2" accent1="accent1" accent2="accent2" accent3="accent3" accent4="accent4" accent5="accent5" accent6="accent6" hlink="hlink" folHlink="folHlink"/><p:sldLayoutIdLst><p:sldLayoutId id="2147483649" r:id="rId1"/></p:sldLayoutIdLst><p:txStyles><p:titleStyle><a:lvl1pPr algn="l"><a:defRPr sz="2400"><a:latin typeface="Arial"/><a:cs typeface="Arial"/></a:defRPr></a:lvl1pPr></p:titleStyle><p:bodyStyle><a:lvl1pPr algn="l"><a:defRPr sz="1100"><a:latin typeface="Arial"/><a:cs typeface="Arial"/></a:defRPr></a:lvl1pPr></p:bodyStyle><p:otherStyle><a:lvl1pPr algn="l"><a:defRPr sz="1000"><a:latin typeface="Arial"/><a:cs typeface="Arial"/></a:defRPr></a:lvl1pPr></p:otherStyle></p:txStyles></p:sldMaster>`;
    const layoutXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<p:sldLayout xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" type="blank" preserve="1"><p:cSld name="Blank"><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr></p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sldLayout>`;
    const themeXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<a:theme xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" name="EMD Theme"><a:themeElements><a:clrScheme name="EMD"><a:dk1><a:srgbClr val="111827"/></a:dk1><a:lt1><a:srgbClr val="FFFFFF"/></a:lt1><a:dk2><a:srgbClr val="1E293B"/></a:dk2><a:lt2><a:srgbClr val="F8FAFC"/></a:lt2><a:accent1><a:srgbClr val="2563EB"/></a:accent1><a:accent2><a:srgbClr val="B85D19"/></a:accent2><a:accent3><a:srgbClr val="2B7A4B"/></a:accent3><a:accent4><a:srgbClr val="CA8A04"/></a:accent4><a:accent5><a:srgbClr val="1F76A8"/></a:accent5><a:accent6><a:srgbClr val="B91C1C"/></a:accent6><a:hlink><a:srgbClr val="2563EB"/></a:hlink><a:folHlink><a:srgbClr val="1D4ED8"/></a:folHlink></a:clrScheme><a:fontScheme name="Arial"><a:majorFont><a:latin typeface="Arial"/><a:ea typeface=""/><a:cs typeface="Arial"/></a:majorFont><a:minorFont><a:latin typeface="Arial"/><a:ea typeface=""/><a:cs typeface="Arial"/></a:minorFont></a:fontScheme><a:fmtScheme name="EMD"><a:fillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:fillStyleLst><a:lnStyleLst><a:ln w="9525"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln><a:ln w="19050"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln><a:ln w="28575"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln></a:lnStyleLst><a:effectStyleLst><a:effectStyle><a:effectLst/></a:effectStyle><a:effectStyle><a:effectLst/></a:effectStyle><a:effectStyle><a:effectLst/></a:effectStyle></a:effectStyleLst><a:bgFillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:bgFillStyleLst></a:fmtScheme></a:themeElements></a:theme>`;

    const bytes = buildZip([
      { name: "[Content_Types].xml", data: contentTypesXml },
      { name: "_rels/.rels", data: rootRelsXml },
      { name: "ppt/presentation.xml", data: presentationXml },
      { name: "ppt/_rels/presentation.xml.rels", data: presRelsXml },
      { name: "ppt/slideMasters/slideMaster1.xml", data: masterXml },
      { name: "ppt/slideMasters/_rels/slideMaster1.xml.rels", data: masterRelsXml },
      { name: "ppt/slideLayouts/slideLayout1.xml", data: layoutXml },
      { name: "ppt/slideLayouts/_rels/slideLayout1.xml.rels", data: layoutRelsXml },
      { name: "ppt/theme/theme1.xml", data: themeXml },
      { name: "ppt/slides/slide1.xml", data: slideXml },
      { name: "ppt/slides/_rels/slide1.xml.rels", data: slideRelsXml },
    ]);
    return { bytes, widthPx, heightPx };
  }

  function toPptxZip(model) {
    return toPptxWithMeta(model).bytes;
  }

  return {
    buildZip,
    toLucidClipboardHtml,
    toLucidStandardJson,
    toLucidZip,
    toPptxWithMeta,
    toPptxZip,
    toDrawioXml,
    toExcalidrawClipboardJson,
    toExcalidrawFileJson,
    toMiroTsv,
    toMiroClipboardHtml,
    toMiroCsv,
    toMermaid,
    toSvg,
  };
});
