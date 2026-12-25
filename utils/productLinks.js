/**
 * Dead internal product-link guard.
 *
 * There is no banner/home-content model in this backend — the home hero and
 * festival banner are frontend code, and the only admin-editable content
 * that can carry an internal /product/<slug-or-id> link is a blog post
 * (Markdown body). A stale link such as /product/crochet-bouquet (no such
 * product slug — verified live: GET /api/products/crochet-bouquet → 404)
 * sends customers to a "Product not found" page, so admin saves that
 * introduce one are rejected with a clear message instead.
 */
const mongoose = require("mongoose");
const Product = require("../models/Product");

// Matches /product/<slug-or-id> in Markdown links, hrefs and bare text.
// Stops at whitespace, quotes, brackets and query/fragment separators.
const PRODUCT_LINK_RE = /\/product\/([A-Za-z0-9][A-Za-z0-9_-]*)/g;

/** Unique product keys (slug or ObjectId) linked from a block of text. */
function extractProductLinkKeys(text) {
  if (typeof text !== "string" || !text) return [];
  const keys = new Set();
  for (const match of text.matchAll(PRODUCT_LINK_RE)) keys.add(match[1]);
  return [...keys];
}

/**
 * Returns the linked keys that do NOT resolve to an active (storefront-
 * visible) product, as full "/product/<key>" paths for error messages.
 */
async function findDeadProductLinks(text) {
  const keys = extractProductLinkKeys(text);
  if (!keys.length) return [];

  const ids = keys.filter((k) => mongoose.Types.ObjectId.isValid(k));
  const slugs = keys.filter((k) => !mongoose.Types.ObjectId.isValid(k));
  const or = [];
  if (slugs.length) or.push({ slug: { $in: slugs } });
  if (ids.length) or.push({ _id: { $in: ids } });

  const found = await Product.find({ isActive: { $ne: false }, $or: or })
    .select("_id slug")
    .lean();
  const live = new Set();
  for (const p of found) {
    live.add(String(p._id));
    if (p.slug) live.add(p.slug);
  }
  return keys.filter((k) => !live.has(k)).map((k) => `/product/${k}`);
}

module.exports = { extractProductLinkKeys, findDeadProductLinks };
