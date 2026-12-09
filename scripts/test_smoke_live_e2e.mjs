import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { parseOptions } from './smoke_live_e2e.mjs';

const runFile = fileURLToPath(new URL('./smoke_live_e2e.mjs', import.meta.url));
const dist = fileURLToPath(new URL('../apps/web/dist/', import.meta.url));
const run = promisify(execFile);
const prefix = '/ContentIntelligenceCanvas';
const entry = '/static' + prefix + '/';
const now = '2026-01-01T00:00:00Z';
const fakeKey = 'fixture-' + 'provider-credential';
const fakePassword = 'fixture-' + 'basic-password';
const adminPassword = 'fixture-admin-password';
const adminToken = 'fixture-admin-token';
const auth = Buffer.from('fixture-user:' + fakePassword).toString('base64');
// Synthetic ZIP with energy.md and two _agent_context guides. No production Wiki files.
const zip = Buffer.from('UEsDBBQAAAAIACWGiV2lGChwIgAAACAAAAAOAAAAd2lraS9lbmVyZ3kubWRTVnDNSy1Kr+QKLU5VKMlILcpNzFHIzc/LLMkvysxL1wMAUEsDBBQAAAAIACWGiV2pvJH6EwAAABEAAAAfAAAAd2lraS9fYWdlbnRfY29udGV4dC9vdmVydmlldy5tZFNW8C9LLSrLTC3ncs1LLUqvBABQSwMEFAAAAAgAJYaJXeVcR18aAAAAGAAAACEAAAB3aWtpL19hZ2VudF9jb250ZXh0L2RvbWFpbi1tYXAubWRTVnDJz03MzCvmcs1LLUqvVCguyS9KTE8FAFBLAQIUABQAAAAIACWGiV2lGChwIgAAACAAAAAOAAAAAAAAAAAAAACAAQAAAAB3aWtpL2VuZXJneS5tZFBLAQIUABQAAAAIACWGiV2pvJH6EwAAABEAAAAfAAAAAAAAAAAAAACAAU4AAAB3aWtpL19hZ2VudF9jb250ZXh0L292ZXJ2aWV3Lm1kUEsBAhQAFAAAAAgAJYaJXeVcR18aAAAAGAAAACEAAAAAAAAAAAAAAIABngAAAHdpa2kvX2FnZW50X2NvbnRleHQvZG9tYWluLW1hcC5tZFBLBQYAAAAAAwADANgAAAD3AAAAAAA=', 'base64');

test('CLI validates inputs and applies command-line precedence', () => {
  const options = parseOptions(['--url', 'https://example.test/static/CIC/#/admin', '--wiki-zip', 'local.zip',
    '--cleanup', 'false', '--headless', 'false', '--refresh-timeout', '5', '--task-timeout', '7'], {
    CIC_LIVE_URL: 'https://other.test', CIC_SMOKE_WIKI_ZIP: 'env.zip', CIC_BASIC_AUTH: 'user:pass:word',
  });
  assert.equal(options.url.href, 'https://example.test/static/CIC/');
  assert.equal(basename(options.wikiZip), 'local.zip');
  assert.equal(options.mode, 'existing');
  assert.equal(options.cleanup, false);
  assert.equal(options.headless, false);
  assert.equal(options.refreshTimeout, 5000);
  assert.equal(options.taskTimeout, 7000);
  assert.deepEqual(options.credentials, { username: 'user', password: 'pass:word' });
  assert.equal(options.managedMode, 'auto');
  assert.equal(options.skipStudio, false);
  assert.equal(options.adminUser, 'Admin');
  const admin = parseOptions(['--dry-run', '--admin-password', adminPassword, '--admin-user', 'operator',
    '--managed-mode', 'managed', '--skip-studio'], { CIC_ADMIN_PASSWORD: 'env-pass', CIC_ADMIN_USERNAME: 'env-user' });
  assert.equal(admin.adminPassword, adminPassword);
  assert.equal(admin.adminUser, 'operator');
  assert.equal(admin.managedMode, 'managed');
  assert(admin.skipStudio);
  assert.equal(parseOptions(['--dry-run'], { CIC_ADMIN_PASSWORD: adminPassword }).adminPassword, adminPassword);
  assert.throws(() => parseOptions(['--dry-run', '--managed-mode', 'invalid'], {}), /auto、open 或 managed/);
  assert.equal(parseOptions([], { CIC_LIVE_URL: 'http://localhost', CIC_SMOKE_WIKI_ZIP: 'env.zip' }).url.origin, 'http://localhost');
  assert.equal(parseOptions(['--dry-run'], {}).dryRun, true);
  assert.throws(() => parseOptions([], {}), /CIC_LIVE_URL/);
  assert.throws(() => parseOptions(['--url', 'ftp://example.test'], {}), /HTTP/);
  assert.throws(() => parseOptions(['--dry-run', '--cleanup', 'maybe'], {}), /true 或 false/);
  assert.throws(() => parseOptions(['--dry-run', '--refresh-timeout', '0'], {}), /整数/);
  assert.throws(() => parseOptions(['--url', 'http://localhost', '--model-mode', 'configure'], {}), /CIC_TEST_API_KEY/);
  assert.throws(() => parseOptions(['--dry-run', '--bogus'], {}), /Unknown option/);
});

test('CLI parses Wiki reuse and the compose word limit', () => {
  const env = { CIC_LIVE_URL: 'http://localhost' };
  assert.equal(parseOptions(['--reuse-wiki'], env).reuseWiki, true);
  assert.equal(parseOptions([], env).wordLimit, 1500);
  const options = parseOptions(['--existing-source', ' wiki-2026113- ', '--word-limit', '1750'], env);
  assert.equal(options.reuseWiki, true);
  assert.equal(options.existingSource, 'wiki-2026113-');
  assert.equal(options.wordLimit, 1750);
  assert.throws(() => parseOptions(['--existing-source', ' '], env), /不能为空/);
  assert.throws(() => parseOptions(['--reuse-wiki', '--model-mode', 'configure'], env), /existing/);
  assert.throws(() => parseOptions(['--reuse-wiki', '--dry-run'], env), /线上/);
  assert.throws(() => parseOptions(['--word-limit', '0'], env), /整数/);
});

const evidence = { chunk_id: 'chunk_1', title: 'Energy', excerpt: 'Use thermal monitoring.', path: 'energy.md', source_id: 'ks_smoke' };
const baseProvider = {
  id: 'provider_existing', name: 'Existing', base_url: 'http://model.invalid/v1', model_name: 'fixture-existing',
  protocol: 'openai_compatible', enabled: true, is_external: false, temperature: 0.3, max_tokens: 3000,
  timeout_seconds: 60, context_window: 262144, extra: {}, has_api_key: true, has_proxy_password: false,
};
const existingSource = { id: 'ks_existing', name: '别的知识源', root_path: '/fixture/existing', enabled: true };
const reusedSource = { id: 'ks_smoke', name: 'wiki-2026113-fixture', root_path: '/fixture/reused',
  enabled: true, parse_status: 'ready', ai_summary: '储能安全', article_count: 756 };
const existingProject = { id: 'pj_existing', name: '别的项目', idea: '资料', brief: '', status: 'active', updated_at: now };
const researchNode = {
  id: 'node_research', type: 'evidence', title: '热监测研究', body: '应进行热监测。', status: 'candidate',
  locked: false, summary: '研究摘要', x: 30, y: 30, width: 320, height: 220, created_by: 'ai',
  metadata: { research_source_id: 'ks_smoke', evidence: [evidence] },
};
const outputNode = {
  ...researchNode, id: 'node_output', x: 440, title: '下游判断', body: '根据 Wiki，建议使用热监测。',
  metadata: { ...researchNode.metadata, source_node_ids: [researchNode.id], brief_check: { status: 'passed' } },
};
const edge = { id: 'edge_1', source_node_id: researchNode.id, target_node_id: outputNode.id, relation: 'context', metadata: {} };
const draft = {
  title: '储能技术简报', content: '保持热监测 [1]。',
  citations: [{ index: 1, ...evidence, quote: evidence.excerpt, lines: [2, 2] }],
};
const revised = { ...draft, title: '修订储能技术简报', content: '持续热监测 [1]，并核对适用条件。' };
const studioNode = { ...outputNode, id: 'node_studio', x: 860, title: draft.title, body: draft.content,
  metadata: { studio_job_id: 'studio_compose', evidence: draft.citations } };
const reviewResult = { verdict: 'needs_revision', summary: '补充适用条件',
  findings: [{ severity: 'medium', category: '适用条件', issue: '条件缺失', wiki_basis: [],
    original_excerpt: draft.content, suggestion: '补充具体条件' }] };

async function mockServer(t, { failMagic = false, configure = false, browserErrors = false, managedKnowledge = false,
  managedSettings = false, failStudio = false, reuseWiki = false } = {}) {
  const projects = [existingProject], sources = [existingSource], providers = [baseProvider];
  if (reuseWiki) sources.push(reusedSource);
  const actions = [];
  const errors = [];
  const searchRequests = [];
  let searchResult;
  let active = baseProvider.id, refresh, research, magic;
  let studioSaved = false;
  const studio = new Map();
  const byId = id => providers.find(provider => provider.id === id);
  const list = (kind, items, id) => {
    const index = items.findIndex(item => item.id === id);
    assert(index > 0, `unexpected DELETE ${kind} ${id}`);
    items.splice(index, 1);
    actions.push(`delete:${kind}`);
  };
  const server = createServer(async (req, res) => {
    const json = (body, status = 200) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(status === 204 ? undefined : JSON.stringify(body));
    };
    try {
      if (configure && req.headers.authorization !== 'Basic ' + auth) {
        res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="fixture"' });
        return res.end();
      }
      const url = new URL(req.url, 'http://127.0.0.1');
      if (url.pathname === '/favicon.ico') { res.writeHead(404); return res.end(); }
      if (url.pathname.startsWith(entry)) {
        const relative = url.pathname.slice(entry.length) || 'index.html';
        assert(relative === 'index.html' || /^assets\/[\w.-]+\.(js|css)$/.test(relative), 'invalid fixture asset path');
        const type = relative.endsWith('.js') ? 'application/javascript' : relative.endsWith('.css') ? 'text/css' : 'text/html';
        res.writeHead(200, { 'Content-Type': type });
        const file = await readFile(join(dist, relative));
        if (browserErrors && relative === 'index.html') {
          return res.end(file.toString() + '<script>console.error("fixture console");throw new Error("fixture pageerror")</script>');
        }
        return res.end(file);
      }
      assert(url.pathname.startsWith(prefix + '/api/'), `missing API prefix for ${url.pathname}`);
      const incoming = url.pathname.slice(prefix.length + '/api'.length);
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const raw = Buffer.concat(chunks);
      const data = raw.length && req.headers['content-type']?.startsWith('application/json') ? JSON.parse(raw) : null;
      const admin = incoming.startsWith('/admin/');
      if (admin || (incoming.startsWith('/analytics/admin/') && incoming !== '/analytics/admin/login')) {
        assert.equal(req.headers['x-admin-token'], adminToken);
      }
      const path = admin ? incoming.slice('/admin'.length) : incoming;
      const route = req.method + ' ' + path;
      if (reuseWiki) {
        assert(!admin && !incoming.startsWith('/analytics/admin/'), 'reuse must not visit the admin API');
        assert(!route.includes('/refresh') && !route.includes('/upload-zip'), 'reuse must not upload or refresh Wiki');
        assert(!route.startsWith('DELETE /knowledge-sources') && !route.startsWith('DELETE /providers'), 'reuse must not delete Wiki or model');
      }
      switch (route) {
        case 'GET /health': return json({ status: 'ok', phase: 'fixture' });
        case 'GET /usage/summary': return json({ total_uses: 0 });
        case 'POST /usage/locale':
        case 'POST /usage/track': return json({ ok: true });
        case 'GET /settings/security': return json({ protect_internal_data: true });
        case 'GET /knowledge/policy': return json({ admin_managed_knowledge: managedKnowledge });
        case 'GET /settings/system-policy':
        case 'GET /system/policy': return json({
          admin_managed_knowledge: managedKnowledge, admin_managed_settings: managedSettings, auto_failover: managedSettings, server_mode: true,
        });
        case 'POST /analytics/admin/login':
          assert.equal(data.username, 'Admin');
          assert.equal(data.password, adminPassword);
          actions.push('admin:login');
          return json({ token: adminToken });
        case 'GET /analytics/admin/stats':
        case 'GET /analytics/admin/settings':
        case 'GET /analytics/admin/storage':
        case 'GET /analytics/admin/records': return json(null);
        case 'GET /providers/health': return json({});
        case 'GET /settings/mcp-search': return browserErrors ? json({ detail: 'fixture 503' }, 503) : json({});
        case 'GET /content-formats': return json([]);
        case 'GET /providers': return json(providers);
        case 'GET /providers/available': return json(providers.filter(provider => provider.enabled).map(provider => ({
          id: provider.id, display_name: provider.name, model_name: provider.model_name, is_default: provider.id === active,
          is_external: provider.is_external, context_window: provider.context_window ?? 262144, reasoning_mode: 'default',
          description: '', priority: 100, health_status: 'healthy', consecutive_failures: 0, cooldown_remaining_seconds: 0,
          last_error_summary: null,
        })));
        case 'GET /providers/active': return json({ provider_id: active, model_name: byId(active).model_name });
        case 'POST /providers': {
          assert(configure && data.name.startsWith('[AUTOTEST-Model-') && !data.id);
          assert(data.api_key === fakeKey, 'unexpected provider credential');
          assert.equal(data.context_window, 65536);
          assert.equal(data.extra.reasoning_mode, 'thinking');
          assert.equal(data.extra.stream_output, true);
          assert.equal(data.is_external, false);
          const { api_key, ...publicData } = data;
          const provider = { ...baseProvider, ...publicData, id: 'provider_smoke' };
          providers.push(provider);
          return json(provider);
        }
        case 'POST /providers/provider_smoke/activate':
        case 'POST /providers/provider_existing/activate':
          active = path.split('/')[2];
          actions.push(`activate:${active}`);
          return json({ provider_id: active, model_name: byId(active).model_name });
        case 'DELETE /providers/provider_smoke':
          if (managedSettings) assert(admin);
          list('provider', providers, 'provider_smoke');
          return json(null, 204);
        case 'POST /providers/provider_existing/test/start':
        case 'POST /providers/provider_smoke/test/start':
          assert.equal(path.split('/')[2], active);
          return json({ job_id: 'test_1', status: 'running', phase: '测试中' });
        case 'GET /providers/test/jobs/test_1': return json({ job_id: 'test_1', status: 'completed', phase: '真实模型测试通过',
          result: { capability_test: true, tested_model: byId(active).model_name, latency_ms: 42, usage: { total_tokens: 10 } } });
        case 'GET /knowledge-sources': return json(sources);
        case 'POST /knowledge-sources/upload-zip': {
          assert.equal(req.headers['content-type'], 'application/zip');
          assert.deepEqual(raw, zip);
          const name = url.searchParams.get('name');
          assert.match(name, /^\[AUTOTEST-Wiki-/);
          const source = { id: 'ks_smoke', name, root_path: '/fixture/wiki', enabled: true };
          if (managedKnowledge) {
            assert(admin && url.searchParams.get('auto_parse') === 'true');
            source.parse_status = 'parsing';
            source.refresh_job = refresh = { job_id: 'refresh_1', source_id: 'ks_smoke', status: 'running' };
            actions.push('admin:upload');
          }
          sources.push(source);
          return json(source);
        }
        case 'POST /knowledge-sources/ks_smoke/refresh/start':
          refresh = { job_id: 'refresh_1', source_id: 'ks_smoke', status: 'running', total: 1, processed: 0 };
          return json(refresh);
        case 'GET /knowledge-sources/ks_smoke/refresh/latest': return json(refresh ?? null);
        case 'GET /knowledge-sources/ks_existing/refresh/latest': return json(null);
        case 'GET /knowledge-sources/jobs/refresh_1':
        case 'GET /knowledge-sources/refresh/jobs/refresh_1':
          refresh = { ...refresh, status: 'completed', phase: '刷新完成', processed: 1,
            report: { discovered: 1, indexed: 1, chunks_written: 2 },
            agent_context: { status: 'read', summary: '储能安全', model: byId(active).model_name } };
          Object.assign(sources.find(source => source.id === 'ks_smoke'),
            { parse_status: 'ready', article_count: 1, ai_summary: '储能安全', refresh_job: refresh });
          return json(refresh);
        case 'POST /knowledge/search/start':
          searchRequests.push('start');
          if (!reuseWiki) return json({ detail: 'Not Found' }, 404);
          assert.equal(url.searchParams.get('provider_id'), baseProvider.id);
          assert.equal(data.source_id, reusedSource.id);
          assert.match(data.query, /储能安全/);
          searchResult = { query: data.query, answer: '使用热监测。', provider_name: baseProvider.name,
            model_name: baseProvider.model_name, hits: [{ ...evidence, source_path: evidence.path }] };
          return json({ job_id: 'search_fixture', status: 'running', progress: 5 });
        case 'GET /knowledge/search/jobs/search_fixture':
          searchRequests.push('poll');
          return searchRequests.length === 2
            ? json({ job_id: 'search_fixture', status: 'running', progress: 65 })
            : json({ job_id: 'search_fixture', status: 'completed', progress: 100, result: searchResult });
        case 'POST /knowledge/search':
          searchRequests.push('sync');
          assert(!reuseWiki);
          assert.equal(data.source_id, 'ks_smoke');
          assert.match(data.query, /储能安全|自定义/);
          return json({ answer: '使用热监测。', model_name: byId(active).model_name,
            hits: [{ ...evidence, source_path: evidence.path }] });
        case 'POST /knowledge/original':
          assert.equal(data.source_id, 'ks_smoke');
          assert.equal(data.chunk_id, evidence.chunk_id);
          return json({ ...evidence, text: evidence.excerpt });
        case 'GET /projects': return json(projects);
        case 'POST /projects':
          assert.match(data.name, /^\[AUTOTEST-项目-/);
          assert.match(data.brief, /禁止编造/);
          assert.equal(data.default_source_id, 'ks_smoke');
          assert.deepEqual(data.source_ids, ['ks_smoke']);
          projects.push({ ...existingProject, ...data, id: 'pj_smoke' });
          return json(projects.at(-1));
        case 'GET /projects/pj_smoke/runs':
        case 'GET /projects/pj_smoke/assets': return json([]);
        case 'GET /projects/pj_smoke/canvas':
          return json({ id: 'canvas_1', project_id: 'pj_smoke', updated_at: now, viewport: { x: 0, y: 0, zoom: 1 },
            nodes: studioSaved ? [researchNode, outputNode, studioNode]
              : magic?.status === 'completed' ? [researchNode, outputNode] : research?.status === 'completed' ? [researchNode] : [],
            edges: magic?.status === 'completed' ? [edge] : [] });
        case 'PUT /projects/pj_smoke/canvas':
          return json({ ...data, id: 'canvas_1', project_id: 'pj_smoke', updated_at: now });
        case 'POST /projects/pj_smoke/research/quick/start':
          assert.equal(data.source_id, 'ks_smoke');
          assert.equal(data.use_llm, true);
          assert.equal(data.finding_count, 3);
          if (reuseWiki) assert.equal(data.provider_id, baseProvider.id);
          research = { job_id: 'research_1', status: 'running', progress: 10 };
          return json(research);
        case 'GET /research/jobs/research_1':
          research = { ...research, status: 'completed', progress: 100, result: { nodes: [researchNode], used_llm: true } };
          return json(research);
        case 'POST /projects/pj_smoke/magic/start':
          assert.deepEqual(data.node_ids, [researchNode.id]);
          assert.equal(data.web_search, false);
          if (reuseWiki) assert.equal(data.provider_id, baseProvider.id);
          magic = { job_id: 'magic_fixture', node_ids: data.node_ids, request: data, status: 'running', progress: 10,
            attempt: 1, created_at: now, updated_at: now };
          return json(magic);
        case 'GET /projects/pj_smoke/magic/jobs': return json(magic ? [magic] : []);
        case 'GET /magic/jobs/magic_fixture':
          magic = failMagic ? { ...magic, status: 'failed', error: 'fixture timeout · Bearer ' + fakeKey + ' · ' + fakePassword }
            : { ...magic, status: 'completed', progress: 100, result: { node: outputNode, used_llm: true } };
          return json(magic);
        case 'GET /magic/jobs/magic_fixture/logs/export':
          assert.equal(url.searchParams.get('format'), 'json');
          assert(projects.some(project => project.id === 'pj_smoke'), 'must collect logs before cleanup');
          actions.push('export:magic');
          return json({ task: { ...magic, extra: { api_key: fakeKey } }, logs: [{ detail: magic.error, metrics: { timeout_seconds: 60 } }] });
        case 'POST /studio/compose/start':
        case 'POST /studio/review/start':
        case 'POST /studio/jobs/studio_review/revise': {
          const kind = path.endsWith('/revise') ? 'revise' : path.split('/')[2];
          assert.equal(data.provider_id, active);
          if (kind !== 'revise') assert.deepEqual(data.source_ids, ['ks_smoke']);
          if (kind === 'compose') {
            assert(data.de_ai_style && data.audience && data.word_limit === (reuseWiki ? 1750 : 1500) && data.purpose === 'executive_brief');
          }
          if (kind === 'review') {
            assert.equal(data.content, draft.content);
            assert(data.review_presets.includes('fact_check') && data.prompt);
          }
          const job = { job_id: 'studio_' + kind, kind, status: 'running', progress: 10 };
          studio.set(job.job_id, job);
          actions.push('studio:' + kind);
          return json(job);
        }
        case 'GET /studio/jobs/studio_compose':
        case 'GET /studio/jobs/studio_review':
        case 'GET /studio/jobs/studio_revise': {
          const job = studio.get(path.split('/').at(-1));
          if (failStudio && job.kind === 'revise') {
            return json(Object.assign(job, { status: 'failed', error: `${adminToken} ${adminPassword} Bearer ${fakeKey}` }));
          }
          return json(Object.assign(job, { status: 'completed', progress: 100,
            result: { compose: draft, review: reviewResult, revise: revised }[job.kind] }));
        }
        case 'POST /studio/review/extract-file':
          assert.equal(url.searchParams.get('filename'), 'smoke-review.md');
          assert.match(raw.toString(), /^# 文件提取验收/);
          actions.push('studio:extract');
          return json({ filename: 'smoke-review.md', content: raw.toString() });
        case 'POST /studio/compose/studio_compose/save-to-project':
          assert.equal(data.project_id, 'pj_smoke');
          studioSaved = true;
          return json(studioNode);
        case 'GET /studio/jobs/studio_compose/logs/export':
        case 'GET /studio/jobs/studio_review/logs/export':
        case 'GET /studio/jobs/studio_revise/logs/export':
          actions.push('export:' + path.split('/')[3]);
          return json({ job_id: path.split('/')[3], events: [{ detail: `${adminToken} ${adminPassword} Bearer ${fakeKey}`,
            admin_token: adminToken }] });
        case 'DELETE /projects/pj_smoke': list('project', projects, 'pj_smoke'); return json(null, 204);
        case 'DELETE /knowledge-sources/ks_smoke':
          if (managedKnowledge) assert(admin);
          list('source', sources, 'ks_smoke');
          return json(null, 204);
        case 'POST /projects/pj_smoke/nodes/node_output/summary': return json(outputNode);
        default:
          errors.push(route);
          return json({ detail: 'unhandled fixture route' }, 404);
      }
    } catch (error) {
      errors.push(error.message);
      if (res.headersSent) res.end(); else json({ detail: 'fixture assertion failed' }, 500);
    }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { if (errors.length) t.diagnostic(JSON.stringify(errors)); });
  t.after(() => new Promise(resolve => server.close(resolve)));
  return { url: `http://127.0.0.1:${server.address().port}${entry}`, actions, errors, projects, sources, providers, searchRequests };
}

async function fixtureRun(t, args, env = {}, wiki = zip, expectedExit = 0, skipStudio = true) {
  const dir = await mkdtemp(join(tmpdir(), 'cic-smoke-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'fixture.zip');
  const out = join(dir, 'report');
  await writeFile(path, wiki);
  let stdout, stderr, code = 0;
  try {
    ({ stdout, stderr } = await run(process.execPath, [runFile, '--wiki-zip', path, '--out-dir', out,
      ...(skipStudio ? ['--skip-studio'] : []), ...args],
    { timeout: 90_000, env: { ...process.env, CIC_LIVE_URL: '', CIC_BASIC_AUTH: undefined,
      CIC_ADMIN_PASSWORD: undefined, CIC_ADMIN_USERNAME: undefined, ...env } }));
  } catch (error) {
    ({ stdout, stderr, code } = error);
  }
  const raw = await readFile(join(out, 'report.json'), 'utf8').catch(() => {
    assert.fail(`missing report; exit ${code}\n${stdout}\n${stderr}`);
  });
  const report = JSON.parse(raw);
  assert.equal(code, expectedExit, `${stdout}\n${stderr}\n${raw}`);
  const markdown = await readFile(join(out, 'report.md'), 'utf8');
  assert.match(markdown, /部署环境 E2E 验收/);
  return { report, out, markdown, stdout, raw };
}

test('offline dry-run validates browser file input and rejects damaged ZIP files', async t => {
  const { report } = await fixtureRun(t, ['--dry-run', '--url', 'http://127.0.0.1:1']);
  assert.equal(report.status, 'passed');
  assert.equal(report.steps[0].details.form_verified, true);
  const bad = await fixtureRun(t, ['--dry-run'], {}, Buffer.alloc(64), 1);
  assert.match(bad.report.steps[0].error, /ZIP 目录/);
});

test('existing model runs the production frontend against a prefixed mock backend and cleans owned records', async t => {
  const mock = await mockServer(t);
  const { report, out } = await fixtureRun(t, ['--url', mock.url]);
  assert.equal(report.status, 'passed');
  assert.equal(report.steps.find(s => s.name.includes('短文本')).details.usage.total_tokens, 10);
  assert.equal(report.steps.find(s => s.name.includes('简报')).details.brief_check, 'passed');
  const files = await readdir(out);
  assert(report.steps.every(step => files.includes(step.screenshot) && Number.isFinite(step.duration_ms)));
  assert.deepEqual(mock.actions, ['delete:project', 'delete:source']);
  assert.deepEqual(mock.searchRequests, ['start', 'sync']);
  assert.deepEqual(mock.projects, [existingProject]);
  assert.deepEqual(mock.sources, [existingSource]);
  assert.deepEqual(mock.errors, []);
});

test('configure failure captures redacted Magic logs before cleanup and restores prior default', async t => {
  const mock = await mockServer(t, { configure: true, failMagic: true });
  const { report, out, markdown, stdout, raw } = await fixtureRun(t,
    ['--url', mock.url, '--model-mode', 'configure', '--search-query', '自定义储能问题'], {
      CIC_BASIC_AUTH: 'fixture-user:' + fakePassword,
      CIC_TEST_PROVIDER_URL: 'http://model.invalid/v1', CIC_TEST_MODEL: 'fixture-thinking',
      CIC_TEST_API_KEY: fakeKey, CIC_TEST_CONTEXT_WINDOW: '65536', CIC_TEST_REASONING_MODE: 'thinking',
      CIC_TEST_STREAM: 'true', CIC_TEST_PROVIDER_INTERNAL: 'true',
    }, zip, 1);
  assert.equal(report.status, 'failed');
  assert(report.steps.some(step => step.screenshot?.endsWith('-canvas-failed.png')), raw);
  const [{ file }] = report.diagnostics;
  assert.equal(file, 'magic_fixture-log.json');
  const log = await readFile(join(out, file), 'utf8');
  assert.equal(JSON.parse(log).logs[0].metrics.timeout_seconds, 60);
  for (const value of [fakeKey, fakePassword, auth]) {
    assert(![markdown, stdout, raw, log].some(text => text.includes(value)));
  }
  assert.deepEqual(mock.actions, ['activate:provider_smoke', 'export:magic', 'delete:project', 'delete:source',
    'activate:provider_existing', 'delete:provider']);
  assert.deepEqual(mock.providers, [baseProvider]);
  assert.deepEqual(mock.errors, []);
});

test('cleanup=false leaves only this run’s project and source for supervised inspection', async t => {
  const mock = await mockServer(t);
  const { report } = await fixtureRun(t, ['--url', mock.url, '--cleanup', 'false']);
  assert.equal(report.steps.at(-1).details.enabled, false);
  assert.deepEqual(mock.actions, []);
  assert.equal(mock.projects.length, 2);
  assert.equal(mock.sources.length, 2);
  assert.deepEqual(mock.errors, []);
});

test('browser errors and business 5xx fail the report even when the workflow passes', async t => {
  const mock = await mockServer(t, { browserErrors: true });
  const { report } = await fixtureRun(t, ['--url', mock.url], {}, zip, 1);
  assert(report.steps.every(step => step.status === 'passed'));
  assert(report.issues.some(issue => issue.kind === 'console.error' && issue.detail === 'fixture console'));
  assert(report.issues.some(issue => issue.kind === 'pageerror' && issue.detail === 'fixture pageerror'));
  assert(report.issues.some(issue => issue.kind === 'api.5xx' && issue.detail.includes('/api/settings/mcp-search')));
  assert.deepEqual(mock.actions, ['export:magic', 'delete:project', 'delete:source']);
  assert.deepEqual(mock.errors, []);
});

test('administrator-managed knowledge policy stops the run before mutations', async t => {
  const mock = await mockServer(t, { managedKnowledge: true });
  const { report } = await fixtureRun(t, ['--url', mock.url], {}, zip, 1);
  assert.match(report.steps.find(step => step.status === 'failed').error, /CIC_ADMIN_PASSWORD.*--reuse-wiki/);
  assert.deepEqual(mock.actions, []);
  assert.deepEqual(mock.projects, [existingProject]);
  assert.deepEqual(mock.sources, [existingSource]);
  assert.deepEqual(mock.errors, []);
});

test('managed admin and Studio browser flow parses Wiki, hands off draft and downloads revision', async t => {
  const mock = await mockServer(t, { managedKnowledge: true, managedSettings: true });
  const { report } = await fixtureRun(t, ['--url', mock.url, '--managed-mode', 'managed'],
    { CIC_ADMIN_PASSWORD: adminPassword }, zip, 0, false);
  assert(report.steps.some(step => step.details?.parse_status === 'ready' && step.details?.summary_verified));
  assert.equal(report.steps.find(step => step.details?.verdict)?.details.findings, 1);
  assert(report.steps.some(step => step.details?.markdown_downloaded));
  assert.deepEqual(mock.actions, ['admin:login', 'admin:upload', 'studio:compose', 'studio:extract', 'studio:review',
    'studio:revise', 'delete:project', 'delete:source']);
  assert.deepEqual(mock.errors, []);
});

test('managed frontstage reuses a ready Wiki without credentials and polls asynchronous search', async t => {
  const mock = await mockServer(t, { managedKnowledge: true, managedSettings: true, reuseWiki: true });
  const { report } = await fixtureRun(t, ['--url', mock.url, '--reuse-wiki', '--existing-source', 'wiki-2026113-',
    '--word-limit', '1750'], {}, Buffer.from('not a ZIP'), 0, false);
  assert.equal(report.steps.find(step => step.name === '复用就绪 Wiki').details.id, reusedSource.id);
  assert.equal(report.steps.find(step => step.name === '知识检索与证据溯源').details.job_id, 'search_fixture');
  assert(report.steps.some(step => step.details?.markdown_downloaded));
  assert.deepEqual(mock.searchRequests, ['start', 'poll', 'poll']);
  assert.deepEqual(mock.actions, ['studio:compose', 'studio:extract', 'studio:review', 'studio:revise', 'delete:project']);
  assert.deepEqual(mock.projects, [existingProject]);
  assert.deepEqual(mock.sources, [existingSource, reusedSource]);
  assert.deepEqual(mock.providers, [baseProvider]);
  assert.deepEqual(mock.errors, []);
});

test('revision failure exports redacted Studio logs before managed cleanup', async t => {
  const mock = await mockServer(t, { managedKnowledge: true, managedSettings: true, configure: true, failStudio: true });
  const { report, out, raw, stdout } = await fixtureRun(t,
    ['--url', mock.url, '--admin-password', adminPassword, '--model-mode', 'configure'], {
      CIC_BASIC_AUTH: 'fixture-user:' + fakePassword,
      CIC_TEST_PROVIDER_URL: 'http://model.invalid/v1', CIC_TEST_MODEL: 'fixture-thinking',
      CIC_TEST_API_KEY: fakeKey, CIC_TEST_CONTEXT_WINDOW: '65536', CIC_TEST_REASONING_MODE: 'thinking',
      CIC_TEST_STREAM: 'true', CIC_TEST_PROVIDER_INTERNAL: 'true',
    }, zip, 1, false);
  const studioLogs = report.diagnostics.map(item => item.file).filter(file => file?.startsWith('studio_'));
  assert.deepEqual(studioLogs, ['studio_compose-log.json', 'studio_review-log.json', 'studio_revise-log.json']);
  const log = await readFile(join(out, 'studio_revise-log.json'), 'utf8');
  assert.match(log, /已隐藏/);
  for (const secret of [adminPassword, adminToken, fakeKey]) assert(![log, raw, stdout].some(text => text.includes(secret)));
  assert(mock.actions.indexOf('export:studio_revise') < mock.actions.indexOf('delete:source'));
  assert.deepEqual(mock.actions.slice(-2), ['activate:provider_existing', 'delete:provider']);
  assert.deepEqual(mock.providers, [baseProvider]);
  assert.deepEqual(mock.errors, []);
});
