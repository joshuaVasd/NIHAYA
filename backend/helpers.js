// ============================================================================
// FILE: backend/helpers.js
// WHAT IT DOES:
//   Shared building blocks used by backend/server.js and all files in backend/routes/:
//   - Server settings & allowed status lists
//   - Security headers (CSP, CORS), origin checks, and rate limiting
//   - Session cookies, admin authentication, and CSRF verification
//   - Input validation & cleaning (text, email, colors, specs)
//   - JSON / CSV / static file responses & reusable SQL pagination
//   - Promo code calculation, storefront product queries, and visit logging
//
// SEARCH TAGS:
//   [SEARCH: SERVER-CONFIG]   [SEARCH: SECURITY-HEADERS]  [SEARCH: RATE-LIMIT]
//   [SEARCH: ADMIN-AUTH]      [SEARCH: INPUT-VALIDATION]  [SEARCH: PROMO-CALC]
//   [SEARCH: CSV-EXPORT]      [SEARCH: STATIC-FILES]      [SEARCH: PAGINATION]
// ============================================================================

'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { URL } = require('node:url');

const {
  db,
  HttpError,
  safeEqual,
  hashToken,
  serializeAdmin,
  serializePublicProduct,
} = require('./db');

// ----------------------------------------------------------------------------
// 1. SERVER CONFIG & ALLOWED VALUES
// ----------------------------------------------------------------------------

// [SEARCH: SERVER-CONFIG] Reads server port, session timeouts, and CORS origins from .env.
// [SERVER_ROUTING] Sets the port number the server listens on, defaulting to 5000 if not configured.
const PORT = Number(process.env.PORT) || 5000;
// [SERVER_ROUTING] Reads an optional network host binding from the environment so the server can bind to a specific interface.
const HOST = process.env.HOST || '';
// [SERVER_ROUTING] Checks whether the server is running in production mode to enable stricter security defaults.
const IS_PROD = String(process.env.NODE_ENV || '').toLowerCase() === 'production';
// [SERVER_ROUTING] Sets the maximum lifetime of an admin login session in hours, enforcing at least 1 hour.
const SESSION_TTL_HOURS = Math.max(1, Number(process.env.SESSION_TTL_HOURS) || 12);
// [SERVER_ROUTING] Sets how many minutes an admin can stay inactive before their session expires, enforcing at least 5 minutes.
const SESSION_IDLE_MINUTES = Math.max(5, Number(process.env.SESSION_IDLE_MINUTES) || 60);
// [SERVER_ROUTING] Defines the cookie name used to store the admin session identifier in the browser.
const SESSION_COOKIE_NAME = 'nihaya_admin_sid';
// [SERVER_ROUTING] Caps incoming JSON request bodies at 20 megabytes so base64 product images are allowed while oversized payloads are rejected.
const MAX_BODY_BYTES = 20 * 1024 * 1024; // 20 MB max JSON payload (for base64 images)
// [SERVER_ROUTING] Sets the maximum number of consecutive failed login attempts before an admin account is temporarily locked.
const MAX_FAILED_LOGINS = 5;
// [SERVER_ROUTING] Sets how many minutes an admin account stays locked after reaching the failed login limit.
const LOCKOUT_MINUTES = 15;

// [SERVER_ROUTING] Defines the default local origins trusted to call the backend during development.
const DEFAULT_ORIGINS = [`http://localhost:${PORT}`, `http://127.0.0.1:${PORT}`];
// [SERVER_ROUTING] Builds a normalized set of allowed CORS origins from the environment variable or the local defaults.
const ALLOWED_ORIGINS = new Set(
  (process.env.CORS_ALLOWED_ORIGINS
    ? process.env.CORS_ALLOWED_ORIGINS.split(',').map((s) => s.trim()).filter(Boolean)
    : DEFAULT_ORIGINS
  ).map((origin) => origin.replace(/\/+$/, ''))
);
// [SERVER_ROUTING] Matches local HTTP development origins on localhost or 127.0.0.1 with any valid port number.
const LOCAL_DEV_ORIGIN_RE = /^http:\/\/(localhost|127\.0\.0\.1)(:\d{1,5})?$/i;

// [SERVER_ROUTING] Lists the admin dashboard HTML pages that require a valid admin session cookie before the server serves them.
const PROTECTED_ADMIN_HTML = new Set([
  'dashboard.html',
  'products.html',
  'add-product.html',
  'customers.html',
  'marketing.html',
  'orders.html',
  'my-account.html',
]);

// [SERVER_ROUTING] Defines the valid status values allowed for delivery orders so invalid states cannot be saved.
const ALLOWED_DELIVERY_STATUSES = new Set(['Pending', 'Processing', 'Shipped', 'Delivered', 'Cancelled']);
// [SERVER_ROUTING] Defines the valid status values allowed for store pickup orders.
const ALLOWED_PICKUP_STATUSES = new Set(['Pending', 'Processing', 'Ready to Pickup', 'Completed', 'Cancelled']);
// [SERVER_ROUTING] Combines delivery and pickup statuses into one master set of accepted order statuses.
const ALLOWED_ORDER_STATUSES = new Set([...ALLOWED_DELIVERY_STATUSES, ...ALLOWED_PICKUP_STATUSES]);
// [SERVER_ROUTING] Defines the accepted payment statuses for customer orders.
const ALLOWED_PAYMENT_STATUSES = new Set(['Payment Pending', 'Paid']);
// [SERVER_ROUTING] Defines the accepted payment method labels supported at checkout.
const ALLOWED_PAYMENT_METHODS = new Set(['QRPH', 'QRPh', 'qrph']);
// [SERVER_ROUTING] Defines the allowed storefront visibility states for products.
const ALLOWED_VISIBILITY_STATUSES = new Set(['Published', 'Hidden', 'Out of Stock']);
// [SERVER_ROUTING] Defines the allowed stock level labels for product categories.
const ALLOWED_CATEGORY_STOCK = new Set(['In stock', 'Low stock', 'Out of stock']);
// [SERVER_ROUTING] Defines the allowed storefront visibility labels for product categories.
const ALLOWED_CATEGORY_VISIBILITY = new Set(['Visible in shop', 'Hidden from shop']);
// [SERVER_ROUTING] Defines the allowed lifecycle statuses for marketing promotions.
const ALLOWED_PROMO_STATUSES = new Set(['Active', 'Scheduled', 'Ended']);
// [SERVER_ROUTING] Defines the allowed review statuses for customer support inquiries.
const ALLOWED_INQUIRY_STATUSES = new Set(['Unread', 'Read', 'Resolved']);

// [SERVER_ROUTING] Defines the regular expression used to validate email address formatting.
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
// [SERVER_ROUTING] Defines the regular expression used to validate phone numbers between 7 and 20 characters.
const PHONE_RE = /^[0-9+\-\s()]{7,20}$/;

// [SERVER_ROUTING] Maps common file extensions to HTTP Content-Type headers so static files render properly in the browser.
const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.pdf': 'application/pdf',
};

// ----------------------------------------------------------------------------
// 2. RATE LIMITING & DATE / URL HELPERS
// ----------------------------------------------------------------------------

// shortcut: in-memory rate limit Map resets on server restart; move to Redis/SQLite if running multiple server processes.
// [SERVER_ROUTING] Stores recent request timestamps in memory per IP or admin key to enforce rate limits.
const rateBuckets = new Map();

// [SEARCH: RATE-LIMIT] Limits how many times one IP/admin can call sensitive routes
// (like login or checkout) within a time window to stop brute-force spam.
// [SERVER_ROUTING] Checks whether a client or admin has exceeded the allowed number of requests in the current time window.
function checkRateLimit(bucketKey, maxRequests, windowMs) {
  // [SERVER_ROUTING] Captures the current timestamp in milliseconds for rate-limit calculations.
  const now = Date.now();
  // [SERVER_ROUTING] Calculates the oldest timestamp still inside the active rate-limit window.
  const cutoff = now - windowMs;

  // [SERVER_ROUTING] Prunes expired buckets when more than 500 keys are tracked so server memory stays bounded.
  if (rateBuckets.size > 500) {
    // [SERVER_ROUTING] Iterates over every tracked client bucket to remove stale timestamps.
    for (const [key, timestamps] of rateBuckets.entries()) {
      // [SERVER_ROUTING] Keeps only timestamps recorded within the last 15 minutes.
      const fresh = timestamps.filter((ts) => ts > now - 15 * 60 * 1000);
      // [SERVER_ROUTING] Deletes the bucket when it has no recent entries left, otherwise saves the pruned list.
      if (fresh.length === 0) rateBuckets.delete(key);
      else rateBuckets.set(key, fresh);
    }
  }

  // [SERVER_ROUTING] Loads this bucket's timestamps and keeps only the requests inside the current window.
  const entries = (rateBuckets.get(bucketKey) || []).filter((ts) => ts > cutoff);
  // [SERVER_ROUTING] Blocks the request and calculates a retry delay if the caller already hit the limit.
  if (entries.length >= maxRequests) {
    // [SERVER_ROUTING] Computes how many seconds the caller must wait until the oldest request expires from the window.
    const retryAfterSec = Math.max(1, Math.ceil((entries[0] + windowMs - now) / 1000));
    // [SERVER_ROUTING] Saves the filtered timestamps back into the rate-limit map.
    rateBuckets.set(bucketKey, entries);
    // [SERVER_ROUTING] Returns a rejected rate-limit result along with the retry countdown in seconds.
    return { allowed: false, retryAfterSec };
  }

  // [SERVER_ROUTING] Records the current request timestamp inside this caller's bucket.
  entries.push(now);
  // [SERVER_ROUTING] Persists the updated timestamp list for future rate-limit checks.
  rateBuckets.set(bucketKey, entries);
  // [SERVER_ROUTING] Returns an allowed result with zero wait time so the route can proceed.
  return { allowed: true, retryAfterSec: 0 };
}

// [SERVER_ROUTING] Extracts the caller's IP address from the incoming network socket for rate limiting and visit logging.
function getClientIp(req) {
  // [SERVER_ROUTING] Returns the remote socket IP as a string, or 'unknown' if unavailable.
  return String(req.socket?.remoteAddress || 'unknown');
}

// [SERVER_ROUTING] Formats a JavaScript Date into a local YYYY-MM-DD key used for daily visit tracking and analytics.
function getLocalDateKey(date = new Date()) {
  // [SERVER_ROUTING] Reads the four-digit local year from the date object.
  const y = date.getFullYear();
  // [SERVER_ROUTING] Reads the local month and pads it to two digits.
  const m = String(date.getMonth() + 1).padStart(2, '0');
  // [SERVER_ROUTING] Reads the local day of the month and pads it to two digits.
  const d = String(date.getDate()).padStart(2, '0');
  // [SERVER_ROUTING] Joins the year, month, and day into a YYYY-MM-DD string.
  return `${y}-${m}-${d}`;
}

// [SERVER_ROUTING] Determines whether the current request should be treated as HTTPS for secure cookies and HSTS headers.
function isRequestHttps(req) {
  // [SERVER_ROUTING] Returns true in production mode, on an encrypted TLS socket, or when a proxy forwards an HTTPS header.
  return Boolean(
    IS_PROD ||
      req.socket?.encrypted ||
      String(req.headers['x-forwarded-proto'] || '').toLowerCase() === 'https'
  );
}

// [SERVER_ROUTING] Builds the site's public base URL so customer emails and order tracking links point to the right domain.
function getPublicBaseUrl(req) {
  // [SERVER_ROUTING] Reads the configured APP_BASE_URL environment variable and strips any trailing slashes.
  const configured = String(process.env.APP_BASE_URL || '').trim().replace(/\/+$/, '');
  // [SERVER_ROUTING] Returns the explicitly configured base URL immediately when present.
  if (configured) return configured;
  // [SERVER_ROUTING] Chooses the http or https protocol based on whether the incoming request is secure.
  const proto = isRequestHttps(req) ? 'https' : 'http';
  // [SERVER_ROUTING] Reads the Host header from the request or falls back to localhost with the configured port.
  const host = req.headers.host || `localhost:${PORT}`;
  // [SERVER_ROUTING] Combines the protocol and host into a complete base URL.
  return `${proto}://${host}`;
}

// [SEARCH: ORDER-TRACKING-URL] Builds the private tracking link sent to a customer after checkout.
// [ORDER_TRACKING] Builds the private order tracking link that lets a customer view their order confirmation and status securely.
function buildOrderTrackingUrl(req, orderRow) {
  // [ORDER_TRACKING] Returns an empty string if the order record is missing an ID or private tracking token.
  if (!orderRow || !orderRow.id || !orderRow.tracking_token) return '';
  // [ORDER_TRACKING] Constructs the customer confirmation URL with URL-encoded order ID and tracking token query parameters.
  return `${getPublicBaseUrl(req)}/customer/order-confirmation.html?id=${encodeURIComponent(orderRow.id)}&token=${encodeURIComponent(orderRow.tracking_token)}`;
}

// ----------------------------------------------------------------------------
// 3. SECURITY HEADERS, ORIGIN CHECKS & COOKIES
// ----------------------------------------------------------------------------

// [SERVER_ROUTING] Checks whether a request Origin URL is explicitly allowlisted or a permitted local development address.
function isTrustedOrigin(origin) {
  // [SERVER_ROUTING] Rejects missing or non-string origin values immediately.
  if (!origin || typeof origin !== 'string') return false;
  // [SERVER_ROUTING] Removes trailing slashes from the origin so it matches normalized allowlist entries.
  const clean = origin.replace(/\/+$/, '');
  // [SERVER_ROUTING] Returns true when the cleaned origin appears in the configured ALLOWED_ORIGINS set.
  if (ALLOWED_ORIGINS.has(clean)) return true;
  // [SERVER_ROUTING] Allows localhost and 127.0.0.1 origins automatically when not running in production.
  if (!IS_PROD && LOCAL_DEV_ORIGIN_RE.test(clean)) return true;
  // [SERVER_ROUTING] Rejects any origin that did not match the allowlist or local development pattern.
  return false;
}

// [SERVER_ROUTING] Returns the request's cleaned Origin header if it is trusted for CORS responses, or null otherwise.
function getAllowedCorsOrigin(req) {
  // [SERVER_ROUTING] Reads the Origin header sent by the browser.
  const origin = req.headers.origin;
  // [SERVER_ROUTING] Returns null when no valid Origin string is present on the request.
  if (!origin || typeof origin !== 'string') return null;
  // [SERVER_ROUTING] Strips trailing slashes from the incoming Origin header.
  const clean = origin.replace(/\/+$/, '');
  // [SERVER_ROUTING] Returns the cleaned origin if trusted so CORS headers can echo it, or null if untrusted.
  return isTrustedOrigin(clean) ? clean : null;
}

// [SEARCH: TRUSTED-ORIGIN] Blocks cross-site POST/PUT/PATCH/DELETE requests from unknown websites.
// [SERVER_ROUTING] Verifies that mutating requests come from a trusted Origin or Referer to protect admins and customers against cross-site request forgery.
function verifyTrustedOrigin(req) {
  // [SERVER_ROUTING] Reads the browser's Origin header first because it is the most direct source indicator.
  const origin = req.headers.origin;
  // [SERVER_ROUTING] Validates the Origin header when present and stops if it passes.
  if (origin) {
    // [SERVER_ROUTING] Throws a 403 error if the request originated from an untrusted website.
    if (!isTrustedOrigin(origin)) {
      throw new HttpError(403, 'Request origin is not permitted.');
    }
    // [SERVER_ROUTING] Exits early once the Origin header has been verified as trusted.
    return;
  }

  // [SERVER_ROUTING] Falls back to reading the Referer header when the Origin header is omitted.
  const referer = req.headers.referer;
  // [SERVER_ROUTING] Parses and validates the Referer URL's origin when a Referer header is provided.
  if (referer) {
    // [SERVER_ROUTING] Attempts to parse the Referer URL and check its origin against the trusted list.
    try {
      // [SERVER_ROUTING] Extracts the scheme and host origin from the full Referer URL.
      const refOrigin = new URL(referer).origin;
      // [SERVER_ROUTING] Throws a 403 error if the Referer belongs to an untrusted site.
      if (!isTrustedOrigin(refOrigin)) {
        throw new HttpError(403, 'Request referer is not permitted.');
      }
    } catch {
      // [SERVER_ROUTING] Throws a 403 error when the Referer header cannot be parsed or fails validation.
      throw new HttpError(403, 'Invalid request referer.');
    }
  }
}

// [SEARCH: SECURITY-HEADERS] Adds browser protection headers (CSP, clickjacking block, nosniff, CORS).
// [SERVER_ROUTING] Builds HTTP security and CORS headers for HTML pages, API responses, and uploaded files.
function buildSecurityHeaders(req, { isUpload = false, isPdfUpload = false, isApi = false } = {}) {
  // [SERVER_ROUTING] Starts with baseline security headers that block MIME sniffing, iframe clickjacking, and unwanted browser permissions.
  const headers = {
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'strict-origin-when-cross-origin',
    'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
  };

  // [SERVER_ROUTING] Adds Strict-Transport-Security on HTTPS requests so browsers enforce encrypted connections.
  if (isRequestHttps(req)) {
    headers['Strict-Transport-Security'] = 'max-age=31536000; includeSubDomains';
  }

  // [SERVER_ROUTING] Selects the appropriate Content-Security-Policy depending on whether the response is an upload or a web page.
  if (isUpload) {
    // [SERVER_ROUTING] Sandboxes uploaded files so user uploads can never execute scripts inside the store's origin.
    headers['Content-Security-Policy'] = isPdfUpload
      ? "default-src 'none'; object-src 'self'; frame-ancestors 'none'"
      : "default-src 'none'; sandbox";
  } else if (!isApi) {
    // [SERVER_ROUTING] Applies a strict page-level Content-Security-Policy restricting scripts, styles, fonts, images, and frames to trusted sources.
    headers['Content-Security-Policy'] = [
      "default-src 'self'",
      "script-src 'self' https://unpkg.com",
      "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
      "font-src 'self' https://fonts.gstatic.com",
      "img-src 'self' data: blob:",
      "connect-src 'self'",
      "frame-src 'self' https://www.google.com https://maps.google.com",
      "object-src 'none'",
      "base-uri 'self'",
      "frame-ancestors 'none'",
    ].join('; ');
  }

  // [SERVER_ROUTING] Checks if the request came from a trusted cross-origin frontend that needs CORS headers.
  const allowedOrigin = getAllowedCorsOrigin(req);
  // [SERVER_ROUTING] Attaches credentialed CORS headers when the caller's origin is on the allowlist.
  if (allowedOrigin) {
    // [SERVER_ROUTING] Echoes the verified origin so the browser permits reading the response.
    headers['Access-Control-Allow-Origin'] = allowedOrigin;
    // [SERVER_ROUTING] Allows the browser to include session cookies on cross-origin requests.
    headers['Access-Control-Allow-Credentials'] = 'true';
    // [SERVER_ROUTING] Lists the custom request headers accepted by API endpoints, including CSRF and idempotency tokens.
    headers['Access-Control-Allow-Headers'] = 'Content-Type, X-CSRF-Token, Idempotency-Key';
    // [SERVER_ROUTING] Lists the HTTP methods permitted for cross-origin API calls.
    headers['Access-Control-Allow-Methods'] = 'GET, POST, PUT, PATCH, DELETE, OPTIONS';
    // [SERVER_ROUTING] Tells caches that CORS responses vary depending on the request Origin header.
    headers['Vary'] = 'Origin';
  }

  // [SERVER_ROUTING] Returns the assembled map of HTTP security and CORS headers.
  return headers;
}

// [ADMIN_LOGIN] Parses the browser's Cookie header into a key-value map so the server can read the admin session cookie.
function parseCookies(req) {
  // [ADMIN_LOGIN] Reads the raw Cookie header string from the incoming HTTP request.
  const header = req.headers.cookie;
  // [ADMIN_LOGIN] Returns an empty object immediately when the request has no cookies.
  if (!header) return {};
  // [ADMIN_LOGIN] Initializes the dictionary that will hold decoded cookie names and values.
  const cookies = {};
  // [ADMIN_LOGIN] Splits the Cookie header on semicolons and parses each individual cookie pair.
  for (const part of header.split(';')) {
    // [ADMIN_LOGIN] Finds the first equals sign separating the cookie name from its value.
    const eqIndex = part.indexOf('=');
    // [ADMIN_LOGIN] Skips malformed cookie segments that do not contain an equals sign.
    if (eqIndex === -1) continue;
    // [ADMIN_LOGIN] Extracts and trims the cookie name before the equals sign.
    const key = part.slice(0, eqIndex).trim();
    // [ADMIN_LOGIN] Extracts and trims the raw cookie value after the equals sign.
    const val = part.slice(eqIndex + 1).trim();
    // [ADMIN_LOGIN] Skips any entry that has an empty cookie name.
    if (!key) continue;
    // [ADMIN_LOGIN] Decodes URL-encoded cookie values safely, falling back to the raw value if decoding fails.
    try {
      // [ADMIN_LOGIN] Stores the URL-decoded cookie value under its cookie name.
      cookies[key] = decodeURIComponent(val);
    } catch {
      // [ADMIN_LOGIN] Stores the raw cookie string when percent-decoding throws an error.
      cookies[key] = val;
    }
  }
  // [ADMIN_LOGIN] Returns the map of all parsed cookies from the request.
  return cookies;
}

// [ADMIN_LOGIN] Builds an HttpOnly session cookie string so an admin stays signed in without exposing the token to client-side JavaScript.
function buildSessionCookie(req, token, { maxAgeSeconds = null } = {}) {
  // [ADMIN_LOGIN] Starts the Set-Cookie directives with the URL-encoded session token, root path, HttpOnly protection, and SameSite=Lax.
  const parts = [
    `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
  ];
  // [ADMIN_LOGIN] Appends the Secure flag when served over HTTPS so the cookie is never sent over unencrypted HTTP.
  if (isRequestHttps(req)) parts.push('Secure');
  // [ADMIN_LOGIN] Appends a Max-Age directive when an explicit lifetime or expiration is specified.
  if (maxAgeSeconds !== null) parts.push(`Max-Age=${Math.max(0, Math.floor(maxAgeSeconds))}`);
  // [ADMIN_LOGIN] Joins all cookie attributes with semicolons into a valid Set-Cookie header value.
  return parts.join('; ');
}

// [ADMIN_LOGIN] Builds an expired Set-Cookie header that immediately deletes the admin session cookie on logout or auth failure.
function buildClearSessionCookie(req) {
  // [ADMIN_LOGIN] Reuses buildSessionCookie with an empty value and Max-Age of zero to clear the browser cookie.
  return buildSessionCookie(req, '', { maxAgeSeconds: 0 });
}

// ----------------------------------------------------------------------------
// 4. ADMIN AUTHENTICATION & SESSIONS
// ----------------------------------------------------------------------------

// [SEARCH: ADMIN-AUTH] Checks the browser's session cookie against the SQLite sessions table.
// Refreshes idle expiry if active, or deletes expired sessions automatically.
// [ADMIN_LOGIN] Validates an admin's session cookie against the database, extends active idle timers, and returns the authenticated admin profile.
function authenticateAdmin(req) {
  // [ADMIN_LOGIN] Parses all cookies from the request header.
  const cookies = parseCookies(req);
  // [ADMIN_LOGIN] Reads the raw session token from the admin session cookie.
  const rawSid = cookies[SESSION_COOKIE_NAME];
  // [ADMIN_LOGIN] Rejects the request immediately if the session token is missing or shorter than 32 characters.
  if (!rawSid || typeof rawSid !== 'string' || rawSid.length < 32) return null;

  // [ADMIN_LOGIN] Hashes the raw cookie token so it can be matched against stored token hashes in SQLite.
  const tokenHash = hashToken(rawSid);
  // [ADMIN_LOGIN] Captures the current UTC timestamp in ISO format for session expiration checks.
  const nowIso = new Date().toISOString();

  // [ADMIN_LOGIN] Queries the matching session and joined admin account record from SQLite.
  const row = db
    .prepare(
      `SELECT a.*, s.csrf_token, s.expires_at, s.idle_expires_at
       FROM sessions s
       JOIN admins a ON a.id = s.admin_id
       WHERE s.token_hash = ?`
    )
    .get(tokenHash);

  // [ADMIN_LOGIN] Returns null when no active session matches the provided token hash.
  if (!row) return null;

  // [ADMIN_LOGIN] Checks whether the session has passed either its absolute lifetime or its idle timeout.
  if (row.expires_at <= nowIso || (row.idle_expires_at && row.idle_expires_at <= nowIso)) {
    // [ADMIN_LOGIN] Deletes the expired session row from SQLite so it cannot be reused.
    db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(tokenHash);
    // [ADMIN_LOGIN] Returns null to indicate the admin must sign in again.
    return null;
  }

  // [ADMIN_LOGIN] Computes the remaining-time threshold used to avoid updating the database on every single request.
  const refreshThresholdMs = Math.max(5, SESSION_IDLE_MINUTES - 5) * 60 * 1000;
  // [ADMIN_LOGIN] Converts the session's stored idle expiration timestamp into epoch milliseconds.
  const currentIdleMs = row.idle_expires_at ? new Date(row.idle_expires_at).getTime() : 0;
  // [ADMIN_LOGIN] Extends the idle timeout in SQLite once the admin has been active for roughly five minutes.
  if (!currentIdleMs || currentIdleMs - Date.now() < refreshThresholdMs) {
    // [ADMIN_LOGIN] Calculates the new idle expiration timestamp shifted forward by SESSION_IDLE_MINUTES.
    const nextIdle = new Date(Date.now() + SESSION_IDLE_MINUTES * 60 * 1000).toISOString();
    // [ADMIN_LOGIN] Saves the refreshed idle expiration timestamp back to the sessions table.
    db.prepare('UPDATE sessions SET idle_expires_at = ? WHERE token_hash = ?').run(nextIdle, tokenHash);
  }

  // [ADMIN_LOGIN] Returns the verified session metadata, CSRF token, raw database row, and sanitized admin object.
  return {
    tokenHash,
    csrfToken: row.csrf_token,
    adminRow: row,
    admin: serializeAdmin(row),
  };
}

// [SEARCH: REQUIRE-ADMIN] Guard called at the top of every protected /api/* route.
// Checks: 1) Logged in?  2) Allowed role?  3) Valid X-CSRF-Token header on write actions?
// [ADMIN_LOGIN] Enforces admin authentication, role permissions, and optional CSRF protection before a protected API route runs.
function requireAdmin(req, res, { requireCsrf = false, allowedRoles = ['admin', 'manager', 'staff'] } = {}) {
  // [ADMIN_LOGIN] Verifies the caller's session cookie and loads the logged-in admin details.
  const auth = authenticateAdmin(req);
  // [ADMIN_LOGIN] Responds with HTTP 401 and clears the stale session cookie when authentication fails.
  if (!auth) {
    // [ADMIN_LOGIN] Sends an unauthorized JSON error along with an expired Set-Cookie header.
    sendJson(
      req,
      res,
      401,
      { message: 'Authentication required. Please log in as an administrator.' },
      { 'Set-Cookie': buildClearSessionCookie(req) }
    );
    // [ADMIN_LOGIN] Returns null so the caller route stops processing the unauthenticated request.
    return null;
  }

  // [ADMIN_LOGIN] Normalizes the authenticated admin's role code to lowercase for role allowlist comparison.
  const roleCode = String(auth.admin.roleCode || '').toLowerCase();
  // [ADMIN_LOGIN] Blocks the request with HTTP 403 if the admin's role is not allowed to perform this action.
  if (!allowedRoles.includes(roleCode)) {
    // [ADMIN_LOGIN] Sends a forbidden JSON response explaining that higher privileges are required.
    sendJson(req, res, 403, { message: 'Administrator privileges are required for this action.' });
    // [ADMIN_LOGIN] Returns null to stop the route from running for an unauthorized role.
    return null;
  }

  // [ADMIN_LOGIN] Enforces trusted origin and CSRF token checks on state-changing admin routes when requested.
  if (requireCsrf) {
    // [ADMIN_LOGIN] Confirms the request's Origin or Referer header comes from a trusted site.
    verifyTrustedOrigin(req);
    // [ADMIN_LOGIN] Reads the X-CSRF-Token header submitted by the admin frontend.
    const headerCsrf = String(req.headers['x-csrf-token'] || '');
    // [ADMIN_LOGIN] Rejects the request with HTTP 403 if the CSRF token is missing or fails constant-time comparison.
    if (!auth.csrfToken || !safeEqual(headerCsrf, auth.csrfToken)) {
      // [ADMIN_LOGIN] Sends a forbidden JSON response prompting the admin to refresh and retry.
      sendJson(req, res, 403, { message: 'Invalid or missing CSRF token. Please refresh and try again.' });
      // [ADMIN_LOGIN] Returns null so the route aborts without modifying any data.
      return null;
    }
  }

  // [ADMIN_LOGIN] Returns the verified admin auth context when all security checks succeed.
  return auth;
}

// [ADMIN_LOGIN] Creates a new database-backed admin session and matching CSRF token when an admin signs in.
function createAdminSession(adminId) {
  // [ADMIN_LOGIN] Generates a cryptographically random 64-character hex session ID for the browser cookie.
  const rawSid = crypto.randomBytes(32).toString('hex');
  // [ADMIN_LOGIN] Hashes the raw session ID so only the irreversible hash is stored in SQLite.
  const tokenHash = hashToken(rawSid);
  // [ADMIN_LOGIN] Generates a separate random 64-character hex CSRF token tied to this session.
  const csrfToken = crypto.randomBytes(32).toString('hex');
  // [ADMIN_LOGIN] Records the current time in epoch milliseconds to compute creation and expiry timestamps.
  const now = Date.now();
  // [ADMIN_LOGIN] Formats the session creation timestamp as an ISO string.
  const createdAt = new Date(now).toISOString();
  // [ADMIN_LOGIN] Calculates the hard session expiration timestamp based on SESSION_TTL_HOURS.
  const expiresAt = new Date(now + SESSION_TTL_HOURS * 3600 * 1000).toISOString();
  // [ADMIN_LOGIN] Calculates the initial idle timeout timestamp based on SESSION_IDLE_MINUTES.
  const idleExpiresAt = new Date(now + SESSION_IDLE_MINUTES * 60 * 1000).toISOString();

  // [ADMIN_LOGIN] Cleans up any previously expired sessions from the sessions table.
  db.prepare('DELETE FROM sessions WHERE expires_at <= ?').run(createdAt);
  // [ADMIN_LOGIN] Inserts the new hashed session record and CSRF token for this admin into SQLite.
  db.prepare(
    `INSERT INTO sessions (token_hash, admin_id, csrf_token, expires_at, idle_expires_at, created_at)
     VALUES (?, ?, ?, ?, ?, ?)`
  ).run(tokenHash, adminId, csrfToken, expiresAt, idleExpiresAt, createdAt);

  // [ADMIN_LOGIN] Returns the raw cookie token, CSRF token, and expiration time to the login route.
  return { rawSid, csrfToken, expiresAt };
}

// ----------------------------------------------------------------------------
// 5. HTTP REQUEST / RESPONSE HELPERS (JSON, CSV, STATIC FILES)
// ----------------------------------------------------------------------------

// [SERVER_ROUTING] Sends a JSON API response with security headers and no-store caching.
function sendJson(req, res, statusCode, payload, extraHeaders = {}) {
  // [SERVER_ROUTING] Merges API security headers, UTF-8 JSON content type, no-store caching, and any caller-supplied headers.
  const headers = {
    ...buildSecurityHeaders(req, { isApi: true }),
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...extraHeaders,
  };
  // [SERVER_ROUTING] Writes the HTTP status code and headers to the response stream.
  res.writeHead(statusCode, headers);
  // [SERVER_ROUTING] Serializes the JavaScript payload to JSON and ends the HTTP response.
  res.end(JSON.stringify(payload));
}

// [SEARCH: READ-JSON] Reads the incoming request body and parses it as a JSON object.
// [SERVER_ROUTING] Streams and parses an incoming JSON request body while enforcing the maximum payload size limit.
function readJsonBody(req) {
  // [SERVER_ROUTING] Wraps Node's stream events in a Promise that resolves to the parsed JSON object.
  return new Promise((resolve, reject) => {
    // [SERVER_ROUTING] Tracks how many bytes have been received so oversized requests can be aborted immediately.
    let size = 0;
    // [SERVER_ROUTING] Collects incoming binary chunks until the full request body finishes streaming.
    const chunks = [];

    // [SERVER_ROUTING] Accumulates each incoming data chunk and rejects the request if it exceeds MAX_BODY_BYTES.
    req.on('data', (chunk) => {
      // [SERVER_ROUTING] Adds the current chunk's byte length to the running payload total.
      size += chunk.length;
      // [SERVER_ROUTING] Rejects with HTTP 413 and terminates the connection if the request exceeds the 20 MB limit.
      if (size > MAX_BODY_BYTES) {
        // [SERVER_ROUTING] Rejects the promise with a 413 Payload Too Large HttpError.
        reject(new HttpError(413, 'Request payload is too large.'));
        // [SERVER_ROUTING] Destroys the underlying request stream to stop reading excess data.
        req.destroy();
        // [SERVER_ROUTING] Returns early so the oversized chunk is not stored in memory.
        return;
      }
      // [SERVER_ROUTING] Appends the valid chunk to the buffer array.
      chunks.push(chunk);
    });

    // [SERVER_ROUTING] Decodes and validates the collected chunks as a plain JSON object once the stream ends.
    req.on('end', () => {
      // [SERVER_ROUTING] Resolves with an empty object when the client sent no body bytes.
      if (chunks.length === 0) return resolve({});
      // [SERVER_ROUTING] Concatenates all received chunks into a trimmed UTF-8 string.
      const text = Buffer.concat(chunks).toString('utf8').trim();
      // [SERVER_ROUTING] Resolves with an empty object when the body contained only whitespace.
      if (!text) return resolve({});
      // [SERVER_ROUTING] Attempts to parse the JSON text and verify that the top-level value is a plain object.
      try {
        // [SERVER_ROUTING] Parses the raw UTF-8 request string into a JavaScript value.
        const parsed = JSON.parse(text);
        // [SERVER_ROUTING] Rejects with HTTP 400 if the parsed JSON is null, a primitive, or an array instead of an object.
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          return reject(new HttpError(400, 'Request body must be a JSON object.'));
        }
        // [SERVER_ROUTING] Resolves the promise with the validated JSON object for the route handler.
        resolve(parsed);
      } catch {
        // [SERVER_ROUTING] Rejects with HTTP 400 when the request body is malformed JSON.
        reject(new HttpError(400, 'Invalid JSON request body.'));
      }
    });

    // [SERVER_ROUTING] Rejects with HTTP 400 if the request stream encounters a network or read error.
    req.on('error', () => reject(new HttpError(400, 'Failed to read request body.')));
  });
}

// [SEARCH: CSV-EXPORT] Escapes a CSV cell and neutralizes Excel formula injection (=, +, -, @).
// [ADMIN_PRODUCTS] Sanitizes a single CSV cell value so exported admin reports render safely in Excel without formula injection.
function csvEscapeCell(value) {
  // [ADMIN_PRODUCTS] Converts nullish values to an empty string and flattens line breaks into single spaces.
  let str = String(value ?? '').replace(/\r?\n/g, ' ');
  // [ADMIN_PRODUCTS] Prefixes values starting with formula trigger characters with an apostrophe to prevent spreadsheet formula execution.
  if (/^[=+\-@\t\r]/.test(str)) {
    str = `'${str}`;
  }
  // [ADMIN_PRODUCTS] Wraps values containing quotes or commas in double quotes and escapes inner quotes per CSV rules.
  if (/[",]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  // [ADMIN_PRODUCTS] Returns the safe CSV cell string as-is when no extra quoting is required.
  return str;
}

// [ADMIN_PRODUCTS] Streams a UTF-8 CSV download with a BOM so admins can open exported spreadsheets cleanly in Excel with peso symbols intact.
function sendCsv(req, res, filename, headers, rows) {
  // [ADMIN_PRODUCTS] Builds the header row and all data rows using escaped comma-separated cells.
  const lines = [
    headers.map(csvEscapeCell).join(','),
    ...rows.map((row) => row.map(csvEscapeCell).join(',')),
  ];
  // [ADMIN_PRODUCTS] Prepends a UTF-8 BOM and joins lines with CRLF so Excel detects UTF-8 characters like the peso sign.
  const csvBody = '\uFEFF' + lines.join('\r\n') + '\r\n';
  // [ADMIN_PRODUCTS] Strips unsafe characters from the download filename to prevent header injection.
  const safeName = String(filename || 'export.csv').replace(/[^a-z0-9._-]/gi, '_');

  // [ADMIN_PRODUCTS] Sends HTTP 200 with security headers, CSV MIME type, attachment filename, and no-store caching.
  res.writeHead(200, {
    ...buildSecurityHeaders(req, { isApi: true }),
    'Content-Type': 'text/csv; charset=utf-8',
    'Content-Disposition': `attachment; filename="${safeName}"`,
    'Cache-Control': 'no-store',
  });
  // [ADMIN_PRODUCTS] Writes the complete CSV file text and finishes the HTTP response.
  res.end(csvBody);
}

// [SEARCH: STATIC-FILES] Safely sends an HTML, CSS, JS, image, or PDF file from disk.
// Blocks directory traversal (../) and sensitive files (.env, .db, .secret.js).
// [SERVER_ROUTING] Serves storefront, admin, or uploaded files from disk while blocking path traversal and hidden system files.
function serveStaticFile(req, res, baseDir, relPath, { isUpload = false, isPrivate = false } = {}) {
  // [SERVER_ROUTING] Normalizes the requested relative path and strips leading parent-directory traversal segments.
  const safeRel = path.normalize(relPath).replace(/^(\.\.[/\\])+/, '');
  // [SERVER_ROUTING] Resolves the allowed root directory to an absolute path on disk.
  const resolvedBase = path.resolve(baseDir);
  // [SERVER_ROUTING] Resolves the final requested file path inside the allowed root directory.
  const fullPath = path.resolve(resolvedBase, safeRel);

  // [SERVER_ROUTING] Blocks the request with HTTP 403 if the resolved path escapes the allowed base directory.
  if (fullPath !== resolvedBase && !fullPath.startsWith(resolvedBase + path.sep)) {
    // [SERVER_ROUTING] Writes a 403 Forbidden plain-text response with security headers.
    res.writeHead(403, { ...buildSecurityHeaders(req), 'Content-Type': 'text/plain; charset=utf-8' });
    // [SERVER_ROUTING] Ends the response body with 'Forbidden'.
    res.end('Forbidden');
    // [SERVER_ROUTING] Stops execution so no outside file is accessed.
    return;
  }

  // [SERVER_ROUTING] Extracts the lowercase filename to check against blocked secret or database extensions.
  const baseName = path.basename(fullPath).toLowerCase();
  // [SERVER_ROUTING] Hides dotfiles, SQLite databases, secret files, and .env files by returning HTTP 404.
  if (
    baseName.startsWith('.') ||
    baseName.endsWith('.db') ||
    baseName.endsWith('.secret.js') ||
    baseName.endsWith('.env')
  ) {
    // [SERVER_ROUTING] Writes a 404 Not Found plain-text response with security headers.
    res.writeHead(404, { ...buildSecurityHeaders(req), 'Content-Type': 'text/plain; charset=utf-8' });
    // [SERVER_ROUTING] Ends the response body with 'Not found'.
    res.end('Not found');
    // [SERVER_ROUTING] Stops execution without revealing that a sensitive file exists.
    return;
  }

  // [SERVER_ROUTING] Starts with the resolved path as the target file to serve.
  let target = fullPath;
  // [SERVER_ROUTING] Resolves directory requests to their index.html file when the directory exists.
  if (fs.existsSync(target) && fs.statSync(target).isDirectory()) {
    target = path.join(target, 'index.html');
  }

  // [SERVER_ROUTING] Returns HTTP 404 when the target file does not exist or is not a regular file.
  if (!fs.existsSync(target) || !fs.statSync(target).isFile()) {
    // [SERVER_ROUTING] Writes a 404 Not Found plain-text response with security headers.
    res.writeHead(404, { ...buildSecurityHeaders(req), 'Content-Type': 'text/plain; charset=utf-8' });
    // [SERVER_ROUTING] Ends the response body with 'Not found'.
    res.end('Not found');
    // [SERVER_ROUTING] Stops execution because there is no readable file to stream.
    return;
  }

  // [SERVER_ROUTING] Reads the lowercase file extension to look up the right MIME type.
  const ext = path.extname(target).toLowerCase();
  // [SERVER_ROUTING] Detects uploaded PDF files so they receive PDF-specific CSP and inline disposition headers.
  const isPdfUpload = isUpload && ext === '.pdf';
  // [SERVER_ROUTING] Chooses strict no-store caching for private files, one-hour caching for uploads, and no-cache for site assets.
  const cacheControl = isPrivate
    ? 'private, no-store'
    : isUpload
      ? 'public, max-age=3600'
      : 'no-cache';

  // [SERVER_ROUTING] Assembles the response headers with security policies, MIME type, and cache rules.
  const headers = {
    ...buildSecurityHeaders(req, { isUpload, isPdfUpload }),
    'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
    'Cache-Control': cacheControl,
  };
  // [SERVER_ROUTING] Sets a safe inline Content-Disposition filename so uploaded PDFs open cleanly in the browser.
  if (isPdfUpload) {
    headers['Content-Disposition'] = `inline; filename="${path.basename(target).replace(/[^a-zA-Z0-9._-]/g, '_')}"`;
  }

  // [SERVER_ROUTING] Sends HTTP 200 with the computed file headers.
  res.writeHead(200, headers);
  // [SERVER_ROUTING] Streams the file directly from disk to the HTTP response without buffering the whole file in memory.
  fs.createReadStream(target).pipe(res);
}

// ----------------------------------------------------------------------------
// 6. INPUT CLEANING, PAGINATION & STOREFRONT HELPERS
// ----------------------------------------------------------------------------

// [SEARCH: INPUT-VALIDATION] Trims text and enforces required / minLen / maxLen rules.
// [SERVER_ROUTING] Trims and validates user or admin text inputs against required, minimum length, and maximum length rules.
function cleanText(value, maxLen, fieldLabel, { required = false, minLen = 0 } = {}) {
  // [SERVER_ROUTING] Converts nullish input to an empty string and trims leading and trailing whitespace.
  const str = String(value ?? '').trim();
  // [SERVER_ROUTING] Throws a 400 validation error when a required field is left blank.
  if (required && !str) {
    throw new HttpError(400, `${fieldLabel} is required.`);
  }
  // [SERVER_ROUTING] Throws a 400 validation error when a non-empty input is shorter than the minimum length.
  if (str && minLen > 0 && str.length < minLen) {
    throw new HttpError(400, `${fieldLabel} must be at least ${minLen} characters.`);
  }
  // [SERVER_ROUTING] Throws a 400 validation error when the input exceeds the maximum allowed character length.
  if (str.length > maxLen) {
    throw new HttpError(400, `${fieldLabel} must be at most ${maxLen} characters.`);
  }
  // [SERVER_ROUTING] Returns the cleaned and validated text string.
  return str;
}

// [SERVER_ROUTING] Normalizes and validates an email address submitted by a customer or administrator.
function cleanEmail(value, { required = true } = {}) {
  // [SERVER_ROUTING] Trims the email input, enforces the 160-character limit, and converts it to lowercase.
  const email = cleanText(value, 160, 'Email address', { required }).toLowerCase();
  // [SERVER_ROUTING] Throws a 400 validation error if a provided email does not match the email format regex.
  if (email && !EMAIL_RE.test(email)) {
    throw new HttpError(400, 'Please provide a valid email address.');
  }
  // [SERVER_ROUTING] Returns the validated lowercase email address.
  return email;
}

// [SEARCH: PRODUCT-COLORS] Cleans and deduplicates up to 20 color names for a product.
// [ADMIN_PRODUCTS] Normalizes and deduplicates product color options submitted by an admin so storefront color swatches stay tidy.
function cleanColors(rawColors) {
  // [ADMIN_PRODUCTS] Starts with an empty list to hold the incoming color entries.
  let list = [];
  // [ADMIN_PRODUCTS] Accepts either an array of colors or a comma-separated string of color names.
  if (Array.isArray(rawColors)) list = rawColors;
  else if (typeof rawColors === 'string') list = rawColors.split(',');

  // [ADMIN_PRODUCTS] Tracks lowercase color keys already added so duplicate colors with different casing are skipped.
  const seen = new Set();
  // [ADMIN_PRODUCTS] Collects the final cleaned list of unique color names.
  const cleaned = [];
  // [ADMIN_PRODUCTS] Loops through each raw color entry to trim, deduplicate, and cap the list.
  for (const item of list) {
    // [ADMIN_PRODUCTS] Trims whitespace from the color name and truncates it to 40 characters.
    const val = String(item ?? '').trim().slice(0, 40);
    // [ADMIN_PRODUCTS] Skips blank color entries.
    if (!val) continue;
    // [ADMIN_PRODUCTS] Lowercases the color name so deduplication is case-insensitive.
    const key = val.toLowerCase();
    // [ADMIN_PRODUCTS] Skips any color that was already included in the list.
    if (seen.has(key)) continue;
    // [ADMIN_PRODUCTS] Records the lowercase color key as seen.
    seen.add(key);
    // [ADMIN_PRODUCTS] Adds the cleaned color name to the output array.
    cleaned.push(val);
    // [ADMIN_PRODUCTS] Stops processing once 20 unique colors have been collected.
    if (cleaned.length >= 20) break;
  }
  // [ADMIN_PRODUCTS] Returns the deduplicated array of product color names.
  return cleaned;
}

// [ADMIN_PRODUCTS] Defines the allowlisted technical specification keys an admin can store on a product.
const ALLOWED_SPEC_KEYS = [
  'brand', 'model', 'ram', 'storage', 'display', 'battery', 'camera',
  'processor', 'graphics', 'os', 'driver', 'anc', 'connectivity',
  'batteryLife', 'chargingPort', 'waterResistance', 'wattage', 'ports',
  'protocol', 'cableIncluded', 'compatibility', 'capacity', 'outputWattage',
  'inputPort', 'weight', 'material', 'dimensions', 'color', 'warranty',
];

// [ADMIN_PRODUCTS] Filters and validates a product's technical specifications object so only recognized spec keys are saved.
function cleanSpecs(rawSpecs) {
  // [ADMIN_PRODUCTS] Returns an empty object when the provided specs value is missing or not a plain object.
  if (!rawSpecs || typeof rawSpecs !== 'object' || Array.isArray(rawSpecs)) return {};
  // [ADMIN_PRODUCTS] Initializes the sanitized specification key-value map.
  const result = {};
  // [ADMIN_PRODUCTS] Checks every allowlisted specification key against the submitted specs payload.
  for (const key of ALLOWED_SPEC_KEYS) {
    // [ADMIN_PRODUCTS] Processes the specification only when the admin supplied a non-null value for that key.
    if (rawSpecs[key] !== undefined && rawSpecs[key] !== null) {
      // [ADMIN_PRODUCTS] Trims the specification text and enforces a 120-character maximum length.
      const val = cleanText(rawSpecs[key], 120, `Specification "${key}"`);
      // [ADMIN_PRODUCTS] Stores the cleaned specification value only if it is non-empty.
      if (val) result[key] = val;
    }
  }
  // [ADMIN_PRODUCTS] Returns the cleaned dictionary of allowed technical specifications.
  return result;
}

// [SEARCH: PAGINATION] Reads ?page= and ?limit= from URL query parameters safely.
// [SERVER_ROUTING] Parses and clamps page and limit URL query parameters so list endpoints stay fast and safe.
function parsePagination(searchParams, { defaultLimit = 10, maxLimit = 100 } = {}) {
  // [SERVER_ROUTING] Checks whether the caller explicitly supplied a page or limit query parameter.
  const hasExplicit = searchParams.has('page') || searchParams.has('limit');
  // [SERVER_ROUTING] Converts the requested page query parameter into a number.
  const rawPage = Number(searchParams.get('page'));
  // [SERVER_ROUTING] Converts the requested limit query parameter into a number.
  const rawLimit = Number(searchParams.get('limit'));
  // [SERVER_ROUTING] Ensures the page number is a positive integer, defaulting to page 1.
  const page = Number.isFinite(rawPage) && rawPage >= 1 ? Math.floor(rawPage) : 1;
  // [SERVER_ROUTING] Clamps the page size between 1 and maxLimit, falling back to defaultLimit when invalid.
  const limit = Number.isFinite(rawLimit) && rawLimit >= 1
    ? Math.min(maxLimit, Math.floor(rawLimit))
    : defaultLimit;
  // [SERVER_ROUTING] Returns the explicit flag along with the sanitized page number and row limit.
  return { hasExplicit, page, limit };
}

// [SERVER_ROUTING] Runs a reusable count and paginated SQL query for admin list tables like Products, Orders, Customers, and Inquiries.
function runPaginatedQuery({
  table,
  whereSql = '',
  params = [],
  orderCol = 'datetime(created_at)',
  dir = 'DESC',
  paged,
  serialize,
  forceLimit = false,
}) {
  // [SERVER_ROUTING] Counts the total number of matching rows in SQLite so the UI knows how many pages exist.
  const total = Number(db.prepare(`SELECT COUNT(*) AS count FROM ${table} ${whereSql}`).get(...params)?.count) || 0;
  // [SERVER_ROUTING] Calculates the total page count, guaranteeing at least 1 page even when the table is empty.
  const totalPages = Math.max(1, Math.ceil(total / paged.limit));
  // [SERVER_ROUTING] Clamps the requested page number so it never exceeds the last available page.
  const safePage = Math.min(paged.page, totalPages);
  // [SERVER_ROUTING] Computes the SQL row offset for the clamped page number.
  const offset = (safePage - 1) * paged.limit;

  // [SERVER_ROUTING] Decides whether to apply SQL LIMIT and OFFSET based on forceLimit or explicit query parameters.
  const useLimit = forceLimit || paged.hasExplicit;
  // [SERVER_ROUTING] Builds the sorted SQL SELECT statement with or without LIMIT and OFFSET clauses.
  const sql = useLimit
    ? `SELECT * FROM ${table} ${whereSql} ORDER BY ${orderCol} ${dir}, datetime(created_at) DESC LIMIT ? OFFSET ?`
    : `SELECT * FROM ${table} ${whereSql} ORDER BY ${orderCol} ${dir}, datetime(created_at) DESC`;
  // [SERVER_ROUTING] Appends the limit and offset bind values to the SQL parameter list when pagination is active.
  const queryParams = useLimit ? [...params, paged.limit, offset] : params;

  // [SERVER_ROUTING] Executes the query in SQLite and transforms every database row through the serializer function.
  const items = db.prepare(sql).all(...queryParams).map(serialize);

  // [SERVER_ROUTING] Returns the serialized items alongside pagination metadata for the frontend table controls.
  return {
    items,
    pagination: {
      page: useLimit ? safePage : 1,
      limit: useLimit ? paged.limit : Math.max(items.length, 1),
      total,
      totalPages: useLimit ? totalPages : 1,
    },
  };
}

// [SEARCH: VISIT-TRACKING] Records 1 unique storefront visit per browser per day (ignores bots).
// [VISIT_TRACKING] Logs one anonymized daily visit per real customer browser so the admin dashboard can track storefront traffic.
function recordStorefrontVisit(req, page = '/') {
  // [VISIT_TRACKING] Wraps visit logging in a try-catch so analytics errors never interrupt storefront page loading.
  try {
    // [VISIT_TRACKING] Reads the browser's User-Agent header and caps it at 200 characters.
    const userAgent = String(req.headers['user-agent'] || '').slice(0, 200);
    // [VISIT_TRACKING] Skips logging when the User-Agent is missing or belongs to an automated bot, crawler, or CLI client.
    if (
      !userAgent ||
      /(bot|crawler|spider|slurp|bingpreview|facebookexternalhit|headless|lighthouse|curl|wget|python-requests|postman)/i.test(userAgent)
    ) {
      return;
    }
    // [VISIT_TRACKING] Formats today's local date key so unique visits are counted once per day.
    const visitDate = getLocalDateKey();
    // [VISIT_TRACKING] Hashes the visitor's IP address and User-Agent together to identify unique browsers without storing raw IPs.
    const visitorHash = hashToken(`${getClientIp(req)}|${userAgent}`);
    // [VISIT_TRACKING] Sanitizes and truncates the visited page path to at most 120 characters, defaulting to '/'.
    const safePage = String(page || '/').trim().slice(0, 120) || '/';

    // [VISIT_TRACKING] Inserts the daily visit record into SQLite and silently ignores duplicate visits for the same browser today.
    db.prepare(
      'INSERT OR IGNORE INTO site_visits (visitor_hash, visit_date, page, created_at) VALUES (?, ?, ?, ?)'
    ).run(visitorHash, visitDate, safePage, new Date().toISOString());
  } catch {
    // [VISIT_TRACKING] Ignores any unexpected database error so storefront page rendering is never blocked by visit logging.
  }
}

// [SEARCH: PROMO-CALC] Checks if a promo code is active and applies to the customer's cart items,
// then calculates either Free Shipping, a Percentage discount (e.g. "20% off"), or a Flat discount (e.g. "₱500").
// [PROMOTIONS] Validates a customer's promo code against active promotions and cart items, then calculates the exact peso discount.
function evaluatePromotionForOrder(rawCode, itemLines, subtotal, shipping) {
  // [PROMOTIONS] Trims, enforces a 30-character limit on, and uppercases the entered promo code.
  const code = cleanText(rawCode, 30, 'Promo code').toUpperCase();
  // [PROMOTIONS] Returns null immediately when the customer did not enter a promo code.
  if (!code) return null;

  // [PROMOTIONS] Looks up the matching promotion record in SQLite using case-insensitive code matching.
  const promo = db.prepare('SELECT * FROM promotions WHERE UPPER(code) = UPPER(?)').get(code);
  // [PROMOTIONS] Throws a 400 error if no promotion exists with the entered code.
  if (!promo) throw new HttpError(400, `Promo code "${code}" is invalid.`);
  // [PROMOTIONS] Throws a 400 error if the promotion is scheduled for a future start date.
  if (promo.status === 'Scheduled') throw new HttpError(400, `Promo code "${promo.code}" is not active yet.`);
  // [PROMOTIONS] Throws a 400 error if the promotion is no longer active.
  if (promo.status !== 'Active') throw new HttpError(400, `Promo code "${promo.code}" has expired.`);

  // [PROMOTIONS] Normalizes the promotion's scope text to lowercase to check whether it applies to specific items or the whole store.
  const scopeRaw = String(promo.scope || '').trim().toLowerCase();
  // [PROMOTIONS] Marks the promotion as storewide if its scope is blank or matches a storewide keyword like 'all products'.
  const isStorewide =
    !scopeRaw || /^(all|all products|all items|storewide|everything|any|entire store)$/i.test(scopeRaw);

  // [PROMOTIONS] Initializes the eligible discountable amount to the full cart subtotal for storewide promotions.
  let eligibleSubtotal = Number(subtotal) || 0;
  // [PROMOTIONS] Restricts the eligible subtotal to matching cart lines when the promotion only targets specific categories or products.
  if (!isStorewide) {
    // [PROMOTIONS] Splits the scope string on commas, ampersands, slashes, or 'and' and strips trailing plural 's' characters.
    const scopeTokens = scopeRaw
      .split(/[,&/]|\band\b/i)
      .map((t) => t.trim().replace(/s$/, ''))
      .filter(Boolean);

    // [PROMOTIONS] Sums the line totals of only the cart items whose category or product name matches at least one scope token.
    eligibleSubtotal = (itemLines || []).reduce((sum, line) => {
      // [PROMOTIONS] Normalizes the cart item's category name and removes a trailing 's' for singular/plural matching.
      const cat = String(line.category || '').trim().toLowerCase().replace(/s$/, '');
      // [PROMOTIONS] Normalizes the cart item's product name to lowercase for substring matching.
      const name = String(line.name || '').trim().toLowerCase();
      // [PROMOTIONS] Checks whether any scope token matches the item's category or appears in its product name.
      const matches = scopeTokens.some(
        (tok) => (cat && (cat === tok || cat.includes(tok) || tok.includes(cat))) || name.includes(tok)
      );
      // [PROMOTIONS] Adds this item's line subtotal to the running eligible total when it matches the promotion scope.
      return matches ? sum + Number(line.price || 0) * Number(line.qty || 1) : sum;
    }, 0);

    // [PROMOTIONS] Rejects the promo code with HTTP 400 when none of the customer's cart items qualify under its scope.
    if (eligibleSubtotal <= 0) {
      throw new HttpError(400, `Promo code "${promo.code}" only applies to ${promo.scope}.`);
    }
  }

  // [PROMOTIONS] Reads the human-readable discount label from the promotion so it can be parsed into a peso amount.
  const discountText = String(promo.discount || '').trim();
  // [PROMOTIONS] Initializes the calculated peso discount to zero before parsing the discount rule.
  let discountAmount = 0;

  // [PROMOTIONS] Applies a free-shipping discount when the promo label mentions free shipping, otherwise parses percentage or flat discounts.
  if (/free\s*ship/i.test(discountText)) {
    // [PROMOTIONS] Sets the discount equal to the order's shipping fee (clamped to at least zero).
    discountAmount = Math.max(0, Number(shipping) || 0);
  } else {
    // [PROMOTIONS] Searches the discount label for a percentage value such as '20%'.
    const pctMatch = discountText.match(/(\d+(?:\.\d+)?)\s*%/);
    // [PROMOTIONS] Calculates a percentage discount on the eligible subtotal when a percent sign is found, otherwise checks for a flat amount.
    if (pctMatch) {
      // [PROMOTIONS] Clamps the parsed percentage between 0 and 100 percent.
      const pct = Math.max(0, Math.min(100, Number(pctMatch[1]) || 0));
      // [PROMOTIONS] Computes the percentage discount on eligible items rounded to two decimal places.
      discountAmount = Math.round(eligibleSubtotal * (pct / 100) * 100) / 100;
    } else {
      // [PROMOTIONS] Searches the discount label for a flat peso number such as '500' or '1,000'.
      const flatMatch = discountText.match(/(\d[\d,]*(?:\.\d+)?)/);
      // [PROMOTIONS] Applies the flat peso discount when found, capped so it never exceeds the eligible subtotal.
      if (flatMatch) {
        // [PROMOTIONS] Parses the matched flat discount string after stripping thousands commas.
        const flat = Number(flatMatch[1].replace(/,/g, '')) || 0;
        // [PROMOTIONS] Caps the flat discount between zero and the eligible items subtotal.
        discountAmount = Math.min(eligibleSubtotal, Math.max(0, flat));
      }
    }
  }

  // [PROMOTIONS] Ensures the final rounded discount is never negative and never exceeds the order subtotal plus shipping.
  discountAmount = Math.min(subtotal + shipping, Math.max(0, Math.round(discountAmount * 100) / 100));

  // [PROMOTIONS] Returns the validated promotion summary and exact peso discount for checkout or order creation.
  return {
    code: promo.code,
    name: promo.name,
    discountLabel: promo.discount,
    scope: promo.scope || 'all products',
    discountAmount,
  };
}

// [SEARCH: PUBLIC-PRODUCTS-QUERY] Fetches all visible storefront products (hiding hidden categories)
// and applies optional ?category=, ?q=, ?inStock=, ?maxPrice=, ?featured=, ?sort=, ?limit= filters.
// [STOREFRONT_CATALOG] Loads all customer-visible storefront products from SQLite and applies search, filter, sort, and limit options.
function queryPublicProducts(searchParams) {
  // [STOREFRONT_CATALOG] Queries published or out-of-stock storefront products while excluding any belonging to hidden categories.
  const rows = db
    .prepare(
      `SELECT p.* FROM products p
       LEFT JOIN categories c ON LOWER(c.name) = LOWER(p.category)
       WHERE p.show_on_website = 1
         AND p.visibility_status IN ('Published', 'Out of Stock')
         AND (c.id IS NULL OR c.visibility != 'Hidden from shop')
       ORDER BY datetime(p.created_at) DESC`
    )
    .all();

  // [STOREFRONT_CATALOG] Serializes raw SQLite product rows into clean public storefront product objects.
  let items = rows.map(serializePublicProduct);

  // [STOREFRONT_CATALOG] Reads and normalizes the optional category query parameter, capped at 80 characters.
  const category = (searchParams.get('category') || '').trim().toLowerCase().slice(0, 80);
  // [STOREFRONT_CATALOG] Filters the catalog to products matching the requested category name, slug, or pluralized name.
  if (category && category !== 'all') {
    items = items.filter(
      (p) =>
        p.category.toLowerCase() === category ||
        p.categorySlug === category ||
        p.category.toLowerCase() + 's' === category
    );
  }

  // [STOREFRONT_CATALOG] Reads and normalizes the optional search keyword from ?q= or ?search=, capped at 120 characters.
  const q = (searchParams.get('q') || searchParams.get('search') || '').trim().toLowerCase().slice(0, 120);
  // [STOREFRONT_CATALOG] Filters products to those whose name, brand, category, or description contains the search query.
  if (q) {
    items = items.filter(
      (p) =>
        p.name.toLowerCase().includes(q) ||
        p.brand.toLowerCase().includes(q) ||
        p.category.toLowerCase().includes(q) ||
        p.description.toLowerCase().includes(q)
    );
  }

  // [STOREFRONT_CATALOG] Keeps only in-stock products when the customer enables the inStock filter.
  if (searchParams.get('inStock') === 'true' || searchParams.get('inStock') === '1') {
    items = items.filter((p) => p.inStock);
  }

  // [STOREFRONT_CATALOG] Reads the optional maximum price filter from the URL query string.
  const maxPriceParam = searchParams.get('maxPrice');
  // [STOREFRONT_CATALOG] Filters products by maximum price when maxPrice is a valid non-negative number.
  if (maxPriceParam !== null && maxPriceParam !== '' && Number.isFinite(Number(maxPriceParam))) {
    // [STOREFRONT_CATALOG] Converts the validated maxPrice query string into a numeric threshold.
    const maxPrice = Number(maxPriceParam);
    // [STOREFRONT_CATALOG] Keeps only products priced at or below the customer's maximum budget.
    if (maxPrice >= 0) items = items.filter((p) => p.price <= maxPrice);
  }

  // [STOREFRONT_CATALOG] Keeps only featured products when the storefront requests the featured showcase list.
  if (searchParams.get('featured') === 'true' || searchParams.get('featured') === '1') {
    items = items.filter((p) => p.featured);
  }

  // [STOREFRONT_CATALOG] Reads the requested sort order, defaulting to newest products first.
  const sort = (searchParams.get('sort') || 'newest').trim().toLowerCase();
  // [STOREFRONT_CATALOG] Sorts the matching products by lowest price, highest price, best-selling count, or newest creation date.
  if (sort === 'price-low') items.sort((a, b) => a.price - b.price);
  else if (sort === 'price-high') items.sort((a, b) => b.price - a.price);
  else if (sort === 'best-selling') items.sort((a, b) => b.sales - a.sales || new Date(b.createdAt) - new Date(a.createdAt));
  else items.sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));

  // [STOREFRONT_CATALOG] Parses the optional limit query parameter as a number.
  const limitParam = Number(searchParams.get('limit'));
  // [STOREFRONT_CATALOG] Slices the returned product array to the requested limit, capped at 100 items.
  if (Number.isFinite(limitParam) && limitParam > 0) {
    items = items.slice(0, Math.min(100, Math.floor(limitParam)));
  }

  // [STOREFRONT_CATALOG] Returns the final filtered, sorted, and limited storefront product list.
  return items;
}

// [SERVER_ROUTING] Exports all shared configuration constants, security utilities, and domain helpers for the server and route modules.
module.exports = {
  PORT,
  HOST,
  IS_PROD,
  SESSION_TTL_HOURS,
  SESSION_IDLE_MINUTES,
  SESSION_COOKIE_NAME,
  MAX_FAILED_LOGINS,
  LOCKOUT_MINUTES,
  PROTECTED_ADMIN_HTML,
  ALLOWED_DELIVERY_STATUSES,
  ALLOWED_PICKUP_STATUSES,
  ALLOWED_ORDER_STATUSES,
  ALLOWED_PAYMENT_STATUSES,
  ALLOWED_PAYMENT_METHODS,
  ALLOWED_VISIBILITY_STATUSES,
  ALLOWED_CATEGORY_STOCK,
  ALLOWED_CATEGORY_VISIBILITY,
  ALLOWED_PROMO_STATUSES,
  ALLOWED_INQUIRY_STATUSES,
  EMAIL_RE,
  PHONE_RE,
  checkRateLimit,
  getClientIp,
  getLocalDateKey,
  getPublicBaseUrl,
  buildOrderTrackingUrl,
  getAllowedCorsOrigin,
  verifyTrustedOrigin,
  buildSecurityHeaders,
  buildSessionCookie,
  buildClearSessionCookie,
  authenticateAdmin,
  requireAdmin,
  createAdminSession,
  sendJson,
  readJsonBody,
  sendCsv,
  serveStaticFile,
  cleanText,
  cleanEmail,
  cleanColors,
  cleanSpecs,
  parsePagination,
  runPaginatedQuery,
  recordStorefrontVisit,
  evaluatePromotionForOrder,
  queryPublicProducts,
};
