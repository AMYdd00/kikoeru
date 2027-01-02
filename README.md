# Kikoeru 自托管音声媒体库（定制版）

> 一个面向 DLsite 同人音声收藏的 self-hosted 媒体库。基于 Kikoeru 后端，前端用原生 HTML/CSS/JS 重写，并加入本地模型全面汉化、Faster-Whisper 字幕翻译、任务队列、Windows 守护、nhentai / Telegram 本子图库、本地录播库，以及 `asmr.one` 收藏夹同步。
>
> 所有翻译都在你自己的电脑上完成，不上传音声、字幕或文本到在线翻译服务。

- 仓库：<https://github.com/AMYdd00/kikoeru>
- 前端静态资源版本：`v263`（发布时同步更新 `dist/app-version.json` 与 `dist-new/app-version.json` 的 `version`；需要提前显示更新中时把 `updating.json` 的 `updating` 设为 `true`，完成后设回 `false`）
- 许可证：GPL-3.0

---

## 0. 先看这里：最短部署路线

如果你只想尽快跑起来，按下面做即可：

1. 安装 **Docker Desktop**
2. 安装 **Node.js 22+**
3. 安装 **LM Studio**，加载 `hy-mt3-1.8b`
4. 下载并解压 **Faster-Whisper v1.10 翻译版**
5. 克隆本项目
6. 启动 Kikoeru 容器
7. 启动 `translate-helper`
8. 打开网页，登录并扫描媒体库
9. 打开「本子」，填写 nhentai API Key 后同步收藏

下面是从零开始的完整教程。

---

## 1. 你需要准备什么

### 1.1 硬件

- Windows 10 / 11
- 建议 16GB 以上内存
- 如果要本地跑 Faster-Whisper：
  - NVIDIA 显卡，建议 6GB 以上显存
  - 或 AMD 显卡（使用对应的 ROCm 包）
  - 或使用 CPU 模式（慢，但能用）

### 1.2 软件清单

| 软件 | 用途 | 是否必须 |
|---|---|---|
| Docker Desktop | 运行 Kikoeru 后端 | 推荐 |
| Git | 拉取项目 | 必须 |
| Node.js 22+ | 运行 translate-helper | 必须 |
| LM Studio | 本地全面汉化模型 | 需要汉化时必装 |
| FFmpeg / ffprobe | 音频时长、字幕处理 | 需要字幕翻译时必装 |
| Faster-Whisper v1.10 | 日文转中文字幕 | 需要字幕翻译时必装 |
| 7-Zip | 解压大文件 | 推荐 |

> translate-helper 使用 Node 内置的 `node:sqlite`，请使用 Node.js 22 或更高版本。

---

## 2. 安装基础环境

### 2.1 安装 Git

下载安装：

<https://git-scm.com/download/win>

安装完成后检查：

```powershell
git --version
```

### 2.2 安装 Node.js

下载 **LTS 22+**：

<https://nodejs.org/>

安装后检查：

```powershell
node -v
npm -v
```

### 2.3 安装 Docker Desktop

下载安装：

<https://www.docker.com/products/docker-desktop/>

安装后启动 Docker Desktop，确认：

```powershell
docker version
```

### 2.4 安装 FFmpeg

下载 Windows 版本，解压后把 `bin` 目录加入 PATH。

检查：

```powershell
ffmpeg -version
ffprobe -version
```

如果不想配置 PATH，也可以在 `translate-helper/config.json` 里写 `ffprobe` 的绝对路径。

---

## 3. 获取项目

建议安装在：

```text
D:\Kikoeru
```

命令：

```powershell
cd D:\
git clone https://github.com/AMYdd00/kikoeru.git Kikoeru
cd Kikoeru
```

如果你下载的是 ZIP，就解压到 `D:\Kikoeru`。

确认目录中有：

```text
app.js
package.json
docker-compose.yml
dist/
dist-new/
translate-helper/
```

---

## 4. 准备媒体目录

假设你的音声放在：

```text
E:\Media\DLsite
```

目录结构最好是：

```text
E:\Media\DLsite\
├── RJ00000001\
│   ├── 01_音轨.wav
│   ├── 02_音轨.wav
│   └── cover.jpg
├── RJ00000002\
└── ...
```

每个作品一个文件夹，文件夹名建议使用 RJ 号。

Docker 会把宿主机的媒体目录映射到容器里的：

```text
/usr/src/kikoeru/VoiceWork
```

---

## 5. 启动 Kikoeru 后端

有两种方式，任选一种。

---

### 方式 A：Docker（推荐）

#### 5.1 构建自定义镜像

在项目根目录执行：

```powershell
cd D:\Kikoeru
docker build -t kikoeru-custom:latest .
```

第一次构建需要下载 Node 依赖，时间会比较长。

#### 5.2 创建目录

```powershell
New-Item -ItemType Directory -Force D:\Kikoeru\config
New-Item -ItemType Directory -Force D:\Kikoeru\covers
New-Item -ItemType Directory -Force D:\Kikoeru\sqlite
```

#### 5.3 准备 config.json

如果 `D:\Kikoeru\config` 下没有 `config.json`，先创建一个空对象：

```powershell
node -e "require('fs').writeFileSync('D:/Kikoeru/config/config.json','{}','utf8')"
```

后端第一次启动会自动补齐默认配置，并把 `config.json` 写入该目录。

#### 5.4 写 docker-compose.yml

在 `D:\Kikoeru` 下创建：

```yaml
services:
  kikoeru:
    image: kikoeru-custom:latest
    container_name: kikoeru
    environment:
      HELPER_PROXY_SECRET: "replace-with-random-secret"
      HELPER_BOOKS_PORT: "28902"
      HELPER_ZH_PORT: "28904"
    ports:
      - "8888:8888"
    volumes:
      - E:\Media\DLsite:/usr/src/kikoeru/VoiceWork
      - D:\Kikoeru\config\config.json:/usr/src/kikoeru/config/config.json
      - D:\Kikoeru\covers:/usr/src/kikoeru/covers
      - D:\Kikoeru\sqlite:/usr/src/kikoeru/sqlite
      - D:\Kikoeru\dist:/usr/src/kikoeru/dist
    restart: unless-stopped
```

> 路径按自己的实际情况修改。  
> 如果你不改端口，浏览器访问 `http://localhost:8888`。  
> 如需改用高位端口（如 28888），把 `"8888:8888"` 改成 `"28888:8888"`。

#### 5.5 启动

```powershell
docker compose up -d
docker logs -f kikoeru
```

看到类似 `listening on 8888` 即可。

打开：

```text
http://localhost:8888
```

#### 5.6 停止/重启

```powershell
docker compose stop
docker compose start
docker compose restart
```

---

### 方式 B：Node.js 直接运行

如果你不想用 Docker：

```powershell
cd D:\Kikoeru
npm install
node app.js
```

默认端口 `8888`。

前端静态文件在 `dist/`，后端会直接提供，不需要单独跑 Web 服务器。

---

## 6. 首次进入 Kikoeru

1. 打开 `http://localhost:8888`
2. 如果启用了认证，先注册管理员账号
3. 进入「管理后台」
4. 设置媒体库根目录：
   - Docker：`/usr/src/kikoeru/VoiceWork`
   - Node 直接运行：`D:\Kikoeru\VoiceWork` 或你的媒体路径
5. 点击扫描
6. 回到首页，应该能看到作品卡片

如果看不到作品：

- 确认媒体目录已正确挂载
- 确认容器内路径与后台设置一致
- 查看 `docker logs kikoeru`

---

## 7. 启动 translate-helper

`translate-helper` 是独立于 Kikoeru 容器的 Windows 服务，负责：

- 全面汉化（LM Studio 模型）
- 字幕翻译（Faster-Whisper）
- 翻译缓存
- 任务队列

### 7.1 复制配置

```powershell
cd D:\Kikoeru\translate-helper
Copy-Item config.example.json config.json
```

### 7.2 修改 config.json

最少修改下面几项：

```json
{
  "port": 28900,
  "dbPath": "D:\\Kikoeru\\sqlite\\db.sqlite3",
  "libraryRoots": {
    "DLsite": "D:\\Media"
  },
  "whisperDir": "D:\\Faster-Whisper",
  "batFile": "运行(翻译)(GPU).bat",
  "bookRoot": "D:\\Kikoeru\\books",
  "coverRoot": "D:\\Kikoeru\\books\\covers",
  "nhentaiProxy": "",
  "logFile": "latest.log",
  "ffprobe": "C:\\ffmpeg\\bin\\ffprobe.exe",
  "llmBaseUrl": "http://127.0.0.1:31234/v1",
  "llmModel": "hy-mt3-1.8b",
  "llmTimeoutMs": 120000,
  "llmConcurrency": 4,
  "zhCachePath": "D:\\Kikoeru\\sqlite\\zh-cache.sqlite3",
  "recordingRoots": [
    { "name": "录播", "path": "D:\\Recordings" }
  ],
  "recordingCoverRoot": "D:\\Kikoeru\\books\\covers\\recordings"
}
```

字段说明：

| 字段 | 说明 |
|---|---|
| `port` | helper 监听端口，默认 28900 |
| `dbPath` | Kikoeru 的 SQLite 数据库 |
| `libraryRoots` | 媒体根目录，key 可自定义 |
| `whisperDir` | Faster-Whisper 解压目录 |
| `batFile` | 翻译脚本文件名 |
| `ffprobe` | ffprobe.exe 路径 |
| `llmBaseUrl` | LM Studio 的 OpenAI 兼容地址 |
| `llmModel` | 本地翻译模型名 |
| `llmConcurrency` | 全面汉化请求并行数，默认 4，可设 1–8；需要 LM Studio 自身也开启对应并行数 |
| `zhCachePath` | 全面汉化缓存数据库 |
| `bookRoot` | nhentai 本子仓库目录（下载的 zip / 解压页保存位置） |
| `coverRoot` | 本子封面目录 |
| `recordingRoots` | 录播根目录数组，可写字符串路径，或 `{ "name": "显示名称", "path": "目录" }`；支持可选分类/别名/去重配置（`recordingAliases` 等） |
| `recordingCoverRoot` | 录播视频缩略图缓存目录（可选，默认在 sqlite 目录下的 `recordings-covers`）；另可选 `recordingAudioCacheRoot` / `recordingAudioCacheMaxBytes` / `recordingAudioCacheMaxFiles` 控制视频「仅播放音频」提取缓存 |
| `lanOrigin` / `wanOrigin` / `lanHttpsOrigin` | 可选，默认留空；配置后支持全自动识别家庭网络切换内网直连、出门请求/流媒体超时秒切公网及 iOS 桌面 WebApp 无刷新热切换 |

> `dbPath` 和 `zhCachePath` 必须是 Windows 宿主机路径，不是 Docker 容器内路径。

### 7.3 手动启动

```powershell
cd D:\Kikoeru\translate-helper
node server.js
```

或者双击：

```text
start-helper.bat
```

检查：

```powershell
Invoke-WebRequest http://127.0.0.1:28900/health
```

应返回：

```json
{"ok":true,"service":"kikoeru-translate-helper"}
```

### 7.4 设置开机自启

```powershell
cd D:\Kikoeru\translate-helper
node install-autostart.js
```

计划任务名：

```text
Kikoeru Translate Helper
```

任务动作是：

```text
node.exe watchdog.js
```

不依赖 PowerShell，也不会生成 `.ps1` 文件。`watchdog.js` 每 30 秒检查一次 `http://127.0.0.1:28900/health`。

取消自启：

```powershell
cd D:\Kikoeru\translate-helper
.\uninstall-autostart.bat
```

### 7.5 给新部署添加媒体文件夹（音声 / 本子 / 录播）

三个库的路径是分开配置的，目录必须在 helper 或 Kikoeru 实际能访问的位置：

| 类型 | 在哪里配置 | 字段 / 操作 |
|---|---|---|
| 音声 | Kikoeru 的 `config.json` + `docker-compose.yml` | `rootFolders` 的 `name` / `path`，并把宿主机目录挂载到容器内对应路径 |
| 音声翻译/字幕 | helper 的 `config.json` | `libraryRoots`，key 必须和 Kikoeru 的根目录 `name` 一致，value 是 helper 能访问的宿主机路径 |
| nhentai 本子 | helper 的 `config.json`，或在「我的本子 → 设置」里由管理员修改 | `bookRoot`（zip/解压页仓库）、`coverRoot`（封面）、可选 `telegramRoot` / `telegramCoverRoot` |
| 录播 | helper 的 `config.json` | `recordingRoots`、`recordingCoverRoot` |

**音声例子**（Docker）：将宿主机媒体目录挂载进容器，然后在 Kikoeru 的 `config.json` 里添加同名根目录：

```yaml
# docker-compose.yml 的 kikoeru.volumes
volumes:
  - D:/Media:/usr/src/kikoeru/VoiceWork
```

```json
// Kikoeru config.json
"rootFolders": [
  { "name": "DLsite", "path": "/usr/src/kikoeru/VoiceWork" }
]
```

helper 的 `config.json` 同步配置宿主机映射（key 与 `name` 一致）：

```json
"libraryRoots": {
  "DLsite": "D:\\Media"
}
```

改完后重启 Kikoeru，并在管理后台重新扫描音声；新目录需要重新扫描后才会出现。

**本子例子**：把 `bookRoot` 指向放 nhentai zip / 解压页的目录，`coverRoot` 指向封面目录；如果由管理员在「我的本子 → 设置」里保存，会写入本子数据库的全局设置。

**录播例子**：在 helper 的 `config.json` 里配置 `recordingRoots`：

```json
"recordingRoots": [
  { "name": "录播", "path": "D:\\Recordings" }
]
```

`name` 是页面上的来源筛选名称；不写 `name` 时使用文件夹名。也可以直接写字符串路径数组。录播只由 helper 的 `books-service.js` 读取宿主机文件，不需要挂载进 Kikoeru 容器。修改后重启 helper 的 books-service（或整个 translate-helper），再进入「录播」点「刷新」。

---

## 8. 配置全面汉化（LM Studio）

### 8.1 安装 LM Studio

下载：

<https://lmstudio.ai/>

### 8.2 加载模型

在 LM Studio 中搜索并加载：

```text
hy-mt3-1.8b
```

这是混元 Hy-MT3 的 1.8B 专业翻译模型。

> 如果你的 LM Studio 显示的是其他名称，以实际模型名为准，并同步修改 `config.json` 的 `llmModel`。

### 8.3 启动本地服务器

在 LM Studio 中打开 **Local Server**，确认：

- 端口：`31234`
- OpenAI Compatible API：开启

验证：

```powershell
Invoke-RestMethod http://127.0.0.1:31234/v1/models
```

能看到 `hy-mt3-1.8b` 即可。

### 8.4 验证 helper 汉化子服务运行正常

`zh-service.js` 默认仅监听本机回环 `127.0.0.1:28904`（接口由 Kikoeru 容器经 `/api/helper/api/zh/*` 携带代理密钥转发）：

```powershell
Invoke-WebRequest http://127.0.0.1:28904/health
```

返回：

```json
{"ok":true,"service":"kikoeru-zh-helper","port":28904}
```

### 8.5 使用全面汉化

打开网页侧边菜单，开启：

```text
全面汉化 · 实验性功能
```

行为：

- 首次进入默认关闭；
- 之后记住上次开关状态；
- 只翻译当前视口和约 1.5 屏范围；
- 翻译等待期间持续彩虹扫光；
- 已翻译内容直接复用缓存；
- 社团名、声优名、标签不翻译；
- `Kikoeru` 品牌和界面按钮不翻译；
- 音轨名里的 `トラック`/track 会翻译成「音轨」，不会变成「卡车」；
- 失败译文会带有质检退回提示重译，不会切换模型；
- 检测拒绝回答、粤语、繁体、日语残留和提示词泄漏；
- 仍不合格时保留原文，不显示拒绝句。
- 全面汉化会默认以最多 4 个 LLM 请求并行翻译（`llmConcurrency`），单个批次内也会拆成多个小块并行；实际提速取决于 LM Studio 的并行请求设置和显存；
- 同一文本正在翻译时，其他请求会等待同一个结果，不会重复调用模型；字幕翻译任务仍由 Faster-Whisper 独立执行。
- 纯英文/罗马字标题若原样返回会被判为未翻译并重试；混合语言的标题会保留已翻译部分，并单独补译残留的假名片段；
- 前端不会再把未翻译成功的原文当成译文缓存，会先自动重试；最终失败的文本不会一直卡在待翻译状态；

---

## 9. 配置 Faster-Whisper 字幕翻译

### 9.1 下载 v1.10

项目地址：

<https://github.com/TransWithAI/Faster-Whisper-TransWithAI-ChickenRice/releases>

当前最新版：

```text
v1.10
```

选择 **translate 翻译版**：

- RTX 50 系：`cu128-translate`
- RTX 40 系：`cu122-translate` 或 `cu128-translate`
- RTX 30 系：`cu122-translate`
- GTX 10/16/20 系：`cu118-translate`
- AMD：按 `gfx***` 选择

> 必须使用带 `-translate` 的包，它包含海南鸡日文转中文模型。  
> 不要下载 `-nomodel` 或 `-transcribe`，除非你明确知道自己要做什么。

### 9.2 解压

解压到：

```text
D:\Faster-Whisper-v1.10
```

确认目录中有：

```text
infer.exe
models\
运行(翻译)(GPU).bat
运行(翻译)(GPU,低显存模式).bat
运行(翻译)(GPU,高显存加速模式).bat
```

### 9.3 修改 helper 配置

```json
{
  "whisperDir": "D:\\Faster-Whisper-v1.10",
  "batFile": "运行(翻译)(GPU).bat",
  "logFile": "latest.log"
}
```

模式选择：

| 脚本 | 适用场景 |
|---|---|
| `运行(翻译)(GPU).bat` | 8GB 左右显存，速度与稳定性平衡，推荐 |
| `运行(翻译)(GPU,高显存加速模式).bat` | 8GB+ 显存，批处理，速度更快但字幕分段可能更粗 |
| `运行(翻译)(GPU,低显存模式).bat` | 4–6GB 显存，较慢 |
| `运行(翻译)(CPU).bat` | 没有可用 GPU |

### 9.4 先单独测试一次

不要一上来就点网页按钮，先用测试目录跑一次：

```powershell
cd D:\Faster-Whisper-v1.10
.\运行(翻译)(GPU).bat "D:\test-audio"
```

如果脚本等待输入，把测试音频文件夹路径拖进去后回车。

检查是否生成：

```text
sample.srt
sample.vtt
sample.lrc
```

如果没有字幕：

- 检查音频里是否有人声；
- 检查 CUDA / 显卡驱动；
- 查看 `latest.log`；
- 先试低显存模式。

### 9.5 测试 helper 字幕任务

1. 打开一个作品详情页
2. 点击「翻译本目录」
3. 观察进度面板
4. 完成后刷新页面，字幕应关联到音轨

helper 会：

- 递归检查目录；
- 已有完整字幕时直接提示，不覆盖；
- 只对缺少字幕的目录启动 Faster-Whisper；
- 一次只跑一个 Whisper 任务；
- 后续点击加入队列，串行执行；若检测到本机已有其他外部 Faster-Whisper 进程在运行，同样自动排队等待，不会直接报错；
- 完整解析 Faster-Whisper v1.10 日志（含智能 VAD 分段与写入阶段），并隔离外部进程覆写日志，支持按磁盘产物兜底估算进度；
- 运行中任务会持久化到本地 `.active-translate-job.json`，helper 重启后可自动重新接管仍在运行的翻译子进程并恢复进度；
- 每个浏览器会话只看到自己的任务进度；
- 取消只作用于自己的任务。

---

## 10. 日常使用

### 10.1 扫描新作品

管理后台 → 扫描。

文件监听可按需开启，但大库不建议一直开启。

### 10.2 播放

- 首页点击作品卡片
- 详情页选择音轨
- Mini 播放器 / 全屏播放器
- 进度条已加载区域会以较亮的缓冲色显示

### 10.3 标签搜索

首页点击任意标签：

- 进入独立标签搜索结果页
- 浏览器返回会回到原来的首页滚动位置
- 不会跳回顶部

### 10.4 字幕翻译

点击「翻译本目录」：

- 没有字幕 → 加入翻译队列
- 已有完整字幕 → 提示无需翻译
- 已有部分字幕 → 只补缺失部分

### 10.5 全面汉化

菜单 → 全面汉化。

这是**实验性功能**，翻译质量取决于本地模型和原文难度。

### 10.6 Telegram 本子

侧边菜单 →「TG 本子」。

首次使用需要登录一次 Telegram 用户账号：

1. 打开 <https://my.telegram.org/>，进入 **API development tools**；
2. 创建应用，记下 `api_id` 和 `api_hash`；
3. 也可以直接在网页登录：打开「TG 本子」，页面会显示「登录 Telegram 账号」卡片，填写 API ID、API Hash 和手机号，点击「发送验证码」，再输入 Telegram 验证码（如开启两步验证则同时输入密码）即可；
4. 如果网页登录要求邮箱验证，或更习惯命令行，可在 `translate-helper` 目录执行：

```powershell
cd D:\Kikoeru\translate-helper
npm install
node telegram-login.js
```

5. 按提示输入 API ID、API Hash、手机号、Telegram 验证码，以及两步验证密码（如果开启）；
6. 登录成功后刷新「TG 本子」页面，点击「扫描收藏」同步 TG 本子。

每个 Kikoeru 账号都有自己独立的 Telegram 登录；登录信息和书库只保存在本机：

```text
sqlite/telegram-books.sqlite3（tg_accounts 表，按账号隔离）
```

为兼容旧版，`admin` 账号仍可继续使用 `translate-helper/telegram-config.json` / `telegram-session.txt`。这些文件都不会写入 GitHub。下载后的本体默认放在：

```text
D:\Kikoeru\sqlite\telegram-books\<本子ID>\
```

封面保存在：

```text
D:\Kikoeru\sqlite\telegram-covers\
```

支持粘贴的链接：

```text
https://t.me/<频道名>/<消息ID>
https://t.me/s/<频道名>/<消息ID>
https://t.me/c/<内部频道ID>/<消息ID>
```

说明：

- 支持图片帖子和相册；
- 相册会按消息顺序保存为图片；
- 公开频道和账号已加入的私密频道都可以读取；
- 暂不支持 `t.me/+邀请码`；请先加入频道，再粘贴帖子链接；
- 暂时只下载图片/相册，不下载 zip/PDF 文档；
- Telegram 下载任务一次只跑一个，避免触发限流；点击「扫描收藏」不会新建多个任务，已有任务运行时再次调用会被拒绝，页面刷新/重新进入不会取消，服务器会继续执行并恢复进度；
- 目前 TG 扫描任务在 helper 进程中运行，helper 重启或崩溃会中断当前任务；每个账号登录自己的 Telegram 并扫描自己的收藏，书库按账号隔离，同一时间只运行一个 TG 下载任务；
- TG 收藏消息里的原始标签（语言/原作/角色/艺术家/团队/女性/男性/其他等）会索引到 `tg_link_tags`；详情页标签可点击进入 TG 标签搜索结果页；
- TG 全局搜索会匹配标题、标签原名及其英文/日文/中文别名（别名表 `translate-helper/tag-aliases.json`，同时结合已有 nhentai 标签翻译缓存）；搜索任意一种已绑定写法都能找到对应 TG 本子；
- 全局搜索的 nhentai 本子部分也会按同一套标签别名匹配（例如 full color / 全彩 / フルカラー），不再只匹配标题；
- 标签索引由 `backfill-telegram-tags.js` 从 Telegram 收藏消息生成；不会下载或修改本子文件；
- TG 本子列表只显示下载完成且确有页数的本子；失败/失效/仅下载中的记录只保留为扫描状态或错误记录，不再显示成没有封面、点进去没图片的空卡片；新版本后端列表接口也直接过滤掉这些记录；
- 「扫描收藏」会扫描 Telegram 的已保存消息，最多检查最近 5000 条，提取其中的 `telegra.ph` 本子预览链接并依次下载；
- 预览链接会按 Telegraph 页面顺序下载全部页面图片，而不是只取 Telegram 帖子里的封面或视频预览图；
- 只有 `t.me` 链接、没有 `telegra.ph` 预览的已保存消息不会被扫描自动下载，避免误把视频预览封面当成漫画；
- 也可以把 `t.me` 帖子链接或 `telegra.ph` 链接直接粘贴到输入框手动下载；
- 已下载的链接会跳过，扫描只读消息，不会删除收藏内容；
- 扫描时若源链接已删除、返回 HTTP 404/410、无权限或确认无图片，会自动写入 `tg_skipped_links` 表（按 `owner + link_key` 隔离），后续扫描自动跳过不再重复下载报错；临时网络故障仍保留重试机会，手动粘贴单链导入成功后会自动解除跳过标记；
- 图片下载使用 `.part` 临时文件原子落盘，支持单页断点续传；
- TG 本子按原始收藏消息的转发时间倒序排列，最近转发的在最上面；
- 下载时会显示整体进度条、已处理本子数和当前本子页数。

### 10.7 本子仓库 / nhentai 收藏同步

菜单 →「本子」。

第一次使用：

1. 点击「我的本子」标题右侧的设置图标
2. 填入 nhentai API Key（或 User Token）
3. 确认「本地仓库目录」，默认是 `翻译数据目录/books`
4. 确认代理；如果本机需要代理访问 nhentai，填写例如 `http://127.0.0.1:7890`
5. 勾选「同步时自动下载缺失本子为 zip」
6. 保存
7. 点击标题右侧的「同步收藏」

同步会：

- 读取你的 nhentai 收藏夹全部分页；
- 按收藏夹返回顺序保存序号；
- 拉取每个本子的标题、封面、页数、作者/社团/标签；
- 将缺失本子通过 nhentai API 下载为 zip；
- 解压到本地仓库并生成阅读页；
- 在「本子」页按收藏顺序展示；
- 支持详情页和阅读器；
- 本子主页标题、同步收藏按钮和设置图标在同一行，设置使用图标；
- 同步时会显示下载进度，并在进度条右侧显示当前下载速度；
- 搜索使用顶栏右侧的全局搜索，结果同时包含本子和音声；
- 从本子详情返回时会恢复到本子主页之前的滚动位置；
- 详情页标签可点击，点击后进入对应 tag 的本子搜索结果页；
- 遇到 nhentai 限流会自动等待并重试，不会立刻把整批标记失败；
- 详情页居中显示封面，背景使用与音声详情页一致的封面混色渐变；
- 详情页按 nhentai 风格用紧凑行显示作者、团队、原作、角色、标签、语言、类型；
- 详情页页面预览使用与首页相同的瀑布流列数，跟随菜单设置的列数；
- 详情页预览缩略图固定为 3:4 比例并完整显示页面，不随原图高度无限拉长，点击后再进入阅读器看大图；
- 菜单里设置几列就显示几列；
- 封面按原始比例显示、不裁切、不固定高度；
- 本子标题字号和音声主页一致，详情页标题和标签字号也同步放大；
- 详情页会直接显示整本页面预览；
- 全面汉化会覆盖本子标题、作者/团队/标签名称和阅读页标题；
- 阅读页铺满屏幕宽度，左半屏点一下上一页，右半屏点一下下一页。
- 阅读器顶部和底部按钮会避开刘海/底部安全区，图片区域不再进入安全区；
- 阅读器改为连续纵向滚动：整本页面按顺序排在同一个可滚动容器中，像普通网页一样上下滑动阅读；
- 阅读器内启用浏览器原生双指缩放（进入阅读器时放开 viewport 缩放限制，离开后恢复），缩放以双指位置为中心，不再使用自定义滑动条或固定高度缩放；
- 底部/左右半屏翻页会滚动到上一页/下一页的位置；滚动过程中页码根据当前页自动更新。
- 阅读器返回本子详情页（按钮或浏览器返回）会恢复到进入阅读器前的滚动位置；本子详情→标签搜索结果→返回、全局搜索→本子详情→返回、TG 详情→阅读器→返回等非列表页面也会记住离开时的滚动位置。

阅读器：

- 点击本子卡片打开详情；
- 详情页下方直接显示整本页面缩略图，点任意一张从该页开始阅读；
- 阅读器左右半屏点击：左半屏上一页，右半屏下一页；
- 也能用 `←` / `→` 翻页；
- 页面宽度铺满屏幕，不留左右安全边距；
- 按住页面上下拖动可滚动长图；
- 底部有「上一页」「返回详情」「下一页」按钮；
- 阅读器顶部栏不会再被站点顶栏遮住。

说明：

- 本子下载数据保存在本地仓库目录，不写入音声库；
- `bookRoot` 存放 zip 和阅读页图片；`coverRoot` 可以单独留在 SSD，提升主页封面首次加载速度；
- 设置页可分别填写「本地仓库目录」和「封面目录」；
- nhentai API Key / Token 只保存在本机 `books.sqlite3` 的 `book_settings` 表，不提交 GitHub；
- 收藏顺序来自 nhentai 收藏夹分页返回顺序；
- 一次只同步一个收藏任务，避免 API 限流；
- 下载较大的本子会耗时，请保持电脑开机；
- nhentai API v2 的下载功能可能受站点策略/账号权限影响，失败会显示在同步状态里。

---

### 10.8 本子按账号隔离

- 本子 / TG 本子按当前登录的 Kikoeru 用户名隔离，其他账号看不到，也无法通过本子 ID 访问封面或页面；
- 启用 `auth` 后，浏览器通过 Kikoeru 后端的 `/api/helper-books`、`/api/helper-telegram`、`/api/helper-recordings`、`/api/helper` 同源代理访问 helper，helper 三个子进程全部仅监听 `127.0.0.1`，因此通过公网反向代理或内网访问都能安全加载；
- 翻译 / 中文缓存等 helper 接口也统一走 `/api/helper` 同源代理，不再要求访问者直连 `28900`；
- 页面加载、音声缓冲和本子图片加载时，右上角会显示实时加载速度；页面切换、音频缓冲和本子预览/阅读共用同一套测速显示。
- 代理会校验登录 JWT，并把用户名和用户组传给 helper；helper 使用 `helperProxySecret` 校验请求确实来自 Kikoeru 后端；
- 现有的本子库归属 `admin`；新账号初始是本子库为空的状态，不会加载卡住，也不会看到 admin 的本子；
- 每个账号都可以打开「我的本子 → 设置」，填写自己的 nhentai API Key 或 User Token，并同步自己的收藏、下载缺失本子；同步任务、收藏、封面和阅读文件都按 owner 隔离；
- 本子页支持输入 nhentai 链接或本子号，先弹出搜索结果，用户确认后才下载并加入当前账号书库；手动导入通过 `manual_added` 标记保留；
- 本子主页滑到底部自动加载下一页，不再显示「加载更多」按钮；追加本子时增量插入现有瀑布流列，不重建上方卡片，因此不会跳回顶部；
- 本子和 TG 本子的卡片页数改为封面右上角角标，卡片正文只保留标题；移除了表头和本子详情里的「收藏顺序」显示；
- 本子/TG 本子详情页去掉重复的返回按钮和「开始阅读」按钮；页数、TG 用户名放在标题下一行；TG 原帖链接移到这一行并去掉重复的「Telegram」前缀；nhentai 详情也增加打开 nhentai 原帖链接；预览标题旁增加「任意点击开始全屏阅读」提示；标签列宽加宽并禁止换行，避免「艺术家：」等标签被折成两行；
- 漫画阅读器保留连续上下滚动，改为自定义缩放（20%–300%）：顶部 `− / 百分比 / ＋ / 还原` 按钮或双指捏合调整，`还原` 用于一键还原 100% 大小；可缩小到屏幕宽度以下，缩放后可以横向/纵向滚动，横屏可缩小看到完整页；
- 阅读器手动向下滚动时自动隐藏顶部和底部工具栏，把高度让给漫画内容；手动向上滚动时工具栏重新出现（Safari 风格）；点击翻页按钮/半屏翻页等程序化滚动不会误隐藏工具栏；
- 阅读器顶部/底部工具栏改为悬浮覆盖在阅读内容之上，只用 translateY（0.28 秒）和透明度滑入/滑出；不再改变阅读区高度、不再在动画期间或结束时修改 scrollTop，所以上下滑时内容完全跟随手指，dock 出现/消失不会顶页面也不会帮滑一下；翻页定位时按顶部 dock 高度对齐当前页，阅读页容器保留上下 dock 高度的安全内边距以保护首尾页；
- 阅读器旋转屏幕时一次性算好最终布局：直接切换 dock 状态（横屏隐藏全屏 / 竖屏显示），按当前阅读页设置最终 zoom 并只滚动定位一次，不再用多次定时器反复滚动；竖屏→横屏按整个横屏可用高度适配当前页（不超过 100% 宽度）；横屏→竖屏回到当前页、恢复工具栏并按宽度 100% 显示；初始以横屏打开也自动全屏适配；
- 返回导航增加页面缓存：本子列表/详情、TG 本子列表/详情、录播列表、我的收藏、设置、搜索页在浏览器返回或返回按钮时直接恢复原来的 DOM 与滚动位置，不再重新加载整页；阅读器的返回按钮改为真实 history.back，能命中详情页缓存；退出登录会清空缓存；
- 顶部导航 dock，以及侧边菜单的主题色彩模式、列数、标签数、当前账号改为液态玻璃效果（半透明渐变、背景模糊、细描边与内阴影）；卡片和菜单控件统一使用 0.5px 半透明描边并减轻高光阴影，避免边缘显得过粗；
- 顶部导航 dock 去掉底部圆角，使用贴边直角和直线底边，不再和手机屏幕本身的圆角打架；
- 所有蓝色实心按钮（主按钮、播放按钮、当前主题/筛选/排序分段、搜索按钮、录播来源与版本切换等）统一使用黑色文字，浅色/暗色/深黑三种主题全部生效；
- 音声首页、我的本子、我的收藏都带液态玻璃排序悬浮按钮与回顶按钮：点排序弹出选项，点回顶平滑滚回顶部（滚动超过 500px 才显示）；音声首页/收藏复用同一套音声排序字段（收藏额外保留「最近更新」并默认选中），本子支持按收藏顺序（默认）、页数、标题、发售日、入库时间、本子号排序；收藏与各页排序偏好保存在本地；
- 侧边菜单当前账号不再占一整行显示用户名，改成左下角的 46px 圆形液态玻璃头像（显示用户名首字母，完整用户名保留在 title / aria-label）；列数和标签数滑条改成和主题切换一致的 100px 全圆角胶囊；
- 侧边菜单账号头像改到右下角，并与上方设置项拉开 18px 间距；主题切换、列数滑条、标签数滑条取消液态玻璃，恢复普通纯色胶囊/底色样式（`#menuUser` 头像本身保留液态玻璃）；
- 阅读器横竖屏连续切换防回首页：在最早的 `orientationchange` / `screen.orientation change` 事件就冻结当前页码基准并取消冷启动自动对齐定时器，避免旋转时浏览器重排产生的滚动事件把当前页误判成第 1 页；viewport resize 继续沿用同一基准直到旋转完成；
- 本子/TG 本子详情页的预览从瀑布流改为按行 CSS Grid：图片按原图宽高比完整显示（不裁剪），但同一行所有卡片会拉伸到该行最高图片的高度，行高由这一行最高项决定（整行全横图时很矮、有竖图时按竖图高度对齐）；列数继续跟随侧边菜单的列数设置；
- 修复带刘海/安全区的手机横屏转竖屏会自动变成上一页：页码探测基准不再固定 80px，而是至少放在顶部 dock 高度 + 24px 以下；竖屏时页面按顶部 dock 高度对齐后，不会被误判成上一页，反复横竖屏切换页码不会逐次回退；
- 侧边菜单右下角账号圆头像支持点击展开成长胶囊显示完整用户名；展开时左侧弹出「退出登录」按钮，再次点击头像或点击菜单其他区域会收起；收起后恢复首字母圆头像，菜单关闭/重开也会恢复收起状态；
- 音声首页、我的本子、我的收藏的排序支持方向切换：点击当前已选排序再次点击会反转升序/降序，点其他排序则选中该字段并恢复默认方向（本子「收藏顺序」默认升序，其余默认降序）；当前排序弹出面板的选中项显示 ↑/↓ 箭头，方向偏好随字段一起存在本地并随页面快照恢复；本子后端 `/api/books` 增加 `sort=asc|desc` 支持；
- 底部 mini 播放器背景改成和排序 FAB 相同的液态玻璃（半透明渐变、背景模糊、细描边内高光与外阴影），仍保持原来的全宽底栏形状和拖动进度时进度填充上方的波形小山峰；进度填充仍叠在玻璃背景之上；
- 音声卡片（首页/收藏）里的 tag 和声优胶囊同步本子详情页的紧凑样式：左右内边距从 10px 减到 6px、全圆角胶囊、文字居中，同一行能放更多 tag；颜色分类保持不变；
- mini 播放器显示时把排序/回顶悬浮按钮整体上移 24px（排序弹出面板同步上移），不再贴着 mini 播放器；没有 mini 播放器时保持原位；
- 顶部 dock 使用液态玻璃背景时真正让内容从下方滚过：滚动容器改为从视口顶部开始、用顶部内边距保留原有内容起点，这样滚动时卡片/封面会从玻璃 dock 后面经过并被 `backdrop-filter` 模糊；原有内容位置、滚动距离和首页/列表/收藏/录播/设置等页面快照恢复保持一致；
- 全屏播放器下滑收起成 mini 播放器时，封面缩小动画从非等比 transform 缩放改成直接插值 left/top/width/height（背景保持 `background-size: cover`），宽/竖封面在缩小过程中始终保持原比例并按中心逐步裁切成 mini 的正方形，不再被压扁；上滑展开同样恢复；
- 顶部 dock 增加类似漫画阅读器的滚动自动隐藏：内容区向下滑时顶部 dock 平滑上滑收起并变为不可交互，向上滑时重新滑出；滚动到顶部始终显示；程序化滚动/页面快照恢复/初始加载不会误隐藏；路由切换后自动重置为显示；
- 修正全屏↔mini 封面裁切飞行方向：几何插值遵循原进度语义（p=1 全屏位置、p=0 mini 位置），下滑时封面从全屏向 mini 缩小并居中裁切，上滑时从 mini 回全屏逐渐展开；
- 顶部 dock 自动隐藏不再依赖最后输入后的 700ms 窗口，改为和本子阅读器一致的逐帧合并滚动方向检测：上滑显示后立刻反向滚动（哪怕页面/惯性尚未停住）也会立即重新缩回；程序化滚动恢复改为显式同步位置，不误触发隐藏；
- 液态玻璃统一升级：顶部 dock、本子/TG/收藏封面头图、账号胶囊、排序/回顶按钮、排序弹出面板、服务器状态卡使用折射玻璃、高光渐变、高光/暗边和内发光；折射只在已验证的 Chromium 上启用，其他浏览器安全回退到模糊玻璃；mini 播放器的液态玻璃基底改到 `::before` 层，已播放进度为蓝白磨砂玻璃（拖动小山峰同材质）；
- 顶部 dock 滚动阈值改为方向分离：向下滚动累计 8px 即收起；收起后需要累计向上滚动 32px 才重新出现，避免惯性滚动中轻微回弹/回拉就立刻带出 dock；
- 液态玻璃重构为 iOS 风格边缘折射：运行时按每个 `.liquid-glass` 实际宽高/圆角生成 SVG 位移贴图（边缘为梯度位移、中心中性透明），在 Chromium 用 `backdrop-filter` 的 `feImage` + `feDisplacementMap` 做真实透镜弯折，不再使用全屏噪声或高不透明度糊层；动态跟随尺寸变化与页面元素重绘；mini 播放器清除 `will-change:opacity` 让已播放进度条的 `backdrop-filter: blur(24px)` 真正生效，已播放填充恢复为明显模糊的蓝白毛玻璃（拖动小山峰同材质）；
- nhentai 收藏同步状态条不再永久停留：done 提示 2.6 秒后自动消失、失败/取消 4 秒后消失；重新进入本子页只显示真正 running 的同步（后端保留的旧 done 快照不再重新显示）；
- 录播与音声共用 mini 播放器：录播 `<video>/<audio>` 改为脱离路由 DOM 的持久播放会话，路由切换只是把它停放到隐藏容器，不重建不暂停；播放录播会暂停音声并把 mini 播放器换成录播标题/封面/进度/播放状态（带「录播」角标），点击 mini 可回到录播页继续播放，播放按钮可暂停/继续录播；开始播放音声会结束录播接管并恢复音声 mini；切回录播页时复用同一个媒体元素继续播放；Media Session 控制权随音声/录播切换重新绑定；
- 新用户的本子/TG 空状态引导：nhentai 未配置账号时显示「填写 nhentai 账号」引导卡片，未同步时显示「同步收藏」按钮，未配置直接点同步会先打开 nhentai 设置；TG 本子页为每个账号提供网页版 Telegram 登录面板，可填 API ID / API Hash / 手机号、发送验证码、输入验证码和两步验证密码，登录成功后提示「扫描收藏」，不再需要命令行；Telegram API Hash/会话按 owner 仅保存在本机 helper 数据库；
- 液态玻璃表面不再使用左上/右下的两块放射高光填充，改为低对比度的均匀斜向透明底色；顶部 dock、我的收藏/本子/TG 页头卡片、FAB、弹出面板的玻璃效果主要由边缘折射和细描边提供，不再有明显白色色块；
- TG 本子页新增始终可见的链接粘贴框（和 nhentai 搜索框同款位置/样式）：登录后粘贴 `t.me/<频道>/<消息ID>`、`t.me/c/<内部频道ID>/<消息ID>` 或 `telegra.ph/...` 链接，点击「添加本子」即可读取当前账号有权访问的频道/相册并入库；未登录会先提示登录；频道未加入/没有权限、频道或消息不存在、登录失效、请求过频以及网络/代理无法连接 Telegram 时，状态条和 toast 显示中文错误信息；扫描收藏按钮登录后才显示；成功或失败任务完成/失败时给出提示；
- 顶部 dock 的液态玻璃在 SVG 透镜位移前增加与玻璃面板一致的预模糊（`--glass-filter`）：音声详情页/本子页等向上滑回 dock 时，下面经过的大标题不会再透过 dock 显示成第二层重影文字；边缘折射、圆角高光与透明玻璃底色仍保留；
- 顶部 dock 的自动隐藏/显示改为完全不透明的纯位移滑入滑出，不再叠加 opacity 淡入淡出；滚动过程中不会出现半透明玻璃块/白色叠层，收到底后恢复完整液态玻璃显示；
- 浅色主题改为真正的白色而非灰色：页面/内容底色由 `#f5f5f5` 改为 `#fff`，玻璃面板改用更明亮的白色磨砂底色（仍无四角高光填充），音声/录播详情页的整页色调渐变在浅色主题下大幅减淡；浏览器 `theme-color`、Web App Manifest 的默认背景/主题色同步改为白色，颜色方案（color-scheme）随主题切换；
- 本子、TG 本子、录播页面桌面端不再被 `max-width:1280px` 收窄：改为和音声首页相同的 `#content` 全宽布局（相同 16px 外边距、列数设置与 masonry 网格），横屏/电脑浏览器会铺满可用宽度；移动端同样去掉额外页面左右内边距以对齐首页；
- TG 收藏扫描去重改为内容指纹：Telegraph URL 只统一等价拼写（`http/https`、`www`、query/hash），不再用同名标题或日期后缀直接跳过；下载后按该账号已完成本子的逐页图片字节哈希比对，图片内容完全相同→判定转载重复并跳过（`TG_DUPLICATE_CONTENT`，计入跳过），同名但图片有变化→视为作者更新版正常入库（两本都保留）；旧库已完成本子首次比对时懒计算并回填 `content_hash`。本地 `status=done` 的仓库本子不会被扫描、去重或源链接失效删除，只有未完成的临时行重试时才会替换；Telegraph HTTP 404/410 等源链接错误会显示「链接可能已失效；本地已下载的本子不会受影响」，扫描进度区分新链接和上次失败/未完成重试；
- 新增全屏连接状态页：前端轮询 `/api/health`、`/app-version.json`（及可选的 `/updating.json`），连续失败超过 4 秒才显示「服务器无响应」并自动重试/恢复后刷新；健康但发现服务端前端版本与当前页面不一致（或 updating 标记为 true）时显示「正在更新」，稳定后自动刷新到新版本；正常打开不会立即弹出，避免闪烁；离线状态页带「立即重试」，更新状态页带「刷新页面」；
- 本子/TG 本子详情页封面宽度上限放大，横图自动使用更宽的 `cover-wide` 卡片样式（手机铺满内容宽度、桌面最高 620px），竖图使用更宽松的竖图宽度；标签胶囊左右内边距从 11px 减到 6px、文字居中，标签列宽从 4.8em 收到 3.6em、间距收紧，同一行能放更多标签、减少竖向占用；
- 「我的收藏」「我的本子」「TG 本子」顶部统一成同宽同高的液态玻璃卡片（同一套页面内边距、字体、数量字号和卡片高度；本子的同步/设置按钮与数量并排放在卡片右侧）；我的收藏音声改成主页同款瀑布流 work-card，不再使用横排收藏卡片；
- TG 本子页面任务状态只在运行中/失败时显示，完成后自动隐藏状态条和进度条并提示「Telegram 任务完成」，不再一直显示下载完成的文字；
- 阅读器关闭浏览器原生缩放（不再双击放大），连续点击左右区域可快速翻页；横向图片加载完成后按真实宽高比显示，不再因为占位最小高度产生黑边/黑色填充；
- TG 本子主页会记住离开时的滚动位置和当前可见卡片；从 TG 本子详情返回（按钮或浏览器返回）会恢复到原来的位置，不会跳回顶部；
- 本子追加页面不再等待所有封面图片加载完才显示卡片；先按封面占位比例立即插入，下一批封面使用懒加载，加载更多时只等待分页 API 返回；
- 本子主页第一页和追加页的封面都是懒加载，首屏不再一次请求 100 张 3:4 占位封面；返回列表时按滚动位置恢复；
- 侧边菜单新增「加载网速」开关：可隐藏页面/本子/音频的加载速度提示（默认关闭，开启后 localStorage 记住选择）；
- 侧边菜单主入口保留在顶部，设置、管理后台、全面汉化、加载网速、主题和列数/标签数滑动条归到下方设置区（桌面端靠底部，小屏不溢出）；菜单项高度已压紧；「退出登录」移到了「设置」页面底部的「账号」分组；
- 侧边菜单文字整体加大；列数/标签数不再单独占一行标题，平时在右侧显示「列数」「标签数」，拖动调节时才显示对应数字；松手/取消触摸/键盘结束/失焦后都会恢复文字，并带淡出淡入过渡；
- 每个账号有独立的 nhentai API Key / User Token / autoDownload 设置；仓库目录、代理和 API 地址仍由管理员统一配置；
- 每个账号可以独立登录自己的 Telegram 账号、扫描收藏和导入帖子，TG 登录会话与书库均按 owner 隔离；旧版 admin 登录文件自动兼容；
- 新账号默认书库为空，填写自己的 nhentai 凭据并点击「同步收藏」后才会出现自己的本子。
- 需要在 `docker-compose.yml` 的 kikoeru 服务设置与 helper `config.json` 相同的 `HELPER_PROXY_SECRET` / `helperProxySecret`。
- 本子 API 已拆分为独立的 `books-service.js`（默认 28902），watchdog 同时守护 `server.js`（28900）和 books-service；Kikoeru 的 `/api/helper-books` 通过 `HELPER_BOOKS_PORT` 指向 28902，因此书库更新或重启不会中断正在进行的 TG 扫描；
- 全面汉化 API 由独立的 `zh-service.js`（默认 28904）提供，Kikoeru 的 `/api/helper/api/zh` 通过 `HELPER_ZH_PORT` 指向它；watchdog 会同时守护该进程；
- **Apple Music 风格液态玻璃与底部导航（`v216`–`v238`）**：
  - 升级为中性暗透色调的物理液态玻璃（单通道消色差 Snell 折射 + 菲涅耳镜面边缘 + 指针随动高光），全站圆角统一为 4 档规范（`--radius-xs/sm/md/lg/pill`）；
  - 新增 Apple Music 风格底部液态玻璃导航 Dock（顺序：`本子 / TG本子 / 音声 / 我的收藏 / 录播`），全标签高亮、切换带 Q 弹横向滑动胶囊，并支持 iOS 26 风格向下滚动折叠为单行高度（播放时左圆球 + 右 mini 播放器，上滑或点击圆球错峰展开，展开期间高亮胶囊实时跟随且暂停折射贴图逐帧重建）；
  - mini 播放器改为 Apple Music 胶囊内全高进度填充（拖动时胶囊平滑增粗、移除残影），全屏↔mini 播放器改为上升卡片 Sheet 过渡、1:1 跟手下滑收起，封面缩放按原图比例居中裁切不压扁；
  - 各主页顶部统一为无边框 Apple Music 大标题排版与一致的右上角操作按钮位置；修复搜索浮层越界、返回恢复页面快照闪屏、`录播` / `我的收藏` / `TG 本子` 首次切换卡顿（非阻塞进页、单次批量瀑布流测量、TG 封面懒加载与占位快排），并让录播页和收藏页同样受侧边菜单「列数」滑块实时控制；
- **`asmr.one` 账号登录与收藏夹同步（我的收藏页）**：
  - 在「我的收藏」页右上角新增「登录 / 同步 asmr.one」与设置按钮，支持用户名+密码登录（仅换取 JWT Token，不保存明文密码）或直接粘贴 Bearer Token，并支持多镜像线路自动回退（`api.asmr-200.com` / `api.asmr-300.com` / `api.asmr-100.com` / `api.asmr.one`）与代理配置；
  - 自动拉取 `asmr.one` 的进度/评分（想听 / 在听 / 已听 / 重听 / 搁置）与自定义/收藏播放列表，匹配本地 `t_work` 后自动合并写入当前账号的本地 `t_review` 收藏，并在收藏页展示 `asmr.one 收藏夹` 胶囊切换栏及「全部 / 本地已有 / 未入库」筛选；未入库作品通过本机缓存代理显示封面，点击可直达 `asmr.one` 原作品页；
  - 后端模块位于 `translate-helper/asmrone.js`（挂载于 `/api/asmrone/*`，经 Kikoeru `/api/helper/api/asmrone/*` 同源鉴权代理访问），Token 与同步数据按账号隔离保存在 `sqlite/asmrone.sqlite3`。
- **近期优化与新增功能（`v239`–`v249`）**：
  - **TG 本子 / 录播 / 阅读器体验**：补齐 TG 本子与录播页的排序与回顶悬浮按钮；录播支持分类筛选与来源别名配置；漫画阅读器修复双向横竖屏旋转时的页码锁定；
  - **管理员局域网自动直连**：支持管理员在同一局域网下自动加密切换至内网连接并在断开时无感回退，前端与公开接口不暴露任何服务器地址；
  - **公网与缓存性能优化**：连接状态改为单请求自适应低频心跳与非打断式更新提示；自托管图标字体与 `socket.io`；封面启用无 Token URL、响应式缩略图与 7 天缓存；顶栏保持左右对称；「加载网速」默认关闭；
  - **管理后台成员数据大小统计**：「成员」页新增总磁盘占用概览卡片与各账号「数据大小」列（`translate-helper/user-storage.js`，增量缓存于 `sqlite/storage-cache.sqlite3`）。
- **全栈安全加固、录播瀑布流与多线路无感切换（`v250`–`v260`）**：
  - **录播页瀑布流自适应高度**：录播列表由等高行 CSS Grid 改为与音声、本子、收藏一致的多列瀑布流布局，卡片高度按实际标题/来源内容自适应，不再强制同排等高，并实时响应列数滑块与窗口宽度变化；
  - **多线路全自动无感切换与离线外壳缓存（`sw.js` + `net-switch.js`）**：移除独立手动切换开关；通过本地浏览器离线外壳缓存与 HTTPS Service Worker，解决内网标签页在离家后无法启动的问题；采用单向智能策略——处于内网时 **0 定时扫描**，出门断网靠 API/流媒体超时（`2.2s~2.5s`）页内无刷新秒切公网并自动透明重试续播；处于公网前台时通过操作顺带检测（15s 节流）与低频扫描（25s）自动回切内网；针对 iOS「添加到主屏幕」独立 WebApp 提供防越域弹窗保护与 `<head>` 首屏预渲染主题同步，前端与公开接口零服务器地址暴露；
  - **账号密码长度规则统一**：注册与后台新增用户统一为用户名 `2~32` 位、密码 `3~64` 位，登录兼容已有短用户名账号，完整透传 `422` 校验提示；
  - **辅助服务隔离与凭据静态加密**：`server.js`（`28900`）、`books-service.js`（`28902`）、`zh-service.js`（`28904`）彻底解耦为独立进程（新增 `http-common.js` 与 `zh.js`），全部仅绑定 `127.0.0.1` 并强制校验 `x-kikoeru-proxy-secret`；`watchdog.js` 增加 `translate-helper/logs/` 5MB 日志自动轮转；SQLite 中保存的 nhentai API Key/Token、Telegram Session/API Hash、`asmr.one` Token 基于本机 `.credentials.key` 自动进行 AES-256-GCM 静态加密；
  - **数据库与前端稳定性修复**：自动迁移 `tg_books` 多用户 `UNIQUE(owner, source_url)` 与 `tg_link_tags` 账号隔离主键，补齐复合索引与 `PRAGMA busy_timeout = 5000`；修复封面 `type` 参数路径限制、SSRF 协议限制、压缩包软链接清理、前端 DOM XSS 转义、播放列表跨曲目同名字幕错配、「关闭字幕」设置生效以及本子详情百页预览懒加载。
- **录播纯音轨提取、翻译进度修复、全作品字幕匹配与底部 Dock 滑动手势（`v261`–`v263`）**：
  - **录播纯音轨按需提取与全屏播放器模式**：在录播视频选择「仅播放音频」且无现成音频版本时，服务端通过 `ffmpeg` 按需提取 `.m4a` 纯音轨（AAC/MP3/ALAC 无损流复制，其余转 AAC 192k + `+faststart`）并进行 LRU 缓存（默认上限 3GB / 40 个文件），大幅降低移动网络流量消耗；支持录播全屏播放器模式（`recording-mode`）与拖动定位；录播索引自动忽略 `.tmp`/`.part`/`.ytdl`/`.f*.ext`/`.merging.*` 等下载合并临时文件，并支持来源别名子串匹配与长文件名安全截断去重；
  - **字幕翻译进度可靠性与队列体验修复**：完整适配 Faster-Whisper v1.10 输出格式（含 `Smart VAD` 分段与写入阶段），修复 `latest.log` 清空竞态和外部进程覆写同一日志导致的串台（结合磁盘已生成字幕文件兜底估算进度）；新增 `.active-translate-job.json` 状态持久化，helper 重启后自动重连仍在运行的子进程；本机存在其他外部 Whisper 进程时自动入队等待而非误报 `409 BUSY`；修复同作品重复提交/已完成任务误判为排队中、队列项进度展示以及切换线路后的轮询自动重试；
  - **全作品字幕匹配与多编码/多格式解析**：新增前端文本编码自动检测（BOM → 严格 UTF-8 → HTTP charset → GB18030 / Shift_JIS / Big5 启发式评分），解决 GBK 等非 UTF-8 字幕乱码；新增作品级跨目录字幕解析器（同目录 → 字幕子目录 → 兄弟目录，兼容 NFKC、SE 变体词与汉化字幕包安全音轨号兜底）、多候选字幕回退加载与会话恢复懒加载，并增强对带编号 LRC、空白结束标记、3 位分钟时间戳、无小时 VTT 与 ASS 字幕的解析；
  - **弹窗与浮层动画升级**：为确认对话框、Toast（修复并保留液态玻璃样式）、排序浮层、翻译进度面板/气泡（含拖拽贴边 FLIP 弹性吸附）、侧边菜单与网速徽标加入统一弹簧进出场过渡动画，对话框支持按 `Escape` 键关闭；
  - **Apple Music 风格底部 Dock 滑动切页手势**：有 mini 播放器且底部 Dock 折叠为左侧圆球时，按住左侧圆球直接向右滑动即可展开导航栏并丝滑滑动选择任意页面，松手自动跳转并复原；展开状态下同样支持在底部 Dock 上横向拖拽液态玻璃胶囊选页，带速度拉伸、边缘橡皮筋回弹、悬停放大、竖向滑离取消与微震动反馈。

---

### 10.9 录播

- 侧边菜单「录播」是管理员页面，读取 helper `config.json` 的 `recordingRoots`；
- 支持 mp4 / mkv / webm / mov 视频和 m4a / mp3 / aac / wav / flac 等音频；同一个文件名（去掉扩展名）的多种格式会合并成一张卡片，在播放页可切换 MP4 / M4A 等版本；
- 录播目录按日期倒序显示，可按来源筛选和搜索标题；视频缩略图由 ffmpeg 从视频中截取并缓存到 `recordingCoverRoot`，音频或取帧失败时显示占位图；
- 录播列表采用与音声、本子一致的多列瀑布流布局（按最短列排布，不强制同排卡片等高，实时响应列数滑块与窗口宽度变化）；封面显示「无音频」提示、素/荤分类角标与总时长，正文显示清洗日期前缀后的标题以及来源与日期；时长/音轨/视频编码由后台异步 ffprobe 探测并缓存到 Kikoeru 数据目录的 `recordings-meta-cache.json`，首次加载后自动刷新补齐；
- 播放页使用浏览器原生视频/音频播放器，支持拖动进度（管理员通过同源代理流式播放，支持 Range 请求）；文件缺失或损坏时会提示无法播放；
- 视频播放页提供「仅播放音频」按钮：切换到 `<audio>` 播放（优先使用同名 M4A 等音频版本；没有音频版本时由服务端经 `?audio=1` 按需提取纯音轨 `.m4a` 并做本地 LRU 缓存，AAC/MP3/ALAC 无损流复制，无需每次传输整条视频流），用于手机锁屏后继续播放与节省流量；切换时保留当前播放时间和播放/暂停状态，音频模式中也可点「显示视频」切回；
- 录播扫描自动忽略 `.tmp` / `.part` / `.ytdl` / `.f*.ext` / `.merging.*` 等下载或合并中的临时文件，并支持来源别名最长前缀子串匹配与长文件名安全截断去重；
- 视频播放/切音频/切换格式/返回录播时都会保留当前播放时间和播放状态；播放器显示「正在加载」「缓冲中」「网络较慢」等状态，不再无提示卡住；
- 录播视频/音频直接通过 `/api/recordings/media` 流式读取原文件（支持 Range），视频解码全部在手机/电脑浏览器本地完成。服务器不进行兼容转码，也不使用服务器 CPU/GPU 播放视频；
- 浏览器是否支持某种视频编码由手机系统和浏览器决定（浏览器可自行使用硬解或软解）；网页无法强制浏览器切到软件解码。若浏览器无法解码某个 HEVC/AV1 视频，会提示播放失败；可点「仅播放音频」或换支持该编码的浏览器/系统播放器；
- 侧边菜单「录播」会清空之前的搜索词和来源筛选回到全部；已选来源标签再点一次会取消筛选回到全部，列表刷新/返回不会丢失筛选但可从菜单重置；
- 播放器在视频 8 秒、音频 10 秒仍无可用数据时会显示超时原因，不再一直只有加载提示；
- 音频播放页（音频文件、M4A 版本或「仅播放音频」模式）改为类似音声详情页的封面居中布局，使用封面模糊背景；视频播放页用封面/关键帧的主色作为页面氛围背景色；
- 录播详情页的背景色改为 `#content` 整个滚动区的固定渐变背景，一直铺满屏幕底部，不再在内容容器末尾突然截断；音视频详情都使用；
- 正在被外部转码/下载工具写入的录播可能暂时缺少 moov（无法探测）；这种条目会提示「这个录播文件尚未处理完或已损坏」，等写完后刷新即可；视频编码缓存会随文件大小/修改时间变化重新探测；
- 视频 8 秒后仍无法开始播放时，提示改为可能是浏览器不支持该视频编码或网络较慢，并建议尝试「仅播放音频」，不再使用「文件是否已生成完」这种容易误解的措辞；
- 录播封面/视频接口只接受管理员登录 JWT，经 `/api/helper-recordings` 同源代理访问，不直接暴露宿主机路径；
- 录播列表返回时保留离开前的滚动位置；搜索词和来源筛选在当前会话中也保留。

---

## 11. 翻译行为说明

### 11.1 全面汉化

- 模型：`hy-mt3-1.8b`
- 本地 LM Studio，不联网翻译
- 只替换语言，不润色、不改写
- 标点、数字、英文、空格尽量按原文保留
- `「」` 不会被改成 `“”`
- 原文的 `、` 不会被改成 `，`
- 省略号数量保持
- 社团、声优、标签保持原文
- 当前视口 + 约 1.5 屏预加载
- 滚动才继续，不扫描全库
- 离开页面后只提交已发现内容，后台低优先级处理
- 字幕提前预翻译约 12 条

### 11.2 字幕翻译

- Faster-Whisper v1.10
- 海南鸡 v2 5000 小时日文转中文模型
- 智能 VAD 分段
- 单任务串行队列
- 每个浏览器会话独立显示/取消自己的任务
- 任务状态默认只返回给发起者

### 11.3 缓存

全面汉化缓存：

```text
<Kikoeru 数据目录>\sqlite\zh-cache.sqlite3
```

只保存文本翻译结果，不写入原始音声目录，也不改写字幕文件。

---

## 12. 目录结构

```text
kikoeru-source/
├── api.js                     # JWT / 路由挂载
├── app.js                     # Express 入口
├── auth/                      # 认证
├── config/                    # 后端配置
├── database/                  # SQLite schema / 查询
├── filesystem/                # 扫描 / 目录 / 字幕关联
├── routes/                    # API 路由
├── scraper/                   # 元数据抓取
├── dist-new/                  # 原生前端源文件（含 sw.js 离线外壳）
├── dist/                      # 运行时前端
├── translate-helper/          # 本地辅助服务（仅监听 127.0.0.1）
│   ├── http-common.js         # 代理鉴权 / AES-256-GCM 凭据加密 / SSRF 防护
│   ├── server.js              # Whisper 翻译 / TG 导入 / asmr.one / 路由辅助 (28900)
│   ├── asmrone.js
│   ├── books.js
│   ├── books-service.js       # 本子图库 / TG 标签 / 录播只读服务 (28902)
│   ├── recordings.js
│   ├── telegram.js
│   ├── telegram-tags.js
│   ├── user-storage.js
│   ├── zh.js                  # 本地 LLM 全面汉化核心与缓存队列
│   ├── zh-service.js          # 独立全面汉化服务 (28904)
│   ├── config.example.json
│   ├── install-autostart.js
│   ├── watchdog.js
│   └── README.txt
├── docker-compose.yml
├── Dockerfile
├── package.json
└── README.md
```

> `frontend/` 是上游 Quasar 前端源码，不是本项目实际使用的原生前端。UI 修改以 `dist-new/` 为准。

---

## 13. 常见问题

### Q1：点击「翻译本目录」报代码 1

按顺序检查：

1. `translate-helper/config.json` 里的 `whisperDir` 是否存在；
2. `batFile` 是否与目录中的脚本名完全一致；
3. 中文路径是否乱码；
4. 单独运行 `.bat` 是否正常；
5. 查看 `Faster-Whisper` 目录下的 `latest.log`。

典型错误是 `batFile` 写成乱码，例如：

```text
运行(GPU,低显存模式).bat
```

而新版 v1.10 的脚本已经变成：

```text
运行(翻译)(GPU).bat
```

### Q2：提示 `BUSY` / 已有任务

说明队列里已有任务：

- 等当前任务完成；
- 或在当前任务的页面取消；
- 不要重复点击同一目录。

### Q3：全面汉化没有反应

1. LM Studio 是否加载了模型；
2. Local Server 是否是 `31234`；
3. `http://127.0.0.1:28904/health` 是否正常返回，网页登录管理员后访问 `/api/helper/api/zh/status` 是否 `ready:true`；
4. `config.json` 的 `llmModel` 是否与 LM Studio 模型名一致；
5. 浏览器是否硬刷新过。

### Q4：模型输出拒绝回答/粤语/繁体

helper 会自动检测并重译一次；仍失败会保留原文，不会显示拒绝句。

如果大量出现，请检查：

- 模型是否加载正确；
- 是否需要更新 LM Studio；
- 是否使用了错误的模型名。

### Q5：字幕时间轴不准

优先使用 Faster-Whisper v1.10，并确认：

- 使用 `-translate` 包；
- 使用 `运行(翻译)(GPU).bat`；
- 查看 `generation_config.json5` 的 VAD 参数；
- 长音频优先保持默认智能 VAD 分段。

### Q6：显存不足

- 8GB：优先普通 GPU 模式
- 6GB：低显存模式
- 4GB：低显存模式或 CPU
- 报 CUDA OOM 时不要同时跑两个 Whisper 任务

### Q7：端口冲突

- Kikoeru 默认 `8888`
- helper 默认 `28900`
- LM Studio 默认 `31234`

改端口后，前端、helper 配置和 Docker 映射要同步修改。

### Q8：Docker 里看不到新前端

确认容器挂载了宿主机的 `dist`，或者重新构建镜像：

```powershell
docker build -t kikoeru-custom:latest .
docker compose up -d
```

浏览器强制刷新。

---

## 14. 升级与回滚

### 14.1 升级项目

```powershell
cd D:\Kikoeru
git pull
docker build -t kikoeru-custom:latest .
docker compose up -d
```

升级前备份：

```text
config/config.json
sqlite/
covers/
```

### 14.2 升级 Faster-Whisper

1. 下载新版 `-translate` 包
2. 解压到新目录，不要覆盖旧目录
3. 先单独测试
4. 修改 helper 的 `whisperDir` 和 `batFile`
5. 重启 helper
6. 失败时改回旧目录

示例回滚配置：

```json
{
  "whisperDir": "D:\\Faster-Whisper",
  "batFile": "运行(GPU,低显存模式).bat"
}
```

### 14.3 清理翻译缓存

关闭全面汉化后，可以删除：

```text
sqlite\zh-cache.sqlite3
```

重启 helper 会重新建立空缓存。

---

## 15. 开发与检查

```powershell
node --check dist/js/api.js
node --check dist/js/app.js
node --check dist/js/net-switch.js
node --check dist/js/player.js
node --check translate-helper/http-common.js
node --check translate-helper/server.js
node --check translate-helper/recordings.js
node --check translate-helper/zh.js
node --check translate-helper/zh-service.js
node --check translate-helper/books-service.js
node --check translate-helper/asmrone.js
node --check translate-helper/books.js
node --check translate-helper/user-storage.js
```

资源版本：

```text
dist/index.html 当前 ?v=263
```

修改前端后同时更新 `?v=` 与 `app-version.json`，避免浏览器继续使用旧缓存。

检查服务：

```powershell
Invoke-WebRequest http://127.0.0.1:8888/
Invoke-WebRequest http://127.0.0.1:28900/health
Invoke-WebRequest http://127.0.0.1:28902/health
Invoke-WebRequest http://127.0.0.1:28904/health
```

---

## 16. 安全与隐私

- 音声、字幕、封面和数据库不要提交到 GitHub；
- `translate-helper/config.json`、`translate-helper/.credentials.key` 与 `translate-helper/.active-translate-job.json` 不要提交，里面包含本机路径、运行态任务记录或本地静态加密密钥；
- `28900` / `28902` / `28904` 端口默认仅监听 `127.0.0.1`，不要直接暴露到局域网或公网；
- 本子同步需要 nhentai API Key/Token，Telegram 与 `asmr.one` 仅保存登录态凭据，这些凭据在本机 SQLite 中均已通过 `.credentials.key` 进行 AES-256-GCM 静态加密，不要提交到仓库或发到聊天；
- 本子下载内容只保存在本机仓库目录；
- 如果要在局域网以外访问，请使用反向代理、VPN 或认证；
- `clientId` 只是浏览器会话隔离，不是强认证；
- 生产环境请修改后端 `jwtsecret` 和 `md5secret`；
- 翻译全部在本机完成。

---

## 17. 上游与许可证

- 上游后端：<https://github.com/kikoeru-project/kikoeru>
- 上游前端：<https://github.com/kikoeru-project/kikoeru-quasar>
- 本定制仓库：<https://github.com/AMYdd00/kikoeru>
- License: GPL-3.0-only，详见 [LICENSE](LICENSE)

本项目保留上游版权与许可证。前端定制、翻译 helper、本地化逻辑作为同仓库扩展发布。
