# Google sign-in setup (one-time, account-side)

Code is ready for web, mobile web and the Android app. It stays hidden /
returns "not configured" until the values below are set. **Never paste the
client secret into chat** — it goes only into Render environment variables.

## 1. Google Cloud Console (console.cloud.google.com)

Use the same Google account/project as PageSpeed (`infinity-craft-space`).

1. **APIs & Services → OAuth consent screen**
   - User type: **External** → Create
   - App name: `Infinity Craft Space`
   - User support email: shop Gmail
   - App logo: optional (Play Store icon)
   - App domain: `infinitycraftspace.com`
   - Privacy policy: `https://infinitycraftspace.com/privacy-policy`
   - Terms: `https://infinitycraftspace.com/terms-and-conditions`
   - Developer contact email: shop Gmail → Save and continue
   - Scopes: add only `openid`, `.../auth/userinfo.email`,
     `.../auth/userinfo.profile` → Save
   - Test users: add your own Gmail while the app is in **Testing**
   - **Publish app** (Publishing status → In production) when ready for all
     customers. Basic scopes above do not need Google verification review.
2. **APIs & Services → Credentials → Create credentials → OAuth client ID**
   - Application type: **Web application**, name `Infinity Craft Space Web`
   - Authorised JavaScript origins:
     - `https://infinitycraftspace.com`
     - `https://www.infinitycraftspace.com`
     - `http://localhost:5173` (local dev only)
   - Authorised redirect URIs:
     - `https://infinity-craft-space-backend.onrender.com/api/auth/google/callback`
   - Create. Copy the **Client ID** (public) and **Client secret** (secret).
3. **Create credentials → OAuth client ID** again (Android, for the app
   identity record; the app flow itself uses the Web client via the system
   browser, so this is belt-and-braces for Play/Google association):
   - Application type: **Android**, name `Infinity Craft Space Android`
   - Package name: `com.infinitycraftspace.app`
   - SHA-1: add **both** fingerprints, one client each if Google asks:
     - Upload key SHA-1 (from your keystore:
       `keytool -list -v -keystore infinity-craft-space-upload.keystore -alias infinity-craft-space`)
     - Play App signing SHA-1 (Play Console → Setup → App integrity →
       App signing key certificate)

## 2. Render (backend environment)

Backend service → Environment → add, then redeploy:

```text
GOOGLE_CLIENT_ID=<web client id>.apps.googleusercontent.com
GOOGLE_CLIENT_SECRET=<web client secret — Render only>
GOOGLE_REDIRECT_URI=https://infinity-craft-space-backend.onrender.com/api/auth/google/callback
```

## 3. Vercel (frontend environment)

Project → Settings → Environment Variables (Production + Preview):

```text
VITE_GOOGLE_CLIENT_ID=<same web client id>.apps.googleusercontent.com
```

Redeploy the frontend after adding it (Vite bakes env at build time).
The Android app build picks the same value up from the GitHub Actions
build environment if set there; the app button itself only needs the
backend configured, because it opens the backend start URL in the
system browser.

## 4. Test checklist

1. Web: open `/login` → "Continue with Google" → pick account → lands
   signed in; guest cart/wishlist items merge.
2. Existing password account with the same Gmail: Google sign-in links to
   it (same orders/addresses), password login still works.
3. Android closed-testing build (new AAB after this change): Login →
   Continue with Google → system browser consent → returns into the app
   signed in. Until a new AAB is published, testers on the old build
   simply don't see the button.
4. If the button is missing on web, `VITE_GOOGLE_CLIENT_ID` was not set at
   build time. If Google shows `redirect_uri_mismatch`, the redirect URI
   in step 1.2 does not exactly match `GOOGLE_REDIRECT_URI`.
