const test = require("node:test");
const assert = require("node:assert/strict");
const { getOrderCustomer, withCustomerFields } = require("../utils/orderCustomer");

test("registered order uses populated username", () => {
  const c = getOrderCustomer({
    userId: { username: "Asha", email: "asha@example.com" },
    shippingAddress: { phone: "9000000001" },
  });
  assert.equal(c.name, "Asha");
  assert.equal(c.isGuest, false);
});

test("guest order uses guestContact and flags guest", () => {
  const c = getOrderCustomer({
    userId: null,
    guestContact: { name: "Meera", email: "meera@example.com", phone: "9000000003" },
  });
  assert.deepEqual(c, { name: "Meera", email: "meera@example.com", phone: "9000000003", isGuest: true });
});

test("guest name wins over email; shipping/email fallbacks; Unknown last", () => {
  assert.equal(getOrderCustomer({ userId: null, shippingAddress: { fullName: "Ship" } }).name, "Ship");
  assert.equal(getOrderCustomer({ userId: { email: "only@example.com" } }).name, "only@example.com");
  assert.equal(getOrderCustomer({ userId: null }).name, "Unknown");
});

test("withCustomerFields attaches flat admin fields, keeps originals", () => {
  const out = withCustomerFields({
    _id: "o1",
    userId: null,
    guestContact: { name: "Meera", email: "meera@example.com", phone: "9000000003" },
  });
  assert.equal(out.customerName, "Meera");
  assert.equal(out.customerEmail, "meera@example.com");
  assert.equal(out.customerPhone, "9000000003");
  assert.equal(out.isGuest, true);
  assert.equal(out.guestContact.name, "Meera");
});
