const rateLimit = require("express-rate-limit");

// General API rate limiter - 100 requests per 15 minutes
const apiLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 100,
  message: {
    success: false,
    error: "Too many requests, please try again later.",
    retryAfter: "15 minutes",
  },
  standardHeaders: true, // Return rate limit info in the `RateLimit-*` headers
  legacyHeaders: false, // Disable the `X-RateLimit-*` headers
});

// Strict rate limiter for auth endpoints - 5 requests per 15 minutes
const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 5,
  message: {
    success: false,
    error:
      "Too many authentication attempts, please try again after 15 minutes.",
    retryAfter: "15 minutes",
  },
  standardHeaders: true,
  legacyHeaders: false,
});

// Login rate limiter - 10 attempts per 15 minutes, counts all attempts (no skip on success)
const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 10,
  message: {
    success: false,
    error: "Too many login attempts, please try again after 15 minutes.",
    retryAfter: "15 minutes",
  },
  standardHeaders: true,
  legacyHeaders: false,
  skipSuccessfulRequests: false, // Count ALL attempts — prevents burst attacks via successful logins
});

// Registration rate limiter - 3 registrations per hour
const registerLimiter = rateLimit({
  windowMs: 60 * 60 * 1000, // 1 hour
  max: 3,
  message: {
    success: false,
    error:
      "Too many accounts created from this IP, please try again after an hour.",
    retryAfter: "1 hour",
  },
  standardHeaders: true,
  legacyHeaders: false,
});

// Password reset rate limiter - 3 attempts per hour
const passwordResetLimiter = rateLimit({
  windowMs: 60 * 60 * 1000, // 1 hour
  max: 3,
  message: {
    success: false,
    error: "Too many password reset attempts, please try again after an hour.",
    retryAfter: "1 hour",
  },
  standardHeaders: true,
  legacyHeaders: false,
});

// Strict limiter for sensitive operations - 30 requests per minute
const strictLimiter = rateLimit({
  windowMs: 60 * 1000, // 1 minute
  max: 30,
  message: {
    success: false,
    error: "Rate limit exceeded for this operation.",
    retryAfter: "1 minute",
  },
  standardHeaders: true,
  legacyHeaders: false,
});

// Answer-verification limiter — tighter than password reset (5 per 15 min per IP)
const verifyAnswersLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 5,
  message: {
    success: false,
    error: "Too many verification attempts. Please try again later.",
    retryAfter: "15 minutes",
  },
  standardHeaders: true,
  legacyHeaders: false,
});

// Newsletter sign-up limiter — 5 attempts per hour per IP (stops list-bombing / email abuse)
const newsletterLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 5,
  message: {
    success: false,
    error: "Too many sign-up attempts. Please try again in an hour.",
    retryAfter: "1 hour",
  },
  standardHeaders: true,
  legacyHeaders: false,
});

// Chat/AI limiter — each request costs money, cap at 20 messages per 10 min per IP
const chatLimiter = rateLimit({
  windowMs: 10 * 60 * 1000, // 10 minutes
  max: 20,
  message: {
    success: false,
    error: "You've sent too many messages. Please wait a few minutes before trying again.",
    retryAfter: "10 minutes",
  },
  standardHeaders: true,
  legacyHeaders: false,
});

// Guest checkout limiter — unauthenticated order creation / payment
// verification, 20 requests per 15 minutes per IP (a purchase uses 2:
// create + verify, plus retries after a dismissed Razorpay modal).
// Signed-in customers are skipped: they are already covered by strictLimiter
// on /api/payment and are accountable to an account. Must run AFTER
// optionalAuth so req.user is known.
const guestCheckoutLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 20,
  message: {
    success: false,
    error: "Too many checkout attempts, please try again after 15 minutes.",
    retryAfter: "15 minutes",
  },
  standardHeaders: true,
  legacyHeaders: false,
  skip: (req) => !!req.user,
});

// Guest order-tracking limiter — lookup is by order id + email/phone, so cap
// guessing at 20 attempts per 15 minutes per IP. Signed-in tracking (own
// orders only) is skipped. Must run AFTER optionalAuth.
const guestTrackingLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 20,
  message: {
    success: false,
    error: "Too many tracking attempts, please try again after 15 minutes.",
    retryAfter: "15 minutes",
  },
  standardHeaders: true,
  legacyHeaders: false,
  skip: (req) => !!req.user,
});

// Account-deletion limiter — password-confirmed and irreversible, so cap
// guessing at 5 attempts per 15 minutes per IP (same budget as auth).
const accountDeletionLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 5,
  message: {
    success: false,
    error: "Too many account deletion attempts, please try again after 15 minutes.",
    retryAfter: "15 minutes",
  },
  standardHeaders: true,
  legacyHeaders: false,
});

// Push-token registration limiter — the app registers on launch, on token
// rotation and after login/logout, so allow 60/hour per IP (shared NATs
// included) while still capping token-spam into the registry.
const pushRegisterLimiter = rateLimit({
  windowMs: 60 * 60 * 1000, // 1 hour
  max: 60,
  message: {
    success: false,
    error: "Too many push registration attempts, please try again later.",
    retryAfter: "1 hour",
  },
  standardHeaders: true,
  legacyHeaders: false,
});

module.exports = {
  apiLimiter,
  pushRegisterLimiter,
  authLimiter,
  loginLimiter,
  registerLimiter,
  passwordResetLimiter,
  verifyAnswersLimiter,
  strictLimiter,
  chatLimiter,
  newsletterLimiter,
  guestCheckoutLimiter,
  guestTrackingLimiter,
  accountDeletionLimiter,
};
