const crypto = require("crypto");
const bcrypt = require("bcryptjs");
const User = require("../models/User");
const PasswordResetLog = require("../models/PasswordResetLog");
const emailService = require("../utils/emailService");
const { passwordRegex } = require("../middlewares/validators");
const {
  normalizeEmailAddress,
  findUserByEmail,
} = require("../utils/emailAddress");

/**
 * Password recovery via emailed one-time code (OTP).
 *
 * This replaces the old security-question flow, which is deprecated:
 * the question endpoints answer 410 Gone (see securityQuestionsGone) and
 * registration no longer requires questions. The stored question fields
 * stay on the User document, harmless and unused, so no migration is
 * needed; they are still scrubbed on account deletion.
 *
 * Enumeration resistance: POST /forgot-password always returns the same
 * generic body whether or not the email belongs to an account, burns a
 * bcrypt hash either way, and sends the email fire-and-forget so mail
 * latency can't reveal existence either. POST /reset-password answers
 * every failure (unknown email, no/expired/wrong/locked code) with the
 * same generic error.
 */

const OTP_EXPIRY_MS = 10 * 60 * 1000; // 10 minutes
const MAX_OTP_ATTEMPTS = 5; // wrong guesses before the code is invalidated
const BCRYPT_COST = 12; // matches password / security-answer hashing

const GENERIC_FORGOT = {
  success: true,
  message: "If an account exists for that email, a reset code has been sent.",
};
const GENERIC_RESET_ERROR =
  "Invalid or expired reset code. Please request a new code.";

// Trim + lowercase, dots preserved. Lookup falls back to Gmail
// dot/plus variants so legacy dotless-stored accounts are found when
// the customer enters their dotted address (utils/emailAddress.js).
const normaliseEmail = normalizeEmailAddress;

// Non-blocking audit log (identifier stored only as a SHA-256 hash).
const auditLog = async (action, ip, ua, userId = null, identifier = null) => {
  try {
    const identifierHash = identifier
      ? crypto.createHash("sha256").update(identifier.toLowerCase()).digest("hex")
      : null;
    await PasswordResetLog.create({
      userId,
      identifierHash,
      action,
      ip,
      userAgent: ua?.slice(0, 200),
    });
  } catch {
    /* never let logging break the flow */
  }
};

// Step 1 — POST /api/auth/forgot-password  { email }
const forgotPassword = async (req, res) => {
  const ip = req.ip;
  const ua = req.headers["user-agent"];
  // `identifier` accepted for old app versions; only email-shaped values
  // can match an account, everything else gets the generic response.
  const email = normaliseEmail(req.body?.email || req.body?.identifier);

  try {
    const user =
      email && email.includes("@")
        ? await findUserByEmail(User, email, "_id email username deletedAt")
        : null;
    const account = user && !user.deletedAt ? user : null;

    // Always generate + hash a code (dummy work for unknown emails) so
    // response timing doesn't reveal whether the account exists. Only
    // the bcrypt hash is stored — never the code itself. A 6-digit code
    // is low-entropy, so the slow hash + 10-min expiry + 5-attempt cap
    // are what make guessing impractical.
    const otp = String(crypto.randomInt(0, 1_000_000)).padStart(6, "0");
    const otpHash = await bcrypt.hash(otp, BCRYPT_COST);

    if (account) {
      await User.updateOne(
        { _id: account._id },
        {
          $set: {
            passwordResetOtpHash: otpHash,
            passwordResetOtpExpiry: new Date(Date.now() + OTP_EXPIRY_MS),
            passwordResetOtpAttempts: 0,
          },
        },
      );
      // Fire-and-forget: awaiting Brevo/SMTP would make real accounts
      // measurably slower than unknown emails. sendPasswordResetOtp
      // never throws; a false return means the mailer is unconfigured
      // or the send failed — log it (without the code) and still answer
      // generically, exactly as for an unknown email.
      Promise.resolve(
        emailService.sendPasswordResetOtp(account.email, otp, account.username),
      )
        .then((sent) => {
          if (!sent) {
            // The user only ever sees the generic response, so this log
            // (with the mailer's real error, never the code) is the only
            // diagnosis. Search host logs for "[Email] SEND FAILED".
            console.error(
              "[PasswordReset] Reset code email could not be sent:",
              emailService.getLastEmailError?.() || "unknown mailer error",
              "— check BREVO_API_KEY / BREVO_SENDER_EMAIL (verified sender) or EMAIL_USER / EMAIL_PASSWORD",
            );
          }
        })
        .catch((err) =>
          console.error("[PasswordReset] Reset code email failed:", err.message),
        );
      await auditLog("otp_request", ip, ua, account._id, email);
    } else {
      await auditLog("otp_request_no_account", ip, ua, null, email || null);
    }

    return res.json(GENERIC_FORGOT);
  } catch (err) {
    console.error("forgotPassword error:", err);
    // Still generic — an error shape here would leak account existence.
    return res.json(GENERIC_FORGOT);
  }
};

// Step 2 — POST /api/auth/reset-password  { email, otp, newPassword }
const resetPassword = async (req, res) => {
  const ip = req.ip;
  const ua = req.headers["user-agent"];
  const email = normaliseEmail(req.body?.email || req.body?.identifier);
  const otp =
    req.body?.otp === undefined || req.body?.otp === null
      ? ""
      : String(req.body.otp).trim();
  const { newPassword } = req.body || {};

  const fail = () =>
    res.status(400).json({ success: false, error: GENERIC_RESET_ERROR });

  if (!email || !/^\d{6}$/.test(otp) || typeof newPassword !== "string") {
    return fail();
  }

  // Same password rules as registration (middlewares/validators), plus a
  // length cap so a huge body can't make bcrypt chew on megabytes.
  if (newPassword.length > 128 || !passwordRegex.test(newPassword)) {
    return res.status(400).json({
      success: false,
      error:
        "Password must be at least 8 characters and contain at least one uppercase letter, one lowercase letter, one number, and one special character (@$!%*?&)",
    });
  }

  try {
    // passwordResetOtpHash / previousPasswordHash are select:false.
    const user = await findUserByEmail(
      User,
      email,
      "+passwordResetOtpHash +previousPasswordHash",
    );

    const clearOtp = {
      passwordResetOtpHash: "",
      passwordResetOtpExpiry: "",
      passwordResetOtpAttempts: "",
    };

    if (
      !user ||
      user.deletedAt ||
      !user.passwordResetOtpHash ||
      !user.passwordResetOtpExpiry ||
      user.passwordResetOtpExpiry.getTime() <= Date.now()
    ) {
      // Burn a bcrypt comparison so unknown/expired cases take about as
      // long as a wrong-code check.
      await bcrypt
        .compare(otp, "$2a$12$LQv3c1yqBWVHxkd0LHAkCOYz6TtxMQJqhN8/LewYpfQiZMHfEdx.q")
        .catch(() => false);
      if (user && user.passwordResetOtpHash) {
        // Expired code: clear it so it can't be probed further.
        await User.updateOne({ _id: user._id }, { $unset: clearOtp });
      }
      await auditLog("otp_reset_fail", ip, ua, user?._id || null, email);
      return fail();
    }

    if ((user.passwordResetOtpAttempts || 0) >= MAX_OTP_ATTEMPTS) {
      await User.updateOne({ _id: user._id }, { $unset: clearOtp });
      await auditLog("otp_reset_locked", ip, ua, user._id, email);
      return fail();
    }

    const codeOk = await bcrypt.compare(otp, user.passwordResetOtpHash);
    if (!codeOk) {
      // Atomic increment so parallel guesses share one attempt budget.
      const updated = await User.findOneAndUpdate(
        { _id: user._id, passwordResetOtpHash: user.passwordResetOtpHash },
        { $inc: { passwordResetOtpAttempts: 1 } },
        { new: true },
      );
      const attempts = updated?.passwordResetOtpAttempts ?? MAX_OTP_ATTEMPTS;
      if (attempts >= MAX_OTP_ATTEMPTS) {
        // Attempt budget spent — invalidate the code outright.
        await User.updateOne({ _id: user._id }, { $unset: clearOtp });
        await auditLog("otp_reset_locked", ip, ua, user._id, email);
      } else {
        await auditLog("otp_reset_fail", ip, ua, user._id, email);
      }
      return fail();
    }

    // Code is correct. Reject reusing the current/previous password
    // (same rule as the old reset flow). The code stays valid for a
    // retry with a different password until expiry/attempts run out.
    if (await bcrypt.compare(newPassword, user.password)) {
      return res.status(400).json({
        success: false,
        error: "New password cannot be the same as your current password.",
      });
    }
    if (
      user.previousPasswordHash &&
      (await bcrypt.compare(newPassword, user.previousPasswordHash))
    ) {
      return res.status(400).json({
        success: false,
        error: "New password cannot be the same as your previous password.",
      });
    }

    const newHash = await bcrypt.hash(newPassword, BCRYPT_COST);
    await User.updateOne(
      { _id: user._id },
      {
        $set: {
          previousPasswordHash: user.password, // rotate
          password: newHash,
          passwordChangedAt: new Date(), // invalidates existing access JWTs
          loginAttempts: 0,
          lockUntil: null,
          emailVerified: true, // OTP proved mailbox ownership
          refreshTokens: [], // revoke every session / device
          // A Google-only user setting a password becomes google+local.
          ...(user.googleId ? { authProvider: "google+local" } : {}),
        },
        $unset: {
          ...clearOtp,
          // Legacy security-question flow tokens, if any are still around.
          verificationToken: "",
          verificationTokenExpiry: "",
          resetToken: "",
          resetTokenExpiry: "",
        },
      },
    );

    await auditLog("otp_reset_success", ip, ua, user._id, email);
    return res.json({
      success: true,
      message: "Password reset successfully. Please log in with your new password.",
    });
  } catch (err) {
    console.error("resetPassword error:", err);
    return res
      .status(500)
      .json({ success: false, error: "Password reset failed. Please try again." });
  }
};

// Deprecated security-question recovery — 410 Gone.
// GET /security-questions/:token, POST /verify-answers and the profile
// POST /setup-security-questions all land here: recovery is by emailed
// code now, and collecting new answers would store sensitive data for a
// flow that no longer exists. GET /security-questions-status stays as a
// harmless read (below) so old app versions don't crash checking it.
const securityQuestionsGone = (req, res) =>
  res.status(410).json({
    success: false,
    error:
      "Security-question recovery is no longer available. Please use the reset code sent to your email.",
    code: "SECURITY_QUESTIONS_DEPRECATED",
  });

const getSecurityQuestionsStatus = async (req, res) => {
  // Harmless compatibility read for old clients: questions are no longer
  // used for recovery, so report none configured and flag deprecation
  // instead of erroring a logged-in profile screen.
  return res.json({ hasQuestions: false, configured: [], deprecated: true });
};

module.exports = {
  forgotPassword,
  resetPassword,
  securityQuestionsGone,
  // Back-compat export names for the deprecated endpoints.
  getSecurityQuestions: securityQuestionsGone,
  verifyAnswers: securityQuestionsGone,
  setupSecurityQuestions: securityQuestionsGone,
  getSecurityQuestionsStatus,
  OTP_EXPIRY_MS,
  MAX_OTP_ATTEMPTS,
};
