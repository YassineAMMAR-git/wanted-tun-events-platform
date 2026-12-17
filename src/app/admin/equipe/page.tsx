import { asc, inArray } from "drizzle-orm";
import { getLocale, getTranslations } from "next-intl/server";
import { db } from "@/db";
import {
  ACTIVITY_TRANSLATABLE,
  CATEGORY_TRANSLATABLE,
  STAFF_ROLES,
  activities,
  categories,
  coachScopes,
  staffInvitations,
  users,
  type StaffRole,
} from "@/db/schema";
import {
  changeStaffRoleAction,
  inviteStaffAction,
  removeStaffAction,
  resendStaffInvitationAction,
  saveCoachScopeAction,
} from "@/app/actions/admin";
import { requireBackOffice } from "@/lib/auth";
import { formatDate, isPast } from "@/lib/format";
import { localize } from "@/lib/i18n/content";
import { Card, SectionTitle } from "@/components/ui";
import { Flash } from "@/components/flash";

export const dynamic = "force-dynamic";

const ROLE_BADGES: Record<StaffRole, string> = {
  admin: "border-violet-200 bg-violet-50 text-violet-700",
  manager: "border-sky-200 bg-sky-50 text-sky-700",
  coach: "border-emerald-200 bg-emerald-50 text-emerald-700",
};

/**
 * Équipe : invitation des managers et des coachs (et des administrateurs, par un administrateur),
 * changement de rôle, retrait, et périmètre de chaque coach (catégories et activités qu'il gère).
 */
export default async function AdminTeamPage({ searchParams }: { searchParams: Promise<{ ok?: string; erreur?: string }> }) {
  const viewer = await requireBackOffice();
  const { ok, erreur } = await searchParams;
  const [locale, t, tStatus, tCommon] = await Promise.all([
    getLocale(),
    getTranslations("admin.team"),
    getTranslations("status"),
    getTranslations("common"),
  ]);

  const members = await db
    .select()
    .from(users)
    .where(inArray(users.role, [...STAFF_ROLES]))
    .orderBy(asc(users.role), asc(users.lastName), asc(users.email));
  const memberIds = members.map((member) => member.id);
  const [invitations, scopes, categoryRows, activityRows] = await Promise.all([
    memberIds.length ? db.select().from(staffInvitations).where(inArray(staffInvitations.userId, memberIds)) : Promise.resolve([]),
    memberIds.length ? db.select().from(coachScopes).where(inArray(coachScopes.userId, memberIds)) : Promise.resolve([]),
    db.select().from(categories).orderBy(asc(categories.position), asc(categories.name)),
    db.select().from(activities).orderBy(asc(activities.name)),
  ]);
  const invitationOf = new Map(invitations.map((row) => [row.userId, row]));
  const categoryName = (row: (typeof categoryRows)[number]) => localize(row, locale, CATEGORY_TRANSLATABLE).name;
  const activityName = (row: (typeof activityRows)[number]) => localize(row, locale, ACTIVITY_TRANSLATABLE).name;
  const assignableRoles = STAFF_ROLES.filter((role) => role !== "admin" || viewer.role === "admin");

  return (
    <div className="space-y-6">
      <Flash ok={ok} erreur={erreur} />
      <SectionTitle eyebrow={t("eyebrow")} title={t("title")} subtitle={t("subtitle")} />

      <Card>
        <h2 className="text-base font-bold text-zinc-900">{t("inviteTitle")}</h2>
        <p className="mt-1 text-sm text-zinc-600">{t("inviteHint")}</p>
        <form action={inviteStaffAction} className="mt-4 flex flex-col gap-3 sm:flex-row sm:items-end">
          <div className="sm:w-48">
            <label className="label" htmlFor="invite-role">
              {t("role")}
            </label>
            <select id="invite-role" name="role" className="select" defaultValue="coach">
              {assignableRoles.map((role) => (
                <option key={role} value={role}>
                  {tStatus(`role.${role}`)}
                </option>
              ))}
            </select>
          </div>
          <div className="flex-1">
            <label className="label" htmlFor="invite-email">
              {t("email")}
            </label>
            <input id="invite-email" name="email" type="email" required maxLength={180} className="input" dir="ltr" />
          </div>
          <button className="btn btn-primary" type="submit">
            {t("inviteSubmit")}
          </button>
        </form>
        <ul className="mt-4 space-y-1 text-xs text-zinc-500">
          <li>• {t("roleHintManager")}</li>
          <li>• {t("roleHintCoach")}</li>
        </ul>
      </Card>

      <section className="space-y-4">
        {members.map((member) => {
          const role = member.role as StaffRole;
          const invitation = invitationOf.get(member.id);
          const isSelf = member.id === viewer.id;
          // Un manager ne modifie pas un administrateur.
          const editable = !isSelf && (role !== "admin" || viewer.role === "admin");
          const memberScopes = scopes.filter((scope) => scope.userId === member.id);
          const scopedCategories = new Set(memberScopes.flatMap((scope) => (scope.categoryId ? [scope.categoryId] : [])));
          const scopedActivities = new Set(memberScopes.flatMap((scope) => (scope.activityId ? [scope.activityId] : [])));
          const scopeLabels = [
            ...categoryRows.filter((row) => scopedCategories.has(row.id)).map((row) => t("scopeWholeCategory", { name: categoryName(row) ?? "" })),
            ...activityRows.filter((row) => scopedActivities.has(row.id)).map((row) => activityName(row) ?? ""),
          ];
          const name = `${member.firstName} ${member.lastName}`.trim();

          return (
            <Card key={member.id}>
              <div id={`membre-${member.id}`} className="scroll-mt-24 flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
                <div>
                  <p className="font-semibold text-zinc-900">
                    {name || t("unnamed")} {isSelf ? <span className="text-xs font-normal text-zinc-500">{t("you")}</span> : null}
                  </p>
                  <p className="text-sm text-zinc-600" dir="ltr">
                    {member.email}
                  </p>
                  {member.phone ? (
                    <p className="text-xs text-zinc-500" dir="ltr">
                      {member.phone}
                    </p>
                  ) : null}
                  <div className="mt-2 flex flex-wrap items-center gap-2">
                    <span className={`badge ${ROLE_BADGES[role]}`}>{tStatus(`role.${role}`)}</span>
                    {invitation ? (
                      <span className="badge border-amber-200 bg-amber-50 text-gold-dark">
                        {isPast(invitation.expiresAt)
                          ? t("invitationExpired", { date: formatDate(invitation.expiresAt, locale) })
                          : invitation.profileCompletedAt
                            ? t("invitationPassword")
                            : t("invitationPending", { date: formatDate(invitation.createdAt, locale) })}
                      </span>
                    ) : (
                      <span className="badge border-emerald-200 bg-emerald-50 text-emerald-700">{t("active")}</span>
                    )}
                  </div>
                </div>

                {editable ? (
                  <div className="flex flex-wrap items-end gap-2">
                    <form action={changeStaffRoleAction} className="flex items-end gap-2">
                      <input type="hidden" name="id" value={member.id} />
                      <div>
                        <label className="label" htmlFor={`role-${member.id}`}>
                          {t("role")}
                        </label>
                        <select id={`role-${member.id}`} name="role" defaultValue={role} className="select">
                          {assignableRoles.map((option) => (
                            <option key={option} value={option}>
                              {tStatus(`role.${option}`)}
                            </option>
                          ))}
                        </select>
                      </div>
                      <button className="btn btn-ghost btn-sm" type="submit">
                        {t("changeRole")}
                      </button>
                    </form>
                    {invitation ? (
                      <form action={resendStaffInvitationAction}>
                        <input type="hidden" name="id" value={member.id} />
                        <button className="btn btn-ghost btn-sm" type="submit">
                          ✉️ {t("resend")}
                        </button>
                      </form>
                    ) : null}
                    <form action={removeStaffAction}>
                      <input type="hidden" name="id" value={member.id} />
                      <button className="btn btn-danger btn-sm" type="submit" title={invitation ? t("removeInvitedHint") : t("removeHint")}>
                        {invitation ? t("cancelInvitation") : t("remove")}
                      </button>
                    </form>
                  </div>
                ) : null}
              </div>

              {role === "coach" ? (
                <div className="mt-4 border-t border-zinc-200 pt-4">
                  <p className="text-sm font-semibold text-zinc-800">{t("scopeTitle")}</p>
                  <p className="mt-1 text-sm text-zinc-600">
                    {scopeLabels.length > 0 ? scopeLabels.join(" · ") : <span className="text-rose-700">{t("scopeEmpty")}</span>}
                  </p>
                  {editable ? (
                    <details className="mt-3">
                      <summary className="cursor-pointer text-sm font-semibold text-gold-dark">{t("scopeEdit")}</summary>
                      <form action={saveCoachScopeAction} className="mt-3 space-y-4">
                        <input type="hidden" name="id" value={member.id} />
                        <p className="text-xs text-zinc-500">{t("scopeHint")}</p>
                        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
                          {categoryRows.map((category) => {
                            const categoryActivities = activityRows.filter((row) => row.categoryId === category.id);
                            return (
                              <fieldset key={category.id} className="rounded-xl border border-zinc-200 p-3">
                                <legend className="px-1 text-sm font-semibold text-zinc-900">
                                  {category.emoji} {categoryName(category)}
                                </legend>
                                <label className="flex items-center gap-2 text-sm text-zinc-800">
                                  <input
                                    type="checkbox"
                                    name="categoryId"
                                    value={category.id}
                                    defaultChecked={scopedCategories.has(category.id)}
                                  />
                                  {t("scopeAllActivities")}
                                </label>
                                <ul className="mt-2 space-y-1 border-s border-zinc-200 ps-3">
                                  {categoryActivities.map((activity) => (
                                    <li key={activity.id}>
                                      <label className="flex items-center gap-2 text-sm text-zinc-700">
                                        <input
                                          type="checkbox"
                                          name="activityId"
                                          value={activity.id}
                                          defaultChecked={scopedActivities.has(activity.id)}
                                        />
                                        {activityName(activity)}
                                      </label>
                                    </li>
                                  ))}
                                  {categoryActivities.length === 0 ? (
                                    <li className="text-xs text-zinc-500">{t("scopeNoActivity")}</li>
                                  ) : null}
                                </ul>
                              </fieldset>
                            );
                          })}
                        </div>
                        <button className="btn btn-primary btn-sm" type="submit">
                          {tCommon("save")}
                        </button>
                      </form>
                    </details>
                  ) : null}
                </div>
              ) : null}
            </Card>
          );
        })}
      </section>
    </div>
  );
}
