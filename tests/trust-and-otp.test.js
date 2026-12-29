const { test } = require("node:test");
const assert = require("node:assert/strict");
const bcrypt = require("bcryptjs");

process.env.JWT_SECRET = "test-access-secret";
process.env.JWT_REFRESH_SECRET = "test-refresh-secret";

const User = require("../models/User");
const Product = require("../models/Product");
const Review = require("../models/Review");
const PasswordResetLog = require("../models/PasswordResetLog");
const emailService = require("../utils/emailService");
const { getPublicStats } = require("../controllers/statsController");
const {
  forgotPassword,
  resetPassword,
  securityQuestionsGone,
  getSecurityQuestionsStatus,
} = require("../controllers/passwordResetController");
const { register } = require("../controllers/authController");
const {
  extractProductLinkKeys,
  findDeadProductLinks,
} = require("../utils/productLinks");

const USER_ID = "507f1f77bcf86cd799439011";
const GENERIC_FORGOT = {
  success: true,
  message: "If an account exists for that email, a reset code has been sent.",
};

const fakeRes = () => {
  const res = { statusCode: 200, body: null, headers: {}, cookies: [] };
  res.status = (code) => { res.statusCode = code; return res; };
  res.json = (body) => { res.body = body; return res; };
  res.set = (name, value) => { res.headers[name] = value; return res; };
  res.cookie = (name) => { res.cookies.push(name); return res; };
  return res;
};

const fakeReq = (body = {}) => ({
  body,
  ip: "203.0.113.9",
  headers: { "user-agent": "node-test" },
});

// Swap model/mailer methods for the duration of fn, restoring afterwards
// (same stubbing style as account-deletion.test.js — no live DB or mail).
const withStubs = async (stubs, fn) => {
  const originals = stubs.map(([obj, method]) => [obj, method, obj[method]]);
  for (const [obj, method, impl] of stubs) obj[method] = impl;
  try {
    return await fn();
  } finally {
    for (const [obj, method, impl] of originals) obj[method] = impl;
  }
};

const auditStub = [PasswordResetLog, "create", async () => ({})];

// ── GET /api/stats/public ────────────────────────────────────────────────────

const reviewChain = (rows) => {
  const chain = {};
  for (const m of ["sort", "limit", "populate", "select"]) {
    chain[m] = () => chain;
  }
  chain.lean = async () => rows;
  return chain;
};

test("public stats: shape, 1-decimal average, testimonials without emails", async () => {
  const rows = [
    {
      rating: 5,
      comment: "  Loved it!  ",
      createdAt: new Date("2026-12-20T00:00:00Z"),
      user: { username: "Priya", email: "priya@example.com" },
      product: { name: "Resin Coaster" },
    },
    {
      rating: 4,
      comment: "Nice gift",
      createdAt: new Date("2026-12-19T00:00:00Z"),
      user: { username: "Deleted user" },
      product: null,
    },
  ];
  await withStubs(
    [
      [Product, "countDocuments", async (filter) => {
        assert.deepEqual(filter, { isActive: { $ne: false } });
        return 42;
      }],
      [Review, "aggregate", async () => [{ averageRating: 4.6666, reviewCount: 3 }]],
      [Review, "find", (filter) => {
        assert.equal(filter.status, "approved");
        return reviewChain(rows);
      }],
    ],
    async () => {
      const res = fakeRes();
      await getPublicStats(fakeReq(), res);
      assert.equal(res.statusCode, 200);
      assert.equal(
        res.headers["Cache-Control"],
        "public, max-age=30, stale-while-revalidate=120",
      );
      assert.deepEqual(res.body, {
        success: true,
        data: {
          productCount: 42,
          averageRating: 4.7,
          reviewCount: 3,
          testimonials: [
            {
              name: "Priya",
              rating: 5,
              text: "Loved it!",
              productName: "Resin Coaster",
              createdAt: rows[0].createdAt,
            },
            {
              name: "Customer",
              rating: 4,
              text: "Nice gift",
              productName: null,
              createdAt: rows[1].createdAt,
            },
          ],
        },
      });
      assert.equal(JSON.stringify(res.body).includes("@example.com"), false);
    },
  );
});

test("public stats: no approved reviews -> averageRating null, empty testimonials", async () => {
  await withStubs(
    [
      [Product, "countDocuments", async () => 0],
      [Review, "aggregate", async () => []],
      [Review, "find", () => reviewChain([])],
    ],
    async () => {
      const res = fakeRes();
      await getPublicStats(fakeReq(), res);
      assert.deepEqual(res.body.data, {
        productCount: 0,
        averageRating: null,
        reviewCount: 0,
        testimonials: [],
      });
    },
  );
});

// ── POST /api/auth/forgot-password ───────────────────────────────────────────

test("forgot-password: unknown email gets the generic response, nothing stored or sent", async () => {
  const updates = [];
  const sent = [];
  await withStubs(
    [
      auditStub,
      [User, "findOne", () => ({ select: async () => null })],
      [User, "updateOne", async (...args) => { updates.push(args); return {}; }],
      [User, "findOneAndUpdate", async (filter, update) => { updates.push([filter, update]); if (user) user.passwordResetOtpAttempts = (user.passwordResetOtpAttempts||0)+1; return user; }],
      [emailService, "sendPasswordResetOtp", async (...args) => { sent.push(args); return true; }],
    ],
    async () => {
      const res = fakeRes();
      await forgotPassword(fakeReq({ email: "nobody@example.com" }), res);
      assert.equal(res.statusCode, 200);
      assert.deepEqual(res.body, GENERIC_FORGOT);
      assert.deepEqual(updates, []);
      assert.deepEqual(sent, []);
    },
  );
});

test("forgot-password: known email stores only a hash and emails the 6-digit code", async () => {
  const updates = [];
  const sent = [];
  const account = {
    _id: USER_ID,
    email: "priya@example.com",
    username: "Priya",
    deletedAt: null,
  };
  await withStubs(
    [
      auditStub,
      [User, "findOne", () => ({ select: async () => account })],
      [User, "updateOne", async (...args) => { updates.push(args); return {}; }],
      [User, "findOneAndUpdate", async (filter, update) => { updates.push([filter, update]); if (user) user.passwordResetOtpAttempts = (user.passwordResetOtpAttempts||0)+1; return user; }],
      [emailService, "sendPasswordResetOtp", async (...args) => { sent.push(args); return true; }],
    ],
    async () => {
      const res = fakeRes();
      await forgotPassword(fakeReq({ email: " Priya@Example.com " }), res);
      // Identical generic body to the unknown-email case.
      assert.deepEqual(res.body, GENERIC_FORGOT);

      assert.equal(sent.length, 1);
      const [to, otp] = sent[0];
      assert.equal(to, "priya@example.com");
      assert.match(otp, /^\d{6}$/);

      assert.equal(updates.length, 1);
      const { $set } = updates[0][1];
      assert.notEqual($set.passwordResetOtpHash, otp);
      assert.equal(await bcrypt.compare(otp, $set.passwordResetOtpHash), true);
      assert.equal($set.passwordResetOtpAttempts, 0);
      const ttlMs = $set.passwordResetOtpExpiry.getTime() - Date.now();
      assert.ok(ttlMs > 9 * 60 * 1000 && ttlMs <= 10 * 60 * 1000, `ttl ${ttlMs}`);
    },
  );
});

// ── POST /api/auth/reset-password ────────────────────────────────────────────

const OTP = "123456";
const NEW_PASSWORD = "NewPass1!";

// Low-cost hashes keep the suite fast; bcrypt.compare honours stored cost.
const makeResetUser = async (overrides = {}) => ({
  _id: USER_ID,
  email: "priya@example.com",
  username: "Priya",
  password: await bcrypt.hash("OldPass1!", 4),
  previousPasswordHash: null,
  deletedAt: null,
  passwordResetOtpHash: await bcrypt.hash(OTP, 4),
  passwordResetOtpExpiry: new Date(Date.now() + 5 * 60 * 1000),
  passwordResetOtpAttempts: 0,
  ...overrides,
});

const runReset = async (user, body) => {
  const updates = [];
  const res = fakeRes();
  await withStubs(
    [
      auditStub,
      [User, "findOne", () => ({ select: async () => user })],
      [User, "updateOne", async (...args) => { updates.push(args); return {}; }],
      [User, "findOneAndUpdate", async (filter, update) => { updates.push([filter, update]); if (user) user.passwordResetOtpAttempts = (user.passwordResetOtpAttempts||0)+1; return user; }],
    ],
    () => resetPassword(fakeReq(body), res),
  );
  return { res, updates };
};

test("reset-password: correct code sets password, clears OTP, revokes sessions", async () => {
  const user = await makeResetUser();
  const { res, updates } = await runReset(user, {
    email: "priya@example.com",
    otp: OTP,
    newPassword: NEW_PASSWORD,
  });
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.success, true);

  assert.equal(updates.length, 1);
  const { $set, $unset } = updates[0][1];
  assert.equal(await bcrypt.compare(NEW_PASSWORD, $set.password), true);
  assert.equal($set.previousPasswordHash, user.password);
  assert.deepEqual($set.refreshTokens, []); // every session revoked
  assert.ok($set.passwordChangedAt instanceof Date);
  assert.deepEqual(Object.keys($unset).sort(), [
    "passwordResetOtpAttempts",
    "passwordResetOtpExpiry",
    "passwordResetOtpHash",
    "resetToken",
    "resetTokenExpiry",
    "verificationToken",
    "verificationTokenExpiry",
  ]);
});

test("reset-password: wrong code is a generic error and counts the attempt", async () => {
  const user = await makeResetUser({ passwordResetOtpAttempts: 1 });
  const { res, updates } = await runReset(user, {
    email: "priya@example.com",
    otp: "000000",
    newPassword: NEW_PASSWORD,
  });
  assert.equal(res.statusCode, 400);
  assert.deepEqual(res.body, {
    success: false,
    error: "Invalid or expired reset code. Please request a new code.",
  });
  assert.deepEqual(updates[0][1], { $inc: { passwordResetOtpAttempts: 1 } });
});

test("reset-password: fifth wrong guess invalidates the code", async () => {
  const user = await makeResetUser({ passwordResetOtpAttempts: 4 });
  const { res, updates } = await runReset(user, {
    email: "priya@example.com",
    otp: "000000",
    newPassword: NEW_PASSWORD,
  });
  assert.equal(res.statusCode, 400);
  assert.ok(updates.some((u) => u[1].$unset?.passwordResetOtpHash !== undefined));
  
});

test("reset-password: attempt budget already spent rejects even the right code", async () => {
  const user = await makeResetUser({ passwordResetOtpAttempts: 5 });
  const { res, updates } = await runReset(user, {
    email: "priya@example.com",
    otp: OTP,
    newPassword: NEW_PASSWORD,
  });
  assert.equal(res.statusCode, 400);
  assert.ok(updates.some((u) => u[1].$unset?.passwordResetOtpHash !== undefined));
});

test("reset-password: expired code is rejected and cleared", async () => {
  const user = await makeResetUser({
    passwordResetOtpExpiry: new Date(Date.now() - 1000),
  });
  const { res, updates } = await runReset(user, {
    email: "priya@example.com",
    otp: OTP,
    newPassword: NEW_PASSWORD,
  });
  assert.equal(res.statusCode, 400);
  assert.match(res.body.error, /Invalid or expired/);
  assert.ok(updates.some((u) => u[1].$unset?.passwordResetOtpHash !== undefined));
});

test("reset-password: unknown email gets the same generic error", async () => {
  const { res, updates } = await runReset(null, {
    email: "nobody@example.com",
    otp: OTP,
    newPassword: NEW_PASSWORD,
  });
  assert.equal(res.statusCode, 400);
  assert.deepEqual(res.body, {
    success: false,
    error: "Invalid or expired reset code. Please request a new code.",
  });
  assert.deepEqual(updates, []);
});

test("reset-password: weak new password rejected with register rules, code untouched", async () => {
  const user = await makeResetUser();
  const { res, updates } = await runReset(user, {
    email: "priya@example.com",
    otp: OTP,
    newPassword: "weak",
  });
  assert.equal(res.statusCode, 400);
  assert.match(res.body.error, /at least 8 characters/);
  assert.deepEqual(updates, []);
});

// ── Security questions deprecated ────────────────────────────────────────────

test("security-question recovery endpoints are 410 Gone; status stays harmless", async () => {
  const res = fakeRes();
  securityQuestionsGone(fakeReq(), res);
  assert.equal(res.statusCode, 410);
  assert.equal(res.body.code, "SECURITY_QUESTIONS_DEPRECATED");

  const statusRes = fakeRes();
  await getSecurityQuestionsStatus(fakeReq(), statusRes);
  assert.equal(statusRes.statusCode, 200);
  assert.deepEqual(statusRes.body, {
    hasQuestions: false,
    configured: [],
    deprecated: true,
  });
});

test("register no longer requires security questions", async () => {
  let saved = null;
  await withStubs(
    [
      [User, "findOne", async () => null],
      [User, "updateOne", async () => ({})], // issueTokens allow-list writes
      [User.prototype, "save", async function () { saved = this; return this; }],
    ],
    async () => {
      const res = fakeRes();
      await register(
        {
          body: {
            username: "priya",
            email: "priya@example.com",
            password: NEW_PASSWORD,
          },
          headers: {},
          cookies: {},
        },
        res,
      );
      assert.equal(res.statusCode, 201);
      assert.equal(saved.hasSecurityQuestions, false);
      assert.deepEqual([...saved.securityQuestions], []);
    },
  );
});

// ── Dead product-link guard (blog content; no banner model exists) ───────────

test("product link extraction finds markdown and bare /product/ links", () => {
  assert.deepEqual(
    extractProductLinkKeys(
      "See [bouquet](/product/crochet-bouquet) and /product/resin-coaster-abc12?q=1, plus [shop](/products).",
    ),
    ["crochet-bouquet", "resin-coaster-abc12"],
  );
  assert.deepEqual(extractProductLinkKeys("no links here"), []);
});

test("dead product links are reported; live slug and id links pass", async () => {
  const liveId = "507f1f77bcf86cd799439012";
  await withStubs(
    [
      [Product, "find", (filter) => {
        assert.deepEqual(filter.isActive, { $ne: false });
        return {
          select: () => ({
            lean: async () => [{ _id: liveId, slug: "resin-coaster-abc12" }],
          }),
        };
      }],
    ],
    async () => {
      const dead = await findDeadProductLinks(
        `[a](/product/crochet-bouquet) [b](/product/resin-coaster-abc12) [c](/product/${liveId})`,
      );
      assert.deepEqual(dead, ["/product/crochet-bouquet"]);
    },
  );
});
