# Capacitor app — backend contract

Backend support for the Capacitor (Android/iOS) app. No new env vars and no
deploy-time config: the app origins are allow-listed in code
(`utils/clientPlatform.js`).

## CORS

`https://localhost` (Android WebView) and `capacitor://localhost` (iOS
WKWebView) are always allowed, even when `ALLOWED_ORIGINS` is set (the env
var replaces only the web defaults). All other origins keep the existing
production strictness. `X-Client-Platform` is an allowed request header.

## Auth: native refresh-token flow

Web flow is unchanged: httpOnly `token`/`refreshToken` cookies
(`SameSite=None; Secure` in prod), access token also in the JSON body.

Cross-site cookies inside a WebView are unreliable (WKWebView custom-scheme
origin + ITP-style third-party cookie blocking on iOS; Android WebView
third-party cookie policy), so Capacitor clients get a body-based variant:

- Send `X-Client-Platform: capacitor` on **every** API request (or rely on
  the Capacitor Origin, which is also recognised — the header is preferred
  because it is explicit).
- `POST /api/auth/login`, `POST /api/auth/register` and
  `POST /api/auth/refresh-token` responses then include `refreshToken` in
  the JSON body. Web clients never receive it.
- Store the refresh token in **native secure storage** (Keychain/Keystore
  via a secure-storage plugin) — not `localStorage`. Keep the access token
  in memory/`sessionStorage` and send it as `Authorization: Bearer …` as
  today.
- Refresh with `POST /api/auth/refresh-token` and body
  `{ "refreshToken": "…" }` (plus the platform header). Rotation is
  identical to the cookie flow: the presented token is consumed
  (allow-list hash pulled atomically) and a new pair is issued — always
  overwrite the stored refresh token with the one in the response. A
  replayed/rotated/logged-out token is rejected with 401.
- Logout: `POST /api/auth/logout` with body `{ "refreshToken": "…" }` (plus
  platform header) revokes the native token server-side; then delete it
  from secure storage.

Why this doesn't weaken web security: the platform header is spoofable only
by non-browser clients, which could already read the `Set-Cookie` refresh
token from their own login. A cross-site web attacker can't use it — the
custom header triggers a CORS preflight that fails for non-allow-listed
origins, so the request is never sent and the token-bearing response is
never readable. Credentials are still required, and body-presented refresh
tokens are honoured only for Capacitor-identified requests.

## CSRF

Unchanged mechanism, works for the app: `GET /api/auth/csrf-token`, send the
returned token as `X-CSRF-Token` on every state-changing request. If the
WebView blocks the `_csrf` cookie, the existing Origin-allow-list fallback
applies — Capacitor origins are on that list, and origin extraction now
handles `capacitor://localhost` correctly (`URL.origin` is `"null"` for
that scheme). Login/register/password-reset remain CSRF-exempt as before;
refresh, logout and push registration are not exempt, so fetch a CSRF token
at app start.

## Push tokens

- `POST /api/push/register` — body
  `{ "token": "…", "platform": "ios" | "android", "appVersion": "1.0.0" }`
  (`appVersion` optional). Auth optional: send the Bearer access token when
  signed in to link the device to the user; guests register unlinked.
  Upsert by token (dedupe). Response:
  `{ success, registered, platform, linkedToUser }` (token never echoed).
- `DELETE /api/push/register` or `POST /api/push/unregister` — body
  `{ "token": "…" }`. Idempotent.
- Rate limit: 60/hour/IP (plus the global API limiter).
- **Re-register after login and after logout**: registration sets the
  device's user to the current session (null for guests), so pushes follow
  the right account on shared devices.
- No sending logic yet: no Firebase/APNs credentials are configured.
  `PushToken` documents (`token`, `platform`, `user`, `appVersion`,
  `lastSeenAt`) are the registry a future FCM HTTP v1 sender will read;
  prune by `lastSeenAt` and delete tokens FCM reports unregistered.
