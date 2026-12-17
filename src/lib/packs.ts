import "server-only";
import { and, asc, desc, eq, gt, inArray, ne, sql } from "drizzle-orm";
import type { PgDatabase } from "drizzle-orm/pg-core";
import type { NodePgQueryResultHKT } from "drizzle-orm/node-postgres";
import { db } from "@/db";
import { activities, attendances, sessions, subscriptions, type SessionRow, type Subscription } from "@/db/schema";
import { randomToken } from "@/lib/auth";
import { CONFIRMATION_CLOSE_HOURS, LAST_MINUTE_CHANNEL, isConfirmationClosed } from "@/lib/attendance";
import { AUTO_CONFIRM_CHANNEL, requiresConfirmation } from "@/lib/attendance-confirmation";

/*
 * Packs de séances (abonnements) — règle unique, appliquée ici et nulle part ailleurs.
 *
 * Un pack « détient » une séance quand une présence rattachée au pack existe sur une séance maintenue
 * (statut « scheduled »), passée ou à venir. Une séance annulée ou reportée n'est pas détenue : la présence y reste
 * (pour savoir qui y était inscrit), mais elle ne compte pas.
 *
 *   RÈGLE : un pack ne détient JAMAIS plus de séances que son nombre de séances payées (sessions_included).
 *
 * Elle est garantie à deux niveaux :
 *  1. dans le code : toute opération qui touche aux séances d'un pack passe par ce module, dans une transaction
 *     verrouillée par activité (withPackLock) — deux opérations simultanées ne peuvent pas attribuer la même place ;
 *  2. dans la base : un déclencheur refuse toute inscription, tout rattachement et toute reprogrammation de séance qui
 *     ferait détenir à un pack plus que ses séances payées (voir src/lib/pack-guard.ts, installé au démarrage). Même un code
 *     futur erroné ne peut donc pas donner une séance de trop : l'opération échoue au lieu de l'accorder.
 *
 * Séances décomptées : celles du pack qui ont commencé (présent ou absent). Séances restantes = payées − décomptées.
 *
 * SÉANCES À ATTRIBUER (subscriptions.sessions_pending) : les séances payées qui n'ont pas encore de date. C'est un
 * compteur ENREGISTRÉ, jamais déduit d'un calcul : un pack ne reçoit automatiquement une séance que s'il en a à
 * attribuer. Il n'augmente que pour des raisons précises, toutes dans ce module :
 *   - achat (ou réactivation d'une commande annulée) : séances payées − séances détenues ;
 *   - une de SES séances est annulée, reportée ou supprimée avant d'avoir eu lieu : + 1 ;
 *   - l'administration le retire d'une de SES séances à venir : + 1 ;
 *   - « + 1 séance » : + 1.
 * Il diminue de 1 à chaque séance attribuée, et quand une de ses séances annulées est reprogrammée. Ainsi, une séance
 * perdue pour une autre raison (suppression en base, ancienne erreur…) ne crée jamais de crédit caché qui serait
 * distribué au prochain ajout de séance à des clients que ce changement ne concerne pas.
 */

/** Connexion ou transaction : les fonctions du module s'exécutent dans la transaction verrouillée de l'appelant. */
export type Executor = PgDatabase<NodePgQueryResultHKT, Record<string, never>>;

/** Espace de verrous consultatifs PostgreSQL réservé aux packs (verrou par activité). */
const PACK_LOCK_SPACE = 73501;

/**
 * Exécute `work` dans une transaction qui détient le verrou des activités données : tant qu'elle n'est pas terminée,
 * aucune autre opération sur les packs de ces activités ne peut s'exécuter. Les verrous sont pris dans l'ordre
 * croissant pour éviter tout blocage mutuel. Une erreur annule tout (rien n'est enregistré à moitié).
 */
export async function withPackLock<T>(activityIds: number[], work: (tx: Executor) => Promise<T>): Promise<T> {
  const ids = [...new Set(activityIds.filter((id) => Number.isInteger(id) && id > 0))].sort((a, b) => a - b);
  return db.transaction(async (tx) => {
    for (const id of ids) await tx.execute(sql`select pg_advisory_xact_lock(${PACK_LOCK_SPACE}::int, ${id}::int)`);
    return work(tx);
  });
}

/** Erreur levée par le garde-fou de la base (déclencheur pack_guard) : l'opération donnerait une séance de trop. */
export function isPackGuardError(error: unknown): boolean {
  for (let current: unknown = error, depth = 0; current && depth < 5; depth += 1) {
    const { message, cause } = current as { message?: unknown; cause?: unknown };
    if (typeof message === "string" && message.includes("PACK_GUARD")) return true;
    current = cause;
  }
  return false;
}

/**
 * Séances déjà décomptées d'un abonnement : celles de son pack qui ont eu lieu (présent ou absent).
 * La table est nommée en toutes lettres : la requête qui l'utilise doit porter sur « subscriptions », sans alias.
 */
export const PACK_SESSIONS_USED = sql<number>`(select count(*) from attendances a join sessions s on s.id = a.session_id where a.subscription_id = subscriptions.id and s.status = 'scheduled' and s.starts_at <= now())::int`;

/** Séances détenues par un abonnement (séances maintenues, passées ou à venir). Même règle d'écriture que ci-dessus. */
const PACK_SESSIONS_HELD = sql<number>`(select count(*) from attendances a join sessions s on s.id = a.session_id where a.subscription_id = subscriptions.id and s.status = 'scheduled')::int`;

/**
 * Valeurs à enregistrer quand une commande devient active. Première activation (ou réactivation d'une commande
 * annulée) : toutes les séances payées qui ne sont pas détenues sont à attribuer. Abonnement déjà actif ou terminé :
 * rien ne change (un second clic, un second avis de paiement ne recréent pas de séances à attribuer).
 */
export function packOpeningValues(previousStatus: string) {
  return previousStatus === "pending" || previousStatus === "cancelled"
    ? { sessionsPending: sql<number>`greatest(${subscriptions.sessionsIncluded} - ${PACK_SESSIONS_HELD}, 0)` }
    : {};
}

/** Ajoute (delta > 0) ou retire (delta < 0) des séances à attribuer, sans jamais descendre sous 0. */
async function addPending(tx: Executor, subscriptionId: number, delta: number): Promise<void> {
  await tx
    .update(subscriptions)
    .set({ sessionsPending: sql`greatest(${subscriptions.sessionsPending} + ${delta}, 0)` })
    .where(eq(subscriptions.id, subscriptionId));
}

/** Séances détenues par un pack (sur des séances maintenues), de la plus proche à la plus lointaine. */
async function heldSessions(tx: Executor, subscriptionId: number) {
  return tx
    .select({ attendanceId: attendances.id, sessionId: attendances.sessionId, startsAt: sessions.startsAt })
    .from(attendances)
    .innerJoin(sessions, eq(sessions.id, attendances.sessionId))
    .where(and(eq(attendances.subscriptionId, subscriptionId), eq(sessions.status, "scheduled")))
    .orderBy(asc(sessions.startsAt));
}

/** Séances du pack qui ne sont pas encore attribuées (les séances annulées ou reportées ne comptent pas). */
export async function packSlotsLeft(subscriptionId: number, sessionsIncluded: number, tx: Executor = db): Promise<number> {
  const held = await heldSessions(tx, subscriptionId);
  return Math.max(sessionsIncluded - held.length, 0);
}

/**
 * Statut d'une présence à sa création. Une inscription faite alors que les présences sont déjà clôturées
 * (achat de dernière minute, ajout par l'administration) vaut confirmation : le participant vient de s'engager.
 * Activité sans confirmation de présence : l'inscrit est marqué présent d'office.
 */
export function newAttendanceState(startsAt: Date, confirmAttendance = true) {
  if (!confirmAttendance) {
    return { status: "confirmed" as const, respondedAt: new Date(), responseChannel: AUTO_CONFIRM_CHANNEL };
  }
  return isConfirmationClosed(startsAt)
    ? { status: "confirmed" as const, respondedAt: new Date(), responseChannel: LAST_MINUTE_CHANNEL }
    : { status: "pending" as const };
}

/** L'activité demande-t-elle la confirmation de présence ? */
export async function activityRequiresConfirmation(activityId: number, tx: Executor = db): Promise<boolean> {
  const row = (
    await tx.select({ confirmAttendance: activities.confirmAttendance }).from(activities).where(eq(activities.id, activityId)).limit(1)
  )[0];
  return row ? requiresConfirmation(row) : true;
}

/**
 * Places occupées par séance : tous les inscrits (abonnés rattachés à la séance, billets payés, ajouts manuels),
 * sauf ceux qui ont prévenu de leur absence. Un billet en attente de paiement ne réserve pas de place.
 */
export async function placesTaken(sessionIds: number[], tx: Executor = db): Promise<Map<number, number>> {
  if (sessionIds.length === 0) return new Map();
  const rows = await tx
    .select({ sessionId: attendances.sessionId, count: sql<number>`count(*)::int` })
    .from(attendances)
    .innerJoin(sessions, eq(sessions.id, attendances.sessionId))
    .where(
      and(
        inArray(attendances.sessionId, sessionIds),
        ne(attendances.status, "declined"),
        // Présences clôturées : un participant qui n'a pas confirmé libère sa place.
        sql`not (${attendances.status} = 'pending' and ${sessions.startsAt} <= now() + interval '${sql.raw(String(CONFIRMATION_CLOSE_HOURS))} hours')`,
      ),
    )
    .groupBy(attendances.sessionId);
  return new Map(rows.map((row) => [row.sessionId, row.count]));
}

export type PackParams = {
  userId: number;
  activityId: number;
  subscriptionId: number;
  sessionsIncluded: number;
  /**
   * Achat du pack : les séances à moins de 48 h (non commencées, avec des places) sont aussi attribuées, en
   * inscription de dernière minute (présence confirmée et verrouillée). Jamais quand le pack est complété plus tard
   * (séance ajoutée, annulée…) : le client ne se retrouve pas inscrit d'office à une séance imminente.
   */
  lastMinute?: boolean;
  /** Séance d'où l'administration vient de retirer le client : elle ne lui est pas réattribuée tout de suite. */
  skipSessionId?: number;
  /** Nombre maximal de séances à attribuer (séances à attribuer du pack). Sans limite : aperçu avant paiement. */
  limit?: number;
};

/**
 * Séances qu'un abonnement recevrait maintenant : les prochaines séances de l'activité encore ouvertes à la
 * confirmation de présence et non complètes, dans la limite des séances à attribuer dans le pack. Une séance
 * complète est sautée : le pack porte sur les suivantes.
 *  - fullBefore : séances complètes sautées avant la première séance du pack ;
 *  - unassigned : séances du pack qui n'ont pas encore de date (pas assez de séances ouvertes).
 * Sert à l'inscription comme à l'aperçu montré au client avant le paiement : les deux disent la même chose.
 */
export async function planPackSessions(
  params: PackParams,
  tx: Executor = db,
): Promise<{ sessions: { id: number; startsAt: Date }[]; fullBefore: number; unassigned: number }> {
  const free = await packSlotsLeft(params.subscriptionId, params.sessionsIncluded, tx);
  // Jamais plus que les séances à attribuer, ni plus que ce que le pack peut encore détenir.
  const slots = Math.max(Math.min(free, params.limit ?? free), 0);
  if (slots === 0) return { sessions: [], fullBefore: 0, unassigned: 0 };

  const upcoming = await tx
    .select({ id: sessions.id, startsAt: sessions.startsAt })
    .from(sessions)
    .where(
      and(
        eq(sessions.activityId, params.activityId),
        eq(sessions.status, "scheduled"),
        gt(
          sessions.startsAt,
          params.lastMinute ? new Date() : new Date(Date.now() + CONFIRMATION_CLOSE_HOURS * 60 * 60 * 1000),
        ),
      ),
    )
    .orderBy(asc(sessions.startsAt), asc(sessions.id));

  if (upcoming.length === 0) return { sessions: [], fullBefore: 0, unassigned: slots };

  const ids = upcoming.map((session) => session.id);
  // Une séance où le client a déjà une présence (autre pack, billet, ajout manuel, même retirée d'une annulation)
  // n'est jamais prise une seconde fois.
  const existing = await tx
    .select({ sessionId: attendances.sessionId })
    .from(attendances)
    .where(and(eq(attendances.userId, params.userId), inArray(attendances.sessionId, ids)));
  const known = new Set(existing.map((row) => row.sessionId));
  const [activity, taken] = await Promise.all([
    tx.select({ capacity: activities.capacity }).from(activities).where(eq(activities.id, params.activityId)).limit(1),
    placesTaken(ids, tx),
  ]);
  const capacity = activity[0]?.capacity ?? 0;
  const chosen: { id: number; startsAt: Date }[] = [];
  let fullBefore = 0;
  for (const session of upcoming) {
    if (chosen.length === slots) break;
    if (known.has(session.id) || session.id === params.skipSessionId) continue;
    if ((taken.get(session.id) ?? 0) < capacity) chosen.push(session);
    else if (chosen.length === 0) fullBefore += 1;
  }
  return { sessions: chosen, fullBefore, unassigned: slots - chosen.length };
}

/** Inscrit un abonné aux séances que son pack lui attribue (voir planPackSessions). À appeler sous withPackLock. */
async function assignPackSessions(tx: Executor, params: PackParams): Promise<number> {
  const { sessions: missing } = await planPackSessions(params, tx);
  if (missing.length === 0) return 0;
  const confirm = await activityRequiresConfirmation(params.activityId, tx);
  const inserted = await tx
    .insert(attendances)
    .values(
      missing.map((session) => ({
        sessionId: session.id,
        userId: params.userId,
        subscriptionId: params.subscriptionId,
        ...newAttendanceState(session.startsAt, confirm),
        token: randomToken(),
      })),
    )
    .onConflictDoNothing()
    .returning({ id: attendances.id });
  return inserted.length;
}

/**
 * Libère les séances en trop d'un pack (il en détient plus que payé) : les plus lointaines d'abord, jamais une séance
 * déjà commencée. `lastSessionId` (séance qui vient d'être reprogrammée) est libérée en dernier : le client garde sa
 * séance d'origine et rend la séance de remplacement. Renvoie les séances libérées. À appeler sous withPackLock.
 */
async function releaseExcess(
  tx: Executor,
  subscriptionId: number,
  sessionsIncluded: number,
  lastSessionId?: number,
): Promise<number[]> {
  const held = await heldSessions(tx, subscriptionId);
  const excess = held.length - sessionsIncluded;
  if (excess <= 0) return [];
  const now = Date.now();
  const released = held
    .filter((row) => row.startsAt.getTime() > now || row.sessionId === lastSessionId)
    .sort(
      (a, b) =>
        Number(a.sessionId === lastSessionId) - Number(b.sessionId === lastSessionId) ||
        b.startsAt.getTime() - a.startsAt.getTime(),
    )
    .slice(0, excess);
  if (released.length === 0) return [];
  await tx.delete(attendances).where(
    inArray(
      attendances.id,
      released.map((row) => row.attendanceId),
    ),
  );
  return released.map((row) => row.sessionId);
}

/** Présences d'un billet (sa seule date) ou d'un abonnement (prochaines séances du pack). À appeler sous withPackLock. */
export async function grantAttendancesIn(
  tx: Executor,
  subscription: Subscription,
  options: Pick<PackParams, "lastMinute" | "skipSessionId"> = {},
): Promise<void> {
  if (subscription.kind === "ticket") {
    if (!subscription.sessionId) return;
    const session = (
      await tx.select({ startsAt: sessions.startsAt }).from(sessions).where(eq(sessions.id, subscription.sessionId)).limit(1)
    )[0];
    if (!session) return;
    await tx
      .insert(attendances)
      .values({
        sessionId: subscription.sessionId,
        userId: subscription.userId,
        subscriptionId: subscription.id,
        ...newAttendanceState(session.startsAt, await activityRequiresConfirmation(subscription.activityId, tx)),
        token: randomToken(),
      })
      .onConflictDoNothing();
    return;
  }
  // Seules les séances à attribuer (compteur enregistré) peuvent recevoir une date.
  if (subscription.sessionsPending <= 0) return;
  const assigned = await assignPackSessions(tx, {
    userId: subscription.userId,
    activityId: subscription.activityId,
    subscriptionId: subscription.id,
    sessionsIncluded: subscription.sessionsIncluded,
    ...options,
    limit: subscription.sessionsPending,
  });
  if (assigned > 0) await addPending(tx, subscription.id, -assigned);
}

/**
 * Présences auxquelles donne droit une souscription payée :
 * les prochaines séances ouvertes pour un abonnement, la seule date achetée pour un billet.
 */
export async function grantAttendances(
  subscription: Subscription,
  options: Pick<PackParams, "lastMinute" | "skipSessionId"> = {},
): Promise<void> {
  await withPackLock([subscription.activityId], async (tx) => {
    // Relu sous le verrou : le pack a pu changer depuis que l'appelant l'a lu.
    const current = (await tx.select().from(subscriptions).where(eq(subscriptions.id, subscription.id)).limit(1))[0];
    if (current) await grantAttendancesIn(tx, current, options);
  });
}

/**
 * Attribue une date aux séances à attribuer des packs actifs d'une activité : les prochaines séances ouvertes
 * (à plus de 48 h, non complètes), les plus anciens abonnements d'abord. Un pack sans séance à attribuer ne reçoit
 * jamais rien, même s'il détient moins de séances que payé (écart d'origine inconnue : à l'administration de décider).
 * À appeler sous withPackLock, dans la même transaction que le changement.
 */
export async function reconcileActivityPacks(
  tx: Executor,
  activityId: number,
  options: { skipSessionId?: number; userId?: number } = {},
): Promise<void> {
  const { skipSessionId, userId } = options;
  const packs = await tx
    .select()
    .from(subscriptions)
    .where(
      and(
        eq(subscriptions.activityId, activityId),
        eq(subscriptions.kind, "membership"),
        eq(subscriptions.status, "active"),
        gt(subscriptions.sessionsPending, 0),
        userId ? eq(subscriptions.userId, userId) : undefined,
      ),
    )
    .orderBy(asc(subscriptions.createdAt), asc(subscriptions.id));
  for (const pack of packs) await grantAttendancesIn(tx, pack, { skipSessionId });
}

/** Packs (abonnements) inscrits à une séance, présence rattachée au pack. */
async function packHolders(tx: Executor, sessionId: number) {
  return tx
    .select({ subscription: subscriptions, attendanceId: attendances.id })
    .from(attendances)
    .innerJoin(subscriptions, eq(subscriptions.id, attendances.subscriptionId))
    .where(and(eq(attendances.sessionId, sessionId), eq(subscriptions.kind, "membership")))
    .orderBy(asc(subscriptions.createdAt), asc(subscriptions.id));
}

/**
 * Une séance détenue par ces packs ne compte plus (annulée, reportée, supprimée, ou client retiré) avant d'avoir eu
 * lieu : chacun a une séance à attribuer de plus — seulement s'il passe réellement sous ses séances payées (une
 * séance en trop retirée ne donne rien). Un pack terminé repart ; un abonnement annulé ne reçoit rien.
 * À appeler APRÈS le changement (la séance n'est plus détenue).
 */
async function creditReplacement(tx: Executor, packs: Subscription[]): Promise<void> {
  for (const listed of packs) {
    const pack = (await tx.select().from(subscriptions).where(eq(subscriptions.id, listed.id)).limit(1))[0];
    if (!pack || (pack.status !== "active" && pack.status !== "expired")) continue;
    const held = (await heldSessions(tx, pack.id)).length;
    if (held + pack.sessionsPending >= pack.sessionsIncluded) continue;
    await addPending(tx, pack.id, 1);
    if (pack.status === "expired") await tx.update(subscriptions).set({ status: "active" }).where(eq(subscriptions.id, pack.id));
  }
}

/**
 * Changement de formule (erreur d'achat corrigée par l'administration) : les séances à venir de l'ancienne activité
 * sont libérées et redeviennent à attribuer, le pack prend la taille de la nouvelle formule, puis les séances de la
 * nouvelle activité sont attribuées. Les séances déjà décomptées le restent. À appeler sous withPackLock (deux activités).
 */
export async function movePackToPlanIn(
  tx: Executor,
  subscriptionId: number,
  fromPlanId: number,
  target: { id: number; activityId: number; sessionsIncluded: number },
): Promise<void> {
  const pack = (await tx.select().from(subscriptions).where(and(eq(subscriptions.id, subscriptionId), eq(subscriptions.planId, fromPlanId))).limit(1))[0];
  if (!pack) return;
  const upcoming = (await heldSessions(tx, pack.id)).filter((row) => row.startsAt.getTime() > Date.now());
  // Toutes les présences à venir (même sur une séance annulée) quittent l'ancienne activité.
  await tx
    .delete(attendances)
    .where(and(eq(attendances.subscriptionId, pack.id), sql`${attendances.sessionId} in (select s.id from sessions s where s.starts_at > now())`));
  const heldAfter = (await heldSessions(tx, pack.id)).length;
  const pending = Math.max(
    Math.min(pack.sessionsPending + upcoming.length + (target.sessionsIncluded - pack.sessionsIncluded), target.sessionsIncluded - heldAfter),
    0,
  );
  const [updated] = await tx
    .update(subscriptions)
    .set({ planId: target.id, activityId: target.activityId, sessionsIncluded: target.sessionsIncluded, sessionsPending: pending })
    .where(eq(subscriptions.id, pack.id))
    .returning();
  if (updated?.status === "active") await grantAttendancesIn(tx, updated);
}

/** Version autonome de reconcileActivityPacks (sa propre transaction verrouillée). */
export async function fillMembershipSessions(
  activityId: number,
  options: { skipSessionId?: number; userId?: number } = {},
): Promise<void> {
  await withPackLock([activityId], (tx) => reconcileActivityPacks(tx, activityId, options));
}

/* ------------------------------------------------------------------------------------------------------------ */
/* Opérations de l'administration sur les séances et leurs inscrits (appelées par src/app/actions/admin.ts)     */
/* ------------------------------------------------------------------------------------------------------------ */

/** La séance compte-t-elle des abonnés rattachés à leur pack ? */
async function hasPackHolders(tx: Executor, sessionId: number): Promise<boolean> {
  const rows = await tx
    .select({ id: attendances.id })
    .from(attendances)
    .innerJoin(subscriptions, eq(subscriptions.id, attendances.subscriptionId))
    .where(and(eq(attendances.sessionId, sessionId), eq(subscriptions.kind, "membership")))
    .limit(1);
  return rows.length > 0;
}

/** Nouvelle séance : les packs à qui il manque des séances y sont inscrits. */
export async function createSessionWithPacks(values: typeof sessions.$inferInsert): Promise<SessionRow> {
  return withPackLock([values.activityId], async (tx) => {
    const [created] = await tx.insert(sessions).values(values).returning();
    await reconcileActivityPacks(tx, created!.activityId);
    return created!;
  });
}

export type SessionChangeResult =
  | { result: "ok"; before: SessionRow; after: SessionRow }
  | { result: "notFound" }
  /** Séance commencée (elle a eu lieu) avec des abonnés : l'annuler ou la reporter leur rendrait une séance consommée. */
  | { result: "startedWithPacks" };

/**
 * Modifie une séance (date, lieu, statut…) et remet les packs au juste compte, en une seule transaction :
 *  - annulée ou reportée : ses abonnés reçoivent une séance de remplacement (la prochaine à plus de 48 h) ;
 *  - reprogrammée : ses abonnés la retrouvent et rendent leur séance de remplacement ;
 *  - simple changement de date, d'heure, de lieu : aucun pack ne change de nombre de séances.
 * Une séance qui a commencé ne peut plus être annulée ni reportée si des abonnés y sont inscrits (elle est décomptée).
 */
export async function changeSession(
  id: number,
  values: Partial<Omit<typeof sessions.$inferInsert, "id" | "activityId">>,
): Promise<SessionChangeResult> {
  const activity = (await db.select({ activityId: sessions.activityId }).from(sessions).where(eq(sessions.id, id)).limit(1))[0];
  if (!activity) return { result: "notFound" };
  return withPackLock([activity.activityId], async (tx) => {
    const before = (await tx.select().from(sessions).where(eq(sessions.id, id)).limit(1))[0];
    if (!before) return { result: "notFound" } as const;
    const nextStatus = values.status ?? before.status;
    const stopping = before.status === "scheduled" && nextStatus !== "scheduled";
    const restarting = before.status !== "scheduled" && nextStatus === "scheduled";
    if (stopping && before.startsAt.getTime() <= Date.now() && (await hasPackHolders(tx, id))) {
      return { result: "startedWithPacks" } as const;
    }
    const holders = await packHolders(tx, id);
    const [after] = await tx.update(sessions).set(values).where(eq(sessions.id, id)).returning();

    // Annulée ou reportée : chacun de ses abonnés a une séance de remplacement à attribuer.
    if (stopping) await creditReplacement(tx, holders.map((row) => row.subscription));

    // Reprogrammée : ses abonnés la retrouvent. Le remplacement qui leur était dû est repris : s'il n'avait pas encore
    // de date, il est simplement effacé ; sinon la séance de remplacement (la plus lointaine) est libérée.
    if (restarting) {
      for (const { subscription: pack, attendanceId } of holders) {
        const current = (await tx.select().from(subscriptions).where(eq(subscriptions.id, pack.id)).limit(1))[0]!;
        if (current.status === "cancelled" || current.status === "pending") {
          // Abonnement annulé : il ne garde aucune séance à venir.
          if (after!.startsAt.getTime() > Date.now()) await tx.delete(attendances).where(eq(attendances.id, attendanceId));
          continue;
        }
        if (current.sessionsPending > 0) await addPending(tx, pack.id, -1);
        await releaseExcess(tx, pack.id, pack.sessionsIncluded, id);
      }
    }

    await reconcileActivityPacks(tx, before.activityId);
    return { result: "ok", before, after: after! } as const;
  });
}

export type DeleteSessionResult = "ok" | "notFound" | "startedWithPacks";

/**
 * Supprime une séance. Refusé si elle a eu lieu avec des abonnés (elle est décomptée de leur pack : la supprimer
 * leur rendrait une séance). Séance à venir : ses abonnés reçoivent une séance de remplacement.
 */
export async function deleteSessionWithPacks(id: number): Promise<DeleteSessionResult> {
  const row = (await db.select({ activityId: sessions.activityId }).from(sessions).where(eq(sessions.id, id)).limit(1))[0];
  if (!row) return "notFound";
  return withPackLock([row.activityId], async (tx) => {
    const session = (await tx.select().from(sessions).where(eq(sessions.id, id)).limit(1))[0];
    if (!session) return "notFound";
    if (session.status === "scheduled" && session.startsAt.getTime() <= Date.now() && (await hasPackHolders(tx, id))) {
      return "startedWithPacks";
    }
    // Séance maintenue (à venir) : ses abonnés ont une séance de remplacement à attribuer. Séance déjà annulée ou
    // reportée : leur remplacement a déjà été compté à l'annulation.
    const holders = session.status === "scheduled" ? (await packHolders(tx, id)).map((row) => row.subscription) : [];
    await tx.delete(sessions).where(eq(sessions.id, id));
    await creditReplacement(tx, holders);
    await reconcileActivityPacks(tx, session.activityId);
    return "ok";
  });
}

export type RemoveParticipantResult = "ok" | "notFound" | "consumed";

/**
 * Retire un inscrit d'une séance.
 *  - Séance d'un pack qui a déjà eu lieu : refusé (elle est décomptée ; la retirer offrirait une séance). Pour un
 *    absent, l'administration le marque absent.
 *  - Séance d'un pack à venir : par défaut la séance est PERDUE (rien n'est rendu : c'est ainsi que l'administration
 *    enlève une séance en trop). Seulement si `giveBack` (case « Rendre la séance au client ») : le client a une séance
 *    à attribuer de plus, donnée sur une autre séance que celle-ci (changement de date).
 *  - Billet ou ajout manuel : la présence est simplement retirée.
 */
export async function removeParticipant(
  attendanceId: number,
  sessionId: number,
  giveBack = false,
): Promise<RemoveParticipantResult> {
  const row = (await db.select({ activityId: sessions.activityId }).from(sessions).where(eq(sessions.id, sessionId)).limit(1))[0];
  if (!row) return "notFound";
  return withPackLock([row.activityId], async (tx) => {
    const current = (
      await tx
        .select({ attendance: attendances, session: sessions, subscription: subscriptions })
        .from(attendances)
        .innerJoin(sessions, eq(sessions.id, attendances.sessionId))
        .leftJoin(subscriptions, eq(subscriptions.id, attendances.subscriptionId))
        .where(and(eq(attendances.id, attendanceId), eq(attendances.sessionId, sessionId)))
        .limit(1)
    )[0];
    if (!current) return "notFound";
    const fromPack = current.subscription?.kind === "membership";
    if (fromPack && current.session.status === "scheduled" && current.session.startsAt.getTime() <= Date.now()) {
      return "consumed";
    }
    await tx.delete(attendances).where(eq(attendances.id, attendanceId));
    // Séance à venir de son pack, rendue sur demande explicite : une séance à attribuer de plus (une autre que celle-ci).
    // Sans la case cochée, rien n'est rendu : la séance est perdue et le site ne la redonnera jamais.
    if (giveBack && fromPack && current.session.status === "scheduled") await creditReplacement(tx, [current.subscription!]);
    if (fromPack) {
      await reconcileActivityPacks(tx, current.session.activityId, { skipSessionId: sessionId, userId: current.attendance.userId });
    }
    return "ok";
  });
}

export type AddParticipantResult =
  /** Ajouté hors abonnement (client sans pack, ou « hors pack » coché) : montant compté dans le chiffre d'affaires. */
  | "manual"
  /** Pris sur le pack, qui avait une séance à attribuer. */
  | "pack"
  /** Pris sur le pack complet : sa séance à venir la plus lointaine est libérée (le client change de date). */
  | "packSwapped"
  /** Pack complet sans séance à venir à libérer : refusé (cocher « hors pack » pour une séance en plus). */
  | "packFull"
  | "already"
  | "notFound";

/**
 * Ajout d'un client à une séance par l'administration (présence confirmée d'office).
 * Client avec un abonnement actif à l'activité : la séance est TOUJOURS prise sur son pack, sauf si l'administration
 * coche « hors pack » (séance vendue ou offerte en plus). Pack complet : le client change de date — sa séance à venir
 * la plus lointaine est libérée — de sorte qu'il ne détient jamais plus que ses séances payées.
 */
export async function addParticipant(params: {
  sessionId: number;
  userId: number;
  outsidePack: boolean;
  amountCents: number;
}): Promise<{ result: AddParticipantResult; releasedSessionId?: number }> {
  const row = (await db.select({ activityId: sessions.activityId }).from(sessions).where(eq(sessions.id, params.sessionId)).limit(1))[0];
  if (!row) return { result: "notFound" };
  return withPackLock([row.activityId], async (tx) => {
    const session = (await tx.select().from(sessions).where(eq(sessions.id, params.sessionId)).limit(1))[0];
    if (!session) return { result: "notFound" as const };
    const already = await tx
      .select({ id: attendances.id })
      .from(attendances)
      .where(and(eq(attendances.sessionId, session.id), eq(attendances.userId, params.userId)))
      .limit(1);
    if (already.length > 0) return { result: "already" as const };

    const base = {
      sessionId: session.id,
      userId: params.userId,
      status: "confirmed",
      respondedAt: new Date(),
      responseChannel: "administration",
      token: randomToken(),
    };
    const packs = params.outsidePack
      ? []
      : await tx
          .select()
          .from(subscriptions)
          .where(
            and(
              eq(subscriptions.userId, params.userId),
              eq(subscriptions.activityId, session.activityId),
              eq(subscriptions.kind, "membership"),
              eq(subscriptions.status, "active"),
            ),
          )
          .orderBy(asc(subscriptions.createdAt), asc(subscriptions.id));
    if (packs.length === 0) {
      await tx.insert(attendances).values({ ...base, subscriptionId: null, amountCents: params.amountCents });
      return { result: "manual" as const };
    }

    // Séance annulée ou reportée : elle ne compte pas, le client y est rattaché à son pack sans rien changer.
    if (session.status !== "scheduled") {
      await tx.insert(attendances).values({ ...base, subscriptionId: packs[0]!.id });
      return { result: "pack" as const };
    }
    // Pack qui a une séance à attribuer : elle reçoit cette date.
    for (const pack of packs) {
      if (pack.sessionsPending > 0 && (await packSlotsLeft(pack.id, pack.sessionsIncluded, tx)) > 0) {
        await tx.insert(attendances).values({ ...base, subscriptionId: pack.id });
        await addPending(tx, pack.id, -1);
        return { result: "pack" as const };
      }
    }

    // Pack complet : le client change de date. Sa séance à venir la plus lointaine (pas celle-ci) est libérée.
    let best: { pack: Subscription; attendanceId: number; sessionId: number; startsAt: Date } | null = null;
    for (const pack of packs) {
      const future = (await heldSessions(tx, pack.id)).filter((held) => held.startsAt.getTime() > Date.now());
      const farthest = future.at(-1);
      if (farthest && (!best || farthest.startsAt.getTime() > best.startsAt.getTime())) best = { pack, ...farthest };
    }
    if (!best) return { result: "packFull" as const };
    await tx.delete(attendances).where(eq(attendances.id, best.attendanceId));
    await tx.insert(attendances).values({ ...base, subscriptionId: best.pack.id });
    return { result: "packSwapped" as const, releasedSessionId: best.sessionId };
  });
}

/* ------------------------------------------------------------------------------------------------------------ */
/* Contrôle : packs qui détiennent plus de séances que payé (écarts anciens, à corriger par l'administration)      */
/* ------------------------------------------------------------------------------------------------------------ */

export type OverfilledPack = {
  subscriptionId: number;
  userId: number;
  firstName: string;
  lastName: string;
  activityId: number;
  activityName: string;
  sessionsIncluded: number;
  held: number;
  upcoming: { sessionId: number; startsAt: Date }[];
};

/** Packs (non annulés) qui détiennent plus de séances que leurs séances payées, avec leurs séances à venir. */
export async function listOverfilledPacks(): Promise<OverfilledPack[]> {
  const rows = await db.execute<{
    subscription_id: number;
    user_id: number;
    first_name: string;
    last_name: string;
    activity_id: number;
    activity_name: string;
    sessions_included: number;
    held: number;
  }>(sql`
    select sub.id as subscription_id, u.id as user_id, u.first_name, u.last_name, act.id as activity_id,
           act.name as activity_name, sub.sessions_included, count(*)::int as held
    from subscriptions sub
    join attendances a on a.subscription_id = sub.id
    join sessions s on s.id = a.session_id and s.status = 'scheduled'
    join users u on u.id = sub.user_id
    join activities act on act.id = sub.activity_id
    where sub.kind = 'membership' and sub.status <> 'cancelled'
    group by sub.id, u.id, act.id
    having count(*) > sub.sessions_included
    order by act.name, u.last_name, sub.id
  `);
  if (rows.rows.length === 0) return [];
  const upcoming = await db
    .select({ subscriptionId: attendances.subscriptionId, sessionId: sessions.id, startsAt: sessions.startsAt })
    .from(attendances)
    .innerJoin(sessions, eq(sessions.id, attendances.sessionId))
    .where(
      and(
        inArray(
          attendances.subscriptionId,
          rows.rows.map((row) => row.subscription_id),
        ),
        eq(sessions.status, "scheduled"),
        gt(sessions.startsAt, new Date()),
      ),
    )
    .orderBy(desc(sessions.startsAt));
  return rows.rows.map((row) => ({
    subscriptionId: row.subscription_id,
    userId: row.user_id,
    firstName: row.first_name,
    lastName: row.last_name,
    activityId: row.activity_id,
    activityName: row.activity_name,
    sessionsIncluded: row.sessions_included,
    held: row.held,
    upcoming: upcoming
      .filter((item) => item.subscriptionId === row.subscription_id)
      .map((item) => ({ sessionId: item.sessionId, startsAt: item.startsAt })),
  }));
}

export type PendingPack = {
  subscriptionId: number;
  userId: number;
  firstName: string;
  lastName: string;
  activityName: string;
  sessionsIncluded: number;
  sessionsPending: number;
};

/** Abonnements actifs qui ont des séances payées sans date : elles iront aux prochaines séances programmées. */
export async function listPendingPacks(): Promise<PendingPack[]> {
  const rows = await db.execute<{
    subscription_id: number;
    user_id: number;
    first_name: string;
    last_name: string;
    activity_name: string;
    sessions_included: number;
    sessions_pending: number;
  }>(sql`
    select sub.id as subscription_id, u.id as user_id, u.first_name, u.last_name, act.name as activity_name,
           sub.sessions_included, sub.sessions_pending
    from subscriptions sub
    join users u on u.id = sub.user_id
    join activities act on act.id = sub.activity_id
    where sub.kind = 'membership' and sub.status = 'active' and sub.sessions_pending > 0
    order by act.name, u.last_name, sub.id
  `);
  return rows.rows.map((row) => ({
    subscriptionId: row.subscription_id,
    userId: row.user_id,
    firstName: row.first_name,
    lastName: row.last_name,
    activityName: row.activity_name,
    sessionsIncluded: row.sessions_included,
    sessionsPending: row.sessions_pending,
  }));
}

/** L'administration décide qu'un pack n'a plus de séance à attribuer (crédit qui n'est pas dû). */
export async function clearPackPending(subscriptionId: number): Promise<void> {
  await db.update(subscriptions).set({ sessionsPending: 0 }).where(eq(subscriptions.id, subscriptionId));
}
