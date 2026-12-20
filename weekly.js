/* Team Pages entry. All network writes go through the scoped conditional transport. */
(() => {
  'use strict'
  const $=id=>document.getElementById(id)
  const system=$('system'), dialog=$('notice')
  function node(tag,text,parent){
    const el=document.createElement(tag)
    el.textContent=text
    if(parent)parent.append(el)
    return el
  }
  function button(parent,text,fn){
    const btn=node('button',text,parent)
    btn.onclick=fn
    return btn
  }
  function modal(title){
    dialog.replaceChildren()
    node('h2',title,dialog).id='notice-title'
    dialog.showModal()
  }
  function close(){dialog.close()}
  function bootError(e){
    const root=$('root')
    root.replaceChildren()
    const box=node('div','',root)
    box.id='boot'
    node('h2','暂时无法打开周报',box)
    node('p',e.message,box)
    button(box,'重新读取',()=>location.reload())
    if(config&&!config.preview&&!config.verify)button(box,'查看历史快照',snapshot)
  }
  let config
  try{
    if(!window.Canvas||!window.OKRStore)throw Error('页面资源未加载完整，请刷新。')
    config=OKRStore.scope(location.search)
  }catch(e){bootError(e);return}
  const {verify,preview}=config
  const db='https://family-sync-app-b3d51-default-rtdb.firebaseio.com/'+(verify?'okr-checks/'+verify+'/':'')
  const params=new URLSearchParams(location.search)
  let pinned=!!params.get('week')
  const monday=(d=new Date())=>{
    d.setDate(d.getDate()-(d.getDay()+6)%7)
    return [d.getFullYear(),String(d.getMonth()+1).padStart(2,'0'),String(d.getDate()).padStart(2,'0')].join('-')
  }
  function demo(t){
    const previous=new Date(t+'T12:00:00Z')
    previous.setUTCDate(previous.getUTCDate()-7)
    const last=previous.toISOString().slice(0,10)
    const struct=[],krs={}
    const examples=[
      ['家庭能源体验',['家庭用电总览','停电时的备电提醒','夜间充电策略','家庭成员共用设备','电价变更提醒','大功率设备接入','断网后的状态提示','安装完成后的首次引导']],
      ['场站运维',['告警归并','检修排期','巡检报告导出']],['储能安全',['电池温度异常','异常处置记录']],
      ['充电网络',['站点空闲状态','离场结算','预约充电']],['设备交付',['安装扫码','远程验收']],
      ['设计系统',['跨端组件','图标规范','图表配色']],['客户支持',['帮助中心','在线诊断']],
      ['海外试点',['单位换算','线下走访','门店演示']],['体验研究',['访谈招募','反馈分析']]
    ]
    const lines=['日、月两种视图已经完成。首页可以直接查看今天节省的电费。','下周用账单核对峰谷电价。']
    examples.forEach(([title,tasks],i)=>{
      const krIds=tasks.map((title,j)=>{
        const id='task-'+i+'-'+j
        const items=i===0&&j===0?lines:i===0&&j===1?['剩余时间会随负载变化。首页显示预计时长还是可用区间？']:j%2?['已完成需求核对，准备下一轮验证。']:['']
        krs[id]={id,title,owner:['林青、陈禾','林青','周远','乔云'][(i+j)%4],pct:35,status:i===7&&j?'暂停':'',discuss:j===1&&[0,4].includes(i),thisWeekItems:items,thisWeek:items.join('\n'),lastWeek:'已完成第一轮走查。'}
        return id
      })
      struct.push({id:'p'+i,title,krIds})
    })
    return {okr:{meta:{weekList:[last,t]},weeks:{[t]:{struct,krs},[last]:structuredClone({struct,krs})}}}
  }
  async function request(path,method,body,etag){
    if(preview||!/^okr(?:\/meta\/weekList|\/weeks\/\d{4}-\d{2}-\d{2}(?:\/krs\/[A-Za-z0-9_-]+)?)?$/.test(path))throw Error('数据路径无效。')
    if(method==='PUT'&&(!etag||body==null||path==='okr'&&!verify))throw Error('缺少有效的数据版本。')
    const controller=new AbortController(),timer=setTimeout(()=>controller.abort(),18000)
    try{
      const headers=method==='GET'?{'X-Firebase-ETag':'true'}:{'if-match':etag,'content-type':'application/json'}
      const r=await fetch(db+path+'.json',{method,headers,cache:'no-store',body:JSON.stringify(body),signal:controller.signal})
      if(method==='PUT'&&r.status===412)return false
      if(!r.ok)throw Error('服务器返回 '+r.status+'，请重试。')
      if(method==='GET'){
        const serverDate=r.headers.get('date')
        serverMonday=serverDate?monday(new Date(serverDate)):''
        return {value:await r.json(),etag:r.headers.get('etag')}
      }
      return true
    }catch(e){
      if(e.name==='AbortError')throw Error('请求超时，请检查网络后重试。')
      if(e.name==='TypeError')throw Error('网络连接失败，请重试。')
      throw e
    }finally{clearTimeout(timer)}
  }
  const io={
    read:path=>request(path,'GET'),
    put:(path,value,etag)=>request(path,'PUT',value,etag)
  }
  if(preview){
    const sample=demo(monday())
    let version=1
    io.read=async path=>({value:structuredClone(path.split('/').reduce((p,k)=>p?.[k]??null,sample)),etag:'v'+version})
    io.put=async(path,value,etag)=>{
      if(etag!=='v'+version)return false
      const keys=path.split('/'),last=keys.pop()
      keys.reduce((p,k)=>p[k],sample)[last]=structuredClone(value)
      version++
      return true
    }
  }
  let storage
  try{storage=localStorage}catch{}
  const prefix='okr:queue:2:'+(preview?'sample':verify||'live')+':'
  let store,loading=false,updated=false,checking=false,shownDraft='',activeKey='',lastSync='',message='',messageTimer
  let needsRefresh=false,restoring=null
  const tick=()=>new Date().toLocaleTimeString('zh-CN',{hour:'2-digit',minute:'2-digit',hour12:false})
  const app={
    preview,verify,playing:false,week:'',weeks:[],
    get data(){return store.data},
    get busy(){return loading||store.busy||needsRefresh},
    get locked(){return loading||needsRefresh},
    get hasUpdate(){return updated||store.hasUpdate},
    get newWeek(){return !preview&&!verify&&!pinned&&app.week<monday()},
    get failed(){return store.failed},
    get failedKids(){return store.failedKids},
    get statusText(){
      if(loading)return '正在读取…'
      if(needsRefresh&&!store.busy)return '请重新载入'
      if(preview)return '仅本页演示'
      if(store.busy||store.failed)return store.statusText
      if(shownDraft&&!app.playing)return '另有本机草稿待核对'
      if(store.statusText.startsWith('已保存'))return store.statusText
      return '已同步 '+lastSync
    },
    texts:OKRStore.texts,paused:OKRStore.paused,
    field:(...args)=>write('field',args),items:(...args)=>write('items',args),
    title:(...args)=>write('title',args),structure:(...args)=>write('structure',args),
    link(file){
      const p=new URLSearchParams(location.search)
      if(pinned)p.set('week',app.week)
      else p.delete('week')
      return './'+file+'?'+p+location.hash
    },
    canLeave(){
      if(!app.busy)return true
      if(loading)return false
      if(!store.failed)store.flush()
      flash(needsRefresh?'请先载入最新版本。':store.failed?'请先处理未同步的修改。':'正在保存，请等服务器确认后再切换。')
      return false
    },
    cancelPending(){pendingAction++},
    refresh(){if(needsRefresh||app.canLeave())return load(needsRefresh||pinned?app.week:undefined)},
    switchWeek(w){if(app.canLeave()&&app.weeks.includes(w))return load(w,false,true)},
    async retry(recheck=false){
      if(store.conflict&&recheck!==true)return reviewConflict()
      const current=store
      await current.retry()
      if(current===store&&store.conflict&&!dialog.open)return reviewConflict()
      if(needsRefresh&&current===store&&!store.failed&&!store.busy)await load(app.week)
    },
    snapshot,
    async history(kid){
      const results=[]
      const weeks=[...app.weeks].reverse()
      for(let i=0;i<weeks.length;i+=6){
        results.push(...await Promise.all(weeks.slice(i,i+6).map(async week=>{
          const t=(await io.read('okr/weeks/'+week+'/krs/'+kid)).value
          return t?{week,text:OKRStore.texts(t).join('\n'),pct:t.pct}:null
        })))
      }
      return results.filter(Boolean)
    }
  }
  function write(kind,args){
    if(app.playing||app.locked)return null
    pendingAction++
    changedAt=Date.now()
    try{return store[kind](...args)}
    catch(e){flash(e.message);return null}
  }
  function flash(text){
    message=text
    clearTimeout(messageTimer)
    messageTimer=setTimeout(()=>{message='';status()},3500)
    status()
  }
  function status(){
    if(!store)return
    if(restoring && restoring.store===store && !store.busy && !store.failed){
      try{
        if(OKRStore.equal(JSON.parse(storage.getItem(restoring.key)),restoring.draft))storage.removeItem(restoring.key)
      }catch{}
      restoring=null
    }
    Canvas.status(app)
    system.replaceChildren()
    if(loading)return
    if(store.failed){
      node('span',store.error,system)
      button(system,store.conflict?'核对修改':'重发本次修改',app.retry)
      button(system,'查看草稿',()=>viewDraft({queue:store.pending(),week:app.week},activeKey,true))
    }else if(needsRefresh){
      node('span','已处理冲突，需载入最新版本。',system)
      button(system,'重新载入',app.refresh)
    }else if(store.warning&&!preview)node('span','浏览器无法保留草稿，确认前请勿关闭。',system)
    else if(message)node('span',message,system)
    else if(shownDraft&&!app.playing&&!app.busy){
      node('span','本机还有未同步的草稿。',system)
      button(system,'查看草稿',()=>{
        let d
        try{d=JSON.parse(storage.getItem(shownDraft))}catch{}
        if(!d){shownDraft='';status();return}
        viewDraft(d,shownDraft,false)
      })
      button(system,'稍后',()=>{shownDraft='';status()})
    }
  }
  function format(value){
    if(Array.isArray(value)&&value.every(r=>typeof r.text==='string'))return value.map(r=>r.text).join('\n')
    return typeof value==='string'?value:JSON.stringify(value,null,2)??'（空）'
  }
  function reviewConflict(){
    const c=store.conflict
    if(!c)return
    modal('这次修改还没有保存')
    node('p',c.message,dialog)
    node('strong','服务器当前内容',dialog)
    node('pre',format(c.remote),dialog)
    node('strong','我的修改',dialog)
    node('pre',format(c.local),dialog)
    if(c.canChoose){
      const resolve=async (useMine,mergeText=false)=>{
        close()
        const current=store
        needsRefresh=true
        try{await store.resolve(useMine,mergeText)}
        catch(e){needsRefresh=false;flash(e.message);return}
        if(current!==store)return
        // Even a later, unrelated failure must not discard the required reload.
        if(store.failed){status();return}
        await load(app.week)
      }
      const op=store.pending()[0]
      if(op.type==='items'){
        const canMerge=op.sentTag&&op.from.some(r=>
          c.remote.some(l=>l.id===r.id&&l.text===r.text)&&op.to.some(t=>t.id===r.id&&t.text!==r.text))
        node('p',op.acknowledged?'这笔修改已经提交，之后又有变动。采用服务器内容会保留目前的服务器版本。':
          op.sentTag?'上次提交结果未知。采用服务器内容会保留服务器原文。':
          '下面的选择仅处理有冲突的条目，其他修改会保留。',dialog)
        if(canMerge){
          node('p','合并只更新原有条目中仍与编辑前相同的文字。这可能包含同事已改回的文字。',dialog)
          button(dialog,'仅合并原有条目的文字',()=>resolve(false,true))
        }
      }
      if(op.type==='structure'){
        button(dialog,'重新提交这次目录调整',()=>resolve(true))
        button(dialog,'留存草稿并重读',()=>{close();leaveDraft()})
      }else{
        button(dialog,'使用我的修改',()=>resolve(true))
        button(dialog,'采用服务器内容',()=>resolve(false))
      }
    }else{
      const op=store.pending()[0]
      if(op.acknowledged||op.sentTag)button(dialog,'重新核对服务器',()=>{close();app.retry(true)})
      button(dialog,'留存草稿并重读',()=>{close();leaveDraft()})
    }
    button(dialog,'返回核对',close)
  }
  function leaveDraft(){
    if(!store.failed||store.warning)return flash('请先复制内容，浏览器无法保存草稿。')
    shownDraft=activeKey
    load(app.week,true)
  }
  function viewDraft(draft,key,current){
    modal('本机草稿 · '+(draft.week||'未知周次'))
    const legacy=key==='okr-workbench-draft'
    if(legacy)node('p','旧版草稿没有可靠的版本信息，请核对后复制所需内容。',dialog)
    else node('p','请确认这份草稿没有在其他标签页提交。恢复时会先与服务器内容比较。',dialog)
    if(legacy){
      for(const t of Object.values(draft.wd?.krs||{}))node('pre',[t.title,t.owner,OKRStore.texts(t).join('\n'),t.status,t.lastWeek].join('\n'),dialog)
    }else for(const op of draft.queue||[]){
      node('strong',app.data.krs[op.kid]?.title||'项目调整',dialog)
      node('pre',format(op.type==='structure'?op:op.to),dialog)
    }
    if(!current&&!legacy&&draft.week===app.week){
      button(dialog,'恢复并核对',async()=>{
        if(!app.canLeave()||app.playing)return
        try{
          if(!OKRStore.equal(JSON.parse(storage.getItem(key)),draft))throw Error('草稿已变动，请重新查看。')
          const token=++pendingAction
          const promise=store.restore(draft)
          restoring={key,draft,store}
          Canvas.render(app)
          close()
          shownDraft=''
          await promise
          if(token===pendingAction&&!store.failed&&!store.busy)await load(app.week)
        }catch(e){node('p',e.message,dialog)}
      })
    }
    if(current)button(dialog,'留存草稿并重读',()=>{close();leaveDraft()})
    if(!current)button(dialog,'移除此草稿',()=>{
      if(!confirm('确认移除本机这份草稿？服务器数据不会改变。'))return
      if(OKRStore.equal(JSON.parse(storage.getItem(key)),draft))storage.removeItem(key)
      shownDraft=''
      close();status()
    })
    button(dialog,'关闭',close)
  }
  function findDraft(week){
    if(!storage||preview)return ''
    try{
      for(const k of Object.keys(storage)){
        if(k!==activeKey&&k.startsWith(prefix+week+':')&&storage.getItem(k))return k
      }
      if(!verify&&JSON.parse(storage.getItem('okr-workbench-draft'))?.week===week)return 'okr-workbench-draft'
    }catch{}
    return ''
  }
  async function snapshot(){
    if(preview||verify)return flash('隔离模式不加载团队快照。')
    modal('历史快照 · 只读')
    button(dialog,'返回',close)
    try{
      const r=await fetch('./data/current-okr.json')
      if(!r.ok)throw Error()
      const data=await r.json(),select=node('select','',dialog),list=node('div','',dialog)
      select.setAttribute('aria-label','历史快照周次')
      data.coverage.weeks.slice().reverse().forEach(w=>select.add(new Option(w,w.split(' ')[0])))
      select.onchange=()=>{
        list.replaceChildren()
        for(const row of data.rows.filter(r=>r.week===select.value)){
          node('strong',row.projectTitle+' · '+row.task,list)
          node('p',[row.owner,row.thisWeek||'未填写'].join('\n'),list)
        }
      }
      select.onchange()
    }catch{node('p','暂时无法打开历史快照。',dialog)}
  }
  async function getWeeks(pin){
    const now=monday()
    if(verify&&!preview&&!app.playing){
      const existing=await io.read('okr')
      if(existing.value===null&&existing.etag==='null_etag'){
        await io.put('okr',demo(now).okr,existing.etag)
      }
    }
    if(verify||preview)return OKRStore.weekList((await io.read('okr/meta/weekList')).value)
    const weeks=OKRStore.weekList((await io.read('okr/meta/weekList')).value)
    if(!pin&&!app.playing&&weeks.at(-1)<now){
      if(!serverMonday){
        // Cross-origin HTTP Date is not always exposed. The static site supplies a same-origin clock.
        const head=await fetch('./index.html',{method:'HEAD',cache:'no-store'})
        const date=head.headers.get('date')
        if(head.ok&&date)serverMonday=monday(new Date(date))
      }
      if(serverMonday===now)return OKRStore.roll(io,now)
      throw Error('本机周次与服务器不一致，请检查日期后重试。')
    }
    return weeks
  }
  async function load(w,retaining=false,pin=pinned){
    if(loading||store?.busy&&!retaining)return
    loading=true
    const hold=store
    if(hold){
      document.getElementById('root').inert=true
      status()
    }
    try{
      const weeks=await getWeeks(pin)
      const chosen=w||weeks.at(-1)
      if(!weeks.includes(chosen))throw Error('未找到指定周次，请从工作台首页重新选择。')
      const raw=OKRStore.validWeek((await io.read('okr/weeks/'+chosen)).value)
      const nextKey=prefix+chosen+':'+crypto.randomUUID()
      const next=OKRStore.create({data:raw,io,week:chosen,key:nextKey,storage:preview?null:storage,
        notify:()=>{if(store===next)status()}})
      app.weeks=weeks
      app.week=chosen
      pinned=pin
      store=next
      activeKey=nextKey
      changedAt=Date.now()
      shownDraft=findDraft(chosen)
      lastSync=tick()
      updated=needsRefresh=loading=false
      message=''
      const u=new URL(location.href)
      if(pinned)u.searchParams.set('week',chosen)
      else u.searchParams.delete('week')
      history.replaceState(null,'',u)
      Canvas.render(app)
      status()
    }catch(e){
      if(!hold)bootError(e)
      else flash('读取失败，保留原页面。'+e.message)
    }finally{
      loading=false
      $('root').inert=false
      if(store)status()
    }
  }
  async function check(){
    if(checking||preview||!store||app.busy||document.hidden||Date.now()-changedAt<3000)return
    const captured=store
    checking=true
    try{
      const latest=await io.read('okr/weeks/'+app.week)
      if(captured!==store||app.busy)return
      if(app.newWeek||!OKRStore.equal(OKRStore.validWeek(latest.value),store.data))updated=true
      else lastSync=tick()
      status()
    }catch{if(!app.busy)flash('暂时无法检查更新，可稍后刷新。')}
    finally{checking=false}
  }
  let changedAt=0,serverMonday='',pendingAction=0
  app.afterSave=async fn=>{
    if(!store||store.failed||loading||needsRefresh)return
    const token=++pendingAction
    await store.flush()
    if(token===pendingAction&&!app.busy){
      message=''
      status()
      fn()
    }
  }
  window.addEventListener('beforeunload',e=>{
    if(!preview&&store?.busy){e.preventDefault();e.returnValue=''}
  })
  document.addEventListener('visibilitychange',()=>{
    if(document.hidden){if(store?.busy&&!store.failed)store.flush()}
    else check()
  })
  window.addEventListener('pageshow',e=>{if(e.persisted)check()})
  setInterval(check,45000)
  load(params.get('week'))
})()
