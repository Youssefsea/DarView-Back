// Email delivery via Resend (https://resend.com).
//
// Graceful degradation is a design rule here, not a fallback: email must
// never fail a user request.
//   - No RESEND_API_KEY  -> the email is logged (to + subject) and skipped.
//   - Resend rejects / network fails -> the error is logged, the request continues.
// Callers `await` the helpers but never need try/catch around them.
import { Resend } from 'resend';
import { config } from '../../config';
import {
  verificationEmail,
  passwordResetEmail,
  listingApprovedEmail,
  listingRejectedEmail,
  newReviewEmail,
  type ListingEmailData,
  type NewReviewEmailData,
} from './templates';

export interface EmailInput {
  to: string;
  subject: string;
  html: string;
  text?: string;
}

export interface SendEmailResult {
  sent: boolean;
  skipped?: boolean;
  id?: string;
}

let client: Resend | null = null;

function getClient(): Resend | null {
  if (!config.email.resendApiKey) return null;
  if (!client) client = new Resend(config.email.resendApiKey);
  return client;
}

export async function sendEmail(input: EmailInput): Promise<SendEmailResult> {
  const resend = getClient();
  if (!resend) {
    // No provider configured (local dev / tests): log and move on.
    console.warn(`[email] RESEND_API_KEY not set — email NOT sent to ${input.to}: ${input.subject}`);
    return { sent: false, skipped: true };
  }
  try {
    const { data, error } = await resend.emails.send({
      from: config.email.from,
      to: input.to,
      subject: input.subject,
      html: input.html,
      text: input.text,
    });
    if (error) {
      console.error(`[email] Resend rejected email to ${input.to} (${input.subject}):`, error);
      return { sent: false };
    }
    return { sent: true, id: data?.id };
  } catch (err) {
    console.error(`[email] Resend send failed for ${input.to} (${input.subject}):`, err);
    return { sent: false };
  }
}

// --- Flow helpers (one per email the platform sends) -----------------------

export interface EmailUser {
  name: string;
  email: string;
}

/** Registration verification link (24h, single use). */
export async function sendVerificationEmail(user: EmailUser, token: string): Promise<SendEmailResult> {
  const t = verificationEmail(user.name, token);
  return sendEmail({ to: user.email, ...t });
}

/** Password reset link (1h, single use). */
export async function sendPasswordResetEmail(user: EmailUser, token: string): Promise<SendEmailResult> {
  const t = passwordResetEmail(user.name, token);
  return sendEmail({ to: user.email, ...t });
}

/** Admin approved the owner's listing. */
export async function sendListingApprovedEmail(d: ListingEmailData): Promise<SendEmailResult> {
  const t = listingApprovedEmail(d);
  return sendEmail({ to: d.ownerEmail, ...t });
}

/** Admin rejected the owner's listing, with the reason. */
export async function sendListingRejectedEmail(d: ListingEmailData, reason: string): Promise<SendEmailResult> {
  const t = listingRejectedEmail(d, reason);
  return sendEmail({ to: d.ownerEmail, ...t });
}

/** Someone reviewed the owner's property. */
export async function sendNewReviewEmail(d: NewReviewEmailData): Promise<SendEmailResult> {
  const t = newReviewEmail(d);
  return sendEmail({ to: d.ownerEmail, ...t });
}
