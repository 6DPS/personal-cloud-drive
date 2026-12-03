/**
 * ==============================================================================
 * DPSir 智云盘 - Cloudflare 公网隧道生命周期协同与自愈守护管理器
 *
 * 核心保障：
 * 1. 自动剥离系统代理环境变量（HTTP_PROXY / HTTPS_PROXY / ALL_PROXY），
 *    在系统代理 VPN 模式下确保隧道始终直连 Cloudflare 边缘节点；
 * 2. 自动轮转截断超限日志（> 1 MB），防止长时间运行造成磁盘膨胀；
 * 3. 自动校验并修正本地 .cloudflared/config.yml 凭据路径为本目录自包含路径；
 * 4. 内置 45 秒周期隧道健康巡检（检测 127.0.0.1:20241/ready），在切网、
 *    开关 VPN 或进程异常退出后自动重启自愈（支持 auto / http2 协议交替重试）。
 * ==============================================================================
 */

const fs = require("fs");
const http = require("http");
const path = require("path");
const { spawn, execSync } = require("child_process");

const ROOT = path.resolve(__dirname, "..");
const METRICS_HOST = "127.0.0.1";
const METRICS_PORT = Number(process.env.CLOUDFLARED_METRICS_PORT || 20241);
const MAX_LOG_BYTES = 1024 * 1024; // 1 MB
const WATCHDOG_INTERVAL_MS = 45 * 1000;
const UNHEALTHY_RESTART_THRESHOLD = 3;

let tunnelChild = null;
let watchdogTimer = null;
let consecutiveFailures = 0;
let currentProtocol = "auto";
let lastHealthyAt = 0;
let lastRestartAt = 0;
let managedStopped = false;

function findCloudflaredExe() {
  const candidates = [
    path.join(ROOT, "tools", "cloudflared.exe"),
    path.join(process.env.USERPROFILE || "", ".cloudflared", "cloudflared.exe"),
    "C:\\Program Files\\cloudflared\\cloudflared.exe",
    "C:\\Program Files (x86)\\cloudflared\\cloudflared.exe",
  ];
  for (const c of candidates) {
    if (c && fs.existsSync(c)) return c;
  }
  return null;
}

function findConfigFile() {
  const candidates = [
    path.join(ROOT, ".cloudflared", "config.yml"),
    path.join(ROOT, ".cloudflared", "config.yaml"),
    path.join(process.env.USERPROFILE || "", ".cloudflared", "config.yml"),
    path.join(process.env.USERPROFILE || "", ".cloudflared", "config.yaml"),
  ];
  for (const c of candidates) {
    if (c && fs.existsSync(c)) return c;
  }
  return null;
}

/**
 * 若 config.yml 同目录下存在对应的 <tunnel-id>.json 凭据文件，
 * 自动校正 credentials-file 为本地自包含路径，避免跨目录依赖失效。
 */
function ensureSelfContainedConfig(cfgPath) {
  try {
    const raw = fs.readFileSync(cfgPath, "utf8");
    const tunnelMatch = raw.match(/^\s*tunnel\s*:\s*([0-9a-fA-F-]{36})\s*$/m);
    if (!tunnelMatch) return;
    const localCred = path.join(path.dirname(cfgPath), `${tunnelMatch[1]}.json`);
    if (!fs.existsSync(localCred)) return;
    const credMatch = raw.match(/^\s*credentials-file\s*:\s*(.+)\s*$/m);
    if (!credMatch) return;
    const existingCred = credMatch[1].trim().replace(/^["']|["']$/g, "");
    if (path.resolve(existingCred).toLowerCase() !== path.resolve(localCred).toLowerCase()) {
      const updated = raw.replace(/^\s*credentials-file\s*:\s*.+$/m, `credentials-file: ${localCred}`);
      fs.writeFileSync(cfgPath, updated, "utf8");
    }
  } catch {}
}

function trimOversizedLog(filePath) {
  try {
    if (fs.existsSync(filePath) && fs.statSync(filePath).size > MAX_LOG_BYTES) {
      fs.writeFileSync(filePath, `[${new Date().toISOString()}] [tunnel-manager] log rotated (>1MB)\n`, "utf8");
    }
  } catch {}
}

function buildCleanTunnelEnv() {
  const env = { ...process.env };
  // 剥离系统代理变量，确保系统代理 VPN 模式下 cloudflared 始终直连不绕路
  for (const k of [
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "ALL_PROXY",
    "http_proxy",
    "https_proxy",
    "all_proxy",
  ]) {
    delete env[k];
  }
  env.NO_PROXY = "*";
  env.no_proxy = "*";
  return env;
}

function resolveConfiguredProtocol(overrideProto) {
  const raw = String(overrideProto || process.env.CLOUDFLARED_PROTOCOL || "auto").trim().toLowerCase();
  if (raw === "http2" || raw === "quic" || raw === "auto") return raw;
  return "auto";
}

function isTunnelRunning() {
  if (process.platform !== "win32") return false;
  try {
    const out = execSync('tasklist /FI "IMAGENAME eq cloudflared.exe" /NH', { encoding: "utf8" });
    return out.toLowerCase().includes("cloudflared.exe");
  } catch {
    return false;
  }
}

function checkTunnelReady(timeoutMs = 3000) {
  return new Promise((resolve) => {
    const req = http.get(
      {
        host: METRICS_HOST,
        port: METRICS_PORT,
        path: "/ready",
        timeout: timeoutMs,
      },
      (res) => {
        let body = "";
        res.on("data", (chunk) => { body += chunk; });
        res.on("end", () => {
          resolve({
            ready: res.statusCode >= 200 && res.statusCode < 300,
            statusCode: res.statusCode,
            body: body.slice(0, 200),
          });
        });
      }
    );
    req.on("timeout", () => {
      req.destroy();
      resolve({ ready: false, statusCode: 0, body: "timeout" });
    });
    req.on("error", (err) => {
      resolve({ ready: false, statusCode: 0, body: err.message });
    });
  });
}

function spawnTunnelProcess(cfExe, cfgPath, protocol) {
  const logDir = path.join(ROOT, "logs");
  if (!fs.existsSync(logDir)) fs.mkdirSync(logDir, { recursive: true });

  const outLog = path.join(logDir, "cloudflared.out.log");
  const errLog = path.join(logDir, "cloudflared.err.log");
  trimOversizedLog(outLog);
  trimOversizedLog(errLog);

  const outStream = fs.openSync(outLog, "a");
  const errStream = fs.openSync(errLog, "a");

  const args = [
    "tunnel",
    "--no-autoupdate",
    "--edge-ip-version",
    "4",
    "--metrics",
    `${METRICS_HOST}:${METRICS_PORT}`,
    "--config",
    cfgPath,
  ];
  if (protocol === "http2" || protocol === "quic") {
    args.push("--protocol", protocol);
  }
  args.push("run");

  currentProtocol = protocol;
  lastRestartAt = Date.now();

  tunnelChild = spawn(cfExe, args, {
    cwd: ROOT,
    env: buildCleanTunnelEnv(),
    detached: true,
    stdio: ["ignore", outStream, errStream],
    windowsHide: true,
  });

  try { fs.closeSync(outStream); } catch {}
  try { fs.closeSync(errStream); } catch {}

  tunnelChild.unref();
  return tunnelChild.pid;
}

function startTunnelWatchdog() {
  if (watchdogTimer || process.platform !== "win32") return;
  watchdogTimer = setInterval(async () => {
    if (managedStopped) return;
    const cfExe = findCloudflaredExe();
    const cfgPath = findConfigFile();
    if (!cfExe || !cfgPath) return;

    const running = isTunnelRunning();
    if (!running) {
      consecutiveFailures = 0;
      try {
        ensureSelfContainedConfig(cfgPath);
        spawnTunnelProcess(cfExe, cfgPath, resolveConfiguredProtocol());
      } catch {}
      return;
    }

    const probe = await checkTunnelReady(3000);
    if (probe.ready) {
      consecutiveFailures = 0;
      lastHealthyAt = Date.now();
      return;
    }

    consecutiveFailures += 1;
    if (consecutiveFailures >= UNHEALTHY_RESTART_THRESHOLD) {
      consecutiveFailures = 0;
      const pinned = String(process.env.CLOUDFLARED_PROTOCOL || "").trim().toLowerCase();
      const nextProto =
        pinned === "http2" || pinned === "quic"
          ? pinned
          : currentProtocol === "http2"
            ? "auto"
            : "http2";
      try {
        killTunnelProcessesOnly();
        setTimeout(() => {
          if (managedStopped) return;
          try {
            ensureSelfContainedConfig(cfgPath);
            spawnTunnelProcess(cfExe, cfgPath, nextProto);
          } catch {}
        }, 1200);
      } catch {}
    }
  }, WATCHDOG_INTERVAL_MS);
  if (typeof watchdogTimer.unref === "function") {
    watchdogTimer.unref();
  }
}

function stopTunnelWatchdog() {
  if (watchdogTimer) {
    clearInterval(watchdogTimer);
    watchdogTimer = null;
  }
}

function killTunnelProcessesOnly() {
  if (process.platform !== "win32") return;
  try {
    execSync("taskkill /F /IM cloudflared.exe /T", { stdio: "ignore" });
  } catch {}
}

function startTunnel() {
  if (process.platform !== "win32") return { ok: false, reason: "unsupported_platform" };
  managedStopped = false;

  const cfExe = findCloudflaredExe();
  const cfgPath = findConfigFile();

  if (!cfExe || !cfgPath) {
    return { ok: false, reason: "tunnel_not_configured" };
  }

  ensureSelfContainedConfig(cfgPath);
  startTunnelWatchdog();

  if (isTunnelRunning()) {
    return { ok: true, alreadyRunning: true, protocol: currentProtocol };
  }

  try {
    const protocol = resolveConfiguredProtocol();
    const pid = spawnTunnelProcess(cfExe, cfgPath, protocol);
    return { ok: true, pid, protocol };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

function stopTunnel() {
  managedStopped = true;
  stopTunnelWatchdog();
  killTunnelProcessesOnly();
}

async function getTunnelStatus() {
  const configured = Boolean(findCloudflaredExe() && findConfigFile());
  const running = configured ? isTunnelRunning() : false;
  const probe = running ? await checkTunnelReady(2000) : { ready: false, statusCode: 0 };
  return {
    configured,
    running,
    ready: Boolean(probe.ready),
    protocol: currentProtocol,
    lastHealthyAt,
    lastRestartAt,
    consecutiveFailures,
  };
}

module.exports = {
  findCloudflaredExe,
  findConfigFile,
  ensureSelfContainedConfig,
  buildCleanTunnelEnv,
  isTunnelRunning,
  checkTunnelReady,
  getTunnelStatus,
  startTunnel,
  stopTunnel,
  startTunnelWatchdog,
  stopTunnelWatchdog,
};
