import type { HealthResponse } from '@fairshare/contracts';
import { Hono } from 'hono';
import { requestId } from 'hono/request-id';
import type { Logger } from 'pino';
import type { AppEnv, AuthedEnv } from './http/context';
import { errorHandler, errorResponse, type ErrorReporter } from './http/error-handler';
import { clientIp } from './http/client-ip';
import { limitBodySize, protectMutations } from './http/guards';
import { rateLimit } from './http/rate-limit';
import { requestLogger } from './http/request-logger';
import { securityHeaders } from './http/security';
import { compressWeb, REVALIDATE, wantsAppPage, webFiles, type WebAssets } from './http/web';
import type { AuthGateway } from './modules/auth/auth';
import type { DomainUserResolver } from './modules/auth/domain-users';
import { requireUser } from './modules/auth/require-user';
import { signInOptionsRoutes } from './modules/auth/routes';
import { activityRoutes } from './modules/activity/routes';
import { aiRoutes } from './modules/ai/routes';
import type { AiService } from './modules/ai/service';
import type { ActivityService } from './modules/activity/service';
import { balancesRoutes } from './modules/balances/routes';
import type { BalancesService } from './modules/balances/service';
import { claimsRoutes } from './modules/claims/routes';
import type { ClaimsService } from './modules/claims/service';
import { currenciesRoutes } from './modules/currencies/routes';
import type { CurrenciesService } from './modules/currencies/service';
import { friendsRoutes } from './modules/friends/routes';
import type { FriendsService } from './modules/friends/service';
import { groupsRoutes } from './modules/groups/routes';
import type { GroupsService } from './modules/groups/service';
import { inviteAcceptRoutes, invitePreviewRoutes } from './modules/invites/routes';
import type { InvitesService } from './modules/invites/service';
import { receiptsRoutes } from './modules/receipts/routes';
import type { ReceiptsService } from './modules/receipts/service';
import { transactionRoutes } from './modules/transactions/routes';
import type { TransactionsService } from './modules/transactions/service';
import { usersRoutes } from './modules/users/routes';
import type { UsersService } from './modules/users/service';
import type { RateLimiter } from './lib/rate-limit';

export type AppDeps = {
  /** Gets the request's logger, so the reason for a "down" is logged with the request ID. */
  pingDatabase: (log: Logger) => Promise<HealthResponse['db']>;
  logger: Logger;
  /** Where unexpected errors are reported (Sentry in production). */
  reportError: ErrorReporter;
  /** The built web app to serve, or null when Vite serves it (development). */
  web: WebAssets | null;
  /** The app's public origin. State-changing API requests must come from it. */
  appOrigin: string;
  auth: AuthGateway;
  domainUsers: DomainUserResolver;
  users: UsersService;
  currencies: CurrenciesService;
  groups: GroupsService;
  invites: InvitesService;
  friends: FriendsService;
  claims: ClaimsService;
  transactions: TransactionsService;
  balances: BalancesService;
  activity: ActivityService;
  /** Typed entry's server side (POST /ai/parse-expense). */
  ai: AiService;
  /** Expenses' bills (photos and PDFs), and GET /features. */
  receipts: ReceiptsService;
  /** The bills bucket's origin, where browsers upload (the CSP's connect-src). */
  uploadOrigin?: string;
  /** The public invite preview: 30 a minute per client IP. */
  invitePreviewLimiter: RateLimiter;
  /** The other public routes (health, sign-in options): per client IP. */
  publicLimiter: RateLimiter;
  /** Every signed-in API route: per user (Blueprint 9.1: 120 a minute). */
  userLimiter: RateLimiter;
  /** Proxy headers holding the client IP (CLIENT_IP_HEADERS). */
  clientIpHeaders: string[];
};

/** Builds the HTTP app from its dependencies, so tests can pass in fakes. */
export function createApp(deps: AppDeps) {
  const app = new Hono<AppEnv>();

  // Order matters: the request ID comes first so the logger and every error can carry it.
  app.use(requestId());
  app.use(requestLogger(deps.logger));
  app.use(securityHeaders(deps.uploadOrigin));
  if (deps.web) app.use(compressWeb());
  app.use('/api/*', limitBodySize());

  // Rate limits, by route group (Blueprint 9.1): sign-in is Better Auth's (per IP) plus codes per
  // email; the invite preview has its own; the signed-in API is per user; the rest per IP.
  const perIp = rateLimit<AppEnv>(deps.publicLimiter, (c) => clientIp(c, deps.clientIpHeaders));

  app.get('/api/health', perIp, async (c) => {
    const db = await deps.pingDatabase(c.get('log'));
    const body: HealthResponse = { ok: db === 'up', db };
    return c.json(body, db === 'up' ? 200 : 503);
  });

  // Better Auth answers sign-in, sign-out and sessions itself, with its own CSRF checks.
  app.on(['GET', 'POST'], '/api/auth/*', (c) => deps.auth.handler(c.req.raw));

  const v1 = new Hono<AppEnv>();
  v1.use(protectMutations(deps.appOrigin));
  // Public routes first: they answer before requireUser, which applies to everything after it.
  v1.use('/sign-in-options', perIp);
  v1.route('/', signInOptionsRoutes(deps.auth));
  v1.route('/', invitePreviewRoutes(deps.invites, deps.invitePreviewLimiter, deps.clientIpHeaders));
  const signedIn = new Hono<AuthedEnv>();
  signedIn.use(requireUser(deps.auth, deps.domainUsers));
  signedIn.use(rateLimit<AuthedEnv>(deps.userLimiter, (c) => c.var.user.id));
  signedIn.route('/', usersRoutes(deps.users));
  signedIn.route('/', currenciesRoutes(deps.currencies));
  signedIn.route('/', groupsRoutes(deps));
  signedIn.route('/', transactionRoutes(deps.transactions));
  signedIn.route('/', inviteAcceptRoutes(deps.invites));
  signedIn.route('/', friendsRoutes(deps.friends));
  signedIn.route('/', balancesRoutes(deps.balances));
  signedIn.route('/', activityRoutes(deps.activity));
  signedIn.route('/', claimsRoutes(deps.claims));
  signedIn.route('/', aiRoutes(deps.ai));
  signedIn.route('/', receiptsRoutes(deps.receipts));
  v1.route('/', signedIn);
  app.route('/api/v1', v1);

  if (deps.web) app.use(webFiles(deps.web));

  app.notFound((c) => {
    if (deps.web && wantsAppPage(c)) {
      return c.html(deps.web.indexHtml, 200, { 'Cache-Control': REVALIDATE });
    }
    return errorResponse(c, { status: 404, error: { code: 'NOT_FOUND', message: 'Not found.' } });
  });
  app.onError(errorHandler(deps.reportError));

  return app;
}
