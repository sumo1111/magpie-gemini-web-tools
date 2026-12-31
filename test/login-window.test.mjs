import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventEmitter } from 'node:events';
import { AIStudioPlugin } from '../index.mjs';
import { createStudioAuthMethods } from '../lib/studio/signin.mjs';
import { createAuthMethods } from '../lib/web-auth.mjs';
import { openLoginWindow, windowPlan, profileSlot } from '../lib/login-window.mjs';

function temporary(t) {
  const home = mkdtempSync(join(tmpdir(), 'magpie-windows-'));
  const prev = process.env.AI_STUDIO_DATA_DIR;
  process.env.AI_STUDIO_DATA_DIR = join(home, 'studio');
  t.after(() => {
    if (prev === undefined) delete process.env.AI_STUDIO_DATA_DIR;
    else process.env.AI_STUDIO_DATA_DIR = prev;
    rmSync(home, { recursive: true, force: true });
  });
  return home;
}

test('different accounts have different persistent profiles and a fixed Gemini destination', async t => {
  const home = temporary(t);
  const deps = { home, candidates: [process.execPath] };
  const plan = windowPlan('', 0, deps);
  assert.equal(plan.dir, windowPlan(1, 0, deps).dir);
  assert.notEqual(plan.dir, windowPlan(2, 0, deps).dir);
  assert.equal(windowPlan(3, 2, deps).args.at(-1), 'https://gemini.google.com/u/2/app');
  assert.throws(() => windowPlan(1, -2, deps));
  assert.throws(() => windowPlan(1, 0, { candidates: [] }));
  for (const slot of ['0','100','../1','5 --arg','C:/Users','a@b.com']) assert.throws(() => profileSlot(slot));
  let calls = 0;
  const spawn = (file, args, opts) => {
    calls++;
    assert.equal(file, process.execPath);
    assert.deepEqual(args, plan.args);
    assert.equal(opts.shell, false);
    assert.equal(args[0], '--user-data-dir=' + plan.dir);
    assert.equal(args.at(-1), 'https://gemini.google.com/app');
    assert.doesNotMatch(args.join(' '), /remote-debugging|incognito|cookie|password/i);
    const child = Object.assign(new EventEmitter(), { unref() {} });
    queueMicrotask(() => child.emit('spawn'));
    return child;
  };
  await openLoginWindow(1, 0, { ...deps, spawn });
  assert.equal(calls, 1);
  assert.ok(existsSync(plan.dir));
});

test('Web opens only on explicit login, no duplicate default browser, no automatic success', async () => {
  const events = [];
  const options = { input: {}, opts: { openBrowser: true }, inContainer: false,
    launch: async (...args) => events.push(args), start: async () => { events.push('start'); } };
  const [browser, manual] = createAuthMethods(options);
  assert.equal(browser.ask({}).key, 'profile');
  assert.deepEqual(events, []);
  const flow = await browser.authorize({ profile:'3', authuser:'2' });
  assert.deepEqual(events, [['3',2], 'start']);
  assert.equal(flow.url, '');
  assert.equal(flow.opened, true);
  assert.equal(flow.method, 'code');
  assert.match(flow.instructions, /3/);
  assert.equal((await manual.authorize({})).url, '');
  assert.equal(events.length, 3);
  assert.equal(createAuthMethods({...options,inContainer:true})[0].label, manual.label);
  assert.equal(createAuthMethods({...options,opts:{openBrowser:false}})[0].label, manual.label);
});

test('Web cancellation, invalid input and browser failures never start binding', async () => {
  let starts = 0;
  const [browser] = createAuthMethods({ input:{}, opts:{openBrowser:true}, inContainer:false,
    launch:async () => { throw Error('cannot launch'); }, start:async () => { starts++; } });
  await assert.rejects(browser.authorize({}, { signal:AbortSignal.abort() }), /abort/i);
  await assert.rejects(browser.authorize({profile:'..'}));
  await assert.rejects(browser.authorize({authuser:'10'}));
  await assert.rejects(browser.authorize({}), /cannot launch/);
  assert.equal(starts, 0);
});

test('Studio is standalone and can be disabled without touching Web', async t => {
  const home = temporary(t);
  assert.deepEqual(await AIStudioPlugin({}, {studioEnabled:false}), {});
  const instance = await AIStudioPlugin({directory:home},{allowTools:false,webToolEnhancement:false});
  assert.equal(instance.auth.provider, 'ai-studio');
  assert.equal(instance.provider.id, 'ai-studio');
  const cfg = {provider:{'gemini-web':{unchanged:true}}};
  await instance.config(cfg);
  assert.deepEqual(cfg.provider['gemini-web'],{unchanged:true});
  assert.ok(!existsSync(join(home,'plugins.json')));
});

test('Studio desktop uses its own browser for new and expired accounts only', async t => {
  temporary(t);
  const launched = [];
  const local = { apiKey:'test', baseURL:'http://127.0.0.1:2048/v1' };
  const deps = { inContainer:false, ensureStudio:async () => local,
    studioAccounts:async () => [{id:'existing'}, {id:'expired',state:'auth_required'}],
    studioLogin:async (_,id) => { launched.push(id); return {id:id || 'new',enabled:true}; } };
  const [browser] = createStudioAuthMethods({}, {}, deps);
  assert.match(browser.labels.zh,/独立窗口/);
  const cancelled = await browser.authorize({account:'+new'});
  assert.equal((await cancelled.callback(undefined, { signal:AbortSignal.abort() })).type, 'failed');
  assert.deepEqual(launched,[]);
  for (const account of ['+new','existing','expired']) {
    const flow = await browser.authorize({account});
    assert.equal(flow.url, '');
    assert.equal(flow.method,'auto');
    const result = await flow.callback();
    assert.equal(result.type,'success');
    assert.equal(result.metadata.account,account === '+new' ? 'new' : account);
  }
  assert.deepEqual(launched,[null,'expired']);
  const [bad] = createStudioAuthMethods({}, {}, {...deps,studioLogin:async () => ({id:'other'})});
  assert.equal((await (await bad.authorize({account:'expired'})).callback()).type,'failed');
  assert.notEqual(createStudioAuthMethods({}, {}, {inContainer:true})[0].label,browser.label);
});
