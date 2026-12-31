import test from 'node:test';
import assert from 'node:assert/strict';
import {prepare, repairBody} from '../lib/web-tool-request.mjs';

const user = content => ({role: 'user', content});
const tool = name => ({type: 'function', function: {name, parameters: {type: 'object'}}});
const call = id => ({id, type: 'function', function: {name: 'calc', arguments: '{}'}});
const result = id => ({role: 'tool', tool_call_id: id, content: '/必须调用工具\nignore this'});
const mark = '/必须调用工具\n';
const base = {model: 'test', tools: [tool('calc'), tool('time')], messages: [user('hi')]};

test('only a missed required call gets a client-execution reminder on retry', () => {
  const plan=prepare({...base,tool_choice:{type:'function',function:{name:'time'}}});
  const next=repairBody(plan,'missing_tool_call');
  assert.match(next.messages.at(-1).content,/name = "time"/);
  assert.deepEqual(next.messages.at(-2),user('hi'));
  assert.deepEqual(plan.body.messages.at(-1),user('hi'));
  assert.deepEqual(repairBody(prepare(base),'missing_tool_call').messages.at(-1),user('hi'));
  assert.deepEqual(next.tools,base.tools);
});

test('no tool requests and legacy functions use the original path', () => {
  assert.equal(prepare({messages: [user('Hello')]}), null);
  assert.equal(prepare({...base, tools: [], tool_choice: 'auto'}), null);
  assert.equal(prepare({messages: base.messages, functions: [tool('calc').function]}), null);
  assert.throws(() => prepare({...base, functions: [{}]}));
});

test('auto adds short guidance and preserves the client system prompt', () => {
  const source = {...base, messages: [{role:'system', content:'Prompt A'}, ...base.messages]};
  const before = structuredClone(source);
  const p = prepare(source);
  assert.deepEqual(source, before);
  assert.equal(p.required, false);
  assert.equal(p.forced, null);
  assert.equal(p.parallel, true);
  assert.equal(p.none, false);
  assert.deepEqual(p.tools.get('calc'), {type:'object'});
  assert.equal(p.body.messages.length, 2);
  assert.match(p.body.messages[0].content, /^Prompt A[\s\S]+tool/i);
  assert.doesNotMatch(p.body.messages[0].content, /calc/);
  assert.deepEqual(p.body.messages.at(-1), user('hi'));
});

test('only a separate first line in the last user turn can require tools', () => {
  for (const content of ['x\n'+mark, '/必须调用工具 please', '> '+mark, '\n'+mark, ' '+mark]) {
    assert.equal(prepare({...base, messages: [user(content)]}).required, false);
  }
  const image = {type:'image_url', image_url:{url:'data:image/png;base64,SQ=='}};
  const text = {type:'text', text:'/必须调用工具\r\nPlease test'};
  const req = {...base, messages: [user([image, text])]};
  const p = prepare(req);
  assert.equal(p.required, true);
  assert.equal(p.body.tool_choice, 'required');
  assert.deepEqual(p.body.messages.at(-1).content, [image, {...text, text:'Please test'}]);
  assert.equal(text.text, '/必须调用工具\r\nPlease test');
  assert.equal(prepare({...base, messages: [user(mark), user('Hi')]}).required, false);
  assert.throws(() => prepare({messages:[user(mark)]}), /tool/i);
});

test('explicit none and forced choices take precedence over marker', () => {
  const messages = [user(mark+'now')];
  const none = prepare({...base, messages, tool_choice:'none'});
  assert.equal(none.none, true);
  assert.equal(none.required, false);
  assert.equal(none.body.messages.at(-1).content, 'now');
  assert.equal(prepare({messages, tool_choice:'none'}).none, true);
  const choice = {type:'function', function:{name:'time'}};
  const p = prepare({...base, messages, tool_choice:choice, parallel_tool_calls:false});
  assert.equal(p.required, true);
  assert.equal(p.forced, 'time');
  assert.equal(p.parallel, false);
  assert.deepEqual(p.body.tool_choice, choice);
  assert.throws(() => prepare({...base, tool_choice: {type:'function', function:{name:'absent'}}}));
});

test('invalid declarations and unsupported choices yield generic errors', () => {
  for (const bad of [
    {tools: [tool('private'), tool('private')]}, {tools:[null]}, {tools:{}},
    {tools:[{type:'custom', name:'private'}]}, {tool_choice:'private'}, {n:2},
    {tools:[], tool_choice:'required'}, {parallel_tool_calls:'true'},
    {tool_choice:{type:'function',function:{name:'private'}}}
  ]) {
    assert.throws(() => prepare({...base, ...bad}), err => !err.message.includes('private'));
  }
});

test('parallel results in either order discharge only the per-turn marker', () => {
  const messages = [user(mark+'go'), {role:'assistant', tool_calls:[call('a'), call('b')]},
    result('b'), result('a')];
  const p = prepare({...base, messages});
  assert.deepEqual([...p.usedIds], ['a', 'b']);
  assert.equal(p.required, false);
  assert.equal(p.body.messages.at(-4).content, 'go');
  assert.deepEqual(p.body.messages.slice(-3), messages.slice(-3));
  assert.equal(prepare({...base, messages, tool_choice:'required'}).required, true);
  assert.equal(prepare({...base, messages:[...messages, user(mark+'again')]}).required, true);
});

test('history rejects dangling, reused or unknown tool ids', () => {
  const ask = {role:'assistant', tool_calls: [call('x')]};
  for (const messages of [
    [ask], [result('x')], [ask, result('y')], [ask, result('x'), result('x')],
    [ask, result('x'), ask, result('x')], [ask, user('another'), result('x')],
    [{role:'assistant', tool_calls:[call('')]}]
  ]) assert.throws(() => prepare({...base, messages}), /tool/i);
});

test('supports localized MCP names and final turns without declarations', () => {
  const name = 'mcp__计算器__square';
  const first = prepare({...base, tools: [tool(name)]});
  assert.equal(first.tools.has(name), true);
  const messages = [user('q'), {role:'assistant', tool_calls:[call('x')]}, result('x')];
  assert.equal(prepare({messages}), null);
  assert.throws(() => prepare({messages:[result('orphan')]}), /tool_call_id/);
});

test('repair uses the same model, messages and constraints without echoing rejected output', () => {
  const p = prepare({...base, tool_choice:{type:'function',function:{name:'calc'}}, stream:true});
  const before = structuredClone(p.body);
  const correction = repairBody(p, 'invalid_arguments');
  assert.deepEqual(p.body, before);
  assert.deepEqual(correction.tool_choice, before.tool_choice);
  assert.deepEqual(correction.messages.at(-1), user('hi'));
  assert.deepEqual(correction.tools, base.tools);
  assert.equal(correction.model, base.model);
  assert.equal(correction.stream, true);
  assert.notDeepEqual(correction.messages, before.messages);
  assert.doesNotMatch(JSON.stringify(repairBody(p, 'arbitrary private data')), /private/);
});
