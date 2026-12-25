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
docker compose up -d --build
docker compose ps
tr -d '\r\n' < secrets/access.txt | pbcopy
```

打开 [本机控制台](https://127.0.0.1:10443/)，核对初始化时打印的证书指纹，再使用管理账号 `root` 和初始口令登录。首次登录后建议在「用户」中修改密码。自签名证书有效期一年。登录会话保存在内存中，刷新页面需要重新登录。

如果使用 LAN，在首次运行初始化脚本前将 `.env` 中的 `LAN_IP` 和 `CONSOLE_HOSTS` 改成保留的内网 IP 及对应的主机名和端口。脚本不会替换已有证书或口令。证书里的地址需要与访问地址匹配。不要将控制台映射到公网。

## 前后端分工

| 组件 | 负责的工作 | 权限边界 |
|---|---|---|
| web | Nginx 提供静态前端、HTTPS 和代理 | 无管理密码库、Docker 套接字或存储盘 |
| api | root 认证、设置、会话与桌面网关 | 通过 Unix socket 与后台组件通信 |
| broker | Docker 查询与有限启停操作 | 唯一挂载 Docker socket 的容器，没有 TCP 网络 |
| accounts | 调用 Samba 原生工具维护账号，运行 `testparm` | 无网络、无宿主机用户修改权限、无共享盘挂载 |

额外基础设施可在本机 `compose.override.yaml` 定义，在 `.env` 设置 `COMPOSE_PROJECT_NAME` 统一分组。加入该项目的基础设施应使用 `mini-nas.protected: "true"` 标签，并在部署配置中将项目加入保护列表。整组停止会停掉组内所有容器。更新单个服务可使用 `docker compose up -d --no-deps --force-recreate web`。

## 网页设置

- **用户** 允许唯一管理员 root 修改自身密码、创建 SMB 账号、设置显示名、重置密码以及禁用或重新启用账号。root 属于管理中心，无法加入共享。SMB 账号不会获得管理会话或 macOS 登录权限。
- **设置** 可修改名称、时区、刷新间隔、会话期限、桌面开关、缓存显示名和预算、服务探测、容器展示与只读限制。部署权限为硬上限。调整会话时长仅影响后续登录，关闭远程桌面会断开现有网页桌面。
- **网络与部署** 支持导出环境文件草案。绑定地址、证书、宿主机目录和 broker 授权由本机部署控制，避免网页误操作中断连接。

## 配置

| 文件 | 用途 |
|---|---|
| `.env` | LAN 绑定地址、用户 ID、允许的 HTTPS Host、可选 Tailnet IP、缓存统计目录 |
| `local/console.json` | 机器显示名、服务入口、图标、时区、缓存预算、桌面开关和容器操作规则 |
| `data/settings.json` | 网页保存的个性化设置，首次保存后创建 |
| `data/root.json` | root 密码的随机盐和 scrypt 校验值，修改密码后撤销现有会话 |
| Compose 的 `samba` 具名卷 | TDB、机器身份和稳定 UID 映射，包含敏感凭据 |
| `data/shares.json` | 首次保存时创建的 SMB 策略草案，含只读与读写名单、模式、预算和小时 |
| `stats/host.json` | 可选的 macOS 资源快照。超过 95 秒后界面显示暂无近期采样 |
| `secrets/` | 登录口令和 TLS 文件，限本地用户读取 |

以上路径均被 Git 忽略。示例见 [.env.example](.env.example) 和 [console.example.json](console.example.json)。网页保存的配置即时生效。修改部署上限时可使用 `docker compose up -d --force-recreate broker api web` 更新控制组件。重建 API 会断开现有会话。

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

保护优先。控制台项目、带 `mini-nas.protected=true` 标签的容器、受保护项目以及缺少 Compose 标签的容器都不能被控制。建议将反向代理、DNS 和其他访问依赖加入保护列表。网页只能进一步限制操作权限。

broker 挂载 Docker socket，具有高权限。只读挂载本身无法限制 Docker API 写操作。请保护主机、代码和配置。此保护仅适用于控制台的 Docker 操作。已获得 macOS 或独立 Docker 管理权限的用户仍然拥有原来的权限。

### 服务和主机

- `shortcuts` 只探测宿主机上的指定端口。填写 `healthPath` 会做一次 HTTP GET，按 2xx 判断健康，禁止跳转。未填写时仅检查 TCP。请只配置无副作用的检查路径。
- `desktop` 打开后，网关只连接宿主机 5900 端口。使用已有的 macOS 屏幕共享账号认证。网关使用临时、一次性的 WebSocket 票据。网关设置不会修改系统屏幕共享。
- 主机采样可选。安装 [macmon](https://github.com/vladkens/macmon) 和 Python 3，在 macOS 上运行 `python3 host/sample.py`。可接入已有的调度器，每 30 秒运行一次。支持 PATH、`MACMON` 环境变量或本地 `bin/macmon`。脚本只输出选定的硬件指标，不监听端口。虚拟机统计来自容器所在的 Linux 内核。
- 使用反向代理时，将域名加入 `CONSOLE_HOSTS`，例如 `127.0.0.1:10443,console.example.com`。不要带协议或路径。转发到回环 HTTPS 端口 19091，信任本机签发的证书并使用对应的证书名称，保留原始 Host、Origin 和 WebSocket 升级。默认 443 端口不写在 Host 中。
- `cacheGiB` 控制所有策略的预算总和，`cacheName` 和 `timeZone` 控制界面显示。可给 `CACHE_STATS` 设置位于独立缓存卷上的空目录。控制台只读取容量，容量与配置不匹配时不显示该卷。项目不会执行分区、设定磁盘配额或迁移数据。

### 浏览器桌面

默认「自动调节」会按浏览器测到的 HTTP 往返时间和协议数据速率选择质量参数。工具栏显示每秒接收完成的画面更新数、最近的矩形编码和解压后的 RFB 数据速率。更新数不等于视频帧率，静止时为零属于正常现象。服务端可能忽略画质提示。

浏览器把已到达的 RAW 扫描行合并绘制，用 Blob URL 减少图像转码，并在非连续更新模式下最多提前发出一次增量请求。传输层对较大的重复数据块尝试压缩。遇到兼容性问题时选择「兼容模式」并重新连接，可禁用预取与 WebSocket 压缩。适配器依赖固定版本的 noVNC 内部接口，升级客户端前应回归测试分块、颜色、输入和连续更新。

ZRLE 使用同一条压缩流，按矩形批量解压、分条绘制。兼容模式在重新连接时使用 noVNC 自带的 ZRLE 解码器。工具栏滚轮速度默认为 4×，可在 1× 到 12× 间切换。

在 Windows Chrome 或 Edge 上，Win 默认发送 Command，Ctrl 继续发送 Control。「⌘」按钮可用于下一次按键，「发送组合键」可直接发送 ⌘ Tab、⌘ 空格等。可选的「捕获按键」需要全屏和浏览器授权。Windows 保留的系统操作仍然可能无法拦截。遇到键码不匹配时，可以切换 Win 键对应的 Meta 或 Alt 键码。窗口失去焦点时自动释放修饰键。

### 存储与共享

![目录与卷映射示例](docs/folders.png)

新建目录默认不通过 SMB 共享。存储位置与对外权限独立配置。

| 访问方式 | 只写硬盘或阵列 | 只写缓存 | 优先缓存并定时转存 | 进入 Samba 预览 |
|---|---|---|---|---|
| 内部目录 | 支持 | 支持 | 支持 | 否 |
| Docker 专用 | 支持 | 支持 | 禁止 | 否 |
| SMB 共享 | 支持 | 支持 | 支持 | 需启用的授权账号 |

Docker 卷清单仅展示挂载元数据。可以为卷规划同名子目录，多个容器共用一个卷时只分配一次。切换策略不会修改现有 Compose 挂载。旧版未标注访问方式、已有授权账号的目录按原有 SMB 规划读取。私有目录不能直接改为 SMB 导出目录。正式部署时仍应分离 SMB 根目录和内部根目录，防止经父目录访问。仅缓存模式下应单独备份。任何仍在使用的数据库与运行目录都不应参与定时搬移。

### SMB 功能边界

Samba 账号通过 `smbpasswd` 和 `pdbedit` 保存在原生 tdbsam 数据库，密码不放在策略 JSON 中。账号名与 UID 保持稳定，禁用不会删除文件。管理账号 root 不写入 Samba。账号组件启动时会禁用外部恢复的 root 或 UID 0 记录，配置和预览均明确设置 `invalid users = root`。预览时排除禁用用户，跳过没有可用账号的共享，并通过 `testparm` 做配置语法检查。

共享和缓存策略仍是草案。本项目未启动 smbd，未监听 445，也不会创建文件夹、应用磁盘 ACL 或自动搬移文件。接入文件服务时必须沿用相同的 Samba 身份和 Unix UID 映射，验证实际挂载点和访问权限，不应将控制台作为文件传输中转站。

### 数据维护

备份本机配置、`data/` 与 Samba 具名卷。生成 Samba 卷一致性备份前应暂停写入，包括未来接入的文件服务。保护备份，切勿将数据卷与凭据上传到代码仓库。请勿使用 `docker compose down -v` 清理真实部署。

升级旧版先备份，再运行 `./init.sh`。缺少 `data/root.json` 时，初始化脚本用 `secrets/access.txt` 建立 root 初始密码。管理 API 无权读取初始口令文件，已更改的密码不会被脚本覆盖。初始口令副本仅限本机保存。

## 验证与依赖

运行 `node --test test/*.test.mjs` 检查操作策略、分组、共享校验和缓存预算。运行 `docker compose --env-file .env.example config -q` 检查示例配置。

可选的浏览器回归测试需要 Chrome 和 playwright-core 1.66.1。安装应用依赖后，在仓库根目录运行 `npm install --no-save --package-lock=false playwright-core@1.66.1` 和 `node scripts/check-desktop.mjs`。脚本只使用合成帧和模拟输入，检查连续 ZRLE 解码、画面一致性、Windows 修饰键及滚轮事件，不使用正式账号或连接真实桌面。

浏览器客户端使用 [noVNC](https://github.com/novnc/noVNC) 和 [ws](https://github.com/websockets/ws)。内联图标来自 [Lucide](https://lucide.dev/) 与 [Simple Icons](https://simpleicons.org/)，许可说明见 HTML 源文件。品牌名称和图标归各自所有者。
