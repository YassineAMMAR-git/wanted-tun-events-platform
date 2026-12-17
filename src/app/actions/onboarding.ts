"use server";

import { redirect } from "next/navigation";
import { getLocale } from "next-intl/server";
import { completeInvitation, createSession, saveInvitationProfile, staffHome } from "@/lib/auth";
import {
  RESET_PASSWORD_FIELDS,
  STAFF_PROFILE_FIELDS,
  resetPasswordSchema,
  staffProfileSchema,
} from "@/lib/validation/account";
import { type FormState, readFields, validationErrorState } from "@/lib/validation/form";

/*
 * Activation d'un compte de l'équipe depuis le lien d'invitation (page /bienvenue) :
 * étape 1, informations personnelles ; étape 2, mot de passe. Voir src/lib/auth/staff-invitation.ts.
 */

type ProfileField = (typeof STAFF_PROFILE_FIELDS)[number];
export type StaffProfileState = FormState<ProfileField>;

const linkMessage = (state: "invalid" | "expired") => (state === "expired" ? "auth.onboarding.expired" : "auth.onboarding.invalid");

export async function saveStaffProfileAction(_previous: StaffProfileState, formData: FormData): Promise<StaffProfileState> {
  const raw = readFields(formData, STAFF_PROFILE_FIELDS);
  const parsed = staffProfileSchema.safeParse(raw);
  if (!parsed.success) return validationErrorState(parsed.error, raw, ["token"]);

  const { token, ...data } = parsed.data;
  const result = await saveInvitationProfile(token, data);
  if (result !== "saved") return { status: "error", message: linkMessage(result) };
  redirect(`/bienvenue?token=${encodeURIComponent(token)}&etape=mot-de-passe`);
}

type PasswordField = (typeof RESET_PASSWORD_FIELDS)[number];
export type StaffPasswordState = FormState<PasswordField>;

export async function completeStaffInvitationAction(_previous: StaffPasswordState, formData: FormData): Promise<StaffPasswordState> {
  const raw = readFields(formData, RESET_PASSWORD_FIELDS);
  const parsed = resetPasswordSchema.safeParse(raw);
  if (!parsed.success) return validationErrorState(parsed.error, raw, ["token", "password", "confirm"]);

  const { token, password } = parsed.data;
  const outcome = await completeInvitation(token, password, await getLocale());
  if (outcome.result === "profileMissing") redirect(`/bienvenue?token=${encodeURIComponent(token)}&etape=informations`);
  if (outcome.result !== "activated") return { status: "error", message: linkMessage(outcome.result) };

  // Compte activé : connexion directe à l'interface de gestion, selon le rôle.
  await createSession(outcome.user);
  redirect(staffHome(outcome.user));
}
