# 网络看板服务器模式：配置、部署与接口说明

本文档对应仓库中的参考实现 `server/server.js`，以及客户端「设置选项 → 自建服务器」里的服务器模式配置。

服务器模式的职责很明确：

- 服务器独立于客户端运行，按来源周期持续采集 RSS / Atom 来源；
- 每次成功拉取生成一个不可变快照，按来源维护 `seq` 和 `history_id`；
- 服务器持久化快照历史，参考服务器默认保留 720 小时（一个月）；
- 客户端按 `seq` 游标分页补齐历史，而不是只取最新一批；
- 看板、趋势、事件聚簇和大模型分析仍由客户端本地计算，服务器只提供来源和原始快照。

> **快照协议没有旧版本兼容**
>
> 当前 v1 快照协议就是客户端支持的唯一快照同步协议。客户端进入服务器模式时会检查 `meta.capabilities` 中的 `snapshot-history`，并要求来源列表包含 `history_id`、`oldest_seq`、`latest_seq`。缺少这些字段的服务端会被直接判为不匹配，客户端不会降级成“只取最新快照”。客户端和服务器需要同步更新。
>
> **服务器不提供图表或分析接口**
>
> `/api/v1` 只提供来源和快照历史。客户端不会请求 `/api/trend`、`/api/events`、`/api/event` 等旧版分析接口，看板、趋势、事件聚簇、词频和词云全部在客户端用快照数据本地计算。

客户端会先拉取最新 12 小时的快照并立即显示，然后从新到旧按 12 小时分段补齐剩余历史；每拉取一段就写入并刷新界面。整数序号协议的服务器会校验 `seq` 连续递增；发现序号缺口时会把 `historyGap` 标为 `true`，来源列表会提示“快照历史不完整”。服务器应持续运行，`RETENTION_HOURS` 需要覆盖客户端要展示的时间区间。

## 1. 运行要求

### 1.1 软件环境

- Node.js **18 或更高版本**（参考服务器使用内置 `fetch` 和 `http`，没有 npm 依赖；`server.js` 只依赖本仓库的 `lib/rss.js`）。
- 支持 TOML 配置的当前版本 `frps` / `frpc`（如果使用 frp 连接方式）。应用不内置 frpc。
- 操作系统不限；Linux、macOS、Windows 均可运行参考服务器。

### 1.2 一个月连续运行要求

- 服务器进程必须 **7×24 常驻**，且不受客户端是否打开、是否切到本地模式影响。
- 每次成功采集产生一个快照；采集失败不产生快照，也不占用 `seq`。
- 保留窗口默认 720 小时（一个月）；对应环境变量为 `RETENTION_HOURS`，最小值为 24。
- 服务器应使用 systemd、NSSM、pm2 或其他进程管理器自动拉起，并在系统重启后自启。
- 系统时间请开启 NTP 同步。快照顺序由 `seq` 保证，但 `snapshot_at`、`published_at` 应使用准确时间。
- 客户端离线超过服务器保留窗口时，超出部分无法恢复；同步结果会通过 `gap: true` 暴露。
- 看板趋势默认按 24 小时展示，事件页最大窗口为 720 小时；默认保留一个月即可覆盖这些窗口。

### 1.3 磁盘与网络

- `snapshots.json` 会保存所有来源在保留窗口内的完整快照。实际大小取决于来源数量、拉取间隔、每个快照的条目数（参考实现每个快照最多 500 条）。
- 例如：每个来源 30 分钟拉一次、平均 100 条/快照，约 48 个快照/来源/天；拉取间隔越短、来源越多，文件越大。请为历史文件留出足够磁盘空间。
- 服务器机器需要能访问 `sources.json` 中配置的 RSS / Atom 地址。
- 对公网提供直连时，不要直接暴露 Node 的 HTTP 端口；使用 HTTPS 反向代理（见第 8 节）。
- 使用 frp 时，服务器机器需要能连接 frps，并由 Linux/Windows 防火墙放行 frps 的端口（只在真正需要处放行）。

## 2. 目录与文件

在 `network-dashboard/server/` 下：

| 文件 | 说明 |
|---|---|
| `server.js` | 参考服务器实现，也是当前协议的完整示例代码 |
| `sources.example.json` | RSS / Atom 数据源配置示例；首次启动复制为 `sources.json` |
| `sources.json` | 实际数据源配置（用户填写） |
| `snapshots.json` | 快照历史，按来源保存 `history_id`、`last_seq`、`snapshots[]` |
| `status.json` | 每个来源最近一次拉取状态，用于来源状态展示 |

旧的 `items.json` 和 `/api/summary` 已不再使用；当前协议没有服务端汇总分析接口。

## 3. 环境变量

| 变量 | 默认值 | 要求 |
|---|---|---|
| `PORT` | `8787` | 监听端口 |
| `HOST` | `127.0.0.1` | 建议保持本机回环，由反向代理或 frpc 对外提供 |
| `TOKEN` | 空 | API 访问令牌。公网部署必须设置强随机令牌；设置了 `TOKEN` 后所有 `/api/v1/*` 都需要 `Authorization: Bearer <TOKEN>` |
| `RETENTION_HOURS` | `720` | 快照历史保留小时数，**最小 24**；默认一个月 |
| `REFRESH_MINUTES` | `30` | 来源未设置 `intervalMinutes` 时的默认拉取间隔 |
| `SOURCES_FILE` | `server/sources.json` | 数据源配置文件路径 |
| `STATUS_FILE` | `server/status.json` | 来源状态文件路径 |
| `SNAPSHOTS_FILE` | `server/snapshots.json` | 快照历史文件路径 |
| `SERVER_NAME` | `network-dashboard 参考服务器` | 出现在 `meta.server.name` 中的服务器名称 |

参考服务器中每个快照最多保存 500 条条目（`MAX_ITEMS_PER_SNAPSHOT = 500`）。

## 4. `sources.json` 配置

公开配置只使用 RSS / Atom 来源。以下使用占位地址演示字段，部署时替换成自己的订阅地址：

```json
{
  "refreshMinutes": 30,
  "sources": [
    {
      "id": "example-feed",
      "name": "示例来源",
      "url": "https://feed.example.com/rss.xml",
      "enabled": true,
      "intervalMinutes": 10
    }
  ]
}
```

通用字段：

- `id`：来源的稳定标识，只能包含适合 URL 的字符；**同一个来源不要改 `id`**，否则历史和事件键都会断开。未填写时由 URL 的 SHA-1 前 12 位生成。
- `name`：展示名称。
- `enabled`：缺省为 `true`。`false` 的来源不会采集，但 `/api/v1/sources` 仍会列出，历史仍可查询。
- `intervalMinutes`：该来源的采集间隔，最小 5 分钟；未填写时使用 `refreshMinutes`。
- `refreshMinutes`：全局默认采集间隔。
- 不要配置重复的 `id`，否则多个来源会写入同一个历史记录。

### 4.1 RSS 来源

- `url`：RSS 2.0 / Atom 地址，也可以通过 HTTP/HTTPS 访问。
- 参考实现使用 `lib/rss.js` 解析 feed；单个来源失败不会影响其他来源。
- RSS 条目通常没有真实热度；客户端的来源榜单会按条目发布时间/拉取顺序展示，并使用本地指数。

> **其他数据获取方式**
>
> 除 RSS / Atom 订阅外，服务器也可以接入符合当前条目结构和快照格式的其他数据获取方式；此类接入由部署者自行实现，本文不提供接入脚本或配置方式。请务必确保数据来源合法、已取得必要授权，并遵守目标网站条款和适用法律；由此产生的一切后果由用户自行承担。
>
> 目前参考实现随仓库提供的公开配置、示例和客户端界面只包含 RSS / Atom 订阅。服务器模式的数据源由服务器运营者自行配置并负责，客户端只读取服务器返回的快照数据。

## 5. 快照历史文件

`snapshots.json` 由服务器生成，不要手工修改；如需重置历史，删除该文件后服务器会生成新的 `history_id`，客户端看到后会丢弃旧服务器数据并重新开始。

结构示意：

```json
{
  "histories": {
    "example-feed": {
      "history_id": "稳定的历史标识",
      "last_seq": 288,
      "snapshots": [
        {
          "seq": 1,
          "snapshot_at": "2026-12-26T00:00:00.000Z",
          "items": [
            {
              "id": "稳定的条目标识",
              "title": "标题",
              "url": "https://example.com/1",
              "published_at": "2026-12-25T23:50:00.000Z",
              "rank": 1,
              "heat": 123456,
              "summary": "摘要"
            }
          ]
        }
      ]
    }
  }
}
```

规则：

- 每个来源的 `seq` 从 1 开始递增，成功拉取才占用下一个序号；服务重启后继续沿用。
- `snapshot_at` 是该批次的服务器采集时间；服务器保证同来源内单调前进。
- 每个快照是一整批条目，不是增量。
- `history_id` 在该来源历史被清空/重建时变化。
- 服务器按 `RETENTION_HOURS` 清理旧快照，但至少保留最新一个快照。
- 参考服务器会保留快照历史，不需要客户端在线触发采集。
- 快照里的每个条目包含 `id`、`title`、`url`、`published_at`、`rank`、`heat`、`summary`；RSS 来源没有真实热度时 `heat` 为 `null`。

## 6. 启动参考服务器

### Linux / macOS

```bash
cd network-dashboard/server
cp sources.example.json sources.json
TOKEN='请换成一个强随机令牌' HOST=127.0.0.1 PORT=8787 RETENTION_HOURS=720 node server.js
```

### Windows PowerShell

```powershell
cd network-dashboard\server
Copy-Item sources.example.json sources.json
$env:TOKEN = '请换成一个强随机令牌'
$env:HOST = '127.0.0.1'
$env:PORT = '8787'
$env:RETENTION_HOURS = '720'
node server.js
```

服务器启动后先检查：

```bash
curl -s http://127.0.0.1:8787/api/health

curl -s \
  -H "Authorization: Bearer 你的令牌" \
  http://127.0.0.1:8787/api/v1/meta
```

## 7. API 约定

### 7.1 基本约定

- 协议路径为 `/api/v1`，本次统一协议只维护当前版本；**不做旧版本兼容**。
- 请求使用 `GET`，响应为 UTF-8 JSON。
- 客户端建议携带：

```http
Accept: application/json
Authorization: Bearer <TOKEN>
X-Client-Protocol: 1
```

- 参考服务器设置了 `TOKEN` 时，所有 `/api/v1/*` 接口都校验 Bearer；`/api/health` 不校验。
- 如果客户端带有 `X-Client-Protocol` 且值不是 `1`，服务器返回 `426`。
- 响应统一顶层带 `ok`；错误使用：

```json
{
  "ok": false,
  "error": {
    "code": "unauthorized",
    "message": "令牌无效"
  }
}
```

### 7.2 `GET /api/v1/meta`

用途：客户端握手和识别服务器能力。

```json
{
  "ok": true,
  "protocol": 1,
  "server": {
    "name": "我的热榜服务器",
    "version": "1.0.0",
    "time": "2026-12-26T04:00:00.000Z"
  },
  "capabilities": ["sources", "snapshots", "snapshot-history", "snapshot-window"],
  "retention_hours": 720
}
```

当前客户端要求：

- `protocol === 1`；
- `capabilities` 包含 `snapshot-history`；
- `snapshot-window` 为可选能力：支持时客户端会按 `since` / `until` 做 12 小时分段渐进同步；不支持时仍可使用 `after_seq` 完整拉取。

缺少 `snapshot-history` 会被客户端判定为不匹配，而不是退化为“只取最新快照”。

### 7.3 `GET /api/v1/sources`

```json
{
  "ok": true,
  "sources": [
    {
      "id": "example-feed",
      "name": "示例来源",
      "type": "rss",
      "enabled": true,
      "interval_minutes": 10,
      "history_id": "稳定的历史标识",
      "oldest_seq": 1,
      "latest_seq": 288,
      "latest_snapshot_at": "2026-12-26T03:45:00.000Z",
      "status": "ok",
      "last_error": ""
    }
  ]
}
```

- `history_id`、`oldest_seq`、`latest_seq` 是当前协议必需字段。
- `status` 可为 `ok`、`error`、`idle` 或服务端自定义状态；参考服务器使用前三种。
- `oldest_seq` 为当前仍保留的最早快照序号；没有历史时为 `0`。
- `latest_seq` 为该来源的最新序号；没有历史时为 `0`。
- `latest_snapshot_at` 为最新保留快照的采集时间。
- 上游 URL 不通过 API 暴露。

### 7.4 `GET /api/v1/sources/{id}/snapshots`

查询参数：

| 参数 | 默认 | 范围 | 含义 |
|---|---|---|---|
| `after_seq` | `0` | 非负整数 | 只返回 `seq > after_seq` 的快照 |
| `limit` | `100` | 1–200 | 单次最多返回的快照批次数 |
| `item_limit` | `500` | 1–500 | 每个快照最多返回的条目数（按原顺序截取） |
| `since` | 空 | ISO 时间 | 可选；只返回 `snapshot_at >= since` 的快照 |
| `until` | 空 | ISO 时间 | 可选；只返回 `snapshot_at <= until` 的快照 |

`since` / `until` 是 `snapshot-window` 能力的一部分。客户端用它们按 12 小时分段拉取历史；不支持时间窗口的旧服务端会得到客户端兼容路径或回退到完整拉取。支持该能力的服务器会在 `meta.capabilities` 中返回 `snapshot-window`。

例如请求 `after_seq=287`、`limit=50` 时，响应示例：

```json
{
  "ok": true,
  "source": { "id": "example-feed", "name": "示例来源" },
  "history_id": "稳定的历史标识",
  "oldest_seq": 1,
  "latest_seq": 288,
  "snapshots": [
    {
      "seq": 288,
      "snapshot_at": "2026-12-26T03:45:00.000Z",
      "items": [
        {
          "id": "条目稳定标识",
          "title": "标题",
          "url": "https://example.com/news/1",
          "published_at": "2026-12-26T03:30:00.000Z",
          "rank": 1,
          "heat": 123456,
          "summary": "可选摘要"
        }
      ]
    }
  ],
  "next_after_seq": 288,
  "has_more": false,
  "gap": false
}
```

语义：

- 服务器按 `seq` 升序返回快照。
- `has_more` 为 `true` 时，客户端用返回的最后一页 `seq`（即 `next_after_seq`）作为下一页的 `after_seq` 继续请求。
- `snapshots[].items[]` 可包含 `id`、`title`、`url`、`published_at`、`rank`、`heat`、`summary`；`heat` 在 RSS 来源中可能为 `null`。
- `gap: true` 表示客户端请求的 `after_seq` 之后、服务器当前 `oldest_seq` 之前的一部分快照已经被保留窗口清理；客户端只能拿到仍保留的部分，并且应知道历史有缺口。
- 对一个刚连接且没有本地历史的客户端，`after_seq` 从 `0` 开始；服务器可以从当前 `oldest_seq` 开始返回可用历史，此时 `gap` 可以为 `false`。
- `history_id` 变化表示服务端历史已重建，客户端必须丢弃本地该来源的服务器数据、从 `oldest_seq - 1` 重新拉取。
- 客户端必须保存每个来源的 `history_id` 和 `last_seq`；后续请求只带 `after_seq = last_seq`。
- 客户端会先获取最新 12 小时的快照并立即显示，然后从新到旧按 12 小时分段补齐剩余历史；每拉取一段就写入并刷新界面。整数序号协议的服务器会检查 `seq` 是否连续，缺号时把 `historyGap` 设为 `true`，不会把缺失批次当成空快照。

### 7.5 `GET /api/v1/sources/{id}/snapshot`（最新一批快捷接口）

这是当前协议附带的快捷入口，返回最新一批，不承担连续性保证：

```json
{
  "ok": true,
  "source": { "id": "example-feed", "name": "示例来源" },
  "history_id": "稳定的历史标识",
  "seq": 288,
  "snapshot_at": "2026-12-26T03:45:00.000Z",
  "items": []
}
```

客户端的连续性补拉只使用 `/snapshots`，不依赖这个快捷接口。

### 7.6 错误状态

| HTTP | `code` | 含义 |
|---|---|---|
| 400 | `bad_request` | 查询参数或来源标识不正确 |
| 401 | `unauthorized` | 未提供令牌或令牌错误 |
| 404 | `not_found` | 来源/路径不存在 |
| 404 | `snapshot_not_found` | 快捷接口请求的来源还没有快照 |
| 405 | `method_not_allowed` | 使用了非 GET 方法 |
| 426 | `unsupported_protocol` | `X-Client-Protocol` 不是 1 |
| 429 | `rate_limited` | 代理或服务器限流 |
| 5xx | `server_error` | 服务器内部错误 |

## 8. 直连 HTTPS 部署

客户端直连地址除本机回环地址外必须是 `https://`。建议服务器监听回环地址，由反向代理提供 HTTPS。

### 8.1 Nginx 示例

```nginx
server {
    listen 443 ssl http2;
    server_name dashboard.example.com;

    ssl_certificate     /etc/ssl/certs/dashboard.example.com.crt;
    ssl_certificate_key /etc/ssl/private/dashboard.example.com.key;

    location / {
        proxy_pass http://127.0.0.1:8787;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header Authorization $http_authorization;
        proxy_set_header X-Client-Protocol $http_x_client_protocol;
    }
}
```

### 8.2 Caddy 示例

```caddyfile
dashboard.example.com {
    reverse_proxy 127.0.0.1:8787
}
```

### 8.3 客户端直连配置

| 客户端字段 | 填写 |
|---|---|
| 连接方式 | 直连 HTTPS |
| 服务器地址 | `https://dashboard.example.com` |
| 访问令牌 | 服务器环境变量 `TOKEN` 的值 |

安全要求：

- 只对外开放 443（以及实际需要的管理端口），不要直接暴露 8787；
- 服务器 `HOST` 保持 `127.0.0.1`；
- 使用强随机 `TOKEN`，可以按需在反向代理增加限流；
- 让 Caddy/Nginx 负责证书续期和系统时间同步。

## 9. frp STCP 部署

frp 连接方式下，客户端是 **STCP visitor**，服务器侧 frpc 是 **STCP proxy**。整条链路上有三个不同的秘密，不能混淆：

1. **API 访问令牌**：客户端 → 节点 HTTP API 的 `Authorization: Bearer`，对应服务器环境变量 `TOKEN`。
2. **frp 认证令牌**：frps ↔ frpc 的 `auth.token`。
3. **STCP secret**：服务器侧 frpc proxy ↔ 客户端 visitor 的 `secretKey`。

另外需要一致的是 STCP 服务名（例如 `netana`）：服务器侧 frpc 的 proxy `name` 和客户端设置里的「服务名」必须相同。

### 9.1 服务器侧 frps

```toml
# frps.toml
bindPort = 7000
auth.method = "token"
auth.token = "替换成 frp 认证令牌"
transport.tls.force = true
```

### 9.2 服务器侧 frpc

```toml
# 服务器机器上的 frpc.toml
serverAddr = "frps.example.com"
serverPort = 7000
auth.method = "token"
auth.token = "替换成 frp 认证令牌"
transport.tls.enable = true

[[proxies]]
name = "netana"
type = "stcp"
localIP = "127.0.0.1"
localPort = 8787
secretKey = "替换成 STCP secret"
```

服务器侧 frpc 必须随着 frps 一起保持运行，并把本机 8787 的 API 暴露成 STCP proxy。

### 9.3 客户端 frp 配置

| 客户端字段 | 填写 |
|---|---|
| 连接方式 | frp STCP |
| 访问令牌 | API 的 `TOKEN` |
| frp 服务器 | `frps.example.com:7000` |
| frp 认证令牌 | frps 的 `auth.token` |
| STCP secret | frpc proxy 的 `secretKey` |
| 服务名 | `netana`（与 proxy `name` 相同） |
| CA 证书文件 | 可选；选择或填写证书文件路径后校验 frps 证书，不填则仅启用 TLS 加密 |
| frpc 路径 | 客户端 frpc 程序路径；也可以加入系统 PATH 后留空 |

应用**不内置 frpc**。客户端 frpc 只在本机绑定一个随机回环端口作为 visitor，不会对公网打开端口。

安全要求：

- 公网只需放行 frps 的 `bindPort`（示例 7000）以及客户端实际需要的网络；
- 不要暴露服务器 8787；
- 三个令牌/secret 都要使用不同且足够长的随机值；
- frps 必须启用 TLS；客户端此协议固定使用 TLS；
- frp 仅提供传输通道，不会替代 API 的 Bearer 令牌；
- frps / frpc 请使用支持 TOML 配置的当前版本。

## 10. 7×24 运行

### 10.1 Linux systemd

`/etc/systemd/system/network-dashboard-server.service`：

```ini
[Unit]
Description=Network Dashboard data server
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=dashboard
WorkingDirectory=/opt/network-dashboard/server
EnvironmentFile=/etc/network-dashboard.env
ExecStart=/usr/bin/node server.js
Restart=always
RestartSec=5

[Install]
WantedBy=multi-user.target
```

`/etc/network-dashboard.env`：

```dotenv
PORT=8787
HOST=127.0.0.1
TOKEN=替换成强随机令牌
RETENTION_HOURS=720
REFRESH_MINUTES=30
```

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now network-dashboard-server.service
sudo journalctl -u network-dashboard-server -f
```

服务器侧 frpc 同样需要一个常驻的 systemd 服务（可使用对应 frpc 的 service 或自行托管）。只启动桌面客户端不会启动服务器端采集。


### 10.2 Windows NSSM

以管理员身份运行（路径按实际修改）：

```powershell
nssm install NetworkDashboardServer "C:\Program Files\nodejs\node.exe" "C:\network-dashboard\server\server.js"
nssm set NetworkDashboardServer AppDirectory "C:\network-dashboard\server"
nssm set NetworkDashboardServer AppEnvironmentExtra PORT=8787 HOST=127.0.0.1 TOKEN=替换成强随机令牌 RETENTION_HOURS=720
nssm start NetworkDashboardServer
```

Windows 上也可以使用任务计划程序（“系统启动时”触发、失败后重启）或 pm2 等进程管理器。关键点是：服务器进程独立于桌面客户端，开机自启，异常退出后能自动拉起。

## 11. 示例代码

### 11.1 curl 调用

```bash
BASE="https://dashboard.example.com"
TOKEN="你的 API 令牌"

curl -s -H "Authorization: Bearer $TOKEN" "$BASE/api/v1/meta"

curl -s -H "Authorization: Bearer $TOKEN" "$BASE/api/v1/sources"

curl -s -H "Authorization: Bearer $TOKEN" \
  "$BASE/api/v1/sources/example-feed/snapshots?after_seq=0&limit=50&item_limit=300"
```

### 11.2 客户端补拉示例（Node.js 18+）

```js
const base = 'https://dashboard.example.com';
const token = process.env.DASHBOARD_TOKEN || '';
const headers = {
  Accept: 'application/json',
  Authorization: `Bearer ${token}`,
  'X-Client-Protocol': '1',
};

async function getJson(pathname) {
  const response = await fetch(base + pathname, { headers });
  const body = await response.json();
  if (!response.ok || !body.ok) {
    throw new Error((body.error && body.error.message) || `HTTP ${response.status}`);
  }
  return body;
}

const meta = await getJson('/api/v1/meta');
if (meta.protocol !== 1 || !meta.capabilities.includes('snapshot-history')) {
  throw new Error('服务器协议不匹配，请更新服务端');
}

const { sources } = await getJson('/api/v1/sources');
for (const source of sources.filter((item) => item.enabled !== false)) {
  // 实际产品中应从本地状态读取 history_id / last_seq；
  // 如果 history_id 变化，先清空本地该来源的历史。
  let afterSeq = 0;
  for (;;) {
    const page = await getJson(
      `/api/v1/sources/${encodeURIComponent(source.id)}/snapshots`
      + `?after_seq=${afterSeq}&limit=50&item_limit=300`
    );
    for (const snapshot of page.snapshots) {
      // snapshot.seq 单调递增；快照是一整批完整数据。
      console.log(source.id, snapshot.seq, snapshot.snapshot_at, snapshot.items.length);
    }
    if (page.gap) console.warn(source.id, '存在历史缺口');
    if (!page.has_more) break;
    afterSeq = page.next_after_seq;
  }
}
```

完整参考实现就是 `server/server.js`；客户端主进程中的对应补拉和合并逻辑位于 `main.js` 的 `fetchOneRemoteSource` / `mergeRemoteSnapshots`。

## 12. 排错

- **客户端提示“服务器接口不匹配”**：检查服务器是否已更新到当前实现，`/api/v1/meta` 是否包含 `snapshot-history`，`/api/v1/sources` 每个来源是否包含 `history_id`、`oldest_seq`、`latest_seq`。旧版本不做兼容。
- **401**：客户端填写的访问令牌和服务器 `TOKEN` 不一致。
- **400**：检查 `after_seq`、`limit`、`item_limit` 是否为范围内整数。
- **404**：来源 id 不存在，或快捷接口请求的来源还没有快照。
- **426**：`X-Client-Protocol` 不是 1。
- **历史不连续 / `gap: true`**：客户端离线超过服务器保留窗口，或服务端历史被清空；提高 `RETENTION_HOURS`，并保持服务器常驻。
- **客户端重启后只看到最新数据**：确认服务器没有关闭、`snapshots.json` 没有被清空，以及服务器端确实返回了多条历史快照。
- **frp 失败**：确认客户端 frpc 路径正确、frps 监听可达、frp 认证令牌一致、STCP secret 一致、proxy `name` 与服务名一致、frps TLS 已启用；使用私有 CA 时选择正确的 CA 证书文件。
- **来源状态是 `error`**：RSS 来源检查 URL 是否可访问、返回内容是否为可用条目；具体错误会写入来源状态并在服务器日志中显示。
- **磁盘增长**：`snapshots.json` 保存保留窗口内的完整历史；缩短来源间隔会增加快照数量。确认 `RETENTION_HOURS` 和磁盘容量，备份时同时备份 `sources.json` 与 `snapshots.json`。
- **旧 `/api/summary` 404**：这是预期行为；当前协议不再提供服务端统计接口。

## 13. 安全清单

- 公网部署必须通过 HTTPS 反向代理和强 `TOKEN`；
- 不要直接暴露 8787 或 frps 之外的无关端口；
- `TOKEN`、frp 认证令牌、STCP secret 使用不同随机值并定期轮换；
- 服务器以低权限用户运行，限制配置文件和 `snapshots.json` 的写权限；
- 服务器机器和 frps 的证书、系统补丁、NTP、磁盘监控要保持正常；
- 反向代理上可增加请求限流和访问日志；
- 客户端不会执行服务器返回的 HTML，只接受 `http` / `https` 链接；
- 服务器 API 是只读的，没有写操作、没有管理员接口、没有服务端 LLM。

---

项目总览：[README.md](README.md) · 隐私政策：[PRIVACY.md](PRIVACY.md) · 许可证：[LICENSE](LICENSE)

