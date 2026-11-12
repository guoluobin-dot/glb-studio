# GLB Studio 全家桶

转写、爆点检测、成片都在本地完成。长直播用本地模型，长直播自动切到长上下文引擎。

## 启动

双击：

```
启动GLB.cmd
```

一个入口启动全部：Ollama（11434）→ Hermes 守护 → Hermes 算法服务（17841）→ GLB Studio 窗口。双击后**不会留下任何黑窗口**：启动脚本把全部工作交给隐藏进程后自己立刻退出（一闪而过，没有可误关的东西），Ollama/守护/Hermes 静默后台运行，约十几秒后 GLB Studio 窗口自己弹出来。就绪与否看界面右上角状态灯；启动出错会弹对话框并写 `GLB\start-error.log`。

## 停止

双击：

```
停止全家桶.cmd
```

按顺序收起 GLB Studio、Hermes、守护、Ollama，连 Ollama 遗留的 llama-server 一起清（不清的话几个僵尸进程就能吃光显存，之后每次推理都 CUDA OOM，而健康检查仍然显示正常）。

## 找爆款只有一个入口

出片台的「用爆款记忆重挑片段」是唯一的手动重挑入口（确定性打分、不烧大模型，
命中记忆的理由会逐条列出）。顶栏的「重新找爆点」按钮已于 2026-11-11 移除：
它只是对同一份逐句稿重跑一遍 LLM，慢、花钱、结果还和第一次差不多。
首次分析在素材上传后自动进行；分析失败时错误弹窗里的「重试」仍会重跑完整分析，
这条兜底路径没有动。
## 界面提示「请先双击 启动GLB.cmd」是什么意思

那是 GLB Studio 在告诉你 Hermes 算法服务没起来。现在根目录就有这个文件，双击它即可 —— 以前这个名字的文件在全家桶里并不存在，真正的脚本叫 `GLB\start-glb.cmd`，藏在子目录里，所以提示等于指了个空。

## 端口被占用 / 启动后界面还是红的

先双击 `停止全家桶.cmd` 再启动。守护只会在 Hermes 探不到时拉起它，不会替你清理上一次的残留进程。

## 目录

| 目录 | 内容 |
|---|---|
| `GLB\` | 启动/停止脚本本体、守护、Ollama、便携 Node 运行时 |
| `GLB\GLB\` | 界面主程序 GLB Studio（自带 ffmpeg/ffprobe） |
| `GLB\GLBUserData\` | sherpa 转写模型、渲染缓存、项目数据 |
| `GLB\output\` | 转写、切片、成片输出目录 |
| `GLB\Hermes\` | 算法服务（Node），配置在 `config\default.json` |

## 换了 API key 之后

云端链路的两把 key 都放在 `GLB\Hermes\config\secrets.local.json`，不进版本库。修改用：

```
cd GLB\Hermes
node scripts\setup-cloud.mjs list          # 看现在配了哪些通道
node scripts\setup-cloud.mjs test          # 逐个探测云端 LLM
node scripts\setup-cloud.mjs test-asr      # 真发一段音频验证音频接口
```

改完等 30 秒热重载；**同一秒内改了两处可能漏掉**（按 mtime 判断），没生效就重启。
