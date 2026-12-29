const { test } = require("node:test");
const assert = require("node:assert/strict");
const bcrypt = require("bcryptjs");

process.env.JWT_SECRET = process.env.JWT_SECRET || "test-access-secret";
process.env.JWT_REFRESH_SECRET = process.env.JWT_REFRESH_SECRET || "test-refresh-secret";

const User = require("../models/User");
const Cart = require("../models/Cart");
const PushToken = require("../models/PushToken");
const AbandonedCart = require("../models/AbandonedCart");
const QnA = require("../models/QnA");
const Review = require("../models/Review");
const StockAlert = require("../models/StockAlert");
const NewsletterSubscriber = require("../models/NewsletterSubscriber");
const ChatLog = require("../models/ChatLog");
const { deleteAccount } = require("../controllers/authController");
const { protect, generateAccessToken } = require("../middlewares/authMiddleware");

const USER_ID = "507f1f77bcf86cd799439011";
const PASSWORD = "correct-horse-battery-staple";

const fakeRes = () => {
  const res = { statusCode: 200, body: null, clearedCookies: [] };
  res.status = (code) => { res.statusCode = code; return res; };
  res.json = (body) => { res.body = body; return res; };
  res.clearCookie = (name) => { res.clearedCookies.push(name); return res; };
  return res;
};

// Run deleteAccount with the DB layer stubbed (same style as capacitor.test.js):
// record every deleteMany/updateMany/updateOne so tests can assert exactly
// what would be removed or anonymised.
const runDelete = async ({ user, body }) => {
  const calls = [];
  const record = (label) => async (...args) => { calls.push({ label, args }); return {}; };
  const stubs = [
    [User, "findById", async () => user],
    [User, "updateOne", record("User.updateOne")],
    [Cart, "deleteMany", record("Cart.deleteMany")],
    [PushToken, "deleteMany", record("PushToken.deleteMany")],
    [AbandonedCart, "deleteMany", record("AbandonedCart.deleteMany")],
    [StockAlert, "deleteMany", record("StockAlert.deleteMany")],
    [NewsletterSubscriber, "deleteMany", record("NewsletterSubscriber.deleteMany")],
    [ChatLog, "deleteMany", record("ChatLog.deleteMany")],
    [QnA, "updateMany", record("QnA.updateMany")],
    [Review, "updateMany", record("Review.updateMany")],
  ];
  const originals = stubs.map(([model, method]) => [model, method, model[method]]);
  for (const [model, method, fn] of stubs) model[method] = fn;
  try {
    const res = fakeRes();
    await deleteAccount({ user: { _id: USER_ID }, body }, res);
    return { res, calls };
  } finally {
    for (const [model, method, fn] of originals) model[method] = fn;
  }
};

const makeUser = async (overrides = {}) => ({
  _id: USER_ID,
  username: "Priya",
  email: "priya@example.com",
  // Low cost keeps the test fast; bcrypt.compare honours the stored cost.
  password: await bcrypt.hash(PASSWORD, 4),
  isAdmin: false,
  role: "customer",
  deletedAt: null,
  ...overrides,
});

test("missing password is rejected and nothing is touched", async () => {
  const { res, calls } = await runDelete({ user: await makeUser(), body: {} });
  assert.equal(res.statusCode, 400);
  assert.match(res.body.error, /current password/);
  assert.deepEqual(calls, []);
});

test("wrong password is rejected and nothing is deleted", async () => {
  const { res, calls } = await runDelete({
    user: await makeUser(),
    body: { password: "not-the-password" },
  });
  assert.equal(res.statusCode, 400);
  assert.match(res.body.error, /Incorrect password/);
  assert.deepEqual(calls, []);
  assert.deepEqual(res.clearedCookies, []);
});

test("staff/admin accounts cannot self-delete, even with the right password", async () => {
  for (const overrides of [
    { role: "staff" },
    { role: "admin", isAdmin: true },
    { role: "superadmin", isAdmin: true },
    { role: "customer", isAdmin: true }, // legacy flag on its own still blocks
  ]) {
    const { res, calls } = await runDelete({
      user: await makeUser(overrides),
      body: { password: PASSWORD },
    });
    assert.equal(res.statusCode, 400, JSON.stringify(overrides));
    assert.match(res.body.error, /contact support/i);
    assert.deepEqual(calls, []);
  }
});

test("success deletes personal data and tombstones the user", async () => {
  const user = await makeUser();
  const { res, calls } = await runDelete({ user, body: { password: PASSWORD } });

  assert.equal(res.statusCode, 200);
  assert.match(res.body.message, /deleted/);
  assert.deepEqual(res.clearedCookies.sort(), ["refreshToken", "token"]);

  const byLabel = (label) => calls.filter((c) => c.label === label).map((c) => c.args);
  assert.deepEqual(byLabel("Cart.deleteMany"), [[{ userId: USER_ID }]]);
  assert.deepEqual(byLabel("PushToken.deleteMany"), [[{ user: USER_ID }]]);
  assert.deepEqual(byLabel("AbandonedCart.deleteMany"), [[{ user: USER_ID }]]);
  assert.deepEqual(byLabel("ChatLog.deleteMany"), [[{ userId: USER_ID }]]);
  assert.deepEqual(byLabel("StockAlert.deleteMany"), [
    [{ $or: [{ userId: USER_ID }, { email: { $in: ["priya@example.com"] } }] }],
  ]);
  assert.deepEqual(byLabel("NewsletterSubscriber.deleteMany"), [
    [{ email: { $in: ["priya@example.com"] } }],
  ]);

  // Q&A display name/email anonymised on questions and answers.
  const qnaCalls = byLabel("QnA.updateMany");
  assert.equal(qnaCalls.length, 2);
  assert.deepEqual(qnaCalls[0][1], {
    $set: { userName: "Deleted user" },
    $unset: { userEmail: "" },
  });
  assert.deepEqual(qnaCalls[1][1], { $set: { "answers.$[a].userName": "Deleted user" } });
  assert.deepEqual(qnaCalls[1][2], { arrayFilters: [{ "a.user": USER_ID }] });

  // Tombstone update: scrubbed identity, sessions revoked, deletedAt stamped.
  const [tombstone] = byLabel("User.updateOne");
  assert.deepEqual(tombstone[0], { _id: USER_ID });
  const { $set, $unset } = tombstone[1];
  assert.equal($set.username, "Deleted user");
  assert.equal($set.email, `deleted+${USER_ID}@deleted.invalid`);
  assert.equal($set.isAdmin, false);
  assert.equal($set.role, "customer");
  assert.deepEqual($set.addresses, []);
  assert.deepEqual($set.wishlist, []);
  assert.deepEqual($set.securityQuestions, []);
  assert.equal($set.hasSecurityQuestions, false);
  assert.deepEqual($set.refreshTokens, []);
  assert.ok($set.deletedAt instanceof Date);
  assert.ok($set.passwordChangedAt instanceof Date);
  assert.deepEqual(Object.keys($unset).sort(), [
    "avatar",
    "googleId",
    "passwordResetOtpAttempts",
    "passwordResetOtpExpiry",
    "passwordResetOtpHash",
    "previousPasswordHash",
    "referralCode",
    "resetToken",
    "resetTokenExpiry",
    "verificationToken",
    "verificationTokenExpiry",
  ]);

  // The replacement password hash must not match the customer's password.
  assert.notEqual($set.password, user.password);
  assert.equal(await bcrypt.compare(PASSWORD, $set.password), false);
});

test("protect rejects a deleted (tombstone) account's still-valid token", async () => {
  const originalFindById = User.findById;
  User.findById = () => ({
    select: async () => ({ _id: USER_ID, deletedAt: new Date() }),
  });
  try {
    const res = fakeRes();
    let nextCalled = false;
    await protect(
      {
        cookies: {},
        headers: { authorization: `Bearer ${generateAccessToken(USER_ID)}` },
      },
      res,
      () => { nextCalled = true; },
    );
    assert.equal(nextCalled, false);
    assert.equal(res.statusCode, 401);
    assert.equal(res.body.code, "ACCOUNT_DELETED");
  } finally {
    User.findById = originalFindById;
  }
});
