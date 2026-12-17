import "server-only";
import { and, asc, desc, eq, gte, ilike, isNotNull, isNull, lt, lte, or, sql, type SQL } from "drizzle-orm";
import { db } from "@/db";
import {
  ACTIVITY_TRANSLATABLE,
  CATEGORY_TRANSLATABLE,
  HERO_SLIDE_TRANSLATABLE,
  PLAN_TRANSLATABLE,
  SESSION_TRANSLATABLE,
  activities,
  attendances,
  categories,
  heroSlides,
  notificationRules,
  notifications,
  plans,
  sessions,
  subscriptions,
  ticketPrices,
  users,
  USER_ROLES,
  type UserRole,
} from "@/db/schema";
import type { Locale } from "@/i18n/config";
import { localize } from "@/lib/i18n/content";
import { isFinished, isRecurring } from "@/lib/memberships";
import { PACK_SESSIONS_USED, closeConfirmations, placesTaken } from "@/lib/subscriptions";
import { ensureReminderRules } from "@/lib/reminders";
import { listSessionDocuments } from "@/lib/session-documents";

/*
 * Requêtes des pages publiques et de l'espace personnel : le contenu est renvoyé dans la langue demandée
 * (traduction si elle existe, texte français sinon). Les pages d'administration lisent les valeurs brutes.
 */

export async function getCategoriesWithCounts(locale: Locale) {
  const rows = await db
    .select({
      category: categories,
      activityCount: sql<number>`count(distinct case when ${activities.status} = 'active' then ${activities.id} end)::int`,
      // Activités à séances de la catégorie : sert à afficher « Abonnements disponibles ».
      recurringCount: sql<number>`count(distinct case when ${activities.status} = 'active' and ${activities.kind} = 'recurring' then ${activities.id} end)::int`,
    })
    .from(categories)
    .leftJoin(activities, eq(activities.categoryId, categories.id))
    .groupBy(categories.id)
    .orderBy(asc(categories.position), asc(categories.id));

  return rows.map(({ category, activityCount, recurringCount }) => ({
    ...localize(category, locale, CATEGORY_TRANSLATABLE),
    activityCount,
    recurringCount,
  }));
}

/**
 * Diapositives actives du carrousel d'accueil, dans la langue demandée.
 * Une erreur (table pas encore créée sur la base, par exemple) renvoie une liste vide :
 * la page d'accueil affiche alors ses diapositives par défaut au lieu d'échouer.
 */
export async function getHeroSlides(locale: Locale) {
  try {
    const rows = await db
      .select()
      .from(heroSlides)
      .where(eq(heroSlides.isActive, true))
      .orderBy(asc(heroSlides.position), asc(heroSlides.id));
    return rows.map((row) => localize(row, locale, HERO_SLIDE_TRANSLATABLE));
  } catch (error) {
    console.error("[carrousel] lecture impossible, diapositives par défaut", error);
    return [];
  }
}

export async function getUpcomingSessions(locale: Locale, limit = 5) {
  const rows = await db
    .select({ session: sessions, activity: activities, emoji: categories.emoji })
    .from(sessions)
    .innerJoin(activities, eq(activities.id, sessions.activityId))
    .innerJoin(categories, eq(categories.id, activities.categoryId))
    .where(and(eq(sessions.status, "scheduled"), gte(sessions.startsAt, new Date())))
    .orderBy(asc(sessions.startsAt))
    .limit(limit);

  return rows.map(({ session, activity, emoji }) => ({
    id: session.id,
    startsAt: session.startsAt,
    location: session.location,
    activityName: localize(activity, locale, ACTIVITY_TRANSLATABLE).name,
    activitySlug: activity.slug,
    emoji,
  }));
}

export async function listActivities(
  locale: Locale,
  options: { categorySlug?: string; search?: string; sort?: string } = {},
) {
  const filters = [eq(activities.status, "active")];
  if (options.categorySlug) filters.push(eq(categories.slug, options.categorySlug));

  const rows = await db
    .select({
      activity: activities,
      category: categories,
      sessionCount: sql<number>`(select count(*) from sessions s where s.activity_id = ${activities.id} and s.starts_at >= now() and s.status = 'scheduled')::int`,
      planCount: sql<number>`(select count(*) from plans p where p.activity_id = ${activities.id} and p.is_active = true)::int`,
      minPrice: sql<
        number | null
      >`(select min(p.price_cents) from plans p where p.activity_id = ${activities.id} and p.is_active = true)::int`,
      nextSession: sql<
        Date | null
      >`(select min(s.starts_at) from sessions s where s.activity_id = ${activities.id} and s.starts_at >= now() and s.status = 'scheduled')`,
      // Événement unique à plusieurs tarifs : le moins cher sert de prix « à partir de ».
      tierCount: sql<number>`(select count(*) from ticket_prices tp where tp.activity_id = ${activities.id})::int`,
      tierMin: sql<
        number | null
      >`(select min(tp.price_cents) from ticket_prices tp where tp.activity_id = ${activities.id})::int`,
      lastSession: sql<
        Date | null
      >`(select max(s.starts_at) from sessions s where s.activity_id = ${activities.id} and s.starts_at < now() and s.status = 'scheduled')`,
    })
    .from(activities)
    .innerJoin(categories, eq(categories.id, activities.categoryId))
    .where(and(...filters))
    .orderBy(
      ...({
        nom: [asc(activities.name)],
        prix: [asc(activities.priceCents)],
        // « Prochaine séance » : les activités sans séance à venir passent en dernier.
        prochaine: [sql`(select min(s.starts_at) from sessions s where s.activity_id = ${activities.id} and s.starts_at >= now() and s.status = 'scheduled') asc nulls last`],
      }[options.sort ?? ""] ?? [asc(categories.position), asc(activities.name)]),
    );

  const normalized = rows.map(({ activity, category, ...rest }) => {
    const localizedCategory = localize(category, locale, CATEGORY_TRANSLATABLE);
    // Événement unique : d'anciennes offres peuvent subsister en base, elles ne sont pas proposées.
    const memberships = isRecurring(activity);
    const lastSession = toDate(rest.lastSession);
    return {
      ...rest,
      memberships,
      lastSession,
      // Terminé : l'événement a eu lieu et plus aucune date n'est à venir (affiché dans l'historique).
      finished: isFinished(activity, rest.sessionCount, lastSession),
      planCount: memberships ? rest.planCount : 0,
      minPrice: memberships ? rest.minPrice : null,
      activity: localize(activity, locale, ACTIVITY_TRANSLATABLE),
      categoryName: localizedCategory.name,
      categorySlug: category.slug,
      categoryEmoji: category.emoji,
      comingSoon: category.comingSoon,
      nextSession: toDate(rest.nextSession),
    };
  });

  if (!options.search) return normalized;
  const needle = options.search.toLowerCase();
  // Recherche dans la langue affichée et en français (les deux versions correspondent).
  const french = new Map(rows.map((row) => [row.activity.id, row.activity]));
  return normalized.filter((row) => {
    const original = french.get(row.activity.id);
    return [row.activity.name, row.activity.description, row.activity.city, original?.name, original?.description]
      .filter(Boolean)
      .some((field) => String(field).toLowerCase().includes(needle));
  });
}

/** Les expressions SQL brutes renvoient parfois une chaîne : on normalise en Date. */
function toDate(value: Date | string | null): Date | null {
  if (!value) return null;
  return value instanceof Date ? value : new Date(value);
}

/** Filtres du bloc « Séances à venir » d'une fiche activité. */
export type UpcomingFilters = { from?: Date | null; to?: Date | null; place?: string };

export async function getActivityDetail(slug: string, locale: Locale, filters: UpcomingFilters = {}) {
  const row = (
    await db
      .select({ activity: activities, category: categories })
      .from(activities)
      .innerJoin(categories, eq(categories.id, activities.categoryId))
      .where(eq(activities.slug, slug))
      .limit(1)
  )[0];
  if (!row) return null;

  const memberships = isRecurring(row.activity);
  // Une séance sans lieu propre se tient à l'adresse de l'activité : c'est ce lieu qui est filtré et proposé.
  const activityAddress = [row.activity.address, row.activity.city].filter(Boolean).join(", ");
  const place = sql<string>`coalesce(nullif(${sessions.location}, ''), ${activityAddress})`;
  const upcomingBase = and(
    eq(sessions.activityId, row.activity.id),
    eq(sessions.status, "scheduled"),
    gte(sessions.startsAt, new Date()),
  );
  const upcomingFilters: SQL[] = [];
  if (filters.from) upcomingFilters.push(gte(sessions.startsAt, filters.from));
  if (filters.to) upcomingFilters.push(lte(sessions.startsAt, filters.to));
  if (filters.place) upcomingFilters.push(eq(place, filters.place));

  const [plansList, upcoming, past, places, upcomingTotal, priceList] = await Promise.all([
    memberships
      ? db
          .select()
          .from(plans)
          .where(and(eq(plans.activityId, row.activity.id), eq(plans.isActive, true)))
          .orderBy(asc(plans.priceCents))
      : [],
    db
      .select()
      .from(sessions)
      .where(and(upcomingBase, ...upcomingFilters))
      .orderBy(asc(sessions.startsAt))
      .limit(24),
    db
      .select()
      .from(sessions)
      .where(
        and(
          eq(sessions.activityId, row.activity.id),
          lt(sessions.startsAt, new Date()),
          eq(sessions.status, "scheduled"),
        ),
      )
      .orderBy(desc(sessions.startsAt))
      .limit(6),
    // Dédoublonnage et tri côté serveur Node : l'adresse passée en paramètre empêche un DISTINCT … ORDER BY en SQL.
    db.select({ place }).from(sessions).where(upcomingBase),
    db.select({ count: sql<number>`count(*)::int` }).from(sessions).where(upcomingBase),
    memberships
      ? []
      : db
          .select()
          .from(ticketPrices)
          .where(eq(ticketPrices.activityId, row.activity.id))
          .orderBy(asc(ticketPrices.position), asc(ticketPrices.id)),
  ]);

  // Billetterie externe : rien ne se vend sur le site, le client est envoyé sur le site partenaire.
  const externalTicketUrl = row.activity.ticketUrl || null;

  // Chaque séance (ou date d'événement) à venir est vendue dans la limite de la capacité.
  const taken = await placesTaken(upcoming.map((session) => session.id));
  const upcomingWithPlaces = upcoming.map((session) => ({
    ...localize(session, locale, SESSION_TRANSLATABLE),
    placesLeft: Math.max(row.activity.capacity - (taken.get(session.id) ?? 0), 0),
  }));

  return {
    activity: localize(row.activity, locale, ACTIVITY_TRANSLATABLE),
    categoryName: localize(row.category, locale, CATEGORY_TRANSLATABLE).name,
    finished: isFinished(row.activity, upcomingTotal[0]?.count ?? 0, past[0]?.startsAt ?? null),
    // Événement unique : la ou les dates mises en vente (billet).
    ticketDates: memberships ? [] : upcomingWithPlaces,
    // Activité à séances : achat à la séance possible dès qu'un tarif à la séance est fixé.
    sessionSales: memberships && row.activity.priceCents > 0 && !externalTicketUrl,
    externalTicketUrl,
    // Tarifs d'un événement unique ; vide = un seul prix, celui de l'activité.
    prices: priceList,
    categorySlug: row.category.slug,
    categoryEmoji: row.category.emoji,
    offersMemberships: memberships,
    plans: externalTicketUrl ? [] : plansList.map((plan) => localize(plan, locale, PLAN_TRANSLATABLE)),
    upcoming: upcomingWithPlaces,
    upcomingTotal: upcomingTotal[0]?.count ?? 0,
    upcomingPlaces: [...new Set(places.map((row) => row.place).filter(Boolean))].sort((a, b) => a.localeCompare(b, locale)),
    past: past.map((session) => localize(session, locale, SESSION_TRANSLATABLE)),
  };
}

/** Formules d'abonnement en vente : celles des activités à séances visibles. */
export async function listActivePlans(locale: Locale, options: { search?: string; sort?: string } = {}) {
  const filters: SQL[] = [eq(plans.isActive, true), eq(activities.kind, "recurring"), eq(activities.status, "active")];
  if (options.search) {
    const like = `%${options.search}%`;
    filters.push(or(ilike(plans.name, like), ilike(activities.name, like))!);
  }

  const rows = await db
    .select({ plan: plans, activity: activities })
    .from(plans)
    .innerJoin(activities, eq(activities.id, plans.activityId))
    .innerJoin(categories, eq(categories.id, activities.categoryId))
    .where(and(...filters))
    .orderBy(
      ...({
        prix: [asc(plans.priceCents)],
        prixDesc: [desc(plans.priceCents)],
        seances: [desc(plans.sessionsIncluded)],
      }[options.sort ?? ""] ?? [asc(categories.position), asc(plans.priceCents)]),
    );

  return rows.map((row) => ({
    plan: localize(row.plan, locale, PLAN_TRANSLATABLE),
    activity: localize(row.activity, locale, ACTIVITY_TRANSLATABLE),
  }));
}

/** Abonnements (club de chant) et billets (événements) du client, les plus récents d'abord. */
export async function getMySubscriptions(userId: number, locale: Locale) {
  const rows = await db
    .select({
      subscription: subscriptions,
      plan: plans,
      session: sessions,
      activity: activities,
      category: categories,
      // Séances décomptées du pack : celles qui ont eu lieu, que le client soit venu ou non.
      attendedCount: PACK_SESSIONS_USED,
      upcomingCount: sql<number>`(select count(*) from attendances a join sessions s on s.id = a.session_id where a.subscription_id = ${subscriptions.id} and s.status = 'scheduled' and s.starts_at >= now())::int`,
    })
    .from(subscriptions)
    .leftJoin(plans, eq(plans.id, subscriptions.planId))
    .leftJoin(sessions, eq(sessions.id, subscriptions.sessionId))
    .innerJoin(activities, eq(activities.id, subscriptions.activityId))
    .innerJoin(categories, eq(categories.id, activities.categoryId))
    .where(eq(subscriptions.userId, userId))
    .orderBy(desc(subscriptions.createdAt));

  return rows.map(({ plan, session, activity, category, ...rest }) => ({
    ...rest,
    plan: plan ? localize(plan, locale, PLAN_TRANSLATABLE) : null,
    session: session ? localize(session, locale, SESSION_TRANSLATABLE) : null,
    activity: localize(activity, locale, ACTIVITY_TRANSLATABLE),
    categoryName: localize(category, locale, CATEGORY_TRANSLATABLE).name,
    categoryEmoji: category.emoji,
    /** Prix payé ou à payer : celui retenu à l'achat (tarif du billet, promotion), sinon celui de l'offre ou de l'activité. */
    priceCents: rest.subscription.amountCents ?? (plan ? plan.priceCents : activity.priceCents),
  }));
}

export async function getMySessions(userId: number, locale: Locale) {
  // Présences clôturées 48 h avant : les statuts affichés sont à jour même entre deux passages de la tâche quotidienne.
  await closeConfirmations();
  const rows = await db
    .select({ attendance: attendances, session: sessions, activity: activities, category: categories })
    .from(attendances)
    .innerJoin(sessions, eq(sessions.id, attendances.sessionId))
    .innerJoin(activities, eq(activities.id, sessions.activityId))
    .innerJoin(categories, eq(categories.id, activities.categoryId))
    .where(eq(attendances.userId, userId))
    .orderBy(asc(sessions.startsAt));
  const documents = await listSessionDocuments(rows.map((row) => row.session.id));

  return rows.map(({ session, activity, category, attendance }) => ({
    attendance,
    documents: documents.get(session.id) ?? [],
    session: localize(session, locale, SESSION_TRANSLATABLE),
    activity: localize(activity, locale, ACTIVITY_TRANSLATABLE),
    categoryName: localize(category, locale, CATEGORY_TRANSLATABLE).name,
    categoryEmoji: category.emoji,
  }));
}

/** Journal des e-mails, du plus récent au plus ancien, par pages. */
export async function getNotifications(limit = 10, offset = 0) {
  return db
    .select({
      notification: notifications,
      userName: users.firstName,
      userLastName: users.lastName,
    })
    .from(notifications)
    .leftJoin(users, eq(users.id, notifications.userId))
    .orderBy(desc(notifications.createdAt), desc(notifications.id))
    .limit(limit)
    .offset(offset);
}

/** Totaux du journal des e-mails (toutes pages confondues). */
export async function getNotificationCounts() {
  const [counts] = await db
    .select({
      total: sql<number>`count(*)::int`,
      sent: sql<number>`(count(*) filter (where ${notifications.status} = 'sent'))::int`,
      simulated: sql<number>`(count(*) filter (where ${notifications.status} = 'simulated'))::int`,
      failed: sql<number>`(count(*) filter (where ${notifications.status} = 'failed'))::int`,
    })
    .from(notifications);
  return counts ?? { total: 0, sent: 0, simulated: 0, failed: 0 };
}

export async function getNotificationRules() {
  await ensureReminderRules();
  return db.select().from(notificationRules).orderBy(asc(notificationRules.id));
}

export async function getAdminStats() {
  const [counts] = await db
    .select({
      clients: sql<number>`(select count(*) from users where role = 'client')::int`,
      activities: sql<number>`(select count(*) from activities)::int`,
      sessions: sql<number>`(select count(*) from sessions)::int`,
      upcomingSessions: sql<number>`(select count(*) from sessions where starts_at >= now() and status = 'scheduled')::int`,
      activeSubscriptions: sql<number>`(select count(*) from subscriptions where status = 'active' and kind = 'membership')::int`,
      pendingPayments: sql<number>`(select count(*) from subscriptions where payment_status = 'pending')::int`,
      confirmations: sql<number>`(select count(*) from attendances where status = 'confirmed')::int`,
      awaiting: sql<number>`(select count(*) from attendances where status = 'pending')::int`,
      declines: sql<number>`(select count(*) from attendances where status = 'declined')::int`,
      reminders: sql<number>`(select count(*) from notifications where type like 'reminder_%')::int`,
    })
    .from(sql`(select 1) as one`);
  return counts;
}

/* -------------------------------------------------------------------------- */
/* Administration : suivi des ventes                                          */
/* -------------------------------------------------------------------------- */

/*
 * Montant encaissé pour une commande payée (alias SQL : s = subscriptions, p = plans, a = activities) :
 * le montant réellement payé chez le prestataire de paiement s'il existe ; sinon, pour une commande marquée payée à la main,
 * le tarif retenu sur le billet, le prix de la formule, ou le prix de l'activité.
 */
const PAID_AMOUNT = `coalesce(
  (select pl.amount_cents from payment_links pl where pl.subscription_id = s.id and pl.status = 'paid' order by pl.created_at desc limit 1),
  s.amount_cents,
  case when s.kind = 'ticket' then a.price_cents else p.price_cents end,
  0
)`;
/** Places ajoutées à la main par l'administration, hors abonnement (alias SQL : m = attendances). */
const MANUAL_ADDS = `attendances m where m.subscription_id is null and m.amount_cents > 0`;
const MANUAL_AMOUNT = `m.amount_cents`;

/** Date d'encaissement : confirmation du paiement en ligne si elle existe, sinon création de la commande. */
const PAID_AT = `coalesce(
  (select pl.updated_at from payment_links pl where pl.subscription_id = s.id and pl.status = 'paid' order by pl.created_at desc limit 1),
  s.created_at
)`;
const PAID_ORDERS = `subscriptions s
  join activities a on a.id = s.activity_id
  left join plans p on p.id = s.plan_id
  where s.payment_status = 'paid'`;

/**
 * Chiffre d'affaires du site : somme des commandes payées (abonnements, billets, séances à l'unité) et des places
 * ajoutées à la main par l'administration hors abonnement (comptées avec les billets).
 * Montants bruts, avant frais de paiement ; ne comprend ni les ventes faites sur une billetterie externe,
 * ni les remboursements effectués directement chez le prestataire de paiement (Viva, ou Mollie auparavant). Le mois est celui de Paris.
 */
export async function getRevenueStats() {
  const result = await db.execute<{
    total: number;
    month: number;
    memberships: number;
    tickets: number;
    orders: number;
  }>(
    sql.raw(`
      select
        coalesce(sum(amount), 0)::int as total,
        coalesce(sum(amount) filter (where (paid_at at time zone 'Europe/Paris') >= date_trunc('month', now() at time zone 'Europe/Paris')), 0)::int as month,
        coalesce(sum(amount) filter (where kind = 'membership'), 0)::int as memberships,
        coalesce(sum(amount) filter (where kind = 'ticket'), 0)::int as tickets,
        (count(*) filter (where amount > 0))::int as orders
      from (
        select ${PAID_AMOUNT} as amount, ${PAID_AT} as paid_at, s.kind as kind from ${PAID_ORDERS}
        union all
        select ${MANUAL_AMOUNT} as amount, m.created_at as paid_at, 'ticket' as kind from ${MANUAL_ADDS}
      ) paid
    `),
  );
  return result.rows[0] ?? { total: 0, month: 0, memberships: 0, tickets: 0, orders: 0 };
}

/** Total dépensé par un client (commandes payées). */
export async function getClientSpent(userId: number): Promise<number> {
  const result = await db.execute<{ spent: number }>(
    sql`select (
      (select coalesce(sum(${sql.raw(PAID_AMOUNT)}), 0) from ${sql.raw(PAID_ORDERS)} and s.user_id = ${userId})
      + (select coalesce(sum(${sql.raw(MANUAL_AMOUNT)}), 0) from ${sql.raw(MANUAL_ADDS)} and m.user_id = ${userId})
    )::int as spent`,
  );
  return result.rows[0]?.spent ?? 0;
}

/**
 * Commande abandonnée : annulée sans jamais avoir été payée (alias SQL : s = subscriptions).
 * Elle reste visible sur la fiche du client, mais ne compte dans aucun total.
 */
export const NOT_ABANDONED = "not (s.status = 'cancelled' and s.payment_status <> 'paid')";

/* -------------------------------------------------------------------------- */
/* Administration : listes filtrées                                           */
/* -------------------------------------------------------------------------- */

export type AdminClientFilters = {
  q?: string;
  role?: string;
  verifie?: string;
  abo?: string;
  tri?: string;
};

/** Vrai dès qu'un critère est posé : sert à afficher le bouton « Réinitialiser ». */
export function hasClientFilters(filters: AdminClientFilters): boolean {
  return Boolean(filters.q?.trim() || filters.role || filters.verifie || filters.abo || filters.tri);
}

/**
 * Liste des clients pour l'administration.
 *
 * Partagée par la page et par l'export Excel : le fichier téléchargé contient
 * donc exactement les lignes affichées, avec le même tri.
 */
function adminClientConditions(filters: AdminClientFilters): SQL[] {
  const search = filters.q?.trim().slice(0, 100);
  const conditions: SQL[] = [];

  if (search) {
    const like = `%${search}%`;
    conditions.push(
      or(
        ilike(users.firstName, like),
        ilike(users.lastName, like),
        ilike(users.email, like),
        ilike(users.phone, like),
        ilike(users.city, like),
      )!,
    );
  }
  if ((USER_ROLES as readonly string[]).includes(filters.role ?? "")) conditions.push(eq(users.role, filters.role as UserRole));
  if (filters.verifie === "oui") conditions.push(isNotNull(users.emailVerifiedAt));
  if (filters.verifie === "non") conditions.push(isNull(users.emailVerifiedAt));
  if (filters.abo === "actif") {
    conditions.push(sql`exists (select 1 from subscriptions s where s.user_id = ${users.id} and s.kind = 'membership' and s.status = 'active')`);
  }
  if (filters.abo === "billet") {
    conditions.push(
      sql`exists (select 1 from subscriptions s where s.user_id = ${users.id} and s.kind = 'ticket' and s.payment_status = 'paid')`,
    );
  }
  // « Aucun achat » : ni abonnement, ni billet payé.
  if (filters.abo === "aucun") {
    conditions.push(
      sql`not exists (select 1 from subscriptions s where s.user_id = ${users.id} and (s.kind = 'membership' or s.payment_status = 'paid') and ${sql.raw(NOT_ABANDONED)})`,
    );
  }

  return conditions;
}

/** Nombre de clients correspondant aux filtres (pagination de la liste). */
export async function countAdminClients(filters: AdminClientFilters): Promise<number> {
  const conditions = adminClientConditions(filters);
  const [row] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(users)
    .where(conditions.length ? and(...conditions) : undefined);
  return row?.count ?? 0;
}

/**
 * Liste des clients pour l'administration, avec leurs compteurs.
 * Sans `paging`, toutes les lignes sont renvoyées (export Excel) ; avec, une seule page.
 */
export async function listAdminClients(filters: AdminClientFilters, paging?: { limit: number; offset: number }) {
  const conditions = adminClientConditions(filters);

  /*
   * Le client est désigné par "users"."id" écrit en toutes lettres : dans une requête sur une seule table, Drizzle
   * écrit les colonnes de la sélection sans nom de table ("id"), et PostgreSQL le lirait alors, à l'intérieur de la
   * sous-requête, comme l'identifiant de l'abonnement lui-même — les compteurs vaudraient presque toujours 0.
   */
  // Une commande annulée sans avoir été payée (choisie par erreur) n'est pas un abonnement : elle n'est pas comptée.
  const subscriptionCount = sql<number>`(select count(*) from subscriptions s where s.user_id = "users"."id" and s.kind = 'membership' and ${sql.raw(NOT_ABANDONED)})::int`;
  const activeCount = sql<number>`(select count(*) from subscriptions s where s.user_id = "users"."id" and s.kind = 'membership' and s.status = 'active')::int`;
  // Billets payés : billets d'événement et séances achetées à l'unité.
  const ticketCount = sql<number>`(select count(*) from subscriptions s where s.user_id = "users"."id" and s.kind = 'ticket' and s.payment_status = 'paid')::int`;
  const attendanceCount = sql<number>`(select count(*) from attendances a where a.user_id = "users"."id")::int`;
  // Total dépensé sur le site : somme des commandes payées du client.
  const spentCents = sql<number>`((select coalesce(sum(${sql.raw(PAID_AMOUNT)}), 0) from ${sql.raw(PAID_ORDERS)} and s.user_id = "users"."id")
    + (select coalesce(sum(${sql.raw(MANUAL_AMOUNT)}), 0) from ${sql.raw(MANUAL_ADDS)} and m.user_id = "users"."id"))::int`;

  const order = {
    ancien: [asc(users.createdAt)],
    nom: [asc(users.lastName), asc(users.firstName)],
    abonnements: [desc(subscriptionCount), desc(users.createdAt)],
    billets: [desc(ticketCount), desc(users.createdAt)],
    seances: [desc(attendanceCount), desc(users.createdAt)],
    depense: [desc(spentCents), desc(users.createdAt)],
  }[filters.tri ?? ""] ?? [desc(users.createdAt)];

  const query = db
    .select({
      user: users,
      subscriptions: subscriptionCount,
      active: activeCount,
      tickets: ticketCount,
      attendances: attendanceCount,
      spentCents,
    })
    .from(users)
    .where(conditions.length ? and(...conditions) : undefined)
    // L'identifiant départage les égalités : l'ordre est le même d'une page à l'autre.
    .orderBy(...order, desc(users.id));
  return paging ? query.limit(paging.limit).offset(paging.offset) : query;
}
