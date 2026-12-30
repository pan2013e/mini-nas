# 为 Jellyfin 自动整理下载目录

主机上的可选服务在本地 SSD 生成电影和电视剧两棵目录树。它只读取下载目录，写入的是指向原文件的绝对符号链接。Jellyfin 负责取得海报、简介和剧集信息，下载客户端始终保留原路径。不要把生成目录放在下载目录里，也不要把这两棵目录用作下载目标。

## 设置

1. 使用 Python 3.13 独立虚拟环境安装 `guessit==3.8.0` 和 `watchdog==6.0.0`。只在 macOS 使用带 FSEvents 的观察器。可运行 `python -IB scripts/check-media-library.py` 做离线检查。
2. 将下面的示例保存在受保护的本机配置中，填入准确的挂载点、卷 UUID、下载完成目录和独立输出目录。输出目录必须专供整理器管理。不要把私人片单提交到仓库。
3. 先用 `python -IB host/media_library.py /path/to/organizer.json` 创建目录并核对 index.json，再用同一命令加 `--watch`。将常驻命令放进用户 LaunchAgent，开启 RunAtLoad、KeepAlive 和失败退避。给整理进程设置源卷只读限制。需要管理中心控制磁盘时，将作业 label 和界面名称加入本机 mount-control.json 的 agents。
4. 在 Jellyfin 里新建两个库，电影库指向输出目录下的 Movies，电视剧库指向 Shows。启用实时监控，首选中文，地区中国。停用原先指向整个下载目录的混合库以免重复。首次迁移前备份服务配置和数据库。路径变化会改变媒体条目 ID，已有播放记录的库需要先制定迁移方案。

```json
{
  "source": "/Volumes/Example/MiniNAS/Movies/complete",
  "mount": "/Volumes/Example",
  "uuid": "REPLACE_WITH_VOLUME_UUID",
  "output": "/path/to/managed-library",
  "movies": {},
  "series": {},
  "series_prefix": {}
}
```

## 运行方式

启动时核对原卷并同步一次。之后只处理 macOS 发送的文件变更事件，合并连续 10 秒内的变更，重新识别受影响的顶层文件或目录。空闲时只检查监听线程，不周期性扫描媒体盘。Jellyfin 监听生成目录，等待媒体库自身的更新延时后刷新。首次扫描需要较长时间。

- 电影按标题和年份放到 Movies 顶层。蓝光原盘保留为完整目录链接。隐藏文件、样片目录、指向其他位置的源链接和未完成的 .part 文件会跳过。
- 电视剧按剧名、Season 和 SxxExx 编排，支持常见下载命名、中文季集号和分季文件夹。相同集号的 PartA、PartB、Pure 保留为上、下、纯享三个可选版本，不会拼接视频。外置字幕应与视频同名并带可选语言后缀。
- 命名无法唯一识别时，可用本地 series 中的规范化剧名指定 title、year 和 id，或用 series_prefix 覆盖同系列的多个发行名。可选的 fileTitle 只改变文件链接的标题前缀，适合为已核对的特殊季配合本地 NFO 使用。movies 按源目录下的相对路径提供单片覆盖。覆盖配置变更后重启整理器。文件名中的季集号和发行年份不明确时仍有误判可能。
- 源文件被移走后，只清理由索引记录且目标仍一致的链接。磁盘身份不符、输出被替换成普通文件或遇到意外目录时停止处理，不删除原文件。不要从播放客户端执行删除操作，建议对源媒体卷设置系统级只读保护。
