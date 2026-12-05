// ============================================================================
// FILE: backend/routes/auth.js
// WHAT IT DOES:
//   Handles all Admin login & account recovery endpoints:
//   - POST /api/auth/login            -> Checks password, enforces lockout, sets cookie
//   - GET  /api/auth/me               -> Returns currently logged-in admin + CSRF token
//   - POST /api/auth/logout           -> Deletes session from SQLite and clears cookie
//   - POST /api/auth/forgot-password  -> Emails a 15-minute password reset link
//   - POST /api/auth/forgot-username  -> Emails the admin their username
//   - POST /api/auth/reset-password   -> Resets password using the emailed token
//
// SEARCH TAGS:
//   [SEARCH: ROUTE-LOGIN]     [SEARCH: ROUTE-LOGOUT]    [SEARCH: ROUTE-AUTH-ME]
//   [SEARCH: ROUTE-FORGOT-PW] [SEARCH: ROUTE-RESET-PW]
// ============================================================================

'use strict';

const crypto = require('node:crypto');
const {
  db,
  HttpError,
  hashPassword,
  verifyPassword,
  safeEqual,
  hashToken,
  runInTransaction,
  serializeAdmin,
} = require('../db');
const {
  SESSION_TTL_HOURS,
  MAX_FAILED_LOGINS,
  LOCKOUT_MINUTES,
  EMAIL_RE,
  checkRateLimit,
  getClientIp,
  getPublicBaseUrl,
  verifyTrustedOrigin,
  buildSessionCookie,
  buildClearSessionCookie,
  authenticateAdmin,
  requireAdmin,
  createAdminSession,
  sendJson,
  readJsonBody,
  cleanText,
  cleanEmail,
} = require('../helpers');
const { sendPasswordResetEmail, sendUsernameReminderEmail } = require('../mailer');

// [SEARCH: ADMIN-RECOVERY-LOOKUP] Finds the matching admin account and deliverable email
// address for password reset and username reminder requests.
// [ACCOUNT_RECOVERY] Looks up an admin account by email and picks a real email address where recovery messages can be delivered.
function findAdminForRecovery(email) {
  // [ACCOUNT_RECOVERY] Cleans the submitted email by trimming spaces and converting it to lowercase.
  const normalized = String(email || '').trim().toLowerCase();
  // [ACCOUNT_RECOVERY] Stops immediately and returns null when no email address was provided.
  if (!normalized) return null;

  // [ACCOUNT_RECOVERY] Defines a helper check that verifies an address matches email format and is not a local placeholder domain.
  const isDeliverableEmail = (addr) =>
    Boolean(addr && EMAIL_RE.test(addr) && !addr.toLowerCase().endsWith('.local'));

  // [ACCOUNT_RECOVERY] Collects configured fallback admin email addresses from environment variables that are deliverable.
  const envCandidates = [
    String(process.env.ADMIN_EMAIL || '').trim().toLowerCase(),
    String(process.env.ADMIN_NOTIFY_EMAIL || '').trim().toLowerCase(),
  ].filter(isDeliverableEmail);

  // [ACCOUNT_RECOVERY] Searches the admins table for an account matching the submitted email address.
  let adminRow = db
    .prepare('SELECT id, full_name, username, email FROM admins WHERE LOWER(email) = LOWER(?)')
    .get(normalized);

  // [ACCOUNT_RECOVERY] Falls back to the primary admin account when the submitted email matches a configured environment admin email.
  if (!adminRow && envCandidates.includes(normalized)) {
    // [ACCOUNT_RECOVERY] Fetches the main ADM-1 account or the oldest admin record from the database.
    const primaryAdmin =
      db.prepare("SELECT id, full_name, username, email FROM admins WHERE id = 'ADM-1'").get() ||
      db.prepare('SELECT id, full_name, username, email FROM admins ORDER BY created_at ASC LIMIT 1').get();
    // [ACCOUNT_RECOVERY] Accepts the primary admin record only if its stored database email is a non-deliverable local placeholder.
    if (primaryAdmin && String(primaryAdmin.email || '').toLowerCase().endsWith('.local')) {
      // [ACCOUNT_RECOVERY] Assigns the primary admin record as the target account for recovery.
      adminRow = primaryAdmin;
    }
  }

  // [ACCOUNT_RECOVERY] Returns null when no matching admin account exists in the database.
  if (!adminRow) return null;

  // [ACCOUNT_RECOVERY] Normalizes the email address currently saved on the admin record.
  const storedEmail = String(adminRow.email || '').trim().toLowerCase();
  // [ACCOUNT_RECOVERY] Sets the stored admin email as the default destination for the recovery email.
  let recipientEmail = storedEmail;
  // [ACCOUNT_RECOVERY] Replaces the destination email when the stored address cannot receive real mail.
  if (!isDeliverableEmail(recipientEmail)) {
    // [ACCOUNT_RECOVERY] Picks the submitted email, the first configured admin email, or the SMTP user address as a deliverable fallback.
    recipientEmail =
      (isDeliverableEmail(normalized) ? normalized : '') ||
      envCandidates[0] ||
      String(process.env.SMTP_USER || '').trim().toLowerCase();
  }

  // [ACCOUNT_RECOVERY] Returns both the matched admin record and the verified recipient email address.
  return { adminRow, recipientEmail };
}

// [SERVER_ROUTING] Routes incoming admin authentication and account recovery API requests to their matching handler.
async function handleAuthRoutes(req, res, method, pathname) {
  // --------------------------------------------------------------------------
  // [SEARCH: ROUTE-LOGIN] POST /api/auth/login
  // Verifies username/email + password, locks account after 5 failed tries,
  // creates a session in SQLite, and sets an HttpOnly login cookie.
  // --------------------------------------------------------------------------
  // [ADMIN_LOGIN] Handles admin sign-in by validating credentials, enforcing brute-force lockouts, and starting a secure cookie session.
  if (method === 'POST' && pathname === '/api/auth/login') {
    // [ADMIN_LOGIN] Verifies that the login request comes from a trusted website origin.
    verifyTrustedOrigin(req);

    // [ADMIN_LOGIN] Checks the per-IP rate limit allowing at most 15 login attempts every 15 minutes.
    const limit = checkRateLimit(`login:ip:${getClientIp(req)}`, 15, 15 * 60 * 1000);
    // [ADMIN_LOGIN] Blocks the request when this IP address has exceeded the login attempt limit.
    if (!limit.allowed) {
      // [ADMIN_LOGIN] Returns HTTP 429 with a Retry-After header telling the browser how long to wait.
      sendJson(
        req,
        res,
        429,
        { message: 'Too many login attempts. Please wait and try again.' },
        { 'Retry-After': String(limit.retryAfterSec) }
      );
      // [ADMIN_LOGIN] Marks this route as handled after sending the rate-limit response.
      return true;
    }

    // [ADMIN_LOGIN] Reads and parses the JSON login payload from the request body.
    const body = await readJsonBody(req);
    // [ADMIN_LOGIN] Extracts and validates the required username or email identifier from the request body.
    const identifier = cleanText(body.identifier ?? body.email ?? body.username, 160, 'Username or email', {
      required: true,
    });
    // [ADMIN_LOGIN] Reads the submitted password as a plain string.
    const password = String(body.password ?? '');
    // [ADMIN_LOGIN] Checks whether the admin selected the stay-signed-in remember option.
    const remember = Boolean(body.remember);

    // [ADMIN_LOGIN] Rejects missing or excessively long passwords before checking the database.
    if (!password || password.length > 200) {
      // [ADMIN_LOGIN] Throws an HTTP 400 validation error asking the admin to enter a password.
      throw new HttpError(400, 'Please enter your password.');
    }

    // [ADMIN_LOGIN] Looks up the admin account in SQLite using either the username or email case-insensitively.
    const adminRow = db
      .prepare('SELECT * FROM admins WHERE LOWER(username) = LOWER(?) OR LOWER(email) = LOWER(?)')
      .get(identifier, identifier);

    // [ADMIN_LOGIN] Captures the current timestamp in milliseconds for lockout calculations.
    const nowMs = Date.now();
    // [ADMIN_LOGIN] Formats the current timestamp as an ISO string for database comparisons and updates.
    const nowIso = new Date(nowMs).toISOString();

    // [ADMIN_LOGIN] Checks whether the admin account is currently locked due to repeated failed logins.
    if (adminRow && adminRow.locked_until && adminRow.locked_until > nowIso) {
      // [ADMIN_LOGIN] Calculates the remaining lockout duration in whole seconds.
      const retrySec = Math.max(1, Math.ceil((new Date(adminRow.locked_until).getTime() - nowMs) / 1000));
      // [ADMIN_LOGIN] Returns HTTP 429 informing the admin that the account is temporarily locked.
      sendJson(
        req,
        res,
        429,
        { message: 'Account temporarily locked after repeated failed login attempts. Try again later.' },
        { 'Retry-After': String(retrySec) }
      );
      // [ADMIN_LOGIN] Marks the request as handled after rejecting the locked account.
      return true;
    }

    // [ADMIN_LOGIN] Verifies the submitted password against the stored password hash when the account exists.
    const check = adminRow ? verifyPassword(password, adminRow.password_hash) : { valid: false, needsRehash: false };

    // [ADMIN_LOGIN] Handles invalid credentials when the account is not found or the password does not match.
    if (!adminRow || !check.valid) {
      // [ADMIN_LOGIN] Updates the failed login counter only when the submitted username or email matches a real account.
      if (adminRow) {
        // [ADMIN_LOGIN] Increments the account's consecutive failed login attempt count by one.
        const nextAttempts = (Number(adminRow.failed_login_attempts) || 0) + 1;
        // [ADMIN_LOGIN] Sets a lockout expiration timestamp once failed attempts reach the maximum allowed threshold.
        const lockedUntil =
          nextAttempts >= MAX_FAILED_LOGINS
            ? new Date(nowMs + LOCKOUT_MINUTES * 60 * 1000).toISOString()
            : null;
        // [ADMIN_LOGIN] Saves the updated failed attempt count and optional lockout expiration to the database.
        db.prepare('UPDATE admins SET failed_login_attempts = ?, locked_until = ?, updated_at = ? WHERE id = ?').run(
          nextAttempts,
          lockedUntil,
          nowIso,
          adminRow.id
        );
      }
      // [ADMIN_LOGIN] Adds a brief 350-millisecond delay to slow down automated password guessing.
      await new Promise((resolve) => setTimeout(resolve, 350));
      // [ADMIN_LOGIN] Returns HTTP 401 with a generic invalid credentials error message.
      sendJson(req, res, 401, { message: 'Invalid username/email or password.' });
      // [ADMIN_LOGIN] Marks the request as handled after rejecting the failed login.
      return true;
    }

    // [ADMIN_LOGIN] Upgrades the stored password hash when the password verifier flags an older hash format.
    const nextHash = check.needsRehash ? hashPassword(password) : adminRow.password_hash;
    // [ADMIN_LOGIN] Resets failed login counters, clears any lockout, and stores the current password hash in SQLite.
    db.prepare(
      'UPDATE admins SET failed_login_attempts = 0, locked_until = NULL, password_hash = ?, updated_at = ? WHERE id = ?'
    ).run(nextHash, nowIso, adminRow.id);

    // [ADMIN_LOGIN] Checks whether this browser already holds an active admin session before creating a new one.
    const oldSession = authenticateAdmin(req);
    // [ADMIN_LOGIN] Removes the previous browser session if one exists to prevent session fixation.
    if (oldSession) {
      // [ADMIN_LOGIN] Deletes the old session token hash from the sessions table.
      db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(oldSession.tokenHash);
    }

    // [ADMIN_LOGIN] Creates a new database session and generates its session ID, CSRF token, and expiration time.
    const { rawSid, csrfToken, expiresAt } = createAdminSession(adminRow.id);
    // [ADMIN_LOGIN] Sets a persistent cookie lifetime when remember-me is checked, or uses a browser-session cookie otherwise.
    const cookieMaxAge = remember ? SESSION_TTL_HOURS * 3600 : null;

    // [ADMIN_LOGIN] Returns the authenticated admin profile, CSRF token, and HttpOnly session cookie to the browser.
    sendJson(
      req,
      res,
      200,
      {
        authenticated: true,
        expiresAt,
        csrfToken,
        user: serializeAdmin(adminRow),
      },
      { 'Set-Cookie': buildSessionCookie(req, rawSid, { maxAgeSeconds: cookieMaxAge }) }
    );
    // [ADMIN_LOGIN] Marks the login route as handled.
    return true;
  }

  // --------------------------------------------------------------------------
  // [SEARCH: ROUTE-AUTH-ME] GET /api/auth/me
  // Called when any admin page loads to check if the cookie is still valid.
  // --------------------------------------------------------------------------
  // [ADMIN_LOGIN] Verifies the active admin session cookie so admin pages know who is signed in.
  if (method === 'GET' && pathname === '/api/auth/me') {
    // [ADMIN_LOGIN] Validates the admin session cookie without requiring a CSRF header for this read-only check.
    const auth = requireAdmin(req, res, { requireCsrf: false });
    // [ADMIN_LOGIN] Stops processing when requireAdmin has already sent an unauthorized response.
    if (!auth) return true;
    // [ADMIN_LOGIN] Sends back the authentication status, current CSRF token, and safe admin profile fields.
    sendJson(req, res, 200, {
      authenticated: true,
      csrfToken: auth.csrfToken,
      user: auth.admin,
    });
    // [ADMIN_LOGIN] Marks the session check route as handled.
    return true;
  }

  // --------------------------------------------------------------------------
  // [SEARCH: ROUTE-LOGOUT] POST /api/auth/logout
  // Removes the admin session from SQLite and tells the browser to clear the cookie.
  // --------------------------------------------------------------------------
  // [ADMIN_LOGIN] Signs the admin out by deleting their database session and clearing the login cookie.
  if (method === 'POST' && pathname === '/api/auth/logout') {
    // [ADMIN_LOGIN] Confirms that the logout request comes from a trusted origin.
    verifyTrustedOrigin(req);
    // [ADMIN_LOGIN] Looks up the current admin session from the incoming cookie if one is present.
    const auth = authenticateAdmin(req);
    // [ADMIN_LOGIN] Validates the CSRF token and revokes the server-side session when an active session exists.
    if (auth) {
      // [ADMIN_LOGIN] Reads the CSRF token sent in the custom request header.
      const headerCsrf = String(req.headers['x-csrf-token'] || '');
      // [ADMIN_LOGIN] Compares the header CSRF token against the session token using a timing-safe comparison.
      if (!safeEqual(headerCsrf, auth.csrfToken)) {
        // [ADMIN_LOGIN] Rejects the logout request with HTTP 403 when the CSRF token does not match.
        sendJson(req, res, 403, { message: 'Invalid CSRF token.' });
        // [ADMIN_LOGIN] Marks the route as handled after sending the CSRF error.
        return true;
      }
      // [ADMIN_LOGIN] Deletes the active session record from the SQLite sessions table.
      db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(auth.tokenHash);
    }
    // [ADMIN_LOGIN] Returns HTTP 200 and sends an expired cookie header to clear the session in the browser.
    sendJson(req, res, 200, { ok: true }, { 'Set-Cookie': buildClearSessionCookie(req) });
    // [ADMIN_LOGIN] Marks the logout route as handled.
    return true;
  }

  // --------------------------------------------------------------------------
  // [SEARCH: ROUTE-FORGOT-PW] POST /api/auth/forgot-password
  // Creates a one-time 15-minute reset token and emails the reset link.
  // Always returns the same message so attackers cannot guess valid emails.
  // --------------------------------------------------------------------------
  // [ACCOUNT_RECOVERY] Generates a 15-minute one-time reset link and emails it to the admin when they forget their password.
  if (method === 'POST' && pathname === '/api/auth/forgot-password') {
    // [ACCOUNT_RECOVERY] Verifies that the password recovery request originates from a trusted domain.
    verifyTrustedOrigin(req);
    // [ACCOUNT_RECOVERY] Limits password reset requests to 5 attempts per IP address every 15 minutes.
    const limit = checkRateLimit(`forgot-pw:${getClientIp(req)}`, 5, 15 * 60 * 1000);
    // [ACCOUNT_RECOVERY] Blocks the request when this IP address has submitted too many recovery attempts.
    if (!limit.allowed) {
      // [ACCOUNT_RECOVERY] Returns HTTP 429 with a Retry-After header instructing the user to wait.
      sendJson(
        req,
        res,
        429,
        { message: 'Too many recovery requests. Please wait and try again.' },
        { 'Retry-After': String(limit.retryAfterSec) }
      );
      // [ACCOUNT_RECOVERY] Marks the route as handled after sending the rate-limit response.
      return true;
    }

    // [ACCOUNT_RECOVERY] Parses the JSON request body containing the submitted recovery email.
    const body = await readJsonBody(req);
    // [ACCOUNT_RECOVERY] Validates and normalizes the required email address from the request body.
    const email = cleanEmail(body.email, { required: true });
    // [ACCOUNT_RECOVERY] Finds the matching admin account and deliverable destination email address.
    const recovery = findAdminForRecovery(email);

    // [ACCOUNT_RECOVERY] Creates a reset token and sends the email only when a valid account and recipient address are found.
    if (recovery && recovery.recipientEmail) {
      // [ACCOUNT_RECOVERY] Unpacks the matched admin record and deliverable recipient email.
      const { adminRow, recipientEmail } = recovery;
      // [ACCOUNT_RECOVERY] Records the current time in milliseconds to calculate token expiration.
      const nowMs = Date.now();
      // [ACCOUNT_RECOVERY] Converts the current timestamp into an ISO string for database storage.
      const nowIso = new Date(nowMs).toISOString();
      // [ACCOUNT_RECOVERY] Sets the password reset link lifetime to 15 minutes.
      const expiresMinutes = 15;
      // [ACCOUNT_RECOVERY] Computes the exact ISO expiration timestamp 15 minutes from now.
      const expiresAt = new Date(nowMs + expiresMinutes * 60 * 1000).toISOString();
      // [ACCOUNT_RECOVERY] Generates a cryptographically random 64-character hex reset token.
      const rawToken = crypto.randomBytes(32).toString('hex');
      // [ACCOUNT_RECOVERY] Hashes the raw token so only the digest is stored in SQLite.
      const tokenHash = hashToken(rawToken);

      // [ACCOUNT_RECOVERY] Removes expired reset tokens and any previous unused tokens for this admin.
      db.prepare('DELETE FROM password_reset_tokens WHERE expires_at <= ? OR (admin_id = ? AND used_at IS NULL)').run(
        nowIso,
        adminRow.id
      );
      // [ACCOUNT_RECOVERY] Inserts the new hashed reset token and its 15-minute expiration into the database.
      db.prepare(
        'INSERT INTO password_reset_tokens (token_hash, admin_id, expires_at, used_at, created_at) VALUES (?, ?, ?, NULL, ?)'
      ).run(tokenHash, adminRow.id, expiresAt, nowIso);

      // [ACCOUNT_RECOVERY] Builds the full password reset URL containing the encoded raw token.
      const resetUrl = `${getPublicBaseUrl(req)}/admin/reset-password.html?token=${encodeURIComponent(rawToken)}`;
      // [ACCOUNT_RECOVERY] Attempts to send the password reset email and handles mail delivery failures cleanly.
      try {
        // [ACCOUNT_RECOVERY] Sends the password reset email with the admin's name, reset link, and expiration time.
        const mailResult = await sendPasswordResetEmail({
          to: recipientEmail,
          fullName: adminRow.full_name,
          resetUrl,
          expiresMinutes,
        });
        // [ACCOUNT_RECOVERY] Logs whether the password reset email was delivered or recorded in local mail mode.
        console.log(
          `[NIHAYA Mail] Password reset email ${mailResult?.delivered ? 'delivered' : 'logged'} via ${mailResult?.mode || 'unknown'} to ${recipientEmail}`
        );
      } catch (err) {
        // [ACCOUNT_RECOVERY] Deletes the newly stored reset token so a failed email does not leave an active token behind.
        db.prepare('DELETE FROM password_reset_tokens WHERE token_hash = ?').run(tokenHash);
        // [ACCOUNT_RECOVERY] Logs the mail delivery failure details to the server console for troubleshooting.
        console.error(
          `[NIHAYA Mail] Password reset email failed for ${recipientEmail}:`,
          err?.message || err
        );
        // [ACCOUNT_RECOVERY] Returns HTTP 502 telling the admin that the mail server could not send the reset email.
        sendJson(req, res, 502, {
          message: 'Unable to send the password reset email right now. Please check your mail server settings and try again.',
        });
        // [ACCOUNT_RECOVERY] Marks the route as handled after returning the mail failure error.
        return true;
      }
    }

    // [ACCOUNT_RECOVERY] Always returns a neutral HTTP 200 message so callers cannot discover which emails exist.
    sendJson(req, res, 200, {
      ok: true,
      message: 'If an admin account is linked to that email, a password reset link has been sent.',
    });
    // [ACCOUNT_RECOVERY] Marks the forgot-password route as handled.
    return true;
  }

  // --------------------------------------------------------------------------
  // [SEARCH: ROUTE-FORGOT-USER] POST /api/auth/forgot-username
  // Emails the admin's login username if the email matches an account.
  // --------------------------------------------------------------------------
  // [ACCOUNT_RECOVERY] Emails the admin their login username when they submit an email linked to their account.
  if (method === 'POST' && pathname === '/api/auth/forgot-username') {
    // [ACCOUNT_RECOVERY] Verifies that the username recovery request comes from a trusted origin.
    verifyTrustedOrigin(req);
    // [ACCOUNT_RECOVERY] Enforces a rate limit of 5 username reminder requests per IP every 15 minutes.
    const limit = checkRateLimit(`forgot-user:${getClientIp(req)}`, 5, 15 * 60 * 1000);
    // [ACCOUNT_RECOVERY] Rejects the request when this IP address has exceeded the recovery rate limit.
    if (!limit.allowed) {
      // [ACCOUNT_RECOVERY] Returns HTTP 429 with a Retry-After header indicating when to retry.
      sendJson(
        req,
        res,
        429,
        { message: 'Too many recovery requests. Please wait and try again.' },
        { 'Retry-After': String(limit.retryAfterSec) }
      );
      // [ACCOUNT_RECOVERY] Marks the route as handled after returning the rate-limit response.
      return true;
    }

    // [ACCOUNT_RECOVERY] Reads and parses the JSON body containing the submitted email address.
    const body = await readJsonBody(req);
    // [ACCOUNT_RECOVERY] Validates and normalizes the required email address.
    const email = cleanEmail(body.email, { required: true });
    // [ACCOUNT_RECOVERY] Looks up the matching admin account and deliverable recipient email.
    const recovery = findAdminForRecovery(email);

    // [ACCOUNT_RECOVERY] Sends the username reminder only when a matching admin account and deliverable email exist.
    if (recovery && recovery.recipientEmail) {
      // [ACCOUNT_RECOVERY] Unpacks the matched admin record and target recipient email address.
      const { adminRow, recipientEmail } = recovery;
      // [ACCOUNT_RECOVERY] Builds the full admin login page URL to include inside the reminder email.
      const loginUrl = `${getPublicBaseUrl(req)}/admin/login.html`;
      // [ACCOUNT_RECOVERY] Attempts to send the username reminder email and catches any mail server errors.
      try {
        // [ACCOUNT_RECOVERY] Sends the reminder email containing the admin's name, username, and login link.
        const mailResult = await sendUsernameReminderEmail({
          to: recipientEmail,
          fullName: adminRow.full_name,
          username: adminRow.username,
          loginUrl,
        });
        // [ACCOUNT_RECOVERY] Logs the mail delivery status and mode to the server console.
        console.log(
          `[NIHAYA Mail] Username reminder email ${mailResult?.delivered ? 'delivered' : 'logged'} via ${mailResult?.mode || 'unknown'} to ${recipientEmail}`
        );
      } catch (err) {
        // [ACCOUNT_RECOVERY] Records the username reminder email error in the server console.
        console.error(
          `[NIHAYA Mail] Username reminder email failed for ${recipientEmail}:`,
          err?.message || err
        );
        // [ACCOUNT_RECOVERY] Returns HTTP 502 notifying the admin that the email server failed to send the reminder.
        sendJson(req, res, 502, {
          message: 'Unable to send the username reminder email right now. Please check your mail server settings and try again.',
        });
        // [ACCOUNT_RECOVERY] Marks the route as handled after returning the mail failure response.
        return true;
      }
    }

    // [ACCOUNT_RECOVERY] Returns a neutral HTTP 200 message so attackers cannot enumerate valid admin emails.
    sendJson(req, res, 200, {
      ok: true,
      message: 'If an admin account is linked to that email, your username has been sent.',
    });
    // [ACCOUNT_RECOVERY] Marks the forgot-username route as handled.
    return true;
  }

  // --------------------------------------------------------------------------
  // [SEARCH: ROUTE-RESET-PW] POST /api/auth/reset-password
  // Validates the emailed token, saves the new password hash, and logs out all old sessions.
  // --------------------------------------------------------------------------
  // [ACCOUNT_RECOVERY] Verifies a password reset token, updates the admin password, and logs out all old sessions.
  if (method === 'POST' && pathname === '/api/auth/reset-password') {
    // [ACCOUNT_RECOVERY] Ensures that the password reset submission comes from a trusted origin.
    verifyTrustedOrigin(req);
    // [ACCOUNT_RECOVERY] Limits password reset attempts to 10 requests per IP every 15 minutes.
    const limit = checkRateLimit(`reset-pw:${getClientIp(req)}`, 10, 15 * 60 * 1000);
    // [ACCOUNT_RECOVERY] Blocks the request when this IP address has exceeded the reset attempt limit.
    if (!limit.allowed) {
      // [ACCOUNT_RECOVERY] Returns HTTP 429 with a Retry-After header asking the user to wait.
      sendJson(
        req,
        res,
        429,
        { message: 'Too many password reset attempts. Please wait and try again.' },
        { 'Retry-After': String(limit.retryAfterSec) }
      );
      // [ACCOUNT_RECOVERY] Marks the route as handled after sending the rate-limit response.
      return true;
    }

    // [ACCOUNT_RECOVERY] Reads and parses the JSON body containing the reset token and new password.
    const body = await readJsonBody(req);
    // [ACCOUNT_RECOVERY] Extracts and trims the raw password reset token from the request.
    const rawToken = String(body.token || '').trim();
    // [ACCOUNT_RECOVERY] Extracts the submitted new password as a string.
    const newPassword = String(body.newPassword || '');

    // [ACCOUNT_RECOVERY] Rejects requests with a missing or malformed reset token length.
    if (!rawToken || rawToken.length < 32 || rawToken.length > 200) {
      // [ACCOUNT_RECOVERY] Throws an HTTP 400 error indicating that the reset token is invalid.
      throw new HttpError(400, 'Invalid or missing password reset token.');
    }
    // [ACCOUNT_RECOVERY] Enforces the password policy requiring between 10 and 200 characters.
    if (newPassword.length < 10 || newPassword.length > 200) {
      // [ACCOUNT_RECOVERY] Throws an HTTP 400 error when the new password length is out of range.
      throw new HttpError(400, 'New password must be between 10 and 200 characters.');
    }

    // [ACCOUNT_RECOVERY] Hashes the submitted token so it can be matched against the stored digest.
    const tokenHash = hashToken(rawToken);
    // [ACCOUNT_RECOVERY] Captures the current ISO timestamp to check expiration and stamp updates.
    const nowIso = new Date().toISOString();

    // [ACCOUNT_RECOVERY] Runs token validation, password update, and session revocation atomically inside one database transaction.
    runInTransaction(() => {
      // [ACCOUNT_RECOVERY] Fetches the matching password reset token row from SQLite.
      const tokenRow = db.prepare('SELECT * FROM password_reset_tokens WHERE token_hash = ?').get(tokenHash);
      // [ACCOUNT_RECOVERY] Rejects tokens that do not exist, were already used, or have expired.
      if (!tokenRow || tokenRow.used_at || tokenRow.expires_at <= nowIso) {
        // [ACCOUNT_RECOVERY] Throws an HTTP 400 error asking the admin to request a fresh reset link.
        throw new HttpError(400, 'This password reset link is invalid or has expired. Please request a new one.');
      }

      // [ACCOUNT_RECOVERY] Marks the reset token as used so the link cannot be replayed.
      db.prepare('UPDATE password_reset_tokens SET used_at = ? WHERE token_hash = ?').run(nowIso, tokenHash);
      // [ACCOUNT_RECOVERY] Saves the newly hashed password and clears any previous login failures or lockouts.
      db.prepare(
        'UPDATE admins SET password_hash = ?, failed_login_attempts = 0, locked_until = NULL, updated_at = ? WHERE id = ?'
      ).run(hashPassword(newPassword), nowIso, tokenRow.admin_id);
      // [ACCOUNT_RECOVERY] Revokes all active login sessions for this admin after the password change.
      db.prepare('DELETE FROM sessions WHERE admin_id = ?').run(tokenRow.admin_id);
    });

    // [ACCOUNT_RECOVERY] Returns HTTP 200 confirming that the password has been updated.
    sendJson(req, res, 200, { ok: true, message: 'Password updated successfully. You can now log in.' });
    // [ACCOUNT_RECOVERY] Marks the reset-password route as handled.
    return true;
  }

  // [SERVER_ROUTING] Returns false so the main server router can pass unmatched URLs to other route handlers.
  return false;
}

module.exports = { handleAuthRoutes };
