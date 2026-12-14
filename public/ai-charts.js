"use strict";

(function () {
  const ECHARTS_URL = "/vendor/echarts/echarts.min.js";
  const MERMAID_URL = "/vendor/mermaid/mermaid.min.js";
  const DPSIR_PALETTE = [
    "#2563eb",
    "#06b6d4",
    "#10b981",
    "#8b5cf6",
    "#f59e0b",
    "#ef4444",
    "#0ea5e9",
    "#14b8a6",
  ];

  let echartsLoadPromise = null;
  let mermaidLoadPromise = null;
  let mermaidRenderSeq = 0;
  const activeRecords = new Set();

  function isDarkTheme() {
    return document.documentElement.getAttribute("data-theme") === "dark";
  }

  function loadScriptOnce(src, globalName) {
    if (window[globalName]) return Promise.resolve(window[globalName]);
    return new Promise((resolve, reject) => {
      const existing = document.querySelector(`script[data-ai-viz-src="${src}"]`);
      if (existing) {
        if (window[globalName]) return resolve(window[globalName]);
        existing.addEventListener("load", () => resolve(window[globalName]), { once: true });
        existing.addEventListener("error", () => reject(new Error(`加载失败: ${src}`)), { once: true });
        return;
      }
      const script = document.createElement("script");
      script.src = src;
      script.async = true;
      script.dataset.aiVizSrc = src;
      script.onload = () => {
        if (window[globalName]) resolve(window[globalName]);
        else reject(new Error(`全局对象 ${globalName} 未就绪`));
      };
      script.onerror = () => reject(new Error(`脚本加载失败: ${src}`));
      document.head.appendChild(script);
    });
  }

  function ensureEcharts() {
    if (!echartsLoadPromise) {
      echartsLoadPromise = loadScriptOnce(ECHARTS_URL, "echarts").catch((err) => {
        echartsLoadPromise = null;
        throw err;
      });
    }
    return echartsLoadPromise;
  }

  function ensureMermaid() {
    if (!mermaidLoadPromise) {
      mermaidLoadPromise = loadScriptOnce(MERMAID_URL, "mermaid").catch((err) => {
        mermaidLoadPromise = null;
        throw err;
      });
    }
    return mermaidLoadPromise;
  }

  function stripJsonCommentsOutsideStrings(input) {
    let out = "";
    let inString = false;
    let escaped = false;
    for (let i = 0; i < input.length; i++) {
      const ch = input[i];
      const next = input[i + 1];
      if (inString) {
        out += ch;
        if (escaped) {
          escaped = false;
        } else if (ch === "\\") {
          escaped = true;
        } else if (ch === '"') {
          inString = false;
        }
        continue;
      }
      if (ch === '"') {
        inString = true;
        out += ch;
        continue;
      }
      if (ch === "/" && next === "/") {
        while (i < input.length && input[i] !== "\n") i++;
        out += "\n";
        continue;
      }
      if (ch === "/" && next === "*") {
        i += 2;
        while (i < input.length && !(input[i] === "*" && input[i + 1] === "/")) i++;
        i += 1;
        continue;
      }
      out += ch;
    }
    return out;
  }

  function sanitizePlainJsonObject(value, depth = 0) {
    if (depth > 16 || value === null || value === undefined) return value;
    if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
      return value;
    }
    if (Array.isArray(value)) {
      return value.slice(0, 500).map((item) => sanitizePlainJsonObject(item, depth + 1));
    }
    if (typeof value === "object") {
      const clean = {};
      for (const [k, v] of Object.entries(value)) {
        if (k === "__proto__" || k === "constructor" || k === "prototype") continue;
        // Strip accidental inline JS function strings
        if (typeof v === "string" && /^\s*(?:function\s*\(|\([^)]*\)\s*=>)/.test(v)) continue;
        clean[k] = sanitizePlainJsonObject(v, depth + 1);
      }
      return clean;
    }
    return undefined;
  }

  function parseEchartsOption(rawText) {
    const trimmed = String(rawText || "").replace(/^\uFEFF/, "").trim();
    if (!trimmed || !trimmed.startsWith("{")) return null;
    try {
      const direct = JSON.parse(trimmed);
      return validateEchartsOption(direct);
    } catch {
      try {
        const cleaned = stripJsonCommentsOutsideStrings(trimmed)
          .replace(/,\s*([}\]])/g, "$1")
          .trim();
        const parsed = JSON.parse(cleaned);
        return validateEchartsOption(parsed);
      } catch {
        return null;
      }
    }
  }

  function validateEchartsOption(obj) {
    if (!obj || typeof obj !== "object" || Array.isArray(obj)) return null;
    const hasCoreField = Boolean(
      obj.series ||
      obj.dataset ||
      obj.xAxis ||
      obj.yAxis ||
      obj.radar ||
      obj.polar
    );
    if (!hasCoreField) return null;
    return sanitizePlainJsonObject(obj);
  }

  function extractEchartsTitle(option) {
    if (!option) return "";
    if (Array.isArray(option.title)) {
      return String(option.title[0]?.text || "").trim();
    }
    if (option.title && typeof option.title === "object") {
      return String(option.title.text || "").trim();
    }
    return "";
  }

  function normalizeAxisTheme(axis, textColor, lineColor, splitLineColor) {
    if (!axis) return axis;
    if (Array.isArray(axis)) {
      return axis.map((a) => normalizeAxisTheme(a, textColor, lineColor, splitLineColor));
    }
    if (typeof axis !== "object") return axis;
    return {
      ...axis,
      axisLabel: {
        color: textColor,
        fontSize: 11.5,
        ...(axis.axisLabel || {}),
      },
      axisLine: {
        lineStyle: { color: lineColor },
        ...(axis.axisLine || {}),
      },
      splitLine: {
        lineStyle: { color: splitLineColor, type: "dashed" },
        ...(axis.splitLine || {}),
      },
      nameTextStyle: {
        color: textColor,
        fontSize: 11.5,
        ...(axis.nameTextStyle || {}),
      },
    };
  }

  function applyThemeToEchartsOption(rawOption, dark) {
    const option = JSON.parse(JSON.stringify(rawOption));
    const textColor = dark ? "#cbd5e1" : "#475569";
    const strongColor = dark ? "#f1f5f9" : "#1e293b";
    const lineColor = dark ? "rgba(255,255,255,0.16)" : "#cbd5e1";
    const splitLineColor = dark ? "rgba(255,255,255,0.08)" : "#e8eef7";
    const tooltipBg = dark ? "rgba(15, 23, 42, 0.94)" : "rgba(255, 255, 255, 0.96)";
    const tooltipBorder = dark ? "rgba(56, 189, 248, 0.3)" : "#d8e5f4";

    option.backgroundColor = "transparent";
    if (!Array.isArray(option.color) || !option.color.length) {
      option.color = DPSIR_PALETTE;
    }
    option.textStyle = {
      fontFamily: '-apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif',
      color: textColor,
      ...(option.textStyle || {}),
    };

    // Header already displays the main title; keep subtext if any, otherwise hide duplicate title
    if (option.title) {
      if (Array.isArray(option.title)) {
        option.title = option.title.map((t) => ({ ...t, show: false }));
      } else if (typeof option.title === "object") {
        option.title = { ...option.title, show: false };
      }
    }

    const seriesList = Array.isArray(option.series) ? option.series : (option.series ? [option.series] : []);
    const hasPieOrRadar = seriesList.some((s) => s && (s.type === "pie" || s.type === "radar" || s.type === "funnel" || s.type === "gauge"));

    option.tooltip = {
      trigger: hasPieOrRadar ? "item" : "axis",
      confine: true,
      backgroundColor: tooltipBg,
      borderColor: tooltipBorder,
      borderWidth: 1,
      textStyle: { color: strongColor, fontSize: 12.5 },
      ...(option.tooltip || {}),
    };

    if (option.legend) {
      const styleLegend = (lg) => ({
        top: 2,
        left: "center",
        itemWidth: 12,
        itemHeight: 8,
        textStyle: { color: textColor, fontSize: 11.5, ...(lg?.textStyle || {}) },
        ...lg,
      });
      option.legend = Array.isArray(option.legend) ? option.legend.map(styleLegend) : styleLegend(option.legend);
    } else if (seriesList.length > 1 || hasPieOrRadar) {
      option.legend = {
        top: 2,
        left: "center",
        itemWidth: 12,
        itemHeight: 8,
        textStyle: { color: textColor, fontSize: 11.5 },
      };
    }

    if (option.xAxis) {
      option.xAxis = normalizeAxisTheme(option.xAxis, textColor, lineColor, splitLineColor);
    }
    if (option.yAxis) {
      option.yAxis = normalizeAxisTheme(option.yAxis, textColor, lineColor, splitLineColor);
    }
    if (!hasPieOrRadar && (option.xAxis || option.yAxis)) {
      option.grid = {
        left: 16,
        right: 18,
        top: 38,
        bottom: 16,
        containLabel: true,
        ...(option.grid || {}),
      };
    }
    if (option.radar) {
      const styleRadar = (r) => ({
        center: ["50%", "55%"],
        radius: "62%",
        axisName: { color: textColor, fontSize: 11.5, ...(r?.axisName || {}) },
        splitLine: { lineStyle: { color: splitLineColor }, ...(r?.splitLine || {}) },
        splitArea: { areaStyle: { color: dark ? ["rgba(255,255,255,0.02)", "rgba(255,255,255,0.04)"] : ["rgba(37,99,235,0.02)", "rgba(255,255,255,0.6)"] }, ...(r?.splitArea || {}) },
        axisLine: { lineStyle: { color: lineColor }, ...(r?.axisLine || {}) },
        ...r,
      });
      option.radar = Array.isArray(option.radar) ? option.radar.map(styleRadar) : styleRadar(option.radar);
    }

    if (Array.isArray(option.series)) {
      option.series = option.series.map((s) => {
        if (!s || typeof s !== "object") return s;
        if (s.type === "bar") {
          return {
            barMaxWidth: 42,
            itemStyle: { borderRadius: [5, 5, 0, 0], ...(s.itemStyle || {}) },
            ...s,
          };
        }
        if (s.type === "pie") {
          return {
            center: s.center || ["50%", "56%"],
            radius: s.radius || ["36%", "66%"],
            label: { color: textColor, fontSize: 11.5, ...(s.label || {}) },
            ...s,
          };
        }
        return s;
      });
    }

    return option;
  }

  function sanitizeFilenamePart(text = "", fallback = "AI图表") {
    const cleaned = String(text || "")
      .replace(/[\\/:*?"<>|\r\n]+/g, "_")
      .replace(/\s+/g, "_")
      .replace(/^_+|_+$/g, "")
      .slice(0, 36);
    return cleaned || fallback;
  }

  function buildExportFilename(title, kind, ext = "png") {
    const now = new Date();
    const pad = (n) => String(n).padStart(2, "0");
    const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}_${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
    const base = sanitizeFilenamePart(title, kind === "mermaid" ? "AI流程图" : "AI统计图");
    return `${base}_${stamp}.${ext}`;
  }

  function dataUrlToBlob(dataUrl) {
    const parts = String(dataUrl || "").split(",");
    const mimeMatch = parts[0]?.match(/:(.*?);/);
    const mime = mimeMatch ? mimeMatch[1] : "image/png";
    const binary = atob(parts[1] || "");
    const len = binary.length;
    const bytes = new Uint8Array(len);
    for (let i = 0; i < len; i++) bytes[i] = binary.charCodeAt(i);
    return new Blob([bytes], { type: mime });
  }

  function triggerBlobDownload(blob, filename) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1500);
  }

  async function renderSvgElementToPngBlob(svgEl, dark) {
    const clone = svgEl.cloneNode(true);
    const rect = svgEl.getBoundingClientRect();
    let width = Math.ceil(rect.width || 0);
    let height = Math.ceil(rect.height || 0);
    const vb = clone.getAttribute("viewBox");
    if ((!width || !height) && vb) {
      const parts = vb.split(/[\s,]+/).map(Number);
      if (parts.length === 4 && parts[2] > 0 && parts[3] > 0) {
        width = Math.ceil(parts[2]);
        height = Math.ceil(parts[3]);
      }
    }
    width = Math.max(width || 640, 320);
    height = Math.max(height || 300, 160);
    clone.setAttribute("xmlns", "http://www.w3.org/2000/svg");
    clone.setAttribute("width", String(width));
    clone.setAttribute("height", String(height));

    const serializer = new XMLSerializer();
    const svgString = serializer.serializeToString(clone);
    const svgBase64 = btoa(unescape(encodeURIComponent(svgString)));
    const imgUrl = `data:image/svg+xml;base64,${svgBase64}`;

    const img = await new Promise((resolve, reject) => {
      const image = new Image();
      image.onload = () => resolve(image);
      image.onerror = () => reject(new Error("SVG 转图片失败"));
      image.src = imgUrl;
    });

    const scale = 2;
    const pad = 20;
    const canvas = document.createElement("canvas");
    canvas.width = (width + pad * 2) * scale;
    canvas.height = (height + pad * 2) * scale;
    const ctx = canvas.getContext("2d");
    ctx.scale(scale, scale);
    ctx.fillStyle = dark ? "#171a21" : "#ffffff";
    ctx.fillRect(0, 0, width + pad * 2, height + pad * 2);
    ctx.drawImage(img, pad, pad, width, height);

    const pngBlob = await new Promise((resolve, reject) => {
      try {
        canvas.toBlob((blob) => {
          if (blob) resolve(blob);
          else reject(new Error("PNG 编码失败"));
        }, "image/png");
      } catch (err) {
        reject(err);
      }
    });
    return { blob: pngBlob, ext: "png" };
  }

  function pruneDisconnectedRecords() {
    for (const rec of [...activeRecords]) {
      if (!rec.card || !rec.card.isConnected) {
        try { rec.resizeObserver?.disconnect(); } catch {}
        try { rec.chart?.dispose(); } catch {}
        activeRecords.delete(rec);
      }
    }
  }

  function buildVizCardShell({ kind, title, sourceText, onExportPng, onSaveToDrive }) {
    const card = document.createElement("div");
    card.className = `ai-viz-card ai-viz-${kind}`;

    const head = document.createElement("div");
    head.className = "ai-viz-head";

    const titleGroup = document.createElement("div");
    titleGroup.className = "ai-viz-title-group";

    const tag = document.createElement("span");
    tag.className = `ai-viz-tag ${kind}`;
    tag.textContent = kind === "mermaid" ? "Mermaid 流程图" : "ECharts 统计图";

    const titleEl = document.createElement("span");
    titleEl.className = "ai-viz-title";
    titleEl.textContent = title || (kind === "mermaid" ? "结构 / 流程示意" : "数据可视化统计图");
    titleEl.title = titleEl.textContent;

    titleGroup.append(tag, titleEl);

    const actions = document.createElement("div");
    actions.className = "ai-viz-actions";

    const sourceBtn = document.createElement("button");
    sourceBtn.type = "button";
    sourceBtn.className = "ai-viz-btn";
    sourceBtn.textContent = "源码";
    sourceBtn.title = "切换查看图表原始代码";

    const exportBtn = document.createElement("button");
    exportBtn.type = "button";
    exportBtn.className = "ai-viz-btn primary";
    exportBtn.textContent = "导出 PNG";
    exportBtn.title = "下载高清 PNG 图片到本地";

    const saveBtn = document.createElement("button");
    saveBtn.type = "button";
    saveBtn.className = "ai-viz-btn primary";
    saveBtn.textContent = "存入网盘";
    saveBtn.title = "直接将高清图表保存到当前网盘文件夹";

    actions.append(sourceBtn, exportBtn, saveBtn);
    head.append(titleGroup, actions);

    const body = document.createElement("div");
    body.className = "ai-viz-body";

    const canvasHost = document.createElement("div");
    canvasHost.className = kind === "mermaid" ? "ai-viz-mermaid-host" : "ai-viz-echarts-host";
    canvasHost.innerHTML = '<div class="ai-viz-loading">正在渲染高清图表...</div>';

    const sourceWrap = document.createElement("div");
    sourceWrap.className = "ai-viz-source hidden";
    const sourcePre = document.createElement("pre");
    const sourceCode = document.createElement("code");
    sourceCode.textContent = sourceText;
    sourcePre.appendChild(sourceCode);
    sourceWrap.appendChild(sourcePre);

    body.append(canvasHost, sourceWrap);
    card.append(head, body);

    sourceBtn.addEventListener("click", () => {
      const showingSource = !sourceWrap.classList.contains("hidden");
      sourceWrap.classList.toggle("hidden", showingSource);
      canvasHost.classList.toggle("hidden", !showingSource);
      sourceBtn.textContent = showingSource ? "源码" : "图表";
      sourceBtn.classList.toggle("active", !showingSource);
    });

    exportBtn.addEventListener("click", async () => {
      if (exportBtn.disabled) return;
      exportBtn.disabled = true;
      const orig = exportBtn.textContent;
      exportBtn.textContent = "导出中...";
      try {
        await onExportPng();
        exportBtn.textContent = "已导出 ✓";
        window.setTimeout(() => {
          exportBtn.textContent = orig;
          exportBtn.disabled = false;
        }, 1600);
      } catch (err) {
        console.warn("导出图表失败:", err);
        exportBtn.textContent = "导出失败";
        window.setTimeout(() => {
          exportBtn.textContent = orig;
          exportBtn.disabled = false;
        }, 1800);
      }
    });

    saveBtn.addEventListener("click", async () => {
      if (saveBtn.disabled) return;
      saveBtn.disabled = true;
      const orig = saveBtn.textContent;
      saveBtn.textContent = "保存中...";
      try {
        await onSaveToDrive();
        saveBtn.textContent = "已存入 ✓";
        window.setTimeout(() => {
          saveBtn.textContent = orig;
          saveBtn.disabled = false;
        }, 2000);
      } catch (err) {
        console.warn("存入网盘失败:", err);
        saveBtn.textContent = "保存失败";
        window.setTimeout(() => {
          saveBtn.textContent = orig;
          saveBtn.disabled = false;
        }, 2000);
      }
    });

    return { card, canvasHost, sourceWrap, titleEl };
  }

  function restoreFallbackCodeBlock(card, originalPre) {
    if (card && card.parentNode && originalPre) {
      card.parentNode.replaceChild(originalPre, card);
    }
  }

  function waitUntilConnected(el) {
    if (el && el.isConnected) return Promise.resolve(true);
    return new Promise((resolve) => {
      requestAnimationFrame(() => {
        if (el && el.isConnected) resolve(true);
        else {
          requestAnimationFrame(() => resolve(Boolean(el && el.isConnected)));
        }
      });
    });
  }

  function mountEchartsCard(preEl, rawText, parsedOption) {
    const title = extractEchartsTitle(parsedOption) || "数据可视化统计图";
    const record = {
      kind: "echarts",
      card: null,
      host: null,
      option: parsedOption,
      chart: null,
      resizeObserver: null,
      rerender: null,
    };

    const getPngBlob = async () => {
      if (!record.chart) throw new Error("图表尚未初始化");
      const dataUrl = record.chart.getDataURL({
        type: "png",
        pixelRatio: 2,
        backgroundColor: isDarkTheme() ? "#171a21" : "#ffffff",
      });
      return { blob: dataUrlToBlob(dataUrl), ext: "png" };
    };

    const { card, canvasHost } = buildVizCardShell({
      kind: "echarts",
      title,
      sourceText: rawText,
      onExportPng: async () => {
        const { blob, ext } = await getPngBlob();
        triggerBlobDownload(blob, buildExportFilename(title, "echarts", ext));
      },
      onSaveToDrive: async () => {
        if (typeof window.__dpsirSaveAiChartToDrive !== "function") {
          throw new Error("保存接口不可用");
        }
        const { blob, ext } = await getPngBlob();
        await window.__dpsirSaveAiChartToDrive(blob, buildExportFilename(title, "echarts", ext));
      },
    });

    record.card = card;
    record.host = canvasHost;
    preEl.parentNode.replaceChild(card, preEl);

    const renderInstance = async () => {
      const echarts = await ensureEcharts();
      const connected = await waitUntilConnected(card);
      if (!connected) return;
      canvasHost.innerHTML = "";
      if (record.chart) {
        try { record.chart.dispose(); } catch {}
        record.chart = null;
      }
      const chart = echarts.init(canvasHost, null, { renderer: "canvas" });
      chart.setOption(applyThemeToEchartsOption(parsedOption, isDarkTheme()), true);
      record.chart = chart;

      if (!record.resizeObserver && typeof ResizeObserver === "function") {
        let rafId = 0;
        const ro = new ResizeObserver(() => {
          if (rafId) cancelAnimationFrame(rafId);
          rafId = requestAnimationFrame(() => {
            rafId = 0;
            if (record.chart && card.isConnected) {
              try { record.chart.resize(); } catch {}
            }
          });
        });
        ro.observe(canvasHost);
        record.resizeObserver = ro;
      }
      activeRecords.add(record);
    };

    record.rerender = () => {
      if (record.chart && card.isConnected) {
        try {
          record.chart.setOption(applyThemeToEchartsOption(parsedOption, isDarkTheme()), true);
        } catch {}
      }
    };

    renderInstance().catch((err) => {
      console.warn("ECharts 渲染回退为源码块:", err?.message || err);
      activeRecords.delete(record);
      restoreFallbackCodeBlock(card, preEl);
    });
  }

  function extractMermaidTitle(rawText) {
    const firstLines = String(rawText || "").split(/\r?\n/).slice(0, 6);
    for (const line of firstLines) {
      const m = line.trim().match(/^title\s+(.+)$/i);
      if (m && m[1]) return m[1].trim().slice(0, 48);
    }
    const trimmed = String(rawText || "").trim();
    if (/^sequenceDiagram/i.test(trimmed)) return "交互时序图";
    if (/^mindmap/i.test(trimmed)) return "思维导图";
    if (/^gantt/i.test(trimmed)) return "进度甘特图";
    if (/^stateDiagram/i.test(trimmed)) return "状态流转图";
    if (/^classDiagram/i.test(trimmed)) return "类结构关系图";
    if (/^erDiagram/i.test(trimmed)) return "实体关系图";
    if (/^pie/i.test(trimmed)) return "占比分布图";
    return "流程与结构示意图";
  }

  function configureMermaidTheme(mermaid, dark) {
    mermaid.initialize({
      startOnLoad: false,
      securityLevel: "strict",
      htmlLabels: false,
      theme: dark ? "dark" : "base",
      themeVariables: dark
        ? {
            background: "#171a21",
            primaryColor: "#1e3a5f",
            primaryTextColor: "#e2e8f0",
            primaryBorderColor: "#60a5fa",
            lineColor: "#64748b",
            secondaryColor: "#164e63",
            tertiaryColor: "#2e1065",
            fontFamily: '-apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif',
            fontSize: "13px",
          }
        : {
            background: "#ffffff",
            primaryColor: "#eff6ff",
            primaryTextColor: "#1e293b",
            primaryBorderColor: "#3b82f6",
            lineColor: "#64748b",
            secondaryColor: "#ecfeff",
            tertiaryColor: "#f5f3ff",
            fontFamily: '-apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif',
            fontSize: "13px",
          },
      flowchart: {
        htmlLabels: false,
        useMaxWidth: true,
        curve: "basis",
      },
      sequence: {
        useMaxWidth: true,
      },
    });
  }

  function mountMermaidCard(preEl, rawText) {
    const source = String(rawText || "").replace(/^\uFEFF/, "").trim();
    if (!source) return;
    const title = extractMermaidTitle(source);
    const record = {
      kind: "mermaid",
      card: null,
      host: null,
      source,
      rerender: null,
    };

    const getExportBlob = async () => {
      const svgEl = record.host?.querySelector("svg");
      if (!svgEl) throw new Error("流程图尚未渲染完成");
      try {
        return await renderSvgElementToPngBlob(svgEl, isDarkTheme());
      } catch {
        // Fallback to clean vector SVG if a diagram type uses foreignObject
        const svgStr = new XMLSerializer().serializeToString(svgEl);
        return { blob: new Blob([svgStr], { type: "image/svg+xml;charset=utf-8" }), ext: "svg" };
      }
    };

    const { card, canvasHost } = buildVizCardShell({
      kind: "mermaid",
      title,
      sourceText: source,
      onExportPng: async () => {
        const { blob, ext } = await getExportBlob();
        triggerBlobDownload(blob, buildExportFilename(title, "mermaid", ext));
      },
      onSaveToDrive: async () => {
        if (typeof window.__dpsirSaveAiChartToDrive !== "function") {
          throw new Error("保存接口不可用");
        }
        const { blob, ext } = await getExportBlob();
        await window.__dpsirSaveAiChartToDrive(blob, buildExportFilename(title, "mermaid", ext));
      },
    });

    record.card = card;
    record.host = canvasHost;
    preEl.parentNode.replaceChild(card, preEl);

    const renderInstance = async (isThemeRerender = false) => {
      const mermaid = await ensureMermaid();
      const connected = await waitUntilConnected(card);
      if (!connected) return;
      configureMermaidTheme(mermaid, isDarkTheme());
      const renderId = `dpsir_mmd_${Date.now()}_${++mermaidRenderSeq}`;
      const result = await mermaid.render(renderId, source);
      if (!card.isConnected) return;
      const svgMarkup = typeof result === "string" ? result : (result?.svg || "");
      if (!svgMarkup.trim()) throw new Error("Mermaid 输出为空");
      const safeSvg = window.DOMPurify?.sanitize
        ? window.DOMPurify.sanitize(svgMarkup, {
            USE_PROFILES: { svg: true, svgFilters: true, html: true },
            ADD_TAGS: ["foreignObject"],
            ADD_ATTR: ["dominant-baseline", "text-anchor", "marker-end", "marker-start", "viewBox", "preserveAspectRatio", "xmlns", "xmlns:xlink"],
          })
        : svgMarkup;
      canvasHost.innerHTML = safeSvg;
      const svgEl = canvasHost.querySelector("svg");
      if (svgEl) {
        svgEl.style.maxWidth = "100%";
        svgEl.style.height = "auto";
      }
      activeRecords.add(record);
    };

    record.rerender = () => {
      if (card.isConnected) {
        renderInstance(true).catch(() => {});
      }
    };

    renderInstance(false).catch((err) => {
      console.warn("Mermaid 渲染回退为源码块:", err?.message || err);
      activeRecords.delete(record);
      restoreFallbackCodeBlock(card, preEl);
    });
  }

  function enhanceAiVisualBlocksInContainer(root) {
    if (!root) return;
    pruneDisconnectedRecords();
    const preBlocks = [...root.querySelectorAll("pre")];
    for (const pre of preBlocks) {
      if (pre.closest(".ai-viz-card") || pre.closest(".ai-code-block-wrapper")) continue;
      const code = pre.querySelector("code");
      if (!code) continue;
      const cls = String(code.className || "").toLowerCase();
      const rawText = String(code.textContent || "").trim();
      if (!rawText) continue;

      const isEchartsLang = /\blanguage-(?:echarts|echart|chart)\b/.test(cls);
      const isMermaidLang = /\blanguage-mermaid\b/.test(cls);

      if (isEchartsLang) {
        const parsed = parseEchartsOption(rawText);
        if (parsed) {
          mountEchartsCard(pre, rawText, parsed);
        }
      } else if (isMermaidLang) {
        mountMermaidCard(pre, rawText);
      }
    }
  }

  // Watch Light <-> Dark theme toggle and live-update all mounted charts
  let lastTheme = document.documentElement.getAttribute("data-theme") || "";
  if (typeof MutationObserver === "function") {
    const themeObserver = new MutationObserver(() => {
      const nextTheme = document.documentElement.getAttribute("data-theme") || "";
      if (nextTheme === lastTheme) return;
      lastTheme = nextTheme;
      pruneDisconnectedRecords();
      for (const rec of activeRecords) {
        try { rec.rerender?.(); } catch {}
      }
    });
    themeObserver.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-theme"],
    });
  }

  window.AiCharts = {
    enhance: enhanceAiVisualBlocksInContainer,
    prune: pruneDisconnectedRecords,
    parseEchartsOption,
  };
})();
