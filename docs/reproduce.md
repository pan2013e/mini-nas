# 在另一台 Mac 重建管理中心

本指南以新的 macOS 用户目录和 OrbStack 环境为起点。建议使用不受云盘同步的本机目录。默认部署只有 web、api、broker、accounts 四个服务，只有 root 能登录。扩展部署还可加入反代、分流 DNS、健康接口，以及按需使用的 Mac 原生功能。

## 依赖

| 组件 | 验证环境或锁定位置 |
|---|---|
| 主机 | Apple Silicon，macOS 27，OrbStack，Compose 5.5。测试脚本用到了 Compose 的 `!override` |
| 初始化 | Node.js 24（含 node:sqlite）、npm、OpenSSL 3、Python 3.9+、Xcode Command Line Tools，使用普通登录用户 |
| 容器 | Node、Nginx、CoreDNS 和 Caddy 基础镜像按摘要固定。Samba 来自 Alpine 仓库，验证版本为 4.23.15-r0 |
| 浏览器 | Windows Chrome / Edge 为主要使用场景。自动化用 Mac Chrome 与 playwright-core 1.66.1 |
| 输入、图片、视频 | Swift 5 语言模式、macOS 27 SDK、Go 1.26.12、Pion WebRTC v4.2.30。依赖见 host/rtc/go.mod 和 go.sum |
| 监控 | 可选 macmon，验证版本 0.12.2。可执行文件置于 bin/macmon 或 PATH |
| 可选域名 | Caddy 2.11.9、Cloudflare DNS 插件 0.2.4、CoreDNS 1.12.4 |

先启动 OrbStack，确认 `docker context show` 指向目标 Mac 上的引擎。需要 Tailnet 时先安装 Tailscale 并加入网络。首次构建要下载 npm、Go、Alpine 和镜像依赖。仓库能重建功能，系统权限、网络环境和包仓库会影响结果。不要把现有 NAS 的私有配置或数据复制进 Git。

## 站点配置与验收

全新检出后运行以下命令。请将站点配置保存在仓库外的私人目录，或仅使用被忽略的 local 目录。不要将真实地址、口令、密钥、个人图标映射或主机策略提交到公共仓库。

```sh
cp deploy/site.example.json ../my-site.json
# 编辑 ../my-site.json
./scripts/site.py validate ../my-site.json
./scripts/site.py prepare ../my-site.json
./scripts/site.py provision
# 需要安装当前登录用户的主机助手时，再执行下面这行
./scripts/site.py install-host
docker compose up -d --build
```

- **prepare** 仅允许在空白部署目录生成 .env、local/site.json、local/console.json、local/monitoring.json 及选中的组件目录。自动使用本机 UID，不覆盖已有配置。模板默认回环访问，媒体需要独立启用主机助手。只要 Web 管理功能时也可用下文的基础安装。
- **provision** 初始化凭据、依赖、证书及可选备份密钥。检查本地缓存盘挂载，再启动 Docker。配置中只写挂载点，不自动分区或格式化磁盘。
- **install-host** 会安装选中的登录项。在同一台 Mac 上仅对正式安装执行，避免替换其他目录的同名助手。需要稳定签名时会初始化专用身份。若没有 Go，可先用 `./scripts/get-go.sh` 下载至 bin，按固定哈希校验。仅支持该下载脚本声明的架构，也可由 PATH 提供兼容版本。麦克风驱动需先单独安装并在 Mac 确认。虚拟屏幕由用户先建立，填写 displayName 后按当前主屏名称绑定，新机不会复用旧屏幕标识。macOS 权限、钥匙串、登录项、磁盘挂载及第三方软件需要在目标机准备。
- **capture** 在已部署的项目执行 `./scripts/site.py capture local/export.json`。拒绝覆盖文件。导出受支持的静态部署参数、控制台基础配置、告警策略和已检测到的组件选项，不导出账号、口令、浏览器信任和私钥。导出后复核设备地址、允许列表、采集任务和外部依赖。已有网页设置与用户数据仍用加密备份恢复。
- **网络** 支持 off、managed、external。managed 使用仓库的 Caddy、CoreDNS 和健康摘要模板，需准备 DNS 令牌与私有域名。external 复用现有独立网络栈，执行 provision 前需单独恢复私有 compose.override.yaml、它引用的外部目录、令牌与卷。清单不能自动重建这些仓库外的组件。原有用户创建的其他配置文件和自定义 Compose 项目需另备份。
- **可选探测** 使用内置健康采集器时，可在 local/site.json 的 checks 中声明额外容器名、LaunchAgent 的检查名与标签映射，及可选 Surge 节点探测。后者要求 Surge CLI，默认关闭。默认按实际选中节点去重，排除直连和拒绝策略，至少 3 个且至少三分之一异常才发出 internet_probes。url 应指向支持 HEAD 并返回 204 的 HTTPS 地址。外部采集器的探测算法由其自身控制，管理中心只消费快照，不改代理路由。
- **运维** 完整模板见 deploy/monitoring.example.json。local/monitoring.json 提供站点初值，保存网页设置后以 data/settings.json 为准。healthIssues 和 containers 按名称映射到 info、warning 或 critical。默认阈值为 CPU 温度 90/95°C、内存使用率 90/95%、系统盘使用率 90/95%。当前事件与通知、审计分开保存。基础安装无需外部采集器时可关闭缺测告警。
- **时间序列** 使用 Node 内置 SQLite，数据库为 data/metrics.sqlite。首次自动导入 data/history.json 并保留原文件。分钟、10 分钟和小时聚合分别最多 1440、1008 和 720 行。离线时段留空，升级前未采集的数据不会补造。运维历史、通知与审计不包含在配置备份中，若需迁移请先停止 API，再单独备份 data 目录，注意保护其中的敏感数据。
- **验收** 运行 `scripts/check-repro.sh`，默认只验证 HEAD，不使用未提交改动。需要 macOS、Docker、Node 24、npm、Chrome、OpenSSL 3 和 Xcode 命令行工具。测试依赖通过 scripts/package-lock.json 安装，临时项目使用随机回环端口、独立密钥、测试账号和新卷。运行 `CHECK_MEDIA=1 scripts/check-repro.sh` 还会构建真实媒体组件并用合成画面跑测试。应先停用高负载 WebRTC 会话以免编码器争用。脚本不会授予系统权限。

## 全新桌面版

只需要基础管理页时直接使用 README 中的 `./init.sh`。下面的准备脚本适用于新的桌面版部署，会启用桌面选项和剪贴板挂载，生成本机独立的密钥，不安装登录项。

```sh
./scripts/prepare-mac.sh
```

查看 `.env` 和 `local/console.json`，此时默认只监听回环。使用局域网时，先设置固定的 LAN_IP，把带端口的实际地址加入 CONSOLE_HOSTS，再生成证书。需要浏览器剪贴板 API 时应使用浏览器信任的 HTTPS 来源。只允许可信 LAN 或 Tailnet 用户访问。

```sh
./init.sh
./host/install-clipboard.sh
./host/install-input.sh
./host/install-media.sh
docker compose up -d --build
docker compose ps
```

前两条助手安装命令按顺序运行。第二条会替换纯文本助手，最终只有一个键盘助手常驻。第三条助手安装命令构建 Mini NAS Media 与发送视频的子进程。没有图片和视频任务时，媒体助手退出。缺少 Go 或不需要图片、视频时可跳过媒体安装。纯文本模式也可跳过直接输入安装。启动后从 secrets/access.txt 获取 root 初始口令并修改，Mac 登录使用独立的系统账号。

## 手动授权清单

1. 在 Mac 的「系统设置 → 通用 → 共享」启用屏幕共享，限定允许的 Mac 用户。网页网关从容器连接 host.docker.internal:5900。先测试普通 VNC。
2. 给 Mini NAS Input 授予发布键盘事件的权限。macOS 27 可在「隐私与安全」搜索「系统与 App 保护覆盖」。进入桌面选项检查直接输入状态。
3. 双击 ~/Applications/Mini NAS Media.app 或运行下方命令请求屏幕录制。只用剪贴板无需录屏权限。若 macOS 提示粘贴访问，请确认操作来自你刚才授权的 Mini NAS Media。图片回传和可选文本同步需要新版媒体助手，升级后重启管理 API 并刷新网页。若出现本地网络授权提示，请检查请求的应用身份。
4. 需要虚拟显示器时单独配置 BetterDisplay。可参考逻辑 1280 × 720、实际 2560 × 1440、60 Hz。让虚拟屏成为主屏幕，VNC 和视频应显示同一块屏幕。安装脚本不会切换分辨率。只有绑定虚拟屏幕后主动开启窗口适配，才会临时改变显示模式。
5. 进入管理中心「远程桌面」，登录 Mac，首次自动尝试 WebRTC。在首次请求画面、收听和麦克风时，只批准自己发起的请求。可选择本次管理登录或为此浏览器单独信任 30 天。在「设置 → 常规」撤销。若视频连接失败或停止更新，保留或恢复 VNC。

```sh
open "$HOME/Applications/Mini NAS Media.app"
```

如需在网页桌面会话期间保持内置扬声器静音，使用 `./host/install-media.sh --mute-speaker` 替代上面的媒体安装命令，再重启 API。默认不启用。安装选项创建 `local/mute-built-in-speaker` 标记，后续正常更新会保留选择。移除此标记并重启 API 可停止保护。API 每五秒续期，最后一条会话断开后停止保护，API 意外退出后最多约十七秒停止保护。退出保护不自动解除静音。只有已识别 Mac 认证成功的会话才触发保护。

可在仓库根目录执行 `swiftc host/Speaker.swift scripts/check-speaker.swift -o bin/check-speaker && bin/check-speaker` 检查设备筛选、多会话和过期逻辑。测试使用模拟状态，不修改真实设备。

视频走浏览器到 Mac 私网 IPv4 或 Tailnet IPv4 的 UDP 直连，使用动态端口，没有公共 STUN/TURN 服务。网络策略须允许两个设备之间的 WebRTC UDP 通信。只允许 HTTPS 的路径仍可使用 VNC。屏幕由 ScreenCaptureKit 采集，VideoToolbox 进行 H.264 编码，最高 3840 × 2160，目标上限 60 fps，视频轨道只传画面。[文件与声音](../README.md#文件与声音) 需完成 Mac 屏幕共享认证，使用独立音频通道。旧部署需重新安装媒体助手并用启用了 compose.clipboard.yaml 的配置重建 api 和 web。升级可能需要重新添加录屏授权。键鼠仍由 VNC 传递。「WebRTC 画质」可选择自动或原生或固定 720p、1080p、1440p。「WebRTC 帧率」可单独设为自动或固定 15、30、60 fps。更改画质和帧率沿用当前连接，原生尺寸不经过二次缩放，较低分辨率通过 VideoToolbox 的像素传输会话缩小。只允许一路视频，网页每三秒发送存活信号，失联后助手会自动停止采集。关闭网页时请使用「断开」。该功能不支持在登录窗口绕过 macOS 认证。

## 可选的主机监控与网络项目

```sh
python3 host/install-stats.py --metrics --health --dry-run
python3 host/install-stats.py --metrics --health
```

可分别启用两个采集任务。每 30 秒生成本机硬件样本 stats/host.json 和 Compose 健康摘要 stats/public/health.json。只在已配置 Tailscale 时添加 `--tailscale` 检测在线状态。健康摘要包含异常服务名，默认只在本机回环的 18491 端口提供。旧部署私有的 Surge 代理组、其他项目与业务服务的监控不在通用采集范围内。

七服务部署使用独立的 compose.network.yaml。它只代理管理中心，现有其他域名需要自行加入 Caddyfile 和 DNS 配置。全新部署按以下步骤启用。

1. 在 .env 设置 CONSOLE_FQDN 和 TAIL_IP，把域名加入 CONSOLE_HOSTS，保留需要的其他入口。将 COMPOSE_FILE 设为 `compose.yaml:compose.clipboard.yaml:compose.network.yaml`。没有剪贴板时省略中间文件。设置 EDGE_BIND 和 EDGE_PORT，默认回环 443。确认 53、443 端口没有冲突，检查宿主机实际监听范围。OrbStack 可能统一监听低端口，需在路由器和主机侧限制可达范围，不要转发到公网。
2. 在 secrets/cloudflare 中写入只用于对应区域的 Cloudflare DNS 令牌，文件内容只包含令牌。此目录保持 0700，容器内的非 root 用户需能读取单独挂载的令牌和公钥证书。示例假设使用受保护的目录和本地 Compose 文件挂载。不要给 lan.key 开放读取权限。
3. 本机 DNS 为域名配置 LAN 地址，在 Tailnet 管理端将该域名的分流解析指向 Mac 的 Tailscale 地址。CoreDNS 只服务配置的名称。保留独立的 LAN 直达入口，以应对互联网中断。
4. 执行以下命令。使用自己的证书或其他 DNS 提供商时先替换 deploy/Caddyfile 内的证书配置。本模板的上游 TLS 信任由 init.sh 生成的 LAN 证书，SNI 为 localhost。

```sh
chmod 700 secrets
chmod 644 secrets/lan.crt secrets/cloudflare
docker compose config -q
docker compose build caddy accounts
docker compose up -d
python3 host/health.py
curl -fsS http://127.0.0.1:18491/v1/health
```

如果构建 Caddy 时 Go 模块下载不稳定，可在 .env 中填写 EDGE_GOPROXY 指向可用的 Go 模块代理。脚本保留 Go 校验与 TLS 证书验证。

外部硬盘、缓存卷与 Immich 独立于控制台。若要显示已存在的限额卷，在该卷内建立空的容量探测目录，将 CACHE_STATS 指向其绝对路径，按实际额度填写 cacheGiB。基础安装不会创建 APFS 卷、移动已有数据、启用 SMB 或替换其他远程访问工具。正式共享还要完成[卷绑定、策略审批和启动](storage.md)。希望以后在管理页直接应用变更时，请完成[网页应用的一次性接入](storage.md#网页应用共享策略)。

## 从已提交的文件验证

在仓库根目录使用独立导出目录。检测脚本只在新目录运行。运行 `swiftc host/Pasteboard.swift scripts/check-pasteboard.swift -o bin/check-pasteboard && bin/check-pasteboard` 可额外检查图片格式、大小、保密标记和过期写入。它会生成测试口令、创建独立 Compose 项目、使用随机回环端口与临时证书、验证反代、TCP/UDP DNS、健康摘要并删除测试项目及其卷。可运行 `node scripts/check-adaptive.mjs` 检查自动档，给 `scripts/check-media.mjs` 在助手路径后附加 `--large` 验证 3072 × 1728 合成输入。默认的媒体测试验证合成 2560 × 1440 输入、浏览器实际解码尺寸、自动调档及重新登录后的画质偏好，还会用本机回环的模拟 VNC 服务在模拟浏览器剪贴板与隔离的 Mac 剪贴板之间验证双向 PNG、文本同步、冲突检测、权限拒绝、WebSocket 输入和视频故障回退。脚本故意让两次视频心跳失败，看到这两次 400 和随后的 VNC restored 属于预期。文件收发测试只使用临时测试目录，音频测试使用双向合成信号及模拟麦克风输入，不读取系统声音、不连接硬件。测试使用隔离粘贴板与合成像素，不申请录屏、发送真实按键或读取真实屏幕。不会安装或替换正式登录项。

```sh
testdir=$(mktemp -d)
git archive HEAD | tar -x -C "$testdir"
(cd "$testdir" && CHECK_MEDIA=1 ./scripts/check-clean.sh)
```

可省略 CHECK_MEDIA 以跳过 Go 和浏览器测试。若已具备镜像，可使用 `PREBUILT=1` 和 `EDGE_IMAGE` 指定已构建的 Caddy 镜像，需包含 Cloudflare DNS 插件。此验证不覆盖真实域名签发、真实用户授权、跨网 NAT 或外置硬盘。

## 迁移、升级和撤销

- 备份 .env、local/、data/、secrets/、自有覆盖文件、Samba 卷与 Caddy 数据卷。新部署会生成新的账号库和密钥。恢复时先停止写入，按对应卷名恢复，不能把新初始化当作数据恢复。
- 环境变量和本机授权独立于 Git。剪贴板和媒体登录项包含绝对路径，移动目录后需重新安装。重新签名应用可能要求重新授权。仅更新网页时不用重装 Mac 助手。
- 维护窗口中使用 `docker compose up -d --no-deps --force-recreate api web` 更新挂载并重载服务，当前网页桌面和管理会话会中断。不要在唯一的远程入口上做无备用连接的升级。
- 停用采样使用 `python3 host/install-stats.py --metrics --health --remove`。停用媒体或输入助手时，分别执行 `launchctl bootout gui/$(id -u)/dev.local.mini-nas-media` 或 `launchctl bootout gui/$(id -u)/dev.local.mini-console-pasteboard`，移除对应的 ~/Library/LaunchAgents 下的 plist。停用媒体后移除空的 clip-ipc/media-in 目录，完全停用桥接时从 COMPOSE_FILE 移除 compose.clipboard.yaml，再重建 api。确认不再使用后再删除对应的应用包。在 macOS 设置中撤销相关权限。

### 虚拟麦克风驱动

只在需要兼容强制使用默认麦克风的应用时安装。源码在 `host/mic`。这是本项目的系统级 HAL 插件，安装会要求管理员授权，并重启系统音频服务。关闭通话和音频应用，先停止网页麦克风。插件本身不访问网络、物理麦克风或文件。应用可以通过设备 UID 发现隐藏写入端，隐藏不提供访问控制，仅建议在受信任的单用户 Mac 上启用。系统的麦克风隐私权限仍适用于接收应用。

1. 仅编译、签名和隔离测试时运行 `./host/mic/build.sh`。测试加载临时插件，检查设备属性和合成音频读写，不安装系统组件。
2. 在仓库根目录执行 `./host/mic/install.sh`。安装器会重新构建并先运行测试，只安装到 `/Library/Audio/Plug-Ins/HAL/MiniMic.driver`，拒绝替换现有同名目录。Mac 安全策略和签名要求可能影响加载。检查「音频 MIDI 设置」里是否出现 Mini NAS Microphone。
3. 运行 `touch local/virtual-mic`，再执行 `./host/install-media.sh`。媒体助手在下一次启动时选择该驱动，缺少指定驱动会报错。升级本机助手后可能需要重新添加录屏权限。
4. 停用前关闭网页麦克风，确认系统输入已恢复。删除 `local/virtual-mic` 标记后重启媒体助手。卸载时只将上述 MiniMic.driver 移出 HAL 目录，重启 macOS 或重新加载音频服务。不要移除其他插件。

固定格式为 48 kHz 单声道浮点 PCM。桥接只将 WebRTC Opus 解码后的音频写入专用隐藏端点。没有写入端时虚拟输入返回静音。若别的应用在使用默认输入，它也可能接收浏览器声音。

## 签名与备份

### 在同一台 Mac 上保持签名身份

安装 OpenSSL 3 和 Xcode 命令行工具。使用 `python3 host/media-sign.py init` 初始化一次，再用 `host/install-media.sh --stable` 安装。之后普通安装会读取 `local/stable-signing`，保留同一证书签名。启用机身静音保护的标记独立保留。首次从临时签名切换时应重新授权。可用 `codesign -dr - "$HOME/Applications/Mini NAS Media.app"` 查看身份。仅用于本机，不是可分发的 Developer ID 签名，不改变系统信任或隐私数据库。

专用钥匙串位于当前用户 Library/Application Support/Mini NAS/Signing，其私钥不可导出，解锁材料也只允许本用户访问。不要把此目录挂载进 Docker。换机、丢失身份或系统要求重新授权时需重新配对。迁移到新 Mac 需先在新机初始化身份。独立测试包仍使用临时签名。

### 管理中心备份

1. 在部署目录运行 `node scripts/vault.mjs init`。默认在 `~/Library/Application Support/Mini NAS/Recovery/console.key` 创建随机密钥，备份放在同级的 `Archives`。可用 MINI_VAULT_HOME 指定两个目录的父目录。请将备份和密钥分别保存在其他可信介质，同盘存储无法防护磁盘损坏。密钥丢失无法恢复。
2. 项目需有 `compose.override.yaml`，没有额外覆盖时可在该文件中写入 `services: {}`。将 `compose.backup.yaml` 追加到 .env 的 COMPOSE_FILE，保留所有已有覆盖。执行 `docker compose build accounts` 并运行 `docker compose up -d --no-deps --force-recreate accounts vault api web`，若更新 nginx 配置还需重新加载 web。API 重启后需要重新登录。新增 vault 不开放网络，不挂载 Docker socket，使用独立 Unix socket，只有它持有恢复密钥。每次在宿主机替换 .env、密钥或覆盖文件后应重建 vault。
3. 默认只手动备份。若在「设置 → 备份与恢复」开启自动备份并保存，API 启动约 30 秒后首次检查，此后每小时检查。距离上次成功备份至少 24 小时会新建一份。最多 366 份，满后停止新增，不自动删除旧档。成功文件先写入临时文件，验证后才发布。每份明文上限 32 MiB。备份时阻止并发的管理写入，读两次并比较以检测外部变化。accounts 和已启用的独立 smbd 共用账号卷。配置备份排除 Samba 的进程通信目录。启用备份覆盖文件后，accounts 在专用 tdb-ipc 套接字协调读锁，使用 libtdb 逐库取得原生非阻塞读锁并检查结构，持锁上限 4 秒。vault 只读挂载账号卷，核对两次采集内容、数据库清单与成功释放确认后加密发布。读锁冲突、未知数据库、断连或超时将终止本次创建，不能退回无锁采集。旧版 accounts 需重建后才可创建新备份。此机制不能把用户文件、外部应用及非协作写入合成一个跨系统事务。重要灾备先停止文件服务、暂停账号修改，再备份并在新卷验证恢复。
4. 范围包括 .env、compose.override.yaml、local、secrets、管理员凭据、界面设置、共享策略及 Samba 卷。新存档在 secrets 目录中只收录 lan.crt 与 lan.key。clip.key、replica.key、初始口令和供应商令牌需独立保管，恢复时先准备必要密钥。使用 Node.js 自带 AES-256-GCM 认证加密。排除浏览器信任、活动登录、Mac 代码签名私钥、桌面收发文件、外部网络服务私有目录、DNS 和反代的独立卷、Immich 和照片。应另外保存这些数据及对应代码版本。此功能不代替整机备份。

配置备份不包含存储控制器的审批目录、Docker 文件状态卷或共享内的用户文件。运行过文件服务的部署需要另行保护原始状态卷、卷身份标记和审批文件，详见[文件服务恢复](storage.md#重启与失效处理)。不可用空状态卷代替原始状态。

### 恢复演练

使用当前仓库的脚本，先执行 `node scripts/vault.mjs verify <备份文件>`。恢复时使用 `node scripts/vault.mjs restore <备份文件> <尚不存在的目录> --new-volume`。如需指定恢复密钥，将 MINI_RECOVERY_KEY 指向其文件。恢复器在认证通过后才创建目录，拒绝覆盖原目录或使用已有卷。带 --new-volume 时须预先准备 Compose 使用的 Node 镜像，命令会另外创建并回读验证一个独立 Samba 卷。

在相同版本的新仓库中核对恢复的配置、路径、Mac UID、证书和端口。将恢复目录中的 .env、compose.override.yaml、data、local、secrets 放入新部署，在独立的 Compose 覆盖文件中将 volumes.samba.name 设置成恢复器打印的卷名，并设 external 为 true。不要把明文解包目录提交到 Git。先在隔离网络和独立项目中验证，禁止把旧项目的其他外部卷指向测试环境。验证通过再安排切换。网页只允许创建及校验，无法覆盖在线卷。

独立测试可在全新导出目录中运行 `scripts/check-vault.sh`，需要安装 Chrome、playwright-core 和可构建本地 accounts 镜像的 Docker 环境。它会创建临时账户、生成备份、检查网页、恢复到新卷、通过 pdbedit 验证账号并删除测试卷。

## 部署运维与显示适配

更新时按改动范围重建对应的组件，保留原有的 Compose 覆盖文件。无需为了文件服务更新重建管理 API 或网络入口。Mac 主机监控任务仍使用原有的 host/sample.py，采样任务会在下一次执行时自动采用新代码。首次启用虚拟屏幕绑定时，先确保已使用所需的非镜像虚拟主屏幕，运行 `swift host/pin-display.swift` 核对名称，再将精确名称作为唯一参数运行同一脚本。绑定写入 local/adaptive-display，只在本次用户手动开启后调整该主屏。移除标记可停止下一次启用。更新媒体助手用 `host/install-media.sh`，保留原本的本机签名、静音及麦克风选项。

部署的网页入口拒绝公开标识为无头的浏览器。隔离测试脚本先在只有回环端口的测试副本中验证拒绝结果，再用测试专用的网页配置进行功能验收。切勿在正式目录运行这些脚本。

## 无缓存复核文件服务镜像

仅在独立 Git 工作树执行。使用临时标签，避免覆盖部署标签。保留 Dockerfile 固定的 Node 基础镜像摘要、Samba SDK 源码校验和和 Alpine 包签名校验。文件服务容器无需安装编译器。

```sh
image="mini-storage-check:$(git rev-parse --short HEAD)"
docker build --no-cache --progress=plain --target runtime-names -t "$image" storage
docker run --rm --network none --read-only --tmpfs /run/samba "$image" sh -ec '
  smbd --version
  restic version
  apk --no-network info -vv | sort
  sha256sum /usr/bin/tierfs /usr/bin/nas-entry /usr/bin/mini-replay \
    /usr/lib/libfusemod_nasgate.so /usr/lib/samba/vfs/tiernames.so /storage/*
'
```

当默认 Alpine 软件源不可达时，可为这次构建指定受信任的 HTTPS 镜像根目录。以该镜像的 Alpine 根路径为准，不包含发行版、仓库名和架构。该参数只影响此镜像构建及其内部的软件源，不变更宿主机设置。不要在镜像地址中放凭据。

```sh
docker build --no-cache --progress=plain --target runtime-names \
  --build-arg "ALPINE_MIRROR=$ALPINE_MIRROR" -t "$image" storage
```

核对镜像中的 Samba 版本、包清单和二进制摘要，再用新建项目做 SMB 回归。BuildKit 可能重用内容摘要固定的基础镜像和已校验的远端源文件。无缓存构建不锁定第三方仓库今后的包版本，也不能仅凭镜像 ID 判断运行程序是否一致。出现签名、源码摘要或版本不匹配时停止发布。
