/**
 * Guest checkout helpers — pure functions, no DB / Razorpay, so they can be
 * unit-tested directly (tests/guest-checkout.test.js).
 *
 * A guest order has no `userId`; instead it carries `guestContact`
 * { name, email, phone }. Everything downstream (emails, WhatsApp, admin,
 * invoices) resolves the customer through customerContactForOrder() so a
 * guest and a registered customer look the same to those callers.
 */
const crypto = require("crypto");

// Deliberately simple: one @, a dot in the domain, no spaces. The address is
// only used to send the confirmation email, so a typo costs the guest their
// receipt — not a security boundary.
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

function normalizeEmail(value) {
  const email = String(value ?? "").trim().toLowerCase();
  return email && email.length <= 254 && EMAIL_RE.test(email) ? email : null;
}

/**
 * Normalise an Indian mobile number to its bare 10 digits.
 * Accepts "+91 98765 43210", "919876543210", "09876543210", "98765-43210".
 * Returns null for anything that is not a 10-digit number after stripping
 * the country/trunk prefix (matches the 10-digit rule in validators.js).
 */
function normalizePhone(value) {
  let digits = String(value ?? "").replace(/\D/g, "");
  if (digits.length === 12 && digits.startsWith("91")) digits = digits.slice(2);
  else if (digits.length === 11 && digits.startsWith("0")) digits = digits.slice(1);
  return /^[0-9]{10}$/.test(digits) ? digits : null;
}

const cleanName = (value) => String(value ?? "").trim().replace(/\s+/g, " ").slice(0, 100);

/**
 * Pull guest contact details out of a checkout request body.
 *
 * Accepted shapes (the frontend sends `guest`; the rest are tolerated so a
 * payload-shape mismatch never blocks a paying customer):
 *   { guest: { name, email, phone } }
 *   { guestDetails | guestContact | customer: { name, email, phone } }
 *   { name, email, phone } / { guestName, guestEmail, guestPhone }
 *   name/email may also ride inside shippingAddress; phone falls back to
 *   shippingAddress.phone (the checkout form already collects it there).
 *
 * @returns {{ provided: boolean, guest: ?{name,email,phone}, errors: Array<{field,message}> }}
 *   provided=false means the caller sent no guest details at all (→ 401,
 *   same as before guest checkout existed). provided=true with errors means
 *   they tried but something is invalid (→ 400 with field errors).
 */
function parseGuestDetails(body = {}) {
  const nested = [body.guest, body.guestDetails, body.guestContact, body.customer]
    .find((v) => v && typeof v === "object" && !Array.isArray(v)) || {};
  const address = body.shippingAddress && typeof body.shippingAddress === "object"
    ? body.shippingAddress
    : {};

  const raw = {
    name: nested.name ?? nested.fullName ?? body.guestName ?? body.name ?? address.name ?? address.fullName,
    email: nested.email ?? body.guestEmail ?? body.email ?? address.email,
    phone: nested.phone ?? nested.mobile ?? body.guestPhone ?? body.phone ?? address.phone,
  };

  const provided = [raw.name, raw.email, raw.phone]
    .some((v) => String(v ?? "").trim() !== "");
  if (!provided) return { provided: false, guest: null, errors: [] };

  const errors = [];
  const name = cleanName(raw.name);
  if (name.length < 2) {
    errors.push({ field: "name", message: "Please enter your full name" });
  }
  const email = normalizeEmail(raw.email);
  if (!email) {
    errors.push({ field: "email", message: "Please enter a valid email address" });
  }
  const phone = normalizePhone(raw.phone);
  if (!phone) {
    errors.push({ field: "phone", message: "Please enter a valid 10-digit mobile number" });
  }

  return {
    provided: true,
    guest: errors.length ? null : { name, email, phone },
    errors,
  };
}

/**
 * Strict shipping-address validation for guests. Logged-in checkout keeps its
 * historical lenient defaults ("Address not provided" etc.); a guest order
 * has no account to fall back on, so the address must be complete and real
 * before we take payment. Field rules mirror addressValidation in
 * middlewares/validators.js.
 *
 * @returns {{ address: ?object, errors: Array<{field,message}> }}
 */
function validateGuestShippingAddress(shippingAddress, guest) {
  const a = shippingAddress && typeof shippingAddress === "object" ? shippingAddress : {};
  const errors = [];
  const field = (value, name, message, max) => {
    const v = String(value ?? "").trim();
    if (!v || v.length > max) errors.push({ field: name, message });
    return v;
  };

  const street = field(a.street, "street", "Please enter your street address", 500);
  const city = field(a.city, "city", "Please enter your city", 100);
  const state = field(a.state, "state", "Please enter your state", 100);
  const zipCode = String(a.zipCode ?? "").trim();
  if (!/^[0-9]{5,10}$/.test(zipCode)) {
    errors.push({ field: "zipCode", message: "Please enter a valid PIN code" });
  }
  const country =
    String(a.country || "India").replace(/\s*\(.*?\)\s*/g, "").trim().slice(0, 100) || "India";
  // Delivery phone: the address's own phone if given, else the guest's.
  const phone = normalizePhone(a.phone) || guest?.phone || null;
  if (!phone) {
    errors.push({ field: "phone", message: "Please enter a valid 10-digit mobile number" });
  }

  return {
    address: errors.length ? null : { street, city, state, country, zipCode, phone },
    errors,
  };
}

const isGuestOrder = (order) => !!order && !order.userId && !!order.guestContact?.email;

/**
 * Who to contact about this order, guest or registered. Shape matches what
 * the email/WhatsApp templates already read off a User document
 * (username/name/email/phone), so those callers need no guest branch.
 */
function customerContactForOrder(order, user) {
  if (user?.email || user?.username) {
    return {
      _id: user._id || null,
      username: user.username || user.name || "",
      name: user.name || user.username || "",
      email: user.email || "",
      phone: user.phone || order?.shippingAddress?.phone || "",
      isGuest: false,
    };
  }
  const guest = order?.guestContact || {};
  return {
    _id: null,
    username: guest.name || "",
    name: guest.name || "",
    email: guest.email || "",
    phone: guest.phone || order?.shippingAddress?.phone || "",
    isGuest: true,
  };
}

// Constant-time string equality (via digests, so length doesn't leak either).
function safeEqual(a, b) {
  const x = crypto.createHash("sha256").update(String(a)).digest();
  const y = crypto.createHash("sha256").update(String(b)).digest();
  return crypto.timingSafeEqual(x, y);
}

/**
 * Guest order-tracking proof: the order must be a guest order and the
 * supplied email and/or phone must exactly match the guest contact on it
 * (after the same normalisation used at checkout). If both are supplied,
 * both must match. Registered customers' orders never match here — they
 * track through their account.
 */
function guestMatchesOrder(order, { email, phone } = {}) {
  if (!isGuestOrder(order)) return false;
  const wantedEmail = email != null && String(email).trim() !== "" ? normalizeEmail(email) : null;
  const wantedPhone = phone != null && String(phone).trim() !== "" ? normalizePhone(phone) : null;
  if (!wantedEmail && !wantedPhone) return false;
  if (wantedEmail && !safeEqual(wantedEmail, String(order.guestContact.email).toLowerCase())) return false;
  if (wantedPhone && !safeEqual(wantedPhone, normalizePhone(order.guestContact.phone) || "")) return false;
  return true;
}

/**
 * The order as returned to the customer (verify-payment response). Same
 * fields the confirmation screen already consumes, minus the Razorpay
 * signature, which the browser has no further use for.
 */
function serializeOrderForCustomer(order) {
  if (!order) return null;
  const plain = typeof order.toObject === "function" ? order.toObject() : { ...order };
  delete plain.razorpaySignature;
  return { ...plain, isGuest: isGuestOrder(plain) };
}

module.exports = {
  normalizeEmail,
  normalizePhone,
  parseGuestDetails,
  validateGuestShippingAddress,
  isGuestOrder,
  customerContactForOrder,
  guestMatchesOrder,
  serializeOrderForCustomer,
};
