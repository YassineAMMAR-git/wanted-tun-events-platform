import { closeConfirmations } from "@/lib/subscriptions";
import Link from "next/link";
import { and, asc, desc, eq, gte, ilike, inArray, lt, lte, or, sql, type SQL } from "drizzle-orm";
import { getLocale, getTranslations } from "next-intl/server";
import { db } from "@/db";
import { ACTIVITY_TRANSLATABLE, CATEGORY_TRANSLATABLE, SESSION_TRANSLATABLE, activities, categories, sessions } from "@/db/schema";
import { SESSION_STATUS_STYLES, formatDate, formatPrice, formatDuration, formatTime, isPast, parseParisDateTime, sessionDisplayStatus } from "@/lib/format";
import { localize } from "@/lib/i18n/content";
import { Card, SectionTitle, Stat } from "@/components/ui";
import { FilterBar, FilterDate, FilterSelect, FilterText } from "@/components/filter-bar";
import { Flash } from "@/components/flash";
import { createSessionAction, deleteSessionDocumentAction } from "@/app/actions/admin";
import { canManage, canSeeRevenue, managedActivityIds, requireStaff } from "@/lib/auth";
import { formatFileSize, listSessionDocuments } from "@/lib/session-documents";
import { SessionDocumentsCell } from "@/app/admin/_components/session-documents-cell";

export const dynamic = "force-dynamic";

/**
 * Chiffre d'affaires d'une séance, en centimes : la part de chaque inscrit payant.
 *  - billet : son prix entier ;
 *  - abonnement : son prix divisé par le nombre de séances du pack (4 séances à 100 € → 25 € par séance).
 *  - ajout manuel hors abonnement : le montant saisi à l'ajout (prix de l'activité par défaut, 0 si offert).
 * Une absence compte quand même (la séance est décomptée du pack). Ne comptent pas : une séance annulée ou
 * reportée, un abonnement jamais payé. Un abonnement ajouté par l'administration compte au prix de sa formule.
 */
const SESSION_REVENUE = sql<number>`coalesce((
  select round(sum(
    case when sub.kind = 'ticket' then coalesce(sub.amount_cents, act.price_cents)::numeric
    else coalesce(sub.amount_cents, p.price_cents, 0)::numeric / greatest(sub.sessions_included, 1) end
  ))
  from attendances a
  join subscriptions sub on sub.id = a.subscription_id
  join activities act on act.id = sub.activity_id
  left join plans p on p.id = sub.plan_id
  where a.session_id = ${sessions.id}
    and ${sessions.status} = 'scheduled'
    and sub.payment_status = 'paid'
), 0)::int + coalesce((
  select sum(m.amount_cents) from attendances m
  where m.session_id = ${sessions.id} and m.subscription_id is null and ${sessions.status} = 'scheduled'
), 0)::int`;

export default async function AdminSessionsPage({
  searchParams,
}: {
  searchParams: Promise<{
    ok?: string;
    erreur?: string;
    vue?: string;
    q?: string;
    activite?: string;
    statut?: string;
    du?: string;
    au?: string;
    tri?: string;
  }>;
}) {
  const { ok, erreur, vue, q, activite, statut, du, au, tri } = await searchParams;
  // Coach : seulement les séances des activités de son périmètre, sans chiffre d'affaires.
  const viewer = await requireStaff();
  const fullAccess = canManage(viewer);
  const showRevenue = canSeeRevenue(viewer);
  const scopeIds = await managedActivityIds(viewer);
  const scope = vue === "passees" ? "past" : vue === "toutes" ? "all" : "upcoming";
  const [locale, t, tCommon, tStatus] = await Promise.all([
    getLocale(),
    getTranslations("admin.sessions"),
    getTranslations("common"),
    getTranslations("status"),
  ]);
  const tActivity = await getTranslations("admin.activityDetail");

  // Présences clôturées 48 h avant la séance : les compteurs affichés sont à jour.
  await closeConfirmations();

  const search = q?.trim().slice(0, 100);
  const conditions: SQL[] =
    scope === "past" ? [lt(sessions.startsAt, new Date())] : scope === "all" ? [] : [gte(sessions.startsAt, new Date())];
  if (scopeIds !== null) conditions.push(scopeIds.length > 0 ? inArray(sessions.activityId, scopeIds) : sql`false`);

  if (search) {
    const like = `%${search}%`;
    conditions.push(or(ilike(sessions.title, like), ilike(sessions.location, like), ilike(activities.name, like))!);
  }
  if (activite) conditions.push(eq(sessions.activityId, Number(activite)));
  // « Terminée » n'est pas stocké : c'est une séance programmée dont la date est passée.
  if (statut === "done") conditions.push(eq(sessions.status, "scheduled"), lt(sessions.startsAt, new Date()));
  else if (statut === "scheduled") conditions.push(eq(sessions.status, "scheduled"), gte(sessions.startsAt, new Date()));
  else if (statut) conditions.push(eq(sessions.status, statut));
  // Les bornes sont interprétées en heure de Paris, comme le reste des dates de l'application.
  const from = du ? parseParisDateTime(`${du}T00:00`) : null;
  const to = au ? parseParisDateTime(`${au}T23:59`) : null;
  if (from) conditions.push(gte(sessions.startsAt, from));
  if (to) conditions.push(lte(sessions.startsAt, to));

  const order = tri === "recent" ? [desc(sessions.startsAt)] : [asc(sessions.startsAt)];

  const activityList = (await db.select().from(activities).orderBy(asc(activities.name))).filter(
    (row) => scopeIds === null || scopeIds.includes(row.id),
  );

  const rows = await db
    .select({
      session: sessions,
      activity: activities,
      category: categories,
      total: sql<number>`(select count(*) from attendances a where a.session_id = ${sessions.id})::int`,
      confirmed: sql<number>`(select count(*) from attendances a where a.session_id = ${sessions.id} and a.status = 'confirmed')::int`,
      declined: sql<number>`(select count(*) from attendances a where a.session_id = ${sessions.id} and a.status = 'declined')::int`,
      revenueCents: showRevenue ? SESSION_REVENUE : sql<number>`0`,
    })
    .from(sessions)
    .innerJoin(activities, eq(activities.id, sessions.activityId))
    .innerJoin(categories, eq(categories.id, activities.categoryId))
    .where(conditions.length > 0 ? and(...conditions) : undefined)
    .orderBy(...order);

  const documents = await listSessionDocuments(rows.map((row) => row.session.id));
  const filtered = Boolean(search || activite || statut || du || au || tri);

  /** Page actuelle (vue et filtres) : on y revient après l'ajout ou la suppression d'un document. */
  const currentParams = new URLSearchParams();
  for (const [key, value] of Object.entries({ vue, q: search, activite, statut, du, au, tri })) {
    if (value) currentParams.set(key, value);
  }
  const returnTo = `/admin/seances${currentParams.size > 0 ? `?${currentParams.toString()}` : ""}`;

  /** Conserve les filtres courants quand on change d'onglet de vue. */
  const viewHref = (view: string) => {
    const params = new URLSearchParams();
    params.set("vue", view);
    for (const [key, value] of Object.entries({ q: search, activite, statut, du, au, tri })) {
      if (value) params.set(key, value);
    }
    return `/admin/seances?${params.toString()}`;
  };

  const totals = rows.reduce(
    (acc, row) => ({
      participants: acc.participants + row.total,
      confirmed: acc.confirmed + row.confirmed,
      declined: acc.declined + row.declined,
      revenueCents: acc.revenueCents + row.revenueCents,
    }),
    { participants: 0, confirmed: 0, declined: 0, revenueCents: 0 },
  );

  const views = [
    { key: "upcoming", scope: "upcoming", label: t("viewUpcoming") },
    { key: "passees", scope: "past", label: t("viewPast") },
    { key: "toutes", scope: "all", label: t("viewAll") },
  ];

  return (
    <div className="space-y-6">
      <Flash ok={ok} erreur={erreur} />

      <SectionTitle eyebrow={t("eyebrow")} title={t("title")} subtitle={t("subtitle")} />

      <section className={`grid gap-4 sm:grid-cols-2 ${showRevenue ? "lg:grid-cols-5" : "lg:grid-cols-4"}`}>
        <Stat label={t("statShown")} value={rows.length} />
        <Stat label={t("statParticipants")} value={totals.participants} />
        <Stat label={t("statConfirmed")} value={totals.confirmed} />
        <Stat label={t("statDeclined")} value={totals.declined} />
        {showRevenue ? (
          <Stat label={t("statRevenue")} value={formatPrice(totals.revenueCents, locale)} hint={t("statRevenueHint")} />
        ) : null}
      </section>

      {scopeIds !== null && scopeIds.length === 0 ? (
        <p role="note" className="rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-gold-dark">
          {t("noScope")}
        </p>
      ) : (
        <details className="card p-5" open={!fullAccess && rows.length === 0}>
          <summary className="cursor-pointer text-base font-bold text-zinc-900">➕ {t("newSessionTitle")}</summary>
          <p className="mt-1 text-sm text-zinc-600">{t("newSessionHint")}</p>
          <form action={createSessionAction} className="mt-4 grid gap-3 sm:grid-cols-2 lg:grid-cols-5">
            <input type="hidden" name="redirectTo" value="sessions" />
            <div className="lg:col-span-2">
              <label className="label" htmlFor="new-activity">
                {t("filterActivity")}
              </label>
              <select id="new-activity" name="activityId" required className="select">
                {activityList.map((row) => (
                  <option key={row.id} value={row.id}>
                    {localize(row, locale, ACTIVITY_TRANSLATABLE).name}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label className="label" htmlFor="new-startsAt">
                {tActivity("dateTime")}
              </label>
              <input id="new-startsAt" name="startsAt" type="datetime-local" required className="input" />
            </div>
            <div>
              <label className="label" htmlFor="new-duration">
                {tActivity("durationShort")}
              </label>
              <input id="new-duration" name="durationHours" type="number" min={0.25} step="any" defaultValue={1.5} className="input" />
            </div>
            <div>
              <label className="label" htmlFor="new-location">
                {tActivity("location")}
              </label>
              <input id="new-location" name="location" maxLength={240} className="input" />
            </div>
            <div className="sm:col-span-2 lg:col-span-5">
              <label className="label" htmlFor="new-title">
                {tActivity("title")}
              </label>
              <input id="new-title" name="title" maxLength={180} className="input" />
            </div>
            <div className="sm:col-span-2 lg:col-span-5">
              <button className="btn btn-primary btn-sm" type="submit">
                {t("newSessionSubmit")}
              </button>
            </div>
          </form>
        </details>
      )}

      <div className="flex flex-wrap gap-2">
        {views.map((option) => (
          <Link
            key={option.key}
            href={viewHref(option.key)}
            className={`btn btn-sm ${scope === option.scope ? "btn-primary" : "btn-ghost"}`}
          >
            {option.label}
          </Link>
        ))}
      </div>

      <FilterBar action="/admin/seances" active={filtered} submitLabel={tCommon("search")} resetLabel={tCommon("reset")}>
        {/* La vue courante suit le formulaire : filtrer ne renvoie pas sur « à venir ». */}
        <input type="hidden" name="vue" value={vue ?? ""} />
        <FilterText name="q" label={tCommon("search")} defaultValue={search} placeholder={t("searchPlaceholder")} />
        <FilterSelect
          name="activite"
          label={t("filterActivity")}
          defaultValue={activite}
          placeholder={tCommon("all")}
          options={activityList.map((row) => ({
            value: String(row.id),
            label: localize(row, locale, ACTIVITY_TRANSLATABLE).name ?? "",
          }))}
        />
        <FilterSelect
          name="statut"
          label={t("filterStatus")}
          defaultValue={statut}
          placeholder={tCommon("all")}
          options={(["scheduled", "cancelled", "postponed", "done"] as const).map((value) => ({
            value,
            label: tStatus(`session.${value}`),
          }))}
        />
        <FilterSelect
          name="tri"
          label={tCommon("sortBy")}
          defaultValue={tri}
          options={[
            { value: "", label: t("sortSoonest") },
            { value: "recent", label: t("sortLatest") },
          ]}
        />
        <FilterDate name="du" label={t("filterFrom")} defaultValue={du} />
        <FilterDate name="au" label={t("filterTo")} defaultValue={au} />
      </FilterBar>

      <p className="text-sm text-zinc-600">{t("resultCount", { count: rows.length })}</p>

      <div className="card scroll-x">
        <table className="data">
          <thead>
            <tr>
              <th>{t("colDate")}</th>
              <th>{t("colSession")}</th>
              <th className="text-center">{t("colRegistered")}</th>
              <th>{t("colStatus")}</th>
              {showRevenue ? <th>{t("colRevenue")}</th> : null}
              <th>{t("colDocuments")}</th>
              <th>{t("participants")}</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => {
              const session = localize(row.session, locale, SESSION_TRANSLATABLE);
              const past = isPast(session.startsAt);
              const status = sessionDisplayStatus(session);
              const pending = Math.max(row.total - row.confirmed - row.declined, 0);
              return (
                <tr key={session.id} id={`seance-${session.id}`} className="scroll-mt-24 align-top">
                  <td className="whitespace-nowrap">
                    <span className={`font-semibold ${past ? "text-zinc-600" : "text-emerald-700"}`}>
                      {past ? "⚪" : "🟢"} {formatDate(session.startsAt, locale)}
                    </span>
                    <span className="block text-xs text-zinc-500">
                      {formatTime(session.startsAt, locale)} · {formatDuration(session.durationMinutes, locale)}
                    </span>
                  </td>
                  <td className="min-w-44 max-w-64">
                    {fullAccess ? (
                      <Link
                        href={`/admin/activites/${row.activity.id}`}
                        className="font-semibold text-zinc-900 hover:text-gold-dark"
                      >
                        {localize(row.activity, locale, ACTIVITY_TRANSLATABLE).name}
                      </Link>
                    ) : (
                      <span className="font-semibold text-zinc-900">{localize(row.activity, locale, ACTIVITY_TRANSLATABLE).name}</span>
                    )}
                    <span className="block text-xs text-zinc-500">
                      {localize(row.category, locale, CATEGORY_TRANSLATABLE).name}
                      {session.title ? ` · ${session.title}` : ""}
                    </span>
                    {session.location ? (
                      <span className="block truncate text-xs text-zinc-500" title={session.location}>
                        📍 {session.location}
                      </span>
                    ) : null}
                  </td>
                  <td className="whitespace-nowrap text-center">
                    <span className="block text-xs" dir="ltr">
                      <span className="text-emerald-700">🟢 {row.confirmed}</span>{" "}
                      <span className="text-gold-dark">🟠 {pending}</span>{" "}
                      <span className="text-rose-700">🔴 {row.declined}</span>
                    </span>
                    <span className="mt-0.5 block text-[0.7rem] text-zinc-500">{t("registeredTotal", { count: row.total })}</span>
                  </td>
                  <td className="whitespace-nowrap">
                    <span className={`badge ${SESSION_STATUS_STYLES[status]}`}>{tStatus(`session.${status}`)}</span>
                  </td>
                  {showRevenue ? (
                    <td className="whitespace-nowrap font-semibold text-zinc-900">
                      {session.status === "scheduled" ? formatPrice(row.revenueCents, locale) : tCommon("none")}
                    </td>
                  ) : null}
                  <td>
                    <SessionDocumentsCell
                      sessionId={session.id}
                      returnTo={returnTo}
                      deleteAction={deleteSessionDocumentAction}
                      documents={(documents.get(session.id) ?? []).map((doc) => ({
                        id: doc.id,
                        fileName: doc.fileName,
                        sizeLabel: formatFileSize(doc.size, locale),
                      }))}
                    />
                  </td>
                  <td>
                    <Link href={`/admin/seances/${session.id}`} className="btn btn-ghost btn-sm whitespace-nowrap">
                      👥 {t("viewParticipants")}
                    </Link>
                  </td>
                </tr>
              );
            })}
            {rows.length === 0 ? (
              <tr>
                <td colSpan={showRevenue ? 7 : 6} className="text-center text-zinc-500">
                  {t("empty")}
                </td>
              </tr>
            ) : null}
          </tbody>
        </table>
      </div>

      <Card>
        <p className="text-sm text-zinc-600">{t("tip")}</p>
      </Card>
    </div>
  );
}
