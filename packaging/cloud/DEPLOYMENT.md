# 内容智能工作台：Linux/K8s 源码版

本版本按《应用构建与部署指导文档》v2.8 的 front_end 形态制作。与旧 Windows ZIP 不同，本包不携带 Python、Windows EXE、预装依赖或业务数据，依赖由平台镜像安装，上传体积更小；没有改动 AI 推理算法来宣称运行加速。

## 上传与平台配置

上传外层完整的 `ContentIntelligenceCanvas-14位时间戳.zip`，不要单独上传里面的 ZIP。根目录含 `front.zip` 和触发 Linux/K8s 链路的 `backend.zip`；前者为静态网页，后者为实际后端源码。服务名为 `ContentIntelligenceCanvas`，无 WinOs 前缀。平台按自己的 Dockerfile 构建，无需另建 Windows 服务。

backend.zip 根目录同时提供 requirement.txt、requirements.txt、requirements.lock.txt 和 manage.py，检测信号 requirement.txt 为单数。源码依赖清单可独立执行 `pip install -r requirement.txt`，离线或精确版本构建可结合 `requirements.lock.txt` 使用。平台应使用 Python 3.11.4，运行 `python manage.py`。

必要环境变量：

| 变量 | 值或含义 |
|---|---|
| SERVICE_PREFIX | `/ContentIntelligenceCanvas`，与前端构建前缀和 Ingress 一致 |
| HOST | `0.0.0.0` |
| PORT | 平台分配的服务端口，未设置默认 8000 |
| DATA_DIR | **必须指向 PVC 挂载目录**，例如 `/data/content-workbench`；未设置兼容默认 `data/`，生产环境不能使用临时容器目录 |
| CORS_ORIGINS | 实际访问域名（仅协议、主机和端口，不带服务路径）；多个用逗号分隔。默认包含 `http://localhost:5173`、`https://digitalpower.beta.huawei.com` 和 `https://chn.threecloud.mirror.huawei.com`，也可用 `CIC_WEB_ORIGIN` 覆盖 |
| CIC_STRICT_PREFIX | 可选；设为 `1` 时拒绝未带服务前缀的普通业务请求，默认放行以兼容网关剥离前缀 |
| CIC_SERVER_PASSWORD | 可选的工作台 Basic 登录密码，通过平台环境变量配置；不设置时依靠平台已有身份与访问控制 |
| CIC_SERVER_USERNAME | 开启工作台登录后的用户名，默认 admin |
| CIC_INITIAL_USAGE_BASE | 可选的前期用户使用基数，非负整数且不超过 10000000，仅首次建统计库时生效 |
| CIC_ANALYTICS_ADMIN_USER | 独立统计后台用户名，默认 Admin |
| CIC_ANALYTICS_ADMIN_PASS | 可选的统计后台密码；设置后由环境变量接管并禁止在线改密。生产环境建议设置，未设置时应立即登录后台修改默认密码 |
| CIC_ANALYTICS_TOKEN_SECRET | 可选的统计后台 HMAC 密钥；未设置时自动生成并持久化到 DATA_DIR/run/analytics_token_secret |
| CIC_ANALYTICS_TOKEN_TTL_MINUTES | 统计后台令牌有效期，默认 480 分钟 |
| CIC_STATS_TZ_OFFSET_MINUTES | 统计自然日相对 UTC 的偏移，默认 480（UTC+8） |

该服务面向受控内网共享空间；平台须设置访问权限与 HTTPS。多个用户共享项目、设置、模型密钥和知识库，不提供租户隔离。若平台网关会替换 Authorization，请使用平台身份控制，不要同时开启会冲突的应用 Basic 登录。

## 路径与健康检查

线上入口为 `https://digitalpower.beta.huawei.com/static/ContentIntelligenceCanvas/index.html`。网页不包含 `<base>` 标签，JS、CSS 等资源使用 `./assets/...`，因此实际请求位于 `/static/ContentIntelligenceCanvas/assets/...`。API 及下载链接通过统一封装加 `/ContentIntelligenceCanvas` 前缀；未显式设置 `VITE_API_BASE` 时，前端也可从 `/static/ContentIntelligenceCanvas/` 入口自动识别前缀。

后端默认兼容两种网关转发方式：收到 `/ContentIntelligenceCanvas/api/...` 时剥离前缀并设置 `root_path`；网关已经剥离前缀、直接转发 `/api/...` 时也正常进入业务路由。设置 `CIC_STRICT_PREFIX=1` 可关闭第二种兼容行为，此时裸 `/api/projects` 返回 `404 {"error":"请求缺少部署服务前缀"}`，带前缀路径不受影响。

`GET` 或 `HEAD` 的 `/ContentIntelligenceCanvas/api/health` 无需登录，返回 `200 {"status":"ok"}`。为兼容平台本地探针，`/api/health` 和任意去尾部斜杠后以 `/api/health`、`/healthz` 结尾的探针路径同样返回 200；**健康接口始终是前缀严格检查的例外**。探针不访问数据库或模型。`/api/usage` 与 `/api/analytics` 响应包含 `Cache-Control: no-store` 和 `X-Content-Type-Options: nosniff`，避免敏感统计被缓存或错误解析。

## 持久化与使用

使用**单副本、单 worker、单写者**，更新策略建议 Recreate，避免滚动期间双进程并发持有 SQLite/LanceDB 和任务注册表。SQLite 使用 WAL。数据、上传 Wiki、密钥、索引和日志全部进入 DATA_DIR；代码包内不含 data/、数据库、密钥或现有用户数据。不要把 PVC 同时挂给多个运行副本。

部署后，在设置中配置模型及代理/MCP；可上传 Wiki ZIP，保留 _agent_context 的 overview.md 和 domain-map.md，然后刷新索引。客户端本机的 D 盘路径不能当作容器路径；也可把知识库挂载到容器并填写容器可读路径。模型、搜索和 MCP 都从后端发起，服务器必须能访问相应地址。

项目、研究、白板编辑、AI 共创、资产导出沿用原功能。进程重启时未完成任务会被标为中断，可重试；平台不得对生成 API 或任务查询返回缓存数据。

使用量统计独立保存在 DATA_DIR/usage_analytics.db，与业务库 app.db 隔离。健康检查不会创建任一数据库；首次访问使用统计接口时才按需建库。统计后台使用独立的 X-Admin-Token（兼容 Bearer）鉴权，可与工作台 Basic 登录并存。进程退出时仅对已经存在的统计库执行 WAL 检查点。

## 验收

1. 上传部署返回成功后，检查 Pod Ready，而不是只看上传状态。
2. 访问带服务前缀的健康接口，确认 200；再测业务接口、创建项目、白板、Wiki ZIP 上传。
3. 验证业务 API 和资源地址均位于服务路径下，错误为 `{"error": ...}`，不要把 S3 文件地址当作应用入口。
4. 在设置中配置并测试实际模型与 MCP；本发行测试不使用用户私有密钥。
5. 重建 Pod 后确认 PVC 中的项目和知识库仍存在。

构建测试使用 Python 3.11.4、锁定依赖、实际解包和本地 HTTP 服务；尚未直接登录企业 cloud-deploy-app 或取得实际域名，平台 Dockerfile、PVC、镜像源访问及 Ingress 必须在内部环境最终验证。
