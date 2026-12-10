import "server-only";
import { after } from "next/server";
import { and, eq, gt, inArray, ne, sql } from "drizzle-orm";
import { db } from "@/db";
import {
  ACTIVITY_TRANSLATABLE,
  activities,
  attendances,
  sessions,
  subscriptions,
  users,
} from "@/db/schema";
import { CONFIRMATION_CLOSE_HOURS, LAST_MINUTE_CHANNEL, isConfirmationClosed, isLastMinute } from "@/lib/attendance";
import { requiresConfirmation } from "@/lib/attendance-confirmation";
import { PACK_SESSIONS_USED, grantAttendancesIn, packOpeningValues, withPackLock } from "@/lib/packs";
import { appUrl, logAndSend } from "@/lib/mailer";
import { formatDateTime } from "@/lib/format";
import { localize } from "@/lib/i18n/content";
import { translatorFor } from "@/i18n/translator";

// Règles des packs de séances : voir src/lib/packs.ts (seul module qui attribue ou retire des séances à un pack).
export {
  PACK_SESSIONS_USED,
  fillMembershipSessions,
  grantAttendances,
  newAttendanceState,
  packSlotsLeft,
  placesTaken,
  planPackSessions,
} from "@/lib/packs";

/**
 * Clôture des présences : pour toute séance programmée qui commence dans moins de 48 h (ou déjà passée),
 * un participant qui n'a pas confirmé est compté absent. Seule l'administration peut ensuite le confirmer.
 * Sans effet si tout est déjà à jour : appelée par la tâche quotidienne et avant d'afficher les présences.
 */
export async function closeConfirmations(): Promise<number> {
  const closed = await db
    .update(attendances)
    .set({ status: "declined", respondedAt: new Date(), responseChannel: "delai" })
    .where(
      and(
        eq(attendances.status, "pending"),
        sql`${attendances.sessionId} in (
          select s.id from sessions s
          where s.status = 'scheduled' and s.starts_at <= now() + interval '${sql.raw(String(CONFIRMATION_CLOSE_HOURS))} hours'
        )`,
      ),
    )
    .returning({ id: attendances.id });
  return closed.length;
}

/**
 * La colonne ends_at est obligatoire en base, mais elle ne limite plus un abonnement (seuls les billets
 * expirent à une date) : elle reçoit une date lointaine, qui n'est ni affichée ni utilisée.
 */
export const membershipEndsAt = (startsAt: Date) => new Date(startsAt.getTime() + 365 * 24 * 60 * 60 * 1000);

/**
 * Prix proposé pour une place ajoutée à la main par l'administration (hors abonnement) : prix de l'activité,
 * sinon son plus petit tarif (événement à plusieurs tarifs), sinon 0.
 */
export async function defaultManualPriceCents(activityId: number): Promise<number> {
  const [row] = await db
    .select({
      price: activities.priceCents,
      minTier: sql<number | null>`(select min(tp.price_cents) from ticket_prices tp where tp.activity_id = ${activities.id})::int`,
    })
    .from(activities)
    .where(eq(activities.id, activityId))
    .limit(1);
  if (!row) return 0;
  return row.price > 0 ? row.price : (row.minTier ?? 0);
}

/** Billets payés par séance (statistiques de l'administration). */
export async function ticketsSold(sessionIds: number[]): Promise<Map<number, number>> {
  if (sessionIds.length === 0) return new Map();
  const rows = await db
    .select({ sessionId: subscriptions.sessionId, count: sql<number>`count(*)::int` })
    .from(subscriptions)
    .where(
      and(
        eq(subscriptions.kind, "ticket"),
        inArray(subscriptions.sessionId, sessionIds),
        eq(subscriptions.paymentStatus, "paid"),
        ne(subscriptions.status, "cancelled"),
      ),
    )
    .groupBy(subscriptions.sessionId);
  return new Map(rows.map((row) => [row.sessionId!, row.count]));
}

/**
 * E-mail de confirmation envoyé une fois la réponse partie : le client voit sa commande activée tout de suite,
 * sans attendre le service d'e-mail (une à deux secondes). L'envoi reste journalisé comme les autres.
 */
function sendLater(message: Parameters<typeof logAndSend>[0]): void {
  const send = () => logAndSend(message).catch((error) => console.error("[mail] envoi différé impossible", error));
  try {
    after(send);
  } catch {
    // Hors d'une requête (script) : envoi immédiat.
    void send();
  }
}

/** Le pack compte-t-il une séance qui commence dans moins de 48 h (inscription de dernière minute) ? */
async function hasLastMinuteSession(subscriptionId: number): Promise<boolean> {
  const rows = await db
    .select({ id: attendances.id })
    .from(attendances)
    .innerJoin(sessions, eq(sessions.id, attendances.sessionId))
    .where(
      and(
        eq(attendances.subscriptionId, subscriptionId),
        gt(sessions.startsAt, new Date()),
        sql`${sessions.startsAt} <= now() + interval '${sql.raw(String(CONFIRMATION_CLOSE_HOURS))} hours'`,
      ),
    )
    .limit(1);
  return rows.length > 0;
}

/** Active un abonnement ou un billet après paiement et crée les présences correspondantes. */
export async function activateSubscription(subscriptionId: number): Promise<void> {
  const existing = (
    await db.select({ activityId: subscriptions.activityId }).from(subscriptions).where(eq(subscriptions.id, subscriptionId)).limit(1)
  )[0];
  if (!existing) return;

  // Activation et attribution des séances dans la même transaction verrouillée : deux confirmations simultanées
  // (webhook, retour du client, administration) ne peuvent pas attribuer deux fois les mêmes places.
  const subscription = await withPackLock([existing.activityId], async (tx) => {
    const previous = (await tx.select({ status: subscriptions.status }).from(subscriptions).where(eq(subscriptions.id, subscriptionId)).limit(1))[0];
    const [updated] = await tx
      .update(subscriptions)
      // Première activation : les séances payées deviennent « à attribuer ». Déjà actif : rien n'est recréé.
      .set({ status: "active", paymentStatus: "paid", ...packOpeningValues(previous?.status ?? "active") })
      .where(eq(subscriptions.id, subscriptionId))
      .returning();
    // Achat : une séance à moins de 48 h peut faire partie du pack (inscription de dernière minute).
    if (updated) await grantAttendancesIn(tx, updated, { lastMinute: true });
    return updated;
  });
  if (!subscription) return;

  const info = (
    await db
      .select({
        email: users.email,
        firstName: users.firstName,
        locale: users.locale,
        activity: activities,
        session: sessions,
      })
      .from(subscriptions)
      .innerJoin(users, eq(users.id, subscriptions.userId))
      .innerJoin(activities, eq(activities.id, subscriptions.activityId))
      .leftJoin(sessions, eq(sessions.id, subscriptions.sessionId))
      .where(eq(subscriptions.id, subscriptionId))
      .limit(1)
  )[0];
  if (!info) return;

  const { locale } = info;
  const t = translatorFor(locale);
  const activityName = localize(info.activity, locale, ACTIVITY_TRANSLATABLE).name;

  if (subscription.kind === "ticket") {
    const place =
      info.session?.location || [info.activity.address, info.activity.city].filter(Boolean).join(", ") || null;
    sendLater({
      type: "ticket_confirmed",
      userId: subscription.userId,
      sessionId: info.session?.id ?? null,
      subscriptionId: subscription.id,
      recipient: info.email,
      locale,
      subject: t("emails.ticketConfirmed.subject", { activity: activityName }),
      body: [
        t("emails.hello", { name: info.firstName }),
        "",
        t("emails.ticketConfirmed.confirmed", { activity: activityName }),
        ...(info.session ? [t("emails.ticketConfirmed.date", { value: formatDateTime(info.session.startsAt, locale) })] : []),
        ...(place ? [t("emails.ticketConfirmed.place", { value: place })] : []),
        t("emails.ticketConfirmed.reference", { id: subscription.id }),
        ...(info.session && isLastMinute(info.session.startsAt) ? ["", t("emails.ticketConfirmed.lastMinute")] : []),
        "",
        t("emails.ticketConfirmed.follow"),
        `${appUrl()}/espace-personnel`,
        "",
        t("emails.team"),
      ].join("\n"),
    });
    return;
  }

  sendLater({
    type: "subscription_activated",
    userId: subscription.userId,
    subscriptionId: subscription.id,
    recipient: info.email,
    locale,
    subject: t("emails.subscriptionActivated.subject", { activity: activityName }),
    body: [
      t("emails.hello", { name: info.firstName }),
      "",
      t("emails.subscriptionActivated.active", { activity: activityName }),
      t("emails.subscriptionActivated.sessions", { count: subscription.sessionsIncluded }),
      t("emails.subscriptionActivated.rule"),
      ...((await hasLastMinuteSession(subscription.id)) ? ["", t("emails.subscriptionActivated.lastMinute")] : []),
      "",
      t("emails.subscriptionActivated.follow"),
      `${appUrl()}/espace-personnel`,
      "",
      t("emails.team"),
    ].join("\n"),
  });
}

/** Termine les abonnements dont toutes les séances ont eu lieu, et les billets dont la date est passée. */
export async function expireSubscriptions(): Promise<number> {
  const expired = await db
    .update(subscriptions)
    .set({ status: "expired" })
    .where(
      and(
        eq(subscriptions.status, "active"),
        sql`case when ${subscriptions.kind} = 'ticket' then ${subscriptions.endsAt} <= now() else ${PACK_SESSIONS_USED} >= ${subscriptions.sessionsIncluded} end`,
      ),
    )
    .returning({ id: subscriptions.id });
  return expired.length;
}

export type RespondResult = "ok" | "closed" | "invalid";

/**
 * Enregistre la réponse d'un participant (e-mail de rappel, page de rappel ou espace personnel).
 * Confirmer n'est possible que jusqu'à la clôture des présences (48 h avant) ; signaler son absence reste
 * possible jusqu'au début de la séance, pour libérer la place.
 */
export async function respondToAttendance(
  where: { token: string } | { id: number; userId: number },
  response: "confirmed" | "declined",
  channel: "email" | "rappel" | "espace-personnel",
): Promise<RespondResult> {
  const row = (
    await db
      .select({
        id: attendances.id,
        startsAt: sessions.startsAt,
        sessionStatus: sessions.status,
        responseChannel: attendances.responseChannel,
        confirmAttendance: activities.confirmAttendance,
      })
      .from(attendances)
      .innerJoin(sessions, eq(sessions.id, attendances.sessionId))
      .innerJoin(activities, eq(activities.id, sessions.activityId))
      .where(
        "token" in where
          ? eq(attendances.token, where.token)
          : and(eq(attendances.id, where.id), eq(attendances.userId, where.userId)),
      )
      .limit(1)
  )[0];
  if (!row || row.sessionStatus !== "scheduled" || row.startsAt.getTime() <= Date.now()) return "invalid";
  // Activité sans confirmation de présence : l'inscrit est présent d'office, ni confirmation ni absence à enregistrer.
  if (!requiresConfirmation(row)) return "invalid";
  // Inscription de dernière minute : présence confirmée d'office, que le client ne peut plus modifier.
  if (row.responseChannel === LAST_MINUTE_CHANNEL) return "invalid";
  if (response === "confirmed" && isConfirmationClosed(row.startsAt)) return "closed";

  await db
    .update(attendances)
    .set({ status: response, respondedAt: new Date(), responseChannel: channel })
    .where(eq(attendances.id, row.id));
  return "ok";
}
