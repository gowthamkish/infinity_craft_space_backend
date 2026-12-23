const { test } = require("node:test");
const assert = require("node:assert/strict");

process.env.JWT_SECRET = process.env.JWT_SECRET || "test-access-secret";
process.env.JWT_REFRESH_SECRET = process.env.JWT_REFRESH_SECRET || "test-refresh-secret";

const {
  CAPACITOR_ORIGINS,
  resolveAllowedOrigins,
  isCapacitorClient,
  requestOrigin,
  refreshTokenBodyField,
} = require("../utils/clientPlatform");
const {
  validatePushRegistration,
  validatePushTokenOnly,
} = require("../utils/pushTokenInput");

// ── CORS origin resolution ───────────────────────────────────────────────────
test("Capacitor origins are always allowed, even when ALLOWED_ORIGINS is set", () => {
  const origins = resolveAllowedOrigins("https://www.infinitycraftspace.com, https://infinitycraftspace.com");
  assert.ok(origins.includes("https://localhost")); // Android
  assert.ok(origins.includes("capacitor://localhost")); // iOS
  assert.ok(origins.includes("https://www.infinitycraftspace.com"));
  // Env replaces web defaults — dev origins must not leak into production.
  assert.ok(!origins.includes("http://localhost:5173"));
});

test("unset ALLOWED_ORIGINS keeps web defaults plus Capacitor origins", () => {
  const origins = resolveAllowedOrigins(undefined);
  assert.ok(origins.includes("https://www.infinitycraftspace.com"));
  assert.ok(origins.includes("http://localhost:5173"));
  for (const origin of CAPACITOR_ORIGINS) assert.ok(origins.includes(origin));
});

test("origin resolution trims, drops blanks and dedupes", () => {
  const origins = resolveAllowedOrigins(" https://example.com ,,https://localhost,https://example.com ");
  assert.deepEqual(origins, ["https://example.com", "https://localhost", "capacitor://localhost"]);
});

// ── Capacitor client detection ───────────────────────────────────────────────
test("isCapacitorClient: header or Capacitor origin, never plain web", () => {
  assert.equal(isCapacitorClient({ headers: { "x-client-platform": "capacitor" } }), true);
  assert.equal(isCapacitorClient({ headers: { "x-client-platform": " Capacitor " } }), true);
  assert.equal(isCapacitorClient({ headers: { origin: "https://localhost" } }), true);
  assert.equal(isCapacitorClient({ headers: { origin: "capacitor://localhost" } }), true);
  assert.equal(isCapacitorClient({ headers: { origin: "https://www.infinitycraftspace.com" } }), false);
  assert.equal(isCapacitorClient({ headers: { "x-client-platform": "web", origin: "https://evil.example" } }), false);
  assert.equal(isCapacitorClient({ headers: {} }), false);
  assert.equal(isCapacitorClient({}), false);
});

test("refresh token is added to the body for Capacitor clients only", () => {
  const tokens = { accessToken: "a", refreshToken: "r" };
  assert.deepEqual(
    refreshTokenBodyField({ headers: { "x-client-platform": "capacitor" } }, tokens),
    { refreshToken: "r" },
  );
  // Web: no key at all, so the response shape is byte-identical to before.
  const webField = refreshTokenBodyField({ headers: { origin: "https://www.infinitycraftspace.com" } }, tokens);
  assert.deepEqual(webField, {});
  assert.ok(!("refreshToken" in webField));
});

// ── CSRF Origin extraction ───────────────────────────────────────────────────
test("requestOrigin handles the capacitor:// scheme (URL.origin is 'null')", () => {
  assert.equal(requestOrigin({ headers: { origin: "capacitor://localhost" } }), "capacitor://localhost");
  assert.equal(requestOrigin({ headers: { origin: "https://localhost" } }), "https://localhost");
  assert.equal(
    requestOrigin({ headers: { referer: "capacitor://localhost/orders/1" } }),
    "capacitor://localhost",
  );
  assert.equal(
    requestOrigin({ headers: { origin: "https://www.infinitycraftspace.com" } }),
    "https://www.infinitycraftspace.com",
  );
  assert.equal(requestOrigin({ headers: {} }), "");
  assert.equal(requestOrigin({ headers: { origin: "not a url" } }), "");
});

// ── Refresh endpoint: native body flow vs unchanged web flow ────────────────
const User = require("../models/User");
const { generateRefreshToken, refreshAccessToken } = require("../middlewares/authMiddleware");

const fakeRes = () => {
  const res = { statusCode: 200, body: null, cookies: {} };
  res.status = (code) => { res.statusCode = code; return res; };
  res.json = (body) => { res.body = body; return res; };
  res.cookie = (name, value) => { res.cookies[name] = value; return res; };
  res.clearCookie = () => res;
  return res;
};

// Run refreshAccessToken with the DB layer stubbed: findOneAndUpdate is the
// atomic consume; updateOne backs issueTokens' allow-list registration.
const runRefresh = async (req) => {
  const originalFindOneAndUpdate = User.findOneAndUpdate;
  const originalUpdateOne = User.updateOne;
  let consumed = false;
  User.findOneAndUpdate = () => ({
    select: async () => {
      consumed = true;
      return { _id: "user-1", username: "u", email: "u@example.com", isAdmin: false };
    },
  });
  User.updateOne = async () => ({});
  try {
    const res = fakeRes();
    await refreshAccessToken(req, res);
    return { res, consumed: () => consumed };
  } finally {
    User.findOneAndUpdate = originalFindOneAndUpdate;
    User.updateOne = originalUpdateOne;
  }
};

test("web client cannot refresh with a body token (cookie flow unchanged)", async () => {
  const refreshToken = generateRefreshToken("user-1");
  const { res, consumed } = await runRefresh({
    headers: { origin: "https://www.infinitycraftspace.com" },
    cookies: {},
    body: { refreshToken },
  });
  assert.equal(res.statusCode, 400);
  assert.equal(consumed(), false); // token not consumed by the rejected attempt
});

test("Capacitor client refreshes with a body token and gets the rotated one back", async () => {
  const refreshToken = generateRefreshToken("user-1");
  const { res } = await runRefresh({
    headers: { "x-client-platform": "capacitor", origin: "capacitor://localhost" },
    cookies: {},
    body: { refreshToken },
  });
  assert.equal(res.statusCode, 200);
  assert.ok(res.body.accessToken);
  assert.ok(res.body.refreshToken);
  assert.notEqual(res.body.refreshToken, refreshToken); // rotation
});

test("Capacitor origin alone (no header) also enables the body flow", async () => {
  const refreshToken = generateRefreshToken("user-1");
  const { res } = await runRefresh({
    headers: { origin: "https://localhost" },
    cookies: {},
    body: { refreshToken },
  });
  assert.equal(res.statusCode, 200);
  assert.ok(res.body.refreshToken);
});

test("web cookie refresh succeeds and never returns a refresh token in the body", async () => {
  const refreshToken = generateRefreshToken("user-1");
  const { res } = await runRefresh({
    headers: { origin: "https://www.infinitycraftspace.com" },
    cookies: { refreshToken },
    body: {},
  });
  assert.equal(res.statusCode, 200);
  assert.ok(res.body.accessToken);
  assert.ok(!("refreshToken" in res.body));
  assert.ok(res.cookies.refreshToken); // rotated cookie still set, as before
});

// ── Push token registration validation ──────────────────────────────────────
const FCM_TOKEN = "dGVzdA:APA91bExampleToken_0123456789-abcdef";

test("valid push registration is accepted and trimmed", () => {
  const result = validatePushRegistration({ token: ` ${FCM_TOKEN} `, platform: "android", appVersion: "1.0.0" });
  assert.equal(result.ok, true);
  assert.deepEqual(result.value, { token: FCM_TOKEN, platform: "android", appVersion: "1.0.0" });
  assert.equal(validatePushRegistration({ token: FCM_TOKEN, platform: "ios" }).ok, true);
});

test("invalid push registrations are rejected", () => {
  for (const body of [
    {},
    { platform: "android" },
    { token: FCM_TOKEN }, // no platform
    { token: FCM_TOKEN, platform: "web" },
    { token: "short", platform: "ios" },
    { token: "has spaces in it ............", platform: "ios" },
    { token: { $gt: "" }, platform: "ios" }, // NoSQL-injection shape
    { token: FCM_TOKEN, platform: "ios", appVersion: "x".repeat(33) },
    { token: FCM_TOKEN, platform: "ios", appVersion: 3 },
    null,
  ]) {
    assert.equal(validatePushRegistration(body).ok, false, JSON.stringify(body));
  }
});

test("unregister token validation", () => {
  assert.equal(validatePushTokenOnly({ token: FCM_TOKEN }).ok, true);
  assert.equal(validatePushTokenOnly({}).ok, false);
  assert.equal(validatePushTokenOnly({ token: 42 }).ok, false);
});

test("PushToken model: unique token, platform enum, optional user", () => {
  const PushToken = require("../models/PushToken");
  assert.equal(PushToken.schema.path("token").isRequired, true);
  assert.deepEqual(PushToken.schema.path("platform").enumValues, ["ios", "android"]);
  assert.equal(PushToken.schema.path("user").isRequired, undefined);
  const indexes = PushToken.schema.indexes();
  assert.ok(indexes.some(([keys, opts]) => keys.token === 1 && opts.unique));
});
