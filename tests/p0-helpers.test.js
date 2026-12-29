const { test } = require("node:test");
const assert = require("node:assert/strict");

const {
  RETURN_WINDOW_DAYS,
  daysSinceDelivery,
  isWithinReturnWindow,
} = require("../utils/returnsWindow");
const { parseProductListQuery } = require("../utils/productListQuery");
const { ratingCountersFromStats } = require("../utils/productRatings");
const { discountFor } = require("../utils/coupons");
const {
  isValidPincode,
  resolveZone,
  addBusinessDays,
  estimateDelivery,
} = require("../utils/deliveryCalculator");
const { validateBase64Image } = require("../config/cloudinary");

// ── Returns window (advertised as 7 days) ────────────────────────────────────
test("return window is 7 days, inclusive", () => {
  const delivered = new Date("2026-12-01T10:00:00Z");
  assert.equal(RETURN_WINDOW_DAYS, 7);
  assert.equal(daysSinceDelivery(delivered, delivered.getTime()), 0);
  assert.equal(isWithinReturnWindow(delivered, delivered.getTime() + 7 * 86400000), true);
  assert.equal(isWithinReturnWindow(delivered, delivered.getTime() + 8 * 86400000), false);
  assert.equal(isWithinReturnWindow("not-a-date"), false);
});

// ── Product list query parsing ───────────────────────────────────────────────
test("customizable filter is applied and part of the cache key", () => {
  const plain = parseProductListQuery({});
  const custom = parseProductListQuery({ customizable: "true" });
  assert.equal(plain.filter.isCustomizable, undefined);
  assert.equal(custom.filter.isCustomizable, true);
  assert.notEqual(plain.cacheKey, custom.cacheKey);
  assert.equal(parseProductListQuery({ customizable: "false" }).filter.isCustomizable, false);
});

test("sort is allow-listed with friendly aliases", () => {
  assert.deepEqual(parseProductListQuery({ sort: "price-low-high" }).sort, { price: 1 });
  assert.deepEqual(parseProductListQuery({ sort: "-price" }).sort, { price: -1 });
  assert.deepEqual(parseProductListQuery({ sort: "name-asc" }).sort, { name: 1 });
  // Arbitrary/internal fields must not reach Mongoose.
  assert.deepEqual(parseProductListQuery({ sort: "embedding" }).sort, { createdAt: -1 });
  assert.deepEqual(parseProductListQuery({ sort: { $where: "1" } }).sort, { createdAt: -1 });
});

test("price bounds are validated and search is not cached", () => {
  const q = parseProductListQuery({ minPrice: "100", maxPrice: "abc", search: "  kundan  " });
  assert.deepEqual(q.filter.price, { $gte: 100 });
  assert.deepEqual(q.filter.$text, { $search: "kundan" });
  assert.equal(q.cacheKey, null);
  assert.equal(parseProductListQuery({ page: "-3", limit: "5000" }).pageNum, 1);
  assert.equal(parseProductListQuery({ page: "-3", limit: "5000" }).limitNum, 100);
});

// ── Rating counters ──────────────────────────────────────────────────────────
test("rating counters round and zero out", () => {
  assert.deepEqual(ratingCountersFromStats({ averageRating: 4.26, reviewCount: 7 }),
    { averageRating: 4.3, ratingCount: 7 });
  assert.deepEqual(ratingCountersFromStats({ averageRating: 0, reviewCount: 0 }),
    { averageRating: 0, ratingCount: 0 });
  assert.deepEqual(ratingCountersFromStats(null), { averageRating: 0, ratingCount: 0 });
});

// ── Coupons ──────────────────────────────────────────────────────────────────
test("coupon discount respects caps and subtotal", () => {
  assert.equal(discountFor({ discountType: "percentage", discountValue: 10 }, 1000), 100);
  assert.equal(
    discountFor({ discountType: "percentage", discountValue: 50, maxDiscount: 200 }, 1000),
    200,
  );
  assert.equal(discountFor({ discountType: "fixed", discountValue: 500 }, 300), 300);
  assert.equal(discountFor({ discountType: "fixed", discountValue: -5 }, 300), 0);
});

// ── Delivery estimation ──────────────────────────────────────────────────────
test("pincode validation and zone resolution", () => {
  assert.equal(isValidPincode("560001"), true);
  assert.equal(isValidPincode("060001"), false);
  assert.equal(isValidPincode("56001"), false);
  assert.equal(resolveZone("560001").state, "KA");
  assert.equal(estimateDelivery("560001", {}).success, true);
  assert.equal(estimateDelivery("123", {}).success, false);
});

test("business days skip Sundays", () => {
  // Sat 19 Dec 2026 + 1 business day = Mon 21 Dec 2026 (Sun skipped).
  const result = addBusinessDays(new Date(2026, 11, 19), 1);
  assert.equal(result.getDay(), 1);
  assert.equal(result.getDate(), 21);
});

// ── Base64 image validation ──────────────────────────────────────────────────
test("base64 image validation accepts images and rejects other types", () => {
  const png = `data:image/png;base64,${Buffer.concat([Buffer.from([0x89,0x50,0x4e,0x47]), Buffer.alloc(300)]).toString("base64")}`;
  const ok = validateBase64Image(png);
  assert.equal(ok.mime, "image/png");
  assert.ok(ok.bytes > 0 && ok.bytes < 1024);
  assert.throws(() => validateBase64Image(`data:text/html;base64,${"A".repeat(400)}`),
    /Unsupported image type/);
  assert.throws(() => validateBase64Image("not base64 !!!"), /Invalid image data/);
  assert.throws(() => validateBase64Image(""), /Invalid image data/);
});
