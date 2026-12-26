# Mini NAS

面向 Mac 和 OrbStack 的自托管控制台。按 Compose 项目查看容器，区分 Mac 主机与 Linux 虚拟机负载，规划 SMB 共享，也可以在浏览器中连接已有的 macOS 屏幕共享。前端资源全部本地提供。

![使用虚构示例数据的控制台](docs/dashboard.png)

*上图为演示数据。首次启动默认只绑定回环地址，所有容器只读，远程桌面关闭。*

**[新 Mac 部署与复现指南](docs/reproduce.md)** 包含可选的七服务网络项目、主机监控、输入助手、图片粘贴、WebRTC、权限和干净环境验证。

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

打开 [本机控制台](https://127.0.0.1:10443/)，核对初始化时打印的证书指纹，再使用管理账号 `root` 和初始口令登录。首次登录后建议在「用户」中修改密码。自签名证书有效期一年。同一标签页刷新后会自动校验并恢复管理会话。会话令牌仅存于当前来源的 sessionStorage，不保存密码。退出、修改 root 密码、会话到期或 API 重启后需重新登录。

如果使用 LAN，在首次运行初始化脚本前将 `.env` 中的 `LAN_IP` 和 `CONSOLE_HOSTS` 改成保留的内网 IP 及对应的主机名和端口。脚本不会替换已有证书或口令。证书里的地址需要与访问地址匹配。不要将控制台映射到公网。

## 前后端分工

| 组件 | 负责的工作 | 权限边界 |
|---|---|---|
| web | Nginx 提供静态前端、HTTPS 和代理 | 无管理密码库、Docker 套接字或存储盘 |
| api | root 认证、设置、会话与桌面网关 | 通过 Unix socket 与后台组件通信 |
| broker | Docker 查询与有限启停操作 | 唯一挂载 Docker socket 的容器，没有 TCP 网络 |
| accounts | 调用 Samba 原生工具维护账号，运行 `testparm` | 无网络、无宿主机用户修改权限、无共享盘挂载 |

额外基础设施可在本机 `compose.override.yaml` 定义，在 `.env` 设置 `COMPOSE_PROJECT_NAME` 统一分组。加入该项目的基础设施应使用 `mini-nas.protected: "true"` 标签，并在部署配置中将项目加入保护列表。整组停止会停掉组内所有容器。更新单个服务可使用 `docker compose up -d --no-deps --force-recreate web`。

## 页面与登录

支持直接打开 `/dashboard`、`/docker`、`/storage`、`/users`、`/desktop`。设置子页为 `/settings/general`、`/settings/storage`、`/settings/services`、`/settings/docker` 和 `/settings/network`。刷新时会恢复当前页、Docker 筛选、项目展开状态和滚动位置。表单草稿和凭据不会随页面恢复。刷新远程桌面仍需重新通过 Mac 屏幕共享认证。Nginx 仅对这些页面的 GET/HEAD 请求返回应用入口。

管理、SMB 和远程认证表单要求先与输入框交互再允许编辑。没有修改浏览器全局的密码管理器设置。共享设备使用完毕后请明确退出账户。

顶栏的「连接延迟」是从当前浏览器访问管理中心 `/health` 的 HTTP 往返时间。前台每 10 秒检查，取最近三个结果的中位数。绿色不超过 50 毫秒，橙色不超过 150 毫秒，红色为更高延迟或请求失败。点击数字可以查看详情和可用地址。不会根据 URL 或 IP 猜测网络路径。远程桌面使用自己的指标。

## 网页设置

- **用户** 允许唯一管理员 root 修改自身密码、创建 SMB 账号、设置显示名、重置密码以及禁用或重新启用账号。root 属于管理中心，无法加入共享。SMB 账号不会获得管理会话或 macOS 登录权限。
- **设置** 可修改名称、时区、刷新间隔、会话期限、桌面开关、缓存显示名和预算、服务探测、容器展示与只读限制。部署权限为硬上限。调整会话时长仅影响后续登录，关闭远程桌面会断开现有网页桌面。
- **网络与部署** 支持导出环境文件草案。绑定地址、证书、宿主机目录和 broker 授权由本机部署控制，避免网页误操作中断连接。

## 配置

| 文件 | 用途 |
|---|---|
| `.env` | LAN 绑定地址、用户 ID、允许的 HTTPS Host、可选 Tailnet IP、缓存统计目录 |
| `local/console.json` | 机器显示名、服务检查、图标、时区、缓存预算、桌面开关和容器操作规则 |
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

默认「自动调节」会按浏览器测到的 HTTP 往返时间和协议数据速率选择质量参数。「选项」显示每秒接收完成的画面更新数、最近的矩形编码和解压后的 RFB 数据速率。更新数不等于视频帧率，静止时为零属于正常现象。服务端可能忽略画质提示。

浏览器把已到达的 RAW 扫描行合并绘制，用 Blob URL 减少图像转码，并在非连续更新模式下最多提前发出一次增量请求。传输层对较大的重复数据块尝试压缩。遇到兼容性问题时选择「兼容模式」并重新连接，可禁用预取与 WebSocket 压缩。适配器依赖固定版本的 noVNC 内部接口，升级客户端前应回归测试分块、颜色、输入和连续更新。

「选项」中的 **ZRLE · WASM** 表示 Worker 使用原生解压和 WebAssembly SIMD 展开图块。浏览器不支持 SIMD 或限制编译时自动使用 JS 后台解码，显示「ZRLE · 并行」。Worker 不可用或首块抵达时尚未就绪，会在本次连接中使用主线程。选择「兼容模式」并重新连接可使用原版 noVNC 解码器。

同一轮已到达的小矩形最多四个一起传递。后台队列同时最多处理八个矩形，多块总面积限制为 6 × 1024 × 1024 像素，单个大矩形可单独处理。达到上限时先清空绘制队列，再从原位置继续读取。全部增量按顺序解码，保留连续压缩字典。

在「选项 → 性能诊断」查看浏览器本地统计。HTTP 往返每五秒从同源 `/health` 采样，包含服务响应时间。每 1.5 秒统计一次，静止时保留最近活跃时段的耗时。后台解码按矩形计时，位图绘制包括写入画布和生成位图。排队与传递取任务往返减去该矩形的解码和绘制时间，包含批内等待。画面提交按 noVNC 向显示画布提交一次更新计时。数值不包含 GPU 最终显示时间，不能直接相加作为按键到画面的延迟。采样不上传、不保存屏幕内容。

滚轮可选 1× 到 128×，首次默认为 24×，保留已有选择。快速滚动分批发送，反向时丢弃尚未发送的旧方向步数。

在 Windows Chrome 或 Edge 上，Win 默认发送 Command，Ctrl 继续发送 Control。「⌘」按钮可用于下一次按键，「发送组合键」可直接发送 ⌘ Tab、⌘ 空格等。可选的「捕获按键」需要全屏和浏览器授权。Windows 保留的系统操作仍然可能无法拦截。遇到键码不匹配时，可以切换 Win 键对应的 Meta 或 Alt 键码。窗口失去焦点时自动释放修饰键。

### 手机触控

使用以触屏为主的手机浏览器打开 `/desktop`。登录 Mac 后，可直接点击画面，长按约半秒后松开为右键。竖屏下方的触控板可单指移动、轻点左键、双指滚动。点「拖动」按住左键，移动后点「松开」。横屏会在高度不足时让出触控板区域。双指捏合画面可放大到 4 倍，放大后双指平移，底部倍率按钮可在适应屏幕与放大间切换。只改变本地显示。

点「键盘」打开系统输入法，发送选字完成后的文本。快捷键栏提供 Esc、Tab、方向键、退格、回车，点 ⌘ 后下一键与 Command 组合。中文建议启用 Mini NAS Input。对于不支持直接输入的应用，可使用「快速输入」和剪贴板。键盘、输入法和手势已用 Chromium 触屏模拟测试，实际手机的键盘和系统保留手势可能有差异。

### 外网视频与打字

桌面客户端依赖按需并行预加载，申请连接票据与加载脚本并行。普通模式下鼠标移动最多每 8 毫秒发送一次，出现发送积压时回到 noVNC 的节奏。WebRTC 性能诊断显示最近统计区间每帧在接收缓冲区停留的平均时间与平均解码耗时。两者均不包含完整网络与显示链路。

首次使用 VNC。安装可选的 Mini NAS Media 并授权后，可在「选项 → 画面传输」选择 WebRTC。浏览器在首帧显示后记住选择，下一次登录 Mac 后自动尝试恢复。偏好按浏览器和访问地址分别保存。手动切回 VNC 会更新偏好，断线回退不会覆盖偏好。回退后也可点击「下次改用 VNC」取消自动尝试。首次开启时，在 Mac 弹窗中点击「本次登录允许」。首帧到达后才暂停 VNC 画面请求，键鼠始终保留。视频会缩放到最高 1080p、30 fps，优先减轻大面积更新时的传输负担。局域网阅读小字时可切回 VNC。

本机确认只对当前管理登录有效。断开再进入桌面仍需 Mac 身份验证。使用支持的 Mac 屏幕共享认证后，再开视频时可复用同一管理会话的确认。没有完成认证、无法识别认证方式时仍需确认。退出管理中心、登录过期、改密码、停用桌面或重启 API 都会清除确认。未开启视频时不采集画面。更新助手后，macOS 可能另行请求系统录屏权限。

直接标点和后续按键复用同一条 WebSocket，网关按顺序交给输入助手和屏幕共享服务。较高延迟时提前发出增量画面请求，每次最多预取一次。性能诊断中的按键耗时统计按键到下一次画面更新的间隔，其他动画也会触发更新，数值仅供参考。统计不保留键值。快速输入可勾选「连续输入」，在本机预览、选字和分段发送，避免每个字都等待远程回显。

### 输入、鼠标与动画

顶栏只保留常用操作。右侧「选项」可以调整鼠标、键盘、传输质量、缩放与滚轮。原生鼠标模式由浏览器绘制，优先根据 Mac 返回的光标形状或控件角色选择相应样式，必要时依据 VNC 光标轮廓判断。部分应用会隐藏或自绘光标，自动识别不一定准确。可以改用系统箭头或 VNC 原始光标。

Windows 上的「快速轻触」把普通字母与数字的按下和释放合成一条消息，持续按键有问题时切回「原始按键」。需要持续键入一段文字时，推荐用「快速输入」或 Ctrl+Shift+Enter 在浏览器中直接编辑。Enter 发送，Shift+Enter 换行。不要在本地输入框中填写密码。没有直接输入权限、多行或超过 4 KiB 时，会提示改为手动剪贴板粘贴。

动画使用浏览器原生解压流和后台线程。仍由屏幕共享服务决定发送多少增量矩形，解码性能不等同于屏幕帧率。

### 中文标点和可选剪贴板

「跟随 Mac」在安装直接输入助手后会按远端输入法处理常见标点。刚输入数字后按句点键保留半角小数点，如 `3.14`。快速输入的中文标点和全角模式同样识别小数点。也可选择「中文标点」「全角字符」或「半角直通」。全角字符会转换英文键盘的可打印 ASCII，包括字母、数字、空格和标点。特定应用可能忽略 Unicode 事件。遇到此情况可以用剪贴板面板，或选择「标点粘贴」。后者需要确认，会把标点写入 Mac 剪贴板再发送 ⌘V。

剪贴板桥接默认关闭。启用后，已登录的管理中心 root 在自己的桌面 WebSocket 连接期间可按需读写当前 macOS 登录用户的文本剪贴板。此能力由管理会话授权，没有二次验证 Mac 密码的机制。只应在可信的单用户部署启用。桥接进程不监听网络，不持续读取剪贴板。临时请求和响应使用独立密钥加密，本地 IPC 目录和密钥不进 Git。

在 Mac 上安装需 Xcode Command Line Tools。先运行 `./host/install-clipboard.sh`，再将 `compose.clipboard.yaml` 追加到本机的 Compose 文件列表，保留原来的所有覆盖文件。示例为没有其他覆盖文件的新部署。

```sh
COMPOSE_FILE=compose.yaml:compose.clipboard.yaml docker compose up -d --no-deps --force-recreate api
```

长期使用时把合并后的 `COMPOSE_FILE` 配入 `.env`。停用时从列表中移除剪贴板覆盖文件并重建 API，执行 `launchctl bootout gui/$(id -u)/dev.local.mini-console-pasteboard` 并移走对应的用户 LaunchAgent 文件。工具栏的「复制」把 Mac 选区复制到本机，「粘贴」把本机文字发到 Mac。快捷键为 Ctrl+Shift+C 和 Ctrl+Shift+V。系统或浏览器可能保留快捷键，禁止自动读取时可用「剪贴板」文本框。仅支持单次最多 64 KiB 的纯文本。

### 可选的 Mac 原生文本输入

已有手动剪贴板助手时，可在 Mac 上执行 `./host/install-input.sh`，用 Mini NAS Input 替换原助手。macOS 27 需在「系统设置 → 隐私与安全 → 系统与 App 保护覆盖」中单独授权 `~/Applications/Mini NAS Input.app`。只在可信部署启用。授权之后，已登录且持有活动远程桌面连接的管理中心 root 可将单行文本直接输入 Mac 前台应用。此操作与剪贴板操作使用同一条经过认证的本地通信通道。助手不记录键盘活动、不监听网络、不读取控件文字。自动光标模式按需识别指针形状，系统不提供光标图像时仅读取指针下的控件角色，向浏览器返回形状名称。

在工具栏「选项」底部检查授权结果。要停用直接输入，可关闭辅助功能授权，重新执行 `./host/install-clipboard.sh` 恢复只处理剪贴板的启动方式。如需完全停用，请同时移除剪贴板覆盖文件并停用启动项。

### 从浏览器粘贴图片到 Mac

安装 Mini NAS Media 后，在 Windows 截图或复制图片，聚焦远程画面按 Ctrl+Shift+V，或点击「选项 → 粘贴」。浏览器拒绝读取时，可打开「剪贴板」按 Ctrl+V，在预览后选择「写入 Mac」或「发送并粘贴」。聚焦远程画面时，普通 Ctrl+V 保持转发给远程桌面，并短暂提示 Ctrl+Shift+V。提示本身不会读取剪贴板。仅当目标应用接受图片时才会插入。图片单向发送到 Mac，不从 Mac 读取图片，不监视剪贴板。PNG 最大 8 MiB、单边不超过 8192、总像素不超过 16777216。粘贴面板可将 JPEG、WebP 转为 PNG。独立的上传请求要求有效管理会话及关联的桌面连接。仅传图片时无需屏幕录制权限。

### 存储与共享

![目录导出示例](docs/folders.png)

存储策略与 SMB 导出相互独立。每个目录可选只写硬盘或阵列、只写缓存、优先缓存并定时转存。新目录默认仅本机使用，不必配置用户。勾选「导出到 SMB」后再分配用户权限。取消勾选并保存后清除该目录的授权，Samba 预览也会排除它。旧版显式标记为 SMB 的目录保留设置，其他旧目录默认不导出。

只有缓存的目录也需要备份。不要在应用运行时定时搬移数据库或运行目录。控制台不修改 Docker 卷和挂载。

### SMB 功能边界

Samba 账号通过 `smbpasswd` 和 `pdbedit` 保存在原生 tdbsam 数据库，密码不放在策略 JSON 中。账号名与 UID 保持稳定，禁用不会删除文件。管理账号 root 不写入 Samba。账号组件启动时会禁用外部恢复的 root 或 UID 0 记录，配置和预览均明确设置 `invalid users = root`。预览时排除禁用用户，跳过没有可用账号的共享，并通过 `testparm` 做配置语法检查。

共享和缓存策略仍是草案。本项目未启动 smbd，未监听 445，也不会创建文件夹、应用磁盘 ACL 或自动搬移文件。接入文件服务时必须沿用相同的 Samba 身份和 Unix UID 映射，验证实际挂载点和访问权限，不应将控制台作为文件传输中转站。

### 数据维护

备份本机配置、`data/` 与 Samba 具名卷。生成 Samba 卷一致性备份前应暂停写入，包括未来接入的文件服务。保护备份，切勿将数据卷与凭据上传到代码仓库。请勿使用 `docker compose down -v` 清理真实部署。

升级旧版先备份，再运行 `./init.sh`。缺少 `data/root.json` 时，初始化脚本用 `secrets/access.txt` 建立 root 初始密码。管理 API 无权读取初始口令文件，已更改的密码不会被脚本覆盖。初始口令副本仅限本机保存。

## 验证与依赖

运行 `node --test test/*.test.mjs` 检查操作策略、分组、共享校验和缓存预算。可另运行 `node scripts/check-animation.mjs` 对比三种解码路径下连续合成图像的像素与耗时。运行 `docker compose --env-file .env.example config -q` 检查示例配置。

SIMD 模块已内嵌到 `app/zrle.mjs`，部署无需编译器或外网。修改 `wasm/unpack.c` 后用带 wasm32 支持的 Clang 运行 `node scripts/build-zrle.mjs`。同一编译器版本可加 `--check` 校验。使用 `node scripts/check-animation.mjs` 验证三种路径的像素摘要与异常输入。仅解码 Worker 的响应策略允许 `wasm-unsafe-eval`，主页面保留脚本限制。

可选的浏览器回归测试需要 Chrome 和 playwright-core 1.66.1。安装应用依赖后，在仓库根目录运行 `npm install --no-save --package-lock=false playwright-core@1.66.1` 和 `node scripts/check-desktop.mjs`。脚本只使用合成帧和模拟输入，检查连续 ZRLE 解码、画面一致性、Windows 修饰键、滚轮、触控和手机输入法，不使用正式账号或连接真实桌面。运行 `TOUCH_ONLY=1 DESKTOP_DELAY_MS=100 node scripts/check-desktop.mjs` 可为模块与票据请求分别加入 100 毫秒的模拟等待，查看发起桌面 WebSocket 之前的冷启动耗时。

浏览器客户端使用 [noVNC](https://github.com/novnc/noVNC) 和 [ws](https://github.com/websockets/ws)。内联图标来自 [Lucide](https://lucide.dev/) 与 [Simple Icons](https://simpleicons.org/)，许可说明见 HTML 源文件。品牌名称和图标归各自所有者。
