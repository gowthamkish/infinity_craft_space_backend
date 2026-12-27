const { test } = require("node:test");
const assert = require("node:assert/strict");

const {
  buildKeywords,
  buildMetaDescription,
  buildDescriptionDraft,
  effectiveMetaDescription,
  effectiveKeywords,
  wordCount,
} = require("../utils/seoFallback");
const { planBulkFix } = require("../services/seoBulkFix");
const { productIssues, DYNAMIC_SITEMAP_FIX, PAGESPEED_SETUP_FIX } = require("../services/seoAudit");
const sitemap = require("../routes/sitemap");

const bangles = {
  _id: "64b000000000000000000001",
  name: "Kundan Thread Bangles",
  slug: "kundan-thread-bangles-00001",
  category: "Bangles",
  subCategory: "Thread Bangles",
  tags: ["kundan", "wedding jewellery"],
  colors: [{ name: "Purple" }, { name: "Maroon" }],
  isCustomizable: true,
  description: "Pretty bangles.",
  images: [{ url: "https://img.example/1.jpg" }],
};

// ── Keywords ─────────────────────────────────────────────────────────────────
test("keywords: 6–10 lowercase unique phrases from name/category/tags/colours", () => {
  const kw = buildKeywords(bangles);
  assert.ok(kw.length >= 6 && kw.length <= 10, `got ${kw.length}`);
  assert.equal(new Set(kw).size, kw.length);
  assert.ok(kw.every((k) => k === k.toLowerCase() && k.length <= 60));
  assert.ok(kw.includes("kundan thread bangles"));
  assert.ok(kw.includes("kundan thread bangles online"));
  assert.ok(kw.includes("purple kundan thread bangles"));
  assert.ok(kw.some((k) => k.includes("thread bangles")));
  assert.ok(kw.includes("kundan") || kw.includes("wedding jewellery"));
});

test("keywords: bare product still reaches 6, colour not duplicated", () => {
  assert.ok(buildKeywords({ name: "Mug", category: "Kitchen" }).length >= 6);
  const kw = buildKeywords({ name: "Purple Bangles", category: "Bangles", colors: [{ name: "Purple" }] });
  assert.ok(!kw.some((k) => k.includes("purple purple")), kw.join(", "));
  assert.ok(buildKeywords({ name: "Solo" }).length >= 6);
});

// ── Meta description ─────────────────────────────────────────────────────────
test("meta: composed summary is 120–155 chars with the shop line", () => {
  const meta = buildMetaDescription(bangles);
  assert.ok(meta.length >= 120 && meta.length <= 155, `${meta.length}: ${meta}`);
  assert.match(meta, /Shop Kundan Thread Bangles at Infinity Craft Space, delivered across India\./);
});

test("meta: length holds for missing, thin, long and bare products", () => {
  const cases = [
    { name: "Mug", category: "Kitchen" },
    { name: "Mug", category: "Kitchen", description: "" },
    { name: "Resin Coaster", category: "Home Decor", description: "Nice." },
    {
      name: "Resin Coaster Set",
      category: "Home Decor",
      subCategory: "Coasters",
      description:
        "Resin coasters with dried flowers sealed inside each piece, sold as a set of four for tea cups, coffee mugs and glasses at home or in the office every day.",
    },
    { name: "A Very Long Product Name With Many Descriptive Words For Search Engines", category: "Jewellery", description: "word ".repeat(80) },
  ];
  for (const p of cases) {
    const meta = buildMetaDescription(p);
    assert.ok(meta.length <= 155, `${meta.length}: ${meta}`);
    assert.ok(meta.length >= 120, `${meta.length}: ${meta}`);
    assert.ok(!/\s{2,}/.test(meta));
  }
});

test("meta: unique per product even with identical descriptions", () => {
  const shared = "Identical description text that is long enough to be used as the summary for both of these products in search results.";
  const a = buildMetaDescription({ name: "Red Bangles", category: "Bangles", description: shared });
  const b = buildMetaDescription({ name: "Blue Bangles", category: "Bangles", description: shared });
  assert.notEqual(a, b);
  assert.match(a, /Red Bangles/);
  assert.match(b, /Blue Bangles/);
  // Truncation happens at a word boundary and ends cleanly.
  const long = buildMetaDescription({ name: "Thing", category: "Cat", description: "alpha ".repeat(60) });
  assert.ok(long.length <= 155 && long.endsWith(".") && !long.includes("alph."));
});

test("effective meta/keywords: stored values win, short stored meta is replaced", () => {
  const stored = "A stored summary that is comfortably over fifty characters long for search results.";
  assert.equal(effectiveMetaDescription({ ...bangles, seoDescription: stored }), stored);
  assert.notEqual(effectiveMetaDescription({ ...bangles, seoDescription: "too short" }), "too short");
  assert.ok(effectiveMetaDescription({ ...bangles, seoDescription: "too short" }).length >= 120);

  const kw = effectiveKeywords({ ...bangles, seoKeywords: ["My Phrase"] });
  assert.equal(kw[0], "my phrase");
  assert.ok(kw.length >= 6 && kw.length <= 10);
  const full = effectiveKeywords({ ...bangles, seoKeywords: ["a one", "b two", "c three", "d four", "e five", "f six", "g seven"] });
  assert.deepEqual(full, ["a one", "b two", "c three", "d four", "e five", "f six", "g seven"]);
});

// ── Description draft ────────────────────────────────────────────────────────
test("draft: 40+ words, thin text preserved at start, no invented facts", () => {
  const draft = buildDescriptionDraft(bangles);
  assert.ok(wordCount(draft) >= 40, `${wordCount(draft)} words`);
  assert.ok(draft.startsWith("Pretty bangles."));
  assert.match(draft, /Purple/);
  assert.match(draft, /customised/i);
  assert.ok(!/\b(gold|silver|silk|diamond|premium|best)\b/i.test(draft));

  const bare = buildDescriptionDraft({ name: "Mug", category: "Kitchen" });
  assert.ok(wordCount(bare) >= 40, `${wordCount(bare)} words: ${bare}`);

  const longExisting = "word ".repeat(45).trim();
  assert.equal(buildDescriptionDraft({ name: "X", category: "Y", description: longExisting }), longExisting);
});

// ── Bulk fix plan ────────────────────────────────────────────────────────────
const stored = {
  _id: "64b000000000000000000002",
  name: "Stored Product",
  slug: "stored-product",
  category: "Bangles",
  subCategory: "Thread Bangles",
  description: "A complete description with more than twenty words in it so it is not thin at all and should be left completely alone by the bulk fix.",
  seoDescription: "A stored summary that is comfortably over fifty characters long for search results.",
  seoKeywords: ["already set"],
  images: [{ url: "https://img.example/a.jpg" }, { url: "https://img.example/b.jpg" }],
};
const empty = { ...bangles, seoDescription: "", seoKeywords: [] };
const shortMeta = {
  _id: "64b000000000000000000003",
  name: "Short Meta",
  slug: "short-meta",
  category: "Decor",
  subCategory: "Coasters",
  description: stored.description,
  seoDescription: "short",
  seoKeywords: ["set"],
  images: [{ url: "https://img.example/c.jpg" }, { url: "https://img.example/d.jpg" }],
};

test("plan: fills only empty keywords and empty/short meta", () => {
  const report = planBulkFix([stored, empty, shortMeta]);
  assert.equal(report.dryRun, true);
  assert.equal(report.applied, false);
  assert.equal(report.counts.totalProducts, 3);
  assert.equal(report.counts.keywordsToFill, 1);
  assert.equal(report.counts.metaDescriptionsToFill, 2);
  assert.equal(report.counts.descriptionsToFill, 0);
  const byId = Object.fromEntries(report.changes.map((c) => [c.id, c]));
  assert.equal(byId[stored._id], undefined, "fully-stored product untouched");
  assert.deepEqual(byId[empty._id].fieldNames.sort(), ["seoDescription", "seoKeywords"]);
  assert.ok(byId[empty._id].fields.seoKeywords.length >= 6);
  assert.ok(byId[empty._id].fields.seoDescription.length >= 120);
  assert.deepEqual(byId[shortMeta._id].fieldNames, ["seoDescription"]);
});

test("plan: descriptions written only when opted in and empty — thin never overwritten", () => {
  const noDesc = { ...empty, _id: "64b000000000000000000004", name: "No Desc", slug: "no-desc", description: "" };
  const thin = { ...empty, _id: "64b000000000000000000005", name: "Thin Desc", slug: "thin-desc", description: "Pretty bangles for weddings." };

  const preview = planBulkFix([noDesc, thin]);
  assert.equal(preview.counts.descriptionsToFill, 0);
  assert.equal(preview.counts.noDescriptions, 1);
  assert.equal(preview.counts.thinDescriptions, 1);
  assert.ok(preview.descriptionDrafts.every((d) => wordCount(d.draft) >= 40 && d.willApply === false));

  const applying = planBulkFix([noDesc, thin], { dryRun: false, applyDescriptions: true });
  assert.equal(applying.counts.descriptionsToFill, 1);
  const byId = Object.fromEntries(applying.changes.map((c) => [c.id, c]));
  assert.ok(byId[noDesc._id].fields.description);
  assert.equal(byId[thin._id].fields.description, undefined, "thin existing text must not be overwritten");
  assert.equal(applying.descriptionDrafts.find((d) => d.id === thin._id).willApply, false);
  assert.equal(applying.descriptionDrafts.find((d) => d.id === noDesc._id).willApply, true);
});

test("plan: duplicate names/descriptions and single photo are reported with suggestions", () => {
  const dupDesc = "The same long description used on two different products in the catalogue for testing duplicate detection logic here.";
  const products = [
    { _id: "id1", name: "Twin Bangles", slug: "twin-bangles-1", category: "Bangles", subCategory: "Thread Bangles", description: dupDesc, seoDescription: stored.seoDescription, seoKeywords: ["x"], images: [{ url: "u1" }] },
    { _id: "id2", name: "Twin Bangles", slug: "twin-bangles-2", category: "Bangles", subCategory: "Kundan Bangles", description: dupDesc, seoDescription: stored.seoDescription, seoKeywords: ["x"], images: [{ url: "u1" }, { url: "u2" }] },
  ];
  const report = planBulkFix(products);
  assert.equal(report.counts.duplicateNameGroups, 1);
  assert.equal(report.counts.duplicateDescriptionGroups, 1);
  assert.equal(report.counts.singlePhoto, 1);
  assert.equal(report.singlePhoto[0].id, "id1");

  const [dupName] = report.duplicateNames;
  assert.equal(dupName.name, "Twin Bangles");
  assert.deepEqual(dupName.products.map((p) => p.slug), ["twin-bangles-1", "twin-bangles-2"]);
  assert.match(dupName.suggestion, /slug\/URL/);
  assert.notEqual(dupName.products[0].suggestedName, dupName.products[1].suggestedName);
  assert.match(dupName.products[1].suggestedName, /Kundan Bangles/);

  const [dupDescription] = report.duplicateDescriptions;
  assert.equal(dupDescription.products.length, 2);
  assert.ok(dupDescription.products.every((p) => wordCount(p.suggestedDescription) >= 40));
  assert.notEqual(dupDescription.products[0].suggestedDescription, dupDescription.products[1].suggestedDescription);
});

// ── Audit wording ────────────────────────────────────────────────────────────
test("audit: missing keywords/meta are info with fallback + Fix all wording", () => {
  const issues = productIssues({ ...bangles, seoKeywords: [], seoDescription: "" });
  const kw = issues.find((i) => i.code === "no_keywords");
  const meta = issues.find((i) => i.code === "no_meta_description");
  assert.equal(kw.severity, "info");
  assert.equal(meta.severity, "info");
  assert.match(kw.message, /auto-generated fallback/);
  assert.match(meta.message, /auto-generated fallback/);
  assert.match(kw.fix, /Fix all/);
  assert.match(meta.fix, /Fix all/);
});

test("audit: sitemap fix says dynamic/no redeploy; PageSpeed fix has exact steps", () => {
  assert.match(DYNAMIC_SITEMAP_FIX, /dynamically/);
  assert.match(DYNAMIC_SITEMAP_FIX, /No website redeploy/);
  assert.match(PAGESPEED_SETUP_FIX, /console\.cloud\.google\.com/);
  assert.match(PAGESPEED_SETUP_FIX, /PageSpeed Insights API/);
  assert.match(PAGESPEED_SETUP_FIX, /Credentials/);
  assert.match(PAGESPEED_SETUP_FIX, /restrict/i);
  assert.match(PAGESPEED_SETUP_FIX, /PAGESPEED_API_KEY/);
  assert.match(PAGESPEED_SETUP_FIX, /Render/);
});

// ── Sitemap XML ──────────────────────────────────────────────────────────────
test("sitemap buildXml dedupes locs, first entry wins", () => {
  const xml = sitemap.buildXml([
    { loc: "/blog/post", changefreq: "monthly", priority: "0.6" },
    { loc: "/blog/post", changefreq: "daily", priority: "1.0" },
    { loc: "/products", changefreq: "daily", priority: "0.9" },
  ]);
  assert.equal((xml.match(/\/blog\/post/g) || []).length, 1);
  assert.match(xml, /<priority>0\.6<\/priority>/);
});
