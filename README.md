# NAI Local Studio

**NAI Local Studio** 是 NovelAI Diffusion V5 和 V4.5 的桌面工作台。你可以编写提示词、安排角色、用现有图片重绘，生成前先核对费用。可以从任意归档作品开始微调，比较不同改法，挑选满意的版本加入主图库。生成队列、六类常用素材、PNG 图库和微调历史都保存在本机。支持中英标签补全、参考图、实时去噪预览、XY 矩阵对比和从图片恢复配方。

这是非官方客户端，源码按 [MIT 许可证](LICENSE) 开放。下载和检查更新不需要 GitHub 账号。生成图片需要你自己的 NovelAI 账户和令牌。

[下载最新稳定版](https://github.com/cyhmforever-star/nai-local-studio/releases/latest) · [更新说明](CHANGELOG.md) · [测试与验证](TESTING.md)

[安装与升级](#upgrade) · [1.0.2 微调体验改进](CHANGELOG.md#102--2026-12-30) · [1.0.0 设计与验收](docs/PLAN-1.0.0.md) · [0.6.0 微调工作台](docs/PLAN-0.6.0.md)

## 1.0.2 当前使用与素材编辑

打开工作台，右栏的 **当前使用** 会列出已挂载的词条、载入的角色和应用的提示词组。点名称就能编辑，点 **×** 只从当前配方移除。每类先显示前三项，点右上角的剩余数量展开。左栏会标出挂载的词条、已载入的角色编号和提示词组。

| 在右栏点名称 | 编辑范围 | 点 × 的效果 |
| --- | --- | --- |
| 挂载词条 | 打开左栏原词条。保存后，挂载它的待执行任务会读取新内容 | 卸载这一次挂载，保留库中原件 |
| 角色 | 定位到该角色的提示词。角色卡名称按载入时记录 | 移除对应编号的角色，保留原卡和参考图 |
| 提示词组 | 定位到应用后的正文。修改任一栏后，组名会消失 | 确认后清空正反两栏，包含 Medium 暂停的反向词 |

**点标签改词。** 点击输入框下的标签会在原文中选中它，直接打字即可替换。点标签旁的 × 只删这一处。带权重的 `1.25::blue sky, clouds::` 会保留为一整组。点「+ 数量」查看更多标签。插入的词条是文字副本，可直接按标签修改。

**在原处保存。** 左栏素材卡默认只展示两个小标签。点数量或「全文」可核对原文。词条、角色卡和通配符在条目内展开编辑，也可以按 **⌘ / Ctrl + Enter** 保存。保存后保留列表顺序和搜索条件。改名后不再匹配的条目会暂时留在眼前，修改搜索条件后恢复筛选。

![左栏就地编辑词条，右栏查看当前素材和正反向标签，画布使用内置模拟图](docs/ui/library-1.0.0.png)

本地配方可以保存角色卡和提示词组的来源。旧配方缺少来源时仍可编辑，角色以编号和提示词摘要显示。图中使用浏览器预览的内置示例和模拟费用。

## 微调工作台

从画布或图库选中已有作品，点 **微调**。标题栏标出修改起点，原图会保留。鼠标在任一按钮上停留 **2 秒**可查看中文用途，禁用按钮也能查看。移开、点击或按 Esc 收起，换按钮重新计时。

### 从建议到出图

1. **选择助手或手动调整。** 桌面端可使用已安装并登录的官方 [Antigravity CLI](https://antigravity.google/docs/ide/extensions/acp/)（`agy`），需要支持 ACP 与图片输入。第一次使用前核对数据与额度提示。也可直接点「微调工具」手动操作。
2. **讨论改法。** 可用中文说明「笑得自然一点，发型和背景别动」，让助手给一套方案、提供备选或继续讨论。点选方案会把建议填进可编辑草稿。自动圈选和点击识别可能只给出粗略位置，请核对并修正。定位失败时原有草稿仍保留。
3. **检查范围。** 拖动选框或边角，用画笔、橡皮和保护笔调整。蓝色标出可改范围，粉色为保护区，聚焦虚线框表示放大查看的区域。默认严格保留选区外像素。勾选「自然融合」才允许向外过渡最多 8 个原图像素，黄色标出额外范围，保护笔始终优先。编辑和撤销在本机完成。
4. **核对费用和目标。** 十项工具会按用途一直显示，不需要先找隐藏菜单。工作台会直接说明免费电量是否覆盖本次基础生成、为什么产生 Anlas 费用，以及是否会阻止自动扣费。在「微调工具」提交后，顶部状态条会显示排队、执行、完成或失败，并提供「查看结果」入口。开启扣费保护时，收费操作还需要单独确认。实际扣费、分辨率和返回张数以 NovelAI 为准。请求结果不明时先核对余额与历史，已收图但保存失败时只重试本地归档。

**1.0.0 的登录方式。** 每台电脑都由官方 `agy` 使用当前系统用户已登录的账号。未登录或会话失效时，在本机终端运行 `agy login`，完成后点「重新分析」。工作台不复制或打包登录凭据。助手使用独立的临时配置和工作目录，禁用默认扩展与工具，并拒绝文件、命令和 MCP 权限请求。

| 用途 | 操作 | 影响范围 |
| --- | --- | --- |
| 局部与人物 | 局部重绘、聚焦重绘 | 合成回当前起点。V5 Curated 局部使用 V4.5 Curated |
| 局部与人物 | 表情调整、杂物清理 | 可能改变整张图。只想改嘴角时优先用局部重绘 |
| 整体与输出 | 画面增强、相似变体、高清放大 | 调整重绘幅度、生成 1 至 4 个变体，或单独提高分辨率 |
| 背景与绘画 | 背景移除、线稿与草图、自动上色 | 处理整图。线稿和草图可分别选用，背景移除保留实际收到的各个结果 |

![修图助手在模拟作品上标出可调整的选区并列出方案](docs/ui/retouch-0.6.0.png)

### 谁会收到图片

- **Google** 在启用助手后处理选中作品的可见副本和生成参数，包括实际提示词、角色位置、模型、采样器和种子。客户端重新编码图片，去除附带信息，另按字段提供参数。底图、参考图和 Vibe 只描述设置，排除素材原件、路径、缩略图、向量与令牌。提示词和画面本身也可能含私人内容，请先检查。
- **本次运行内**，主动打开作品微调或换到另一个修改起点会自动分析。浏览图库、比较历史和收图不会触发。可关闭助手。讨论和点选使用 Google 账号额度，超额可能使用 AI 积分，请先确认官方设置。工作台不保管 Google 凭据，不下载分割模型。登录、兼容性或网络问题可在官方客户端处理，仍可手动编辑。
- **NovelAI** 在用户提交出图时接收相关图片与工具参数。微调与普通生成共用队列和扣费保护。工具不会重新上传原配方中的其他底图、精准参考或 Vibe。
- **浏览器预览** 只使用内存中的模拟图片、预设回复和选区，刷新即清空。上图为预览示例，无法代表识别精度或生成质量。

### 比较、挑选与继续微调

打开 **图库 → 微调历史**，或在工作台点「查看结果」。同一次返回的版本排在一起。拖动分隔线或并排比较，展开「选区与参数差异」查看修改，从任一版继续。即使原图已移走，仍可从独立历史入口找到保存完好的结果。

默认只有原图和普通生成结果进入主图库。可勾选一张或多张「加入主图库」。**移回微调历史**只改变展示位置，保留文件、来源和收藏。未挑选的尝试仍占磁盘空间。备份时请包含归档目录下隐藏的 `.nai-retouch/`，保留其中的 PNG、同名 JSON 和 `gallery.json`。

**1.0.0 可删除微调图像。** 在历史中选中一个版本，或勾选多张，点「删除图像」。确认框会列出选中的版本，标出已收藏和主图库中的图像。**确认删除会永久移除所选版本的 PNG 和微调记录，同时从主图库移除，无法撤销。** 原图、其他版本和后续分支保留。要删除当前修改起点，请先退出工作台，从「图库 → 微调历史」打开。队列仍在使用的版本需等相关任务处理完毕。

## 0.5.0 工作台

### 查看、更换或移除底图

1. 左栏打开「底图与参考 → 选择重绘底图」，或在当前结果、图库中选「设为底图」。只取图片，保留提示词和角色。想读取图中的生成设置时，另选「导入配方」。
2. 画布上方的**当前底图**始终指向下次重绘用的图，浏览其他结果不会换掉它。点缩略图「查看大图」，可切换「实际尺寸」与「适应窗口」，核对原图和输出尺寸。
3. 点「调参数」定位到重绘幅度和附加噪声，也可在该处「更换底图」。选图和调整参数都不会发起生成。
4. 点**移除底图**即可回到无底图模式，原图、其他参考和已排队的任务都不受影响。误点后可在提示条上「撤销」，其他编辑仍保留。撤销只保留在当前会话，关闭提示、选新底图或恢复完整配方后失效。

![当前底图位于画布上方，生成前可看到重绘预估费用](docs/ui/workbench-0.5.0.png)

### 什么情况下需要 Anlas

顶部金色**付费点数 Anlas**合计订阅点数和购买点数，点开可以看分项。绿色 **V5 免费电量**是会恢复的 V5 免费生成额度。电量耗尽不影响 V4.5。参见 [NovelAI 订阅说明](https://docs.novelai.net/en/subscription/) 和 [电量说明](https://docs.novelai.net/en/faq/)。

**有效 Opus 的文生图和微调生成类工具**要同时满足下表条件，工作台才按基础费减免估算。微调工作台会把免费资格、收费原因和结果保存位置直接显示在提交区，默认的「免费优先」模式在没有免费额度时不会自动扣费。[V5 规格](https://novelai.net/v5)还要求免费电量可用。微调工作台默认优先使用免费电量。没有可用免费额度时，必须手动选择「使用付费点数」才会提交付费请求。普通生成区的底图重绘（Img2Img）、微调导演工具和高清放大仍按各自的付费规则估算。

| 项目 | 在基础减免范围内 | 按付费预估 |
| --- | --- | --- |
| 输出面积 | 不超过 **1,048,576 像素**，如 832×1216、1216×832、1024×1024 | 如 1024×1088、1024×1536、1536×1024 |
| 有效步数 | **28 步**及以下 | 29 步起 |
| 单次张数 | 每次 **1 张**，重复多次会逐次复核 | 单次 2 张及以上 |
| 账户和 V5 电量 | 有效 Opus，V5 电量可用 | 权益过期、无法核实，或 V5 电量耗尽、不可用、未知 |

宽高分别对齐到最接近的 64 的倍数，中点向上取整，再乘出面积。V5 Medium 固定 14 步，使用精准参考时改用 High 的实际步数。重复单张时电量可能中途耗尽。

基础费减免后仍可能有附加费用。每张输出每个启用的[精准参考](https://docs.novelai.net/en/image/precisereference/)加 5 Anlas。V4.5 的 [Vibe](https://docs.novelai.net/en/image/vibetransfer/) 从第 5 个起每张每个加 2 Anlas，另按同批去重后需新编码的项目每个加 2 Anlas。切换 V5 或启用精准参考时会暂停 Vibe。

在生成区点**费用明细**核对本批费用与超限原因。「调回基础范围」只改超限规格，保留底图、其他参考、提示词、种子和重复次数，然后重新估价。此操作不会提交任务，也无法消除参考费等其他费用。建议保留「扣费保护」。最终扣费以服务端为准。

![1024×1536 超过面积上限，费用明细标出原因与可选的调整方案](docs/ui/pricing-0.5.0.png)

以上截图使用浏览器预览和模拟账户。点数、电量、示例图和估算金额仅供演示。

<a id="upgrade"></a>

## 安装与升级

**1.0.0 沿用 0.6.0 的 SQLite 第 5 版结构。** 升级前请先退出应用，按下文备份整个数据目录和自选图库。从 0.5.0 或更早版本升级时，首次启动会迁移数据库。0.3.0 起可在备份后打开应用检查更新。0.2.0 及更早版本没有更新入口，可直接手动安装[最新稳定版](https://github.com/cyhmforever-star/nai-local-studio/releases/latest)。

| 平台 | 首次安装或手动升级 |
| --- | --- |
| macOS · Apple Silicon | 下载 [DMG](https://github.com/cyhmforever-star/nai-local-studio/releases/latest/download/nai-local-studio-macos-arm64.dmg)，将应用拖到「应用程序」，不要直接从磁盘映像运行。 |
| Windows · x64 | 下载 [EXE](https://github.com/cyhmforever-star/nai-local-studio/releases/latest/download/nai-local-studio-windows-x64-setup.exe) 或 [MSI](https://github.com/cyhmforever-star/nai-local-studio/releases/latest/download/nai-local-studio-windows-x64.msi)，二选一。已有安装请沿用原格式。 |

### 应用内一键更新（0.3.0 起）

1. 打开右上角 **令牌与设置 → 检查更新**，查看当前版本、新版本和更新说明。只有你主动检查才会访问 GitHub；检查不需要 NovelAI 令牌，也不会发起生成请求。
2. 保存未完成的编辑，备份重要数据，等待正在生成或排队的任务结束。如果任务已结束但按钮仍不可用，选择 **刷新队列**；若读取失败，选择 **重试读取队列**。未确认队列状态时不能安装。刷新只查询状态，不会取消、重发或恢复任务。对结果不明的任务，先核对账户与已收到的图片。
3. 选择 **一键更新**。应用显示下载进度，校验安装包的 Ed25519 签名及其签署的版本号，验证通过后安装并重启。Windows 使用对应的安装程序；遇到系统权限提示，请先确认来源。重启后可在设置中核对版本。

离线或无法访问 GitHub 时，可以继续使用本地功能，稍后重试或手动下载。若签名或版本校验失败，请停止安装，不要绕过验证。浏览器预览不会检查、安装或重启桌面应用。

### 备份与手动安装

1. **先退出所有实例并备份。** 复制整个应用数据目录，包括 `studio.sqlite`、默认 `archive/`、可能存在的 `studio.sqlite.archive-recovery/` 和数据库旁文件。若自选过归档目录，另行备份该目录；仅备份 PNG 不能恢复队列、预设和全部缓存。备份中可能有私人图片、提示词和参考素材，请妥善保存。系统凭据库中的令牌不在此备份内。
   - macOS：`~/Library/Application Support/com.cyhm.nai-desktop-studio/`
   - Windows：`%APPDATA%\com.cyhm.nai-desktop-studio\`
2. **核对 SHA-256，再安装。** Apple Silicon 选 `nai-local-studio-macos-arm64.dmg`；Windows x64 在 `nai-local-studio-windows-x64-setup.exe` 与 `nai-local-studio-windows-x64.msi` 中选一种，升级时优先沿用原安装方式。在下载目录运行 `shasum -a 256 nai-local-studio-macos-arm64.dmg` 或 PowerShell `Get-FileHash .\nai-local-studio-windows-x64-setup.exe -Algorithm SHA256`（MSI 请换文件名），与清单对应行比较。校验和不等于发行者签名：macOS 未使用 Developer ID 或公证，Windows 未配置 Authenticode。若来源、校验和或系统策略有疑问，请停止安装，不要关闭系统防护。
3. **首次启动自动迁移，不重写 PNG。** 0.6.0 和 1.0.0 都使用第 5 版结构（SQLite `user_version = 5`），保留既有预设、设置、队列与图库索引。无指纹的旧图在首次成功读取尺寸匹配的文件时绑定 SHA-256，无法识别此前被替换的同尺寸图片。`studio.sqlite.lock` 是常驻的空锁文件，退出后系统释放锁，无需手动删除。若要退回旧版，先退出程序，另存升级后新增的图片与素材，再恢复旧程序和升级前的整份备份。0.5.0 及更早版本不能打开 v5 数据库。
4. **核对图库和暂停任务。** 图库拒绝读取或删除已检测到替换、为符号链接或超过 128 MiB 的文件。用 Finder 或资源管理器核对后，必要时选「仅移出索引」并重新扫描。未发任务可能处于暂停状态；`MaybeProcessed` 表示服务端可能已经扣费，先检查余额与收图情况。标有「仅重试本地归档」或「仅重试本地拼图」的操作不会重新请求生成。

---

## 1. 系统架构（Hexagonal `StudioCore` 架构）

所有提示词解析、分辨率与参考图 Lanczos3 分桶缩放、Anlas 批量费用预估、SHA-256 **Vibe** 永久去重缓存、MessagePack 实时去噪流解码、PNG 文本块与 Alpha LSB 隐写元数据解析、**Generation Queue** 调度以及 **XY Matrix Sweep** 拼图渲染全部封装在 Rust 后端的六边形核心边界 `StudioCore` 内；前端仅通过强类型 Tauri IPC 命令与事件流通信，不直接向 `novelai.net` 发起任何浏览器请求。

```mermaid
flowchart LR
  subgraph UI["React 19 + TypeScript 三栏桌面工作台"]
    Left["左栏 · 生成参数 / 底图与参考 / 素材库"]
    Center["中栏 · 当前底图 / 实时画布 / 费用明细 / 生成和 XY 矩阵"]
    Right["右栏 · 提示词与多角色 / 生成队列，图库独立浏览"]
  end

  subgraph Core["Rust StudioCore 六边形领域核心 (src-tauri)"]
    Facade["StudioCore 命令与事件门面"]
    Protocol["Protocol & Lanczos3 分桶预处理 (97桶 / 3桶)"]
    Guardrail["Anlas Guardrail 费用预估与确认令牌"]
    Queue["Generation Queue & XY Matrix Sweep 合成器"]
    Metadata["PNG tEXt / iTXt naidata / zTXt / EXIF / Alpha LSB Stealth 解析"]
  end

  subgraph Storage["三层本地持久化存储"]
    Vault["OS Credential Vault (macOS Keychain / Windows Credential Manager)"]
    SQLite["SQLite（结构版本 5）素材库、索引、恢复记录与 Vibe 缓存"]
    PNGDir["开放无损 PNG 归档目录 (Finder / Explorer / Eagle 直读)"]
  end

  subgraph Net["NovelAiGateway 边界"]
    Live["HttpNovelAiGateway (image.novelai.net / api.novelai.net)"]
    Fake["FakeNovelAiGateway (离线 0-Anlas 确定性测试替身)"]
  end

  UI <-->|"Typed IPC + Events"| Facade
  Facade --> Protocol
  Facade --> Guardrail
  Facade --> Queue
  Facade --> Metadata
  Facade <--> Vault
  Facade <--> SQLite
  Facade <--> PNGDir
  Facade --> Live
  Facade -.->|"cargo test (0 Anlas)"| Fake
```

---

## 2. V5 与 V4.5 本地协议支持矩阵

下表列出 `params_version: 4` 的常规生成能力。局部重绘和整图后处理集中在独立的微调工作台。

| 能力维度 | `nai-diffusion-5-full` (**Effort Mode**: High) | `nai-diffusion-5-full-medium` (**Effort Mode**: Medium) | `nai-diffusion-5-curated` | `nai-diffusion-4-5-full` | `nai-diffusion-4-5-curated` |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **Token 预算与编码器** | Qwen3.5 `1471` tokens | Qwen3.5 `1471` tokens | Qwen3.5 `703` tokens | T5 `512` tokens | T5 `512` tokens |
| **默认采样与步数** | Euler Ancestral, `23` 步, CFG `7` | 固定 Euler Ancestral, `14` 步, Heavy UC | Euler Ancestral, `23` 步, CFG `7` | Euler Ancestral, `23` 步, CFG `5` | Euler Ancestral, `23` 步, CFG `5` |
| **Quality Tags 自动注入** | Standard / Light / None | Standard / Light / None | Standard / Light / None | `very aesthetic, masterpiece, no text` | 含 `-0.8::feet::, rating:general` |
| **UC Preset 与 `nsfw` 规则** | 未含 `nsfw` 时自动前置 `nsfw, ` | 固定 Heavy UC（禁用自定义负面与 CFG Rescale） | Curated 不自动注入 `nsfw` | 未含 `nsfw` 时自动前置 `nsfw, ` | Curated 不自动注入 `nsfw` |
| **Character Prompts 舞台** | 最多 **32** 角色自由 2D 坐标或 AI 自动落位 | 最多 **32** 角色自由 2D 坐标或 AI 自动落位 | 最多 **32** 角色自由 2D 坐标或 AI 自动落位 | 最多 **6** 角色自动吸附官方 **5×5 网格** | 最多 **6** 角色自动吸附官方 **5×5 网格** |
| **双引号 `teXt:` 自动提取** | 支持按阅读顺序自动提取至末尾 `teXt:` | 支持按阅读顺序自动提取至末尾 `teXt:` | 支持按阅读顺序自动提取至末尾 `teXt:` | 不适用 | 不适用 |
| **透明背景 (`transparent`)** | 支持（自动注入前缀与 `tag_hint`） | 支持 | 支持 | 不适用（Alpha 自动白底合成） | 不适用（Alpha 自动白底合成） |
| **Precise Reference** | 最多 **16** 张（Character / Style / C&S / **Outfit** + 同装偏好，**97** 个 1MP 桶 Lanczos3 居中裁切） | 启用 **Precise Reference** 时**自动提升为 High Effort Mode** 并按 High 计费 | 最多 **16** 张（含 Outfit，**97** 桶） | 最多 **16** 张（Character / Style / C&S + Fidelity 滑条，**3** 个黑底画布桶） | 最多 **16** 张（不含 Outfit，**3** 桶） |
| **Vibe Transfer** | 切至 V5 时自动挂起保留配方状态 | 切至 V5 时自动挂起保留配方状态 | 切至 V5 时自动挂起保留配方状态 | 最多 **16** 个（无 Precise Reference 时生效，SHA-256 永久缓存） | 最多 **16** 个（SHA-256 永久缓存） |
| **Anlas 基础倍率与免费额度** | `1.5×` 倍率，符合上表条件时可使用 **Usage Battery** | `1.5×` 倍率，按 23 步计算的整个基础费用除以 `1.75` | `1.5×` 倍率，符合上表条件时可使用 **Usage Battery** | `1.0×` 倍率（符合上表条件时减免基础费） | `1.0×` 倍率（符合上表条件时减免基础费） |

---

## 3. 五大本地生产力工作流

1. **V5 & V4.5 请求构建**
   - 本地提示词展开顺序：本地 **Snippets** 与 `__name__` **Wildcards** $\rightarrow$ 行内 `||a|b||` 随机语法 $\rightarrow$ V5 透明背景提示 $\rightarrow$ 模型专属 Quality Tags $\rightarrow$ Furry Mode `fur dataset, ` 前缀 $\rightarrow$ UC Preset 与 `nsfw` 注入 $\rightarrow$ V5 双引号 `teXt:` 自动提取 $\rightarrow$ 多角色 `1girl` / `1boy` 归一化为 `girl` / `boy`。
   - `/ai/generate-image-stream` 支持 MessagePack 实时去噪预览帧（`DenoisingFrame`）。仅当流式接口明确返回 `404` / `405` 时切换到 `/ai/generate-image` ZIP；不会因响应中断而再次发起生成。
   - 本地选图、画布结果或图库图片均可用作 Img2Img 底图（Lanczos3 缩放、`color_correct: false`、`extra_noise_seed = seed - 1`）以及缩略预处理前的 Alpha LSB `stealth_pngcomp` 噪点清理（`254 -> 255`、`1 -> 0`）。
2. **Generation Queue 与 Anlas Guardrail（支出保护）**
   - **预估并非账单**：每张输出图按激活的 **Precise Reference** 每个 `+5 Anlas`、超出 4 个的激活 **Vibe** 每个 `+2 Anlas` 预估；同批相同来源、模型与参数的未缓存编码仅首次计入 `2 Anlas`。只有单图请求可享 Opus 基础费减免。例：V4.5 Opus、832×1216、28 步、5 个已缓存 Vibe，一次请求两图保守预估 **44**，两次符合免费条件的单图请求合计 **4**。实际扣费以服务端为准。
   - **确认范围**：开启支出保护后，正费用需显式确认。确认与当前凭据会话、配方顺序及账单明细绑定。提交失败后须重新发起；换令牌时暂停未发送的任务。恢复队列、手动重试会重新核价。
   - **发送与暂停**：临时断网时显示上次余额并标记失效，不能用它授权优惠。即使关闭支出保护，依赖优惠的任务仍需在发送前复核权益。无法验证、费用上涨或归档目录不可写时暂停。`429` 有限退避；付费请求断网、`408`、`5xx` 或响应不完整时不自动重发。Vibe 编码结果不明时保留记录，重启或恢复队列不会自动重复编码。
   - **只恢复已收到的图**：遇到部分响应或归档失败，会暂存已校验的 PNG，数据库写入失败时尝试应用数据目录中的应急暂存。重试本地归档只补缺图，不覆盖已替换的文件。若两种暂存都失败，未写入的图可能无法恢复；不会为此自动重新扣费生成。
   - **取消不是退款**：已发送的请求仍可能完成和扣费。若收到图片，工作室会尝试归档；重试前请先核对账户与文件。
3. **本地素材库**
   - 从左栏顶部进入 **素材库**，切换分类后按名称或内容搜索。桌面端写入本地 SQLite；浏览器预览只在当前页面保留，刷新会清空。保存和应用素材都不会发起生成。
   - **画师串**：在右栏正向提示词中选中片段，点「存为画师串」；不选时带入全文。可以先编辑再保存。应用时追加到正向词，不改反向词，也不会擅自补 `artist:` 前缀。
   - **提示词组**：「保存提示词组」记录正反向原文，包括权重、换行、`__name__`、`||a|b||` 和 V5 Medium 暂不生效的反向词。不包含挂载词条、角色或生成参数。应用会替换两栏，空栏会清空对应内容；已有不同内容时先确认。
   - **衣橱**：在角色正向词中选中衣物后点「存入衣橱」，不选时手填。可另填反向词。在衣橱指定目标角色，或在角色下拉框直接换装。穿搭和角色手写词分开保存，生成时合并。若手写词中已含同一件衣物，请自行删去重复的词；移除穿搭不会删改手写词。这里的穿搭是文本，不是精准参考的服装选项。
   - **角色卡**：从角色保存提示词、反向词、启用状态、位置、穿搭和可选的参考图 / **Vibes** 绑定。编辑卡片默认保留原位置与绑定。穿搭按快照保存，修改或删除衣橱原件不影响已穿角色和已存卡片。
   - **词条库与通配符**：插入会复制文字，挂载会按所选顺序引用词条。也可把词条另存为画师串，或用于 XY 对比。队列开始执行每次生成时才会读取挂载词条并抽取 `__name__` 通配符。修改素材会影响尚未执行的任务，包括已暂停的任务。删除被挂载的词条会让相关任务失败，无法匹配的通配符会保留占位符原文。
4. **中英双语 Danbooru 标签自动补全与权重快捷键**
   - 离线内置高频中文别名与英文 Danbooru 标签索引，可选融合在线 `/ai/generate-image/suggest-tags` 实时建议。
   - 在任意提示词输入框选中标签或将光标置于标签上，按 `Cmd/Ctrl + Up` / `Cmd/Ctrl + Down` 即可按步进精准增减 `1.2::tag::` 数值权重（回到 `1.0` 时自动还原纯标签）。
5. **开放本地 PNG 归档、全链路元数据逆向导入与 XY Matrix Sweep**
   - **开放目录无损归档**。普通生成收到的原始 PNG 字节流原样写入用户指定归档目录（完整保留 `Comment`、`Description`、`Software`、隐写 Alpha LSB 位与可选 `naidata`），同时在 SQLite 中建立标签、模型、Seed、星标与完整 **Generation Recipe** / **Resolved Prompt** 索引。
   - **拖拽逆向导入（Reverse Metadata Import）**：支持将任意 NovelAI 原图或 `.naiv4vibe` / `.naiv4vibebundle` 直接拖入窗口，按 `PNG Comment (tEXt / iTXt / zTXt)` $\rightarrow$ `WebP / EXIF UserComment` $\rightarrow$ `列优先 Alpha LSB stealth_pngcomp / stealth_pnginfo` + `naidata` 顺序解析，并自动剥离官方自动注入的 Quality Tags、UC Preset、`fur dataset, ` 与 `teXt:` 尾块，还原为干净可编辑的 **Generation Recipe**（可按组切换导入前后的内容，其他组的后续编辑会保留）。
   - **分享与备份**：Vibe 包默认只导出已有向量，不发起编码。仅选择「私用备份（含参考素材）」才应把素材随包保存。图库的「导出含 Vibe 向量的 PNG 副本」不改归档原件，不附加参考原图或遮罩；副本仍可能含原图已有的提示词等元数据，不能当作匿名化工具。原生保存对话框取消不会落盘。
   - **XY Matrix Sweep**：锁定共享种子，沿 X 轴与可选 Y 轴测试 1–40 格。词条轴支持单行逗号分隔或多行逐条填写，多行时每行内的逗号属于提示词。快捷添加的词条会单独占一个取值。持久化轴值和格序，重启后可在余格完成时继续拼图。含标题的画布最多 29,360,128 像素；必要时等比缩小拼图单元，不改变原图。本地图库保留角色的手写词和穿搭快照。拼图 PNG 元数据将两者合并为普通提示词，重新扫描后可以还原合并内容，无法单独移除原穿搭。

---

## 4. 三层本地存储与安全隐私保证

1. **OS Credential Vault（零明文 Token 暴露）**
   - NovelAI Persistent API Token（`pst-...`）仅通过系统原生凭据保险库存储与读取（macOS 使用 **Keychain**，Windows 使用 **Credential Manager**）。
   - SQLite `settings` 表采用严格单行定型约束（`CHECK (id = 1)`），**不包含任何 Token 字段或任意键值列**；前端仅接收脱敏状态（`hasToken` 与 `pst-••••`），绝不在 JSON 配置、日志或环境变量转储中落盘明文密钥。
2. **开放无损 PNG 归档目录（零厂商锁定）**
   - 所有 **Archived Images** 均为标准无损 PNG 文件，可直接用 macOS Finder、Windows Explorer、Eagle、Pixcall 等外部资产管理工具浏览与备份；支持随时执行 `reindexArchive` 重新扫描同步。
3. **内置 Bundled SQLite 索引与 Vibe SHA-256 永久缓存**
   - `rusqlite` 内置 SQLite，无需系统预装。v5 新增微调来源、展示状态、请求回执和恢复记录。除设置、缓存、预设、队列与图片索引外，继续使用 `vibe_encode_reservations`、`queue_archive_jobs`、`queue_archive_samples` 和 `xy_sweeps` 记录未确认编码、收图与矩阵进度。图库按当前目录分页，按需载入缩略图与大图。
   - `/ai/encode-vibe` 以源图内容、模型、编码参数为缓存键。命中本地有效结果时复用；清空缓存、更换模型或修改提取参数可能重新产生费用。
4. **最小权限 Tauri v2 Capabilities 与严格 CSP**
   - `src-tauri/capabilities/default.json` 仅授予主窗口 `core:event:allow-listen`、`core:event:allow-unlisten` 与 `dialog:allow-open`，不暴露任意 Shell 或未授权文件系统写入接口。
   - `src-tauri/tauri.conf.json` 配置严格 CSP（`default-src 'self'; script-src 'self'; img-src 'self' data: blob:; object-src 'none'`），阻断任何远程脚本注入。
5. **更新信任边界**
   - Rust 从[公开更新清单](https://github.com/cyhmforever-star/nai-local-studio/releases/latest/download/latest.json)获取版本、说明及平台下载地址；WebView 不直接访问 GitHub。GitHub 会收到正常下载请求所需的网络信息，不会收到你的 NovelAI 令牌、提示词或图片。
   - 公钥内置于应用。更新包的签名绑定版本号，不能把旧包改个版本重新推送。`latest.json` 本身不是签名文件；签名校验针对实际安装的包，不替代 Apple 公证或 Windows Authenticode。

---

## 5. 本地开发、测试与 macOS 原生打包指南

### 环境要求
- **Node.js** 24 与 **pnpm** `>= 10`（发布校验也会调用 Node 的原生签名验证）
- **Rust** `stable` 工具链（含 `cargo`、`rustfmt`、`clippy`）
- **Python** `>= 3.11`（发布检查使用标准库 `tomllib`，必要时用 `PYTHON` 指定解释器）
- **macOS**（Apple Silicon `aarch64-apple-darwin` 或 Intel，含 Xcode Command Line Tools）或 **Windows 10/11 x64**（MSVC Build Tools + WebView2）

### 常用命令

```bash
# 1. 安装前端依赖
pnpm install --frozen-lockfile

# 2. 启动桌面开发模式（热重载 React 工作台 + Rust StudioCore 宿主）
pnpm tauri dev

# 3. 离线业务测试（假网关、回环 HTTP、模拟 IPC，不使用真实令牌）
pnpm test
(cd src-tauri && cargo test --locked)
python3 -B scripts/test_release.py

# 4. 代码质量与类型检查
pnpm build
(cd src-tauri && cargo fmt --check && cargo clippy --locked --all-targets -- -D warnings)

# 5. 构建自己的 macOS 应用和 DMG（不生成官方签名更新包，不需要私钥）
# CI=true 跳过 Finder AppleScript 排版。不要把签名密钥写到工程目录。
CI=true pnpm tauri build --ci --config '{"bundle":{"createUpdaterArtifacts":false}}' -- --locked
```

构建完成后，macOS 原生安装包输出路径为：
- 应用包：`src-tauri/target/release/bundle/macos/NAI Local Studio.app`
- 磁盘映像位于 `src-tauri/target/release/bundle/dmg/NAI Local Studio_1.0.0_aarch64.dmg`

---

## 6. 跨平台构建与发布（GitHub Actions）

本项目内置两套跨平台 GitHub Actions 工作流：
- [`.github/workflows/ci.yml`](.github/workflows/ci.yml) 默认在 `macos-15` 和 `windows-2025` 上分别执行发布脚本回归、前端测试与构建、Rust 格式化检查、Clippy 与测试（零付费 API 调用）。适用于向 `main`、`feat/**` 推送或提出 PR。下文的本机 macOS 验收仅适用于明确标记的官方主干提交。
- [`.github/workflows/release.yml`](.github/workflows/release.yml) 手动触发只构建常规安装包，不发布更新。正式版使用与 `main` 上已验证提交对应的稳定标签 `vX.Y.Z`，默认在两个原生运行器上构建。
  - `windows-2025`（`x86_64-pc-windows-msvc`）：NSIS EXE、WiX MSI 及各自的更新签名。Tauri 按安装类型选择包，`windows-x86_64` 使用 EXE，`windows-x86_64-msi` 使用 MSI。
  - `macos-15`（`aarch64-apple-darwin`）：供用户安装的 DMG，以及 `darwin-aarch64` 更新使用的 `.app.tar.gz` 和 `.sig`。
  - 汇总任务校验版本、安装包和签名，生成 Tauri v2 `latest.json` 及覆盖其他八个附件的 `SHA256SUMS`。九个附件先上传到同一草稿，核对更新说明、文件名、大小、SHA-256 和标签提交后再公开。不会自动覆盖已有 Release 或同名草稿。

### 维护者与分支项目

编译和打包不需要更新私钥。正式发布时，只有独立的签名步骤读取 GitHub Actions Secret `TAURI_SIGNING_PRIVATE_KEY`，有密码时另设 `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`。私钥应离线保管并备份到安全位置，不能放进仓库、构建产物、日志或 `VITE_*` 环境变量。遗失私钥后，已安装的客户端无法信任一把新密钥，需要用户手动安装带新公钥的版本。

独立分发的 fork 应使用自己的仓库地址、更新清单和密钥对，同时更新原生端的下载地址校验、`scripts/release.py` 中的公钥指纹和工作流的仓库限制，不能沿用官方更新通道。参阅 [Tauri 更新签名文档](https://v2.tauri.app/plugin/updater/)。

### 维护者：试构建与正式发布

维护者先确认 `origin` 指向官方仓库、GitHub CLI 已登录且有权限，再使用 [scripts/publish-github.sh](scripts/publish-github.sh)。脚本以指定分支的**已提交 SHA** 为准，不会打包未提交内容。

```bash
# 先使用 --dry-run 离线预览将执行的检查与命令
./scripts/publish-github.sh --dry-run --trigger-release

# 试构建：推送 main 并触发 Windows (.exe/.msi) + macOS (.dmg) 打包，不创建 Release
./scripts/publish-github.sh --trigger-release
```

正式发布前，使用完整克隆，确认仓库公开、`main` 与远端一致、更新签名密钥已配置，并且版本号尚未发布。**先等 `main` 同一提交的 macOS 和 Windows 验收都成功，再由脚本创建并推送附注标签。** 标签时间必须晚于两项检查的完成时间，同秒也不接受。请勿预先打标、使用轻量或嵌套标签，或用重跑发布任务代替这项检查。默认双平台 CI 模式下，最后一行会触发公开发布。

```bash
tag="v$(node -p "require('./package.json').version")"
./scripts/publish-github.sh --dry-run --branch main --tag "$tag"
./scripts/publish-github.sh --branch main --tag "$tag"
```

### 在 Apple Silicon 本机验收 macOS，使用 GitHub 构建 Windows

仓库所有者可以让官方 `main` 的候选提交标题以 `release(local-macos): ` 开头（含尾部空格）。该次主干 CI 只调度 Windows，必须另行完成下列本机验收。普通推送、PR 和手动试构建不受影响。

请先审查候选提交，在原生 arm64 终端备好锁定的 pnpm 和 Cargo 依赖缓存。使用匹配应用内置公钥的官方更新私钥，权限为 `0600`，同目录保留同名加 `.pub` 的公钥文件。需要密码时通过安全环境提供 `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`。命令行仅传入文件路径。请使用新的绝对输出路径，保留整个目录到发布完成。

```bash
tag="v$(node -p "require('./package.json').version")"
mac="$HOME/nai-macos-$(git rev-parse HEAD)"
./scripts/publish-github.sh --branch main
bash scripts/prepare-local-macos.sh "$mac" /absolute/path/to/official.key
python3 -B scripts/release.py attest-local-macos "$mac"

# 等该提交的 Windows 主干 CI 成功后，创建并推送附注标签
./scripts/publish-github.sh --branch main --tag "$tag"

# 确认下列运行对应本次标签和提交，等待 Windows 打包成功后在本机发布
gh run list --workflow release.yml --event push --commit "$(git rev-parse HEAD)" --limit 3
read -r run_id
gh run watch "$run_id" --exit-status &&
  python3 -B scripts/release.py publish-local-macos "$tag" "$mac" "$run_id"
```

准备脚本从提交导出干净源码，离线测试、构建并比较 DMG 和更新包内的应用，再由独立的 Tauri CLI 签署带版本号的更新包。验收命令以所有者身份将提交及三个文件的联合 SHA-256 记入公开提交状态 `NAI Local Studio / macOS arm64`。该状态是所有者的本机验收声明。标签工作流会复查声明时间和 Windows CI，仅签署 Windows 包，并跳过云端发布任务。

本机发布命令核对标签、工作流运行、Windows 产物摘要和两个签名，再将已验收的 macOS 文件合并，沿用同一套九附件草稿校验。上传过程中如主干、标签、验收或附件发生变化，将停止公开发布。若已有草稿，请先核对原因，脚本不会覆盖。

### 手动试构建

也可以直接在终端通过 `gh` 手动触发并下载构建产物：

```bash
# 直接在远端 main 分支触发云端打包
gh workflow run release.yml --ref main

# 核对提交及运行编号；等待指定的试构建成功后再下载 Windows 安装包
gh run list --workflow=release.yml --branch main --event workflow_dispatch --limit 3
printf '运行编号：'
read -r run_id
gh run watch "$run_id" --exit-status && gh run download "$run_id" -n nai-local-studio-windows-x64-installers
```

实测范围和复现步骤见 [TESTING.md](TESTING.md)。

## 7. 开源许可

项目代码按 [MIT](LICENSE) 许可分发。内置标签数据保留[原始许可和署名](src-tauri/src/data/LICENSE-tags.txt)。第三方依赖、商标和 NovelAI 服务分别适用其自身许可或使用条款。请勿在公开问题或日志中附上真实令牌、个人数据库或包含私密元数据的原图。
