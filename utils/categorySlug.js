// Category landing routes: /category/:slug
// Categories have no slug column — the slug is derived deterministically
// from the category name, identically here (sitemap) and on the frontend
// (routing/canonical, src/utils/categorySlug.js). Keep in sync.

function slugifyCategory(name) {
  return String(name || "")
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "") // strip accents left by NFKD
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

function categoryPath(name) {
  const slug = slugifyCategory(name);
  return slug ? `/category/${slug}` : null;
}

/** Sitemap entries for active top-level categories (deduped by slug). */
function categorySitemapPages(categories = []) {
  const seen = new Set();
  const pages = [];
  for (const cat of categories || []) {
    if (!cat || cat.isActive === false || !cat.name) continue;
    const loc = categoryPath(cat.name);
    if (!loc || seen.has(loc)) continue;
    seen.add(loc);
    pages.push({
      loc,
      lastmod: cat.updatedAt ? new Date(cat.updatedAt).toISOString().split("T")[0] : undefined,
      changefreq: "weekly",
      priority: "0.7",
    });
  }
  return pages;
}

module.exports = { slugifyCategory, categoryPath, categorySitemapPages };
