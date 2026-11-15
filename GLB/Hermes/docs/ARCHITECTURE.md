# Hermes AI - 爆款学习与粗剪系统架构

> 这份文档是 2026-09 立项时的架构设计稿。系统早已按这条路线落地，但实现细节和本文的"待验证 / 拟采用"有出入。
> 本次校对只做两件事：把目录结构、联动方式、配置示例和实现状态改成**和当前代码一致**；
> 设计推理（为什么这么分模块、难点在哪）保留原样。
> 接口字段级的真相在 `GLB/Hermes/README.md` 第七节「桌面端契约」，那一份逐条对着代码核过，冲突以它为准。

## 1. 目录结构

```
Hermes/
  src/
    hermes.js               # 主入口（启动服务；--status 打印状态）
    orchestrator/index.js    # Express 服务 + 全部 HTTP 接口 + 学习循环（本系统最大的一个文件）
    scheduler/               # 空闲调度：每 30s 扫 upload/，任务队列 + 并发闸门
      index.js  gpu.js        # gpu.js 判本机 GPU 忙闲，决定放多少任务
    analyzer/                 # 转写与分析
      asr-helper.js           #   ASR 双通道 + 逐字稿缓存（data/transcript-cache/）+ 术语纠错
      sherpa-asr.js           #   本地 sherpa-onnx（含 worker 进程 sherpa-worker.js）
      cloud-asr.js            #   云端转写（分片、并发、失败回落本地）
      hit-analyzer.js         #   爆款视频结构拆解
      live-analyzer.js        #   直播视频主题分段
      ffmpeg-helper.js        #   ffmpeg/ffprobe 定位与封装（抽帧、裁剪、字幕/标题叠加）
      sentence-cutter.js      #   逐句成片（输出 output/sentence/）
      deep-analyzer.js  term-corrector.js  punctuation.js  hotwords.js  theme-taxonomy.js  editable-text.js
    clipper/index.js          # 粗剪：选段组合 + ffmpeg 裁剪
    generator/index.js        # 字幕 / 标题 / 封面 / 话术合成
    memory/store.js           # SQLite 记忆存储（含向量与统计查询）
    bridge/glb-memory.js      # 记忆桥：读写桌面端的 review-memory.json
    llm/                      # 推理通道层
      router.js               #   统一入口（四通道：ollama / gemini / zen / deepseek）
      engine-selector.js      #   按素材形态分派：短片段本地，长直播云端长上下文
      cloud-chain.js          #   云端降级链与可用性判定
      ollama.js  gemini.js  zen.js  deepseek.js  proxy.js  abort.js
    query/index.js            # 待确认问题（超时按默认继续）
    mcp/server.mjs            # MCP 服务入口
    utils/                    # bundle-paths.js（挪盘自愈）/ engine-settings.js（读桌面面板设置）/
                            # media-allowlist.js（素材白名单）/ hardware-tier.js / json-repair.js / read-config.js
  config/
    default.json              # 全部配置项（密钥只放 {env:NAME} 占位符）
    secrets.local.json        # 本机密钥，不进版本库
  data/
    hermes.db                 # SQLite 记忆库
    transcript-cache/         # 逐字稿缓存：持久，随打包一起走
    frames/                   # 抽帧缓存（可重建，打包排除）
    .hermes-secret            # 首次启动生成的本机强密钥
    copywriting-presets.json  clip-rules.json  clip-standard.json  theme-taxonomy.json  active-collection.json
    guard.log  crash.log      # 守护动作 / 崩溃留痕（stdout 不进文件，服务是零窗口启动的）
  upload/
    hits/                     # 历史爆款视频投递目录
    live/                     # 整场直播投递目录
    temp/                     # 分片中间产物（7 天保留期自动清；逐字稿不在这里）
    query/                    # 待确认问题的文件标记
  output/ -> 实际写在 GLB/output/（finished/ draft/ sentence/ transcripts/ highlights/ clips/）
  scripts/run-tests.mjs       # 全量单测入口（360 个）
  docs/ARCHITECTURE.md        # 本文档
```

## 2. 数据库表设计

### 2.1 爆款视频记录
```sql
CREATE TABLE hit_videos (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  video_path TEXT NOT NULL UNIQUE,
  video_name TEXT,
  duration_ms INTEGER,
  file_size INTEGER,
  resolution TEXT,        -- e.g. "1080x1920"
  fps REAL,
  genre TEXT,             -- 直播带货 / 知识分享 / 情感共鸣 / 剧情演绎 / 种草测评
  analysis_status TEXT DEFAULT 'pending',  -- pending / analyzing / completed / failed
  analysis_result TEXT,   -- JSON: 结构拆解结果
  asr_path TEXT,          -- ASR转写文件路径
  created_at TEXT DEFAULT (datetime('now')),
  analyzed_at TEXT
);
```

### 2.2 爆款结构拆解
```sql
CREATE TABLE hit_structure (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  hit_video_id INTEGER REFERENCES hit_videos(id),
  segment_type TEXT NOT NULL,   -- hook_opening / tension_build / peak_moment / resolution_cta / outro
  start_ms INTEGER NOT NULL,
  end_ms INTEGER NOT NULL,
  duration_ms INTEGER,
  description TEXT,             -- AI分析描述
  key_text TEXT,                -- 该段落关键话术
  emotion_tag TEXT,             -- 情绪标签: excitement / curiosity / urgency / trust / humor
  intensity REAL,               -- 强度 0-1
  keyframe_path TEXT,           -- 关键帧图片路径
  created_at TEXT DEFAULT (datetime('now'))
);
```

### 2.3 爆款主题/话题
```sql
CREATE TABLE hit_themes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  hit_video_id INTEGER REFERENCES hit_videos(id),
  theme_name TEXT NOT NULL,     -- e.g. "产品功效揭秘", "限时福利", "用户见证"
  confidence REAL,              -- AI判定置信度
  keywords TEXT,                -- JSON array of keywords
  related_segments TEXT,        -- JSON array of hit_structure IDs
  created_at TEXT DEFAULT (datetime('now'))
);
```

### 2.4 直播视频记录
```sql
CREATE TABLE live_videos (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  video_path TEXT NOT NULL UNIQUE,
  video_name TEXT,
  duration_ms INTEGER,
  file_size INTEGER,
  analysis_status TEXT DEFAULT 'pending',
  asr_path TEXT,
  segment_count INTEGER DEFAULT 0,
  clip_count INTEGER DEFAULT 0,
  created_at TEXT DEFAULT (datetime('now')),
  analyzed_at TEXT
);
```

### 2.5 直播主题分段
```sql
CREATE TABLE live_segments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  live_video_id INTEGER REFERENCES live_videos(id),
  segment_index INTEGER,        -- 第几段
  start_ms INTEGER NOT NULL,
  end_ms INTEGER NOT NULL,
  duration_ms INTEGER,
  theme_name TEXT,                -- AI识别的主题名
  theme_confidence REAL,
  matched_hit_themes TEXT,        -- JSON: 匹配到的历史爆款主题 [{theme_id, similarity}]
  hook_quality REAL,              -- 开头3秒钩子质量 0-1
  peak_count INTEGER DEFAULT 0,   -- 该段落内爆点数量
  transcript_summary TEXT,        -- 该段落内容摘要
  status TEXT DEFAULT 'draft',    -- draft / selected / rejected / clipped
  created_at TEXT DEFAULT (datetime('now'))
);
```

### 2.6 粗剪项目
```sql
CREATE TABLE clip_projects (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  live_video_id INTEGER REFERENCES live_videos(id),
  project_name TEXT,
  status TEXT DEFAULT 'pending',  -- pending / clipping / reviewing / generating / finished / failed
  selected_segments TEXT,       -- JSON array of live_segment IDs
  total_duration_ms INTEGER,
  output_path TEXT,             -- 最终成片路径
  created_at TEXT DEFAULT (datetime('now')),
  updated_at TEXT
);
```

### 2.7 成片输出记录
```sql
CREATE TABLE clip_outputs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  clip_project_id INTEGER REFERENCES clip_projects(id),
  output_type TEXT NOT NULL,    -- video / subtitle / title_overlay / cover
  file_path TEXT,
  duration_ms INTEGER,
  file_size INTEGER,
  metadata TEXT,                -- JSON: 标题文字、字幕条数、封面参数等
  created_at TEXT DEFAULT (datetime('now'))
);
```

### 2.8 用户待确认问题
```sql
CREATE TABLE user_queries (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id INTEGER,           -- 关联的clip_project或hit_video
  query_type TEXT,              -- theme_confirm / hook_select / title_choose / genre_unknown
  question TEXT NOT NULL,
  context TEXT,                 -- JSON: 相关上下文数据
  options TEXT,                 -- JSON array: 可选项
  answer TEXT,                  -- 用户回答
  status TEXT DEFAULT 'pending', -- pending / answered / timeout / auto
  created_at TEXT DEFAULT (datetime('now')),
  answered_at TEXT
);
```
**2026-11 校对**：上面 8 张表都已按设计的列名落地（`src/memory/store.js`）。
实际库里还有设计稿之外的一批表在跑：`video_records` / `highlight_patterns` / `retention_signals` /
`copywriting_patterns` / `speaker_profiles` / `user_style_profile`（早期学习循环），以及
`review_feedback` / `review_edits` / `hit_performance` / `hit_predictions` / `collections` /
`openings_cache` / `hotwords`（后来加的反馈回流、真实表现、IP 文件夹、钩子挖取、热词）。
其中 `performance-memory.json` 那条线要留意：**真实播放量绝不伪造写入**，只接受回填。

## 3. 模块接口设计

> 下面是设计期的接口草图，用来说清各模块的边界。落地文件名与 §1 的目录结构一致：
> `clipper/index.js` 对应 Clipper，`generator/index.js` 对应 ContentGenerator，
> `query/index.js` 对应 UserQuery，`scheduler/index.js` 对应 IdleScheduler。
> 草图里的字段/返回值形状已随实现漂移，别当契约读；契约看 README「桌面端契约」。

### 3.1 HitAnalyzer (爆款分析器)
```javascript
class HitAnalyzer {
  async analyze(videoPath) {
    // 1. ffprobe获取元数据
    // 2. ASR转写（多级兜底：桌面端随请求带来的逐句稿 → transcript-cache 缓存 → 云端 ASR → 本地 sherpa）
    // 3. 关键帧提取（ffmpeg -vf select='gt(scene,0.3)')
    // 4. Ollama分析：输入转写文本+关键帧描述，输出结构拆解JSON
    // 5. 写入 hit_videos + hit_structure + hit_themes
    return { hitVideoId, segments, themes };
  }
}
```

### 3.2 LiveAnalyzer (直播分析器)
```javascript
class LiveAnalyzer {
  async analyze(videoPath) {
    // 1. ffprobe获取元数据
    // 2. ASR转写
    // 3. Ollama主题分段：输入完整转写文本，输出 [{theme, start, end, confidence}]
    // 4. 对每个段落匹配历史爆款主题（向量相似度）
    // 5. 写入 live_videos + live_segments
    return { liveVideoId, segments };
  }
}
```

### 3.3 Clipper (粗剪引擎)
```javascript
class Clipper {
  async createProject(liveVideoId) {
    // 1. 读取 live_segments
    // 2. 按匹配度排序，选择最佳段落组合
    // 3. 对每个选中段落：提取黄金3秒钩子（在 clipper 内部完成，没有独立的 hook-finder 模块）
    // 4. 创建 clip_project，写入 selected_segments
    // 5. 如有不确定，创建 user_queries 记录，暂停等待
    return { projectId, segments, pendingQueries };
  }

  async clip(projectId) {
    // 1. 读取 selected_segments 的时间戳
    // 2. 调用 ffmpeg 裁剪片段（concat或独立片段）
    // 3. 更新 clip_project.status = 'reviewing'
    return { clipPaths, durations };
  }
}
```

### 3.4 ContentGenerator (内容生成器)
```javascript
class ContentGenerator {
  async generateSubtitles(clipProjectId) {
    // 1. 读取ASR转写结果
    // 2. 按裁剪后的时间范围过滤
    // 3. 生成 .srt 字幕文件
    return subtitlePath;
  }

  async generateTitle(clipProjectId) {
    // 1. 读取段落主题 + 历史爆款标题模板
    // 2. Ollama生成标题（emoji + 钩子式表达）
    // 3. 返回标题文本（后续通过ffmpeg drawtext叠加到视频上方）
    return { title, subtitle };
  }

  async generateCover(clipProjectId) {
    // 1. 提取视频第一帧（ffmpeg -ss 0 -vframes 1）
    // 2. 叠加标题文字（ffmpeg drawtext）
    // 3. 可选：叠加品牌色边框、产品图等
    return coverPath;
  }
}
```

### 3.5 UserQuery (用户交互)
```javascript
class UserQuery {
  async ask({ projectId, type, question, options, context }) {
    // 1. 写入 user_queries 表
    // 2. 暂停关联的clip_project
    // 3. 通知用户：
    //    a. 看板「❓ 待确认」页（/dashboard，唯一真正的用户界面）
    //    b. upload/query/ 下创建 query_<id>.pending 标记文件（留痕/外挂通路）
    //    c. IPC 弹窗：未实现，桌面端不读 user_queries
    return queryId;
  }

  async checkAnswer(queryId) {
    // 1. 查询 user_queries 表
    // 2. 如果已回答，恢复流水线继续
    // 3. 如果超时（30分钟无回答），使用默认选项自动继续
    return { answered, answer };
  }
}
```

### 3.6 IdleScheduler (空闲调度)
```javascript
class IdleScheduler {
  start() {
    // 1. 每30秒扫描 upload/hits/ 目录，发现新文件触发 HitAnalyzer
    // 2. 每30秒扫描 upload/live/ 目录，发现新文件触发 LiveAnalyzer
    // 3. 当没有分析任务时，自动触发 Clipper 处理待剪辑的直播
    // 4. 维护一个任务队列，避免并发冲突
  }
}
```

## 4. 与 GLB 联动方案

### 4.1 落地情况（2026-11 校对）

| 联动方式 | 场景 | 状态 |
|---------|------|------|
| **HTTP 接口** | 桌面端出片台的每一次操作 | 已实现，这是主路径：`/health` 探活、`/highlight/rerank` 按记忆重挑、`/pipeline/generate` 出片。字段见 README 第七节 |
| **目录投递** | 批量喂素材、无人值守 | 已实现：调度器每 30s 扫 `upload/hits/` 与 `upload/live/` |
| **复用桌面端逐句稿** | 素材已经在 GLB 里转写过 | 已实现：桌面端把逐句稿放在请求体里带过来；没带则读 `data/transcript-cache/` 缓存 |
| **记忆桥（文件）** | 让桌面端"AI 找爆点"吃到 Hermes 经验 | 已实现：`bridge/glb-memory.js` 读写桌面端 `review-memory.json`，每小时自动双向同步，`POST /pipeline/bridge-sync` 手动催 |
| **直接调 ffmpeg** | 裁剪/叠加/封面/抽帧 | 已实现：`analyzer/ffmpeg-helper.js` 在若干已知位置里找 ffmpeg/ffprobe（`analyzer.ffmpegPath` 留空即自动探测） |
| ~~GLB IPC 反向调用~~ | 原设想把转写甩给 GLB 跑 | 未采用。Hermes 自己集成了 sherpa-onnx，不需要反向调 GLB |
| ~~Webhook 事件推送~~ | 原设想 GLB 每完成一阶段推一条 | 未实现。服务里没有 `/webhook` 路由，只有鉴权中间件沿用了 webhookSecret 这个名字 |
| ~~chokidar 监听输出目录~~ | 原设想监听 GLB 的 4 个输出目录 | 未实现。`chokidar` 只是 `package.json` 里的残留依赖，代码没有任何 import；`config.watch` 同理无消费方 |

### 4.2 具体策略（当前实现）

**ASR 转写** — 按优先级逐级兜底（`analyzer/asr-helper.js`）：

1. 桌面端随请求带过来的逐句稿（最准、零成本）
2. `data/transcript-cache/` 里的历史缓存（持久；旧版本写在 `upload/temp/`，那些键仍按 legacy 读，读到即搬走）
3. 云端 ASR（长直播主力，分片 + 并发，见 `analyzer/cloud-asr.js`）
4. 本地 sherpa-onnx（离线免费兜底，复用 GLB 自带模型）
5. 全部不可用才报"需要先转写"

转写之后统一过术语纠错 + 标点（`term-corrector.js` / `punctuation.js` / `hotwords.js`）。

**视频处理** — 一律 Hermes 直接调 ffmpeg，不经过桌面端：

- 裁剪：`ffmpeg -ss <start> -t <duration> -i input.mp4 -c copy output.mp4`（不解码重编码）
- 标题叠加：`drawtext`。文本必须先过 `escapeDrawtext()`，LLM 或用户写的括号/冒号/反斜杠会破坏滤镜语法
- 字幕叠加：`subtitles=subs.srt`
- 抽帧：`select='gt(scene,0.3)'`（阈值取 `analyzer.keyframeThreshold`），落到 `data/frames/`，可随删随重建

### 4.3 数据流（当前实现）

```
upload/hits/ 新文件  →  调度器认领  →  hit-analyzer：ffprobe 元数据 → ASR → 抽帧 → 大模型结构拆解
                                        → hit_videos / hit_structure / hit_themes

upload/live/ 新文件  →  调度器认领  →  live-analyzer：ASR → 主题分段 → 匹配历史爆款主题 → 钩子打分
                                        → live_videos / live_segments
                                        → 拿不准的写 user_queries（看板「待确认」，30 分钟自动按默认继续）

[空闲调度]          →  clipper：读 live_segments → 选段 → ffmpeg 裁剪 → clip_projects
                   →  generator：字幕(.srt) / 标题(drawtext) / 封面(关键帧+标题) → clip_outputs
                   →  产物落 GLB/output/finished，逐句成片落 GLB/output/sentence

桌面端出片台         →  POST /highlight/rerank（按爆款记忆重挑片段，句级打分，输出毫秒时间轴）
                   →  POST /pipeline/generate（出片，逐句稿随请求带上，避免重烧转写）
                   →  采用/否决 → 记忆桥写回 review-memory.json，下一轮找爆点自动生效
```

模块内部的具体类与方法签名以代码为准，本文不再逐字段维护。

## 5. 配置项实际落地的形状

设计稿里这一节写的是"准备新增哪些配置"。现在它们都在 `config/default.json` 里了，
但形态和当初的设想有出入，按现状记一份（**绝对路径会被挪盘自愈改写**，见 §6 与 `utils/bundle-paths.js`）：

```jsonc
{
  "server":   { "host": "127.0.0.1", "port": 17841 },   // 只绑回环，改 0.0.0.0 前先想清楚鉴权
  "ollama":   { "baseUrl": "http://127.0.0.1:11434/v1", "chatModel": "qwen3:8b-chat",
                "visionModel": "qwen2.5vl:7b", "embeddingModel": "",  // 空 = 向量检索关闭
                "timeout": 600000, "temperature": 0.7, "maxTokens": 4096 },
  "llm":      { "provider": "ollama", "relay": [] },     // ollama | gemini | zen | deepseek
  "gemini":   { "baseUrl": "<中转地址>/v1", "model": "<长上下文模型>", "apiKey": "{env:GEMINI_API_KEY}",
                "protocol": "openai-compatible", "auth": "bearer", "maxTokens": 16384 },
  "deepseek": { "apiKey": "{env:DEEPSEEK_API_KEY}" },    // 可选备用通道
  "zen":      { "allowCloud": false },                   // 默认不参与
  "analyzer": { "ffmpegPath": "",                        // 留空 = 自动探测
                "keyframeThreshold": 0.3, "termCorrect": true,
                "cloudAsr": { "enabled": true, "provider": "gemini", "chunkSeconds": 300,
                              "concurrency": 2, "priority": "before-local", "fallbackToLocal": true,
                              "maxMinutesPerRun": 0, "apiKey": "{env:CLOUD_ASR_API_KEY}" } },
  "upload":   { "hitsDir": "<桶>/Hermes/upload/hits", "liveDir": "<桶>/Hermes/upload/live",
                "tempDir": "<桶>/Hermes/upload/temp", "retentionDays": 7,
                "maxFileBytes": 8589934592, "maxTotalBytes": 53687091200 },
  "output":   { "finishedDir": "<桶>/output/finished", "draftDir": "<桶>/output/draft" },
  "glb":      { "outputWatchDir": "<桶>/output", "transcriptDir": "<桶>/output/transcripts",
                "highlightDir": "<桶>/output/highlights", "clipDir": "<桶>/output/clips",
                "exePath": "<桶>/GLB/GLB Studio.exe", "webhookSecret": "…出厂弱口令会被自动替换" },
  "clipper":  { "durationPreset": "point",               // point 50s / compare 240s / song 480s / lesson 780s
                "targetClipDurationSec": null, "autoTrimToTarget": true,
                "minHookQuality": 0.6, "maxClipsPerLive": 10,
                "autoConfirmTimeoutMs": 1800000,         // 待确认 30 分钟自动按默认继续
                "visionReview": true, "visionMaxFrames": 8 },
  "generator":{ "titleFontSize": 48, "subtitleFontSize": 32, "coverCandidates": 6, "subtitleCorrect": true },
  "performance": { "maxConcurrentLlm": 1, "lightCtx": 8192, "heavyCtx": 8192, "visionCtx": 4096,
                    "segmentChunkSeconds": 240, "prescreen": true, "prescreenMinChars": 260 },
  "scheduler": { "enabled": true, "scanIntervalMs": 30000, "maxConcurrentTasks": 2,
                 "transcribeOnBusy": true, "priorityFirst": true },
  "security":  { "extraAllowedDirs": ["<整盘>", "<桶根>"] }   // 素材路径白名单
}
```

和设计稿不同的地方，逐条记下来免得又被"照原样改回去"：

- `analyzer.asrMode: "glb_ipc"` 没有实现，也不会有：转写走 asr-helper 的多级兜底，不反向调桌面端。
- `clipper` 的时长不是"提示词里写死 30-90 秒"。现在按 `durationPreset` 档位推导（值来自真实爆款素材分布），
  优先级 `targetClipDurationSec` > `durationPreset` > 默认 `point`。
- 密钥一律写成 `{env:NAME}` 占位符，真值在 `config/secrets.local.json`；手改配置请用
  `scripts/setup-cloud.mjs`，它会顺手同步桌面端「引擎」面板，避免两处不一致。
- `logging` 一节存在但**没有消费方**：服务是零窗口启动的，stdout 被丢弃，只有
  `data/guard.log`（守护）和 `data/crash.log`（崩溃留痕）是真在写的文件。

## 6. 用户交互机制

### 6.1 何时需要向用户提问

1. **主题不确定**：某段的主题分类拿不准（`query_type = theme_confirm`）
2. **钩子选择**：多个候选开头钩子需要人挑（`hook_select`）
3. **标题生成**：给了几个标题方案等用户选/改（`title_choose`）
4. **爆款类型未知**：新素材风格和已有模型差太远（`genre_unknown`）

第 5 条"话术冲突"没有实现，实际枚举只有上面四类加一个 `other`（`src/query/index.js`）。
提问的入口在粗剪环节：`clipper/index.js` 判定拿不准时写一条 `user_queries`，流水线停在 `reviewing`。

### 6.2 提问方式（当前只有一条真通路）

- **看板**：`http://127.0.0.1:17841/dashboard` 的「❓ 待确认」页，选项直接点，`POST /queries/:id/answer` 回填
- **文件标记**：`src/query/index.js` 会往 `upload/query/` 落一份 `query_<id>.pending`，回答后删掉；它是留痕/外挂通路，不是用户界面
- ~~IPC 弹窗~~：**未实现**。桌面端不读 `user_queries`，不会替 Hermes 弹确认框

### 6.3 超时自动处理

- 30 分钟没人回答（`clipper.autoConfirmTimeoutMs`）→ 按默认选项继续，答案前缀记 `[AUTO]`，事后仍可人工修正
- 检查由调度器每轮 tick 调 `userQuery.checkTimeouts()` 驱动；调度器满载时也会跑这一段，不会因为一场长分析把超时判定一起卡住

## 7. 技术难点与风险（落地情况）

### 7.1 ASR 转写

- **难点**：GLB 用的是 sherpa-onnx，当时担心 Hermes 复用不了它的 ASR。
- **结果**：这个担心不成立。Hermes 直接集成了 `sherpa-onnx-node`，复用 GLB 自带的 sense-voice/paraformer
  模型离线跑，另加一条云端 ASR 通道专供长直播。设计稿里的"方案 A 走 IPC""方案 B 自己塞 whisper.cpp"都没用上。
- **仍然存在的坑**：逐字稿必须缓存住，否则一场三小时的素材每动一次就重烧一遍。所以缓存从 `upload/temp/`
  （7 天保留期，会被扫掉）搬进了 `data/transcript-cache/`（持久，随打包走）。
  旧键仍按 legacy 读，读到即搬走。

### 7.2 视频处理性能

- **难点**：RTX 4060 8GB，数小时直播的转写 + 分析 + 裁剪很吃资源。
- **实际做法**：`performance` 一节限并发（`maxConcurrentLlm=1`）、分上下文预算（light/heavy/vision）、
  `prescreen` 预筛把没内容的段直接跳过大模型；`scheduler/gpu.js` 按 GPU 忙闲决定放行几个任务；
  裁剪用 `-c copy` 不重编码。
- **另一个必须记住的坑**：请求被中断时 Ollama 会留下 `llama-server.exe` 僵尸进程，十几个就能吃光显存，
  之后每次推理都 CUDA OOM，而 `/api/tags` 健康检查照样正常。停止脚本与启动脚本都会清它们。

### 7.3 Ollama 长文本限制

- **难点**：数小时直播的逐句稿塞不进本地 8B 的窗口。
- **实际做法**：不再试图"分段硬塞本地"，而是 `llm/engine-selector.js` 判定素材形态：
  时长 ≥ 45 分钟、逐句稿超过本地安全窗口、或本地跑得动但等不起 —— 任一命中就改走云端长上下文引擎；
  云端不可用再回落本地逐段跑。上下文预算按**配置里真实请求的窗口**算，不是模型能力上限。

### 7.4 GLB IPC 能力未知

- 这一条已经作废：最终方案不反向调用桌面端，桌面端只通过 HTTP 契约调 Hermes。
  当时的顾虑（"25 个 IPC handler 能不能反向用"）不再影响任何设计。

## 8. 实现状态

| 模块 | 落地位置 | 状态 |
|------|---------|------|
| 数据库表 + 配置 | `memory/store.js`、`config/default.json` | 已完成（表比设计稿多，见 §2 校对说明） |
| HitAnalyzer | `analyzer/hit-analyzer.js` | 已完成 |
| LiveAnalyzer | `analyzer/live-analyzer.js` | 已完成 |
| ASR 双通道 | `analyzer/sherpa-asr.js` + `analyzer/cloud-asr.js` + `analyzer/asr-helper.js` | 已完成，含逐字稿持久缓存 |
| IdleScheduler | `scheduler/index.js`（+ `scheduler/gpu.js`） | 已完成，30s 扫描 + 忙闲分级 + 手动「扫一遍」互斥 |
| Clipper | `clipper/index.js` | 已完成 |
| ContentGenerator | `generator/index.js` | 已完成（字幕/标题/封面；封面带视觉挑选） |
| UserQuery | `query/index.js` | 已完成，出口只有看板（IPC 弹窗那条路没做） |
| Dashboard | `orchestrator/index.js` 内嵌单页 | 已完成，五个页签 |
| 记忆桥 | `bridge/glb-memory.js` | 已完成，每小时双向同步 |
| 逐句成片 | `analyzer/sentence-cutter.js` | 设计稿之外新增，输出 `output/sentence/` |
| MCP 入口 | `mcp/server.mjs` | 设计稿之外新增 |
| Webhook / 文件监听 | — | 未实现，已从文档里当作既有能力删除（见 §4.1） |

