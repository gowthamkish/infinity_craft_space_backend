/**
 * Deterministic SEO fallbacks — no AI, no invented product facts.
 *
 * Everything generated here is built ONLY from fields already stored on the
 * product: name, category, subCategory, tags, colours, isCustomizable and the
 * existing description. Nothing about materials, sizes, occasions, quality or
 * popularity is ever added, because we don't know it.
 *
 * Used by:
 *   - routes/seo.js        (prerendered pages serve these when fields are empty)
 *   - services/seoBulkFix.js (the admin "Fix all" bulk fill)
 */

const SITE_NAME = "Infinity Craft Space";
const META_MIN = 120;
const META_MAX = 155;
/** A stored meta description shorter than this is treated as missing (matches seoAudit). */
const STORED_META_MIN = 50;

const cleanText = (s) =>
  String(s ?? "")
    .replace(/<[^>]*>/g, " ")
    .replace(/[*_`>#[\]()]/g, "")
    .replace(/\s+/g, " ")
    .trim();

const wordCount = (s) => cleanText(s).split(/\s+/).filter(Boolean).length;

/** Visible colour names, de-duplicated. Accepts [{name}] (Product model) or plain strings. */
function colorNames(p) {
  const seen = new Set();
  const out = [];
  for (const c of p?.colors || []) {
    if (c && typeof c === "object" && c.visibleToUsers === false) continue;
    const name = cleanText(typeof c === "string" ? c : c?.name);
    if (!name || seen.has(name.toLowerCase())) continue;
    seen.add(name.toLowerCase());
    out.push(name);
  }
  return out;
}

function tagList(p) {
  const seen = new Set();
  const out = [];
  for (const t of p?.tags || []) {
    const tag = cleanText(t);
    if (!tag || seen.has(tag.toLowerCase())) continue;
    seen.add(tag.toLowerCase());
    out.push(tag);
  }
  return out;
}

const listText = (items) =>
  items.length <= 1 ? items.join("") : `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`;

/** Truncate to <= max chars at a word boundary, ending with a full stop. */
function truncateAtWord(text, max = META_MAX) {
  const s = cleanText(text);
  if (s.length <= max) return s;
  const cut = s.slice(0, max - 1);
  const at = cut.lastIndexOf(" ");
  const head = (at > 0 ? cut.slice(0, at) : cut).replace(/[\s,;:—–-]+$/, "");
  return `${head}.`;
}

const ensureSentence = (s) => {
  const t = cleanText(s);
  return !t || /[.!?]$/.test(t) ? t : `${t}.`;
};

/**
 * 6–10 lowercase keyword phrases a shopper might type, most important first.
 * Derived from the name, category/sub-category, tags and colours only.
 */
function buildKeywords(p) {
  const name = cleanText(p?.name);
  const category = cleanText(p?.category);
  const sub = cleanText(p?.subCategory);
  const colours = colorNames(p);
  const tags = tagList(p);

  const out = [];
  const seen = new Set();
  const add = (phrase) => {
    const k = truncateAtWord(String(phrase || "").toLowerCase().replace(/[^a-z0-9\s-]/g, " "), 60)
      .replace(/\.$/, "")
      .trim();
    if (k.length < 3 || seen.has(k)) return;
    seen.add(k);
    out.push(k);
  };

  if (name) {
    add(name);
    add(`${name} online`);
  }
  // Skip "purple purple …" when the colour is already part of the name/category.
  const hasWord = (text, word) => new RegExp(`\\b${word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "i").test(text);
  if (colours[0] && name && !hasWord(name, colours[0])) add(`${colours[0]} ${name}`);
  if (sub) add(`${sub} online`);
  if (category && category.toLowerCase() !== sub.toLowerCase()) add(`${category} online`);
  for (const tag of tags) add(tag);
  if (name) {
    add(`buy ${name} online`);
    add(`${name} india`);
  }
  if (p?.isCustomizable && (sub || name)) add(`customisable ${sub || name}`);
  if (colours[0] && (sub || category) && !hasWord(sub || category, colours[0])) add(`${colours[0]} ${sub || category}`);
  if (sub) add(`${sub} india`);
  if (category) add(`${category} india`);
  for (const tag of tags) add(`${tag} online`);

  // Generic shopping phrases so even a bare product (name only) reaches 6.
  if (name) {
    add(`${name} online india`);
    add(`shop ${name} online`);
    add(`buy ${name} online india`);
    add(`${SITE_NAME} ${name}`);
  }
  if (category) add(`shop ${category} online`);
  if (sub) add(`shop ${sub} online`);

  return out.slice(0, 10);
}

/** Factual padding sentences, longest/most useful first, used to reach META_MIN. */
function metaPads(p, name) {
  const category = cleanText(p?.category);
  const sub = cleanText(p?.subCategory);
  const colours = colorNames(p);
  const pads = [`Shop ${name} at ${SITE_NAME}, delivered across India.`];
  if (colours.length) {
    const shown = colours.slice(0, 4);
    pads.push(`Available in ${listText(shown)}${colours.length > shown.length ? " and more colours" : ""}.`);
  }
  if (p?.isCustomizable) pads.push("Can be customised.");
  if (category) pads.push(`Browse our ${category} range online.`);
  if (sub && sub.toLowerCase() !== category.toLowerCase()) pads.push(`Find it in the ${sub} section of our online store.`);
  pads.push("Order online for delivery across India.");
  pads.push("See the full details and options on the product page before ordering.");
  pads.push("Order online in India.");
  pads.push("Delivered across India.");
  pads.push("Shop online today.");
  return pads;
}

/**
 * Unique meta description, 120–155 characters where possible.
 * The product name is always included (unless the description already has it),
 * so two products never share a generated summary. A usable existing
 * description (>= 50 chars) is kept; otherwise the summary is composed from
 * name/category/colours/customisable plus the shop line.
 */
function buildMetaDescription(p) {
  const name = cleanText(p?.name) || "This product";
  const category = cleanText(p?.category);
  const sub = cleanText(p?.subCategory);
  const desc = cleanText(p?.description);

  let candidate;
  if (desc.length >= STORED_META_MIN) {
    candidate = desc.toLowerCase().includes(name.toLowerCase()) ? desc : `${name} — ${desc}`;
  } else {
    const range = sub || category;
    const opening = ensureSentence(range ? `${name} from our ${range} range` : name);
    const shopLine = `Shop ${name} at ${SITE_NAME}, delivered across India.`;
    candidate = [opening, desc ? ensureSentence(desc) : null, shopLine].filter(Boolean).join(" ");
    // If the thin text pushes the shop line out, drop the thin text (it is
    // still preserved in the description draft) rather than truncating.
    if (candidate.length > META_MAX && desc && `${opening} ${shopLine}`.length <= META_MAX) {
      candidate = `${opening} ${shopLine}`;
    }
  }

  if (candidate.length > META_MAX) return truncateAtWord(candidate, META_MAX);

  candidate = ensureSentence(candidate);
  if (candidate.length < META_MIN) {
    for (const pad of metaPads(p, name)) {
      if (candidate.length >= META_MIN) break;
      if (candidate.toLowerCase().includes(pad.toLowerCase())) continue;
      const next = `${candidate} ${pad}`;
      if (next.length <= META_MAX) candidate = next;
    }
  }
  return candidate.length > META_MAX ? truncateAtWord(candidate, META_MAX) : candidate;
}

/**
 * DRAFT description (40+ words) for admin review — never treat as final copy.
 * Built only from known facts; any existing thin text is preserved verbatim at
 * the start. The bulk fix only writes this into empty/<20-char descriptions,
 * and only when the admin explicitly opts in; thin-but-real text is never
 * overwritten, the draft is just returned for review.
 */
function buildDescriptionDraft(p) {
  const name = cleanText(p?.name) || "This product";
  const category = cleanText(p?.category);
  const sub = cleanText(p?.subCategory);
  const colours = colorNames(p);
  const tags = tagList(p);
  const existing = String(p?.description || "").replace(/\s+/g, " ").trim();

  if (wordCount(existing) >= 40) return existing;

  const sentences = [];
  if (existing) sentences.push(ensureSentence(existing));
  else {
    const range = sub || category;
    sentences.push(ensureSentence(range ? `${name} is available from ${SITE_NAME} in our ${range} range` : `${name} is available from ${SITE_NAME}`));
  }
  if (category) {
    sentences.push(
      ensureSentence(
        `It is listed under ${category}${sub && sub.toLowerCase() !== category.toLowerCase() ? `, in the ${sub} section,` : ""} of our online store, together with the options shown on this page`,
      ),
    );
  }
  if (colours.length) sentences.push(ensureSentence(`Colour options for this product include ${listText(colours)}`));
  if (p?.isCustomizable) sentences.push("This product can be customised, so check the options on this page to see what can be personalised for your order.");
  if (tags.length) sentences.push(ensureSentence(`This listing is tagged ${listText(tags)}, which helps shoppers find it when searching the store`));
  sentences.push(
    ensureSentence(`Shop ${name} online at ${SITE_NAME} for delivery across India, and check the options on this page carefully before placing your order`),
  );

  // Generic, non-factual filler so even a name-only product reaches 40+ words.
  const filler = [
    "Take a moment to read the full listing, check every option shown, and make sure this is the right choice before you complete your order online.",
    "You can return to this page at any time using the product name, and browse the wider category in the store to compare the other options available.",
    "If anything on this page is unclear, please contact the store before ordering and we will be happy to help you choose the right option.",
  ];
  for (const f of filler) {
    if (wordCount(sentences.join(" ")) >= 45) break;
    sentences.push(f);
  }
  return sentences.join(" ");
}

/** Stored meta if usable (>= 50 chars, trimmed to 155 at a word boundary), else generated. */
function effectiveMetaDescription(p) {
  const stored = cleanText(p?.seoDescription);
  if (stored.length >= STORED_META_MIN) return truncateAtWord(stored, META_MAX);
  return buildMetaDescription(p);
}

/**
 * Stored keywords first; topped up with generated phrases when fewer than 6
 * are stored, so crawlers always see a full set. Capped at 10.
 */
function effectiveKeywords(p) {
  const stored = [];
  const seen = new Set();
  for (const k of Array.isArray(p?.seoKeywords) ? p.seoKeywords : []) {
    const v = cleanText(k).toLowerCase().slice(0, 60);
    if (!v || seen.has(v)) continue;
    seen.add(v);
    stored.push(v);
  }
  if (stored.length >= 6) return stored.slice(0, 10);
  for (const k of buildKeywords(p)) {
    if (stored.length >= 10) break;
    if (!seen.has(k)) {
      seen.add(k);
      stored.push(k);
    }
  }
  return stored;
}

module.exports = {
  SITE_NAME,
  META_MIN,
  META_MAX,
  STORED_META_MIN,
  cleanText,
  wordCount,
  colorNames,
  tagList,
  truncateAtWord,
  buildKeywords,
  buildMetaDescription,
  buildDescriptionDraft,
  effectiveMetaDescription,
  effectiveKeywords,
};
