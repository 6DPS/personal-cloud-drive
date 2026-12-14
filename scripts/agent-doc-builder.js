"use strict";

const path = require("path");
const XLSX = require("xlsx");
const JSZip = require("jszip");

function escapeXml(text = "") {
  return String(text == null ? "" : text)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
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
 * Generate a file buffer according to extension (.xlsx / .docx / .md / .txt / .csv / .json).
 */
async function buildAgentDocumentBuffer(filePath, payload = {}) {
  const ext = path.extname(String(filePath || "")).toLowerCase();
  if (ext === ".xlsx") {
    return buildXlsxBuffer(payload);
  }
  if (ext === ".docx") {
    return buildDocxBuffer(payload);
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
  buildCsvBuffer,
  buildAgentDocumentBuffer,
};
