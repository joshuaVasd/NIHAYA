// ============================================================================
// FILE: backend/routes/products.js
// WHAT IT DOES:
//   Handles all Admin Category & Product Inventory endpoints:
//   - GET/POST        /api/categories             -> List or create categories
//   - PUT/DELETE      /api/categories/:id         -> Edit (cascading name) or delete category
//   - GET/POST        /api/products               -> List (with search/filter/sort/page) or create product
//   - GET             /api/products/export        -> Download filtered inventory as CSV
//   - PATCH           /api/products/:id/visibility-> Quick Published / Hidden / Out of Stock switch
//   - GET/PUT/DELETE  /api/products/:id           -> View, edit, or delete one product + clean old images
//
// SEARCH TAGS:
//   [SEARCH: ADMIN-CATEGORIES]  [SEARCH: ADMIN-PRODUCTS]  [SEARCH: PRODUCTS-CSV]
// ============================================================================

'use strict';

const crypto = require('node:crypto');
const {
  db,
  HttpError,
  slugify,
  safeJsonParse,
  normalizeVisibility,
  persistUploadedFile,
  persistGallery,
  deleteUploadIfUnused,
  runInTransaction,
  isDefaultCategoryId,
  serializeCategory,
  serializeProduct,
} = require('../db');
const {
  ALLOWED_VISIBILITY_STATUSES,
  ALLOWED_CATEGORY_STOCK,
  ALLOWED_CATEGORY_VISIBILITY,
  getLocalDateKey,
  requireAdmin,
  sendJson,
  readJsonBody,
  sendCsv,
  cleanText,
  cleanColors,
  cleanSpecs,
  parsePagination,
  runPaginatedQuery,
} = require('../helpers');

// [ADMIN_PRODUCTS] Builds the shared SQL filter conditions so both the admin product table and CSV export apply the exact same search, category, and stock filters.
function buildProductFilterSql(searchParams) {
  // [ADMIN_PRODUCTS] Reads and normalizes the optional search keyword from the query string, capped at 120 characters.
  const q = (searchParams.get('q') || searchParams.get('search') || '').trim().toLowerCase().slice(0, 120);
  // [ADMIN_PRODUCTS] Reads and trims the selected category filter from the query string.
  const category = (searchParams.get('category') || '').trim();
  // [ADMIN_PRODUCTS] Reads and trims the selected visibility or stock status filter from the query string.
  const filter = (searchParams.get('filter') || '').trim();

  // [ADMIN_PRODUCTS] Initializes an array to collect active SQL WHERE conditions.
  const where = [];
  // [ADMIN_PRODUCTS] Initializes an array to store parameterized query values safely.
  const params = [];

  // [ADMIN_PRODUCTS] Applies a case-insensitive keyword filter when the admin enters a search term.
  if (q) {
    // [ADMIN_PRODUCTS] Wraps the search term in SQL wildcards for partial matching.
    const like = `%${q}%`;
    // [ADMIN_PRODUCTS] Matches the search keyword against the product name, category, or brand.
    where.push('(LOWER(name) LIKE ? OR LOWER(category) LIKE ? OR LOWER(brand) LIKE ?)');
    // [ADMIN_PRODUCTS] Binds the wildcard search term for all three matched columns.
    params.push(like, like, like);
  }
  // [ADMIN_PRODUCTS] Filters by a specific category unless the admin selected All.
  if (category && category !== 'All') {
    // [ADMIN_PRODUCTS] Adds an exact category match condition to the WHERE clause.
    where.push('category = ?');
    // [ADMIN_PRODUCTS] Binds the chosen category name as a SQL parameter.
    params.push(category);
  }
  // [ADMIN_PRODUCTS] Applies visibility or inventory status filters unless the admin selected All.
  if (filter && filter !== 'All') {
    // [ADMIN_PRODUCTS] Filters for products that are published, visible on the website, and currently in stock.
    if (filter === 'Published') where.push("visibility_status = 'Published' AND show_on_website = 1 AND stock > 0");
    // [ADMIN_PRODUCTS] Filters for products marked as Hidden or turned off from website display.
    else if (filter === 'Hidden') where.push("(visibility_status = 'Hidden' OR show_on_website = 0)");
    // [ADMIN_PRODUCTS] Filters for products marked Out of Stock or having zero remaining inventory.
    else if (filter === 'Out of Stock' || filter === 'Out of stock') where.push("(visibility_status = 'Out of Stock' OR stock <= 0)");
    // [ADMIN_PRODUCTS] Filters for products with low inventory between one and nine units remaining.
    else if (filter === 'Low stock') where.push('stock > 0 AND stock <= 9');
  }

  // [ADMIN_PRODUCTS] Returns the parsed filter values, combined SQL WHERE clause, and parameter list.
  return {
    q,
    category,
    filter,
    whereSql: where.length ? `WHERE ${where.join(' AND ')}` : '',
    params,
  };
}

// [SERVER_ROUTING] Routes incoming admin API requests for product inventory and category management to the matching endpoint handler.
async function handleProductRoutes(req, res, method, pathname, parsedUrl) {
  // --------------------------------------------------------------------------
  // [SEARCH: ADMIN-CATEGORIES] GET & POST /api/categories
  // --------------------------------------------------------------------------
  // [ADMIN_CATEGORIES] Handles requests to list all categories or create a new product category in the admin panel.
  if (pathname === '/api/categories') {
    // [ADMIN_CATEGORIES] Lists all store categories alphabetically so the admin can view and manage them.
    if (method === 'GET') {
      // [ADMIN_CATEGORIES] Verifies that the requester has a valid authenticated admin session.
      const auth = requireAdmin(req, res);
      // [ADMIN_CATEGORIES] Stops processing if admin authentication failed and an error response was already sent.
      if (!auth) return true;
      // [ADMIN_CATEGORIES] Queries every category record from SQLite sorted alphabetically by name.
      const rows = db.prepare('SELECT * FROM categories ORDER BY name ASC').all();
      // [ADMIN_CATEGORIES] Serializes the category rows and returns them as a JSON array with HTTP 200.
      sendJson(req, res, 200, rows.map(serializeCategory));
      // [ADMIN_CATEGORIES] Signals to the main router that this request has been fully handled.
      return true;
    }

    // [ADMIN_CATEGORIES] Creates a new product category with validation, duplicate prevention, and optional image upload.
    if (method === 'POST') {
      // [ADMIN_CATEGORIES] Verifies both admin authentication and a valid CSRF token before creating a category.
      const auth = requireAdmin(req, res, { requireCsrf: true });
      // [ADMIN_CATEGORIES] Stops processing if the admin or CSRF check failed.
      if (!auth) return true;

      // [ADMIN_CATEGORIES] Parses the JSON request body containing the new category details.
      const body = await readJsonBody(req);
      // [ADMIN_CATEGORIES] Sanitizes and validates the required category name with a minimum length of two characters.
      const name = cleanText(body.name, 80, 'Category name', { required: true, minLen: 2 });
      // [ADMIN_CATEGORIES] Generates a URL-friendly slug from the cleaned category name.
      const slug = slugify(name);

      // [ADMIN_CATEGORIES] Checks SQLite to see whether another category already uses the same name or slug.
      const duplicate = db
        .prepare('SELECT id FROM categories WHERE LOWER(name) = LOWER(?) OR LOWER(slug) = LOWER(?)')
        .get(name, slug);
      // [ADMIN_CATEGORIES] Rejects the request with HTTP 409 if a duplicate category name or slug already exists.
      if (duplicate) throw new HttpError(409, `Category "${name}" already exists.`);

      // [ADMIN_CATEGORIES] Sanitizes the category stock status label, defaulting to In stock.
      const stockStatus = cleanText(body.stockStatus || 'In stock', 30, 'Stock status');
      // [ADMIN_CATEGORIES] Sanitizes the category storefront visibility label, defaulting to Visible in shop.
      const visibility = cleanText(body.visibility || 'Visible in shop', 30, 'Visibility');
      // [ADMIN_CATEGORIES] Rejects the request with HTTP 400 if the stock status is not an allowed value.
      if (!ALLOWED_CATEGORY_STOCK.has(stockStatus)) throw new HttpError(400, 'Invalid category stock status.');
      // [ADMIN_CATEGORIES] Rejects the request with HTTP 400 if the visibility option is not an allowed value.
      if (!ALLOWED_CATEGORY_VISIBILITY.has(visibility)) throw new HttpError(400, 'Invalid category visibility.');

      // [ADMIN_CATEGORIES] Captures the current UTC timestamp for the category creation and update fields.
      const now = new Date().toISOString();
      // [ADMIN_CATEGORIES] Generates a unique category identifier combining the slug with the current timestamp suffix.
      const id = `cat-${slug}-${Date.now().toString().slice(-4)}`;
      // [ADMIN_CATEGORIES] Saves any uploaded category image to disk and returns its stored path.
      const image = persistUploadedFile(body.image, 'cat');

      // [ADMIN_CATEGORIES] Inserts the new category record into the categories table.
      db.prepare(
        'INSERT INTO categories (id, name, slug, image, stock_status, visibility, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
      ).run(id, name, slug, image, stockStatus, visibility, now, now);

      // [ADMIN_CATEGORIES] Fetches the newly created category, serializes it, and returns it with HTTP 201.
      sendJson(req, res, 201, serializeCategory(db.prepare('SELECT * FROM categories WHERE id = ?').get(id)));
      // [ADMIN_CATEGORIES] Signals to the main router that this request has been handled.
      return true;
    }
  }

  // --------------------------------------------------------------------------
  // [SEARCH: ADMIN-CATEGORIES] PUT & DELETE /api/categories/:id
  // --------------------------------------------------------------------------
  // [ADMIN_CATEGORIES] Checks whether the request URL targets a specific category by its ID.
  const catIdMatch = pathname.match(/^\/api\/categories\/([^/]+)$/);
  // [ADMIN_CATEGORIES] Handles editing or deleting an existing product category by its ID.
  if (catIdMatch) {
    // [ADMIN_CATEGORIES] Verifies admin authentication and enforces CSRF protection on modifying requests.
    const auth = requireAdmin(req, res, { requireCsrf: method !== 'GET' });
    // [ADMIN_CATEGORIES] Stops processing if admin or CSRF verification failed.
    if (!auth) return true;

    // [ADMIN_CATEGORIES] Extracts and URL-decodes the target category ID from the route parameter.
    const id = decodeURIComponent(catIdMatch[1]).slice(0, 80);
    // [ADMIN_CATEGORIES] Looks up the existing category record in SQLite using its ID.
    const existing = db.prepare('SELECT * FROM categories WHERE id = ?').get(id);
    // [ADMIN_CATEGORIES] Returns HTTP 404 when no category matches the requested ID.
    if (!existing) throw new HttpError(404, 'Category not found.');

    // [ADMIN_CATEGORIES] Updates an existing category and cascades any rename to all products assigned to it.
    if (method === 'PUT') {
      // [ADMIN_CATEGORIES] Parses the JSON payload containing the updated category fields.
      const body = await readJsonBody(req);
      // [ADMIN_CATEGORIES] Sanitizes and validates the updated category name, falling back to the current name.
      const name = cleanText(body.name ?? existing.name, 80, 'Category name', { required: true, minLen: 2 });
      // [ADMIN_CATEGORIES] Recomputes the URL-friendly slug from the updated category name.
      const slug = slugify(name);

      // [ADMIN_CATEGORIES] Checks whether another category already uses the new name or slug so renaming cannot cause a collision.
      const duplicate = db
        .prepare('SELECT id FROM categories WHERE (LOWER(name) = LOWER(?) OR LOWER(slug) = LOWER(?)) AND id != ?')
        .get(name, slug, id);
      // [ADMIN_CATEGORIES] Rejects the update with HTTP 409 if another category already owns that name or slug.
      if (duplicate) throw new HttpError(409, `Category "${name}" already exists.`);

      // [ADMIN_CATEGORIES] Sanitizes the updated stock status, keeping the existing value if omitted.
      const stockStatus = cleanText(body.stockStatus ?? existing.stock_status, 30, 'Stock status');
      // [ADMIN_CATEGORIES] Sanitizes the updated visibility status, keeping the existing value if omitted.
      const visibility = cleanText(body.visibility ?? existing.visibility, 30, 'Visibility');
      // [ADMIN_CATEGORIES] Rejects the update with HTTP 400 if the stock status value is invalid.
      if (!ALLOWED_CATEGORY_STOCK.has(stockStatus)) throw new HttpError(400, 'Invalid category stock status.');
      // [ADMIN_CATEGORIES] Rejects the update with HTTP 400 if the visibility value is invalid.
      if (!ALLOWED_CATEGORY_VISIBILITY.has(visibility)) throw new HttpError(400, 'Invalid category visibility.');

      // [ADMIN_CATEGORIES] Keeps default categories image-free (they use default icons) and preserves existing custom category images since images are only added on creation.
      const image = isDefaultCategoryId(id) ? '' : existing.image || '';
      // [ADMIN_CATEGORIES] Captures the current UTC timestamp for the updated_at columns.
      const now = new Date().toISOString();

      // [ADMIN_CATEGORIES] Wraps the category update and product rename cascade in one atomic database transaction.
      runInTransaction(() => {
        // [ADMIN_CATEGORIES] Saves the updated category metadata, image, and timestamp in SQLite.
        db.prepare(
          'UPDATE categories SET name = ?, slug = ?, image = ?, stock_status = ?, visibility = ?, updated_at = ? WHERE id = ?'
        ).run(name, slug, image, stockStatus, visibility, now, id);

        // [ADMIN_CATEGORIES] Checks whether the category was renamed so linked products can be updated together.
        if (name !== existing.name) {
          // [ADMIN_CATEGORIES] Updates every product in the renamed category so none become orphaned under the old name.
          db.prepare('UPDATE products SET category = ?, updated_at = ? WHERE category = ?').run(name, now, existing.name);
        }
      });

      // [ADMIN_CATEGORIES] Removes the replaced category image file from disk if no other record references it.
      if (existing.image && existing.image !== image) deleteUploadIfUnused(existing.image);
      // [ADMIN_CATEGORIES] Reloads the updated category from SQLite, serializes it, and returns it with HTTP 200.
      sendJson(req, res, 200, serializeCategory(db.prepare('SELECT * FROM categories WHERE id = ?').get(id)));
      // [ADMIN_CATEGORIES] Signals to the main router that this update request has been handled.
      return true;
    }

    // [ADMIN_CATEGORIES] Deletes an empty category only after verifying no products are still assigned to it.
    if (method === 'DELETE') {
      // [ADMIN_CATEGORIES] Counts how many products are currently assigned to this category.
      const linkedCount = Number(
        db.prepare('SELECT COUNT(*) AS count FROM products WHERE LOWER(category) = LOWER(?)').get(existing.name)?.count
      ) || 0;
      // [ADMIN_CATEGORIES] Blocks deletion with HTTP 409 when at least one product still belongs to the category.
      if (linkedCount > 0) {
        // [ADMIN_CATEGORIES] Returns a descriptive conflict message telling the admin how many products must be reassigned or deleted first.
        throw new HttpError(
          409,
          `Cannot delete category "${existing.name}" because ${linkedCount} ${linkedCount === 1 ? 'product is' : 'products are'} still assigned to it. Reassign or delete ${linkedCount === 1 ? 'that product' : 'those products'} first.`
        );
      }

      // [ADMIN_CATEGORIES] Permanently deletes the empty category record from SQLite.
      db.prepare('DELETE FROM categories WHERE id = ?').run(id);
      // [ADMIN_CATEGORIES] Deletes the category image file from disk if nothing else references it.
      if (existing.image) deleteUploadIfUnused(existing.image);
      // [ADMIN_CATEGORIES] Returns a JSON confirmation with the deleted category ID.
      sendJson(req, res, 200, { deleted: true, id });
      // [ADMIN_CATEGORIES] Signals to the main router that this delete request has been handled.
      return true;
    }
  }

  // --------------------------------------------------------------------------
  // [SEARCH: ADMIN-PRODUCTS] GET & POST /api/products
  // --------------------------------------------------------------------------
  // [ADMIN_PRODUCTS] Handles requests to list admin inventory or add a new product to the catalog.
  if (pathname === '/api/products') {
    // [ADMIN_PRODUCTS] Returns the admin product inventory with optional search, category, visibility, sorting, pagination, and summary counts.
    if (method === 'GET') {
      // [ADMIN_PRODUCTS] Verifies that the requester has a valid admin session.
      const auth = requireAdmin(req, res);
      // [ADMIN_PRODUCTS] Stops processing if admin authentication failed.
      if (!auth) return true;

      // [ADMIN_PRODUCTS] Reads the URL query parameters sent by the admin inventory page.
      const sp = parsedUrl.searchParams;
      // [ADMIN_PRODUCTS] Parses the requested page number and page size with a default limit of ten products.
      const paged = parsePagination(sp, { defaultLimit: 10 });
      // [ADMIN_PRODUCTS] Builds the SQL filter clause and parameters from the search, category, and status query params.
      const { q, category, filter, whereSql, params } = buildProductFilterSql(sp);
      // [ADMIN_PRODUCTS] Reads the requested sort column, defaulting to created_at.
      const sortParam = (sp.get('sort') || 'created_at').trim().toLowerCase();
      // [ADMIN_PRODUCTS] Determines whether to sort results in ascending or descending order.
      const dir = String(sp.get('dir') || 'desc').trim().toLowerCase() === 'asc' ? 'ASC' : 'DESC';

      // [ADMIN_PRODUCTS] Checks whether the caller requested pagination, filtering, or sorting instead of a plain full list.
      const wantsPaginated =
        paged.hasExplicit ||
        Boolean(q) ||
        Boolean(category && category !== 'All') ||
        Boolean(filter && filter !== 'All') ||
        sp.has('sort') ||
        sp.has('dir');

      // [ADMIN_PRODUCTS] Returns a plain unpaginated product array when no filter, sort, or page parameters were supplied.
      if (!wantsPaginated) {
        // [ADMIN_PRODUCTS] Fetches every product from SQLite ordered newest first.
        const rows = db.prepare('SELECT * FROM products ORDER BY datetime(created_at) DESC').all();
        // [ADMIN_PRODUCTS] Serializes all products and sends them back as a plain JSON array.
        sendJson(req, res, 200, rows.map(serializeProduct));
        // [ADMIN_PRODUCTS] Signals to the main router that this request has been handled.
        return true;
      }

      // [ADMIN_PRODUCTS] Maps allowed sort parameter keys to safe SQL ORDER BY expressions.
      const sortColumns = {
        name: 'LOWER(name)',
        price: 'price',
        stock: 'stock',
        sales: 'sales',
        category: 'LOWER(category)',
        created_at: 'datetime(created_at)',
      };

      // [ADMIN_PRODUCTS] Runs the filtered, sorted, and paginated products query and serializes each matching row.
      const { items, pagination } = runPaginatedQuery({
        table: 'products',
        whereSql,
        params,
        orderCol: sortColumns[sortParam] || 'datetime(created_at)',
        dir,
        paged,
        serialize: serializeProduct,
        forceLimit: true,
      });

      // [ADMIN_PRODUCTS] Aggregates overall catalog counts for total, published, hidden, and low-stock products.
      const summaryRow = db
        .prepare(
          `SELECT
             COUNT(*) AS totalProducts,
             SUM(CASE WHEN visibility_status = 'Published' AND show_on_website = 1 AND stock > 0 THEN 1 ELSE 0 END) AS publishedCount,
             SUM(CASE WHEN visibility_status = 'Hidden' OR show_on_website = 0 THEN 1 ELSE 0 END) AS hiddenCount,
             SUM(CASE WHEN stock > 0 AND stock <= 9 THEN 1 ELSE 0 END) AS lowStockCount
           FROM products`
        )
        .get();

      // [ADMIN_PRODUCTS] Returns the paginated product list together with summary counters and pagination metadata.
      sendJson(req, res, 200, {
        items,
        summary: {
          totalProducts: Number(summaryRow?.totalProducts) || 0,
          publishedCount: Number(summaryRow?.publishedCount) || 0,
          hiddenCount: Number(summaryRow?.hiddenCount) || 0,
          lowStockCount: Number(summaryRow?.lowStockCount) || 0,
        },
        pagination,
      });
      // [ADMIN_PRODUCTS] Signals to the main router that this request has been handled.
      return true;
    }

    // [ADMIN_PRODUCTS] Creates a new product in the catalog after validating pricing, stock, visibility, specs, and uploaded images.
    if (method === 'POST') {
      // [ADMIN_PRODUCTS] Verifies admin authentication and CSRF token before creating a product.
      const auth = requireAdmin(req, res, { requireCsrf: true });
      // [ADMIN_PRODUCTS] Stops processing if admin or CSRF verification failed.
      if (!auth) return true;

      // [ADMIN_PRODUCTS] Parses the JSON request body containing the new product fields.
      const body = await readJsonBody(req);
      // [ADMIN_PRODUCTS] Sanitizes and validates the required product name with at least two characters.
      const name = cleanText(body.name, 160, 'Product name', { required: true, minLen: 2 });
      // [ADMIN_PRODUCTS] Sanitizes and validates the required category assignment for the product.
      const category = cleanText(body.category, 80, 'Category', { required: true });
      // [ADMIN_PRODUCTS] Converts the submitted product price into a numeric value for validation.
      const price = Number(body.price);
      // [ADMIN_PRODUCTS] Converts the submitted inventory stock quantity into a number for validation.
      const stock = Number(body.stock);

      // [ADMIN_PRODUCTS] Rejects the request with HTTP 400 if the price is missing, negative, or exceeds ten million.
      if (!Number.isFinite(price) || price < 0 || price > 10_000_000) {
        // [ADMIN_PRODUCTS] Returns a validation error explaining the allowed product price range.
        throw new HttpError(400, 'Product price must be between 0 and 10,000,000.');
      }
      // [ADMIN_PRODUCTS] Rejects the request with HTTP 400 if the stock quantity is not a whole number between zero and one million.
      if (!Number.isInteger(stock) || stock < 0 || stock > 1_000_000) {
        // [ADMIN_PRODUCTS] Returns a validation error requiring a non-negative integer stock quantity.
        throw new HttpError(400, 'Stock quantity must be a whole number (0 or greater).');
      }
      // [ADMIN_PRODUCTS] Rejects the request with HTTP 400 if an unrecognized visibility status was submitted.
      if (body.visibilityStatus !== undefined && !ALLOWED_VISIBILITY_STATUSES.has(String(body.visibilityStatus))) {
        // [ADMIN_PRODUCTS] Returns a validation error listing the allowed visibility status values.
        throw new HttpError(400, 'Visibility status must be Published, Hidden, or Out of Stock.');
      }

      // [ADMIN_PRODUCTS] Sanitizes the product technical specifications object.
      const specs = cleanSpecs(body.specs);
      // [ADMIN_PRODUCTS] Sanitizes the list of available color variants for the product.
      const colors = cleanColors(body.colors);
      // [ADMIN_PRODUCTS] Cleans the product brand name, falling back to the specs brand or NIHAYA.
      const brand = cleanText(body.brand ?? specs.brand ?? 'NIHAYA', 80, 'Brand') || 'NIHAYA';
      // [ADMIN_PRODUCTS] Sanitizes the product description up to 3,000 characters.
      const description = cleanText(body.description, 3000, 'Description');
      // [ADMIN_PRODUCTS] Sanitizes the included box contents text up to 500 characters.
      const boxContents = cleanText(body.boxContents, 500, 'Box contents');
      // [ADMIN_PRODUCTS] Converts the featured flag into a SQLite integer value of one or zero.
      const featured = body.featured ? 1 : 0;
      // [ADMIN_PRODUCTS] Reconciles the product visibility status and storefront toggle with its stock count.
      const { visibilityStatus, showOnWebsite } = normalizeVisibility(body.visibilityStatus, body.showOnWebsite, stock);

      // [ADMIN_PRODUCTS] Saves the uploaded primary product image to disk and returns its stored path.
      const image = persistUploadedFile(body.image, 'prod');
      // [ADMIN_PRODUCTS] Saves any uploaded gallery images to disk and returns their stored paths.
      const gallery = persistGallery(body.gallery);
      // [ADMIN_PRODUCTS] Captures the current UTC timestamp for the new product record.
      const now = new Date().toISOString();
      // [ADMIN_PRODUCTS] Generates a unique PRD-prefixed product ID using the timestamp and random hex bytes.
      const id = `PRD-${Date.now().toString().slice(-6)}${crypto.randomBytes(2).toString('hex').toUpperCase()}`;

      // [ADMIN_PRODUCTS] Inserts the complete new product record and serialized JSON fields into SQLite.
      db.prepare(
        `INSERT INTO products (
           id, name, slug, category, brand, description, box_contents,
           price, stock, sales, featured, show_on_website, visibility_status,
           image, gallery_json, colors_json, specs_json, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        id, name, slugify(name), category, brand, description, boxContents,
        price, stock, featured, showOnWebsite, visibilityStatus,
        image, JSON.stringify(gallery), JSON.stringify(colors), JSON.stringify(specs), now, now
      );

      // [ADMIN_PRODUCTS] Reloads the newly created product, serializes it, and returns it with HTTP 201.
      sendJson(req, res, 201, serializeProduct(db.prepare('SELECT * FROM products WHERE id = ?').get(id)));
      // [ADMIN_PRODUCTS] Signals to the main router that this creation request has been handled.
      return true;
    }
  }

  // --------------------------------------------------------------------------
  // [SEARCH: PRODUCTS-CSV] GET /api/products/export
  // --------------------------------------------------------------------------
  // [ADMIN_PRODUCTS] Exports the currently filtered admin product inventory as a downloadable CSV spreadsheet.
  if (method === 'GET' && pathname === '/api/products/export') {
    // [ADMIN_PRODUCTS] Verifies that the requester has a valid admin session before exporting inventory data.
    const auth = requireAdmin(req, res);
    // [ADMIN_PRODUCTS] Stops processing if admin authentication failed.
    if (!auth) return true;

    // [ADMIN_PRODUCTS] Reuses the shared filter builder so the CSV matches the active table filters.
    const { whereSql, params } = buildProductFilterSql(parsedUrl.searchParams);
    // [ADMIN_PRODUCTS] Queries all matching products alphabetically by name and serializes them for export.
    const rows = db
      .prepare(`SELECT * FROM products ${whereSql} ORDER BY LOWER(name) ASC`)
      .all(...params)
      .map(serializeProduct);

    // [ADMIN_PRODUCTS] Formats the product rows into a dated CSV file and streams it as a download.
    sendCsv(
      req,
      res,
      `nihaya-inventory-${getLocalDateKey()}.csv`,
      ['Product ID', 'Name', 'Category', 'Brand', 'Price (PHP)', 'Stock', 'Sales', 'Visibility', 'Featured', 'Updated At'],
      rows.map((p) => [p.id, p.name, p.category, p.brand, p.price, p.stock, p.sales, p.visibilityStatus, p.featured ? 'Yes' : 'No', p.updatedAt])
    );
    // [ADMIN_PRODUCTS] Signals to the main router that the CSV export request has been handled.
    return true;
  }

  // --------------------------------------------------------------------------
  // [SEARCH: ADMIN-PRODUCTS] PATCH /api/products/:id/visibility
  // --------------------------------------------------------------------------
  // [ADMIN_PRODUCTS] Checks whether the request URL targets a specific product's quick visibility endpoint.
  const prodVisMatch = pathname.match(/^\/api\/products\/([^/]+)\/visibility$/);
  // [ADMIN_PRODUCTS] Quickly switches a product between Published, Hidden, or Out of Stock without editing other fields.
  if (method === 'PATCH' && prodVisMatch) {
    // [ADMIN_PRODUCTS] Verifies admin authentication and CSRF protection before changing product visibility.
    const auth = requireAdmin(req, res, { requireCsrf: true });
    // [ADMIN_PRODUCTS] Stops processing if admin or CSRF verification failed.
    if (!auth) return true;

    // [ADMIN_PRODUCTS] Extracts and URL-decodes the target product ID from the route path.
    const id = decodeURIComponent(prodVisMatch[1]).slice(0, 64);
    // [ADMIN_PRODUCTS] Loads the current product record from SQLite to inspect its stock and status.
    const existing = db.prepare('SELECT * FROM products WHERE id = ?').get(id);
    // [ADMIN_PRODUCTS] Returns HTTP 404 if no product exists with the requested ID.
    if (!existing) throw new HttpError(404, 'Product not found.');

    // [ADMIN_PRODUCTS] Parses the JSON payload containing the requested visibility status or storefront toggle.
    const body = await readJsonBody(req);
    // [ADMIN_PRODUCTS] Extracts and trims the requested visibility status string.
    const requestedStatus = String(body.visibilityStatus || '').trim();
    // [ADMIN_PRODUCTS] Rejects the request with HTTP 400 if the requested visibility status is invalid.
    if (requestedStatus && !ALLOWED_VISIBILITY_STATUSES.has(requestedStatus)) {
      // [ADMIN_PRODUCTS] Returns a validation error listing the supported visibility status values.
      throw new HttpError(400, 'Visibility status must be Published, Hidden, or Out of Stock.');
    }

    // [ADMIN_PRODUCTS] Computes the final visibility status and website display flag based on current inventory stock.
    const { visibilityStatus, showOnWebsite } = normalizeVisibility(
      requestedStatus || existing.visibility_status,
      body.showOnWebsite,
      existing.stock
    );

    // [ADMIN_PRODUCTS] Saves the updated visibility status, website flag, and timestamp in SQLite.
    db.prepare('UPDATE products SET visibility_status = ?, show_on_website = ?, updated_at = ? WHERE id = ?').run(
      visibilityStatus,
      showOnWebsite,
      new Date().toISOString(),
      id
    );

    // [ADMIN_PRODUCTS] Reloads the updated product, serializes it, and returns it with HTTP 200.
    sendJson(req, res, 200, serializeProduct(db.prepare('SELECT * FROM products WHERE id = ?').get(id)));
    // [ADMIN_PRODUCTS] Signals to the main router that this visibility update has been handled.
    return true;
  }

  // --------------------------------------------------------------------------
  // [SEARCH: ADMIN-PRODUCTS] GET, PUT, DELETE /api/products/:id
  // --------------------------------------------------------------------------
  // [ADMIN_PRODUCTS] Checks whether the request URL targets a single product by its ID.
  const prodIdMatch = pathname.match(/^\/api\/products\/([^/]+)$/);
  // [ADMIN_PRODUCTS] Handles viewing, updating, or deleting a single product in the admin inventory.
  if (prodIdMatch) {
    // [ADMIN_PRODUCTS] Verifies admin authentication and requires a valid CSRF token for PUT and DELETE requests.
    const auth = requireAdmin(req, res, { requireCsrf: method !== 'GET' });
    // [ADMIN_PRODUCTS] Stops processing if admin or CSRF verification failed.
    if (!auth) return true;

    // [ADMIN_PRODUCTS] Extracts and URL-decodes the target product ID from the URL parameter.
    const id = decodeURIComponent(prodIdMatch[1]).slice(0, 64);
    // [ADMIN_PRODUCTS] Fetches the existing product record from SQLite by its ID.
    const existing = db.prepare('SELECT * FROM products WHERE id = ?').get(id);
    // [ADMIN_PRODUCTS] Returns HTTP 404 when no product matches the requested ID.
    if (!existing) throw new HttpError(404, 'Product not found.');

    // [ADMIN_PRODUCTS] Returns full details for a single product so the admin can inspect or populate the edit form.
    if (method === 'GET') {
      // [ADMIN_PRODUCTS] Serializes the existing product row and sends it back with HTTP 200.
      sendJson(req, res, 200, serializeProduct(existing));
      // [ADMIN_PRODUCTS] Signals to the main router that this read request has been handled.
      return true;
    }

    // [ADMIN_PRODUCTS] Updates an existing product's details, stock, visibility, and images while cleaning up replaced image files.
    if (method === 'PUT') {
      // [ADMIN_PRODUCTS] Parses the JSON payload containing the edited product fields.
      const body = await readJsonBody(req);
      // [ADMIN_PRODUCTS] Sanitizes and validates the updated product name, falling back to the current name.
      const name = cleanText(body.name ?? existing.name, 160, 'Product name', { required: true, minLen: 2 });
      // [ADMIN_PRODUCTS] Sanitizes and validates the updated product category, falling back to the current category.
      const category = cleanText(body.category ?? existing.category, 80, 'Category', { required: true });
      // [ADMIN_PRODUCTS] Converts a submitted price to a number or keeps the existing stored price.
      const price = body.price !== undefined ? Number(body.price) : existing.price;
      // [ADMIN_PRODUCTS] Converts a submitted stock count to a number or keeps the existing stored stock.
      const stock = body.stock !== undefined ? Number(body.stock) : existing.stock;

      // [ADMIN_PRODUCTS] Rejects the update with HTTP 400 if the price is out of the valid numeric range.
      if (!Number.isFinite(price) || price < 0 || price > 10_000_000) {
        // [ADMIN_PRODUCTS] Returns a validation error stating the allowed product price range.
        throw new HttpError(400, 'Product price must be between 0 and 10,000,000.');
      }
      // [ADMIN_PRODUCTS] Rejects the update with HTTP 400 if the stock quantity is not a valid whole number.
      if (!Number.isInteger(stock) || stock < 0 || stock > 1_000_000) {
        // [ADMIN_PRODUCTS] Returns a validation error requiring a non-negative integer stock quantity.
        throw new HttpError(400, 'Stock quantity must be a whole number (0 or greater).');
      }
      // [ADMIN_PRODUCTS] Rejects the update with HTTP 400 if an invalid visibility status was provided.
      if (body.visibilityStatus !== undefined && !ALLOWED_VISIBILITY_STATUSES.has(String(body.visibilityStatus))) {
        // [ADMIN_PRODUCTS] Returns a validation error listing the supported visibility status values.
        throw new HttpError(400, 'Visibility status must be Published, Hidden, or Out of Stock.');
      }

      // [ADMIN_PRODUCTS] Safely parses the product's currently stored specifications JSON.
      const existingSpecs = safeJsonParse(existing.specs_json || '{}', {});
      // [ADMIN_PRODUCTS] Sanitizes updated specifications if provided, or preserves the existing specifications.
      const specs = body.specs !== undefined ? cleanSpecs(body.specs) : existingSpecs;
      // [ADMIN_PRODUCTS] Sanitizes the brand name, falling back to the specs brand, existing brand, or NIHAYA.
      const brand = cleanText(body.brand ?? specs.brand ?? existing.brand, 80, 'Brand') || 'NIHAYA';
      // [ADMIN_PRODUCTS] Sanitizes an updated product description or keeps the existing description.
      const description = body.description !== undefined ? cleanText(body.description, 3000, 'Description') : existing.description;
      // [ADMIN_PRODUCTS] Sanitizes updated box contents text or keeps the existing value.
      const boxContents = body.boxContents !== undefined ? cleanText(body.boxContents, 500, 'Box contents') : existing.box_contents;
      // [ADMIN_PRODUCTS] Converts an updated featured flag to one or zero, or keeps the existing featured state.
      const featured = body.featured !== undefined ? (body.featured ? 1 : 0) : existing.featured;

      // [ADMIN_PRODUCTS] Determines the target visibility status from the request payload or the product's existing status.
      const requestedVis = body.visibilityStatus !== undefined ? body.visibilityStatus : existing.visibility_status;
      // [ADMIN_PRODUCTS] Automatically republishes an Out of Stock product when the admin restocks its quantity above zero.
      const effectiveVis =
        existing.stock <= 0 && stock > 0 && existing.visibility_status === 'Out of Stock' && requestedVis === 'Out of Stock'
          ? 'Published'
          : requestedVis;
      // [ADMIN_PRODUCTS] Reconciles the final visibility status and website toggle against the updated stock level.
      const { visibilityStatus, showOnWebsite } = normalizeVisibility(
        effectiveVis,
        body.showOnWebsite !== undefined ? body.showOnWebsite : Boolean(existing.show_on_website),
        stock
      );

      // [ADMIN_PRODUCTS] Saves a newly uploaded primary product image if provided, or keeps the existing image path.
      const image = body.image !== undefined ? persistUploadedFile(body.image, 'prod') : existing.image;
      // [ADMIN_PRODUCTS] Parses the product's previous gallery image list so removed images can be cleaned up.
      const prevGallery = safeJsonParse(existing.gallery_json || '[]', []);
      // [ADMIN_PRODUCTS] Saves any newly uploaded gallery images or preserves the existing gallery list.
      const nextGallery = body.gallery !== undefined ? persistGallery(body.gallery) : prevGallery;
      // [ADMIN_PRODUCTS] Sanitizes and stringifies updated color variants, or preserves the existing colors JSON.
      const colorsJson = body.colors !== undefined ? JSON.stringify(cleanColors(body.colors)) : existing.colors_json || '[]';

      // [ADMIN_PRODUCTS] Saves all updated product fields, serialized JSON attributes, and timestamp into SQLite.
      db.prepare(
        `UPDATE products
         SET name = ?, slug = ?, category = ?, brand = ?, description = ?, box_contents = ?,
             price = ?, stock = ?, featured = ?, show_on_website = ?, visibility_status = ?,
             image = ?, gallery_json = ?, colors_json = ?, specs_json = ?, updated_at = ?
         WHERE id = ?`
      ).run(
        name, slugify(name), category, brand, description, boxContents,
        price, stock, featured, showOnWebsite, visibilityStatus,
        image, JSON.stringify(nextGallery), colorsJson, JSON.stringify(specs), new Date().toISOString(), id
      );

      // [ADMIN_PRODUCTS] Deletes the previous primary image file from disk if it was replaced and is no longer referenced.
      if (existing.image && existing.image !== image) deleteUploadIfUnused(existing.image);
      // [ADMIN_PRODUCTS] Builds a lookup set of the new gallery image paths to detect removed files quickly.
      const nextGallerySet = new Set(nextGallery);
      // [ADMIN_PRODUCTS] Loops through every previous gallery image to find any files removed during this edit.
      for (const oldImg of prevGallery) {
        // [ADMIN_PRODUCTS] Deletes each removed gallery image from disk if no other record still uses it.
        if (oldImg && !nextGallerySet.has(oldImg)) deleteUploadIfUnused(oldImg);
      }

      // [ADMIN_PRODUCTS] Reloads the updated product from SQLite, serializes it, and returns it with HTTP 200.
      sendJson(req, res, 200, serializeProduct(db.prepare('SELECT * FROM products WHERE id = ?').get(id)));
      // [ADMIN_PRODUCTS] Signals to the main router that this product update has been handled.
      return true;
    }

    // [ADMIN_PRODUCTS] Permanently deletes a product from the catalog and cleans up any unused main or gallery image files.
    if (method === 'DELETE') {
      // [ADMIN_PRODUCTS] Parses the deleted product's gallery image paths before removing the database row.
      const oldGallery = safeJsonParse(existing.gallery_json || '[]', []);
      // [ADMIN_PRODUCTS] Deletes the product record from the SQLite products table.
      db.prepare('DELETE FROM products WHERE id = ?').run(id);
      // [ADMIN_PRODUCTS] Removes the product's primary image file from disk if nothing else references it.
      if (existing.image) deleteUploadIfUnused(existing.image);
      // [ADMIN_PRODUCTS] Iterates through each gallery image previously attached to the deleted product.
      for (const oldImg of oldGallery) {
        // [ADMIN_PRODUCTS] Deletes the gallery image file from disk if no other product references it.
        if (oldImg) deleteUploadIfUnused(oldImg);
      }
      // [ADMIN_PRODUCTS] Returns a JSON confirmation containing the deleted product ID.
      sendJson(req, res, 200, { deleted: true, id });
      // [ADMIN_PRODUCTS] Signals to the main router that this delete request has been handled.
      return true;
    }
  }

  // [SERVER_ROUTING] Returns false so the main server can pass unmatched requests to the next route handler.
  return false;
}

module.exports = { handleProductRoutes };
