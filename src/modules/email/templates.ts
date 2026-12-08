// Bilingual (Arabic first, then English) email templates.
// Plain HTML with inline styles so it renders in any mail client.
// No external images or fonts.
import { config } from '../../config';

export interface EmailTemplate {
  subject: string;
  html: string;
  text: string;
}

function esc(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

interface LayoutParts {
  titleAr: string;
  titleEn: string;
  bodyAr: string;
  bodyEn: string;
  actionLabelAr?: string;
  actionLabelEn?: string;
  actionUrl?: string;
  footerAr?: string;
  footerEn?: string;
}

function layout(p: LayoutParts): string {
  const button =
    p.actionUrl && p.actionLabelAr
      ? `<p style="text-align:center;margin:24px 0;">
           <a href="${esc(p.actionUrl)}" style="display:inline-block;background:#2563eb;color:#ffffff;text-decoration:none;font-weight:bold;padding:12px 28px;border-radius:8px;">${esc(p.actionLabelAr)}${p.actionLabelEn ? ` / ${esc(p.actionLabelEn)}` : ''}</a>
         </p>`
      : '';
  return `<!DOCTYPE html>
<html lang="ar" dir="rtl">
<head><meta charset="utf-8"><title>${esc(p.titleAr)}</title></head>
<body style="margin:0;padding:0;background:#f3f4f6;font-family:Arial,Helvetica,sans-serif;">
  <div style="max-width:560px;margin:0 auto;padding:24px 16px;">
    <div style="background:#ffffff;border-radius:12px;padding:28px 24px;box-shadow:0 1px 4px rgba(0,0,0,0.08);">
      <p style="margin:0 0 4px;font-size:22px;font-weight:bold;color:#111827;">🏠 DarView</p>
      <h1 style="margin:16px 0 8px;font-size:20px;color:#111827;">${esc(p.titleAr)}</h1>
      <div style="font-size:15px;line-height:1.8;color:#374151;">${p.bodyAr}</div>
      ${button}
      <hr style="border:none;border-top:1px solid #e5e7eb;margin:24px 0;">
      <h2 style="margin:0 0 8px;font-size:16px;color:#111827;" dir="ltr">${esc(p.titleEn)}</h2>
      <div style="font-size:14px;line-height:1.7;color:#4b5563;" dir="ltr">${p.bodyEn}</div>
      ${p.footerAr ? `<p style="margin:24px 0 0;font-size:12px;line-height:1.6;color:#9ca3af;">${esc(p.footerAr)}<br><span dir="ltr">${esc(p.footerEn ?? '')}</span></p>` : ''}
    </div>
  </div>
</body>
</html>`;
}

/** Registration verification. Token is single-use, 24h. */
export function verificationEmail(name: string, token: string): EmailTemplate {
  const url = `${config.email.frontendUrl}/verify-email?token=${encodeURIComponent(token)}`;
  return {
    subject: 'فعّل بريدك في DarView — Verify your DarView email',
    html: layout({
      titleAr: `أهلاً ${name}، فعّل بريدك الإلكتروني`,
      titleEn: `Hi ${name}, verify your email`,
      bodyAr: `<p>شكراً لتسجيلك في DarView. اضغط على الزر بالأسفل لتفعيل بريدك الإلكتروني وإكمال حسابك.</p><p>الرابط صالح لمدة 24 ساعة ولمرة واحدة فقط.</p>`,
      bodyEn: `<p>Thanks for signing up for DarView. Click the button below to verify your email address and finish setting up your account.</p><p>The link is valid for 24 hours and can be used once.</p>`,
      actionLabelAr: 'تفعيل البريد',
      actionLabelEn: 'Verify email',
      actionUrl: url,
      footerAr: 'إذا لم تسجّل في DarView، تجاهل هذه الرسالة.',
      footerEn: "If you did not sign up for DarView, please ignore this email.",
    }),
    text: `أهلاً ${name}، فعّل بريدك في DarView من هنا: ${url}\n\nHi ${name}, verify your DarView email here: ${url}`,
  };
}

/** Password reset. Token is single-use, 1h. */
export function passwordResetEmail(name: string, token: string): EmailTemplate {
  const url = `${config.email.frontendUrl}/reset-password?token=${encodeURIComponent(token)}`;
  return {
    subject: 'استرجاع كلمة السر في DarView — Reset your DarView password',
    html: layout({
      titleAr: `استرجاع كلمة السر`,
      titleEn: `Reset your password`,
      bodyAr: `<p>أهلاً ${esc(name)}،</p><p>طلبت استرجاع كلمة السر لحسابك في DarView. اضغط على الزر بالأسفل لتعيين كلمة سر جديدة.</p><p>الرابط صالح لمدة ساعة واحدة ولمرة واحدة فقط. بعد الاسترجاع سيتم تسجيل خروجك من كل الأجهزة.</p>`,
      bodyEn: `<p>Hi ${esc(name)},</p><p>You asked to reset the password for your DarView account. Click the button below to set a new password.</p><p>The link is valid for one hour and can be used once. After the reset you will be logged out on all devices.</p>`,
      actionLabelAr: 'تعيين كلمة سر جديدة',
      actionLabelEn: 'Reset password',
      actionUrl: url,
      footerAr: 'إذا لم تطلب استرجاع كلمة السر، تجاهل هذه الرسالة — حسابك آمن.',
      footerEn: 'If you did not request a password reset, please ignore this email — your account is safe.',
    }),
    text: `أهلاً ${name}، استرجع كلمة سرك في DarView من هنا: ${url}\n\nHi ${name}, reset your DarView password here: ${url}`,
  };
}

export interface ListingEmailData {
  ownerName: string;
  ownerEmail: string;
  titleAr: string;
  titleEn: string;
  propertyId: string;
}

function propertyUrl(id: string): string {
  return `${config.email.frontendUrl}/properties/${encodeURIComponent(id)}`;
}

/** Admin approved the listing. */
export function listingApprovedEmail(d: ListingEmailData): EmailTemplate {
  const url = propertyUrl(d.propertyId);
  return {
    subject: `تمت الموافقة على إعلانك: ${d.titleAr} — Your listing was approved`,
    html: layout({
      titleAr: 'تمت الموافقة على إعلانك 🎉',
      titleEn: 'Your listing was approved 🎉',
      bodyAr: `<p>أهلاً ${esc(d.ownerName)}،</p><p>تمت الموافقة على إعلانك <b>«${esc(d.titleAr)}»</b> وأصبح متاحاً الآن على منصة DarView ويمكن للجميع رؤيته.</p>`,
      bodyEn: `<p>Hi ${esc(d.ownerName)},</p><p>Your listing <b>"${esc(d.titleEn)}"</b> was approved and is now live on DarView for everyone to see.</p>`,
      actionLabelAr: 'عرض الإعلان',
      actionLabelEn: 'View listing',
      actionUrl: url,
    }),
    text: `أهلاً ${d.ownerName}، تمت الموافقة على إعلانك "${d.titleAr}" وأصبح متاحاً على DarView: ${url}\n\nHi ${d.ownerName}, your listing "${d.titleEn}" was approved and is now live on DarView: ${url}`,
  };
}

/** Admin rejected the listing, including the reason. */
export function listingRejectedEmail(d: ListingEmailData, reason: string): EmailTemplate {
  const url = propertyUrl(d.propertyId);
  return {
    subject: `تم رفض إعلانك: ${d.titleAr} — Your listing was rejected`,
    html: layout({
      titleAr: 'تم رفض إعلانك',
      titleEn: 'Your listing was rejected',
      bodyAr: `<p>أهلاً ${esc(d.ownerName)}،</p><p>تم رفض إعلانك <b>«${esc(d.titleAr)}»</b> للأسباب التالية:</p><p style="background:#fef2f2;border-right:3px solid #ef4444;padding:12px 16px;border-radius:6px;">${esc(reason)}</p><p>يمكنك تعديل الإعلان وإعادة إرساله للمراجعة.</p>`,
      bodyEn: `<p>Hi ${esc(d.ownerName)},</p><p>Your listing <b>"${esc(d.titleEn)}"</b> was rejected for the following reason:</p><p style="background:#fef2f2;border-left:3px solid #ef4444;padding:12px 16px;border-radius:6px;">${esc(reason)}</p><p>You can edit the listing and submit it for review again.</p>`,
      actionLabelAr: 'عرض الإعلان',
      actionLabelEn: 'View listing',
      actionUrl: url,
    }),
    text: `أهلاً ${d.ownerName}، تم رفض إعلانك "${d.titleAr}". السبب: ${reason}\n\nHi ${d.ownerName}, your listing "${d.titleEn}" was rejected. Reason: ${reason}`,
  };
}

export interface NewReviewEmailData extends ListingEmailData {
  reviewerName: string;
  rating: number;
  comment?: string | null;
}

/** Someone reviewed the owner's property. */
export function newReviewEmail(d: NewReviewEmailData): EmailTemplate {
  const url = propertyUrl(d.propertyId);
  const stars = '★'.repeat(d.rating) + '☆'.repeat(Math.max(0, 5 - d.rating));
  return {
    subject: `تقييم جديد (${d.rating}/5) على إعلانك: ${d.titleAr} — New review on your listing`,
    html: layout({
      titleAr: 'تقييم جديد على إعلانك',
      titleEn: 'New review on your listing',
      bodyAr: `<p>أهلاً ${esc(d.ownerName)}،</p><p>قيّم <b>${esc(d.reviewerName)}</b> إعلانك <b>«${esc(d.titleAr)}»</b> بـ <b>${d.rating}/5</b> ${stars}.</p>${d.comment ? `<p style="background:#f9fafb;border-right:3px solid #2563eb;padding:12px 16px;border-radius:6px;">«${esc(d.comment)}»</p>` : ''}`,
      bodyEn: `<p>Hi ${esc(d.ownerName)},</p><p><b>${esc(d.reviewerName)}</b> rated your listing <b>"${esc(d.titleEn)}"</b> <b>${d.rating}/5</b> ${stars}.</p>${d.comment ? `<p style="background:#f9fafb;border-left:3px solid #2563eb;padding:12px 16px;border-radius:6px;">"${esc(d.comment)}"</p>` : ''}`,
      actionLabelAr: 'عرض الإعلان',
      actionLabelEn: 'View listing',
      actionUrl: url,
    }),
    text: `أهلاً ${d.ownerName}، قيّم ${d.reviewerName} إعلانك "${d.titleAr}" بـ ${d.rating}/5.${d.comment ? ` تعليقه: "${d.comment}"` : ''} ${url}\n\nHi ${d.ownerName}, ${d.reviewerName} rated your listing "${d.titleEn}" ${d.rating}/5.${d.comment ? ` Comment: "${d.comment}"` : ''} ${url}`,
  };
}
