/**
 * Pure task/progress state for dsh-download-progress.
 *
 * Nothing in this file touches Cordis, the filesystem or the network. The host
 * adapter feeds it normalized events; the browser only ever sees snapshots.
 */

const ANSI = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07]*(?:\x07|\x1b\\)/g
const CONTROL = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g
const MAX_TITLE = 100
const MAX_SUBTITLE = 150
const MAX_TASKS = 24

const TTL = {
  completed: 8_000,
  failed: 18_000,
  cancelled: 5_000,
}

export function cleanText(value, max = MAX_SUBTITLE) {
  const s = String(value ?? '').replace(ANSI, '').replace(CONTROL, '').replace(/\s+/g, ' ').trim()
  return s.length > max ? `${s.slice(0, Math.max(0, max - 1))}…` : s
}

export function clampPercent(value) {
  const n = Number(value)
  if (!Number.isFinite(n)) return null
  return Math.max(0, Math.min(100, n))
}

/** Parse curl/wget/aria2-style sizes ("1.25MiB", "123k", "3 GB") into bytes. */
export function parseSize(input) {
  if (typeof input === 'number') return Number.isFinite(input) && input >= 0 ? input : null
  const m = /^([\d.,]+)\s*([kmgtpe]?)(i?)(b)?$/i.exec(String(input ?? '').trim())
  if (!m) return null
  const n = Number(m[1].replace(/,/g, ''))
  if (!Number.isFinite(n)) return null
  const prefix = m[2].toLowerCase()
  if (!prefix) return n
  const power = 'kmgtpe'.indexOf(prefix) + 1
  return n * (1024 ** power)
}

/** Parse curl's --:--:-- / 0:01:07 or human "1m 2s" style into seconds. */
export function parseEta(input) {
  const s = String(input ?? '').trim()
  if (!s || s.includes('--')) return null
  const colon = /^(?:(\d+):)?(\d{1,2}):(\d{1,2})$/.exec(s)
  if (colon) {
    const total = Number(colon[1] ?? 0) * 3600 + Number(colon[2]) * 60 + Number(colon[3])
    return Number.isFinite(total) ? total : null
  }
  let total = 0
  let matched = false
  for (const m of s.matchAll(/(\d+(?:\.\d+)?)\s*(d|h|m|s)/gi)) {
    matched = true
    const n = Number(m[1])
    const unit = m[2].toLowerCase()
    total += n * (unit === 'd' ? 86400 : unit === 'h' ? 3600 : unit === 'm' ? 60 : 1)
  }
  return matched && Number.isFinite(total) ? total : null
}

function parseSpeed(line) {
  const m = /([\d.,]+)\s*([kmgtp]?i?b)\s*\/\s*s/i.exec(line)
  if (!m) return null
  const n = Number(m[1].replace(/,/g, ''))
  if (!Number.isFinite(n)) return null
  const prefix = m[2].toLowerCase().replace('ib', 'b').replace('b', '')
  const power = prefix ? 'kmgtp'.indexOf(prefix) + 1 : 0
  return n * (1024 ** Math.max(0, power))
}

function blankProgress() {
  return {
    percent: null,
    done: null,
    total: null,
    speedBps: null,
    etaSeconds: null,
    unit: null, // packages | bytes (when known)
    text: null,
  }
}

/**
 * Parse one chunk of curl's progress table:
 *   % Total  % Received % Xferd  Average Speed  Time ... Current
 *    100  123k    100  123k    0  0  50.0k  0  0:00:02  0:00:02  --:--:--  52.0k
 */
export function parseCurlLine(line) {
  const t = line.trim().split(/\s+/)
  if (t.length < 12) return null
  const pTotal = Number(t[0])
  const pRecv = Number(t[2])
  const pXfer = Number(t[4])
  if (![pTotal, pRecv, pXfer].every((n) => Number.isFinite(n) && n >= 0 && n <= 100)) return null
  if (!/^\d+:\d{2}:\d{2}$|^--:--:--$/.test(t[8]) || !/^\d+:\d{2}:\d{2}$|^--:--:--$/.test(t[9])) return null
  const total = parseSize(t[1])
  const done = parseSize(t[3])
  if (total == null && done == null) return null
  const speed = parseSize(t[11])
  const eta = parseEta(t[10])
  return {
    percent: clampPercent(pTotal),
    done: done ?? null,
    total: total != null && total > 0 ? total : null,
    speedBps: speed != null && speed > 0 ? speed : null,
    etaSeconds: eta != null && eta > 0 ? eta : null,
    text: `curl · ${pTotal}%`,
  }
}

export function parseWgetLine(line) {
  // foo.zip  42%[=========>       ]  12.40M  3.10MB/s  eta 8s
  let m = /(\d{1,3})%\s*\[[^\]]*\]\s*([\d.,]+\s*[kmgtp]?i?b?)?/i.exec(line)
  if (!m) {
    m = /(\d{1,3})%\s*\[[^\]]*\]\s*/i.exec(line)
    if (!m) return null
  }
  const percent = clampPercent(m[1])
  if (percent == null) return null
  const done = m[2] ? parseSize(m[2].replace(/\s+/g, '')) : null
  const speed = parseSpeed(line)
  let etaSeconds = null
  const eta = /\beta\s+([0-9]+(?:[dhms]\s*[0-9]*)+)/i.exec(line)
  if (eta) etaSeconds = parseEta(eta[1].replace(/\s+/g, ''))
  // GNU wget may write "12.3K/s"; accept the /s form too.
  const slashSpeed = /([\d.,]+)\s*([kmgtp]?i?b)\/s/i.exec(line)
  return {
    percent,
    done,
    total: null,
    speedBps: speed ?? (slashSpeed ? parseSpeed(slashSpeed[0]) : null),
    etaSeconds: etaSeconds != null && etaSeconds > 0 ? etaSeconds : null,
    text: `wget · ${percent}%`,
  }
}

export function parseAria2Line(line) {
  if (!/\[#\w+\s/.test(line)) return null
  const body = line.slice(line.indexOf('[#') + 1, line.lastIndexOf(']'))
  let percent = null
  let done = null
  let total = null
  const size = /SIZE:([\d.,]+\s*[kmgtp]?i?b)\/([\d.,]+\s*[kmgtp]?i?b)(?:\((\d{1,3})%\))?/i.exec(body)
  if (size) {
    done = parseSize(size[1].replace(/\s+/g, ''))
    total = parseSize(size[2].replace(/\s+/g, ''))
    percent = size[3] != null ? clampPercent(size[3]) : done != null && total ? (done / total) * 100 : null
  }
  const pct = /\((\d{1,3})%\)/.exec(body)
  if (pct) percent = clampPercent(pct[1])
  const speedMatch = /\bDL:([\d.,]+\s*[kmgtp]?i?b)/i.exec(body)
  const speed = speedMatch ? parseSize(speedMatch[1].replace(/\s+/g, '')) : null
  const etaMatch = /\bETA:([0-9dhms]+)/i.exec(body)
  if (percent == null && speed == null && done == null) return null
  return {
    percent,
    done,
    total: total && total > 0 ? total : null,
    speedBps: speed && speed > 0 ? speed : null,
    etaSeconds: etaMatch ? parseEta(etaMatch[1]) : null,
    text: percent != null ? `aria2 · ${Math.round(percent)}%` : 'aria2 · 正在连接',
  }
}

export function parseGitLine(line) {
  const m = /^\s*(Receiving objects|Resolving deltas|Compressing objects|Updating files|Counting objects|Writing objects|Enumerating objects|Filtering content):\s+(\d{1,3})%(?:\s*\((\d+)\/(\d+)\))?(?:,\s*([\d.,]+\s*[kmgtp]?i?b)(?:\s*\|\s*([\d.,]+\s*[kmgtp]?i?b\/s))?)?/i.exec(line)
  if (!m) return null
  const percent = clampPercent(m[2])
  if (percent == null) return null
  const size = m[5] ? parseSize(m[5].replace(/\s+/g, '')) : null
  const speed = m[6] ? parseSpeed(m[6]) : null
  return {
    percent,
    done: size,
    total: null,
    speedBps: speed && speed > 0 ? speed : null,
    etaSeconds: null,
    text: `git · ${m[1].toLowerCase()} ${percent}%`,
  }
}

export function parseGenericProgress(line) {
  const m = /(\d{1,3}(?:\.\d+)?)\s*%/.exec(line)
  if (!m) return null
  const percent = clampPercent(m[1])
  if (percent == null) return null
  return {
    percent,
    done: null,
    total: null,
    speedBps: parseSpeed(line),
    etaSeconds: null,
    text: `${percent}%`,
  }
}

/** Best-effort progress extraction from a terminal chunk. Returns the last seen update. */
export function parseProgressText(text) {
  let best = null
  let pnpm = null
  let npmFetch = 0
  const clean = String(text ?? '').replace(ANSI, '')
  for (const raw of clean.split(/\r\n|\r|\n/)) {
    const line = raw.trimEnd()
    if (!line.trim()) continue
    const pp = /Progress:\s*resolved\s+(\d+),\s*reused\s+(\d+),\s*downloaded\s+(\d+),\s*added\s+(\d+)(?:,\s*(removed)\s+(\d+))?(?:,\s*(done))?/i.exec(line)
    if (pp) {
      pnpm = {
        resolved: Number(pp[1]),
        reused: Number(pp[2]),
        downloaded: Number(pp[3]),
        added: Number(pp[4]),
        removed: Number(pp[6] ?? 0),
        done: Boolean(pp[7]),
      }
      continue
    }
    const fetched = /npm http fetch GET\s+(\d{3})\s+(\S+)/i.exec(line)
    if (fetched && fetched[1] === '200') {
      npmFetch += 1
      continue
    }
    const candidates = [
      parseCurlLine(line),
      parseAria2Line(line),
      parseGitLine(line),
      parseWgetLine(line),
    ]
    let parsed = candidates.find((v) => v && (v.percent != null || v.speedBps != null || v.done != null))
    if (!parsed) parsed = parseGenericProgress(line)
    if (parsed) best = parsed
  }
  if (best || pnpm || npmFetch) {
    return { ...(best ?? blankProgress()), pnpm, npmFetch }
  }
  return null
}

/** Parse pnpm's package-count lines for an honest package-count progress. */
export function parsePnpmLine(line) {
  const expected = /^\s*Packages:\s*\+(\d+)/i.exec(line)
  if (expected) return { expected: Number(expected[1]) }
  const progress = /Progress:\s*resolved\s+(\d+),\s*reused\s+(\d+),\s*downloaded\s+(\d+),\s*added\s+(\d+)/i.exec(line)
  if (progress) {
    return {
      resolved: Number(progress[1]),
      reused: Number(progress[2]),
      downloaded: Number(progress[3]),
      added: Number(progress[4]),
    }
  }
  const script = /(?:^|\s)(?:preinstall|postinstall|install|prepare)\$\s+(.+)$/i.exec(line)
  if (script) return { script: cleanText(script[1], 80) }
  const down = /^\s*Downloading\s+(.+?):\s*([\d.,]+\s*[kmgtp]?i?b)/i.exec(line)
  if (down) return { downloading: cleanText(down[1], 60), downloadingBytes: parseSize(down[2].replace(/\s+/g, '')) }
  return null
}

/** Identify shell commands that fetch from the network. Deliberately broad. */
export function detectDownloadCommand(label) {
  const s = String(label ?? '')
  const rules = [
    [/\bcurl(?:\.exe)?\b/i, 'curl'],
    [/\bwget(?:\.exe)?\b/i, 'wget'],
    [/\baria2c(?:\.exe)?\b/i, 'aria2'],
    [/\b(?:Invoke-WebRequest|Invoke-RestMethod|Start-BitsTransfer|WebClient|DownloadFile|DownloadString)\b/i, null],
    [/(?:\bcurl\b|\bInvoke-WebRequest\b|wget).*?(?:https?:\/\/)/i, null],
    [/\bgit(?:\.exe)?\s+(?:clone|fetch|pull|submodule|lf[s]?)\b/i, 'git'],
    [/\bgh\s+(?:release\s+download|repo\s+clone)\b/i, 'gh'],
    [/\b(?:docker|podman|nerdctl)\s+(?:compose\s+pull|pull|image\s+pull)\b/i, 'docker'],
    [/\bhelm\s+(?:pull|install|upgrade|dependency\s+build)\b/i, 'helm'],
    [/\bollama\s+pull\b/i, 'ollama'],
    // The DSH CLI delegates plugin installation to pnpm in a child process.
    // Agents commonly run it from a PowerShell wrapper (`& $dsh plugin ...`),
    // so the parent command is the only job event visible to the host.
    [/\bdsh(?:\.cmd|\.exe)?\b[^\r\n]*\bplugin\b[^\r\n]*\b(?:add|install|update|upgrade)\b/i, 'npm'],
    [/\b(?:npm|pnpm|yarn|bun)\b.*?\b(?:install|i|add|update|upgrade|ci|dlx|create)\b/i, 'npm'],
    [/\b(?:npx|pnpx|bunx)\b/i, 'npm'],
    [/\b(?:pip|pip3)\s+(?:install|download|wheel)\b/i, 'pip'],
    [/\bpython(?:3|\.\d+)?\s+-m\s+pip\s+(?:install|download|wheel)\b/i, 'pip'],
    [/\buv\s+(?:pip\s+install|tool\s+install|sync|add|run|venv)\b/i, 'uv'],
    [/\b(?:poetry|pipenv|pdm|rye|conda|mamba)\b.*?\b(?:install|add|sync|update|create|env\s+create)\b/i, 'python'],
    [/\b(?:winget|choco|scoop)\b.*?\b(?:install|upgrade|update|download|add|import)\b/i, 'winget'],
    [/\bcargo(?:\.exe)?\s+(?:fetch|install|update|download)\b/i, 'cargo'],
    [/\b(?:go\s+(?:get|install|mod\s+download)|rustup\s+(?:update|toolchain\s+install)|gvm|nvm)\b/i, 'go'],
    [/\b(?:apt|apt-get|apk|dnf|yum|pacman|zypper|brew)\b.*?\b(?:install|upgrade|update|add|sync)\b/i, 'package'],
    [/\b(?:huggingface-cli|hf)\s+download\b|\bmodelscope\s+download\b/i, 'models'],
    [/\b(?:yt-dlp|youtube-dl|gallery-dl|streamlink|you-get|axel|http|httpie|fetch|xh)\b/i, 'downloader'],
  ]
  // Inspect each pipeline/list segment separately so `echo curl` is not
  // mistaken for a transfer while `echo hi; curl URL` still is one.
  const segments = s.split(/\r?\n|&&|\|\||[;|]/)
  for (const raw of segments) {
    const segment = raw.trim().replace(/^[&(]\s*/, '')
    if (!segment || /^(?:echo|printf|write-output|write-host|rem\b|#)/i.test(segment)) continue
    for (const [re, tool] of rules) {
      if (re.test(segment)) {
        const found = re.exec(segment)
        return { tool: tool ?? cleanText(found?.[0] ?? 'download', 24).replace(/\.exe$/i, '') }
      }
    }
  }
  return null
}

export function isDownloadCommand(label) {
  return detectDownloadCommand(label) != null
}

function baseNameFromUrl(raw) {
  try {
    const u = new URL(raw)
    let base = decodeURIComponent(u.pathname.split('/').filter(Boolean).pop() ?? '')
    base = base.replace(/\.(?:git)$/i, '')
    if (base && base.includes('.')) return cleanText(base, 72)
    return null
  } catch {
    return null
  }
}

export function commandTitle(label) {
  const s = String(label ?? '')
  const tool = detectDownloadCommand(s)?.tool ?? '终端'
  if (tool === 'docker' || tool === 'git' || tool === 'gh' || tool === 'ollama' || tool === 'helm') {
    const url = /https?:\/\/[^\s'"<>]+/.exec(s)
    const fromUrl = url ? baseNameFromUrl(url[0]) : null
    if (fromUrl) return fromUrl
    const repo = /\b(?:clone|pull|fetch|download|install)\s+(?:--?[\w-]+\s+)*["']?([^\s"'&|;]+)/i.exec(s)
    if (repo && !repo[1].startsWith('-')) return cleanText(repo[1].split('/').pop().replace(/\.git$/i, ''), MAX_TITLE)
  }
  if (tool === 'npm' || tool === 'pip' || tool === 'uv' || tool === 'cargo' || tool === 'winget' || tool === 'go') {
    const spec = /\b(?:add|install|i|create|dlx|tool\s+install|download|get)\s+(?:--?[\w-]+(?:=\S+)?\s+)*["']?(@?[a-zA-Z0-9][\w./@:-]*)/i.exec(s)
    if (spec && spec[1] && !spec[1].startsWith('-')) {
      const cleanSpec = /^(@[^/]+\/[^@]+|[^@]+)@[^@]+$/.exec(spec[1])?.[1] ?? spec[1]
      const gitHosted = /^(?:github|gitlab|bitbucket):([^#]+)(?:#.*)?$/i.exec(cleanSpec)
      if (gitHosted) return cleanText(gitHosted[1].split('/').filter(Boolean).pop() ?? cleanSpec, MAX_TITLE)
      return cleanText(cleanSpec, MAX_TITLE)
    }
  }
  if (tool === 'curl' || tool === 'wget' || tool === 'downloader') {
    const urls = [...s.matchAll(/https?:\/\/[^\s'"<>]+/gi)]
    if (urls.length === 1) {
      const name = baseNameFromUrl(urls[0][0])
      if (name) return name
    }
    // Prefer an explicit -o/--output/-OutFile destination when present.
    const out = /(?:-o|--output|-OutFile|\/O)\s+["']?([^\s"'&|;]+)/i.exec(s)
    if (out) return cleanText(out[1].split(/[\\/]/).pop(), MAX_TITLE)
  }
  if (tool === 'aria2') {
    const out = /(?:-o|--out)\s+["']?([^\s"'&|;]+)/i.exec(s)
    if (out) return cleanText(out[1], MAX_TITLE)
  }
  return cleanText(tool === 'npm' ? '安装 Node 依赖' : `${tool} 下载任务`, MAX_TITLE)
}

export function downloadTitleFromUrl(rawUrl, destination) {
  if (destination) {
    const b = String(destination).split(/[\\/]/).filter(Boolean).pop()
    if (b) return cleanText(b, MAX_TITLE)
  }
  return baseNameFromUrl(String(rawUrl ?? '')) ?? '下载文件'
}

function taskBase(kind, id, title, subtitle, now) {
  return {
    id,
    kind,
    sessionId: null, // owning chat; null = profile-wide / not tied to a conversation
    title: cleanText(title, MAX_TITLE) || '下载任务',
    subtitle: cleanText(subtitle, MAX_SUBTITLE),
    state: 'running', // running | completed | failed | cancelled
    paused: false,
    pausable: false,
    percent: null,
    done: null,
    total: null,
    speedBps: null,
    etaSeconds: null,
    startedAt: now,
    updatedAt: now,
    finishedAt: null,
  }
}

const PLUGIN_FRIENDLY = {
  'already-installed': '该插件已经安装',
  'incompatible-version': '当前版本与插件不兼容',
  'incompatible': '当前版本与插件不兼容',
  'network-error': '网络异常，安装未完成',
  'not-found': '没有找到这个插件包',
  'enable-failed': '插件已安装，但启用时出错',
}

export function createTracker(options = {}) {
  const now = options.now ?? (() => Date.now())
  const timers = options.timers === 'external'
  const store = new Map()
  const jobBindings = new Map() // jobId -> { taskId, cursor }
  const downloadControls = new Map() // taskId -> { pause(), resume() }
  let revision = 0
  let disposed = false
  const timeouts = new Set()

  function later(fn, ms) {
    if (timers || disposed) return null
    const t = setTimeout(() => { timeouts.delete(t); fn() }, ms)
    timeouts.add(t)
    if (typeof t.unref === 'function') t.unref()
    return t
  }

  function cancel(t) {
    if (t != null) { clearTimeout(t); timeouts.delete(t) }
  }

  function touch(task, t = now()) {
    task.updatedAt = t
    revision += 1
  }

  /** Finished tasks live for a short while, then disappear on their own. */
  function finish(task, state, subtitle, patch = {}) {
    const t = now()
    if (task.state !== 'running') return
    task.state = state
    task.paused = false
    downloadControls.delete(task.id)
    task.finishedAt = t
    if (subtitle != null) task.subtitle = cleanText(subtitle, MAX_SUBTITLE)
    if (state === 'completed') {
      task.percent = 100
      if (task.total != null && task.done != null) task.done = Math.max(task.done, task.total)
      task.speedBps = null
      task.etaSeconds = null
    }
    Object.assign(task, patch)
    task.expiresAt = t + (TTL[state] ?? TTL.completed)
    // Failed / cancelled tasks must not retain an "about to finish" animation.
    task.sweepTimer = later(() => { sweep(); }, task.expiresAt - t + 25)
    touch(task, t)
  }

  function sweep() {
    if (disposed) return
    const t = now()
    let changed = false
      for (const [id, task] of store) {
        if (task.expiresAt != null && task.expiresAt <= t) {
          if (task.sweepTimer) cancel(task.sweepTimer)
          store.delete(id)
          downloadControls.delete(id)
        awaiters.delete(id)
        changed = true
      }
    }
    if (changed) revision += 1
  }

  const awaiters = new Map()

  function limitedAdd(task) {
    store.set(task.id, task)
    if (store.size > MAX_TASKS) {
      // Drop the oldest *finished* task first; never drop a live task.
      for (const [id, item] of store) {
        if (store.size <= MAX_TASKS) break
        if (item.state !== 'running') { store.delete(id); awaiters.delete(id); downloadControls.delete(id) }
      }
    }
  }

  function findPluginTask({ requestId, operationId } = {}) {
    if (requestId) {
      for (const task of store.values()) {
        if (task.kind === 'plugin' && task.requestId === requestId) return task
      }
    }
    if (operationId) {
      for (const task of store.values()) {
        if (task.kind === 'plugin' && task.operationId === operationId) return task
      }
    }
    return null
  }

  function activePluginTask(sessionId) {
    return [...store.values()].reverse().find((t) => t.kind === 'plugin' && t.state === 'running'
      && (sessionId === undefined || t.sessionId === sessionId)) ?? null
  }

  function setPluginTitle(task, spec) {
    if (!spec) return
    const name = packageNameFromSpec(spec)
    if (!name) return
    const action = task.action === 'update' ? '更新' : '安装'
    task.title = cleanText(`${action} ${name}`, MAX_TITLE)
  }

  function packageNameFromSpec(spec) {
    const raw = String(spec ?? '').trim().replace(/^["']|["']$/g, '')
    if (!raw || raw.startsWith('-')) return null
    if (/^(?:https?:|file:|git\+|github:|link:|portal:|workspace:)/i.test(raw) || /^[a-zA-Z]:[\\/]/.test(raw) || raw.startsWith('.') || raw.startsWith('/')) {
      const tail = raw.split(/[\\/]/).filter(Boolean).pop() ?? raw
      return cleanText(tail.replace(/\.(?:tgz|tar\.gz)$/i, ''), 60)
    }
    const m = /^(@[^/]+\/[^@]+|[^@]+)(?:@(.+))?$/.exec(raw)
    return m ? cleanText(m[1], 60) : cleanText(raw, 60)
  }

  return {
    get revision() { return revision },
    get size() { return store.size },

    snapshot() {
      sweep()
      const tasks = [...store.values()]
        .sort((a, b) => (a.state === 'running' ? 0 : 1) - (b.state === 'running' ? 0 : 1) || b.startedAt - a.startedAt)
        .map((t) => ({
          id: t.id, kind: t.kind, title: t.title, subtitle: t.subtitle, state: t.state,
          sessionId: t.sessionId, paused: t.paused, pausable: t.pausable,
          percent: t.percent, done: t.done, total: t.total, speedBps: t.speedBps,
          etaSeconds: t.etaSeconds, unit: t.unit, startedAt: t.startedAt, updatedAt: t.updatedAt, finishedAt: t.finishedAt,
        }))
      return { version: 1, revision, now: now(), tasks }
    },

    /* ── Plugin manager: install/update lifecycle ───────────────────── */

    pluginOperation(op, sessionId) {
      if (!op || typeof op !== 'object' || disposed) return
      const t = now()
      if (op.phase === 'started') {
        if (op.reason !== 'install') return
        // Normal installs announce install-state almost immediately; this
        // fallback makes sure very fast failures still have a visible card.
        if (activePluginTask(sessionId)) return
        const name = packageNameFromSpec(op.target) ?? '插件'
        const task = taskBase('plugin', `plugin-op:${op.id}`, `安装 ${name}`, '准备下载插件包…', t)
        task.action = 'install'
        task.operationId = op.id
        task.requestId = null
        task.source = 'plugin'
        task.sessionId = sessionId === undefined ? null : sessionId
        limitedAdd(task)
        touch(task, t)
        return
      }
      if (op.phase !== 'settled') return
      let task = findPluginTask({ operationId: op.id })
      if (!task && op.reason === 'install') task = activePluginTask(sessionId)
      if (!task && op.reason === 'remove') {
        const candidate = activePluginTask(sessionId)
        if (candidate && candidate.action === 'update' && candidate.stage === 'removing' && candidate.operationId == null) {
          task = candidate
          task.operationId = op.id
        }
      }
      if (!task || task.state !== 'running') return
      if (task.action === 'update') {
        if (op.reason === 'install' && task.restoring) {
          this.pluginFinishUpdate(task, op)
          return
        }
        if (op.reason === 'remove' && task.stage === 'removing') {
          this.pluginFinishUpdate(task, op)
          return
        }
        if (op.reason === 'install' && (op.application === 'failed' || op.application === 'cancelled')) {
          // The manager may be about to put the previous version back.
          task.pendingResult = op
          task.stage = 'recovering'
          task.subtitle = '更新未完成，正在恢复旧版本…'
          touch(task, t)
          const pending = later(() => {
            if (disposed || task.state !== 'running' || !task.pendingResult) return
            const out = task.pendingResult
            task.pendingResult = null
            this.pluginFinishUpdate(task, out)
          }, 1400)
          task.pendingTimer = pending
          return
        }
      }
      if (op.reason === 'install' || (task.action === 'update' && op.reason === 'remove')) {
        finishPlugin(task, op)
      }
    },

    pluginInstallState(payload, sessionId) {
      if (!payload || disposed) return
      const t = now()
      let task = findPluginTask({ requestId: payload.requestId })
      if (!task) {
        // Bind the task created by pluginOperation('started') if present.
        task = [...store.values()].reverse().find((x) => x.kind === 'plugin' && x.state === 'running' && x.action === 'install'
          && x.requestId == null && (sessionId === undefined || x.sessionId === sessionId)) ?? null
        if (task) {
          task.requestId = payload.requestId
        } else {
          task = taskBase('plugin', `plugin:${payload.requestId}`, '安装插件', '准备下载插件包…', t)
          task.action = 'install'
          task.requestId = payload.requestId
          task.operationId = null
          task.sessionId = sessionId === undefined ? null : sessionId
          limitedAdd(task)
        }
      }
      if (task.state !== 'running') return
      task.expiresAt = null
      if (payload.phase === 'installing') {
        task.stage = 'installing'
        const attempt = payload.attempt
        const reg = attempt?.registry ? registryLabel(attempt.registry) : null
        const extra = attempt && attempt.total > 1 ? `（线路 ${attempt.index}/${attempt.total}${reg ? ` · ${reg}` : ''}）` : reg ? `（${reg}）` : ''
        if (task.percent == null) task.subtitle = `正在下载插件包和依赖${extra}`
      } else if (payload.phase === 'applying') {
        task.stage = 'applying'
        task.percent = task.percent != null ? Math.max(task.percent, 97) : null
        task.speedBps = null
        task.etaSeconds = null
        task.subtitle = '下载完成，正在安装并启用…'
      } else if (payload.phase === 'cancelling') {
        task.stage = 'cancelling'
        task.subtitle = '正在取消安装…'
      }
      touch(task, t)
    },

    pluginLog(payload, sessionId) {
      if (!payload || disposed) return
      let task = findPluginTask({ requestId: payload.requestId })
      if (!task) {
        // Update flows may emit logs before the request id is known to us.
        task = activePluginTask(sessionId)
        if (!task) return
        if (task.requestId == null && payload.requestId) task.requestId = payload.requestId
      }
      if (task.state !== 'running') return
      const argv = Array.isArray(payload.argv) ? payload.argv : []
      const verb = argv[1]?.toLowerCase()
      if (verb === 'add' || verb === 'install' || verb === 'update' || verb === 'upgrade' || verb === 'i') {
        const valueFlags = new Set(['--registry', '--dir', '-C', '--store-dir', '--config', '--filter', '-F', '--workspace', '-w', '--global-dir', '--cache-dir'])
        let spec = null
        for (let i = 2; i < argv.length; i += 1) {
          const a = String(argv[i] ?? '')
          if (!a) continue
          if (valueFlags.has(a)) { i += 1; continue }
          if (a.startsWith('-')) continue
          spec = a
          break
        }
        setPluginTitle(task, spec)
      }
      task.stage ||= 'installing'
      const text = String(payload.text ?? '').replace(ANSI, '')
      if (!text) return
      let changed = false
      for (const raw of text.split(/\r\n|\r|\n/)) {
        const ev = parsePnpmLine(raw)
        if (!ev) continue
        if (ev.expected != null) {
          task.expectedPackages = Math.max(task.expectedPackages ?? 0, ev.expected)
          task.addedPackages ??= 0
          changed = true
        } else if (ev.added != null) {
          Object.assign(task, { resolvedPackages: ev.resolved, reusedPackages: ev.reused, downloadedPackages: ev.downloaded, addedPackages: ev.added })
          changed = true
        } else if (ev.script) {
          task.lifecycle = ev.script
          changed = true
        } else if (ev.downloading) {
          task.latestDownload = ev.downloading
          changed = true
        }
      }
      if (!changed) return
      const expected = task.expectedPackages
      const added = task.addedPackages ?? 0
      if (expected > 0) {
        task.done = Math.min(added, expected)
        task.total = expected
        task.unit = 'packages'
        // Leave the last few percent for pnpm's linking/approval steps.
        task.percent = task.stage === 'applying' ? Math.max(task.percent ?? 0, 97) : Math.min(96, (task.done / expected) * 100)
      }
      const parts = []
      if (expected > 0) parts.push(`依赖 ${Math.min(added, expected)} / ${expected}`)
      else if (task.resolvedPackages != null) parts.push(`已解析 ${task.resolvedPackages} 个包`)
      if (task.downloadedPackages > 0) parts.push(`已下载 ${task.downloadedPackages}`)
      else if (task.reusedPackages > 0) parts.push(`复用缓存 ${task.reusedPackages}`)
      if (task.lifecycle) parts.push(`安装脚本 ${task.lifecycle}`)
      else if (task.latestDownload) parts.push(`下载 ${task.latestDownload}`)
      if (task.stage === 'installing' || task.stage === 'applying' || task.stage === 'cancelling') {
        if (task.stage === 'cancelling') task.subtitle = '正在取消安装…'
        else if (task.lifecycle) task.subtitle = `正在运行安装脚本 · ${task.lifecycle}`
        else if (parts.length) task.subtitle = cleanText(`依赖处理中 · ${parts.join(' · ')}`)
      }
      touch(task)
    },

    pluginUpdateState(payload, sessionId) {
      if (!payload || disposed) return
      const t = now()
      let task = findPluginTask({ requestId: payload.requestId })
      if (!task) {
        task = taskBase('plugin', `plugin:${payload.requestId}`, '更新插件', '正在检查可用版本…', t)
        task.action = 'update'
        task.requestId = payload.requestId
        task.operationId = null
        task.sessionId = sessionId === undefined ? null : sessionId
        limitedAdd(task)
      }
      if (task.state !== 'running') return
      task.stage = payload.step
      if (payload.step === 'checking') {
        task.subtitle = '正在检查可用版本…'
        task.expiresAt = t + 45_000
      } else if (payload.step === 'removing') {
        if (task.pendingTimer) { cancel(task.pendingTimer); task.pendingTimer = null }
        delete task.pendingResult
        task.restoring = false
        task.subtitle = '正在移除旧版本…'
        task.speedBps = null
        task.etaSeconds = null
      } else if (payload.step === 'installing') {
        task.subtitle = '正在下载并安装新版本…'
        task.expiresAt = null
      } else if (payload.step === 'restoring') {
        if (task.pendingTimer) { cancel(task.pendingTimer); task.pendingTimer = null }
        delete task.pendingResult
        task.restoring = true
        task.stage = 'restoring'
        task.subtitle = '正在恢复更新前的版本…'
      }
      touch(task, t)
    },

    pluginFinishUpdate(task, op) {
      if (!task || task.state !== 'running') return
      if (task.pendingTimer) { cancel(task.pendingTimer); task.pendingTimer = null }
      const outcome = task.pendingResult ?? op
      if (task.restoring) {
        if (outcome?.application === 'failed') finish(task, 'failed', '更新失败，旧版本已自动恢复')
        else if (outcome?.application === 'cancelled') finish(task, 'cancelled', '更新已取消，旧版本已自动恢复')
        else finish(task, 'failed', '更新未完成，旧版本已自动恢复')
        return
      }
      finishPlugin(task, outcome)
    },

    /* ── Terminal jobs ──────────────────────────────────────────────── */

    jobRegistered(job) {
      if (!job || disposed || !job.id) return false
      if (job.kind !== 'pwsh' && job.kind !== 'bash' && job.kind !== 'shell') return false
      if (jobBindings.has(job.id)) return true
      const label = String(job.label ?? '')
      const det = detectDownloadCommand(label)
      if (!det) return false
      const t = now()
      const id = `job:${job.id}`
      const subtitle = det.tool === 'npm' ? 'npm · 正在下载依赖并安装…' : `${det.tool} · 正在启动下载任务…`
      const task = taskBase('terminal', id, commandTitle(label), subtitle, t)
      task.tool = det.tool
      task.sessionId = job.owner ?? null
      task.command = cleanText(label, 500)
      task.expiresAt = null
      limitedAdd(task)
      jobBindings.set(job.id, { taskId: id, cursor: 0 })
      touch(task, t)
      return true
    },

    jobOutput(jobId, text) {
      const binding = jobBindings.get(jobId)
      if (!binding || disposed) return
      const task = store.get(binding.taskId)
      if (!task || task.state !== 'running') return
      const raw = String(text ?? '')
      if (!raw) return
      const parsed = parseProgressText(raw)
      const t = now()
      let changed = false

      // Package-manager package counts (when pnpm reports them).
      if (task.tool === 'npm') {
        for (const line of raw.replace(ANSI, '').split(/\r\n|\r|\n/)) {
          const expected = /^\s*Packages:\s*\+(\d+)/i.exec(line)
          if (expected) { task.expectedPackages = Math.max(task.expectedPackages ?? 0, Number(expected[1])); changed = true }
          const pr = /Progress:\s*resolved\s+(\d+),\s*reused\s+(\d+),\s*downloaded\s+(\d+),\s*added\s+(\d+)/i.exec(line)
          if (pr) {
            Object.assign(task, { resolvedPackages: Number(pr[1]), reusedPackages: Number(pr[2]), downloadedPackages: Number(pr[3]), addedPackages: Number(pr[4]) })
            if (task.expectedPackages > 0) {
              task.done = Math.min(task.addedPackages, task.expectedPackages)
              task.total = task.expectedPackages
              task.unit = 'packages'
              task.percent = Math.min(97, (task.done / task.total) * 100)
            }
            changed = true
          }
        }
      }

      if (parsed) {
        if (parsed.pnpm) {
          // pnpm through a shell command follows the same package-count logic.
          Object.assign(task, { resolvedPackages: parsed.pnpm.resolved, reusedPackages: parsed.pnpm.reused, downloadedPackages: parsed.pnpm.downloaded, addedPackages: parsed.pnpm.added, unit: task.unit ?? 'packages' })
          if (task.expectedPackages > 0) {
            task.done = Math.min(parsed.pnpm.added, task.expectedPackages)
            task.total = task.expectedPackages
            task.percent = Math.min(97, (task.done / task.total) * 100)
          }
          const bits = [`已解析 ${parsed.pnpm.resolved} 个包`]
          if (parsed.pnpm.downloaded > 0) bits.push(`已下载 ${parsed.pnpm.downloaded}`)
          if (parsed.pnpm.reused > 0) bits.push(`复用缓存 ${parsed.pnpm.reused}`)
          task.subtitle = `依赖处理中 · ${bits.join(' · ')}`
          changed = true
        } else if (parsed.percent != null || parsed.done != null || parsed.speedBps != null) {
          if (parsed.percent != null) task.percent = parsed.percent
          if (parsed.done != null) task.done = parsed.done
          if (parsed.total != null) task.total = parsed.total
          if (parsed.done != null && parsed.total != null && parsed.total > 0) task.percent = clampPercent((parsed.done / parsed.total) * 100)
          if (parsed.speedBps != null) task.speedBps = parsed.speedBps
          if (parsed.etaSeconds != null) task.etaSeconds = parsed.etaSeconds
          task.subtitle = parsed.text ? `${parsed.text}` : '正在下载…'
          if (task.percent != null) task.percent = clampPercent(task.percent)
          changed = true
        }
        if (parsed.npmFetch > 0) {
          task.fetchCount = (task.fetchCount ?? 0) + parsed.npmFetch
          if (task.unit !== 'packages') task.subtitle = `正在下载依赖 · 已获取 ${task.fetchCount} 个资源`
          else task.subtitle = `依赖处理中 · 已解析 ${task.resolvedPackages ?? 0} 个包 · 已下载 ${task.downloadedPackages ?? 0}`
          changed = true
        }
      }
      if (changed) touch(task, t)
    },

    jobSettled(job) {
      if (!job || disposed) return
      const binding = jobBindings.get(job.id)
      if (!binding) return
      const task = store.get(binding.taskId)
      if (!task || task.state !== 'running') { jobBindings.delete(job.id); return }
      if (job.status === 'completed' && (job.exitCode == null || job.exitCode === 0)) {
        finish(task, 'completed', task.unit === 'packages' ? '依赖安装完成' : '下载完成')
      } else if (job.status === 'killed') {
        finish(task, 'cancelled', '任务已取消')
      } else {
        finish(task, 'failed', `任务失败${job.exitCode != null ? ` · 退出码 ${job.exitCode}` : ''}`)
      }
      // Keep the binding until the short retirement TTL has elapsed so late
      // output/settled events cannot create or revive anything.
      task.sweepTimer = later(() => { jobBindings.delete(job.id); sweep() }, (task.expiresAt ?? now()) - now() + 25)
    },

    jobRemoved(job) {
      const binding = jobBindings.get(job.id)
      if (!binding) return
      const task = store.get(binding.taskId)
      if (task?.state === 'running') finish(task, 'cancelled', '任务已结束')
      jobBindings.delete(job.id)
    },

    /* ── Dedicated file download tool ───────────────────────────────── */

    downloadStart({ id, url, destination, title, sessionId, controls }) {
      if (disposed) return null
      const key = `download:${id}`
      let task = store.get(key)
      if (task) return task
      const t = now()
      task = taskBase('download', key, title ?? downloadTitleFromUrl(url, destination), '正在连接下载源…', t)
      task.sessionId = sessionId ?? null
      task.pausable = typeof controls?.pause === 'function' && typeof controls?.resume === 'function'
      if (task.pausable) downloadControls.set(key, controls)
      limitedAdd(task)
      touch(task, t)
      return task
    },

    downloadUpdate(id, info = {}) {
      const task = store.get(`download:${id}`)
      if (!task || task.state !== 'running' || task.paused) return
      const t = now()
      let changed = false
      if (Number.isFinite(info.done) && info.done >= 0) { task.done = info.done; changed = true }
      if (Number.isFinite(info.total) && info.total > 0) { task.total = info.total; changed = true }
      if (task.total != null && task.done != null) {
        task.percent = clampPercent((task.done / task.total) * 100)
      } else if (task.done != null && task.done > 0) {
        task.percent = null
      }
      if (Number.isFinite(info.speedBps) && info.speedBps >= 0) { task.speedBps = info.speedBps; changed = true }
      if (Number.isFinite(info.etaSeconds) && info.etaSeconds >= 0) { task.etaSeconds = info.etaSeconds; changed = true }
      const nextSubtitle = task.total != null ? '正在下载文件…' : '正在接收数据…'
      if (task.subtitle !== nextSubtitle) { task.subtitle = nextSubtitle; changed = true }
      if (changed) touch(task, t)
    },

    downloadHeaders(id, { total, contentType } = {}) {
      const task = store.get(`download:${id}`)
      if (!task || task.state !== 'running') return
      if (Number.isFinite(total) && total > 0) task.total = total
      if (contentType) task.contentType = cleanText(contentType, 80)
      touch(task)
    },

    downloadFinish(id, outcome, message) {
      const task = store.get(`download:${id}`)
      if (!task || task.state !== 'running') return
      if (outcome === 'completed') finish(task, 'completed', '下载完成，文件已保存')
      else if (outcome === 'cancelled') finish(task, 'cancelled', message || '下载已取消')
      else finish(task, 'failed', message || '下载失败')
    },

    /** Pause or resume every pausable transfer owned by one conversation. */
    control(sessionId, action) {
      if (disposed || typeof sessionId !== 'string' || !sessionId || (action !== 'pause' && action !== 'resume')) {
        return { changed: 0 }
      }
      const wantPause = action === 'pause'
      let changed = 0
      for (const task of store.values()) {
        if (task.kind !== 'download' || task.state !== 'running' || task.sessionId !== sessionId || !task.pausable) continue
        if (task.paused === wantPause) continue
        const control = downloadControls.get(task.id)
        if (!control) continue
        const accepted = wantPause ? control.pause() : control.resume()
        if (!accepted) continue
        task.paused = wantPause
        task.speedBps = null
        task.etaSeconds = null
        task.subtitle = wantPause ? '已暂停，点击右下角继续下载' : '继续下载文件…'
        touch(task)
        changed += 1
      }
      return { changed }
    },

    dispose() {
      disposed = true
      for (const t of timeouts) clearTimeout(t)
      timeouts.clear()
      store.clear()
      jobBindings.clear()
      downloadControls.clear()
      awaiters.clear()
      revision += 1
    },
  }

  function registryLabel(registry) {
    try {
      const u = new URL(registry)
      return u.hostname === 'registry.npmjs.org' ? 'npm 官方源' : u.hostname
    } catch {
      return cleanText(registry, 40)
    }
  }

  function finishPlugin(task, op) {
    const outcome = op?.application
    const code = op?.errorCode
    if (outcome === 'applied') {
      finish(task, 'completed', task.action === 'update' ? '更新完成，新版本已启用' : '安装完成，插件已启用')
    } else if (outcome === 'restart-required') {
      finish(task, 'completed', task.action === 'update' ? '更新已安装，重启 DSH 后生效' : '安装完成，重启 DSH 后生效')
    } else if (outcome === 'cancelled') {
      finish(task, 'cancelled', task.action === 'update' ? '更新已取消' : '安装已取消')
    } else {
      const hint = PLUGIN_FRIENDLY[code] ?? (code ? cleanText(String(code).replace(/[_-]/g, ' '), 60) : (task.action === 'update' ? '更新未完成，请查看插件页日志' : '安装未完成，请查看插件页日志'))
      finish(task, 'failed', hint)
    }
  }
}
