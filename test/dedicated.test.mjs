import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,rmSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import plugin from '../index.mjs'
import metadata from '../package.json' with {type:'json'}
import {enhancedFetch} from '../lib/web-tool-enhance.mjs'
import {accountSummary,usage} from '../lib/usage.mjs'
const url='http://127.0.0.1:8800/v1/chat/completions'
const input={model:'gemini-4-neon',messages:[{role:'user',content:'/必须调用工具\n取票 ABC'}],
  tools:[{type:'function',function:{name:'ticket',parameters:{type:'object',properties:{id:{type:'string'}},required:['id']}}}]}
const init=body=>({method:'POST',body:JSON.stringify(body),headers:{accept:body.stream?'text/event-stream':'application/json'}})
const reply=content=>Response.json({choices:[{index:0,message:{role:'assistant',content},finish_reason:'stop'}]})
async function run(body,change=x=>x,options={}) {
  const sent=[]
  const r=await enhancedFetch(url,init(body),async(u,i)=>{
    assert.equal(u,url)
    const req=JSON.parse(i.body)
    sent.push(req)
    if(sent.length<3) return reply('unverified')
    assert.equal(req.stream,false)
    assert.equal(i.headers.get('accept'),'application/json')
    assert.equal(req.tools,undefined)
    const sys=req.messages[0].content
    assert.doesNotMatch(sys,/tool_call fenced|unverified/)
    const nonce=sys.match(/"nonce":"([\w-]+)"/)[1]
    return reply(JSON.stringify(change({nonce,calls:[{name:'ticket',arguments:{id:'ABC'}}]})))
  },{webToolSimulation:true,...options})
  return {r,sent}
}
test('fallback validates tool policy before JSON or SSE delivery',async()=>{
  for(const stream of [true,false]){
    const {r,sent}=await run({...input,stream})
    assert.equal(r.status,200)
    assert.equal(sent.length,3)
    const raw=await r.text()
    assert.doesNotMatch(raw,/unverified|nonce|必须调用工具/)
    const msg=stream?JSON.parse(raw.split('\n')[0].slice(5)).choices[0].delta:JSON.parse(raw).choices[0].message
    assert.equal(msg.tool_calls[0].function.name,'ticket')
    assert.deepEqual(JSON.parse(msg.tool_calls[0].function.arguments),{id:'ABC'})
    if(stream)assert.equal(raw.match(/\[DONE\]/g)?.length,1)
  }
})
test('stale marker, unknown tool, invalid arguments, parallel excess all fail closed',async()=>{
  for(const change of [x=>({...x,nonce:'old'}),x=>({...x,calls:[{name:'other',arguments:{}}]}),
    x=>({...x,calls:[{name:'ticket',arguments:{id:1}}]}),x=>({...x,calls:[...x.calls,...x.calls]})]){
    const {r,sent}=await run({...input,parallel_tool_calls:false},change)
    assert.equal(r.status,502)
    assert.equal(sent.length,3)
    assert.ok(!(await r.json()).choices)
  }
})
test('ordinary text, saved chats, GWM and opt-out stay within replay limits',async()=>{
  const auto=await run({...input,messages:[{role:'user',content:'hello'}]})
  assert.equal(auto.sent.length,1)
  assert.equal(auto.r.status,200)
  for(const extra of [{session_id:'test'},{mode:'regular'},{mode:'task'},{model:'gemini-4-carbon-regular'}])
    assert.equal((await run({...input,...extra})).sent.length,1)
  assert.equal((await run(input,undefined,{gwm:true})).sent.length,1)
  assert.equal((await run(input,undefined,{webToolSimulation:false})).sent.length,2)
})
test('no global lifecycle, middleware or routing side effects, GWM uses only its configured endpoint',async t=>{
  for(const key of ['hooks','middleware','gateway'])assert.equal(metadata.magpie[key],undefined)
  const instance=await plugin({},{gwm:true})
  assert.deepEqual(Object.keys(instance).sort(),['auth','config','provider'])
  assert.deepEqual(instance.auth.methods.map(m=>m.type),['api'])
  const seen=[]
  t.mock.method(globalThis,'fetch',async(u,i)=>{seen.push([u,i.headers]);return reply('unverified')})
  const loader=await instance.auth.loader(async()=>({type:'api',key:'fixture',metadata:{baseURL:url.replace('/chat/completions','')}}))
  await loader.fetch(url,init(input))
  await loader.fetch(url,init({...input,tools:undefined,messages:[{role:'user',content:'hi'}]}))
  assert.equal(seen.length,2)
  assert.equal(seen[0][0],url)
  assert.equal(seen[0][1].get('x-gw-verified-stream'),'1')
  assert.equal(seen[1][1].get('x-gw-verified-stream'),null)
})
test('read-only backend status count is separate from Magpie sign-in and needs no account secrets',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'web-status-'))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  const file=join(dir,'gemini.db')
  const DB=globalThis.Bun?(await import('bun:sqlite')).Database:(await import('node:sqlite')).DatabaseSync
  const db=new DB(file)
  db.exec("CREATE TABLE accounts(status TEXT); INSERT INTO accounts VALUES('disabled')")
  db.close()
  const stats=await accountSummary(dir)
  assert.deepEqual({...stats},{total:1,enabled:0,disabled:1})
  const status=await usage({dataDir:dir,poolAccounts:async()=>[]})
  assert.match(status.error,/0.*1/)
  assert.deepEqual(status.windows,[])
})
