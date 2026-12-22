// dsh-download-progress — browser half.
// A quiet, per-conversation ambient indicator: a progress line hugs the active
// composer card, and a small circular pause/resume control sits at its lower
// right. Only tasks owned by that conversation are represented here.

(function (root) {
  if (!root || !root.__ModuleLoader__ || typeof root.__ModuleLoader__.load !== 'function') return

  root.__ModuleLoader__.load({
    id: 'dsh-download-progress',
    factory: function (require) {
      var module = { exports: {} }
      var exports = module.exports
      var React = null
      var ReactDOM = null
      try { React = require('react') } catch (e) { React = null }
      try { ReactDOM = require('react-dom') } catch (e) { ReactDOM = null }
      if (!React) return module.exports

      var h = React.createElement
      var useState = React.useState
      var useEffect = React.useEffect
      var useRef = React.useRef
      var useLayoutEffect = React.useLayoutEffect || React.useEffect

      var API_BASE = '/download-progress/api'
      var SNAPSHOT_URL = API_BASE + '/snapshot'
      var STYLE_ID = 'dsh-download-progress-ambient-styles'
      var OLD_STYLE_ID = 'dsh-download-progress-styles'
      var POLL_MS = 200
      var CLOSE_MS = 950
      var CONTROL_SIZE = 46

      var CSS = [
        '.dsh-dlp-anchor{display:none}',
        '.dsh-dlp-ring{position:fixed;z-index:80;overflow:visible;pointer-events:none;color:var(--dsw-alias-state-business-primary,#4176e6);transition:opacity .18s ease}',
        '.dsh-dlp-ring-track{fill:none;stroke:currentColor;stroke-width:2;vector-effect:non-scaling-stroke;opacity:.13}',
        '.dsh-dlp-ring-progress{fill:none;stroke:currentColor;stroke-width:2;stroke-linecap:round;vector-effect:non-scaling-stroke;opacity:.96;transition:stroke-dashoffset .3s cubic-bezier(.22,1,.36,1),opacity .2s ease}',
        '.dsh-dlp-ring[data-paused="true"] .dsh-dlp-ring-progress{opacity:.4}',
        '.dsh-dlp-ring-progress.is-indeterminate{stroke-dasharray:17 83;stroke-dashoffset:0;animation:dsh-dlp-travel 1.55s linear infinite;transition:opacity .2s ease}',
        '.dsh-dlp-ring[data-paused="true"] .dsh-dlp-ring-progress.is-indeterminate{animation-play-state:paused}',
        '.dsh-dlp-ring.is-closing{animation:dsh-dlp-retire ' + CLOSE_MS + 'ms ease-out both}',
        '.dsh-dlp-ring.is-closing .dsh-dlp-ring-progress{opacity:1}',
        '.dsh-dlp-control{position:fixed;z-index:81;box-sizing:border-box;width:' + CONTROL_SIZE + 'px;height:' + CONTROL_SIZE + 'px;margin:0;padding:0;border:0;border-radius:50%;display:inline-flex;align-items:center;justify-content:center;cursor:pointer;color:var(--dsw-alias-label-primary-inverted,#fff);background:var(--dsw-alias-state-business-primary,#4176e6);box-shadow:0 3px 10px color-mix(in srgb,var(--dsw-alias-state-business-primary,#4176e6) 24%,transparent);font:inherit;line-height:0;-webkit-appearance:none;appearance:none;transition:transform .16s ease,filter .16s ease,box-shadow .16s ease,opacity .16s ease}',
        '.dsh-dlp-control:hover{filter:brightness(1.07);transform:translateY(-1px);box-shadow:0 5px 14px color-mix(in srgb,var(--dsw-alias-state-business-primary,#4176e6) 30%,transparent)}',
        '.dsh-dlp-control:active{transform:translateY(0) scale(.96)}',
        '.dsh-dlp-control:focus-visible{outline:2px solid var(--dsw-alias-state-business-primary,#4176e6);outline-offset:3px}',
        '.dsh-dlp-control[data-static="true"]{cursor:default}',
        '.dsh-dlp-control[data-static="true"]:hover{filter:none;transform:none;box-shadow:0 3px 10px color-mix(in srgb,var(--dsw-alias-state-business-primary,#4176e6) 24%,transparent)}',
        '.dsh-dlp-control[disabled]{opacity:.72;cursor:progress}',
        '.dsh-dlp-control svg{display:block;width:22px;height:22px;pointer-events:none}',
        '@keyframes dsh-dlp-travel{from{stroke-dashoffset:0}to{stroke-dashoffset:-100}}',
        '@keyframes dsh-dlp-retire{0%,68%{opacity:1}100%{opacity:0}}',
        '@media (prefers-reduced-motion:reduce){.dsh-dlp-ring,.dsh-dlp-ring-progress,.dsh-dlp-control{animation:none!important;transition:none!important}.dsh-dlp-ring-progress.is-indeterminate{stroke-dasharray:22 78;stroke-dashoffset:56}}',
      ].join('\n')

      function ensureStyles() {
        if (typeof document === 'undefined') return
        var old = document.getElementById(OLD_STYLE_ID)
        if (old && old.parentNode) old.parentNode.removeChild(old)
        if (document.getElementById(STYLE_ID)) return
        var style = document.createElement('style')
        style.id = STYLE_ID
        style.textContent = CSS
        ;(document.head || document.documentElement).appendChild(style)
      }

      function numericPercent(task) {
        if (task.state === 'completed') return 100
        if (task.percent == null || !isFinite(task.percent)) return null
        return Math.max(0, Math.min(100, Number(task.percent)))
      }

      function aggregate(tasks) {
        var sum = 0
        var known = 0
        var pausable = false
        var anyRunningPausable = false
        var allPaused = true
        for (var i = 0; i < tasks.length; i += 1) {
          var task = tasks[i]
          var pct = numericPercent(task)
          if (pct != null) { sum += pct; known += 1 }
          if (!task.paused) allPaused = false
          if (task.pausable) {
            pausable = true
            if (!task.paused) anyRunningPausable = true
          }
        }
        var indeterminate = known === 0
        var progress = indeterminate ? 0 : Math.max(0, Math.min(100, sum / known))
        return {
          progress: progress,
          indeterminate: indeterminate,
          paused: tasks.length > 0 && allPaused,
          pausable: pausable,
          // Double bars mean "running" (and pause it on click), the triangle
          // means "paused" (and resumes on click). A plain terminal job is
          // shown as a neutral status only: its process cannot be paused.
          action: pausable ? (anyRunningPausable ? 'pause' : 'resume') : 'status',
        }
      }

      function clamp(value, min, max) {
        return Math.max(min, Math.min(max, value))
      }

      function measureInto(node, setGeometry) {
        var rect = node.getBoundingClientRect()
        if (rect.width < 1 || rect.height < 1) { setGeometry(null); return }
        var radius = 0
        try { radius = parseFloat(window.getComputedStyle(node).borderTopLeftRadius) || 0 } catch (e) { radius = 0 }
        radius = clamp(radius, 0, Math.min(rect.width, rect.height) / 2)
        var viewportW = window.innerWidth || document.documentElement.clientWidth || rect.right
        var viewportH = window.innerHeight || document.documentElement.clientHeight || rect.bottom
        var controlLeft = clamp(rect.right + 10, 8, Math.max(8, viewportW - CONTROL_SIZE - 8))
        var controlTop = clamp(rect.bottom - CONTROL_SIZE - 4, 8, Math.max(8, viewportH - CONTROL_SIZE - 8))
        var next = {
          left: rect.left, top: rect.top, width: rect.width, height: rect.height, radius: radius,
          controlLeft: controlLeft, controlTop: controlTop,
          viewportW: viewportW, viewportH: viewportH,
        }
        setGeometry(function (prev) {
          if (!prev) return next
          for (var key in next) {
            if (typeof next[key] === 'number' && Math.abs(prev[key] - next[key]) > 0.04) return next
          }
          return prev
        })
      }

      function locateComposerCard(anchor) {
        if (!anchor) return null
        var dock = anchor.closest ? anchor.closest('[data-composer-dock]') : null
        if (!dock) return null
        var node = dock.previousElementSibling
        while (node) {
          if (node.matches && node.matches('[data-composer-card]')) return node
          node = node.previousElementSibling
        }
        return null
      }

      function useConversationSnapshot() {
        var snapshotState = useState({ tasks: [], revision: 0, loaded: false })
        var snap = snapshotState[0]
        var setSnap = snapshotState[1]
        var offlineState = useState(false)
        var offline = offlineState[0]
        var setOffline = offlineState[1]

        useEffect(function () {
          var alive = true
          var timer = null
          var controller = null
          var failures = 0

          function schedule() {
            if (!alive) return
            if (timer) clearTimeout(timer)
            timer = setTimeout(poll, POLL_MS)
          }

          function poll() {
            if (!alive) return
            if (typeof document !== 'undefined' && document.hidden) { schedule(); return }
            try { if (controller) controller.abort() } catch (e) {}
            controller = typeof AbortController !== 'undefined' ? new AbortController() : null
            fetch(SNAPSHOT_URL, {
              method: 'GET', cache: 'no-store', credentials: 'same-origin',
              headers: { accept: 'application/json' }, signal: controller ? controller.signal : undefined,
            }).then(function (res) {
              if (!res.ok) throw new Error('HTTP ' + res.status)
              return res.json()
            }).then(function (data) {
              if (!alive || !data || data.ok !== true || !Array.isArray(data.tasks)) return
              failures = 0
              setOffline(false)
              setSnap(function (prev) {
                if (prev.loaded && prev.revision === data.revision && prev.tasks.length === data.tasks.length) return prev
                return { tasks: data.tasks, revision: data.revision, now: data.now, loaded: true }
              })
            }).catch(function () {
              failures += 1
              if (alive && failures >= 4) setOffline(true)
            }).then(schedule)
          }

          function onVisible() {
            if (typeof document !== 'undefined' && !document.hidden) {
              if (timer) clearTimeout(timer)
              poll()
            }
          }

          ensureStyles()
          poll()
          if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisible)
          return function () {
            alive = false
            if (timer) clearTimeout(timer)
            try { if (controller) controller.abort() } catch (e) {}
            if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisible)
          }
        }, [])

        return { snap: snap, offline: offline }
      }

      function DownloadDock(props) {
        var sessionId = typeof props.sessionId === 'string' ? props.sessionId : ''
        var anchorRef = useRef(null)
        var closeTimerRef = useRef(null)
        var hadActiveRef = useRef(false)
        var state = useConversationSnapshot()
        var snap = state.snap
        var offline = state.offline
        var geometryState = useState(null)
        var geometry = geometryState[0]
        var setGeometry = geometryState[1]
        var closingState = useState(false)
        var closing = closingState[0]
        var setClosing = closingState[1]
        var busyState = useState(false)
        var busy = busyState[0]
        var setBusy = busyState[1]

        var allTasks = snap.tasks || []
        var activeTasks = []
        for (var i = 0; i < allTasks.length; i += 1) {
          var task = allTasks[i]
          if (sessionId && task.state === 'running' && task.sessionId === sessionId) activeTasks.push(task)
        }
        var activeCount = activeTasks.length
        var visible = activeCount > 0 || closing

        // When the last transfer of this conversation completes, keep the
        // fully closed loop for a beat so the 100% state is actually visible.
        // A failure/cancellation does not produce that closing stroke.
        useLayoutEffect(function () {
          if (activeCount > 0) {
            hadActiveRef.current = true
            if (closeTimerRef.current) {
              clearTimeout(closeTimerRef.current)
              closeTimerRef.current = null
            }
            if (closing) setClosing(false)
            return
          }
          if (!hadActiveRef.current) return
          hadActiveRef.current = false
          var completedRecently = false
          for (var j = 0; j < allTasks.length; j += 1) {
            var t = allTasks[j]
            if (t.sessionId === sessionId && t.state === 'completed' && t.finishedAt != null && snap.now != null && snap.now - t.finishedAt < 1600) {
              completedRecently = true
              break
            }
          }
          if (!completedRecently) return
          setClosing(true)
          closeTimerRef.current = setTimeout(function () {
            closeTimerRef.current = null
            setClosing(false)
          }, CLOSE_MS)
        }, [activeCount, snap, sessionId])

        useEffect(function () {
          return function () {
            if (closeTimerRef.current) {
              clearTimeout(closeTimerRef.current)
              closeTimerRef.current = null
            }
          }
        }, [])

        // Follow the composer card's border through resizes, typing (composer
        // growth), scrolling and responsive layout changes.
        useLayoutEffect(function () {
          if (!visible || !anchorRef.current) { setGeometry(null); return }
          var anchor = anchorRef.current
          var card = locateComposerCard(anchor)
          if (!card) { setGeometry(null); return }
          function measure() {
            var current = locateComposerCard(anchor) || card
            if (!current.isConnected) { setGeometry(null); return }
            measureInto(current, setGeometry)
          }
          measure()
          var observer = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(measure) : null
          if (observer) observer.observe(card)
          window.addEventListener('resize', measure)
          window.addEventListener('scroll', measure, true)
          return function () {
            if (observer) observer.disconnect()
            window.removeEventListener('resize', measure)
            window.removeEventListener('scroll', measure, true)
          }
        }, [visible, sessionId])

        if (!visible || !geometry || !ReactDOM || typeof ReactDOM.createPortal !== 'function' || typeof document === 'undefined') {
          return h('span', { ref: anchorRef, className: 'dsh-dlp-anchor', 'aria-hidden': 'true' })
        }

        var agg = activeCount > 0 ? aggregate(activeTasks) : {
          progress: 100, indeterminate: false, paused: false, pausable: false, action: 'pause',
        }
        var displayPct = agg.indeterminate ? '…' : Math.round(agg.progress) + '%'
        var inset = 1
        var rectW = Math.max(0, geometry.width - inset * 2)
        var rectH = Math.max(0, geometry.height - inset * 2)
        var rectRadius = Math.max(0, geometry.radius - inset)
        var offset = Math.max(0, Math.min(100, 100 - agg.progress))
        var progressClass = 'dsh-dlp-ring-progress' + (agg.indeterminate ? ' is-indeterminate' : '')
        var ringProps = {
          className: 'dsh-dlp-ring' + (closing ? ' is-closing' : ''),
          'data-paused': agg.paused ? 'true' : 'false',
          'data-closing': closing ? 'true' : 'false',
          style: {
            left: geometry.left + 'px', top: geometry.top + 'px',
            width: geometry.width + 'px', height: geometry.height + 'px',
          },
        }
        var svgProps = {
          width: geometry.width, height: geometry.height, viewBox: '0 0 ' + geometry.width + ' ' + geometry.height,
          fill: 'none', 'aria-hidden': 'true', focusable: 'false',
        }
        var ring = h('div', ringProps,
          h('svg', svgProps,
            h('rect', { className: 'dsh-dlp-ring-track', x: inset, y: inset, width: rectW, height: rectH, rx: rectRadius, ry: rectRadius }),
            h('rect', {
              className: progressClass, x: inset, y: inset, width: rectW, height: rectH, rx: rectRadius, ry: rectRadius,
              pathLength: 100, strokeDasharray: 100, strokeDashoffset: closing ? 0 : offset,
            })))

        var circle = null
        if (activeCount > 0) {
          var icon
          if (agg.action === 'pause') {
            icon = h('svg', { viewBox: '0 0 24 24', 'aria-hidden': 'true', focusable: 'false' },
              h('rect', { x: 7, y: 6, width: 3.4, height: 12, rx: 1.05, fill: 'currentColor' }),
              h('rect', { x: 13.6, y: 6, width: 3.4, height: 12, rx: 1.05, fill: 'currentColor' }))
          } else if (agg.action === 'resume') {
            icon = h('svg', { viewBox: '0 0 24 24', 'aria-hidden': 'true', focusable: 'false' },
              h('path', { d: 'M8.2 5.9v12.2a.9.9 0 0 0 1.38.76l9.35-6.1a.9.9 0 0 0 0-1.52l-9.35-6.1A.9.9 0 0 0 8.2 5.9Z', fill: 'currentColor' }))
          } else {
            icon = h('svg', { viewBox: '0 0 24 24', 'aria-hidden': 'true', focusable: 'false' },
              h('path', { d: 'M12 4v10m0 0 4-4m-4 4-4-4M5 19h14', fill: 'none', stroke: 'currentColor', strokeWidth: 2, strokeLinecap: 'round', strokeLinejoin: 'round' }))
          }
          var label
          if (agg.pausable) {
            label = agg.action === 'pause'
              ? '正在下载 ' + displayPct + ' · 点击暂停'
              : '下载已暂停 ' + displayPct + ' · 点击继续'
          } else {
            label = '正在下载 ' + displayPct + ' · 当前任务暂不支持暂停'
          }
          if (offline) label = '与下载服务的连接中断'
          var onClick = function () {
            if (busy || offline || !agg.pausable || !sessionId) return
            var action = agg.action
            setBusy(true)
            fetch(API_BASE + '/control?sessionId=' + encodeURIComponent(sessionId) + '&action=' + action, {
              method: 'POST', cache: 'no-store', credentials: 'same-origin', headers: { accept: 'application/json' },
            }).then(function (res) {
              if (!res.ok) throw new Error('HTTP ' + res.status)
              return res.json()
            }).catch(function () { /* keep the last known state; polling reconnects */ })
              .then(function () { setBusy(false) })
          }
          circle = h('button', {
            type: 'button', className: 'dsh-dlp-control',
            style: { left: geometry.controlLeft + 'px', top: geometry.controlTop + 'px' },
            title: label, 'aria-label': label,
            'data-action': agg.pausable ? agg.action : 'status',
            'data-state': agg.paused ? 'paused' : 'running',
            'data-static': agg.pausable ? 'false' : 'true',
            disabled: busy || !agg.pausable || offline,
            onClick: agg.pausable ? onClick : undefined,
          }, icon)
        }

        return h(React.Fragment, null,
          h('span', { ref: anchorRef, className: 'dsh-dlp-anchor', 'aria-hidden': 'true' }),
          ReactDOM.createPortal(h(React.Fragment, null, ring, circle), document.body))
      }

      /** Keep one independent component instance per session. */
      function DockEntry(props) {
        return h(DownloadDock, { key: props.sessionId || 'none', sessionId: props.sessionId })
      }

      function apply(ctx) {
        ensureStyles()
        var slots = ctx && ctx.slots
        if (!slots || typeof slots.register !== 'function') return
        var register = function () {
          return slots.register({
            name: 'conversation.composer.dock',
            id: 'download-progress-ambient',
            order: 70,
            label: '下载进度',
          }, DockEntry)
        }
        if (typeof slots.inject === 'function') slots.inject('conversation.composer.dock', register)
        else register()
      }

      exports.inject = ['slots']
      exports.apply = apply
      return module.exports
    },
  })
})(typeof window !== 'undefined' ? window : null)
