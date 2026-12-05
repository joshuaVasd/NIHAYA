// ============================================================================
// FILE: backend/db.js
// WHAT IT DOES:
//   1. Loads settings from backend/.env into process.env.
//   2. Opens the SQLite database (backend/data/nihaya.db) and creates all tables.
//   3. Handles password hashing (Argon2id/scrypt) and safe file uploads.
//   4. Converts database rows into clean JSON objects for the frontend.
//
// SEARCH TAGS:
//   [SEARCH: ENV-LOADER]      [SEARCH: PASSWORD-HASH]   [SEARCH: FILE-UPLOAD]
//   [SEARCH: DB-SCHEMA]       [SEARCH: DB-SEED]         [SEARCH: DB-SERIALIZERS]
// ============================================================================

'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');

// [DATABASE_SETUP] Resolves the default folder path where the SQLite database file is stored.
const DATA_DIR = path.join(__dirname, 'data');
// [DATABASE_SETUP] Resolves the public uploads folder for product, category, and QR images, allowing an environment override.
const UPLOADS_DIR = process.env.NIHAYA_UPLOADS_DIR || path.join(__dirname, 'uploads');
// [DATABASE_SETUP] Resolves the private uploads folder where customer payment receipts are stored away from public access.
const PRIVATE_UPLOADS_DIR = process.env.NIHAYA_PRIVATE_UPLOADS_DIR || path.join(__dirname, 'private_uploads');
// [DATABASE_SETUP] Resolves the full file path for the SQLite database file, defaulting to backend/data/nihaya.db.
const DB_PATH = process.env.NIHAYA_DB_PATH || path.join(DATA_DIR, 'nihaya.db');

// [DATABASE_SETUP] Creates the database directory if it does not already exist so SQLite can open the file safely.
fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });
// [DATABASE_SETUP] Creates the public uploads directory if missing so admins can save storefront images.
fs.mkdirSync(UPLOADS_DIR, { recursive: true });
// [DATABASE_SETUP] Creates the private uploads directory if missing so customers can upload payment proofs securely.
fs.mkdirSync(PRIVATE_UPLOADS_DIR, { recursive: true });

// [SEARCH: HTTP-ERROR] Custom error class carrying an HTTP status code (e.g. 400, 404, 409)
// so any route can throw a clear user-facing error message.
// [SERVER_ROUTING] Defines a custom HTTP error so API routes can send clear status codes and messages back to customers and admins.
class HttpError extends Error {
  // [SERVER_ROUTING] Initializes the custom error with an HTTP status code, user-facing message, and optional extra details.
  constructor(status, message, extra = null) {
    // [SERVER_ROUTING] Passes the readable error message to the built-in JavaScript Error constructor.
    super(message);
    // [SERVER_ROUTING] Sets the error class name to HttpError so the server can recognize controlled route errors.
    this.name = 'HttpError';
    // [SERVER_ROUTING] Stores the HTTP status code such as 400, 404, or 409 for the API response.
    this.status = status;
    // [SERVER_ROUTING] Marks the error message as safe to show directly to the customer or admin.
    this.expose = true;
    // [SERVER_ROUTING] Attaches any optional structured details needed by the frontend error handler.
    this.extra = extra;
  }
}

// ----------------------------------------------------------------------------
// 1. ENVIRONMENT FILE LOADER (.env)
// ----------------------------------------------------------------------------

// [SEARCH: ENV-LOADER] Reads backend/.env line by line and loads KEY=VALUE into process.env.
// Skips blank lines, comments (#), and variables already set in the OS shell.
// [SERVER_ROUTING] Loads configuration values from backend/.env into process.env when the backend server starts.
function loadEnvFile() {
  // [SERVER_ROUTING] Builds the full file path to backend/.env.
  const envPath = path.join(__dirname, '.env');
  // [SERVER_ROUTING] Stops silently if no .env file exists so the server can still use system environment variables.
  if (!fs.existsSync(envPath)) return;

  // [SERVER_ROUTING] Reads the .env file as UTF-8 text and splits it into individual lines.
  const lines = fs.readFileSync(envPath, 'utf8').split(/\r?\n/);
  // [SERVER_ROUTING] Loops through every line in the .env file to parse key-value pairs.
  for (const rawLine of lines) {
    // [SERVER_ROUTING] Removes leading and trailing whitespace from the current line.
    const line = rawLine.trim();
    // [SERVER_ROUTING] Skips empty lines and comment lines that begin with a hash symbol.
    if (!line || line.startsWith('#')) continue;

    // [SERVER_ROUTING] Finds the first equals sign that separates the setting name from its value.
    const eqIndex = line.indexOf('=');
    // [SERVER_ROUTING] Skips any malformed line that does not contain an equals sign.
    if (eqIndex === -1) continue;

    // [SERVER_ROUTING] Extracts and trims the environment variable name from the left side of the equals sign.
    const key = line.slice(0, eqIndex).trim();
    // [SERVER_ROUTING] Extracts the value from the right side and strips any surrounding single or double quotes.
    const value = line.slice(eqIndex + 1).trim().replace(/^['"]|['"]$/g, '');

    // [SERVER_ROUTING] Saves the parsed setting into process.env only if it was not already set by the operating system.
    if (key && process.env[key] === undefined) {
      // [SERVER_ROUTING] Assigns the environment variable value so the rest of the backend can read it.
      process.env[key] = value;
    }
  }
}

// [SERVER_ROUTING] Runs the .env loader immediately on startup so credentials and settings are available before the database initializes.
loadEnvFile();

// ----------------------------------------------------------------------------
// 2. PASSWORD HASHING & SECURITY CRYPTO
// ----------------------------------------------------------------------------

// [ADMIN_LOGIN] Stores the frozen Argon2id memory, iteration, parallelism, and output-length parameters used to protect admin passwords.
const ARGON2_SETTINGS = Object.freeze({
  memory: 65536, // 64 MB memory cost (strong protection against brute-force)
  passes: 3,
  parallelism: 1,
  tagLength: 32,
});

// [ADMIN_LOGIN] Checks whether the running Node.js version natively supports built-in Argon2id password hashing.
const HAS_NATIVE_ARGON2 = typeof crypto.argon2Sync === 'function';

// [SEARCH: PASSWORD-HASH] Turns a plain password into a salted Argon2id (or scrypt) hash
// so real passwords are NEVER stored as plain text in SQLite.
// [ADMIN_LOGIN] Hashes an admin password with a random salt so plain-text passwords are never saved in the database.
function hashPassword(password) {
  // [ADMIN_LOGIN] Generates 16 cryptographically random bytes to serve as a unique salt for this password.
  const salt = crypto.randomBytes(16);

  // [ADMIN_LOGIN] Uses Node's native Argon2id algorithm when available for stronger protection against password cracking.
  if (HAS_NATIVE_ARGON2) {
    // [ADMIN_LOGIN] Derives the Argon2id password hash using the configured memory, passes, parallelism, and salt.
    const hash = crypto.argon2Sync('argon2id', {
      message: Buffer.from(String(password), 'utf8'),
      nonce: salt,
      passes: ARGON2_SETTINGS.passes,
      memory: ARGON2_SETTINGS.memory,
      parallelism: ARGON2_SETTINGS.parallelism,
      tagLength: ARGON2_SETTINGS.tagLength,
    });
    // [ADMIN_LOGIN] Formats and returns the Argon2id hash string together with its parameters and hex-encoded salt.
    return `argon2id$m=${ARGON2_SETTINGS.memory},t=${ARGON2_SETTINGS.passes},p=${ARGON2_SETTINGS.parallelism}$${salt.toString('hex')}$${hash.toString('hex')}`;
  }

  // [ADMIN_LOGIN] Converts the random salt to hex as a fallback for older Node.js versions without Argon2id.
  const saltHex = salt.toString('hex');
  // [ADMIN_LOGIN] Derives a 64-byte scrypt key from the password and salt as a secure fallback hash.
  const hash = crypto.scryptSync(String(password), saltHex, 64);
  // [ADMIN_LOGIN] Returns the fallback salt and scrypt hash joined by a colon for database storage.
  return `${saltHex}:${hash.toString('hex')}`;
}

// [SEARCH: PASSWORD-VERIFY] Checks if a typed password matches the stored hash.
// Returns { valid: true/false, needsRehash: true/false }.
// [ADMIN_LOGIN] Verifies an admin's typed password against the stored hash and flags legacy hashes that should be upgraded.
function verifyPassword(password, storedHash) {
  // [ADMIN_LOGIN] Rejects verification immediately if the stored hash is missing or not a string.
  if (!storedHash || typeof storedHash !== 'string') {
    // [ADMIN_LOGIN] Returns an invalid result with no rehash needed for malformed stored values.
    return { valid: false, needsRehash: false };
  }

  // [ADMIN_LOGIN] Handles verification when the stored password uses the modern Argon2id hash format.
  if (storedHash.startsWith('argon2id$')) {
    // [ADMIN_LOGIN] Rejects the login if Argon2id is unavailable in the current Node.js runtime.
    if (!HAS_NATIVE_ARGON2) return { valid: false, needsRehash: false };

    // [ADMIN_LOGIN] Splits the stored Argon2id string into algorithm, parameters, salt, and hash segments.
    const parts = storedHash.split('$');
    // [ADMIN_LOGIN] Rejects the stored hash if it does not contain exactly four dollar-separated parts.
    if (parts.length !== 4) return { valid: false, needsRehash: false };

    // [ADMIN_LOGIN] Creates an object to hold the parsed memory, passes, and parallelism settings from the hash.
    const params = {};
    // [ADMIN_LOGIN] Loops through each comma-separated parameter pair inside the stored Argon2id header.
    for (const pair of parts[1].split(',')) {
      // [ADMIN_LOGIN] Splits the current parameter into its short key and numeric string value.
      const [k, v] = pair.split('=');
      // [ADMIN_LOGIN] Stores the numeric parameter value so verification uses the exact settings from when the hash was created.
      params[k] = Number(v);
    }

    // [ADMIN_LOGIN] Decodes the stored hex salt back into a binary buffer.
    const salt = Buffer.from(parts[2], 'hex');
    // [ADMIN_LOGIN] Decodes the expected hex hash digest back into a binary buffer.
    const expected = Buffer.from(parts[3], 'hex');
    // [ADMIN_LOGIN] Rejects the check if either the decoded salt or expected hash is empty.
    if (!salt.length || !expected.length) return { valid: false, needsRehash: false };

    // [ADMIN_LOGIN] Recomputes the Argon2id hash of the typed password using the stored salt and parameters.
    const derived = crypto.argon2Sync('argon2id', {
      message: Buffer.from(String(password), 'utf8'),
      nonce: salt,
      passes: params.t || ARGON2_SETTINGS.passes,
      memory: params.m || ARGON2_SETTINGS.memory,
      parallelism: params.p || ARGON2_SETTINGS.parallelism,
      tagLength: expected.length,
    });

    // [ADMIN_LOGIN] Rejects the match if the derived hash length differs from the stored hash length.
    if (derived.length !== expected.length) return { valid: false, needsRehash: false };
    // [ADMIN_LOGIN] Compares both hashes in constant time and returns whether the admin's password matches.
    return { valid: crypto.timingSafeEqual(derived, expected), needsRehash: false };
  }

  // [ADMIN_LOGIN] Handles verification for older admin accounts saved in the legacy colon-separated scrypt format.
  if (storedHash.includes(':')) {
    // [ADMIN_LOGIN] Splits the legacy hash into its hex salt and expected scrypt key.
    const [salt, keyHex] = storedHash.split(':');
    // [ADMIN_LOGIN] Recomputes the 64-byte scrypt hash from the typed password and stored salt.
    const derived = crypto.scryptSync(String(password), salt, 64);
    // [ADMIN_LOGIN] Converts the stored hex scrypt digest into a binary buffer for comparison.
    const expected = Buffer.from(keyHex, 'hex');
    // [ADMIN_LOGIN] Fails verification if the computed scrypt digest does not match the stored length.
    if (derived.length !== expected.length) return { valid: false, needsRehash: false };

    // [ADMIN_LOGIN] Compares the derived and expected scrypt digests in constant time to prevent timing leaks.
    const valid = crypto.timingSafeEqual(derived, expected);
    // [ADMIN_LOGIN] Returns the match result and requests an automatic upgrade to Argon2id when valid and supported.
    return { valid, needsRehash: valid && HAS_NATIVE_ARGON2 };
  }

  // [ADMIN_LOGIN] Rejects any unrecognized password hash format safely.
  return { valid: false, needsRehash: false };
}

// [SEARCH: SAFE-EQUAL] Compares two secret strings in constant time to prevent timing attacks.
// [SERVER_ROUTING] Safely compares two secret strings such as CSRF or tracking tokens without leaking timing information.
function safeEqual(a, b) {
  // [SERVER_ROUTING] Returns false immediately if either value is not a string.
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  // [SERVER_ROUTING] Converts the first string into a UTF-8 byte buffer for constant-time comparison.
  const bufA = Buffer.from(a, 'utf8');
  // [SERVER_ROUTING] Converts the second string into a UTF-8 byte buffer for constant-time comparison.
  const bufB = Buffer.from(b, 'utf8');
  // [SERVER_ROUTING] Returns false when byte lengths differ because timingSafeEqual requires equal-length buffers.
  if (bufA.length !== bufB.length) return false;
  // [SERVER_ROUTING] Performs a constant-time byte comparison and returns true only if both secrets match exactly.
  return crypto.timingSafeEqual(bufA, bufB);
}

// [SEARCH: HASH-TOKEN] Creates a one-way SHA-256 fingerprint of session or reset tokens
// before saving them to SQLite.
// [ADMIN_LOGIN] Hashes an admin session or password-reset token with SHA-256 so raw tokens are never stored in SQLite.
function hashToken(token) {
  // [ADMIN_LOGIN] Computes and returns the hex-encoded SHA-256 digest of the token string.
  return crypto.createHash('sha256').update(String(token)).digest('hex');
}

// [SERVER_ROUTING] Converts a product or category title into a clean, lowercase, URL-friendly slug.
function slugify(value) {
  // [SERVER_ROUTING] Normalizes the text to lowercase, replaces non-alphanumeric characters with hyphens, and trims edge hyphens.
  const slug = String(value || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  // [SERVER_ROUTING] Returns the generated slug or falls back to "item" if the input contained no letters or digits.
  return slug || 'item';
}

// [SERVER_ROUTING] Safely parses a JSON column from SQLite and returns a fallback value if the text is empty or corrupted.
function safeJsonParse(text, fallback) {
  // [SERVER_ROUTING] Wraps JSON parsing in a try-catch block so invalid database text never crashes an API route.
  try {
    // [SERVER_ROUTING] Parses the raw JSON string into a JavaScript value.
    const parsed = JSON.parse(text);
    // [SERVER_ROUTING] Ensures an array is returned whenever the caller expects an array fallback.
    if (Array.isArray(fallback)) return Array.isArray(parsed) ? parsed : fallback;
    // [SERVER_ROUTING] Ensures a plain object is returned whenever the caller expects an object fallback.
    if (fallback && typeof fallback === 'object') {
      // [SERVER_ROUTING] Returns the parsed object only if it is a non-null, non-array object, otherwise returns the fallback.
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : fallback;
    }
    // [SERVER_ROUTING] Returns the parsed primitive value or falls back if the result is null or undefined.
    return parsed ?? fallback;
  } catch {
    // [SERVER_ROUTING] Returns the caller's safe fallback value whenever JSON parsing throws an error.
    return fallback;
  }
}

// ----------------------------------------------------------------------------
// 3. PRODUCT VISIBILITY & FILE UPLOAD HELPERS
// ----------------------------------------------------------------------------

// [SEARCH: VISIBILITY-RULES] Keeps visibilityStatus, showOnWebsite, and stock consistent:
//   - "Hidden"        -> never shown on storefront (showOnWebsite = 0)
//   - "Out of Stock"  -> shown on storefront as unavailable (showOnWebsite = 1)
//   - "Published"     -> shown on storefront; automatically flips to "Out of Stock" if stock is 0
// [ADMIN_PRODUCTS] Reconciles a product's visibility label, storefront toggle, and stock count so customers never see inconsistent availability.
function normalizeVisibility(visibilityStatus, showOnWebsite, stock) {
  // [ADMIN_PRODUCTS] Converts the product stock into a non-negative whole number.
  const numericStock = Math.max(0, Math.floor(Number(stock) || 0));
  // [ADMIN_PRODUCTS] Trims the incoming visibility status string so exact status checks work cleanly.
  const status = String(visibilityStatus || '').trim();
  // [ADMIN_PRODUCTS] Checks whether the admin explicitly turned off storefront visibility using a boolean or zero flag.
  const isHiddenFlag = showOnWebsite === false || showOnWebsite === 0;

  // [ADMIN_PRODUCTS] Keeps the product off the customer storefront when its status is set to Hidden.
  if (status === 'Hidden') {
    // [ADMIN_PRODUCTS] Returns Hidden status with showOnWebsite set to 0.
    return { visibilityStatus: 'Hidden', showOnWebsite: 0 };
  }
  // [ADMIN_PRODUCTS] Keeps the product visible on the storefront as unavailable when explicitly marked Out of Stock.
  if (status === 'Out of Stock') {
    // [ADMIN_PRODUCTS] Returns Out of Stock status with showOnWebsite set to 1.
    return { visibilityStatus: 'Out of Stock', showOnWebsite: 1 };
  }
  // [ADMIN_PRODUCTS] Forces the product to Hidden if the admin switched off the show-on-website toggle.
  if (isHiddenFlag) {
    // [ADMIN_PRODUCTS] Returns Hidden status with showOnWebsite set to 0.
    return { visibilityStatus: 'Hidden', showOnWebsite: 0 };
  }
  // [ADMIN_PRODUCTS] Automatically marks a visible product as Out of Stock when its inventory reaches zero.
  if (numericStock <= 0) {
    // [ADMIN_PRODUCTS] Returns Out of Stock status while keeping showOnWebsite set to 1.
    return { visibilityStatus: 'Out of Stock', showOnWebsite: 1 };
  }
  // [ADMIN_PRODUCTS] Returns Published status with showOnWebsite set to 1 when the product is visible and in stock.
  return { visibilityStatus: 'Published', showOnWebsite: 1 };
}

// [SEARCH: MAGIC-BYTES] Checks the actual first bytes of an uploaded file (not just its filename)
// to prove it is a genuine PNG, JPG, WEBP, GIF, or PDF file.
// [FILE_UPLOADS] Inspects an uploaded file's leading magic bytes to verify its true file type before saving it to disk.
function detectFileTypeByMagicBytes(buffer) {
  // [FILE_UPLOADS] Rejects the input immediately if it is not a Buffer or is shorter than the 12 bytes needed for signature checks.
  if (!Buffer.isBuffer(buffer) || buffer.length < 12) return null;

  // [FILE_UPLOADS] Defines the standard 8-byte PNG file header signature.
  const pngSig = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  // [FILE_UPLOADS] Checks whether the first 8 bytes match the PNG signature.
  if (pngSig.every((byte, i) => buffer[i] === byte)) {
    // [FILE_UPLOADS] Returns the verified PNG extension and MIME type.
    return { ext: 'png', mime: 'image/png' };
  }

  // [FILE_UPLOADS] Checks whether the first 3 bytes match the standard JPEG magic bytes (FF D8 FF).
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    // [FILE_UPLOADS] Returns the verified JPG extension and JPEG MIME type.
    return { ext: 'jpg', mime: 'image/jpeg' };
  }

  // [FILE_UPLOADS] Checks whether bytes 0-3 spell RIFF and bytes 8-11 spell WEBP to identify a WebP image.
  if (
    buffer.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buffer.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    // [FILE_UPLOADS] Returns the verified WEBP extension and MIME type.
    return { ext: 'webp', mime: 'image/webp' };
  }

  // [FILE_UPLOADS] Reads the first 6 ASCII bytes to test for a GIF87a or GIF89a header.
  const gifSig = buffer.subarray(0, 6).toString('ascii');
  // [FILE_UPLOADS] Checks whether the header matches either standard GIF version.
  if (gifSig === 'GIF87a' || gifSig === 'GIF89a') {
    // [FILE_UPLOADS] Returns the verified GIF extension and MIME type.
    return { ext: 'gif', mime: 'image/gif' };
  }

  // [FILE_UPLOADS] Checks whether the first 5 ASCII bytes match the standard PDF header (%PDF-).
  if (buffer.subarray(0, 5).toString('ascii') === '%PDF-') {
    // [FILE_UPLOADS] Returns the verified PDF extension and MIME type.
    return { ext: 'pdf', mime: 'application/pdf' };
  }

  // [FILE_UPLOADS] Returns null when the file bytes do not match any allowed image or PDF signature.
  return null;
}

// [SEARCH: FILE-UPLOAD] Validates a base64 upload (size <= 5 MB + real file signature)
// and saves it to either backend/uploads/ (public) or backend/private_uploads/ (receipts).
// [FILE_UPLOADS] Validates an uploaded base64 image or receipt by format, size, and magic bytes, then writes it to the public or private uploads folder.
function persistUploadedFile(value, prefix = 'img', { allowPdf = false, isPrivate = false } = {}) {
  // [FILE_UPLOADS] Returns an empty string when no upload value was provided or it is not a string.
  if (!value || typeof value !== 'string') return '';
  // [FILE_UPLOADS] Trims whitespace around the incoming data URL or existing upload path.
  const trimmed = value.trim();
  // [FILE_UPLOADS] Returns an empty string if the trimmed upload value is blank.
  if (!trimmed) return '';

  // [FILE_UPLOADS] Preserves an already-saved public upload path when an admin edits an item without replacing its image.
  if (!isPrivate && /^\/uploads\/[a-z0-9_-]+\.(png|jpg|webp|gif|pdf)$/i.test(trimmed)) {
    // [FILE_UPLOADS] Returns the existing public upload URL unchanged.
    return trimmed;
  }

  // [FILE_UPLOADS] Chooses the allowed base64 data-URL regex depending on whether PDF receipts are permitted.
  const pattern = allowPdf
    ? /^data:(image\/(?:png|jpeg|jpg|webp|gif)|application\/pdf);base64,([A-Za-z0-9+/=]+)$/i
    : /^data:(image\/(?:png|jpeg|jpg|webp|gif));base64,([A-Za-z0-9+/=]+)$/i;

  // [FILE_UPLOADS] Matches the uploaded string against the allowed base64 data-URL pattern.
  const match = trimmed.match(pattern);
  // [FILE_UPLOADS] Rejects the upload with a 400 error if the MIME header or base64 format is not allowed.
  if (!match) {
    // [FILE_UPLOADS] Throws a clear HttpError listing the supported file types for the user.
    throw new HttpError(
      400,
      allowPdf
        ? 'Unsupported file type. Upload a valid PNG, JPG, WEBP, GIF, or PDF file.'
        : 'Unsupported image type. Upload a valid PNG, JPG, WEBP, or GIF image.'
    );
  }

  // [FILE_UPLOADS] Decodes the base64 payload into raw binary bytes.
  const buffer = Buffer.from(match[2], 'base64');
  // [FILE_UPLOADS] Enforces that the decoded file is non-empty and does not exceed the 5 MB size limit.
  if (buffer.length === 0 || buffer.length > 5 * 1024 * 1024) {
    // [FILE_UPLOADS] Throws a 400 error when the uploaded file is empty or larger than 5 MB.
    throw new HttpError(400, 'Uploaded file must be between 1 byte and 5 MB.');
  }

  // [FILE_UPLOADS] Verifies the file's real binary signature using its leading magic bytes.
  const detected = detectFileTypeByMagicBytes(buffer);
  // [FILE_UPLOADS] Rejects spoofed files or PDFs uploaded where only images are allowed.
  if (!detected || (!allowPdf && detected.ext === 'pdf')) {
    // [FILE_UPLOADS] Throws a 400 error stating that the file failed signature verification.
    throw new HttpError(400, 'File content failed signature verification. Upload a genuine image file.');
  }

  // [FILE_UPLOADS] Sanitizes the filename prefix so only safe alphanumeric, underscore, and hyphen characters remain.
  const safePrefix = String(prefix || 'img').replace(/[^a-z0-9_-]/gi, '') || 'img';
  // [FILE_UPLOADS] Generates a unique filename combining the prefix, timestamp, random hex bytes, and verified extension.
  const fileName = `${safePrefix}-${Date.now()}-${crypto.randomBytes(8).toString('hex')}.${detected.ext}`;

  // [FILE_UPLOADS] Saves private uploads like payment proofs to the restricted directory with owner-only permissions.
  if (isPrivate) {
    // [FILE_UPLOADS] Writes the file bytes into backend/private_uploads/ with mode 0600 so it is not publicly served.
    fs.writeFileSync(path.join(PRIVATE_UPLOADS_DIR, fileName), buffer, { mode: 0o600 });
    // [FILE_UPLOADS] Returns only the stored filename for private receipts, which are served through an authenticated endpoint.
    return fileName;
  }

  // [FILE_UPLOADS] Writes public storefront images into backend/uploads/ with standard readable permissions.
  fs.writeFileSync(path.join(UPLOADS_DIR, fileName), buffer, { mode: 0o644 });
  // [FILE_UPLOADS] Returns the public /uploads/ URL path for saving in the database.
  return `/uploads/${fileName}`;
}

// [SEARCH: PRODUCT-GALLERY] Saves up to 6 gallery images for a product and returns their /uploads/ URLs.
// [FILE_UPLOADS] Validates and saves up to 6 gallery photos for a product and returns their public upload URLs.
function persistGallery(gallery) {
  // [FILE_UPLOADS] Returns an empty gallery array if the incoming value is not an array.
  if (!Array.isArray(gallery)) return [];
  // [FILE_UPLOADS] Rejects the request if an admin tries to attach more than 6 gallery images to one product.
  if (gallery.length > 6) {
    // [FILE_UPLOADS] Throws a 400 error informing the admin of the 6-image gallery limit.
    throw new HttpError(400, 'A product may include at most 6 gallery images.');
  }

  // [FILE_UPLOADS] Initializes an array to collect the saved URL of each valid gallery image.
  const savedUrls = [];
  // [FILE_UPLOADS] Loops through every gallery image provided in the product form.
  for (const item of gallery) {
    // [FILE_UPLOADS] Validates and persists the current gallery image with the "gallery" filename prefix.
    const url = persistUploadedFile(item, 'gallery');
    // [FILE_UPLOADS] Appends the saved image URL to the result list if it is non-empty.
    if (url) savedUrls.push(url);
  }
  // [FILE_UPLOADS] Returns the list of saved public gallery URLs to store with the product.
  return savedUrls;
}

// [SEARCH: UPLOAD-CLEANUP] Deletes an old file from backend/uploads/ only if no table still uses it.
// [FILE_UPLOADS] Safely removes an unused public image from disk after checking that no database record still references it.
function deleteUploadIfUnused(uploadUrl) {
  // [FILE_UPLOADS] Trims the incoming upload URL string before validating its format.
  const raw = String(uploadUrl || '').trim();
  // [FILE_UPLOADS] Extracts the safe filename only if the path matches a valid /uploads/ file URL.
  const match = raw.match(/^\/uploads\/([a-z0-9_-]+\.(?:png|jpg|webp|gif|pdf))$/i);
  // [FILE_UPLOADS] Exits early if the URL is not a recognized local upload path.
  if (!match) return;

  // [FILE_UPLOADS] Pulls the matched filename out of the regex result.
  const fileName = match[1];
  // [FILE_UPLOADS] Protects payment proof files from ever being deleted by automatic image cleanup.
  if (fileName.toLowerCase().startsWith('proof-')) return; // Never touch payment proofs

  // [FILE_UPLOADS] Wraps database reference checks and file deletion in a try-catch so cleanup never breaks the main request.
  try {
    // [FILE_UPLOADS] Lists every table and column that may still reference this public upload URL.
    const checks = [
      ['SELECT COUNT(*) AS c FROM products WHERE image = ?', raw],
      ['SELECT COUNT(*) AS c FROM products WHERE gallery_json LIKE ?', `%"${raw}"%`],
      ['SELECT COUNT(*) AS c FROM categories WHERE image = ?', raw],
      ['SELECT COUNT(*) AS c FROM admins WHERE photo = ?', raw],
      ['SELECT COUNT(*) AS c FROM payment_settings WHERE qr_image = ?', raw],
    ];

    // [FILE_UPLOADS] Runs each reference count query and stops immediately if any record still uses the file.
    for (const [sql, param] of checks) {
      // [FILE_UPLOADS] Aborts deletion if at least one database row still points to this file.
      if (Number(db.prepare(sql).get(param)?.c) > 0) return;
    }

    // [FILE_UPLOADS] Resolves the absolute root path of the public uploads folder.
    const uploadsRoot = path.resolve(UPLOADS_DIR);
    // [FILE_UPLOADS] Resolves the absolute file path of the candidate upload inside the uploads folder.
    const fullPath = path.resolve(uploadsRoot, fileName);
    // [FILE_UPLOADS] Verifies the path stays inside the uploads directory and exists on disk before deleting it.
    if (fullPath.startsWith(uploadsRoot + path.sep) && fs.existsSync(fullPath)) {
      // [FILE_UPLOADS] Deletes the unreferenced file from disk to keep storage clean.
      fs.unlinkSync(fullPath);
    }
  } catch {
    // [FILE_UPLOADS] Ignores non-fatal file cleanup errors so a missing or locked file never disrupts the user.
  }
}

// ----------------------------------------------------------------------------
// 4. SQLITE CONNECTION, TRANSACTIONS & SCHEMA SETUP
// ----------------------------------------------------------------------------

// [SEARCH: DB-CONNECTION] Opens SQLite with foreign keys enabled, WAL mode for smoother concurrent reads,
// and a 5-second wait timeout if another query is writing.
// [DATABASE_SETUP] Opens the synchronous SQLite database connection at the configured file path.
const db = new DatabaseSync(DB_PATH);
// [DATABASE_SETUP] Turns on SQLite foreign key enforcement so related records like sessions cascade properly.
db.exec('PRAGMA foreign_keys = ON;');
// [DATABASE_SETUP] Enables Write-Ahead Logging mode so storefront reads stay fast while orders or admin edits are being written.
db.exec('PRAGMA journal_mode = WAL;');
// [DATABASE_SETUP] Configures SQLite to wait up to 5 seconds when the database is locked instead of failing immediately.
db.exec('PRAGMA busy_timeout = 5000;');

// [SEARCH: DB-TRANSACTION] Runs multiple SQL writes as one all-or-nothing transaction.
// If any step throws an error, SQLite rolls everything back so data never gets half-saved.
// [DATABASE_SETUP] Executes a group of database writes inside an atomic SQLite transaction so failures leave no partial updates.
function runInTransaction(workFn) {
  // [DATABASE_SETUP] Acquires a write lock immediately and begins a new SQLite transaction.
  db.exec('BEGIN IMMEDIATE');
  // [DATABASE_SETUP] Runs the caller's database work and commits only if every step succeeds.
  try {
    // [DATABASE_SETUP] Executes the provided callback containing the SQL operations and captures its return value.
    const result = workFn();
    // [DATABASE_SETUP] Permanently saves all changes made during the transaction.
    db.exec('COMMIT');
    // [DATABASE_SETUP] Returns the callback's result back to the calling route.
    return result;
  } catch (err) {
    // [DATABASE_SETUP] Attempts to undo all partial writes when an error interrupts the transaction.
    try {
      // [DATABASE_SETUP] Rolls back the active SQLite transaction to restore the previous database state.
      db.exec('ROLLBACK');
    } catch {
      // [DATABASE_SETUP] Ignores rollback errors if SQLite already closed the transaction automatically.
    }
    // [DATABASE_SETUP] Re-throws the original error so the calling route can report it cleanly.
    throw err;
  }
}

// [DATABASE_SETUP] Safely adds a missing column to an existing SQLite table without affecting existing data.
function ensureColumn(tableName, columnName, columnDef) {
  // [DATABASE_SETUP] Reads the current column metadata for the target table using SQLite's table_info pragma.
  const columns = db.prepare(`PRAGMA table_info(${tableName})`).all();
  // [DATABASE_SETUP] Checks whether the required column name already exists in the table definition.
  const exists = columns.some((col) => col.name === columnName);
  // [DATABASE_SETUP] Runs an ALTER TABLE migration only when the column is missing.
  if (!exists) {
    // [DATABASE_SETUP] Adds the new column and its SQLite definition to the existing table.
    db.exec(`ALTER TABLE ${tableName} ADD COLUMN ${columnName} ${columnDef}`);
  }
}

// [SEARCH: DB-SCHEMA] Creates all 12 SQLite tables, indexes, and default starter rows.
// [DATABASE_SETUP] Initializes the NIHAYA SQLite schema, runs safe column migrations, creates performance indexes, and seeds starter data.
function initSchema() {
  // [DATABASE_SETUP] Creates all 12 core tables (admins, sessions, categories, products, customers, orders, promotions, banner, payment_settings, inquiries, password_reset_tokens, and site_visits) if they do not exist yet.
  db.exec(`
    CREATE TABLE IF NOT EXISTS admins (
      id TEXT PRIMARY KEY,
      full_name TEXT NOT NULL,
      username TEXT NOT NULL UNIQUE COLLATE NOCASE,
      email TEXT NOT NULL UNIQUE COLLATE NOCASE,
      mobile TEXT NOT NULL DEFAULT '',
      role TEXT NOT NULL DEFAULT 'Admin',
      role_code TEXT NOT NULL DEFAULT 'admin',
      photo TEXT NOT NULL DEFAULT '',
      password_hash TEXT NOT NULL,
      failed_login_attempts INTEGER NOT NULL DEFAULT 0,
      locked_until TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS sessions (
      token_hash TEXT PRIMARY KEY,
      admin_id TEXT NOT NULL,
      csrf_token TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      idle_expires_at TEXT NOT NULL,
      created_at TEXT NOT NULL,
      FOREIGN KEY (admin_id) REFERENCES admins(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS categories (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL UNIQUE COLLATE NOCASE,
      slug TEXT NOT NULL UNIQUE COLLATE NOCASE,
      image TEXT NOT NULL DEFAULT '',
      stock_status TEXT NOT NULL DEFAULT 'In stock',
      visibility TEXT NOT NULL DEFAULT 'Visible in shop',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS products (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      slug TEXT NOT NULL,
      category TEXT NOT NULL,
      brand TEXT NOT NULL DEFAULT 'NIHAYA',
      description TEXT NOT NULL DEFAULT '',
      box_contents TEXT NOT NULL DEFAULT '',
      price REAL NOT NULL DEFAULT 0 CHECK (price >= 0),
      stock INTEGER NOT NULL DEFAULT 0 CHECK (stock >= 0),
      sales INTEGER NOT NULL DEFAULT 0 CHECK (sales >= 0),
      featured INTEGER NOT NULL DEFAULT 0,
      show_on_website INTEGER NOT NULL DEFAULT 1,
      visibility_status TEXT NOT NULL DEFAULT 'Published',
      image TEXT NOT NULL DEFAULT '',
      gallery_json TEXT NOT NULL DEFAULT '[]',
      colors_json TEXT NOT NULL DEFAULT '[]',
      specs_json TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS customers (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      email TEXT NOT NULL UNIQUE COLLATE NOCASE,
      phone TEXT NOT NULL DEFAULT '',
      address TEXT NOT NULL DEFAULT '',
      orders_count INTEGER NOT NULL DEFAULT 0,
      total_spent REAL NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'New',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS orders (
      id TEXT PRIMARY KEY,
      tracking_token TEXT,
      idempotency_key TEXT UNIQUE,
      customer_name TEXT NOT NULL,
      email TEXT NOT NULL,
      phone TEXT NOT NULL DEFAULT '',
      address TEXT NOT NULL DEFAULT '',
      delivery_method TEXT NOT NULL DEFAULT 'Delivery (LBC)',
      courier TEXT NOT NULL DEFAULT 'LBC',
      tracking_number TEXT NOT NULL DEFAULT '',
      payment_method TEXT NOT NULL DEFAULT 'QRPh',
      payment_status TEXT NOT NULL DEFAULT 'Payment Pending',
      payment_verified_at TEXT,
      status TEXT NOT NULL DEFAULT 'Pending',
      items_json TEXT NOT NULL DEFAULT '[]',
      subtotal REAL NOT NULL DEFAULT 0,
      promo_code TEXT NOT NULL DEFAULT '',
      discount REAL NOT NULL DEFAULT 0,
      shipping REAL NOT NULL DEFAULT 0,
      total REAL NOT NULL DEFAULT 0,
      proof_of_payment TEXT NOT NULL DEFAULT '',
      notes TEXT NOT NULL DEFAULT '',
      confirmation_email_sent_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS promotions (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      subtitle TEXT NOT NULL DEFAULT '',
      scope TEXT NOT NULL DEFAULT '',
      code TEXT NOT NULL DEFAULT '',
      discount TEXT NOT NULL DEFAULT '',
      period TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'Active',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS banner (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      title TEXT NOT NULL DEFAULT '',
      subtitle TEXT NOT NULL DEFAULT '',
      cta TEXT NOT NULL DEFAULT 'Shop now',
      active INTEGER NOT NULL DEFAULT 0,
      schedule TEXT NOT NULL DEFAULT '',
      impressions INTEGER NOT NULL DEFAULT 0,
      clicks INTEGER NOT NULL DEFAULT 0,
      click_rate TEXT NOT NULL DEFAULT '0%',
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS payment_settings (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      method_label TEXT NOT NULL DEFAULT 'QRPh',
      account_name TEXT NOT NULL DEFAULT 'NIHAYA Cellphone & Accessories',
      account_number TEXT NOT NULL DEFAULT '',
      bank_or_wallet TEXT NOT NULL DEFAULT 'QRPh (GCash, Maya, GoTyme & PH Banks)',
      qr_image TEXT NOT NULL DEFAULT '',
      instructions TEXT NOT NULL DEFAULT 'Scan the QRPh code using GCash, Maya, GoTyme, or any QRPh-supported banking app and upload your receipt.',
      shipping_fee REAL NOT NULL DEFAULT 250,
      delivery_label TEXT NOT NULL DEFAULT 'Delivery (LBC)',
      pickup_enabled INTEGER NOT NULL DEFAULT 1,
      pickup_label TEXT NOT NULL DEFAULT 'Store Pickup (Daet)',
      pickup_address TEXT NOT NULL DEFAULT 'Dolor Hotel Bldg., Vinzons Ave, Daet, Camarines Norte',
      pickup_hours TEXT NOT NULL DEFAULT 'Mon – Sun, 9:00 AM – 9:00 PM',
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS inquiries (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      email TEXT NOT NULL,
      message TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'Unread',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS password_reset_tokens (
      token_hash TEXT PRIMARY KEY,
      admin_id TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      used_at TEXT,
      created_at TEXT NOT NULL,
      FOREIGN KEY (admin_id) REFERENCES admins(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS site_visits (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      visitor_hash TEXT NOT NULL,
      visit_date TEXT NOT NULL,
      page TEXT NOT NULL DEFAULT '/',
      created_at TEXT NOT NULL
    );
  `);

  // [DATABASE_SETUP] Lists newer columns that older nihaya.db files may be missing so startup migrations can add them safely.
  const columnMigrations = [
    ['admins', 'failed_login_attempts', 'INTEGER NOT NULL DEFAULT 0'],
    ['admins', 'locked_until', 'TEXT'],
    ['sessions', 'csrf_token', "TEXT NOT NULL DEFAULT ''"],
    ['sessions', 'idle_expires_at', "TEXT NOT NULL DEFAULT ''"],
    ['products', 'colors_json', "TEXT NOT NULL DEFAULT '[]'"],
    ['orders', 'tracking_token', 'TEXT'],
    ['orders', 'idempotency_key', 'TEXT'],
    ['orders', 'confirmation_email_sent_at', 'TEXT'],
    ['orders', 'delivery_method', "TEXT NOT NULL DEFAULT 'Delivery (LBC)'"],
    ['orders', 'courier', "TEXT NOT NULL DEFAULT 'LBC'"],
    ['orders', 'tracking_number', "TEXT NOT NULL DEFAULT ''"],
    ['orders', 'promo_code', "TEXT NOT NULL DEFAULT ''"],
    ['orders', 'discount', 'REAL NOT NULL DEFAULT 0'],
    ['payment_settings', 'shipping_fee', 'REAL NOT NULL DEFAULT 250'],
    ['payment_settings', 'delivery_label', "TEXT NOT NULL DEFAULT 'Delivery (LBC)'"],
    ['payment_settings', 'pickup_enabled', 'INTEGER NOT NULL DEFAULT 1'],
    ['payment_settings', 'pickup_label', "TEXT NOT NULL DEFAULT 'Store Pickup (Daet)'"],
    ['payment_settings', 'pickup_address', "TEXT NOT NULL DEFAULT 'Dolor Hotel Bldg., Vinzons Ave, Daet, Camarines Norte'"],
    ['payment_settings', 'pickup_hours', "TEXT NOT NULL DEFAULT 'Mon – Sun, 9:00 AM – 9:00 PM'"],
  ];
  // [DATABASE_SETUP] Iterates over every planned column migration and ensures it exists in its target table.
  for (const [table, column, definition] of columnMigrations) {
    // [DATABASE_SETUP] Adds the column only if the database table does not already have it.
    ensureColumn(table, column, definition);
  }

  // [DATABASE_SETUP] Creates a unique partial index on order idempotency keys so duplicate checkout requests cannot create two orders.
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_orders_idempotency ON orders(idempotency_key) WHERE idempotency_key IS NOT NULL;');
  // [DATABASE_SETUP] Indexes admin sessions by admin_id so session lookups and sign-out sweeps run quickly.
  db.exec('CREATE INDEX IF NOT EXISTS idx_sessions_admin_id ON sessions(admin_id);');
  // [DATABASE_SETUP] Indexes storefront visibility columns so public catalog queries load quickly for customers.
  db.exec('CREATE INDEX IF NOT EXISTS idx_products_public ON products(show_on_website, visibility_status);');
  // [DATABASE_SETUP] Indexes password reset tokens by admin_id for fast token lookup and cleanup.
  db.exec('CREATE INDEX IF NOT EXISTS idx_reset_tokens_admin_id ON password_reset_tokens(admin_id);');
  // [DATABASE_SETUP] Enforces one visit record per visitor hash per calendar day to keep traffic analytics accurate.
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_site_visits_unique_day ON site_visits(visitor_hash, visit_date);');
  // [DATABASE_SETUP] Indexes site visits by date so dashboard visitor summaries aggregate quickly.
  db.exec('CREATE INDEX IF NOT EXISTS idx_site_visits_date ON site_visits(visit_date);');

  // [DATABASE_SETUP] Populates starter categories, banner, payment settings, and the initial admin account if missing.
  seedDefaults();
}

// [SEARCH: DB-SEED] Inserts starter categories, homepage banner, payment settings, and the first admin account
// if the database is brand new.
// [DATABASE_SETUP] Seeds required default records on first launch and keeps the initial admin account synced and securely hashed.
function seedDefaults() {
  // [DATABASE_SETUP] Captures the current ISO timestamp to record creation and update dates on seeded rows.
  const now = new Date().toISOString();

  // [DATABASE_SETUP] Counts how many product categories currently exist in the database.
  const catCount = db.prepare('SELECT COUNT(*) AS count FROM categories').get().count;
  // [DATABASE_SETUP] Inserts the five default NIHAYA product categories only when the categories table is empty.
  if (catCount === 0) {
    // [DATABASE_SETUP] Prepares a reusable INSERT statement for creating starter storefront categories.
    const insertCat = db.prepare(
      `INSERT INTO categories (id, name, slug, image, stock_status, visibility, created_at, updated_at)
       VALUES (?, ?, ?, '', 'In stock', 'Visible in shop', ?, ?)`
    );
    // [DATABASE_SETUP] Loops through each starter category name to create its row in SQLite.
    for (const name of ['Cellphone', 'Laptop', 'Airbuds', 'Charger', 'Powerbank']) {
      // [DATABASE_SETUP] Converts the category name into a URL-friendly slug.
      const slug = slugify(name);
      // [DATABASE_SETUP] Inserts the category row with a prefixed ID, display name, slug, and current timestamps.
      insertCat.run(`cat-${slug}`, name, slug, now, now);
    }
  }

  // [DATABASE_SETUP] Inserts the default homepage hero banner if singleton row 1 does not exist yet.
  if (!db.prepare('SELECT id FROM banner WHERE id = 1').get()) {
    // [DATABASE_SETUP] Creates the initial active welcome banner so the storefront hero has content immediately.
    db.prepare(
      `INSERT INTO banner (id, title, subtitle, cta, active, schedule, impressions, clicks, click_rate, updated_at)
       VALUES (1, 'Welcome to NIHAYA', 'Authentic cellphones, laptops & accessories', 'Shop now', 1, 'Always on', 0, 0, '0%', ?)`
    ).run(now);
  }

  // [DATABASE_SETUP] Inserts default QRPh payment and delivery settings if singleton row 1 does not exist yet.
  if (!db.prepare('SELECT id FROM payment_settings WHERE id = 1').get()) {
    // [DATABASE_SETUP] Saves the starter NIHAYA QRPh account details and checkout instructions into payment_settings.
    db.prepare(
      `INSERT INTO payment_settings (id, method_label, account_name, account_number, bank_or_wallet, qr_image, instructions, updated_at)
       VALUES (1, 'QRPh', 'NIHAYA Cellphone & Accessories', '0917 123 4567', 'QRPh (GCash, Maya, GoTyme & PH Banks)', '', 'Scan the QRPh code using GCash, Maya, GoTyme, or any QRPh-supported banking app and upload your receipt.', ?)`
    ).run(now);
  }

  // [DATABASE_SETUP] Checks whether any admin account already exists in the admins table.
  const adminCount = db.prepare('SELECT COUNT(*) AS count FROM admins').get().count;
  // [DATABASE_SETUP] Creates the first admin account from .env on a fresh database, or updates existing admin records when needed.
  if (adminCount === 0) {
    // [DATABASE_SETUP] Reads the initial admin username, email, password, full name, and mobile number from environment variables.
    const { ADMIN_USERNAME, ADMIN_EMAIL, ADMIN_PASSWORD, ADMIN_FULL_NAME, ADMIN_MOBILE } = process.env;
    // [DATABASE_SETUP] Seeds the primary ADM-1 account only when all three required credentials are provided in backend/.env.
    if (ADMIN_USERNAME && ADMIN_EMAIL && ADMIN_PASSWORD) {
      // [DATABASE_SETUP] Inserts the initial admin record with an Argon2id-hashed password and zero failed login attempts.
      db.prepare(
        `INSERT INTO admins (id, full_name, username, email, mobile, role, role_code, photo, password_hash, failed_login_attempts, locked_until, created_at, updated_at)
         VALUES ('ADM-1', ?, ?, ?, ?, 'Admin', 'admin', '', ?, 0, NULL, ?, ?)`
      ).run(
        ADMIN_FULL_NAME || 'Nihaya Admin',
        ADMIN_USERNAME.trim(),
        ADMIN_EMAIL.trim().toLowerCase(),
        ADMIN_MOBILE || '',
        hashPassword(ADMIN_PASSWORD),
        now,
        now
      );
      // [DATABASE_SETUP] Logs confirmation that the starter admin account was created with an Argon2id hash.
      console.log(`[NIHAYA DB] Seeded admin account "${ADMIN_USERNAME}" with Argon2id password hash.`);
    } else {
      // [DATABASE_SETUP] Warns in the server console that no admin account exists until .env credentials are configured.
      console.warn('[NIHAYA DB] No admin account exists yet. Set ADMIN_USERNAME, ADMIN_EMAIL, and ADMIN_PASSWORD in backend/.env.');
    }
  } else {
    // [DATABASE_SETUP] Reads and normalizes the ADMIN_EMAIL setting from .env to check if a placeholder email should be updated.
    const envEmail = String(process.env.ADMIN_EMAIL || '').trim().toLowerCase();
    // [DATABASE_SETUP] Syncs a real .env admin email when it has valid email syntax and does not end in .local.
    if (envEmail && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(envEmail) && !envEmail.endsWith('.local')) {
      // [DATABASE_SETUP] Checks whether any admin already uses the target email address to avoid duplicates.
      const existingTarget = db.prepare('SELECT id FROM admins WHERE LOWER(email) = LOWER(?)').get(envEmail);
      // [DATABASE_SETUP] Proceeds only if no admin currently owns the new .env email address.
      if (!existingTarget) {
        // [DATABASE_SETUP] Looks for ADM-1 or the earliest admin still using a temporary .local placeholder email.
        const placeholderAdmin =
          db.prepare("SELECT id, email FROM admins WHERE id = 'ADM-1' AND LOWER(email) LIKE '%.local'").get() ||
          db.prepare("SELECT id, email FROM admins WHERE LOWER(email) LIKE '%.local' ORDER BY created_at ASC LIMIT 1").get();
        // [DATABASE_SETUP] Updates the placeholder admin's email to the real address from .env when one is found.
        if (placeholderAdmin) {
          // [DATABASE_SETUP] Saves the synced email address and updated timestamp into the admins table.
          db.prepare('UPDATE admins SET email = ?, updated_at = ? WHERE id = ?').run(
            envEmail,
            now,
            placeholderAdmin.id
          );
          // [DATABASE_SETUP] Logs that the temporary .local admin email was replaced with the configured email.
          console.log(`[NIHAYA DB] Synced admin email from "${placeholderAdmin.email}" to "${envEmail}".`);
        }
      }
    }

    // [DATABASE_SETUP] Upgrades any legacy scrypt admin password hash to Argon2id when it matches ADMIN_PASSWORD in .env.
    if (process.env.ADMIN_PASSWORD) {
      // [DATABASE_SETUP] Fetches all admin IDs and stored password hashes for legacy hash inspection.
      const admins = db.prepare('SELECT id, password_hash FROM admins').all();
      // [DATABASE_SETUP] Checks each admin account to see if its password hash still uses an older format.
      for (const adm of admins) {
        // [DATABASE_SETUP] Targets only accounts whose password hash does not yet start with the Argon2id prefix.
        if (adm.password_hash && !adm.password_hash.startsWith('argon2id$')) {
          // [DATABASE_SETUP] Verifies that the configured .env password matches the legacy hash before upgrading it.
          if (verifyPassword(process.env.ADMIN_PASSWORD, adm.password_hash).valid) {
            // [DATABASE_SETUP] Replaces the legacy scrypt hash with a newly computed Argon2id hash in SQLite.
            db.prepare('UPDATE admins SET password_hash = ?, updated_at = ? WHERE id = ?').run(
              hashPassword(process.env.ADMIN_PASSWORD),
              now,
              adm.id
            );
            // [DATABASE_SETUP] Logs that the existing admin password hash was upgraded to Argon2id.
            console.log('[NIHAYA DB] Upgraded existing admin password hash to Argon2id.');
          }
        }
      }
    }
  }
}

// [DATABASE_SETUP] Runs schema initialization immediately when db.js is loaded so all tables and defaults are ready before any route executes.
initSchema();

// ----------------------------------------------------------------------------
// 5. ROW SERIALIZERS (Convert snake_case SQLite rows -> camelCase JSON objects)
// ----------------------------------------------------------------------------

// [SEARCH: DB-SERIALIZERS] Never includes password_hash when sending admin info to the browser.
// [ADMIN_LOGIN] Converts a database admin row into a safe camelCase profile object without exposing the password hash.
function serializeAdmin(row) {
  // [ADMIN_LOGIN] Returns null if no admin record was found in SQLite.
  if (!row) return null;
  // [ADMIN_LOGIN] Maps the admin's safe profile fields and timestamps into the JSON shape expected by the admin panel.
  return {
    id: row.id,
    fullName: row.full_name,
    username: row.username,
    email: row.email,
    mobile: row.mobile || '',
    role: row.role || 'Admin',
    roleCode: row.role_code || 'admin',
    photo: row.photo || '',
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

// [ADMIN_CATEGORIES] Maps each seeded default category ID to its Lucide icon name so default categories render consistent icons instead of uploaded photos.
const DEFAULT_CATEGORY_ICONS = Object.freeze({
  'cat-cellphone': 'smartphone',
  'cat-laptop': 'laptop',
  'cat-airbuds': 'headphones',
  'cat-charger': 'plug-zap',
  'cat-powerbank': 'battery-charging',
});

// [ADMIN_CATEGORIES] Returns the default Lucide icon name for a seeded category ID, or an empty string for custom categories.
function getDefaultCategoryIcon(categoryId) {
  // [ADMIN_CATEGORIES] Looks up the category ID in the frozen default icon map safely.
  return DEFAULT_CATEGORY_ICONS[String(categoryId || '').trim()] || '';
}

// [ADMIN_CATEGORIES] Checks whether a category ID belongs to one of the five seeded default store categories.
function isDefaultCategoryId(categoryId) {
  // [ADMIN_CATEGORIES] Returns true only when the ID has a registered default icon entry.
  return Boolean(getDefaultCategoryIcon(categoryId));
}

// [ADMIN_CATEGORIES] Converts a database category row into a clean camelCase object for the admin panel and storefront navigation.
function serializeCategory(row) {
  // [ADMIN_CATEGORIES] Returns null if no category row was provided.
  if (!row) return null;
  // [ADMIN_CATEGORIES] Resolves the default Lucide icon name if this row is one of the seeded default categories.
  const icon = getDefaultCategoryIcon(row.id);
  // [ADMIN_CATEGORIES] Marks whether this category is a built-in default category that uses an icon instead of a custom uploaded photo.
  const isDefault = Boolean(icon);
  // [ADMIN_CATEGORIES] Maps the category's identity, icon, image, stock status, visibility, and timestamps into JSON.
  return {
    id: row.id,
    name: row.name,
    slug: row.slug,
    icon,
    isDefault,
    image: isDefault ? '' : row.image || '',
    stockStatus: row.stock_status || 'In stock',
    visibility: row.visibility || 'Visible in shop',
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

// [ADMIN_PRODUCTS] Converts a database product row into a full camelCase product object including parsed gallery, colors, specs, and availability flags.
function serializeProduct(row) {
  // [ADMIN_PRODUCTS] Returns null if no product row was found.
  if (!row) return null;
  // [ADMIN_PRODUCTS] Parses the stored JSON array of extra gallery image URLs safely.
  const gallery = safeJsonParse(row.gallery_json || '[]', []);
  // [ADMIN_PRODUCTS] Parses the stored JSON object of technical specifications safely.
  const specs = safeJsonParse(row.specs_json || '{}', {});
  // [ADMIN_PRODUCTS] Parses the stored color variants JSON array, trims each label, and removes blank entries.
  const colors = safeJsonParse(row.colors_json || '[]', [])
    .map((c) => String(c || '').trim())
    .filter(Boolean);

  // [ADMIN_PRODUCTS] Normalizes the product's inventory count to a non-negative number.
  const stock = Math.max(0, Number(row.stock) || 0);
  // [ADMIN_PRODUCTS] Reads the product's visibility label, defaulting to Published if unset.
  const visibilityStatus = row.visibility_status || 'Published';
  // [ADMIN_PRODUCTS] Computes whether the product should appear on the storefront based on both its flag and non-Hidden status.
  const showOnWebsite = Boolean(row.show_on_website) && visibilityStatus !== 'Hidden';
  // [ADMIN_PRODUCTS] Determines whether customers can currently purchase the product by requiring Published status and positive stock.
  const inStock = visibilityStatus === 'Published' && stock > 0;

  // [ADMIN_PRODUCTS] Returns the normalized camelCase product payload with pricing, stock, media, and specifications.
  return {
    id: row.id,
    name: row.name,
    slug: row.slug,
    category: row.category,
    categorySlug: slugify(row.category),
    brand: row.brand || specs.brand || 'NIHAYA',
    description: row.description || '',
    boxContents: row.box_contents || '',
    price: Number(row.price) || 0,
    stock,
    inStock,
    sales: Number(row.sales) || 0,
    featured: Boolean(row.featured),
    showOnWebsite,
    visibilityStatus,
    image: row.image || '',
    gallery,
    colors,
    specs,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

// [STOREFRONT_CATALOG] Strips internal admin fields from a serialized product so only public-safe catalog details are sent to shoppers.
function serializePublicProduct(row) {
  // [STOREFRONT_CATALOG] Builds the standard normalized product object from the SQLite row first.
  const product = serializeProduct(row);
  // [STOREFRONT_CATALOG] Returns null if the product row was missing.
  if (!product) return null;
  // [STOREFRONT_CATALOG] Excludes internal admin fields showOnWebsite and updatedAt while keeping all customer-facing fields.
  const { showOnWebsite, updatedAt, ...publicFields } = product;
  // [STOREFRONT_CATALOG] Returns the public-safe product object for the storefront catalog.
  return publicFields;
}

// [ADMIN_ORDERS] Converts a database order row into a detailed camelCase order object for the admin orders dashboard.
function serializeOrder(row) {
  // [ADMIN_ORDERS] Returns null if no order row was found.
  if (!row) return null;
  // [ADMIN_ORDERS] Safely parses the stored JSON list of purchased line items.
  const rawItems = safeJsonParse(row.items_json || '[]', []);
  // [ADMIN_ORDERS] Normalizes each order item so product ID, name, color, positive quantity, price, and image are consistent.
  const items = rawItems.map((item) => ({
    productId: item.productId || item.id || '',
    name: item.name || 'Product',
    color: String(item.color || '').trim(),
    qty: Math.max(1, Number(item.qty ?? item.quantity) || 1),
    price: Number(item.price) || 0,
    image: item.image || '',
  }));

  // [ADMIN_ORDERS] Initializes the short one-line item summary displayed in the admin orders table.
  let itemSummary = 'No items';
  // [ADMIN_ORDERS] Formats a concise summary from the first item and counts any additional products when items exist.
  if (items.length > 0) {
    // [ADMIN_ORDERS] Selects the first item in the order as the headline product for the summary.
    const first = items[0];
    // [ADMIN_ORDERS] Appends the chosen color variant in parentheses when the customer selected one.
    const label = first.color ? `${first.name} (${first.color})` : first.name;
    // [ADMIN_ORDERS] Formats the final summary string with quantity and a "+ N more" suffix for multi-item orders.
    itemSummary = items.length > 1
      ? `${label} × ${first.qty} + ${items.length - 1} more`
      : `${label} × ${first.qty}`;
  }

  // [ADMIN_ORDERS] Sums the quantities of all line items to calculate the total number of units in the order.
  const totalQty = items.reduce((sum, item) => sum + item.qty, 0);

  // [ADMIN_ORDERS] Returns the complete camelCase order object including customer details, totals, status, and protected proof URL.
  return {
    id: row.id,
    customerName: row.customer_name,
    fullCustomer: row.customer_name,
    email: row.email,
    phone: row.phone || '',
    mobile: row.phone || '',
    address: row.address || '',
    deliveryMethod: row.delivery_method || 'Delivery (LBC)',
    courier: row.courier || 'LBC',
    trackingNumber: row.tracking_number || '',
    paymentMethod: row.payment_method || 'QRPh',
    paymentStatus: row.payment_status || 'Payment Pending',
    paymentVerifiedAt: row.payment_verified_at || null,
    status: row.status || 'Pending',
    items,
    item: itemSummary,
    qty: totalQty || 1,
    subtotal: Number(row.subtotal) || 0,
    promoCode: row.promo_code || '',
    discount: Number(row.discount) || 0,
    shipping: Number(row.shipping) || 0,
    shippingFee: Number(row.shipping) || 0,
    total: Number(row.total) || 0,
    proofOfPayment: row.proof_of_payment ? `/api/orders/${encodeURIComponent(row.id)}/proof` : '',
    notes: row.notes || '',
    date: row.created_at ? row.created_at.slice(0, 10) : '',
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

// [ORDER_TRACKING] Builds a privacy-safe order status summary for customers viewing their Order Confirmation or Tracking page without exposing personal contact data.
function serializePublicOrderStatus(row, includeTrackingToken = false) {
  // [ORDER_TRACKING] Returns null if no matching order row exists.
  if (!row) return null;
  // [ORDER_TRACKING] Safely parses the order's stored JSON items list for the customer receipt breakdown.
  const rawItems = safeJsonParse(row.items_json || '[]', []);
  // [ORDER_TRACKING] Assembles only non-sensitive order progress, delivery, payment, total, and item fields for public tracking.
  const result = {
    id: row.id,
    orderNumber: `#${row.id}`,
    status: row.status || 'Pending',
    deliveryMethod: row.delivery_method || 'Delivery (LBC)',
    courier: row.courier || 'LBC',
    trackingNumber: row.tracking_number || '',
    paymentStatus: row.payment_status || 'Payment Pending',
    paymentMethod: row.payment_method || 'QRPh',
    subtotal: Number(row.subtotal) || 0,
    promoCode: row.promo_code || '',
    discount: Number(row.discount) || 0,
    shipping: Number(row.shipping) || 0,
    total: Number(row.total) || 0,
    items: rawItems.map((item) => ({
      name: item.name,
      qty: Number(item.qty) || 1,
      price: Number(item.price) || 0,
    })),
    date: row.created_at ? row.created_at.slice(0, 10) : '',
    updatedAt: row.updated_at,
  };
  // [ORDER_TRACKING] Includes the secret tracking token only when explicitly requested right after checkout so the customer can bookmark it.
  if (includeTrackingToken && row.tracking_token) {
    // [ORDER_TRACKING] Attaches the order's tracking token to the confirmation response payload.
    result.trackingToken = row.tracking_token;
  }
  // [ORDER_TRACKING] Returns the privacy-safe order status object to the frontend.
  return result;
}

// [ADMIN_CUSTOMERS] Converts a database customer row into a camelCase record for the admin customers directory.
function serializeCustomer(row) {
  // [ADMIN_CUSTOMERS] Returns null if no customer record was provided.
  if (!row) return null;
  // [ADMIN_CUSTOMERS] Maps the customer's contact details, order count, total spent, status, and join date into JSON.
  return {
    id: row.id,
    name: row.name,
    email: row.email,
    phone: row.phone || '',
    address: row.address || '',
    orders: Number(row.orders_count) || 0,
    totalSpent: Number(row.total_spent) || 0,
    status: row.status || 'New',
    joined: row.created_at ? row.created_at.slice(0, 10) : '',
    createdAt: row.created_at,
  };
}

// [PROMOTIONS] Converts a database promotion row into a camelCase voucher object for the admin panel and storefront checkout.
function serializePromotion(row) {
  // [PROMOTIONS] Returns null if no promotion row was found.
  if (!row) return null;
  // [PROMOTIONS] Maps the promotion's name, promo code, discount rule, active period, and status into JSON.
  return {
    id: row.id,
    name: row.name,
    subtitle: row.subtitle || '',
    scope: row.scope || '',
    code: row.code || '',
    discount: row.discount || '',
    period: row.period || '',
    status: row.status || 'Active',
  };
}

// [HOMEPAGE_BANNER] Converts the singleton banner row into a camelCase object for displaying the storefront hero and tracking banner analytics.
function serializeBanner(row) {
  // [HOMEPAGE_BANNER] Returns null if no banner row exists.
  if (!row) return null;
  // [HOMEPAGE_BANNER] Maps the banner headline, call-to-action, active state, schedule, and click metrics into JSON.
  return {
    title: row.title || '',
    subtitle: row.subtitle || '',
    cta: row.cta || 'Shop now',
    active: Boolean(row.active),
    schedule: row.schedule || '',
    impressions: Number(row.impressions) || 0,
    clicks: Number(row.clicks) || 0,
    clickRate: row.click_rate || '0%',
  };
}

// [PAYMENT_SETTINGS] Converts the singleton payment_settings row into a camelCase object for checkout QRPh payment and delivery/pickup options.
function serializePaymentSettings(row) {
  // [PAYMENT_SETTINGS] Returns null if no payment settings record was found.
  if (!row) return null;
  // [PAYMENT_SETTINGS] Parses the configured shipping fee from SQLite into a numeric value.
  const rawFee = Number(row.shipping_fee);
  // [PAYMENT_SETTINGS] Uses the stored shipping fee if it is a valid non-negative number, otherwise falls back to 250 pesos.
  const shippingFee = Number.isFinite(rawFee) && rawFee >= 0 ? rawFee : 250;
  // [PAYMENT_SETTINGS] Returns the normalized QRPh account details, shipping fee, delivery label, and store pickup settings.
  return {
    methodLabel: row.method_label || 'QRPh',
    accountName: row.account_name || 'NIHAYA Cellphone & Accessories',
    accountNumber: row.account_number || '',
    bankOrWallet: row.bank_or_wallet || 'QRPh (GCash, Maya, GoTyme & PH Banks)',
    qrImage: row.qr_image || '',
    instructions:
      row.instructions ||
      'Scan the QRPh code using GCash, Maya, GoTyme, or any QRPh-supported banking app and upload your receipt.',
    shippingFee,
    deliveryLabel: row.delivery_label || 'Delivery (LBC)',
    pickupEnabled: row.pickup_enabled === undefined ? true : Boolean(row.pickup_enabled),
    pickupLabel: row.pickup_label || 'Store Pickup (Daet)',
    pickupAddress: row.pickup_address || 'Dolor Hotel Bldg., Vinzons Ave, Daet, Camarines Norte',
    pickupHours: row.pickup_hours || 'Mon – Sun, 9:00 AM – 9:00 PM',
    updatedAt: row.updated_at || '',
  };
}

// [CUSTOMER_INQUIRIES] Converts a database contact inquiry row into a camelCase message object for the admin inbox.
function serializeInquiry(row) {
  // [CUSTOMER_INQUIRIES] Returns null if no inquiry row was found.
  if (!row) return null;
  // [CUSTOMER_INQUIRIES] Maps the sender's name, email, message, read status, and formatted date into JSON.
  return {
    id: row.id,
    name: row.name,
    email: row.email,
    message: row.message,
    status: row.status || 'Unread',
    date: row.created_at ? row.created_at.slice(0, 10) : '',
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

module.exports = {
  db,
  DB_PATH,
  UPLOADS_DIR,
  PRIVATE_UPLOADS_DIR,
  HttpError,
  hashPassword,
  verifyPassword,
  safeEqual,
  hashToken,
  slugify,
  safeJsonParse,
  normalizeVisibility,
  persistUploadedFile,
  persistGallery,
  deleteUploadIfUnused,
  runInTransaction,
  serializeAdmin,
  DEFAULT_CATEGORY_ICONS,
  getDefaultCategoryIcon,
  isDefaultCategoryId,
  serializeCategory,
  serializeProduct,
  serializePublicProduct,
  serializeOrder,
  serializePublicOrderStatus,
  serializeCustomer,
  serializePromotion,
  serializeBanner,
  serializePaymentSettings,
  serializeInquiry,
};
