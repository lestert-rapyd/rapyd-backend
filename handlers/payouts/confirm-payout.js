// POST /api/confirm-payout  { id: payout_xxx, env?, profile? }
//   → Rapyd POST /v1/payouts/confirm/{payout}
// Accepts the FX quote on a payout created with confirm_automatically: false
// — the 4.2 stablecoin payout (xx_stablecoin_ewallet) waits in Confirmation
// until this call, then moves to Pending → Completed. Outside the quote
// window Rapyd answers 400 ERROR_PAYOUT_RATE_EXPIRED (passed through).
// Docs: https://docs.rapyd.net/en/confirm-payout-with-fx.html
//
// Live: refused. 403 LIVE_PAYOUTS_DISABLED while LIVE_PAYOUTS_ENABLED is
// off (default); with it on, the live gate runs and then 400
// LIVE_FIELD_NOT_ALLOWED — 'confirm-payout' has no live allowlist, because
// the id alone cannot prove the payout is under LIVE_MAX_AMOUNT. Sandbox
// takes only the payout id; Rapyd gets an empty body.

import {
  applyCors, methodNotAllowed, readJsonBody, resolveEnv, cleanBody, assertLive,
  idempotencyKey, rapydRequest, sendError, HttpError,
} from '../../utils/http.js';
import { assertPayoutsAllowed, confirmPayoutPath } from '../../utils/payouts.js';

const METHODS = ['POST'];

export default async function handler(req, res) {
  if (applyCors(req, res, METHODS)) return;
  if (req.method !== 'POST') return methodNotAllowed(res, METHODS);

  try {
    const input = readJsonBody(req);
    const { env, profile } = resolveEnv(input);
    assertPayoutsAllowed(env);
    const { id, ...rest } = cleanBody(input);
    assertLive(req, env, 'confirm-payout', rest);

    const extra = Object.keys(rest);
    if (extra.length) {
      throw new HttpError(400, { error: 'INVALID_BODY', message: `Unexpected field(s): ${extra.slice(0, 5).map((k) => k.slice(0, 32)).join(', ')}` });
    }
    const p = confirmPayoutPath(id);
    if (p.error) throw new HttpError(400, p);

    const data = await rapydRequest({
      method: 'post', path: p.path, env, profile, idempotencyKey: idempotencyKey(req),
    });
    return res.status(200).json(data);
  } catch (err) {
    return sendError(res, err, 'confirm-payout');
  }
}
