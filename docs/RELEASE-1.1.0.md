# DeepSeek Harness 本地模型插件 v1.1.0

[简体中文](#简体中文) · [English](#english)

## 简体中文

**Basalt 现在会根据所选显卡自动匹配版本。** 在「本地模型」中选择推理设备并点「应用」，然后打开「引擎 → Basalt」。展开后可核对显卡、计算能力、版本号和下载来源。确认安装后，通过「添加模型」导入已有的 `.basalt` 文件。

| 显卡系列 | [CUDA 计算能力](https://developer.nvidia.com/cuda/gpus) | 此次验证的 Windows x64 版本 |
| --- | --- | --- |
| RTX 30 系列 | SM 8.6 | [Ampere 0.11.0-ampere.4](https://github.com/dunkman/Basalt-Ampere/releases/tag/v0.11.0-ampere.4) |
| RTX 40 系列 | SM 8.9 | [Ada 0.11.0-ada.4](https://github.com/KurrynDev13/Basalt-Ada/releases/tag/v0.11.0-ada.4) |
| RTX 50 系列 | SM 12.0 | [Blackwell 0.11.0](https://github.com/jesdga95/basalt/releases/tag/v0.11.0) |

### 升级和切换显卡

- 已安装的 Basalt-Ada 会在匹配的显卡上继续使用。已添加的模型、窗口设置和手动接入的服务会保留。
- 每种架构分别保存当前版本和可回退版本。首次切换到另一种架构时，按提示安装对应版本即可。切回原架构时可直接复用已安装的引擎。
- 自动安装需要 Windows x64、可单独绑定的 NVIDIA CUDA 显卡和 580.65 或更高版本驱动。插件依据设备报告的计算能力选择安装包。无法匹配时会显示原因并停用下载。
- 安装、启动和引擎对比都使用当前选中的显卡。选择变化后，旧的安装或回退请求可能需要重新确认。

### 验证范围

三套 Windows x64 发布包均已核对文件大小与 SHA-256，并通过安装、命令行检查和各包自带的模拟服务对话测试。RTX 4060 Laptop 实机验证了硬件识别、切换到 CPU、切回显卡及重启后复用。多卡切换、设备顺序变化和跨架构回退使用模拟设备验证。此次 Basalt 验证未使用真实模型权重，也未在实体 RTX 30 或 50 系列上进行推理。

[安装说明](../README.md#安装) · [上一版说明](RELEASE-1.0.1.md) · [完整变更](https://github.com/Ainxin-1/dsh-local-models/compare/v1.0.1...v1.1.0)

## English

**Basalt now selects the build for your chosen GPU.** Select a device, click **Apply**, then open **Engines → Basalt** to review the GPU, compute capability, version and source. After installation, use **Add model** to import a native `.basalt` file.

The Windows x64 installer matches RTX 30, 40 and 50 series cards by their reported compute capability. See the [build table above](#简体中文) for the tested packages. Use one individually selectable NVIDIA CUDA GPU with driver 580.65 or later. When no build matches, the panel explains why the download is unavailable.

Existing Basalt-Ada installations, imported models, context settings and manually connected services remain available. Each architecture keeps its own active build and rollback version. Install a new build once per architecture and reuse it when you switch back. Launches and comparisons follow the selected device.

All three packages passed checksum, installation, command-line and mock-service chat checks. Hardware detection, switching to CPU and back, and reuse after restart were verified on an RTX 4060 Laptop. Multi-GPU selection and rollback tests used simulated devices. This Basalt validation did not include inference with real model weights or physical RTX 30 and 50 series GPUs.

[Installation](../README.en.md#install) · [Full changelog](https://github.com/Ainxin-1/dsh-local-models/compare/v1.0.1...v1.1.0)
