const { test } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("crypto");
const jwt = require("jsonwebtoken");

const {
  verifyGoogleIdToken,
  resolveGoogleUser,
  createGoogleAuthRequest,
  consumeGoogleState,
  createLoginCode,
  consumeLoginCode,
  _resetJwksCacheForTests,
} = require("../utils/googleAuth");

// Generate a real RSA keypair and serve its public half as a stub JWKS,
// so verification exercises the true RS256 path with a mocked fetch.
const { publicKey, privateKey } = crypto.generateKeyPairSync("rsa", {
  modulusLength: 2048,
});
const jwk = publicKey.export({ format: "jwk" });
jwk.kid = "test-kid";
jwk.alg = "RS256";
jwk.use = "sig";

const stubFetch = async () => ({
  ok: true,
  headers: { get: () => "public, max-age=3600" },
  json: async () => ({ keys: [jwk] }),
});

const CLIENT_ID = "test-client.apps.googleusercontent.com";
const sign = (claims, options = {}) =>
  jwt.sign(
    {
      sub: "google-sub-123",
      email: "First.Last@gmail.com",
      email_verified: true,
      name: "First Last",
      picture: "https://example.com/p.png",
      ...claims,
    },
    privateKey,
    {
      algorithm: "RS256",
      keyid: "test-kid",
      audience: CLIENT_ID,
      issuer: "https://accounts.google.com",
      expiresIn: "10m",
      ...options,
    },
  );

const verify = (token, extra = {}) =>
  verifyGoogleIdToken(token, {
    audiences: [CLIENT_ID],
    fetchImpl: stubFetch,
    ...extra,
  });

test("valid ID token verifies and normalises the profile", async () => {
  _resetJwksCacheForTests();
  const profile = await verify(sign({}));
  assert.equal(profile.googleId, "google-sub-123");
  assert.equal(profile.email, "first.last@gmail.com"); // dots preserved
  assert.equal(profile.name, "First Last");
});

test("wrong audience is rejected", async () => {
  await assert.rejects(
    () => verify(sign({}, { audience: "someone-else" })),
    /could not be verified/,
  );
});

test("unverified Google email is rejected (no account linking)", async () => {
  await assert.rejects(
    () => verify(sign({ email_verified: false })),
    /not verified/,
  );
});

test("nonce mismatch is rejected (app flow)", async () => {
  await assert.rejects(
    () => verify(sign({ nonce: "expected" }), { nonce: "different" }),
    /could not be verified/,
  );
  const ok = await verify(sign({ nonce: "expected" }), { nonce: "expected" });
  assert.equal(ok.googleId, "google-sub-123");
});

test("garbage token is rejected with a friendly error", async () => {
  await assert.rejects(() => verify("not-a-token"), /Invalid Google/);
});

// ── Account resolution with an in-memory User stub ─────────────────────────
function stubUserModel(seed = []) {
  const docs = seed.map((d) => ({ save: async function () { return this; }, ...d }));
  function User(fields) {
    Object.assign(this, fields);
    this._id = `id-${docs.length + 1}`;
    this.save = async () => {
      if (!docs.includes(this)) docs.push(this);
      return this;
    };
  }
  User.findOne = async (query) => {
    if (query.googleId) return docs.find((d) => d.googleId === query.googleId) || null;
    if (query.email) return docs.find((d) => d.email === query.email) || null;
    if (query.username) return docs.find((d) => d.username === query.username) || null;
    return null;
  };
  // findUserByEmail Gmail-variant fallback uses User.find(...).limit(2)
  User.find = (query) => ({
    limit: async () =>
      docs.filter((d) => query.email instanceof RegExp && query.email.test(d.email)),
  });
  User._docs = docs;
  return User;
}

const profile = {
  googleId: "g-1",
  email: "first.last@gmail.com",
  name: "First Last",
  picture: "",
};

test("new Google user is created passwordless", async () => {
  const User = stubUserModel();
  const { user, created } = await resolveGoogleUser(User, profile);
  assert.equal(created, true);
  assert.equal(user.googleId, "g-1");
  assert.equal(user.authProvider, "google");
  assert.equal(user.password, undefined);
});

test("existing password account links by verified email (Gmail variant)", async () => {
  const User = stubUserModel([
    { _id: "u1", username: "First", email: "firstlast@gmail.com", password: "hash", authProvider: "local", emailVerified: true },
  ]);
  const { user, linked, created } = await resolveGoogleUser(User, profile);
  assert.equal(linked, true);
  assert.equal(created, false);
  assert.equal(user._id, "u1");
  assert.equal(user.googleId, "g-1");
  assert.equal(user.authProvider, "google+local");
});

test("returning Google user is found by googleId", async () => {
  const User = stubUserModel([
    { _id: "u2", username: "First", email: "first.last@gmail.com", googleId: "g-1", authProvider: "google" },
  ]);
  const { user, created, linked } = await resolveGoogleUser(User, profile);
  assert.equal(user._id, "u2");
  assert.equal(created, false);
  assert.equal(linked, false);
});

test("deleted account is never resurrected by Google sign-in", async () => {
  const User = stubUserModel([
    { _id: "u3", username: "Deleted user", email: "first.last@gmail.com", googleId: "g-1", deletedAt: new Date() },
  ]);
  await assert.rejects(() => resolveGoogleUser(User, profile), /deleted/);
});

test("email linked to a different Google account is refused", async () => {
  const User = stubUserModel([
    { _id: "u4", username: "First", email: "first.last@gmail.com", googleId: "other", password: "hash" },
  ]);
  await assert.rejects(() => resolveGoogleUser(User, profile), /different Google account/);
});

// ── App flow state / one-time codes ─────────────────────────────────────────
test("auth request carries PKCE S256, state and nonce; state is single-use", () => {
  const config = {
    clientId: CLIENT_ID,
    redirectUri: "https://api.example.com/api/auth/google/callback",
  };
  const { url, state } = createGoogleAuthRequest(config);
  const parsed = new URL(url);
  assert.equal(parsed.origin + parsed.pathname, "https://accounts.google.com/o/oauth2/v2/auth");
  assert.equal(parsed.searchParams.get("code_challenge_method"), "S256");
  assert.ok(parsed.searchParams.get("code_challenge"));
  assert.ok(parsed.searchParams.get("nonce"));
  assert.equal(parsed.searchParams.get("state"), state);
  const entry = consumeGoogleState(state);
  assert.ok(entry.verifier);
  assert.equal(consumeGoogleState(state), null); // replay refused
});

test("one-time login code is single-use", () => {
  const code = createLoginCode("user-42");
  assert.equal(consumeLoginCode(code), "user-42");
  assert.equal(consumeLoginCode(code), null);
  assert.equal(consumeLoginCode("bogus"), null);
});

test("google start/callback navigations are exempt from Origin requirement", () => {
  const { isNoOriginPath } = require("../utils/noOriginPaths");
  assert.equal(isNoOriginPath("GET", "/api/auth/google/start"), true);
  assert.equal(isNoOriginPath("GET", "/api/auth/google/callback"), true);
  // POST endpoints and other auth routes keep the strict rule
  assert.equal(isNoOriginPath("POST", "/api/auth/google/start"), false);
  assert.equal(isNoOriginPath("POST", "/api/auth/google"), false);
  assert.equal(isNoOriginPath("GET", "/api/auth/google/exchange"), false);
  assert.equal(isNoOriginPath("GET", "/api/orders"), false);
});
