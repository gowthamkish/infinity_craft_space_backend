const test = require("node:test");
const assert = require("node:assert/strict");
const {
  isObjectIdString,
  productLookupQuery,
  resolveProduct,
  PRODUCT_NOT_FOUND,
} = require("../utils/resolveProduct");

// Regression: review submission from a slug PDP URL crashed with
// 'Cast to ObjectId failed for value "mullai-string-with-clip-ec173"'
// because review/Q&A/etc endpoints assumed product refs are ObjectIds.

const OID = "507f1f77bcf86cd799439011";
const SLUG = "mullai-string-with-clip-ec173";

// Fake Product model capturing the query resolveProduct builds.
function fakeModel(docs) {
  const calls = [];
  return {
    calls,
    findOne(query) {
      calls.push(query);
      const doc = docs.find(
        (d) =>
          (query._id && String(d._id) === query._id) ||
          (query.slug && d.slug === query.slug),
      );
      return {
        select() { return this; },
        lean: async () => doc || null,
      };
    },
  };
}

test("productLookupQuery: ObjectId stays _id, slug stays slug", () => {
  assert.deepEqual(productLookupQuery(OID), { _id: OID });
  assert.deepEqual(productLookupQuery(SLUG), { slug: SLUG });
  assert.deepEqual(productLookupQuery(`  ${SLUG}  `), { slug: SLUG });
  assert.equal(productLookupQuery(""), null);
  assert.equal(productLookupQuery(null), null);
  assert.equal(productLookupQuery(undefined), null);
  // 12-char strings are "valid" to mongoose.Types.ObjectId.isValid but are
  // not ObjectIds — they must be treated as slugs, not cast.
  assert.equal(isObjectIdString("abcdefghijkl"), false);
  assert.deepEqual(productLookupQuery("abcdefghijkl"), { slug: "abcdefghijkl" });
});

test("resolveProduct: slug review ref resolves to the real ObjectId", async () => {
  const model = fakeModel([{ _id: OID, slug: SLUG }]);
  const product = await resolveProduct(SLUG, { model });
  assert.equal(String(product._id), OID);
  assert.deepEqual(model.calls, [{ slug: SLUG }]);
});

test("resolveProduct: ObjectId ref still works unchanged", async () => {
  const model = fakeModel([{ _id: OID, slug: SLUG }]);
  const product = await resolveProduct(OID, { model });
  assert.equal(String(product._id), OID);
  assert.deepEqual(model.calls, [{ _id: OID }]);
});

test("resolveProduct: unknown slug/id resolves null -> friendly 404, no cast error", async () => {
  const model = fakeModel([{ _id: OID, slug: SLUG }]);
  assert.equal(await resolveProduct("no-such-product-xyz", { model }), null);
  assert.equal(await resolveProduct("507f1f77bcf86cd799439999", { model }), null);
  assert.equal(await resolveProduct("", { model }), null);
  assert.equal(await resolveProduct(null, { model }), null);
  assert.deepEqual(PRODUCT_NOT_FOUND, { success: false, error: "Product not found" });
  assert.ok(!/Cast to ObjectId/.test(PRODUCT_NOT_FOUND.error));
});
