import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

/*
 * 「用爆款记忆重挑片段」出来的标题必须是标题（2026-11-15）。
 *
 * 现场：界面显示的是"好吧，们五同学们记住你，别害怕人生啊。 我告诉你·第1处"
 * —— 那是逐句稿的开头原文，带着 ASR 错字，还因为几条互相重复被加上"·第1处"。
 * 根因是起名那步被一个 10 秒硬超时掐死：实测 Ollama 冷加载 17 秒、
 * 热了以后 8 条标题只要 3.3 秒，而 keep_alive 只有 5 分钟，
 * 于是隔一会儿点一次的人每次必然超时，超时后连规则兜底都没走。
 */
const __dirname = dirname(fileURLToPath(import.meta.url));
const SRC = readFileSync(join(__dirname, '..', 'index.js'), 'utf8');

function loadTitler(ollama, sampleTitles) {
  const fi = SRC.indexOf('async renameMemoryPicksWithLlm');
  assert.ok(fi >= 0, 'renameMemoryPicksWithLlm 必须还在');
  const start = SRC.lastIndexOf('\n', fi) + 1;
  const end = SRC.indexOf('\n  }', fi);
  assert.ok(end > start, '方法体收尾没找到');
  const body = SRC.slice(start, end + 4);
  const rule = new Function('return ' + SRC.slice(SRC.indexOf('function ruleBasedClipTitle'), SRC.indexOf('\n}', SRC.indexOf('function ruleBasedClipTitle')) + 2))();
  const obj = new Function('ruleBasedClipTitle', 'store', 'return { ' + body + ' };')(rule, {
    db: { prepare: () => ({ all: () => sampleTitles.map((title) => ({ title })) }) },
  });
  // 方法体里用的是 this.ollama / this.store，桩必须挂在对象上而不是当参数传进去
  obj.ollama = ollama;
  obj.store = { db: { prepare: () => ({ all: () => sampleTitles.map((title) => ({ title })) }) } };
  obj.getActiveCollection = () => '祝老师';
  return obj;
}

const groups = [
  { text: '同学们记住你，别害怕人生啊，我告诉你精彩的人为什么精彩', startSec: 100, hitThemes: ['气息与腹式呼吸'] },
  { text: '当你在早上起来任何时候练习的时候，你不是从低音开始', startSec: 200, hitThemes: [] },
  { text: '这个横膈膜怎么用力来跟我做一遍，注意肋骨不要塌', startSec: 300, hitThemes: ['咬字与吐字'] },
];

test('风格长度按记忆里的爆款标题量出来，不再写死 12 字', async () => {
  // 参考标题中位 19 字（真实爆款库就是这样），提示词却要求"12字内"，两个要求互相矛盾
  const samples = [
    '天路歌曲技巧讲解：如何唱出高音与音色',
    '西海情歌咬字技巧全解析：字头字尾加气息共鸣',
    '唱歌气息不足声音嘶哑高音唱不上去三组训练',
  ];
  let sysPrompt = '';
  const ollama = { generate: async (sys) => { sysPrompt = sys; return []; } };
  await loadTitler(ollama, samples).renameMemoryPicksWithLlm(groups, 'v.mp4');
  /*
   * 参考标题都是 18~20 字，量出来的区间必须跟着它走。
   * 断言只查"跟着记忆变长了"，不钉死具体数字 —— 否则以后改一次换算系数就得改一次测试。
   */
  const m = sysPrompt.match(/要求：(\d+)-(\d+)字/);
  assert.ok(m, '提示词里要有从记忆量出来的长度区间：' + sysPrompt.slice(0, 160));
  assert.ok(Number(m[1]) >= 12, '下限应跟着记忆标题长度走，不该还是 10：' + m[0]);
  assert.ok(Number(m[2]) >= 20, '上限应容得下记忆里的真实标题长度：' + m[0]);
  assert.doesNotMatch(sysPrompt, /要求：12字内/, '不能再写死 12 字');
  assert.match(sysPrompt, /互不相同/);
  assert.match(sysPrompt, /不许照抄/);
});

test('模型把原文开头抄回来 / 起太长 / 起重复，都要退回规则标题', async () => {
  const samples = ['天路歌曲技巧讲解：如何唱出高音与音色', '西海情歌咬字技巧全解析：字头字尾加气息共鸣', '唱歌气息不足声音嘶哑高音唱不上去三组训练'];
  const ollama = {
    generate: async () => ([
      { id: 0, title: '同学们记住你，别害怕人生啊，我告诉你出色' }, // 照抄原文开头
      { id: 1, title: '这个标题长得离谱一直写到看不下去为止好吧再来一句还是没写完真的太长了一眼就知道不是标题' }, // 超出约束
      { id: 2, title: '气息怎么用力：肋骨不塌的做法' },          // 正常
    ]),
  };
  const out = await loadTitler(ollama, samples).renameMemoryPicksWithLlm(groups, 'v.mp4');
  const titles = out.map((g) => g.title);
  // 规则兜底本来就是从内容里提短句，所以这里查的是"不再是原文长截断"，
  // 而不是"和原文毫无关系"——后者只有 LLM 起名能做到。
  assert.notEqual(titles[0], '同学们记住你，别害怕人生啊，我告诉你出色', '照抄原文的必须被换掉：' + titles[0]);
  assert.ok(titles[0].length <= 18, '兜底标题要短：' + titles[0]);
  assert.ok(titles[1].length <= 18, '超长的必须换成短标题，实际：' + titles[1]);
  assert.ok(titles[1].length <= 18, '兜底标题要短：' + titles[1]);
  assert.equal(titles[2], '气息怎么用力：肋骨不塌的做法', '正常的保留');
  assert.equal(new Set(titles).size, 3, '标题之间不许撞车：' + titles.join(' / '));
  for (const t of titles) assert.ok(t && t.length >= 4, '每条都要有标题：' + JSON.stringify(titles));
});

test('模型彻底失败时用规则起名，绝不留原文', async () => {
  const samples = ['天路歌曲技巧讲解：如何唱出高音与音色', '西海情歌咬字技巧全解析：字头字尾加气息共鸣', '唱歌气息不足声音嘶哑高音唱不上去三组训练'];
  const ollama = { generate: async () => { throw new Error('超时'); } };
  const out = await loadTitler(ollama, samples).renameMemoryPicksWithLlm(groups, 'v.mp4');
  for (const g of out) {
    assert.ok(g.title && g.title.length >= 4, '应有兜底标题：' + JSON.stringify(g.title));
    assert.ok(g.title.length <= 18, '兜底标题不该是原文长截断：' + g.title);
  }
});

test('10 秒硬超时已经拿掉，并且挑句开始前会预热模型', () => {
  assert.doesNotMatch(SRC, /起名超时 10s/, '那个必然超时的 race 不能回来');
  assert.doesNotMatch(SRC, /Promise\.race\(\[\s*\n?\s*this\.renameMemoryPicksWithLlm/, '起名不许再被 race 掉结果');
  assert.match(SRC, /const warmUp = this\.ollama/, 'rerank 一开头要并行预热模型');
  assert.match(SRC, /await warmUp;/, '起名前要等预热完成');
  assert.match(SRC, /keepAlive: '10m'/, '起名请求要把模型留住，别 5 分钟就卸载');
  assert.match(SRC, /起名失败，逐条用规则起名/, '调用点的 catch 也要兜底，不能只写日志');
});
