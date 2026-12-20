import { test } from 'node:test'
import assert from 'node:assert/strict'
import { webcrypto } from 'node:crypto'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'

const previous = '2026-12-07', current = '2026-12-14', next = '2026-12-21'
const settle = () => new Promise(resolve => setImmediate(resolve))

// Minimal DOM for the real render, input, navigation and dialog handlers.
class Element {
  constructor(tag = 'div') {
    this.tagName = tag.toUpperCase()
    this.isConnected = true
  }
  children = []
  nodes = new Map()
  events = {}
  dataset = {}
  style = {}
  value = ''
  classList = {toggle() {}}
  append(...nodes) { this.children.push(...nodes) }
  add(option) { this.append(option) }
  replaceChildren(...nodes) { this.children = nodes }
  querySelector(selector) {
    if (selector === '[aria-current=true]') return null
    if (!this.nodes.has(selector)) this.nodes.set(selector, new Element())
    return this.nodes.get(selector)
  }
  querySelectorAll() { return [] }
  getClientRects() { return [] }
  insertAdjacentHTML() {}
  setAttribute() {}
  addEventListener(name, fn) { (this.events[name] ??= []).push(fn) }
  fire(name, event = {}) { this.events[name]?.forEach(fn => fn({target:this,...event})) }
  close() {}
  showModal() {}
}

async function fixture(search = '') {
  const week = () => ({
    struct:[{id:'p',title:'测试项目',krIds:['k']}],
    krs:{k:{id:'k',title:'旧标题',owner:'甲',thisWeek:'原文'}}
  })
  const weeks = {[current]:week(),[previous]:week()}
  const model = {okr:{weeks,meta:{weekList:[previous,current]}}}
  const documentRoot = new Element()
  const todo = new Element('button')
  todo.dataset.filter = 'todo'
  const $ = id => documentRoot.querySelector('#' + id)
  $('root').querySelectorAll = s => s === '[data-filter]' ? [todo] : []
  let now = new Date(2026,11,20,23,59).getTime()
  const f = { $, todo, model, weeks, writes:[], monday() { now += 3600000 } }
  const context = vm.createContext({
    document:{
      getElementById:$, addEventListener(){},
      createElement(tag) {
        const element = new Element(tag)
        if (tag === 'textarea') element.setAttribute = (key,value) => {
          if (key === 'aria-label' && value.endsWith('第1条进展')) f.firstProgress = element
        }
        return element
      }
    },
    Option:class {}, innerWidth:600, scrollY:0, scrollTo(){}, addEventListener(){},
    localStorage:{
      getItem(k) { return this[k] ?? null },
      setItem(k,v) { this[k] = v },
      removeItem(k) { delete this[k] }
    },
    location:new URL('https://example.invalid/tracker.html' + search),
    history:{replaceState(a,b,url) { context.location = url }},
    Date:class extends Date {
      constructor(...args) { super(...(args.length ? args : [now])) }
      static now() { return now }
    },
    setTimeout(fn,t) { return setTimeout(fn,t).unref() }, clearTimeout,
    setInterval(fn) { f.poll = fn },
    URL, URLSearchParams, AbortController, structuredClone, crypto:webcrypto,
    async fetch(url,opts) {
      const path = new URL(url).pathname.replace(/^\/(?:okr-checks\/verify-ui\/)?|\.json$/g,'').split('/')
      const last = path.pop()
      const node = path.reduce((p,k) => p?.[k], model)
      if (opts.method === 'PUT') {
        if (f.offline) throw Error('模拟断网')
        f.writes.push(last)
        node[last] = JSON.parse(opts.body)
      }
      const result = structuredClone(node?.[last] ?? null)
      return {
        ok:true, headers:{get:k => k === 'date' ? new Date(now).toUTCString() : result === null ? 'null_etag' : 'etag'},
        json:async () => result
      }
    }
  })
  context.window = context
  for (const file of ['save.js','canvas.js','weekly.js']) {
    vm.runInContext(readFileSync(new URL('../' + file, import.meta.url),'utf8'),context,{filename:file})
    if (file === 'canvas.js') {
      const render = context.Canvas.render
      context.Canvas.render = app => { f.app = app; render(app) }
    }
  }
  await settle()
  assert.ok(f.app)
  return f
}

test('Chinese composition cancels queued playback before the previous save returns', async () => {
  const f = await fixture()
  f.app.field('k','title','新标题')
  f.$('mode').onclick()
  const input = f.firstProgress
  input.fire('compositionstart')
  input.value = '输入中'
  input.fire('input',{isComposing:true})
  await settle()
  assert.equal(f.app.playing,false)
  input.value = '选字完成'
  input.fire('compositionend')
  input.fire('blur')
  await f.app.afterSave(() => {})
  assert.equal(f.weeks[current].krs.k.thisWeek,'选字完成')
})

test('search keeps every keystroke while the save is pending', async () => {
  const f = await fixture()
  f.app.field('k','title','新标题')
  const input = f.$('query')
  for (const character of '新标题') {
    input.value += character
    input.oninput({target:input})
  }
  await settle()
  assert.equal(input.value,'新标题')
  assert.equal(f.$('count').textContent,'1 / 1')
})

test('a default tab advertises Monday without switching until the user refreshes', async () => {
  const f = await fixture()
  f.monday()
  await f.poll()
  assert.equal(f.app.week,current)
  assert.equal(f.app.hasUpdate,true)
  assert.equal(f.writes.length,0)
  await f.app.refresh()
  assert.equal(f.app.week,next)
  f.app.items('k',['本周'])
  await f.app.afterSave(() => {})
  assert.equal(f.weeks[current].krs.k.thisWeek,'原文')
  assert.equal(f.weeks[next].krs.k.thisWeek,'本周')
})

test('an explicit week and a manually selected week stay pinned after refresh', async () => {
  for (const search of ['', '?week=' + previous]) {
    const f = await fixture(search)
    if (!search) await f.app.switchWeek(previous)
    f.monday()
    await f.app.refresh()
    assert.equal(f.app.week,previous)
  }
})

test('playback refresh and week switching do not create weeks or seed verification data', async () => {
  for (const search of ['', '?verify=verify-ui']) {
    const f = await fixture(search)
    f.$('mode').onclick()
    assert.ok(f.app.playing)
    f.monday()
    if (search) f.model.okr = null
    await f.app.refresh()
    await f.app.switchWeek(previous)
    assert.deepEqual(f.writes,[])
  }
})

test('choosing the server version survives a second failed edit and retry', async () => {
  const f = await fixture()
  f.weeks[current].krs.k.title = '同事的标题'
  f.app.field('k','title','放弃的标题')
  f.app.field('k','owner','乙')
  await f.app.afterSave(() => {})
  assert.ok(f.app.failed)
  f.app.retry()
  f.offline = true
  await f.$('notice').children.find(el => el.textContent === '采用服务器内容').onclick()
  assert.ok(f.app.failed)
  f.offline = false
  await f.app.retry()
  await f.$('notice').children.find(el => el.textContent === '使用我的修改').onclick()
  assert.equal(f.app.busy,false)
  assert.equal(f.app.data.krs.k.title,'同事的标题')
  assert.equal(f.weeks[current].krs.k.owner,'乙')
})

test('a filter entered during a save retains the pending search', async () => {
  const f = await fixture()
  f.app.field('k','title','新标题')
  const input = f.$('query'), owner = f.$('owner')
  input.value = '标题'
  input.oninput({target:input})
  owner.value = '甲'
  owner.onchange({target:owner})
  await settle()
  assert.equal(input.value,'标题')
  assert.equal(owner.value,'甲')
  assert.equal(f.$('count').textContent,'1 / 1')
})

test('the pending category survives typing and changing the owner while saving', async () => {
  const f = await fixture()
  f.app.field('k','title','新标题')
  f.todo.onclick()
  const input = f.$('query'), owner = f.$('owner')
  input.value = '标题'
  input.oninput({target:input})
  owner.value = '甲'
  owner.onchange({target:owner})
  await settle()
  assert.equal(input.value,'标题')
  assert.equal(owner.value,'甲')
  assert.equal(f.$('count').textContent,'0 / 1')
})

for (const failure of [true, false]) {
  test('pending filters reset if save fails or another edit cancels navigation, offline='+failure, async () => {
    const f = await fixture()
    f.offline = failure
    f.app.field('k','title','新标题')
    const input = f.$('query')
    input.value = '无匹配'
    input.oninput({target:input})
    if(!failure)f.app.field('k','owner','乙')
    await settle()
    assert.equal(input.value,'')
    assert.equal(f.$('count').textContent,'1 / 1')
    if(!failure)await f.app.afterSave(()=>{})
  })
}

test('a cancelled filter cannot overwrite an in-progress Chinese composition', async () => {
  const f = await fixture()
  f.app.field('k','title','新标题')
  const input = f.$('query')
  input.value = '新'
  input.oninput({target:input})
  input.oncompositionstart()
  input.value = '新biao'
  await settle()
  assert.equal(input.value,'新biao')
  input.value = '新标'
  input.oncompositionend({target:input})
  assert.equal(input.value,'新标')
  assert.equal(f.$('count').textContent,'1 / 1')
})
