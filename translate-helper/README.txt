Kikoeru 字幕翻译 helper
========================

用途
----
给 Kikoeru 详情页的「翻译本目录」按钮提供本机接口，调用：
<Faster-Whisper 目录>\运行(翻译)(GPU).bat

启动
----
首次使用先复制配置文件，再填写本机路径：
  copy config.example.json config.json

手动启动（调试用）：双击 start-helper.bat，保持窗口打开。
默认三个子服务全部仅监听本机回环地址（127.0.0.1:28900 / 28902 / 28904），不向局域网或公网暴露端口，统一由 Kikoeru 容器经 /api/helper* 同源代理并校验 helperProxySecret。

自动启动（已安装）
------------------
Windows 计划任务：
  Kikoeru Translate Helper

- 触发：当前 Windows 用户登录后 15 秒；
- 动作：直接运行 node.exe watchdog.js，不使用 PowerShell，也不会生成 .ps1；
- 每 30 秒检查 /health，helper 挂掉会自动重新拉起；
- helper 已经在运行时不会重复启动；
- 重新注册：双击 install-autostart.bat（Node 脚本生成任务 XML）；
- 注销：双击 uninstall-autostart.bat。

这样 Kikoeru 仍由 Docker 的 restart: unless-stopped 随系统启动，
翻译 helper 跟随 Windows 用户登录启动（需要当前用户的 GPU/桌面会话）。
改用 Node watchdog 是为了避免杀毒软件把内联 PowerShell watchdog 误判为 TrojanDownloader/PS.NetLoader。
如果杀毒软件报告 install-autostart.ps1：当前版本不会创建该文件，请先确认隔离区文件来源。

查看/管理：
  schtasks /Query /TN "Kikoeru Translate Helper" /V /FO LIST
  schtasks /Run   /TN "Kikoeru Translate Helper"
  schtasks /End   /TN "Kikoeru Translate Helper"

浏览器与网关访问
----------------
浏览器永远不会直连 28900 / 28902 / 28904 端口；所有请求统一通过 Kikoeru Web 端口下的
/api/helper、/api/helper-books、/api/helper-telegram、/api/helper-recordings 同源转发。
helper 除 /health 外的所有路由均强制校验 x-kikoeru-proxy-secret（与 Kikoeru 容器的 HELPER_PROXY_SECRET 一致）。
watchdog 运行日志保存在 translate-helper/logs/*.log（单文件超过 5MB 自动轮转）。

接口
----
GET  /health
GET  /api/translate/status
POST /api/translate        {"workId": 123, "folders": ["子目录", "孙目录"]}
POST /api/translate/cancel

全面汉化（本地混元翻译模型）
--------------------
只翻译日语内容；标点、数字、英文、空格由服务端按原文恢复，
不会把「」改成“”，不会把、改成，，也不会改变省略号数量。
前端只提交当前视口和约 1.5 屏范围内的文本；滚动后才继续，
不会把整个作品库一次性排入后台。
模型若把日文翻成整句英文，会重试中文提示；仍失败则保留日文，不展示英文。
译文会检查残留假名、整句英文和原文未变；命中后重试一次。仍失败则不写入缓存，下次请求会再次尝试。
音轨名中的トラック按 track/音轨处理，不按卡车的词典义翻译。
还会检查拒绝回答、粤语用字和日文汉字；命中后会把原文+初稿返回模型重译一次。
模型复述“你上次…/质检退回…”等提示词说明时，也会判定无效并改用普通翻译请求。
已是简体中文的行会直接原样返回，不调用模型；`・`、`ー` 属于标点，不计入日文假名检测。

菜单中的「全面汉化」会把作品标题、社团、音轨名和字幕，声优名和标签保持原文
交给本机 LM Studio 的 hy-mt3-1.8b 专业翻译模型翻成简体中文，不访问任何在线翻译服务。

使用前：
1. 在 LM Studio 中加载 hy-mt3-1.8b；
2. 启动 LM Studio 的本地服务器（默认 31234 端口，OpenAI 兼容接口）；
3. config.json 中的 llmBaseUrl / llmModel 保持与 LM Studio 一致。
   失败重译使用同一个混元模型，以质检退回提示重新生成；不加载其他模型。

接口：
GET  /api/zh/status
POST /api/zh/translate    {"texts": ["夏の日", "..."]}
POST /api/zh/prefetch     {"texts": ["...", "..."]}

POST 返回：
{"ok":true,"translations":["夏日", "..."]}

翻译缓存位置
--------------
写入 Kikoeru 的 sqlite 缓存目录，而不是每个音声作品文件夹：

  ./sqlite/zh-cache.sqlite3

容器内对应：
  /usr/src/kikoeru/sqlite/zh-cache.sqlite3

表结构：
  zh_text(source TEXT PRIMARY KEY, translated TEXT, updated_at INTEGER)

这样不会改动 <你的音声库目录> 下的原始音声目录，也不会污染扫描器/文件监控。
Kikoeru 本身也把 AI 歌词等派生数据放在 sqlite（lyricFolderDir）中，遵循同样结构。

页面退出后继续汉化
------------------
前端会在离开页面（SPA 导航、pagehide、切到后台）时，把本次页面中尚未处理
的文本通过 /api/zh/prefetch 提交给 helper。helper 立即返回 202，然后在
后台继续调用 LM Studio 翻译并逐条写入 zh-cache.sqlite3。
因此关闭页面、切换 SPA 页面不会中断已经提交的汉化任务。
再次进入页面时，/api/zh/translate 会直接读缓存，不再重新调用模型。

字幕翻译也写入同一张文本缓存表；不会改写磁盘上的原始字幕文件。
如果 LM Studio 端口或模型名不同，修改 config.json 中的：
  llmBaseUrl, llmModel, llmTimeoutMs, zhCachePath

行为
----
- 递归检查当前目录；已有完整字幕（.srt/.lrc/.vtt/.ass/.ssa）时直接提示无需翻译，不覆盖。
- 没有字幕且有音频时，启动 GPU 翻译模式。
- 字幕翻译任务串行执行；已有任务（或检测到本机有其他外部 Faster-Whisper 进程运行中）时再点“翻译本目录”会自动加入队列等待，不再误报 409 BUSY。
- 不同浏览器会话共享一条 FIFO 队列；状态默认返回当前会话自己的任务与队列位置，取消只作用于自己的任务。
- 翻译进程通过隐藏的 PowerShell/cmd 控制台运行，不会弹出 cmd 窗口。
- 进度来自 Faster-Whisper v1.10 的 latest.log（兼容当前文件、智能 VAD 分段、时间戳进度与写入阶段）；自动识别日志清空与外部进程覆写串台，并结合目录内已生成的字幕文件做周期性磁盘进度兜底。
- 运行中任务会持久化到本地 .active-translate-job.json（不入库）；helper 意外重启后若对应翻译子进程仍在运行，会自动重新接管并恢复前端进度显示。
- 预估剩余时间会随进度更新；开始阶段显示“预计剩余计算中…”。
- 翻译完成后，详情页会自动重新加载并关联新字幕。

注意
----
- 自动启动是“用户登录时”而不是 Windows 内核启动时；这是为了保留当前用户的 NVIDIA/桌面会话。
  如果机器会开机自动登录，效果等同于随系统启动。
- 不要把 28900 端口暴露到公网。
- 只允许翻译 config.json 中 libraryRoots 映射到的作品目录。

asmr.one 收藏夹同步（asmrone.js）
---------------------------------
挂载在 server.js（28900）的 /api/asmrone/*，由 Kikoeru 容器经
/api/helper/api/asmrone/* 鉴权转发，按 x-kikoeru-user 隔离各账号数据。

数据位置：
  ./sqlite/asmrone.sqlite3
封面缓存：
  <coverRoot>\asmrone\<workId>.jpg

接口：
GET  /api/asmrone/status
POST /api/asmrone/login          {"name": "...", "password": "...", "apiBase": "auto"}
POST /api/asmrone/logout
POST /api/asmrone/settings
POST /api/asmrone/sync
GET  /api/asmrone/sync/status
GET  /api/asmrone/playlists
GET  /api/asmrone/playlist-works?id=<playlistId>&scope=all|local|remote
GET  /api/asmrone/cover/<workId>

说明：
- 登录只换取 JWT Token 存入本机 sqlite，不保存明文密码；
- 同步时自动匹配本地 db.sqlite3 的 t_work，将进度/评分写入对应用户的 t_review；
- 默认复用 config.json 中的 nhentaiProxy 作为出站代理。

TG 失效链接自动跳过（telegram.js）
---------------------------------
- 新增 tg_skipped_links 表，按 (owner, link_key) 记录确认失效/已删除/404/410/无权限/无图的源链接；
- 后续「扫描收藏」会自动跳过已标记链接，不再重复下载报错；临时网络故障仍保留重试机会；
- 手动单链导入仍会尝试抓取，成功后自动解除跳过标记；
- 图片下载支持 .part 原子写入与单页断点续传。

管理后台成员数据大小统计（user-storage.js）
-------------------------------------------
接口（仅 administrator 可访问）：
GET  /api/admin/user-storage
POST /api/admin/user-storage/refresh

- 只读读取数据库，异步增量扫描音声、本子、TG 本子与录播磁盘占用；
- 缓存写入 ./sqlite/storage-cache.sqlite3，启动后自动预热；
- books / tg_books 按 owner 统计，共享音声库与录播目录归属主管理员。

录播纯音轨按需提取与扫描优化（recordings.js）
---------------------------------------------
- GET /api/recordings/media?id=...&ext=...&audio=1：当视频录播无独立音频版本时，按需通过 ffmpeg 提取 .m4a 纯音轨（AAC/MP3/ALAC 无损流复制，其余转 AAC 192k + faststart）并缓存到本地 LRU 缓存目录（默认上限 3GB / 40 个文件，可通过 recordingAudioCacheRoot / recordingAudioCacheMaxBytes / recordingAudioCacheMaxFiles 配置）；
- 扫描自动忽略 .tmp/.part/.ytdl/.f*.ext/.merging.* 等下载或合并中的临时文件，支持 recordingAliases 最长前缀子串匹配与长文件名安全截断去重。

凭据静态加密与多线路自动无感切换
--------------------------------
- 凭据静态加密（http-common.js）：首次启动自动在本机生成 .credentials.key（不入库），对 SQLite 中保存的 nhentai API Key/Token、Telegram Session/API Hash、asmr.one JWT Token 自动进行 AES-256-GCM 静态加密（enc:v1:...）；
- 多线路自动无感切换（可选）：在 config.json 可选配置 lanOrigin / wanOrigin（以及可选 lanHttpsOrigin）后，前端结合离线缓存外壳（sw.js + 本地磁盘缓存）自动识别家庭网络切换内网直连；处于内网时 0 定时轮询，按请求/流媒体超时（2.2s~2.5s）页内秒切公网并自动重试续播；处于公网前台时通过操作顺带+低频扫描自动回切内网，并对 iOS 桌面独立 WebApp（standalone）提供防越域弹窗保护，前端与公开接口零服务器地址暴露。
