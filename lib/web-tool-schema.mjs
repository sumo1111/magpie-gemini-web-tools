import { Ajv, Ajv2019, Ajv2020, formats } from './web-tool-validator.mjs';

// Keep the schema and compiled predicate alive only for the lifetime of the
// request. Never register a client-supplied $id in a shared validator.
const predicates = new WeakMap();
function reject(code, retryable) {
  throw Object.assign(new Error(code), {code, retryable});
}

export function validateArgs(args, schema) {
  let validate = predicates.get(schema);
  if (!validate) {
    try {
      const version = schema.$schema;
      const Validator = version?.includes('2020-12') ? Ajv2020 :
        version?.includes('2019-09') ? Ajv2019 : Ajv;
      const ajv = new Validator({
        strictSchema: true, strictTypes: false, strictTuples: false, logger: false,
        ownProperties: true, allowMatchingProperties: true, addUsedSchema: false
      });
      formats(ajv);
      validate = ajv.compile(schema);
      if (validate.$async) reject('unsupported_tool_schema', false);
      predicates.set(schema, validate);
    } catch {
      reject('unsupported_tool_schema', false);
    }
  }
  let valid;
  try { valid = validate(args); }
  catch { reject('unsupported_tool_schema', false); }
  if (!valid) reject('invalid_arguments', true);
}
