const nodemailer = require('nodemailer');

function escapeHtml(value) {
  return String(value || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function getTransporter() {
  const user = process.env.SMTP_USER;
  const pass = process.env.SMTP_PASS;
  if (!user || !pass) return null;

  const host = process.env.SMTP_HOST || 'smtp.gmail.com';
  const port = Number(process.env.SMTP_PORT) || 587;
  const secure = process.env.SMTP_SECURE === 'true' || port === 465;

  return nodemailer.createTransport({
    host,
    port,
    secure,
    auth: { user, pass },
  });
}

/**
 * Send Store Admin onboarding credentials and APK installation link via email after payment/activation.
 */
async function sendStoreActivationEmail({
  toEmail,
  ownerName,
  businessName,
  password,
  planName,
  endDate,
  amountPaid,
  paymentRef,
  appDownloadUrl,
  adminWebUrl,
}) {
  const transporter = getTransporter();
  if (!transporter) {
    return {
      sent: false,
      reason: 'SMTP_USER / SMTP_PASS not configured on server',
    };
  }

  const from = process.env.SMTP_FROM || `"Billing App • DigiCoders" <${process.env.SMTP_USER}>`;
  const validTill = endDate
    ? new Date(endDate).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' })
    : 'Active';

  const safeBusiness = escapeHtml(businessName);
  const safeOwner = escapeHtml(ownerName || 'Store Owner');
  const safeEmail = escapeHtml(toEmail);
  const safePassword = escapeHtml(password);
  const safePlan = escapeHtml(planName);
  const safeApk = escapeHtml(appDownloadUrl);
  const safeWeb = escapeHtml(adminWebUrl);

  const apkBlock = appDownloadUrl
    ? `<p style="margin:0 0 12px;"><a href="${safeApk}" style="display:inline-block;padding:12px 22px;background:#0284c7;color:#ffffff;text-decoration:none;border-radius:10px;font-weight:700;font-size:14px;">Download &amp; Install Android App (APK)</a></p>
       <p style="margin:0 0 16px;font-size:12px;color:#475569;word-break:break-all;">Direct App Link: <a href="${safeApk}" style="color:#0284c7;">${safeApk}</a></p>`
    : `<p style="margin:0 0 16px;font-size:13px;color:#64748b;">Android App APK link will be shared separately by support once published.</p>`;

  const webBlock = adminWebUrl
    ? `<p style="margin:0 0 8px;font-size:13px;color:#334155;"><strong>Web Admin Login:</strong> <a href="${safeWeb}" style="color:#0284c7;">${safeWeb}</a></p>`
    : '';

  const html = `
  <div style="font-family:Arial,Helvetica,sans-serif;max-width:600px;margin:0 auto;background:#f8fafc;padding:24px;border-radius:16px;color:#0f172a;">
    <div style="background:linear-gradient(135deg,#071b49,#1245a3);padding:24px;border-radius:14px;color:#ffffff;margin-bottom:20px;">
      <h1 style="margin:0;font-size:22px;font-weight:800;">Billing <span style="color:#fb923c;">App</span></h1>
      <p style="margin:6px 0 0;font-size:13px;color:#cbd5e1;">Smart Billing • Better Business</p>
    </div>

    <div style="background:#ffffff;padding:24px;border-radius:14px;border:1px solid #e2e8f0;">
      <h2 style="margin:0 0 8px;font-size:18px;color:#0f172a;">Welcome, ${safeOwner}! Your Store is Active</h2>
      <p style="margin:0 0 18px;font-size:14px;color:#475569;line-height:1.5;">
        Thank you for purchasing <strong>${safePlan}</strong> for <strong>${safeBusiness}</strong>.
        ${amountPaid > 0 ? `Payment of <strong>₹${Number(amountPaid).toLocaleString('en-IN')}</strong> is confirmed${paymentRef ? ` (Ref: ${escapeHtml(paymentRef)})` : ''}.` : 'Your trial subscription is now active.'}
        Your plan is valid until <strong>${escapeHtml(validTill)}</strong>.
      </p>

      <div style="background:#f1f5f9;border:1px solid #cbd5e1;border-radius:12px;padding:16px;margin-bottom:20px;">
        <p style="margin:0 0 10px;font-size:12px;font-weight:800;text-transform:uppercase;color:#334155;letter-spacing:0.5px;">Your Store Admin Login Credentials</p>
        <p style="margin:0 0 6px;font-size:14px;"><strong>Login Email:</strong> ${safeEmail}</p>
        <p style="margin:0;font-size:14px;"><strong>Password:</strong> ${safePassword}</p>
      </div>

      ${apkBlock}
      ${webBlock}
    </div>

    <p style="text-align:center;margin:18px 0 0;font-size:12px;color:#64748b;">
      Powered by <strong>DigiCoders</strong>
    </p>
  </div>`;

  const text = [
    `Welcome ${ownerName || 'Store Owner'}!`,
    `Your store "${businessName}" is now active on ${planName} (Valid until ${validTill}).`,
    '',
    'Store Admin Login Credentials:',
    `Email: ${toEmail}`,
    `Password: ${password}`,
    '',
    appDownloadUrl ? `Download & Install Android App (APK): ${appDownloadUrl}` : '',
    adminWebUrl ? `Store Admin Web Login: ${adminWebUrl}` : '',
    '',
    'Powered by DigiCoders',
  ]
    .filter(Boolean)
    .join('\n');

  try {
    const info = await transporter.sendMail({
      from,
      to: toEmail,
      subject: `Your Billing App Login & Installation Link — ${businessName}`,
      text,
      html,
    });
    return { sent: true, messageId: info.messageId };
  } catch (error) {
    console.error('sendStoreActivationEmail error:', error);
    return { sent: false, reason: error.message || 'Failed to send email' };
  }
}

module.exports = { sendStoreActivationEmail };
