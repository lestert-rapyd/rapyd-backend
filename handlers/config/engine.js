/* ── Engine room editor config ──────────────────────────────
   The call-level criteria and expected webhooks (plus beat-level outcome
   routes) the S5 editor publishes; validated by utils/engine-config.js.

   Unlike the Tag Studio's cfg:tags:v1 (one set shared by staging and prod),
   this doc is namespaced PER ENVIRONMENT (decision 13, 4 Dec), so a publish
   from the staging backend can never change what prod shows:

     cfg:engine:v1:<env>        { version, updatedAt, updatedBy, note, calls, async, beats }
     cfg:engine:history:<env>   previous versions, newest first, capped at 20
     cfg:engine:lock:<env>      short NX lock around read-compare-write

   <env> comes from Vercel's own env vars (see engineEnv). GET is public;
   PUT, history and rollback need the admin token. The lock / 409 / history
   logic is the Tag Studio's (handlers/config/tags.js publishDoc). */

import { kvConfigured } from '../../utils/kv.js';
import { HttpError, readJsonBody, sendError } from '../../utils/http.js';
import { validateEngine } from '../../utils/engine-config.js';
import { validateMeta } from '../../utils/tag-config.js';
import {
  HISTORY_MAX, meta, requireAdmin, requireKv, baseVersionOf, readDoc, publishDoc, readHistoryOf,
} from './tags.js';

const EMPTY = Object.freeze({ version: 0, updatedAt: null, updatedBy: null, note: '', calls: {}, async: {}, beats: {} });

const slug = (s) => String(s).toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40);

/**
 * Which environment this backend is: 'production' on the prod deployment,
 * the git branch on a preview ('staging' for the staging branch), a custom
 * Vercel environment's own name, and 'local' off Vercel. Never empty, and
 * never 'production' unless Vercel says so.
 */
export function engineEnv(env = process.env) {
  const v = slug(env.VERCEL_ENV || '');
  if (v === 'production') return 'production';
  let e;
  if (v === 'preview') e = slug(env.VERCEL_GIT_COMMIT_REF || '') || 'preview';
  else if (!v || v === 'development') e = 'local';
  else e = v;
  // A branch (or custom environment) named "production" must not reach prod's key.
  return e === 'production' ? 'preview-production' : e;
}

export function engineStore(env = process.env) {
  const e = engineEnv(env);
  return {
    env: e,
    key: `cfg:engine:v1:${e}`,
    historyKey: `cfg:engine:history:${e}`,
    lockKey: `cfg:engine:lock:${e}`,
    empty: EMPTY,
    name: 'Engine settings',
  };
}

const docOf = (v) => ({ calls: v.doc.calls, async: v.doc.async, beats: v.doc.beats });

/* ── Ops (api/config.js dispatches; CORS is applied there) ── */

/** GET (public) the current doc for this environment · PUT (admin) publish a new version. */
export async function engine(req, res) {
  try {
    const store = engineStore();
    if (req.method === 'GET') {
      res.setHeader('Cache-Control', 'no-store');
      if (!kvConfigured()) return res.status(200).json({ ...EMPTY, env: store.env, configured: false });
      return res.status(200).json({ ...(await readDoc(store)), env: store.env, configured: true });
    }
    requireAdmin(req);
    requireKv();
    const body = readJsonBody(req);
    const baseVersion = baseVersionOf(body);
    const v = validateEngine(body);
    if (!v.ok) throw new HttpError(400, { error: 'INVALID_ENGINE_CONFIG', message: v.errors[0], errors: v.errors });
    const m = validateMeta(body);
    if (!m.ok) throw new HttpError(400, { error: 'INVALID_ENGINE_CONFIG', message: m.errors[0], errors: m.errors });
    const next = await publishDoc(store, { baseVersion, data: docOf(v), updatedBy: m.updatedBy, note: m.note });
    return res.status(200).json({ ...next, env: store.env });
  } catch (err) {
    return sendError(res, err, 'config/engine');
  }
}

/** GET (admin) — who published what in this environment, newest first (metadata only). */
export async function engineHistory(req, res) {
  try {
    requireAdmin(req);
    requireKv();
    res.setHeader('Cache-Control', 'no-store');
    const store = engineStore();
    const [cur, hist] = await Promise.all([readDoc(store), readHistoryOf(store)]);
    return res.status(200).json({ env: store.env, current: meta(cur), history: hist.map(meta) });
  } catch (err) {
    return sendError(res, err, 'config/engine-history');
  }
}

/** POST (admin) { version, baseVersion, updatedBy } — republish an old version as a new one. */
export async function engineRollback(req, res) {
  try {
    requireAdmin(req);
    requireKv();
    const store = engineStore();
    const body = readJsonBody(req);
    const baseVersion = baseVersionOf(body);
    const target = (await readHistoryOf(store)).find((c) => c.version === body.version);
    if (!target) throw new HttpError(404, { error: 'VERSION_NOT_FOUND', message: `v${body.version} is not in the last ${HISTORY_MAX} versions.` });
    // Re-validate: an old version may predate a rule this build now refuses.
    const v = validateEngine(target);
    if (!v.ok) throw new HttpError(422, { error: 'INVALID_ENGINE_CONFIG', message: v.errors[0], errors: v.errors });
    const note = `Rollback to v${target.version}`;
    const m = validateMeta({ updatedBy: body.updatedBy, note });
    const next = await publishDoc(store, { baseVersion, data: docOf(v), updatedBy: m.ok ? m.updatedBy : 'admin', note });
    return res.status(200).json({ ...next, env: store.env });
  } catch (err) {
    return sendError(res, err, 'config/engine-rollback');
  }
}
