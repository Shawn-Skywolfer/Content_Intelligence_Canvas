// 使用实际生产前端和浏览器验收语言切换、长文案与白板；接口使用固定测试资料，不调用付费模型。
const {chromium}=require('../apps/web/node_modules/playwright');
const http=require('node:http'), fs=require('node:fs'), path=require('node:path'), assert=require('node:assert/strict');
const root=path.resolve(__dirname,'../apps/web/dist');
const project={id:'p1',name:'User-owned 中文原文',idea:'How can AI data centers reduce power costs?',brief:'',status:'active',created_at:'2026-10-27T00:00:00Z',updated_at:'2026-10-27T00:00:00Z'};
const canvas={id:'c1',project_id:'p1',viewport:{x:0,y:0,zoom:1},updated_at:'2026-10-27T00:00:00Z',edges:[],nodes:[{id:'n1',type:'idea',title:'Original idea',body:'Keep my original 中文 text',summary:'An original research question',status:'exploring',locked:false,x:100,y:120,width:340,height:240,metadata:{},created_by:'user'}]};
canvas.nodes.push({...canvas.nodes[0],id:'n2',title:'Generated result',x:600,metadata:{source_node_ids:['n1']},created_by:'ai'});
canvas.edges.push({id:'e1',source_node_id:'n1',target_node_id:'n2',relation:'derived_from',metadata:{}});
const saves=[];
const server=http.createServer((req,res)=>{const target=path.join(root,new URL(req.url,'http://localhost').pathname);if(!target.startsWith(root+path.sep)&&target!==root+path.sep){res.writeHead(403).end();return;}const f=target.endsWith(path.sep)?target+'index.html':target;if(!fs.existsSync(f)){res.writeHead(404).end();return;}res.setHeader('Content-Type',f.endsWith('.js')?'text/javascript':f.endsWith('.css')?'text/css':'text/html');res.end(fs.readFileSync(f));});
let browser;
(async()=>{
 await new Promise(r=>server.listen(0,'127.0.0.1',r));browser=await chromium.launch({headless:true, ...(process.env.CIC_BROWSER_EXECUTABLE ? {executablePath:process.env.CIC_BROWSER_EXECUTABLE} : {})});const context=await browser.newContext({locale:'en-US',viewport:{width:1440,height:1000}});const page=await context.newPage();const errors=[];page.on('pageerror',e=>errors.push(e.message));
 await context.addInitScript(() => {
   localStorage.setItem('cic.employee_id', '10000001');
   localStorage.setItem('cic.employee_token', 'employee-fixture');
 });
 await page.route('**/api/**',async route=>{const p=new URL(route.request().url()).pathname;let value=[];
 if(p==='/api/health')value={status:'ok'};else if(p==='/api/projects')value=[project];else if(p.endsWith('/canvas')){if(route.request().method()==='PUT'){const body=route.request().postDataJSON();saves.push(body.edges.length);Object.assign(canvas,body);}value=canvas;}else if(p.endsWith('/security'))value={protect_internal_data:true};else if(p.endsWith('/providers/active'))value={provider_id:null,model_name:null};else if(p.endsWith('/settings/network'))value={network_mode:'auto',proxy_url:'',proxy_username:'',has_proxy_password:false};else if(p.includes('deepseek-web'))value={base_url:'https://api.deepseek.com',count:5,timeout_seconds:30,network_mode:'inherit',search_enabled:false,fetch_enabled:false};else if(p.includes('mcp-search'))value={name:'Tavily',url:'https://example.com/mcp',tool_name:'search',enabled:false,network_mode:'inherit',proxy_url:'',proxy_username:''};await route.fulfill({json:value});});
 await page.goto(`http://127.0.0.1:${server.address().port}/`);await page.getByRole('button',{name:'Create project and explore'}).waitFor();
 await page.locator('.hero-create textarea').fill('Draft stays intact 未提交原文');await page.getByLabel('Language / 界面语言').selectOption('zh-CN');await page.getByRole('button',{name:'创建项目并开始探索'}).waitFor();assert.equal(await page.locator('.hero-create textarea').inputValue(),'Draft stays intact 未提交原文');
 await page.getByLabel('Language / 界面语言').selectOption('en');fs.mkdirSync('bilingual-screenshots',{recursive:true});await page.screenshot({path:'bilingual-screenshots/home-en.png',fullPage:true});
 await page.getByRole('button',{name:'Settings',exact:true}).click();for(const name of ['Knowledge sources','Models & proxies','Global network & proxy','MCP & web search','Content formats','Data protection']){await page.getByRole('tab',{name,exact:true}).click();await page.screenshot({path:`bilingual-screenshots/settings-${name.replace(/[^a-z]/gi,'')}.png`,fullPage:true});}
 await page.getByRole('button',{name:'Canvas',exact:true}).click();await page.locator('.react-flow__node').first().waitFor();await page.getByText('An original research question',{exact:true}).first().click();await page.getByRole('tab',{name:'Create with AI',exact:true}).click();await page.locator('.ai-copilot select').first().waitFor();await page.screenshot({path:'bilingual-screenshots/canvas-en.png',fullPage:true});
 await page.getByRole('button',{name:'Settings',exact:true}).click();
 canvas.nodes.push({...canvas.nodes[0],id:'n3',title:'AI result while away',x:600,y:500,summary:'Generated while in settings',created_by:'ai',metadata:{source_node_ids:['n1','n2']}});
 canvas.edges.push({id:'ai-from-n1',source_node_id:'n1',target_node_id:'n3',relation:'derived_from',metadata:{}},{id:'ai-from-n2',source_node_id:'n2',target_node_id:'n3',relation:'transforms',metadata:{}});
 await page.getByRole('button',{name:'Canvas',exact:true}).click();
 await page.getByText('AI result while away',{exact:true}).waitFor();
 for(let i=0;i<5;i++){await page.getByRole('button',{name:'Settings',exact:true}).click();await page.getByRole('button',{name:'Canvas',exact:true}).click();await page.waitForTimeout(1500);console.log('edges after tab',i,await page.locator('.react-flow__edge').count(), 'saved',saves);assert.equal(await page.locator('.react-flow__edge').count(),3);}
 assert.equal(await page.locator('html').getAttribute('lang'),'en');await page.reload();await page.getByRole('button',{name:'Settings',exact:true}).waitFor();await page.getByRole('button',{name:'Canvas',exact:true}).click();await page.waitForTimeout(1000);assert.equal(await page.locator('.react-flow__edge').count(),3);assert.equal(await page.getByLabel('Language / 界面语言').inputValue(),'en');assert.equal(errors.length,0,errors.join('\n'));
 console.log('通过：设置页后台新增 AI 节点与两条来源边、连续切换五次、刷新重开后所有连线保留。');
})().catch(e=>{console.error(e);process.exitCode=1;}).finally(async()=>{if(browser)await browser.close();await new Promise(r=>server.close(r));});
