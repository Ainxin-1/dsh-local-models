# dsh-local-models

在 DeepSeek Harness 里跑本地 GGUF 模型。加一个模型 → 看它的真实参数 → 启动 → 直接出现在模型选择器里。

不需要手写配置文件，不需要记命令行参数。

## 它做什么

| 能力 | 说明 |
|---|---|
| 内置文件浏览器 | 任意盘符、任意目录选 `.gguf`，不依赖系统对话框 |
| 读取文件头 | 架构、层数、有几层带 KV、原生上下文，约 400 ms |
| 预检卡片 | 添加前就告诉你会用多少显存、能开多大上下文、同目录有哪些配套文件 |
| 推荐启动参数 | 按你的显卡算，不是拍脑袋 |
| 自动注册 | 启动后自动出现在模型菜单，停止后自动移除 |
| 上下文档位 | 4K…1M 九档 + 自定义（单位 K），超预算会警告 |
| 视觉 / 思考开关 | 分别控制 mmproj 与 `--reasoning`，都带真实状态显示 |
| 局域网访问 | 一键开放，自动生成 `sk-` 密钥，支持 OpenAI 兼容调用 |
| 孤儿进程回收 | 插件重载后清理上一会话遗留的 llama-server |

## 安装

### 前置：llama-server

从 [llama.cpp releases](https://github.com/ggml-org/llama.cpp/releases) 下载对应平台的 `llama-server`，记下路径。

> 三元量化（如 TQ1_0）等特殊量化需要对应的 fork，上游版可能不认。

### 装插件

```bash
git clone https://github.com/OWNER/dsh-local-models.git
```

然后在 DSH 里把该目录作为插件源加入，或在 profile 的 `package.json` 里声明：

```json
{
  "dependencies": {
    "dsh-local-models": "link:/path/to/dsh-local-models"
  }
}
```

### 配置

首次使用需要在插件配置里填 `serverExe`：

```yaml
- id: dsh-local-models
  config:
    serverExe: 'C:\llama.cpp\llama-server.exe'   # 改成你的路径
    portStart: 8200
    threads: 8
    attachProjector: true
    autoStart: false
```

不填也能打开面板，但「启动」按钮会提示未配置。

## 用法

1. 侧边栏点「本地模型」
2. 「添加本地模型」→ 选一个 `.gguf`
3. 看预检卡片：显存够不够、推荐多少上下文、有没有配套的投影器
4. 确认添加
5. 点「启动」，约 8 秒后就绪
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
- **预留显存是标定值不是百分比**。桌面占用不随显卡大小变，用百分比会让小卡白白少一档上下文

实测数据见 [docs/DETAIL.md](docs/DETAIL.md)。

## 已知限制

- **只探测 NVIDIA**。用 `nvidia-smi` 读显存，AMD / 核显会显示「无法估算」
- **一次只能跑一个模型**。显存装不下两个时启动新的会自动停掉旧的
- **推理等级影响很弱**。档位确实传到了模型，但多数模板只把它当一句软提示，模型未必遵守
- **关闭思考要重启**。`--reasoning` 是启动参数，改不了运行中的进程
- **模型市场还是空的**。目前只能添加本地已有文件

## 目录结构

```
index.js           Host：进程托管、GGUF 解析、推荐引擎、配置注册
client.js          界面：面板、预检、模型弹窗内的行
gguf.js            GGUF 文件头解析（只读元数据，不碰张量）
cordis.patch.yml   插件行与默认配置
docs/DETAIL.md     实测数据与设计决策
```

## 安全

- HTTP 桥只接受回环来源，要求自定义请求头 + JSON content-type，跨站请求会被 CORS 预检拦住
- 局域网访问默认关闭；开启时自动生成 `sk-` 密钥，由 llama-server 校验 `Authorization`
- 密钥完整值只在生成时显示一次，之后只显示末四位

## 许可证

MIT
