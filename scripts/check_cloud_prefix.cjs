// 用实际浏览器验证静态入口、带前缀 API、白板与使用量徽章。
const { chromium } = require(process.env.CIC_PLAYWRIGHT_MODULE || '../apps/web/node_modules/playwright');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const root = path.resolve(__dirname, '..');
const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'cloud-browser-'));
const prefix = '/ContentIntelligenceCanvas';
const staticPrefix = `/static${prefix}`;
const dist = path.resolve(process.env.CIC_WEB_DIST || path.join(root, 'apps/web/dist'));
let child, gateway, browser;
const errors=[], requests=[], failedResponses=[];
(async () => {
  const portProbe = http.createServer();
  await new Promise(resolve => portProbe.listen(0, '127.0.0.1', resolve));
  const backendPort = portProbe.address().port;
  await new Promise(resolve => portProbe.close(resolve));
  const backend = `http://127.0.0.1:${backendPort}`;
  child = spawn(process.env.CIC_E2E_PYTHON || 'python', ['-m', 'uvicorn', 'app.cloud_deployment:create_cloud_app', '--factory', '--host', '127.0.0.1', '--port', String(backendPort)], {
    cwd: path.join(root, 'apps/api'), env: {...process.env, DATA_DIR: path.join(temporary, 'data'), SERVICE_PREFIX: prefix, CIC_SERVER_MODE: 'cloud', CIC_SERVER_PASSWORD: '', CIC_STRICT_PREFIX: '0'}, stdio: 'ignore',
  });
  let ready = false;
  for (let i=0;i<120;i++) {
    try { if ((await fetch(backend + prefix + '/api/health')).ok) { ready=true; break; } } catch {}
    await new Promise(resolve => setTimeout(resolve,250));
  }
  assert(ready, '后端未就绪');
  const login = await fetch(backend + prefix + '/api/auth/employee/login', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ employee_id: '10000001' }),
  });
  assert(login.ok, '工号登录失败');
  const employee = await login.json();
  const created = await fetch(backend + prefix + '/api/projects', {method:'POST', headers:{'Content-Type':'application/json', 'X-Employee-Token':employee.token}, body:JSON.stringify({name:'云端前缀验收',idea:'测试白板',brief:''})});
  assert(created.ok, await created.text());
  gateway = http.createServer(async (req,res) => {
    try {
      const pathname = new URL(req.url, 'http://local').pathname;
      if (pathname === '/favicon.ico') {res.writeHead(204);return res.end();}
      if (pathname.startsWith(prefix + '/api/')) {
        const chunks=[]; for await(const chunk of req) chunks.push(chunk);
        const headers = { 'Content-Type': req.headers['content-type'] || 'application/json' };
        if (req.headers['x-employee-token']) headers['X-Employee-Token'] = req.headers['x-employee-token'];
        const response = await fetch(backend + req.url, {method:req.method, headers, ...(chunks.length ? {body:Buffer.concat(chunks)} : {})});
        res.writeHead(response.status, {'Content-Type':response.headers.get('content-type') || 'application/json'});
        return res.end(Buffer.from(await response.arrayBuffer()));
      }
      let relative;
      if (pathname === prefix || pathname === prefix + '/') relative = 'index.html';
      else if (pathname.startsWith(prefix + '/')) relative = pathname.slice(prefix.length + 1);
      else if (pathname === staticPrefix || pathname === staticPrefix + '/') relative = 'index.html';
      else if (pathname.startsWith(staticPrefix + '/')) relative = pathname.slice(staticPrefix.length + 1);
      const filename = relative ? path.resolve(dist, relative) : dist;
      if (!relative || !filename.startsWith(dist + path.sep) || !fs.statSync(filename).isFile()) {res.writeHead(404);return res.end();}
      const contentType = filename.endsWith('.js') ? 'application/javascript' : filename.endsWith('.css') ? 'text/css' : filename.endsWith('.svg') ? 'image/svg+xml' : 'text/html; charset=utf-8';
      res.writeHead(200,{'Content-Type':contentType});
      res.end(fs.readFileSync(filename));
    } catch(error) {res.writeHead(500);res.end(String(error));}
  });
  await new Promise(resolve => gateway.listen(0,'127.0.0.1',resolve));
  const origin = `http://127.0.0.1:${gateway.address().port}`;
  browser = await chromium.launch({headless:true,args:['--no-sandbox'],...(process.env.CIC_CHROMIUM_EXECUTABLE ? {executablePath:process.env.CIC_CHROMIUM_EXECUTABLE} : {})});
  const page = await browser.newPage({viewport:{width:1440,height:1000}});
  await page.addInitScript(({ employee_id, token }) => {
    localStorage.setItem('cic.employee_id', employee_id);
    localStorage.setItem('cic.employee_token', token);
  }, employee);
  page.on('pageerror', error=>errors.push(String(error)));
  page.on('console', message=>{if(message.type()==='error') errors.push(message.text());});
  page.on('request', request=>requests.push(new URL(request.url()).pathname));
  page.on('response', response=>{if(response.status()>=400) failedResponses.push(`${response.status()} ${new URL(response.url()).pathname}`);});
  for (const entry of [staticPrefix + '/index.html', prefix + '/']) {
    await page.goto(origin+entry);
    await page.locator('.project-card-main').filter({hasText:'云端前缀验收'}).first().waitFor();
    await page.locator('.sidebar-usage-badge').waitFor();
    await page.waitForFunction(()=>!document.querySelector('.sidebar-usage-badge')?.textContent?.trim().endsWith('-'));
  }
  await page.locator('.project-card-main').filter({hasText:'云端前缀验收'}).first().click();
  await page.locator('.react-flow__node').first().waitFor();
  const assets=requests.filter(url=>url.includes('/assets/'));
  const apis=requests.filter(url=>url.includes('/api/'));
  assert(assets.some(url=>url.startsWith(staticPrefix+'/assets/')));
  assert(assets.some(url=>url.startsWith(prefix+'/assets/')));
  assert(assets.every(url=>url.startsWith(staticPrefix+'/assets/')||url.startsWith(prefix+'/assets/')));
  assert(apis.some(url=>url.startsWith(prefix+'/api/projects')));
  assert(apis.every(url=>url.startsWith(prefix+'/api/')));
  assert.equal(errors.length,0,errors.join('\n'));
  console.log(JSON.stringify({prefix, static_entry:'通过', service_entry:'通过', browser:'Chromium', api_prefix:'通过', relative_assets:'通过', canvas:'通过', usage_badge:'通过', page_errors:0, nodes:await page.locator('.react-flow__node').count()}));
})().catch(error=>{console.error(error);console.error(JSON.stringify({errors,requests,failedResponses}));process.exitCode=1;}).finally(async()=>{
  if(browser) await browser.close();
  if(gateway) await new Promise(resolve=>gateway.close(resolve));
  if(child) child.kill();
  fs.rmSync(temporary,{recursive:true,force:true});
});
