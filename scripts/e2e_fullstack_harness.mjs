import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { createReadStream, existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer, request } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const repository = fileURLToPath(new URL('../', import.meta.url));
const apiDir = join(repository, 'apps', 'api');
const dist = join(repository, 'apps', 'web', 'dist');
const loopback = '127.0.0.1';
export const fixturePassword = 'local-e2e-admin-only';
export const fixtureKey = 'local-e2e-model-only';
export const wikiQuote = '储能系统应持续监测电池温度。';
export const manualDirection = '暂停续跑场景：生成 300 秒储能系统热监测脚本并说明适用边界。';
const videoSegments = [
  ['开场钩子', '为什么不能只在告警后查看数据？因为储能系统应持续监测电池温度。先把这个事实记下来，再判断哪些做法要结合项目复核。'],
  ['分清证据与判断', '查看原文时先找适用对象，再看句子是否描述了监测要求。把原文与讲解分开记录，方便技术团队复核。'],
  ['说明适用条件', '准备阈值说明时，先确认现场项目的条件。资料未给出统一数值时，把具体阈值列为待核验事项。'],
  ['复核监测信息', '在画面中打开监测示意图。回读 Wiki，核对监测对象是否写成了电池温度，再标注仍需要项目资料回答的问题。'],
  ['行动引导', '会后请记录当前项目采用的核验依据，把待确认条件交给项目团队复核。再次打开证据卡，检查原文与脚本能否对应。'],
];
export const videoScript = videoSegments.map(([title, narration], index) =>
  `## 0${index}:00–0${index + 1}:00 ${title}\n\n` +
  `**画面**：显示储能系统监测示意图，切换至「${title}」说明卡，最后定格在 Wiki 原文位置。\n\n` +
  `**口播**：${narration}\n\n**字幕**：${title} · 参见 Wiki 证据 [1]。`
).join('\n\n') + '\n\n[1] thermal.md · ' + wikiQuote;

async function listen(t, handler) {
  const server = createServer(handler);
  server.listen(0, loopback);
  await once(server, 'listening');
  t.after(() => new Promise(resolve => {
    server.close(resolve);
    server.closeAllConnections();
  }));
  return 'http://' + loopback + ':' + server.address().port;
}

function send(res, status, value) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(value));
}

function stageOf(system) {
  if (!system) return 'test';
  if (system.startsWith('你正在读取企业 Wiki')) return 'wiki-guide';
  if (system.includes('检索规划助手')) return 'wiki-plan';
  if (system.startsWith('你是基于企业 LLM Wiki')) return 'wiki-answer';
  if (system.startsWith('你是企业内容研究助手')) return 'research';
  if (system.startsWith('你是内容白板共创助手')) return 'board';
  if (system.includes('只规划大纲')) return 'outline';
  if (system.startsWith('你是双语内容创作助手') && system.includes('视频号 / 短视频脚本')) return 'video';
  if (system.startsWith('你是内容简报的独立审阅者')) return 'brief-check';
  if (system.startsWith('你是中文内容白板的节点摘要助手')) return 'summary';
  throw new Error('Unhandled model prompt: ' + system.slice(0, 140));
}

function modelContent(stage, data) {
  switch (stage) {
    case 'test': return 'OK';
    case 'outline': return { sections: Array.from({ length: Math.max(3, Math.ceil(data.duration_seconds / 120)) },
      (_, index) => ({ title: '分段 ' + (index + 1), goal: '说明适用条件', evidence_ids: [1] })) };
    case 'wiki-guide':
      assert(data.agent_context['overview.md'] && data.agent_context['domain-map.md']);
      return { summary: '储能热监测与安全边界', domains: ['储能', '安全'] };
    case 'wiki-plan': return { queries: ['储能 热监测 电池温度'], read_relations: false };
    case 'wiki-answer':
      return { answer: wikiQuote + '[证据1]', evidence_chunk_ids: [data.wiki_evidence[0].chunk_id] };
    case 'research':
      return {
        findings: [{ type: 'fact', title: '储能热监测', body: wikiQuote, evidence_chunk_ids: [data.evidence[0].chunk_id] }],
        directions: ['技术边界', '部署条件', '监测要求'].map(title => ({ title, body: wikiQuote, source_finding_indexes: [0] })),
      };
    case 'board':
      assert(data.wiki_evidence.length, 'Board generation received no Wiki evidence');
      return '储能监测应覆盖电池温度；具体阈值需按项目条件核验。';
    case 'brief-check': return { compliant: true, violations: [] };
    case 'summary': return { summary: '储能系统热监测的注意事项。' };
    case 'video': {
      assert.equal(data.duration_seconds, 300);
      assert.match(data.writing_instruction, /300 秒/);
      assert(data.selected_nodes.some(node => node.type === 'insight' && node.body));
      const original = data.wiki_evidence.find(item => item.text.includes(wikiQuote));
      assert(original?.source_id && original.chunk_id && original.path, 'Video input lacks the original Wiki evidence');
      const parts = videoScript.split(/(?=\n\n## )/);
      return [parts.slice(0, 2).join(''), parts.slice(2, 4).join(''), parts.slice(4).join('')][data.section_index - 1];
    }
    default: throw new Error('No model response for ' + stage);
  }
}

async function startModel(t) {
  const calls = [], errors = [];
  let failPrimary = true;
  let finishHeld;
  const url = await listen(t, async (req, res) => {
    try {
      assert.equal(req.url, '/v1/chat/completions');
      assert.equal(req.method, 'POST');
      assert.equal(req.headers.authorization, 'Bearer ' + fixtureKey);
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const { model, messages, max_tokens, reasoning_effort } = JSON.parse(Buffer.concat(chunks));
      const user = messages.find(message => message.role === 'user').content;
      const stage = stageOf(messages.find(message => message.role === 'system')?.content);
      const [original, tail] = user.split('\n\n从给定正文末尾');
      const data = stage === 'test' ? null : JSON.parse(original);
      const call = { model, stage, data, max_tokens, reasoning_effort, continuation: Boolean(tail) };
      calls.push(call);
      if (stage === 'video' && model === 'internal_a' && failPrimary && data.section_index === 1) {
        call.status = 502;
        return send(res, 502, { error: { message: 'Controlled local upstream failure' } });
      }
      if (stage === 'video' && model === 'internal_b' && data.writing_instruction === manualDirection && data.section_index === 2) {
        call.stalled = true;
        // Hold the response open until the browser pauses the task.
        return;
      }
      const result = modelContent(stage, data);
      function complete(content, finish_reason = 'stop') {
        send(res, 200, {
          id: 'local-completion', model,
          choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason }],
          usage: { prompt_tokens: 20, completion_tokens: 15, total_tokens: 35 },
        });
      }
      if (stage === 'video' && data.writing_instruction.includes('测试继续等待') && data.section_index === 1) {
        finishHeld = () => complete(result);
        call.held = true;
        return;
      }
      if (stage === 'video' && data.section_index === 1 && !data.writing_instruction.includes('测试继续等待')) {
        if (max_tokens === 3000 && !tail) return complete('', 'length');
        if (!tail) return complete(result.slice(0, 90), 'length');
        return complete(result.slice(75));
      }
      complete(typeof result === 'string' ? result : JSON.stringify(result));
    } catch (error) {
      errors.push(error.message);
      send(res, 400, { error: { message: error.message } });
    }
  });
  return { url: url + '/v1', calls, errors, allowPrimary: () => { failPrimary = false; }, releaseResponse: () => finishHeld?.() };
}

function pythonPath() {
  if (process.env.CIC_E2E_PYTHON) return process.env.CIC_E2E_PYTHON;
  const script = process.platform === 'win32' ? ['Scripts', 'python.exe'] : ['bin', 'python'];
  const relative = join('apps', 'api', '.venv', ...script);
  const local = join(repository, relative);
  if (existsSync(local)) return local;

  let commonDir;
  try {
    commonDir = execFileSync('git', ['rev-parse', '--git-common-dir'], {
      cwd: repository, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000,
    }).trim();
  } catch {
    return 'python';
  }
  const primary = join(dirname(resolve(repository, commonDir)), relative);
  return existsSync(primary) ? primary : 'python';
}

function fixtures(python, directory) {
  execFileSync(python, ['-c', `
from pathlib import Path
from zipfile import ZipFile
import sys

root = Path(sys.argv[1])
with ZipFile(root / 'wiki.zip', 'w') as archive:
    archive.writestr('wiki/thermal.md', '# 储能热监测\\n\\n' + sys.argv[2] + '\\n')
    archive.writestr('wiki/safety.md', '# 储能安全\\n\\n储能系统的具体阈值需要按项目核验。\\n')
    archive.writestr('wiki/_agent_context/overview.md', '# 总览\\n储能热监测与安全。')
    archive.writestr('wiki/_agent_context/domain-map.md', '# 领域图\\n电池温度是储能热监测的内容。')

`, directory, wikiQuote], { cwd: apiDir, timeout: 20_000 });
}

async function startApi(t, python, directory) {
  const child = spawn(python, ['-m', 'uvicorn', 'app.main:app', '--host', loopback, '--port', '0'], {
    cwd: apiDir, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, DATA_DIR: join(directory, 'data'), CIC_SERVER_MODE: '1',
      CIC_ADMIN_MANAGED_SETTINGS: 'false', CIC_ADMIN_MANAGED_KNOWLEDGE: 'false', CIC_AUTO_FAILOVER: 'false',
      CIC_ANALYTICS_ADMIN_USER: 'Admin', CIC_ANALYTICS_ADMIN_PASS: fixturePassword,
      CIC_PROVIDER_COOLDOWN_SECONDS: '0', PYTHONIOENCODING: 'utf-8' },
  });
  let output = '', failure;
  child.on('error', error => { failure = error; });
  for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => { output += chunk.toString(); });
  const closed = new Promise(resolve => child.once('close', resolve));
  t.after(async () => {
    child.kill();
    await closed;
  });
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline && child.exitCode === null && !failure) {
    const address = output.match(/Uvicorn running on (http:\/\/127\.0\.0\.1:\d+)/)?.[1];
    if (address) return { address, output: () => output };
    await sleep(100);
  }
  throw new Error(`FastAPI startup failed. ${failure?.message ?? ''}\n${output}`);
}

async function serveWeb(t, address) {
  return listen(t, (req, res) => {
    const path = new URL(req.url, address).pathname;
    if (path.startsWith('/api/')) {
      const upstream = request(address + req.url, { method: req.method, headers: req.headers, agent: false }, response => {
        res.writeHead(response.statusCode, response.headers);
        response.pipe(res);
      });
      upstream.on('error', () => {
        if (!res.headersSent) send(res, 502, { detail: 'FastAPI unavailable' });
        else res.destroy();
      });
      res.on('close', () => { if (!res.writableFinished) upstream.destroy(); });
      return req.pipe(upstream);
    }
    if (path === '/favicon.ico') { res.writeHead(204); return res.end(); }
    const file = path === '/' ? 'index.html' : path.slice(1);
    if (file !== 'index.html' && !/^assets\/[\w.-]+\.(js|css)$/.test(file)) {
      res.writeHead(404);
      return res.end();
    }
    const mime = file.endsWith('.css') ? 'text/css' : file.endsWith('.js') ? 'application/javascript' : 'text/html';
    const stream = createReadStream(join(dist, file));
    stream.once('open', () => {
      res.setHeader('Content-Type', mime);
      stream.pipe(res);
    });
    stream.once('error', () => { res.writeHead(404); res.end(); });
  });
}

export async function startFullstack(t) {
  assert(existsSync(join(dist, 'index.html')), 'Build apps/web/dist with npm run build before running fullstack E2E');
  const directory = await mkdtemp(join(tmpdir(), 'cic-fullstack-'));
  // Remove the isolated data directory only after the FastAPI child and its handles close.
  try {
    const python = pythonPath();
    fixtures(python, directory);
    const model = await startModel(t);
    const api = await startApi(t, python, directory);
    const url = await serveWeb(t, api.address);
    return { directory, url, model, api, wiki: join(directory, 'wiki.zip') };
  } finally {
    t.after(() => rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  }
}
