import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import * as pkg from '../index.mjs';
import meta from '../package.json' with {type:'json'};

test('independent Web module serves only gemini-web and accepts existing provider auth',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'gemini-tools-dist-'));
  const prior=process.env.GEMINI_WEB_DATA_DIR;
  process.env.GEMINI_WEB_DATA_DIR=dir;
  t.after(()=>{
    if(prior===undefined)delete process.env.GEMINI_WEB_DATA_DIR;
    else process.env.GEMINI_WEB_DATA_DIR=prior;
    rmSync(dir,{recursive:true,force:true});
  });
  assert.equal(meta.name,'magpie-gemini-web-tools');
  assert.equal(pkg.default,pkg.GeminiWebPlugin);
  assert.equal(typeof pkg.AIStudioPlugin, 'function');
  const plugin=await pkg.default({directory:dir});
  const config={provider:{'ai-studio':{unchanged:true}}};
  await plugin.config(config);
  assert.deepEqual(config.provider['ai-studio'],{unchanged:true});
  assert.equal(config.provider['gemini-web'].name,'Gemini Web Tools');
  assert.equal(plugin.auth.provider,'gemini-web');
  assert.equal(plugin.provider.id,'gemini-web');
  const client=await plugin.auth.loader(async()=>({type:'api',key:'fixture',metadata:{baseURL:'http://127.0.0.1:12345/v1'}}));
  assert.equal(client.baseURL,'http://127.0.0.1:12345/v1');
  assert.equal(client.apiKey,'fixture');
  assert.equal(existsSync(join(dir,'plugins.json')),false);
});
