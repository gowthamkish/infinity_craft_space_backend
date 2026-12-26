# Email setup — Brevo domain authentication

## Why this is needed

Transactional email (password-reset OTP, order confirmations) is sent via
Brevo's HTTPS API from `utils/emailService.js`. The sender is fully
env-driven (`BREVO_SENDER_EMAIL` / `BREVO_SENDER_NAME`), but it currently
falls back to the shop Gmail address.

Sending from a Gmail address through Brevo cannot pass DKIM/SPF/DMARC
alignment for `infinitycraftspace.com`. In practice Brevo then only
delivers to recipients verified inside the Brevo account, and other
customers (e.g. forgot-password) never receive mail. Verifying each
customer is not the fix — authenticating our own domain is, once.

Target end state:

- `infinitycraftspace.com` authenticated in Brevo (DKIM + DMARC, SPF if
  Brevo asks for it).
- `BREVO_SENDER_EMAIL=support@infinitycraftspace.com` on Render.
- `SHOP_EMAIL` stays the monitored shop Gmail inbox: the code sets it as
  the default `Reply-To`, so customer replies still land there even
  though `support@` needs no mailbox for sending.
- `/health` shows `email.sender` on our domain and `email.warning: null`.
  A free-mailbox sender now produces a loud warning in `/health` and the
  startup log so this cannot regress silently.

## Steps only the account owner can do

These need the Brevo, DNS-host and Render accounts — they cannot be done
from the codebase.

### 1. Add the domain in Brevo (gets the exact record values)

1. Brevo dashboard → **Senders & IP → Domains** → **Add a domain**.
2. Enter `infinitycraftspace.com` and continue. Brevo shows the DNS
   records to add — typically:
   - a `brevo-code` TXT record (domain ownership),
   - two DKIM records, `brevo1._domainkey` and `brevo2._domainkey`
     (CNAMEs pointing at `*.dkim.brevo.com`, or TXT values — copy
     exactly what Brevo shows, do not invent values),
   - a DMARC TXT record for `_dmarc`.
3. If Brevo also asks for SPF, it is a TXT record on the apex containing
   `include:spf.brevo.com`. **Merge it into the existing SPF record if
   one exists** — a domain must have exactly one SPF TXT record, e.g.
   `v=spf1 include:spf.brevo.com ~all` (plus any other legitimate
   senders already listed there).

Recommended DMARC value if Brevo does not prescribe one (start in
monitoring mode, tighten later):

```
Host: _dmarc
Type: TXT
Value: v=DMARC1; p=none; rua=mailto:infinitycraftspacejsag@gmail.com
```

After a few weeks of clean reports, move `p=none` → `p=quarantine` →
`p=reject`.

### 2. Add the records where DNS is hosted

Find the DNS host first — records must be added there, not necessarily
at the registrar:

- Vercel project → Settings → Domains shows whether the domain uses
  Vercel nameservers (`ns1.vercel-dns.com` / `ns2.vercel-dns.com`). If
  yes, add records in Vercel → Domains → `infinitycraftspace.com` → DNS
  Records.
- If nameservers point elsewhere (Cloudflare, registrar default, …),
  add the records in that provider's DNS panel instead. Vercel's domain
  page names the nameservers it sees, which identifies the host.

Enter each record exactly as Brevo shows it: type, host/name (usually
just the part before `.infinitycraftspace.com`, e.g. `brevo1._domainkey`
— some panels want the full name; if the panel appends the domain
automatically, do not repeat it), and value. Leave TTL at the default.
Do not touch the existing A/CNAME records that point the website at
Vercel, and do not add MX records unless setting up a real mailbox.

DNS propagation is usually minutes, occasionally a few hours.

### 3. Verify in Brevo

Brevo → Senders & IP → Domains → **Verify / Authenticate** next to
`infinitycraftspace.com`. All records should turn green. If one stays
red, re-check host naming (duplicated domain suffix is the classic
mistake) and wait for propagation before changing values.

Also confirm the Brevo account itself is activated for transactional
sending (no "account under review" banner) — new accounts sometimes
need that cleared before sending to arbitrary recipients.

### 4. Point the app at the domain sender (Render)

Render → backend service → Environment:

```
BREVO_SENDER_EMAIL=support@infinitycraftspace.com
BREVO_SENDER_NAME=Infinity Craft Space
SHOP_EMAIL=infinitycraftspacejsag@gmail.com
```

(`BREVO_API_KEY` stays as is.) Save — Render redeploys automatically.

### 5. Verify end to end

1. Open `https://infinity-craft-space-backend.onrender.com/health` —
   expect `email.provider: "brevo"`,
   `email.sender: "support@infinitycraftspace.com"`,
   `email.warning: null`.
2. On the live site, run forgot-password for an account whose email is
   **not** verified in Brevo. The 6-digit code should arrive (check spam
   once). This is the exact case that failed before.
3. Brevo → Transactional → Logs should show the send as delivered.
4. Optional but recommended: send a test to a mail-tester.com address
   via forgot-password/an order and confirm DKIM/SPF/DMARC all pass.

If mail still does not arrive: Render → Logs → search
`[Email] SEND FAILED` — the line names the provider error and the fix.

## Codebase notes

- Sender identity: `senderIdentity()` in `utils/emailService.js` —
  `BREVO_SENDER_EMAIL`/`BREVO_SENDER_NAME`, falling back to `SHOP_EMAIL`.
  No template hardcodes a sender; the Gmail address in the frontend is
  customer-facing contact copy, not the sending identity.
- Default `Reply-To` is `SHOP_EMAIL` unless a template overrides it
  (shop order notifications reply to the customer).
- SMTP (`EMAIL_USER`/`EMAIL_PASSWORD`) is only a fallback; Render blocks
  outbound SMTP on the free tier, so Brevo HTTPS is the production path.
