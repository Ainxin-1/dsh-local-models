# Local models for DeepSeek Harness

[简体中文](README.md) · **English**

[![npm](https://img.shields.io/npm/v/%40ainxin%2Fdsh-local-models?color=2563eb)](https://www.npmjs.com/package/@ainxin/dsh-local-models)
[![MIT](https://img.shields.io/github/license/Ainxin-1/dsh-local-models?color=188158)](https://github.com/Ainxin-1/dsh-local-models/blob/main/LICENSE)

Run **GGUF** and **Basalt** models inside DeepSeek Harness. Import a file in place or find a quantized model on Hugging Face, check the memory estimate, then start a chat on your own hardware.

[Install](#install) · [18-second demo](#demo) · [Start a chat](#start-a-chat) · [Basalt GPU matching](#use-a-basalt-model) · [Troubleshooting](#troubleshooting) · [Releases](https://github.com/Ainxin-1/dsh-local-models/releases)

<picture>
  <source media="(max-width: 600px) and (prefers-color-scheme: dark)" srcset="assets/readme/library-mobile-dark.png">
  <source media="(max-width: 600px)" srcset="assets/readme/library-mobile-light.png">
  <source media="(prefers-color-scheme: dark)" srcset="assets/readme/library-en-dark.png">
  <img src="assets/readme/library-en-light.png" alt="DeepSeek Harness with Qwen3.5 9B running on an RTX 4060 Laptop. The model card shows llama.cpp and the Start chat button." width="100%">
</picture>

## Install

Run this command in a terminal where the Harness CLI (`dsh`) is available. Replace `web` with the name of your existing profile if it differs.

```sh
dsh plugin --profile web add @ainxin/dsh-local-models@1.1.0
```

**Quit and restart Harness**, then open **本地模型** (Local models) in the sidebar. The plugin includes a prebuilt UI. You supply the model weights and a compatible inference engine.

<details>
<summary>Install from source or a release archive, or upgrade a linked checkout</summary>

The installer requires Bash, Node.js and pnpm or npm. Use pnpm for profiles with `link:` dependencies. On Windows, run the commands in Git Bash or MSYS2.

```sh
git clone https://github.com/Ainxin-1/dsh-local-models.git
cd dsh-local-models
bash install.sh --dry-run
```

Review the target profile and paths, then run `bash install.sh`. To reuse an existing llama.cpp installation, run `bash install.sh --server-exe "/path/to/llama-server"`. For a `.tgz` from [Releases](https://github.com/Ainxin-1/dsh-local-models/releases), extract it to a permanent location and run the installer from `package/`. Keep the directory in place and restart Harness.

If you use a linked checkout, update that directory and restart Harness. The CLI example pins [v1.1.0](docs/RELEASE-1.1.0.md#english). During pnpm’s [minimum release age](https://pnpm.io/settings/dependency-resolution#minimumreleaseage) window, omitting the version may install an older version. Pinning a recent version may add an exception to the profile. To keep the waiting period intact, install after it expires.

</details>

## Demo

Watch **Qwen3.5 9B** start and answer “What is local inference?” in a new session. The recording shows the model’s actual response. Loading time and the wait for the first token have been shortened.

<details>
<summary><strong>Watch the 18-second recording</strong> · Start the model → Open a chat → Read the reply</summary>

![Qwen3.5 9B starts in Harness. A new chat opens with that model selected and it answers a question about local inference.](assets/readme/chat-en.gif)

</details>

[Open GIF](assets/readme/chat-en.gif) · [Download MP4](assets/readme/chat-en.mp4?raw=1) · [Follow the steps with still images](#start-a-chat)

Recorded on Windows x64 with an RTX 4060 Laptop, Harness `0.3.0-rc.5` and plugin `1.1.0`. The model is a Q4_K_M GGUF running on llama.cpp. Performance and context capacity depend on the model, hardware and other processes.

## Start a chat

The plugin controls are in Chinese even when Harness is set to English. The labels below match the screenshots.

1. **Prepare the engine.** Open a workspace, then go to **本地模型 → 引擎** (Local models → Engines). Start with llama.cpp for GGUF. On Windows x64, click **下载安装** (Download and install). If you see **本机版已就绪**, your local installation is ready.
2. **Add a file.** Click **添加模型** (Add model). Select a file or paste its full path and click **打开** (Open). Review the memory estimate and context window, then click **确认添加** (Confirm). To find a model, try the [model market](#find-a-model).
3. **Start the model.** In **已安装** (Installed), select the model. Check the device at the top and the engine on the card. Leave the context window on **自动** (Auto) for the first run. Click **启动模型** (Start model).
4. **Open a chat.** When **运行中** (Running) appears, click **开始对话** (Start chat). Check the model name in the composer before sending. The card selects the model for that session and preserves your regular draft and global default.

<details>
<summary>See why the memory estimate is larger than the file</summary>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/readme/import-dark.png">
  <img src="assets/readme/import-light.png" alt="Import preview for a 5.29 GiB Qwen3.5 9B GGUF. Auto selects a 128K context window with an estimated footprint of 6.42 GiB." width="100%">
</picture>

In this run, a **5.29 GiB** file had an estimated footprint of **6.42 GiB** at **128K** context. The KV cache and optional vision components also use memory. The meters at the top include other processes.

</details>

### Choose a model in the composer

In an existing chat, open the model menu, find **本地模型** (Local models) and select the entry marked **运行中** (Running). A check mark identifies the current model.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/readme/menu-en-dark.png">
  <img src="assets/readme/menu-en-light.png" alt="The model menu in the English Harness composer shows a check mark beside the running Qwen3.5 9B model." width="802">
</picture>

> **Harness compatibility** — The card shortcut was tested with plugin `1.1.0` on Harness `0.3.0-rc.5`. In the default workspace on `0.4.0-rc.1`, the shortcut can ask you to open a workspace even when one is open. Start a regular session and choose the model as shown above. We verified that this path returned a reply. Manual selection may also change your Harness default.

## Find a model

Open **模型市场** (Model market), search by name or author and pick a GGUF repository. Type `Q4_K` to narrow the list. Select **仅看适合本机的量化** (Only show variants that fit) to reserve about 20% of one device’s available budget for context and buffers. Check the estimate again before starting.

<details>
<summary>Compare three Q4 files for Qwen3.5 9B</summary>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/readme/market-dark.png">
  <img src="assets/readme/market-light.png" alt="The model market filters Qwen3.5 9B files by Q4_K and available memory, showing Q4_K_XL, Q4_K_M and Q4_K_S with file sizes and download options." width="100%">
</picture>

</details>

| Goal | Action |
| --- | --- |
| Pick an engine and settings after download | **下载并添加** (Download and add), then start the model manually from Installed. |
| Run a short check after download | **下载、添加并验证** (Download, add and verify). With the device idle, an installed engine runs a short test at 2K context and stops. |
| Import a folder of existing models | **添加模型 → 扫描目录 → 原地添加** (Add model → Scan directory → Add in place). The original files stay where they are. |

Changing the download folder affects new tasks. **移除模型** (Remove model) removes the library entry and keeps the original file.

## Choose an engine

The plugin manages one running model at a time. Wait for the reply to finish before switching engines. The options on each card depend on the file format, architecture, hardware and installed engines.

### Use a Basalt model

For native `.basalt` files, choose one NVIDIA GPU under **推理设备** (Inference device) and click **应用** (Apply). Open **引擎 → Basalt** (Engines → Basalt), confirm the match and click **下载安装** (Download and install). Automatic installation requires Windows x64 and NVIDIA driver 580.65 or later. The plugin uses the GPU’s reported compute capability. If no build matches, the panel explains why the download is unavailable.

| Selected GPU | Compute capability | Matched build |
| --- | --- | --- |
| RTX 30 series | SM 8.6 | [Ampere](https://github.com/dunkman/Basalt-Ampere/releases) |
| RTX 40 series | SM 8.9 | [Ada](https://github.com/KurrynDev13/Basalt-Ada/releases) |
| RTX 50 series | SM 12.0 | [Blackwell](https://github.com/jesdga95/basalt/releases) |

<details>
<summary>See all eight engines and the build matched to an RTX 4060 Laptop</summary>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/readme/engines-dark.png">
  <img src="assets/readme/engines-light.png" alt="The expanded Basalt row shows the Ada build selected for an RTX 4060 Laptop reporting SM 8.9." width="100%">
</picture>

This shows the match before download. The chat demo uses llama.cpp. Each architecture has its own install and rollback history. Existing Basalt-Ada installations and model settings remain usable. See the [v1.1.0 test scope](docs/RELEASE-1.1.0.md#english).

</details>

### Use Magnitude

Select a compatible GGUF and Magnitude in **已安装** (Installed). Confirm the directory scan on first use. To connect a running server, expand **使用已有服务** (Use existing service) under Magnitude.

## Test an engine

Stop the model and open **引擎对比与验证** (Compare and verify engines). Choose **快速验证** (Quick check) for a short test on fixed prompts. For long documents, **深度验证** (Deep check) tests retrieval, follow-up questions and tool request formatting at increasing context sizes.

<details>
<summary>Read the results of an 8K quick check with llama.cpp</summary>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/readme/verify-dark.png">
  <img src="assets/readme/verify-light.png" alt="A successful short llama.cpp test at 8K context with time to first token, throughput and peak memory readings." width="643">
</picture>

The test used **528 input tokens** in an **8K** window. It measured short prompts on one device. Peak usage includes other processes. Test longer inputs separately before relying on the full window.

</details>

## Troubleshooting

| Symptom | What to check |
| --- | --- |
| The sidebar entry is missing | Check the profile you installed into, then quit and restart Harness. |
| The panel selects CPU even though a GPU is available | Run `llama-server --list-devices` or, in Windows PowerShell, `.\llama-server.exe --list-devices` from the engine directory. Once it lists the GPU, select it under **推理设备** and click **应用**. |
| The engine does not start | Check the service log and quantization support. For an existing llama.cpp installation, put `llama-server` on `PATH` or set `LLAMA_SERVER` to the executable path before starting Harness. |
| Long prompts fail | Try Auto or a smaller context window. Check the memory used by other processes, tool descriptions, attachments and chat history. |
| Start chat asks for a workspace | Open a session in the target workspace. If the prompt persists, [select the model in the composer](#choose-a-model-in-the-composer). |

See the [usage guide](docs/DETAIL.md) and [advanced reference](docs/REFERENCE.zh-CN.md) for more detail in Chinese.

## Contribute

[Report a bug](https://github.com/Ainxin-1/dsh-local-models/issues/new?template=01-bug.yml) or [suggest a feature](https://github.com/Ainxin-1/dsh-local-models/issues/new?template=02-feature.yml) in English or Chinese. Small fixes, documentation and translations can go straight to a pull request. Keep each PR focused and describe what you checked. Please read the [contribution guide](CONTRIBUTING.md#english) and [code of conduct](CODE_OF_CONDUCT.md#english).

### Development

We recommend Node.js 22 or later. Tests use temporary directories and synthetic data. You can run them without downloading a model or changing your Harness profile.

```sh
npm install --no-package-lock
npm test
```

After editing `ui/`, run `npm run build` and include the regenerated `client.js`. For documentation changes, preview both languages and check the links and images.

## Security

LAN access is off by default. Enable it only on a trusted network and protect the generated key. Model searches and downloads use the network. Third-party mirrors may see search terms, repository names and filenames. Remove tokens, personal paths and conversations from public screenshots and logs.

[Report a vulnerability privately](https://github.com/Ainxin-1/dsh-local-models/security/advisories/new) or read the [security policy](SECURITY.md#english).

## License

[MIT](LICENSE)
