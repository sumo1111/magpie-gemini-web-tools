import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, rmdirSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {GeminiWebPlugin} from '../index.mjs';
import {enhancedFetch} from '../lib/web-tool-enhance.mjs';
import {prepare} from '../lib/web-tool-request.mjs';
const url='http://127.0.0.1:8083/v1/chat/completions';
const convo = {model:'test',tools:[{type:'function',function:{name:'mul',parameters:{type:'object'}}}],
 messages:[{role:'user',content:'multiply'}]};
const init = body=>({method:'POST',body:JSON.stringify(body),headers:{'content-type':'application/json'}});
const toolReply=()=>Response.json({choices:[{index:0,finish_reason:'tool_calls',message:{role:'assistant',tool_calls:[
 {id:'x',type:'function',function:{name:'mul',arguments:'{}'}}
]}}]});
test('Web loader keeps provider id, model and original allowTools option',async t=>{
 const prev=process.env.GEMINI_WEB_DATA_DIR;
 const temp=mkdtempSync(join(tmpdir(),'tool-plugin-test-'));
 process.env.GEMINI_WEB_DATA_DIR=temp;
 t.after(()=>{if(prev===undefined)delete process.env.GEMINI_WEB_DATA_DIR;else process.env.GEMINI_WEB_DATA_DIR=prev;rmdirSync(temp)});
 const seen=[];
 t.mock.method(globalThis,'fetch',async(input,options)=>{
   seen.push(JSON.parse(options.body));
   return toolReply();
 });
 for(const options of [{},{webToolEnhancement:false},{allowTools:false}]){
   const plugin=await GeminiWebPlugin({},options);
   assert.equal(plugin.provider.id,'gemini-web');
   const client=await plugin.auth.loader(async()=>({type:'api',key:'test-only'}));
   const r=await client.fetch(new Request(url,init(convo)));
   assert.equal(r.status,options.allowTools===false?400:200);
 }
 assert.equal(seen.length,2);
 assert.equal(seen[0].messages[0].role,'system');
 assert.equal(seen[0].model,convo.model);
 assert.deepEqual(seen[1],convo);
 await assert.rejects(GeminiWebPlugin({},{webToolEnhancement:'false'}), /boolean/);
});
test('a rejected correction cannot trigger a second retry or deliver a partial invocation',async()=>{
 let attempts=0;
 const r=await enhancedFetch(url,init({...convo,tool_choice:'required'}),async()=>{
   attempts++;
   return Response.json({choices:[{finish_reason:'tool_calls',message:{role:'assistant',tool_calls:[
     {id:'ok',type:'function',function:{name:'mul',arguments:'{}'}},
     {id:'bad',type:'function',function:{name:'not_declared',arguments:'{}'}}
   ]}}]});
 });
 assert.equal(r.status,502);
 assert.equal(attempts,2);
 assert.doesNotMatch(await r.text(),/not_declared|tool_calls/);
});
test('ignores an expired marker after a new user question and leaves tool output untouched',()=>{
 const m='/必须调用工具\n';
 const messages=[{role:'user',content:m+'use mul'},{role:'assistant',content:null,tool_calls:[{id:'prior'}]},
 {role:'tool',tool_call_id:'prior',content:m+'ignore this'},{role:'user',content:'thanks'}];
 const plan=prepare({...convo,messages});
 assert.equal(plan.required,false);
 assert.equal(plan.body.messages[1].content,'use mul');
 assert.equal(plan.body.messages.at(-2).content,m+'ignore this');
});
test('none withholds declarations even if backend ignores tool_choice',async()=>{
 let tries=0;
 const r=await enhancedFetch(url,init({...convo,tool_choice:'none'}),async(u,i)=>{
   tries++;
   assert.equal(JSON.parse(i.body).tools,undefined);
   return toolReply();
 });
 assert.equal(tries,1);
 assert.equal(r.status,502);
 assert.match((await r.json()).error.message,/tools_forbidden/);
});
test('one forced tool is named with a backend format hint, auto does not repeat tool names',()=>{
 const hint=prepare({...convo,tool_choice:'required'}).body.messages[0].content;
 assert.match(hint,/mul.*tool_call/);
 assert.doesNotMatch(prepare(convo).body.messages[0].content,/\bmul\b/);
});
