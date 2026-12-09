#!/usr/bin/env node
// 一键把任意 OpenAI 兼容端点接入 DSH 的 llm-pi-ai providers。
// 地址必须显式指定：--url https://<host>/v1，或设 RELAY_URL 环境变量。
//
// 用法：
//   node tools/connect-relay.mjs --list
//   node tools/connect-relay.mjs --url https://api.example.com/v1 --id mine --replace --verify
//   node tools/connect-relay.mjs --url https://api.example.com/v1 --id mine --max 40
//
// 只改 profile 里 `- id: llm-pi-ai` 的 providers 段，其余内容原样保留；写前自动备份。

import { readFile, writeFile, copyFile, rename } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const run = promisify(execFile)

const DEFAULTS = {
  url: process.env.RELAY_URL || '',
  id: 'myendpoint',
  name: '',
  max: 0,
  filter: '',
  exclude: '',
  noExclude: false,
  freeOnly: false,
  noFree: false,
  api: 'openai-completions',
  replace: false,
  verify: false,
  dryRun: false,
  list: false,
  remove: false,
  keyEnv: '',
  key: '',
  saveKey: false,
  timeout: 20000,
}

function parseArgs(argv) {
  const opts = { ...DEFAULTS }
  const flag = (name) => {
    switch (name) {
      case '--url': return 'url'
      case '--id': return 'id'
      case '--name': return 'name'
      case '--max': return 'max'
      case '--filter': return 'filter'
      case '--exclude': return 'exclude'
      case '--verify-model': return 'verifyModel'
      case '--api': return 'api'
      case '--key-env': return 'keyEnv'
      case '--key': return 'key'
      case '--key-file': return 'keyFile'
      case '--profile': return 'profile'
      case '--timeout': return 'timeout'
      case '--bare': return 'bare'
      default: return null
    }
  }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (!arg.startsWith('--')) throw new Error(`无法识别的参数：${arg}`)
    const key = flag(arg)
    if (key === 'max' || key === 'timeout') {
      opts[key] = Number(argv[++i])
      if (!Number.isFinite(opts[key]) || opts[key] < 0) throw new Error(`${arg} 需要非负数字`)
      continue
    }
    if (key) { opts[key] = argv[++i]; continue }
    switch (arg) {
      case '--no-exclude': opts.noExclude = true; break
      case '--free-only': opts.freeOnly = true; break
      case '--no-free': opts.noFree = true; break
      case '--replace': opts.replace = true; break
      case '--verify': opts.verify = true; break
      case '--dry-run': opts.dryRun = true; break
      case '--list': opts.list = true; break
      case '--remove': opts.remove = true; break
      case '--save-key': opts.saveKey = true; break
      case '-h': case '--help': opts.help = true; break
      default: throw new Error(`无法识别的参数：${arg}`)
    }
  }
  return opts
}

const API_PROTOCOLS = ['openai-completions', 'anthropic-messages', 'openai-responses']

const HELP = `用法：node tools/connect-relay.mjs [选项]

  --url URL        OpenAI 兼容根地址，可写 /v1 也可省略（默认 ${DEFAULTS.url}）
  --id ID          provider 键名，小写字母数字与 - _（默认 ${DEFAULTS.id}）
  --name NAME      显示名（默认同 --id）
  --api PROTOCOL   接口协议：openai-completions（默认）/ anthropic-messages / openai-responses
  --key-env NAME   密钥环境变量名（默认 <ID 大写>_API_KEY）
  --key VALUE      直接给密钥，用于 --verify / --save-key
  --key-file PATH  从文件读密钥（首行，去空白）
  --save-key       把 --key 写进 ~/.dsh/.credentials.yaml 的 refs
  --max N          只接入前 N 个模型（0 表示全部，默认 0）
  --filter REGEX   只接入 id 匹配该正则的模型
  --exclude REGEX  排除 id 匹配该正则的模型（默认排除嵌入/重排/语音/生图）
  --no-exclude     不排除非对话模型
  --free-only      只接入 free: 前缀的模型
  --no-free        排除 free: 前缀的模型
  --replace        已存在同名 provider 时整段替换（否则报错退出）
  --remove         删除同名 provider 段
  --list           只打印端点上的模型清单
  --verify         写入后用密钥打一次 chat/completions
  --verify-model ID 指定 --verify 用哪个模型（默认取清单第一个）
  --dry-run        只打印将写入的 YAML，不改文件
  --profile DIR    指定 profile 目录（默认 ~/.dsh/profiles/desktop）
  --timeout MS     拉模型清单的超时（默认 20000）
`

function profileDir(opts) {
  if (opts.profile) return resolve(opts.profile)
  const home = process.env.DSH_HOME || join(homedir(), '.dsh')
  const desktop = join(home, 'profiles', 'desktop')
  if (existsSync(join(desktop, 'cordis.patch.yml'))) return desktop
  return join(home, 'profiles', 'web')
}

function normalizeBase(raw) {
  let url = String(raw || '').trim()
  if (!url) throw new Error('缺少 --url')
  if (!/^https?:\/\//i.test(url)) url = `https://${url}`
  url = url.replace(/\/+$/, '')
  if (!/\/v1$/i.test(url)) url += '/v1'
  return url
}

function envNameFor(id) {
  return `${id.toUpperCase().replace(/[^A-Z0-9]+/g, '_')}_API_KEY`
}

async function resolveKey(opts) {
  if (opts.key) return opts.key.trim()
  if (opts.keyFile) return (await readFile(opts.keyFile, 'utf8')).trim().split(/\r?\n/)[0].trim()
  const name = opts.keyEnv || envNameFor(opts.id)
  if (process.env[name]) return process.env[name]
  const store = join(process.env.DSH_HOME || join(homedir(), '.dsh'), '.credentials.yaml')
  if (!existsSync(store)) return ''
  const text = await readFile(store, 'utf8')
  const match = text.match(new RegExp(`^\\s{2}${name}:\\s*(.+)$`, 'm'))
  if (!match) return ''
  return match[1].trim().replace(/^['"]|['"]$/g, '')
}

async function fetchCatalog(base, key, timeout) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeout)
  try {
    const res = await fetch(`${base}/models`, {
      headers: key ? { authorization: `Bearer ${key}` } : {},
      signal: controller.signal,
    })
    const text = await res.text()
    if (!res.ok) throw new Error(`GET ${base}/models 返回 ${res.status}：${text.slice(0, 200)}`)
    let body
    try { body = JSON.parse(text) } catch { throw new Error(`模型清单不是 JSON：${text.slice(0, 120)}`) }
    const list = Array.isArray(body) ? body : (Array.isArray(body.data) ? body.data : null)
    if (!list) throw new Error('模型清单缺 data 数组')
    return list
      .map((item) => ({
        id: String(item.id || '').trim(),
        owner: String(item.owned_by || ''),
        inputPerM: Number(item.input_per_m ?? 0),
        outputPerM: Number(item.output_per_m ?? 0),
      }))
      .filter((item) => item.id)
  } finally {
    clearTimeout(timer)
  }
}

// 默认剔除显然不能当对话模型用的条目（嵌入、重排、TTS/ASR、生图/生视频）。
const NON_CHAT = /embed|rerank|tts|asr|whisper|sdxl|flux|lyria|bge|clip|cosyvoice|sensevoice|image|audio|video/i

function isChatModel(id) {
  return !NON_CHAT.test(id)
}

function selectModels(all, opts) {
  let list = all
  if (!opts.noExclude) {
    const re = opts.exclude ? new RegExp(opts.exclude, 'i') : NON_CHAT
    list = list.filter((m) => !re.test(m.id))
  }
  if (opts.freeOnly) list = list.filter((m) => m.id.startsWith('free:'))
  if (opts.noFree) list = list.filter((m) => !m.id.startsWith('free:'))
  if (opts.filter) {
    const re = new RegExp(opts.filter, 'i')
    list = list.filter((m) => re.test(m.id))
  }
  if (opts.max > 0) list = list.slice(0, opts.max)
  return list
}

function yamlScalar(value) {
  const text = String(value)
  const needsQuote = /^[\s]|[\s]$/.test(text) || /^[-?:,\[\]{}#&*!|>'"%@`]/.test(text) || /: | #|\t|\\/.test(text)
  if (!needsQuote) return text
  return `"${text.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`
}

// 保留旧块里手写的额外字段（retryPolicy / headers / compat 之类），只重写身份与模型表。
function extractExtras(existingLines) {
  if (!existingLines) return []
  const extras = []
  let inModels = false
  for (const line of existingLines.slice(1)) {
    if (/^ {8}models:/.test(line)) { inModels = true; continue }
    if (inModels) continue
    if (line.trim() === '' || line.trimStart().startsWith('#')) continue
    if (/^ {8}(displayName|apiKeyEnv|api|baseURL):/.test(line)) continue
    extras.push(line)
  }
  return extras
}

function buildBlock(opts, base, models, keyEnv, extras = []) {
  const displayName = opts.name || opts.id
  const lines = [
    `      ${opts.id}:`,
    `        displayName: ${yamlScalar(displayName)}`,
    `        apiKeyEnv: ${yamlScalar(keyEnv)}`,
    `        api: ${opts.api}`,
    `        baseURL: ${yamlScalar(base)}`,
    ...extras,
    '        models:',
  ]
  for (const model of models) {
    lines.push(`          - id: ${yamlScalar(model.id)}`)
    lines.push(`            name: ${yamlScalar(model.id)}`)
  }
  return lines
}

function findProvidersLine(lines) {
  for (let i = 0; i < lines.length; i += 1) {
    if (/^ {4}providers:\s*$/.test(lines[i])) return i
  }
  return -1
}

function indentOf(line) {
  return line.length - line.trimStart().length
}

function findProviderBlock(lines, providersIndex, id) {
  const keyRe = new RegExp(`^ {6}${id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}:\\s*(#.*)?$`)
  for (let i = providersIndex + 1; i < lines.length; i += 1) {
    const line = lines[i]
    if (line.trim() === '' || line.trimStart().startsWith('#')) continue
    if (indentOf(line) < 6) return null
    if (!keyRe.test(line)) continue
    let end = i + 1
    for (; end < lines.length; end += 1) {
      const next = lines[end]
      if (next.trim() === '') { continue }
      if (indentOf(next) <= 6) break
    }
    let stop = end
    while (stop > i + 1 && lines[stop - 1].trim() === '') stop -= 1
    return { start: i, end: stop }
  }
  return null
}

function insertIndex(lines, providersIndex) {
  let i = providersIndex + 1
  while (i < lines.length) {
    const line = lines[i]
    if (line.trim() === '' || (line.trimStart().startsWith('#') && indentOf(line) >= 6)) { i += 1; continue }
    break
  }
  return i
}

async function backup(file) {
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..+$/, '')
  const target = `${file}.bak-relay-${stamp}`
  await copyFile(file, target)
  return target
}

async function saveKeyToStore(name, value) {
  const store = join(process.env.DSH_HOME || join(homedir(), '.dsh'), '.credentials.yaml')
  if (!existsSync(store)) throw new Error(`找不到凭据库：${store}`)
  const script = [
    'import sys, yaml, json',
    'path, name, value = sys.argv[1], sys.argv[2], sys.argv[3]',
    'text = open(path, encoding="utf-8").read()',
    'data = yaml.safe_load(text) or {}',
    'refs = data.setdefault("refs", {})',
    'refs[name] = value',
    'open(path, "w", encoding="utf-8").write(yaml.safe_dump(data, allow_unicode=True, sort_keys=False))',
  ].join('\n')
  const res = await run('python3', ['-c', script, store, name, value], { timeout: 15000 })
  if (res.stderr && res.stderr.trim()) throw new Error(res.stderr.trim())
  return store
}

async function verify(base, key, model) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 60000)
  try {
    const started = Date.now()
    const res = await fetch(`${base}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
      body: JSON.stringify({
        model,
        messages: [{ role: 'user', content: '只回复两个字：在线' }],
        max_tokens: 32,
        stream: false,
      }),
      signal: controller.signal,
    })
    const text = await res.text()
    const elapsed = ((Date.now() - started) / 1000).toFixed(2)
    if (!res.ok) throw new Error(`POST ${base}/chat/completions 返回 ${res.status}：${text.slice(0, 200)}`)
    let body
    try { body = JSON.parse(text) } catch { throw new Error(`响应不是 JSON：${text.slice(0, 120)}`) }
    const content = body?.choices?.[0]?.message?.content ?? ''
    const usage = body?.usage?.total_tokens ?? '?'
    return { model, content: String(content).trim(), usage, elapsed }
  } finally {
    clearTimeout(timer)
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2))
  if (opts.help) { process.stdout.write(HELP); return 0 }

  if (!API_PROTOCOLS.includes(opts.api)) {
    throw new Error(`--api 只能是 ${API_PROTOCOLS.join(' / ')}`)
  }
  const base = normalizeBase(opts.url)
  const keyEnv = opts.keyEnv || envNameFor(opts.id)
  const key = await resolveKey({ ...opts, keyEnv })

  const all = await fetchCatalog(base, key, opts.timeout)
  if (opts.list) {
    const shown = selectModels(all, opts)
    for (const model of shown) {
      const price = model.inputPerM || model.outputPerM
        ? ` $${model.inputPerM}/$${model.outputPerM} per M`
        : ' free'
      process.stdout.write(`${model.id.padEnd(38)}${model.owner.padEnd(24)}${price}\n`)
    }
    process.stdout.write(`\n共 ${shown.length} 个模型（端点 ${all.length}）\n`)
    return 0
  }

  const profile = profileDir(opts)
  const file = join(profile, 'cordis.patch.yml')
  if (!existsSync(file)) throw new Error(`找不到配置文件：${file}`)

  const original = await readFile(file, 'utf8')
  const lines = original.split('\n')
  const providersIndex = findProvidersLine(lines)
  if (providersIndex < 0) throw new Error(`${file} 里找不到 \`    providers:\`（llm-pi-ai 段）`)

  if (opts.remove) {
    const block = findProviderBlock(lines, providersIndex, opts.id)
    if (!block) { process.stdout.write(`没有找到 provider ${opts.id}，无需删除\n`); return 0 }
    const next = [...lines.slice(0, block.start), ...lines.slice(block.end)]
    if (opts.dryRun) { process.stdout.write(next.slice(block.start - 3, block.start + 3).join('\n') + '\n'); return 0 }
    const backupPath = await backup(file)
    await writeFile(file, next.join('\n'), 'utf8')
    process.stdout.write(`已删除 ${opts.id}（备份 ${backupPath}）\n`)
    return 0
  }

  const models = selectModels(all, opts)
  if (!models.length) throw new Error('过滤后没有剩余模型，检查 --filter/--free-only/--no-free')

  const existing = findProviderBlock(lines, providersIndex, opts.id)
  const extras = existing ? extractExtras(lines.slice(existing.start, existing.end)) : []
  const block = buildBlock(opts, base, models, keyEnv, extras)
  let nextLines
  let action
  if (existing) {
    if (!opts.replace) {
      throw new Error(`provider ${opts.id} 已存在（第 ${existing.start + 1} 行）。加 --replace 覆盖，或换一个 --id。`)
    }
    nextLines = [...lines.slice(0, existing.start), ...block, ...lines.slice(existing.end)]
    action = `替换第 ${existing.start + 1}-${existing.end} 行`
  } else {
    const at = insertIndex(lines, providersIndex)
    nextLines = [...lines.slice(0, at), ...block, ...lines.slice(at)]
    action = `插入到第 ${at + 1} 行`
  }

  if (opts.dryRun) {
    process.stdout.write(`${action}\n\n${block.join('\n')}\n\n（dry-run，未写入 ${file}）\n`)
    return 0
  }

  const backupPath = await backup(file)
  await writeFile(file, nextLines.join('\n'), 'utf8')

  let savedKeyTo = ''
  if (opts.saveKey) {
    if (!key) throw new Error('--save-key 需要 --key/--key-file，或环境变量里已有密钥')
    savedKeyTo = await saveKeyToStore(keyEnv, key)
  }

  process.stdout.write(`已写入 ${file}\n`)
  process.stdout.write(`  provider : ${opts.id}（${opts.name || opts.id}）\n`)
  process.stdout.write(`  baseURL  : ${base}\n`)
  process.stdout.write(`  密钥变量 : ${keyEnv}${key ? '（已就绪）' : '（缺失，需在设置里填一次）'}\n`)
  process.stdout.write(`  模型     : ${models.length} 个（端点共 ${all.length} 个）\n`)
  process.stdout.write(`  改动     : ${action}\n`)
  process.stdout.write(`  备份     : ${backupPath}\n`)
  if (savedKeyTo) process.stdout.write(`  凭据库   : ${savedKeyTo} 已写入 ${keyEnv}\n`)
  process.stdout.write('重启 DSH 客户端后生效（配置只在插件加载时读取）。\n')

  if (opts.verify) {
    if (!key) throw new Error('--verify 需要一个可用密钥')
    const targetId = opts.verifyModel || models[0].id
    const result = await verify(base, key, targetId)
    process.stdout.write(`验证：${result.model} → “${result.content}”（${result.usage} tokens，${result.elapsed}s）\n`)
  }
  return 0
}

main().then((code) => { process.exitCode = code }).catch((error) => {
  process.stderr.write(`${error?.message || error}\n`)
  process.exitCode = 1
})
