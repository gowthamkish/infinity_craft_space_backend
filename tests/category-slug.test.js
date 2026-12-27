const test = require("node:test");
const assert = require("node:assert/strict");
const { slugifyCategory, categoryPath, categorySitemapPages } = require("../utils/categorySlug");

test("slugifyCategory matches the frontend algorithm", () => {
  assert.equal(slugifyCategory("Embroidery Hoops"), "embroidery-hoops");
  assert.equal(slugifyCategory("Hair Accessories & Clips"), "hair-accessories-and-clips");
  assert.equal(slugifyCategory("  Potli  Bags! "), "potli-bags");
  assert.equal(slugifyCategory(""), "");
  assert.equal(categoryPath("Keychains"), "/category/keychains");
  assert.equal(categoryPath(""), null);
});

test("categorySitemapPages: active only, deduped, lastmod from updatedAt", () => {
  const pages = categorySitemapPages([
    { name: "Jewellery", isActive: true, updatedAt: new Date("2026-12-01T10:00:00Z") },
    { name: "Jewellery", isActive: true },
    { name: "Retired", isActive: false },
    { name: "", isActive: true },
    null,
  ]);
  assert.equal(pages.length, 1);
  assert.equal(pages[0].loc, "/category/jewellery");
  assert.equal(pages[0].lastmod, "2026-12-01");
  assert.equal(pages[0].priority, "0.7");
});
