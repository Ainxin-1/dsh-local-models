window.__ModuleLoader__.load({
  id: 'dsh-local-models',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    const API = '/local-models/api'
    const PANEL_ID = 'local-models'

    // ---- bridge -------------------------------------------------------

    const call = (req) =>
      fetch(API, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          // Custom header + JSON content type are both required by the Host:
          // a cross-origin page cannot set either without a CORS preflight the
          // server never answers, which is what blocks CSRF on this route.
          'x-local-models': '1',
        },
        body: JSON.stringify(req),
        // A request that never settles would pin every control it disabled, so
        // give up well past the slowest real operation (a model reload).
        signal: AbortSignal.timeout(120000),
      }).then(async (res) => {
        const text = await res.text().catch(() => '')
        try {
          return text ? JSON.parse(text) : { ok: false, error: `HTTP ${res.status}` }
        } catch {
          return { ok: false, error: `HTTP ${res.status}: ${text.slice(0, 120)}` }
        }
      }).catch((error) => ({ ok: false, error: String(error) }))

    /** Human-readable byte size. */
    const sizeText = (bytes) => {
      if (!Number.isFinite(bytes) || bytes <= 0) return null
      const gb = bytes / 1024 ** 3
      if (gb >= 1) return `${gb.toFixed(2)} GB`
      return `${(bytes / 1024 ** 2).toFixed(0)} MB`
    }

    /** Compact count for download/like totals: 1200 -> 1.2k, 335240 -> 335k. */
    const compactCount = (value) => {
      const n = Number(value)
      if (!Number.isFinite(n) || n <= 0) return '0'
      if (n >= 1e6) return (n / 1e6).toFixed(1).replace(/\.0$/, '') + 'M'
      if (n >= 1e3) return (n / 1e3).toFixed(1).replace(/\.0$/, '') + 'k'
      return String(n)
    }

    // ---- styles -------------------------------------------------------

    const css = {
      // The host gives a custom panel no scroll container of its own, so this
      // root owns the height and the tab body below is the scroll area. Without
      // it the 23-row market list is clipped at the viewport and there is
      // nothing to drag.
      page: {
        padding: '24px 32px',
        maxWidth: '900px',
        height: '100%',
        // When the host renders this panel into an auto-height box, 100% is
        // auto and nothing would scroll — the cap keeps the body bounded.
        maxHeight: '100vh',
        minHeight: 0,
        boxSizing: 'border-box',
        display: 'flex',
        flexDirection: 'column',
        overflow: 'hidden',
        color: 'var(--dsw-alias-label-primary)',
        fontSize: '14px',
        lineHeight: '1.6',
      },
      body: {
        flex: '1 1 auto',
        minHeight: 0,
        maxHeight: 'calc(100vh - 220px)',
        overflowY: 'auto',
        overflowX: 'hidden',
        // Room for the scrollbar so rows do not shift under it.
        paddingRight: '6px',
        // Keep the last row off the panel edge when scrolled to the bottom.
        paddingBottom: '8px',
      },
      title: { fontSize: '20px', fontWeight: 600, marginBottom: '4px' },
      subtitle: {
        color: 'var(--dsw-alias-label-caption)',
        fontSize: '13px',
        marginBottom: '24px',
      },
      tabs: {
        display: 'flex',
        gap: '4px',
        borderBottom: '1px solid var(--dsw-alias-border-secondary, rgba(128,128,128,.2))',
        marginBottom: '20px',
      },
      tab: (active) => ({
        padding: '8px 14px',
        border: 'none',
        background: 'transparent',
        cursor: 'pointer',
        fontSize: '14px',
        color: active
          ? 'var(--dsw-alias-label-primary)'
          : 'var(--dsw-alias-label-caption)',
        borderBottom: active
          ? '2px solid var(--dsw-alias-accent-fill, #3b82f6)'
          : '2px solid transparent',
        marginBottom: '-1px',
        fontFamily: 'inherit',
      }),
      empty: {
        border: '1px dashed var(--dsw-alias-border-secondary, rgba(128,128,128,.3))',
        borderRadius: 'var(--dsw-radius-md, 8px)',
        padding: '48px 24px',
        textAlign: 'center',
        color: 'var(--dsw-alias-label-caption)',
      },
      card: {
        border: '1px solid var(--dsw-alias-border-secondary, rgba(128,128,128,.2))',
        borderRadius: 'var(--dsw-radius-md, 8px)',
        padding: '14px 16px',
        marginBottom: '10px',
      },
      btn: (primary) => ({
        padding: '7px 16px',
        borderRadius: 'var(--dsw-radius-md, 8px)',
        border: primary
          ? 'none'
          : '1px solid var(--dsw-alias-border-secondary, rgba(128,128,128,.3))',
        background: primary ? 'var(--dsw-alias-accent-fill, #3b82f6)' : 'transparent',
        color: primary ? '#fff' : 'var(--dsw-alias-label-primary)',
        cursor: 'pointer',
        fontSize: '13px',
        fontFamily: 'inherit',
        whiteSpace: 'nowrap',
      }),
      row: {
        display: 'flex',
        justifyContent: 'space-between',
        alignItems: 'center',
        gap: '12px',
      },
      mono: {
        fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
        fontSize: '12px',
        color: 'var(--dsw-alias-label-caption)',
      },
      track: {
        height: '6px',
        borderRadius: '3px',
        background: 'var(--dsw-alias-border-secondary, rgba(128,128,128,.25))',
        overflow: 'hidden',
        marginTop: '10px',
      },
      fill: {
        height: '100%',
        background: 'var(--dsw-alias-accent-fill, #3b82f6)',
        transition: 'width 240ms linear',
      },
      badge: (tone) => ({
        display: 'inline-flex',
        alignItems: 'center',
        height: '22px',
        padding: '0 8px',
        borderRadius: '6px',
        fontSize: '12px',
        fontFamily: 'inherit',
        whiteSpace: 'nowrap',
        color: tone === 'error'
          ? 'var(--dsw-alias-label-error, #dc2626)'
          : 'var(--dsw-alias-label-caption)',
      }),
      // Popover cell: label left, value right, chevron at the end — the same
      // shape the host uses for 模型 and 推理等级.
      tierChip: {
        display: 'inline-flex',
        alignItems: 'center',
        gap: '4px',
        height: '26px',
        padding: '0 10px',
        borderRadius: '6px',
        border: '1px solid var(--dsw-alias-border-secondary, rgba(128,128,128,.35))',
        background: 'transparent',
        fontSize: '12px',
        fontFamily: 'inherit',
        cursor: 'pointer',
        whiteSpace: 'nowrap',
      },
      tierInput: {
        width: '92px',
        height: '26px',
        padding: '0 8px',
        borderRadius: '6px',
        border: '1px solid var(--dsw-alias-border-secondary, rgba(128,128,128,.35))',
        background: 'transparent',
        color: 'var(--dsw-alias-label-primary)',
        fontSize: '12px',
        fontFamily: 'inherit',
      },
      menuCell: {
        display: 'flex',
        alignItems: 'center',
        gap: '8px',
        width: '100%',
        minHeight: '34px',
        padding: '0 10px',
        border: 'none',
        background: 'transparent',
        color: 'var(--dsw-alias-label-primary)',
        fontSize: '13px',
        fontFamily: 'inherit',
        textAlign: 'left',
        cursor: 'pointer',
        borderRadius: 'var(--dsw-radius-sm, 6px)',
      },
      menuCellLabel: {
        flex: 'none',
        color: 'var(--dsw-alias-label-primary)',
        fontSize: '13px',
      },
      menuCellValue: {
        flex: '1 1 auto',
        minWidth: 0,
        textAlign: 'right',
        color: 'var(--dsw-alias-label-caption)',
        fontSize: '13px',
        overflow: 'hidden',
        textOverflow: 'ellipsis',
        whiteSpace: 'nowrap',
      },
      menuCellChevron: {
        flex: 'none',
        color: 'var(--dsw-alias-label-caption)',
        fontSize: '13px',
        lineHeight: 1,
      },
      menuNote: {
        padding: '2px 10px 4px',
        fontSize: '11px',
        color: 'var(--dsw-alias-label-caption)',
      },
      // Sub-pane header: back chevron plus the pane title.
      menuBack: {
        display: 'flex',
        alignItems: 'center',
        gap: '4px',
        width: '100%',
        minHeight: '34px',
        padding: '0 10px 0 4px',
        border: 'none',
        background: 'transparent',
        color: 'var(--dsw-alias-label-primary)',
        fontSize: '13px',
        fontFamily: 'inherit',
        textAlign: 'left',
        cursor: 'pointer',
      },
      menuBackChevron: {
        flex: 'none',
        color: 'var(--dsw-alias-label-caption)',
        fontSize: '15px',
        lineHeight: 1,
        width: '16px',
        textAlign: 'center',
      },
      // Sub-pane option row: value left, check on the right when selected.
      menuOption: {
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: '8px',
        width: '100%',
        minHeight: '34px',
        padding: '0 12px',
        border: 'none',
        color: 'var(--dsw-alias-label-primary)',
        fontSize: '13px',
        fontFamily: 'inherit',
        textAlign: 'left',
        cursor: 'pointer',
        borderRadius: 'var(--dsw-radius-sm, 6px)',
      },
      menuCheck: {
        flex: 'none',
        color: 'var(--dsw-alias-label-primary)',
        fontSize: '13px',
      },
      browseRow: (selectable) => ({
        display: 'flex',
        alignItems: 'center',
        gap: '8px',
        width: '100%',
        padding: '7px 10px',
        border: 'none',
        background: 'transparent',
        color: selectable
          ? 'var(--dsw-alias-label-primary)'
          : 'var(--dsw-alias-label-caption)',
        cursor: 'pointer',
        fontSize: '13px',
        fontFamily: 'inherit',
        textAlign: 'left',
        borderRadius: 'var(--dsw-radius-sm, 6px)',
      }),
      crumb: {
        fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
        fontSize: '12px',
        color: 'var(--dsw-alias-label-caption)',
        overflow: 'hidden',
        textOverflow: 'ellipsis',
        whiteSpace: 'nowrap',
        flex: 1,
        minWidth: 0,
      },
    }

    // ---- file browser --------------------------------------------------

    /**
     * In-app browser for `.gguf` files.
     *
     * Built from Host listings rather than a native dialog: the Electron
     * `dialog` module is not reachable from a plugin, and the shipped pickers
     * only choose directories.
     */
    function FileBrowser({ onPick, onClose }) {
      const [listing, setListing] = React.useState(null)
      const [error, setError] = React.useState(null)
      const [loading, setLoading] = React.useState(false)

      const go = React.useCallback((path) => {
        setLoading(true)
        setError(null)
        void call({ op: 'browse', path }).then((r) => {
          setLoading(false)
          if (r.ok) setListing(r)
          else {
            setError(r.error)
            // Keep the last good listing on screen; only the message changes.
          }
        })
      }, [])

      // Open at the home directory so the first view is somewhere useful.
      React.useEffect(() => { go('') }, [go])

      const entries = listing?.entries ?? []

      return h('div', { style: { ...css.card, marginTop: '12px' } },
        h('div', { style: { ...css.row, marginBottom: '10px' } },
          h('div', { style: css.crumb, title: listing?.path || '选择位置' },
            listing?.path ? listing.path : '选择位置'),
          h('div', { style: { display: 'flex', gap: '8px', flex: 'none' } },
            listing && listing.parent !== undefined && listing.parent !== null && listing.parent !== ''
              ? h('button', { style: css.btn(false), onClick: () => go(listing.parent) }, '上一级')
              : null,
            listing && listing.path
              ? h('button', { style: css.btn(false), onClick: () => go('') }, '盘符')
              : null,
            listing && listing.home && listing.path !== listing.home
              ? h('button', { style: css.btn(false), onClick: () => go(listing.home) }, '主目录')
              : null,
            h('button', { style: css.btn(false), onClick: onClose }, '关闭'),
          ),
        ),

        error ? h('div', { style: { ...css.mono, marginBottom: '8px' } }, error) : null,
        loading ? h('div', { style: css.mono }, '读取中…') : null,

        entries.length === 0 && !loading
          ? h('div', { style: { ...css.mono, padding: '12px 10px' } },
              '这里没有文件夹，也没有 .gguf 文件。')
          : h('div', { style: { maxHeight: '300px', overflowY: 'auto' } },
              ...entries.map((entry) =>
                h('button', {
                  key: entry.path,
                  style: css.browseRow(entry.kind === 'dir' || entry.kind === 'file'),
                  onClick: () =>
                    entry.kind === 'dir' ? go(entry.path) : onPick(entry.path),
                  title: entry.path,
                },
                  h('span', { style: { flex: 'none', width: '16px', opacity: 0.6 } },
                    entry.kind === 'dir' ? '📁' : '📄'),
                  h('span', { style: { flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } },
                    entry.name),
                  entry.size
                    ? h('span', { style: { ...css.mono, flex: 'none' } }, sizeText(entry.size))
                    : null,
                ),
              ),
            ),
      )
    }

    // ---- preflight card -------------------------------------------------

    /** One `label: value` line; a null value renders as a placeholder. */
    function Field({ label, value, hint }) {
      return h('div', { style: { display: 'flex', gap: '12px', fontSize: '13px', lineHeight: '1.9' } },
        h('span', { style: { ...css.mono, width: '96px', flex: 'none' } }, label),
        h('span', null,
          value === null || value === undefined
            ? h('span', { style: css.mono }, '[—]')
            : value,
        ),
        hint ? h('span', { style: css.mono }, hint) : null,
      )
    }

    /**
     * What was found in the file, before committing to it.
     *
     * Every number here comes from the GGUF header and a VRAM probe; nothing is
     * guessed, and a missing input shows `[—]` rather than a plausible figure.
     */
    function Preflight({ result, onCancel, onConfirm, busy }) {
      const { info, plan, companions, hardware } = result
      const roleText = { chat: '对话模型', projector: '视觉投影器', embedding: '嵌入模型' }[info.role]
      const gb = (bytes) => `${(bytes / 1024 ** 3).toFixed(2)} GB`

      const projector = companions?.projector ?? []
      const shards = companions?.shards ?? []
      const adapters = companions?.adapters ?? []
      const problems = companions?.problems ?? []

      const fitsBadge = plan.fitsEntirely === true
        ? { text: '可以全量放显存', color: 'var(--dsw-alias-label-success, #16a34a)' }
        : plan.fitsEntirely === false
          ? { text: '放不下全部层', color: 'var(--dsw-alias-label-error, #dc2626)' }
          : { text: '无法估算', color: 'var(--dsw-alias-label-caption)' }

      return h('div', { style: { ...css.card, marginTop: '12px' } },
        h('div', { style: { ...css.row, marginBottom: '10px' } },
          h('div', { style: { fontWeight: 500, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis' } },
            info.path.split(/[\\/]/).pop()),
          h('span', { style: { ...css.mono, color: fitsBadge.color, flex: 'none' } }, fitsBadge.text),
        ),

        h(Field, { label: '架构', value: info.architecture, hint: roleText }),
        h(Field, { label: '大小', value: gb(info.sizeBytes) }),
        h(Field, {
          label: '层数',
          value: info.layerCount === null ? null : String(info.layerCount),
          hint: info.kvStride ? `（每 ${info.kvStride} 层 1 层有 KV，共 ${info.kvLayerCount} 层）` : null,
        }),
        h(Field, { label: '原生上下文', value: info.contextTrain === null ? null : info.contextTrain.toLocaleString() }),

        h('div', { style: { borderTop: '1px solid var(--dsw-alias-border-secondary, rgba(128,128,128,.2))', margin: '10px 0' } }),

        h(Field, { label: '推荐上下文', value: plan.contextSize === null ? null : plan.contextSize.toLocaleString() }),
        h(Field, { label: 'KV 类型', value: plan.kvType }),
        // Labelled for what it measures. Compute buffers are extra and are
        // covered by the reserve, so calling this "预计显存" read as a promise
        // the running model then broke by ~0.4 GB.
        h(Field, {
          label: '模型 + KV',
          value: plan.estimatedVramBytes === null ? null : gb(plan.estimatedVramBytes),
          // The source is printed because the budget is no longer always a
          // dedicated card: an AMD APU reports shared memory, and a CPU-only
          // machine reports system RAM. Same number, very different meaning.
          hint: hardware?.vramMiB
            ? `（${hardware.name ? `${hardware.name} · ` : ''}可用预算 ${(hardware.vramMiB / 1024).toFixed(1)} GB，来源 ${hardware.source}${hardware.backend ? ` / ${hardware.backend}` : ''}，另留 ${hardware.reserveMiB} MiB 给系统与计算缓冲区）`
            : null,
        }),

        projector.length
          ? h('div', { style: { marginTop: '12px' } },
              h('div', { style: { ...css.mono, marginBottom: '4px' } }, '发现的视觉投影器'),
              ...projector.map((p) =>
                h('div', { key: p.path, style: { fontSize: '13px' } },
                  `· ${p.name}  ${gb(p.sizeBytes)}`,
                  p.matches ? '' : h('span', { style: { color: 'var(--dsw-alias-label-error, #dc2626)' } }, '  （维度不匹配）'),
                ),
              ),
            )
          : null,

        shards.length
          ? h('div', { style: { marginTop: '8px', ...css.mono } },
              `发现 ${shards.length} 个分片文件`)
          : null,

        adapters.length
          ? h('div', { style: { marginTop: '8px', ...css.mono } },
              `发现 ${adapters.length} 个 LoRA 适配器（需手动启用，不默认挂载）`)
          : null,

        problems.length
          ? h('div', { style: { marginTop: '10px' } },
              ...problems.map((text, i) =>
                h('div', {
                  key: i,
                  style: {
                    fontSize: '13px',
                    color: 'var(--dsw-alias-label-error, #dc2626)',
                    marginBottom: '2px',
                  },
                }, `⚠ ${text}`),
              ),
            )
          : null,

        plan.warnings?.length
          ? h('div', { style: { marginTop: '10px' } },
              ...plan.warnings.map((text, i) =>
                h('div', { key: i, style: { ...css.mono, marginBottom: '2px' } }, `· ${text}`),
              ),
            )
          : null,

        h('div', { style: { ...css.row, marginTop: '14px' } },
          h('span', { style: css.mono },
            result.alreadyAdded ? '这个模型已经在列表里了' : '确认后即可在列表里启动'),
          h('div', { style: { display: 'flex', gap: '8px' } },
            h('button', { style: css.btn(false), onClick: onCancel },
              result.alreadyAdded ? '关闭' : '取消'),
            result.alreadyAdded
              ? null
              : h('button', { style: css.btn(true), onClick: onConfirm, disabled: busy },
                  busy ? '添加中…' : '确认添加'),
          ),
        ),
      )
    }

    // ---- panels -------------------------------------------------------

    /** The installed-models tab. */
    function InstalledTab() {
      const [state, setState] = React.useState({ models: [], currentId: null })
      const [status, setStatus] = React.useState(null)
      const [busy, setBusy] = React.useState(false)
      const [busyId, setBusyId] = React.useState(null)
      const [picking, setPicking] = React.useState(false)
      const [pending, setPending] = React.useState(null)
      const [notice, setNotice] = React.useState(null)

      const refresh = React.useCallback(() => {
        void call({ op: 'list' }).then((r) => {
          if (r.ok) setState({ models: r.models ?? [], currentId: r.currentId ?? null })
        })
        void call({ op: 'status' }).then((r) => {
          if (r.ok) setStatus(r)
        })
      }, [])

      React.useEffect(() => {
        refresh()
        // Model starts are slow; a light poll keeps the badges honest without
        // pretending to know when a process will be ready.
        const timer = setInterval(refresh, 5000)
        return () => clearInterval(timer)
      }, [refresh])

      const running = status?.running ?? []

      const startModel = (id) => {
        setBusyId(id)
        setNotice(null)
        void call({ op: 'start', id }).then((r) => {
          setBusyId(null)
          if (!r.ok) {
            setNotice({ kind: 'error', text: r.error })
            return
          }
          setNotice({
            kind: 'info',
            text: r.registered
              ? `已启动并接入模型选择器（${r.endpoint}）。打开模型菜单即可选到它。`
              : `已启动（${r.endpoint}），但自动接入失败：${r.registerError}。可在设置里手动添加这个地址。`,
          })
          refresh()
        })
      }

      const stopModel = (id) => {
        setBusyId(id)
        setNotice(null)
        void call({ op: 'stop', id }).then((r) => {
          setBusyId(null)
          if (!r.ok) setNotice({ kind: 'error', text: r.error })
          refresh()
        })
      }

      const setContext = (id, contextSize) => {
        setBusyId(id)
        setNotice(null)
        return call({ op: 'setContext', id, contextSize }).then((r) => {
          setBusyId(null)
          if (!r.ok) {
            setNotice({ kind: 'error', text: r.error })
            return r
          }
          setNotice(r.warning ? { kind: 'info', text: r.warning } : null)
          refresh()
          return r
        })
      }

      const setThinking = (id, disable) => {
        setBusyId(id)
        setNotice(null)
        return call({ op: 'setThinking', id, disable }).then((r) => {
          setBusyId(null)
          if (!r.ok) {
            setNotice({ kind: 'error', text: r.error })
            return r
          }
          setNotice(
            r.needsRestart
              ? { kind: 'info', text: '已保存，重启模型后生效' }
              : null,
          )
          refresh()
          return r
        })
      }

      const setProjector = (id, enable) => {
        setBusyId(id)
        setNotice(null)
        return call({ op: 'setProjector', id, enable }).then((r) => {
          setBusyId(null)
          if (!r.ok) {
            setNotice({ kind: 'error', text: r.error })
            return r
          }
          setNotice(r.needsRestart
            ? { kind: 'info', text: '已保存，重启模型后生效' }
            : null)
          refresh()
          return r
        })
      }

      const setSpeculative = (id, enable) => {
        setBusyId(id)
        setNotice(null)
        return call({ op: 'setSpeculative', id, enable }).then((r) => {
          setBusyId(null)
          if (!r.ok) {
            setNotice({ kind: 'error', text: r.error })
            return r
          }
          setNotice(null)
          refresh()
          return r
        })
      }

      const setLan = (id, enable, extra = {}) => {
        setBusyId(id)
        setNotice(null)
        return call({ op: 'setLan', id, enable, ...extra }).then((r) => {
          setBusyId(null)
          if (!r.ok) {
            setNotice({ kind: 'error', text: r.error })
            return r
          }
          setNotice(null)
          // A freshly minted key is shown once, like a hosted API does.
          if (r.generated) setRevealedKey({ id, key: r.generated })
          refresh()
          return r
        })
      }

      const [customFor, setCustomFor] = React.useState(null)
      const [customK, setCustomK] = React.useState('')
      // A key returned by the Host, shown once until dismissed.
      const [revealedKey, setRevealedKey] = React.useState(null)

      const submitCustom = (id) => {
        const k = Number(customK)
        if (!Number.isFinite(k) || k <= 0) {
          setNotice({ kind: 'error', text: '请输入大于 0 的数字（单位 K）' })
          return
        }
        // Whole K, floored, so 1.5 K means 1536 tokens rather than a fraction.
        void setContext(id, Math.max(512, Math.round(k * 1024))).then((r) => {
          if (r?.ok) { setCustomFor(null); setCustomK('') }
        })
      }

      // Choosing a file only inspects it; nothing is recorded until the
      // preflight card is confirmed.
      const pick = (path) => {
        setPicking(false)
        setBusy(true)
        setNotice(null)
        void call({ op: 'inspect', path }).then((r) => {
          setBusy(false)
          if (!r.ok) {
            setNotice({ kind: 'error', text: r.error })
            return
          }
          setPending({ path, ...r })
        })
      }

      const confirm = () => {
        if (!pending) return
        setBusy(true)
        void call({ op: 'add', path: pending.path }).then((r) => {
          setBusy(false)
          if (!r.ok) {
            setNotice({ kind: 'error', text: r.error })
            return
          }
          setPending(null)
          setNotice(null)
          refresh()
        })
      }

      const remove = (id) => {
        void call({ op: 'remove', id }).then(refresh)
      }

      const noticeBar = notice
        ? h('div', {
            style: {
              marginTop: '12px',
              padding: '8px 12px',
              borderRadius: 'var(--dsw-radius-md, 8px)',
              border: '1px solid var(--dsw-alias-border-secondary, rgba(128,128,128,.3))',
              color: notice.kind === 'error'
                ? 'var(--dsw-alias-label-error, #dc2626)'
                : 'var(--dsw-alias-label-caption)',
              fontSize: '13px',
              wordBreak: 'break-all',
            },
          }, notice.text)
        : null

      // A missing server path is a configuration problem, not a user error —
      // and it is now something the Host has already searched for, so the
      // message names every place it looked instead of blaming the setting.
      const serverWarning = status && !status.serverExeFound
        ? h('div', { style: { ...css.mono, marginBottom: '10px' } },
            '找不到 llama-server。已查找：插件配置 serverExe、环境变量 LLAMA_SERVER、<模型目录>/bin/llama-server、PATH。')
        : null

      const browser = picking
        ? h(FileBrowser, { onPick: pick, onClose: () => setPicking(false) })
        : null

      const preflight = pending
        ? h(Preflight, {
            result: pending,
            busy,
            onCancel: () => setPending(null),
            onConfirm: confirm,
          })
        : null

      const addButton = h('button', {
        style: css.btn(state.models.length === 0),
        onClick: () => { setNotice(null); setPending(null); setPicking(true) },
        disabled: busy,
      }, busy ? '读取中…' : '添加本地模型')

      if (state.models.length === 0) {
        return h('div', null,
          serverWarning,
          h('div', { style: css.empty },
            h('div', { style: { marginBottom: '16px' } }, '还没有添加本地模型'),
            browser || pending ? null : addButton,
          ),
          browser,
          preflight,
          noticeBar,
          h('p', { style: { ...css.mono, marginTop: '12px' } },
            '选文件 → 读文件头 → 给出推荐参数 → 启动。'),
        )
      }

      return h('div', null,
        serverWarning,
        ...state.models.map((m) => {
          const live = (running.find((r) => r.id === m.id)) ?? null
          const busyThis = busyId === m.id
          // Thinking is on unless the disable flag is set; every piece of UI
          // below talks about "thinking", never about the flag.
          const thinkingOn = !m.launch?.disableThinking
          return h('div', { key: m.id, style: css.card },
            h('div', { style: css.row },
              h('div', { style: { minWidth: 0 } },
                h('div', { style: { fontWeight: 500 } }, m.name),
                h('div', { style: css.mono }, m.path),
                h('div', { style: { ...css.mono, marginTop: '4px' } },
                  // The file carries an internal architecture id (`qwen35`), not
                  // a product name; `archLabel` overrides what is shown.
                  (m.archLabel ?? (m.architecture ? `架构 ${m.architecture}` : '架构 [—]'))
                  + ` · ${(m.sizeBytes / 1024 ** 3).toFixed(2)} GB`),
                live
                  ? h('div', { style: { ...css.mono, marginTop: '4px' } },
                      `运行中 · ${live.endpoint}  (pid ${live.pid})`)
                  : null,
                // Why start would refuse, in the Host's own words. Without it
                // the button was simply disabled and the reason lived in a log.
                !live && status?.launchFailures?.[m.id]
                  ? h('div', {
                      style: {
                        ...css.mono,
                        marginTop: '4px',
                        color: 'var(--dsw-alias-label-error, #dc2626)',
                      },
                    }, `无法自动生成启动参数：${status.launchFailures[m.id]}`)
                  : null,
              ),
              h('div', { style: { display: 'flex', gap: '8px', flex: 'none' } },
                h('button', {
                  style: css.btn(!live),
                  disabled: busyThis || !status?.serverExeFound,
                  onClick: () => live ? stopModel(m.id) : startModel(m.id),
                }, busyThis ? '处理中…' : live ? '停止' : '启动'),
                h('button', { style: css.btn(false), onClick: () => remove(m.id) }, '删除'),
              ),
            ),

            // Context tiers live here rather than in the chat popover: that is
            // where a model's launch parameters belong, and it mirrors how
            // WorkBuddy exposes its ContextTable on its own settings page.
            (m.launch?.tiers ?? []).length
              ? h('div', { style: { marginTop: '10px' } },
                  h('div', { style: { ...css.mono, marginBottom: '6px' } },
                    '上下文窗口'
                    + (m.launch.maxContext
                      ? `（显存够约 ${Math.round(m.launch.maxContext / 1024)}K，模型原生 ${Math.round((m.launch.nativeContext ?? 0) / 1024)}K）`
                      : ''),
                  ),
                  h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: '6px' } },
                    ...(m.launch.tiers).map((tier) => {
                      const active = tier === m.launch.contextSize
                      return h('button', {
                        key: tier,
                        style: {
                          ...css.tierChip,
                          background: active
                            ? 'var(--dsw-alias-accent-fill, #3b82f6)'
                            : 'transparent',
                          color: active
                            ? '#fff'
                            : 'var(--dsw-alias-label-primary)',
                        },
                        disabled: busyId === m.id,
                        onClick: () => setContext(m.id, tier),
                      },
                        `${(tier / 1024).toFixed(0)}K`,
                        active ? ' ✓' : '',
                      )
                    }),
                    // A hand-entered size has no chip in the ladder, so the row
                    // would show nothing selected. Give it one, so the current
                    // value is visible the same way a preset is.
                    m.launch.contextSize && !(m.launch.tiers ?? []).includes(m.launch.contextSize)
                      ? h('button', {
                          key: 'custom-active',
                          style: {
                            ...css.tierChip,
                            background: 'var(--dsw-alias-accent-fill, #3b82f6)',
                            color: '#fff',
                          },
                          disabled: busyId === m.id,
                          onClick: () => {
                            setCustomFor(m.id)
                            setCustomK(String(Math.round(m.launch.contextSize / 1024)))
                          },
                        }, `${(m.launch.contextSize / 1024).toFixed(1).replace(/\.0$/, '')}K ✓`)
                      : null,
                    // A free-form size, in K, for anything the ladder misses.
                    h('button', {
                      style: {
                        ...css.tierChip,
                        borderStyle: 'dashed',
                        background: customFor === m.id ? 'var(--dsw-alias-interactive-bg-hover)' : 'transparent',
                      },
                      disabled: busyId === m.id,
                      onClick: () => {
                        setCustomFor(customFor === m.id ? null : m.id)
                        setCustomK(String(Math.round((m.launch.contextSize ?? 0) / 1024)))
                      },
                    }, '自定义…'),
                  ),
                  customFor === m.id
                    ? h('div', { style: { display: 'flex', alignItems: 'center', gap: '6px', marginTop: '8px' } },
                        h('input', {
                          type: 'number',
                          min: '1',
                          step: '1',
                          value: customK,
                          autoFocus: true,
                          onChange: (event) => setCustomK(event.target.value),
                          onKeyDown: (event) => {
                            if (event.key === 'Enter') submitCustom(m.id)
                            if (event.key === 'Escape') { setCustomFor(null); setCustomK('') }
                          },
                          style: css.tierInput,
                        }),
                        h('span', { style: css.mono }, 'K'),
                        h('button', {
                          style: css.btn(false),
                          disabled: busyId === m.id,
                          onClick: () => submitCustom(m.id),
                        }, '确定'),
                        h('button', {
                          style: css.btn(false),
                          onClick: () => { setCustomFor(null); setCustomK('') },
                        }, '取消'),
                      )
                    : null,
                  live
                    ? h('div', { style: { ...css.mono, marginTop: '6px' } },
                        '模型运行中，改档位需重启后生效')
                    : null,

                  // Same shape as the 本地模型 row: a state word and a switch,
                  // where the switch means "the feature is on" rather than
                  // "the disable flag is set". Naming it after the disable flag
                  // read as a double negative next to a lit switch.
                  h('div', { style: { display: 'flex', alignItems: 'center', gap: '8px', marginTop: '10px' } },
                    h('span', { style: { fontSize: '13px' } }, '思考'),
                    h('span', { style: css.mono }, thinkingOn ? '开启' : '关闭'),
                    h('span', { style: { flex: '1 1 auto' } }),
                    h('button', {
                      type: 'button',
                      role: 'switch',
                      'aria-checked': thinkingOn,
                      'aria-label': '思考',
                      disabled: busyId === m.id,
                      onClick: () => setThinking(m.id, thinkingOn),
                      style: {
                        position: 'relative',
                        flex: 'none',
                        width: '36px',
                        height: '20px',
                        borderRadius: '10px',
                        border: 'none',
                        padding: 0,
                        cursor: busyId === m.id ? 'default' : 'pointer',
                        background: thinkingOn
                          ? 'var(--dsw-alias-accent-fill, #3b82f6)'
                          : 'var(--dsw-alias-interactive-bg-hover, rgba(128,128,128,.35))',
                        transition: 'background 120ms ease',
                      },
                    }, h('span', {
                      style: {
                        position: 'absolute',
                        top: '2px',
                        left: '2px',
                        width: '16px',
                        height: '16px',
                        borderRadius: '50%',
                        background: '#fff',
                        transform: thinkingOn ? 'translateX(16px)' : 'translateX(0)',
                        transition: 'transform 120ms ease',
                        boxShadow: '0 1px 2px rgba(0,0,0,0.25)',
                      },
                    })),
                    h('span', { style: css.mono },
                      thinkingOn ? '关闭思考约省 80% token' : ''),
                  ),

                  // Vision needs the same visible state as thinking: once the
                  // preflight card is dismissed there was nothing telling the
                  // user whether a projector was attached.
                  (() => {
                    const active = Boolean(m.launch?.mmproj)
                    const available = Boolean(m.launch?.mmprojAvailable)
                    const projectorName = m.launch?.mmprojAvailable
                      ? m.launch.mmprojAvailable.split(/[\\/]/).pop()
                      : null
                    const canToggle = available || active
                    return h('div', { style: { display: 'flex', alignItems: 'center', gap: '8px', marginTop: '8px' } },
                      h('span', { style: { fontSize: '13px' } }, '视觉'),
                      h('span', { style: css.mono },
                        active ? '开启' : canToggle ? '关闭' : '无投影器'),
                      h('span', { style: { flex: '1 1 auto' } }),
                      h('button', {
                        type: 'button',
                        role: 'switch',
                        'aria-checked': active,
                        'aria-label': '视觉',
                        disabled: busyId === m.id || !canToggle,
                        onClick: () => setProjector(m.id, !active),
                        style: {
                          position: 'relative',
                          flex: 'none',
                          width: '36px',
                          height: '20px',
                          borderRadius: '10px',
                          border: 'none',
                          padding: 0,
                          cursor: !canToggle ? 'default' : 'pointer',
                          opacity: canToggle ? 1 : 0.45,
                          background: active
                            ? 'var(--dsw-alias-accent-fill, #3b82f6)'
                            : 'var(--dsw-alias-interactive-bg-hover, rgba(128,128,128,.35))',
                          transition: 'background 120ms ease',
                        },
                      }, h('span', {
                        style: {
                          position: 'absolute',
                          top: '2px',
                          left: '2px',
                          width: '16px',
                          height: '16px',
                          borderRadius: '50%',
                          background: '#fff',
                          transform: active ? 'translateX(16px)' : 'translateX(0)',
                          transition: 'transform 120ms ease',
                          boxShadow: '0 1px 2px rgba(0,0,0,0.25)',
                        },
                      })),
                      h('span', { style: css.mono }, projectorName ?? ''),
                    )
                  })(),

                  // Speculative decoding. Only offered for files that carry a
                  // draft head — on a plain model MTP drafting measured a fifth
                  // of normal speed, so an unconditional switch would be a trap.
                  m.launch?.hasDraftHead
                    ? (() => {
                        const on = m.speculative ?? m.launch?.speculative ?? false
                        return h('div', {
                          style: { display: 'flex', alignItems: 'center', gap: '8px', marginTop: '8px' },
                        },
                          h('span', { style: { fontSize: '13px' } }, '投机解码'),
                          h('span', { style: css.mono }, on ? '开启' : '关闭'),
                          h('span', { style: { flex: '1 1 auto' } }),
                          h('button', {
                            type: 'button',
                            role: 'switch',
                            'aria-checked': on,
                            'aria-label': '投机解码',
                            disabled: busyId === m.id,
                            onClick: () => void setSpeculative(m.id, !on),
                            style: {
                              position: 'relative', flex: 'none', width: '36px', height: '20px',
                              borderRadius: '10px', border: 'none', padding: 0,
                              cursor: busyId === m.id ? 'default' : 'pointer',
                              background: on
                                ? 'var(--dsw-alias-accent-fill, #3b82f6)'
                                : 'var(--dsw-alias-interactive-bg-hover, rgba(128,128,128,.35))',
                              transition: 'background 120ms ease',
                            },
                          }, h('span', {
                            style: {
                              position: 'absolute', top: '2px', left: '2px', width: '16px', height: '16px',
                              borderRadius: '50%', background: '#fff',
                              transform: on ? 'translateX(16px)' : 'translateX(0)',
                              transition: 'transform 120ms ease',
                              boxShadow: '0 1px 2px rgba(0,0,0,0.25)',
                            },
                          })),
                          h('span', { style: { ...css.mono, maxWidth: '320px' } },
                            on
                              ? '代码类 1.7×，上下文上限约 15K'
                              : '常规速度，可用完整上下文'),
                        )
                      })()
                    : null,

                  // LAN exposure. Off by default: a keyless server on 0.0.0.0 is
                  // reachable by every device on the network, so turning it on
                  // mints a key rather than asking the user to invent one.
                  (() => {
                    const on = Boolean(m.lanAccess)
                    const masked = status?.apiKeys?.[m.id] ?? null
                    const port = live?.port ?? m.port
                    const hosts = status?.lanAddresses ?? []
                    const shown = revealedKey?.id === m.id ? revealedKey.key : null
                    return h('div', { style: { marginTop: '8px' } },
                      h('div', { style: { display: 'flex', alignItems: 'center', gap: '8px' } },
                        h('span', { style: { fontSize: '13px' } }, '局域网'),
                        h('span', { style: css.mono }, on ? '已开启' : '仅本机'),
                        h('span', { style: { flex: '1 1 auto' } }),
                        h('button', {
                          type: 'button',
                          role: 'switch',
                          'aria-checked': on,
                          'aria-label': '局域网访问',
                          disabled: busyId === m.id,
                          onClick: () => void setLan(m.id, !on),
                          style: {
                            position: 'relative',
                            flex: 'none',
                            width: '36px',
                            height: '20px',
                            borderRadius: '10px',
                            border: 'none',
                            padding: 0,
                            cursor: busyId === m.id ? 'default' : 'pointer',
                            background: on
                              ? 'var(--dsw-alias-accent-fill, #3b82f6)'
                              : 'var(--dsw-alias-interactive-bg-hover, rgba(128,128,128,.35))',
                            transition: 'background 120ms ease',
                          },
                        }, h('span', {
                          style: {
                            position: 'absolute',
                            top: '2px',
                            left: '2px',
                            width: '16px',
                            height: '16px',
                            borderRadius: '50%',
                            background: '#fff',
                            transform: on ? 'translateX(16px)' : 'translateX(0)',
                            transition: 'transform 120ms ease',
                            boxShadow: '0 1px 2px rgba(0,0,0,0.25)',
                          },
                        })),
                        h('button', {
                          style: { ...css.btn(false), height: '26px', padding: '0 10px', fontSize: '12px' },
                          disabled: busyId === m.id,
                          onClick: () => void setLan(m.id, on, { regenerateKey: true }),
                        }, masked ? '重新生成密钥' : '生成密钥'),
                      ),

                      // Key state: the full value only right after it is minted,
                      // afterwards just the tail.
                      h('div', { style: { ...css.mono, marginTop: '6px', display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' } },
                        h('span', null, 'API Key'),
                        shown
                          ? h('span', { style: { color: 'var(--dsw-alias-label-primary)', wordBreak: 'break-all' } }, shown)
                          : h('span', null, masked ?? '（未生成）'),
                        shown
                          ? h('button', {
                              style: { ...css.btn(false), height: '22px', padding: '0 8px', fontSize: '11px' },
                              onClick: () => {
                                void navigator.clipboard?.writeText(shown)
                                setNotice({ kind: 'info', text: '已复制到剪贴板' })
                              },
                            }, '复制')
                          : null,
                        shown
                          ? h('button', {
                              style: { ...css.btn(false), height: '22px', padding: '0 8px', fontSize: '11px' },
                              onClick: () => setRevealedKey(null),
                            }, '收起')
                          : null,
                      ),

                      // The addresses another device can actually use.
                      on && hosts.length
                        ? h('div', { style: { ...css.mono, marginTop: '6px' } },
                            ...hosts.map((ip) =>
                              h('div', { key: ip }, `http://${ip}:${port}/v1`)),
                            h('div', { style: { marginTop: '2px' } }, '请求头：Authorization: Bearer <上面的 Key>'),
                          )
                        : null,
                    )
                  })(),
                )
              : null,
          )
        }),
        h('div', { style: { marginTop: '16px' } }, browser || pending ? null : addButton),
        browser,
        preflight,
        noticeBar,
      )
    }

    /**
     * One catalog row. Split out of MarketTab so the three states (running,
     * downloaded, idle) can be rendered and checked on their own — the tab
     * itself needs a live fetch to leave its loading state.
     */
    function MarketRow(props) {
      const { entry, busy, rate, onDownload, onCancel } = props
      const progress = entry.progress
      const state = progress?.state
      const total = progress?.total || entry.bytes
      const received = progress?.received ?? 0
      const percent = total > 0 ? Math.min(100, Math.round((received / total) * 100)) : 0

      let action
      if (state === 'running') {
        action = h('button', { style: css.btn(false), onClick: () => onCancel(entry.alias) }, '取消')
      } else if (entry.registered) {
        action = h('span', { style: css.badge('muted') }, '已在列表')
      } else if (entry.downloaded) {
        action = h('span', { style: css.badge('muted') }, '已下载 · 未登记')
      } else {
        action = h('button', {
          style: css.btn(true),
          disabled: busy,
          onClick: () => onDownload(entry.alias),
        }, busy ? '提交中…' : '下载')
      }

      return h('div', { style: css.card },
        h('div', { style: css.row },
          h('div', { style: { minWidth: 0 } },
            h('div', { style: { fontWeight: 500 } }, entry.alias),
            h('div', { style: css.mono }, entry.repo + ' · ' + entry.file),
            h('div', { style: { ...css.mono, marginTop: '2px' } },
              (sizeText(entry.bytes) ?? '—')
              // The catalog note often repeats the size ("2.3 GB · 推荐起步");
              // the byte count above is authoritative, so strip the duplicate.
              + (entry.note.replace(/^\s*[\d.]+\s*(GB|MB)\s*·?\s*/i, '').trim() || '')),
          ),
          action,
        ),
        state === 'running'
          ? h('div', null,
              h('div', { style: css.track }, h('div', { style: { ...css.fill, width: percent + '%' } })),
              h('div', { style: { ...css.mono, marginTop: '6px' } },
                (sizeText(received) ?? '0 MB') + ' / ' + (sizeText(total) ?? '—')
                + ' · ' + percent + '%'
                + (rate ? ' · ' + rate : '')
                + (progress?.url ? ' · ' + progress.url.replace(/^https?:\/\//, '').slice(0, 40) : '')),
            )
          : null,
        state === 'error' && progress?.error
          ? h('div', { style: { ...css.mono, marginTop: '8px', color: 'var(--dsw-alias-label-error, #dc2626)' } }, progress.error)
          : null,
        state === 'cancelled'
          ? h('div', { style: { ...css.mono, marginTop: '8px' } }, '已取消（再次下载会从断点续传）')
          : null,
      )
    }

    /**     * The marketplace tab: the same catalog install.sh offers, downloaded
     * mirror-first (HF_ENDPOINT → hf-mirror → ModelScope → huggingface).
     *
     * The host starts the transfer and returns immediately; this tab polls
     * `catalog` for progress so a 2.5 GB download never pins a request (or a
     * disabled button) open.
     */
    function MarketTab() {
      const [view, setView] = React.useState(null)
      const [busy, setBusy] = React.useState(null)
      const [notice, setNotice] = React.useState(null)
      // alias -> { at, bytes }: the rate needs a previous sample, not a clock.
      const samples = React.useRef(new Map())

      const refresh = React.useCallback(() => {
        void call({ op: 'catalog' }).then((r) => {
          if (r.ok) setView(r)
        })
      }, [])

      React.useEffect(() => {
        refresh()
      }, [refresh])

      const entries = view?.entries ?? []
      const jobs = view?.jobs ?? []
      const running = entries.some((e) => e.progress?.state === 'running')
        || jobs.some((job) => job.state === 'running')

      React.useEffect(() => {
        if (!running) return undefined
        const timer = setInterval(refresh, 1500)
        return () => clearInterval(timer)
      }, [running, refresh])

      /** Bytes per second for one running download, from the last two samples. */
      const rateText = (entry) => {
        const now = Date.now()
        const previous = samples.current.get(entry.alias)
        const received = entry.progress?.received ?? 0
        samples.current.set(entry.alias, { at: now, bytes: received })
        if (!previous) return null
        const seconds = (now - previous.at) / 1000
        const bytes = received - previous.bytes
        if (seconds <= 0 || bytes <= 0) return null
        return sizeText(bytes / seconds) + '/s'
      }

      const download = (alias) => {
        setBusy(alias)
        setNotice(null)
        void call({ op: 'download', alias }).then((r) => {
          setBusy(null)
          if (!r.ok) setNotice({ kind: 'error', text: r.error })
          refresh()
        })
      }

      const cancel = (alias) => {
        samples.current.delete(alias)
        void call({ op: 'downloadCancel', alias }).then(() => refresh())
      }

      // ---- Hugging Face search: any GGUF repo, not just the built-in table --
      const [query, setQuery] = React.useState('')
      const [sort, setSort] = React.useState('downloads')
      const [searching, setSearching] = React.useState(false)
      const [results, setResults] = React.useState(null)
      const [searchError, setSearchError] = React.useState(null)
      const [openRepo, setOpenRepo] = React.useState(null)
      const [files, setFiles] = React.useState(null)

      const jobOf = (alias) => jobs.find((job) => job.alias === alias)

      const runSearch = (text) => {
        const value = String(text ?? query).trim()
        setSearching(true)
        setSearchError(null)
        setOpenRepo(null)
        setFiles(null)
        void call({ op: 'hfSearch', query: value, sort, limit: 20 }).then((r) => {
          setSearching(false)
          if (!r.ok) {
            setSearchError(r.error)
            setResults([])
            return
          }
          setResults(r.results ?? [])
        })
      }

      const toggleRepo = (repo) => {
        if (openRepo === repo) {
          setOpenRepo(null)
          setFiles(null)
          return
        }
        setOpenRepo(repo)
        setFiles({ loading: true, list: [] })
        void call({ op: 'hfFiles', repo }).then((r) => {
          if (!r.ok) {
            setFiles({ error: r.error, list: [] })
            return
          }
          setFiles(r)
        })
      }

      const downloadFile = (repo, file, bytes) => {
        const alias = repo + '/' + file
        setBusy(alias)
        setNotice(null)
        void call({ op: 'downloadFile', repo, file, bytes }).then((r) => {
          setBusy(null)
          if (!r.ok) setNotice({ kind: 'error', text: r.error })
          refresh()
        })
      }

      const noticeBar = notice
        ? h('div', {
            style: {
              marginTop: '12px',
              fontSize: '13px',
              color: notice.kind === 'error'
                ? 'var(--dsw-alias-label-error, #dc2626)'
                : 'var(--dsw-alias-label-caption)',
            },
          }, notice.text)
        : null

      /** One file inside an expanded repository, with its own progress. */
      const fileRow = (repo, file, job) => {
        const alias = repo + '/' + file.file
        const isRunning = job?.state === 'running'
        const total = job?.total || file.bytes
        const received = job?.received ?? 0
        const percent = total > 0 ? Math.min(100, Math.round((received / total) * 100)) : 0
        const rate = isRunning ? rateText({ alias, progress: job }) : null
        return h('div', {
          key: file.file,
          style: {
            paddingTop: '8px',
            marginTop: '8px',
            borderTop: '1px solid var(--dsw-alias-border-secondary, rgba(128,128,128,.15))',
          },
        },
          h('div', { style: css.row },
            h('div', { style: { minWidth: 0 } },
              h('div', { style: css.mono }, file.file),
              h('div', { style: css.mono }, sizeText(file.bytes) ?? '体积未知'),
            ),
            isRunning
              ? h('button', { style: css.btn(false), onClick: () => cancel(alias) }, '取消')
              : h('button', {
                  style: css.btn(true),
                  disabled: busy === alias,
                  onClick: () => downloadFile(repo, file.file, file.bytes),
                }, busy === alias ? '提交中…' : '下载'),
          ),
          isRunning
            ? h('div', null,
                h('div', { style: css.track }, h('div', { style: { ...css.fill, width: percent + '%' } })),
                h('div', { style: { ...css.mono, marginTop: '6px' } },
                  (sizeText(received) ?? '0 MB') + ' / ' + (sizeText(total) ?? '—')
                  + ' · ' + percent + '%'
                  + (rate ? ' · ' + rate : '')),
              )
            : null,
          job?.state === 'error' && job.error
            ? h('div', { style: { ...css.mono, marginTop: '6px', color: 'var(--dsw-alias-label-error, #dc2626)' } }, job.error)
            : null,
        )
      }

      if (!view) {
        return h('div', { style: css.empty }, '正在读取模型目录…')
      }

      return h('div', null,
        h('div', { style: { ...css.mono, marginBottom: '12px' } },
          '下载到 ' + view.modelsDir,
          h('br'),
          '镜像顺序：' + view.mirrors.map((url) => {
            try { return new URL(url).host } catch { return url }
          }).join(' → '),
        ),
        h('div', { style: { display: 'flex', gap: '8px', marginBottom: '8px' } },
          h('input', {
            value: query,
            placeholder: '搜索 Hugging Face 上的 GGUF 仓库，例如 qwen3 coder 14b',
            onChange: (event) => setQuery(event.target.value),
            onKeyDown: (event) => {
              if (event.key === 'Enter') runSearch(event.currentTarget.value)
            },
            style: {
              ...css.tierInput, width: 'auto', height: '32px', flex: '1 1 auto', fontSize: '13px',
            },
          }),
          h('select', {
            value: sort,
            onChange: (event) => setSort(event.target.value),
            style: { ...css.tierInput, width: 'auto', height: '32px', fontSize: '13px' },
          },
            h('option', { value: 'downloads' }, '下载最多'),
            h('option', { value: 'likes' }, '点赞最多'),
            h('option', { value: 'lastModified' }, '最近更新'),
          ),
          h('button', {
            style: css.btn(true),
            disabled: searching,
            onClick: () => runSearch(),
          }, searching ? '搜索中…' : '搜索'),
        ),
        searchError
          ? h('div', {
              style: { ...css.mono, color: 'var(--dsw-alias-label-error, #dc2626)', marginBottom: '12px' },
            }, searchError)
          : null,
        results === null
          ? h('div', { style: { ...css.mono, marginBottom: '20px' } },
              '可以展开仓库看全部 .gguf 文件，挑一个量化版本单独下载。')
          : results.length === 0
            ? h('div', { style: { ...css.mono, marginBottom: '20px' } }, '没有匹配的 GGUF 仓库。')
            : h('div', { style: { marginBottom: '20px' } },
                ...results.map((item) => {
                  const open = openRepo === item.repo
                  const list = open ? (files?.files ?? []) : []
                  return h('div', { key: item.repo, style: css.card },
                    h('button', {
                      style: {
                        ...css.row, background: 'transparent', border: 'none', padding: 0,
                        width: '100%', cursor: 'pointer', color: 'inherit', fontFamily: 'inherit',
                        textAlign: 'left',
                      },
                      onClick: () => toggleRepo(item.repo),
                    },
                      h('div', { style: { minWidth: 0 } },
                        h('div', { style: { fontWeight: 500 } }, item.repo),
                        h('div', { style: css.mono },
                          '↓ ' + compactCount(item.downloads) + ' · ♥ ' + compactCount(item.likes)
                          + (item.pipeline ? ' · ' + item.pipeline : '')),
                      ),
                      h('span', { style: css.mono }, open ? '▾' : '▸'),
                    ),
                    open
                      ? files?.loading
                        ? h('div', { style: { ...css.mono, marginTop: '10px' } }, '正在读取文件…')
                        : files?.error
                          ? h('div', { style: { ...css.mono, marginTop: '10px', color: 'var(--dsw-alias-label-error, #dc2626)' } }, files.error)
                          : list.length === 0
                            ? h('div', { style: { ...css.mono, marginTop: '10px' } }, '这个仓库里没有 .gguf 文件')
                            : h('div', null, ...list.map((file) => fileRow(item.repo, file, jobOf(item.repo + '/' + file.file))))
                      : null,
                  )
                }),
              ),
        h('div', { style: { ...css.mono, marginBottom: '8px', marginTop: '4px' } }, '内置目录（离线可选）'),
        ...entries.map((entry) =>
          h(MarketRow, {
            key: entry.alias,
            entry,
            busy: busy === entry.alias,
            rate: entry.progress?.state === 'running' ? rateText(entry) : null,
            onDownload: download,
            onCancel: cancel,
          }),
        ),
        noticeBar,
      )
    }

    /**
     * Relay tab: point the plugin at any OpenAI-compatible endpoint and let the
     * Host write the provider row. Both the config write and the credential
     * write go through DSH services, so the new models appear in the picker
     * without a restart.
     */
    function RelayTab() {
      const [url, setUrl] = React.useState('')
      const [id, setId] = React.useState('myendpoint')
      const [key, setKey] = React.useState('')
      const [busy, setBusy] = React.useState(false)
      const [result, setResult] = React.useState(null)

      React.useEffect(() => {
        let alive = true
        void call({ op: 'status' }).then((next) => {
          if (!alive || !next?.relayUrl) return
          // Prefill only: whatever the user already typed wins.
          setUrl((current) => current || next.relayUrl)
        })
        return () => { alive = false }
      }, [])

      const submit = () => {
        if (busy) return
        setBusy(true)
        setResult(null)
        void call({ op: 'connect', url, id, key }).then((next) => {
          setBusy(false)
          setResult(next)
          if (next?.ok) setKey('')
        })
      }

      const inputStyle = { ...css.tierInput, width: 'auto', height: '32px', fontSize: '13px' }
      const field = (label, input, hint) =>
        h('div', { style: { marginBottom: '10px' } },
          h('div', { style: { ...css.mono, marginBottom: '4px' } }, label),
          input,
          hint ? h('div', { style: { ...css.mono, marginTop: '4px', marginBottom: 0 } }, hint) : null,
        )

      const verifyLine = !result?.ok ? null : result.verified
        ? h('div', { style: { color: 'var(--dsw-alias-label-success, #16a34a)', marginBottom: '6px' } },
            `验证通过：${result.verified.model} → “${result.verified.reply}”（${result.verified.ms} ms${result.verified.tokens ? `，${result.verified.tokens} tokens` : ''}）`,
          )
        : result.verifyError
          ? h('div', { style: { color: 'var(--dsw-alias-label-error, #dc2626)', marginBottom: '6px' } },
              `模型表已写入，但验证失败：${result.verifyError}`,
            )
          : null

      const keptLine = !result?.ok || !result.keptFields?.length ? null
        : h('div', { style: { ...css.mono, marginBottom: '4px' } },
            `保留了旧配置里的 ${result.keptFields.join('、')}`,
          )

      const outcome = !result ? null : result.ok
        ? h('div', { style: { marginTop: '12px' } },
            h('div', { style: { color: 'var(--dsw-alias-label-success, #16a34a)', marginBottom: '6px' } },
              `已接入 ${result.models} 个模型（端点列出 ${result.total} 条，跳过 ${result.dropped} 条非对话模型）`,
            ),
            verifyLine,
            keptLine,
            h('div', { style: { ...css.mono, marginBottom: 0 } },
              `供应商 ${result.id} · ${result.baseURL}`,
              h('br'),
              `密钥变量 ${result.keyEnv}${result.keyStored ? '（已写入凭据库）' : '（未填写，沿用已有凭据）'}`,
              h('br'),
              '模型菜单里已经可以选了，不需要重启。',
            ),
          )
        : h('div', { style: { color: 'var(--dsw-alias-label-error, #dc2626)', marginTop: '12px' } },
            String(result.error ?? '接入失败'),
          )

      return h('div', null,
        h('div', { style: { ...css.mono, marginBottom: '12px' } },
          '把一个 OpenAI 兼容端点写成供应商：读它的 /models，过滤非对话模型，写入 llm-pi-ai，保存密钥，再打一次真实对话确认能用。',
        ),
        field('地址', h('input', {
          value: url,
          placeholder: 'https://api.example.com/v1',
          onChange: (event) => setUrl(event.target.value),
          onKeyDown: (event) => { if (event.key === 'Enter') submit() },
          style: inputStyle,
        }), '不带 /v1 也可以，插件会补上。'),
        field('供应商 id', h('input', {
          value: id,
          placeholder: 'myendpoint',
          onChange: (event) => setId(event.target.value),
          style: inputStyle,
        }), '写进配置的键名；密钥变量自动取 <ID>_API_KEY。'),
        field('密钥', h('input', {
          value: key,
          type: 'password',
          placeholder: '留空则沿用凭据库里已有的 <ID>_API_KEY',
          onChange: (event) => setKey(event.target.value),
          onKeyDown: (event) => { if (event.key === 'Enter') submit() },
          style: inputStyle,
        }), '只写进凭据库，配置文件里只出现变量名。'),
        h('button', { style: css.btn(true), disabled: busy, onClick: submit },
          busy ? '正在接入…' : '接入',
        ),
        outcome,
      )
    }

    /** The panel root. */
    function LocalModelsPanel() {
      const [tab, setTab] = React.useState('installed')
      return h('div', { style: css.page },
        h('div', { style: css.title }, '本地模型'),
        h('div', { style: css.subtitle }, '管理本地模型：在市场里下载，或用「添加」选一个已有文件；也可以在「中转站」里接入云端接口。'),
        h('div', { style: css.tabs },
          h('button', {
            style: css.tab(tab === 'installed'),
            onClick: () => setTab('installed'),
          }, '已安装'),
          h('button', {
            style: css.tab(tab === 'market'),
            onClick: () => setTab('market'),
          }, '市场'),
          h('button', {
            style: css.tab(tab === 'relay'),
            onClick: () => setTab('relay'),
          }, '中转站'),
        ),
        h('div', { style: css.body },
          tab === 'relay' ? h(RelayTab) : tab === 'installed' ? h(InstalledTab) : h(MarketTab),
        ),
      )
    }

    /** Sidebar icon: two stacked rows. */
    function ModelsIcon() {
      return h('svg', {
        width: 16, height: 16, viewBox: '0 0 16 16',
        fill: 'none', stroke: 'currentColor', strokeWidth: 1.5,
        'aria-hidden': true,
      },
        h('rect', { x: 2, y: 2, width: 12, height: 5, rx: 1 }),
        h('rect', { x: 2, y: 9, width: 12, height: 5, rx: 1 }),
      )
    }

    // ---- popover rows ------------------------------------------------

    /** Provider id for a model, matching what the Host registers. */
    const providerIdOf = (model) => `local-${model.id.replace(/_/g, '-')}`

    /** One popover row shaped like the host's own cells. */
    function MenuRow({ label, value, onClick, disabled, trailing }) {
      const content = [
        h('span', { key: 'l', style: css.menuCellLabel }, label),
        value !== undefined && value !== null
          ? h('span', { key: 'v', style: css.menuCellValue }, value)
          : h('span', { key: 'v', style: { flex: '1 1 auto' } }),
        trailing ?? h('span', { key: 'c', style: css.menuCellChevron }, '›'),
      ]
      if (!onClick) {
        return h('div', { style: { ...css.menuCell, cursor: 'default' } }, ...content)
      }
      return h('button', {
        type: 'button',
        role: 'menuitem',
        disabled,
        onClick,
        // Busy is expressed by the control itself, not by fading the row: a
        // grey row reads as "broken" and stays that way for as long as any
        // request is in flight.
        style: { ...css.menuCell, cursor: disabled ? 'default' : 'pointer' },
      }, ...content)
    }

    /**
     * Track-and-knob switch.
     *
     * The host ships no shared switch component, so each plugin draws its own;
     * this matches the one used by 启用智能体团队协作 so the row does not look
     * foreign next to it.
     */
    function Switch({ on, disabled, onToggle }) {
      return h('button', {
        type: 'button',
        role: 'switch',
        'aria-checked': on,
        disabled,
        onClick: (event) => {
          // The whole row is clickable too; stop the second toggle.
          event.stopPropagation()
          onToggle()
        },
        style: {
          position: 'relative',
          flex: 'none',
          width: '36px',
          height: '20px',
          borderRadius: '10px',
          border: 'none',
          padding: 0,
          cursor: disabled ? 'default' : 'pointer',
          background: on
            ? 'var(--dsw-alias-accent-fill, #3b82f6)'
            : 'var(--dsw-alias-interactive-bg-hover, rgba(128,128,128,.35))',
          transition: 'background 120ms ease',
        },
      }, h('span', {
        style: {
          position: 'absolute',
          top: '2px',
          left: '2px',
          width: '16px',
          height: '16px',
          borderRadius: '50%',
          background: '#fff',
          transform: on ? 'translateX(16px)' : 'translateX(0)',
          transition: 'transform 120ms ease',
          boxShadow: '0 1px 2px rgba(0,0,0,0.25)',
        },
      }))
    }

    /**
     * Rows for the local model that is currently selected.
     *
     * They live in `conversation.input.model.options`, which the host renders
     * directly under 推理等级 — the same slot other plugins use for
     * 启用智能体团队协作 and 上下文窗口, so these look native instead of bolted
     * onto the composer.
     *
     * Nothing renders unless the session is pointed at a model from this
     * plugin, which is what makes "start" unambiguous with several installed.
     */
    function LocalModelRows({ directory }) {
      const [models, setModels] = React.useState([])
      const [live, setLive] = React.useState([])
      const [pending, setPending] = React.useState(false)
      const [notice, setNotice] = React.useState(null)
      // True while a thinking toggle is reloading the model, so the 本地模型 row
      // can say so instead of showing a stale 运行中 for eight seconds.
      const [restarting, setRestarting] = React.useState(false)
      // The host's popover owns its own panes and does not hand out a drill
      // function, so this component keeps its own sub-view and swaps its rows.
      const [view, setView] = React.useState('root')
      // Custom-size draft for the sub-pane; kept here so it never leaks into the
      // sidebar's separate draft.
      const [paneCustom, setPaneCustom] = React.useState(false)
      const [paneK, setPaneK] = React.useState('')

      const snapshot = React.useSyncExternalStore(
        (onChange) => directory?.subscribe?.(onChange) ?? (() => {}),
        () => directory?.getSnapshot?.() ?? null,
      )

      // Optimistic echo of a switch the user just flipped.
      //
      // Without it the control renders the server's old value until the next
      // fetch lands, so it visibly snaps back and forth before settling. This
      // is cleared the moment fresh data arrives, never kept as truth.
      const [optimistic, setOptimistic] = React.useState(null)

      // One fetch routine, reachable both from the poll and right after an
      // action. Waiting for the next 5 s tick made every switch feel dead even
      // though the Host had already applied the change.
      const fetchState = React.useCallback((alive = true) => {
        return Promise.all([
          call({ op: 'list' }).then((r) => {
            if (alive && r.ok) setModels(r.models ?? [])
          }),
          call({ op: 'status' }).then((r) => {
            if (alive && r.ok) setLive(r.running ?? [])
          }),
        ])
      }, [])

      React.useEffect(() => {
        let alive = true
        fetchState(alive)
        const timer = setInterval(() => fetchState(alive), 5000)
        return () => { alive = false; clearInterval(timer) }
      }, [fetchState])

      const current = snapshot?.current ?? null
      const matched = current
        ? models.find((m) => providerIdOf(m) === current.provider) ?? null
        : null

      // Rewriting the provider config makes the model adapter rebuild, and for
      // a moment the session reports no selection at all. Rendering nothing
      // then makes the whole row group blink out and back on every toggle.
      // Remember the last live match and keep showing it through that gap.
      const lastMatch = React.useRef(null)
      if (matched) lastMatch.current = matched
      if (current && !matched) return null // genuinely switched to another model
      const model = matched ?? lastMatch.current
      if (!model) return null

      const running = live.some((entry) => entry.id === model.id)
      const busy = pending

      const act = (op, extra) => {
        if (busy) return
        setPending(true)
        setNotice(null)
        // Show the intended state immediately for switches whose value the
        // user is watching.
        if (op === 'setThinking') {
          setOptimistic({ id: model.id, thinking: !extra.disable })
          // The toggle reloads a running model, which takes several seconds.
          if (running) setRestarting(true)
        }
        void call({ op, id: model.id, ...extra }).then((r) => {
          setPending(false)
          setRestarting(false)
          if (!r.ok) {
            setNotice(r.error)
          } else if (r.needsRestart) {
            setNotice('已保存，重启模型后生效')
          } else {
            setNotice(null)
          }
          // Re-read immediately, then hand the display back to real data.
          void fetchState(true).then(() => setOptimistic(null))
        })
      }

      // A fresh optimistic value wins until real data replaces it.
      const thinkingOn = optimistic && optimistic.id === model.id
        ? optimistic.thinking
        : !model.launch?.disableThinking
      const tiers = model.launch?.tiers ?? []
      const activeContext = model.launch?.contextSize ?? model.contextSize ?? null

      // Context sub-view kept for the popover's own entry; the full tier list
      // also lives in the sidebar panel, next to the other launch parameters.
      if (view === 'context' && tiers.length) {
        return h('div', null,
          h('button', {
            type: 'button',
            onClick: () => setView('root'),
            style: css.menuBack,
          },
            h('span', { style: css.menuBackChevron }, '‹'),
            h('span', null, '上下文窗口'),
          ),
          ...tiers.map((tier) => h('button', {
            key: tier,
            type: 'button',
            disabled: busy,
            onClick: () => {
              act('setContext', { contextSize: tier })
              setView('root')
            },
            style: {
              ...css.menuOption,
              background: tier === activeContext
                ? 'var(--dsw-alias-interactive-bg-hover, rgba(128,128,128,.16))'
                : 'transparent',
            },
          },
            h('span', null, `${(tier / 1024).toFixed(0)}K`),
            tier === activeContext
              ? h('span', { style: css.menuCheck }, '✓')
              : null,
          )),

          // Free-form size, in K, for values the ladder misses.
          paneCustom
            ? h('div', { style: { display: 'flex', alignItems: 'center', gap: '6px', padding: '4px 12px' } },
                h('input', {
                  type: 'number', min: '1', step: '1', value: paneK, autoFocus: true,
                  onChange: (event) => setPaneK(event.target.value),
                  onKeyDown: (event) => {
                    if (event.key === 'Enter') {
                      const k = Number(paneK)
                      if (Number.isFinite(k) && k > 0) {
                        act('setContext', { contextSize: Math.max(512, Math.round(k * 1024)) })
                        setView('root')
                      }
                    }
                    if (event.key === 'Escape') setPaneCustom(false)
                  },
                  style: css.tierInput,
                }),
                h('span', { style: css.mono }, 'K'),
                h('button', {
                  type: 'button',
                  disabled: busy,
                  onClick: () => {
                    const k = Number(paneK)
                    if (!Number.isFinite(k) || k <= 0) return
                    act('setContext', { contextSize: Math.max(512, Math.round(k * 1024)) })
                    setView('root')
                  },
                  style: { ...css.menuOption, width: 'auto', padding: '0 8px' },
                }, '确定'),
              )
            : h('button', {
                type: 'button',
                disabled: busy,
                onClick: () => {
                  setPaneCustom(true)
                  setPaneK(String(Math.round((activeContext ?? 0) / 1024)))
                },
                style: { ...css.menuOption, border: 'none', borderTop: '1px solid var(--dsw-alias-border-secondary, rgba(128,128,128,.2))', borderRadius: 0 },
              },
                h('span', null, '自定义…'),
                h('span', { style: { ...css.mono } },
                  activeContext && !tiers.includes(activeContext)
                    ? `${Math.round(activeContext / 1024)}K`
                    : ''),
              ),
        )
      }

      return h('div', null,
        h(MenuRow, {
          label: '本地模型',
          value: restarting ? '重启中…' : running ? '运行中' : '未启动',
          disabled: busy,
          onClick: () => act(running ? 'stop' : 'start'),
          trailing: h(Switch, {
            on: restarting ? false : running,
            disabled: busy,
            onToggle: () => act(running ? 'stop' : 'start'),
          }),
        }),

        // Same shape as 本地模型. Turning it off also withdraws the host's
        // 推理等级 row, because the model then advertises no reasoning levels —
        // an effort means nothing while the server is told not to think.
        h(MenuRow, {
          label: '思考',
          value: thinkingOn ? '开启' : '关闭',
          disabled: busy,
          onClick: () => act('setThinking', { disable: thinkingOn }),
          trailing: h(Switch, {
            on: thinkingOn,
            disabled: busy,
            onToggle: () => act('setThinking', { disable: thinkingOn }),
          }),
        }),

        tiers.length
          ? h(MenuRow, {
              label: '上下文窗口',
              value: activeContext === null ? null : `${(activeContext / 1024).toFixed(0)}K`,
              disabled: busy,
              onClick: () => setView('context'),
            })
          : null,

        notice
          ? h('div', { style: css.menuNote }, notice)
          : null,
      )
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        ctx.slots.inject('sidebar.panellist', () =>
          ctx.slots.register({
            name: 'sidebar.panellist',
            id: PANEL_ID,
            order: 5,
            label: '本地模型',
          }, ModelsIcon),
        )

        // `main` is a keyed slot; its key must match the panel id above.
        ctx.slots.inject('main', () =>
          ctx.slots.register({
            name: 'main',
            key: PANEL_ID,
          }, LocalModelsPanel),
        )

        // The model popover renders this slot directly under 推理等级, which is
        // where a context choice belongs — beside 启用智能体团队协作 and the other
        // option rows, not glued to the model name in the composer.
        ctx.inject(['slots', 'modelDirectories'], (scope) => {
          const directories = scope.modelDirectories
          scope.slots.inject('conversation.input.model.options', () =>
            scope.slots.register({
              name: 'conversation.input.model.options',
              id: 'local-models-rows',
              order: 40,
              inject: (sessionId) => ({
                directory: directories.directoryFor(sessionId).store,
              }),
            }, LocalModelRows),
          )
        })
      },
    }
  },
})
