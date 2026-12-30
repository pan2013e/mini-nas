# 日志与本地统计

下面的路径以部署目录为准。管理中心的系统历史、Samba 的运行日志、TierFS 的计数器和文件恢复记录各自独立。只为排查温度、吞吐或任务结果时，不需要复制账号库、状态卷、整个部署目录或凭据。

## TierFS 快照

在部署目录中运行以下命令。只查询已运行的文件服务，不启动共享、不创建卷、不发起转存，也不强制刷新。

```sh
python3 -B host/storagectl.py metrics
```

- `not-approved` 表示没有审批清单，`disabled` 表示审批没有开启统计，`stopped` 表示文件服务未运行。
- `running` 返回按共享名排列的 `snapshots`。命令在运行容器中根据发布清单关联名称，快照本身不写共享名。只有实际挂在 TierFS 上的已发布共享出现在这里。某项为 `null` 表示还没有可读快照。
- Docker 卷名为 `<项目名>_file_state`。容器内路径为 `/work/tierfs-<共享名 UTF-8 字节的 SHA-256 小写摘要>/metrics.json`。不要到机械盘或缓存卷的共享文件夹里寻找这个文件。

[TierFS 计数器](../storage/tierfs/stats.h)在文件系统进程内使用原子计数。每个挂载约五分钟覆盖一次快照，正常退出时再尝试写一次。先写同目录临时文件，再原子改名。文件权限为 0600，当前格式小于 768 字节。不会上传，也没有额外网络服务。进程重启后从零计数，首次覆盖前可能读到上次运行的快照。查看 `at`，不要把跨重启的差值当作吞吐。异常退出时最后几分钟可能没有记录。

| 字段 | 含义 |
|---|---|
| `version`、`at` | 格式版本、生成时的 Unix 秒数 |
| `reads`、`writes`、`written` | 读、写回调次数与成功写入字节数，不含读字节数 |
| `attributes`、`lists` | 属性查询及目录读取回调次数。一次目录浏览可能触发多次回调 |
| `open`、`direct` | 当前登记的打开文件句柄数、选择数据层创建的次数 |
| `moves`、`moved` | 挂载进程完成的转存次数和字节数 |
| `skipped`、`errors`、`sealed` | 挂载进程统计到的部分跳过、错误和封锁状态。调度器在发出请求前跳过的文件另见转存结果 |

它不记录用户名、文件名、文件内容或逐次访问明细，也不统计请求延迟分位数、逐文件删除数或所有系统错误。它不能证明没有故障或数据已经落盘。

单独运行 TierFS 默认关闭，显式设置 `TIER_TELEMETRY=1` 开启。受管文件服务首次审批默认开启。要关闭，在本机 `local/storage.json` 中把 `tierTelemetry` 设为布尔值 `false`，按[重新审批和启动流程](storage.md)生效。下次实际挂载时清除该视图的旧快照。未挂载的旧视图不会自动清理。名称加速由另一个开关 `tierNameHints` 控制。

## 运行与任务记录

| 位置 | 内容与保留方式 |
|---|---|
| `stats/host.json` | 最近一次主机采样，含已启用的存储、硬盘与本机服务状态 |
| `stats/drive-samples.json` | SMART 最新读数和最多 24 小时的温度历史 |
| `stats/guard/check.json` | 卷身份、采样时间和存在时的共享草稿摘要，供启动与运行核验 |
| `data/metrics.sqlite` | 运维历史。分钟、十分钟、小时三个粒度分别保留约 24 小时、7 天、30 天。旧版 `history.json` 可用于首次导入 |
| `data/audit.json` | 最近 500 条管理操作，包含操作对象等本地信息，不是 SMB 文件访问明细 |
| `data/notifications.json`、`data/incidents.json` | 最近 200 条通知、当前告警状态 |
| `storage-runtime/last-move.json` | 宿主控制器上一次有结果的在线转存汇总，按目录区分移动、占用、近期修改、冲突、隔离或未发布 |
| `data/share-apply/request.json`、`cancel.json` | 仅启用网页应用后使用，最后一份策略申请及取消标记，包含目录名和权限 |
| `stats/share-apply.json` | 当前请求状态、状态更新时间、结果消息及已发布的共享名称。管理审计中的提交成功仅表示申请被接受 |
| `storage-runtime/web-switch.json`、`web-reserved.json` | 切换中断时的旧策略与新建目录绑定保留记录。切勿手动清除 |
| `data/files-request.json`、`storage-runtime/last-backup.json` | 最近的手动目录备份请求和已领取请求的运行结果。十分钟未领取会过期 |
| `storage-runtime/policy/`、`storage-runtime/files.json` | 已批准的部署策略与 Compose 清单，不是可丢弃的日志 |

在部署目录查看管理组件标准输出。文件服务需已审批，项目名取自本机配置。Samba 自身的诊断也可能写到容器内 `/var/log/samba/`，容器重建后可能丢失。

```sh
docker compose logs --tail 100 api accounts
project=$(python3 -c 'import json; print(json.load(open("local/storage.json"))["project"])')
docker compose -p "$project" -f storage-runtime/files.json logs --tail 100 files
```

**不要清理状态卷来解决日志占用。** `binding`、`publish`、`replace`、`rename`、`incomplete-*` 等用于绑定身份、恢复事务和拦截不完整写入，有些包含相对路径。它们必须与数据一起保护。普通服务日志、任务结果和审计文件也可能含有路径、目录名或账号名，分享前先脱敏。


## 保存诊断窗口

此诊断与常规 TierFS 计数独立，默认关闭。仅供本机管理员在已有授权的、可丢弃的测试路径下关联 SMB VFS 事件。需要 tiernames 模块。用实际的共享名替换示例中的 Test，操作前核实文件服务容器名称。

```sh
docker exec nas-files-1 python3 /storage/save_trace.py arm --share Test --folder Windows-Test
docker exec nas-files-1 python3 /storage/save_trace.py report
docker exec nas-files-1 python3 /storage/save_trace.py clear
```

- arm 生成随机相对路径，既不创建共享文件也不修改 SMB 授权。返回的时间为 UTC。24 小时内首次命中该精确路径开始记录，最多 20 分钟且不超过约 16 MiB。测试路径及下面的文件必须只含合成内容。配置及记录位于容器内 /run/samba 的临时文件系统，清除或重建容器后消失。窗口结束会停止追加，已有数据保留到清除或重建。
- report 输出逐行 JSON，含 UTC 微秒、进程、事件类型、可获得的 MID、句柄号、访问掩码、共享模式、租约、状态和测试目录相对名称，保留 Unicode 拼写。访问掩码、共享模式、状态和 flags 用十六进制表示。create/internal 的状态是 NTSTATUS，其他事件为 errno。create 的 flags 低字节为创建方式，0x100 代表申请持久句柄，0x200 代表临时文件，0x400 代表重连或特殊持久化请求，0x800 表示识别出符合别名检查的全共享读取。defer 代表延后处理一次属性打开，可用 MID 关联后续 create。没有 VFS 记录只能说明未观测到相应回调，不能据此断定客户端没有发出请求。请求和授予的租约位 R/H/W 分别是 1、2、4。
- 只记录指定测试子树的 VFS 元数据，不读取文件正文或凭据。fdclose 是底层文件描述符关闭，不一定等于客户端发出的 SMB CLOSE。Samba 可能在调用 renameat 前拒绝操作。查找回退时也可能短暂出现 ENOENT。日志非阻塞且有长度和容量上限，可能丢弃事件。日志缺失本身不能证明请求从未上网。需要结合客户端原始 BOOL、LastError、时间、SMB 命令及返回状态。

## 首页与机械硬盘

在站点配置启用 `host.live` 或运行 `python3 -B host/install-stats.py --live`。后台每两秒计算活动网卡收发速率。界面以十进制 Kbps、Mbps 显示网络吞吐量，1 Mbps 等于每秒 125,000 字节。磁盘读写仍以字节计量。采样中断或计数器回退会丢弃无效区间。首页按控制台保存勾选和排序，折线复用最近一小时的资源历史。运维列表每页 15 条，可切换筛选范围。过时的检查项从通知中移除，审计记录保留。

只有点击「计算大小」才会递归遍历该共享目录，一次执行一个任务。只读临时容器不联网，不读取文件内容，不跟随符号链接，硬链接按 inode 去重。结果是普通文件逻辑大小合计，受 APFS 克隆、压缩和稀疏文件影响，可能与卷实际占用不同。星号表示跳过了部分条目。结果按共享策略版本缓存在系统盘，点击结果可更新。超时、目录变化或校验不通过时统计失败。

主机从内核计数器判断最近是否有读写，空闲时推迟 SMART 采集并标注上次时间。卷在线检查、共享守护与异常恢复保留，无法保证驱动器进入休眠。其他应用的媒体索引与文件监听需要分别配置。

## 远程触摸的验收边界

在 macOS 27 及以上可读取 [NSScreen 的触摸能力](https://developer.apple.com/documentation/appkit/adopting-gesture-recognizers-in-your-app)。也可用系统工具查看标记为 Digitizers / Touch Screen 的设备。以下两项只读检查不会发送输入。

```sh
swift -e 'import AppKit; for s in NSScreen.screens {print(s.localizedName,s.touchCapabilities.contains(.multiTouch))}'
hidutil list --matching '{"PrimaryUsagePage":13,"PrimaryUsage":4}'
```

屏幕可以声明支持多点触摸，但这项能力不保证第三方能够向它写入触点。[CoreHID 虚拟设备](https://developer.apple.com/documentation/corehid/hidvirtualdevice)的创建和输入报告属于另一条路径。排查时分别验证虚拟设备构造、显示器关联和应用接收，记录系统日志及[应用签名能力](https://developer.apple.com/documentation/bundleresources/entitlements/com.apple.developer.hid.virtual.device)。若构造失败，用无键鼠用途的厂商自定义设备作对照。两者均失败时，不能仅凭错误码推断是触屏描述符的问题。

系统多点触摸的验收应在单独的测试应用中，使用 AppKit 手势识别器确认同屏两个独立直接触点的开始、移动、结束和取消。还要验证缩放、旋转和断线释放。鼠标、像素滚动或网页本地缩放均不满足这项验收。现有输入助手只接收限定的文本和滚动指令，不允许客户端发送原始 HID 报告。
