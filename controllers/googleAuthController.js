// Google sign-in endpoints.
//
// Web / mobile web: the browser gets an ID token from Google Identity
// Services and POSTs it to /api/auth/google. We verify it (JWKS signature,
// audience, issuer, expiry, email_verified) and issue the exact same
// session as password login.
//
// Android app: GIS does not work inside a WebView and we deliberately add
// no native Google/Firebase plugin (config-dependent native plugins have
// crashed this app on launch before). Instead the app opens
// /api/auth/google/start in the system browser (custom tab); Google
// redirects to /api/auth/google/callback; we exchange the code server-side,
// mint a one-time login code and deep-link back into the app, which POSTs
// it to /api/auth/google/exchange for the normal session (refresh token in
// body for Capacitor clients, as with password login).

const User = require("../models/User");
const { issueTokens, setAuthCookies } = require("../middlewares/authMiddleware");
const { refreshTokenBodyField } = require("../utils/clientPlatform");
const {
  APP_DEEP_LINK,
  googleConfig,
  verifyGoogleIdToken,
  resolveGoogleUser,
  createGoogleAuthRequest,
  consumeGoogleState,
  exchangeCodeWithGoogle,
  createLoginCode,
  consumeLoginCode,
} = require("../utils/googleAuth");

const publicUser = (user) => ({
  id: user._id,
  username: user.username,
  email: user.email,
  isAdmin: user.isAdmin,
  avatar: user.avatar || "",
  authProvider: user.authProvider || "local",
});

async function sendSession(req, res, user, extra = {}) {
  const tokens = await issueTokens(user._id);
  setAuthCookies(res, tokens);
  return res.json({
    accessToken: tokens.accessToken,
    ...refreshTokenBodyField(req, tokens),
    user: publicUser(user),
    ...extra,
  });
}

const friendlyStatus = (err) => (err.code === "GOOGLE_NOT_CONFIGURED" ? 503 : 401);

// POST /api/auth/google { idToken }
const googleLogin = async (req, res) => {
  try {
    const profile = await verifyGoogleIdToken(req.body?.idToken);
    const { user, created, linked } = await resolveGoogleUser(User, profile);
    return sendSession(req, res, user, { created, linked });
  } catch (err) {
    console.error("Google login error:", err.message);
    return res.status(friendlyStatus(err)).json({
      error: err.message || "Google sign-in failed. Please try again.",
    });
  }
};

// GET /api/auth/google/start — opened by the Android app in a custom tab.
const googleStart = (req, res) => {
  const config = googleConfig();
  if (!config.appFlowConfigured) {
    return res.status(503).send(
      "Google sign-in is not configured yet. Please sign in with email and password.",
    );
  }
  const { url } = createGoogleAuthRequest(config, req.query.app_challenge || req.query.code_challenge);
  return res.redirect(url);
};

// GET /api/auth/google/callback?code&state — Google redirects here.
const googleCallback = async (req, res) => {
  const fail = (message) =>
    res.redirect(`${APP_DEEP_LINK}?error=${encodeURIComponent(message)}`);
  try {
    if (req.query.error) return fail("Google sign-in was cancelled.");
    const entry = consumeGoogleState(req.query.state);
    if (!entry || typeof req.query.code !== "string" || !req.query.code) {
      return fail("Google sign-in expired. Please try again.");
    }
    const config = googleConfig();
    const idToken = await exchangeCodeWithGoogle(req.query.code, entry.verifier, config);
    const profile = await verifyGoogleIdToken(idToken, { nonce: entry.nonce });
    const { user } = await resolveGoogleUser(User, profile);
    const code = createLoginCode(user._id, entry.appChallenge);
    return res.redirect(`${APP_DEEP_LINK}?code=${encodeURIComponent(code)}`);
  } catch (err) {
    console.error("Google callback error:", err.message);
    return fail(err.message || "Google sign-in failed. Please try again.");
  }
};

// POST /api/auth/google/exchange { code } — app trades the one-time code.
const googleExchange = async (req, res) => {
  try {
    const userId = consumeLoginCode(req.body?.code, req.body?.appVerifier || req.body?.code_verifier);
    if (!userId) {
      return res.status(401).json({
        error: "Google sign-in expired. Please try again.",
      });
    }
    const user = await User.findById(userId);
    if (!user || user.deletedAt) {
      return res.status(401).json({ error: "This account has been deleted." });
    }
    return sendSession(req, res, user);
  } catch (err) {
    console.error("Google exchange error:", err.message);
    return res.status(500).json({ error: "Google sign-in failed. Please try again." });
  }
};

module.exports = { googleLogin, googleStart, googleCallback, googleExchange };
