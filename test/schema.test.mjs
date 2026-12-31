import test from 'node:test'
import assert from 'node:assert/strict'
import {validateArgs} from '../lib/web-tool-schema.mjs'
test('schema rejects unknown keywords, formats and remote refs without guessing',()=>{
 for(const schema of [{newConstraint:true},{$ref:'https://example.org/unknown'}, {format:'custom'}])
   assert.throws(()=>validateArgs({},schema),{code:'unsupported_tool_schema',retryable:false})
})
test('strict nested args, no coercion, defaults or inherited properties',()=>{
 const schema={type:'object',additionalProperties:false,required:['x'],properties:{x:{type:'integer',enum:[1,2]},y:{default:3}}}
 const obj={x:1}
 validateArgs(obj,schema)
 assert.deepEqual(obj,{x:1})
 for(const args of [{x:'1'},{x:3},{x:2,z:null},{},Object.create({x:1})])
   assert.throws(()=>validateArgs(args,schema),{code:'invalid_arguments',retryable:true})
})
test('modern schema with refs',()=>{
 const schema={$schema:'https://json-schema.org/draft/2020-12/schema',$defs:{x:{type:'integer'}},properties:{n:{$ref:'#/$defs/x'}}}
 validateArgs({n:1}, schema)
 assert.throws(()=>validateArgs({n:false},schema))
})
