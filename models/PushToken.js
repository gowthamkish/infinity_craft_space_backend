const mongoose = require("mongoose");

// A device push-notification token registered by the Capacitor app
// (POST /api/push/register). One document per token (unique) — re-registering
// the same device updates platform/user/lastSeenAt instead of duplicating.
//
// `user` is null for guests; it is set to whoever is signed in at
// registration time and cleared when the app re-registers as a guest (e.g.
// after logout), so order pushes never go to the previous account on a
// shared device. The app must re-register after login/logout.
//
// NOTE: there is deliberately no sending logic yet — no Firebase/APNs
// credentials are configured. This collection is the registry a future
// sender (FCM HTTP v1) will read from; prune by lastSeenAt and delete tokens
// FCM reports as unregistered when that lands.
const pushTokenSchema = new mongoose.Schema(
  {
    token: { type: String, required: true, unique: true, maxlength: 1024 },
    platform: { type: String, enum: ["ios", "android"], required: true },
    user: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
    appVersion: { type: String, maxlength: 32 },
    lastSeenAt: { type: Date, default: Date.now },
  },
  { timestamps: true },
);

pushTokenSchema.index({ user: 1 });
pushTokenSchema.index({ platform: 1, lastSeenAt: -1 });

module.exports = mongoose.model("PushToken", pushTokenSchema);
