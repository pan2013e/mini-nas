# Mini NAS

面向 Mac 和 OrbStack 的自托管控制台。按 Compose 项目查看容器，区分 Mac 主机与 Linux 虚拟机负载，规划 SMB 共享，也可以在浏览器中连接已有的 macOS 屏幕共享。前端资源全部本地提供。

![使用虚构示例数据的控制台](docs/dashboard.png)

*上图为演示数据。首次启动默认只绑定回环地址，所有容器只读，远程桌面关闭。*

## 本机启动

准备 Docker Compose、Node.js 24、npm 和 OpenSSL 3。项目针对 macOS + OrbStack，容器通过 `host.docker.internal` 访问宿主机。无需配置域名、Tailscale、外置盘或相册服务。

```sh
cp .env.example .env
sed -i '' "s/^MAC_UID=.*/MAC_UID=$(id -u)/" .env
./init.sh
docker compose up -d
docker compose ps
tr -d '\r\n' < secrets/access.txt | pbcopy
```

打开 [本机控制台](https://127.0.0.1:10443/)，核对初始化时打印的证书指纹，再粘贴管理口令。自签名证书有效期一年。登录会话保存在内存中，刷新页面需要重新登录。

如果使用 LAN，在首次运行初始化脚本前将 `.env` 中的 `LAN_IP` 和 `CONSOLE_HOSTS` 改成保留的内网 IP 及对应的主机名和端口。脚本不会替换已有证书或口令。证书里的地址需要与访问地址匹配。不要将控制台映射到公网。

## 配置

| 文件 | 用途 |
|---|---|
| `.env` | LAN 绑定地址、用户 ID、允许的 HTTPS Host、可选 Tailnet IP、缓存统计目录 |
| `local/console.json` | 机器显示名、服务入口、图标、时区、缓存预算、桌面开关和容器操作规则 |
| `data/shares.json` | 首次保存时创建的 SMB 策略草案，含只读与读写名单、模式、预算和小时 |
| `stats/host.json` | 可选的 macOS 资源快照。超过 95 秒后界面显示暂无近期采样 |
| `secrets/` | 登录口令和 TLS 文件，限本地用户读取 |

以上路径均被 Git 忽略。示例见 [.env.example](.env.example) 和 [console.example.json](console.example.json)。修改配置后用 `docker compose up -d --force-recreate` 同时更新 Web 和 broker。重建会断开现有会话。

### 容器保护

未授权的容器只显示状态。Web 进程只能通过 Unix socket 请求列表、启动、停止或重启。无网络的 broker 在每次操作前重新从 Docker 查询元数据，核对容器名、项目、服务和完整镜像名，再按容器 ID 操作。镜像标签等字段发生变化后需要重新审核规则。

在 `local/console.json` 中按需填写以下字段。示例只允许一个后台任务容器。

```json
{
  "protectedProjects": ["gateway", "dns"],
  "allow": [
    {
      "name": "jobs-worker-1",
      "project": "jobs",
      "service": "worker",
      "image": "example/worker:1.0"
    }
  ],
  "icons": { "jobs-worker-1": ["Worker", "cpu", "#3671ab"] },
  "shortcuts": [
    { "name": "Gallery", "icon": "folder", "port": 8080, "healthPath": "/health" }
  ]
}
```

保护优先。控制台项目、带 `mini-nas.protected=true` 标签的容器、受保护项目以及缺少 Compose 标签的容器都不能被控制。建议将反向代理、DNS 和其他访问依赖加入保护列表。规则不能在网页中修改。

broker 挂载 Docker socket，具有高权限。只读挂载本身无法限制 Docker API 写操作。请保护主机、代码和配置。此保护仅适用于控制台的 Docker 操作。已获得 macOS 或独立 Docker 管理权限的用户仍然拥有原来的权限。

### 服务和主机

- `shortcuts` 只探测宿主机上的指定端口。填写 `healthPath` 会做一次 HTTP GET，按 2xx 判断健康，禁止跳转。未填写时仅检查 TCP。请只配置无副作用的检查路径。
- `desktop` 打开后，网关只连接宿主机 5900 端口。使用已有的 macOS 屏幕共享账号认证。网关使用临时、一次性的 WebSocket 票据。网关设置不会修改系统屏幕共享。
- 主机采样可选。安装 [macmon](https://github.com/vladkens/macmon) 和 Python 3，在 macOS 上运行 `python3 host/sample.py`。可接入已有的调度器，每 30 秒运行一次。支持 PATH、`MACMON` 环境变量或本地 `bin/macmon`。脚本只输出选定的硬件指标，不监听端口。虚拟机统计来自容器所在的 Linux 内核。
- 使用反向代理时，将域名加入 `CONSOLE_HOSTS`，例如 `127.0.0.1:10443,console.example.com`。不要带协议或路径。转发到回环 HTTPS 端口 19091，信任本机签发的证书并使用对应的证书名称，保留原始 Host、Origin 和 WebSocket 升级。默认 443 端口不写在 Host 中。
- `cacheGiB` 控制所有策略的预算总和，`cacheName` 和 `timeZone` 控制界面显示。可给 `CACHE_STATS` 设置位于独立缓存卷上的空目录。控制台只读取容量，容量与配置不匹配时不显示该卷。项目不会执行分区、设定磁盘配额或迁移数据。

### SMB 功能边界

可按共享分别规划直写、SSD 常驻或定时转存，检查权限名单和预算冲突，预览 Samba 配置。保存只更新 JSON。实际 Samba 服务、用户、文件系统权限、缓存转存及合并目录需要另行部署。

## 验证与依赖

运行 `node --test test/*.test.mjs` 检查操作策略、分组、共享校验和缓存预算。运行 `docker compose --env-file .env.example config -q` 检查示例配置。

浏览器客户端使用 [noVNC](https://github.com/novnc/noVNC) 和 [ws](https://github.com/websockets/ws)。内联图标来自 [Lucide](https://lucide.dev/) 与 [Simple Icons](https://simpleicons.org/)，许可说明见 HTML 源文件。品牌名称和图标归各自所有者。
