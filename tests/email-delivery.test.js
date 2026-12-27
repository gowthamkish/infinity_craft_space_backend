const { test } = require("node:test");
const assert = require("node:assert/strict");

// Email delivery diagnostics: config status, placeholder handling, and
// loud failure logging (the password-reset UI is generic by design, so
// logs/health are the only place a broken mailer can be diagnosed).
const emailService = require("../utils/emailService");

const KEYS = [
  "BREVO_API_KEY", "BREVO_SENDER_EMAIL", "BREVO_SENDER_NAME",
  "EMAIL_USER", "EMAIL_PASSWORD", "EMAIL_FROM", "SHOP_EMAIL",
];
const withEnv = async (env, fn) => {
  const saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
  for (const k of KEYS) delete process.env[k];
  Object.assign(process.env, env);
  try { return await fn(); } finally {
    for (const k of KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  }
};
const captureConsole = async (fn) => {
  const lines = [];
  const orig = { error: console.error, warn: console.warn, log: console.log };
  console.error = (...a) => lines.push(a.join(" "));
  console.warn = (...a) => lines.push(a.join(" "));
  console.log = (...a) => lines.push(a.join(" "));
  try { const r = await fn(); return { r, lines }; }
  finally { Object.assign(console, orig); }
};

test("config status: nothing set -> none, send fails loudly", async () => {
  await withEnv({}, async () => {
    const s = emailService.getEmailConfigStatus();
    assert.equal(s.configured, false);
    assert.equal(s.provider, "none");
    const { r, lines } = await captureConsole(() =>
      emailService.sendEmail("a@example.com", { subject: "Reset", html: "<p>x</p>" }));
    assert.equal(r, false);
    assert.match(lines.join("\n"), /SEND FAILED \(not configured\)/);
    assert.match(emailService.getLastEmailError(), /BREVO_API_KEY/);
  });
});

test("config status: placeholder BREVO_API_KEY counts as unconfigured", async () => {
  await withEnv({ BREVO_API_KEY: "change-me" }, async () => {
    assert.equal(emailService.getEmailConfigStatus().provider, "none");
  });
});

test("config status: brevo key -> brevo + sender, no secret leaked", async () => {
  await withEnv(
    { BREVO_API_KEY: "xkeysib-test", BREVO_SENDER_EMAIL: "shop@example.com" },
    async () => {
      const s = emailService.getEmailConfigStatus();
      assert.equal(s.provider, "brevo");
      assert.equal(s.sender, "shop@example.com");
      assert.equal(s.smtpFallback, false);
      assert.ok(!JSON.stringify(s).includes("xkeysib"));
    },
  );
});

test("config status: smtp only -> smtp; brevo+smtp -> fallback flagged", async () => {
  await withEnv({ EMAIL_USER: "u@example.com", EMAIL_PASSWORD: "app-pw" }, async () => {
    const s = emailService.getEmailConfigStatus();
    assert.equal(s.provider, "smtp");
    assert.equal(s.sender, "u@example.com");
  });
  await withEnv(
    { BREVO_API_KEY: "xkeysib-test", EMAIL_USER: "u@example.com", EMAIL_PASSWORD: "app-pw" },
    async () => assert.equal(emailService.getEmailConfigStatus().smtpFallback, true),
  );
});

test("brevo 400 sender rejection: false, log carries provider error + fix hint", async () => {
  const origFetch = global.fetch;
  global.fetch = async () => ({
    ok: false, status: 400,
    text: async () => JSON.stringify({ code: "invalid_parameter", message: "sender not valid" }),
  });
  try {
    await withEnv(
      { BREVO_API_KEY: "xkeysib-test", BREVO_SENDER_EMAIL: "unverified@gmail.com" },
      async () => {
        const { r, lines } = await captureConsole(() =>
          emailService.sendPasswordResetOtp("user@example.com", "123456", "User"));
        assert.equal(r, false);
        const log = lines.join("\n");
        assert.match(log, /SEND FAILED via brevo/);
        assert.match(log, /Brevo 400/);
        assert.match(log, /not verified in Brevo/);
        // The OTP itself must never appear in logs.
        assert.ok(!log.includes("123456"));
      },
    );
  } finally { global.fetch = origFetch; }
});

test("brevo success: true, key sent as api-key header, sender from env", async () => {
  const origFetch = global.fetch;
  let seen = null;
  global.fetch = async (url, opts) => {
    seen = { url, headers: opts.headers, body: JSON.parse(opts.body) };
    return { ok: true, status: 201, text: async () => "{}" };
  };
  try {
    await withEnv(
      { BREVO_API_KEY: "xkeysib-test", BREVO_SENDER_EMAIL: "shop@example.com" },
      async () => {
        const ok = await emailService.sendPasswordResetOtp("user@example.com", "654321", "User");
        assert.equal(ok, true);
        assert.equal(seen.headers["api-key"], "xkeysib-test");
        assert.equal(seen.body.sender.email, "shop@example.com");
        assert.deepEqual(seen.body.to, [{ email: "user@example.com" }]);
        assert.match(seen.body.subject, /reset code/i);
      },
    );
  } finally { global.fetch = origFetch; }
});

test("free-mailbox sender (gmail) carries domain-auth warning; own domain does not", async () => {
  await withEnv(
    { BREVO_API_KEY: "xkeysib-test", BREVO_SENDER_EMAIL: "shop@gmail.com" },
    async () => assert.match(emailService.getEmailConfigStatus().warning, /free mailbox/),
  );
  await withEnv(
    { BREVO_API_KEY: "xkeysib-test", BREVO_SENDER_EMAIL: "support@infinitycraftspace.com" },
    async () => assert.equal(emailService.getEmailConfigStatus().warning, null),
  );
  // No BREVO_SENDER_EMAIL -> falls back to shop Gmail -> must warn.
  await withEnv({ BREVO_API_KEY: "xkeysib-test" }, async () =>
    assert.match(emailService.getEmailConfigStatus().warning, /docs\/email-setup\.md/));
});

test("brevo send defaults replyTo to shop inbox; template replyTo wins", async () => {
  const origFetch = global.fetch;
  const bodies = [];
  global.fetch = async (url, opts) => {
    bodies.push(JSON.parse(opts.body));
    return { ok: true, status: 201, text: async () => "{}" };
  };
  try {
    await withEnv(
      { BREVO_API_KEY: "xkeysib-test", BREVO_SENDER_EMAIL: "support@infinitycraftspace.com", SHOP_EMAIL: "inbox@example.com" },
      async () => {
        await emailService.sendEmail("user@example.com", { subject: "Hi", html: "<p>x</p>" });
        await emailService.sendEmail("shop@example.com", { subject: "Order", html: "<p>x</p>", replyTo: "customer@example.com" });
      },
    );
    assert.deepEqual(bodies[0].replyTo, { email: "inbox@example.com" });
    assert.deepEqual(bodies[1].replyTo, { email: "customer@example.com" });
  } finally { global.fetch = origFetch; }
});
