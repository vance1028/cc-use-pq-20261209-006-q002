import { identity, need, readJson } from '../lib/proof.js';

export const SCENARIO_LIMIT = 512 * 1024;
export const MAX_STEPS = 800;
export const MAX_REVISION = 0x3ffffffe;
export const MINUTES_PER_DAY = 1440;
export const MAX_LOCAL_DAY = 6;
export const MAX_SESSIONS = 12;
export const STATUS = Object.freeze({ unknown: 0, closed: 1, open: 2, night: 3 });
export const STATUS_NAME = Object.freeze(Object.fromEntries(Object.entries(STATUS).map(([key, value]) => [value, key])));
export const PORT = Object.freeze({
  network: 0, revision: 1, bulletin: 2, lease: 3, manual: 4, tick: 5, active: 6, ack: 7,
});
export const ACK = Object.freeze({ none: 0, current: 1, previous: 2, rejected: 3 });

const stationName = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,47}$/u;
const frameKeys = new Set(['tick', 'radio', 'bulletin', 'manual', 'reboot', 'ack', 'flash', 'observe']);
const headKeys = new Set(['schema', 'station', 'name', 'frames', 'slots']);
const headKeys2 = new Set(['schema', 'station', 'name', 'frames', 'slots', 'sessions']);
const bulletinKeys = new Set(['revision', 'status', 'expires']);
const bulletinKeys2 = new Set(['revision', 'status', 'expires', 'session']);
const sessionKeys = new Set(['id', 'opens', 'closes']);
const boundaryKeys = new Set(['day', 'minute']);

export function localTime(tick) {
  return { day: Math.floor(tick / MINUTES_PER_DAY), minute: tick % MINUTES_PER_DAY };
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function numeric(value, lower, upper) {
  return Number.isInteger(value) && lower <= value && value <= upper;
}

function keysAre(value, known, location) {
  need(isObject(value), 'SCENARIO_FIELD', '字段必须是对象', location);
  for (const key of Object.keys(value)) {
    need(known.has(key), 'SCENARIO_FIELD', '不识别的字段', location + '.' + key);
  }
}

function normalizeBulletin(value, at, sessions) {
  keysAre(value, sessions ? bulletinKeys2 : bulletinKeys, at);
  need(numeric(value.revision, 1, MAX_REVISION), 'SCENARIO_BULLETIN', '通知版号不合规', at);
  need(['closed', 'open', 'night'].includes(value.status), 'SCENARIO_BULLETIN', '通知显示状态不合规', at);
  need(numeric(value.expires, 0, MAX_REVISION), 'SCENARIO_BULLETIN', '有效期不是合法工位时刻', at);
  const result = { revision: value.revision, status: STATUS[value.status], expires: value.expires };
  if (sessions && Object.hasOwn(value, 'session')) {
    need(
      typeof value.session === 'string' && sessions.has(value.session),
      'SCENARIO_BULLETIN', '通知指向未声明的营业场次', at,
    );
    result.session = value.session;
  }
  return result;
}

function normalizeBoundary(value, at) {
  keysAre(value, boundaryKeys, at);
  need(numeric(value.day, 0, MAX_LOCAL_DAY), 'SCENARIO_SESSION', '本地日超出工位历范围', at);
  need(numeric(value.minute, 0, MINUTES_PER_DAY - 1), 'SCENARIO_SESSION', '本地分钟超出日的范围', at);
  return value.day * MINUTES_PER_DAY + value.minute;
}

function normalizeSessions(value) {
  need(Array.isArray(value) && value.length >= 1 && value.length <= MAX_SESSIONS,
    'SCENARIO_SESSION', '营业场次数量超出限制');
  const seen = new Set();
  const sessions = value.map((raw, index) => {
    const at = 'sessions[' + index + ']';
    keysAre(raw, sessionKeys, at);
    need(typeof raw.id === 'string' && stationName.test(raw.id), 'SCENARIO_SESSION', '营业场次标识无效', at);
    need(!seen.has(raw.id), 'SCENARIO_SESSION', '营业场次标识重复', at);
    seen.add(raw.id);
    const opens = normalizeBoundary(raw.opens, at + '.opens');
    const closes = normalizeBoundary(raw.closes, at + '.closes');
    need(opens < closes, 'SCENARIO_SESSION', '营业场次结束必须晚于开始', at);
    return { id: raw.id, opens, closes };
  });
  return sessions.sort((a, b) => a.opens - b.opens || (a.id < b.id ? -1 : 1));
}

function normalizeFrame(frame, index, previousTick, sessions) {
  const at = 'frames[' + index + ']';
  keysAre(frame, frameKeys, at);
  need(numeric(frame.tick, 0, MAX_REVISION) && frame.tick > previousTick, 'SCENARIO_TIME', '时刻必须严格递增', at);
  const result = { tick: frame.tick };
  if (Object.hasOwn(frame, 'radio')) {
    need(typeof frame.radio === 'boolean', 'SCENARIO_FIELD', '无线状态必须是布尔值', at);
    result.radio = frame.radio;
  }
  if (Object.hasOwn(frame, 'manual')) {
    need(typeof frame.manual === 'boolean', 'SCENARIO_FIELD', '手动闭场状态必须是布尔值', at);
    result.manual = frame.manual;
  }
  if (Object.hasOwn(frame, 'bulletin')) {
    result.bulletin = normalizeBulletin(frame.bulletin, at + '.bulletin', sessions);
  }
  if (Object.hasOwn(frame, 'reboot')) {
    need(typeof frame.reboot === 'boolean', 'SCENARIO_FIELD', '复电事件必须是布尔值', at);
    result.reboot = frame.reboot;
  }
  if (Object.hasOwn(frame, 'ack')) {
    need(Object.hasOwn(ACK, frame.ack) && typeof frame.ack === 'string', 'SCENARIO_ACK', '应答口径无效', at);
    result.ack = frame.ack;
  } else {
    result.ack = 'current';
  }
  if (Object.hasOwn(frame, 'flash')) {
    need(frame.flash === 'writable' || frame.flash === 'readonly', 'SCENARIO_FLASH', '槽位写入模式无效', at);
    result.flash = frame.flash;
  } else {
    result.flash = 'writable';
  }
  if (Object.hasOwn(frame, 'observe')) {
    need(typeof frame.observe === 'boolean', 'SCENARIO_FIELD', '观察开关必须是布尔值', at);
    result.observe = frame.observe;
  } else {
    result.observe = true;
  }
  return result;
}

function normalizeSlots(slots) {
  if (slots === undefined) return [0, 0, 0, 0];
  need(Array.isArray(slots) && slots.length === 4, 'SCENARIO_SLOTS', '槽位快照须恰好四项');
  need(slots.every(value => numeric(value, -0x80000000, 0x7fffffff)), 'SCENARIO_SLOTS', '槽位快照值超出范围');
  return [...slots];
}

export function normalizeScenario(value) {
  need(isObject(value), 'SCENARIO_FIELD', '字段必须是对象', 'scenario');
  need(value.schema === 1 || value.schema === 2, 'SCENARIO_VERSION', '不支持此场景版本');
  keysAre(value, value.schema === 2 ? headKeys2 : headKeys, 'scenario');
  need(
    typeof value.station === 'string' && stationName.test(value.station)
      && typeof value.name === 'string' && stationName.test(value.name),
    'SCENARIO_ID', '场站或场景标识无效',
  );
  need(Array.isArray(value.frames) && value.frames.length >= 1 && value.frames.length <= MAX_STEPS,
    'SCENARIO_LIMIT', '场景帧数超出限制');
  const sessions = value.schema === 2 ? normalizeSessions(value.sessions) : null;
  const ids = sessions ? new Set(sessions.map(session => session.id)) : null;
  let last = -1;
  const frames = value.frames.map((frame, index) => {
    const normalized = normalizeFrame(frame, index, last, ids);
    last = normalized.tick;
    return normalized;
  });
  const scenario = { schema: value.schema, name: value.name, station: value.station, slots: normalizeSlots(value.slots), frames };
  if (sessions) scenario.sessions = sessions;
  return { ...scenario, digest: identity(scenario) };
}

export async function loadScenario(path) {
  return normalizeScenario(await readJson(path, SCENARIO_LIMIT));
}
