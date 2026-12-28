# 安全问题报告 · Security policy

[中文](#中文) · [English](#english)

## 中文

**[通过 GitHub 私密报告漏洞](https://github.com/Ainxin-1/dsh-local-models/security/advisories/new)**。请先登录 GitHub。也可以从仓库的 **Security → Advisories → Report a vulnerability** 进入。

如果发现局域网接口可能被未授权访问、令牌意外泄露或下载内容能写入预期目录之外，请使用私密渠道。请勿在公开 Issue 或 PR 中披露漏洞细节。普通安装、兼容性或界面问题可以[提交 Bug](https://github.com/Ainxin-1/dsh-local-models/issues/new?template=01-bug.yml)。

为了便于复现，请尽量提供以下信息。

- 插件和 Harness 版本、操作系统及相关引擎版本。
- 触发条件、最少复现步骤、预期行为和实际影响。
- 如有必要，附一小段已经脱敏的日志。请用虚构数据代替密钥、令牌、私人路径和对话。无需上传模型权重或完整配置。

如果密钥已经泄露，请先撤销或轮换密钥。后续沟通可直接留在同一份私密报告中。

## English

**[Report a vulnerability privately on GitHub](https://github.com/Ainxin-1/dsh-local-models/security/advisories/new)**. Sign in to GitHub first. You can also find the form under **Security → Advisories → Report a vulnerability** in this repository.

Use this channel for concerns such as unauthorized LAN access, exposed credentials or downloads writing outside the intended directory. Keep vulnerability details out of public issues and pull requests. For ordinary installation, compatibility or UI problems, [file a bug](https://github.com/Ainxin-1/dsh-local-models/issues/new?template=01-bug.yml).

Please include what you can.

- Plugin and Harness versions, operating system and relevant engine version.
- Preconditions, minimal steps, expected behavior and impact.
- A short, redacted log excerpt if useful. Substitute dummy values for credentials, private paths and conversations. Omit model weights and full configuration files.

If a credential has leaked, revoke or rotate it first. Keep follow-up details in the same private report.
