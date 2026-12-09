(function () {
  const $ = (id) => document.getElementById(id)
  const statusEl = $('status')
  const blockEl = $('block')
  const labelEl = blockEl.querySelector('.label')
  const markEl = blockEl.querySelector('.mark')
  const preEl = blockEl.querySelector('pre')
  const LIGHT_ANSI = {
    black: '#24292f', red: '#cf222e', green: '#116329', yellow: '#4d2d00', blue: '#0969da', magenta: '#8250df', cyan: '#1b7c83', white: '#6e7781',
    brightBlack: '#57606a', brightRed: '#a40e26', brightGreen: '#1a7f37', brightYellow: '#633c01', brightBlue: '#218bff', brightMagenta: '#a475f9', brightCyan: '#3192aa', brightWhite: '#8c959f'
  }
  const DARK_ANSI = {
    black: '#484f58', red: '#ff7b72', green: '#3fb950', yellow: '#d29922', blue: '#58a6ff', magenta: '#bc8cff', cyan: '#39c5cf', white: '#b1bac4',
    brightBlack: '#6e7681', brightRed: '#ffa198', brightGreen: '#56d364', brightYellow: '#e3b341', brightBlue: '#79c0ff', brightMagenta: '#d2a8ff', brightCyan: '#56d4dd', brightWhite: '#f0f6fc'
  }

  function orcaTheme() {
    const cs = getComputedStyle(document.documentElement)
    const v = (n, d) => cs.getPropertyValue(n).trim() || d
    const dark = document.documentElement.classList.contains('dark')
    const bg = v('--orca-background', dark ? '#0a0a0a' : '#ffffff')
    const fg = v('--orca-foreground', dark ? '#fafafa' : '#0a0a0a')
    return {
      ...(dark ? DARK_ANSI : LIGHT_ANSI),
      background: bg,
      foreground: fg,
      cursor: fg,
      cursorAccent: bg,
      selectionBackground: v('--orca-border', dark ? '#3f3f46' : '#e5e5e5'),
      selectionForeground: fg
    }
  }

  function orcaFont() {
    return getComputedStyle(document.documentElement).getPropertyValue('--orca-font-mono').trim() || 'Menlo, monospace'
  }

  const term = new window.Terminal({ cursorBlink: true, fontSize: 12, scrollback: 5000, theme: orcaTheme(), fontFamily: orcaFont() })
  const fit = new window.FitAddon.FitAddon()
  term.loadAddon(fit)
  term.open($('term'))
  fit.fit()

  let blocks = []
  let pos = -1
  let sessionId = null
  let sentSize = ''

  function refit() {
    fit.fit()
    const size = `${term.cols}x${term.rows}`
    if (size === sentSize) return
    orca.plugin
      .request('term.resize', { cols: term.cols, rows: term.rows })
      .then((r) => {
        if (r.ok) sentSize = size
        else setStatus(`resize failed: ${r.error}`)
      })
      .catch((e) => setStatus(`resize failed: ${e.message || e}`))
  }

  new ResizeObserver(() => requestAnimationFrame(refit)).observe($('term'))

  function setStatus(text) {
    statusEl.textContent = text
  }

  function current() {
    return pos >= 0 && pos < blocks.length ? blocks[pos] : null
  }

  function render() {
    const b = current()
    $('pos').textContent = blocks.length ? `${pos + 1}/${blocks.length}` : '0/0'
    $('first').disabled = $('prev').disabled = pos <= 0
    $('last').disabled = $('next').disabled = pos >= blocks.length - 1
    $('run').disabled = !b
    if (!b) {
      blockEl.style.display = 'none'
      return
    }
    blockEl.style.display = 'block'
    labelEl.textContent = `${b.lang} ${b.uuid.slice(0, 8)}:${b.index}`
    preEl.textContent = b.text
    const runs = b.runs
    blockEl.classList.toggle('sent', !!(runs && runs.count))
    markEl.textContent = runs && runs.count ? `✓ ran ${runs.count}× · last ${new Date(runs.last).toLocaleTimeString()}` : ''
    $('run').textContent = runs && runs.count ? '▶ Run again' : '▶ Run'
  }

  function applyUpdate(r) {
    if (!r || !r.ok) {
      setStatus(r ? `read failed: ${r.error}` : 'no data')
      return
    }
    const sameSession = r.sessionId === sessionId
    const known = new Set(blocks.map((b) => b.id))
    const currentId = current() ? current().id : null
    blocks = r.blocks || []
    sessionId = r.sessionId
    const hasNew = blocks.some((b) => !known.has(b.id))
    const keep = blocks.findIndex((b) => b.id === currentId)
    if (!sameSession || pos < 0 || keep < 0 || hasNew) {
      pos = blocks.length - 1
    } else {
      pos = keep
    }
    setStatus(`${r.workspaceName} · ${r.sessionTitle || r.sessionId} · ${blocks.length} shell block(s)`)
    render()
  }

  orca.on('theme', () => {
    term.options.theme = orcaTheme()
    term.options.fontFamily = orcaFont()
    fit.fit()
  })

  orca.plugin.on('term.output', (p) => term.write(p.data))
  orca.plugin.on('term.exit', (p) => setStatus(`shell exited (code ${p.code})`))
  orca.plugin.on('chat.update', applyUpdate)
  orca.storage
    .get('notifyChat')
    .then((v) => { if (v === false) $('notify').checked = false })
    .catch(() => {})
  $('notify').addEventListener('change', () => {
    orca.storage.set('notifyChat', $('notify').checked).catch(() => {})
  })

  orca.plugin.on('run.finished', (p) => {
    const where = p.notified ? `sent to chat «${p.chat}»` : p.error === 'notification off' ? 'chat not notified (off)' : `NOT sent to chat: ${p.error}`
    setStatus(`block finished: exit ${p.code === null ? '?' : p.code}, ${p.seconds.toFixed(1)} s · ${where}`)
  })
  orca.plugin.on('block.sent', (p) => {
    const b = blocks.find((x) => x.id === p.id)
    if (b) {
      b.runs = p.runs
      render()
    }
  })

  term.onData((data) => {
    orca.plugin.request('term.input', { data }).catch((e) => setStatus(`input failed: ${e.message || e}`))
  })

  $('first').addEventListener('click', () => { pos = 0; render() })
  $('prev').addEventListener('click', () => { if (pos > 0) pos--; render() })
  $('next').addEventListener('click', () => { if (pos < blocks.length - 1) pos++; render() })
  $('last').addEventListener('click', () => { pos = blocks.length - 1; render() })

  $('run').addEventListener('click', async () => {
    const b = current()
    if (!b) return
    $('run').disabled = true
    try {
      const res = await orca.plugin.request('term.run', { id: b.id, text: b.text, notify: $('notify').checked })
      if (res.ok) {
        b.runs = res.runs
      } else {
        setStatus(`run failed: ${res.error}`)
      }
    } catch (e) {
      setStatus(`run failed: ${e.message || e}`)
    }
    render()
    term.focus()
  })

  let shellKind = 'zsh'

  function showKind(kind) {
    shellKind = kind
    for (const b of document.querySelectorAll('#shellsw button')) {
      b.setAttribute('aria-checked', String(b.dataset.kind === kind))
    }
  }

  async function restartShell(kind) {
    fit.fit()
    const s = await orca.plugin.request('term.restart', { cols: term.cols, rows: term.rows, kind })
    sentSize = `${term.cols}x${term.rows}`
    term.reset()
    if (s.kind) showKind(s.kind)
    setStatus(s.running ? `${s.kind} pid ${s.pid}` : 'shell not running')
  }

  $('restart').addEventListener('click', () => {
    restartShell(shellKind).catch((e) => setStatus(`restart failed: ${e.message || e}`))
  })

  for (const b of document.querySelectorAll('#shellsw button')) {
    b.addEventListener('click', () => {
      const kind = b.dataset.kind
      if (kind === shellKind) return
      orca.storage.set('shellKind', kind).catch(() => {})
      restartShell(kind).catch((e) => setStatus(`restart failed: ${e.message || e}`))
    })
  }

  async function start() {
    let wanted = 'zsh'
    try {
      const v = await orca.storage.get('shellKind')
      if (v === 'bash' || v === 'zsh') wanted = v
    } catch (e) {}
    showKind(wanted)
    fit.fit()
    const s = await orca.plugin.request('term.attach', { cols: term.cols, rows: term.rows, kind: wanted })
    if (s.kind) showKind(s.kind)
    term.reset()
    if (s.backlog) term.write(s.backlog)
    refit()
    applyUpdate(await orca.plugin.request('chat.follow'))
  }

  render()
  start().catch((e) => setStatus(`start failed: ${e.message || e}`))
})()
