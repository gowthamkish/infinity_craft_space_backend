// Read-only GET/HEAD endpoints that legitimately arrive without an Origin
// header: crawlers/uptime monitors, and top-level browser navigations.
// The Google OAuth start/callback are navigations (custom tab -> backend ->
// Google -> backend), so browsers send no Origin on them; without this
// exemption production CORS 403s the Android Google sign-in flow.
// Everything else keeps the strict Origin rule.
const NO_ORIGIN_PATHS = [
  /^\/sitemap\.xml$/,
  /^\/health$/,
  /^\/prerender\/(home|products|blog|blog\/[^/]+|category\/[^/]+|product\/[^/]+)$/,
  /^\/api\/(blog|seo)-agent\/tick$/,
  /^\/api\/auth\/google\/(start|callback)$/,
];

function isNoOriginPath(method, path) {
  return (method === "GET" || method === "HEAD") && NO_ORIGIN_PATHS.some((re) => re.test(path));
}

module.exports = { NO_ORIGIN_PATHS, isNoOriginPath };
