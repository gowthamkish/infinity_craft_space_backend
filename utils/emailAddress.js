/**
 * Email address handling — ONE rule everywhere:
 *
 *   Store and compare emails exactly as entered, after trim + lowercase.
 *   Dots and "+tag" subaddresses in the local part are PRESERVED.
 *
 * Do NOT use express-validator's .normalizeEmail() (validator.js) here:
 * its defaults strip dots and "+tag" from Gmail addresses
 * (gmail_remove_dots / gmail_remove_subaddress), so a customer who
 * registered as first.last@gmail.com was silently stored as
 * firstlast@gmail.com. Login still worked (it normalised the same way)
 * but forgot-password, which only trim+lowercases, could never find
 * the account — the reset code was never sent.
 *
 * Backward compatibility for accounts already stored dotless: Gmail
 * itself ignores dots and "+tag" in the local part (and treats
 * googlemail.com as gmail.com), so for Gmail domains ONLY, login and
 * password-reset lookups fall back to a canonical comparison
 * (dots/"+tag" removed for comparison, never for storage). The OTP is
 * still sent to the stored address, which delivers to the same inbox.
 * Exact matches always win, and the fallback is used only when it
 * matches exactly one account, so dotted/dotless duplicates created
 * before this fix are never silently merged. Non-Gmail domains get
 * exact matching only — dots are significant there.
 */

const GMAIL_DOMAINS = new Set(["gmail.com", "googlemail.com"]);

/** Trim + lowercase only. Dots and plus-tags are preserved. */
function normalizeEmailAddress(value) {
  return typeof value === "string" ? value.trim().toLowerCase() : "";
}

function splitEmail(email) {
  const at = email.lastIndexOf("@");
  if (at <= 0 || at === email.length - 1) return null;
  return { local: email.slice(0, at), domain: email.slice(at + 1) };
}

function isGmailAddress(email) {
  const parts = splitEmail(normalizeEmailAddress(email));
  return Boolean(parts && GMAIL_DOMAINS.has(parts.domain));
}

/**
 * Gmail canonical form for COMPARISON ONLY (never store this):
 * dots and "+tag" removed from the local part, googlemail.com folded
 * to gmail.com. Returns null for non-Gmail addresses.
 */
function gmailCanonical(email) {
  const normalized = normalizeEmailAddress(email);
  const parts = splitEmail(normalized);
  if (!parts || !GMAIL_DOMAINS.has(parts.domain)) return null;
  const local = parts.local.split("+")[0].replace(/\./g, "");
  return local ? `${local}@gmail.com` : null;
}

/** True when two addresses are the same Gmail inbox (dots/plus ignored). */
function sameGmailInbox(a, b) {
  const ca = gmailCanonical(a);
  return Boolean(ca && ca === gmailCanonical(b));
}

const escapeRegExp = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Regex matching any stored Gmail variant of `email` (dots anywhere in
 * the local part, optional "+tag", gmail.com or googlemail.com), or
 * null for non-Gmail addresses. Used only as a lookup fallback when
 * the exact address is not found.
 */
function gmailVariantRegex(email) {
  const canonical = gmailCanonical(email);
  if (!canonical) return null;
  const local = canonical.split("@")[0];
  const dotted = [...local].map(escapeRegExp).join("\\.?");
  return new RegExp(`^\\.?${dotted}(\\+[^@]*)?@(gmail|googlemail)\\.com$`, "i");
}

/**
 * Find a user by email: exact (trim+lowercase) match first; for Gmail
 * addresses only, fall back to the single account whose stored
 * address is a dot/plus variant of the entered one (legacy dotless
 * storage). Returns null when there is no match or the Gmail fallback
 * is ambiguous (more than one variant account exists).
 *
 * `select` is an optional Mongoose select string applied to both
 * queries. The model is passed in to keep this util dependency-free
 * and unit-testable with a stub.
 */
async function findUserByEmail(User, rawEmail, select) {
  const email = normalizeEmailAddress(rawEmail);
  if (!email || !email.includes("@")) return null;

  const applySelect = (query) => (select ? query.select(select) : query);

  const exact = await applySelect(User.findOne({ email }));
  if (exact) return exact;

  const variantRe = gmailVariantRegex(email);
  if (!variantRe) return null;

  const candidates = await applySelect(User.find({ email: variantRe }).limit(2));
  const matches = (candidates || []).filter((u) => sameGmailInbox(u.email, email));
  return matches.length === 1 ? matches[0] : null;
}

module.exports = {
  normalizeEmailAddress,
  isGmailAddress,
  gmailCanonical,
  sameGmailInbox,
  gmailVariantRegex,
  findUserByEmail,
};
