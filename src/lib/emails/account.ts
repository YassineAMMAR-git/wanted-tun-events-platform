import "server-only";
import type { Locale } from "@/i18n/config";
import { translatorFor } from "@/i18n/translator";
import { escapeHtml, renderEmailLayout } from "@/lib/emails/layout";

export type RenderedEmail = { subject: string; text: string; html: string };

const panel = "margin:0 0 16px;padding:14px 16px;background:#faf7f0;border:1px solid #e7e2d6;border-radius:10px";

/** E-mail envoyé après la création d'un compte : bouton de confirmation de l'adresse e-mail. */
export function verificationEmail(params: {
  firstName: string;
  verifyUrl: string;
  validHours: number;
  locale: Locale;
}): RenderedEmail {
  const { firstName, verifyUrl, validHours, locale } = params;
  const t = translatorFor(locale);

  const text = [
    t("emails.hello", { name: firstName }),
    "",
    t("emails.verification.introText"),
    "",
    verifyUrl,
    "",
    t("emails.verification.validity", { hours: validHours }),
    "",
    t("emails.verification.next"),
    "",
    t("emails.verification.notYou"),
    "",
    t("emails.team"),
  ].join("\n");

  const html = renderEmailLayout({
    locale,
    preheader: t("emails.verification.preheader"),
    title: t("emails.verification.title"),
    bodyHtml: `
      <p style="margin:0 0 16px">${escapeHtml(t("emails.hello", { name: firstName }))}</p>
      <p style="margin:0 0 16px">${escapeHtml(t("emails.verification.intro"))}</p>`,
    cta: { label: t("emails.verification.button"), url: verifyUrl },
    afterCtaHtml: `
      <p style="${panel}">⏱️ ${escapeHtml(t("emails.verification.validity", { hours: validHours }))}</p>
      <p style="margin:0 0 6px">${escapeHtml(t("emails.verification.fallback"))}</p>
      <p dir="ltr" style="margin:0 0 16px;word-break:break-all;text-align:left"><a href="${escapeHtml(verifyUrl)}" style="color:#b8862f">${escapeHtml(verifyUrl)}</a></p>
      <p style="margin:0">${escapeHtml(t("emails.verification.next"))}</p>`,
    footerNote: t("emails.verification.notYou"),
  });

  return { subject: t("emails.verification.subject"), text, html };
}

/**
 * E-mail envoyé quand quelqu'un tente de créer un compte avec une adresse déjà inscrite.
 * Le formulaire affiche le même message dans tous les cas, pour ne pas révéler quelles adresses sont inscrites.
 */
export function accountAlreadyExistsEmail(params: { firstName: string; loginUrl: string; locale: Locale }): RenderedEmail {
  const { firstName, loginUrl, locale } = params;
  const t = translatorFor(locale);

  const text = [
    t("emails.hello", { name: firstName }),
    "",
    t("emails.accountExists.intro"),
    "",
    t("emails.accountExists.loginText", { url: loginUrl }),
    "",
    t("emails.accountExists.notYou"),
    "",
    t("emails.team"),
  ].join("\n");

  const html = renderEmailLayout({
    locale,
    preheader: t("emails.accountExists.preheader"),
    title: t("emails.accountExists.title"),
    bodyHtml: `
      <p style="margin:0 0 16px">${escapeHtml(t("emails.hello", { name: firstName }))}</p>
      <p style="margin:0 0 16px">${escapeHtml(t("emails.accountExists.intro"))}</p>`,
    cta: { label: t("emails.accountExists.button"), url: loginUrl },
    afterCtaHtml: `<p style="${panel}">🔒 ${escapeHtml(t("emails.accountExists.notYou"))}</p>`,
  });

  return { subject: t("emails.accountExists.subject"), text, html };
}

/** E-mail « mot de passe oublié » : bouton vers la page de choix d'un nouveau mot de passe. */
export function passwordResetEmail(params: {
  firstName: string;
  resetUrl: string;
  validMinutes: number;
  locale: Locale;
}): RenderedEmail {
  const { firstName, resetUrl, validMinutes, locale } = params;
  const t = translatorFor(locale);

  const text = [
    t("emails.hello", { name: firstName }),
    "",
    t("emails.passwordReset.intro"),
    "",
    resetUrl,
    "",
    t("emails.passwordReset.validity", { minutes: validMinutes }),
    "",
    t("emails.passwordReset.notYou"),
    "",
    t("emails.team"),
  ].join("\n");

  const html = renderEmailLayout({
    locale,
    preheader: t("emails.passwordReset.preheader"),
    title: t("emails.passwordReset.title"),
    bodyHtml: `
      <p style="margin:0 0 16px">${escapeHtml(t("emails.hello", { name: firstName }))}</p>
      <p style="margin:0 0 16px">${escapeHtml(t("emails.passwordReset.intro"))}</p>`,
    cta: { label: t("emails.passwordReset.button"), url: resetUrl },
    afterCtaHtml: `
      <p style="${panel}">⏱️ ${escapeHtml(t("emails.passwordReset.validity", { minutes: validMinutes }))}</p>
      <p style="margin:0 0 6px">${escapeHtml(t("emails.passwordReset.fallback"))}</p>
      <p dir="ltr" style="margin:0 0 16px;word-break:break-all;text-align:left"><a href="${escapeHtml(resetUrl)}" style="color:#b8862f">${escapeHtml(resetUrl)}</a></p>`,
    footerNote: t("emails.passwordReset.notYou"),
  });

  return { subject: t("emails.passwordReset.subject"), text, html };
}

/** Invitation d'un membre de l'équipe (manager, coach…) : bouton vers la page d'activation du compte. */
export function staffInvitationEmail(params: {
  roleLabel: string;
  inviteUrl: string;
  validDays: number;
  locale: Locale;
}): RenderedEmail {
  const { roleLabel, inviteUrl, validDays, locale } = params;
  const t = translatorFor(locale);

  const text = [
    t("emails.staffInvitation.hello"),
    "",
    t("emails.staffInvitation.intro", { role: roleLabel }),
    "",
    t("emails.staffInvitation.steps"),
    "",
    inviteUrl,
    "",
    t("emails.staffInvitation.validity", { days: validDays }),
    "",
    t("emails.staffInvitation.notYou"),
    "",
    t("emails.team"),
  ].join("\n");

  const html = renderEmailLayout({
    locale,
    preheader: t("emails.staffInvitation.preheader"),
    title: t("emails.staffInvitation.title"),
    bodyHtml: `
      <p style="margin:0 0 16px">${escapeHtml(t("emails.staffInvitation.hello"))}</p>
      <p style="margin:0 0 16px">${escapeHtml(t("emails.staffInvitation.intro", { role: roleLabel }))}</p>
      <p style="margin:0 0 16px">${escapeHtml(t("emails.staffInvitation.steps"))}</p>`,
    cta: { label: t("emails.staffInvitation.button"), url: inviteUrl },
    afterCtaHtml: `
      <p style="${panel}">⏱️ ${escapeHtml(t("emails.staffInvitation.validity", { days: validDays }))}</p>
      <p style="margin:0 0 6px">${escapeHtml(t("emails.passwordReset.fallback"))}</p>
      <p dir="ltr" style="margin:0 0 16px;word-break:break-all;text-align:left"><a href="${escapeHtml(inviteUrl)}" style="color:#b8862f">${escapeHtml(inviteUrl)}</a></p>`,
    footerNote: t("emails.staffInvitation.notYou"),
  });

  return { subject: t("emails.staffInvitation.subject"), text, html };
}
