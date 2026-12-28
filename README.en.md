# Local models for DeepSeek Harness

[简体中文](README.md) · **English**

[![npm](https://img.shields.io/npm/v/%40ainxin%2Fdsh-local-models?color=2563eb)](https://www.npmjs.com/package/@ainxin/dsh-local-models)
[![MIT](https://img.shields.io/github/license/Ainxin-1/dsh-local-models?color=188158)](https://github.com/Ainxin-1/dsh-local-models/blob/main/LICENSE)

Manage and run local GGUF and Basalt models in DeepSeek Harness. Start a chat from a model card to use that model in a new session while keeping your usual default for other chats.

[Install](#install) · [Start a chat](#start-a-chat) · [Releases](https://github.com/Ainxin-1/dsh-local-models/releases) · [Report a problem](https://github.com/Ainxin-1/dsh-local-models/issues/new/choose) · [Contribute](#contribute)

**v1.1.0** · [Automatic Basalt builds for RTX 30, 40 and 50 series GPUs](docs/RELEASE-1.1.0.md#english)

## Install

Choose one installation method. The plugin includes a prebuilt UI. You supply the model weights and a compatible inference engine.

### With the Harness CLI

For an existing `web` profile, install the [npm package](https://www.npmjs.com/package/@ainxin/dsh-local-models) and restart Harness. Replace `web` if your profile has a different name.

```sh
dsh plugin --profile web add @ainxin/dsh-local-models@1.1.0
```

This example requests v1.1.0. During pnpm’s [minimum release age](https://pnpm.io/settings/dependency-resolution#minimumreleaseage) window, omitting the version may select an older release. Requesting a new version explicitly can add a version-specific exception to the profile. To keep the waiting period intact, install after it expires.

If you already use a linked checkout, update that directory and restart Harness. Keep your existing model files and engine settings.

### From source or a release archive

The installer needs Bash, Node.js, an existing Harness profile and pnpm or npm. Use pnpm if your profile already contains `link:` dependencies. On Windows, use Git Bash or MSYS2.

```sh
git clone https://github.com/Ainxin-1/dsh-local-models.git
cd dsh-local-models
bash install.sh --dry-run
```

Review the target profile and paths. To proceed, run `bash install.sh` and restart Harness. The installer registers the plugin in the selected profile and can download llama.cpp. To reuse your own server, run `bash install.sh --server-exe "/path/to/llama-server"` instead. Keep the installation directory in place.

If you downloaded a `.tgz` from [Releases](https://github.com/Ainxin-1/dsh-local-models/releases), extract it to a permanent location and run the same installer commands inside `package/`.

## Start a chat

The Chinese labels below match the controls in the plugin.

1. Open **Local models (本地模型) → Engines (引擎)**. On Windows x64, you can install an engine here. For a local llama.cpp installation, make `llama-server` available on `PATH` or set `LLAMA_SERVER` to its executable path before starting Harness.
2. Choose **Add model (添加模型)** to import a GGUF file, or use **Model market (模型市场)** to download one. The preview shows model metadata and an estimate of memory use.
3. Under **Installed (已安装)**, choose a compatible engine, keep the context window on **Auto (自动)** for the first run and click **Start model (启动模型)**.
4. Once the model is **Running (运行中)**, click **Start chat (开始对话)**. Check the model name in the chat composer. To use it in an existing chat, choose it from the model menu.

The plugin manages one running model at a time. Wait for the current response to finish before switching engines. You can compare engines on the model card. A short successful test does not guarantee that the largest context window will fit.

### Use a Basalt model

On Windows x64, select one NVIDIA GPU under **Inference device (推理设备)** and click **Apply (应用)**. Open **Engines (引擎)** and check the series shown beside **Basalt** before confirming the download. Then import a native `.basalt` file with **Add model (添加模型)**. Automatic installation requires NVIDIA driver 580.65 or later.

| GPU series | [Compute capability](https://developer.nvidia.com/cuda/gpus) | Windows x64 build |
| --- | --- | --- |
| RTX 30 | 8.6 | [Ampere](https://github.com/dunkman/Basalt-Ampere/releases) |
| RTX 40 | 8.9 | [Ada](https://github.com/KurrynDev13/Basalt-Ada/releases) |
| RTX 50 | 12.0 | [Blackwell](https://github.com/jesdga95/basalt/releases) |

The plugin uses the selected GPU’s compute capability. If it cannot identify a compatible build, it explains why the download is unavailable. Each architecture has its own installed version and rollback history. You can switch back to an installed build without downloading it again. Existing Basalt-Ada installations and model settings remain usable.

## Troubleshooting

| Symptom | What to check |
| --- | --- |
| The panel is missing | Check the profile you installed into, then fully quit and restart Harness. |
| The server cannot start | Check that the engine supports the model’s quantization. Look at the service log, reduce the context window or leave it on Auto. |
| The model is missing from chat | Check the running state and the chat composer’s model menu. The plugin manages local entries separately from the API provider settings. |
| The hardware estimate differs from actual use | Other processes, the context window, vision components and the engine all affect available memory. |

Basalt hardware detection was verified on Windows x64 with an RTX 4060 Laptop. The multi-GPU checks used simulated devices. See the [v1.1.0 release notes](docs/RELEASE-1.1.0.md#english) and the [detailed guide in Chinese](docs/DETAIL.md).

## Contribute

[Report a bug](https://github.com/Ainxin-1/dsh-local-models/issues/new?template=01-bug.yml) or [suggest a feature](https://github.com/Ainxin-1/dsh-local-models/issues/new?template=02-feature.yml) in English or Chinese. Small fixes, documentation and translations can go straight to a pull request. Keep each PR focused and describe what you checked.

For development we recommend Node.js 22 or later. The tests use synthetic data in temporary directories. You can run them without downloading models or changing your Harness profile.

```sh
npm install --no-package-lock
npm test
```

After editing `ui/`, run `npm run build` and include the regenerated `client.js`. See the [contribution guide](CONTRIBUTING.md#english) and [code of conduct](CODE_OF_CONDUCT.md#english).

## Security

LAN access is off by default. Enable it only on a trusted network and protect the generated key. Remove tokens, profile paths and private messages from screenshots and logs.

[Report a vulnerability privately](https://github.com/Ainxin-1/dsh-local-models/security/advisories/new) or read the [security policy](SECURITY.md#english).

## License

[MIT](LICENSE)
