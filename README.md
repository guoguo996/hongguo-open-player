<p align="center"><img src="src/client/assets/app-icon.png" alt="红果播放器 Plus 图标" width="96" height="96"></p>

<h1 align="center">红果播放器 Plus</h1>

<!-- <p align="center">跨平台红果短剧原生桌面客户端 · 基于 <a href="https://github.com/guoguo996/hongguo-open-player">hongguo-open-player</a> 的增强版</p> -->

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-GPL--3.0-blue.svg" alt="License: GPL-3.0"></a>
  <img src="https://img.shields.io/badge/Platform-Windows%20x64%20%7C%20macOS%20arm64%2Fx64-2f81f7.svg" alt="Platform">
  <img src="https://img.shields.io/badge/Node.js-%E2%89%A518-339933.svg" alt="Node.js">
  <img src="https://img.shields.io/badge/Electron-45-47848f.svg" alt="Electron">
</p>

一款基于 **Electron + Node.js / Express + Vue 3** 的红果短剧桌面播放客户端，支持 Windows 与 macOS。无需安装安卓模拟器，内置本地流媒体代理与实时解密，提供剧目浏览、搜索、沉浸式播放、弹幕、账号云端记录、批量下载与离线播放等能力。

> 本项目仅用于个人学习与流媒体处理技术研究，不提供、不存储、不分发任何音视频文件，详见文末免责声明。

---

## ✨ 功能一览

### 📺 内容发现

- **推荐流**：接入红果官方个性化推荐，全屏沉浸式预览，滚轮或「换一个」切换剧目，一键进入完整播放页
- **热门榜单 / 真人短剧 / 精品漫剧**：分类分页浏览，海报卡片展示集数、题材与简介
- **搜索**：按剧名、演员、题材检索，自动保存最近 10 条搜索记录，支持单条删除与清空
- **剧目详情**：热度、评分与评价数、点赞数、题材标签、剧情简介与整季剧评，支持一键复制剧名、收藏与继续播放

### 🎬 播放体验

- **免模拟器原生播放**：桌面端直连播放，告别笨重的安卓模拟器
- **实时流式解密**：基于 CENC-MP4 容器动态重写（消除 `sinf` 还原为 `avc1`/`hvc1`）的本地代理，支持标准 HTTP Range 分片与任意拖动进度
- **清晰度切换**：自动 / 1080P / 720P / 540P / 480P / 360P，自动续播到当前进度并持久化；不支持 HEVC 的环境自动回退 H.264
- **ByteVC2 播放**：加密片源边转码边播放，跳转到未转换位置时按需生成，不支持分片时自动回退完整转换
- **弹幕**：可调节显示行数（1 / 3 / 5）、滚动速度、不透明度、字号（12–45px），支持「高赞优先」
- **选集与连播**：分组选集侧栏，支持上一集 / 下一集与自动连播
- **系列全季**：自动识别同系列各季并按顺序排列，播放侧栏或大图弹窗一键换季
- **沉浸式画幅**：竖屏 9:16 与横屏 16:9 均按视口等比铺满，支持全屏、双击全屏与铺满模式
- **进度记忆**：本地保存每部剧的集数与精确秒数，随时继续播放

### 👤 账号与云端同步

- **双登录方式**：扫码登录或短信验证码登录红果账号
- **云端记录**：红果记录（观看历史）、点赞记录、收藏记录、预约记录（区分未上线 / 已上线），从记录点开可按云端进度续播
- **互动操作**：播放页点赞 / 收藏；系列全季弹窗可预约待上线的相关作品（下一季），写操作均采用二次确认并在提交后回读校验
- **互动数据**：播放页展示当前集点赞数、评论数与整剧收藏数，评论支持查看回复与点赞

### 📥 下载与离线

- **批量下载**：按集数范围或自定义区间下载，清晰度跟随当前播放设置
- **任务管理**：任务列表统一查看进度，支持暂停、继续、取消任务，并可删除已下载分集
- **本地点播**：已下载分集点击直接播放本地文件，免解密秒开
- **离线兜底**：上游接口不可用时，可用已下载的分集清单继续观看

### 🖥️ 桌面与系统

- **跨平台打包**：Windows（NSIS 安装、单文件便携、ZIP）与 macOS（Apple Silicon / Intel 的 DMG、ZIP）
- **老板键**：自定义全局快捷键，任意界面一键隐藏 / 恢复应用
- **快捷键全覆盖**：空格/K 播放暂停、↑/↓ 切集、←/→ 快进退、F 全屏、J 侧栏、M 静音等
- **运行诊断**：内置日志查看，菜单可生成新的设备 ID、检查版本更新

---

## 📸 界面预览

> 截图为实际运行画面，界面细节可能随版本迭代调整。

### 播放与互动

![播放页：竖屏短剧画面、弹幕与右侧选集/详情侧栏](docs/screenshots/theater-playback-v2.png)

### 浏览与搜索

![短剧目录：分类导航与海报卡片](docs/screenshots/catalog-overview-v2.png)

![搜索与最近搜索](docs/screenshots/search-history.jpg)

### 系列全季

同一系列的多季短剧自动聚合，按季顺序排列，点选即换季播放。

![系列全季弹窗](docs/screenshots/series-seasons.jpg)

### 账号云端记录

登录红果账号后可查看并续播云端记录。

![红果记录](docs/screenshots/record.png)

![收藏记录](docs/screenshots/collect.png)

![预约记录](docs/screenshots/reserve.png)

### 本地观看历史

![本地历史](docs/screenshots/watch-history-v2.png)

---

## 🚀 快速开始

### 环境要求

| 项目 | 要求 |
| --- | --- |
| Node.js | 18 及以上（建议 20 LTS / 22 LTS） |
| 包管理 | npm |
| Python（推荐） | Python 3，需包含 `requests`、`pycryptodome`、`unicorn`，用于 SDK 取源 Helper；缺失时自动回落 App 取源通道 |
| 网络 | 需可访问红果 / 番茄相关服务 |

> 取源优先走 SDK Helper，失败后自动回落 App 通道。Windows 正式安装包已内置 Python 运行时与取源物料，无需额外安装；macOS 安装包暂未内置，没有可用 Python 或设置 `HONGGUO_SDK_PYTHON` 时会回落到 App 通道，取源成功率与稳定性较低。

### 源码运行

```bash
# 1. 克隆仓库
git clone https://github.com/guoguo996/hongguo-open-player.git
cd hongguo-open-player

# 2. 安装依赖
npm install

# 3. 启动桌面客户端（Electron 原生窗口）
npm run app
```

### 浏览器 / 后台服务模式

适合在家庭服务器、NAS 或局域网环境中运行：

```bash
# 启动本地服务，浏览器访问 http://127.0.0.1:8900
npm start

# 启动服务并自动打开浏览器
node src/server/index.js --open
```

也可使用一键脚本（自动检测 Node.js 并安装缺失依赖）：

- Windows：双击 `start.bat`
- macOS / Linux：`./start.sh`

### 构建安装包

```bash
npm run build:win    # Windows x64：NSIS 安装包 + 便携版 + ZIP
npm run build:mac    # macOS：arm64 / x64 的 DMG + ZIP
npm run build:all    # 一次构建 macOS 与 Windows
```

构建产物输出到 `dist-electron/`。

### 测试

```bash
npm test             # 单元回归 + 真实接口端到端测试
npm run test:unit    # 仅本地回归，不访问上游网络
npm run test:e2e     # 真实接口端到端（需联网）
```

端到端测试使用独立临时目录，不会修改个人观看记录、收藏或设备数据。

---

## ❓ 常见问题

### macOS 提示「应用已损坏，无法打开」

安装包未使用 Apple 开发者证书签名与公证，系统安全检查可能拦截；也可能是下载损坏。请先重新下载并拖入「应用程序」，确认来源可信后执行：

```bash
xattr -dr com.apple.quarantine "/Applications/红果播放器 Plus.app"
```

该命令只移除此应用的下载隔离标记，不会关闭系统安全检查。若系统明确提示恶意软件，请勿执行。详见 [Apple 官方说明](https://support.apple.com/zh-cn/102445)。

### 打开剧集报错、取不到分集或播放失败

红果上游接口与签名策略变动频繁，遇到此类问题按顺序排查：

1. **更新到最新版本并重启应用**：服务端代码（`src/server`）改动需要重启进程才会生效
2. **生成新的设备 ID**：右上角菜单 →「生成新的设备ID」，重新注册匿名设备后重试
3. **查看运行日志**：菜单 →「打开日志目录」，关注 `[AppRequest]` 诊断行中的 `outcome`、`business_code` 与 `logid`
4. 若仍失败，多半是上游接口封锁或限流，可提交 Issue 并附上日志片段

### 播放取址诊断说明

- `[AppRequest]` 记录每次 App 接口响应的域名、路径、HTTP 状态、耗时、正文长度、业务码与 `logid`
- `request_id` 标识单次请求，`playback_id` 关联同一次播放的主备接口，`device_key` 为设备身份摘要
- 空正文记为 `EMPTY_RESPONSE`，代表响应为空，不能单独据此判定设备被封禁
- 日志不记录 Cookie 值、签名与响应正文；`GET /api/device` 的 `session` 字段提供会话摘要
- 全链通道对同一设备连续空响应时，播放链路进入冷却（`RATE_LIMIT_COOLDOWN`），优先切换设备池中历史可用的老设备，池耗尽后才注册全新设备

### 数据保存在哪里？

均在项目 `data/` 目录（源码运行）或应用用户数据目录（安装包运行）：

| 文件 | 内容 |
| --- | --- |
| `user_data.json` | 观看历史、收藏、最近搜索、偏好设置 |
| `device.json` | 匿名播放设备身份（可随时重新生成） |
| `account_session.json` | 红果账号登录凭据（加密存储，可退出登录清除） |

---

## 🏗️ 项目结构

```
src/
├── electron/        Electron 主进程与预加载脚本（窗口、老板键、目录选择）
├── server/          Node.js / Express 本地服务
│   ├── index.js     HTTP 路由与本地会话鉴权
│   ├── native/      上游协议与数据源（App/官网目录、搜索、取源、解密、账号、弹幕）
│   └── services/    业务服务（播放流、流式分片、下载、本地存储、日志）
└── client/          Vue 3 单页界面（播放器、目录、记录、设置）
vendor/              SDK 取源 Helper 与 ByteVC2 解码物料
build/               图标、转码与打包资源
docs/                设计与参考文档、界面截图
test/                单元测试与端到端验证脚本
```

**技术栈**：Electron 45 · Node.js / Express 5 · Vue 3 · Axios · tough-cookie / CookieJar

---

## 📚 相关文档

- [🚀 快速开始与安装指南](docs/快速开始.md)
- [🎮 播放器交互设计与键盘焦点](docs/播放器交互设计.md)
- [📐 产品设计与技术架构（早期方案）](docs/产品设计与技术架构.md)
- [🔍 参考项目架构解析：hongguo-player](docs/hongguo-player-architecture.md)
- [🔍 参考项目架构解析：hongguo-drama](docs/hongguo-drama-architecture.md)
- [🔍 参考项目架构解析：hongguo-downloader（云端交付链路）](docs/hongguo-downloader-architecture.md)
- [🧪 真机接口验证与方案报告](docs/验证与实现方案.md)
- [🔐 hongguoTV 接口加密解密伪装学习笔记](docs/hongguoTV-接口加密解密伪装学习笔记.md)

---

## 💡 参考项目与致敬

本项目在协议解析、媒体解密与交互设计上参考了社区优秀开源项目的实践：

### 🔐 视频流解密与核心算法

- [`zhangbaio/hongguo`](https://github.com/zhangbaio/hongguo)：红果协议解析与媒体解密研究，提供 CENC 解密与移动端协议参考
- [`N3urda/hongguoTV`](https://github.com/N3urda/hongguoTV) / [`woshishiq1/drpys`](https://github.com/hjdhnx/drpy-node)：开源短剧爬虫与算法派生实践，提供 Spade-A 派生 AES 密钥计算逻辑参考
- [`jackotom/hongguo-drama`](https://github.com/jackotom/hongguo-drama)：MP4 CENC 容器重写（消除 `sinf` 还原为 `avc1`/`hvc1`）与 SDK 取源物料参考
- [`wxyzh/ffmpeg-bvc2`](https://github.com/wxyzh/ffmpeg-bvc2)：ByteVC2 解码补丁与构建方案参考
- [`librempeg/librempeg`](https://github.com/librempeg/librempeg)：ByteVC2 解码支持，上述补丁的上游来源

### 🖥️ 客户端产品与交互设计

- [`yangbin1322/hongguo-player`](https://github.com/yangbin1322/hongguo-player)：第三方 macOS 客户端，提供 9:16 沉浸式竖屏观影与交互原型参考
- [`guoguo996/hongguo-open-player`](https://github.com/guoguo996/hongguo-open-player)：本项目的基础版本

### ☁️ 云端长任务与交付链路

- [`parallelpan/hongguo-downloader`](https://github.com/parallelpan/hongguo-downloader)：公开的架构与工程实践文档（CC BY-NC 4.0，不含可执行源码），提供任务队列、下载与打包解耦、流式 ZIP 等设计参考；解析见 [架构解析](docs/hongguo-downloader-architecture.md)

---

## ⚖️ 免责声明

1. **学习与技术交流**：本项目仅供个人学习、多媒体流处理与跨平台桌面应用开发技术交流，不用于任何商业用途。
2. **实现来源**：项目的协议处理与媒体解密逻辑参考社区已开源的项目与公开技术资料。
3. **内容来源与版权**：所有短剧音视频数据与元信息均实时请求自公开网络服务，本项目不提供、不存储、不分发任何音视频资源文件，请支持正版内容。
4. **侵权与异议**：本项目尊重原创内容与知识产权。如权利人认为存在不当之处，可通过 Issue 联系作者，作者将在核实后及时删除或修改相关内容。

## 📄 许可证

本项目基于 [GPL-3.0](LICENSE) 许可证开源。
