const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawn } = require("child_process");

const REPO_ROOT = path.resolve(__dirname, "..");
const SERVER_ENTRY = path.join(REPO_ROOT, "server.js");
const ADMIN_PASSWORD = "TestSecAdminPass!2026";

let baseUrl = "";

async function waitForServer(url, timeoutMs = 20000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    try {
      const res = await fetch(`${url}/api/me`);
      if (res.ok) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`Isolated test server at ${url} did not become ready in ${timeoutMs}ms`);
}

async function apiRequest(endpoint, { method = "GET", token = null, body = null } = {}) {
  const headers = {};
  if (token) headers["Authorization"] = `Bearer ${token}`;
  if (body) headers["Content-Type"] = "application/json";

  const res = await fetch(`${baseUrl}${endpoint}`, {
    method,
    headers,
    body: body ? JSON.stringify(body) : undefined,
  });

  const contentType = res.headers.get("content-type") || "";
  let data;
  if (contentType.includes("application/json")) {
    data = await res.json();
  } else {
    data = await res.text();
  }

  return { status: res.status, headers: res.headers, data };
}

async function run() {
  console.log("=== 开始账号修改密码与专属安全恢复密钥完整性测试 (独立沙箱环境) ===");

  const tempStorageRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pcd-pwd-sec-"));
  const port = 19500 + Math.floor(Math.random() * 1500);
  baseUrl = `http://127.0.0.1:${port}`;

  const serverProc = spawn(process.execPath, [SERVER_ENTRY], {
    cwd: REPO_ROOT,
    env: {
      ...process.env,
      PORT: String(port),
      HOST: "127.0.0.1",
      STORAGE_BASE_ROOT: tempStorageRoot,
      CLOUD_DRIVE_USER: "admin",
      CLOUD_DRIVE_PASSWORD: ADMIN_PASSWORD,
      DISABLE_CLOUDFLARE_TUNNEL: "1",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });

  let testUsername = null;
  let adminToken = null;
  try {
    await waitForServer(baseUrl);

    // 1. 管理员登录
    console.log("\n[Test 1] 管理员登录与专属恢复密钥检查...");
    {
      const loginRes = await apiRequest("/api/login", {
        method: "POST",
        body: { username: "admin", password: ADMIN_PASSWORD },
      });
      assert.strictEqual(loginRes.status, 200, "管理员登录应成功");
      adminToken = loginRes.data.token;

      const meRes = await apiRequest("/api/me", { token: adminToken });
      assert.strictEqual(meRes.status, 200);
      assert.ok(meRes.data.user.maskedRecoveryKey, "应该返回脱敏的恢复密钥");
      console.log(`  ✓ 管理员脱敏密钥: ${meRes.data.user.maskedRecoveryKey}`);

      const keyRes = await apiRequest("/api/user/recovery-key", { token: adminToken });
      assert.strictEqual(keyRes.status, 200);
      assert.ok(keyRes.data.recoveryKey.startsWith("DPSIR-RCV-"), "恢复密钥格式应为 DPSIR-RCV-XXXX-XXXX");
      console.log(`  ✓ 管理员专属安全恢复密钥获取成功: ${keyRes.data.recoveryKey}`);
    }

    // 2. 创建普通测试用户并获取注册时返回的专属恢复密钥
    console.log("\n[Test 2] 生成邀请码并注册独立测试账号...");
    testUsername = `test_pwd_${Math.floor(1000 + Math.random() * 9000)}`;
    const initialPassword = "Initial_Pass_123456";
    let subToken;
    let subRecoveryKey;
    {
      const keyGenRes = await apiRequest("/api/registration-keys", {
        method: "POST",
        token: adminToken,
        body: { quotaGb: 5 },
      });
      assert.strictEqual(keyGenRes.status, 200);
      const regKey = keyGenRes.data.key;

      const regRes = await apiRequest("/api/register", {
        method: "POST",
        body: {
          username: testUsername,
          password: initialPassword,
          registrationKey: regKey,
        },
      });
      assert.strictEqual(regRes.status, 200, "子账号注册应成功");
      subToken = regRes.data.token;
      subRecoveryKey = regRes.data.recoveryKey;
      assert.ok(subRecoveryKey && subRecoveryKey.startsWith("DPSIR-RCV-"), "注册成功应返回专属安全恢复密钥");
      console.log(`  ✓ 测试账号 ${testUsername} 注册成功，专属恢复密钥: ${subRecoveryKey}`);
    }

    // 3. 测试场景一：记得原密码自主修改密码 (POST /api/user/change-password)
    console.log("\n[Test 3] 验证场景一：记得原密码自主修改登录密码...");
    const newPassword1 = "New_Pass_One_123456";
    {
      // 3.1 输错原密码应被拦截
      const wrongRes = await apiRequest("/api/user/change-password", {
        method: "POST",
        token: subToken,
        body: { oldPassword: "WrongPassword!", newPassword: newPassword1 },
      });
      assert.strictEqual(wrongRes.status, 401, "原密码错误必须返回 401");
      console.log("  ✓ 错误原密码被正确拒绝 (401)");

      // 3.2 输对原密码应成功修改
      const oldSubToken = subToken;
      const correctRes = await apiRequest("/api/user/change-password", {
        method: "POST",
        token: oldSubToken,
        body: { oldPassword: initialPassword, newPassword: newPassword1 },
      });
      assert.strictEqual(correctRes.status, 200, "原密码正确修改应成功");
      console.log("  ✓ 原密码正确，修改密码成功 (200)");

      // 3.3 验证旧 token 已因 tokenVersion 自增而失效
      const oldTokenCheck = await apiRequest("/api/me", { token: oldSubToken });
      assert.strictEqual(oldTokenCheck.data?.authenticated, false, "旧 session token 必须立即失效");
      const protectedCheck = await apiRequest("/api/user/recovery-key", { token: oldSubToken });
      assert.strictEqual(protectedCheck.status, 401, "旧 session token 访问受保护接口必须被拦截 (401)");
      console.log("  ✓ 凭据变更即刻生效：旧登录会话 token 瞬间作废 (401 拦截)");

      // 3.4 验证旧密码登录被拒绝 (401)
      const oldLoginCheck = await apiRequest("/api/login", {
        method: "POST",
        body: { username: testUsername, password: initialPassword },
      });
      assert.strictEqual(oldLoginCheck.status, 401, "旧密码登录必须被拒绝 (401)");
      console.log("  ✓ 旧密码即刻失效，登录被拦截 (401)");

      // 3.5 验证使用新密码可以成功登录
      const reloginRes = await apiRequest("/api/login", {
        method: "POST",
        body: { username: testUsername, password: newPassword1 },
      });
      assert.strictEqual(reloginRes.status, 200, "新密码登录成功");
      subToken = reloginRes.data.token;
      console.log("  ✓ 使用新修改的密码重新登录成功");
    }

    // 4. 测试关键安全隔离：普通用户绝不能用管理员密码重置自己的密码（防越权/防泄露）
    console.log("\n[Test 4] 核心安全校验：普通用户严禁用管理员密码重置密码...");
    {
      const attackRes = await apiRequest("/api/password-reset", {
        method: "POST",
        body: {
          username: testUsername,
          recoveryKey: ADMIN_PASSWORD,
          newPassword: "Attacker_Password_123",
        },
      });
      assert.strictEqual(attackRes.status, 401, "普通用户试图使用管理员密码重置必须被严厉拒绝 (401)");
      console.log("  ✓ 越权拦截生效：普通用户无法使用管理员密码，彻底杜绝泄露与提权风险");
    }

    // 5. 测试场景二：忘记原密码，凭专属恢复密钥找回重置 (POST /api/password-reset)
    console.log("\n[Test 5] 验证场景二：忘记原密码，凭用户专属恢复密钥找回重置...");
    const newPassword2 = "Recovered_Pass_Two_123456";
    {
      const wrongKeyRes = await apiRequest("/api/password-reset", {
        method: "POST",
        body: {
          username: testUsername,
          recoveryKey: "DPSIR-RCV-9999-9999",
          newPassword: newPassword2,
        },
      });
      assert.strictEqual(wrongKeyRes.status, 401, "错误专属恢复密钥必须被拒绝 (401)");
      console.log("  ✓ 错误恢复密钥被正确拒绝 (401)");

      const correctResetRes = await apiRequest("/api/password-reset", {
        method: "POST",
        body: {
          username: testUsername,
          recoveryKey: subRecoveryKey,
          newPassword: newPassword2,
        },
      });
      assert.strictEqual(correctResetRes.status, 200, "凭专属恢复密钥重设密码成功");
      console.log("  ✓ 凭专属恢复密钥重设密码成功 (200)");

      const relogin2 = await apiRequest("/api/login", {
        method: "POST",
        body: { username: testUsername, password: newPassword2 },
      });
      assert.strictEqual(relogin2.status, 200);
      subToken = relogin2.data.token;
      console.log("  ✓ 凭重设后的密码再次登录成功");
    }

    // 6. 验证「重新生成恢复密钥」：旧密钥立即作废，只认最新一把
    console.log("\n[Test 6] 验证重新生成恢复密钥：旧密钥立即作废，只认最新一把...");
    let newSubRecoveryKey;
    {
      const regenRes = await apiRequest("/api/user/recovery-key/regenerate", {
        method: "POST",
        token: subToken,
      });
      assert.strictEqual(regenRes.status, 200);
      newSubRecoveryKey = regenRes.data.recoveryKey;
      assert.notStrictEqual(newSubRecoveryKey, subRecoveryKey, "新生成的密钥必须不同于旧密钥");
      console.log(`  ✓ 成功重新生成新专属密钥: ${newSubRecoveryKey}`);

      const useOldKeyRes = await apiRequest("/api/password-reset", {
        method: "POST",
        body: {
          username: testUsername,
          recoveryKey: subRecoveryKey,
          newPassword: "Should_Fail_Password_123",
        },
      });
      assert.strictEqual(useOldKeyRes.status, 401, "已作废的旧恢复密钥必须被拒绝 (401)");
      console.log("  ✓ 已作废的旧密钥无法使用 (401)，只认最新一把！");

      const newPassword3 = "Final_Secure_Password_123";
      const useNewKeyRes = await apiRequest("/api/password-reset", {
        method: "POST",
        body: {
          username: testUsername,
          recoveryKey: newSubRecoveryKey,
          newPassword: newPassword3,
        },
      });
      assert.strictEqual(useNewKeyRes.status, 200, "新恢复密钥重置密码成功");
      console.log("  ✓ 最新密钥重置密码成功 (200)");
    }

    console.log("\n🎉 所有密码修改、找回重置、专属恢复密钥与越权防范测试 100% 全部通过！");
  } finally {
    if (testUsername && adminToken) {
      try {
        console.log(`\n[Cleanup] 彻底清理测试账号: ${testUsername}...`);
        const delRes = await apiRequest(`/api/admin/users/${testUsername}`, {
          method: "DELETE",
          token: adminToken,
        });
        console.log(`  ✓ 测试账号清理结果: status=${delRes.status}, data=${JSON.stringify(delRes.data)}`);
      } catch {}
    }
    try {
      serverProc.kill();
    } catch {}
    await new Promise((r) => setTimeout(r, 350));
    try {
      fs.rmSync(tempStorageRoot, { recursive: true, force: true });
    } catch {}
  }
}

run().catch((err) => {
  console.error("测试未通过:", err);
  process.exit(1);
});
