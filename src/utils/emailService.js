const GlobalSetting = require('../models/GlobalSetting');
const User = require('../models/User');
const { formatISTDate, formatISTDateTime, IST_TIMEZONE } = require('./istTime');

const DIGICODERS_EMAIL_API =
  process.env.DIGICODERS_EMAIL_API_URL || 'https://thedigicoders.com/Apis/V1/send_html_email';
const DEFAULT_FROM_NAME = process.env.EMAIL_FROM_NAME || 'Billing App • DigiCoders';
const BRAND_APP_NAME = process.env.APP_BRAND_NAME || 'Billing App';
const DEFAULT_ADMIN_WEB_URL = (process.env.ADMIN_WEB_URL || 'https://adminbill.digicoders.in').replace(/\/$/, '');

function escapeHtml(value) {
  return String(value || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function formatDateIN(dateValue) {
  return formatISTDate(dateValue);
}

function formatINR(amount) {
  return `₹${Number(amount || 0).toLocaleString('en-IN')}`;
}

function isValidEmail(email) {
  return Boolean(email && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(email).trim()));
}

/**
 * Send HTML email via centralized DigiCoders HTML Email API.
 * Supports optional Base64 PDF attachment (`attachmentBase64`, `attachmentName`).
 */
async function sendHtmlEmail({
  to,
  subject,
  htmlContent,
  fromName = DEFAULT_FROM_NAME,
  attachmentBase64 = '',
  attachmentName = '',
}) {
  const cleanTo = String(to || '').trim();
  if (!isValidEmail(cleanTo)) {
    return { sent: false, reason: 'Invalid or missing recipient email address' };
  }
  if (!subject || !htmlContent) {
    return { sent: false, reason: 'Missing subject or htmlContent' };
  }

  const payload = {
    to: cleanTo,
    subject: String(subject).trim(),
    from_name: fromName,
    html_content: htmlContent,
  };
  if (attachmentBase64 && attachmentName) {
    payload.attachment_base64 = attachmentBase64;
    payload.attachment_name = attachmentName;
  }

  try {
    const response = await fetch(DIGICODERS_EMAIL_API, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(15000),
    });

    const data = await response.json().catch(() => ({}));
    if (response.ok && data?.res === 'success') {
      return { sent: true, message: data.msg || 'Email sent successfully.' };
    }

    const reason = data?.msg || `Email API HTTP ${response.status}`;
    console.warn(`[EmailService] Failed sending to ${cleanTo}:`, reason);
    return { sent: false, reason };
  } catch (error) {
    console.warn(`[EmailService] Error sending to ${cleanTo}:`, error.message || error);
    return { sent: false, reason: error.message || 'Failed to reach DigiCoders Email API' };
  }
}

async function resolveAppLinks() {
  const settings = await GlobalSetting.findOne().select('appDownloadUrl adminWebUrl').lean();
  const adminWebUrl = (settings?.adminWebUrl || DEFAULT_ADMIN_WEB_URL).trim().replace(/\/$/, '');
  return {
    appDownloadUrl: (settings?.appDownloadUrl || process.env.APP_DOWNLOAD_URL || '').trim(),
    adminWebUrl,
    manageUrl: `${adminWebUrl}/subscription`,
    cancelUrl: `${adminWebUrl}/subscription#autopay`,
  };
}

async function getSuperAdminRecipients() {
  const admins = await User.find({
    role: 'SUPER_ADMIN',
    status: 'ACTIVE',
    isDeleted: { $ne: true },
  })
    .select('email name')
    .lean();
  return admins.filter((a) => isValidEmail(a.email));
}

async function notifyAllSuperAdmins({ subject, htmlContent }) {
  try {
    const admins = await getSuperAdminRecipients();
    if (admins.length === 0) return [];
    return await Promise.all(
      admins.map((admin) =>
        sendHtmlEmail({
          to: admin.email,
          subject,
          htmlContent,
        })
      )
    );
  } catch (error) {
    console.warn('[EmailService] notifyAllSuperAdmins error:', error.message);
    return [];
  }
}

function buildInfoBox(rows) {
  const items = rows
    .filter((r) => r && r.value !== undefined && r.value !== null && r.value !== '')
    .map(
      (r) =>
        `<p style="margin:0 0 6px;font-size:14px;color:#0f172a;"><strong>${escapeHtml(r.label)}:</strong> ${escapeHtml(r.value)}</p>`
    )
    .join('');

  return `<div style="background:#f1f5f9;border:1px solid #cbd5e1;border-radius:10px;padding:16px;margin:16px 0;">${items}</div>`;
}

/**
 * 1. Store Admin Onboarding / Purchase Welcome Email (Credentials + APK Install Link + Web Link)
 */
async function sendStoreActivationEmail({
  toEmail,
  ownerName,
  businessName,
  password,
  planName,
  startDate = new Date(),
  endDate,
  amountPaid,
  paymentRef,
  paymentModeLabel = 'One-Time Payment',
  billingCycle = '',
  invoiceNumber = '',
  attachmentBase64 = '',
  attachmentName = '',
  appDownloadUrl,
  adminWebUrl,
}) {
  const resolved = await resolveAppLinks();
  const links = {
    appDownloadUrl: appDownloadUrl !== undefined ? appDownloadUrl : resolved.appDownloadUrl,
    adminWebUrl: adminWebUrl !== undefined ? adminWebUrl : resolved.adminWebUrl,
    manageUrl: resolved.manageUrl,
  };

  const validTill = formatDateIN(endDate);
  const startStr = formatDateIN(startDate);
  const safeBusiness = escapeHtml(businessName);
  const safeOwner = escapeHtml(ownerName || 'Store Owner');
  const safePlan = escapeHtml(planName);

  const apkHtml = links.appDownloadUrl
    ? `<p style="margin:16px 0 8px;"><a href="${escapeHtml(links.appDownloadUrl)}" style="display:inline-block;padding:12px 22px;background:#0284c7;color:#ffffff;text-decoration:none;border-radius:8px;font-weight:700;font-size:14px;">Download &amp; Install Android App (APK)</a></p>
       <p style="margin:0 0 12px;font-size:12px;color:#475569;word-break:break-all;">Direct App Link: <a href="${escapeHtml(links.appDownloadUrl)}" style="color:#0284c7;">${escapeHtml(links.appDownloadUrl)}</a></p>`
    : '';

  const webHtml = links.adminWebUrl
    ? `<p style="margin:0 0 8px;font-size:13px;color:#334155;"><strong>Web Admin Portal:</strong> <a href="${escapeHtml(links.adminWebUrl)}" style="color:#0284c7;">${escapeHtml(links.adminWebUrl)}</a> &nbsp;|&nbsp; <a href="${escapeHtml(links.manageUrl)}" style="color:#0284c7;">Manage / Cancel Subscription</a></p>`
    : '';

  const credsRows = [
    { label: 'Product & Store', value: `${BRAND_APP_NAME} — ${businessName}` },
    { label: 'Login Email', value: toEmail },
    ...(password ? [{ label: 'Password', value: password }] : []),
    { label: 'Plan & Billing Cycle', value: `${planName}${billingCycle ? ` (${billingCycle})` : ''}` },
    { label: 'Payment Mode', value: paymentModeLabel },
    { label: 'Start Date', value: startStr },
    { label: 'Next Billing / Valid Until', value: validTill },
    ...(invoiceNumber ? [{ label: 'GST Invoice #', value: invoiceNumber }] : []),
    ...(paymentRef ? [{ label: 'Transaction Ref', value: paymentRef }] : []),
  ];

  const htmlContent = `
    <p style="margin:0 0 12px;font-size:15px;">Hello <strong>${safeOwner}</strong>,</p>
    <p style="margin:0 0 12px;font-size:14px;line-height:1.6;">
      Congratulations! Aapka <strong>${safeBusiness}</strong> store <strong>${BRAND_APP_NAME}</strong> par active ho gaya hai (${safePlan}).
      ${Number(amountPaid) > 0 ? `<strong>${formatINR(amountPaid)}</strong> ka payment confirm ho chuka hai${invoiceNumber ? ` aur aapka GST Invoice (<strong>${escapeHtml(invoiceNumber)}</strong>) PDF attach kar diya gaya hai` : ''}.` : 'Aapka plan/trial activate ho chuka hai.'}
    </p>
    ${buildInfoBox(credsRows)}
    ${apkHtml}
    ${webHtml}
    <p style="margin:14px 0 0;font-size:12px;color:#64748b;">Security tip: Login karne ke baad aap Profile section se apna password kabhi bhi update kar sakte hain.</p>
  `;

  return sendHtmlEmail({
    to: toEmail,
    subject: `${BRAND_APP_NAME} Activated: Credentials & Plan Details — ${businessName}`,
    htmlContent,
    attachmentBase64,
    attachmentName,
  });
}

/**
 * 2. Notify Super Admin when a new Store registers or purchases a plan
 */
async function notifySuperAdminNewStore({
  businessName,
  ownerName,
  email,
  phone,
  planName,
  amountPaid,
  paymentMethod,
  paymentRef,
  source = 'Website Self-Purchase',
}) {
  const htmlContent = `
    <p style="margin:0 0 12px;font-size:14px;">Naya store onboard aur activate hua hai (<strong>${escapeHtml(source)}</strong>):</p>
    ${buildInfoBox([
      { label: 'Business / Store', value: businessName },
      { label: 'Owner Name', value: ownerName },
      { label: 'Admin Email', value: email },
      { label: 'Mobile', value: phone || 'N/A' },
      { label: 'Plan', value: planName },
      { label: 'Amount Paid', value: Number(amountPaid) > 0 ? formatINR(amountPaid) : 'FREE' },
      { label: 'Payment Method', value: paymentMethod || 'N/A' },
      ...(paymentRef ? [{ label: 'Reference', value: paymentRef }] : []),
    ])}
  `;

  return notifyAllSuperAdmins({
    subject: `New Store Onboarded: ${businessName} (${planName})`,
    htmlContent,
  });
}

/**
 * 3. Subscription Renewal / Upgrade / Extension / Booster Pack Email (Store Admin + Super Admin)
 */
async function sendSubscriptionEventEmail({
  toEmail,
  ownerName,
  businessName,
  eventTitle,
  summaryText,
  planName,
  billingCycle = '',
  amountPaid,
  startDate = null,
  endDate,
  paymentMethod,
  paymentRef,
  invoiceNumber = '',
  attachmentBase64 = '',
  attachmentName = '',
  notifySuperAdmin = true,
}) {
  const links = await resolveAppLinks();
  const validTill = endDate ? formatDateIN(endDate) : null;
  const startStr = startDate ? formatDateIN(startDate) : null;
  const rows = [
    { label: 'Product & Store', value: `${BRAND_APP_NAME} — ${businessName}` },
    { label: 'Plan / Pack', value: `${planName}${billingCycle ? ` (${billingCycle})` : ''}` },
    { label: 'Amount', value: Number(amountPaid) > 0 ? formatINR(amountPaid) : 'FREE / Included' },
    ...(startStr ? [{ label: 'Start Date', value: startStr }] : []),
    ...(validTill ? [{ label: 'Next Billing / Valid Until', value: validTill }] : []),
    ...(paymentMethod ? [{ label: 'Payment Mode', value: paymentMethod }] : []),
    ...(invoiceNumber ? [{ label: 'GST Invoice #', value: invoiceNumber }] : []),
    ...(paymentRef ? [{ label: 'Transaction Ref', value: paymentRef }] : []),
  ];

  const htmlContent = `
    <p style="margin:0 0 12px;font-size:15px;">Hello <strong>${escapeHtml(ownerName || businessName)}</strong>,</p>
    <p style="margin:0 0 12px;font-size:14px;line-height:1.6;">${escapeHtml(summaryText)}</p>
    ${buildInfoBox(rows)}
    <p style="margin:14px 0 0;font-size:13px;">
      <a href="${escapeHtml(links.manageUrl)}" style="display:inline-block;padding:10px 18px;background:#0f172a;color:#ffffff;text-decoration:none;border-radius:8px;font-weight:700;">Manage Subscription</a>
      &nbsp;&nbsp;
      <a href="${escapeHtml(links.cancelUrl)}" style="color:#dc2626;font-weight:600;text-decoration:none;">Cancel AutoPay</a>
    </p>
  `;

  const tasks = [
    sendHtmlEmail({
      to: toEmail,
      subject: `${eventTitle} — ${businessName}`,
      htmlContent,
      attachmentBase64,
      attachmentName,
    }),
  ];

  if (notifySuperAdmin) {
    tasks.push(
      notifyAllSuperAdmins({
        subject: `[Store Billing] ${eventTitle}: ${businessName}`,
        htmlContent: `
          <p style="margin:0 0 12px;font-size:14px;">Store subscription update notification:</p>
          ${buildInfoBox([...rows, { label: 'Admin Email', value: toEmail }])}
        `,
      })
    );
  }

  const [storeResult] = await Promise.all(tasks);
  return storeResult;
}

/**
 * 4. AutoPay Lifecycle Email (Mandate Enabled / Cancelled / Failed Debit)
 */
async function sendAutoPayStatusEmail({
  toEmail,
  ownerName,
  businessName,
  status, // 'ACTIVE' | 'CANCELLED' | 'PAYMENT_FAILED'
  mandateId,
  method,
  reason,
}) {
  let subject = `UPI AutoPay Update — ${businessName}`;
  let bodyIntro = '';

  if (status === 'ACTIVE') {
    subject = `UPI AutoPay Activated — ${businessName}`;
    bodyIntro =
      'Aapka UPI AutoPay mandate successfully authorize ho gaya hai. Plan expire hone par automatic renewal attempt hoga. Aap Subscription Plans page ya apne UPI app se ise kabhi bhi cancel kar sakte hain.';
  } else if (status === 'CANCELLED') {
    subject = `UPI AutoPay Cancelled — ${businessName}`;
    bodyIntro =
      'Aapka UPI AutoPay mandate cancel kar diya gaya hai. Ab plan expiry par koi automatic paisa nahi katega — billing continue rakhne ke liye manual renewal karein.';
  } else if (status === 'PAYMENT_FAILED') {
    subject = `Action Required: AutoPay Debit Failed — ${businessName}`;
    bodyIntro =
      'Aapke UPI AutoPay renewal debit fail ho gaya hai, isliye plan renew nahi hua hai. Kripya Billing App ke Subscription Plans page me jaakar manual payment se plan renew karein.';
  }

  const htmlContent = `
    <p style="margin:0 0 12px;font-size:15px;">Hello <strong>${escapeHtml(ownerName || businessName)}</strong>,</p>
    <p style="margin:0 0 12px;font-size:14px;line-height:1.6;">${escapeHtml(bodyIntro)}</p>
    ${buildInfoBox([
      { label: 'Store Name', value: businessName },
      { label: 'AutoPay Status', value: status },
      ...(method ? [{ label: 'Payment App / Method', value: method }] : []),
      ...(mandateId ? [{ label: 'Mandate Ref ID', value: mandateId }] : []),
      ...(reason ? [{ label: 'Note', value: reason }] : []),
    ])}
  `;

  return sendHtmlEmail({ to: toEmail, subject, htmlContent });
}

/**
 * 5. AutoPay 24-Hour Pre-Debit Reminder Email (Separate from bank/Razorpay PDN)
 */
async function sendAutoPayPreDebitReminderEmail({
  toEmail,
  ownerName,
  businessName,
  planName,
  amount,
  debitDate,
  method,
  mandateId,
}) {
  const links = await resolveAppLinks();
  const debitDateStr = formatISTDateTime(debitDate);
  const amountStr = formatINR(amount);

  const htmlContent = `
    <p style="margin:0 0 12px;font-size:15px;">Hello <strong>${escapeHtml(ownerName || businessName)}</strong>,</p>
    <p style="margin:0 0 12px;font-size:14px;line-height:1.6;">
      Kal aapke <strong>${escapeHtml(BRAND_APP_NAME)}</strong> (${escapeHtml(businessName)}) ke <strong>${escapeHtml(planName)}</strong> plan ke liye UPI Autopay se <strong>${escapeHtml(amountStr)}</strong> deduct hone wale hain.
    </p>
    <p style="margin:0 0 12px;font-size:14px;line-height:1.6;color:#9a3412;background:#fff7ed;border:1px solid #fed7aa;padding:12px 14px;border-radius:8px;">
      <strong>Balance Check:</strong> Kripya ensure karein ki aapke bank account me kam se kam <strong>${escapeHtml(amountStr)}</strong> available rahe. Plan change ya cancel karne ke liye niche dashboard links use karein.
    </p>
    ${buildInfoBox([
      { label: 'Billing App & Store', value: `${BRAND_APP_NAME} — ${businessName}` },
      { label: 'Current Plan', value: planName },
      { label: 'Renewal Amount', value: amountStr },
      { label: 'Expected Deduction Date (IST)', value: debitDateStr },
      { label: 'Payment Mode', value: method || 'UPI AutoPay' },
      ...(mandateId ? [{ label: 'Mandate Ref', value: mandateId }] : []),
    ])}
    <p style="margin:14px 0 0;font-size:13px;">
      <a href="${escapeHtml(links.manageUrl)}" style="display:inline-block;padding:10px 18px;background:#0284c7;color:#ffffff;text-decoration:none;border-radius:8px;font-weight:700;">Manage Subscription</a>
      &nbsp;&nbsp;
      <a href="${escapeHtml(links.cancelUrl)}" style="color:#dc2626;font-weight:600;text-decoration:none;">Cancel Subscription</a>
    </p>
  `;

  return sendHtmlEmail({
    to: toEmail,
    subject: `24-Hr AutoPay Reminder: ${amountStr} Renewal Tomorrow — ${businessName}`,
    htmlContent,
  });
}

/**
 * 5B. One-Time Payment Stage Reminder & Grace Emails (IST)
 * Stages: T_MINUS_7 | T_MINUS_3 | T_MINUS_1 | EXPIRY_DAY | GRACE_ACTIVE | GRACE_END
 */
async function sendOneTimeRenewalReminderEmail({
  toEmail,
  ownerName,
  businessName,
  planName,
  amount,
  endDate,
  graceEndDate,
  stage,
}) {
  const links = await resolveAppLinks();
  const endStr = formatISTDate(endDate);
  const graceStr = graceEndDate ? formatISTDate(graceEndDate) : null;
  const amountStr = formatINR(amount);

  let subject = `Subscription Update — ${businessName}`;
  let bannerColor = '#fffbeb';
  let bannerBorder = '#fde68a';
  let textColor = '#92400e';
  let bodyText = '';

  switch (stage) {
    case 'T_MINUS_7':
      subject = `Renewal Reminder (7 Days Left): ${planName} — ${businessName}`;
      bodyText = `Aapka ${BRAND_APP_NAME} plan "${planName}" 7 din me (${endStr} ko) expire hone wala hai. Samay par renew karein taaki bache hue din naye plan me stack ho jayein.`;
      break;
    case 'T_MINUS_3':
      subject = `3 Days Left + Enable UPI AutoPay Suggestion — ${businessName}`;
      bodyText = `Sirf 3 din bache hain! Aapka "${planName}" plan ${endStr} ko expire hoga. Har mahine manual payment ki tension khatam karne ke liye renew ke baad UPI AutoPay zaroor enable karein.`;
      break;
    case 'T_MINUS_1':
      subject = `Urgent: 1 Day Left Before Expiry (${endStr}) — ${businessName}`;
      bannerColor = '#fef2f2';
      bannerBorder = '#fecaca';
      textColor = '#991b1b';
      bodyText = `Kal aapka ${BRAND_APP_NAME} plan (${planName}) expire hone wala hai (${endStr}). Billing pause aur read-only restriction se bachne ke liye aaj hi renew karein.`;
      break;
    case 'EXPIRY_DAY':
      subject = `Plan Expired Today — Grace Period Started — ${businessName}`;
      bannerColor = '#fef2f2';
      bannerBorder = '#fecaca';
      textColor = '#991b1b';
      bodyText = `Aapka "${planName}" plan aaj (${endStr}) expire ho gaya hai aur aapka Grace Period (${graceStr || 'limited'} tak) shuru ho gaya hai. Grace period me purana data view/export ho sakega, par naye bills blocked rahenge.`;
      break;
    case 'GRACE_ACTIVE':
      subject = `Grace Period Notice: Read-Only Mode Active — ${businessName}`;
      bannerColor = '#fff7ed';
      bannerBorder = '#fed7aa';
      textColor = '#9a3412';
      bodyText = `Aapka store abhi Grace Period (Read-Only Mode) me hai. Aap purane bills dekh aur export kar sakte hain, lekin naye bills banane ke liye ${graceStr || 'jald'} se pehle renew karein.`;
      break;
    case 'GRACE_END':
    default:
      subject = `Grace Period Ended: Renew Now to Restore Access — ${businessName}`;
      bannerColor = '#fef2f2';
      bannerBorder = '#fecaca';
      textColor = '#991b1b';
      bodyText = `Aapka Grace Period khatam ho gaya hai aur billing pause ho chuki hai. Aapka saara data safe (minimum 90 days retention) hai — wapas POS shuru karne ke liye turant Renew Now ya Enable UPI Autopay karein.`;
      break;
  }

  const htmlContent = `
    <p style="margin:0 0 12px;font-size:15px;">Hello <strong>${escapeHtml(ownerName || businessName)}</strong>,</p>
    <p style="margin:0 0 12px;font-size:14px;line-height:1.6;color:${textColor};background:${bannerColor};border:1px solid ${bannerBorder};padding:12px 14px;border-radius:8px;">
      ${escapeHtml(bodyText)}
    </p>
    ${buildInfoBox([
      { label: 'Billing App & Store', value: `${BRAND_APP_NAME} — ${businessName}` },
      { label: 'Plan Name', value: planName },
      ...(Number(amount) > 0 ? [{ label: 'Renewal Amount', value: amountStr }] : []),
      { label: 'Cycle End Date (IST)', value: endStr },
      ...(graceStr ? [{ label: 'Grace Period End Date', value: graceStr }] : []),
    ])}
    <p style="margin:14px 0 0;font-size:13px;">
      <a href="${escapeHtml(links.manageUrl)}" style="display:inline-block;padding:10px 18px;background:#059669;color:#ffffff;text-decoration:none;border-radius:8px;font-weight:700;">Renew Now / Enable UPI AutoPay</a>
    </p>
  `;

  const [storeRes] = await Promise.all([
    sendHtmlEmail({ to: toEmail, subject, htmlContent }),
    ...(stage === 'EXPIRY_DAY' || stage === 'GRACE_END'
      ? [
          notifyAllSuperAdmins({
            subject: `[${stage}] Store ${stage === 'GRACE_END' ? 'Grace Ended' : 'Expired'}: ${businessName}`,
            htmlContent: `
              <p style="margin:0 0 12px;font-size:14px;">Store lifecycle update (${escapeHtml(stage)}):</p>
              ${buildInfoBox([
                { label: 'Store Name', value: businessName },
                { label: 'Admin Email', value: toEmail },
                { label: 'Plan', value: planName },
                { label: 'End Date', value: endStr },
              ])}
            `,
          }),
        ]
      : []),
  ]);
  return storeRes;
}

/**
 * 5C. Subscription Lifecycle Alerts (Cancel at cycle end, Revoke from UPI app, Pending Grace, Halted Read-Only, Pause/Resume)
 */
async function sendSubscriptionLifecycleEmail({
  toEmail,
  ownerName,
  businessName,
  type,
  eventType = '',
  planName = '',
  endDate = null,
  graceEndDate = null,
  mandateId = '',
  reason = '',
  paymentUrl = '',
}) {
  const effectiveType = eventType || type;
  const links = await resolveAppLinks();
  const endStr = endDate ? formatISTDate(endDate) : 'current cycle end';
  const graceStr = graceEndDate ? formatISTDate(graceEndDate) : null;

  let subject = `Subscription Update — ${businessName}`;
  let message = '';

  switch (effectiveType) {
    case 'CANCELLED_AT_CYCLE_END':
      subject = `Auto-Renewal Cancelled (Access Active Till ${endStr}) — ${businessName}`;
      message = `Aapka auto-renewal cancel ho gaya hai. Aap ${endStr} tak ${BRAND_APP_NAME} poori tarah use kar sakte hain, iske baad koi paisa nahi katega.`;
      break;
    case 'MANDATE_REVOKED':
      subject = `Alert: UPI AutoPay Mandate Revoked — ${businessName}`;
      message = `Aapka UPI Autopay mandate UPI app se remove/revoke ho gaya hai. Aapka already paid access ${endStr} tak chalta rahega. Service band na ho iske liye ${endStr} se pehle naya mandate set karein ya manually pay karein.`;
      break;
    case 'PENDING_RETRY':
      subject = `Payment Retry & Grace Period Notice — ${businessName}`;
      message = `Aapke renewal payment me dikkat aayi hai aur Razorpay retry chal raha hai. Grace Period active hai${graceStr ? ` (${graceStr} tak)` : ''} — service band hone se bachane ke liye payment method check karein ya manually pay karein.`;
      break;
    case 'HALTED':
      subject = `Urgent: Account in Read-Only Mode (Retries Failed) — ${businessName}`;
      message = `Sabhi payment retries fail ho chuke hain, isliye account temporarily Read-Only mode me hai (existing bills view aur export ho sakte hain). Nayi billing wapas chalu karne ke liye manual payment karein.`;
      break;
    case 'PAUSED':
      subject = `UPI AutoPay Paused — ${businessName}`;
      message = `Aapke UPI app par AutoPay mandate pause hua hai. Jab tak mandate resume nahi hota, automatic debit nahi hoga.`;
      break;
    case 'RESUMED':
      subject = `UPI AutoPay Resumed — ${businessName}`;
      message = `Aapka UPI AutoPay mandate wapas resume/active ho gaya hai. Scheduled billing bina rukawat chalegi.`;
      break;
    default:
      message = reason || 'Subscription status updated.';
  }

  const htmlContent = `
    <p style="margin:0 0 12px;font-size:15px;">Hello <strong>${escapeHtml(ownerName || businessName)}</strong>,</p>
    <p style="margin:0 0 12px;font-size:14px;line-height:1.6;">${escapeHtml(message)}</p>
    ${buildInfoBox([
      { label: 'Billing App & Store', value: `${BRAND_APP_NAME} — ${businessName}` },
      ...(planName ? [{ label: 'Plan Name', value: planName }] : []),
      ...(endDate ? [{ label: 'Paid Access Valid Until (IST)', value: endStr }] : []),
      ...(graceStr ? [{ label: 'Grace Period Till', value: graceStr }] : []),
      ...(mandateId ? [{ label: 'Mandate / Sub Ref', value: mandateId }] : []),
      ...(reason ? [{ label: 'Details', value: reason }] : []),
    ])}
    <p style="margin:14px 0 0;font-size:13px;">
      ${paymentUrl ? `<a href="${escapeHtml(paymentUrl)}" style="display:inline-block;padding:10px 18px;margin-right:8px;background:#dc2626;color:#ffffff;text-decoration:none;border-radius:8px;font-weight:700;">Complete Failed AutoPay Payment</a>` : ''}
      <a href="${escapeHtml(links.manageUrl)}" style="display:inline-block;padding:10px 18px;background:#4f46e5;color:#ffffff;text-decoration:none;border-radius:8px;font-weight:700;">Open Subscription &amp; Pay / Re-Enable AutoPay</a>
    </p>
  `;

  return sendHtmlEmail({ to: toEmail, subject, htmlContent });
}

/**
 * 6. Expiry Warning / Expired Email (Store Admin + Super Admin notice on expiry)
 */
async function sendExpiryNotificationEmail({
  toEmail,
  ownerName,
  businessName,
  planName,
  endDate,
  isExpired,
  daysLeft,
}) {
  const endStr = formatDateIN(endDate);
  const subject = isExpired
    ? `Subscription Expired: Renew Now — ${businessName}`
    : `Subscription Expiring in ${daysLeft} Day(s) — ${businessName}`;

  const messageHtml = isExpired
    ? `<p style="margin:0 0 12px;font-size:14px;line-height:1.6;color:#991b1b;background:#fef2f2;border:1px solid #fecaca;padding:12px 14px;border-radius:8px;">
         Aapke <strong>${escapeHtml(businessName)}</strong> store ka <strong>${escapeHtml(planName)}</strong> plan <strong>${escapeHtml(endStr)}</strong> ko expire ho chuka hai. Naye bills banane aur staff login resume karne ke liye Store Admin app ke Subscription Plans page se turant plan renew karein.
       </p>`
    : `<p style="margin:0 0 12px;font-size:14px;line-height:1.6;color:#92400e;background:#fffbeb;border:1px solid #fde68a;padding:12px 14px;border-radius:8px;">
         Aapke <strong>${escapeHtml(businessName)}</strong> store ka <strong>${escapeHtml(planName)}</strong> plan sirf <strong>${daysLeft} din</strong> me (<strong>${escapeHtml(endStr)}</strong> ko) expire hone wala hai. Samay par renew karein taaki bache hue din naye plan me stack ho jayein.
       </p>`;

  const htmlContent = `
    <p style="margin:0 0 12px;font-size:15px;">Hello <strong>${escapeHtml(ownerName || businessName)}</strong>,</p>
    ${messageHtml}
    ${buildInfoBox([
      { label: 'Store Name', value: businessName },
      { label: 'Plan Name', value: planName },
      { label: isExpired ? 'Expired On' : 'Expires On', value: endStr },
      { label: 'Status', value: isExpired ? 'EXPIRED' : `${daysLeft} Day(s) Remaining` },
    ])}
  `;

  const tasks = [sendHtmlEmail({ to: toEmail, subject, htmlContent })];
  if (isExpired) {
    tasks.push(
      notifyAllSuperAdmins({
        subject: `[Expired] Store Plan Expired: ${businessName}`,
        htmlContent: `
          <p style="margin:0 0 12px;font-size:14px;">Store subscription expire ho chuka hai:</p>
          ${buildInfoBox([
            { label: 'Store Name', value: businessName },
            { label: 'Admin Email', value: toEmail },
            { label: 'Plan', value: planName },
            { label: 'Expired On', value: endStr },
          ])}
        `,
      })
    );
  }

  const [storeRes] = await Promise.all(tasks);
  return storeRes;
}

/**
 * 7. Support Ticket Emails between Admin/Staff and Super Admin
 */
async function sendTicketCreatedEmails({ ticket, storeName, storeAdminEmail }) {
  const rows = [
    { label: 'Token Number', value: ticket.ticketNumber },
    { label: 'Store Name', value: storeName },
    { label: 'Raised By', value: `${ticket.creatorName} (${ticket.creatorRole === 'STAFF' ? ticket.creatorDesignation || 'Staff' : 'Store Admin'})` },
    { label: 'Category', value: ticket.category },
    { label: 'Subject', value: ticket.subject },
    { label: 'Problem Description', value: ticket.description },
  ];

  const tasks = [
    notifyAllSuperAdmins({
      subject: `New Support Token ${ticket.ticketNumber}: ${ticket.subject}`,
      htmlContent: `
        <p style="margin:0 0 12px;font-size:14px;">Naya Help &amp; Support token raise hua hai:</p>
        ${buildInfoBox(rows)}
      `,
    }),
  ];

  const recipients = new Set();
  if (isValidEmail(ticket.creatorEmail)) recipients.add(ticket.creatorEmail.trim().toLowerCase());
  if (isValidEmail(storeAdminEmail)) recipients.add(storeAdminEmail.trim().toLowerCase());

  for (const recipient of recipients) {
    tasks.push(
      sendHtmlEmail({
        to: recipient,
        subject: `Support Token Raised ${ticket.ticketNumber} — ${storeName}`,
        htmlContent: `
          <p style="margin:0 0 12px;font-size:14px;">Aapka support token register ho gaya hai. Hamari support team jald hi update degi:</p>
          ${buildInfoBox(rows)}
        `,
      })
    );
  }

  await Promise.allSettled(tasks);
}

async function sendTicketResolvedEmails({ ticket, storeName, storeAdminEmail }) {
  const rows = [
    { label: 'Token Number', value: ticket.ticketNumber },
    { label: 'Store Name', value: storeName },
    { label: 'Status', value: ticket.status },
    { label: 'Subject', value: ticket.subject },
    ...(ticket.resolutionNote ? [{ label: 'Resolution Note', value: ticket.resolutionNote }] : []),
    ...(ticket.resolvedByName ? [{ label: 'Updated By', value: ticket.resolvedByName }] : []),
  ];

  const recipients = new Set();
  if (isValidEmail(ticket.creatorEmail)) recipients.add(ticket.creatorEmail.trim().toLowerCase());
  if (isValidEmail(storeAdminEmail)) recipients.add(storeAdminEmail.trim().toLowerCase());

  const tasks = Array.from(recipients).map((recipient) =>
    sendHtmlEmail({
      to: recipient,
      subject: `Ticket ${ticket.ticketNumber} ${ticket.status}: ${ticket.subject}`,
      htmlContent: `
        <p style="margin:0 0 12px;font-size:14px;">Aapke support token par Super Admin team ka update aaya hai:</p>
        ${buildInfoBox(rows)}
      `,
    })
  );

  await Promise.allSettled(tasks);
}

module.exports = {
  sendHtmlEmail,
  resolveAppLinks,
  notifyAllSuperAdmins,
  sendStoreActivationEmail,
  notifySuperAdminNewStore,
  sendSubscriptionEventEmail,
  sendAutoPayStatusEmail,
  sendAutoPayPreDebitReminderEmail,
  sendOneTimeRenewalReminderEmail,
  sendSubscriptionLifecycleEmail,
  sendExpiryNotificationEmail,
  sendTicketCreatedEmails,
  sendTicketResolvedEmails,
};
