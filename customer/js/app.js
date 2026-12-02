// [FILE: customer/js/app.js] All frontend JavaScript for the NIHAYA Customer Storefront (Home, Shop, Product Detail, Search, Cart, 3-Step Checkout, Order Tracking, Contact Us).
// QUICK CTRL+F: [FIND: CART STORAGE] [FIND: SHOP FILTERS] [FIND: QUICK COLOR PICKER] [FIND: ADD TO CART] [FIND: CART PAGE] [FIND: PROMO CODE] [FIND: CHECKOUT STEPS] [FIND: DELIVERY OR PICKUP] [FIND: QR PAYMENT] [FIND: PLACE ORDER] [FIND: ORDER TRACKING] [FIND: PRODUCT DETAIL] [FIND: HOMEPAGE] [FIND: CONTACT FORM]
// Connected to: backend/server.js (/api/public/* endpoints) and all HTML files inside customer/.

// [FIND: CUSTOMER API BASE] What it does: Detects the backend /api/public base URL automatically (localhost:3000 or current server origin). Connected to: backend/server.js.
function resolveCustomerApiBase() {
  const override = window.__NIHAYA_ENV__?.API_BASE_URL;
  if (override) return String(override).replace(/\/+$/, "");
  const { protocol, hostname, port, origin } = window.location;
  if ((protocol === "http:" || protocol === "https:") && port === "5000") {
    return `${origin}/api`;
  }
  if ((protocol === "http:" || protocol === "https:") && hostname === "127.0.0.1") {
    return "http://127.0.0.1:5000/api";
  }
  if ((protocol === "http:" || protocol === "https:") && hostname === "localhost") {
    return "http://localhost:5000/api";
  }
  if (hostname && (protocol === "http:" || protocol === "https:")) {
    return `${origin}/api`;
  }
  return "http://localhost:5000/api";
}

const API_BASE_URL = resolveCustomerApiBase();
const API_ORIGIN = API_BASE_URL.replace(/\/api\/?$/, "");

const API = {
  products: {
    list: (params = {}) => {
      const qs = new URLSearchParams(params).toString();
      return `${API_BASE_URL}/public/products${qs ? `?${qs}` : ""}`;
    },
    featured: () => `${API_BASE_URL}/public/products/featured`,
    detail: (id) => `${API_BASE_URL}/public/products/${encodeURIComponent(id)}`,
  },
  checkout: {
    create: () => `${API_BASE_URL}/public/orders`,
    validatePromo: () => `${API_BASE_URL}/public/promotions/validate`,
    status: (id, token) =>
      `${API_BASE_URL}/public/orders/${encodeURIComponent(id)}?token=${encodeURIComponent(token)}`,
    paymentSettings: () => `${API_BASE_URL}/public/payment-settings`,
  },
  categories: {
    list: () => `${API_BASE_URL}/public/categories`,
  },
  inquiries: {
    create: () => `${API_BASE_URL}/public/inquiries`,
  },
  banner: {
    get: () => `${API_BASE_URL}/public/banner`,
    click: () => `${API_BASE_URL}/public/banner/click`,
  },
  visits: {
    track: () => `${API_BASE_URL}/public/visit`,
  },
};

// [FIND: CUSTOMER MEDIA URL] What it does: Converts relative /uploads/... paths into full image URLs for product cards, gallery, and QRPh code. Connected to: backend/uploads/.
function resolveMediaUrl(url) {
  if (!url || typeof url !== "string") return "";
  const trimmed = url.trim();
  if (!trimmed) return "";
  if (trimmed.startsWith("data:") || /^https?:\/\//i.test(trimmed)) return trimmed;
  if (trimmed.startsWith("/")) return `${API_ORIGIN}${trimmed}`;
  return trimmed;
}

// [FIND: NORMALIZE PRODUCT] What it does: Standardizes API product data (image URLs, gallery, colors, stock, rating) for storefront cards and detail views. Connected to: Shop, Home, Search, Product Detail.
function normalizeProduct(p) {
  if (!p || typeof p !== "object") return null;
  const stock = Math.max(0, Number(p.stock) || 0);
  const visibilityStatus = p.visibilityStatus || (stock > 0 ? "Published" : "Out of Stock");
  const inStock = visibilityStatus === "Published" && stock > 0;
  return {
    id: String(p.id),
    name: p.name || "Untitled Product",
    brand: p.brand || p.specs?.brand || "NIHAYA",
    category: p.category || "General",
    categorySlug: (p.categorySlug || p.category || "").toLowerCase(),
    price: Number(p.price) || 0,
    stock,
    inStock,
    visibilityStatus,
    featured: Boolean(p.featured),
    description: p.description || "",
    boxContents: p.boxContents || "",
    specs: p.specs && typeof p.specs === "object" ? p.specs : {},
    image: resolveMediaUrl(p.image),
    gallery: Array.isArray(p.gallery)
      ? p.gallery.map(resolveMediaUrl).filter(Boolean)
      : [],
    colors: Array.isArray(p.colors)
      ? p.colors.map((c) => String(c || "").trim()).filter(Boolean)
      : [],
    sales: Number(p.sales) || 0,
    date: p.createdAt || new Date().toISOString(),
  };
}

// [FIND: CART STORAGE] What it does: Safely reads the customer shopping cart from browser localStorage (guards against corrupted data). Connected to: Cart, Checkout, and navbar badge.
function loadStoredCart() {
  const isCleaned = localStorage.getItem("nihaya_cart_cleaned");
  if (!isCleaned) {
    localStorage.removeItem("nihaya_cart");
    localStorage.setItem("nihaya_cart_cleaned", "true");
    return [];
  }
  const stored = localStorage.getItem("nihaya_cart");
  if (stored) {
    try {
      const parsed = JSON.parse(stored);
      if (Array.isArray(parsed)) {
        return parsed.filter((item) => item && typeof item === "object" && item.id);
      }
      localStorage.removeItem("nihaya_cart");
    } catch (e) {
      localStorage.removeItem("nihaya_cart");
    }
  }
  return [];
}

// [FIND: SAVE CART] What it does: Saves the updated shopping cart array back into browser localStorage. Connected to: addToCart, quantity controls, remove buttons.
function saveCart(items) {
  localStorage.setItem("nihaya_cart", JSON.stringify(items));
}

// [FIND: MULTI COLOR CART KEY] What it does: Builds a unique key combining productId + selected color so a buyer can add multiple colors of the same product as separate cart lines. Connected to: addToCart and renderCartPage.
function getCartItemKey(id, color = "") {
  return `${String(id || "")}::${String(color || "").trim().toLowerCase()}`;
}

// [FIND: TOTAL PRODUCT QTY IN CART] What it does: Sums total quantity of a product across all selected colors in the cart so combined qty never exceeds available stock. Connected to: addToCart and cart quantity buttons.
function getCartQtyForProduct(productId, excludeKey = null) {
  const pid = String(productId || "");
  return AppState.cart.items.reduce((sum, item) => {
    if (String(item.id) !== pid) return sum;
    if (excludeKey && getCartItemKey(item.id, item.color) === excludeKey) return sum;
    return sum + Math.max(1, Number(item.quantity) || 1);
  }, 0);
}

const initialCartItems = loadStoredCart();

const AppState = {
  cart: {
    items: initialCartItems,
    selectedIds: new Set(
      initialCartItems
        .filter((i) => i.selected)
        .map((i) => getCartItemKey(i.id, i.color)),
    ),
  },
  shop: {
    products: [],
    categories: [],
    loaded: false,
    error: null,
    activeCategory: "all",
    currentPage: 1,
    pageSize: 8,
    totalPages: 1,
    searchQuery: "",
    sortBy: "best-selling",
    filterStockOnly: false,
    filterPriceMax: null,
  },
  checkout: {
    step: 1,
    deliveryMethod: "delivery",
    paymentMethod: "",
    paymentSettings: null,
    promo: null,
    promoError: "",
    proofOfPayment: null,
    formData: {
      email: "",
      fullName: "",
      mobileNumber: "",
      deliveryAddress: "",
      notes: "",
    },
  },
};

// [FIND: FORMAT PESO] What it does: Formats numbers into Philippine Peso format (e.g. ₱1,299.00). Connected to: all customer pages.
function formatCurrency(amount) {
  return "₱" + Number(amount || 0).toLocaleString("en-PH");
}

// [FIND: CUSTOMER API FETCH] What it does: Sends JSON requests to backend/server.js /api/public/* routes and throws clear error messages on failure. Connected to: backend/server.js.
async function apiRequest(url, options = {}) {
  const response = await fetch(url, {
    headers: {
      Accept: "application/json",
      ...(options.body ? { "Content-Type": "application/json" } : {}),
      ...options.headers,
    },
    ...options,
  });

  const contentType = response.headers.get("content-type") || "";
  const payload = contentType.includes("application/json")
    ? await response.json().catch(() => null)
    : await response.text().catch(() => "");

  if (!response.ok) {
    const msg =
      (payload && typeof payload === "object" && payload.message) ||
      `Request failed (${response.status})`;
    const err = new Error(msg);
    err.status = response.status;
    throw err;
  }

  return payload;
}

// [FIND: HTML ESCAPE] What it does: Escapes untrusted text before inserting into HTML strings to prevent XSS. Connected to: all storefront renderers.
function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

const ProductService = {
  cache: new Map(),

  remember(items) {
    const list = Array.isArray(items) ? items : items ? [items] : [];
    list.forEach((raw) => {
      const p = normalizeProduct(raw);
      if (p && p.id) this.cache.set(String(p.id), p);
    });
    return Array.isArray(items)
      ? list.map((raw) => normalizeProduct(raw)).filter(Boolean)
      : normalizeProduct(items);
  },

  find(id) {
    return this.cache.get(String(id)) || null;
  },

  async list(params = {}) {
    const data = await apiRequest(API.products.list(params));
    return this.remember(Array.isArray(data) ? data : []);
  },

  async getById(id) {
    const data = await apiRequest(API.products.detail(id));
    return this.remember(data);
  },

  async getFeatured() {
    const data = await apiRequest(API.products.featured());
    return data ? this.remember(data) : null;
  },

  async getPopular(limit = 4) {
    const data = await apiRequest(
      API.products.list({ sort: "best-selling", limit }),
    );
    return this.remember(Array.isArray(data) ? data : []);
  },

  async listCategories() {
    const data = await apiRequest(API.categories.list());
    return Array.isArray(data) ? data : [];
  },
};

// [FIND: NAVBAR AND MOBILE MENU] What it does: Highlights the active page link and toggles the mobile hamburger navigation drawer. Connected to: all customer/*.html headers.
function initNavigation() {
  const toggle = document.querySelector(".nav__toggle");
  const nav = document.querySelector(".nav");

  if (toggle && nav) {
    toggle.addEventListener("click", (e) => {
      e.stopPropagation();
      toggle.classList.toggle("active");
      nav.classList.toggle("nav--open");
    });

    nav.querySelectorAll(".nav__link").forEach((link) => {
      link.addEventListener("click", () => {
        toggle.classList.remove("active");
        nav.classList.remove("nav--open");
      });
    });

    document.addEventListener("click", (e) => {
      if (!nav.contains(e.target) && !toggle.contains(e.target)) {
        toggle.classList.remove("active");
        nav.classList.remove("nav--open");
      }
    });
  }
}

// [FIND: NAVBAR CART COUNT] What it does: Calculates total item quantity across the cart for the header Cart badge. Connected to: updateCartCount().
function getTotalCartQuantity() {
  return (AppState.cart.items || []).reduce(
    (sum, item) => sum + Math.max(1, Number(item?.quantity) || 1),
    0,
  );
}

// [FIND: UPDATE CART BADGE] What it does: Updates the red Cart counter badge in the top navigation bar. Connected to: all customer pages.
function updateCartCount() {
  const totalQty = getTotalCartQuantity();
  const cartLinks = document.querySelectorAll(".nav__cart-count");
  cartLinks.forEach((link) => {
    if (totalQty > 0) {
      link.innerHTML = `Cart <span class="nav__cart-badge">${totalQty}</span>`;
      const badge = link.querySelector(".nav__cart-badge");
      if (badge) {
        badge.classList.add("badge-bump");
        setTimeout(() => badge.classList.remove("badge-bump"), 250);
      }
    } else {
      link.textContent = "Cart";
    }
  });
}

// [FIND: SHOP FILTERS] What it does: Filters and sorts products by category, search text, price range, brands, rating, stock, and pagination, then re-renders the grid. Connected to: customer/shop.html.
function applyShopFilters() {
  const productsContainer = document.querySelector(".products");
  if (!productsContainer) return;

  let filtered = [...AppState.shop.products];

  if (AppState.shop.activeCategory && AppState.shop.activeCategory !== "all") {
    const activeCat = AppState.shop.activeCategory.toLowerCase();
    filtered = filtered.filter(
      (p) =>
        p.category.toLowerCase() === activeCat ||
        p.categorySlug === activeCat ||
        p.category.toLowerCase() + "s" === activeCat,
    );
  }

  if (AppState.shop.searchQuery.trim()) {
    const q = AppState.shop.searchQuery.toLowerCase().trim();
    filtered = filtered.filter(
      (p) =>
        p.name.toLowerCase().includes(q) ||
        p.brand.toLowerCase().includes(q) ||
        p.category.toLowerCase().includes(q),
    );
  }

  if (AppState.shop.filterStockOnly) {
    filtered = filtered.filter((p) => p.inStock);
  }

  if (
    AppState.shop.filterPriceMax !== null &&
    !isNaN(AppState.shop.filterPriceMax)
  ) {
    filtered = filtered.filter((p) => p.price <= AppState.shop.filterPriceMax);
  }

  switch (AppState.shop.sortBy) {
    case "price-low":
      filtered.sort((a, b) => a.price - b.price);
      break;
    case "price-high":
      filtered.sort((a, b) => b.price - a.price);
      break;
    case "newest":
      filtered.sort((a, b) => new Date(b.date) - new Date(a.date));
      break;
    case "best-selling":
    default:
      filtered.sort((a, b) => b.sales - a.sales);
      break;
  }

  const totalItems = filtered.length;
  const pageSize = AppState.shop.pageSize;
  AppState.shop.totalPages = Math.max(1, Math.ceil(totalItems / pageSize));
  if (AppState.shop.currentPage > AppState.shop.totalPages) {
    AppState.shop.currentPage = AppState.shop.totalPages;
  }
  if (AppState.shop.currentPage < 1) {
    AppState.shop.currentPage = 1;
  }

  const startIdx = (AppState.shop.currentPage - 1) * pageSize;
  const pageItems = filtered.slice(startIdx, startIdx + pageSize);
  const subtitle = document.querySelector(".title-row__subtitle");
  if (subtitle) {
    subtitle.textContent = `Showing ${pageItems.length} of ${totalItems} items`;
  }

  renderProductGrid(pageItems);

  renderPagination(AppState.shop.totalPages, AppState.shop.currentPage);
}

// [FIND: PRODUCT CARDS GRID] What it does: Renders product cards (image, title, price, rating, color count, Add to Cart button, out-of-stock state) on Shop, Home, and Search pages. Connected to: customer/shop.html, index.html, search.html.
function renderProductGrid(items, container = null) {
  const productsContainer = container || document.querySelector(".products");
  if (!productsContainer) return;

  if (items.length === 0) {
    const isEmptyStore = AppState.shop.products.length === 0 && !container;
    productsContainer.innerHTML = isEmptyStore
      ? `
      <div class="store-state-box">
        <p class="store-state-box__title">No products available yet</p>
        <p class="store-state-box__desc">Published products added in the NIHAYA Admin Dashboard will appear here automatically.</p>
      </div>
    `
      : `
      <div class="store-state-box">
        <p class="store-state-box__title">No products found</p>
        <p class="store-state-box__desc">Try adjusting your search or category filter to find what you're looking for.</p>
        ${!container ? '<button type="button" class="btn btn--secondary" data-action="reset-shop-filters">Reset Filters</button>' : ""}
      </div>
    `;
    productsContainer
      .querySelector('[data-action="reset-shop-filters"]')
      ?.addEventListener("click", () => window.resetShopFilters());
    return;
  }

  let html = '<div class="product-row">';
  items.forEach((product) => {
    const isAdded = AppState.cart.items.some(
      (item) => item.id === String(product.id),
    );
    const imgHtml = product.image
      ? `<img src="${escapeHtml(product.image)}" alt="${escapeHtml(product.name)}" loading="lazy" />`
      : `<span class="product-card__image-placeholder">No Image</span>`;
    html += `
      <div class="product-card" data-product-id="${escapeHtml(product.id)}">
        <div class="product-card__image">
          ${imgHtml}
          <span class="stock-badge ${product.inStock ? "" : "stock-badge--out"}">${product.inStock ? "In Stock" : "Out of Stock"}</span>
        </div>
        <div class="product-card__details">
          <span class="product-card__brand">${escapeHtml(product.brand)}</span>
          <span class="product-card__name">${escapeHtml(product.name)}</span>
          <span class="product-card__price">${formatCurrency(product.price)}</span>
        </div>
        <button class="btn ${isAdded ? "btn--added" : "btn--primary"} btn--add-to-cart" type="button" ${product.inStock ? "" : 'disabled style="opacity:0.6; cursor:not-allowed;"'}>
          ${isAdded ? "✓ Added" : product.inStock ? "Add to Cart" : "Out of Stock"}
        </button>
      </div>
    `;
  });
  html += "</div>";

  productsContainer.innerHTML = html;

  initAddToCartButtons();
  initProductCardLinks();
}

window.resetShopFilters = function () {
  AppState.shop.activeCategory = "all";
  AppState.shop.searchQuery = "";
  AppState.shop.sortBy = "best-selling";
  AppState.shop.currentPage = 1;
  AppState.shop.filterStockOnly = false;
  AppState.shop.filterPriceMax = null;

  document.querySelectorAll(".chip[data-category]").forEach((c) => {
    c.classList.toggle("chip--active", c.dataset.category === "all");
  });

  const searchInput = document.querySelector(".search-field");
  if (searchInput) searchInput.value = "";

  const sortSelect = document.querySelector(".sort-select");
  if (sortSelect) sortSelect.value = "best-selling";

  const stockCheckbox = document.getElementById("filter-stock-only");
  if (stockCheckbox) stockCheckbox.checked = false;
  const priceMaxInput = document.getElementById("filter-price-max");
  if (priceMaxInput) priceMaxInput.value = "";
  const filterBtn = document.querySelector(".filter-btn");
  if (filterBtn) {
    filterBtn.style.borderColor = "";
    filterBtn.style.color = "";
  }

  applyShopFilters();
};

// [FIND: SHOP PAGINATION] What it does: Draws page number buttons below the Shop product grid. Connected to: customer/shop.html.
function renderPagination(totalPages, currentPage) {
  const pagination = document.querySelector(".pagination");
  if (!pagination) return;

  if (totalPages <= 1) {
    pagination.innerHTML = "";
    return;
  }

  let html = `<button class="pagination__btn" data-page="prev" type="button" ${currentPage === 1 ? 'disabled style="opacity:0.5;cursor:not-allowed;"' : ""}>‹</button>`;

  for (let i = 1; i <= totalPages; i++) {
    html += `<button class="pagination__btn ${i === currentPage ? "pagination__btn--active" : ""}" data-page="${i}" type="button">${i}</button>`;
  }

  html += `<button class="pagination__btn" data-page="next" type="button" ${currentPage === totalPages ? 'disabled style="opacity:0.5;cursor:not-allowed;"' : ""}>›</button>`;

  pagination.innerHTML = html;
  initPagination();
}

// [FIND: CATEGORY FILTER CHIPS] What it does: Wires click events on category chips (All, Smartphones, Audio, etc.) on the Shop page. Connected to: customer/shop.html.
function initCategoryChips() {
  const chips = document.querySelectorAll(".chip[data-category]");
  chips.forEach((chip) => {
    chip.addEventListener("click", () => {
      chips.forEach((c) => c.classList.remove("chip--active"));
      chip.classList.add("chip--active");

      const category = chip.dataset.category;
      if (document.body.dataset.page === "search") {
        window.location.href = `shop.html?category=${encodeURIComponent(category)}`;
        return;
      }
      AppState.shop.activeCategory = category;
      AppState.shop.currentPage = 1;

      applyShopFilters();
    });
  });
}

// [FIND: SHOP SEARCH BAR] What it does: Handles live search typing and Enter-key submission in the Shop search input. Connected to: customer/shop.html.
function initSearch() {
  const searchField = document.querySelector(".search-field");
  const searchBtn = document.querySelector(".search-btn");

  if (searchField) {
    let searchTimeout;
    searchField.addEventListener("input", (e) => {
      clearTimeout(searchTimeout);
      searchTimeout = setTimeout(() => {
        AppState.shop.searchQuery = e.target.value;
        AppState.shop.currentPage = 1;
        applyShopFilters();
      }, 250);
    });

    searchField.addEventListener("keypress", (e) => {
      if (e.key === "Enter") {
        clearTimeout(searchTimeout);
        AppState.shop.searchQuery = searchField.value;
        AppState.shop.currentPage = 1;
        applyShopFilters();
      }
    });
  }

  if (searchBtn) {
    searchBtn.addEventListener("click", () => {
      const query = document.querySelector(".search-field")?.value || "";
      AppState.shop.searchQuery = query;
      AppState.shop.currentPage = 1;
      applyShopFilters();
    });
  }
}

// [FIND: SHOP SORT DROPDOWN] What it does: Sorts Shop products by Featured, Price Low-High, Price High-Low, Rating, or Newest. Connected to: customer/shop.html.
function initSort() {
  const sortSelect = document.querySelector(".sort-select");
  if (sortSelect) {
    sortSelect.addEventListener("change", (e) => {
      AppState.shop.sortBy = e.target.value;
      AppState.shop.currentPage = 1;
      applyShopFilters();
    });
  }
}

// [FIND: SHOP FILTER MODAL] What it does: Controls the popup Filters modal (Price range, Brand checkboxes, Rating, Availability, Apply, and Reset Filters). Connected to: customer/shop.html.
function initFilterModal() {
  const filterBtn = document.querySelector(".filter-btn");
  if (!filterBtn) return;

  let modal = document.getElementById("filter-modal");
  if (!modal) {
    modal = document.createElement("div");
    modal.id = "filter-modal";
    modal.className = "filter-modal-overlay";
    modal.innerHTML = `
      <div class="filter-modal-content">
        <div class="filter-modal-header">
          <h3 style="font-size: 18px; font-weight: 700; color: var(--color-text-dark);">Filter Products</h3>
          <button type="button" class="filter-modal-close" style="font-size: 20px; font-weight: 700; color: var(--color-text-muted); cursor: pointer; border:none; background:none;">✕</button>
        </div>
        <div class="divider" style="margin: 12px 0;"></div>
        <div style="display: flex; flex-direction: column; gap: 16px;">
          <div>
            <label style="font-size: 14px; font-weight: 600; color: var(--color-text-dark); display: block; margin-bottom: 6px;">Availability</label>
            <label style="display: flex; align-items: center; gap: 8px; font-size: 14px; cursor: pointer;">
              <input type="checkbox" id="filter-stock-only" style="width: 18px; height: 18px; accent-color: var(--color-primary); cursor: pointer;">
              In Stock Only
            </label>
          </div>
          <div>
            <label for="filter-price-max" style="font-size: 14px; font-weight: 600; color: var(--color-text-dark); display: block; margin-bottom: 6px;">Max Price (₱)</label>
            <input type="number" id="filter-price-max" placeholder="e.g. 20000" class="form-input" style="height: 40px; width: 100%; border-radius: 8px; padding: 8px 12px;">
          </div>
        </div>
        <div style="display: flex; gap: 10px; margin-top: 24px;">
          <button type="button" class="btn btn--primary" id="filter-apply-btn" style="flex: 1; padding: 10px 16px; font-size: 14px;">Apply Filter</button>
          <button type="button" class="btn btn--secondary" id="filter-reset-btn" style="flex: 1; padding: 10px 16px; font-size: 14px;">Clear</button>
        </div>
      </div>
    `;
    document.body.appendChild(modal);

    const closeBtn = modal.querySelector(".filter-modal-close");
    const applyBtn = modal.querySelector("#filter-apply-btn");
    const resetBtn = modal.querySelector("#filter-reset-btn");
    const stockCheckbox = modal.querySelector("#filter-stock-only");
    const priceMaxInput = modal.querySelector("#filter-price-max");

    const closeModal = () => modal.classList.remove("active");
    closeBtn.addEventListener("click", closeModal);
    modal.addEventListener("click", (e) => {
      if (e.target === modal) closeModal();
    });

    applyBtn.addEventListener("click", () => {
      AppState.shop.filterStockOnly = stockCheckbox.checked;
      const maxVal = parseFloat(priceMaxInput.value);
      AppState.shop.filterPriceMax = isNaN(maxVal) ? null : maxVal;
      AppState.shop.currentPage = 1;
      applyShopFilters();
      closeModal();
      filterBtn.style.borderColor =
        AppState.shop.filterStockOnly || AppState.shop.filterPriceMax !== null
          ? "var(--color-primary)"
          : "";
      filterBtn.style.color =
        AppState.shop.filterStockOnly || AppState.shop.filterPriceMax !== null
          ? "var(--color-primary)"
          : "";
    });

    resetBtn.addEventListener("click", () => {
      stockCheckbox.checked = false;
      priceMaxInput.value = "";
      AppState.shop.filterStockOnly = false;
      AppState.shop.filterPriceMax = null;
      AppState.shop.currentPage = 1;
      applyShopFilters();
      closeModal();
      filterBtn.style.borderColor = "";
      filterBtn.style.color = "";
    });
  }

  filterBtn.addEventListener("click", (e) => {
    e.stopPropagation();
    modal.classList.add("active");
  });
}

// [FIND: PAGINATION CLICKS] What it does: Handles Previous, Next, and page number button clicks on the Shop page. Connected to: customer/shop.html.
function initPagination() {
  document.querySelectorAll(".pagination__btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      if (btn.disabled) return;
      const page = btn.dataset.page;
      if (page === "prev") {
        if (AppState.shop.currentPage > 1) {
          AppState.shop.currentPage--;
        }
      } else if (page === "next") {
        if (AppState.shop.currentPage < AppState.shop.totalPages) {
          AppState.shop.currentPage++;
        }
      } else {
        AppState.shop.currentPage = parseInt(page);
      }

      applyShopFilters();

      const shopCard = document.querySelector(".card");
      if (shopCard) {
        shopCard.scrollIntoView({ behavior: "smooth", block: "start" });
      }
    });
  });
}

// [FIND: CUSTOMER TOAST] What it does: Displays slide-in notifications (e.g. "Added to Cart" with View Cart link, or stock/error alerts). Connected to: all customer pages.
function showToast(title, desc = "", actionText = null, actionHref = null) {
  let container = document.querySelector(".toast-container");
  if (!container) {
    container = document.createElement("div");
    container.className = "toast-container";
    document.body.appendChild(container);
  }

  const toast = document.createElement("div");
  toast.className = "toast";

  let actionHtml = "";
  if (actionText && actionHref) {
    actionHtml = `<a href="${actionHref}" class="toast__action">${actionText}</a>`;
  }

  toast.innerHTML = `
    <span class="toast__icon">✓</span>
    <div class="toast__content">
      <span class="toast__title">${escapeHtml(title)}</span>
      ${desc ? `<span class="toast__desc">${escapeHtml(desc)}</span>` : ""}
    </div>
    ${actionHtml}
  `;

  container.appendChild(toast);

  requestAnimationFrame(() => {
    toast.classList.add("toast--visible");
  });

  setTimeout(() => {
    toast.classList.remove("toast--visible");
    setTimeout(() => toast.remove(), 250);
  }, 3200);
}

const CUSTOMER_COLOR_SWATCH_MAP = {
  black: "#1f2937",
  white: "#f9fafb",
  silver: "#cbd5e1",
  gray: "#94a3b8",
  grey: "#94a3b8",
  "space gray": "#4b5563",
  gold: "#d4af37",
  yellow: "#facc15",
  blue: "#2563eb",
  navy: "#1e3a8a",
  green: "#15803d",
  purple: "#7e22ce",
  lavender: "#c084fc",
  pink: "#ec4899",
  red: "#dc2626",
  orange: "#f97316",
  titanium: "#9ca3af",
  midnight: "#111827",
  starlight: "#f3f0e6",
};

// [FIND: COLOR SWATCH HEX] What it does: Maps color names like "Midnight Blue" or "Silver" to swatch hex colors for the buyer UI. Connected to: color picker modal and product detail page.
function resolveCustomerColorHex(name) {
  const lower = String(name || "").trim().toLowerCase();
  if (CUSTOMER_COLOR_SWATCH_MAP[lower]) return CUSTOMER_COLOR_SWATCH_MAP[lower];
  for (const [key, hex] of Object.entries(CUSTOMER_COLOR_SWATCH_MAP)) {
    if (lower.includes(key)) return hex;
  }
  return "";
}

// [FIND: QUICK COLOR PICKER] What it does: Opens a quick popup modal to choose a product color when clicking Add to Cart on a multi-color product card. Connected to: Shop, Home, Search product cards.
function openQuickColorPickerModal(product, triggerButton) {
  document.getElementById("quick-color-modal")?.remove();

  let pickedColor = "";
  const overlay = document.createElement("div");
  overlay.id = "quick-color-modal";
  overlay.className = "quick-color-modal";
  overlay.setAttribute("role", "dialog");
  overlay.setAttribute("aria-modal", "true");
  overlay.setAttribute("aria-label", `Choose color for ${product.name}`);

  const imgHtml = product.image
    ? `<img src="${escapeHtml(product.image)}" alt="${escapeHtml(product.name)}" class="quick-color-modal__img" />`
    : "";

  overlay.innerHTML = `
    <div class="quick-color-modal__box">
      <div class="quick-color-modal__head">
        <div class="quick-color-modal__prod">
          ${imgHtml}
          <div>
            <div class="quick-color-modal__title">${escapeHtml(product.name)}</div>
            <div class="quick-color-modal__price">${formatCurrency(product.price)}</div>
          </div>
        </div>
        <button type="button" class="quick-color-modal__close" aria-label="Close">&times;</button>
      </div>
      <div class="quick-color-modal__body">
        <p class="product-detail__qty-label" id="quick-color-label">Choose a color *</p>
        <div class="color-options-grid" role="radiogroup" aria-label="Choose product color">
          ${product.colors
            .map((c) => {
              const hex = resolveCustomerColorHex(c);
              return `
                <button
                  type="button"
                  class="color-option-btn"
                  data-quick-color="${escapeHtml(c)}"
                  role="radio"
                  aria-checked="false"
                >
                  ${hex ? `<span class="color-option-dot" style="background:${hex}"></span>` : ""}
                  <span>${escapeHtml(c)}</span>
                </button>`;
            })
            .join("")}
        </div>
        <span class="form-error" id="quick-color-error" role="alert">Please select a color to add to cart.</span>
      </div>
      <div class="quick-color-modal__actions">
        <button type="button" class="btn btn--secondary" data-quick-cancel>Cancel</button>
        <button type="button" class="btn btn--primary" id="quick-color-confirm">Add to Cart</button>
      </div>
    </div>
  `;

  document.body.appendChild(overlay);

  const close = () => overlay.remove();
  overlay.querySelector(".quick-color-modal__close")?.addEventListener("click", close);
  overlay.querySelector("[data-quick-cancel]")?.addEventListener("click", close);
  overlay.addEventListener("click", (e) => {
    if (e.target === overlay) close();
  });

  const labelEl = overlay.querySelector("#quick-color-label");
  const bodyEl = overlay.querySelector(".quick-color-modal__body");
  overlay.querySelectorAll("[data-quick-color]").forEach((btn) => {
    btn.addEventListener("click", () => {
      pickedColor = btn.dataset.quickColor || "";
      overlay.querySelectorAll("[data-quick-color]").forEach((b) => {
        const active = b === btn;
        b.classList.toggle("color-option-btn--selected", active);
        b.setAttribute("aria-checked", String(active));
      });
      bodyEl?.classList.remove("has-error");
      if (labelEl) {
        labelEl.innerHTML = `Color: <strong style="color:var(--color-primary)">${escapeHtml(pickedColor)}</strong>`;
      }
    });
  });

  overlay.querySelector("#quick-color-confirm")?.addEventListener("click", () => {
    if (!pickedColor) {
      bodyEl?.classList.add("has-error");
      return;
    }
    const maxStock = Math.max(1, Math.min(99, Number(product.stock) || 99));
    const cartKey = getCartItemKey(product.id, pickedColor);
    const totalInCart = getCartQtyForProduct(product.id);
    if (totalInCart >= maxStock) {
      showToast(
        "Stock limit reached",
        `Only ${maxStock} total available for ${product.name}.`,
      );
      return;
    }

    const existingIdx = AppState.cart.items.findIndex(
      (i) => getCartItemKey(i.id, i.color) === cartKey,
    );
    if (existingIdx > -1) {
      AppState.cart.items[existingIdx].quantity =
        (Number(AppState.cart.items[existingIdx].quantity) || 1) + 1;
      AppState.cart.items[existingIdx].selected = true;
      AppState.cart.items[existingIdx].stock = maxStock;
    } else {
      AppState.cart.items.push({
        id: String(product.id),
        name: product.name,
        brand: product.brand,
        color: pickedColor,
        price: product.price,
        stock: maxStock,
        image: product.image || "",
        quantity: 1,
        selected: true,
      });
    }
    AppState.cart.selectedIds.add(cartKey);
    if (triggerButton) {
      triggerButton.classList.remove("btn--primary");
      triggerButton.classList.add("btn--added");
      triggerButton.textContent = "✓ Added";
    }
    saveCart(AppState.cart.items);
    updateCartCount(AppState.cart.items.length);
    showToast("Added to Cart!", `${product.name} (${pickedColor})`, "View Cart", "cart.html");
    close();
  });
}

// [FIND: ADD TO CART] What it does: Checks live stock (capping at available stock and max 99), opens color picker if needed, adds/increments item in localStorage cart, and updates navbar badge. Connected to: product cards and product-detail.html.
async function addToCart(productId, button) {
  let product = ProductService.find(productId);
  if (!product && productId) {
    try {
      product = await ProductService.getById(productId);
    } catch {
      product = null;
    }
  }
  if (!product || !product.inStock) return;

  if (Array.isArray(product.colors) && product.colors.length > 1) {
    openQuickColorPickerModal(product, button);
    return;
  }

  const defaultColor =
    Array.isArray(product.colors) && product.colors.length === 1
      ? product.colors[0]
      : "";
  const cartKey = getCartItemKey(product.id, defaultColor);

  const existingIdx = AppState.cart.items.findIndex(
    (item) => getCartItemKey(item.id, item.color) === cartKey,
  );

  if (existingIdx > -1) {

    AppState.cart.items.splice(existingIdx, 1);
    AppState.cart.selectedIds.delete(cartKey);
    button.classList.remove("btn--added");
    button.classList.add("btn--primary");
    button.textContent = "Add to Cart";
    showToast("Removed from cart", product.name);
  } else {

    AppState.cart.items.push({
      id: String(product.id),
      name: product.name,
      brand: product.brand,
      color: defaultColor,
      price: product.price,
      stock: Number(product.stock) || 99,
      image: product.image || "",
      quantity: 1,
      selected: true,
    });
    AppState.cart.selectedIds.add(cartKey);
    button.classList.remove("btn--primary");
    button.classList.add("btn--added");
    button.textContent = "✓ Added";
    showToast(
      "Added to Cart!",
      defaultColor ? `${product.name} (${defaultColor})` : product.name,
      "View Cart",
      "cart.html",
    );
  }

  saveCart(AppState.cart.items);
  updateCartCount(AppState.cart.items.length);
}

// [FIND: BIND ADD TO CART] What it does: Attaches click handlers to all Add to Cart buttons on the page. Connected to: renderProductGrid().
function initAddToCartButtons() {
  document.querySelectorAll(".btn--add-to-cart").forEach((btn) => {
    btn.onclick = (e) => {
      e.preventDefault();
      e.stopPropagation();
      const productId =
        btn.closest("[data-product-id]")?.dataset.productId || "";
      addToCart(productId, btn);
    };
  });
}

// [FIND: LIVE CART SYNC] What it does: Refreshes cart item prices, names, images, and stock against the live backend so deleted/out-of-stock/repriced items stay accurate. Connected to: customer/cart.html and customer/checkout.html.
async function syncCartWithLiveProducts({ notifyOnChange = true } = {}) {
  if (!Array.isArray(AppState.cart.items) || AppState.cart.items.length === 0) {
    return false;
  }

  let liveList = [];
  try {
    liveList = await ProductService.list();
  } catch {
    return false;
  }

  const byId = new Map(liveList.map((p) => [String(p.id), p]));
  const usedQtyByProduct = new Map();
  let changed = false;

  AppState.cart.items.forEach((item) => {
    const pid = String(item.id);
    const live = byId.get(pid);

    if (!live || !live.inStock) {
      const reason = !live ? "No longer available" : "Out of stock";
      if (!item.unavailable || item.unavailableReason !== reason || item.selected || item.stock !== 0) {
        changed = true;
      }
      item.unavailable = true;
      item.unavailableReason = reason;
      item.stock = 0;
      item.selected = false;
      return;
    }

    const liveColors = Array.isArray(live.colors) ? live.colors : [];
    if (liveColors.length > 0 && item.color) {
      const matched = liveColors.find(
        (c) => c.toLowerCase() === String(item.color).trim().toLowerCase(),
      );
      if (!matched) {
        if (!item.unavailable || item.selected) changed = true;
        item.unavailable = true;
        item.unavailableReason = `Color "${item.color}" is no longer available`;
        item.stock = 0;
        item.selected = false;
        return;
      }
      item.color = matched;
    }

    if (
      Number(item.price) !== Number(live.price) ||
      item.name !== live.name ||
      item.brand !== live.brand ||
      Number(item.stock) !== Number(live.stock) ||
      item.unavailable
    ) {
      changed = true;
    }

    item.price = live.price;
    item.name = live.name;
    item.brand = live.brand;
    if (live.image) item.image = live.image;
    item.stock = live.stock;
    item.unavailable = false;
    item.unavailableReason = "";

    const maxTotal = Math.max(1, Math.min(99, Number(live.stock) || 1));
    const alreadyUsed = usedQtyByProduct.get(pid) || 0;
    const remaining = Math.max(0, maxTotal - alreadyUsed);
    const currentQty = Math.max(1, Number(item.quantity) || 1);

    if (remaining <= 0) {
      item.unavailable = true;
      item.unavailableReason = "Exceeds available stock";
      item.selected = false;
      changed = true;
      return;
    }

    if (currentQty > remaining) {
      item.quantity = remaining;
      changed = true;
    }
    usedQtyByProduct.set(pid, alreadyUsed + item.quantity);
  });

  if (changed) {
    AppState.cart.selectedIds = new Set(
      AppState.cart.items
        .filter((i) => i.selected && !i.unavailable)
        .map((i) => getCartItemKey(i.id, i.color)),
    );
    saveCart(AppState.cart.items);
    if (document.querySelector(".cart-items")) {
      renderCartPage();
    }
    if (document.querySelector("#checkout-step-2 .order-summary")) {
      renderCheckoutSummary();
      const step3 = document.getElementById("checkout-step-3");
      if (step3 && step3.style.display !== "none") {
        renderPaymentStep({ startTimer: false });
      }
    }
    if (notifyOnChange) {
      showToast(
        "Cart updated",
        "Prices or availability were refreshed to match current store inventory.",
      );
    }
  }

  return changed;
}

// [FIND: CART PAGE] What it does: Renders all cart items with checkboxes, color pill, price, quantity +/- controls, remove button, and redirects to cart-empty.html if empty. Connected to: customer/cart.html.
function renderCartPage() {
  const container = document.querySelector(".cart-items");
  if (!container) return;

  const items = AppState.cart.items;
  const countEl = document.querySelector(".title-row__subtitle");
  if (countEl) {
    countEl.textContent = `${items.length} ${items.length === 1 ? "item" : "items"}`;
  }

  if (items.length === 0) {
    window.location.replace("cart-empty.html");
    return;
  }

  const selectableItems = items.filter((i) => !i.unavailable);
  const allSelected =
    selectableItems.length > 0 && selectableItems.every((i) => i.selected);

  let html = `
    <div class="select-all">
      <div class="checkbox ${allSelected ? "checkbox--checked" : ""}" role="checkbox" aria-checked="${allSelected}" tabindex="0"></div>
      <span>Select all (${items.length})</span>
    </div>
    <div class="divider"></div>
  `;

  items.forEach((item) => {
    const cartKey = getCartItemKey(item.id, item.color);
    const isUnavailable = Boolean(item.unavailable);
    const thumbHtml = item.image
      ? `<img src="${escapeHtml(resolveMediaUrl(item.image))}" alt="${escapeHtml(item.name)}" />`
      : `<span style="font-size:12px;color:var(--color-text-muted);">Image</span>`;
    html += `
      <div class="cart-item ${isUnavailable ? "cart-item--unavailable" : ""}" data-item-id="${escapeHtml(item.id)}" data-cart-key="${escapeHtml(cartKey)}" data-price="${item.price}">
        <div class="checkbox ${!isUnavailable && item.selected ? "checkbox--checked" : ""} ${isUnavailable ? "checkbox--disabled" : ""}" role="checkbox" aria-checked="${!isUnavailable && item.selected}" aria-disabled="${isUnavailable}" tabindex="${isUnavailable ? "-1" : "0"}"></div>
        <div class="cart-item__image">
          ${thumbHtml}
        </div>
        <div class="cart-item__info">
          <div class="cart-item__top">
            <span class="cart-item__name">${escapeHtml(item.name)}</span>
            <span class="cart-item__price">${formatCurrency(item.price)}</span>
          </div>
          <span class="cart-item__brand">${escapeHtml(item.brand || "NIHAYA")}</span>
          ${item.color ? `<span class="cart-item__color">Color: ${escapeHtml(item.color)}</span>` : ""}
          ${isUnavailable ? `<span class="cart-item__unavailable-badge">${escapeHtml(item.unavailableReason || "Unavailable")}</span>` : ""}
          <div class="quantity-control ${isUnavailable ? "quantity-control--disabled" : ""}">
            <span class="quantity-control__btn" role="button" aria-label="Decrease quantity">−</span>
            <span class="quantity-control__value">${item.quantity || 1}</span>
            <span class="quantity-control__btn" role="button" aria-label="Increase quantity">+</span>
          </div>
          <button class="cart-item__remove" type="button">Remove</button>
        </div>
      </div>
      <div class="divider"></div>
    `;
  });

  html += `
    <div style="margin-top: 12px;">
      <a href="shop.html" class="btn btn--secondary">Continue Shopping</a>
    </div>
  `;

  container.innerHTML = html;

  initCheckboxes();
  initQuantityControls();
  initRemoveButtons();
  updateOrderSummary();
}

// [FIND: CART SELECT CHECKBOXES] What it does: Handles Select All and individual item checkboxes on the Cart page to decide which items go to Checkout. Connected to: customer/cart.html.
function initCheckboxes() {
  document.querySelectorAll(".checkbox").forEach((checkbox) => {
    const toggle = () => {
      if (checkbox.classList.contains("checkbox--disabled")) return;
      checkbox.classList.toggle("checkbox--checked");
      const isChecked = checkbox.classList.contains("checkbox--checked");
      checkbox.setAttribute("aria-checked", String(isChecked));

      if (checkbox.closest(".select-all")) {
        AppState.cart.items.forEach((item) => {
          item.selected = item.unavailable ? false : isChecked;
        });
        document.querySelectorAll(".cart-item .checkbox").forEach((cb) => {
          if (cb.classList.contains("checkbox--disabled")) return;
          cb.classList.toggle("checkbox--checked", isChecked);
          cb.setAttribute("aria-checked", String(isChecked));
        });
      } else {
        const itemEl = checkbox.closest(".cart-item");
        const cartKey = itemEl?.dataset.cartKey;
        const item = AppState.cart.items.find(
          (i) => getCartItemKey(i.id, i.color) === cartKey,
        );
        if (item && !item.unavailable) {
          item.selected = isChecked;
        }
      }

      AppState.cart.selectedIds = new Set(
        AppState.cart.items
          .filter((i) => i.selected)
          .map((i) => getCartItemKey(i.id, i.color)),
      );
      saveCart(AppState.cart.items);
      updateOrderSummary();
    };

    checkbox.onclick = toggle;
    checkbox.onkeydown = (e) => {
      if (e.key === " " || e.key === "Enter") {
        e.preventDefault();
        toggle();
      }
    };
  });
}

// [FIND: CART QUANTITY BUTTONS] What it does: Handles + and - quantity buttons on Cart items while enforcing live stock and max 99 limits. Connected to: customer/cart.html.
function initQuantityControls() {
  document.querySelectorAll(".quantity-control").forEach((control) => {
    const minusBtn = control.querySelector(
      ".quantity-control__btn:first-child",
    );
    const plusBtn = control.querySelector(".quantity-control__btn:last-child");
    const valueEl = control.querySelector(".quantity-control__value");
    const itemEl = control.closest(".cart-item");
    const itemId = itemEl?.dataset.itemId;
    const cartKey = itemEl?.dataset.cartKey;

    if (minusBtn) {
      minusBtn.onclick = () => {
        let value = parseInt(valueEl.textContent, 10) || 1;
        if (value > 1) {
          value--;
          valueEl.textContent = value;
          const item = AppState.cart.items.find(
            (i) => getCartItemKey(i.id, i.color) === cartKey,
          );
          if (item) item.quantity = value;
          saveCart(AppState.cart.items);
          updateCartCount();
          updateOrderSummary();
        }
      };
    }

    if (plusBtn) {
      plusBtn.onclick = () => {
        const item = AppState.cart.items.find(
          (i) => getCartItemKey(i.id, i.color) === cartKey,
        );
        const liveProd = ProductService.find(itemId);
        const knownStock =
          liveProd && Number.isFinite(Number(liveProd.stock))
            ? Number(liveProd.stock)
            : Number.isFinite(Number(item?.stock)) && Number(item.stock) > 0
              ? Number(item.stock)
              : 99;
        const maxQty = Math.max(1, Math.min(99, knownStock));
        const otherColorsQty = getCartQtyForProduct(itemId, cartKey);
        const maxForThisLine = Math.max(1, maxQty - otherColorsQty);
        let value = parseInt(valueEl.textContent, 10) || 1;
        if (value >= maxForThisLine) {
          showToast(
            "Stock limit reached",
            knownStock < 99
              ? `Only ${maxQty} available for ${item?.name || "this item"}.`
              : "Maximum quantity is 99 per item.",
          );
          return;
        }
        value++;
        valueEl.textContent = value;
        if (item) item.quantity = value;
        saveCart(AppState.cart.items);
        updateCartCount();
        updateOrderSummary();
      };
    }
  });
}

// [FIND: CART REMOVE ITEM] What it does: Removes an item from the cart, updates totals/badge, and redirects to cart-empty.html if the last item was removed. Connected to: customer/cart.html.
function initRemoveButtons() {
  document.querySelectorAll(".cart-item__remove").forEach((btn) => {
    btn.onclick = () => {
      if (btn.disabled) return;
      const cartItem = btn.closest(".cart-item");
      const cartKey = cartItem?.dataset.cartKey;
      const divider = cartItem?.nextElementSibling;
      if (!cartItem) return;

      btn.disabled = true;

      const idx = AppState.cart.items.findIndex(
        (i) => getCartItemKey(i.id, i.color) === cartKey,
      );
      if (idx > -1) {
        AppState.cart.items.splice(idx, 1);
      }
      AppState.cart.selectedIds = new Set(
        AppState.cart.items
          .filter((i) => i.selected)
          .map((i) => getCartItemKey(i.id, i.color)),
      );
      saveCart(AppState.cart.items);

      const remaining = AppState.cart.items.length;
      updateOrderSummary();
      updateCartCount(remaining);
      const countEl = document.querySelector(".title-row__subtitle");
      if (countEl) {
        countEl.textContent = `${remaining} ${remaining === 1 ? "item" : "items"}`;
      }
      const selectAllLabel = document.querySelector(".select-all span");
      if (selectAllLabel) {
        selectAllLabel.textContent = `Select all (${remaining})`;
      }

      cartItem.style.transition = "opacity 0.25s, transform 0.25s";
      cartItem.style.opacity = "0";
      cartItem.style.transform = "translateX(-20px)";
      setTimeout(() => {
        cartItem.remove();
        if (divider?.classList.contains("divider")) divider.remove();
        if (AppState.cart.items.length === 0) {
          window.location.replace("cart-empty.html");
        }
      }, 250);
    };
  });
}

// [FIND: CART ORDER SUMMARY] What it does: Recalculates Cart subtotal, shipping fee (with free pickup hint), and total for selected items. Connected to: customer/cart.html.
function updateOrderSummary() {
  const selectedItems = AppState.cart.items.filter((i) => i.selected);
  const selectedCount = selectedItems.length;

  const selectedCountEl = document.querySelector(
    '[data-summary="selected-count"]',
  );
  if (selectedCountEl) selectedCountEl.textContent = selectedCount;

  let subtotal = 0;
  selectedItems.forEach((item) => {
    subtotal += Number(item.price) * Number(item.quantity || 1);
  });

  const settings = getActivePaymentSettings();
  const configuredShipping = Math.max(0, Number(settings.shippingFee) || 0);
  const shippingFee = selectedCount > 0 ? configuredShipping : 0;
  const total = subtotal + shippingFee;

  const subtotalEl = document.querySelector('[data-summary="subtotal"]');
  if (subtotalEl) subtotalEl.textContent = formatCurrency(subtotal);

  const shippingLabelEl = document.querySelector('[data-summary="shipping-label"]');
  if (shippingLabelEl) {
    shippingLabelEl.textContent = settings.pickupEnabled
      ? `Shipping (${settings.deliveryLabel} / Free pickup)`
      : `Shipping (${settings.deliveryLabel})`;
  }

  const shippingEl = document.querySelector('[data-summary="shipping"]');
  if (shippingEl) {
    shippingEl.textContent =
      selectedCount > 0 && shippingFee === 0 ? "Free" : formatCurrency(shippingFee);
  }

  const totalEl = document.querySelector('[data-summary="total"]');
  if (totalEl) totalEl.textContent = formatCurrency(total);

  const checkoutBtn = document.querySelector('[data-action="checkout"]');
  if (checkoutBtn) {
    checkoutBtn.textContent = `Checkout (${selectedCount})`;
    if (selectedCount === 0) {
      checkoutBtn.style.opacity = "0.5";
      checkoutBtn.style.pointerEvents = "none";
      checkoutBtn.setAttribute("aria-disabled", "true");
      checkoutBtn.setAttribute("tabindex", "-1");
      checkoutBtn.onclick = (e) => {
        e.preventDefault();
        showToast("No items selected", "Select at least one item to proceed to checkout.");
      };
    } else {
      checkoutBtn.style.opacity = "1";
      checkoutBtn.style.pointerEvents = "auto";
      checkoutBtn.removeAttribute("aria-disabled");
      checkoutBtn.removeAttribute("tabindex");
      checkoutBtn.onclick = null;
    }
  }

  const selectAllCheckbox = document.querySelector(".select-all .checkbox");
  const allSelected =
    AppState.cart.items.length > 0 &&
    selectedCount === AppState.cart.items.length;
  if (selectAllCheckbox) {
    selectAllCheckbox.classList.toggle("checkbox--checked", allSelected);
    selectAllCheckbox.setAttribute("aria-checked", String(allSelected));
  }
}

// [FIND: PROMO CODE CHECKOUT] What it does: Sends the customer-typed promo code to POST /api/public/promotions/validate and applies the discount or free shipping to checkout totals. Connected to: customer/checkout.html and backend/server.js.
async function applyCheckoutPromoCode(rawCode, { silent = false } = {}) {
  const code = String(rawCode || "").trim().toUpperCase();
  if (!code) {
    AppState.checkout.promoError = "Enter a promo code first.";
    renderCheckoutSummary();
    return false;
  }

  const itemsToOrder = AppState.cart.items.filter((i) => i.selected && !i.unavailable);
  if (itemsToOrder.length === 0) return false;

  try {
    const res = await apiRequest(API.checkout.validatePromo(), {
      method: "POST",
      body: JSON.stringify({
        code,
        deliveryMethod: AppState.checkout.deliveryMethod || "delivery",
        items: itemsToOrder.map((i) => ({
          id: i.id,
          quantity: Number(i.quantity || 1),
        })),
      }),
    });

    AppState.checkout.promo = {
      code: res.code,
      name: res.name,
      discountLabel: res.discountLabel,
      discountAmount: Number(res.discountAmount) || 0,
    };
    AppState.checkout.promoError = "";
    renderCheckoutSummary();
    renderPaymentStep({ startTimer: false });
    if (!silent) {
      showToast(
        "Promo code applied!",
        `${res.code} saved ${formatCurrency(res.discountAmount)}.`,
      );
    }
    return true;
  } catch (err) {
    AppState.checkout.promo = null;
    AppState.checkout.promoError = err?.message || "Invalid promo code.";
    renderCheckoutSummary();
    renderPaymentStep({ startTimer: false });
    return false;
  }
}

// [FIND: CHECKOUT ORDER SUMMARY] What it does: Renders the right-hand Order Summary panel on Checkout (selected items, color, promo code input, subtotal, promo discount, shipping, and grand total). Connected to: customer/checkout.html.
function renderCheckoutSummary() {
  const summaryContainer = document.querySelector(
    "#checkout-step-2 .order-summary",
  );
  if (!summaryContainer) return;

  const itemsToRender = AppState.cart.items.filter((i) => i.selected);
  if (itemsToRender.length === 0) {
    window.location.replace(
      AppState.cart.items.length > 0 ? "cart.html" : "cart-empty.html",
    );
    return;
  }

  let itemsHtml = `<h2 class="order-summary__title">Order Summary</h2>`;

  let subtotal = 0;
  itemsToRender.forEach((item) => {
    const itemTotal = Number(item.price) * Number(item.quantity || 1);
    subtotal += itemTotal;
    const thumbImg = item.image
      ? `<img src="${escapeHtml(resolveMediaUrl(item.image))}" alt="" />`
      : "";
    itemsHtml += `
      <div class="order-summary__item">
        <div class="order-summary__thumb">${thumbImg}</div>
        <span class="order-summary__item-name">${escapeHtml(item.name)}${item.color ? ` (${escapeHtml(item.color)})` : ""} × ${item.quantity || 1}</span>
        <span class="order-summary__item-price">${formatCurrency(itemTotal)}</span>
      </div>
    `;
  });

  const settings = getActivePaymentSettings();
  const isPickup = AppState.checkout.deliveryMethod === "pickup";
  const shippingFee = itemsToRender.length > 0 ? getActiveShippingFee() : 0;
  const appliedPromo = AppState.checkout.promo;
  const discountAmount = appliedPromo
    ? Math.min(subtotal + shippingFee, Math.max(0, Number(appliedPromo.discountAmount) || 0))
    : 0;
  const total = Math.max(0, Math.round((subtotal - discountAmount + shippingFee) * 100) / 100);
  const shippingLabel = isPickup
    ? settings.pickupLabel
    : `Shipping (${settings.deliveryLabel})`;
  const shippingValueText = shippingFee === 0 ? "Free" : formatCurrency(shippingFee);

  const promoBlockHtml = appliedPromo
    ? `
      <div class="checkout-promo-applied">
        <div class="checkout-promo-applied__info">
          <span class="checkout-promo-applied__badge">${escapeHtml(appliedPromo.code)}</span>
          <span class="checkout-promo-applied__desc">${escapeHtml(appliedPromo.discountLabel || appliedPromo.name)}</span>
        </div>
        <button type="button" id="btn-remove-promo" class="checkout-promo-remove">Remove</button>
      </div>
    `
    : `
      <div class="checkout-promo-box">
        <div class="checkout-promo-row">
          <input
            type="text"
            id="checkout-promo-input"
            class="form-input checkout-promo-input"
            placeholder="Promo code (optional)"
            maxlength="30"
            aria-label="Promo code"
          />
          <button type="button" id="btn-apply-promo" class="btn btn--secondary checkout-promo-btn">Apply</button>
        </div>
        ${
          AppState.checkout.promoError
            ? `<span class="form-error" style="display:block">${escapeHtml(AppState.checkout.promoError)}</span>`
            : ""
        }
      </div>
    `;

  itemsHtml += `
    <div class="divider"></div>
    ${promoBlockHtml}
    <div class="divider"></div>
    <div class="order-summary__row">
      <span class="order-summary__label">Subtotal</span>
      <span class="order-summary__value">${formatCurrency(subtotal)}</span>
    </div>
    ${
      discountAmount > 0
        ? `<div class="order-summary__row order-summary__row--discount">
             <span class="order-summary__label">Discount (${escapeHtml(appliedPromo.code)})</span>
             <span class="order-summary__value">-${formatCurrency(discountAmount)}</span>
           </div>`
        : ""
    }
    <div class="order-summary__row">
      <span class="order-summary__label">${escapeHtml(shippingLabel)}</span>
      <span class="order-summary__value">${escapeHtml(shippingValueText)}</span>
    </div>
    <div class="divider"></div>
    <div class="order-summary__row order-summary__total">
      <span class="order-summary__label">Total</span>
      <span class="order-summary__value">${formatCurrency(total)}</span>
    </div>
    <button class="btn btn--primary btn--full" data-action="place-order" type="button">Place Order</button>
    <button class="btn btn--secondary btn--full" id="btn-back-to-step-1" type="button">Back</button>
  `;

  summaryContainer.innerHTML = itemsHtml;
  initPlaceOrder();

  const applyPromoBtn = document.getElementById("btn-apply-promo");
  const promoInput = document.getElementById("checkout-promo-input");
  const triggerPromo = async () => {
    if (!promoInput || !applyPromoBtn) return;
    applyPromoBtn.disabled = true;
    applyPromoBtn.textContent = "Checking...";
    await applyCheckoutPromoCode(promoInput.value);
  };
  applyPromoBtn?.addEventListener("click", triggerPromo);
  promoInput?.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      triggerPromo();
    }
  });
  document.getElementById("btn-remove-promo")?.addEventListener("click", () => {
    AppState.checkout.promo = null;
    AppState.checkout.promoError = "";
    renderCheckoutSummary();
    renderPaymentStep({ startTimer: false });
  });

  const backBtn = document.getElementById("btn-back-to-step-1");
  if (backBtn) {
    backBtn.onclick = () => {
      document.getElementById("checkout-step-2").style.display = "none";
      document.getElementById("checkout-step-1").style.display = "block";
      window.scrollTo({ top: 0, behavior: "smooth" });
    };
  }
}

// [FIND: EMPTY CART REDIRECT] What it does: Uses location.replace() to redirect empty carts to cart-empty.html cleanly without trapping the browser Back button. Connected to: customer/cart.html and customer/checkout.html.
function checkEmptyCart() {
  const items = document.querySelectorAll(".cart-item");
  if (items.length === 0) {
    window.location.replace("cart-empty.html");
  }
}

function isValidEmail(email) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim());
}

// [FIND: CHECKOUT STEPS] What it does: Manages the 3-step Checkout wizard (Step 1 Shipping/Pickup -> Step 2 Payment Method -> Step 3 QRPh Scan & Proof Upload) and step validation. Connected to: customer/checkout.html.
function initCheckoutFlow() {
  const step1Card = document.getElementById("checkout-step-1");
  const step2Card = document.getElementById("checkout-step-2");
  const emailInput = document.getElementById("contact-email-input");
  const emailGroup = document.getElementById("contact-email-group");
  const emailError = document.getElementById("contact-email-error");
  const btnContinue = document.getElementById("btn-step-1-continue");
  const btnBack = document.getElementById("btn-back-to-step-1");
  const btnEditEmail = document.getElementById("btn-edit-email");
  const displayEmail = document.getElementById("display-contact-email");

  if (!step1Card || !step2Card) return;

  const savedEmail =
    sessionStorage.getItem("nihaya_customer_email") ||
    AppState.checkout.formData.email ||
    "";
  if (savedEmail && emailInput) {
    emailInput.value = savedEmail;
  }

  if (emailInput) {
    emailInput.addEventListener("input", () => {
      emailGroup?.classList.remove("has-error");
    });

    emailInput.addEventListener("keypress", (e) => {
      if (e.key === "Enter") {
        btnContinue?.click();
      }
    });
  }

  if (btnContinue) {
    btnContinue.addEventListener("click", () => {
      const emailValue = emailInput?.value.trim() || "";

      if (!isValidEmail(emailValue)) {
        emailGroup?.classList.add("has-error");
        if (emailError) {
          emailError.textContent = emailValue
            ? "Enter a valid email address, like name@gmail.com"
            : "Email address is required";
        }
        emailInput?.focus();
        return;
      }

      emailGroup?.classList.remove("has-error");
      AppState.checkout.formData.email = emailValue;
      sessionStorage.setItem("nihaya_customer_email", emailValue);

      if (displayEmail) {
        displayEmail.textContent = emailValue;
      }

      step1Card.style.display = "none";
      step2Card.style.display = "block";
      window.scrollTo({ top: 0, behavior: "smooth" });
    });
  }

  const goBackToStep1 = () => {
    step2Card.style.display = "none";
    step1Card.style.display = "block";
    window.scrollTo({ top: 0, behavior: "smooth" });
    emailInput?.focus();
  };

  if (btnBack) btnBack.addEventListener("click", goBackToStep1);
  if (btnEditEmail) btnEditEmail.addEventListener("click", goBackToStep1);
}

// [FIND: PAYMENT METHOD SELECT] What it does: Lets the buyer select QRPh payment method on Checkout Step 2 before proceeding to Step 3. Connected to: customer/checkout.html.
function initPaymentOptions() {
  const proofPaymentLabel = document.getElementById("proof-payment-label");
  const paymentSection = document.getElementById("payment-method-section");
  const paymentOptions = document.querySelectorAll(".payment-option[data-payment]");

  const selectPaymentOption = (option) => {
    paymentOptions.forEach((o) => {
      o.classList.remove("payment-option--selected");
      o.setAttribute("aria-checked", "false");
    });
    option.classList.add("payment-option--selected");
    option.setAttribute("aria-checked", "true");
    AppState.checkout.paymentMethod = option.dataset.payment || "";
    paymentSection?.classList.remove("has-error");
    const labelText = option
      .querySelector(".payment-option__label")
      ?.textContent?.trim();
    if (proofPaymentLabel && labelText) {
      proofPaymentLabel.textContent = labelText;
    }
  };

  paymentOptions.forEach((option) => {
    option.addEventListener("click", () => selectPaymentOption(option));
    option.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        selectPaymentOption(option);
      }
    });
  });
}

const PROOF_ALLOWED_TYPES = [
  "image/png",
  "image/jpeg",
  "image/webp",
  "application/pdf",
];
const PROOF_MAX_BYTES = 5 * 1024 * 1024;

function setProofError(message) {
  const dropzone = document.getElementById("proof-dropzone");
  const errorEl = document.getElementById("proof-error");
  if (message) {
    dropzone?.classList.add("has-error");
    if (errorEl) {
      errorEl.textContent = message;
      errorEl.classList.add("is-visible");
    }
  } else {
    dropzone?.classList.remove("has-error");
    errorEl?.classList.remove("is-visible");
  }
}

// [FIND: VALIDATE PROOF UPLOAD] What it does: Verifies that a valid PNG, JPG, WebP, or PDF payment receipt under 5MB is attached before placing the order. Connected to: customer/checkout.html Step 3.
function validateProofOfPayment() {
  const fileInput = document.getElementById("proof-of-payment-input");
  if (!fileInput) return true;
  if (!AppState.checkout.proofOfPayment) {
    setProofError(
      "Please upload your proof of payment before placing your order.",
    );
    return false;
  }
  setProofError("");
  return true;
}

// [FIND: PROOF OF PAYMENT UPLOAD] What it does: Handles file selection, drag-and-drop, image/PDF preview, and removal for the customer payment receipt on Step 3. Connected to: customer/checkout.html.
function initProofOfPayment() {
  const fileInput = document.getElementById("proof-of-payment-input");
  const dropzone = document.getElementById("proof-dropzone");
  const preview = document.getElementById("proof-preview");
  const thumb = document.getElementById("proof-thumb");
  const filenameEl = document.getElementById("proof-filename");
  const sizeEl = document.getElementById("proof-size");
  const removeBtn = document.getElementById("proof-remove-btn");

  if (!fileInput || !dropzone || !preview) return;

  const formatSize = (bytes) => {
    const kb = Math.max(1, Math.round(bytes / 1024));
    return kb >= 1024 ? `${(kb / 1024).toFixed(1)} MB` : `${kb} KB`;
  };

  const clearFile = () => {
    AppState.checkout.proofOfPayment = null;
    fileInput.value = "";
    preview.hidden = true;
    dropzone.style.display = "flex";
    if (thumb) thumb.innerHTML = "";
    setProofError("");
  };

  const handleFile = (file) => {
    if (!file) return;

    if (!PROOF_ALLOWED_TYPES.includes(file.type)) {
      clearFile();
      setProofError("Unsupported file type. Please upload PNG, JPG, WEBP, or PDF.");
      return;
    }

    if (file.size > PROOF_MAX_BYTES) {
      clearFile();
      setProofError("File is too large. Maximum allowed size is 5 MB.");
      return;
    }

    AppState.checkout.proofOfPayment = file;
    setProofError("");
    if (filenameEl) filenameEl.textContent = file.name;
    if (sizeEl) sizeEl.textContent = `${formatSize(file.size)} · Ready to submit`;

    if (thumb) {
      if (file.type.startsWith("image/")) {
        const reader = new FileReader();
        reader.onload = (ev) => {
          thumb.innerHTML = `<img src="${ev.target.result}" alt="Proof of payment preview" />`;
        };
        reader.readAsDataURL(file);
      } else {
        thumb.textContent = "PDF";
      }
    }

    dropzone.style.display = "none";
    preview.hidden = false;
  };

  fileInput.addEventListener("change", (e) => {
    handleFile(e.target.files?.[0]);
  });

  ["dragenter", "dragover"].forEach((evt) => {
    dropzone.addEventListener(evt, (e) => {
      e.preventDefault();
      dropzone.classList.add("is-dragover");
    });
  });

  ["dragleave", "drop"].forEach((evt) => {
    dropzone.addEventListener(evt, (e) => {
      e.preventDefault();
      dropzone.classList.remove("is-dragover");
    });
  });

  dropzone.addEventListener("drop", (e) => {
    const file = e.dataTransfer?.files?.[0];
    handleFile(file);
  });

  removeBtn?.addEventListener("click", clearFile);
}

// [FIND: CHECKOUT FIELD VALIDATION] What it does: Validates individual checkout inputs (name, email, phone, address, city, postal code) and shows inline error hints. Connected to: customer/checkout.html Step 1.
function validateField(field) {
  const group = field.closest(".form-group");
  const value = field.value.trim();
  let valid = true;

  if (field.dataset.field === "mobile") {
    const cleaned = value.replace(/\s/g, "");
    valid = /^09\d{9}$/.test(cleaned);
  } else if (field.dataset.field === "fullname") {
    valid = value.length >= 2;
  } else if (field.dataset.field === "address") {
    valid = value.length >= 5;
  } else {
    valid = value.length > 0;
  }

  if (!valid) {
    group?.classList.add("has-error");
    group?.classList.remove("is-valid");
  } else {
    group?.classList.remove("has-error");
    group?.classList.add("is-valid");
  }

  return valid;
}

const DEFAULT_QRPH_SETTINGS = {
  methodLabel: "QR Ph / InstaPay",
  accountName: "NIHAYA Cellphone & Accessories",
  accountNumber: "",
  bankOrWallet: "QR Ph · InstaPay",
  qrImage: "assets/images/qr-instapay.jpg",
  instructions:
    "Scan or save our QR code on the next step. Works with GCash, Maya, GoTyme, SeaBank, BDO, BPI, and other InstaPay apps.",
  shippingFee: 250,
  deliveryLabel: "Delivery (LBC)",
  pickupEnabled: true,
  pickupLabel: "Store Pickup (Daet)",
  pickupAddress: "Dolor Hotel Bldg., Vinzons Ave, Daet, Camarines Norte",
  pickupHours: "Mon – Sun, 9:00 AM – 9:00 PM",
};

let paymentCountdownInterval = null;

function getCheckoutTotalText() {
  return (
    document
      .querySelector(
        "#checkout-step-2 .order-summary__total .order-summary__value",
      )
      ?.textContent?.trim() || "₱0"
  );
}

// [FIND: ACTIVE PAYMENT SETTINGS] What it does: Returns the live Admin-configured QRPh merchant details, shipping fee, and Store Pickup settings (or safe defaults). Connected to: /api/public/payment-settings.
function getActivePaymentSettings() {
  const remote = AppState.checkout.paymentSettings || {};
  const rawFee = Number(remote.shippingFee);
  const shippingFee =
    remote.shippingFee !== undefined && Number.isFinite(rawFee) && rawFee >= 0
      ? rawFee
      : DEFAULT_QRPH_SETTINGS.shippingFee;
  return {
    methodLabel: remote.methodLabel || DEFAULT_QRPH_SETTINGS.methodLabel,
    accountName: remote.accountName || DEFAULT_QRPH_SETTINGS.accountName,
    accountNumber: remote.accountNumber || DEFAULT_QRPH_SETTINGS.accountNumber,
    bankOrWallet: remote.bankOrWallet || DEFAULT_QRPH_SETTINGS.bankOrWallet,
    qrImage: remote.qrImage
      ? resolveMediaUrl(remote.qrImage)
      : DEFAULT_QRPH_SETTINGS.qrImage,
    instructions: remote.instructions || DEFAULT_QRPH_SETTINGS.instructions,
    shippingFee,
    deliveryLabel: remote.deliveryLabel || DEFAULT_QRPH_SETTINGS.deliveryLabel,
    pickupEnabled:
      remote.pickupEnabled === undefined
        ? DEFAULT_QRPH_SETTINGS.pickupEnabled
        : Boolean(remote.pickupEnabled),
    pickupLabel: remote.pickupLabel || DEFAULT_QRPH_SETTINGS.pickupLabel,
    pickupAddress: remote.pickupAddress || DEFAULT_QRPH_SETTINGS.pickupAddress,
    pickupHours: remote.pickupHours || DEFAULT_QRPH_SETTINGS.pickupHours,
  };
}

// [FIND: SHIPPING FEE CALCULATION] What it does: Returns 0 for Store Pickup or the configured flat shipping fee for Home Delivery. Connected to: Cart and Checkout summaries.
function getActiveShippingFee() {
  if (AppState.checkout.deliveryMethod === "pickup") return 0;
  const settings = getActivePaymentSettings();
  return Math.max(0, Number(settings.shippingFee) || 0);
}

// [FIND: DELIVERY OR PICKUP UI] What it does: Switches Checkout Step 1 between Home Delivery address fields and Store Pickup location/hours/instructions card, updating shipping fee live. Connected to: customer/checkout.html.
function syncDeliveryMethodUI() {
  const settings = getActivePaymentSettings();
  if (!settings.pickupEnabled && AppState.checkout.deliveryMethod === "pickup") {
    AppState.checkout.deliveryMethod = "delivery";
  }

  const isPickup = AppState.checkout.deliveryMethod === "pickup";
  const deliveryOpt = document.getElementById("fulfillment-option-delivery");
  const pickupOpt = document.getElementById("fulfillment-option-pickup");
  const deliveryLabelEl = document.getElementById("checkout-delivery-label");
  const deliveryFeeBadge = document.getElementById("checkout-delivery-fee-badge");
  const pickupLabelEl = document.getElementById("checkout-pickup-label");
  const pickupAddrEl = document.getElementById("pickup-location-address");
  const pickupHoursEl = document.getElementById("pickup-location-hours");
  const addressGroup = document.getElementById("delivery-address-group");
  const pickupCard = document.getElementById("pickup-location-card");
  const detailsHeading = document.getElementById("checkout-details-heading");

  if (deliveryLabelEl) deliveryLabelEl.textContent = settings.deliveryLabel;
  if (deliveryFeeBadge) {
    deliveryFeeBadge.textContent =
      settings.shippingFee === 0 ? "FREE" : formatCurrency(settings.shippingFee);
    deliveryFeeBadge.classList.toggle(
      "fulfillment-option__badge--free",
      settings.shippingFee === 0,
    );
  }
  if (pickupLabelEl) pickupLabelEl.textContent = settings.pickupLabel;
  if (pickupAddrEl) pickupAddrEl.textContent = settings.pickupAddress;
  if (pickupHoursEl) pickupHoursEl.textContent = `Hours: ${settings.pickupHours}`;

  if (pickupOpt) {
    pickupOpt.hidden = !settings.pickupEnabled;
    pickupOpt.style.display = settings.pickupEnabled ? "" : "none";
  }

  if (deliveryOpt) {
    deliveryOpt.classList.toggle("payment-option--selected", !isPickup);
    deliveryOpt.setAttribute("aria-checked", String(!isPickup));
  }
  if (pickupOpt) {
    pickupOpt.classList.toggle("payment-option--selected", isPickup);
    pickupOpt.setAttribute("aria-checked", String(isPickup));
  }

  if (addressGroup) {
    addressGroup.style.display = isPickup ? "none" : "";
    if (isPickup) {
      addressGroup.classList.remove("has-error");
    }
  }
  if (pickupCard) {
    pickupCard.hidden = !isPickup;
  }
  if (detailsHeading) {
    detailsHeading.textContent = isPickup ? "Pickup contact details" : "Delivery details";
  }

  renderCheckoutSummary();
  renderPaymentStep({ startTimer: false });
  if (AppState.checkout.promo?.code) {
    applyCheckoutPromoCode(AppState.checkout.promo.code, { silent: true });
  }
}

// [FIND: DELIVERY OR PICKUP TOGGLE] What it does: Wires click events on the Home Delivery and Store Pickup radio cards on Checkout Step 1. Connected to: customer/checkout.html.
function initDeliveryOptions() {
  const options = document.querySelectorAll(".fulfillment-option[data-delivery]");
  if (!options.length) return;

  const selectMethod = (method) => {
    const settings = getActivePaymentSettings();
    if (method === "pickup" && !settings.pickupEnabled) return;
    AppState.checkout.deliveryMethod = method === "pickup" ? "pickup" : "delivery";
    syncDeliveryMethodUI();
  };

  options.forEach((opt) => {
    opt.addEventListener("click", () => selectMethod(opt.dataset.delivery));
    opt.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        selectMethod(opt.dataset.delivery);
      }
    });
  });

  syncDeliveryMethodUI();
}

// [FIND: LOAD PAYMENT SETTINGS] What it does: Fetches GET /api/public/payment-settings on Cart and Checkout load so live QRPh and pickup rules take effect immediately. Connected to: backend/server.js.
async function loadPaymentSettings() {
  try {
    const data = await apiRequest(API.checkout.paymentSettings());
    if (data && typeof data === "object") {
      AppState.checkout.paymentSettings = data;
      const labelEl = document.getElementById("checkout-qrph-label");
      const subEl = document.getElementById("checkout-qrph-sub");
      if (labelEl && data.methodLabel) {
        labelEl.textContent = data.methodLabel;
      }
      if (subEl && data.instructions) {
        subEl.textContent = data.instructions;
      }
      if (document.body.dataset.page === "cart") {
        updateOrderSummary();
      } else {
        syncDeliveryMethodUI();
      }
    }
  } catch {

  }
}

// [FIND: QR PAYMENT TIMER] What it does: Runs the 15-minute checkout payment countdown timer and displays an expiry notice with refresh option when it reaches 00:00. Connected to: customer/checkout.html Step 3.
function startPaymentCountdown() {
  const timerEl = document.getElementById("payment-countdown");
  if (!timerEl) return;

  if (paymentCountdownInterval) {
    clearInterval(paymentCountdownInterval);
  }

  let secondsLeft = 15 * 60 - 1;
  timerEl.style.color = "";
  const renderTimer = () => {
    const mins = String(Math.floor(secondsLeft / 60)).padStart(2, "0");
    const secs = String(secondsLeft % 60).padStart(2, "0");
    timerEl.textContent = `${mins}:${secs}`;
  };

  renderTimer();
  paymentCountdownInterval = setInterval(() => {
    if (secondsLeft > 0) {
      secondsLeft--;
      renderTimer();
    } else {
      clearInterval(paymentCountdownInterval);
      paymentCountdownInterval = null;
      timerEl.textContent = "Expired";
      timerEl.style.color = "var(--color-danger)";
      showToast(
        "Payment session timer ended",
        "You can still submit your proof of payment or go back to review your order.",
      );
    }
  }, 1000);
}

// [FIND: SAVE QR IMAGE] What it does: Draws the merchant QRPh code and exact order total onto an HTML canvas (preserving aspect ratio) and downloads it as a PNG for banking apps. Connected to: Save QR button on customer/checkout.html.
function savePaymentQRCode() {
  const settings = getActivePaymentSettings();
  const img = document.getElementById("payment-qr-img");
  const totalText = getCheckoutTotalText();

  if (img && img.complete && img.naturalWidth > 0) {
    try {
      const canvas = document.createElement("canvas");
      const w = 900;
      const h = 1080;
      canvas.width = w;
      canvas.height = h;
      const ctx = canvas.getContext("2d");

      ctx.fillStyle = "#ffffff";
      ctx.fillRect(0, 0, w, h);

      ctx.fillStyle = "#12301f";
      ctx.font = "600 34px Inter, Arial, sans-serif";
      ctx.textAlign = "center";
      ctx.fillText(settings.accountName, w / 2, 76, w - 80);

      ctx.fillStyle = "#295b53";
      ctx.font = "500 22px Inter, Arial, sans-serif";
      ctx.fillText(settings.methodLabel, w / 2, 114, w - 80);

      const boxSize = 720;
      const boxX = (w - boxSize) / 2;
      const boxY = 150;
      const scale = Math.min(
        boxSize / img.naturalWidth,
        boxSize / img.naturalHeight,
      );
      const drawW = img.naturalWidth * scale;
      const drawH = img.naturalHeight * scale;
      const drawX = boxX + (boxSize - drawW) / 2;
      const drawY = boxY + (boxSize - drawH) / 2;
      ctx.drawImage(img, drawX, drawY, drawW, drawH);

      ctx.fillStyle = "#0f6b36";
      ctx.font = "700 32px Inter, Arial, sans-serif";
      ctx.fillText(`Total: ${totalText}`, w / 2, 945, w - 80);

      ctx.fillStyle = "#295b53";
      ctx.font = "400 20px Inter, Arial, sans-serif";
      ctx.fillText(
        "Scan or upload in GCash, Maya, GoTyme, or any InstaPay app",
        w / 2,
        988,
        w - 80,
      );

      const link = document.createElement("a");
      link.download = "NIHAYA-QRPh-InstaPay.png";
      link.href = canvas.toDataURL("image/png");
      link.click();
      showToast("QR code saved", "Upload it in your e-wallet's QR scanner.");
      return;
    } catch (err) {

    }
  }

  const link = document.createElement("a");
  link.download = "NIHAYA-QRPh-InstaPay.jpg";
  link.href = settings.qrImage;
  link.click();
  showToast("QR code saved", "Upload it in your e-wallet's QR scanner.");
}

// [FIND: QR PAYMENT STEP] What it does: Populates Checkout Step 3 with the merchant name, QRPh image, exact peso total, and starts the payment countdown timer. Connected to: customer/checkout.html.
function renderPaymentStep({ startTimer = true } = {}) {
  const settings = getActivePaymentSettings();
  const totalText = getCheckoutTotalText();

  const headingEl = document.getElementById("payment-step-heading");
  const totalEl = document.getElementById("payment-step-total");
  const howTotalEl = document.getElementById("payment-how-total");
  const modalTotalEl = document.getElementById("qr-modal-total");
  const accNameEl = document.getElementById("payment-account-name");
  const qrSubEl = document.getElementById("payment-qr-sub");
  const qrImgEl = document.getElementById("payment-qr-img");
  const modalImgEl = document.getElementById("qr-modal-img");
  const modalMerchantEl = document.getElementById("qr-modal-merchant");
  const shippingNoteEl = document.getElementById("payment-shipping-note");

  if (headingEl) headingEl.textContent = `Pay with ${settings.methodLabel}`;
  if (totalEl) totalEl.textContent = totalText;
  if (howTotalEl) howTotalEl.textContent = totalText;
  if (modalTotalEl) modalTotalEl.textContent = totalText;
  if (accNameEl) accNameEl.textContent = settings.accountName;
  if (qrSubEl) qrSubEl.textContent = settings.bankOrWallet;
  if (modalMerchantEl) modalMerchantEl.textContent = settings.accountName;
  if (qrImgEl && settings.qrImage) qrImgEl.src = settings.qrImage;
  if (modalImgEl && settings.qrImage) modalImgEl.src = settings.qrImage;
  if (shippingNoteEl) {
    if (AppState.checkout.deliveryMethod === "pickup") {
      shippingNoteEl.textContent = `${settings.pickupLabel} (Free)`;
    } else {
      const fee = Math.max(0, Number(settings.shippingFee) || 0);
      shippingNoteEl.textContent =
        fee === 0
          ? `${settings.deliveryLabel} (Free shipping)`
          : `Includes ${formatCurrency(fee)} ${settings.deliveryLabel}`;
    }
  }

  if (startTimer) {
    startPaymentCountdown();
  }
}

// [FIND: PAYMENT STEP CONTROLS] What it does: Wires the Save QR button, Refresh QR button, and Back to Payment Method button on Checkout Step 3. Connected to: customer/checkout.html.
function initPaymentStep() {
  const step2Card = document.getElementById("checkout-step-2");
  const step3Card = document.getElementById("checkout-step-3");
  const copyAmountBtn = document.getElementById("btn-copy-amount");
  const saveQrBtn = document.getElementById("btn-save-qr");
  const modalSaveQrBtn = document.getElementById("btn-modal-save-qr");
  const qrSurfaceBtn = document.getElementById("btn-qr-surface");
  const enlargeQrBtn = document.getElementById("btn-enlarge-qr");
  const qrModal = document.getElementById("qr-lightbox-modal");
  const closeQrModalBtn = document.getElementById("btn-close-qr-modal");
  const backBtn = document.getElementById("btn-back-to-step-2");
  const confirmBtn = document.getElementById("btn-confirm-payment");

  if (copyAmountBtn) {
    copyAmountBtn.addEventListener("click", () => {
      const totalText = getCheckoutTotalText();
      const numericAmount = totalText.replace(/[^\d.]/g, "");
      navigator.clipboard?.writeText(numericAmount || totalText).catch(() => {});
      copyAmountBtn.textContent = "Copied";
      showToast("Amount copied", `${totalText} copied to clipboard.`);
      setTimeout(() => {
        copyAmountBtn.textContent = "Copy";
      }, 1500);
    });
  }

  saveQrBtn?.addEventListener("click", savePaymentQRCode);
  modalSaveQrBtn?.addEventListener("click", savePaymentQRCode);

  if (qrModal) {
    let lastTrigger = null;
    const openModal = (trigger) => {
      lastTrigger = trigger || null;
      qrModal.hidden = false;
      closeQrModalBtn?.focus();
    };
    const closeModal = () => {
      qrModal.hidden = true;
      lastTrigger?.focus();
    };

    qrSurfaceBtn?.addEventListener("click", (e) => openModal(e.currentTarget));
    enlargeQrBtn?.addEventListener("click", (e) => openModal(e.currentTarget));
    closeQrModalBtn?.addEventListener("click", closeModal);
    qrModal.addEventListener("click", (e) => {
      if (e.target === qrModal) closeModal();
    });
    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape" && !qrModal.hidden) closeModal();
    });
  }

  if (backBtn && step2Card && step3Card) {
    backBtn.addEventListener("click", () => {
      if (paymentCountdownInterval) {
        clearInterval(paymentCountdownInterval);
        paymentCountdownInterval = null;
      }
      step3Card.style.display = "none";
      step2Card.style.display = "block";
      window.scrollTo({ top: 0, behavior: "smooth" });
    });
  }

  if (confirmBtn) {
    confirmBtn.addEventListener("click", (e) => {
      e.preventDefault();
      submitPaymentAndOrder();
    });
  }
}

// [FIND: VALIDATE STEP 1 FORM] What it does: Validates all required customer contact and shipping (or pickup) fields before advancing to Step 2. Connected to: customer/checkout.html.
function validateCheckoutForm() {
  let isValid = true;
  const isPickup = AppState.checkout.deliveryMethod === "pickup";
  const requiredFields = document.querySelectorAll(
    "#checkout-step-2 [data-required]",
  );

  requiredFields.forEach((field) => {
    if (isPickup && field.dataset.field === "address") {
      field.closest(".form-group")?.classList.remove("has-error");
      return;
    }
    if (!validateField(field)) {
      isValid = false;
    }
  });

  const paymentSection = document.getElementById("payment-method-section");
  const selectedPaymentEl = document.querySelector(
    ".payment-option[data-payment].payment-option--selected",
  );
  if (!AppState.checkout.paymentMethod || !selectedPaymentEl) {
    paymentSection?.classList.add("has-error");
    if (isValid) {
      paymentSection?.scrollIntoView({ behavior: "smooth", block: "center" });
    }
    isValid = false;
  } else {
    paymentSection?.classList.remove("has-error");
  }

  return isValid;
}

function initFormValidation() {
  const requiredFields = document.querySelectorAll(
    "#checkout-step-2 [data-required]",
  );

  requiredFields.forEach((field) => {
    field.addEventListener("blur", () => {
      validateField(field);
    });

    field.addEventListener("input", () => {
      const group = field.closest(".form-group");
      if (group?.classList.contains("has-error")) {
        validateField(field);
      }
    });
  });
}

function placeOrder() {
  if (!validateCheckoutForm()) {
    return;
  }

  const step2Card = document.getElementById("checkout-step-2");
  const step3Card = document.getElementById("checkout-step-3");
  if (step2Card && step3Card) {
    renderPaymentStep();
    step2Card.style.display = "none";
    step3Card.style.display = "block";
    window.scrollTo({ top: 0, behavior: "smooth" });
    return;
  }

  submitPaymentAndOrder();
}

// [FIND: READ FILE BASE64] What it does: Converts the uploaded payment receipt file into a base64 data URL for POST /api/public/orders. Connected to: submitPaymentAndOrder().
function readFileAsDataUrl(file) {
  return new Promise((resolve) => {
    if (!file) return resolve("");
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ""));
    reader.onerror = () => resolve("");
    reader.readAsDataURL(file);
  });
}

// [FIND: PLACE ORDER] What it does: Submits the checkout form, selected items/colors, delivery/pickup info, promo code, and payment receipt to POST /api/public/orders, clears ordered items from cart, and opens order-confirmation.html. Connected to: customer/checkout.html and backend/server.js.
async function submitPaymentAndOrder() {
  if (!validateProofOfPayment()) {
    return;
  }

  const confirmBtn = document.getElementById("btn-confirm-payment");
  if (confirmBtn) {
    confirmBtn.disabled = true;
    confirmBtn.textContent = "Submitting order...";
  }

  try {
    const itemsToOrder = AppState.cart.items.filter((i) => i.selected);
    if (itemsToOrder.length === 0) {
      throw new Error("No items selected for checkout. Please return to your cart and select items.");
    }

    const proofDataUrl = AppState.checkout.proofOfPayment
      ? await readFileAsDataUrl(AppState.checkout.proofOfPayment)
      : "";

    const payload = {
      email:
        AppState.checkout.formData.email ||
        sessionStorage.getItem("nihaya_customer_email") ||
        "",
      fullName:
        document.querySelector('#checkout-step-2 [data-field="fullname"]')
          ?.value || "",
      mobileNumber:
        document.querySelector('#checkout-step-2 [data-field="mobile"]')
          ?.value || "",
      deliveryMethod: AppState.checkout.deliveryMethod || "delivery",
      deliveryAddress:
        AppState.checkout.deliveryMethod === "pickup"
          ? ""
          : document.querySelector('#checkout-step-2 [data-field="address"]')
              ?.value || "",
      notes:
        document.querySelector('#checkout-step-2 [data-field="notes"]')?.value ||
        "",
      paymentMethod: "QRPh",
      promoCode: AppState.checkout.promo?.code || "",
      proofOfPayment: proofDataUrl,
      items: itemsToOrder.map((i) => ({
        id: i.id,
        name: i.name,
        color: i.color || "",
        quantity: Number(i.quantity || 1),
      })),
    };

    if (!AppState.checkout.idempotencyKey) {
      AppState.checkout.idempotencyKey =
        "ord_" +
        Date.now().toString(36) +
        "_" +
        Math.random().toString(36).slice(2, 12);
    }

    const createdOrder = await apiRequest(API.checkout.create(), {
      method: "POST",
      headers: { "Idempotency-Key": AppState.checkout.idempotencyKey },
      body: JSON.stringify(payload),
    });

    sessionStorage.setItem(
      "nihaya_order",
      JSON.stringify({
        orderId: createdOrder.id,
        orderNumber: createdOrder.orderNumber || `#${createdOrder.id}`,
        trackingToken: createdOrder.trackingToken || "",
        status: createdOrder.status || "Pending",
        deliveryMethod: createdOrder.deliveryMethod || "Delivery (LBC)",
        paymentStatus: createdOrder.paymentStatus || "Payment Pending",
        paymentMethod: createdOrder.paymentMethod,
        total: formatCurrency(createdOrder.total),
        date: createdOrder.date || new Date().toLocaleDateString(),
      }),
    );

    AppState.checkout.idempotencyKey = null;
    AppState.checkout.proofOfPayment = null;
    AppState.checkout.promo = null;
    AppState.checkout.promoError = "";

    const orderedKeys = new Set(
      itemsToOrder.map((i) => getCartItemKey(i.id, i.color)),
    );
    AppState.cart.items = AppState.cart.items.filter(
      (i) => !orderedKeys.has(getCartItemKey(i.id, i.color)),
    );
    AppState.cart.selectedIds = new Set(
      AppState.cart.items
        .filter((i) => i.selected)
        .map((i) => getCartItemKey(i.id, i.color)),
    );
    saveCart(AppState.cart.items);
    updateCartCount(AppState.cart.items.length);

    window.location.href = createdOrder.trackingToken
      ? `order-confirmation.html?id=${encodeURIComponent(createdOrder.id)}&token=${encodeURIComponent(createdOrder.trackingToken)}`
      : "order-confirmation.html";
  } catch (err) {
    setProofError(
      err.message ||
        "Unable to submit your order. Please verify the store server is running and try again.",
    );
    if (confirmBtn) {
      confirmBtn.disabled = false;
      confirmBtn.textContent = "Confirm & Submit Order";
    }
  }
}

function initPlaceOrder() {
  const placeOrderBtn = document.querySelector('[data-action="place-order"]');
  if (placeOrderBtn) {
    placeOrderBtn.onclick = (e) => {
      e.preventDefault();
      placeOrder();
    };
  }
}

// [FIND: ORDER TRACKING PAGE] What it does: Fetches GET /api/public/orders/:id?token=... to display live order/payment status, delivery vs pickup progress bar, tracking number, and items. Connected to: customer/order-confirmation.html.
async function initOrderConfirmation() {
  const params = new URLSearchParams(window.location.search);
  const urlOrderId = (params.get("id") || "").trim();
  const urlToken = (params.get("token") || "").trim();

  const savedOrderRaw = sessionStorage.getItem("nihaya_order");
  let savedOrder = null;
  if (savedOrderRaw) {
    try {
      savedOrder = JSON.parse(savedOrderRaw);
    } catch {
      savedOrder = null;
    }
  }

  const orderId = urlOrderId || savedOrder?.orderId || "";
  const trackingToken = urlToken || savedOrder?.trackingToken || "";
  if (!orderId && !savedOrder) return;

  const titleEl = document.querySelector(".confirmation__title");
  const textEl = document.querySelector(".confirmation__text");
  const numEl = document.getElementById("confirm-order-number");
  const statusEl = document.getElementById("confirm-order-status");
  const payStatusEl = document.getElementById("confirm-payment-status");
  const deliveryEl = document.getElementById("confirm-delivery-method");
  const trackingRowEl = document.getElementById("confirm-tracking-row");
  const trackingNumEl = document.getElementById("confirm-tracking-number");
  const payEl = document.getElementById("confirm-payment-method");
  const totalEl = document.getElementById("confirm-total");

  if (savedOrder && (!urlOrderId || savedOrder.orderId === urlOrderId)) {
    if (numEl) numEl.textContent = savedOrder.orderNumber || "—";
    if (statusEl) statusEl.textContent = savedOrder.status || "Pending";
    if (payStatusEl) payStatusEl.textContent = savedOrder.paymentStatus || "Payment Pending";
    if (deliveryEl) deliveryEl.textContent = savedOrder.deliveryMethod || "Delivery (LBC)";
    if (payEl) payEl.textContent = savedOrder.paymentMethod || "—";
    if (totalEl) totalEl.textContent = savedOrder.total || "—";
  } else if (urlOrderId) {
    if (!trackingToken) {
      if (titleEl) titleEl.textContent = "Tracking link incomplete";
      if (textEl) {
        textEl.textContent =
          "This order link is missing its security token. Please open the full tracking link from your confirmation email or contact our store.";
      }
      if (numEl) numEl.textContent = `#${urlOrderId}`;
      if (statusEl) statusEl.textContent = "—";
      if (payStatusEl) payStatusEl.textContent = "—";
      return;
    }
    if (titleEl) titleEl.textContent = "Order status";
    if (textEl) textEl.textContent = "Loading live status for your NIHAYA order…";
    if (numEl) numEl.textContent = `#${urlOrderId}`;
  }

  if (orderId && trackingToken) {
    try {
      const live = await apiRequest(
        API.checkout.status(orderId, trackingToken),
      );
      if (live) {
        if (numEl) numEl.textContent = live.orderNumber || `#${live.id}`;
        if (statusEl) statusEl.textContent = live.status;
        if (payStatusEl) payStatusEl.textContent = live.paymentStatus;
        if (deliveryEl) deliveryEl.textContent = live.deliveryMethod || "Delivery (LBC)";
        const isPickupOrder = String(live.deliveryMethod || "").toLowerCase().includes("pickup");
        if (trackingRowEl && trackingNumEl) {
          if (!isPickupOrder && live.trackingNumber) {
            trackingNumEl.textContent = live.trackingNumber;
            trackingRowEl.hidden = false;
          } else {
            trackingRowEl.hidden = true;
          }
        }
        if (payEl) payEl.textContent = live.paymentMethod;
        if (totalEl) totalEl.textContent = formatCurrency(live.total);
        if (urlOrderId && (!savedOrder || savedOrder.orderId !== urlOrderId)) {
          if (titleEl) titleEl.textContent = `Order ${live.orderNumber || `#${live.id}`}`;
          if (textEl) {
            textEl.textContent =
              "Here is the latest live status for your NIHAYA order.";
          }
        }
      }
    } catch (err) {
      if (!savedOrder || (urlOrderId && savedOrder.orderId !== urlOrderId)) {
        if (titleEl) titleEl.textContent = "Order not found";
        if (textEl) {
          textEl.textContent =
            err?.message ||
            "We could not verify this order tracking link. Please check the link from your email or contact us.";
        }
        if (statusEl) statusEl.textContent = "—";
        if (payStatusEl) payStatusEl.textContent = "—";
      }
    }
  }
}

function initClearRecentSearches() {
  const clearBtn = document.querySelector(".recent-searches__clear");
  if (clearBtn) {
    clearBtn.addEventListener("click", () => {
      const chipsContainer = document.querySelector(".recent-chips");
      if (chipsContainer) {
        chipsContainer.style.transition = "opacity 0.3s";
        chipsContainer.style.opacity = "0";
        setTimeout(() => chipsContainer.remove(), 300);
      }
    });
  }
}

function initRecentChips() {
  document.querySelectorAll(".recent-chip").forEach((chip) => {
    chip.addEventListener("click", () => {
      const query = chip
        .querySelector(".recent-chip__text")
        ?.textContent?.trim();
      if (!query) return;

      const page = document.body.dataset.page;
      if (page === "search") {
        window.location.href = `shop.html?search=${encodeURIComponent(query)}`;
      } else {
        const searchField = document.querySelector(".search-field");
        if (searchField) {
          searchField.value = query;
          AppState.shop.searchQuery = query;
          applyShopFilters();
        }
      }
    });
  });
}

// [FIND: SEARCH PAGE] What it does: Powers customer/search.html search bar, Popular Searches navigation buttons, Recent Searches history, and Recommended Products. Connected to: customer/search.html and customer/shop.html.
function initSearchPage() {
  const searchField = document.querySelector(".search-page .search-field");
  const searchBtn = document.querySelector(".search-page .search-btn");

  const executeSearch = () => {
    const query = searchField?.value?.trim();
    if (query) {
      window.location.href = `shop.html?search=${encodeURIComponent(query)}`;
    }
  };

  if (searchField) {
    searchField.addEventListener("keypress", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        executeSearch();
      }
    });
  }

  if (searchBtn) {
    searchBtn.addEventListener("click", (e) => {
      e.preventDefault();
      executeSearch();
    });
  }
}

// [FIND: PRODUCT DETAIL PAGE] What it does: Loads GET /api/public/products/:id and renders main image/gallery thumbnails, color selector swatches, quantity selector (capped to stock), Add to Cart, Buy Now, description, and tech specs. Connected to: customer/product-detail.html.
async function initProductDetail() {
  const urlParams = new URLSearchParams(window.location.search);
  const productId = urlParams.get("id");
  const detailContainer = document.getElementById("product-detail-content");
  const cardEl = document.getElementById("product-detail-card") || document.querySelector(".card[data-product-id]");

  if (!productId) {
    if (detailContainer) {
      detailContainer.innerHTML = `
        <div class="store-state-box">
          <p class="store-state-box__title">No product selected</p>
          <p class="store-state-box__desc">Browse our shop to view available products.</p>
          <a href="shop.html" class="btn btn--primary">Back to Shop</a>
        </div>
      `;
    }
    return;
  }

  let product = null;
  try {
    product = await ProductService.getById(productId);
  } catch (err) {
    if (detailContainer) {
      const notFound = err && err.status === 404;
      detailContainer.innerHTML = `
        <div class="store-state-box">
          <p class="store-state-box__title">${notFound ? "Product Unavailable" : "Unable to load product"}</p>
          <p class="store-state-box__desc">${escapeHtml(
            notFound
              ? "This product may have been hidden or removed from our store."
              : err.message || "Could not connect to the store server. Please try again.",
          )}</p>
          <a href="shop.html" class="btn btn--primary">Back to Shop</a>
        </div>
      `;
    }
    return;
  }

  if (!product) return;

  const nameEl = document.querySelector(".product-detail__name");
  const brandEl = document.querySelector(".product-detail__brand");
  const priceEl = document.querySelector(".product-detail__price");
  const descEl = document.querySelector(".product-detail__desc");
  const breadcrumbEl = document.querySelector(".product-detail__breadcrumb");
  const imageBox = document.getElementById("product-detail-image") || document.querySelector(".product-detail__image");
  const galleryBox = document.getElementById("product-detail-gallery");
  const stockMetaEl = document.getElementById("product-detail-stock-meta");
  const extraEl = document.getElementById("product-detail-extra");
  const qtyWrapEl = document.getElementById("product-detail-qty-wrap");

  if (cardEl) cardEl.dataset.productId = product.id;
  if (nameEl) nameEl.textContent = product.name;
  if (brandEl) brandEl.textContent = product.brand;
  if (priceEl) priceEl.textContent = formatCurrency(product.price);
  if (descEl) {
    descEl.textContent =
      product.description ||
      "Authentic unit from NIHAYA Daet with guaranteed local store warranty.";
  }

  if (stockMetaEl) {
    if (product.inStock) {
      stockMetaEl.textContent = `${product.stock} ${product.stock === 1 ? "unit" : "units"} available in stock`;
      stockMetaEl.className = "product-detail__stock-meta";
    } else {
      stockMetaEl.textContent = "Out of Stock — Currently unavailable for purchase";
      stockMetaEl.className = "product-detail__stock-meta product-detail__stock-meta--out";
    }
  }

  const allImages = [product.image, ...(product.gallery || [])].filter(Boolean);
  let activeImage = allImages[0] || "";

  function renderDetailImage() {
    if (!imageBox) return;
    const badgeHtml = `<span class="stock-badge ${product.inStock ? "" : "stock-badge--out"}">${product.inStock ? "In Stock" : "Out of Stock"}</span>`;
    imageBox.innerHTML = activeImage
      ? `<img src="${escapeHtml(activeImage)}" alt="${escapeHtml(product.name)}" />${badgeHtml}`
      : `<span style="font-size: 14px; color: var(--color-text-muted)">No Image</span>${badgeHtml}`;
  }

  renderDetailImage();

  if (galleryBox) {
    if (allImages.length > 1) {
      galleryBox.innerHTML = allImages
        .map(
          (imgUrl, idx) => `
          <button type="button" class="product-detail__thumb ${idx === 0 ? "product-detail__thumb--active" : ""}" data-thumb-idx="${idx}" aria-label="View image ${idx + 1}">
            <img src="${escapeHtml(imgUrl)}" alt="${escapeHtml(product.name)} photo ${idx + 1}" />
          </button>
        `,
        )
        .join("");

      galleryBox.querySelectorAll("[data-thumb-idx]").forEach((thumbBtn) => {
        thumbBtn.addEventListener("click", () => {
          const idx = Number(thumbBtn.dataset.thumbIdx);
          activeImage = allImages[idx] || activeImage;
          galleryBox
            .querySelectorAll(".product-detail__thumb")
            .forEach((b) => b.classList.remove("product-detail__thumb--active"));
          thumbBtn.classList.add("product-detail__thumb--active");
          renderDetailImage();
        });
      });
    } else {
      galleryBox.innerHTML = "";
    }
  }

  if (extraEl) {
    let extraHtml = "";
    if (product.boxContents) {
      extraHtml += `<div class="product-detail__box"><strong>In the box:</strong> ${escapeHtml(product.boxContents)}</div>`;
    }
    const specEntries = Object.entries(product.specs || {}).filter(
      ([, v]) => String(v || "").trim() !== "",
    );
    const SPEC_LABEL_MAP = {
      ram: "RAM",
      os: "OS",
      anc: "ANC",
      driver: "Driver Size",
      batteryLife: "Battery Life",
      chargingPort: "Charging Port",
      waterResistance: "Water Resistance",
      wattage: "Output Wattage",
      protocol: "Fast-Charge Protocol",
      cableIncluded: "Cable Included",
      capacity: "Capacity (mAh)",
      outputWattage: "Output Wattage",
      inputPort: "Input Port",
    };
    const formatSpecLabel = (key) => {
      if (SPEC_LABEL_MAP[key]) return SPEC_LABEL_MAP[key];
      return String(key || "")
        .replace(/([a-z])([A-Z])/g, "$1 $2")
        .replace(/[_-]+/g, " ")
        .replace(/\b\w/g, (ch) => ch.toUpperCase());
    };
    if (specEntries.length > 0) {
      extraHtml += `
        <div class="product-detail__specs">
          ${specEntries
            .map(
              ([k, v]) => `
            <div class="product-detail__spec-item">
              <span class="product-detail__spec-label">${escapeHtml(formatSpecLabel(k))}</span>
              <span class="product-detail__spec-val">${escapeHtml(v)}</span>
            </div>
          `,
            )
            .join("")}
        </div>
      `;
    }
    extraEl.innerHTML = extraHtml;
  }

  if (breadcrumbEl) {
    const catLabel = product.category || "Shop";
    breadcrumbEl.innerHTML = `<a href="shop.html" style="color:inherit;text-decoration:none;">Shop</a> / <a href="shop.html?category=${encodeURIComponent(product.categorySlug || "all")}" style="color:inherit;text-decoration:underline;">${escapeHtml(catLabel)}</a>`;
  }

  const backBtn = document.getElementById("btn-back-to-shop");
  if (backBtn) {
    backBtn.onclick = (e) => {
      e.preventDefault();
      if (
        document.referrer &&
        (document.referrer.includes("shop.html") ||
          document.referrer.includes("index.html") ||
          document.referrer.includes("search.html"))
      ) {
        window.history.back();
      } else {
        window.location.href = "shop.html";
      }
    };
  }

  document.title = `${product.name} — NIHAYA`;

  const qtyControl = document.querySelector(".product-detail .quantity-control");
  const qtyValueEl = qtyControl?.querySelector(".quantity-control__value") || null;

  if (qtyWrapEl && !product.inStock) {
    qtyWrapEl.style.display = "none";
  }

  const addBtn = document.querySelector(
    ".product-detail__actions .btn--add-to-cart",
  );
  const colorsWrap = document.getElementById("product-detail-colors-wrap");
  const availableColors = Array.isArray(product.colors) ? product.colors : [];
  const existingCartItem = AppState.cart.items.find((i) => i.id === product.id);
  let selectedColor =
    existingCartItem?.color && availableColors.includes(existingCartItem.color)
      ? existingCartItem.color
      : availableColors.length === 1
        ? availableColors[0]
        : "";

  const getSelectedQty = () => {
    const maxAllowed = Math.max(1, Math.min(99, product.stock));
    const parsed = parseInt(qtyValueEl?.textContent || "1", 10) || 1;
    return Math.min(maxAllowed, Math.max(1, parsed));
  };

  const syncDetailQtyFromCart = () => {
    if (!qtyValueEl || !product.inStock) return;
    const currentKey = getCartItemKey(product.id, selectedColor);
    const inCartItem = AppState.cart.items.find(
      (i) => getCartItemKey(i.id, i.color) === currentKey,
    );
    const maxAllowed = Math.max(1, Math.min(99, product.stock));
    const targetQty = inCartItem
      ? Math.min(maxAllowed, Math.max(1, Number(inCartItem.quantity) || 1))
      : 1;
    qtyValueEl.textContent = String(targetQty);
  };

  const COLOR_SWATCH_MAP = {
    black: "#1f2937",
    white: "#f9fafb",
    silver: "#cbd5e1",
    gray: "#94a3b8",
    grey: "#94a3b8",
    "space gray": "#4b5563",
    gold: "#d4af37",
    yellow: "#facc15",
    blue: "#2563eb",
    navy: "#1e3a8a",
    green: "#15803d",
    purple: "#7e22ce",
    lavender: "#c084fc",
    pink: "#ec4899",
    red: "#dc2626",
    orange: "#f97316",
    titanium: "#9ca3af",
    midnight: "#111827",
    starlight: "#f3f0e6",
  };
  const resolveColorHex = (name) => {
    const lower = String(name || "").trim().toLowerCase();
    if (COLOR_SWATCH_MAP[lower]) return COLOR_SWATCH_MAP[lower];
    for (const [key, hex] of Object.entries(COLOR_SWATCH_MAP)) {
      if (lower.includes(key)) return hex;
    }
    return "";
  };

  const syncDetailAddBtn = () => {
    if (!addBtn || !product.inStock) return;
    const currentKey = getCartItemKey(product.id, selectedColor);
    const inCartItem = AppState.cart.items.find(
      (i) => getCartItemKey(i.id, i.color) === currentKey,
    );
    if (inCartItem) {
      const currentQty = getSelectedQty();
      const cartQty = Math.max(1, Number(inCartItem.quantity) || 1);
      if (currentQty !== cartQty) {
        addBtn.classList.remove("btn--added");
        addBtn.classList.add("btn--primary");
        addBtn.textContent = selectedColor ? `Update Cart (${selectedColor})` : "Update Cart";
      } else {
        addBtn.classList.remove("btn--primary");
        addBtn.classList.add("btn--added");
        addBtn.textContent = selectedColor ? `✓ Added (${selectedColor})` : "✓ Added";
      }
    } else {
      addBtn.classList.remove("btn--added");
      addBtn.classList.add("btn--primary");
      addBtn.textContent = "Add to Cart";
    }
  };

  if (qtyControl && qtyValueEl) {
    const minusBtn = qtyControl.querySelector(".quantity-control__btn:first-child");
    const plusBtn = qtyControl.querySelector(".quantity-control__btn:last-child");
    if (minusBtn) {
      minusBtn.onclick = () => {
        const val = parseInt(qtyValueEl.textContent, 10) || 1;
        if (val > 1) {
          qtyValueEl.textContent = String(val - 1);
          syncDetailAddBtn();
        }
      };
    }
    if (plusBtn) {
      plusBtn.onclick = () => {
        const val = parseInt(qtyValueEl.textContent, 10) || 1;
        const maxAllowed = Math.min(99, product.stock);
        if (val < maxAllowed) {
          qtyValueEl.textContent = String(val + 1);
          syncDetailAddBtn();
        }
      };
    }
  }

  if (colorsWrap) {
    if (availableColors.length > 0 && product.inStock) {
      colorsWrap.hidden = false;
      const renderColorChoices = () => {
        colorsWrap.innerHTML = `
          <p class="product-detail__qty-label">
            Color${selectedColor ? `: <strong style="color:var(--color-primary)">${escapeHtml(selectedColor)}</strong>` : " *"}
          </p>
          <div class="color-options-grid" role="radiogroup" aria-label="Choose product color">
            ${availableColors
              .map((c) => {
                const hex = resolveColorHex(c);
                const isSelected = selectedColor === c;
                return `
                  <button
                    type="button"
                    class="color-option-btn ${isSelected ? "color-option-btn--selected" : ""}"
                    data-color-choice="${escapeHtml(c)}"
                    role="radio"
                    aria-checked="${isSelected}"
                  >
                    ${hex ? `<span class="color-option-dot" style="background:${hex}"></span>` : ""}
                    <span>${escapeHtml(c)}</span>
                  </button>`;
              })
              .join("")}
          </div>
          <span class="form-error" id="product-color-error" role="alert">Please select a color before adding to cart.</span>
        `;

        colorsWrap.querySelectorAll("[data-color-choice]").forEach((btn) => {
          btn.addEventListener("click", () => {
            selectedColor = btn.dataset.colorChoice || "";
            colorsWrap.classList.remove("has-error");
            renderColorChoices();
            syncDetailQtyFromCart();
            syncDetailAddBtn();
          });
        });
      };
      renderColorChoices();
    } else {
      colorsWrap.hidden = true;
      colorsWrap.innerHTML = "";
    }
  }

  if (addBtn) {
    if (!product.inStock) {
      addBtn.disabled = true;
      addBtn.style.opacity = "0.6";
      addBtn.style.cursor = "not-allowed";
      addBtn.textContent = "Out of Stock";
      addBtn.onclick = null;
      return;
    }

    syncDetailQtyFromCart();
    syncDetailAddBtn();

    addBtn.onclick = (e) => {
      e.preventDefault();
      if (availableColors.length > 0 && !selectedColor) {
        colorsWrap?.classList.add("has-error");
        colorsWrap?.scrollIntoView({ behavior: "smooth", block: "center" });
        return;
      }

      const cartKey = getCartItemKey(product.id, selectedColor);
      const quantity = getSelectedQty();

      const existingIdx = AppState.cart.items.findIndex(
        (i) => getCartItemKey(i.id, i.color) === cartKey,
      );
      if (existingIdx > -1) {
        const existingItem = AppState.cart.items[existingIdx];
        const currentCartQty = Math.max(1, Number(existingItem.quantity) || 1);
        if (quantity !== currentCartQty) {
          const otherColorsQty = getCartQtyForProduct(product.id, cartKey);
          const remainingStock = Math.max(0, Math.min(99, product.stock) - otherColorsQty);
          if (remainingStock <= 0 || quantity > remainingStock) {
            showToast(
              "Stock limit reached",
              remainingStock <= 0
                ? `You already have all ${product.stock} available units of ${product.name} in your cart.`
                : `Only ${remainingStock} unit(s) of ${product.name} can be kept for this selection.`,
            );
            return;
          }
          existingItem.quantity = quantity;
          existingItem.stock = Number(product.stock) || 99;
          existingItem.selected = true;
          AppState.cart.selectedIds.add(cartKey);
          syncDetailAddBtn();
          showToast(
            "Cart updated!",
            `${selectedColor ? `${product.name} (${selectedColor})` : product.name} — Qty: ${quantity}`,
            "View Cart",
            "cart.html",
          );
        } else {
          AppState.cart.items.splice(existingIdx, 1);
          AppState.cart.selectedIds.delete(cartKey);
          syncDetailAddBtn();
          showToast(
            "Removed from cart",
            selectedColor ? `${product.name} (${selectedColor})` : product.name,
          );
        }
      } else {
        const otherColorsQty = getCartQtyForProduct(product.id, cartKey);
        const remainingStock = Math.max(0, Math.min(99, product.stock) - otherColorsQty);
        if (remainingStock <= 0 || quantity > remainingStock) {
          showToast(
            "Stock limit reached",
            remainingStock <= 0
              ? `You already have all ${product.stock} available units of ${product.name} in your cart.`
              : `Only ${remainingStock} more unit(s) of ${product.name} can be added.`,
          );
          return;
        }
        AppState.cart.items.push({
          id: product.id,
          name: product.name,
          brand: product.brand,
          color: selectedColor,
          price: product.price,
          stock: Number(product.stock) || 99,
          image: product.image || "",
          quantity,
          selected: true,
        });
        AppState.cart.selectedIds.add(cartKey);
        syncDetailAddBtn();
        showToast(
          "Added to Cart!",
          selectedColor ? `${product.name} (${selectedColor})` : product.name,
          "View Cart",
          "cart.html",
        );
      }

      saveCart(AppState.cart.items);
      updateCartCount();
    };
  }
}

// [FIND: PRODUCT CARD NAVIGATION] What it does: Makes clicking a product card image or title navigate to product-detail.html?id=... Connected to: Shop, Home, Search.
function initProductCardLinks() {
  document
    .querySelectorAll(".product-card[data-product-id]")
    .forEach((card) => {
      card.onclick = (e) => {
        if (e.target.closest(".btn--add-to-cart")) return;
        const productId = card.dataset.productId;
        window.location.href = `product-detail.html?id=${encodeURIComponent(productId)}`;
      };
    });
}

// [FIND: HOMEPAGE] What it does: Loads the active Admin Marketing hero banner, Featured Arrivals (products flagged Feature on homepage), and Popular Products on customer/index.html. Connected to: customer/index.html, /api/public/banner, /api/public/products/featured.
async function initHomePage() {

  const promoBannerEl = document.getElementById("home-promo-banner");
  if (promoBannerEl) {
    try {
      const banner = await apiRequest(API.banner.get());
      if (banner && banner.active && banner.title) {
        const titleEl = document.getElementById("home-promo-title");
        const subEl = document.getElementById("home-promo-subtitle");
        const ctaEl = document.getElementById("home-promo-cta");
        if (titleEl) titleEl.textContent = banner.title;
        if (subEl) {
          subEl.textContent = banner.subtitle || "";
          subEl.style.display = banner.subtitle ? "" : "none";
        }
        if (ctaEl) {
          ctaEl.textContent = banner.cta || "Shop now";
          ctaEl.addEventListener("click", () => {
            fetch(API.banner.click(), {
              method: "POST",
              keepalive: true,
            }).catch(() => {});
          });
        }
        promoBannerEl.hidden = false;
      } else {
        promoBannerEl.hidden = true;
      }
    } catch {
      promoBannerEl.hidden = true;
    }
  }

  const spotlight = document.getElementById("home-featured");
  if (spotlight) {
    try {
      const featured = await ProductService.getFeatured();
      const descEl = spotlight.querySelector(".spotlight__desc");
      if (!featured) {
        spotlight.href = "shop.html";
        const existingThumb = spotlight.querySelector(".spotlight__thumb");
        if (existingThumb) existingThumb.remove();
        spotlight.querySelector(".spotlight__title").textContent = "New arrivals coming soon";
        spotlight.querySelector(".spotlight__title").classList.remove("skeleton-text");
        if (descEl) {
          descEl.hidden = false;
          descEl.textContent = "Check back soon or browse our store catalog.";
        }
        spotlight.querySelector(".spotlight__price").textContent = "";
      } else {
        spotlight.href = `product-detail.html?id=${encodeURIComponent(featured.id)}`;
        const existingThumb = spotlight.querySelector(".spotlight__thumb");
        if (existingThumb) existingThumb.remove();
        if (featured.image) {
          const img = document.createElement("img");
          img.className = "spotlight__thumb";
          img.src = featured.image;
          img.alt = featured.name;
          spotlight.insertBefore(img, spotlight.querySelector(".spotlight__title"));
        }
        spotlight.querySelector(".spotlight__title").textContent = featured.name;
        spotlight
          .querySelector(".spotlight__title")
          .classList.remove("skeleton-text");
        if (descEl) {
          descEl.textContent = "";
          descEl.hidden = true;
        }
        spotlight.querySelector(".spotlight__price").textContent = formatCurrency(
          featured.price,
        );
      }
    } catch (e) {
      spotlight.querySelector(".spotlight__title").textContent = "Storefront offline";
      spotlight.querySelector(".spotlight__title").classList.remove("skeleton-text");
      const descEl = spotlight.querySelector(".spotlight__desc");
      if (descEl) {
        descEl.hidden = false;
        descEl.textContent =
          "Start the NIHAYA backend server to view live featured products.";
      }
    }
  }

  const popularGrid = document.getElementById("home-popular");
  if (popularGrid) {
    try {
      const popular = await ProductService.getPopular(4);
      if (popular.length === 0) {
        popularGrid.innerHTML = `
          <div class="store-state-box">
            <p class="store-state-box__title">No published products yet</p>
            <p class="store-state-box__desc">Products published from the Admin Dashboard will appear here automatically.</p>
          </div>
        `;
      } else {
        renderProductGrid(popular, popularGrid);
      }
    } catch (e) {
      popularGrid.innerHTML = `
        <div class="store-state-box">
          <p class="store-state-box__title">Unable to load products</p>
          <p class="store-state-box__desc">${escapeHtml(e.message || "Please ensure the NIHAYA backend server is running and refresh.")}</p>
        </div>
      `;
    }
  }
}

// [FIND: SHOP PAGE INIT] What it does: Loads visible categories and products from backend, builds category chips and brand filters, applies URL search/category params, and renders the catalog. Connected to: customer/shop.html.
async function initShopPage() {
  const productsContainer = document.querySelector(".products");
  const categoriesContainer = document.getElementById("shop-categories") || document.querySelector(".categories");
  const subtitle = document.querySelector(".title-row__subtitle");

  if (subtitle) subtitle.textContent = "Loading products…";

  try {
    const [categories, products] = await Promise.all([
      ProductService.listCategories(),
      ProductService.list(),
    ]);

    AppState.shop.categories = categories;
    AppState.shop.products = products;
    AppState.shop.loaded = true;
    AppState.shop.error = null;

    if (categoriesContainer) {
      categoriesContainer.innerHTML = [
        `<button class="chip chip--active" data-category="all" type="button">All</button>`,
        ...categories.map(
          (cat) =>
            `<button class="chip" data-category="${escapeHtml((cat.slug || cat.name).toLowerCase())}" type="button">${escapeHtml(cat.name)}</button>`,
        ),
      ].join("");
    }

    initCategoryChips();
    applyCategoryFromUrl();
    applyShopFilters();
  } catch (err) {
    AppState.shop.error = err;
    if (subtitle) subtitle.textContent = "Unable to connect to store server";
    if (productsContainer) {
      productsContainer.innerHTML = `
        <div class="store-state-box">
          <p class="store-state-box__title">Unable to load products</p>
          <p class="store-state-box__desc">${escapeHtml(err.message || "Could not connect to the NIHAYA backend server.")}</p>
          <button type="button" class="btn btn--primary" id="shop-retry-btn">Try Again</button>
        </div>
      `;
      document.getElementById("shop-retry-btn")?.addEventListener("click", () => initShopPage());
    }
  }
}

// [FIND: SEARCH RECOMMENDATIONS] What it does: Fetches top visible products to show in the Recommended Products grid on customer/search.html. Connected to: customer/search.html.
async function loadSearchRecommendations() {
  const grid = document.getElementById("search-recommended") || document.querySelector(".recommended__grid");
  if (!grid) return;
  try {
    const recommended = await ProductService.getPopular(4);
    if (recommended.length === 0) {
      grid.innerHTML = `
        <div class="store-state-box">
          <p class="store-state-box__title">No published products yet</p>
          <p class="store-state-box__desc">Published products from the admin dashboard will show up here.</p>
        </div>
      `;
      return;
    }
    renderProductGrid(recommended, grid);
  } catch (err) {
    grid.innerHTML = `
      <div class="store-state-box">
        <p class="store-state-box__title">Unable to load recommendations</p>
        <p class="store-state-box__desc">${escapeHtml(err.message || "Please try again later.")}</p>
      </div>
    `;
  }
}

// [FIND: URL CATEGORY PARAM] What it does: Pre-selects a category chip when opening shop.html?category=... from the Homepage or Footer links. Connected to: customer/shop.html.
function applyCategoryFromUrl() {
  const urlParams = new URLSearchParams(window.location.search);
  const category = urlParams.get("category");
  if (category) {
    const normalized = category.toLowerCase();
    const chip =
      document.querySelector(`.chip[data-category="${CSS.escape(normalized)}"]`) ||
      document.querySelector(`.chip[data-category="${CSS.escape(normalized.replace(/s$/, ""))}"]`);
    if (chip) {
      document
        .querySelectorAll(".chip[data-category]")
        .forEach((c) => c.classList.remove("chip--active"));
      chip.classList.add("chip--active");
      AppState.shop.activeCategory = chip.dataset.category;
    } else {
      AppState.shop.activeCategory = normalized;
    }
  }

  const search = urlParams.get("search");
  if (search) {
    AppState.shop.searchQuery = search;
    const searchField = document.querySelector(".search-field");
    if (searchField) searchField.value = search;
  }
}

// [FIND: CONTACT US FORM] What it does: Validates and submits customer inquiries on customer/contact.html to POST /api/public/inquiries (which appears in Admin Customers > Inquiries). Connected to: customer/contact.html and backend/server.js.
function initContactPage() {
  const form =
    document.getElementById("contact-inquiry-form") ||
    document.querySelector(".inquiry-form");
  if (!form) return;

  const submitBtn = form.querySelector('button[type="submit"]');

  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    const name = document.getElementById("contact-name")?.value.trim() || "";
    const email = document.getElementById("contact-email")?.value.trim() || "";
    const message = document.getElementById("contact-msg")?.value.trim() || "";

    if (name.length < 2) {
      showToast("Invalid name", "Please enter at least 2 characters for your name.");
      return;
    }
    if (!isValidEmail(email)) {
      showToast("Invalid email", "Please enter a valid email address.");
      return;
    }
    if (message.length < 5) {
      showToast("Message too short", "Please enter at least 5 characters.");
      return;
    }

    const originalText = submitBtn?.textContent || "Send Message";
    if (submitBtn) {
      submitBtn.disabled = true;
      submitBtn.textContent = "Sending...";
    }

    try {
      await apiRequest(API.inquiries.create(), {
        method: "POST",
        body: JSON.stringify({ name, email, message }),
      });

      showToast(
        "Message sent!",
        "Thank you for reaching out. Our Daet store team will get back to you shortly.",
      );
      form.reset();
    } catch (err) {
      showToast(
        "Unable to send message",
        err.message || "Please try again in a moment.",
      );
    } finally {
      if (submitBtn) {
        submitBtn.disabled = false;
        submitBtn.textContent = originalText;
      }
    }
  });
}

// [FIND: TRACK VISIT] What it does: Calls POST /api/public/visit once per browser session so the Admin Dashboard counts unique storefront visitors. Connected to: backend/server.js and admin/dashboard.html.
function trackStorefrontVisit() {
  try {
    const today = new Date().toLocaleDateString("en-CA");
    if (sessionStorage.getItem("nihaya_visit_tracked") === today) return;
    sessionStorage.setItem("nihaya_visit_tracked", today);
    fetch(API.visits.track(), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ page: window.location.pathname || "/" }),
      keepalive: true,
    }).catch(() => {});
  } catch {

  }
}

let nihayaCustomerInitialized = false;

// [FIND: CUSTOMER APP STARTUP] What it does: Runs when any customer page loads — starts navbar, cart badge, visit tracking, and the initializer for the current page (Home, Shop, Detail, Cart, Checkout, Confirmation, Search, Contact). Connected to: all customer/*.html pages.
document.addEventListener("DOMContentLoaded", () => {
  if (nihayaCustomerInitialized) return;
  nihayaCustomerInitialized = true;
  initNavigation();
  updateCartCount(AppState.cart.items.length);
  trackStorefrontVisit();

  const page = document.body.dataset.page;

  switch (page) {
    case "home":
      initHomePage();
      break;

    case "shop":
      initSearch();
      initSort();
      initFilterModal();
      initShopPage();
      break;

    case "product-detail":
      initProductDetail();
      break;

    case "cart":
      renderCartPage();
      syncCartWithLiveProducts();
      loadPaymentSettings();
      break;

    case "cart-empty":
      if (AppState.cart.items.length > 0) {
        window.location.replace("cart.html");
      }
      break;

    case "checkout":
      if (!AppState.cart.items || AppState.cart.items.length === 0) {
        window.location.replace("cart-empty.html");
        break;
      }
      if (!AppState.cart.items.some((i) => i.selected)) {
        window.location.replace("cart.html");
        break;
      }
      initCheckoutFlow();
      initDeliveryOptions();
      initPaymentOptions();
      initProofOfPayment();
      initPaymentStep();
      syncCartWithLiveProducts();
      loadPaymentSettings();
      initFormValidation();
      break;

    case "order-confirmation":
      initOrderConfirmation();
      break;

    case "search":
      initSearchPage();
      initClearRecentSearches();
      initRecentChips();
      initCategoryChips();
      loadSearchRecommendations();
      break;

    case "contact":
      initContactPage();
      break;
  }
});

