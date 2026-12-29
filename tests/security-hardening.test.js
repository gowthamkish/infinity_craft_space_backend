const { test } = require("node:test");
const assert = require("node:assert");
const crypto = require("crypto");
const { resolveGoogleUser, createLoginCode, consumeLoginCode } = require("../utils/googleAuth");
const { validateBase64Image } = require("../config/cloudinary");

function fakeUserModel(existing) {
  return {
    findOne: async (q) => (q.googleId ? null : existing),
  };
}
test("pre-hijack: Google link to unverified local clears password+sessions", async () => {
  const user = { email: "a@example.com", password: "hash", emailVerified: false,
    refreshTokens: [{ hash: "x" }], authProvider: "local", save: async function () {} };
  const r = await resolveGoogleUser(fakeUserModel(user),
    { googleId: "g1", email: "a@example.com", name: "A", picture: "" });
  assert.strictEqual(r.passwordInvalidated, true);
  assert.strictEqual(user.password, undefined);
  assert.deepStrictEqual(user.refreshTokens, []);
  assert.strictEqual(user.emailVerified, true);
  assert.strictEqual(user.authProvider, "google");
});
test("verified local keeps password on Google link", async () => {
  const user = { email: "a@example.com", password: "hash", emailVerified: true,
    authProvider: "local", save: async function () {} };
  const r = await resolveGoogleUser(fakeUserModel(user),
    { googleId: "g1", email: "a@example.com", name: "A", picture: "" });
  assert.strictEqual(r.passwordInvalidated, false);
  assert.strictEqual(user.password, "hash");
  assert.strictEqual(user.authProvider, "google+local");
});
test("deep-link code device binding", () => {
  const verifier = "v".repeat(50);
  const challenge = crypto.createHash("sha256").update(verifier).digest("base64url");
  const code = createLoginCode("user1", challenge);
  assert.strictEqual(consumeLoginCode(code, "wrong"), null);
  const code2 = createLoginCode("user1", challenge);
  assert.strictEqual(consumeLoginCode(code2, verifier), "user1");
});
test("upload magic bytes reject mismatched type", () => {
  const fake = "data:image/png;base64," + Buffer.from("not a png at all, plain text payload here ".repeat(10)).toString("base64");
  assert.throws(() => validateBase64Image(fake), /does not match/);
});
