// A save that storage refuses must not change the saved settings the options
// page builds the next save on (#4). Runs the real settings.js and options.js
// in a VM with a fake DOM and a synthetic storage whose writes can succeed,
// fail or wait. No browser, real storage or extension API is used.
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { createContext, runInContext } from 'node:vm';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const sourceRoot = process.argv[2] || join(here, '..', 'src', 'extension');
const sources = ['settings.js', 'options.js'].map((name) => readFileSync(join(sourceRoot, name), 'utf8'));
const flush = () => new Promise((resolve) => setImmediate(resolve));
// Handlers that reject are recorded instead of stopping the test, so the
// assertions below report what the page did. Each case also checks that none
// rejected: a browser drops such a rejection without telling the user.
const rejections = [];
const settle = (promise) => Promise.resolve(promise).catch((error) => { rejections.push(error); });

class Element {
  constructor() {
    this.value = '';
    this.checked = false;
    this.textContent = '';
    this.hidden = false;
    this.disabled = false;
    this.dataset = {};
    this.listeners = new Map();
    this.children = [];
    this.selectors = new Map();
    this.classList = { contains: () => false };
  }
  addEventListener(event, handler) { this.listeners.set(event, handler); }
  async dispatch(event) {
    const handler = this.listeners.get(event);
    if (!handler) throw new Error('missing synthetic event ' + event);
    await settle(handler({ target: this }));
  }
  querySelector(selector) {
    if (!this.selectors.has(selector)) this.selectors.set(selector, new Element());
    return this.selectors.get(selector);
  }
  appendChild(child) { this.children.push(child); }
  cloneNode() { return new Element(); }
  getAttribute() { return ''; }
  set innerHTML(_value) { this.children = []; }
}

function fixture(kind) {
  const original = {
    schemaVersion: 2,
    enabled: false,
    containerRule: { enabled: true, template: '[Stored synthetic] ' },
    urlRulesEnabled: true,
    urlRules: [{ id: 'saved-synthetic-rule', enabled: true, match: 'https://example.test/*', template: '[Saved] ' }],
  };
  const stored = structuredClone(original);
  // 'ok' writes at once, 'fail' refuses, 'defer' waits for release().
  let mode = 'ok';
  let attempts = 0;
  let messages = 0;
  const waiting = [];
  const api = { runtime: {}, i18n: { getMessage: (name) => name }, storage: { local: {} } };
  api.permissions = { request: (_request, callback) => (callback ? callback(true) : Promise.resolve(true)) };
  const write = (value) => {
    attempts++;
    const snapshot = structuredClone(value);
    const apply = () => Object.assign(stored, snapshot);
    if (mode === 'ok') return { now: true, apply };
    if (mode === 'fail') return { now: true, error: new Error('synthetic storage write failure') };
    return { now: false, apply };
  };
  if (kind === 'browser') {
    api.storage.local.get = async () => structuredClone(stored);
    api.storage.local.set = (value) => {
      const result = write(value);
      if (result.error) return Promise.reject(result.error);
      if (result.now) {
        result.apply();
        return Promise.resolve();
      }
      return new Promise((resolve, reject) => waiting.push({ apply: result.apply, resolve, reject }));
    };
    api.runtime.sendMessage = async () => { messages++; };
  } else {
    api.storage.local.get = (_keys, callback) => callback(structuredClone(stored));
    api.storage.local.set = (value, callback) => {
      const result = write(value);
      const finish = (error) => {
        if (error) api.runtime.lastError = { message: error.message };
        try { callback(); } finally { delete api.runtime.lastError; }
      };
      if (result.error) return finish(result.error);
      if (result.now) {
        result.apply();
        return finish();
      }
      waiting.push({ apply: result.apply, resolve: () => finish(), reject: (error) => finish(error) });
    };
    api.runtime.sendMessage = (_message, callback) => { messages++; callback(); };
  }
  const elements = new Map();
  const documentListeners = new Map();
  const document = {
    title: '',
    getElementById(id) {
      if (!elements.has(id)) elements.set(id, new Element());
      return elements.get(id);
    },
    querySelectorAll() { return []; },
    addEventListener(event, handler) { documentListeners.set(event, handler); },
  };
  document.getElementById('ruleTemplate').content = { firstElementChild: new Element() };
  // options.html starts the save-again button hidden.
  document.getElementById('retrySave').hidden = true;
  const context = createContext({ document, [kind]: api, URL, console, setTimeout: () => 0, clearTimeout: () => {} });
  for (const source of sources) runInContext(source, context);
  const el = (id) => document.getElementById(id);
  return {
    context,
    stored,
    el,
    setMode(next) { mode = next; },
    counts: () => ({ attempts, messages, waiting: waiting.length }),
    async start() { documentListeners.get('DOMContentLoaded')(); await flush(); },
    // The saved settings the page builds the next save on.
    saved: () => JSON.parse(runInContext('JSON.stringify(currentSettings)', context)),
    run: (expression) => settle(runInContext(expression, context)),
    row(id) { const row = new Element(); row.dataset.ruleId = id; return row; },
    // Finishes waiting writes (one with `once`), including any that the
    // finished ones start.
    async release({ fail = false, newestFirst = false, once = false } = {}) {
      while (waiting.length) {
        const next = newestFirst ? waiting.pop() : waiting.shift();
        if (fail) next.reject(new Error('synthetic storage write failure'));
        else {
          next.apply();
          next.resolve();
        }
        await flush();
        if (once) return;
      }
    },
  };
}

// Starts a handler without awaiting it, the way a second click arrives while
// the first save is still waiting for storage.
const fire = async (f, id, event) => { void f.el(id).dispatch(event); await flush(); };
const fireExpression = async (f, expression) => { void f.run(expression); await flush(); };
// Each case runs on its own fixture; a failed case is reported and the next
// one still runs.
const failures = [];
let cases = 0;
const check = async (kind, name, body) => {
  cases++;
  try {
    await body();
  } catch (error) {
    rejections.splice(0);
    failures.push(`${kind}: ${name}: ${error.message.split('\n')[0]}`);
  }
};
const noRejections = (kind) => assert.deepEqual(rejections.splice(0).map(String), [], `${kind}: no handler rejected`);

for (const kind of ['browser', 'chrome']) {
  await check(kind, 'successful save', async () => {
    // A successful save updates storage, the saved settings and the background.
    const f = fixture(kind);
    await f.start();
    f.el('enabled').checked = true;
    await f.el('enabled').dispatch('change');
    assert.equal(f.stored.enabled, true, `${kind}: stored`);
    assert.equal(f.saved().enabled, true, `${kind}: saved settings`);
    assert.equal(f.counts().messages, 1, `${kind}: background told once`);
    assert.equal(f.el('status').textContent, 'optionsSaved');
    assert.equal(f.el('retrySave').hidden, true);
    noRejections(kind);
  });
  await check(kind, 'refused save, then save again', async () => {
    // A refused write keeps the saved settings and the background as they
    // were, keeps the edit on the page and offers to save it again.
    const f = fixture(kind);
    await f.start();
    f.setMode('fail');
    f.el('enabled').checked = true;
    await f.el('enabled').dispatch('change');
    assert.equal(f.counts().attempts, 1, `${kind}: the write was attempted`);
    assert.equal(f.stored.enabled, false, `${kind}: storage unchanged`);
    assert.equal(f.saved().enabled, false, `${kind}: saved settings unchanged after a refused write`);
    assert.equal(f.counts().messages, 0, `${kind}: background not told`);
    assert.equal(f.el('enabled').checked, true, `${kind}: the edit stays on the page`);
    assert.equal(f.el('status').textContent, 'optionsSaveError');
    assert.equal(f.el('status').dataset.kind, 'error');
    assert.equal(f.el('retrySave').hidden, false, `${kind}: save again is offered`);

    f.setMode('ok');
    await f.el('retrySave').dispatch('click');
    assert.equal(f.stored.enabled, true, `${kind}: save again writes the edit`);
    assert.equal(f.saved().enabled, true);
    assert.equal(f.counts().messages, 1);
    assert.equal(f.el('status').textContent, 'optionsSaved');
    assert.equal(f.el('retrySave').hidden, true);
    noRejections(kind);
  });
  await check(kind, 'another edit after a refused delete', async () => {
    // After a refused delete, another edit is saved on top of the stored
    // rules: the rule whose deletion failed is still there.
    const f = fixture(kind);
    await f.start();
    f.setMode('fail');
    f.context.syntheticRow = f.row('saved-synthetic-rule');
    await f.run('deleteRule(syntheticRow)');
    assert.equal(f.saved().urlRules.length, 1, `${kind}: saved rules unchanged after a refused delete`);
    f.setMode('ok');
    f.el('urlRulesEnabled').checked = false;
    await f.el('urlRulesEnabled').dispatch('change');
    assert.equal(f.stored.urlRulesEnabled, false, `${kind}: the later edit is saved`);
    assert.deepEqual(f.stored.urlRules.map((rule) => rule.id), ['saved-synthetic-rule'], `${kind}: the refused delete is not saved by the later edit`);
    assert.equal(f.el('retrySave').hidden, true, `${kind}: a later successful save clears save again`);
    noRejections(kind);
  });
  await check(kind, 'refused new rule, then save again', async () => {
    // A refused new rule keeps what was typed; saving it again adds the rule
    // once and then clears the inputs.
    const f = fixture(kind);
    await f.start();
    f.setMode('fail');
    f.el('newRuleMatch').value = 'https://second.example.test/*';
    f.el('newRuleTemplate').value = '[New] ';
    await f.el('addRule').dispatch('click');
    assert.equal(f.stored.urlRules.length, 1);
    assert.equal(f.el('newRuleMatch').value, 'https://second.example.test/*', `${kind}: typed pattern kept`);
    assert.equal(f.el('newRuleTemplate').value, '[New] ', `${kind}: typed template kept`);
    f.setMode('ok');
    await f.el('retrySave').dispatch('click');
    assert.deepEqual(f.stored.urlRules.map((rule) => rule.match), ['https://example.test/*', 'https://second.example.test/*']);
    assert.equal(f.el('newRuleMatch').value, '', `${kind}: inputs cleared after the rule is saved`);
    assert.equal(f.el('newRuleTemplate').value, '');
    noRejections(kind);
  });
  await check(kind, 'two saves, the later write finishing first', async () => {
    // Two saves in a row: the second waits for the first and is built on
    // it, so a write that finishes late cannot undo the other one.
    const f = fixture(kind);
    await f.start();
    f.setMode('defer');
    f.context.syntheticRow = f.row('saved-synthetic-rule');
    await fireExpression(f, 'deleteRule(syntheticRow)');
    f.el('enabled').checked = true;
    await fire(f, 'enabled', 'change');
    await f.release({ newestFirst: true });
    await flush();
    assert.equal(f.counts().attempts, 2, `${kind}: both saves were written`);
    assert.equal(f.stored.enabled, true, `${kind}: the second save is kept`);
    assert.deepEqual(f.stored.urlRules, [], `${kind}: the first save is kept`);
    assert.deepEqual(f.saved().urlRules, []);
    assert.equal(f.saved().enabled, true);
    noRejections(kind);
  });
  await check(kind, 'two saves, the first refused', async () => {
    // The first of two saves is refused: the second is saved without it.
    const f = fixture(kind);
    await f.start();
    f.setMode('defer');
    f.context.syntheticRow = f.row('saved-synthetic-rule');
    await fireExpression(f, 'deleteRule(syntheticRow)');
    f.el('enabled').checked = true;
    await fire(f, 'enabled', 'change');
    assert.equal(f.counts().waiting, 1, `${kind}: the second save waits for the first`);
    await f.release({ fail: true, once: true });
    f.setMode('ok');
    await f.release();
    await flush();
    assert.equal(f.stored.enabled, true, `${kind}: the second save is written`);
    assert.deepEqual(f.stored.urlRules.map((rule) => rule.id), ['saved-synthetic-rule'], `${kind}: the refused delete is not written by the second save`);
    noRejections(kind);
  });
  await check(kind, 'reload after a refused save', async () => {
    // Loading the page again after a refused write shows what is stored.
    const f = fixture(kind);
    await f.start();
    f.setMode('fail');
    f.el('containerTemplate').value = '[Not saved] ';
    await f.el('containerTemplate').dispatch('change');
    f.setMode('ok');
    await f.run('load()');
    await flush();
    assert.equal(f.el('containerTemplate').value, '[Stored synthetic] ', `${kind}: reload shows the stored template`);
    assert.equal(f.saved().containerRule.template, '[Stored synthetic] ');
    assert.equal(f.el('retrySave').hidden, true, `${kind}: reload drops the unsaved edit`);
    assert.equal(f.counts().messages, 0);
    noRejections(kind);
  });
}
if (failures.length) {
  console.error(failures.join('\n'));
  throw new Error(`${failures.length} of ${cases} cases failed`);
}
console.log('Passed: save success, refused save and save again, edits after a refused save, two saves in a row (the later write finishing first, and the first refused), and reload, for the browser and chrome APIs.');
