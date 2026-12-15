// Run with: node --test tests/interaction.test.cjs
// These tests exercise the page script and its registered events in a minimal DOM.
// Layout, SVG appearance and animation timing still require a real browser check.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { createTreeServer } = require('../server.js');

const html = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
const script = html.match(/<script>([\s\S]*?)<\/script>/)[1];
const exposedScript = script.replace(/\}\)\(\);\s*$/, `
  globalThis.__tree = {
    get state() { return S; },
    get action() { return activeAction; },
    get particles() { return PS; },
    act, commitAction, finishAction, cancelAction, render, frame, fx
  };
})();`);

function createHarness({ reducedMotion = false, savedState, baseUrl, protocol = 'file:', search = '' } = {}) {
  let now = 1800000000000;
  let timerId = 0;
  const timers = new Map();
  const storage = new Map();
  if (savedState) storage.set('lovers-tree-v1', JSON.stringify(savedState));
  const canvas = new Proxy({}, {
    get: (target, key) => key in target ? target[key] : () => {},
    set: (target, key, value) => { target[key] = value; return true; }
  });

  class Element {
    constructor(tag, attrs = {}) {
      this.tagName = tag.toUpperCase();
      this.attrs = attrs;
      this.children = [];
      this.parentNode = null;
      this.listeners = new Map();
      this.dataset = {};
      this.style = { setProperty(key, value) { this[key] = value; }, removeProperty(key) { delete this[key]; } };
      this.disabled = false;
      this.value = '';
      this._text = '';
      for (const [key, value] of Object.entries(attrs)) {
        if (key.startsWith('data-')) this.dataset[key.slice(5).replace(/-([a-z])/g, (_, letter) => letter.toUpperCase())] = value;
      }
      this.classList = {
        contains: cls => this.className.split(/\s+/).includes(cls),
        add: (...names) => { this.className = [...new Set([...this.className.split(/\s+/), ...names])].filter(Boolean).join(' '); },
        remove: (...names) => { this.className = this.className.split(/\s+/).filter(cls => !names.includes(cls)).join(' '); },
        toggle: (cls, force) => {
          const add = force === undefined ? !this.classList.contains(cls) : !!force;
          this.classList[add ? 'add' : 'remove'](cls);
          return add;
        }
      };
    }
    get className() { return this.attrs.class || ''; }
    set className(value) { this.attrs.class = value; }
    get id() { return this.attrs.id || ''; }
    get textContent() { return this._text + this.children.map(child => child.textContent).join(''); }
    set textContent(value) { this._text = String(value); this.children = []; }
    get innerHTML() { return this._html || ''; }
    set innerHTML(value) { this._html = value; this.children = []; parse(value, this); }
    get offsetWidth() { return this.getBoundingClientRect().width; }
    getAttribute(name) { return this.attrs[name] ?? null; }
    setAttribute(name, value) {
      this.attrs[name] = String(value);
      if (name.startsWith('data-')) this.dataset[name.slice(5).replace(/-([a-z])/g, (_, letter) => letter.toUpperCase())] = String(value);
    }
    removeAttribute(name) { delete this.attrs[name]; }
    addEventListener(name, callback) {
      if (!this.listeners.has(name)) this.listeners.set(name, []);
      this.listeners.get(name).push(callback);
    }
    dispatchEvent(event) {
      event.target ||= this;
      event.currentTarget = this;
      event.preventDefault ||= () => { event.defaultPrevented = true; };
      event.stopPropagation ||= () => {};
      for (const callback of this.listeners.get(event.type) || []) callback(event);
      return !event.defaultPrevented;
    }
    click() { if (!this.disabled) this.dispatchEvent({ type: 'click' }); }
    focus() { document.activeElement = this; }
    contains(element) { return element === this || this.children.some(child => child.contains(element)); }
    closest(selector) { return matches(this, selector) ? this : this.parentNode?.closest(selector) || null; }
    querySelectorAll(selector) {
      const result = [];
      const walk = root => {
        for (const child of root.children) {
          if (selector.split(',').some(part => matches(child, part.trim()))) result.push(child);
          walk(child);
        }
      };
      walk(this);
      return result;
    }
    querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
    getBoundingClientRect() {
      const width = parseFloat(this.style.width) || 600;
      const height = parseFloat(this.style.height) || 660;
      const left = parseFloat(this.style.left) || 300;
      const top = parseFloat(this.style.top) || 60;
      return { width, height, left, top, right: left + width, bottom: top + height, x: left, y: top };
    }
    getScreenCTM() { return { a: 1, b: 0, c: 0, d: 1, e: 300, f: 60 }; }
    createSVGPoint() {
      return { x: 0, y: 0, matrixTransform(m) { return { x: this.x * m.a + this.y * m.c + m.e, y: this.x * m.b + this.y * m.d + m.f }; } };
    }
    getContext() { return canvas; }
  }

  function matches(element, selector) {
    const parts = selector.split(/\s+/);
    if (parts.length > 1) {
      if (!matches(element, parts.pop())) return false;
      for (let parent = element.parentNode; parent; parent = parent.parentNode) {
        if (matches(parent, parts.join(' '))) return true;
      }
      return false;
    }
    const tag = selector.match(/^[a-z][\w-]*/i)?.[0];
    if (tag && element.tagName !== tag.toUpperCase()) return false;
    const id = selector.match(/#([\w-]+)/)?.[1];
    if (id && element.id !== id) return false;
    for (const match of selector.matchAll(/\.([\w-]+)/g)) if (!element.classList.contains(match[1])) return false;
    for (const match of selector.matchAll(/\[([\w-]+)(?:=["']?([^\]"']+)["']?)?\]/g)) {
      if (element.getAttribute(match[1]) === null) return false;
      if (match[2] !== undefined && element.getAttribute(match[1]) !== match[2]) return false;
    }
    return true;
  }

  function parse(markup, root) {
    const stack = [root];
    const voidTags = /^(area|base|br|col|embed|hr|img|input|link|meta|param|source|track|wbr)$/i;
    for (const token of markup.matchAll(/<!--[\s\S]*?-->|<\/?([\w-]+)\b([^>]*?)>|([^<]+)/g)) {
      if (token[0].startsWith('<!--')) continue;
      if (token[3]) { stack.at(-1)._text += token[3]; continue; }
      if (token[0].startsWith('</')) { if (stack.length > 1) stack.pop(); continue; }
      const attrs = {};
      for (const attr of token[2].matchAll(/([\w:-]+)(?:="([^"]*)"|='([^']*)')?/g)) attrs[attr[1]] = attr[2] ?? attr[3] ?? '';
      const element = new Element(token[1], attrs);
      element.parentNode = stack.at(-1);
      stack.at(-1).children.push(element);
      if (!voidTags.test(token[1]) && !token[0].endsWith('/>')) stack.push(element);
    }
  }

  const document = new Element('document');
  document.hidden = false;
  document.createElement = tag => new Element(tag);
  parse(html.replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, ''), document);
  document.body = document.querySelector('body');
  document.head = document.querySelector('head');
  const window = new Element('window');
  Object.assign(window, {
    innerWidth: 1280, innerHeight: 900, devicePixelRatio: 1,
    confirm: () => true,
    matchMedia: () => ({ matches: reducedMotion, addEventListener() {} }),
    location: {
      protocol,
      origin: baseUrl || 'null',
      pathname: '/',
      search,
      href: (baseUrl || 'file:///index.html') + '/' + search
    }
  });

  let wrappedFetch;
  let FakeEventSource;
  if (baseUrl) {
    wrappedFetch = (input, init) => {
      const target = typeof input === 'string' && input.startsWith('/') ? baseUrl + input : input;
      return fetch(target, init);
    };
    FakeEventSource = class {
      constructor(url) {
        this.url = url.startsWith('/') ? baseUrl + url : url;
        this.listeners = new Map();
        this.controller = new AbortController();
        this.readyState = 0;
        this.onopen = null;
        this.onerror = null;
        this._start();
      }
      addEventListener(type, callback) {
        if (!this.listeners.has(type)) this.listeners.set(type, []);
        this.listeners.get(type).push(callback);
      }
      _emit(type, payload) {
        const handler = this['on' + type];
        if (typeof handler === 'function') handler(payload);
        for (const callback of this.listeners.get(type) || []) callback(payload);
      }
      async _start() {
        try {
          const response = await fetch(this.url, {
            headers: { Accept: 'text/event-stream' },
            signal: this.controller.signal
          });
          if (!response.ok) throw new Error('SSE failed: ' + response.status);
          this.readyState = 1;
          this._emit('open', {});
          const reader = response.body.getReader();
          const decoder = new TextDecoder();
          let buffer = '';
          while (true) {
            const chunk = await reader.read();
            if (chunk.done) break;
            buffer += decoder.decode(chunk.value, { stream: true });
            let boundary;
            while ((boundary = buffer.indexOf('\n\n')) >= 0) {
              const raw = buffer.slice(0, boundary);
              buffer = buffer.slice(boundary + 2);
              if (!raw || raw.startsWith(':')) continue;
              let event = 'message';
              let data = '';
              for (const line of raw.split('\n')) {
                if (line.startsWith('event: ')) event = line.slice(7);
                else if (line.startsWith('data: ')) data += line.slice(6);
              }
              if (!data) continue;
              this._emit(event, { type: event, data });
            }
          }
        } catch (error) {
          if (!this.controller.signal.aborted) this._emit('error', error);
        }
      }
      close() {
        this.readyState = 2;
        this.controller.abort();
      }
    };
  }
  const schedule = (callback, delay, repeat = false) => {
    const id = ++timerId;
    timers.set(id, { callback, at: now + Number(delay || 0), delay: Number(delay || 0), repeat });
    return id;
  };
  class FakeDate extends Date {
    constructor(...args) { super(...(args.length ? args : [now])); }
    static now() { return now; }
  }
  const fakeMath = Object.create(Math);
  fakeMath.random = () => .99; // Keep random pest spawns out of deterministic interaction tests.
  const context = vm.createContext({
    document, window, Date: FakeDate, Math: fakeMath, console,
    URLSearchParams, navigator: {},
    fetch: wrappedFetch,
    EventSource: FakeEventSource,
    localStorage: { getItem: key => storage.get(key) || null, setItem: (key, value) => storage.set(key, value), removeItem: key => storage.delete(key) },
    performance: { now: () => now - 1800000000000 },
    matchMedia: window.matchMedia,
    setTimeout: (callback, delay) => schedule(callback, delay),
    clearTimeout: id => timers.delete(id),
    setInterval: (callback, delay) => schedule(callback, delay, true),
    clearInterval: id => timers.delete(id),
    requestAnimationFrame: () => 1,
    cancelAnimationFrame() {},
    DOMPoint: class { constructor(x, y) { this.x = x; this.y = y; } matrixTransform(m) { return { x: this.x * m.a + this.y * m.c + m.e, y: this.x * m.b + this.y * m.d + m.f }; } }
  });
  vm.runInContext(exposedScript, context, { filename: 'index.html' });
  return {
    tree: context.__tree, document, window, storage,
    get state() { return context.__tree.state; },
    $(selector) { const element = document.querySelector(selector); assert.ok(element, `Missing element: ${selector}`); return element; },
    frame(milliseconds = 16) {
      this.advance(milliseconds);
      context.__tree.frame(now - 1800000000000);
    },
    advance(milliseconds) {
      const end = now + milliseconds;
      let safety = 0;
      while (true) {
        const next = [...timers].filter(([, timer]) => timer.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
        if (!next) break;
        assert.ok(++safety < 10000, 'Timer loop did not settle');
        const [id, timer] = next;
        now = timer.at;
        if (timer.repeat) timer.at += timer.delay;
        else timers.delete(id);
        timer.callback();
      }
      now = end;
    }
  };
}

test('watering settles at impact once and locks competing actions and role switching', () => {
  const h = createHarness();
  h.$('[data-act="water"]').click();
  assert.ok(h.tree.action, 'The action should remain pending while the tool approaches');
  assert.equal(h.state.water, 78);
  assert.equal(h.state.acts, 0);
  assert.ok(h.$('[data-act="fert"]').disabled);
  h.$('[data-act="fert"]').dispatchEvent({ type: 'click' });
  h.$('[data-actor="1"]').click();
  assert.equal(h.state.actor, 0);
  h.advance(3500);
  assert.equal(h.state.acts, 1);
  assert.equal(h.state.contributed.water[0], 1);
  assert.equal(h.state.contributed.fert[0], 0);
  assert.ok(h.state.water > 99 && h.state.water <= 100);
  assert.equal(h.tree.action, null);
  assert.equal(h.$('[data-act="fert"]').disabled, false);
  h.advance(3500);
  assert.equal(h.state.acts, 1, 'An old timer must not apply a second watering');
});

test('fertilizer and pest removal have delayed, distinct effects', () => {
  const h = createHarness();
  h.state.nutrient = 40;
  h.$('[data-act="fert"]').click();
  assert.equal(h.state.nutrient, 40);
  h.advance(3500);
  assert.ok(h.state.nutrient > 67 && h.state.nutrient <= 68);
  assert.equal(h.state.contributed.fert[0], 1);
  h.state.pests = 2;
  h.tree.render();
  h.$('[data-act="bug"]').click();
  assert.equal(h.state.pests, 2, 'The insect should remain until the net reaches it');
  h.advance(3500);
  assert.equal(h.state.pests, 1);
  assert.equal(h.state.contributed.bug[0], 1);
  assert.equal(h.state.acts, 2);
});

test('full resources and an empty branch do not consume actions or grant rewards', () => {
  const h = createHarness();
  h.state.water = 100;
  h.state.nutrient = 100;
  for (const type of ['water', 'fert', 'bug']) {
    h.$(`[data-act="${type}"]`).click();
    assert.equal(h.tree.action, null);
  }
  assert.equal(h.state.acts, 0);
  assert.equal(h.state.points, 0);
});

test('alternating successful care preserves the shared growth reward', () => {
  const h = createHarness();
  h.state.water = 30;
  h.state.nutrient = 30;
  h.$('[data-act="water"]').click();
  h.advance(3500);
  const firstPoints = h.state.points;
  h.$('[data-actor="1"]').click();
  h.$('[data-act="fert"]').click();
  h.advance(3500);
  assert.equal(h.state.acts, 2);
  assert.equal(h.state.contributed.water[0], 1);
  assert.equal(h.state.contributed.fert[1], 1);
  assert.equal(h.state.log.filter(entry => entry.k === 'pair').length, 1);
  assert.ok(h.state.points - firstPoints >= 29, 'Fertilizer should award 7 points plus the 22-point partner bonus');
  assert.ok(h.state.points - firstPoints < 33, 'The bonus must not be applied twice');
});

test('hiding the page finishes accepted care and persists it without double settlement', () => {
  const h = createHarness();
  h.$('[data-act="water"]').click();
  h.document.hidden = true;
  h.document.dispatchEvent({ type: 'visibilitychange' });
  assert.equal(h.tree.action, null);
  assert.equal(h.state.acts, 1);
  assert.equal(JSON.parse(h.storage.get('lovers-tree-v1')).acts, 1);
  h.advance(5000);
  assert.equal(h.state.acts, 1);
});

test('replanting cancels pending care so old callbacks cannot affect the new seed', () => {
  const h = createHarness();
  h.state.names = ['小林', '小雨'];
  h.$('[data-act="fert"]').click();
  h.$('#resetBtn').click();
  assert.equal(h.tree.action, null);
  assert.equal(h.state.acts, 0);
  assert.equal(h.state.names.join('/'), '小林/小雨');
  h.advance(5000);
  assert.equal(h.state.acts, 0);
  assert.equal(h.state.contributed.fert[0], 0);
  assert.ok(h.state.nutrient < 70, 'Cancelled fertilizer must not feed the replacement seed');
  assert.equal(h.state.log.filter(entry => entry.k === 'fert').length, 0);
});

test('keyboard capture locks onto the selected insect before removing it', () => {
  const h = createHarness();
  h.state.points = 520;
  h.state.stageSeen = 3;
  h.state.pests = 3;
  h.tree.render();
  const selected = h.$('#bugLayer [data-bug="1"]');
  const coordinates = selected.getAttribute('transform').match(/[-\d.]+/g).map(Number);
  h.$('#bugLayer').dispatchEvent({ type: 'keydown', key: 'Enter', target: selected });
  assert.ok(h.tree.action, 'The focused insect should start a capture');
  assert.ok(Math.abs(h.tree.action.target.x - coordinates[0]) <= .051);
  assert.ok(Math.abs(h.tree.action.target.y - coordinates[1]) <= .051);
  assert.equal(h.state.pests, 3);
  h.advance(650);
  assert.equal(h.state.pests, 2);
  h.advance(2000);
  assert.equal(h.state.contributed.bug[0], 1);
});

test('a repeated impact callback cannot duplicate the resource change or reward', () => {
  const h = createHarness();
  h.state.water = 30;
  h.$('[data-act="water"]').click();
  const action = h.tree.action;
  h.advance(action.duration - 50);
  const points = h.state.points;
  const water = h.state.water;
  h.tree.commitAction(action);
  h.tree.commitAction(action);
  assert.equal(h.state.points, points);
  assert.equal(h.state.water, water);
  assert.equal(h.state.acts, 1);
});

test('level celebrations wait until the current care animation has finished', () => {
  const h = createHarness();
  h.state.points = 69;
  h.tree.render();
  h.$('[data-act="water"]').click();
  h.advance(h.tree.action.duration - 50);
  assert.ok(h.state.points >= 70);
  assert.equal(h.$('#veil').classList.contains('on'), false);
  h.advance(1500);
  assert.equal(h.tree.action, null);
  assert.equal(h.$('#veil').classList.contains('on'), true);
  assert.equal(h.state.log.filter(entry => entry.k === 'level').length, 1);
});

test('reduced motion keeps the same delayed settlement with a shorter action', () => {
  const h = createHarness({ reducedMotion: true });
  h.$('[data-act="water"]').click();
  h.advance(349);
  assert.equal(h.state.acts, 0);
  h.advance(1);
  assert.equal(h.state.acts, 1);
  h.advance(350);
  assert.equal(h.tree.action, null);
  assert.equal(h.state.contributed.water[0], 1);
  assert.equal(h.$('[data-act="fert"]').disabled, false);
});

test('renaming safely updates older log entries even when the newest entry has no actor', () => {
  const h = createHarness();
  h.state.log.push({ k: 'pest', t: 1800000000000 }, { k: 'water', i: 0, t: 1800000000000 });
  h.tree.render();
  h.$('#setBtn').click();
  h.$('#nameA').value = '<&>"\'';
  h.$('#saveNames').click();
  const log = h.$('#logList').innerHTML;
  assert.ok(log.includes('&lt;&amp;&gt;&quot;&#39; 舀了一瓢水'));
  assert.equal(log.includes('<&>'), false);
  assert.equal(h.state.names[0], '<&>"\'');
});

test('capturing the middle insect preserves the remaining occupied branches', () => {
  const h = createHarness();
  h.state.points = 2100; // A mature tree has no additional growth-driven geometry changes.
  h.state.stageSeen = 6;
  h.state.pests = 3;
  h.tree.render();
  const slotsBefore = Array.from(h.state.pestSlots);
  const positionsBefore = h.document.querySelectorAll('#bugLayer [data-bug]').map(bug => bug.getAttribute('transform'));
  h.$('#bugLayer').dispatchEvent({ type: 'click', target: h.$('#bugLayer [data-bug="1"]') });
  assert.equal(h.tree.action.pestSlot, slotsBefore[1]);
  h.advance(650);
  assert.deepEqual(Array.from(h.state.pestSlots), [slotsBefore[0], slotsBefore[2]]);
  const positionsAfter = h.document.querySelectorAll('#bugLayer [data-bug]').map(bug => bug.getAttribute('transform'));
  assert.deepEqual(positionsAfter, [positionsBefore[0], positionsBefore[2]]);
});

test('an older saved game without pest slots recovers and persists occupied branches', () => {
  const h = createHarness({ savedState: {
    names: ['旧存档', 'TA'], pests: 3, points: 520, stageSeen: 3, lastTick: 1800000000000
  } });
  assert.equal(h.state.pests, 3);
  assert.deepEqual(Array.from(h.state.pestSlots), [0, 1, 2]);
  assert.equal(h.document.querySelectorAll('#bugLayer [data-bug]').length, 3);
  assert.deepEqual(JSON.parse(h.storage.get('lovers-tree-v1')).pestSlots, [0, 1, 2]);
  h.$('[data-act="bug"]').click();
  h.advance(2000);
  assert.equal(h.state.pests, 2);
  assert.deepEqual(Array.from(h.state.pestSlots), [1, 2]);
});

for (const [type, particleKind] of [['water', 'drop'], ['fert', 'granule']]) {
  test(`${type} settles when its first particle reaches the soil, once only`, () => {
    const h = createHarness();
    h.$(`[data-act="${type}"]`).click();
    const action = h.tree.action;
    h.tree.fx(type, action, 1);
    const particle = h.tree.particles.find(particle => particle.k === particleKind);
    assert.ok(particle, 'The tool should emit a particle tied to this care action');
    particle.y = particle.ground - 100;
    particle.vy = 0;
    h.frame();
    h.frame();
    assert.equal(h.state.acts, 0, 'Airborne particles must not change the resource');
    particle.y = particle.ground + 1;
    h.frame();
    assert.equal(h.state.acts, 1, 'Contact with the soil should settle the action');
    assert.equal(h.state.contributed[type][0], 1);
    h.frame();
    h.advance(3500);
    assert.equal(h.state.acts, 1, 'Bounce and fallback timers must not settle it again');
  });
}

test('damaged saved fields are sanitized instead of crashing or poisoning state', () => {
  const h = createHarness({ savedState: {
    names: [123, ''],
    points: 'not-a-number',
    water: 999,
    nutrient: -5,
    pests: 99,
    pestSlots: [1, 1, 7],
    actor: 'x',
    acts: -3,
    contributed: { water: [2] },
    log: [null, { k: 'pest', n: 2, t: 1800000000000 }],
    stageSeen: 999,
    lastTick: 1800000000000
  } });
  assert.equal(h.state.pests, 4);
  assert.equal(h.state.pestSlots.length, 4);
  assert.equal(h.state.water, 100);
  assert.equal(h.state.nutrient, 0);
  assert.equal(h.state.acts, 0);
  assert.equal(h.state.points, 0);
  assert.equal(h.state.stageSeen, 6);
  assert.deepEqual(Array.from(h.state.names), ['我', 'TA']);
  assert.deepEqual(Array.from(h.state.contributed.water), [2, 0]);
  assert.deepEqual(Array.from(h.state.contributed.fert), [0, 0]);
  assert.equal(h.state.log.length, 1);
  assert.equal(h.document.querySelectorAll('#bugLayer [data-bug]').length, 4);
  h.advance(1000);
});

test('offline settlement records the exact number of newly arrived pests', () => {
  const h = createHarness({ savedState: {
    lastTick: 1800000000000 - 900 * 1000,
    water: 80,
    nutrient: 70,
    pests: 0,
    pestSlots: [],
    points: 0,
    stageSeen: 0
  } });
  assert.equal(h.state.pests, 3);
  assert.equal(h.state.log[0].k, 'pest');
  assert.equal(h.state.log[0].n, 3);
  assert.ok(h.$('#logList').innerHTML.includes('3 只小虫偷偷爬上了枝头'));
});

test('mobile journal opens, closes with Escape, and restores focus', () => {
  const h = createHarness();
  const button = h.$('#journalBtn');
  const journal = h.$('#journal');
  button.click();
  assert.equal(journal.classList.contains('open'), true);
  assert.equal(button.getAttribute('aria-expanded'), 'true');
  assert.equal(h.document.activeElement, h.$('#journalClose'));
  h.document.dispatchEvent({ type: 'keydown', key: 'Escape' });
  assert.equal(journal.classList.contains('open'), false);
  assert.equal(button.getAttribute('aria-expanded'), 'false');
  assert.equal(h.document.activeElement, button);
});

test('hidden overlays are inert and become interactive only when opened', () => {
  const h = createHarness();
  const modal = h.$('#modal');
  const veil = h.$('#veil');
  assert.equal(modal.getAttribute('inert'), '');
  assert.equal(modal.getAttribute('aria-hidden'), 'true');
  assert.equal(veil.getAttribute('inert'), '');
  h.$('#setBtn').click();
  assert.equal(modal.getAttribute('inert'), null);
  assert.equal(modal.getAttribute('aria-hidden'), 'false');
  assert.equal(h.document.activeElement, h.$('#nameA'));
  h.document.dispatchEvent({ type: 'keydown', key: 'Escape' });
  assert.equal(modal.getAttribute('inert'), '');
  assert.equal(modal.getAttribute('aria-hidden'), 'true');
  assert.equal(h.document.activeElement, h.$('#setBtn'));
  h.state.points = 69;
  h.state.water = 30;
  h.tree.render();
  h.$('[data-act="water"]').click();
  h.advance(3500);
  assert.equal(veil.classList.contains('on'), true);
  assert.equal(veil.getAttribute('inert'), null);
  assert.equal(veil.getAttribute('aria-hidden'), 'false');
  h.$('#vClose').click();
  assert.equal(veil.classList.contains('on'), false);
  assert.equal(veil.getAttribute('inert'), '');
});

async function waitUntil(predicate, message = 'condition', timeoutMs = 4000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.fail('Timed out waiting for ' + message);
}

test('two clients share one server room and sync care over SSE end to end', async () => {
  const app = createTreeServer({ dataFile: null, random: () => 1 });
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  const baseUrl = 'http://127.0.0.1:' + app.server.address().port;
  const a = createHarness({ baseUrl, protocol: 'http:' });
  const sources = [];
  try {
    assert.equal(a.$('#roomModal').classList.contains('on'), true);
    a.$('#createRoom').click();
    await waitUntil(() => !a.$('#roomChip').hidden && a.$('#roomChip').classList.contains('connected'), 'host online');
    const code = a.$('#inviteCode').textContent;
    assert.match(code, /^[A-Z2-9]{6}$/);
    assert.equal(a.state.actor, 0);
    assert.equal(a.$('[data-actor="1"]').disabled, true);

    const b = createHarness({ baseUrl, protocol: 'http:', search: '?room=' + code });
    assert.equal(b.$('#joinCode').value, code);
    b.$('#joinRoom').click();
    await waitUntil(() => !b.$('#roomChip').hidden && b.$('#roomChip').classList.contains('connected'), 'guest online');
    assert.equal(b.state.actor, 1);
    await waitUntil(() => a.$('#inviteStatus').classList.contains('online'), 'host presence');

    a.$('[data-act="water"]').click();
    a.advance(3500);
    await waitUntil(() => b.state.acts === 1, 'guest receives watering');
    assert.equal(b.state.contributed.water[0], 1);
    assert.equal(b.state.water, 100);
    assert.equal(b.$('#v-water').textContent, '100');
    assert.equal(b.tree.action, null);

    b.$('[data-act="fert"]').click();
    b.advance(3500);
    await waitUntil(() => a.state.acts === 2, 'host receives fertilizer');
    assert.equal(a.state.contributed.fert[1], 1);
    assert.equal(a.state.log.filter(entry => entry.k === 'pair').length, 1);
    await waitUntil(() => a.state.points >= 35, 'partner bonus');
  } finally {
    sources.forEach(source => source.close());
    await app.close();
  }
});
