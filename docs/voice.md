# 桌面语音开发与调试

## 在 VS Code 运行和调试语音

在仓库根目录执行 `pnpm install --frozen-lockfile`。在 VS Code 的「运行和调试」中选择 **Portal Desktop：编译并运行**，按 F5 即可编译并启动，终端运行 `pnpm start` 也使用相同路径。在应用中连接 Being、选择聊天场景，点击输入框旁的电话按钮，并允许使用麦克风。旁边的麦克风按钮用于听写。

桌面渲染进程用随包提供的 Silero ONNX 模型和 WebAssembly 在本机检测人声。默认使用豆包，Electron 主进程使用已配对的 Loom 凭据连接 Being 语音代理，同时管理文字流、语音转写和本地历史。桌面启动与打包均无需安装 Python Gateway、PyTorch 或 PyInstaller。

在 **设置 → 通用 → 通话音色** 可按 Being 选择通话模型。豆包默认使用「灵动女声」，Sophon 默认使用「童趣卡通女声」。Sophon 的 40 种复刻预设与豆包同名、同分组，另保留两种原生音色。第一次从豆包切换时，Sophon 沿用豆包的语速（0.5–2 倍）和音量（50%–200%）。两套设置独立保存，恢复默认只影响当前模型。通话配置从下一通电话生效，输入框听写始终走豆包。

### 连接自部署的 Sophon-Realtime v2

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

需要调试旧 Python Gateway 时，在 `audio-agent-gateway/` 按该目录的 README 准备 Python 环境，手动运行 `python -m gateway --dev --port 3102`。另开终端进入仓库根目录，在该终端设置环境变量 `PORTAL_DESKTOP_GATEWAY_URL=http://127.0.0.1:3102`，再运行 `pnpm start`。独立评测的运行方式见该目录的 README。

`pnpm run test:voice` 使用本机 Being 和语音服务 fixture 验证桌面语音链路。测试手动启动的 Python 路径可使用 `pnpm run test:voice --external`，并设置 `PORTAL_DESKTOP_GATEWAY_ROOT`、`PORTAL_DESKTOP_GATEWAY_PYTHON`。

## 桌面通话

拨号时显示当前 Being 的名字和资料页同款首字头像，并播放轻柔的等待音。连接成功后等待音停止，计时从首次接通开始。接通前可以取消，不生成通话记录。拨号和挂断音在本机合成，不占用模型的回复队列。

豆包和 Sophon 在接通后使用当前音色说一句简短的接听语。麦克风需要先采集到约 128 毫秒安静的音频。用户先开口、输入文字或已有播报时会跳过问候。断线重连不会重新问候。仅播放接听语就挂断时，不向 Being 发起记忆整理。

Being 在空闲时准备开场资料，按自己的口吻和已确认的关系预写几句接听语。客户端接通时直接选一句，也可能用已确认的简短称呼打招呼。没有可用的预写内容时，客户端从本地短句中选取，接通无需等待新的模型请求。

同一会话里，挂断后两分钟内重拨，可能听到「喂，又接上啦」。收到文字回复后五分钟内切到语音，可能听到「喂，咱们接着聊？」客户端只用最近一次交流的时间、方式和会话标识来判断，不朗读聊天内容。应用运行期间会避开最近四句已开始播放的问候，切换配对后重新开始记录。

右上角可开关实时字幕。头像光圈随设备播放变化，下方的音量条响应声音。静音只暂停收音，打断只停止当前播报。切到其他应用时，展开的通话面板以原尺寸留在 Desktop 中。点击左上角或按 Esc 可手动收起通话。

收起后，原生客户端在独立小窗里显示名字、计时、静音和挂断键。切到其他应用或最小化 Desktop 后，小窗继续置顶。拖动左侧手柄可移动小窗，点击头像或名字返回。小窗和主界面共享同一通话，无法打开独立窗口时保留应用内控件。

挂断后，聊天时间线按通话标识将用户语音和实时回复收进一条可展开的记录。点击记录可读取该通话已确认的转写，打断的回复会标注中断。手打消息和任务结果保留在原位置。通话时长和折叠标记只存在于本地，未确认的语音草稿和客户端接听语不会当作聊天正文保存。

## 连续通话与播放回执

在同一场景里边说边打字，桌面端会在准备发送文字时停止当前播报，让这一轮请求就能带上停止原因。检测到人声、发送文字和点击「打断回复」分别记为 `speech_interruption`、`text_interruption` 和 `manual_stop`。旧版 `user_interruption` 无法区分具体原因。打断播报不会取消 Being 正在做的任务。

聊天历史保留已确认的正文。实时接话用 `source=voice-assistant` 和 `provider=doubao` 或 `sophon` 标明生成来源。Being 的文字、任务结果和客户端提示各有独立来源。口播稿、摘要出处和回执通过 `replyId` 对应到原回复。若已开始播放就被打断，且没有最终转写，桌面端只传递 `playbackEvents`，通话回顾中该事件的正文为空，聊天窗口不会新增空消息。

`playedMs` 按 Web Audio 的音频时钟估算各片段已播放的时长，排除缓冲空档和排队中的音频。设备回执可能晚于停止事件，已提交的请求保留当时已知的事实，后续背景可补充进度。断线或关停导致回执缺失时，时长保持未知。无法由此判断用户听到了哪几个字、双方是否重叠说话或网络延迟。

验收时可对照 Network 的聊天请求、当前场景的本地历史与挂断回顾。具体字段和两种模型重连时的恢复方式见[连续交互计划](design/BEING-CONVERSATION-CONTINUITY.md#这次通话里发生了什么)。

## 安装包与数据迁移

桌面分发包包含本地人声检测模型、ONNX Runtime Web 与授权声明。Portal 工具执行所用的独立任务运行时由 `build:portal` 准备。

本地聊天历史、文字流、语音任务和音色设置保存在用户数据目录下的 `gateway/<范围摘要>/history.sqlite3`。已关联 Home 的账号按账号和 Being 端点分库，范围与聊天缓存的 `chatCacheScope` 一致。`chat-sessions.json` 中的自定义对话名称和选中状态按相同范围分组。语音通话从当前库按场景读取近期记录。切换账号时，原通话先在原库保存播放回执和待处理的通话回顾。

旧版只按端点保存的数据库无法确认每条记录的账号归属。升级时保留原文件，已关联的 Home 账号使用独立库，不自动导入旧库或旧版 IndexedDB。首次升级后，旧本地记录不会自动出现在已关联账号下，使用 Sophon 的用户可能需要重新选择模型并验证密钥。

未关联 Home 的直连配对沿用原端点目录、消息序号和旧版导入流程。首次读取时导入旧版 Desktop IndexedDB 和按场景存储的语音记录。客户端为启动时已保存的直连配对读取一次旧 Gateway 的便签、提醒和任务。旧版按 Being 共享的便签归入该配对启动时选中的场景，按场景保存的便签和任务保留原场景。已经提交的工作仅凭匹配的原流回执恢复，缺少回执的工作会在任务记录中提示核对。
