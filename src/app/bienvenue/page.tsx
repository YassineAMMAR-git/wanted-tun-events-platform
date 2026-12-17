import Link from "next/link";
import type { Metadata } from "next";
import { getTranslations } from "next-intl/server";
import { readInvitation } from "@/lib/auth";
import { Card } from "@/components/ui";
import { StaffPasswordForm, StaffProfileForm } from "@/app/bienvenue/onboarding-forms";

export const dynamic = "force-dynamic";

// L'adresse contient le lien secret : elle ne doit être ni indexée ni transmise à un autre site.
export const metadata: Metadata = { robots: { index: false, follow: false }, referrer: "no-referrer" };

/**
 * Activation d'un compte de l'équipe (manager, coach…) depuis le lien d'invitation :
 * étape 1, informations personnelles (obligatoires) ; étape 2, mot de passe.
 */
export default async function StaffWelcomePage({
  searchParams,
}: {
  searchParams: Promise<{ token?: string; etape?: string }>;
}) {
  const { token = "", etape } = await searchParams;
  const [t, tStatus, invitation] = await Promise.all([
    getTranslations("auth.onboarding"),
    getTranslations("status"),
    readInvitation(token),
  ]);

  if (invitation.state !== "valid") {
    return (
      <div className="mx-auto max-w-md space-y-5">
        <div className="text-center">
          <p className="eyebrow">{t("eyebrow")}</p>
          <h1 className="mt-1.5 text-2xl font-black text-zinc-900">{t("title")}</h1>
        </div>
        <Card>
          <div className="space-y-4">
            <div role="alert" className="rounded-xl border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-700">
              ⚠️ {invitation.state === "expired" ? t("expired") : t("invalid")}
            </div>
            <p className="text-sm text-zinc-600">{t("askAgain")}</p>
            <Link href="/connexion" className="btn btn-ghost w-full">
              {t("toLogin")}
            </Link>
          </div>
        </Card>
      </div>
    );
  }

  const { user } = invitation;
  const passwordStep = invitation.invitation.profileCompletedAt !== null && etape !== "informations";
  const steps = [t("stepProfile"), t("stepPassword")];

  return (
    <div className="mx-auto max-w-xl space-y-5">
      <div className="text-center">
        <p className="eyebrow">{t("eyebrow")}</p>
        <h1 className="mt-1.5 text-2xl font-black text-zinc-900">{t("title")}</h1>
        <p className="mt-2 text-sm text-zinc-600">
          {t("intro", { role: tStatus(`role.${user.role}`), email: user.email })}
        </p>
      </div>

      <ol className="flex justify-center gap-2 text-xs font-semibold">
        {steps.map((label, index) => {
          const current = (index === 1) === passwordStep;
          return (
            <li
              key={label}
              aria-current={current ? "step" : undefined}
              className={`rounded-full border px-3 py-1 ${current ? "border-amber-300 bg-amber-50 text-gold-dark" : "border-zinc-200 text-zinc-500"}`}
            >
              {index + 1}. {label}
            </li>
          );
        })}
      </ol>

      <Card>
        {passwordStep ? (
          <div className="space-y-4">
            <p className="text-sm text-zinc-600">{t("passwordIntro")}</p>
            <StaffPasswordForm token={token} />
            <Link
              href={`/bienvenue?token=${encodeURIComponent(token)}&etape=informations`}
              className="block text-center text-xs font-semibold text-gold-dark hover:underline"
            >
              {t("editProfile")}
            </Link>
          </div>
        ) : (
          <div className="space-y-4">
            <p className="text-sm text-zinc-600">{t("profileIntro")}</p>
            <StaffProfileForm
              token={token}
              defaults={{
                firstName: user.firstName,
                lastName: user.lastName,
                phone: user.phone ?? "",
                city: user.city ?? "",
              }}
            />
          </div>
        )}
      </Card>
    </div>
  );
}
