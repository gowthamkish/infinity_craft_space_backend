const test = require("node:test");
const assert = require("node:assert/strict");
const {
  esc, minPrice, maxPrice, priceText, breadcrumbSchema, itemListSchema,
  offerExtras, buildHomeFaq, buildCategoryFaq, blogPostingSchema,
  markdownToHtml, markdownToText,
} = require("../utils/aeo");
const { faqJsonLd } = require("../utils/productFaq");
const { isNoOriginPath } = require("../utils/noOriginPaths");

const SITE = "https://infinitycraftspace.com";
const sized = {
  name: "Jasmine String", price: 999, showStringSizePicker: true,
  stringSizes: [{ inches: 12, price: 499 }, { inches: 8, price: 299 }],
};

test("price helpers use the smallest size price, not the base price", () => {
  assert.equal(minPrice(sized), 299);
  assert.equal(maxPrice(sized), 499);
  assert.equal(priceText(sized), "From ₹299");
  assert.equal(priceText({ price: 750 }), "₹750");
  assert.equal(priceText({}), "");
});

test("esc neutralises HTML in stored content", () => {
  assert.equal(esc(`<script>alert("x")</script> & co`), "&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt; &amp; co");
  assert.equal(esc(null), "");
});

test("breadcrumb + ItemList use canonical /category/:slug style paths", () => {
  const bc = breadcrumbSchema(SITE, [
    { name: "Home", item: SITE },
    { name: "Hair Accessories & Clips", item: "/category/hair-accessories-and-clips" },
  ]);
  assert.equal(bc.itemListElement[1].position, 2);
  assert.equal(bc.itemListElement[1].item, `${SITE}/category/hair-accessories-and-clips`);
  const list = itemListSchema(SITE, [{ url: "/blog/hello", name: "Hello" }]);
  assert.equal(list.numberOfItems, 1);
  assert.equal(list.itemListElement[0].url, `${SITE}/blog/hello`);
});

test("offerExtras: verified return window + transit, no invented shipping cost", () => {
  const extras = offerExtras({ isCustomizable: false }, SITE);
  assert.equal(extras.itemCondition, "https://schema.org/NewCondition");
  assert.equal(extras.hasMerchantReturnPolicy.merchantReturnDays, 7);
  assert.equal(extras.hasMerchantReturnPolicy.applicableCountry, "IN");
  assert.equal(extras.hasMerchantReturnPolicy.merchantReturnLink, `${SITE}/return-policy`);
  assert.equal(extras.shippingDetails.shippingDestination.addressCountry, "IN");
  assert.deepEqual(
    [extras.shippingDetails.deliveryTime.transitTime.minValue, extras.shippingDetails.deliveryTime.transitTime.maxValue],
    [2, 10],
  );
  // Cost depends on weight/zone — must not be stated.
  assert.equal(extras.shippingDetails.shippingRate, undefined);
  assert.equal(extras.shippingDetails.deliveryTime.handlingTime, undefined);
  assert.equal(extras.priceValidUntil, undefined);
});

test("offerExtras: customisable products carry their processing days as handlingTime", () => {
  const extras = offerExtras({ isCustomizable: true, processingDaysMin: 5, processingDaysMax: 7 }, SITE);
  assert.deepEqual(
    [extras.shippingDetails.deliveryTime.handlingTime.minValue, extras.shippingDetails.deliveryTime.handlingTime.maxValue],
    [5, 7],
  );
  const defaults = offerExtras({ isCustomizable: true }, SITE);
  assert.deepEqual(
    [defaults.shippingDetails.deliveryTime.handlingTime.minValue, defaults.shippingDetails.deliveryTime.handlingTime.maxValue],
    [10, 12],
  );
});

test("home FAQ states only verified facts (no supplies, no free shipping)", () => {
  const faq = buildHomeFaq(["Jewellery", "Embroidery Hoops"]);
  const all = faq.map((f) => `${f.q} ${f.a}`).join("\n");
  assert.match(all, /handmade and customisable/);
  assert.match(all, /Jewellery, Embroidery Hoops/);
  assert.match(all, /rather than craft supplies/);
  assert.match(all, /across India/);
  assert.match(all, /2–10 business days/);
  assert.match(all, /within 7 days of delivery/);
  assert.match(all, /Guest checkout/);
  assert.match(all, /Razorpay/);
  assert.doesNotMatch(all, /free shipping/i);
  const schema = faqJsonLd(faq);
  assert.equal(schema["@type"], "FAQPage");
  assert.equal(schema.mainEntity.length, faq.length);
  assert.equal(schema.mainEntity[0].acceptedAnswer.text, faq[0].a);
});

test("category FAQ is generated from the category's real products", () => {
  const faq = buildCategoryFaq({ name: "Hair Accessories" }, [
    { ...sized, isCustomizable: true },
    { name: "Clip", price: 199 },
  ]);
  const all = faq.map((f) => f.a).join("\n");
  assert.match(all, /currently lists 2 Hair Accessories products/);
  assert.match(all, /range from ₹199 to ₹499/); // min size price, not base 999
  assert.match(all, /1 of the Hair Accessories listed is customisable/);
  assert.match(all, /within 7 days of delivery/);
  // Empty category: no invented count/price/custom claims.
  const empty = buildCategoryFaq({ name: "New" }, []);
  assert.equal(empty.length, 1);
  assert.doesNotMatch(empty[0].a, /₹/);
});

test("BlogPosting: Organization author, published/modified dates, canonical", () => {
  const schema = blogPostingSchema({
    title: "Making <b>hoops</b>", slug: "making-hoops", excerpt: "Behind the craft",
    content: "# Start\n\nSome **bold** text and [a link](/products).",
    coverImage: { url: "https://img.example/x.jpg" }, tags: ["embroidery"],
    publishedAt: new Date("2026-12-01T10:00:00Z"), updatedAt: new Date("2026-12-05T10:00:00Z"),
    createdAt: new Date("2026-11-30T10:00:00Z"),
  }, SITE, "Infinity Craft Space");
  assert.equal(schema["@type"], "BlogPosting");
  assert.equal(schema.author["@type"], "Organization");
  assert.equal(schema.publisher["@type"], "Organization");
  assert.equal(schema.datePublished, "2026-12-01T10:00:00.000Z");
  assert.equal(schema.dateModified, "2026-12-05T10:00:00.000Z");
  assert.equal(schema.url, `${SITE}/blog/making-hoops`);
  assert.equal(schema.mainEntityOfPage["@id"], `${SITE}/blog/making-hoops`);
  assert.match(schema.articleBody, /Some bold text and a link\./);
});

test("markdownToHtml escapes raw HTML and only links safe URLs", () => {
  const html = markdownToHtml(
    "# Title\n\n<script>alert(1)</script> and **bold**\n\n- one\n- two\n\n[ok](/products) [bad](javascript:alert(1))",
  );
  assert.match(html, /<h2>Title<\/h2>/);
  assert.match(html, /&lt;script&gt;/);
  assert.doesNotMatch(html, /<script>/);
  assert.match(html, /<strong>bold<\/strong>/);
  assert.match(html, /<ul><li>one<\/li><li>two<\/li><\/ul>/);
  assert.match(html, /<a href="\/products">ok<\/a>/);
  assert.doesNotMatch(html, /href="javascript:/);
  assert.equal(markdownToText("## Hi\n\n- **a**"), "Hi\na");
});

test("noOriginPaths allows every prerender endpoint, GET/HEAD only", () => {
  for (const p of [
    "/prerender/home", "/prerender/products", "/prerender/category/jewellery",
    "/prerender/product/mullai-string", "/prerender/blog", "/prerender/blog/hello-world",
  ]) {
    assert.equal(isNoOriginPath("GET", p), true, p);
    assert.equal(isNoOriginPath("HEAD", p), true, p);
    assert.equal(isNoOriginPath("POST", p), false, p);
  }
  assert.equal(isNoOriginPath("GET", "/prerender/blog/a/b"), false);
  assert.equal(isNoOriginPath("GET", "/prerender/admin"), false);
  assert.equal(isNoOriginPath("GET", "/api/products"), false);
});
