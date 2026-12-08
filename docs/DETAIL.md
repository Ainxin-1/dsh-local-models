# 本地模型

在 DSH 里添加、选择、启动本地 GGUF 模型。

## 当前状态：骨架，已跑通

这一版是**界面骨架 + 可用的文件浏览**。真实计算还没接。

| 功能 | 状态 |
|---|---|
| 侧边栏「模型」入口 | ✅ 已验证 |
| 已安装 / 市场 两个标签页 | ✅ 已验证 |
| 内置文件浏览器（盘符 → 目录 → 选文件） | ✅ 已验证 |
| **GGUF 解析**（架构、层数、KV 层数、原生上下文） | ✅ 已验证 |
| **预检卡片**（真实信息 + 推荐参数 + 配套文件） | ✅ 已验证 |
| **配套文件发现**（mmproj / 分片 / LoRA） | ✅ 已验证 |
| 添加 / 删除 / 设为当前 | ✅ 已验证 |
| 三层 CSRF 防护 | ✅ 已验证 |
| **启动 / 停止 / 状态** | ✅ 已验证（7.6 秒就绪，29.7 tok/s） |
| **孤儿进程回收** | ✅ 已验证（插件重载后清理上一会话的进程） |
| **自动注册到模型选择器** | ✅ 已验证（无需手动填端点） |
| **模型菜单里的一键开关** | ✅ 已验证（真启动/停止，不是提示） |
| 模型市场 | ⬜ 占位页 |

## 两个入口，各管一件事

| 位置 | 用途 |
|---|---|
| 侧边栏「模型」 | 管理 + **上下文档位**：添加、预检、删除、切换上下文 |
| 模型弹层里的「本地模型」行 | 日常：一键启动/停止 |

这是照着 WorkBuddy 的分工来的。它的 `ContextTable` 注册在 `settings.workbuddy` 设置页里，把上游声明的多个窗口列成一档一行加勾，**不在聊天弹层**。聊天弹层里只有 agent-team 的团队开关——我查过整个 profile，`conversation.input.model.options` 这个槽位只有 agent-team 一个注册者。

所以本插件的档位选择放在侧边栏模型卡片里，弹层只留开关。

### 模型卡片
```
Ternary-Bonsai-2-27B-Abliterated-v2-PTQ1_0.gguf
Ternary-Bonsai-2-27B-Abliterated-v2-PTQ1_0.gguf
qwen35 · 5.54 GB
运行中 · http://127.0.0.1:8200/v1  (pid 14740)
                    [停止]  [删除]

上下文窗口（显存够约 68K，模型原生 256K）
[4K] [8K] [16K] [32K] [64K ✓] [自定义…]
模型运行中，改档位需重启后生效

思考    开启                    [ ● ]   关闭思考约省 80% token
视觉    开启                    [ ● ]   Ternary-Bonsai-2-27B-mmproj-Q8_0.gguf
```

早先还有一个「当前 / 设为当前」按钮，标的是插件自己记的 `currentId`。删掉了——真正的「当前模型」由 DSH 的模型选择器决定，这个标记只会让人以为是同一个东西。`currentId` 现在只用于 autoStart：记住最后一次启动的是哪个模型。

「省约 80% token」也只在不产生歧义时才出现：思考开启时提示关掉能省多少，已经关闭就不再显示。

档位是固定的九级，覆盖消费级显卡能到的全部范围：

```
4K  8K  16K  32K  64K  128K  256K  512K  1M
```

只列出**同时满足两个条件**的：不超过显存预算，不超过模型原生上限。所以 8 GB 卡上 27B 只显示到 64K，24 GB 卡上同一个模型能显示到 256K。

旁边还有「自定义…」，点开是个输入框，**单位为 K**：

```
[ 100 ] K   [确定] [取消]
```

自定义值走两道校验：

| 情况 | 行为 |
|---|---|
| 超过模型原生上限 | 拒绝，返回「超过模型原生上限 256K」 |
| 未超原生、但超显存预算 | 允许，附警告「超过显存预算（约 68K），多出的部分会溢出到共享内存，速度会明显下降」 |
| 两者都没超 | 直接保存 |

自定义值不在九级档位里，所以档位行会**额外生成一个高亮 chip** 显示当前值：

```
[4K] [8K] [16K] [32K] [64K] [80K ✓] [自定义…]
```

否则设完自定义后，那一排档位没有任何一个被选中，看不出当前用的是多少。

预算数字来自实际解析的模型头，不是估的。本机实测：`maxContext 68K / nativeCtx 256K / KV 18432 B/token`。

模型运行中改档位会提示「重启模型后生效」——`-c` 只在启动时生效。

### 视觉也要有常驻状态

预检卡片是一次性的，关掉之后就没有任何地方能看出视觉到底挂没挂。模型卡片里因此常驻一行，和「思考」同样的形状：

```
视觉        开启                    [ ● ]   Ternary-Bonsai-2-27B-mmproj-Q8_0.gguf
视觉        关闭                    [ ● ]   Ternary-Bonsai-2-27B-mmproj-Q8_0.gguf
视觉        无投影器                [   ]   （灰色，不可点）
```

三种状态分别对应：已挂载、找到了但没挂、目录里根本没有匹配的投影器。

切换会重新计算启动参数——投影器同时影响显存预算和可达的上下文档位，沿用旧缓存会让两个数字都不准。改完需要重启模型才生效。

`attachProjector` 现在按模型存在记录里，配置文件里的值只作为初始默认。

### 切换思考必须重启模型

`--reasoning off` 是 llama-server 的**启动参数**，进程起来后改不了。所以开关在运行中等于「停止 + 启动」：

| 模型状态 | 行为 |
|---|---|
| 运行中 | 重载模型（约 8 秒），界面显示「重启中…」，完成后提示「已重启模型」 |
| 未运行 | 只保存配置，**不会替你启动模型** |

重启必须**复用同一个端口**（`start` 的 `exactPort` 选项）。早期版本让它重新找空闲端口，结果是旧的还在退出、新的已经在别的端口起来，两个 llama-server 同时存在——占双份显存，注册的端点还指向第三个地址。

### 重启两个坑

**坑一：端口漂移产生第二个进程。** 重载走 `stop` → `start`，而 `start` 原本会在端口仍被占用时改找新端口。加上 `exactPort` 后它只等旧端口释放（最多 6 秒），等不到就报错取消，绝不换端口。

**坑二：旧进程的退出回调抹掉新进程的登记。**

```js
proc.once('exit', () => running.delete(id))   // 旧写法
```

重载时旧进程退出得比新进程登记晚一点，这行代码把**新**的登记删了，之后插件以为模型没在运行，思考开关于是返回「未运行，只保存」。改成只删自己那一条：

```js
proc.once('exit', () => {
  const current = running.get(id)
  if (current && current.proc === proc) running.delete(id)
})
```

修好后连续两次重载实测：

```
启动      8.3s   进程 1 个 @8200  health 200
切关闭    8.0s   进程 1 个 @8200  health 200
切开启    7.0s   进程 1 个 @8200  health 200
```

### 推理等级是立即生效的

和思考相反，档位不是启动参数——它随**每个请求**发送（`chat_template_kwargs.reasoning_effort`），所以改完下一条消息就生效，不用重启。

同一个进程内实测三档：

| 档位 | 推理字数 |
|---|---|
| low | 718 |
| medium | **216** |
| xhigh | 560 |

进程 pid 全程未变。

总结两者的差别：

| 设置 | 生效方式 |
|---|---|
| 上下文窗口 | 重启（`-c` 是启动参数） |
| 思考 | 重启（`--reasoning` 是启动参数） |
| 推理等级 | **立即**（每请求附带） |
| 视觉 | 重启（`--mmproj` 是启动参数） |

### 开关响应从 2 秒降到 100 毫秒

两个延迟叠在一起：

1. **`setThinking` 里 await 了重新注册**。写 profile patch 会让 llm-pi-ai 重建，一两秒。现在改成后台执行，先返回状态
2. **开关状态靠 5 秒轮询**。动作完成后没有立即重读，界面要等下一次 tick。现在 `act` 结束后立刻 `fetchState()`

实测：`setThinking` 从约 2 秒降到 **94~118 ms**。

### 开关为什么闪一下

有两层原因，都修了。

**第一层：开关渲染的是服务器的值。** 点下去到数据回来之间，`model.launch.disableThinking` 还是旧的，开关先弹回原位再翻过去。改用乐观更新：点下瞬间按用户想要的状态渲染，`fetchState()` 返回后交还真实数据。

**第二层：整行在重载期间被卸载。** 切思考会重写 provider 配置，llm-pi-ai 随之重载，那一瞬间模型目录里可能取不到这个 provider，组件 `return null`，整行连同开关消失再出现。

用 `useRef` 记住上一次匹配到的模型，短暂取不到时沿用；只有**确实选中了别的模型**才隐藏：

```js
const lastMatch = React.useRef(null)
if (matched) lastMatch.current = matched
if (current && !matched) return null   // 真的切走了
const model = matched ?? lastMatch.current
```

**第三层（截图抓到的那个）：注册异步导致的界面自相矛盾。** 我一度把「重新注册」改成后台执行，于是状态先存、注册慢一步，中间截图显示成「思考 开启」但「推理等级」已经消失。

现在改回 `await`。开关不会因此变慢——乐观更新已经让它瞬间响应；实测整个请求 282~350 ms。

### 关闭思考时，推理等级为什么还留着

它本该消失，我也实现过——关闭思考时把模型按「非推理模型」注册（`reasoningEfforts: false`），那一行就没了。

**但代价太大，已撤销。** 每次切换都要重写 provider 配置，触发 llm-pi-ai 重建、模型目录刷新，弹层组件在这一下被重新挂载。DSH 的关闭判定是：

```js
const closeOutside = event => {
  if (rootRef.current?.contains(event.target)) return
  if (menuRef.current?.contains(event.target)) return
  setOpen(false)
}
document.addEventListener(`mousedown`, closeOutside)
```

`menuRef` 指向的已经是新节点，你下一次点击的 `mousedown` 落在旧节点上，就被判成「点在外面」——弹层自己收回去。核心的「智能体」开关不写配置、不触发重建，所以永远不会这样。

现在方案：档位恒定声明，关闭思考后那一行仍在，但选了不生效（服务端不思考）。显示上不完美，换来弹层不再自己关闭、开关与行不再不同步。

### 这些行只在选中本地模型时出现
判断来源是 `modelDirectories` 服务：

```js
const current = dir.getSnapshot().current   // { provider, model }
const model = models.find(m => providerIdOf(m) === current.provider)
```

选着 DeepSeek 时这两行根本不存在，所以不存在「点了启动，启动的是哪个」的问题。

### 为什么「模型」「推理等级」去不掉

DSH 的 root pane 固定渲染三样，顺序写死：

```js
pane === 'root' && [
  <button onClick={drill('model')}>模型 …</button>,
  reasoning !== undefined && <button onClick={drill('effort')}>推理等级 …</button>,
  renderSlot('conversation.input.model.options', { locked, dismiss, reportFailure })
]
```

插件只能渲染第三部分。`renderSlot` 只传 `{locked, dismiss, reportFailure}`，不给 `drill`，所以子页只能替换自己那几行。

试过用 `position: fixed` 按弹层矩形盖上去，失败并已撤销：弹层背景不在容器自身的 `background-color` 上（取到的是透明），盖上去页面文字透出来，反而更糟。

### 换模型不用手动先关

8 GB 卡装不下两个 27B，`start` 会先停掉正在运行的其他本地模型，再启动目标模型，并返回 `displaced` 告知界面发生了切换。

## 端口终身固定

每个模型在**添加时**就分配端口并注册，之后不再变动：

```
添加 → 分配 8200 → 立即出现在模型菜单
启动 → 监听 8200
停止 → 8200 空着，注册保留
再启动 → 还是 8200
```

这样菜单条目不会因为停止而消失，也不会因为重启换了端口导致端点失效。

## 推理等级不是摆设，但默认会变成摆设

弹层里的「推理等级」由 DSH 渲染，**是否真的影响输出取决于模型配置怎么写**。不写的话它只是 UI 上的一行，选了也不会传到 llama-server。

### 这个模型的模板只认三个值

从 `/props` 读出的 chat template 里写死了：

```jinja
{%- set resolved_reasoning_effort = reasoning_effort | default('xhigh') %}
{%- if resolved_reasoning_effort not in ('xhigh', 'medium', 'low') %}
    {{- raise_exception('Unexpected reasoning effort ... Supported types are xhigh (default), medium, and low.') }}
{%- endif %}
```

实测各值的响应：

| 传给 llama-server | 结果 |
|---|---|
| 不传 | OK，推理 585 字 |
| `low` | OK，推理 518 字 |
| `medium` | OK，推理 **124** 字 |
| `xhigh` | OK，推理 282 字 |
| `high` | **HTTP 500** |
| `off` / `minimal` | **HTTP 500** |
| `enable_thinking: false` | OK，推理 **0** 字 |

所以直接把 DSH 的档位名发过去会炸——`high` 不在模板白名单里。

### 正确的接法

pi-ai 支持 `compat.thinkingFormat: chat-template`，把档位作为 **chat_template_kwargs** 传，而不是发 OpenAI 的 `reasoning_effort` 字段：

```yaml
compat:
  thinkingFormat: chat-template
  chatTemplateKwargs:
    reasoning_effort:
      $var: thinking.effort
reasoningEfforts:
  low: low
  medium: medium
  high: xhigh      # 档位名是 pi-ai 的，值才是模板认识的字面量
```

`$var: thinking.effort` 会解析成当前档位映射后的字符串。这样：

- 不选（Default）→ 不发任何参数 → 模板用默认 `xhigh`
- 选 Low → 发 `low`
- 选 Medium → 发 `medium`
- 选 High → 发 `xhigh`

`off` 故意不提供：裸 `off` 键在 YAML 1.1 里是布尔值，配置编辑器会把它写成 `false`，导致整行失效。

### 验证方法

选 Low 和 Medium 各问一句需要推理的问题，看 `reasoning_content` 长度。

**验证结论（已实测）**：参数确实传到了模型，但**对输出的影响很弱**。

用一个决定性实验证明它是通的：把 `high` 映射的线值临时改成模板不认识的 `__probe_invalid__`，通过 DSH 发起调用，llama-server 立刻报：

```
got exception: {"error":{"code":500,"message":"...raise_exception...
```

说明档位字符串确实一路传到了 chat template。改回 `xhigh` 后四次调用全部正常。

但同一提示下四档的生成 token 数**不单调**（默认 127 / low 238 / medium 145 / high 144），因为模板对档位只是往系统提示里插一句文字：

```
xhigh  → "Please think carefully through the task, validate key assumptions..."
low    → "Keep your thinking brief and focused, moving directly to the conclusion..."
medium → 什么都不插
```

这是软提示，模型不遵守。所以「推理等级」在链路上是通的，在效果上接近于无。

## 关闭思考才是硬开关

`llama-server` 有启动参数 `--reasoning [on|off|auto]`。插件把它做成了模型卡片里的一行，形状和「本地模型」一致——**开关亮 = 思考开着**：

```
思考        开启                  [ ● ]    省约 80% token
```

早先写成「已关闭思考」配一个亮着的开关，是双重否定，看起来像自相矛盾。改成以「思考」为主体、开关表示它开着，就没有歧义了。

关闭后启动参数追加 `--reasoning off`，实测：

| 状态 | 生成 token | 推理字数 |
|---|---|---|
| 开启思考 | 368 | 873 |
| **关闭思考** | **70** | **0** |

关闭思考期间四档 effort 都不会报错，推理始终为 0——服务端开关优先级高于模板变量。

### 代价：基础算数会错

关闭思考后问「9.11 和 9.9 哪个大」，模型答「9.11 更大」——错了。开启思考时它答对了。省 token 是真的，牺牲推理能力也是真的。

### 为什么档位里没有 Off

我试过了，做不出来。实测经过：

1. 加 `off: null` 到 `reasoningEfforts`。YAML 文本写出来是 `off: null`（不带引号），DSH 用 YAML 1.2 语义读到的是字符串 `off`，所以这一级确实注册成功了
2. 再配 `chatTemplateKwargs.enable_thinking: { $var: thinking.enabled }`，想让选 Off 时发 `enable_thinking: false`
3. 通过 DSH 实测五档：

| 档位 | 生成 token |
|---|---|
| 默认 | 122 |
| **off** | **305** |
| low | 304 |
| medium | 115 |
| high | 137 |

**off 和 low 一样，甚至比默认还多** —— 不但没关闭思考，反而更啰嗦。

原因在 pi-ai 的实现：

```js
if (value.$var === "thinking.enabled") { return !!reasoningEffort }
```

选 Off 时 `reasoningEffort` 是字符串 `"off"`，`!!"off"` 是 `true`，于是明确发出 `enable_thinking: true` —— 正好相反。

那能不能把 `off` 的线值设成 `none`？不行：`chat_template_kwargs.reasoning_effort = "none"` 会被模板拒绝（实测 HTTP 500），只有**顶层** `reasoning_effort: none` 才被 llama-server 特判为关闭。

结论：DSH 的档位体系传不到「关闭思考」，只有服务端 `--reasoning off` 行得通。所以档位保持 Default / Low / Medium / High 四档，关闭思考由模型卡片里的开关负责，两者职责分开。

### 关闭思考时，四个档位完全不生效

模板里那段是：

```jinja
if enable_thinking is undefined or enable_thinking is true
    ...插入档位提示...
```

`--reasoning off` 把 `enable_thinking` 压成 false，整段被跳过。实测四档都不报错、推理长度全为 0 —— 参数被接受但没有任何作用。

### 为什么不在 DSH 档位里做

`enable_thinking: false` 只能通过顶层 `reasoning_effort`（值 `none`）或 `chat_template_kwargs` 传，而 DSH 的档位体系要求一个 `off` 键名。裸 `off` 在 YAML 1.1 是布尔值，配置编辑器写回时会变成 `false` 并让整行 providers 失效——这个坑已经踩过一次。

放到启动参数上绕开了整条 YAML 链路，也更符合它的本质：这是服务端能力，不是模型档位。代价是改完要重启模型。

**注意缓存陷阱**：`buildArgv` 同时读 `launch.disableThinking` 和 `model.disableThinking`。缓存里的 `launch` 可能落后于记录，只读前者会导致「界面显示关闭、实际没加参数」。记录才是用户真正拨过的那个值。

| 键 | 默认 | 说明 |
|---|---|---|
| `serverExe` | 空 | llama-server 路径；空则不显示启动按钮 |
| `portStart` | 8200 | 端口起点，占用时递增 |
| `threads` | 8 | CPU 线程数 |
| `startupTimeoutMs` | 180000 | 等待就绪上限 |
| `attachProjector` | true | 自动挂载匹配的 mmproj |
| `autoStart` | false | DSH 启动时自动拉起当前模型 |

## 自动注册：为什么不需要手动填端点

`config-editor` 的文档写的是「只有被 profile 根 Include 唯一寻址的条目可编辑」——**不是只能改自己那一行**。`editor.entries()` 列出全部条目，找到 `llm-pi-ai` 直接改：

```js
const target = editor.entries().find((e) => e.options?.id === 'llm-pi-ai')
await editor.edit(target, (current) => ({
  ...current,
  providers: { ...current.providers, [providerId]: { ... } },
}))
```

写入后 Host 立刻认识这个 provider，**客户端不需要重启**就会出现在模型菜单里（实测：写入 → 打开菜单 → 已可见且可选中）。

停止模型时反向删除，避免菜单里留一个指向死端口的条目。

### 三处名字各司其职

| 位置 | 显示 | 原因 |
|---|---|---|
| 侧边栏入口 / 面板标题 | 「本地模型」 | 这是插件的名字，不是某个模型的名字 |
| 模型菜单的分组 | 「本地模型」 | 多个本地模型聚在一起 |
| 模型菜单里的条目 | 由文件名推导的可读名 | 装了不止一个模型时，靠它区分 |

条目不直接用文件名，也不统一叫「本地模型」：前者太长，后者在多模型时无法区分。

| 文件名 | 菜单里的名字 |
|---|---|
| `Ternary-Bonsai-2-27B-Abliterated-v2-PTQ1_0.gguf` | Ternary Bonsai 2 27B Abliterated v2（PTQ1_0） |
| `Qwen3-32B-Instruct-Q4_K_M.gguf` | Qwen3 32B Instruct（Q4_K_M） |

## 预留显存必须校准，不能拍百分比

第一版按显存的 12% 预留（983 MiB），结果推荐出 32768 上下文——**比实际能力少一半**。

实测标定：27B + 600 MB 投影器 + 64K q4_0 实际占用 7896 MiB，卡是 8188 MiB，即**只剩 292 MiB 却仍跑满速**。

所以：

- 平铺 700 MiB 预留，刚好让 65536 档位可达
- 用百分比是错的：桌面占用不随显卡大小变，8 GB 卡被扣掉一整档，24 GB 卡又白留

`RESERVE_MIB = 700` 复现了手工调好的配置。

## 一个 YAML 陷阱，会连坐整行配置

`off` 在 YAML 1.1 里是布尔值。把 `reasoningEfforts` 写成：

```yaml
reasoningEfforts:
  'off':        # 正确
  off:          # 被解析成 false
```

配置编辑器写回时**丢掉引号**，`off` 变成 `false`，得到 `{false: null, medium: ...}`。适配器拒绝这个 effort map，于是**整行 providers 全部失效**——不只是新加的那个。

对策：插件不再生成 `off` 键（只用 `medium`/`high`），并在写入时顺手清掉历史遗留的 `false` 键。

## 进程托管

`start` 做的事：读文件头 → 算推荐参数 → 找空闲端口（从 8200 起）→ 拉起 llama-server → 等 HTTP `/health` 返回 200 → 回写 `runtime: {pid, port}` 到清单。

`stop` 用 `taskkill /T /F` 整树终止，然后轮询端口直到释放。

**孤儿回收**：插件重载会丢掉子进程句柄但不会杀掉子进程。所以清单里记录 pid 和端口，下次加载时逐个检查——**先验证命令行里含 `llama-server` 和本模型的路径**，确认是我们的才杀，否则只清掉记录不动进程。

### 就绪判断不能用 TCP 连接

llama-server **先绑定监听端口，再加载权重**。所以 TCP `connect` 成功比模型可用早好几秒。第一版就栽在这里：启动 1.8 秒就报「成功」，实际显存才用了 110 MiB。

必须轮询 `GET /health` 返回 200 才算就绪。

## 视觉投影器的权衡

挂上 mmproj 会占掉约 600 MB 显存（8 GB 卡上），上下文因此从 **65536 掉到 32768**。

所以：

- 预检卡片**把投影器计入预算**，保证「卡片上写的」＝「实际启动的」
- 配置项 `attachProjector`（默认 `true`），纯文本使用设为 `false` 可拿回完整上下文
- 只挂**维度匹配**的投影器，不匹配的只报告不挂载

## 启动后怎么用

插件启动的模型监听 `http://127.0.0.1:8200/v1`（端口占用时递增）。在 DSH 的**设置 → 模型 → 添加自定义模型 API** 里填这个地址即可接入模型选择器。

自动写入 provider 配置需要改 `llm-pi-ai` 那一行，而插件的配置编辑器只能改自己的行，所以这一步留给用户手动完成。

## 实测数据（RTX 4060 Laptop 8 GB）

这些数字决定了推荐引擎的规则，不是猜的。

### 三种性能断崖

| 现象 | 数据 | 原因 |
|---|---|---|
| 任意层留在 CPU | `-ngl 64`(全) → 33 t/s；`-ngl 60`(4 层 CPU) → 15.7 t/s | 每 token 都要串行经过 CPU 层 |
| 显存溢出到共享内存 | q8_0 46K → 25.3 t/s（共享 +1009 MiB）；q8_0 64K → 12.2 t/s（共享 **+1672 MiB**） | 需求超上限，多出的部分经 PCIe 搬运 |
| 超过 KV 上限 | 启动直接失败 | — |

**关键**：专用显存读数在 7.9 GB 封顶（卡是 8188 MiB），所以「读数是 7911，看起来装得下」不能作为安全判据。要同时看共享显存增量。

### `--fit` 不可用

| 配置 | 专用显存 | 速度 |
|---|---|---|
| `--fit on` | 6024 MiB | 2.72 t/s |
| `--fit on --fit-target 128` | 7162 MiB | 3.39 t/s |
| 手动 `-ngl 99` | 7896 MiB | 31.33 t/s |

`--fit` **少用 1.9 GB 显存**并把层丢在 CPU。即使把安全余量压到 128 MiB、即使显式指定 q4_0 KV，仍然只有 3–4 t/s。原因未知（未读源码），但结论明确：**不能用来决定参数**。

### KV 类型选 q4_0

| 配置 | 上下文 | 显存 | 解码 | 预填充 |
|---|---|---|---|---|
| q4_0 | 65536 | 7865 MiB | 31.4 t/s | 668 t/s |
| q8_0 | 46080 | 7910 MiB | 33.6 t/s | 668 t/s |
| q8_0 | 65536 | 7911 MiB | **13.6 t/s** | **61 t/s** |

q4_0 在更大上下文下用更少显存、速度相当。q8_0 硬撑 64K 会掉进溢出断崖。

## 预检卡片

选文件后不直接添加，先读文件头并给出：

- 架构、大小、层数、**有 KV 的层数**、原生上下文
- 推荐上下文（落在标准档位 4K/8K/16K/32K/64K 上）、KV 类型、预计显存
- 发现的配套文件：视觉投影器（校验维度）、分片（校验完整性）、LoRA（只提示不挂载）
- 警告：放不下全部层、上下文低于原生上限、维度不匹配

## 三个解析陷阱

**① head_dim 取 `attention.key_length`**
不能用 `embedding_length / head_count`。本机模型按后者算出 213.3（非整数），实际是 256。

**② 混合架构的 KV 层数不是 `block_count`**
带 `full_attention_interval: 4` 的模型，64 层里只有 16 层有 KV。按 64 层算会高估 4 倍。

**③ 读元数据必须用缓冲**
词表有 24.8 万个字符串，逐条 `fh.read` 要 30 秒。改成 8 MB 分块缓冲后 **412 毫秒**，快 74 倍。

## 配套文件识别

文件名只作线索，**以文件头为准**（用户会重命名）：

| 类型 | 判据 | 行为 |
|---|---|---|
| 视觉投影器 | `general.architecture == clip` | 自动关联，并校验投影维度等于主模型 `embedding_length` |
| 分片 | `split.count` / `split.no` | 凑齐才允许启动，缺片拒绝 |
| LoRA | 文件名含 lora/adapter | 只提示，不默认挂载 |
| 嵌入模型 | `bert` / `nomic-bert` 等 | 拒绝并说明不能聊天 |
| 误选投影器 | `architecture == clip` | 拒绝并提示选主模型 |

## 为什么不用系统文件对话框

试过三条路，都走不通或不合适：

1. **Electron 的 `dialog`** — 插件里能 `import('electron')`，但拿到的模块只有 `default` 和 `module.exports` 两个键，`dialog` 是 `undefined`。Host 不在 Electron 主进程的上下文里。
2. **DSH 自带的目录选择器** — 只能选**目录**，不能选文件。
3. **`window.prompt`** — Electron 里返回 `null`，按钮会静默失效。

所以自己做了个文件浏览器，Host 侧用 `fs` 列目录，Client 侧渲染。好处是跨平台、零原生依赖，也正是 DSH 自己「browse 后端」的思路。

浏览器只显示两类条目：文件夹和 `.gguf` 文件。其他文件不显示，减少干扰。

## 实现要点（踩过的坑）

### 侧边栏面板要注册两个槽位

```js
ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
  name: 'sidebar.panellist', id: 'local-models', order: 5, label: '模型',
}, ModelsIcon))

ctx.slots.inject('main', () => ctx.slots.register({
  name: 'main', key: 'local-models',     // key，不是 id
}, LocalModelsPanel))
```

**`main` 用 `key:` 不是 `id:`。** 用 `id:` 时入口会出现，点击不打开页面，而且**不报错**。`main` 的 `key` 必须和侧边栏那条的 `id` 一致。

### Client 到 Host 走 HTTP 桥

`@Remote` 需要编译期代码生成，独立插件接入成本高。用 webServer 注册私有路由：

```js
export const inject = ['webServer']

ctx.webServer.register({ kind: 'exact', path: '/local-models/api', handler })
```

Client 侧 `fetch('/local-models/api', { method: 'POST' })`。

## 数据存哪

模型清单写在 `$DSH_HOME/local-models/models.json`，只记录路径和名称，不动模型文件本身。

```json
{
  "models": [
    { "id": "m_abc123", "path": "…\\Qwen3-27B.gguf", "name": "Qwen3-27B.gguf", "addedAt": 1796130000000 }
  ],
  "currentId": "m_abc123"
}
```

显示名直接取文件名，不额外让用户输入——多一个字段就多一次决策，而文件名本来就有意义。

## 接口

`POST /local-models/api`，请求体带 `op` 字段：

| op | 参数 | 说明 |
|---|---|---|
| `list` | — | 模型列表与当前选中 |
| `browse` | `path?` | 列目录。空 `path` 返回盘符（Windows）或 `/` |
| `inspect` | `path` | 解析文件并给出方案（骨架阶段返回占位值） |
| `add` | `path` | 注册模型；校验扩展名、存在性、重复 |
| `remove` | `id` | 移除记录 |
| `select` | `id` | 设为当前模型 |
| `status` / `start` / `stop` | — | 进程控制（骨架阶段未接入） |

`browse` 返回：

```json
{
  "ok": true,
  "path": "E:\\Bonsai\\models",
  "parent": "E:\\Bonsai",
  "home": "C:\\Users\\…",
  "entries": [
    { "name": "sub", "path": "…", "kind": "dir" },
    { "name": "m.gguf", "path": "…", "kind": "file", "size": 5946648928 }
  ]
}
```

`path` 为空时返回盘符列表（只列真实存在的盘），`parent` 为 `null` 表示已在根。

## 下一步

1. **GGUF 解析** — 读出架构、参数量、量化类型、原生上下文、层数
2. **推荐引擎** — 按硬件和模型算出上下文、KV 类型、GPU 层数
3. **进程托管** — 启动、停止、状态、孤儿进程回收
4. **模型市场** — 镜像检索与下载

## 推荐引擎的关键约束

这三条是实测得出的，直接决定算法：

**① 不能用 `--fit` 自动适配**
实测 8 GB 卡上开 `--fit` 后速度从 28 tok/s 掉到 0.6 tok/s，慢 47 倍。它只保证装得下，不保证跑得快。

**② head_dim 取 `attention.key_length`**
不能用 `embedding_length / head_count`。实测模型按后者算出 213.3（非整数），正确的是 256。

**③ 混合架构的 KV 层数不是 `block_count`**
带 `full_attention_interval` 的模型（如 Qwen3.5 混合架构），KV 只存在于部分层。实测 64 层里只有 16 层有 KV，按 64 层算会高估 4 倍。
