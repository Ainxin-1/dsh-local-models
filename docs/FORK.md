# Fork 说明：多后端预算与本机可运行性

本仓库是 [Ainxin-1/dsh-local-models](https://github.com/Ainxin-1/dsh-local-models) 的 fork（上游 MIT，单提交骨架实现）。
上游把「显存预算」等同于「NVIDIA 显卡」，因此没有 NVIDIA 卡的机器一打开就是「没有探测到 NVIDIA 显卡」，模型能添加但不能启动。
这个 fork 的目标只有一个：**让非 NVIDIA 机器（本机是 AMD Radeon 780M 核显 + Vulkan）也能跑起来，同时不破坏上游已有的 CUDA 路径。**

## 改了什么

### 1. 预算探测不再绑定 NVIDIA
`detectHardware()` 依次尝试三条来源，返回 `{ vramMiB, freeMiB, source, name, backend }`：

| source | 来源 | 说明 |
| --- | --- | --- |
| `nvidia-smi` | `--query-gpu=name,memory.total,memory.free` | 独占显存池，与原实现一致 |
| `rocm-smi` | `--showmeminfo vram` + `--showmeminfo gtt` | 独显看 VRAM，核显的 512 MB 切分只是零头，真正可用的是 GTT（系统内存），因此取 `min(VRAM 剩余 + GTT 剩余, MemAvailable × 0.85)`，避免把同一块内存算两遍 |
| `system-ram` | `/proc/meminfo` 的 `MemAvailable`，回退 `os.freemem()` | 完全没有加速器时的 CPU 预算 |

`vramOverrideMiB` 可以覆盖任何探测结果——驱动读不出来的时候，只有用户知道卡上还有多少。

### 2. 启动参数可配置，并且强校验
- `backend`：`auto` 交给 llama-server 自己选后端；`cpu` 强制 `gpuLayers = 0`（没有受支持加速器时唯一能跑的模式）。
- `device`：传给 `--device`，例如 `Vulkan0`。
- `gpuLayers`：覆盖推荐层数。
- `extraArgs`：逐项追加 argv，不做 shell 拆分，用于本插件没有建模的参数。
- `launchParams()` 现在校验 `contextSize`（整数且 ≥ 512）、`kvType`（必须在 `f16/q8_0/q4_0` 内）、`gpuLayers`（非负整数）。
  改动之前，在没有 `launch` 的记录上切一次思考开关就会写出 `--ctx-size undefined`，llama-server 报的解析错误离真正原因很远；现在失败会落到 `launchFailures`，面板直接显示原因。

### 3. 二进制自动发现
`resolveServerExe()` 依次找：配置里的 `serverExe` → 环境变量 `LLAMA_SERVER` → `<模型目录>/bin/llama-server` → `PATH`。
所以系统级安装的 llama.cpp 不需要任何配置就能用；都找不到时，状态接口给出 `serverExeFound: false`，面板列出所有查找位置而不是只说「未配置」。

### 4. 孤儿进程回收跨平台
上游只用 `powershell` 读命令行，Linux 上 `ENOENT` 被吞掉，结果是：进程没被杀、记录却被删了——进程继续占着端口，而插件再也找不到它。
现在 Linux 读 `/proc/<pid>/cmdline`，macOS 用 `ps -o command=`，Windows 保留 powershell；**命令行读不出来时保留记录**（没有证据就不能当作「不是我们的」）。
端口释放也不再是用 `waitReady(port, 1)` 问一次（1 ms 预算，装饰性），改为最多 20 × 250 ms 的探测。

### 5. 进程组收尾
POSIX 下 `killTree` 改为 `process.kill(-pid, 'SIGTERM')`，5 秒后 `SIGKILL`，而不是只 SIGTERM 单个 pid——子进程被 spawn 时是 detached 的，它自己就是进程组组长，只杀 leader 会把工作线程和子进程留下。

### 6. 密钥不落 argv
局域网模式生成的 API key 写到 `<模型目录>/server-<id>.keys`（`0600`）并用 `--api-key-file` 传递；文件写失败才回退 `--api-key`。同时 `models.json` 以 `0600` 写入（默认 0644 时，同机其他用户可以直接读走 key）。

### 7. 细节
- 模型 id 用 `randomUUID()`，不再用 `Date.now().toString(36)`（同一毫秒内连点两次添加会撞 id）。
- `status` 返回 `hardware`（含 `source`/`name`/`backend`）与 `launchFailures`，面板据此显示预算来源与失败原因。

## 本机实测（AMD Radeon 780M / RADV PHOENIX / Vulkan）

```
runtime/vulkan/llama-server --version
  → version: 1.1.1-dev (build 13070, commit b40e0def7)
runtime/vulkan/llama-server --list-devices
  → Vulkan0: AMD Radeon 780M Graphics (RADV PHOENIX) (12163 MiB, 7252 MiB free)
```

用 Qwen3-1.7B-Q4_K_M（1056 MB）跑通完整链路：

```
inspect  hardware = rocm-smi / Vulkan / 可用预算 6.3 GB
         plan     = 32768 ctx, kv q4_0, 28/28 层, 预计 2.16 GB, 全量放得下
start    → pid 起在 8210，--ctx-size 32768 --cache-type-k q4_0 -ngl 28
health   → {"status":"ok"}
/v1/models → id = 模型 id，n_ctx 32768，Q4_K - Medium
/v1/chat/completions → 200，25 tokens，prompt 31.9 tok/s（1.7B Q4，Vulkan）
stop     → 已停止，端口释放
```

同一台机器上，上游版本在这一步会停在「没有探测到 NVIDIA 显卡」。

## 配置示例

```yaml
- id: dsh-local-models
  name: dsh-local-models
  config:
    modelsDir: local-models
    serverExe: /path/to/llama-server
    portStart: 8200
    threads: 8
    backend: auto        # auto | cpu
    device: ''           # 例如 Vulkan0
    gpuLayers: null      # null = 按预算计算
    vramOverrideMiB: 0   # 0 = 用探测值
    extraArgs: []
    startupTimeoutMs: 180000
    attachProjector: true
    autoStart: false
```

## 已知限制
- 核显的预算等于「系统还能给出多少内存」，探测值随系统负载浮动，所以同一模型在空闲与满载时推荐的上下文可能不同。
- 预算里固定的 `RESERVE_MIB = 700`（桌面合成 + 计算缓冲区）是按 27B + 64K 的实测留的；小模型上偏保守，想要更大上下文可以调 `vramOverrideMiB`。
- `--flash-attn on` 在 Vulkan 后端目前可用，但不同驱动版本表现不一；出问题时用 `extraArgs: ['--flash-attn', 'off']` 退回。

## 一键安装脚本

`install.sh` 把「装二进制 + link 插件 + 写配置」收成一条命令，运行时只依赖 bash 3.2+ 与 node（不依赖 jq / python）。

- 平台识别：`uname -s` → linux / macos / windows（MINGW、MSYS、CYGWIN 都归为 windows），`uname -m` → x64 / arm64。Windows 下用 `cygpath -m` 把路径转成 node 能接受的形态。
- 后端选择：macOS 直接 metal；否则有 `nvidia-smi` 走 cuda，有 `vulkaninfo` 走 vulkan，最后才 rocm，都没有则 cpu。Vulkan 排在 rocm 前面是有意的：ROCm 只覆盖部分 gfx 型号（780M 的 gfx1103 不在官方支持列表里），自动挑它更容易装到跑不起来的构建。
- 资产匹配：读 `api.github.com/repos/ggml-org/llama.cpp/releases/tags/<build>`，用正则匹配 `browser_download_url`，例如 linux x64 vulkan 匹配 `bin-ubuntu-vulkan-x64\.tar\.gz`。tar.gz 用 `tar --strip-components=1`，zip 用 `unzip`，没有 unzip 的 Windows 退回 PowerShell `Expand-Archive`。
- 落点：`$DSH_HOME/local-models/bin/llama-server`，正好是本 fork 的二进制自动发现路径之一，所以写进配置的 `serverExe` 只是显式化，把整个目录搬走也不会坏。
- 配置层：用 `# >>> dsh-local-models installer <<<` / `# <<< ... <<<` 标记包裹，重跑只替换标记之间那一段，用户自己写的其它条目既不会被删也不会被重排。
- 幂等：已有可用二进制（受管目录 / 配置里的 serverExe / PATH）就跳过下载，`--force` 才重下。
- `--uninstall` 反向操作；`--purge` 连 `$DSH_HOME/local-models` 一起删。

分支验证记录（本机，Linux x64 + AMD 780M）：

```
dry-run      资产匹配到 llama-b13070-bin-ubuntu-vulkan-x64.tar.gz，打印 8 条将执行的命令
全新安装      下载 → 解压 99 MB 到 local-models/bin → 写入 profile → --list-devices 报 Vulkan0: 780M (12163 MiB)
重跑          走「已有托管 llama-server」分支，配置层标记数仍为 1，package.json 依赖数不变
模型登记      --model-url file:///…/dummy.gguf → models.json 权限 0600，path 无日志污染
卸载          --uninstall --purge 后 store 目录消失、dependencies 与 bundles 恢复原样
```
### 模型下载：国内镜像与任意仓库

- 内置表 23 条（`./install.sh --list-models`），每行 `alias|repo|file|字节数|说明`，全部 Q4_K_M；字节数用于下载完成后 `wc -c` 校验，避免半截文件被登记成模型。
- `--mirror auto`（默认）的尝试顺序：`$HF_ENDPOINT` → `hf-mirror.com` → `modelscope.cn` → `huggingface.co`，前一个失败自动换下一个，`awk '!seen[$0]++'` 去重。也可显式 `--mirror hf-mirror|modelscope|huggingface`。
- ModelScope 的地址形态是 `/models/<repo>/resolve/master/<file>`，HF 是 `/resolve/main/<file>`，两者分开生成，不能简单换域名。
- 断点续传：先写 `<file>.part`，`curl -fL --http1.1 --retry 5 --retry-delay 3 --retry-all-errors -C -`，校验通过才 `mv` 成正式文件；换源时复用同一份 `.part`。强制 http1.1 是因为部分 CDN 会对 HTTP/2 发 RST（35B 下载实测 `curl: (92) HTTP/2 stream 1 reset by server`）。
- 非 tty 时进度条换成 `-sS`，否则日志里会塞进几百行井号。
- 多片模型用逗号分隔（`--model-file a-00001-of-00002.gguf,b-00002-of-00002.gguf`），只登记第一片，其余分片由 llama.cpp 自己找。
- 实测（千兆宽带）：hf-mirror 396 MB / 18 s（≈22 MB/s），ModelScope 1.1 GB / 95 s（≈12 MB/s）；41 MB 残片续传至 491400032 字节校验通过。
### 市场标签：面板内下载

- 同一张 23 条模型表搬进宿主侧 `CATALOG`（index.js 模块级常量），client 端只读 `catalog` op 的返回，不在 UI 里硬编码任何仓库或文件名——两边同步只需改一处表。
- 新增三个 op：`catalog`（给每行附 `downloaded` / `registered` / `progress`）、`download`（立即返回 `{ok, file, total}`，传输在后台跑）、`downloadCancel`（`AbortController.abort`）。
- 进度上报不靠服务端状态机：`fetchInto` 在写盘时累加 `job.received`，client 每 1.5 s 拉一次 `catalog` 读这个数，速率由两次样本差分算。
- 续传与服务端一致：`.part` 存在就带 `Range: bytes=<已有字节>-`，只有 `206` 才 append，否则按覆盖重写——避免某些镜像忽略 Range 却回 200 把文件拼坏。
- 体积校验沿用表里的字节数，不符就删掉半截文件并报「体积不符」，不会把坏文件登记成模型。
- 下载完成后直接复用 `add` op 登记，所以下完立刻出现在「已安装」里，端口沿用设备终身固定规则。

### 搜索 Hugging Face：不限内置表

- 内置表只覆盖 23 个常用模型，其余靠搜索：新增 op `hfSearch`（`/api/models?limit&sort&direction=-1&filter=gguf&search=`）与 `hfFiles`（`/api/models/<repo>?blobs=true`，只留 `.gguf`，带 `size`）。
- `sort` 白名单 `downloads|likes|lastModified|trendingScore`，`limit` 夹在 1..50；`hfFiles` 的 repo 必须匹配 `^[\w.-]+\/[\w.-]+$`，否则直接报「仓库格式应为 owner/name」，避免把任意字符串拼进 URL 路径。
- API 请求走 `hfApiBases()`：`$HF_ENDPOINT` → `hf-mirror.com` → `huggingface.co`。镜像站通常只代理文件、不带 `/api`，所以搜索会在 404 后自动落回官方域名；**文件下载仍走原来的镜像顺序**，两件事分开。
- 鉴权：`hfAuthHeader(cfg)` 只在配置了 `hfToken`（或 `$HF_TOKEN` / `$HUGGING_FACE_HUB_TOKEN`）时加 `authorization: Bearer …`；401/403 时返回的提示直接说「需要访问令牌」，不静默失败。
- 任意文件下载复用 `downloadEntry({alias, repo, file, bytes})`：`bytes` 允许为 0（HF 上由脚本构建的仓库常常没有 size），此时跳过字节校验而不是猜；落盘位置仍是 `<模型目录>/<文件名>.gguf`，与目录下载同一套续传/换源/登记逻辑。
- 进度复用 `catalog` 返回的 `jobs` 数组（非目录下载没有 `entries` 行可挂）：`{alias, state, received, total, error, url}`，client 用 `alias === repo + '/' + file` 对上单个文件行。
- 面板侧：搜索框 + 排序下拉 + 结果行（`↓ 335.2k · ♥ 152 · text-generation`），点一行展开文件列表，每个文件独立的下载/取消/进度；内置目录移到下方，标题「内置目录（离线可选）」。

### 接入中转站：一条命令写 provider

- 目标不是「支持某个中转站」，而是「任意 OpenAI 兼容端点」：`tools/connect-relay.mjs` 只认 `GET /v1/models` 这一条约定，默认值指向 `https://dev.lain42.top/relay/v1`。
- 写 provider 靠缩进扫描而不是 YAML 解析：在 `^ {4}providers:` 下面找 `^ {6}<id>:` 到下一个缩进 ≤6 的行作块边界，命中就整段替换、没命中就插到 `providers:` 之后（跳过紧跟的注释行）。这样 profile 里 2000 行手写 YAML 的注释、顺序、`!!js` 表达式一条都不动。
- 替换前先 `extractExtras()`：把旧块里除 `displayName/apiKeyEnv/api/baseURL/models` 之外的字段（`retryPolicy`、`headers`、`compat`）原样搬到新块 `models:` 之前，避免刷新模型表顺手把重试策略抹掉。
- 模型清单默认做减法：`NON_CHAT = /embed|rerank|tts|asr|whisper|sdxl|flux|lyria|bge|clip|cosyvoice|sensevoice|image|audio|video/i`，实测 474 条里剔掉 85 条嵌入/重排/语音/生图条目，剩 389 条能真的对话；`--no-exclude` 可全量写入。
- 密钥只写变量名：`apiKeyEnv` 默认 `<ID 大写>_API_KEY`，密钥按 `--key` → `--key-file` → 环境变量 → `~/.dsh/.credentials.yaml` 的 `refs` 顺序取；`--save-key` 用 python3 + PyYAML 往 `refs` 里补一条（保留 0600）。
- `--api` 支持 `openai-completions` / `anthropic-messages` / `openai-responses`：relay 的 bundle 里同时出现 `/v1/chat/completions`、`/v1/messages`、`/v1/responses`，三种协议都能挂。
- 写完 `--verify` 真打一次 `/chat/completions`，返回内容、tokens、耗时一起打印——配置写错时这一步先炸，不用等重启才发现。
- 实测：`--id devlain42 --replace --verify --verify-model deepseek-v3.2` → 389 条模型写入 desktop profile，返回「在线」11 tokens / 3.73s；备份 `cordis.patch.yml.bak-relay-20261209T040652`。
- 独立脚本的价值是「不依赖宿主」：能本地跑、能 `curl | node --input-type=module -` 一把跑完、能改手写字段。面板里的同类功能见下一节，两者共用同一套过滤与命名规则，但写入路径不同。

### 面板内的「中转站」标签：不用重启

- 命令行版直接改 profile 文本，所以必须重启；面板版走宿主服务，写完立即生效：`configEditor.edit()` 改运行中的 `llm-pi-ai` 行，`credentials.set()` 写密钥，凭据服务随后 `notifyUpdated`，模型菜单当场刷新。
- 只开一个 op：`connect`（payload `{url, id, key, max}`），宿主侧对应 `connectProvider`。地址规范化 `endpointBase()`：补 scheme、去尾斜杠、缺 `/v1` 就补——面板里写 `dev.lain42.top/relay` 也能连上。
- 供应商 id 走 `providerIdOf()`（小写、非字母数字转连字符）：id 同时是配置键名和密钥变量前缀，乱填会把凭据库写成 `FOO/BAR_API_KEY` 这种没人认得的名字。
- 密钥处理与命令行版相反：面板里填了才写凭据库（`keyStored: true`），留空就沿用库里已有的 `<ID>_API_KEY`；端点公开时留空也能连，只是模型菜单里真正发请求时会 401。
- 错误分三类给出人话：HTTP 非 2xx（401/403 额外提示「这个端点需要密钥」）、响应不是 JSON（「这个地址不是 OpenAI 兼容端点？」）、id 非法（给出示例）。
- 与命令行版的取舍：面板版固定 `openai-completions`、不截断模型表（有多少写多少）、不能改 `retryPolicy`；需要这些就用脚本。
- 覆盖前先读旧行：`{...previous, displayName, apiKeyEnv, api, baseURL, models}`，把 `retryPolicy` / `headers` / `compat` 留给用户，返回 `keptFields` 让面板说明「保留了旧配置里的 retryPolicy」。命令行版的 `extractExtras()` 做的是同一件事，只是它面对文本、这里面对对象。
- 接入即验证：写完用第一个模型打一次 `chat/completions`（`max_tokens: 64`），失败就换下一个，最多 4 个。踩过的两个坑：`max_tokens: 8` 会被推理模型的思考块吃光，上游返回空 content，relay 报「neither text nor tool calls」，看着像端点坏了；`max_tokens: 64` 才够「先想再答」。另一类 502 是 relay 自己的池子坏了（`free:*` 报 `OPENROUTER_API_KEY not set`、`gemini-aistudio-pool-1` 报 404），重试别的模型能绕过，报告里也能把原因带出来。
- 实测（宿主模拟 + jsdom）：真实 relay `connect` → 389/474、`dropped` 85、密钥写入 39 字符、`verified` = `deepseek-v4.1-flash → 在线, 929 ms, 61 tokens`；`max: 3` 截断生效；错误地址回报「返回的不是 JSON」；面板 16 条断言（预填、三个输入、成功行、验证行、保留字段行、密钥变量、清空密钥、错误行）全绿。
- 测试坑：jsdom 里用原生 `Event('input')` 打不到 React 18 的 `onChange`（`seen=[]`，DOM 值变了状态没变），必须 `react-dom/test-utils` 的 `Simulate.change`；早先「通过」的搜索断言其实是空查询跑出来的假绿。
