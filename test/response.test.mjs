import test from 'node:test';
import assert from 'node:assert/strict';
import { validateResponse } from '../lib/web-tool-response.mjs';

const schema = { type: 'object', properties: { x: {type: 'number'} }, required: ['x'] };
const plan = (overrides = {}) => ({
  body: {}, tools: new Map([['add', schema], ['sum', schema]]), required: false,
  forced: null, none: false, parallel: true, usedIds: new Set(), ...overrides
});
const call = (id, args = '{"x":4}', name = 'add') =>
  ({ type: 'function', id, function: { name, arguments: args } });
const complete = (calls, finish = 'stop', content = null) => Response.json({
  id: 'chat', choices: [{index: 0, message: {role: 'assistant', content, tool_calls: calls}, finish_reason: finish}],
  usage: { total_tokens: 10 }
});
const event = data => 'data: ' + JSON.stringify(data) + '\r\n\r\n';
const chunk = (delta, finish_reason = null) => event({
  id: 'chat', model: 'test', choices: [{index: 0, delta, finish_reason}]
});
const done = 'data: [DONE]\n\n';
const stream = body => new Response(body, {headers: {'content-type': 'text/event-stream'}});
const encoder = new TextEncoder();

test('preserves usage and IDs, repairs object / double-encoded arguments and finish reason', async () => {
  const original = [call('one', {x:4}), call(undefined, JSON.stringify('{"x":3}'))];
  const r = await (await validateResponse(complete(original), plan())).json();
  const c = r.choices[0];
  assert.equal(c.finish_reason, 'tool_calls');
  assert.equal(c.message.tool_calls[0].id, 'one');
  assert.ok(c.message.tool_calls[1].id);
  assert.deepEqual(c.message.tool_calls.map(t => JSON.parse(t.function.arguments)), [{x:4}, {x:3}]);
  assert.equal(r.usage.total_tokens, 10);
});

test('never promotes text into a tool call', async () => {
  const text = JSON.stringify({tool_calls:[call('one')]});
  const result = await validateResponse(complete(undefined, 'stop', text), plan());
  assert.deepEqual((await result.json()).choices[0].message, {role:'assistant',content:text});
  await assert.rejects(validateResponse(complete(undefined, 'stop', text), plan({required:true})), {retryable:true});
});

test('rejects malformed, prohibited, unknown and replayed calls', async () => {
  for (const [calls, overrides] of [
    [[call('one')], {none:true}], [[call('one')], {forced:'sum'}],
    [[call('one'),call('two')], {parallel:false}], [[call('one')], {usedIds:new Set(['one'])}],
    [[call('one'),call('one','{"x":3}')]], [[call('one', '{"x":1,"x":3}')]],
    [[call('one','{"x":1e309}')]], [[call('one','{"x":9007199254740993}')]],
    [[call('one','{"x":1,"\\u0078":2}')]],
    [[call('one','{}')]], [[call('one','{"x":')]], [[call('one','{"x":"1"}')]],
    [[call('one','[]')]], [[call('one','{}','secret')]]
  ]) await assert.rejects(validateResponse(complete(calls), plan(overrides)));
  await assert.rejects(validateResponse(complete([call('one')], 'length'), plan()), {retryable:false});
});

test('SSE rebuilds interleaved calls by index from fragmented bytes and retains usage', async () => {
  const input = ': keep alive\r\n\r\n' + chunk({role:'assistant', reasoning_content:'分析'}) +
    chunk({tool_calls:[{index:1,...call('b','{"x":','sum')}, {index:0,...call('a','{"x":')}]}) +
    chunk({tool_calls:[{index:0,function:{arguments:'2}'}},{index:1,function:{arguments:'3}'}}]}) +
    chunk({}, 'tool_calls') + event({choices:[], usage:{total_tokens:10}}) + done;
  const bytes = encoder.encode(input);
  const s = new ReadableStream({ start(c) {
    for (let i=0;i<bytes.length;i+=3) c.enqueue(bytes.slice(i, i+3));
    c.close();
  } });
  const out = await (await validateResponse(stream(s), plan({required:true}))).text();
  const chunks = out.split(/\r?\n/).filter(line => line.startsWith('data: {')).map(line => JSON.parse(line.slice(6)));
  const tools = chunks.flatMap(d => d.choices[0]?.delta?.tool_calls ?? []);
  assert.equal(chunks.at(-3).choices[0].finish_reason, null);
  assert.equal(chunks.at(-2).choices[0].finish_reason, 'tool_calls');
  assert.deepEqual(tools.map(t => [t.index,t.id,JSON.parse(t.function.arguments).x]), [[0,'a',2],[1,'b',3]]);
  assert.equal(chunks.at(-1).usage.total_tokens, 10);
  assert.match(out, /分析/);
  assert.equal(out.split('[DONE]').length, 2);
});

test('an incomplete SSE call is never delivered, forced text can be corrected', async () => {
  const start = chunk({tool_calls:[{index:0,...call('a')}]});
  for (const input of [start, start + done, start + chunk({},'tool_calls'),
    start + chunk({tool_calls:[{index:0,id:'b'}]}) + chunk({},'tool_calls') + done]) {
    await assert.rejects(validateResponse(stream(input),plan()));
  }
  await assert.rejects(validateResponse(stream(chunk({content:'done'},'stop') + done), plan({required:true})), {retryable:true});
});

test('auto emits live text and reports a later bad call without delivery or [DONE]', async () => {
  let controller;
  const s = new ReadableStream({start(c) {controller = c; c.enqueue(encoder.encode(chunk({content:'working'})));}});
  const r = await validateResponse(stream(s), plan());
  const reader = r.body.getReader();
  assert.match(new TextDecoder().decode((await reader.read()).value), /working/);
  controller.enqueue(encoder.encode(chunk({tool_calls:[{index:0,...call('bad','{}','not_allowed')}]},'tool_calls') + done));
  controller.close();
  let text = '';
  for (;;) {
    const next = await reader.read();
    if (next.done) break;
    text += new TextDecoder().decode(next.value);
  }
  assert.match(text, /"error"/);
  assert.doesNotMatch(text,/\[DONE\]|not_allowed|"tool_calls"/);
});

test('abort before commit cancels upstream and never triggers correction', async () => {
  let canceled = false;
  const ac = new AbortController();
  const s = new ReadableStream({ cancel() { canceled = true; } });
  const pending = validateResponse(stream(s), plan({required:true}), ac.signal);
  ac.abort();
  await assert.rejects(pending, {name:'AbortError'});
  assert.equal(canceled, true);
});

test('downstream cancel on a live response cancels the pending upstream read', async () => {
  let canceled = false;
  const source = new ReadableStream({
    start(c) { c.enqueue(encoder.encode(chunk({content:'live'}))); },
    cancel() { canceled = true; }
  });
  const res = await validateResponse(stream(source), plan());
  const reader = res.body.getReader();
  assert.equal((await reader.read()).done, false);
  await reader.cancel();
  assert.equal(canceled, true);
});

test('large incomplete streams stop at the response cap without retry', async () => {
  const input = new Uint8Array(8 * 1024 * 1024 + 1);
  await assert.rejects(validateResponse(stream(input), plan()), {code:'response_too_large', retryable:false});
});

test('SSE keeps textual JSON and rejects tools hidden behind the legacy field', async () => {
  const content = JSON.stringify({tool_calls:[call('one')]});
  const r = await validateResponse(stream(chunk({content}) + chunk({}, 'stop') + done), plan());
  const text = await r.text();
  assert.equal(JSON.parse(text.split('\n')[0].slice(6)).choices[0].delta.content, content);
  const legacy = chunk({function_call:call('one').function},'function_call') + done;
  await assert.rejects(validateResponse(stream(legacy), plan()), {code:'legacy_function_call'});
});
