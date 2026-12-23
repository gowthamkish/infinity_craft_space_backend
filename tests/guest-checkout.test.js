const { test } = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");

const {
  normalizeEmail,
  normalizePhone,
  parseGuestDetails,
  validateGuestShippingAddress,
  isGuestOrder,
  customerContactForOrder,
  guestMatchesOrder,
  serializeOrderForCustomer,
} = require("../utils/guestCheckout");
const Order = require("../models/Order");
const Coupon = require("../models/Coupon");
const { evaluateCoupon, recordCouponUse, CouponError } = require("../utils/coupons");

// ── Normalisation ────────────────────────────────────────────────────────────
test("email normalisation trims, lowercases and rejects junk", () => {
  assert.equal(normalizeEmail("  Guest@Example.COM "), "guest@example.com");
  assert.equal(normalizeEmail("not-an-email"), null);
  assert.equal(normalizeEmail("a@b"), null);
  assert.equal(normalizeEmail("a b@example.com"), null);
  assert.equal(normalizeEmail(""), null);
  assert.equal(normalizeEmail(undefined), null);
  assert.equal(normalizeEmail({ $gt: "" }), null);
});

test("phone normalisation strips +91 / 91 / 0 prefixes and separators", () => {
  assert.equal(normalizePhone("9876543210"), "9876543210");
  assert.equal(normalizePhone("+91 98765 43210"), "9876543210");
  assert.equal(normalizePhone("919876543210"), "9876543210");
  assert.equal(normalizePhone("098765-43210"), "9876543210");
  assert.equal(normalizePhone("12345"), null);
  assert.equal(normalizePhone("+1 555 123 4567"), null);
  assert.equal(normalizePhone(""), null);
  assert.equal(normalizePhone(null), null);
});

// ── Guest detail parsing ─────────────────────────────────────────────────────
test("guest details parse from the canonical guest object", () => {
  const parsed = parseGuestDetails({
    guest: { name: "  Asha   Rao ", email: "ASHA@example.com", phone: "+91 98765 43210" },
    shippingAddress: { phone: "9876543210" },
  });
  assert.equal(parsed.provided, true);
  assert.deepEqual(parsed.errors, []);
  assert.deepEqual(parsed.guest, { name: "Asha Rao", email: "asha@example.com", phone: "9876543210" });
});

test("guest details tolerate top-level and shippingAddress shapes", () => {
  const top = parseGuestDetails({ name: "Asha Rao", email: "asha@example.com", phone: "9876543210" });
  assert.deepEqual(top.guest, { name: "Asha Rao", email: "asha@example.com", phone: "9876543210" });

  // Phone already collected in the shipping form; only name/email are new.
  const viaAddress = parseGuestDetails({
    guest: { name: "Asha Rao", email: "asha@example.com" },
    shippingAddress: { phone: "9876543210" },
  });
  assert.equal(viaAddress.guest.phone, "9876543210");
});

test("no guest details at all is 'not provided' (caller returns 401)", () => {
  for (const body of [{}, { items: [] }, { guest: {} }, { shippingAddress: { street: "x" } }]) {
    const parsed = parseGuestDetails(body);
    assert.equal(parsed.provided, false);
    assert.equal(parsed.guest, null);
  }
});

test("partial or invalid guest details produce field errors (caller returns 400)", () => {
  const parsed = parseGuestDetails({ guest: { name: "A", email: "nope", phone: "123" } });
  assert.equal(parsed.provided, true);
  assert.equal(parsed.guest, null);
  assert.deepEqual(parsed.errors.map((e) => e.field), ["name", "email", "phone"]);

  const missingEmail = parseGuestDetails({ guest: { name: "Asha Rao", phone: "9876543210" } });
  assert.deepEqual(missingEmail.errors.map((e) => e.field), ["email"]);
});

// ── Guest shipping address ───────────────────────────────────────────────────
const GUEST = { name: "Asha Rao", email: "asha@example.com", phone: "9876543210" };

test("guest shipping address must be complete", () => {
  const ok = validateGuestShippingAddress(
    { street: "12 MG Road", city: "Bengaluru", state: "Karnataka", zipCode: "560001", country: "India" },
    GUEST,
  );
  assert.deepEqual(ok.errors, []);
  assert.equal(ok.address.phone, "9876543210"); // falls back to guest phone

  const bad = validateGuestShippingAddress({ street: "", city: "Bengaluru", zipCode: "56" }, GUEST);
  assert.equal(bad.address, null);
  assert.deepEqual(bad.errors.map((e) => e.field), ["street", "state", "zipCode"]);
});

test("guest shipping address keeps a distinct delivery phone, normalised", () => {
  const ok = validateGuestShippingAddress(
    { street: "12 MG Road", city: "Bengaluru", state: "Karnataka", zipCode: "560001", phone: "+91 90000 00001" },
    GUEST,
  );
  assert.equal(ok.address.phone, "9000000001");
  assert.equal(ok.address.country, "India");
});

// ── Customer contact resolution ──────────────────────────────────────────────
test("customer contact resolves for guest and registered orders", () => {
  const guestOrder = { userId: null, guestContact: GUEST, shippingAddress: { phone: "9000000001" } };
  assert.equal(isGuestOrder(guestOrder), true);
  assert.deepEqual(customerContactForOrder(guestOrder, null), {
    _id: null, username: "Asha Rao", name: "Asha Rao",
    email: "asha@example.com", phone: "9876543210", isGuest: true,
  });

  const user = { _id: "u1", username: "asha", email: "asha@example.com" };
  const contact = customerContactForOrder({ userId: "u1", shippingAddress: { phone: "9876543210" } }, user);
  assert.equal(contact.isGuest, false);
  assert.equal(contact._id, "u1");
  assert.equal(contact.phone, "9876543210");

  assert.equal(isGuestOrder({ userId: "u1", guestContact: GUEST }), false);
  assert.equal(isGuestOrder(null), false);
});

// ── Guest tracking match ─────────────────────────────────────────────────────
test("guest tracking requires an exact email or phone match on a guest order", () => {
  const order = { userId: null, guestContact: GUEST };
  assert.equal(guestMatchesOrder(order, { email: " ASHA@example.com " }), true);
  assert.equal(guestMatchesOrder(order, { phone: "+91 98765 43210" }), true);
  assert.equal(guestMatchesOrder(order, { email: "asha@example.com", phone: "9876543210" }), true);
  // Both supplied → both must match
  assert.equal(guestMatchesOrder(order, { email: "asha@example.com", phone: "9000000001" }), false);
  assert.equal(guestMatchesOrder(order, { email: "other@example.com" }), false);
  assert.equal(guestMatchesOrder(order, { phone: "9000000001" }), false);
  assert.equal(guestMatchesOrder(order, {}), false);
  assert.equal(guestMatchesOrder(order, { email: "not-an-email" }), false);
  // A registered customer's order never matches guest lookup
  assert.equal(guestMatchesOrder({ userId: "u1", guestContact: GUEST }, { email: "asha@example.com" }), false);
  assert.equal(guestMatchesOrder(null, { email: "asha@example.com" }), false);
});

// ── Verify-payment response shape ────────────────────────────────────────────
test("serialised order carries confirmation fields but not the signature", () => {
  const order = new Order({
    guestContact: GUEST,
    items: [{
      product: { _id: new mongoose.Types.ObjectId(), name: "Bouquet", price: 499, category: "Flowers", subCategory: "Crochet" },
      quantity: 1, totalPrice: 499,
    }],
    subtotal: 499, shipping: 50, totalAmount: 549,
    shippingAddress: { street: "12 MG Road", city: "Bengaluru", state: "Karnataka", country: "India", zipCode: "560001", phone: "9876543210" },
    status: "confirmed", paymentStatus: "completed",
    razorpayOrderId: "order_x", razorpayPaymentId: "pay_x", razorpaySignature: "secret-sig",
  });
  const out = serializeOrderForCustomer(order);
  assert.equal(out.isGuest, true);
  assert.equal(out.razorpaySignature, undefined);
  assert.equal(out.totalAmount, 549);
  assert.equal(out.items[0].product.name, "Bouquet");
  assert.equal(out.shippingAddress.city, "Bengaluru");
  assert.equal(out.guestContact.email, "asha@example.com");
  assert.equal(out.status, "confirmed");
  assert.ok(out.createdAt);
});

// ── Order model: user XOR guest contact ──────────────────────────────────────
const baseOrder = () => ({
  items: [{
    product: { _id: new mongoose.Types.ObjectId(), name: "Bouquet", price: 499, category: "Flowers", subCategory: "Crochet" },
    quantity: 1, totalPrice: 499,
  }],
  subtotal: 499, totalAmount: 499,
  shippingAddress: { street: "12 MG Road", city: "Bengaluru", state: "Karnataka", country: "India", zipCode: "560001" },
});

test("order validates with a guest contact and no user", async () => {
  const order = new Order({ ...baseOrder(), guestContact: GUEST });
  await order.validate();
  assert.equal(order.userId, null);
});

test("order validates with a user and no guest contact", async () => {
  const order = new Order({ ...baseOrder(), userId: new mongoose.Types.ObjectId() });
  await order.validate();
});

test("order with neither user nor guest contact is rejected", async () => {
  const order = new Order(baseOrder());
  await assert.rejects(order.validate(), /required/);
});

test("order with a partial guest contact is rejected", async () => {
  const order = new Order({ ...baseOrder(), guestContact: { email: "asha@example.com" } });
  await assert.rejects(order.validate(), /guestContact\.(name|phone)/);
});

// ── Coupons for guests ───────────────────────────────────────────────────────
test("coupon per-customer limit applies to guests by email", async () => {
  const coupon = {
    code: "WELCOME10", discountType: "percentage", discountValue: 10,
    maxUsesPerUser: 1, useCount: 3, usedBy: [],
  };
  const origFindOne = Coupon.findOne;
  const origCount = Order.countDocuments;
  Coupon.findOne = () => ({ lean: async () => coupon });
  try {
    Order.countDocuments = async () => 1; // already bought with this code
    await assert.rejects(
      evaluateCoupon({ code: "WELCOME10", subtotal: 1000, guestEmail: "asha@example.com" }),
      CouponError,
    );
    Order.countDocuments = async () => 0;
    const { discount } = await evaluateCoupon({ code: "WELCOME10", subtotal: 1000, guestEmail: "asha@example.com" });
    assert.equal(discount, 100);
  } finally {
    Coupon.findOne = origFindOne;
    Order.countDocuments = origCount;
  }
});

test("recording a guest coupon use only moves the global counter", async () => {
  const origUpdate = Coupon.updateOne;
  const calls = [];
  Coupon.updateOne = async (...args) => { calls.push(args); return { matchedCount: 1 }; };
  try {
    await recordCouponUse("WELCOME10", null);
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0][1], { $inc: { useCount: 1 } });
  } finally {
    Coupon.updateOne = origUpdate;
  }
});
