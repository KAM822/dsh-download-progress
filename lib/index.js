/**
 * dsh-download-progress — host half.
 *
 * Collects progress from three real sources and exposes read-only snapshots
 * to the web client:
 *   1. plugin-manager install/update operations and their installer logs;
 *   2. foreground/background terminal jobs that fetch from the network;
 *   3. the dedicated download_file tool, which counts exact response bytes.
 */

import { createWriteStream } from 'node:fs'
import { mkdir, rename, rm, stat } from 'node:fs/promises'
import { once } from 'node:events'
import { finished } from 'node:stream/promises'
import { randomUUID } from 'node:crypto'
import { AsyncLocalStorage } from 'node:async_hooks'
import path from 'node:path'
import { createTracker, downloadTitleFromUrl, cleanText } from './core.js'

export const name = 'dsh-download-progress'
export const API_PREFIX = '/download-progress/api'
const VERSION = '1.2.1'

/* ────────────────────────────── HTTP API ────────────────────────────── */

function isLoopbackHostname(hostname) {
  return hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '[::1]' || hostname === '::1'
}

/** Only same-origin browser reads from this DSH instance may see task titles. */
export function isSameOriginRequest(req) {
  const host = typeof req.headers.host === 'string' ? req.headers.host : ''
  if (!host) return false
  const site = req.headers['sec-fetch-site']
  if (site === 'cross-site') return false
  const origin = req.headers.origin
  if (origin) {
    try { return new URL(origin).host === host } catch { return false }
  }
  if (site === 'same-origin' || site === 'same-site' || site === 'none') return true
  try { return isLoopbackHostname(new URL(`http://${host}`).hostname) } catch { return false }
}

function sendJson(res, status, value) {
  const body = JSON.stringify(value)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store, max-age=0',
    'x-content-type-options': 'nosniff',
  })
  res.end(body)
}

export function createApiHandler(tracker) {
  return (req, res) => {
    try {
      if (!isSameOriginRequest(req)) {
        sendJson(res, 403, { ok: false, error: 'forbidden' })
        return
      }
      const requestUrl = new URL(req.url ?? '/', 'http://localhost')
      const pathname = requestUrl.pathname
      const sub = pathname.startsWith(API_PREFIX) ? pathname.slice(API_PREFIX.length) : pathname
      if (sub === '/control') {
        if (req.method !== 'POST') {
          res.setHeader('allow', 'POST')
          sendJson(res, 405, { ok: false, error: 'method not allowed' })
          return
        }
        const sessionId = requestUrl.searchParams.get('sessionId') ?? ''
        const action = requestUrl.searchParams.get('action') ?? ''
        if (!sessionId || (action !== 'pause' && action !== 'resume')) {
          sendJson(res, 400, { ok: false, error: 'sessionId and action=pause|resume are required' })
          return
        }
        const result = tracker.control(sessionId, action)
        sendJson(res, 200, { ok: true, ...result, revision: tracker.revision })
        return
      }
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        res.setHeader('allow', 'GET, HEAD')
        sendJson(res, 405, { ok: false, error: 'method not allowed' })
        return
      }
      if (sub === '/health') {
        const snap = tracker.snapshot()
        sendJson(res, 200, {
          ok: true, name, version: VERSION, revision: snap.revision,
          active: snap.tasks.filter((t) => t.state === 'running').length,
        })
        return
      }
      if (sub === '/snapshot' || sub === '/' || sub === '') {
        const snapshot = tracker.snapshot()
        if (req.method === 'HEAD') {
          res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
          res.end()
          return
        }
        sendJson(res, 200, { ok: true, ...snapshot })
        return
      }
      sendJson(res, 404, { ok: false, error: 'not found' })
    } catch (error) {
      try { sendJson(res, 500, { ok: false, error: 'internal error' }) } catch { /* response already gone */ }
    }
  }
}

/* ─────────────────────── Terminal job observation ───────────────────── */

function observeJobs(jobs, tracker, agents) {
  const states = new Map() // jobId -> { cursor, scheduled, timer, settledJob, removed }
  let disposed = false

  function drain(state) {
    if (!state || state.removed) return
    for (let guard = 0; guard < 64; guard += 1) {
      // A job owned by a chat session is readable only when the observer
      // identifies that owner. Passing no caller works for unowned jobs but
      // throws JOB_FOREIGN_SESSION for ordinary agent terminal jobs.
      const out = jobs.readAt(state.jobId, state.cursor, state.owner)
      const text = out.chunks.map((c) => c.text ?? '').join('')
      state.cursor = out.next
      if (text) tracker.jobOutput(state.jobId, text)
      if (!out.chunks.length) break
    }
  }

  function run(jobId) {
    const state = states.get(jobId)
    if (!state || disposed) return
    state.scheduled = false
    state.timer = null
    try {
      drain(state)
    } catch {
      // The job may have been dropped between output and our non-consuming read.
      state.removed = true
      tracker.jobRemoved({ id: jobId })
      states.delete(jobId)
      return
    }
    if (state.settledJob) {
      tracker.jobSettled(state.settledJob)
      states.delete(jobId)
    }
  }

  function schedule(jobId) {
    const state = states.get(jobId)
    if (!state || state.scheduled || disposed) return
    state.scheduled = true
    state.timer = setTimeout(() => run(jobId), 0)
    if (typeof state.timer.unref === 'function') state.timer.unref()
  }

  function adopt(job) {
    if (disposed || !job?.id || states.has(job.id)) return false
    if (job.status !== 'running' && job.status !== 'stopping') return false
    if (!tracker.jobRegistered(job)) return false
    states.set(job.id, { jobId: job.id, owner: job.owner, cursor: 0, scheduled: false, timer: null, settledJob: null, removed: false })
    schedule(job.id)
    return true
  }

  // A plugin can be enabled (or hot-reloaded) while a terminal download is
  // already running. `registered` is not replayed for those jobs, so adopt
  // live jobs owned by each agent as well. Also catches short-lived jobs whose
  // registration raced with startup.
  function adoptExisting() {
    if (disposed || typeof agents?.list !== 'function' || typeof jobs?.list !== 'function') return
    for (const agent of agents.list()) {
      const caller = agent?.id
      if (!caller) continue
      let rows
      try { rows = jobs.list(caller) } catch { continue }
      for (const job of rows ?? []) {
        // jobs.list may include unowned jobs; only adopt a caller's own jobs.
        if (job?.owner === caller) adopt(job)
      }
    }
  }

  const unsubscribe = jobs.events.subscribe({ owners: 'all' }, (event) => {
    if (!event || disposed) return
    if (event.type === 'registered') {
      adopt(event.job)
      return
    }
    if (event.type === 'output') {
      if (states.has(event.id)) schedule(event.id)
      return
    }
    if (event.type === 'settled') {
      const state = states.get(event.job.id)
      if (!state) return
      state.settledJob = event.job
      schedule(event.job.id)
      return
    }
    if (event.type === 'removed') {
      const state = states.get(event.job.id)
      if (!state) return
      if (state.timer) clearTimeout(state.timer)
      states.delete(event.job.id)
      tracker.jobRemoved(event.job)
    }
  })

  adoptExisting()
  const scan = typeof agents?.list === 'function' && typeof jobs?.list === 'function'
    ? setInterval(adoptExisting, 1000)
    : null
  if (typeof scan?.unref === 'function') scan.unref()

  return () => {
    disposed = true
    if (scan) clearInterval(scan)
    for (const state of states.values()) if (state.timer) clearTimeout(state.timer)
    states.clear()
    try { unsubscribe?.() } catch { /* already scoped out */ }
  }
}

/* ─────────────────────── Dedicated download_file tool ────────────────── */

function safeUrlFilename(rawUrl) {
  try {
    const u = new URL(rawUrl)
    let base = decodeURIComponent(u.pathname.split('/').filter(Boolean).pop() ?? '')
    base = base.replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').replace(/[. ]+$/g, '').trim()
    if (!base) return 'download.bin'
    if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i.test(base)) base = `_${base}`
    return base.slice(0, 140)
  } catch {
    return 'download.bin'
  }
}

function humanBytes(n) {
  if (!Number.isFinite(n)) return ''
  if (n < 1024) return `${n} B`
  const units = ['KB', 'MB', 'GB', 'TB']
  let v = n
  let i = -1
  do { v /= 1024; i += 1 } while (v >= 1024 && i < units.length - 1)
  return `${v.toFixed(v >= 100 ? 0 : v >= 10 ? 1 : 2)} ${units[i]}`
}

function buildDownloadTool(tracker, workingDirectory) {
  return {
    name: 'download_file',
    description: [
      'Download a file from an HTTP(S) URL to the local workspace using a byte-streaming downloader.',
      'Its live byte progress automatically appears as a thin loop around the active conversation composer, with a pause/resume control at the lower right of the composer.',
      'Prefer this tool over curl/wget/Invoke-WebRequest whenever the user asks you to download a file from the internet.',
      'Supports redirects and large files. Existing destination files are preserved unless overwrite=true.',
      'This tool downloads files only; DSH plugin installation is handled by the plugin manager and is tracked automatically.',
    ].join(' '),
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['url'],
      properties: {
        url: { type: 'string', description: 'HTTP or HTTPS URL to download.' },
        destination: { type: 'string', description: 'Local destination file path. Relative paths resolve against the agent workspace. Defaults to the URL filename in the workspace.' },
        overwrite: { type: 'boolean', description: 'Replace an existing destination file after the download has fully succeeded. Defaults to false.' },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['ok', 'url', 'path', 'bytes', 'contentType'],
        properties: {
          ok: { type: 'boolean' },
          url: { type: 'string' },
          path: { type: 'string' },
          bytes: { type: 'number' },
          contentType: { type: 'string' },
        },
      },
      render(_args, value) {
        const size = humanBytes(value.bytes)
        return [{
          type: 'text',
          text: `下载完成：${value.path}（${size || `${value.bytes} 字节`}，${value.contentType || 'application/octet-stream'}）。文件已完整写入。`,
        }]
      },
    },
    async execute(args, exec = {}) {
      let u
      try { u = new URL(String(args?.url ?? '')) } catch { throw new Error('下载地址不是有效的 URL') }
      if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('仅支持 http:// 或 https:// 下载地址')
      // The host process runs from the profile directory, not from the chat's
      // workspace. Resolve through DSH's working-directory service so relative
      // destinations behave exactly like every built-in file tool.
      const cwd = exec.agent && workingDirectory?.ensure
        ? await workingDirectory.ensure(exec.agent, exec.signal)
        : process.cwd()
      const explicitDestination = typeof args.destination === 'string' && args.destination.trim() ? args.destination.trim() : null
      const target = path.resolve(cwd, explicitDestination ?? safeUrlFilename(u.href))
      const overwrite = args.overwrite === true
      const parent = path.dirname(target)
      await mkdir(parent, { recursive: true })

      if (!overwrite) {
        let exists = false
        try { await stat(target); exists = true } catch (error) { if (error?.code !== 'ENOENT') throw error }
        if (exists) throw new Error(`目标文件已存在：${target}。如需覆盖，请传入 overwrite: true。`)
      } else {
        // Fail early on a directory rather than after the whole download.
        try {
          const st = await stat(target)
          if (st.isDirectory()) throw new Error('目标路径是一个文件夹')
        } catch (error) { if (error?.code !== 'ENOENT') throw error }
      }

      const id = randomUUID()
      const title = downloadTitleFromUrl(u.href, target.split(/[\\/]/).pop())
      const sessionId = exec.agent?.id ?? null
      let paused = false
      let started = false
      let transferSettled = false
      let activeSince = 0
      let activeMs = 0
      let resumeWaiters = []
      const startClock = () => { activeSince = performance.now() }
      const stopClock = () => {
        if (activeSince) activeMs += performance.now() - activeSince
        activeSince = 0
      }
      const activeElapsedMs = () => activeMs + (activeSince ? performance.now() - activeSince : 0)
      const waitIfPaused = () => {
        if (!paused) return Promise.resolve()
        return new Promise((resolve, reject) => {
          const wake = () => {
            controller.signal.removeEventListener('abort', onAbort)
            resolve()
          }
          const onAbort = () => {
            resumeWaiters = resumeWaiters.filter((fn) => fn !== wake)
            reject(controller.signal.reason ?? new Error('Aborted'))
          }
          resumeWaiters.push(wake)
          controller.signal.addEventListener('abort', onAbort, { once: true })
        })
      }
      const controls = {
        pause() {
          if (paused || transferSettled) return false
          paused = true
          if (started) stopClock()
          return true
        },
        resume() {
          if (!paused || transferSettled) return false
          paused = false
          if (started) startClock()
          const waiting = resumeWaiters
          resumeWaiters = []
          for (const wake of waiting) wake()
          return true
        },
      }
      tracker.downloadStart({ id, url: u.href, destination: target, title, sessionId, controls })
      const base = path.basename(target)
      const temp = path.join(parent, `.${base}.${id.slice(0, 8)}.dsh-download.part`)
      const controller = new AbortController()
      let userCancelled = false
      const onAbort = () => { userCancelled = true; controller.abort() }
      if (exec.signal?.aborted) onAbort()
      else exec.signal?.addEventListener?.('abort', onAbort, { once: true })

      let ws = null
      let received = 0
      let receivedChunks = 0
      let startedAt = 0
      let lastTick = 0
      let wsClosed = null
      const report = (force = false) => {
        const t = performance.now()
        if (!force && t - lastTick < 110) return
        lastTick = t
        const elapsed = Math.max(0.001, activeElapsedMs() / 1000)
        const speedBps = received / elapsed
        const total = tracker.snapshot().tasks.find((x) => x.id === `download:${id}`)?.total ?? null
        const etaSeconds = total != null && speedBps > 0 ? Math.max(0, (total - received) / speedBps) : null
        tracker.downloadUpdate(id, { done: received, total: total ?? undefined, speedBps, etaSeconds: etaSeconds ?? undefined })
      }

      try {
        if (controller.signal.aborted) controller.signal.throwIfAborted()
        const response = await fetch(u.href, {
          redirect: 'follow',
          signal: controller.signal,
          headers: { 'user-agent': 'dsh-download-progress/1.0', accept: '*/*' },
        })
        if (!response.ok) throw new Error(`下载失败：服务器返回 HTTP ${response.status}${response.statusText ? ` ${response.statusText}` : ''}`)
        if (!response.body) throw new Error('下载失败：服务器没有返回文件内容')
        const encoding = (response.headers.get('content-encoding') ?? '').toLowerCase()
        const len = Number(response.headers.get('content-length'))
        const total = encoding && encoding !== 'identity' ? null : Number.isFinite(len) && len > 0 ? len : null
        tracker.downloadHeaders(id, { total, contentType: response.headers.get('content-type') ?? '' })
        // Paused while the request was being established: hold before the
        // first byte is written, and resume as soon as the user asks.
        await waitIfPaused()
        ws = createWriteStream(temp, { flags: 'wx' })
        wsClosed = finished(ws)
        startedAt = performance.now()
        lastTick = startedAt
        started = true
        if (!paused) startClock()
        report(true)
        const reader = response.body.getReader()
        for (;;) {
          const { done, value } = await reader.read()
          if (done) break
          // Do not pull the next chunk while paused. A chunk that was already
          // in flight is held in memory, not dropped or written to disk.
          await waitIfPaused()
          if (!value?.byteLength) continue
          received += value.byteLength
          if (!ws.write(value)) await once(ws, 'drain')
          // Always publish the first bytes immediately, even for large slow
          // chunks; later updates stay throttled to keep IPC/UI light.
          report(receivedChunks === 0)
          receivedChunks += 1
        }
        transferSettled = true
        stopClock()
        ws.end()
        await wsClosed
        ws = null
        wsClosed = null
        if (overwrite) await rm(target, { force: true })
        await rename(temp, target)
        tracker.downloadUpdate(id, { done: received, total: received, speedBps: 0 })
        tracker.downloadFinish(id, 'completed')
        return {
          ok: true,
          url: response.url || u.href,
          path: target,
          bytes: received,
          contentType: response.headers.get('content-type') ?? '',
        }
      } catch (error) {
        if (ws) {
          try { ws.destroy() } catch { /* stream already closed */ }
          try { await wsClosed } catch { /* expected after destroy */ }
        }
        ws = null
        wsClosed = null
        try { await rm(temp, { force: true }) } catch { /* best effort */ }
        const cancelled = userCancelled || controller.signal.aborted
        if (cancelled) {
          tracker.downloadFinish(id, 'cancelled', '下载已取消，未写入目标文件')
          throw new Error('下载已取消')
        }
        const reason = error instanceof Error ? error.message : String(error)
        const friendly = /fetch failed|ECONN|ENOTFOUND|ETIMEDOUT|socket|network/i.test(reason) ? '下载失败：网络连接中断或无法连接下载源' : reason
        tracker.downloadFinish(id, 'failed', `下载失败 · ${cleanText(friendly.replace(/^下载失败[：:]\s*/, ''), 100)}`)
        throw new Error(friendly)
      } finally {
        exec.signal?.removeEventListener?.('abort', onAbort)
      }
    },
  }
}

/* ─────────────────────────────── Plugin ─────────────────────────────── */

export function apply(ctx) {
  const tracker = createTracker()
  // Tool calls run inside this async context. Plugin-manager lifecycle events
  // are emitted from inside the install/update tool body, so they inherit the
  // calling conversation id even though their payload does not carry one.
  const toolSession = new AsyncLocalStorage()
  ctx.effect(() => () => tracker.dispose(), 'download-progress: state')

  ctx.on('tools/execute', (exec, next) => {
    return toolSession.run(exec.agent?.id ?? null, next)
  })
  ctx.on('plugin-manager/install-state', (payload) => tracker.pluginInstallState(payload, toolSession.getStore() ?? null))
  ctx.on('plugin-manager/install-log', (payload) => tracker.pluginLog(payload, toolSession.getStore() ?? null))
  ctx.on('plugin-manager/update-state', (payload) => tracker.pluginUpdateState(payload, toolSession.getStore() ?? null))
  ctx.on('plugin-manager/operation', (operation) => tracker.pluginOperation(operation, toolSession.getStore() ?? null))

  ctx.inject(['jobs', 'agents'], (c) => {
    c.effect(() => observeJobs(c.jobs, tracker, c.agents), 'download-progress: terminal jobs')
  })
  ctx.inject(['tools', 'workingDirectory'], (c) => {
    c.effect(() => c.tools.register(buildDownloadTool(tracker, c.workingDirectory)), 'download-progress: download_file tool')
  })
  ctx.inject(['webServer'], (c) => {
    c.effect(() => c.webServer.register({
      kind: 'prefix',
      path: API_PREFIX,
      handler: createApiHandler(tracker),
    }), 'download-progress: snapshot API')
  })
}

/** Exposed for local tests only. */
export const internals = { createTracker, buildDownloadTool, observeJobs, VERSION }
