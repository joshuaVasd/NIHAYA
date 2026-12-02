// [FILE: backend/db.js] SQLite database setup, tables, password security, file uploads, and data formatters.
// QUICK CTRL+F: [FIND: ENV CONFIG] [FIND: PASSWORD HASH] [FIND: PRODUCT VISIBILITY] [FIND: FILE UPLOAD] [FIND: DATABASE TABLES] [FIND: SERIALIZERS]
// Connected to: backend/server.js (imports database and helpers), backend/data/nihaya.db (SQLite file).

'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');

const DATA_DIR = path.join(__dirname, 'data');
const UPLOADS_DIR = path.join(__dirname, 'uploads');
const PRIVATE_UPLOADS_DIR = path.join(__dirname, 'private_uploads');
const DB_PATH = path.join(DATA_DIR, 'nihaya.db');

fs.mkdirSync(DATA_DIR, { recursive: true });
fs.mkdirSync(UPLOADS_DIR, { recursive: true });
fs.mkdirSync(PRIVATE_UPLOADS_DIR, { recursive: true });

class HttpError extends Error {
  constructor(status, message, extra = null) {
    super(message);
    this.name = 'HttpError';
    this.status = status;
    this.expose = true;
    this.extra = extra;
  }
}

// [FIND: ENV CONFIG] What it does: Loads secret keys and settings from backend/.env into process.env. Connected to: backend/.env, backend/server.js, backend/mailer.js.
function loadEnvFile() {
  const envPath = path.join(__dirname, '.env');
  if (!fs.existsSync(envPath)) return;
  const lines = fs.readFileSync(envPath, 'utf8').split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eqIdx = line.indexOf('=');
    if (eqIdx === -1) continue;
    const key = line.slice(0, eqIdx).trim();
    const val = line.slice(eqIdx + 1).trim().replace(/^['"]|['"]$/g, '');
    if (key && process.env[key] === undefined) {
      process.env[key] = val;
    }
  }
}

loadEnvFile();

const ARGON2_PARAMS = Object.freeze({
  memory: 65536,
  passes: 3,
  parallelism: 1,
  tagLength: 32,
});

const HAS_NATIVE_ARGON2 = typeof crypto.argon2Sync === 'function';

// [FIND: PASSWORD HASH] What it does: Scrambles a plain-text password using Argon2id (or scrypt fallback) before saving to database. Connected to: admin login, password reset, and My Account password change in backend/server.js.
function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  if (HAS_NATIVE_ARGON2) {
    const derived = crypto.argon2Sync('argon2id', {
      message: Buffer.from(String(password), 'utf8'),
      nonce: salt,
      passes: ARGON2_PARAMS.passes,
      memory: ARGON2_PARAMS.memory,
      parallelism: ARGON2_PARAMS.parallelism,
      tagLength: ARGON2_PARAMS.tagLength,
    });
    return `argon2id$m=${ARGON2_PARAMS.memory},t=${ARGON2_PARAMS.passes},p=${ARGON2_PARAMS.parallelism}$${salt.toString('hex')}$${derived.toString('hex')}`;
  }
  const saltHex = salt.toString('hex');
  const derived = crypto.scryptSync(String(password), saltHex, 64);
  return `${saltHex}:${derived.toString('hex')}`;
}

// [FIND: PASSWORD VERIFY] What it does: Safely checks if a typed password matches the hashed password stored in the admins table. Connected to: /api/auth/login and /api/account/password in backend/server.js.
function verifyPassword(password, storedHash) {
  if (!storedHash || typeof storedHash !== 'string') return { valid: false, needsRehash: false };

  if (storedHash.startsWith('argon2id$')) {
    if (!HAS_NATIVE_ARGON2) return { valid: false, needsRehash: false };
    const parts = storedHash.split('$');
    if (parts.length !== 4) return { valid: false, needsRehash: false };
    const paramMap = Object.fromEntries(
      parts[1].split(',').map((kv) => {
        const [k, v] = kv.split('=');
        return [k, Number(v)];
      })
    );
    const salt = Buffer.from(parts[2], 'hex');
    const expected = Buffer.from(parts[3], 'hex');
    if (!salt.length || !expected.length) return { valid: false, needsRehash: false };

    const derived = crypto.argon2Sync('argon2id', {
      message: Buffer.from(String(password), 'utf8'),
      nonce: salt,
      passes: paramMap.t || ARGON2_PARAMS.passes,
      memory: paramMap.m || ARGON2_PARAMS.memory,
      parallelism: paramMap.p || ARGON2_PARAMS.parallelism,
      tagLength: expected.length,
    });
    if (derived.length !== expected.length) return { valid: false, needsRehash: false };
    const valid = crypto.timingSafeEqual(derived, expected);
    return { valid, needsRehash: false };
  }

  if (storedHash.includes(':')) {
    const [salt, keyHex] = storedHash.split(':');
    const derived = crypto.scryptSync(String(password), salt, 64);
    const keyBuf = Buffer.from(keyHex, 'hex');
    if (derived.length !== keyBuf.length) return { valid: false, needsRehash: false };
    const valid = crypto.timingSafeEqual(derived, keyBuf);
    return { valid, needsRehash: valid && HAS_NATIVE_ARGON2 };
  }

  return { valid: false, needsRehash: false };
}

// [FIND: TIMING SAFE COMPARE] What it does: Compares two secret strings in constant time to stop timing attacks. Connected to: verifyPassword and CSRF token checks.
function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

// [FIND: TOKEN HASH] What it does: Hashes session tokens and password reset tokens with SHA-256 before storing in SQLite. Connected to: admin_sessions and password_resets tables in backend/server.js.
function hashToken(token) {
  return crypto.createHash('sha256').update(String(token)).digest('hex');
}

// [FIND: SLUGIFY] What it does: Converts names like "Smart Watches" into clean URL slugs like "smart-watches". Connected to: categories and products routes in backend/server.js.
function slugify(value) {
  return (
    String(value || '')
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '') || 'item'
  );
}

// [FIND: PRODUCT VISIBILITY] What it does: Keeps product visibility status, Show on Website toggle, and stock level in sync (forces Out of Stock when stock is 0). Connected to: admin/js/app.js product forms and backend/server.js product routes.
function normalizeVisibility(visibilityStatus, showOnWebsite, stock) {
  const numericStock = Math.max(0, Math.floor(Number(stock) || 0));
  const rawStatus = String(visibilityStatus || '').trim();

  if (rawStatus === 'Hidden') {
    return { visibilityStatus: 'Hidden', showOnWebsite: 0 };
  }
  if (rawStatus === 'Out of Stock') {
    return { visibilityStatus: 'Out of Stock', showOnWebsite: 1 };
  }
  if (rawStatus === 'Published') {
    if (showOnWebsite === false || showOnWebsite === 0) {
      return { visibilityStatus: 'Hidden', showOnWebsite: 0 };
    }
    if (numericStock <= 0) {
      return { visibilityStatus: 'Out of Stock', showOnWebsite: 1 };
    }
    return { visibilityStatus: 'Published', showOnWebsite: 1 };
  }

  if (showOnWebsite === false || showOnWebsite === 0) {
    return { visibilityStatus: 'Hidden', showOnWebsite: 0 };
  }
  if (numericStock <= 0) {
    return { visibilityStatus: 'Out of Stock', showOnWebsite: 1 };
  }
  return { visibilityStatus: 'Published', showOnWebsite: 1 };
}

// [FIND: FILE MAGIC BYTES] What it does: Checks the real file signature bytes to allow only genuine PNG, JPEG, WebP, GIF, or PDF uploads. Connected to: persistUploadedFile and proof-of-payment/product uploads.
function detectFileTypeByMagicBytes(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 12) return null;

  if (
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47 &&
    buffer[4] === 0x0d &&
    buffer[5] === 0x0a &&
    buffer[6] === 0x1a &&
    buffer[7] === 0x0a
  ) {
    return { ext: 'png', mime: 'image/png' };
  }

  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return { ext: 'jpg', mime: 'image/jpeg' };
  }

  if (
    buffer.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buffer.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return { ext: 'webp', mime: 'image/webp' };
  }

  const gifSig = buffer.subarray(0, 6).toString('ascii');
  if (gifSig === 'GIF87a' || gifSig === 'GIF89a') {
    return { ext: 'gif', mime: 'image/gif' };
  }

  if (buffer.subarray(0, 5).toString('ascii') === '%PDF-') {
    return { ext: 'pdf', mime: 'application/pdf' };
  }

  return null;
}

// [FIND: FILE UPLOAD] What it does: Validates a base64 upload (size + real file type) and saves it into backend/uploads or backend/private_uploads. Connected to: products, categories, payment QR, and order proof uploads in backend/server.js.
function persistUploadedFile(value, prefix = 'img', { allowPdf = false, isPrivate = false } = {}) {
  if (!value || typeof value !== 'string') return '';
  const trimmed = value.trim();
  if (!trimmed) return '';

  if (!isPrivate && /^\/uploads\/[a-z0-9_-]+\.(png|jpg|webp|gif|pdf)$/i.test(trimmed)) {
    return trimmed;
  }

  const pattern = allowPdf
    ? /^data:(image\/(?:png|jpeg|jpg|webp|gif)|application\/pdf);base64,([A-Za-z0-9+/=]+)$/i
    : /^data:(image\/(?:png|jpeg|jpg|webp|gif));base64,([A-Za-z0-9+/=]+)$/i;

  const match = trimmed.match(pattern);
  if (!match) {
    throw new HttpError(
      400,
      allowPdf
        ? 'Unsupported file type. Upload a valid PNG, JPG, WEBP, GIF, or PDF file.'
        : 'Unsupported image type. Upload a valid PNG, JPG, WEBP, or GIF image.'
    );
  }

  const buffer = Buffer.from(match[2], 'base64');
  if (buffer.length === 0 || buffer.length > 5 * 1024 * 1024) {
    throw new HttpError(400, 'Uploaded file must be between 1 byte and 5 MB.');
  }

  const detected = detectFileTypeByMagicBytes(buffer);
  if (!detected || (!allowPdf && detected.ext === 'pdf')) {
    throw new HttpError(400, 'File content failed signature verification. Upload a genuine image file.');
  }

  const safePrefix = String(prefix || 'img').replace(/[^a-z0-9_-]/gi, '') || 'img';
  const fileName = `${safePrefix}-${Date.now()}-${crypto.randomBytes(8).toString('hex')}.${detected.ext}`;
  if (isPrivate) {
    fs.writeFileSync(path.join(PRIVATE_UPLOADS_DIR, fileName), buffer, { mode: 0o600 });
    return fileName;
  }
  fs.writeFileSync(path.join(UPLOADS_DIR, fileName), buffer, { mode: 0o644 });
  return `/uploads/${fileName}`;
}

// [FIND: PRODUCT GALLERY UPLOAD] What it does: Saves up to 5 extra product gallery photos to disk and returns their URLs. Connected to: Add/Edit Product in admin/js/app.js and backend/server.js.
function persistGallery(gallery) {
  if (!Array.isArray(gallery)) return [];
  if (gallery.length > 6) {
    throw new HttpError(400, 'A product may include at most 6 gallery images.');
  }
  const saved = [];
  for (const item of gallery) {
    const url = persistUploadedFile(item, 'gallery');
    if (url) saved.push(url);
  }
  return saved;
}

// [FIND: DATABASE CONNECTION] What it does: Opens the SQLite database file (backend/data/nihaya.db) and turns on foreign keys and WAL mode. Connected to: backend/data/nihaya.db.
const db = new DatabaseSync(DB_PATH);
db.exec('PRAGMA foreign_keys = ON;');
db.exec('PRAGMA journal_mode = WAL;');
db.exec('PRAGMA busy_timeout = 5000;');

// [FIND: DATABASE TRANSACTION] What it does: Runs multiple SQL queries together so either all succeed or all roll back safely. Connected to: order creation and order cancellation stock restore in backend/server.js.
function runInTransaction(fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (err) {
    try {
      db.exec('ROLLBACK');
    } catch {

    }
    throw err;
  }
}

// [FIND: DATABASE MIGRATION] What it does: Adds a missing column to an existing SQLite table without deleting existing data. Connected to: initSchema.
function ensureColumn(tableName, columnName, columnDef) {
  const cols = db.prepare(`PRAGMA table_info(${tableName})`).all();
  if (!cols.some((c) => c.name === columnName)) {
    db.exec(`ALTER TABLE ${tableName} ADD COLUMN ${columnName} ${columnDef}`);
  }
}

// [FIND: DATABASE TABLES] What it does: Creates all SQLite tables (admins, admin_sessions, password_resets, categories, products, customers, orders, promotions, banners, payment_settings, inquiries, store_visits) and default seed data. Connected to: backend/server.js startup.
function initSchema() {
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
      shipping REAL NOT NULL DEFAULT 0,
      total REAL NOT NULL DEFAULT 0,
      proof_of_payment TEXT NOT NULL DEFAULT '',
      notes TEXT NOT NULL DEFAULT '',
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

  ensureColumn('admins', 'failed_login_attempts', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumn('admins', 'locked_until', 'TEXT');
  ensureColumn('sessions', 'csrf_token', "TEXT NOT NULL DEFAULT ''");
  ensureColumn('sessions', 'idle_expires_at', "TEXT NOT NULL DEFAULT ''");
  ensureColumn('orders', 'tracking_token', 'TEXT');
  ensureColumn('orders', 'idempotency_key', 'TEXT');
  ensureColumn('orders', 'confirmation_email_sent_at', 'TEXT');
  ensureColumn('orders', 'delivery_method', "TEXT NOT NULL DEFAULT 'Delivery (LBC)'");
  ensureColumn('orders', 'courier', "TEXT NOT NULL DEFAULT 'LBC'");
  ensureColumn('orders', 'tracking_number', "TEXT NOT NULL DEFAULT ''");
  ensureColumn('payment_settings', 'shipping_fee', 'REAL NOT NULL DEFAULT 250');
  ensureColumn('payment_settings', 'delivery_label', "TEXT NOT NULL DEFAULT 'Delivery (LBC)'");
  ensureColumn('payment_settings', 'pickup_enabled', 'INTEGER NOT NULL DEFAULT 1');
  ensureColumn('payment_settings', 'pickup_label', "TEXT NOT NULL DEFAULT 'Store Pickup (Daet)'");
  ensureColumn(
    'payment_settings',
    'pickup_address',
    "TEXT NOT NULL DEFAULT 'Dolor Hotel Bldg., Vinzons Ave, Daet, Camarines Norte'"
  );
  ensureColumn('payment_settings', 'pickup_hours', "TEXT NOT NULL DEFAULT 'Mon – Sun, 9:00 AM – 9:00 PM'");
  ensureColumn('products', 'colors_json', "TEXT NOT NULL DEFAULT '[]'");
  ensureColumn('orders', 'promo_code', "TEXT NOT NULL DEFAULT ''");
  ensureColumn('orders', 'discount', 'REAL NOT NULL DEFAULT 0');
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_orders_idempotency ON orders(idempotency_key) WHERE idempotency_key IS NOT NULL;');
  db.exec('CREATE INDEX IF NOT EXISTS idx_sessions_admin_id ON sessions(admin_id);');
  db.exec('CREATE INDEX IF NOT EXISTS idx_products_public ON products(show_on_website, visibility_status);');
  db.exec('CREATE INDEX IF NOT EXISTS idx_reset_tokens_admin_id ON password_reset_tokens(admin_id);');
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_site_visits_unique_day ON site_visits(visitor_hash, visit_date);');
  db.exec('CREATE INDEX IF NOT EXISTS idx_site_visits_date ON site_visits(visit_date);');

  const catCount = db.prepare('SELECT COUNT(*) AS count FROM categories').get().count;
  if (catCount === 0) {
    const now = new Date().toISOString();
    const defaults = ['Cellphone', 'Laptop', 'Airbuds', 'Charger', 'Powerbank'];
    const insertCat = db.prepare(
      `INSERT INTO categories (id, name, slug, image, stock_status, visibility, created_at, updated_at)
       VALUES (?, ?, ?, '', 'In stock', 'Visible in shop', ?, ?)`
    );
    for (const name of defaults) {
      const slug = slugify(name);
      insertCat.run(`cat-${slug}`, name, slug, now, now);
    }
  }

  const bannerRow = db.prepare('SELECT id FROM banner WHERE id = 1').get();
  if (!bannerRow) {
    db.prepare(
      `INSERT INTO banner (id, title, subtitle, cta, active, schedule, impressions, clicks, click_rate, updated_at)
       VALUES (1, 'Welcome to NIHAYA', 'Authentic cellphones, laptops & accessories', 'Shop now', 1, 'Always on', 0, 0, '0%', ?)`
    ).run(new Date().toISOString());
  }

  const paymentRow = db.prepare('SELECT id FROM payment_settings WHERE id = 1').get();
  if (!paymentRow) {
    db.prepare(
      `INSERT INTO payment_settings (id, method_label, account_name, account_number, bank_or_wallet, qr_image, instructions, updated_at)
       VALUES (1, 'QRPh', 'NIHAYA Cellphone & Accessories', '0917 123 4567', 'QRPh (GCash, Maya, GoTyme & PH Banks)', '', 'Scan the QRPh code using GCash, Maya, GoTyme, or any QRPh-supported banking app and upload your receipt.', ?)`
    ).run(new Date().toISOString());
  }

  const adminCount = db.prepare('SELECT COUNT(*) AS count FROM admins').get().count;
  if (adminCount === 0) {
    const username = process.env.ADMIN_USERNAME;
    const email = process.env.ADMIN_EMAIL;
    const password = process.env.ADMIN_PASSWORD;
    const fullName = process.env.ADMIN_FULL_NAME || 'Nihaya Admin';
    const mobile = process.env.ADMIN_MOBILE || '';

    if (username && email && password) {
      const now = new Date().toISOString();
      db.prepare(
        `INSERT INTO admins (id, full_name, username, email, mobile, role, role_code, photo, password_hash, failed_login_attempts, locked_until, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 'Admin', 'admin', '', ?, 0, NULL, ?, ?)`
      ).run(
        'ADM-1',
        fullName,
        username.trim(),
        email.trim().toLowerCase(),
        mobile,
        hashPassword(password),
        now,
        now
      );
      console.log(`[NIHAYA DB] Seeded admin account "${username}" with Argon2id password hash.`);
    } else {
      console.warn(
        '[NIHAYA DB] No admin account exists yet. Configure ADMIN_USERNAME, ADMIN_EMAIL, and ADMIN_PASSWORD in backend/.env.'
      );
    }
  } else if (process.env.ADMIN_PASSWORD) {

    const admins = db.prepare('SELECT id, password_hash FROM admins').all();
    for (const adm of admins) {
      if (adm.password_hash && !adm.password_hash.startsWith('argon2id$')) {
        const check = verifyPassword(process.env.ADMIN_PASSWORD, adm.password_hash);
        if (check.valid) {
          db.prepare('UPDATE admins SET password_hash = ?, updated_at = ? WHERE id = ?').run(
            hashPassword(process.env.ADMIN_PASSWORD),
            new Date().toISOString(),
            adm.id
          );
          console.log('[NIHAYA DB] Upgraded existing admin password hash to Argon2id.');
        }
      }
    }
  }
}

initSchema();

// [FIND: SERIALIZER ADMIN] What it does: Formats an admin database row into safe JSON (hides password_hash). Connected to: /api/auth/login, /api/auth/me, /api/account/profile.
function serializeAdmin(row) {
  if (!row) return null;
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

// [FIND: SERIALIZER CATEGORY] What it does: Formats a category database row into clean JSON for admin and customer pages. Connected to: /api/categories and /api/public/categories.
function serializeCategory(row) {
  if (!row) return null;
  return {
    id: row.id,
    name: row.name,
    slug: row.slug,
    image: row.image || '',
    stockStatus: row.stock_status || 'In stock',
    visibility: row.visibility || 'Visible in shop',
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

// [FIND: SERIALIZER PRODUCT ADMIN] What it does: Formats a product row with parsed specs, colors, and gallery JSON for Admin pages. Connected to: /api/products in backend/server.js and admin/js/app.js.
function serializeProduct(row) {
  if (!row) return null;
  let gallery = [];
  let specs = {};
  let colors = [];
  try {
    gallery = JSON.parse(row.gallery_json || '[]');
    if (!Array.isArray(gallery)) gallery = [];
  } catch {
    gallery = [];
  }
  try {
    specs = JSON.parse(row.specs_json || '{}');
    if (!specs || typeof specs !== 'object') specs = {};
  } catch {
    specs = {};
  }
  try {
    colors = JSON.parse(row.colors_json || '[]');
    if (!Array.isArray(colors)) colors = [];
    colors = colors.map((c) => String(c || '').trim()).filter(Boolean);
  } catch {
    colors = [];
  }

  const stock = Math.max(0, Number(row.stock) || 0);
  const visibilityStatus = row.visibility_status || 'Published';
  const showOnWebsite = Boolean(row.show_on_website) && visibilityStatus !== 'Hidden';
  const inStock = visibilityStatus === 'Published' && stock > 0;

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

// [FIND: SERIALIZER PRODUCT PUBLIC] What it does: Formats a product row with safe public fields for the customer storefront. Connected to: /api/public/products and customer/js/app.js.
function serializePublicProduct(row) {
  const full = serializeProduct(row);
  if (!full) return null;
  return {
    id: full.id,
    name: full.name,
    slug: full.slug,
    category: full.category,
    categorySlug: full.categorySlug,
    brand: full.brand,
    description: full.description,
    boxContents: full.boxContents,
    price: full.price,
    stock: full.stock,
    inStock: full.inStock,
    sales: full.sales,
    featured: full.featured,
    visibilityStatus: full.visibilityStatus,
    image: full.image,
    gallery: full.gallery,
    colors: full.colors,
    specs: full.specs,
    createdAt: full.createdAt,
  };
}

// [FIND: SERIALIZER ORDER ADMIN] What it does: Formats an order row (items, totals, delivery/pickup info, proof URL) for the Admin Orders page. Connected to: /api/orders and admin/js/app.js.
function serializeOrder(row) {
  if (!row) return null;
  let items = [];
  try {
    items = JSON.parse(row.items_json || '[]');
    if (!Array.isArray(items)) items = [];
  } catch {
    items = [];
  }
  const normalizedItems = items.map((i) => ({
    productId: i.productId || i.id || '',
    name: i.name || 'Product',
    color: String(i.color || '').trim(),
    qty: Math.max(1, Number(i.qty ?? i.quantity) || 1),
    price: Number(i.price) || 0,
    image: i.image || '',
  }));
  const firstItem = normalizedItems[0];
  const firstLabel = firstItem
    ? `${firstItem.name}${firstItem.color ? ` (${firstItem.color})` : ''}`
    : '';
  const itemSummary = firstItem
    ? normalizedItems.length > 1
      ? `${firstLabel} × ${firstItem.qty} + ${normalizedItems.length - 1} more`
      : `${firstLabel} × ${firstItem.qty}`
    : 'No items';
  const totalQty = normalizedItems.reduce((sum, i) => sum + i.qty, 0);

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
    items: normalizedItems,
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

// [FIND: SERIALIZER ORDER TRACKING] What it does: Formats limited order tracking details for the customer Order Confirmation page (protects buyer privacy). Connected to: /api/public/orders/:id and customer/order-confirmation.html.
function serializePublicOrderStatus(row, includeTrackingToken = false) {
  if (!row) return null;
  let items = [];
  try {
    items = JSON.parse(row.items_json || '[]');
    if (!Array.isArray(items)) items = [];
  } catch {
    items = [];
  }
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
    items: items.map((i) => ({
      name: i.name,
      qty: Number(i.qty) || 1,
      price: Number(i.price) || 0,
    })),
    date: row.created_at ? row.created_at.slice(0, 10) : '',
    updatedAt: row.updated_at,
  };
  if (includeTrackingToken && row.tracking_token) {
    result.trackingToken = row.tracking_token;
  }
  return result;
}

// [FIND: SERIALIZER CUSTOMER] What it does: Formats a customer database row with order counts and total spent. Connected to: /api/customers and admin/customers.html.
function serializeCustomer(row) {
  if (!row) return null;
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

// [FIND: SERIALIZER PROMOTION] What it does: Formats a marketing promo code row (code, discount, status, date range). Connected to: /api/marketing/promotions and checkout promo validation.
function serializePromotion(row) {
  if (!row) return null;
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

// [FIND: SERIALIZER BANNER] What it does: Formats the homepage hero banner settings row. Connected to: /api/marketing/banner and /api/public/banner.
function serializeBanner(row) {
  if (!row) return null;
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

// [FIND: SERIALIZER PAYMENT SETTINGS] What it does: Formats QRPh merchant info, shipping fee, and Store Pickup settings. Connected to: /api/settings/payment and /api/public/payment-settings.
function serializePaymentSettings(row) {
  if (!row) return null;
  const rawFee = Number(row.shipping_fee);
  const shippingFee = Number.isFinite(rawFee) && rawFee >= 0 ? rawFee : 250;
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

// [FIND: SERIALIZER INQUIRY] What it does: Formats a customer Contact Us message row for Admin Customers > Inquiries. Connected to: /api/inquiries and admin/customers.html.
function serializeInquiry(row) {
  if (!row) return null;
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

// [FIND: DB EXPORTS] What it does: Exports the database handle, security helpers, upload helpers, and serializers to backend/server.js.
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
  normalizeVisibility,
  persistUploadedFile,
  persistGallery,
  runInTransaction,
  serializeAdmin,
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

