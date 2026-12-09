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

### 一键安装（推荐）

```bash
git clone https://github.com/lilyco-42/dsh-local-models.git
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

自己准备 `llama-server`（[llama.cpp releases](https://github.com/ggml-org/llama.cpp/releases)），或在 profile 里声明插件：

```json
{
  "dependencies": {
    "dsh-local-models": "link:/path/to/dsh-local-models"
  }
}
```

二进制有三种被找到的方式，按顺序尝试：配置里的 `serverExe` → 环境变量 `LLAMA_SERVER` → `$DSH_HOME/local-models/bin/llama-server` → `PATH`。所以手动安装只需要写最小配置：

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

## 接入云端供应商（中转站 / 任意 OpenAI 兼容端点）

`tools/connect-relay.mjs` 把任何 OpenAI 兼容端点一次性写成 DSH 的 provider：模型清单从端点的 `/v1/models` 现拉，密钥从凭据库读，写完可选打一次真实对话验证。默认目标是 `https://dev.lain42.top/relay/v1`。

```bash
# 仓库内直接用
node tools/connect-relay.mjs --id devlain42 --replace --verify

# 或者一条命令，不落盘
curl -fsSL https://raw.githubusercontent.com/lilyco-42/dsh-local-models/main/tools/connect-relay.mjs \
  | node --input-type=module - --id devlain42 --replace --verify
```

| 参数 | 作用 |
|---|---|
| `--url` | 端点根地址，写不写 `/v1` 都行（默认 `https://dev.lain42.top/relay/v1`） |
| `--id` / `--name` | provider 键名与显示名（默认 `devlain42`） |
| `--key-env` | 密钥环境变量名，默认 `<ID 大写>_API_KEY` |
| `--key` / `--key-file` / `--save-key` | 直接给密钥、从文件读、或写进 `~/.dsh/.credentials.yaml` 的 `refs` |
| `--max` / `--filter` / `--exclude` / `--no-exclude` | 截断或筛选模型；默认剔除嵌入、重排、TTS/ASR、生图生视频这类不能当对话模型用的条目 |
| `--free-only` / `--no-free` | 只看 `free:` 前缀的模型，或排除它们 |
| `--api` | `openai-completions`（默认）/ `anthropic-messages` / `openai-responses` |
| `--replace` | 同名 provider 已存在时整段替换（保留旧的 `retryPolicy` 等手写字段，只重写身份与模型表） |
| `--verify` / `--verify-model` | 写完用密钥打一次 `chat/completions` |
| `--list` / `--dry-run` / `--remove` | 只列清单、只打印将写入的 YAML、删除该 provider |
| `--profile` | 指定 profile 目录，默认 `~/.dsh/profiles/desktop` |

实测（`dev.lain42.top/relay`，2026-12-09）：端点 474 条模型，剔除 85 条非对话条目后写入 389 条；`--verify --verify-model deepseek-v3.2` 返回「在线」，11 tokens / 3.7s。写前自动备份为 `cordis.patch.yml.bak-relay-<时间戳>`。

写进去的东西长这样，DSH 只在插件加载时读配置，所以改完要重启客户端：

```yaml
- id: llm-pi-ai
  config:
    providers:
      devlain42:
        displayName: devlain42
        apiKeyEnv: DEVLAIN42_API_KEY
        api: openai-completions
        baseURL: https://dev.lain42.top/relay/v1
        models:
          - id: deepseek-v4.1-flash
            name: deepseek-v4.1-flash
```

密钥有三种来源，按顺序取：`--key` / `--key-file`、环境变量、`~/.dsh/.credentials.yaml` 的 `refs`。配置文件里永远只有变量名，不写密钥值。

### 在面板里接入（不用重启）

侧边栏「本地模型」→「中转站」标签：填地址、供应商 id、密钥，点「接入」。宿主侧走的是配置编辑器与凭据服务，写完立刻通知 `llm-pi-ai`，模型菜单里当场就能选，不需要重启客户端。

接入成功后宿主还会拿第一个模型打一次真实对话（`max_tokens: 64`，够推理模型先想完再答），把「模型表写进去了」和「真的能回答」分开报告：成功显示「验证通过：deepseek-v4.1-flash → “在线”（929 ms，61 tokens）」，失败显示「模型表已写入，但验证失败：…」。单个上游挂掉不影响结论——最多换 4 个模型重试。

| 字段 | 说明 |
|---|---|
| 地址 | 端点根地址，不带 `/v1` 会自动补 |
| 供应商 id | 写进配置的键名，同时决定密钥变量 `<ID>_API_KEY` |
| 密钥 | 只写进凭据库；留空则沿用库里已有的同名密钥（端点公开时也可以留空） |

与命令行版的区别：面板版一次只写一个 provider、固定 `openai-completions`、不做 `--max`/`--filter` 截断（端点有多少对话模型就写多少），换来的是无需重启。需要挑模型、换协议、或改 `retryPolicy` 之类手写字段时用命令行版。

## 用法

1. 侧边栏点「本地模型」
2. 「市场」标签里要么直接下载内置目录的模型（23 个），要么在顶部搜索框里搜 Hugging Face 上的任意 GGUF 仓库、展开挑一个量化版本下载（镜像优先，可续传、可取消、带进度与速率）；也可以「添加本地模型」→ 选一个已有的 `.gguf`
3. 看预检卡片：显存够不够、推荐多少上下文、有没有配套的投影器
4. 确认添加
5. 点「启动」，约 8 秒后就绪
6. 打开模型菜单，选它，开始聊

模型运行时会监听 `http://127.0.0.1:8200/v1`，任何 OpenAI 兼容客户端都能接。

「市场」标签和 `install.sh --model` 共用同一张模型表，落盘位置也一样（`<模型目录>/<文件名>.gguf`），所以两边下载的模型互相认。下载走同一条镜像顺序，先写 `.part` 再校验字节数，中断后再次点下载会从断点续传。

### 搜索 Hugging Face（不限内置目录）

内置表只有 23 个常用模型，剩下的一次性挑选走搜索：

1. 「市场」顶部输入关键词（`qwen3 coder`、`deepseek r1`、作者名也行），回车或点「搜索」
2. 结果按下载量/点赞/更新时间排序，点一行展开该仓库的全部 `.gguf` 文件及字节数
3. 单个文件点「下载」即可，进度条、速率、取消都和内置目录一致；下完自动登记成模型（分配端口、算推荐参数）

搜索和文件列表都走 HF 官方 API（`/api/models`、`/api/models/<repo>?blobs=true`），请求顺序同样是 `$HF_ENDPOINT` → `hf-mirror.com` → `huggingface.co`——镜像站不带 API 时会自动落到官方域名，下载文件本身仍走镜像。

私有或 gated 仓库需要令牌，三种给法（优先级从高到低）：配置项 `hfToken`、环境变量 `$HF_TOKEN`、`$HUGGING_FACE_HUB_TOKEN`。令牌只在请求头里带，不写日志。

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

- **显存探测是估算**。`nvidia-smi` / `rocm-smi` / 系统内存三条路都用「总量−已用」当预算，同一台机器会随桌面负载浮动几百 MB；不准时用 `vramOverrideMiB` 覆盖
- **一次只能跑一个模型**。显存装不下两个时启动新的会自动停掉旧的
- **推理等级影响很弱**。档位确实传到了模型，但多数模板只把它当一句软提示，模型未必遵守
- **关闭思考要重启**。`--reasoning` 是启动参数，改不了运行中的进程
- **不能续传任意来源**。`downloadFile` 按 HF 仓库/文件名拼镜像 URL，直链下载请走 `install.sh --model-url`

## 目录结构

```
index.js                   Host：进程托管、GGUF 解析、推荐引擎、配置注册
client.js                  界面：面板、预检、模型弹窗内的行
gguf.js                    GGUF 文件头解析（只读元数据，不碰张量）
install.sh                 跨平台一键安装（llama-server + 插件 + 配置 + 模型）
tools/connect-relay.mjs    把任意 OpenAI 兼容端点写成 provider（默认 dev.lain42.top/relay）
tools/bench.mjs            启动模型并测 prompt / 生成速度
tools/goal-loop.mjs        goal 模式最小闭环（生成 → 校验 → 回灌）
cordis.patch.yml           插件行与默认配置
docs/DETAIL.md             实测数据与设计决策
```

## 安全

- HTTP 桥只接受回环来源，要求自定义请求头 + JSON content-type，跨站请求会被 CORS 预检拦住
- 局域网访问默认关闭；开启时自动生成 `sk-` 密钥，由 llama-server 校验 `Authorization`
- 密钥完整值只在生成时显示一次，之后只显示末四位

## 许可证

MIT
