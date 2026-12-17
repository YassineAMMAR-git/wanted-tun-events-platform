import { requireBackOffice } from "@/lib/auth";
import { getLocale, getTranslations } from "next-intl/server";
import { runRemindersAction, toggleRuleAction, updateRuleAction } from "@/app/actions/admin";
import { getNotificationCounts, getNotificationRules, getNotifications } from "@/lib/queries";
import { ATTENDANCE_STATUS, ATTENDANCE_STATUSES, formatDate, formatTime } from "@/lib/format";
import { Card, SectionTitle, Stat } from "@/components/ui";
import { Flash } from "@/components/flash";
import { Pagination, readPage } from "@/components/pagination";

export const dynamic = "force-dynamic";

const NOTIFICATION_TYPES = [
  "reminder_j5",
  "reminder_j4",
  "reminder_j3",
  "reminder_48h",
  "ticket_confirmed",
  "password_reset",
  "password_changed",
  "account_created",
  "email_verification",
  "account_exists_notice",
  "subscription_activated",
  "session_cancelled",
  "session_updated",
  "participant_added",
  "subscription_ending",
] as const;
const isKnownType = (value: string): value is (typeof NOTIFICATION_TYPES)[number] =>
  (NOTIFICATION_TYPES as readonly string[]).includes(value);

/** Nombre d'e-mails affichés par page dans le journal. */
const LOG_PAGE_SIZE = 10;

const NOTIFICATION_STATUSES = ["sent", "simulated", "failed", "queued"] as const;
const toNotificationStatus = (value: string) =>
  (NOTIFICATION_STATUSES as readonly string[]).includes(value) ? (value as (typeof NOTIFICATION_STATUSES)[number]) : "queued";

export default async function AdminNotificationsPage({
  searchParams,
}: {
  searchParams: Promise<{ ok?: string; erreur?: string; page?: string }>;
}) {
  await requireBackOffice();
  const { ok, erreur, page: rawPage } = await searchParams;
  const [locale, t, tStatus] = await Promise.all([
    getLocale(),
    getTranslations("admin.notifications"),
    getTranslations("status"),
  ]);
  const [rules, counts] = await Promise.all([getNotificationRules(), getNotificationCounts()]);
  // Journal par pages de 10, du plus récent au plus ancien.
  const pageCount = Math.max(Math.ceil(counts.total / LOG_PAGE_SIZE), 1);
  const page = readPage(rawPage, pageCount);
  const log = await getNotifications(LOG_PAGE_SIZE, (page - 1) * LOG_PAGE_SIZE);
  const { sent, simulated, failed } = counts;
  const typeLabel = (type: string) => (isKnownType(type) ? t(`types.${type}`) : type);

  return (
    <div className="space-y-6">
      <Flash ok={ok} erreur={erreur} />

      <SectionTitle eyebrow={t("eyebrow")} title={t("title")} subtitle={t("subtitle")} />

      <Card className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h2 className="text-base font-bold text-zinc-900">{t("engineTitle")}</h2>
          <p className="mt-1 text-sm text-zinc-600">
            {t.rich("engineText", {
              endpoint: (chunks) => (
                <code dir="ltr" className="rounded bg-zinc-100 px-1.5 py-0.5 text-xs text-gold-dark">
                  {chunks}
                </code>
              ),
              header: (chunks) => (
                <code dir="ltr" className="text-xs">
                  {chunks}
                </code>
              ),
            })}
          </p>
        </div>
        <form action={runRemindersAction}>
          <button className="btn btn-primary btn-sm" type="submit">
            {t("runNow")}
          </button>
        </form>
      </Card>

      <section className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <Stat
          label={t("statRules")}
          value={rules.filter((rule) => rule.isEnabled).length}
          hint={t("statRulesHint", { count: rules.length })}
        />
        <Stat label={t("statSent")} value={sent} />
        <Stat label={t("statSimulated")} value={simulated} hint={t("statSimulatedHint")} />
        <Stat label={t("statFailed")} value={failed} />
      </section>

      <section>
        <SectionTitle eyebrow={t("rulesEyebrow")} title={t("rulesTitle")} />
        <div className="space-y-3">
          {rules.map((rule) => (
            <Card key={rule.id}>
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div>
                  <p className="text-sm font-bold text-zinc-900">{rule.label}</p>
                  <p className="mt-1 text-xs text-zinc-600">{rule.description}</p>
                  <span className="badge mt-2 border-zinc-300 bg-zinc-50">
                    {typeLabel(rule.type)} · {rule.channel}
                    {rule.offsetHours > 0 ? t("offset", { days: Math.round(rule.offsetHours / 24) }) : t("immediate")}
                  </span>
                </div>
                <form action={toggleRuleAction}>
                  <input type="hidden" name="id" value={rule.id} />
                  <input type="hidden" name="isEnabled" value={rule.isEnabled ? "false" : "true"} />
                  <button className={`btn btn-sm ${rule.isEnabled ? "btn-danger" : "btn-primary"}`} type="submit">
                    {rule.isEnabled ? t("disable") : t("enable")}
                  </button>
                </form>
              </div>
              <form action={updateRuleAction} className="mt-4 grid gap-3 sm:grid-cols-4">
                <input type="hidden" name="id" value={rule.id} />
                <div className="sm:col-span-2">
                  <label className="label">{t("label")}</label>
                  <input name="label" maxLength={160} defaultValue={rule.label} className="input" />
                </div>
                <div>
                  <label className="label">{t("offsetHours")}</label>
                  <input name="offsetHours" type="number" min={0} defaultValue={rule.offsetHours} className="input" />
                </div>
                <div>
                  <label className="label">{t("channel")}</label>
                  <select name="channel" defaultValue={rule.channel} className="select">
                    <option value="email">{t("channelEmail")}</option>
                    <option value="sms">{t("channelSms")}</option>
                    <option value="whatsapp">{t("channelWhatsapp")}</option>
                  </select>
                </div>
                <div className="sm:col-span-4">
                  <button className="btn btn-ghost btn-sm" type="submit">
                    {t("updateRule")}
                  </button>
                </div>
              </form>
            </Card>
          ))}
        </div>
      </section>

      <section>
        <div id="journal" className="scroll-mt-20">
          <SectionTitle eyebrow={t("logEyebrow")} title={t("logTitle")} />
        </div>
        <div className="card scroll-x">
          <table className="data">
            <thead>
              <tr>
                <th>{t("colDate")}</th>
                <th>{t("colType")}</th>
                <th>{t("colRecipient")}</th>
                <th>{t("colSubject")}</th>
                <th>{t("colStatus")}</th>
                <th>{t("colPreview")}</th>
              </tr>
            </thead>
            <tbody>
              {log.map((row) => {
                const status = toNotificationStatus(row.notification.status);
                return (
                  <tr key={row.notification.id}>
                    <td className="whitespace-nowrap text-zinc-600">
                      {formatDate(row.notification.createdAt, locale)}
                      <span className="block text-xs">{formatTime(row.notification.createdAt, locale)}</span>
                    </td>
                    <td>
                      <span className="badge border-zinc-300 bg-zinc-50">{typeLabel(row.notification.type)}</span>
                    </td>
                    <td className="text-zinc-700">
                      <span dir="ltr">{row.notification.recipient}</span>
                      {row.userName ? (
                        <span className="block text-xs text-zinc-500">
                          {row.userName} {row.userLastName}
                        </span>
                      ) : null}
                    </td>
                    <td className="max-w-[16rem] text-zinc-700">{row.notification.subject}</td>
                    <td>
                      <span
                        className={`badge ${
                          status === "failed"
                            ? "border-rose-200 bg-rose-50 text-rose-700"
                            : status === "sent"
                              ? "border-emerald-200 bg-emerald-50 text-emerald-700"
                              : "border-amber-200 bg-amber-50 text-gold-dark"
                        }`}
                        title={row.notification.error ?? undefined}
                      >
                        {tStatus(`notification.${status}`)}
                      </span>
                    </td>
                    <td className="max-w-[22rem] text-xs text-zinc-500">
                      <span className="line-clamp-3 whitespace-pre-line">{row.notification.body}</span>
                    </td>
                  </tr>
                );
              })}
              {log.length === 0 ? (
                <tr>
                  <td colSpan={6} className="text-center text-zinc-500">
                    {t("empty")}
                  </td>
                </tr>
              ) : null}
            </tbody>
          </table>
        </div>
        <Pagination
          page={page}
          pageCount={pageCount}
          basePath="/admin/notifications"
          anchor="journal"
          labels={{
            previous: t("logNewer"),
            next: t("logOlder"),
            status: t("logPage", { page, count: pageCount, total: counts.total }),
          }}
        />
      </section>

      <Card>
        <h2 className="text-base font-bold text-zinc-900">{t("legend")}</h2>
        <ul className="mt-3 flex flex-wrap gap-3 text-sm">
          {ATTENDANCE_STATUSES.map((key) => (
            <li key={key} className={`badge ${ATTENDANCE_STATUS[key].className}`}>
              {ATTENDANCE_STATUS[key].dot} {tStatus(`attendance.${key}`)}
            </li>
          ))}
        </ul>
      </Card>
    </div>
  );
}
