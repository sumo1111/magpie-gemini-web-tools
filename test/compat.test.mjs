// Post-gateway Chat Completions fixtures. These do not launch the real clients
// or claim to test Magpie's conversion from Responses or Anthropic Messages.
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomInt } from 'node:crypto';
import { format } from 'node:util';
import { enhancedFetch } from '../lib/web-tool-enhance.mjs';

const endpoint = 'http://127.0.0.1:8083/v1/chat/completions';
const model = 'gemini-4-hydrogen';
const fn = (name, properties = {}) => ({
  type: 'function',
  function: {
    name, description: 'Fixture tool',
    parameters: { type: 'object', properties, required: Object.keys(properties), additionalProperties: false }
  }
});
const draw = fn('mcp__local__draw');
const square = fn('mcp__calc__square', { n: { type: 'integer' } });
const tools = [draw, square];
const question = '随机取一个数，然后计算它的平方。';
const text = content => ({ role: 'user', content });
const chat = fields => ({ model, messages: [text(question)], tools, tool_choice: 'auto', ...fields });
const initFor = body => ({
  method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body)
});
const post = (body, forward, opts) => enhancedFetch(endpoint, initFor(body), forward, opts);
const call = (id, tool, args) => ({
  id, type: 'function', function: { name: tool.function.name, arguments: JSON.stringify(args) }
});
const answer = (content, tool_calls) => Response.json({
  id: 'chatcmpl-fixture', object: 'chat.completion', created: 1, model,
  choices: [{
    index: 0, finish_reason: tool_calls ? 'tool_calls' : 'stop',
    message: { role: 'assistant', content, ...(tool_calls && { tool_calls }) }
  }]
});
const selection = tool => ({ type: 'function', function: { name: tool.function.name } });

test('tool-free image input, model listing and disabled enhancement keep original transport', async () => {
  const image = { type: 'image_url', image_url: { url: 'data:image/png;base64,AA==' } };
  const plain = { model, messages: [text([{ type: 'text', text: '看图' }, image])] };
  for (const [url, init, opts] of [
    [endpoint, initFor(plain), {}],
    [endpoint.replace('chat/completions', 'models'), { method: 'GET' }, {}],
    [endpoint, initFor(chat({ tool_choice: 'required' })), { webToolEnhancement: false }]
  ]) {
    const response = answer('原样返回');
    const result = await enhancedFetch(url, init, async (input, next) => {
      const req = new Request(input, next);
      assert.equal(req.url, url);
      assert.equal(req.method, init.method);
      assert.equal(await req.text(), init.body ?? '');
      return response;
    }, opts);
    assert.equal(result, response);
  }
});

test('MCP-style client executes each tool once and uses real outputs across three requests', async () => {
  const messages = [text('/必须调用工具\n' + question)];
  const executions = [];
  const localTools = {
    [draw.function.name]: () => randomInt(100, 10000),
    [square.function.name]: ({ n }) => n * n
  };
  let rounds = 0;
  async function mockModel(input, init) {
    rounds++;
    const req = new Request(input, init);
    assert.equal(req.url, endpoint);
    const body = await req.json();
    assert.equal(body.model, model);
    assert.deepEqual(body.tools, tools);
    const results = body.messages.filter(m => m.role === 'tool');
    assert.equal(results.length, rounds - 1);
    if (!results.length) return answer(null, [call('draw.1', draw, {})]);
    assert.equal(results[0].tool_call_id, 'draw.1');
    const n = JSON.parse(results[0].content).out;
    if (results.length === 1) return answer(null, [call('square.2', square, { n })]);
    assert.equal(results[1].tool_call_id, 'square.2');
    return answer(String(JSON.parse(results[1].content).out));
  }
  for (let round = 0; round < 3; round++) {
    const req = new Request(endpoint, initFor(chat({ messages })));
    const res = await enhancedFetch(req, undefined, mockModel);
    assert.equal(res.status, 200);
    const [{ message, finish_reason }] = (await res.json()).choices;
    if (round === 2) {
      assert.equal(finish_reason, 'stop');
      assert.equal(message.content, String(executions[0] ** 2));
      break;
    }
    assert.equal(finish_reason, 'tool_calls');
    assert.equal(message.tool_calls.length, 1);
    const [{ id, function: task }] = message.tool_calls;
    const out = localTools[task.name](JSON.parse(task.arguments));
    executions.push(out);
    messages.push(message, { role: 'tool', tool_call_id: id, content: JSON.stringify({ out }) });
  }
  assert.equal(rounds, 3);
  assert.equal(executions.length, 2);
  assert.equal(executions[1], executions[0] ** 2);
});

test('forced named function repairs an invalid selection once and preserves the request', async () => {
  const body = chat({ tool_choice: selection(square), parallel_tool_calls: false, temperature: 0 });
  const attempts = [];
  const result = await post(body, async (input, init) => {
    const req = new Request(input, init);
    assert.equal(req.url, endpoint);
    const sent = await req.json();
    for (const k of ['model', 'tool_choice', 'parallel_tool_calls', 'temperature']) {
      assert.deepEqual(sent[k], body[k]);
    }
    attempts.push(sent.messages);
    return answer(null, attempts.length === 1
      ? [call('bad', draw, {})]
      : [call('ok', square, { n: 8 })]);
  });
  assert.equal(result.status, 200);
  assert.equal(attempts.length, 2);
  assert.notDeepEqual(attempts[0], attempts[1]);
  const { tool_calls } = (await result.json()).choices[0].message;
  assert.deepEqual(tool_calls.map(c => c.id), ['ok']);
  assert.deepEqual(JSON.parse(tool_calls[0].function.arguments), { n: 8 });
});

test('streaming coding-agent request preserves multipart input and exposes only the repaired tool event', async () => {
  const read = fn('read_file', { path: { type: 'string' } });
  read.function.strict = true;
  const user = text([{ type: 'text', text: '读取说明.md' }]);
  const body = chat({
    stream: true, stream_options: { include_usage: true }, tool_choice: 'required',
    tools: [read], messages: [{ role: 'system', content: 'Read-only mode.' }, user]
  });
  let count = 0;
  const event = (delta, finish_reason = null) => 'data: ' + JSON.stringify({
    id: 'chatcmpl-fixture', model, object: 'chat.completion.chunk',
    choices: [{ index: 0, delta, finish_reason }]
  }) + '\n\n';
  const response = await post(body, async (input, init) => {
    const req = new Request(input, init);
    const sent = await req.json();
    count++;
    assert.equal(sent.stream, true);
    assert.deepEqual(sent.stream_options, body.stream_options);
    assert.deepEqual(sent.tools, body.tools);
    assert.deepEqual(sent.messages.at(-count), user);
    if (count === 2) assert.match(sent.messages.at(-1).content, /name = "read_file"/);
    const data = count === 1 ? event({ content: 'FAKE_COMPLETION' }, 'stop')
      : event({ tool_calls: [{ index: 0, ...call('read-1', read, { path: '说明.md' }) }] }) +
        event({}, 'tool_calls');
    return new Response(data + 'data: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } });
  });
  assert.equal(response.status, 200);
  assert.equal(count, 2);
  const payload = await response.text();
  assert.doesNotMatch(payload, /FAKE_COMPLETION/);
  assert.equal(payload.match(/\[DONE\]/g)?.length, 1);
  const events = payload.split(/\r?\n/).filter(l => /^data:\s*\{/.test(l)).map(l => JSON.parse(l.slice(5)));
  const received = events.flatMap(e => e.choices[0]?.delta?.tool_calls ?? []);
  assert.equal(received.length, 1);
  assert.equal(received[0].id, 'read-1');
  assert.deepEqual(JSON.parse(received[0].function.arguments), { path: '说明.md' });
});

test('invalid mandatory selection, missing declaration or orphan result fail before transport', async () => {
  for (const body of [
    chat({ tools: [], tool_choice: 'required' }),
    chat({ tool_choice: selection(fn('not_declared')) }),
    chat({ messages: [text(question), { role: 'tool', tool_call_id: 'absent', content: '10' }] })
  ]) {
    const result = await post(body, async () => assert.fail('unexpected upstream request'));
    assert.equal(result.status, 400);
    assert.ok((await result.json()).error.message);
  }
});

test('two text-only replies to a mandatory request fail without fabricated calls', async () => {
  let count = 0;
  const response = await post(chat({ tool_choice: 'required' }), async () => {
    count++;
    return answer('已完成。');
  });
  assert.equal(count, 2);
  assert.equal(response.ok, false);
  const body = await response.json();
  assert.ok(body.error.message);
  assert.equal(body.choices, undefined);
});

test('non-2xx responses retain retry headers, status and body without a corrective request', async () => {
  for (const status of [401, 429, 504]) {
    let count = 0;
    const failure = { error: { message: 'upstream failure' } };
    const response = await post(chat({ tool_choice: 'required' }), async () => {
      count++;
      return Response.json(failure, { status, headers: { 'retry-after': '91' } });
    });
    assert.equal(count, 1);
    assert.equal(response.status, status);
    assert.equal(response.headers.get('retry-after'), '91');
    assert.deepEqual(await response.json(), failure);
  }
});

test('caller cancellation before validation prevents a new request', async () => {
  const ac = new AbortController();
  let count = 0;
  const init = { ...initFor(chat({ tool_choice: 'required' })), signal: ac.signal };
  await assert.rejects(enhancedFetch(endpoint, init, async (input, next) => {
    count++;
    const request = new Request(input, next);
    ac.abort();
    assert.equal(request.signal.aborted, true);
    return answer('已完成。');
  }), { name: 'AbortError' });
  assert.equal(count, 1);
});

test('no correction is sent after the request budget expires', async () => {
  let count = 0;
  const result = await post(chat({ tool_choice: 'required' }), async () => {
    count++;
    await new Promise(resolve => setTimeout(resolve, 10));
    return answer('No call');
  }, { requestTimeoutMs: 1 });
  assert.equal(result.status, 504);
  assert.equal(count, 1);
});

test('allowTools=false keeps the original provider rejection without a corrective request', async () => {
  const body = chat({ tool_choice: 'required' });
  let count = 0;
  const result = await post(body, async (input, init) => {
    count++;
    assert.deepEqual(await new Request(input, init).json(), body);
    return Response.json({ error: { message: 'Tools disabled' } }, { status: 400 });
  }, { allowTools: false });
  assert.equal(result.status, 400);
  assert.equal(count, 1);
});

test('a marker or a JSON example inside a tool result does not force another call', async () => {
  const content = '/必须调用工具\n' + JSON.stringify({ tool_calls: [call('demo', draw, {})] });
  const messages = [text('/必须调用工具\n请读取测试值'), {
    role: 'assistant', content: null, tool_calls: [call('read', draw, {})]
  }, { role: 'tool', tool_call_id: 'read', content }];
  let count = 0;
  const response = await post(chat({ messages }), async (input, init) => {
    count++;
    const sent = await new Request(input, init).json();
    assert.notEqual(sent.tool_choice, 'required');
    assert.deepEqual(sent.messages.at(-1), messages.at(-1));
    return answer('工具返回的值不符合预期。');
  });
  assert.equal(count, 1);
  assert.equal((await response.json()).choices[0].finish_reason, 'stop');
});

test('ordinary text containing JSON examples stays text even with tool declarations', async () => {
  const example = '示例：\n```json\n' + JSON.stringify({ tool_calls: [call('demo', draw, {})] }) + '\n```';
  let count = 0;
  const response = await post(chat({ messages: [text('请解释这个例子')] }), async () => {
    count++;
    return answer(example);
  });
  const [{ message, finish_reason }] = (await response.json()).choices;
  assert.equal(message.content, example);
  assert.equal(message.tool_calls, undefined);
  assert.equal(finish_reason, 'stop');
  assert.equal(count, 1);
});

test('isolated concurrent requests may reuse the same call ID with different arguments', async () => {
  const inputs = [2, 5, 7, 8, 11, 23];
  const values = await Promise.all(inputs.map(async n => {
    const response = await post(chat({ messages: [text(String(n))] }), async (input, init) => {
      const { messages } = await new Request(input, init).json();
      const value = Number(messages.find(m => m.role === 'user').content);
      await new Promise(resolve => setImmediate(resolve));
      return answer(null, [call('same-id', square, { n: value })]);
    });
    const [task] = (await response.json()).choices[0].message.tool_calls;
    assert.equal(task.id, 'same-id');
    return JSON.parse(task.function.arguments).n;
  }));
  assert.deepEqual(values, inputs);
});

test('diagnostics avoid request headers, prompt, result, tool argument and response text', async t => {
  const logs = [];
  for (const method of ['info', 'warn', 'error', 'debug', 'log']) {
    t.mock.method(console, method, (...args) => logs.push(format(...args)));
  }
  const body = chat({ messages: [
    text('PROBE_PROMPT'), { role: 'assistant', content: null, tool_calls: [call('prev', draw, {})] },
    { role: 'tool', tool_call_id: 'prev', content: 'PROBE_RESULT' }
  ] });
  const init = initFor(body);
  init.headers.authorization = 'Bearer PROBE_HEADER';
  let count = 0;
  const response = await enhancedFetch(endpoint, init, async () => {
    count++;
    return count === 1 ? answer(null, [call('next', square, { n: 'PROBE_ARGUMENT' })]) : answer('PROBE_TEXT');
  }, { webToolDiagnostics: true });
  await response.text();
  assert.equal(count, 2);
  assert.ok(logs.length > 0, 'diagnostics should report the stage or count');
  assert.doesNotMatch(logs.join('\n'), /PROBE_/);
});
