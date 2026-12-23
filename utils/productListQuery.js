// Pure parsing for GET /api/products query params, kept separate from the
// controller so the filter/sort allow-list can be unit-tested without a DB.

// Only these sorts may reach Mongoose. Anything else falls back to newest
// first, so a client can never sort by an arbitrary (e.g. internal) field.
// Friendly aliases match the storefront's sort options.
const SORT_OPTIONS = {
  "-createdAt": { createdAt: -1 },
  createdAt: { createdAt: 1 },
  newest: { createdAt: -1 },
  oldest: { createdAt: 1 },
  price: { price: 1 },
  "-price": { price: -1 },
  "price-low-high": { price: 1 },
  "price-high-low": { price: -1 },
  name: { name: 1 },
  "-name": { name: -1 },
  "name-asc": { name: 1 },
  "name-desc": { name: -1 },
  averageRating: { averageRating: 1 },
  "-averageRating": { averageRating: -1 },
  rating: { averageRating: 1 },
  "-rating": { averageRating: -1 },
  popular: { averageRating: -1, ratingCount: -1 },
};
const DEFAULT_SORT = "-createdAt";

function parsePrice(value) {
  if (value === undefined || value === null || value === "") return null;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

/**
 * @param {object} query req.query
 * @returns {{filter:object, sort:object, sortKey:string, pageNum:number,
 *            limitNum:number, search:string, cacheKey:string|null}}
 */
function parseProductListQuery(query = {}) {
  const {
    page = 1,
    limit = 24,
    sort = DEFAULT_SORT,
    category,
    subCategory,
    minPrice,
    maxPrice,
    search,
    inStock,
    customizable,
  } = query;

  const filter = { isActive: { $ne: false } };
  if (category) filter.category = String(category);
  if (subCategory) filter.subCategory = String(subCategory);

  const min = parsePrice(minPrice);
  const max = parsePrice(maxPrice);
  if (min !== null || max !== null) {
    filter.price = {};
    if (min !== null) filter.price.$gte = min;
    if (max !== null) filter.price.$lte = max;
  }

  if (inStock === "true" || inStock === true) {
    filter.$or = [{ trackInventory: false }, { stock: { $gt: 0 } }];
  }
  if (customizable === "true" || customizable === true) {
    filter.isCustomizable = true;
  } else if (customizable === "false" || customizable === false) {
    filter.isCustomizable = false;
  }

  const searchTerm = typeof search === "string" ? search.trim().slice(0, 100) : "";
  if (searchTerm) filter.$text = { $search: searchTerm };

  const sortKey = Object.prototype.hasOwnProperty.call(SORT_OPTIONS, sort)
    ? sort
    : DEFAULT_SORT;

  const pageNum = Math.max(1, parseInt(page, 10) || 1);
  const limitNum = Math.min(100, Math.max(1, parseInt(limit, 10) || 24));

  // Searches are not cached: too many different terms to be worth keeping.
  const cacheKey = searchTerm
    ? null
    : JSON.stringify([
        pageNum,
        limitNum,
        sortKey,
        category || null,
        subCategory || null,
        min,
        max,
        inStock || null,
        customizable === undefined ? null : String(customizable),
      ]);

  return {
    filter,
    sort: SORT_OPTIONS[sortKey],
    sortKey,
    pageNum,
    limitNum,
    search: searchTerm,
    cacheKey,
  };
}

module.exports = { parseProductListQuery, SORT_OPTIONS, DEFAULT_SORT };
