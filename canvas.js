/* The sidebar, document and presentation all use the same ordered set of visible tasks. */
(() => {
  'use strict'

  const $ = id => document.getElementById(id)
  const pad = n => String(n).padStart(2, '0')
  const icons = {
    glass:'M16 16l5 5 M18 10.5a7.5 7.5 0 1 1-15 0 7.5 7.5 0 1 1 15 0',
    person:'M16 8a4 4 0 1 1-8 0 4 4 0 1 1 8 0 M4 21a8 6 0 0 1 16 0',
    prev:'m14 6-6 6 6 6', next:'m10 6 6 6-6 6', mobile:'M3 6h18M3 12h18M3 18h18',
    play:'M6 4l14 8-14 8z', edit:'m4 16 13-13 4 4-13 13-5 1z M14 6l4 4',
    talk:'M4 4h16v13h-9l-6 4v-4H3V4z M8 9h8M8 12h5',
    more:'M5 12a1 1 0 1 1-2 0 1 1 0 1 1 2 0M13 12a1 1 0 1 1-2 0 1 1 0 1 1 2 0M21 12a1 1 0 1 1-2 0 1 1 0 1 1 2 0',
    close:'M6 6l12 12M6 18 18 6', refresh:'M20 4v6h-6M20 10a8 8 0 1 0-1 6'
  }
  const icon = name => '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="'+icons[name]+'"/></svg>'
  const create = (tag, cls, text) => {
    const node = document.createElement(tag)
    if (cls) node.className = cls
    if (text != null) node.textContent = text
    return node
  }

  let app, mounted, displayedWeek, selection, views = []
  let filter = 'all', query = '', owner = '', visibleSettings = new Set()
  let pendingFilter = null
  let expandedProject = false
  const current = () => views.find(p => p.key === selection)
  const ownerNames = kr => String(kr.owner || '').split(/[\/、,，;；]/).map(s => s.trim()).filter(Boolean)
  const filled = task => app.texts(task.kr).some(s => s.trim())
  const paused = task => app.paused(task.kr, task.obj)
  const canWrite = () => !app.playing && !app.locked
  const keyOf = (obj,i) => obj.id ? 'p:' + obj.id : 'i:' + i

  // An IME may send compositionend, a final input, and blur for the same value.
  // Also catch input methods that finish on blur without sending a final input.
  function bindInput(el, commit) {
    let previous = el.value
    let composing = false
    const finish = () => {
      composing = false
      if (el.value === previous) return
      const next = el.value
      if (commit(next) !== false) previous = next
    }
    el.addEventListener('compositionstart', () => {
      composing = true
      app?.cancelPending?.()
    })
    el.addEventListener('input', event => {
      if (!composing && !event.isComposing) finish()
    })
    el.addEventListener('compositionend', finish)
    el.addEventListener('blur', finish)
  }

  function fit(el) {
    if (!el.getClientRects().length) return
    el.style.height = 'auto'
    el.style.height = el.scrollHeight + 'px'
  }
  function fitAll() {
    if (mounted?.isConnected) $('root').querySelectorAll('textarea').forEach(fit)
  }
  function editable(el, value, send) {
    const week = app.week
    const data = app.data
    el.value = value ?? ''
    el.readOnly = !canWrite()
    if (app.playing) el.tabIndex = -1
    if (el.tagName === 'TEXTAREA') {
      el.rows = 1
      el.addEventListener('input', () => fit(el))
    }
    if (!app.playing) bindInput(el, next => {
      // Never let an old document's blur callback submit to another week.
      if (!el.isConnected || !canWrite() || app.week !== week || app.data !== data) return false
      return send(next)
    })
  }
  function projectViews() {
    const q = query.trim().toLowerCase()
    return app.data.struct.map((obj, i) => {
      const tasks = obj.krIds.map((kid, j) => ({ kid, j, obj, kr:app.data.krs[kid] }))
        .filter(task => {
          const kr = task.kr
          if (!kr || (owner && !ownerNames(kr).includes(owner))) return false
          if (q && ![obj.title,kr.title,kr.owner,...app.texts(kr)].join(' ').toLowerCase().includes(q)) return false
          return filter === 'all' || (!paused(task) && (filter === 'talk' ? !!kr.discuss : !filled(task)))
        })
      return { obj, i, tasks, key:keyOf(obj,i) }
    }).filter(p => p.tasks.length)
  }
  function stats(p) {
    const active = p.tasks.filter(t => !paused(t))
    return {
      done:active.filter(filled).length, total:active.length, paused:p.tasks.length - active.length,
      talk:active.filter(t => t.kr.discuss).length
    }
  }
  function updateCounts() {
    const p = current()
    if (!p) return
    const { done, total, paused, talk } = stats(p)
    $('bar').style.width = (total ? done / total * 100 : 0) + '%'
    $('summary').textContent = done + ' / ' + total + ' 项已填写' +
      (paused ? '　·　' + paused + ' 项暂停' : '') + (talk ? '　·　' + talk + ' 项需讨论' : '')
    const link = $('nav').querySelector('[aria-current=true]')
    if (link) {
      link.children[1].textContent = p.obj.title || '未命名项目'
      link.lastElementChild.textContent = done + '/' + total
    }
  }

  // Reconcile status and controls only. No textarea is replaced by a save response.
  function status(source) {
    if (source !== app || !mounted?.isConnected) return
    if (app.failed || app.locked) resetPendingFilter()
    $('save').textContent = app.statusText
    $('save').classList.toggle('failed', !!app.failed)
    $('retry').hidden = !app.failed || app.playing
    $('refresh').classList.toggle('available', !!app.hasUpdate)
    $('refresh-label').textContent = app.newWeek && !app.playing ? '载入新一周' : app.hasUpdate ? '有更新，载入' : '刷新'
    $('refresh').hidden = !!app.preview
    const failed = new Set(app.failedKids || [])
    $('root').querySelectorAll('.task-retry').forEach(el => {
      el.hidden = !app.failed || app.playing || !failed.has(el.dataset.kid)
    })
    $('root').querySelectorAll('main textarea, .settings input').forEach(el => {
      if (el.readOnly !== !canWrite()) el.readOnly = !canWrite()
    })
    $('root').querySelectorAll('[data-write]').forEach(el => {
      el.disabled = !canWrite() || el.dataset.unavailable === 'true'
    })
    updateCounts()
  }
  function closeMenu(open = false) {
    $('root').classList.toggle('open', open)
    $('mobile').setAttribute('aria-expanded', String(open))
  }
  function activate(input, end = false) {
    if (!input) return
    input.focus({preventScroll:true})
    if (end) input.setSelectionRange(input.value.length, input.value.length)
    if (input.getBoundingClientRect().top < $('canvas-header').offsetHeight ||
        input.getBoundingClientRect().bottom > innerHeight - 32) {
      input.scrollIntoView({block:'center'})
    }
  }
  function mount() {
    const root = $('root')
    root.innerHTML = `
      <header id="canvas-header">
        <button id="mobile" aria-label="项目目录" aria-expanded="false" aria-controls="sidebar"></button>
        <div class="brand"><svg viewBox="0 0 28 28" aria-hidden="true" style="fill:#224fcc;stroke:none"><path d="M1 5h8v18H1zm10 0h7v13h-7zm9 0h7v8h-7z"/></svg>周会工作台</div>
        <div class="date">
          <button id="week-prev" aria-label="上一周"></button>
          <select id="week" aria-label="选择周次"></select>
          <button id="week-next" aria-label="下一周"></button>
        </div>
        <div class="sync">
          <span id="save" role="status" aria-live="polite"></span>
          <button id="retry" hidden>重试保存</button>
          <button id="refresh"><span id="refresh-label"></span></button>
        </div>
        <button id="mode"></button>
      </header>
      <button id="veil" aria-label="关闭目录"></button>
      <aside id="sidebar">
        <div class="fields">
          <label class="search"><span id="glass"></span><input id="query" type="search" placeholder="搜索项目、任务或进展" aria-label="搜索项目、任务或进展"></label>
          <label class="select"><span id="person"></span><select id="owner" aria-label="选择负责人"></select></label>
          <div class="filters"><button data-filter="all">全部</button><button data-filter="todo">待填写</button><button data-filter="talk">需讨论</button></div>
        </div>
        <div>
          <div class="caption"><span>本周项目</span><span id="count"></span></div>
          <nav id="nav" aria-label="本周项目"></nav>
          <button id="clear-nav" hidden>清空筛选</button>
        </div>
        <div class="links"><a id="overview">全局进展 ↗</a><a id="feedback">反馈建议 ↗</a></div>
      </aside>
      <main><article>
        <div id="environment" hidden></div>
        <div id="sheet">
          <div class="meta label">
            <div class="eyebrow"><span id="index" class="kicker"></span><span class="line"></span><span id="scope"></span></div>
            <div class="buttons"><button id="prev" aria-label="上一项目"></button><button id="next" aria-label="下一项目"></button></div>
          </div>
          <h1 id="title"></h1>
          <div class="summary label"><div class="progress"><i id="bar"></i></div><span id="summary"></span></div>
          <div id="tasks"></div>
          <div id="project-tools" class="project-actions"></div>
          <footer><button id="back">← 上一项目</button><span id="tips"></span><button id="forward">下一项目 →</button></footer>
        </div>
        <div id="nothing" hidden><span id="empty-message"></span><button id="clear">查看全部</button></div>
      </article></main>
      <dialog id="task-history" aria-labelledby="history-title">
        <div class="row"><h2 id="history-title">任务历史</h2><button id="dismiss-history" aria-label="关闭历史"></button></div>
        <div class="history" id="history-body" role="status"></div>
      </dialog>`
    mounted = $('canvas-header')
    for (const key of ['glass','person','mobile','prev','next']) $(key).innerHTML = icon(key)
    $('week-prev').innerHTML = icon('prev')
    $('week-next').innerHTML = icon('next')
    $('refresh').insertAdjacentHTML('afterbegin', icon('refresh'))
    $('dismiss-history').innerHTML = icon('close')
    $('dismiss-history').onclick = () => $('task-history').close()
    $('mode').onclick = togglePlay
    $('prev').onclick = $('back').onclick = () => move(-1)
    $('next').onclick = $('forward').onclick = () => move(1)
    $('mobile').onclick = () => closeMenu(!root.classList.contains('open'))
    $('veil').onclick = () => closeMenu()
    $('week-prev').onclick = () => changeWeek(app.weeks[app.weeks.indexOf(app.week)-1])
    $('week-next').onclick = () => changeWeek(app.weeks[app.weeks.indexOf(app.week)+1])
    $('week').onchange = e => changeWeek(e.target.value)
    $('retry').onclick = () => { if (!app.playing) app.retry() }
    $('refresh').onclick = () => {
      if (app.locked || app.canLeave()) app.refresh()
      else app.afterSave?.(() => app.refresh())
    }
    const changeFilters = (category = pendingFilter?.category ?? filter) => applyFilters(category, $('query').value, $('owner').value)
    $('owner').onchange = () => changeFilters()
    $('query').oncompositionstart = () => {
      // Detach the earlier callback without writing to the active IME input.
      if (pendingFilter) pendingFilter = {category:pendingFilter.category, composing:true}
      app.cancelPending?.()
    }
    $('query').oninput = e => { if (!e.isComposing) changeFilters() }
    $('query').oncompositionend = () => changeFilters()
    $('query').onkeydown = e => { if (e.key === 'Enter' && !e.isComposing) closeMenu() }
    root.querySelectorAll('[data-filter]').forEach(b => b.onclick = () => changeFilters(b.dataset.filter))
    $('clear').onclick = $('clear-nav').onclick = () => applyFilters('all', '', '')
    for (const link of [$('overview'), $('feedback')]) {
      link.onclick = e => { if (!app.canLeave()) e.preventDefault() }
    }
  }
  function changeWeek(week) {
    $('week').value = app.week
    if (!week || week === app.week) return
    if (!app.canLeave()) { app.afterSave?.(() => changeWeek(week)); return }
    closeMenu()
    app.switchWeek(week)
  }
  function weekOptions() {
    const select = $('week')
    select.replaceChildren()
    for (const w of [...app.weeks].reverse()) {
      const end = new Date(w + 'T00:00:00Z')
      end.setUTCDate(end.getUTCDate() + 6)
      const range = w.replaceAll('-', '.') + ' – ' + pad(end.getUTCMonth()+1) + '.' + pad(end.getUTCDate())
      select.add(new Option(range,w))
    }
    select.value = app.week
    $('week-prev').disabled = app.weeks.indexOf(app.week) <= 0
    $('week-next').disabled = app.weeks.indexOf(app.week) >= app.weeks.length-1
  }
  function ownerOptions() {
    const names = new Set(app.data.struct.flatMap(p => p.krIds.flatMap(k => ownerNames(app.data.krs[k]))))
    if (owner) names.add(owner)
    $('owner').replaceChildren(new Option('全部负责人',''))
    Array.from(names).sort((a,b) => a.localeCompare(b,'zh-CN')).forEach(name => $('owner').add(new Option(name,name)))
    $('owner').value = owner
  }
  function applyFilters(next, text, name) {
    if (!app.canLeave()) {
      // Leave pending keystrokes in the live search box while the document saves.
      const blocked = app.failed || app.locked
      const request = {category:next}
      pendingFilter = blocked ? null : request
      $('query').value = blocked ? query : text
      $('owner').value = blocked ? owner : name
      app.afterSave?.(() => applyFilters(next,text,name)).then(() => {
        if (pendingFilter === request) resetPendingFilter()
      })
      return
    }
    pendingFilter = null
    filter = next
    query = text
    owner = name
    $('query').value = query
    $('owner').value = owner
    draw()
    window.scrollTo(0,0)
  }
  function switchTo(key) {
    if (!app.canLeave()) { app.afterSave?.(() => switchTo(key)); return false }
    selection = key
    closeMenu()
    draw()
    window.scrollTo(0,0)
    return true
  }
  function move(d) {
    const target = views[views.indexOf(current()) + d]
    return !!target && switchTo(target.key)
  }
  function nextEmpty(task) {
    if (!app.canLeave()) { app.afterSave?.(() => nextEmpty(task)); return }
    const candidates = projectViews().flatMap(p => p.tasks.map(t => ({p,t})))
    const i = current().i
    const next = candidates.find(x => x.p.i > i || (x.p.i === i && x.t.j > task.j)) || candidates[0]
    if (!next) { draw(); window.scrollTo(0,0); return }
    if (!switchTo(next.p.key)) return
    const row = Array.from($('tasks').children).find(s => s.dataset.kid === next.t.kid)
    activate(row?.querySelector('.progress-item'))
  }

  // Commands affecting the project tree use original indexes, never filtered indexes.
  function structure(action, kid) {
    const p = current()
    if (!p || !canWrite()) return
    if (!app.canLeave()) { app.afterSave?.(() => { if (selection === p.key) structure(action,kid) }); return }
    if (action === 'removeProject' && !confirm('删除项目“' + (p.obj.title || '未命名项目') +
        '”及本周全部 ' + p.obj.krIds.length + ' 项任务？')) return
    if (action === 'removeTask' && !confirm('删除任务“' + (app.data.krs[kid].title || '未命名任务') + '”及本周进展？')) return
    const i = app.structure(action, p.i, kid)
    if (i == null) return
    const adding = action === 'addProject' || action === 'addTask'
    if (adding) {
      filter = 'all'
      query = owner = ''
      $('query').value = $('owner').value = ''
      visibleSettings.clear()
      expandedProject = false
    }
    if (action === 'removeTask') visibleSettings.delete(kid)
    selection = keyOf(app.data.struct[i], i)
    draw()
    if (action === 'addProject') {
      window.scrollTo(0,0)
      activate($('title').querySelector('textarea'))
    } else if (action === 'addTask') {
      activate($('tasks').lastElementChild.querySelector('.task-title'))
    } else if (kid) {
      const row = Array.from($('tasks').children).find(s => s.dataset.kid === kid)
      if (row) row.scrollIntoView({block:'center'})
    }
  }
  function command(parent, text, run, unavailable = false, danger = false) {
    const b = create('button', danger ? 'danger' : '', text)
    b.dataset.write = ''
    b.dataset.unavailable = String(unavailable)
    b.disabled = unavailable || !canWrite()
    b.onclick = () => { if (canWrite()) run() }
    parent.append(b)
    return b
  }
  function projectTools(p) {
    const tools = $('project-tools')
    tools.replaceChildren()
    tools.hidden = !!app.playing
    if (app.playing) return
    command(tools, '＋ 添加任务', () => structure('addTask'))
    const menu = create('details')
    const controls = create('div', 'controls')
    menu.open = expandedProject
    menu.ontoggle = () => { if (menu.isConnected) expandedProject = menu.open }
    menu.append(create('summary', '', '管理项目'), controls)
    command(controls, '添加项目', () => structure('addProject'))
    command(controls, '项目上移', () => structure('up'), p.i === 0)
    command(controls, '项目下移', () => structure('down'), p.i === app.data.struct.length - 1)
    command(controls, '删除项目', () => structure('removeProject'), app.data.struct.length < 2, true)
    const snapshot = create('button', '', '本地快照')
    snapshot.onclick = () => { if (app.canLeave()) app.snapshot() }
    if (!app.preview && !app.verify) controls.append(snapshot)
    tools.append(menu)
  }

  let historyRequest = 0
  async function history(task) {
    if (app.playing) return
    const id = ++historyRequest
    const dialog = $('task-history')
    const content = $('history-body')
    $('history-title').textContent = (task.kr.title || '任务') + ' · 历史记录'
    content.textContent = '正在读取历史周报…'
    dialog.showModal()
    try {
      const records = await app.history(task.kid)
      if (!dialog.open || id !== historyRequest) return
      content.textContent = records.length ? '' : '暂无历史记录'
      for (const r of records) {
        content.append(create('small','',r.week + '　·　' + (Number(r.pct) || 0) + '%'),
          create('p','',r.text || '本周未填写'))
      }
    } catch {
      if (dialog.open && id === historyRequest) content.textContent = '暂时无法读取历史记录，请稍后重试。'
    }
  }
  function taskSettings(section, task, update, add) {
    const { kid, kr, j, obj } = task
    const panel = create('div','settings')
    const form = create('div','form')
    const controls = create('div','controls')
    function field(label, field, multiline = false) {
      const wrapper = create('label',multiline ? 'wide' : '',label)
      const el = create(multiline ? 'textarea' : 'input')
      el.setAttribute('aria-label',label)
      editable(el, kr[field], value => {
        app.field(kid,field,value)
        update()
      })
      if (field === 'owner') {
        el.placeholder = '多人用顿号分隔'
        el.addEventListener('blur', () => { if (el.isConnected) ownerOptions() })
      }
      wrapper.append(el)
      form.append(wrapper)
    }
    field('负责人','owner')
    field('状态说明','status')
    field('上周进展','lastWeek',true)
    panel.append(form,controls)
    const pct = create('span')
    const setPct = delta => {
      app.field(kid,'pct',Math.max(0,Math.min(100,(Number(kr.pct) || 0) + delta)))
      pct.textContent = '完成度 ' + (Number(kr.pct) || 0) + '%'
      update()
    }
    pct.textContent = '完成度 ' + (Number(kr.pct) || 0) + '%'
    controls.append(pct)
    command(controls, '−5%', () => setPct(-5))
    command(controls, '＋5%', () => setPct(5))
    const records = create('button','','查看历史')
    records.onclick = () => history(task)
    controls.append(records)
    command(controls, '＋ 添加进展', add)
    command(controls, '任务上移', () => structure('up',kid), j === 0)
    command(controls, '任务下移', () => structure('down',kid), j === obj.krIds.length - 1)
    command(controls, '删除任务', () => structure('removeTask',kid), obj.krIds.length < 2, true)
    section.append(panel)
    return panel
  }

  function taskSection(task) {
    const { kid, kr, j } = task
    const section = create('section', 'task-document')
    section.dataset.kid = kid
    section.innerHTML = `
      <span class="idx label"></span>
      <div class="row">
        <h2><textarea class="task-title" aria-label="任务名称" placeholder="输入任务名称"></textarea></h2>
        <div class="task-meta label">
          <span class="owner label"></span>
          <button class="flag" data-write></button>
          <button class="settings-toggle" aria-expanded="false" title="上周记录与任务设置"></button>
        </div>
      </div>
      <small class="paused-note" hidden>已暂停，本周无需填写</small>
      <div class="lines"></div>
      <button class="task-retry" hidden>未同步，重试保存</button>
      <button class="advance" hidden>已填写，继续下一项 →</button>`
    const find = selector => section.querySelector(selector)
    find('.idx').textContent = pad(j+1)
    const title = find('.task-title')
    const flag = find('.flag')
    const toggle = find('.settings-toggle')
    const container = find('.lines')
    const advance = find('.advance')
    const retry = find('.task-retry')
    retry.dataset.kid = kid
    retry.onclick = () => { if (!app.playing) app.retry() }
    advance.onclick = () => nextEmpty(task)
    const taskName = () => kr.title || '未命名任务'
    const lineLabel = i => taskName() + ' 第' + (i+1) + '条进展'
    function update() {
      const inactive = paused(task)
      const talk = !!kr.discuss
      flag.hidden = inactive && !talk
      flag.setAttribute('aria-pressed',String(talk))
      flag.setAttribute('aria-label',taskName() + (talk ? '，取消讨论' : '，标为需讨论'))
      flag.innerHTML = icon('talk') + (talk ? '需讨论' : '提请讨论')
      toggle.setAttribute('aria-label',taskName() + '，上周记录与任务设置')
      find('.paused-note').hidden = !inactive
      find('.owner').textContent = (kr.owner || '待分配') + ' · ' + (Number(kr.pct) || 0) + '%'
      advance.hidden = app.playing || filter !== 'todo' || !filled(task)
      updateCounts()
    }
    editable(title, kr.title, value => {
      app.field(kid,'title',value)
      container.querySelectorAll('textarea').forEach((el,i) => el.setAttribute('aria-label',lineLabel(i)))
      update()
    })
    flag.onclick = () => {
      if (!canWrite()) return
      app.field(kid,'discuss',!kr.discuss)
      update()
      // Keep the row available for retry if this change fails to sync.
      if (filter === 'talk' && !kr.discuss) app.afterSave?.(() => {
        if (filter === 'talk' && section.isConnected && !kr.discuss) draw()
      })
    }

    // Preserve row identity. Every structural operation supplies its exact index.
    function changeLines(next, change, focus) {
      if (!canWrite() || !section.isConnected) return
      app.items(kid,next,change)
      renderLines()
      const inputs = container.querySelectorAll('textarea')
      inputs.forEach(fit)
      activate(inputs[focus], !change?.insert)
      if (change?.insert != null && inputs[focus]) inputs[focus].setSelectionRange(0,0)
      update()
    }
    function addLine() {
      const list = app.texts(kr)
      changeLines([...list,''], {insert:list.length}, list.length)
    }
    function removeLine(i, ask) {
      const list = app.texts(kr)
      if (ask && list[i] && !confirm('删除此条进展？')) return
      if (list.length === 1) changeLines([''], undefined, 0)
      else {
        list.splice(i,1)
        changeLines(list, {remove:i}, Math.max(0,i-1))
      }
    }
    function renderLines() {
      container.replaceChildren()
      app.texts(kr).forEach((text,i) => {
        const row = create('div','one')
        const el = create('textarea','progress-item document-input')
        el.dataset.progressItem = kid + '-' + i
        el.setAttribute('aria-label',lineLabel(i))
        el.placeholder = app.playing ? (paused(task) ? '已暂停' : '本周待补充') : '写下本周进展…'
        editable(el, text, value => {
          const list = app.texts(kr)
          list[i] = value
          app.items(kid,list)
          advance.hidden = filter !== 'todo' || !filled(task)
          updateCounts()
        })
        row.append(el)
        if (!app.playing) {
          el.addEventListener('keydown', e => {
            if (!canWrite() || e.isComposing || e.keyCode === 229) return
            if (e.key === 'Enter' && !e.shiftKey) {
              e.preventDefault()
              const list = app.texts(kr)
              list.splice(i,1,el.value.slice(0,el.selectionStart),el.value.slice(el.selectionEnd))
              changeLines(list, {insert:i+1}, i+1)
            } else if (e.key === 'Backspace' && !el.value && i > 0) {
              e.preventDefault()
              removeLine(i,false)
            }
          })
          const remove = command(row,'',() => removeLine(i,true))
          remove.className = 'remove-line'
          remove.innerHTML = icon('close')
          remove.setAttribute('aria-label','删除第' + (i+1) + '条进展')
        }
        container.append(row)
      })
    }
    renderLines()
    update()
    toggle.innerHTML = icon('more')
    toggle.disabled = app.playing
    if (!app.playing) {
      const panel = taskSettings(section, task, update, addLine)
      function setOpen(open) {
        if (open) visibleSettings.add(kid)
        else visibleSettings.delete(kid)
        toggle.setAttribute('aria-expanded', String(open))
        panel.hidden = !open
        if (open) panel.querySelectorAll('textarea').forEach(fit)
      }
      toggle.onclick = () => setOpen(panel.hidden)
      setOpen(visibleSettings.has(kid))
    }
    return section
  }

  function resetPendingFilter() {
    if (pendingFilter !== null && !pendingFilter.composing) {
      pendingFilter = null
      $('query').value = query
      $('owner').value = owner
    }
  }
  function draw() {
    resetPendingFilter()
    views = projectViews()
    if (!current()) selection = views[0]?.key
    const root = $('root')
    root.classList.toggle('show',!!app.playing)
    $('mode').innerHTML = app.playing ? icon('edit')+'返回编辑' : icon('play')+'播放预览'
    root.querySelectorAll('[data-filter]').forEach(b => b.setAttribute('aria-pressed',String(b.dataset.filter === filter)))
    $('count').textContent = views.length+' / '+app.data.struct.length
    $('clear-nav').hidden = !query && !owner && filter === 'all'
    const sidebar = $('sidebar'), scroll = sidebar.scrollTop
    const nav = $('nav')
    nav.replaceChildren()
    for (const p of views) {
      const {done,total} = stats(p)
      const link = create('button','project-link')
      link.append(create('span','num',pad(p.i+1)),create('span','',p.obj.title || '未命名项目'),create('small','',done+'/'+total))
      link.setAttribute('aria-current',String(p.key === selection))
      link.onclick = () => switchTo(p.key)
      nav.append(link)
    }
    sidebar.scrollTop = scroll
    const p = current()
    $('nothing').hidden = !!p
    $('sheet').hidden = !p
    $('title').replaceChildren()
    $('tasks').replaceChildren()
    if (!p) {
      $('empty-message').textContent = filter === 'todo' ? '当前范围内没有待填写的任务。' :
        filter === 'talk' ? '当前范围内没有需讨论的任务。' : '没有匹配的项目或任务。'
      status(app)
      return
    }
    const at = views.indexOf(p)
    $('prev').disabled = $('back').disabled = at === 0
    $('next').disabled = $('forward').disabled = at === views.length - 1
    $('index').textContent = '项目 ' + pad(p.i+1)
    $('scope').textContent = [owner,filter === 'todo' ? '待填写' : filter === 'talk' ? '需讨论' : '',
      query ? '搜索结果' : ''].filter(Boolean).join(' · ') || '全部任务'
    const title = create('textarea','document-title')
    title.placeholder = '输入项目目标'
    title.setAttribute('aria-label','项目目标')
    editable(title,p.obj.title,value => {
      app.title(p.i,value)
      updateCounts()
    })
    $('title').append(title)
    $('tips').textContent = app.playing ? '翻页键逐屏浏览　·　← → 切项目　·　Esc 返回' :
      '直接点正文填写　·　Enter 新增一条　·　Shift + Enter 换行'
    p.tasks.forEach(task => $('tasks').append(taskSection(task)))
    projectTools(p)
    status(app)
    fitAll()

    const active = nav.querySelector('[aria-current=true]')
    if (innerWidth > 900 && !sidebar.contains(document.activeElement)) {
      const rect = active.getBoundingClientRect()
      const top = sidebar.getBoundingClientRect().top
      if (rect.bottom > innerHeight) sidebar.scrollTop += rect.bottom - innerHeight + 8
      else if (rect.top < top) sidebar.scrollTop += rect.top - top - 8
    }
  }

  // Keep the first visible task anchored across refresh and play/edit transitions.
  function anchor() {
    if (!mounted?.isConnected || window.scrollY < 4) return null
    const first = Array.from($('tasks').children).find(el => el.getBoundingClientRect().bottom > mounted.offsetHeight)
    return first && {kid:first.dataset.kid,top:first.getBoundingClientRect().top}
  }
  function restorePosition(pin) {
    const row = pin && Array.from($('tasks').children).find(el => el.dataset.kid === pin.kid)
    if (row) window.scrollBy(0,row.getBoundingClientRect().top - pin.top)
    else window.scrollTo(0,0)
  }
  function togglePlay() {
    if (!app.canLeave()) { app.afterSave?.(togglePlay); return }
    const pin = anchor()
    closeMenu()
    app.playing = !app.playing
    draw()
    restorePosition(pin)
  }
  function render(source) {
    const changed = displayedWeek !== source.week
    const pin = changed ? null : anchor()
    app = source
    if (!mounted?.isConnected) mount()
    if (changed) {
      closeMenu()
      visibleSettings.clear()
      displayedWeek = app.week
    }
    $('environment').textContent = app.preview ? '演示模式 · 刷新后还原，不写入团队周报' :
      app.verify ? '隔离验收 · ' + app.verify + ' · 不写入团队周报' : ''
    $('environment').hidden = !app.preview && !app.verify
    $('query').value = query
    $('overview').href = app.link('progress.html')
    $('feedback').href = app.link('feedback.html')
    weekOptions()
    ownerOptions()
    draw()
    restorePosition(pin)
  }
  function onKey(e) {
    if (!mounted?.isConnected || e.defaultPrevented || e.isComposing || e.keyCode === 229 ||
      e.altKey || e.ctrlKey || e.metaKey || document.querySelector('dialog[open]')) return
    if ($('root').classList.contains('open')) {
      if (e.key === 'Escape') { closeMenu(); $('mobile').focus() }
      return
    }
    if (!app.playing || e.target.matches?.('input,select,[contenteditable=true],textarea:not([readonly])')) return
    if (e.key === 'Escape') { togglePlay(); return }
    if (!current() || !['PageUp','PageDown','ArrowRight','ArrowLeft'].includes(e.key)) return
    e.preventDefault()
    const d = ['PageDown','ArrowRight'].includes(e.key) ? 1 : -1
    if (e.key.startsWith('Arrow')) { move(d); return }
    const bar = mounted.offsetHeight
    if (d === 1 ? $('tasks').getBoundingClientRect().bottom <= innerHeight + 1 : window.scrollY <= 2) {
      if (move(d) && d < 0) window.scrollTo(0,document.documentElement.scrollHeight)
      return
    }
    const page = Math.max(120,innerHeight-bar-32)
    let step = page*d
    if (d > 0) {
      const cut = Array.from($('tasks').children).map(el => el.getBoundingClientRect())
        .find(r => r.top > bar+page/2 && r.top < innerHeight && r.bottom > innerHeight)
      if (cut) step = cut.top - bar
    }
    window.scrollBy(0,step)
  }
  function attach() {
    window.addEventListener('resize', () => {
      if (mounted?.isConnected && innerWidth > 900) closeMenu()
      fitAll()
    })
    document.fonts?.ready.then(fitAll)
    document.addEventListener('keydown',onKey)
  }
  let attached = false
  window.Canvas = {
    render(source) {
      if (!attached) { attach(); attached = true }
      render(source)
    },
    status, bindInput
  }
})()
