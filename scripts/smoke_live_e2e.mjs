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
const videoInstruction = '生成完整的 5 分钟（300 秒）视频脚本。按时间段写出开场钩子、分镜画面、完整口播、字幕和结尾行动引导，并标注 Wiki 依据。';
const fallbackQuery = '储能系统的关键技术、应用场景和安全约束有哪些？';
const require = createRequire(import.meta.url);

const help = `用法：node scripts/smoke_live_e2e.mjs --url <部署入口> [选项]
  --url <url>                     CIC_LIVE_URL，必填（dry-run 除外）
  --wiki-zip <path>                CIC_SMOKE_WIKI_ZIP，默认 ${defaultWiki}
  --reuse-wiki                     使用已启用且解析就绪的 Wiki，无需管理员密码
  --existing-source <name|id>      指定复用 Wiki 的名称、ID 或唯一名称前缀
  --model-mode existing|configure  默认 existing，configure 从 CIC_TEST_* 读取模型配置
  --cleanup true|false             默认 true
  --headless true|false            默认 true
  --out-dir <dir>                  默认系统临时目录
  --basic-auth <user:pass>          CIC_BASIC_AUTH，建议使用环境变量
  --admin-password <pass>          CIC_ADMIN_PASSWORD，托管上传与配置验收所需
  --admin-user <user>              CIC_ADMIN_USERNAME，默认 Admin
  --managed-mode auto|open|managed 默认 auto；open 走旧版开放入口
  --skip-studio                    即使部署仍显示撰写入口，也跳过撰写与审核
  --refresh-timeout <秒>           默认 300
  --task-timeout <秒>              检索、快速研究、白板和 Studio 各轮任务上限，默认 600
  --search-query <问题>            默认从 Wiki 领域或通用储能问题构造
  --word-limit <字数>              撰写字数上限，默认 1500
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
    'refresh-timeout', 'task-timeout', 'search-query', 'admin-password', 'admin-user', 'managed-mode',
    'existing-source', 'word-limit'];
  const { values } = parseArgs({ args, options: {
    ...Object.fromEntries(keys.map(key => [key, { type: 'string' }])),
    'dry-run': { type: 'boolean' }, 'skip-studio': { type: 'boolean' }, 'reuse-wiki': { type: 'boolean' },
    help: { type: 'boolean', short: 'h' },
  } });
  if (values.help) return { help: true };
  const urlText = values.url ?? env.CIC_LIVE_URL;
  const dryRun = values['dry-run'] ?? false;
  assert(dryRun || urlText, '请传入 --url 或设置 CIC_LIVE_URL');
  const url = urlText ? httpUrl(urlText, '--url') : undefined;
  if (url) url.hash = '';
  const mode = values['model-mode'] ?? 'existing';
  assert(['existing', 'configure'].includes(mode), '--model-mode 必须为 existing 或 configure');
  const existingSource = values['existing-source']?.trim();
  assert(existingSource || values['existing-source'] === undefined, '--existing-source 不能为空');
  const reuseWiki = !!(values['reuse-wiki'] || existingSource);
  assert(!reuseWiki || (mode === 'existing' && !dryRun), '复用 Wiki 需要线上 existing 模式');
  const managedMode = values['managed-mode'] ?? 'auto';
  assert(['auto', 'open', 'managed'].includes(managedMode), '--managed-mode 必须为 auto、open 或 managed');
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
    adminPassword: values['admin-password'] ?? env.CIC_ADMIN_PASSWORD,
    adminUser: values['admin-user'] ?? env.CIC_ADMIN_USERNAME ?? 'Admin',
    managedMode, reuseWiki, existingSource, skipStudio: values['skip-studio'] ?? false,
    wikiZip: resolve(values['wiki-zip'] ?? env.CIC_SMOKE_WIKI_ZIP ?? defaultWiki),
    refreshTimeout: 1000 * integer(values['refresh-timeout'] ?? '300', '--refresh-timeout', 1, 7200),
    taskTimeout: 1000 * integer(values['task-timeout'] ?? '600', '--task-timeout', 1, 7200),
    wordLimit: integer(values['word-limit'] ?? '1500', '--word-limit', 1, 100000),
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

function redactor(options, additional = []) {
  const { key } = options.provider ?? {};
  const { username, password } = options.credentials ?? {};
  const basic = password && Buffer.from(`${username}:${password}`).toString('base64');
  const redact = value => {
    if (Array.isArray(value)) return value.map(redact);
    if (value && typeof value === 'object') {
      return Object.fromEntries(Object.entries(value).map(([name, item]) => [name,
        /api[_-]?key|authorization|password|proxy.*secret|admin[_-]?token/i.test(name) ? '[已隐藏]' : redact(item)]));
    }
    if (typeof value !== 'string') return value;
    const secrets = [key, password, options.adminPassword, basic, ...additional].filter(Boolean);
    for (const secret of [...new Set(secrets.flatMap(item => [item, encodeURIComponent(item)]))].sort((a, b) => b.length - a.length)) {
      value = value.replaceAll(secret, '[已隐藏]');
    }
    return value.replace(/\b(Bearer|Basic)\s+[\w.\-+/=]+/gi, '$1 [已隐藏]')
      .replace(/\bsk-[\w-]{12,}/g, '[已隐藏]')
      .replace(/([?&](?:api[_-]?key|password|secret|token|access_token)=)[^&#\s]+/gi, '$1[已隐藏]')
      .replace(/(https?:\/\/)[^/@\s]+:[^/@\s]+@/gi, '$1[已隐藏]@');
  };
  return redact;
}

const nonempty = value => typeof value === 'string' && !!value.trim();
const textareaText = value => value.replace(/\r\n?/g, '\n');
const part = encodeURIComponent;
const exact = { exact: true };

export async function fillCompose(page, { sourceName, direction, providerId, wordLimit = 1500 }) {
  const label = name => page.getByLabel(name, exact);
  await page.getByRole('button', { name: '内容撰写', ...exact }).click();
  await page.getByRole('combobox', { name: /^用途\s*\/\s*体裁/ }).selectOption('executive_brief');
  await label('目标读者').fill('内部技术团队');
  await page.getByRole('textbox', { name: /^内容方向与核心观点/ }).fill(direction);
  await page.getByRole('textbox', { name: /^补充要求（可选）/ }).fill('请添加可核验的 Wiki 角标及逐字引文。');
  await label('字数上限').fill(String(wordLimit));
  assert(await label('去 AI 味').isChecked(), '去 AI 味默认应开启');
  await label(sourceName).check();
  await page.locator('.studio-form .task-model-picker select').selectOption(providerId);
}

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

export async function run(options, { afterVideo } = {}) {
  const started = new Date();
  const runId = `${started.toISOString().replace(/[-:.]/g, '')}-${randomUUID().slice(0, 8)}`;
  const out = options.outDir ? resolve(options.outDir) : await mkdtemp(join(tmpdir(), 'cic-live-smoke-'));
  await mkdir(out, { recursive: true });
  const adminSecrets = [];
  const redact = redactor(options, adminSecrets);
  const report = {
    run_id: runId, url: options.url && `${options.url.origin}${options.url.pathname}`,
    started_at: started.toISOString(), model_mode: options.mode, dry_run: options.dryRun,
    steps: [], issues: [], diagnostics: [],
  };
  const names = { source: `[AUTOTEST-Wiki-${runId}]`, project: `[AUTOTEST-项目-${runId}]`, provider: `[AUTOTEST-Model-${runId}]` };
  const ids = {};
  const attempted = {};
  let browser, context, page, apiBase, previousProvider, apiOrigin;
  let refreshJob, searchJob, researchJob, testedProvider;
  let wikiName = names.source;
  let systemPolicy, knowledgePolicy, adminToken, employeeToken, useAdmin;
  const studioJobs = new Set();
  const magicPath = id => '/api/magic/jobs/' + part(id);
  const settingsPath = path => '/api' + (adminToken ? '/admin' : '') + path;
  const sourcePath = () => settingsPath('/knowledge-sources');
  const studioPath = id => '/api/studio/jobs/' + part(id);
  const searchPath = id => '/api/knowledge/search/jobs/' + part(id);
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
        for (const value of [options.provider?.key, options.credentials?.password, options.adminPassword, ...adminSecrets].filter(Boolean)) {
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

  async function api(path, { method = 'GET', data, timeout = actionTimeout, allow404 = false, allow409 = false } = {}) {
    assert(apiBase && path.startsWith('/api/'), '业务 API 前缀未就绪');
    const response = await context.request.fetch(apiBase + path, {
      method, data, timeout, maxRedirects: 0, headers: {
        'Accept-Language': 'zh-CN',
        ...(employeeToken ? { 'X-Employee-Token': employeeToken } : {}),
        ...(adminToken && path.startsWith('/api/admin/') ? { 'X-Admin-Token': adminToken } : {}),
      },
    });
    try {
      if (response.status() >= 500) noteIssue('api.5xx', `${method} ${path.split('?')[0]} HTTP ${response.status()}`);
      if (response.status() === 204 || (allow404 === true && response.status() === 404)
          || (allow409 && response.status() === 409)) return null;
      if (!response.ok()) {
        const payload = await response.json().catch(() => null);
        const reason = payload?.detail ?? payload?.error ?? '';
        if (response.status() === 404 && typeof allow404 === 'function' && allow404(reason)) return null;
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

  async function availableModels() {
    const models = await api('/api/providers/available');
    assert(Array.isArray(models) && models.length > 0, '前台没有可选模型');
    for (const model of models) {
      assert(nonempty(model.id) && nonempty(model.display_name) &&
        Object.keys(model).every(key => !/api.?key|url|password|secret|token|proxy|authorization/i.test(key)),
      '前台模型列表缺少模型标识或暴露了技术配置');
    }
    return models;
  }

  async function findOwned(kind, endpoint) {
    if (!attempted[kind]) return null;
    const matches = (await api(endpoint)).filter(item => item.name === names[kind]);
    assert(matches.length <= 1, `${names[kind]} 匹配到多条记录，需人工清理`);
    const owned = matches[0];
    assert(!owned || !ids[kind] || ids[kind] === owned.id, `${names[kind]} 的 ID 已变化，需人工清理`);
    return owned;
  }

  async function startMagic(input, instruction, { video = false, providerId } = {}) {
    const aiTab = page.getByRole('tab', { name: 'AI 共创', ...exact });
    if (await aiTab.getAttribute('aria-selected') !== 'true') await aiTab.click();
    const copilot = page.locator('.ai-copilot');
    const select = name => copilot.locator('label').filter({ hasText: name }).locator('select');
    await select('新节点类型').selectOption(video ? 'output' : 'insight');
    if (video) {
      await select('内容输出形态').selectOption('video_script');
      await field('目标时长（秒）').fill('300');
    } else {
      await page.getByLabel(/检索网络资料/).setChecked(false);
    }
    await field(video ? '正向 Prompt（要做的事情）' : '处理要求').fill(instruction);
    const model = providerId ?? (options.reuseWiki ? testedProvider : undefined);
    if (model) await copilot.locator('.task-model-picker select').selectOption(model);
    const job = await (await uiResponse(`/api/projects/${part(ids.project)}/magic/start`, () => {
      attempted.magic = true;
      return button(video ? '生成内容输出节点' : 'AI 加工并生成下游节点').click();
    })).json();
    assert.deepEqual(job.node_ids, [input.id], '白板任务未使用指定的单个节点');
    if (video) {
      assert.equal(job.request?.output_type, 'output');
      assert.equal(job.request?.format, 'video_script');
      assert.equal(job.request?.duration_seconds, 300);
    }
    return job;
  }

  async function magicTask(job) {
    const monitor = page.locator('.canvas-task-monitor');
    await monitor.waitFor();
    const expand = monitor.getByRole('button', { name: '展开任务监测', ...exact });
    if (await expand.isVisible()) await expand.click();
    return monitor.locator('.canvas-task').filter({ has: field(`选择任务 ${jobId(job)}`) });
  }

  async function magicResult(initial, label, item) {
    const task = await magicTask(initial);
    const id = jobId(initial);
    const job = await poll(initial, magicPath(id), options.taskTimeout, label);
    item.details = { job_id: id, status: job.status };
    if (job.status === 'failed') {
      await task.and(page.locator('.canvas-task.failed')).waitFor({ timeout: 3000 }).catch(() => {});
    }
    return completed(job, label);
  }

  async function inspectMagicNode(job, result, input, type) {
    const node = result?.node;
    assert(result?.used_llm === true && node?.id && node.id !== input.id && node.type === type && nonempty(node.body),
      '下游节点缺少模型生成正文或类型不正确');
    const canvas = await api(`/api/projects/${part(ids.project)}/canvas`);
    const persisted = canvas.nodes.find(item => item.id === node.id);
    assert(nonempty(persisted?.body) && persisted.metadata?.evidence?.some(item => item.source_id === ids.source),
      '已保存的下游节点缺少正文或本次 Wiki 的证据');
    assert(canvas.edges.some(edge => edge.source_node_id === input.id && edge.target_node_id === node.id),
      '白板未保存上游到下游的连接');
    assert.equal(persisted.metadata.brief_check?.status, 'passed', '下游节点未通过简报核对');
    await canvasNode(node.id).waitFor({ state: 'attached' });
    await (await magicTask(job)).getByRole('button', { name: '定位结果', ...exact }).click();
    const inspector = page.locator('.inspector');
    await inspector.getByRole('tab', { name: '节点详情', ...exact }).click();
    const body = inspector.locator('.inspector-content label').filter({ hasText: /^正文/ }).locator('textarea');
    assert.equal(await body.inputValue(), persisted.body, '节点检查器未显示本次生成的正文');
    await inspector.getByRole('heading', { name: '证据', ...exact }).waitFor();
    const evidence = inspector.locator('.wiki-evidence').nth(persisted.metadata.evidence.findIndex(item => item.source_id === ids.source));
    await evidence.locator('summary').click();
    const original = await (await uiResponse('/api/knowledge/original', () => evidence.getByRole('button',
      { name: '查看完整 Wiki 原始词条', ...exact }).click())).json();
    assert(original.source_id === ids.source && nonempty(original.path) && nonempty(original.text),
      '节点检查器未读取本次 Wiki 的完整原文');
    await evidence.locator('.wiki-original').waitFor();
    return { node: persisted, original };
  }

  async function exportMagicLogs() {
    const jobs = await api(`/api/projects/${part(ids.project)}/magic/jobs`);
    assert(jobs.length, '服务器尚未返回本项目的白板任务 ID');
    for (const job of jobs) {
      const id = jobId(job);
      try {
        const payload = await api(magicPath(id) + '/logs/export?format=json');
        assert(payload.task?.job_id === id && Array.isArray(payload.logs), '白板任务日志格式错误');
        const file = `${id}-log.json`;
        await writeFile(join(out, file), JSON.stringify(redact(payload), null, 2) + '\n');
        report.diagnostics.push({ file, job_id: id });
      } catch (error) {
        report.diagnostics.push({ error: redact(`导出白板任务 ${id} 日志失败 · ${error.message}`) });
      }
    }
  }

  async function studioStart(path, name) {
    const job = await (await uiResponse(path, () => button(name).click())).json();
    studioJobs.add(jobId(job));
    return job;
  }

  async function studioResult(initial, label) {
    return completed(await poll(initial, studioPath(jobId(initial)), options.taskTimeout, label), label);
  }

  async function verifyDraft(draft) {
    assert(nonempty(draft?.title) && nonempty(draft?.content), '成稿缺少标题或正文');
    const result = page.getByRole('region', { name: '任务结果', ...exact });
    await result.getByRole('heading', { name: draft.title, ...exact }).waitFor({ timeout: options.taskTimeout });
    assert(nonempty(await result.locator('.markdown-content').innerText()), '前台未显示成稿正文');
    const marker = draft.content.match(/\[(\d+)\]/);
    if (!marker) return;
    const citation = draft.citations?.find(item => item.index === Number(marker[1]));
    assert(citation?.source_id === ids.source && nonempty(citation.path) && nonempty(citation.quote), '成稿角标缺少本次 Wiki 引用');
    await result.getByRole('button', { name: marker[0], ...exact }).first().click();
    const panel = page.getByRole('complementary', { name: 'Wiki 原文对照', ...exact });
    await panel.waitFor();
    assert((await panel.locator('small').innerText()).includes(citation.path), '引用面板缺少 Wiki 路径');
    assert.equal(await panel.locator('blockquote').textContent(), citation.quote, '引用面板缺少逐字摘录');
    const original = await api('/api/knowledge/original', { method: 'POST',
      data: { chunk_id: citation.chunk_id, source_id: ids.source, path: citation.path } });
    assert(original.text.includes(citation.quote), '引用摘录与 Wiki 原文不符');
    await button('关闭原文').click();
  }

  try {
    let zip;
    await step(options.reuseWiki ? '启动巡检浏览器' : '本地 Wiki ZIP 预检', options.reuseWiki ? 'browser' : 'zip', async item => {
      if (!options.reuseWiki) {
        zip = await inspectZip(options.wikiZip);
        item.details = zip;
      }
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
          await field('请输入 8 位数字工号').fill('10000001');
          const loggedIn = await uiResponse('/api/auth/employee/login', () => button('登录').click());
          employeeToken = (await loggedIn.json()).token;
          assert(nonempty(employeeToken), '工号登录未返回访问令牌');
          adminSecrets.push(employeeToken);
        }, { method: 'GET' });
        const response = await health;
        const { origin, pathname } = new URL(response.url());
        apiOrigin = origin;
        apiBase = origin + pathname.slice(0, -'/api/health'.length);
        const result = await response.json();
        assert(result.status === 'ok', `健康检查返回状态 ${result.status}`);
        await page.locator('.brand strong').filter({ hasText: '内容智能工作台' }).waitFor();
        await page.getByRole('heading', { name: '项目', ...exact }).waitFor();
        [systemPolicy, knowledgePolicy] = await Promise.all([
          api('/api/system/policy', { allow404: true }), api('/api/knowledge/policy', { allow404: true }),
        ]);
        const managed = systemPolicy?.admin_managed_settings || knowledgePolicy?.admin_managed_knowledge;
        useAdmin = !options.reuseWiki && options.managedMode !== 'open' &&
          (managed || options.managedMode === 'managed' || !!options.adminPassword);
        item.details = { health_status: result.status, api_prefix: new URL(apiBase).pathname,
          admin_managed_knowledge: knowledgePolicy?.admin_managed_knowledge ?? null,
          admin_managed_settings: systemPolicy?.admin_managed_settings ?? null,
          auto_failover: systemPolicy?.auto_failover ?? null };
        assert(!useAdmin || options.adminPassword,
          '托管验收需要 CIC_ADMIN_PASSWORD 或 --admin-password，也可使用 --reuse-wiki 巡检前台');
        if (systemPolicy?.admin_managed_settings && (useAdmin || options.reuseWiki)) {
          await page.locator('.sidebar').getByRole('button', { name: '设置', ...exact }).waitFor({ state: 'hidden' });
        }
      });
      if (!options.reuseWiki) await step('后台入口', 'admin', async () => {
        const target = new URL(page.url());
        target.hash = '/admin';
        await page.goto(target.href);
        await page.getByRole('heading', { name: '使用统计后台', ...exact }).waitFor();
        if (useAdmin) {
          await field('用户名').fill(options.adminUser);
          await field('密码').fill(options.adminPassword);
          const login = await (await uiResponse('/api/analytics/admin/login', () => button('登录').click())).json();
          assert(nonempty(login.token), '管理员登录未返回访问令牌');
          adminToken = login.token;
          adminSecrets.push(adminToken);
          await tab('模型与系统托管').click();
          const managed = field('开启全托管模式（前台隐藏技术设置）');
          await managed.waitFor();
          const policy = await api('/api/admin/settings/system-policy');
          assert.equal(await managed.isChecked(), policy.admin_managed_settings);
          assert.equal(await field('开启不可用模型自动热切换').isChecked(), policy.auto_failover);
        }
      });
      if (options.reuseWiki) {
        await step('选择可用内部模型', 'model', async item => {
          const models = (await availableModels()).filter(model => !model.is_external && model.health_status === 'healthy');
          const selected = models.find(model => model.is_default) ?? models[0];
          assert(selected, '当前没有健康的内部模型可用于 Wiki 巡检');
          testedProvider = selected.id;
          item.details = { provider_id: selected.id, model: selected.model_name, is_default: selected.is_default };
        });
      } else await step('默认模型短文本实测', 'model', async item => {
        if (!adminToken) {
          await page.evaluate(() => { window.location.hash = ''; });
          await page.locator('.brand strong').filter({ hasText: '内容智能工作台' }).waitFor();
          await button('设置').click();
        }
        const active = await api(settingsPath('/providers/active'));
        previousProvider = active.provider_id ?? null;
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
          const response = await uiResponse(settingsPath('/providers'), () => {
            attempted.provider = true;
            return button('保存并设为默认').click();
          });
          const saved = await response.json();
          assert(saved.id && saved.name === names.provider, '模型配置响应与本次运行不匹配');
          testedProvider = ids.provider = saved.id;
          await visibleText('已保存并设为默认调用模型');
        }
        assert(testedProvider, '当前没有可用默认模型');
        const current = await api(settingsPath('/providers/active'));
        assert(current.provider_id === testedProvider && current.model_name, '默认模型未激活或在运行中被切换');
        await providerSelect.selectOption(testedProvider);
        await openShortTest();
        const testJob = await (await uiResponse(settingsPath(`/providers/${part(testedProvider)}/test/start`), () => button('短文本实测').click())).json();
        const job = await poll(testJob, settingsPath(`/providers/test/jobs/${jobId(testJob)}`), 90_000, '短文本实测');
        const result = completed(job, '短文本实测');
        item.details = { provider_id: testedProvider, tested_model: result?.tested_model ?? null, latency_ms: result?.latency_ms ?? null, usage: result?.usage ?? null };
        assert(result?.capability_test === true && nonempty(result.tested_model) && Number.isFinite(result.latency_ms),
          `短文本实测失败 · ${result?.message ?? '未返回有效结果'}`);
        await visibleText('通过：模型返回了文本');
      });
      let query = options.query;
      if (options.reuseWiki) {
        await step('复用就绪 Wiki', 'wiki', async item => {
          const ready = (await api('/api/knowledge-sources')).filter(source => source.enabled && source.parse_status === 'ready');
          const selector = options.existingSource?.toLowerCase();
          const matches = selector ? ready.filter(source => [source.id, source.name].some(value => value.toLowerCase() === selector)) : ready;
          const candidates = matches.length || !selector ? matches : ready.filter(source => source.name.toLowerCase().startsWith(selector));
          assert(candidates.length === 1, candidates.length
            ? '多个就绪 Wiki 匹配，请用 --existing-source 指定唯一 ID'
            : '找不到匹配的已启用且解析就绪的 Wiki');
          const [source] = candidates;
          ids.source = source.id;
          wikiName = source.name;
          if (!query) query = nonempty(source.ai_summary)
            ? `围绕此领域概述「${source.ai_summary.trim().slice(0, 160)}」，说明一项关键技术及其适用条件，并引用原始词条。`
            : fallbackQuery;
          item.details = { id: source.id, name: wikiName, article_count: source.article_count };
        });
      } else await step('上传 Wiki 并刷新索引', 'wiki', async item => {
        if (adminToken) {
          await tab('知识库管理').click();
          const managed = field('开启管理员托管知识库模式');
          await managed.waitFor();
          // The checkbox is disabled until the public policy response has been applied.
          await page.waitForFunction(() => !document.querySelector('.admin-knowledge .admin-checkbox input')?.disabled);
          assert.equal(await managed.isChecked(), !!knowledgePolicy?.admin_managed_knowledge);
          await field('选择 Wiki ZIP').setInputFiles(options.wikiZip);
          await field('知识库名称').fill(names.source);
          await uiResponse(sourcePath() + '/upload-zip', () => {
            attempted.source = attempted.refresh = true;
            return button('上传知识库').click();
          }, { query: params => params.get('name') === names.source && params.get('auto_parse') === 'true', timeout: 120_000 });
          const source = await findOwned('source', sourcePath());
          assert(source?.id, '管理员知识库列表缺少本次上传');
          ids.source = source.id;
          refreshJob = source.refresh_job;
          assert(refreshJob, '上传未触发管理员解析任务');
          refreshJob = await poll(refreshJob, `${sourcePath()}/jobs/${jobId(refreshJob)}`, options.refreshTimeout, 'Wiki 解析');
          completed(refreshJob, 'Wiki 解析');
          const parsed = await findOwned('source', sourcePath());
          assert(parsed?.article_count > 0 && parsed.parse_status === 'ready' && nonempty(parsed.ai_summary),
            `Wiki 解析未就绪 · ${parsed?.parse_error || parsed?.parse_status || '缺少词条或摘要'}`);
          const row = page.locator('.admin-wiki-card').filter({ has: page.getByRole('heading', { name: names.source, ...exact }) });
          await row.locator('.wiki-badge.ready').waitFor();
          item.details = { id: parsed.id, article_count: parsed.article_count, parse_status: parsed.parse_status, summary_verified: true };
          query ||= `围绕此领域概述「${parsed.ai_summary.trim().slice(0, 160)}」，说明一项关键技术及其适用条件，并引用原始词条。`;
          await button('返回工作台').click();
          await page.locator('.brand strong').filter({ hasText: '内容智能工作台' }).waitFor();
          if (systemPolicy?.admin_managed_settings) {
            await page.locator('.sidebar').getByRole('button', { name: '设置', ...exact }).waitFor({ state: 'hidden' });
          }
          return;
        }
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
        const data = { source_id: ids.source, query, top_k: 5 };
        const provider = options.reuseWiki ? '?provider_id=' + part(testedProvider) : '';
        searchJob = await api('/api/knowledge/search/start' + provider, {
          method: 'POST', data, allow404: detail => detail !== 'Knowledge source not found',
        });
        let result;
        if (searchJob) {
          const id = jobId(searchJob);
          searchJob = await poll(searchJob, searchPath(id), options.taskTimeout, '知识检索');
          result = completed(searchJob, '知识检索');
        } else {
          result = await api('/api/knowledge/search', { method: 'POST', timeout: options.taskTimeout, data });
        }
        assert(nonempty(result.answer), '知识检索未返回答案');
        const hit = result.hits?.find(hit => nonempty(hit.chunk_id) && nonempty(hit.source_path) && nonempty(hit.excerpt));
        assert(hit, '知识检索未返回可溯源的证据卡片');
        const original = await api('/api/knowledge/original', { method: 'POST',
          data: { chunk_id: hit.chunk_id, source_id: ids.source, path: hit.source_path } });
        assert(original.source_id === ids.source && nonempty(original.text) && original.path === hit.source_path,
          '证据未能回读本次选定的 Wiki 原文');
        item.details = { answer_characters: result.answer.length, hits: result.hits.length,
          verified_chunk_id: hit.chunk_id, model: result.model_name, job_id: searchJob?.job_id ?? null };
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
          && saved.source_ids[0] === ids.source, '项目未单独绑定本次选定的 Wiki');
        await field('内部知识源').selectOption(ids.source);
        await field('研究发现数量').fill('3');
        if (options.reuseWiki) await page.locator('.research-form .task-model-picker select').selectOption(testedProvider);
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
      let insightJob, insight, videoJob, video;
      await step('白板 AI 共创与简报核对', 'canvas', async item => {
        await page.keyboard.press('Escape'); // Research may select every generated node.
        await canvasNode(input.id).click();
        insightJob = await startMagic(input, taskInstruction);
        const result = await magicResult(insightJob, '白板 AI 任务', item);
        ({ node: insight } = await inspectMagicNode(insightJob, result, input, 'insight'));
        item.details = { ...item.details, node_id: insight.id, evidence: insight.metadata.evidence.length,
          brief_check: insight.metadata.brief_check.status };
      });
      await step('生成 5 分钟视频脚本与回查 Wiki 原文', 'video', async item => {
        videoJob = await startMagic(insight, videoInstruction, { video: true });
        const result = await magicResult(videoJob, '5 分钟视频脚本', item);
        video = await inspectMagicNode(videoJob, result, insight, 'output');
        assert.equal(video.node.metadata.format, 'video_script');
        item.details = { ...item.details, node_id: video.node.id, output_type: video.node.type,
          format: video.node.metadata.format, duration_seconds: videoJob.request.duration_seconds,
          body_characters: video.node.body.length, evidence: video.node.metadata.evidence.length,
          verified_chunk_id: video.original.chunk_id, brief_check: video.node.metadata.brief_check.status };
      });
      await step('保存并打开视频脚本内容资产', 'asset', async item => {
        const path = `/api/projects/${part(ids.project)}/nodes/${part(video.node.id)}/save-asset`;
        const { asset, node } = await (await uiResponse(path, () => button('保存到内容资产').click())).json();
        assert(asset?.id && node?.id === video.node.id && node.metadata?.asset_id === asset.id && asset.format === 'video_script' &&
          asset.body === video.node.body && asset.evidence?.some(item => item.source_id === ids.source),
        '内容资产未保存本次视频脚本与 Wiki 证据');
        await button('更新内容资产').waitFor();
        await button('内容资产').click();
        const card = page.locator('.asset-card').filter({ has: page.getByRole('heading', { name: asset.title, ...exact }) });
        await card.locator('.asset-summary').click();
        const markdown = card.locator('.asset-markdown');
        await markdown.waitFor();
        assert(nonempty(await markdown.innerText()), '内容资产未显示脚本正文');
        await card.getByRole('button', { name: '查看白板节点', ...exact }).waitFor();
        item.details = { asset_id: asset.id, node_id: node.id, format: asset.format, body_opened: true };
      });
      if (afterVideo) await step('白板手动换模型与继承上下文续跑', 'resume', item =>
        afterVideo({ page, api, uiResponse, startMagic, magicTask, magicResult, inspectMagicNode,
          magicPath, videoJob, video, insightJob, insight, item }));

      let studioAvailable;
      await step('检查撰写与审核入口', 'studio-nav', async item => {
        const nav = page.getByRole('navigation', { name: '主要导航', ...exact });
        studioAvailable = await nav.getByRole('button', { name: '内容撰写', ...exact }).isVisible();
        const reviewAvailable = await nav.getByRole('button', { name: '内容审核', ...exact }).isVisible();
        assert.equal(reviewAvailable, studioAvailable, '撰写与审核入口的可见性不一致');
        item.details = { studio_available: studioAvailable, studio_skipped: !studioAvailable || options.skipStudio };
      });
      if (studioAvailable && !options.skipStudio) {
        let draft, selectedProvider;
        await step('内容撰写、Wiki 引用与保存白板', 'compose', async item => {
          const models = await availableModels();
          const protect = options.reuseWiki || (await api(settingsPath('/settings/security'))).protect_internal_data;
          const eligible = models.filter(model => !protect || !model.is_external);
          selectedProvider = eligible.find(model => model.id === testedProvider) ?? eligible[0];
          assert(selectedProvider, '内部数据保护已开启，请配置可供用户选择的内部模型');
          await fillCompose(page, { sourceName: wikiName, direction: query, providerId: selectedProvider.id,
            wordLimit: options.wordLimit });
          const compose = await studioStart('/api/studio/compose/start', '开始撰写');
          draft = await studioResult(compose, '内容撰写');
          await verifyDraft(draft);
          const saved = await (await uiResponse(`/api/studio/compose/${jobId(compose)}/save-to-project`,
            () => button('保存到当前项目白板').click())).json();
          await canvasNode(saved.id).waitFor();
          const canvas = await api(`/api/projects/${part(ids.project)}/canvas`);
          const node = canvas.nodes.find(node => node.id === saved.id);
          assert(node?.body === draft.content && node.metadata?.studio_job_id === compose.job_id &&
            node.metadata?.evidence?.some(reference => reference.source_id === ids.source),
          '白板未保存成稿或缺少本次 Wiki 证据');
          item.details = { job_id: compose.job_id, node_id: node.id, citations: draft.citations.length };
        });
        await step('转内容审核、提取文件与分级意见', 'review', async item => {
          await button('内容撰写').click();
          await button('转内容审核').click();
          const manuscript = page.getByRole('textbox', { name: /^待审核文稿/ });
          assert.equal(await manuscript.inputValue(), textareaText(draft.content), '审核页未带入撰写成稿');
          assert(await field(wikiName).isChecked(), '审核页未带入选定 Wiki');
          const sample = '# 文件提取验收\n\n核对导入的 Markdown 正文。';
          const upload = { name: 'smoke-review.md', mimeType: 'text/markdown', buffer: Buffer.from(sample) };
          await uiResponse('/api/studio/review/extract-file',
            () => page.locator('.studio-form input[type="file"]').setInputFiles(upload),
            { query: params => params.get('filename') === upload.name });
          // The response body can leave Chromium's inspector cache during a file upload.
          await page.waitForFunction(content => document.querySelector('.studio-form textarea')?.value === content, sample);
          await manuscript.fill(draft.content);
          await field('事实与数据').check();
          await field('主张与适用边界').check();
          await field('审核要求（可选）').fill('核对技术适用条件，并给出可据此修改的意见。');
          await page.locator('.studio-form .task-model-picker select').selectOption(selectedProvider.id);
          const review = await studioStart('/api/studio/review/start', '开始审核');
          const result = await studioResult(review, '内容审核');
          const verdict = { passed: '通过', needs_revision: '建议修订', high_risk: '高风险' }[result?.verdict];
          assert(verdict && Array.isArray(result.findings), '审核结果缺少结论或意见列表');
          await page.getByRole('region', { name: '任务结果', ...exact }).getByRole('heading', { name: verdict, ...exact }).waitFor();
          const findings = page.locator('.studio-findings');
          await findings.waitFor();
          assert.equal(await findings.locator('article').count(), result.findings.length);
          for (const [index, finding] of result.findings.entries()) {
            const severity = { high: '高风险', medium: '中风险', low: '低风险' }[finding.severity];
            assert(severity && (await findings.locator('article h4').nth(index).innerText()).startsWith(severity), '审核意见分级未显示');
          }
          item.details = { job_id: review.job_id, verdict: result.verdict, findings: result.findings.length, extracted_file: upload.name };
          ids.reviewJob = review.job_id;
        });
        await step('按审核意见修订并导出 Markdown', 'revise', async item => {
          const revise = await studioStart(studioPath(ids.reviewJob) + '/revise', '按意见修订全文');
          await verifyDraft(await studioResult(revise, '修订全文'));
          const [download] = await Promise.all([
            page.waitForEvent('download'), button('导出 Markdown').click(),
          ]);
          assert.match(download.suggestedFilename(), /\.md$/i);
          assert.equal(await download.failure(), null);
          item.details = { job_id: revise.job_id, markdown_downloaded: true };
        });
      }
    }
  } catch (error) {
    if (!report.steps.some(item => item.status === 'failed')) noteIssue('workflow', error.message);
  } finally {
    if (report.issues.length || report.steps.some(item => item.status === 'failed' || item.screenshot_error)) {
      if (attempted.magic) {
        try { await exportMagicLogs(); }
        catch (error) { report.diagnostics.push({ error: redact(`导出白板任务日志失败 · ${error.message}`) }); }
      }
      for (const id of studioJobs) {
        try {
          const payload = await api(studioPath(id) + '/logs/export');
          assert(payload.job_id === id && Array.isArray(payload.events), 'Studio 任务日志格式错误');
          const file = `${id}-log.json`;
          await writeFile(join(out, file), JSON.stringify(redact(payload), null, 2) + '\n');
          report.diagnostics.push({ file, job_id: id });
        } catch (error) {
          report.diagnostics.push({ error: redact(`导出 Studio 任务 ${id} 日志失败 · ${error.message}`) });
        }
      }
    }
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
          if (searchJob?.status === 'running') {
            await action(searchJob.job_id, async () => {
              const path = searchPath(jobId(searchJob));
              const job = await api(path, { allow404: true });
              if (job?.status === 'running') await api(path + '/cancel', { method: 'POST' });
              return job?.status === 'running' ? '已请求取消' : (job?.status ?? '任务已清除');
            });
          }
          for (const id of studioJobs) {
            await action(id, async () => {
              const job = await api(studioPath(id));
              if (job.status === 'running') await api(studioPath(id) + '/cancel', { method: 'POST' });
              return job.status === 'running' ? '已取消' : job.status;
            });
          }
          await action('项目', async () => {
            const project = await findOwned('project', '/api/projects');
            if (!project) return '无本次项目';
            if (attempted.magic) {
              const jobs = await api(`/api/projects/${part(project.id)}/magic/jobs`);
              for (const job of jobs.filter(job => job.status === 'running' || job.status === 'paused')) {
                await api(magicPath(jobId(job)) + '/cancel', { method: 'POST', allow409: true });
              }
            }
            if (attempted.research && !researchJob) throw new Error('研究提交结果不明，待确认任务已结束后删除');
            if (researchJob?.status === 'running') {
              const path = `/api/research/jobs/${jobId(researchJob)}`;
              const job = await api(path);
              if (options.reuseWiki && job.status === 'running' && job.progress < 72) {
                await api(path + '/pause', { method: 'POST', allow409: true });
              }
              await poll(await api(path), path, 30_000, '清理前等待研究结束');
            }
            await api(`/api/projects/${part(project.id)}`, { method: 'DELETE', allow404: true });
            assert(!await findOwned('project', '/api/projects'), '删除后仍能查询项目');
            return '已删除';
          });
          if (options.reuseWiki) {
            assert(!errors.length, errors.join('；'));
            return;
          }
          await action('知识源', async () => {
            const source = await findOwned('source', sourcePath());
            if (!source) return '无本次知识源';
            if (attempted.refresh && !refreshJob) {
              refreshJob = adminToken ? source.refresh_job
                : await api(`/api/knowledge-sources/${part(source.id)}/refresh/latest`, { allow404: true });
            }
            if (refreshJob?.status === 'running') {
              const jobs = adminToken ? sourcePath() + '/jobs/' : '/api/knowledge-sources/refresh/jobs/';
              await poll(refreshJob, jobs + jobId(refreshJob), 30_000, '清理前等待刷新结束');
            }
            await api(`${sourcePath()}/${part(source.id)}`, { method: 'DELETE', allow404: true });
            assert(!await findOwned('source', sourcePath()), '删除后仍能查询知识源');
            return adminToken ? '已通过管理员接口删除' : '登记与索引已删除，服务器导入副本由部署侧处理';
          });
          await action('模型', async () => {
            const provider = await findOwned('provider', settingsPath('/providers'));
            if (!provider) return '无本次临时配置';
            const active = await api(settingsPath('/providers/active'));
            if (active.provider_id === provider.id && previousProvider) {
              await api(settingsPath(`/providers/${part(previousProvider)}/activate`), { method: 'POST' });
            }
            await api(settingsPath(`/providers/${part(provider.id)}`), { method: 'DELETE', allow404: true });
            const after = await api(settingsPath('/providers/active'));
            assert(!await findOwned('provider', settingsPath('/providers')), '临时模型配置仍存在');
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
