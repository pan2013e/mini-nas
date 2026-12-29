# 审查验证清单

只读代码审查可直接沿下表追踪。需要运行测试时，使用独立副本、独立 Docker 环境、合成数据和临时密钥。先看脚本对端口、挂载、镜像标签与权限的要求。不要挂入既有部署目录、共享、磁盘或账号卷。下列命令从仓库根目录运行，环境准备见[复现指南](reproduce.md)。

| 关注点 | 入口与测试 | 应检查的结果 |
|---|---|---|
| 身份、策略、授权上限 | `node --test test/*.test.mjs` | 保护规则、账号隔离、会话与文件边界 |
| 组件故障 | `python3 -B scripts/check-isolation.py` | 暂停代理后首页有界降级，单个服务退出不重建其他容器，错误目录不影响只读状态 |
| 启动顺序 | `python3 -B scripts/check-startup.py` | 审批匹配、状态卷缺失与同名替换、启动意图和有限重试 |
| 目录备份请求 | `python3 -B scripts/check-requests.py` | 请求只执行一次，过期请求不会显示为之前的成功 |
| 转存时段 | `python3 -B scripts/check-schedule.py` | 错过时段后当天补跑、重复检查和手动操作 |
| 离线自检 | `python3 -B scripts/check-tiercheck.py` | 名称冲突、链接、短写标记、日志损坏，不改动副本 |
| 分层与故障 | `TIER_PASSTHROUGH=read bash storage/tierfs/check.sh` | 同层不完整覆盖、文件同步失败、改名后的目录句柄、卷标记失效、空间耗尽、损坏记录、双向覆盖、并发句柄、8 个覆盖中断场景、延迟探测期间撤卷、强制终止后重挂 |
| 短混合负载 | `bash storage/tierfs/soak.sh 8` | 特殊文件名、稀疏写入、读写与转存、开关本地统计 |
| 内存 | `bash storage/tierfs/memory.sh` | 对照缓存模式，检查 Valgrind 和文件描述符，短测不能排除慢泄漏 |
| Samba | `UNIFIED_VIEW=1 bash scripts/check-smb.sh` | 读写、只读、拒绝、私有目录、低空间直写、临时文件覆盖、改密后其他会话存活和跨层目录改名。加 `TEST_DRIVER=unionfs` 可检查兼容路径 |
| 隔离 SMB 客户端 | 先构建上行 integration 镜像，再运行下方两行。脚本自动构建测试 accounts 镜像，也可用 TEST_ACCOUNTS_IMAGE 指定已构建的新版镜像 | 打开文件跳过，关闭后可重试。核对状态目录及绑定丢失、未发布共享跳过、只读遥测、部分转存、异常目录隔离、短写标记、配置备份解包和恢复账号、卷身份改变后停止和恢复 |
| 自动调档 | `node scripts/check-adaptive.mjs` | 大屏、小窗口、旧助手、拥塞、手动选择 |
| 浏览器交互 | `node scripts/check-desktop.mjs` 和 `node scripts/check-audio-prompts.mjs` | 合成 VNC、移动端、输入、提示优先级、自动消失和手动关闭 |
| 编解码 | `node scripts/check-media.mjs "$helper" --large` | 合成 3072 × 1728 实际解码、降档和回升。去掉 `--large` 测试 2560 × 1440 和 60 fps 目标 |

```sh
docker build --target runtime -t mini-nas-review:runtime storage
TEST_RUNTIME=mini-nas-review:runtime python3 -B scripts/check-files.py
```

文件系统验证需要 Linux 的 /dev/fuse 和测试容器中的 SYS_ADMIN。故障注入仅在专用测试二进制和临时项目执行。部分脚本会构建镜像、创建网络、暂停或终止测试容器。不要在共享的生产 Docker 上运行。浏览器测试需要测试依赖和 Chrome。媒体助手应由 `host/install-media.sh --build-only` 在隔离的 Mac 开发环境构建，helper 指向输出包内的可执行文件。无需授予录屏权限。

## 结论范围

- 记录提交、测试环境、样本时长、画面尺寸及实际观测值。区分目标帧率和解码帧率、网络 RTT 和输入到显示的耗时、编解码负载和存储负载。
- 进程终止、标记丢失、临时文件系统写满可以覆盖部分恢复分支。无法模拟硬盘写缓存、桥接芯片故障、线缆断开或重新枚举的全部行为。
- 可在单独的验收任务中使用已备份的测试盘，检查随机 I/O、长时间混合读写、重启顺序、多客户端锁与真实设备恢复。测试通过后仍需独立备份重要数据。

### 移动端 WebRTC

在独立开发目录安装 scripts 的测试依赖与匹配的 Playwright WebKit 后，使用仅构建的媒体助手测试。下列脚本创建临时 IPC 密钥和合成视频源，不访问正式控制台、真实屏幕、麦克风或剪贴板。

```sh
for variant in normal constrained blocked busy; do
  VARIANT="$variant" node scripts/check-webkit.mjs "$helper"
done
TEST_CHROME=1 node scripts/check-webkit.mjs "$helper"
```

检查正常首帧、缺失编解码偏好接口及首帧回调、播放被阻止后点击恢复、另一会话占用时保留 VNC。移动视口下的 macOS WebKit 无法替代 iOS 真机、低电量模式或真实跨网 UDP 路径。双指滚动与物理滚轮使用 `node scripts/check-desktop.mjs` 分别核对。

### 文件服务完整配置和测试盘

独立测试环境先构建上面的 integration、测试 runtime 和 accounts 镜像。下面的示例沿用上面的运行时标签。测试中的 SMB3 只在临时项目的内部网络提供，主机不发布端口。测试账号、TDB、配置和状态卷均临时创建。

```sh
export TEST_RUNTIME=mini-nas-review:runtime
TIER_SCALE=1 python3 -B scripts/check-files.py
TIER_EXERCISE=1 python3 -B scripts/check-files.py
```

第一项创建 80 个测试目录策略，检查监听前验证、互斥锁、转存中途停服、控制套接字清理、退出统计和重启。第二项验证三种存放位置、编辑与只读账号、拒绝未授权写入、中文长文件名、并发小文件和转存后内容校验。吞吐和延迟是本机客户端、缓存、签名及进程启动开销共同作用的结果。

只有在使用专用测试盘、确认宿主机及 OrbStack 能访问对应卷后，才可给后一项指定下面四个环境变量。需提供精确挂载点及独立核验的 UUID。每一层都使用指定卷下新创建的随机目录，禁止把已有业务根目录直接交给测试。失败时保留临时目录待核验。禁止在物理卷上叠加故障注入或写满测试。第二块数据盘始终使用独立模拟目录，不能据此证明异盘备份可用。

```sh
INTERNAL_APFS_LAB="$CACHE_MOUNT" CACHE_LAB_UUID="$CACHE_UUID" \
EXTERNAL_APFS_LAB="$DISK_MOUNT" DISK_LAB_UUID="$DISK_UUID" \
python3 -B scripts/check-files.py
```

实盘 TierFS 用例还会在一个目录被拆到两层后，验证 SMB 使用不同大小写重新打开、目录的实际拼写、合并枚举和扩展属性、权限、时间戳。后面三类元数据检查从容器内的 FUSE 挂载点调用，不能替代 Finder 的资源叉测试。

`storage/tierfs/check.sh` 用合成 AppleDouble v2 数据检查双方占用、短写标记、冲突、异常描述符、十处进程中断、恢复再次中断和唯一目标内容损坏。`scripts/check-files.py` 在 TierFS 下通过 SMB3 写入有效文件对、同名普通 `._` 文件与孤立伴随文件，检查实际分层及回读。容器临时卷分支还验证停服维护。故障注入只用于隔离构建。

在可丢弃的测试共享内用 Finder 另做往返。准备含蓝色标签、非空资源叉、中文和组合字符的样本，记录正文与资源叉摘要。复制后断开客户端，等待静置期再转存，检查同层两份原始字节和目录伴随文件的位置。重新连接，用 Finder 回拷并核对标签、两类摘要及目录树。通过 SMB 清理样本，勿在挂载时直接修改底层目录。

可以给上述负载测试设置 `TIER_LAB_MOVE_MIB=96 TIER_MIXED_IO=1`。测试先写四个 32 MiB 文件，确认出现转存临时文件后，再用四个 SMB 客户端对直接写盘的共享执行 40 组写入、读取和删除。分别记录转存净速率和前台批次延迟。仅在前台批次都在转存期间结束、内容复核通过时比较不同限速。此选项限定为 TierFS 和 64 至 128 MiB/s。复制和回读复核都消耗限速额度。

### 实盘元数据与小文件对照

只在专用空白测试卷上运行，按上节独立核对挂载点和 UUID。以下命令假设已经在本地构建两个待比较的镜像，第二个标签可换为前一提交的本地镜像。使用同一份临时数据依次重建文件容器，每次均使用相同的临时账号和隔离网络。不要提供生产密码或改用正式共享。

```sh
docker build --target runtime -t lab-files:standard storage
docker build --target runtime-names -t lab-files:names storage
docker build --target integration -t mini-nas-storage:integration storage
TIER_NAME_HINTS=1 UNIFIED_VIEW=1 bash scripts/check-smb.sh
TEST_RUNTIME=lab-files:names TIER_META_COMPARE='lab-files:standard lab-files:names' \
TIER_METADATA_LAB=1 INTERNAL_APFS_LAB="$CACHE_MOUNT" CACHE_LAB_UUID="$CACHE_UUID" \
EXTERNAL_APFS_LAB="$DISK_MOUNT" DISK_LAB_UUID="$DISK_UUID" \
python3 -Bu scripts/check-files.py
```

- 先加 `TIER_META_SMOKE=1` 可只测 1,000 项。完整模式会在临时目录写入 111,000 个 4 KiB 文件。机械盘准备和清理可能耗时数分钟。父目录由容器在离线阶段建立，使两卷的 macOS 来源属性一致。若宿主应用与容器来源标记不同，跨层复制可能被拒绝。不能删除来源属性来追求速度。
- `LIST` 是读完目录的毫秒数，编号 0 为这一层首次枚举，1、2 为重复枚举。每次校验完整集合和数量。宿主和其他层可能已预热页缓存，测试不会清除宿主缓存。SMB 客户端使用一个持续连接。目录返回包含协议和属性处理，各层时间不能直接相减。
- `META` 记录随机属性查询、重复查询、不存在的路径、随机读、创建、改名、回读和删除。每个操作单独统计吞吐及 P50、P95、P99 微秒数。小文件创建包含 4 KiB 写入和关闭，不逐文件强制同步。测试读回逐字节比较。OrbStack 映射层仅作只读对照。通过 SMB 和 TierFS 新建的文件会走缓存优先路径。多客户端负载另用 `TIER_EXERCISE=1` 检查。
- `SERVER` 记录 SMB 阶段服务容器累计 CPU 秒和容器生命周期内存峰值，含页缓存。成员数、盘况、缓存、客户端和网络都会影响绝对值。至少交替测量两版，保留异常样本，单独报告冷启动和后台负载。

### 中文混排与机械盘删除

在实盘元数据测试的环境变量中增加 `TIER_META_MIXED=1`。名称包含简体中文、英文、数字及 emoji。测试在每个版本启动前预留两组各 512 个 4 KiB 文件。它们位于独占测试目录的机械盘分支中。两组分别经 TierFS 和 SMB 列出、抽样读取、逐项删除并验证目录为空。结果中的 `bulk-hdd` 对应此操作，`delete` 是每轮新建、改名、读回后删除缓存文件的对照项。批量删除仍然让服务端逐个执行用户操作，不会绕过 Samba 文件锁或直接修改底层树。短时数据含缓存，不能代表长期机械盘持续吞吐。

`storage/names/fold.py` 用 Unicode 16.0 的规范分解生成 `storage/tierfs/fold-table.h`。可在项目根目录复核生成物。构建 `runtime-names` 时还会用 Samba 库核对实际 C 映射。

```sh
docker build --target names-sdk -t lab-files:sdk storage
docker run --rm -i --network none lab-files:sdk python3 - < storage/names/fold.py | cmp - storage/tierfs/fold-table.h
docker build --target runtime-names -t lab-files:names storage
sh storage/tierfs/check.sh
```


## 更新 README 示例图

在安装了测试依赖和 Chrome 的独立副本中，先用 `captures=$(mktemp -d)` 创建临时目录，再用 `CAPTURE_DIR="$captures" node scripts/check-storage-ui.cjs` 生成多种尺寸的预览。核对其中的 `dashboard.png` 和 `folders.png` 后只更新这两张示例图。页面和接口均来自本地模拟，禁止用真实部署的截图替代。

## 网页审批与应用

在独立测试副本安装 app 依赖，构建上面的 `integration` 和 `runtime-names` 镜像。用 `TEST_RUNTIME=lab-files:names bash scripts/check-share-api.sh` 检查临时管理会话、二次确认、Samba 预览和队列。用 `TEST_RUNTIME=lab-files:names python3 -B scripts/check-web-apply.py` 验证首次发布、保留打开文件、取消等待、目录浏览重置等待、保留空闲挂载后改只读、拒绝离线盘、失败恢复、中断恢复、关闭最后一个导出与保留数据。脚本使用独立卷、合成账号和内部网络，不发布主机端口。物理盘识别由模拟槽位替代。用 `node scripts/check-storage-ui.cjs` 检查不同宽度下的确认、等待与自动刷新。

### 入队与日常验证

运行 `python3 -B scripts/check-requests.py` 验证定时任务实际命令行和子进程可领取请求。使用已构建的存储运行镜像运行 `bash scripts/check-share-api.sh`，验证初始默认值、修改开关的密码复核、日常操作放行及恢复密钥和改密保护。用 `python3 -B scripts/check-startup.py` 检查端口未发布、通配绑定和受控测试网络的区别。网页应用集成测试还要验证只读检查容器拒绝错误卷标记和同名目录。

### Docker 共享挂载与 SMB 保存诊断

在隔离测试机上构建与当前源码一致的 runtime-names 和 integration 目标，通过 TEST_RUNTIME 与 TEST_CLIENT 指定实验镜像标签。TEST_BROKER 指向仓库的 Docker CLI 代理镜像。本机需已缓存应用目录中 NGINX 和 Valkey 的固定镜像摘要。

```sh
node --test test/*.test.mjs
node scripts/check-storage-ui.cjs
TEST_APP_VIEWS=1 python3 -Bu scripts/check-web-apply.py
TEST_SAVE_COMPAT=1 python3 -Bu scripts/check-web-apply.py
```

应用实验使用独立随机项目、临时文件、账号和端口。它会将 Docker socket 交给受信任的本地测试代理，对测试项目创建、切换和重建容器，并在结束时清理测试卷。请先确认只使用本仓库受信任代码。该实验覆盖按应用隔离、共享只读、权限修改、SMB 上传与容器读取同一文件、在线转存、发布者崩溃、原生卷身份和 Valkey 内容保留。

保存诊断对可丢弃的文件检查最大权限、重新写入相同 DACL、仅改大小写、经中间名改名及一百次快速 SMB 改名覆盖。该诊断记录实际状态码，退出成功只表示收集完成。它不运行 Windows 的 ReplaceFileW，不能代替真机复测。


### Windows 保存语义回归

在 macOS 上的 OrbStack 运行 `scripts/check-windows-save.sh`。构建时安装固定版本的 smbprotocol 与 pyspnego 到临时客户端。运行时仅访问隔离项目的本地 smbd，使用新建的测试账号和合成文件。认证和文件内容不写进仓库。

1. 协商签名 SMB 3.1.1，请求文件租约并检查读写缓存保留、句柄缓存未授予。以 ReplaceFileW 文档列出的访问集合打开临时文件，查询并原样写回 DACL、覆盖目标，重复 30 次并核对正文。修改 DACL、只读账号写入以及真实占用时的覆盖必须被拒绝。
2. 再执行 300 次写临时文件、FLUSH、关闭、重新打开、替换、立即读取和逐字节比对。使用另一套 smbclient 做 100 次快速覆盖、30 次大小写往返和中文嵌套目录改名，核对底层目录项。普通 `TEST_SAVE_COMPAT=1` 模式仍可用于诊断旧版本。
3. `sh storage/tierfs/check.sh` 包括大小写事务的缓存文件、数据盘文件、双层目录中断点和恢复目标冲突。测试二进制专用的 CUT_CASE 不出现在正式执行路径中。
4. 真机需要单独复测 Windows 默认 ReplaceFileW、.NET File.Replace、连续保存、大小写改名和占用冲突。记录首次失败和重试结果。区分实际文件名和资源管理器缓存的显示名。另用 macOS 核对中文名、标签、资源叉、连续保存、转存和重新挂载。
5. 协议测试分别检查带 DH2Q 的临时文件重开和普通流水线。前者先打开源、查询并关闭目标属性、再覆盖，要求目标查询不排队。后者并发发送目标属性打开和改名，保留独立的延后调度测试。两条路径都不改变已打开文件的冲突判定。
6. Windows 真机用独立的空目录，分为立即回读 docx、立即回读 txt、不回读 txt 三组。固定目标和 ~draft.tmp，逐次新建、写入、Flush、关闭、MoveFileExW(1)，每组 100 次。记录原始 BOOL 和错误码，先计首次结果再重试。另用两个独立目录对比无干扰和并发短时属性查询（0x100080、共享模式 7、OPEN_EXISTING，立即关闭）。记录两线程发起和返回时点。默认 ReplaceFileW 与 MoveFileExW 的结果单列。
7. 对等价 Unicode 名称，分别测试不枚举、先枚举、枚举后精确查询两种拼写。记录等价名打开、原名删除及异名独占创建各自的状态。即使创建成功，也不代表先前的等价打开成功。客户端的本地名称缓存可能影响结果，不能从某一层缺失的日志推断请求未到达服务器。
8. 在 Windows 上运行 `python scripts/windows-directory-leases.py "<已连接的专用 UNC 测试目录>"`。它在指定目录中新建随机子目录，保留 30 组测试文件并向标准输出写 JSONL。A 不枚举，B 先枚举，C 再精确搜索两种拼写。脚本检查原拼写枚举、等价打开、删除、独占创建、最终拼写和字节内容。C 的另一拼写 FindFirstFileW 搜索结果单独记在 search[1]，不计入 CreateFileW 打开成绩。精确搜索可能由客户端将通配枚举结果按码位过滤。
9. 在一次性 Test 环境分别反复枚举只含英文、常用中文、emoji 和含重音字母的目录，核对返回项不重不漏。若已启用限定路径诊断，按目录和打开请求编号核对 dir_recall。未授予目录读租约时不要求出现通知。检查共享上的其他 Windows 连接、Apple 客户端和常规目录不受额外回收影响。


补充的 SMB 3.1.1 回归在同一目录重复使用固定的 ~draft.tmp。客户端发送 DH2Q 及 RWH 租约请求，同时核对普通数据文件仍可得到 H 位。三组各 100 次刷新、关闭、替换，覆盖立即回读和延迟回读。另测禁止删除的两种共享模式、字节锁及相邻字节、WRITE_OWNER 拒绝、双向 NFC/NFD 等价打开后不读正文就关闭、删除及立即独占重建。目录对照分为不枚举、普通枚举和附加精确名称查询。独立的 60 个目录做 120 次大小写往返。还在临时 APFS 映射上检查使用不同等价父目录拼写的改名，并确认诊断事件限于测试范围。

补充回归还覆盖 20 次 NFC/NFD 父路径交叉拼写的 SMB 大小写改名、60 次并发属性查询与覆盖（含复合请求）、已存在的句柄冲突和别名读取的租约位。检查延后事件及实际改名，普通精确拼写仍应能获取 H。Windows 真机请另做枚举前后等价打开及删除重建两组对照。

### macOS 挂载目录与 Unicode 复测

在空的合成数据目录里运行以下命令。脚本只在新建的随机目录里创建样本，保留现场，输出为 JSONL。输出包含完整路径，请放在本机单独的结果目录。先核对挂载来源、端口、共享名和该实例独有的标记内容。对本地 APFS、原生 NetFS 挂载和可用的 Linux CIFS 挂载分别执行。libsmbclient 要另外测试，它不走内核挂载。

```sh
python3 scripts/check-smb-unicode.py "$LAB_DIR" > "$RESULT_DIR/native.jsonl"
python3 scripts/check-smb-unicode.py "$LAB_DIR" --groups C --listed-control > "$RESULT_DIR/listed.jsonl"
```

- 默认每组每方向 30 个样本，交替创建 NFC 和 NFD。A 不枚举，B 先枚举，C 先枚举再分别查询两个名称。以等价名只读打开后立即关闭，按原拼写删除，删除成功才以另一拼写独占重建。每一步保留首次结果。不重试、不覆盖，失败后仍会独立核验可见文件。
- 分开统计原始目录项数、正文数量、实际码位与内容。仅有一份正文和对应的 AppleDouble v2 文件头时，允许通过逻辑文件检查。该检查不验证资源叉和标签。另做 Finder 简介、快速查看、完整伴随文件摘要、转存及重连验证。任一操作异常或内容不符会使整批返回非零，仍需分别统计各步骤及未执行数。
- `--listed-control` 是全新 B/C 样本的独立对照，删除时沿用唯一枚举出的正文名称。它仍会查两个名称，因而另一拼写的 stat 可能单独失败。不要在真实目录自动改拼写重试删除，或让服务端用旧名称重定向到另一个文件。
- 另用独立 SMB 客户端在 Mac 读过原件后改名。比较 Mac 重新枚举后直接打开新名、先 stat 再打开两种路径，分别核对客户端传入的名字、Samba 实际收到的名字和文件内容。枚举成功不能证明新路径可读。未看到某个 VFS 回调也不能单独证明客户端没有发请求。

### 交替目录与小文件

在隔离的、已经挂载的合成测试目录运行。每轮创建一个随机目录，按顺序测试单个目录和四个目录交替访问。每个新文件为 4 KiB，独占创建、写入、fsync、关闭，改名后逐字节校验并按实际拼写核对枚举。只删除本轮创建且已通过校验的测试文件，保留初始样本。失败后保留现场。JSONL 记录每秒操作数及 P50/P95。使用多轮对照时加 `--mixed-first` 交换顺序。

```sh
python3 scripts/check-smb-small.py "$LAB_DIR" --seed 1000 --count 80
```

用两个不同的临时服务对照相同数据量、后端、账号权限、签名、网络路径和客户端缓存策略。不得把回环缓存命中的速度当作物理磁盘或局域网吞吐。同时执行 `storage/tierfs/check.sh` 中的七目录并发测试，确认摘要淘汰、父目录改名、规范等价名和大小写别名均不会造成错误的缺失结果。

### 目录通知、源截短与主机审批

- `scripts/check-windows-save.sh` 通过私有 SMB3 连接运行双监听器回归。分别检验旧名立即复用、延迟复用、仅改名、真实删除、复用后删除、跨目录移出后复用以及不复用。保留监听的静默观察期，不能在收到首对改名通知时提前判定成功。
- `scripts/check-files.py` 在隔离的 Team 共享中检测实际暂存文件出现，再把第一份 16 MiB 合成源截短至 4 KiB。要求该项 changed，同批第二份文件到达目标，下一轮发布第一份的最新版本。独立 TierFS 测试构建另注入源读取和目标写入故障，覆盖异常 EOF、回放和摘要不一致。
- `python3 -B scripts/check-guard-read.py` 与 `node --test test/shares.test.mjs` 检查审批读取边界。持续缺失、损坏或身份异常不可使用缓存继续运行。
