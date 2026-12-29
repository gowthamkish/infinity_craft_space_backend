const express = require("express");
const mongoose = require("mongoose");
const cors = require("cors");
const helmet = require("helmet");
const cookieParser = require("cookie-parser");
const mongoSanitize = require("express-mongo-sanitize");
const cron = require("node-cron");
require("dotenv").config();
const authRoutes = require("./routes/auth");
const passwordResetRoutes = require("./routes/passwordReset");
const productRoutes = require("./routes/products");
const adminRoutes = require("./routes/admin");
const categoryRoutes = require("./routes/categories");
const { protect, isAdmin } = require("./middlewares/authMiddleware");
const { apiLimiter, strictLimiter } = require("./middlewares/rateLimiter");
const { sanitizeInput } = require("./middlewares/validators");
const { resolveAllowedOrigins, requestOrigin } = require("./utils/clientPlatform");

const crypto = require("crypto");
const app = express();

// Trust only known private/loopback ranges — prevents X-Forwarded-For spoofing on Render
app.set("trust proxy", "loopback, linklocal, uniquelocal");

// ALLOWED_ORIGINS replaces the web defaults, but the Capacitor app origins
// (https://localhost Android, capacitor://localhost iOS) are ALWAYS allowed —
// see utils/clientPlatform.js. Everything else stays strict in production.
const allowedOrigins = resolveAllowedOrigins(process.env.ALLOWED_ORIGINS);

console.log("CORS Allowed Origins:", allowedOrigins);

// Security headers — CSP, X-Frame-Options, X-Content-Type-Options, etc.
app.use(
  helmet({
    crossOriginResourcePolicy: { policy: "cross-origin" }, // allow Cloudinary images
    contentSecurityPolicy: {
      directives: {
        defaultSrc:  ["'self'"],
        scriptSrc:   ["'self'"],
        styleSrc:    ["'self'", "'unsafe-inline'"],
        imgSrc:      ["'self'", "data:", "https://res.cloudinary.com"],
        connectSrc:  ["'self'", "https://api.razorpay.com", "https://checkout.razorpay.com"],
        frameSrc:    ["https://api.razorpay.com", "https://checkout.razorpay.com"],
        objectSrc:   ["'none'"],
        upgradeInsecureRequests: [],
      },
    },
  }),
);

const corsMiddleware = cors({
    origin: (origin, callback) => {
      // In development, allow requests with no origin (Postman, curl, etc.).
      // In production, every legitimate browser request will have an Origin header.
      if (!origin) {
        if (process.env.NODE_ENV !== "production") return callback(null, true);
        return callback(new Error("CORS: Origin header required in production"));
      }

      if (allowedOrigins.includes(origin)) {
        callback(null, true);
      } else if (process.env.NODE_ENV === "production") {
        console.warn(`CORS blocked: ${origin}`);
        callback(new Error(`CORS: Origin ${origin} not allowed`));
      } else {
        console.warn(`CORS dev-allow: ${origin}`);
        callback(null, true);
      }
    },
    credentials: true, // Required for httpOnly cookies
    methods: ["GET", "POST", "PUT", "DELETE", "PATCH", "OPTIONS", "HEAD"],
    allowedHeaders: [
      "Content-Type",
      "Authorization",
      "Accept",
      "Origin",
      "X-Requested-With",
      "X-CSRF-Token",
      "X-Client-Platform", // Capacitor app identifies itself for native auth flow
    ],
    exposedHeaders: ["Content-Length", "X-JSON-Response"],
    maxAge: 86400, // 24 hours
    optionsSuccessStatus: 200,
  });

// Browsers always send an Origin header; crawlers and uptime monitors never do. These few read-only public
// endpoints must work without one — otherwise Google can't fetch the sitemap and pingers get a 403.
// Everything else keeps the strict rule.
const NO_ORIGIN_PATHS = [/^\/sitemap\.xml$/, /^\/health$/, /^\/prerender\/(home|product\/[^/]+)$/, /^\/api\/(blog|seo)-agent\/tick$/];
app.use((req, res, next) => {
  const publicRead = !req.headers.origin && (req.method === "GET" || req.method === "HEAD") && NO_ORIGIN_PATHS.some((re) => re.test(req.path));
  return publicRead ? next() : corsMiddleware(req, res, next);
});

// Add additional CORS headers middleware for APIs
app.use((req, res, next) => {
  const origin = req.headers.origin;
  if (origin && allowedOrigins.includes(origin)) {
    res.header("Access-Control-Allow-Origin", origin);
    res.header("Access-Control-Allow-Credentials", "true");
    res.header(
      "Access-Control-Allow-Headers",
      "Origin, X-Requested-With, Content-Type, Accept, Authorization, X-CSRF-Token, X-Client-Platform",
    );
    res.header(
      "Access-Control-Allow-Methods",
      "GET, POST, PUT, DELETE, PATCH, OPTIONS",
    );
  }
  next();
});

app.use(cookieParser());

// Apply global rate limiting
app.use("/api/", apiLimiter);

// ── CSRF protection ────────────────────────────────────────────────────────────
// Double-submit cookie pattern: server issues a random token in a readable cookie;
// client must echo it back in X-CSRF-Token header on every state-changing request.
app.get("/api/auth/csrf-token", (req, res) => {
  const token = crypto.randomBytes(32).toString("hex");
  const isProd = process.env.NODE_ENV === "production";
  res.cookie("_csrf", token, {
    httpOnly: false,   // Must be readable by JS so the client can send it as a header
    secure: isProd,
    sameSite: isProd ? "none" : "lax",
    maxAge: 24 * 60 * 60 * 1000, // 24 hours
  });
  res.json({ csrfToken: token });
});

function csrfProtect(req, res, next) {
  // Only enforce on state-changing methods
  if (["GET", "HEAD", "OPTIONS"].includes(req.method)) return next();
  // Skip CSRF check for Razorpay webhook (uses signature-based auth) and SSE
  // Login/register have no authenticated session to exploit, so CSRF is not needed.
  // Guest checkout (POST /api/payment, /verify-payment, /api/shipping/track)
  // is deliberately NOT skipped: the frontend fetches a CSRF token and sends
  // X-CSRF-Token on every state-changing request whether or not the customer
  // is signed in, and the Origin fallback below covers iOS cookie blocking.
  // Keeping the check means an authed request can never be forged via the
  // guest path either.
  // More importantly, iOS Safari (ITP) blocks cross-origin cookies, which breaks the
  // double-submit cookie pattern for these first-time calls before any session exists.
  const skipPaths = [
    "/api/payment/webhook",
    "/api/shipping/webhook",
    "/api/sse/stream",
    "/api/auth/login",
    "/api/auth/register",
    // Password-reset flow: unauthenticated calls before session exists
    "/api/auth/forgot-password",
    "/api/auth/verify-otp",
    "/api/auth/verify-answers",
    "/api/auth/reset-password",
    // Google sign-in: unauthenticated, token/code verified server-side.
    // (Prefix match covers /google, /google/exchange; start/callback are GET.)
    "/api/auth/google",
  ];
  if (skipPaths.some((p) => req.path.startsWith(p))) return next();

  const cookieToken = req.cookies._csrf;
  const headerToken = req.headers["x-csrf-token"];

  // Standard double-submit cookie check
  if (cookieToken && headerToken && cookieToken === headerToken) return next();

  // iOS Safari ITP blocks third-party cookies on cross-origin requests, so the
  // _csrf cookie may never arrive. Fall back to Origin/Referer validation:
  // if the request comes from a trusted origin AND includes any X-CSRF-Token header,
  // it cannot be a cross-site forgery (browsers set Origin on all cross-origin requests
  // and it is a forbidden header that JS cannot spoof).
  if (headerToken) {
    // Use the same allow-list as CORS (it has built-in production defaults when
    // ALLOWED_ORIGINS is unset) and compare exact origins, not string prefixes.
    // requestOrigin() also handles capacitor://localhost, whose URL.origin
    // is the opaque string "null" (non-special scheme) — without that, every
    // iOS app request would fail this fallback when its _csrf cookie is
    // blocked by WKWebView. Still an exact allow-list match on a forbidden
    // header, so the check is no weaker than before.
    const origin = requestOrigin(req);
    if (origin && allowedOrigins.includes(origin)) return next();
  }

  return res.status(403).json({ success: false, error: "Invalid CSRF token" });
}
app.use(csrfProtect);

// Body parsers MUST run before the sanitisers below — sanitising an
// unparsed body is a no-op.
//
// Limits: 2 MB covers every ordinary JSON call (checkout, cart, chat,
// 500-row bulk import of text rows). Only the authenticated image-upload
// endpoints get 25 MB, which fits a product gallery / review photo set of
// base64 images (base64 inflates bytes by ~33%) without letting any public
// endpoint accept a 50 MB body. Per-image count/size is validated again in
// config/cloudinary.js. Urlencoded forms are small, hence 1 MB / 1000 params.
const verifyRawBody = (req, _res, buf) => {
  // Razorpay signs the exact raw bytes of the webhook body, so keep them.
  if (req.originalUrl.startsWith("/api/payment/webhook")) req.rawBody = buf;
};
const standardJson = express.json({ limit: "2mb", verify: verifyRawBody });
const largeJson = express.json({ limit: "25mb", verify: verifyRawBody });
const LARGE_JSON_ROUTES = [
  /^\/api\/products\/?$/, // POST create product (base64 gallery)
  /^\/api\/products\/[^/]+$/, // PUT update product
  /^\/api\/reviews\/?$/, // POST review with photos
  /^\/api\/reviews\/[^/]+$/, // PUT review with photos
  /^\/api\/blog(\/|$)/, // cover image
  /^\/api\/instagram(\/|$)/, // post image
  /^\/api\/admin\/products\/bulk-import$/, // 500 parsed rows
];
app.use((req, res, next) => {
  const large =
    ["POST", "PUT", "PATCH"].includes(req.method) &&
    LARGE_JSON_ROUTES.some((re) => re.test(req.path));
  return (large ? largeJson : standardJson)(req, res, next);
});
app.use(
  express.urlencoded({
    limit: "1mb",
    extended: true,
    parameterLimit: 1000,
  }),
);

// Recursively strip $ and . keys (NoSQL injection defence).
// Express 5 makes req.query read-only, so we call sanitize() manually on
// writable fields only instead of using the middleware form.
app.use((req, _res, next) => {
  if (req.body)   req.body   = mongoSanitize.sanitize(req.body,   { replaceWith: "_" });
  if (req.params) req.params = mongoSanitize.sanitize(req.params, { replaceWith: "_" });
  next();
});

// Apply input sanitization to all routes
app.use(sanitizeInput);


// Mongoose does not retry a failed *initial* connection, so without this the
// server keeps running with no DB and every query times out while buffering.
const connectWithRetry = (attempt = 1) => {
  mongoose
    .connect(process.env.MONGO_URI, {
      maxPoolSize: 10,              // up from default 5; handles concurrent requests under load
      serverSelectionTimeoutMS: 5000, // fail fast if Atlas is unreachable
      socketTimeoutMS: 45000,        // drop idle sockets after 45s
    })
    .then(() => console.log("MongoDB connected"))
    .catch((err) => {
      const delay = Math.min(30000, 2000 * attempt);
      console.error(
        `MongoDB connection failed (attempt ${attempt}): ${err.message}. ` +
          `Check Atlas Network Access allows this IP. Retrying in ${delay / 1000}s...`,
      );
      setTimeout(() => connectWithRetry(attempt + 1), delay);
    });
};
connectWithRetry();

mongoose.connection.on("disconnected", () => console.warn("MongoDB disconnected"));
mongoose.connection.on("reconnected", () => console.log("MongoDB reconnected"));

app.use("/api/auth", authRoutes);
app.use("/api/auth", passwordResetRoutes);
app.use("/api/products", productRoutes);
app.use("/api/admin", protect, isAdmin, adminRoutes);
app.use("/api/categories", categoryRoutes);
app.use("/api/orders", protect, require("./routes/order"));
app.use("/api/cart", protect, require("./routes/cart"));
app.use("/api/payment", strictLimiter, require("./routes/payment")); // Strict limiting for payments
app.use("/api/reviews", require("./routes/reviews"));
app.use("/api/coupons", require("./routes/coupons"));
app.use("/api/stats", require("./routes/stats")); // public home-page stats
app.use("/api/newsletter", require("./routes/newsletter"));
app.use("/api/qna", require("./routes/qna"));
app.use("/api/returns", require("./routes/returns"));
// Shiprocket shipping integration (webhook is public, rest is protected inside the router)
app.use("/api/shipping", require("./routes/shipping"));
// Pincode-based delivery estimation (public)
app.use("/api/delivery", require("./routes/delivery"));
// Server-Sent Events — real-time order status push
app.use("/api/sse", require("./routes/sse"));
// WhatsApp notifications (admin APIs: logs, test, resend)
app.use("/api/whatsapp", require("./routes/whatsapp"));
// AI chat agent (public + optionalAuth; rate limited inside the route)
app.use("/api/blog", require("./routes/blog"));
app.use("/api/blog-agent", require("./routes/blogAgent"));
app.use("/api/instagram", require("./routes/instagram"));
app.use("/api/seo-agent", require("./routes/seoAgent"));
app.use("/api/marketing", require("./routes/marketing"));
app.use("/api/chat", require("./routes/chat"));
// Push token registry for the Capacitor app (optionalAuth; no sender yet)
app.use("/api/push", require("./routes/push"));
// Dynamic sitemap (no auth required — for search engine crawlers)
app.use("/", require("./routes/sitemap"));
// Crawler-ready HTML for AI/answer-engine bots (GEO/AEO)
app.use("/", require("./routes/seo"));

// ── Centralised error handler ─────────────────────────────────────────────────
// Differentiates operational errors (safe to expose) from programmer errors
// (log + generic message) so Sentry doesn't fill up with expected 4xx noise.
app.use((error, req, res, next) => { // eslint-disable-line no-unused-vars
  // Payload too large (multer / express.json limit)
  if (error.type === "entity.too.large" || error.status === 413) {
    return res.status(413).json({
      success: false,
      error: "Payload too large. Please reduce the number of images or image sizes.",
      details: "Please reduce the number or size of images and try again.",
    });
  }

  // Mongoose bad ObjectId (e.g. /api/products/not-an-id)
  if (error.name === "CastError" && error.kind === "ObjectId") {
    return res.status(400).json({ success: false, error: "Invalid ID format" });
  }

  // Mongoose duplicate key (e.g. duplicate email on register)
  if (error.code === 11000) {
    const field = Object.keys(error.keyValue || {})[0] || "field";
    return res.status(409).json({
      success: false,
      error: `${field.charAt(0).toUpperCase() + field.slice(1)} already exists`,
    });
  }

  // Mongoose validation error (schema-level constraints)
  if (error.name === "ValidationError") {
    const messages = Object.values(error.errors).map((e) => e.message);
    return res.status(400).json({ success: false, error: messages.join(", ") });
  }

  // JWT errors (malformed token outside of auth middleware)
  if (error.name === "JsonWebTokenError" || error.name === "TokenExpiredError") {
    return res.status(401).json({ success: false, error: "Invalid or expired token" });
  }

  // CORS rejection
  if (error.message && error.message.startsWith("CORS:")) {
    return res.status(403).json({ success: false, error: error.message });
  }

  // Programmer / unexpected error — log fully, return generic message
  console.error("Unhandled error:", error);
  res.status(500).json({
    success: false,
    error: "Internal server error",
    message: process.env.NODE_ENV === "development" ? error.message : "Something went wrong",
  });
});

// ── Health check ──────────────────────────────────────────────────────────────
// email: provider + configured flag only (no secrets) — lets a broken
// mail setup be spotted without opening the host's env panel.
app.get("/health", (_req, res) =>
  res.json({
    status: "ok",
    uptime: process.uptime(),
    mongo: mongoose.connection.readyState === 1 ? "connected" : "disconnected",
    email: require("./utils/emailService").getEmailConfigStatus(),
    timestamp: new Date().toISOString(),
  }),
);

// ── Abandoned cart cron — daily at 10:00 AM IST ──────────────────────────────
cron.schedule("0 10 * * *", () => {
  require("./jobs/abandonedCartJob")();
}, { timezone: "Asia/Kolkata" });

// ── WhatsApp retry cron — every 10 minutes, sweep failed/pending logs ─────────
cron.schedule("*/10 * * * *", async () => {
  if (process.env.WHATSAPP_ENABLED !== "true") return; // WhatsApp is switched off for now
  try {
    const { retryFailedNotifications } = require("./services/whatsappService");
    const count = await retryFailedNotifications();
    if (count > 0) console.log(`[WhatsApp Cron] Retried ${count} failed notification(s)`);
  } catch (err) {
    console.error("[WhatsApp Cron] Error:", err.message);
  }
});

// ── Blog agent — writes a post every N days (schedule is editable in Admin → Blog) ──
require("./services/blogAgentScheduler").startScheduler(cron);
require("./services/seoAgent").startScheduler(cron); // weekly SEO & website-health audit

const PORT = process.env.PORT || 5000;
const server = app.listen(PORT, () => {
  console.log(`Server running on port ${PORT}`);
  // Loud one-liner if mail is unconfigured — password-reset codes and
  // order emails fail silently for users otherwise.
  require("./utils/emailService").logEmailConfigStatus();
});
// Node's 5s default keep-alive is shorter than the idle timeout of the proxy
// in front of us on Render, which can hand a request to a socket Node has
// just closed (client sees a reset and retries). Outlive the proxy instead.
server.keepAliveTimeout = 65000;
server.headersTimeout = 66000; // must exceed keepAliveTimeout
