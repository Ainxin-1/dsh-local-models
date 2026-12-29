# DeepSeek Harness 本地模型插件

**简体中文** · [English](README.en.md)

[![npm](https://img.shields.io/npm/v/%40ainxin%2Fdsh-local-models?color=2563eb)](https://www.npmjs.com/package/@ainxin/dsh-local-models)
[![MIT](https://img.shields.io/github/license/Ainxin-1/dsh-local-models?color=188158)](https://github.com/Ainxin-1/dsh-local-models/blob/main/LICENSE)

在 DeepSeek Harness 里导入 **GGUF** 或 **Basalt** 模型，查看显存预算，选择引擎，直接在本机对话。已有文件可以原地添加，也可以从 Hugging Face 搜索适合本机的量化版本。

[安装](#安装) · [17 秒实录](#功能演示) · [开始对话](#启动与管理模型) · [Basalt 显卡匹配](#basalt) · [常见问题](#常见问题) · [发布记录](https://github.com/Ainxin-1/dsh-local-models/releases)

<picture>
  <source media="(max-width: 600px) and (prefers-color-scheme: dark)" srcset="assets/readme/library-mobile-dark.png">
  <source media="(max-width: 600px)" srcset="assets/readme/library-mobile-light.png">
  <source media="(prefers-color-scheme: dark)" srcset="assets/readme/library-zh-dark.png">
  <img src="assets/readme/library-zh-light.png" alt="DeepSeek Harness 的本地模型面板。Qwen3.5 9B 正通过 llama.cpp 在 RTX 4060 Laptop 上运行，模型卡片上有「开始对话」按钮。" width="100%">
</picture>

## 安装

在能运行 `dsh` 命令的终端里，为已有的 `web` 配置安装插件。使用其他配置时，把 `web` 换成实际名称。

```sh
dsh plugin --profile web add @ainxin/dsh-local-models@1.1.0
```

**彻底退出并重新打开 Harness**，在侧边栏选择「本地模型」。插件自带编译好的界面，模型权重和推理引擎需要另外准备。

<details>
<summary>从源码或发布包安装，以及升级已有版本</summary>

从源码安装需要 Bash、Node.js 和 pnpm 或 npm。Windows 可用 Git Bash 或 MSYS2。配置中已有 `link:` 依赖时请使用 pnpm。

```sh
git clone https://github.com/Ainxin-1/dsh-local-models.git
cd dsh-local-models
bash install.sh --dry-run
```

核对目标配置和路径后执行 `bash install.sh`。已有 llama.cpp 时可用 `bash install.sh --server-exe "/path/to/llama-server"`。使用 [Releases](https://github.com/Ainxin-1/dsh-local-models/releases) 中的 `.tgz` 时，解压到长期保留的位置，进入 `package/` 运行同样的脚本。安装后保留该目录并重启 Harness。

已通过 `link:` 安装的用户只需更新原目录并重启。示例锁定了 [v1.1.0](docs/RELEASE-1.1.0.md)。在 pnpm 的[最短发布时间](https://pnpm.io/settings/dependency-resolution#minimumreleaseage)内，省略版本可能装到上一版，显式指定新版本可能在当前配置中加入例外。想保留等待期时可等期满再安装。

[安装参数、平台和离线包说明](docs/REFERENCE.zh-CN.md#安装)

</details>

## 功能演示

从「已安装」启动 **Qwen3.5 9B**，在卡片上点「开始对话」，再问它“用一句话解释什么是本地推理”。视频保留了实际回复，缩短了加载和等待首字的时间。

<details>
<summary><strong>展开查看 17 秒实录</strong> · 启动模型 → 新会话 → 收到回复</summary>

![在 Harness 中启动 Qwen3.5 9B，确认新会话已选中该模型，然后提问并收到本机生成的回复](assets/readme/chat-zh.gif)

</details>

[直接打开 GIF](assets/readme/chat-zh.gif) · [下载 MP4](assets/readme/chat-zh.mp4?raw=1) · [查看静态步骤](#启动与管理模型)

录制环境为 Windows x64、RTX 4060 Laptop、Harness `0.3.0-rc.5` 和插件 `1.1.0`。推理使用 llama.cpp 和 Q4_K_M 量化的 GGUF 文件。实际速度和可用上下文取决于模型、硬件及其他程序的占用。

## 启动与管理模型

1. **准备引擎。** 打开工作区，进入「本地模型 → 引擎」。首次使用 GGUF 推荐 llama.cpp。Windows x64 可点「下载安装」。看到「本机版已就绪」就能直接使用。
2. **导入文件。** 点「添加模型」，选择文件或粘贴完整路径，点「打开」。核对文件大小、自动上下文和预计占用后，点「确认添加」。还没有文件时可从[模型市场](#模型市场与存储)下载。
3. **启动模型。** 在「已安装」选中模型，确认顶部的推理设备和卡片里的推理引擎。首次使用建议保持上下文为「自动」，然后点「启动模型」。
4. **开始对话。** 等待「运行中」出现，点「开始对话」。发送前核对输入框中的模型名。卡片只为目标会话选模型，保留普通草稿和全局默认值。

<details>
<summary>查看导入预检，区分文件大小和预计占用</summary>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/readme/import-dark.png">
  <img src="assets/readme/import-light.png" alt="添加模型时，5.29 GiB 的 Qwen3.5 9B GGUF 在自动 128K 上下文下预计占用 6.42 GiB。" width="100%">
</picture>

这次导入的文件为 **5.29 GiB**，自动选择 **128K** 窗口后预计占用 **6.42 GiB**。KV 缓存、视觉投影器等也会占用空间。顶部的内存和显存读数包含整机其他程序。

</details>

### 在输入框中选择模型

在已有会话里，打开输入框的模型菜单，找到「本地模型」，选择带「运行中」前缀的条目。当前选中的模型旁会出现勾选标记。

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/readme/menu-zh-dark.png">
  <img src="assets/readme/menu-zh-light.png" alt="在 Harness 的输入框展开模型菜单，可以看到「本地模型」分组以及已勾选的「运行中 · Qwen3.5 9B」。" width="802">
</picture>

> **Harness 版本提示**　插件 `1.1.0` 的卡片入口已在 `0.3.0-rc.5` 实测。在 `0.4.0-rc.1` 的默认工作区中，若点「开始对话」仍提示先打开工作区，请新建普通会话，按上图手动选模型。此路径已实测收到回复。手动选择可能同时更新 Harness 的默认模型。

## 模型市场与存储

在「模型市场」搜索模型名或作者，打开 GGUF 仓库。输入 `Q4_K` 可以缩小文件范围，再勾选「仅看适合本机的量化」。筛选会按单个设备的可用预算预留约 20% 给上下文和缓冲区，启动时仍需核对实际占用。

<details>
<summary>查看 Qwen3.5 9B 的三种 Q4 文件和下载选项</summary>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/readme/market-dark.png">
  <img src="assets/readme/market-light.png" alt="模型市场筛选出 Qwen3.5 9B 的 Q4_K_XL、Q4_K_M 和 Q4_K_S 文件，可查看各自大小并选择下载方式。" width="100%">
</picture>

</details>

| 你想做什么 | 选择 |
| --- | --- |
| 下载后自己选引擎和参数 | **下载并添加**。完成后在「已安装」手动启动。 |
| 下载后先做一次短测 | **下载、添加并验证**。设备空闲时，用已有引擎临时跑一次 2K 短对话，结束后停止服务。 |
| 复用已有文件夹 | **添加模型 → 扫描目录 → 原地添加**。模型文件保留在原位置。 |

更改下载目录只影响新任务。模型库的「移除模型」保留原文件。迁移或删除文件前，请先阅读[存储和续传说明](docs/REFERENCE.zh-CN.md#模型市场与存储)。

## 下载和更新推理引擎

插件一次管理一个运行中的模型。更换引擎前等当前回复完成。可用选项取决于模型格式、架构、设备和安装状态。

### Basalt

使用原生 `.basalt` 文件时，在「推理设备」中选择一张 NVIDIA 显卡并点「应用」。打开「引擎 → Basalt」，核对匹配结果后点「下载安装」。自动安装需要 Windows x64 和 580.65 或更高版本的 NVIDIA 驱动。插件按显卡报告的计算能力选择安装包，无法匹配时会显示原因并停用下载。

| 所选显卡 | 计算能力 | 自动匹配的版本 |
| --- | --- | --- |
| RTX 30 系列 | SM 8.6 | [Ampere](https://github.com/dunkman/Basalt-Ampere/releases) |
| RTX 40 系列 | SM 8.9 | [Ada](https://github.com/KurrynDev13/Basalt-Ada/releases) |
| RTX 50 系列 | SM 12.0 | [Blackwell](https://github.com/jesdga95/basalt/releases) |

<details>
<summary>查看八个推理引擎和 RTX 4060 Laptop 的匹配结果</summary>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/readme/engines-dark.png">
  <img src="assets/readme/engines-light.png" alt="引擎列表展开了 Basalt。插件依据 RTX 4060 Laptop 报告的 SM 8.9 选中 RTX 40 系列 Ada 安装包。" width="100%">
</picture>

图中展示的是下载前的显卡匹配。上方实录使用 llama.cpp。各架构独立保留安装和回退记录，原有 Basalt-Ada 设置可以继续使用。详见 [v1.1.0 验证范围](docs/RELEASE-1.1.0.md#验证范围)。

</details>

### Magnitude

安装后，在「已安装」中选择兼容的 GGUF 和 Magnitude，确认允许扫描文件所在目录。已有服务可从「引擎 → Magnitude → 使用已有服务」接入。[接入说明与限制](docs/REFERENCE.zh-CN.md#magnitude)

## 引擎对比与验证

停止模型，展开「引擎对比与验证」。首次建议选「快速验证」，用固定题目检查短对话。需要处理长文时再选「深度验证」，逐档检查长输入检索、追问和工具请求格式。

<details>
<summary>查看 llama.cpp 的 8K 快速验证结果</summary>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/readme/verify-dark.png">
  <img src="assets/readme/verify-light.png" alt="llama.cpp 的 8K 快速验证结果。短对话通过，显示首字时间、生成速度、显存与系统内存峰值。" width="643">
</picture>

本次选择 **8K** 窗口，实际输入 **528 tokens**。这组数据只反映该设备上的短对话。峰值包含其他程序的占用，满窗口表现需要另外测试。

</details>

[按需唤醒与能力检测](docs/REFERENCE.zh-CN.md#按需唤醒与能力检测) · [性能模式与跑分](docs/REFERENCE.zh-CN.md#性能模式与跑分) · [上下文与显存估算](docs/REFERENCE.zh-CN.md#推荐参数是怎么算的)

## 常见问题

| 现象 | 先检查什么 |
| --- | --- |
| 侧边栏没有「本地模型」 | 确认安装到了正在使用的配置，彻底退出并重新启动 Harness。 |
| 有显卡却选中了 CPU | 运行 `llama-server --list-devices`，Windows PowerShell 可在引擎目录运行 `.\llama-server.exe --list-devices`。确认列出显卡后，在「推理设备」中重新选择并点「应用」。 |
| 启动失败或长对话超限 | 查「服务日志」，确认引擎支持当前量化。改用自动窗口或较小的上下文，再发一条短消息。 |
| 「开始对话」提示打开工作区 | 先打开目标工作区的会话。若仍有提示，按[输入框选模型](#在输入框中选择模型)的步骤操作。 |

更多问题见[使用指南](docs/DETAIL.md)和[配置与功能参考](docs/REFERENCE.zh-CN.md)。

## 参与贡献

欢迎用中文或英文[报告问题](https://github.com/Ainxin-1/dsh-local-models/issues/new?template=01-bug.yml)或[提出建议](https://github.com/Ainxin-1/dsh-local-models/issues/new?template=02-feature.yml)。小修复、文档和翻译可以直接提交 PR。每个 PR 聚焦一件事，写清原因和验证结果。请阅读[贡献指南](CONTRIBUTING.md)和[社区约定](CODE_OF_CONDUCT.md)。

### 开发与验证

建议使用 Node.js 22 或更新版本。自动化测试在临时目录中运行，无需下载模型或连接现用配置。

```sh
npm install --no-package-lock
npm test
```

修改 `ui/` 后请运行 `npm run build`，并一并提交生成的 `client.js`。文档改动请预览中英文页面，检查链接和图片。[目录结构](docs/REFERENCE.zh-CN.md#目录结构)

## 安全

局域网访问默认关闭。仅在可信网络中开启，并妥善保管生成的密钥。模型市场和引擎下载会联网，第三方镜像可能看到搜索词、仓库名和文件名。公开截图和日志前请移除密钥、个人路径和对话内容。

发现疑似漏洞，请[通过 GitHub 私密报告](https://github.com/Ainxin-1/dsh-local-models/security/advisories/new)。详见[安全说明](SECURITY.md)。

## 许可证

[MIT](LICENSE)
