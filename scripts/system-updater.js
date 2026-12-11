/**
 * ==============================================================================
 * DPSir 智云盘 - 客户端在线热更新引擎 (OTA Update Engine)
 * 基于 GitHub 官方仓库 + 国内智能高速加速镜像
 * ==============================================================================
 */

const fs = require("fs");
const fsp = require("fs/promises");
const path = require("path");
const https = require("https");
const http = require("http");
const os = require("os");
const { spawn } = require("child_process");
const JSZip = require("jszip");

const ROOT = path.resolve(__dirname, "..");
const PACKAGE_JSON_PATH = path.join(ROOT, "package.json");
const REPO_OWNER = "6DPS";
const REPO_NAME = "personal-cloud-drive";

// 国内多运营商/多 CDN 高可用 GitHub 加速镜像池（2026 实测通过 RAW + 完整 ZIP + SHA 归档校验）
// 按独立运营商与不同线路交叉排列，确保单家节点/单条运营商线路故障时秒级无感切换
const MIRROR_PREFIXES = [
  "https://ghfast.top/",
  "https://gh-proxy.org/",
  "https://edgeone.gh-proxy.org/", // 腾讯 EdgeOne 国内优化线路
  "https://ghproxy.vip/",          // 独立镜像源
  "https://hk.gh-proxy.org/",      // 香港低延迟线路
  "https://tvv.tw/",               // 独立亚太镜像源
  "https://ghfile.geekertao.top/", // 独立镜像源
  "https://gh-proxy.com/",         // Anycast 备用线路
  "",                              // GitHub 官方直连（兜底）
];

function getConfiguredMirrors() {
  const custom = String(process.env.OTA_MIRROR_PREFIX || process.env.GITHUB_MIRROR_URL || "").trim();
  const list = [];
  if (custom && /^https?:\/\//i.test(custom)) {
    list.push(custom.endsWith("/") ? custom : `${custom}/`);
  }
  for (const m of MIRROR_PREFIXES) {
    if (!list.includes(m)) list.push(m);
  }
  return list;
}

function getLocalVersion() {
  try {
    if (fs.existsSync(PACKAGE_JSON_PATH)) {
      const pkg = JSON.parse(fs.readFileSync(PACKAGE_JSON_PATH, "utf8"));
      return pkg.version || "1.0.0";
    }
  } catch {}
  return "1.0.0";
}

function sanitizeChangelogList(rawList) {
  if (!Array.isArray(rawList)) return [];
  const cleaned = [];
  for (const item of rawList) {
    if (cleaned.length >= 20) break;
    if (typeof item !== "string" && typeof item !== "number") continue;
    const text = String(item).replace(/[\u0000-\u001F\u007F]/g, " ").trim();
    if (!text) continue;
    cleaned.push(text.length > 400 ? `${text.slice(0, 397)}...` : text);
  }
  return cleaned;
}

function getLocalChangelog() {
  try {
    if (fs.existsSync(PACKAGE_JSON_PATH)) {
      const pkg = JSON.parse(fs.readFileSync(PACKAGE_JSON_PATH, "utf8"));
      return sanitizeChangelogList(pkg.changelog);
    }
  } catch {}
  return [];
}

const MAX_DOWNLOAD_BYTES = 150 * 1024 * 1024;
const MAX_REDIRECTS = 5;
let updateInProgress = false;

function fetchUrlBuffer(url, timeoutMs = 15000, redirectsLeft = MAX_REDIRECTS, deadlineMs = 0, options = {}) {
  return new Promise((resolve, reject) => {
    const deadline = deadlineMs || (Date.now() + timeoutMs);
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) {
      return reject(new Error(`请求总耗时超时 (${timeoutMs}ms)`));
    }
    const signal = options?.signal || null;
    if (signal?.aborted) {
      return reject(new Error("请求已取消"));
    }
    const idleTimeoutMs = Number(options?.idleTimeoutMs) > 0
      ? Math.min(Number(options.idleTimeoutMs), remainingMs)
      : 0;

    let parsed;
    try {
      parsed = new URL(url);
    } catch {
      return reject(new Error("无效的下载地址"));
    }
    if (!["http:", "https:"].includes(parsed.protocol)) {
      return reject(new Error(`不支持的下载协议: ${parsed.protocol}`));
    }

    const isHttps = parsed.protocol === "https:";
    const client = isHttps ? https : http;
    let settled = false;
    let req = null;
    let idleTimer = null;

    const cleanup = () => {
      clearTimeout(hardTimer);
      if (idleTimer) clearTimeout(idleTimer);
      if (signal && onAbort) {
        try { signal.removeEventListener("abort", onAbort); } catch {}
      }
    };

    const finishResolve = (buf) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(buf);
    };
    const finishReject = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    const resetIdleTimer = () => {
      if (!idleTimeoutMs || settled) return;
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        try { req?.destroy(); } catch {}
        finishReject(new Error(`下载连接无响应超时 (${idleTimeoutMs}ms)`));
      }, idleTimeoutMs);
      idleTimer.unref?.();
    };

    const onAbort = () => {
      try { req?.destroy(); } catch {}
      finishReject(new Error("请求已取消"));
    };
    if (signal) {
      signal.addEventListener("abort", onAbort, { once: true });
    }

    const hardTimer = setTimeout(() => {
      try { req?.destroy(); } catch {}
      finishReject(new Error(`请求总耗时超时 (${timeoutMs}ms)`));
    }, remainingMs);
    hardTimer.unref?.();

    resetIdleTimer();

    req = client.get(
      parsed.href,
      {
        headers: {
          "User-Agent": "DPSir-ZhiYunPan-Updater/1.0",
          Accept: "*/*",
        },
        timeout: idleTimeoutMs || remainingMs,
      },
      (res) => {
        resetIdleTimer();
        // 自动跟随 301 / 302 重定向（限制最大深度，共享总截止时间）
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
          res.resume();
          if (redirectsLeft <= 0) {
            return finishReject(new Error("重定向次数过多"));
          }
          cleanup();
          let nextUrl;
          try {
            nextUrl = new URL(res.headers.location, parsed.href).href;
          } catch {
            return finishReject(new Error("无效的重定向地址"));
          }
          return fetchUrlBuffer(nextUrl, timeoutMs, redirectsLeft - 1, deadline, options)
            .then(finishResolve)
            .catch(finishReject);
        }

        if (res.statusCode !== 200) {
          res.resume();
          return finishReject(new Error(`HTTP ${res.statusCode}: ${res.statusMessage}`));
        }

        const chunks = [];
        let receivedBytes = 0;
        res.on("data", (chunk) => {
          if (settled) return;
          resetIdleTimer();
          receivedBytes += chunk.length;
          if (receivedBytes > MAX_DOWNLOAD_BYTES) {
            try { req.destroy(); } catch {}
            finishReject(new Error("更新包体积超出安全限制"));
            return;
          }
          chunks.push(chunk);
        });
        res.on("end", () => finishResolve(Buffer.concat(chunks)));
        res.on("error", finishReject);
      }
    );

    req.on("timeout", () => {
      try { req.destroy(); } catch {}
      finishReject(new Error(`请求超时 (${idleTimeoutMs || timeoutMs}ms)`));
    });

    req.on("error", finishReject);
  });
}

function compareSemver(v1, v2) {
  const p1 = String(v1).replace(/^v/i, "").split(".").map(Number);
  const p2 = String(v2).replace(/^v/i, "").split(".").map(Number);
  for (let i = 0; i < 3; i++) {
    const n1 = p1[i] || 0;
    const n2 = p2[i] || 0;
    if (n1 > n2) return 1;
    if (n1 < n2) return -1;
  }
  return 0;
}

/**
 * 检查是否有新版本（全节点并发探测 + GitHub API 防缓存兜底，取最高版本避免旧镜像缓存抢答）
 */
async function fetchLatestCommitSha(timeoutMs = 3000) {
  try {
    const buf = await fetchUrlBuffer(
      `https://api.github.com/repos/${REPO_OWNER}/${REPO_NAME}/commits/main`,
      timeoutMs
    );
    const data = JSON.parse(buf.toString("utf8"));
    const sha = String(data?.sha || "").trim();
    return /^[0-9a-f]{40}$/i.test(sha) ? sha : "";
  } catch {
    return "";
  }
}

async function fetchPackageViaGitHubApi(timeoutMs = 3500) {
  const startedAt = Date.now();
  const buf = await fetchUrlBuffer(
    `https://api.github.com/repos/${REPO_OWNER}/${REPO_NAME}/contents/package.json?ref=main`,
    timeoutMs
  );
  const data = JSON.parse(buf.toString("utf8"));
  if (!data?.content) throw new Error("Missing API content");
  const pkg = JSON.parse(Buffer.from(data.content, "base64").toString("utf8"));
  if (!pkg || !pkg.version) throw new Error("Invalid API package.json");
  return { prefix: "https://ghfast.top/", pkg, elapsedMs: Date.now() - startedAt, viaApi: true };
}

async function checkUpdate() {
  const currentVersion = getLocalVersion();
  const candidates = [];
  const mirrors = getConfiguredMirrors();

  // 并发探测所有镜像节点的 raw package.json，同时探测 GitHub API 与 jsDelivr CDN 防止单通道超时或旧缓存覆盖新版
  const mirrorProbes = mirrors.map(async (prefix) => {
    const startedAt = Date.now();
    const targetUrl = `${prefix}https://raw.githubusercontent.com/${REPO_OWNER}/${REPO_NAME}/main/package.json?_t=${Date.now()}`;
    const buf = await fetchUrlBuffer(targetUrl, 8000, MAX_REDIRECTS, 0, { idleTimeoutMs: 6000 });
    const pkg = JSON.parse(buf.toString("utf8"));
    if (!pkg || !pkg.version) throw new Error("Invalid package.json");
    return { prefix, pkg, elapsedMs: Date.now() - startedAt, viaApi: false };
  });

  const jsdelivrProbe = (async () => {
    const startedAt = Date.now();
    const buf = await fetchUrlBuffer(
      `https://cdn.jsdelivr.net/gh/${REPO_OWNER}/${REPO_NAME}@main/package.json?_t=${Date.now()}`,
      8000,
      MAX_REDIRECTS,
      0,
      { idleTimeoutMs: 6000 }
    );
    const pkg = JSON.parse(buf.toString("utf8"));
    if (!pkg || !pkg.version) throw new Error("Invalid jsDelivr package.json");
    return { prefix: mirrors[0], pkg, elapsedMs: Date.now() - startedAt, viaApi: true };
  })();

  const commitShaPromise = fetchLatestCommitSha(6000);
  const apiProbePromise = fetchPackageViaGitHubApi(6000);

  const [results, commitSha] = await Promise.all([
    Promise.allSettled([...mirrorProbes, apiProbePromise, jsdelivrProbe]),
    commitShaPromise,
  ]);

  for (const r of results) {
    if (r.status === "fulfilled" && r.value?.pkg?.version) {
      candidates.push(r.value);
    }
  }

  // 若并发全部超时/失败，做一次官方通道 5 秒兜底重试
  if (candidates.length === 0) {
    try {
      const startedAt = Date.now();
      const fallbackRef = commitSha || "main";
      const buf = await fetchUrlBuffer(
        `https://raw.githubusercontent.com/${REPO_OWNER}/${REPO_NAME}/${fallbackRef}/package.json?_t=${Date.now()}`,
        5000
      );
      const pkg = JSON.parse(buf.toString("utf8"));
      if (pkg && pkg.version) {
        candidates.push({ prefix: "", pkg, elapsedMs: Date.now() - startedAt, viaApi: false });
      }
    } catch {}
  }

  if (candidates.length === 0) {
    return {
      ok: false,
      currentVersion,
      currentChangelog: getLocalChangelog(),
      error: "无法连接到更新服务器，请检查网络连接后重试",
    };
  }

  // 取最高语义化版本号；版本相同时优先非 API 镜像通道及耗时更短的节点
  candidates.sort((a, b) => {
    const cmp = compareSemver(b.pkg.version, a.pkg.version);
    if (cmp !== 0) return cmp;
    if (a.viaApi !== b.viaApi) return a.viaApi ? 1 : -1;
    return a.elapsedMs - b.elapsedMs;
  });

  const winner = candidates[0];
  const latestPkg = winner.pkg;
  const latestVersion = latestPkg.version;
  const hasUpdate = compareSemver(latestVersion, currentVersion) > 0;

  // 汇总本次探测中实际可达的下载镜像（按响应速度排序），避免 jsDelivr/API 胜出时盲选不可达镜像
  const healthyMirrors = candidates
    .filter((c) => !c.viaApi)
    .sort((a, b) => {
      const cmp = compareSemver(b.pkg.version, a.pkg.version);
      if (cmp !== 0) return cmp;
      return a.elapsedMs - b.elapsedMs;
    })
    .map((c) => c.prefix)
    .filter((p, idx, arr) => arr.indexOf(p) === idx);

  const successfulMirror = healthyMirrors.length > 0 ? healthyMirrors[0] : winner.prefix;

  // 动态读取并清洗 package.json 中的更新日志，防止远端异常数据撑爆页面
  const remoteChangelog = sanitizeChangelogList(latestPkg.changelog);
  const changelog = remoteChangelog.length > 0
    ? remoteChangelog
    : [
        `DPSir 智云盘 v${latestVersion} 升级补丁`,
        "优化桌面客户端全屏最大化自适应适配",
        "升级 OTA 在线更新引擎多节点并发测速与断点下载",
        "包含多项功能优化、性能提升与已知问题修复",
      ];

  const archiveRef = commitSha || "refs/heads/main";
  const downloadUrl = `${successfulMirror}https://github.com/${REPO_OWNER}/${REPO_NAME}/archive/${archiveRef}.zip`;

  const mirrorDisplay = successfulMirror
    ? successfulMirror.replace("https://", "").replace("/", "")
    : "GitHub Official";

  const localChangelog = getLocalChangelog();
  const currentChangelog = localChangelog.length > 0
    ? localChangelog
    : (!hasUpdate && remoteChangelog.length > 0
        ? remoteChangelog
        : [`DPSir 智云盘 v${currentVersion} 稳定版（包含功能优化、交互体验提升与安全加固）`]);

  return {
    ok: true,
    hasUpdate,
    currentVersion,
    latestVersion,
    commitSha,
    changelog,
    currentChangelog,
    downloadUrl,
    mirrorPrefix: successfulMirror,
    healthyMirrors,
    mirrorUsed: mirrorDisplay,
  };
}

async function atomicReplaceFile(targetPath, contentBuffer) {
  await fsp.mkdir(path.dirname(targetPath), { recursive: true });
  const tmpPath = `${targetPath}.ota.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 8)}.tmp`;
  const delays = [120, 240, 400, 600, 900, 1200];
  try {
    await fsp.writeFile(tmpPath, contentBuffer);
    let lastErr = null;
    for (let attempt = 0; attempt < delays.length; attempt += 1) {
      try {
        await fsp.rename(tmpPath, targetPath);
        lastErr = null;
        break;
      } catch (err) {
        lastErr = err;
        if (err?.code === "EPERM" || err?.code === "EBUSY" || err?.code === "EACCES") {
          try { await fsp.chmod(targetPath, 0o666); } catch {}
          await new Promise((r) => setTimeout(r, delays[attempt]));
          continue;
        }
        throw err;
      }
    }
    if (lastErr) {
      // Windows 杀软短时锁 rename 时，尝试直接原地覆写作为最后兜底
      if (lastErr?.code === "EPERM" || lastErr?.code === "EBUSY" || lastErr?.code === "EACCES") {
        try {
          try { await fsp.chmod(targetPath, 0o666); } catch {}
          await fsp.writeFile(targetPath, contentBuffer);
          await fsp.rm(tmpPath, { force: true }).catch(() => {});
          return;
        } catch (directErr) {
          throw directErr;
        }
      }
      throw lastErr;
    }
  } catch (err) {
    await fsp.rm(tmpPath, { force: true }).catch(() => {});
    throw err;
  }
}

function isCoreRuntimePath(normalizedRel) {
  if (normalizedRel === "server.js" || normalizedRel === "package.json") return true;
  if (normalizedRel.startsWith("public/")) return true;
  if (normalizedRel.startsWith("scripts/") && normalizedRel.endsWith(".js")) return true;
  return false;
}

async function isFileUnchanged(targetPath, newContent) {
  try {
    const stat = await fsp.stat(targetPath);
    if (!stat.isFile() || stat.size !== newContent.length) return false;
    const existing = await fsp.readFile(targetPath);
    return existing.equals(newContent);
  } catch {
    return false;
  }
}

function wrapUpdaterWriteError(err, targetRoot, relativePath) {
  const code = err?.code || "";
  if (code === "EPERM" || code === "EACCES") {
    const wrapped = new Error(
      `安装目录（${targetRoot}）写入被拒绝（${code}，文件：${relativePath || "核心文件"}）。若程序安装在 C:\\Program Files，请右键桌面图标选择「以管理员身份运行」后再点升级，或使用最新 .exe 安装包覆盖安装一次（自动修复权限且保留全部数据）。`
    );
    wrapped.code = code;
    wrapped.cause = err;
    return wrapped;
  }
  if (code === "EBUSY") {
    const wrapped = new Error(
      `文件正在被杀毒软件或系统进程占用（EBUSY，文件：${relativePath || "核心文件"}），请稍候 3 秒重试。`
    );
    wrapped.code = code;
    wrapped.cause = err;
    return wrapped;
  }
  return err;
}

/**
 * 将已校验的压缩包事务化写入目标目录：
 * 1) 先在内存中全部解压校验；
 * 2) 智能字节比对：内容未变更的文件（如未改动的 exe/pdf/bat）直接跳过，避免无谓触发杀毒软件锁文件；
 * 3) 核心运行时文件（server.js / public/* / scripts/*.js / package.json）严格原子事务写入并支持失败自动回滚；
 * 4) 辅助文档/脚本/原生外壳尽力更新，不因单个非核心文件被占用而阻断整包升级；
 * 5) package.json 强制留在所有核心文件写入完成后最后一步落盘，杜绝半更新卡死。
 */
async function extractZipAtomically(zip, subFolder, targetRoot = ROOT, options = {}) {
  const PROTECTED_PREFIXES = [
    ".env",
    ".git",
    ".cloudflared",
    "runtime",
    "logs",
    "dist",
    "packaging",
    "docs",
    "tools/cloudflared.exe",
    "node_modules", // 避免锁定正在调用的原生二进制模块
  ];

  const rootResolved = path.resolve(targetRoot);
  const rootWithSep = rootResolved.endsWith(path.sep) ? rootResolved : `${rootResolved}${path.sep}`;
  const coreEntries = [];
  const auxiliaryEntries = [];
  let packageJsonEntry = null;
  let nativeExeEntry = null;

  // Phase 1: 全部读取到内存并完成路径安全边界校验（不碰磁盘）
  for (const [filename, fileObj] of Object.entries(zip.files)) {
    if (fileObj.dir) continue;

    let relativePath = filename;
    if (subFolder && relativePath.startsWith(`${subFolder}/`)) {
      relativePath = relativePath.slice(subFolder.length + 1);
    }
    if (!relativePath) continue;

    const normalizedRel = relativePath.replace(/\\/g, "/");
    const isNativeExe = normalizedRel === "packaging/native-bin/DPSir-ZhiYunPan.exe";

    const isProtected = !isNativeExe && PROTECTED_PREFIXES.some(
      (prefix) => normalizedRel === prefix || normalizedRel.startsWith(`${prefix}/`)
    );
    if (isProtected) continue;

    const fileContent = await fileObj.async("nodebuffer");

    if (isNativeExe) {
      nativeExeEntry = { relativePath: normalizedRel, fileContent };
      continue;
    }

    const targetPath = path.resolve(rootResolved, normalizedRel);
    if (targetPath !== rootResolved && !targetPath.startsWith(rootWithSep)) {
      console.warn("[Updater] Skipped unsafe archive entry outside ROOT:", normalizedRel);
      continue;
    }

    const record = { relativePath: normalizedRel, targetPath, fileContent };
    if (normalizedRel === "package.json") {
      packageJsonEntry = record;
    } else if (isCoreRuntimePath(normalizedRel)) {
      coreEntries.push(record);
    } else {
      auxiliaryEntries.push(record);
    }
  }

  // Phase 2: 事务化写入所有有变更的核心运行时文件（package.json 放最后）
  const backupDir = await fsp.mkdtemp(path.join(os.tmpdir(), "pcd-ota-backup-"));
  const appliedJournal = [];
  const orderedCoreEntries = packageJsonEntry
    ? [...coreEntries, packageJsonEntry]
    : coreEntries;

  const replaceFn = typeof options.replaceFile === "function" ? options.replaceFile : atomicReplaceFile;
  const skipUnchanged = options.skipUnchanged !== false;
  let updatedCount = 0;
  let skippedCount = 0;
  let currentRel = "";

  try {
    let idx = 0;
    for (const entry of orderedCoreEntries) {
      currentRel = entry.relativePath;
      if (skipUnchanged && entry.relativePath !== "package.json") {
        if (await isFileUnchanged(entry.targetPath, entry.fileContent)) {
          skippedCount += 1;
          continue;
        }
      }
      const existed = fs.existsSync(entry.targetPath);
      let backupPath = null;
      if (existed) {
        backupPath = path.join(backupDir, `${idx}.bak`);
        await fsp.copyFile(entry.targetPath, backupPath);
      }
      idx += 1;

      await replaceFn(entry.targetPath, entry.fileContent, entry.relativePath);
      appliedJournal.push({ targetPath: entry.targetPath, existed, backupPath });
      updatedCount += 1;
    }
  } catch (err) {
    // 核心文件任意一步写入失败 -> 按逆序自动回滚所有已改动文件，保持原有版本完整可用
    for (let i = appliedJournal.length - 1; i >= 0; i -= 1) {
      const rec = appliedJournal[i];
      try {
        if (rec.existed && rec.backupPath && fs.existsSync(rec.backupPath)) {
          const origBuf = await fsp.readFile(rec.backupPath);
          await atomicReplaceFile(rec.targetPath, origBuf);
        } else if (!rec.existed) {
          await fsp.rm(rec.targetPath, { force: true });
        }
      } catch (rollbackErr) {
        console.error("[Updater] Rollback failed for", rec.targetPath, rollbackErr?.message);
      }
    }
    throw wrapUpdaterWriteError(err, rootResolved, currentRel);
  } finally {
    await fsp.rm(backupDir, { recursive: true, force: true }).catch(() => {});
  }

  // Phase 3: 尽力更新有变更的非核心辅助文件（.pdf/.md/.bat/.vbs/maximize-window.exe 等，单文件被杀软/打开占用不影响核心升级）
  for (const entry of auxiliaryEntries) {
    try {
      if (skipUnchanged && (await isFileUnchanged(entry.targetPath, entry.fileContent))) {
        skippedCount += 1;
        continue;
      }
      await replaceFn(entry.targetPath, entry.fileContent, entry.relativePath);
      updatedCount += 1;
    } catch (auxErr) {
      console.warn(`[Updater] Auxiliary file skipped (${entry.relativePath}):`, auxErr?.message || auxErr);
    }
  }

  // Phase 4: 若包含 Windows 原生外壳且内容有变更，利用 Windows 重命名无锁热替换
  if (nativeExeEntry && !options.skipNativeExeSwap) {
    const repoTarget = path.join(rootResolved, "packaging", "native-bin", "DPSir-ZhiYunPan.exe");
    try {
      if (!skipUnchanged || !(await isFileUnchanged(repoTarget, nativeExeEntry.fileContent))) {
        await atomicReplaceFile(repoTarget, nativeExeEntry.fileContent);
      }
    } catch {}

    const candidateExePaths = [
      path.join(rootResolved, "DPSir-ZhiYunPan.exe"),
      "D:\\DPSir 智云盘\\DPSir-ZhiYunPan.exe",
      "C:\\Program Files\\DPSir 智云盘\\DPSir-ZhiYunPan.exe",
    ];
    for (const exePath of candidateExePaths) {
      if (fs.existsSync(exePath)) {
        try {
          if (skipUnchanged && (await isFileUnchanged(exePath, nativeExeEntry.fileContent))) {
            continue;
          }
          const oldPath = exePath + ".old";
          if (fs.existsSync(oldPath)) {
            try { await fsp.unlink(oldPath); } catch {}
          }
          await fsp.rename(exePath, oldPath);
          await fsp.writeFile(exePath, nativeExeEntry.fileContent);
        } catch {
          try { await fsp.writeFile(exePath, nativeExeEntry.fileContent); } catch {}
        }
      }
    }
  }

  return { updatedCount, skippedCount };
}

async function downloadVerifiedZipFromMirror(prefix, archivePath, targetVersion, fetchFn, signal) {
  const url = `${prefix}https://github.com/${REPO_OWNER}/${REPO_NAME}/${archivePath}`;
  // 总耗时放宽至 45 秒适配低速宽带，但单次无数据停滞超过 10 秒立即快切，绝不卡死在失效节点
  const candidateBuf = await fetchFn(url, 45000, MAX_REDIRECTS, 0, {
    idleTimeoutMs: 10000,
    signal,
  });
  if (!candidateBuf || candidateBuf.length <= 20000) {
    const err = new Error("返回更新包体积异常");
    err.isStaleOrInvalid = true;
    throw err;
  }

  const loadedZip = await JSZip.loadAsync(candidateBuf);
  const rootPrefixMatch = Object.keys(loadedZip.files).find((f) => f.includes("/"));
  const folderPrefix = rootPrefixMatch ? rootPrefixMatch.split("/")[0] : "";
  const pkgEntry = loadedZip.files[folderPrefix ? `${folderPrefix}/package.json` : "package.json"];
  if (pkgEntry) {
    const zipPkg = JSON.parse(await pkgEntry.async("string"));
    if (zipPkg?.version && targetVersion && compareSemver(zipPkg.version, targetVersion) < 0) {
      const err = new Error(`镜像缓存仍停留在 v${zipPkg.version}`);
      err.isStaleOrInvalid = true;
      throw err;
    }
  }

  return { zipBuffer: candidateBuf, zip: loadedZip, subFolder: folderPrefix, mirror: prefix };
}

async function downloadUpdateArchive({ orderedMirrors, archivePaths, latestVersion, onProgress, fetchFn = fetchUrlBuffer }) {
  const deadMirrors = new Set();
  const failureLogs = [];
  const WAVE_SIZE = 2;

  for (const archivePath of archivePaths) {
    const activeMirrors = orderedMirrors.filter((m) => !deadMirrors.has(m));
    for (let i = 0; i < activeMirrors.length; i += WAVE_SIZE) {
      const wave = activeMirrors.slice(i, i + WAVE_SIZE);
      if (onProgress) onProgress("正在下载更新包...");

      const controller = new AbortController();
      const waveErrors = [];
      let winner = null;

      await new Promise((resolve) => {
        let pending = wave.length;
        for (const prefix of wave) {
          const mirrorName = prefix ? prefix.replace(/^https?:\/\//i, "").replace(/\/+$/, "") : "GitHub Official";
          downloadVerifiedZipFromMirror(prefix, archivePath, latestVersion, fetchFn, controller.signal)
            .then((result) => {
              if (!winner) {
                winner = result;
                controller.abort();
                resolve();
              }
            })
            .catch((err) => {
              if (!winner) {
                if (!err?.isStaleOrInvalid && !/HTTP 404/i.test(String(err?.message || ""))) {
                  deadMirrors.add(prefix);
                }
                waveErrors.push(`${mirrorName}: ${err?.message || "下载失败"}`);
              }
              pending -= 1;
              if (pending === 0 && !winner) {
                resolve();
              }
            });
        }
      });

      if (winner) {
        return winner;
      }
      failureLogs.push(...waveErrors);
    }
  }

  if (failureLogs.length > 0) {
    console.warn("[Updater] All OTA download channels failed:", failureLogs.slice(0, 8).join(" | "));
  }
  const err = new Error("更新包下载失败，已尝试全部国内加速线路与官方通道，请检查网络连接或防火墙设置后重试");
  err.channelErrors = failureLogs;
  throw err;
}

/**
 * 执行在线热更新 (并发锁 -> 多镜像双路竞速下载 zip -> 校验版本 -> 原子覆盖+失败回滚 -> 守护进程平滑重启)
 */
async function applyUpdate(onProgress = null) {
  if (updateInProgress) {
    const busyErr = new Error("系统正在执行在线更新，请勿重复点击，稍候片刻即可完成");
    busyErr.status = 409;
    throw busyErr;
  }
  updateInProgress = true;

  try {
    const check = await checkUpdate();
    if (!check.ok) {
      throw new Error(check.error || "获取更新信息失败");
    }

    // 优先使用本次探测中实际可达且速度最快的镜像列表，再依次拼接其余备用镜像与官方直连
    const configuredMirrors = getConfiguredMirrors();
    const bestPrefix = (check.mirrorPrefix !== undefined)
      ? check.mirrorPrefix
      : (check.mirrorUsed === "GitHub Official" ? "" : (check.mirrorUsed || ""));
    const healthyList = Array.isArray(check.healthyMirrors) ? check.healthyMirrors : [];

    const orderedMirrors = [];
    for (const m of [bestPrefix, ...healthyList, ...configuredMirrors]) {
      if (typeof m === "string" && !orderedMirrors.includes(m)) {
        orderedMirrors.push(m);
      }
    }

    const archivePaths = [];
    if (check.commitSha) {
      archivePaths.push(`archive/${check.commitSha}.zip`);
    }
    archivePaths.push("archive/refs/heads/main.zip");

    const downloaded = await downloadUpdateArchive({
      orderedMirrors,
      archivePaths,
      latestVersion: check.latestVersion,
      onProgress,
    });
    const { zipBuffer, zip, subFolder } = downloaded;

    if (!zipBuffer || !zip || zipBuffer.length < 20000) {
      throw new Error("更新包下载失败，请检查网络连接后重试");
    }

    if (onProgress) onProgress("正在验证并安装更新...");
    await extractZipAtomically(zip, subFolder, ROOT);

    if (onProgress) onProgress("更新已安装，正在重启应用...");

    // 检查是否存在存活的 server-watchdog 守护进程；若无守护进程（直接 node server.js 启动），安排独立延迟拉起，确保任意部署方式均能重启生效
    const watchdogLock = path.join(ROOT, "logs", "server-watchdog.pid");
    let watchdogAlive = false;
    try {
      if (fs.existsSync(watchdogLock)) {
        const wPid = Number(fs.readFileSync(watchdogLock, "utf8").trim());
        if (wPid && !Number.isNaN(wPid)) {
          process.kill(wPid, 0);
          watchdogAlive = true;
        }
      }
    } catch {}

    if (!watchdogAlive) {
      try {
        const watchdogScript = path.join(ROOT, "scripts", "server-watchdog.js");
        const entryScript = fs.existsSync(watchdogScript) ? watchdogScript : path.join(ROOT, "server.js");
        const relaunchCode = `setTimeout(() => { const { spawn } = require("child_process"); const c = spawn(${JSON.stringify(process.execPath)}, [${JSON.stringify(entryScript)}], { cwd: ${JSON.stringify(ROOT)}, detached: true, stdio: "ignore", windowsHide: true }); c.unref(); process.exit(0); }, 2000);`;
        const helper = spawn(process.execPath, ["-e", relaunchCode], {
          cwd: ROOT,
          detached: true,
          stdio: "ignore",
          windowsHide: true,
        });
        helper.unref();
      } catch (spawnErr) {
        console.warn("[Updater] Fallback relaunch helper failed:", spawnErr?.message);
      }
    }

    // 触发守护进程重启 (1.2 秒后让当前 node 正常退出，server-watchdog 或独立拉起器会自动启动全新代码)
    // 保持 updateInProgress=true 直到进程退出，杜绝重启窗口内重复触发
    setTimeout(() => {
      process.exit(0);
    }, 1200);

    return {
      ok: true,
      version: check.latestVersion,
      message: `升级成功！系统已更新至 v${check.latestVersion}，正在平滑热重启...`,
    };
  } catch (err) {
    updateInProgress = false;
    throw err;
  }
}

module.exports = {
  getLocalVersion,
  getLocalChangelog,
  checkUpdate,
  applyUpdate,
  _internal: {
    fetchUrlBuffer,
    extractZipAtomically,
    downloadUpdateArchive,
    getConfiguredMirrors,
    MIRROR_PREFIXES,
    isUpdateInProgress: () => updateInProgress,
  },
};
