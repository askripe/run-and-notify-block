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
  let remoteChat = false
  const RUN_LOCK_MS = 5000
  const runLock = {}
  let sentSize = ''
  let termKey = null

  async function attachTerm(key) {
    if (!key || key === termKey) return
    termKey = key
    sentSize = ''
    fit.fit()
    term.reset()
    const s = await orca.plugin.request('term.attach', { key, cols: term.cols, rows: term.rows, kind: 'zsh' })
    if (key !== termKey) return
    if (s.backlog) term.write(s.backlog)
    refit()
  }

  function refit() {
    fit.fit()
    if (!termKey || remoteChat) return
    const size = `${termKey}:${term.cols}x${term.rows}`
    if (size === sentSize) return
    orca.plugin
      .request('term.resize', { key: termKey, cols: term.cols, rows: term.rows })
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
    $('run').disabled = !b || (runLock[b.id] || 0) > Date.now()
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

  let workspaceId = null

  function renderChats(r) {
    const sel = $('chat')
    const chats = (r && r.chats) || []
    if (r && r.workspaceId) workspaceId = r.workspaceId
    sel.textContent = ''
    if (chats.length === 0) {
      const o = document.createElement('option')
      o.textContent = 'no Claude chat in this workspace'
      sel.append(o)
      sel.disabled = true
      return
    }
    sel.disabled = false
    for (const c of chats) {
      const o = document.createElement('option')
      o.value = c.sessionId
      o.textContent = c.host
        ? `[${c.hostName}] ${c.title || '(untitled)'} · ${c.state} · ${(c.orcaId || '').slice(0, 8)}`
        : `${c.title || '(untitled)'} · ${c.state} · ${c.sessionId.slice(0, 8)}`
      if (c.sessionId === r.sessionId) o.selected = true
      sel.append(o)
    }
  }

  $('chat').addEventListener('change', async () => {
    const sessionId = $('chat').value
    if (!workspaceId || !sessionId) return
    setStatus('switching chat…')
    try {
      applyUpdate(await orca.plugin.request('chat.choose', { workspaceId, sessionId }))
    } catch (e) {
      setStatus(`choose failed: ${e.message || e}`)
    }
  })

  function applyUpdate(r) {
    renderChats(r)
    if (!r || !r.ok) {
      blocks = []
      pos = -1
      sessionId = null
      termKey = null
      sentSize = ''
      term.reset()
      render()
      setStatus(r ? `read failed: ${r.error}` : 'no data')
      return
    }
    const sameSession = r.sessionId === sessionId
    const known = new Set(blocks.map((b) => b.id))
    const currentId = current() ? current().id : null
    remoteChat = true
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
    if (remoteChat) {
      setStatus(`${r.workspaceName} · ${r.sessionTitle || r.sessionId} · ${blocks.length} block(s) · chat-run-${(r.blocks[0]?.id || "").split(":")[0]}`)
      if (termKey !== r.sessionId) {
        termKey = r.sessionId
        sentSize = ''
        term.reset()
        orca.plugin
          .request('rterm.attach', { key: termKey })
          .then((s) => { if (termKey === r.sessionId) showScreen(s.lines || []) })
          .catch((e) => setStatus(`attach failed: ${e.message || e}`))
      }
      return
    }
    attachTerm(r.sessionId).catch((e) => setStatus(`attach failed: ${e.message || e}`))
  }

  orca.on('theme', () => {
    term.options.theme = orcaTheme()
    term.options.fontFamily = orcaFont()
    fit.fit()
  })

  function showScreen(lines) {
    term.reset()
    term.write(lines.join('\r\n'))
  }

  $('restart').addEventListener('click', async () => {
    if (!termKey) return
    const key = termKey
    $('restart').disabled = true
    setStatus('restarting the chat-run terminal…')
    try {
      const r = await orca.plugin.request('rterm.restart', { key })
      if (!r.ok) setStatus(`restart failed: ${r.error}`)
      else {
        setStatus(`terminal ${r.handle} ready`)
        if (termKey === key) showScreen(r.lines || [])
      }
    } catch (e) {
      setStatus(`restart failed: ${e.message || e}`)
    } finally {
      $('restart').disabled = false
    }
  })

  orca.plugin.on('rterm.screen', (p) => { if (remoteChat && p.key === termKey) showScreen(p.lines) })
  orca.plugin.on('term.output', (p) => { if (p.key === termKey) term.write(p.data) })
  orca.plugin.on('term.exit', (p) => { if (p.key === termKey) setStatus(`shell exited (code ${p.code})`) })
  orca.plugin.on('chat.update', applyUpdate)
  orca.storage
    .get('notifyChat')
    .then((v) => { if (v === false) $('notify').checked = false })
    .catch(() => {})
  $('notify').addEventListener('change', () => {
    orca.storage.set('notifyChat', $('notify').checked).catch(() => {})
  })

  orca.plugin.on('run.finished', (p) => {
    if (p.key !== termKey) return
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
    if (!termKey) return
    const req = remoteChat ? 'rterm.input' : 'term.input'
    orca.plugin.request(req, { key: termKey, data }).then((r) => { if (r && r.ok === false) setStatus('no terminal yet: press ▶ Run once') }).catch((e) => setStatus(`input failed: ${e.message || e}`))
  })

  $('first').addEventListener('click', () => { pos = 0; render() })
  $('prev').addEventListener('click', () => { if (pos > 0) pos--; render() })
  $('next').addEventListener('click', () => { if (pos < blocks.length - 1) pos++; render() })
  $('last').addEventListener('click', () => { pos = blocks.length - 1; render() })

  $('run').addEventListener('click', async () => {
    const b = current()
    if (!b || !termKey) return
    runLock[b.id] = Date.now() + RUN_LOCK_MS
    setTimeout(render, RUN_LOCK_MS + 50)
    $('run').disabled = true
    try {
      const res = await orca.plugin.request('term.run', { key: termKey, id: b.id, text: b.text, notify: $('notify').checked })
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


  async function start() {
    fit.fit()
    applyUpdate(await orca.plugin.request('chat.follow'))
  }

  render()
  start().catch((e) => setStatus(`start failed: ${e.message || e}`))
})()
