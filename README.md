# DPSir 个人私有智云盘 (Personal Cloud Drive · v1.4.9)

<p align="left">
  <img src="https://img.shields.io/badge/Version-v1.4.9-2563EB?style=flat-square" alt="Version v1.4.9" />
  <img src="https://img.shields.io/badge/Node.js-%3E%3D18.x%20LTS-339933?style=flat-square&logo=nodedotjs&logoColor=white" alt="Node.js" />
  <img src="https://img.shields.io/badge/Express.js-4.19-000000?style=flat-square&logo=express&logoColor=white" alt="Express" />
  <img src="https://img.shields.io/badge/AI%20Engine-10%20Providers%20%7C%20RAG%20%2B%20Thinking-00B4D8?style=flat-square&logo=openai&logoColor=white" alt="Multi-Provider AI" />
  <img src="https://img.shields.io/badge/OCR-Tesseract%20LSTM-4285F4?style=flat-square&logo=google&logoColor=white" alt="Tesseract OCR" />
  <img src="https://img.shields.io/badge/Security-Scrypt%20%2B%20HMAC--SHA256-FF6B6B?style=flat-square" alt="Security" />
  <img src="https://img.shields.io/badge/Platform-Windows%20EXE%20%7C%20macOS%20%7C%20Mobile-0078D6?style=flat-square" alt="Platform" />
  <img src="https://img.shields.io/badge/License-MIT-green.svg?style=flat-square" alt="License" />
</p>

> 🚀 **简洁、轻量、高性能的 AI 赋能私有化个人云盘系统（最新稳定版 `v1.4.9`）**。
> 集成局域网千兆流式传输、Cloudflare 零信任公网穿透自愈守护、**百度网盘级胶囊多文件传输队列（单文件/全部暂停、分片断点续传、取消即时清缓存）**、**标准 Windows 资源管理器单选/批量拖拽移动**、多租户物理沙箱与配额预占账本、Office/PDF/Markdown/LaTeX 高清预览、Tesseract OCR，以及 **10 大国内外主流大模型统一接入（原生深度思考开关 + 联网搜索 + 全库/单文档 RAG）**。提供 Windows 一键标准安装包（`.exe`）、macOS 原生包与全自动 OTA 热更新。

---

## 📸 最新版本界面预览 (`v1.4.9` UI Screenshots)

> 以下演示截图均采自纯净脱敏演示环境，完整呈现 `v1.4.9` 的最新界面与核心交互。

| 🎨 专属玻璃拟态登录界面 | ☀️ 桌面端网格主界面（浅色模式 · 加密锁/星标/快捷分类） |
| :---: | :---: |
| <img src="docs/screenshots/01_login_view.png?v=1.4.9" width="100%" /> | <img src="docs/screenshots/02_desktop_main_light.png?v=1.4.9" width="100%" /> |

| 🌙 桌面端深色护眼模式（全组件原生深色适配） | 🤖 伴随式 AI 全库问答抽屉（多模型切换 · 深度思考 · 联网搜索） |
| :---: | :---: |
| <img src="docs/screenshots/03_desktop_main_dark.png?v=1.4.9" width="100%" /> | <img src="docs/screenshots/04_ai_drawer_chat.png?v=1.4.9" width="100%" /> |

### 🚀 百度网盘级胶囊多文件上传队列（单文件/全部暂停 · 分片断点续传 · 取消自动接续下一文件）
<p align="center">
  <img src="docs/screenshots/05_upload_queue_capsule.png?v=1.4.9" width="100%" />
</p>

| 📑 文档原生高清预览与 AI 一键总结 | 👥 管理员用户账号与多租户空间配额调控 |
| :---: | :---: |
| <img src="docs/screenshots/06_document_preview_ai.png?v=1.4.9" width="100%" /> | <img src="docs/screenshots/07_user_accounts_management.png?v=1.4.9" width="100%" /> |

### 📱 手机 / iPad 响应式移动端体验（抽屉式侧边栏 · 零横向溢出 · 自适应双列网格）
<p align="center">
  <img src="docs/screenshots/08_mobile_responsive.png?v=1.4.9" width="320" />
</p>

---

## 🆕 `v1.4.x` 里程碑核心升级亮点

- **🚀 百度网盘级胶囊多文件上传队列（`v1.4.6` – `v1.4.9`）**
  - 顶部保留总进度条与完成计数，多文件时自动展开与整站风格统一的**胶囊圆角明细列表**（可一键展开/收起，亮色/深色/手机端全适配）；
  - 全面支持 **「单文件暂停 / 继续」**、**「单文件取消」**、**「全部暂停 / 全部继续」** 与 **「全部取消」**；
  - 暂停或取消任意文件时，队列调度器**自动无缝继续传输后续文件**；大文件分片暂停后保留已传分片实现**真·断点续传**，取消后立即清理服务端 `.part` 临时目录并实时释放配额预占。
- **🖱️ 标准 Windows 资源管理器单选/批量拖拽移动（`v1.4.7`）**
  - 支持在网格视图与列表视图中，直接拖动单个或多个已选文件/文件夹（复选框 / `Ctrl+点击` / `Shift+点击`）到目标文件夹完成移动（带数量气泡幽灵图标、零闪烁悬停高亮、免弹窗直拖直移）；
  - 支持直接拖到顶部**面包屑路径栏**或 **`←` 返回按钮**将文件移回上级目录；自动拦截至自身/子目录的非法嵌套，加密目录自动唤起解锁，部分同名冲突安全跳过绝不丢文件。
- **🛡️ 后端数据安全与可靠性全面加固（`v1.4.5` – `v1.4.8`）**
  - **目录下载子目录锁校验统一**：无论通过下载链接还是直接请求 `/api/download`，均递归校验所有受密码保护的子目录，彻底防范越权打包；
  - **同名覆盖原子备份与失败自动回滚**：覆盖同名文件时先将旧文件原子移至隐藏临时备份（`.replace-bak.tmp`），新文件就位成功后再删除备份；若中途异常自动恢复旧版，零丢文件风险；
  - **并发上传配额预占账本与分片体积校验**：服务端实时锁定并发上传预占额度、拦截超出声明大小的分片写入，客户端断连自动清理 `.tmp` 文件。
- **🤖 十大国内外主流大模型统一引擎（`v1.3.25` – `v1.4.0`）**
  - 原生适配 **火山引擎 Ark、DeepSeek、通义千问、智谱 GLM、Moonshot Kimi、硅基流动、Ollama 本地模型、Anthropic Claude、Google Gemini、OpenAI**；
  - 支持输入框底部一键切换模型、真实协议级 **「💡 思考」** 开关（对不支持思考的模型自动安全降级，流畅对话不报错）与 **「🌐 联网搜索」**；未配置大模型时优雅显示占位提示；
  - 空闲期 GPU 光栅化预热 + FLIP 读写分离批处理，AI 抽屉首次弹出/退回丝滑跟手（40+ 文件卡片同步耗时 `< 1ms`）。
- **📱 移动端 / iPad 全面自适应 & 公网隧道自愈（`v1.4.1` – `v1.4.3`）**
  - 手机端采用抽屉式侧边栏、iPad 竖屏 4 列自适应网格与全站统一弹窗层级互斥守卫；
  - `tunnel-manager.js` 启动隧道时自动剥离系统代理环境变量（系统代理 VPN 模式下自动直连不掉线），内置 45 秒健康巡检自愈与日志自动轮转。

---

## 🏛️ 系统架构与核心算法框架 (Architecture & Core Algorithms)

### 1. 全栈拓扑架构图

```mermaid
flowchart TB
    subgraph Client["💻 多端原生/浏览器工作台 (Windows EXE / Desktop / iPad / Mobile)"]
        UI["胶囊圆角响应式界面 (浅色/深色双主题)\n(网格/列表视图 · Windows 拖拽移动 · 胶囊上传队列 · 星标/密保/回收站)"]
        Preview["多模态在线预览引擎\n(PDF / Office / Markdown / KaTeX / HTTP 206 流媒体)"]
        AIChat["伴随式 GPU 加速 AI 抽屉\n(10 厂商模型切换 / 深度思考开关 / 联网搜索 / SSE 流式打字机)"]
    end

    subgraph Edge["🌐 网络接入与自愈守护层"]
        LAN["局域网千兆直连 (TCP 8081)"]
        CF["Cloudflare Zero Trust 隧道\n(剥离代理直连 + 45s 健康巡检自愈 + 日志轮转)"]
        Watchdog["server-watchdog.js 守护进程\n(PID 互斥锁 + 15s 探针 + 指数退避自愈)"]
    end

    subgraph Core["⚙️ Node.js 非阻塞流式核心网关 (server.js)"]
        Auth["安全认证与频控中间件\n(Scrypt KDF + HMAC-SHA256 + Timing-Safe 比对)"]
        Context["AsyncLocalStorage 异步上下文追踪\n(多租户请求级身份与并发配额预占账本)"]
        Stream["分片断点续传与原子写入管道\n(分片体积校验 / 隐藏备份原子覆盖 / Range 切片 / 流式 ZIP)"]
        SearchAI["多模态全文检索与 RAG 引擎\n(二级 LRU 内存+磁盘旁路缓存 / 关键词与路径加权打分)"]
    end

    subgraph Parsers["🔍 异构文档解析与多模型 AI 路由层"]
        DocParse["文档解析矩阵\n(Mammoth Word / PDF-Parse / SheetJS / Fast-XML)"]
        OCR["Tesseract.js LSTM 神经网络 OCR\n(chi_sim + eng 中英双语图像文字提取)"]
        MultiAI["多厂商统一协议适配层 (ai-provider.js)\n(Ark / DeepSeek / Qwen / GLM / Kimi / Ollama / Claude / Gemini / OpenAI)"]
    end

    subgraph Storage["💾 免数据库原生文件存储层 (PersonalCloudDrive)"]
        Sandbox["多用户物理隔离沙箱\n(users/<uid>/files & .trash)"]
        IndexCache["二级非侵入式缓存池\n(.preview-cache & .text-index SHA-1 指纹缓存)"]
        Meta["原子级 JSON 持久化与双备份\n(accounts.json / shares.json + .bak 自动容灾)"]
    end

    Client <--> LAN & CF
    LAN & CF <--> Core
    Watchdog -.->|"健康监测与静默守护"| Core
    Core --> Auth & Context & Stream & SearchAI
    SearchAI --> DocParse & OCR & MultiAI
    Stream & SearchAI <--> Sandbox & IndexCache & Meta
```

### 2. 核心算法与工程技术矩阵

| 技术维度 | 核心算法 / 框架机制 | 工程实现与独特价值 |
| :--- | :--- | :--- |
| **密码学与安全隔离** | **Scrypt 内存硬哈希 + HMAC-SHA256 + `timingSafeEqual`** | 登录密码、私密文件夹挂锁及恢复密钥均采用随机盐值 `scryptSync` 派生；目录打包下载递归校验加密子目录，防御时序攻击与越权访问。 |
| **多租户与配额账本** | **`AsyncLocalStorage` + 内存并发配额预占账本** | 在异步调用链中无感绑定租户物理沙箱；并发上传实时锁定预占字节数并校验分片累计体积，彻底防止多任务并发穿透配额上限。 |
| **原子写入与断点续传** | **`.replace-bak.tmp` 原子替换 + 分片会话状态机** | 同名覆盖先备份再交换，中途失败自动回滚不丢旧文件；大文件分片支持随时暂停保留进度、继续跳过已传分片续传、取消即清临时目录。 |
| **全文检索与二级缓存** | **SHA-1 文件指纹 (`path+size+mtime`) + 内存/磁盘二级 LRU** | 首次提取 PDF/Word/PPT/Excel/OCR 文本后写入内存与磁盘旁路缓存；文件未改动时二次检索与 AI 读取耗时 **< 1ms**，改动后自动失效。 |
| **多模态多模型 AI** | **10 厂商统一协议网关 + 独立阶段 400 自动降级** | 针对各厂商差异化思考/联网协议精准适配；若某模型不支持思考参数自动无感回退标准对话，不中断联网搜索与正文回答。 |
| **前端极速交互** | **FLIP 读写分离批处理 + 空闲期 GPU 光栅化预热** | 消除抽屉开合时 30+ 次循环强制重排，40+ 文件卡片首次展开主线程同步耗时 `< 1ms`，桌面/iPad/手机全端丝滑。 |

---

## 🚀 快速安装与部署指南 (Quick Deployment)

### 方式一：Windows 一键商业标准安装包（推荐，零命令行）
- 直接运行项目 `dist/` 目录下的 **`DPSir-ZhiYunPan-Setup-v1.4.9.exe`**（内置原生 WebView2 桌面客户端、Node.js 运行时与 Cloudflare 穿透组件）；
- 支持向导自定义「程序安装目录」与「网盘数据存储盘」（程序与个人数据完全物理隔离，后续重装或覆盖升级绝不影响数据）；
- 安装后可在桌面客户端左下角随时点击 **「检查更新」** 一键从 GitHub 热更新至最新版本。

### 方式二：源码一键部署（Windows / macOS / Linux）

#### 1. 获取代码（内置国内免外网极速通道）
```bash
# 国内网络免外网极速克隆（推荐，无需开启 VPN）：
git clone https://gh-proxy.com/https://github.com/6DPS/personal-cloud-drive.git
cd personal-cloud-drive

# 或使用 GitHub 官方源克隆：
git clone https://github.com/6DPS/personal-cloud-drive.git
```

#### 2. 一键全自动初始化与启动
* **🪟 Windows 电脑 / 小主机**：双击运行根目录下的 **`一键部署新电脑(Windows).bat`**（或 `setup-new-host.bat`）
* **🍎 苹果 Mac 电脑 (Apple Silicon / Intel)**：双击运行根目录下的 **`一键部署新电脑(Mac).command`**
* **🐧 Linux / 手动命令行**：
  ```bash
  npm install
  npm start
  ```

启动后即可访问：
* **本机极速访问**：`http://127.0.0.1:8081`
* **局域网设备（手机 / iPad / 其他电脑）**：`http://你的电脑IP:8081`（例如 `http://192.168.1.100:8081`，手机端请完整输入开头的 `http://`）
* **初始管理员账号**：`admin` / 初始密码 `admin123456`（首次登录后建议立即在安全中心修改）

---

### 3. 按需接入「多厂商大模型 AI」与「公网远程访问」（可选进阶）

新部署的电脑默认无需任何外部密钥即可完整使用网盘存储、拖拽管理、在线预览与加密分享。若需启用 **AI 知识库问答/总结** 或 **公网远程访问**：

#### 🤖 (A) 接入大模型 AI（支持 10 大厂商，参考 `.env.example`）
打开项目根目录下的 `.env` 文件，按你持有的任意平台填入对应配置并重启即可（无需改前端代码）：
```env
# 示例 1：DeepSeek 官方
AI_PROVIDER=deepseek
DEEPSEEK_API_KEY=sk-你的密钥

# 示例 2：火山引擎 Ark（内置多模型一键切换 + 深度思考 + 联网搜索）
# AI_PROVIDER=ark
# ARK_API_KEY=你的火山引擎密钥

# 示例 3：通义千问 / 智谱 GLM / Kimi / 硅基流动 / Ollama 本地模型 / OpenAI / Claude / Gemini
# 详见项目根目录 .env.example 中的完整模板说明
```

#### 🌐 (B) 接入公网远程访问（Cloudflare 零信任加密隧道）
* **固定个人域名（推荐）**：将域名托管在 Cloudflare（免费）后，双击根目录下的 **`setup-cloudflare-domain.bat`**，按提示授权即可自动创建加密隧道、绑定 DNS 并开启 45 秒健康自愈守护；
* **免域名临时公网地址**：双击 **`start-public-tunnel.bat`**，几秒内即可生成免费的 `https://xxxx.trycloudflare.com` 加密公网地址，即开即用。

更多进阶指南请参阅：
* 👉 **[Windows小主机部署与迁移指南.md](./Windows小主机部署与迁移指南.md)**
* 👉 **[苹果Mac电脑部署与开发指南.md](./苹果Mac电脑部署与开发指南.md)**
* 👉 **[个人网盘后续开发与版本迭代指南.md](./个人网盘后续开发与版本迭代指南.md)**

---

## 🔑 账号安全体系与管理员特权

* **注册密钥防刷体系**：默认禁止陌生人任意注册；管理员可在左侧 **「注册密钥管理」** 一键生成 15 分钟有效的一次性邀请密钥并指定初始配额；
* **用户账号与动态配额调控**：管理员（`admin`）独占 **「用户账号管理」**，实时查看各成员真实磁盘占用，支持在线调整配额（10GB / 20GB / 50GB / 100GB / 无限制 / 自定义）与一键生成 12 位高强度临时密码重置；
* **个人密码与安全中心（3-Tab）**：支持修改密码、32 位应急恢复密钥找回重置（`DPSIR-RCV-XXXX-XXXX`）与离线安全凭据卡导出；
* **物理机最高兜底恢复**：若管理员彻底遗忘密码且遗失恢复密钥，在服务器本地 `.env` 写入 `CLOUD_DRIVE_PASSWORD=你的新密码` 并重启即可通过物理凭据重设，永不被锁在门外。

---

## ❓ 常见问题与运维维护 (FAQ)

1. **想彻底停止或删除测试目录时提示“文件夹正在被使用”？**  
   双击根目录下的 **`彻底卸载并停止服务(Windows).bat`**，自动停止后台 `node.exe` 守护并注销自启任务，随后即可安全删除目录。
2. **手机在局域网输入 IP 打不开？**  
   - 请务必在浏览器地址栏完整输入 `http://`（如 `http://192.168.1.100:8081`），避免手机浏览器自动升级为 `https://`；
   - 若插拔网线导致 Windows 网络类型切换，双击 **`allow-lan-firewall-as-admin.bat`** 放行 8081 端口即可。
3. **开启 VPN 时公网域名偶发无法访问？**  
   - `v1.4.3+` 已在启动隧道时自动剥离系统代理环境变量，推荐将 VPN 设为 **「系统代理模式」**（关闭内核 TUN 虚拟网卡模式），即可实现浏览器走 VPN、网盘公网隧道自动直连互不干扰；
   - 若必须开启 VPN 的 TUN 模式，只需在 VPN 客户端分流规则中放行 `cloudflared.exe`（或直连 `argotunnel.com` / `cftunnel.com`）一次即可永久稳定。
4. **公网固定域名示例**  
   部署完成后，手机或异地电脑直接访问你绑定的专属加密域名（如 `https://pan.yourdomain.com`）即可安全高速直达。

---

## 📄 License
本项目遵循 [MIT License](LICENSE) 开源协议，欢迎自由部署、二次开发与贡献！
