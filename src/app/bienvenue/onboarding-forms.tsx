"use client";

import { useActionState } from "react";
import { useTranslations } from "next-intl";
import {
  completeStaffInvitationAction,
  saveStaffProfileAction,
  type StaffPasswordState,
  type StaffProfileState,
} from "@/app/actions/onboarding";
import { FieldError, FormMessage, fieldA11y } from "@/components/form-feedback";
import { PASSWORD_MAX_LENGTH, PASSWORD_MIN_LENGTH } from "@/lib/validation/constants";

const idleProfile: StaffProfileState = { status: "idle" };
const idlePassword: StaffPasswordState = { status: "idle" };

type ProfileDefaults = { firstName: string; lastName: string; phone: string; city: string };

/** Étape 1 : informations personnelles, toutes obligatoires. */
export function StaffProfileForm({ token, defaults }: { token: string; defaults: ProfileDefaults }) {
  const [state, formAction, pending] = useActionState(saveStaffProfileAction, idleProfile);
  const t = useTranslations("profile");
  const tAuth = useTranslations("auth");
  const errors = state.fieldErrors ?? {};
  const values = { ...defaults, ...state.values };

  const fields = [
    { name: "firstName", label: t("firstName"), autoComplete: "given-name", maxLength: 80, type: "text" },
    { name: "lastName", label: t("lastName"), autoComplete: "family-name", maxLength: 80, type: "text" },
    { name: "phone", label: t("phone"), autoComplete: "tel", maxLength: 25, type: "tel", placeholder: tAuth("phonePlaceholder") },
    { name: "city", label: t("city"), autoComplete: "address-level2", maxLength: 120, type: "text", placeholder: tAuth("cityPlaceholder") },
  ] as const;

  return (
    <div className="space-y-4">
      <FormMessage state={state} />
      <form action={formAction} className="grid gap-4 sm:grid-cols-2">
        <input type="hidden" name="token" value={token} />
        {fields.map((field) => (
          <div key={field.name}>
            <label className="label" htmlFor={field.name}>
              {field.label} *
            </label>
            <input
              id={field.name}
              name={field.name}
              type={field.type}
              required
              maxLength={field.maxLength}
              autoComplete={field.autoComplete}
              placeholder={"placeholder" in field ? field.placeholder : undefined}
              defaultValue={values[field.name]}
              dir={field.name === "phone" ? "ltr" : undefined}
              className="input"
              {...fieldA11y(field.name, errors[field.name])}
            />
            <FieldError id={`${field.name}-error`} errors={errors[field.name]} />
          </div>
        ))}
        <div className="sm:col-span-2">
          <button className="btn btn-primary w-full" type="submit" disabled={pending}>
            {pending ? tAuth("onboarding.saving") : tAuth("onboarding.next")}
          </button>
        </div>
      </form>
    </div>
  );
}

/** Étape 2 : choix du mot de passe ; le compte est ensuite activé et la personne connectée. */
export function StaffPasswordForm({ token }: { token: string }) {
  const [state, formAction, pending] = useActionState(completeStaffInvitationAction, idlePassword);
  const t = useTranslations("auth");
  const errors = state.fieldErrors ?? {};

  return (
    <div className="space-y-4">
      <FormMessage state={state} />
      <form action={formAction} className="space-y-4">
        <input type="hidden" name="token" value={token} />
        {(["password", "confirm"] as const).map((name) => (
          <div key={name}>
            <label className="label" htmlFor={name}>
              {name === "password" ? t("onboarding.password") : t("reset.confirm")}
            </label>
            <input
              id={name}
              name={name}
              type="password"
              required
              minLength={PASSWORD_MIN_LENGTH}
              maxLength={PASSWORD_MAX_LENGTH}
              autoComplete="new-password"
              className="input"
              {...fieldA11y(name, errors[name])}
            />
            <FieldError id={`${name}-error`} errors={errors[name]} />
          </div>
        ))}
        <p className="text-xs text-zinc-500">🔒 {t("passwordHint", { min: PASSWORD_MIN_LENGTH })}</p>
        <button className="btn btn-primary w-full" type="submit" disabled={pending}>
          {pending ? t("onboarding.activating") : t("onboarding.activate")}
        </button>
      </form>
    </div>
  );
}
