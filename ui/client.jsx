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
  m.display?.label ||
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
  chat: 'M5 4h14a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H9l-6 4V6a2 2 0 0 1 2-2ZM8 9h8M8 13h5',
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
      [
        'start',
        'launchSelected',
        'benchmark',
        'installCore',
        'convertCore',
        'compareCore',
        'useComparison',
      ].includes(op)
        ? 3600000
        : op === 'snapshot'
          ? 60000
          : op === 'logs'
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
    [launching, launch] = useState(null),
    [fail, error] = useState('')
  const serial = useRef(0),
    lock = useRef(false)
  useEffect(() => {
    if (!notice || notice.warn || notice.key) return
    const timer = setTimeout(() => say(null), 4200)
    return () => clearTimeout(timer)
  }, [notice])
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
    if (op === 'launchSelected') launch({ ...args, since: Date.now() })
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
    if (op === 'launchSelected') launch(null)
    working('')
    lock.current = false
    return r
  }
  return { data, notice, say, busy, act, refresh, fail, pendingContext, launching }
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
        <div className={'alert ' + (n.warn ? 'warn' : n.key ? '' : 'toast')} role="status">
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
            {freeMiB == null
              ? '可用量未知'
              : '可用 ' + (freeMiB === 0 ? '0 MiB' : sizes(freeMiB * 2 ** 20))}
          </small>
        </>
      ) : (
        <small className="unavailable">
          {kind === 'ram' && sample === undefined
            ? '请完全退出并重开 Harness'
            : [
                totalMiB > 0 ? '总量 ' + sizes(totalMiB * 2 ** 20) : '总量未知',
                freeMiB == null
                  ? '可用量未知'
                  : '可用 ' + (freeMiB === 0 ? '0 MiB' : sizes(freeMiB * 2 ** 20)),
                '已用量未知',
              ].join(' · ')}
        </small>
      )}
    </div>
  )
}
function Memory({ s }) {
  const hw = s.data.hardware
  const [draft, setDraft] = useState('')
  useEffect(() => setDraft(''), [hw?.preference])
  if (!hw) return null
  const { devices = [], locked, busy, preference = 'auto', error } = hw
  const current = devices.find((x) => x.id === hw.id)
  const recommended = devices.find((x) => x.id === hw.recommended)
  const value = draft || preference
  const changed = value !== preference || (value === 'auto' && hw.id !== hw.recommended && !busy)
  const disabled = !!(busy || s.busy || locked)
  const label = (d) =>
    [
      d.index != null ? 'GPU ' + d.index : null,
      d.name,
      d.backend !== 'unknown' && d.backend !== 'cpu' ? d.backend.toUpperCase() : null,
    ]
      .filter(Boolean)
      .join(' · ')
  const kind = {
    dedicated: '专用显存',
    shared: '共享内存',
    unified: '统一内存',
    unknown: '设备内存',
    system: '系统内存',
  }[hw.memoryKind]
  const detail = [
    locked ? '配置指定' : preference === 'auto' ? '自动' : '手动',
    hw.memoryKind === 'unknown' ? '内存类型未知' : kind,
    hw.backend === 'cuda' && (!hw.sm || !hw.driver) ? '驱动或计算能力未知' : null,
    hw.sm ? 'SM ' + (hw.sm / 10).toFixed(1) : null,
    hw.driver ? '驱动 ' + hw.driver : null,
    hw.ram?.sampledAt ? new Date(hw.ram.sampledAt).toLocaleTimeString() : null,
  ]
    .filter(Boolean)
    .join(' · ')
  async function apply() {
    const r = await s.act('setDevice', {
      deviceId: value,
      expected: value === 'auto' ? hw.recommended : value,
    })
    if (r?.ok) setDraft('')
  }
  return (
    <div className="hardware">
      <div className="flex device">
        <Icon name="chip" />
        <div className="grow">
          <div className="flex">
            {locked || !devices.length ? (
              <b>{hw.name}</b>
            ) : (
              <select
                aria-label="推理设备"
                value={value}
                disabled={disabled}
                title={busy ? '请先停止模型并等待任务结束' : hw.model || hw.name}
                onChange={(e) => setDraft(e.target.value)}
              >
                <option value="auto">
                  {busy && current
                    ? '当前 · ' + current.name
                    : '推荐 · ' + (recommended?.name || '自动')}
                </option>
                {value !== 'auto' && !devices.some((x) => x.id === value) && (
                  <option value={value} disabled>
                    已选设备不可用
                  </option>
                )}
                {devices.map((d, i) => (
                  <option key={d.id + i} value={d.id} disabled={!!d.blocked}>
                    {label(d)}
                    {d.totalMiB > 0 && d.id !== hw.id ? ' · ' + sizes(d.totalMiB * 2 ** 20) : ''}
                    {d.blocked
                      ? ' · ' + d.blocked
                      : d.llama === false
                        ? ' · 当前 llama.cpp 不支持'
                        : ''}
                  </option>
                ))}
              </select>
            )}
            {!locked && changed && (
              <Btn kind="primary" disabled={disabled} onClick={apply}>
                应用
              </Btn>
            )}
          </div>
          <small>
            {changed || draft ? '当前 · ' + (current ? label(current) : hw.name) : detail}
          </small>
        </div>
      </div>
      <div className="counters">
        {current && hw.backend !== 'cpu' && hw.memoryKind !== 'unified' && (
          <UsageRow label={kind || '设备内存'} sample={hw} kind="vram" />
        )}
        <UsageRow label="系统内存" sample={hw.ram} kind="ram" />
      </div>
      {error && <small role="alert">{error}</small>}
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
function Elapsed({ since }) {
  const [now, tick] = useState(Date.now)
  useEffect(() => {
    const timer = setInterval(() => tick(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [])
  return <>{Math.max(0, Math.floor((now - since) / 1000))} 秒</>
}

function LaunchDialog({ request, cancel, confirm }) {
  const ref = useRef(null)
  useEffect(() => {
    ref.current.showModal()
  }, [])
  return (
    <dialog
      className="launch-dialog"
      ref={ref}
      aria-labelledby="lm-launch-title"
      onCancel={(e) => {
        e.preventDefault()
        cancel()
      }}
    >
      <h3 id="lm-launch-title">{request.heading}</h3>
      {request.notes.map((note) => (
        <p key={note}>{note}</p>
      ))}
      <details>
        <summary>文件与路径</summary>
        {request.paths.map((path) => (
          <small key={path}>{path}</small>
        ))}
      </details>
      <div className="flex bottom">
        <Btn onClick={cancel}>取消</Btn>
        <Btn kind="primary" onClick={confirm}>
          {request.action}
        </Btn>
      </div>
    </dialog>
  )
}
function engineFor(d, m) {
  const info = d.modelEngines?.[m.id]
  const core = d.coreSession?.id === m.id ? d.coreSession : null
  const selected = core?.core ?? info?.selected ?? m.launch?.engine ?? 'llama'
  const options = info?.options ?? [
    {
      id: selected,
      name: engineName(selected),
      available: !!d.serverExe,
      window: m.launch?.contextSize,
    },
  ]
  const choice = options.find((o) => o.id === selected)
  const live = core
    ? {
        ...core,
        phase: core.ready ? 'ready' : 'loading',
        endpoint:
          'http://127.0.0.1:' + core.port + (core.core === 'magnitude' ? '/inference/v1' : '/v1'),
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

function EnginePicker({ s, m, pending, stage }) {
  const [request, ask] = useState(null)
  const d = s.data
  const { selected, options, choice, core, live, managed, copy } = engineFor(d, m)
  const target = pending || choice
  const converting = target?.id === 'ninfer' && !copy?.ready
  const busy = !!(s.busy || s.opening || d.benchmark || d.coreInfo?.task)
  const starting = s.launching?.id === m.id
  const current = d.coreSession || d.running[0]
  const cancel = live?.phase === 'loading'
  const stopping = !!live && (!pending || cancel)
  const inUse = current && d.activeRequests?.includes(current.id)
  const ready = !current || (current.core ? current.ready : current.phase === 'ready')
  const noCapacity =
    target?.available &&
    !target.automatic &&
    !['llama', 'tandem'].includes(target.id) &&
    !target.window
  const owner = current && d.models.find((x) => x.id === current.id)
  const engine =
    current && d.coreInfo?.items.find((i) => i.id === (current.core || current.engine))?.name
  async function start() {
    if (stopping) return s.act(core ? 'stopCore' : 'stop', { id: m.id }, '模型已停止')
    const notes = []
    if (current) notes.push('确认后会停止当前服务。若启动失败，需手动重启原服务。')
    if (target.id === 'magnitude' && m.magnitudeFolderApproved !== m.path)
      notes.push(
        '扫描范围为该模型所在目录。Magnitude 会记住目录，原文件保留在原处。',
        '首次运行会下载推理组件，并检测设备和可用窗口。',
      )
    if (converting)
      notes.push(
        '首次使用 NInfer 会自动生成约 ' +
          sizes(copy?.size || m.sizeBytes) +
          ' 的文本副本，保留原文件。',
      )
    const expected = current
      ? { id: current.id, engine: current.core || current.engine, pid: current.pid }
      : null
    const args = {
      id: m.id,
      engine: target.id,
      expected,
      prepare: converting,
      allowFolder: target.id === 'magnitude',
    }
    if (!notes.length) return launch(args)
    const from = owner ? title(owner) : current?.name
    ask({
      args,
      notes,
      action: current ? '切换并启动' : '启动模型',
      heading: !current
        ? title(m) + ' · ' + target.name
        : current.id === m.id
          ? title(m) + ' · ' + (engine || expected.engine) + ' → ' + target.name
          : from +
            ' (' +
            (engine || expected.engine) +
            ') → ' +
            title(m) +
            ' (' +
            target.name +
            ')',
      paths: [...new Set([owner?.path, m.path].filter(Boolean))],
    })
  }
  async function launch(args) {
    ask(null)
    const r = await s.act('launchSelected', args)
    if (r?.ok) {
      if (pending) s.updateForm(m.id, {}, false)
      stage(null)
    }
  }
  function hint() {
    if (inUse) return '正在生成回复，结束后可以切换或停止'
    if (stopping)
      return [
        engine || choice?.name,
        core?.stage,
        choice?.automatic && !core?.contextSize
          ? '自动窗口'
          : k(core?.contextSize || choice?.window) + ' 上下文',
      ]
        .filter(Boolean)
        .join(' · ')
    if (!target?.available) return target?.reason || '请先安装适用的引擎'
    if (noCapacity) return target.reason || '可用容量不足，请释放内存后重试'
    if (converting) return '首次启动自动生成文本副本，约 ' + sizes(copy?.size || m.sizeBytes)
    if (pending)
      return live
        ? '运行中 · ' + (engine || choice?.name) + '，点击切换后生效'
        : '启动后会记住 ' + target.name + ' 的选择'
    if (target.id === 'magnitude' && target.automatic)
      return '自动配置 · 启动时由 Magnitude 检查模型和可用窗口'
    const manual = managed ? m.coreWindows?.[selected] : m.contextSize
    const verified = d.modelEngines?.[m.id]?.checks?.some(
      (c) => c.id === selected && c.stable && c.stable === choice.window,
    )
    return (
      (manual ? '已保存的窗口 ' : '自动配置') +
      (!manual && choice.window ? ' · ' : '') +
      (choice.window ? k(choice.window) : '') +
      (verified ? ' · 长输入已验证' : '') +
      (selected === 'ninfer' && copy?.mtp
        ? choice.window <= 32768
          ? ' · MTP 已启用'
          : ' · 超过 32K，MTP 关闭'
        : '') +
      (managed ? ' · 仅文本' : m.launch?.mmproj ? ' · 支持图片' : '')
    )
  }
  return (
    <div className="engine-picker">
      <div className="flex">
        <label className="grow">
          推理引擎
          <select
            aria-label="推理引擎"
            value={target?.id || selected}
            disabled={!ready || busy || m.missing}
            onChange={async (e) => {
              const engine = e.target.value
              if (current || engine === selected) return stage(engine === selected ? null : engine)
              const r = await s.act('setEngine', { id: m.id, engine })
              if (r?.ok) {
                stage(null)
                s.updateForm(m.id, {}, false)
              }
            }}
          >
            {options.map((o) => (
              <option key={o.id} value={o.id} disabled={!o.available}>
                {o.name}
                {o.available && o.variant ? ' · ' + o.variant : ''}
                {o.available ? '' : ' · ' + o.reason}
              </option>
            ))}
          </select>
        </label>
        {live?.phase === 'ready' && !pending && (
          <Btn
            kind="primary"
            icon="chat"
            disabled={busy || inUse}
            onClick={() => s.chat(m.id, live.pid)}
          >
            {s.opening ? '打开中…' : '开始对话'}
          </Btn>
        )}
        {!live && !target?.available ? (
          <Btn kind="primary" icon="down" onClick={() => s.go('engines')}>
            去安装
          </Btn>
        ) : (
          <Btn
            kind={stopping ? '' : 'primary'}
            icon={stopping ? 'stop' : 'start'}
            disabled={
              !cancel && (busy || !ready || inUse || (!stopping && (m.missing || noCapacity)))
            }
            onClick={start}
          >
            {cancel
              ? '取消启动'
              : starting
                ? '启动中…'
                : stopping
                  ? '停止模型'
                  : current
                    ? '切换并启动'
                    : '启动模型'}
          </Btn>
        )}
      </div>
      <div className="flex">
        <small className="grow">{hint()}</small>
        {pending && choice?.available ? (
          <Btn kind="link" disabled={busy} onClick={() => stage(null)}>
            取消选择
          </Btn>
        ) : (
          <Btn kind="link" onClick={() => s.go('engines')}>
            管理引擎
          </Btn>
        )}
      </div>
      {request && (
        <LaunchDialog
          request={request}
          cancel={() => {
            ask(null)
            stage(null)
          }}
          confirm={() => launch(request.args)}
        />
      )}
    </div>
  )
}

function Validation({ s, m }) {
  const d = s.data
  const info = d.modelEngines?.[m.id]
  const [limit, setLimit] = useState(8192)
  const [deep, setDeep] = useState(false)
  const [only, setOnly] = useState('')
  if (!info?.checks) return null
  const ready = info.checks.filter((c) => !c.reason)
  const blocked = info.checks.filter((c) => c.reason)
  const candidates = only ? ready.filter((x) => x.id === only) : ready
  const tiers = [2048, 4096, 8192, 16384, 32768, 65536, 131072, 262144].filter(
    (n) =>
      (!m.contextTrain || n <= m.contextTrain) &&
      (n < 262144 || candidates.every((c) => ['llama', 'tandem'].includes(c.id))),
  )
  const contextSize = tiers.includes(limit) ? limit : tiers.at(-1)
  const busy = !!(
    s.busy ||
    d.benchmark ||
    d.running.length ||
    d.coreSession ||
    d.coreInfo?.task ||
    d.stale?.length
  )
  const task = d.coreInfo?.task
  const current = task?.id === 'compare' && task.modelId === m.id
  const rows = info.results || []
  const title = candidates.length > 1 ? '对比引擎' : '验证引擎'
  const run = async () => {
    if (
      deep &&
      !confirm(
        '将从 2K 逐档验证到 ' +
          k(contextSize) +
          '，每档测试首中尾检索、追问和工具调用，可能耗时较长。只发送固定测试数据，随时可取消。继续吗？',
      )
    )
      return
    await s.act(
      'compareCore',
      { modelId: m.id, contextSize, deep, only: only || undefined },
      '验证完成，未更改默认引擎',
    )
  }
  const use = async (r, scope) => {
    if (
      scope === 'default' &&
      !confirm('将 ' + r.name + ' 设为这个模型的默认引擎，保留已有手动窗口和参数。继续吗？')
    )
      return
    const result = await s.act(
      'useComparison',
      { modelId: m.id, core: r.core, run: r.run, contextSize: r.contextSize, scope },
      scope === 'once' ? '本次会话使用 ' + r.name : '已设为默认引擎',
    )
    if (result?.ok && scope === 'default') s.updateForm(m.id, {}, false)
  }
  const peak = (n) => (Number.isFinite(n) ? (n / 1024).toFixed(2) + ' GiB' : '未知')
  const speed = (n) => (Number.isFinite(n) ? rate(n) + ' t/s' : '未知')
  return (
    <details className="validation">
      <summary>
        引擎对比与验证{rows.length ? ' · ' + new Date(rows[0].at).toLocaleDateString() : ''}
      </summary>
      <div className="flex">
        <select
          aria-label="验证引擎"
          value={only}
          disabled={busy}
          onChange={(e) => setOnly(e.target.value)}
        >
          <option value="">全部可用 · {ready.length}</option>
          {ready.map((c) => (
            <option key={c.id} value={c.id}>
              {c.name}
            </option>
          ))}
        </select>
        <select
          aria-label="验证方式"
          value={deep ? 'deep' : 'quick'}
          disabled={busy}
          onChange={(e) => setDeep(e.target.value === 'deep')}
        >
          <option value="quick">快速验证</option>
          <option value="deep">深度验证</option>
        </select>
        <select
          aria-label="验证窗口"
          disabled={busy}
          value={contextSize || ''}
          onChange={(e) => setLimit(+e.target.value)}
        >
          {tiers.map((n) => (
            <option key={n} value={n}>
              {deep ? '至 ' : ''}
              {k(n)}
            </option>
          ))}
        </select>
        {current ? (
          <Btn onClick={() => call('cancelCore')}>取消验证</Btn>
        ) : (
          <Btn disabled={busy || !contextSize || !candidates.length} onClick={run}>
            {title}
          </Btn>
        )}
      </div>
      <small>
        {current
          ? task.stage
          : deep
            ? '从 2K 逐档增加输入，检查检索、追问和工具请求。失败后停止该引擎的更高档测试。'
            : '相同文本、窗口与输出上限。短对话通过不代表已验证长输入。'}{' '}
        使用已保存参数，峰值含其他程序。
      </small>
      {blocked.length > 0 && (
        <details>
          <summary>未参加的引擎 · {blocked.length}</summary>
          {blocked.map((c) => (
            <small key={c.id}>
              {c.name} · {c.reason}
            </small>
          ))}
        </details>
      )}
      {[...new Set(rows.map((r) => r.contextSize))].reverse().map((n) => {
        const group = rows.filter((r) => r.contextSize === n)
        const ranked = group
          .filter((r) => r.ok && !r.unstable && !r.stale && r.tps > 0)
          .sort((a, b) => b.tps - a.tps || a.firstMs - b.firstMs)
        return (
          <div className="trial-tier" key={n}>
            <b>
              {k(n)} · {group[0].deep ? '深度验证' : '快速验证'}
            </b>
            {group.map((r) => (
              <div className="trial-result" key={r.core}>
                <div className="flex">
                  <b className="grow">
                    {r.name}
                    {ranked.length > 1 && ranked[0] === r ? ' · 同档最快' : ''}
                  </b>
                  {r.ok && !r.unstable && !r.stale && (
                    <>
                      <Btn kind="link" disabled={busy} onClick={() => use(r, 'once')}>
                        仅本次使用
                      </Btn>
                      <Btn
                        kind="link"
                        disabled={busy || info.selected === r.core}
                        onClick={() => use(r, 'default')}
                      >
                        设为默认
                      </Btn>
                    </>
                  )}
                </div>
                <small>
                  {r.version} ·{' '}
                  {r.stale
                    ? '结果已失效，请重新验证'
                    : r.verified && r.ok
                      ? '长输入已验证'
                      : r.short
                        ? '短对话通过'
                        : '未通过'}
                  {r.error ? ' · ' + r.error : ''}
                </small>
                {r.short && (
                  <small>
                    首字 {r.firstMs ? secs(r.firstMs) : '未知'} · 输入 {r.input ?? '未知'} tokens ·
                    处理 {speed(r.pp)} · 生成 {speed(r.tps)}
                  </small>
                )}
                <small>
                  显存峰值 {peak(r.peakGpu)} · 内存峰值 {peak(r.peakRam)}
                </small>
                {r.deep && (
                  <small>
                    首中尾 {r.retrieval ? '通过' : '未验证'} · 追问 {r.followup ? '通过' : '未验证'}{' '}
                    · 工具 {r.tools ? '通过' : '未验证'}
                  </small>
                )}
                {r.deep && (
                  <small>
                    实际输入 {r.longInput ?? '未知'} / {r.followupInput ?? '未知'} /{' '}
                    {r.toolInput ?? '未知'} tokens
                  </small>
                )}
                {r.change != null && (
                  <small>
                    相比 {r.previous} 生成速度 {r.change > 0 ? '+' : ''}
                    {r.change}%{r.change < 0 ? ' · 可在引擎详情切回旧版' : ''}
                  </small>
                )}
              </div>
            ))}
          </div>
        )
      })}
    </details>
  )
}

function ManagedSettings({ s, m }) {
  const d = s.data
  const { selected, core, copy } = engineFor(d, m)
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
          </>
        )}
        {core?.ready && (
          <Btn disabled={!!s.busy} onClick={() => s.act('testCore', {}, '测速完成')}>
            测速
          </Btn>
        )}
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
  basalt: 'RTX 30 / 40 / 50 系列 · .basalt',
  betelgeuse: 'Qwen3.5 / Qwen4 · 实验性',
  ninfer: 'Bonsai 27B · 纯文本',
  magnitude: 'GGUF · 自动检测',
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
  const variant = item.variant && item.variant + ' · SM ' + (item.sm / 10).toFixed(1)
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
    ? '本机版已就绪'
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
    const extra =
      id === 'magnitude'
        ? '仅安装官方命令行内核，按官方要求放在当前 Windows 用户目录。不安装桌面版，不修改 PATH。'
        : native
          ? '已包含所需依赖。安装成功后自动使用下载版。' +
            (item.original ? '原文件会保留，可随时切回。' : '')
          : id === 'betelgeuse'
            ? '仅安装本机推理服务与依赖，暂不支持 Bonsai。'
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
          (variant ? '（' + variant + '）' : '') +
          ' ' +
          item.latest +
          (id === 'magnitude' && item.update
            ? '？\n使用 Magnitude 官方命令更新，版本由官方服务管理。引擎包 '
            : '？\n优先通过国内镜像下载，校验后执行命令行自检。引擎包 ') +
          sizes(item.size) +
          '。' +
          extra +
          (variant ? '\n来源 ' + item.repo : '') +
          '\n安装位置 ' +
          (item.installRoot || info.root) +
          '\n不下载模型，不启动桌面或浏览器。',
      )
    )
      return
    const candidate =
      id !== 'magnitude' &&
      item.update &&
      d.models.find((m) => d.modelEngines?.[m.id]?.checks?.some((c) => c.id === id && !c.reason))
    const prior =
      candidate &&
      d.modelEngines[candidate.id].results?.find(
        (r) => r.core === id && !r.deep && r.ok && !r.stale,
      )
    const verifySize = prior?.contextSize || 2048
    const verifyModelId =
      candidate &&
      confirm(
        '更新后用 ' +
          title(candidate) +
          ' 在 ' +
          k(verifySize) +
          ' 下验证新版加载和短对话？取消只更新，不启动模型。',
      )
        ? candidate.id
        : undefined
    s.act(
      'installCore',
      { core: id, key: item.key, verifyModelId, verifySize },
      item.name + ' 已安装，选择兼容模型即可启动',
    )
  }
  const matches = d.models.filter(
    (m) => !m.missing && d.modelEngines?.[m.id]?.options.some((o) => o.id === id && o.available),
  )
  const match = matches.length > 0
  const compatibility = !d.models.length
    ? '尚未添加模型'
    : match
      ? matches.length + (id === 'magnitude' ? ' 个候选模型' : ' 个兼容模型')
      : d.models.some((m) => m.missing || !d.modelEngines?.[m.id]?.checks?.some((c) => c.id === id))
        ? '尚未完成检测'
        : '现有模型不兼容'
  const download = label && !item.blocked && (
    <Btn
      icon="down"
      kind={item.usingOriginal ? '' : 'primary'}
      disabled={updating || !item.latest || !(item.installRoot || info.root)}
      onClick={install}
    >
      {label}
    </Btn>
  )
  const select = (m) => s.useEngine(m.id, id)
  const running =
    active || d.running.some((r) => d.models.find((m) => m.id === r.id)?.launch?.engine === id)
  const issue = item.runtimeIssue || item.blocked || item.error
  const unavailable = item.runtimeIssue || (!available && item.blocked)
  const stage = active
    ? d.coreSession.stage
    : running
      ? '运行中'
      : task
        ? '处理中'
        : unavailable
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
          title={issue || variant || '查看版本和适用模型'}
        >
          <span className="core-name">
            <Icon name="chevron" />
            <b>{item.name}</b>
          </span>
          <span className={item.variant ? 'core-hint core-variant' : 'core-hint'}>
            {item.variant || (
              <>
                {available && !unavailable ? compatibility + ' · ' : ''}
                {coreHints[id] || item.models}
              </>
            )}
          </span>
          <span
            className={
              'state ' +
              (task
                ? 'loading'
                : running
                  ? 'ready'
                  : unavailable || (item.error && !item.latest && !available)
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
          ) : download && !item.usingOriginal ? (
            download
          ) : available && match && !unavailable ? (
            <Btn
              kind="link"
              disabled={!!s.busy}
              onClick={() => (matches.length === 1 ? select(matches[0]) : toggle())}
            >
              {matches.length === 1 ? '去使用' : open ? '收起' : '选择模型'}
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
        {item.usingOriginal && download}
        {variant && (
          <small>
            已为 {d.hardware.name} 匹配 {variant}
          </small>
        )}
        {item.runtimeIssue && item.runtimeIssue !== item.blocked && (
          <small className="core-issue">{item.runtimeIssue}</small>
        )}
        {item.blocked && <small className="core-issue">{item.blocked}</small>}
        {item.error && item.error !== item.blocked && (
          <small className="core-issue">{item.error}</small>
        )}
        {match && (
          <div className="compatible-models">
            <b>用 {item.name} 启动</b>
            {matches.map((m) => (
              <Btn key={m.id} title={m.path} disabled={!!s.busy} onClick={() => select(m)}>
                {title(m)}
                <Icon name="chevron" />
              </Btn>
            ))}
          </div>
        )}
        <small>
          {variant ? '仅支持原生 .basalt 模型包' : item.models}
          {variant && available && !unavailable ? ' · ' + compatibility : ''}
        </small>
        {id === 'magnitude' && (
          <details id="magnitude-detail">
            <summary>
              使用已有服务{d.connections?.some((c) => c.source === 'Magnitude') ? ' · 已接入' : ''}
            </summary>
            <ExternalForm s={s} magnitude={true} />
          </details>
        )}
        {item.repo && (
          <small>
            {item.repo}
            {features ? ' · ' + features : ''}
          </small>
        )}
        {item.current && <small>下载版　{item.current}</small>}
        {item.latest && label && (
          <small>
            可下载　{item.latest} · {sizes(item.size)}
          </small>
        )}
        {item.original && <small>本机版　{item.original}</small>}
        {item.dir && <small>安装位置　{item.dir}</small>}
        <div className="flex">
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
              disabled={updating || (id === 'basalt' && !!item.blocked)}
              title={item.previous}
              onClick={() =>
                confirm(
                  '切换到 ' + item.previous + (variant ? '（' + variant + '）' : '') + '？',
                ) && s.act('rollbackCore', { core: id, key: item.previousKey }, '已切换版本')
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
  }, [s.data.hardware?.id, s.data.hardware?.sm])
  if (info?.error)
    return (
      <section className="core-list">
        <h3>推理引擎</h3>
        <p role="alert">{info.error}</p>
        <details>
          <summary>使用已有 Magnitude 服务</summary>
          <ExternalForm s={s} magnitude={true} />
        </details>
      </section>
    )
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

      <small className="core-note">
        安装后，去「已安装」选模型、换引擎，直接启动即可。可选引擎取决于模型和设备。
      </small>
      {(s.data.running.length > 0 ||
        s.data.stale?.length > 0 ||
        s.data.coreSession ||
        s.data.benchmark) && (
        <small className="core-note">
          安装或更新前请先停止模型和跑分。更换已装引擎可直接在模型页操作。
        </small>
      )}
      {[...info.items]
        .sort(
          (a, b) => Number(!!(b.ready || b.usingOriginal)) - Number(!!(a.ready || a.usingOriginal)),
        )
        .map((item) => (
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
      {m.measurement && <Measurements row={m.measurement} />}
    </div>
  )
}

function Connections({ s }) {
  const d = s.data
  const [caps, show] = useState(null)
  useEffect(() => {
    let active = true
    call('engines').then((r) => {
      if (active) show(r)
    })
    return () => {
      active = false
    }
  }, [d.serverExe, d.tandemExe])

  return (
    <div className="panel engines">
      <CoreList s={s} caps={caps} />
      <section className="manual-connect">
        <details>
          <summary>其他本机服务</summary>
          <ExternalForm s={s} magnitude={false} />
        </details>
      </section>
    </div>
  )
}
function ExternalForm({ s, magnitude }) {
  const d = s.data
  const [source, setSource] = useState(
      magnitude ? 'Magnitude' : d.sources?.find((x) => x !== 'Magnitude') || '其他本地引擎',
    ),
    [port, setPort] = useState(magnitude ? '10100' : '8080'),
    [id, setId] = useState(''),
    [ids, setIds] = useState([]),
    [context, setContext] = useState(''),
    [error, fail] = useState(''),
    [loading, wait] = useState(false)

  async function find() {
    wait(true)
    fail('')
    setId('')
    setIds([])
    const r = await call('discover', { port: Number(port), source })
    wait(false)
    if (!r.ok) return fail('未连接。请检查服务和端口。' + r.error)
    setIds(r.ids)
    setId(r.ids[0])
  }

  return (
    <>
      {source === 'Magnitude' && (
        <p>
          先启动 Magnitude Desktop 或运行 <code>magnitude serve</code>
          ，再检测模型。加载、设备与窗口由 Magnitude 管理。{' '}
          <a
            href="https://docs.magnitude.dev/installation/cli-only"
            rel="noreferrer"
            target="_blank"
          >
            安装说明
          </a>
        </p>
      )}
      {!magnitude && (
        <small>
          仅接入监听 127.0.0.1 的本机兼容服务。插件不传递密钥，
          请保留对外服务的认证。断开连接不会停止外部程序。
        </small>
      )}
      <div className="fields">
        {!magnitude && (
          <label>
            引擎名称
            <select
              value={source}
              disabled={loading}
              onChange={(e) => {
                setSource(e.target.value)
                setPort(e.target.value === 'Magnitude' ? '10100' : '8080')
                setIds([])
                setId('')
                setContext('')
                fail('')
              }}
            >
              {d.sources
                ?.filter((n) => n !== 'Magnitude')
                .map((n) => (
                  <option key={n}>{n}</option>
                ))}
            </select>
          </label>
        )}
        <label>
          {magnitude ? '本机端口（默认 10100）' : '本机端口'}
          <input
            aria-label={magnitude ? 'Magnitude 本机端口' : '其他服务端口'}
            value={port}
            type="number"
            min="1024"
            max="65535"
            disabled={loading}
            onChange={(e) => {
              setPort(e.target.value)
              setContext('')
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

      {d.connections
        ?.filter((c) => (c.source === 'Magnitude') === magnitude)
        .map((c) => (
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
    </>
  )
}
const emptyDraft = {}
function ProjectorPicker({ plan, value, select }) {
  if (!plan.projectors?.length || (plan.projectors.length === 1 && plan.mmprojAvailable && !value))
    return null
  return (
    <label className="projector-picker">
      视觉投影器
      <select value={value || ''} onChange={(e) => select(e.target.value || null)}>
        <option value="">自动匹配（无法确定时仅用文本）</option>
        {plan.projectors.map((name) => (
          <option key={name} value={name}>
            {name}
          </option>
        ))}
      </select>
    </label>
  )
}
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
    projectorName: m.projectorName || null,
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
  }, [draft, dirty, saving, id, m.contextSize, s.data.hardware?.id])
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
            {hw?.backend === 'cpu' || plan.gpuLayers === 0
              ? '内存'
              : hw?.memoryKind === 'dedicated'
                ? '显存'
                : '设备内存'}{' '}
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
      <ProjectorPicker
        plan={plan}
        value={v.projectorName}
        select={(name) => change({ projectorName: name, attachProjector: !!name })}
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

function Queue({ s }) {
  const { tasks, paused, rate } = s.data.transfers
  const set = async (patch) => {
    const r = await call('transferSettings', patch)
    if (!r.ok) s.say({ msg: r.error, warn: true })
    await s.refresh()
  }
  return (
    <details className="validation">
      <summary>
        下载队列 · {paused ? '已暂停 · ' : ''}
        {tasks.length} 项{rate ? ' · ' + rate + ' MiB/s' : ''}
      </summary>
      <div className="flex">
        <Btn onClick={() => set({ paused: !paused })}>{paused ? '继续队列' : '暂停队列'}</Btn>
        <select aria-label="下载限速" value={rate} onChange={(e) => set({ rate: +e.target.value })}>
          {[0, 1, 2, 5, 10, 20, 50, 100].map((n) => (
            <option key={n} value={n}>
              {n ? n + ' MiB/s' : '不限速'}
            </option>
          ))}
        </select>
      </div>
      <small>
        控制插件下载的模型、引擎和依赖。解压、验证及独立 Python
        安装不受限速和暂停控制。设置在重启后重置。
      </small>
      {tasks.map(({ kind, name }, i) => (
        <div className="flex" key={name}>
          <small className="grow">
            {i + 1}. {kind} · {name}
          </small>
          <Btn
            disabled={
              kind === '模型' &&
              !s.data.jobs.some((j) => j.alias === name && ['queued', 'running'].includes(j.state))
            }
            onClick={async () => {
              await call(kind === '模型' ? 'downloadCancel' : 'cancelCore', { alias: name })
              await s.refresh()
            }}
          >
            取消
          </Btn>
        </div>
      ))}
    </details>
  )
}
function Storage({ s, m, done }) {
  const [dir, setDir] = useState(s.data.downloadDir || ''),
    [found, show] = useState(null),
    [added, setAdded] = useState(null),
    [duplicates, hash] = useState(false)
  async function scan() {
    setAdded(null)
    const r = await s.act('scan', { path: dir, duplicates })
    if (r?.ok) show(r)
  }
  async function change(action, id = m.id) {
    const r = await s.act('previewStorage', { action, id, dir })
    if (
      !r?.ok ||
      !confirm(
        [
          action === 'trash'
            ? '从列表移除并移入 .dsh-trash，仍占用磁盘空间。'
            : '复制并校验后移除原文件。',
          r.from,
          sizes(r.st.size),
          '→ ' + r.dest,
          '只处理此文件，确认继续？',
        ].join('\n'),
      )
    )
      return
    const result = await s.act(
      'applyStorage',
      { id, token: r.token },
      action === 'trash' ? '已移入本机回收目录' : '迁移完成',
    )
    if (result?.ok) show(null)
  }
  return (
    <details className="validation" open={!m}>
      <summary>{m ? '迁移或删除文件' : '扫描本机模型'}</summary>
      <input
        aria-label={m ? '迁移目标目录' : '扫描目录'}
        placeholder="已有目录的完整路径"
        value={dir}
        disabled={!!s.busy}
        onChange={(e) => {
          setDir(e.target.value)
          show(null)
        }}
      />
      {m ? (
        <>
          <small>只处理已停止的单文件模型，投影器和转换副本需单独管理。</small>
          <div className="flex">
            <Btn disabled={!!s.busy || !dir} onClick={() => change('move')}>
              预览迁移
            </Btn>
            <Btn kind="plain danger" disabled={!!s.busy} onClick={() => change('trash')}>
              预览删除
            </Btn>
          </div>
        </>
      ) : (
        <>
          <Toggle
            checked={duplicates}
            disabled={!!s.busy}
            text="核对同体积文件的 SHA-256"
            hint="会完整读取同体积的单文件模型，可能耗时较长。"
            onChange={(v) => {
              hash(v)
              show(null)
            }}
          />
          <Btn disabled={!!s.busy || !dir} onClick={scan}>
            {s.busy === 'scan' ? '正在扫描…' : '扫描目录'}
          </Btn>
          {found && (
            <small role="status">
              {found.rows.length} 个候选 · 跳过 {found.skipped} 项
              {found.limited ? ' · 已达扫描上限，请选子目录' : ''}
            </small>
          )}
          {found?.reasons?.length > 0 && (
            <details>
              <summary>
                查看跳过原因{found.skipped > found.reasons.length ? '（前 100 项）' : ''}
              </summary>
              {found.reasons.map((row) => (
                <p key={row.path} title={row.path}>
                  {file(row.path)} · {row.reason}
                </p>
              ))}
            </details>
          )}
          {found?.rows.map((row) => (
            <div key={row.path} className="job">
              <div className="flex">
                <div className="grow">
                  <b title={file(row.path)}>{row.name || file(row.path)}</b>
                  <small>
                    {row.quant ? row.quant + ' · ' : ''}
                    {row.architecture} · {row.split ? '首片 ' : ''}
                    {sizes(row.size)}
                  </small>
                </div>
                {added?.path === row.path ? (
                  <Btn kind="primary" onClick={() => done(added.id)}>
                    去启动
                  </Btn>
                ) : row.id || s.data.models.some((x) => x.path === row.path) ? (
                  <small>已添加</small>
                ) : (
                  <Btn
                    disabled={!!s.busy}
                    onClick={async () => {
                      const r = await s.act('add', { path: row.path })
                      if (r?.ok) setAdded({ id: r.id, path: row.path })
                    }}
                  >
                    原地添加
                  </Btn>
                )}
              </div>
              {added?.path === row.path && (
                <div className="flex">
                  <small className="grow">已添加到模型库，原文件未移动。</small>
                  <Btn kind="link" onClick={() => setAdded(null)}>
                    继续添加
                  </Btn>
                </div>
              )}
              <details>
                <summary>文件路径</summary>
                <small>{row.path}</small>
              </details>
              {row.duplicate && <small>内容相同 · {row.duplicate}</small>}
              {row.duplicate && row.id && (
                <Btn disabled={!!s.busy} onClick={() => change('trash', row.id)}>
                  预览移除重复项
                </Btn>
              )}
            </div>
          ))}
        </>
      )}
    </details>
  )
}
function Troubleshoot({ s, m, live, managed }) {
  const [names, setNames] = useState((m.preferredTools || []).join(', ')),
    [info, setInfo] = useState()
  const tools = names
    .trim()
    .split(/[\s,，]+/)
    .filter(Boolean)
  const issue = info?.issue
  async function check() {
    const r = await call('diagnose', { id: m.id })
    if (r.ok) setInfo(r)
    else s.say({ warn: true, msg: r.error })
  }
  const repair = issue?.repair === 'port' ? '重新分配端口' : '恢复自动上下文'
  return (
    <details className="validation">
      <summary>故障诊断与工具</summary>
      {m.chatTimings?.length > 0 && (
        <div className="perf">
          <b>近期对话耗时</b>
          {m.chatTimings.map((row, i) => (
            <div className="job" key={i}>
              {row.turn === 1 ? '首轮' : '第 ' + row.turn + ' 轮'} ·{' '}
              {s.data.coreInfo?.items.find((x) => x.id === row.engine)?.name || row.engine} ·{' '}
              {new Date(row.at).toLocaleTimeString()}
              <small>
                请求准备 {row.prepareMs} ms · 首字等待 {row.firstMs} ms · 正文生成{' '}
                {row.generationMs} ms
              </small>
              <small>
                输入 {row.input ?? '—'} token · 缓存命中 {row.cached ?? '—'} · 输出{' '}
                {row.output ?? '—'} token
              </small>
              <small>
                系统提示 {row.systemChars} 字符 · {row.tools} 个工具
              </small>
            </div>
          ))}
          <small>
            仅统计每轮第一个请求。首字等待包含思考，正文生成从首段文字算到末段。未报告的用量显示为
            —。
          </small>
        </div>
      )}
      <div className="flex">
        <Btn onClick={check}>检查近期错误</Btn>
        {!managed && issue?.repair && (
          <Btn
            disabled={!!s.busy || !!live}
            onClick={async () => {
              if (!confirm(repair + '并同步模型菜单？')) return
              const r = await s.act(
                issue.repair === 'port' ? 'repairPort' : 'setContext',
                { id: m.id, onlyIfStopped: true, contextSize: null },
                '已更新设置',
              )
              if (r?.ok) setInfo(null)
            }}
          >
            {repair}
          </Btn>
        )}
      </div>
      {issue && (
        <div className="perf">
          <b>
            {issue.title} {issue.detail}
          </b>
          <small>{issue.advice}</small>
          {info.text && (
            <details>
              <summary>查看脱敏日志</summary>
              <pre>{info.text}</pre>
              <small>分享前请检查是否仍含私人内容。</small>
            </details>
          )}
        </div>
      )}
      <label>
        本模型优先保留的工具
        <input
          placeholder="工具名，用逗号分隔"
          value={names}
          onChange={(e) => setNames(e.target.value)}
        />
      </label>
      <div className="flex">
        <select aria-label="任务预设" value="" onChange={(e) => setNames(e.target.value)}>
          <option value="" disabled>
            按任务填入
          </option>
          <option value="read, search, grep, list">查找资料</option>
          <option value="read, write, edit, exec, run_code, apply_patch">编程</option>
          <option value="browser, web_search, web_fetch">网页检索</option>
        </select>
        <Btn onClick={() => setNames('')}>清空</Btn>
        <Btn
          disabled={!!s.busy || tools.length > 32}
          onClick={() => s.act('toolPolicy', { id: m.id, names: tools }, '下次任务生效')}
        >
          保存优先工具
        </Btn>
      </div>
      <small>
        预设可编辑，请按实际工具名调整。只从可用工具中选择，超出预算仍会精简。切回云端时解除本地限制。
      </small>
    </details>
  )
}
function Automation({ s, m, live }) {
  const d = s.data,
    busy = !!s.busy
  const allowed = d.streamHook && !m.lanAccess && !m.preferredCore && m.format !== 'basalt'
  const save = (patch) =>
    s.act('lifecycle', {
      id: m.id,
      wake: !!m.wake,
      idleMinutes: m.idleMinutes ?? 10,
      switchIdle: !!m.switchIdle,
      ...patch,
    })
  const info = d.modelEngines?.[m.id]
  const core = d.coreSession?.id === m.id ? d.coreSession.core : info?.selected
  const probe = info?.probe?.core === core ? info.probe : null
  return (
    <details className="validation">
      <summary>按需唤醒与能力检测</summary>
      {allowed ? (
        <>
          <Toggle
            text="收到本地请求时启动"
            checked={m.wake}
            disabled={busy}
            onChange={(wake) => save({ wake })}
            hint="只自动卸载由请求唤醒的模型。手动启动的模型仍需手动停止。"
          />
          {m.wake && (
            <>
              <label>
                闲置卸载
                <select
                  value={m.idleMinutes ?? 10}
                  disabled={busy}
                  onChange={(e) => save({ idleMinutes: +e.target.value })}
                >
                  {[0, 1, 5, 10, 15, 30, 60].map((x) => (
                    <option key={x} value={x}>
                      {x ? x + ' 分钟' : '不卸载'}
                    </option>
                  ))}
                </select>
              </label>
              <Toggle
                text="允许切换空闲的自动启动模型"
                checked={m.switchIdle}
                disabled={busy}
                onChange={(switchIdle) => save({ switchIdle })}
              />
            </>
          )}
        </>
      ) : (
        <small>按需唤醒仅适用于支持请求钩子的本机独占 llama.cpp 或 tandem.cpp。</small>
      )}
      <small>
        {Object.entries({
          text: '文本',
          image: '图片',
          thinking: '思考',
          tools: '工具',
          json: '结构化输出',
        })
          .map(
            ([k, label]) =>
              label + ' ' + (probe?.[k] == null ? '未测' : probe[k] ? '通过' : '未通过'),
          )
          .join(' · ')}
      </small>
      {probe && (
        <small>
          上次实测 · {k(probe.contextSize)} · {new Date(probe.at).toLocaleString()}
        </small>
      )}
      {d.probing === m.id ? (
        <Btn onClick={() => call('cancelProbe')}>取消检测</Btn>
      ) : (
        <Btn
          disabled={busy || live?.phase !== 'ready' || d.activeRequests?.includes(m.id)}
          onClick={() => s.act('capabilities', { id: m.id }, '能力检测完成')}
        >
          检测运行中的模型
        </Btn>
      )}
      <small>只用固定测试数据，不实际执行工具。图片检测需加载投影器。</small>
    </details>
  )
}
function Details({ s, m }) {
  const { data: d } = s
  const id = m.id,
    { live, core, managed } = engineFor(d, m),
    p = m.launch || {}
  const [draft, stage] = useState(s.intent?.id === id ? s.intent.engine : null)
  const starting = s.launching?.id === id ? s.launching : null
  const { selected, options, choice } = engineFor(d, m)
  const pending =
    options.find((o) => o.available && o.id === draft && draft !== selected) ||
    (!live && !choice?.available ? options.find((o) => o.available) : null)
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
          <State live={starting || live?.phase === 'loading' ? { phase: 'loading' } : live} />
          <small className="grow">
            {starting || live?.phase === 'loading' ? (
              <>
                {core?.stage || (live?.phase === 'loading' ? '加载与对话自检' : '准备启动')} ·{' '}
                <Elapsed since={starting?.since || live.since} />
              </>
            ) : live?.readyAt ? (
              '启动用时 ' + ((live.readyAt - live.since) / 1000).toFixed(1) + ' 秒'
            ) : (
              ''
            )}
          </small>
        </div>
        <h2 title={m.name}>{title(m)}</h2>
        {m.display?.quant && !title(m).includes(m.display.quant) && (
          <small>{m.display.quant}</small>
        )}

        <EnginePicker s={s} m={m} pending={pending} stage={stage} />
        {!pending && (
          <>
            <Validation key={m.id + ':' + d.hardware?.id} s={s} m={m} />
            <Automation s={s} m={m} live={live} />
            <Troubleshoot key={id} s={s} m={m} live={live} managed={managed} />
          </>
        )}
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
              <b className="grow">最近日志（已脱敏）</b>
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
      {pending ? null : managed ? (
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
          {!pending && <Storage key={id + '-storage'} s={s} m={m} />}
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
        <div className="flex">
          <Btn kind="primary" icon="folder" onClick={add}>
            选择文件
          </Btn>
          <Btn icon="search" onClick={() => s.go('scan')}>
            扫描本机模型
          </Btn>
          <Btn icon="down" onClick={() => s.go('market')}>
            去模型市场
          </Btn>
        </div>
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
                  {x.missing ? (
                    '文件缺失'
                  ) : (
                    <State live={s.launching?.id === x.id ? { phase: 'loading' } : live} />
                  )}
                </div>
                <strong>{title(x)}</strong>
                <small>
                  {x.display?.quant && !title(x).includes(x.display.quant)
                    ? x.display.quant + ' · '
                    : ''}
                  {sizes(x.sizeBytes)} · {core?.source || choice?.name} ·{' '}
                  {choice?.automatic && !core?.contextSize
                    ? '自动'
                    : k(core?.contextSize || choice?.window)}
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
  async function open(p, inspect = false, attachProjector, projectorName) {
    const id = ++serial.current
    wait(true)
    fail('')
    info(null)
    set(p)
    const r = await call(inspect ? 'inspect' : 'browse', {
      path: p,
      attachProjector,
      projectorName,
      models: true,
    })
    if (serial.current !== id) return
    wait(false)
    if (!r.ok) fail(r.error)
    else if (inspect) info({ ...r, projectorName })
    else show(r)
  }
  useEffect(() => {
    const p = s.data.models[0]?.path
    open(p ? p.slice(0, p.lastIndexOf(file(p))) : '')
  }, [])
  const plan = preview?.plan
  const basalt = s.data.coreInfo?.items.find((item) => item.id === 'basalt')
  return (
    <div className="panel">
      <section>
        <div className="flex">
          <h2 className="grow">添加本地模型</h2>
          <Btn kind="link" onClick={() => s.go('scan')}>
            扫描目录
          </Btn>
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
              <>
                <p>
                  Basalt{basalt?.variant && ' · ' + basalt.variant} ·{' '}
                  {sizes(preview.info.sizeBytes)}
                </p>
                {basalt?.blocked && <p className="core-issue">{basalt.blocked}</p>}
              </>
            ) : (
              <>
                <p>
                  {preview.info.architecture} · {sizes(preview.info.sizeBytes)} ·{' '}
                  {preview.info.layerCount} 层 · 原生 {k(preview.info.contextTrain)}
                </p>
                <p>
                  自动上下文 {k(plan.contextSize)}　模型预计占用 {sizes(plan.estimatedVramBytes)}
                </p>
                <ProjectorPicker
                  plan={plan}
                  value={preview.projectorName}
                  select={(name) => open(path, true, name ? true : undefined, name)}
                />
                {plan.mmprojAvailable && (
                  <Toggle
                    text="视觉输入"
                    hint={file(plan.mmprojAvailable)}
                    checked={!!plan.mmproj}
                    onChange={(x) => open(path, true, x, preview.projectorName)}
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
                    { path, attachProjector: !!plan?.mmproj, projectorName: preview.projectorName },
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
            {dir && !dir.entries.length && <p>此处没有主模型或子目录</p>}
            {dir?.extras?.length > 0 && (
              <details className="validation">
                <summary>配套文件与不可用项 · {dir.extras.length}</summary>
                {dir.extras.map((x) => (
                  <div key={x.path} className="job">
                    {x.name}
                    <small>
                      {x.reason} · {sizes(x.size)}
                    </small>
                  </div>
                ))}
              </details>
            )}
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
function Deploy({ s, repo, item, picking }) {
  const [selected, select] = useState('')
  const d = s.data
  const options =
    d.coreInfo?.items.filter(
      (c) => item.engines.includes(c.id) && !c.runtimeIssue && (c.ready || c.usingOriginal),
    ) || []
  const core = options.find((c) => c.id === selected) || options[0]
  const path = d.downloadDir + '/' + repo.repo + '/'
  const queued = item.parts.some((p) =>
    d.jobs.some(
      (j) =>
        j.alias === repo.repo + '/' + p.file &&
        ['queued', 'running', 'registering', 'waiting', 'verifying', 'verifyFailed'].includes(
          j.state,
        ),
    ),
  )
  async function start(verify) {
    const files = item.parts.map((p) => p.file + ' · ' + sizes(p.bytes)).join('\n')
    if (
      !confirm(
        (verify
          ? '下载并添加，验证通过后将默认引擎设为 ' + core.name
          : item.deploy
            ? '下载并添加'
            : '下载文件') +
          '？\n' +
          files +
          '\n合计 ' +
          sizes(item.bytes) +
          '\n保存到 ' +
          path +
          '\n' +
          (verify
            ? '空闲时临时启动并测试 2K 短对话，完成后停止。不会停止其他模型。'
            : '不会启动模型或安装引擎。') +
          '\n' +
          item.reason +
          '。实际兼容性以文件检查和试跑为准。',
      )
    )
      return
    if (verify)
      await s.act(
        'deploy',
        {
          repo: repo.repo,
          parts: item.parts,
          engine: core.id,
          dir: d.downloadDir,
          deviceId: repo.deviceId,
        },
        '已加入部署队列',
      )
    else
      for (const f of item.parts)
        await s.act(
          'downloadFile',
          { repo: repo.repo, ...f, downloadOnly: !item.deploy },
          '已加入下载队列',
        )
  }
  const disabled = picking || !d.downloadDir || !!s.busy || queued
  return (
    <div className="job">
      <b>
        {item.recommended ? '推荐 · ' : ''}
        {item.quant} · {sizes(item.bytes)} · {item.kind}
      </b>
      <small>
        {item.file}
        {item.parts.length > 1 ? ' 等 ' + item.parts.length + ' 片' : ''} · {item.reason}
      </small>
      <div className="flex" style={{ flexWrap: 'wrap' }}>
        {item.deploy && core && (
          <>
            <select
              style={{ maxWidth: 205 }}
              aria-label="部署引擎"
              value={core.id}
              onChange={(e) => select(e.target.value)}
            >
              {options.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name} · {c.usingOriginal ? '本机版' : c.current}
                </option>
              ))}
            </select>
            <Btn
              kind="primary"
              disabled={disabled || d.hardware?.id !== repo.deviceId}
              onClick={() => start(true)}
            >
              下载、添加并验证
            </Btn>
          </>
        )}
        {item.deploy && !core && (
          <Btn kind="link" onClick={() => s.go('engines')}>
            安装推理引擎
          </Btn>
        )}
        <Btn disabled={disabled} onClick={() => start(false)}>
          {item.deploy ? '下载并添加' : '下载文件'}
        </Btn>
      </div>
      {item.deploy && (
        <small>{core ? '验证会临时启动，结束后停止。' : ''}下载并添加后需手动启动。</small>
      )}
    </div>
  )
}
function Market({ s }) {
  const [fit, setFit] = useState(false)
  const [purpose, setPurpose] = useState('')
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
  function submit(sort = search.sort, text = query, category = purpose) {
    setSearch({ query: text.trim(), sort, purpose: category })
  }
  const visible = repo?.variants?.filter(
    (f) => f.file.toLowerCase().includes(filter.toLowerCase()) && (!fit || f.fits),
  )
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
      {s.data.persistenceError && <p role="alert">{s.data.persistenceError}</p>}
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
                      verifying: '短对话验证中',
                      waiting: '等待空闲',
                      verifyFailed: '已下载，验证或启用未完成',
                      queued: '排队中',
                      paused: '已暂停',
                      error: '失败',
                      cancelled: '已取消',
                    }[j.state]
                  }{' '}
                  {j.verified ? ' · 已验证并设为默认' : ''} · {sizes(j.received)} / {sizes(j.total)}{' '}
                  · {j.source}
                </small>
                {j.state === 'verifyFailed' && (
                  <Btn onClick={() => s.act('retryVerification', { alias: j.alias })}>重新验证</Btn>
                )}
                {['queued', 'running', 'waiting'].includes(j.state) && (
                  <Btn
                    onClick={async () => {
                      await call('downloadCancel', { alias: j.alias })
                      await s.refresh()
                    }}
                  >
                    取消
                  </Btn>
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
            <label className="flex">
              <input
                type="checkbox"
                style={{ width: 'auto' }}
                checked={fit}
                onChange={(e) => setFit(e.target.checked)}
              />
              仅看适合本机的量化
            </label>
            <small>
              按文件名和查询时的单设备预算初筛，优先 Q4 / Q5。预留约 20%
              给上下文和缓冲区。视觉投影器需单独下载。
            </small>
            {repo.deviceId !== s.data.hardware?.id && <small>设备已变更，请重新打开仓库。</small>}
            {visible?.map((item) => (
              <Deploy key={item.file} s={s} repo={repo} item={item} picking={picking} />
            ))}
            {repo.files.length > 0 && !visible?.length && <small>没有符合筛选条件的文件</small>}
            {!repo.files.length && <p>此仓库没有可下载的 GGUF 文件</p>}
          </>
        ) : (
          <>
            <h3>Hugging Face · GGUF</h3>
            <select
              aria-label="用途分类"
              value={purpose}
              onChange={(e) => {
                const v = e.target.value
                setPurpose(v)
                submit(search.sort, query, v)
              }}
            >
              {[
                ['', '全部用途'],
                ['Instruct', '通用对话'],
                ['Coder', '编程'],
                ['Thinking', '推理'],
                ['VL', '视觉'],
              ].map(([v, n]) => (
                <option key={v} value={v}>
                  {n}
                </option>
              ))}
            </select>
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
function LocalModelsPanel({ openChat }) {
  const service = useService(),
    [opening, setOpening] = useState(false),
    [forms, setForms] = useState({}),
    [tab, setTab] = useState('library'),
    [intent, setIntent] = useState(null),
    [active, choose] = useState(null)
  function go(tab) {
    if (!service.notice?.warn && !service.notice?.key) service.say(null)
    setIntent(null)
    setTab(tab)
  }
  const s = {
    ...service,
    opening,
    async chat(id, pid) {
      if (opening || service.busy) return
      setOpening(true)
      service.say(null)
      try {
        await openChat(id, pid)
      } catch (e) {
        service.say({ msg: '未打开本地对话。' + e.message, warn: true })
        await service.refresh()
      } finally {
        setOpening(false)
      }
    },
    intent,
    async useEngine(id, engine) {
      const d = service.data
      if (!d.coreSession && !d.running.length) {
        if (d.modelEngines[id].selected !== engine) {
          const result = await service.act('setEngine', { id, engine })
          if (!result?.ok) return
          s.updateForm(id, {}, false)
        }
        setIntent(null)
      } else setIntent({ id, engine })
      choose(id)
      setTab('library')
    },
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
            <Memory s={s} />
            {s.data.transfers &&
              (tab === 'market' ||
                tab === 'engines' ||
                s.data.transfers.paused ||
                s.data.transfers.tasks.length > 0) && <Queue s={s} />}
            {(tab !== 'library' ||
              !s.data.models.some((x) => x.id === s.data.coreSession?.id) ||
              (active && active !== s.data.coreSession?.id)) && <CoreSession s={s} />}
            {(tab !== 'engines' || s.data.coreInfo?.task?.id === 'compare') &&
              s.data.coreInfo?.task && (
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
              <Library
                s={s}
                active={active}
                choose={(id) => {
                  setIntent(null)
                  choose(id)
                }}
                add={() => go('add')}
              />
            ) : tab === 'market' ? (
              <Market s={s} />
            ) : tab === 'scan' ? (
              <div className="panel">
                <section>
                  <div className="flex">
                    <h2 className="grow">从目录添加</h2>
                    <Btn onClick={() => go('add')}>选择文件</Btn>
                    <Btn icon="close" aria-label="返回模型库" onClick={() => go('library')} />
                  </div>
                  <Storage
                    s={s}
                    done={(id) => {
                      choose(id)
                      go('library')
                    }}
                  />
                </section>
              </div>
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
    const openChat = localChat.createChatNavigation(ctx, call)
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
        () => <LocalModelsPanel openChat={openChat} />,
      ),
    )
  },
}
