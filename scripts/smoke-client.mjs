// Smoke test for the composer button component (no browser): simulates the
// uiSession selector-hook props and the click -> rewrite -> setDraft flow.
// Usage: node scripts/smoke-client.mjs

import { pathToFileURL } from 'node:url';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
let captured = null;
globalThis.window = { __ModuleLoader__: { load: (m) => (captured = m) } };
await import(pathToFileURL(path.join(here, '..', 'client.js')).href);

const setStateCalls = [];
const React = {
  createElement: (...a) => ({ el: a }),
  useState: (init) => [
    typeof init === 'function' ? init() : init,
    (v) => {
      setStateCalls.push(typeof v === 'function' ? 'fn' : v);
    },
  ],
  useRef: (v) => ({ current: v }),
  useEffect: () => {},
  useCallback: (fn) => fn,
};
let capturedComp = null;
const fakeCtx = {
  effect(fn) {
    const c = fn();
    return typeof c === 'function' ? c : () => {};
  },
  locale: {
    register: () => () => {},
    bind: () => (key) => key,
  },
  slots: {
    inject: (name, fn) => {
      fn();
      return () => {};
    },
    register: (opts, comp) => {
      capturedComp = comp;
      return () => {};
    },
  },
};
const api = captured.factory((n) => (n === 'react' ? React : null));
api.apply(fakeCtx);

let failures = 0;
const check = (name, cond, extra) => {
  if (cond) console.log('PASS', name);
  else {
    failures++;
    console.log('FAIL', name, extra === undefined ? '' : JSON.stringify(extra));
  }
};

check('component captured from slot registration', typeof capturedComp === 'function');

// --- scenario 1: selector-hook props, click rewrites draft ---
let setDraftCalled = null;
let fetchBody = null;
globalThis.fetch = async (url, init) => {
  fetchBody = JSON.parse(init.body);
  return { ok: true, json: async () => ({ ok: true, rewritten: 'REWRITTEN', passthrough: false }) };
};
const props1 = {
  sessionId: 's1',
  useInput: (sel) => sel({ draft: '你好世界', draftRev: 1 }), // selector-hook shape
  inputActions: {
    setDraft: (t) => {
      setDraftCalled = t;
    },
    persistDraft: () => {},
  },
};
const tree1 = capturedComp(props1);
check('renders without throwing', !!tree1);
const button1 = tree1.el[3]; // ['div', props, tip|null, button]
check('button element exists', button1 && button1.el && button1.el[0] === 'button');
await button1.el[1].onClick();
check('draft sent to rewrite route', fetchBody && fetchBody.draft === '你好世界', fetchBody);
check('rewritten text applied via setDraft', setDraftCalled === 'REWRITTEN', setDraftCalled);

// --- scenario 2: passthrough keeps original ---
setDraftCalled = null;
globalThis.fetch = async () => ({
  ok: true,
  json: async () => ({ ok: true, rewritten: '[PASS] 好的', passthrough: true }),
});
const tree2 = capturedComp(props1);
await tree2.el[3].el[1].onClick();
check('passthrough does not touch draft', setDraftCalled === null, setDraftCalled);

// --- scenario 3: no inputActions -> diagnostic tip mentions props ---
fetchBody = null;
globalThis.fetch = async (url, init) => {
  fetchBody = JSON.parse(init.body);
  return { ok: true, json: async () => ({ ok: true }) };
};
setStateCalls.length = 0;
const tree3 = capturedComp({ sessionId: 's3', useInput: (sel) => sel({ draft: 'x' }) });
await tree3.el[3].el[1].onClick();
check(
  'missing inputActions surfaces diagnostic',
  setStateCalls.some((v) => typeof v === 'string' && v.includes('tip.noActions') && v.includes('useInput')),
  setStateCalls
);
check('missing inputActions does not fetch', fetchBody === null, fetchBody);

// --- scenario 4: hook throws -> falls back to store shape ---
const props4 = {
  sessionId: 's4',
  useInput: () => {
    throw new Error('invalid hook call');
  },
  hooks: { input: { getSnapshot: () => ({ draft: 'from-store' }) } },
  inputActions: {
    setDraft: (t) => {
      setDraftCalled = t;
    },
  },
};
setDraftCalled = null;
fetchBody = null;
globalThis.fetch = async (url, init) => {
  fetchBody = JSON.parse(init.body);
  return { ok: true, json: async () => ({ ok: true, rewritten: 'REWRITTEN', passthrough: false }) };
};
const tree4 = capturedComp(props4);
await tree4.el[3].el[1].onClick();
check('store fallback reads draft', fetchBody && fetchBody.draft === 'from-store', fetchBody);

console.log(failures === 0 ? '\nALL PASS' : '\n' + failures + ' FAILURES');
process.exit(failures === 0 ? 0 : 1);
