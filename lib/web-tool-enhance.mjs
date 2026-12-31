import { makeOpenAIError } from './backend-config.mjs';
import { prepare, repairBody } from './web-tool-request.mjs';
import { validateResponse, validateSimulation } from './web-tool-response.mjs';
import { simulate } from './web-simulation.mjs';

const guidance = {
  missing_tool_call: 'The model returned no required tool call. Check the enabled tools or try again.',
  unsupported_tool_schema: 'The selected tool has a schema that could not be validated.',
  invalid_arguments: 'Tool arguments did not match the declared schema.',
  duplicate_call_id: 'A repeated call ID was rejected. Check the tool history.',
  incomplete_stream: 'The Web response stream ended before completion.',
  tools_forbidden: 'The model requested a tool while tool_choice was none.'
};

export async function enhancedFetch(input, init, forward, options = {}) {
  const passthrough = () => forward(input, init);
  if (options.webToolEnhancement === false || options.allowTools === false) return passthrough();
  const url = input instanceof Request ? input.url : String(input);
  const method = init?.method ?? input?.method ?? 'GET';
  if (method.toUpperCase() !== 'POST' || !url.endsWith('/chat/completions')) return passthrough();

  const started = Date.now();
  const log = (stage, count, attempt = 0) => {
    if (options.webToolDiagnostics) console.info('[gemini-web/tools]', {
      stage, count, attempt, ms: Date.now() - started
    });
  };
  let req;
  try { req = new Request(input, init); }
  catch { return passthrough(); }
  const signal = init?.signal ?? req.signal;
  signal.throwIfAborted();
  let raw, body;
  try {
    raw = await req.text();
    body = JSON.parse(raw);
  } catch {
    signal.throwIfAborted();
    return makeOpenAIError(400, 'Invalid JSON request body');
  }
  const headers = new Headers(req.headers);
  headers.delete('content-length');
  const send = (text, jsonOnly=false) => {
    const outgoing = new Headers(headers);
    if (jsonOnly) outgoing.set('accept','application/json');
    return forward(req.url, {method: req.method, headers:outgoing, body:text, signal});
  };
  let plan;
  try { plan = prepare(body); }
  catch (error) {
    log('invalid_request', 0);
    return makeOpenAIError(400, error instanceof TypeError ? 'Invalid tool request' : error.message);
  }
  if (!plan) {
    log('passthrough', 0);
    return send(raw);
  }
  let payload = plan.body;
  let simulation;
  for (let attempt = 1; ; attempt++) {
    signal.throwIfAborted();
    log('send', plan.tools.size, attempt);
    const response = await send(JSON.stringify(payload), !!simulation);
    if (signal.aborted) {
      await response.body?.cancel().catch(() => {});
      signal.throwIfAborted();
    }
    if (!response.ok) return response;
    try {
      const checked = simulation
        ? await validateSimulation(response, plan, simulation, signal)
        : await validateResponse(response, plan, signal);
      signal.throwIfAborted();
      log('deliver', plan.tools.size, attempt);
      return checked;
    } catch (error) {
      signal.throwIfAborted();
      const code = /^[a-z_]+$/.test(error?.code) ? error.code : 'invalid_response';
      log(code, plan.tools.size, attempt);
      const remaining = (options.requestTimeoutMs ?? 570000) - (Date.now() - started);
      if (error.name === 'TimeoutError' || (error.retryable && remaining <= 0)) {
        return makeOpenAIError(504, 'Gemini Web tool request timed out');
      }
      // GWM may persist fixed model requests even without an explicit session.
      const saved = options.gwm || !!plan.body.session_id || ['regular','task'].includes(plan.body.mode) ||
        /-regular(?:-|$)/.test(plan.body.model) || headers.has('x-gw-session-id') ||
        headers.has('x-gw-session') || response.headers.has('x-gw-session-id');
      if (attempt === 2 && options.webToolSimulation === true && plan.required &&
          !plan.none && !plan.body.response_format && !saved &&
          error.retryable && ['missing_tool_call','invalid_arguments','legacy_function_call'].includes(code)) {
        simulation = simulate(plan.source);
        payload = simulation.body;
        continue;
      }
      if (!error.retryable || attempt !== 1 || plan.none || saved) {
        return makeOpenAIError(code === 'unsupported_tool_schema' ? 400 : 502,
          'Gemini Web [' + code + '] ' + (guidance[code] ?? 'Tool response rejected. No call was delivered.'));
      }
      payload = repairBody(plan, code);
    }
  }
}
