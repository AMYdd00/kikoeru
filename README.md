# Kikoeru 自托管音声媒体库（定制版）

一个面向 DLsite 同人音声收藏的 self-hosted 媒体库。项目基于 Kikoeru 后端，使用原生 HTML/CSS/JS 重写了前端，并额外提供本地模型全面汉化、Faster-Whisper 字幕翻译和 Windows 计划任务守护。

- 仓库：<https://github.com/<your-account>/kikoeru>
- 前端静态资源版本：`v92`
- 许可证：GPL-3.0

---

## 1. 项目简介

Kikoeru 原本是一套用于管理、检索和播放 DLsite 音声作品的自托管服务。本项目在保留后端扫描、元数据、SQLite 数据库和认证能力的基础上，重做了 Web 前端，并加入：

- Apple Music 风格的全屏播放器和 Mini 播放器；
- 可拖动进度条、播放缓冲/缓存分段显示；
- 首页点击标签进入搜索结果后，返回会恢复首页原来的滚动位置，而不是回到顶部；
- 作品详情页、全局搜索、我的收藏、管理后台；
- 本地 Faster-Whisper 字幕翻译；
- 本地 LM Studio 全面汉化；
- 汉化结果持久化缓存，页面关闭后仍可由服务端继续完成。

所有翻译都使用本机模型，不依赖在线翻译服务。

---

## 2. 主要功能

### 媒体库

- 扫描本地音声目录并写入 SQLite；
- 作品封面、社团、声优、标签、发售日、销量、评分；
- 瀑布流首页、无限滚动、排序；
- 全局关键词/标签/声优搜索；
- 作品详情页目录浏览、音轨列表、字幕关联。

### 播放器

- 全屏 / Mini 双形态播放器；
- Apple Music 风格封面、标题、进度条和控制栏；
- 拖动进度条时显示缓冲区间；
- 播放缓存以浅色分段显示；
- Media Session、后台播放、跨标签页互斥；
- 封面飞行动画、滑动收起、播放按钮反馈；
- 歌词/字幕显示、最小化字幕翻译进度圈。

### 我的收藏

- 全部 / 想听 / 在听 / 已听 / 重听 / 搁置筛选；
- 响应式卡片网格；
- 封面、标题、社团、发售日、RJ 号、声优、标签、评分、进度；
- 加载骨架、空状态、错误重试；
- 请求竞态保护。

### 菜单与搜索

- 侧边菜单支持点击遮罩外任意位置关闭；
- 菜单入口点击后自动关闭；
- 标签搜索有独立的大标题搜索结果头部；
- 标签搜索使用独立 URL，返回/刷新不会丢失结果；
- 搜索结果数量、返回按钮。

### 字幕翻译

- 详情页“翻译本目录”按钮；
- 调用本机 Faster-Whisper GPU 流程；
- 隐藏 PowerShell/cmd 控制台；
- 实时进度、预计剩余时间；
- 完成后的翻译字幕关联到播放器。

### 全面汉化

- 菜单开关；
- 本地 LM Studio 的 `hy-mt3-1.8b`；
- 翻译作品标题、音轨名、文件名、目录名、播放器标题和字幕；社团、声优名和标签保持原文；
- 简体化已有中文；
- 标题/音轨优先，小批次增量更新；
- 彩虹扫光动画、加载提示；
- 命中缓存时仍显示开关效果；
- 译文持久化到 SQLite 缓存；
- 离开页面后服务端继续翻译未完成任务。

---

## 3. 技术架构

```text
浏览器
  │
  ├── 原生 HTML / CSS / JS（dist-new 源文件，dist 运行时目录）
  │      ├── SPA 路由
  │      ├── 瀑布流 / 收藏 / 管理后台
  │      ├── 全屏 / Mini 播放器
  │      └── 全面汉化前端队列
  │
  ├── Kikoeru 后端（Node.js / Express / SQLite）
  │      ├── 扫描与元数据
  │      ├── 认证 / 收藏 / 播放记录
  │      ├── 媒体流
  │      └── 字幕任务接口
  │
  └── translate-helper（Node.js，端口 28900）
         ├── Faster-Whisper 任务封装
         ├── LM Studio OpenAI 兼容接口
         ├── 内存 + SQLite 翻译缓存
         └── 后台预翻译
```

### 为什么翻译缓存放 sqlite

原始音声、字幕和封面属于用户媒体文件，不应该被应用写回。Kikoeru 自身也把 AI 歌词、转码等派生数据放在 `sqlite` / `lyricFolderDir`，因此全面汉化缓存遵循同样结构：

```text
./sqlite/zh-cache.sqlite3
容器内：/usr/src/kikoeru/sqlite/zh-cache.sqlite3
```

不会写入 `<你的音声库目录>\<作品目录>`，也不会改写原始字幕文件。

---

## 4. 目录结构

```text
kikoeru-source/
├── api.js                     # JWT / 路由挂载
├── app.js                     # Express 入口、SPA history fallback
├── auth/                      # 认证
├── config/                    # 后端配置
├── database/                  # SQLite schema、迁移、查询
├── filesystem/                # 扫描、目录、字幕关联
├── routes/                    # API 路由
├── scraper/                   # 元数据抓取
├── utils/                     # 工具函数
├── dist-new/                  # 本项目自定义前端源文件（纯 HTML/CSS/JS）
├── dist/                      # 可直接部署的运行时前端，与 dist-new 同步
├── translate-helper/          # 本地翻译 helper
│   ├── server.js
│   ├── config.example.json
│   ├── install-autostart.js
│   ├── watchdog.js
│   └── README.txt
├── docker-compose.yml
├── Dockerfile
├── package.json
└── README.md
```

> `frontend/` 是上游 Quasar 前端源码，和本项目实际使用的 `dist-new/` 原生前端不是同一套代码。本项目的 UI 修改以 `dist-new/` 为准。

---

## 5. 运行环境

### 后端

- 后端 Node.js 18+；
- translate-helper 需要 Node.js 22+（使用内置 `node:sqlite`；本项目验证环境为新版 Node）；
- SQLite
- FFmpeg / ffprobe
- 可选 Docker

### 前端

无需构建，直接部署静态文件。

### 翻译 helper / 全面汉化

- Windows 10/11；
- Node.js；
- LM Studio，本地服务器默认 `http://127.0.0.1:31234/v1`；
- 模型：`hy-mt3-1.8b`；
- 失败译文用 `hy-mt3-1.8b` 以“质检退回”提示重译，不切换模型；
- 若使用字幕转写，还需要 `<Faster-Whisper 目录>` 和 NVIDIA GPU 环境。

---

## 6. 快速部署

### 6.1 后端

```bash
npm install
node app.js
```

默认监听 `8888`。生产环境建议用 Docker 或进程守护。

### 6.2 前端

前端源文件位于 `dist-new/`，可直接部署的运行时副本位于 `dist/`（已包含在仓库中）。修改 `dist-new/` 后重新同步：

```powershell
robocopy .\dist-new .\dist /MIR
```

`dist/index.html` 中静态资源带有版本号（当前 `v92`）。修改 CSS/JS 后需要同步提升 `?v=`，避免浏览器缓存旧文件。

### 6.3 Docker

```yaml
services:
  kikoeru:
    image: kikoeru-custom:latest
    container_name: kikoeru
    ports:
      - "28888:8888"
    volumes:
      - /path/to/media:/usr/src/kikoeru/VoiceWork
      - /path/to/kikoeru/config.json:/usr/src/kikoeru/config/config.json
      - /path/to/kikoeru/covers:/usr/src/kikoeru/covers
      - /path/to/kikoeru/sqlite:/usr/src/kikoeru/sqlite
      - /path/to/kikoeru/dist:/usr/src/kikoeru/dist
    restart: unless-stopped
```

### 6.4 translate-helper

```powershell
cd translate-helper
node server.js
```

或双击 `start-helper.bat`。默认监听 `28900`。

Windows 自动启动：

```powershell
cd translate-helper
node install-autostart.js
```

计划任务名：`Kikoeru Translate Helper`。任务动作直接运行 `node.exe watchdog.js`，不依赖 PowerShell，也不会生成 `.ps1` 文件。

`watchdog.js` 每 30 秒检查一次 `http://127.0.0.1:28900/health`，helper 异常退出时自动重新拉起。这样可避免杀毒软件把旧的“PowerShell + Invoke-WebRequest + Start-Process”内联 watchdog 误判为下载器/加载器。

### 6.5 LM Studio

1. 在 LM Studio 中加载 `hy-mt3-1.8b`；
2. 启动 Local Server，OpenAI 兼容接口默认端口 `31234`；
3. 确认：

```powershell
Invoke-WebRequest http://127.0.0.1:31234/v1/models
```

首次使用先复制 `translate-helper/config.example.json` 为 `translate-helper/config.json`，再按下面修改：

```json
{
  "llmBaseUrl": "http://127.0.0.1:31234/v1",
  "llmModel": "hy-mt3-1.8b",
  "llmTimeoutMs": 120000,
  "zhCachePath": "./sqlite/zh-cache.sqlite3"
}
```

---

## 7. 全面汉化说明

### 使用方式

打开侧边菜单，开启「全面汉化」。

开启后：

- 页面标题、作品标题、音轨名、文件/目录名、播放器标题、字幕会逐步替换为简体中文；社团、声优名和标签保留原文；
- 标题和音轨名优先；
- 每次只请求 6 条左右，先返回的批次立即更新；
- 文件等较低优先级内容随后处理；
- 顶部显示「正在汉化…」；
- 文本等待翻译时持续彩虹扫光，完成后直接替换为译文；
- 不再使用灰色 pending 状态；
- 即使所有内容命中缓存，开启开关仍会显示加载与一次性彩虹效果；
- 关闭开关立即恢复原文。

### 翻译队列

- 只替换语言，不润色、不改写；
- 标点、数字、英文和空格按原文保留；「」不会变成“”，、不会变成，，省略号数量不变；
- 只汉化当前视口和约 1.5 屏预加载区域；滚动或无限滚动加载后才继续，不扫描全库；
- 品牌 `Kikoeru` 和界面标签（我的收藏、搜索结果、管理后台等）不参与翻译；
- 仅作品标题会替换顶部页面标题，品牌和功能页标题保持原文；
- 未翻译内容持续显示流动彩虹，不再变灰；模型返回后直接替换为译文；
- 同一文本已经翻译并缓存后，详情页、Mini 播放器和全屏播放器直接复用，不再重复翻译或重复播放彩虹；
- 长标题滚动时使用 aria-hidden 副本，副本不参与翻译，避免“删除副本→重建副本”的死循环导致页面卡死；
- 打开全面汉化开关时，即使内容来自缓存，也会播放一次彩虹动画；Mini/全屏播放器后续复用缓存时则直接显示，不重复动画。
- 缓存文本第一次出现在页面时也会播放彩虹；同一文本的播放器重复节点直接复用，不重复动画。
- 全面汉化开关使用独立本地缓存键：首次进入默认关闭，之后记住上次选择；升级后的旧开关状态不会自动继承。
- 侧边菜单打开时，第一次点击菜单外只关闭菜单，不会穿透到“我的收藏”等页面内容触发跳转；再次点击才执行内容操作。
- 如果模型对日文标题只输出英文，会自动重试；仍失败则保留日文，不显示英文；
- 每次译文会检测残留假名、整句英文和“原文未翻译”；命中后自动重试一次；仍失败保留原文且不写入缓存，下次还会再试；
- 音频音轨名里的「トラック」/track 固定按“音轨”处理，不会被混元译成“卡车”；
- 译文还会检测拒绝回答、粤语用字和日文汉字；命中后带着原文和初稿让模型重译一次；仍失败则保留原文，不展示拒绝句/粤语；
- 模型如果复述“你上次残留了…”“质检退回…”等提示词说明，也会被识别为无效译文并用普通翻译请求重来；
- 已是简体中文的字幕直接跳过，不送模型；`・`、`ー` 不再被误判成日文假名导致重复重试；
- 退出页面时只提交已发现内容的预翻译队列（最多 240 条），后台低优先级处理；
- 字幕会提前滚动预翻译当前进度之后约 12 条，播放到该行时直接命中缓存；
- 字幕彩虹动画缩短到约 0.36 秒，约 0.18 秒就替换译文，不影响阅读；
- 全屏播放器使用更亮的彩虹渐变和轻微白色辉光，避免在深色背景上发黑。
- 彩虹动画使用 forwards 填充，类名在动画结束后才移除，避免结束瞬间回到起始帧造成闪一下。
- 彩虹类名由 animationend 事件清理，不再依赖可能早于/晚于动画的固定计时器。
- 标题/音轨：每批最多 6 条；
- helper 内部每批最多 6 条调用本地模型；
- 混元翻译模型通过 `reasoning_effort: "none"` 关闭思考，批处理更快；
- 本地翻译模型使用 LM Studio，不访问在线翻译服务；
- 正常页面翻译优先级高于后台预翻译；
- 离开页面时，前端把尚未处理的文本提交到 `/api/zh/prefetch`，helper 在后台低优先级继续翻译并写缓存。

### 缓存

```text
./sqlite/zh-cache.sqlite3
```

表：

```sql
CREATE TABLE zh_text (
  source TEXT PRIMARY KEY,
  translated TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
```

- 翻译字符串按原文去重；
- helper 重启后仍保留；
- 页面关闭后已提交任务继续完成；
- 字幕译文按行缓存，不改写原字幕文件；
- 不写入作品目录。

### 接口

```http
GET  /api/zh/status
POST /api/zh/translate   {"texts":["...","..."]}
POST /api/zh/prefetch    {"texts":["...","..."]}
```

`/api/zh/translate` 同步返回：

```json
{"ok":true,"translations":["...","..."]}
```

`/api/zh/prefetch` 立即返回 `202`，翻译在后台继续。

---

## 8. 字幕翻译 helper 接口

```http
GET  /health
GET  /api/translate/status
POST /api/translate        {"workId":123,"folders":["子目录"]}
POST /api/translate/cancel
```

行为：

- 递归检查当前目录；
- 已有字幕时直接报错，不覆盖原字幕；
- 无字幕且有音频时启动 Faster-Whisper；
- 进度来自 Faster-Whisper 日志；
- 完成后详情页重新加载并关联字幕。

详细说明见 `translate-helper/README.txt`。

---

## 9. 前端实现要点

- 原生 SPA，无构建步骤；
- 瀑布流按最短列插入；
- 全屏播放器使用 transform/opacity 动画，避免布局抖动；
- 进度条使用 `audio.buffered` 多区间绘制；
- Mini 进度缓存层被裁剪到已播放位置之后；
- 全屏和小屏播放器共享同一个 `Player` 单例；
- 收藏页、菜单、搜索页都使用响应式布局；
- 全面汉化使用 DOM MutationObserver + 文本任务队列，不修改 API 原始数据；
- 标签点击仍使用原始日文值搜索，显示层汉化不影响检索；
- 静态资源版本号统一维护在 `dist/index.html`，当前 `v92`。

---

## 10. 开发与检查

前端是纯静态文件，修改后至少执行：

```powershell
node --check dist/js/app.js
node --check dist/js/player.js
node --check translate-helper/server.js
```

确认容器内资源版本：

```powershell
Invoke-WebRequest http://127.0.0.1:28888/
```

确认 helper：

```powershell
Invoke-WebRequest http://127.0.0.1:28900/health
Invoke-WebRequest http://127.0.0.1:28900/api/zh/status
```

---

## 11. 安全与隐私

- 全面汉化只访问本机 LM Studio，不调用在线翻译服务；
- 原始音声目录不写入翻译结果；
- 缓存位于 Kikoeru 的 sqlite 持久化目录；
- 28900 端口不应暴露到公网；
- GitHub 仓库中不要提交数据库、封面、音声和真实密钥；
- 生产环境请修改 `config.json` 中的 `jwtsecret` / `md5secret`。

---

## 12. 常见问题

### 全面汉化没有反应

1. 确认 LM Studio 已加载 `hy-mt3-1.8b`；
2. 确认 Local Server 端口为 `31234`；
3. 打开 `http://127.0.0.1:28900/api/zh/status`；
4. 检查 `translate-helper` 是否在运行；
5. 查看 helper 控制台错误。

### 翻译很慢

- 本地模型速度取决于显卡和模型加载状态；
- 首次请求可能需要加载模型；
- 当前采用小批次增量翻译，先返回标题/音轨；
- 文件等低优先级内容会稍后完成；
- 已翻译内容会从 SQLite 缓存直接返回。

### 关闭页面后翻译是否继续

会。页面离开时未完成的文本通过 `/api/zh/prefetch` 提交，helper 后台继续翻译并写入缓存。

### 缓存会写入作品文件夹吗

不会。缓存只写入：

```text
./sqlite/zh-cache.sqlite3
```

### 字幕会被改写吗

不会。字幕译文按行缓存，原始 `.srt/.lrc/.vtt/.ass` 文件保持不变。

---

## 13. 上游与许可证

- 上游后端：<https://github.com/kikoeru-project/kikoeru>
- 上游前端：<https://github.com/kikoeru-project/kikoeru-quasar>
- 本定制仓库：<https://github.com/<your-account>/kikoeru>
- License: GPL-3.0-only，详见 `LICENSE`。

本项目保留上游版权与许可证，前端定制、翻译 helper 和本地化逻辑作为同仓库扩展发布。
