# 实测记录：AMD Radeon 780M（Vulkan）

本文记录非 NVIDIA 平台上的端到端验证结果与踩坑，供其他 AMD / CPU 用户参考，也用于说明本 fork 各项改动的实际效果。

## 环境

| 项目 | 值 |
|---|---|
| GPU | AMD Radeon 780M（RADV PHOENIX） |
| 显存 / GTT | 12163 MiB VRAM（512 MiB 专用 + 12.2 GB GTT 共享） |
| 内存 / CPU | 22 GB RAM / 16 线程 |
| 系统 | linux x64 |
| llama.cpp | b13070 官方 `llama-b13070-bin-ubuntu-vulkan-x64.tar.gz` |
| 探测结果 | `source: rocm-smi`，`backend: vulkan`，预算 6.3–7.1 GB（随负载浮动） |

上游版本在这台机器上只会调用 `nvidia-smi`，因此预检永远显示「没有探测到 NVIDIA 显卡」，模型可以添加但 `canStart: false`。

## token 速度

测试条件：`--n-gpu-layers 99`（全层卸载）、KV cache `q4_0`、`--ctx-size 8192`、`--reasoning off`、`--threads 8`。

| 模型 | 权重 | 加载 | prompt 处理 | 生成 |
|---|---|---|---|---|
| Qwen3-1.7B-Q4_K_M | 1.06 GB | 2.06 s | 637–784 tok/s | 40.7 → 37.9 tok/s |
| Qwen3-4B-Q4_K_M | 2.38 GB | 4.06 s | 301 tok/s | 18.7 tok/s |

> 关闭思考很重要：Qwen3 开启 reasoning 时，一次 1600 token 的请求会全部落在 `reasoning` 字段、`content` 为空。生成速度不变，但「直接产出代码」的任务需要 `--reasoning off`，或设置 `--reasoning-budget`。

## 端到端：goal 闭环产出一个可玩的贪吃蛇

用「生成 → 自检 → 把自检缺陷回灌为下一轮输入」的最小闭环（对应 DSH 的 goal 模式）让本地模型写单文件 HTML 贪吃蛇：

| 模型 | 轮次 | 产出 | 自检 |
|---|---|---|---|
| Qwen3-4B | 1 | 3105 字符 / 865 token / 46.7 s | problems=0，首轮通过 |
| Qwen3-1.7B | 2 | 4825 → 3977 字符 | 第 2 轮修复后仍缺「结束后重开」机制 |

4B 的产物在 Chromium 中打开可玩：标题「贪吃蛇」、Score 正常递增、食物与蛇头渲染正确、控制台无 JS 报错。这说明探测 → 推荐参数 → 启动 → 采样 → 自动注册 provider 的整条链路在 AMD 核显上可用。

## 大模型陷阱：`-cmoe` 不省内存

`--cpu-moe`（`-cmoe`）常被当作「显存不够时把 MoE 专家丢给 CPU」的兜底方案，但它会把专家权重复制进 CPU buffer，**总内存占用反而更高**。

实测：Qwen4-35B-A3B 的 AD-IQ2_XXS 量化权重 21.55 GB，在 22 GB 内存的机器上：

1. 不限内存加载 → 内核 OOM killer 触发，连带终止同机的其他服务
2. `systemd-run --scope -p MemoryMax=12G -p MemorySwapMax=0` → 加载阶段进程被 SIGKILL
3. `-cmoe` → 占用更高，同样失败

llama.cpp b13070 能正确解析该模型（41 层 + `nextn`/MTP 头，无 unsupported architecture 报错），所以这是容量问题而非兼容问题。要跑 21.55 GB 权重，机器至少需要 24 GB 可用内存（建议 32 GB 以上）。

给未来的「内存不足自动降级」逻辑一条建议：按 `mmap` + `--n-gpu-layers 0` 下的真实可用内存判断，不要用 `-cmoe` 兜底。

## 安装

```bash
bash install.sh --backend auto --model qwen3-4b -y
```

脚本会探测平台/后端、按需下载对应 llama.cpp 构建到 `$DSH_HOME/local-models/bin/`、写入 profile 依赖与 `cordis.patch.yml` 配置块、执行 `pnpm install`（或 `npm`）、登记模型并做一次 `--list-devices` 校验。

已知坑：DSH 桌面版读取的是 `profiles/desktop`，不是 `profiles/web`。装错 profile 时侧栏不出现「本地模型」、`POST /local-models/api` 返回 405。

## 复现

```bash
# 单次速度测试：起 server → 一次 /v1/chat/completions → 读 timings
node tools/bench.mjs --model <model.gguf> --ctx 8192 --kv q4_0 --ngl 99 \
  --port 8320 --max-tokens 512 --extra reasoning=off

# goal 闭环：生成 → 自检 → 回灌
node tools/goal-loop.mjs --model <model.gguf> --ctx 8192 --ngl 99 \
  --port 8310 --turns 3 --max-tokens 2200 --extra reasoning=off --out snake.html
```

大模型务必加内存隔离，避免拖垮整机：

```bash
systemd-run --user --scope --collect -p MemoryMax=12G -p MemorySwapMax=8G \
  llama-server --model <big.gguf> --host 127.0.0.1 --port 8330 --ctx-size 1024
```
