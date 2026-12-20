const React = require('react')
const { useState, useEffect, useRef } = React
const PANEL_ID = 'local-models'
const sizes = (n) =>
  n > 0
    ? n >= 2 ** 30
      ? (n / 2 ** 30).toFixed(2) + ' GiB'
      : Math.round(n / 2 ** 20) + ' MiB'
    : '—'
const k = (n) => (n ? +(n / 1024).toFixed(2) + 'K' : '—')
const title = (m) =>
  m.name
    .replace(/\.(gguf|basalt)$/i, '')
    .replace(/-\d{5}-of-\d{5}$/, '')
    .replace(/-mtp$/i, '')
    .replace(/[-_](?:P?T?Q|IQ|BF|F)\d[\w.]*$/i, '')
    .replace(/[-_]+/g, ' ')
const file = (p) => p?.split(/[\\/]/).pop()
const paths = {
  chevron: 'M9 5l7 7-7 7',
  plus: 'M12 5v14M5 12h14',
  start: 'M7 4l13 8-13 8Z',
  stop: 'M5 5h14v14H5z',
  chip: 'M5 5h14v14H5zM9 9h6v6H9zM9 2v3m6-3v3M9 19v3m6-3v3M2 9h3m-3 6h3m14-6h3m-3 6h3',
  cube: 'M12 2 3 7v10l9 5 9-5V7zM3 7l9 5 9-5M12 12v10',
  folder: 'M2 5h8l2 2h10v13H2z',
  refresh: 'M20 10a8 8 0 1 0-2 8M20 4v6h-6',
  copy: 'M8 8h12v13H8zM4 16H3V3h12v1',
  close: 'M5 5l14 14M5 19 19 5',
  down: 'M12 3v12m-5-5 5 5 5-5M4 16v5h16v-5',
  search: 'M17 10a7 7 0 1 1-14 0 7 7 0 1 1 14 0zm-2 5 6 6',
  log: 'M4 5h16v14H4zM7 9l3 3-3 3m6 0h4',
  back: 'M20 12H4m7-7-7 7 7 7',
  trash: 'M4 6h16M9 6V3h6v3M6 6l1 15h10l1-15M10 10v7m4-7v7',
}
function Icon({ name }) {
  return (
    <svg
      width="16"
      height="16"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d={paths[name]} />
    </svg>
  )
}
const ModelsIcon = () => <Icon name="cube" />
function Btn({ icon, kind = '', children, ...props }) {
  return (
    <button type="button" className={'lm-btn ' + kind} {...props}>
      {icon && <Icon name={icon} />}
      {children}
    </button>
  )
}
async function call(op, args = {}, signal) {
  try {
    const timeout = AbortSignal.timeout(
      ['start', 'benchmark', 'installCore', 'convertCore', 'compareCore'].includes(op)
        ? 3600000
        : ['snapshot', 'logs'].includes(op)
          ? 20000
          : 600000,
    )
    const r = await fetch('/local-models/api', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-local-models': '1' },
      body: JSON.stringify({ op, ...args }),
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    })
    if (!r.ok) throw Error('服务响应 HTTP ' + r.status)
    return await r.json()
  } catch (e) {
    return { ok: false, error: e.message }
  }
}
function useService() {
  const [data, set] = useState(null),
    [pendingContext, pending] = useState(null),
    [notice, say] = useState(null),
    [busy, working] = useState(''),
    [fail, error] = useState('')
  const serial = useRef(0),
    lock = useRef(false)
  async function refresh() {
    const tick = ++serial.current
    const r = await call('snapshot')
    if (tick !== serial.current) return
    error(r.ok ? '' : r.error)
    if (r.ok) set(r)
  }
  const fast =
    busy ||
    data?.benchmark ||
    data?.coreInfo?.task ||
    data?.coreSession ||
    data?.running[0]?.phase === 'loading' ||
    data?.jobs.some((j) => j.state === 'running')
  const interval = fast ? 1400 : data?.running.length ? 3000 : 6000
  useEffect(() => {
    let cancelled = false,
      timer
    async function poll() {
      const start = Date.now()
      if (!document.hidden) await refresh()
      if (!cancelled) timer = setTimeout(poll, Math.max(500, interval - (Date.now() - start)))
    }
    poll()
    return () => {
      cancelled = true
      clearTimeout(timer)
      serial.current++
    }
  }, [interval])
  async function act(op, args, text) {
    if (lock.current && !['stop', 'stopCore'].includes(op)) return
    lock.current = true
    working(op)
    if (op === 'setContext') pending(args)
    say(null)
    const r = await call(op, args)
    // Budget warnings belong to the selected model's current readout, not
    // a global notice that would survive a card switch or a newer sample.
    const warning = ['setContext', 'configure'].includes(op) ? r.registerError : r.warning
    const msg = r.error || warning || text
    if (msg || r.generated) say({ msg, key: r.generated, warn: !r.ok || !!warning })
    await refresh()
    if (op === 'setContext') pending(null)
    working('')
    lock.current = false
    return r
  }
  return { data, notice, say, busy, act, refresh, fail, pendingContext }
}
function Copy({ value }) {
  const [label, set] = useState('')
  return (
    <Btn
      icon="copy"
      kind="plain"
      title="复制"
      aria-label="复制"
      onClick={async () => {
        try {
          await navigator.clipboard.writeText(value)
          set('已复制')
        } catch {
          set('请手动复制')
        }
        setTimeout(() => set(''), 1800)
      }}
    >
      {label}
    </Btn>
  )
}
function Notice({ service: s }) {
  const n = s.notice
  return (
    <>
      {s.fail && (
        <div className="alert warn">
          {s.fail} <Btn onClick={s.refresh}>重试</Btn>
        </div>
      )}
      {n && (
        <div className={'alert ' + (n.warn ? 'warn' : '')} role="status">
          <div className="grow">
            {n.msg}
            {n.key && (
              <div>
                密钥仅显示一次，请保存
                <br />
                <code>{n.key}</code>
                <Copy value={n.key} />
              </div>
            )}
          </div>
          <Btn icon="close" kind="plain" aria-label="关闭" onClick={() => s.say(null)} />
        </div>
      )}
    </>
  )
}
function Toggle({ text, checked, disabled, onChange, hint }) {
  return (
    <button
      type="button"
      className="toggle"
      role="switch"
      aria-checked={!!checked}
      disabled={disabled}
      onClick={() => onChange(!checked)}
    >
      <div className="grow">
        {text}
        {hint && <small>{hint}</small>}
      </div>
      <span />
    </button>
  )
}
function UsageRow({ label, sample, kind }) {
  const { usedMiB, totalMiB, freeMiB } = sample || {}
  const valid = Number.isFinite(usedMiB) && totalMiB > 0
  return (
    <div className={'usage ' + kind}>
      <span>{label}</span>
      {valid ? (
        <>
          <b>
            {(usedMiB / 1024).toFixed(2)} / {(totalMiB / 1024).toFixed(2)} GiB
          </b>
          <meter min="0" max={totalMiB} value={usedMiB} aria-label={label + '已用'} />
          <small>
            {freeMiB != null && '可用 ' + (freeMiB === 0 ? '0 MiB' : sizes(freeMiB * 2 ** 20))}
          </small>
        </>
      ) : (
        <small className="unavailable">
          {kind === 'ram' && sample === undefined ? '请完全退出并重开 Harness' : '暂时无法读取'}
        </small>
      )}
    </div>
  )
}
function Memory({ hw }) {
  if (!hw) return null
  const sampledAt = hw.ram?.sampledAt ?? hw.sampledAt
  return (
    <div className="hardware">
      <div className="flex device">
        <Icon name="chip" />
        <div>
          <b>{hw.name}</b>
          <small>
            整机用量{sampledAt ? ' · ' + new Date(sampledAt).toLocaleTimeString() + ' 更新' : ''}
          </small>
        </div>
      </div>
      <div className="counters">
        {hw.backend !== 'cpu' && <UsageRow label="整卡显存" sample={hw} kind="vram" />}
        <UsageRow label="系统内存" sample={hw.ram} kind="ram" />
      </div>
    </div>
  )
}
function contextSuffix(n, plan, live, previewing = false) {
  if (!previewing && live?.phase === 'ready' && n === plan.contextSize) return ' · 运行中'
  return ''
}
function State({ live }) {
  return (
    <span className={'state ' + (live?.phase || '')}>
      <i />
      {{ loading: '加载中', ready: '运行中', stopping: '停止中' }[live?.phase] || '已停止'}
    </span>
  )
}
function engineFor(d, m) {
  const info = d.modelEngines?.[m.id]
  const selected = info?.selected ?? m.launch?.engine ?? 'llama'
  const options = info?.options ?? [
    {
      id: selected,
      name: engineName(selected),
      available: !!d.serverExe,
      window: m.launch?.contextSize,
    },
  ]
  const choice = options.find((o) => o.id === selected)
  const core = d.coreSession?.id === m.id ? d.coreSession : null
  const live = core
    ? {
        ...core,
        phase: core.ready ? 'ready' : 'loading',
        endpoint: 'http://127.0.0.1:' + core.port + '/v1',
      }
    : d.running.find((x) => x.id === m.id)
  return {
    selected,
    options,
    choice,
    core,
    live,
    managed: !!m.preferredCore || !!core,
    copy: d.coreInfo?.items.find((i) => i.id === 'ninfer')?.copies?.[m.id],
  }
}

function EnginePicker({ s, m }) {
  const d = s.data
  const { selected, choice, options, core, live, managed, copy } = engineFor(d, m)
  const converting = selected === 'ninfer' && !copy?.ready
  const busy = !!(s.busy || d.benchmark || d.coreInfo?.task)
  const current = d.coreSession || d.running[0]
  const needStop = !!(!live && current && (managed || d.coreSession))
  const cancel = live?.phase === 'loading'
  async function start() {
    if (live) return s.act(core ? 'stopCore' : 'stop', { id: m.id }, '模型已停止')
    if (current && !confirm('将停止当前模型并启动 ' + title(m) + '，继续吗？')) return
    if (
      converting &&
      !confirm(
        '首次使用 NInfer 需要生成文本副本，约占 ' +
          sizes(copy?.size || m.sizeBytes) +
          '。保留原模型，转换完成后自动启动。继续吗？',
      )
    )
      return
    await s.act(
      'start',
      { id: m.id, engine: selected, prepare: converting },
      '已启动，可在对话中选择这个模型',
    )
  }
  return (
    <div className="engine-picker">
      <div className="flex">
        <label className="grow">
          推理引擎
          <select
            aria-label="推理引擎"
            value={selected}
            disabled={!!live || busy || m.missing}
            onChange={async (e) => {
              const engine = e.target.value
              const r = await s.act('setEngine', { id: m.id, engine })
              if (r?.ok) s.updateForm(m.id, {}, false)
            }}
          >
            {options.map((o) => (
              <option key={o.id} value={o.id} disabled={!o.available}>
                {o.name}
                {o.available ? '' : ' · ' + o.reason}
              </option>
            ))}
          </select>
        </label>
        {!live && !choice?.available ? (
          <Btn kind="primary" icon="down" onClick={() => s.go('engines')}>
            去安装
          </Btn>
        ) : (
          <Btn
            kind={live ? '' : 'primary'}
            icon={live ? 'stop' : 'start'}
            disabled={!cancel && (busy || needStop || (!live && m.missing))}
            onClick={start}
          >
            {cancel ? '取消启动' : live ? '停止模型' : current ? '切换并启动' : '启动模型'}
          </Btn>
        )}
      </div>
      <div className="flex">
        <small className="grow">
          {needStop
            ? '请先停止正在运行的模型'
            : live
              ? (core?.stage || '') +
                (core ? ' · ' + core.source + ' · ' : '') +
                k(core?.contextSize || choice?.window) +
                ' 上下文'
              : !choice?.available
                ? '请选择可用引擎或前往安装'
                : converting
                  ? '首次启动会生成约 ' + sizes(copy?.size || m.sizeBytes) + ' 的文本副本'
                  : '上下文 ' +
                    k(choice.window) +
                    (managed ? ' · 仅文本' : m.launch?.mmproj ? ' · 支持图片' : '')}
        </small>
        {!live && choice?.available && (
          <Btn kind="link" onClick={() => s.go('engines')}>
            管理引擎
          </Btn>
        )}
      </div>
    </div>
  )
}

function ManagedSettings({ s, m }) {
  const d = s.data
  const { selected, choice, core, copy } = engineFor(d, m)
  const task = d.coreInfo?.task
  return (
    <section>
      <details>
        <summary>高级设置</summary>
        <label>
          上下文窗口
          <select
            value={m.coreWindows?.[selected] ?? 'auto'}
            disabled={!!(s.busy || core || task)}
            onChange={(e) =>
              s.act('setCoreWindow', {
                id: m.id,
                core: selected,
                contextSize: e.target.value === 'auto' ? null : Number(e.target.value),
              })
            }
          >
            <option value="auto">自动</option>
            {[2, 4, 8, 16, 32, 64, 128]
              .filter((n) => !m.contextTrain || n * 1024 <= m.contextTrain)
              .map((n) => (
                <option key={n} value={n * 1024}>
                  {n}K
                </option>
              ))}
          </select>
        </label>
        {selected === 'ninfer' && copy?.ready && (
          <>
            <p>文本副本</p>
            <code>{copy.file}</code>
            {!core && (
              <Btn
                disabled={
                  !!(s.busy || task || d.running.length || d.coreSession || !choice?.available)
                }
                onClick={() =>
                  s.act(
                    'compareCore',
                    { modelId: m.id, contextSize: choice.window },
                    '本次已使用通过实测的最快引擎',
                  )
                }
              >
                对比并启动最快
              </Btn>
            )}
          </>
        )}
        {core?.ready && (
          <Btn disabled={!!s.busy} onClick={() => s.act('testCore', {}, '测速完成')}>
            测速
          </Btn>
        )}
        {core?.comparison?.map((r) => (
          <small key={r.core}>
            {r.name} · {r.error || r.tps.toFixed(1) + ' 词元/秒'}
          </small>
        ))}
        {core?.measurement && <Measurements row={core.measurement} />}
      </details>
    </section>
  )
}

const perfModes = {
  manual: '手动 / 专家',
  smart: '智能',
  speed: '极速',
  long: '长上下文',
  light: '低占用',
}
const rate = (n) => (Number.isFinite(n) ? n.toFixed(1) : '—')
const secs = (n) => (Number.isFinite(n) ? (n / 1000).toFixed(2) + ' s' : '—')
const engineName = (x) => (x === 'tandem' ? 'tandem.cpp' : 'llama.cpp')
function Measurements({ row }) {
  return (
    <div className="speed-grid">
      <div>
        <small>输入 t/s</small>
        <b>{rate(row?.pp)}</b>
      </div>
      <div>
        <small>生成 t/s</small>
        <b>{rate(row?.tps)}</b>
      </div>
      <div>
        <small>{row?.firstMs ? '首字等待' : '输入耗时'}</small>
        <b>{secs(row?.firstMs ?? row?.promptMs)}</b>
      </div>
      {row?.loadMs != null ? (
        <div>
          <small>加载用时</small>
          <b>{secs(row.loadMs)}</b>
        </div>
      ) : (
        <div>
          <small>输出 token</small>
          <b>{row?.output ?? '—'}</b>
        </div>
      )}
    </div>
  )
}
function BenchPanel({ m, s, live, dirty }) {
  const task = s.data.benchmark
  const running = task?.id === m.id
  const report = m.bench
  const stale = report && report.key !== m.launch?.benchKey
  const [open, expand] = useState(false)
  const rows = running ? task.rows : report?.rows
  const mode = m.mode || 'manual'
  const used = m.launch?.tuned
  const row = report?.rows?.find((x) => x.label === used)
  const enabled = !(dirty || s.busy || s.data.running.length || s.data.coreSession || task)
  async function run() {
    if (
      !confirm(
        '将用本机模型依次测试不同配置，可能需要几分钟。仅发送固定的测试题，不使用聊天记录。完成后保留手动参数，可在性能模式中选择结果。',
      )
    )
      return
    expand(true)
    await s.act('benchmark', { id: m.id }, '本机跑分完成')
  }
  return (
    <div className="perf">
      <div className="flex">
        <div className="grow">
          <b>
            {engineName(m.launch?.engine)} · {perfModes[mode]}
          </b>
          <small>
            {m.launch?.tuningNote ||
              (used
                ? used + ' · ' + k(m.launch.contextSize)
                : live
                  ? '当前会话'
                  : report
                    ? stale
                      ? '参数已变更，请重新跑分'
                      : '已保存本机结果'
                    : '比较首字、速度和内存峰值')}
          </small>
        </div>
        {live?.phase === 'ready' && (
          <Btn
            disabled={!!s.busy}
            onClick={() => {
              if (confirm('将向当前本机模型发送三道测试题，可能短暂占用推理资源。继续吗？'))
                s.act('quickTest', { id: m.id }, '测速完成')
            }}
          >
            {s.busy === 'quickTest' ? '测速中…' : '当前测速'}
          </Btn>
        )}
        {running ? (
          <Btn
            onClick={async () => {
              await call('cancelBenchmark', { id: m.id })
              await s.refresh()
            }}
          >
            取消跑分
          </Btn>
        ) : (
          !live && (
            <Btn
              disabled={!enabled}
              onClick={run}
              title={
                dirty
                  ? '请先保存参数'
                  : s.data.running.length
                    ? '请先停止运行中的模型'
                    : '本机性能测试'
              }
            >
              {report ? '重新跑分' : '一键跑分'}
            </Btn>
          )
        )}
      </div>
      {running && (
        <div role="status">
          <progress max={task.total || 1} value={task.rows.length} />
          <small>
            {task.index ? task.index + '/' + task.total + ' · ' + task.label + ' · ' : ''}
            {task.stage}
          </small>
        </div>
      )}
      {live?.phase === 'ready' && (
        <>
          {live.timing ? (
            <>
              <Measurements row={live.timing} />
              <small>
                {live.timing.progress != null
                  ? '输入处理中 · ' + Math.round(live.timing.progress * 100) + '%'
                  : '最近一轮 · 服务日志统计'}
              </small>
            </>
          ) : (
            <small>等待服务返回本轮速度数据</small>
          )}
          {live.test && (
            <details>
              <summary>当前配置测速 · 首字 {secs(live.test.firstMs)}</summary>
              <Measurements row={live.test} />
              <small>本次测速 · 输入 {live.test.input} tokens</small>
            </details>
          )}
          {!live.test && row?.ok && (
            <small>
              跑分首字 {secs(row.firstMs)} · 输入 {row.input} tokens
            </small>
          )}
        </>
      )}
      {rows?.length > 0 && (
        <details open={open} onToggle={(e) => expand(e.currentTarget.open)}>
          <summary>查看跑分结果 · {rows.length} 组</summary>
          {!running && (
            <small>
              {new Date(report.at).toLocaleString()} · {stale ? '历史配置' : '本机测试'}
            </small>
          )}
          {rows.map((r) => (
            <div key={r.label} className="score">
              <div className="flex">
                <b className="grow">
                  {r.label} · {k(r.contextSize)}
                </b>
                <small>
                  {!r.ok ? '未通过' : r.unstable ? '偏慢，未推荐' : '已通过 ' + r.quality + '/3'}
                </small>
              </div>
              {r.ok ? (
                <>
                  <Measurements row={r} />
                  <small>
                    {engineName(r.options.engine)} · {r.options.kvType} ·{' '}
                    {r.options.speculative ? 'MTP ×' + r.options.drafts : 'MTP 关'} · {r.input}{' '}
                    tokens
                  </small>
                  <small>
                    整机采样峰值　{r.peakGpu ? '显存 ' + sizes(r.peakGpu * 2 ** 20) + '　' : ''}内存{' '}
                    {sizes(r.peakRam * 2 ** 20)}
                  </small>
                </>
              ) : (
                <small>{r.error}</small>
              )}
            </div>
          ))}
          <small>
            首字和输入取检索题，生成速度综合代码与检索题。校验检查算术、函数签名和标记召回，不代表综合能力。
          </small>
        </details>
      )}
    </div>
  )
}
function Expert({ s, m, v, plan, change }) {
  const [caps, setCaps] = useState()
  const e = v.engine === 'auto' ? plan.engine : v.engine
  const help = caps?.[e || 'llama']
  const pick = (key, label, values, unit = '') => (
    <label>
      {label}
      <select
        disabled={!!s.busy}
        value={v[key]}
        onChange={(e) => change({ [key]: Number(e.target.value) })}
      >
        {values.map((x) => (
          <option key={x} value={x}>
            {x ? x + unit : '默认'}
          </option>
        ))}
      </select>
    </label>
  )
  return (
    <details
      className="expert"
      onToggle={(e) => {
        if (e.currentTarget.open && !caps) call('engines').then(setCaps)
      }}
    >
      <summary>专家参数</summary>
      <div className="fields">
        {pick('threads', 'CPU 线程', [0, 2, 4, 6, 8, 12, 16, 24, 32])}
        {pick('batch', '单会话批大小', [0, 128, 256, 512, 1024, 2048])}
        {plan.hasDraftHead && v.speculative && pick('drafts', '每步草稿数', [1, 2, 3, 4])}
        {plan.hasDraftHead &&
          v.speculative &&
          (help?.window || v.draftWindow > 0) &&
          pick('draftWindow', '草稿窗口', [0, 4096, 8192, 16384, 32768])}
      </div>
      <small>
        默认沿用引擎配置。指定批大小时使用单会话，微批上限 128。
        {help?.pq ? '当前引擎支持 PQ2_0M。' : ''}
      </small>
    </details>
  )
}
const coreHints = {
  llama: '通用 GGUF · 推荐',
  tandem: '部分大型 MoE 模型',
  strata: 'Qwen3.6 35B、Ornith',
  poly: '多架构 GGUF',
  basalt: 'Ada 显卡 · .basalt',
  ninfer: 'Bonsai 27B · 纯文本',
}
function CoreRow({ s, item, pending, caps, open, toggle }) {
  const { data: d } = s
  const id = item.id
  const info = d.coreInfo
  const task = info.task?.id === id ? info.task : null
  const locked = !!(s.busy || info.task || d.coreSession || d.benchmark)
  const inUse = !!d.running.length || !!d.stale?.length
  const updating = locked || pending || info.checking || inUse
  const native = item.native,
    available = item.ready || item.usingOriginal
  const engine = caps?.[id]
  const ninfer = id === 'ninfer'
  const label = !item.ready
    ? item.current
      ? '修复'
      : item.usingOriginal
        ? '下载并切换'
        : '下载安装'
    : item.update
      ? '更新'
      : ''
  const active = d.coreSession?.core === id
  const status = item.usingOriginal
    ? '使用本机版'
    : !item.ready
      ? item.current
        ? '文件不完整'
        : '未安装'
      : item.update
        ? '有更新'
        : item.latest
          ? '已是最新'
          : '已安装'
  function install() {
    const extra = native
      ? '已包含所需依赖。安装成功后自动使用下载版。' +
        (item.original ? '原文件会保留，可随时切回。' : '')
      : id === 'strata'
        ? ''
        : ninfer
          ? '另含转换器、分词器及独立 Python 依赖，请预留 8 GiB。'
          : '另含服务代码、独立 Python 及依赖' + (item.extra ? '和 CUDA 运行库' : '') + '。'
    if (
      !confirm(
        label +
          ' ' +
          item.name +
          ' ' +
          item.latest +
          '？\n优先通过国内镜像下载，校验后执行命令行自检。引擎包 ' +
          sizes(item.size) +
          '。' +
          extra +
          '\n安装位置 ' +
          info.root +
          '\n不下载模型，不启动桌面或浏览器。',
      )
    )
      return
    s.act(
      'installCore',
      { core: id, key: item.key },
      item.name + ' 已启用，请在「已安装」中选择模型',
    )
  }
  const match = d.models.some((m) =>
    d.modelEngines?.[m.id]?.options.some((o) => o.id === id && o.available),
  )
  const running =
    active || d.running.some((r) => d.models.find((m) => m.id === r.id)?.launch?.engine === id)
  const issue = item.blocked || item.error
  const stage = active
    ? d.coreSession.stage
    : running
      ? '运行中'
      : task
        ? '处理中'
        : item.blocked
          ? '不支持'
          : item.error && !item.latest && !available && !item.current
            ? '检查失败'
            : status
  const features =
    engine?.available &&
    [engine.mtp && 'MTP', engine.window && '独立草稿窗口', engine.pq && 'PQ2_0M']
      .filter(Boolean)
      .join(' · ')
  const summaryId = 'engine-info-' + id
  return (
    <div className="core-row">
      <div className="core-line">
        <button
          type="button"
          className="core-toggle"
          aria-expanded={open}
          aria-controls={summaryId}
          onClick={toggle}
          title={issue || '查看版本和适用模型'}
        >
          <span className="core-name">
            <Icon name="chevron" />
            <b>{item.name}</b>
          </span>
          <span className="core-hint">{coreHints[id] || item.models}</span>
          <span
            className={
              'state ' +
              (task
                ? 'loading'
                : running
                  ? 'ready'
                  : item.blocked || (item.error && !item.latest && !available)
                    ? 'core-issue'
                    : available
                      ? 'ready'
                      : '')
            }
          >
            <i />
            {stage}
          </span>
        </button>
        <div className="core-action">
          {task ? (
            <Btn onClick={() => call('cancelCore')}>取消</Btn>
          ) : label && !item.blocked ? (
            <Btn
              icon="down"
              kind="primary"
              disabled={updating || !item.latest || !info.root}
              onClick={install}
            >
              {label}
            </Btn>
          ) : available && match && !item.blocked ? (
            <Btn kind="link" onClick={() => s.go('library')}>
              去选模型
            </Btn>
          ) : (
            <Btn kind="plain" aria-expanded={open} aria-controls={summaryId} onClick={toggle}>
              {open ? '收起' : '详情'}
            </Btn>
          )}
        </div>
      </div>
      {task && (
        <div className="core-progress" role="status">
          <small>
            {task.stage}
            {task.done
              ? ' · ' + sizes(task.done) + (task.total ? ' / ' + sizes(task.total) : '')
              : ''}
          </small>
          <progress max={task.total || 1} value={task.total ? task.done : undefined} />
        </div>
      )}
      <div id={summaryId} className="core-detail" hidden={!open}>
        {item.blocked && <small className="core-issue">{item.blocked}</small>}
        {item.error && item.error !== item.blocked && (
          <small className="core-issue">{item.error}</small>
        )}
        <small>{item.models}</small>
        <small>
          {item.repo}
          {features ? ' · ' + features : ''}
        </small>
        {item.current && <small>下载版　{item.current}</small>}
        {item.latest && label && (
          <small>
            可下载　{item.latest} · {sizes(item.size)}
          </small>
        )}
        {item.original && <small>本机版　{item.original}</small>}
        {item.dir && <small>安装位置　{item.dir}</small>}
        <div className="flex">
          {available && !match && !item.blocked && (
            <Btn kind="link" onClick={() => s.go('add')}>
              添加模型
            </Btn>
          )}
          {item.original && item.ready && (
            <Btn
              disabled={updating}
              onClick={() =>
                s.act(
                  'switchNative',
                  { core: id, external: !item.usingOriginal },
                  item.usingOriginal ? '已使用下载版' : '已恢复本机版',
                )
              }
            >
              {item.usingOriginal ? '使用下载版' : '切回本机版'}
            </Btn>
          )}
          {item.previous && (
            <Btn
              disabled={updating}
              title={item.previous}
              onClick={() =>
                confirm('切换到 ' + item.previous + '？') &&
                s.act('rollbackCore', { core: id }, '已切换版本')
              }
            >
              回退
            </Btn>
          )}
        </div>
      </div>
    </div>
  )
}

function CoreList({ s, caps }) {
  const [expanded, expand] = useState(null)
  const [pending, wait] = useState(false)
  const info = s.data.coreInfo
  async function check(force) {
    wait(true)
    const r = await call('checkCores', { force })
    if (!r.ok) s.say({ msg: r.error, warn: true })
    await s.refresh()
    wait(false)
  }
  useEffect(() => {
    if (info && !info.error && !info.task) check(false)
  }, [])
  if (info?.error) return <section role="alert">{info.error}</section>
  if (!info) return <section>请重新启动 Harness 加载引擎管理功能。</section>
  return (
    <section className="core-list">
      <div className="flex core-head">
        <h3 className="grow">推理引擎</h3>
        <Btn
          icon="refresh"
          disabled={pending || info.checking || !!info.task}
          onClick={() => check(true)}
        >
          {pending || info.checking ? '检查中…' : '检查更新'}
        </Btn>
      </div>

      {(s.data.running.length > 0 ||
        s.data.stale?.length > 0 ||
        s.data.coreSession ||
        s.data.benchmark) && (
        <small className="core-note">请先停止模型或跑分，再安装或切换引擎。</small>
      )}
      {info.items.map((item) => (
        <CoreRow
          key={item.id}
          s={s}
          item={item}
          pending={pending}
          caps={caps}
          open={expanded === item.id}
          toggle={() => expand((old) => (old === item.id ? null : item.id))}
        />
      ))}
      <details className="engine-footer">
        <summary>
          国内镜像优先 · 自动切换
          {!pending && !info.checking && info.items.some((i) => i.error) && (
            <span className="core-issue">　部分版本检查失败，点引擎名查看</span>
          )}
        </summary>
        <small>
          检查更新和下载都会自动换源，最后尝试官方源。新版本需核对官方校验信息。部分依赖来自 PyPI 和
          Hugging Face。
        </small>
        <small>{info.root ? '安装目录　' + info.root : '请先在模型市场设置本机下载目录'}</small>
        {info.at > 0 && <small>上次检查　{new Date(info.at).toLocaleString()}</small>}
      </details>
    </section>
  )
}
function CoreSession({ s }) {
  const m = s.data.coreSession
  if (!m) return null
  return (
    <div className="perf">
      <div className="flex">
        <div className="grow">
          <b>
            {m.source} · {m.stage}
          </b>
          <small>
            {m.name} · {k(m.contextSize)}
          </small>
        </div>
        {m.ready && (
          <Btn disabled={!!s.busy} onClick={() => s.act('testCore', {}, '测速完成')}>
            测速
          </Btn>
        )}
        <Btn icon="stop" onClick={() => s.act('stopCore', {}, '已停止引擎')}>
          {m.ready ? '停止' : '取消启动'}
        </Btn>
      </div>
      {m.comparison?.map((r) => (
        <small key={r.core}>
          {r.name} ·{' '}
          {r.error || r.tps.toFixed(1) + ' 词元/秒 · 首字 ' + Math.round(r.firstMs) + ' ms'}
        </small>
      ))}
      {m.measurement && <Measurements row={m.measurement} />}
    </div>
  )
}

function Connections({ s }) {
  const { data: d } = s
  const [source, setSource] = useState('Strata'),
    [port, setPort] = useState('8080'),
    [id, setId] = useState(''),
    [ids, setIds] = useState([]),
    [context, setContext] = useState(''),
    [caps, show] = useState(null),
    [error, fail] = useState(''),
    [loading, wait] = useState(false)
  useEffect(() => {
    let active = true
    call('engines').then((r) => {
      if (active) show(r)
    })
    return () => {
      active = false
    }
  }, [d.serverExe, d.tandemExe])
  async function find() {
    wait(true)
    fail('')
    setId('')
    setIds([])
    const r = await call('discover', { port: Number(port) })
    wait(false)
    if (!r.ok) return fail('未连接。请检查服务和端口。' + r.error)
    setIds(r.ids)
    setId(r.ids[0])
  }
  return (
    <div className="panel engines">
      <CoreList s={s} caps={caps} />
      <section className="manual-connect">
        <details>
          <summary>高级 · 手动接入其他本机服务</summary>
          <small>
            仅接入已加载模型、只监听 127.0.0.1 的 OpenAI 兼容服务。插件不传递密钥，
            请保留对外服务的认证。断开连接不会停止外部程序。
          </small>
          <div className="fields">
            <label>
              引擎名称
              <select value={source} disabled={loading} onChange={(e) => setSource(e.target.value)}>
                {d.sources?.map((n) => (
                  <option key={n}>{n}</option>
                ))}
              </select>
            </label>
            <label>
              本机端口
              <input
                value={port}
                type="number"
                min="1024"
                max="65535"
                disabled={loading}
                onChange={(e) => {
                  setPort(e.target.value)
                  setId('')
                  setIds([])
                }}
              />
            </label>
          </div>
          <Btn disabled={!!s.busy || loading} onClick={find} icon="search">
            {loading ? '检测中…' : '检测模型'}
          </Btn>
          {error && <p role="alert">{error}</p>}
          {!!ids.length && (
            <>
              <div className="fields">
                <label>
                  服务模型
                  <select value={id} onChange={(e) => setId(e.target.value)}>
                    {ids.map((n) => (
                      <option key={n}>{n}</option>
                    ))}
                  </select>
                </label>
                <label>
                  实际上下文（K）
                  <input
                    type="number"
                    min=".5"
                    step=".5"
                    max="1024"
                    value={context}
                    placeholder="按外部引擎实际设置填写"
                    onChange={(e) => setContext(e.target.value)}
                  />
                </label>
              </div>
              <Btn
                kind="primary"
                disabled={!!s.busy || !id || !(Number(context) >= 0.5)}
                onClick={async () => {
                  const r = await s.act(
                    'attach',
                    {
                      source,
                      port: Number(port),
                      remoteId: id,
                      contextSize: Number(context) * 1024,
                    },
                    '已接入对话模型菜单',
                  )
                  if (r?.ok) {
                    setId('')
                    setIds([])
                  }
                }}
              >
                接入对话
              </Btn>
            </>
          )}
        </details>
      </section>
      {d.connections?.map((c) => (
        <section key={c.id}>
          <div className="flex">
            <div className="grow">
              <b>
                {c.source} · {c.name}
              </b>
              <small>
                127.0.0.1:{c.port} · {k(c.launch.contextSize)} · {c.remoteId}
              </small>
            </div>
            <Btn
              disabled={!!s.busy}
              onClick={() => s.act('checkExternal', { id: c.id }, '测速完成')}
            >
              测速
            </Btn>
            <Btn
              kind="plain"
              disabled={!!s.busy}
              onClick={() => s.act('detach', { id: c.id }, '已断开，外部服务保持运行')}
            >
              断开
            </Btn>
          </div>
          {c.measurement && (
            <>
              <Measurements row={c.measurement} />
              <small>
                {c.measurement.estimated ? '按流式用量和耗时估算，输入含首字开销 · ' : ''}
                {new Date(c.measurement.at).toLocaleString()}
              </small>
            </>
          )}
          {d.syncErrors[c.id] && <small>{d.syncErrors[c.id]}</small>}
        </section>
      ))}
    </div>
  )
}

const emptyDraft = {}
function Settings({ s, m, live }) {
  const p = m.launch || {}
  const id = m.id
  const saving = s.pendingContext?.id === id
  const defaults = {
    contextSize: saving ? s.pendingContext.contextSize : (m.contextSize ?? null),
    kvType: m.kvType || 'q4_0',
    mode: m.mode || 'manual',
    engine: m.engine || 'auto',
    threads: m.threads || 0,
    batch: m.batch || 0,
    drafts: m.drafts || 1,
    draftWindow: m.draftWindow || 0,
    attachProjector: !!p.mmproj,
    disableThinking: !!(m.disableThinking ?? p.disableThinking),
    speculative: m.speculative ?? p.manualSpeculative ?? !!p.speculative,
    label: m.archLabel || '',
  }
  const { draft = emptyDraft, custom = false } = s.forms[id] || {}
  const edit = (next, isCustom = custom) => s.updateForm(id, next, isCustom)
  const v = { ...defaults, ...draft }
  const change = (patch, isCustom = custom) => {
    setPreview(null)
    edit({ ...draft, mode: 'manual', ...patch }, isCustom)
  }
  function chooseContext(value) {
    if (value === 'custom') {
      change({ contextSize: plan.contextSize || 4096 }, true)
      return
    }
    const contextSize = value === 'auto' ? null : Number(value)
    if (live) {
      change({ contextSize }, false)
      return
    }
    // Submit from the event handler. Switching cards can unmount Settings
    // before a delayed preview fires, but the panel owns the write.
    const rest = { ...draft }
    delete rest.contextSize
    edit(rest, false)
    setPreview(null)
    if (contextSize !== (m.contextSize ?? null))
      void s.act('setContext', { id, contextSize, onlyIfStopped: true })
  }
  const dirty = Object.keys(draft).some((key) => defaults[key] !== draft[key])
  const [preview, setPreview] = useState(null)
  useEffect(() => {
    setPreview(null)
    if (!dirty || saving) return
    let active = true
    const timer = setTimeout(async () => {
      const r = await call('preview', { id, ...draft })
      if (active) setPreview(r)
    }, 250)
    return () => {
      active = false
      clearTimeout(timer)
    }
  }, [draft, dirty, saving, id, m.contextSize])
  const plan = preview?.plan || p
  const invalid =
    preview &&
    (!preview.ok ||
      !plan.contextSize ||
      (v.mode === 'manual' && draft.speculative && !plan.speculative) ||
      (v.mode !== 'manual' && !plan.tuned))
  const opts = [
    ...new Set([
      ...(p.tiers || [4096, 8192, 16384, 32768]),
      ...(defaults.contextSize ? [defaults.contextSize] : []),
    ]),
  ].sort((a, b) => a - b)
  const hw = s.data.hardware
  const ready = live?.phase === 'ready'
  const planning = !ready || (dirty && preview?.plan)
  const warnings = (plan.warnings || []).filter((message) => message !== plan.budgetWarning)
  const showEstimate = planning && plan.estimatedVramBytes > 0
  const warn = saving
    ? ''
    : preview?.error ||
      plan.tuningNote ||
      warnings.join(' ') ||
      (!plan.contextSize ? '暂无启动参数' : '')
  return (
    <section>
      <div className="flex">
        <h3 className="grow">启动参数</h3>
        {dirty && (
          <Btn kind="plain" onClick={() => edit({}, false)}>
            还原
          </Btn>
        )}
      </div>
      <BenchPanel s={s} m={m} live={live} dirty={dirty} />
      <label className="perf-mode">
        性能模式
        <select
          value={v.mode}
          disabled={!!s.busy}
          onChange={(e) => change({ mode: e.target.value })}
        >
          {Object.entries(perfModes).map(([key, label]) => {
            const pick = m.bench?.key === p.benchKey ? m.bench?.picks?.[key] : null
            return (
              <option
                key={key}
                value={key}
                disabled={
                  key !== 'manual' &&
                  (!pick ||
                    Object.keys(draft).some((k) => k !== 'mode' && draft[k] !== defaults[k]))
                }
              >
                {label}
                {key === 'manual' ? '' : pick ? ' · ' + pick : ' · 需跑分'}
              </option>
            )
          })}
        </select>
      </label>
      {v.mode !== 'manual' && (plan.tuned || plan.tuningNote) && (
        <small>
          {plan.tuned
            ? engineName(plan.engine) +
              ' · ' +
              k(plan.contextSize) +
              ' · ' +
              plan.kvType +
              (plan.speculative ? ' · MTP ×' + plan.drafts : ' · MTP 关闭')
            : plan.tuningNote}
          。手动修改参数会退出实测模式。
        </small>
      )}
      {v.mode !== 'manual' && (
        <small>
          {
            {
              smart: '综合首字、输入和生成用时，按约 2K 输入、128 输出排序。',
              speed: '优先选择实测生成速度最高的配置。',
              long: '在通过测试的配置中优先选择较长窗口，不改变手动上下文。',
              light: '优先降低整卡显存峰值，CPU 模式比较系统内存。',
            }[v.mode]
          }
        </small>
      )}
      {plan.hybrid && (
        <small>
          tandem.cpp 自动分配显存、内存与磁盘缓存，上下文自动档最高 16K。请实测可用速度。
        </small>
      )}
      <div className="fields">
        <label>
          上下文窗口
          <select
            disabled={!!s.busy}
            value={custom ? 'custom' : (v.contextSize ?? 'auto')}
            onChange={(e) => chooseContext(e.target.value)}
          >
            <option value="auto">自动 · {k(plan.recommended)}</option>
            {opts.map((n) => (
              <option key={n} value={n}>
                {k(n)}
                {contextSuffix(n, plan, live, dirty)}
              </option>
            ))}
            <option value="custom">自定义 K</option>
          </select>
          <small role="status">
            {saving
              ? '正在保存上下文…'
              : live
                ? '保存并重启后生效'
                : custom
                  ? '请点击保存参数'
                  : '选择后自动保存'}
          </small>
          {custom && (
            <input
              type="number"
              min=".5"
              step=".5"
              aria-label="自定义上下文 K"
              value={v.contextSize / 1024 || ''}
              onChange={(e) => change({ contextSize: Math.round(+e.target.value * 1024) })}
            />
          )}
        </label>
        <label>
          KV 缓存精度
          <select
            value={v.mode === 'manual' ? v.kvType : plan.kvType || v.kvType}
            onChange={(e) => change({ kvType: e.target.value })}
          >
            {[
              'q4_0',
              'q8_0',
              'f16',
              ...((!plan.hybrid && s.data.supportsPQ) ||
              v.kvType === 'pq2_0m' ||
              plan.kvType === 'pq2_0m'
                ? ['pq2_0m']
                : []),
            ].map((x) => (
              <option key={x}>{x}</option>
            ))}
          </select>
        </label>
      </div>
      {showEstimate && (
        <div className="estimate prediction flex">
          <div className="grow">
            {live && dirty ? '重启后模型预计占用' : '模型预计占用'}
            {hw?.backend === 'cpu' || plan.gpuLayers === 0 ? '内存' : '显存'}{' '}
            {sizes(plan.estimatedVramBytes)}
            <small>
              自动 {k(plan.recommended)} · 权重及视觉 {sizes(plan.weightsBytes)} · KV{' '}
              {sizes(plan.estimatedVramBytes - plan.weightsBytes)}
            </small>
          </div>
          {v.contextSize !== null && (
            <Btn kind="link" disabled={!!s.busy} onClick={() => chooseContext('auto')}>
              使用自动值
            </Btn>
          )}
        </div>
      )}
      {warn && <div className="alert warn">{warn}</div>}
      <Toggle
        text="思考模式"
        checked={!v.disableThinking}
        onChange={(x) => change({ disableThinking: !x })}
      />
      <Toggle
        text="视觉输入"
        hint={file(plan.mmprojAvailable) || '未找到匹配的投影器'}
        checked={v.attachProjector}
        disabled={!plan.mmprojAvailable}
        onChange={(x) => change({ attachProjector: x })}
      />
      {p.hasDraftHead && !plan.hybrid && (
        <Toggle
          text="MTP 投机解码"
          checked={v.mode === 'manual' ? v.speculative : !!plan.speculative}
          onChange={(x) => change({ speculative: x })}
        />
      )}
      {v.mode === 'manual' && <Expert s={s} m={m} v={v} plan={plan} change={change} />}
      {dirty && (
        <div className="save">
          <Btn
            kind="primary"
            disabled={!!s.busy || !preview || !!invalid}
            onClick={async () => {
              const r = await s.act(
                'configure',
                { id, ...draft },
                live ? '设置已应用，模型已重启' : '设置已保存',
              )
              if (r?.ok) {
                edit({}, false)
              }
            }}
          >
            {s.busy ? '正在处理…' : live ? '保存并重启一次' : '保存参数'}
          </Btn>
        </div>
      )}
    </section>
  )
}

function Details({ s, m }) {
  const { data: d } = s
  const id = m.id,
    { live, core, managed } = engineFor(d, m),
    p = m.launch || {}
  const [log, setLog] = useState(null),
    [label, setLabel] = useState(m.archLabel || '')
  async function logs() {
    const r = await call('logs', { id })
    setLog(r.text || '还没有可读的启动日志')
  }
  const lan = (enable, regenerateKey = false) => {
    if (
      enable &&
      !regenerateKey &&
      !confirm('将在所有网卡上监听，局域网设备可通过密钥调用。仅在可信网络中启用。继续吗？')
    )
      return
    if (regenerateKey && !confirm('旧密钥会失效，确定重置？')) return
    s.act('setLan', { id, enable, regenerateKey }, enable ? '已启用局域网访问' : '局域网访问已关闭')
  }
  return (
    <div className="panel">
      <section>
        <div className="flex">
          <State live={live} />
          <small className="grow">
            {live?.readyAt
              ? '启动用时 ' + ((live.readyAt - live.since) / 1000).toFixed(1) + ' 秒'
              : ''}
          </small>
        </div>
        <h2>{title(m)}</h2>

        <EnginePicker s={s} m={m} />
        <details className="model-info">
          <summary>模型信息</summary>
          <small className="path" title={m.path}>
            {m.name}
          </small>
          <div className="facts">
            {[
              ['文件大小', sizes(m.sizeBytes)],
              ['原生上下文', k(m.contextTrain)],
              ['GPU 层数', managed || p.hybrid ? '自动' : (p.gpuLayers ?? '—')],
              ['端口', core?.port ?? (managed ? '自动' : m.port)],
            ].map(([a, b]) => (
              <div key={a}>
                <small>{a}</small>
                <b>{b}</b>
              </div>
            ))}
          </div>
          {live?.phase === 'ready' && (
            <div className="flex endpoint">
              <code className="grow">{live.endpoint}</code>
              <Copy value={live.endpoint} />
            </div>
          )}
        </details>
        {(m.missing || (!managed && d.launchFailures[id])) && (
          <div className="alert warn">
            {m.missing ? '模型文件不存在，请检查路径。' : d.launchFailures[id]}
            <Btn kind="link" onClick={logs}>
              查看日志
            </Btn>
          </div>
        )}
        {d.syncErrors[id] && (
          <div className="alert warn">
            {d.syncErrors[id]}
            <Btn kind="link" onClick={() => s.act('sync', { id }, '同步成功')}>
              重新同步
            </Btn>
          </div>
        )}
        {log !== null && (
          <>
            <div className="flex">
              <b className="grow">最近日志</b>
              <Btn icon="refresh" title="刷新日志" onClick={logs} />
              <Btn icon="close" title="关闭日志" onClick={() => setLog(null)} />
            </div>
            <pre
              ref={(el) => {
                if (el) el.scrollTop = el.scrollHeight
              }}
            >
              {log}
            </pre>
          </>
        )}
      </section>
      {managed ? (
        <ManagedSettings s={s} m={m} />
      ) : (
        <section>
          <details className="advanced-settings">
            <summary>高级设置</summary>
            <Settings s={s} m={m} live={live} />
            <section>
              <Toggle
                text="局域网访问"
                hint={m.lanAccess ? '密钥 ' + d.apiKeys[id] : '仅本机 · 127.0.0.1'}
                checked={m.lanAccess}
                disabled={!!s.busy}
                onChange={(x) => lan(x)}
              />
              {m.lanAccess && (
                <>
                  {d.lanAddresses.map((ip) => {
                    const value = 'http://' + ip + ':' + m.port + '/v1'
                    return (
                      <div key={ip}>
                        <code>{value}</code>
                        <Copy value={value} />
                      </div>
                    )
                  })}
                  <Btn onClick={() => lan(true, true)}>重置密钥</Btn>
                </>
              )}
            </section>
          </details>
        </section>
      )}
      <section>
        <details>
          <summary>文件与服务</summary>
          <p>模型路径</p>
          <code>{m.path}</code>
          <Copy value={m.path} />
          {!managed && (
            <>
              <p>{engineName(p.engine)}</p>
              <code>{(p.engine === 'tandem' ? d.tandemExe : d.serverExe) || '未找到'}</code>
            </>
          )}
          <p>架构别名</p>
          <div className="flex">
            <input
              placeholder={m.architecture}
              value={label}
              onChange={(e) => setLabel(e.target.value)}
            />
            <Btn onClick={() => s.act('setArchLabel', { id, label }, '已保存')}>保存</Btn>
          </div>
          <div className="flex bottom">
            {!managed && (
              <Btn
                icon="log"
                kind="plain"
                onClick={async () => {
                  await logs()
                  document.querySelector('.lm .panel')?.scrollIntoView({ block: 'start' })
                }}
              >
                服务日志
              </Btn>
            )}
            <div className="grow" />
            <Btn
              icon="trash"
              kind="plain danger"
              disabled={!!s.busy || !!core}
              onClick={() => {
                if (confirm('从列表移除 ' + title(m) + '？运行中的服务会停止，磁盘文件将保留。'))
                  s.act('remove', { id }, '已从列表移除')
              }}
            >
              移除模型
            </Btn>
          </div>
        </details>
      </section>
    </div>
  )
}
function Library({ s, active, choose, add }) {
  const [q, search] = useState('')
  const d = s.data
  const m =
    d.models.find((x) => x.id === active) ||
    d.models.find((x) => x.id === (d.coreSession?.id || d.running[0]?.id || d.currentId)) ||
    d.models[0]
  if (!m)
    return (
      <div className="empty">
        <Icon name="cube" />
        <h2>添加第一个本地模型</h2>
        <p>选择已有的 GGUF 或 .basalt 文件，或去模型市场下载。</p>
        <Btn kind="primary" icon="folder" onClick={add}>
          选择文件
        </Btn>
      </div>
    )
  return (
    <div className="workspace">
      <aside>
        <div className="flex">
          <h3 className="grow">模型库 · {d.models.length}</h3>
          <Btn title="刷新状态" kind="plain" icon="refresh" onClick={s.refresh} />
        </div>
        {d.models.length > 4 && (
          <input placeholder="筛选模型" value={q} onChange={(e) => search(e.target.value)} />
        )}
        {d.models
          .filter((x) => x.name.toLowerCase().includes(q.toLowerCase()))
          .map((x) => {
            const { live, core, choice } = engineFor(d, x)
            return (
              <button
                type="button"
                className="model"
                key={x.id}
                aria-pressed={m.id === x.id}
                title={x.path}
                onClick={() => choose(x.id)}
              >
                <div className="flex">
                  <Icon name="cube" />
                  <span className="grow">{x.archLabel || x.architecture}</span>
                  {x.missing ? '文件缺失' : <State live={live} />}
                </div>
                <strong>{title(x)}</strong>
                <small>
                  {sizes(x.sizeBytes)} · {core?.source || choice?.name} ·{' '}
                  {k(core?.contextSize || choice?.window)}
                </small>
              </button>
            )
          })}
      </aside>
      <Details key={m.id} s={s} m={m} />
    </div>
  )
}
function Importer({ s, done }) {
  const [dir, show] = useState(null),
    [path, set] = useState(''),
    [preview, info] = useState(null),
    [loading, wait] = useState(false),
    [error, fail] = useState('')
  const serial = useRef(0)
  async function open(p, inspect = false, attachProjector) {
    const id = ++serial.current
    wait(true)
    fail('')
    info(null)
    set(p)
    const r = await call(inspect ? 'inspect' : 'browse', { path: p, attachProjector, models: true })
    if (serial.current !== id) return
    wait(false)
    if (!r.ok) fail(r.error)
    else if (inspect) info(r)
    else show(r)
  }
  useEffect(() => {
    const p = s.data.models[0]?.path
    open(p ? p.slice(0, p.lastIndexOf(file(p))) : '')
  }, [])
  const plan = preview?.plan
  return (
    <div className="panel">
      <section>
        <div className="flex">
          <h2 className="grow">添加本地模型</h2>
          <Btn icon="close" title="取消添加" onClick={() => done()} />
        </div>
        <form
          className="flex"
          onSubmit={(e) => {
            e.preventDefault()
            const p = path.trim().replace(/^"|"$/g, '')
            open(p, /\.(gguf|basalt)$/i.test(p))
          }}
        >
          <input
            aria-label="文件路径"
            placeholder="粘贴文件或文件夹路径"
            value={path}
            onChange={(e) => {
              set(e.target.value)
              info(null)
              serial.current++
              wait(false)
            }}
          />
          <Btn type="submit" kind="primary">
            打开
          </Btn>
        </form>
        {error && <div className="alert warn">{error}</div>}
        {loading ? (
          <p>正在读取…</p>
        ) : preview ? (
          <>
            <h3>{file(path)}</h3>
            {preview.format === 'basalt' ? (
              <p>Basalt-Ada · {sizes(preview.info.sizeBytes)}</p>
            ) : (
              <>
                <p>
                  {preview.info.architecture} · {sizes(preview.info.sizeBytes)} ·{' '}
                  {preview.info.layerCount} 层 · 原生 {k(preview.info.contextTrain)}
                </p>
                <p>
                  自动上下文 {k(plan.contextSize)}　模型预计占用 {sizes(plan.estimatedVramBytes)}
                </p>
                {plan.mmprojAvailable && (
                  <Toggle
                    text="视觉输入"
                    hint={file(plan.mmprojAvailable)}
                    checked={!!plan.mmproj}
                    onChange={(x) => open(path, true, x)}
                  />
                )}
                {[...plan.warnings, ...preview.companions.problems].map((x, i) => (
                  <div key={i} className="alert warn">
                    {x}
                  </div>
                ))}
              </>
            )}
            <div className="flex bottom">
              <Btn onClick={() => open(dir?.path || '')}>重新选择</Btn>
              <Btn
                kind="primary"
                disabled={!!s.busy}
                onClick={async () => {
                  if (preview.alreadyAdded) return done(preview.alreadyAdded)
                  const r = await s.act(
                    'add',
                    { path, attachProjector: !!plan?.mmproj },
                    '已加入模型库',
                  )
                  if (r?.ok) done(r.id)
                }}
              >
                {preview.alreadyAdded ? '查看已有模型' : '确认添加'}
              </Btn>
            </div>
          </>
        ) : (
          <>
            <div className="flex bottom">
              <Btn icon="back" disabled={!dir?.path} onClick={() => open(dir?.parent || '')}>
                上一级
              </Btn>
              <Btn onClick={() => open('')}>根目录</Btn>
              <Btn onClick={() => open(dir.home)} disabled={!dir}>
                用户目录
              </Btn>
              <Btn onClick={() => open(s.data.downloadDir || s.data.modelsDir)}>下载目录</Btn>
            </div>
            {dir?.entries.map((x) => (
              <Btn
                key={x.path}
                kind="item"
                icon={x.kind === 'dir' ? 'folder' : 'cube'}
                onClick={() => open(x.path, x.kind === 'file')}
              >
                <span className="grow">{x.name}</span>
                {x.size ? sizes(x.size) : '›'}
              </Btn>
            ))}
            {dir && !dir.entries.length && <p>此处没有模型文件或子目录</p>}
          </>
        )}
      </section>
    </div>
  )
}
function DownloadFolder({ s, close }) {
  const { downloadDir, defaultDownloadDir } = s.data
  const [path, setPath] = useState(downloadDir || ''),
    [dir, setDir] = useState(null),
    [loading, setLoading] = useState(false),
    [error, setError] = useState('')
  const serial = useRef(0)
  function edit(value) {
    serial.current++
    setPath(value)
    setDir(null)
    setLoading(false)
    setError('')
  }
  async function browse(path) {
    const value = path.trim().replace(/^"|"$/g, '')
    edit(value)
    const id = serial.current
    setLoading(true)
    const result = await call('browse', { path: value, directoriesOnly: true })
    if (id !== serial.current) return
    setLoading(false)
    if (result.ok) setDir(result)
    else setError(result.error)
  }
  useEffect(() => {
    browse(downloadDir && downloadDir !== defaultDownloadDir ? downloadDir : '')
    return () => {
      serial.current++
    }
  }, [])
  const folders = dir?.entries.filter((x) => x.kind === 'dir')
  return (
    <div className="dir-picker">
      <form
        className="flex"
        onSubmit={(e) => {
          e.preventDefault()
          browse(path)
        }}
      >
        <input
          aria-label="下载目录路径"
          placeholder="粘贴完整路径，或选择下方文件夹"
          value={path}
          onChange={(e) => edit(e.target.value)}
          disabled={!!s.busy}
        />
        <Btn type="submit" disabled={!!s.busy}>
          打开
        </Btn>
      </form>
      <div className="flex dir-actions">
        <Btn kind="link" onClick={() => browse('')}>
          所有磁盘
        </Btn>
        <Btn kind="link" disabled={!dir?.path} onClick={() => browse(dir.parent || '')}>
          上一级
        </Btn>
        <Btn kind="link" onClick={() => edit(defaultDownloadDir)}>
          恢复默认
        </Btn>
      </div>
      {loading && <small>正在读取文件夹…</small>}
      {error && <small role="alert">{error}</small>}
      {dir && (
        <div className="folders" key={dir.path}>
          {folders.map((x) => (
            <Btn icon="folder" kind="plain" key={x.path} onClick={() => browse(x.path)}>
              {x.name}
            </Btn>
          ))}
          {!folders.length && <small>没有子文件夹，可以直接使用当前目录。</small>}
        </div>
      )}
      <small>保存时会创建不存在的文件夹。已下载的文件和现有任务保留在原位置。</small>
      <div className="flex dir-actions">
        <div className="grow" />
        <Btn disabled={!!s.busy} onClick={close}>
          取消
        </Btn>
        <Btn
          kind="primary"
          disabled={!path.trim() || loading || !!s.busy}
          onClick={async () => {
            const result = await s.act('setDownloadDir', { path }, '下载目录已保存')
            if (result?.ok) close()
          }}
        >
          保存目录
        </Btn>
      </div>
    </div>
  )
}
const initialSearch = { query: '', sort: 'downloads' }
function Market({ s }) {
  const [picking, pick] = useState(false)
  const [query, setQuery] = useState(''),
    [search, setSearch] = useState(initialSearch),
    [results, list] = useState([]),
    [repo, view] = useState(null),
    [pending, wait] = useState(true),
    [error, fail] = useState(''),
    [filter, find] = useState('')
  // Only a submitted query, a sort change or a repository click may start
  // a request. Hardware samples and download progress never reset the list.
  useEffect(() => {
    const controller = new AbortController()
    const { signal } = controller
    wait(true)
    fail('')
    find('')
    if (!search.repo) list([])
    const request = search.repo
      ? call('hfFiles', { repo: search.repo }, signal)
      : call('hfSearch', search, signal)
    request.then((r) => {
      if (signal.aborted) return
      if (!r.ok) fail(r.error)
      else if (search.repo) view(r)
      else {
        list(r.results)
        if (!r.results.length) fail('未找到匹配仓库')
      }
      wait(false)
    })
    return () => controller.abort()
  }, [search])
  function submit(sort = search.sort, text = query) {
    setSearch({ query: text.trim(), sort })
  }
  const download = ({ file, bytes, sha256 }) =>
    s.act('downloadFile', { repo: repo.repo, file, bytes, sha256 }, '下载已开始')
  return (
    <div className="panel">
      <section className="download-location">
        <div className="flex">
          <Icon name="folder" />
          <div className="grow">
            <b>下载目录</b>
            <small>
              {s.data.downloadDir || s.data.directoryError || '请重启 Harness 以启用自定义目录'}
            </small>
          </div>
          {!picking && (
            <Btn disabled={!s.data.defaultDownloadDir || !!s.busy} onClick={() => pick(true)}>
              更改目录
            </Btn>
          )}
        </div>
        {picking && <DownloadFolder s={s} close={() => pick(false)} />}
      </section>
      {s.data.jobs.length > 0 && (
        <section>
          <h3>下载任务</h3>
          {s.data.jobs.map((j) => (
            <div key={j.alias} className="job">
              <b>{j.file}</b>
              <div className="flex">
                <small className="grow">
                  {
                    {
                      done: '已完成',
                      running: '下载中',
                      registering: '正在登记',
                      error: '失败',
                      cancelled: '已取消',
                    }[j.state]
                  }{' '}
                  · {sizes(j.received)} / {sizes(j.total)} · {j.source}
                </small>
                {j.state === 'running' && (
                  <Btn onClick={() => s.act('downloadCancel', { alias: j.alias })}>取消</Btn>
                )}
                {['cancelled', 'error'].includes(j.state) && (
                  <Btn onClick={() => s.act('downloadResume', { alias: j.alias })}>继续</Btn>
                )}
              </div>
              {j.state === 'running' && (
                <progress max={j.total || 1} value={j.total ? j.received : undefined} />
              )}
              {j.error && <small>{j.error}</small>}
              <small>
                {j.target}
                {j.state === 'done' && <Copy value={j.target} />}
              </small>
            </div>
          ))}
        </section>
      )}
      <section>
        {repo ? (
          <>
            <Btn icon="back" kind="plain" onClick={() => view(null)}>
              返回搜索
            </Btn>
            <h3>{repo.repo}</h3>
            <input
              placeholder="按量化或文件名筛选"
              value={filter}
              onChange={(e) => find(e.target.value)}
            />
            {repo.files
              .filter((f) => f.file.toLowerCase().includes(filter.toLowerCase()))
              .map((f) => (
                <div className="flex job" key={f.file}>
                  <div className="grow">
                    {f.file}
                    <small>{sizes(f.bytes)}</small>
                  </div>
                  <Btn
                    icon="down"
                    disabled={
                      picking ||
                      !s.data.downloadDir ||
                      !!s.busy ||
                      s.data.jobs.some(
                        (j) =>
                          j.alias === repo.repo + '/' + f.file &&
                          ['running', 'done'].includes(j.state),
                      )
                    }
                    onClick={() => download(f)}
                  >
                    下载
                  </Btn>
                </div>
              ))}
            {!repo.files.length && <p>此仓库没有可下载的 GGUF 文件</p>}
          </>
        ) : (
          <>
            <h3>Hugging Face · GGUF</h3>
            <form
              className="flex search"
              onSubmit={(e) => {
                e.preventDefault()
                submit()
              }}
            >
              <input
                type="search"
                aria-label="搜索模型或作者"
                placeholder="搜索模型或作者"
                value={query}
                onChange={(e) => {
                  const text = e.target.value
                  setQuery(text)
                  if (!text && search.query) submit(search.sort, '')
                }}
              />
              <select
                aria-label="排序方式"
                value={search.sort}
                onChange={(e) => submit(e.target.value)}
              >
                <option value="downloads">下载量</option>
                <option value="likes">点赞数</option>
                <option value="lastModified">最近更新</option>
              </select>
              <Btn icon="search" type="submit" kind="primary">
                搜索
              </Btn>
            </form>
            {pending && <p role="status">正在查询…</p>}
            {results.map((x) => (
              <Btn
                kind="item"
                key={x.repo}
                icon="cube"
                disabled={pending}
                onClick={() => setSearch({ ...search, repo: x.repo })}
              >
                <div className="grow">
                  {x.repo}
                  <small>
                    {Number(x.downloads).toLocaleString()} 次下载 · {x.likes} 赞
                  </small>
                </div>
                ›
              </Btn>
            ))}
          </>
        )}
        {error && <p className="alert warn">{error}</p>}
      </section>
    </div>
  )
}
function LocalModelsPanel() {
  const service = useService(),
    [forms, setForms] = useState({}),
    [tab, go] = useState('library'),
    [active, choose] = useState(null)
  const s = {
    ...service,
    go,
    forms,
    updateForm(id, draft, custom) {
      setForms((old) => ({ ...old, [id]: { draft, custom } }))
    },
  }
  return (
    <div className="lm">
      <style>{css}</style>
      <main>
        <div className="flex">
          <h1 className="grow">本地模型</h1>
          <Btn icon="plus" kind="primary" disabled={!s.data} onClick={() => go('add')}>
            添加模型
          </Btn>
        </div>
        <div className="tabs">
          {[
            ['library', '已安装'],
            ['market', '模型市场'],
            ['engines', '引擎'],
          ].map(([id, name]) => (
            <Btn key={id} aria-pressed={tab === id} onClick={() => go(id)}>
              {name}
            </Btn>
          ))}
        </div>
        <Notice service={s} />
        {!s.data ? (
          !s.fail && <p>正在读取模型…</p>
        ) : (
          <>
            {tab !== 'engines' && <Memory hw={s.data.hardware} />}
            {(tab !== 'library' ||
              !s.data.models.some((x) => x.id === s.data.coreSession?.id) ||
              (active && active !== s.data.coreSession?.id)) && <CoreSession s={s} />}
            {tab !== 'engines' && s.data.coreInfo?.task && (
              <div className="perf">
                <div className="flex">
                  <span className="grow">
                    {s.data.coreInfo.task.stage}{' '}
                    {s.data.coreInfo.task.done ? sizes(s.data.coreInfo.task.done) : ''}
                  </span>
                  <Btn onClick={() => call('cancelCore')}>取消</Btn>
                </div>
                <progress
                  max={s.data.coreInfo.task.total || 1}
                  value={s.data.coreInfo.task.total ? s.data.coreInfo.task.done : undefined}
                />
              </div>
            )}
            {!s.data.serverExe &&
              !s.data.models.length &&
              tab === 'library' &&
              !s.data.coreSession && (
                <div className="alert warn">
                  {s.data.tandemExe ? '需要运行普通 GGUF 模型？' : '还没有安装通用推理引擎。'}{' '}
                  <Btn kind="primary" icon="down" onClick={() => go('engines')}>
                    去安装 llama.cpp
                  </Btn>
                </div>
              )}
            {tab === 'engines' ? (
              <Connections s={s} />
            ) : tab === 'library' ? (
              <Library s={s} active={active} choose={choose} add={() => go('add')} />
            ) : tab === 'market' ? (
              <Market s={s} />
            ) : (
              <Importer
                s={s}
                done={(id) => {
                  if (id) choose(id)
                  go('library')
                }}
              />
            )}
          </>
        )}
      </main>
    </div>
  )
}
const plugin = {
  inject: ['slots'],
  apply(ctx) {
    ctx.slots.inject('sidebar.panellist', () =>
      ctx.slots.register(
        {
          name: 'sidebar.panellist',
          id: PANEL_ID,
          order: 5,
          label: '本地模型',
        },
        ModelsIcon,
      ),
    )

    // `main` is a keyed slot; its key must match the panel id above.
    ctx.slots.inject('main', () =>
      ctx.slots.register(
        {
          name: 'main',
          key: PANEL_ID,
        },
        LocalModelsPanel,
      ),
    )
  },
}
