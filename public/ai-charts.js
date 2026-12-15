"use strict";

(function () {
  const ECHARTS_URL = "/vendor/echarts/echarts.min.js";
  const MERMAID_URL = "/vendor/mermaid/mermaid.min.js";
  const DPSIR_PALETTE = [
    "#2563eb", // Flagship Blue
    "#0d9488", // Editorial Teal
    "#6366f1", // Refined Indigo
    "#f59e0b", // Warm Amber
    "#e11d48", // Coral Rose
    "#0284c7", // Crisp Sky
    "#8b5cf6", // Soft Violet
    "#10b981", // Mint Emerald
    "#ea580c", // Burnt Orange
    "#475569", // Cool Slate
  ];

  let echartsLoadPromise = null;
  let mermaidLoadPromise = null;
  let mermaidRenderSeq = 0;
  const activeRecords = new Set();

  function isDarkTheme() {
    return document.documentElement.getAttribute("data-theme") === "dark";
  }

  function hexToRgba(hex, alpha = 1) {
    const clean = String(hex || "").trim().replace(/^#/, "");
    let r = 37, g = 99, b = 235;
    if (clean.length === 3) {
      r = parseInt(clean[0] + clean[0], 16);
      g = parseInt(clean[1] + clean[1], 16);
      b = parseInt(clean[2] + clean[2], 16);
    } else if (clean.length === 6) {
      r = parseInt(clean.slice(0, 2), 16);
      g = parseInt(clean.slice(2, 4), 16);
      b = parseInt(clean.slice(4, 6), 16);
    }
    if (!Number.isFinite(r) || !Number.isFinite(g) || !Number.isFinite(b)) {
      return `rgba(37, 99, 235, ${alpha})`;
    }
    return `rgba(${r}, ${g}, ${b}, ${alpha})`;
  }

  function makeLinearGradient(x, y, x2, y2, topColor, bottomColor) {
    return {
      type: "linear",
      x,
      y,
      x2,
      y2,
      colorStops: [
        { offset: 0, color: topColor },
        { offset: 1, color: bottomColor },
      ],
    };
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

  function isHorizontalBarOption(option, seriesList) {
    const hasBar = seriesList.some((s) => s && s.type === "bar");
    if (!hasBar) return false;
    const yAxes = Array.isArray(option.yAxis) ? option.yAxis : (option.yAxis ? [option.yAxis] : []);
    const xAxes = Array.isArray(option.xAxis) ? option.xAxis : (option.xAxis ? [option.xAxis] : []);
    const yIsCategory = yAxes.some((a) => a && (a.type === "category" || Array.isArray(a.data)));
    const xIsValue = xAxes.every((a) => !a || a.type !== "category");
    return yIsCategory && xIsValue;
  }

  function estimateEchartsHeight(option, isLightbox = false) {
    if (isLightbox) return 0; // Lightbox fills container via CSS
    const seriesList = Array.isArray(option.series) ? option.series : (option.series ? [option.series] : []);
    if (isHorizontalBarOption(option, seriesList)) {
      const yAxes = Array.isArray(option.yAxis) ? option.yAxis : [option.yAxis];
      const count = Array.isArray(yAxes[0]?.data) ? yAxes[0].data.length : 0;
      if (count >= 7) {
        return Math.min(400, Math.max(290, count * 34 + 78));
      }
    }
    const hasPie = seriesList.some((s) => s && s.type === "pie");
    if (hasPie) return 300;
    const hasRadar = seriesList.some((s) => s && s.type === "radar");
    if (hasRadar) return 310;
    return 288;
  }

  function normalizeAxisTheme(axis, textColor, lineColor, splitLineColor, isXAxis = false, isLightbox = false) {
    if (!axis) return axis;
    if (Array.isArray(axis)) {
      return axis.map((a) => normalizeAxisTheme(a, textColor, lineColor, splitLineColor, isXAxis, isLightbox));
    }
    if (typeof axis !== "object") return axis;

    const rawLabel = axis.axisLabel && typeof axis.axisLabel === "object" ? axis.axisLabel : {};
    const smartLabelPatch = {};
    if (isXAxis && Array.isArray(axis.data) && axis.data.length > 0) {
      const labels = axis.data.map((item) => (typeof item === "object" && item !== null ? String(item.value ?? "") : String(item ?? "")));
      const maxLen = labels.reduce((m, s) => Math.max(m, s.length), 0);
      const totalChars = labels.reduce((sum, s) => sum + s.length, 0);
      if (rawLabel.rotate === undefined && !isLightbox) {
        if ((labels.length >= 5 && maxLen >= 5) || labels.length >= 8 || totalChars > 34) {
          smartLabelPatch.rotate = maxLen >= 8 ? 30 : 22;
          smartLabelPatch.interval = 0;
        }
      }
      if (rawLabel.formatter === undefined && maxLen > 10 && !isLightbox) {
        smartLabelPatch.width = 76;
        smartLabelPatch.overflow = "truncate";
        smartLabelPatch.ellipsis = "…";
      }
    } else if (!isXAxis && Array.isArray(axis.data) && axis.data.length > 0) {
      const labels = axis.data.map((item) => (typeof item === "object" && item !== null ? String(item.value ?? "") : String(item ?? "")));
      const maxLen = labels.reduce((m, s) => Math.max(m, s.length), 0);
      if (rawLabel.formatter === undefined && maxLen > 12 && !isLightbox) {
        smartLabelPatch.width = 96;
        smartLabelPatch.overflow = "truncate";
        smartLabelPatch.ellipsis = "…";
      }
    }

    const isCategory = axis.type === "category" || Array.isArray(axis.data);
    return {
      ...axis,
      axisLabel: {
        color: textColor,
        fontSize: isLightbox ? 12.5 : 11.5,
        margin: 10,
        hideOverlap: true,
        ...smartLabelPatch,
        ...rawLabel,
      },
      axisTick: {
        show: false,
        ...(axis.axisTick || {}),
      },
      axisLine: {
        show: isCategory,
        ...(axis.axisLine || {}),
        lineStyle: {
          color: lineColor,
          width: 1,
          ...(axis.axisLine?.lineStyle || {}),
        },
      },
      splitLine: {
        show: !isCategory,
        ...(axis.splitLine || {}),
        lineStyle: {
          color: splitLineColor,
          type: "dashed",
          width: 1,
          ...(axis.splitLine?.lineStyle || {}),
        },
      },
      nameTextStyle: {
        color: textColor,
        fontSize: isLightbox ? 12 : 11.5,
        ...(axis.nameTextStyle || {}),
      },
    };
  }

  function applyThemeToEchartsOption(rawOption, dark, { isLightbox = false } = {}) {
    const option = JSON.parse(JSON.stringify(rawOption));
    const cardBg = dark ? "#171a21" : "#ffffff";
    const textColor = dark ? "#cbd5e1" : "#475569";
    const strongColor = dark ? "#f8fafc" : "#0f172a";
    const lineColor = dark ? "rgba(255,255,255,0.16)" : "#cbd5e1";
    const splitLineColor = dark ? "rgba(255,255,255,0.08)" : "#e9eff8";
    const tooltipBg = dark ? "rgba(15, 23, 42, 0.94)" : "rgba(255, 255, 255, 0.96)";
    const tooltipBorder = dark ? "rgba(96, 165, 250, 0.28)" : "rgba(37, 99, 235, 0.16)";
    const palette = Array.isArray(option.color) && option.color.length ? option.color : DPSIR_PALETTE;

    option.backgroundColor = "transparent";
    option.color = palette;
    option.animationDuration = option.animationDuration ?? 620;
    option.animationEasing = option.animationEasing || "cubicOut";
    option.textStyle = {
      fontFamily: '-apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif',
      color: textColor,
      ...(option.textStyle || {}),
    };

    // Header already displays the main title; keep subtext hidden to avoid double titles
    if (option.title) {
      if (Array.isArray(option.title)) {
        option.title = option.title.map((t) => ({ ...t, show: false }));
      } else if (typeof option.title === "object") {
        option.title = { ...option.title, show: false };
      }
    }

    const seriesList = Array.isArray(option.series) ? option.series : (option.series ? [option.series] : []);
    const hasPieOrRadar = seriesList.some((s) => s && (s.type === "pie" || s.type === "radar" || s.type === "funnel" || s.type === "gauge"));
    const hasBar = seriesList.some((s) => s && s.type === "bar");
    const hasLine = seriesList.some((s) => s && s.type === "line");
    const isHorizontalBar = isHorizontalBarOption(option, seriesList);

    const rawTooltip = option.tooltip && typeof option.tooltip === "object" ? option.tooltip : {};
    option.tooltip = {
      trigger: hasPieOrRadar ? "item" : "axis",
      confine: true,
      padding: [8, 12],
      borderRadius: 10,
      backgroundColor: tooltipBg,
      borderColor: tooltipBorder,
      borderWidth: 1,
      extraCssText: dark
        ? "box-shadow: 0 10px 28px rgba(0, 0, 0, 0.45); backdrop-filter: blur(8px);"
        : "box-shadow: 0 10px 26px rgba(15, 23, 42, 0.12); backdrop-filter: blur(8px);",
      ...rawTooltip,
      axisPointer: rawTooltip.axisPointer || (hasBar && !hasLine
        ? { type: "shadow", shadowStyle: { color: dark ? "rgba(148,163,184,0.08)" : "rgba(37,99,235,0.06)" } }
        : { type: "line", lineStyle: { color: dark ? "rgba(96,165,250,0.45)" : "rgba(37,99,235,0.35)", type: "dashed", width: 1.2 } }),
      textStyle: {
        color: strongColor,
        fontSize: isLightbox ? 13 : 12.2,
        ...(rawTooltip.textStyle || {}),
      },
    };

    // Estimate legend item count to enable clean scroll mode automatically
    let legendItemCount = seriesList.length;
    if (hasPieOrRadar) {
      const pieSeries = seriesList.find((s) => s && (s.type === "pie" || s.type === "funnel"));
      if (pieSeries && Array.isArray(pieSeries.data)) legendItemCount = pieSeries.data.length;
    }

    const styleLegend = (lg = {}) => {
      const needsScroll = legendItemCount > 5 || (Array.isArray(lg.data) && lg.data.length > 5);
      return {
        type: needsScroll ? "scroll" : "plain",
        top: 2,
        left: "center",
        itemWidth: 11,
        itemHeight: 8,
        itemGap: 12,
        icon: "roundRect",
        pageIconSize: 11,
        pageIconColor: dark ? "#93c5fd" : "#2563eb",
        pageIconInactiveColor: dark ? "#475569" : "#cbd5e1",
        pageTextStyle: { color: textColor, fontSize: 11 },
        ...lg,
        textStyle: {
          color: textColor,
          fontSize: isLightbox ? 12.5 : 11.5,
          ...(lg?.textStyle || {}),
        },
      };
    };

    if (option.legend) {
      option.legend = Array.isArray(option.legend) ? option.legend.map(styleLegend) : styleLegend(option.legend);
    } else if (seriesList.length > 1 || hasPieOrRadar) {
      option.legend = styleLegend({});
    }

    if (option.xAxis) {
      option.xAxis = normalizeAxisTheme(option.xAxis, textColor, lineColor, splitLineColor, true, isLightbox);
    }
    if (option.yAxis) {
      option.yAxis = normalizeAxisTheme(option.yAxis, textColor, lineColor, splitLineColor, false, isLightbox);
    }

    if (!hasPieOrRadar && (option.xAxis || option.yAxis)) {
      const xAxes = Array.isArray(option.xAxis) ? option.xAxis : [option.xAxis];
      const hasRotatedX = xAxes.some((a) => a && Number(a.axisLabel?.rotate || 0) !== 0);
      const hasLegend = Boolean(option.legend && option.legend.show !== false);
      const rawGrid = option.grid && typeof option.grid === "object" ? option.grid : {};
      option.grid = {
        left: isLightbox ? 24 : 14,
        right: isLightbox ? 28 : 18,
        top: hasLegend ? (isLightbox ? 48 : 42) : (isLightbox ? 30 : 24),
        bottom: hasRotatedX ? (isLightbox ? 28 : 18) : (isLightbox ? 24 : 14),
        containLabel: true,
        ...rawGrid,
      };
    }

    if (option.radar) {
      const styleRadar = (r = {}) => ({
        center: ["50%", "55%"],
        radius: isLightbox ? "66%" : "60%",
        splitNumber: 4,
        ...r,
        axisName: {
          color: textColor,
          fontSize: isLightbox ? 12.5 : 11.5,
          ...(r?.axisName || {}),
        },
        splitLine: {
          ...(r?.splitLine || {}),
          lineStyle: { color: splitLineColor, ...(r?.splitLine?.lineStyle || {}) },
        },
        splitArea: {
          ...(r?.splitArea || {}),
          areaStyle: {
            color: dark
              ? ["rgba(255,255,255,0.015)", "rgba(255,255,255,0.04)"]
              : ["rgba(37,99,235,0.025)", "rgba(255,255,255,0.75)"],
            ...(r?.splitArea?.areaStyle || {}),
          },
        },
        axisLine: {
          ...(r?.axisLine || {}),
          lineStyle: { color: lineColor, ...(r?.axisLine?.lineStyle || {}) },
        },
      });
      option.radar = Array.isArray(option.radar) ? option.radar.map(styleRadar) : styleRadar(option.radar);
    }

    const lineSeriesCount = seriesList.filter((s) => s && s.type === "line").length;
    const barSeriesCount = seriesList.filter((s) => s && s.type === "bar").length;

    if (Array.isArray(option.series)) {
      option.series = option.series.map((s, idx) => {
        if (!s || typeof s !== "object") return s;
        const baseHex = typeof s.itemStyle?.color === "string" && s.itemStyle.color.startsWith("#")
          ? s.itemStyle.color
          : palette[idx % palette.length];

        if (s.type === "bar") {
          const dataLen = Array.isArray(s.data) ? s.data.length : 0;
          const autoRadius = isHorizontalBar ? [0, 7, 7, 0] : [7, 7, 0, 0];
          const hasCustomColor = Boolean(s.itemStyle?.color) || (Array.isArray(s.data) && s.data.some((d) => d && typeof d === "object" && d.itemStyle?.color));
          const gradColor = hasCustomColor
            ? s.itemStyle?.color
            : (isHorizontalBar
              ? makeLinearGradient(0, 0, 1, 0, hexToRgba(baseHex, 0.72), hexToRgba(baseHex, 0.98))
              : makeLinearGradient(0, 0, 0, 1, hexToRgba(baseHex, 0.98), hexToRgba(baseHex, 0.72)));
          const showAutoLabel = s.label?.show !== false && barSeriesCount <= 2 && dataLen > 0 && dataLen <= 10 && !s.stack;
          return {
            barMaxWidth: isHorizontalBar ? 26 : 38,
            barGap: "24%",
            ...s,
            itemStyle: {
              borderRadius: autoRadius,
              ...(gradColor ? { color: gradColor } : {}),
              ...(s.itemStyle || {}),
            },
            label: showAutoLabel
              ? {
                  show: true,
                  position: isHorizontalBar ? "right" : "top",
                  color: textColor,
                  fontSize: isLightbox ? 12 : 11,
                  fontWeight: 600,
                  distance: 5,
                  ...(s.label || {}),
                }
              : s.label,
            emphasis: {
              focus: "series",
              ...(s.emphasis || {}),
              itemStyle: {
                shadowBlur: 12,
                shadowColor: hexToRgba(baseHex, 0.32),
                ...(s.emphasis?.itemStyle || {}),
              },
            },
          };
        }

        if (s.type === "line") {
          const wantArea = s.areaStyle !== false && lineSeriesCount <= 3 && !s.areaStyle;
          return {
            smooth: s.smooth === undefined ? 0.34 : s.smooth,
            symbol: s.symbol || "circle",
            symbolSize: s.symbolSize ?? (isLightbox ? 8 : 6.5),
            showSymbol: s.showSymbol !== undefined ? s.showSymbol : (Array.isArray(s.data) && s.data.length <= 24),
            ...s,
            lineStyle: {
              width: 2.6,
              cap: "round",
              join: "round",
              ...(s.lineStyle || {}),
            },
            itemStyle: {
              borderColor: cardBg,
              borderWidth: 2,
              ...(s.itemStyle || {}),
            },
            ...(wantArea
              ? {
                  areaStyle: {
                    color: makeLinearGradient(0, 0, 0, 1, hexToRgba(baseHex, dark ? 0.28 : 0.2), hexToRgba(baseHex, 0.01)),
                  },
                }
              : {}),
            emphasis: {
              focus: "series",
              scale: true,
              ...(s.emphasis || {}),
            },
          };
        }

        if (s.type === "pie") {
          const dataLen = Array.isArray(s.data) ? s.data.length : 0;
          return {
            center: s.center || (isLightbox ? ["50%", "55%"] : ["50%", "60%"]),
            radius: s.radius || (isLightbox ? ["42%", "68%"] : ["36%", "56%"]),
            padAngle: s.padAngle ?? 2,
            avoidLabelOverlap: s.avoidLabelOverlap ?? true,
            ...s,
            itemStyle: {
              borderRadius: 7,
              borderColor: cardBg,
              borderWidth: 2,
              ...(s.itemStyle || {}),
            },
            label: {
              color: textColor,
              fontSize: isLightbox ? 12.5 : 11.5,
              fontWeight: isLightbox ? 500 : 600,
              formatter: isLightbox ? (dataLen <= 10 ? "{b}: {d}%" : "{b}") : "{d}%",
              ...(s.label || {}),
            },
            labelLine: {
              smooth: 0.25,
              length: isLightbox ? 16 : 9,
              length2: isLightbox ? 14 : 8,
              lineStyle: { color: lineColor },
              ...(s.labelLine || {}),
            },
            emphasis: {
              scale: true,
              scaleSize: 6,
              ...(s.emphasis || {}),
              itemStyle: {
                shadowBlur: 14,
                shadowColor: dark ? "rgba(0,0,0,0.45)" : "rgba(15,23,42,0.16)",
                ...(s.emphasis?.itemStyle || {}),
              },
            },
          };
        }

        if (s.type === "radar") {
          return {
            symbol: "circle",
            symbolSize: 6,
            ...s,
            lineStyle: { width: 2.2, ...(s.lineStyle || {}) },
            areaStyle: { opacity: 0.16, ...(s.areaStyle || {}) },
          };
        }

        if (s.type === "scatter") {
          return {
            symbolSize: s.symbolSize ?? 10,
            ...s,
            itemStyle: {
              opacity: 0.84,
              borderColor: cardBg,
              borderWidth: 1.5,
              ...(s.itemStyle || {}),
            },
            emphasis: {
              scale: 1.35,
              ...(s.emphasis || {}),
            },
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

  async function copySourceText(text) {
    if (!text) return false;
    if (navigator.clipboard?.writeText) {
      try {
        await navigator.clipboard.writeText(text);
        return true;
      } catch {}
    }
    try {
      const ta = document.createElement("textarea");
      ta.value = text;
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand("copy");
      ta.remove();
      return ok;
    } catch {
      return false;
    }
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

    // 3x Ultra-HD export for crisp PPT slides & Word reports
    const scale = 3;
    const pad = 24;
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

  // =========================================================================
  // v2.1.5 Fullscreen Interactive Visualization Lightbox
  // =========================================================================
  let activeLightboxCleanup = null;
  let activeLightboxRerender = null;

  function closeVizLightbox() {
    const overlay = document.getElementById("aiVizLightbox");
    if (overlay) {
      overlay.classList.remove("is-open");
      overlay.setAttribute("aria-hidden", "true");
    }
    if (typeof activeLightboxCleanup === "function") {
      try { activeLightboxCleanup(); } catch {}
      activeLightboxCleanup = null;
    }
    activeLightboxRerender = null;
  }

  function ensureVizLightbox() {
    let overlay = document.getElementById("aiVizLightbox");
    if (overlay) return overlay;
    overlay = document.createElement("div");
    overlay.id = "aiVizLightbox";
    overlay.className = "ai-viz-lightbox";
    overlay.setAttribute("aria-hidden", "true");
    overlay.innerHTML = `
      <div class="ai-viz-lightbox-panel" role="dialog" aria-modal="true" aria-label="图表高清放大预览">
        <div class="ai-viz-lightbox-head">
          <div class="ai-viz-lightbox-title-wrap">
            <span class="ai-viz-tag" id="aiVizLightboxTag"></span>
            <strong class="ai-viz-lightbox-title" id="aiVizLightboxTitle"></strong>
          </div>
          <div class="ai-viz-lightbox-actions" id="aiVizLightboxActions"></div>
        </div>
        <div class="ai-viz-lightbox-stage" id="aiVizLightboxStage"></div>
      </div>
    `;
    overlay.addEventListener("click", (ev) => {
      if (ev.target === overlay) closeVizLightbox();
    });
    document.addEventListener("keydown", (ev) => {
      if (ev.key === "Escape" && overlay.classList.contains("is-open")) {
        closeVizLightbox();
      }
    });
    document.body.appendChild(overlay);
    return overlay;
  }

  async function openVizLightbox({ kind, title, parsedOption, svgMarkup, onExportPng, onExportSvg, onSaveToDrive }) {
    closeVizLightbox();
    const overlay = ensureVizLightbox();
    const tagEl = overlay.querySelector("#aiVizLightboxTag");
    const titleEl = overlay.querySelector("#aiVizLightboxTitle");
    const actionsEl = overlay.querySelector("#aiVizLightboxActions");
    const stageEl = overlay.querySelector("#aiVizLightboxStage");

    tagEl.className = `ai-viz-tag ${kind}`;
    tagEl.textContent = kind === "mermaid" ? "Mermaid 流程图" : "ECharts 统计图";
    titleEl.textContent = title || (kind === "mermaid" ? "结构 / 流程示意" : "数据可视化统计图");

    actionsEl.replaceChildren();
    stageEl.replaceChildren();

    let zoomScale = 1;
    let zoomLabel = null;
    let mermaidInner = null;

    if (kind === "mermaid") {
      const zoomOutBtn = document.createElement("button");
      zoomOutBtn.type = "button";
      zoomOutBtn.className = "ai-viz-btn";
      zoomOutBtn.textContent = "−";
      zoomOutBtn.title = "缩小";

      zoomLabel = document.createElement("button");
      zoomLabel.type = "button";
      zoomLabel.className = "ai-viz-btn";
      zoomLabel.textContent = "100%";
      zoomLabel.title = "重置缩放";

      const zoomInBtn = document.createElement("button");
      zoomInBtn.type = "button";
      zoomInBtn.className = "ai-viz-btn";
      zoomInBtn.textContent = "+";
      zoomInBtn.title = "放大";

      const applyZoom = (next) => {
        zoomScale = Math.max(0.5, Math.min(2.6, Number(next.toFixed(2))));
        if (zoomLabel) zoomLabel.textContent = `${Math.round(zoomScale * 100)}%`;
        if (mermaidInner) {
          mermaidInner.style.transform = `scale(${zoomScale})`;
        }
      };
      zoomOutBtn.addEventListener("click", () => applyZoom(zoomScale - 0.2));
      zoomInBtn.addEventListener("click", () => applyZoom(zoomScale + 0.2));
      zoomLabel.addEventListener("click", () => applyZoom(1));
      actionsEl.append(zoomOutBtn, zoomLabel, zoomInBtn);

      if (typeof onExportSvg === "function") {
        const svgBtn = document.createElement("button");
        svgBtn.type = "button";
        svgBtn.className = "ai-viz-btn";
        svgBtn.textContent = "导出 SVG";
        svgBtn.title = "下载无损矢量 SVG 文件";
        svgBtn.addEventListener("click", () => void onExportSvg());
        actionsEl.append(svgBtn);
      }
    }

    const pngBtn = document.createElement("button");
    pngBtn.type = "button";
    pngBtn.className = "ai-viz-btn primary";
    pngBtn.textContent = "导出 3x 高清图";
    pngBtn.addEventListener("click", async () => {
      if (pngBtn.disabled) return;
      pngBtn.disabled = true;
      const orig = pngBtn.textContent;
      pngBtn.textContent = "导出中...";
      try {
        await onExportPng();
        pngBtn.textContent = "已导出 ✓";
      } catch {
        pngBtn.textContent = "导出失败";
      }
      window.setTimeout(() => {
        pngBtn.textContent = orig;
        pngBtn.disabled = false;
      }, 1500);
    });

    const saveBtn = document.createElement("button");
    saveBtn.type = "button";
    saveBtn.className = "ai-viz-btn primary";
    saveBtn.textContent = "存入网盘";
    saveBtn.addEventListener("click", async () => {
      if (saveBtn.disabled) return;
      saveBtn.disabled = true;
      const orig = saveBtn.textContent;
      saveBtn.textContent = "保存中...";
      try {
        await onSaveToDrive();
        saveBtn.textContent = "已存入 ✓";
      } catch {
        saveBtn.textContent = "保存失败";
      }
      window.setTimeout(() => {
        saveBtn.textContent = orig;
        saveBtn.disabled = false;
      }, 1800);
    });

    const closeBtn = document.createElement("button");
    closeBtn.type = "button";
    closeBtn.className = "ai-viz-btn ai-viz-close-btn";
    closeBtn.textContent = "关闭";
    closeBtn.title = "关闭预览 (Esc)";
    closeBtn.addEventListener("click", closeVizLightbox);

    actionsEl.append(pngBtn, saveBtn, closeBtn);

    overlay.classList.add("is-open");
    overlay.setAttribute("aria-hidden", "false");

    if (kind === "echarts" && parsedOption) {
      const host = document.createElement("div");
      host.className = "ai-viz-lightbox-echarts";
      stageEl.appendChild(host);
      try {
        const echarts = await ensureEcharts();
        if (!overlay.classList.contains("is-open")) return;
        const chart = echarts.init(host, null, { renderer: "canvas" });
        chart.setOption(applyThemeToEchartsOption(parsedOption, isDarkTheme(), { isLightbox: true }), true);
        const onResize = () => {
          try { chart.resize(); } catch {}
        };
        window.addEventListener("resize", onResize);
        activeLightboxRerender = () => {
          try {
            chart.setOption(applyThemeToEchartsOption(parsedOption, isDarkTheme(), { isLightbox: true }), true);
          } catch {}
        };
        activeLightboxCleanup = () => {
          window.removeEventListener("resize", onResize);
          try { chart.dispose(); } catch {}
        };
      } catch (err) {
        host.textContent = `图表放大渲染失败：${err?.message || "请重试"}`;
      }
    } else if (kind === "mermaid" && svgMarkup) {
      const wrap = document.createElement("div");
      wrap.className = "ai-viz-lightbox-mermaid-wrap";
      mermaidInner = document.createElement("div");
      mermaidInner.className = "ai-viz-lightbox-mermaid-inner";
      mermaidInner.innerHTML = svgMarkup;
      const svgEl = mermaidInner.querySelector("svg");
      if (svgEl) {
        svgEl.style.maxWidth = "none";
        svgEl.style.height = "auto";
      }
      wrap.appendChild(mermaidInner);
      stageEl.appendChild(wrap);
    }
  }

  function buildVizCardShell({ kind, title, sourceText, onZoom, onExportPng, onSaveToDrive }) {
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

    const zoomBtn = document.createElement("button");
    zoomBtn.type = "button";
    zoomBtn.className = "ai-viz-btn";
    zoomBtn.textContent = "放大";
    zoomBtn.title = "全屏高清交互查看与导出";

    const sourceBtn = document.createElement("button");
    sourceBtn.type = "button";
    sourceBtn.className = "ai-viz-btn";
    sourceBtn.textContent = "源码";
    sourceBtn.title = "切换查看图表原始代码";

    const exportBtn = document.createElement("button");
    exportBtn.type = "button";
    exportBtn.className = "ai-viz-btn primary";
    exportBtn.textContent = "导出 PNG";
    exportBtn.title = "下载 3x 超清 PNG 图片到本地";

    const saveBtn = document.createElement("button");
    saveBtn.type = "button";
    saveBtn.className = "ai-viz-btn primary";
    saveBtn.textContent = "存入网盘";
    saveBtn.title = "直接将高清图表保存到当前网盘文件夹";

    actions.append(zoomBtn, sourceBtn, exportBtn, saveBtn);
    head.append(titleGroup, actions);

    const body = document.createElement("div");
    body.className = "ai-viz-body";

    const canvasHost = document.createElement("div");
    canvasHost.className = kind === "mermaid" ? "ai-viz-mermaid-host" : "ai-viz-echarts-host";
    canvasHost.innerHTML = '<div class="ai-viz-loading">正在渲染高清图表...</div>';

    const sourceWrap = document.createElement("div");
    sourceWrap.className = "ai-viz-source hidden";

    const sourceToolbar = document.createElement("div");
    sourceToolbar.className = "ai-viz-source-bar";
    const sourceLang = document.createElement("span");
    sourceLang.className = "ai-viz-source-lang";
    sourceLang.textContent = kind === "mermaid" ? "MERMAID" : "ECHARTS JSON";
    const copyBtn = document.createElement("button");
    copyBtn.type = "button";
    copyBtn.className = "ai-viz-btn";
    copyBtn.textContent = "复制代码";
    copyBtn.addEventListener("click", async () => {
      const ok = await copySourceText(sourceText);
      copyBtn.textContent = ok ? "已复制 ✓" : "复制失败";
      window.setTimeout(() => {
        copyBtn.textContent = "复制代码";
      }, 1400);
    });
    sourceToolbar.append(sourceLang, copyBtn);

    const sourcePre = document.createElement("pre");
    const sourceCode = document.createElement("code");
    sourceCode.textContent = sourceText;
    sourcePre.appendChild(sourceCode);
    sourceWrap.append(sourceToolbar, sourcePre);

    body.append(canvasHost, sourceWrap);
    card.append(head, body);

    zoomBtn.addEventListener("click", () => {
      if (typeof onZoom === "function") void onZoom();
    });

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

    const getPngBlob = async (pixelRatio = 3) => {
      if (!record.chart) throw new Error("图表尚未初始化");
      const dataUrl = record.chart.getDataURL({
        type: "png",
        pixelRatio,
        backgroundColor: isDarkTheme() ? "#171a21" : "#ffffff",
      });
      return { blob: dataUrlToBlob(dataUrl), ext: "png" };
    };

    const exportPngHandler = async () => {
      const { blob, ext } = await getPngBlob(3);
      triggerBlobDownload(blob, buildExportFilename(title, "echarts", ext));
    };

    const saveToDriveHandler = async () => {
      if (typeof window.__dpsirSaveAiChartToDrive !== "function") {
        throw new Error("保存接口不可用");
      }
      const { blob, ext } = await getPngBlob(3);
      await window.__dpsirSaveAiChartToDrive(blob, buildExportFilename(title, "echarts", ext));
    };

    const { card, canvasHost } = buildVizCardShell({
      kind: "echarts",
      title,
      sourceText: rawText,
      onZoom: () => openVizLightbox({
        kind: "echarts",
        title,
        parsedOption,
        onExportPng: exportPngHandler,
        onSaveToDrive: saveToDriveHandler,
      }),
      onExportPng: exportPngHandler,
      onSaveToDrive: saveToDriveHandler,
    });

    const idealHeight = estimateEchartsHeight(parsedOption, false);
    if (idealHeight) {
      canvasHost.style.height = `${idealHeight}px`;
    }

    record.card = card;
    record.host = canvasHost;
    preEl.parentNode.replaceChild(card, preEl);

    const renderInstance = async () => {
      const echarts = await ensureEcharts();
      const connected = await waitUntilConnected(card);
      if (!connected || !card.isConnected) return;
      canvasHost.innerHTML = "";
      if (record.chart) {
        try { record.chart.dispose(); } catch {}
        record.chart = null;
      }
      const chart = echarts.init(canvasHost, null, { renderer: "canvas" });
      chart.setOption(applyThemeToEchartsOption(parsedOption, isDarkTheme(), { isLightbox: false }), true);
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
          record.chart.setOption(applyThemeToEchartsOption(parsedOption, isDarkTheme(), { isLightbox: false }), true);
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

  function repairCommonMermaidQuirks(src) {
    // Auto-repair common LLM Mermaid typos only when initial strict render fails
    let fixed = String(src || "")
      .replace(/[“”]/g, '"')
      .replace(/[‘’]/g, "'")
      .replace(/<br\s*\/?>/gi, " ")
      .replace(/：/g, ":");
    // Quote unquoted flowchart node labels containing parentheses: A[文本 (说明)] -> A["文本 (说明)"]
    fixed = fixed.replace(/(\b[A-Za-z0-9_]+)\[([^"\[\]\n]*[()（）][^"\[\]\n]*)\]/g, (_, id, label) => {
      return `${id}["${label.replace(/"/g, "'")}"]`;
    });
    return fixed;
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
            primaryTextColor: "#f1f5f9",
            primaryBorderColor: "#60a5fa",
            lineColor: "#94a3b8",
            secondaryColor: "#134e4a",
            secondaryBorderColor: "#2dd4bf",
            tertiaryColor: "#2e1065",
            clusterBkg: "#1e2433",
            clusterBorder: "#475569",
            edgeLabelBackground: "#1f2430",
            fontFamily: '-apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif',
            fontSize: "13.5px",
          }
        : {
            background: "#ffffff",
            primaryColor: "#eff6ff",
            primaryTextColor: "#0f172a",
            primaryBorderColor: "#2563eb",
            lineColor: "#64748b",
            secondaryColor: "#f0fdfa",
            secondaryBorderColor: "#0d9488",
            tertiaryColor: "#f5f3ff",
            clusterBkg: "#f8fafc",
            clusterBorder: "#cbd5e1",
            edgeLabelBackground: "#ffffff",
            fontFamily: '-apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif',
            fontSize: "13.5px",
          },
      flowchart: {
        htmlLabels: false,
        useMaxWidth: true,
        curve: "basis",
        nodeSpacing: 44,
        rankSpacing: 48,
        padding: 14,
      },
      sequence: {
        useMaxWidth: true,
        actorMargin: 44,
        messageMargin: 34,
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
      lastSafeSvg: "",
      rerender: null,
    };

    const getExportBlob = async () => {
      const svgEl = record.host?.querySelector("svg");
      if (!svgEl) throw new Error("流程图尚未渲染完成");
      try {
        return await renderSvgElementToPngBlob(svgEl, isDarkTheme());
      } catch {
        const svgStr = new XMLSerializer().serializeToString(svgEl);
        return { blob: new Blob([svgStr], { type: "image/svg+xml;charset=utf-8" }), ext: "svg" };
      }
    };

    const exportPngHandler = async () => {
      const { blob, ext } = await getExportBlob();
      triggerBlobDownload(blob, buildExportFilename(title, "mermaid", ext));
    };

    const exportSvgHandler = async () => {
      const svgEl = record.host?.querySelector("svg");
      if (!svgEl) throw new Error("流程图尚未渲染完成");
      const clone = svgEl.cloneNode(true);
      clone.setAttribute("xmlns", "http://www.w3.org/2000/svg");
      const svgStr = new XMLSerializer().serializeToString(clone);
      triggerBlobDownload(new Blob([svgStr], { type: "image/svg+xml;charset=utf-8" }), buildExportFilename(title, "mermaid", "svg"));
    };

    const saveToDriveHandler = async () => {
      if (typeof window.__dpsirSaveAiChartToDrive !== "function") {
        throw new Error("保存接口不可用");
      }
      const { blob, ext } = await getExportBlob();
      await window.__dpsirSaveAiChartToDrive(blob, buildExportFilename(title, "mermaid", ext));
    };

    const { card, canvasHost } = buildVizCardShell({
      kind: "mermaid",
      title,
      sourceText: source,
      onZoom: () => openVizLightbox({
        kind: "mermaid",
        title,
        svgMarkup: record.lastSafeSvg || record.host?.innerHTML || "",
        onExportPng: exportPngHandler,
        onExportSvg: exportSvgHandler,
        onSaveToDrive: saveToDriveHandler,
      }),
      onExportPng: exportPngHandler,
      onSaveToDrive: saveToDriveHandler,
    });

    record.card = card;
    record.host = canvasHost;
    preEl.parentNode.replaceChild(card, preEl);

    const renderInstance = async () => {
      const mermaid = await ensureMermaid();
      const connected = await waitUntilConnected(card);
      if (!connected || !card.isConnected) return;
      configureMermaidTheme(mermaid, isDarkTheme());
      let result;
      try {
        const renderId = `dpsir_mmd_${Date.now()}_${++mermaidRenderSeq}`;
        result = await mermaid.render(renderId, source);
      } catch (firstErr) {
        const repaired = repairCommonMermaidQuirks(source);
        if (repaired === source) throw firstErr;
        const retryId = `dpsir_mmd_retry_${Date.now()}_${++mermaidRenderSeq}`;
        result = await mermaid.render(retryId, repaired);
      }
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
      record.lastSafeSvg = safeSvg;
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
        renderInstance().catch(() => {});
      }
    };

    renderInstance().catch((err) => {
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

  // Watch Light <-> Dark theme toggle and live-update all mounted charts + open lightbox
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
      if (typeof activeLightboxRerender === "function") {
        try { activeLightboxRerender(); } catch {}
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
    closeLightbox: closeVizLightbox,
  };
})();
