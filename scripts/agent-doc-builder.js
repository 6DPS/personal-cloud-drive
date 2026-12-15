"use strict";

const fs = require("fs");
const fsp = require("fs/promises");
const os = require("os");
const path = require("path");
const { spawn } = require("child_process");
const XLSX = require("xlsx");
const JSZip = require("jszip");

const MAX_PPTX_SLIDES = 40;
const PDF_RENDER_TIMEOUT_MS = Number(process.env.AGENT_PDF_TIMEOUT_MS || 25000);

// Serialize headless PDF renders (max 1 concurrent) so parallel calls never spike RAM/CPU
let pdfRenderTail = Promise.resolve();
function runSerializedPdfRender(fn) {
  const next = pdfRenderTail.then(fn, fn);
  pdfRenderTail = next.catch(() => {});
  return next;
}

function escapeXml(text = "") {
  return String(text == null ? "" : text)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function escapeHtml(text = "") {
  return String(text == null ? "" : text)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function estimateDisplayWidth(val) {
  const s = String(val == null ? "" : val);
  let width = 0;
  for (const ch of s) {
    width += ch.charCodeAt(0) > 127 ? 2.1 : 1.05;
  }
  return width;
}

function sanitizeSheetName(raw, fallbackIndex) {
  const cleaned = String(raw || `Sheet${fallbackIndex}`)
    .replace(/[\\/*?:[\]]/g, "_")
    .trim()
    .slice(0, 31);
  return cleaned || `Sheet${fallbackIndex}`;
}

/**
 * Build a real .xlsx Buffer with multi-sheet support and auto column widths.
 */
function buildXlsxBuffer({ title = "", sheets = null, headers = null, rows = null, content = "" } = {}) {
  const wb = XLSX.utils.book_new();
  let normalizedSheets = [];

  if (Array.isArray(sheets) && sheets.length > 0) {
    normalizedSheets = sheets.map((sh, idx) => ({
      name: sanitizeSheetName(sh?.name || sh?.title, idx + 1),
      headers: Array.isArray(sh?.headers) ? sh.headers : null,
      rows: Array.isArray(sh?.rows) ? sh.rows : [],
    }));
  } else if ((Array.isArray(headers) && headers.length > 0) || (Array.isArray(rows) && rows.length > 0)) {
    normalizedSheets = [
      {
        name: sanitizeSheetName(title || "汇总表", 1),
        headers: Array.isArray(headers) ? headers : null,
        rows: Array.isArray(rows) ? rows : [],
      },
    ];
  } else {
    // Fallback: parse Markdown pipe table or CSV lines from `content`
    const parsedRows = parseTextToTableRows(content);
    normalizedSheets = [
      {
        name: sanitizeSheetName(title || "汇总表", 1),
        headers: null,
        rows: parsedRows.length ? parsedRows : [["内容"], [String(content || "")]],
      },
    ];
  }

  const usedNames = new Set();
  for (let i = 0; i < normalizedSheets.length; i += 1) {
    const sh = normalizedSheets[i];
    let name = sh.name;
    let suffix = 2;
    while (usedNames.has(name.toLowerCase())) {
      const base = sh.name.slice(0, Math.max(1, 28));
      name = `${base}_${suffix++}`;
    }
    usedNames.add(name.toLowerCase());

    const aoa = [];
    if (Array.isArray(sh.headers) && sh.headers.length > 0) {
      aoa.push(sh.headers.map((h) => (h == null ? "" : String(h))));
    }
    for (const row of sh.rows || []) {
      if (Array.isArray(row)) {
        aoa.push(row.map((cell) => (cell == null ? "" : cell)));
      } else if (row && typeof row === "object") {
        const cols = Array.isArray(sh.headers) && sh.headers.length ? sh.headers : Object.keys(row);
        if (!aoa.length && cols.length) aoa.push(cols.map(String));
        aoa.push(cols.map((k) => (row[k] == null ? "" : row[k])));
      } else if (row != null) {
        aoa.push([String(row)]);
      }
    }
    if (!aoa.length) aoa.push(["空表"]);

    const ws = XLSX.utils.aoa_to_sheet(aoa);
    const colWidths = [];
    for (const r of aoa) {
      for (let c = 0; c < r.length; c += 1) {
        const w = Math.min(48, Math.max(10, Math.ceil(estimateDisplayWidth(r[c]) + 4)));
        if (!colWidths[c] || w > colWidths[c].wch) {
          colWidths[c] = { wch: w };
        }
      }
    }
    ws["!cols"] = colWidths;
    XLSX.utils.book_append_sheet(wb, ws, name);
  }

  return XLSX.write(wb, { type: "buffer", bookType: "xlsx" });
}

function parseTextToTableRows(raw = "") {
  const lines = String(raw || "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  const pipeLines = lines.filter((l) => l.includes("|"));
  if (pipeLines.length >= 2) {
    const out = [];
    for (const line of pipeLines) {
      const cells = line
        .replace(/^\|/, "")
        .replace(/\|$/, "")
        .split("|")
        .map((c) => c.trim());
      if (cells.every((c) => /^:?-{2,}:?$/.test(c))) continue;
      if (cells.length) out.push(cells);
    }
    if (out.length) return out;
  }
  return lines.map((line) => [line]);
}

function buildDocxParagraphXml(text, { bold = false, sizeHalfPt = 22, color = "1F2937", spacingBefore = 80, spacingAfter = 120, indentLeft = 0 } = {}) {
  const pPrParts = [`<w:spacing w:before="${spacingBefore}" w:after="${spacingAfter}" w:line="320" w:lineRule="auto"/>`];
  if (indentLeft > 0) pPrParts.push(`<w:ind w:left="${indentLeft}"/>`);
  const rPrParts = [
    `<w:rFonts w:ascii="Microsoft YaHei" w:hAnsi="Microsoft YaHei" w:eastAsia="Microsoft YaHei"/>`,
    `<w:sz w:val="${sizeHalfPt}"/>`,
    `<w:szCs w:val="${sizeHalfPt}"/>`,
    `<w:color w:val="${color}"/>`,
  ];
  if (bold) rPrParts.push("<w:b/>");
  return `<w:p><w:pPr>${pPrParts.join("")}</w:pPr><w:r><w:rPr>${rPrParts.join("")}</w:rPr><w:t xml:space="preserve">${escapeXml(text)}</w:t></w:r></w:p>`;
}

function buildDocxTableXml(tableRows = []) {
  if (!tableRows.length) return "";
  const colCount = Math.max(...tableRows.map((r) => r.length), 1);
  const colWidthTwips = Math.max(1200, Math.floor(9000 / colCount));
  const tblPr = `<w:tblPr><w:tblW w:w="9000" w:type="dxa"/><w:tblBorders><w:top w:val="single" w:sz="6" w:color="CBD5E1"/><w:bottom w:val="single" w:sz="6" w:color="CBD5E1"/><w:left w:val="single" w:sz="6" w:color="CBD5E1"/><w:right w:val="single" w:sz="6" w:color="CBD5E1"/><w:insideH w:val="single" w:sz="4" w:color="E2E8F0"/><w:insideV w:val="single" w:sz="4" w:color="E2E8F0"/></w:tblBorders></w:tblPr>`;
  const rowsXml = tableRows
    .map((row, rowIdx) => {
      const isHeader = rowIdx === 0;
      const cellsXml = Array.from({ length: colCount }, (_, cIdx) => {
        const val = row[cIdx] == null ? "" : String(row[cIdx]);
        const shd = isHeader ? `<w:shd w:val="clear" w:color="auto" w:fill="EEF2FF"/>` : "";
        const tcPr = `<w:tcPr><w:tcW w:w="${colWidthTwips}" w:type="dxa"/>${shd}<w:tcMar><w:top w:w="80" w:type="dxa"/><w:bottom w:w="80" w:type="dxa"/><w:left w:w="120" w:type="dxa"/><w:right w:w="120" w:type="dxa"/></w:tcMar></w:tcPr>`;
        return `<w:tc>${tcPr}${buildDocxParagraphXml(val, { bold: isHeader, sizeHalfPt: 20, spacingBefore: 20, spacingAfter: 20 })}</w:tc>`;
      }).join("");
      return `<w:tr>${cellsXml}</w:tr>`;
    })
    .join("");
  return `<w:tbl>${tblPr}${rowsXml}</w:tbl>`;
}

/**
 * Build a clean, standards-compliant .docx Buffer (compatible with MS Word, WPS & mammoth) using jszip.
 */
async function buildDocxBuffer({ title = "", content = "" } = {}) {
  const blocksXml = [];
  if (title && String(title).trim()) {
    blocksXml.push(
      buildDocxParagraphXml(String(title).trim(), {
        bold: true,
        sizeHalfPt: 34,
        color: "1E293B",
        spacingBefore: 40,
        spacingAfter: 220,
      })
    );
  }

  const lines = String(content || "").split(/\r?\n/);
  let i = 0;
  while (i < lines.length) {
    const rawLine = lines[i];
    const trimmed = rawLine.trim();
    if (!trimmed) {
      i += 1;
      continue;
    }

    // Detect Markdown table block
    if (trimmed.includes("|") && i + 1 < lines.length && /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)+\|?\s*$/.test(lines[i + 1])) {
      const tableRows = [];
      while (i < lines.length && lines[i].trim().includes("|")) {
        const cells = lines[i]
          .trim()
          .replace(/^\|/, "")
          .replace(/\|$/, "")
          .split("|")
          .map((c) => c.trim());
        if (!cells.every((c) => /^:?-{2,}:?$/.test(c))) {
          tableRows.push(cells);
        }
        i += 1;
      }
      if (tableRows.length) {
        blocksXml.push(buildDocxTableXml(tableRows));
        blocksXml.push(buildDocxParagraphXml("", { spacingBefore: 40, spacingAfter: 60 }));
      }
      continue;
    }

    const h1 = trimmed.match(/^#\s+(.+)/);
    const h2 = trimmed.match(/^##\s+(.+)/);
    const h3 = trimmed.match(/^###+\s+(.+)/);
    const bullet = trimmed.match(/^[-*•]\s+(.+)/);

    if (h1) {
      blocksXml.push(buildDocxParagraphXml(h1[1].replace(/\*\*/g, ""), { bold: true, sizeHalfPt: 30, color: "1E3A8A", spacingBefore: 200, spacingAfter: 120 }));
    } else if (h2) {
      blocksXml.push(buildDocxParagraphXml(h2[1].replace(/\*\*/g, ""), { bold: true, sizeHalfPt: 26, color: "1D4ED8", spacingBefore: 160, spacingAfter: 100 }));
    } else if (h3) {
      blocksXml.push(buildDocxParagraphXml(h3[1].replace(/\*\*/g, ""), { bold: true, sizeHalfPt: 23, color: "334155", spacingBefore: 120, spacingAfter: 80 }));
    } else if (bullet) {
      blocksXml.push(buildDocxParagraphXml(`• ${bullet[1].replace(/\*\*/g, "")}`, { sizeHalfPt: 21, spacingBefore: 40, spacingAfter: 60, indentLeft: 320 }));
    } else {
      blocksXml.push(buildDocxParagraphXml(trimmed.replace(/\*\*/g, ""), { sizeHalfPt: 21, spacingBefore: 40, spacingAfter: 90 }));
    }
    i += 1;
  }

  if (!blocksXml.length) {
    blocksXml.push(buildDocxParagraphXml("（空文档）"));
  }

  const documentXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>
    ${blocksXml.join("\n    ")}
    <w:sectPr>
      <w:pgSz w:w="11906" w:h="16838"/>
      <w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440"/>
    </w:sectPr>
  </w:body>
</w:document>`;

  const contentTypesXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
</Types>`;

  const relsXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
</Relationships>`;

  const zip = new JSZip();
  zip.file("[Content_Types].xml", contentTypesXml);
  zip.folder("_rels").file(".rels", relsXml);
  zip.folder("word").file("document.xml", documentXml);
  return zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" });
}

/* ============================================================================
   Native .pptx Builder (16:9 Widescreen OOXML, zero extra deps via jszip)
   ============================================================================ */

function stripMdInline(s = "") {
  return String(s == null ? "" : s)
    .replace(/\*\*(.+?)\*\*/g, "$1")
    .replace(/__(.+?)__/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .trim();
}

function parseMarkdownToSlides({ title = "", subtitle = "", content = "", headers = null, rows = null } = {}) {
  const slides = [];
  const mainTitle = stripMdInline(title) || "演示文稿";

  // Slide 1: Cover
  const dateStr = new Date().toISOString().slice(0, 10);
  slides.push({
    kind: "cover",
    title: mainTitle,
    subtitle: stripMdInline(subtitle) || `由 DPSir 智云盘智能体整理生成 · ${dateStr}`,
  });

  // If explicit headers/rows passed without markdown content, make a table slide
  if ((Array.isArray(headers) && headers.length) || (Array.isArray(rows) && rows.length)) {
    const tableRows = [];
    if (Array.isArray(headers) && headers.length) tableRows.push(headers.map((h) => String(h ?? "")));
    for (const r of rows || []) {
      if (Array.isArray(r)) tableRows.push(r.map((c) => String(c ?? "")));
    }
    if (tableRows.length) {
      slides.push({ kind: "content", title: `${mainTitle} · 核心数据表`, bullets: [], tableRows });
    }
  }

  const rawText = String(content || "").trim();
  if (!rawText) return slides;

  const lines = rawText.split(/\r?\n/);
  let current = null;

  const pushCurrent = () => {
    if (!current) return;
    if (!current.title && !current.bullets.length && !current.tableRows.length) return;
    // Auto-paginate long bullet lists (> 7 items per slide) so text never overflows
    if (current.bullets.length > 7 && !current.tableRows.length) {
      const chunks = [];
      for (let idx = 0; idx < current.bullets.length; idx += 7) {
        chunks.push(current.bullets.slice(idx, idx + 7));
      }
      chunks.forEach((chunk, ci) => {
        slides.push({
          kind: "content",
          title: chunks.length > 1 ? `${current.title || mainTitle} (${ci + 1}/${chunks.length})` : (current.title || mainTitle),
          bullets: chunk,
          tableRows: [],
        });
      });
    } else {
      slides.push({
        kind: "content",
        title: current.title || mainTitle,
        bullets: current.bullets,
        tableRows: current.tableRows,
      });
    }
    current = null;
  };

  let i = 0;
  while (i < lines.length) {
    const trimmed = lines[i].trim();
    if (!trimmed) {
      i += 1;
      continue;
    }
    if (/^-{3,}$/.test(trimmed)) {
      pushCurrent();
      i += 1;
      continue;
    }
    const headingMatch = trimmed.match(/^#{1,3}\s+(.+)/);
    if (headingMatch) {
      pushCurrent();
      current = { title: stripMdInline(headingMatch[1]), bullets: [], tableRows: [] };
      i += 1;
      continue;
    }
    // Markdown pipe table
    if (trimmed.includes("|") && i + 1 < lines.length && /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)+\|?\s*$/.test(lines[i + 1])) {
      if (!current) current = { title: mainTitle, bullets: [], tableRows: [] };
      const tRows = [];
      while (i < lines.length && lines[i].trim().includes("|")) {
        const cells = lines[i]
          .trim()
          .replace(/^\|/, "")
          .replace(/\|$/, "")
          .split("|")
          .map((c) => stripMdInline(c));
        if (!cells.every((c) => /^:?-{2,}:?$/.test(c))) {
          tRows.push(cells);
        }
        i += 1;
      }
      if (tRows.length) {
        if (current.tableRows.length) {
          pushCurrent();
          current = { title: `${mainTitle} · 附表`, bullets: [], tableRows: tRows };
        } else {
          current.tableRows = tRows;
        }
      }
      continue;
    }

    if (!current) current = { title: mainTitle, bullets: [], tableRows: [] };
    const bulletMatch = trimmed.match(/^([-*•]|\d+[.)、])\s+(.+)/);
    current.bullets.push(stripMdInline(bulletMatch ? bulletMatch[2] : trimmed));
    i += 1;
  }
  pushCurrent();

  return slides.slice(0, MAX_PPTX_SLIDES);
}

function normalizeStructuredSlides({ title = "", subtitle = "", slides = null, content = "", headers = null, rows = null } = {}) {
  if (!Array.isArray(slides) || !slides.length) {
    return parseMarkdownToSlides({ title, subtitle, content, headers, rows });
  }
  const normalized = [];
  const deckTitle = stripMdInline(title || slides[0]?.title || "演示文稿");
  const firstIsCover = Boolean(slides[0]?.kind === "cover" || (!slides[0]?.bullets?.length && !slides[0]?.table && !slides[0]?.rows && slides[0]?.subtitle));
  if (!firstIsCover) {
    normalized.push({
      kind: "cover",
      title: deckTitle,
      subtitle: stripMdInline(subtitle) || `由 DPSir 智云盘智能体整理生成 · ${new Date().toISOString().slice(0, 10)}`,
    });
  }
  for (let i = 0; i < slides.length && normalized.length < MAX_PPTX_SLIDES; i += 1) {
    const raw = slides[i] || {};
    const kind = (i === 0 && firstIsCover) || raw.kind === "cover" ? "cover" : "content";
    const bullets = [];
    if (Array.isArray(raw.bullets)) {
      for (const b of raw.bullets) {
        const txt = stripMdInline(b);
        if (txt) bullets.push(txt);
      }
    }
    if (typeof raw.body === "string" && raw.body.trim()) {
      for (const ln of raw.body.split(/\r?\n/)) {
        const cleaned = stripMdInline(ln.replace(/^[-*•]\s+/, ""));
        if (cleaned) bullets.push(cleaned);
      }
    }
    const tableRows = [];
    const tblHeaders = raw.table?.headers || raw.headers;
    const tblBody = raw.table?.rows || raw.rows;
    if (Array.isArray(tblHeaders) && tblHeaders.length) {
      tableRows.push(tblHeaders.map((c) => stripMdInline(c)));
    }
    if (Array.isArray(tblBody) && tblBody.length) {
      for (const r of tblBody) {
        if (Array.isArray(r)) tableRows.push(r.map((c) => stripMdInline(c)));
      }
    }
    if (kind === "cover") {
      normalized.push({
        kind: "cover",
        title: stripMdInline(raw.title || deckTitle),
        subtitle: stripMdInline(raw.subtitle || subtitle || bullets.join(" · ")),
      });
    } else if (bullets.length > 7 && !tableRows.length) {
      const chunks = [];
      for (let j = 0; j < bullets.length; j += 7) chunks.push(bullets.slice(j, j + 7));
      chunks.forEach((chunk, ci) => {
        if (normalized.length < MAX_PPTX_SLIDES) {
          normalized.push({
            kind: "content",
            title: chunks.length > 1 ? `${stripMdInline(raw.title || deckTitle)} (${ci + 1}/${chunks.length})` : stripMdInline(raw.title || deckTitle),
            bullets: chunk,
            tableRows: [],
          });
        }
      });
    } else {
      normalized.push({
        kind: "content",
        title: stripMdInline(raw.title || `第 ${i + 1} 页`),
        subtitle: stripMdInline(raw.subtitle || ""),
        bullets,
        tableRows,
      });
    }
  }
  return normalized.slice(0, MAX_PPTX_SLIDES);
}

function pptRectShapeXml(id, name, { x, y, cx, cy, fillHex, lineHex = null }) {
  const fillXml = fillHex ? `<a:solidFill><a:srgbClr val="${fillHex}"/></a:solidFill>` : "<a:noFill/>";
  const lnXml = lineHex ? `<a:ln w="12700"><a:solidFill><a:srgbClr val="${lineHex}"/></a:solidFill></a:ln>` : "<a:ln><a:noFill/></a:ln>";
  return `<p:sp>
    <p:nvSpPr><p:cNvPr id="${id}" name="${escapeXml(name)}"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>
    <p:spPr>
      <a:xfrm><a:off x="${x}" y="${y}"/><a:ext cx="${cx}" cy="${cy}"/></a:xfrm>
      <a:prstGeom prst="rect"><a:avLst/></a:prstGeom>
      ${fillXml}
      ${lnXml}
    </p:spPr>
    <p:txBody><a:bodyPr/><a:lstStyle/><a:p/></p:txBody>
  </p:sp>`;
}

function pptTextBoxXml(id, name, { x, y, cx, cy, paragraphs = [], anchor = "t" }) {
  const pXml = paragraphs.map((p) => {
    const size = Math.round((p.fontSize || 16) * 100);
    const color = p.color || "1E293B";
    const bold = p.bold ? ' b="1"' : "";
    const align = p.align ? ` algn="${p.align}"` : "";
    const spcAfter = Number.isFinite(p.spaceAfterPt) ? `<a:spcAft><a:spcPts val="${Math.round(p.spaceAfterPt * 100)}"/></a:spcAft>` : "";
    const lnSpc = `<a:lnSpc><a:spcPct val="${p.linePct || 130000}"/></a:lnSpc>`;
    return `<a:p>
      <a:pPr${align}>${lnSpc}${spcAfter}</a:pPr>
      <a:r>
        <a:rPr lang="zh-CN" sz="${size}"${bold} dirty="0">
          <a:solidFill><a:srgbClr val="${color}"/></a:solidFill>
          <a:latin typeface="Microsoft YaHei"/>
          <a:ea typeface="Microsoft YaHei"/>
        </a:rPr>
        <a:t>${escapeXml(p.text || "")}</a:t>
      </a:r>
    </a:p>`;
  }).join("");

  return `<p:sp>
    <p:nvSpPr><p:cNvPr id="${id}" name="${escapeXml(name)}"/><p:cNvSpPr txBox="1"/><p:nvPr/></p:nvSpPr>
    <p:spPr>
      <a:xfrm><a:off x="${x}" y="${y}"/><a:ext cx="${cx}" cy="${cy}"/></a:xfrm>
      <a:prstGeom prst="rect"><a:avLst/></a:prstGeom>
      <a:noFill/>
    </p:spPr>
    <p:txBody>
      <a:bodyPr wrap="square" anchor="${anchor}" lIns="91440" tIns="45720" rIns="91440" bIns="45720"/>
      <a:lstStyle/>
      ${pXml || "<a:p/>"}
    </p:txBody>
  </p:sp>`;
}

function pptTableFrameXml(id, name, { x, y, cx, cy, tableRows = [] }) {
  const safeRows = tableRows.slice(0, 12); // keep legible inside 1 slide
  const colCount = Math.min(8, Math.max(...safeRows.map((r) => r.length), 1));
  const colWidth = Math.floor(cx / colCount);
  const rowHeight = Math.max(360000, Math.min(540000, Math.floor(cy / Math.max(safeRows.length, 1))));
  const gridColsXml = Array.from({ length: colCount }, () => `<a:gridCol w="${colWidth}"/>`).join("");
  const cellBorders = ["lnL", "lnR", "lnT", "lnB"]
    .map((tag) => `<a:${tag} w="9525" cap="flat" cmpd="sng" algn="ctr"><a:solidFill><a:srgbClr val="CBD5E1"/></a:solidFill></a:${tag}>`)
    .join("");

  const trXml = safeRows.map((row, rIdx) => {
    const isHead = rIdx === 0;
    const fillHex = isHead ? "1D4ED8" : (rIdx % 2 === 1 ? "FFFFFF" : "EFF6FF");
    const textHex = isHead ? "FFFFFF" : "1E293B";
    const fontSz = colCount >= 6 ? 1100 : 1250;
    const tcXml = Array.from({ length: colCount }, (_, cIdx) => {
      const val = row[cIdx] == null ? "" : String(row[cIdx]).slice(0, 120);
      return `<a:tc>
        <a:txBody>
          <a:bodyPr/>
          <a:lstStyle/>
          <a:p>
            <a:pPr algn="${isHead ? "ctr" : "l"}"/>
            <a:r>
              <a:rPr lang="zh-CN" sz="${fontSz}"${isHead ? ' b="1"' : ""} dirty="0">
                <a:solidFill><a:srgbClr val="${textHex}"/></a:solidFill>
                <a:latin typeface="Microsoft YaHei"/>
                <a:ea typeface="Microsoft YaHei"/>
              </a:rPr>
              <a:t>${escapeXml(val)}</a:t>
            </a:r>
          </a:p>
        </a:txBody>
        <a:tcPr anchor="ctr" marL="91440" marR="91440" marT="45720" marB="45720">
          ${cellBorders}
          <a:solidFill><a:srgbClr val="${fillHex}"/></a:solidFill>
        </a:tcPr>
      </a:tc>`;
    }).join("");
    return `<a:tr h="${rowHeight}">${tcXml}</a:tr>`;
  }).join("");

  return `<p:graphicFrame>
    <p:nvGraphicFramePr>
      <p:cNvPr id="${id}" name="${escapeXml(name)}"/>
      <p:cNvGraphicFramePr><a:graphicFrameLocks noGrp="1"/></p:cNvGraphicFramePr>
      <p:nvPr/>
    </p:nvGraphicFramePr>
    <p:xfrm><a:off x="${x}" y="${y}"/><a:ext cx="${cx}" cy="${cy}"/></p:xfrm>
    <a:graphic>
      <a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/table">
        <a:tbl>
          <a:tblPr firstRow="1" bandRow="1"/>
          <a:tblGrid>${gridColsXml}</a:tblGrid>
          ${trXml}
        </a:tbl>
      </a:graphicData>
    </a:graphic>
  </p:graphicFrame>`;
}

function buildPptSlideXml(slide, slideNum, totalSlides) {
  const shapes = [];
  let nextId = 2;

  if (slide.kind === "cover") {
    // Deep ocean flagship blue background + left warm amber accent stripe + crisp typography
    shapes.push(pptRectShapeXml(nextId++, "CoverBg", { x: 0, y: 0, cx: 12192000, cy: 6858000, fillHex: "0F172A" }));
    shapes.push(pptRectShapeXml(nextId++, "CoverAccentBand", { x: 0, y: 0, cx: 12192000, cy: 180000, fillHex: "1D4ED8" }));
    shapes.push(pptRectShapeXml(nextId++, "CoverWarmBar", { x: 820000, y: 2050000, cx: 110000, cy: 1950000, fillHex: "F59E0B" }));
    shapes.push(pptRectShapeXml(nextId++, "CoverDecorRight", { x: 9800000, y: 0, cx: 2392000, cy: 6858000, fillHex: "172554" }));
    shapes.push(pptTextBoxXml(nextId++, "CoverTitle", {
      x: 1120000,
      y: 2050000,
      cx: 8200000,
      cy: 1350000,
      anchor: "ctr",
      paragraphs: [{ text: slide.title || "演示文稿", fontSize: 36, bold: true, color: "FFFFFF", linePct: 125000 }],
    }));
    if (slide.subtitle) {
      shapes.push(pptTextBoxXml(nextId++, "CoverSubtitle", {
        x: 1120000,
        y: 3450000,
        cx: 8200000,
        cy: 750000,
        paragraphs: [{ text: slide.subtitle, fontSize: 16, color: "93C5FD", linePct: 140000 }],
      }));
    }
    shapes.push(pptTextBoxXml(nextId++, "CoverBadge", {
      x: 1120000,
      y: 5950000,
      cx: 6000000,
      cy: 420000,
      paragraphs: [{ text: "DPSir 智云盘 · 网盘智能体原生生成", fontSize: 12, color: "64748B" }],
    }));
  } else {
    // Clean light editorial slide canvas
    shapes.push(pptRectShapeXml(nextId++, "SlideBg", { x: 0, y: 0, cx: 12192000, cy: 6858000, fillHex: "F8FAFC" }));
    shapes.push(pptRectShapeXml(nextId++, "TopBar", { x: 0, y: 0, cx: 12192000, cy: 110000, fillHex: "1D4ED8" }));
    shapes.push(pptRectShapeXml(nextId++, "TitleAmberAccent", { x: 640000, y: 460000, cx: 90000, cy: 480000, fillHex: "F59E0B" }));
    shapes.push(pptTextBoxXml(nextId++, "SlideTitle", {
      x: 820000,
      y: 420000,
      cx: 10500000,
      cy: 560000,
      anchor: "ctr",
      paragraphs: [{ text: slide.title || `第 ${slideNum} 页`, fontSize: 24, bold: true, color: "0F172A" }],
    }));
    shapes.push(pptRectShapeXml(nextId++, "HeaderDivider", { x: 640000, y: 1120000, cx: 10912000, cy: 18000, fillHex: "E2E8F0" }));

    const hasTable = Array.isArray(slide.tableRows) && slide.tableRows.length > 0;
    const hasBullets = Array.isArray(slide.bullets) && slide.bullets.length > 0;

    if (hasBullets && !hasTable) {
      shapes.push(pptRectShapeXml(nextId++, "ContentCard", {
        x: 640000,
        y: 1360000,
        cx: 10912000,
        cy: 4720000,
        fillHex: "FFFFFF",
        lineHex: "E2E8F0",
      }));
      const fontSize = slide.bullets.length >= 6 ? 15 : 17;
      shapes.push(pptTextBoxXml(nextId++, "BulletBody", {
        x: 920000,
        y: 1580000,
        cx: 10350000,
        cy: 4300000,
        paragraphs: slide.bullets.map((b) => ({
          text: `▪  ${b}`,
          fontSize,
          color: "1E293B",
          spaceAfterPt: slide.bullets.length >= 6 ? 11 : 15,
          linePct: 138000,
        })),
      }));
    } else if (hasTable && !hasBullets) {
      shapes.push(pptTableFrameXml(nextId++, "DataTable", {
        x: 640000,
        y: 1400000,
        cx: 10912000,
        cy: 4650000,
        tableRows: slide.tableRows,
      }));
    } else if (hasBullets && hasTable) {
      shapes.push(pptTextBoxXml(nextId++, "TopNotes", {
        x: 640000,
        y: 1260000,
        cx: 10912000,
        cy: 1500000,
        paragraphs: slide.bullets.slice(0, 4).map((b) => ({
          text: `▪  ${b}`,
          fontSize: 14,
          color: "334155",
          spaceAfterPt: 6,
          linePct: 125000,
        })),
      }));
      shapes.push(pptTableFrameXml(nextId++, "DataTable", {
        x: 640000,
        y: 2860000,
        cx: 10912000,
        cy: 3250000,
        tableRows: slide.tableRows,
      }));
    }

    // Footer with page number
    shapes.push(pptTextBoxXml(nextId++, "SlideFooterLeft", {
      x: 640000,
      y: 6320000,
      cx: 6000000,
      cy: 340000,
      paragraphs: [{ text: "DPSir 智云盘 · AI 智能整理", fontSize: 10.5, color: "94A3B8" }],
    }));
    shapes.push(pptTextBoxXml(nextId++, "SlideFooterRight", {
      x: 9400000,
      y: 6320000,
      cx: 2152000,
      cy: 340000,
      paragraphs: [{ text: `${slideNum} / ${totalSlides}`, fontSize: 10.5, bold: true, color: "64748B", align: "r" }],
    }));
  }

  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"
       xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"
       xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">
  <p:cSld>
    <p:spTree>
      <p:nvGrpSpPr>
        <p:cNvPr id="1" name=""/>
        <p:cNvGrpSpPr/>
        <p:nvPr/>
      </p:nvGrpSpPr>
      <p:grpSpPr>
        <a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm>
      </p:grpSpPr>
      ${shapes.join("\n      ")}
    </p:spTree>
  </p:cSld>
  <p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr>
</p:sld>`;
}

/**
 * Build a real 16:9 widescreen OOXML .pptx Buffer (compatible with MS PowerPoint, WPS & Keynote) using jszip.
 */
async function buildPptxBuffer(payload = {}) {
  const slides = normalizeStructuredSlides(payload);
  const total = slides.length;
  const zip = new JSZip();

  const slideOverrides = slides
    .map((_, idx) => `  <Override PartName="/ppt/slides/slide${idx + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>`)
    .join("\n");

  zip.file(
    "[Content_Types].xml",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/>
  <Override PartName="/ppt/slideMasters/slideMaster1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideMaster+xml"/>
  <Override PartName="/ppt/slideLayouts/slideLayout1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideLayout+xml"/>
  <Override PartName="/ppt/theme/theme1.xml" ContentType="application/vnd.openxmlformats-officedocument.theme+xml"/>
${slideOverrides}
</Types>`
  );

  zip.folder("_rels").file(
    ".rels",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="ppt/presentation.xml"/>
</Relationships>`
  );

  const sldIdLst = slides
    .map((_, idx) => `    <p:sldId id="${256 + idx}" r:id="rId${idx + 2}"/>`)
    .join("\n");

  const presRels = [
    `  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster" Target="slideMasters/slideMaster1.xml"/>`,
    ...slides.map(
      (_, idx) => `  <Relationship Id="rId${idx + 2}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide${idx + 1}.xml"/>`
    ),
  ].join("\n");

  const pptDir = zip.folder("ppt");
  pptDir.file(
    "presentation.xml",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:presentation xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"
                xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"
                xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">
  <p:sldMasterIdLst><p:sldMasterId id="2147483648" r:id="rId1"/></p:sldMasterIdLst>
  <p:sldIdLst>
${sldIdLst}
  </p:sldIdLst>
  <p:sldSz cx="12192000" cy="6858000"/>
  <p:notesSz cx="6858000" cy="9144000"/>
</p:presentation>`
  );

  pptDir.folder("_rels").file(
    "presentation.xml.rels",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
${presRels}
</Relationships>`
  );

  pptDir.folder("theme").file(
    "theme1.xml",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<a:theme xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" name="DPSir Flagship">
  <a:themeElements>
    <a:clrScheme name="DPSir">
      <a:dk1><a:srgbClr val="0F172A"/></a:dk1>
      <a:lt1><a:srgbClr val="FFFFFF"/></a:lt1>
      <a:dk2><a:srgbClr val="1E3A8A"/></a:dk2>
      <a:lt2><a:srgbClr val="F8FAFC"/></a:lt2>
      <a:accent1><a:srgbClr val="1D4ED8"/></a:accent1>
      <a:accent2><a:srgbClr val="0284C7"/></a:accent2>
      <a:accent3><a:srgbClr val="F59E0B"/></a:accent3>
      <a:accent4><a:srgbClr val="10B981"/></a:accent4>
      <a:accent5><a:srgbClr val="6366F1"/></a:accent5>
      <a:accent6><a:srgbClr val="64748B"/></a:accent6>
      <a:hlink><a:srgbClr val="1D4ED8"/></a:hlink>
      <a:folHlink><a:srgbClr val="1E40AF"/></a:folHlink>
    </a:clrScheme>
    <a:fontScheme name="DPSir">
      <a:majorFont><a:latin typeface="Microsoft YaHei"/><a:ea typeface="Microsoft YaHei"/><a:cs typeface="Microsoft YaHei"/></a:majorFont>
      <a:minorFont><a:latin typeface="Microsoft YaHei"/><a:ea typeface="Microsoft YaHei"/><a:cs typeface="Microsoft YaHei"/></a:minorFont>
    </a:fontScheme>
    <a:fmtScheme name="DPSir">
      <a:fillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:fillStyleLst>
      <a:lnStyleLst><a:ln w="9525"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln><a:ln w="25400"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln><a:ln w="38100"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln></a:lnStyleLst>
      <a:effectStyleLst><a:effectStyle><a:effectLst/></a:effectStyle><a:effectStyle><a:effectLst/></a:effectStyle><a:effectStyle><a:effectLst/></a:effectStyle></a:effectStyleLst>
      <a:bgFillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:bgFillStyleLst>
    </a:fmtScheme>
  </a:themeElements>
</a:theme>`
  );

  const mastersDir = pptDir.folder("slideMasters");
  mastersDir.file(
    "slideMaster1.xml",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:sldMaster xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"
             xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"
             xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">
  <p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/></p:spTree></p:cSld>
  <p:clrMap bg1="lt1" tx1="dk1" bg2="lt2" tx2="dk2" accent1="accent1" accent2="accent2" accent3="accent3" accent4="accent4" accent5="accent5" accent6="accent6" hlink="hlink" folHlink="folHlink"/>
  <p:sldLayoutIdLst><p:sldLayoutId id="2147483649" r:id="rId1"/></p:sldLayoutIdLst>
</p:sldMaster>`
  );
  mastersDir.folder("_rels").file(
    "slideMaster1.xml.rels",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout1.xml"/>
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/theme" Target="../theme/theme1.xml"/>
</Relationships>`
  );

  const layoutsDir = pptDir.folder("slideLayouts");
  layoutsDir.file(
    "slideLayout1.xml",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:sldLayout xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"
             xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"
             xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" type="blank" preserve="1">
  <p:cSld name="Blank"><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/></p:spTree></p:cSld>
  <p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr>
</p:sldLayout>`
  );
  layoutsDir.folder("_rels").file(
    "slideLayout1.xml.rels",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster" Target="../slideMasters/slideMaster1.xml"/>
</Relationships>`
  );

  const slidesDir = pptDir.folder("slides");
  const slideRelsDir = slidesDir.folder("_rels");
  const slideRelXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout1.xml"/>
</Relationships>`;

  slides.forEach((slide, idx) => {
    const n = idx + 1;
    slidesDir.file(`slide${n}.xml`, buildPptSlideXml(slide, n, total));
    slideRelsDir.file(`slide${n}.xml.rels`, slideRelXml);
  });

  return zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" });
}

/* ============================================================================
   Native .pdf Builder (Magazine-grade CJK Typography via offline headless Chromium/Edge)
   ============================================================================ */

function renderInlineMdHtml(text = "") {
  let out = escapeHtml(text);
  out = out.replace(/`([^`]+)`/g, "<code>$1</code>");
  out = out.replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>");
  out = out.replace(/\*(.+?)\*/g, "<em>$1</em>");
  return out;
}

function buildPrintablePdfHtml({ title = "", content = "", headers = null, rows = null } = {}) {
  const parts = [];
  const lines = String(content || "").split(/\r?\n/);
  let i = 0;

  while (i < lines.length) {
    const trimmed = lines[i].trim();
    if (!trimmed) {
      i += 1;
      continue;
    }
    // Fenced code block
    if (trimmed.startsWith("```")) {
      const codeLines = [];
      i += 1;
      while (i < lines.length && !lines[i].trim().startsWith("```")) {
        codeLines.push(lines[i]);
        i += 1;
      }
      if (i < lines.length) i += 1;
      parts.push(`<pre><code>${escapeHtml(codeLines.join("\n"))}</code></pre>`);
      continue;
    }
    // Markdown pipe table
    if (trimmed.includes("|") && i + 1 < lines.length && /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)+\|?\s*$/.test(lines[i + 1])) {
      const tableRows = [];
      while (i < lines.length && lines[i].trim().includes("|")) {
        const cells = lines[i]
          .trim()
          .replace(/^\|/, "")
          .replace(/\|$/, "")
          .split("|")
          .map((c) => c.trim());
        if (!cells.every((c) => /^:?-{2,}:?$/.test(c))) tableRows.push(cells);
        i += 1;
      }
      if (tableRows.length) {
        const headCells = tableRows[0].map((c) => `<th>${renderInlineMdHtml(c)}</th>`).join("");
        const bodyRows = tableRows
          .slice(1)
          .map((r) => `<tr>${r.map((c) => `<td>${renderInlineMdHtml(c)}</td>`).join("")}</tr>`)
          .join("");
        parts.push(`<table><thead><tr>${headCells}</tr></thead><tbody>${bodyRows}</tbody></table>`);
      }
      continue;
    }
    // Unordered list
    if (/^[-*•]\s+/.test(trimmed)) {
      const items = [];
      while (i < lines.length && /^[-*•]\s+/.test(lines[i].trim())) {
        items.push(`<li>${renderInlineMdHtml(lines[i].trim().replace(/^[-*•]\s+/, ""))}</li>`);
        i += 1;
      }
      parts.push(`<ul>${items.join("")}</ul>`);
      continue;
    }
    // Ordered list
    if (/^\d+[.)、]\s+/.test(trimmed)) {
      const items = [];
      while (i < lines.length && /^\d+[.)、]\s+/.test(lines[i].trim())) {
        items.push(`<li>${renderInlineMdHtml(lines[i].trim().replace(/^\d+[.)、]\s+/, ""))}</li>`);
        i += 1;
      }
      parts.push(`<ol>${items.join("")}</ol>`);
      continue;
    }
    // Blockquote
    if (trimmed.startsWith(">")) {
      const qLines = [];
      while (i < lines.length && lines[i].trim().startsWith(">")) {
        qLines.push(renderInlineMdHtml(lines[i].trim().replace(/^>\s?/, "")));
        i += 1;
      }
      parts.push(`<blockquote>${qLines.join("<br/>")}</blockquote>`);
      continue;
    }
    const h1 = trimmed.match(/^#\s+(.+)/);
    const h2 = trimmed.match(/^##\s+(.+)/);
    const h3 = trimmed.match(/^###+\s+(.+)/);
    if (h1) parts.push(`<h1>${renderInlineMdHtml(h1[1])}</h1>`);
    else if (h2) parts.push(`<h2>${renderInlineMdHtml(h2[1])}</h2>`);
    else if (h3) parts.push(`<h3>${renderInlineMdHtml(h3[1])}</h3>`);
    else if (/^-{3,}$/.test(trimmed)) parts.push("<hr/>");
    else parts.push(`<p>${renderInlineMdHtml(trimmed)}</p>`);
    i += 1;
  }

  if ((Array.isArray(headers) && headers.length) || (Array.isArray(rows) && rows.length)) {
    const th = Array.isArray(headers) && headers.length
      ? `<thead><tr>${headers.map((h) => `<th>${renderInlineMdHtml(String(h ?? ""))}</th>`).join("")}</tr></thead>`
      : "";
    const tb = Array.isArray(rows) && rows.length
      ? `<tbody>${rows.map((r) => `<tr>${(Array.isArray(r) ? r : [r]).map((c) => `<td>${renderInlineMdHtml(String(c ?? ""))}</td>`).join("")}</tr>`).join("")}</tbody>`
      : "";
    parts.push(`<table>${th}${tb}</table>`);
  }

  if (!parts.length) {
    parts.push("<p>（空文档）</p>");
  }

  const safeTitle = escapeHtml(stripMdInline(title) || "整理文档");
  const dateStr = new Date().toISOString().slice(0, 10);

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8" />
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline';" />
<title>${safeTitle}</title>
<style>
  @page { size: A4; margin: 18mm 16mm 18mm 16mm; }
  * { box-sizing: border-box; }
  body {
    margin: 0;
    font-family: "Microsoft YaHei", "PingFang SC", "Noto Sans CJK SC", "Segoe UI", sans-serif;
    font-size: 10.5pt;
    line-height: 1.72;
    color: #1e293b;
    background: #ffffff;
  }
  .doc-banner {
    padding: 14px 18px;
    margin-bottom: 18px;
    border-radius: 10px;
    background: linear-gradient(135deg, #eff6ff 0%, #f8fafc 100%);
    border: 1px solid #bfdbfe;
    border-left: 4px solid #f59e0b;
  }
  .doc-title {
    margin: 0;
    font-size: 18pt;
    font-weight: 800;
    color: #0f172a;
    line-height: 1.3;
  }
  .doc-meta {
    margin-top: 6px;
    font-size: 8.8pt;
    color: #64748b;
  }
  h1 { font-size: 14.5pt; color: #1e3a8a; border-bottom: 1.5px solid #dbeafe; padding-bottom: 5px; margin: 20px 0 10px; page-break-after: avoid; }
  h2 { font-size: 12.5pt; color: #1d4ed8; margin: 16px 0 8px; page-break-after: avoid; }
  h3 { font-size: 11pt; color: #334155; margin: 13px 0 6px; page-break-after: avoid; }
  p { margin: 0 0 9px; text-align: justify; word-break: break-word; }
  ul, ol { margin: 0 0 10px; padding-left: 22px; }
  li { margin-bottom: 4px; }
  blockquote {
    margin: 10px 0;
    padding: 8px 13px;
    background: #f8fafc;
    border-left: 3px solid #2563eb;
    color: #475569;
    border-radius: 0 6px 6px 0;
  }
  code {
    font-family: Consolas, "Courier New", monospace;
    font-size: 9.2pt;
    background: #f1f5f9;
    color: #0f172a;
    padding: 1px 5px;
    border-radius: 4px;
  }
  pre {
    background: #f8fafc;
    border: 1px solid #e2e8f0;
    border-radius: 8px;
    padding: 10px 12px;
    overflow: hidden;
    white-space: pre-wrap;
    word-break: break-word;
    font-size: 9pt;
    line-height: 1.5;
    margin: 10px 0;
  }
  pre code { background: transparent; padding: 0; }
  table {
    width: 100%;
    border-collapse: collapse;
    margin: 12px 0;
    font-size: 9.5pt;
    page-break-inside: auto;
  }
  tr { page-break-inside: avoid; }
  th, td {
    border: 1px solid #cbd5e1;
    padding: 6px 9px;
    text-align: left;
    vertical-align: top;
    word-break: break-word;
  }
  th {
    background: #eff6ff;
    color: #1e3a8a;
    font-weight: 700;
  }
  tbody tr:nth-child(even) { background: #f8fafc; }
  hr { border: none; border-top: 1px solid #e2e8f0; margin: 14px 0; }
</style>
</head>
<body>
  <div class="doc-banner">
    <div class="doc-title">${safeTitle}</div>
    <div class="doc-meta">DPSir 智云盘 · 网盘智能体生成 · ${dateStr}</div>
  </div>
  ${parts.join("\n  ")}
</body>
</html>`;
}

function findHeadlessBrowserExecutable() {
  const candidates = process.platform === "win32"
    ? [
        process.env.AGENT_PDF_BROWSER,
        "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
        "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
        "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
        "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
      ]
    : process.platform === "darwin"
      ? [
          process.env.AGENT_PDF_BROWSER,
          "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
          "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
        ]
      : [
          process.env.AGENT_PDF_BROWSER,
          "/usr/bin/microsoft-edge",
          "/usr/bin/google-chrome",
          "/usr/bin/chromium",
          "/usr/bin/chromium-browser",
        ];

  for (const bin of candidates) {
    if (bin && fs.existsSync(bin)) return bin;
  }
  return "";
}

/**
 * Build a crisp CJK-capable .pdf Buffer via offline headless Edge/Chrome with strict timeout & queue guard.
 */
async function buildPdfBuffer(payload = {}) {
  const browserBin = findHeadlessBrowserExecutable();
  if (!browserBin) {
    throw Object.assign(
      new Error("当前主机未检测到 Edge/Chrome 无头打印组件，暂无法直接生成 PDF。可改为生成 .docx（Word）文档后导出 PDF。"),
      { status: 501, code: "PDF_ENGINE_MISSING" }
    );
  }

  return runSerializedPdfRender(async () => {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "dpsir-agent-pdf-"));
    const profileDir = path.join(tmpDir, "profile");
    const htmlFile = path.join(tmpDir, "doc.html");
    const pdfFile = path.join(tmpDir, "doc.pdf");
    try {
      await fsp.writeFile(htmlFile, buildPrintablePdfHtml(payload), "utf8");
      const fileUri = "file:///" + htmlFile.replace(/\\/g, "/");
      await new Promise((resolve, reject) => {
        const child = spawn(
          browserBin,
          [
            "--headless=new",
            "--disable-gpu",
            "--no-first-run",
            "--no-default-browser-check",
            "--disable-background-networking",
            "--disable-extensions",
            "--no-pdf-header-footer",
            `--user-data-dir=${profileDir}`,
            `--print-to-pdf=${pdfFile}`,
            fileUri,
          ],
          { stdio: "ignore", windowsHide: true }
        );
        let settled = false;
        const timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          try { child.kill("SIGKILL"); } catch {}
          reject(Object.assign(new Error("PDF 排版渲染超时（>25 秒），已自动中止以保证系统稳定"), { status: 504, code: "PDF_TIMEOUT" }));
        }, PDF_RENDER_TIMEOUT_MS);

        child.on("error", (err) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          reject(err);
        });
        child.on("exit", (code) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          if (code === 0 || fs.existsSync(pdfFile)) resolve();
          else reject(new Error(`PDF 渲染进程异常退出 (code=${code})`));
        });
      });

      const buf = await fsp.readFile(pdfFile);
      if (!buf || buf.length < 16 || buf.subarray(0, 5).toString("ascii") !== "%PDF-") {
        throw new Error("生成的 PDF 文件校验失败，请重试");
      }
      return buf;
    } finally {
      await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    }
  });
}

function buildCsvBuffer({ headers = null, rows = null, content = "" } = {}) {
  const esc = (v) => {
    const s = String(v == null ? "" : v);
    return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const lines = [];
  if (Array.isArray(headers) && headers.length) {
    lines.push(headers.map(esc).join(","));
  }
  if (Array.isArray(rows) && rows.length) {
    for (const r of rows) {
      if (Array.isArray(r)) lines.push(r.map(esc).join(","));
      else if (r && typeof r === "object") {
        const cols = Array.isArray(headers) && headers.length ? headers : Object.keys(r);
        lines.push(cols.map((k) => esc(r[k])).join(","));
      }
    }
  } else if (content) {
    lines.push(String(content));
  }
  // UTF-8 BOM so Excel opens Chinese CSV cleanly without garbled text
  return Buffer.from("\uFEFF" + lines.join("\r\n"), "utf8");
}

/**
 * Generate a file buffer according to extension (.xlsx / .docx / .pptx / .pdf / .md / .txt / .csv / .json).
 */
async function buildAgentDocumentBuffer(filePath, payload = {}) {
  const ext = path.extname(String(filePath || "")).toLowerCase();
  if (ext === ".xlsx") {
    return buildXlsxBuffer(payload);
  }
  if (ext === ".docx") {
    return buildDocxBuffer(payload);
  }
  if (ext === ".pptx") {
    return buildPptxBuffer(payload);
  }
  if (ext === ".pdf") {
    return buildPdfBuffer(payload);
  }
  if (ext === ".csv") {
    return buildCsvBuffer(payload);
  }
  if (ext === ".json") {
    const raw = payload.data !== undefined
      ? JSON.stringify(payload.data, null, 2)
      : (typeof payload.content === "string" ? payload.content : JSON.stringify(payload, null, 2));
    return Buffer.from(raw, "utf8");
  }
  // .md / .txt / default text
  const header = payload.title && ext === ".md" && !String(payload.content || "").trim().startsWith("#")
    ? `# ${String(payload.title).trim()}\n\n`
    : "";
  return Buffer.from(`${header}${String(payload.content || "")}`, "utf8");
}

module.exports = {
  buildXlsxBuffer,
  buildDocxBuffer,
  buildPptxBuffer,
  buildPdfBuffer,
  buildCsvBuffer,
  buildAgentDocumentBuffer,
};
