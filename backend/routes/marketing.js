// ============================================================================
// FILE: backend/routes/marketing.js
// WHAT IT DOES:
//   Handles Admin Marketing, Account Profile, Password, and Store Payment Settings:
//   - GET/POST    /api/marketing/promotions      -> List or create promo codes
//   - PUT/DELETE  /api/marketing/promotions/:id  -> Edit or delete a promo code
//   - GET/PUT     /api/marketing/banner          -> Read or edit homepage hero banner
//   - GET/PUT     /api/account/profile           -> View or edit admin profile + avatar
//   - PUT         /api/account/password          -> Change password & rotate sessions
//   - GET/PUT     /api/settings/payment          -> Edit QRPh, shipping fee & store pickup
//
// SEARCH TAGS:
//   [SEARCH: ADMIN-PROMOS]    [SEARCH: ADMIN-BANNER]
//   [SEARCH: ADMIN-PROFILE]   [SEARCH: ADMIN-PASSWORD]   [SEARCH: PAYMENT-SETTINGS]
// ============================================================================

'use strict';

const {
  db,
  HttpError,
  hashPassword,
  verifyPassword,
  persistUploadedFile,
  deleteUploadIfUnused,
  serializeAdmin,
  serializePromotion,
  serializeBanner,
  serializePaymentSettings,
} = require('../db');
const {
  ALLOWED_PROMO_STATUSES,
  buildSessionCookie,
  requireAdmin,
  createAdminSession,
  sendJson,
  readJsonBody,
  cleanText,
  cleanEmail,
} = require('../helpers');

// [SERVER_ROUTING] Routes incoming admin account, payment settings, promotions, and homepage banner requests to their handlers.
async function handleMarketingAndAccountRoutes(req, res, method, pathname) {
  // --------------------------------------------------------------------------
  // [SEARCH: ADMIN-PROFILE] GET & PUT /api/account/profile
  // --------------------------------------------------------------------------
  // [ADMIN_ACCOUNT] Handles viewing and updating the logged-in admin's profile details and avatar photo.
  if (pathname === '/api/account/profile') {
    // [ADMIN_ACCOUNT] Returns the currently logged-in admin's profile information for the account settings page.
    if (method === 'GET') {
      // [ADMIN_ACCOUNT] Verifies that the request comes from an authenticated admin session.
      const auth = requireAdmin(req, res);
      // [ADMIN_ACCOUNT] Stops processing when authentication fails and an error response was already sent.
      if (!auth) return true;
      // [ADMIN_ACCOUNT] Sends back the serialized admin profile data as JSON.
      sendJson(req, res, 200, auth.admin);
      // [ADMIN_ACCOUNT] Marks the profile fetch request as handled.
      return true;
    }

    // [ADMIN_ACCOUNT] Updates the logged-in admin's name, username, email, mobile number, and avatar photo.
    if (method === 'PUT') {
      // [ADMIN_ACCOUNT] Verifies both the admin session and the CSRF token before allowing profile changes.
      const auth = requireAdmin(req, res, { requireCsrf: true });
      // [ADMIN_ACCOUNT] Stops processing if the session or CSRF check failed.
      if (!auth) return true;

      // [ADMIN_ACCOUNT] Parses the JSON payload containing the updated admin profile fields.
      const body = await readJsonBody(req);
      // [ADMIN_ACCOUNT] Sanitizes and validates the required full name, defaulting to the existing value if omitted.
      const fullName = cleanText(body.fullName ?? auth.admin.fullName, 120, 'Full name', { required: true, minLen: 2 });
      // [ADMIN_ACCOUNT] Sanitizes and validates the required username with a minimum length of three characters.
      const username = cleanText(body.username ?? auth.admin.username, 60, 'Username', { required: true, minLen: 3 });
      // [ADMIN_ACCOUNT] Validates and normalizes the required admin email address.
      const email = cleanEmail(body.email ?? auth.admin.email, { required: true });
      // [ADMIN_ACCOUNT] Cleans the optional mobile phone number and limits it to 24 characters.
      const mobile = cleanText(body.mobile ?? auth.admin.mobile, 24, 'Mobile number');

      // [ADMIN_ACCOUNT] Checks whether another admin account already uses the chosen username or email.
      const conflict = db
        .prepare('SELECT id FROM admins WHERE (LOWER(username) = LOWER(?) OR LOWER(email) = LOWER(?)) AND id != ?')
        .get(username, email, auth.admin.id);
      // [ADMIN_ACCOUNT] Rejects the profile update when a duplicate username or email is found.
      if (conflict) {
        // [ADMIN_ACCOUNT] Throws an HTTP 409 conflict error telling the admin that the username or email is taken.
        throw new HttpError(409, 'That username or email is already used by another admin account.');
      }

      // [ADMIN_ACCOUNT] Saves a newly uploaded avatar image to disk or keeps the existing avatar path.
      const photo = body.photo !== undefined ? persistUploadedFile(body.photo, 'avatar') : auth.admin.photo;
      // [ADMIN_ACCOUNT] Stores the previous avatar path so it can be cleaned up if replaced.
      const prevPhoto = auth.admin.photo;

      // [ADMIN_ACCOUNT] Updates the admin's profile details, avatar path, and modification timestamp in SQLite.
      db.prepare(
        'UPDATE admins SET full_name = ?, username = ?, email = ?, mobile = ?, photo = ?, updated_at = ? WHERE id = ?'
      ).run(fullName, username, email, mobile, photo, new Date().toISOString(), auth.admin.id);

      // [ADMIN_ACCOUNT] Deletes the old avatar image file when it was replaced and is no longer referenced.
      if (prevPhoto && prevPhoto !== photo) deleteUploadIfUnused(prevPhoto);
      // [ADMIN_ACCOUNT] Reloads the updated admin record from SQLite and returns it to the frontend.
      sendJson(req, res, 200, serializeAdmin(db.prepare('SELECT * FROM admins WHERE id = ?').get(auth.admin.id)));
      // [ADMIN_ACCOUNT] Marks the profile update request as handled.
      return true;
    }
  }

  // --------------------------------------------------------------------------
  // [SEARCH: ADMIN-PASSWORD] PUT /api/account/password
  // --------------------------------------------------------------------------
  // [ADMIN_ACCOUNT] Allows the logged-in admin to change their password and rotates all active sessions for security.
  if (method === 'PUT' && pathname === '/api/account/password') {
    // [ADMIN_ACCOUNT] Confirms the admin session and CSRF token before allowing a password change.
    const auth = requireAdmin(req, res, { requireCsrf: true });
    // [ADMIN_ACCOUNT] Stops immediately when authentication or CSRF verification fails.
    if (!auth) return true;

    // [ADMIN_ACCOUNT] Reads the JSON request body containing the current and new passwords.
    const body = await readJsonBody(req);
    // [ADMIN_ACCOUNT] Extracts the admin's current password as a string.
    const currentPassword = String(body.currentPassword || '');
    // [ADMIN_ACCOUNT] Extracts the admin's requested new password as a string.
    const newPassword = String(body.newPassword || '');

    // [ADMIN_ACCOUNT] Ensures that both the current password and the new password were provided.
    if (!currentPassword || !newPassword) {
      // [ADMIN_ACCOUNT] Throws an HTTP 400 error when either password field is missing.
      throw new HttpError(400, 'Current password and new password are required.');
    }
    // [ADMIN_ACCOUNT] Checks that the new password length falls within the 10-to-200 character policy.
    if (newPassword.length < 10 || newPassword.length > 200) {
      // [ADMIN_ACCOUNT] Throws an HTTP 400 error when the new password is too short or too long.
      throw new HttpError(400, 'New password must be between 10 and 200 characters.');
    }
    // [ADMIN_ACCOUNT] Verifies that the submitted current password matches the hash stored in SQLite.
    if (!verifyPassword(currentPassword, auth.adminRow.password_hash).valid) {
      // [ADMIN_ACCOUNT] Throws an HTTP 400 error when the current password does not match.
      throw new HttpError(400, 'Current password is incorrect.');
    }

    // [ADMIN_ACCOUNT] Hashes the new password and saves it to the admin's database record.
    db.prepare('UPDATE admins SET password_hash = ?, updated_at = ? WHERE id = ?').run(
      hashPassword(newPassword),
      new Date().toISOString(),
      auth.admin.id
    );

    // [ADMIN_ACCOUNT] Deletes all existing sessions for this admin to log out any other signed-in devices.
    db.prepare('DELETE FROM sessions WHERE admin_id = ?').run(auth.admin.id);
    // [ADMIN_ACCOUNT] Creates a fresh session and CSRF token so the current browser stays signed in.
    const { rawSid, csrfToken } = createAdminSession(auth.admin.id);

    // [ADMIN_ACCOUNT] Returns HTTP 200 with the new CSRF token and sets the rotated session cookie.
    sendJson(req, res, 200, { updated: true, csrfToken }, { 'Set-Cookie': buildSessionCookie(req, rawSid) });
    // [ADMIN_ACCOUNT] Marks the password change route as handled.
    return true;
  }

  // --------------------------------------------------------------------------
  // [SEARCH: PAYMENT-SETTINGS] GET & PUT /api/settings/payment
  // Updates QRPh details, QR image, shipping fee, delivery label, and store pickup.
  // --------------------------------------------------------------------------
  // [PAYMENT_SETTINGS] Handles reading and updating the store's QRPh payment details, shipping fee, and pickup options.
  if (pathname === '/api/settings/payment') {
    // [PAYMENT_SETTINGS] Returns the current store payment and fulfillment settings for the admin settings page.
    if (method === 'GET') {
      // [PAYMENT_SETTINGS] Verifies that the caller is an authenticated admin.
      const auth = requireAdmin(req, res);
      // [PAYMENT_SETTINGS] Stops processing when authentication fails.
      if (!auth) return true;
      // [PAYMENT_SETTINGS] Loads the singleton payment settings row from SQLite and returns it in JSON format.
      sendJson(req, res, 200, serializePaymentSettings(db.prepare('SELECT * FROM payment_settings WHERE id = 1').get()));
      // [PAYMENT_SETTINGS] Marks the payment settings fetch request as handled.
      return true;
    }

    // [PAYMENT_SETTINGS] Validates and saves updated QRPh account details, QR code image, shipping fee, and pickup configuration.
    if (method === 'PUT') {
      // [PAYMENT_SETTINGS] Requires both an active admin session and a valid CSRF token before saving settings.
      const auth = requireAdmin(req, res, { requireCsrf: true });
      // [PAYMENT_SETTINGS] Stops processing when the session or CSRF check fails.
      if (!auth) return true;

      // [PAYMENT_SETTINGS] Parses the JSON payload containing the updated payment and fulfillment settings.
      const body = await readJsonBody(req);
      // [PAYMENT_SETTINGS] Loads the current payment settings record so omitted fields keep their saved values.
      const existing = db.prepare('SELECT * FROM payment_settings WHERE id = 1').get();

      // [PAYMENT_SETTINGS] Cleans and validates the required payment method display label.
      const methodLabel = cleanText(body.methodLabel ?? existing.method_label ?? 'QRPh', 40, 'Payment method label', { required: true });
      // [PAYMENT_SETTINGS] Cleans and validates the required receiving account name.
      const accountName = cleanText(body.accountName ?? existing.account_name, 120, 'Account name', { required: true, minLen: 2 });
      // [PAYMENT_SETTINGS] Cleans the optional receiving account number.
      const accountNumber = cleanText(body.accountNumber ?? existing.account_number, 60, 'Account number');
      // [PAYMENT_SETTINGS] Cleans the optional bank or e-wallet description shown at checkout.
      const bankOrWallet = cleanText(body.bankOrWallet ?? existing.bank_or_wallet, 120, 'Supported apps / bank');
      // [PAYMENT_SETTINGS] Cleans the optional customer payment instructions text.
      const instructions = cleanText(body.instructions ?? existing.instructions, 400, 'Payment instructions');
      // [PAYMENT_SETTINGS] Saves a newly uploaded QRPh image to disk or preserves the current image path.
      const qrImage = body.qrImage !== undefined ? persistUploadedFile(body.qrImage, 'qrph') : existing.qr_image;

      // [PAYMENT_SETTINGS] Converts the submitted shipping fee to a number or keeps the existing fee.
      const shippingFee = body.shippingFee !== undefined ? Number(body.shippingFee) : Number(existing.shipping_fee ?? 250);
      // [PAYMENT_SETTINGS] Checks that the shipping fee is a valid finite amount between 0 and 100,000.
      if (!Number.isFinite(shippingFee) || shippingFee < 0 || shippingFee > 100000) {
        // [PAYMENT_SETTINGS] Throws an HTTP 400 validation error when the shipping fee is invalid.
        throw new HttpError(400, 'Shipping fee must be a valid amount between 0 and 100,000.');
      }

      // [PAYMENT_SETTINGS] Cleans and validates the required delivery option label.
      const deliveryLabel = cleanText(body.deliveryLabel ?? existing.delivery_label ?? 'Delivery (LBC)', 80, 'Delivery label', { required: true, minLen: 2 });
      // [PAYMENT_SETTINGS] Converts the store pickup toggle into a 1 or 0 flag for SQLite storage.
      const pickupEnabled = body.pickupEnabled !== undefined ? (body.pickupEnabled ? 1 : 0) : existing.pickup_enabled ?? 1;
      // [PAYMENT_SETTINGS] Cleans and validates the required store pickup option label.
      const pickupLabel = cleanText(body.pickupLabel ?? existing.pickup_label ?? 'Store Pickup (Daet)', 80, 'Store pickup label', { required: true, minLen: 2 });
      // [PAYMENT_SETTINGS] Cleans and validates the required physical store pickup address.
      const pickupAddress = cleanText(
        body.pickupAddress ?? existing.pickup_address ?? 'Dolor Hotel Bldg., Vinzons Ave, Daet, Camarines Norte',
        240,
        'Pickup store address',
        { required: true, minLen: 5 }
      );
      // [PAYMENT_SETTINGS] Cleans the optional store pickup operating hours text.
      const pickupHours = cleanText(body.pickupHours ?? existing.pickup_hours ?? 'Mon – Sun, 9:00 AM – 9:00 PM', 120, 'Pickup hours');

      // [PAYMENT_SETTINGS] Saves all updated payment, shipping, and pickup settings to the singleton database row.
      db.prepare(
        `UPDATE payment_settings
         SET method_label = ?, account_name = ?, account_number = ?, bank_or_wallet = ?,
             qr_image = ?, instructions = ?, shipping_fee = ?, delivery_label = ?,
             pickup_enabled = ?, pickup_label = ?, pickup_address = ?, pickup_hours = ?, updated_at = ?
         WHERE id = 1`
      ).run(
        methodLabel, accountName, accountNumber, bankOrWallet, qrImage, instructions,
        shippingFee, deliveryLabel, pickupEnabled, pickupLabel, pickupAddress, pickupHours,
        new Date().toISOString()
      );

      // [PAYMENT_SETTINGS] Removes the previous QR image file from disk when a new image replaces it.
      if (existing.qr_image && existing.qr_image !== qrImage) deleteUploadIfUnused(existing.qr_image);
      // [PAYMENT_SETTINGS] Fetches the freshly saved payment settings row and returns it to the admin dashboard.
      sendJson(req, res, 200, serializePaymentSettings(db.prepare('SELECT * FROM payment_settings WHERE id = 1').get()));
      // [PAYMENT_SETTINGS] Marks the payment settings update request as handled.
      return true;
    }
  }

  // --------------------------------------------------------------------------
  // [SEARCH: ADMIN-PROMOS] GET/POST /api/marketing/promotions & PUT/DELETE /:id
  // --------------------------------------------------------------------------
  // [PROMOTIONS] Handles listing all store promotions and creating new promo codes from the admin dashboard.
  if (pathname === '/api/marketing/promotions') {
    // [PROMOTIONS] Returns all promotional campaigns ordered from newest to oldest for the admin marketing screen.
    if (method === 'GET') {
      // [PROMOTIONS] Verifies that the caller is an authenticated admin.
      const auth = requireAdmin(req, res);
      // [PROMOTIONS] Stops processing if admin authentication failed.
      if (!auth) return true;
      // [PROMOTIONS] Queries all promotion records from SQLite sorted by creation time descending.
      const rows = db.prepare('SELECT * FROM promotions ORDER BY datetime(created_at) DESC').all();
      // [PROMOTIONS] Formats every promotion row and returns the list as JSON.
      sendJson(req, res, 200, rows.map(serializePromotion));
      // [PROMOTIONS] Marks the promotion list request as handled.
      return true;
    }

    // [PROMOTIONS] Creates a new promotional campaign or discount code in the store database.
    if (method === 'POST') {
      // [PROMOTIONS] Verifies the admin session and CSRF token before creating a promotion.
      const auth = requireAdmin(req, res, { requireCsrf: true });
      // [PROMOTIONS] Stops processing if the session or CSRF validation failed.
      if (!auth) return true;

      // [PROMOTIONS] Parses the JSON payload containing the new promotion details.
      const body = await readJsonBody(req);
      // [PROMOTIONS] Cleans and validates the required promotion name.
      const name = cleanText(body.name, 120, 'Promotion name', { required: true, minLen: 2 });
      // [PROMOTIONS] Cleans the promotion status and defaults it to Active when omitted.
      const status = cleanText(body.status || 'Active', 20, 'Status');
      // [PROMOTIONS] Rejects any promotion status value that is not in the allowed status list.
      if (!ALLOWED_PROMO_STATUSES.has(status)) throw new HttpError(400, 'Invalid promotion status.');

      // [PROMOTIONS] Captures the current ISO timestamp for the promotion's creation and update fields.
      const now = new Date().toISOString();
      // [PROMOTIONS] Generates a unique timestamp-based promotion identifier with the PRM prefix.
      const id = 'PRM-' + Date.now();
      // [PROMOTIONS] Inserts the cleaned promotion record with an uppercased promo code into SQLite.
      db.prepare(
        'INSERT INTO promotions (id, name, subtitle, scope, code, discount, period, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
      ).run(
        id,
        name,
        cleanText(body.subtitle, 160, 'Subtitle'),
        cleanText(body.scope, 160, 'Scope'),
        cleanText(body.code, 30, 'Code').toUpperCase(),
        cleanText(body.discount, 40, 'Discount'),
        cleanText(body.period, 80, 'Period'),
        status,
        now,
        now
      );

      // [PROMOTIONS] Loads the newly created promotion from SQLite and returns it with HTTP 201.
      sendJson(req, res, 201, serializePromotion(db.prepare('SELECT * FROM promotions WHERE id = ?').get(id)));
      // [PROMOTIONS] Marks the promotion creation request as handled.
      return true;
    }
  }

  // [PROMOTIONS] Checks whether the request URL targets a specific promotion by its ID.
  const promoIdMatch = pathname.match(/^\/api\/marketing\/promotions\/([^/]+)$/);
  // [PROMOTIONS] Handles editing or deleting an existing promotional campaign by ID.
  if (promoIdMatch) {
    // [PROMOTIONS] Verifies the admin session and enforces CSRF protection on write requests.
    const auth = requireAdmin(req, res, { requireCsrf: method !== 'GET' });
    // [PROMOTIONS] Stops processing when authentication or CSRF verification fails.
    if (!auth) return true;

    // [PROMOTIONS] Decodes the promotion ID from the URL path and caps its length at 64 characters.
    const id = decodeURIComponent(promoIdMatch[1]).slice(0, 64);
    // [PROMOTIONS] Looks up the target promotion record in SQLite.
    const existing = db.prepare('SELECT * FROM promotions WHERE id = ?').get(id);
    // [PROMOTIONS] Throws an HTTP 404 error when no promotion exists with that ID.
    if (!existing) throw new HttpError(404, 'Promotion not found.');

    // [PROMOTIONS] Updates the fields of an existing promotion in the database.
    if (method === 'PUT') {
      // [PROMOTIONS] Reads and parses the JSON payload containing the updated promotion fields.
      const body = await readJsonBody(req);
      // [PROMOTIONS] Cleans and validates the promotion name, falling back to the existing name if omitted.
      const name = cleanText(body.name ?? existing.name, 120, 'Promotion name', { required: true, minLen: 2 });
      // [PROMOTIONS] Cleans the promotion status or keeps the existing status value.
      const status = cleanText(body.status ?? existing.status, 20, 'Status');
      // [PROMOTIONS] Rejects the update when the promotion status is not an allowed value.
      if (!ALLOWED_PROMO_STATUSES.has(status)) throw new HttpError(400, 'Invalid promotion status.');

      // [PROMOTIONS] Saves the updated promotion details, uppercased code, and timestamp in SQLite.
      db.prepare(
        'UPDATE promotions SET name = ?, subtitle = ?, scope = ?, code = ?, discount = ?, period = ?, status = ?, updated_at = ? WHERE id = ?'
      ).run(
        name,
        cleanText(body.subtitle ?? existing.subtitle, 160, 'Subtitle'),
        cleanText(body.scope ?? existing.scope, 160, 'Scope'),
        cleanText(body.code ?? existing.code, 30, 'Code').toUpperCase(),
        cleanText(body.discount ?? existing.discount, 40, 'Discount'),
        cleanText(body.period ?? existing.period, 80, 'Period'),
        status,
        new Date().toISOString(),
        id
      );

      // [PROMOTIONS] Reloads the updated promotion row and returns it to the admin frontend.
      sendJson(req, res, 200, serializePromotion(db.prepare('SELECT * FROM promotions WHERE id = ?').get(id)));
      // [PROMOTIONS] Marks the promotion update request as handled.
      return true;
    }

    // [PROMOTIONS] Permanently removes an existing promotion from the store database.
    if (method === 'DELETE') {
      // [PROMOTIONS] Deletes the matching promotion row from SQLite.
      db.prepare('DELETE FROM promotions WHERE id = ?').run(id);
      // [PROMOTIONS] Returns HTTP 200 confirming that the promotion was deleted.
      sendJson(req, res, 200, { deleted: true, id });
      // [PROMOTIONS] Marks the promotion deletion request as handled.
      return true;
    }
  }

  // --------------------------------------------------------------------------
  // [SEARCH: ADMIN-BANNER] GET & PUT /api/marketing/banner
  // --------------------------------------------------------------------------
  // [HOMEPAGE_BANNER] Handles reading and updating the promotional hero banner shown on the storefront homepage.
  if (pathname === '/api/marketing/banner') {
    // [HOMEPAGE_BANNER] Returns the current homepage banner configuration for the admin editor.
    if (method === 'GET') {
      // [HOMEPAGE_BANNER] Verifies that the caller is an authenticated admin.
      const auth = requireAdmin(req, res);
      // [HOMEPAGE_BANNER] Stops processing when admin authentication fails.
      if (!auth) return true;
      // [HOMEPAGE_BANNER] Fetches the singleton banner record from SQLite and returns it as JSON.
      sendJson(req, res, 200, serializeBanner(db.prepare('SELECT * FROM banner WHERE id = 1').get()));
      // [HOMEPAGE_BANNER] Marks the banner fetch request as handled.
      return true;
    }

    // [HOMEPAGE_BANNER] Saves updated headline copy, call-to-action text, schedule, and visibility for the homepage banner.
    if (method === 'PUT') {
      // [HOMEPAGE_BANNER] Requires both a valid admin session and CSRF token before updating the banner.
      const auth = requireAdmin(req, res, { requireCsrf: true });
      // [HOMEPAGE_BANNER] Stops processing when authentication or CSRF verification fails.
      if (!auth) return true;

      // [HOMEPAGE_BANNER] Parses the JSON payload containing the updated banner fields.
      const body = await readJsonBody(req);
      // [HOMEPAGE_BANNER] Loads the current banner row so unchanged fields keep their existing values.
      const existing = db.prepare('SELECT * FROM banner WHERE id = 1').get();
      // [HOMEPAGE_BANNER] Cleans the banner inputs and updates the singleton banner record in SQLite.
      db.prepare(
        'UPDATE banner SET title = ?, subtitle = ?, cta = ?, active = ?, schedule = ?, updated_at = ? WHERE id = 1'
      ).run(
        cleanText(body.title ?? existing.title, 120, 'Banner title', { required: true }),
        cleanText(body.subtitle ?? existing.subtitle, 200, 'Banner subtitle'),
        cleanText(body.cta ?? existing.cta, 40, 'Banner CTA'),
        body.active !== undefined ? (body.active ? 1 : 0) : existing.active,
        cleanText(body.schedule ?? existing.schedule, 80, 'Banner schedule'),
        new Date().toISOString()
      );
      // [HOMEPAGE_BANNER] Reloads the saved banner record and returns it to the admin dashboard.
      sendJson(req, res, 200, serializeBanner(db.prepare('SELECT * FROM banner WHERE id = 1').get()));
      // [HOMEPAGE_BANNER] Marks the banner update request as handled.
      return true;
    }
  }

  // [SERVER_ROUTING] Returns false so the main server router can pass unmatched URLs to other route handlers.
  return false;
}

module.exports = { handleMarketingAndAccountRoutes };
