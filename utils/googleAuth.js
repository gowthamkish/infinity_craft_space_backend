// Google sign-in helpers — no new dependency.
//
// ID tokens are verified properly, not via the tokeninfo debug endpoint:
//   1. Fetch Google's JWKS (https://www.googleapis.com/oauth2/v3/certs),
//      cached until the Cache-Control max-age expires (kid rotation safe:
//      an unknown kid forces one refetch).
//   2. Verify the RS256 signature with the matching JWK via Node crypto +
//      the already-installed jsonwebtoken.
//   3. Check iss, aud (our client id[s]), exp/iat (jsonwebtoken), nonce
//      when one was issued, and email_verified === true before any
//      account linking/creation. An unverified Google email must never
//      link into an existing password account.
//
// Android app flow (system browser, no Firebase/native plugin):
//   app -> GET /api/auth/google/start (state + PKCE stored server-side)
//       -> Google consent in custom tab
//       -> GET /api/auth/google/callback (code exchange with client secret,
//          server-only; ID token verified as above)
//       -> redirect com.infinitycraftspace.app://auth?code=<one-time code>
//       -> app POST /api/auth/google/exchange { code } -> normal session
// State and one-time codes live in memory with short TTLs. That is safe on
// the single Render instance; a restart simply makes the user retry. Only
// SHA-256 hashes of one-time codes are kept.

const crypto = require("crypto");
const jwt = require("jsonwebtoken");
const { normalizeEmailAddress, findUserByEmail } = require("./emailAddress");

const GOOGLE_JWKS_URL = "https://www.googleapis.com/oauth2/v3/certs";
const GOOGLE_AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth";
const GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token";
const GOOGLE_ISSUERS = ["accounts.google.com", "https://accounts.google.com"];
const APP_DEEP_LINK = "com.infinitycraftspace.app://auth";
const STATE_TTL_MS = 10 * 60 * 1000;
const LOGIN_CODE_TTL_MS = 2 * 60 * 1000;

const sha256 = (value) => crypto.createHash("sha256").update(value).digest("hex");
const base64url = (buf) => buf.toString("base64url");

/** Configured Google client ids (web first; comma list allowed). */
function googleClientIds(env = process.env) {
  return String(env.GOOGLE_CLIENT_ID || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

function googleConfig(env = process.env) {
  const clientIds = googleClientIds(env);
  return {
    clientId: clientIds[0] || "",
    clientIds,
    clientSecret: env.GOOGLE_CLIENT_SECRET || "",
    redirectUri:
      env.GOOGLE_REDIRECT_URI ||
      "https://infinity-craft-space-backend.onrender.com/api/auth/google/callback",
    configured: clientIds.length > 0,
    // The Android browser flow additionally needs the secret for the
    // server-side code exchange.
    appFlowConfigured: clientIds.length > 0 && Boolean(env.GOOGLE_CLIENT_SECRET),
  };
}

// ── JWKS cache ──────────────────────────────────────────────────────────────
let jwksCache = { keys: [], expiresAt: 0 };

async function fetchJwks(fetchImpl) {
  const res = await fetchImpl(GOOGLE_JWKS_URL);
  if (!res || !res.ok) throw new Error("Could not fetch Google signing keys");
  const body = await res.json();
  const maxAge = /max-age=(\d+)/.exec(res.headers?.get?.("cache-control") || "");
  jwksCache = {
    keys: Array.isArray(body.keys) ? body.keys : [],
    expiresAt: Date.now() + (maxAge ? Number(maxAge[1]) * 1000 : 60 * 60 * 1000),
  };
  return jwksCache.keys;
}

async function signingKeyFor(kid, fetchImpl) {
  let keys =
    jwksCache.keys.length && jwksCache.expiresAt > Date.now()
      ? jwksCache.keys
      : await fetchJwks(fetchImpl);
  let jwk = keys.find((k) => k.kid === kid);
  if (!jwk) {
    // Key rotation: refetch once before giving up.
    keys = await fetchJwks(fetchImpl);
    jwk = keys.find((k) => k.kid === kid);
  }
  if (!jwk) throw new Error("Unknown Google signing key");
  return crypto.createPublicKey({ key: jwk, format: "jwk" });
}

/**
 * Verify a Google ID token and return its profile claims.
 * Throws Error with a user-safe message on any failure.
 * `fetchImpl`/`audiences` are injectable for tests.
 */
async function verifyGoogleIdToken(idToken, options = {}) {
  const audiences = options.audiences || googleClientIds();
  if (!audiences.length) {
    const err = new Error("Google sign-in is not configured yet.");
    err.code = "GOOGLE_NOT_CONFIGURED";
    throw err;
  }
  if (typeof idToken !== "string" || idToken.split(".").length !== 3) {
    throw new Error("Invalid Google sign-in token.");
  }
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  const decoded = jwt.decode(idToken, { complete: true });
  if (!decoded?.header?.kid || decoded.header.alg !== "RS256") {
    throw new Error("Invalid Google sign-in token.");
  }
  const key = await signingKeyFor(decoded.header.kid, fetchImpl);
  let payload;
  try {
    payload = jwt.verify(idToken, key, {
      algorithms: ["RS256"],
      audience: audiences,
      issuer: GOOGLE_ISSUERS,
      clockTolerance: 60,
    });
  } catch {
    throw new Error("Google sign-in could not be verified. Please try again.");
  }
  if (options.nonce && payload.nonce !== options.nonce) {
    throw new Error("Google sign-in could not be verified. Please try again.");
  }
  const email = normalizeEmailAddress(payload.email);
  if (!payload.sub || !email || !email.includes("@")) {
    throw new Error("Google did not share an email address for this account.");
  }
  // Linking by email is only safe when Google has verified ownership.
  if (payload.email_verified !== true && payload.email_verified !== "true") {
    throw new Error("Your Google email is not verified, so we cannot sign you in with it.");
  }
  return {
    googleId: String(payload.sub),
    email,
    name: typeof payload.name === "string" ? payload.name.trim() : "",
    picture: typeof payload.picture === "string" ? payload.picture : "",
  };
}

// ── Account resolution ──────────────────────────────────────────────────────
function usernameBase(profile) {
  const fromName = (profile.name || "").trim().replace(/\s+/g, " ");
  if (fromName.length >= 2) return fromName.slice(0, 40);
  return profile.email.split("@")[0].slice(0, 40) || "Customer";
}

/**
 * Find by googleId, else link by verified email (Gmail dot/plus variants
 * included, same rule as login), else create a passwordless Google user.
 * Returns { user, created, linked }. Throws a friendly error for deleted
 * accounts — a tombstone must never be resurrected by Google sign-in.
 */
async function resolveGoogleUser(User, profile) {
  let user = await User.findOne({ googleId: profile.googleId });
  if (user) {
    if (user.deletedAt) throw new Error("This account has been deleted.");
    let dirty = false;
    if (profile.picture && user.avatar !== profile.picture) {
      user.avatar = profile.picture;
      dirty = true;
    }
    if (!user.emailVerified) { user.emailVerified = true; dirty = true; }
    if (dirty) await user.save();
    return { user, created: false, linked: false };
  }

  user = await findUserByEmail(User, profile.email);
  if (user) {
    if (user.deletedAt) throw new Error("This account has been deleted.");
    if (user.googleId && user.googleId !== profile.googleId) {
      throw new Error(
        "This email is already linked to a different Google account. Please sign in with your password.",
      );
    }
    // Pre-hijacking defence: a local account whose email was never
    // verified may have been registered by someone else. Google has now
    // proved ownership, so the old password and every session are
    // invalidated; owner can set a new password via Forgot password.
    const passwordInvalidated = Boolean(user.password && !user.emailVerified);
    user.googleId = profile.googleId;
    user.emailVerified = true;
    if (passwordInvalidated) {
      user.password = undefined;
      user.refreshTokens = [];
      user.passwordChangedAt = new Date();
      user.authProvider = "google";
    } else if (!user.authProvider || user.authProvider === "local") {
      user.authProvider = user.password ? "google+local" : "google";
    }
    if (profile.picture && !user.avatar) user.avatar = profile.picture;
    await user.save();
    return { user, created: false, linked: true, passwordInvalidated };
  }

  // Create. Username must be unique — suffix until free.
  const base = usernameBase(profile);
  let username = base;
  for (let i = 0; i < 20; i += 1) {
    // eslint-disable-next-line no-await-in-loop
    const taken = await User.findOne({ username });
    if (!taken) break;
    username = `${base} ${crypto.randomBytes(2).toString("hex")}`.slice(0, 48);
  }
  user = new User({
    username,
    email: profile.email,
    googleId: profile.googleId,
    authProvider: "google",
    emailVerified: true,
    avatar: profile.picture || "",
    // No password: schema requires one only when googleId is absent.
  });
  await user.save();
  return { user, created: true, linked: false };
}

// ── Android system-browser flow: state + PKCE + one-time codes ─────────────
const pendingStates = new Map(); // state -> { verifier, nonce, expiresAt }
const pendingLoginCodes = new Map(); // sha256(code) -> { userId, expiresAt }

function prune(map) {
  const now = Date.now();
  for (const [key, value] of map) {
    if (value.expiresAt <= now) map.delete(key);
  }
}

/** Build the Google consent URL for the app flow and stash state/PKCE. */
function createGoogleAuthRequest(config = googleConfig(), appChallenge = "") {
  prune(pendingStates);
  const state = base64url(crypto.randomBytes(32));
  const nonce = base64url(crypto.randomBytes(32));
  const verifier = base64url(crypto.randomBytes(48));
  const challenge = base64url(crypto.createHash("sha256").update(verifier).digest());
  const appChal = /^[A-Za-z0-9_-]{43,128}$/.test(String(appChallenge || "")) ? String(appChallenge) : "";
  pendingStates.set(state, { verifier, nonce, appChallenge: appChal, expiresAt: Date.now() + STATE_TTL_MS });
  const params = new URLSearchParams({
    client_id: config.clientId,
    redirect_uri: config.redirectUri,
    response_type: "code",
    scope: "openid email profile",
    state,
    nonce,
    code_challenge: challenge,
    code_challenge_method: "S256",
    prompt: "select_account",
  });
  return { url: `${GOOGLE_AUTH_URL}?${params.toString()}`, state };
}

/** Consume a state value exactly once. Returns { verifier, nonce } or null. */
function consumeGoogleState(state) {
  prune(pendingStates);
  if (typeof state !== "string" || !state) return null;
  const entry = pendingStates.get(state);
  pendingStates.delete(state);
  return entry && entry.expiresAt > Date.now() ? entry : null;
}

/** Exchange an authorization code at Google (server-side, secret stays here). */
async function exchangeCodeWithGoogle(code, verifier, config = googleConfig(), fetchImpl = globalThis.fetch) {
  const res = await fetchImpl(GOOGLE_TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      code,
      client_id: config.clientId,
      client_secret: config.clientSecret,
      redirect_uri: config.redirectUri,
      grant_type: "authorization_code",
      code_verifier: verifier,
    }).toString(),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok || !body.id_token) {
    throw new Error("Google sign-in could not be completed. Please try again.");
  }
  return body.id_token;
}

/** Mint a one-time login code for the deep link back into the app. */
function createLoginCode(userId, appChallenge = "") {
  prune(pendingLoginCodes);
  const code = base64url(crypto.randomBytes(32));
  pendingLoginCodes.set(sha256(code), {
    userId: String(userId),
    appChallenge: appChallenge || "",
    expiresAt: Date.now() + LOGIN_CODE_TTL_MS,
  });
  return code;
}

/** Consume a one-time login code exactly once. Returns userId or null. */
function consumeLoginCode(code, appVerifier = "") {
  prune(pendingLoginCodes);
  if (typeof code !== "string" || !code) return null;
  const key = sha256(code);
  const entry = pendingLoginCodes.get(key);
  pendingLoginCodes.delete(key);
  if (!entry || entry.expiresAt <= Date.now()) return null;
  // Device binding: when the app supplied a challenge at /start, only
  // the same app instance (holding the verifier) can exchange. Legacy
  // app versions without a challenge still work (documented).
  if (entry.appChallenge) {
    const got = base64url(crypto.createHash("sha256").update(String(appVerifier || "")).digest());
    const a = Buffer.from(got); const b = Buffer.from(entry.appChallenge);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  }
  return entry.userId;
}

module.exports = {
  APP_DEEP_LINK,
  googleClientIds,
  googleConfig,
  verifyGoogleIdToken,
  resolveGoogleUser,
  usernameBase,
  createGoogleAuthRequest,
  consumeGoogleState,
  exchangeCodeWithGoogle,
  createLoginCode,
  consumeLoginCode,
  _resetJwksCacheForTests: () => {
    jwksCache = { keys: [], expiresAt: 0 };
  },
};
