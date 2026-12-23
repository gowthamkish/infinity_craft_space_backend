// ── Capacitor (native app) client detection + CORS origin resolution ─────────
//
// The Capacitor WebView serves the bundled frontend from a local origin:
//   Android: https://localhost
//   iOS:     capacitor://localhost
// Those origins must ALWAYS be CORS-allowed, even when ALLOWED_ORIGINS is set
// in production (the env var replaces the web defaults below, so without this
// union the app would be blocked the moment ops sets ALLOWED_ORIGINS).
//
// Why the app also gets a body-based refresh-token flow (see authMiddleware):
// the web flow relies on a SameSite=None; Secure httpOnly refresh cookie sent
// cross-site to this API. Inside a WebView that cookie is unreliable —
// WKWebView (iOS, custom capacitor:// scheme) and Android WebView third-party
// cookie policies may refuse to store or send it. So Capacitor clients
// additionally receive the refresh token in the login/register/refresh JSON
// body and present it back in the refresh/logout body, storing it in native
// secure storage. Web clients never see it in a body (unchanged behaviour).
//
// Detection: `X-Client-Platform: capacitor` header OR a Capacitor Origin.
// The header is trivially spoofable by a non-browser client, but that grants
// nothing new: such a client could already read the Set-Cookie refresh token
// from its own login response. A cross-site web attacker cannot exploit it —
// the custom header forces a CORS preflight, which fails for any origin not
// on the allow-list, so the request is never sent and the response (with the
// token) is never readable. Credentials are still required either way.

const CAPACITOR_ORIGINS = Object.freeze([
  "https://localhost", // Android WebView
  "capacitor://localhost", // iOS WKWebView
]);

// Web origins used only when ALLOWED_ORIGINS is unset.
const DEFAULT_WEB_ORIGINS = Object.freeze([
  // Development
  "http://localhost:5173",
  "http://localhost:3000",
  "http://127.0.0.1:5173",
  "http://127.0.0.1:3000",
  // Production
  "https://www.infinitycraftspace.com",
  "https://infinitycraftspace.com",
]);

/**
 * Resolve the CORS allow-list.
 * ALLOWED_ORIGINS (comma-separated) replaces the web defaults, but the
 * Capacitor origins are always unioned in. Duplicates/blanks are dropped.
 */
const resolveAllowedOrigins = (envValue) => {
  const webOrigins = envValue
    ? envValue.split(",").map((o) => o.trim()).filter(Boolean)
    : [...DEFAULT_WEB_ORIGINS];
  return [...new Set([...webOrigins, ...CAPACITOR_ORIGINS])];
};

const isCapacitorClient = (req) => {
  const headers = (req && req.headers) || {};
  const platform = headers["x-client-platform"];
  if (typeof platform === "string" && platform.trim().toLowerCase() === "capacitor") {
    return true;
  }
  return CAPACITOR_ORIGINS.includes(headers.origin);
};

/**
 * The request's Origin as an exact "scheme://host" string, for allow-list
 * comparison (CSRF Origin fallback in server.js).
 *
 * `new URL("capacitor://localhost").origin` is the string "null" — capacitor:
 * is a non-special scheme with an opaque origin — so rebuild it from
 * protocol+host in that case. The result is still only ever compared by
 * exact string match against the allow-list, and Origin/Referer are
 * forbidden headers that page JS cannot spoof, so this does not weaken the
 * check; it just stops iOS app requests from always failing it.
 */
const requestOrigin = (req) => {
  const headers = (req && req.headers) || {};
  const raw = headers.origin || headers.referer || "";
  try {
    const url = new URL(raw);
    return url.origin !== "null" ? url.origin : `${url.protocol}//${url.host}`;
  } catch {
    return "";
  }
};

/**
 * Fields to spread into a login/register/refresh JSON body: the refresh
 * token for Capacitor clients only, nothing at all for web (so the web
 * response shape is byte-identical to before).
 */
const refreshTokenBodyField = (req, tokens) =>
  isCapacitorClient(req) ? { refreshToken: tokens.refreshToken } : {};

module.exports = {
  CAPACITOR_ORIGINS,
  DEFAULT_WEB_ORIGINS,
  resolveAllowedOrigins,
  isCapacitorClient,
  requestOrigin,
  refreshTokenBodyField,
};
