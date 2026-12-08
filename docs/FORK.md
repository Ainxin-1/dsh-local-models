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
