import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { test } from 'node:test';
import { fixtureKey, fixturePassword, manualDirection, startFullstack, videoScript, wikiQuote } from './e2e_fullstack_harness.mjs';
import { parseOptions, run } from './smoke_live_e2e.mjs';

const require = createRequire(import.meta.url);
const exact = { exact: true };
const direction = '储能系统热监测要求和适用边界是什么？';
const button = (page, name) => page.getByRole('button', { name, ...exact });
const tab = (page, name) => page.getByRole('tab', { name, ...exact });
const label = (page, name) => page.getByLabel(name, exact);

async function response(page, path, method, trigger) {
  const [result] = await Promise.all([
    page.waitForResponse(result => new URL(result.url()).pathname === path && result.request().method() === method),
    trigger(),
  ]);
  assert(result.ok(), `${method} ${path} HTTP ${result.status()}`);
  return result.json();
}

async function loginEmployee(page, employeeId = '10000001') {
  await label(page, '请输入 8 位数字工号').fill(employeeId);
  return response(page, '/api/auth/employee/login', 'POST', () => button(page, '登录').click());
}

async function employeeHeaders(url) {
  const login = await fetch(url + '/api/auth/employee/login', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ employee_id: '10000001' }),
  });
  return { 'X-Employee-Token': (await login.json()).token };
}

async function configureManaged(stack) {
  const { chromium } = require(process.env.CIC_PLAYWRIGHT_MODULE || '../apps/web/node_modules/playwright');
  const browser = await chromium.launch({ headless: true, executablePath: process.env.CIC_CHROMIUM_EXECUTABLE });
  try {
    const page = await browser.newPage({ locale: 'zh-CN' });
    await page.goto(stack.url + '/#/admin');
    assert.equal(await label(page, '用户名').inputValue(), 'Admin');
    await label(page, '密码').fill(fixturePassword);
    await response(page, '/api/analytics/admin/login', 'POST', () => button(page, '登录').click());
    await tab(page, '模型与系统托管').click();
    for (const [field, key] of [
      ['开启全托管模式（前台隐藏技术设置）', 'admin_managed_settings'],
      ['开启不可用模型自动热切换', 'auto_failover'],
    ]) {
      const policy = await response(page, '/api/admin/settings/system-policy', 'PUT', () => label(page, field).click());
      assert.equal(policy[key], true);
    }
    const providers = {};
    for (const [model, priority, boundary] of [
      ['external_c', 1, 'external'], ['internal_b', 20, 'internal'], ['internal_a', 10, 'internal'],
    ]) {
      await button(page, '新建配置').click();
      await label(page, '配置名称').fill(model);
      await label(page, '前台展示名').fill(model);
      await label(page, '热切换优先级').fill(String(priority));
      await label(page, '接口基础地址').fill(stack.model.url);
      await label(page, '接口密钥').fill(fixtureKey);
      await label(page, '当前调用模型').fill(model);
      const timeout = label(page, '超时秒数');
      await timeout.fill('');
      assert.equal(await timeout.inputValue(), '');
      await timeout.fill('0');
      await timeout.pressSequentially('1800');
      assert.equal(await timeout.inputValue(), '1800');
      if (model === 'internal_a') await timeout.fill('5');
      await label(page, '网络连接方式').selectOption('direct');
      await label(page, '模型数据边界').selectOption(boundary);
      for (const flag of ['启用模型', '允许前台用户选择', '参与自动热切换']) await label(page, flag).check();
      const provider = await response(page, '/api/admin/providers', 'POST',
        () => button(page, model === 'internal_a' ? '保存并设为默认' : '保存配置').click());
      assert.equal(provider.model_name, model);
      assert.equal(provider.timeout_seconds, model === 'internal_a' ? 5 : 1800);
      await page.getByText(model === 'internal_a' ? '已保存并设为默认调用模型' : '配置已保存', exact).waitFor();
      providers[model] = provider.id;
    }
    await tab(page, '数据保护').click();
    const protection = page.locator('.security-card').getByRole('checkbox');
    await protection.waitFor();
    for (const enabled of [false, true]) {
      const policy = await response(page, '/api/admin/settings/security', 'PUT', () => protection.setChecked(enabled));
      assert.equal(policy.protect_internal_data, enabled);
    }
    await tab(page, '知识库管理').click();
    const policy = await response(page, '/api/admin/knowledge-settings', 'PUT',
      () => label(page, '开启管理员托管知识库模式').click());
    assert.equal(policy.admin_managed_knowledge, true);
    await button(page, '返回工作台').click();
    const employee = await loginEmployee(page);
    const nav = page.getByRole('navigation', { name: '主要导航', ...exact });
    await nav.waitFor();
    await nav.getByRole('button', { name: '设置', ...exact }).waitFor({ state: 'hidden' });
    assert.deepEqual(await nav.getByRole('button').evaluateAll(items => items.map(item => item.getAttribute('aria-label'))),
      ['项目', '快速研究', '内容白板', '内容资产']);
    for (const view of ['compose', 'review']) {
      await button(page, '内容资产').click();
      await page.getByText('请先选择项目', exact).waitFor();
      await page.goto(stack.url + '/#/' + view);
      await label(page, '研究主题').waitFor();
      assert.equal(new URL(page.url()).hash, '');
    }
    await page.goto(stack.url + '/#/settings');
    await page.getByText('系统配置已由管理员托管，请前往管理后台。', exact).waitFor();
    await page.locator('.settings-card a[href="#/admin"]').waitFor();
    for (const [method, path] of [
      ['GET', '/api/providers'], ['POST', '/api/providers'],
      ['GET', '/api/settings/security'], ['POST', '/api/knowledge-sources'],
    ]) {
      const denied = await page.request.fetch(stack.url + path, {
        method, headers: { 'X-Employee-Token': employee.token }, ...(method === 'POST' ? { data: {} } : {}),
      });
      assert.equal(denied.status(), 403, `${method} ${path} must reject ordinary users`);
    }
    const available = await (await page.request.get(stack.url + '/api/providers/available')).json();
    assert.deepEqual(available.map(model => model.model_name), ['external_c', 'internal_a', 'internal_b']);
    assert.equal(available.find(model => model.is_default)?.id, providers.internal_a);
    assert(!JSON.stringify(available).includes(stack.model.url) && !JSON.stringify(available).includes(fixtureKey));
    return providers;
  } finally {
    await browser.close();
  }
}

test('managed Chromium flow covers video asset, failover, and manual contextual resume', { timeout: 240_000 }, async t => {
  const stack = await startFullstack(t);
  try {
    const providers = await configureManaged(stack);
    const outDir = join(stack.directory, 'managed-report');
    const options = parseOptions([
      '--url', stack.url, '--wiki-zip', stack.wiki, '--out-dir', outDir, '--search-query', direction,
      '--refresh-timeout', '40', '--task-timeout', '45',
    ], { CIC_ADMIN_PASSWORD: fixturePassword });
    const exit = await run(options, {
      async afterVideo({ page, api, uiResponse, startMagic, magicTask, magicResult, inspectMagicNode,
        magicPath, videoJob, video, insightJob, insight, item }) {
        const videoCalls = () => stack.model.calls.filter(call => call.stage === 'video');
        const failover = videoCalls();
        assert.deepEqual(failover.slice(0, 2).map(call => call.model), ['internal_a', 'internal_b']);
        assert(failover.some(call => call.continuation), 'Truncated script must continue');
        assert(failover.some(call => call.max_tokens > 3000), 'An exhausted model must retry with a larger budget');
        assert.equal(failover[0].status, 502);
        assert(failover[0].data.wiki_evidence.some(item => item.text.includes(wikiQuote)));
        assert.deepEqual(failover[0].data, failover[1].data, 'Failover must reuse the same input and Wiki evidence');
        const switched = await api(magicPath(videoJob.job_id));
        assert.equal(switched.provider.id, providers.internal_b);
        assert(switched.events.some(event => event.metrics?.stage === 'provider_failover'));
        assert(video.node.body.startsWith(videoScript));
        assert(video.original.text.includes(wikiQuote));
        const assetBody = page.locator('.asset-markdown');
        assert.match(await assetBody.innerText(), /04:00–05:00 行动引导/);
        assert((await assetBody.innerText()).includes(wikiQuote));
        stack.model.allowPrimary();

        await button(page, '内容白板').click();
        const insightTask = await magicTask(insightJob);
        await insightTask.getByRole('button', { name: '定位结果', ...exact }).click();
        const startIndex = videoCalls().length;
        const started = await startMagic(insight, manualDirection, { video: true, providerId: providers.internal_b });
        const path = magicPath(started.job_id);
        const task = await magicTask(started);
        const deadline = Date.now() + 20_000;
        while (!videoCalls().some(call => call.stalled)) {
          assert(Date.now() < deadline, 'The paused task never reached the held model response');
          await sleep(100);
        }
        const paused = await (await uiResponse(path + '/pause',
          () => task.getByRole('button', { name: '暂停', ...exact }).click())).json();
        assert.equal(paused.status, 'paused');
        assert.equal(paused.stage_completed, 'sections_in_progress');
        const projectPath = '/api/projects/' + started.project_id;
        const currentProject = await api(projectPath);
        await api(projectPath, { method: 'PATCH', data: { name: currentProject.name } });
        await task.locator('.resume-model select').selectOption(providers.internal_a);
        const resumed = await (await uiResponse(path + '/resume',
          () => task.getByRole('button', { name: '换用该模型并继承上下文继续', ...exact }).click())).json();
        assert.equal(resumed.job_id, started.job_id);
        assert.equal(resumed.attempt, paused.attempt + 1);
        assert.equal(resumed.stage_completed, paused.stage_completed);
        assert.equal(resumed.provider.id, providers.internal_a);
        const result = await magicResult(resumed, '白板暂停后续跑', item);
        const finished = await inspectMagicNode(resumed, result, insight, 'output');
        assert(finished.node.body.startsWith(videoScript));
        assert(finished.original.text.includes(wikiQuote));
        const calls = videoCalls().slice(startIndex);
        const stalled = calls.findIndex(call => call.stalled);
        assert(stalled > 0);
        assert.equal(calls[stalled + 1].model, 'internal_a');
        assert.deepEqual(calls[stalled].data, calls[stalled + 1].data, 'Resume must inherit the failed section input');

        await insightTask.getByRole("button", { name: "定位结果", ...exact }).click();
        const slow = await startMagic(insight, '300 秒脚本，测试继续等待', { video: true, providerId: providers.internal_a });
        const slowTask = await magicTask(slow);
        const waitButton = slowTask.getByRole('button', { name: '继续等待（+300 秒）', ...exact });
        await waitButton.waitFor({ timeout: 15_000 });
        assert.equal((await api(magicPath(slow.job_id))).awaiting_wait, true);
        const extended = await (await uiResponse(magicPath(slow.job_id) + '/continue-wait', () => waitButton.click())).json();
        assert.equal(extended.awaiting_wait, false);
        stack.model.releaseResponse();
        await magicResult(slow, '软超时保留原请求', item);
        assert.equal(videoCalls().filter(call => call.held).length, 1);

        const firstProjects = await api('/api/projects');
        const firstSources = await api('/api/knowledge-sources');
        const ownProject = firstProjects.find(project => project.id === videoJob.project_id);
        assert(ownProject && firstSources.length);
        await button(page, '切换工号').click();
        const second = await loginEmployee(page, '10000002');
        const secondHeaders = { 'X-Employee-Token': second.token };
        assert.deepEqual(await (await page.request.get(stack.url + '/api/projects', { headers: secondHeaders })).json(), []);
        assert.equal((await page.request.get(stack.url + '/api/projects/' + ownProject.id, { headers: secondHeaders })).status(), 404);
        const shared = await (await page.request.get(stack.url + '/api/knowledge-sources', { headers: secondHeaders })).json();
        assert.deepEqual(shared.map(source => source.id), firstSources.map(source => source.id));
        await button(page, '切换工号').click();
        await loginEmployee(page);
        await page.getByRole('heading', { name: ownProject.name, ...exact }).waitFor();
        const assets = await api('/api/projects/' + ownProject.id + '/assets');
        assert(assets.some(asset => asset.body.startsWith(videoScript)));
        item.details = { ...item.details, attempts: resumed.attempt, inherited_stage: resumed.stage_completed,
          resumed_provider: resumed.provider.model_name, failover_provider: switched.provider.model_name };
        // Stop the board's polling and summary requests before cleanup deletes the project.
        await page.reload({ waitUntil: 'domcontentloaded' });
        await label(page, '研究主题').waitFor();
      },
    });
    const report = JSON.parse(await readFile(join(outDir, 'report.json'), 'utf8'));
    assert.equal(exit, 0, JSON.stringify(report.steps.filter(step => step.status === 'failed')) + JSON.stringify(report.issues));
    assert.equal(report.status, 'passed');
    assert(report.steps.find(step => step.name === '知识检索与证据溯源').details.job_id);
    assert.deepEqual(report.steps.find(step => step.name === '检查撰写与审核入口').details,
      { studio_available: false, studio_skipped: true });
    const available = await (await fetch(stack.url + '/api/providers/available')).json();
    assert.equal(available.find(model => model.is_default)?.id, providers.internal_a);
    assert.equal(stack.model.calls.filter(call => call.model === 'external_c').length, 0);
    assert.deepEqual(stack.model.errors, []);
    const headers = await employeeHeaders(stack.url);
    assert.deepEqual(await (await fetch(stack.url + '/api/knowledge-sources', { headers })).json(), []);
    assert.deepEqual(await (await fetch(stack.url + '/api/projects', { headers })).json(), []);
    t.diagnostic(`${report.steps.length} browser steps, ${stack.model.calls.length} local model calls, 0 external-model calls`);
  } catch (error) {
    t.diagnostic(stack.api.output().slice(-10_000));
    t.diagnostic(JSON.stringify({ modelErrors: stack.model.errors, calls: stack.model.calls.map(({ model, stage }) => [model, stage]) }));
    throw error;
  }
});

test('open Chromium flow uses legacy settings and cleans up its temporary default model', { timeout: 150_000 }, async t => {
  const stack = await startFullstack(t);
  stack.model.allowPrimary();
  const outDir = join(stack.directory, 'open-report');
  const options = parseOptions([
    '--url', stack.url, '--wiki-zip', stack.wiki, '--out-dir', outDir, '--search-query', direction,
    '--managed-mode', 'open', '--model-mode', 'configure', '--refresh-timeout', '40', '--task-timeout', '45',
  ], {
    CIC_TEST_PROVIDER_URL: stack.model.url, CIC_TEST_API_KEY: fixtureKey, CIC_TEST_MODEL: 'internal_a',
    CIC_TEST_PROVIDER_INTERNAL: 'true',
  });
  const exit = await run(options);
  const report = JSON.parse(await readFile(join(outDir, 'report.json'), 'utf8'));
  assert.equal(exit, 0, JSON.stringify({ failed: report.steps.filter(step => step.status === 'failed'),
    issues: report.issues, modelErrors: stack.model.errors }));
  assert.deepEqual(await (await fetch(stack.url + '/api/providers/available')).json(), []);
  const headers = await employeeHeaders(stack.url);
  assert.deepEqual(await (await fetch(stack.url + '/api/knowledge-sources', { headers })).json(), []);
  assert.deepEqual(await (await fetch(stack.url + '/api/projects', { headers })).json(), []);
  assert.deepEqual(stack.model.errors, []);
  t.diagnostic(`${report.steps.length} browser steps, ${stack.model.calls.length} local model calls`);
});
