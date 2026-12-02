// ============================================================================
// FILE: backend/routes/public.js
// WHAT IT DOES:
//   Handles all Customer Storefront (no login required) API endpoints:
//   - GET  /api/public/categories          -> Visible shop categories
//   - GET  /api/public/payment-settings    -> QRPh info, shipping fee, pickup rules
//   - POST /api/public/visit               -> Records a unique daily site visit
//   - GET  /api/public/banner              -> Homepage announcement banner (+impressions)
//   - POST /api/public/banner/click        -> Tracks homepage banner button clicks
//   - POST /api/public/inquiries           -> Saves a Contact Us message
//   - GET  /api/public/products/featured   -> Homepage Featured Arrival product
//   - GET  /api/public/products            -> Filtered & sorted storefront catalog
//   - GET  /api/public/products/:id        -> Single product details page
//   - GET  /api/public/orders/:id?token=.. -> Live customer order status tracking
//   - POST /api/public/promotions/validate -> Checks a promo code & calculates discount
//   - POST /api/public/orders              -> Places a new order (deducts stock + emails)
//
// SEARCH TAGS:
//   [SEARCH: PUBLIC-CATALOG]   [SEARCH: PUBLIC-BANNER]    [SEARCH: PUBLIC-INQUIRY]
//   [SEARCH: PUBLIC-PROMO]     [SEARCH: PUBLIC-CHECKOUT]  [SEARCH: PUBLIC-TRACKING]
// ============================================================================

'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const {
  db,
  PRIVATE_UPLOADS_DIR,
  HttpError,
  safeEqual,
  safeJsonParse,
  persistUploadedFile,
  runInTransaction,
  serializeCategory,
  serializePublicProduct,
  serializeOrder,
  serializePublicOrderStatus,
  serializeBanner,
  serializePaymentSettings,
} = require('../db');
const {
  ALLOWED_PAYMENT_METHODS,
  PHONE_RE,
  checkRateLimit,
  getClientIp,
  getPublicBaseUrl,
  buildOrderTrackingUrl,
  verifyTrustedOrigin,
  sendJson,
  readJsonBody,
  cleanText,
  cleanEmail,
  recordStorefrontVisit,
  evaluatePromotionForOrder,
  queryPublicProducts,
} = require('../helpers');
const { sendOrderConfirmationEmail, sendAdminNewOrderEmail } = require('../mailer');

// [STOREFRONT_CATALOG] Loads the store's shipping fee, delivery label, and pickup settings from the database with safe fallback defaults.
function loadStoreSettings() {
  // [STOREFRONT_CATALOG] Reads the saved payment settings row from SQLite and falls back to default LBC delivery and Daet store pickup details if none is configured.
  return (
    serializePaymentSettings(db.prepare('SELECT * FROM payment_settings WHERE id = 1').get()) || {
      shippingFee: 250,
      deliveryLabel: 'Delivery (LBC)',
      pickupEnabled: true,
      pickupLabel: 'Store Pickup (Daet)',
      pickupAddress: 'Dolor Hotel Bldg., Vinzons Ave, Daet, Camarines Norte',
    }
  );
}

// [STOREFRONT_CATALOG] Determines whether a customer's chosen delivery option represents store pickup instead of courier delivery.
function isPickupSelection(rawDelivery) {
  // [STOREFRONT_CATALOG] Normalizes the incoming delivery option to a lowercase trimmed string, defaulting to delivery when empty.
  const val = String(rawDelivery || 'delivery').trim().toLowerCase();
  // [STOREFRONT_CATALOG] Returns true when the normalized value matches pickup, store_pickup, or contains the word pickup.
  return val === 'pickup' || val === 'store_pickup' || val.includes('pickup');
}

// [SERVER_ROUTING] Routes incoming unauthenticated customer storefront API requests to their matching public endpoint handler.
async function handlePublicRoutes(req, res, method, pathname, parsedUrl) {
  // --------------------------------------------------------------------------
  // [SEARCH: PUBLIC-CATALOG] Categories, Payment Settings, Visit Tracking
  // --------------------------------------------------------------------------
  // [STOREFRONT_CATALOG] Returns all visible shop categories so customers can browse products by category.
  if (method === 'GET' && pathname === '/api/public/categories') {
    // [STOREFRONT_CATALOG] Queries SQLite for all categories that are not hidden from the shop, sorted alphabetically by name.
    const rows = db
      .prepare("SELECT * FROM categories WHERE visibility != 'Hidden from shop' ORDER BY name ASC")
      .all();
    // [STOREFRONT_CATALOG] Formats each category record for the storefront and sends the list back as a JSON response.
    sendJson(req, res, 200, rows.map(serializeCategory));
    // [STOREFRONT_CATALOG] Signals to the main router that this public categories request has been handled.
    return true;
  }

  // [STOREFRONT_CATALOG] Provides the store's QRPh payment details, shipping fee, and pickup configuration for checkout.
  if (method === 'GET' && pathname === '/api/public/payment-settings') {
    // [STOREFRONT_CATALOG] Loads the current store payment and shipping settings and returns them as JSON.
    sendJson(req, res, 200, loadStoreSettings());
    // [STOREFRONT_CATALOG] Signals to the main router that this payment settings request has been handled.
    return true;
  }

  // [VISIT_TRACKING] Records a customer's daily visit to a storefront page for traffic analytics.
  if (method === 'POST' && pathname === '/api/public/visit') {
    // [VISIT_TRACKING] Verifies that the visit tracking request came from a trusted storefront origin.
    verifyTrustedOrigin(req);
    // [VISIT_TRACKING] Checks the per-IP rate limit of 60 visit pings per 10 minutes to prevent analytics spam.
    const limit = checkRateLimit(`visit:${getClientIp(req)}`, 60, 10 * 60 * 1000);
    // [VISIT_TRACKING] Rejects the request with HTTP 429 if the visitor has exceeded the allowed visit-tracking rate.
    if (!limit.allowed) {
      // [VISIT_TRACKING] Sends a Too Many Requests JSON error to the throttled client.
      sendJson(req, res, 429, { message: 'Too many requests.' });
      // [VISIT_TRACKING] Stops processing and tells the router that the rate-limited request has been handled.
      return true;
    }
    // [VISIT_TRACKING] Parses the incoming JSON request body containing the visited page path.
    const body = await readJsonBody(req);
    // [VISIT_TRACKING] Sanitizes the submitted page path to at most 120 characters and defaults to the homepage slash if empty.
    const page = cleanText(body.page || '/', 120, 'Page') || '/';
    // [VISIT_TRACKING] Logs the unique daily storefront visit in the database using the visitor's request metadata and page path.
    recordStorefrontVisit(req, page);
    // [VISIT_TRACKING] Sends a simple success JSON acknowledgement back to the browser.
    sendJson(req, res, 200, { ok: true });
    // [VISIT_TRACKING] Signals to the main router that this visit tracking request has been handled.
    return true;
  }

  // --------------------------------------------------------------------------
  // [SEARCH: PUBLIC-BANNER] Homepage announcement banner + click metrics
  // --------------------------------------------------------------------------
  // [HOMEPAGE_BANNER] Fetches the homepage announcement banner for shoppers and increments its view count when active.
  if (method === 'GET' && pathname === '/api/public/banner') {
    // [HOMEPAGE_BANNER] Loads the singleton banner configuration row from the database.
    const row = db.prepare('SELECT * FROM banner WHERE id = 1').get();
    // [HOMEPAGE_BANNER] Returns a null JSON response if no homepage banner exists in the database.
    if (!row) {
      // [HOMEPAGE_BANNER] Sends null so the storefront knows not to display any announcement banner.
      sendJson(req, res, 200, null);
      // [HOMEPAGE_BANNER] Signals to the main router that the missing-banner response has been sent.
      return true;
    }

    // [HOMEPAGE_BANNER] Updates impression metrics and returns the active banner when the banner is currently turned on.
    if (row.active) {
      // [HOMEPAGE_BANNER] Increments the banner's total impression counter by one for this page view.
      const nextImpressions = (Number(row.impressions) || 0) + 1;
      // [HOMEPAGE_BANNER] Reads the banner's existing click count as a numeric value.
      const clicks = Number(row.clicks) || 0;
      // [HOMEPAGE_BANNER] Recalculates the banner's click-through rate percentage based on the updated impression count.
      const clickRate = nextImpressions > 0 ? `${((clicks / nextImpressions) * 100).toFixed(1)}%` : '0%';
      // [HOMEPAGE_BANNER] Saves the updated impression count and click-through rate back to the banner table.
      db.prepare('UPDATE banner SET impressions = ?, click_rate = ? WHERE id = 1').run(nextImpressions, clickRate);
      // [HOMEPAGE_BANNER] Sends the serialized active banner along with its freshly updated analytics counters.
      sendJson(req, res, 200, serializeBanner({ ...row, impressions: nextImpressions, click_rate: clickRate }));
      // [HOMEPAGE_BANNER] Signals to the main router that this active banner request has been handled.
      return true;
    }

    // [HOMEPAGE_BANNER] Sends the serialized inactive banner record without incrementing impressions.
    sendJson(req, res, 200, serializeBanner(row));
    // [HOMEPAGE_BANNER] Signals to the main router that this banner request has been handled.
    return true;
  }

  // [HOMEPAGE_BANNER] Records a customer click on the active homepage announcement banner to measure engagement.
  if (method === 'POST' && pathname === '/api/public/banner/click') {
    // [HOMEPAGE_BANNER] Verifies that the banner click event came from a trusted storefront origin.
    verifyTrustedOrigin(req);
    // [HOMEPAGE_BANNER] Enforces a rate limit of 30 banner click reports per IP every 10 minutes.
    const limit = checkRateLimit(`banner-click:${getClientIp(req)}`, 30, 10 * 60 * 1000);
    // [HOMEPAGE_BANNER] Blocks the click report with HTTP 429 when the client exceeds the allowed rate.
    if (!limit.allowed) {
      // [HOMEPAGE_BANNER] Sends a Too Many Requests JSON response to the rate-limited client.
      sendJson(req, res, 429, { message: 'Too many requests.' });
      // [HOMEPAGE_BANNER] Signals to the main router that the throttled banner click request has been handled.
      return true;
    }

    // [HOMEPAGE_BANNER] Fetches the current homepage banner record from SQLite.
    const row = db.prepare('SELECT * FROM banner WHERE id = 1').get();
    // [HOMEPAGE_BANNER] Increments click statistics only if the banner exists and is currently active.
    if (row && row.active) {
      // [HOMEPAGE_BANNER] Reads the total impressions with a minimum floor of 1 to avoid dividing by zero.
      const impressions = Math.max(1, Number(row.impressions) || 1);
      // [HOMEPAGE_BANNER] Increments the banner's cumulative click count by one.
      const nextClicks = (Number(row.clicks) || 0) + 1;
      // [HOMEPAGE_BANNER] Recalculates the banner's formatted click-through rate percentage from the new click total.
      const clickRate = `${((nextClicks / impressions) * 100).toFixed(1)}%`;
      // [HOMEPAGE_BANNER] Persists the new click count and updated click-through rate to the database.
      db.prepare('UPDATE banner SET clicks = ?, click_rate = ? WHERE id = 1').run(nextClicks, clickRate);
    }
    // [HOMEPAGE_BANNER] Returns a JSON success acknowledgement to the storefront.
    sendJson(req, res, 200, { ok: true });
    // [HOMEPAGE_BANNER] Signals to the main router that this banner click request has been handled.
    return true;
  }

  // --------------------------------------------------------------------------
  // [SEARCH: PUBLIC-INQUIRY] POST /api/public/inquiries (Contact Us form)
  // --------------------------------------------------------------------------
  // [CUSTOMER_INQUIRIES] Accepts a Contact Us message from a customer and saves it as an unread inquiry for admins.
  if (method === 'POST' && pathname === '/api/public/inquiries') {
    // [CUSTOMER_INQUIRIES] Checks that the contact form submission originated from a trusted storefront domain.
    verifyTrustedOrigin(req);
    // [CUSTOMER_INQUIRIES] Applies a rate limit of 10 contact form submissions per IP every 15 minutes to prevent spam.
    const limit = checkRateLimit(`inquiry-create:${getClientIp(req)}`, 10, 15 * 60 * 1000);
    // [CUSTOMER_INQUIRIES] Rejects excessive contact form submissions with an HTTP 429 error and retry timer.
    if (!limit.allowed) {
      // [CUSTOMER_INQUIRIES] Returns a rate-limit error message along with a Retry-After header in seconds.
      sendJson(
        req,
        res,
        429,
        { message: 'Too many messages sent. Please wait a few minutes before trying again.' },
        { 'Retry-After': String(limit.retryAfterSec) }
      );
      // [CUSTOMER_INQUIRIES] Signals to the main router that this throttled inquiry request has been handled.
      return true;
    }

    // [CUSTOMER_INQUIRIES] Reads and parses the JSON payload submitted from the Contact Us form.
    const body = await readJsonBody(req);
    // [CUSTOMER_INQUIRIES] Validates and sanitizes the customer's name to be between 2 and 120 characters.
    const name = cleanText(body.name, 120, 'Name', { required: true, minLen: 2 });
    // [CUSTOMER_INQUIRIES] Validates and normalizes the customer's required email address.
    const email = cleanEmail(body.email, { required: true });
    // [CUSTOMER_INQUIRIES] Validates and sanitizes the customer's inquiry message to be between 5 and 2000 characters.
    const message = cleanText(body.message, 2000, 'Message', { required: true, minLen: 5 });

    // [CUSTOMER_INQUIRIES] Captures the current UTC timestamp in ISO format for the inquiry record.
    const now = new Date().toISOString();
    // [CUSTOMER_INQUIRIES] Generates a unique inquiry reference ID prefixed with INQ using the current time and a random suffix.
    const id = `INQ-${Date.now().toString().slice(-6)}${crypto.randomInt(10, 99)}`;

    // [CUSTOMER_INQUIRIES] Inserts the validated customer inquiry into the database with an initial Unread status.
    db.prepare(
      "INSERT INTO inquiries (id, name, email, message, status, created_at, updated_at) VALUES (?, ?, ?, ?, 'Unread', ?, ?)"
    ).run(id, name, email, message, now, now);

    // [CUSTOMER_INQUIRIES] Responds with HTTP 201 and the newly created inquiry ID, status, and timestamp.
    sendJson(req, res, 201, { id, status: 'Unread', createdAt: now });
    // [CUSTOMER_INQUIRIES] Signals to the main router that this inquiry submission request has been handled.
    return true;
  }

  // --------------------------------------------------------------------------
  // [SEARCH: PUBLIC-CATALOG] Featured Product, Product List, Single Product
  // --------------------------------------------------------------------------
  // [STOREFRONT_CATALOG] Returns the single featured product to spotlight in the homepage Featured Arrival section.
  if (method === 'GET' && pathname === '/api/public/products/featured') {
    // [STOREFRONT_CATALOG] Queries all currently published storefront products with no extra filters.
    const items = queryPublicProducts(new URLSearchParams());
    // [STOREFRONT_CATALOG] Picks the first in-stock featured product, falling back to any featured product or null if none exist.
    const featured = items.find((p) => p.featured && p.inStock) || items.find((p) => p.featured) || null;
    // [STOREFRONT_CATALOG] Sends the selected featured product object or null back as JSON.
    sendJson(req, res, 200, featured);
    // [STOREFRONT_CATALOG] Signals to the main router that this featured product request has been handled.
    return true;
  }

  // [STOREFRONT_CATALOG] Returns the filtered and sorted storefront product catalog based on query parameters.
  if (method === 'GET' && pathname === '/api/public/products') {
    // [STOREFRONT_CATALOG] Queries matching public products using the URL search parameters and returns them as JSON.
    sendJson(req, res, 200, queryPublicProducts(parsedUrl.searchParams));
    // [STOREFRONT_CATALOG] Signals to the main router that this product catalog request has been handled.
    return true;
  }

  // [STOREFRONT_CATALOG] Matches the request path against the single-product URL pattern to extract the product ID.
  const publicProdMatch = pathname.match(/^\/api\/public\/products\/([^/]+)$/);
  // [STOREFRONT_CATALOG] Fetches full details for a single published product so a customer can view its product page.
  if (method === 'GET' && publicProdMatch) {
    // [STOREFRONT_CATALOG] Decodes the URL-encoded product ID and caps its length at 64 characters.
    const id = decodeURIComponent(publicProdMatch[1]).slice(0, 64);
    // [STOREFRONT_CATALOG] Queries SQLite for the product only if it is visible on the website, published or out of stock, and not inside a hidden category.
    const row = db
      .prepare(
        `SELECT p.* FROM products p
         LEFT JOIN categories c ON LOWER(c.name) = LOWER(p.category)
         WHERE p.id = ?
           AND p.show_on_website = 1
           AND p.visibility_status IN ('Published', 'Out of Stock')
           AND (c.id IS NULL OR c.visibility != 'Hidden from shop')`
      )
      .get(id);

    // [STOREFRONT_CATALOG] Returns a 404 error when the product does not exist or is hidden from customers.
    if (!row) {
      // [STOREFRONT_CATALOG] Sends a JSON message explaining that the requested product is unavailable.
      sendJson(req, res, 404, { message: 'This product is unavailable or no longer published.' });
      // [STOREFRONT_CATALOG] Signals to the main router that the not-found product response has been sent.
      return true;
    }
    // [STOREFRONT_CATALOG] Serializes the product into its safe storefront shape and sends it as JSON.
    sendJson(req, res, 200, serializePublicProduct(row));
    // [STOREFRONT_CATALOG] Signals to the main router that this single-product request has been handled.
    return true;
  }

  // --------------------------------------------------------------------------
  // [SEARCH: PUBLIC-TRACKING] GET /api/public/orders/:id?token=...
  // Lets a customer check live order/payment status using their secret tracking token.
  // --------------------------------------------------------------------------
  // [ORDER_TRACKING] Matches the request path against the order tracking URL pattern to extract the order ID.
  const publicOrderMatch = pathname.match(/^\/api\/public\/orders\/([^/]+)$/);
  // [ORDER_TRACKING] Allows a customer to check live order and payment status using their private tracking token.
  if (method === 'GET' && publicOrderMatch) {
    // [ORDER_TRACKING] Enforces a rate limit of 20 order status lookups per IP every 10 minutes to deter token guessing.
    const limit = checkRateLimit(`order-lookup:${getClientIp(req)}`, 20, 10 * 60 * 1000);
    // [ORDER_TRACKING] Rejects excessive lookup attempts with HTTP 429 and a retry delay header.
    if (!limit.allowed) {
      // [ORDER_TRACKING] Sends a rate-limit error response instructing the customer to wait before checking again.
      sendJson(
        req,
        res,
        429,
        { message: 'Too many order lookup requests. Please wait a moment.' },
        { 'Retry-After': String(limit.retryAfterSec) }
      );
      // [ORDER_TRACKING] Signals to the main router that this throttled tracking request has been handled.
      return true;
    }

    // [ORDER_TRACKING] Decodes the order ID from the URL path and limits it to 64 characters.
    const id = decodeURIComponent(publicOrderMatch[1]).slice(0, 64);
    // [ORDER_TRACKING] Extracts and trims the secret tracking token from the query string.
    const token = String(parsedUrl.searchParams.get('token') || '').trim();
    // [ORDER_TRACKING] Rejects the lookup with HTTP 403 if the tracking token is missing or shorter than 32 characters.
    if (!token || token.length < 32) {
      // [ORDER_TRACKING] Responds with a forbidden error explaining that a valid tracking token is required.
      sendJson(req, res, 403, { message: 'Valid order tracking token is required.' });
      // [ORDER_TRACKING] Signals to the main router that the invalid-token response has been sent.
      return true;
    }

    // [ORDER_TRACKING] Fetches the matching order record from the database by its ID.
    const row = db.prepare('SELECT * FROM orders WHERE id = ?').get(id);
    // [ORDER_TRACKING] Returns HTTP 404 if the order does not exist or the provided token fails a timing-safe comparison.
    if (!row || !row.tracking_token || !safeEqual(token, row.tracking_token)) {
      // [ORDER_TRACKING] Sends a generic Order not found error so attackers cannot distinguish invalid IDs from bad tokens.
      sendJson(req, res, 404, { message: 'Order not found.' });
      // [ORDER_TRACKING] Signals to the main router that the order-not-found response has been sent.
      return true;
    }

    // [ORDER_TRACKING] Returns the public order status payload without re-exposing the secret tracking token.
    sendJson(req, res, 200, serializePublicOrderStatus(row, false));
    // [ORDER_TRACKING] Signals to the main router that this order tracking request has been handled.
    return true;
  }

  // --------------------------------------------------------------------------
  // [SEARCH: PUBLIC-PROMO] POST /api/public/promotions/validate
  // Checks a promo code against real database prices and returns the discount.
  // --------------------------------------------------------------------------
  // [PROMOTIONS] Validates a customer's promo code against live database product prices and calculates the discount breakdown.
  if (method === 'POST' && pathname === '/api/public/promotions/validate') {
    // [PROMOTIONS] Ensures the promo validation request came from a trusted storefront origin.
    verifyTrustedOrigin(req);
    // [PROMOTIONS] Enforces a rate limit of 30 promo code checks per IP every 10 minutes to prevent brute-forcing codes.
    const limit = checkRateLimit(`promo-validate:${getClientIp(req)}`, 30, 10 * 60 * 1000);
    // [PROMOTIONS] Rejects the request with HTTP 429 when too many promo validation attempts are made.
    if (!limit.allowed) {
      // [PROMOTIONS] Sends a rate-limit error message along with a Retry-After header.
      sendJson(
        req,
        res,
        429,
        { message: 'Too many promo checks. Please wait a moment and try again.' },
        { 'Retry-After': String(limit.retryAfterSec) }
      );
      // [PROMOTIONS] Signals to the main router that this throttled promo check has been handled.
      return true;
    }

    // [PROMOTIONS] Parses the incoming JSON payload containing the promo code, cart items, and delivery choice.
    const body = await readJsonBody(req);
    // [PROMOTIONS] Sanitizes the submitted promo code and converts it to uppercase for case-insensitive matching.
    const promoCode = cleanText(body.code ?? body.promoCode, 30, 'Promo code', { required: true }).toUpperCase();
    // [PROMOTIONS] Extracts the cart items array from the request body, defaulting to an empty array if missing.
    const rawItems = Array.isArray(body.items) ? body.items : [];
    // [PROMOTIONS] Rejects empty or oversized carts so promo codes can only be checked against 1 to 50 items.
    if (rawItems.length === 0 || rawItems.length > 50) {
      // [PROMOTIONS] Throws a 400 validation error asking the customer to add at least one item before applying a promo.
      throw new HttpError(400, 'Add at least one item to your cart before applying a promo code.');
    }

    // [PROMOTIONS] Loads current store settings so the shipping fee matches the admin configuration.
    const settings = loadStoreSettings();
    // [PROMOTIONS] Sets shipping to zero for store pickup or applies the configured store shipping fee for delivery.
    const shipping = isPickupSelection(body.deliveryMethod) ? 0 : Math.max(0, Number(settings.shippingFee) || 0);

    // [PROMOTIONS] Initializes the server-computed cart subtotal to zero before pricing each item.
    let subtotal = 0;
    // [PROMOTIONS] Prepares an array to store each verified cart item with its authoritative database price.
    const pricedLines = [];
    // [PROMOTIONS] Loops through each submitted cart item to look up its real published price in SQLite.
    for (const reqItem of rawItems) {
      // [PROMOTIONS] Validates and extracts the product ID for the current cart entry.
      const prodId = cleanText(reqItem?.id, 64, 'Product ID', { required: true });
      // [PROMOTIONS] Clamps the requested item quantity to an integer between 1 and 99.
      const qty = Math.max(1, Math.min(99, Math.floor(Number(reqItem?.quantity ?? reqItem?.qty) || 1)));
      // [PROMOTIONS] Looks up the published product's live name, category, and price from the database.
      const prodRow = db
        .prepare("SELECT id, name, category, price FROM products WHERE id = ? AND show_on_website = 1 AND visibility_status = 'Published'")
        .get(prodId);
      // [PROMOTIONS] Skips any cart item that is unpublished or no longer exists in the catalog.
      if (!prodRow) continue;

      // [PROMOTIONS] Converts the product's database price into a numeric unit price.
      const unitPrice = Number(prodRow.price) || 0;
      // [PROMOTIONS] Adds the extended line total to the running server-side cart subtotal.
      subtotal += unitPrice * qty;
      // [PROMOTIONS] Records the verified line item so the promotion rules can inspect eligible products and categories.
      pricedLines.push({ productId: prodRow.id, name: prodRow.name, category: prodRow.category, price: unitPrice, qty });
    }

    // [PROMOTIONS] Rejects the request if none of the submitted cart items matched a valid published product.
    if (pricedLines.length === 0) {
      // [PROMOTIONS] Throws a 400 error informing the customer that no valid published items were found in their cart.
      throw new HttpError(400, 'No valid published items found in your cart.');
    }

    // [PROMOTIONS] Runs the promotion rules engine against the real subtotal, shipping fee, and verified items to compute the discount.
    const evaluated = evaluatePromotionForOrder(promoCode, pricedLines, subtotal, shipping);
    // [PROMOTIONS] Computes the final order total after subtracting the discount and adding shipping, rounded to two decimals.
    const total = Math.max(0, Math.round((subtotal - evaluated.discountAmount + shipping) * 100) / 100);

    // [PROMOTIONS] Returns the validated promo details, discount amount, subtotal, shipping fee, and updated total as JSON.
    sendJson(req, res, 200, {
      valid: true,
      code: evaluated.code,
      name: evaluated.name,
      discountLabel: evaluated.discountLabel,
      discountAmount: evaluated.discountAmount,
      subtotal,
      shipping,
      total,
    });
    // [PROMOTIONS] Signals to the main router that this promo validation request has been handled.
    return true;
  }

  // --------------------------------------------------------------------------
  // [SEARCH: PUBLIC-CHECKOUT] POST /api/public/orders
  // Places a customer order safely:
  //   1. Checks Idempotency-Key so double-clicking never creates duplicate orders.
  //   2. Validates customer info, delivery/pickup choice, items, colors, and promo code.
  //   3. Deducts stock, saves order, and updates customer history inside ONE transaction.
  //   4. Sends confirmation email to customer and alert email to admin.
  // --------------------------------------------------------------------------
  // [CHECKOUT] Validates a customer's checkout submission, atomically deducts inventory, saves the order, and sends confirmation emails.
  if (method === 'POST' && pathname === '/api/public/orders') {
    // [CHECKOUT] Verifies that the order submission originated from a trusted storefront domain.
    verifyTrustedOrigin(req);
    // [CHECKOUT] Applies a rate limit of 10 order submissions per IP every 10 minutes to prevent checkout abuse.
    const limit = checkRateLimit(`order-create:${getClientIp(req)}`, 10, 10 * 60 * 1000);
    // [CHECKOUT] Rejects the checkout attempt with HTTP 429 if the customer has submitted too many orders recently.
    if (!limit.allowed) {
      // [CHECKOUT] Returns a rate-limit error message along with a Retry-After wait time header.
      sendJson(
        req,
        res,
        429,
        { message: 'Too many order submissions. Please wait before trying again.' },
        { 'Retry-After': String(limit.retryAfterSec) }
      );
      // [CHECKOUT] Signals to the main router that the throttled checkout request has been handled.
      return true;
    }

    // [CHECKOUT] Reads and parses the incoming JSON checkout payload from the browser.
    const body = await readJsonBody(req);

    // [CHECKOUT] Reads the optional idempotency key from the request header or body to prevent duplicate orders on double-clicks.
    const rawIdemKey = String(req.headers['idempotency-key'] || body.idempotencyKey || '').trim();
    // [CHECKOUT] Accepts the idempotency key only if it matches the safe alphanumeric format of 12 to 80 characters.
    const idempotencyKey = /^[A-Za-z0-9_-]{12,80}$/.test(rawIdemKey) ? rawIdemKey : null;
    // [CHECKOUT] Checks whether an order with this idempotency key was already created earlier.
    if (idempotencyKey) {
      // [CHECKOUT] Searches the orders table for any previously saved order matching the idempotency key.
      const existingOrder = db.prepare('SELECT * FROM orders WHERE idempotency_key = ?').get(idempotencyKey);
      // [CHECKOUT] Returns the existing order immediately instead of creating a duplicate order or deducting stock again.
      if (existingOrder) {
        // [CHECKOUT] Sends back the previously created order details including its tracking token.
        sendJson(req, res, 200, serializePublicOrderStatus(existingOrder, true));
        // [CHECKOUT] Signals to the main router that this duplicate checkout retry has been safely handled.
        return true;
      }
    }

    // [CHECKOUT] Loads the store's active shipping fee, delivery label, and pickup availability settings.
    const settings = loadStoreSettings();
    // [CHECKOUT] Validates and cleans the customer's required full name.
    const customerName = cleanText(body.fullName ?? body.customerName, 120, 'Full name', { required: true, minLen: 2 });
    // [CHECKOUT] Validates and normalizes the customer's required email address for order updates.
    const email = cleanEmail(body.email, { required: true });
    // [CHECKOUT] Validates and cleans the customer's required mobile phone number.
    const phone = cleanText(body.mobileNumber ?? body.phone, 24, 'Mobile number', { required: true });
    // [CHECKOUT] Ensures the submitted phone number matches the accepted mobile number format.
    if (!PHONE_RE.test(phone)) {
      // [CHECKOUT] Throws a 400 validation error prompting the customer to enter a valid mobile number.
      throw new HttpError(400, 'Please enter a valid mobile number.');
    }

    // [CHECKOUT] Checks whether the customer chose store pickup instead of courier delivery.
    const isPickup = isPickupSelection(body.deliveryMethod);
    // [CHECKOUT] Blocks pickup orders when store pickup has been turned off by the admin.
    if (isPickup && !settings.pickupEnabled) {
      // [CHECKOUT] Throws a 400 error telling the customer that store pickup is currently unavailable.
      throw new HttpError(400, 'Store pickup is currently unavailable. Please select delivery.');
    }

    // [CHECKOUT] Resolves the human-readable delivery or pickup method label from store settings.
    const deliveryMethod = isPickup ? settings.pickupLabel : settings.deliveryLabel;
    // [CHECKOUT] Sanitizes the delivery address, requiring at least 5 characters when courier delivery is selected.
    const rawAddress = cleanText(body.deliveryAddress ?? body.address, 400, 'Delivery address', {
      required: !isPickup,
      minLen: isPickup ? 0 : 5,
    });
    // [CHECKOUT] Falls back to the store pickup address when the customer chose pickup and left the address blank.
    const address = isPickup ? rawAddress || `Store Pickup — ${settings.pickupAddress}` : rawAddress;
    // [CHECKOUT] Cleans any optional checkout notes up to 500 characters.
    const notes = cleanText(body.notes, 500, 'Order notes');

    // [CHECKOUT] Reads and validates the chosen payment method, defaulting to QRPh when omitted.
    const rawMethod = cleanText(body.paymentMethod || 'QRPh', 30, 'Payment method', { required: true });
    // [CHECKOUT] Rejects unsupported payment methods that are not enabled on the storefront.
    if (!ALLOWED_PAYMENT_METHODS.has(rawMethod)) {
      // [CHECKOUT] Throws a 400 error instructing the customer to pay via QRPh.
      throw new HttpError(400, 'Selected payment method is not supported. Please pay via QRPh.');
    }

    // [CHECKOUT] Extracts the submitted cart items list, defaulting to an empty array if invalid.
    const rawItems = Array.isArray(body.items) ? body.items : [];
    // [CHECKOUT] Ensures the order contains between 1 and 50 cart entries before processing.
    if (rawItems.length === 0 || rawItems.length > 50) {
      // [CHECKOUT] Throws a 400 error when the cart is empty or exceeds the maximum item limit.
      throw new HttpError(400, 'Order must contain between 1 and 50 items.');
    }

    // [CHECKOUT] Initializes a map to accumulate total requested quantity per product ID for stock checks.
    const qtyByProductId = new Map();
    // [CHECKOUT] Initializes a map to merge identical product-and-color combinations into clean order line items.
    const lineItemsByKey = new Map();
    // [CHECKOUT] Validates every submitted cart entry and groups quantities by product and color.
    for (const reqItem of rawItems) {
      // [CHECKOUT] Rejects malformed cart items that are not valid JSON objects.
      if (!reqItem || typeof reqItem !== 'object') throw new HttpError(400, 'Invalid item in order.');
      // [CHECKOUT] Validates and extracts the required product ID for the cart line.
      const prodId = cleanText(reqItem.id, 64, 'Product ID', { required: true });
      // [CHECKOUT] Cleans the optional selected color variant up to 40 characters.
      const color = cleanText(reqItem.color, 40, 'Color');
      // [CHECKOUT] Converts the requested item quantity into a number for integer validation.
      const qty = Number(reqItem.quantity);
      // [CHECKOUT] Rejects quantities that are not whole numbers between 1 and 99.
      if (!Number.isInteger(qty) || qty < 1 || qty > 99) {
        // [CHECKOUT] Throws a 400 error explaining the valid item quantity range.
        throw new HttpError(400, 'Item quantity must be an integer between 1 and 99.');
      }
      // [CHECKOUT] Adds this line's quantity to the product's combined total for inventory verification.
      qtyByProductId.set(prodId, (qtyByProductId.get(prodId) || 0) + qty);
      // [CHECKOUT] Builds a case-insensitive composite key from the product ID and selected color.
      const lineKey = `${prodId}::${color.toLowerCase()}`;
      // [CHECKOUT] Checks if this same product and color combination already exists in the grouped line items.
      const prev = lineItemsByKey.get(lineKey);
      // [CHECKOUT] Increments the existing line's quantity when the same product and color appear more than once.
      if (prev) prev.qty += qty;
      // [CHECKOUT] Stores a new grouped line item entry when this product and color has not been seen yet.
      else lineItemsByKey.set(lineKey, { prodId, color, qty });
    }

    // [CHECKOUT] Saves the uploaded QRPh proof-of-payment image or PDF into private storage before starting the database transaction.
    const proofOfPayment = body.proofOfPayment
      ? persistUploadedFile(body.proofOfPayment, 'proof', { allowPdf: true, isPrivate: true })
      : '';

    // [CHECKOUT] Declares a variable to hold the newly created order row returned by the database transaction.
    let createdRow;
    // [CHECKOUT] Wraps the database transaction in a try block so any uploaded payment proof is deleted if checkout fails.
    try {
      // [CHECKOUT] Executes stock deduction, pricing, order creation, and customer history updates together inside one atomic SQLite transaction.
      createdRow = runInTransaction(() => {
        // [CHECKOUT] Prepares the list of server-verified order items that will be saved as JSON on the order.
        const verifiedItems = [];
        // [CHECKOUT] Caches each fetched product row by ID so color validation and promo evaluation do not re-query SQLite.
        const prodRowById = new Map();
        // [CHECKOUT] Initializes the authoritative order subtotal to zero before summing database prices.
        let subtotal = 0;
        // [CHECKOUT] Captures a single UTC timestamp to keep product, order, and customer updates consistent.
        const now = new Date().toISOString();

        // [CHECKOUT] Iterates through each distinct product in the order to verify availability and atomically deduct stock.
        for (const [prodId, totalQty] of qtyByProductId.entries()) {
          // [CHECKOUT] Fetches the product row only if it is visible on the storefront and currently published.
          const prodRow = db
            .prepare("SELECT * FROM products WHERE id = ? AND show_on_website = 1 AND visibility_status = 'Published'")
            .get(prodId);

          // [CHECKOUT] Aborts the transaction if any ordered product is unpublished or missing.
          if (!prodRow) {
            // [CHECKOUT] Throws a 400 error telling the customer that an item in their cart is no longer available.
            throw new HttpError(400, 'One or more items in your cart are unavailable or no longer published.');
          }
          // [CHECKOUT] Checks that the product has enough remaining stock to fulfill the total requested quantity.
          if (Number(prodRow.stock) < totalQty) {
            // [CHECKOUT] Throws a 409 conflict error reporting the exact remaining stock count for the product.
            throw new HttpError(409, `Insufficient stock for "${prodRow.name}". Only ${prodRow.stock} available.`);
          }

          // [CHECKOUT] Deducts stock, increments sales count, and marks the product Out of Stock if inventory hits zero.
          const updateRes = db
            .prepare(
              `UPDATE products
               SET stock = stock - ?,
                   sales = sales + ?,
                   visibility_status = CASE WHEN stock - ? <= 0 THEN 'Out of Stock' ELSE visibility_status END,
                   updated_at = ?
               WHERE id = ? AND stock >= ?`
            )
            .run(totalQty, totalQty, totalQty, now, prodId, totalQty);

          // [CHECKOUT] Confirms the guarded stock update succeeded to prevent overselling during simultaneous checkouts.
          if (!updateRes || updateRes.changes !== 1) {
            // [CHECKOUT] Throws a 409 conflict error asking the customer to refresh their cart due to insufficient stock.
            throw new HttpError(409, `Insufficient stock for "${prodRow.name}". Please refresh your cart.`);
          }
          // [CHECKOUT] Stores the verified product row in the lookup map for color and price validation.
          prodRowById.set(prodId, prodRow);
        }

        // [CHECKOUT] Loops through each grouped order line to validate color options and compute the real subtotal.
        for (const line of lineItemsByKey.values()) {
          // [CHECKOUT] Retrieves the cached database record for the current line item's product.
          const prodRow = prodRowById.get(line.prodId);
          // [CHECKOUT] Parses the product's stored color options JSON into a clean list of valid color names.
          const allowedColors = safeJsonParse(prodRow.colors_json || '[]', [])
            .map((c) => String(c || '').trim())
            .filter(Boolean);

          // [CHECKOUT] Starts with the customer's submitted color choice before matching it against allowed colors.
          let resolvedColor = line.color;
          // [CHECKOUT] Validates the selected color whenever the product defines specific color variants.
          if (allowedColors.length > 0) {
            // [CHECKOUT] Auto-selects the single available color if the product only comes in one shade.
            if (!resolvedColor && allowedColors.length === 1) {
              // [CHECKOUT] Assigns the product's sole configured color to this order line.
              resolvedColor = allowedColors[0];
            } else if (!resolvedColor) {
              // [CHECKOUT] Throws a 400 error when the customer did not pick a color for a multi-color product.
              throw new HttpError(400, `Please select a color for "${prodRow.name}".`);
            } else {
              // [CHECKOUT] Searches the product's allowed colors case-insensitively to verify the customer's choice.
              const matched = allowedColors.find((c) => c.toLowerCase() === resolvedColor.toLowerCase());
              // [CHECKOUT] Rejects the checkout if the submitted color is not offered for this product.
              if (!matched) {
                // [CHECKOUT] Throws a 400 error stating that the chosen color is unavailable for that item.
                throw new HttpError(400, `Selected color "${resolvedColor}" is not available for "${prodRow.name}".`);
              }
              // [CHECKOUT] Normalizes the color name to match the exact casing stored in the product catalog.
              resolvedColor = matched;
            }
          }

          // [CHECKOUT] Reads the authoritative unit price from the database instead of trusting client prices.
          const unitPrice = Number(prodRow.price);
          // [CHECKOUT] Adds the verified line subtotal to the overall order subtotal.
          subtotal += unitPrice * line.qty;
          // [CHECKOUT] Appends the finalized product snapshot to the order's verified items array.
          verifiedItems.push({
            productId: prodRow.id,
            name: prodRow.name,
            color: resolvedColor,
            qty: line.qty,
            price: unitPrice,
            image: prodRow.image || '',
          });
        }

        // [CHECKOUT] Calculates the shipping fee as zero for store pickup or uses the configured delivery fee.
        const shipping = isPickup ? 0 : Math.max(0, Number(settings.shippingFee) || 0);
        // [CHECKOUT] Shapes the verified order items with their categories so the promotion engine can evaluate eligibility.
        const promoLines = verifiedItems.map((vi) => ({
          productId: vi.productId,
          name: vi.name,
          category: prodRowById.get(vi.productId)?.category || '',
          price: vi.price,
          qty: vi.qty,
        }));
        // [CHECKOUT] Evaluates the optional promo code against the verified items, subtotal, and shipping fee.
        const appliedPromo = body.promoCode
          ? evaluatePromotionForOrder(body.promoCode, promoLines, subtotal, shipping)
          : null;
        // [CHECKOUT] Records the normalized promo code string when a discount was applied, or leaves it blank.
        const promoCode = appliedPromo ? appliedPromo.code : '';
        // [CHECKOUT] Extracts the computed promo discount amount, defaulting to zero when no promo was used.
        const discount = appliedPromo ? appliedPromo.discountAmount : 0;
        // [CHECKOUT] Computes the final payable order total after discount and shipping, floored at zero and rounded to cents.
        const total = Math.max(0, Math.round((subtotal - discount + shipping) * 100) / 100);

        // [CHECKOUT] Generates a unique customer-facing order ID prefixed with NHY using the timestamp and random digits.
        const orderId = `NHY-${Date.now().toString().slice(-6)}${crypto.randomInt(10, 99)}`;
        // [CHECKOUT] Generates a cryptographically random 48-character hex token so only the customer can track this order.
        const trackingToken = crypto.randomBytes(24).toString('hex');

        // [CHECKOUT] Inserts the complete order record into SQLite with initial QRPh Payment Pending and Pending statuses.
        db.prepare(
          `INSERT INTO orders (
             id, tracking_token, idempotency_key, customer_name, email, phone, address,
             delivery_method, payment_method, payment_status, payment_verified_at, status, items_json,
             subtotal, promo_code, discount, shipping, total, proof_of_payment, notes, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'QRPh', 'Payment Pending', NULL, 'Pending', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        ).run(
          orderId, trackingToken, idempotencyKey, customerName, email, phone, address,
          deliveryMethod, JSON.stringify(verifiedItems), subtotal, promoCode, discount,
          shipping, total, proofOfPayment, notes, now, now
        );

        // [CHECKOUT] Looks up whether a customer profile already exists in the customers table for this email address.
        const existingCust = db.prepare('SELECT * FROM customers WHERE LOWER(email) = LOWER(?)').get(email);
        // [CHECKOUT] Updates the returning customer's contact details and lifetime spending when their profile already exists.
        if (existingCust) {
          // [CHECKOUT] Preserves a returning customer's saved delivery address when they place a store pickup order.
          const nextAddress = isPickup && existingCust.address ? existingCust.address : address;
          // [CHECKOUT] Increments the returning customer's order count and total spent and marks their profile Active.
          db.prepare(
            `UPDATE customers
             SET name = ?, phone = ?, address = ?, orders_count = orders_count + 1,
                 total_spent = total_spent + ?, status = 'Active', updated_at = ?
             WHERE id = ?`
          ).run(customerName, phone, nextAddress, total, now, existingCust.id);
        } else {
          // [CHECKOUT] Generates a unique customer ID prefixed with CUS for a first-time buyer.
          const custId = `CUS-${Date.now().toString().slice(-6)}${crypto.randomInt(10, 99)}`;
          // [CHECKOUT] Creates a new customer record initialized with one order, the order total, and a New status.
          db.prepare(
            `INSERT INTO customers (id, name, email, phone, address, orders_count, total_spent, status, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, 1, ?, 'New', ?, ?)`
          ).run(custId, customerName, email, phone, address, total, now, now);
        }

        // [CHECKOUT] Queries and returns the newly saved order row as the result of the database transaction.
        return db.prepare('SELECT * FROM orders WHERE id = ?').get(orderId);
      });
    } catch (err) {
      // [CHECKOUT] Cleans up the uploaded proof-of-payment file from disk if the order transaction rolled back.
      if (proofOfPayment) {
        // [CHECKOUT] Deletes the orphaned payment proof file while ignoring any filesystem cleanup errors.
        try { fs.unlinkSync(path.join(PRIVATE_UPLOADS_DIR, proofOfPayment)); } catch {}
      }
      // [CHECKOUT] Re-throws the original checkout error so the server sends the proper error response to the customer.
      throw err;
    }

    // [CHECKOUT] Serializes the newly created order row into the full format needed by the email templates.
    const fullOrder = serializeOrder(createdRow);
    // [CHECKOUT] Builds the private order tracking link containing the order ID and secret tracking token.
    const trackingUrl = buildOrderTrackingUrl(req, createdRow);
    // [CHECKOUT] Triggers background confirmation and admin notification emails only if confirmation has not been sent yet.
    if (!createdRow.confirmation_email_sent_at) {
      // [CHECKOUT] Sends the customer's order confirmation email asynchronously so the checkout response returns without delay.
      sendOrderConfirmationEmail({ order: fullOrder, trackingUrl })
        .then((result) => {
          // [CHECKOUT] Stamps the order with the confirmation email delivery timestamp in the database.
          db.prepare('UPDATE orders SET confirmation_email_sent_at = ? WHERE id = ? AND confirmation_email_sent_at IS NULL').run(
            new Date().toISOString(),
            createdRow.id
          );
          // [CHECKOUT] Logs whether the customer confirmation email was delivered or logged locally.
          console.log(`[NIHAYA Mail] Order #${createdRow.id} confirmation ${result?.delivered ? 'delivered' : 'logged'} (${result?.mode}) to ${fullOrder.email}`);
        })
        .catch((err) => console.error('[NIHAYA Mail] Order confirmation failed:', err?.message || err));

      // [CHECKOUT] Queries the earliest registered admin email as a fallback recipient for new-order alerts.
      const firstAdmin = db.prepare('SELECT email FROM admins ORDER BY created_at ASC LIMIT 1').get();
      // [CHECKOUT] Selects the admin notification address from environment variables or falls back to a non-local admin email.
      const adminEmail =
        (process.env.ADMIN_NOTIFY_EMAIL || '').trim() ||
        (process.env.SMTP_USER || '').trim() ||
        (firstAdmin?.email && !firstAdmin.email.endsWith('.local') ? firstAdmin.email : '');

      // [CHECKOUT] Dispatches a new-order alert email to the store administrator whenever a valid admin address is available.
      if (adminEmail) {
        // [CHECKOUT] Builds a direct link to the admin orders page pre-filtered to this newly placed order ID.
        const adminOrdersUrl = `${getPublicBaseUrl(req)}/admin/orders.html?search=${encodeURIComponent(createdRow.id)}`;
        // [CHECKOUT] Sends the new-order alert email to the admin in the background and logs the delivery outcome.
        sendAdminNewOrderEmail({ to: adminEmail, order: fullOrder, adminOrdersUrl })
          .then((result) => {
            // [CHECKOUT] Logs whether the admin new-order alert email was delivered or logged locally.
            console.log(`[NIHAYA Mail] Admin alert for Order #${createdRow.id} ${result?.delivered ? 'delivered' : 'logged'} (${result?.mode}) to ${adminEmail}`);
          })
          .catch((err) => console.error('[NIHAYA Mail] Admin order alert failed:', err?.message || err));
      }
    }

    // [CHECKOUT] Responds with HTTP 201 and the created order summary including its tracking token for the confirmation page.
    sendJson(req, res, 201, serializePublicOrderStatus(createdRow, true));
    // [CHECKOUT] Signals to the main router that this order checkout request has been handled.
    return true;
  }

  // [SERVER_ROUTING] Returns false when no public route matched so the server can continue checking other route handlers.
  return false;
}

module.exports = { handlePublicRoutes };
