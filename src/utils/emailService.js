const GlobalSetting = require('../models/GlobalSetting');
const User = require('../models/User');

const DIGICODERS_EMAIL_API =
  process.env.DIGICODERS_EMAIL_API_URL || 'https://thedigicoders.com/Apis/V1/send_html_email';
const DEFAULT_FROM_NAME = process.env.EMAIL_FROM_NAME || 'Billing App • DigiCoders';

function escapeHtml(value) {
  return String(value || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function formatDateIN(dateValue) {
  if (!dateValue) return 'N/A';
  return new Date(dateValue).toLocaleDateString('en-IN', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
  });
}

function formatINR(amount) {
  return `₹${Number(amount || 0).toLocaleString('en-IN')}`;
}

function isValidEmail(email) {
  return Boolean(email && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(email).trim()));
}

/**
 * Send HTML email via centralized DigiCoders HTML Email API.
 * Inner HTML without <!DOCTYPE>/<html> tags is automatically wrapped in render_digicoders_master_template().
 */
async function sendHtmlEmail({ to, subject, htmlContent, fromName = DEFAULT_FROM_NAME }) {
  const cleanTo = String(to || '').trim();
  if (!isValidEmail(cleanTo)) {
    return { sent: false, reason: 'Invalid or missing recipient email address' };
  }
  if (!subject || !htmlContent) {
    return { sent: false, reason: 'Missing subject or htmlContent' };
  }

  try {
    const response = await fetch(DIGICODERS_EMAIL_API, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        to: cleanTo,
        subject: String(subject).trim(),
        from_name: fromName,
        html_content: htmlContent,
      }),
      signal: AbortSignal.timeout(12000),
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
  return {
    appDownloadUrl: (settings?.appDownloadUrl || process.env.APP_DOWNLOAD_URL || '').trim(),
    adminWebUrl: (settings?.adminWebUrl || process.env.ADMIN_WEB_URL || '').trim(),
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
  endDate,
  amountPaid,
  paymentRef,
  appDownloadUrl,
  adminWebUrl,
}) {
  const links = appDownloadUrl !== undefined || adminWebUrl !== undefined
    ? { appDownloadUrl, adminWebUrl }
    : await resolveAppLinks();

  const validTill = formatDateIN(endDate);
  const safeBusiness = escapeHtml(businessName);
  const safeOwner = escapeHtml(ownerName || 'Store Owner');
  const safePlan = escapeHtml(planName);

  const apkHtml = links.appDownloadUrl
    ? `<p style="margin:16px 0 8px;"><a href="${escapeHtml(links.appDownloadUrl)}" style="display:inline-block;padding:12px 22px;background:#0284c7;color:#ffffff;text-decoration:none;border-radius:8px;font-weight:700;font-size:14px;">Download &amp; Install Android App (APK)</a></p>
       <p style="margin:0 0 12px;font-size:12px;color:#475569;word-break:break-all;">Direct App Link: <a href="${escapeHtml(links.appDownloadUrl)}" style="color:#0284c7;">${escapeHtml(links.appDownloadUrl)}</a></p>`
    : '';

  const webHtml = links.adminWebUrl
    ? `<p style="margin:0 0 8px;font-size:13px;color:#334155;"><strong>Web Admin Portal:</strong> <a href="${escapeHtml(links.adminWebUrl)}" style="color:#0284c7;">${escapeHtml(links.adminWebUrl)}</a></p>`
    : '';

  const credsRows = [
    { label: 'Store Name', value: businessName },
    { label: 'Login Email', value: toEmail },
    ...(password ? [{ label: 'Password', value: password }] : []),
    { label: 'Plan Active', value: `${planName} (Valid till ${validTill})` },
    ...(paymentRef ? [{ label: 'Transaction Ref', value: paymentRef }] : []),
  ];

  const htmlContent = `
    <p style="margin:0 0 12px;font-size:15px;">Hello <strong>${safeOwner}</strong>,</p>
    <p style="margin:0 0 12px;font-size:14px;line-height:1.6;">
      Congratulations! Aapka <strong>${safeBusiness}</strong> store <strong>Billing App</strong> par active ho gaya hai (${safePlan}).
      ${Number(amountPaid) > 0 ? `<strong>${formatINR(amountPaid)}</strong> ka payment confirm ho chuka hai.` : 'Aapka plan/trial activate ho chuka hai.'}
    </p>
    ${buildInfoBox(credsRows)}
    ${apkHtml}
    ${webHtml}
    <p style="margin:14px 0 0;font-size:12px;color:#64748b;">Security tip: Login karne ke baad aap Profile section se apna password kabhi bhi update kar sakte hain.</p>
  `;

  return sendHtmlEmail({
    to: toEmail,
    subject: `Billing App Activated: Login Credentials & App Link — ${businessName}`,
    htmlContent,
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
  amountPaid,
  endDate,
  paymentMethod,
  paymentRef,
  notifySuperAdmin = true,
}) {
  const validTill = endDate ? formatDateIN(endDate) : null;
  const rows = [
    { label: 'Store Name', value: businessName },
    { label: 'Plan / Pack', value: planName },
    { label: 'Amount', value: Number(amountPaid) > 0 ? formatINR(amountPaid) : 'FREE / Included' },
    ...(validTill ? [{ label: 'Valid Until', value: validTill }] : []),
    ...(paymentMethod ? [{ label: 'Payment Mode', value: paymentMethod }] : []),
    ...(paymentRef ? [{ label: 'Transaction Ref', value: paymentRef }] : []),
  ];

  const htmlContent = `
    <p style="margin:0 0 12px;font-size:15px;">Hello <strong>${escapeHtml(ownerName || businessName)}</strong>,</p>
    <p style="margin:0 0 12px;font-size:14px;line-height:1.6;">${escapeHtml(summaryText)}</p>
    ${buildInfoBox(rows)}
  `;

  const tasks = [
    sendHtmlEmail({
      to: toEmail,
      subject: `${eventTitle} — ${businessName}`,
      htmlContent,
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
 * 5. AutoPay 2-Day Pre-Debit Warning Email ("Account me balance rakhein")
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
  const debitDateStr = formatDateIN(debitDate);
  const amountStr = formatINR(amount);

  const htmlContent = `
    <p style="margin:0 0 12px;font-size:15px;">Hello <strong>${escapeHtml(ownerName || businessName)}</strong>,</p>
    <p style="margin:0 0 12px;font-size:14px;line-height:1.6;">
      Yeh ek advance reminder hai ki aapke <strong>${escapeHtml(businessName)}</strong> store ka <strong>${escapeHtml(planName)}</strong> plan <strong>${escapeHtml(debitDateStr)}</strong> ko renew hone wala hai.
    </p>
    <p style="margin:0 0 12px;font-size:14px;line-height:1.6;color:#9a3412;background:#fff7ed;border:1px solid #fed7aa;padding:12px 14px;border-radius:8px;">
      <strong>Important:</strong> Aapke UPI AutoPay mandate se lagbhag <strong>${escapeHtml(amountStr)}</strong> auto-debit hone wala hai. Kripya make sure karein ki aapke bank account / UPI wallet me kam se kam <strong>${escapeHtml(amountStr)}</strong> balance available rahe, taaki payment fail na ho aur aapki billing bina kisi rukawat ke chalti rahe.
    </p>
    ${buildInfoBox([
      { label: 'Store Name', value: businessName },
      { label: 'Plan', value: planName },
      { label: 'Estimated Debit Amount', value: amountStr },
      { label: 'Scheduled Date', value: debitDateStr },
      { label: 'Mandate Method', value: method || 'UPI AutoPay' },
      ...(mandateId ? [{ label: 'Mandate Ref', value: mandateId }] : []),
    ])}
    <p style="margin:12px 0 0;font-size:12px;color:#64748b;">Agar aap auto-renewal nahi chahte hain, to Billing App ke <strong>Subscription Plans &rarr; Cancel AutoPay</strong> par jaakar cancel kar sakte hain.</p>
  `;

  return sendHtmlEmail({
    to: toEmail,
    subject: `Reminder: ${amountStr} AutoPay Debit in 2 Days — ${businessName}`,
    htmlContent,
  });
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
  sendExpiryNotificationEmail,
  sendTicketCreatedEmails,
  sendTicketResolvedEmails,
};
