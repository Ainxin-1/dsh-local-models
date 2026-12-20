# DeepSeek Harness 本地模型插件

在 DeepSeek Harness 里管理和运行本地 GGUF 模型。支持 llama-server、视觉输入、MTP、局域网访问和 Hugging Face 下载。

[npm 包](https://www.npmjs.com/package/@ainxin/dsh-local-models) · [安装](#安装) · [使用指南](docs/DETAIL.md)

## 启动与管理模型

1. 在「本地模型 → 引擎」下载所需的引擎。首次使用推荐 llama.cpp。
2. 在「已安装」选择模型，在模型名下方选择「推理引擎」，点「启动模型」。可用引擎按文件类型、模型架构和安装状态筛选。选择会按模型自动保存，切换引擎前请先停止该模型。
3. 显示「运行中」后，就可以在对话输入框的模型菜单中选中它。

本地文件可从「添加模型」导入 GGUF 或 .basalt，也可以从「模型市场」下载 GGUF。日常使用无需修改高级设置。

如需调整参数，展开模型卡片的「高级设置」。使用 llama.cpp 或 tandem.cpp 时，选中已停止的模型，切换到「自动」或预设上下文档位时立即保存，无需启动模型。「自动」会在下次启动时重新估算可用容量。自定义上下文、KV 精度、思考、视觉和 MTP 需要点击「保存参数」。同一面板内切换模型会保留各自的草稿。

运行中的模型需要确认「保存并重启一次」才会应用参数。重启失败会恢复原设置，模型保持停止，可从「服务日志」排查。局域网开关单独生效。

对话输入框的模型列表在一个「本地模型」标题下显示各模型的短名称。遇到同名模型时会补充量化规格或序号。启动和停止、思考模式、上下文窗口与完整文件名都在侧边栏「本地模型」里。

「设置 → 模型」的 API 提供商列表不显示插件注册的本地模型。对话菜单仍可选择这些模型。

顶部硬件区依次显示「整卡显存」和「系统内存」，两行均为已用量 / 总容量（GiB）。切换模型只改变下方的参数和预测。内存读数来自操作系统，显存读数来自显卡驱动。未启动时可看到后台占用，加载和运行时包含模型以及其他程序。运行时约每 3 秒更新，停止后继续刷新。可用量单独取自驱动，驱动保留的部分可能使已用量与可用量之和小于总容量。共享内存不计入专用显存。

启动前和修改参数时，另列模型权重、视觉投影器与 KV 缓存的估算。自动档按启动前的可用容量选取最高可用档位，手动档保持原值。读取不到整卡计数时不以进程用量或预算替代。

## 性能模式与跑分

在「已安装」中停止模型，保存要测试的上下文和其他参数，进入「高级设置 → 启动参数 → 一键跑分」。跑分会在本机临时启动服务，依次测试引擎支持的配置。只发送固定的算术、代码和检索题，不使用聊天记录。可随时取消。完成后选择「性能模式」，点击「保存参数」再启动。运行中的模型可点「当前测速」单独测试。

| 模式 | 选择方式 |
| --- | --- |
| 手动 / 专家 | 使用自己设置的引擎、KV 缓存、MTP、批大小和线程数 |
| 智能 | 按约 2,048 个输入 token、128 个输出 token 估算总耗时，兼顾首字延迟和生成速度 |
| 极速 | 优先选择生成 token/s 最高的配置 |
| 长上下文 | 优先选择通过测试的最大窗口，同档比较总耗时 |
| 低占用 | 优先选择整卡显存峰值较低的配置，无法读取显存时参考系统内存 |

手动窗口只匹配相同窗口的成绩。「自动」会复核当前可用容量。没有适用成绩时沿用手动参数。更换模型、硬件、引擎或启动参数后，按提示重新跑分。测试只验证固定题目和短时稳定性，无法保证长文质量或满窗口速度。峰值包含其他程序的占用。

## 下载和更新推理引擎

每个引擎默认显示一行。点击名称可展开版本、支持的模型、安装位置和回退操作。

检查更新和下载引擎默认优先走国内加速线路，依次尝试 gh-proxy.com、gh-proxy.org 和 GitHub 官方源，无需设置。镜像是第三方服务，可看到请求的公开仓库与文件名。插件不会向镜像发送账号令牌。连接超时、响应异常、下载中断或校验失败时自动换源，取消安装会停止重试。切换线路后会重新下载当前文件。

插件内置已核实版本的文件清单指纹。镜像提供的清单必须匹配可信指纹，遇到未知版本会自动回到 GitHub 核实。无法核实时不会安装未经验证的新版本。NInfer 分词器优先尝试 hf-mirror.com，再回退 Hugging Face。独立 Python 解释器同样优先通过 GitHub 镜像下载。PyPI 依赖仍由 uv 从官方源安装。模型市场的下载设置不受影响。

在 Windows x64 上打开「本地模型 → 引擎」，插件会从 GitHub 检查六个项目的稳定版，15 分钟内复用检查结果。点「检查更新」可立即刷新。点「下载安装」「下载并切换」或「更新」并确认后才下载。下载可取消，安装时会检查包大小、SHA-256 和命令行服务。新版本在独立目录完成自检后才启用，可点「回退」切换到上一版。安装失败时保留原版本。引擎版本记录独立于模型清单。

| 官方项目 | 插件当前支持的入口 |
| --- | --- |
| [llama.cpp（PrismML 版）](https://github.com/PrismML-Eng/llama.cpp/releases) | 通用 GGUF 和 Bonsai。自动选择 CUDA 13、CUDA 12 或 CPU 版，安装后在「已安装」中直接启动模型 |
| [tandem.cpp](https://github.com/ewhacc/tandem.cpp/releases) | NVIDIA CUDA 12 / 13，适配部分 MoE 模型。安装后在支持的模型中选择 tandem.cpp 并保存 |
| [Strata](https://github.com/Niko1221/Strata/releases) | 根据驱动选择 CUDA 12 / 13，读取官方清单匹配控制程序和计算引擎。支持部分 Qwen3.6 35B A3B、Ornith 1.5 35B GGUF |
| [PolyStrata](https://github.com/simplexai-labs/PolyStrata/releases) | CUDA 13，支持部分 Qwen3.6 35B、Ornith 35B、Gemma 4、Inkling 2 等 GGUF。服务代码按官方版本文件清单校验 |
| [Basalt-Ada](https://github.com/KurrynDev13/Basalt-Ada/releases) | NVIDIA Ada（SM 8.9）和原生 `.basalt` 模型包，从「添加模型」导入后在模型卡片启动 |
| [NInfer](https://github.com/iamwavecut/ninfer-all/releases) | CUDA 13，适配 Bonsai 2 / 2.5 的 27B PTQ1_0 GGUF，需先转换为独立文本副本 |

为支持的 Bonsai 27B 选择 NInfer，首次启动时确认生成独立文本副本，完成后自动启动。下次启动直接复用。引擎及其独立转换环境安装时建议预留 8 GiB，转换器在 CPU 上运行，需要额外约 6 GiB 的磁盘空间。副本放在引擎目录旁的 ninfer-models 下，源文件大小或修改时间变化后需重新转换。转换工具和分词器版本固定，安装时从 GitHub、Hugging Face 获取，不下载模型权重。暂不支持 9B 和视觉投影器。

选择 NInfer 后，「高级设置」中的「对比并启动最快」依次测试同一窗口的 llama.cpp 和 NInfer，检查算术、代码和检索的回答，按有效生成速度选择通过测试的引擎。失败或过慢的结果会被排除。测试只覆盖短样本，不保证填满窗口时的速度和质量。32K 起使用更省显存的 RK2V4 缓存，超过 32K 时关闭 MTP。此处的选择仅用于本次文本会话，停止后恢复原模型菜单和设置。

安装前请看显卡和模型要求。Bonsai 的原 GGUF 仍可直接用 llama.cpp。每个模型独立记住选择。Strata、PolyStrata、Basalt-Ada 和 NInfer 的窗口单独保存，默认根据引擎及模型窗口选择。量化、显存、内存和分片情况仍可能影响启动。插件自动选择本机回环端口，通过模型标识和一条固定短对话自检后接入 Harness。启动后可以测速和停止，停止后恢复原有模型菜单。这四种引擎当前仅接入文本服务，不打开第三方网页或桌面窗口。

新版本默认安装在模型下载目录下的 `.dsh-engines`，也可配置绝对路径 `engineDir`。切换目录只影响后续安装。Strata 自带 Python，PolyStrata、Basalt-Ada 和 NInfer 使用独立 Python 环境，通过 [uv](https://github.com/astral-sh/uv/releases) 和 PyPI 准备服务依赖，优先复用已有 CUDA 13 DLL。安装包显示的大小不含附加依赖和临时解压空间。安装不下载模型。

### 本机版与高级接入

首次使用可在「引擎」页点 llama.cpp 旁的「下载安装」，插件自动下载匹配的 CUDA 依赖、校验并启用。已配置的本机版会保留，点「下载并切换」后可随时「切回本机版」。更新与切换前请停止运行中的模型，修改后重新启动模型即可。高级用户仍可通过 serverExe、tandemExe 或对应的环境变量指定本机版。

已有其他 OpenAI 兼容服务时，也可展开「高级 · 手动接入其他本机服务」。先在外部程序加载模型，确认支持 `/v1/models` 和流式 `/v1/chat/completions`，再填写端口、选择模型，按服务实际设置填写上下文。插件仅连接 `127.0.0.1`，暂不传递 API 密钥。请仅使用绑定本机回环地址的服务，保留对外服务的认证。断开连接不会停止外部程序。

## 本地对话的上下文

新下载和手动导入的模型都按实际启动窗口调整压缩预留。自动档回退、修改参数或重启后会重新计算。只匹配本插件登记的提供商和模型 ID，云端沿用原有设置。

- 压缩预留取窗口的 1/8，最多 65,536 token。单次回复上限取窗口的 1/4，最多 8,192 token。摘要输出不超过预留量和 8,192 token。64K 窗口下，预留和回复上限各为 8,192 token。
- 工具声明过大时，优先保留内置工具，先移除声明较长的 MCP 工具。超过 64K 的窗口沿用 64K 的工具和技能目录预算，增加的空间留给对话。切回云端会恢复完整工具清单和目录。
- 插件不截断用户输入，也不改写历史记录。系统提示、已有对话、工具结果和附件仍占用窗口。窗口很小或单条输入过大时仍可能超限。旧会话已包含完整目录时，开新会话可减少这部分占用。

## 它做什么

| 能力 | 说明 |
|---|---|
| 内置文件浏览器 | 任意盘符、任意目录选 `.gguf`，不依赖系统对话框 |
| 读取文件头 | 读取架构、KV 层、原生上下文与 MTP 张量，按路径、大小和修改时间缓存 |
| 预检卡片 | 添加前就告诉你会用多少显存、能开多大上下文、同目录有哪些配套文件 |
| 推荐启动参数 | 根据硬件可用容量和模型结构选择上下文档位 |
| 自动注册 | 添加并算出启动参数后注册，停止后保留菜单项，移除模型时取消注册 |
| 上下文档位 | 自动、预设与自定义（单位 K），自动档遇到内存分配失败会逐档回退 |
| 视觉 / 思考开关 | 分别控制 mmproj 与 `--reasoning`，都带真实状态显示 |
| 局域网访问 | 一键开放，自动生成 `sk-` 密钥，支持 OpenAI 兼容调用 |
| 孤儿进程回收 | 插件重载后清理上一会话遗留的 llama-server |

## 安装

已用 `link:` 安装时，更新插件目录后彻底退出并重新打开 DSH。原有模型、端口和启动偏好会保留，无需重新下载权重。

### 一键安装（推荐）

```bash
git clone https://github.com/Ainxin-1/dsh-local-models.git
cd dsh-local-models
./install.sh
```

脚本只依赖 bash 3.2+ 与 node，在下面三个平台都跑得通：

| 平台 | 入口 | 说明 |
|---|---|---|
| Linux | `./install.sh` | 自动从 GitHub release 拉对应后端（vulkan / rocm / cuda / cpu）的 llama.cpp 构建 |
| macOS | `./install.sh` | 取 `macos-arm64` / `macos-x64` 构建，后端 metal |
| Windows | `bash install.sh`（Git Bash / MSYS2） | 取 `win-vulkan-x64` 等 zip，用 `unzip` 或 PowerShell `Expand-Archive` 解压 |

它会做完四件事：把 llama-server 落到 `$DSH_HOME/local-models/bin/`、把插件 `link:` 进 profile 的 `package.json` 并加进 `dsh.profile.bundles`、在 `cordis.patch.yml` 里写一段带标记的配置（重跑只替换自己那段，不动别人的内容）、可选下载一个能直接跑的 GGUF 并登记进模型清单。

常驻参数：

```bash
./install.sh --dry-run                 # 只打印将要做什么
./install.sh --backend cpu             # 没有可用加速器时
./install.sh --model qwen3-1.7b        # 顺带下载并登记一个模型（见下表）
./install.sh --model-repo OWNER/REPO --model-file FILE[,FILE2]   # 表里没有的模型
./install.sh --model-url URL           # 直接给 GGUF 地址
./install.sh --server-exe /path/to/llama-server   # 复用现成二进制，不下载
./install.sh --uninstall [--purge]     # 撤销（--purge 连模型与二进制一起删）
```

装完重启 DSH：加载器只在启动时读 profile。

### 下载模型（国内镜像优先）

`--model` 从内置表里挑，`./install.sh --list-models` 看全部（23 个，均为 Q4_K_M）：

```
qwen3-0.6b   0.4G   最快，适合验证链路
qwen3-4b     2.3G   推荐起步
qwen3-8b     4.7G   8GB 内存可跑
qwen3-14b    8.4G   需 16GB 内存
qwen3-30b-a3b 17.3G MoE 激活 3B
qwen2.5-coder-7b 4.4G 写代码
deepseek-r1-qwen-7b 4.4G 带推理
… 另有 qwen3-32b / qwen2.5-0.5b~7b / coder-14b / llama-3.2 / gemma-2~3 / phi-4-mini / mistral-7b
```

下载默认走国内镜像，`--mirror` 可选 `auto`（默认）、`hf-mirror`、`modelscope`、`huggingface`。`auto` 的尝试顺序是 `$HF_ENDPOINT` → `hf-mirror.com` → `modelscope.cn` → `huggingface.co`，前一个源失败自动换下一个。

- 断点续传：先写 `<文件名>.part`，下载完校验字节数再改名，中断后重跑会接着下（实测 41MB 残片续传到 491400032 字节成功）。
- 多片模型：`--model-file a-00001-of-00002.gguf,b-00002-of-00002.gguf`，只登记第一片。
- 表内模型带期望字节数，大小不符不会把半截文件登记成模型。

实测（本机千兆宽带，AMD 780M）：hf-mirror 396MB 约 18s（≈22MB/s），ModelScope 1.1GB 约 95s（≈12MB/s）。

### 手动安装

Windows x64 可直接在插件的「引擎」页下载安装。其他平台可以自己准备 `llama-server`（[llama.cpp releases](https://github.com/ggml-org/llama.cpp/releases)），或在 profile 里声明插件：

```json
{
  "dependencies": {
    "dsh-local-models": "link:/path/to/dsh-local-models"
  }
}
```

已启用的下载版优先。本机版按以下顺序查找：配置里的 `serverExe` → 环境变量 `LLAMA_SERVER` → `$DSH_HOME/local-models/bin/llama-server` → `PATH`。所以手动安装只需要写最小配置：

```yaml
- id: dsh-local-models
  config:
    portStart: 8200
    threads: 8
    attachProjector: true
    autoStart: false
```

> 三元量化（如 TQ1_0）等特殊量化需要对应的 fork，上游版可能不认。

### 非 NVIDIA 显卡

显存探测支持 `nvidia-smi`、`rocm-smi`（AMD APU / dGPU，实测 780M 报 6.3–7.1 GB 预算）、以及拿系统内存兜底的 CPU 路径。想强制某种后端：

```yaml
config:
  backend: vulkan        # auto | vulkan | rocm | cpu
  device: 'Vulkan0'      # 多卡时选设备
  gpuLayers: null        # null=全上，cpu 后端自动 0，也可手填层数
  vramOverrideMiB: 0     # 探测不准时手动指定预算
  extraArgs: []          # 原样追加给 llama-server
  hfToken: ''            # 私有/gated 仓库；留空则读 $HF_TOKEN / $HUGGING_FACE_HUB_TOKEN
```

## 市场：搜索 Hugging Face

在「本地模型 → 模型市场 → 更改目录」里选择文件夹，也可粘贴完整路径，点击「保存目录」。保存时会创建缺少的文件夹并检查写入权限。「恢复默认」后需要再次保存。目录设置保存在模型清单旁的 `download-settings.json`，与模型清单、服务日志和运行程序分开。

修改只影响新任务，不移动已有文件。当前会话中已开始的任务和「继续」操作仍使用原路径。跨重启续传旧的 `.part` 文件时，先选回原目录再下载相同文件。

面板的「市场」标签直接搜 Hugging Face 上的任意 GGUF 仓库，不依赖内置列表——上游仓库改名、换量化、下架，搜索都能找到当下的东西。

1. 打开「模型市场」默认按下载量列出 GGUF 仓库。输入模型或作者名，按回车或点「搜索」。清空搜索框会恢复当前排序下的全部模型列表。
2. 切换下载量、点赞数或最近更新时，自动使用搜索框里的关键词刷新结果。旧请求不会覆盖新结果。点开仓库看全部 .gguf 文件，返回时保留搜索结果。
3. 单个文件点「下载」：镜像优先（HF_ENDPOINT → hf-mirror → ModelScope → 官方），.part 断点续传，只有 206 才追加，防镜像忽略 Range 拼坏文件
4. 下载按「下载目录 / 作者 / 仓库 / 文件」保存。没有自定义时沿用模型清单目录下的 `downloads/`。存在 LFS SHA-256 时校验文件摘要，再检查 GGUF 文件头并登记主模型。分片模型需下载所有分片。

面板不内置模型清单。要一条命令装好模型，见上面的 install.sh --model。

## 用法

1. 侧边栏点「本地模型」
2. 点「添加模型」，选择 .gguf 文件或粘贴完整路径
3. 看预检卡片：显存够不够、推荐多少上下文、有没有配套的投影器
4. 确认添加
5. 点「启动模型」，等健康检查通过后显示「运行中」。加载时可取消
6. 打开模型菜单，选它，开始聊

模型运行时会监听 `http://127.0.0.1:8200/v1`，任何 OpenAI 兼容客户端都能接。

## 推荐参数是怎么算的

不是查表，是按你的显卡和文件实际声明的结构算出来的：

```
KV 字节/token = 有KV的层数 × KV头数 × (key维度 + value维度) × 每元素字节
```

关键细节：

- **有 KV 的层数不等于总层数**。混合架构（如 `full_attention_interval: 4`）只有 1/4 的层存 KV，按总层数算会高估 4 倍
- **head 维度取 `attention.key_length`**，不能用 `embedding_length / head_count`，后者在很多模型上不是整数
- **自动档**按权重、视觉投影器和 KV 缓存总量选择能放下的最高预设，遵守模型原生上限与 MTP 限制。NVIDIA 直接使用驱动报告的可用显存，其他后端沿用原有预留。
- **自动上限**由本次启动前的可用容量决定。旧版启动成功记录不再提高上限。仅凭共享显存用量产生的旧降档记录也会忽略。
- **启动检查**在 Windows 上通过 NVIDIA 驱动取得显存数据时，服务就绪后采样模型进程。若专用显存用量达到启动前可用量的 80%，同时共享显存至少为 1 GiB，会用本机合成短输入测速。目标是在 240 秒内处理窗口的 75%，最多按 28,800 token 估算。首次偏慢会复测，避免误判冷启动。无法取得有效测量时仍遵守容量上限。短测试无法保证后续长对话速度。
- **失败回退**在分配内存失败或两次测速均偏慢时，自动模式降档重试。相同配置下可用容量未增加时，跳过已知分配失败的档位，测速偏慢的档位跳过一小时。手动档位不自动降档。手动超出估算容量或实测过慢时，该本地模型的流式空闲超时放宽到 15 分钟。

遇到启动或对话问题时，可查看[使用指南](docs/DETAIL.md)。

## 已知限制

- **模型用量是估算值**。自动推荐会受后台占用影响。手动设置的 `vramOverrideMiB` 仅影响启动规划，整卡读数始终取自驱动。
- **一次只能跑一个模型**。切换前会提示，确认后停止旧模型，再启动新模型
- **推理等级影响很弱**。档位确实传到了模型，但多数模板只把它当一句软提示，模型未必遵守
- **关闭思考要重启**。`--reasoning` 是启动参数，改不了运行中的进程
- **不能续传任意来源**。`downloadFile` 按 HF 仓库/文件名拼镜像 URL，直链下载请走 `install.sh --model-url`

## 开发与验证

仓库已包含编译好的 `client.js`，运行时使用宿主的 React。修改 `ui/` 后需要重新构建。

```bash
npm install
npm run build
npm test
```

自动化测试使用临时目录、合成 GGUF 文件和本地测试进程，无需下载模型或连接真实 DSH 配置。建议使用 Node.js 22 或更新版本。

## 目录结构

```
index.js                   DSH 入口、HTTP 桥与操作队列
host/                      进程、预算、下载、清单存储、硬件探测与注册
ui/                        React 界面和样式源文件
client.js                  由 tools/build.mjs 生成的 DSH 客户端
test/                      Node.js 自动化测试
gguf.js                    GGUF 文件头解析（只读元数据，不碰张量）
install.sh                 跨平台一键安装（llama-server + 插件 + 配置 + 模型）
tools/bench.mjs            启动模型并测 prompt / 生成速度
tools/goal-loop.mjs        goal 模式最小闭环（生成 → 校验 → 回灌）
cordis.patch.yml           插件行与默认配置
docs/DETAIL.md             使用指南与常见问题
```

## 安全

- HTTP 桥只接受回环来源，要求自定义请求头 + JSON content-type，跨站请求会被 CORS 预检拦住
- 局域网访问默认关闭；开启时自动生成 `sk-` 密钥，由 llama-server 校验 `Authorization`
- 密钥完整值只在面板生成时显示一次，之后仅显示末四位。清单和 DSH 的本地提供商配置会保存密钥，请妥善保管。仅在可信网络中启用局域网访问。
- 面板仅向 Hugging Face 官方 HTTPS 站点发送访问令牌。公开镜像可以看到搜索关键词、仓库名和文件名。

## 许可证

MIT
