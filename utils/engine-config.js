/* ── Engine room editor config validator ─────────────────────
   The published engine config (cfg:engine:v1:<env>, see
   handlers/config/engine.js) is what the S5 editor writes and every viewer's
   engine room overlays on its code defaults. Mirror of the frontend's
   paybridge/js/tags/registry.js EXPECT / ASYNC — keep outcomes, ops and link
   targets in sync. Size, length and control-character limits follow
   utils/tag-config.js LIMITS.

   Shape (unknown properties are dropped; request templates are deferred):

     calls[callId]  — list of variants, the first whose `path` is a substring
                      of the call's path wins. Call-level: shared by every beat
                      that makes the call.
       { path?, label?, success?|action?|failure?: Outcome }
       Outcome = { criteria: [{ path, op, value? }], sync: [Webhook],
                   async?: asyncId, confirm? }
       Webhook = { type | anyOf: [type], links: { <path>: target },
                   updates?, confirm? }
     async[asyncId] — { title, trigger?, sync: [Webhook] }
     beats['U04:4'] — beat-level: { call?, routes: { <outcome>: 'P08 · …' } },
                      the outcome groups that beat shows and where each goes.

   The frontend still escapes every string and ignores what it doesn't
   understand; this is the first wall, not the only one. */

import { LIMITS } from './tag-config.js';

export const OUTCOMES = ['success', 'action', 'failure'];
export const CRITERIA_OPS = ['eq', 'neq', 'in', 'exists'];
export const LINK_TARGETS = ['payment', 'customer', 'card', 'payout', 'ref', 'checkout'];

export const ENGINE_LIMITS = {
  bytes: LIMITS.bytes,
  calls: LIMITS.entries,
  async: 50,
  beats: LIMITS.slots,
  variants: 5,
  criteria: LIMITS.conds,
  webhooks: 10,
  links: 5,
  anyOf: 5,
  inValues: LIMITS.inValues,
  value: 100,
  text: 60,
  trigger: 120,
};

const ID_RE = /^[a-z0-9-]{1,40}$/;                    // call and async ids: 'pay', 'ac-1', 'po-settle'
const BEAT_RE = /^[A-Z][A-Z0-9]{1,7}:[0-9]{1,2}$/;    // '<use case>:<beat>' e.g. 'U04:4'
const PATH_RE = /^[A-Za-z0-9_]{1,40}(\.[A-Za-z0-9_]{1,40}|\[[0-9]{1,3}\]){0,8}$/; // data.status, data.items[0].id
const CALL_PATH_RE = /^[A-Za-z0-9_/{}.-]{1,80}$/;     // a substring of the call's path: '/hosted/', '/v1/payments'
const TYPE_RE = /^[A-Z][A-Z0-9_]{1,59}$/;             // PAYMENT_COMPLETED
// eslint-disable-next-line no-control-regex
const CONTROL_RE = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const scalar = (v) => v === null || ['string', 'number', 'boolean'].includes(typeof v) && (typeof v !== 'number' || Number.isFinite(v));

function checkText(v, max, where, errors, { optional = false } = {}) {
  if (v === undefined && optional) return undefined;
  if (typeof v !== 'string' || !v.trim()) { errors.push(`${where} must be a non-empty string`); return undefined; }
  if (v.length > max) errors.push(`${where} is longer than ${max} characters`);
  if (CONTROL_RE.test(v)) errors.push(`${where} contains control characters`);
  return v.trim();
}

function checkBool(o, prop, where, errors) {
  if (o[prop] === undefined) return {};
  if (typeof o[prop] !== 'boolean') { errors.push(`${where}.${prop} must be a boolean`); return {}; }
  return o[prop] ? { [prop]: true } : {};
}

function checkValue(v, where, errors) {
  if (typeof v === 'string' && (v.length > ENGINE_LIMITS.value || CONTROL_RE.test(v))) {
    errors.push(`${where} is too long or has control characters`);
  }
}

function checkCriterion(c, where, errors) {
  if (!isObj(c)) { errors.push(`${where} must be an object`); return null; }
  if (typeof c.path !== 'string' || !PATH_RE.test(c.path)) errors.push(`${where}.path must be a response field path like data.status`);
  if (!CRITERIA_OPS.includes(c.op)) errors.push(`${where}.op must be one of ${CRITERIA_OPS.join(', ')}`);
  const v = c.value;
  if ((c.op === 'eq' || c.op === 'neq') && !scalar(v)) errors.push(`${where}.value must be a string, number, boolean or null`);
  if (c.op === 'in') {
    if (!(Array.isArray(v) && v.length >= 1 && v.length <= ENGINE_LIMITS.inValues && v.every(scalar))) {
      errors.push(`${where}.value must be a list of 1 to ${ENGINE_LIMITS.inValues} plain values`);
    } else v.forEach((x, i) => checkValue(x, `${where}.value[${i}]`, errors));
  }
  if (c.op === 'exists' && v !== undefined && typeof v !== 'boolean') errors.push(`${where}.value must be true/false or omitted`);
  checkValue(v, `${where}.value`, errors);
  return { path: c.path, op: c.op, ...(v !== undefined ? { value: v } : {}) };
}

function checkWebhook(w, where, errors) {
  if (!isObj(w)) { errors.push(`${where} must be an object`); return null; }
  const out = {};
  if (w.type !== undefined && w.anyOf !== undefined) errors.push(`${where} needs "type" or "anyOf", not both`);
  if (w.anyOf !== undefined) {
    if (!(Array.isArray(w.anyOf) && w.anyOf.length >= 1 && w.anyOf.length <= ENGINE_LIMITS.anyOf
      && w.anyOf.every((t) => typeof t === 'string' && TYPE_RE.test(t)))) {
      errors.push(`${where}.anyOf must be 1 to ${ENGINE_LIMITS.anyOf} webhook types like PAYMENT_COMPLETED`);
    }
    out.anyOf = w.anyOf;
  } else if (typeof w.type !== 'string' || !TYPE_RE.test(w.type)) {
    errors.push(`${where}.type must be a webhook type like PAYMENT_COMPLETED`);
  } else out.type = w.type;
  if (!isObj(w.links)) errors.push(`${where}.links must be an object`);
  else {
    const paths = Object.keys(w.links);
    if (paths.length > ENGINE_LIMITS.links) errors.push(`${where}.links has more than ${ENGINE_LIMITS.links} fields`);
    out.links = {};
    for (const p of paths.slice(0, ENGINE_LIMITS.links)) {
      if (!PATH_RE.test(p)) { errors.push(`${where}.links: "${p.slice(0, 60)}" is not a field path`); continue; }
      if (!LINK_TARGETS.includes(w.links[p])) { errors.push(`${where}.links["${p}"] must be one of ${LINK_TARGETS.join(', ')}`); continue; }
      out.links[p] = w.links[p];
    }
  }
  const updates = checkText(w.updates, ENGINE_LIMITS.text, `${where}.updates`, errors, { optional: true });
  return { ...out, ...(updates ? { updates } : {}), ...checkBool(w, 'confirm', where, errors) };
}

function checkWebhooks(list, where, errors) {
  if (list === undefined) return [];
  if (!Array.isArray(list)) { errors.push(`${where} must be a list`); return []; }
  if (list.length > ENGINE_LIMITS.webhooks) errors.push(`${where} has more than ${ENGINE_LIMITS.webhooks} webhooks`);
  return list.slice(0, ENGINE_LIMITS.webhooks).map((w, i) => checkWebhook(w, `${where}[${i}]`, errors));
}

function checkOutcome(o, where, errors) {
  if (!isObj(o)) { errors.push(`${where} must be an object`); return null; }
  let criteria = [];
  if (o.criteria !== undefined) {
    if (!Array.isArray(o.criteria)) errors.push(`${where}.criteria must be a list`);
    else {
      if (o.criteria.length > ENGINE_LIMITS.criteria) errors.push(`${where}.criteria has more than ${ENGINE_LIMITS.criteria} rows`);
      criteria = o.criteria.slice(0, ENGINE_LIMITS.criteria).map((c, i) => checkCriterion(c, `${where}.criteria[${i}]`, errors));
    }
  }
  const sync = checkWebhooks(o.sync, `${where}.sync`, errors);
  const out = { criteria, sync };
  if (o.async !== undefined) {
    if (typeof o.async !== 'string' || !ID_RE.test(o.async)) errors.push(`${where}.async must match ${ID_RE}`);
    else out.async = o.async;
  }
  return { ...out, ...checkBool(o, 'confirm', where, errors) };
}

function checkVariant(v, where, errors) {
  if (!isObj(v)) { errors.push(`${where} must be an object`); return null; }
  const out = {};
  if (v.path !== undefined) {
    if (typeof v.path !== 'string' || !CALL_PATH_RE.test(v.path)) errors.push(`${where}.path must match ${CALL_PATH_RE}`);
    else out.path = v.path;
  }
  const label = checkText(v.label, ENGINE_LIMITS.text, `${where}.label`, errors, { optional: true });
  if (label) out.label = label;
  let any = false;
  for (const k of Object.keys(v)) {
    if (k === 'path' || k === 'label') continue;
    if (!OUTCOMES.includes(k)) { errors.push(`${where}: unknown outcome "${k.slice(0, 40)}" (use ${OUTCOMES.join(', ')})`); continue; }
    out[k] = checkOutcome(v[k], `${where}.${k}`, errors);
    any = true;
  }
  if (!any) errors.push(`${where} needs at least one outcome (${OUTCOMES.join(', ')})`);
  return out;
}

function checkMap(obj, name, max, keyRe, where, errors, each) {
  const out = {};
  if (obj === undefined) return out;
  if (!isObj(obj)) { errors.push(`${where} must be an object`); return out; }
  const keys = Object.keys(obj);
  if (keys.length > max) { errors.push(`${where} has more than ${max} ${name}`); return out; }
  for (const k of keys) {
    if (!keyRe.test(k)) { errors.push(`${where}: "${k.slice(0, 60)}" must match ${keyRe}`); continue; }
    out[k] = each(obj[k], `${where}["${k}"]`);
  }
  return out;
}

function checkCall(list, where, errors) {
  if (!Array.isArray(list) || !list.length) { errors.push(`${where} must be a non-empty list of variants`); return null; }
  if (list.length > ENGINE_LIMITS.variants) errors.push(`${where} has more than ${ENGINE_LIMITS.variants} variants`);
  return list.slice(0, ENGINE_LIMITS.variants).map((v, i) => checkVariant(v, `${where}[${i}]`, errors));
}

function checkAsync(a, where, errors) {
  if (!isObj(a)) { errors.push(`${where} must be an object`); return null; }
  const title = checkText(a.title, ENGINE_LIMITS.text, `${where}.title`, errors);
  const trigger = checkText(a.trigger, ENGINE_LIMITS.trigger, `${where}.trigger`, errors, { optional: true });
  return { title, ...(trigger ? { trigger } : {}), sync: checkWebhooks(a.sync, `${where}.sync`, errors) };
}

function checkBeat(b, where, errors) {
  if (!isObj(b)) { errors.push(`${where} must be an object`); return null; }
  const out = {};
  if (b.call !== undefined) {
    if (typeof b.call !== 'string' || !ID_RE.test(b.call)) errors.push(`${where}.call must match ${ID_RE}`);
    else out.call = b.call;
  }
  if (!isObj(b.routes)) { errors.push(`${where}.routes must be an object`); return out; }
  out.routes = {};
  for (const k of Object.keys(b.routes)) {
    if (!OUTCOMES.includes(k)) { errors.push(`${where}.routes: unknown outcome "${k.slice(0, 40)}" (use ${OUTCOMES.join(', ')})`); continue; }
    const r = checkText(b.routes[k], ENGINE_LIMITS.text, `${where}.routes.${k}`, errors);
    if (r) out.routes[k] = r;
  }
  return out;
}

/**
 * Validate a PUT body's engine doc { calls, async, beats }. Returns
 * { ok: true, doc } (a clean copy: unknown properties dropped) or
 * { ok: false, errors: [...] }.
 */
export function validateEngine(input) {
  if (!isObj(input)) return { ok: false, errors: ['the engine config must be an object'] };
  const raw = { calls: input.calls, async: input.async, beats: input.beats };
  let size;
  try { size = JSON.stringify(raw).length; } catch { return { ok: false, errors: ['the engine config is not serialisable'] }; }
  if (size > ENGINE_LIMITS.bytes) return { ok: false, errors: [`the engine config is larger than ${ENGINE_LIMITS.bytes} bytes`] };
  const errors = [];
  const doc = {
    calls: checkMap(raw.calls, 'calls', ENGINE_LIMITS.calls, ID_RE, 'calls', errors, (v, w) => checkCall(v, w, errors)),
    async: checkMap(raw.async, 'async events', ENGINE_LIMITS.async, ID_RE, 'async', errors, (v, w) => checkAsync(v, w, errors)),
    beats: checkMap(raw.beats, 'beats', ENGINE_LIMITS.beats, BEAT_RE, 'beats', errors, (v, w) => checkBeat(v, w, errors)),
  };
  return errors.length ? { ok: false, errors: errors.slice(0, 50) } : { ok: true, doc };
}
