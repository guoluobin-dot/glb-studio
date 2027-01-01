# Hermes AI — GLB 智能记忆与带货话术引擎

> 所属项目：GLB知识博主直播切片知识库自动剪辑工具0.1版本。Hermes 是它的本地算法层。

> 为 GLB 直播切片工具打造的本地算法层：转写、爆点/主题分析、粗剪成片、爆款记忆与话术。默认全程在本机跑，由全家桶内置的 Ollama（qwen3:8b-chat）驱动；素材达到「长直播」形态时自动改走云端长上下文引擎，不用手动切。

---

## 目录

- [一、Hermes 是什么](#一hermes-是什么)
- [二、系统架构](#二系统架构)
- [三、快速开始](#三快速开始)
- [四、配置说明](#四配置说明)
- [五、与 GLB 联动](#五与-glb-联动)
- [六、话术库格式](#六话术库格式)
- [七、API 接口文档](#七api-接口文档)
- [八、工作流程详解](#八工作流程详解)
- [九、故障排查](#九故障排查)

---

## 一、Hermes 是什么

Hermes 是一个独立运行的本地服务，与 GLB 全家桶配合使用，提供三项核心能力：

| 能力 | 说明 |
|------|------|
| **永久记忆** | 每处理一个视频，自动学习其节奏、爆点位置、留存信号、话术模式，存入 SQLite，形成你的专属"内容 DNA" |
| **爆点进化** | 积累的爆款结构（`hit_structure`）与主题（`hit_themes`）反向作用在下一次挑段：出片台「用爆款记忆重挑片段」按记忆给逐句稿打分，命中记忆的理由逐条可查（`POST /highlight/rerank`） |
| **带货话术** | 从你的历史视频中提取话术模式（钩子/紧迫感/CTA/社会认同），在新视频中自动生成匹配的话术并嵌入字幕 |
| **记忆调用** | 粗剪/标题/封面生成时自动检索记忆库：标题往验证过的爆款主题上靠，话术复用你的高频句式，教学类内容默认织入软CTA（`soft_cta`：追更/关注/直播预告，藏在内容流里不显广告味） |

**设计原则：**
- 桌面端与 Hermes 之间只靠 HTTP 契约连接（见第七节「桌面端契约」）。注意：GLB Studio 的分包**已经**为这套契约改过，`GLB/GLB/resources` 下留着 `app.asar.bak-*` 回滚备份，早期"app.asar 零修改"的说法不再成立。
- 默认全本地：全家桶内置 Ollama + qwen3:8b-chat（视觉用 qwen2.5vl:7b）；长直播走云端长上下文引擎，云端不可用时回落本地，慢但照样出结果。
- 数据全在本机：记忆库 `data/hermes.db`，逐字稿缓存 `data/transcript-cache/`。
- 从零开始积累，处理越多视频越聪明。

---

## 二、系统架构

```
GLB Studio 桌面端 (Electron)                Hermes 算法服务  http://127.0.0.1:17841
┌──────────────────────┐   HTTP 契约    ┌──────────────────────────────────────┐
│ 出片台 / 审阅面板      │ ─────────────► │ orchestrator（Express，全部接口）      │
│ 顶栏状态灯探 /health   │ ◄───────────── │  /highlight/rerank  /pipeline/generate│
└──────────┬───────────┘                │  /pipeline/* /hits/* /memory/* /api/* │
           │ 拖进 upload/hits|live       └───────┬──────────────────┬───────────┘
           ▼                                    │                  │
   upload/ 目录投递（批量、无人值守）              ▼                  ▼
                                        scheduler（每 30s 扫一遍）   memory/store.js
                                        analyzer → clipper →       SQLite hermes.db
                                        generator（字幕/标题/封面）  + transcript-cache/
                                                │
                                                ▼
              LLM 四通道（llm/router.js）：ollama / gemini / zen / deepseek
              短片段=本地 Ollama(11434, qwen3:8b-chat)；长直播=云端长上下文，自动分派
                                                ▲
              hermes-guard.js（全家桶根目录）每 60s 探 Hermes 与 Ollama，探不到就拉起
```

服务本身零窗口运行（由 `GLB/run-hidden.js` 以 CREATE_NO_WINDOW 拉起），输出不进控制台，只有日志文件。

### 文件结构

```
Hermes/
├── src/
│   ├── hermes.js                 # 主入口（启动服务；--status 打印当前状态）
│   ├── orchestrator/index.js     # Express 服务 + 全部 HTTP 接口 + 学习循环
│   ├── scheduler/                # 每 30s 扫 upload/ 的任务调度（index.js）+ GPU 忙闲分级（gpu.js）
│   ├── analyzer/                 # asr-helper（逐字稿缓存）/ sherpa-asr / cloud-asr /
│   │                             #   hit-analyzer（爆款拆解）/ live-analyzer（整场分段）/
│   │                             #   sentence-cutter（逐句成片）/ term-corrector / punctuation / hotwords
│   ├── clipper/index.js          # 粗剪：选段 + ffmpeg 裁剪
│   ├── generator/index.js        # 字幕 / 标题 / 封面 / 话术合成
│   ├── memory/store.js           # SQLite 记忆存储
│   ├── bridge/glb-memory.js      # 记忆桥：与桌面端 review-memory.json 双向同步
│   ├── llm/                      # router（统一入口）/ ollama / gemini / zen / deepseek /
│   │                             #   engine-selector（按素材形态分派）/ cloud-chain（云端降级链）/ proxy
│   ├── query/index.js            # 「待确认」问题与超时默认选择
│   ├── mcp/server.mjs            # MCP 入口
│   └── utils/                    # bundle-paths（挪盘自愈）/ engine-settings / media-allowlist / hardware-tier …
├── config/
│   ├── default.json              # 全部配置项（只留 {env:NAME} 占位符，不放明文密钥）
│   └── secrets.local.json        # 本机密钥，不进版本库
├── data/
│   ├── hermes.db                 # SQLite 记忆库
│   ├── transcript-cache/         # 逐字稿缓存：持久，随打包一起走
│   ├── frames/                   # 抽帧缓存，可重建，打包时排除
│   ├── .hermes-secret            # 首次启动生成的本机强密钥
│   ├── copywriting-presets.json  # 话术预设模板
│   ├── guard.log / crash.log     # 守护动作 / 崩溃留痕（超 1MB 轮转 crash.log.old）
├── upload/  hits/  live/  temp/  query/
├── scripts/run-tests.mjs         # 全量单测（416 个，不依赖任何在跑的服务）
└── docs/ARCHITECTURE.md
```

> 启动与停止统一走全家桶根目录的 `启动GLB.cmd` / `停止全家桶.cmd`，Hermes 目录里没有独立启动脚本，也没有交互式菜单。

## 三、快速开始

### 前置条件

全部由全家桶自带，正常一台新机器什么都不用装：

| 依赖 | 实际形态 | 怎么确认 |
|------|---------|---------|
| Node.js | 便携版 v22，`GLB\node\node.exe`（不依赖系统 Node） | `..\node\node.exe -v` |
| Ollama | `GLB\Ollama\ollama.exe` 0.32.9，端口 11434 | 浏览器打开 `http://127.0.0.1:11434/api/tags` 出 JSON 即正常 |
| 本地模型 | `qwen3:8b-chat` + `qwen2.5vl:7b`，放在 `GLB\Ollama\models` | `ollama list` |
| GLB Studio | `GLB\GLB\GLB Studio.exe` | 文件在不在 |
| Hermes 依赖 | `node_modules/` 随包 | 缺了才需要装（见下） |

### 启动

只有一个动作：双击全家桶根目录的 **`启动GLB.cmd`**。

它会静默拉起 Ollama → 守护 → Hermes → GLB Studio，**全程零窗口**（ `run-hidden.js` = Win32 CREATE_NO_WINDOW），
不会再开那个叫 "Hermes AI" 的黑窗口，也没有"不要关这个窗口"的讲究。
stdout 因此是丢弃的，想看实时输出就前台跑一次调试：

```
cd GLB\Hermes
..\node\node.exe src\hermes.js
```

验证服务在不在：浏览器打开 `http://127.0.0.1:17841/health`，返回 `{"ok":true,"service":"hermes","uptime":<秒>}` 即正常；
或者直接看 GLB Studio 右上角状态灯。

### 依赖安装（只有 node_modules 丢了才需要）

```
cd GLB\Hermes
npm install
..\node\node.exe src\memory\store.js --init
```

`better-sqlite3`、`sherpa-onnx-node` 是原生模块，必须用**同一个大版本**的 Node（v22）安装，
拿系统里别的 Node 装完再交给随包 v22 跑，加载时会直接报错。

### 爆款粗剪看板（可选，日常用 GLB Studio 就够）

浏览器打开 **`http://127.0.0.1:17841`**（自动跳 `/dashboard`），五个页签：

1. **🔥 历史爆款**：把数据最好的 3~10 条短视频拖进来，空闲时自动拆解结构/主题/话术
2. **📡 整场直播**：几小时的直播丢进来，转写自动选路（复用已有逐句稿 → 云端 ASR → 本地 sherpa 兜底），再按爆款逻辑分段粗剪
3. **✂️ 粗剪项目**：分段与选段进度
4. **❓ 待确认**：拿不准时 Hermes 会 @你，点一下选项即继续（30 分钟不回自动按默认走）
5. **✅ 成片**：拿烧好字幕 + 顶部标题的 `*_final.mp4`、`*.srt`、`*_cover.jpg`

看板只是这台机器上的一个观察/补漏入口，`启动GLB.cmd` 不会自动打开它。
无需改动桌面端：调度器每 30 秒扫一遍 `upload/`，有活就干，没活就歇。

## 四、配置说明

配置全在 `config/default.json`，机密值一律写成 `{env:NAME}` 占位符，真实值放 `config/secrets.local.json`（不进版本库）。
各节做什么：

| 配置节 | 作用 | 要注意的默认值 |
|--------|------|---------------|
| `server` | 监听地址/端口 | `127.0.0.1:17841`，只绑回环；改成 `0.0.0.0` 前先看鉴权那一节 |
| `ollama` | 本地模型 | `baseUrl=http://127.0.0.1:11434/v1`、`chatModel=qwen3:8b-chat`、`visionModel=qwen2.5vl:7b`、`embeddingModel=""` |
| `llm.provider` | 主通道 | 默认 `ollama`；可填 `gemini` / `zen` / `deepseek` |
| `gemini` | 长直播用的长上下文引擎 | 走 OpenAI 兼容中转（`protocol=openai-compatible`），地址/模型名都在这里改 |
| `deepseek` / `zen` | 备用云端通道 | `zen.allowCloud=false`，默认不参与 |
| `analyzer.cloudAsr` | 长直播转写主力 | `priority=before-local`：先云端，失败回落本地 sherpa；`chunkSeconds=300` |
| `glb` | 桌面端输出目录 + `webhookSecret` | 路径不存在时会自动回退到全家桶内相对目录（`utils/bundle-paths.js`） |
| `upload` | 投递目录与配额 | `retentionDays=7` 只清 `upload/temp`；`maxFileBytes=8GB` |
| `output` | 成片/草稿目录 | `finishedDir` / `draftDir`，逐句成片另在 `output/sentence` |
| `clipper` | 粗剪与成片时长 | 档位 `durationPreset`：point 50s / compare 240s / song 480s / lesson 780s；`autoConfirmTimeoutMs=1800000`（待确认 30 分钟自动继续）；`visionReview` 用视觉模型复核 |
| `highlight` / `memory` | 爆点学习与记忆 | `minSamplesForPattern=3`、`similarityThreshold=0.75` |
| `performance` | 并发与上下文预算 | `maxConcurrentLlm=1`；`prescreen` 预筛（少于 260 字或密度不够直接跳过大模型） |
| `scheduler` | 空闲调度 | `scanIntervalMs=30000`，长任务期间 `transcribeOnBusy=true` |
| `security.extraAllowedDirs` | 素材路径白名单 | 当前放开整个 E 盘和全家桶目录；收紧过窄会拒掉合法素材 |

几个容易踩的点：

- **向量检索默认是关的**。`ollama.embeddingModel` 为空，或者填的是 qwen 这类生成式模型（调 `/api/embed` 必 501），代码直接判定不支持并降级：话术检索改用按类型/关键词匹配，功能不断，只是没有向量相似度。要用向量检索得另下专用 embedding 模型再把名字填进去。
- **`webhookSecret` 出厂弱口令会被自动换掉**。首次启动时如果发现还是默认弱口令，服务会生成一把随机强密钥落盘到 `data/.hermes-secret` 并在内存里替换。本机回环调用不需要带它（同源/回环放行），跨机或非回环才要带 `x-hermes-secret`。
- **改 key 用脚本，不要手改两处**：`scripts/setup-cloud.mjs`（用法见根目录 README），它会同时写 `secrets.local.json` 和桌面端「引擎」面板的设置文件，避免两边不一致。
- **改完约 20 秒内自动热重载**：服务每 20 秒查一次 `config/default.json` 与桌面端 `engine-settings.json` 的 mtime，两个来源都看，不需要重启。
- 手改 JSON 千万别存成带 BOM 的 UTF-8（读配置里有 `stripBom` 兜底，但干净的文件少一层意外）。

## 五、与 GLB 联动

### 方式一：桌面端 HTTP 调用（主路径）

GLB Studio 直接打 Hermes 的接口：顶栏状态灯探 `/health`，出片台的「用爆款记忆重挑片段」打 `/highlight/rerank`，出片打 `/pipeline/generate`。
请求体和返回值的字段含义、时间单位、兜底顺序，全部写在第七节 **「桌面端契约」**，那一份是逐条对着代码核对过的，排障先读它。

桌面端还会在缺少 Hermes 时自愈：直接双击 `GLB Studio.exe`，主进程会按 `GLB_BUNDLE_ROOT` 或 `exe 上级目录` 找 `hermes-guard.js` 这个标志文件，找到就把整套服务拉起来。

### 方式二：往 upload/ 目录投素材（批量、无人值守）

| 目录 | 放什么 | 之后发生什么 |
|------|--------|-------------|
| `upload/hits/` | 历史爆款视频（3~10 条最好用的） | 空闲时拆解结构/主题/话术，写进 `hit_videos` / `hit_structure` / `hit_themes` |
| `upload/live/` | 整场直播 | 转写 → 主题分段 → 匹配爆款主题 → 粗剪 → 待确认 → 成片 |
| `upload/temp/` | 不用手动放 | 分片中间产物，7 天保留期自动清；逐字稿**不在**这里，在 `data/transcript-cache/` |
| `upload/query/` | 不用手动放 | 待确认问题的文件标记，看板「待确认」页读同一份数据 |

调度器每 30 秒扫 `hits/` 与 `live/`，新落地的视频自动进队列，不需要任何桌面端配置。

### 方式三：手动调用接口

看板能做的事都能用 HTTP 做，例如把一条直播丢进分析队列：

```bash
curl -X POST http://127.0.0.1:17841/pipeline/analyze-live \
  -H "Content-Type: application/json" \
  -d '{"videoPath":"E:/videos/my-stream.mp4"}'
```

写接口本机回环免密钥；非回环要带 `x-hermes-secret: <data/.hermes-secret 里那把>`。
完整端点见第七节。

### 记忆桥（Hermes ⇄ GLB 桌面端/CLI，全链路打通）

GLB 每次"AI 找爆点"都会读本机 `review-memory.json`。Hermes 每小时把记忆编成这份原生文件写进去（历史爆款主题 + 你在看板上的确认/打回），桌面端、CLI、录播监听三边下次找爆点自动吃到；你在桌面端新的采用/否决也会读回来变成 Hermes 经验。手动触发：`POST /pipeline/bridge-sync`。`performance-memory.json`（真实播放量）绝不伪造写入。

### 这里没有的东西

早期设计里的 **Webhook 联动**、**chokidar 文件监听**、`POST /process`、`POST /generate-copy`、`POST /import-copy`、`GET /highlight-config` 在当前代码里**都不存在**：服务没有注册这些端点，`chokidar` 只是残留在 `package.json` 里的依赖、没有任何 import。别按旧说明去 GLB 里配 Webhook URL，也别指望调这些地址。

## 六、话术库格式

### 预设话术模板

文件位置：`data/copywriting-presets.json`（跟着包走，可直接编辑）

```json
[
  {
    "pattern_type": "hook",
    "text_content": "停下来！这个改变了一切",
    "effectiveness": 0.8,
    "context_tags": ["开头", "吸引注意力"]
  },
  {
    "pattern_type": "cta",
    "text_content": "点击下方链接，马上带回家",
    "effectiveness": 0.7,
    "context_tags": ["行动号召", "购买引导"]
  }
]
```

### 话术类型（pattern_type）

拆解爆款时提示词允许模型输出这九类（`src/analyzer/hit-analyzer.js`）：

| 类型 | 说明 | 使用场景 |
|------|------|---------|
| `hook` | 开头钩子 | 视频前 3 秒抓住注意力 |
| `transition` | 过渡话术 | 片段之间的平滑衔接 |
| `urgency` | 紧迫感/稀缺性 | 制造时间/数量压力 |
| `cta` | 行动号召（硬广） | 引导购买/点击 |
| `soft_cta` | 软CTA（藏CTA） | 内容流里自然带出关注/追更/直播预告，教学类视频默认用它，不显广告味 |
| `objection` | 异议处理 | 预防性打消顾虑 |
| `social_proof` | 社会认同 | 销量/好评/口碑背书 |
| `value_prop` | 价值主张 | 核心卖点阐述 |
| `trust` | 信任建立 | 权威/保障/承诺 |

库里存的是这九类，但**实际参与检索/生成的是 `hook`、`soft_cta`、`value_prop`**（`orchestrator` 里的 SQL 就按这三类取），其余类型目前只作为画像统计存在。

### 导入自定义话术库

只有一条路：编辑 `data/copywriting-presets.json` 后重启服务。
（旧文档里的 `POST /import-copy` 和 `node src/copywriting/engine.js --import` 都不存在 —— 当前代码里没有 `src/copywriting/` 这个模块。）

### 自动学习话术（主路径）

不用手填模板也行 —— 把历史爆款视频丢进 `upload/hits/`，Hermes 会自己提取：

1. 转写出逐字稿（缓存进 `data/transcript-cache/`）
2. 本地/云端大模型分析文本，识别销售技巧（钩子/CTA/紧迫感等）
3. 给每条话术打有效性评分
4. 写入 `copywriting_patterns` 表，作为后续生成的风格参考

随着处理的视频增多，Hermes 会越来越贴合你的个人话术风格。默认没有向量嵌入（`ollama.embeddingModel` 为空即关闭），检索按类型 + 关键词匹配。

### 审片自动学习闭环（2027-01-01）

你在桌面端审阅台保存的删句 / 留句 / 改标题，不只是记一笔 —— 它们会回流成挑选和起名的依据：

1. **写入幂等**：`POST /memory/edit-records` 对「同老师 + 同直播 + 同类型 + 同文本 + 同旧标题 + 同时间轴」的样本去重（批内也去重），同一场审片反复保存不再堆积；回执 `written / skipped / relearning`，日志 `[EditRecords] … 跳过重复 N 条`。
2. **去重视图**：档案 / 统计 / 提示词一律读 `review_edits_dedup`（每组取最早一条），历史重复在清理前也按去重后口径统计。
3. **后台重学**：有新样本时去抖 2.5 秒重学风格手册（`style_guides`），审片语料进入 `EXTRACT / MERGE` 与手册正文，并记下 `editSampleCount / editMaxId`；全是重复则不重学。指纹改为 `COUNT + MAX(id)`，重复保存不再让手册无谓过期。
4. **挑选与起名消费**：
   - `/highlight/rerank` 打分注入 `editPrefs` —— 你删过的开头（句首）与删过的句子（共享 4~6 字片段）扣 2 分，你明确保留过的句子（共享 ≥8 字片段）加 1 分；只改分数、不删句，不传偏好时与旧实现逐位一致；
   - free 模式挑选 prompt 附「从你的审片里学到的偏好」块；`renameMemoryPicksWithLlm` 附「你亲手改过的标题（AI 原题 → 你改成）」并进缓存键。
5. **台账**：`learning_events` 表记 `edit_saved / style_relearn / edit_applied / compact` 等事件；`GET /api/learning/status` 汇总为 `never / pending / learning / learned / stale`。
6. **重复样本清理**：`POST /api/learning/compact` 默认只预览；带 `confirm:true` 才删，删前逐行备份到 `review_edits_dedupe_backup`（`orig_id / kept_id / 原字段`），删后自动重学一次。

桌面端右下角「🧠 自动学习」胶囊（2027-01-01 补丁：`app.asar` 内 `out/main`、`out/preload` 与渲染 bundle 末尾）与 Hermes 看板顶栏 /「🧠 自动学习」卡片读的是同一份 `/api/learning/status`。

## 七、API 接口文档

**鉴权**：服务只绑 `127.0.0.1`。本机同源/回环调用（看板、GLB Studio、`curl`）免密钥放行；
带非本地 `Origin` 的请求、以及把 host 改成非回环之后的外部请求，必须带 `x-hermes-secret`
（或 `Authorization: Bearer`），密钥是 `data/.hermes-secret` 里那把随机值，不是出厂的 `hermes-local-secret`。
下面这些端点全部注册在 `src/orchestrator/index.js`，标 * 的读接口同样要过只读鉴权。

### 状态

| 方法 | 路径 | 说明 |
|------|------|------|
| GET | `/health` | 免鉴权。返回 `{"ok":true,"service":"hermes","uptime":<秒>}`，桌面端状态灯和守护都探这个 |
| GET | `/stats` * | 记忆库统计：视频/爆点/话术计数 + 爆款与直播的完成度、分段数、项目数、Top 主题 |
| GET | `/style` * | 用户风格画像（聚合后的"内容 DNA"） |
| GET | `/api/system` * | 运行环境（Node/进程/GPU 栈健康） |
| GET | `/api/llm-status` * | 当前 LLM 通道与云端降级链状态 |
| GET | `/api/memory-snapshot` * \| `/memory-brief` * | 记忆库快照 / 精简摘要 |
| GET | `/dashboard`、`/` | 看板页（`/` 302 跳 `/dashboard`） |

### 投递与分析

| 方法 | 路径 | 说明 |
|------|------|------|
| POST | `/upload/:kind` | `kind=hits\|live`，文件名走 `X-Filename` 或 `?filename=`；落地后由调度器接手 |
| POST | `/pipeline/analyze-hit` | 立即拆解一条爆款，Body `{"videoPath":"E:/...mp4"}` |
| POST | `/pipeline/analyze-live` | 立即分析一场直播，Body `{"videoPath":"...","collection":"可选归属"}` |
| POST | `/pipeline/analyze-cancel` | 中断正在跑的分析（清 busy 标记，避免立刻重试撞 409） |
| POST | `/pipeline/scan` | 手动催一轮扫描（看板「扫一遍」），带互斥防连点并跑 |
| GET | `/pipeline/status` * | 调度器状态（是否在跑、队列、并发） |
| GET | `/pipeline/live-result` * \| `/pipeline/transcript` * | 分段结果 / 逐句稿 |
| POST | `/pipeline/prioritize` | 调整队列优先级 |

### 粗剪与出片

| 方法 | 路径 | 说明 |
|------|------|------|
| POST | `/pipeline/clip` / `/pipeline/set-selection` / `/pipeline/resume-clip` | 建项目、改选段、确认后继续 |
| POST | `/pipeline/generate` | 出片（字幕/标题/封面/成片），字段见「桌面端契约」 |
| POST | `/pipeline/sentence-cut` | 逐句成片，输出在 `output/sentence/`；`GET /api/sentence-cuts` * 取列表 |
| POST | `/vision-pick-cover` | 视觉模型挑封面 |
| POST | `/pipeline/cleanup` / `/pipeline/purge-orphans` | 清理过期产物 / 清空壳项目 |
| POST | `/pipeline/scheduler/pause` / `/pipeline/scheduler/resume` | 暂停/恢复空闲调度 |

### 爆款库与反馈

| 方法 | 路径 | 说明 |
|------|------|------|
| POST | `/hits/enqueue` | 手动把视频排进爆款拆解队列 |
| POST | `/hits/collection` / `/hits/undo-collection` | 归入 / 撤销归入某个 IP 文件夹 |
| POST | `/hits/delete` / `/hits/delete-collection` / `/hits/dissolve-collection` | 删素材 / 删整个文件夹 / 解散但保留素材 |
| POST | `/hits/:id/predict` / `/hits/:id/feedback` | 结构预估 / 回填真实表现（`GET /projects/:id/feedback` * 取回） |
| GET | `/hits/:id/cover` * \| `/hits/:id/transcript` * \| `/api/hits/export` * | 封面 / 逐句稿 / 整库导出 |
| GET | `/api/collections` * / POST `/api/collections` | IP 文件夹列表与新建；当前选中的见 `/api/active-collection` |
| GET | `/api/projects` * \| `/api/outputs` * \| `/api/uploads` * | 项目 / 产物 / 上传队列 |

### 记忆与挑选留痕

| 方法 | 路径 | 说明 |
|------|------|------|
| POST | `/highlight/rerank` | 出片台「用爆款记忆重挑片段」的后端，字段见「桌面端契约」 |
| POST | `/highlight/reject` / `/highlight/drop-piece` | 否决一条 / 摘掉一块，写进桌面端 `review-memory.json` 的否决样例 |
| GET | `/api/memory-picks` * | 每次按记忆挑句挑了哪些句子（口味核对） |
| GET/POST | `/api/keep-extra` * | 必留段 |
| GET/POST/DELETE | `/memory/hotwords` | 热词表（转写纠错用） |
| GET | `/memory/hotword-suggestions` | 措辞体检的建议（`?videoPath=` 必填，`&refresh=1` 强制重扫） |
| POST | `/memory/hotword-suggestions/scan` · `/accept` · `/dismiss` | 重扫 / 采纳成规则 / 标记"不是错" |
| GET | `/memory/edit-archives` * / POST `/memory/edit-records` | 你的剪辑改动回流成学习样本（写入幂等去重，回执 `written/skipped/relearning`） |
| GET | `/api/learning/status` * | 自动学习状态：样本（去重后 / 重复 / 待学）、风格手册、`learning.state`、最近学习事件 |
| POST | `/api/learning/relearn` | 立即重学风格手册（同步调大模型，约 20~40 秒） |
| POST | `/api/learning/compact` | 清理历史重复审片样本：**默认只预览**；`confirm:true` 才先逐行备份到 `review_edits_dedupe_backup` 再删，删后自动重学 |
| POST | `/openings/mine` | 从素材里挖开头钩子候选 |
| POST | `/pipeline/bridge-sync` | 记忆桥手动双向同步（每小时自动跑一次） |
| POST | `/projects/:id/retitle` | 给已有工程按爆款记忆重起标题（只改 title，时间轴/cuts 不碰） |
| DELETE | `/projects/:id` | 删工程。**必须带 `?confirm=1`**，否则只回预览；`&files=1` 才删文件；带审片学习记录时要 `&cascade=1` |

### 热词纠正的三条契约（2026-11-15）

出片台底部那个「热词更正」小面板，看着简单，三条语义必须钉住：

1. **一次扫描改完，不许串改。** `applyHotwords` 逐条 `split/join` 时，后一条规则
   会改到前一条刚写进去的字：「这老师→祝老师」+「祝老师→朱老师」作用在
   「这老师讲得好」上，行序不同会得到「祝老师」或「朱老师」两种文案，
   而行序来自数据库（`getHotwords` 只按词长排序）。现在一次匹配只改一次。
   同一份实现在桌面端还有两份编译期拷贝（`out/main/index.js`、`out/preload/index.js`），
   三份必须逐字节一致 —— **改一处就要改三处**，否则界面逐句稿和成片字幕会分叉。
2. **规则按归属生效。** `collection` 为空 = 通用，对所有 IP 生效；
   「这老师」这类常用词存成通用会把别的老师的稿子一起改掉。
   面板头部显示「通用（对所有 IP 生效）」时，就是在往全局写。
3. **生效时机是下次读稿，不是立刻。** 规则在读逐句稿时替换，已缓存的稿子和
   已渲染好的成片文件都不会自动变。`POST /memory/hotwords` 如实回
   `appliesOn:"next-read"` 和通用作用域的 `hint`，界面必须照读，不许写成「立即生效」。

4. **改过字的句子会退回整句字幕。** 纠正改的是整句 `text`，`words[]` 里的字还是错的；
   而字幕从 2026-11-13 起按词成行，于是「这老师→祝老师」明明生效了，srt 里照样打出
   「这老师」（2026-11-15 实机出片实测到）。词槽与整句字数对不上（ASR 词表不含标点），
   新字没法准确回填，所以 generator 对被改过的句子一律丢掉词级时间：
   宁可少一层逐词对齐，也不把用户明确要纠正的错字再烧回画面。没改到的句子照常逐词。

`hotwords.hits` = 这条纠正被多少条**素材**真正用到过（同一场直播重出片只算一次，
台账在 `hotword_hit_videos`）。长期 0 的就是死规则，可以删。

### 措辞体检：自己找出"同一个词被听成几种写法"（2026-11-15）

老板原来只能在出片台一个词一个词手打。她给祝老师加的
陈老师/汪老师/周老师/这老师 四条本来就是同一类听错 —— 一场直播里
「祝老师」出现 65 次、「周老师」3 次，这种悬殊分布机器完全看得出来。

`src/analyzer/hotword-suggest.js` 的做法：

- **称谓只按中文人名的形状抽取**（复合姓或单姓，或出现在"跟 / 买到 / 告诉 / 信任…"
  这类必须是人名的语境框里）。直接"后缀前取 1~3 个字"会把「同学说老师」
  「不要说老师」当成称谓 —— 实测一场直播抽出 178 种，绝大多数是句子碎片。
- **同音混淆表自动学出来**：`singing-terms.json` 的 `corrections` 是老板手改的
  错→对样本，从中逐位提取可混淆的字对（生↔声、息↔习、鸣↔名…）；
  **已确认的 hotwords 也进这张表** —— 这就是"教过一次就记住"。
- **分级，宁可漏不能错**：
  - 自动入库只认「与正名只差同音混淆位 + 目标是本场素材自己的老师 +
    这个字对老板已经确认过一次」，作用域跟着这场素材的归属走，绝不写进通用；
  - 另一个姓氏（周 / 郑 / 马 / 张…）永远只给建议，因为那很可能是真人 ——
    自动改掉等于把别人的名字写进她的稿子；
  - 点过"不是错"的建议，这场素材永不再问（`hotword_suggestions.status`）。

实测这场 1772 句的直播：认出 9 种称谓，其中 2 种（周 / 这）已经在她的规则里、
不再重复建议，剩下 6 种全部标为"另一个姓氏，可能是真人"待确认，自动入库 0 条。

顺带修掉一个既有缺陷：`getHotwords` / `getReviewEdits` 等 5 处 SQL 写成
`(@col IS NULL OR collection IS NULL OR collection = @col)`，`@col` 为 null 时
第一项恒真 —— 于是"只要通用"的调用会拿到**所有老师**的规则和剪辑样本。
后果是没绑定归属的素材会被套上别人的错字更正、打分提示词里混进别的老师的口味。
接口注释早就写明"传空串 = 纯通用"，只是实现没做到，现在按注释改对了。

### 「用爆款记忆重挑片段」的标题是怎么来的（2026-11-15 修复）

界面上出现过这种"标题"：`好吧，们五同学们记住你，别害怕人生啊。 我告诉你·第1处`
—— 那是逐句稿开头的原文截断，带着 ASR 错字，`·第1处` 还是重复检测贴上去的。

根因不是一个 bug，是三个叠在一起：

1. **起名被 10 秒硬超时掐死。** 实测 Ollama 冷加载 17 秒、热了以后 8 条标题只要
   3.3 秒，而客户端 `keep_alive` 只有 5 分钟 —— 隔一会儿点一次的人每次都是冷的，
   于是每次必然超时。而且超时后连函数内部的规则兜底都被 race 丢掉，
   直接把挑句层的原文标题交出去。
   现在：rerank 一开头并行预热模型，去掉 race，起名请求 `keepAlive: 10m`。
2. **风格约束和记忆互相矛盾。** 提示词写死"12字内"，而这位老师已学爆款标题
   中位 19 字（14~28）。现在长度区间从真实样例里量出来（中位 ×0.7 ~ ×1.3）。
3. **校验形同虚设。** 标题在进校验前就被 `slice(0, 24)` 截短，"过长就退回"的守卫
   永远看不到真实长度。现在先校验再截。

另外补了三条硬要求：八条之间必须互不相同、不许照抄切片原文开头、必须说清这段在讲
什么（并把每条命中的主题一起喂进去）。模型照抄/超长/撞车时逐条退回规则标题，
规则标题也会先剥掉"好吧/然后/亲"这类口语起手和 ASR 半截前缀，
并且从自然停顿处断句，不再硬截 12 字。

实测这场 1772 句的直播（故意让模型冷启动）：18.1 秒返回 8 条，标题 18~20 字、
互不相同、全部是起出来的（`声音控制技巧教学：强弱变化与情感语气表达` 等），
与爆款库标题中位 19 字对齐；模型热的情况下整步约 3 秒。

### 勾选分段的解析规则（2026-11-15 加固）

`POST /pipeline/clip`（用户勾选路径）与 `POST /pipeline/set-selection` 共用
`_segmentsByIndex`，它同时支持 `live_segments.id` 和 `segment_index` 两种键。
这里踩过一个很危险的坑：被后续重分析标成 `superseded` 的段要按 id 回捞，
而回捞走的是**全局按 id** 查询 —— `live_segments.id` 全局自增，
另一场直播可能恰好有一条同 id 的行。实测就是这条外来行顶掉了用户真正要的段，
结果「要 4878~4890 那 12 秒」变成「另一场的 6120~6210 共 90 秒」，
主题也换成那场的；而 `cutsByIndex` 按 `segment_index` 匹配，外来的 index 对不上，
用户的逐句删除被静默丢掉，全程零报错。

现在的规则：回捞一律限定 `live_video_id` 相同，跨顶的行直接忽略；
两个接口都会把这类问题放进响应的 `warnings` 数组（`set-selection` 另回 `cutsApplied`），
界面应当如实显示，而不是让用户以为"删了"。

### 待确认

| 方法 | 路径 | 说明 |
|------|------|------|
| GET | `/queries` * / `/queries/:id` * | 待确认问题 |
| POST | `/queries/:id/answer` | 回答后流水线继续；30 分钟无回答按默认选项自动继续 |

### 配置与云端

| 方法 | 路径 | 说明 |
|------|------|------|
| POST | `/api/llm-reload` | 立刻热重载 LLM 配置（不等那 20 秒心跳） |
| POST | `/api/cloud-test` | 逐个探测已配置的云端通道 |
| GET/POST | `/api/cloud-asr` * / `/api/cloud-asr/probe` | 云端转写配置 / 真发一段音频验证 |
| POST | `/pipeline/copy-suggest` | 只要话术建议，不出片 |

### 桌面端契约（2026-11 加固轮新增，排障先读这里）

**POST /highlight/rerank** —— 界面「用爆款记忆重挑片段」的唯一后端。

- Body 现在带 `transcript: { segments: [{startSec,endSec,text,words?}] }`（桌面端内存里的逐句稿）。
  句级记忆挑选只在拿到逐句稿时启动；没带时回退读转写缓存，再没有就退化成"给候选排序"
  并在 summary 里说明原因——**看到"没拿到逐句稿"先查桌面端有没有传，而不是查缓存**。
- 时间单位铁律：读取器按字段名定单位（`start_ms`=毫秒、`startSec`=秒、裸 `start`=按量级），
  输出**一定是毫秒**；下游 memorySentenceSegments / packSentencePieces 全按毫秒。
  2026-11-13 曾因"输出毫秒后再套一层量级猜测"把 46 秒素材放大成 46000 秒，别再犯。
- 返回 `reranked[].rawScore`（未钳位真分，>100 表示溢出）+ `modeSegments`（记忆挑句产物，
  带 reason/hitThemes）。挑选有 60 秒间隔贪心：同一场长讲解的连续切片只占一个席位。
- 幻觉句（`<sil>`、纯拉丁音乐段噪音）在挑选层即剔除（isJunkSentence，与字幕层同判据）。

**POST /pipeline/generate** —— 出片。Body 可带 `transcript`（同上结构）：
带了就直接用它做字幕（词级时间戳在 → 短句分组 ≤14字/≤4秒；不在 → 整句），
不带才对源视频走 getTranscript 重转写。**桌面端出片永远应该带**，否则 3 小时素材
等于重新烧一遍云端转写费。字幕出口三道闸：幻觉过滤、600ms 最短时长、边界句去重。

**转写缓存位置**：`data/transcript-cache/`（持久，随打包走）。
`upload/temp/` 只剩分片中间产物（7 天清理，别再往里放长期数据）。
旧键（temp 里同哈希名、纯文件名名）仍可读，命中即兼容。
## 八、工作流程详解

### 一条直播从进来到出片

```
素材进 upload/live/（桌面端导入，或 POST /upload/live）
        │
        ▼
调度器每 30s 扫到 → 转写（复用桌面端已有逐句稿 → 云端 ASR → 本地 sherpa 兜底）
        │           逐字稿落 data/transcript-cache/（持久，不再放 upload/temp）
        ▼
live-analyzer 主题分段 + 钩子打分 + 视觉复核 → live_segments
        │
        ├─ 对照 hit_themes / hit_structure 打分（历史爆款拆解的产物）
        ├─ 拿不准的写 user_queries，看板「待确认」@你；30 分钟不回按默认继续
        ▼
clipper 选段 + ffmpeg 裁剪 → clip_projects
        │
        ▼
generator 出字幕(.srt) / 顶部标题 / 封面 → output/finished（逐句成片在 output/sentence）
        │
        ▼
桌面端出片台接手：「用爆款记忆重挑片段」= POST /highlight/rerank，出片 = POST /pipeline/generate
        │
        ▼
你的采用/否决写回 GLB 的 review-memory.json，同时进 Hermes 记忆库（记忆桥每小时双向同步一次）
```

### 历史爆款怎么变成"记忆"

```
upload/hits/ 里的新视频
        ▼
ffprobe 元数据 → 转写 → 关键帧 → 大模型结构拆解
        ▼
hit_videos（一条视频） + hit_structure（hook_opening/tension_build/peak_moment/…）
        + hit_themes（产品功效揭秘 / 限时福利 / 用户见证 …）
        ▼
以后每次挑段、起标题、写话术，都会拿这些主题做匹配与打分
```

学习是**打分与选段层面**的：记忆影响"这一次挑哪几段、往哪个主题靠、用什么句式"，
不会去改 GLB 本体的检测参数，也没有"读外部爆点配置"这种开关。

## 九、故障排查

### Hermes 无法启动

| 症状 | 原因 | 解决方法 |
|------|------|---------|
| `EADDRINUSE: port 17841` | 上一次的服务还活着（或有两个守护在抢） | 双击根目录 `停止全家桶.cmd` 再 `启动GLB.cmd`；守护单例锁 17899，第二个守护会自己退出，属正常 |
| `Cannot find module` | `node_modules` 缺了，或用了和运行时不一致的 Node | 用随包 `GLB\node\node.exe`；重装依赖也要同一个大版本 |
| `better-sqlite3` 加载失败 | 原生模块编译版本不匹配 | 用 v22 重装：`npm install`，或 `npm rebuild better-sqlite3` |
| 服务起来了但看板打不开 | 大概率绑了非回环地址或被防火墙拦 | 检查 `server.host` 是否被改成 `0.0.0.0` |

### 看不到任何输出，是不是死了？

不是。服务是零窗口拉起的（`GLB/run-hidden.js` = CREATE_NO_WINDOW），stdout 直接丢弃，
那个曾经显示启动日志的黑窗口已经不存在了。要确认存活：

```
浏览器打开 http://127.0.0.1:17841/health     →  {"ok":true,...}
..
ode
ode.exe srchermes.js --status       →  Ollama 连接状态、模型列表、数据库统计、端口
type ..Hermesdataguard.log                 →  守护最近干了什么
type ..Hermesdatacrash.log                 →  崩溃留痕（超 1MB 轮转成 crash.log.old）
```

想实时看日志就前台跑一次：`..\node\node.exe src\hermes.js`。

### Ollama 相关

| 症状 | 原因 | 解决方法 |
|------|------|---------|
| `Ollama is not running` / 算力灯红 | Ollama 没起 | 双击根目录 `启动GLB.cmd`（没有菜单，直接一键起全套）；或 `GLB\Ollama\ollama.exe serve` |
| 端口通、模型列表是空的 | 官网装的**桌面版 Ollama** 抢了 11434，读的是 `%USERPROFILE%\.ollama\models` | 禁用桌面版自启（本机已把启动项改名 `Ollama.lnk.disabled-20261111`），再「停止全家桶」→「启动GLB」 |
| 隐藏启动报 `0x800700E8` | 系统默认终端是 Windows Terminal，控制台别名把启动搞崩 | 把 `HKCU\Console\%%Startup` 的 `DelegationConsole`/`DelegationExe` 钉回 conhost（零 GUID），详见全家桶 `GLB\说明.txt` |
| `LLM 未返回内容` | 模型名没带 `-chat`，拿到的是思考版/基础版 | 用 `qwen3:8b-chat` |
| 首次推理很慢 | 加载模型 | 正常，首次约 30-60 秒，后续秒级 |
| 报 CUDA OOM 但健康检查正常 | 残留的 `llama-server.exe` 僵尸进程吃光显存 | `停止全家桶.cmd` 会一起清；`start-glb.cmd` 启动时也会先清一遍 |

### 云端长直播不转写 / 报 401

401 = key 的问题（无效或过期），不是模型问题：`..
ode
ode.exe scriptssetup-cloud.mjs test` 逐条探，
`test-asr` 真发一段音频验。超时/`fetch failed` 才是代理的问题 —— 启动脚本会把系统代理导出给子进程，
改过代理设置后重新「启动」一次。云端整条链路挂掉时会自动回落本地 sherpa + 本地模型，慢但能出结果。
当前随包的 key 处于 401 失效状态，需要换。

### 想再按记忆挑一遍片段，该点哪里？

出片台的「用爆款记忆重挑片段」（`POST /highlight/rerank`）是唯一的手动入口，没有第二套重挑路径。
首次分析由调度器在素材落地后自动完成；某一步失败的错误面板里「重试」重跑当前这一步。

### 数据库重置

```bash
# 备份
copy data\hermes.db data\hermes.db.bak

# 重置（删除后重启会自动重建）
del data\hermes.db
..\node\node.exe src\memory\store.js --init
```

逐字稿缓存是独立的一层，清它不需要动库：删 `data\transcript-cache\*.json` 即可（下次分析重转写）。

### 改代码之后

```
cd GLB\Hermes
..\node\node.exe scripts\run-tests.mjs        # 全量单测 416 个，不需要任何服务在跑
```

## 许可证

AGPL-3.0-only — 与 GLB 保持一致，自由使用、修改、分发。

---

## 技术栈

| 组件 | 技术 | 版本/默认值 |
|------|------|------------|
| 运行时 | Node.js（全家桶便携版） | 要求 >= 18，实际随包 v22 |
| Web 服务 | Express | 4.21 |
| 数据库 | better-sqlite3 (SQLite) | 11.x |
| 本地推理 | Ollama + qwen3:8b-chat（视觉 qwen2.5vl:7b） | ollama 0.32.9 |
| 云端推理 | OpenAI 兼容中转的长上下文引擎；备用 DeepSeek / Zen | 默认 key 失效（401），待更换 |
| 语音转写 | 桌面端复用 → 云端 ASR → 本地 sherpa-onnx 兜底 | `sherpa-onnx-node` |
| 视频处理 | 全家桶自带 ffmpeg/ffprobe | — |
| 逐字稿缓存 | 文件 JSON，`data/transcript-cache/` | 持久，随打包走 |
| 向量检索 | 余弦相似度 | **默认关闭**（`embeddingModel` 为空即降级为类型/关键词匹配） |
| 遗留依赖 | chokidar 3.6 | 代码里没有使用，历史设计残留 |

