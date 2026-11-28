/**
 * functions/api/stripe/webhook.js — invoice payload shape regression test.
 *
 * Stripe API 2025-03-31+ puts an invoice's subscription link under
 * invoice.parent.subscription_details instead of invoice.subscription /
 * invoice.subscription_details. The invoice handlers used to read only the
 * old fields, so on live (new-shape) invoices they silently did nothing:
 * trial-conversion Founder claims, referral commissions and payment-failed
 * referral status were never recorded. This test sends both shapes through
 * the real onRequest (signed payload) and checks the side effects.
 * All Stripe/Supabase calls are mocked — no live credentials or network.
 * Run with: node tests/stripe-webhook-invoice-shape.test.mjs
 */
import { onRequest, invoiceSubscription } from '../functions/api/stripe/webhook.js';

let passed = 0, failed = 0;
function assert(condition, label) {
  if (condition) { console.log(`  ✓ ${label}`); passed++; }
  else { console.error(`  ✗ FAIL: ${label}`); failed++; }
}

const SECRET = 'whsec_test_fake';
const ENV = { STRIPE_WEBHOOK_SECRET: SECRET, SUPABASE_SERVICE_ROLE_KEY: 'fake-service-key' };
const USER = '2616286a-ed46-434d-8d7e-1bcd7174a60b';
const SUB  = 'sub_TEST123';

async function sign(payload) {
  const t = Math.floor(Date.now() / 1000);
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey('raw', enc.encode(SECRET), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', key, enc.encode(`${t}.${payload}`));
  const hex = Array.from(new Uint8Array(sig)).map(b => b.toString(16).padStart(2, '0')).join('');
  return `t=${t},v1=${hex}`;
}

// Records every outbound call; answers like Supabase would for a user whose
// current subscription is SUB.
function installFetchMock() {
  const calls = [];
  globalThis.fetch = async (url, opts = {}) => {
    url = String(url);
    calls.push({ url, method: opts.method || 'GET', body: opts.body ? JSON.parse(opts.body) : null });
    const json = (obj, status = 200, headers = {}) =>
      new Response(JSON.stringify(obj), { status, headers: { 'Content-Type': 'application/json', ...headers } });
    if (url.includes('/auth/v1/admin/users/')) {
      return json({ id: USER, app_metadata: { plan: 'pro', stripe_sub_id: SUB }, user_metadata: {} });
    }
    if (url.includes('/rpc/claim_founding_member')) return json({ founder_number: 13 });
    if (url.includes('/rest/v1/referrals?referred_user_id') && (opts.method || 'GET') === 'GET') return json([{ referrer_id: 'ref-1' }]);
    if (url.includes('/rest/v1/referral_program_settings')) {
      return json([{ referral_program_enabled: true, founding_member_limit: 500, commission_rate_pre_cap: 1.0, commission_rate_post_cap: 6.99 }]);
    }
    if (url.includes('/rest/v1/founding_members?select=id')) return json([], 200, { 'content-range': '0-0/10' });
    if (url.includes('/rest/v1/referral_commissions')) return json([{ id: 1 }], 201);
    return json([], 200);
  };
  return calls;
}

async function send(event) {
  const body = JSON.stringify(event);
  const req = new Request('https://scalpclock.com/api/stripe/webhook', {
    method: 'POST', body, headers: { 'stripe-signature': await sign(body) },
  });
  return onRequest({ env: ENV, request: req });
}

const META = { founding_member: 'true', user_id: USER };
const newShape = (extra) => ({
  id: 'in_new', amount_paid: 199, billing_reason: 'subscription_cycle', customer_email: 'x@example.com',
  parent: { type: 'subscription_details', subscription_details: { metadata: META, subscription: SUB } },
  ...extra,
});
const oldShape = (extra) => ({
  id: 'in_old', amount_paid: 199, billing_reason: 'subscription_cycle', customer_email: 'x@example.com',
  subscription: SUB, subscription_details: { metadata: META },
  ...extra,
});

console.log('invoiceSubscription()');
assert(invoiceSubscription(newShape()).subId === SUB, 'reads subscription id from parent.subscription_details');
assert(invoiceSubscription(newShape()).metadata.user_id === USER, 'reads metadata from parent.subscription_details');
assert(invoiceSubscription(oldShape()).subId === SUB, 'still reads legacy invoice.subscription');
assert(invoiceSubscription(oldShape()).metadata.user_id === USER, 'still reads legacy subscription_details');
assert(invoiceSubscription({ subscription: { id: SUB } }).subId === SUB, 'handles an expanded subscription object');
assert(invoiceSubscription({}).subId === null && Object.keys(invoiceSubscription({}).metadata).length === 0, 'empty invoice → no sub, empty metadata');

for (const [label, shape] of [['new (basil) shape', newShape], ['legacy shape', oldShape]]) {
  console.log(`\ninvoice.payment_succeeded — ${label}`);
  let calls = installFetchMock();
  let res = await send({ type: 'invoice.payment_succeeded', data: { object: shape() } });
  assert(res.status === 200, 'returns 200');
  const claim = calls.find(c => c.url.includes('/rpc/claim_founding_member'));
  assert(claim && claim.body.p_user_id === USER && claim.body.p_stripe_subscription_id === SUB, 'claims the Founder slot for the right user + subscription');
  const put = calls.filter(c => c.method === 'PUT').pop();
  assert(put && put.body.app_metadata.plan === 'pro' && put.body.app_metadata.founding_member === true, 'sets plan=pro and founding_member=true');
  const comm = calls.find(c => c.url.includes('/rest/v1/referral_commissions') && c.method === 'POST');
  assert(comm && comm.body.stripe_invoice_id === shape().id && comm.body.amount === 1.0, 'creates the referral commission');

  console.log(`invoice.payment_failed — ${label}`);
  calls = installFetchMock();
  res = await send({ type: 'invoice.payment_failed', data: { object: shape({ amount_paid: 0 }) } });
  assert(res.status === 200, 'returns 200');
  const failPut = calls.filter(c => c.method === 'PUT').pop();
  assert(failPut && failPut.body.app_metadata.plan === 'expired' && failPut.body.app_metadata.plan_expired_reason === 'payment_failed', 'marks plan expired / payment_failed');
  const refPatch = calls.find(c => c.method === 'PATCH' && c.url.includes('/rest/v1/referrals'));
  assert(refPatch && refPatch.body.status === 'inactive', 'sets referral status inactive');
}

console.log('\ninvoice.payment_succeeded — stale subscription is ignored');
{
  const calls = installFetchMock();
  const stale = newShape();
  stale.parent.subscription_details.subscription = 'sub_OLD_DUPLICATE';
  await send({ type: 'invoice.payment_succeeded', data: { object: stale } });
  assert(!calls.some(c => c.url.includes('/rpc/claim_founding_member')), 'no Founder claim for a non-current subscription');
  assert(!calls.some(c => c.method === 'PUT'), 'no plan change for a non-current subscription');
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
