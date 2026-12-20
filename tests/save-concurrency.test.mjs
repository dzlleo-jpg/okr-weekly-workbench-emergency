import assert from 'node:assert/strict'
import test from 'node:test'
import '../save.js'

const api=globalThis.OKRStore
const week='2026-12-14', root='okr/weeks/'+week
const copy=structuredClone

// No browser storage, credentials or network. All tabs share this in-memory week.
function fixture(){
  let data={
    struct:[{id:'p',title:'示例',krIds:['k']}],
    krs:{k:{owner:'甲',thisWeekItems:['一','二'],thisWeek:'一\n二'}}
  }
  let version=0
  const io={
    async read(path){
      assert.ok(path===root||path===root+'/krs/k')
      return {value:copy(path===root?data:data.krs.k),etag:'v'+version}
    },
    async put(path,value,tag){
      if(tag!=='v'+version)return false
      if(path===root)data=copy(value)
      else {
        assert.equal(path,root+'/krs/k')
        data.krs.k=copy(value)
      }
      version++
      await io.afterPut?.()
      return true
    }
  }
  function open(){
    const cache=new Map()
    const storage={setItem:cache.set.bind(cache),getItem:cache.get.bind(cache),removeItem:cache.delete.bind(cache)}
    const store=api.create({io,week,data:copy(data),key:'q',storage})
    return Object.assign(store,{draft:()=>JSON.parse(cache.get('q')??'null')})
  }
  return {io,open,get data(){return data},get writes(){return version}}
}

function confirmed(store){
  assert.equal(store.failed,false,store.error)
  assert.equal(store.busy,false)
  assert.equal(store.draft(),null)
}

test('a lost PUT response followed by edits to the inserted id honors the explicit choice',async()=>{
  const f=fixture(), a=f.open()
  f.io.afterPut=()=>{throw Error('响应丢失')}
  a.items('k',['一','甲新增','二'],{insert:1})
  await a.flush()
  assert.ok(a.draft())
  delete f.io.afterPut
  const b=f.open()
  b.items('k',['一','乙改同一条','二'])
  await b.flush()
  await a.retry()
  assert.ok(a.conflict?.canChoose)
  await a.resolve(true)
  confirmed(a)
  assert.deepEqual(f.data.krs.k.thisWeekItems,['一','甲新增','二'])
})

test('a lost PUT response cannot silently resurrect a deletion on a changed version',async()=>{
  const f=fixture(), a=f.open()
  f.io.afterPut=()=>{throw Error('服务器已写入，响应丢失')}
  a.items('k',['一','甲新增','二'],{insert:1})
  await a.flush()
  delete f.io.afterPut
  const b=f.open()
  b.items('k',['一','二'],{remove:1})
  await b.flush()
  const reopened=f.open()
  await reopened.restore(a.draft())
  assert.equal(f.writes,2)
  assert.ok(reopened.conflict?.canChoose)
  await reopened.resolve(false)
  confirmed(reopened)
  assert.equal(f.writes,2)
  assert.deepEqual(f.data.krs.k.thisWeekItems,['一','二'])
})

test('lost response with an intact edit is reconciled without another PUT',async()=>{
  const f=fixture(), a=f.open()
  f.io.afterPut=()=>{throw Error('服务器已写入，响应丢失')}
  a.items('k',['一','甲新增','二'],{insert:1})
  await a.flush()
  delete f.io.afterPut
  const b=f.open()
  b.field('k','owner','乙')
  await b.flush()
  await a.retry()
  confirmed(a)
  assert.equal(f.writes,2)
  assert.equal(f.data.krs.k.owner,'乙')
})

for(const mine of [true,false]){
  test('inserting before a conflicted line retains its position, mine='+mine,async()=>{
    const f=fixture(), a=f.open(), b=f.open()
    a.items('k',['一','甲改'])
    await a.flush()
    b.items('k',['一','新增','乙改'],{insert:1})
    await b.flush()
    assert.ok(b.conflict?.canChoose)
    await b.resolve(mine)
    confirmed(b)
    assert.deepEqual(f.data.krs.k.thisWeekItems,['一','新增',mine?'乙改':'甲改'])
  })
}

for(const reopen of [true,false]){
  test('retry after acknowledged PUT never silently restores a later deletion, reopen='+reopen,async()=>{
    const f=fixture(), a=f.open(), read=f.io.read
    f.io.read=async path=>{
      if(f.writes)throw Error('读回失败')
      return read(path)
    }
    a.items('k',['一','新增','二'],{insert:1})
    await a.flush()
    const draft=a.draft()
    assert.ok(draft)
    f.io.read=read
    const b=f.open()
    b.items('k',['一','二'],{remove:1})
    await b.flush()
    confirmed(b)
    const retry=reopen?f.open():a
    if(reopen)await retry.restore(draft)
    else await retry.retry()
    assert.equal(f.writes,2)
    assert.ok(retry.conflict?.canChoose && retry.draft())
    await retry.resolve(false)
    confirmed(retry)
    assert.deepEqual(f.data.krs.k.thisWeekItems,['一','二'])
    assert.equal(f.writes,2)
  })
}

test('after PUT a return to the old field value also requires confirmation',async()=>{
  const f=fixture(), a=f.open()
  f.io.afterPut=()=>{f.data.krs.k.owner='甲'}
  a.field('k','owner','新负责人')
  await a.flush()
  assert.ok(a.conflict?.canChoose && a.draft())
  delete f.io.afterPut
  await a.resolve(true)
  confirmed(a)
  assert.equal(f.data.krs.k.owner,'新负责人')
})

test('readback tolerates a different line changing and drains pending fields',async()=>{
  const f=fixture(), a=f.open()
  f.io.afterPut=async()=>{
    delete f.io.afterPut
    const b=f.open()
    b.items('k',['甲改','乙改'])
    await b.flush()
    confirmed(b)
  }
  a.items('k',['甲改','二'])
  a.field('k','owner','新负责人')
  await a.flush()
  confirmed(a)
  assert.deepEqual(f.data.krs.k.thisWeekItems,['甲改','乙改'])
  assert.equal(f.data.krs.k.owner,'新负责人')
  assert.ok(a.hasUpdate)
})

for(const field of ['thisWeekItems','progressIds']){
  test('legacy fallback text does not count as readback of '+field,async()=>{
    const f=fixture(), a=f.open(), read=f.io.read
    f.io.read=async path=>{
      const result=await read(path)
      if(f.writes)delete result.value[field]
      return result
    }
    a.items('k',['甲改','二'])
    await a.flush()
    assert.ok(a.failed && a.draft())
    assert.equal(a.conflict?.canChoose,false, "允许留存草稿并重读，不可自动重写旧格式")
    f.io.read=read
    await a.retry()
    confirmed(a)
    assert.equal(f.writes,1)
  })
}

test('sparse Firebase directories keep their numeric order, references and extra fields',async()=>{
  const f=fixture()
  f.data.struct={10:{id:'q',title:'二',krIds:[null,'j']},1:null,2:{id:'p',title:'一',krIds:{3:'k'},extra:'保留'}}
  f.data.krs.j={title:'其他任务'}
  const a=f.open()
  assert.deepEqual(a.data.struct.map(o=>o.krIds),[['k'],['j']])
  assert.deepEqual(api.weekList([null,week]),[week])
  a.title(0,'新项目名')
  await a.flush()
  confirmed(a)
  a.structure('down',0)
  await a.flush()
  confirmed(a)
  assert.deepEqual(f.data.struct.map(o=>o.title),['二','新项目名'])
  assert.equal(f.data.struct[1].extra,'保留')
  assert.equal(f.data.krs.j.title,'其他任务')
  for(const krIds of [[null,'missing'],{3:'missing'},{extra:'k'},['constructor'],[false]]){
    assert.throws(()=>api.validWeek({struct:[null,{krIds}],krs:f.data.krs}))
  }
})

test('explicit text merge retains an independent line when a failed PUT never arrived',async()=>{
  const f=fixture(), a=f.open(), b=f.open(), put=f.io.put
  f.io.put=async()=>{throw Error('断网')}
  a.items('k',['甲改一','甲改二'])
  await a.flush()
  f.io.put=put
  b.items('k',['乙改一','二'])
  await b.flush()
  const reopened=f.open()
  await reopened.restore(a.draft())
  assert.ok(reopened.conflict?.canChoose)
  await reopened.resolve(false,true)
  confirmed(reopened)
  assert.deepEqual(f.data.krs.k.thisWeekItems,['乙改一','甲改二'])
})

test('choosing a local deletion when a colleague removed the other row leaves one editable placeholder',async()=>{
  const f=fixture(), a=f.open(), b=f.open()
  a.items('k',['二'],{remove:0})
  b.items('k',['乙改一'],{remove:1})
  await b.flush()
  await a.flush()
  assert.ok(a.conflict?.canChoose)
  await a.resolve(true)
  confirmed(a)
  assert.deepEqual(f.data.krs.k.thisWeekItems,[''])
  assert.equal(f.data.krs.k.progressIds.length,1)
})

test('an explicit server choice after a lost response respects a deliberate revert',async()=>{
  const f=fixture(), a=f.open()
  f.io.afterPut=()=>{throw Error('响应丢失')}
  a.items('k',['新内容','二'])
  await a.flush()
  delete f.io.afterPut
  const b=f.open()
  b.items('k',['一','乙改二'])
  await b.flush()
  await a.retry()
  assert.ok(a.conflict?.canChoose)
  await a.resolve(false)
  confirmed(a)
  assert.deepEqual(f.data.krs.k.thisWeekItems,['一','乙改二'])
  assert.equal(f.writes,2)
})

test('a lost receipt followed by a colleague removing the new task must not recreate it on retry', async()=>{
  const f=fixture(), a=f.open()
  f.io.afterPut=()=>{throw Error('回执丢失')}
  a.structure('addTask',0)
  const id=a.data.struct[0].krIds[1]
  await a.flush()
  delete f.io.afterPut
  const b=f.open()
  b.structure('removeTask',0,id)
  b.field('k','owner','乙')
  await b.flush()
  const reopened=f.open()
  await reopened.restore(a.draft())
  assert.ok(reopened.conflict && reopened.draft())
  assert.equal(f.writes,3)
  assert.equal(f.data.krs.k.owner,'乙')
  assert.ok(!f.data.krs[id])
})

test('an incomplete legacy text mirror after response loss keeps the draft until readback agrees',async()=>{
  const f=fixture(), a=f.open()
  f.io.afterPut=()=>{throw Error('回执丢失')}
  a.items('k',['新内容','二'])
  await a.flush()
  delete f.io.afterPut
  const text=f.data.krs.k.thisWeek
  f.data.krs.k.thisWeek='旧内容'
  await a.retry()
  if(a.conflict?.canChoose)await a.resolve(true)
  assert.ok(a.draft()&&a.failed)
  f.data.krs.k.thisWeek=text
  await a.retry()
  confirmed(a)
  assert.equal(f.writes,1)
})

test('unchanged legacy progress with mismatched ids permits explicit recovery only',async()=>{
  const f=fixture()
  f.data.krs.k.progressIds=['first']
  const a=f.open(), put=f.io.put
  f.io.put=async()=>{throw Error('断网')}
  a.items('k',['更新','二'])
  await a.flush()
  f.io.put=put
  const b=f.open()
  await b.restore(a.draft())
  assert.ok(b.conflict?.canChoose && b.draft())
  assert.equal(f.writes,0)
  await b.resolve(true)
  confirmed(b)
  assert.equal(f.writes,1)
  assert.equal(f.data.krs.k.thisWeek,'更新\n二')
  assert.equal(new Set(f.data.krs.k.progressIds).size,2)
})

for(const reopen of [false,true]){
  test('divergent legacy mirrors cannot overwrite another writer, reopen='+reopen,async()=>{
    const f=fixture(), put=f.io.put
    f.data.krs.k.progressIds=['first']
    const a=f.open()
    f.io.put=async()=>{throw Error('断网')}
    a.items('k',['更新','二'])
    await a.flush()
    f.io.put=put
    f.data.krs.k.thisWeek='一\n新版第二条'
    const b=reopen?f.open():a
    if(reopen)await b.restore(a.draft())
    else await b.retry()
    assert.ok(b.draft() && b.conflict && !b.conflict.canChoose)
    assert.equal(f.writes,0)
    assert.equal(f.data.krs.k.thisWeek,'一\n新版第二条')
  })
}
