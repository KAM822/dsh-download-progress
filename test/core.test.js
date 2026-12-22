import test from 'node:test'
import assert from 'node:assert/strict'
import {
  createTracker, parseSize, parseEta, parseCurlLine, parseWgetLine, parseAria2Line,
  parseGitLine, parseProgressText, parsePnpmLine, detectDownloadCommand, commandTitle,
  downloadTitleFromUrl, cleanText,
} from '../lib/core.js'

function clock() {
  let value = 1_000_000
  return { now: () => value, advance: (ms) => { value += ms } }
}

function trackerAt(c) {
  return createTracker({ now: c.now, timers: 'external' })
}

function only(tracker) {
  const { tasks } = tracker.snapshot()
  assert.equal(tasks.length, 1)
  return tasks[0]
}

test('size, ETA, and text helpers handle real progress units', () => {
  assert.equal(parseSize('1k'), 1024)
  assert.equal(parseSize('12.40M'), 12.4 * 1024 ** 2)
  assert.equal(parseSize('1.5MiB'), 1.5 * 1024 ** 2)
  assert.equal(parseSize('1.2GB'), 1.2 * 1024 ** 3)
  assert.equal(parseSize('1.2GiB'), 1.2 * 1024 ** 3)
  assert.equal(parseEta('0:02:03'), 123)
  assert.equal(parseEta('--:--:--'), null)
  assert.equal(parseEta('1m 2s'), 62)
  assert.equal(cleanText('\u001b[32mhello\u001b[0m\n world', 100), 'hello world')
  assert.equal(cleanText('a'.repeat(50), 10).length, 10)
  assert.equal(downloadTitleFromUrl('https://example.com/a/model.bin?token=1', 'C:\\tmp\\renamed.bin'), 'renamed.bin')
  assert.equal(downloadTitleFromUrl('https://example.com/a/model.bin?token=1'), 'model.bin')
})

test('curl, wget, aria2 and git progress parsers', () => {
  const curl = parseCurlLine(' 42  1000k   42  420k    0     0   210k      0  0:00:04  0:00:02  0:00:02  220k')
  assert.equal(curl.percent, 42)
  assert.equal(curl.total, 1000 * 1024)
  assert.equal(curl.done, 420 * 1024)
  assert.equal(curl.etaSeconds, 2)
  assert.ok(Math.abs(curl.speedBps - 220 * 1024) < 0.01)
  assert.equal(parseCurlLine('% Total % Received % Xferd Average Speed Time Time Time Current'), null)

  const wget = parseWgetLine('model.bin  37%[=====>             ]  12.40M  3.10MB/s    eta 8s')
  assert.equal(wget.percent, 37)
  assert.equal(wget.text, 'wget · 37%')
  assert.ok(Math.abs(wget.done - parseSize('12.40M')) < 0.01)
  assert.ok(wget.speedBps > 3_000_000)
  assert.equal(wget.etaSeconds, 8)

  const aria = parseAria2Line('[#1 SIZE:1.2MiB/10MiB(12%) CN:1 DL:1.2MiB ETA:6s]')
  assert.equal(aria.percent, 12)
  assert.equal(aria.total, 10 * 1024 ** 2)
  assert.equal(aria.etaSeconds, 6)
  assert.ok(aria.speedBps > 1_000_000)

  const git = parseGitLine('Receiving objects:  42% (420/1000), 1.23 MiB | 2.00 MiB/s')
  assert.equal(git.percent, 42)
  assert.equal(git.text, 'git · receiving objects 42%')
  assert.ok(git.speedBps > 2_000_000)
  assert.equal(parseGitLine('Cloning into \'repo\'...'), null)
})

test('chunk parser takes the latest progress, including carriage-return updates', () => {
  const chunk = [
    '  % Total    % Received % Xferd  Average Speed   Time    Time     Time  Current',
    ' 12  100k   12   12k    0     0   100k      0  0:00:01  0:00:00  0:00:01  100k',
    ' 40  100k   40   40k    0     0   100k      0  0:00:01  0:00:00  0:00:01  100k',
    '\r100  100k  100  100k    0     0   100k      0  0:00:01  0:00:01 --:--:--  100k',
  ].join('\n')
  const parsed = parseProgressText(chunk)
  assert.equal(parsed.percent, 100)
  assert.equal(parsed.done, 100 * 1024)
  assert.equal(parsed.total, 100 * 1024)
  assert.equal(parseProgressText('hello world, nothing to measure'), null)
  assert.equal(parseProgressText('Downloading: 17.5%').percent, 17.5)
})

test('pnpm package count and lifecycle lines', () => {
  assert.deepEqual(parsePnpmLine('Packages: +12'), { expected: 12 })
  assert.deepEqual(parsePnpmLine('Progress: resolved 12, reused 8, downloaded 4, added 3'), { resolved: 12, reused: 8, downloaded: 4, added: 3 })
  assert.equal(parsePnpmLine('.../esbuild postinstall$ node install.js').script, 'node install.js')
  assert.deepEqual(parsePnpmLine('Downloading @scope/pkg@1.2.3: 4.50 MB'), { downloading: '@scope/pkg@1.2.3', downloadingBytes: parseSize('4.50MB') })
})

test('download command detection avoids unrelated commands', () => {
  for (const s of [
    'curl -L https://example.com/file.zip -o file.zip',
    'wget https://example.com/file.zip',
    'git clone https://github.com/example/repo.git',
    'pnpm add some-plugin',
    'npm install',
    'python -m pip install requests',
    'Invoke-WebRequest https://example.com/a -OutFile a',
    "Start-BitsTransfer -Source 'https://example.com/a' -Destination 'a'",
    'docker pull nginx:latest',
    'hf download org/model',
    "$dsh plugin --profile web add 'github:Molunerfinn/PicGo#v3.1.0'",
    "& 'C:\\tools\\dsh.cmd' plugin install @scope/plugin",
  ]) assert.equal(detectDownloadCommand(s) !== null, true, s)
  for (const s of ['Get-ChildItem', 'npm run build', 'Start-Process notepad.exe', 'echo curl', 'git status', 'node app.js', 'dsh plugin list', 'dsh plugin remove old-plugin']) {
    assert.equal(detectDownloadCommand(s), null, s)
  }
  assert.equal(commandTitle('curl -L https://example.com/files/model.bin -o out/model.bin'), 'model.bin')
  assert.equal(commandTitle('git clone https://github.com/a/b.git'), 'b')
  assert.equal(commandTitle('pnpm add @scope/plugin@1.2.3'), '@scope/plugin')
  assert.equal(commandTitle('pnpm install'), '安装 Node 依赖')
  const wrapper = "$ws = 'C:\\Users\\me\\.dsh\\profiles\\web\\pnpm-workspace.yaml'\n$dsh = 'D:\\dsh\\bin\\dsh.cmd'\n& $dsh plugin --profile web add 'github:Molunerfinn/PicGo#v3.1.0' 2>&1 | Select-Object -Last 45"
  assert.equal(detectDownloadCommand(wrapper)?.tool, 'npm')
  assert.equal(commandTitle(wrapper), 'PicGo')
})

test('plugin installation: fallback task, binding, package counts, applying, completion and retirement', () => {
  const c = clock()
  const tracker = trackerAt(c)
  tracker.pluginOperation({ id: 'op1', phase: 'started', reason: 'install', target: '/tmp/hello-plugin.tgz' })
  let t = only(tracker)
  assert.equal(t.title, '安装 hello-plugin')
  assert.equal(t.state, 'running')
  assert.equal(t.percent, null)
  const startedRevision = tracker.revision

  tracker.pluginInstallState({ requestId: 'req1', phase: 'installing', attempt: { registry: 'https://registry.npmjs.org', index: 1, total: 2 } })
  assert.equal(tracker.snapshot().tasks.length, 1, 'install-state binds to the existing fallback task')
  t = only(tracker)
  assert.match(t.subtitle, /npm 官方源/)
  assert.match(t.subtitle, /线路 1\/2/)
  assert.equal(tracker.revision, startedRevision + 1)

  tracker.pluginLog({
    requestId: 'req1', argv: ['pnpm', 'add', '--registry', 'https://registry.npmjs.org', '@scope/hello@1.0.0'],
    text: 'Packages: +4\n++++++++++++\nProgress: resolved 4, reused 1, downloaded 3, added 1\n',
  })
  t = only(tracker)
  assert.equal(t.title, '安装 @scope/hello')
  assert.equal(t.unit, 'packages')
  assert.equal(t.done, 1)
  assert.equal(t.total, 4)
  assert.equal(t.percent, 25)
  assert.match(t.subtitle, /依赖处理中/)
  assert.equal(tracker.snapshot().tasks.length, 1, 'repeated install-state/log events never duplicate a task')

  tracker.pluginLog({ requestId: 'req1', argv: ['pnpm', 'add', '@scope/hello@1.0.0'], text: 'Progress: resolved 4, reused 1, downloaded 3, added 4, done\n' })
  t = only(tracker)
  assert.equal(t.done, 4)
  assert.equal(t.percent, 96, 'leaves room for the applying phase')
  tracker.pluginInstallState({ requestId: 'req1', phase: 'applying' })
  t = only(tracker)
  assert.equal(t.percent, 97)
  assert.match(t.subtitle, /正在安装并启用/)
  tracker.pluginLog({ requestId: 'req1', argv: ['pnpm', 'add', '@scope/hello@1.0.0'], text: 'Progress: resolved 4, reused 1, downloaded 3, added 4, done\n' })
  assert.equal(only(tracker).percent, 97, 'late installer logs cannot move the bar backwards')

  tracker.pluginOperation({ id: 'op1', phase: 'settled', reason: 'install', application: 'applied' })
  t = only(tracker)
  assert.equal(t.state, 'completed')
  assert.equal(t.percent, 100)
  assert.match(t.subtitle, /已启用/)
  c.advance(8_100)
  assert.equal(tracker.snapshot().tasks.length, 0)
})

test('plugin install failure is visible even without install-state or logs', () => {
  const c = clock()
  const tracker = trackerAt(c)
  tracker.pluginOperation({ id: 'op-fail', phase: 'started', reason: 'install', target: 'https://example.invalid/missing.tgz' })
  tracker.pluginOperation({ id: 'op-fail', phase: 'settled', reason: 'install', application: 'failed', errorCode: 'already-installed' })
  let t = only(tracker)
  assert.equal(t.state, 'failed')
  assert.equal(t.subtitle, '该插件已经安装')
  assert.equal(t.percent, null)
  c.advance(18_100)
  assert.equal(tracker.snapshot().tasks.length, 0)

  tracker.pluginInstallState({ requestId: 'req-cancel', phase: 'installing' })
  tracker.pluginInstallState({ requestId: 'req-cancel', phase: 'cancelling' })
  assert.match(only(tracker).subtitle, /取消安装/)
  tracker.pluginOperation({ id: 'op-c', phase: 'settled', reason: 'install', application: 'cancelled' })
  assert.equal(only(tracker).state, 'cancelled')
})

test('plugin update success and failed update with automatic rollback', () => {
  const c = clock()
  const tracker = trackerAt(c)
  tracker.pluginUpdateState({ requestId: 'u1', step: 'checking' })
  let t = only(tracker)
  assert.equal(t.title, '更新插件')
  tracker.pluginUpdateState({ requestId: 'u1', step: 'removing' })
  assert.match(only(tracker).subtitle, /移除旧版本/)
  tracker.pluginUpdateState({ requestId: 'u1', step: 'installing' })
  tracker.pluginLog({ requestId: 'u1', argv: ['pnpm', 'add', '--save-exact', 'hello-plugin@2.0.0'], text: 'Packages: +2\nProgress: resolved 2, reused 0, downloaded 2, added 1\n' })
  t = only(tracker)
  assert.equal(t.title, '更新 hello-plugin')
  assert.equal(t.percent, 50)
  tracker.pluginInstallState({ requestId: 'u1', phase: 'applying' })
  tracker.pluginOperation({ id: 'u1-install', phase: 'settled', reason: 'install', application: 'applied' })
  t = only(tracker)
  assert.equal(t.state, 'completed')
  assert.match(t.subtitle, /新版本已启用/)
  c.advance(8_100)
  assert.equal(tracker.snapshot().tasks.length, 0)

  // Failure path: the manager removes the new version and reinstalls the old.
  tracker.pluginUpdateState({ requestId: 'u2', step: 'removing' })
  tracker.pluginUpdateState({ requestId: 'u2', step: 'installing' })
  tracker.pluginOperation({ id: 'u2-install', phase: 'settled', reason: 'install', application: 'failed', errorCode: 'boom' })
  t = only(tracker)
  assert.equal(t.state, 'running')
  assert.match(t.subtitle, /恢复旧版本/)
  tracker.pluginUpdateState({ requestId: 'u2', step: 'restoring' })
  assert.match(only(tracker).subtitle, /恢复更新前的版本/)
  tracker.pluginOperation({ id: 'u2-restore', phase: 'started', reason: 'install', target: 'hello-plugin-1.0.0.tgz' })
  assert.equal(tracker.snapshot().tasks.length, 1, 'restore operation must not spawn a second card')
  tracker.pluginOperation({ id: 'u2-restore', phase: 'settled', reason: 'install', application: 'applied' })
  t = only(tracker)
  assert.equal(t.state, 'failed')
  assert.match(t.subtitle, /旧版本已自动恢复/)

  // Update that fails during removal (no install op to wait for).
  tracker.pluginUpdateState({ requestId: 'u3', step: 'removing' })
  tracker.pluginOperation({ id: 'u3-remove', phase: 'settled', reason: 'remove', application: 'failed', errorCode: 'locked' })
  assert.equal(tracker.snapshot().tasks.find((x) => x.id === 'plugin:u3').state, 'failed')
})

test('terminal curl job: detection, live output, completion and auto retirement', () => {
  const c = clock()
  const tracker = trackerAt(c)
  assert.equal(tracker.jobRegistered({ id: 'j0', kind: 'pwsh', label: 'Get-ChildItem', status: 'running' }), false)
  assert.equal(tracker.jobRegistered({ id: 'j1', kind: 'pwsh', label: "curl.exe -L 'https://example.com/files/model.bin' -o model.bin", status: 'running' }), true)
  let t = only(tracker)
  assert.equal(t.kind, 'terminal')
  assert.equal(t.title, 'model.bin')
  assert.equal(t.state, 'running')
  assert.equal(t.percent, null)
  tracker.jobOutput('j1', ' 25  100k   25   25k    0     0  100.0k      0  0:00:01  0:00:00  0:00:01  100k\r\n')
  t = only(tracker)
  assert.equal(t.percent, 25)
  assert.equal(t.total, 100 * 1024)
  assert.ok(t.speedBps > 0)
  tracker.jobOutput('j1', '100  100k  100  100k    0     0  100.0k      0  0:00:01  0:00:01 --:--:--  100k\r\n')
  t = only(tracker)
  assert.equal(t.percent, 100)
  assert.equal(t.state, 'running')
  tracker.jobSettled({ id: 'j1', kind: 'pwsh', status: 'completed', exitCode: 0 })
  t = only(tracker)
  assert.equal(t.state, 'completed')
  assert.equal(t.percent, 100)
  c.advance(8_100)
  assert.equal(tracker.snapshot().tasks.length, 0)
})

test('terminal package job tracks counts; failures and kills have distinct states', () => {
  const c = clock()
  const tracker = trackerAt(c)
  assert.equal(tracker.jobRegistered({ id: 'p1', kind: 'pwsh', label: 'pnpm install', status: 'running' }), true)
  tracker.jobOutput('p1', 'Packages: +8\nProgress: resolved 8, reused 2, downloaded 6, added 2\n')
  let t = only(tracker)
  assert.equal(t.unit, 'packages')
  assert.equal(t.done, 2)
  assert.equal(t.total, 8)
  assert.equal(t.percent, 25)
  tracker.jobOutput('p1', 'npm http fetch GET 200 https://registry.example/a.tgz 4ms\nnpm http fetch GET 200 https://registry.example/b.tgz 6ms\n')
  t = only(tracker)
  assert.equal(t.percent, 25, 'fetch count lines do not overwrite the package-count progress')
  assert.match(t.subtitle, /已解析 8 个包/)
  tracker.jobSettled({ id: 'p1', kind: 'pwsh', status: 'completed', exitCode: 0 })
  assert.equal(only(tracker).state, 'completed')

  tracker.jobRegistered({ id: 'g1', kind: 'bash', label: 'git clone https://example.com/org/repo.git', status: 'running' })
  tracker.jobOutput('g1', 'Receiving objects:  42% (420/1000), 1.23 MiB | 2.00 MiB/s\rReceiving objects:  64% (640/1000), 2.00 MiB | 2.10 MiB/s\n')
  const git = tracker.snapshot().tasks.find((x) => x.title === 'repo')
  assert.equal(git.percent, 64)
  tracker.jobSettled({ id: 'g1', kind: 'bash', status: 'failed', exitCode: 128 })
  const failed = tracker.snapshot().tasks.find((x) => x.title === 'repo')
  assert.equal(failed.state, 'failed')
  assert.match(failed.subtitle, /退出码 128/)

  tracker.jobRegistered({ id: 'k1', kind: 'pwsh', label: 'wget https://example.com/silent.zip', status: 'running' })
  tracker.jobOutput('k1', 'no progress output at all')
  const silent = tracker.snapshot().tasks.find((x) => x.title === 'silent.zip')
  assert.equal(silent.percent, null)
  assert.equal(silent.state, 'running')
  tracker.jobSettled({ id: 'k1', kind: 'pwsh', status: 'killed' })
  assert.equal(tracker.snapshot().tasks.find((x) => x.title === 'silent.zip').state, 'cancelled')

  tracker.jobRegistered({ id: 'rm1', kind: 'pwsh', label: 'npm install', status: 'running' })
  tracker.jobRemoved({ id: 'rm1' })
  assert.ok(tracker.snapshot().tasks.some((x) => x.title === '安装 Node 依赖' && x.state === 'cancelled'))
})

test('dedicated download task exposes exact bytes, ETA, terminal states and TTL', () => {
  const c = clock()
  const tracker = trackerAt(c)
  tracker.downloadStart({ id: 'd1', url: 'https://example.com/model.bin', destination: '/tmp/model.bin' })
  let t = only(tracker)
  assert.equal(t.kind, 'download')
  assert.equal(t.title, 'model.bin')
  assert.equal(t.percent, null)
  tracker.downloadHeaders('d1', { total: 1000 })
  tracker.downloadUpdate('d1', { done: 250, total: 1000, speedBps: 125, etaSeconds: 6 })
  t = only(tracker)
  assert.equal(t.percent, 25)
  assert.equal(t.done, 250)
  assert.equal(t.total, 1000)
  assert.equal(t.speedBps, 125)
  assert.equal(t.etaSeconds, 6)
  tracker.downloadUpdate('d1', { done: 1000, total: 1000, speedBps: 0, etaSeconds: 0 })
  assert.equal(only(tracker).percent, 100)
  tracker.downloadFinish('d1', 'completed')
  t = only(tracker)
  assert.equal(t.state, 'completed')
  assert.equal(t.percent, 100)
  assert.equal(t.speedBps, null)
  c.advance(8_100)
  assert.equal(tracker.snapshot().tasks.length, 0)

  tracker.downloadStart({ id: 'd2', url: 'https://example.com/unknown', destination: '/tmp/unknown' })
  tracker.downloadUpdate('d2', { done: 2048, speedBps: 512 })
  t = only(tracker)
  assert.equal(t.percent, null, 'unknown length stays indeterminate even when bytes arrive')
  assert.equal(t.done, 2048)
  tracker.downloadFinish('d2', 'failed', '下载失败 · 网络中断')
  t = only(tracker)
  assert.equal(t.state, 'failed')
  assert.equal(t.subtitle, '下载失败 · 网络中断')

  tracker.downloadStart({ id: 'd3', url: 'https://example.com/x', destination: '/tmp/x' })
  tracker.downloadFinish('d3', 'cancelled')
  assert.equal(tracker.snapshot().tasks.find((x) => x.id === 'download:d3').state, 'cancelled')
  c.advance(5_100)
  const left = tracker.snapshot().tasks
  assert.equal(left.length, 1, 'only the failed task remains after the cancelled TTL')
  assert.equal(left[0].state, 'failed')
  tracker.dispose()
  assert.equal(tracker.snapshot().tasks.length, 0)
})

test('task list is capped without dropping live tasks', () => {
  const c = clock()
  const tracker = trackerAt(c)
  for (let i = 0; i < 30; i += 1) {
    tracker.downloadStart({ id: `done-${i}`, url: `https://example.com/${i}`, destination: `/tmp/${i}.bin` })
    tracker.downloadFinish(`done-${i}`, 'completed')
  }
  tracker.downloadStart({ id: 'live', url: 'https://example.com/live', destination: '/tmp/live.bin' })
  const tasks = tracker.snapshot().tasks
  assert.ok(tasks.length <= 24)
  assert.ok(tasks.some((x) => x.id === 'download:live' && x.state === 'running'))
})
