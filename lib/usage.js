// 精确用量统计：扫描 DSH 会话日志（zstd JSONL），按事件时间聚合每日 token；按文件 mtime/size 增量缓存。
// 日志没有 reasoningTokens 时，按 reasoning 块与正文块的加权字符比例估算思考 token。
import { readdirSync, readFileSync, writeFileSync, statSync, existsSync, mkdirSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { zstdDecompressSync, gunzipSync } from 'node:zlib'

const CACHE_V = 2
const DAY = 86_400_000
const num = (v) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0)

export function dayKey(ms) {
  const d = new Date(ms)
  const p = (n) => String(n).padStart(2, '0')
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate())
}

const blankDay = () => ({ in: 0, out: 0, cacheRead: 0, cacheWrite: 0, calls: 0, saved: 0, think: 0, body: 0, byModel: {} })

const PUNCT = '{}[]()<>;=+-*/\\|&^%$#@!~' + String.fromCharCode(96) + '"' + String.fromCharCode(39)

/** 估算文本权重：中文/全角约 1 token/字，代码符号约 0.5，普通 ASCII 约 0.3，空白约 0.1。 */
export function textWeight(s) {
  let w = 0
  for (const ch of String(s ?? '')) {
    const c = ch.codePointAt(0)
    if ((c >= 0x2E80 && c <= 0x9FFF) || (c >= 0xAC00 && c <= 0xD7AF) || (c >= 0xF900 && c <= 0xFAFF)) w += 1.0
    else if (c >= 0xFF00 && c <= 0xFFEF) w += 0.9
    else if (PUNCT.includes(ch)) w += 0.5
    else if (/\s/.test(ch)) w += 0.1
    else w += 0.3
  }
  return w
}

/** 拆分一条 assistant 消息的 reasoning / 正文权重。 */
export function splitWeights(content) {
  let rw = 0
  let tw = 0
  if (Array.isArray(content)) {
    for (const b of content) {
      if (!b) continue
      if (b.type === 'reasoning') rw += textWeight(b.text ?? '')
      else if (b.type === 'text') tw += textWeight(b.text ?? '')
      else if (b.type === 'tool-call') tw += textWeight(b.arguments ?? '')
    }
  }
  return { rw, tw }
}

function sessionFiles(root) {
  const out = []
  let dirs
  try { dirs = readdirSync(root, { withFileTypes: true }) } catch { return out }
  for (const d of dirs) {
    if (!d.isDirectory()) continue
    const wd = join(root, d.name)
    let subs
    try { subs = readdirSync(wd, { withFileTypes: true }) } catch { continue }
    for (const s of subs) {
      if (!s.isDirectory()) continue
      const sd = join(wd, s.name)
      for (const f of ['session.v4.jsonl.zstd', 'session.v3.jsonl.zstd', 'session.v2.jsonl.zstd', 'session.jsonl.zstd', 'session.v4.jsonl.gz', 'session.jsonl.gz', 'session.v4.jsonl', 'session.jsonl']) {
        const p = join(sd, f)
        if (existsSync(p)) { out.push(p); break }
      }
    }
  }
  return out
}

function decode(file) {
  let raw
  try { raw = readFileSync(file) } catch { return null }
  try {
    if (file.endsWith('.zstd')) return zstdDecompressSync(raw).toString('utf8')
    if (file.endsWith('.gz')) return gunzipSync(raw).toString('utf8')
    return raw.toString('utf8')
  } catch { return null }
}

function parseFile(file) {
  const text = decode(file)
  if (text === null) return null
  const days = {}
  const dayOf = (t) => {
    const k = dayKey(typeof t === 'number' && t > 0 ? t : Date.now())
    return days[k] ?? (days[k] = blankDay())
  }
  for (const line of text.split('\n')) {
    if (!line) continue
    let ev
    try { ev = JSON.parse(line) } catch { continue }
    if (ev.type === 'assistant/message') {
      const u = ev.data?.usage
      if (!u) continue
      const d = dayOf(ev.time)
      const inp = num(u.inputTokens), out = num(u.outputTokens), cr = num(u.cacheReadTokens), cw = num(u.cacheWriteTokens)
      const { rw, tw } = splitWeights(ev.data?.message?.content)
      let think = 0
      if (rw > 0 && rw + tw > 0) think = Math.round(out * rw / (rw + tw))
      const body = out - think
      d.in += inp; d.out += out; d.cacheRead += cr; d.cacheWrite += cw; d.calls += 1
      d.think += think; d.body += body
      const src = ev.data?.message?.source ?? {}
      const mk = (src.provider ?? '?') + '/' + (src.model ?? '?')
      const m = d.byModel[mk] ?? (d.byModel[mk] = { in: 0, out: 0, cacheRead: 0, calls: 0, think: 0, body: 0 })
      m.in += inp; m.out += out; m.cacheRead += cr; m.calls += 1; m.think += think; m.body += body
    } else if (ev.type === 'compaction/summary' || ev.type === 'compaction/prune') {
      const n = num(ev.data?.shadowedTokenCount)
      if (n > 0) dayOf(ev.time).saved += n
    }
  }
  return days
}

export function createUsageReader(home) {
  const root = join(home, 'sessions')
  const cacheFile = join(home, 'dsh-go', 'token-thrift.usage-cache.json')
  let cache = { v: CACHE_V, files: {}, trim: {} }
  try {
    const j = JSON.parse(readFileSync(cacheFile, 'utf8'))
    if (j?.v === CACHE_V && j.files && typeof j.files === 'object') cache = { v: CACHE_V, files: j.files, trim: j.trim ?? {} }
  } catch {}
  let last = null
  let scanning = false
  const listeners = new Set()
  const save = () => { try { mkdirSync(dirname(cacheFile), { recursive: true }); writeFileSync(cacheFile, JSON.stringify(cache)) } catch {} }

  function compute() {
    const now = Date.now()
    const days = []
    for (let i = 6; i >= 0; i--) days.push(dayKey(now - i * DAY))
    const byDay = {}
    for (const d of days) byDay[d] = blankDay()
    let sessionsToday = 0
    for (const e of Object.values(cache.files)) {
      let hitToday = false
      for (const [d, v] of Object.entries(e.days ?? {})) {
        const b = byDay[d]
        if (!b) continue
        b.in += v.in; b.out += v.out; b.cacheRead += v.cacheRead; b.cacheWrite += v.cacheWrite; b.calls += v.calls; b.saved += v.saved ?? 0
        b.think += v.think ?? 0; b.body += v.body ?? 0
        for (const [mk, mv] of Object.entries(v.byModel ?? {})) {
          const m = b.byModel[mk] ?? (b.byModel[mk] = { in: 0, out: 0, cacheRead: 0, calls: 0, think: 0, body: 0 })
          m.in += mv.in; m.out += mv.out; m.cacheRead += mv.cacheRead; m.calls += mv.calls
          m.think += mv.think ?? 0; m.body += mv.body ?? 0
        }
        if (d === days[6]) hitToday = true
      }
      if (hitToday) sessionsToday++
    }
    const today = days[6]
    const t = byDay[today]
    const prompt = t.in + t.cacheRead + t.cacheWrite
    const hit = prompt > 0 ? t.cacheRead / prompt : 0
    const models = Object.entries(t.byModel)
      .sort((a, b) => (b[1].in + b[1].out + b[1].cacheRead) - (a[1].in + a[1].out + a[1].cacheRead))
      .slice(0, 5)
    const week = { in: 0, out: 0, cacheRead: 0, calls: 0, saved: 0, think: 0, body: 0 }
    for (const d of days) { const b = byDay[d]; week.in += b.in; week.out += b.out; week.cacheRead += b.cacheRead; week.calls += b.calls; week.saved += b.saved; week.think += b.think; week.body += b.body }
    let credit = 0
    try { const w = JSON.parse(readFileSync(join(home, '.workbuddy-usage.json'), 'utf8')); credit = num(w?.days?.[today]?.credit) } catch {}
    const trim = cache.trim[today] ?? { calls: 0, chars: 0, skippedOps: 0 }
    if (trim.skippedOps === undefined) trim.skippedOps = 0
    return { today, t, hit, days: days.map(d => ({ day: d, ...byDay[d] })), models, sessionsToday, week, credit, trim, updatedAt: Date.now() }
  }

  const stats = () => last ?? (last = compute())
  const subscribe = (fn) => { listeners.add(fn); return () => listeners.delete(fn) }

  function refresh() {
    if (scanning) return
    scanning = true
    const files = sessionFiles(root)
    const seen = new Set(files)
    let changed = false
    for (const k of Object.keys(cache.files)) if (!seen.has(k)) { delete cache.files[k]; changed = true }
    let i = 0
    const step = () => {
      try {
        if (i >= files.length) {
          scanning = false
          if (changed) save()
          last = compute()
          for (const fn of listeners) { try { fn(last) } catch {} }
          return
        }
        const f = files[i++]
        let st
        try { st = statSync(f) } catch { setImmediate(step); return }
        if (st.mtimeMs < Date.now() - 8 * DAY) { if (cache.files[f]) { delete cache.files[f]; changed = true } setImmediate(step); return }
        const hit = cache.files[f]
        if (!hit || hit.mtime !== st.mtimeMs || hit.size !== st.size) {
          const days = parseFile(f)
          if (days) { cache.files[f] = { mtime: st.mtimeMs, size: st.size, days }; changed = true }
        }
      } catch {}
      setImmediate(step)
    }
    setImmediate(step)
  }

  function addTrim(chars) {
    const k = dayKey(Date.now())
    const t = cache.trim[k] ?? (cache.trim[k] = { calls: 0, chars: 0, skippedOps: 0 })
    if (t.skippedOps === undefined) t.skippedOps = 0
    t.calls += 1; t.chars += chars
    last = null
    save()
  }

  function addSkippedOps() {
    const k = dayKey(Date.now())
    const t = cache.trim[k] ?? (cache.trim[k] = { calls: 0, chars: 0, skippedOps: 0 })
    if (t.skippedOps === undefined) t.skippedOps = 0
    t.skippedOps += 1
    last = null
    save()
  }

  return { stats, refresh, subscribe, addTrim, addSkippedOps }
}

