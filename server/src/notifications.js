import crypto from 'node:crypto';
import { HttpError } from './http.js';

/**
 * 通知中心的数据层（纯函数式小存储）。
 *
 * 不直接依赖 db.js：调用方传一个 `{get(key, dflt), set(key, value)}` 的 kv 即可
 * （extras-infra.js 传的是 db.settings）。所有数据以 JSON 字符串放在 settings 里：
 *   notifications-v1      → 通知条目数组
 *   push-subscriptions-v1 → 推送订阅描述符数组
 *   notify-webhook-url    → 可选的 webhook 地址（由 send 路由读取后 POST）
 */

export const NOTIFICATIONS_KEY = 'notifications-v1';
export const SUBSCRIPTIONS_KEY = 'push-subscriptions-v1';
export const WEBHOOK_URL_KEY = 'notify-webhook-url';
export const NOTIFICATION_LEVELS = ['info', 'success', 'warning', 'error'];

const MAX_TITLE = 200;
const MAX_BODY = 4000;
const MAX_ENDPOINT = 1024;
const MAX_KEYS_JSON = 4096;

function readArray(kv, key) {
  const raw = kv.get(key, '[]');
  if (!raw) return [];
  try {
    const v = JSON.parse(raw);
    return Array.isArray(v) ? v : [];
  } catch {
    return [];
  }
}

function writeArray(kv, key, value) {
  kv.set(key, JSON.stringify(value));
}

/** endpoint 必须是 1..1024 字符的 http(s) URL */
export function validatePushEndpoint(input) {
  if (typeof input !== 'string' || !input.trim()) {
    throw new HttpError(400, '缺少 endpoint', 'MISSING_ENDPOINT');
  }
  const endpoint = input.trim();
  if (endpoint.length > MAX_ENDPOINT) {
    throw new HttpError(400, `endpoint 不能超过 ${MAX_ENDPOINT} 个字符`, 'ENDPOINT_TOO_LONG');
  }
  let u;
  try {
    u = new URL(endpoint);
  } catch {
    throw new HttpError(400, 'endpoint 不是合法 URL', 'BAD_ENDPOINT');
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    throw new HttpError(400, 'endpoint 只支持 http(s) URL', 'BAD_ENDPOINT');
  }
  return endpoint;
}

/**
 * @param {{get: (k: string, dflt?: any) => any, set: (k: string, v: string) => void}} kv
 * @param {{now?: () => number, uuid?: () => string}} [options]
 */
export function createNotificationStore(kv, options = {}) {
  const now = options.now ?? (() => Date.now());
  const uuid = options.uuid ?? (() => crypto.randomUUID());

  return {
    /** GET /api/v1/notifications?since=&limit= → {ok, items, unread, total, nextSince} */
    list(input = {}) {
      const sinceRaw = Number(input.since ?? 0);
      const since = Number.isFinite(sinceRaw) && sinceRaw > 0 ? Math.floor(sinceRaw) : 0;
      const limitRaw = Number(input.limit ?? 100);
      let limit = Number.isFinite(limitRaw) ? Math.floor(limitRaw) : 100;
      if (limit < 1) limit = 1;
      if (limit > 500) limit = 500;
      const all = readArray(kv, NOTIFICATIONS_KEY);
      const sorted = [...all].sort((a, b) => (Number(a.at) || 0) - (Number(b.at) || 0));
      const filtered = since ? sorted.filter((it) => (Number(it.at) || 0) > since) : sorted;
      const items = filtered.slice(0, limit);
      const unread = all.filter((it) => !it.read).length;
      const nextSince = items.length ? items[items.length - 1].at : since;
      return { ok: true, items, unread, total: all.length, nextSince };
    },

    /** 追加一条通知；返回新建的 item（含随机 id 和 at）。 */
    add(input = {}) {
      const title = typeof input.title === 'string' ? input.title.trim() : '';
      if (!title) throw new HttpError(400, 'title 不能为空', 'BAD_TITLE');
      if (title.length > MAX_TITLE) throw new HttpError(400, `title 不能超过 ${MAX_TITLE} 个字符`, 'TITLE_TOO_LONG');
      const body = input.body == null ? '' : String(input.body);
      if (body.length > MAX_BODY) throw new HttpError(400, `body 不能超过 ${MAX_BODY} 个字符`, 'BODY_TOO_LONG');
      const level = input.level == null ? 'info' : String(input.level).toLowerCase();
      if (!NOTIFICATION_LEVELS.includes(level)) {
        throw new HttpError(400, `level 只能是 ${NOTIFICATION_LEVELS.join(' / ')}`, 'BAD_LEVEL');
      }
      const item = { id: uuid(), title, body, level, at: now(), read: false, readAt: null };
      const all = readArray(kv, NOTIFICATIONS_KEY);
      all.push(item);
      writeArray(kv, NOTIFICATIONS_KEY, all);
      return item;
    },

    /** POST /api/v1/notifications/read → {updated, unread} */
    markRead(input = {}) {
      const allFlag = input.all === true;
      const ids = Array.isArray(input.ids) ? input.ids.map((x) => String(x)) : null;
      if (!allFlag && (!ids || ids.length === 0)) {
        throw new HttpError(400, '需要 ids 或 all:true', 'MISSING_TARGET');
      }
      if (ids && ids.length > 1000) throw new HttpError(400, 'ids 一次最多 1000 个', 'TOO_MANY_IDS');
      const idSet = new Set(ids || []);
      const all = readArray(kv, NOTIFICATIONS_KEY);
      let updated = 0;
      for (const it of all) {
        if (!it.read && (allFlag || idSet.has(it.id))) {
          it.read = true;
          it.readAt = now();
          updated++;
        }
      }
      if (updated) writeArray(kv, NOTIFICATIONS_KEY, all);
      return { updated, unread: all.filter((it) => !it.read).length };
    },

    /** 保存/更新一条 push 订阅；同一个 endpoint 重复订阅只更新 keys。 */
    subscribe(input = {}) {
      const endpoint = validatePushEndpoint(input.endpoint);
      let keys = null;
      if (input.keys != null) {
        if (typeof input.keys !== 'object' || Array.isArray(input.keys)) {
          throw new HttpError(400, 'keys 必须是对象', 'BAD_KEYS');
        }
        if (JSON.stringify(input.keys).length > MAX_KEYS_JSON) {
          throw new HttpError(400, 'keys 过大', 'KEYS_TOO_LARGE');
        }
        keys = input.keys;
      }
      const subs = readArray(kv, SUBSCRIPTIONS_KEY);
      const at = now();
      const existing = subs.find((s) => s.endpoint === endpoint);
      if (existing) {
        existing.keys = keys;
        existing.updatedAt = at;
        writeArray(kv, SUBSCRIPTIONS_KEY, subs);
        return { subscription: existing, created: false };
      }
      const subscription = { id: uuid(), endpoint, keys, createdAt: at, updatedAt: at };
      subs.push(subscription);
      writeArray(kv, SUBSCRIPTIONS_KEY, subs);
      return { subscription, created: true };
    },

    listSubscriptions() {
      return readArray(kv, SUBSCRIPTIONS_KEY);
    },

    /** 把 webhook 投递结果挂到对应通知上（不改变通知本身是否读过的状态）。 */
    recordDelivery(id, delivery) {
      const all = readArray(kv, NOTIFICATIONS_KEY);
      const item = all.find((it) => it.id === id);
      if (!item) return null;
      item.delivery = delivery;
      writeArray(kv, NOTIFICATIONS_KEY, all);
      return item;
    },
  };
}

/**
 * 向 `notify-webhook-url` POST 一条通知 JSON。永不抛错：失败记成 {ok:false,error}。
 * 返回的 delivery 结构会存进 notification.delivery。
 */
export async function postWebhook(url, payload, options = {}) {
  const fetchImpl = options.fetch ?? globalThis.fetch;
  const timeoutMs = options.timeoutMs ?? 3000;
  const at = options.now ? options.now() : Date.now();
  try {
    const u = new URL(String(url));
    if (u.protocol !== 'http:' && u.protocol !== 'https:') {
      return { ok: false, status: null, at, error: 'webhook URL 必须是 http(s)' };
    }
    if (typeof fetchImpl !== 'function') return { ok: false, status: null, at, error: 'fetch 不可用' };
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), timeoutMs);
    timer.unref?.();
    try {
      const r = await fetchImpl(u.toString(), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
        signal: ac.signal,
      });
      r?.arrayBuffer?.().catch?.(() => {});
      return { ok: !!r?.ok, status: r?.status ?? null, at, error: r?.ok ? null : `HTTP ${r?.status}` };
    } finally {
      clearTimeout(timer);
    }
  } catch (e) {
    return { ok: false, status: null, at, error: String(e?.message || e).slice(0, 300) };
  }
}
