# DeepSeek Harness 本地模型插件

**简体中文** · [English](https://github.com/Ainxin-1/dsh-local-models/blob/main/README.en.md)

[![npm](https://img.shields.io/npm/v/%40ainxin%2Fdsh-local-models?color=2563eb)](https://www.npmjs.com/package/@ainxin/dsh-local-models)
[![MIT](https://img.shields.io/github/license/Ainxin-1/dsh-local-models?color=188158)](https://github.com/Ainxin-1/dsh-local-models/blob/main/LICENSE)

在 DeepSeek Harness 里管理和运行本地 GGUF 和 Basalt 模型。从模型卡片开始对话，新会话会选中该模型，普通新会话仍沿用你的默认设置。支持 llama-server、视觉输入、MTP、局域网访问和 Hugging Face 下载。

[安装](#安装) · [使用指南](docs/DETAIL.md) · [发布记录](https://github.com/Ainxin-1/dsh-local-models/releases) · [反馈问题或建议](https://github.com/Ainxin-1/dsh-local-models/issues/new/choose) · [参与贡献](#参与贡献)

**v1.1.0**　[Basalt 自动匹配 RTX 30、40、50 系列显卡](docs/RELEASE-1.1.0.md) · [接入 Magnitude](#magnitude) · [模型市场与存储](#模型市场与存储)

## 启动与管理模型

1. 打开「本地模型 → 引擎」。首次使用推荐 llama.cpp。看到「本机版已就绪」即可使用，需要下载其他版本时再展开该行。
2. 在「已安装」选择模型，在模型名下方选择「推理引擎」，点「启动模型」。可用引擎按文件类型、模型架构和安装状态筛选。运行中也能先选其他引擎，点「切换并启动」并确认后才会停止旧服务。正在生成回复时请等待结束。引擎页的「去使用」或「选择模型」也可以直接打开兼容模型并预选引擎。
3. 显示「运行中」后，点「开始对话」。插件会核对本机服务、模型标识和会话选择，再打开新会话。已有会话、未发送的草稿和全局默认模型保持原样。若需要在已有会话中使用它，可在输入框的模型菜单中手动选择。

本地文件可从「添加模型」导入 GGUF 或 .basalt，也可以从「模型市场」下载 GGUF。日常使用无需修改高级设置。切换后沿用该模型在目标引擎上保存的设置，第一次使用自动配置。自动档启动时遇到明确的显存不足会尝试更小的窗口，手动窗口保持原值。NInfer 首次使用需要确认生成文本副本。Magnitude 首次使用时需确认扫描模型目录。

如需调整参数，展开模型卡片的「高级设置」。使用 llama.cpp 或 tandem.cpp 时，选中已停止的模型，切换到「自动」或预设上下文档位时立即保存，无需启动模型。「自动」会在下次启动时重新估算可用容量。自定义上下文、KV 精度、思考、视觉和 MTP 需要点击「保存参数」。同一面板内切换模型会保留各自的草稿。

运行中的模型需要确认「保存并重启一次」才会应用参数。重启失败会恢复原设置，模型保持停止，可从「服务日志」排查。局域网开关单独生效。

对话输入框的「本地模型」分组显示短名称。运行中的模型带有「运行中」前缀，同名模型补充量化规格或序号。插件加载时会检查模型库与菜单，清理已不在库中且符合插件原生配置格式的旧条目，保留手动接入的外部服务和自定义配置。完整文件名可在侧边栏「本地模型 → 模型信息」中查看。

「开始对话」需要 Harness 提供工作区、会话和模型目录接口。新会话创建时就加入当前工作区，可以直接输入。首次发送前，点普通「新会话」可回到原来的普通草稿，再从同一模型卡片进入可继续本地草稿。发过消息后再点「开始对话」会新建会话。无法确认目标服务、工作区或会话模型时会停止打开并提示原因。

「设置 → 模型」的 API 提供商列表不显示插件注册的本地模型。对话菜单仍可选择这些模型。

顶部硬件区显示当前推理设备和系统内存。专用显存、共享内存、统一内存分别标注，已用量和总容量以 GiB 显示。切换模型只改变下方的参数和预测。内存读数来自操作系统，显存读数来自显卡驱动。未启动时可看到后台占用，加载和运行时包含模型以及其他程序。运行时约每 3 秒更新，停止后继续刷新。可用量单独取自驱动，驱动保留的部分可能使已用量与可用量之和小于总容量。共享内存不计入专用显存。

原生引擎冷启动会先发送固定短对话，收到完整可见的流式回复后才显示运行中。启动前和修改参数时，另列模型权重、视觉投影器与 KV 缓存的估算。自动档按启动前的可用容量选取最高可用档位，手动档保持原值。读取不到整卡计数时不以进程用量或预算替代。

## 引擎对比与验证

停止模型，在「已安装」的模型名称下展开「引擎对比与验证」。可以选全部可用引擎，也可以只验证一个。未参加的引擎会列出原因。验证不自动下载引擎或转换副本，不使用聊天记录，试跑服务不会加入对话菜单。

- **快速验证**在所选窗口测试相同的算术、代码和检索题。窗口大小是启动配置。短对话通过只能说明这些题目通过。
- **深度验证**从 2K 逐档测试到所选上限。每档都先通过快速验证，再检查长输入首中尾检索、连续追问和工具请求。工具只验证调用格式和参数，不执行。每次须由引擎报告实际输入量，达到窗口的 75% 以上且留出至少 96 个输出 token。只有全部通过才标为「长输入已验证」。这不能保证填满窗口时也能稳定工作。某档失败后该引擎停止升档，其他候选继续。
- 同一设备串行测试，使用已保存的手动设置和相同的输入、输出上限。首字和速度按流式用量与时间估算，峰值是整卡及整机采样，包含其他进程，未读到的指标显示未知。同档至少两项有效成绩才标注最快。取消会丢弃本轮试跑，保留原记录与设置。
- 「仅本次使用」启动测试过的配置，停止后恢复原菜单。「设为默认」只切换默认引擎，保留各自的手动窗口和参数。自动窗口优先参考当前配置的长输入验证结果，原有手动档不跟随变更。更换模型文件、设备、引擎版本或参数后，旧成绩不再用于新配置。
- 更新已安装的引擎时，可确认用兼容模型验证新版。若有同条件的旧版成绩，会显示生成速度变化。验证失败或速度下降时，可在「引擎」详情手动回退，原有自定义设置保留。

## 按需唤醒与能力检测

在「已安装」展开同名选项。按需唤醒默认关闭。仅在有 Harness 请求钩子的本机独占 llama.cpp 或 tandem.cpp 模型上启用。收到对应模型的请求后才加载。可选闲置时间和切换策略，仅回收由请求启动、当前没有 Harness 请求或任务的进程。手动启动、局域网共享、其他服务和 Magnitude 各自管理。外部客户端直连端口的请求不经过 Harness，有此用途时请手动启动并关闭自动管理。

模型启动后，点「检测运行中的模型」逐项检查文本、图片、思考字段、工具调用和 JSON 输出。仅在已加载视觉投影器时测试两张合成色块图。不会执行工具。结果仅代表该版本、该配置和本次样本，超时或格式不符也会显示未通过。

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

在 Windows x64 上打开「本地模型 → 引擎」，插件会检查八个引擎的版本，15 分钟内复用检查结果。点「检查更新」可立即刷新。点「下载安装」「下载并切换」或「更新」并确认后才下载。下载可取消，安装时会检查包大小、SHA-256 和命令行服务。除 Magnitude 使用官方命令更新外，其他引擎在独立目录完成自检后才启用，可点「回退」切换到上一版。安装失败时保留原版本。引擎版本记录独立于模型清单。

| 官方项目 | 插件当前支持的入口 |
| --- | --- |
| [llama.cpp（PrismML 版）](https://github.com/PrismML-Eng/llama.cpp/releases) | 通用 GGUF 和 Bonsai。自动选择 CUDA 13、CUDA 12 或 CPU 版，安装后在「已安装」中直接启动模型 |
| [tandem.cpp](https://github.com/ewhacc/tandem.cpp/releases) | NVIDIA CUDA 12 / 13，适配部分 MoE 模型。安装后在支持的模型中选择 tandem.cpp 并保存 |
| [Strata](https://github.com/Niko1221/Strata/releases) | 根据驱动选择 CUDA 12 / 13，读取官方清单匹配控制程序和计算引擎。支持部分 Qwen3.6 35B A3B、Ornith 1.5 35B GGUF |
| [PolyStrata](https://github.com/simplexai-labs/PolyStrata/releases) | CUDA 13，支持部分 Qwen3.6 35B、Ornith 35B、Gemma 4、Inkling 2 等 GGUF。服务代码按官方版本文件清单校验 |
| [Basalt](https://github.com/jesdga95/basalt) | 仅用于原生 `.basalt` 模型包。按所选显卡匹配 [RTX 30 系列 Ampere](https://github.com/dunkman/Basalt-Ampere/releases)、[RTX 40 系列 Ada](https://github.com/KurrynDev13/Basalt-Ada/releases) 或 [RTX 50 系列 Blackwell](https://github.com/jesdga95/basalt/releases) |
| [Betelgeuse](https://github.com/Betelgeuse-AI/Betelgeuse/releases) | 实验性，Windows x64 CUDA 12 / 13，支持部分 Qwen3.5、Qwen4 GGUF 纯文本。暂不支持 Bonsai、Inkling 和图片输入 |
| [NInfer](https://github.com/iamwavecut/ninfer-all/releases) | CUDA 13，适配 Bonsai 2 / 2.5 的 27B PTQ1_0 GGUF，需先转换为独立文本副本 |
| [Magnitude](https://docs.magnitude.dev/models) | Windows x64 命令行版。支持部分本地 GGUF，启动时评估设备和窗口。也可接入已有服务 |

**安装 Basalt** 时，先在「推理设备」中选一张 NVIDIA 显卡并点「应用」。打开「引擎」查看 Basalt 匹配到的系列，确认后安装，再通过「添加模型」导入 `.basalt` 文件。插件按[显卡计算能力](https://developer.nvidia.com/cuda/gpus)匹配，SM 8.6、8.9、12.0 分别对应上述三个版本。自动安装需要 Windows x64 和 580.65 或更高版本的 NVIDIA 驱动。无法确认匹配时会显示原因并停用下载。

切换架构后，首次使用需安装对应版本。各架构分别保留已安装版本和可回退版本，切回原显卡即可复用。原有的 Basalt-Ada 安装和模型设置会继续保留，无需重新导入。

选择 Betelgeuse 后直接启动本机推理服务。插件不安装监视器，也不打开网页。官方预编译版本针对 SM 8.6，已在 RTX 4060 Laptop 的 SM 8.9 上验证 Qwen3.5 9B NVFP4 短对话。每次启动时会检查实际张量类型，并为特定旧版 Qwen3.5 NVFP4 GGUF 创建临时单位倍率分片，关闭服务后清理，原始权重保持不变。Qwen4 的 BasinKV 和专家缓存需要匹配的模型与充足的硬件资源。通过短对话自检只表示服务可用，填满窗口时的性能需另行测试。

NInfer 自动档独立估算，优先使用不超过 32K 的窗口。更高档位可参考本引擎的长输入验证记录或手动设置。带草稿头的副本在 32K 及以下启用 MTP。为支持的 Bonsai 27B 选择 NInfer，首次启动时确认生成独立文本副本，完成后自动启动。下次启动直接复用。引擎及其独立转换环境安装时建议预留 8 GiB，转换器在 CPU 上运行，需要额外约 6 GiB 的磁盘空间。副本放在引擎目录旁的 ninfer-models 下，源文件大小或修改时间变化后需重新转换。转换工具和分词器版本固定，安装时从 GitHub、Hugging Face 获取，不下载模型权重。暂不支持 9B 和视觉投影器。

已有 NInfer 文本副本时，可在「引擎对比与验证」中与 llama.cpp 比较。32K 起使用更省显存的 RK2V4 缓存，超过 32K 时关闭 MTP。

安装前请看显卡和模型要求。Bonsai 的原 GGUF 仍可直接用 llama.cpp。每个模型独立记住选择。Strata、PolyStrata、Basalt、Betelgeuse 和 NInfer 的窗口单独保存，默认根据引擎及模型窗口选择。量化、显存、内存和分片情况仍可能影响启动。插件自动选择本机回环端口，通过模型标识和一条固定短对话自检后接入 Harness。启动后可以测速和停止，停止后恢复原有模型菜单。这五种引擎当前仅接入文本服务，不打开第三方网页或桌面窗口。

新版本默认安装在模型下载目录下的 `.dsh-engines`，也可配置绝对路径 `engineDir`。切换目录只影响后续安装。Strata 自带 Python，PolyStrata、Basalt 和 NInfer 使用独立 Python 环境，通过 [uv](https://github.com/astral-sh/uv/releases) 和 PyPI 准备服务依赖，优先复用已有 CUDA 13 DLL。安装包显示的大小不含附加依赖和临时解压空间。安装不下载模型。

### 本机版与高级接入

首次使用可在「引擎」页点 llama.cpp 旁的「下载安装」，插件自动下载匹配的 CUDA 依赖、校验并启用。已配置的本机版会保留，点「下载并切换」后可随时「切回本机版」。更新与切换前请停止运行中的模型，修改后重新启动模型即可。高级用户仍可通过 serverExe、tandemExe 或对应的环境变量指定本机版。

### Magnitude

在「引擎」找到 Magnitude，点「下载安装」。插件核对官方清单、SHA-256 和 Windows 发布者签名，按[官方命令行版](https://docs.magnitude.dev/installation/cli-only)的要求安装到当前用户目录。启动器放在本地应用数据下的 Programs/Magnitude CLI。无需桌面版或修改 PATH。首次启动会联网准备推理组件，需要额外空间和时间。版本信息与后续更新由官方服务提供，首次安装的 GitHub 包支持镜像回退。

在「已安装」选择兼容的 GGUF 和 Magnitude，确认扫描文件所在目录后启动。Magnitude 会记住扫描位置，原文件留在原处。自动档按引擎实际返回的窗口登记，只有真实对话自检通过才显示运行中。「高级设置」可指定该引擎接受的窗口。0.3.47 无法识别 Bonsai 的 142、143 型张量。Magnitude 自行评估设备，不参与固定窗口的七引擎跑分。

已有独立服务时，展开「Magnitude → 使用已有服务」检测并接入。默认地址为 http://127.0.0.1:10100/inference/v1，可测速和断开。断开不会关闭外部程序。

已有其他 OpenAI 兼容服务时，也可在此切换服务类型。先在外部程序加载模型，确认支持 `/v1/models` 和流式 `/v1/chat/completions`，再填写端口、选择模型，按服务实际设置填写上下文。插件仅连接 `127.0.0.1`，暂不传递 API 密钥。请仅使用绑定本机回环地址的服务，保留对外服务的认证。断开连接不会停止外部程序。

## 本地对话的上下文

新下载和手动导入的模型都按实际启动窗口调整压缩预留。自动档回退、修改参数或重启后会重新计算。只匹配本插件登记的提供商和模型 ID，云端沿用原有设置。

- 压缩预留取窗口的 1/8，最多 65,536 token。单次回复上限取窗口的 1/4，最多 8,192 token。摘要输出不超过预留量和 8,192 token。64K 窗口下，预留和回复上限各为 8,192 token。
- 在「故障诊断与工具」按任务选择优先工具或填写实际工具名。预设仅供填入，不新增权限。默认优先保留内置工具，先移除声明较长的 MCP 工具。过大的声明仍可能被精简。超过 64K 的窗口沿用 64K 的工具和技能目录预算，增加的空间留给对话。切回云端会恢复完整工具清单和目录。
- 插件不截断用户输入，也不改写历史记录。系统提示、已有对话、工具结果和附件仍占用窗口。窗口很小或单条输入过大时仍可能超限。旧会话已包含完整目录时，开新会话可减少这部分占用。

## 它做什么

| 能力 | 说明 |
|---|---|
| 内置文件浏览器 | 任意盘符、任意目录选 `.gguf` 或 `.basalt`，不依赖系统对话框 |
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

### 通过 Harness 命令行安装

已有 `web` 配置时，可直接安装 [npm 包](https://www.npmjs.com/package/@ainxin/dsh-local-models)。其他配置请把 `web` 换成实际名称。安装后重启 Harness，再从「本地模型」里选择引擎和模型。

```sh
dsh plugin --profile web add @ainxin/dsh-local-models@1.1.0
```

示例指定了 v1.1.0。新版本发布后，pnpm 的[最短发布时间](https://pnpm.io/settings/dependency-resolution#minimumreleaseage)可能让无版本的安装命令选中上一版。指定新版本也可能让 pnpm 在当前配置中记录该版本的例外。如需遵守等待期，请等期满再安装。

### 从离线包安装

使用离线插件包时，把 `.tgz` 解压到长期保留的目录，进入其中的 `package/` 后执行 `bash install.sh --dry-run`，核对目标后执行 `bash install.sh`。已有本机版可追加 `--server-exe "本机引擎的完整路径"`。需要已创建的 Harness profile。安装脚本优先用 pnpm，只有 npm 时写入 `file:`。已有 `link:` 依赖的 profile 需使用 pnpm。插件包包含编译好的界面，不含模型、推理引擎或外部服务。首次安装依赖或下载引擎可能需要联网。

### 从源码安装

```bash
git clone https://github.com/Ainxin-1/dsh-local-models.git
cd dsh-local-models
./install.sh
```

脚本需 Bash、Node.js 及安装工具。下表列出脚本的目标平台。本版实机验收为 Windows x64，其他平台需另行验证。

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

### 推理设备与多显卡

硬件栏默认推荐当前引擎可用且剩余容量较大的单张卡，也可选 CPU。展开列表，选好后点「应用」。手动选择保存在本机模型清单，适用于插件管理的所有模型。切换设备会重新估算启动参数，保留各模型的引擎选择、手动参数和跑分记录。原设备的跑分不会用于另一张卡。运行、加载、跑分或引擎任务期间请先等任务结束或停止模型。推荐随空闲容量变化，当前会话不会因此自动换卡。设备丢失后请重新选择。

- NVIDIA 按 UUID 绑定单个子进程，驱动版本、计算能力和显存来自同一张卡。设备编号变化不影响已保存的 UUID。
- GPU 后端通过本机引擎的 `--list-devices` 核对。仅被系统识别的适配器可能没有可用后端。其他后端按设备标识或唯一名称匹配，同名且无法区分时可使用高级配置指定引擎设备名。
- AMD 的 `rocm-smi` 按卡读取 VRAM 和 GTT。共享和统一内存预算受系统可用内存限制。CPU 使用可用系统内存的 85%，GPU 层数为 0。未读到的计数显示未知。
- 设备选择只绑定一张卡，不合并多卡显存。已有 `backend`、`device`、指定设备或切分的 `extraArgs` 优先。自定义配置锁定选择时，可在插件配置里修改。无法确定自定义设备可用容量时，可手动设置预算。

```yaml
config:
  backend: vulkan        # auto | cuda | vulkan | rocm | metal | sycl | cpu
  device: 'Vulkan0'      # 多卡时选设备
  gpuLayers: null        # null=全上，cpu 后端自动 0，也可手填层数
  vramOverrideMiB: 0     # 探测不准时手动指定预算
  extraArgs: []          # 原样追加给 llama-server
  hfToken: ''            # 私有/gated 仓库；留空则读 $HF_TOKEN / $HUGGING_FACE_HUB_TOKEN
```

## 模型市场与存储

空库可以直接选择文件、扫描本机模型或进入模型市场。「添加模型 → 扫描目录」仅扫描指定目录及其下五层，最多检查一万项、列出 256 个候选，跳过链接、隐藏目录和后续分片。可展开文件路径和前 100 条跳过原因。可选 SHA-256 查重，仅对同体积单文件完整读取。点击「原地添加」后，选「去启动」打开该模型的详情，或选「继续添加」留在扫描结果中。

「已安装 → 文件与服务 → 迁移或删除文件」仅用于已停止的单文件模型。确认清单后复制、校验并更新路径。删除会先移到同级 `.dsh-trash`，仍占空间，需要恢复时按确认清单改回原文件名并重新导入。单纯「移除模型」不动原文件。投影器、转换副本及分片需手动整组管理。

「模型市场」和「引擎」共用下载队列。可暂停、继续、取消或限速。只控制插件传输的字节，外部 Python 安装器、解压及本机验证独立运行。暂停不会无限延长上游连接或安装超时。按已知大小检查空间，不预占磁盘。哈希固定的引擎包和有 SHA-256 的模型支持校验续传，其他文件重新下载。重启后可在列表手动继续未完成的模型任务。分片部署会按 SHA-256 核对已有分片，遇到同名且无法验证的文件会停止。引擎任务需重新选择。

### 搜索 Hugging Face

在「本地模型 → 模型市场 → 更改目录」里选择文件夹，也可粘贴完整路径，点击「保存目录」。保存时会创建缺少的文件夹并检查写入权限。「恢复默认」后需要再次保存。目录设置保存在模型清单旁的 `download-settings.json`，与模型清单、服务日志和运行程序分开。

修改只影响新任务，不移动已有文件。当前会话中已开始的任务和「继续」操作仍使用原路径。如果没有旧任务记录，先选回原目录并选择相同文件，才能接续旧的 `.part`。

面板的「市场」标签直接搜 Hugging Face 上的任意 GGUF 仓库，不依赖内置列表——上游仓库改名、换量化、下架，搜索都能找到当下的东西。

1. 打开「模型市场」默认按下载量列出 GGUF 仓库。输入模型或作者名，按回车或点「搜索」。清空搜索框会恢复当前排序下的全部模型列表。
2. 切换下载量、点赞数或最近更新时，自动使用搜索框里的关键词刷新结果。旧请求不会覆盖新结果。点开仓库看全部 .gguf 文件，返回时保留搜索结果。
3. 用途和量化来自名称初筛。适合本机按单设备可用预算的 80% 估算，优先推荐 Q4 或 Q5。点击「下载并添加」后需手动启动。「下载、添加并验证」会在设备空闲时临时启动已有引擎，测试 2K 短对话后停止，通过后才设为该模型的默认引擎。缺依赖时先到「引擎」确认安装。设备忙或验证失败时文件保留，可稍后重新验证。下载依次尝试 HF_ENDPOINT、hf-mirror、ModelScope、官方源。
4. 下载按「下载目录 / 作者 / 仓库 / 文件」保存。没有自定义时沿用模型清单目录下的 `downloads/`。存在 LFS SHA-256 时校验文件摘要，再检查 GGUF 文件头并登记主模型。分片模型需下载所有分片。

「下载文件」仅保存文件。以 [PrismML 的 Bonsai 2 9B 文件清单](https://huggingface.co/prism-ml/Ternary-Bonsai-2-9B-gguf#files)为例，DFlash2 Q8_0 是辅助草稿模型，PQ2_0 MTP 则含有主模型。视觉投影器放在主模型同目录，匹配不明确时可以在导入预览或高级设置中手动选择。

面板不内置模型清单。要一条命令装好模型，见上面的 install.sh --model。

## 用法

1. 侧边栏点「本地模型」
2. 点「添加模型」，选择 .gguf 文件或粘贴完整路径
3. 看预检卡片：显存够不够、推荐多少上下文、有没有配套的投影器
4. 确认添加
5. 点「启动模型」，等健康检查通过后显示「运行中」。加载时可取消
6. 点「开始对话」，核对输入框显示的本地模型名称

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

## 参与贡献

欢迎用中文或英文提交 [Bug 报告](https://github.com/Ainxin-1/dsh-local-models/issues/new?template=01-bug.yml)和[功能建议](https://github.com/Ainxin-1/dsh-local-models/issues/new?template=02-feature.yml)。小修复、文档和翻译可以直接提 PR，无需先开 Issue。

一个 PR 聚焦一件事，写清改动原因和验证结果即可。详见[贡献指南](https://github.com/Ainxin-1/dsh-local-models/blob/main/CONTRIBUTING.md)和[社区约定](https://github.com/Ainxin-1/dsh-local-models/blob/main/CODE_OF_CONDUCT.md)。

## 开发与验证

仓库已包含编译好的 `client.js`，运行时使用宿主的 React。修改 `ui/` 后请重新构建，并一并提交生成的 `client.js`。

```bash
npm install --no-package-lock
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

发现疑似漏洞，请[通过 GitHub 私密报告](https://github.com/Ainxin-1/dsh-local-models/security/advisories/new)。提交前请阅读[安全说明](https://github.com/Ainxin-1/dsh-local-models/blob/main/SECURITY.md)，公开反馈中请勿附上密钥或完整配置。

- HTTP 桥只接受回环来源，要求自定义请求头 + JSON content-type，跨站请求会被 CORS 预检拦住
- 局域网访问默认关闭；开启时自动生成 `sk-` 密钥，由 llama-server 校验 `Authorization`
- 密钥完整值只在面板生成时显示一次，之后仅显示末四位。清单和 DSH 的本地提供商配置会保存密钥，请妥善保管。仅在可信网络中启用局域网访问。
- 面板仅向 Hugging Face 官方 HTTPS 站点发送访问令牌。公开镜像可以看到搜索关键词、仓库名和文件名。

## 许可证

[MIT](https://github.com/Ainxin-1/dsh-local-models/blob/main/LICENSE)
