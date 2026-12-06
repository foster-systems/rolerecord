//   claude.ai  --OAuth-->  OAuthProvider  --POST /mcp-->  Tenant (eu)  --> tools
//                               |
//                               +--/authorize, /consent--> Registry (eu)
//
// The Worker decides who is calling and which person's object the call belongs
// to, then forwards; nothing about a person's graph is assembled out here.
// Read no query string or body a route does not need: `wrangler.jsonc` turns the
// invocation record off and redacts query strings, and logging either undoes that.
import { STORED_DOCUMENT_VERSION } from '@graphlog/core';
import {
  DELETE_CODE_ROUTE,
  DELETE_CONFIRM_ROUTE,
  DELETE_EMAIL_ROUTE,
  DELETE_FLOW,
  DELETE_ROUTE,
  handleDeleteConfirm,
  handleLegCode,
  handleLegEmail,
  handleLegPage,
} from './account.js';
import { handleAdmin } from './admin.js';
import { recordGrowthDay } from './growth.js';
import {
  handlePayConfirm,
  handlePayDone,
  handlePayPage,
  handleStripeWebhook,
  handleWithdrawConfirm,
  hostingDay,
  PAY_CODE_ROUTE,
  PAY_CONFIRM_ROUTE,
  PAY_DONE_ROUTE,
  PAY_EMAIL_ROUTE,
  PAY_FLOW,
  PAY_ROUTE,
  STRIPE_WEBHOOK_ROUTE,
  WITHDRAW_CODE_ROUTE,
  WITHDRAW_CONFIRM_ROUTE,
  WITHDRAW_EMAIL_ROUTE,
  WITHDRAW_FLOW,
  WITHDRAW_ROUTE,
} from './hosting.js';
import { MAIL_ORIGIN } from './mail.js';
import {
  ACCESS_ROUTE,
  AUTHORIZE_ROUTE,
  CODE_ROUTE,
  CONSENT_ROUTE,
  EMAIL_ROUTE,
  FINISH_ROUTE,
  handleAccessPage,
  handleAuthorize,
  handleConsent,
  handleFinish,
  handleSignInCode,
  handleSignInEmail,
  handleSignInPage,
  SIGN_IN_ROUTE,
  signInDeps,
  type OAuthEnv,
} from './consent.js';
import { assetFile } from './assets.js';
import { EXPIRED_PAGE, html } from './pages.js';
import { createOAuthProvider, markArrival, noteRefusal, oauthHelpers } from './oauth.js';
import { limitedRoute } from './ratelimit.js';
import { isLoopback } from './signin.js';
import { hosted } from './stripe.js';
import { surfaceFingerprint } from './surface.js';
import { handleSupportHook, SUPPORT_HOOK_ROUTE } from './support.js';
import { createTenantObjects } from './tenants.js';

export { Tenant } from './tenant.js';
export { Registry } from './registry.js';

// Constant per deploy; it says nothing about anyone.
export interface Health {
  readonly ok: true;
  readonly service: 'rolerecord';
  /** `"eu"`, or `"unrestricted"` where the runtime has no jurisdictions. */
  readonly jurisdiction: string;
  /** Non-null only when the EU namespace could not be used. */
  readonly jurisdictionFallback: string | null;
  readonly schemaVersion: number;
  /** 16 hex characters of the client-facing surface, readable without a token; `null` if it could not be computed. */
  readonly surface: string | null;
}

export async function health(env: Env): Promise<Health> {
  const objects = createTenantObjects(env);
  const surface = await surfaceFingerprint();
  return {
    ok: true,
    service: 'rolerecord',
    jurisdiction: objects.jurisdiction,
    jurisdictionFallback: objects.fallbackReason,
    schemaVersion: STORED_DOCUMENT_VERSION,
    surface,
  };
}

// Everything the OAuth library does not own. The library injects
// `env.OAUTH_PROVIDER` at runtime, so it cannot be declared in `wrangler.jsonc`.
export const site = {
  async fetch(request: Request, env: Env): Promise<Response> {
    const oauthEnv = env as OAuthEnv;
    const url = new URL(request.url);
    const { pathname } = url;

    if (pathname === '/healthz') {
      return Response.json(await health(env), { headers: { 'cache-control': 'no-store' } });
    }
    if (pathname === AUTHORIZE_ROUTE && request.method === 'GET') {
      return handleAuthorize(request, oauthEnv);
    }
    if (pathname === DELETE_ROUTE && request.method === 'GET') {
      return handleLegPage(DELETE_FLOW, env);
    }
    // A server with no payments has no pay or withdraw pages (H5.3).
    const paid = hosted(env);
    if (paid && request.method === 'GET') {
      if (pathname === PAY_ROUTE) return handlePayPage(request, env);
      if (pathname === PAY_DONE_ROUTE) return handlePayDone();
      if (pathname === WITHDRAW_ROUTE) return handleLegPage(WITHDRAW_FLOW, env);
    }
    if (request.method === 'GET') {
      const asset = assetFile(pathname);
      if (asset !== null) return asset;
    }
    // Browser steps are POSTs with the pending id in a form field, so nothing
    // about a sign-in is ever in a URL.
    if (request.method === 'POST') {
      // A browser names the page a form came from; another site's, or the opaque
      // `null` a sandboxed frame sends, is a forged step. Webhooks and scripts send none.
      const origin = request.headers.get('origin');
      if (origin !== null && origin !== url.origin) return html(EXPIRED_PAGE, 403);
      if (pathname === CONSENT_ROUTE) return handleConsent(request, oauthEnv);
      if (pathname === ACCESS_ROUTE) return handleAccessPage(request, oauthEnv);
      if (pathname === SIGN_IN_ROUTE) return handleSignInPage(request, oauthEnv);
      if (pathname === EMAIL_ROUTE) {
        return handleSignInEmail(request, oauthEnv, signInDeps(env, request));
      }
      if (pathname === CODE_ROUTE) return handleSignInCode(request, oauthEnv);
      if (pathname === FINISH_ROUTE) return handleFinish(request, oauthEnv);
      if (pathname === DELETE_EMAIL_ROUTE) {
        return handleLegEmail(DELETE_FLOW, request, oauthEnv, signInDeps(env, request));
      }
      if (pathname === DELETE_CODE_ROUTE) return handleLegCode(DELETE_FLOW, request, env);
      if (pathname === DELETE_CONFIRM_ROUTE) return handleDeleteConfirm(request, oauthEnv);
      if (pathname === SUPPORT_HOOK_ROUTE) return handleSupportHook(request, env);
    }
    if (paid && request.method === 'POST') {
      if (pathname === STRIPE_WEBHOOK_ROUTE) return handleStripeWebhook(request, env);
      const deps = (): ReturnType<typeof signInDeps> => signInDeps(env, request);
      if (pathname === PAY_EMAIL_ROUTE) return handleLegEmail(PAY_FLOW, request, oauthEnv, deps());
      if (pathname === PAY_CODE_ROUTE) return handleLegCode(PAY_FLOW, request, env);
      if (pathname === PAY_CONFIRM_ROUTE) return handlePayConfirm(request, env);
      if (pathname === WITHDRAW_EMAIL_ROUTE) return handleLegEmail(WITHDRAW_FLOW, request, oauthEnv, deps());
      if (pathname === WITHDRAW_CODE_ROUTE) return handleLegCode(WITHDRAW_FLOW, request, env);
      if (pathname === WITHDRAW_CONFIRM_ROUTE) return handleWithdrawConfirm(request, env);
    }
    const admin = await handleAdmin(request, oauthEnv);
    if (admin !== null) return admin;

    return new Response('404 not found\n', {
      status: 404,
      headers: { 'content-type': 'text/plain; charset=utf-8' },
    });
  },
} satisfies ExportedHandler<Env>;

/** The connector's hosts before RoleRecord: every URL moves to the same path on the new host. */
const MOVED_HOSTS: Readonly<Record<string, string>> = {
  'career.graphlog.ai': 'app.rolerecord.com',
};

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    markArrival(request);
    const url = new URL(request.url);
    const moved = MOVED_HOSTS[url.hostname];
    if (moved !== undefined) return Response.redirect(`https://${moved}${url.pathname}${url.search}`, 301);
    // The OAuth resource is this origin's `/mcp`, and the library refuses one on plain `http`.
    if (url.protocol === 'http:' && !isLoopback(request)) {
      url.protocol = 'https:';
      return Response.redirect(url.toString(), 308);
    }
    // Before the provider, which offers no hook to refuse `/token` or `/register`,
    // and before any registry read. `/mcp` is limited per person in `oauth.ts`.
    const refused = await limitedRoute(env, request, url.pathname);
    if (refused !== null) return refused;
    const response = await createOAuthProvider(env, site, url.origin).fetch(request, env, ctx);
    // Awaited so the audit write is part of the request, not an orphaned promise.
    await noteRefusal(env, request, response);
    return response;
  },

  // Daily (`triggers` in `wrangler.jsonc`): the day's growth totals and, beside them, payment mails and deletions.
  // Outside a request the OAuth helpers come from the provider itself, for `purgeTenant`.
  async scheduled(controller: ScheduledController, env: Env): Promise<void> {
    const at = controller.scheduledTime;
    const oauthEnv: OAuthEnv = {
      ...env,
      OAUTH_PROVIDER: oauthHelpers(env, site, MAIL_ORIGIN),
    };
    const [growth, hosting] = await Promise.allSettled([recordGrowthDay(env, at), hostingDay(oauthEnv, at)]);
    for (const one of [growth, hosting]) if (one.status === 'rejected') throw one.reason;
  },
} satisfies ExportedHandler<Env>;
