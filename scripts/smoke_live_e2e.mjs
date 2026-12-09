import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, open, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

const defaultWiki = 'D:\\Wiki\\wiki-2026113-.zip';
const apiPattern = /^(.+?)\/api\/|^\/api\//;
const uploadSelector = 'input[type="file"][accept=".zip"]';
const actionTimeout = 30_000;
const brief = '面向内部技术团队，使用简体中文，结论以 Wiki 可追溯证据为依据；禁止编造数字、案例和引文。';
const taskInstruction = '提炼两条简短的技术判断，说明适用条件，并指出证据不足之处。';
const fallbackQuery = '储能系统的关键技术、应用场景和安全约束有哪些？';
const require = createRequire(import.meta.url);

const help = `用法：node scripts/smoke_live_e2e.mjs --url <部署入口> [选项]
  --url <url>                     CIC_LIVE_URL，必填（dry-run 除外）
  --wiki-zip <path>                CIC_SMOKE_WIKI_ZIP，默认 ${defaultWiki}
  --model-mode existing|configure  默认 existing，configure 从 CIC_TEST_* 读取模型配置
  --cleanup true|false             默认 true
  --headless true|false            默认 true
  --out-dir <dir>                  默认系统临时目录
  --basic-auth <user:pass>          CIC_BASIC_AUTH，建议使用环境变量
  --refresh-timeout <秒>           默认 300
  --task-timeout <秒>              检索、快速研究、白板任务各自的上限，默认 600
  --search-query <问题>            默认从 Wiki 领域或通用储能问题构造
  --dry-run                       仅在空白浏览器页面检查本地 ZIP 和文件表单，不连接部署入口
  --help`;

function bool(value, name) {
  assert(['true', 'false'].includes(value), `${name} 必须为 true 或 false`);
  return value === 'true';
}

function integer(value, name, min, max) {
  assert(/^\d+$/.test(value) && Number(value) >= min && Number(value) <= max,
    `${name} 必须为 ${min}–${max} 的整数`);
  return Number(value);
}

function httpUrl(value, name) {
  let url;
  try { url = new URL(value); } catch { throw new Error(`${name} 必须是 HTTP(S) URL`); }
  assert(['http:', 'https:'].includes(url.protocol) && !url.username && !url.password,
    `${name} 必须是无内嵌凭据的 HTTP(S) URL`);
  return url;
}

export function parseOptions(args, env = process.env) {
  const keys = ['url', 'wiki-zip', 'model-mode', 'cleanup', 'headless', 'out-dir', 'basic-auth',
    'refresh-timeout', 'task-timeout', 'search-query'];
  const { values } = parseArgs({ args, options: {
    ...Object.fromEntries(keys.map(key => [key, { type: 'string' }])),
    'dry-run': { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
  } });
  if (values.help) return { help: true };
  const urlText = values.url ?? env.CIC_LIVE_URL;
  const dryRun = values['dry-run'] ?? false;
  assert(dryRun || urlText, '请传入 --url 或设置 CIC_LIVE_URL');
  const url = urlText ? httpUrl(urlText, '--url') : undefined;
  if (url) url.hash = '';
  const mode = values['model-mode'] ?? 'existing';
  assert(['existing', 'configure'].includes(mode), '--model-mode 必须为 existing 或 configure');
  const auth = values['basic-auth'] ?? env.CIC_BASIC_AUTH;
  const colon = auth?.indexOf(':') ?? -1;
  assert(auth === undefined || (colon > 0 && colon < auth.length - 1), 'Basic Auth 格式为 user:pass');
  let provider;
  if (mode === 'configure' && !dryRun) {
    assert(env.CIC_TEST_PROVIDER_URL && env.CIC_TEST_API_KEY?.trim() && env.CIC_TEST_MODEL?.trim(),
      'configure 需要 CIC_TEST_PROVIDER_URL、CIC_TEST_API_KEY 和 CIC_TEST_MODEL');
    const reasoning = env.CIC_TEST_REASONING_MODE ?? 'default';
    assert(['default', 'off', 'effort', 'thinking'].includes(reasoning),
      'CIC_TEST_REASONING_MODE 必须为 default、off、effort 或 thinking');
    provider = {
      url: httpUrl(env.CIC_TEST_PROVIDER_URL, 'CIC_TEST_PROVIDER_URL').href,
      key: env.CIC_TEST_API_KEY,
      model: env.CIC_TEST_MODEL.trim(),
      context: integer(env.CIC_TEST_CONTEXT_WINDOW ?? '262144', 'CIC_TEST_CONTEXT_WINDOW', 8192, 2097152),
      reasoning,
      stream: bool(env.CIC_TEST_STREAM ?? 'false', 'CIC_TEST_STREAM'),
      internal: bool(env.CIC_TEST_PROVIDER_INTERNAL ?? 'false', 'CIC_TEST_PROVIDER_INTERNAL'),
    };
  }
  return {
    url, dryRun, mode, provider, headless: bool(values.headless ?? 'true', '--headless'),
    cleanup: bool(values.cleanup ?? 'true', '--cleanup'), outDir: values['out-dir'],
    credentials: auth && { username: auth.slice(0, colon), password: auth.slice(colon + 1) },
    wikiZip: resolve(values['wiki-zip'] ?? env.CIC_SMOKE_WIKI_ZIP ?? defaultWiki),
    refreshTimeout: 1000 * integer(values['refresh-timeout'] ?? '300', '--refresh-timeout', 1, 7200),
    taskTimeout: 1000 * integer(values['task-timeout'] ?? '600', '--task-timeout', 1, 7200),
    query: values['search-query']?.trim(),
  };
}

// Read the ZIP directory only. The browser sends the actual file directly from its original path.
async function inspectZip(filename) {
  assert(/\.zip$/i.test(filename), 'Wiki 上传文件必须使用 .zip 扩展名');
  const file = await open(filename, 'r');
  try {
    const { size } = await file.stat();
    assert(size >= 22 && size <= 50 * 1024 ** 2, 'Wiki ZIP 大小须介于 22 字节和 50 MiB');
    const tail = Buffer.alloc(Math.min(size, 22 + 65535));
    assert((await file.read(tail, 0, tail.length, size - tail.length)).bytesRead === tail.length, 'ZIP 文件发生变化');
    let end = tail.length - 22;
    while (end >= 0 && (tail.readUInt32LE(end) !== 0x06054b50 || end + 22 + tail.readUInt16LE(end + 20) !== tail.length)) end--;
    assert(end >= 0 && tail.readUInt32LE(end + 4) === 0, '无法读取 ZIP 目录或 ZIP 已分卷');
    const count = tail.readUInt16LE(end + 10);
    const length = tail.readUInt32LE(end + 12);
    const offset = tail.readUInt32LE(end + 16);
    assert(count > 0 && count <= 10000 && offset + length <= size - tail.length + end,
      'ZIP 目录无效、使用 ZIP64 或超过 10000 个条目');
    const directory = Buffer.alloc(length);
    assert((await file.read(directory, 0, length, offset)).bytesRead === length, 'ZIP 目录不完整');
    let cursor = 0, markdown = 0, agentContext = false, expanded = 0;
    for (let entry = 0; entry < count; entry++) {
      assert(cursor + 46 <= length && directory.readUInt32LE(cursor) === 0x02014b50, 'ZIP 目录条目损坏');
      const nameLength = directory.readUInt16LE(cursor + 28);
      const next = cursor + 46 + nameLength + directory.readUInt16LE(cursor + 30) + directory.readUInt16LE(cursor + 32);
      assert(next <= length && !(directory.readUInt16LE(cursor + 8) & 1), 'ZIP 目录不完整或文件已加密');
      expanded += directory.readUInt32LE(cursor + 24);
      const name = directory.toString('utf8', cursor + 46, cursor + 46 + nameLength).replaceAll('\\', '/');
      if (/\.md$/i.test(name)) {
        if (name.split('/').includes('_agent_context')) agentContext = true;
        else markdown++;
      }
      cursor = next;
    }
    assert(expanded <= 200 * 1024 ** 2 && markdown > 0, 'Wiki ZIP 应包含可索引的 Markdown，解压后不得超过 200 MiB');
    return { size, entries: count, markdown, agent_context_present: agentContext };
  } finally {
    await file.close();
  }
}

function redactor(options) {
  const { key } = options.provider ?? {};
  const { username, password } = options.credentials ?? {};
  const basic = password && Buffer.from(`${username}:${password}`).toString('base64');
  const secrets = [...new Set([key, password, basic, ...[key, password].filter(Boolean).map(encodeURIComponent)].filter(Boolean))]
    .sort((a, b) => b.length - a.length);
  const redact = value => {
    if (Array.isArray(value)) return value.map(redact);
    if (value && typeof value === 'object') {
      return Object.fromEntries(Object.entries(value).map(([name, item]) => [name,
        /api[_-]?key|authorization|password|proxy.*secret/i.test(name) ? '[已隐藏]' : redact(item)]));
    }
    if (typeof value !== 'string') return value;
    for (const secret of secrets) value = value.replaceAll(secret, '[已隐藏]');
    return value.replace(/\b(Bearer|Basic)\s+[\w.\-+/=]+/gi, '$1 [已隐藏]')
      .replace(/\bsk-[\w-]{12,}/g, '[已隐藏]')
      .replace(/([?&](?:api[_-]?key|password|secret|token|access_token)=)[^&#\s]+/gi, '$1[已隐藏]')
      .replace(/(https?:\/\/)[^/@\s]+:[^/@\s]+@/gi, '$1[已隐藏]@');
  };
  return redact;
}

const nonempty = value => typeof value === 'string' && !!value.trim();
const part = encodeURIComponent;
const exact = { exact: true };

function jobId(value) {
  assert(nonempty(value?.job_id) && /^[\w-]+$/.test(value.job_id), '任务响应缺少有效 job_id');
  return value.job_id;
}

async function waitJob(initial, read, timeout, label) {
  const deadline = Date.now() + timeout;
  let job = initial;
  while (!job || job.status === 'running') {
    const remaining = deadline - Date.now();
    assert(remaining > 0, `${label}等待超时（${Math.round(timeout / 1000)} 秒）`);
    if (job) await sleep(Math.min(500, remaining));
    job = await read(Math.max(1, deadline - Date.now()));
  }
  return job;
}

function completed(job, label) {
  if (job.status !== 'completed') throw new Error(`${label} ${job.status} · ${job.error || job.detail || job.phase || '无错误详情'}`);
  return job.result;
}

function businessPath(url) {
  const { pathname } = new URL(url);
  const match = apiPattern.exec(pathname);
  return match ? pathname.slice(match[0].length - 5) : '';
}

async function selectZip(page, filename) {
  const input = page.locator(uploadSelector);
  await input.waitFor({ state: 'attached' }); // The application may visually hide the native input.
  assert(await input.isEnabled(), 'Wiki ZIP 上传表单已禁用');
  await input.setInputFiles(filename);
}

function markdownReport(report) {
  const cell = value => String(value ?? '').replaceAll('|', '\\|').replace(/[\r\n]+/g, ' ');
  const rows = report.steps.map(step =>
    `| ${step.name} | ${step.status} | ${step.duration_ms} | ${step.screenshot ? `[${step.screenshot}](${step.screenshot})` : '—'} | ${cell(step.error || step.screenshot_error || '')} |`);
  const issues = report.issues.map(issue => `- ${cell(issue.kind)} · ${cell(issue.detail)}`);
  const summaries = report.steps.filter(step => step.details).flatMap(step => [
    '', `### ${step.name}`, '', '~~~json', JSON.stringify(step.details, null, 2), '~~~',
  ]);
  return ['# 部署环境 E2E 验收', '', `运行 ${report.run_id} · ${report.status}`,
    `入口 ${report.url ?? '本地 ZIP 预检'} · 模式 ${report.model_mode}`,
    `开始 ${report.started_at} · 总耗时 ${report.duration_ms} ms`, '',
    '| 步骤 | 状态 | 耗时 (ms) | 截图 | 失败原因 |', '| --- | --- | ---: | --- | --- |',
    ...rows, ...summaries, '', '## 浏览器与业务 API 异常', '', ...issues,
    ...(!issues.length ? ['未发现。'] : []), '', '## 诊断文件', '',
    ...report.diagnostics.map(item => item.file ? `- [${item.file}](${item.file})` : `- ${cell(item.error)}`), ''].join('\n');
}

async function run(options) {
  const started = new Date();
  const runId = `${started.toISOString().replace(/[-:.]/g, '')}-${randomUUID().slice(0, 8)}`;
  const out = options.outDir ? resolve(options.outDir) : await mkdtemp(join(tmpdir(), 'cic-live-smoke-'));
  await mkdir(out, { recursive: true });
  const redact = redactor(options);
  const report = {
    run_id: runId, url: options.url && `${options.url.origin}${options.url.pathname}`,
    started_at: started.toISOString(), model_mode: options.mode, dry_run: options.dryRun,
    steps: [], issues: [], diagnostics: [],
  };
  const names = { source: `[AUTOTEST-Wiki-${runId}]`, project: `[AUTOTEST-项目-${runId}]`, provider: `[AUTOTEST-Model-${runId}]` };
  const ids = {};
  const attempted = {};
  let browser, context, page, apiBase, previousProvider, outputJob, apiOrigin;
  let refreshJob, researchJob, testedProvider;
  const noteIssue = (kind, detail) => {
    const value = redact(String(detail)).slice(0, 2000);
    if (report.issues.length < 100 && !report.issues.some(item => item.kind === kind && item.detail === value)) {
      report.issues.push({ kind, detail: value });
    }
  };
  const button = name => page.getByRole('button', { name, ...exact });
  const tab = name => page.getByRole('tab', { name, ...exact });
  const field = name => page.getByLabel(name, exact);
  const visibleText = value => page.getByText(value, exact).waitFor({ state: 'visible' });
  const canvasNode = id => page.locator(`.react-flow__node[data-id=${JSON.stringify(id)}] .flow-card > h3`);

  async function step(name, slug, fn) {
    const item = { name, status: 'passed' };
    const start = Date.now();
    report.steps.push(item);
    try {
      await fn(item);
    } catch (error) {
      item.status = 'failed';
      item.error = redact(error.message).slice(0, 3000);
      throw error;
    } finally {
      item.duration_ms = Date.now() - start;
      if (page && !page.isClosed()) {
        const screenshot = `${String(report.steps.length).padStart(2, '0')}-${slug}${item.status === 'failed' ? '-failed' : ''}.png`;
        const mask = [page.locator('input[type="password"]')];
        for (const value of [options.provider?.key, options.credentials?.password].filter(Boolean)) {
          mask.push(page.getByText(value));
        }
        try {
          await page.screenshot({ path: join(out, screenshot), timeout: 5000, mask });
          item.screenshot = screenshot;
        } catch (error) {
          item.screenshot_error = redact(error.message).slice(0, 1000);
        }
      }
      console.log(`[${item.status}] ${name} (${item.duration_ms} ms)${item.error ? ` · ${item.error}` : ''}`);
    }
  }

  async function api(path, { method = 'GET', data, timeout = actionTimeout, allow404 = false } = {}) {
    assert(apiBase && path.startsWith('/api/'), '业务 API 前缀未就绪');
    const response = await context.request.fetch(apiBase + path, {
      method, data, timeout, maxRedirects: 0, headers: { 'Accept-Language': 'zh-CN' },
    });
    try {
      if (response.status() >= 500) noteIssue('api.5xx', `${method} ${path.split('?')[0]} HTTP ${response.status()}`);
      if (response.status() === 204 || (allow404 && response.status() === 404)) return null;
      if (!response.ok()) {
        const payload = await response.json().catch(() => null);
        const reason = payload?.detail ?? payload?.error ?? '';
        throw new Error(`${method} ${path.split('?')[0]} HTTP ${response.status()} ${typeof reason === 'string' ? reason : JSON.stringify(reason)}`);
      }
      return await response.json().catch(() => { throw new Error(`${method} ${path.split('?')[0]} 未返回 JSON`); });
    } finally { await response.dispose(); }
  }

  async function uiResponse(path, trigger, { method = 'POST', query, timeout = actionTimeout } = {}) {
    const [response] = await Promise.all([
      page.waitForResponse(response => {
        const url = new URL(response.url());
        return response.request().method() === method && businessPath(url.href) === path
          && (!apiOrigin || url.origin === apiOrigin) && (!query || query(url.searchParams));
      }, { timeout }),
      trigger(),
    ]);
    assert(response.ok(), `${method} ${path} HTTP ${response.status()}`);
    return response;
  }

  const poll = (job, path, timeout, label) =>
    waitJob(job, remaining => api(path, { timeout: Math.min(actionTimeout, remaining) }), timeout, label);

  async function findOwned(kind, endpoint) {
    if (!attempted[kind]) return null;
    const matches = (await api(endpoint)).filter(item => item.name === names[kind]);
    assert(matches.length <= 1, `${names[kind]} 匹配到多条记录，需人工清理`);
    const owned = matches[0];
    assert(!owned || !ids[kind] || ids[kind] === owned.id, `${names[kind]} 的 ID 已变化，需人工清理`);
    return owned;
  }

  async function exportMagicLog() {
    if (!outputJob && attempted.magic) {
      const jobs = await api(`/api/projects/${part(ids.project)}/magic/jobs`);
      assert(jobs.length, '服务器尚未返回本项目的白板任务 ID');
      assert(jobs.length === 1, '本项目出现多个白板任务，无法识别本次任务');
      [outputJob] = jobs;
    }
    if (!outputJob) return;
    const id = jobId(outputJob);
    const payload = await api(`/api/magic/jobs/${part(id)}/logs/export?format=json`);
    assert(payload.task?.job_id === id && Array.isArray(payload.logs), '白板任务日志格式错误');
    const file = `${id}-log.json`;
    await writeFile(join(out, file), JSON.stringify(redact(payload), null, 2) + '\n');
    report.diagnostics.push({ file, job_id: id });
  }

  try {
    let zip;
    await step('本地 Wiki ZIP 预检', 'zip', async item => {
      zip = await inspectZip(options.wikiZip);
      item.details = zip;
      const { chromium } = require(process.env.CIC_PLAYWRIGHT_MODULE || '../apps/web/node_modules/playwright');
      browser = await chromium.launch({
        headless: options.headless, args: ['--no-sandbox'],
        ...(process.env.CIC_CHROMIUM_EXECUTABLE ? { executablePath: process.env.CIC_CHROMIUM_EXECUTABLE } : {}),
      });
      const origin = options.url?.origin;
      context = await browser.newContext({
        locale: 'zh-CN', viewport: { width: 1440, height: 1000 },
        ...(options.credentials && origin ? { httpCredentials: { ...options.credentials, origin } } : {}),
      });
      page = await context.newPage();
      page.setDefaultTimeout(actionTimeout);
      if (options.dryRun) {
        await page.setContent('<label>Wiki ZIP <input type="file" accept=".zip"></label>');
        await selectZip(page, options.wikiZip);
        const selected = await page.locator(uploadSelector).evaluate(input => {
          const file = input.files?.[0];
          return file && { size: file.size, zip: /\.zip$/i.test(file.name) };
        });
        assert(selected?.zip && selected.size === zip.size, '浏览器未正确选中 Wiki ZIP');
        await page.locator(uploadSelector).setInputFiles([]);
        item.details.form_verified = true;
      }
    });
    if (!options.dryRun) {
      await step('入口与静态健康', 'home', async item => {
        page.on('pageerror', error => noteIssue('pageerror', error.message));
        page.on('console', message => {
          if (message.type() !== 'error') return;
          const location = message.location().url;
          if (location && /\/favicon\.ico(?:[?#]|$)/i.test(location) && /404/.test(message.text())) return;
          noteIssue('console.error', message.text());
        });
        page.on('response', response => {
          const path = businessPath(response.url());
          if (path && response.status() >= 500) noteIssue('api.5xx', `${response.request().method()} ${path} HTTP ${response.status()}`);
        });
        const health = uiResponse('/api/health', async () => {
          const entry = await page.goto(options.url.href, { waitUntil: 'domcontentloaded', timeout: actionTimeout });
          assert(entry?.ok(), `入口 HTTP ${entry?.status() ?? '无响应'}`);
        }, { method: 'GET' });
        const response = await health;
        const { origin, pathname } = new URL(response.url());
        apiOrigin = origin;
        apiBase = origin + pathname.slice(0, -'/api/health'.length);
        const result = await response.json();
        assert(result.status === 'ok', `健康检查返回状态 ${result.status}`);
        await visibleText('内容智能工作台');
        await page.getByRole('heading', { name: '项目', ...exact }).waitFor();
        const policy = await api('/api/knowledge/policy', { allow404: true });
        item.details = { health_status: result.status, api_prefix: new URL(apiBase).pathname,
          admin_managed_knowledge: policy?.admin_managed_knowledge ?? null };
        assert(!policy?.admin_managed_knowledge, '当前部署由管理员托管知识库。请使用允许在设置页上传 Wiki 的验收实例');
      });
      await step('后台入口', 'admin', async () => {
        const target = new URL(page.url());
        target.hash = '/admin';
        await page.goto(target.href);
        await page.getByRole('heading', { name: '使用统计后台', ...exact }).waitFor();
      });
      await step('默认模型短文本实测', 'model', async item => {
        await page.evaluate(() => { window.location.hash = ''; });
        await visibleText('内容智能工作台');
        const active = await api('/api/providers/active');
        previousProvider = active.provider_id ?? null;
        await button('设置').click();
        await tab('大模型与代理').click();
        testedProvider = previousProvider;
        const providerSelect = page.locator('.provider-selection select');
        const legacySettings = page.getByText('推理、测试与额度设置', exact);
        const shortTestSection = page.locator('summary').filter({ has: page.getByText('短文本测试', exact) });
        async function openShortTest() {
          if (await shortTestSection.isVisible() && !await shortTestSection.evaluate(summary => summary.parentElement.open)) {
            await shortTestSection.click();
          }
        }
        if (options.provider) {
          if (previousProvider) await providerSelect.selectOption(previousProvider);
          const config = options.provider;
          await button('新建配置').click();
          await field('配置名称').fill(names.provider);
          await field('接口基础地址').fill(config.url);
          await field('接口密钥').fill(config.key);
          await field('当前调用模型').fill(config.model);
          await field('网络连接方式').selectOption('inherit');
          await field('模型上下文窗口（token）').fill(String(config.context));
          if (await legacySettings.isVisible()) await legacySettings.click();
          await field('思考模式').selectOption(config.reasoning);
          await page.getByLabel(/^(实时显示模型输出|启用流式接收（实验）)$/).setChecked(config.stream);
          await openShortTest();
          await field('短文本测试模型').fill('');
          await field('模型数据边界').selectOption(config.internal ? 'internal' : 'external');
          const response = await uiResponse('/api/providers', () => {
            attempted.provider = true;
            return button('保存并设为默认').click();
          });
          const saved = await response.json();
          assert(saved.id && saved.name === names.provider, '模型配置响应与本次运行不匹配');
          testedProvider = ids.provider = saved.id;
          await visibleText('已保存并设为默认调用模型');
        }
        assert(testedProvider, '当前没有可用默认模型');
        const current = await api('/api/providers/active');
        assert(current.provider_id === testedProvider && current.model_name, '默认模型未激活或在运行中被切换');
        await providerSelect.selectOption(testedProvider);
        await openShortTest();
        const testJob = await (await uiResponse(`/api/providers/${part(testedProvider)}/test/start`, () => button('短文本实测').click())).json();
        const job = await poll(testJob, `/api/providers/test/jobs/${jobId(testJob)}`, 90_000, '短文本实测');
        const result = completed(job, '短文本实测');
        item.details = { provider_id: testedProvider, tested_model: result?.tested_model ?? null, latency_ms: result?.latency_ms ?? null, usage: result?.usage ?? null };
        assert(result?.capability_test === true && nonempty(result.tested_model) && Number.isFinite(result.latency_ms),
          `短文本实测失败 · ${result?.message ?? '未返回有效结果'}`);
        await visibleText('通过：模型返回了文本');
      });
      let query = options.query;
      await step('上传 Wiki 并刷新索引', 'wiki', async item => {
        await tab('知识源').click();
        await field('知识源名称').fill(names.source);
        await uiResponse('/api/knowledge-sources/upload-zip', () => {
          attempted.source = true;
          return selectZip(page, options.wikiZip);
        }, { query: params => params.get('name') === names.source, timeout: 120_000 });
        // Chromium can evict the upload response body from its inspector cache.
        const source = await findOwned('source', '/api/knowledge-sources');
        assert(source?.id, '未在知识源列表中找到本次上传');
        ids.source = source.id;
        const row = page.locator('.source-entry').filter({ has: page.getByText(names.source, exact) });
        attempted.refresh = true;
        refreshJob = await (await uiResponse(`/api/knowledge-sources/${part(ids.source)}/refresh/start`,
          () => row.getByRole('button', { name: '刷新知识库', ...exact }).click())).json();
        refreshJob = await poll(refreshJob, `/api/knowledge-sources/refresh/jobs/${jobId(refreshJob)}`, options.refreshTimeout, 'Wiki 刷新');
        completed(refreshJob, 'Wiki 刷新');
        const stats = refreshJob.report;
        const agent = refreshJob.agent_context;
        item.details = { name: names.source, id: ids.source, job_id: refreshJob.job_id,
          discovered: stats?.discovered, indexed: stats?.indexed, chunks: stats?.chunks_written,
          agent_context: { status: agent?.status, model: agent?.model, summary_verified: nonempty(agent?.summary) } };
        assert(stats?.discovered > 0 && stats?.indexed > 0 && stats?.chunks_written > 0, 'Wiki 刷新未写入有效词条或索引片段');
        if (zip.agent_context_present || agent?.status !== 'missing') {
          assert(agent?.status === 'read' && nonempty(agent.summary) && nonempty(agent.model),
            `Wiki 领域导航解读失败 · ${agent?.message ?? '缺少模型或摘要'}`);
        }
        if (!query) query = nonempty(agent?.summary)
          ? `围绕此领域概述「${agent.summary.trim().slice(0, 160)}」，说明一项关键技术及其适用条件，并引用原始词条。`
          : fallbackQuery;
        await row.locator('.settings-progress.completed').waitFor();
      });
      await step('知识检索与证据溯源', 'retrieval', async item => {
        const result = await api('/api/knowledge/search', { method: 'POST', timeout: options.taskTimeout,
          data: { source_id: ids.source, query, top_k: 5 } });
        assert(nonempty(result.answer), '知识检索未返回答案');
        const hit = result.hits?.find(hit => nonempty(hit.chunk_id) && nonempty(hit.source_path) && nonempty(hit.excerpt));
        assert(hit, '知识检索未返回可溯源的证据卡片');
        const original = await api('/api/knowledge/original', { method: 'POST',
          data: { chunk_id: hit.chunk_id, source_id: ids.source, path: hit.source_path } });
        assert(original.source_id === ids.source && nonempty(original.text) && original.path === hit.source_path,
          '证据未能回读本次上传的 Wiki 原文');
        item.details = { answer_characters: result.answer.length, hits: result.hits.length,
          verified_chunk_id: hit.chunk_id, model: result.model_name };
      });
      let input;
      await step('项目创建与快速研究', 'research', async item => {
        await button('项目').click();
        await field('研究主题').fill(query);
        await field('项目名称（可选）').fill(names.project);
        await field('内容简报').fill(brief);
        const wikiBinding = page.locator('.hero-create .wiki-binding select');
        const bindsWiki = await wikiBinding.isVisible();
        if (bindsWiki) await wikiBinding.selectOption(ids.source);
        const saved = await (await uiResponse('/api/projects', () => {
          attempted.project = true;
          return button('创建项目并开始探索').click();
        })).json();
        assert(saved.id && saved.name === names.project && saved.brief === brief, '项目名称或简报未正确保存');
        ids.project = saved.id;
        if (bindsWiki) assert(saved.default_source_id === ids.source && saved.source_ids?.length === 1
          && saved.source_ids[0] === ids.source, '项目未单独绑定本次上传的 Wiki');
        await field('内部知识源').selectOption(ids.source);
        await field('研究发现数量').fill('3');
        attempted.research = true;
        researchJob = await (await uiResponse(`/api/projects/${part(ids.project)}/research/quick/start`,
          () => button('开始快速研究').click())).json();
        researchJob = await poll(researchJob, `/api/research/jobs/${jobId(researchJob)}`, options.taskTimeout, '快速研究');
        const result = completed(researchJob, '快速研究');
        assert(result?.used_llm === true && result.nodes?.length > 0, '快速研究未生成模型节点');
        input = result.nodes.find(node => node.metadata?.research_source_id === ids.source && node.metadata.evidence?.length);
        assert(input, '快速研究节点未关联本次 Wiki 的证据');
        await page.locator('.react-flow').waitFor({ state: 'visible' });
        item.details = { name: names.project, id: ids.project, job_id: researchJob.job_id, nodes: result.nodes.length };
      });
      await step('白板 AI 共创与简报核对', 'canvas', async item => {
        await page.keyboard.press('Escape'); // Research may select every generated node.
        await canvasNode(input.id).click();
        await page.locator('.ai-copilot label').filter({ hasText: '新节点类型' }).locator('select').selectOption('insight');
        await page.getByLabel(/检索网络资料/).setChecked(false);
        await field('处理要求').fill(taskInstruction);
        outputJob = await (await uiResponse(`/api/projects/${part(ids.project)}/magic/start`, () => {
          attempted.magic = true;
          return button('AI 加工并生成下游节点').click();
        })).json();
        const id = jobId(outputJob);
        assert(outputJob.node_ids?.length === 1 && outputJob.node_ids[0] === input.id,
          '白板任务未使用指定的单个研究节点');
        const monitor = page.locator('.canvas-task-monitor');
        await monitor.waitFor();
        if (await monitor.getByRole('button', { name: '展开任务监测', ...exact }).isVisible()) {
          await monitor.getByRole('button', { name: '展开任务监测', ...exact }).click();
        }
        const task = monitor.locator('.canvas-task').filter({ has: field(`选择任务 ${id}`) });
        outputJob = await poll(outputJob, `/api/magic/jobs/${id}`, options.taskTimeout, '白板 AI 任务');
        item.details = { job_id: id, status: outputJob.status };
        if (outputJob.status === 'failed') {
          await task.and(page.locator('.canvas-task.failed')).waitFor({ timeout: 3000 }).catch(() => {});
        }
        const result = completed(outputJob, '白板 AI 任务');
        const node = result?.node;
        assert(result?.used_llm === true && node?.id && node.id !== input.id && nonempty(node.body), '下游节点缺少模型生成正文');
        const canvas = await api(`/api/projects/${part(ids.project)}/canvas`);
        const persisted = canvas.nodes.find(item => item.id === node.id);
        assert(nonempty(persisted?.body) && persisted.metadata?.evidence?.length, '已保存的下游节点缺少正文或证据');
        assert(canvas.edges.some(edge => edge.source_node_id === input.id && edge.target_node_id === node.id),
          '白板未保存上游到下游的连接');
        assert(persisted.metadata.brief_check?.status === 'passed', '下游节点未通过简报核对');
        await canvasNode(node.id).waitFor({ state: 'attached' });
        await task.getByRole('button', { name: '定位结果', ...exact }).click();
        const inspector = page.locator('.inspector');
        const body = inspector.locator('.inspector-content label').filter({ hasText: /^正文/ }).locator('textarea');
        assert((await body.inputValue()) === persisted.body,
          '节点检查器未显示本次生成的正文');
        await inspector.getByRole('heading', { name: '证据', ...exact }).waitFor();
        item.details = { ...item.details, node_id: node.id, evidence: persisted.metadata.evidence.length,
          brief_check: persisted.metadata.brief_check.status };
      });
    }
  } catch {
    if (attempted.magic) {
      try { await exportMagicLog(); }
      catch (error) { report.diagnostics.push({ error: redact(`导出白板任务日志失败 · ${error.message}`) }); }
    }
  } finally {
    if (!options.dryRun && apiBase) {
      try {
        await step('清理与模型恢复', 'cleanup', async item => {
          item.details = { enabled: options.cleanup, names, ids, actions: [] };
          if (!options.cleanup) return;
          const errors = [];
          async function action(label, fn) {
            try {
              const result = await fn();
              item.details.actions.push(`${label} · ${result}`);
            } catch (error) {
              errors.push(`${label} · ${error.message}`);
              item.details.actions.push(`${label} · 失败`);
            }
          }
          await action('项目', async () => {
            const project = await findOwned('project', '/api/projects');
            if (!project) return '无本次项目';
            if (attempted.magic) {
              const jobs = await api(`/api/projects/${part(project.id)}/magic/jobs`);
              for (const job of jobs.filter(job => job.status === 'running' && job.job_id === outputJob?.job_id)) {
                await api(`/api/magic/jobs/${jobId(job)}/cancel`, { method: 'POST' });
              }
            }
            if (attempted.research && !researchJob) throw new Error('研究提交结果不明，待确认任务已结束后删除');
            if (researchJob?.status === 'running') {
              await poll(researchJob, `/api/research/jobs/${jobId(researchJob)}`, 30_000, '清理前等待研究结束');
            }
            await api(`/api/projects/${part(project.id)}`, { method: 'DELETE', allow404: true });
            assert(!await findOwned('project', '/api/projects'), '删除后仍能查询项目');
            return '已删除';
          });
          await action('知识源', async () => {
            const source = await findOwned('source', '/api/knowledge-sources');
            if (!source) return '无本次知识源';
            if (attempted.refresh && !refreshJob) {
              refreshJob = await api(`/api/knowledge-sources/${part(source.id)}/refresh/latest`, { allow404: true });
            }
            if (refreshJob?.status === 'running') {
              await poll(refreshJob, `/api/knowledge-sources/refresh/jobs/${jobId(refreshJob)}`, 30_000, '清理前等待刷新结束');
            }
            await api(`/api/knowledge-sources/${part(source.id)}`, { method: 'DELETE', allow404: true });
            assert(!await findOwned('source', '/api/knowledge-sources'), '删除后仍能查询知识源');
            return '登记与索引已删除，服务器导入副本由部署侧处理';
          });
          await action('模型', async () => {
            const provider = await findOwned('provider', '/api/providers');
            if (!provider) return '无本次临时配置';
            const active = await api('/api/providers/active');
            if (active.provider_id === provider.id && previousProvider) {
              await api(`/api/providers/${part(previousProvider)}/activate`, { method: 'POST' });
            }
            await api(`/api/providers/${part(provider.id)}`, { method: 'DELETE', allow404: true });
            const after = await api('/api/providers/active');
            assert(!await findOwned('provider', '/api/providers'), '临时模型配置仍存在');
            const expected = active.provider_id === provider.id ? previousProvider : active.provider_id;
            assert(after.provider_id === expected, '临时配置已删除，默认模型在清理期间发生变化，请核对');
            return `已删除临时配置 · 当前默认模型 ID ${after.provider_id ?? '无'}`;
          });
          assert(!errors.length, errors.join('；'));
        });
      } catch { /* step already records the cleanup failure */ }
    }
    await browser?.close().catch(error => noteIssue('browser.close', error.message));
    report.status = report.issues.length || report.steps.some(item => item.status === 'failed' || item.screenshot_error) ? 'failed' : 'passed';
    report.duration_ms = Date.now() - started.getTime();
    const safe = redact(report);
    await writeFile(join(out, 'report.json'), JSON.stringify(safe, null, 2) + '\n');
    await writeFile(join(out, 'report.md'), markdownReport(safe));
    console.table(safe.steps.map(({ name, status, duration_ms, screenshot }) => ({ 步骤: name, 结果: status, 耗时毫秒: duration_ms, 截图: screenshot })));
    console.log(`${report.status.toUpperCase()} · ${report.issues.length} 项浏览器/API 异常 · 报告目录 ${redact(out)}`);
  }
  return report.status === 'passed' ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  let options;
  try {
    options = parseOptions(process.argv.slice(2));
    if (options.help) console.log(help);
    else process.exitCode = await run(options);
  } catch (error) {
    console.error(options ? redactor(options)(error.message) : error.code?.startsWith('ERR_PARSE_ARGS') ? '参数错误，请查看 --help' : error.message);
    process.exitCode = 1;
  }
}
