import { validateArgs } from './web-tool-schema.mjs';

const MAX_BYTES = 8 * 1024 * 1024;
const MAX_EVENTS = 65536;
const MAX_CALLS = 256;
const encoder = new TextEncoder();
const isObject = v => v !== null && typeof v === 'object' && !Array.isArray(v);

function fail(code, retryable = false) {
  throw Object.assign(new Error(code), {code, retryable});
}

// JSON.parse alone silently chooses the last value of a duplicate key. Reject
// ambiguous inputs before returning any call, including escaped key aliases.
function parse(text, code, retryable = false) {
  let value;
  try { value = JSON.parse(text); } catch { fail(code, retryable); }
  const stack = [];
  for (const match of text.matchAll(/"(?:[^"\\]|\\.)*"\s*:?|[{}\[\]]/g)) {
    const token = match[0];
    if (token === '{' || token === '[') {
      if (stack.length >= 128) fail('response_too_deep');
      stack.push(token === '{' ? new Set() : null);
    } else if (token === '}' || token === ']') {
      stack.pop();
    } else if (token.endsWith(':')) {
      const key = JSON.parse(token.slice(0,-1));
      const keys = stack.at(-1);
      if (keys.has(key)) fail(code, retryable);
      keys.add(key);
    }
  }
  return value;
}

function parameters(raw, schema) {
  let args = raw;
  let text;
  // A backend can send an object, a JSON string or a twice-encoded object.
  // Never invent absent arguments, close truncated syntax, or infer values.
  for (let i = 0; i < 2 && typeof args === 'string'; i++) {
    text = args.trim();
    args = parse(text, 'invalid_arguments', true);
  }
  if (!isObject(args)) fail('invalid_arguments', true);
  // Do not silently round integer identifiers or turn Infinity into null.
  const checkNumbers = value => {
    if (typeof value === 'number' &&
      (!Number.isFinite(value) || (Number.isInteger(value) && !Number.isSafeInteger(value)))) {
      fail('invalid_arguments', true);
    }
    if (value && typeof value === 'object') Object.values(value).forEach(checkNumbers);
  };
  checkNumbers(args);
  validateArgs(args, schema);
  return text ?? JSON.stringify(args);
}

function verified(calls, finish, plan) {
  if (!Array.isArray(calls) || calls.length > MAX_CALLS) fail('invalid_tool_calls', true);
  if (finish === 'content_filter' || finish === 'length') {
    if (calls.length || plan.required) fail('incomplete_response');
    return [];
  }
  if (finish !== 'stop' && finish !== 'tool_calls') fail('incomplete_response');
  if (!calls.length) {
    if (plan.required || plan.forced || finish === 'tool_calls') fail('missing_tool_call', true);
    return [];
  }
  if (plan.none) fail('tools_forbidden');
  if (plan.parallel === false && calls.length > 1) fail('parallel_calls_forbidden', true);
  const seen = new Set(plan.usedIds);
  return calls.map(call => {
    if (!isObject(call) || (call.type != null && call.type !== 'function')) fail('invalid_tool_call', true);
    const name = call.function?.name;
    if (typeof name !== 'string' || !plan.tools.has(name)) fail('unknown_tool', true);
    if (plan.forced && name !== plan.forced) fail('wrong_tool', true);
    const id = call.id == null || call.id === '' ? 'call_' + crypto.randomUUID() : call.id;
    if (typeof id !== 'string' || !id.trim() || id.length > 256 || /[\x00-\x1f\x7f]/.test(id)) fail('invalid_call_id', true);
    if (seen.has(id)) fail('duplicate_call_id');
    seen.add(id);
    return {id, type:'function', function:{name, arguments:parameters(call.function.arguments, plan.tools.get(name))}};
  });
}

function validMessage(msg) {
  if (!isObject(msg) || (msg.role != null && msg.role !== 'assistant')) fail('invalid_message');
  if (msg.function_call != null) fail('legacy_function_call', true);
}

function checkJSON(text, plan) {
  const body = parse(text, 'invalid_response');
  if (body?.error) fail('upstream_error');
  if (!Array.isArray(body?.choices) || body.choices.length !== 1) fail('invalid_choices');
  const choice = body.choices[0];
  const message = choice?.message;
  validMessage(message);
  if ((choice.index ?? 0) !== 0 || choice.delta != null) fail('invalid_choice');
  if (message.refusal && (message.tool_calls?.length || plan.required)) fail('refusal');
  const calls = verified(message.tool_calls ?? [], choice.finish_reason, plan);
  if (calls.length) {
    message.tool_calls = calls;
    choice.finish_reason = 'tool_calls';
  }
  return JSON.stringify(body);
}

// A canceled reader must wake up a pending read even if the backend is idle.
async function* pieces(body, signal) {
  const reader = body.getReader();
  const abort = () => { reader.cancel(signal.reason).catch(() => {}); };
  signal.addEventListener('abort', abort, {once:true});
  const decoder = new TextDecoder('utf-8', {fatal:true});
  let size = 0;
  try {
    while (true) {
      signal.throwIfAborted();
      const {value, done} = await reader.read();
      signal.throwIfAborted();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_BYTES) fail('response_too_large');
      yield decoder.decode(value, {stream:true});
    }
    const tail = decoder.decode();
    if (tail) yield tail;
  } finally {
    signal.removeEventListener('abort', abort);
    abort();
    reader.releaseLock();
  }
}

async function* events(body, signal) {
  let pending = '';
  let count = 0;
  function data(block) {
    if (++count > MAX_EVENTS) fail('too_many_events');
    const lines = [];
    for (const line of block.split(/\r?\n/)) {
      if (/^event:\s*error\s*$/.test(line)) fail('upstream_error');
      if (line.startsWith('data:')) lines.push(line.slice(5).trimStart());
    }
    return lines.join('\n').trim();
  }
  for await (const piece of pieces(body, signal)) {
    const blocks = (pending + piece).split(/\r?\n\r?\n/);
    pending = blocks.pop();
    for (const block of blocks) {
      const value = data(block);
      if (value) yield value;
    }
  }
  if (pending.trim()) {
    const value = data(pending);
    if (value) yield value;
  }
}

function accumulate(parts, deltas) {
  if (!Array.isArray(deltas)) fail('invalid_tool_calls', true);
  for (const item of deltas) {
    if (!isObject(item) || (item.type != null && item.type !== 'function')) fail('invalid_tool_call', true);
    const index = item.index ?? (deltas.length === 1 ? 0 : -1);
    if (!Number.isInteger(index) || index < 0 || index >= MAX_CALLS) fail('invalid_call_index');
    const call = parts[index] ??= {function:{name:'', arguments:''}};
    if (item.id != null && item.id !== '') {
      if (call.id != null && item.id !== call.id) fail('conflicting_call_id');
      call.id = item.id;
    }
    if (item.function == null) continue;
    if (!isObject(item.function)) fail('invalid_tool_call', true);
    for (const key of ['name','arguments']) {
      const v = item.function[key];
      if (v == null) continue;
      if (key === 'arguments' && isObject(v) && call.function.arguments === '') {
        call.function.arguments = v;
        continue;
      }
      if (typeof call.function[key] !== 'string') fail('invalid_tool_fragment', true);
      if (typeof v !== 'string') fail('invalid_tool_fragment', true);
      call.function[key] += v;
    }
  }
}

const encode = body => encoder.encode('data: ' + JSON.stringify(body) + '\n\n');

// Only plain text can commit an auto-mode response before the terminal marker.
// Withhold every call fragment, finish and usage tail until validation succeeds.
async function* checkedEvents(body, plan, signal) {
  const parts = [];
  let buffered = [];
  let live = false;
  let final;
  let done = false;
  for await (const data of events(body, signal)) {
    if (data === '[DONE]') { done = true; break; }
    const chunk = parse(data, 'invalid_sse');
    if (chunk?.error) fail('upstream_error');
    if (!Array.isArray(chunk?.choices) || chunk.choices.length > 1) fail('invalid_choices');
    if (!chunk.choices.length) {
      buffered.push(chunk);
      continue;
    }
    const choice = chunk.choices[0];
    if (!isObject(choice) || (choice.index ?? 0) !== 0 || choice.message != null || final) fail('invalid_choice');
    const delta = choice.delta ??= {};
    validMessage(delta);
    if (delta.refusal && (plan.required || parts.length || delta.tool_calls?.length)) fail('refusal');
    if (delta.tool_calls != null) accumulate(parts, delta.tool_calls);
    delete delta.tool_calls;
    if (choice.finish_reason != null) {
      final = choice;
      buffered.push(chunk);
      continue;
    }
    if (!Object.keys(delta).length && !chunk.usage) continue;
    buffered.push(chunk);
    if (!plan.required && !plan.forced && !parts.length && typeof delta.content === 'string' && delta.content) live = true;
    if (live && !parts.length) {
      for (const held of buffered) yield encode(held);
      buffered = [];
    }
  }
  signal.throwIfAborted();
  if (!done || !final) fail('incomplete_stream');
  const calls = verified(Array.from(parts), final.finish_reason, plan);
  for (const held of buffered) {
    // Some clients stop reading as soon as they encounter finish_reason.
    // Keep usage and the finish on their original frame, after the call.
    if (calls.length && held.choices[0] === final) {
      const {usage: _usage, ...envelope} = held;
      const delta = {...final.delta, tool_calls:calls.map((call,index) => ({index, ...call}))};
      yield encode({...envelope, choices:[{index:0, delta, finish_reason:null}]});
      final.delta = {};
      final.finish_reason = 'tool_calls';
    }
    yield encode(held);
  }
  yield encoder.encode('data: [DONE]\n\n');
}

async function checkedStream(body, plan, signal) {
  const cancel = new AbortController();
  const joined = AbortSignal.any([signal, cancel.signal]);
  const iter = checkedEvents(body, plan, joined);
  // Pull the first publishable event here. Errors before this point can still
  // be handled by the caller's single correction attempt.
  const first = await iter.next();
  joined.throwIfAborted();
  return new ReadableStream({
    start(c) { c.enqueue(first.value); },
    async pull(c) {
      let result;
      try {
        joined.throwIfAborted();
        result = await iter.next();
        joined.throwIfAborted();
      } catch (error) {
        if (cancel.signal.aborted) return;
        if (signal.aborted) { c.error(signal.reason); return; }
        const code = /^[a-z_]+$/.test(error?.code) ? error.code : 'stream_error';
        c.enqueue(encode({error:{message:'Gemini Web: ' + code, type:'api_error', code}}));
        c.close();
        return;
      }
      if (result.done) c.close();
      else c.enqueue(result.value);
    },
    cancel(reason) { cancel.abort(reason); return iter.return(); }
  });
}

export async function validateResponse(res, plan, signal) {
  if (!res.ok) return res;
  signal ??= new AbortController().signal;
  if (!res.body) fail('empty_response');
  const headers = new Headers(res.headers);
  headers.delete('content-length');
  headers.delete('content-encoding');
  const type = (headers.get('content-type') || '').toLowerCase();
  let output;
  if (type.includes('text/event-stream')) {
    output = await checkedStream(res.body, plan, signal);
  } else {
    let text = '';
    for await (const piece of pieces(res.body, signal)) text += piece;
    output = checkJSON(text, plan);
    headers.set('content-type', 'application/json');
  }
  return new Response(output, {headers, status:res.status, statusText:res.statusText});
}

// A simulation is a separate non-streamed turn. Validate its entire response
// and the client policy before making even the first tool delta visible.
export async function validateSimulation(res, plan, protocol, signal) {
  if (!res.body) fail('empty_response');
  let raw = '';
  for await (const part of pieces(res.body, signal)) raw += part;
  const envelope = parse(raw, 'invalid_response');
  if (envelope.error) fail('upstream_error');
  let completion;
  try { completion = protocol.parse(envelope); }
  catch { fail('invalid_simulation'); }
  const checked = JSON.parse(checkJSON(JSON.stringify(completion), plan));
  checked.model ??= plan.body.model;
  checked.id ??= 'chatcmpl-' + crypto.randomUUID();
  checked.created ??= Math.floor(Date.now()/1000);
  if (!plan.body.stream) return Response.json(checked);
  const {choices, usage, ...meta} = checked;
  const {message, finish_reason} = choices[0];
  const delta = {...message};
  if (delta.tool_calls) delta.tool_calls = delta.tool_calls.map((item,index) => ({...item,index}));
  const frame = (data, reason, extra={}) => encode({...meta, object:'chat.completion.chunk',
    choices:[{index:0,delta:data,finish_reason:reason}], ...extra});
  const chunks = [frame(delta,null),frame({},finish_reason,usage ? {usage} : {}), encoder.encode('data: [DONE]\n\n')];
  return new Response(new Blob(chunks), {headers:{'content-type':'text/event-stream; charset=utf-8'}});
}
