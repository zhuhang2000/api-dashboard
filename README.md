# Codex API Dashboard & Fail2ban 安全管理看板

这是一个轻量、现代且模块化的 API 监控与安全防御看板，主要包含两大核心功能：
1. **Codex 额度看板**：基于 CLIProxyAPI 的 Management API 查询 Codex OAuth 账号的 5h 和 Weekly 剩余额度与重置时间；
2. **Fail2ban 安全管理与 IP 分析控制台**：带有防暴力破解保护的独立管理控制台，支持实时拦截指标统计、被封禁 IP 管理，以及联动 Python 日志分析脚本呈现 IP 请求频次排行榜并支持快捷封禁。

---

## 1. 核心功能与特性

### 1.1 Codex 额度监控
- **实时额度计算**：精确计算并展示 5 小时限额（5h）与周限额（Weekly）的剩余百分比及重置时间；
- **状态推导**：按各窗口最低剩余额度自动标示可用（Ready，≥ 35%）、偏低（Low，15%–35%）、告急（Danger，< 15%）、耗尽（Exhausted，0%）或异常（Error）状态；阈值仅在后端 `codex-quota.mjs` 定义，前端直接使用返回的 `level` / `dashboardStatus`；
- **一键刷新**：支持单账号或全量并发刷新。

### 1.2 安全控制台与防暴力破解 (Login Guard)
- **弹窗鉴权 & 独立全屏展示**：主页右上角提供「控制台」入口，点击弹出居中密码验证框，解锁后无缝切换至全屏独立的控制台页面；
- **防暴力破解（Anti-Bruteforce）**：
  - 自动提取 Nginx 转发的真实客户端 IP（`X-Real-IP` / `X-Forwarded-For`）；
  - 密码输入错误时实时提醒剩余尝试次数；
  - 15 分钟内连续输错 **5 次**，系统自动联动 Fail2ban 将该客户端 IP 实施系统级临时封禁；
  - 本地回路地址（`127.0.0.1` / `::1`）受白名单保护防自锁。
- **Fail2ban 拦截管理**：
  - 实时读取 `cliproxy-401` 规则下的当前封禁 IP 数、累计拦截次数及失败尝试数；
  - 手动封禁 IP：`fail2ban-client set cliproxy-401 banip <IP>`；
  - 单 IP 解封：`fail2ban-client set cliproxy-401 unbanip <IP>`；
  - 一键解封所有规则下的 IP：`fail2ban-client unban --all`。

### 1.3 日志 IP 请求频次统计与快捷封禁
- **联动 Python 脚本**：一键调用 `/opt/services/cli-proxy/logs/count_ips.py` 扫描分析日志；
- **结构化榜单与指标**：结构化展示独立 IP 数、总请求行数、时间区间与排行榜单；
- **可视化排版**：前三名金银铜高光徽标、流量占比百分比进度条及 IPv4 / IPv6 协议标签；
- **快捷联动封禁**：自动标识已封禁 IP；对高频未封禁 IP 支持一键快捷封禁。

---

## 2. 项目目录架构

项目采用严格的全栈模块化设计，前后端逻辑解耦：

```
/opt/services/api-dashboard/
├── server.mjs                        # 后端入口：分发请求，统一输出错误
├── backend/
│   ├── config.mjs                    # 环境变量读取与校验
│   ├── http.mjs                      # 接口约定：httpError() 与 JSON 响应
│   ├── routes/
│   │   ├── api.mjs                   # 全部接口的路由表与 /api/admin 统一鉴权
│   │   └── static.mjs                # 前端静态资源托管
│   └── services/
│       ├── admin-auth.mjs            # 控制台登录、Bearer 鉴权与防暴力破解
│       ├── codex-quota.mjs           # Codex 账号与额度查询
│       ├── cpa.mjs                   # CPA 代理请求封装与 Codex 账号发现
│       ├── fail2ban.mjs              # fail2ban-client 命令封装
│       ├── ip-stats.mjs              # 日志 IP 频次统计脚本调用与结果解析
│       ├── model-test.mjs            # 真实可用模型获取与 Responses 模型测试
│       └── prompt.mjs                # 管理员模型测试提示词持久化读写
└── front/                            # 前端（Vue 3 原生 ESM，免构建）
    ├── index.html                    # 宿主页面（importmap + 样式入口）
    ├── main.js                       # 根组件与 hash 视图切换
    ├── api.js                        # 数据层：全部后端接口（分组与后端服务对应）、Bearer 注入、401 处理与认证状态单例
    ├── common/                       # 共享层：仅放被多个视图共同使用的内容
    │   ├── styles.css                # 全局样式：设计变量（颜色只在此定义）、按钮、图标、Toast 等共享组件
    │   ├── utils.js                  # 时间格式化、组件模板加载、Toast 提示
    │   └── vendor/                   # 离线 Vue 3 ESM 运行时
    ├── dashboard/                    # Codex 额度看板视图
    │   ├── dashboard.html            # 看板模板
    │   ├── dashboard.js              # DashboardView 组件（含接口数据转换）
    │   └── dashboard.css             # 看板样式（限定在 .dashboard-view 内）
    └── security-manager/             # Fail2ban 安全控制台视图
        ├── security-manager.html     # 控制台与密码弹窗模板
        ├── security-manager.js       # SecurityView 组件（含剪贴板）
        └── security-manager.css      # 控制台样式（限定在 .security-view 内）
```

---

## 3. 环境变量配置 (`.env`)

复制 `.env.example` 为 `.env` 并填写对应参数：

```bash
cp .env.example .env
```

`.env` 配置文件说明：

```ini
# 服务监听配置
PORT=3456
HOST=127.0.0.1

# CPA 代理服务地址与统一管理密钥（同时作为安全管理控制台解锁密钥）
CPA_BASE_URL=http://127.0.0.1:8317
MANAGEMENT_KEY=your-management-key

# 可选：未设置时使用以下默认值
# FAIL2BAN_JAIL=cliproxy-401
# IP_STATS_SCRIPT=/opt/services/cli-proxy/logs/count_ips.py
# IP_STATS_RESULT=/opt/services/cli-proxy/logs/result.txt
```

---

## 4. 后端 API 接口与语义错误码

### 4.1 API 接口清单

| 接口路径 | 方法 | 鉴权要求 | 说明 |
| :--- | :--- | :--- | :--- |
| `/api/quotas/refresh` | `POST` | 无 | 刷新所有 Codex 账号额度 |
| `/api/model-test/models` | `GET` | 无 | 获取指定 Codex 账号真实可用模型及思考等级 (`?accountId=...`) |
| `/api/model-test/run` | `POST` | 无 | 使用管理员保存的提示词执行真实模型测试并返回 HTML 回复 |
| `/api/admin/verify` | `POST` | 密码校验 | 验证管理员密码（输错 5 次自动触发 IP 封禁） |
| `/api/admin/prompt` | `GET` | `Bearer Token` | 读取管理员保存的模型测试提示词 |
| `/api/admin/prompt` | `POST` | `Bearer Token` | 保存模型测试提示词 (`{ "prompt": "..." }`) |
| `/api/admin/fail2ban/status` | `GET` | `Bearer Token` | 获取 Fail2ban 统计指标与封禁 IP 列表 |
| `/api/admin/fail2ban/ban` | `POST` | `Bearer Token` | 封禁指定 IP (`{ "ip": "x.x.x.x" }`)，返回最新状态 |
| `/api/admin/fail2ban/unban` | `POST` | `Bearer Token` | 解封指定 IP (`{ "ip": "x.x.x.x" }`)，返回最新状态 |
| `/api/admin/fail2ban/unban-all` | `POST` | `Bearer Token` | 一键解封所有规则下的 IP，返回最新状态 |
| `/api/admin/ip-stats/run` | `POST` | `Bearer Token` | 执行 Python 脚本分析最新 IP 请求频次 |
| `/api/admin/ip-stats/latest` | `GET` | `Bearer Token` | 获取最近一次 IP 请求频次统计结果（从未运行过时为 `null`） |

### 4.2 响应约定
- **成功**：HTTP 200，响应体直接是数据；没有数据时为 `null`（如登录成功、尚无统计结果）；
- **失败**：HTTP 4xx / 5xx，响应体固定为 `{ "error": "中文提示", "code": "错误码（可选）" }`，前端可直接展示 `error`；
- 未预期的程序异常统一返回「服务器内部错误」，详细堆栈只记录在服务日志中。

### 4.3 语义错误码 (`code`)
- `TOKEN_EXPIRED`：Token 失效或未授权，前端自动触发重新登录；
- `INVALID_PASSWORD`：密码错误，剩余尝试次数包含在 `error` 提示中；
- `IP_BANNED`：连续错误达到上限，IP 已被自动封禁。

---

## 5. 本地运行与生产部署 (Systemd)

### 5.1 运行命令

```bash
# 启动生产服务
npm start

# 启动本地模拟账户看板（自动重启）
npm run dev
```

本地预览默认地址为 `http://127.0.0.1:4174`。点击「控制台」，输入开发预览密码 `local-preview` 即可登录。

### 5.2 Systemd 配置文件 (`/etc/systemd/system/api-dashboard.service`)

```ini
[Unit]
Description=Codex API Dashboard
After=network.target

[Service]
WorkingDirectory=/opt/services/api-dashboard
ExecStart=/usr/bin/node server.mjs
Restart=always
RestartSec=3
User=root

[Install]
WantedBy=multi-user.target
```

```bash
# 重载服务并重启
systemctl daemon-reload
systemctl restart api-dashboard.service
```

---

## 6. 开发约定

### 6.1 通用
- 只有一处使用的函数和样式写在使用它的文件里；被两个及以上模块使用时，才提取到公共位置（后端 `http.mjs`，前端 `common/`）；
- 兜底只在外部数据进入系统时做一次（CPA 响应、命令输出、请求体），之后各层信任数据结构；
- 用户可见的提示一律使用中文。

### 6.2 后端
- 接口集中登记在 `routes/api.mjs` 的路由表中；`/api/admin/*`（verify 除外）统一鉴权，handler 内不再处理；
- handler 成功时直接返回数据（无数据返回 `null`），失败时 `throw httpError(状态码, 中文提示, 错误码)`；
- 服务函数名不重复模块名（`fail2ban.ban()`，而不是 `banFail2banIp()`）；与部署环境相关的路径、名称放在 `config.mjs`。

### 6.3 前端
- 数据流：接口数据 → 拿到时转换（`toXxxView`）或 computed → 模板只读取字段，不在模板里做格式化和数据转换；
- 命名：事件与操作函数用「动词 + 对象」（`banIp`、`submitLogin`），不用布尔参数切换行为；computed 显示文本用 `formatXxx`；
- 反馈：失败一律用 toast 显示 `error.message`（中文提示由 `api.js` 统一生成）；用户主动操作成功时提示，自动加载成功不提示；
- `api.js` 的分组与后端服务一一对应（`api.fail2ban.ban()` ↔ `fail2ban.ban()`）。

### 6.4 样式
- 颜色、字体、阴影只在 `common/styles.css` 的 `:root` 中定义，其他地方一律引用变量；
- 视图样式整体嵌套在视图根类下（`.dashboard-view`、`.security-view`），类名不加视图前缀；
- 按钮外观只用 `btn-*` 类（`btn-primary` / `btn-danger` / `btn-warning` / `btn-danger-hover` / `btn-sm` / `btn-icon`），位置与宽度由所在容器决定；
- 图标只写 `viewBox`，描边与尺寸由 CSS 控制；模板中不写内联 `style`（数据驱动的宽度绑定除外）；
- 样式使用原生 CSS 嵌套，浏览器需 Chrome 112 / Safari 16.5 / Firefox 117 及以上。
