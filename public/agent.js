/* global DOMPurify */
(function initDriveAgentModule() {
  "use strict";

  const THINKING_EFFORT_OPTIONS = {
    off:    { id: "off",    icon: "⚡", shortLabel: "直答",    title: "直答（关闭）",     desc: "最快秒回，最省 Token 额度" },
    low:    { id: "low",    icon: "💡", shortLabel: "思考·低", title: "思考 · 低（low）",  desc: "轻度规划，适合批量整理与多目录对比" },
    medium: { id: "medium", icon: "🧠", shortLabel: "思考·中", title: "思考 · 中（medium）", desc: "速度与推理深度均衡（推荐默认）" },
    high:   { id: "high",   icon: "🔥", shortLabel: "思考·高", title: "思考 · 高（high）", desc: "复杂长链路与深度核查（耗时较长）" },
    on:     { id: "on",     icon: "💡", shortLabel: "思考",    title: "深度思考（开启）",  desc: "当前模型原生支持开/关两态深度推理" },
  };

  const AGENT_PERM_OPTIONS = [
    {
      id: "review",
      icon: "🔒",
      shortLabel: "每次确认",
      title: "每次确认",
      desc: "查读自动执行；任何写入先列清单审批",
    },
    {
      id: "auto",
      icon: "🛡️",
      shortLabel: "智能自动",
      title: "智能自动",
      desc: "无损整理自动执行；删进回收站/建分享需确认",
    },
    {
      id: "turbo",
      icon: "⚡",
      shortLabel: "极速托管",
      title: "极速托管",
      desc: "批量任务一气呵成，执行后支持一键撤销",
    },
  ];

  const OP_TAG_CLASS = {
    mkdir: "op-mkdir",
    move: "op-move",
    copy: "op-copy",
    ren: "op-ren",
    star: "op-star",
    write: "op-write",
    trash: "op-trash",
    share: "op-share",
  };

  let activeRunId = "";
  let activeAbortController = null;
  let isRunning = false;
  let hostApi = null;

  function esc(str = "") {
    return String(str == null ? "" : str)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function storageKey(base) {
    const owner = hostApi?.getOwnerId?.() || "default";
    return `${base}::${owner}`;
  }

  function getThinkingEffort() {
    try {
      const saved = localStorage.getItem(storageKey("dpsir_ai_reasoning_effort"));
      if (saved && THINKING_EFFORT_OPTIONS[saved]) return saved;
      const legacy = localStorage.getItem("dpsir_ai_thinking_enabled");
      if (legacy === "0") return "off";
    } catch {}
    return "medium";
  }

  function setThinkingEffort(effort) {
    const norm = THINKING_EFFORT_OPTIONS[effort] ? effort : "medium";
    try {
      localStorage.setItem(storageKey("dpsir_ai_reasoning_effort"), norm);
      localStorage.setItem("dpsir_ai_thinking_enabled", norm === "off" ? "0" : "1");
    } catch {}
    return norm;
  }

  function getModelSupportedThinkingLevels() {
    const entry = hostApi?.getActiveModelEntry?.();
    const levels = Array.isArray(entry?.thinkingLevels) && entry.thinkingLevels.length
      ? entry.thinkingLevels
      : ["off", "low", "medium", "high"];
    return levels.filter((lvl) => Boolean(THINKING_EFFORT_OPTIONS[lvl]));
  }

  function resolveEffectiveThinkingEffort(requested) {
    const levels = getModelSupportedThinkingLevels();
    const cur = requested || getThinkingEffort();
    if (levels.includes(cur)) return cur;
    if (cur === "off") return "off";
    if (levels.includes("on")) return "on";
    if (levels.includes("medium")) return "medium";
    return levels[levels.length - 1] || "off";
  }

  function formatThinkingMetaLabel(thinking, reasoningEffort) {
    if (thinking === false || reasoningEffort === "off") {
      return { icon: "⚡", label: "直答" };
    }
    if (reasoningEffort === "low") return { icon: "💡", label: "思考(低)" };
    if (reasoningEffort === "medium") return { icon: "🧠", label: "思考(中)" };
    if (reasoningEffort === "high") return { icon: "🔥", label: "思考(高)" };
    return { icon: "💡", label: "思考" };
  }

  function getPermissionMode() {
    try {
      const saved = localStorage.getItem(storageKey("dpsir_agent_permission_mode"));
      if (saved === "review" || saved === "auto" || saved === "turbo") return saved;
    } catch {}
    return "review";
  }

  function setPermissionMode(mode) {
    const norm = mode === "auto" || mode === "turbo" ? mode : "review";
    try {
      localStorage.setItem(storageKey("dpsir_agent_permission_mode"), norm);
    } catch {}
    return norm;
  }

  function getPermissionMeta(mode) {
    return AGENT_PERM_OPTIONS.find((o) => o.id === mode) || AGENT_PERM_OPTIONS[0];
  }

  function closeAllPopovers() {
    const tPop = document.getElementById("aiThinkingPopover");
    const pPop = document.getElementById("aiAgentPermPopover");
    const tBtn = document.getElementById("aiModelReasonerBtn");
    const pBtn = document.getElementById("aiAgentPermBtn");
    tPop?.classList.add("hidden");
    pPop?.classList.add("hidden");
    tBtn?.setAttribute("aria-expanded", "false");
    pBtn?.setAttribute("aria-expanded", "false");
  }

  function syncThinkingButtonUi() {
    const btn = document.getElementById("aiModelReasonerBtn");
    if (!btn) return;
    const eff = resolveEffectiveThinkingEffort();
    const meta = THINKING_EFFORT_OPTIONS[eff] || THINKING_EFFORT_OPTIONS.medium;
    const isOn = eff !== "off";
    btn.classList.toggle("active", isOn);
    btn.dataset.effort = eff;
    btn.setAttribute("aria-pressed", isOn ? "true" : "false");
    const iconEl = btn.querySelector(".pill-icon");
    const labelEl = btn.querySelector(".pill-label");
    if (iconEl) iconEl.textContent = meta.icon;
    if (labelEl) labelEl.textContent = meta.shortLabel;
    btn.title = `${meta.title}：${meta.desc}（点击切换思考强度）`;
  }

  function renderThinkingPopover() {
    const pop = document.getElementById("aiThinkingPopover");
    if (!pop) return;
    const levels = getModelSupportedThinkingLevels();
    const current = resolveEffectiveThinkingEffort();
    const entry = hostApi?.getActiveModelEntry?.();
    const modelName = entry?.label || "当前模型";
    const isMulti = levels.length > 2;

    const rowsHtml = levels.map((lvl) => {
      const opt = THINKING_EFFORT_OPTIONS[lvl];
      const active = lvl === current;
      return `
        <button class="ai-model-option ai-compact-opt${active ? " is-active" : ""}" type="button" role="option" aria-selected="${active ? "true" : "false"}" data-effort="${esc(lvl)}">
          <span class="ai-compact-opt-ic" aria-hidden="true">${opt.icon}</span>
          <span class="ai-model-option-main">
            <span class="ai-model-option-name">${esc(opt.title)}</span>
            <span class="ai-model-option-desc">${esc(opt.desc)}</span>
          </span>
          <span class="ai-model-option-check" aria-hidden="true">✓</span>
        </button>
      `;
    }).join("");

    pop.innerHTML = `
      <div class="ai-model-popover-header">
        <span class="ai-model-popover-title">模型思考强度</span>
        <span class="ai-model-popover-provider">${esc(modelName)} · ${isMulti ? "原生多档" : "开/关两态"}</span>
      </div>
      <div class="ai-model-popover-list">${rowsHtml}</div>
    `;
  }

  function toggleThinkingPopover() {
    const pop = document.getElementById("aiThinkingPopover");
    const btn = document.getElementById("aiModelReasonerBtn");
    if (!pop) return;
    const willOpen = pop.classList.contains("hidden");
    hostApi?.closeModelPopover?.();
    closeAllPopovers();
    if (willOpen) {
      renderThinkingPopover();
      pop.classList.remove("hidden");
      btn?.setAttribute("aria-expanded", "true");
    }
  }

  function syncPermissionButtonUi() {
    const btn = document.getElementById("aiAgentPermBtn");
    const labelEl = document.getElementById("aiAgentPermLabel");
    if (!btn) return;
    const isAgent = hostApi?.getDrawerMode?.() === "agent";
    btn.classList.toggle("hidden", !isAgent);
    const mode = getPermissionMode();
    const meta = getPermissionMeta(mode);
    const iconEl = btn.querySelector(".pill-icon");
    if (iconEl) iconEl.textContent = meta.icon;
    if (labelEl) labelEl.textContent = meta.shortLabel;
    btn.dataset.perm = mode;
    btn.title = `智能体权限：${meta.title}（${meta.desc}）`;
  }

  function renderPermissionPopover() {
    const pop = document.getElementById("aiAgentPermPopover");
    if (!pop) return;
    const current = getPermissionMode();
    const rowsHtml = AGENT_PERM_OPTIONS.map((opt) => {
      const active = opt.id === current;
      return `
        <button class="ai-model-option ai-compact-opt${active ? " is-active" : ""}" type="button" role="option" aria-selected="${active ? "true" : "false"}" data-perm="${esc(opt.id)}">
          <span class="ai-compact-opt-ic" aria-hidden="true">${opt.icon}</span>
          <span class="ai-model-option-main">
            <span class="ai-model-option-name">${esc(opt.title)}</span>
            <span class="ai-model-option-desc">${esc(opt.desc)}</span>
          </span>
          <span class="ai-model-option-check" aria-hidden="true">✓</span>
        </button>
      `;
    }).join("");

    pop.innerHTML = `
      <div class="ai-model-popover-header">
        <span class="ai-model-popover-title">智能体操作权限</span>
        <span class="ai-model-popover-provider">仅限当前账号网盘</span>
      </div>
      <div class="ai-model-popover-list">${rowsHtml}</div>
      <div class="ai-agent-perm-guard">永久禁区：禁硬删 · 禁覆写原件 · 禁碰加密目录</div>
    `;
  }

  function togglePermissionPopover() {
    const pop = document.getElementById("aiAgentPermPopover");
    const btn = document.getElementById("aiAgentPermBtn");
    if (!pop) return;
    const willOpen = pop.classList.contains("hidden");
    hostApi?.closeModelPopover?.();
    closeAllPopovers();
    if (willOpen) {
      renderPermissionPopover();
      pop.classList.remove("hidden");
      btn?.setAttribute("aria-expanded", "true");
    }
  }

  function renderAgentContextStrip(container) {
    if (!container) return;
    container.classList.remove("is-hidden-global");
    container.dataset.mode = "agent";
    const browsePath = hostApi?.getCurrentBrowsePath?.() || "";
    const browseHint = browsePath
      ? `全盘视野（当前目录：${browsePath}）· 隔离加密目录`
      : "当前账号全盘视野 · 自动跳过加密文件夹";
    container.innerHTML = `
      <div class="ai-agent-status-strip">
        <div class="ai-agent-scope-info" title="${esc(browseHint)}">
          <span class="ai-agent-scope-dot" aria-hidden="true"></span>
          <span class="ai-agent-scope-text">${esc(browseHint)}</span>
        </div>
        <span class="ai-agent-sandbox-badge" title="智能体严格运行在当前账号私有网盘沙箱内，永不物理删除、永不覆盖原文件、永不触碰宿主机或未解锁加密目录">🛡️ 安全沙箱 · 禁硬删</span>
      </div>
    `;
  }

  function buildAgentEmptyHero(onQuickTask) {
    const hero = document.createElement("div");
    hero.className = "ai-empty-hero ai-agent-empty-hero";
    hero.innerHTML = `
      <div class="ai-agent-hero-orb" aria-hidden="true">🤖</div>
      <div class="ai-empty-hero-title">DPSir 网盘专属智能体</div>
      <div class="ai-empty-hero-sub">严格限定在当前账号网盘内运行 · 自动规划步骤、执行整理与文档落盘，支持审批确认与一键撤销</div>
      <div class="ai-agent-quick-grid"></div>
    `;
    const grid = hero.querySelector(".ai-agent-quick-grid");
    const tasks = [
      { icon: "🧹", title: "全盘空间体检与查重", prompt: "帮我做一次全盘空间体检，统计各类文件占比、找出最大的文件以及完全重复的文件清单" },
      { icon: "📂", title: "智能分类整理当前目录", prompt: "查看当前目录里的文件，按文档/图片/表格等类型自动新建子文件夹并归类整理" },
      { icon: "📊", title: "文档/证书提炼生成 Excel", prompt: "扫描网盘中的关键文档或证书照片，提取核心信息后直接生成一份 Excel 汇总台账存到根目录" },
      { icon: "📝", title: "自动汇总撰写 Word 报告", prompt: "梳理当前目录下的核心资料，帮我生成一份结构化的 Word 整理报告（.docx）保存到网盘" },
    ];
    for (const t of tasks) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "ai-agent-quick-card";
      btn.innerHTML = `<span class="q-ic">${t.icon}</span><span class="q-tx"><strong>${esc(t.title)}</strong><small>${esc(t.prompt)}</small></span>`;
      btn.addEventListener("click", () => onQuickTask?.(t.prompt));
      grid.append(btn);
    }
    return hero;
  }

  function formatDuration(ms) {
    const n = Number(ms) || 0;
    if (n < 1000) return `${Math.max(10, Math.round(n))}ms`;
    return `${(n / 1000).toFixed(1)}s`;
  }

  function renderTimelineElement(steps = [], { running = false, collapsed = false } = {}) {
    if (!Array.isArray(steps) || !steps.length) return null;
    const wrap = document.createElement("details");
    wrap.className = "ai-agent-timeline";
    if (!collapsed || running) wrap.open = true;

    const doneCount = steps.filter((s) => s.status === "done").length;
    const totalMs = steps.reduce((acc, s) => acc + (Number(s.durationMs) || 0), 0);
    const statusText = running
      ? "正在执行中..."
      : `已完成 ${doneCount}/${steps.length} 步 · ${formatDuration(totalMs)}`;

    const summary = document.createElement("summary");
    summary.className = "ai-agent-tl-head";
    summary.innerHTML = `
      <span class="tl-title">⚡ 智能体执行轨迹（${steps.length} 步）</span>
      <span class="tl-status">${esc(statusText)}</span>
    `;
    wrap.append(summary);

    const list = document.createElement("div");
    list.className = "ai-agent-tl-list";
    for (const s of steps) {
      const row = document.createElement("div");
      const enterCls = s.isNew ? " is-entering" : "";
      if (s.isNew) s.isNew = false;
      row.className = `ai-agent-tl-step status-${s.status || "done"}${enterCls}`;
      const ic = s.status === "running"
        ? `<span class="step-ic running">◌</span>`
        : (s.status === "error"
          ? `<span class="step-ic error">!</span>`
          : (s.status === "skipped"
            ? `<span class="step-ic skipped">–</span>`
            : `<span class="step-ic done">✓</span>`));
      const detailHtml = s.detail ? `<span class="step-detail">（${esc(s.detail)}）</span>` : "";
      const timeHtml = s.status === "running" ? "执行中" : formatDuration(s.durationMs);
      row.innerHTML = `${ic}<span class="step-tag">${esc(s.tag || s.tool)}</span><span class="step-label">${esc(s.label || "")}${detailHtml}</span><span class="step-time">${esc(timeHtml)}</span>`;
      list.append(row);
    }
    wrap.append(list);
    return wrap;
  }

  function renderAgentReceiptCard(agentMeta, { onUndo, onPreviewFile } = {}) {
    if (!agentMeta) return null;
    const hasWrites = Number(agentMeta.writeCount || 0) > 0;
    const createdFiles = Array.isArray(agentMeta.createdFiles) ? agentMeta.createdFiles : [];
    if (!hasWrites && !createdFiles.length && !agentMeta.txId) return null;

    const card = document.createElement("div");
    card.className = `ai-agent-done-card${agentMeta.undone ? " is-undone" : ""}`;
    const headTitle = agentMeta.undone
      ? "↩ 已撤销本次网盘写入操作"
      : `✅ 已安全完成 ${agentMeta.writeCount || createdFiles.length} 项网盘写入操作`;
    const durText = agentMeta.durationMs ? `耗时 ${formatDuration(agentMeta.durationMs)}` : "";
    card.innerHTML = `
      <div class="ai-agent-done-head">
        <span>${esc(headTitle)}</span>
        <span class="done-dur">${esc(durText)}</span>
      </div>
    `;

    const actionsBar = document.createElement("div");
    actionsBar.className = "ai-agent-done-actions";

    if (agentMeta.txId && agentMeta.undoable && !agentMeta.undone) {
      const undoBtn = document.createElement("button");
      undoBtn.type = "button";
      undoBtn.className = "ai-agent-undo-btn";
      undoBtn.textContent = "↩ 一键撤销本次全部操作";
      undoBtn.addEventListener("click", async () => {
        undoBtn.disabled = true;
        undoBtn.textContent = "正在撤销还原...";
        try {
          await onUndo?.(agentMeta.txId, agentMeta);
        } catch (err) {
          undoBtn.disabled = false;
          undoBtn.textContent = "↩ 一键撤销本次全部操作";
          hostApi?.setStatus?.(err.message || "撤销失败");
        }
      });
      actionsBar.append(undoBtn);
    } else if (agentMeta.undone) {
      const undoneTag = document.createElement("span");
      undoneTag.className = "ai-agent-undone-tag";
      undoneTag.textContent = "所有改动已按逆序还原";
      actionsBar.append(undoneTag);
    }

    for (const cf of createdFiles.slice(0, 3)) {
      const openBtn = document.createElement("button");
      openBtn.type = "button";
      openBtn.className = "ai-agent-open-btn";
      openBtn.textContent = `👁 定位/预览 ${cf.name || cf.path}`;
      openBtn.title = cf.path;
      openBtn.addEventListener("click", () => onPreviewFile?.(cf));
      actionsBar.append(openBtn);
    }

    if (actionsBar.childElementCount > 0) {
      card.append(actionsBar);
    }
    return card;
  }

  function renderApprovalCard(planData, { onApprove, onReject } = {}) {
    const actions = Array.isArray(planData.actions) ? planData.actions : [];
    const selected = new Set(actions.map((a) => a.actionId));

    const card = document.createElement("div");
    card.className = "ai-agent-plan-card";
    card.innerHTML = `
      <div class="ai-agent-plan-head">
        <div class="plan-title">📋 待确认操作清单（共 ${actions.length} 项）</div>
        <span class="plan-safe-note">不覆写原件 · 支持一键撤销</span>
      </div>
      <div class="ai-agent-plan-list"></div>
      <div class="ai-agent-plan-foot">
        <button type="button" class="ai-agent-approve-btn">✓ 同意执行（已选 ${actions.length} 项）</button>
        <button type="button" class="ai-agent-reject-btn">拒绝并调整</button>
      </div>
    `;

    const listEl = card.querySelector(".ai-agent-plan-list");
    const approveBtn = card.querySelector(".ai-agent-approve-btn");
    const rejectBtn = card.querySelector(".ai-agent-reject-btn");

    const syncApproveBtn = () => {
      approveBtn.textContent = `✓ 同意执行（已选 ${selected.size} 项）`;
      approveBtn.disabled = selected.size === 0;
    };

    for (const act of actions) {
      const row = document.createElement("label");
      row.className = `ai-agent-plan-item${act.sensitive ? " is-sensitive" : ""}`;
      const opCls = OP_TAG_CLASS[act.opType] || "op-write";
      row.innerHTML = `
        <input type="checkbox" checked data-action-id="${esc(act.actionId)}" />
        <span class="ai-agent-op-tag ${opCls}">${esc(act.tag || act.tool)}</span>
        <span class="ai-agent-op-desc" title="${esc(act.label)}">${esc(act.label)}</span>
      `;
      const cb = row.querySelector("input[type='checkbox']");
      cb.addEventListener("change", () => {
        if (cb.checked) selected.add(act.actionId);
        else selected.delete(act.actionId);
        syncApproveBtn();
      });
      listEl.append(row);
    }

    approveBtn.addEventListener("click", () => {
      approveBtn.disabled = true;
      rejectBtn.disabled = true;
      listEl.querySelectorAll("input").forEach((inp) => { inp.disabled = true; });
      onApprove?.(planData.planId, [...selected]);
    });

    rejectBtn.addEventListener("click", () => {
      approveBtn.disabled = true;
      rejectBtn.disabled = true;
      listEl.querySelectorAll("input").forEach((inp) => { inp.disabled = true; });
      onReject?.(planData.planId);
    });

    return card;
  }

  async function consumeAgentSse(url, body, onEvent, signal) {
    const headers = hostApi?.authHeaders?.({ "Content-Type": "application/json" }) || { "Content-Type": "application/json" };
    const response = await fetch(url, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal,
    });
    if (!response.ok) {
      const txt = await response.text().catch(() => "");
      let parsed = null;
      try { parsed = JSON.parse(txt); } catch {}
      const err = new Error(parsed?.error || `智能体请求失败 (HTTP ${response.status})`);
      err.code = parsed?.code || "";
      err.status = response.status;
      throw err;
    }
    const reader = response.body.getReader();
    const decoder = new TextDecoder("utf-8");
    let buffer = "";
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop() || "";
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed.startsWith("data:")) continue;
        const raw = trimmed.slice(5).trim();
        if (!raw) continue;
        try {
          const ev = JSON.parse(raw);
          onEvent?.(ev);
        } catch {}
      }
    }
  }

  async function stopActiveRun() {
    const rid = activeRunId;
    if (activeAbortController) {
      try { activeAbortController.abort(); } catch {}
    }
    if (rid) {
      try {
        const headers = hostApi?.authHeaders?.({ "Content-Type": "application/json" }) || { "Content-Type": "application/json" };
        await fetch("/api/agent/stop", {
          method: "POST",
          headers,
          body: JSON.stringify({ runId: rid }),
        });
      } catch {}
    }
    activeRunId = "";
    activeAbortController = null;
    isRunning = false;
  }

  async function steerActiveRun({ prompt = "", images = [] } = {}) {
    const rid = activeRunId;
    if (!isRunning || !rid) {
      return { ok: true, accepted: false, fallbackQueue: true };
    }
    try {
      const headers = hostApi?.authHeaders?.({ "Content-Type": "application/json" }) || { "Content-Type": "application/json" };
      const resp = await fetch("/api/agent/steer", {
        method: "POST",
        headers,
        body: JSON.stringify({ runId: rid, prompt, images }),
      });
      const data = await resp.json().catch(() => ({}));
      if (!resp.ok) {
        return { ok: false, accepted: false, error: data.error || "中途补充发送失败", code: data.code || "" };
      }
      return data;
    } catch {
      return { ok: true, accepted: false, fallbackQueue: true };
    }
  }

  function renderLiveStatusElement(liveMsg) {
    if (!liveMsg || !liveMsg.pending || liveMsg.pendingApproval) return null;
    const bar = document.createElement("div");
    bar.className = `ai-agent-live-status phase-${liveMsg.livePhase || "thinking"}`;
    bar.innerHTML = `
      <span class="live-pulse-dot" aria-hidden="true"></span>
      <span class="live-status-text">${esc(liveMsg.liveStatusText || "网盘智能体正在执行...")}</span>
    `;
    return bar;
  }

  function renderLiveReasoningBox(reasoningText = "") {
    const clean = String(reasoningText || "").trim();
    if (!clean) return null;
    const details = document.createElement("details");
    details.className = "ai-agent-live-reasoning";
    details.open = true;
    const summary = document.createElement("summary");
    summary.textContent = "🧠 实时深度思考过程";
    const body = document.createElement("div");
    body.className = "ai-agent-live-reasoning-body";
    body.textContent = clean;
    details.append(summary, body);
    return details;
  }

  async function executeAgentStream({ url, body, liveMsg, onLiveUpdate, onApproval, onFinish, onError }) {
    isRunning = true;
    activeAbortController = new AbortController();
    hostApi?.setGeneratingUi?.(true);

    liveMsg.liveReasoning = liveMsg.liveReasoning || "";
    liveMsg.liveStreamTarget = liveMsg.liveStreamTarget || "";
    liveMsg.liveDisplayedText = liveMsg.liveDisplayedText || "";
    liveMsg.livePhase = "thinking";

    let rafId = 0;
    let pendingDoneEv = null;
    let streamEnded = false;

    const tickProgressiveReveal = () => {
      rafId = 0;
      const target = liveMsg.liveStreamTarget || "";
      const curLen = (liveMsg.liveDisplayedText || "").length;
      if (curLen < target.length) {
        const remaining = target.length - curLen;
        // Smooth progressive pacing: crisp typewriter glide, always catches up quickly on long output
        const step = Math.max(8, Math.min(42, Math.ceil(remaining / 7)));
        liveMsg.liveDisplayedText = target.slice(0, curLen + step);
        onLiveUpdate?.("stream");
        rafId = window.requestAnimationFrame(tickProgressiveReveal);
        return;
      }
      if (streamEnded && pendingDoneEv) {
        const doneEv = pendingDoneEv;
        pendingDoneEv = null;
        onFinish?.(doneEv);
      }
    };

    const scheduleReveal = () => {
      if (!rafId) {
        rafId = window.requestAnimationFrame(tickProgressiveReveal);
      }
    };

    try {
      await consumeAgentSse(
        url,
        body,
        (ev) => {
          if (!ev || typeof ev !== "object") return;
          if (ev.type === "start") {
            activeRunId = ev.runId || activeRunId;
          } else if (ev.type === "thinking") {
            liveMsg.livePhase = "thinking";
            liveMsg.liveStatusText = ev.message || "智能体正在规划步骤...";
            onLiveUpdate?.("status");
          } else if (ev.type === "steer_applied") {
            liveMsg.livePhase = "thinking";
            liveMsg.liveStatusText = ev.message || "💬 已接收中途补充指令，正在调整后续步骤...";
            if (ev.step) {
              liveMsg.liveSteps = liveMsg.liveSteps || [];
              liveMsg.liveSteps.push(ev.step);
            }
            onLiveUpdate?.("step");
          } else if (ev.type === "reasoning_delta") {
            liveMsg.liveReasoning = (liveMsg.liveReasoning || "") + String(ev.delta || "");
            if (liveMsg.livePhase !== "reasoning") {
              liveMsg.livePhase = "reasoning";
              liveMsg.liveStatusText = "正在深度思考与规划步骤...";
              onLiveUpdate?.("status");
            }
          } else if (ev.type === "text_delta") {
            liveMsg.livePhase = "streaming";
            liveMsg.liveStreamTarget = (liveMsg.liveStreamTarget || "") + String(ev.delta || "");
            liveMsg.liveStatusText = "正在流式生成完整结果...";
            scheduleReveal();
          } else if (ev.type === "step_start") {
            liveMsg.livePhase = "tool";
            liveMsg.liveSteps = liveMsg.liveSteps || [];
            liveMsg.liveSteps.push({
              id: ev.stepId,
              tool: ev.tool,
              tag: ev.tag,
              opType: ev.opType,
              label: ev.label,
              category: ev.category,
              status: "running",
              durationMs: 0,
              isNew: true,
            });
            liveMsg.liveStatusText = `${ev.tag || "执行"}：${ev.label || ""}`;
            onLiveUpdate?.("step");
          } else if (ev.type === "step_done") {
            liveMsg.liveSteps = liveMsg.liveSteps || [];
            const idx = liveMsg.liveSteps.findIndex((s) => s.id === ev.id);
            const item = {
              id: ev.id,
              tool: ev.tool,
              tag: ev.tag,
              opType: ev.opType,
              label: ev.label,
              category: ev.category,
              status: ev.status || "done",
              durationMs: ev.durationMs || 0,
              detail: ev.detail || "",
            };
            if (idx !== -1) liveMsg.liveSteps[idx] = item;
            else liveMsg.liveSteps.push(item);
            if (ev.category === "write" && ev.status === "done") {
              hostApi?.refreshDriveSilently?.();
            }
            onLiveUpdate?.("step");
          } else if (ev.type === "approval_required") {
            if (rafId) { window.cancelAnimationFrame(rafId); rafId = 0; }
            onApproval?.(ev);
          } else if (ev.type === "rejected") {
            if (rafId) { window.cancelAnimationFrame(rafId); rafId = 0; }
            onFinish?.({
              text: ev.message || "已取消本次写入操作，未对网盘做任何改动。",
              steps: liveMsg.liveSteps || [],
              writeCount: 0,
              undoable: false,
            });
          } else if (ev.type === "done") {
            if (ev.writeCount > 0 || (Array.isArray(ev.changedPaths) && ev.changedPaths.length > 0)) {
              hostApi?.refreshDriveSilently?.();
            }
            const finalTxt = String(ev.text || "");
            if (finalTxt.length > (liveMsg.liveStreamTarget || "").length) {
              liveMsg.liveStreamTarget = finalTxt;
            }
            streamEnded = true;
            if ((liveMsg.liveDisplayedText || "").length < (liveMsg.liveStreamTarget || "").length) {
              pendingDoneEv = ev;
              scheduleReveal();
            } else {
              if (rafId) { window.cancelAnimationFrame(rafId); rafId = 0; }
              onFinish?.(ev);
            }
          } else if (ev.type === "error") {
            if (rafId) { window.cancelAnimationFrame(rafId); rafId = 0; }
            const err = new Error(ev.error || "智能体执行失败");
            err.code = ev.code || "";
            err.status = ev.status || 500;
            onError?.(err);
          }
        },
        activeAbortController.signal
      );
      // Ensure pendingDoneEv finishes cleanly even if stream closed right after scheduling RAF
      if (pendingDoneEv) {
        await new Promise((resolve) => {
          const check = () => {
            if (!pendingDoneEv) return resolve();
            window.requestAnimationFrame(check);
          };
          window.requestAnimationFrame(check);
          window.setTimeout(() => {
            if (pendingDoneEv) {
              if (rafId) { window.cancelAnimationFrame(rafId); rafId = 0; }
              const ev = pendingDoneEv;
              pendingDoneEv = null;
              onFinish?.(ev);
            }
            resolve();
          }, 520);
        });
      }
    } catch (err) {
      if (rafId) { window.cancelAnimationFrame(rafId); rafId = 0; }
      if (err?.name === "AbortError" || err?.code === "AGENT_ABORTED") {
        onFinish?.({
          text: "已手动中止当前智能体任务。",
          steps: liveMsg.liveSteps || [],
          writeCount: 0,
          undoable: false,
          aborted: true,
        });
      } else {
        onError?.(err);
      }
    } finally {
      if (rafId) { window.cancelAnimationFrame(rafId); rafId = 0; }
      isRunning = false;
      activeRunId = "";
      activeAbortController = null;
      hostApi?.setGeneratingUi?.(false);
    }
  }

  async function undoTransaction(txId) {
    const res = await hostApi.api("/api/agent/undo", {
      method: "POST",
      body: JSON.stringify({ txId }),
    });
    if (res?.undoneCount > 0) {
      hostApi?.refreshDriveSilently?.();
    }
    return res;
  }

  function bindGlobalUi(apiBridge) {
    hostApi = apiBridge;
    const tBtn = document.getElementById("aiModelReasonerBtn");
    const tPop = document.getElementById("aiThinkingPopover");
    const pBtn = document.getElementById("aiAgentPermBtn");
    const pPop = document.getElementById("aiAgentPermPopover");

    tBtn?.addEventListener("click", (e) => {
      e.stopPropagation();
      toggleThinkingPopover();
    });
    tPop?.addEventListener("click", (e) => {
      const opt = e.target.closest("[data-effort]");
      if (!opt) return;
      const eff = setThinkingEffort(opt.dataset.effort);
      hostApi?.onThinkingEffortChanged?.(eff);
      syncThinkingButtonUi();
      closeAllPopovers();
      const meta = THINKING_EFFORT_OPTIONS[eff];
      hostApi?.setStatus?.(`已切换思考强度：${meta?.title || eff}`);
    });

    pBtn?.addEventListener("click", (e) => {
      e.stopPropagation();
      togglePermissionPopover();
    });
    pPop?.addEventListener("click", (e) => {
      const opt = e.target.closest("[data-perm]");
      if (!opt) return;
      const mode = setPermissionMode(opt.dataset.perm);
      syncPermissionButtonUi();
      closeAllPopovers();
      const meta = getPermissionMeta(mode);
      hostApi?.setStatus?.(`已切换智能体权限：${meta.title}`);
    });

    document.addEventListener("click", (e) => {
      if (
        !e.target.closest("#aiThinkingPopover") &&
        !e.target.closest("#aiModelReasonerBtn") &&
        !e.target.closest("#aiAgentPermPopover") &&
        !e.target.closest("#aiAgentPermBtn")
      ) {
        closeAllPopovers();
      }
    });

    syncThinkingButtonUi();
    syncPermissionButtonUi();
  }

  window.DriveAgentUi = {
    bindGlobalUi,
    getThinkingEffort,
    setThinkingEffort,
    resolveEffectiveThinkingEffort,
    formatThinkingMetaLabel,
    syncThinkingButtonUi,
    getPermissionMode,
    setPermissionMode,
    syncPermissionButtonUi,
    closeAllPopovers,
    renderAgentContextStrip,
    buildAgentEmptyHero,
    renderLiveStatusElement,
    renderLiveReasoningBox,
    renderTimelineElement,
    renderApprovalCard,
    renderAgentReceiptCard,
    executeAgentStream,
    stopActiveRun,
    steerActiveRun,
    undoTransaction,
    getActiveRunId: () => activeRunId,
    isRunning: () => isRunning,
  };
})();
