import crypto from 'node:crypto';
import { NextResponse } from 'next/server';
import { z } from 'zod';
import { authenticateApiKey, type ApiKeyContext } from './apiKeys';
import { AuthenticationError, COOKIE_NAME, requireUser, type AuthContext } from './auth';
import { AuthorizationError } from './authorization';
import type { BillingPlan } from './entitlements';
import { ConfigurationError, getApplicationUrl, isTrustedDevOrigin } from './env';
import { GitHubApiError, GitHubWriteAccessError } from './githubApp';
import {
  enforceApiKeyRateLimit,
  enforceIpRateLimit,
  enforceUserRateLimit,
  type RateLimitPolicy,
} from './rateLimit';

export const emptyObjectSchema = z.object({}).strict();
export const emptyBodySchema = z.undefined();
export const RATE_LIMITS = {
  read: { limit: 120, windowSeconds: 60 },
  write: { limit: 30, windowSeconds: 60 },
  sensitive: { limit: 10, windowSeconds: 60 },
  expensive: { limit: 5, windowSeconds: 60 },
  public: { limit: 60, windowSeconds: 60 },
  /** Canary callback: legitimate traffic ≈ 0; tighter than public to blunt enumeration. */
  canaryCallback: { limit: 20, windowSeconds: 60 },
  contact: { limit: 5, windowSeconds: 600 },
  webhook: { limit: 300, windowSeconds: 60 },
  // Plan-based quotas for programmatic API-key callers (Phase 7/8). Keyed on the
  // key id, so each key gets its own budget regardless of source IP.
  apiKeyFree: { limit: 60, windowSeconds: 60 },
  apiKeyPro: { limit: 600, windowSeconds: 60 },
  // The OEM/platform tier fans a verdict out to many end users, so it gets the
  // largest programmatic budget.
  apiKeyOem: { limit: 6000, windowSeconds: 60 },
} as const satisfies Record<string, RateLimitPolicy>;

/**
 * The enforced quota for a programmatic key, by the organization's live billing plan.
 * Exhaustive over `BillingPlan` so a new plan cannot be added without giving it a
 * tier here (keeps the enum in sync with utils/entitlements.ts and the DB check).
 */
export function apiKeyRateLimitForPlan(plan: BillingPlan): RateLimitPolicy {
  switch (plan) {
    case 'free':
      return RATE_LIMITS.apiKeyFree;
    case 'pro':
      return RATE_LIMITS.apiKeyPro;
    case 'oem':
      return RATE_LIMITS.apiKeyOem;
    default: {
      const exhaustive: never = plan;
      throw new Error(`Unknown billing plan: ${String(exhaustive)}`);
    }
  }
}

export type { ApiKeyContext };

export type AuthMode = 'none' | 'optional' | 'required' | 'apiKey';
export type BodyMode = 'none' | 'json' | 'raw';

export interface SecureRouteConfig<Query, Body, Params = Record<string, never>> {
  routeId: string;
  auth: AuthMode;
  query: z.ZodType<Query>;
  body: z.ZodType<Body>;
  params: z.ZodType<Params>;
  bodyMode: BodyMode;
  maxBodyBytes: number;
  rateLimit: RateLimitPolicy;
  csrf?: boolean;
}

export interface SecureRouteContext<Query, Body, Params = Record<string, never>> {
  request: Request;
  requestId: string;
  query: Query;
  body: Body;
  params: Params;
  auth: AuthContext | null;
  /** Present only on `auth: 'apiKey'` routes — the org resolved from the key. */
  apiKey: ApiKeyContext | null;
}

export type SecuredRouteHandler<
  Query = unknown,
  Body = unknown,
  Params = Record<string, never>,
> = ((request: Request, routeContext?: { params?: Promise<unknown> }) => Promise<Response>) & {
  readonly security: Readonly<SecureRouteConfig<Query, Body, Params>>;
};

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

class RequestValidationError extends ApiError {
  constructor() {
    super(400, 'invalid_request', 'Request validation failed.');
    this.name = 'RequestValidationError';
  }
}

function requestId(request: Request): string {
  const supplied = request.headers.get('x-request-id');
  return supplied && /^[A-Za-z0-9_-]{8,80}$/.test(supplied) ? supplied : crypto.randomUUID();
}

function queryInput(url: URL): Record<string, string | string[]> {
  const result: Record<string, string | string[]> = {};
  for (const [key, value] of url.searchParams) {
    const current = result[key];
    result[key] =
      current === undefined
        ? value
        : Array.isArray(current)
          ? [...current, value]
          : [current, value];
  }
  return result;
}

async function readBody(request: Request, mode: BodyMode, maxBytes: number): Promise<unknown> {
  const declaredLength = Number(request.headers.get('content-length') || 0);
  if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
    throw new ApiError(413, 'payload_too_large', 'Request payload is too large.');
  }
  if (mode === 'none') {
    if (declaredLength > 0)
      throw new ApiError(400, 'invalid_request', 'Request body is not allowed.');
    return undefined;
  }
  if (
    mode === 'json' &&
    !request.headers.get('content-type')?.toLowerCase().startsWith('application/json')
  ) {
    throw new ApiError(415, 'unsupported_media_type', 'Content-Type must be application/json.');
  }

  const buffer = await request.arrayBuffer();
  if (buffer.byteLength > maxBytes) {
    throw new ApiError(413, 'payload_too_large', 'Request payload is too large.');
  }
  const text = new TextDecoder().decode(buffer);
  if (mode === 'raw') return text;
  try {
    return JSON.parse(text);
  } catch {
    throw new ApiError(400, 'invalid_json', 'Request body must be valid JSON.');
  }
}

function usesSessionCookie(request: Request): boolean {
  return (
    !request.headers.get('authorization') &&
    request.headers
      .get('cookie')
      ?.split(';')
      .some((item) => item.trim().startsWith(`${COOKIE_NAME}=`)) === true
  );
}

function enforceTrustedOrigin(request: Request): void {
  const origin = request.headers.get('origin');
  const allowed =
    origin !== null &&
    (origin === getApplicationUrl() ||
      (process.env.NODE_ENV !== 'production' && isTrustedDevOrigin(origin)));
  if (!allowed) {
    throw new ApiError(403, 'invalid_origin', 'Request origin is not allowed.');
  }
  const fetchSite = request.headers.get('sec-fetch-site');
  if (fetchSite && !['same-origin', 'same-site'].includes(fetchSite)) {
    throw new ApiError(403, 'invalid_origin', 'Cross-site request is not allowed.');
  }
}

function safeError(
  id: string,
  status: number,
  code: string,
  message: string,
  headers?: HeadersInit,
): NextResponse {
  return NextResponse.json(
    { error: { code, message, requestId: id } },
    { status, headers: { 'X-Request-ID': id, ...headers } },
  );
}

// Matched by the `type` Stripe sets on its errors, so routes that never touch
// Stripe do not load the SDK. A rejected key (expired, revoked, missing
// permission) and an unreachable Stripe both leave billing down, not broken.
const STRIPE_UNAVAILABLE_ERRORS: ReadonlySet<string> = new Set([
  'StripeAuthenticationError',
  'StripePermissionError',
  'StripeConnectionError',
  'StripeAPIError',
  'StripeRateLimitError',
]);

function stripeErrorType(error: unknown): string | undefined {
  if (!(error instanceof Error) || !('type' in error) || typeof error.type !== 'string') {
    return undefined;
  }
  return error.type.startsWith('Stripe') ? error.type : undefined;
}

function normalizeError(error: unknown): { status: number; code: string; message: string } {
  if (error instanceof ApiError) return error;
  const stripeType = stripeErrorType(error);
  if (stripeType && STRIPE_UNAVAILABLE_ERRORS.has(stripeType)) {
    return {
      status: 503,
      code: 'billing_unavailable',
      message: 'Billing is temporarily unavailable. Please try again in a few minutes.',
    };
  }
  if (error instanceof AuthenticationError) {
    return { status: 401, code: 'unauthorized', message: 'Authentication is required.' };
  }
  if (error instanceof AuthorizationError) {
    return { status: 404, code: 'not_found', message: 'Resource not found.' };
  }
  if (error instanceof ConfigurationError) {
    return {
      status: 503,
      code: 'service_unavailable',
      message: process.env.NODE_ENV === 'development' ? error.message : 'Service is unavailable.',
    };
  }
  if (error instanceof GitHubApiError) {
    if (error.status === 404 || error.status === 422) {
      return {
        status: 404,
        code: 'repository_unavailable',
        message:
          'This repository is not accessible to the Assurly GitHub App installation. Re-install the app or grant it access to this repository, then try again.',
      };
    }
    if (error.status === 401) {
      return {
        status: 503,
        code: 'github_not_configured',
        message: 'GitHub integration is unavailable.',
      };
    }
    if (error.status === 503) {
      return {
        status: 503,
        code: 'github_not_configured',
        message: 'GitHub integration is unavailable.',
      };
    }
    return {
      status: 502,
      code: 'github_unavailable',
      message: 'GitHub is temporarily unavailable.',
    };
  }
  if (error instanceof GitHubWriteAccessError) {
    return {
      status: 403,
      code: 'github_write_permission_required',
      message: error.message,
    };
  }
  if (error instanceof z.ZodError) {
    return {
      status: 502,
      code: 'invalid_upstream_response',
      message: 'Upstream response is invalid.',
    };
  }
  return { status: 500, code: 'internal_error', message: 'Internal server error.' };
}

function logRequest(details: Record<string, unknown>): void {
  console.info(JSON.stringify({ service: 'assurly-api', ...details }));
}

export function secureRoute<Query, Body, Params = Record<string, never>>(
  config: SecureRouteConfig<Query, Body, Params>,
  handler: (context: SecureRouteContext<Query, Body, Params>) => Promise<Response>,
): SecuredRouteHandler<Query, Body, Params> {
  const secured = async (
    request: Request,
    routeContext?: { params?: Promise<unknown> },
  ): Promise<Response> => {
    const id = requestId(request);
    const startedAt = Date.now();
    let auth: AuthContext | null = null;
    let apiKey: ApiKeyContext | null = null;
    try {
      let parsedQuery: Query;
      let parsedBody: Body;
      let parsedParams: Params;
      try {
        parsedQuery = config.query.parse(queryInput(new URL(request.url)));
        parsedParams = config.params.parse((await routeContext?.params) || {});
        parsedBody = config.body.parse(
          await readBody(request, config.bodyMode, config.maxBodyBytes),
        );
      } catch (error) {
        if (error instanceof z.ZodError) throw new RequestValidationError();
        throw error;
      }

      const ipRateLimit = await enforceIpRateLimit(request, config.routeId, config.rateLimit);
      if (!ipRateLimit.allowed) {
        throw new ApiError(429, 'rate_limited', 'Too many requests.');
      }

      // API-key auth is programmatic (no user session). A missing / malformed /
      // unknown / revoked key resolves to null → 401, exactly like an absent
      // session on an `auth: 'required'` route.
      if (config.auth === 'apiKey') {
        apiKey = await authenticateApiKey(request);
        if (!apiKey) throw new ApiError(401, 'unauthorized', 'A valid API key is required.');
      } else if (config.auth !== 'none') {
        try {
          auth = await requireUser(request);
        } catch (error) {
          if (config.auth === 'required') throw error;
          if (!(error instanceof AuthenticationError)) throw error;
        }
      }
      if (config.csrf && usesSessionCookie(request)) enforceTrustedOrigin(request);

      // Plan-based quota for a keyed caller (keyed on the key id); otherwise the
      // per-user quota when a session is present.
      const apiKeyRateLimit = apiKey
        ? await enforceApiKeyRateLimit(
            config.routeId,
            apiKeyRateLimitForPlan(apiKey.plan),
            apiKey.id,
          )
        : null;
      if (apiKeyRateLimit && !apiKeyRateLimit.allowed) {
        throw new ApiError(429, 'rate_limited', 'Too many requests.');
      }
      const userRateLimit = auth
        ? await enforceUserRateLimit(config.routeId, config.rateLimit, auth)
        : null;
      if (userRateLimit && !userRateLimit.allowed) {
        throw new ApiError(429, 'rate_limited', 'Too many requests.');
      }
      const remaining = Math.min(
        ipRateLimit.remaining,
        userRateLimit?.remaining ?? Number.POSITIVE_INFINITY,
        apiKeyRateLimit?.remaining ?? Number.POSITIVE_INFINITY,
      );

      const response = await handler({
        request,
        requestId: id,
        query: parsedQuery,
        body: parsedBody,
        params: parsedParams,
        auth,
        apiKey,
      });
      response.headers.set('X-Request-ID', id);
      response.headers.set('X-RateLimit-Remaining', String(remaining));
      logRequest({
        requestId: id,
        route: config.routeId,
        method: request.method,
        status: response.status,
        durationMs: Date.now() - startedAt,
      });
      return response;
    } catch (error) {
      const normalized = normalizeError(error);
      const retryHeaders = normalized.status === 429 ? { 'Retry-After': '60' } : undefined;
      logRequest({
        requestId: id,
        route: config.routeId,
        method: request.method,
        status: normalized.status,
        durationMs: Date.now() - startedAt,
        errorType: stripeErrorType(error) ?? (error instanceof Error ? error.name : 'UnknownError'),
        // The client only ever receives the sanitized `normalized.message`
        // (see safeError). For unexpected 5xx we additionally record the real
        // error server-side so failures are diagnosable instead of vanishing
        // behind a generic "Internal server error." — never exposed to callers.
        ...(normalized.status >= 500
          ? {
              errorMessage: error instanceof Error ? error.message : String(error),
              errorStack: error instanceof Error ? error.stack : undefined,
            }
          : {}),
      });
      return safeError(id, normalized.status, normalized.code, normalized.message, retryHeaders);
    }
  };
  return Object.assign(secured, { security: Object.freeze({ ...config }) });
}

export function requireRouteUser(context: AuthContext | null): AuthContext {
  if (!context) throw new AuthenticationError();
  return context;
}

/** Asserts a keyed caller is present (only null if misconfigured, since secureRoute 401s first). */
export function requireApiKey(context: ApiKeyContext | null): ApiKeyContext {
  if (!context) throw new ApiError(401, 'unauthorized', 'A valid API key is required.');
  return context;
}

export function assertTrustedRedirect(value: string, allowedOrigins: string[]): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new ApiError(502, 'invalid_upstream_response', 'Upstream redirect URL is invalid.');
  }
  if (url.protocol !== 'https:' || !allowedOrigins.includes(url.origin)) {
    throw new ApiError(502, 'invalid_upstream_response', 'Upstream redirect URL is not trusted.');
  }
  return url.toString();
}
