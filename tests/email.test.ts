// Unit tests for the email service (Resend mocked) and the templates.
// No database is touched here; the globalSetup still runs migrate deploy
// once for the whole run, like for every other test file.
import { describe, it, expect, vi, beforeEach } from 'vitest';

const sendMock = vi.fn();

vi.mock('resend', () => ({
  Resend: vi.fn().mockImplementation(() => ({ emails: { send: sendMock } })),
}));

async function loadService() {
  vi.resetModules();
  return import('../src/modules/email/email.service');
}

describe('email service', () => {
  beforeEach(() => {
    sendMock.mockReset();
    sendMock.mockResolvedValue({ data: { id: 'msg_123' }, error: null });
    delete process.env.RESEND_API_KEY;
    delete process.env.EMAIL_FROM;
    delete process.env.FRONTEND_URL;
  });

  it('skips sending (logs, no crash) when RESEND_API_KEY is not set', async () => {
    const { sendEmail } = await loadService();
    const result = await sendEmail({ to: 'a@test.dev', subject: 'Hi', html: '<p>Hi</p>' });
    expect(result).toEqual({ sent: false, skipped: true });
    expect(sendMock).not.toHaveBeenCalled();
  });

  it('sends via Resend with the default sender when a key is set', async () => {
    process.env.RESEND_API_KEY = 're_test_key';
    const { sendEmail } = await loadService();
    const result = await sendEmail({ to: 'a@test.dev', subject: 'Hi', html: '<p>Hi</p>', text: 'Hi' });
    expect(result).toEqual({ sent: true, id: 'msg_123' });
    expect(sendMock).toHaveBeenCalledTimes(1);
    const arg = sendMock.mock.calls[0][0];
    expect(arg.from).toBe('noreply@httpsfood-front-rho.me');
    expect(arg.to).toBe('a@test.dev');
    expect(arg.subject).toBe('Hi');
    expect(arg.html).toContain('<p>Hi</p>');
  });

  it('uses EMAIL_FROM when set', async () => {
    process.env.RESEND_API_KEY = 're_test_key';
    process.env.EMAIL_FROM = 'DarView <hello@darview.example>';
    const { sendEmail } = await loadService();
    await sendEmail({ to: 'a@test.dev', subject: 'Hi', html: '<p>Hi</p>' });
    expect(sendMock.mock.calls[0][0].from).toBe('DarView <hello@darview.example>');
  });

  it('returns sent:false (never throws) when Resend returns an error', async () => {
    process.env.RESEND_API_KEY = 're_test_key';
    sendMock.mockResolvedValue({ data: null, error: { message: 'domain not verified' } });
    const { sendEmail } = await loadService();
    const result = await sendEmail({ to: 'a@test.dev', subject: 'Hi', html: '<p>Hi</p>' });
    expect(result.sent).toBe(false);
  });

  it('returns sent:false (never throws) when Resend throws', async () => {
    process.env.RESEND_API_KEY = 're_test_key';
    sendMock.mockRejectedValue(new Error('network down'));
    const { sendEmail } = await loadService();
    const result = await sendEmail({ to: 'a@test.dev', subject: 'Hi', html: '<p>Hi</p>' });
    expect(result.sent).toBe(false);
  });
});

describe('email templates', () => {
  it('verification email links to /verify-email with the token', async () => {
    const { verificationEmail } = await import('../src/modules/email/templates');
    const t = verificationEmail('Karim', 'tok_abc/123');
    expect(t.html).toContain('/verify-email?token=tok_abc%2F123');
    expect(t.html).toContain('Karim');
    expect(t.subject).toContain('DarView');
  });

  it('password reset email links to /reset-password with the token', async () => {
    const { passwordResetEmail } = await import('../src/modules/email/templates');
    const t = passwordResetEmail('Mona', 'tok_xyz');
    expect(t.html).toContain('/reset-password?token=tok_xyz');
    expect(t.text).toContain('tok_xyz');
  });

  it('rejection email contains the admin reason', async () => {
    const { listingRejectedEmail } = await import('../src/modules/email/templates');
    const t = listingRejectedEmail(
      { ownerName: 'Karim', ownerEmail: 'o@test.dev', titleAr: 'شقة', titleEn: 'Flat', propertyId: 'p1' },
      'الصور غير واضحة',
    );
    expect(t.html).toContain('الصور غير واضحة');
    expect(t.html).toContain('شقة');
  });

  it('new review email contains rating, stars and comment', async () => {
    const { newReviewEmail } = await import('../src/modules/email/templates');
    const t = newReviewEmail({
      ownerName: 'Karim',
      ownerEmail: 'o@test.dev',
      titleAr: 'شقة',
      titleEn: 'Flat',
      propertyId: 'p1',
      reviewerName: 'Sara',
      rating: 4,
      comment: 'مكان جميل',
    });
    expect(t.html).toContain('4/5');
    expect(t.html).toContain('★★★★☆');
    expect(t.html).toContain('مكان جميل');
    expect(t.html).toContain('Sara');
  });
});
