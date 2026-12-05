// POST /api/update-customer → Rapyd POST /v1/customers/{customer}
// "Make this my default card": sets the customer's default_payment_method to
// one of its saved card_*** tokens. Only that one field is forwarded. Sandbox
// only for now: there is no live allowlist for 'update-customer', so
// assertLive() refuses it in live with LIVE_FIELD_NOT_ALLOWED (fail closed).
// Body: { customer: 'cus_…', env, profile, default_payment_method: 'card_…' }

import {
  applyCors, methodNotAllowed, readJsonBody, resolveEnv, cleanBody, assertLive,
  idempotencyKey, rapydRequest, sendError,
} from '../../utils/http.js';

const METHODS = ['POST'];
const CUSTOMER_ID = /^cus_[a-f0-9]+$/i;
const CARD_ID = /^card_[a-f0-9]+$/i;

export default async function handler(req, res) {
  if (applyCors(req, res, METHODS)) return;
  if (req.method !== 'POST') return methodNotAllowed(res, METHODS);

  try {
    const input = readJsonBody(req);
    const { env, profile } = resolveEnv(input);
    const { customer, ...rest } = cleanBody(input);
    if (typeof customer !== 'string' || !CUSTOMER_ID.test(customer)) {
      return res.status(400).json({ error: 'INVALID_ID', message: 'Missing or invalid customer id' });
    }
    const card = rest.default_payment_method;
    if (typeof card !== 'string' || !CARD_ID.test(card)) {
      return res.status(400).json({ error: 'INVALID_ID', message: 'Missing or invalid default_payment_method (card_*** id)' });
    }
    const body = { default_payment_method: card };
    assertLive(req, env, 'update-customer', body);

    const data = await rapydRequest({
      method: 'post', path: `/v1/customers/${customer}`, body, env, profile,
      idempotencyKey: idempotencyKey(req),
    });
    return res.status(200).json(data);
  } catch (err) {
    return sendError(res, err, 'update-customer');
  }
}
