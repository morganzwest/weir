// Transactional email (D-67): plain SMTP through nodemailer, configured by SMTP_URL and EMAIL_FROM.
// Plain text plus simple HTML, British English, no tracking pixels or link rewriting. Addresses
// and bodies are never logged (golden rule 8).

import nodemailer from 'nodemailer';

export interface EmailMessage {
  to: string;
  subject: string;
  text: string;
  html: string;
}

export type SendEmail = (message: EmailMessage) => Promise<void>;

export interface SmtpConfig {
  /** `smtp://user:pass@host:port` or `smtps://…`. Mailpit in development: `smtp://127.0.0.1:1025`. */
  url: string;
  /** `Weir <no-reply@example.com>`. */
  from: string;
}

/** A sender over SMTP. One pooled transport per process. */
export function createSmtpSender(config: SmtpConfig): SendEmail {
  const transport = nodemailer.createTransport(config.url);
  return async (message) => {
    await transport.sendMail({
      from: config.from,
      to: message.to,
      subject: message.subject,
      text: message.text,
      html: message.html,
    });
  };
}

const escapeHtml = (value: string) =>
  value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');

interface Paragraph {
  text: string;
  /** A link for this paragraph: in HTML a button labelled `action`, with the URL below it. */
  href?: string;
  /** The button's label, such as "Verify email". */
  action?: string;
}

// Weir brand (D-204, D-AUTH): Carbon, Fog and Lime, the wordmark drawn in HTML (no images, so
// nothing loads remotely), Hanken Grotesk with system fallbacks, and weir.morganwest.me links.
const CARBON = '#16181D';
const FOG = '#E8EAED';
const LIME = '#C6F432';
const STEEL = '#545A68';
const LINE = '#CDD1D8';
const WEBSITE = 'https://weir.morganwest.me';
const BODY_FONT = "'Hanken Grotesk',-apple-system,'Segoe UI',Roboto,Helvetica,Arial,sans-serif";
const DISPLAY_FONT =
  "'Bricolage Grotesque','Hanken Grotesk',-apple-system,'Segoe UI',Roboto,Helvetica,Arial,sans-serif";

const BUTTON_STYLE = `display:inline-block;background:${CARBON};color:${LIME};text-decoration:none;font-weight:700;font-size:15px;padding:13px 24px;border-radius:999px`;
const FALLBACK_STYLE = `font-size:13px;color:${STEEL};word-break:break-all;overflow-wrap:anywhere`;

/** The mark (three gates, the last one Lime) and "weir", on the Carbon header band. */
const WORDMARK = [
  `<span role="img" aria-label="Weir" style="display:inline-block;white-space:nowrap">`,
  `<span style="display:inline-block;width:9px;height:9px;border-radius:5px;background:${FOG};vertical-align:baseline"></span>`,
  `<span style="display:inline-block;width:7px;height:20px;border-radius:4px;background:${FOG};margin-left:4px;vertical-align:baseline"></span>`,
  `<span style="display:inline-block;width:14px;height:14px;border-radius:7px;background:${LIME};margin-left:4px;vertical-align:8px"></span>`,
  `<span style="font-family:${DISPLAY_FONT};font-weight:800;font-size:24px;letter-spacing:-0.03em;line-height:1;color:${FOG};margin-left:9px">weir</span>`,
  '</span>',
].join('');

function paragraphHtml(p: Paragraph): string {
  if (!p.href) return `<p style="margin:0 0 16px">${escapeHtml(p.text)}</p>`;
  const href = escapeHtml(p.href);
  return [
    `<p style="margin:0 0 16px">${escapeHtml(p.text)}</p>`,
    `<p style="margin:24px 0"><a href="${href}" style="${BUTTON_STYLE}">${escapeHtml(p.action ?? 'Open link')}</a></p>`,
    `<p style="margin:0 0 16px;${FALLBACK_STYLE}">If the button does not work, paste this link into your browser:<br><a href="${href}" style="color:${STEEL}">${href}</a></p>`,
  ].join('\n');
}

function render(to: string, subject: string, paragraphs: Paragraph[]): EmailMessage {
  const text = `${paragraphs.map((p) => (p.href ? `${p.text}\n${p.href}` : p.text)).join('\n\n')}\n\nWeir\n${WEBSITE}\n`;
  const body = paragraphs.map(paragraphHtml).join('\n');
  const html = `<!doctype html>
<html lang="en-GB"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light"><meta name="supported-color-schemes" content="light"><title>${escapeHtml(subject)}</title></head>
<body style="margin:0;padding:32px 16px;background:${FOG};font-family:${BODY_FONT};font-size:16px;line-height:1.55;color:${CARBON}">
<div style="max-width:560px;margin:0 auto">
<div style="background:${CARBON};border-radius:16px 16px 0 0;padding:22px 28px">${WORDMARK}</div>
<div style="background:#FFFFFF;border:1px solid ${LINE};border-top:0;border-radius:0 0 16px 16px;padding:28px">
${body}
</div>
<p style="margin:20px 4px 0;color:${STEEL};font-size:13px">Weir &middot; <a href="${WEBSITE}" style="color:${STEEL}">weir.morganwest.me</a></p>
</div>
</body></html>
`;
  return { to, subject, text, html };
}

const greeting = (name: string) => ({ text: `Hello ${name},` });

/** D-03: confirm the address before first sign-in. */
export function verificationEmail(input: { to: string; name: string; url: string }): EmailMessage {
  return render(input.to, 'Confirm your email for Weir', [
    greeting(input.name),
    {
      text: 'Open this link to confirm your email address and finish setting up your organisation:',
      href: input.url,
      action: 'Verify email',
    },
    {
      text: 'The link expires in 24 hours. If you did not create a Weir account, ignore this email.',
    },
  ]);
}

/** FR-16: single-use reset link, valid for 30 minutes. */
export function resetPasswordEmail(input: { to: string; name: string; url: string }): EmailMessage {
  return render(input.to, 'Reset your Weir password', [
    greeting(input.name),
    {
      text: 'Open this link to set a new password:',
      href: input.url,
      action: 'Set a new password',
    },
    {
      text: 'The link expires in 30 minutes and works once. If you did not ask to reset your password, ignore this email. Your password has not changed.',
    },
  ]);
}

/** Sent after a reset, so an owner notices a reset they did not make. */
export function passwordChangedEmail(input: {
  to: string;
  name: string;
  forgotUrl: string;
}): EmailMessage {
  return render(input.to, 'Your Weir password was changed', [
    greeting(input.name),
    {
      text: 'Your password was changed and you were signed out on every device.',
    },
    {
      text: 'If you did not do this, reset your password now and tell your organisation’s administrator:',
      href: input.forgotUrl,
      action: 'Reset password',
    },
  ]);
}

/**
 * D-84: someone signed up with an address that already has an account. The sign-up screen looks
 * the same either way (no account enumeration); the owner of the address learns about it here.
 */
export function existingAccountEmail(input: {
  to: string;
  name: string;
  signInUrl: string;
  forgotUrl: string;
}): EmailMessage {
  return render(input.to, 'You already have a Weir account', [
    greeting(input.name),
    {
      text: 'Someone tried to create a Weir account with this email address, which already has one. Sign in here:',
      href: input.signInUrl,
      action: 'Sign in',
    },
    {
      text: 'Forgotten your password? Reset it here:',
      href: input.forgotUrl,
      action: 'Reset password',
    },
    { text: 'If this was not you, ignore this email. Nothing has changed.' },
  ]);
}

/** FR-14, D-163: an invitation to join an organisation, with its single link. */
export function invitationEmail(input: {
  to: string;
  inviterName: string;
  organisationName: string;
  roleLabel: string;
  url: string;
}): EmailMessage {
  return render(input.to, `${input.inviterName} invited you to ${input.organisationName} on Weir`, [
    { text: 'Hello,' },
    {
      text: `${input.inviterName} invited you to join ${input.organisationName} on Weir as ${/^[AEIOU]/.test(input.roleLabel) ? 'an' : 'a'} ${input.roleLabel}. Open this link to accept:`,
      href: input.url,
      action: 'Accept invitation',
    },
    {
      text: 'The link expires in 7 days and works once. If you were not expecting this invitation, ignore this email.',
    },
  ]);
}

/**
 * D-281: an approval alert. Only the approval's title, its flow, the SLA and a link: never the
 * context, the agent's recommendation, comments or anything else from the payload.
 */
export function approvalAlertEmail(input: {
  to: string;
  name: string;
  /** "Approval needed", "Approval past SLA" or "Approval delegated to you". */
  heading: string;
  /** One sentence saying why this person is told. */
  lead: string;
  title: string;
  flowName: string;
  /** For example "15 minutes, due 14:05 on 8 Dec 2026 (Europe/London)". */
  sla: string;
  /** The approval in the console; without it the email says where to look. */
  url: string | null;
}): EmailMessage {
  return render(input.to, `${input.heading} · ${input.flowName}`, [
    greeting(input.name),
    { text: input.lead },
    { text: `Approval: ${input.title}` },
    { text: `Flow: ${input.flowName}` },
    { text: `SLA: ${input.sla}` },
    input.url
      ? { text: 'Open it in Weir to decide:', href: input.url, action: 'Open in Weir' }
      : { text: 'Open the approvals inbox in Weir to decide.' },
    {
      text: 'You get these emails because you turned them on in Profile, Notifications. Turn them off there at any time.',
    },
  ]);
}
