const { test } = require("node:test");
const assert = require("node:assert/strict");

const {
  normalizeEmailAddress,
  gmailCanonical,
  sameGmailInbox,
  gmailVariantRegex,
  findUserByEmail,
} = require("../utils/emailAddress");
const { registerValidation, loginValidation } = require("../middlewares/validators");

// Run an express-validator chain against a mock request.
async function runChain(chain, body) {
  const req = { body: { ...body } };
  let status = null;
  let payload = null;
  const res = {
    status(code) {
      status = code;
      return this;
    },
    json(data) {
      payload = data;
      return this;
    },
  };
  for (const mw of chain) {
    await new Promise((resolve, reject) =>
      mw(req, res, (err) => (err ? reject(err) : resolve())),
    );
    if (status) break;
  }
  return { req, status, payload };
}

// Minimal User-model stub: exact findOne + regex find, both chainable
// with .select()/.limit() like Mongoose queries.
function stubUserModel(users) {
  const chainable = (result) => {
    const q = Promise.resolve(result);
    q.select = () => chainable(result);
    q.limit = (n) => chainable(Array.isArray(result) ? result.slice(0, n) : result);
    return q;
  };
  return {
    findOne: ({ email }) =>
      chainable(users.find((u) => u.email === email) || null),
    find: ({ email }) =>
      chainable(users.filter((u) => email.test(u.email))),
  };
}

test("normalizeEmailAddress trims + lowercases, preserves dots and plus", () => {
  assert.equal(
    normalizeEmailAddress("  Gowtham.Kishore.Becse+shop@Gmail.COM "),
    "gowtham.kishore.becse+shop@gmail.com",
  );
  assert.equal(normalizeEmailAddress("First.Last@Example.com"), "first.last@example.com");
  assert.equal(normalizeEmailAddress(null), "");
  assert.equal(normalizeEmailAddress(42), "");
});

test("register validation stores the dotted Gmail address as entered", async () => {
  const { req, status } = await runChain(registerValidation, {
    username: "gowthamkish",
    email: "gowtham.kishore.becse@gmail.com",
    password: "Passw0rd!",
  });
  assert.equal(status, null);
  // Regression: validator.js normalizeEmail() used to strip the dots.
  assert.equal(req.body.email, "gowtham.kishore.becse@gmail.com");
});

test("login validation preserves dots/plus and lowercases", async () => {
  const { req, status } = await runChain(loginValidation, {
    email: "  First.Last+tag@Gmail.com ",
    password: "whatever",
  });
  assert.equal(status, null);
  assert.equal(req.body.email, "first.last+tag@gmail.com");
});

test("gmailCanonical is comparison-only and Gmail-only", () => {
  assert.equal(gmailCanonical("a.b+c@gmail.com"), "ab@gmail.com");
  assert.equal(gmailCanonical("a.b@googlemail.com"), "ab@gmail.com");
  assert.equal(gmailCanonical("a.b@example.com"), null);
  assert.equal(gmailCanonical("not-an-email"), null);
  assert.ok(sameGmailInbox("a.b@gmail.com", "ab+shop@googlemail.com"));
  assert.ok(!sameGmailInbox("a.b@example.com", "ab@example.com"));
});

test("gmailVariantRegex matches stored variants, not other inboxes", () => {
  const re = gmailVariantRegex("gowtham.kishore.becse@gmail.com");
  assert.ok(re.test("gowthamkishorebecse@gmail.com")); // legacy dotless
  assert.ok(re.test("gowtham.kishore.becse@gmail.com"));
  assert.ok(re.test("gowthamkishore.becse+shop@googlemail.com"));
  assert.ok(!re.test("gowthamkishorebecse2@gmail.com"));
  assert.ok(!re.test("gowthamkishorebecse@example.com"));
  assert.equal(gmailVariantRegex("a.b@example.com"), null);
});

test("findUserByEmail: exact match wins over Gmail variant", async () => {
  const dotted = { email: "a.b@gmail.com" };
  const dotless = { email: "ab@gmail.com" };
  const User = stubUserModel([dotless, dotted]);
  assert.equal(await findUserByEmail(User, "A.B@gmail.com"), dotted);
  assert.equal(await findUserByEmail(User, "ab@gmail.com"), dotless);
});

test("findUserByEmail: dotted entry finds legacy dotless-stored account", async () => {
  const legacy = { email: "gowthamkishorebecse@gmail.com" };
  const User = stubUserModel([legacy]);
  // The forgot-password bug: customer enters the dotted address they
  // registered with; the account was stored dotless.
  assert.equal(
    await findUserByEmail(User, "gowtham.kishore.becse@gmail.com"),
    legacy,
  );
  assert.equal(await findUserByEmail(User, "gowthamkishorebecse+otp@gmail.com"), legacy);
});

test("findUserByEmail: dotless entry finds dotted-stored account", async () => {
  const user = { email: "first.last@gmail.com" };
  const User = stubUserModel([user]);
  assert.equal(await findUserByEmail(User, "firstlast@gmail.com"), user);
});

test("findUserByEmail: ambiguous Gmail variants are not merged", async () => {
  const User = stubUserModel([
    { email: "a.b@gmail.com" },
    { email: "ab@gmail.com" },
  ]);
  // Neither exact form entered -> refuse to guess between accounts.
  assert.equal(await findUserByEmail(User, "a.b+tag@gmail.com"), null);
});

test("findUserByEmail: non-Gmail dots are significant (exact only)", async () => {
  const User = stubUserModel([{ email: "ab@example.com" }]);
  assert.equal(await findUserByEmail(User, "a.b@example.com"), null);
  assert.equal(
    (await findUserByEmail(User, " AB@example.com ")).email,
    "ab@example.com",
  );
});

test("findUserByEmail: unknown / malformed emails return null", async () => {
  const User = stubUserModel([{ email: "a.b@gmail.com" }]);
  assert.equal(await findUserByEmail(User, "nobody@gmail.com"), null);
  assert.equal(await findUserByEmail(User, "not-an-email"), null);
  assert.equal(await findUserByEmail(User, ""), null);
  assert.equal(await findUserByEmail(User, null), null);
});
