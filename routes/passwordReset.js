const express = require("express");
const router = express.Router();
const { protect } = require("../middlewares/authMiddleware");
const {
  forgotPasswordLimiter,
  resetPasswordLimiter,
} = require("../middlewares/rateLimiter");
const {
  forgotPassword,
  resetPassword,
  securityQuestionsGone,
  getSecurityQuestionsStatus,
} = require("../controllers/passwordResetController");

// Public password-reset flow: emailed one-time code (rate-limited per
// IP+email, no auth required, generic responses — see controller).
router.post("/forgot-password", forgotPasswordLimiter, forgotPassword);
router.post("/reset-password", resetPasswordLimiter, resetPassword);

// Deprecated security-question recovery: 410 Gone for old clients.
// The status read stays harmless so logged-in profile screens in old
// app versions don't error; setting questions up is gone with the flow.
router.get("/security-questions/:token", securityQuestionsGone);
router.post("/verify-answers", securityQuestionsGone);
router.post("/setup-security-questions", protect, securityQuestionsGone);
router.get("/security-questions-status", protect, getSecurityQuestionsStatus);

module.exports = router;
