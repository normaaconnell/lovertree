'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createTreeServer } = require('../server.js');

async function startApp(options = {}) {
  const app = createTreeServer(Object.assign({ dataFile: null }, options));
  await new Promise(function (resolve) {
    app.server.listen(0, '127.0.0.1', resolve);
  });
  const port = app.server.address().port;
  return {
    app: app,
    base: 'http://127.0.0.1:' + port,
    close: function () { return app.close(); }
  };
}

async function request(base, method, pathname, options = {}) {
  const headers = {};
  if (options.token) headers.Authorization = 'Bearer ' + options.token;
  if (options.body !== undefined) headers['Content-Type'] = 'application/json';
  const response = await fetch(base + pathname, {
    method: method,
    headers: headers,
    body: options.body === undefined ? undefined : JSON.stringify(options.body)
  });
  const data = await response.json().catch(function () { return {}; });
  return { status: response.status, data: data, headers: response.headers };
}

function openSse(url, token) {
  const controller = new AbortController();
  const events = [];
  let buffer = '';
  let waiters = [];

  const ready = fetch(url, {
    headers: { Authorization: 'Bearer ' + token },
    signal: controller.signal
  }).then(async function (response) {
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type') || '', /text\/event-stream/);
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    (async function () {
      try {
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
            events.push({ event: event, payload: JSON.parse(data) });
            waiters.slice().forEach(function (waiter) {
              if (waiter.predicate(events)) {
                waiters = waiters.filter(function (item) { return item !== waiter; });
                waiter.resolve(events);
              }
            });
          }
        }
      } catch (error) {
        // Abort closes the stream.
      }
    })();
    return events;
  });

  function waitFor(predicate, timeoutMs = 2500) {
    if (predicate(events)) return Promise.resolve(events);
    return new Promise(function (resolve, reject) {
      const waiter = {
        predicate: predicate,
        resolve: function (value) {
          clearTimeout(timer);
          resolve(value);
        }
      };
      const timer = setTimeout(function () {
        waiters = waiters.filter(function (item) { return item !== waiter; });
        reject(new Error('SSE timeout; received ' + JSON.stringify(events)));
      }, timeoutMs);
      waiters.push(waiter);
    });
  }

  return {
    ready: ready,
    events: events,
    waitFor: waitFor,
    close: function () { controller.abort(); }
  };
}

test('creates a two-seat room, rejects a third member, and enforces tokens', async function () {
  const env = await startApp();
  try {
    const created = await request(env.base, 'POST', '/api/rooms', { body: { name: '小林' } });
    assert.equal(created.status, 201);
    assert.match(created.data.roomId, /^[A-Z2-9]{6}$/);
    assert.equal(created.data.role, 0);
    assert.equal(created.data.state.names[0], '小林');

    const joined = await request(env.base, 'POST', '/api/rooms/' + created.data.roomId + '/join', { body: { name: '小雨' } });
    assert.equal(joined.status, 200);
    assert.equal(joined.data.role, 1);
    assert.equal(joined.data.state.names[1], '小雨');

    const full = await request(env.base, 'POST', '/api/rooms/' + created.data.roomId + '/join', { body: {} });
    assert.equal(full.status, 409);
    assert.equal(full.data.code, 'room_full');

    const missing = await request(env.base, 'POST', '/api/rooms/ZZZZZZ/join', { body: {} });
    assert.equal(missing.status, 404);
    assert.equal(missing.data.code, 'room_not_found');

    const noToken = await request(env.base, 'GET', '/api/rooms/' + created.data.roomId + '/state');
    assert.equal(noToken.status, 401);

    const wrongToken = await request(env.base, 'GET', '/api/rooms/' + created.data.roomId + '/state', { token: 'nope' });
    assert.equal(wrongToken.status, 403);

    const ownerState = await request(env.base, 'GET', '/api/rooms/' + created.data.roomId + '/state', { token: created.data.token });
    assert.equal(ownerState.status, 200);
    assert.equal(ownerState.data.role, 0);
    assert.equal(ownerState.data.state.names[0], '小林');
  } finally {
    await env.close();
  }
});

test('shared actions are authoritative, award the partner bonus once, and dedupe retries', async function () {
  const env = await startApp({ random: function () { return 1; } });
  try {
    const created = await request(env.base, 'POST', '/api/rooms', { body: {} });
    const roomId = created.data.roomId;
    const joined = await request(env.base, 'POST', '/api/rooms/' + roomId + '/join', { body: {} });
    const tokenA = created.data.token;
    const tokenB = joined.data.token;

    const first = await request(env.base, 'POST', '/api/rooms/' + roomId + '/actions', {
      token: tokenA,
      body: { type: 'water', actionId: 'a-1' }
    });
    assert.equal(first.status, 200);
    assert.equal(first.data.result, '+22 水分');
    assert.equal(first.data.state.water, 100);
    assert.equal(first.data.state.acts, 1);
    assert.equal(first.data.state.contributed.water[0], 1);
    assert.ok(first.data.state.points >= 6);

    const replay = await request(env.base, 'POST', '/api/rooms/' + roomId + '/actions', {
      token: tokenA,
      body: { type: 'water', actionId: 'a-1' }
    });
    assert.equal(replay.status, 200);
    assert.equal(replay.data.duplicate, true);
    assert.equal(replay.data.state.acts, 1);

    const beforePair = first.data.state.points;
    const partner = await request(env.base, 'POST', '/api/rooms/' + roomId + '/actions', {
      token: tokenB,
      body: { type: 'fert', actionId: 'b-1' }
    });
    assert.equal(partner.status, 200);
    assert.equal(partner.data.paired, true);
    assert.equal(partner.data.state.contributed.fert[1], 1);
    assert.equal(partner.data.state.acts, 2);
    assert.ok(partner.data.state.points - beforePair >= 29);
    assert.ok(partner.data.state.points - beforePair < 33);
    assert.equal(partner.data.state.log.filter(function (entry) { return entry.k === 'pair'; }).length, 1);

    const blocked = await request(env.base, 'POST', '/api/rooms/' + roomId + '/actions', {
      token: tokenA,
      body: { type: 'water', actionId: 'a-2' }
    });
    assert.equal(blocked.status, 409);
    assert.equal(blocked.data.code, 'blocked');
    assert.equal(blocked.data.state.acts, 2);
  } finally {
    await env.close();
  }
});

test('SSE streams shared state and presence to the other person in real time', async function () {
  const env = await startApp({ random: function () { return 1; } });
  let sseA;
  let sseB;
  try {
    const created = await request(env.base, 'POST', '/api/rooms', { body: {} });
    const roomId = created.data.roomId;
    const joined = await request(env.base, 'POST', '/api/rooms/' + roomId + '/join', { body: {} });

    sseA = openSse(env.base + '/api/rooms/' + roomId + '/events?token=' + encodeURIComponent(created.data.token), created.data.token);
    await sseA.ready;
    await sseA.waitFor(function (events) {
      return events.some(function (e) { return e.event === 'state'; }) &&
        events.some(function (e) { return e.event === 'presence' && e.payload.online[0] === true && e.payload.online[1] === false; });
    });

    sseB = openSse(env.base + '/api/rooms/' + roomId + '/events?token=' + encodeURIComponent(joined.data.token), joined.data.token);
    await sseB.ready;
    await sseB.waitFor(function (events) {
      return events.some(function (e) { return e.event === 'state'; });
    });
    await sseA.waitFor(function (events) {
      return events.some(function (e) { return e.event === 'presence' && e.payload.online[0] === true && e.payload.online[1] === true; });
    });

    const acted = await request(env.base, 'POST', '/api/rooms/' + roomId + '/actions', {
      token: created.data.token,
      body: { type: 'water', actionId: 'sse-1' }
    });
    assert.equal(acted.status, 200);
    await sseB.waitFor(function (events) {
      return events.some(function (e) {
        return e.event === 'state' && e.payload.state.acts === 1 && e.payload.state.contributed.water[0] === 1;
      });
    });
  } finally {
    if (sseA) sseA.close();
    if (sseB) sseB.close();
    await env.close();
  }
});

test('state persists across server restarts and names/reset stay shared', async function () {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lovers-tree-'));
  const dataFile = path.join(dir, 'rooms.json');
  let env = await startApp({ dataFile: dataFile, random: function () { return 1; } });
  let created;
  let joined;
  try {
    created = await request(env.base, 'POST', '/api/rooms', { body: { name: '阿青' } });
    const roomId = created.data.roomId;
    joined = await request(env.base, 'POST', '/api/rooms/' + roomId + '/join', { body: { name: '阿白' } });

    const renamed = await request(env.base, 'POST', '/api/rooms/' + roomId + '/name', {
      token: joined.data.token,
      body: { name: '小白' }
    });
    assert.equal(renamed.status, 200);
    assert.equal(renamed.data.state.names[1], '小白');

    await request(env.base, 'POST', '/api/rooms/' + roomId + '/actions', {
      token: created.data.token,
      body: { type: 'water', actionId: 'p-1' }
    });
    await env.close();

    env = await startApp({ dataFile: dataFile, random: function () { return 1; } });
    const restored = await request(env.base, 'GET', '/api/rooms/' + roomId + '/state', { token: created.data.token });
    assert.equal(restored.status, 200);
    assert.equal(restored.data.state.acts, 1);
    assert.equal(restored.data.state.names[0], '阿青');
    assert.equal(restored.data.state.names[1], '小白');
    assert.ok(restored.data.state.points > 0);

    const reset = await request(env.base, 'POST', '/api/rooms/' + roomId + '/reset', {
      token: joined.data.token,
      body: {}
    });
    assert.equal(reset.status, 200);
    assert.equal(reset.data.state.acts, 0);
    assert.equal(reset.data.state.points, 0);
    assert.equal(reset.data.state.log.length, 0);
    assert.deepEqual(Array.from(reset.data.state.names), ['阿青', '小白']);
    assert.equal(reset.data.state.water, 78);
  } finally {
    await env.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('time-based growth and offline pest settlement run on the server', async function () {
  let now = 1800000000000;
  const env = await startApp({ now: function () { return now; }, random: function () { return 1; } });
  try {
    const created = await request(env.base, 'POST', '/api/rooms', { body: {} });
    const roomId = created.data.roomId;
    now += 900 * 1000;
    const state = await request(env.base, 'GET', '/api/rooms/' + roomId + '/state', { token: created.data.token });
    assert.equal(state.status, 200);
    assert.equal(state.data.state.pests, 3);
    assert.deepEqual(Array.from(state.data.state.pestSlots), [0, 1, 2]);
    assert.ok(state.data.state.points > 0);
    assert.ok(state.data.state.water < 78);
    const pestEntry = state.data.state.log.find(function (entry) { return entry.k === 'pest'; });
    assert.ok(pestEntry);
    assert.equal(pestEntry.n, 3);
  } finally {
    await env.close();
  }
});

test('serves the page and health endpoint', async function () {
  const env = await startApp();
  try {
    const page = await fetch(env.base + '/');
    assert.equal(page.status, 200);
    const html = await page.text();
    assert.ok(html.includes('我们的树'));
    assert.ok(html.includes('创建我们的树'));
    const health = await request(env.base, 'GET', '/api/health');
    assert.equal(health.status, 200);
    assert.equal(health.data.ok, true);
  } finally {
    await env.close();
  }
});
