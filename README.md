# GLB知识博主直播切片知识库自动剪辑工具0.1版本

> 0.1 版本（2027-01-01 正式命名）。桌面端可执行文件仍沿用 `GLB Studio.exe` 旧文件名，以兼容已有数据目录与启动脚本。

转写、爆点检测、成片都在本机完成。分析引擎按素材形态自动分派：短片段走全家桶自带的本地 Ollama（qwen3:8b-chat），长直播（约 45 分钟以上，或逐句稿超出本地模型窗口）自动改走云端长上下文引擎，不需要手动切。

## 界面预览

**工作台** —— 上传直播后在这里看逐句稿和爆点候选：

![工作台](docs/screenshots/工作台.png)

**候选逐句精修** —— 双击候选进审阅台，框选删字，只看字幕就能跨段删：

![工作台2](docs/screenshots/工作台2.png)

**爆款记忆库** —— 每个 IP 老师独立攒经验，越用越准：

![记忆库](docs/screenshots/记忆库.png)

**审阅台** —— 候选片段逐条过一遍：改标题、钩子、起止点：

![审片台](docs/screenshots/审片台.png)

**出片选项** —— 拼成片、生成字幕：

![出片选项](docs/screenshots/出片选项.png)

**字幕与标题样式** —— 预设可保存、套用、删除：

![字幕与标题](docs/screenshots/字幕与标题.png)

**封面与结尾带货** —— 自定义封面图和文案，结尾带货视频在「片头片尾」页签里换：

![封面+结尾自定义带货](docs/screenshots/封面+结尾自定义带货.png)

---

## 启动

双击：

```
启动GLB.cmd
```

一个入口启动全部：Ollama（11434）→ Hermes 守护 → Hermes 算法服务（17841）→ GLB Studio 窗口。

**全程不留黑窗口。** 启动器只做一件事：把全部工作交给 `GLB\run-hidden.js` 拉起的隐藏进程，然后自己立刻退出 —— 屏幕上一闪而过，之后没有任何可以误关的窗口。真正的启动脚本 `GLB\start-glb.cmd` 也是隐藏运行的（里面禁止 `pause`，失败只写日志加弹框），Ollama、守护、Hermes 三个服务都以零窗口方式在后台跑。以前那个需要盯着看、关早了就把界面一起带走的黑色命令行窗口已经没有了。

就绪与否看界面右上角状态灯（Hermes 与 Ollama 各自探 `/health`）。启动出错会弹对话框，详情写 `GLB\start-error.log`。

直接双击 `GLB\GLB\GLB Studio.exe` 也能起来：主进程会自己找到全家桶根目录（认 `hermes-guard.js` 这个标志文件）并把服务拉起来，通常一两分钟内就绪。

## 停止

双击：

```
停止全家桶.cmd
```

按顺序收起 GLB Studio、Hermes、守护、Ollama，连 Ollama 遗留的 llama-server 一起清（不清的话几个僵尸进程就能吃光显存，之后每次推理都 CUDA OOM，而健康检查仍然显示正常）。

## 找爆款只有一个入口

出片台的「用爆款记忆重挑片段」是唯一的手动重挑入口（后端 `POST /highlight/rerank`：确定性打分、不烧大模型，命中记忆的理由逐条列出）。

除此之外只有自动路径：素材上传后调度器每 30 秒扫一遍 `upload/`，自动完成首次分析；某一步失败的错误面板里，「重试」重跑当前这一步。没有第二个"重新找一遍爆点"的按钮，也没有并存的两条入口。

## 界面提示「Hermes 算法服务未运行」是什么意思

那是 GLB Studio 在告诉你 17841 上的算法服务没起来 —— 转写、爆点检测和成片都由它承担。双击根目录的 `启动GLB.cmd` 即可；提示里还给出日志位置 `GLB\Hermes\data`（`guard.log` 是守护动作，`crash.log` 是崩溃留痕）。

## 端口被占用 / 启动后界面还是红的

先双击 `停止全家桶.cmd` 再启动。守护只会在 Hermes/Ollama 探不到时拉起它们，每 60 秒一轮，不会替你清理上一次的残留进程。

## 目录

| 目录 | 内容 |
|---|---|
| `GLB\` | 启动/停止脚本本体、守护、Ollama、便携 Node 运行时 |
| `GLB\GLB\` | 界面主程序 GLB Studio（自带 ffmpeg/ffprobe） |
| `GLB\GLBUserData\` | sherpa 转写模型、渲染缓存、项目数据 |
| `GLB\output\` | 转写、切片、成片输出目录 |
| `GLB\Hermes\` | 算法服务（Node），配置在 `config\default.json` |
| `GLB\Hermes\data\transcript-cache\` | 逐字稿缓存（持久，随打包一起走） |

## 打包与换机

`打包GLB.cmd` 先把整套服务停干净，再用 Windows 自带 `tar.exe` 以 STORE（不重压缩）模式打成 `GLB-Studio-portable-<日期>.zip`，十几 GB 几分钟走完。排除项只有这些：

- `GLB-Studio-portable-*.zip`（不把上一次的包再装一遍）
- `GLB/GLB/resources/app.asar.bak*`（改界面时的回滚备份，两份就 180MB）
- `GLB/Hermes/upload/temp`（上传分片中间产物，本机保留 7 天）
- `GLB/Hermes/data/frames`（抽帧缓存，运行时自动重建）
- `GLB/Hermes/data/.tmp-*`、`*.log`、`*.db-wal`、`*.db-shm`
- `GLB/GLBUserData/` 下的 Electron 登录态：`render-cache`、`Local Storage`、`Session Storage`、`Network`、`shared_proto_db`
  （换一台机器毫无用处，还可能带着 cookie；`GLBUserData` 里其余内容 —— 转写模型、项目数据 —— 必须一起走）

**逐字稿缓存 `GLB/Hermes/data/transcript-cache/` 不在排除项里**，和爆款记忆库 `hermes.db` 一起随包走：换电脑后旧素材仍能按记忆重挑片段，不必重烧一遍转写。搬到新机器后如果配置里写死的老路径不存在，服务会自动回退到全家桶内的相对目录（`GLB/Hermes/src/utils/bundle-paths.js`）。

## 测试

全量单测 416 个，不依赖任何在跑的服务（2027-01-01 实测全绿）：

```
cd GLB\Hermes
..\node\node.exe scripts\run-tests.mjs
```

脚本一律用全家桶自带的 `GLB\node\node.exe`（便携 Node v22），不碰系统 Node。

## 云端 API key（当前是 401 失效状态，等你换）

云端链路只在分析长直播时用到，密钥放在 `GLB\Hermes\config\secrets.local.json`（不进版本库）：

| 变量 | 用途 |
|---|---|
| `GEMINI_API_KEY` | 长上下文云端 LLM（中转地址见 `config\default.json` 的 `gemini.baseUrl`） |
| `CLOUD_ASR_API_KEY` | 长直播的云端转写（`analyzer.cloudAsr`） |
| `DEEPSEEK_API_KEY` | 可选备用通道，当前没配 |

随包带来的那两把 key 现在**返回 401（key 无效/过期）**，属于待更换状态 —— 不要当成"已配好可用"。换 key 用现成脚本：

```
cd GLB\Hermes
..\node\node.exe scripts\setup-cloud.mjs list                       # 看现在配了哪些通道
..\node\node.exe scripts\setup-cloud.mjs gemini <key> [baseUrl] [模型]  # 换云端 LLM key
..\node\node.exe scripts\setup-cloud.mjs asr <baseUrl> <key> <音频模型> [语言]
..\node\node.exe scripts\setup-cloud.mjs test                         # 逐个探测云端 LLM
..\node\node.exe scripts\setup-cloud.mjs test-asr                     # 真发一段音频验证音频接口
```

改完约 20 秒内自动热重载（服务每 20 秒查一次 `config\default.json` 和桌面端 `engine-settings.json` 的修改时间），不用重启；等上一分钟还没生效再重启。桌面端「引擎」面板里填的 key 也走同一套判定，谁新用谁。

## 两个已经踩过的系统级坑

- **Windows Terminal 当默认终端会报 0x800700E8**：隐藏启动的服务继承到 WT 的控制台别名，启动直接失败。已把 `HKCU\Console\%%Startup` 的 `DelegationConsole` / `DelegationExe` 钉回 conhost（零 GUID `{00000000-0000-0000-0000-000000000000}`）。换机器若再出现 0x800700E8，照这一条改回去。
- **桌面版 Ollama 的开机自启已禁用**：它常驻时会抢走 11434，`/api/tags` 照样回 200，但读的是 `%USERPROFILE%\.ollama\models` 那个空目录，全家桶自带的模型没人读，表现和 Ollama 没起一模一样。这台机器上的自启项已改名成 `Startup\Ollama.lnk.disabled-20261111`，别把它恢复回来。
