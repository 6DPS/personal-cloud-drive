"use strict";

const fs = require("fs");
const fsp = require("fs/promises");
const os = require("os");
const path = require("path");
const { spawn } = require("child_process");
const XLSX = require("xlsx");
const JSZip = require("jszip");
let katex = null;
try {
  katex = require("katex");
} catch {}

const MAX_PPTX_SLIDES = 40;
const MAX_EMBEDDED_IMAGES_PER_DOC = 10;
const PDF_RENDER_TIMEOUT_MS = Number(process.env.AGENT_PDF_TIMEOUT_MS || 25000);

// Serialize headless PDF renders (max 1 concurrent) so parallel calls never spike RAM/CPU
let pdfRenderTail = Promise.resolve();
function runSerializedPdfRender(fn) {
  const next = pdfRenderTail.then(fn, fn);
  pdfRenderTail = next.catch(() => {});
  return next;
}

/**
 * Strip illegal XML 1.0 control chars and unpaired UTF-16 surrogates so Word/PPT/Excel/PDF
 * NEVER suffer mojibake or "corrupted file" errors on arbitrary AI responses.
 */
function sanitizeDocumentText(text = "") {
  const s = String(text == null ? "" : text);
  let out = "";
  for (let i = 0; i < s.length; i += 1) {
    const code = s.charCodeAt(i);
    // Strip NUL and illegal XML 1.0 control chars (keep \t=9, \n=10, \r=13)
    if (
      (code <= 0x08) ||
      code === 0x0b ||
      code === 0x0c ||
      (code >= 0x0e && code <= 0x1f) ||
      code === 0xfffe ||
      code === 0xffff
    ) {
      continue;
    }
    // Validate UTF-16 surrogate pairs (emojis / rare CJK Extension B)
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < s.length ? s.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        out += s[i] + s[i + 1];
        i += 1;
      }
      continue;
    }
    if (code >= 0xdc00 && code <= 0xdfff) {
      continue;
    }
    out += s[i];
  }
  return out.replace(/&nbsp;/gi, " ").replace(/&ensp;|&emsp;/gi, " ");
}

function normalizeAiHtmlBreaks(text = "", replacement = " ") {
  return sanitizeDocumentText(text).replace(/<br\s*\/?>/gi, replacement);
}

function escapeXml(text = "") {
  return sanitizeDocumentText(text)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function escapeHtml(text = "") {
  return sanitizeDocumentText(text)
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

function stripMdInline(s = "") {
  return String(s == null ? "" : s)
    .replace(/\*\*(.+?)\*\*/g, "$1")
    .replace(/__(.+?)__/g, "$1")
    .replace(/\*(.+?)\*/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .trim();
}

function mimeToExt(mime = "") {
  const m = String(mime || "").toLowerCase();
  if (m.includes("png")) return "png";
  if (m.includes("gif")) return "gif";
  if (m.includes("bmp")) return "bmp";
  if (m.includes("webp")) return "webp";
  return "jpeg";
}

function extToContentType(ext = "") {
  const e = String(ext || "").toLowerCase().replace(/^\./, "");
  if (e === "png") return "image/png";
  if (e === "gif") return "image/gif";
  if (e === "bmp") return "image/bmp";
  if (e === "webp") return "image/webp";
  return "image/jpeg";
}

/**
 * Pure-JS zero-dependency binary header parser for PNG / JPEG / GIF / BMP / WebP dimensions.
 */
function probeImageDimensions(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 24) return { width: 1200, height: 800 };
  // PNG: 89 50 4E 47 0D 0A 1A 0A, IHDR width@16, height@20
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
    const w = buf.readUInt32BE(16);
    const h = buf.readUInt32BE(20);
    if (w > 0 && h > 0) return { width: w, height: h };
  }
  // GIF: GIF87a / GIF89a
  if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46) {
    const w = buf.readUInt16LE(6);
    const h = buf.readUInt16LE(8);
    if (w > 0 && h > 0) return { width: w, height: h };
  }
  // BMP: BM
  if (buf[0] === 0x42 && buf[1] === 0x4d && buf.length >= 26) {
    const w = Math.abs(buf.readInt32LE(18));
    const h = Math.abs(buf.readInt32LE(22));
    if (w > 0 && h > 0) return { width: w, height: h };
  }
  // JPEG: FF D8 ... SOF0..SOF3
  if (buf[0] === 0xff && buf[1] === 0xd8) {
    let offset = 2;
    while (offset + 9 < buf.length) {
      if (buf[offset] !== 0xff) {
        offset += 1;
        continue;
      }
      let marker = buf[offset + 1];
      while (marker === 0xff && offset + 2 < buf.length) {
        offset += 1;
        marker = buf[offset + 1];
      }
      if (marker === 0xd9 || marker === 0xda) break;
      const segLen = buf.readUInt16BE(offset + 2);
      if (segLen < 2) break;
      if (
        (marker >= 0xc0 && marker <= 0xc3) ||
        (marker >= 0xc5 && marker <= 0xc7) ||
        (marker >= 0xc9 && marker <= 0xcb) ||
        (marker >= 0xcd && marker <= 0xcf)
      ) {
        const h = buf.readUInt16BE(offset + 5);
        const w = buf.readUInt16BE(offset + 7);
        if (w > 0 && h > 0) return { width: w, height: h };
        break;
      }
      offset += 2 + segLen;
    }
  }
  // WebP: RIFF....WEBP
  if (buf.subarray(0, 4).toString("ascii") === "RIFF" && buf.subarray(8, 12).toString("ascii") === "WEBP") {
    const chunk = buf.subarray(12, 16).toString("ascii");
    if (chunk === "VP8X" && buf.length >= 30) {
      const w = 1 + buf.readUIntLE(24, 3);
      const h = 1 + buf.readUIntLE(27, 3);
      if (w > 0 && h > 0) return { width: w, height: h };
    } else if (chunk === "VP8 " && buf.length >= 30) {
      const w = buf.readUInt16LE(26) & 0x3fff;
      const h = buf.readUInt16LE(28) & 0x3fff;
      if (w > 0 && h > 0) return { width: w, height: h };
    } else if (chunk === "VP8L" && buf.length >= 25) {
      const bits = buf.readUInt32LE(21);
      const w = (bits & 0x3fff) + 1;
      const h = ((bits >> 14) & 0x3fff) + 1;
      if (w > 0 && h > 0) return { width: w, height: h };
    }
  }
  return { width: 1200, height: 800 };
}

function fitDimensions(srcW, srcH, maxW, maxH) {
  const w = Math.max(1, Number(srcW) || 1200);
  const h = Math.max(1, Number(srcH) || 800);
  const scale = Math.min(maxW / w, maxH / h);
  return {
    width: Math.max(1, Math.round(w * scale)),
    height: Math.max(1, Math.round(h * scale)),
  };
}

async function resolveSafeImageEntry(resolver, imgPath, caption = "") {
  if (typeof resolver !== "function" || !imgPath) return null;
  try {
    const res = await resolver(String(imgPath).trim());
    if (!res || !Buffer.isBuffer(res.buffer) || res.buffer.length < 12) return null;
    const dims = probeImageDimensions(res.buffer);
    const mimeType = res.mimeType || "image/jpeg";
    const ext = mimeToExt(mimeType);
    return {
      path: String(imgPath).trim(),
      caption: String(caption || res.caption || "").trim(),
      buffer: res.buffer,
      mimeType,
      ext,
      width: dims.width,
      height: dims.height,
      dataUrl: res.dataUrl || `data:${mimeType};base64,${res.buffer.toString("base64")}`,
    };
  } catch {
    return null;
  }
}

/* ============================================================================
   1. Upgraded .xlsx Builder (Styled Header, Frozen Top Row, AutoFilter, Zebra)
   ============================================================================ */

function buildStyledXlsxStylesXml() {
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <fonts count="3">
    <font><sz val="10.5"/><color rgb="FF1E293B"/><name val="Microsoft YaHei"/></font>
    <font><b/><sz val="11"/><color rgb="FFFFFFFF"/><name val="Microsoft YaHei"/></font>
    <font><sz val="10.5"/><color rgb="FF0F172A"/><name val="Microsoft YaHei"/></font>
  </fonts>
  <fills count="4">
    <fill><patternFill patternType="none"/></fill>
    <fill><patternFill patternType="gray125"/></fill>
    <fill><patternFill patternType="solid"><fgColor rgb="FF1E3A8A"/><bgColor indexed="64"/></patternFill></fill>
    <fill><patternFill patternType="solid"><fgColor rgb="FFF8FAFC"/><bgColor indexed="64"/></patternFill></fill>
  </fills>
  <borders count="3">
    <border><left/><right/><top/><bottom/><diagonal/></border>
    <border>
      <left style="thin"><color rgb="FFCBD5E1"/></left>
      <right style="thin"><color rgb="FFCBD5E1"/></right>
      <top style="thin"><color rgb="FF1E3A8A"/></top>
      <bottom style="medium"><color rgb="FF1E3A8A"/></bottom>
      <diagonal/>
    </border>
    <border>
      <left style="thin"><color rgb="FFE2E8F0"/></left>
      <right style="thin"><color rgb="FFE2E8F0"/></right>
      <top style="thin"><color rgb="FFE2E8F0"/></top>
      <bottom style="thin"><color rgb="FFE2E8F0"/></bottom>
      <diagonal/>
    </border>
  </borders>
  <cellStyleXfs count="1">
    <xf numFmtId="0" fontId="0" fillId="0" borderId="0"/>
  </cellStyleXfs>
  <cellXfs count="6">
    <xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>
    <xf numFmtId="0" fontId="1" fillId="2" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1">
      <alignment horizontal="center" vertical="center" wrapText="1"/>
    </xf>
    <xf numFmtId="0" fontId="0" fillId="0" borderId="2" xfId="0" applyFont="1" applyBorder="1" applyAlignment="1">
      <alignment horizontal="left" vertical="center" wrapText="1"/>
    </xf>
    <xf numFmtId="0" fontId="0" fillId="3" borderId="2" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1">
      <alignment horizontal="left" vertical="center" wrapText="1"/>
    </xf>
    <xf numFmtId="0" fontId="2" fillId="0" borderId="2" xfId="0" applyFont="1" applyBorder="1" applyAlignment="1">
      <alignment horizontal="right" vertical="center" wrapText="1"/>
    </xf>
    <xf numFmtId="0" fontId="2" fillId="3" borderId="2" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1">
      <alignment horizontal="right" vertical="center" wrapText="1"/>
    </xf>
  </cellXfs>
  <cellStyles count="1">
    <cellStyle name="Normal" xfId="0" builtinId="0"/>
  </cellStyles>
</styleSheet>`;
}

function colIndexToLetter(index) {
  let n = index + 1;
  let s = "";
  while (n > 0) {
    const r = (n - 1) % 26;
    s = String.fromCharCode(65 + r) + s;
    n = Math.floor((n - 1) / 26);
  }
  return s || "A";
}

function enhanceXlsxSheetXml(xml, rowCount, colCount, isFirstSheet) {
  let out = String(xml || "");
  if (rowCount > 1) {
    const freezeView = `<sheetViews><sheetView${isFirstSheet ? ' tabSelected="1"' : ""} workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>`;
    if (/<sheetViews>[\s\S]*?<\/sheetViews>/.test(out)) {
      out = out.replace(/<sheetViews>[\s\S]*?<\/sheetViews>/, freezeView);
    } else if (/<dimension[^>]*\/>/.test(out)) {
      out = out.replace(/(<dimension[^>]*\/>)/, `$1${freezeView}`);
    } else {
      out = out.replace(/(<worksheet[^>]*>)/, `$1${freezeView}`);
    }
  }

  // Style each row and its cells
  out = out.replace(/<row\b([^>]*)>([\s\S]*?)<\/row>/g, (full, attrs, inner) => {
    const rMatch = attrs.match(/\br="(\d+)"/);
    const rowNum = rMatch ? Number(rMatch[1]) : 0;
    if (!rowNum) return full;
    const isHeader = rowNum === 1;
    const isZebra = !isHeader && rowNum % 2 === 1;
    const rowHt = isHeader ? ' ht="27" customHeight="1"' : ' ht="22" customHeight="1"';
    const cleanAttrs = attrs.replace(/\s+(?:ht|customHeight)="[^"]*"/g, "");
    const styledInner = inner.replace(/<c\b([^>]*?)(\/?)>/g, (cFull, cAttrs, selfClose) => {
      const isNum = /\bt="n"/.test(cAttrs) || (!/\bt="/.test(cAttrs) && !isHeader);
      const styleIdx = isHeader ? 1 : isNum ? (isZebra ? 5 : 4) : (isZebra ? 3 : 2);
      const stripped = cAttrs.replace(/\s+s="\d+"/, "");
      return `<c${stripped} s="${styleIdx}"${selfClose}>`;
    });
    return `<row${cleanAttrs}${rowHt}>${styledInner}</row>`;
  });

  // Add AutoFilter on multi-row multi-col sheets
  if (rowCount >= 2 && colCount >= 2 && !/<autoFilter\b/.test(out)) {
    const lastCol = colIndexToLetter(colCount - 1);
    const autoFilter = `<autoFilter ref="A1:${lastCol}${rowCount}"/>`;
    if (/<\/sheetData>/.test(out)) {
      out = out.replace("</sheetData>", `</sheetData>${autoFilter}`);
    }
  }
  return out;
}

/**
 * Build a real, polished .xlsx Buffer with multi-sheet support, themed header, frozen pane, AutoFilter & zebra rows.
 */
async function buildXlsxBuffer({ title = "", sheets = null, headers = null, rows = null, content = "" } = {}) {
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
  const sheetDims = [];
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

    const maxCols = Math.max(...aoa.map((r) => r.length), 1);
    sheetDims.push({ rows: aoa.length, cols: maxCols });

    const ws = XLSX.utils.aoa_to_sheet(aoa);
    const colWidths = [];
    for (const r of aoa) {
      for (let c = 0; c < r.length; c += 1) {
        const w = Math.min(48, Math.max(11, Math.ceil(estimateDisplayWidth(r[c]) + 4)));
        if (!colWidths[c] || w > colWidths[c].wch) {
          colWidths[c] = { wch: w };
        }
      }
    }
    ws["!cols"] = colWidths;
    XLSX.utils.book_append_sheet(wb, ws, name);
  }

  const rawBuf = XLSX.write(wb, { type: "buffer", bookType: "xlsx" });
  try {
    const zip = await JSZip.loadAsync(rawBuf);
    zip.file("xl/styles.xml", buildStyledXlsxStylesXml());
    for (let i = 0; i < sheetDims.length; i += 1) {
      const sheetPath = `xl/worksheets/sheet${i + 1}.xml`;
      const f = zip.file(sheetPath);
      if (f) {
        const xml = await f.async("string");
        zip.file(sheetPath, enhanceXlsxSheetXml(xml, sheetDims[i].rows, sheetDims[i].cols, i === 0));
      }
    }
    return await zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" });
  } catch {
    return rawBuf;
  }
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

/* ============================================================================
   2. Upgraded .docx Builder (Rich Inline Runs, Styles/Outline, Header/Footer,
      Modern & Academic Templates, Tables with Repeat Header, Embedded Images)
   ============================================================================ */

function parseInlineMarkdownSegments(text = "") {
  const src = String(text == null ? "" : text);
  const segments = [];
  const tokenRe = /(\*\*[^*]+?\*\*|__[^_]+?__|`[^`]+?`|\*[^*\n]+?\*)/g;
  let lastIndex = 0;
  let match;
  while ((match = tokenRe.exec(src)) !== null) {
    if (match.index > lastIndex) {
      segments.push({ text: src.slice(lastIndex, match.index) });
    }
    const raw = match[0];
    if ((raw.startsWith("**") && raw.endsWith("**")) || (raw.startsWith("__") && raw.endsWith("__"))) {
      segments.push({ text: raw.slice(2, -2), bold: true });
    } else if (raw.startsWith("`") && raw.endsWith("`")) {
      segments.push({ text: raw.slice(1, -1), code: true });
    } else if (raw.startsWith("*") && raw.endsWith("*")) {
      segments.push({ text: raw.slice(1, -1), italic: true });
    } else {
      segments.push({ text: raw });
    }
    lastIndex = match.index + raw.length;
  }
  if (lastIndex < src.length) {
    segments.push({ text: src.slice(lastIndex) });
  }
  return segments.length ? segments : [{ text: "" }];
}

function buildDocxRunXml(text, {
  font = "Microsoft YaHei",
  asciiFont = "",
  sizeHalfPt = 21,
  color = "1F2937",
  bold = false,
  italic = false,
  code = false,
  plain = false,
} = {}) {
  const latin = code ? "Consolas" : (asciiFont || font);
  const ea = code ? "Microsoft YaHei" : font;
  const rPr = [
    `<w:rFonts w:ascii="${escapeXml(latin)}" w:hAnsi="${escapeXml(latin)}" w:eastAsia="${escapeXml(ea)}" w:cs="${escapeXml(ea)}" w:hint="eastAsia"/>`,
    `<w:sz w:val="${code && !plain ? Math.max(18, sizeHalfPt - 2) : sizeHalfPt}"/>`,
    `<w:szCs w:val="${code && !plain ? Math.max(18, sizeHalfPt - 2) : sizeHalfPt}"/>`,
    `<w:color w:val="${plain ? "000000" : (code ? "0F172A" : color)}"/>`,
  ];
  if (bold) rPr.push("<w:b/>");
  if (italic) rPr.push("<w:i/>");
  if (code && !plain) rPr.push(`<w:shd w:val="clear" w:color="auto" w:fill="F1F5F9"/>`);
  return `<w:r><w:rPr>${rPr.join("")}</w:rPr><w:t xml:space="preserve">${escapeXml(normalizeAiHtmlBreaks(text, " "))}</w:t></w:r>`;
}

function buildDocxParagraphXml(text, opts = {}) {
  const {
    styleId = "",
    outlineLvl = null,
    bold = false,
    italic = false,
    sizeHalfPt = 21,
    color = "1F2937",
    font = "Microsoft YaHei",
    asciiFont = "",
    spacingBefore = 60,
    spacingAfter = 110,
    line = 340,
    indentLeft = 0,
    firstLineChars = 0,
    align = "",
    keepNext = false,
    shdFill = "",
    borderXml = "",
    parseInline = true,
    plain = false,
  } = opts;

  const pPr = [];
  if (styleId) pPr.push(`<w:pStyle w:val="${escapeXml(styleId)}"/>`);
  if (keepNext) pPr.push("<w:keepNext/>");
  if (borderXml && !plain) pPr.push(`<w:pBdr>${borderXml}</w:pBdr>`);
  if (shdFill && !plain) pPr.push(`<w:shd w:val="clear" w:color="auto" w:fill="${shdFill}"/>`);
  pPr.push(`<w:spacing w:before="${spacingBefore}" w:after="${spacingAfter}" w:line="${line}" w:lineRule="auto"/>`);
  if (indentLeft > 0 || firstLineChars > 0) {
    const indAttrs = [];
    if (indentLeft > 0) indAttrs.push(`w:left="${indentLeft}"`);
    if (firstLineChars > 0) indAttrs.push(`w:firstLineChars="${firstLineChars}" w:firstLine="${Math.round(firstLineChars * 2.1)}"`);
    pPr.push(`<w:ind ${indAttrs.join(" ")}/>`);
  }
  if (align) pPr.push(`<w:jc w:val="${align}"/>`);
  if (outlineLvl !== null && outlineLvl >= 0) pPr.push(`<w:outlineLvl w:val="${outlineLvl}"/>`);

  const runs = parseInline
    ? parseInlineMarkdownSegments(text).map((seg) =>
        buildDocxRunXml(seg.text, {
          font,
          asciiFont,
          sizeHalfPt,
          color: plain ? "000000" : color,
          bold: bold || Boolean(seg.bold),
          italic: italic || Boolean(seg.italic),
          code: Boolean(seg.code),
          plain,
        })
      )
    : [buildDocxRunXml(text, { font, asciiFont, sizeHalfPt, color: plain ? "000000" : color, bold, italic, plain })];

  return `<w:p><w:pPr>${pPr.join("")}</w:pPr>${runs.join("")}</w:p>`;
}

function buildDocxTableXml(tableRows = [], { academic = false, plain = false } = {}) {
  if (!tableRows.length) return "";
  const colCount = Math.max(...tableRows.map((r) => r.length), 1);
  const colWidthTwips = Math.max(1100, Math.floor(9020 / colCount));
  const tblBorders = plain
    ? `<w:tblBorders><w:top w:val="single" w:sz="4" w:color="333333"/><w:bottom w:val="single" w:sz="4" w:color="333333"/><w:left w:val="single" w:sz="4" w:color="333333"/><w:right w:val="single" w:sz="4" w:color="333333"/><w:insideH w:val="single" w:sz="4" w:color="666666"/><w:insideV w:val="single" w:sz="4" w:color="666666"/></w:tblBorders>`
    : academic
      ? `<w:tblBorders><w:top w:val="single" w:sz="12" w:color="111827"/><w:bottom w:val="single" w:sz="12" w:color="111827"/><w:left w:val="none"/><w:right w:val="none"/><w:insideH w:val="single" w:sz="4" w:color="D1D5DB"/><w:insideV w:val="none"/></w:tblBorders>`
      : `<w:tblBorders><w:top w:val="single" w:sz="8" w:color="93C5FD"/><w:bottom w:val="single" w:sz="8" w:color="93C5FD"/><w:left w:val="single" w:sz="4" w:color="CBD5E1"/><w:right w:val="single" w:sz="4" w:color="CBD5E1"/><w:insideH w:val="single" w:sz="4" w:color="E2E8F0"/><w:insideV w:val="single" w:sz="4" w:color="E2E8F0"/></w:tblBorders>`;
  const tblPr = `<w:tblPr><w:tblW w:w="9020" w:type="dxa"/><w:jc w:val="center"/>${tblBorders}</w:tblPr>`;
  const font = academic ? "SimSun" : "Microsoft YaHei";
  const rowsXml = tableRows
    .map((row, rowIdx) => {
      const isHeader = rowIdx === 0;
      const isZebra = !isHeader && !academic && !plain && rowIdx % 2 === 0;
      const trPr = `<w:trPr><w:cantSplit/>${isHeader ? "<w:tblHeader/>" : ""}</w:trPr>`;
      const cellsXml = Array.from({ length: colCount }, (_, cIdx) => {
        const val = row[cIdx] == null ? "" : String(row[cIdx]);
        const fill = plain ? "" : (isHeader ? (academic ? "F3F4F6" : "1E3A8A") : isZebra ? "F8FAFC" : "");
        const shd = fill ? `<w:shd w:val="clear" w:color="auto" w:fill="${fill}"/>` : "";
        const bdr = isHeader && academic && !plain
          ? `<w:tcBorders><w:bottom w:val="single" w:sz="8" w:color="111827"/></w:tcBorders>`
          : "";
        const tcPr = `<w:tcPr><w:tcW w:w="${colWidthTwips}" w:type="dxa"/>${shd}${bdr}<w:vAlign w:val="center"/><w:tcMar><w:top w:w="80" w:type="dxa"/><w:bottom w:w="80" w:type="dxa"/><w:left w:w="120" w:type="dxa"/><w:right w:w="120" w:type="dxa"/></w:tcMar></w:tcPr>`;
        return `<w:tc>${tcPr}${buildDocxParagraphXml(val, {
          bold: isHeader,
          sizeHalfPt: 20,
          color: plain ? "000000" : (isHeader ? (academic ? "111827" : "FFFFFF") : "1F2937"),
          font: isHeader && academic && !plain ? "SimHei" : font,
          asciiFont: academic && !plain ? "Times New Roman" : "Microsoft YaHei",
          spacingBefore: 25,
          spacingAfter: 25,
          line: 270,
          align: isHeader && !plain ? "center" : "left",
          plain,
        })}</w:tc>`;
      }).join("");
      return `<w:tr>${trPr}${cellsXml}</w:tr>`;
    })
    .join("");
  return `<w:tbl>${tblPr}${rowsXml}</w:tbl>`;
}

function buildDocxImageParagraphXml(rId, docPrId, img, academic = false) {
  // Max width 5.8 in (5303520 EMU), max height 4.1 in (3749040 EMU)
  const fitted = fitDimensions(img.width, img.height, 5303520, 3749040);
  const name = escapeXml(path.basename(img.path || `image${docPrId}.${img.ext}`));
  const drawing = `<w:p><w:pPr><w:spacing w:before="120" w:after="60"/><w:jc w:val="center"/>${img.caption ? "<w:keepNext/>" : ""}</w:pPr><w:r><w:drawing><wp:inline distT="0" distB="0" distL="0" distR="0" xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing"><wp:extent cx="${fitted.width}" cy="${fitted.height}"/><wp:effectExtent l="0" t="0" r="0" b="0"/><wp:docPr id="${docPrId}" name="${name}"/><wp:cNvGraphicFramePr><a:graphicFrameLocks xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" noChangeAspect="1"/></wp:cNvGraphicFramePr><a:graphic xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:pic xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:nvPicPr><pic:cNvPr id="${docPrId}" name="${name}"/><pic:cNvPicPr/></pic:nvPicPr><pic:blipFill><a:blip r:embed="${rId}"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill><pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="${fitted.width}" cy="${fitted.height}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r></w:p>`;
  if (!img.caption) return drawing;
  const captionXml = buildDocxParagraphXml(img.caption, {
    sizeHalfPt: 18,
    color: "64748B",
    italic: !academic,
    font: academic ? "SimSun" : "Microsoft YaHei",
    asciiFont: academic ? "Times New Roman" : "Microsoft YaHei",
    spacingBefore: 20,
    spacingAfter: 160,
    align: "center",
    parseInline: false,
  });
  return `${drawing}\n    ${captionXml}`;
}

function buildDocxStylesXml(academic = false, plain = false) {
  const bodyFont = academic && !plain ? "SimSun" : "Microsoft YaHei";
  const headFont = academic && !plain ? "SimHei" : "Microsoft YaHei";
  const latinFont = academic && !plain ? "Times New Roman" : "Microsoft YaHei";
  const h1Color = plain ? "000000" : (academic ? "111827" : "1E3A8A");
  const h2Color = plain ? "000000" : (academic ? "1F2937" : "1D4ED8");
  const h3Color = plain ? "000000" : (academic ? "374151" : "334155");
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:docDefaults>
    <w:rPrDefault><w:rPr><w:rFonts w:ascii="${latinFont}" w:hAnsi="${latinFont}" w:eastAsia="${bodyFont}" w:cs="${bodyFont}" w:hint="eastAsia"/><w:sz w:val="${academic && !plain ? 24 : 21}"/><w:szCs w:val="${academic && !plain ? 24 : 21}"/></w:rPr></w:rPrDefault>
  </w:docDefaults>
  <w:style w:type="paragraph" w:default="1" w:styleId="Normal">
    <w:name w:val="Normal"/>
    <w:pPr><w:spacing w:line="${academic && !plain ? 360 : 320}" w:lineRule="auto"/></w:pPr>
  </w:style>
  <w:style w:type="paragraph" w:styleId="Heading1">
    <w:name w:val="heading 1"/>
    <w:basedOn w:val="Normal"/>
    <w:next w:val="Normal"/>
    <w:pPr><w:keepNext/><w:spacing w:before="220" w:after="100"/><w:outlineLvl w:val="0"/></w:pPr>
    <w:rPr><w:rFonts w:ascii="${latinFont}" w:hAnsi="${latinFont}" w:eastAsia="${headFont}" w:cs="${headFont}" w:hint="eastAsia"/><w:b/><w:color w:val="${h1Color}"/><w:sz w:val="${plain ? 28 : 32}"/></w:rPr>
  </w:style>
  <w:style w:type="paragraph" w:styleId="Heading2">
    <w:name w:val="heading 2"/>
    <w:basedOn w:val="Normal"/>
    <w:next w:val="Normal"/>
    <w:pPr><w:keepNext/><w:spacing w:before="160" w:after="80"/><w:outlineLvl w:val="1"/></w:pPr>
    <w:rPr><w:rFonts w:ascii="${latinFont}" w:hAnsi="${latinFont}" w:eastAsia="${headFont}" w:cs="${headFont}" w:hint="eastAsia"/><w:b/><w:color w:val="${h2Color}"/><w:sz w:val="${plain ? 24 : 28}"/></w:rPr>
  </w:style>
  <w:style w:type="paragraph" w:styleId="Heading3">
    <w:name w:val="heading 3"/>
    <w:basedOn w:val="Normal"/>
    <w:next w:val="Normal"/>
    <w:pPr><w:keepNext/><w:spacing w:before="120" w:after="60"/><w:outlineLvl w:val="2"/></w:pPr>
    <w:rPr><w:rFonts w:ascii="${latinFont}" w:hAnsi="${latinFont}" w:eastAsia="${headFont}" w:cs="${headFont}" w:hint="eastAsia"/><w:b/><w:color w:val="${h3Color}"/><w:sz w:val="${plain ? 22 : 24}"/></w:rPr>
  </w:style>
</w:styles>`;
}

function buildDocxHeaderXml(titleText = "") {
  const label = escapeXml(stripMdInline(titleText) || "DPSir 智云盘文档");
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:hdr xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:p>
    <w:pPr><w:pBdr><w:bottom w:val="single" w:sz="4" w:space="4" w:color="E2E8F0"/></w:pBdr><w:jc w:val="right"/></w:pPr>
    <w:r><w:rPr><w:rFonts w:ascii="Microsoft YaHei" w:hAnsi="Microsoft YaHei" w:eastAsia="Microsoft YaHei"/><w:sz w:val="16"/><w:color w:val="94A3B8"/></w:rPr><w:t>${label}</w:t></w:r>
  </w:p>
</w:hdr>`;
}

function buildDocxFooterXml() {
  const fldRun = (txt) => `<w:r><w:rPr><w:rFonts w:ascii="Microsoft YaHei" w:hAnsi="Microsoft YaHei" w:eastAsia="Microsoft YaHei"/><w:sz w:val="17"/><w:color w:val="64748B"/></w:rPr><w:t xml:space="preserve">${txt}</w:t></w:r>`;
  const fldSimple = (instr) => `<w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText xml:space="preserve"> ${instr} </w:instrText></w:r><w:r><w:fldChar w:fldCharType="separate"/></w:r><w:r><w:rPr><w:rFonts w:ascii="Microsoft YaHei" w:hAnsi="Microsoft YaHei" w:eastAsia="Microsoft YaHei"/><w:sz w:val="17"/><w:color w:val="64748B"/></w:rPr><w:t>1</w:t></w:r><w:r><w:fldChar w:fldCharType="end"/></w:r>`;
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:ftr xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:p>
    <w:pPr><w:jc w:val="center"/></w:pPr>
    ${fldRun("第 ")}${fldSimple("PAGE")}${fldRun(" 页 / 共 ")}${fldSimple("NUMPAGES")}${fldRun(" 页")}
  </w:p>
</w:ftr>`;
}

/**
 * Build a polished, standards-compliant .docx Buffer (MS Word, WPS & mammoth) with zero extra deps.
 */
async function buildDocxBuffer({
  title = "",
  subtitle = "",
  content = "",
  style = "modern",
  headers = null,
  rows = null,
  images = null,
  resolveDriveImage = null,
} = {}) {
  const normStyle = String(style || "modern").trim().toLowerCase();
  const plain = normStyle === "plain" || normStyle === "none" || normStyle === "simple";
  const academic = !plain && normStyle === "academic";
  const bodyFont = academic ? "SimSun" : "Microsoft YaHei";
  const headFont = academic ? "SimHei" : "Microsoft YaHei";
  const latinFont = academic ? "Times New Roman" : "Microsoft YaHei";
  const bodySize = academic ? 24 : 21; // 小四 12pt vs 10.5pt
  const bodyLine = plain ? 320 : (academic ? 360 : 340);
  const dateStr = new Date().toISOString().slice(0, 10);

  const blocksXml = [];
  const mediaFiles = []; // { fileName, ext, buffer, rId }
  let nextMediaRid = plain ? 2 : 4; // plain: rId1=styles only; decorated: rId1=styles, rId2=header, rId3=footer
  let nextDocPrId = 10;

  const pushImageByPath = async (imgPath, caption = "") => {
    if (mediaFiles.length >= MAX_EMBEDDED_IMAGES_PER_DOC) return false;
    const loaded = await resolveSafeImageEntry(resolveDriveImage, imgPath, caption);
    if (!loaded) return false;
    const rId = `rId${nextMediaRid++}`;
    const fileName = `image${mediaFiles.length + 1}.${loaded.ext}`;
    mediaFiles.push({ fileName, ext: loaded.ext, buffer: loaded.buffer, rId });
    blocksXml.push(buildDocxImageParagraphXml(rId, nextDocPrId++, loaded, academic));
    return true;
  };

  const cleanTitle = stripMdInline(title);
  const trimmedRawContent = sanitizeDocumentText(content || "").trim();
  const firstHeadingLine = trimmedRawContent.match(/^#\s+([^\r\n]+)/);
  const contentAlreadyStartsWithTitle = Boolean(
    cleanTitle && firstHeadingLine && stripMdInline(firstHeadingLine[1]) === cleanTitle
  );
  if (cleanTitle && !(plain && contentAlreadyStartsWithTitle)) {
    if (plain) {
      blocksXml.push(
        buildDocxParagraphXml(cleanTitle, {
          bold: true,
          sizeHalfPt: 30,
          color: "000000",
          font: headFont,
          asciiFont: latinFont,
          spacingBefore: 60,
          spacingAfter: 140,
          parseInline: false,
          plain: true,
        })
      );
    } else if (academic) {
      blocksXml.push(
        buildDocxParagraphXml(cleanTitle, {
          bold: true,
          sizeHalfPt: 38,
          color: "111827",
          font: headFont,
          asciiFont: latinFont,
          spacingBefore: 120,
          spacingAfter: 100,
          align: "center",
          parseInline: false,
        })
      );
      blocksXml.push(
        buildDocxParagraphXml(stripMdInline(subtitle) || `整理日期：${dateStr}`, {
          sizeHalfPt: 20,
          color: "4B5563",
          font: bodyFont,
          asciiFont: latinFont,
          spacingBefore: 20,
          spacingAfter: 240,
          align: "center",
          borderXml: `<w:bottom w:val="single" w:sz="8" w:space="8" w:color="111827"/>`,
          parseInline: false,
        })
      );
    } else {
      blocksXml.push(
        buildDocxParagraphXml(cleanTitle, {
          bold: true,
          sizeHalfPt: 38,
          color: "0F172A",
          font: headFont,
          spacingBefore: 80,
          spacingAfter: 80,
          shdFill: "EFF6FF",
          borderXml: `<w:left w:val="single" w:sz="24" w:space="10" w:color="F59E0B"/><w:top w:val="single" w:sz="4" w:space="6" w:color="BFDBFE"/><w:right w:val="single" w:sz="4" w:space="8" w:color="BFDBFE"/>`,
          parseInline: false,
        })
      );
      blocksXml.push(
        buildDocxParagraphXml(stripMdInline(subtitle) || `DPSir 智云盘 · AI 智能整理 · ${dateStr}`, {
          sizeHalfPt: 18,
          color: "475569",
          font: bodyFont,
          spacingBefore: 0,
          spacingAfter: 220,
          shdFill: "EFF6FF",
          borderXml: `<w:left w:val="single" w:sz="24" w:space="10" w:color="F59E0B"/><w:bottom w:val="single" w:sz="4" w:space="6" w:color="BFDBFE"/><w:right w:val="single" w:sz="4" w:space="8" w:color="BFDBFE"/>`,
          parseInline: false,
        })
      );
    }
  }

  const lines = sanitizeDocumentText(content || "").split(/\r?\n/);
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
      const codeText = codeLines.join("\n") || " ";
      for (let ci = 0; ci < codeLines.length; ci += 1) {
        blocksXml.push(
          buildDocxParagraphXml(codeLines[ci] || " ", {
            font: plain ? bodyFont : "Consolas",
            asciiFont: "Consolas",
            sizeHalfPt: 18,
            color: plain ? "000000" : "1E293B",
            spacingBefore: ci === 0 ? 80 : 10,
            spacingAfter: ci === codeLines.length - 1 ? 120 : 10,
            line: 260,
            indentLeft: plain ? 120 : 180,
            shdFill: plain ? "" : "F8FAFC",
            borderXml: plain ? "" : `<w:left w:val="single" w:sz="12" w:space="8" w:color="CBD5E1"/>`,
            parseInline: false,
            plain,
          })
        );
      }
      if (!codeLines.length && codeText) {
        blocksXml.push(buildDocxParagraphXml(" ", { spacingBefore: 40, spacingAfter: 40, parseInline: false }));
      }
      continue;
    }

    // Standalone Markdown image: ![caption](drive/path.png)
    const imgMatch = trimmed.match(/^!\[([^\]]*)\]\(([^)]+)\)$/);
    if (imgMatch) {
      const embedded = await pushImageByPath(imgMatch[2], imgMatch[1]);
      if (!embedded && imgMatch[1]) {
        blocksXml.push(
          buildDocxParagraphXml(`[图片：${imgMatch[1]}]`, {
            sizeHalfPt: 19,
            color: "64748B",
            italic: true,
            align: "center",
          })
        );
      }
      i += 1;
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
        if (!cells.every((c) => /^:?-{2,}:?$/.test(c))) {
          tableRows.push(cells);
        }
        i += 1;
      }
      if (tableRows.length) {
        blocksXml.push(buildDocxTableXml(tableRows, { academic, plain }));
        blocksXml.push(buildDocxParagraphXml("", { spacingBefore: 40, spacingAfter: 80, parseInline: false, plain }));
      }
      continue;
    }

    // Blockquote / Callout
    if (trimmed.startsWith(">")) {
      const qLines = [];
      while (i < lines.length && lines[i].trim().startsWith(">")) {
        qLines.push(lines[i].trim().replace(/^>\s?/, ""));
        i += 1;
      }
      blocksXml.push(
        buildDocxParagraphXml(qLines.join(" "), {
          sizeHalfPt: plain ? bodySize : 20,
          color: plain ? "000000" : (academic ? "374151" : "334155"),
          font: bodyFont,
          asciiFont: latinFont,
          spacingBefore: 80,
          spacingAfter: 100,
          line: 320,
          indentLeft: plain ? 240 : 200,
          shdFill: plain ? "" : (academic ? "F9FAFB" : "F8FAFC"),
          borderXml: plain ? "" : `<w:left w:val="single" w:sz="18" w:space="10" w:color="${academic ? "4B5563" : "2563EB"}"/>`,
          plain,
        })
      );
      continue;
    }

    // Horizontal rule
    if (/^-{3,}$/.test(trimmed)) {
      if (!plain) {
        blocksXml.push(
          buildDocxParagraphXml("", {
            spacingBefore: 80,
            spacingAfter: 120,
            borderXml: `<w:bottom w:val="single" w:sz="6" w:space="4" w:color="CBD5E1"/>`,
            parseInline: false,
          })
        );
      }
      i += 1;
      continue;
    }

    const h1 = trimmed.match(/^#\s+(.+)/);
    const h2 = trimmed.match(/^##\s+(.+)/);
    const h3 = trimmed.match(/^###+\s+(.+)/);
    const bullet = trimmed.match(/^[-*•]\s+(.+)/);
    const ordered = trimmed.match(/^(\d+[.)、])\s+(.+)/);

    if (h1) {
      blocksXml.push(
        buildDocxParagraphXml(h1[1], {
          styleId: "Heading1",
          outlineLvl: 0,
          bold: true,
          sizeHalfPt: plain ? 28 : 30,
          color: plain ? "000000" : (academic ? "111827" : "1E3A8A"),
          font: headFont,
          asciiFont: latinFont,
          spacingBefore: 200,
          spacingAfter: 100,
          keepNext: true,
          borderXml: (academic || plain) ? "" : `<w:bottom w:val="single" w:sz="6" w:space="4" w:color="DBEAFE"/>`,
          plain,
        })
      );
    } else if (h2) {
      blocksXml.push(
        buildDocxParagraphXml(h2[1], {
          styleId: "Heading2",
          outlineLvl: 1,
          bold: true,
          sizeHalfPt: plain ? 24 : 26,
          color: plain ? "000000" : (academic ? "1F2937" : "1D4ED8"),
          font: headFont,
          asciiFont: latinFont,
          spacingBefore: 160,
          spacingAfter: 80,
          keepNext: true,
          plain,
        })
      );
    } else if (h3) {
      blocksXml.push(
        buildDocxParagraphXml(h3[1], {
          styleId: "Heading3",
          outlineLvl: 2,
          bold: true,
          sizeHalfPt: plain ? 22 : 23,
          color: plain ? "000000" : (academic ? "374151" : "334155"),
          font: headFont,
          asciiFont: latinFont,
          spacingBefore: 120,
          spacingAfter: 60,
          keepNext: true,
          plain,
        })
      );
    } else if (bullet) {
      blocksXml.push(
        buildDocxParagraphXml(`${plain ? "- " : "•  "}${bullet[1]}`, {
          sizeHalfPt: bodySize,
          color: plain ? "000000" : "1F2937",
          font: bodyFont,
          asciiFont: latinFont,
          spacingBefore: 35,
          spacingAfter: 65,
          line: bodyLine,
          indentLeft: 320,
          plain,
        })
      );
    } else if (ordered) {
      blocksXml.push(
        buildDocxParagraphXml(`${ordered[1]} ${ordered[2]}`, {
          sizeHalfPt: bodySize,
          color: plain ? "000000" : "1F2937",
          font: bodyFont,
          asciiFont: latinFont,
          spacingBefore: 35,
          spacingAfter: 65,
          line: bodyLine,
          indentLeft: 320,
          plain,
        })
      );
    } else {
      blocksXml.push(
        buildDocxParagraphXml(trimmed, {
          sizeHalfPt: bodySize,
          color: plain ? "000000" : "1F2937",
          font: bodyFont,
          asciiFont: latinFont,
          spacingBefore: 40,
          spacingAfter: 90,
          line: bodyLine,
          firstLineChars: academic ? 200 : 0,
          align: plain ? "left" : "both",
          plain,
        })
      );
    }
    i += 1;
  }

  // Optional structured table passed via headers/rows
  if ((Array.isArray(headers) && headers.length) || (Array.isArray(rows) && rows.length)) {
    const tRows = [];
    if (Array.isArray(headers) && headers.length) tRows.push(headers.map((h) => String(h ?? "")));
    for (const r of rows || []) {
      if (Array.isArray(r)) tRows.push(r.map((c) => String(c ?? "")));
    }
    if (tRows.length) {
      blocksXml.push(buildDocxTableXml(tRows, { academic, plain }));
    }
  }

  // Optional explicit images array appended cleanly at the end
  if (Array.isArray(images) && images.length) {
    for (const item of images) {
      const p = typeof item === "string" ? item : item?.path;
      const cap = typeof item === "string" ? "" : item?.caption;
      if (p) await pushImageByPath(p, cap);
    }
  }

  if (!blocksXml.length) {
    blocksXml.push(buildDocxParagraphXml("（空文档）", { parseInline: false, plain }));
  }

  const sectHdrFtrXml = plain
    ? ""
    : `      <w:headerReference w:type="default" r:id="rId2"/>\n      <w:footerReference w:type="default" r:id="rId3"/>\n`;

  const documentXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"
            xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"
            xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing">
  <w:body>
    ${blocksXml.join("\n    ")}
    <w:sectPr>
${sectHdrFtrXml}      <w:pgSz w:w="11906" w:h="16838"/>
      <w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720"/>
    </w:sectPr>
  </w:body>
</w:document>`;

  const usedImageExts = [...new Set(mediaFiles.map((m) => m.ext))];
  const imageDefaultsXml = usedImageExts
    .map((ext) => `  <Default Extension="${ext}" ContentType="${extToContentType(ext)}"/>`)
    .join("\n");

  const hdrFtrOverrides = plain
    ? ""
    : `\n  <Override PartName="/word/header1.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.header+xml"/>\n  <Override PartName="/word/footer1.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.footer+xml"/>`;

  const contentTypesXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
${imageDefaultsXml}
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
  <Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>${hdrFtrOverrides}
</Types>`;

  const rootRelsXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
</Relationships>`;

  const docRelsItems = [
    `  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>`,
    ...(plain
      ? []
      : [
          `  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/header" Target="header1.xml"/>`,
          `  <Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/footer" Target="footer1.xml"/>`,
        ]),
    ...mediaFiles.map(
      (m) => `  <Relationship Id="${m.rId}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/${m.fileName}"/>`
    ),
  ];
  const docRelsXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
${docRelsItems.join("\n")}
</Relationships>`;

  const zip = new JSZip();
  zip.file("[Content_Types].xml", contentTypesXml);
  zip.folder("_rels").file(".rels", rootRelsXml);
  const wordDir = zip.folder("word");
  wordDir.file("document.xml", documentXml);
  wordDir.file("styles.xml", buildDocxStylesXml(academic, plain));
  if (!plain) {
    wordDir.file("header1.xml", buildDocxHeaderXml(cleanTitle));
    wordDir.file("footer1.xml", buildDocxFooterXml());
  }
  wordDir.folder("_rels").file("document.xml.rels", docRelsXml);
  if (mediaFiles.length) {
    const mediaDir = wordDir.folder("media");
    for (const m of mediaFiles) {
      mediaDir.file(m.fileName, m.buffer);
    }
  }
  return zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" });
}

/* ============================================================================
   3. Upgraded .pptx Builder (4 Themes, 9 Professional Layouts, Embedded Images)
   ============================================================================ */

const PPT_THEMES = {
  tech: {
    name: "DPSir Tech",
    darkBg: "0F172A",
    darkSide: "172554",
    primary: "1D4ED8",
    secondary: "0284C7",
    accent: "F59E0B",
    canvasBg: "F8FAFC",
    cardBg: "FFFFFF",
    border: "E2E8F0",
    titleInk: "0F172A",
    bodyInk: "1E293B",
    mutedInk: "64748B",
    subOnDark: "93C5FD",
    tableHead: "1E3A8A",
    tableZebra: "F1F5F9",
    badgeBg: "EFF6FF",
  },
  academic: {
    name: "DPSir Academic",
    darkBg: "450A0A",
    darkSide: "7F1D1D",
    primary: "991B1B",
    secondary: "B45309",
    accent: "D97706",
    canvasBg: "FDFBF7",
    cardBg: "FFFFFF",
    border: "E7E0D6",
    titleInk: "1C1917",
    bodyInk: "292524",
    mutedInk: "78716C",
    subOnDark: "FDE68A",
    tableHead: "7F1D1D",
    tableZebra: "FAF6F0",
    badgeBg: "FEF2F2",
  },
  executive: {
    name: "DPSir Executive",
    darkBg: "18181B",
    darkSide: "27272A",
    primary: "3F3F46",
    secondary: "52525B",
    accent: "CA8A04",
    canvasBg: "FAFAFA",
    cardBg: "FFFFFF",
    border: "E4E4E7",
    titleInk: "18181B",
    bodyInk: "27272A",
    mutedInk: "71717A",
    subOnDark: "FDE047",
    tableHead: "27272A",
    tableZebra: "F4F4F5",
    badgeBg: "FEFCE8",
  },
  fresh: {
    name: "DPSir Fresh",
    darkBg: "064E3B",
    darkSide: "065F46",
    primary: "059669",
    secondary: "0D9488",
    accent: "F59E0B",
    canvasBg: "F6FBF9",
    cardBg: "FFFFFF",
    border: "D1FAE5",
    titleInk: "064E3B",
    bodyInk: "1E293B",
    mutedInk: "64748B",
    subOnDark: "A7F3D0",
    tableHead: "065F46",
    tableZebra: "ECFDF5",
    badgeBg: "ECFDF5",
  },
};

function resolvePptTheme(raw = "tech") {
  const key = String(raw || "tech").trim().toLowerCase();
  return PPT_THEMES[key] || PPT_THEMES.tech;
}

function parseMarkdownToSlides({ title = "", subtitle = "", content = "", headers = null, rows = null } = {}) {
  const slides = [];
  const mainTitle = stripMdInline(title) || "演示文稿";
  const dateStr = new Date().toISOString().slice(0, 10);

  slides.push({
    kind: "cover",
    title: mainTitle,
    subtitle: stripMdInline(subtitle) || `由 DPSir 智云盘智能体整理生成 · ${dateStr}`,
  });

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
    if (!current.title && !current.bullets.length && !current.tableRows.length && !current.imagePath) return;
    if (current.imagePath) {
      slides.push({
        kind: "image_text",
        title: current.title || mainTitle,
        imagePath: current.imagePath,
        caption: current.caption || "",
        bullets: current.bullets,
      });
    } else if (current.bullets.length > 7 && !current.tableRows.length) {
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
      current = { title: stripMdInline(headingMatch[1]), bullets: [], tableRows: [], imagePath: "", caption: "" };
      i += 1;
      continue;
    }
    const imgMatch = trimmed.match(/^!\[([^\]]*)\]\(([^)]+)\)$/);
    if (imgMatch) {
      if (!current) current = { title: mainTitle, bullets: [], tableRows: [], imagePath: "", caption: "" };
      current.imagePath = imgMatch[2].trim();
      current.caption = imgMatch[1].trim();
      i += 1;
      continue;
    }
    if (trimmed.includes("|") && i + 1 < lines.length && /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)+\|?\s*$/.test(lines[i + 1])) {
      if (!current) current = { title: mainTitle, bullets: [], tableRows: [], imagePath: "", caption: "" };
      const tRows = [];
      while (i < lines.length && lines[i].trim().includes("|")) {
        const cells = lines[i]
          .trim()
          .replace(/^\|/, "")
          .replace(/\|$/, "")
          .split("|")
          .map((c) => stripMdInline(c));
        if (!cells.every((c) => /^:?-{2,}:?$/.test(c))) tRows.push(cells);
        i += 1;
      }
      if (tRows.length) {
        if (current.tableRows.length) {
          pushCurrent();
          current = { title: `${mainTitle} · 附表`, bullets: [], tableRows: tRows, imagePath: "", caption: "" };
        } else {
          current.tableRows = tRows;
        }
      }
      continue;
    }
    if (!current) current = { title: mainTitle, bullets: [], tableRows: [], imagePath: "", caption: "" };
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
  const out = [];
  const mainTitle = stripMdInline(title) || "演示文稿";
  const dateStr = new Date().toISOString().slice(0, 10);

  const firstKind = String(slides[0]?.kind || slides[0]?.layout || "").toLowerCase();
  if (firstKind !== "cover") {
    out.push({
      kind: "cover",
      title: mainTitle,
      subtitle: stripMdInline(subtitle) || `由 DPSir 智云盘智能体整理生成 · ${dateStr}`,
    });
  }

  for (const s of slides.slice(0, MAX_PPTX_SLIDES)) {
    if (!s || typeof s !== "object") continue;
    const rawKind = String(s.kind || s.layout || "content").toLowerCase();
    const bullets = Array.isArray(s.bullets)
      ? s.bullets.map((b) => stripMdInline(b)).filter(Boolean)
      : (typeof s.content === "string" && s.content.trim()
          ? s.content.split(/\r?\n/).map((l) => stripMdInline(l.replace(/^[-*•]\s+/, ""))).filter(Boolean)
          : []);
    let tableRows = [];
    if (s.table && typeof s.table === "object") {
      if (Array.isArray(s.table.headers) && s.table.headers.length) {
        tableRows.push(s.table.headers.map((h) => stripMdInline(h)));
      }
      for (const r of s.table.rows || []) {
        if (Array.isArray(r)) tableRows.push(r.map((c) => stripMdInline(c)));
      }
    } else if (Array.isArray(s.headers) || Array.isArray(s.rows)) {
      if (Array.isArray(s.headers) && s.headers.length) tableRows.push(s.headers.map((h) => stripMdInline(h)));
      for (const r of s.rows || []) {
        if (Array.isArray(r)) tableRows.push(r.map((c) => stripMdInline(c)));
      }
    }

    const columns = Array.isArray(s.columns)
      ? s.columns.slice(0, 2).map((col) => ({
          title: stripMdInline(col?.title || ""),
          bullets: Array.isArray(col?.bullets) ? col.bullets.map(stripMdInline).filter(Boolean) : [],
        }))
      : (s.leftTitle || s.rightTitle || Array.isArray(s.leftBullets) || Array.isArray(s.rightBullets))
        ? [
            { title: stripMdInline(s.leftTitle || "左侧要点"), bullets: (s.leftBullets || []).map(stripMdInline).filter(Boolean) },
            { title: stripMdInline(s.rightTitle || "右侧要点"), bullets: (s.rightBullets || []).map(stripMdInline).filter(Boolean) },
          ]
        : [];

    const cards = Array.isArray(s.cards)
      ? s.cards.slice(0, 4).map((c) => ({
          title: stripMdInline(c?.title || ""),
          body: Array.isArray(c?.bullets)
            ? c.bullets.map(stripMdInline).filter(Boolean)
            : (c?.body ? [stripMdInline(c.body)] : []),
        }))
      : [];

    const metrics = Array.isArray(s.metrics)
      ? s.metrics.slice(0, 4).map((m) => ({
          value: stripMdInline(m?.value || ""),
          label: stripMdInline(m?.label || ""),
          note: stripMdInline(m?.note || ""),
        }))
      : [];

    const milestones = Array.isArray(s.milestones)
      ? s.milestones.slice(0, 5).map((ms, idx) => ({
          step: stripMdInline(ms?.step || `0${idx + 1}`),
          title: stripMdInline(ms?.title || ""),
          desc: stripMdInline(ms?.desc || ms?.body || ""),
        }))
      : [];

    const imagePath = String(s.imagePath || s.image || "").trim();
    const caption = stripMdInline(s.caption || "");

    let kind = rawKind;
    if (kind === "content") {
      if (metrics.length) kind = "kpi";
      else if (milestones.length) kind = "timeline";
      else if (cards.length) kind = "cards";
      else if (columns.length >= 2) kind = "two_column";
      else if (imagePath) kind = "image_text";
    }

    out.push({
      kind,
      sectionNo: stripMdInline(s.sectionNo || s.number || ""),
      title: stripMdInline(s.title || mainTitle),
      subtitle: stripMdInline(s.subtitle || ""),
      bullets,
      tableRows,
      columns,
      cards,
      metrics,
      milestones,
      imagePath,
      caption,
    });
  }
  return out.slice(0, MAX_PPTX_SLIDES);
}

function pptTextBoxXml(id, name, { x, y, cx, cy, paragraphs = [], anchor = "t", fillHex = "", lineHex = "", round = false } = {}) {
  const fillXml = fillHex ? `<a:solidFill><a:srgbClr val="${fillHex}"/></a:solidFill>` : "<a:noFill/>";
  const lineXml = lineHex ? `<a:ln w="12700"><a:solidFill><a:srgbClr val="${lineHex}"/></a:solidFill></a:ln>` : "<a:ln><a:noFill/></a:ln>";
  const prst = round ? "roundRect" : "rect";
  const pXml = paragraphs
    .map((p) => {
      const sz = Math.round((p.fontSize || 16) * 100);
      const color = p.color || "1E293B";
      const bold = p.bold ? ' b="1"' : "";
      const align = p.align ? ` algn="${p.align}"` : "";
      const spaceAfter = p.spaceAfterPt ? `<a:spcAft><a:spcPts val="${Math.round(p.spaceAfterPt * 100)}"/></a:spcAft>` : "";
      const lineSpc = p.linePct ? `<a:lnSpc><a:spcPct val="${p.linePct}"/></a:lnSpc>` : "";
      return `<a:p><a:pPr${align}>${lineSpc}${spaceAfter}</a:pPr><a:r><a:rPr lang="zh-CN" sz="${sz}"${bold} dirty="0"><a:solidFill><a:srgbClr val="${color}"/></a:solidFill><a:latin typeface="Microsoft YaHei"/><a:ea typeface="Microsoft YaHei"/></a:rPr><a:t>${escapeXml(p.text || "")}</a:t></a:r></a:p>`;
    })
    .join("");
  return `<p:sp>
    <p:nvSpPr>
      <p:cNvPr id="${id}" name="${escapeXml(name)}"/>
      <p:cNvSpPr txBox="1"/>
      <p:nvPr/>
    </p:nvSpPr>
    <p:spPr>
      <a:xfrm><a:off x="${x}" y="${y}"/><a:ext cx="${cx}" cy="${cy}"/></a:xfrm>
      <a:prstGeom prst="${prst}"><a:avLst/></a:prstGeom>
      ${fillXml}
      ${lineXml}
    </p:spPr>
    <p:txBody>
      <a:bodyPr wrap="square" lIns="110000" tIns="70000" rIns="110000" bIns="70000" anchor="${anchor}"/>
      <a:lstStyle/>
      ${pXml || "<a:p/>"}
    </p:txBody>
  </p:sp>`;
}

function pptRectShapeXml(id, name, { x, y, cx, cy, fillHex = "1D4ED8", lineHex = "", prst = "rect" } = {}) {
  const lineXml = lineHex ? `<a:ln w="12700"><a:solidFill><a:srgbClr val="${lineHex}"/></a:solidFill></a:ln>` : "<a:ln><a:noFill/></a:ln>";
  return `<p:sp>
    <p:nvSpPr>
      <p:cNvPr id="${id}" name="${escapeXml(name)}"/>
      <p:cNvSpPr/>
      <p:nvPr/>
    </p:nvSpPr>
    <p:spPr>
      <a:xfrm><a:off x="${x}" y="${y}"/><a:ext cx="${cx}" cy="${cy}"/></a:xfrm>
      <a:prstGeom prst="${prst}"><a:avLst/></a:prstGeom>
      <a:solidFill><a:srgbClr val="${fillHex}"/></a:solidFill>
      ${lineXml}
    </p:spPr>
    <p:txBody><a:bodyPr/><a:lstStyle/><a:p/></p:txBody>
  </p:sp>`;
}

function pptPictureXml(id, name, rId, { x, y, cx, cy } = {}) {
  return `<p:pic>
    <p:nvPicPr>
      <p:cNvPr id="${id}" name="${escapeXml(name)}"/>
      <p:cNvPicPr><a:picLocks noChangeAspect="1"/></p:cNvPicPr>
      <p:nvPr/>
    </p:nvPicPr>
    <p:blipFill>
      <a:blip r:embed="${rId}"/>
      <a:stretch><a:fillRect/></a:stretch>
    </p:blipFill>
    <p:spPr>
      <a:xfrm><a:off x="${x}" y="${y}"/><a:ext cx="${cx}" cy="${cy}"/></a:xfrm>
      <a:prstGeom prst="rect"><a:avLst/></a:prstGeom>
      <a:ln w="12700"><a:solidFill><a:srgbClr val="CBD5E1"/></a:solidFill></a:ln>
    </p:spPr>
  </p:pic>`;
}

function pptTableFrameXml(id, name, { x, y, cx, cy, tableRows = [], theme = PPT_THEMES.tech } = {}) {
  const safeRows = tableRows.slice(0, 12);
  const colCount = Math.max(...safeRows.map((r) => r.length), 1);
  const colW = Math.floor(cx / colCount);
  const rowHeight = Math.min(480000, Math.max(300000, Math.floor(cy / Math.max(safeRows.length, 1))));
  const gridColsXml = Array.from({ length: colCount }, () => `<a:gridCol w="${colW}"/>`).join("");
  const trXml = safeRows
    .map((row, rIdx) => {
      const isHeader = rIdx === 0;
      const bgHex = isHeader ? theme.tableHead : rIdx % 2 === 1 ? "FFFFFF" : theme.tableZebra;
      const txtHex = isHeader ? "FFFFFF" : theme.bodyInk;
      const sz = isHeader ? 1250 : 1150;
      const tcXml = Array.from({ length: colCount }, (_, cIdx) => {
        const val = escapeXml(row[cIdx] == null ? "" : String(row[cIdx]));
        return `<a:tc>
          <a:txBody>
            <a:bodyPr anchor="ctr"/>
            <a:lstStyle/>
            <a:p><a:pPr algn="${isHeader ? "ctr" : "l"}"/><a:r><a:rPr lang="zh-CN" sz="${sz}"${isHeader ? ' b="1"' : ""} dirty="0"><a:solidFill><a:srgbClr val="${txtHex}"/></a:solidFill><a:latin typeface="Microsoft YaHei"/><a:ea typeface="Microsoft YaHei"/></a:rPr><a:t>${val}</a:t></a:r></a:p>
          </a:txBody>
          <a:tcPr marL="91440" marR="91440" marT="45720" marB="45720" anchor="ctr">
            <a:lnL w="6350"><a:solidFill><a:srgbClr val="${theme.border}"/></a:solidFill></a:lnL>
            <a:lnR w="6350"><a:solidFill><a:srgbClr val="${theme.border}"/></a:solidFill></a:lnR>
            <a:lnT w="6350"><a:solidFill><a:srgbClr val="${theme.border}"/></a:solidFill></a:lnT>
            <a:lnB w="6350"><a:solidFill><a:srgbClr val="${theme.border}"/></a:solidFill></a:lnB>
            <a:solidFill><a:srgbClr val="${bgHex}"/></a:solidFill>
          </a:tcPr>
        </a:tc>`;
      }).join("");
      return `<a:tr h="${rowHeight}">${tcXml}</a:tr>`;
    })
    .join("");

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

function buildPptSlideXml(slide, slideNum, totalSlides, theme, embeddedImg = null) {
  const shapes = [];
  let nextId = 2;

  const addStandardHeaderFooter = () => {
    shapes.push(pptRectShapeXml(nextId++, "SlideBg", { x: 0, y: 0, cx: 12192000, cy: 6858000, fillHex: theme.canvasBg }));
    shapes.push(pptRectShapeXml(nextId++, "TopBar", { x: 0, y: 0, cx: 12192000, cy: 110000, fillHex: theme.primary }));
    shapes.push(pptRectShapeXml(nextId++, "TitleAccent", { x: 640000, y: 450000, cx: 95000, cy: 480000, fillHex: theme.accent }));
    shapes.push(pptTextBoxXml(nextId++, "SlideTitle", {
      x: 820000,
      y: 410000,
      cx: 10500000,
      cy: 560000,
      anchor: "ctr",
      paragraphs: [{ text: slide.title || `第 ${slideNum} 页`, fontSize: 24, bold: true, color: theme.titleInk }],
    }));
    shapes.push(pptRectShapeXml(nextId++, "HeaderDivider", { x: 640000, y: 1110000, cx: 10912000, cy: 18000, fillHex: theme.border }));
    shapes.push(pptTextBoxXml(nextId++, "SlideFooterLeft", {
      x: 640000,
      y: 6330000,
      cx: 6000000,
      cy: 340000,
      paragraphs: [{ text: "DPSir 智云盘 · AI 智能整理", fontSize: 10.5, color: theme.mutedInk }],
    }));
    shapes.push(pptTextBoxXml(nextId++, "SlideFooterRight", {
      x: 9400000,
      y: 6330000,
      cx: 2152000,
      cy: 340000,
      paragraphs: [{ text: `${slideNum} / ${totalSlides}`, fontSize: 10.5, bold: true, color: theme.mutedInk, align: "r" }],
    }));
  };

  if (slide.kind === "cover") {
    shapes.push(pptRectShapeXml(nextId++, "CoverBg", { x: 0, y: 0, cx: 12192000, cy: 6858000, fillHex: theme.darkBg }));
    shapes.push(pptRectShapeXml(nextId++, "CoverTopBand", { x: 0, y: 0, cx: 12192000, cy: 170000, fillHex: theme.primary }));
    shapes.push(pptRectShapeXml(nextId++, "CoverSideBlock", { x: 9600000, y: 0, cx: 2592000, cy: 6858000, fillHex: theme.darkSide }));
    shapes.push(pptRectShapeXml(nextId++, "CoverDecorStripe", { x: 9480000, y: 0, cx: 120000, cy: 6858000, fillHex: theme.primary }));
    shapes.push(pptRectShapeXml(nextId++, "CoverWarmBar", { x: 820000, y: 2050000, cx: 115000, cy: 1950000, fillHex: theme.accent }));
    shapes.push(pptTextBoxXml(nextId++, "CoverTitle", {
      x: 1120000,
      y: 2020000,
      cx: 8100000,
      cy: 1450000,
      anchor: "ctr",
      paragraphs: [{ text: slide.title || "演示文稿", fontSize: 36, bold: true, color: "FFFFFF", linePct: 125000 }],
    }));
    if (slide.subtitle) {
      shapes.push(pptTextBoxXml(nextId++, "CoverSubtitle", {
        x: 1120000,
        y: 3500000,
        cx: 8100000,
        cy: 750000,
        paragraphs: [{ text: slide.subtitle, fontSize: 16, color: theme.subOnDark, linePct: 140000 }],
      }));
    }
    shapes.push(pptTextBoxXml(nextId++, "CoverBadge", {
      x: 1120000,
      y: 5950000,
      cx: 6000000,
      cy: 420000,
      paragraphs: [{ text: "DPSir 智云盘 · 网盘智能体原生生成", fontSize: 12, color: "94A3B8" }],
    }));
  } else if (slide.kind === "section") {
    shapes.push(pptRectShapeXml(nextId++, "SecBg", { x: 0, y: 0, cx: 12192000, cy: 6858000, fillHex: theme.darkBg }));
    shapes.push(pptRectShapeXml(nextId++, "SecLeftAccent", { x: 0, y: 0, cx: 280000, cy: 6858000, fillHex: theme.primary }));
    shapes.push(pptRectShapeXml(nextId++, "SecAccentLine", { x: 1120000, y: 2680000, cx: 1400000, cy: 85000, fillHex: theme.accent }));
    const secNo = slide.sectionNo || String(slideNum).padStart(2, "0");
    shapes.push(pptTextBoxXml(nextId++, "SecNum", {
      x: 1100000,
      y: 1680000,
      cx: 3200000,
      cy: 920000,
      paragraphs: [{ text: secNo, fontSize: 54, bold: true, color: theme.accent }],
    }));
    shapes.push(pptTextBoxXml(nextId++, "SecTitle", {
      x: 1120000,
      y: 2920000,
      cx: 9800000,
      cy: 1100000,
      paragraphs: [{ text: slide.title || "章节过渡", fontSize: 34, bold: true, color: "FFFFFF" }],
    }));
    if (slide.subtitle) {
      shapes.push(pptTextBoxXml(nextId++, "SecSub", {
        x: 1120000,
        y: 4120000,
        cx: 9500000,
        cy: 800000,
        paragraphs: [{ text: slide.subtitle, fontSize: 16, color: theme.subOnDark, linePct: 140000 }],
      }));
    }
  } else if (slide.kind === "ending") {
    shapes.push(pptRectShapeXml(nextId++, "EndBg", { x: 0, y: 0, cx: 12192000, cy: 6858000, fillHex: theme.darkBg }));
    shapes.push(pptRectShapeXml(nextId++, "EndTopBand", { x: 0, y: 0, cx: 12192000, cy: 140000, fillHex: theme.primary }));
    shapes.push(pptRectShapeXml(nextId++, "EndCenterBar", { x: 5296000, y: 3650000, cx: 1600000, cy: 75000, fillHex: theme.accent }));
    shapes.push(pptTextBoxXml(nextId++, "EndTitle", {
      x: 1200000,
      y: 2250000,
      cx: 9792000,
      cy: 1250000,
      anchor: "ctr",
      paragraphs: [{ text: slide.title || "感谢聆听 · Q&A", fontSize: 40, bold: true, color: "FFFFFF", align: "ctr" }],
    }));
    shapes.push(pptTextBoxXml(nextId++, "EndSub", {
      x: 1600000,
      y: 3920000,
      cx: 8992000,
      cy: 900000,
      paragraphs: [{ text: slide.subtitle || "欢迎交流指正 · 由 DPSir 智云盘智能体整理", fontSize: 16, color: theme.subOnDark, align: "ctr" }],
    }));
  } else if (slide.kind === "two_column" && slide.columns && slide.columns.length >= 2) {
    addStandardHeaderFooter();
    const colW = 5280000;
    const gap = 352000;
    slide.columns.slice(0, 2).forEach((col, ci) => {
      const x = 640000 + ci * (colW + gap);
      const topColor = ci === 0 ? theme.primary : theme.secondary;
      shapes.push(pptRectShapeXml(nextId++, `ColCard${ci}`, { x, y: 1380000, cx: colW, cy: 4700000, fillHex: theme.cardBg, lineHex: theme.border, prst: "roundRect" }));
      shapes.push(pptRectShapeXml(nextId++, `ColTop${ci}`, { x, y: 1380000, cx: colW, cy: 95000, fillHex: topColor }));
      shapes.push(pptTextBoxXml(nextId++, `ColHead${ci}`, {
        x: x + 220000,
        y: 1580000,
        cx: colW - 440000,
        cy: 520000,
        paragraphs: [{ text: col.title || (ci === 0 ? "要点一" : "要点二"), fontSize: 18, bold: true, color: topColor }],
      }));
      const items = col.bullets.length ? col.bullets : ["（暂无内容）"];
      shapes.push(pptTextBoxXml(nextId++, `ColBody${ci}`, {
        x: x + 220000,
        y: 2150000,
        cx: colW - 440000,
        cy: 3750000,
        paragraphs: items.slice(0, 7).map((b) => ({
          text: `▪  ${b}`,
          fontSize: items.length >= 6 ? 13.5 : 15,
          color: theme.bodyInk,
          spaceAfterPt: 10,
          linePct: 132000,
        })),
      }));
    });
  } else if (slide.kind === "cards" && slide.cards && slide.cards.length) {
    addStandardHeaderFooter();
    const count = Math.min(4, Math.max(2, slide.cards.length));
    const gap = 240000;
    const cardW = Math.floor((10912000 - gap * (count - 1)) / count);
    const barColors = [theme.primary, theme.secondary, theme.accent, theme.tableHead];
    slide.cards.slice(0, count).forEach((card, ci) => {
      const x = 640000 + ci * (cardW + gap);
      const topColor = barColors[ci % barColors.length];
      shapes.push(pptRectShapeXml(nextId++, `CardBg${ci}`, { x, y: 1420000, cx: cardW, cy: 4620000, fillHex: theme.cardBg, lineHex: theme.border, prst: "roundRect" }));
      shapes.push(pptRectShapeXml(nextId++, `CardAccent${ci}`, { x, y: 1420000, cx: cardW, cy: 105000, fillHex: topColor }));
      shapes.push(pptTextBoxXml(nextId++, `CardTitle${ci}`, {
        x: x + 160000,
        y: 1660000,
        cx: cardW - 320000,
        cy: 640000,
        paragraphs: [{ text: card.title || `亮点 ${ci + 1}`, fontSize: count >= 4 ? 15.5 : 17.5, bold: true, color: theme.titleInk }],
      }));
      shapes.push(pptTextBoxXml(nextId++, `CardBody${ci}`, {
        x: x + 160000,
        y: 2360000,
        cx: cardW - 320000,
        cy: 3480000,
        paragraphs: (card.body || []).slice(0, 6).map((b) => ({
          text: card.body.length > 1 ? `• ${b}` : b,
          fontSize: count >= 4 ? 12.5 : 14,
          color: theme.bodyInk,
          spaceAfterPt: 9,
          linePct: 135000,
        })),
      }));
    });
  } else if (slide.kind === "kpi" && slide.metrics && slide.metrics.length) {
    addStandardHeaderFooter();
    const count = Math.min(4, Math.max(1, slide.metrics.length));
    const gap = 260000;
    const cardW = Math.floor((10912000 - gap * (count - 1)) / count);
    const hasBullets = slide.bullets && slide.bullets.length > 0;
    const cardH = hasBullets ? 2450000 : 3850000;
    const cardY = hasBullets ? 1420000 : 1780000;
    slide.metrics.slice(0, count).forEach((m, mi) => {
      const x = 640000 + mi * (cardW + gap);
      shapes.push(pptRectShapeXml(nextId++, `KpiCard${mi}`, { x, y: cardY, cx: cardW, cy: cardH, fillHex: theme.cardBg, lineHex: theme.border, prst: "roundRect" }));
      shapes.push(pptRectShapeXml(nextId++, `KpiBar${mi}`, { x, y: cardY, cx: cardW, cy: 90000, fillHex: mi % 2 === 0 ? theme.primary : theme.accent }));
      shapes.push(pptTextBoxXml(nextId++, `KpiVal${mi}`, {
        x: x + 120000,
        y: cardY + 340000,
        cx: cardW - 240000,
        cy: 920000,
        anchor: "ctr",
        paragraphs: [{ text: m.value || "--", fontSize: count >= 4 ? 28 : 36, bold: true, color: theme.primary, align: "ctr" }],
      }));
      shapes.push(pptTextBoxXml(nextId++, `KpiLbl${mi}`, {
        x: x + 120000,
        y: cardY + 1280000,
        cx: cardW - 240000,
        cy: 460000,
        paragraphs: [{ text: m.label || "", fontSize: 14, bold: true, color: theme.titleInk, align: "ctr" }],
      }));
      if (m.note) {
        shapes.push(pptTextBoxXml(nextId++, `KpiNote${mi}`, {
          x: x + 140000,
          y: cardY + 1740000,
          cx: cardW - 280000,
          cy: Math.max(480000, cardH - 1880000),
          paragraphs: [{ text: m.note, fontSize: 12, color: theme.mutedInk, align: "ctr", linePct: 125000 }],
        }));
      }
    });
    if (hasBullets) {
      shapes.push(pptRectShapeXml(nextId++, "KpiSummaryBox", { x: 640000, y: 4120000, cx: 10912000, cy: 1960000, fillHex: theme.cardBg, lineHex: theme.border, prst: "roundRect" }));
      shapes.push(pptTextBoxXml(nextId++, "KpiSummaryText", {
        x: 860000,
        y: 4260000,
        cx: 10472000,
        cy: 1680000,
        paragraphs: slide.bullets.slice(0, 4).map((b) => ({
          text: `▪  ${b}`,
          fontSize: 14,
          color: theme.bodyInk,
          spaceAfterPt: 8,
          linePct: 130000,
        })),
      }));
    }
  } else if (slide.kind === "timeline" && slide.milestones && slide.milestones.length) {
    addStandardHeaderFooter();
    const count = Math.min(5, Math.max(2, slide.milestones.length));
    const trackY = 2380000;
    shapes.push(pptRectShapeXml(nextId++, "TimelineTrack", { x: 960000, y: trackY, cx: 10272000, cy: 65000, fillHex: theme.border }));
    const stepW = Math.floor(10912000 / count);
    slide.milestones.slice(0, count).forEach((ms, idx) => {
      const cx = 640000 + idx * stepW + Math.floor(stepW / 2);
      const badgeSize = 560000;
      shapes.push(pptTextBoxXml(nextId++, `TlDot${idx}`, {
        x: cx - Math.floor(badgeSize / 2),
        y: trackY - Math.floor(badgeSize / 2) + 32000,
        cx: badgeSize,
        cy: badgeSize,
        anchor: "ctr",
        fillHex: idx % 2 === 0 ? theme.primary : theme.accent,
        round: true,
        paragraphs: [{ text: ms.step || `0${idx + 1}`, fontSize: 14, bold: true, color: "FFFFFF", align: "ctr" }],
      }));
      const boxW = stepW - 180000;
      const boxX = 640000 + idx * stepW + 90000;
      shapes.push(pptRectShapeXml(nextId++, `TlCard${idx}`, { x: boxX, y: 2920000, cx: boxW, cy: 3060000, fillHex: theme.cardBg, lineHex: theme.border, prst: "roundRect" }));
      shapes.push(pptTextBoxXml(nextId++, `TlTitle${idx}`, {
        x: boxX + 110000,
        y: 3080000,
        cx: boxW - 220000,
        cy: 640000,
        paragraphs: [{ text: ms.title || `阶段 ${idx + 1}`, fontSize: count >= 5 ? 13.5 : 15, bold: true, color: theme.titleInk, align: "ctr" }],
      }));
      shapes.push(pptTextBoxXml(nextId++, `TlDesc${idx}`, {
        x: boxX + 110000,
        y: 3760000,
        cx: boxW - 220000,
        cy: 2050000,
        paragraphs: [{ text: ms.desc || "", fontSize: count >= 5 ? 11.5 : 13, color: theme.bodyInk, linePct: 135000 }],
      }));
    });
  } else if (slide.kind === "image_text" && embeddedImg) {
    addStandardHeaderFooter();
    const hasBullets = slide.bullets && slide.bullets.length > 0;
    if (hasBullets) {
      // Left image (5.8 in), right text card (5.4 in)
      const areaX = 640000;
      const areaY = 1420000;
      const areaW = 5450000;
      const areaH = 4250000;
      const fitted = fitDimensions(embeddedImg.width, embeddedImg.height, areaW, areaH);
      const picX = areaX + Math.floor((areaW - fitted.width) / 2);
      const picY = areaY + Math.floor((areaH - fitted.height) / 2);
      shapes.push(pptPictureXml(nextId++, "SlideImage", embeddedImg.rId, { x: picX, y: picY, cx: fitted.width, cy: fitted.height }));
      if (slide.caption || embeddedImg.caption) {
        shapes.push(pptTextBoxXml(nextId++, "ImgCap", {
          x: areaX,
          y: 5720000,
          cx: areaW,
          cy: 380000,
          paragraphs: [{ text: slide.caption || embeddedImg.caption, fontSize: 11.5, color: theme.mutedInk, align: "ctr" }],
        }));
      }
      shapes.push(pptRectShapeXml(nextId++, "RightTextCard", { x: 6350000, y: 1420000, cx: 5202000, cy: 4650000, fillHex: theme.cardBg, lineHex: theme.border, prst: "roundRect" }));
      shapes.push(pptTextBoxXml(nextId++, "RightBullets", {
        x: 6580000,
        y: 1640000,
        cx: 4742000,
        cy: 4220000,
        paragraphs: slide.bullets.slice(0, 7).map((b) => ({
          text: `▪  ${b}`,
          fontSize: slide.bullets.length >= 6 ? 13.5 : 15,
          color: theme.bodyInk,
          spaceAfterPt: 11,
          linePct: 135000,
        })),
      }));
    } else {
      // Full centered hero image
      const areaX = 960000;
      const areaY = 1380000;
      const areaW = 10272000;
      const areaH = 4350000;
      const fitted = fitDimensions(embeddedImg.width, embeddedImg.height, areaW, areaH);
      const picX = areaX + Math.floor((areaW - fitted.width) / 2);
      const picY = areaY + Math.floor((areaH - fitted.height) / 2);
      shapes.push(pptPictureXml(nextId++, "SlideHeroImage", embeddedImg.rId, { x: picX, y: picY, cx: fitted.width, cy: fitted.height }));
      if (slide.caption || embeddedImg.caption) {
        shapes.push(pptTextBoxXml(nextId++, "ImgHeroCap", {
          x: areaX,
          y: 5780000,
          cx: areaW,
          cy: 360000,
          paragraphs: [{ text: slide.caption || embeddedImg.caption, fontSize: 12.5, color: theme.mutedInk, align: "ctr" }],
        }));
      }
    }
  } else {
    // Standard content slide (bullets, table, or bullets + table)
    addStandardHeaderFooter();
    const hasTable = Array.isArray(slide.tableRows) && slide.tableRows.length > 0;
    const hasBullets = Array.isArray(slide.bullets) && slide.bullets.length > 0;

    if (hasBullets && !hasTable) {
      shapes.push(pptRectShapeXml(nextId++, "ContentCard", {
        x: 640000,
        y: 1360000,
        cx: 10912000,
        cy: 4720000,
        fillHex: theme.cardBg,
        lineHex: theme.border,
        prst: "roundRect",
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
          color: theme.bodyInk,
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
        theme,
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
          color: theme.bodyInk,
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
        theme,
      }));
    }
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
 * Build a real 16:9 widescreen OOXML .pptx Buffer with 4 themes, 9 professional layouts & optional Drive images.
 */
async function buildPptxBuffer(payload = {}) {
  const theme = resolvePptTheme(payload.theme || payload.style || "tech");
  const slides = normalizeStructuredSlides(payload);
  const total = slides.length;
  const zip = new JSZip();

  // Resolve embedded Drive images for slides that reference imagePath
  const mediaFiles = [];
  const slideImageMap = new Map();
  for (let idx = 0; idx < slides.length; idx += 1) {
    const s = slides[idx];
    if (s.imagePath && mediaFiles.length < MAX_EMBEDDED_IMAGES_PER_DOC) {
      const loaded = await resolveSafeImageEntry(payload.resolveDriveImage, s.imagePath, s.caption);
      if (loaded) {
        const fileName = `image${mediaFiles.length + 1}.${loaded.ext}`;
        const entry = { ...loaded, fileName, rId: "rId2" };
        mediaFiles.push(entry);
        slideImageMap.set(idx, entry);
      }
    }
  }

  const usedImageExts = [...new Set(mediaFiles.map((m) => m.ext))];
  const imageDefaultsXml = usedImageExts
    .map((ext) => `  <Default Extension="${ext}" ContentType="${extToContentType(ext)}"/>`)
    .join("\n");

  const slideOverrides = slides
    .map((_, idx) => `  <Override PartName="/ppt/slides/slide${idx + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>`)
    .join("\n");

  zip.file(
    "[Content_Types].xml",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
${imageDefaultsXml}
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
<a:theme xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" name="${escapeXml(theme.name)}">
  <a:themeElements>
    <a:clrScheme name="${escapeXml(theme.name)}">
      <a:dk1><a:srgbClr val="${theme.titleInk}"/></a:dk1>
      <a:lt1><a:srgbClr val="FFFFFF"/></a:lt1>
      <a:dk2><a:srgbClr val="${theme.tableHead}"/></a:dk2>
      <a:lt2><a:srgbClr val="${theme.canvasBg}"/></a:lt2>
      <a:accent1><a:srgbClr val="${theme.primary}"/></a:accent1>
      <a:accent2><a:srgbClr val="${theme.secondary}"/></a:accent2>
      <a:accent3><a:srgbClr val="${theme.accent}"/></a:accent3>
      <a:accent4><a:srgbClr val="10B981"/></a:accent4>
      <a:accent5><a:srgbClr val="6366F1"/></a:accent5>
      <a:accent6><a:srgbClr val="${theme.mutedInk}"/></a:accent6>
      <a:hlink><a:srgbClr val="${theme.primary}"/></a:hlink>
      <a:folHlink><a:srgbClr val="${theme.tableHead}"/></a:folHlink>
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

  if (mediaFiles.length) {
    const mediaDir = pptDir.folder("media");
    for (const m of mediaFiles) {
      mediaDir.file(m.fileName, m.buffer);
    }
  }

  const slidesDir = pptDir.folder("slides");
  const slideRelsDir = slidesDir.folder("_rels");

  slides.forEach((slide, idx) => {
    const n = idx + 1;
    const embedded = slideImageMap.get(idx) || null;
    slidesDir.file(`slide${n}.xml`, buildPptSlideXml(slide, n, total, theme, embedded));
    const rels = [
      `  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout1.xml"/>`,
      ...(embedded
        ? [`  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/${embedded.fileName}"/>`]
        : []),
    ];
    slideRelsDir.file(
      `slide${n}.xml.rels`,
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">\n${rels.join("\n")}\n</Relationships>`
    );
  });

  return zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" });
}

/* ============================================================================
   4. Upgraded .pdf Builder (3 Themes, Auto TOC, Page Header/Numbers, Offline
      KaTeX Math, Pure Inline SVG Charts, Safe Local Drive Images)
   ============================================================================ */

const PDF_FONT_EMOJI = '"Segoe UI Emoji", "Segoe UI Symbol", "Apple Color Emoji", "Noto Color Emoji"';

const PDF_THEMES = {
  plain: {
    plain: true,
    primary: "#111111",
    accent: "#111111",
    warm: "#111111",
    bannerBg: "#ffffff",
    bannerBorder: "#d4d4d8",
    thBg: "#ffffff",
    thColor: "#111111",
    zebra: "#ffffff",
    quoteBg: "#ffffff",
    font: `"Microsoft YaHei", "PingFang SC", "Noto Sans CJK SC", "Segoe UI", ${PDF_FONT_EMOJI}, sans-serif`,
    serif: false,
  },
  tech: {
    plain: false,
    primary: "#1e3a8a",
    accent: "#1d4ed8",
    warm: "#f59e0b",
    bannerBg: "linear-gradient(135deg, #eff6ff 0%, #f8fafc 100%)",
    bannerBorder: "#bfdbfe",
    thBg: "#1e3a8a",
    thColor: "#ffffff",
    zebra: "#f8fafc",
    quoteBg: "#eff6ff",
    font: `"Microsoft YaHei", "PingFang SC", "Noto Sans CJK SC", "Segoe UI", ${PDF_FONT_EMOJI}, sans-serif`,
    serif: false,
  },
  academic: {
    plain: false,
    primary: "#7f1d1d",
    accent: "#991b1b",
    warm: "#b45309",
    bannerBg: "linear-gradient(135deg, #fef2f2 0%, #fffbeb 100%)",
    bannerBorder: "#fecaca",
    thBg: "#f3f4f6",
    thColor: "#111827",
    zebra: "#fafaf9",
    quoteBg: "#fafaf9",
    font: `"SimSun", "Songti SC", "Noto Serif CJK SC", "Times New Roman", ${PDF_FONT_EMOJI}, serif`,
    serif: true,
  },
  executive: {
    plain: false,
    primary: "#18181b",
    accent: "#3f3f46",
    warm: "#ca8a04",
    bannerBg: "linear-gradient(135deg, #f4f4f5 0%, #fefce8 100%)",
    bannerBorder: "#d4d4d8",
    thBg: "#27272a",
    thColor: "#ffffff",
    zebra: "#fafafa",
    quoteBg: "#f4f4f5",
    font: `"Microsoft YaHei", "PingFang SC", "Noto Sans CJK SC", "Segoe UI", ${PDF_FONT_EMOJI}, sans-serif`,
    serif: false,
  },
};

function renderLatexOffline(expr, displayMode = false) {
  const clean = String(expr || "").trim();
  if (!clean) return "";
  if (katex && typeof katex.renderToString === "function") {
    try {
      // MathML output renders crisply in modern Edge/Chromium without needing external KaTeX web fonts
      return katex.renderToString(clean, {
        displayMode,
        output: "mathml",
        throwOnError: false,
        strict: false,
      });
    } catch {}
  }
  return displayMode ? `<pre><code>${escapeHtml(clean)}</code></pre>` : `<code>${escapeHtml(clean)}</code>`;
}

function renderInlineMdHtml(text = "") {
  let out = sanitizeDocumentText(text);
  const tokens = [];
  // Convert HTML <br> inside Markdown cells into safe line-break tokens
  out = out.replace(/<br\s*\/?>/gi, () => {
    const idx = tokens.length;
    tokens.push("<br/>");
    return `@@TOKEN${idx}@@`;
  });
  // Protect inline math $...$
  out = out.replace(/(?<!\$)\$(?!\$)([^\n$]+?)(?<!\$)\$(?!\$)/g, (_, expr) => {
    const idx = tokens.length;
    tokens.push(`<span class="math-inline">${renderLatexOffline(expr, false)}</span>`);
    return `@@TOKEN${idx}@@`;
  });
  out = escapeHtml(out);
  out = out
    .replace(/`([^`]+)`/g, "<code>$1</code>")
    .replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>")
    .replace(/__(.+?)__/g, "<strong>$1</strong>")
    .replace(/\*(.+?)\*/g, "<em>$1</em>");
  out = out.replace(/@@TOKEN(\d+)@@/g, (_, idx) => tokens[Number(idx)] || "");
  return out;
}

function buildOfflineSvgChartHtml(chart = {}, theme = PDF_THEMES.tech) {
  const type = String(chart?.type || "bar").toLowerCase();
  const title = escapeHtml(stripMdInline(chart?.title || ""));
  const labels = Array.isArray(chart?.labels) ? chart.labels.map((l) => String(l ?? "")) : [];
  const values = Array.isArray(chart?.values) ? chart.values.map((v) => Number(v) || 0) : [];
  if (!labels.length || !values.length) return "";
  const count = Math.min(labels.length, values.length, 12);
  const palette = [theme.accent, "#0284c7", theme.warm, "#10b981", "#6366f1", "#ec4899", "#0d9488", "#f97316"];

  if (type === "pie" || type === "donut") {
    const total = values.slice(0, count).reduce((a, b) => a + Math.max(0, b), 0) || 1;
    const cx = 130;
    const cy = 115;
    const r = 82;
    const innerR = 44;
    let angle = -Math.PI / 2;
    const slices = [];
    const legends = [];
    for (let i = 0; i < count; i += 1) {
      const val = Math.max(0, values[i]);
      const frac = val / total;
      const nextAngle = angle + frac * Math.PI * 2;
      const largeArc = frac > 0.5 ? 1 : 0;
      const x1 = cx + r * Math.cos(angle);
      const y1 = cy + r * Math.sin(angle);
      const x2 = cx + r * Math.cos(nextAngle);
      const y2 = cy + r * Math.sin(nextAngle);
      const ix1 = cx + innerR * Math.cos(nextAngle);
      const iy1 = cy + innerR * Math.sin(nextAngle);
      const ix2 = cx + innerR * Math.cos(angle);
      const iy2 = cy + innerR * Math.sin(angle);
      const color = palette[i % palette.length];
      if (frac >= 0.999) {
        slices.push(`<circle cx="${cx}" cy="${cy}" r="${r}" fill="${color}"/><circle cx="${cx}" cy="${cy}" r="${innerR}" fill="#ffffff"/>`);
      } else if (frac > 0) {
        slices.push(`<path d="M ${x1.toFixed(1)} ${y1.toFixed(1)} A ${r} ${r} 0 ${largeArc} 1 ${x2.toFixed(1)} ${y2.toFixed(1)} L ${ix1.toFixed(1)} ${iy1.toFixed(1)} A ${innerR} ${innerR} 0 ${largeArc} 0 ${ix2.toFixed(1)} ${iy2.toFixed(1)} Z" fill="${color}" stroke="#ffffff" stroke-width="1.5"/>`);
      }
      const ly = 36 + i * 22;
      legends.push(`<rect x="255" y="${ly - 10}" width="11" height="11" rx="2.5" fill="${color}"/><text x="273" y="${ly}" font-size="11" fill="#334155">${escapeHtml(labels[i].slice(0, 16))} (${val} · ${(frac * 100).toFixed(1)}%)</text>`);
      angle = nextAngle;
    }
    const h = Math.max(230, 50 + count * 22);
    return `<div class="chart-box">${title ? `<div class="chart-title">${title}</div>` : ""}<svg viewBox="0 0 560 ${h}" width="100%" height="${Math.min(260, h)}" xmlns="http://www.w3.org/2000/svg">${slices.join("")}${legends.join("")}</svg></div>`;
  }

  const W = 580;
  const H = 220;
  const padL = 48;
  const padR = 20;
  const padT = 24;
  const padB = 40;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;
  const maxVal = Math.max(...values.slice(0, count), 1) * 1.15;

  const gridLines = [0, 0.25, 0.5, 0.75, 1]
    .map((f) => {
      const y = padT + plotH * (1 - f);
      const tick = (maxVal * f).toFixed(maxVal >= 10 ? 0 : 1);
      return `<line x1="${padL}" y1="${y.toFixed(1)}" x2="${W - padR}" y2="${y.toFixed(1)}" stroke="#e2e8f0" stroke-dasharray="3,3"/><text x="${padL - 8}" y="${(y + 4).toFixed(1)}" text-anchor="end" font-size="10" fill="#64748b">${tick}</text>`;
    })
    .join("");

  if (type === "line") {
    const pts = [];
    const dots = [];
    const xLabels = [];
    const stepX = count > 1 ? plotW / (count - 1) : 0;
    for (let i = 0; i < count; i += 1) {
      const x = count > 1 ? padL + i * stepX : padL + plotW / 2;
      const y = padT + plotH * (1 - Math.max(0, values[i]) / maxVal);
      pts.push(`${x.toFixed(1)},${y.toFixed(1)}`);
      dots.push(`<circle cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="4" fill="#ffffff" stroke="${theme.accent}" stroke-width="2.2"/><text x="${x.toFixed(1)}" y="${(y - 8).toFixed(1)}" text-anchor="middle" font-size="10" font-weight="600" fill="#1e293b">${values[i]}</text>`);
      xLabels.push(`<text x="${x.toFixed(1)}" y="${H - 12}" text-anchor="middle" font-size="10.5" fill="#475569">${escapeHtml(labels[i].slice(0, 10))}</text>`);
    }
    const areaPts = `${padL},${padT + plotH} ${pts.join(" ")} ${(count > 1 ? padL + (count - 1) * stepX : padL + plotW / 2).toFixed(1)},${padT + plotH}`;
    return `<div class="chart-box">${title ? `<div class="chart-title">${title}</div>` : ""}<svg viewBox="0 0 ${W} ${H}" width="100%" height="220" xmlns="http://www.w3.org/2000/svg">${gridLines}<polygon points="${areaPts}" fill="${theme.accent}" opacity="0.10"/><polyline points="${pts.join(" ")}" fill="none" stroke="${theme.accent}" stroke-width="2.5" stroke-linejoin="round"/>${dots.join("")}${xLabels.join("")}</svg></div>`;
  }

  // Default: rounded bar chart
  const slotW = plotW / count;
  const barW = Math.min(44, Math.max(14, slotW * 0.56));
  const bars = [];
  for (let i = 0; i < count; i += 1) {
    const val = Math.max(0, values[i]);
    const h = (val / maxVal) * plotH;
    const x = padL + i * slotW + (slotW - barW) / 2;
    const y = padT + plotH - h;
    const color = palette[i % palette.length];
    bars.push(`<rect x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${barW.toFixed(1)}" height="${Math.max(1, h).toFixed(1)}" rx="4" fill="${color}"/><text x="${(x + barW / 2).toFixed(1)}" y="${(y - 6).toFixed(1)}" text-anchor="middle" font-size="10" font-weight="600" fill="#1e293b">${val}</text><text x="${(x + barW / 2).toFixed(1)}" y="${H - 12}" text-anchor="middle" font-size="10.5" fill="#475569">${escapeHtml(labels[i].slice(0, 10))}</text>`);
  }
  return `<div class="chart-box">${title ? `<div class="chart-title">${title}</div>` : ""}<svg viewBox="0 0 ${W} ${H}" width="100%" height="220" xmlns="http://www.w3.org/2000/svg">${gridLines}<line x1="${padL}" y1="${padT + plotH}" x2="${W - padR}" y2="${padT + plotH}" stroke="#94a3b8"/>${bars.join("")}</svg></div>`;
}

async function buildPrintablePdfHtml({
  title = "",
  subtitle = "",
  content = "",
  headers = null,
  rows = null,
  theme: themeKey = "tech",
  style = "",
  charts = null,
  images = null,
  resolveDriveImage = null,
} = {}) {
  const chosenKey = String(themeKey || style || "tech").trim().toLowerCase();
  const theme = PDF_THEMES[chosenKey] || PDF_THEMES.tech;

  const lines = String(content || "").split(/\r?\n/);
  const parts = [];
  const tocEntries = [];
  let embeddedImgCount = 0;
  let i = 0;

  while (i < lines.length) {
    const trimmed = lines[i].trim();
    if (!trimmed) {
      i += 1;
      continue;
    }
    // Display math block $$ ... $$
    if (trimmed.startsWith("$$")) {
      if (trimmed.length > 4 && trimmed.endsWith("$$")) {
        parts.push(`<div class="math-block">${renderLatexOffline(trimmed.slice(2, -2), true)}</div>`);
        i += 1;
        continue;
      }
      const mLines = [trimmed.slice(2)];
      i += 1;
      while (i < lines.length && !lines[i].trim().endsWith("$$")) {
        mLines.push(lines[i]);
        i += 1;
      }
      if (i < lines.length) {
        mLines.push(lines[i].trim().replace(/\$\$$/, ""));
        i += 1;
      }
      parts.push(`<div class="math-block">${renderLatexOffline(mLines.join("\n"), true)}</div>`);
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
    // Standalone Markdown image
    const imgMatch = trimmed.match(/^!\[([^\]]*)\]\(([^)]+)\)$/);
    if (imgMatch && embeddedImgCount < MAX_EMBEDDED_IMAGES_PER_DOC) {
      const loaded = await resolveSafeImageEntry(resolveDriveImage, imgMatch[2], imgMatch[1]);
      if (loaded) {
        embeddedImgCount += 1;
        parts.push(
          `<figure class="doc-figure"><img src="${loaded.dataUrl}" alt="${escapeHtml(loaded.caption || "插图")}" />${
            loaded.caption ? `<figcaption>${escapeHtml(loaded.caption)}</figcaption>` : ""
          }</figure>`
        );
      }
      i += 1;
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
    if (h1) {
      tocEntries.push(stripMdInline(h1[1]));
      parts.push(`<h1>${renderInlineMdHtml(h1[1])}</h1>`);
    } else if (h2) {
      parts.push(`<h2>${renderInlineMdHtml(h2[1])}</h2>`);
    } else if (h3) {
      parts.push(`<h3>${renderInlineMdHtml(h3[1])}</h3>`);
    } else if (/^-{3,}$/.test(trimmed)) {
      parts.push("<hr/>");
    } else {
      parts.push(`<p>${renderInlineMdHtml(trimmed)}</p>`);
    }
    i += 1;
  }

  if (Array.isArray(charts) && charts.length) {
    for (const ch of charts.slice(0, 6)) {
      const svgHtml = buildOfflineSvgChartHtml(ch, theme);
      if (svgHtml) parts.push(svgHtml);
    }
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

  if (Array.isArray(images) && images.length) {
    for (const item of images) {
      if (embeddedImgCount >= MAX_EMBEDDED_IMAGES_PER_DOC) break;
      const p = typeof item === "string" ? item : item?.path;
      const cap = typeof item === "string" ? "" : item?.caption;
      const loaded = await resolveSafeImageEntry(resolveDriveImage, p, cap);
      if (loaded) {
        embeddedImgCount += 1;
        parts.push(
          `<figure class="doc-figure"><img src="${loaded.dataUrl}" alt="${escapeHtml(loaded.caption || "插图")}" />${
            loaded.caption ? `<figcaption>${escapeHtml(loaded.caption)}</figcaption>` : ""
          }</figure>`
        );
      }
    }
  }

  if (!parts.length) {
    parts.push("<p>（空文档）</p>");
  }

  const safeTitle = escapeHtml(stripMdInline(title) || "整理文档");
  const safeSub = escapeHtml(stripMdInline(subtitle) || "");
  const dateStr = new Date().toISOString().slice(0, 10);
  const isPlainPdf = Boolean(theme.plain);
  const tocHtml = !isPlainPdf && tocEntries.length >= 3
    ? `<div class="doc-toc"><div class="doc-toc-title">内容目录</div><ol>${tocEntries.map((t) => `<li>${escapeHtml(t)}</li>`).join("")}</ol></div>`
    : "";
  const firstHeadingMatch = sanitizeDocumentText(content || "").trim().match(/^#\s+([^\r\n]+)/);
  const plainStartsWithTitle = Boolean(
    isPlainPdf && safeTitle && firstHeadingMatch && escapeHtml(stripMdInline(firstHeadingMatch[1])) === safeTitle
  );
  const bannerHtml = isPlainPdf
    ? (safeTitle && !plainStartsWithTitle ? `<h1 class="plain-doc-title">${safeTitle}</h1>` : "")
    : `<div class="doc-banner">
    <div class="doc-title">${safeTitle}</div>
    ${safeSub ? `<div class="doc-subtitle">${safeSub}</div>` : ""}
    <div class="doc-meta">DPSir 智云盘 · 网盘智能体整理生成 · ${dateStr}</div>
  </div>`;

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8" />
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:;" />
<title>${safeTitle}</title>
<style>
  @page {
    size: A4;
    margin: ${isPlainPdf ? "18mm 16mm 18mm 16mm" : "20mm 16mm 20mm 16mm"};${isPlainPdf ? "" : `
    @top-right {
      content: "${safeTitle.replace(/"/g, "'")}";
      font-family: "Microsoft YaHei", sans-serif;
      font-size: 8pt;
      color: #94a3b8;
    }
    @bottom-center {
      content: "第 " counter(page) " 页 / 共 " counter(pages) " 页";
      font-family: "Microsoft YaHei", sans-serif;
      font-size: 8.5pt;
      color: #64748b;
    }`}
  }
  @page :first {
    @top-right { content: none; }
  }
  * { box-sizing: border-box; }
  body {
    margin: 0;
    font-family: ${theme.font};
    font-size: ${theme.serif ? "11pt" : "10.5pt"};
    line-height: ${isPlainPdf ? "1.68" : "1.76"};
    color: ${isPlainPdf ? "#111111" : "#1e293b"};
    background: #ffffff;
  }
  .plain-doc-title {
    margin: 0 0 14px;
    font-size: 16pt;
    font-weight: 700;
    color: #111111;
    border: none;
    padding: 0;
  }
  .doc-banner {
    padding: 16px 20px;
    margin-bottom: 18px;
    border-radius: 10px;
    background: ${theme.bannerBg};
    border: 1px solid ${theme.bannerBorder};
    border-left: 5px solid ${theme.warm};
  }
  .doc-title {
    margin: 0;
    font-size: 19pt;
    font-weight: 800;
    color: #0f172a;
    line-height: 1.3;
    font-family: "Microsoft YaHei", "SimHei", ${PDF_FONT_EMOJI}, sans-serif;
  }
  .doc-subtitle {
    margin-top: 6px;
    font-size: 10pt;
    color: #334155;
  }
  .doc-meta {
    margin-top: 8px;
    font-size: 8.6pt;
    color: #64748b;
  }
  .doc-toc {
    margin: 0 0 18px;
    padding: 12px 16px;
    background: #f8fafc;
    border: 1px solid #e2e8f0;
    border-radius: 8px;
    break-inside: avoid;
  }
  .doc-toc-title {
    font-size: 10pt;
    font-weight: 700;
    color: ${theme.primary};
    margin-bottom: 6px;
    font-family: "Microsoft YaHei", sans-serif;
  }
  .doc-toc ol {
    margin: 0;
    padding-left: 20px;
    columns: 2;
    column-gap: 24px;
    font-size: 9.2pt;
    color: #334155;
  }
  .doc-toc li { margin-bottom: 3px; }
  h1 {
    font-size: ${isPlainPdf ? "14pt" : "14.5pt"};
    color: ${theme.primary};
    ${isPlainPdf ? "" : `border-bottom: 1.5px solid ${theme.bannerBorder}; padding-bottom: 5px;`}
    margin: ${isPlainPdf ? "18px 0 8px" : "22px 0 10px"};
    break-after: avoid;
    font-family: "Microsoft YaHei", "SimHei", ${PDF_FONT_EMOJI}, sans-serif;
  }
  h2 {
    font-size: ${isPlainPdf ? "12pt" : "12.2pt"};
    color: ${theme.accent};
    margin: 15px 0 7px;
    break-after: avoid;
    font-family: "Microsoft YaHei", "SimHei", ${PDF_FONT_EMOJI}, sans-serif;
  }
  h3 {
    font-size: 11pt;
    color: ${isPlainPdf ? "#111111" : "#334155"};
    margin: 12px 0 6px;
    break-after: avoid;
    font-family: "Microsoft YaHei", "SimHei", ${PDF_FONT_EMOJI}, sans-serif;
  }
  p { margin: 0 0 9px; text-align: ${isPlainPdf ? "left" : "justify"}; word-break: break-word; ${theme.serif ? "text-indent: 2em;" : ""} }
  ul, ol { margin: 0 0 10px; padding-left: 22px; }
  li { margin-bottom: 4px; }
  blockquote {
    margin: 10px 0;
    padding: ${isPlainPdf ? "4px 12px" : "9px 14px"};
    background: ${theme.quoteBg};
    border-left: ${isPlainPdf ? "2px solid #999999" : `3.5px solid ${theme.accent}`};
    color: ${isPlainPdf ? "#222222" : "#334155"};
    border-radius: ${isPlainPdf ? "0" : "0 6px 6px 0"};
    break-inside: avoid;
  }
  code {
    font-family: Consolas, "Courier New", "Microsoft YaHei", monospace;
    font-size: 9.2pt;
    background: ${isPlainPdf ? "transparent" : "#f1f5f9"};
    color: ${isPlainPdf ? "#111111" : "#0f172a"};
    padding: ${isPlainPdf ? "0" : "1px 5px"};
    border-radius: 4px;
  }
  pre {
    background: ${isPlainPdf ? "#ffffff" : "#f8fafc"};
    border: 1px solid ${isPlainPdf ? "#cccccc" : "#e2e8f0"};
    border-radius: ${isPlainPdf ? "2px" : "8px"};
    padding: 9px 11px;
    overflow: hidden;
    white-space: pre-wrap;
    word-break: break-word;
    font-size: 8.8pt;
    line-height: 1.5;
    margin: 10px 0;
    break-inside: avoid;
  }
  pre code { background: transparent; padding: 0; }
  table {
    width: 100%;
    border-collapse: collapse;
    margin: 12px 0;
    font-size: 9.4pt;
    break-inside: auto;
  }
  thead { display: table-header-group; }
  tr { break-inside: avoid; }
  th, td {
    border: 1px solid ${isPlainPdf ? "#333333" : "#cbd5e1"};
    padding: 6px 8px;
    text-align: left;
    vertical-align: top;
    word-break: break-word;
  }
  th {
    background: ${theme.thBg};
    color: ${theme.thColor};
    font-weight: 700;
    font-family: "Microsoft YaHei", ${PDF_FONT_EMOJI}, sans-serif;
  }
  tbody tr:nth-child(even) { background: ${theme.zebra}; }
  .doc-figure {
    margin: 14px 0;
    text-align: center;
    break-inside: avoid;
  }
  .doc-figure img {
    max-width: 92%;
    max-height: 115mm;
    border-radius: ${isPlainPdf ? "0" : "6px"};
    border: ${isPlainPdf ? "none" : "1px solid #e2e8f0"};
    object-fit: contain;
  }
  .doc-figure figcaption {
    margin-top: 6px;
    font-size: 9pt;
    color: ${isPlainPdf ? "#444444" : "#64748b"};
  }
  .chart-box {
    margin: 14px 0;
    padding: 12px 14px;
    border: 1px solid #e2e8f0;
    border-radius: 8px;
    background: #ffffff;
    break-inside: avoid;
  }
  .chart-title {
    font-size: 10pt;
    font-weight: 700;
    color: ${theme.primary};
    margin-bottom: 6px;
    text-align: center;
    font-family: "Microsoft YaHei", sans-serif;
  }
  .math-block {
    margin: 10px 0;
    padding: 8px 12px;
    text-align: center;
    background: ${isPlainPdf ? "transparent" : "#f8fafc"};
    border-radius: 6px;
    break-inside: avoid;
    font-size: 11.5pt;
  }
  hr { border: none; border-top: 1px solid ${isPlainPdf ? "#cccccc" : "#e2e8f0"}; margin: 14px 0; }
</style>
</head>
<body>
  ${bannerHtml}
  ${tocHtml}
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

  const htmlContent = await buildPrintablePdfHtml(payload);

  return runSerializedPdfRender(async () => {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "dpsir-agent-pdf-"));
    const profileDir = path.join(tmpDir, "profile");
    const htmlFile = path.join(tmpDir, "doc.html");
    const pdfFile = path.join(tmpDir, "doc.pdf");
    try {
      await fsp.writeFile(htmlFile, "\uFEFF" + htmlContent, "utf8");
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

function markdownToCleanPlainText(raw = "") {
  const cleaned = normalizeAiHtmlBreaks(raw, "\n");
  const lines = cleaned.split(/\r?\n/);
  const out = [];
  let inFence = false;
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.startsWith("```")) {
      inFence = !inFence;
      continue;
    }
    if (inFence) {
      out.push(line);
      continue;
    }
    // Skip Markdown table separator rows (| --- | :--- |)
    if (trimmed.includes("|") && /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)+\|?\s*$/.test(trimmed)) {
      continue;
    }
    if (/^-{3,}$/.test(trimmed)) {
      out.push("----------------------------------------");
      continue;
    }
    let text = line;
    // Strip heading hashes
    text = text.replace(/^\s*#{1,6}\s+/, "");
    // Strip blockquote >
    text = text.replace(/^\s*>\s?/, "");
    // Pipe tables -> tab-aligned readable text
    if (trimmed.startsWith("|") && trimmed.endsWith("|")) {
      text = trimmed
        .replace(/^\|/, "")
        .replace(/\|$/, "")
        .split("|")
        .map((c) => c.trim())
        .join("  |  ");
    }
    // Images & links
    text = text.replace(/!\[([^\]]*)\]\([^)]+\)/g, (_, cap) => (cap ? `[图片：${cap}]` : "[图片]"));
    text = text.replace(/\[([^\]]+)\]\(([^)]+)\)/g, "$1 ($2)");
    // Inline bold/italic/code
    text = text
      .replace(/\*\*(.+?)\*\*/g, "$1")
      .replace(/__(.+?)__/g, "$1")
      .replace(/(?<!\*)\*([^*\n]+?)\*(?!\*)/g, "$1")
      .replace(/`([^`]+)`/g, "$1");
    out.push(text);
  }
  return out.join("\r\n").replace(/(\r\n){3,}/g, "\r\n\r\n").trim();
}

function buildPlainTextBuffer({ title = "", content = "" } = {}) {
  const cleanTitle = stripMdInline(sanitizeDocumentText(title || ""));
  const body = markdownToCleanPlainText(content || "");
  const firstLine = body.split(/\r?\n/)[0]?.trim() || "";
  const full = cleanTitle && firstLine !== cleanTitle
    ? `${cleanTitle}\r\n\r\n${body}`
    : body;
  // UTF-8 BOM guarantees Windows Notepad / WPS / Office never misdetect GBK mojibake
  return Buffer.from("\uFEFF" + full + "\r\n", "utf8");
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
      : (typeof payload.content === "string" ? sanitizeDocumentText(payload.content) : JSON.stringify(payload, null, 2));
    return Buffer.from(raw, "utf8");
  }
  if (ext === ".txt") {
    return buildPlainTextBuffer(payload);
  }
  // .md (clean UTF-8 without broken control chars)
  const cleanMd = sanitizeDocumentText(payload.content || "");
  const header = payload.title && ext === ".md" && !cleanMd.trim().startsWith("#")
    ? `# ${stripMdInline(sanitizeDocumentText(payload.title))}\n\n`
    : "";
  return Buffer.from(`${header}${cleanMd}`, "utf8");
}

module.exports = {
  buildXlsxBuffer,
  buildDocxBuffer,
  buildPptxBuffer,
  buildPdfBuffer,
  buildPrintablePdfHtml,
  buildPlainTextBuffer,
  buildCsvBuffer,
  buildAgentDocumentBuffer,
  probeImageDimensions,
  sanitizeDocumentText,
};
