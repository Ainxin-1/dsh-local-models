# 参与贡献 · Contributing

[中文](#中文) · [English](#english)

## 中文

第一次贡献也欢迎。修正错字、补充复现步骤和改进代码都很有帮助。**Issue 和 PR 用中文或英文写一种就行。**

### 从哪里开始

- **小修复、文档或翻译**可以直接提 PR，无需先开 Issue。涉及新依赖、配置格式或默认行为时，建议先[讨论需求](https://github.com/Ainxin-1/dsh-local-models/issues/new?template=02-feature.yml)。
- **报告问题**时，请写下最短[复现步骤](https://github.com/Ainxin-1/dsh-local-models/issues/new?template=01-bug.yml)、预期结果和实际情况。如果只在特定设备上出现，附上系统、推理引擎和显卡型号就很有帮助。
- **疑似安全漏洞**请走[私密报告](SECURITY.md)。发日志或截图前，遮住密钥、令牌、聊天内容和个人路径。

### 提交 PR

1. Fork 仓库，从最新的 `main` 创建分支。每个 PR 解决一个问题，标题写出改变了什么，例如「修复重启后模型菜单出现重复项」。
2. 说明改动原因和验证结果。有关联的 Issue 可以附链接。界面变化欢迎附截图。没法验证的设备或场景，说明一下就好。
3. 向本仓库的 `main` 提交 PR。收到反馈后，继续推送到同一分支即可。请把评审意见放在具体行为和复现结果上，遵守[社区约定](CODE_OF_CONDUCT.md)。

### 按改动选择检查

| 改动 | 建议验证 |
| --- | --- |
| 文档或翻译 | 预览排版，点开改过的链接。纯文档改动可跳过构建和测试。 |
| 代码 | 运行 `npm test`。修复 Bug 时，尽量在 `test/` 加一个能复现问题的测试。 |
| 界面 | 修改 `ui/` 源文件，执行 `npm run build`，提交重新生成的 `client.js`，然后运行 `npm test`。 |

建议使用 Node.js 22 或更新版本。在仓库根目录安装开发依赖并运行测试。

```sh
npm install --no-package-lock
npm test
```

测试使用临时目录和模拟数据，无需下载真实模型或改动日常使用的 Harness 配置。只想验证模型菜单时，可运行 `node --test test/menu.test.js`。

如果改动涉及「开始对话」，请用独立的 Harness 配置检查三件事。模型卡片打开的会话应选中目标模型，普通新会话应保留默认值，重启后菜单应保持一致。没有实机环境时，写明已完成的自动化检查即可。

提交前看一眼 `git diff --staged`，请把模型权重、运行时文件、本机配置和原始日志留在本地。

## English

First contributions are welcome. A typo fix, a shorter reproduction or a code change can all help. **Write your issue or PR in either English or Chinese.**

### Getting started

- **Small fixes, docs and translations** can go straight to a PR. For new dependencies, configuration formats or changes to defaults, consider [discussing the idea first](https://github.com/Ainxin-1/dsh-local-models/issues/new?template=02-feature.yml).
- **Reporting a bug?** Share the [shortest steps to reproduce it](https://github.com/Ainxin-1/dsh-local-models/issues/new?template=01-bug.yml), what you expected and what happened. For device-specific issues, include the OS, inference engine and GPU if known.
- **Suspected vulnerability?** Use [private reporting](SECURITY.md#english). Remove keys, tokens, conversations and personal paths from logs and screenshots before sharing.

### Opening a pull request

1. Fork the repository and branch from the latest `main`. Keep each PR focused. Use a descriptive title such as “Fix duplicate model menu entries after restart”.
2. Explain why you made the change and how you checked it. Link an issue if relevant. Screenshots are welcome for UI changes. Mention any devices or scenarios you could not test.
3. Target this repository’s `main` branch. Push follow-up fixes to the same branch. Keep reviews focused on behavior and reproducible results. See our [community guidelines](CODE_OF_CONDUCT.md#english).

### Choosing checks

| Change | Suggested checks |
| --- | --- |
| Docs or translations | Preview the text and check edited links. For docs alone, you can skip the build and tests. |
| Code | Run `npm test`. When fixing a bug, try to add a regression test under `test/`. |
| UI | Edit the sources in `ui/`, run `npm run build`, include the regenerated `client.js` and run `npm test`. |

We recommend Node.js 22 or later. From the repository root, install the development dependencies and run the tests.

```sh
npm install --no-package-lock
npm test
```

Tests use temporary directories and synthetic data. They need no model downloads or changes to your regular Harness profile. To check the model menu alone, run `node --test test/menu.test.js`.

If you change **Start chat**, try an isolated Harness profile. Check that the model card opens a chat with the selected model, a regular new chat keeps the default, and the menu stays consistent after restart. If you cannot run Harness, report the automated checks you completed.

Review `git diff --staged` before committing. Keep model weights, runtime files, personal settings and raw logs out of the PR.
