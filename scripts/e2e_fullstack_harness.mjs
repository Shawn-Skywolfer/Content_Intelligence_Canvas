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
export const docxText = '内部技术简报：储能系统热监测需要说明适用边界。';
export const manualDirection = '暂停续跑场景：说明储能系统热监测要求。';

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
  if (system.startsWith('你是内容简报的独立审阅者')) return 'brief-check';
  if (system.startsWith('逐项应用 review_presets')) return 'review';
  if (system.startsWith('产出可直接使用的全文')) return system.includes('根据 findings 修订') ? 'revise' : 'compose';
  if (system.startsWith('你是中文内容白板的节点摘要助手')) return 'summary';
  throw new Error('Unhandled model prompt: ' + system.slice(0, 140));
}

function citation(data) {
  const doc = data.wiki_evidence.find(item => item.text.includes(wikiQuote));
  assert(doc?.source_id && doc.chunk_id && doc.path, 'Model input lacks the original Wiki evidence');
  return { chunk_id: doc.chunk_id, source_id: doc.source_id, path: doc.path, quote: wikiQuote };
}

function modelContent(stage, data) {
  switch (stage) {
    case 'test': return 'OK';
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
    case 'review': {
      const { quote, ...ref } = citation(data);
      return {
        verdict: 'needs_revision', summary: '建议补充条件说明',
        findings: [{ severity: 'medium', category: '适用边界', original_excerpt: data.content,
          issue: '适用条件不足', suggestion: '明确阈值需按项目核验', wiki_basis: [{ ...ref, excerpt: quote }] }],
      };
    }
    case 'revise':
    case 'compose':
      return { title: stage === 'revise' ? '修订稿：储能热监测' : '储能热监测技术简报',
        content: '储能系统应持续监测电池温度[1]。' + (stage === 'revise' ? '具体阈值按项目核验。' : ''),
        citations: [{ index: 1, ...citation(data) }] };
    default: throw new Error('No model response for ' + stage);
  }
}

async function startModel(t) {
  const calls = [], errors = [];
  let failPrimary = true;
  const url = await listen(t, async (req, res) => {
    try {
      assert.equal(req.url, '/v1/chat/completions');
      assert.equal(req.method, 'POST');
      assert.equal(req.headers.authorization, 'Bearer ' + fixtureKey);
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const { model, messages } = JSON.parse(Buffer.concat(chunks));
      const user = messages.find(message => message.role === 'user').content;
      const stage = stageOf(messages.find(message => message.role === 'system')?.content);
      const data = stage === 'test' ? null : JSON.parse(user);
      const call = { model, stage, data };
      calls.push(call);
      if (stage === 'compose' && model === 'internal_a' && failPrimary) {
        call.status = 502;
        return send(res, 502, { error: { message: 'Controlled local upstream failure' } });
      }
      if (stage === 'compose' && model === 'internal_b' && data.direction === manualDirection) {
        call.stalled = true;
        // Hold the response open until the browser pauses the task.
        return;
      }
      const result = modelContent(stage, data);
      send(res, 200, {
        id: 'local-completion', model,
        choices: [{ index: 0, message: { role: 'assistant', content: typeof result === 'string' ? result : JSON.stringify(result) }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 20, completion_tokens: 15, total_tokens: 35 },
      });
    } catch (error) {
      errors.push(error.message);
      send(res, 400, { error: { message: error.message } });
    }
  });
  return { url: url + '/v1', calls, errors, allowPrimary: () => { failPrimary = false; } };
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
  // Python's standard library writes valid ZIP and Office Open XML packages on every platform.
  execFileSync(python, ['-c', `
from pathlib import Path
from xml.sax.saxutils import escape
from zipfile import ZipFile
import sys

root = Path(sys.argv[1])
with ZipFile(root / 'wiki.zip', 'w') as archive:
    archive.writestr('wiki/thermal.md', '# 储能热监测\\n\\n' + sys.argv[2] + '\\n')
    archive.writestr('wiki/safety.md', '# 储能安全\\n\\n储能系统的具体阈值需要按项目核验。\\n')
    archive.writestr('wiki/_agent_context/overview.md', '# 总览\\n储能热监测与安全。')
    archive.writestr('wiki/_agent_context/domain-map.md', '# 领域图\\n电池温度是储能热监测的内容。')

with ZipFile(root / 'review.docx', 'w') as archive:
    archive.writestr('[Content_Types].xml', '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>')
    archive.writestr('_rels/.rels', '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>')
    archive.writestr('word/document.xml', '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>' + escape(sys.argv[3]) + '</w:t></w:r></w:p></w:body></w:document>')
`, directory, wikiQuote, docxText], { cwd: apiDir, timeout: 20_000 });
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
      const upstream = request(address + req.url, { method: req.method, headers: req.headers }, response => {
        res.writeHead(response.statusCode, response.headers);
        response.pipe(res);
      });
      upstream.on('error', () => {
        if (!res.headersSent) send(res, 502, { detail: 'FastAPI unavailable' });
        else res.destroy();
      });
      res.on('close', () => upstream.destroy());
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
    return { directory, url, model, api, wiki: join(directory, 'wiki.zip'), docx: join(directory, 'review.docx') };
  } finally {
    t.after(() => rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  }
}
