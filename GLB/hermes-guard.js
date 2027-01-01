/**
 * Hermes 守护（Node 版）—— 2026-09-25 取代 Hermes守护.vbs
 *
 * 【为什么换掉 VBS 版】
 * VBS 版靠 WMI 数同名进程做单例。但脚本开头是 `On Error Resume Next`，
 * 一旦 WMI 查询失败（或被策略限制），异常被吞掉、计数停在 0，
 * 判断就恒为"没有其他实例"，于是每点一次启动脚本就多一个守护 —— 实测攒了 3 个。
 * 多个守护会各自探测、各自拉起 Hermes，有抢 17841 端口的风险。
 * 这里改用「端口独占」：listen 失败即说明已有实例，直接退出。原子、无依赖、可测。
 *
 * 【职责】
 *   每 60s 探一次 /health；探不到就拉起 Hermes（限速 + 拉起后轮询等
 *   /health 就绪，≤90s，不做"固定睡 30s"的拍脑袋等待 —— 2026-10-21 改）。
 *   2026-10-05 起同时看护 Ollama（11434），见 ensureOllama 的说明。
 *
 * 【停止】停止全家桶.cmd 会连它一起杀（按命令行匹配 Hermes守护）。
 * 单例锁是进程级的，进程一死锁就释放，不会留下残留状态。
 */
const net = require('net');
const path = require('path');
const fs = require('fs');
const { spawn, execFileSync } = require('child_process');

/*
 * 回环永不走代理（2026-11-11 实测教训）：本机代理（clash/熊猫上网）对
 * "非系统代理进程"的 127.0.0.1 连接会直接掐断（curl 能过、Node/.NET 被
 * socket hang up）。守护一旦被带 HTTP_PROXY + NODE_USE_ENV_PROXY 的环境
 * 拉起（终端里直接开主程序、或被测试会话拉起），健康检查就全盲，会把
 * 活服务误判成死的、反复杀拉，界面灯乱闪。
 * 这里在进程启动的最开头补 NO_PROXY —— undici 的 EnvHttpProxyAgent 只在
 * 启动时读一次环境变量，必须改 process.env 本身才有效，放在所有探测之前。
 */
if (!process.env.NO_PROXY && !process.env.no_proxy) {
	process.env.NO_PROXY = '127.0.0.1,localhost,::1';
}

const LOCK_PORT = 17899;
const HEALTH_URL = 'http://127.0.0.1:17841/health';
const ROOT = __dirname;
const NODE_EXE = path.join(ROOT, 'node', 'node.exe');
const HERMES_DIR = path.join(ROOT, 'Hermes');
const LOG_FILE = path.join(HERMES_DIR, 'data', 'guard.log');

// ── Ollama 看护（2026-10-05 加）──
//
// 原来只探 Hermes。Ollama 只在 start-glb.cmd 里被拉起一次，而部署时习惯直接
// 重启守护脚本 —— 于是绕过了启动脚本那一段，Ollama 一直没起来，后果是：
//   1. 桌面端顶栏 Ollama 指示灯变红（进程确实不存在，不是误报）
//   2. provider=auto 的短片段分析全部要打本地 qwen，取不到就整轮失败
//   3. 调度器 _noteFail 把队列打进失败退避，pending 视频永远不再被选中
// 所以这里独立探 11434，用和 Hermes 一样的"失败即拉起"策略把它看住。
const OLLAMA_TAGS_URL = 'http://127.0.0.1:11434/api/tags';
const OLLAMA_EXE = path.join(ROOT, 'Ollama', 'ollama.exe');
const OLLAMA_DIR = path.join(ROOT, 'Ollama');
// 拉起后主动等到就绪的上限。Ollama 冷启动十几秒，模型首次加载更久。
const OLLAMA_READY_WAIT_MS = 90000;
// 两次拉起之间的最小间隔，防止"拉起来→没就绪→再拉"变成每分钟刷一个进程。
const OLLAMA_MIN_LAUNCH_GAP_MS = 120000;

// 连续失败多少次才重启 Hermes。取 1 = 探测失败立刻拉起,
// 冷启动的等待由 waitHermesReady 控制,避免连起多个实例。
const RESTART_THRESHOLD = 1;
// 拉起后主动等到就绪的上限。Hermes 冷启动要十几秒（加载配置、连库），
// 大内存机器上曾经更久 —— 固定睡 30s 是拍脑袋，按轮询等就绪才可靠（2026-10-21）。
const HERMES_READY_WAIT_MS = 90000;
// 两次拉起之间的最小间隔，防止"拉起来→没就绪→再拉"变成每分钟刷一个进程。
const HERMES_MIN_LAUNCH_GAP_MS = 60000;
const POLL_INTERVAL_MS = 60000;

// 自带模型目录里有 manifests 才算"这套全家桶该有的 Ollama"。
// 空目录/没有 manifests 时不能拿它去替换一个（可能只是没拉模型的）Ollama。
function bundleModelsReady() {
	try {
		const manifests = path.join(OLLAMA_DIR, 'models', 'manifests');
		if (!fs.existsSync(manifests)) return false;
		return fs.readdirSync(manifests).some((d) => !d.startsWith('.'));
	} catch {
		return false;
	}
}

// 「端口通但 0 个模型」要按不健康处理（2026-10-10 加）。
//
// 实测踩坑：用户自己装过 Ollama 桌面版并让它常驻，它监听 11434、
// /api/tags 也回 200 —— 但它用的是 %USERPROFILE%\.ollama\models，那个目录是空的。
// 于是 probeOllama 永远报 up=true，本守护永远不介入，
// 而全家桶自带的 qwen3:8b-chat / qwen2.5vl:7b 躺在 Ollama\models 里没人读。
// 后果和 Ollama 根本没起一模一样：分析全部失败，队列一片 pending。
let emptyModelNoticed = false;
let emptyModelLastFix = 0;
const EMPTY_MODEL_FIX_GAP_MS = 10 * 60 * 1000;

let fails = 0;
let hermesLastLaunch = 0;

function log(msg) {
	const line = `${new Date().toISOString()} ${msg}\n`;
	try { process.stdout.write(line); } catch { /* ignore */ }
	// VBS 版没有日志，出问题只能靠猜；这里落一份，方便回看它到底干过什么
	try { fs.appendFileSync(LOG_FILE, line); } catch { /* ignore */ }
}

/*
 * 探测一律走 http.request，不用 fetch。
 *
 * 教训（2026-11-11）：守护被带代理环境变量的进程拉起时（例如从挂着
 * NODE_USE_ENV_PROXY + HTTPS_PROXY 的终端/测试会话里打开主程序，主程序
 * 再自愈拉起守护），fetch 会把对 127.0.0.1 的健康检查也绕道代理 —— 代理
 * 不回话，守护就把活着的服务误判为死的：杀掉、重拉、新实例撞端口崩掉、
 * 再杀…… 界面灯反复红，用户看到的就是"弹框闪退"。http.request 根本不读
 * 代理环境变量，从任何环境拉起的守护都免疫。主程序 bootstrap 的自检
 * 早就是这么写的，所以它从来没被骗过。
 */
const http = require('http');

function httpGetJson(url, timeoutMs) {
	return new Promise((resolve, reject) => {
		// 显式给一个 agent，别让全局 agent 被环境变量代理接管（2026-11-16 实测到的根因）。
	// Node 在进程启动时就把 HTTP_PROXY/NODE_USE_ENV_PROXY 读走了：之后再补 NO_PROXY、
	// 甚至删掉这些变量，对已经建好的 globalAgent 都无效 —— 上面那段"补 NO_PROXY"的
	// 保护因此形同虚设。真实后果：守护对活着的 Hermes/Ollama 探测报 socket hang up，
	// 每轮误判服务死了、拉一个撞端口的僵尸实例，还把已经就绪的 Ollama 杀掉重启两次。
	const req = http.get(url, { timeout: timeoutMs, agent: new http.Agent({ keepAlive: false }) }, (res) => {
			let body = '';
			res.on('data', (d) => { body += d; if (body.length > 4e6) req.destroy(); });
			res.on('end', () => {
				const code = res.statusCode || 0;
				if (code >= 200 && code < 400) {
					try { resolve(JSON.parse(body)); } catch (e) { reject(e); }
				} else {
					reject(new Error('HTTP ' + code));
				}
			});
		});
		req.on('timeout', () => req.destroy(new Error('timeout')));
		req.on('error', reject);
	});
}

/*
 * 探测失败要分原因（2026-11-14）。
 *
 * 以前所有失败都写成一句 return false，等于把两件完全不同的事混成一件：
 *   A. 服务真死了      —— 该拉起；
 *   B. 本机连不上任何 socket —— 拉起只会多一个撞端口的僵尸。
 * 今晚实测到的就是 B：本地代理软件把自身端口设成系统代理形成自环，
 * TCP 连接表被顶到 3 万条，新建 socket 一律 WSAENOBUFS(10055)。守护于是
 * 把活得好好的 Hermes 判成死的：杀掉、重拉、新实例 bind 失败退出、再杀……
 * 用户看到的就是"反复弹框、状态灯一直红、关一个黑窗整个软件就没了"。
 */
function classifyProbeError(err) {
	const blob = [
		err && err.code,
		err && err.errno,
		err && err.message,
		err && Array.isArray(err.errors) ? err.errors.join(' ') : '',
	].join(' ');
	/*
	 * 只认错误文案，不认 errno（2026-11-15 自己踩出来的）。
	 *
	 * 我一开始把 -4078 当成 WSAENOBUFS 的证据，实测错了：这台机器的 Node 上，
	 * "端口根本没人监听"同样报 code=ECONNREFUSED、errno=-4078。
	 * 按 errno 判会把"服务真死了"误判成本机资源问题 —— 守护从此不再自愈，
	 * 那比原来的乱杀乱拉更糟。WSAENOBUFS 唯一可靠的特征就是那句中文/英文文案。
	 */
	if (/ENOBUFS|缓冲区空间不足|队列已满|No buffer space|Cannot allocate memory|too many open files|EMFILE/i.test(blob)) return 'local-resource';
	return 'down';
}

// 资源不足只在"由好变坏"那一次吼一嗓子，否则每 60s 刷一行
let localResourceNoticed = false;
function noteLocalResource(who) {
	if (localResourceNoticed) return;
	localResourceNoticed = true;
	log('[守护] 本机网络连接资源不足（' + who + ' 探测建不出 socket，不是服务挂了）。'
		+ '常见原因：本地代理软件把自身端口设成了系统代理并自环，把 TCP 连接表打满。'
		+ '守护本轮不重启、不杀进程，等资源回来自动继续。');
}
function clearLocalResource() { localResourceNoticed = false; }

async function probe() {
	try {
		await httpGetJson(HEALTH_URL, 4000);
		return { up: true, why: '' };
	} catch (err) {
		return { up: false, why: classifyProbeError(err) };
	}
}

/** 拉起后轮询等 /health 就绪（对齐 waitOllamaReady：等到为止或超时，而不是睡固定秒数） */
async function waitHermesReady(maxMs) {
	const deadline = Date.now() + maxMs;
	for (;;) {
		if ((await probe()).up) return true;
		if (Date.now() >= deadline) return false;
		await new Promise((r) => setTimeout(r, 3000));
	}
}

/** 探 Ollama。返回 { up, models }；models 数量写进日志，方便看模型还在不在 */
async function probeOllama() {
	try {
		// GPU 正忙时 /api/tags 超过 5 秒很常见，别把它当成服务死了
		const data = await httpGetJson(OLLAMA_TAGS_URL, 9000);
		return { up: true, models: (data && data.models || []).length };
	} catch (err) {
		return { up: false, models: 0, why: classifyProbeError(err) };
	}
}

/**
 * 算出要注入给 Hermes 的代理环境变量。
 *
 * 优先级要和 src/llm/proxy.js 的 resolveProxy() 保持一致：
 *   设置里手填(llm.proxy / gemini.proxy) > 已有环境变量 > Windows 系统代理
 *
 * 这里必须自己实现一遍而不是 import —— proxy.js 是 ESM，
 * 而本守护脚本是 CommonJS（它要极简、不能有 import 失败的风险）。
 * 逻辑保持一致是为了两边看到的是同一个代理地址。
 */
function proxyEnv() {
	// 1) 配置文件里手填的优先 —— 让人能覆盖系统设置（换端口、TUN 模式等）
	let manual = null;
	try {
		const cfg = JSON.parse(fs.readFileSync(path.join(HERMES_DIR, 'config', 'default.json'), 'utf8'));
		manual = cfg?.llm?.proxy ?? cfg?.gemini?.proxy ?? null;
	} catch { /* 读不到就用后面的来源 */ }

	let value = null;
	let from = '';
	if (manual && String(manual).trim()) {
		const m = String(manual).trim();
		value = /^https?:\/\//i.test(m) ? m : `http://${m}`;
		from = '设置里手填';
	} else if (process.env.HTTPS_PROXY || process.env.https_proxy || process.env.HTTP_PROXY || process.env.http_proxy) {
		value = process.env.HTTPS_PROXY || process.env.https_proxy || process.env.HTTP_PROXY || process.env.http_proxy;
		from = '环境变量';
	} else {
		value = readWindowsProxy();
		if (value) from = 'Windows 系统代理';
	}

	if (!value) return {};
	log(`[守护] 注入代理（${from}）: ${value}`);
	const env = {
		HTTPS_PROXY: value,
		HTTP_PROXY: value,
		https_proxy: value,
		http_proxy: value,
	};
	// 回环永不走代理：本脚本与 Hermes 的 /health、/api/tags 探测都打 127.0.0.1，
	// 代理对回环 CONNECT 处理不好时会误判服务已死、再拉一个实例抢端口。
	// （start-glb.cmd 里有同款设置；这里补齐"守护被单独启动"的那条路。）
	if (!process.env.NO_PROXY && !process.env.no_proxy) env.NO_PROXY = '127.0.0.1,localhost';
	return env;
}

/** 读 Windows 系统代理（clash/verge 装完只写这里，不写环境变量） */
function readWindowsProxy() {
	if (process.platform !== 'win32') return null;
	try {
		const KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings';
		// /v 一次只能查一个值，分两次查（写成 /v A /v B 会被 reg 判语法错误）
		const q = (name) => {
			try {
				return execFileSync('reg', ['query', KEY, '/v', name], {
					encoding: 'utf8', windowsHide: true, timeout: 3000,
				});
			} catch { return ''; }
		};
		const enabled = /ProxyEnable\s+REG_DWORD\s+0x([0-9a-f]+)/i.exec(q('ProxyEnable'));
		if (!enabled || Number.parseInt(enabled[1], 16) === 0) return null;
		const server = /ProxyServer\s+REG_SZ\s+(.+)/i.exec(q('ProxyServer'));
		if (!server) return null;
		let value = server[1].trim();
		// 系统代理串可能是 "http=127.0.0.1:4780;https=127.0.0.1:4780" 这种分协议形式
		const perProto = value.split(';').map((s) => s.trim()).filter(Boolean);
		if (perProto.length > 1) {
			const https = perProto.find((s) => /^https=/i.test(s));
			value = (https || perProto[0]).replace(/^https?=/i, '').trim();
		} else {
			value = value.replace(/^https?:\/\//i, '').replace(/\/$/, '');
		}
		return /^[\w.\-]+:\d+$/.test(value) ? `http://${value}` : null;
	} catch {
		return null;
	}
}

/**
 * Hermes 的输出落盘。以前 stdio:'ignore'，Hermes 拉起后崩了完全没痕迹，
 * 只看得到"90s 内未就绪"，排查只能靠猜；改成追加到 data/hermes-launch.log。
 */
function hermesLogStdio() {
	try {
		const logFile = path.join(HERMES_DIR, 'data', 'hermes-launch.log');
		const fd = fs.openSync(logFile, 'a');
		return ['ignore', fd, fd];
	} catch {
		return 'ignore';
	}
}

function launchHermes() {
	log('[守护] Hermes 探不到，正在拉起…');
	try {
		const child = spawn(NODE_EXE, ['src/hermes.js'], {
			cwd: HERMES_DIR,
			detached: true,
			stdio: hermesLogStdio(),
			windowsHide: true,
			// 代理要"两样一起"给，缺一样就等于没配：
			//   NODE_USE_ENV_PROXY=1  开启"读环境变量代理"的能力（只在进程启动时解析一次）
			//   HTTPS_PROXY/HTTP_PROXY  代理地址本身
			//
			// 以前只传了开关、不传地址 —— 而这台机器的代理只写在 Windows 系统设置里，
			// 环境变量是空的，于是那个开关一直空转，Node 全程直连、云端一律超时。
			// 表现极具误导性：用 curl -x 同一个代理 0.4 秒就拿到服务端的 401，
			// 而 Hermes 报"连不上"，让人以为是 key 或服务商的问题。
			env: { ...process.env, NODE_USE_ENV_PROXY: '1', ...proxyEnv() },
		});
		child.unref();
		log(`[守护] 已拉起 (pid ${child.pid})`);
	} catch (err) {
		log(`[守护] 拉起失败: ${err && err.message}`);
	}
}

function launchOllama() {
	log('[守护] Ollama 探不到，正在拉起…');
	try {
		const child = spawn(OLLAMA_EXE, ['serve'], {
			cwd: OLLAMA_DIR,
			detached: true,
			stdio: 'ignore',
			windowsHide: true,
			// 与 start-glb.cmd 保持一致：模型目录必须指到 D:\GLB\Ollama\models，
			// 否则 Ollama 会去读默认的 %USERPROFILE%\.ollama\models，那里是空的。
			//
			// 2026-12-29：一次只常驻一个模型。实测 8GB 卡上 gemma4-e4b(3.3GB) 还与
			// qwen3.5-4b/9b 同时驻留时，新模型被挤到 CPU，4B 从 60 tok/s 掉到 2~3 tok/s；
			// 切换模型时先卸载旧的，慢的只是一次加载（~10s），推理始终全速。
			env: { ...process.env, OLLAMA_MODELS: path.join(OLLAMA_DIR, 'models'), OLLAMA_MAX_LOADED_MODELS: '1' },
		});
		child.on('exit', (code, sig) => {
			// 以前这里完全不看结果：bind 失败也是 code=1 秒退，
			// 守护只会看到"又拉了一个 pid"，看不出为什么没起来。
			log(`[守护] Ollama 进程退出 (pid ${child.pid}, code=${code}, sig=${sig || '-'})`);
		});
		child.on('error', (err) => {
			log(`[守护] Ollama 启动报错 (pid ${child.pid}): ${err && err.message}`);
		});
		child.unref();
		log(`[守护] Ollama 已拉起 (pid ${child.pid})`);
	} catch (err) {
		log(`[守护] Ollama 拉起失败: ${err && err.message}`);
	}
}

let ollamaFails = 0;
let ollamaWasUp = false;
let ollamaLastLaunch = 0;

/** 谁占着 11434（LISTENING）。查不到返回 0 */
function ollamaPortOwner() {
	try {
		const out = execFileSync('netstat', ['-ano'], {
			encoding: 'utf8', windowsHide: true, timeout: 8000,
		});
		for (const line of out.split('\n')) {
			if (!/LISTENING/.test(line)) continue;
			const m = line.trim().match(/^TCP\s+\S*:11434\s+\S+\s+LISTENING\s+(\d+)/);
			if (m) return Number(m[1]);
		}
	} catch { /* ignore */ }
	return 0;
}

/**
 * 端口被占、但 /api/tags 不回 —— 这是 Ollama 真实存在过的卡死状态。
 *
 * 实测：推理中被强杀之后，ollama.exe 还占着 11434（netstat 显示 LISTENING），
 * 但 accept 循环已经不工作了，探测一直超时；同时会堆几十条 CLOSE_WAIT。
 * 这种情况下再拉一个新实例是**没用的**：它 bind 不到 11434 会秒退，
 * 于是变成"每 60s 拉一个、每个都死、日志刷满"的老鼠夹。
 *
 * 所以这里要能分辨"没人跑"和"跑了但卡死"，后者得先杀掉占端口的那个。
 */
function killStuckOllama() {
	const pid = ollamaPortOwner();
	if (!pid) return { free: true, pid: 0 };
	log(`[守护] 11434 被 pid ${pid} 占着但不响应，先清掉再重启`);
	try {
		// /T 杀整棵进程树：ollama 会派 llama-server 子进程，
		// 只杀父进程的话显存不释放，新实例照样 OOM。
		execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], {
			stdio: 'ignore', windowsHide: true, timeout: 15000,
		});
	} catch (err) {
		log(`[守护] 清理卡死的 Ollama 失败: ${err && err.message}`);
	}
	/*
	 * 杀完必须确认端口真的空了（2026-11-16）。
	 *
	 * 上面那段注释说的"老鼠夹"——每 60s 拉一个、每个都因为抢不到端口秒退、
	 * 日志刷满——前提是"先杀掉再拉"。但 taskkill 失败时（权限不够、或者
	 * 占端口的根本不是本用户的进程）代码照样往下走 launchOllama()，
	 * 于是老鼠夹还是老鼠夹。实测今天 12:44 就有一条
	 * "清理卡死的 Ollama 失败: Command failed: taskkill /PID 23080 /T /F"，
	 * 那次侥幸是因为进程已经没了；换成真杀不掉的情况就会开始刷日志。
	 */
	for (const wait of [1500, 3500]) {
		try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, wait); } catch { /* ignore */ }
		const still = ollamaPortOwner();
		if (!still) return { free: true, pid };
		if (still !== pid) return { free: false, pid: still };
	}
	log(`[守护] 11434 仍被 pid ${pid} 占着，清不动。本轮不拉起新 Ollama（抢不到端口只会秒退刷日志）。`
		+ '请手动处理：退出电脑上的 Ollama 桌面版，或把它的开机自启关掉。');
	return { free: false, pid };
}

async function waitOllamaReady(maxMs) {
	// Ollama 冷启动要十几秒（扫盘、初始化 CUDA），模型首次加载更久。
	// 这里主动轮询到就绪为止，而不是"拉起来就睡固定秒数然后不管了"。
	const deadline = Date.now() + maxMs;
	for (;;) {
		const { up, models } = await probeOllama();
		if (up) return { ok: true, models };
		if (Date.now() >= deadline) return { ok: false, models: 0 };
		await new Promise((r) => setTimeout(r, 3000));
	}
}

// 2026-12-30: 本地模型已交给 LocModel（OpenAI 兼容 API，8686）托管，Ollama(11434) 不再参与推理。
// 读 Hermes 配置判断：apiMode=openai/locmodel 或 baseUrl 指向 :8686 → 跳过 Ollama 看护（不探、不拉、不杀）。
function localEngineIsLocModel() {
	try {
		const cfg = JSON.parse(fs.readFileSync(path.join(HERMES_DIR, 'config', 'default.json'), 'utf8'));
		const ol = (cfg && cfg.ollama) ? cfg.ollama : {};
		const mode = String(ol.apiMode || '').toLowerCase();
		const base = String(ol.baseUrl || '');
		return mode === 'openai' || mode === 'locmodel' || /:8686(?:\/|$)/.test(base);
	} catch (e) {
		return false;
	}
}

async function ensureOllama() {
	if (localEngineIsLocModel()) return;
	const { up, models, why } = await probeOllama();
	// 同 Hermes：本机 socket 资源不足时不碰 Ollama，否则会把健康的进程杀掉重拉
	if (!up && why === 'local-resource') {
		noteLocalResource('Ollama');
		return;
	}
	if (up) {
		clearLocalResource();
		// 端口活着但一个模型都没有 = 接管错了 Ollama（用了空的默认模型目录）。
		// 这时"健康"的判断必须看模型数，不能只看 /api/tags 有没有回。
		if (models === 0 && bundleModelsReady()) {
			if (!emptyModelNoticed) {
				emptyModelNoticed = true;
				log('[守护] Ollama 在跑但 0 个模型（多半是用户自己装的 Ollama 用了空的默认模型目录），准备换成全家桶自带的');
			}
			if (Date.now() - emptyModelLastFix >= EMPTY_MODEL_FIX_GAP_MS) {
				emptyModelLastFix = Date.now();
				ollamaLastLaunch = Date.now();
				const pid = ollamaPortOwner();
				if (pid) {
					log(`[守护] 结束占着 11434 的 Ollama (pid ${pid})，改用自带模型目录重启`);
					try {
						execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true, timeout: 15000 });
					} catch (err) {
						log(`[守护] 结束旧 Ollama 失败: ${err && err.message}`);
					}
					await new Promise((r) => setTimeout(r, 3000));
				}
				// 同上：旧实例没真让出端口就别抢，抢了也是秒退
				if (ollamaPortOwner()) {
					log('[守护] 11434 还是没空出来，本轮不切自带 Ollama，下一轮再看');
					return;
				}
				launchOllama();
				const r = await waitOllamaReady(OLLAMA_READY_WAIT_MS);
				log(r.ok && r.models > 0
					? `[守护] 已切到自带 Ollama（${r.models} 个模型）`
					: `[守护] 切换后仍未拿到模型（${r.models} 个）`);
			}
			return;
		}
		if (models > 0 && emptyModelNoticed) {
			emptyModelNoticed = false;
			log(`[守护] Ollama 模型已就位（${models} 个）`);
		}
		if (ollamaFails > 0) log(`[守护] Ollama 已恢复（${models} 个模型）`);
		ollamaFails = 0;
		ollamaWasUp = true;
		return;
	}
	// 只在"由好变坏"那一次打日志，否则每 60s 刷一行
	if (ollamaWasUp || ollamaFails === 0) log(`[守护] Ollama 探测失败 (${OLLAMA_TAGS_URL})`);
	ollamaFails++;

	// 限速：刚拉起过就先别再拉，等它自己就绪
	const sinceLaunch = Date.now() - ollamaLastLaunch;
	if (sinceLaunch < OLLAMA_MIN_LAUNCH_GAP_MS) return;

	/*
	 * 单次探测失败不许动进程（2026-11-16 实测）。
	 *
	 * 守护刚重启那一轮，/api/tags 超时了一次，它就把已经"就绪（2 个模型）"
	 * 的 Ollama 杀掉重启：用户看到的是算力灯先绿后红，下一次分析白等十几秒
	 * 重新加载模型。真卡死（accept 循环不工作）会连续多轮都不响应，
	 * 所以要求连续 2 次失败才动进程，单次超时只算"这一轮没看清"。
	 */
	if (ollamaFails < 2) return;

	// 端口有人占但不响应 = 卡死，先清干净，否则新实例必然 bind 失败
	if (ollamaPortOwner()) {
		const cleared = killStuckOllama();
		// 清不动就别拉：新实例 bind 不到 11434 会秒退，
		// 于是变成上面注释里说的那个老鼠夹，每 60s 刷一轮日志。
		if (!cleared.free) return;
	}

	ollamaLastLaunch = Date.now();
	launchOllama();
	const r = await waitOllamaReady(OLLAMA_READY_WAIT_MS);
	if (r.ok) {
		log(`[守护] Ollama 就绪（${r.models} 个模型）`);
		ollamaFails = 0;
		ollamaWasUp = true;
	} else {
		log('[守护] Ollama 拉起后仍未就绪，下一轮重试');
	}
}

async function loop() {
	for (;;) {
		// Ollama 先看：短片段分析依赖它，缺了它队列只会一直失败退避
		await ensureOllama();
		const health = await probe();
		if (health.up) {
			clearLocalResource();
			if (fails > 0) log('[守护] Hermes 已恢复');
			fails = 0;
		} else if (health.why === 'local-resource') {
			// 不计入重启阈值：资源恢复后下一轮自然探通，不需要抢先拉一个实例
			noteLocalResource('Hermes');
			fails = 0;
		} else {
			fails++;
			// 首次失败就立刻拉起。原先要连续 2 次失败(中间隔 60s)才启动,
			// 结果是用户双击启动后要干等两分钟才能用,这在体验上等同"启动失败"。
			log(`[守护] /health 探测失败 (${fails}/${RESTART_THRESHOLD})`);
			if (fails >= RESTART_THRESHOLD) {
				fails = 0;
				// 限速：刚拉起过就先别再拉（2026-10-21，对齐 Ollama 的做法）。
				// "拉起→还差几秒就绪→误判又拉"会刷出多个互相抢端口的实例。
				const sinceLaunch = Date.now() - hermesLastLaunch;
				if (sinceLaunch < HERMES_MIN_LAUNCH_GAP_MS) {
					log(`[守护] 距上次拉起 ${Math.round(sinceLaunch / 1000)}s，先等它自己就绪，本轮不重复拉起`);
				} else {
					hermesLastLaunch = Date.now();
					launchHermes();
					// 不再固定睡 30s：按实际启动时长轮询等就绪（≤90s）。
					if (await waitHermesReady(HERMES_READY_WAIT_MS)) {
						log('[守护] Hermes 重启成功，/health 已就绪');
					} else {
						log(`[守护] 拉起后 ${Math.round(HERMES_READY_WAIT_MS / 1000)}s 内未就绪，下一轮继续观察`);
					}
				}
			}
		}
		await new Promise((r) => setTimeout(r, POLL_INTERVAL_MS));
	}
}

// ── 单例：端口独占。第二个实例 listen 失败 → 静默退出，启动脚本可以无脑调用 ──
const lock = net.createServer();
lock.on('error', (err) => {
	if (err && err.code === 'EADDRINUSE') {
		process.exit(0);
	}
	log(`[守护] 锁端口异常 ${err && err.code}：${err && err.message}，仍继续运行`);
	try { lock.close(); } catch { /* ignore */ }
	setTimeout(loop, 1000);
});
lock.listen(LOCK_PORT, '127.0.0.1', () => {
	log(`[守护] 启动 pid=${process.pid}，单例锁已占用 127.0.0.1:${LOCK_PORT}`);
	loop();
});
