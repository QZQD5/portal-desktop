# 构建、打包与交付

本文对应 `package.json`、`scripts/build-portal.mjs`、`scripts/prepare-desktop.mjs` 和 `forge.config.ts`。桌面版本由 `package.json` 决定；根目录 `VERSION` 记录当前适配的 Loom 上游版本，二者独立。

## 支持范围与前置条件

| 环境 | 前置条件 | 当前交付状态 |
| --- | --- | --- |
| macOS | Git、Node.js 22.12+、npm、Rust stable、Xcode Command Line Tools | Apple Silicon（arm64）和 Intel（x64）分别原生构建 `.app` / DMG / ZIP |
| Windows | Git、Node.js 22.12+、npm、Rust stable MSVC 工具链、Visual Studio C++ Build Tools 和 Windows SDK | Forge 打包客户端，electron-builder 生成 NSIS 一键安装包；安装升级验证见 `npm run test:windows-upgrade` |
| Linux | Git、Node.js 22.12+、npm、Rust stable、本机 C/C++ 链接工具及 Electron 桌面运行依赖、密钥库 | 配置了 ZIP；后台常驻未实现，未完成 Linux 桌面验收 |

这些是源码构建条件。使用已打包客户端进行聊天、运行内置 Portal 不需要另装 Node 或 Rust。特定 Kit 可能另需 Node/Python、账号凭据或外部 CLI，安装窗口会说明依赖。

Electron 与 Portal 必须来自同一目标操作系统和架构。目前脚本按**当前机器**构建，不提供交叉编译或 universal 包。不要单独给 Forge 加 `--arch` / `--platform` 来制作另一平台的包；也不要为本流程设置 `CARGO_BUILD_TARGET`、`CARGO_TARGET_DIR` 或 Cargo 的自定义 target-dir，否则脚本预期的 `target/release` 路径可能与实际输出不符。

## 从全新克隆开始

Portal 源码通过 `heart-portal/` 子模块的客户端兼容分支引用。CI 和打包只使用已提交的子模块版本；更新兼容分支后再提交主仓库的子模块指针。以下命令可在 macOS/Linux shell 或 Windows PowerShell 中逐行执行。

```text
git clone --recurse-submodules https://github.com/d5z/portal-desktop.git portal-desktop
cd portal-desktop
npm ci
npm run build:portal
npm start
```

已有克隆或拉取客户端更新后，运行 `git submodule update --init --recursive`，取得 Portal 源码。GitHub Download ZIP 不包含子模块源码，源码构建请使用 Git 克隆。

### 更新 Portal

更新 Portal 时在 `heart-portal/` 中拉取并合并远程 `main`，解决冲突后提交并推送兼容分支，再更新主仓库的子模块指针。`npm run build:portal` 只编译当前已提交源码；需要使用其他源码时可设置 `HEART_PORTAL_SOURCE`。

仓库不提交 `node_modules/`、Portal 二进制、生成的网页资产或 `out/`。`npm ci` 根据 `package-lock.json` 安装依赖；首次构建需要联网下载 Electron、npm 包和 Cargo 依赖。`npm start` 先生成离线网页资产，再启动开发模式。

源码位于其他位置时，设置 `HEART_PORTAL_SOURCE`：

macOS / Linux：

```bash
export HEART_PORTAL_SOURCE="/absolute/path/to/heart-portal"
npm run build:portal
```

Windows PowerShell：

```powershell
$env:HEART_PORTAL_SOURCE = 'C:\code\heart-portal'
npm run build:portal
```

`build:portal` 执行 `cargo build --release --locked -p heart-portal`，复制结果到 `resources/heart-portal`（Windows 为 `heart-portal.exe`）。

### 本地切换 Home 环境

`npm start` 默认使用生产 Home（`https://home.beings.town`）。需要联调 DEV 时，在仓库根目录创建 `.portal-home.local.json`，写入以下内容后重启客户端。

```json
{ "environment": "dev" }
```

这个文件已被 Git 忽略。删除文件、读取失败或 `environment` 不是 `dev` 时，客户端使用生产 Home。`npm run package` 和 `npm run make` 始终生成使用生产 Home 的安装包。

## 构建命令与产物

### 在 VS Code 运行和调试语音

在仓库根目录执行 `npm ci`。在 VS Code 的「运行和调试」中选择 **Portal Desktop：编译并运行**，按 F5 即可编译并启动，终端运行 `npm start` 也使用相同路径。在应用中连接 Being、选择聊天场景，点击输入框旁的波形按钮，并允许使用麦克风。

桌面渲染进程用随包提供的 Silero ONNX 模型和 WebAssembly 在本机检测人声。默认使用豆包，Electron 主进程使用已配对的 Loom 凭据连接 Being 语音代理，同时管理文字流、语音转写和本地历史。桌面启动与打包均无需安装 Python Gateway、PyTorch 或 PyInstaller。

在 **设置 → 通用 → 通话音色** 可按 Being 选择通话模型。豆包默认使用「灵动女声」，Sophon 默认使用「童趣卡通女声」。Sophon 的 40 种复刻预设与豆包同名、同分组，另保留两种原生音色。第一次从豆包切换时，Sophon 沿用豆包的语速（0.5–2 倍）和音量（50%–200%）。两套设置独立保存，恢复默认只影响当前模型。通话配置从下一通电话生效，输入框听写始终走豆包。

#### 连接自部署的 Sophon-Realtime v2

桌面端通过 `https://115.190.110.32/sophon/v1` 和同路径的 WSS 连接语音服务。服务器需要先配置下表中的转发。进入 **设置 → 通用 → 通话音色 → Sophon（自部署）**，填入 Sophon 专用 API Key 后保存。主进程验证成功后按 Being 加密保存密钥。后续修改音色时留空即可保留原密钥，通话无需 SSH。

服务器 443 入口将 `/sophon/v1/` 转发到本机 `127.0.0.1:18564`。验证 `Authorization: Bearer <Sophon API Key>` 后移除该请求头，只转发以下四个接口。WebSocket 在握手时验证，未授权返回 401。三个内部端口仅限服务器本机访问。

| 用途 | 对外接口 | 服务器本机上游 |
| --- | --- | --- |
| 验证连接 | GET `/sophon/v1/health` | Live `127.0.0.1:18563/health` |
| 全双工通话 | WSS `/sophon/v1/realtime` | Live `127.0.0.1:18563/v1/realtime` |
| 音色试听 | POST `/sophon/v1/audio/speech` | Talker `127.0.0.1:18562/v1/audio/speech` |
| 任务和回复播报 | WSS `/sophon/v1/audio/speech/stream` | Talker `127.0.0.1:18562/v1/audio/speech/stream` |

H20 复用现有 HAProxy。将 [sophon-gateway.cfg](../scripts/sophon-gateway.cfg) 追加到 HTTP 模式的配置中。在 443 前端定义以下 ACL 和路由，保留该路径的 Authorization 请求头，让 18564 统一鉴权。仅将 `sophon_api` 从其他模型的凭据检查、路径限制和请求头清理规则中排除。保留原有 Qwen 路由。

```haproxy
acl sophon_api path_beg /sophon/v1/
use_backend sophon_loopback if sophon_api
```

首次部署时生成独立的 32 字节随机密钥，以十六进制保存在服务器 `/etc/sophon/api-key`。`/etc/sophon/bearer.sha256` 存放整个 `Bearer <密钥>` 字符串的 SHA-256 十六进制摘要，计算时不要包含换行。目录权限设为 700，两个文件均为 root 所有且权限为 600。密钥不要放入仓库、URL 或日志。

重载前使用 `haproxy -c -f <配置文件>` 检查配置。使用错误密钥验证 HTTP 和 WebSocket 握手均返回 401，再用正确密钥验证四个接口。VS Code 的 F5 调试配置使用 `output/vscode-profile`，与安装版的设置独立。

全新部署 Sophon v2（`8ea9c29c`）需要单独准备已授权的参考音色。音频和音色向量不随桌面端分发。将每个音色的 3–12 秒单人 WAV 或由该模型提取的可信向量文件放在服务器模型目录的 `voices/` 下，文件名为 `v_` 加 `desktop/shared/voice.ts` 中豆包预设 ID 的小写形式和扩展名 `.wav` 或 `.pt`。同名文件优先读取向量。原生音色 `chelsie`、`chelsie_zh` 无需参考文件。

全新部署时，将下列文件复制到服务器，在模型根目录依次应用音色和转写补丁并登记预设。已经应用过的补丁无需重复执行。

```sh
patch -p1 < /path/to/scripts/sophon-live-voice.patch
patch -p1 < /path/to/scripts/sophon-talker-presets.patch
patch -p1 < /path/to/scripts/sophon-batch-asr.patch
python3 /path/to/scripts/sophon-register-presets.py
```

部署 Being 语音时，将 `scripts/sophon-being.txt` 放入服务的启动目录，容器内路径为 `/launch/being.txt`。启动脚本在调用 `serve-local.sh` 前设置 `export ABOUTF=/launch/being.txt SYSF=/launch/being.txt`，同时给 `serve-local.sh` 加上 `--no-identity`，关闭模型自带的身份适配器。两个环境变量分别指定推理和语音生成的默认身份说明。名称由每次通话传入，服务器不保存某个 Being 的固定名字。重启后分别用两个不同名称和一个空名称问“你是什么模型”，核对语音和转写中的名称，空名称应使用 Being。

H20 单卡部署使用 `--thinker-kv 6 --max-seqs 16`，保留 `--live` 和原有的 `--live-asr` 模型路径。16 是 Thinker 同时调度的推理序列数，一次通话可能占用多条。Live 和 Realtime 共享同一个转写队列，首批等待约 8 毫秒，每批最多 8 段音频。变更前备份启动参数和 `live/sophon_live_v2/` 下的 `gateway.py`、`realtime.py`，两份文件需一起更新。通话结束后再重启 Sophon，用不同内容的并发录音检查每路转写和语音回答。只新增音色时，重新登记预设并重启即可。

Live 适配器将 `session.audio.output.voice` 传给原生网关的 `session.voice`。Talker 为试听和任务播报读取相同的音色向量，桌面端统一调节音量和语速。检查 Talker 的 `GET /v1/audio/voices` 是否含 40 个 `v_` 预设，并在合成时确认日志出现对应的 `clone applied`，避免误用默认声。

选择 **Sophon（自部署）** 后，点击试听，开发者工具 Network 中的 `POST beings://desktop/sophon/v1/audio/speech` 应返回 200 和 `audio/wav`。切换到 Sophon 或更新密钥时，`GET beings://desktop/sophon/v1/health` 应返回 200 和 `ok`。验证失败时保留原设置。通话会把语音、近期对话背景、Being 开场记忆和工具定义发给该服务，工具仍由桌面端执行，挂断后继续交由原 Being 管理记忆。请仅连接可信实例。

需要调试旧 Python Gateway 时，在 `audio-agent-gateway/` 按该目录的 README 准备 Python 环境，手动运行 `python -m gateway --dev --port 3102`。另开终端进入仓库根目录，在该终端设置环境变量 `PORTAL_DESKTOP_GATEWAY_URL=http://127.0.0.1:3102`，再运行 `npm start`。独立评测的运行方式见该目录的 README。

`npm run test:voice` 使用本机 Being 和语音服务 fixture 验证桌面语音链路。测试手动启动的 Python 路径可使用 `npm run test:voice -- --external`，并设置 `PORTAL_DESKTOP_GATEWAY_ROOT`、`PORTAL_DESKTOP_GATEWAY_PYTHON`。

### 生成分发包

在仓库根目录执行：

```text
npm run build:portal
npm run package
npm run make
```

`package` 生成可运行目录；`make` 会自行再次执行 package，并制作分发包，所以仅需分发包时可以跳过独立的 `npm run package`。两者都会先编译子模块 Portal，再生成本地聊天资源并打包；不运行自动化测试。

桌面分发包包含本地人声检测模型、ONNX Runtime Web 与授权声明。聊天历史继续使用用户数据目录下的 `gateway/<Being 端点摘要>/history.sqlite3`，按场景保留原有消息和序号，兼容旧版 Desktop IndexedDB 和按场景存储的语音记录。首次读取时导入旧记录，保留原数据库。文字流和语音任务的本地状态也写入该 Being 的数据库。Portal 工具执行所用的独立任务运行时由 `build:portal` 准备。

升级时，客户端为启动时已保存的配对读取一次旧 Gateway 的便签、提醒和任务。旧版按 Being 共享的便签归入该配对启动时选中的场景，按场景保存的便签和任务保留原场景。已经提交的工作仅凭匹配的原流回执恢复，缺少回执的工作会在任务记录中提示核对。

| 命令 / 平台 | 输出位置（`<arch>` 为当前架构，`<version>` 为桌面版本） |
| --- | --- |
| package / macOS | `out/Portal Desktop-darwin-<arch>/Portal Desktop.app` |
| package / Windows | `out/Portal Desktop-win32-<arch>/portal-desktop.exe`，必须连同所在目录的其他文件使用 |
| package / Linux | `out/Portal Desktop-linux-<arch>/portal-desktop`，必须连同所在目录的其他文件使用 |
| make / macOS、Linux ZIP | `out/make/zip/<platform>/<arch>/Portal Desktop-<platform>-<arch>-<version>.zip` |
| make / Windows ZIP | `out/make/nsis/portal-desktop-<version>-windows-x64.zip` |
| make / macOS DMG | `out/make/Portal Desktop-<version>-<arch>.dmg` |
| make / Windows Setup | `out/make/nsis/portal-desktop-<version>-windows-x64-Setup.exe` |

DMG 和 ZIP 均含完整客户端和内置 Portal；macOS 的 DMG 用于拖拽安装，ZIP 用于客户端内升级。不要只拷贝 Windows 的单个 exe 或 macOS `.app` 中的单个可执行文件。当前没有 MSI、AppImage、deb/rpm。版本标签触发 macOS arm64、macOS x64 和 Windows x64 三组配套构建，全部验证通过后才发布 GitHub Release。两个 Mac 架构分别使用 `macos-14` 和 `macos-15-intel` runner，Electron 与 Rust Portal 均在对应架构上编译、签名和验证。

发布文件按架构命名：`portal-desktop-<version>-macos-arm64.dmg` / `.zip` 和
`portal-desktop-<version>-macos-x64.dmg` / `.zip`，并分别附带 `runtime-bundle-macos-<arch>.json`。
发布脚本要求三组产物齐全，并核对每组版本、架构及包内引擎摘要；重试发布也要求三组原生构建均已成功。

macOS 打开 DMG，将 `Portal Desktop.app` 拖到其中的 Applications 快捷方式，推出磁盘映像后从应用程序启动；也可将 ZIP 解压到稳定、可写的用户应用目录。DMG 内运行及 App Translocation 路径不适合原地升级，客户端会在下载前要求更换安装位置。Windows ZIP 应解压到当前用户可写的稳定目录再运行 `portal-desktop.exe`，不要直接在压缩包预览里启动。

### Windows 安装包的明确边界

Windows 使用 electron-builder 标准 NSIS 一键安装：无目录选择页，有安装进度，按当前用户安装，无需管理员权限，完成后启动客户端。默认目录为当前用户的 Programs 下的 `portal-desktop`；升级复用注册的安装目录，卸载保留用户数据。客户端内更新仍先校验 Release 摘要、停止 Portal，再显示 NSIS 安装进度；手动覆盖安装也会请求运行中的客户端先保存运行记录并停止 Portal。

NSIS 使用固定 appId / GUID（`desktop/windows-installer.json`），不要随版本更改。旧 Squirrel 的事件及启动器识别仅用于兼容已有安装，新包不生成或依赖 Squirrel。Windows 发布文件名保持兼容，客户端安装助手从 NSIS 注册的 InstallLocation 启动稳定路径下的新客户端。

macOS 签发与 [Portal 源仓](https://github.com/d5z/heart-portal/blob/main/scripts/package-portal-macos.py) 保持一致：使用 `Developer ID Application: D5 Inc. (7N8XHQWCNN)`、固定标识、Hardened Runtime 和安全时间戳。客户端及 Electron Helpers/Frameworks 由同一证书签名；客户端标识为 `town.beings.portal-desktop`，内置 Portal 保留源仓的 `com.aspect.heart-portal`。签名身份和标识记录在 `desktop/macos-signing.json`，升级时保持稳定。

内置 Portal 直接复用锁定子模块的 `scripts/package-portal-macos.py` 签发并验证，之后才生成 `runtime-bundle.json`。应用签名阶段保留该二进制的签名，确保发布清单描述最终包内字节。`package` / `make` 默认要求该 Developer ID 的证书和私钥位于当前钥匙串；可用 `PORTAL_DESKTOP_MAC_KEYCHAIN` 指定专用钥匙串路径。证书缺失、时间戳或签名验证失败会终止出包，不自动降级。

DMG 完成后由同一 Developer ID 签名并添加安全时间戳，标识为 `town.beings.portal-desktop.dmg`；其内部应用保持原签名。`test:macos-package` 实际挂载只读 DMG，检查 Applications 快捷方式、复制安装后的签名，以及 DMG 与 ZIP 的应用一致性。

与源仓当前策略一致，公证暂缓，不自动提交 Apple 公证请求；签名通过不代表已通过新 Mac 的 Gatekeeper 下载安装验收。Windows Authenticode 尚未配置。

```bash
npm run make
npm run test:macos-package
```

完整升级验收使用 `npm run test:macos-upgrade`，需要已登录图形会话的 Mac、上述签发证书及实际签名 DMG 和 ZIP。先退出日常客户端；测试会拒绝并行启动另一份客户端。自定义构建输出目录时，同时为构建和测试设置 `PORTAL_DESKTOP_PACKAGE_OUT`。测试基线、配置保留及自动启动范围见 [UPDATING.md](UPDATING.md#验证)。

GitHub 发布任务使用与 Portal 源仓同名的 `APPLE_CERTIFICATE_BASE64` 和 `APPLE_CERTIFICATE_PASSWORD` Secrets，在临时钥匙串导入证书，并在结束时清理。仓库之间的 Secrets 不会自动共享；维护者需在客户端仓库单独配置这两个 Secret。不要将私钥、P12 或密码提交到源码。

没有发布证书的贡献者可显式使用 `PORTAL_DESKTOP_MAC_LOCAL_TEST=1 npm run package` 构建仅供本地测试的 ad hoc 应用。PR CI 使用这种模式，不发布分发包；版本 tag 禁止该模式，正式安装器也拒绝这种签名。

安装器在停止旧服务前验证版本、架构、Portal 摘要及两者的 Developer ID、固定标识、Hardened Runtime 和安全时间戳。临时转移目录（App Translocation）或不可写安装位置会提示先将应用移到稳定目录。

## 网络与常见失败

如果 Electron 下载失败，可在当前终端临时设置镜像后重试原先失败的 `npm ci` 或构建命令；镜像只影响 Electron 下载，npm registry 和 Cargo 仍使用各自配置。

macOS / Linux：

```bash
export ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/
npm ci
npm run make
```

Windows PowerShell：

```powershell
$env:ELECTRON_MIRROR = 'https://npmmirror.com/mirrors/electron/'
npm ci
npm run make
```

| 问题 | 处理 |
| --- | --- |
| `Portal source missing from heart-portal/` | 恢复仓库中的 `heart-portal/` 源码目录，或设置 `HEART_PORTAL_SOURCE` |
| `Portal binary missing` | 先完成 `npm run build:portal`；聊天开发模式可缺少引擎，package/make 不允许缺少内置引擎 |
| `cargo` / `link.exe` 找不到 | 安装 Rust 和目标系统链接工具，重开终端确认 PATH；Windows 使用 MSVC 工具链 |
| 构建成功但引擎启动失败 / 架构错误 | 用同平台、同架构 Node 和 Rust 重新构建，勿复用另一台机器的 `resources/` 二进制 |
| Windows 构建无法覆盖文件 | 先退出正在运行的 `out/` 客户端，再构建；后台 Portal 运行于独立目录，不需要批量结束 Portal 进程 |
| 客户端提示系统加密不可用 | 在已登录桌面会话和可用系统密钥库下运行；Linux 不支持明文凭据降级 |
| 改了源码但打开仍是旧 UI | 重新 make 后完全退出旧进程，再启动新 `.app` / exe；仅替换磁盘文件不会更新内存中的旧进程 |

不要把真实 Being 链接、Town token、个人 Portal 配置或 Kit 密钥写进源码、构建参数、提交或分发包。

## 升级、重启与卸载

客户端设置位于 Electron 的用户数据目录（通常 macOS 为 `~/Library/Application Support/portal-desktop`，Windows 为 `%APPDATA%\portal-desktop`，Linux 为 `$XDG_CONFIG_HOME/portal-desktop` 或 `~/.config/portal-desktop`）。`PORTAL_DESKTOP_USER_DATA` 会覆盖该目录，仅用于隔离开发/测试 profile。

客户端采用手动安装新版本、首次启动自动同步 Portal 与守护的配套升级方式。先结束本机任务并保存草稿，退出旧客户端并安装新版，再重新打开。配置、Kits、凭据和工作目录保留；配套升级完成后启动 Portal，没有版本变化的普通启动尊重停止状态，失败回滚恢复升级前状态。详细范围、发布和恢复流程见 [UPDATING.md](UPDATING.md)。

卸载前若不再需要本机能力，在「本机 Portal」点击「停止」，确认后台常驻和登录自启已停用，再移除客户端。删除客户端安装目录本身不会卸载后台服务，也不会删除用户配置或 Kit 凭据。由客户端识别并沿用的服务同样需要先停用；不要按进程名批量杀死其他 Portal。

## 验证与 CI

静态类型检查：`npm run typecheck`。完整测试及覆盖边界见 [TESTING.md](TESTING.md)。`npm run test:all` 会构建 package，但本地不会顺带生成 make 分发包；发布前还需执行 `npm run make`。

Push / PR 的 GitHub Actions 在 macOS arm64、macOS x64 和 Windows x64 运行测试并上传测试报告（保存 14 天）。正式 tag 和测试 tag 均可构建分发包，下载与发布流程见 [发布维护](UPDATING.md#发布维护)。每个 Mac 架构的 DMG 和 ZIP 必须共同通过 `test:macos-package`。托管 runner 跳过真实登录服务测试；可通过手动 `native_background` job 使用专用已登录 Mac runner。Windows 原生后台任务、睡眠唤醒以及其他平台仍需实机验收。

每次交付记录客户端 commit、桌面版本、Portal commit、平台/架构和验证范围。更新桌面版本使用 `npm version <新版本> --no-git-tag-version` 同步 `package.json` / lockfile，然后重新构建；不要只改原网页的 `VERSION`。依赖风险应以交付时重新执行的 `npm audit` 为准，README 中的历史构建记录不代表永久无漏洞。
