/**
 * Bulk SEO fix ("Fix all" in Admin → SEO Health).
 *
 * Fills ONLY empty fields, deterministically, from facts already on each
 * product (see utils/seoFallback.js — no AI, no invented claims):
 *   - seoKeywords    when empty/missing
 *   - seoDescription when empty or shorter than 50 characters
 *   - description    ONLY when applyDescriptions is set AND the description is
 *                    empty/<20 chars. Thin-but-real text is never overwritten;
 *                    a draft is returned for the admin to review instead.
 *
 * Duplicate names/descriptions and single-photo products are reported with
 * suggestions, never auto-changed — those need a human decision.
 */
const Product = require("../models/Product");
const {
  buildKeywords,
  buildMetaDescription,
  buildDescriptionDraft,
  cleanText,
  wordCount,
  colorNames,
  STORED_META_MIN,
} = require("../utils/seoFallback");

const idOf = (p) => String(p?._id ?? p?.id ?? "");
const slugOf = (p) => p?.slug || null;
const descText = (p) => cleanText(p?.description);
const imageCount = (p) =>
  (p?.images?.length ? p.images : p?.image?.url ? [p.image] : []).filter((i) => i?.url).length;

/** Audit definitions: no description = <20 chars; thin = <20 words. */
const descriptionKind = (p) => {
  const d = descText(p);
  if (d.length < 20) return "none";
  if (wordCount(d) < 20) return "thin";
  return null;
};

/** Suggested unique name: append the first differentiator that actually differs within the group. */
function suggestedNames(group) {
  const candidates = [
    (p) => cleanText(p.subCategory),
    (p) => cleanText(p.category),
    (p) => colorNames(p)[0] || "",
    (p) => cleanText(p.tags?.[0]),
  ];
  const name = cleanText(group[0].name);
  const used = new Set([name.toLowerCase()]);
  return group.map((p, i) => {
    if (i === 0) return name; // first product keeps the name
    let suggestion = null;
    for (const pick of candidates) {
      const diff = pick(p);
      if (!diff || name.toLowerCase().includes(diff.toLowerCase())) continue;
      const values = new Set(group.map((g) => pick(g).toLowerCase()));
      if (values.size < 2) continue; // same for everyone — doesn't differentiate
      suggestion = `${name} – ${diff}`;
      break;
    }
    if (!suggestion) {
      const colour = colorNames(p)[0];
      suggestion = colour && !name.toLowerCase().includes(colour.toLowerCase()) ? `${name} – ${colour}` : `${name} – ${cleanText(p.subCategory) || cleanText(p.category) || "Variant"}`;
    }
    if (used.has(suggestion.toLowerCase())) {
      const suffix = slugOf(p)?.split("-").pop() || idOf(p).slice(-5);
      suggestion = `${suggestion} (${suffix})`;
    }
    used.add(suggestion.toLowerCase());
    return suggestion;
  });
}

function duplicateNames(products) {
  const groups = new Map();
  for (const p of products) {
    const key = cleanText(p.name).toLowerCase();
    if (!key) continue;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(p);
  }
  return [...groups.values()]
    .filter((g) => g.length > 1)
    .map((group) => {
      const suggestions = suggestedNames(group);
      return {
        name: cleanText(group[0].name),
        products: group.map((p, i) => ({ id: idOf(p), slug: slugOf(p), suggestedName: suggestions[i] })),
        suggestion:
          `Rename so each product has a unique name, e.g. "${suggestions[1]}". ` +
          "Renaming in admin does not change the existing slug/URL (a slug is only generated when empty), so links stay stable.",
      };
    });
}

function duplicateDescriptions(products) {
  const groups = new Map();
  for (const p of products) {
    const key = descText(p).toLowerCase();
    if (key.length < 40) continue; // same threshold as the audit
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(p);
  }
  return [...groups.values()]
    .filter((g) => g.length > 1)
    .map((group) => {
      const full = descText(group[0]);
      return {
        description: full.length > 200 ? `${full.slice(0, 200)}…` : full,
        descriptionLength: full.length,
        products: group.map((p) => ({
          id: idOf(p),
          name: p.name,
          slug: slugOf(p),
          // Unique variant built from this product's own name/category/colours.
          suggestedDescription: buildDescriptionDraft(p),
        })),
        suggestion:
          "Give each product its own description — a unique draft for each is included (suggestedDescription). " +
          "Check the drafts mention what actually differs (colour, category) before saving; if two products are truly identical, add the distinguishing detail by hand.",
      };
    });
}

/**
 * Pure plan over plain product objects. Nothing is written.
 * opts: { dryRun = true, applyDescriptions = false }
 */
function planBulkFix(products, opts = {}) {
  const dryRun = opts.dryRun !== false;
  const applyDescriptions = opts.applyDescriptions === true;
  const list = Array.isArray(products) ? products : [];

  const changes = [];
  const descriptionDrafts = [];
  const singlePhoto = [];
  let keywordsToFill = 0;
  let metaDescriptionsToFill = 0;
  let descriptionsToFill = 0;

  for (const p of list) {
    const fields = {};

    const storedKeywords = (Array.isArray(p.seoKeywords) ? p.seoKeywords : []).map((k) => cleanText(k)).filter(Boolean);
    if (storedKeywords.length === 0) {
      fields.seoKeywords = buildKeywords(p);
      keywordsToFill++;
    }

    if (cleanText(p.seoDescription).length < STORED_META_MIN) {
      fields.seoDescription = buildMetaDescription(p);
      metaDescriptionsToFill++;
    }

    const kind = descriptionKind(p);
    if (kind) {
      const draft = buildDescriptionDraft(p);
      const willApply = applyDescriptions && descText(p).length < 20;
      descriptionDrafts.push({
        id: idOf(p),
        name: p.name,
        slug: slugOf(p),
        kind, // "none" | "thin"
        wordCount: wordCount(p.description),
        draft,
        willApply,
      });
      if (willApply) {
        fields.description = draft;
        descriptionsToFill++;
      }
    }

    if (imageCount(p) === 1) singlePhoto.push({ id: idOf(p), name: p.name, slug: slugOf(p), imageCount: 1 });

    if (Object.keys(fields).length) {
      changes.push({ id: idOf(p), name: p.name, slug: slugOf(p), fields, fieldNames: Object.keys(fields) });
    }
  }

  const dupNames = duplicateNames(list);
  const dupDescs = duplicateDescriptions(list);
  const thinDescriptions = descriptionDrafts.filter((d) => d.kind === "thin");
  const noDescriptions = descriptionDrafts.filter((d) => d.kind === "none");

  return {
    dryRun,
    applyDescriptions,
    applied: false, // applyBulkFix flips this when it actually writes
    counts: {
      totalProducts: list.length,
      changedProducts: changes.length,
      keywordsToFill,
      metaDescriptionsToFill,
      descriptionsToFill,
      duplicateNameGroups: dupNames.length,
      duplicateDescriptionGroups: dupDescs.length,
      singlePhoto: singlePhoto.length,
      thinDescriptions: thinDescriptions.length,
      noDescriptions: noDescriptions.length,
    },
    changes,
    duplicateNames: dupNames,
    duplicateDescriptions: dupDescs,
    singlePhoto,
    descriptionDrafts,
    thinDescriptions,
    noDescriptions,
  };
}

const PRODUCT_FIELDS =
  "name slug description category subCategory tags colors isCustomizable seoDescription seoKeywords images image";

/**
 * Load active products, plan, and (unless dryRun) write the fills.
 * Each field is written with a guard filter so a value an admin saved in the
 * meantime is never overwritten.
 */
async function applyBulkFix({ dryRun = true, applyDescriptions = false } = {}) {
  const isDryRun = dryRun !== false;
  const products = await Product.find({ isActive: { $ne: false } }).select(PRODUCT_FIELDS).lean();
  const report = planBulkFix(products, { dryRun: isDryRun, applyDescriptions: applyDescriptions === true });
  if (isDryRun) return report;
  if (report.changes.length === 0) {
    report.applied = true;
    report.writeResult = { matchedCount: 0, modifiedCount: 0 };
    return report;
  }

  const now = new Date();
  const ops = [];
  const shortTextGuard = (field, max) => ({
    $expr: { $lt: [{ $strLenCP: { $trim: { input: { $ifNull: [`$${field}`, ""] } } } }, max] },
  });
  for (const change of report.changes) {
    const { fields } = change;
    if (fields.seoKeywords) {
      ops.push({
        updateOne: {
          // Only while still no real keyword is stored (missing/empty/blank entries).
          filter: { _id: change.id, seoKeywords: { $not: { $elemMatch: { $regex: /\S/ } } } },
          update: { $set: { seoKeywords: fields.seoKeywords, updatedAt: now } },
        },
      });
    }
    if (fields.seoDescription) {
      ops.push({
        updateOne: {
          filter: { _id: change.id, ...shortTextGuard("seoDescription", STORED_META_MIN) },
          update: { $set: { seoDescription: fields.seoDescription, updatedAt: now } },
        },
      });
    }
    if (fields.description) {
      ops.push({
        updateOne: {
          filter: { _id: change.id, ...shortTextGuard("description", 20) },
          update: { $set: { description: fields.description, updatedAt: now } },
        },
      });
    }
  }

  const result = await Product.bulkWrite(ops, { ordered: false });
  report.applied = true;
  report.writeResult = { matchedCount: result.matchedCount, modifiedCount: result.modifiedCount };
  return report;
}

module.exports = { planBulkFix, applyBulkFix, duplicateNames, duplicateDescriptions, descriptionKind, imageCount };
