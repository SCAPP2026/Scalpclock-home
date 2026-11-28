import { fulfillMerchOrder, alertMerchFailure } from '../../lib/merch-fulfill.js';

const SUPABASE_URL = 'https://fnuqxiflqqejjttxymbz.supabase.co';
const GA4_MEASUREMENT_ID = 'G-M4F7X9HDDW'; // same public ID used by gtag.js on every page

// Server-side GA4 event via the Measurement Protocol. Best-effort — never
// throws, so a missing/misconfigured GA4_API_SECRET or an analytics-side
// outage can never block a real billing event from completing.
async function sendGA4Event(env, clientId, name, params) {
  if (!env.GA4_API_SECRET) return;
  try {
    await fetch(
      `https://www.google-analytics.com/mp/collect?measurement_id=${GA4_MEASUREMENT_ID}&api_secret=${env.GA4_API_SECRET}`,
      {
        method: 'POST',
        body: JSON.stringify({
          // Falls back to a fresh random client_id (not tied to any real
          // visitor) when the checkout session has no ga_client_id — still
          // records the conversion in GA4's totals, just without session
          // attribution back to the original visit.
          client_id: clientId || crypto.randomUUID(),
          events: [{ name, params }],
        }),
      }
    );
  } catch (e) {
    console.error('GA4 event failed:', name, e.message);
  }
}

// Stripe API 2025-03-31 ("basil") moved an invoice's subscription link from
// invoice.subscription / invoice.subscription_details to
// invoice.parent.subscription_details. Live invoices on this account use the
// new shape, so reading only the old fields made both invoice handlers below
// silently no-op (no user_id) — trial-conversion Founder claims, referral
// commissions and payment-failed referral status were never recorded.
// Reads both shapes so it keeps working regardless of the endpoint's API version.
export function invoiceSubscription(inv) {
  const details = inv?.parent?.subscription_details || inv?.subscription_details || null;
  const raw = inv?.subscription || details?.subscription || null;
  const subId = typeof raw === 'string' ? raw : (raw?.id || null);
  return { subId, metadata: details?.metadata || {} };
}

export async function onRequest(context) {
  const { env, request } = context;

  if (request.method !== 'POST') {
    return new Response('Method not allowed', { status: 405 });
  }

  const body      = await request.text();
  const sigHeader = request.headers.get('stripe-signature');

  if (!sigHeader || !env.STRIPE_WEBHOOK_SECRET) {
    return new Response('Missing signature', { status: 400 });
  }

  const valid = await verifyStripeSignature(body, sigHeader, env.STRIPE_WEBHOOK_SECRET);
  if (!valid) {
    return new Response('Invalid signature', { status: 400 });
  }

  const event = JSON.parse(body);

  switch (event.type) {

    case 'checkout.session.completed': {
      const session = event.data.object;

      // Merch shop order (functions/api/shop/checkout.js) — a one-time
      // payment with no account or subscription behind it. Handled entirely
      // here so none of the membership logic below ever runs for it.
      if (session.metadata?.kind === 'merch') {
        try {
          const result = await fulfillMerchOrder(env, session);
          console.log('Merch order', session.id, result.status, result.orderId || '');
          if (result.status === 'created') {
            await sendGA4Event(env, session.metadata?.ga_client_id, 'purchase', {
              transaction_id: session.id,
              value:          session.amount_total != null ? session.amount_total / 100 : undefined,
              currency:       session.currency ? session.currency.toUpperCase() : 'USD',
              items: [{ item_id: 'merch', item_name: 'Merch order' }],
            });
          }
        } catch (e) {
          console.error('MERCH FULFILLMENT FAILED for', session.id, '-', e.message);
          await alertMerchFailure(env, session, e.message);
          // Non-2xx so Stripe retries — the customer has already paid.
          return new Response('Merch fulfillment failed', { status: 500 });
        }
        break;
      }

      const userId  = session.client_reference_id;
      const isFounding = session.metadata?.founding_member === 'true';

      console.log('Checkout completed:', session.customer_email, 'subscription:', session.subscription, 'founding:', isFounding);

      if (userId && env.SUPABASE_SERVICE_ROLE_KEY) {
        // checkout.js decides trial vs no-trial once, at session creation, and
        // stamps it into session metadata — read that instead of assuming every
        // checkout has a trial (Founding Member checkouts never do; a Pro promo
        // checkout may not either). customer.subscription.updated (trialing ->
        // active) still promotes 'trial' -> 'pro' whenever a real trial exists.
        const hadTrial = session.metadata?.trial === '1';
        const hasPromo = Array.isArray(session.discounts) && session.discounts.length > 0;

        // Founding Member claim must be recorded — and the 500-member cap
        // enforced atomically (see claim_founding_member's advisory lock) —
        // BEFORE app_metadata is patched, so a claim that's rejected at the cap
        // can never leave an account reading founding_member:true with no
        // corresponding founding_members row.
        //
        // When this session has a trial, the claim is deliberately DEFERRED
        // to the trial's first real charge (see invoice.payment_succeeded
        // below) rather than made here — a Founder slot should represent a
        // paying member, not someone who merely started (and may cancel) a
        // free trial. This session still only ever grants 'trial' plan
        // access below, never founding_member:true, until that charge lands.
        let founderResult = null;
        if (isFounding && !hadTrial) {
          founderResult = await recordFoundingMember(userId, session.subscription, env.SUPABASE_SERVICE_ROLE_KEY);
          if (founderResult === 'rejected') {
            // Extremely rare: checkout.js's pre-check passed but the atomic
            // claim still lost the race for the last spot (two payments
            // completing at the same instant). The customer has already been
            // charged $1.99 by Stripe by this point, so still grant Pro access
            // — never leave a paying customer with nothing — just don't hand
            // out a Founder slot beyond the cap. Needs a human to reconcile
            // (refund to normal Pro pricing, or a manual cap exception);
            // logged loudly so it surfaces in Cloudflare's function logs.
            console.error('FOUNDING CAP RACE: claim rejected after successful payment. user:', userId,
              'subscription:', session.subscription, '— granted Pro access, no Founder slot assigned. Needs manual review.');
          }
        }

        const patch = {
          id:                  userId,
          plan:                hadTrial ? 'trial' : 'pro',
          stripe_sub_id:       session.subscription || null,
          plan_expired_reason: null,
        };
        if (hasPromo) patch.promo_redeemed = true;
        // 'duplicate' means an earlier delivery of this same webhook already
        // set founding_member:true — leave the patch field unset here so
        // upsertProfile's merge (below) preserves that existing value rather
        // than needing to re-assert it.
        if (founderResult === 'claimed') patch.founding_member = true;

        await upsertProfile(userId, patch, env.SUPABASE_SERVICE_ROLE_KEY);
      }

      // Referral attribution — checked for EVERY paying user, not just
      // founders, since the referred person doesn't need to be a founder
      // themselves, only signed up via one's link. session.metadata.referred_by_code
      // (set by checkout.js from the scalpclock_ref cookie, if present) is
      // passed as a fallback for a visitor who already had an account
      // before ever seeing a referral link — see recordReferralIfAttributed.
      if (userId && env.SUPABASE_SERVICE_ROLE_KEY) {
        await recordReferralIfAttributed(userId, env.SUPABASE_SERVICE_ROLE_KEY, session.metadata?.referred_by_code);
      }

      // Real conversion tracking. Fired server-side (not from the client
      // after Stripe redirect) because a user can close the tab, get
      // interrupted by their bank's 3DS challenge, etc. between paying and
      // returning to /success — client-side purchase events silently miss
      // exactly the sessions most worth measuring accurately.
      await sendGA4Event(env, session.metadata?.ga_client_id, 'purchase', {
        transaction_id: session.id,
        value:          session.amount_total != null ? session.amount_total / 100 : undefined,
        currency:       session.currency ? session.currency.toUpperCase() : 'USD',
        items: [{
          item_id:   isFounding ? 'founding_member' : 'pro',
          item_name: isFounding ? 'Founding Member' : 'Pro',
        }],
      });
      break;
    }

    case 'customer.subscription.updated': {
      const sub    = event.data.object;
      const userId = sub.metadata?.user_id;

      console.log('Subscription updated:', sub.id, 'status:', sub.status, 'user:', userId);

      if (userId && env.SUPABASE_SERVICE_ROLE_KEY && await isCurrentSubscription(userId, sub.id, env.SUPABASE_SERVICE_ROLE_KEY)) {
        let plan;
        let planExpiredReason; // null clears any stale reason; undefined leaves it untouched
        if (sub.status === 'trialing')   { plan = 'trial'; planExpiredReason = null; }
        else if (sub.status === 'active') { plan = 'pro'; planExpiredReason = null; }
        // Card declined but Stripe is still retrying (dunning) — the
        // subscription itself is still live, so this must read differently
        // on the dashboard than a real cancellation (see plan_expired_reason
        // consumers in dashboard.html/settings.html).
        else if (sub.status === 'past_due' || sub.status === 'unpaid') { plan = 'expired'; planExpiredReason = 'payment_failed'; }
        else if (sub.status === 'canceled') { plan = 'free'; planExpiredReason = null; }

        if (plan) {
          await upsertProfile(userId, { id: userId, plan, stripe_sub_id: sub.id, plan_expired_reason: planExpiredReason }, env.SUPABASE_SERVICE_ROLE_KEY);
        }
      }
      break;
    }

    case 'customer.subscription.trial_will_end': {
      const sub = event.data.object;
      console.log('Trial ending soon for customer:', sub.customer,
        'trial ends:', new Date(sub.trial_end * 1000).toISOString());
      break;
    }

    case 'customer.subscription.deleted': {
      const sub    = event.data.object;
      const userId = sub.metadata?.user_id;
      console.log('Subscription cancelled:', sub.id, sub.customer, 'user:', userId);

      if (userId && env.SUPABASE_SERVICE_ROLE_KEY && await isCurrentSubscription(userId, sub.id, env.SUPABASE_SERVICE_ROLE_KEY)) {
        await upsertProfile(userId, { id: userId, plan: 'expired', plan_expired_reason: 'canceled' }, env.SUPABASE_SERVICE_ROLE_KEY);
      }
      break;
    }

    case 'invoice.payment_failed': {
      const inv    = event.data.object;
      const { subId: invSubId, metadata: invSubMeta } = invoiceSubscription(inv);
      const userId = invSubMeta.user_id;
      console.log('Payment failed:', inv.customer_email, inv.id, 'user:', userId, 'subscription:', invSubId);

      // Same stale-subscription guard as customer.subscription.updated/deleted
      // (see isCurrentSubscription's comment) — a failed invoice tied to an
      // OLD subscription (Stripe keeps retrying/dunning a failed invoice for
      // days even after that subscription is cancelled/deleted) must never
      // overwrite plan status for the CURRENT subscription. This was the
      // actual live bug: the account was manually corrected back to 'trial'
      // after a duplicate subscription cleanup, then flipped back to
      // 'expired' with no change on Stripe's side — a delayed/retried
      // invoice.payment_failed for the deleted duplicate, unguarded, was the
      // only handler that could do that.
      if (userId && env.SUPABASE_SERVICE_ROLE_KEY && (!invSubId || await isCurrentSubscription(userId, invSubId, env.SUPABASE_SERVICE_ROLE_KEY))) {
        await upsertProfile(userId, { id: userId, plan: 'expired', plan_expired_reason: 'payment_failed' }, env.SUPABASE_SERVICE_ROLE_KEY);
        await setReferralStatus(userId, 'inactive', env.SUPABASE_SERVICE_ROLE_KEY);
      }
      break;
    }

    case 'invoice.payment_succeeded': {
      const inv    = event.data.object;
      const { subId: invSubId, metadata: invSubMeta } = invoiceSubscription(inv);
      const userId = invSubMeta.user_id;
      console.log('Payment succeeded:', inv.customer_email, inv.id, 'user:', userId, 'amount_paid:', inv.amount_paid, 'billing_reason:', inv.billing_reason);

      if (userId && env.SUPABASE_SERVICE_ROLE_KEY) {
        // Explicitly promote to 'pro' on a real (non-zero) subscription
        // invoice — most notably the trial-end renewal charge, whose
        // billing_reason is 'subscription_cycle' just like any later
        // renewal. customer.subscription.updated (trialing -> active)
        // normally covers this too, but Stripe does not guarantee event
        // *order* between the two, and if that event is ever missed/delayed
        // this would otherwise leave a successfully-charged user stuck
        // reading 'expired' (or 'trial') until the next unrelated webhook —
        // exactly the symptom reported: card charged fine, account still
        // shows Expired. $0 trial-creation invoices (amount_paid === 0)
        // must not flip plan early.
        if (inv.amount_paid > 0 && inv.billing_reason !== 'subscription_create'
            && (!invSubId || await isCurrentSubscription(userId, invSubId, env.SUPABASE_SERVICE_ROLE_KEY))) {
          const patch = { id: userId, plan: 'pro', plan_expired_reason: null };

          // This is also where a Founding Member trial's slot gets claimed —
          // deliberately deferred from checkout.session.completed (see that
          // handler's comment) to the trial's first real charge, so only
          // paying members ever consume one of the 500 spots. Safe to run
          // on every later renewal too: recordFoundingMember/claim_founding_member
          // is idempotent per stripe_subscription_id ('duplicate' once a
          // founding_members row already exists), so this just no-ops after
          // month one.
          const isFoundingSub = invSubMeta.founding_member === 'true';
          if (isFoundingSub) {
            const founderResult = await recordFoundingMember(userId, invSubId, env.SUPABASE_SERVICE_ROLE_KEY);
            if (founderResult === 'claimed') patch.founding_member = true;
            if (founderResult === 'rejected') {
              // Same rare race as checkout.session.completed's cap-race log,
              // just reached via a different path: the trial ran for 3 days
              // and the cap filled from OTHER conversions in the meantime.
              // The customer has already been charged $1.99 by Stripe — grant
              // Pro access regardless, don't hand out a Founder slot beyond
              // the cap, and flag for manual reconciliation.
              console.error('FOUNDING CAP RACE at trial conversion: claim rejected after successful charge. user:', userId,
                'subscription:', invSubId, '— granted Pro access, no Founder slot assigned. Needs manual review.');
            }
          }

          await upsertProfile(userId, patch, env.SUPABASE_SERVICE_ROLE_KEY);
        }

        // Resumes the dashboard's "active" display after a prior failure —
        // does not itself gate commission creation.
        await setReferralStatus(userId, 'active', env.SUPABASE_SERVICE_ROLE_KEY);

        // $0 trial invoices must never create a commission.
        if (inv.amount_paid > 0) {
          await createReferralCommission(userId, inv.id, env.SUPABASE_SERVICE_ROLE_KEY);
        }
      }
      break;
    }

  }

  return new Response(JSON.stringify({ received: true }), {
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
  });
}

// Guards customer.subscription.updated/deleted against acting on a stale or
// duplicate subscription — see checkout.js's findBlockingSubscription for
// the checkout-side half of this fix. If a user ever ends up with two
// Stripe subscriptions for the same account (the exact bug this closes),
// an event about the OLD one (including the customer just deleting it
// themselves in the Stripe dashboard) must never overwrite plan status that
// the CURRENT subscription already set — e.g. deleting a stale duplicate
// must not stomp a freshly-active resubscription back to 'expired'.
// Fails open (treats it as current) when there's no stripe_sub_id on file
// yet, since that's the normal case for the very first event on a brand
// new subscription racing checkout.session.completed's own write.
async function isCurrentSubscription(userId, subId, serviceKey) {
  try {
    const getRes = await fetch(`${SUPABASE_URL}/auth/v1/admin/users/${userId}`, {
      headers: { apikey: serviceKey, Authorization: `Bearer ${serviceKey}` },
    });
    if (!getRes.ok) return true;
    const userData = await getRes.json();
    const appMeta   = (userData?.user?.app_metadata || userData?.app_metadata) || {};
    if (!appMeta.stripe_sub_id) return true;
    return appMeta.stripe_sub_id === subId;
  } catch (e) {
    console.error('isCurrentSubscription check failed:', e.message);
    return true; // fail open — never silently strand plan status over a lookup error
  }
}

// Update Supabase auth app_metadata — no profiles table needed, service role bypasses RLS.
// Fetches the current app_metadata first and merges client-side rather than trusting
// the admin API to deep-merge on our behalf — a plan-only patch (e.g. trial→pro on
// customer.subscription.updated) must never silently drop founding_member/stripe_sub_id
// that an earlier event already set.
async function upsertProfile(userId, patch, serviceKey) {
  try {
    let existing = {};
    try {
      const getRes = await fetch(`${SUPABASE_URL}/auth/v1/admin/users/${userId}`, {
        headers: { apikey: serviceKey, Authorization: `Bearer ${serviceKey}` },
      });
      if (getRes.ok) {
        const userData = await getRes.json();
        existing = (userData?.user?.app_metadata || userData?.app_metadata) || {};
      }
    } catch (e) {
      console.error('Failed to fetch existing app_metadata:', e.message);
    }

    const appMeta = { ...existing };
    if (patch.plan          !== undefined) appMeta.plan          = patch.plan;
    if (patch.stripe_sub_id !== undefined) appMeta.stripe_sub_id = patch.stripe_sub_id;
    if (patch.promo_redeemed !== undefined) appMeta.promo_redeemed = patch.promo_redeemed;
    if (patch.founding_member !== undefined) appMeta.founding_member = patch.founding_member;
    if (patch.plan_expired_reason !== undefined) appMeta.plan_expired_reason = patch.plan_expired_reason;

    const r = await fetch(`${SUPABASE_URL}/auth/v1/admin/users/${userId}`, {
      method:  'PUT',
      headers: {
        apikey:         serviceKey,
        Authorization:  `Bearer ${serviceKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ app_metadata: appMeta }),
    });
    console.log('Auth user updated for:', userId, 'app_metadata:', JSON.stringify(appMeta), 'status:', r.status);
    if (!r.ok) {
      const text = await r.text();
      console.error('Auth update error:', text);
    }
  } catch (e) {
    console.error('Failed to update auth user:', e.message);
  }
}

// Unambiguous alphabet (no 0/O/1/I/L confusion) for founder referral codes.
function generateReferralCode() {
  const alphabet = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
  const bytes = crypto.getRandomValues(new Uint8Array(7));
  return Array.from(bytes, b => alphabet[b % alphabet.length]).join('');
}

// Founder count and cap are the same 500 used by checkout.js's pre-check and
// founding-status.js's public count — duplicated here rather than imported
// per this codebase's existing "keep billing-critical constants in sync
// across files" convention (see checkout.js's comment on FOUNDING_CAP).
const FOUNDING_CAP_FOR_CLAIM = 500;

// Calls the atomic claim_founding_member() Postgres function (advisory-lock +
// count-check + insert in one transaction — see the migration for why a plain
// table INSERT isn't race-safe on its own) instead of inserting directly.
//
// Returns 'claimed' if a Founder slot was actually claimed just now, 'duplicate'
// if this user/subscription already has a Founder row (idempotent replay of an
// already-processed webhook — expected, not an error), or 'rejected' if the
// claim genuinely failed (cap reached, or an unexpected error). The caller
// must only mark the account founding_member:true on 'claimed', and must only
// treat 'rejected' as something needing manual review — not 'duplicate'.
async function recordFoundingMember(userId, subscriptionId, serviceKey) {
  for (let attempt = 0; attempt < 3; attempt++) {
    const code = generateReferralCode();
    try {
      const r = await fetch(`${SUPABASE_URL}/rest/v1/rpc/claim_founding_member`, {
        method:  'POST',
        headers: {
          apikey:         serviceKey,
          Authorization:  `Bearer ${serviceKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          p_user_id:                userId || null,
          p_stripe_subscription_id: subscriptionId || null,
          p_referral_code:          code,
          p_cap:                    FOUNDING_CAP_FOR_CLAIM,
        }),
      });
      if (r.ok) {
        const row = await r.json().catch(() => null);
        console.log('Founding member recorded for:', userId, 'referral_code:', code, 'founder_number:', row?.founder_number);
        return 'claimed';
      }
      const text = await r.text();
      if (text.includes('FOUNDING_CAP_REACHED')) {
        console.error('Founding claim rejected — cap reached at insert time. user:', userId);
        return 'rejected';
      }
      // user_id and stripe_subscription_id are also UNIQUE — a duplicate
      // webhook delivery for an already-processed checkout hits one of those.
      // That's expected, idempotent behavior (Test 3): no second Founder row,
      // and no retry needed (a fresh referral_code can't fix a user_id/
      // subscription_id conflict).
      if (r.status === 409 && (text.includes('user_id') || text.includes('stripe_subscription_id'))) {
        console.log('Founding member already recorded (duplicate webhook) for:', userId);
        return 'duplicate';
      }
      // referral_code is UNIQUE — a collision is vanishingly rare with a
      // 7-char/32-symbol code, but retry with a fresh code rather than fail
      // the whole checkout completion over it.
      if (r.status === 409 && attempt < 2) {
        console.warn('referral_code collision, retrying:', text);
        continue;
      }
      console.error('founding_members claim error:', r.status, text);
      return 'rejected';
    } catch (e) {
      console.error('Failed to record founding member:', e.message);
      return 'rejected';
    }
  }
  return 'rejected';
}

// If this newly-paying user signed up via a founder's referral link/code
// (captured client-side at signup into user_metadata.referred_by_code — see
// login.html), record the referral now, at verified payment, rather than
// trusting user_metadata at signup time (it's client-writable, so it isn't
// safe to treat as commission-bearing truth until real money has moved).
//
// checkoutFallbackCode covers the other real case: a visitor who already
// had a ScalpClock account (so their signup-time metadata has no code)
// before ever visiting a referral link, who then clicks one later and
// checks out — checkout.js forwards the scalpclock_ref cookie into
// session.metadata.referred_by_code at that point (see checkout.js). The
// signup-time value always wins when both exist; this is only used when
// the user has no signup-time attribution at all.
async function recordReferralIfAttributed(referredUserId, serviceKey, checkoutFallbackCode) {
  try {
    const getRes = await fetch(`${SUPABASE_URL}/auth/v1/admin/users/${referredUserId}`, {
      headers: { apikey: serviceKey, Authorization: `Bearer ${serviceKey}` },
    });
    if (!getRes.ok) return;
    const userData = await getRes.json();
    const userMeta = (userData?.user?.user_metadata || userData?.user_metadata) || {};
    const code = userMeta.referred_by_code || checkoutFallbackCode;
    if (!code || typeof code !== 'string') return;

    const founderRes = await fetch(
      `${SUPABASE_URL}/rest/v1/founding_members?referral_code=eq.${encodeURIComponent(code)}&select=user_id`,
      { headers: { apikey: serviceKey, Authorization: `Bearer ${serviceKey}` } }
    );
    const founders   = await founderRes.json().catch(() => []);
    const referrerId = Array.isArray(founders) && founders[0]?.user_id;
    if (!referrerId) { console.warn('Referral code not found:', code); return; }

    if (referrerId === referredUserId) {
      console.warn('Self-referral blocked for user:', referredUserId);
      return;
    }

    const insertRes = await fetch(`${SUPABASE_URL}/rest/v1/referrals`, {
      method:  'POST',
      headers: {
        apikey:         serviceKey,
        Authorization:  `Bearer ${serviceKey}`,
        'Content-Type': 'application/json',
        // referred_user_id is UNIQUE — a subscriber can only ever be
        // attributed to one referrer, ever. A redelivered webhook (or any
        // other double-fire) silently no-ops here instead of erroring.
        // return=representation (not minimal) so we can tell a genuine new
        // insert apart from a suppressed duplicate — only a genuine insert
        // should fire a notification/milestone check below.
        Prefer:         'resolution=ignore-duplicates,return=representation',
      },
      body: JSON.stringify({
        referrer_id:      referrerId,
        referred_user_id: referredUserId,
        referral_code:    code,
      }),
    });
    if (!insertRes.ok) {
      const text = await insertRes.text();
      console.error('referrals insert error:', insertRes.status, text);
      return;
    }
    const inserted = await insertRes.json().catch(() => []);
    if (!Array.isArray(inserted) || inserted.length === 0) return; // duplicate, already recorded
    console.log('Referral recorded:', referrerId, '->', referredUserId, 'code:', code);

    await createNotification(referrerId, 'new_referral', '🎉 New Referral', 'Someone just joined ScalpClock through your link.', serviceKey);
    await maybeNotifyMilestone(referrerId, serviceKey);
  } catch (e) {
    console.error('recordReferralIfAttributed failed:', e.message);
  }
}

// Flips a referred subscriber's referral row between active/inactive on
// payment success/failure — display-only, does not gate commission logic
// (commissions simply stop being created when payments stop succeeding).
async function setReferralStatus(referredUserId, status, serviceKey) {
  try {
    const r = await fetch(`${SUPABASE_URL}/rest/v1/referrals?referred_user_id=eq.${referredUserId}`, {
      method:  'PATCH',
      headers: {
        apikey:         serviceKey,
        Authorization:  `Bearer ${serviceKey}`,
        'Content-Type': 'application/json',
        Prefer:         'return=minimal',
      },
      body: JSON.stringify({ status }),
    });
    if (!r.ok) {
      const text = await r.text();
      console.error('referrals status update error:', r.status, text);
    }
  } catch (e) {
    console.error('setReferralStatus failed:', e.message);
  }
}

// Reads the CURRENT commission rate at the moment of payment (never stored
// on the referral row itself) so existing referrals automatically jump from
// $1.00 to $6.99/mo (referral_program_settings.commission_rate_post_cap,
// raised from $1.99 on 2026-09-25 alongside the $19.99 Pro price) the
// instant the 500th founding spot fills — no backfill needed. Returns null
// (meaning: create no commission) if the program is disabled or settings
// can't be read — fails closed.
async function getCurrentCommissionRate(serviceKey) {
  try {
    const settingsRes = await fetch(
      `${SUPABASE_URL}/rest/v1/referral_program_settings?id=eq.1&select=*`,
      { headers: { apikey: serviceKey, Authorization: `Bearer ${serviceKey}` } }
    );
    const rows     = await settingsRes.json().catch(() => []);
    const settings = Array.isArray(rows) ? rows[0] : null;
    if (!settings || settings.referral_program_enabled === false) return null;

    // Same live-COUNT idiom as functions/api/founding-status.js.
    const countRes = await fetch(`${SUPABASE_URL}/rest/v1/founding_members?select=id`, {
      headers: {
        apikey:        serviceKey,
        Authorization: `Bearer ${serviceKey}`,
        Prefer:        'count=exact',
        Range:         '0-0',
      },
    });
    const range   = countRes.headers.get('content-range'); // "0-0/N"
    const claimed = range ? (parseInt(range.split('/')[1], 10) || 0) : 0;

    return claimed >= settings.founding_member_limit
      ? settings.commission_rate_post_cap
      : settings.commission_rate_pre_cap;
  } catch (e) {
    console.error('getCurrentCommissionRate failed:', e.message);
    return null;
  }
}

// Creates one referral_commissions row for a successful recurring payment.
// stripe_invoice_id is UNIQUE, so Stripe's at-least-once webhook redelivery
// can never double-pay the same invoice.
async function createReferralCommission(referredUserId, invoiceId, serviceKey) {
  try {
    const refRes = await fetch(
      `${SUPABASE_URL}/rest/v1/referrals?referred_user_id=eq.${referredUserId}&select=referrer_id`,
      { headers: { apikey: serviceKey, Authorization: `Bearer ${serviceKey}` } }
    );
    const refs       = await refRes.json().catch(() => []);
    const referrerId = Array.isArray(refs) && refs[0]?.referrer_id;
    if (!referrerId) return; // this subscriber wasn't referred by anyone

    const rate = await getCurrentCommissionRate(serviceKey);
    if (rate == null) return;

    const insertRes = await fetch(`${SUPABASE_URL}/rest/v1/referral_commissions`, {
      method:  'POST',
      headers: {
        apikey:         serviceKey,
        Authorization:  `Bearer ${serviceKey}`,
        'Content-Type': 'application/json',
        // return=representation so a genuine insert is distinguishable from
        // a suppressed duplicate (Stripe webhook redelivery) — only a
        // genuine insert should fire a notification below.
        Prefer:         'resolution=ignore-duplicates,return=representation',
      },
      body: JSON.stringify({
        referrer_id:       referrerId,
        subscriber_id:     referredUserId,
        stripe_invoice_id: invoiceId,
        amount:            rate,
      }),
    });
    if (!insertRes.ok) {
      const text = await insertRes.text();
      console.error('referral_commissions insert error:', insertRes.status, text);
      return;
    }
    const inserted = await insertRes.json().catch(() => []);
    if (!Array.isArray(inserted) || inserted.length === 0) return; // duplicate invoice, already recorded
    console.log('Commission recorded:', referrerId, 'for', referredUserId, '$' + rate);

    await createNotification(referrerId, 'commission', '💰 Commission Earned', `You earned $${Number(rate).toFixed(2)} from a referral.`, serviceKey);
  } catch (e) {
    console.error('createReferralCommission failed:', e.message);
  }
}

// Fire-and-forget in-app notification. Best-effort — a failure here must
// never break referral/commission recording itself (called after the write
// it's reporting on has already succeeded).
async function createNotification(userId, type, title, body, serviceKey) {
  try {
    const r = await fetch(`${SUPABASE_URL}/rest/v1/notifications`, {
      method:  'POST',
      headers: {
        apikey:         serviceKey,
        Authorization:  `Bearer ${serviceKey}`,
        'Content-Type': 'application/json',
        Prefer:         'return=minimal',
      },
      body: JSON.stringify({ user_id: userId, type, title, body }),
    });
    if (!r.ok) console.error('notifications insert error:', r.status, await r.text());
  } catch (e) {
    console.error('createNotification failed:', e.message);
  }
}

const MILESTONE_THRESHOLDS = [1, 5, 10, 25];

// Same live-COUNT-via-Range idiom as founding-status.js/getCurrentCommissionRate.
async function countActiveReferrals(referrerId, serviceKey) {
  const r = await fetch(
    `${SUPABASE_URL}/rest/v1/referrals?referrer_id=eq.${referrerId}&status=eq.active&select=id`,
    {
      headers: {
        apikey:        serviceKey,
        Authorization: `Bearer ${serviceKey}`,
        Prefer:        'count=exact',
        Range:         '0-0',
      },
    }
  );
  const range = r.headers.get('content-range'); // "0-0/N"
  return range ? (parseInt(range.split('/')[1], 10) || 0) : 0;
}

// Fires once, the moment a referrer's active-referral count exactly crosses
// a threshold — checked right after a new referral insert.
async function maybeNotifyMilestone(referrerId, serviceKey) {
  try {
    const count = await countActiveReferrals(referrerId, serviceKey);
    if (MILESTONE_THRESHOLDS.includes(count)) {
      await createNotification(
        referrerId,
        'milestone',
        '🏅 Milestone Unlocked',
        `You've reached ${count} active referral${count === 1 ? '' : 's'}!`,
        serviceKey
      );
    }
  } catch (e) {
    console.error('maybeNotifyMilestone failed:', e.message);
  }
}

async function verifyStripeSignature(payload, sigHeader, secret) {
  const parts    = Object.fromEntries(sigHeader.split(',').map(p => p.split('=')));
  const sigs     = sigHeader.match(/v1=([a-f0-9]+)/g)?.map(s => s.slice(3)) ?? [];
  const timestamp = parts.t;
  if (!timestamp || sigs.length === 0) return false;

  const encoder  = new TextEncoder();
  const key      = await crypto.subtle.importKey(
    'raw', encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false, ['sign']
  );

  const signed   = await crypto.subtle.sign('HMAC', key, encoder.encode(`${timestamp}.${payload}`));
  const expected = Array.from(new Uint8Array(signed)).map(b => b.toString(16).padStart(2, '0')).join('');

  return sigs.some(s => s === expected);
}
