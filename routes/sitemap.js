/**
 * Dynamic Sitemap — GET /sitemap.xml
 *
 * Generates a real-time XML sitemap including all active products.
 * Register in server.js: app.use("/", require("./routes/sitemap"));
 *
 * Cached in-memory for 30 minutes to avoid hammering the DB on every crawl.
 */

const express = require("express");
const router = express.Router();
const Product = require("../models/Product");
const BlogPost = require("../models/BlogPost");
const Category = require("../models/Category");
const { categorySitemapPages } = require("../utils/categorySlug");

// The pages declare https://infinitycraftspace.com (no "www") as their canonical address, so every server-built URL must
// use it too — even if a setting on the host says www.
const canonicalSite = (v) => String(v || "https://infinitycraftspace.com").replace(/\/+$/, "").replace(/^(https?:\/\/)www\./i, "$1");
const SITE_URL = canonicalSite(process.env.SITE_URL);
const CACHE_TTL_MS = 30 * 60 * 1000; // 30 minutes

let cachedXml = null;
let cacheExpiry = 0;

const STATIC_PAGES = [
  { loc: "/",                changefreq: "daily",   priority: "1.0" },
  { loc: "/products",        changefreq: "daily",   priority: "0.9" },
  { loc: "/categories",      changefreq: "weekly",  priority: "0.6" },
  { loc: "/blog",            changefreq: "weekly",  priority: "0.7" },
  { loc: "/contact-us",       changefreq: "monthly", priority: "0.4" },
  { loc: "/return-policy",   changefreq: "monthly", priority: "0.3" },
  { loc: "/terms-and-conditions", changefreq: "monthly", priority: "0.3" },
  { loc: "/privacy-policy",  changefreq: "monthly", priority: "0.3" },
];

function escapeXml(str) {
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function buildXml(pages) {
  const seen = new Set();
  const unique = pages.filter(({ loc }) => {
    if (!loc || seen.has(loc)) return false; // dedupe: first entry for a URL wins
    seen.add(loc);
    return true;
  });
  const urls = unique
    .map(({ loc, lastmod, changefreq, priority }) => {
      return [
        "  <url>",
        `    <loc>${escapeXml(`${SITE_URL}${loc}`)}</loc>`,
        lastmod ? `    <lastmod>${lastmod}</lastmod>` : "",
        `    <changefreq>${changefreq}</changefreq>`,
        `    <priority>${priority}</priority>`,
        "  </url>",
      ]
        .filter(Boolean)
        .join("\n");
    })
    .join("\n");

  return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls}\n</urlset>`;
}

router.get("/sitemap.xml", async (_req, res) => {
  res.setHeader("Content-Type", "application/xml; charset=utf-8");
  res.setHeader("Cache-Control", "public, max-age=1800, stale-while-revalidate=86400");

  // Serve from cache if fresh
  if (cachedXml && Date.now() < cacheExpiry) {
    return res.send(cachedXml);
  }

  try {
    const products = await Product.find({ isActive: true })
      .select("_id slug updatedAt")
      .lean();

    const productPages = products
      .filter((p) => p.slug || p._id)
      .map((p) => ({
        loc: `/product/${encodeURIComponent(p.slug || p._id)}`, // matches the real route + canonical
        lastmod: p.updatedAt ? new Date(p.updatedAt).toISOString().split("T")[0] : undefined,
        changefreq: "weekly",
        priority: "0.8",
      }));

    const posts = await BlogPost.find({ status: "published" }).select("slug updatedAt").lean();
    const blogPages = posts
      .filter((p) => typeof p.slug === "string" && p.slug.trim()) // no slug = no real URL, skip
      .map((p) => ({
        loc: `/blog/${encodeURIComponent(p.slug.trim())}`,
        lastmod: p.updatedAt ? new Date(p.updatedAt).toISOString().split("T")[0] : undefined,
        changefreq: "monthly",
        priority: "0.6",
      }));

    // Category landing pages (/category/:slug). A failure here must not
    // take down the whole sitemap — products/blog still serve.
    let categoryPages = [];
    try {
      const categories = await Category.find({ isActive: true })
        .select("name isActive updatedAt")
        .lean();
      categoryPages = categorySitemapPages(categories);
    } catch (err) {
      console.error("[Sitemap] Category pages skipped:", err.message);
    }

    const xml = buildXml([...STATIC_PAGES, ...categoryPages, ...productPages, ...blogPages]);

    cachedXml = xml;
    cacheExpiry = Date.now() + CACHE_TTL_MS;

    res.send(xml);
  } catch (err) {
    console.error("[Sitemap] Generation error:", err.message);
    // Fallback: return static pages only
    res.send(buildXml(STATIC_PAGES));
  }
});

router.buildXml = buildXml; // exposed for tests
module.exports = router;
