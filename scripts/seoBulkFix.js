/**
 * Bulk SEO fix from the command line (same logic as Admin → SEO Health → Fix all).
 *
 *   node scripts/seoBulkFix.js                        dry run — prints the JSON report, writes nothing
 *   node scripts/seoBulkFix.js --apply                fill empty seoKeywords + empty/short seoDescription
 *   node scripts/seoBulkFix.js --apply --descriptions also fill empty/<20-char descriptions with drafts
 *                                                     (thin-but-real descriptions are never overwritten)
 *
 * Connects with MONGO_URI from backend/.env — check which database that points
 * at before using --apply.
 */
const args = process.argv.slice(2);
const KNOWN = new Set(["--apply", "--descriptions", "--help", "-h"]);
const unknown = args.filter((a) => !KNOWN.has(a));

if (args.includes("--help") || args.includes("-h")) {
  console.log("Usage: node scripts/seoBulkFix.js [--apply] [--descriptions]\n  (no flags)      dry run, prints JSON report\n  --apply         write empty keywords/meta descriptions\n  --descriptions  with --apply, also write drafts into empty descriptions");
  process.exit(0);
}
if (unknown.length) {
  console.error(`Unknown option(s): ${unknown.join(", ")} — try --help`);
  process.exit(2);
}

require("dotenv").config({ path: require("path").resolve(__dirname, "../.env") });
const mongoose = require("mongoose");
const { applyBulkFix } = require("../services/seoBulkFix");

(async () => {
  const apply = args.includes("--apply");
  const descriptions = args.includes("--descriptions");
  if (!process.env.MONGO_URI) {
    console.error("MONGO_URI is not set (backend/.env) — cannot connect.");
    process.exit(1);
  }
  if (descriptions && !apply) console.error("Note: --descriptions without --apply is a preview only; nothing will be written.");
  if (!apply) console.error("Dry run — nothing will be written. Pass --apply to save.");
  await mongoose.connect(process.env.MONGO_URI);
  try {
    const report = await applyBulkFix({ dryRun: !apply, applyDescriptions: descriptions });
    console.log(JSON.stringify({ success: true, ...report }, null, 2));
  } finally {
    await mongoose.disconnect();
  }
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
