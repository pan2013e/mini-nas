# Mac 存储与文件服务

## 组件与边界

- 管理中心保存目录草稿、账号授权和预算。保存草稿不会创建文件夹、启动共享或搬文件。root 只能登录管理中心，Samba 拒绝 root 和访客。
- Mac 采集器读取外置盘和已绑定 APFS 卷，按卷 UUID、挂载点、内外置属性、可写状态、单个物理存储设备核验。两个数据盘不允许指向同一物理盘。容器对每个根目录另查随机标记。不要按 diskN 或 Docker 的 st_dev 判断两块盘是否独立。
- 独立的 Samba 容器负责实际文件访问。使用现有项目的 Samba 具名卷、相同 tdbsam 身份和固定 UID，仅共享有效账号获准的目录。仅允许 SMB3，要求签名。未导出的目录只在本机创建。客户端文件不经过管理 API。
- 硬盘直写和缓存常驻只有一个存储位置。自动选盘按目录首次分配，优先选择可用空间较大的盘，后续保留绑定。变更已有目录的模式或目标盘需要单独迁移。目录预算限制申报总量，尚未强制执行每目录物理配额。
- 缓存优先目录通过 unionfs-fuse 合并两个可写目录。缓存排第一，启动时在缓存补齐硬盘现有子目录，重名冲突会停止挂载。新增文件优先写缓存，已有文件在所在层修改。写满不保证回退。仅适合由 Samba 独占管理的普通文件，禁止直接在两层并行写入。数据库、容器运行卷和唯一原件不要加入。
- OrbStack 可能将 macOS 文件显示为 0:0。对这种目录使用 FUSE 属组映射，保留目录模式。文件服务启动进程需 /dev/fuse 和容器内 SYS_ADMIN，smbd 启动前丢弃该能力。维护容器不使用 FUSE 权限，不接入网络。文件服务不能操作 Docker 或修改控制台账号。

## 只读监控

主机指标采集需要 host/sample.py，在 Mac 上以登录用户身份构建 SMART 读取器。

```sh
mkdir -p bin
xcrun clang -O2 -Wall host/drive-smart.c -framework IOKit -framework CoreFoundation -o bin/drive-smart
python3 -B host/sample.py
```

读取器仅查询系统支持的 ATA SMART，不发起磁盘自检，不读写扇区。采集器按约五分钟间隔取样，通过设备标识摘要保留最多 24 小时的温度历史，不上报序列号。轮询可能唤醒硬盘。不同厂商的属性含义有差异，USB 桥不透传时显示不可用。通知中心监控 SMART 失败、温度、重映射、待处理、不可修复扇区和 CRC 错误，以及卷离线和验盘停止。驱动器报告无法证明介质全新或全部数据可读。

现有 local/storage.json 可以合并下列字段。保留已有 verificationJob 和 bindings。project 必须匹配部署项目名，addresses 仅填写本机明确选用的地址，默认部署不发布 SMB 端口。示例仅用于本机测试。

```json
{
  "project": "mini-console",
  "addresses": ["127.0.0.1"],
  "driveTemperature": [45, 52],
  "backupHour": 3
}
```

可选的 verificationJob 指定独立验盘进程的日志目录名，限定在 /private/var/tmp 下的 mini-burn- 加字母、数字和短横线。读取 root 所有的 progress.log，只发送采样摘要。格式见 scripts/check-storage.py。写入和回读各占一半。超过 125 秒无进度会显示中断，只有 PASS 和全部字节匹配才显示通过。仓库不提供网页擦盘功能。

## 首次接入与审批

1. 全盘校验结束后再验收新盘。先有独立备份。确认挂载点是独立、可写、单物理存储的 APFS 卷，核对容量、序列号与卷 UUID。操作期间不要拔盘。缓存用内置卷，数据用外置卷。以下命令不会格式化设备。
2. 在项目目录为每个需要的逻辑盘运行以下命令。绑定会在卷根新建专用 MiniNAS 文件夹和随机卷标记，不接管已有同名目录。不要传入包含现有资料的共享根。校验失败时检查原因，不能通过删除标记来绕过检查。

```sh
diskutil info /Volumes/NAS-Data
python3 -B host/storagectl.py bind disk1 /Volumes/NAS-Data "$VERIFIED_VOLUME_UUID"
python3 -B host/storagectl.py status
```

3. 其他逻辑盘名称为 disk2 和 cache。控制台中配置目录和授权。复查 data/shares.json 的 revision、账号和导出名单。仅在使用版本副本时生成独立的高熵密钥文件 secrets/replica.key（至少 32 字节，权限 0600）。保留异地副本。它与管理中心的恢复密钥不同，不要提交到 Git。
4. 先检查系统原生共享、访客、反向代理、端口转发、Tailnet ACL 和 TCP 445 占用。验证业务账号能登录后再向受信任网络开放。启动前必须运行周期性主机采集器。用当前已核实的版本号替换变量。变更已批准的策略前先停服务。

```sh
python3 -B host/storagectl.py approve "$REVIEWED_REVISION"
python3 -B host/sample.py
python3 -B host/storagectl.py start
```

5. 生成的 storage-runtime/files.json 是同项目的独立 Compose 配置。只挂载选定的专用目录，并设置 create_host_path 为 false。首次 start 要构建镜像，创建缺失的目录并按需启动 files。生产数据迁入前验证本地端口、LAN、Tailnet、读写/只读/拒绝、文件锁、并发改名、重启、真实掉盘和客户端缓存。确认 Docker 网络与 macOS 实际绑定符合预期，容器内测试不能替代这一步。
6. 定期离线维护仅在确认没有本机或其他容器写入这些目录后启用。启用命令为 python3 -B host/install-stats.py --storage，停用时附加 --remove。定时器每五分钟运行 storagectl.py tick，在计划小时内检查活跃会话和打开的文件，忙时推迟，不跨小时保证补跑。检查和停服之间存在竞态，安排独占维护时段并提前告知用户。手动 maintain 会停服，先确认所有客户端已断开。它会备份启用版本副本的目录，再处理到期转存，成功才重启此前运行的服务。无需任何维护时不安装定时器。

## 版本副本、转存和恢复

版本副本使用 restic，在另一块数据盘的 MiniNAS/.versions 建立加密仓库。缓存常驻数据选择独立数据盘，缓存优先数据同时备份缓存和硬盘两层。不会自动 prune。每次执行后运行仓库检查，仍需定期完整恢复演练。同一个硬盘盒共用供电和控制器，重要资料还需离线或异地备份。

离线转存先取得与文件服务互斥的锁，静置十分钟的普通文件才有资格转存。验证卷标记、余量、文件类型与源文件版本，通过目标临时文件、fsync、SHA-256 回读和不覆盖发布后才移除源文件。源硬链接、符号链接、同名冲突、无法保留的扩展属性等会阻止操作。Mac 创建的文件有时含容器无法复现的来源属性，遇到此情况保留原件，人工检查。中断可能留下双份文件或临时文件，重试前逐一检查。不能保证完整迁移任意 macOS ACL 或 Finder 元数据。

- 停服使用 python3 -B host/storagectl.py stop。系统检测到实际卷身份或策略变化、账号授权变化、卷标记丢失或主机证明超过 95 秒时会退出服务。检查有延迟，不保证物理断开时零损失。不会自动接管同名新卷。
- 挂回原卷后核对 UUID 和卷标记，检查写入冲突和备份，等主机采样恢复再运行 python3 -B host/storagectl.py recover。它会使用已构建镜像重新验证。策略有变化须重新审批。保存策略草稿也可能导致旧服务停用。
- 查看副本使用 python3 -B host/storagectl.py versions disk2。停服后运行 python3 -B host/storagectl.py restore disk2 "$FULL_SNAPSHOT_ID"。恢复到该盘新建的隐藏复核目录，禁止覆盖原件。确保有足够空间。正常维护工具要求所有批准的卷在线。原盘损坏时可以用标准 restic 客户端、幸存的 .versions 仓库和独立密钥，恢复到其他新介质的空目录，核验后再重新部署。
- 单独保护 local/storage.json、storage-runtime/policy、data/shares.json、Samba 账号卷、独立恢复密钥和备份仓库。它们不能通过父目录导出。不要在正式环境使用 compose down -v 清理项目。

## 在干净检出中复验

需要 macOS、OrbStack、Python 3.9+、Node 24 和 Chrome。构建时需联网取得依赖。下列流程不使用生产口令、不发布 SMB 端口。前端脚本使用本地模拟数据。统一目录测试使用受限容器内的 /dev/fuse 和 SYS_ADMIN，测试代码不挂载 Docker socket。集成测试只创建一次性项目、独立的容器网络和随机凭据。

```sh
node --test test/*.test.mjs
python3 -B scripts/check-native.py
npm ci --prefix scripts
node scripts/check-storage-ui.cjs
scripts/check-policy.sh
scripts/check-smb.sh
UNIFIED_VIEW=1 PREBUILT=1 scripts/check-smb.sh
scripts/check-mover.sh
scripts/check-replica.sh
python3 -B scripts/check-files.py
```

可选的 python3 -B scripts/check-apfs.py /Volumes/SMB-Cache "$PWD" 要求已构建上述镜像。只在已挂载的内置 APFS 缓存卷和项目文件系统下创建临时子目录，核对测试文件内容、属主和时间戳，再用临时账号测试 SMB，结束后清理临时目录。不会使用外置数据盘。
