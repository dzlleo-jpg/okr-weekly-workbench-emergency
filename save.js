/* Firebase REST conditional writes. Never write an unversioned snapshot. */
(() => {
  'use strict'
  const clone = v => v === undefined ? undefined : JSON.parse(JSON.stringify(v))
  const canonical = x => Array.isArray(x) ? x.map(canonical) : x && typeof x === 'object'
    ? Object.fromEntries(Object.keys(x).sort().map(k=>[k,canonical(x[k])])) : x
  const equal = (a,b) => JSON.stringify(canonical(a)) === JSON.stringify(canonical(b))
  const uid = () => crypto.randomUUID()
  const idOK = id => typeof id === 'string' && /^[A-Za-z0-9_-]+$/.test(id) && !(id in Object.prototype)
  const dateOK = week => /^\d{4}-\d{2}-\d{2}$/.test(week)
  const texts = t => Array.isArray(t?.thisWeekItems) && t.thisWeekItems.length
    ? t.thisWeekItems.map(v=>String(v??'')) : String(t?.thisWeek??'').replace(/\r/g,'').split('\n')
  const paused = (t,o) => /挂起|暂停|搁置/.test([t.title,t.status,o.title].join(' '))
  // Firebase may return numeric-key objects or sparse arrays for the same list.
  // Only null slots are gaps. Unexpected keys or dangling ids must stop a write.
  function listValues(value){
    if(!value||typeof value!=='object'||Object.keys(value).some(k=>!/^(0|[1-9]\d*)$/.test(k)||!Number.isSafeInteger(Number(k))))
      throw Error('列表格式有误，已停止写入。')
    return Object.keys(value).sort((a,b)=>a-b).map(k=>value[k]).filter(v=>v!==null)
  }
  function validWeek(w){
    const struct=listValues(w?.struct).map(o=>({...o,krIds:listValues(o?.krIds)}))
    if(!w.krs || !struct.length ||
       struct.some(o=>o.krIds.some(k=>!idOK(k)||!Object.hasOwn(w.krs,k)||!w.krs[k])))
      throw Error('周报数据不完整，已停止写入，请核对周次和任务。')
    return {...w,struct}
  }
  function weekList(raw){
    const list=listValues(raw)
    if(!list.length || !list.every(dateOK))throw Error('未读到有效周次，已停止写入。')
    return [...new Set(list)].sort()
  }
  function requireTag(r){
    if(!r?.etag)throw Error('未取得数据版本，已暂停保存。')
    return r.etag
  }
  async function roll(io,week){
    if(!dateOK(week))throw Error('周次有误')
    const index='okr/meta/weekList', path='okr/weeks/'+week
    let unlistedCopy=null
    for(let i=0;i<6;i++){
      const meta=await io.read(index), weeks=weekList(meta.value)
      if(weeks.includes(week)||weeks.at(-1)>week)return weeks
      const present=await io.read(path)
      // Rebuild only our own, still untouched copy. A colleague's first edit
      // or a pre-existing unlisted report always takes precedence.
      if(present.value===null||equal(present.value,unlistedCopy)){
        const source='okr/weeks/'+weeks.at(-1)
        const prior=await io.read(source), version=requireTag(prior)
        const previous=validWeek(prior.value)
        const copy={struct:clone(previous.struct), krs:{}}
        for(const o of previous.struct)for(const k of o.krIds){
          const t=previous.krs[k]
          copy.krs[k]={...t,lastWeek:texts(t).join('\n'),thisWeek:'',thisWeekItems:[''],discuss:false}
          delete copy.krs[k].progressIds
        }
        if(!await io.put(path,copy,requireTag(present)))continue
        unlistedCopy=copy
        if(requireTag(await io.read(source))!==version)continue
      }else validWeek(present.value)
      if(!await io.put(index,[...weeks,week],requireTag(meta)))continue
      const check=weekList((await io.read(index)).value)
      if(check.includes(week))return check
    }
    throw Error('其他成员正在建立新一周，请重试。')
  }

  // Missing ids in a legacy record get the same deterministic keys in every tab.
  const validIds=(ids,count)=>Array.isArray(ids)&&ids.length===count&&ids.every(idOK)&&new Set(ids).size===count
  function rows(t){
    const lines=texts(t), ids=t.progressIds
    const valid=validIds(ids,lines.length)
    return lines.map((text,i)=>({id:valid?ids[i]:'old-'+i,text}))
  }
  function assignRows(t,list){
    t.thisWeekItems=list.map(r=>r.text)
    t.progressIds=list.map(r=>r.id)
    t.thisWeek=t.thisWeekItems.join('\n')
  }
  class Conflict extends Error{
    constructor(message,remote,local,canChoose=false){
      super(message)
      this.detail={message,remote,local,canChoose}
    }
  }
  function conflict(label,remote,local){
    throw new Conflict(label+'已被别人修改，请对照两版。',remote,local,true)
  }
  const find=(list,id)=>list.find(r=>r.id===id)
  function checkMirrors(task,op){
    const items=task?.thisWeekItems
    if(!Array.isArray(items)||!items.length||task.thisWeek===undefined)return
    if(typeof task.thisWeek!=='string'||!items.every(s=>typeof s==='string')||task.thisWeek!==items.join('\n'))
      throw new Conflict('服务器上的两份进展不一致，已停止覆盖。请留存草稿并核对。',{正文:task.thisWeek,条目:items},op.to)
  }
  function mergeRows(op,task,useMine){
    const {from,to}=op
    const live=rows(task)
    const latest=clone(live)
    const legacyIds=task.progressIds&&!validIds(task.progressIds,live.length)
    if(legacyIds&&!equal(live,from))
      throw new Conflict('旧页面变更了条目顺序，已阻止覆盖。请重新读取并核对。',live,to)
    if(!Array.isArray(task.progressIds)&&live.length!==from.length&&!equal(live,to))
      throw new Conflict('旧页面更改了条目数量，请核对后再编辑。',live,to)
    for(const row of from){
      if(find(to,row.id))continue
      // With no PUT receipt, a missing addition or a reappearing deletion
      // could be intentional. Keep the server's row set for that choice.
      if(op.sentTag&&useMine===false)continue
      const old=find(latest,row.id)
      if(!old)continue
      if(!equal(old,row)){
        if(useMine===undefined)conflict('同一条进展',live,to)
        if(!useMine)continue
      }
      latest.splice(latest.indexOf(old),1)
    }
    for(const [idx,row] of to.entries()){
      const before=find(from,row.id),existing=find(latest,row.id)
      if(equal(before,row)||equal(existing,row))continue
      if(op.sentTag&&useMine===false&&!before)continue
      if(!equal(existing,before)){
        if(useMine===undefined)conflict(before?'同一条进展':'新增进展',live,to)
        if(!useMine)continue
      }
      if(existing){existing.text=row.text;continue}
      // A changed line still anchors insertions when choosing the server version.
      const after=to.slice(idx+1).find(r=>find(latest,r.id))
      latest.splice(after?latest.findIndex(r=>r.id===after.id):latest.length,0,clone(row))
    }
    if(!latest.length){
      if(useMine===undefined)throw new Conflict('双方同时删除了进展，请先核对。',live,to,true)
      if(!useMine)return live
      latest.push({id:uid(),text:''})
    }
    assignRows(task,latest)
    return latest
  }

  // Work against the current server structure. A stale deletion may never remove a newer task.
  function structurePatch(op,target){
    if(!equal(target.struct,op.from)&&!equal(target.struct,op.to))
      throw new Conflict('项目目录已被其他人调整。请保留草稿，查看最新目录。',target.struct,op.to)
    for(const [k,t] of Object.entries(op.removed)){
      if(target.krs[k]&&!equal(t,target.krs[k]))throw new Conflict('待删除的任务有新内容，已停止删除。',target.krs[k],t)
      delete target.krs[k]
    }
    for(const [k,t] of Object.entries(op.added)){
      if(target.krs[k]&&!equal(t,target.krs[k]))throw new Conflict('新任务已有其他更新。',target.krs[k],t)
      target.krs[k]=clone(t)
    }
    target.struct=clone(op.to)
    validWeek(target)
  }
  function apply(op,target){
    if(!target)throw new Conflict('原任务已不存在，草稿仍可复制。',null,op.to)
    if(op.type==='structure'){structurePatch(op,target);return}
    if(op.type==='items')return mergeRows(op,target)
    if(op.type==='title'){
      target=target.struct.find(o=>o.id===op.id)
      if(!target)throw new Conflict('项目已不存在。',null,op.to)
    }
    const field=op.field
    if(!equal(target[field],op.to)&&!equal(target[field],op.from))conflict('同一字段',target[field],op.to)
    target[field]=op.to
    return op.to
  }
  function verified(op,value,uncertain=false){
    if(!value)return false
    if(op.type==='structure')return equal(value.struct,op.to)&&Object.keys(op.added).every(k=>equal(value.krs?.[k],op.added[k]))&&Object.keys(op.removed).every(k=>!value.krs?.[k])
    if(op.type==='title')return value.struct?.find(o=>o.id===op.id)?.title===op.to
    if(op.type==='items'){
      checkMirrors(value,op)
      // Rendering can recover legacy text. A save confirmation must see real ids
      // and both representations, but unrelated rows may have changed since PUT.
      const items=value.thisWeekItems
      if(!Array.isArray(items)||!items.length||!items.every(s=>typeof s==='string')||
         !validIds(value.progressIds,items.length)||value.thisWeek!==items.join('\n')){
        // A legacy record may never have had ids. If its text matches the
        // original, offer an explicit retry. Partial matches are not receipts.
        if(uncertain&&equal(rows(value),op.from)&&!validIds(value.progressIds,texts(value).length))return false
        throw new Conflict('读回的进展不完整，请重新核对。若一直未恢复，请保留草稿并重读。',rows(value),op.to)
      }
      const live=rows(value)
      return op.to.every(r=>equal(r,find(op.from,r.id))||equal(r,find(live,r.id)))&&
        op.from.every(r=>find(op.to,r.id)||!find(live,r.id))
    }
    return equal(value[op.field],op.to)
  }
  function checkConfirmation(op,answer,uncertain=false){
    if(verified(op,answer,uncertain))return
    const compare=(label,remote)=>{
      if(uncertain)throw new Conflict('上次提交结果未知，请对照两版后再决定是否重新提交。',remote,op.to,true)
      conflict(label,remote,op.to)
    }
    if(answer){
      if(op.type==='structure'&&uncertain&&equal(answer.struct,op.from)){
        // The same directory might mean either a failed PUT or a later undo.
        // Validate the proposed retry against current task bodies before offering it.
        structurePatch(op,clone(answer))
        throw new Conflict('上次提交没有回执。目录可能已被同事还原，请核对后再决定是否重试。',answer.struct,op.to,true)
      }
      if(op.type==='items'){
        if(!validIds(answer.progressIds,texts(answer).length)&&!equal(rows(answer),op.from))
          throw new Conflict('旧页面变更了进展，请保留草稿并重新核对。',rows(answer),op.to)
        compare('刚提交的进展',rows(answer))
      }
      if(op.type==='field')compare('刚提交的字段',answer[op.field])
      if(op.type==='title'){
        const project=answer.struct.find(o=>o.id===op.id)
        if(project)compare('刚提交的项目名称',project.title)
      }
    }
    throw new Conflict('已提交的记录又有变化，请保留草稿并重读。',answer?.struct??null,op.to)
  }
  const taskOp=op=>op.type==='items'||op.type==='field'
  const fields=['title','owner','pct','status','lastWeek','discuss']
  function create({io,week,data,storage,key,notify=()=>{}}){
    if(!dateOK(week))throw Error('无效的周次')
    data=validWeek(data)
    const path='okr/weeks/'+week
    let queue=[],running=null,active=null,timer,failed='',conflictInfo=null,draftWarning=false
    let phase='修改后自动保存',changed=false
    const persist=()=>{
      try{
        if(!storage)throw Error()
        if(queue.length){
          const raw=JSON.stringify({version:2,week,queue,at:Date.now()})
          storage.setItem(key,raw)
          if(storage.getItem(key)!==raw)throw Error()
        }else storage.removeItem(key)
        draftWarning=false
      }catch{draftWarning=true}
    }
    function enqueue(op){
      const last=queue.at(-1)
      if(last&&last!==active&&(!failed||queue.length>1)&&op.type!=='structure'&&last.type===op.type&&last.kid===op.kid&&last.id===op.id&&last.field===op.field){
        last.to=clone(op.to)
      }else queue.push(clone(op))
      persist()
      if(!failed){
        phase='正在保存…'
        clearTimeout(timer)
        timer=setTimeout(flush,450)
      }
      notify()
    }
    async function commit(op){
      if(taskOp(op)&&!idOK(op.kid))throw Error('无法定位原任务')
      const addr=path+(taskOp(op)?'/krs/'+op.kid:'')
      const read=async()=>{
        const current=await io.read(addr)
        return !taskOp(op)&&current.value ? {...current,value:validWeek(current.value)} : current
      }
      for(let i=0;i<6;i++){
        if(!op.acknowledged){
          const current=await read()
          // An ETag identifies content. Even an identical tag can be a
          // deliberate revert after the first PUT. Never infer non-delivery.
          if(op.sentTag){
            checkConfirmation(op,current.value,true)
          }else{
            const candidate=clone(current.value)
            if(op.type==='items')checkMirrors(candidate,op)
            apply(op,candidate)
            if(!equal(current.value,candidate)){
              op.sentTag=requireTag(current)
              persist()
              const written=await io.put(addr,candidate,op.sentTag)
              delete op.sentTag
              if(!written){persist();continue}
            }
          }
          // A retry or a reopened tab must only verify this operation. Replaying
          // it can resurrect a row another editor deliberately removed after PUT.
          delete op.sentTag
          op.acknowledged=true
          persist()
        }
        phase='正在核对服务器…'
        notify()
        const answer=(await read()).value
        checkConfirmation(op,answer)
        if(taskOp(op)&&!queue.slice(1).some(next=>next.kid===op.kid)&&!equal(answer,data.krs[op.kid]))changed=true
        if(queue.length===1 && !taskOp(op)&&!equal(answer,data))changed=true
        return
      }
      throw Error('其他成员正在修改，请稍后重试。')
    }
    async function drain(){
      while(queue.length&&!failed){
        try{
          active=queue[0]
          phase='正在保存…'
          notify()
          await commit(active)
          queue.shift()
          persist()
          phase=queue.length?'正在保存…':'已保存 · 服务器已确认'
        }catch(e){
          failed=e.message||'网络异常'
          conflictInfo=e.detail||null
          persist()
        }finally{active=null}
      }
    }
    function flush(){
      clearTimeout(timer)
      if(!running&&queue.length&&!failed){
        running=drain().finally(()=>{running=null;notify()})
      }
      return running||Promise.resolve()
    }
    const store={
      data,week,flush,
      get busy(){return !!queue.length||!!running},
      get failed(){return !!failed},
      get conflict(){return conflictInfo},
      get failedKids(){return failed&&queue[0].kid?[queue[0].kid]:[]},
      get error(){return failed},
      get warning(){return draftWarning&&!!queue.length},
      get hasUpdate(){return changed},
      get statusText(){
        if(failed)return '未同步 '+queue.length+' 项'+(draftWarning?' · 勿关闭页面':' · 草稿已保留')
        return phase
      },
      pending(){return clone(queue)},
      retry(){
        if(running)return running
        failed='';conflictInfo=null
        return flush()
      },
      field(kid,field,value){
        if(!fields.includes(field)||!idOK(kid))throw Error('不支持的字段')
        const t=data.krs[kid],from=t[field]
        if(equal(from,value))return
        t[field]=value
        enqueue({type:'field',kid,field,from,to:value})
      },
      title(i,value){
        const o=data.struct[i],from=o.title
        if(value===from)return
        if(!o.id||data.struct.filter(x=>x.id===o.id).length!==1)throw Error('项目编号不唯一，请检查。')
        o.title=value
        enqueue({type:'title',id:o.id,field:'title',from,to:value})
      },
      items(kid,lines,change={}){
        if(!lines.length)lines=['']
        const task=data.krs[kid],from=rows(task),to=clone(from)
        if(lines.length===from.length+1)to.splice(change?.insert??to.length,0,{id:uid(),text:''})
        if(lines.length===from.length-1)to.splice(change?.remove??to.length-1,1)
        if(lines.length!==to.length)throw Error('进展顺序有变，请检查。')
        lines.forEach((s,i)=>{to[i].text=s})
        if(equal(from,to))return
        assignRows(task,to)
        enqueue({type:'items',kid,from,to})
      },
      structure(action,oi,kid){
        const {struct,krs}=data,from=clone(struct),added={},removed={}
        const project=struct[oi]
        const add=()=>{
          const id=uid()
          added[id]={id,title:'',owner:'',pct:0,status:'',lastWeek:'',thisWeek:'',thisWeekItems:['']}
          krs[id]=clone(added[id])
          return id
        }
        const remove=id=>{removed[id]=clone(krs[id]);delete krs[id]}
        if(action==='addProject'){
          struct.push({id:uid(),title:'',krIds:[add()]})
          oi=struct.length-1
        }else if(!project)return null
        else if(action==='removeProject'){
          if(struct.length<2||project.krIds.some(k=>struct.some(p=>p!==project&&p.krIds.includes(k))))return null
          project.krIds.forEach(remove)
          struct.splice(oi,1)
          oi=Math.min(oi,struct.length-1)
        }else if(action==='addTask')project.krIds.push(add())
        else if(action==='removeTask'){
          if(project.krIds.length<2||!project.krIds.includes(kid)||struct.some(p=>p!==project&&p.krIds.includes(kid)))return null
          project.krIds.splice(project.krIds.indexOf(kid),1)
          remove(kid)
        }else if(action==='up'||action==='down'){
          const list=kid?project.krIds:struct,i=kid?list.indexOf(kid):oi,j=i+(action==='up'?-1:1)
          if(i<0||j<0||j>=list.length)return null
          list.splice(j,0,list.splice(i,1)[0])
          if(!kid)oi=j
        }else return null
        enqueue({type:'structure',from,to:clone(struct),added,removed})
        return oi
      },
      restore(draft){
        if(store.busy||draft?.version!==2||draft.week!==week||!Array.isArray(draft.queue)||!draft.queue.length)
          throw Error('无法恢复此周草稿。')
        const temp=clone(data)
        for(const op of draft.queue){
          if(!['items','title','field','structure'].includes(op.type) ||
            (taskOp(op)&&(!idOK(op.kid)||!temp.krs[op.kid])) ||
            (op.type==='field'&&!fields.includes(op.field)) ||
            (op.type==='title'&&op.field!=='title'))throw Error('任务已变更，请复制草稿内容。')
          try{apply(op,taskOp(op)?temp.krs[op.kid]:temp)}
          catch(e){
            if(!e.detail?.canChoose)throw e
            if(op.type==='items')assignRows(temp.krs[op.kid],op.to)
            else if(op.type==='field')temp.krs[op.kid][op.field]=op.to
            else temp.struct.find(o=>o.id===op.id).title=op.to
          }
        }
        validWeek(temp)
        queue=clone(draft.queue)
        Object.assign(data,temp)
        persist()
        return flush()
      },
      resolve(useMine,mergeUncertainText=false){
        if(!conflictInfo?.canChoose||running)return
        const op=queue[0]
        // With an unknown delivery outcome even unchanged text can be a
        // colleague's deliberate revert. Only merge it with explicit consent.
        if(op.type==='items'&&(useMine||!op.acknowledged&&(!op.sentTag||mergeUncertainText))){
          // Rebase only local changes on the exact version shown in the dialog.
          const live=conflictInfo.remote,target={}
          assignRows(target,live)
          const next=mergeRows(op,target,useMine)
          if(equal(next,live))queue.shift()
          else{
            op.from=clone(live)
            op.to=next
            delete op.acknowledged
            delete op.sentTag
          }
        }else if(useMine){
          op.from=clone(conflictInfo.remote)
          delete op.acknowledged
          delete op.sentTag
        }else queue.shift()
        changed=true
        persist()
        phase=queue.length?'正在保存…':'已选择服务器版本，请刷新'
        failed='';conflictInfo=null
        notify()
        return flush()
      }
    }
    return store
  }
  function scope(search){
    const p=new URLSearchParams(search), ids=[...p.getAll('id'),...p.getAll('verify')]
    if(ids.length>1||ids.length&&!/^verify-[a-z0-9-]{1,80}$/.test(ids[0]))throw Error('隔离参数无效，已停止连接。请检查链接。')
    return {verify:ids[0]||'',preview:[...p.getAll('preview'),...p.getAll('demo')].includes('1')}
  }
  globalThis.OKRStore={create,roll,scope,texts,paused,weekList,validWeek,equal}
})()
