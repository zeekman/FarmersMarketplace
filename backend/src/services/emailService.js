const { sendWithRetry } = require("../utils/mailer");

function smtpConfigured() {
  return Boolean(process.env.SMTP_HOST && process.env.SMTP_USER && process.env.SMTP_PASS);
}

async function sendVerificationEmail(email, token) {
  if (!smtpConfigured()) return;
  return sendWithRetry(
    {
      from: process.env.SMTP_FROM || process.env.SMTP_USER,
      to: email,
      subject: "Verify your Farmers Marketplace email",
      text: `Verify your email with this token: ${token}`,
    },
    "email_verification"
  );
}

async function sendPasswordResetEmail(email, token) {
  if (!smtpConfigured()) return;
  return sendWithRetry(
    {
      from: process.env.SMTP_FROM || process.env.SMTP_USER,
      to: email,
      subject: "Reset your Farmers Marketplace password",
      text: `Use this password reset token: ${token}`,
    },
    "password_reset"
  );
}

async function sendAllSessionsRevokedEmail(email) {
  if (!smtpConfigured()) return;
  return sendWithRetry(
    {
      from: process.env.SMTP_FROM || process.env.SMTP_USER,
      to: email,
      subject: "We signed you out of all devices",
      text: "We signed you out of all devices because a refresh token was reused. If this wasn't you, please reset your password immediately.",
    },
    "all_sessions_revoked"
  );
}

async function sendTwoFactorDisabledEmail(email) {
  if (!smtpConfigured()) return;
  return sendWithRetry(
    {
      from: process.env.SMTP_FROM || process.env.SMTP_USER,
      to: email,
      subject: "2FA was disabled on your account",
      text:
        "Two-factor authentication was disabled on your Farmers Marketplace account and your other sessions were signed out.\n\n" +
        "If this wasn't you, change your password and turn two-factor authentication back on immediately.",
    },
    "two_factor_disabled"
  );
}

module.exports = {
  sendVerificationEmail,
  sendPasswordResetEmail,
  sendAllSessionsRevokedEmail,
  sendTwoFactorDisabledEmail,
};
