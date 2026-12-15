'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');

const STAGES = [
  { name: '一颗种子', need: 0 },
  { name: '破土萌芽', need: 70 },
  { name: '纤细幼苗', need: 230 },
  { name: '抽枝小树', need: 520 },
  { name: '亭亭成树', need: 920 },
  { name: '满树繁花', need: 1450 },
  { name: '结出果实', need: 2100 }
];

const ACTIONS = {
  water: { label: '浇水', done: '水分', amount: 32, points: 6 },
  fert: { label: '施肥', done: '养分', amount: 28, points: 7 },
  bug: { label: '捉虫', done: '虫害', amount: -1, points: 9 }
};

const ROOM_CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const ROOM_CODE_LENGTH = 6;
const MAX_BODY_BYTES = 16 * 1024;
const MAX_LOG = 40;
const ROOM_TTL_MS = 120 * 24 * 3600 * 1000;
const TICK_INTERVAL_MS = 2000;
const HEARTBEAT_MS = 20000;
const MAX_ROOMS = 20000;
const DEFAULT_DATA_FILE = path.join(__dirname, 'data', 'rooms.json');
const PERSIST_DELAY_MS = 1500;

function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
}

function createInitialState(now) {
  return {
    names: ['我', 'TA'],
    since: now,
    points: 0,
    water: 78,
    nutrient: 70,
    pests: 0,
    pestSlots: [],
    acts: 0,
    contributed: { water: [0, 0], fert: [0, 0], bug: [0, 0] },
    log: [],
    stageSeen: 0,
    streakActor: -1,
    streakAt: 0,
    lastTick: now
  };
}

function sanitizeName(value) {
  if (typeof value !== 'string') return '';
  return value.trim().slice(0, 8);
}

function normalizeState(raw, now) {
  const base = createInitialState(now);
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return base;

  const finite = function (value, fallback, min, max) {
    const n = Number(value);
    if (!Number.isFinite(n)) return fallback;
    return clamp(n, min, max);
  };

  const names = Array.isArray(raw.names) && raw.names.length === 2
    ? raw.names.map(function (name, i) {
        const clean = sanitizeName(name);
        return clean || base.names[i];
      })
    : base.names.slice();

  const sourceContributed = raw.contributed && typeof raw.contributed === 'object' ? raw.contributed : {};
  const contributed = {};
  ['water', 'fert', 'bug'].forEach(function (kind) {
    const pair = Array.isArray(sourceContributed[kind]) ? sourceContributed[kind] : [0, 0];
    contributed[kind] = [0, 1].map(function (i) {
      return Math.floor(finite(pair[i], 0, 0, Number.MAX_SAFE_INTEGER));
    });
  });

  const log = (Array.isArray(raw.log) ? raw.log : []).filter(function (entry) {
    return entry && typeof entry === 'object' &&
      ['water', 'fert', 'bug', 'pest', 'pair', 'level'].includes(entry.k);
  }).slice(0, MAX_LOG).map(function (entry) {
    const copy = { k: entry.k };
    if (entry.i === 0 || entry.i === 1) copy.i = entry.i;
    if (typeof entry.lv === 'number' && Number.isFinite(entry.lv)) copy.lv = entry.lv;
    if (typeof entry.n === 'number' && Number.isFinite(entry.n)) copy.n = entry.n;
    copy.t = finite(entry.t, now, 0, Number.MAX_SAFE_INTEGER);
    return copy;
  });

  const rawSince = Number(raw.since);
  const since = Number.isFinite(rawSince) && rawSince > 0 && rawSince <= now ? rawSince : now;
  const rawLastTick = Number(raw.lastTick);
  const lastTick = Number.isFinite(rawLastTick) && rawLastTick > 0 ? rawLastTick : now;

  const state = {
    names: names,
    since: since,
    points: finite(raw.points, 0, 0, 1e12),
    water: finite(raw.water, base.water, 0, 100),
    nutrient: finite(raw.nutrient, base.nutrient, 0, 100),
    pests: Math.floor(finite(raw.pests, 0, 0, 4)),
    pestSlots: Array.isArray(raw.pestSlots) ? raw.pestSlots.filter(function (slot, i, arr) {
      return Number.isInteger(slot) && slot >= 0 && slot < 4 && arr.indexOf(slot) === i;
    }).slice(0, 4) : [],
    acts: Math.floor(finite(raw.acts, 0, 0, Number.MAX_SAFE_INTEGER)),
    contributed: contributed,
    log: log,
    stageSeen: Math.floor(finite(raw.stageSeen, 0, 0, STAGES.length - 1)),
    streakActor: raw.streakActor === 0 || raw.streakActor === 1 ? raw.streakActor : -1,
    streakAt: finite(raw.streakAt, 0, 0, Number.MAX_SAFE_INTEGER),
    lastTick: lastTick
  };
  syncPestSlots(state);
  return state;
}

function stageIndex(state) {
  let index = 0;
  for (let i = 0; i < STAGES.length; i++) {
    if (state.points >= STAGES[i].need) index = i;
  }
  return index;
}

function fac(value) {
  if (value <= 18) return 0.04;
  if (value >= 62) return 1;
  return 0.22 + 0.78 * (value - 18) / 44;
}

function growthPerMin(state) {
  return 40 * fac(state.water) * fac(state.nutrient) * Math.max(0.16, 1 - 0.17 * state.pests);
}

function syncPestSlots(state) {
  const saved = Array.isArray(state.pestSlots) ? state.pestSlots : [];
  state.pestSlots = saved.filter(function (slot, i) {
    return Number.isInteger(slot) && slot >= 0 && slot < 4 && saved.indexOf(slot) === i;
  }).slice(0, state.pests);
  for (let slot = 0; state.pestSlots.length < state.pests && slot < 4; slot++) {
    if (!state.pestSlots.includes(slot)) state.pestSlots.push(slot);
  }
}

function addLog(state, entry, now) {
  entry.t = now;
  state.log.unshift(entry);
  if (state.log.length > MAX_LOG) state.log.length = MAX_LOG;
}

function advanceGrowth(state, seconds) {
  state.points += growthPerMin(state) / 60 * seconds;
  state.water = clamp(state.water - seconds * 1.5 / 60 * (1 + 0.12 * state.pests), 0, 100);
  state.nutrient = clamp(state.nutrient - seconds * 0.9 / 60, 0, 100);
}

function tick(state, now, options) {
  const opts = options || {};
  let remaining = (now - state.lastTick) / 1000;
  if (!(remaining > 0)) {
    state.lastTick = now;
    return false;
  }
  remaining = Math.min(remaining, 24 * 3600);
  const rng = typeof opts.random === 'function' ? opts.random : Math.random;
  const offline = opts.offline !== undefined ? opts.offline : remaining >= 300;

  if (offline) {
    let pestClock = 0;
    let newPests = 0;
    while (remaining > 0) {
      const step = Math.min(60, remaining);
      advanceGrowth(state, step);
      remaining -= step;
      if (state.pests < 4) {
        pestClock += step;
        while (pestClock >= 300 && state.pests < 4) {
          pestClock -= 300;
          state.pests++;
          newPests++;
        }
      }
    }
    if (newPests > 0) {
      addLog(state, { k: 'pest', n: newPests }, now);
    }
  } else {
    while (remaining > 0) {
      const step = Math.min(60, remaining);
      advanceGrowth(state, step);
      remaining -= step;
      if (state.pests < 4 && rng() < step / 260) {
        state.pests++;
        syncPestSlots(state);
        addLog(state, { k: 'pest', n: 1 }, now);
      }
    }
  }
  syncPestSlots(state);
  state.lastTick = now;
  return true;
}

function checkLevel(state, now) {
  const level = stageIndex(state);
  if (level > state.stageSeen) {
    state.stageSeen = level;
    addLog(state, { k: 'level', lv: level }, now);
    return level;
  }
  return 0;
}

function blockedReason(state, type) {
  if (type === 'water' && state.water >= 96) return '土已经很湿了，先让它歇一歇';
  if (type === 'fert' && state.nutrient >= 94) return '养分够了，留一点给下次';
  if (type === 'bug' && state.pests <= 0) return '枝头干干净净，没有小虫';
  return '';
}

function applyAction(state, role, type, now, pestSlot, options) {
  const spec = ACTIONS[type];
  if (!spec) return { ok: false, status: 400, code: 'bad_action', error: '没有这种照料方式' };

  tick(state, now, { offline: false, random: options && options.random });
  const reason = blockedReason(state, type);
  if (reason) return { ok: false, status: 409, code: 'blocked', error: reason };

  let change;
  if (type === 'water') {
    change = Math.min(spec.amount, 100 - state.water);
    state.water = clamp(state.water + spec.amount, 0, 100);
  } else if (type === 'fert') {
    change = Math.min(spec.amount, 100 - state.nutrient);
    state.nutrient = clamp(state.nutrient + spec.amount, 0, 100);
  } else {
    syncPestSlots(state);
    if (!state.pestSlots.includes(pestSlot)) {
      return { ok: false, status: 409, code: 'stale', error: '这只小虫已经被捉走了，换一只试试' };
    }
    change = -1;
    state.pestSlots = state.pestSlots.filter(function (slot) { return slot !== pestSlot; });
    state.pests--;
  }

  state.contributed[type][role]++;
  state.points += spec.points;
  state.acts++;

  let paired = false;
  if (state.streakActor !== -1 && state.streakActor !== role && now - state.streakAt < 120000) {
    state.points += 22;
    paired = true;
    addLog(state, { k: 'pair' }, now);
  }
  state.streakActor = role;
  state.streakAt = now;
  addLog(state, { k: type, i: role }, now);
  checkLevel(state, now);

  return {
    ok: true,
    result: (change > 0 ? '+' : '−') + Math.round(Math.abs(change)) + ' ' + spec.done,
    paired: paired
  };
}

function resetState(state, now) {
  const fresh = createInitialState(now);
  fresh.names = state.names.slice();
  fresh.since = now;
  fresh.lastTick = now;
  return fresh;
}

function hashToken(token) {
  return crypto.createHash('sha256').update(String(token)).digest('hex');
}

function tokenMatches(expectedHash, token) {
  if (typeof expectedHash !== 'string' || expectedHash.length !== 64) return false;
  const actual = Buffer.from(hashToken(token), 'hex');
  const expected = Buffer.from(expectedHash, 'hex');
  return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
}

function randomToken() {
  return crypto.randomBytes(24).toString('hex');
}

function generateRoomCode(rooms) {
  for (let attempt = 0; attempt < 100; attempt++) {
    const bytes = crypto.randomBytes(ROOM_CODE_LENGTH);
    let code = '';
    for (let i = 0; i < ROOM_CODE_LENGTH; i++) {
      code += ROOM_CODE_ALPHABET[bytes[i] % ROOM_CODE_ALPHABET.length];
    }
    if (!rooms.has(code)) return code;
  }
  throw new Error('无法生成房间码');
}

function normalizeRoomCode(value) {
  return String(value || '').trim().toUpperCase();
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff'
  });
  res.end(body);
}

function sendError(res, status, code, message, extra) {
  sendJson(res, status, Object.assign({ error: message, code: code }, extra || {}));
}

function readJson(req) {
  return new Promise(function (resolve, reject) {
    let size = 0;
    let tooLarge = false;
    const chunks = [];
    req.on('data', function (chunk) {
      if (tooLarge) return;
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        tooLarge = true;
        reject(Object.assign(new Error('请求内容过大'), { status: 413 }));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', function () {
      if (tooLarge) return;
      if (!chunks.length) return resolve({});
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        resolve(parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {});
      } catch (error) {
        reject(Object.assign(new Error('JSON 格式错误'), { status: 400 }));
      }
    });
    req.on('error', function () {
      if (!tooLarge) reject(Object.assign(new Error('读取请求失败'), { status: 400 }));
    });
  });
}

function createTreeServer(options) {
  const opts = options || {};
  const dataFile = opts.dataFile === undefined ? DEFAULT_DATA_FILE : opts.dataFile;
  const indexPath = opts.indexPath || path.join(__dirname, 'index.html');
  const rooms = new Map();
  const connections = new Map();
  const recentActions = new Map();
  const rng = typeof opts.random === 'function' ? opts.random : Math.random;
  const nowFn = typeof opts.now === 'function' ? opts.now : Date.now;
  let saveTimer = null;
  let tickTimer = null;
  let heartbeatTimer = null;
  let closing = false;

  function readIndex() {
    return fs.readFileSync(indexPath, 'utf8');
  }

  function saveRoomsNow() {
    if (!dataFile) return;
    try {
      fs.mkdirSync(path.dirname(dataFile), { recursive: true });
      const payload = { version: 1, savedAt: nowFn(), rooms: {} };
      for (const [id, room] of rooms) {
        payload.rooms[id] = {
          id: room.id,
          createdAt: room.createdAt,
          updatedAt: room.updatedAt,
          version: room.version,
          members: room.members,
          state: room.state
        };
      }
      const tmp = dataFile + '.' + process.pid + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(payload), 'utf8');
      fs.renameSync(tmp, dataFile);
    } catch (error) {
      console.error('[lovers-tree] 保存房间失败:', error.message);
    }
  }

  function scheduleSave() {
    if (!dataFile || saveTimer) return;
    saveTimer = setTimeout(function () {
      saveTimer = null;
      saveRoomsNow();
    }, PERSIST_DELAY_MS);
    if (saveTimer.unref) saveTimer.unref();
  }

  function loadRooms() {
    if (!dataFile) return;
    try {
      if (!fs.existsSync(dataFile)) return;
      const parsed = JSON.parse(fs.readFileSync(dataFile, 'utf8'));
      const saved = parsed && parsed.rooms && typeof parsed.rooms === 'object' ? parsed.rooms : {};
      const now = nowFn();
      for (const [id, raw] of Object.entries(saved)) {
        if (!raw || typeof raw !== 'object') continue;
        const members = (Array.isArray(raw.members) ? raw.members : []).filter(function (member) {
          return member && typeof member.tokenHash === 'string' && member.tokenHash.length === 64;
        }).slice(0, 2);
        if (!members.length) continue;
        const room = {
          id: id,
          createdAt: Number.isFinite(Number(raw.createdAt)) ? Number(raw.createdAt) : now,
          updatedAt: Number.isFinite(Number(raw.updatedAt)) ? Number(raw.updatedAt) : now,
          version: Math.max(1, Math.floor(Number(raw.version) || 1)),
          members: members,
          state: normalizeState(raw.state, now)
        };
        rooms.set(room.id, room);
      }
    } catch (error) {
      console.error('[lovers-tree] 读取房间存档失败:', error.message);
    }
  }

  function getRoomCode(urlPath) {
    return normalizeRoomCode(urlPath);
  }

  function authenticate(req, url, room) {
    let token = '';
    const auth = req.headers.authorization || '';
    if (auth.startsWith('Bearer ')) token = auth.slice(7).trim();
    if (!token) token = url.searchParams.get('token') || '';
    if (!token) return { error: [401, 'missing_token', '缺少身份凭证'] };
    for (let role = 0; role < room.members.length; role++) {
      if (tokenMatches(room.members[role].tokenHash, token)) return { role: role, token: token };
    }
    return { error: [403, 'invalid_token', '身份凭证无效'] };
  }

  function getConnections(roomId) {
    if (!connections.has(roomId)) connections.set(roomId, new Set());
    return connections.get(roomId);
  }

  function presenceFor(roomId) {
    const online = [false, false];
    const set = connections.get(roomId);
    if (set) {
      for (const client of set) {
        if (client.role === 0 || client.role === 1) online[client.role] = true;
      }
    }
    return { online: online };
  }

  function writeSse(res, event, payload) {
    if (res.writableEnded || res.destroyed) return;
    try {
      res.write('event: ' + event + '\ndata: ' + JSON.stringify(payload) + '\n\n');
    } catch (error) {
      // The close handler cleans up dead connections.
    }
  }

  function broadcast(room, event, payload) {
    const set = connections.get(room.id);
    if (!set || !set.size) return;
    for (const client of set) writeSse(client.res, event, payload);
  }

  function broadcastState(room) {
    broadcast(room, 'state', { state: room.state, version: room.version });
  }

  function broadcastPresence(roomId) {
    broadcast({ id: roomId }, 'presence', presenceFor(roomId));
  }

  function bumpRoom(room, now, immediateSave) {
    room.version++;
    room.updatedAt = now;
    if (immediateSave) saveRoomsNow();
    else scheduleSave();
  }

  function ensureFresh(room, offline) {
    const now = nowFn();
    const changed = tick(room.state, now, { offline: offline, random: rng });
    const level = checkLevel(room.state, now);
    if (changed || level) bumpRoom(room, now, false);
    return { changed: changed, level: level, now: now };
  }

  function createRoom(body) {
    if (rooms.size >= MAX_ROOMS) {
      return { error: [503, 'too_many_rooms', '服务繁忙，请稍后再试'] };
    }
    const now = nowFn();
    const id = generateRoomCode(rooms);
    const token = randomToken();
    const state = createInitialState(now);
    const name = sanitizeName(body && body.name);
    if (name) state.names[0] = name;
    const room = {
      id: id,
      createdAt: now,
      updatedAt: now,
      version: 1,
      members: [{ tokenHash: hashToken(token) }],
      state: state
    };
    rooms.set(id, room);
    saveRoomsNow();
    return { room: room, token: token, role: 0 };
  }

  function joinRoom(room, body) {
    if (room.members.length >= 2) {
      return { error: [409, 'room_full', '这棵树已经有两个人了'] };
    }
    ensureFresh(room, true);
    const now = nowFn();
    const token = randomToken();
    room.members.push({ tokenHash: hashToken(token) });
    const name = sanitizeName(body && body.name);
    if (name) room.state.names[1] = name;
    bumpRoom(room, now, true);
    return { room: room, token: token, role: 1 };
  }

  function rememberAction(roomId, actionId, record) {
    if (!recentActions.has(roomId)) recentActions.set(roomId, new Map());
    const store = recentActions.get(roomId);
    store.set(actionId, record);
    while (store.size > 30) {
      const first = store.keys().next().value;
      store.delete(first);
    }
  }

  function handleAction(room, role, body) {
    const actionId = typeof body.actionId === 'string' ? body.actionId.slice(0, 80) : '';
    if (!actionId) return { error: [400, 'missing_action_id', '缺少操作编号'] };
    const dedupeKey = role + ':' + actionId;
    const store = recentActions.get(room.id);
    if (store && store.has(dedupeKey)) {
      const cached = store.get(dedupeKey);
      return { result: cached.result, paired: cached.paired, duplicate: true };
    }
    ensureFresh(room, false);
    const now = nowFn();
    const type = body.type;
    const pestSlot = Number.isInteger(body.pestSlot) ? body.pestSlot : null;
    const outcome = applyAction(room.state, role, type, now, pestSlot, { random: rng });
    if (!outcome.ok) {
      if (outcome.status === 409) saveRoomsNow();
      return { error: [outcome.status, outcome.code, outcome.error] };
    }
    rememberAction(room.id, dedupeKey, { result: outcome.result, paired: outcome.paired });
    bumpRoom(room, now, true);
    return { result: outcome.result, paired: outcome.paired };
  }

  function handleName(room, role, body) {
    const name = sanitizeName(body && body.name);
    if (!name) return { error: [400, 'bad_name', '名字不能为空'] };
    const now = nowFn();
    room.state.names[role] = name;
    bumpRoom(room, now, true);
    return {};
  }

  function handleReset(room) {
    const now = nowFn();
    room.state = resetState(room.state, now);
    recentActions.delete(room.id);
    bumpRoom(room, now, true);
    return {};
  }

  function serveSse(req, res, room, role) {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      'Connection': 'keep-alive',
      'X-Accel-Buffering': 'no',
      'X-Content-Type-Options': 'nosniff'
    });
    res.write('retry: 3000\n\n');
    const client = { res: res, role: role };
    const set = getConnections(room.id);
    set.add(client);

    ensureFresh(room, true);
    writeSse(res, 'state', { state: room.state, version: room.version });
    broadcastPresence(room.id);

    const cleanup = function () {
      if (!set.delete(client)) return;
      if (!set.size) connections.delete(room.id);
      else broadcastPresence(room.id);
    };
    res.on('close', cleanup);
    res.on('error', cleanup);
  }

  async function handleRequest(req, res) {
    const url = new URL(req.url || '/', 'http://localhost');
    const pathname = url.pathname;
    const method = req.method || 'GET';

    if (method === 'GET' && (pathname === '/' || pathname === '/index.html')) {
      try {
        const html = readIndex();
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Content-Length': Buffer.byteLength(html),
          'Cache-Control': 'no-cache',
          'X-Content-Type-Options': 'nosniff',
          'Referrer-Policy': 'no-referrer'
        });
        res.end(html);
      } catch (error) {
        sendError(res, 500, 'index_missing', '页面文件不可用');
      }
      return;
    }

    if (method === 'GET' && pathname === '/favicon.ico') {
      res.writeHead(204);
      res.end();
      return;
    }

    if (method === 'GET' && pathname === '/api/health') {
      sendJson(res, 200, { ok: true, rooms: rooms.size, now: nowFn() });
      return;
    }

    if (method === 'POST' && pathname === '/api/rooms') {
      let body;
      try { body = await readJson(req); } catch (error) { return sendError(res, error.status || 400, 'bad_request', error.message); }
      const created = createRoom(body);
      if (created.error) return sendError(res, created.error[0], created.error[1], created.error[2]);
      return sendJson(res, 201, {
        roomId: created.room.id,
        token: created.token,
        role: created.role,
        state: created.room.state,
        version: created.room.version
      });
    }

    const roomMatch = pathname.match(/^\/api\/rooms\/([A-Za-z0-9]{4,12})(?:\/(join|state|events|actions|name|reset))?$/);
    if (!roomMatch) {
      if (pathname.startsWith('/api/')) return sendError(res, 404, 'not_found', '接口不存在');
      sendError(res, 404, 'not_found', '页面不存在');
      return;
    }

    const roomId = getRoomCode(roomMatch[1]);
    const actionPath = roomMatch[2] || '';
    let room = rooms.get(roomId);

    if (method === 'POST' && actionPath === 'join') {
      if (!room) return sendError(res, 404, 'room_not_found', '没有找到这棵树，检查一下房间码');
      let body;
      try { body = await readJson(req); } catch (error) { return sendError(res, error.status || 400, 'bad_request', error.message); }
      const joined = joinRoom(room, body);
      if (joined.error) return sendError(res, joined.error[0], joined.error[1], joined.error[2]);
      broadcastState(room);
      broadcastPresence(room.id);
      return sendJson(res, 200, {
        roomId: room.id,
        token: joined.token,
        role: joined.role,
        state: room.state,
        version: room.version
      });
    }

    if (!room) return sendError(res, 404, 'room_not_found', '没有找到这棵树，可能已经过期');

    const auth = authenticate(req, url, room);
    if (auth.error) return sendError(res, auth.error[0], auth.error[1], auth.error[2]);
    const role = auth.role;

    if (method === 'GET' && actionPath === 'events') {
      serveSse(req, res, room, role);
      return;
    }

    if (method === 'GET' && actionPath === 'state') {
      const fresh = ensureFresh(room, true);
      if (fresh.changed) broadcastState(room);
      return sendJson(res, 200, {
        roomId: room.id,
        role: role,
        state: room.state,
        version: room.version,
        presence: presenceFor(room.id)
      });
    }

    if (method === 'POST' && actionPath === 'actions') {
      let body;
      try { body = await readJson(req); } catch (error) { return sendError(res, error.status || 400, 'bad_request', error.message); }
      const outcome = handleAction(room, role, body);
      if (outcome.error) {
        return sendError(res, outcome.error[0], outcome.error[1], outcome.error[2], {
          state: room.state,
          version: room.version
        });
      }
      broadcastState(room);
      return sendJson(res, 200, {
        ok: true,
        result: outcome.result,
        paired: outcome.paired,
        duplicate: !!outcome.duplicate,
        state: room.state,
        version: room.version
      });
    }

    if (method === 'POST' && actionPath === 'name') {
      let body;
      try { body = await readJson(req); } catch (error) { return sendError(res, error.status || 400, 'bad_request', error.message); }
      const outcome = handleName(room, role, body);
      if (outcome.error) return sendError(res, outcome.error[0], outcome.error[1], outcome.error[2]);
      broadcastState(room);
      return sendJson(res, 200, { ok: true, state: room.state, version: room.version });
    }

    if (method === 'POST' && actionPath === 'reset') {
      handleReset(room);
      broadcastState(room);
      return sendJson(res, 200, { ok: true, state: room.state, version: room.version });
    }

    return sendError(res, 404, 'not_found', '接口不存在');
  }

  function tickActiveRooms() {
    const now = nowFn();
    let dirty = false;
    for (const room of rooms.values()) {
      const set = connections.get(room.id);
      if (!set || !set.size) continue;
      const changed = tick(room.state, now, { offline: false, random: rng });
      const level = checkLevel(room.state, now);
      if (changed || level) {
        room.version++;
        room.updatedAt = now;
        broadcastState(room);
        dirty = true;
      }
    }
    if (dirty) scheduleSave();
  }

  function pruneExpiredRooms() {
    const now = nowFn();
    let removed = 0;
    for (const [id, room] of rooms) {
      const set = connections.get(id);
      if (set && set.size) continue;
      if (now - room.updatedAt > ROOM_TTL_MS) {
        rooms.delete(id);
        recentActions.delete(id);
        removed++;
      }
    }
    if (removed) saveRoomsNow();
  }

  function heartbeat() {
    for (const set of connections.values()) {
      for (const client of set) {
        if (client.res.writableEnded || client.res.destroyed) continue;
        try { client.res.write(': ping\n\n'); } catch (error) {}
      }
    }
  }

  loadRooms();

  const server = http.createServer(function (req, res) {
    handleRequest(req, res).catch(function (error) {
      console.error('[lovers-tree] 请求处理失败:', error);
      if (!res.headersSent) sendError(res, 500, 'server_error', '服务暂时不可用');
      else res.end();
    });
  });

  tickTimer = setInterval(tickActiveRooms, TICK_INTERVAL_MS);
  if (tickTimer.unref) tickTimer.unref();
  heartbeatTimer = setInterval(heartbeat, HEARTBEAT_MS);
  if (heartbeatTimer.unref) heartbeatTimer.unref();
  const pruneTimer = setInterval(pruneExpiredRooms, 60 * 60 * 1000);
  if (pruneTimer.unref) pruneTimer.unref();

  function close() {
    if (closing) return Promise.resolve();
    closing = true;
    clearInterval(tickTimer);
    clearInterval(heartbeatTimer);
    clearInterval(pruneTimer);
    if (saveTimer) {
      clearTimeout(saveTimer);
      saveTimer = null;
    }
    for (const set of connections.values()) {
      for (const client of set) {
        try { client.res.end(); } catch (error) {}
      }
    }
    connections.clear();
    saveRoomsNow();
    return new Promise(function (resolve) {
      if (!server.listening) return resolve();
      server.close(function () { resolve(); });
      if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
    });
  }

  return { server: server, rooms: rooms, close: close, dataFile: dataFile };
}

function localAddresses(port) {
  const listed = [];
  const interfaces = os.networkInterfaces();
  for (const entries of Object.values(interfaces)) {
    for (const entry of entries || []) {
      if (entry.family === 'IPv4' && !entry.internal) {
        listed.push('http://' + entry.address + ':' + port);
      }
    }
  }
  return listed;
}

if (require.main === module) {
  const port = Number(process.env.PORT) || 3000;
  const host = process.env.HOST || '0.0.0.0';
  const app = createTreeServer();
  app.server.listen(port, host, function () {
    console.log('[lovers-tree] 本地访问: http://localhost:' + port);
    for (const address of localAddresses(port)) {
      console.log('[lovers-tree] 手机同一 Wi-Fi 访问: ' + address);
    }
  });
  const shutdown = function () {
    app.close().then(function () { process.exit(0); });
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

module.exports = {
  createTreeServer: createTreeServer,
  STAGES: STAGES,
  ACTIONS: ACTIONS,
  applyAction: applyAction,
  createInitialState: createInitialState,
  tick: tick
};
