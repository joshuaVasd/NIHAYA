// ============================================================================
// FILE: backend/self-check.js
// WHAT IT DOES:
//   Automated self-check verifying the full NIHAYA backend + static pages
//   against a temporary SQLite database (never touches backend/data/nihaya.db!).
//   Run with: node backend/self-check.js
// ============================================================================

'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// [SELF_CHECK] This setup creates an isolated temporary folder so automated tests never touch the real NIHAYA database or uploads.
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'nihaya-selfcheck-'));
// [SELF_CHECK] This line points SQLite to a throwaway test database file inside the temporary folder.
process.env.NIHAYA_DB_PATH = path.join(tmpRoot, 'test.db');
// [SELF_CHECK] This line redirects public uploads into the temporary folder for the duration of the test run.
process.env.NIHAYA_UPLOADS_DIR = path.join(tmpRoot, 'uploads');
// [SELF_CHECK] This line redirects private receipt uploads into the temporary folder for the duration of the test run.
process.env.NIHAYA_PRIVATE_UPLOADS_DIR = path.join(tmpRoot, 'private_uploads');
// [SELF_CHECK] This line sets the temporary admin username seeded for the test suite.
process.env.ADMIN_USERNAME = 'testadmin';
// [SELF_CHECK] This line sets the temporary admin email seeded for the test suite.
process.env.ADMIN_EMAIL = 'admin@nihaya.test';
// [SELF_CHECK] This line sets the temporary admin password seeded for the test suite.
process.env.ADMIN_PASSWORD = 'SuperSecurePassword123!';
// [SELF_CHECK] This line sets the temporary admin display name seeded for the test suite.
process.env.ADMIN_FULL_NAME = 'Test Admin';
// [SELF_CHECK] This line clears SMTP_HOST so the test suite prints console previews instead of sending real emails.
process.env.SMTP_HOST = '';
// [SELF_CHECK] This line clears SMTP_USER to ensure no live SMTP credentials are used during tests.
process.env.SMTP_USER = '';
// [SELF_CHECK] This line clears SMTP_PASS to ensure no live SMTP password is used during tests.
process.env.SMTP_PASS = '';
// [SELF_CHECK] This line clears RESEND_API_KEY so Resend is bypassed during automated tests.
process.env.RESEND_API_KEY = '';
// [SELF_CHECK] This line sets a safe test sender address for console email previews.
process.env.MAIL_FROM = 'NIHAYA Test <noreply@nihaya.test>';
// [SELF_CHECK] This line sets a safe test recipient address for admin order alerts.
process.env.ADMIN_NOTIFY_EMAIL = 'admin@nihaya.test';

// [SELF_CHECK] This import loads the server only after all temporary test environment variables are configured.
const { startServer } = require('./server');

// [SELF_CHECK] This fixture holds a valid 1x1 base64 PNG image that passes real PNG magic-byte verification.
const TINY_PNG_DATA_URL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

// [SELF_CHECK] This feature runs an automated end-to-end test across every major customer and admin workflow to verify the backend works properly.
async function runTests() {
  // [SELF_CHECK] This call starts the HTTP server on port 0 so the operating system picks a free local port.
  const srv = startServer(0, '127.0.0.1');
  // [SELF_CHECK] This await pauses the test runner until the temporary HTTP server is actively listening.
  await new Promise((resolve) => srv.once('listening', resolve));
  // [SELF_CHECK] This line reads the free port number assigned by the operating system.
  const port = srv.address().port;
  // [SELF_CHECK] This line builds the base URL used for every HTTP request in the test suite.
  const base = `http://127.0.0.1:${port}`;

  // [SELF_CHECK] This variable stores the admin login cookie after authentication succeeds.
  let cookieHeader = '';
  // [SELF_CHECK] This variable stores the admin CSRF token required for state-changing admin requests.
  let csrfToken = '';

  // [SELF_CHECK] This helper sends an HTTP request to the test server and parses JSON or text responses automatically.
  async function req(method, urlPath, { body, headers = {}, useAuth = false, followRedirect = false } = {}) {
    // [SELF_CHECK] This line sets the Origin header to match the test server so trusted-origin checks pass.
    const reqHeaders = { Origin: base, ...headers };
    // [SELF_CHECK] This check adds a JSON Content-Type header whenever a request body is provided.
    if (body !== undefined) reqHeaders['Content-Type'] = 'application/json';
    // [SELF_CHECK] This check attaches the saved admin session cookie when the test calls a protected route.
    if (useAuth && cookieHeader) reqHeaders.Cookie = cookieHeader;
    // [SELF_CHECK] This check attaches the saved CSRF token header on authenticated write requests.
    if (useAuth && csrfToken && method !== 'GET' && method !== 'HEAD') {
      // [SELF_CHECK] This line places the CSRF token in the X-CSRF-Token request header.
      reqHeaders['X-CSRF-Token'] = csrfToken;
    }

    // [SELF_CHECK] This fetch call sends the HTTP request and keeps redirects manual unless requested.
    const res = await fetch(base + urlPath, {
      method,
      headers: reqHeaders,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      redirect: followRedirect ? 'follow' : 'manual',
    });

    // [SELF_CHECK] This line reads the response Content-Type header to decide how to decode the body.
    const ct = res.headers.get('content-type') || '';
    // [SELF_CHECK] This line parses JSON responses as objects and keeps HTML, CSV, or plain text as strings.
    const data = ct.includes('application/json') ? await res.json() : await res.text();
    // [SELF_CHECK] This return hands the status code, headers, and parsed body back to the test assertions.
    return { status: res.status, headers: res.headers, data };
  }

  // [SELF_CHECK] This try block runs all assertions and guarantees the server and temp folder are cleaned up afterward.
  try {
    // 1. Health check & static HTML/JS/CSS availability
    // [SELF_CHECK] This request calls the health endpoint to verify the server responds cleanly.
    const health = await req('GET', '/api/health');
    // [SELF_CHECK] This assertion confirms the health endpoint returns HTTP 200.
    assert.equal(health.status, 200);
    // [SELF_CHECK] This assertion confirms the health payload reports ok as true.
    assert.equal(health.data.ok, true);

    // [SELF_CHECK] This loop checks that all key customer and admin HTML and JavaScript files load with HTTP 200.
    for (const staticPath of [
      '/customer/index.html',
      '/customer/shop.html',
      '/customer/product-detail.html',
      '/customer/cart.html',
      '/customer/checkout.html',
      '/customer/order-confirmation.html',
      '/customer/contact.html',
      '/customer/js/shared.js',
      '/customer/js/checkout.js',
      '/admin/login.html',
      '/admin/js/shared.js',
      '/admin/js/orders.js',
    ]) {
      // [SELF_CHECK] This request fetches the current static page or script from the test server.
      const r = await req('GET', staticPath);
      // [SELF_CHECK] This assertion confirms the static file was served successfully.
      assert.equal(r.status, 200, `Expected 200 for ${staticPath}`);
    }

    // [SELF_CHECK] This request verifies that opening a protected admin page while logged out is blocked.
    const blockedDash = await req('GET', '/admin/dashboard.html');
    // [SELF_CHECK] This assertion confirms unauthenticated admin page access returns a 302 redirect.
    assert.equal(blockedDash.status, 302);
    // [SELF_CHECK] This assertion confirms the redirect Location header sends the browser to the admin login page.
    assert.match(blockedDash.headers.get('location') || '', /\/admin\/login\.html/);

    // 2. Login (wrong password -> 401, right password -> 200 + cookie + CSRF)
    // [SELF_CHECK] This request submits an invalid admin password to verify failed logins are rejected.
    const badLogin = await req('POST', '/api/auth/login', {
      body: { identifier: 'testadmin', password: 'wrong-password' },
    });
    // [SELF_CHECK] This assertion confirms an incorrect password returns HTTP 401 Unauthorized.
    assert.equal(badLogin.status, 401);

    // [SELF_CHECK] This request signs in with the valid seeded admin credentials.
    const goodLogin = await req('POST', '/api/auth/login', {
      body: { identifier: 'testadmin', password: 'SuperSecurePassword123!' },
    });
    // [SELF_CHECK] This assertion confirms a valid login returns HTTP 200.
    assert.equal(goodLogin.status, 200);
    // [SELF_CHECK] This assertion confirms the login response includes a CSRF token.
    assert.ok(goodLogin.data.csrfToken);
    // [SELF_CHECK] This line saves the CSRF token for subsequent authenticated admin write requests.
    csrfToken = goodLogin.data.csrfToken;
    // [SELF_CHECK] This line reads the Set-Cookie header returned by the login response.
    const rawCookie = goodLogin.headers.get('set-cookie') || '';
    // [SELF_CHECK] This assertion confirms the cookie uses the nihaya_admin_sid name.
    assert.match(rawCookie, /nihaya_admin_sid=/);
    // [SELF_CHECK] This assertion confirms the session cookie is marked HttpOnly.
    assert.match(rawCookie, /HttpOnly/i);
    // [SELF_CHECK] This line saves the cookie name and value pair to attach to future authenticated requests.
    cookieHeader = rawCookie.split(';')[0];

    // [SELF_CHECK] This request re-opens the admin dashboard using the valid session cookie.
    const allowedDash = await req('GET', '/admin/dashboard.html', { useAuth: true });
    // [SELF_CHECK] This assertion confirms an authenticated admin receives HTTP 200 for the dashboard page.
    assert.equal(allowedDash.status, 200);

    // [SELF_CHECK] This request sends an authenticated POST without X-CSRF-Token to verify CSRF protection rejects it.
    const noCsrf = await req('POST', '/api/categories', {
      headers: { Cookie: cookieHeader },
      body: { name: 'ShouldFail' },
    });
    // [SELF_CHECK] This assertion confirms missing CSRF tokens return HTTP 403 Forbidden.
    assert.equal(noCsrf.status, 403);

    // 3. Categories CRUD, default category icons, create-only image upload, and duplicate 409
    // [SELF_CHECK] This request lists seeded categories to verify default categories carry default icons and no uploaded image.
    const catListRes = await req('GET', '/api/categories', { useAuth: true });
    // [SELF_CHECK] This assertion confirms listing categories returns HTTP 200.
    assert.equal(catListRes.status, 200);
    // [SELF_CHECK] This map defines the expected Lucide icon for each seeded default category.
    const expectedDefaultIcons = {
      'cat-cellphone': 'smartphone',
      'cat-laptop': 'laptop',
      'cat-airbuds': 'headphones',
      'cat-charger': 'plug-zap',
      'cat-powerbank': 'battery-charging',
    };
    // [SELF_CHECK] This loop confirms every seeded default category has isDefault true, its mapped icon, and an empty image.
    for (const [defaultId, expectedIcon] of Object.entries(expectedDefaultIcons)) {
      const found = catListRes.data.find((c) => c.id === defaultId);
      assert.ok(found, `Expected default category ${defaultId} to be seeded`);
      assert.equal(found.isDefault, true);
      assert.equal(found.icon, expectedIcon);
      assert.equal(found.image, '');
    }

    // [SELF_CHECK] This request updates a default category with an image payload to verify default categories keep their icon and reject image additions.
    const defaultCatEdit = await req('PUT', '/api/categories/cat-cellphone', {
      useAuth: true,
      body: { name: 'Cellphone', image: TINY_PNG_DATA_URL, stockStatus: 'In stock', visibility: 'Visible in shop' },
    });
    // [SELF_CHECK] This assertion confirms editing a default category succeeds with HTTP 200.
    assert.equal(defaultCatEdit.status, 200);
    // [SELF_CHECK] This assertion confirms the default category still uses its default icon with no custom image.
    assert.equal(defaultCatEdit.data.icon, 'smartphone');
    assert.equal(defaultCatEdit.data.image, '');

    // [SELF_CHECK] This request creates a new Tablets category with a valid PNG image.
    const catCreate = await req('POST', '/api/categories', {
      useAuth: true,
      body: { name: 'Tablets', image: TINY_PNG_DATA_URL },
    });
    // [SELF_CHECK] This assertion confirms creating a new category returns HTTP 201 Created.
    assert.equal(catCreate.status, 201);
    // [SELF_CHECK] This assertion confirms newly created categories are non-default and save the image uploaded at creation.
    assert.equal(catCreate.data.isDefault, false);
    assert.equal(catCreate.data.icon, '');
    assert.match(catCreate.data.image, /^\/uploads\/cat-.*\.png$/);
    // [SELF_CHECK] This line saves the new category ID for later duplicate, edit, and delete checks.
    const catId = catCreate.data.id;
    const originalCatImage = catCreate.data.image;

    // [SELF_CHECK] This request edits the custom category with an empty image payload to verify edits preserve the creation image.
    const customCatEdit = await req('PUT', `/api/categories/${catId}`, {
      useAuth: true,
      body: { name: 'Tablets', image: '', stockStatus: 'In stock', visibility: 'Visible in shop' },
    });
    // [SELF_CHECK] This assertion confirms editing a custom category returns HTTP 200 and preserves its original image.
    assert.equal(customCatEdit.status, 200);
    assert.equal(customCatEdit.data.image, originalCatImage);

    // [SELF_CHECK] This request tries to create another category with the same name to verify duplicate protection.
    const dupCat = await req('POST', '/api/categories', {
      useAuth: true,
      body: { name: 'Tablets' },
    });
    // [SELF_CHECK] This assertion confirms duplicate category creation returns HTTP 409 Conflict.
    assert.equal(dupCat.status, 409);

    // 4. Products CRUD + fake image rejection + CSV export
    // [SELF_CHECK] This request uploads text disguised as a PNG data URL to verify magic-byte validation rejects it.
    const fakeImgProd = await req('POST', '/api/products', {
      useAuth: true,
      body: {
        name: 'Bad Image Phone',
        category: 'Cellphone',
        price: 10000,
        stock: 5,
        image: 'data:image/png;base64,bm90LWEtcmVhbC1wbmc=',
      },
    });
    // [SELF_CHECK] This assertion confirms a fake image upload is rejected with HTTP 400.
    assert.equal(fakeImgProd.status, 400);

    // [SELF_CHECK] This request creates a valid test product with 2 units in stock, colors, specs, and a valid PNG photo.
    const prodCreate = await req('POST', '/api/products', {
      useAuth: true,
      body: {
        name: 'Galaxy Test A55',
        category: 'Tablets',
        brand: 'Samsung',
        price: 10000,
        stock: 2,
        featured: true,
        colors: ['Black', 'Blue'],
        specs: { ram: '8 GB', storage: '256 GB' },
        image: TINY_PNG_DATA_URL,
      },
    });
    // [SELF_CHECK] This assertion confirms valid product creation returns HTTP 201 Created.
    assert.equal(prodCreate.status, 201);
    // [SELF_CHECK] This line saves the new product ID for promo, checkout, and stock assertions.
    const prodId = prodCreate.data.id;
    // [SELF_CHECK] This assertion confirms the created product reports inStock as true.
    assert.equal(prodCreate.data.inStock, true);

    // [SELF_CHECK] This request tries to delete a category that still has a product assigned to it.
    const blockedDelCat = await req('DELETE', `/api/categories/${catId}`, { useAuth: true });
    // [SELF_CHECK] This assertion confirms deleting a category with linked products returns HTTP 409 Conflict.
    assert.equal(blockedDelCat.status, 409);

    // [SELF_CHECK] This request fetches the admin product list without query parameters to verify it returns a plain array.
    const prodArr = await req('GET', '/api/products', { useAuth: true });
    // [SELF_CHECK] This assertion confirms the unpaginated product response is an array.
    assert.equal(Array.isArray(prodArr.data), true);
    // [SELF_CHECK] This request fetches the paginated admin product list with page and limit parameters.
    const prodPaged = await req('GET', '/api/products?page=1&limit=10', { useAuth: true });
    // [SELF_CHECK] This assertion confirms the paginated response includes an items array.
    assert.equal(Array.isArray(prodPaged.data.items), true);
    // [SELF_CHECK] This assertion confirms the product summary reports 1 total product.
    assert.equal(prodPaged.data.summary.totalProducts, 1);

    // 5. Promotions + Banner
    // [SELF_CHECK] This request creates an active 10 percent storewide promo code named SAVE10.
    const promoRes = await req('POST', '/api/marketing/promotions', {
      useAuth: true,
      body: { name: 'Defense Sale', code: 'SAVE10', discount: '10% off', period: 'All week', scope: 'all products', status: 'Active' },
    });
    // [SELF_CHECK] This assertion confirms promotion creation returns HTTP 201 Created.
    assert.equal(promoRes.status, 201);

    // [SELF_CHECK] This request previews SAVE10 on two 10,000 peso items with delivery shipping.
    const validatePromo = await req('POST', '/api/public/promotions/validate', {
      body: { code: 'SAVE10', deliveryMethod: 'delivery', items: [{ id: prodId, quantity: 2 }] },
    });
    // [SELF_CHECK] This assertion confirms promo validation returns HTTP 200.
    assert.equal(validatePromo.status, 200);
    // [SELF_CHECK] This assertion confirms a 10 percent discount on 20,000 pesos equals 2,000 pesos.
    assert.equal(validatePromo.data.discountAmount, 2000); // 10% of 20,000
    // [SELF_CHECK] This assertion confirms the final total equals 20,000 minus 2,000 plus 250 shipping.
    assert.equal(validatePromo.data.total, 18250);         // 20,000 - 2,000 + 250 shipping

    // 6. Customer Checkout + Idempotency + Stock Deduction + Private Proof Gate
    // [SELF_CHECK] This key simulates a unique checkout submission ID used to test duplicate-click safety.
    const idemKey = 'selfcheck_order_0001';
    // [SELF_CHECK] This payload represents a complete customer checkout submission with QRPh receipt and promo code.
    const orderPayload = {
      fullName: 'Juan Dela Cruz',
      email: 'juan@example.com',
      mobileNumber: '09171234567',
      deliveryMethod: 'delivery',
      deliveryAddress: 'Vinzons Ave, Daet, Camarines Norte',
      paymentMethod: 'QRPh',
      promoCode: 'SAVE10',
      proofOfPayment: TINY_PNG_DATA_URL,
      items: [{ id: prodId, color: 'Black', quantity: 2 }],
    };

    // [SELF_CHECK] This request submits the customer order for the first time with the idempotency key.
    const order1 = await req('POST', '/api/public/orders', {
      headers: { 'Idempotency-Key': idemKey },
      body: orderPayload,
    });
    // [SELF_CHECK] This assertion confirms the new order is created with HTTP 201.
    assert.equal(order1.status, 201);
    // [SELF_CHECK] This assertion confirms the saved order total is 18,250 pesos.
    assert.equal(order1.data.total, 18250);
    // [SELF_CHECK] This assertion confirms the saved promo discount is 2,000 pesos.
    assert.equal(order1.data.discount, 2000);
    // [SELF_CHECK] This assertion confirms checkout returned a secret tracking token for the customer.
    assert.ok(order1.data.trackingToken);
    // [SELF_CHECK] This line saves the newly created order ID for tracking and admin workflow tests.
    const orderId = order1.data.id;
    // [SELF_CHECK] This line saves the tracking token to test the public order tracking endpoint.
    const trackingToken = order1.data.trackingToken;

    // [SELF_CHECK] This request replays the exact same checkout with the same Idempotency-Key to simulate a double click.
    const orderDup = await req('POST', '/api/public/orders', {
      headers: { 'Idempotency-Key': idemKey },
      body: orderPayload,
    });
    // [SELF_CHECK] This assertion confirms the replayed checkout returns HTTP 200 instead of creating a second order or failing on zero stock.
    assert.equal(orderDup.status, 200);
    // [SELF_CHECK] This assertion confirms the replayed request returns the original order ID.
    assert.equal(orderDup.data.id, orderId);

    // [SELF_CHECK] This request reads the product after checkout to verify stock deduction and auto out-of-stock status.
    const prodAfterOrder = await req('GET', `/api/products/${prodId}`, { useAuth: true });
    // [SELF_CHECK] This assertion confirms both units were deducted so stock is now 0.
    assert.equal(prodAfterOrder.data.stock, 0);
    // [SELF_CHECK] This assertion confirms visibility flipped automatically to Out of Stock when stock hit 0.
    assert.equal(prodAfterOrder.data.visibilityStatus, 'Out of Stock');

    // [SELF_CHECK] This request tries to track the order without providing the secret tracking token.
    const noTokenTrack = await req('GET', `/api/public/orders/${orderId}`);
    // [SELF_CHECK] This assertion confirms missing tracking tokens are rejected with HTTP 403.
    assert.equal(noTokenTrack.status, 403);
    // [SELF_CHECK] This request tracks the order using the valid secret tracking token.
    const okTrack = await req('GET', `/api/public/orders/${orderId}?token=${trackingToken}`);
    // [SELF_CHECK] This assertion confirms valid token tracking returns HTTP 200.
    assert.equal(okTrack.status, 200);
    // [SELF_CHECK] This assertion confirms the tracked order initially has status Pending.
    assert.equal(okTrack.data.status, 'Pending');

    // [SELF_CHECK] This request tries to view the payment receipt while logged out to verify private receipt protection.
    const unauthProof = await req('GET', `/api/orders/${orderId}/proof`);
    // [SELF_CHECK] This assertion confirms unauthenticated receipt access is blocked with HTTP 401.
    assert.equal(unauthProof.status, 401);
    // [SELF_CHECK] This request views the same private payment receipt as the logged-in admin.
    const adminProof = await req('GET', `/api/orders/${orderId}/proof`, { useAuth: true });
    // [SELF_CHECK] This assertion confirms the logged-in admin can retrieve the private receipt with HTTP 200.
    assert.equal(adminProof.status, 200);

    // 7. Admin Order Tracking, Payment Verify, Cancel (Stock Restore) & Reactivate
    // [SELF_CHECK] This request saves an LBC courier tracking number on the delivery order.
    const trackSave = await req('PATCH', `/api/orders/${orderId}/tracking`, {
      useAuth: true,
      body: { trackingNumber: 'LBC-9999-8888' },
    });
    // [SELF_CHECK] This assertion confirms saving the tracking number returns HTTP 200.
    assert.equal(trackSave.status, 200);
    // [SELF_CHECK] This assertion confirms the saved tracking number matches LBC-9999-8888.
    assert.equal(trackSave.data.trackingNumber, 'LBC-9999-8888');

    // [SELF_CHECK] This request marks the order's QRPh payment status as Paid.
    const payVerify = await req('PATCH', `/api/orders/${orderId}/payment-status`, {
      useAuth: true,
      body: { paymentStatus: 'Paid' },
    });
    // [SELF_CHECK] This assertion confirms verifying payment returns HTTP 200.
    assert.equal(payVerify.status, 200);
    // [SELF_CHECK] This assertion confirms the order's payment status is now Paid.
    assert.equal(payVerify.data.paymentStatus, 'Paid');

    // [SELF_CHECK] This request cancels the order to verify that product stock is automatically restored.
    const cancelRes = await req('PATCH', `/api/orders/${orderId}/status`, {
      useAuth: true,
      body: { status: 'Cancelled' },
    });
    // [SELF_CHECK] This assertion confirms cancelling the order returns HTTP 200.
    assert.equal(cancelRes.status, 200);
    // [SELF_CHECK] This request reloads the product after cancellation to check restored inventory.
    const prodRestored = await req('GET', `/api/products/${prodId}`, { useAuth: true });
    // [SELF_CHECK] This assertion confirms both units were returned so stock is back to 2.
    assert.equal(prodRestored.data.stock, 2);
    // [SELF_CHECK] This assertion confirms visibility automatically switched back to Published.
    assert.equal(prodRestored.data.visibilityStatus, 'Published');

    // [SELF_CHECK] This request reactivates the cancelled order to Processing to verify stock is deducted again.
    const reactivateRes = await req('PATCH', `/api/orders/${orderId}/status`, {
      useAuth: true,
      body: { status: 'Processing' },
    });
    // [SELF_CHECK] This assertion confirms reactivating the order returns HTTP 200.
    assert.equal(reactivateRes.status, 200);
    // [SELF_CHECK] This request reloads the product after reactivation to check the stock count.
    const prodRededucted = await req('GET', `/api/products/${prodId}`, { useAuth: true });
    // [SELF_CHECK] This assertion confirms stock was deducted back down to 0.
    assert.equal(prodRededucted.data.stock, 0);

    // [SELF_CHECK] This request downloads the filtered admin orders CSV export.
    const ordersCsv = await req('GET', '/api/orders/export', { useAuth: true });
    // [SELF_CHECK] This assertion confirms the orders CSV export returns HTTP 200.
    assert.equal(ordersCsv.status, 200);
    // [SELF_CHECK] This assertion confirms the CSV contains the Promo Code and Discount column headers.
    assert.match(ordersCsv.data, /Promo Code,Discount \(PHP\)/);
    // [SELF_CHECK] This assertion confirms the CSV row includes the saved LBC tracking number.
    assert.match(ordersCsv.data, /LBC-9999-8888/);

    // 8. Inquiry + Dashboard Overview + Payment Settings + Logout
    // [SELF_CHECK] This request submits a customer Contact Us inquiry message.
    const inqCreate = await req('POST', '/api/public/inquiries', {
      body: { name: 'Maria Santos', email: 'maria@example.com', message: 'Is this available in Daet?' },
    });
    // [SELF_CHECK] This assertion confirms saving an inquiry returns HTTP 201 Created.
    assert.equal(inqCreate.status, 201);

    // [SELF_CHECK] This request loads the admin dashboard overview metrics after the paid order was placed.
    const dash = await req('GET', '/api/dashboard/overview', { useAuth: true });
    // [SELF_CHECK] This assertion confirms the dashboard overview returns HTTP 200.
    assert.equal(dash.status, 200);
    // [SELF_CHECK] This assertion confirms total 30-day revenue matches the 18,250 peso paid order.
    assert.equal(dash.data.totalRevenue, 18250);
    // [SELF_CHECK] This assertion confirms the weekly chart contains all 7 days.
    assert.equal(dash.data.weeklyOrders.length, 7);

    // [SELF_CHECK] This request updates the store shipping fee to 150 pesos in payment settings.
    const payUpdate = await req('PUT', '/api/settings/payment', {
      useAuth: true,
      body: { shippingFee: 150, pickupEnabled: true },
    });
    // [SELF_CHECK] This assertion confirms updating payment settings returns HTTP 200.
    assert.equal(payUpdate.status, 200);
    // [SELF_CHECK] This assertion confirms the saved shipping fee is now 150 pesos.
    assert.equal(payUpdate.data.shippingFee, 150);

    // [SELF_CHECK] This request logs the admin out so the session row is deleted from SQLite.
    const logoutRes = await req('POST', '/api/auth/logout', { useAuth: true });
    // [SELF_CHECK] This assertion confirms logging out returns HTTP 200.
    assert.equal(logoutRes.status, 200);
    // [SELF_CHECK] This request calls /api/auth/me with the old cookie to prove the logged-out session is invalid.
    const meAfterLogout = await req('GET', '/api/auth/me', { useAuth: true });
    // [SELF_CHECK] This assertion confirms the invalidated session now returns HTTP 401.
    assert.equal(meAfterLogout.status, 401);

    // [SELF_CHECK] This log prints confirmation when every single automated assertion passes.
    console.log('ALL SELF-CHECK TESTS PASSED!');
  } finally {
    // [SELF_CHECK] This await closes the temporary HTTP listener before deleting temporary files.
    await new Promise((resolve) => srv.close(resolve));
    // [SELF_CHECK] This import grabs the SQLite connection so it can be closed cleanly before Windows file deletion.
    const { db } = require('./db');
    // [SELF_CHECK] This line closes the temporary SQLite database handle to release file locks.
    try { db.close(); } catch {}
    // [SELF_CHECK] This line deletes the temporary folder containing the test database and uploads.
    try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch {}
  }
}

// [SELF_CHECK] This call starts the test suite and exits with status 1 if any assertion fails.
runTests().catch((err) => {
  // [SELF_CHECK] This log prints the failing assertion or error details to stderr.
  console.error('SELF-CHECK FAILED:', err);
  // [SELF_CHECK] This line terminates Node with a non-zero exit code to signal failure.
  process.exit(1);
});
