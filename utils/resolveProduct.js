// Product references arrive as either a Mongo ObjectId (cart, wishlist,
// admin) or the SEO slug (canonical /product/:slug URLs — the PDP passes its
// route param straight to reviews/Q&A/recommendations). Every endpoint that
// takes a product reference must accept both; assuming ObjectId made review
// submission crash with a raw Mongoose CastError for slug URLs.

const OBJECT_ID_RE = /^[a-f\d]{24}$/i;

const isObjectIdString = (value) =>
  typeof value === "string" && OBJECT_ID_RE.test(value.trim());

// Query that finds a product by ObjectId or slug, or null when the reference
// cannot possibly match (empty / non-string) so callers can 404 friendly
// instead of letting Mongoose throw a cast error.
function productLookupQuery(value) {
  if (value == null) return null;
  const ref = String(value).trim();
  if (!ref) return null;
  return isObjectIdString(ref) ? { _id: ref } : { slug: ref };
}

// Resolve a slug-or-ObjectId reference to the product document (lean), or
// null when not found. `select` limits fields; default is _id only, which is
// all most callers need to key their own queries by the real ObjectId.
async function resolveProduct(value, { select = "_id", model } = {}) {
  const query = productLookupQuery(value);
  if (!query) return null;
  const Product = model || require("../models/Product");
  let q = Product.findOne(query);
  if (select) q = q.select(select);
  return q.lean();
}

const PRODUCT_NOT_FOUND = { success: false, error: "Product not found" };

module.exports = { isObjectIdString, productLookupQuery, resolveProduct, PRODUCT_NOT_FOUND };
