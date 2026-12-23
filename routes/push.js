const router = require("express").Router();
const PushToken = require("../models/PushToken");
const { optionalAuth } = require("../middlewares/authMiddleware");
const { pushRegisterLimiter } = require("../middlewares/rateLimiter");
const {
  validatePushRegistration,
  validatePushTokenOnly,
} = require("../utils/pushTokenInput");

// ── Push token registry (Capacitor app) ──────────────────────────────────────
// POST   /api/push/register   { token, platform: "ios"|"android", appVersion? }
// DELETE /api/push/register   { token }
// POST   /api/push/unregister { token }   (alias; some clients dislike DELETE bodies)
//
// Auth is OPTIONAL: guests register too (broadcast offers), and when a valid
// access token is present the device is linked to that user (order updates).
// Registration is an upsert keyed by token, and `user` is always set to the
// current session (null for guests) — so the app MUST re-register after
// login and after logout, otherwise pushes follow the previous account.
//
// Like every state-changing route these sit behind the global CSRF check in
// server.js: send X-CSRF-Token (from GET /api/auth/csrf-token) as usual; the
// Origin fallback covers the Capacitor origins when the _csrf cookie is
// blocked by the WebView.
//
// No sending logic exists yet (no Firebase/APNs credentials) — see
// models/PushToken.js.

const register = async (req, res) => {
  const { ok, value, error } = validatePushRegistration(req.body);
  if (!ok) return res.status(400).json({ success: false, error });

  try {
    const set = {
      platform: value.platform,
      user: req.user ? req.user._id : null,
      lastSeenAt: new Date(),
    };
    if (value.appVersion !== undefined) set.appVersion = value.appVersion;

    // Atomic upsert → concurrent registrations of one device can't duplicate.
    await PushToken.findOneAndUpdate(
      { token: value.token },
      { $set: set, $setOnInsert: { token: value.token } },
      { upsert: true, new: true },
    );

    // Never echo the token back; it is a device credential.
    return res.json({
      success: true,
      registered: true,
      platform: value.platform,
      linkedToUser: Boolean(req.user),
    });
  } catch (err) {
    console.error("Push register error:", err.message);
    return res.status(500).json({ success: false, error: "Failed to register push token" });
  }
};

const unregister = async (req, res) => {
  const { ok, value, error } = validatePushTokenOnly(req.body);
  if (!ok) return res.status(400).json({ success: false, error });

  try {
    // Possession of the token is the proof of ownership — it is only ever
    // known to the device that received it. Idempotent: unknown token is
    // still a success so logout flows never fail on this.
    const result = await PushToken.deleteOne({ token: value.token });
    return res.json({ success: true, unregistered: result.deletedCount > 0 });
  } catch (err) {
    console.error("Push unregister error:", err.message);
    return res.status(500).json({ success: false, error: "Failed to unregister push token" });
  }
};

router.post("/register", pushRegisterLimiter, optionalAuth, register);
router.delete("/register", pushRegisterLimiter, optionalAuth, unregister);
router.post("/unregister", pushRegisterLimiter, optionalAuth, unregister);

module.exports = router;
