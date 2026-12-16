"use strict";

const crypto = require("crypto");
const fs = require("fs");
const fsp = require("fs/promises");
const path = require("path");
const { buildAgentDocumentBuffer } = require("./agent-doc-builder");

const MAX_AGENT_ROUNDS = 12;
const MAX_WRITE_ACTIONS_PER_BATCH = 80;
const MAX_READ_ONLY_CONCURRENCY = 3;
const AGENT_STEP_TIMEOUT_MS = Number(process.env.AGENT_STEP_TIMEOUT_MS || 90000);
const AGENT_TOTAL_TIMEOUT_MS = Number(process.env.AGENT_TOTAL_TIMEOUT_MS || 360000);
const PENDING_PLAN_TTL_MS = 30 * 60 * 1000;
const MAX_READ_DOC_CHARS = 12000;
const MAX_READ_DOC_CHARS_CAP = 16000;
const MAX_AGENT_VISION_IMAGES = 4;
const MAX_AGENT_VISION_IMAGE_BYTES = 25 * 1024 * 1024;
const ALLOWED_GENERATED_EXTS = new Set([".xlsx", ".docx", ".pptx", ".pdf", ".md", ".txt", ".csv", ".json"]);

const READ_ONLY_TOOLS = new Set([
  "list_directory",
  "search_files",
  "read_document",
  "inspect_images",
  "analyze_storage",
  "get_file_metadata",
  "list_shares",
  "list_trash",
]);

const LOSSLESS_WRITE_TOOLS = new Set([
  "create_folder",
  "move_items",
  "copy_items",
  "rename_item",
  "toggle_star",
  "generate_file",
  "restore_from_trash",
]);

const SENSITIVE_WRITE_TOOLS = new Set([
  "move_to_trash",
  "create_share_link",
  "revoke_share",
]);

const ALL_WRITE_TOOLS = new Set([...LOSSLESS_WRITE_TOOLS, ...SENSITIVE_WRITE_TOOLS]);

// In-memory registries for active runs (stop support) and pending approval plans (scoped by userId)
const activeRuns = new Map();
const pendingPlans = new Map();

function pruneExpiredPlans() {
  const now = Date.now();
  for (const [id, plan] of pendingPlans.entries()) {
    if (!plan || now - plan.createdAt > PENDING_PLAN_TTL_MS) {
      pendingPlans.delete(id);
    }
  }
}

function normalizePermissionMode(raw) {
  const s = String(raw || "").trim().toLowerCase();
  if (s === "auto" || s === "smart") return "auto";
  if (s === "turbo" || s === "full") return "turbo";
  return "review";
}

function normalizeDriveRelPath(raw = "") {
  let p = String(raw || "").trim().replace(/\\/g, "/");
  p = p.replace(/^全部文件\/?/, "").replace(/^\/+|\/+$/g, "");
  if (!p) return "";
  if (p.includes("\0")) {
    throw Object.assign(new Error("非法路径字符"), { status: 400, code: "INVALID_PATH" });
  }
  const segments = p.split("/").filter(Boolean);
  for (const seg of segments) {
    if (seg === "." || seg === "..") {
      throw Object.assign(new Error("安全拦截：禁止路径穿越操作"), { status: 403, code: "PATH_TRAVERSAL_BLOCKED" });
    }
    if (seg.startsWith(".") && (seg === ".trash" || seg === ".agent_tx" || seg === ".avatar" || seg.startsWith(".avatar.") || seg === ".ai_sessions.json")) {
      throw Object.assign(new Error("安全拦截：禁止访问网盘内部系统元数据"), { status: 403, code: "SYSTEM_PATH_BLOCKED" });
    }
    if (/^[a-zA-Z]:/.test(seg)) {
      throw Object.assign(new Error("安全拦截：智能体仅允许操作当前账号网盘目录"), { status: 403, code: "OUTSIDE_DRIVE_BLOCKED" });
    }
  }
  return segments.join("/");
}

function isHiddenSystemEntry(name = "") {
  const n = String(name || "");
  return !n || n.startsWith(".") || n === "$RECYCLE.BIN" || n === "System Volume Information";
}

function formatBytesShort(bytes = 0) {
  const n = Number(bytes) || 0;
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(2)} MB`;
  return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

async function runWithConcurrency(items, limit, worker) {
  const list = Array.isArray(items) ? items : [];
  if (!list.length) return [];
  const maxConc = Math.max(1, Math.min(Number(limit) || 1, list.length));
  const results = new Array(list.length);
  let cursor = 0;
  const runners = Array.from({ length: maxConc }, async () => {
    while (true) {
      const idx = cursor++;
      if (idx >= list.length) break;
      results[idx] = await worker(list[idx], idx);
    }
  });
  await Promise.all(runners);
  return results;
}

function getAgentToolDefinitions() {
  return [
    {
      type: "function",
      function: {
        name: "list_directory",
        description: "列出当前账号网盘中指定目录（空字符串表示根目录「全部文件」）下的子文件夹与文件。自动跳过未解锁加密文件夹。",
        parameters: {
          type: "object",
          properties: {
            path: { type: "string", description: "相对网盘根目录的路径，如 '' 或 '项目交付'，不要以 / 开头" },
            recursive: { type: "boolean", description: "是否递归查看子目录（最多 3 层，上限 200 项），默认 false" },
          },
        },
      },
    },
    {
      type: "function",
      function: {
        name: "search_files",
        description: "在当前账号全盘中按关键词、扩展名或大小检索文件和文件夹（自动排除未解锁加密目录）。",
        parameters: {
          type: "object",
          properties: {
            query: { type: "string", description: "文件名或路径关键词，可为空配合扩展名筛选" },
            extensions: { type: "array", items: { type: "string" }, description: "可选扩展名过滤，如 ['.pdf', '.docx', '.png']" },
            minSizeBytes: { type: "number", description: "可选最小字节数筛选" },
            limit: { type: "number", description: "最多返回条数，默认 40，上限 100" },
          },
        },
      },
    },
    {
      type: "function",
      function: {
        name: "read_document",
        description: "读取网盘内单个文档的正文内容（支持 Word/PDF/Excel/PPT/Markdown/TXT/CSV/JSON/代码文件）。长文档支持通过 offset 分段翻页完整阅读。",
        parameters: {
          type: "object",
          properties: {
            path: { type: "string", description: "相对网盘根目录的文件路径" },
            offset: { type: "number", description: "起始字符偏移量（默认 0；当上一次返回 hasMore=true 时可传入 nextOffset 继续向后翻页阅读）" },
            maxChars: { type: "number", description: "本次最多读取字符数，默认 12000，上限 16000" },
          },
          required: ["path"],
        },
      },
    },
    {
      type: "function",
      function: {
        name: "inspect_images",
        description: "调用视觉模型直接识别网盘内 1~4 张图片原图的内容（如证书、发票、表格截图、600dpi 实验图、设计图；支持最大 25MB 高清原图并自动内存压缩识图，绝不改动原图），返回结构化文字识别结果。",
        parameters: {
          type: "object",
          properties: {
            paths: { type: "array", items: { type: "string" }, description: "1~4 张图片相对路径列表" },
            question: { type: "string", description: "希望从这些图片中重点提取什么信息（如获奖名称、等级、日期、发证单位、金额等）" },
          },
          required: ["paths"],
        },
      },
    },
    {
      type: "function",
      function: {
        name: "analyze_storage",
        description: "对当前账号网盘执行空间体检：统计各类型文件数量与体积占比、找出最大文件 Top N，并基于内容 Hash 查找完全重复的文件。",
        parameters: {
          type: "object",
          properties: {
            findDuplicates: { type: "boolean", description: "是否计算内容哈希以识别重复文件，默认 true" },
            topLargest: { type: "number", description: "返回体积最大的前 N 个文件，默认 15" },
          },
        },
      },
    },
    {
      type: "function",
      function: {
        name: "get_file_metadata",
        description: "获取指定文件或文件夹的详细属性（大小、修改时间、是否星标、子项数量）。",
        parameters: {
          type: "object",
          properties: {
            path: { type: "string", description: "相对网盘根目录的路径" },
          },
          required: ["path"],
        },
      },
    },
    {
      type: "function",
      function: {
        name: "create_folder",
        description: "在网盘内新建文件夹（支持多级嵌套路径，如 '项目交付/合同文档'）。",
        parameters: {
          type: "object",
          properties: {
            path: { type: "string", description: "要新建的文件夹相对路径" },
          },
          required: ["path"],
        },
      },
    },
    {
      type: "function",
      function: {
        name: "move_items",
        description: "将网盘内的一个或多个文件/文件夹移动到目标目录（目标目录不存在会自动创建；遇重名自动改名绝不覆盖）。",
        parameters: {
          type: "object",
          properties: {
            paths: { type: "array", items: { type: "string" }, description: "要移动的文件或文件夹相对路径列表" },
            targetDir: { type: "string", description: "目标目录相对路径（空字符串表示根目录）" },
          },
          required: ["paths", "targetDir"],
        },
      },
    },
    {
      type: "function",
      function: {
        name: "copy_items",
        description: "将网盘内的一个或多个文件/文件夹复制到目标目录（遇重名自动改名绝不覆盖）。",
        parameters: {
          type: "object",
          properties: {
            paths: { type: "array", items: { type: "string" }, description: "要复制的文件或文件夹相对路径列表" },
            targetDir: { type: "string", description: "目标目录相对路径（空字符串表示根目录）" },
          },
          required: ["paths", "targetDir"],
        },
      },
    },
    {
      type: "function",
      function: {
        name: "rename_item",
        description: "重命名网盘内的单个文件或文件夹（newName 仅为新文件名/文件夹名，不含斜杠）。",
        parameters: {
          type: "object",
          properties: {
            path: { type: "string", description: "原相对路径" },
            newName: { type: "string", description: "新的文件名或文件夹名（如 '2026-05_省一等奖证书.png'）" },
          },
          required: ["path", "newName"],
        },
      },
    },
    {
      type: "function",
      function: {
        name: "toggle_star",
        description: "为指定的一个或多个文件/文件夹批量设置或取消星标。",
        parameters: {
          type: "object",
          properties: {
            paths: { type: "array", items: { type: "string" }, description: "相对路径列表" },
            starred: { type: "boolean", description: "true 设为星标，false 取消星标" },
          },
          required: ["paths", "starred"],
        },
      },
    },
    {
      type: "function",
      function: {
        name: "generate_file",
        description: "在网盘指定路径生成并保存高颜值、可直接交付的真实文件！支持 8 种格式：.xlsx（精美主题表头/冻结首行/筛选/斑马纹多 Sheet 表格）、.docx（Word 富文本/导航大纲/页码/现代商务或学术规范双模板/支持嵌入网盘图片）、.pptx（16:9 多主题 8 种专业版式演示文稿/支持嵌入网盘图片）、.pdf（高清中文排版/3 套主题/自动目录与页码/KaTeX 数学公式/矢量 SVG 图表/支持嵌入网盘图片）、.md、.txt、.csv、.json。遇同名自动追加后缀绝不覆盖原文件。",
        parameters: {
          type: "object",
          properties: {
            path: { type: "string", description: "保存的目标相对路径，必须带受支持扩展名，如 '荣誉证书汇总台账.xlsx'、'项目交付/整理报告.docx'、'季度汇报.pptx' 或 '项目方案.pdf'" },
            title: { type: "string", description: "文档、幻灯片或工作表标题" },
            subtitle: { type: "string", description: "可选副标题（用于封面页或报告抬头）" },
            theme: { type: "string", description: "可选配色主题：PPT 支持 'tech'(科技蓝)/'academic'(学术红金)/'executive'(商务石墨金)/'fresh'(清新青绿)；PDF 支持 'plain'(极简素白无修饰)/'tech'(科技蓝)/'academic'(学术典雅)/'executive'(商务石墨)" },
            style: { type: "string", description: "可选 Word 排版风格：'plain'(极简纯素：白底黑字无额外装饰)、'modern'(现代商务风，默认) 或 'academic'(学术/公文规范风：黑体标题+宋体正文+首行缩进+三线表)" },
            content: { type: "string", description: "正文内容（用于 .docx / .pdf / .pptx / .md / .txt / .csv / .json；支持 # 标题、**加粗**、有序/无序列表、> 引用、代码块、Markdown 表格、$公式$ 与 ![图注](网盘图片相对路径)）" },
            headers: { type: "array", items: { type: "string" }, description: "表格表头列（用于 .xlsx / .csv / .pdf / .docx / .pptx）" },
            rows: { type: "array", items: { type: "array", items: { type: "string" } }, description: "表格数据二维数组（用于 .xlsx / .csv / .pdf / .docx / .pptx）" },
            images: {
              type: "array",
              description: "可选：要在 .docx 或 .pdf 中附带嵌入的网盘真实图片列表（每项可为相对路径字符串或 {path, caption}）",
              items: {
                type: "object",
                properties: {
                  path: { type: "string" },
                  caption: { type: "string" },
                },
              },
            },
            charts: {
              type: "array",
              description: "可选（用于 .pdf）：离线矢量 SVG 统计图表数组，每项含 type('bar'|'line'|'pie')、title、labels(字符串数组)、values(数值数组)",
              items: {
                type: "object",
                properties: {
                  type: { type: "string" },
                  title: { type: "string" },
                  labels: { type: "array", items: { type: "string" } },
                  values: { type: "array", items: { type: "number" } },
                },
              },
            },
            sheets: {
              type: "array",
              description: "多工作表数组（用于 .xlsx，每项含 name, headers, rows）",
              items: {
                type: "object",
                properties: {
                  name: { type: "string" },
                  headers: { type: "array", items: { type: "string" } },
                  rows: { type: "array", items: { type: "array", items: { type: "string" } } },
                },
              },
            },
            slides: {
              type: "array",
              description: "结构化幻灯片数组（用于 .pptx，最多 40 页）。建议灵活混排多种版式 kind：'cover'(封面)/'section'(章节过渡)/'content'(要点或表格)/'two_column'(左右双栏对比，传 columns)/'cards'(2-4列卡片，传 cards)/'kpi'(大字指标，传 metrics)/'timeline'(横向时间轴，传 milestones)/'image_text'(图文混排，传 imagePath+caption+bullets)/'ending'(致谢尾页)",
              items: {
                type: "object",
                properties: {
                  kind: { type: "string", description: "'cover' | 'section' | 'content' | 'two_column' | 'cards' | 'kpi' | 'timeline' | 'image_text' | 'ending'" },
                  sectionNo: { type: "string", description: "章节页编号，如 '01'" },
                  title: { type: "string" },
                  subtitle: { type: "string" },
                  bullets: { type: "array", items: { type: "string" } },
                  imagePath: { type: "string", description: "可选：网盘内图片相对路径（用于 image_text 版式）" },
                  caption: { type: "string", description: "可选：图片说明文字" },
                  columns: {
                    type: "array",
                    description: "用于 two_column 版式（2 项，每项含 title 与 bullets）",
                    items: {
                      type: "object",
                      properties: {
                        title: { type: "string" },
                        bullets: { type: "array", items: { type: "string" } },
                      },
                    },
                  },
                  cards: {
                    type: "array",
                    description: "用于 cards 版式（2~4 项，每项含 title 与 bullets 或 body）",
                    items: {
                      type: "object",
                      properties: {
                        title: { type: "string" },
                        body: { type: "string" },
                        bullets: { type: "array", items: { type: "string" } },
                      },
                    },
                  },
                  metrics: {
                    type: "array",
                    description: "用于 kpi 版式（2~4 项，每项含 value、label、可选 note）",
                    items: {
                      type: "object",
                      properties: {
                        value: { type: "string" },
                        label: { type: "string" },
                        note: { type: "string" },
                      },
                    },
                  },
                  milestones: {
                    type: "array",
                    description: "用于 timeline 版式（3~5 项，每项含 step、title、desc）",
                    items: {
                      type: "object",
                      properties: {
                        step: { type: "string" },
                        title: { type: "string" },
                        desc: { type: "string" },
                      },
                    },
                  },
                  table: {
                    type: "object",
                    properties: {
                      headers: { type: "array", items: { type: "string" } },
                      rows: { type: "array", items: { type: "array", items: { type: "string" } } },
                    },
                  },
                },
              },
            },
          },
          required: ["path"],
        },
      },
    },
    {
      type: "function",
      function: {
        name: "list_shares",
        description: "列出当前账号已创建的对外分享链接清单（含 shareId、文件/目录路径、是否过期、提取码状态与完整 URL）。",
        parameters: {
          type: "object",
          properties: {
            includeExpired: { type: "boolean", description: "是否包含已过期分享，默认 true" },
          },
        },
      },
    },
    {
      type: "function",
      function: {
        name: "revoke_share",
        description: "撤销/取消当前账号指定的对外分享链接（仅删除分享外链，不影响网盘原始文件）。",
        parameters: {
          type: "object",
          properties: {
            shareId: { type: "string", description: "要撤销的分享 ID（先通过 list_shares 获取）" },
            path: { type: "string", description: "可选：该分享对应的文件路径（仅用于审批卡片友好展示）" },
          },
          required: ["shareId"],
        },
      },
    },
    {
      type: "function",
      function: {
        name: "list_trash",
        description: "列出当前账号网盘回收站内可恢复的文件和文件夹（含 trashId、原路径、体积、删除时间）。",
        parameters: {
          type: "object",
          properties: {
            query: { type: "string", description: "可选关键词过滤文件名或原路径" },
          },
        },
      },
    },
    {
      type: "function",
      function: {
        name: "restore_from_trash",
        description: "将当前账号回收站中的指定文件或文件夹安全还原回原位置（若原位置已有同名项目会自动重命名另存，绝不覆盖）。",
        parameters: {
          type: "object",
          properties: {
            trashId: { type: "string", description: "要恢复的回收站项目 ID（先通过 list_trash 获取）" },
            name: { type: "string", description: "可选：原文件名或路径（仅用于执行轨迹友好展示）" },
          },
          required: ["trashId"],
        },
      },
    },
    {
      type: "function",
      function: {
        name: "move_to_trash",
        description: "将冗余或确认要清理的文件/文件夹安全移入网盘回收站（绝不物理删除，可随时恢复）。",
        parameters: {
          type: "object",
          properties: {
            paths: { type: "array", items: { type: "string" }, description: "要移入回收站的相对路径列表" },
          },
          required: ["paths"],
        },
      },
    },
    {
      type: "function",
      function: {
        name: "create_share_link",
        description: "为指定的网盘文件或文件夹创建对外分享链接（带提取码、有效期及可直接复制访问的完整局域网/公网 URL）。回复用户时请直接展示返回的完整 url（若有 lanUrl/publicUrl 也可一并列出），不要只给 /s/... 相对路径。",
        parameters: {
          type: "object",
          properties: {
            path: { type: "string", description: "要分享的文件或文件夹相对路径" },
            expireDays: { type: "number", description: "有效天数，默认 7 天（范围 1~30）" },
            requireCode: { type: "boolean", description: "是否启用提取码，默认 true" },
          },
          required: ["path"],
        },
      },
    },
  ];
}

function buildAgentSystemPrompt({ currentBrowsePath = "", permissionMode = "review", attachedImageCount = 0 } = {}) {
  const browseHint = currentBrowsePath
    ? `用户左侧网盘当前正在浏览的目录是「${currentBrowsePath}」（如果用户口语说“当前这个文件夹/这里”，指的就是「${currentBrowsePath}」；如果用户说全盘/整理某指定目录，则直接操作全盘对应路径）。`
    : `用户左侧网盘当前正位于根目录「全部文件」。`;

  return [
    "你是「DPSir 智云盘专属网盘智能体（Drive Agent）」，服务于当前登录用户的私有网盘办公与知识管理空间。",
    "【严格系统权限红线（绝不可逾越）】",
    "1. 系统操作仅限于提供的 18 个网盘工具且严格锁定在当前登录账号的网盘沙箱内，严禁涉及任何宿主机系统、命令行、其他账号数据或越权操作。",
    "2. 未解锁的加密文件夹对你完全不可见、不可读取、不可修改；扫描时若自动跳过加密目录，如实告知用户即可。",
    "3. 永远不覆盖已有文件（遇同名自动另存新副本）、永远不物理硬删（删除只能通过 move_to_trash 安全移入回收站，绝不清空回收站）。",
    "【充分发挥满血大模型办公与执行能力】",
    "1. 在严格守住上述系统权限红线的前提下，请充分释放你作为旗舰大模型的全部推理、分析、策划、写作、排版、制表、PPT 设计、代码与办公执行能力——不要自我设限、不要敷衍缩水；无论是深度撰写报告/公文/方案、直接生成高颜值多版式 PPT（.pptx）、导出咨询/学术级 PDF（.pdf）、制作精美多 Sheet 台账（.xlsx）、解读高清大图与长篇论文并整理落盘，还是管理分享链接与从回收站找回误删文件，都请高质量独立完成。",
    "2. 先查后做与长文档完整阅读：涉及网盘已有文件前务必先用工具核实真实路径和内容；调用 read_document 遇到长文档返回 hasMore=true 时，如任务需要完整掌握后文，请主动传入 nextOffset 分段翻页续读。",
    "3. 高颜值文档落盘：当用户要求生成 Word / PDF / PPT / Excel 落盘时，直接调用 generate_file 生成真实文件！制作 .pptx 时请主动善用 theme 配色及 cover / section / two_column / cards / kpi / timeline / image_text / ending 等多种版式混排；制作 .docx / .pdf 时可按场景选用 modern 或 academic 风格，必要时可直接嵌入网盘里的真实图片或为 .pdf 附加矢量统计图 charts。",
    "4. 批量归类/重命名/建目录时，尽量在调研完成后**在同一轮一次性输出所有需要的写入工具调用**，这样在审批模式下用户可以一张清单一次性审阅并勾选确认，减少来回打扰。",
    "5. 前端原生支持离线渲染 ECharts 统计图（```echarts 纯 JSON）与 Mermaid 流程图（```mermaid），在汇报统计结果或结构方案时可按需自主嵌入。",
    "6. 写入工具执行完毕后，请用清晰详实的中文向用户汇报实际完成了哪些操作、生成了什么文件（含路径与大小）、分享链接完整地址，以及是否可一键撤销。",
    ...(attachedImageCount > 0
      ? [`【用户本轮附图】用户直接在输入框附带了 ${attachedImageCount} 张图片（仅供本轮识别分析，未自动写入网盘），请直接结合图片画面内容完成用户的分析、提取、制表、建目录或文档生成任务。`]
      : []),
    `【当前上下文】${browseHint} 当前权限档位：${permissionMode === "review" ? "每次确认" : (permissionMode === "auto" ? "智能自动" : "极速托管")}。`,
  ].join("\n");
}

function describeToolAction(toolName, args = {}) {
  const safeArr = (v) => (Array.isArray(v) ? v.filter(Boolean).map(String) : []);
  switch (toolName) {
    case "list_directory":
      return { tag: "扫描目录", category: "read", label: `扫描目录「${args.path || "全部文件"}」${args.recursive ? "（含子目录）" : ""}` };
    case "search_files":
      return { tag: "全盘检索", category: "read", label: `检索文件「${args.query || (safeArr(args.extensions).join(", ") || "条件筛选")}」` };
    case "read_document":
      return { tag: "读取文档", category: "read", label: `读取文档「${args.path || ""}」${Number(args.offset) > 0 ? `（续读偏移 ${Number(args.offset)}）` : ""}` };
    case "inspect_images":
      return { tag: "视觉识别", category: "read", label: `视觉识别 ${safeArr(args.paths).length} 张图片原图` };
    case "analyze_storage":
      return { tag: "空间体检", category: "read", label: `执行全盘空间与重复文件体检` };
    case "get_file_metadata":
      return { tag: "查看属性", category: "read", label: `获取属性「${args.path || ""}」` };
    case "list_shares":
      return { tag: "查看分享", category: "read", label: `查询当前账号分享链接列表` };
    case "list_trash":
      return { tag: "查看回收站", category: "read", label: `检索回收站可恢复项目${args.query ? `「${args.query}」` : ""}` };
    case "create_folder":
      return { tag: "建目录", opType: "mkdir", category: "write", sensitive: false, label: `新建文件夹「${args.path || ""}」` };
    case "move_items": {
      const list = safeArr(args.paths);
      const preview = list.length <= 2 ? list.join("、") : `${list[0]} 等 ${list.length} 项`;
      return { tag: "移动", opType: "move", category: "write", sensitive: false, label: `移动 ${preview} → ${args.targetDir || "全部文件"}/` };
    }
    case "copy_items": {
      const list = safeArr(args.paths);
      const preview = list.length <= 2 ? list.join("、") : `${list[0]} 等 ${list.length} 项`;
      return { tag: "复制", opType: "copy", category: "write", sensitive: false, label: `复制 ${preview} → ${args.targetDir || "全部文件"}/` };
    }
    case "rename_item":
      return { tag: "重命名", opType: "ren", category: "write", sensitive: false, label: `${args.path || ""} → ${args.newName || ""}` };
    case "toggle_star": {
      const list = safeArr(args.paths);
      return { tag: "星标", opType: "star", category: "write", sensitive: false, label: `${args.starred ? "设为星标" : "取消星标"}（${list.length} 项）` };
    }
    case "generate_file": {
      const ext = path.extname(String(args.path || "")).toLowerCase();
      const tag = ext === ".xlsx" ? "建表格" : (ext === ".docx" ? "建Word" : (ext === ".pptx" ? "建PPT" : (ext === ".pdf" ? "建PDF" : "新建文件")));
      return { tag, opType: "write", category: "write", sensitive: false, label: `生成并保存「${args.path || ""}」` };
    }
    case "restore_from_trash":
      return { tag: "还原文件", opType: "restore", category: "write", sensitive: false, label: `从回收站还原「${args.name || args.trashId || ""}」` };
    case "move_to_trash": {
      const list = safeArr(args.paths);
      const preview = list.length <= 2 ? list.join("、") : `${list[0]} 等 ${list.length} 项`;
      return { tag: "移入回收站", opType: "trash", category: "write", sensitive: true, label: `将 ${preview} 移入回收站（可恢复）` };
    }
    case "create_share_link":
      return { tag: "创建分享", opType: "share", category: "write", sensitive: true, label: `为「${args.path || ""}」创建 ${Math.min(30, Math.max(1, Number(args.expireDays) || 7))} 天分享链接` };
    case "revoke_share":
      return { tag: "撤销分享", opType: "share", category: "write", sensitive: true, label: `撤销分享链接「${args.path || args.shareId || ""}」` };
    default:
      return { tag: "工具", category: "read", label: toolName };
  }
}

function requiresApprovalForTool(toolName, permissionMode) {
  if (!ALL_WRITE_TOOLS.has(toolName)) return false;
  if (permissionMode === "review") return true;
  if (permissionMode === "auto") return SENSITIVE_WRITE_TOOLS.has(toolName);
  return false; // turbo: runs sandboxed tools automatically (still obeys all 5 permanent redlines)
}

function createAgentRuntime(deps) {
  const {
    req,
    userId,
    userDir,
    userFilesRoot,
    findLockedFolderForRequest,
    extractDocumentText,
    readImageForAiVision,
    isVisionImageFile,
    moveToTrash,
    restoreTrashItem,
    listTrashForAgent,
    getStarredSet,
    setStarredBatch,
    createShareForAgent,
    deleteShareForAgent,
    listSharesForAgent,
    moveFileSafe,
    safeName,
    withKeyedLock,
    safeAtomicWriteJson,
    aiConfig,
    aiProvider,
  } = deps;

  const txDir = path.join(userDir, ".agent_tx");

  function resolveSandboxedPath(rawRel, { allowRoot = false, checkLock = true } = {}) {
    const rel = normalizeDriveRelPath(rawRel);
    if (!rel && !allowRoot) {
      throw Object.assign(new Error("目标路径不能为空"), { status: 400, code: "INVALID_PATH" });
    }
    const abs = path.resolve(userFilesRoot, rel);
    const rootResolved = path.resolve(userFilesRoot);
    if (abs !== rootResolved && !abs.startsWith(rootResolved + path.sep)) {
      throw Object.assign(new Error("安全拦截：越界访问被拒绝"), { status: 403, code: "PATH_TRAVERSAL_BLOCKED" });
    }
    if (checkLock && rel) {
      const locked = findLockedFolderForRequest(req, rel, true);
      if (locked) {
        throw Object.assign(new Error(`安全隔离：加密文件夹「${locked}」未解锁，智能体严禁访问或修改`), {
          status: 403,
          code: "FOLDER_LOCKED",
        });
      }
    }
    return { rel, abs };
  }

  async function ensureNonOverwritingTarget(targetDirRel, desiredName) {
    const cleanName = safeName(desiredName);
    if (!cleanName) throw Object.assign(new Error("无效文件名"), { status: 400 });
    const parsed = path.parse(cleanName);
    let candidateName = cleanName;
    let candidateRel = targetDirRel ? `${targetDirRel}/${candidateName}` : candidateName;
    let { abs } = resolveSandboxedPath(candidateRel, { checkLock: true });

    let idx = 2;
    while (fs.existsSync(abs) && idx <= 99) {
      candidateName = `${parsed.name}_${idx}${parsed.ext}`;
      candidateRel = targetDirRel ? `${targetDirRel}/${candidateName}` : candidateName;
      ({ abs } = resolveSandboxedPath(candidateRel, { checkLock: true }));
      idx += 1;
    }
    if (fs.existsSync(abs)) {
      candidateName = `${parsed.name}_${Date.now()}${parsed.ext}`;
      candidateRel = targetDirRel ? `${targetDirRel}/${candidateName}` : candidateName;
      ({ abs } = resolveSandboxedPath(candidateRel, { checkLock: true }));
    }
    return { name: candidateName, rel: candidateRel, abs };
  }

  async function hashFileSha256(absPath) {
    return new Promise((resolve, reject) => {
      const hash = crypto.createHash("sha256");
      const stream = fs.createReadStream(absPath);
      stream.on("data", (chunk) => hash.update(chunk));
      stream.on("end", () => resolve(hash.digest("hex")));
      stream.on("error", reject);
    });
  }

  async function walkSafeFiles(startRel = "", { maxDepth = 4, maxItems = 400 } = {}) {
    const { rel: baseRel, abs: baseAbs } = resolveSandboxedPath(startRel, { allowRoot: true, checkLock: true });
    const items = [];
    let skippedLockedCount = 0;
    let truncated = false;

    const queue = [{ rel: baseRel, abs: baseAbs, depth: 0 }];
    while (queue.length > 0 && items.length < maxItems) {
      const cur = queue.shift();
      let entries = [];
      try {
        entries = await fsp.readdir(cur.abs, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of entries) {
        if (isHiddenSystemEntry(entry.name)) continue;
        const childRel = cur.rel ? `${cur.rel}/${entry.name}` : entry.name;
        const childAbs = path.join(cur.abs, entry.name);
        if (entry.isDirectory()) {
          if (findLockedFolderForRequest(req, childRel, true)) {
            skippedLockedCount += 1;
            continue;
          }
          const st = await fsp.stat(childAbs).catch(() => null);
          items.push({
            path: childRel,
            name: entry.name,
            type: "folder",
            size: 0,
            mtime: st ? st.mtime.toISOString() : "",
          });
          if (items.length >= maxItems) { truncated = true; break; }
          if (cur.depth < maxDepth) {
            queue.push({ rel: childRel, abs: childAbs, depth: cur.depth + 1 });
          }
        } else if (entry.isFile()) {
          const st = await fsp.stat(childAbs).catch(() => null);
          if (!st) continue;
          items.push({
            path: childRel,
            name: entry.name,
            type: "file",
            ext: path.extname(entry.name).toLowerCase(),
            size: st.size,
            sizeText: formatBytesShort(st.size),
            mtime: st.mtime.toISOString(),
            abs: childAbs,
          });
          if (items.length >= maxItems) { truncated = true; break; }
        }
      }
    }
    return { items, skippedLockedCount, truncated };
  }

  async function executeReadOnlyTool(toolName, args = {}, { modelId = "", signal = null } = {}) {
    if (toolName === "list_directory") {
      const recursive = Boolean(args.recursive);
      const { rel, abs } = resolveSandboxedPath(args.path || "", { allowRoot: true, checkLock: true });
      const st = await fsp.stat(abs).catch(() => null);
      if (!st || !st.isDirectory()) {
        return { ok: false, error: `目录不存在：${rel || "全部文件"}` };
      }
      if (recursive) {
        const res = await walkSafeFiles(rel, { maxDepth: 3, maxItems: 200 });
        return {
          ok: true,
          path: rel || "全部文件",
          count: res.items.length,
          skippedLockedFolders: res.skippedLockedCount,
          truncated: res.truncated,
          items: res.items.map(({ abs: _a, ...rest }) => rest),
        };
      }
      const entries = await fsp.readdir(abs, { withFileTypes: true });
      const list = [];
      let skippedLockedFolders = 0;
      for (const entry of entries) {
        if (isHiddenSystemEntry(entry.name)) continue;
        const childRel = rel ? `${rel}/${entry.name}` : entry.name;
        if (entry.isDirectory() && findLockedFolderForRequest(req, childRel, true)) {
          skippedLockedFolders += 1;
          continue;
        }
        const cst = await fsp.stat(path.join(abs, entry.name)).catch(() => null);
        if (!cst) continue;
        list.push({
          path: childRel,
          name: entry.name,
          type: entry.isDirectory() ? "folder" : "file",
          ext: entry.isFile() ? path.extname(entry.name).toLowerCase() : "",
          size: entry.isFile() ? cst.size : 0,
          sizeText: entry.isFile() ? formatBytesShort(cst.size) : "",
          mtime: cst.mtime.toISOString(),
        });
        if (list.length >= 200) break;
      }
      return { ok: true, path: rel || "全部文件", count: list.length, skippedLockedFolders, items: list };
    }

    if (toolName === "search_files") {
      const query = String(args.query || "").trim().toLowerCase();
      const exts = Array.isArray(args.extensions)
        ? new Set(args.extensions.map((e) => (String(e || "").startsWith(".") ? String(e).toLowerCase() : `.${String(e || "").toLowerCase()}`)))
        : null;
      const minSize = Number(args.minSizeBytes) || 0;
      const limit = Math.min(100, Math.max(1, Number(args.limit) || 40));
      const { items, skippedLockedCount } = await walkSafeFiles("", { maxDepth: 5, maxItems: 800 });
      const matched = items.filter((it) => {
        if (query && !it.name.toLowerCase().includes(query) && !it.path.toLowerCase().includes(query)) return false;
        if (exts && exts.size > 0 && (it.type !== "file" || !exts.has(it.ext))) return false;
        if (minSize > 0 && (it.type !== "file" || it.size < minSize)) return false;
        return true;
      });
      return {
        ok: true,
        totalMatched: matched.length,
        skippedLockedFolders: skippedLockedCount,
        items: matched.slice(0, limit).map(({ abs: _a, ...rest }) => rest),
      };
    }

    if (toolName === "read_document") {
      const { rel, abs } = resolveSandboxedPath(args.path, { checkLock: true });
      const st = await fsp.stat(abs).catch(() => null);
      if (!st || !st.isFile()) return { ok: false, error: `文件不存在：${rel}` };
      const text = await extractDocumentText(abs, st);
      const raw = String(text || "").trim();
      if (!raw) {
        return {
          ok: true,
          path: rel,
          sizeText: formatBytesShort(st.size),
          content: "",
          note: isVisionImageFile(abs) ? "该文件为图片，请改用 inspect_images 工具直读原图画面。" : "未能提取文本内容。",
        };
      }
      const reqOffset = Math.max(0, Math.floor(Number(args.offset) || 0));
      const reqMax = Math.max(1000, Math.min(MAX_READ_DOC_CHARS_CAP, Math.floor(Number(args.maxChars) || MAX_READ_DOC_CHARS)));
      const startOffset = Math.min(reqOffset, raw.length);
      const endOffset = Math.min(raw.length, startOffset + reqMax);
      const hasMore = endOffset < raw.length;
      const slice = raw.slice(startOffset, endOffset);
      return {
        ok: true,
        path: rel,
        sizeText: formatBytesShort(st.size),
        totalChars: raw.length,
        startOffset,
        endOffset,
        hasMore,
        nextOffset: hasMore ? endOffset : null,
        truncated: hasMore,
        content: hasMore ? `${slice}\n...（当前已读至第 ${endOffset}/${raw.length} 字，如需继续阅读后文请传 offset=${endOffset}）` : slice,
      };
    }

    if (toolName === "inspect_images") {
      const reqPaths = Array.isArray(args.paths) ? args.paths.slice(0, MAX_AGENT_VISION_IMAGES) : [];
      if (!reqPaths.length) return { ok: false, error: "请提供至少 1 张图片路径" };
      const images = [];
      const skipped = [];
      for (let i = 0; i < reqPaths.length; i += 1) {
        const { rel, abs } = resolveSandboxedPath(reqPaths[i], { checkLock: true });
        const st = await fsp.stat(abs).catch(() => null);
        if (!st || !st.isFile() || !isVisionImageFile(abs)) {
          skipped.push({ path: rel, reason: "非支持的图片文件或不存在" });
          continue;
        }
        if (st.size > MAX_AGENT_VISION_IMAGE_BYTES) {
          skipped.push({ path: rel, reason: `图片体积 ${formatBytesShort(st.size)} 超过单图上限 25MB` });
          continue;
        }
        const img = await readImageForAiVision(abs, st, rel, i + 1);
        if (img) images.push(img);
        else skipped.push({ path: rel, reason: "图片读取或压缩解码失败（可能文件已损坏）" });
      }
      if (!images.length) {
        return { ok: false, error: "没有可识别的有效图片", skipped };
      }
      const question = String(args.question || "请逐张准确提取每张图片中的关键文字、标题、日期、金额、机构名称与主体内容，按图片路径分条列出。").trim();
      const visionOut = await aiProvider.callAiChat({
        config: aiConfig,
        modelId: modelId || aiConfig.model,
        mode: "item",
        context: `图片清单：\n${images.map((im, idx) => `${idx + 1}. ${im.name}${im.compressed ? "（已高清无损缩放适配）" : ""}`).join("\n")}`,
        messages: [{ role: "user", content: question }],
        images,
        webSearchEnabled: false,
        thinkingEnabled: false,
        reasoningEffort: "off",
        timeoutMs: Math.min(AGENT_STEP_TIMEOUT_MS, 75000),
      });
      return {
        ok: true,
        analyzedCount: images.length,
        analyzedPaths: images.map((im) => im.name),
        compressedCount: images.filter((im) => im.compressed).length,
        skipped,
        visionModel: visionOut.modelLabel || visionOut.model,
        extractedResult: visionOut.text || "",
      };
    }

    if (toolName === "list_shares") {
      if (typeof listSharesForAgent !== "function") {
        return { ok: false, error: "当前服务版本暂未启用分享列表查询能力" };
      }
      const includeExpired = args.includeExpired !== false;
      const items = await listSharesForAgent(userId, req, { includeExpired });
      return {
        ok: true,
        count: items.length,
        shares: items,
      };
    }

    if (toolName === "list_trash") {
      if (typeof listTrashForAgent !== "function") {
        return { ok: false, error: "当前服务版本暂未启用回收站查询能力" };
      }
      const q = String(args.query || "").trim().toLowerCase();
      const all = await listTrashForAgent(userId);
      const filtered = q
        ? all.filter((it) => String(it.name || "").toLowerCase().includes(q) || String(it.originalRelPath || "").toLowerCase().includes(q))
        : all;
      return {
        ok: true,
        totalCount: all.length,
        matchedCount: filtered.length,
        items: filtered.slice(0, 60).map((it) => ({
          trashId: it.id,
          name: it.name,
          originalPath: it.originalRelPath,
          isDirectory: Boolean(it.isDirectory || it.type === "folder"),
          size: Number(it.size) || 0,
          sizeText: formatBytesShort(it.size || 0),
          deletedAt: it.deletedAt || "",
        })),
      };
    }

    if (toolName === "analyze_storage") {
      const findDuplicates = args.findDuplicates !== false;
      const topN = Math.min(30, Math.max(3, Number(args.topLargest) || 15));
      const { items, skippedLockedCount } = await walkSafeFiles("", { maxDepth: 6, maxItems: 1000 });
      const files = items.filter((it) => it.type === "file");
      const folders = items.filter((it) => it.type === "folder");
      let totalBytes = 0;
      const byCategory = { 文档: { count: 0, bytes: 0 }, 图片: { count: 0, bytes: 0 }, 视频: { count: 0, bytes: 0 }, 压缩包: { count: 0, bytes: 0 }, 其他: { count: 0, bytes: 0 } };
      for (const f of files) {
        totalBytes += f.size;
        if ([".doc", ".docx", ".pdf", ".xls", ".xlsx", ".ppt", ".pptx", ".md", ".txt", ".csv"].includes(f.ext)) {
          byCategory.文档.count += 1; byCategory.文档.bytes += f.size;
        } else if ([".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp", ".svg"].includes(f.ext)) {
          byCategory.图片.count += 1; byCategory.图片.bytes += f.size;
        } else if ([".mp4", ".mov", ".mkv", ".avi", ".webm"].includes(f.ext)) {
          byCategory.视频.count += 1; byCategory.视频.bytes += f.size;
        } else if ([".zip", ".rar", ".7z", ".tar", ".gz"].includes(f.ext)) {
          byCategory.压缩包.count += 1; byCategory.压缩包.bytes += f.size;
        } else {
          byCategory.其他.count += 1; byCategory.其他.bytes += f.size;
        }
      }
      const largest = [...files]
        .sort((a, b) => b.size - a.size)
        .slice(0, topN)
        .map((f) => ({ path: f.path, size: f.size, sizeText: f.sizeText, mtime: f.mtime }));

      const duplicateGroups = [];
      if (findDuplicates) {
        const bySize = new Map();
        for (const f of files) {
          if (f.size <= 0 || f.size > 100 * 1024 * 1024) continue;
          if (!bySize.has(f.size)) bySize.set(f.size, []);
          bySize.get(f.size).push(f);
        }
        for (const [sizeVal, group] of bySize.entries()) {
          if (group.length < 2) continue;
          const byHash = new Map();
          for (const f of group) {
            if (signal?.aborted) break;
            const h = await hashFileSha256(f.abs).catch(() => "");
            if (!h) continue;
            if (!byHash.has(h)) byHash.set(h, []);
            byHash.get(h).push(f.path);
          }
          for (const paths of byHash.values()) {
            if (paths.length >= 2) {
              duplicateGroups.push({
                size: sizeVal,
                sizeText: formatBytesShort(sizeVal),
                paths,
              });
            }
          }
          if (duplicateGroups.length >= 25) break;
        }
      }

      return {
        ok: true,
        totalFolders: folders.length,
        totalFiles: files.length,
        totalBytes,
        totalSizeText: formatBytesShort(totalBytes),
        skippedLockedFolders: skippedLockedCount,
        categories: Object.fromEntries(
          Object.entries(byCategory).map(([k, v]) => [k, { count: v.count, sizeText: formatBytesShort(v.bytes) }])
        ),
        largestFiles: largest,
        duplicateGroups,
      };
    }

    if (toolName === "get_file_metadata") {
      const { rel, abs } = resolveSandboxedPath(args.path, { allowRoot: true, checkLock: true });
      const st = await fsp.stat(abs).catch(() => null);
      if (!st) return { ok: false, error: `路径不存在：${rel || "全部文件"}` };
      const starredSet = await getStarredSet(userId);
      let childCount = 0;
      if (st.isDirectory()) {
        const entries = await fsp.readdir(abs).catch(() => []);
        childCount = entries.filter((n) => !isHiddenSystemEntry(n)).length;
      }
      return {
        ok: true,
        path: rel || "全部文件",
        type: st.isDirectory() ? "folder" : "file",
        size: st.isFile() ? st.size : 0,
        sizeText: st.isFile() ? formatBytesShort(st.size) : "",
        mtime: st.mtime.toISOString(),
        starred: Boolean(rel && starredSet.has(rel)),
        ...(st.isDirectory() ? { childCount } : {}),
      };
    }

    return { ok: false, error: `未知只读工具：${toolName}` };
  }

  async function executeWriteTool(toolName, args = {}, txOps = []) {
    if (toolName === "create_folder") {
      const { rel, abs } = resolveSandboxedPath(args.path, { checkLock: true });
      const existed = fs.existsSync(abs);
      if (!existed) {
        await fsp.mkdir(abs, { recursive: true });
        txOps.push({ type: "create_folder", rel });
      }
      return {
        ok: true,
        path: rel,
        created: !existed,
        changedPaths: [rel],
        message: existed ? `目录「${rel}」已存在` : `已新建目录「${rel}」`,
      };
    }

    if (toolName === "move_items") {
      const rawPaths = Array.isArray(args.paths) ? args.paths : [];
      if (!rawPaths.length) return { ok: false, error: "未指定要移动的项目" };
      const { rel: targetDirRel, abs: targetDirAbs } = resolveSandboxedPath(args.targetDir || "", { allowRoot: true, checkLock: true });
      const targetDirExisted = fs.existsSync(targetDirAbs);
      if (!targetDirExisted && targetDirRel) {
        await fsp.mkdir(targetDirAbs, { recursive: true });
        txOps.push({ type: "create_folder", rel: targetDirRel });
      }
      const moved = [];
      const errors = [];
      for (const rawItem of rawPaths) {
        try {
          const { rel: srcRel, abs: srcAbs } = resolveSandboxedPath(rawItem, { checkLock: true });
          const st = await fsp.stat(srcAbs).catch(() => null);
          if (!st) { errors.push(`${srcRel}: 不存在`); continue; }
          if (st.isDirectory() && targetDirRel && (targetDirRel === srcRel || targetDirRel.startsWith(`${srcRel}/`))) {
            errors.push(`${srcRel}: 不能移动到自身子目录`);
            continue;
          }
          const srcParent = srcRel.includes("/") ? srcRel.slice(0, srcRel.lastIndexOf("/")) : "";
          if (srcParent === targetDirRel) {
            moved.push({ from: srcRel, to: srcRel, skipped: true });
            continue;
          }
          const dest = await ensureNonOverwritingTarget(targetDirRel, path.basename(srcRel));
          await moveFileSafe(srcAbs, dest.abs);
          txOps.push({ type: "move", from: srcRel, to: dest.rel });
          moved.push({ from: srcRel, to: dest.rel });
        } catch (err) {
          errors.push(`${rawItem}: ${err.message}`);
        }
      }
      return {
        ok: moved.length > 0 || errors.length === 0,
        movedCount: moved.filter((m) => !m.skipped).length,
        moved,
        errors,
        changedPaths: moved.map((m) => m.to),
      };
    }

    if (toolName === "copy_items") {
      const rawPaths = Array.isArray(args.paths) ? args.paths : [];
      if (!rawPaths.length) return { ok: false, error: "未指定要复制的项目" };
      const { rel: targetDirRel, abs: targetDirAbs } = resolveSandboxedPath(args.targetDir || "", { allowRoot: true, checkLock: true });
      if (!fs.existsSync(targetDirAbs) && targetDirRel) {
        await fsp.mkdir(targetDirAbs, { recursive: true });
        txOps.push({ type: "create_folder", rel: targetDirRel });
      }
      const copied = [];
      const errors = [];
      for (const rawItem of rawPaths) {
        try {
          const { rel: srcRel, abs: srcAbs } = resolveSandboxedPath(rawItem, { checkLock: true });
          const st = await fsp.stat(srcAbs).catch(() => null);
          if (!st) { errors.push(`${srcRel}: 不存在`); continue; }
          const dest = await ensureNonOverwritingTarget(targetDirRel, path.basename(srcRel));
          await fsp.cp(srcAbs, dest.abs, { recursive: st.isDirectory(), errorOnExist: true });
          txOps.push({ type: "create_file_or_copy", rel: dest.rel });
          copied.push({ from: srcRel, to: dest.rel });
        } catch (err) {
          errors.push(`${rawItem}: ${err.message}`);
        }
      }
      return {
        ok: copied.length > 0 || errors.length === 0,
        copiedCount: copied.length,
        copied,
        errors,
        changedPaths: copied.map((c) => c.to),
      };
    }

    if (toolName === "rename_item") {
      const { rel: srcRel, abs: srcAbs } = resolveSandboxedPath(args.path, { checkLock: true });
      const st = await fsp.stat(srcAbs).catch(() => null);
      if (!st) return { ok: false, error: `原路径不存在：${srcRel}` };
      const parentRel = srcRel.includes("/") ? srcRel.slice(0, srcRel.lastIndexOf("/")) : "";
      const cleanNew = safeName(args.newName || "");
      if (!cleanNew || cleanNew.includes("/") || cleanNew.includes("\\")) {
        return { ok: false, error: "无效的新文件名" };
      }
      const dest = await ensureNonOverwritingTarget(parentRel, cleanNew);
      if (dest.rel === srcRel) {
        return { ok: true, from: srcRel, to: srcRel, unchanged: true, changedPaths: [] };
      }
      await moveFileSafe(srcAbs, dest.abs);
      txOps.push({ type: "move", from: srcRel, to: dest.rel });
      return {
        ok: true,
        from: srcRel,
        to: dest.rel,
        changedPaths: [dest.rel],
      };
    }

    if (toolName === "toggle_star") {
      const rawPaths = Array.isArray(args.paths) ? args.paths : [];
      const starred = Boolean(args.starred);
      const validPaths = [];
      for (const p of rawPaths) {
        const { rel, abs } = resolveSandboxedPath(p, { checkLock: true });
        if (fs.existsSync(abs)) validPaths.push(rel);
      }
      if (!validPaths.length) return { ok: false, error: "未找到有效的目标文件" };
      const prevSet = await getStarredSet(userId);
      const prevStates = validPaths.map((rel) => ({ rel, prevStarred: prevSet.has(rel) }));
      await setStarredBatch(userId, validPaths, starred);
      txOps.push({ type: "star", items: prevStates });
      return {
        ok: true,
        count: validPaths.length,
        starred,
        paths: validPaths,
        changedPaths: validPaths,
      };
    }

    if (toolName === "generate_file") {
      const requestedRel = normalizeDriveRelPath(args.path || "");
      if (!requestedRel) return { ok: false, error: "请提供要生成的文件路径" };
      const ext = path.extname(requestedRel).toLowerCase();
      if (!ALLOWED_GENERATED_EXTS.has(ext)) {
        return { ok: false, error: `暂仅支持生成以下格式：${[...ALLOWED_GENERATED_EXTS].join(" / ")}` };
      }
      const parentRel = requestedRel.includes("/") ? requestedRel.slice(0, requestedRel.lastIndexOf("/")) : "";
      const fileName = path.basename(requestedRel);
      const { abs: parentAbs } = resolveSandboxedPath(parentRel, { allowRoot: true, checkLock: true });
      if (parentRel && !fs.existsSync(parentAbs)) {
        await fsp.mkdir(parentAbs, { recursive: true });
        txOps.push({ type: "create_folder", rel: parentRel });
      }
      const dest = await ensureNonOverwritingTarget(parentRel, fileName);
      const resolveDriveImage = async (rawImgPath) => {
        try {
          const { rel: imgRel, abs: imgAbs } = resolveSandboxedPath(rawImgPath, { checkLock: true });
          const st = await fsp.stat(imgAbs).catch(() => null);
          if (!st || !st.isFile() || !isVisionImageFile(imgAbs) || st.size > MAX_AGENT_VISION_IMAGE_BYTES) return null;
          const img = await readImageForAiVision(imgAbs, st, imgRel, 1);
          if (!img || !img.base64) return null;
          return {
            buffer: Buffer.from(img.base64, "base64"),
            mimeType: img.mimeType || "image/jpeg",
            dataUrl: img.dataUrl,
          };
        } catch {
          return null;
        }
      };
      const buffer = await buildAgentDocumentBuffer(dest.name, {
        title: args.title || path.parse(dest.name).name,
        subtitle: args.subtitle || "",
        theme: args.theme || "",
        style: args.style || "",
        content: args.content || "",
        headers: args.headers || null,
        rows: args.rows || null,
        sheets: args.sheets || null,
        slides: Array.isArray(args.slides) ? args.slides : null,
        images: Array.isArray(args.images) ? args.images : null,
        charts: Array.isArray(args.charts) ? args.charts : null,
        resolveDriveImage,
      });
      await fsp.writeFile(dest.abs, buffer);
      txOps.push({ type: "create_file_or_copy", rel: dest.rel });
      return {
        ok: true,
        path: dest.rel,
        name: dest.name,
        size: buffer.length,
        sizeText: formatBytesShort(buffer.length),
        createdFile: { path: dest.rel, name: dest.name, size: buffer.length, sizeText: formatBytesShort(buffer.length) },
        changedPaths: [dest.rel],
      };
    }

    if (toolName === "restore_from_trash") {
      const trashId = String(args.trashId || "").trim();
      if (!trashId) return { ok: false, error: "请提供要恢复的回收站项目 ID（trashId）" };
      const restored = await restoreTrashItem(userId, trashId);
      const restoredPath = restored?.restoredPath || "";
      if (restoredPath) {
        txOps.push({ type: "restore_trash", rel: restoredPath });
      }
      return {
        ok: true,
        trashId,
        restoredPath,
        name: restored?.name || path.basename(restoredPath),
        changedPaths: restoredPath ? [restoredPath] : [],
      };
    }

    if (toolName === "revoke_share") {
      const shareId = String(args.shareId || "").trim();
      if (!shareId) return { ok: false, error: "请提供要撤销的分享 ID（shareId）" };
      if (typeof listSharesForAgent === "function") {
        const ownShares = await listSharesForAgent(userId, req, { includeExpired: true });
        if (!ownShares.some((s) => s.id === shareId)) {
          return { ok: false, error: `未找到属于当前账号的分享记录：${shareId}` };
        }
      }
      await deleteShareForAgent(userId, shareId);
      return {
        ok: true,
        shareId,
        revoked: true,
        changedPaths: args.path ? [normalizeDriveRelPath(args.path)] : [],
      };
    }

    if (toolName === "move_to_trash") {
      const rawPaths = Array.isArray(args.paths) ? args.paths : [];
      if (!rawPaths.length) return { ok: false, error: "未指定要移入回收站的项目" };
      const trashed = [];
      const errors = [];
      for (const rawItem of rawPaths) {
        try {
          const { rel, abs } = resolveSandboxedPath(rawItem, { checkLock: true });
          const st = await fsp.stat(abs).catch(() => null);
          if (!st) { errors.push(`${rel}: 不存在`); continue; }
          const trashRecord = await moveToTrash(userId, rel, abs, st);
          if (trashRecord?.id) {
            txOps.push({ type: "trash", trashId: trashRecord.id, originalPath: rel });
          }
          trashed.push({ path: rel, trashId: trashRecord?.id || "" });
        } catch (err) {
          errors.push(`${rawItem}: ${err.message}`);
        }
      }
      return {
        ok: trashed.length > 0 || errors.length === 0,
        trashedCount: trashed.length,
        trashed,
        errors,
        changedPaths: trashed.map((t) => t.path),
      };
    }

    if (toolName === "create_share_link") {
      const { rel, abs } = resolveSandboxedPath(args.path, { checkLock: true });
      const st = await fsp.stat(abs).catch(() => null);
      if (!st) return { ok: false, error: `路径不存在：${rel}` };
      const expireDays = Math.min(30, Math.max(1, Number(args.expireDays) || 7));
      const requireCode = args.requireCode !== false;
      const share = await createShareForAgent({
        req,
        relPath: rel,
        expireDays,
        requireCode,
      });
      if (share?.id) {
        txOps.push({ type: "share", shareId: share.id, path: rel });
      }
      return {
        ok: true,
        shareId: share.id,
        path: rel,
        url: share.url || `/s/${share.id}`,
        lanUrl: share.lanUrl || "",
        publicUrl: share.publicUrl || "",
        relativeUrl: share.relativeUrl || `/s/${share.id}`,
        code: share.code || "",
        expiresAt: share.expiresAt || "",
        changedPaths: [rel],
      };
    }

    return { ok: false, error: `未知写入工具：${toolName}` };
  }

  async function saveTransactionLog(txId, payload) {
    await fsp.mkdir(txDir, { recursive: true });
    const file = path.join(txDir, `${txId}.json`);
    await safeAtomicWriteJson(file, payload);
  }

  async function undoTransaction(txId) {
    const safeTxId = String(txId || "").replace(/[^a-zA-Z0-9_-]/g, "");
    if (!safeTxId) throw Object.assign(new Error("无效的撤销事务编号"), { status: 400 });
    const file = path.join(txDir, `${safeTxId}.json`);
    if (!fs.existsSync(file)) {
      throw Object.assign(new Error("未找到对应的操作记录或该记录不属于当前账号"), { status: 404 });
    }
    return withKeyedLock(`agent:${userId}`, async () => {
      const raw = await fsp.readFile(file, "utf8");
      const tx = JSON.parse(raw);
      if (tx.userId !== userId) {
        throw Object.assign(new Error("无权撤销其他账号的操作"), { status: 403 });
      }
      if (tx.undone) {
        return { ok: true, alreadyUndone: true, undoneCount: 0, message: "本次操作此前已完成撤销" };
      }

      const ops = Array.isArray(tx.ops) ? [...tx.ops].reverse() : [];
      const undone = [];
      const errors = [];

      for (const op of ops) {
        try {
          if (op.type === "move" && op.from && op.to) {
            const { abs: curAbs } = resolveSandboxedPath(op.to, { checkLock: true });
            const { abs: origAbs } = resolveSandboxedPath(op.from, { checkLock: true });
            if (fs.existsSync(curAbs)) {
              await fsp.mkdir(path.dirname(origAbs), { recursive: true });
              if (!fs.existsSync(origAbs)) {
                await moveFileSafe(curAbs, origAbs);
                undone.push(`还原位置：${op.to} → ${op.from}`);
              } else {
                const parentRel = op.from.includes("/") ? op.from.slice(0, op.from.lastIndexOf("/")) : "";
                const safeDest = await ensureNonOverwritingTarget(parentRel, path.basename(op.from));
                await moveFileSafe(curAbs, safeDest.abs);
                undone.push(`安全还原：${op.to} → ${safeDest.rel}`);
              }
            }
          } else if (op.type === "create_file_or_copy" && op.rel) {
            const { abs } = resolveSandboxedPath(op.rel, { checkLock: true });
            const st = await fsp.stat(abs).catch(() => null);
            if (st) {
              // Move AI-created file safely to trash instead of physical unlink
              await moveToTrash(userId, op.rel, abs, st);
              undone.push(`撤回新建文件至回收站：${op.rel}`);
            }
          } else if (op.type === "restore_trash" && op.rel) {
            const { abs } = resolveSandboxedPath(op.rel, { checkLock: true });
            const st = await fsp.stat(abs).catch(() => null);
            if (st) {
              await moveToTrash(userId, op.rel, abs, st);
              undone.push(`撤销还原（移回回收站）：${op.rel}`);
            }
          } else if (op.type === "create_folder" && op.rel) {
            const { abs } = resolveSandboxedPath(op.rel, { checkLock: true });
            if (fs.existsSync(abs)) {
              const children = await fsp.readdir(abs).catch(() => ["nonempty"]);
              if (children.length === 0) {
                await fsp.rmdir(abs);
                undone.push(`移除新建空目录：${op.rel}`);
              }
            }
          } else if (op.type === "trash" && op.trashId) {
            await restoreTrashItem(userId, op.trashId);
            undone.push(`从回收站恢复：${op.originalPath || op.trashId}`);
          } else if (op.type === "star" && Array.isArray(op.items)) {
            const toStar = op.items.filter((i) => i.prevStarred).map((i) => i.rel);
            const toUnstar = op.items.filter((i) => !i.prevStarred).map((i) => i.rel);
            if (toStar.length) await setStarredBatch(userId, toStar, true);
            if (toUnstar.length) await setStarredBatch(userId, toUnstar, false);
            undone.push(`恢复 ${op.items.length} 项星标状态`);
          } else if (op.type === "share" && op.shareId) {
            await deleteShareForAgent(userId, op.shareId);
            undone.push(`撤销分享链接：${op.path || op.shareId}`);
          }
        } catch (err) {
          errors.push(err.message);
        }
      }

      tx.undone = true;
      tx.undoneAt = new Date().toISOString();
      await safeAtomicWriteJson(file, tx);
      return {
        ok: true,
        txId: safeTxId,
        undoneCount: undone.length,
        undone,
        errors,
      };
    });
  }

  async function runAgentLoop({
    runId,
    messages,
    modelId,
    permissionMode,
    thinkingEnabled,
    reasoningEffort,
    emit,
    signal,
    txOps,
    createdFiles,
    changedPaths,
    stepsLog,
    startRound = 0,
    visionCandidates = [],
    modelCandidates = [],
    isVisionRun = false,
  }) {
    const tools = getAgentToolDefinitions();
    const taskStartedAt = Date.now();
    let finalText = "";
    let finalReasoning = "";
    let activeModelId = modelId;
    let activeCandidates = Array.isArray(modelCandidates) && modelCandidates.length
      ? modelCandidates
      : (Array.isArray(visionCandidates) && visionCandidates.length
          ? visionCandidates
          : (aiProvider.resolveTextCandidateChain ? aiProvider.resolveTextCandidateChain(aiConfig, modelId, 3).candidates : []));
    let activeCandIdx = Math.max(0, activeCandidates.findIndex((c) => c && c.id === activeModelId));
    let activeIsVision = Boolean(isVisionRun || (Array.isArray(visionCandidates) && visionCandidates.length > 0));
    const modelFailoverTrail = [];
    let lastModelLabel = "";
    let lastEffort = aiProvider.normalizeReasoningEffort(reasoningEffort, thinkingEnabled);

    const consumePendingSteer = (roundIdx) => {
      const runEntry = activeRuns.get(String(runId || ""));
      if (!runEntry || !Array.isArray(runEntry.steerQueue) || runEntry.steerQueue.length === 0) {
        return false;
      }
      const batch = runEntry.steerQueue.splice(0, runEntry.steerQueue.length);
      const steerTexts = [];
      const steerImages = [];
      for (const item of batch) {
        if (item.prompt) steerTexts.push(item.prompt);
        if (Array.isArray(item.images)) {
          for (const im of item.images) {
            if (steerImages.length < MAX_AGENT_VISION_IMAGES) steerImages.push(im);
          }
        }
      }
      const mergedPrompt = steerTexts.join("\n").trim() || (steerImages.length ? "请结合我中途补充的附图内容调整接下来的操作。" : "");
      if (!mergedPrompt && !steerImages.length) return false;

      let steerContent = `[用户中途补充指令，请结合此前已完成步骤立即采纳并调整后续操作]\n${mergedPrompt}`;
      if (steerImages.length > 0) {
        const visionChain = aiProvider.resolveVisionCandidateChain(aiConfig, activeModelId, 3);
        if (visionChain.supported && visionChain.candidates.length) {
          activeCandidates = visionChain.candidates;
          activeCandIdx = 0;
          activeIsVision = true;
          activeModelId = activeCandidates[0].id;
          if (visionChain.autoSwitched) {
            const switchedLabel = activeCandidates[0].label || activeCandidates[0].id;
            emit({
              type: "thinking",
              round: roundIdx + 1,
              message: `中途补充含 ${steerImages.length} 张附图，已自动协同视觉模型（${switchedLabel}）继续执行...`,
            });
          }
          steerContent = [
            { type: "text", text: steerContent },
            ...steerImages.map((img) => ({
              type: "image_url",
              image_url: { url: img.dataUrl },
            })),
          ];
        } else {
          steerContent += `\n\n[系统提示：用户中途补充了 ${steerImages.length} 张图片，但当前模型通道不支持多模态视觉输入。]`;
        }
      }
      messages.push({ role: "user", content: steerContent });
      const preview = mergedPrompt.length > 48 ? `${mergedPrompt.slice(0, 48)}…` : mergedPrompt;
      const steerStep = {
        id: `st_steer_${Date.now()}_${Math.random().toString(36).slice(2, 5)}`,
        tool: "user_steer",
        tag: "中途补充",
        label: preview || `补充了 ${steerImages.length} 张图片`,
        category: "read",
        status: "done",
        durationMs: 0,
        detail: batch.length > 1 ? `合并 ${batch.length} 条中途指令` : "已实时注入上下文",
      };
      stepsLog.push(steerStep);
      emit({
        type: "steer_applied",
        round: roundIdx + 1,
        count: batch.length,
        preview,
        step: steerStep,
        message: `💬 已接收中途补充指令，正在调整后续步骤...`,
      });
      return true;
    };

    for (let round = startRound; round < MAX_AGENT_ROUNDS; round += 1) {
      if (signal.aborted) {
        throw Object.assign(new Error("任务已由用户手动中止"), { status: 499, code: "AGENT_ABORTED" });
      }
      if (Date.now() - taskStartedAt > AGENT_TOTAL_TIMEOUT_MS) {
        throw Object.assign(new Error("智能体任务总耗时超过 6 分钟已自动中止以保护系统稳定。"), {
          status: 504,
          code: "AI_TIMEOUT",
        });
      }

      if (round > startRound) {
        consumePendingSteer(round);
      }

      emit({
        type: "thinking",
        round: round + 1,
        message: round === 0 ? "智能体正在分析任务并规划操作步骤..." : `智能体正在执行第 ${round + 1} 轮分析与规划...`,
      });

      let stepRes = null;
      while (true) {
        try {
          stepRes = await aiProvider.callAiWithTools({
            config: aiConfig,
            modelId: activeModelId,
            messages,
            tools,
            thinkingEnabled,
            reasoningEffort: lastEffort,
            timeoutMs: AGENT_STEP_TIMEOUT_MS,
            signal,
            onReasoningDelta: (delta) => {
              emit({ type: "reasoning_delta", round: round + 1, delta });
            },
            onTextDelta: (delta) => {
              emit({ type: "text_delta", round: round + 1, delta });
            },
          });
          break;
        } catch (stepErr) {
          const checkFailover = typeof aiProvider.isModelFailoverError === "function"
            ? aiProvider.isModelFailoverError(stepErr, { hasImages: activeIsVision })
            : aiProvider.isVisionFailoverError(stepErr);
          const canFailover =
            Array.isArray(activeCandidates) &&
            activeCandIdx + 1 < activeCandidates.length &&
            checkFailover;
          if (!canFailover) {
            throw stepErr;
          }
          const failedEntry = activeCandidates[activeCandIdx] || { id: activeModelId, label: activeModelId };
          const nextEntry = activeCandidates[activeCandIdx + 1];
          const reason = typeof aiProvider.formatModelFailoverReason === "function"
            ? aiProvider.formatModelFailoverReason(stepErr, { hasImages: activeIsVision })
            : aiProvider.formatVisionFailoverReason(stepErr);
          modelFailoverTrail.push({
            fromId: failedEntry.id,
            fromLabel: failedEntry.label || failedEntry.id,
            reason,
          });
          activeCandIdx += 1;
          activeModelId = nextEntry.id;
          emit({
            type: "thinking",
            round: round + 1,
            message: `${activeIsVision ? "视觉模型" : "AI 模型"} ${failedEntry.label || failedEntry.id} 不可用（${reason}），已自动切换至 ${nextEntry.label || nextEntry.id} 继续执行...`,
          });
        }
      }

      lastModelLabel = stepRes.modelLabel || stepRes.model || lastModelLabel;
      lastEffort = stepRes.reasoningEffort || lastEffort;
      if (stepRes.reasoning) {
        finalReasoning += (finalReasoning ? "\n\n" : "") + stepRes.reasoning;
      }

      messages.push(stepRes.rawAssistantMessage);

      // No tool calls -> check if user injected a mid-run steer right before completion!
      if (!Array.isArray(stepRes.toolCalls) || stepRes.toolCalls.length === 0) {
        if (round + 1 < MAX_AGENT_ROUNDS && consumePendingSteer(round + 1)) {
          continue;
        }
        const runEntry = activeRuns.get(String(runId || ""));
        if (runEntry) runEntry.acceptingSteer = false;
        finalText = stepRes.text || "已完成全部操作。";
        break;
      }

      // Split tool calls into read-only vs write
      const writeCalls = stepRes.toolCalls.filter((tc) => ALL_WRITE_TOOLS.has(tc.name));
      const readCalls = stepRes.toolCalls.filter((tc) => !ALL_WRITE_TOOLS.has(tc.name));

      // Execute read-only calls with controlled concurrency (max 3) and deterministic output ordering
      if (readCalls.length > 0) {
        const readOutcomes = await runWithConcurrency(readCalls, MAX_READ_ONLY_CONCURRENCY, async (tc, idx) => {
          if (signal.aborted) {
            throw Object.assign(new Error("任务已由用户手动中止"), { status: 499, code: "AGENT_ABORTED" });
          }
          const meta = describeToolAction(tc.name, tc.arguments);
          const stepId = `st_${Date.now()}_${idx}_${Math.random().toString(36).slice(2, 6)}`;
          const stStart = Date.now();
          emit({ type: "step_start", stepId, tool: tc.name, tag: meta.tag, label: meta.label, category: "read" });

          let result;
          try {
            result = await executeReadOnlyTool(tc.name, tc.arguments, { modelId: activeModelId, signal });
          } catch (err) {
            result = { ok: false, error: err.message || "执行失败", code: err.code || "" };
          }
          const durationMs = Date.now() - stStart;
          const stepSummary = {
            id: stepId,
            tool: tc.name,
            tag: meta.tag,
            label: meta.label,
            category: "read",
            status: result.ok === false ? "error" : "done",
            durationMs,
            detail: result.error || (result.skippedLockedFolders ? `自动跳过 ${result.skippedLockedFolders} 个加密目录` : ""),
          };
          emit({ type: "step_done", ...stepSummary });
          return { tc, result, stepSummary };
        });

        for (const item of readOutcomes) {
          if (!item) continue;
          stepsLog.push(item.stepSummary);
          messages.push({
            role: "tool",
            tool_call_id: item.tc.id,
            name: item.tc.name,
            content: JSON.stringify(item.result),
          });
        }
      }

      if (!writeCalls.length) {
        continue;
      }

      if (writeCalls.length > MAX_WRITE_ACTIONS_PER_BATCH) {
        throw Object.assign(
          new Error(`单批次写入操作共 ${writeCalls.length} 项，超过安全上限 ${MAX_WRITE_ACTIONS_PER_BATCH} 项，请缩小整理范围或分批处理。`),
          { status: 400, code: "AGENT_BATCH_LIMIT" }
        );
      }

      // Check whether any write call requires user approval under current permissionMode
      const needsApproval = writeCalls.some((tc) => requiresApprovalForTool(tc.name, permissionMode));
      if (needsApproval) {
        pruneExpiredPlans();
        const planId = `plan_${Date.now()}_${crypto.randomBytes(4).toString("hex")}`;
        const actions = writeCalls.map((tc, idx) => {
          const meta = describeToolAction(tc.name, tc.arguments);
          return {
            actionId: `act_${idx + 1}`,
            toolCallId: tc.id,
            tool: tc.name,
            tag: meta.tag,
            opType: meta.opType || "write",
            label: meta.label,
            sensitive: Boolean(meta.sensitive),
            args: tc.arguments,
          };
        });

        const runEntry = activeRuns.get(String(runId || ""));
        if (runEntry) runEntry.acceptingSteer = false;

        pendingPlans.set(planId, {
          planId,
          userId,
          createdAt: Date.now(),
          modelId: activeModelId,
          modelCandidates: activeCandidates,
          isVisionRun: activeIsVision,
          permissionMode,
          thinkingEnabled,
          reasoningEffort: lastEffort,
          messages,
          actions,
          stepsLog,
          txOps,
          createdFiles,
          changedPaths,
          round: round + 1,
          modelLabel: lastModelLabel,
          reasoning: finalReasoning,
        });

        const failoverPreface = modelFailoverTrail.length
          ? `${(aiProvider.buildModelFailoverNotice
              ? aiProvider.buildModelFailoverNotice(modelFailoverTrail, lastModelLabel, { isVision: activeIsVision })
              : aiProvider.buildVisionFailoverNotice(modelFailoverTrail, lastModelLabel))}\n\n`
          : "";
        emit({
          type: "approval_required",
          planId,
          permissionMode,
          modelLabel: lastModelLabel,
          reasoningEffort: lastEffort,
          reasoning: finalReasoning,
          preface: `${failoverPreface}${stepRes.text || ""}`.trim(),
          actions: actions.map(({ args: _a, ...pub }) => pub),
        });
        return { pausedForApproval: true, planId };
      }

      // Auto / Turbo: execute write actions sequentially under per-user lock with live SSE progress
      await withKeyedLock(`agent:${userId}`, async () => {
        for (let i = 0; i < writeCalls.length; i += 1) {
          if (signal.aborted) {
            throw Object.assign(new Error("任务已由用户手动中止"), { status: 499, code: "AGENT_ABORTED" });
          }
          const tc = writeCalls[i];
          const meta = describeToolAction(tc.name, tc.arguments);
          const stepId = `st_${Date.now()}_${i}_${Math.random().toString(36).slice(2, 5)}`;
          const stStart = Date.now();
          emit({
            type: "step_start",
            stepId,
            tool: tc.name,
            tag: meta.tag,
            opType: meta.opType || "write",
            label: meta.label,
            category: "write",
            index: i + 1,
            total: writeCalls.length,
          });

          let result;
          try {
            result = await executeWriteTool(tc.name, tc.arguments, txOps);
          } catch (err) {
            result = { ok: false, error: err.message || "执行失败", code: err.code || "" };
          }
          if (result.createdFile) createdFiles.push(result.createdFile);
          if (Array.isArray(result.changedPaths)) {
            for (const cp of result.changedPaths) changedPaths.add(cp);
          }

          const durationMs = Date.now() - stStart;
          const stepSummary = {
            id: stepId,
            tool: tc.name,
            tag: meta.tag,
            opType: meta.opType || "write",
            label: meta.label,
            category: "write",
            status: result.ok === false ? "error" : "done",
            durationMs,
            detail: result.error || "",
          };
          stepsLog.push(stepSummary);
          emit({ type: "step_done", ...stepSummary });

          messages.push({
            role: "tool",
            tool_call_id: tc.id,
            name: tc.name,
            content: JSON.stringify(result),
          });
        }
      });
    }

    if (!finalText) {
      finalText = "已达到单次任务步骤上限，以上为已完成的操作摘要。如需继续，请发下一条指令。";
    }
    if (modelFailoverTrail.length > 0) {
      const failoverBanner = aiProvider.buildModelFailoverNotice
        ? aiProvider.buildModelFailoverNotice(modelFailoverTrail, lastModelLabel, { isVision: activeIsVision })
        : aiProvider.buildVisionFailoverNotice(modelFailoverTrail, lastModelLabel);
      if (failoverBanner && !finalText.includes(failoverBanner)) {
        finalText = `${failoverBanner}\n\n${finalText}`;
      }
    }

    let txId = "";
    if (txOps.length > 0) {
      txId = `tx_${Date.now()}_${crypto.randomBytes(4).toString("hex")}`;
      await saveTransactionLog(txId, {
        txId,
        userId,
        createdAt: new Date().toISOString(),
        undone: false,
        ops: txOps,
      });
    }

    const totalMs = Date.now() - taskStartedAt;
    emit({
      type: "done",
      runId,
      text: finalText,
      reasoning: finalReasoning,
      modelLabel: lastModelLabel,
      reasoningEffort: lastEffort,
      txId,
      undoable: Boolean(txId && txOps.length > 0),
      writeCount: txOps.length,
      createdFiles,
      changedPaths: [...changedPaths],
      steps: stepsLog,
      durationMs: totalMs,
    });
    return { pausedForApproval: false, txId };
  }

  async function startRun({
    prompt,
    history = [],
    images = [],
    modelId = "",
    permissionMode = "review",
    thinkingEnabled = true,
    reasoningEffort = "medium",
    currentBrowsePath = "",
    emit,
  }) {
    const validImages = Array.isArray(images)
      ? images.filter((img) => img && typeof img.dataUrl === "string" && img.dataUrl.startsWith("data:image/"))
      : [];
    const cleanPrompt = String(prompt || "").trim() || (validImages.length ? "请仔细识别并分析我附带的这张图片内容，并结合我的网盘给出清晰整理结果。" : "");
    if (!cleanPrompt) {
      throw Object.assign(new Error("请输入智能体任务指令"), { status: 400 });
    }
    const normPerm = normalizePermissionMode(permissionMode);
    const runId = `run_${Date.now()}_${crypto.randomBytes(4).toString("hex")}`;
    const controller = new AbortController();
    activeRuns.set(runId, { userId, controller, startedAt: Date.now(), steerQueue: [], acceptingSteer: true });

    emit({ type: "start", runId, permissionMode: normPerm });

    let effectiveModelId = modelId;
    let userMessageContent = cleanPrompt;
    let attachedImageCount = 0;
    let modelCandidates = [];
    let isVisionRun = false;

    if (validImages.length > 0) {
      const visionChain = aiProvider.resolveVisionCandidateChain(aiConfig, modelId, 3);
      if (visionChain.supported && visionChain.candidates.length) {
        modelCandidates = visionChain.candidates;
        isVisionRun = true;
        effectiveModelId = modelCandidates[0].id;
        if (visionChain.autoSwitched) {
          const switchedLabel = modelCandidates[0].label || modelCandidates[0].id;
          emit({
            type: "thinking",
            round: 1,
            message: `检测到 ${validImages.length} 张附图（当前模型 ${visionChain.originalLabel || "纯文本"} 不支持视觉），已自动协同视觉模型（${switchedLabel}）精准读图与执行...`,
          });
        }
        attachedImageCount = validImages.length;
        userMessageContent = [
          { type: "text", text: cleanPrompt },
          ...validImages.map((img) => ({
            type: "image_url",
            image_url: { url: img.dataUrl },
          })),
        ];
      } else {
        userMessageContent = `${cleanPrompt}\n\n[系统提示：用户附带了 ${validImages.length} 张图片，但当前配置的模型通道暂不支持多模态视觉输入，请如实提示用户切换支持视觉的模型后重试。]`;
      }
    } else if (typeof aiProvider.resolveTextCandidateChain === "function") {
      const textChain = aiProvider.resolveTextCandidateChain(aiConfig, modelId, 3);
      modelCandidates = textChain.candidates || [];
      if (modelCandidates.length) effectiveModelId = modelCandidates[0].id;
    }

    const messages = [
      {
        role: "system",
        content: buildAgentSystemPrompt({
          currentBrowsePath: normalizeDriveRelPath(currentBrowsePath),
          permissionMode: normPerm,
          attachedImageCount,
        }),
      },
    ];
    for (const h of Array.isArray(history) ? history.slice(-10) : []) {
      if (!h || (h.role !== "user" && h.role !== "assistant")) continue;
      const content = String(h.content || "").trim();
      if (content) messages.push({ role: h.role, content: content.slice(0, 4000) });
    }
    messages.push({ role: "user", content: userMessageContent });

    try {
      await runAgentLoop({
        runId,
        messages,
        modelId: effectiveModelId,
        permissionMode: normPerm,
        thinkingEnabled,
        reasoningEffort,
        emit,
        signal: controller.signal,
        txOps: [],
        createdFiles: [],
        changedPaths: new Set(),
        stepsLog: [],
        startRound: 0,
        modelCandidates,
        isVisionRun,
      });
    } finally {
      activeRuns.delete(runId);
    }
  }

  async function approvePlan({ planId, selectedActionIds = null, reject = false, emit }) {
    pruneExpiredPlans();
    const plan = pendingPlans.get(String(planId || ""));
    if (!plan || plan.userId !== userId) {
      throw Object.assign(new Error("该审批清单已过期或不存在，请重新下达指令"), { status: 404, code: "PLAN_EXPIRED" });
    }
    pendingPlans.delete(plan.planId);

    if (reject) {
      emit({
        type: "rejected",
        planId: plan.planId,
        message: "已取消本次写入操作，未对网盘做任何改动。你可以直接告诉我需要如何调整方案。",
      });
      return;
    }

    const selectedSet = Array.isArray(selectedActionIds) ? new Set(selectedActionIds.map(String)) : null;
    const runId = `run_${Date.now()}_${crypto.randomBytes(4).toString("hex")}`;
    const controller = new AbortController();
    activeRuns.set(runId, { userId, controller, startedAt: Date.now(), steerQueue: [], acceptingSteer: true });

    emit({ type: "start", runId, planId: plan.planId, approved: true });

    try {
      await withKeyedLock(`agent:${userId}`, async () => {
        for (let i = 0; i < plan.actions.length; i += 1) {
          if (controller.signal.aborted) {
            throw Object.assign(new Error("任务已由用户手动中止"), { status: 499, code: "AGENT_ABORTED" });
          }
          const act = plan.actions[i];
          const isSelected = !selectedSet || selectedSet.has(act.actionId);
          if (!isSelected) {
            plan.messages.push({
              role: "tool",
              tool_call_id: act.toolCallId,
              name: act.tool,
              content: JSON.stringify({ ok: false, skippedByUser: true, message: "用户取消勾选了该项操作，已跳过" }),
            });
            const skipStep = {
              id: `st_skip_${act.actionId}`,
              actionId: act.actionId,
              tool: act.tool,
              tag: act.tag,
              opType: act.opType,
              label: act.label,
              category: "write",
              status: "skipped",
              durationMs: 0,
              detail: "用户取消勾选",
            };
            plan.stepsLog.push(skipStep);
            emit({ type: "step_done", ...skipStep });
            continue;
          }

          const stepId = `st_exec_${act.actionId}`;
          const stStart = Date.now();
          emit({
            type: "step_start",
            stepId,
            actionId: act.actionId,
            tool: act.tool,
            tag: act.tag,
            opType: act.opType,
            label: act.label,
            category: "write",
            index: i + 1,
            total: plan.actions.length,
          });

          let result;
          try {
            result = await executeWriteTool(act.tool, act.args, plan.txOps);
          } catch (err) {
            result = { ok: false, error: err.message || "执行失败", code: err.code || "" };
          }
          if (result.createdFile) plan.createdFiles.push(result.createdFile);
          if (Array.isArray(result.changedPaths)) {
            for (const cp of result.changedPaths) plan.changedPaths.add(cp);
          }

          const durationMs = Date.now() - stStart;
          const stepSummary = {
            id: stepId,
            actionId: act.actionId,
            tool: act.tool,
            tag: act.tag,
            opType: act.opType,
            label: act.label,
            category: "write",
            status: result.ok === false ? "error" : "done",
            durationMs,
            detail: result.error || "",
          };
          plan.stepsLog.push(stepSummary);
          emit({ type: "step_done", ...stepSummary });

          plan.messages.push({
            role: "tool",
            tool_call_id: act.toolCallId,
            name: act.tool,
            content: JSON.stringify(result),
          });
        }
      });

      // Continue loop so AI summarizes what was executed (or plans next step if multi-stage)
      await runAgentLoop({
        runId,
        messages: plan.messages,
        modelId: plan.modelId,
        permissionMode: plan.permissionMode,
        thinkingEnabled: plan.thinkingEnabled,
        reasoningEffort: plan.reasoningEffort,
        emit,
        signal: controller.signal,
        txOps: plan.txOps,
        createdFiles: plan.createdFiles,
        changedPaths: plan.changedPaths,
        stepsLog: plan.stepsLog,
        startRound: plan.round,
        modelCandidates: Array.isArray(plan.modelCandidates) ? plan.modelCandidates : [],
        isVisionRun: Boolean(plan.isVisionRun),
      });
    } finally {
      activeRuns.delete(runId);
    }
  }

  return {
    startRun,
    approvePlan,
    undoTransaction,
  };
}

function stopAgentRun(userId, runId) {
  const entry = activeRuns.get(String(runId || ""));
  if (!entry || entry.userId !== userId) {
    return { ok: false, stopped: false };
  }
  entry.acceptingSteer = false;
  entry.controller.abort();
  activeRuns.delete(String(runId));
  return { ok: true, stopped: true };
}

function steerAgentRun(userId, runId, { prompt = "", images = [] } = {}) {
  const entry = activeRuns.get(String(runId || ""));
  if (!entry || entry.userId !== userId || entry.controller?.signal?.aborted || !entry.acceptingSteer) {
    return { ok: true, accepted: false, fallbackQueue: true };
  }
  if (!Array.isArray(entry.steerQueue)) entry.steerQueue = [];
  if (entry.steerQueue.length >= 5) {
    return { ok: false, accepted: false, code: "STEER_QUEUE_FULL", error: "中途补充指令队列已满（最多 5 条），请稍候再试。" };
  }
  const validImages = Array.isArray(images)
    ? images
      .filter((img) => img && typeof img.dataUrl === "string" && img.dataUrl.startsWith("data:image/") && img.dataUrl.length <= 4 * 1024 * 1024)
      .slice(0, MAX_AGENT_VISION_IMAGES)
      .map((img) => ({
        name: String(img.name || "补充图片").slice(0, 80),
        dataUrl: img.dataUrl,
      }))
    : [];
  const cleanPrompt = String(prompt || "").trim().slice(0, 4000);
  if (!cleanPrompt && !validImages.length) {
    return { ok: false, accepted: false, error: "补充内容不能为空" };
  }
  entry.steerQueue.push({
    id: `steer_${Date.now()}_${crypto.randomBytes(3).toString("hex")}`,
    prompt: cleanPrompt,
    images: validImages,
    queuedAt: Date.now(),
  });
  return {
    ok: true,
    accepted: true,
    queuedCount: entry.steerQueue.length,
  };
}

module.exports = {
  getAgentToolDefinitions,
  normalizePermissionMode,
  normalizeDriveRelPath,
  createAgentRuntime,
  stopAgentRun,
  steerAgentRun,
};
