# 服务与应用管理

只能部署在受信任的私有环境。网页不能直接执行 Docker 命令。broker 仍拥有高权限 Docker 控制能力，挂载 socket 的只读标记不限制 Docker API。不要将它的 Unix socket 暴露给其他应用。

## 初装与升级

创建默认关闭。宿主管理员可将 deploy/launch.example.json 复制到 local/launch.json，或者将同一内容作为站点清单的 launch 项，供 scripts/site.py prepare 和 capture 复用。旧部署的私有设置不会被覆盖。启用前先设置独立 root 密码。在受信任的 Mac 终端按固定摘要准备批准的镜像。

```sh
node --input-type=module -e 'import {builtins} from "./app/launch.mjs"; for (const t of builtins) console.log(t.image)' | while read -r image;do docker pull "$image";done
docker compose build broker
docker compose up -d --no-deps --no-build --force-recreate broker api web
```

切换会重置管理会话。部署控制域名、地址、保护项目及模板均来自本机配置，业务容器不依赖管理页面存活。修改模板后需要重建 broker。templates 缺省采用 IT-Tools、NGINX 静态站点、Valkey。可参照 app/launch.mjs 内置条目，在 launch.json 内用 templates 数组替换目录。只列审核过的公开镜像，使用仓库名加 sha256 摘要。不要包含密码、私有令牌、任意 shell 脚本或不可信镜像的启动参数。镜像需支持非 root、只读根和非特权端口。默认前缀 console-app，TCP 端口范围 20000–29999。expose 默认为空，仅允许 127.0.0.1，受信任网络可显式选择添加 lan 或 tail，地址来自 LAN_IP 和 TAIL_IP。默认值保持本机，Valkey 只允许本机。端口以 HTTP 或原应用协议提供，不继承管理中心认证。不得将新应用默认发布到公网。不需要单独网络访问的内置模板仍可通过各自的桥接网络向外连接。

## 网页功能

「服务 → 创建容器」提供模板、名称、端口、范围、CPU、内存、重启策略和时区。点击预览后可下载生成的标准 Compose JSON，也可保存浏览器内的表单模板。只有受限表单模板 JSON 可导入。不能直接执行上传的 Compose、构建指令或 shell。「我的模板」保留在当前浏览器，最多 20 条。不要将敏感信息填入非密码字段。

由 broker 生成一个独立的单服务项目，使用独立网络、非特权身份、只读根文件系统、资源限制和日志轮换。按模板分配专用 Docker 卷，拒绝任意主机路径、未经授权的共享、其他项目的卷或网络。浏览器不能指定宿主机、镜像指令、标签或卷名。托管记录最多 40 条，同时有效项目最多 12 个。操作不绕过管理中心的项目保护名单。宿主管理员直接使用 Docker 仍可能改变或删除资源。

所有变更都需要有效 root 会话，默认再次输入密码。常规设置可关闭日常操作的二次验证。每次创建和重建后默认锁定。受保护的托管应用可从详情或「Docker 资源」提交解除保护。解锁后可以启停、修改、回退上次配置或移除。创建和更新仍绑定到已预览的配置，票据有效 5 分钟。预检 Docker 端口、名称、资源归属、版本和镜像，并在启动后检查进程状态和实际端口映射。这不保证应用业务功能已完全就绪。失败时尝试恢复原配置，不回退数据库。中断且状态不明确时阻止继续修改，必须用本机 Docker 核对实际容器、网络、卷和配置记录。

移除应用保留配置与卷。镜像、端口和原专用卷符合要求时，可恢复应用。不要运行无差别 Docker 清理。独立卷 managed 挂载到 broker 的 /managed，保存 state.json、上版配置和各项目 Compose 文件。它和应用数据卷需另行备份，现有管理中心配置备份不包括这些卷。更换电脑前保留专用卷、导出的 Compose 和受限模板。导出的 Compose 适合独立恢复，通过外部命令创建的项目不会被网页自动接管。

## 应用存储

「服务 → Docker 资源 → 卷」列出每个本地命名卷、使用它的容器、容器内目标和读写权限。这些卷由 OrbStack 管理，实际位置在其 Linux 虚拟机内，不对应 APFS 目录。一个卷被多个容器使用时会分别列出。已有 Compose 项目只读展示，不能用管理中心接管。数据库、Valkey 持久化文件和需要原生 Linux 语义的工作负载建议保留原生卷。

文件服务切换为直接访问 APFS 后，目录由 Compose 管理。管理中心仍可查看容器和卷。旧版 TierFS 挂载授权不再生成新应用挂载。现有 Compose 映射和 SMB 用户权限彼此独立。参见[直写存储](direct-storage.md)。
