// Validation for POST /api/push/register payloads (pure, unit-tested).
//
// FCM registration tokens are ~150-200 chars of [A-Za-z0-9:_-]; APNs device
// tokens (if ever sent raw instead of via FCM) are 64 hex chars. We accept a
// generous-but-bounded charset/length so junk, whitespace-padded or
// object-shaped values (NoSQL-injection attempts) never reach the model.

const PUSH_PLATFORMS = Object.freeze(["ios", "android"]);
const TOKEN_PATTERN = /^[A-Za-z0-9:_-]{16,1024}$/;

/**
 * @returns {{ ok: true, value: { token, platform, appVersion } }
 *          | { ok: false, error: string }}
 */
const validatePushRegistration = (body) => {
  const { token, platform, appVersion } = body || {};

  if (typeof token !== "string" || !TOKEN_PATTERN.test(token.trim())) {
    return { ok: false, error: "A valid push token is required" };
  }
  if (!PUSH_PLATFORMS.includes(platform)) {
    return { ok: false, error: `platform must be one of: ${PUSH_PLATFORMS.join(", ")}` };
  }
  if (
    appVersion !== undefined &&
    (typeof appVersion !== "string" || appVersion.trim().length > 32)
  ) {
    return { ok: false, error: "appVersion must be a string of at most 32 characters" };
  }

  return {
    ok: true,
    value: {
      token: token.trim(),
      platform,
      appVersion: typeof appVersion === "string" ? appVersion.trim() : undefined,
    },
  };
};

/** Token-only validation for unregister (DELETE /api/push/register). */
const validatePushTokenOnly = (body) => {
  const { token } = body || {};
  if (typeof token !== "string" || !TOKEN_PATTERN.test(token.trim())) {
    return { ok: false, error: "A valid push token is required" };
  }
  return { ok: true, value: { token: token.trim() } };
};

module.exports = { PUSH_PLATFORMS, validatePushRegistration, validatePushTokenOnly };
