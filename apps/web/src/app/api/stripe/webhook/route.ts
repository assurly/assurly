import { NextResponse } from 'next/server';
import Stripe from 'stripe';
import { z } from 'zod';
import {
  ApiError,
  emptyObjectSchema,
  RATE_LIMITS,
  secureRoute,
} from '../../../../utils/apiSecurity';
import { getAdminDbAdapter } from '../../../../utils/dbAdapter';
import { getStripeClient, getStripeWebhookSecret } from '../../../../utils/stripe';
import {
  isThinStripeEventPayload,
  processStripeEvent,
  processThinStripeEvent,
  readThinStripeEventNotification,
  StripeBillingValidationError,
} from '../../../../utils/stripeBilling';

// Stripe retries webhooks that don't respond within its own timeout, and this handler makes
// several sequential Stripe API calls (retrieve session, subscription, customer) before it can
// acknowledge — give it headroom above Vercel's default serverless duration.
export const maxDuration = 30;

export const POST = secureRoute(
  {
    routeId: 'stripe:webhook',
    auth: 'none',
    query: emptyObjectSchema,
    params: emptyObjectSchema,
    body: z.string().max(1024 * 1024),
    bodyMode: 'raw',
    maxBodyBytes: 1024 * 1024,
    rateLimit: RATE_LIMITS.webhook,
  },
  async ({ request, body }) => {
    const webhookSecret = getStripeWebhookSecret();
    const signature = request.headers.get('stripe-signature');
    if (!signature || signature.length > 1024) {
      throw new ApiError(400, 'invalid_webhook', 'Invalid webhook event.');
    }
    try {
      const stripe = getStripeClient();
      // Verify the signature before opening the admin database. A thin notification
      // is not a snapshot Event; constructEvent throws a plain Error for it, which
      // this route would otherwise turn into HTTP 500.
      if (isThinStripeEventPayload(body)) {
        const notification = readThinStripeEventNotification(
          stripe.parseEventNotification(body, signature, webhookSecret),
        );
        const result = await processThinStripeEvent(stripe, getAdminDbAdapter(), notification);
        return NextResponse.json({ received: true, result });
      }
      const event = stripe.webhooks.constructEvent(body, signature, webhookSecret);
      const result = await processStripeEvent(stripe, getAdminDbAdapter(), event);
      return NextResponse.json({ received: true, result });
    } catch (error) {
      if (
        error instanceof Stripe.errors.StripeSignatureVerificationError ||
        error instanceof StripeBillingValidationError ||
        isMalformedStripeSignatureError(error)
      ) {
        throw new ApiError(400, 'invalid_webhook', 'Invalid webhook event.');
      }
      throw error;
    }
  },
);

/**
 * stripe@22 throws RangeError or a plain Error for a malformed `v1` scheme value
 * instead of StripeSignatureVerificationError. Those are still failed verifications.
 */
function isMalformedStripeSignatureError(error: unknown): boolean {
  if (error instanceof RangeError) {
    return (
      ('code' in error && error.code === 'ERR_CRYPTO_TIMING_SAFE_EQUAL_LENGTH') ||
      error.message.includes('same byte length')
    );
  }
  return error instanceof Error && error.message === 'secureCompare must receive two arguments';
}
