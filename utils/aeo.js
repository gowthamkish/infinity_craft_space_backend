/**
 * Pure AEO/GEO helpers for the crawler prerender routes (routes/seo.js).
 * No DB access here so every builder is unit-testable.
 *
 * Facts stated in generated copy are verified against the codebase — do not
 * add claims that are not:
 *  - Returns: utils/returnsWindow.js RETURN_WINDOW_DAYS = 7, counted from
 *    delivery, delivered orders only (routes/returns.js); guest orders
 *    cannot be returned online and go through support/admin.
 *  - Shipping: charged at checkout by weight + destination zone
 *    (utils/shippingRates.js, used by routes/payment.js). No single flat
 *    rate exists, so no shipping price is stated in schema. The launch-week
 *    free-shipping offer (utils/launchOffer.js) ended 2026-11-27 — never
 *    claim free shipping from it.
 *  - Delivery time: warehouse is Bengaluru (data/indiaZones.js
 *    WAREHOUSE_PINCODE 560001, SOUTH zone); SOUTH→* transit in ZONE_MATRIX
 *    is 2–10 business days (Sundays/holidays excluded,
 *    utils/deliveryCalculator.js). Customisable products add their own
 *    processingDaysMin–Max (models/Product.js defaults 10–12) before dispatch.
 *  - Payment: Razorpay (routes/payment.js). Enabled methods (UPI/cards/…)
 *    are a Razorpay-dashboard setting, not in code — do not enumerate them.
 *  - Guest checkout: name/email/phone + address, no account
 *    (routes/payment.js + utils/guestCheckout.js).
 *  - Catalogue: handmade/customisable products. The store does not sell
 *    craft supplies — never describe it that way.
 */
const { RETURN_WINDOW_DAYS } = require("./returnsWindow");
const { categoryPath } = require("./categorySlug");

const esc = (s) =>
  String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const inr = (n) => `₹${Number(n).toLocaleString("en-IN")}`;

/** Sorted string-size options when the size picker is on, else []. */
const sizesOf = (p) =>
  p?.showStringSizePicker && p.stringSizes?.length ? [...p.stringSizes].sort((a, b) => a.inches - b.inches) : [];

/** Cheapest way to buy the product: smallest size price, else base price. */
function minPrice(p) {
  const sizes = sizesOf(p);
  if (sizes.length) return Math.min(...sizes.map((s) => Number(s.price)));
  return p?.price != null ? Number(p.price) : null;
}
function maxPrice(p) {
  const sizes = sizesOf(p);
  if (sizes.length) return Math.max(...sizes.map((s) => Number(s.price)));
  return p?.price != null ? Number(p.price) : null;
}
/** "₹499" or "From ₹299" when priced by size. */
function priceText(p) {
  const min = minPrice(p);
  if (min == null || !Number.isFinite(min)) return "";
  return sizesOf(p).length ? `From ${inr(min)}` : inr(min);
}

function breadcrumbSchema(site, crumbs) {
  return {
    "@type": "BreadcrumbList",
    itemListElement: crumbs.map((c, i) => ({
      "@type": "ListItem",
      position: i + 1,
      name: c.name,
      item: c.item.startsWith("http") ? c.item : `${site}${c.item}`,
    })),
  };
}

function itemListSchema(site, items) {
  return {
    "@type": "ItemList",
    numberOfItems: items.length,
    itemListElement: items.map((it, i) => ({
      "@type": "ListItem",
      position: i + 1,
      url: it.url.startsWith("http") ? it.url : `${site}${it.url}`,
      name: it.name,
    })),
  };
}

/**
 * Offer extras shared by single Offers, AggregateOffers and size Offers.
 * Shipping cost is omitted on purpose: it depends on parcel weight and
 * destination zone and is only known at checkout. Transit range is the
 * SOUTH-zone row of ZONE_MATRIX (warehouse: Bengaluru).
 */
function offerExtras(p, site) {
  const deliveryTime = {
    "@type": "ShippingDeliveryTime",
    transitTime: { "@type": "QuantitativeValue", minValue: 2, maxValue: 10, unitCode: "DAY" },
  };
  if (p?.isCustomizable) {
    deliveryTime.handlingTime = {
      "@type": "QuantitativeValue",
      minValue: p.processingDaysMin ?? 10,
      maxValue: p.processingDaysMax ?? 12,
      unitCode: "DAY",
    };
  }
  return {
    itemCondition: "https://schema.org/NewCondition",
    shippingDetails: {
      "@type": "OfferShippingDetails",
      shippingDestination: { "@type": "DefinedRegion", addressCountry: "IN" },
      deliveryTime,
    },
    hasMerchantReturnPolicy: {
      "@type": "MerchantReturnPolicy",
      applicableCountry: "IN",
      returnPolicyCategory: "https://schema.org/MerchantReturnFiniteReturnWindow",
      merchantReturnDays: RETURN_WINDOW_DAYS,
      merchantReturnLink: `${site}/return-policy`,
    },
  };
}

/** Answer-first store FAQ for the home prerender. Facts: see header. */
function buildHomeFaq(categoryNames = []) {
  const cats = categoryNames.filter(Boolean);
  return [
    {
      q: "What does Infinity Craft Space sell?",
      a: `Infinity Craft Space sells handmade and customisable products${cats.length ? `, including ${cats.join(", ")}` : ""}. Products are finished handmade items — many can be personalised — rather than craft supplies or raw materials.`,
    },
    {
      q: "Does Infinity Craft Space deliver across India?",
      a: "Yes. Orders are shipped from Bengaluru to addresses across India. The shipping charge is calculated at checkout from the parcel weight and your delivery zone, and is shown before you pay.",
    },
    {
      q: "How long does delivery take?",
      a: "Delivery typically takes 2–10 business days after dispatch, depending on how far the destination is from Bengaluru. Customisable products are made to order, so the processing time shown on the product page applies before dispatch. Enter your PIN code on a product page for an estimated delivery date.",
    },
    {
      q: "What is the return policy?",
      a: `Returns can be requested within ${RETURN_WINDOW_DAYS} days of delivery. See the return policy page for the conditions that apply. Guest orders cannot be returned online, so contact the store for help with those.`,
    },
    {
      q: "Can products be customised or personalised?",
      a: "Yes. Products marked customisable are made to order and can be personalised — choose the options on the product page before adding the item to your cart. The product page shows how many business days of processing to allow before dispatch.",
    },
    {
      q: "Can I order without creating an account?",
      a: "Yes. Guest checkout is available: you only need to provide your name, email, phone number and delivery address to place an order.",
    },
    {
      q: "How do I pay?",
      a: "Payments are processed securely through Razorpay at checkout.",
    },
  ];
}

/** Category FAQ generated only from that category's real products. */
function buildCategoryFaq(category, products = []) {
  const name = category?.name || "this category";
  const faq = [];
  if (products.length) {
    const names = products.slice(0, 5).map((p) => p.name).filter(Boolean);
    faq.push({
      q: `What ${name} can I buy at Infinity Craft Space?`,
      a: `Infinity Craft Space currently lists ${products.length} ${name} product${products.length === 1 ? "" : "s"}${names.length ? `, including ${names.join(", ")}` : ""}.`,
    });
    const mins = products.map(minPrice).filter((n) => Number.isFinite(n));
    const maxes = products.map(maxPrice).filter((n) => Number.isFinite(n));
    if (mins.length) {
      const lo = Math.min(...mins);
      const hi = Math.max(...maxes);
      faq.push({
        q: `How much do ${name} cost?`,
        a: lo === hi
          ? `${name} at Infinity Craft Space cost ${inr(lo)}. Shipping is calculated at checkout.`
          : `${name} at Infinity Craft Space range from ${inr(lo)} to ${inr(hi)}, depending on the product and options chosen. Shipping is calculated at checkout.`,
      });
    }
    const custom = products.filter((p) => p.isCustomizable);
    if (custom.length) {
      faq.push({
        q: `Can ${name} be customised?`,
        a: `Yes — ${custom.length} of the ${name} listed ${custom.length === 1 ? "is" : "are"} customisable and made to order. Choose the personalisation options on the product page; it shows the processing time to allow before dispatch.`,
      });
    }
  }
  faq.push({
    q: `Does Infinity Craft Space deliver ${name} across India?`,
    a: `Yes. ${name} are shipped from Bengaluru across India, typically arriving 2–10 business days after dispatch depending on the destination. Returns can be requested within ${RETURN_WINDOW_DAYS} days of delivery.`,
  });
  return faq;
}

const isoDate = (d) => {
  const t = d ? new Date(d).getTime() : NaN;
  return Number.isFinite(t) ? new Date(t).toISOString() : null;
};

/** BlogPosting schema; author/publisher are the store Organization. */
function blogPostingSchema(post, site, siteName) {
  const url = `${site}/blog/${post.slug}`;
  const org = { "@type": "Organization", "@id": `${site}/#organization`, name: siteName, url: site };
  const published = isoDate(post.publishedAt) || isoDate(post.createdAt);
  const modified = isoDate(post.updatedAt) || published;
  return {
    "@type": "BlogPosting",
    "@id": `${url}#blogposting`,
    headline: post.title,
    ...(post.excerpt || post.metaDescription ? { description: post.metaDescription || post.excerpt } : {}),
    ...(post.coverImage?.url ? { image: post.coverImage.url } : {}),
    author: org,
    publisher: { ...org, logo: { "@type": "ImageObject", url: `${site}/ICS_Logo.jpeg` } },
    ...(published ? { datePublished: published } : {}),
    ...(modified ? { dateModified: modified } : {}),
    mainEntityOfPage: { "@type": "WebPage", "@id": url },
    url,
    ...(post.tags?.length ? { keywords: post.tags.join(", ") } : {}),
    articleBody: markdownToText(post.content || ""),
  };
}

/** Plain text from the blog's lightweight Markdown (for articleBody). */
function markdownToText(md) {
  return String(md || "")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/^>\s?/gm, "")
    .replace(/^\s*(?:[-*+]|\d+[.)])\s+/gm, "")
    .replace(/(\*\*|__|\*|_|`)/g, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function inlineMd(text) {
  // Escape first: stored Markdown must never inject raw HTML. Only then
  // re-introduce the safe inline marks, with links limited to http(s)/site paths.
  return esc(text)
    .replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+|\/[^)\s]*)\)/g, '<a href="$2">$1</a>')
    .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
    .replace(/(^|[^*])\*([^*\n]+)\*/g, "$1<em>$2</em>")
    .replace(/`([^`]+)`/g, "<code>$1</code>");
}

/** Minimal, escape-first Markdown → HTML for blog bodies in prerender. */
function markdownToHtml(md) {
  const blocks = String(md || "").split(/\n{2,}/).map((b) => b.trim()).filter(Boolean);
  return blocks
    .map((block) => {
      const heading = block.match(/^(#{1,6})\s+(.*)$/s);
      if (heading && !heading[2].includes("\n")) {
        const level = Math.min(heading[1].length + 1, 4); // page h1 is the title
        return `<h${level}>${inlineMd(heading[2])}</h${level}>`;
      }
      const lines = block.split("\n").map((l) => l.trim()).filter(Boolean);
      if (lines.every((l) => /^[-*+]\s+/.test(l))) {
        return `<ul>${lines.map((l) => `<li>${inlineMd(l.replace(/^[-*+]\s+/, ""))}</li>`).join("")}</ul>`;
      }
      if (lines.every((l) => /^\d+[.)]\s+/.test(l))) {
        return `<ol>${lines.map((l) => `<li>${inlineMd(l.replace(/^\d+[.)]\s+/, ""))}</li>`).join("")}</ol>`;
      }
      if (lines.every((l) => l.startsWith(">"))) {
        return `<blockquote><p>${inlineMd(lines.map((l) => l.replace(/^>\s?/, "")).join(" "))}</p></blockquote>`;
      }
      return `<p>${inlineMd(lines.join(" "))}</p>`;
    })
    .join("\n");
}

module.exports = {
  esc,
  inr,
  sizesOf,
  minPrice,
  maxPrice,
  priceText,
  breadcrumbSchema,
  itemListSchema,
  offerExtras,
  buildHomeFaq,
  buildCategoryFaq,
  blogPostingSchema,
  markdownToText,
  markdownToHtml,
  categoryPath,
};
