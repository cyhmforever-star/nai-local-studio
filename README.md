# NAI Local Studio

**NAI Local Studio** 是一款基于 **Tauri v2**（Rust 核心引擎 + React 19 / TypeScript 三栏暗色工作台）构建的跨平台原生桌面客户端，专为 **NovelAI Diffusion V5 与 V4.5** 纯生成与参考条件控制工作流打造。以对齐官方请求协议为目标，内置 **Generation Queue**（生成队列）、**Anlas Guardrail**（Anlas 扣费护栏）、模块化 **Snippets / Character Cards / Wildcards** 预设库、中英双语 Danbooru 标签补全与权重快捷键、无锁定本地 **Archived Image** 无损 PNG 归档与逆向导入，以及 **XY Matrix Sweep**（XY 矩阵对比测绘）。

## 首次升级前（SQLite v1 → v2）

1. **退出所有旧版实例，再备份。** macOS 请复制整个 `~/Library/Application Support/com.cyhm.nai-desktop-studio/`（包含 `studio.sqlite` 与默认 `archive/`）；如另选过归档目录，也请单独备份该目录。回退旧版时应先退出应用，再从备份恢复配套数据，不要让新旧版本共用正在写入的数据库。
2. **首次启动自动迁移索引，不重写 PNG。** 新版为 `archived_images` 增加可空的 `png_sha256`。旧记录首次成功读取尺寸匹配的 PNG 时才记录指纹；这只能校验之后的变化，不能鉴别升级前已被替换的同尺寸原图。`studio.sqlite.lock` 是常驻的空锁文件，退出后系统释放锁，无需手动删除。
3. **核对图库与任务。** 本地文件被替换、是符号链接或超过 128 MiB 时，图库会拒绝读取或删除该文件。先用 Finder 检查原件，必要时选「仅移出索引」再「重新扫描归档目录」。启动时未发送的任务暂停，曾在执行中的付费任务标为 `MaybeProcessed`；核对余额和已归档的 PNG 后再决定是否手动重试。

---

## 1. 系统架构（Hexagonal `StudioCore` 架构）

所有提示词解析、分辨率与参考图 Lanczos3 分桶缩放、Anlas 批量费用预估、SHA-256 **Vibe** 永久去重缓存、MessagePack 实时去噪流解码、PNG 文本块与 Alpha LSB 隐写元数据解析、**Generation Queue** 调度以及 **XY Matrix Sweep** 拼图渲染全部封装在 Rust 后端的六边形核心边界 `StudioCore` 内；前端仅通过强类型 Tauri IPC 命令与事件流通信，不直接向 `novelai.net` 发起任何浏览器请求。

```mermaid
flowchart LR
  subgraph UI["React 19 + TypeScript 三栏桌面工作台"]
    Left["左栏：模型 / Effort Mode / 采样 / Img2Img / Precise Reference / Vibe"]
    Center["中栏：双语提示词编辑器 + 2D Character Stage + 实时去噪视口"]
    Right["右栏与全屏视图：Generation Queue / 预设库 / XY Matrix Sweep / Gallery"]
  end

  subgraph Core["Rust StudioCore 六边形领域核心 (src-tauri)"]
    Facade["StudioCore 命令与事件门面"]
    Protocol["Protocol & Lanczos3 分桶预处理 (97桶 / 3桶)"]
    Guardrail["Anlas Guardrail 精确预检与确认令牌"]
    Queue["Generation Queue & XY Matrix Sweep 合成器"]
    Metadata["PNG tEXt / iTXt naidata / zTXt / EXIF / Alpha LSB Stealth 解析"]
  end

  subgraph Storage["三层本地持久化存储"]
    Vault["OS Credential Vault (macOS Keychain / Windows Credential Manager)"]
    SQLite["Bundled SQLite 7表索引与 Vibe SHA-256 缓存"]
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

仅聚焦现代 `params_version: 4` 模型族，剔除旧版 V1–V4.0、内置画板涂鸦/局部重绘与后处理冗余控件：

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
| **Anlas 基础倍率与免费额度** | `1.5×` 倍率，优先消耗 Opus V5 **Usage Battery** | `1.5×` 倍率，按 23 步计算的整个基础费用除以 `1.75` | `1.5×` 倍率，优先消耗 V5 **Usage Battery** | `1.0×` 倍率（Opus `≤1048576 px` & `≤28 步` 免费） | `1.0×` 倍率（Opus 免费窗口内 `0 Anlas`） |

---

## 3. 五大本地生产力工作流

1. **V5 & V4.5 请求构建**
   - 本地提示词展开顺序：本地 **Snippets** 与 `__name__` **Wildcards** $\rightarrow$ 行内 `||a|b||` 随机语法 $\rightarrow$ V5 透明背景提示 $\rightarrow$ 模型专属 Quality Tags $\rightarrow$ Furry Mode `fur dataset, ` 前缀 $\rightarrow$ UC Preset 与 `nsfw` 注入 $\rightarrow$ V5 双引号 `teXt:` 自动提取 $\rightarrow$ 多角色 `1girl` / `1boy` 归一化为 `girl` / `boy`。
   - `/ai/generate-image-stream` 支持 MessagePack 实时去噪预览帧（`DenoisingFrame`）。仅当流式接口明确返回 `404` / `405` 时切换到 `/ai/generate-image` ZIP；不会因响应中断而再次发起生成。
   - 上传式 Img2Img（Lanczos3 缩放、`color_correct: false`、`extra_noise_seed = seed - 1`）以及缩略预处理前的 Alpha LSB `stealth_pngcomp` 噪点清理（`254 -> 255`、`1 -> 0`）。
2. **Generation Queue 与 Anlas Guardrail（支出保护）**
   - **预估并非账单**：Rust 按整批配方、账号权益与缓存状态计算总额和单项费用。每张激活的 **Precise Reference** `+5 Anlas`；超出 4 个的激活 **Vibe** 每个 `+2 Anlas`；同批相同来源、模型与参数的未缓存编码仅在首次使用时计入 `2 Anlas`。预估失败时不会显示免费；实际扣费以服务端为准。
   - **确认范围**：开启支出保护后，正费用需显式确认。确认与当前凭据会话、配方顺序及账单明细绑定。提交失败后须重新发起；换令牌时暂停未发送的任务。恢复队列、手动重试会重新核价。
   - **发送与暂停**：依赖免费优惠才能满足已确认金额时，发送前会复核权益。无法验证、费用上涨或自选归档目录不可写时暂停。`429` 有限退避重试；付费请求断网、`408`、`5xx` 或响应不完整时按 `MaybeProcessed` 处理，不自动重发。Vibe 编码结果不明或收到图片后归档失败时，暂停后续任务。
   - **取消不是退款**：已发送的请求仍可能完成和扣费。若收到图片，工作室会尝试归档；重试前请先核对账户与文件。
3. **模块化预设与通配符库（Snippets / Character Cards / Wildcards）**
   - 本地管理画师串/画风 **Snippets**、绑定角色提示词 + 专属负面词 + 默认 2D 舞台坐标 + 参考图/**Vibes** 的 **Character Cards**，以及每次入队独立抽样的 `__name__` **Wildcards**。
4. **中英双语 Danbooru 标签自动补全与权重快捷键**
   - 离线内置高频中文别名与英文 Danbooru 标签索引，可选融合在线 `/ai/generate-image/suggest-tags` 实时建议。
   - 在任意提示词输入框选中标签或将光标置于标签上，按 `Cmd/Ctrl + Up` / `Cmd/Ctrl + Down` 即可按步进精准增减 `1.2::tag::` 数值权重（回到 `1.0` 时自动还原纯标签）。
5. **开放本地 PNG 归档、全链路元数据逆向导入与 XY Matrix Sweep**
   - **开放目录无损归档**：NovelAI 返回的原始 PNG 字节流原样写入用户指定归档目录（完整保留 `Comment`、`Description`、`Software`、隐写 Alpha LSB 位与可选 `naidata`），同时在 SQLite 中建立标签、模型、Seed、星标与完整 **Generation Recipe** / **Resolved Prompt** 索引。
   - **拖拽逆向导入（Reverse Metadata Import）**：支持将任意 NovelAI 原图或 `.naiv4vibe` / `.naiv4vibebundle` 直接拖入窗口，按 `PNG Comment (tEXt / iTXt / zTXt)` $\rightarrow$ `WebP / EXIF UserComment` $\rightarrow$ `列优先 Alpha LSB stealth_pngcomp / stealth_pnginfo` + `naidata` 顺序解析，并自动剥离官方自动注入的 Quality Tags、UC Preset、`fur dataset, ` 与 `teXt:` 尾块，还原为干净可编辑的 **Generation Recipe**（支持分项勾选导入范围与一键撤销）。
   - **XY Matrix Sweep**：锁定共享随机种子，沿 X 轴与可选 Y 轴组合测试 `1..=40` 个网格单元（支持 **Snippet**、Sampler、CFG Scale、Steps、**Effort Mode**、Reference Strength、Vibe Strength），队列完成后自动渲染带行列标题的对比大图并归档。

---

## 4. 三层本地存储与安全隐私保证

1. **OS Credential Vault（零明文 Token 暴露）**
   - NovelAI Persistent API Token（`pst-...`）仅通过系统原生凭据保险库存储与读取（macOS 使用 **Keychain**，Windows 使用 **Credential Manager**）。
   - SQLite `settings` 表采用严格单行定型约束（`CHECK (id = 1)`），**不包含任何 Token 字段或任意键值列**；前端仅接收脱敏状态（`hasToken` 与 `pst-••••`），绝不在 JSON 配置、日志或环境变量转储中落盘明文密钥。
2. **开放无损 PNG 归档目录（零厂商锁定）**
   - 所有 **Archived Images** 均为标准无损 PNG 文件，可直接用 macOS Finder、Windows Explorer、Eagle、Pixcall 等外部资产管理工具浏览与备份；支持随时执行 `reindexArchive` 重新扫描同步。
3. **内置 Bundled SQLite 索引与 Vibe SHA-256 永久缓存**
   - 基于 `rusqlite`（`bundled` 特性，无需系统预装 SQLite）维护 7 张核心表（`settings`、`vibe_cache`、`snippets`、`character_cards`、`wildcards`、`queue_items`、`archived_images`）。
   - `/ai/encode-vibe` 以源图内容、模型、编码参数为缓存键。命中本地有效结果时复用；清空缓存、更换模型或修改提取参数可能重新产生费用。
4. **最小权限 Tauri v2 Capabilities 与严格 CSP**
   - `src-tauri/capabilities/default.json` 仅授予主窗口 `core:event:allow-listen`、`core:event:allow-unlisten` 与 `dialog:allow-open`，不暴露任意 Shell 或未授权文件系统写入接口。
   - `src-tauri/tauri.conf.json` 配置严格 CSP（`default-src 'self'; script-src 'self'; img-src 'self' data: blob:; object-src 'none'`），阻断任何远程脚本注入。

---

## 5. 本地开发、测试与 macOS 原生打包指南

### 环境要求
- **Node.js** `>= 22`（推荐 Node 24）与 **pnpm** `>= 10`
- **Rust** `stable` 工具链（含 `cargo`、`rustfmt`、`clippy`）
- **macOS**（Apple Silicon `aarch64-apple-darwin` 或 Intel，含 Xcode Command Line Tools）或 **Windows 10/11 x64**（MSVC Build Tools + WebView2）

### 常用命令

```bash
# 1. 安装前端依赖
pnpm install

# 2. 启动桌面开发模式（热重载 React 工作台 + Rust StudioCore 宿主）
pnpm tauri dev

# 3. 运行离线全量测试套件（100% 走 FakeNovelAiGateway / Typed IPC Mock，0 Anlas 消耗）
pnpm test
(cd src-tauri && cargo test)

# 4. 代码质量与类型检查
pnpm build
(cd src-tauri && cargo fmt --check && cargo clippy --all-targets -- -D warnings)

# 5. 构建本地 macOS 原生生产安装包 (.app 与 .dmg)
#    (在无 GUI / 后台终端或未授予 Finder 自动化权限时附加 CI=true 以跳过 DMG Finder AppleScript 排版)
CI=true pnpm tauri build
```

构建完成后，macOS 原生安装包输出路径为：
- 应用包：`src-tauri/target/release/bundle/macos/NAI Local Studio.app`
- 磁盘映像：`src-tauri/target/release/bundle/dmg/NAI Local Studio_0.1.0_aarch64.dmg`

---

## 6. 一键云端构建 Windows `.exe` / `.msi` 安装包（GitHub Actions）

本项目内置两套跨平台 GitHub Actions 工作流：
- [`.github/workflows/ci.yml`](.github/workflows/ci.yml)：在 `macos-latest` 与 `windows-latest` 双矩阵上自动执行 `pnpm test`、`pnpm build`、`cargo fmt --check`、`cargo clippy --all-targets -- -D warnings` 与 `cargo test`（零付费 API 调用）。
- [`.github/workflows/release.yml`](.github/workflows/release.yml)：支持 **`workflow_dispatch` 手动一键触发**（无需打 Tag 即可立即在云端编译安装包）以及 **`v*` Tag 推送自动发布 GitHub Release**：
  - `windows-latest`（`x86_64-pc-windows-msvc`）：原生编译 **NSIS 安装程序 (`*-setup.exe`)** 与 **WiX 安装包 (`*.msi`)**。
  - `macos-latest`（`aarch64-apple-darwin`）：原生编译 **macOS `.dmg` 与 `.app`**。

### 一步触发云端 Windows 安装包构建

确保已安装并登录 GitHub CLI（`gh auth status`），运行内置幂等发布辅助脚本 [scripts/publish-github.sh](scripts/publish-github.sh)：

```bash
# 先使用 --dry-run 离线预览将执行的检查与命令
./scripts/publish-github.sh --dry-run --trigger-release

# 推送 main 分支并立即触发云端 Windows (.exe/.msi) + macOS (.dmg) 打包工作流
./scripts/publish-github.sh --trigger-release

# 或者同时创建并推送 v0.1.0 版本标签，自动生成带安装附件的 GitHub Release
./scripts/publish-github.sh --tag v0.1.0
```

也可以直接在终端通过 `gh` 手动触发并下载构建产物：

```bash
# 直接在远端 main 分支触发云端打包
gh workflow run release.yml --ref main

# 查看构建进度并下载 Windows .exe / .msi 安装包到本地
gh run list --workflow=release.yml --limit 3
gh run download <run-id> -n nai-local-studio-windows-x64-installers
```

> **可选代码签名与公证配置**：如需开启 macOS Apple Developer ID 公证或 Windows Authenticode 签名，可按 [`.github/workflows/release.yml`](.github/workflows/release.yml) 中的注释在仓库 Secrets 中配置 `APPLE_CERTIFICATE`、`APPLE_ID`、`APPLE_TEAM_ID` 等可选密钥。详细实证测试记录请参阅 [TESTING.md](TESTING.md)。
