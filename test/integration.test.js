import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { randomBytes } from 'node:crypto'

import {
  API_PREFIX, createApiHandler, isSameOriginRequest, internals,
} from '../lib/index.js'

const { createTracker, buildDownloadTool } = internals

function deferred() {
  let resolve
  const promise = new Promise((r) => { resolve = r })
  return { promise, resolve }
}

function request(handler, { method = 'GET', url = `${API_PREFIX}/snapshot`, headers = { host: '127.0.0.1:62659', 'sec-fetch-site': 'same-origin' } } = {}) {
  return new Promise((resolve, reject) => {
    const out = { status: 0, headers: {}, body: '' }
    const res = {
      setHeader(k, v) { out.headers[k.toLowerCase()] = v },
      writeHead(status, hdrs) { out.status = status; Object.assign(out.headers, hdrs) },
      end(chunk) { if (chunk) out.body += chunk; resolve(out) },
    }
    try { handler({ method, url, headers }, res) } catch (error) { reject(error) }
  })
}

async function waitFor(fn, timeout = 4000) {
  const deadline = Date.now() + timeout
  for (;;) {
    const value = await fn()
    if (value) return value
    if (Date.now() > deadline) throw new Error('timed out waiting for condition')
    await new Promise((r) => setTimeout(r, 10))
  }
}

test('snapshot API is read-only and same-origin only', async () => {
  const tracker = createTracker()
  const handler = createApiHandler(tracker)
  const health = await request(handler, { url: `${API_PREFIX}/health` })
  assert.equal(health.status, 200)
  assert.deepEqual(JSON.parse(health.body), { ok: true, name: 'dsh-download-progress', version: internals.VERSION, revision: 0, active: 0 })
  const snap = await request(handler)
  assert.equal(snap.status, 200)
  const snapJson = JSON.parse(snap.body)
  assert.equal(snapJson.ok, true)
  assert.equal(snapJson.revision, 0)
  assert.deepEqual(snapJson.tasks, [])
  assert.match(snap.headers['cache-control'], /no-store/)
  assert.equal((await request(handler, { headers: { host: '127.0.0.1:62659', 'sec-fetch-site': 'cross-site' } })).status, 403)
  assert.equal((await request(handler, { headers: { host: '127.0.0.1:62659', origin: 'http://evil.example' } })).status, 403)
  assert.equal((await request(handler, { headers: { host: '127.0.0.1:62659', origin: 'http://127.0.0.1:62659' } })).status, 200)
  assert.equal((await request(handler, { method: 'POST' })).status, 405)
  assert.equal((await request(handler, { url: `${API_PREFIX}/nope` })).status, 404)
  assert.equal(isSameOriginRequest({ headers: {} }), false)
  tracker.dispose()
})

test('download_file streams exact bytes, exposes live progress and retires afterward', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'dsh-download-progress-'))
  const first = randomBytes(24 * 1024)
  const rest = randomBytes(72 * 1024)
  const payload = Buffer.concat([first, rest])
  const gate = deferred()

  const server = createServer(async (req, res) => {
    if (req.url === '/file.bin') {
      res.writeHead(200, { 'content-length': String(payload.length), 'content-type': 'application/octet-stream' })
      res.write(first)
      await gate.promise
      res.end(rest)
      return
    }
    if (req.url === '/missing.bin') {
      res.writeHead(404, { 'content-type': 'text/plain' })
      res.end('missing')
      return
    }
    if (req.url === '/slow.bin') {
      res.writeHead(200, { 'content-length': String(payload.length), 'content-type': 'application/octet-stream' })
      res.write(first)
      res.on('close', () => gate.resolve())
      return
    }
    res.writeHead(500)
    res.end()
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const base = `http://127.0.0.1:${server.address().port}`
  const tracker = createTracker()
  let workspaceLookups = 0
  const tool = buildDownloadTool(tracker, {
    async ensure(agent) {
      assert.equal(agent.id, 'session-1')
      workspaceLookups += 1
      return dir
    },
  })
  const exec = { agent: { id: 'session-1' }, signal: new AbortController().signal }
  try {
    assert.equal(tool.name, 'download_file')
    assert.deepEqual(tool.parameters.required, ['url'])

    const pending = tool.execute({ url: `${base}/file.bin`, destination: 'model.bin' }, exec)
    assert.equal(workspaceLookups, 1)
    const live = await waitFor(() => {
      const t = tracker.snapshot().tasks.find((x) => x.kind === 'download')
      return t && t.done > 0 ? t : null
    })
    assert.equal(live.title, 'model.bin')
    assert.equal(live.state, 'running')
    assert.equal(live.total, payload.length)
    assert.equal(live.done, first.length)
    assert.equal(live.percent, 25)
    assert.match(live.subtitle, /正在下载/)
    // While running: only the hidden partial file exists, never a truncated target.
    const during = await readdir(dir)
    assert.ok(!during.includes('model.bin'))
    assert.equal(during.filter((n) => n.endsWith('.dsh-download.part')).length, 1)

    gate.resolve()
    const result = await pending
    assert.equal(result.ok, true)
    assert.equal(result.bytes, payload.length)
    assert.equal(result.path, path.join(dir, 'model.bin'))
    assert.deepEqual(await readFile(result.path), payload)
    assert.deepEqual(await readdir(dir), ['model.bin'])
    const done = tracker.snapshot().tasks.find((x) => x.kind === 'download')
    assert.equal(done.state, 'completed')
    assert.equal(done.percent, 100)
    assert.equal(done.speedBps, null)
    assert.equal(tool.output.render({}, result)[0].text.includes('下载完成'), true)

    // A second task fails cleanly and leaves no partial file behind.
    await assert.rejects(
      tool.execute({ url: `${base}/missing.bin`, destination: 'missing.bin' }, exec),
      /HTTP 404/,
    )
    assert.match(tracker.snapshot().tasks.find((x) => x.title === 'missing.bin').subtitle, /HTTP 404/)
    assert.deepEqual(await readdir(dir), ['model.bin'])

    // Existing files are preserved by default.
    await writeFile(path.join(dir, 'keep.bin'), 'original')
    await assert.rejects(tool.execute({ url: `${base}/file.bin`, destination: 'keep.bin' }, exec), /目标文件已存在/)
    assert.equal(await readFile(path.join(dir, 'keep.bin'), 'utf8'), 'original')

    // Aborting a transfer reports cancellation and removes the partial file.
    const controller = new AbortController()
    gate.resolve() // fresh gate for the next run is not needed; /slow resolves it on close
    const slow = tool.execute({ url: `${base}/slow.bin`, destination: 'slow.bin' }, { agent: exec.agent, signal: controller.signal })
    await waitFor(() => tracker.snapshot().tasks.some((x) => x.title === 'slow.bin' && x.done > 0))
    controller.abort()
    await assert.rejects(slow, /下载已取消/)
    assert.equal(tracker.snapshot().tasks.find((x) => x.title === 'slow.bin').state, 'cancelled')
    assert.deepEqual((await readdir(dir)).sort(), ['keep.bin', 'model.bin'])
  } finally {
    gate.resolve()
    tracker.dispose()
    await new Promise((r) => server.close(r))
    await rm(dir, { recursive: true, force: true })
  }
})

test('download_file pauses, resumes and keeps control scoped to its conversation', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'dsh-download-progress-pause-'))
  const first = randomBytes(32 * 1024)
  const rest = randomBytes(96 * 1024)
  const payload = Buffer.concat([first, rest])
  const gate = deferred()
  const server = createServer((req, res) => {
    res.writeHead(200, { 'content-length': String(payload.length), 'content-type': 'application/octet-stream' })
    res.write(first)
    gate.promise.then(() => res.end(rest))
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const base = `http://127.0.0.1:${server.address().port}`
  const tracker = createTracker()
  const handler = createApiHandler(tracker)
  const tool = buildDownloadTool(tracker, { async ensure() { return dir } })
  const controlUrl = (sessionId, action) => `${API_PREFIX}/control?sessionId=${encodeURIComponent(sessionId)}&action=${action}`
  const pending = tool.execute(
    { url: `${base}/pausable.bin`, destination: 'resumable.bin' },
    { agent: { id: 'session-pause' }, signal: new AbortController().signal },
  )
  try {
    await waitFor(() => tracker.snapshot().tasks.some((t) => t.title === 'resumable.bin' && t.done === first.length))
    assert.equal((await request(handler, { method: 'GET', url: controlUrl('session-pause', 'pause') })).status, 405)
    assert.equal((await request(handler, { method: 'POST', url: controlUrl('session-pause', 'toggle') })).status, 400)
    const foreign = await request(handler, { method: 'POST', url: controlUrl('session-other', 'pause') })
    assert.equal(foreign.status, 200)
    assert.equal(JSON.parse(foreign.body).changed, 0)
    assert.equal(tracker.snapshot().tasks.find((t) => t.title === 'resumable.bin').paused, false)

    const pause = await request(handler, { method: 'POST', url: controlUrl('session-pause', 'pause') })
    assert.equal(pause.status, 200)
    assert.equal(JSON.parse(pause.body).changed, 1)
    const paused = tracker.snapshot().tasks.find((t) => t.title === 'resumable.bin')
    assert.equal(paused.state, 'running')
    assert.equal(paused.paused, true)
    assert.equal(paused.done, first.length)
    assert.equal(paused.speedBps, null)
    assert.equal(paused.etaSeconds, null)
    assert.match(paused.subtitle, /已暂停/)
    assert.equal((await request(handler, { method: 'POST', url: controlUrl('session-pause', 'pause') })).status, 200)
    assert.equal(JSON.parse((await request(handler, { method: 'POST', url: controlUrl('session-pause', 'pause') })).body).changed, 0)

    // The remaining bytes reach the socket while paused, but must not be
    // written or counted until resume; the destination stays untouched.
    gate.resolve()
    await new Promise((r) => setTimeout(r, 120))
    const stillPaused = tracker.snapshot().tasks.find((t) => t.title === 'resumable.bin')
    assert.equal(stillPaused.paused, true)
    assert.equal(stillPaused.done, first.length)
    assert.equal(stillPaused.percent, 25)
    const partials = await readdir(dir)
    assert.equal(partials.length, 1)
    assert.match(partials[0], /^\.resumable\.bin\.[0-9a-f]{8}\.dsh-download\.part$/)
    assert.equal((await request(handler, { method: 'POST', url: controlUrl('session-pause', 'resume') })).status, 200)
    assert.equal(JSON.parse((await request(handler, { method: 'POST', url: controlUrl('session-pause', 'resume') })).body).changed, 0)

    const result = await pending
    assert.equal(result.bytes, payload.length)
    assert.deepEqual(await readFile(result.path), payload)
    const done = tracker.snapshot().tasks.find((t) => t.title === 'resumable.bin')
    assert.equal(done.state, 'completed')
    assert.equal(done.percent, 100)
    assert.equal(done.paused, false)
    assert.deepEqual(await readdir(dir), ['resumable.bin'])
  } finally {
    gate.resolve()
    tracker.dispose()
    await new Promise((r) => server.close(r))
    await rm(dir, { recursive: true, force: true })
  }
})

test('observeJobs reads an owned session job with that owner without consuming it', async () => {
  const tracker = createTracker()
  let listener = null
  let unsubscribed = false
  const outputs = new Map()
  const jobs = {
    events: { subscribe(filter, fn) { listener = fn; return () => { unsubscribed = true } } },
    readAt(id, cursor, caller) {
      // Mirrors dsh-jobs-local's isolation fence for owned jobs.
      if (caller !== 'session-1') throw new Error('JOB_FOREIGN_SESSION')
      const all = outputs.get(id) ?? []
      return { chunks: all.slice(cursor), next: all.length }
    },
  }
  const stop = internals.observeJobs(jobs, tracker)
  listener({ type: 'registered', job: { id: 'j1', owner: 'session-1', kind: 'pwsh', label: "curl.exe -L 'https://example.test/app.zip' -o app.zip", status: 'running' } })
  outputs.set('j1', [{ text: ' 10  100k   10   10k    0     0   50k      0  0:00:01  0:00:01  0:00:01  10k' }])
  listener({ type: 'output', id: 'j1' })
  await waitFor(() => tracker.snapshot().tasks.some((t) => t.title === 'app.zip' && t.percent === 10))
  outputs.get('j1').push({ text: '\n' + ' 75  100k   75   75k    0     0   75k      0  0:00:02  0:00:01  0:00:01  100k' })
  listener({ type: 'output', id: 'j1' })
  await waitFor(() => tracker.snapshot().tasks.some((t) => t.title === 'app.zip' && t.percent === 75))
  listener({ type: 'settled', job: { id: 'j1', owner: 'session-1', kind: 'pwsh', label: 'curl', status: 'completed' } })
  await waitFor(() => tracker.snapshot().tasks.some((t) => t.title === 'app.zip' && t.state === 'completed'))
  stop()
  assert.equal(unsubscribed, true)
  tracker.dispose()
})

test('observeJobs adopts a CLI plugin install already running when the plugin loads', async () => {
  const tracker = createTracker()
  let listener = null
  const outputs = new Map()
  const label = "$ws = 'C:\\Users\\me\\.dsh\\profiles\\web\\pnpm-workspace.yaml'\n"
    + "$dsh = 'C:\\dsh\\bin\\dsh.cmd'\n"
    + "& $dsh plugin --profile web add 'github:Molunerfinn/PicGo#v3.1.0' 2>&1 | Out-String -Stream | Select-Object -Last 45"
  const live = { id: 'c1', owner: 'session-1', kind: 'pwsh', label, status: 'running' }
  const jobs = {
    events: { subscribe(filter, fn) { listener = fn; return () => {} } },
    list(caller) {
      return [
        live,
        { id: 'foreign', owner: 'session-2', kind: 'pwsh', label: 'curl https://example.test/nope.zip', status: 'running' },
        { id: 'done', owner: 'session-1', kind: 'pwsh', label: 'pnpm install', status: 'completed' },
        { id: 'plain', owner: 'session-1', kind: 'pwsh', label: 'Get-ChildItem', status: 'running' },
      ].filter(() => caller === 'session-1')
    },
    readAt(id, cursor, caller) {
      if (caller !== 'session-1') throw new Error('JOB_FOREIGN_SESSION')
      const all = outputs.get(id) ?? []
      return { chunks: all.slice(cursor), next: all.length }
    },
  }
  const agents = { list: () => [{ id: 'session-1' }] }
  // No `registered` event is delivered: the download started before the observer.
  const stop = internals.observeJobs(jobs, tracker, agents)
  let task = tracker.snapshot().tasks.find((t) => t.id === 'job:c1')
  assert.equal(task?.title, 'PicGo')
  assert.equal(task?.sessionId, 'session-1')
  assert.equal(task?.state, 'running')
  assert.equal(task?.percent, null, 'buffered wrapper output uses indeterminate progress while live')
  assert.equal(tracker.snapshot().tasks.length, 1, 'foreign, settled and unrelated jobs are ignored')

  outputs.set('c1', [{ text: 'Progress: resolved 20, reused 8, downloaded 6, added 2\n' }])
  listener({ type: 'output', id: 'c1' })
  await waitFor(() => tracker.snapshot().tasks.some((t) => t.id === 'job:c1' && /已解析 20 个包/.test(t.subtitle)))
  task = tracker.snapshot().tasks.find((t) => t.id === 'job:c1')
  assert.equal(task.state, 'running')

  // A late registered notification must not duplicate an adopted task.
  listener({ type: 'registered', job: live })
  assert.equal(tracker.snapshot().tasks.filter((t) => t.id === 'job:c1').length, 1)
  listener({ type: 'settled', job: { ...live, status: 'completed', exitCode: 0 } })
  await waitFor(() => tracker.snapshot().tasks.some((t) => t.id === 'job:c1' && t.state === 'completed'))
  stop()
  tracker.dispose()
})
