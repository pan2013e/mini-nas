# APFS 直写与 Docker Samba

文件服务通过 OrbStack 的目录映射访问已绑定的 MiniNAS 数据盘。账号卷、管理中心、SMB3 签名、磁盘 UUID、卷标记及宿主心跳仍然有效。未启用 SMB 的目录不会出现在共享列表。应用自行通过 Compose 挂载私有子目录，建议使用 create_host_path 关闭自动创建。应用直接挂载不受 Samba 的授权或断盘监测控制。

## 部署与维护

在项目根目录构建 `docker build --target direct -t mini-nas-storage:direct storage`。Samba 版本必须与本地 VFS 模块和通知补丁匹配。先在隔离环境验收，保留上一版配置和镜像。旧版含分层目录的站点须先完成数据核对及迁移。存在未决转存、未确认写入、非直写策略或依赖旧挂载的应用时，不可直接切换。

管理中心提交目录变更后，宿主机校验数据盘和策略。仅追加一个普通目录，服务已运行、所需磁盘已经挂载、现有授权保持不变时，可在原容器内创建目录。文件服务逐项核对旧路径、目录身份与配置前缀，验证新配置，再通过 smbcontrol 加载并回报已发布列表。跨盘、备份资源变化、旧目录重新接管、修改或移除已有共享走原有空闲检查。宿主任务保留硬盘核验及手动备份功能。

使用 `python3 -B host/storagectl.py status` 查看磁盘。切换版本前先结束写入。已有直写站点可用 storagectl.py 的 stop 和 recover 停止并按已批准策略恢复。不要使用全项目 --remove-orphans，控制台和文件服务共用项目名。数据卷与账号卷需要另行备份。

## 兼容性验证

Samba 的 tiernames 模块提供 Mac 客户端文件 ID 适配、Windows 保存行为和扩展属性处理。底层文件系统仍为 APFS，不需要 TierFS 或缓存卷。依赖 TierFS 的名称提示和断线上传标记不再提供。中文、Finder 标签、资源叉、文件改名与重用旧名应在独立文件夹验证。部分 macOS 客户端在混用 NFC 与 NFD 拼写时可能出现找不到文件。可试用 scripts/mount-macos-share.command 为单次挂载指定 nomdatacache，代价是更多元数据请求。

运行 `node --test test/*.test.mjs` 和 `python3 -B scripts/check-web-apply.py` 测试目录策略、在线新增和中断恢复。安装 Python 的 smbprotocol 后，运行 `python3 -B scripts/check-direct-smb.py` 验证临时 Samba 服务器上的 SMB3 读写、只读、未导出目录、持续打开文件及卷身份变化。测试使用独立数据和临时账号。旧版带 TierFS 的实验请在 aa19ce8 对应的隔离环境复现。

## 共享目录标识与故障恢复

Samba 运行期间，监控进程持有数据盘根目录和每个已导出目录的只读文件描述符，包含在线新增的目录。每次检查比较已打开目录和实际路径，拒绝替换、符号链接和失效挂载。这样可以避免 VirtioFS 回收空闲目录的 Linux 标识。不要在硬盘底层直接删除或替换已共享的目录。

站点配置 local/storage.json 启用 autoRecover 后，存储启动和策略应用成功时会记住授权。登录后的宿主任务定期检查容器状态。异常退出后会核对策略、状态卷、磁盘 UUID、卷标记和 APFS 目录身份。核验通过后才尝试启动，上限为连续三次，稳定运行五分钟后恢复重试额度。目录或硬盘被替换时，先核实数据与授权，避免直接强制启动。主动维护时用 `python3 -B host/storagectl.py stop` 暂停自动恢复，用 `python3 -B host/storagectl.py recover` 重新核验已有目录并恢复服务。仅在 Docker 页面停止容器可能被宿主任务重新启动。
