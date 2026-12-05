// POST /api/complete-payout  { id: payout_xxx, amount: '200.00', env?, profile? }
//   → Rapyd POST /v1/payouts/complete/{payout}/{amount}
// SANDBOX ONLY. Simulates the beneficiary side finishing a payout — in the
// 4.3 bank payout (gb_local_bank) it stands in for the bank completing it,
// so PAYOUT_COMPLETED follows. Rapyd offers it in sandbox only, and here it
// never runs against live: env=live is refused with 403 before any key,
// token or Rapyd call (LIVE_PAYOUTS_DISABLED while live payouts are off,
// SANDBOX_ONLY even when they are on).
// Docs: https://docs.rapyd.net/en/complete-payout.html

import {
  applyCors, methodNotAllowed, readJsonBody, resolveEnv, cleanBody,
  idempotencyKey, rapydRequest, sendError, HttpError,
} from '../../utils/http.js';
import { assertPayoutsAllowed, completePayoutPath } from '../../utils/payouts.js';

const METHODS = ['POST'];

export default async function handler(req, res) {
  if (applyCors(req, res, METHODS)) return;
  if (req.method !== 'POST') return methodNotAllowed(res, METHODS);

  try {
    const input = readJsonBody(req);
    const { env, profile } = resolveEnv(input);
    assertPayoutsAllowed(env);
    if (env !== 'sandbox') {
      throw new HttpError(403, { error: 'SANDBOX_ONLY', message: 'Complete Payout is a sandbox simulation and is never sent to live.' });
    }
    const { id, amount, ...rest } = cleanBody(input);
    const extra = Object.keys(rest);
    if (extra.length) {
      throw new HttpError(400, { error: 'INVALID_BODY', message: `Unexpected field(s): ${extra.slice(0, 5).map((k) => k.slice(0, 32)).join(', ')}` });
    }
    const p = completePayoutPath(id, amount);
    if (p.error) throw new HttpError(400, p);

    const data = await rapydRequest({
      method: 'post', path: p.path, env, profile, idempotencyKey: idempotencyKey(req),
    });
    return res.status(200).json(data);
  } catch (err) {
    return sendError(res, err, 'complete-payout');
  }
}
