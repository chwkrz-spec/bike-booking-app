import { createResendDelivery, validateEmailOrigin } from './email-delivery.js';
import { timingSafeEqual } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { isIP } from 'node:net';
import { pathToFileURL } from 'node:url';
import { stripeSettings } from './stripe.js';
import { openBooking } from './booking.js';
import { OperationError } from './operation-error.js';
import { clientIp, createSlidingWindowLimiter, RateLimitError } from './rate-limit.js';

const mutatingMethods = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

export function validateServerPublicOrigin(origin, { allowInsecureLocal = false } = {}) {
  if (typeof origin !== 'string' || !origin.trim()) {
    throw new Error('PUBLIC_ORIGIN must be set to a valid HTTPS origin');
  }
  let url;
  try {
    url = new URL(origin);
  } catch {
    throw new Error('Invalid PUBLIC_ORIGIN');
  }
  const hostname = url.hostname;
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(hostname);
  const publicHost = hostname.includes('.') &&
    !hostname.endsWith('.local') &&
    !hostname.endsWith('.localhost') &&
    !isIP(hostname.replace(/^\[|\]$/g, ''));
  if (url.username || url.password || url.pathname !== '/' || url.search || url.hash ||
      !(url.protocol === 'https:' && publicHost || allowInsecureLocal && loopback && ['http:', 'https:'].includes(url.protocol))) {
    throw new Error('PUBLIC_ORIGIN must be a public HTTPS origin');
  }
  return url.origin;
}

function cookieValue(header, name) {
  if (!header) return null;
  for (const part of header.split(';')) {
    const index = part.indexOf('=');
    if (index < 0) continue;
    if (part.slice(0, index).trim() === name) return part.slice(index + 1).trim();
  }
  return null;
}

function sessionCookieHeader(name, value, secure, maxAge) {
  return `${name}=${value}; Path=/; HttpOnly; ${secure ? 'Secure; ' : ''}SameSite=Lax; Max-Age=${maxAge}`;
}

function enforceStaffCsrf(request, { canonicalOrigin, allowBasicCompatibility = false }) {
  if (request.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') {
    throw new OperationError(415, 'Prześlij dane w formacie JSON.');
  }
  const secFetchSite = request.headers['sec-fetch-site']?.trim().toLowerCase();
  if (secFetchSite === 'cross-site') {
    throw new OperationError(403, 'Żądanie międzywitrynowe zostało odrzucone.');
  }
  const expectedOrigin = canonicalOrigin ?? (request.headers.host ? `http://${request.headers.host}` : null);
  const origin = request.headers.origin;
  if (origin === undefined) {
    if (!allowBasicCompatibility) {
      throw new OperationError(403, 'Brak lub niezgodny nagłówek Origin.');
    }
    return;
  }
  if (!expectedOrigin || origin !== expectedOrigin) {
    throw new OperationError(403, 'Brak lub niezgodny nagłówek Origin.');
  }
}


const staffPages = new Map([
  ['/staff', 'staff.html'],
  ['/staff/owner-day', 'owner-day.html'],
  ['/staff/owner-shops', 'owner-shops.html'],
  ['/staff/owner-staff', 'staff.html'],
  ['/staff/owner-payments', 'owner-payments.html'],
  ['/staff/owner-dashboard', 'owner-dashboard.html'],
]);

const assets = new Map([
  ['/assets/styles.css', ['styles.css', 'text/css']],
  ['/assets/common.js', ['common.js', 'text/javascript']],
  ['/assets/operator-refund-cases.js', ['operator-refund-cases.js', 'text/javascript']],
  ['/assets/refund-case-links.js', ['refund-case-links.js', 'text/javascript']],
  ['/assets/refund-case-timeline.js', ['refund-case-timeline.js', 'text/javascript']],
  ['/assets/country-codes.js', ['country-codes.js', 'text/javascript']],
  ['/assets/renter-language.js', ['renter-language.js', 'text/javascript']],
  ['/assets/widget.js', ['widget.js', 'text/javascript']],
  ['/assets/widget-context.js', ['widget-context.js', 'text/javascript']],
  ['/assets/widget-popup.js', ['widget-popup.js', 'text/javascript']],
  ['/assets/payment.js', ['payment.js', 'text/javascript']],
  ['/assets/booking.js', ['booking.js', 'text/javascript']],
  ['/assets/owner-day.js', ['owner-day.js', 'text/javascript']],
  ['/assets/owner-shops.js', ['owner-shops.js', 'text/javascript']],
  ['/assets/owner-payments.js', ['owner-payments.js', 'text/javascript']],
  ['/assets/owner-day.css', ['owner-day.css', 'text/css']],
  ['/assets/staff.js', ['staff.js', 'text/javascript']],
  ['/assets/staff-refund-cases.js', ['staff-refund-cases.js', 'text/javascript']],
  ['/assets/owner-dashboard.js', ['owner-dashboard.js', 'text/javascript']],
  ['/assets/owner-dashboard.css', ['owner-dashboard.css', 'text/css']],
  ['/assets/staff-amendments.js', ['staff-amendments.js', 'text/javascript']],
  ['/assets/staff-assisted.js', ['staff-assisted.js', 'text/javascript']],
  ['/assets/staff-checkout.js', ['staff-checkout.js', 'text/javascript']],
  ['/assets/staff-equipment.js', ['staff-equipment.js', 'text/javascript']],
  ['/assets/staff-widgets.js', ['staff-widgets.js', 'text/javascript']],
]);

async function file(response, name, type = 'text/html', { widgetMode, noIndex, operatorPage } = {}) {
  const content = await readFile(new URL('../public/' + name, import.meta.url));
  let policy = "default-src 'self'; object-src 'none'; base-uri 'none'";
  if (widgetMode) policy += "; img-src 'self' https:";
  if (widgetMode && widgetMode !== 'inline') policy += "; frame-ancestors 'none'";
  if (operatorPage) policy += "; frame-ancestors 'none'; form-action 'none'";
  response.writeHead(200, {
    'Content-Type': type + '; charset=utf-8',
    'Cache-Control': 'no-store',
    'Referrer-Policy': 'no-referrer',
    'X-Content-Type-Options': 'nosniff',
    ...(noIndex && { 'X-Robots-Tag': 'noindex, nofollow' }),
    'Content-Security-Policy': policy,
  });
  response.end(content);
}

function json(response, status, value, headers = {}) {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers });
  response.end(JSON.stringify(value));
}

function loginAccountKey(partnerId, username) {
  if (typeof partnerId !== 'string' || !partnerId || typeof username !== 'string' || !username) {
    return null;
  }
  return JSON.stringify([partnerId, username]);
}

async function body(request) {
  let input = '';
  for await (const chunk of request) {
    input += chunk;
    if (input.length > 16_384) throw new OperationError(413, 'Formularz jest zbyt duży.');
  }
  try {
    const value = JSON.parse(input);
    if (value && typeof value === 'object' && !Array.isArray(value)) return value;
  } catch {
    // Nieprawidłowy JSON jest błędem formularza.
  }
  throw new OperationError(400, 'Nieprawidłowy formularz.');
}

async function staffBody(request) {
  if (request.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') {
    throw new OperationError(415, 'Prześlij dane w formacie JSON.');
  }
  return body(request);
}

export function createApp({
  databasePath = ':memory:',
  now = Date.now,
  staffPassword,
  demoOwners = [],
  allowSimulatedRefunds = false,
  allowPartnerSimulator = false,
  allowBasicAuth = false,
  requireHttpsOrigin = false,
  emailDelivery,
  publicOrigin,
  operatorToken,
  operatorActor,
  verifyPayment,
  trustProxy = process.env.TRUST_PROXY === '1',
  stripe,
} = {}) {
  const refundOperator = typeof operatorActor === 'string' ? operatorActor.trim() : '';
  const loginIpLimiter = createSlidingWindowLimiter({ limit: 5, now });
  const loginAccountLimiter = createSlidingWindowLimiter({ limit: 5, now });
  const checkoutIpLimiter = createSlidingWindowLimiter({ limit: 10, now });
  const holdRateLimitFor = (request) => {
    const ip = clientIp(request, { trustProxy });
    return {
      onBeforeNewHold() {
        const check = checkoutIpLimiter.check(ip);
        if (!check.allowed) {
          throw new RateLimitError(
            'Zbyt wiele utworzonych blokad rezerwacji. Spróbuj ponownie za chwilę.',
            check.retryAfterSeconds,
          );
        }
      },
      onNewHold() {
        checkoutIpLimiter.record(ip);
      },
    };
  };
  const canonicalOrigin = requireHttpsOrigin
    ? validateServerPublicOrigin(publicOrigin, { allowInsecureLocal: false })
    : publicOrigin
      ? new URL(publicOrigin).origin
      : undefined;
  const secureSession = typeof canonicalOrigin === 'string' && canonicalOrigin.startsWith('https://');
  const sessionCookieName = secureSession ? '__Host-staff_session' : 'staff_session';
  const booking = openBooking({
    databasePath,
    now,
    staffPassword,
    demoOwners,
    emailDelivery,
    publicOrigin: canonicalOrigin,
    allowPartnerSimulator,
    verifyPayment,
    stripe,
  });
  const { management, widgets } = booking;

  const server = createServer(async (request, response) => {
    try {
      const url = new URL(request.url, 'http://localhost');
      const path = url.pathname;
      const method = request.method;
      const checkout = path.match(/^\/api\/checkouts\/([\w-]+)$/);

      if (path.startsWith('/api/operator/')) {
        const supplied = Buffer.from(request.headers.authorization ?? '');
        const expected = Buffer.from(`Bearer ${operatorToken ?? ''}`);
        if (!operatorToken || supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) {
          return json(response, 401, { error: 'Wymagane logowanie operatora.' });
        }
        if (path === '/api/operator/refund-cases' && method === 'GET') {
          return json(response, 200, booking.refundCases.list());
        }
        const refundCase = path.match(/^\/api\/operator\/refund-cases\/([\w-]+)$/);
        if (refundCase && method === 'GET') {
          return json(response, 200, booking.refundCases.detail(refundCase[1]));
        }
        const refundAction = path.match(/^\/api\/operator\/refund-cases\/([\w-]+)\/(start|close)$/);
        if (refundAction && method === 'POST') {
          if (!refundOperator) throw new OperationError(403, 'Skonfiguruj tożsamość operatora w rejestrze spraw.');
          const input = await staffBody(request);
          const [, id, action] = refundAction;
          const result = action === 'start'
            ? booking.refundCases.startReview(id, refundOperator, now())
            : booking.refundCases.closeManually(id, refundOperator, now(), input);
          return json(response, 200, result);
        }
        if (path === '/api/operator/audit-log' && method === 'GET') {
          return json(response, 200, booking.queryAuditLog({
            partnerId: url.searchParams.get('partnerId') ?? undefined,
            action: url.searchParams.get('action') ?? undefined,
            beforeId: url.searchParams.get('beforeId') ?? undefined,
            limit: url.searchParams.get('limit') ?? undefined,
          }));
        }
        if (path === '/api/operator/email-attempts' && method === 'GET') return json(response, 200, booking.reviewEmailAttempts());
        const emailAttempt = path.match(/^\/api\/operator\/email-attempts\/([^/]+)\/accept$/);
        if (emailAttempt && method === 'POST') {
          const input = await staffBody(request);
          if (typeof input.evidence !== 'string' || !input.evidence.trim() || input.evidence.length > 1000) throw new OperationError(400, 'Podaj dowód przyjęcia przez dostawcę.');
          if (!booking.acceptEmailAttempt(decodeURIComponent(emailAttempt[1]), input.evidence.trim(), {
            ip: clientIp(request, { trustProxy }),
          })) throw new OperationError(404, 'Nie znaleziono nieznanej próby.');
          return json(response, 200, { accepted: true });
        }
        return json(response, 404, { error: 'Nie znaleziono strony.' });
      }

      if (path === '/api/staff/login' || path === '/api/staff/logout') {
        if (mutatingMethods.has(method)) {
          enforceStaffCsrf(request, { canonicalOrigin, allowBasicCompatibility: false });
        }
        if (path === '/api/staff/login' && method === 'POST') {
          const { partnerId, username, password } = await staffBody(request);
          const ip = clientIp(request, { trustProxy });
          const accountKey = loginAccountKey(partnerId, username);
          const ipCheck = loginIpLimiter.check(ip);
          const accountCheck = accountKey ? loginAccountLimiter.check(accountKey) : { allowed: true, retryAfterSeconds: 0 };
          if (!ipCheck.allowed || !accountCheck.allowed) {
            const retryAfterSeconds = Math.max(ipCheck.retryAfterSeconds, accountCheck.retryAfterSeconds);
            booking.auditLoginRateLimited({
              partnerId,
              username,
              ip,
              ipLimited: !ipCheck.allowed,
              accountLimited: !accountCheck.allowed,
              retryAfterSeconds,
            });
            throw new RateLimitError(
              'Zbyt wiele nieudanych prób logowania. Spróbuj ponownie za chwilę.',
              retryAfterSeconds,
            );
          }
          const result = management.login({ partnerId, username, password, ip });
          if (!result) {
            loginIpLimiter.record(ip);
            if (accountKey) loginAccountLimiter.record(accountKey);
            return json(response, 401, { error: 'Nieprawidłowy identyfikator wypożyczalni, login lub hasło.' });
          }
          response.setHeader('Set-Cookie', sessionCookieHeader(sessionCookieName, result.token, secureSession, 43200));
          return json(response, 200, result.session);
        }
        if (path === '/api/staff/logout' && method === 'POST') {
          await staffBody(request);
          management.logoutSession(cookieValue(request.headers.cookie, sessionCookieName), {
            ip: clientIp(request, { trustProxy }),
          });
          response.setHeader('Set-Cookie', sessionCookieHeader(sessionCookieName, '', secureSession, 0));
          return json(response, 200, { ok: true });
        }
      }

      if (staffPages.has(path) || path.startsWith('/api/staff/')) {
        const sessionActor = management.authenticateSession(cookieValue(request.headers.cookie, sessionCookieName));
        const basicActor = !sessionActor && allowBasicAuth ? management.authenticateBasic(request.headers.authorization) : null;
        const baseActor = sessionActor ?? basicActor;
        const actor = baseActor && { ...baseActor, ip: clientIp(request, { trustProxy }) };
        const authMethod = sessionActor ? 'session' : basicActor ? 'basic' : null;
        if (staffPages.has(path) && method === 'GET') {
          if (!actor) {
            if (allowBasicAuth) {
              response.setHeader('WWW-Authenticate', 'Basic realm="Panel pokazowy"');
              return json(response, 401, { error: 'Wymagane logowanie obsługi.' });
            }
            return await file(response, staffPages.get(path));
          }
          if (path === '/staff' && actor.role === 'owner' && url.searchParams.get('view') !== 'operations'
            && !url.searchParams.get('refundCase')) {
            response.writeHead(302, { Location: '/staff/owner-day', 'Cache-Control': 'no-store' });
            return response.end();
          }
          if (path !== '/staff' && actor.role !== 'owner') {
            throw new OperationError(403, 'Brak uprawnień do panelu właściciela.');
          }
          return await file(response, staffPages.get(path));
        }
        if (!actor) {
          if (allowBasicAuth) response.setHeader('WWW-Authenticate', 'Basic realm="Panel pokazowy"');
          return json(response, 401, { error: 'Wymagane logowanie obsługi.' });
        }
        if (path.startsWith('/api/staff/') && mutatingMethods.has(method)) {
          enforceStaffCsrf(request, { canonicalOrigin, allowBasicCompatibility: allowBasicAuth && authMethod === 'basic' });
        }
        if (path === '/api/staff/session' && method === 'GET') {
          return json(response, 200, { partnerId: actor.partnerId, username: actor.username, role: actor.role });
        }
        if (path === '/api/staff/owner-shops' && method === 'GET') {
          return json(response, 200, booking.ownerShops(actor));
        }
        if (path === '/api/staff/owner-day' && method === 'GET') {
          const params = url.searchParams;
          return json(response, 200, booking.ownerDay(actor, params.get('shopId'), params.get('date'), {
            keepDate: params.get('keepDate') === 'true',
            bookingId: params.get('bookingId'),
            operationType: params.get('operationType'),
          }));
        }
        if (path === '/api/staff/owner-payments' && method === 'GET') {
          return json(response, 200, booking.ownerPayments(actor, url.searchParams.get('shopId')));
        }
        if (path === '/api/staff/owner-dashboard' && method === 'GET') {
          return json(response, 200, booking.ownerDashboard(actor, Object.fromEntries(url.searchParams)));
        }
        if (path === '/api/staff/refund-cases' && method === 'GET') {
          return json(response, 200, booking.staffRefundCases(actor));
        }
        if (path === '/api/staff/refund-cases/pending' && method === 'GET') {
          return json(response, 200, booking.staffPendingRefunds(actor));
        }
        const staffRefundAction = path.match(/^\/api\/staff\/refund-cases\/([\w-]+)\/(report|notes)$/);
        if (staffRefundAction && method === 'POST') {
          const { message } = await staffBody(request);
          return json(response, 200, booking.updateStaffRefundCase(actor, staffRefundAction[1], staffRefundAction[2], message));
        }
        const staffRefundCase = path.match(/^\/api\/staff\/refund-cases\/([\w-]+)$/);
        if (staffRefundCase && method === 'GET') {
          return json(response, 200, booking.staffRefundCase(actor, staffRefundCase[1]));
        }
        if (path === '/api/staff/bookings' && method === 'GET') {
          return json(response, 200, booking.staffBookings(actor));
        }
        const staffBooking = path.match(/^\/api\/staff\/bookings\/([\w-]+)\/(cancel|refunds)$/);
        if (staffBooking?.[2] === 'cancel' && method === 'POST') {
          await staffBody(request);
          return json(response, 200, booking.cancelPartnerBooking(actor, staffBooking[1]));
        }
        if (staffBooking?.[2] === 'refunds' && method === 'GET') {
          return json(response, 200, booking.bookingRefunds(actor, staffBooking[1]));
        }
        if (path === '/api/staff/shops') {
          if (method === 'GET') return json(response, 200, management.shops(actor));
          if (method === 'POST') return json(response, 201, management.createShop(actor, await staffBody(request)));
        }
        if (path === '/api/staff/cancellation-policy') {
          if (method === 'GET') return json(response, 200, booking.cancellationPolicy(actor));
          if (method === 'POST') {
            return json(response, 200, booking.cancellationPolicy(actor, await staffBody(request)));
          }
        }
        if (path === '/api/staff/partner') {
          if (method === 'GET') return json(response, 200, management.partner(actor));
          if (method === 'POST') return json(response, 200, management.partner(actor, await staffBody(request)));
        }
        if (path === '/api/staff/widget-branding') {
          if (method === 'GET') return json(response, 200, widgets.branding(actor));
          if (method === 'POST') return json(response, 200, widgets.branding(actor, await staffBody(request)));
        }
        if (path === '/api/staff/widgets') {
          if (method === 'GET') return json(response, 200, widgets.list(actor));
          if (method === 'POST') return json(response, 201, widgets.create(actor, await staffBody(request)));
        }
        if (path === '/api/staff/members') {
          if (method === 'GET') return json(response, 200, management.members(actor));
          if (method === 'POST') return json(response, 201, management.createMember(actor, await staffBody(request)));
        }
        const assignment = path.match(/^\/api\/staff\/members\/([\w-]+)\/assignments$/);
        if (assignment && method === 'POST') {
          return json(response, 200, management.assignment(actor, assignment[1], await staffBody(request)));
        }
        const memberPassword = path.match(/^\/api\/staff\/members\/([\w-]+)\/password$/);
        if (memberPassword && method === 'POST') {
          return json(response, 200, management.resetMemberPassword(actor, memberPassword[1], await staffBody(request)));
        }
        const memberStatus = path.match(/^\/api\/staff\/members\/([\w-]+)\/status$/);
        if (memberStatus && method === 'POST') {
          return json(response, 200, management.setMemberDisabled(actor, memberStatus[1], await staffBody(request)));
        }
        const amendment = path.match(/^\/api\/staff\/shops\/([\w-]+)\/bookings\/([\w-]+)\/(amendment|change)(\/preview)?$/);
        if (amendment && method === 'POST') {
          const [, shopId, bookingId, action, preview] = amendment;
          const input = await staffBody(request);
          if (action === 'change') {
            const result = preview ? booking.previewBookingChange(actor, shopId, bookingId, input)
              : booking.approveBookingChange(actor, shopId, bookingId, input);
            return json(response, 200, result);
          }
          const result = preview ? booking.previewPickupAmendment(actor, shopId, bookingId, input)
            : booking.approvePickupAmendment(actor, shopId, bookingId, input);
          return json(response, 200, result);
        }
        const fulfilment = path.match(/^\/api\/staff\/shops\/([\w-]+)\/bookings\/([\w-]+)\/(pickup|return|no-show|substitute)$/);
        if (fulfilment && method === 'POST') {
          const [, shopId, bookingId, action] = fulfilment;
          const input = await staffBody(request);
          if (action === 'pickup') return json(response, 200, booking.assignPickup(actor, shopId, bookingId, input));
          if (action === 'substitute') return json(response, 200, booking.substituteEquipment(actor, shopId, bookingId, input));
          if (action === 'return') {
            return json(response, 200, booking.returnEquipment(actor, shopId, bookingId, {
              reportExisting: input?.reportExisting === true,
            }));
          }
          return json(response, 200, booking.markNoShow(actor, shopId, bookingId));
        }
        const assisted = path.match(/^\/api\/staff\/shops\/([\w-]+)\/(assisted-offer|payment-links)$/);
        if (assisted?.[2] === 'assisted-offer' && method === 'GET') {
          return json(response, 200, booking.staffOffer(actor, assisted[1],
            url.searchParams.get('pickupAt') ?? undefined, url.searchParams.get('replacing') ?? undefined));
        }
        if (assisted?.[2] === 'payment-links' && method === 'POST') {
          return json(response, 201, booking.sendStaffPaymentLink(actor, assisted[1], await staffBody(request)));
        }
        if (assisted?.[2] === 'payment-links' && method === 'GET') {
          return json(response, 200, booking.staffPaymentLinks(actor, assisted[1]));
        }
        const replacement = path.match(/^\/api\/staff\/shops\/([\w-]+)\/payment-links\/([\w-]+)\/replace$/);
        if (replacement && method === 'POST') {
          return json(response, 201, booking.sendStaffPaymentLink(actor, replacement[1], await staffBody(request), replacement[2]));
        }
        const shopCopy = path.match(/^\/api\/staff\/shops\/([\w-]+)\/copy-configuration$/);
        if (shopCopy && method === 'POST') {
          return json(response, 200, management.copyConfiguration(actor, shopCopy[1], await staffBody(request)));
        }
        const shopRoute = path.match(/^\/api\/staff\/shops\/([\w-]+)\/(settings|stock|catalog|bookings|unfulfilled-refunds|renter-copy)$/);
        if (shopRoute) {
          const [, shopId, resource] = shopRoute;
          if (resource === 'renter-copy') {
            if (method === 'GET') return json(response, 200, management.renterCopy(actor, shopId));
            if (method === 'POST') return json(response, 200, management.renterCopy(actor, shopId, await staffBody(request)));
          }
          if (resource === 'settings') {
            if (method === 'GET') return json(response, 200, management.settings(actor, shopId));
            if (method === 'POST') return json(response, 200, management.settings(actor, shopId, await staffBody(request)));
          }
          if (resource === 'catalog') {
            if (method === 'GET') return json(response, 200, management.catalog(actor, shopId));
            if (method === 'POST') {
              const input = await staffBody(request);
              return json(response, input.id === undefined ? 201 : 200, management.catalog(actor, shopId, input));
            }
          }
          if (resource === 'stock') {
            if (method === 'GET') return json(response, 200, management.stock(actor, shopId));
            if (method === 'POST') return json(response, 200, management.stock(actor, shopId, await staffBody(request)));
          }
          if (method === 'GET' && resource === 'unfulfilled-refunds') return json(response, 200, booking.unfulfilledRefunds(actor, shopId));
          if (method === 'GET' && resource === 'bookings') return json(response, 200, booking.staffBookings(actor, shopId));
        }
      }

      const renterBooking = path.match(/^\/api\/bookings\/([\w-]+)(\/cancel)?$/);
      if (renterBooking && method === 'GET' && !renterBooking[2]) {
        return json(response, 200, booking.renterBooking(renterBooking[1]));
      }
      if (renterBooking && method === 'POST' && renterBooking[2]) {
        return json(response, 200, booking.cancelRenterBooking(renterBooking[1], await staffBody(request)));
      }

      const assistedCheckoutPayment = path.match(/^\/api\/staff-checkout\/([\w-]+)\/payment$/);
      if (method === 'POST' && assistedCheckoutPayment) {
        return json(response, 200, booking.startStaffPayment(assistedCheckoutPayment[1], await body(request)));
      }
      const assistedCheckout = path.match(/^\/api\/staff-checkout\/([\w-]+)$/);
      if (method === 'GET' && assistedCheckout) return json(response, 200, booking.staffCheckout(assistedCheckout[1]));

      const confirmation = path.match(/^\/api\/checkouts\/([\w-]+)\/confirmation$/);
      if (method === 'GET' && confirmation) return json(response, 200, booking.confirmation(confirmation[1]));
      const paymentFailure = path.match(/^\/api\/checkouts\/([\w-]+)\/payment-failure$/);
      if (method === 'GET' && paymentFailure) return json(response, 200, booking.paymentFailure(paymentFailure[1]));
      if (path === '/api/stripe/webhook' && method === 'POST' && booking.stripe) {
        const chunks = [];
        let size = 0;
        for await (const chunk of request) {
          size += chunk.length;
          if (size > 512_000) throw new OperationError(413, 'Za duże powiadomienie.');
          chunks.push(chunk);
        }
        booking.stripe.notify(Buffer.concat(chunks), request.headers['stripe-signature']);
        return json(response, 200, { received: true });
      }
      const stripePage = path.match(/^\/stripe\/(pay|result|status)\/([\w-]+)$/);
      if (stripePage && method === 'GET') {
        const [, action, id] = stripePage;
        const state = booking.paymentSession(id, 'stripe');
        if (action === 'status') return json(response, 200, state);
        if (action === 'result') return await file(response, 'payment.html');
        if (!booking.stripe) throw new OperationError(503, 'Brak konfiguracji Stripe.');
        const location = await booking.stripe.start(id);
        response.writeHead(303, { Location: location ?? '/stripe/result/' + id,
          'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' });
        return response.end();
      }

      const simulated = path.match(/^\/api\/simulator\/payments\/([\w-]+)(?:\/(pay|complete))?$/);
      if (simulated && method === 'GET' && !simulated[2]) return json(response, 200, booking.paymentSession(simulated[1]));
      if (method === 'POST' && simulated?.[2] === 'pay') {
        return json(response, 200, booking.simulatePayment(simulated[1], await body(request)));
      }
      if (method === 'POST' && simulated?.[2] === 'complete') {
        return json(response, 200, booking.completeSimulatedPayment(simulated[1]));
      }
      const refundResolution = path.match(/^\/api\/simulator\/refunds\/([\w-]+)$/);
      if (allowSimulatedRefunds && refundResolution && method === 'POST') {
        return json(response, 200, booking.simulateRefundResolution(refundResolution[1], await body(request)));
      }
      const simulatedRefund = path.match(/^\/api\/simulator\/payments\/([\w-]+)\/refund$/);
      if (allowSimulatedRefunds && method === 'POST' && simulatedRefund) {
        return json(response, 200, booking.simulateRefund(simulatedRefund[1]));
      }
      if (method === 'POST' && path === '/api/payment-notifications') {
        return json(response, 200, booking.reconcilePayment((await body(request)).paymentId));
      }

      const resumeLink = path.match(/^\/api\/checkouts\/([\w-]+)\/resume-link$/);
      if (method === 'POST' && resumeLink) {
        return json(response, 201, booking.issueResumeLink(resumeLink[1], await body(request)));
      }
      const resumeMessage = path.match(/^\/api\/checkouts\/([\w-]+)\/resume-message$/);
      if (method === 'GET' && resumeMessage) {
        return json(response, 200, booking.resumeMessage(resumeMessage[1]));
      }
      const resumeCheckout = path.match(/^\/api\/checkout-resume\/([\w-]+)(\/confirm)?$/);
      if (method === 'GET' && resumeCheckout && !resumeCheckout[2]) {
        return json(response, 200, booking.resumeCheckout(resumeCheckout[1]));
      }
      if (method === 'POST' && resumeCheckout?.[2]) {
        return json(response, 200, booking.confirmResumedSelection(resumeCheckout[1], await body(request)));
      }
      const resumeDraft = path.match(/^\/api\/checkouts\/([\w-]+)\/resume-draft$/);
      if (method === 'POST' && resumeDraft) {
        return json(response, 200, booking.saveResumeDraft(resumeDraft[1], await body(request)));
      }

      const payment = path.match(/^\/api\/checkouts\/([\w-]+)\/payment$/);
      if (method === 'POST' && payment) return json(response, 200, booking.startPayment(payment[1], await body(request)));
      const widgetConfig = path.match(/^\/api\/widgets\/([\w-]+)$/);
      if (method === 'GET' && widgetConfig) return json(response, 200, widgets.configuration(widgetConfig[1]));
      const widgetOffer = path.match(/^\/api\/widgets\/([\w-]+)\/offer$/);
      if (method === 'GET' && widgetOffer) {
        const shopId = widgets.selectedShop(widgetOffer[1], url.searchParams.get('shopId'));
        const language = url.searchParams.get('language') ?? undefined;
        const excludeCheckoutId = url.searchParams.get('excludeCheckoutId') ?? undefined;
        return json(response, 200, booking.offer(shopId, url.searchParams.get('pickupAt') ?? undefined, { language, excludeCheckoutId }));
      }
      const widgetCheckout = path.match(/^\/api\/widgets\/([\w-]+)\/checkouts$/);
      if (method === 'POST' && widgetCheckout) {
        const selection = await body(request);
        const shopId = widgets.selectedShop(widgetCheckout[1], selection.shopId);
        return json(response, 201, booking.hold({ ...selection, shopId }, holdRateLimitFor(request)));
      }
      if (method === 'GET' && path === '/api/offer') {
        return json(response, 200, booking.offer(
          url.searchParams.get('shopId') ?? undefined, url.searchParams.get('pickupAt') ?? undefined,
          {
            language: url.searchParams.get('language') ?? undefined,
            excludeCheckoutId: url.searchParams.get('excludeCheckoutId') ?? undefined,
          },
        ));
      }
      if (method === 'POST' && path === '/api/checkouts') {
        return json(response, 201, booking.hold(await body(request), holdRateLimitFor(request)));
      }
      if (method === 'GET' && checkout) return json(response, 200, booking.checkout(checkout[1]));

      if (method === 'GET' && /^\/booking\/[\w-]+$/.test(path)) {
        return await file(response, 'booking.html', 'text/html', { noIndex: true });
      }
      const widgetPage = path.match(/^\/widgets\/([\w-]+)(?:\/(inline|popup))?$/);
      if (method === 'GET' && widgetPage) {
        const [, widgetId, widgetMode = 'hosted'] = widgetPage;
        widgets.published(widgetId, widgetMode);
        return await file(response, 'widget.html', 'text/html', { widgetMode });
      }
      if (method === 'GET' && /^\/checkout-resume\/[\w-]+$/.test(path)) {
        return await file(response, 'widget.html', 'text/html', { noIndex: true });
      }
      const staffCheckoutPage = path.match(/^\/staff-checkout\/([\w-]+)$/);
      if (method === 'GET' && staffCheckoutPage) {
        booking.staffCheckout(staffCheckoutPage[1]);
        return await file(response, 'staff-checkout.html', 'text/html', { noIndex: true });
      }
      if (method === 'GET' && path === '/operator/refund-cases') {
        return await file(response, 'operator-refund-cases.html', 'text/html', { noIndex: true, operatorPage: true });
      }
      if (method === 'GET' && path === '/') return await file(response, 'widget.html');
      const paymentSimulatorPage = path.match(/^\/payment-simulator\/([\w-]+)$/);
      if (method === 'GET' && paymentSimulatorPage) {
        booking.checkSimulatorPayment(paymentSimulatorPage[1]);
        return await file(response, 'payment.html');
      }
      if (method === 'GET' && assets.has(path)) return await file(response, ...assets.get(path));
      json(response, 404, { error: 'Nie znaleziono strony.' });
    } catch (error) {
      if (error instanceof OperationError) {
        const headers = error.retryAfterSeconds ? { 'Retry-After': String(error.retryAfterSeconds) } : undefined;
        return json(response, error.status, { error: error.message, ...(error.language === 'en' && { language: 'en' }) }, headers);
      }
      console.error(error);
      json(response, 500, { error: 'Wystąpił błąd. Spróbuj ponownie.' });
    }
  });

  let running;
  server.flushPayments = () => {
    if (!booking.stripe) return Promise.resolve();
    return running ??= booking.stripe.flush().finally(() => { running = undefined; });
  };
  const paymentTimer = booking.stripe && setInterval(() => {
    void server.flushPayments().catch(() => console.error('Sprawdź sesje i zwroty w panelu testowym Stripe.'));
  }, 3000);
  paymentTimer?.unref();
  server.flushEmail = async () => booking.flushEmail();
  const emailTimer = emailDelivery && setInterval(() => { void server.flushEmail().catch(error => console.error('Email delivery flush failed:', error)); }, 1000);
  emailTimer?.unref();
  server.once('close', () => { clearInterval(emailTimer); clearInterval(paymentTimer); void Promise.allSettled([running]).then(() => booking.close()).catch(error => console.error('Email shutdown failed:', error)); });
  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port = Number(process.env.PORT ?? 3000);
  const allowInsecureLocal = process.env.ALLOW_INSECURE_LOCAL_ORIGIN === '1';
  const emailDelivery = process.env.RESEND_API_KEY ? createResendDelivery({
    apiKey: process.env.RESEND_API_KEY, account: process.env.RESEND_ACCOUNT, recipient: process.env.EMAIL_PILOT_RECIPIENT, sender: process.env.RESEND_SENDER,
    loseFirstResponse: process.env.EMAIL_SIMULATE_LOST_RESPONSE === '1',
  }) : undefined;
  const stripe = stripeSettings(process.env, port);
  const publicOrigin = validateServerPublicOrigin(process.env.PUBLIC_ORIGIN, { allowInsecureLocal });
  if (emailDelivery) {
    validateEmailOrigin(publicOrigin, emailDelivery.sender.toLowerCase() === 'onboarding@resend.dev' && allowInsecureLocal);
  }
  const databasePath = process.env.BOOKING_DATABASE ?? (stripe ? 'stripe-sandbox.sqlite' : 'booking.sqlite');
  const server = createApp({
    databasePath,
    stripe,
    emailDelivery,
    publicOrigin,
    operatorToken: process.env.EMAIL_OPERATOR_TOKEN,
    operatorActor: process.env.EMAIL_OPERATOR_ACTOR,
    requireHttpsOrigin: !allowInsecureLocal,
  });
  server.listen(port, '127.0.0.1', () => {
    const origin = 'http://127.0.0.1:' + server.address().port;
    console.log('Widżet pokazowy: ' + origin);
    console.log('Panel obsługi: ' + origin + '/staff');
  });
}
