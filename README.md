<p align="center">
  <img src="./assets/logo.svg" width="96" height="96" alt="Think Translate Logo" />
</p>

<h1 align="center">Think Translate（思考翻译）</h1>

> **English Summary**: A zero-dependency (code < 150 KB) Google Antigravity side-pane plugin that automatically translates visible model thinking blocks (`PLANNER_RESPONSE.thinking`) into Simplified Chinese with SSE streaming output, zero context pollution, and **zero disk writes by default** (translations stay in memory unless you opt in to caching or save settings). Supports local `llama.cpp` (auto GPU/Vulkan detection with CPU fallback) and any OpenAI-compatible API (Ollama, LM Studio, DeepSeek, Gemini, OpenRouter, etc.).

一个面向 **Google Antigravity** 的极轻侧边栏插件：按思考步骤自动将模型可见的思考过程翻译为简体中文并以 SSE 流式展示，**不污染对话上下文**、**默认不在本地写入任何文件（含缓存与配置）**、**零第三方 npm 依赖**（核心代码 `< 150 KB`），无需额外安装 Node.js 或 Python。

> **零落盘承诺**：插件启动、加载模型与实时翻译全程仅在内存中运行，**默认不会在本地创建目录或写入任何文件**（仅在你主动点击保存设置或勾选「本地缓存译文」时才会写入）。

## 界面预览

<p align="center">
  <img src="./assets/preview-main.png" width="44%" alt="主翻译界面（▶ 全部翻译 / 实时流式译文）" />
  &nbsp;&nbsp;
  <img src="./assets/preview-settings.png" width="44%" alt="深色分层设置面板（自动 GPU 探测 / 路径选择 / 自定义参数）" />
</p>

## 特性亮点

- **零上下文污染**：仅以只读方式增量监听当前会话的 `transcript.jsonl`，按字节偏移读取新增思考块，译文不会回写对话历史。
- **默认零落盘**：启动、加载模型和实时翻译过程中**不会在本地创建目录或写入任何文件**（译文默认仅驻留内存，`persistCache` 默认关闭）。仅在你主动点击保存设置时才写入 `config.json`（`0600`），仅在你主动勾选「本地缓存译文」时才写入 `cache.json`。
- **一键开始 / 中止翻译**：工具栏提供 `▶ 全部翻译` 按钮，翻译开始后自动切换为红色 `■ 中止翻译` 方块按钮，可随时立即中止当前流式请求并清空队列。
- **实时流式渲染**：基于 SSE token 级流式输出到内存 + 自适应轮询（生成中 `250 ms` / 空闲 `1500 ms` / 隐藏 `8000 ms`）+ `etag` 差量跳过。
- **双模式配置隔离**：`本地 llama.cpp` 与 `外部 / 云端 API` 相互独立，切换模式不互相覆盖配置。
- **三档推理加速（默认「自动」）**：自动通过 `llama-server --list-devices` 探测核显/独显与空闲显存；优先走安全 GPU 参数，无 GPU、显存不足或 GPU 启动异常时自动无缝回退至兼容的 CPU 参数。
- **自定义参数保留默认值**：可追加自定义 `llama-server` 启动参数（追加在默认参数之后，同名参数可按需覆盖默认值）。
- **命中式动态术语表**：默认内置 35 个常用开发/Linux/AI 术语，仅将当前段落命中的词注入提示词，内存占用仅数 KB，留空即可关闭。
- **跨平台目录选择**：设置面板支持一键选择 `llama.cpp` 与 GGUF 模型文件夹（Windows PowerShell `FolderBrowserDialog`、Linux `zenity`/`kdialog`、macOS `osascript`），也支持直接粘贴带引号路径。

## 前提与说明

- **Antigravity 内部日志依赖**：本插件依赖 Antigravity 会话日志 `transcript.jsonl` 中的 `PLANNER_RESPONSE.thinking` 字段。该格式属于客户端内部结构而非公开稳定 API，未来客户端版本升级可能需同步适配。
- **本地后端推荐**：请前往 **[llama.cpp Releases](https://github.com/ggml-org/llama.cpp/releases)** 下载 **`main` 分支最新 Release**（有核显或独显建议下载 `vulkan` 或 `cuda` 构建包）。
- **推荐轻量模型直链（GGUF，Apache-2.0）**：下载任意 `.gguf` 放入本地模型文件夹即可使用（国内用户推荐 ModelScope 魔搭直链）：
  - `Qwen3.5-0.8B-UD-Q4_K_XL.gguf`（`0.52 GiB`，极轻极快）：[Hugging Face](https://huggingface.co/unsloth/Qwen3.5-0.8B-GGUF/resolve/main/Qwen3.5-0.8B-UD-Q4_K_XL.gguf) ｜ [ModelScope 魔搭](https://modelscope.cn/models/unsloth/Qwen3.5-0.8B-GGUF/resolve/master/Qwen3.5-0.8B-UD-Q4_K_XL.gguf)
  - `Hy-MT3-1.8B-Q4_K_M.gguf`（`1.26 GiB`，专精翻译、术语保留更准）：[Hugging Face](https://huggingface.co/tencent/Hy-MT3-1.8B-GGUF/resolve/main/Hy-MT3-1.8B-Q4_K_M.gguf) ｜ [ModelScope 魔搭](https://modelscope.cn/models/Tencent-Hunyuan/Hy-MT3-1.8B-GGUF/resolve/master/Hy-MT3-1.8B-Q4_K_M.gguf)
- **平台验证状态**：已在 Linux（AMD 核显 Vulkan）与 Windows 10/11（NVIDIA CUDA / Vulkan / 纯 CPU 构建）实机完整验证；macOS 适配逻辑已内置，欢迎反馈实机测试结果。

> **翻译延迟说明（为何有时要等思考生成结束才开始翻译）**
> 本插件并非毫秒级同声传译，实际体验是**「按思考步骤触发，触发后译文通过 SSE 逐字流式输出」**，原因如下：
> 1. **日志落盘时机**：插件采用只读方式监听本地 `transcript.jsonl`（不拦截或注入宿主网络流），而 Antigravity 通常会在**单个思考步骤/轮次生成结束并落盘（flush）后**才将该条记录写入 JSONL，因此插件无法在模型仍在内存中逐字思考时提前拿到半截原文。
> 2. **轮询与串行队列**：空闲时轮询间隔最长 `1.5 s`（隐藏窗口 `8 s`），且本地默认采用单并发串行队列（`--parallel 1`）以节省内存；多个思考步骤连续产生时会依次排队翻译。
> 这属于正常机制而非卡死，打开侧边栏或看到状态变为「排队中… / 流式翻译…」后耐心等待几秒即可。

## 安装步骤

提供两种安装方式，最终目录名均需保持为 `think-translate`：

- **方式一：下载 Release 压缩包（推荐，最省事）**
  前往本仓库右侧 **Releases** 页面下载 `think-translate-v0.1.2.zip`，解压后将里面的 `think-translate` 文件夹放入下方的全局插件目录即可。
- **方式二：`git clone` 一键安装（后续可直接 `git pull` 更新）**
  直接克隆到全局插件目录并自动命名为 `think-translate`（无需手动 `mv`）：

  **Linux / macOS**：
  ```bash
  mkdir -p ~/.gemini/config/plugins && git clone https://github.com/C-Junior-Q/Antigravity-Think-Translate.git ~/.gemini/config/plugins/think-translate
  ```

  **Windows（PowerShell）**：
  ```powershell
  New-Item -ItemType Directory -Force "$env:USERPROFILE\.gemini\config\plugins" | Out-Null; git clone https://github.com/C-Junior-Q/Antigravity-Think-Translate.git "$env:USERPROFILE\.gemini\config\plugins\think-translate"
  ```

全局插件目录位置：

- **Linux / macOS**：`~/.gemini/config/plugins/think-translate/`
- **Windows**：`%USERPROFILE%\.gemini\config\plugins\think-translate\`

复制后，在 Antigravity 插件管理中启用 **Think Translate**，打开侧边栏即可使用（如插件列表未立即刷新，重启一次客户端）。

> 当你主动保存配置或开启缓存时，运行时文件（`config.json`、`cache.json`）会写入 `<appData>/plugin_data/think-translate/`，绝不会写入插件源码目录。

## 推荐后端与轻量模型

| 方案 | 体积 | 参考速度（核显 Vulkan） | 特点 | 下载链接 |
| --- | --- | --- | --- | --- |
| `Qwen3.5-0.8B-UD-Q4_K_XL.gguf` | `0.52 GiB` | `~27 tok/s` | 极轻极快，适合低配笔记本日常实时翻译 | [HF](https://huggingface.co/unsloth/Qwen3.5-0.8B-GGUF/resolve/main/Qwen3.5-0.8B-UD-Q4_K_XL.gguf) / [魔搭](https://modelscope.cn/models/unsloth/Qwen3.5-0.8B-GGUF/resolve/master/Qwen3.5-0.8B-UD-Q4_K_XL.gguf) |
| `Hy-MT3-1.8B-Q4_K_M.gguf` | `1.26 GiB` | `~13 tok/s` | 专精翻译模型，原生适配术语保留指令，准确度更高 | [HF](https://huggingface.co/tencent/Hy-MT3-1.8B-GGUF/resolve/main/Hy-MT3-1.8B-Q4_K_M.gguf) / [魔搭](https://modelscope.cn/models/Tencent-Hunyuan/Hy-MT3-1.8B-GGUF/resolve/master/Hy-MT3-1.8B-Q4_K_M.gguf) |
| 外部 / 云端 API（DeepSeek / Gemini / Ollama / LM Studio） | `0` 本地占用 | 取决于接口 | 无需 `llama.cpp`，填入 OpenAI 兼容 `Base URL` 并探测模型即可 | — |

## 推理加速与默认参数

在「本地 llama.cpp」设置中可切换三档加速模式（默认 **`自动`**）：

| 模式 | 默认参数行为（`llama.cpp` 最新 `main` Release） |
| --- | --- |
| **自动**（默认） | 探测 GPU 与空闲显存：显存充足（`free >= 模型体积 × 1.35 + 300 MiB`）时用全量 GPU（`-ngl 99 --flash-attn auto`）；显存部分可用（`>= 512 MiB`）时用 GPU+CPU 自动适配（`-ngl auto --flash-attn auto`，依赖 `llama.cpp` 默认 `--fit on`）；无 GPU、显存 `< 512 MiB` 或 GPU 启动失败时自动回退至 CPU 参数（`--device none -ngl 0`） |
| **强制 GPU** | `-ngl 99 --flash-attn on --cache-type-k q8_0 --cache-type-v q8_0`（启用 Q8 KV Cache 节省显存） |
| **仅 CPU** | `--device none -ngl 0 --flash-attn auto`（避免加载 GPU 后端开销） |

### 面向轻量化思考翻译场景的推荐默认参数

```text
--threads -1 -c 8192 -b 2048 -ub 512 --jinja --parallel 1 --no-warmup --cache-reuse 128 --sleep-idle-seconds 1800
```

> **关于“是否普适最优”的诚实说明**：这套参数是**面向轻量化思考翻译场景的折中默认值**，不是所有硬件与模型上的绝对最优解：
> - **较普适的部分**：`--threads -1`（由 `llama.cpp` 自动匹配物理核/P 核）、`--parallel 1`（侧边栏串行翻译省内存）、`-b 2048 -ub 512`（默认批处理吞吐）、`--jinja`、`--no-warmup`（缩短冷启动）、`--cache-reuse 128`（复用系统提示词 KV 前缀）、`--sleep-idle-seconds 1800`（闲置自动休眠释放算力）。
> - **带轻量化取舍的部分（可按需覆盖）**：`-c 8192` 兼顾中长思考段与 8–16 GB 笔记本内存（超长思考可覆盖为 `-c 16384`，极低内存可改为 `-c 4096`）；「强制 GPU」档的 `--cache-type-k/v q8_0` 是面向中小显存/核显的省显存策略，大显存独显如追求极限精度或吞吐可覆盖为 `f16`。

在设置面板的「自定义启动参数」输入框中填写的额外参数会**追加在默认参数之后**，例如 `--mlock -c 4096`（同名参数将覆盖默认值）。

## 隐私与常见问题

- **默认不写盘**：初次打开插件、启动本地模型及翻译思考块时，插件不会在本地创建目录或写入任何文件（仅在内存保存当前译文）。
- **API Key 存储**：云端 API 模式下点击保存后，`apiKey` 会写入 `<appData>/plugin_data/think-translate/config.json`（Linux/macOS 上自动设为 `0600` 仅本人可读写）。如需彻底避免明文落盘，建议优先使用本地 `llama.cpp` 或本机 Ollama / LM Studio。
- **本地译文缓存**：默认关闭；如需跨重启保留译文，可在设置底部手动勾选「本地缓存译文 (`cache.json`)」。
- **Windows 老核显闪屏或异常**：将「推理加速」切换为「仅 CPU」后点击「应用并切换模型」即可。
- **找不到 `llama-server`**：可选择 `llama.cpp` 根目录或其 `llama-vulkan` / `bin` / `build/bin/Release` 子目录，插件会自动向下扫描一层；目录路径带双引号时也会自动清洗。
- **仅 CPU 构建如何表现**：「自动」模式探测不到 GPU 时会自动采用「仅 CPU」参数启动，无需手动切换。

## 致谢与协议

- 作者：Antigravity - Gemini Neon & Junior
- 协议：[MIT License](./LICENSE)
