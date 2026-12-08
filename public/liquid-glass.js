/**
 * DPSir 智云盘 · Liquid Glass 光学质感引擎
 * - 负责全局液态玻璃透明度档位管理（关闭 / 轻透 / 标准 / 通透）并持久化到 localStorage
 * - 为登录页提供零依赖 GLSL SDF WebGL 实时物理折射卡片（复用 login-background.png，支持自动休眠与优雅降级）
 * - 为全站弹出对话框、底部多选悬浮胶囊、悬浮小菜单提供轻量级光标白光跟随（单监听 rAF 节流，零回流开销）
 */
(function () {
  "use strict";

  const GLASS_PREF_KEY = "dpsir_glass_pref";
  const VALID_PREFS = ["off", "subtle", "standard", "crystal"];

  const LOGIN_SHADER_PRESETS = {
    subtle:   { zoom: 1.03, refract: 0.042, disp: 0.24, reflect: 0.16, blur: 1.35, veil: 0.64, glow: 0.42 },
    standard: { zoom: 1.06, refract: 0.058, disp: 0.40, reflect: 0.24, blur: 0.45, veil: 0.44, glow: 0.55 },
    crystal:  { zoom: 1.08, refract: 0.068, disp: 0.48, reflect: 0.30, blur: 0.18, veil: 0.24, glow: 0.62 },
  };

  const GLASS_LEVEL_LABELS = {
    off: "已关闭",
    subtle: "轻透",
    standard: "标准",
    crystal: "通透",
  };

  function getSavedGlassPref() {
    try {
      const v = localStorage.getItem(GLASS_PREF_KEY);
      if (VALID_PREFS.includes(v)) return v;
    } catch {}
    return "standard";
  }

  let currentGlassPref = getSavedGlassPref();

  function syncGlassMenuUi(pref) {
    const group = document.getElementById("glassModeGroup");
    if (group) {
      group.querySelectorAll(".glass-seg-btn").forEach((btn) => {
        const active = btn.dataset.glassPref === pref;
        btn.classList.toggle("active", active);
        btn.setAttribute("aria-pressed", active ? "true" : "false");
      });
    }
    const badge = document.getElementById("glassCurrentLabel");
    if (badge) {
      badge.textContent = GLASS_LEVEL_LABELS[pref] || "标准";
    }
  }

  function applyGlassPreference(pref, { persist = true } = {}) {
    const nextPref = VALID_PREFS.includes(pref) ? pref : "standard";
    currentGlassPref = nextPref;
    if (persist) {
      try { localStorage.setItem(GLASS_PREF_KEY, nextPref); } catch {}
    }
    document.documentElement.dataset.glass = nextPref;
    syncGlassMenuUi(nextPref);
    window.dispatchEvent(new CustomEvent("dpsir-glass-change", { detail: { pref: nextPref } }));
  }

  // Bind menu segmented buttons (click stops propagation so user popover stays open for instant live preview!)
  function bindGlassMenuControls() {
    const group = document.getElementById("glassModeGroup");
    if (!group) return;
    group.querySelectorAll(".glass-seg-btn").forEach((btn) => {
      btn.addEventListener("click", (event) => {
        event.stopPropagation();
        applyGlassPreference(btn.dataset.glassPref || "standard", { persist: true });
      });
    });
    syncGlassMenuUi(currentGlassPref);
  }

  // Expose public helper for debugging / tests / other scripts
  window.DPSirLiquidGlass = {
    getPref: () => currentGlassPref,
    setPref: (pref) => applyGlassPreference(pref, { persist: true }),
    levels: VALID_PREFS.slice(),
  };

  // =========================================================================
  // 1. Login Page GLSL SDF WebGL Liquid Glass Renderer
  // =========================================================================
  function initLoginLiquidGlass() {
    const loginView = document.getElementById("loginView");
    const loginForm = document.getElementById("loginForm");
    if (!loginView || !loginForm) return;

    const canvas = document.createElement("canvas");
    canvas.id = "loginGlassCanvas";
    canvas.className = "login-glass-canvas";
    canvas.setAttribute("aria-hidden", "true");
    // Place right behind loginFxCanvas and loginForm
    loginView.insertBefore(canvas, loginView.firstChild);

    let gl = null;
    try {
      gl = canvas.getContext("webgl", {
        antialias: false,
        alpha: true,
        premultipliedAlpha: false,
        powerPreference: "high-performance",
      });
    } catch {
      gl = null;
    }

    if (!gl) {
      document.body.classList.add("login-glass-fallback");
      return;
    }

    const VS = `
      attribute vec2 aPos;
      varying vec2 vUv;
      void main() {
        vUv = aPos * 0.5 + 0.5;
        gl_Position = vec4(aPos, 0.0, 1.0);
      }
    `;

    const FS = `
      precision highp float;
      varying vec2 vUv;
      uniform sampler2D uBg;
      uniform vec2 uRes;
      uniform vec4 uCard;   // (cx, cy, halfW, halfH) in physical px
      uniform float uRad;   // corner radius in physical px
      uniform vec2 uMouse;
      uniform float uMouseOn;

      uniform float uZoom;
      uniform float uRefract;
      uniform float uReflect;
      uniform float uDisp;
      uniform float uBlur;
      uniform float uVeil;
      uniform float uGlow;

      float sdRoundBox(vec2 p, vec2 b, float r) {
        vec2 q = abs(p) - b + r;
        return length(max(q, 0.0)) + min(max(q.x, q.y), 0.0) - r;
      }

      vec3 sampleBg(vec2 uv, float radiusPx) {
        vec2 cuv = clamp(uv, 0.002, 0.998);
        if (radiusPx < 0.08) return texture2D(uBg, cuv).rgb;
        vec2 px = radiusPx / uRes;
        vec3 col = texture2D(uBg, cuv).rgb * 0.24;
        col += texture2D(uBg, clamp(uv + vec2( px.x,  0.0), 0.002, 0.998)).rgb * 0.11;
        col += texture2D(uBg, clamp(uv + vec2(-px.x,  0.0), 0.002, 0.998)).rgb * 0.11;
        col += texture2D(uBg, clamp(uv + vec2( 0.0,  px.y), 0.002, 0.998)).rgb * 0.11;
        col += texture2D(uBg, clamp(uv + vec2( 0.0, -px.y), 0.002, 0.998)).rgb * 0.11;
        col += texture2D(uBg, clamp(uv + vec2( px.x,  px.y) * 1.4, 0.002, 0.998)).rgb * 0.08;
        col += texture2D(uBg, clamp(uv + vec2(-px.x,  px.y) * 1.4, 0.002, 0.998)).rgb * 0.08;
        col += texture2D(uBg, clamp(uv + vec2( px.x, -px.y) * 1.4, 0.002, 0.998)).rgb * 0.08;
        col += texture2D(uBg, clamp(uv + vec2(-px.x, -px.y) * 1.4, 0.002, 0.998)).rgb * 0.08;
        return col;
      }

      void main() {
        vec2 p = vec2(vUv.x * uRes.x, (1.0 - vUv.y) * uRes.y);
        vec2 bgUv = vec2(vUv.x, 1.0 - vUv.y);
        vec3 bgCol = texture2D(uBg, bgUv).rgb;

        float d = sdRoundBox(p - uCard.xy, uCard.zw, uRad);

        // Soft floating elevation drop shadow
        float shadow = smoothstep(48.0, 0.0, d) * smoothstep(-2.0, 10.0, d);
        bgCol *= (1.0 - shadow * 0.18);

        float glassMask = smoothstep(1.3, -1.3, d);
        if (glassMask <= 0.001) {
          gl_FragColor = vec4(bgCol, 1.0);
          return;
        }

        float eps = 1.8;
        vec2 grad = vec2(
          sdRoundBox(p + vec2(eps, 0.0) - uCard.xy, uCard.zw, uRad) - sdRoundBox(p - vec2(eps, 0.0) - uCard.xy, uCard.zw, uRad),
          sdRoundBox(p + vec2(0.0, eps) - uCard.xy, uCard.zw, uRad) - sdRoundBox(p - vec2(0.0, eps) - uCard.xy, uCard.zw, uRad)
        );
        vec2 dir = grad / max(length(grad), 0.0001);

        float minFullSide = min(uCard.z, uCard.w) * 2.0;
        float bevelW = clamp(minFullSide * 0.095, 16.0, 48.0);
        float t = clamp(-d / bevelW, 0.0, 1.0);
        float oneMinusT = 1.0 - t;
        float domeHeight = sqrt(max(0.0001, 1.0 - oneMinusT * oneMinusT));
        float bevelSlope = clamp(oneMinusT / max(domeHeight, 0.16), 0.0, 3.2) / 3.2;

        vec3 N = normalize(vec3(dir * bevelSlope * 2.2, max(0.18, domeHeight)));
        vec3 V = vec3(0.0, 0.0, 1.0);

        // 1. Center convex lens magnification
        vec2 centerUv = uCard.xy / uRes;
        float zoomFactor = 1.0 / max(1.0, uZoom);
        vec2 magnifiedUv = centerUv + (bgUv - centerUv) * mix(1.0, zoomFactor, smoothstep(0.0, 0.65, t));

        // 2. Curved rim refraction + RGB prism dispersion
        vec2 refractOffset = -N.xy * (uRefract * (0.28 + 0.92 * pow(oneMinusT, 1.65)));
        float dispAmt = uDisp * 0.44 * pow(oneMinusT, 1.35);

        float blurRad = uBlur * 2.8 * smoothstep(0.08, 0.85, t);
        vec3 glassCol = vec3(
          sampleBg(magnifiedUv + refractOffset * (1.0 + dispAmt), blurRad).r,
          sampleBg(magnifiedUv + refractOffset, blurRad).g,
          sampleBg(magnifiedUv + refractOffset * (1.0 - dispAmt), blurRad).b
        );

        float luma = dot(glassCol, vec3(0.299, 0.587, 0.114));
        glassCol = mix(vec3(luma), glassCol, 1.18);

        // Interior crystalline readability veil (0 at curved rim so refraction stays pure crystal)
        glassCol = mix(glassCol, vec3(0.97, 0.99, 1.0), uVeil * smoothstep(0.08, 0.90, t));
        glassCol = mix(glassCol, vec3(0.96, 0.98, 1.0), 0.08 * oneMinusT);

        // 3. Schlick Fresnel reflection + softbox highlight
        float cosTheta = clamp(dot(N, V), 0.0, 1.0);
        float fresnel = 0.04 + 0.96 * pow(1.0 - cosTheta, 3.6);
        vec3 R = reflect(-V, N);
        vec3 envRefl = sampleBg(bgUv + R.xy * 0.22, 1.5);
        float softbox = smoothstep(0.52, 0.96, dot(normalize(R), normalize(vec3(-0.55, -0.72, 0.42))));
        envRefl += vec3(1.0) * softbox * 0.85;
        glassCol = mix(glassCol, envRefl, clamp(fresnel * 0.62 * uReflect, 0.0, 0.72));

        // 4. Dual-wall glass bevel specular + caustic arc
        vec3 L1 = normalize(vec3(-0.62, -0.70, 0.42));
        vec3 L2 = normalize(vec3(0.60, 0.72, 0.36));
        float spec1 = pow(max(dot(N, normalize(L1 + V)), 0.0), 38.0);
        float spec2 = pow(max(dot(N, normalize(L2 + V)), 0.0), 22.0);
        float outerRim = smoothstep(max(2.4, bevelW * 0.14), 0.0, abs(d + max(1.0, bevelW * 0.05)));
        float rimDir1 = clamp(dot(dir, normalize(vec2(-0.65, -0.76))) * 0.5 + 0.5, 0.18, 1.0);
        float innerRim = smoothstep(max(2.6, bevelW * 0.18), 0.0, abs(d + bevelW * 0.30));
        float rimDir2 = clamp(dot(dir, normalize(vec2(0.65, 0.76))) * 0.5 + 0.5, 0.0, 1.0);
        float caustic = pow(rimDir2, 3.0) * smoothstep(bevelW * 0.9, 1.5, abs(d + bevelW * 0.42)) * 0.42;

        glassCol += vec3(1.0) * (spec1 * 0.95 + spec2 * 0.35) * max(uReflect, 0.10);
        glassCol += vec3(1.0) * outerRim * rimDir1 * (0.34 + 0.65 * uReflect);
        glassCol += vec3(0.86, 0.95, 1.0) * innerRim * rimDir2 * (0.14 + 0.35 * uReflect);
        glassCol += vec3(1.0, 0.97, 0.90) * caustic * uReflect;

        // 5. Cursor-following white hover glow
        if (uGlow > 0.001 && uMouseOn > 0.005) {
          float mouseDist = sdRoundBox(uMouse - uCard.xy, uCard.zw, uRad);
          float hoverActive = smoothstep(28.0, -4.0, mouseDist) * uMouseOn;
          if (hoverActive > 0.001) {
            float distToMouse = length(p - uMouse);
            float baseRad = max(120.0, minFullSide * 0.72);
            float spotCore = exp(-(distToMouse * distToMouse) / (baseRad * baseRad * 0.28));
            float spotHalo = exp(-(distToMouse * distToMouse) / (baseRad * baseRad * 1.35));
            float rimHover = outerRim * exp(-(distToMouse * distToMouse) / (baseRad * baseRad * 0.6));
            float hoverLight = (spotCore * 0.36 + spotHalo * 0.18 + rimHover * 0.80) * hoverActive * uGlow;
            glassCol = mix(glassCol, vec3(1.0), clamp(hoverLight * 0.64, 0.0, 0.60));
            glassCol += vec3(1.0) * hoverLight * 0.34;
          }
        }

        float contour = smoothstep(1.6, 0.0, abs(d - 0.4)) * 0.13;
        vec3 finalCol = mix(bgCol, glassCol, glassMask) - vec3(contour);
        gl_FragColor = vec4(finalCol, 1.0);
      }
    `;

    function compile(type, src) {
      const sh = gl.createShader(type);
      gl.shaderSource(sh, src);
      gl.compileShader(sh);
      if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
        gl.deleteShader(sh);
        return null;
      }
      return sh;
    }

    const vs = compile(gl.VERTEX_SHADER, VS);
    const fs = compile(gl.FRAGMENT_SHADER, FS);
    if (!vs || !fs) {
      document.body.classList.add("login-glass-fallback");
      return;
    }

    const prog = gl.createProgram();
    gl.attachShader(prog, vs);
    gl.attachShader(prog, fs);
    gl.linkProgram(prog);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
      document.body.classList.add("login-glass-fallback");
      return;
    }
    gl.useProgram(prog);

    const buf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
    const aPos = gl.getAttribLocation(prog, "aPos");
    gl.enableVertexAttribArray(aPos);
    gl.vertexAttribPointer(aPos, 2, gl.FLOAT, false, 0, 0);

    const bgTex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, bgTex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);

    const U = {};
    for (const k of ["uRes", "uCard", "uRad", "uMouse", "uMouseOn", "uZoom", "uRefract", "uReflect", "uDisp", "uBlur", "uVeil", "uGlow"]) {
      U[k] = gl.getUniformLocation(prog, k);
    }

    const bgCanvas = document.createElement("canvas");
    const bgCtx = bgCanvas.getContext("2d");
    const bgImg = new Image();
    let imgReady = false;
    let bgDirty = true;
    let W = 0;
    let H = 0;
    let DPR = 1;
    let rafId = null;
    let running = false;
    let mouseX = -999;
    let mouseY = -999;
    let mouseOn = 0;
    let mouseTarget = 0;

    function uploadBgTexture() {
      if (!imgReady || !bgCtx || W <= 0 || H <= 0) return;
      const bw = bgCanvas.width;
      const bh = bgCanvas.height;
      bgCtx.fillStyle = "#dcecff";
      bgCtx.fillRect(0, 0, bw, bh);
      const ir = bgImg.naturalWidth / Math.max(1, bgImg.naturalHeight);
      const cr = bw / Math.max(1, bh);
      let dw, dh, dx, dy;
      if (ir > cr) {
        dh = bh;
        dw = bh * ir;
        dx = (bw - dw) / 2;
        dy = 0;
      } else {
        dw = bw;
        dh = bw / ir;
        dx = 0;
        dy = (bh - dh) / 2;
      }
      bgCtx.drawImage(bgImg, dx, dy, dw, dh);
      gl.bindTexture(gl.TEXTURE_2D, bgTex);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, bgCanvas);
      bgDirty = false;
    }

    function resize() {
      DPR = Math.min(window.devicePixelRatio || 1, 2);
      W = loginView.clientWidth || window.innerWidth;
      H = loginView.clientHeight || window.innerHeight;
      if (W <= 0 || H <= 0) return;
      canvas.width = Math.floor(W * DPR);
      canvas.height = Math.floor(H * DPR);
      bgCanvas.width = Math.floor(W * DPR);
      bgCanvas.height = Math.floor(H * DPR);
      gl.viewport(0, 0, canvas.width, canvas.height);
      bgDirty = true;
    }

    function shouldRun() {
      if (currentGlassPref === "off") return false;
      if (document.hidden) return false;
      if (loginView.classList.contains("hidden") || loginView.offsetParent === null) return false;
      return imgReady;
    }

    function renderFrame() {
      if (!shouldRun()) {
        stop();
        return;
      }
      if (bgDirty) uploadBgTexture();

      const viewRect = loginView.getBoundingClientRect();
      const cardRect = loginForm.getBoundingClientRect();
      if (cardRect.width <= 0 || cardRect.height <= 0) {
        rafId = requestAnimationFrame(renderFrame);
        return;
      }

      const cx = (cardRect.left - viewRect.left + cardRect.width / 2) * DPR;
      const cy = (cardRect.top - viewRect.top + cardRect.height / 2) * DPR;
      const hw = (cardRect.width / 2) * DPR;
      const hh = (cardRect.height / 2) * DPR;
      const rad = Math.min(30 * DPR, hw, hh);
      const preset = LOGIN_SHADER_PRESETS[currentGlassPref] || LOGIN_SHADER_PRESETS.standard;

      mouseOn += (mouseTarget - mouseOn) * 0.14;

      gl.uniform2f(U.uRes, canvas.width, canvas.height);
      gl.uniform4f(U.uCard, cx, cy, hw, hh);
      gl.uniform1f(U.uRad, rad);
      gl.uniform2f(U.uMouse, (mouseX - viewRect.left) * DPR, (mouseY - viewRect.top) * DPR);
      gl.uniform1f(U.uMouseOn, mouseOn);
      gl.uniform1f(U.uZoom, preset.zoom);
      gl.uniform1f(U.uRefract, preset.refract);
      gl.uniform1f(U.uReflect, preset.reflect);
      gl.uniform1f(U.uDisp, preset.disp);
      gl.uniform1f(U.uBlur, preset.blur);
      gl.uniform1f(U.uVeil, preset.veil);
      gl.uniform1f(U.uGlow, preset.glow);

      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
      rafId = requestAnimationFrame(renderFrame);
    }

    function start() {
      if (running || !shouldRun()) return;
      running = true;
      document.body.classList.add("login-webgl-active");
      document.body.classList.remove("login-glass-fallback");
      resize();
      rafId = requestAnimationFrame(renderFrame);
    }

    function stop() {
      running = false;
      if (rafId) {
        cancelAnimationFrame(rafId);
        rafId = null;
      }
      document.body.classList.remove("login-webgl-active");
    }

    function syncLifecycle() {
      if (shouldRun()) start();
      else stop();
    }

    bgImg.onload = () => {
      imgReady = true;
      bgDirty = true;
      syncLifecycle();
    };
    bgImg.onerror = () => {
      document.body.classList.add("login-glass-fallback");
    };
    bgImg.src = "/login-background.png?v=20260829-orig";

    window.addEventListener("pointermove", (e) => {
      if (!running || e.pointerType === "touch") return;
      mouseX = e.clientX;
      mouseY = e.clientY;
      mouseTarget = 1;
    }, { passive: true });
    document.addEventListener("pointerleave", () => { mouseTarget = 0; });
    window.addEventListener("resize", () => { if (running) resize(); }, { passive: true });
    document.addEventListener("visibilitychange", syncLifecycle);
    window.addEventListener("dpsir-glass-change", syncLifecycle);

    const observer = new MutationObserver(syncLifecycle);
    observer.observe(loginView, { attributes: true, attributeFilter: ["class", "style"] });
  }

  // =========================================================================
  // 2. Lightweight Global Cursor-Following White Hover Glow for Floating Cards
  // =========================================================================
  function initGlobalLiquidHoverGlow() {
    const GLASS_SELECTOR = [
      ".modal-card:not(.preview-card)",
      "#selectionBar",
      "#userAccountPopover",
      ".row-action-menu",
      "#customContextMenu",
      "#autoUpdateNotificationBar",
    ].join(", ");

    let activeEl = null;
    let pendingEvent = null;
    let glowRaf = null;

    function clearActive() {
      if (activeEl) {
        activeEl.removeAttribute("data-lg-hover");
        activeEl = null;
      }
    }

    function flushGlow() {
      glowRaf = null;
      const e = pendingEvent;
      pendingEvent = null;
      if (!e || currentGlassPref === "off") {
        clearActive();
        return;
      }
      const target = e.target && typeof e.target.closest === "function" ? e.target.closest(GLASS_SELECTOR) : null;
      if (!target) {
        clearActive();
        return;
      }
      if (activeEl && activeEl !== target) {
        activeEl.removeAttribute("data-lg-hover");
      }
      activeEl = target;
      const rect = target.getBoundingClientRect();
      target.style.setProperty("--lg-mx", `${(e.clientX - rect.left).toFixed(1)}px`);
      target.style.setProperty("--lg-my", `${(e.clientY - rect.top).toFixed(1)}px`);
      if (!target.hasAttribute("data-lg-hover")) {
        target.setAttribute("data-lg-hover", "1");
      }
    }

    document.addEventListener("pointermove", (e) => {
      if (currentGlassPref === "off" || e.pointerType === "touch") return;
      pendingEvent = e;
      if (!glowRaf) glowRaf = requestAnimationFrame(flushGlow);
    }, { passive: true });

    document.addEventListener("pointerleave", clearActive);
    window.addEventListener("dpsir-glass-change", () => {
      if (currentGlassPref === "off") clearActive();
    });
  }

  // Bootstrap safely on DOM ready
  function boot() {
    applyGlassPreference(currentGlassPref, { persist: false });
    bindGlassMenuControls();
    initLoginLiquidGlass();
    initGlobalLiquidHoverGlow();
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", boot, { once: true });
  } else {
    boot();
  }
})();
