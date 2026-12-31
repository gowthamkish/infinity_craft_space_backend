/**
 * Crawler-ready HTML — GEO/AEO for a client-rendered React app.
 *
 * AI crawlers (GPTBot, PerplexityBot, ClaudeBot…) and many social bots do not run JavaScript, so
 * they only see an empty shell on the SPA. These routes return plain, complete HTML (content +
 * JSON-LD) for the same pages:
 *
 *   GET /prerender/home
 *   GET /prerender/products
 *   GET /prerender/category/:slug
 *   GET /prerender/product/:idOrSlug
 *   GET /prerender/blog
 *   GET /prerender/blog/:slug
 *
 * Wire them up by routing bot user-agents on the frontend host to these URLs (see README note
 * in the answer / hosting config). Human visitors are never sent here.
 * Canonicals always point at the real SPA routes (/category/:slug, /blog/:slug, …).
 * Pure schema/copy builders live in utils/aeo.js (facts verified there).
 */
const express = require("express");
const mongoose = require("mongoose");
const Product = require("../models/Product");
const Category = require("../models/Category");
const BlogPost = require("../models/BlogPost");
const { buildProductFaq, faqJsonLd } = require("../utils/productFaq");
const { effectiveMetaDescription, effectiveKeywords, buildDescriptionDraft, cleanText } = require("../utils/seoFallback");
const { slugifyCategory } = require("../utils/categorySlug");
const {
  esc, sizesOf, priceText, breadcrumbSchema, itemListSchema, offerExtras,
  buildHomeFaq, buildCategoryFaq, blogPostingSchema, markdownToHtml, categoryPath,
} = require("../utils/aeo");
const router = express.Router();

// The pages declare https://infinitycraftspace.com (no "www") as their canonical address, so every server-built URL must
// use it too — even if a setting on the host says www.
const canonicalSite = (v) => String(v || "https://infinitycraftspace.com").replace(/\/+$/, "").replace(/^(https?:\/\/)www\./i, "$1");
const SITE = canonicalSite(process.env.SITE_URL); // (FRONTEND_URL is for CORS/emails and may legitimately be www)
const SITE_NAME = "Infinity Craft Space";
const TTL = 15 * 60 * 1000;
const cache = new Map(); // url → { html, exp }

const jsonLd = (obj) => `<script type="application/ld+json">${JSON.stringify(obj).replace(/</g, "\\u003c")}</script>`;
const productPath = (p) => `/product/${p.slug || p._id}`;
const imageOf = (p) => p.images?.[0]?.url || p.image?.url || `${SITE}/ICS_Logo.jpeg`;
const trunc = (s, n) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
const PRODUCT_LIST_FIELDS = "name slug price category subCategory isCustomizable showStringSizePicker stringSizes";

const organization = {
  "@type": "Organization",
  "@id": `${SITE}/#organization`,
  name: SITE_NAME,
  url: SITE,
  logo: `${SITE}/ICS_Logo.jpeg`,
  sameAs: ["https://www.instagram.com/infinity_craft_space", "https://facebook.com/infinitycraftspace"],
};

function page({ title, description, keywords, canonical, image, ogType = "website", body, schema }) {
  return `<!doctype html>
<html lang="en"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(trunc(title, 70))}</title>
<meta name="description" content="${esc(trunc(description, 160))}">
${keywords?.length ? `<meta name="keywords" content="${esc(keywords.join(", "))}">` : ""}
<link rel="canonical" href="${esc(canonical)}">
<meta property="og:title" content="${esc(title)}"><meta property="og:description" content="${esc(trunc(description, 200))}">
<meta property="og:type" content="${ogType}"><meta property="og:url" content="${esc(canonical)}">
<meta property="og:image" content="${esc(image)}"><meta property="og:site_name" content="${SITE_NAME}">
${jsonLd({ "@context": "https://schema.org", "@graph": schema })}
</head><body>
${body}
</body></html>`;
}

const faqHtml = (faq) =>
  faq.length ? `<h2>Frequently asked questions</h2>${faq.map((f) => `<h3>${esc(f.q)}</h3><p>${esc(f.a)}</p>`).join("")}` : "";
const productListHtml = (products) =>
  `<ul>${products.map((p) => `<li><a href="${SITE}${productPath(p)}">${esc(p.name)}</a> — ${esc(priceText(p))}${p.isCustomizable ? " · customisable" : ""}</li>`).join("")}</ul>`;

function productSchema(p, url) {
  const sizes = sizesOf(p);
  const inStock = p.trackInventory === false || p.stock > 0;
  const availability = `https://schema.org/${inStock ? "InStock" : "OutOfStock"}`;
  const seller = { "@id": `${SITE}/#organization` };
  const extras = offerExtras(p, SITE);
  const offers = sizes.length
    ? {
        "@type": "AggregateOffer",
        priceCurrency: "INR",
        lowPrice: Math.min(...sizes.map((s) => s.price)),
        highPrice: Math.max(...sizes.map((s) => s.price)),
        offerCount: sizes.length,
        availability,
        seller,
        ...extras,
        offers: sizes.map((s) => ({ "@type": "Offer", name: `${s.inches} inch`, price: s.price, priceCurrency: "INR", availability, url, seller, ...extras })),
      }
    : { "@type": "Offer", price: p.price, priceCurrency: "INR", availability, url, seller, ...extras };
  return {
    "@type": "Product",
    "@id": `${url}#product`,
    name: p.name,
    description: cleanText(p.description).length >= 20 ? p.description : buildDescriptionDraft(p) || effectiveMetaDescription(p),
    image: (p.images?.length ? p.images.map((i) => i.url) : [imageOf(p)]).filter(Boolean),
    sku: p.sku || String(p._id),
    category: [p.category, p.subCategory].filter(Boolean).join(" > "),
    brand: { "@type": "Brand", name: SITE_NAME },
    offers,
    ...(p.ratingCount > 0 ? { aggregateRating: { "@type": "AggregateRating", ratingValue: p.averageRating, reviewCount: p.ratingCount, bestRating: 5, worstRating: 1 } } : {}),
  };
}

async function findProduct(idOrSlug) {
  const query = mongoose.Types.ObjectId.isValid(idOrSlug) ? { _id: idOrSlug } : { slug: idOrSlug };
  return Product.findOne({ ...query, isActive: { $ne: false } }).lean();
}

function send(res, key, html) {
  cache.set(key, { html, exp: Date.now() + TTL });
  res.set("Content-Type", "text/html; charset=utf-8").set("Cache-Control", "public, max-age=900").send(html);
}
const cached = (res, key) => {
  const hit = cache.get(key);
  if (hit && hit.exp > Date.now()) {
    res.set("Content-Type", "text/html; charset=utf-8").send(hit.html);
    return true;
  }
  return false;
};
const notFound = (res, what) =>
  res.status(404).type("html").send(`<!doctype html><title>${what} not found</title><h1>${what} not found</h1>`);
const fail = (res, what, err) => {
  console.error(`[seo] ${what} prerender failed:`, err.message);
  res.status(500).type("text").send("Error");
};

router.get("/prerender/product/:idOrSlug", async (req, res) => {
  try {
    const key = `p:${req.params.idOrSlug}`;
    if (cached(res, key)) return;
    const p = await findProduct(req.params.idOrSlug);
    if (!p) return notFound(res, "Product");
    const url = `${SITE}${productPath(p)}`;
    const faq = buildProductFaq(p);
    const sizes = sizesOf(p);
    const catPath = p.category ? categoryPath(p.category) : null;
    const desc = effectiveMetaDescription(p);
    const keywords = effectiveKeywords(p);
    const bodyDescription = cleanText(p.description).length >= 20 ? p.description : buildDescriptionDraft(p);
    const schema = [
      organization,
      productSchema(p, url),
      breadcrumbSchema(SITE, [
        { name: "Home", item: SITE },
        { name: "Products", item: "/products" },
        ...(catPath ? [{ name: p.category, item: catPath }] : []),
        { name: p.name, item: url },
      ]),
      faqJsonLd(faq),
    ].filter(Boolean);
    const body = `<header><a href="${SITE}">${SITE_NAME}</a></header>
<main>
<nav aria-label="Breadcrumb"><a href="${SITE}">Home</a> › <a href="${SITE}/products">Products</a>${catPath ? ` › <a href="${SITE}${catPath}">${esc(p.category)}</a>` : ""}</nav>
<article>
<h1>${esc(p.name)}</h1>
<img src="${esc(imageOf(p))}" alt="${esc(p.name)}" width="600">
<p><strong>${esc(priceText(p))}</strong> · ${p.trackInventory === false || p.stock > 0 ? "In stock" : "Out of stock"}</p>
<p>${esc(bodyDescription || "")}</p>
${sizes.length ? `<h2>Available lengths and prices</h2><ul>${sizes.map((s) => `<li>${s.inches} inch — ₹${s.price.toLocaleString("en-IN")}</li>`).join("")}</ul>` : ""}
<p>Category: ${esc([p.category, p.subCategory].filter(Boolean).join(" › "))}</p>
${faqHtml(faq)}
<p><a href="${esc(url)}">View ${esc(p.name)} on ${SITE_NAME}</a></p>
</article></main>`;
    send(res, key, page({ title: cleanText(p.seoTitle) || `${p.name} - ${SITE_NAME}`, description: desc, keywords, canonical: url, image: imageOf(p), ogType: "product", body, schema }));
  } catch (err) {
    fail(res, "product", err);
  }
});

router.get("/prerender/home", async (_req, res) => {
  try {
    if (cached(res, "home")) return;
    const [products, categories] = await Promise.all([
      Product.find({ isActive: { $ne: false } }).sort({ averageRating: -1, createdAt: -1 }).limit(60).select(PRODUCT_LIST_FIELDS).lean(),
      Category.find({ isActive: { $ne: false } }).select("name description").lean().catch(() => []),
    ]);
    const description =
      "Infinity Craft Space is an Indian online store for handmade and customisable products — handcrafted gifts, personalised resin art, jewellery, artificial flower hair accessories and embroidery hoops — delivered across India.";
    const faq = buildHomeFaq(categories.map((c) => c.name));
    const schema = [
      organization,
      { "@type": "WebSite", "@id": `${SITE}/#website`, url: SITE, name: SITE_NAME, publisher: { "@id": `${SITE}/#organization` },
        potentialAction: { "@type": "SearchAction", target: `${SITE}/products?q={search_term_string}`, "query-input": "required name=search_term_string" } },
      itemListSchema(SITE, products.map((p) => ({ url: productPath(p), name: p.name }))),
      faqJsonLd(faq),
    ].filter(Boolean);
    const body = `<header><h1>${SITE_NAME} — Handmade &amp; Customisable Gifts</h1></header><main>
<p>${esc(description)}</p>
${categories.length ? `<h2>Categories</h2><ul>${categories.map((c) => { const cp = categoryPath(c.name); return `<li>${cp ? `<a href="${SITE}${cp}">${esc(c.name)}</a>` : esc(c.name)}${c.description ? ` — ${esc(c.description)}` : ""}</li>`; }).join("")}</ul>` : ""}
<h2>Popular products</h2>${productListHtml(products)}
${faqHtml(faq)}
</main>`;
    send(res, "home", page({ title: `${SITE_NAME} — Handmade & Customisable Gifts`, description, canonical: SITE, image: `${SITE}/ICS_Logo.jpeg`, body, schema }));
  } catch (err) {
    fail(res, "home", err);
  }
});

router.get("/prerender/products", async (_req, res) => {
  try {
    if (cached(res, "products")) return;
    const products = await Product.find({ isActive: { $ne: false } })
      .sort({ averageRating: -1, createdAt: -1 }).limit(500).select(PRODUCT_LIST_FIELDS).lean();
    const description = `Shop handmade and customisable products at ${SITE_NAME}, delivered across India. ${products.length} products listed, with guest checkout and secure Razorpay payment.`;
    const schema = [
      organization,
      breadcrumbSchema(SITE, [{ name: "Home", item: SITE }, { name: "Products", item: "/products" }]),
      itemListSchema(SITE, products.map((p) => ({ url: productPath(p), name: p.name }))),
    ];
    const body = `<header><a href="${SITE}">${SITE_NAME}</a></header><main>
<nav aria-label="Breadcrumb"><a href="${SITE}">Home</a> › Products</nav>
<h1>Products</h1>
<p>${esc(description)}</p>
${productListHtml(products)}
</main>`;
    send(res, "products", page({ title: `Products - ${SITE_NAME}`, description, canonical: `${SITE}/products`, image: `${SITE}/ICS_Logo.jpeg`, body, schema }));
  } catch (err) {
    fail(res, "products", err);
  }
});

router.get("/prerender/category/:slug", async (req, res) => {
  try {
    const slug = slugifyCategory(req.params.slug);
    const key = `c:${slug}`;
    if (cached(res, key)) return;
    // Categories have no slug column — match the derived slug (utils/categorySlug.js).
    const categories = await Category.find({ isActive: { $ne: false } }).select("name description subcategories").lean().catch(() => []);
    let category = categories.find((c) => slugifyCategory(c.name) === slug);
    if (!category) {
      // Fall back to a category name that only exists on products.
      const names = await Product.distinct("category", { isActive: { $ne: false } });
      const name = names.find((n) => slugifyCategory(n) === slug);
      if (!name) return notFound(res, "Category");
      category = { name, description: "", subcategories: [] };
    }
    const products = await Product.find({ isActive: { $ne: false }, category: category.name })
      .sort({ averageRating: -1, createdAt: -1 }).limit(200).select(PRODUCT_LIST_FIELDS).lean();
    const canonical = `${SITE}/category/${slug}`;
    const subs = (category.subcategories || []).filter((s) => s.isActive !== false).map((s) => s.name);
    const description = cleanText(category.description) ||
      `Shop handmade and customisable ${category.name} at ${SITE_NAME}${subs.length ? `, including ${subs.join(", ")}` : ""}. Delivered across India with guest checkout.`;
    const faq = buildCategoryFaq(category, products);
    const schema = [
      organization,
      breadcrumbSchema(SITE, [
        { name: "Home", item: SITE },
        { name: "Products", item: "/products" },
        { name: category.name, item: `/category/${slug}` },
      ]),
      itemListSchema(SITE, products.map((p) => ({ url: productPath(p), name: p.name }))),
      faqJsonLd(faq),
    ].filter(Boolean);
    const body = `<header><a href="${SITE}">${SITE_NAME}</a></header><main>
<nav aria-label="Breadcrumb"><a href="${SITE}">Home</a> › <a href="${SITE}/products">Products</a> › ${esc(category.name)}</nav>
<h1>${esc(category.name)}</h1>
<p>${esc(description)}</p>
${subs.length ? `<h2>Subcategories</h2><ul>${subs.map((s) => `<li>${esc(s)}</li>`).join("")}</ul>` : ""}
<h2>${esc(category.name)} products</h2>
${products.length ? productListHtml(products) : "<p>No products are currently listed in this category.</p>"}
${faqHtml(faq)}
</main>`;
    send(res, key, page({ title: `${category.name} - ${SITE_NAME}`, description, canonical, image: `${SITE}/ICS_Logo.jpeg`, body, schema }));
  } catch (err) {
    fail(res, "category", err);
  }
});

router.get("/prerender/blog", async (_req, res) => {
  try {
    if (cached(res, "blog")) return;
    const posts = await BlogPost.find({ status: "published" })
      .sort({ publishedAt: -1 }).limit(50)
      .select("title slug excerpt coverImage tags publishedAt createdAt updatedAt readingMinutes").lean();
    const description = `Stories, guides and behind-the-craft notes from ${SITE_NAME}, a handmade and customisable products store delivering across India.`;
    const schema = [
      organization,
      { "@type": "Blog", "@id": `${SITE}/blog#blog`, url: `${SITE}/blog`, name: `${SITE_NAME} Blog`, publisher: { "@id": `${SITE}/#organization` } },
      breadcrumbSchema(SITE, [{ name: "Home", item: SITE }, { name: "Blog", item: "/blog" }]),
      itemListSchema(SITE, posts.map((p) => ({ url: `/blog/${p.slug}`, name: p.title }))),
    ];
    const body = `<header><a href="${SITE}">${SITE_NAME}</a></header><main>
<nav aria-label="Breadcrumb"><a href="${SITE}">Home</a> › Blog</nav>
<h1>${SITE_NAME} Blog</h1>
<p>${esc(description)}</p>
${posts.length ? `<ul>${posts.map((p) => `<li><a href="${SITE}/blog/${esc(p.slug)}">${esc(p.title)}</a>${p.publishedAt ? ` — <time datetime="${esc(new Date(p.publishedAt).toISOString())}">${esc(new Date(p.publishedAt).toISOString().slice(0, 10))}</time>` : ""}${p.excerpt ? `<p>${esc(p.excerpt)}</p>` : ""}</li>`).join("")}</ul>` : "<p>No posts published yet.</p>"}
</main>`;
    send(res, "blog", page({ title: `Blog - ${SITE_NAME}`, description, canonical: `${SITE}/blog`, image: `${SITE}/ICS_Logo.jpeg`, body, schema }));
  } catch (err) {
    fail(res, "blog list", err);
  }
});

router.get("/prerender/blog/:slug", async (req, res) => {
  try {
    const slug = String(req.params.slug).toLowerCase();
    const key = `b:${slug}`;
    if (cached(res, key)) return;
    const post = await BlogPost.findOne({ slug, status: "published" }).lean();
    if (!post) return notFound(res, "Blog post");
    const canonical = `${SITE}/blog/${post.slug}`;
    const description = cleanText(post.metaDescription) || cleanText(post.excerpt) || trunc(cleanText(post.content), 160);
    const schema = [
      organization,
      blogPostingSchema(post, SITE, SITE_NAME),
      breadcrumbSchema(SITE, [
        { name: "Home", item: SITE },
        { name: "Blog", item: "/blog" },
        { name: post.title, item: `/blog/${post.slug}` },
      ]),
    ];
    const published = post.publishedAt || post.createdAt;
    const body = `<header><a href="${SITE}">${SITE_NAME}</a></header><main>
<nav aria-label="Breadcrumb"><a href="${SITE}">Home</a> › <a href="${SITE}/blog">Blog</a> › ${esc(post.title)}</nav>
<article>
<h1>${esc(post.title)}</h1>
<p>By ${esc(post.authorName || SITE_NAME)}${published ? ` · <time datetime="${esc(new Date(published).toISOString())}">${esc(new Date(published).toISOString().slice(0, 10))}</time>` : ""}${post.readingMinutes ? ` · ${post.readingMinutes} min read` : ""}</p>
${post.coverImage?.url ? `<img src="${esc(post.coverImage.url)}" alt="${esc(post.coverImage.alt || post.title)}" width="600">` : ""}
${post.excerpt ? `<p>${esc(post.excerpt)}</p>` : ""}
${markdownToHtml(post.content || "")}
${post.tags?.length ? `<p>Tags: ${post.tags.map(esc).join(", ")}</p>` : ""}
<p><a href="${esc(canonical)}">Read on ${SITE_NAME}</a></p>
</article></main>`;
    send(res, key, page({
      title: cleanText(post.metaTitle) || `${post.title} - ${SITE_NAME}`,
      description, keywords: post.tags, canonical,
      image: post.coverImage?.url || `${SITE}/ICS_Logo.jpeg`, ogType: "article", body, schema,
    }));
  } catch (err) {
    fail(res, "blog post", err);
  }
});

module.exports = router;
