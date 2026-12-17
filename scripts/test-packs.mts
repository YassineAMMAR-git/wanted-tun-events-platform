/*
 * Banc d'essai des packs de séances : rejoue tous les cas (achat, annulation, report, reprogrammation, suppression,
 * ajout et retrait d'inscrits, concurrence, garde-fou de la base, 400 opérations aléatoires) avec le vrai code, et
 * vérifie après chaque opération qu'aucun pack ne détient plus de séances que payé.
 *
 * ⚠️ VIDE LES TABLES : uniquement sur une base de test dont le nom contient « test ». Exemple :
 *   DATABASE_URL=postgresql://postgres:…@127.0.0.1:5432/pack_test RESEND_API_KEY= npm run test:packs
 * (la base doit avoir le schéma : DATABASE_URL=… npx drizzle-kit push --force)
 */
import { and, eq, sql } from "drizzle-orm";
import { db, pool } from "@/db";
import { activities, attendances, categories, plans, sessions, subscriptions, users } from "@/db/schema";
import {
  addParticipant,
  changeSession,
  createSessionWithPacks,
  deleteSessionWithPacks,
  fillMembershipSessions,
  grantAttendances,
  grantAttendancesIn,
  isPackGuardError,
  listOverfilledPacks,
  removeParticipant,
  withPackLock,
} from "@/lib/packs";
import { activateSubscription, expireSubscriptions, membershipEndsAt } from "@/lib/subscriptions";
import { runSchemaUpgrades } from "@/lib/schema-upgrades";

const dbName = process.env.DATABASE_URL?.split("/").pop()?.split("?")[0] ?? "";
if (!dbName.includes("test")) throw new Error(`Base de test uniquement (nom contenant « test ») : « ${dbName} » refusée.`);
if (process.env.RESEND_API_KEY) throw new Error("Videz RESEND_API_KEY : aucun e-mail ne doit partir pendant les tests.");

const DAY = 24 * 60 * 60 * 1000;
const at = (days: number, hours = 0) => new Date(Date.now() + days * DAY + hours * 60 * 60 * 1000);
let failures = 0;
let checks = 0;
function expect(label: string, actual: unknown, expected: unknown) {
  checks += 1;
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  if (!ok) {
    failures += 1;
    console.log(`  ✗ ${label} : obtenu ${JSON.stringify(actual)}, attendu ${JSON.stringify(expected)}`);
  }
}

async function reset() {
  await db.execute(sql`truncate attendances, subscriptions, sessions, plans, activities, categories, users, notifications, payment_links restart identity cascade`);
}

let activityId = 0;
let planId = 0;
let userSeq = 0;
async function setup(capacity = 10) {
  await reset();
  const [cat] = await db.insert(categories).values({ name: "Club", slug: "club" }).returning();
  const [act] = await db
    .insert(activities)
    .values({ categoryId: cat!.id, name: "Chant", slug: "chant", kind: "recurring", capacity, priceCents: 1500, confirmAttendance: true })
    .returning();
  activityId = act!.id;
  const [plan] = await db.insert(plans).values({ activityId, name: "Pack 4", priceCents: 5000, sessionsIncluded: 4 }).returning();
  planId = plan!.id;
}
async function user() {
  userSeq += 1;
  const [u] = await db
    .insert(users)
    .values({ firstName: `Client${userSeq}`, lastName: "Test", email: `c${userSeq}-${Date.now()}@example.test`, passwordHash: "x" })
    .returning();
  return u!.id;
}
async function session(days: number, status = "scheduled", act = activityId) {
  const [s] = await db.insert(sessions).values({ activityId: act, startsAt: at(days), status }).returning();
  return s!.id;
}
async function buyPack(userId: number, included = 4, act = activityId) {
  const [sub] = await db
    .insert(subscriptions)
    .values({
      userId,
      kind: "membership",
      planId,
      activityId: act,
      status: "pending",
      paymentStatus: "pending",
      endsAt: membershipEndsAt(new Date()),
      sessionsIncluded: included,
    })
    .returning();
  await activateSubscription(sub!.id);
  return sub!.id;
}
/** Séances détenues par un pack (maintenues), triées par date. */
async function held(subId: number): Promise<number[]> {
  const rows = await db
    .select({ id: sessions.id })
    .from(attendances)
    .innerJoin(sessions, eq(sessions.id, attendances.sessionId))
    .where(and(eq(attendances.subscriptionId, subId), eq(sessions.status, "scheduled")))
    .orderBy(sessions.startsAt);
  return rows.map((r) => r.id);
}
/** Invariant global : aucun pack ne détient plus que ses séances payées ; aucune présence hors pack créée en douce. */
async function invariant(label: string, allowedManual = 0) {
  const over = await db.execute<{ id: number; held: number; inc: number }>(sql`
    select sub.id, count(a.id)::int held, sub.sessions_included inc from subscriptions sub
    join attendances a on a.subscription_id = sub.id join sessions s on s.id = a.session_id and s.status = 'scheduled'
    where sub.kind = 'membership' group by sub.id having count(a.id) > sub.sessions_included`);
  expect(`${label} — aucun pack au-delà de ses séances payées`, over.rows, []);
  const manual = await db.execute<{ n: number }>(sql`select count(*)::int n from attendances where subscription_id is null`);
  expect(`${label} — présences hors pack`, manual.rows[0]!.n, allowedManual);
}
/** Le temps passe : toutes les séances reculent de `days` jours. */
async function timePasses(days: number) {
  await db.execute(sql`update sessions set starts_at = starts_at - make_interval(days => ${days})`);
  await expireSubscriptions();
}

const scenarios: [string, () => Promise<void>][] = [];
const scenario = (name: string, run: () => Promise<void>) => scenarios.push([name, run]);

/* ------------------------------------------------------------------------------------------------ */

scenario("Achat d'un pack de 4 : les 4 prochaines séances à plus de 48 h", async () => {
  await setup();
  const s = [await session(3), await session(10), await session(17), await session(24), await session(31)];
  const u = await user();
  const p = await buyPack(u);
  expect("séances du pack", await held(p), s.slice(0, 4));
  await invariant("achat");
});

scenario("Achat à moins de 48 h : la séance proche est incluse (dernière minute)", async () => {
  await setup();
  const s = [await session(1), await session(8), await session(15), await session(22), await session(29)];
  const p = await buyPack(await user());
  expect("séances du pack", await held(p), s.slice(0, 4));
  await invariant("achat dernière minute");
});

scenario("Pack 4 puis pack 1 : 5 séances au total, jamais 6", async () => {
  await setup();
  const s = [];
  for (let i = 0; i < 7; i++) s.push(await session(3 + 7 * i));
  const u = await user();
  const p4 = await buyPack(u, 4);
  const p1 = await buyPack(u, 1);
  expect("pack 4", await held(p4), s.slice(0, 4));
  expect("pack 1", await held(p1), [s[4]]);
  const total = await db.execute<{ n: number }>(sql`select count(*)::int n from attendances where user_id = ${u}`);
  expect("total des présences du client", total.rows[0]!.n, 5);
  await invariant("pack 4 + pack 1");
});

scenario("Annulation d'une séance à venir : remplacée par la suivante", async () => {
  await setup();
  const s = [];
  for (let i = 0; i < 6; i++) s.push(await session(3 + 7 * i));
  const p = await buyPack(await user());
  const r = await changeSession(s[1]!, { status: "cancelled" });
  expect("résultat", r.result, "ok");
  expect("séances du pack", await held(p), [s[0], s[2], s[3], s[4]]);
  await invariant("annulation");
});

scenario("Annulation puis reprogrammation : le client garde l'originale et rend le remplacement", async () => {
  await setup();
  const s = [];
  for (let i = 0; i < 6; i++) s.push(await session(3 + 7 * i));
  const p = await buyPack(await user());
  await changeSession(s[1]!, { status: "cancelled" });
  await changeSession(s[1]!, { status: "scheduled" });
  expect("séances du pack", await held(p), s.slice(0, 4));
  await invariant("reprogrammation");
});

scenario("Report puis nouvelle date + reprogrammation en une seule modification", async () => {
  await setup();
  const s = [];
  for (let i = 0; i < 6; i++) s.push(await session(3 + 7 * i));
  const p = await buyPack(await user());
  await changeSession(s[0]!, { status: "postponed" });
  await changeSession(s[0]!, { status: "scheduled", startsAt: at(5) });
  expect("séances du pack", await held(p), s.slice(0, 4));
  await invariant("report + nouvelle date");
});

scenario("Report reprogrammé APRÈS la séance de remplacement : le client garde l'originale", async () => {
  await setup();
  const s = [];
  for (let i = 0; i < 6; i++) s.push(await session(3 + 7 * i));
  const p = await buyPack(await user());
  await changeSession(s[1]!, { status: "postponed" }); // remplacement = s[4]
  await changeSession(s[1]!, { status: "scheduled", startsAt: at(60) });
  expect("séances du pack", await held(p), [s[0], s[2], s[3], s[1]]);
  await invariant("report tardif");
});

scenario("Bascule annulée/maintenue 6 fois de suite : toujours 4 séances", async () => {
  await setup();
  const s = [];
  for (let i = 0; i < 8; i++) s.push(await session(3 + 7 * i));
  const p = await buyPack(await user());
  for (let i = 0; i < 6; i++) {
    await changeSession(s[2]!, { status: i % 2 === 0 ? "cancelled" : "scheduled" });
    await invariant(`bascule ${i}`);
  }
  expect("séances du pack", await held(p), s.slice(0, 4));
});

scenario("Report sans séance disponible, nouvelle séance créée, puis reprogrammation", async () => {
  await setup();
  const s = [];
  for (let i = 0; i < 4; i++) s.push(await session(3 + 7 * i));
  const p = await buyPack(await user());
  await changeSession(s[3]!, { status: "postponed" });
  expect("3 séances, 1 sans date", (await held(p)).length, 3);
  const extra = (await createSessionWithPacks({ activityId, startsAt: at(40), status: "scheduled" })).id;
  expect("la nouvelle séance comble le pack", await held(p), [s[0], s[1], s[2], extra]);
  await changeSession(s[3]!, { status: "scheduled" });
  expect("reprogrammée : la nouvelle séance est rendue", await held(p), s.slice(0, 4));
  await invariant("report sans place");
});

scenario("Séance reportée puis remplacée par une séance dupliquée + ajout manuel des abonnés", async () => {
  await setup();
  const s = [];
  for (let i = 0; i < 6; i++) s.push(await session(3 + 7 * i));
  const u = await user();
  const p = await buyPack(u);
  await changeSession(s[1]!, { status: "postponed" }); // remplacement automatique = s[4]
  const dup = (await createSessionWithPacks({ activityId, startsAt: at(12), status: "scheduled" })).id;
  const r = await addParticipant({ sessionId: dup, userId: u, outsidePack: false, amountCents: 1500 });
  expect("ajout sur le pack complet = changement de date", r.result, "packSwapped");
  expect("la séance la plus lointaine est rendue", r.releasedSessionId, s[4]);
  expect("séances du pack", (await held(p)).length, 4);
  await invariant("dupliquée + ajout manuel");
});

scenario("Annuler ou reporter une séance qui a déjà eu lieu : refusé", async () => {
  await setup();
  const past = await session(-2);
  const s = [past, await session(5), await session(12), await session(19), await session(26)];
  const p = await buyPack(await user());
  // le client était inscrit à la séance passée (pack acheté avant) : on reconstitue son pack
  await db.delete(attendances);
  const userId = (await db.select().from(subscriptions).where(eq(subscriptions.id, p)))[0]!.userId;
  for (const id of [past, s[1]!, s[2]!, s[3]!]) {
    await db.insert(attendances).values({ sessionId: id, userId, subscriptionId: p, token: `t${id}` });
  }
  for (const status of ["cancelled", "postponed"] as const) {
    const r = await changeSession(past, { status });
    expect(`${status} d'une séance passée`, r.result, "startedWithPacks");
  }
  const d = await deleteSessionWithPacks(past);
  expect("suppression d'une séance passée", d, "startedWithPacks");
  expect("séances du pack inchangées", await held(p), [past, s[1], s[2], s[3]]);
  await invariant("séance passée");
});

scenario("Supprimer une séance à venir : remplacée par la suivante", async () => {
  await setup();
  const s = [];
  for (let i = 0; i < 6; i++) s.push(await session(3 + 7 * i));
  const p = await buyPack(await user());
  expect("suppression", await deleteSessionWithPacks(s[0]!), "ok");
  expect("séances du pack", await held(p), [s[1], s[2], s[3], s[4]]);
  await invariant("suppression");
});

scenario("Retirer un abonné : séance passée refusée ; séance à venir remplacée ailleurs", async () => {
  await setup();
  const s = [];
  for (let i = 0; i < 6; i++) s.push(await session(3 + 7 * i));
  const u = await user();
  const p = await buyPack(u);
  await timePasses(4); // s[0] a eu lieu
  const att = async (sessionId: number) =>
    (await db.select().from(attendances).where(and(eq(attendances.sessionId, sessionId), eq(attendances.userId, u))))[0]!.id;
  expect("retrait d'une séance passée", await removeParticipant(await att(s[0]!), s[0]!), "consumed");
  expect("retrait d'une séance à venir, rendue", await removeParticipant(await att(s[2]!), s[2]!, true), "ok");
  expect("séances du pack", await held(p), [s[0], s[1], s[3], s[4]]);
  await invariant("retrait");
});

scenario("Retirer une séance en trop (case non cochée) : perdue, jamais redonnée ensuite", async () => {
  await setup();
  const s = [];
  for (let i = 0; i < 4; i++) s.push(await session(3 + 7 * i));
  const u = await user();
  const p = await buyPack(u, 2);
  expect("pack avant", await held(p), [s[0], s[1]]);
  const a = (await db.select().from(attendances).where(and(eq(attendances.sessionId, s[1]!), eq(attendances.userId, u))))[0]!;
  expect("retrait sans rendre", await removeParticipant(a.id, s[1]!), "ok");
  const pendingOf = async () => (await db.select().from(subscriptions).where(eq(subscriptions.id, p)))[0]!.sessionsPending;
  expect("séances du pack après retrait", await held(p), [s[0]]);
  expect("aucune séance à attribuer", await pendingOf(), 0);
  await createSessionWithPacks({ activityId, startsAt: at(40), status: "scheduled" });
  await changeSession(s[2]!, { status: "cancelled" });
  await changeSession(s[2]!, { status: "scheduled" });
  await deleteSessionWithPacks(s[3]!);
  expect("toujours rien de redonné", await held(p), [s[0]]);
  expect("toujours aucune séance à attribuer", await pendingOf(), 0);
  await invariant("retrait sans rendre");
});

scenario("Ajout manuel : pack avec une place / pack complet / hors pack / pack sans séance à venir", async () => {
  await setup();
  const s = [];
  for (let i = 0; i < 3; i++) s.push(await session(3 + 7 * i));
  const u = await user();
  const p = await buyPack(u); // 3 séances, 1 sans date
  const extra = await session(30); // créée sans passer par les packs
  expect("pack avec une place", (await addParticipant({ sessionId: extra, userId: u, outsidePack: false, amountCents: 1500 })).result, "pack");
  expect("pack", (await held(p)).length, 4);
  const another = await session(37);
  const swap = await addParticipant({ sessionId: another, userId: u, outsidePack: false, amountCents: 1500 });
  expect("pack complet", swap.result, "packSwapped");
  const third = await session(44);
  expect("hors pack coché", (await addParticipant({ sessionId: third, userId: u, outsidePack: true, amountCents: 1500 })).result, "manual");
  expect("déjà inscrit", (await addParticipant({ sessionId: third, userId: u, outsidePack: false, amountCents: 0 })).result, "already");
  expect("pack toujours à 4", (await held(p)).length, 4);
  await invariant("ajout manuel", 1);
  // pack dont toutes les séances sont passées
  await timePasses(60);
  await db.update(subscriptions).set({ status: "active" }).where(eq(subscriptions.id, p));
  const later = await session(5);
  expect("pack complet sans séance à venir", (await addParticipant({ sessionId: later, userId: u, outsidePack: false, amountCents: 0 })).result, "packFull");
  await invariant("pack sans séance à venir", 1);
});

scenario("Deux packs du même client : l'annulation remplace sans chevauchement", async () => {
  await setup();
  const s = [];
  for (let i = 0; i < 10; i++) s.push(await session(3 + 7 * i));
  const u = await user();
  const a = await buyPack(u, 4);
  const b = await buyPack(u, 4);
  await changeSession(s[1]!, { status: "cancelled" });
  expect("pack A", await held(a), [s[0], s[2], s[3], s[8]]);
  expect("pack B", await held(b), s.slice(4, 8));
  await changeSession(s[1]!, { status: "scheduled" });
  expect("pack A après reprogrammation", await held(a), s.slice(0, 4));
  expect("pack B inchangé", await held(b), s.slice(4, 8));
  await invariant("deux packs");
});

scenario("Pack terminé : reprogrammer une séance qu'il avait laissée ne lui en redonne pas", async () => {
  await setup();
  const s = [];
  for (let i = 0; i < 6; i++) s.push(await session(3 + 7 * i));
  const p = await buyPack(await user());
  await changeSession(s[1]!, { status: "postponed" }); // remplacement s[4]
  await timePasses(40); // toutes les séances du pack ont eu lieu
  const sub = (await db.select().from(subscriptions).where(eq(subscriptions.id, p)))[0]!;
  expect("pack terminé", sub.status, "expired");
  await changeSession(s[1]!, { status: "scheduled", startsAt: at(10) });
  expect("toujours 4 séances", (await held(p)).length, 4);
  expect("pas inscrit à la séance reprogrammée", (await held(p)).includes(s[1]!), false);
  await invariant("pack terminé");
});

scenario("Reprogrammation alors que la séance de remplacement est déjà passée", async () => {
  await setup();
  const s = [];
  for (let i = 0; i < 6; i++) s.push(await session(3 + 7 * i));
  const p = await buyPack(await user());
  await changeSession(s[3]!, { status: "postponed" }); // remplacement s[4] (jour 31)
  await timePasses(33); // s[0..2] et s[4] ont eu lieu
  await changeSession(s[3]!, { status: "scheduled", startsAt: at(5) });
  expect("4 séances", (await held(p)).length, 4);
  expect("la séance reprogrammée est rendue (le remplacement a déjà été consommé)", (await held(p)).includes(s[3]!), false);
  await invariant("remplacement passé");
});

scenario("Changement de date simple (séance maintenue) : aucun changement de compte", async () => {
  await setup();
  const s = [];
  for (let i = 0; i < 6; i++) s.push(await session(3 + 7 * i));
  const p = await buyPack(await user());
  await changeSession(s[0]!, { startsAt: at(50) });
  await changeSession(s[2]!, { startsAt: at(-1) });
  expect("4 séances", (await held(p)).length, 4);
  await invariant("changement de date");
});

scenario("Séance offerte (+1) et changement de formule", async () => {
  await setup();
  const s = [];
  for (let i = 0; i < 8; i++) s.push(await session(3 + 7 * i));
  const p = await buyPack(await user());
  await db.update(subscriptions).set({ sessionsIncluded: 5, sessionsPending: 1 }).where(eq(subscriptions.id, p));
  await grantAttendances((await db.select().from(subscriptions).where(eq(subscriptions.id, p)))[0]!);
  expect("+1 séance", (await held(p)).length, 5);
  await invariant("+1");
});

scenario("Capacité : une séance complète est sautée", async () => {
  await setup(1);
  const s = [];
  for (let i = 0; i < 6; i++) s.push(await session(3 + 7 * i));
  const p1 = await buyPack(await user(), 2);
  const p2 = await buyPack(await user(), 2);
  expect("pack 1", await held(p1), [s[0], s[1]]);
  expect("pack 2", await held(p2), [s[2], s[3]]);
  await invariant("capacité");
});

scenario("Garde-fou de la base : insertion directe au-delà du pack refusée", async () => {
  await setup();
  const s = [];
  for (let i = 0; i < 6; i++) s.push(await session(3 + 7 * i));
  const u = await user();
  const p = await buyPack(u);
  let refused = false;
  try {
    await db.insert(attendances).values({ sessionId: s[5]!, userId: u, subscriptionId: p, token: "direct" });
  } catch (error) {
    refused = isPackGuardError(error);
  }
  expect("insertion directe refusée", refused, true);
  // reprogrammation « à la main » sans libérer le remplacement : refusée à la validation
  await changeSession(s[1]!, { status: "cancelled" });
  refused = false;
  try {
    await db.update(sessions).set({ status: "scheduled" }).where(eq(sessions.id, s[1]!));
  } catch (error) {
    refused = isPackGuardError(error);
  }
  expect("reprogrammation directe refusée", refused, true);
  // rattachement d'une présence hors pack à un pack complet : refusé
  await db.insert(attendances).values({ sessionId: s[5]!, userId: u, subscriptionId: null, token: "manual" });
  refused = false;
  try {
    await db.update(attendances).set({ subscriptionId: p }).where(eq(attendances.token, "manual"));
  } catch (error) {
    refused = isPackGuardError(error);
  }
  expect("rattachement direct refusé", refused, true);
  await invariant("garde-fou", 1);
});

scenario("Concurrence : activations, créations et annulations simultanées", async () => {
  await setup();
  const s = [];
  for (let i = 0; i < 4; i++) s.push(await session(3 + 7 * i));
  const users_ = await Promise.all(Array.from({ length: 6 }, () => user()));
  const subs = [];
  for (const u of users_) {
    const [sub] = await db
      .insert(subscriptions)
      .values({ userId: u, kind: "membership", planId, activityId, status: "pending", paymentStatus: "pending", endsAt: at(365), sessionsIncluded: 4 })
      .returning();
    subs.push(sub!.id);
  }
  // chaque pack activé 3 fois en même temps (webhook, retour client, administration)
  await Promise.all(subs.flatMap((id) => [activateSubscription(id), activateSubscription(id), activateSubscription(id)]));
  await invariant("activations simultanées");
  // 8 séances créées en même temps (double clic, onglets)
  await Promise.all(Array.from({ length: 8 }, (_, i) => createSessionWithPacks({ activityId, startsAt: at(40 + i), status: "scheduled" })));
  await invariant("créations simultanées");
  // annulations / reprogrammations / remplissages simultanés
  await Promise.all([
    changeSession(s[0]!, { status: "cancelled" }),
    changeSession(s[1]!, { status: "postponed" }),
    fillMembershipSessions(activityId),
    changeSession(s[0]!, { status: "scheduled" }),
    fillMembershipSessions(activityId),
    changeSession(s[1]!, { status: "scheduled" }),
  ]);
  await invariant("changements simultanés");
  for (const id of subs) expect(`pack ${id}`, (await held(id)).length, 4);
});

scenario("Client non concerné : une séance perdue autrement ne lui est jamais redonnée à l'ajout d'une séance", async () => {
  await setup();
  const s = [];
  for (let i = 0; i < 4; i++) s.push(await session(3 + 7 * i));
  const a = await buyPack(await user()); // 4 séances, rien à attribuer
  const b = await buyPack(await user(), 6); // 4 séances, 2 à attribuer
  // Séance perdue pour une raison inconnue (ancienne erreur, modification en base) : crédit caché dans l'ancien calcul.
  await db.execute(sql`delete from attendances where subscription_id = ${a} and session_id = ${s[3]!}`);
  const n1 = (await createSessionWithPacks({ activityId, startsAt: at(40), status: "scheduled" })).id;
  const n2 = (await createSessionWithPacks({ activityId, startsAt: at(47), status: "scheduled" })).id;
  const n3 = (await createSessionWithPacks({ activityId, startsAt: at(54), status: "scheduled" })).id;
  expect("le client non concerné ne reçoit rien", await held(a), [s[0], s[1], s[2]]);
  expect("le client à qui il reste des séances payées les reçoit, pas plus", await held(b), [...s, n1, n2]);
  expect("la troisième nouvelle séance ne va à personne", (await db.select().from(attendances).where(eq(attendances.sessionId, n3))).length, 0);
  await invariant("client non concerné");
});

scenario("Pack de 12 avec 4 séances programmées : chaque nouvelle séance lui revient, jamais aux packs complets", async () => {
  await setup();
  const s = [];
  for (let i = 0; i < 4; i++) s.push(await session(3 + 7 * i));
  const p12 = await buyPack(await user(), 12);
  const p4 = await buyPack(await user(), 4);
  expect("pack 12 : 4 séances", (await held(p12)).length, 4);
  for (let i = 0; i < 10; i++) await createSessionWithPacks({ activityId, startsAt: at(31 + 7 * i), status: "scheduled" });
  expect("pack 12 : 12 séances", (await held(p12)).length, 12);
  expect("pack 4 : toujours 4", (await held(p4)).length, 4);
  await changeSession(s[1]!, { status: "cancelled" });
  expect("annulation : pack 12 toujours 12", (await held(p12)).length, 12);
  expect("annulation : pack 4 toujours 4", (await held(p4)).length, 4);
  await invariant("pack 12");
});

scenario("Fuzz : 600 opérations aléatoires — aucun pack ne gagne de séance sans raison", async () => {
  await setup(6);
  let seed = 12345;
  const rand = (n: number) => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return seed % n;
  };
  for (let i = 0; i < 10; i++) await session(1 + 3 * i);
  const clients = [];
  for (let i = 0; i < 8; i++) clients.push(await user());
  let manualAllowed = 0;
  /** Séances détenues + séances à attribuer, par pack : ne doit jamais augmenter (sauf achat ou + 1 séance sur CE pack). */
  const credit = async () =>
    new Map(
      (
        await db.execute<{ id: number; total: number; inc: number }>(sql`
          select sub.id, sub.sessions_included inc, sub.sessions_pending + (select count(*) from attendances a join sessions s
            on s.id = a.session_id where a.subscription_id = sub.id and s.status = 'scheduled')::int total
          from subscriptions sub where sub.kind = 'membership' and sub.status <> 'cancelled'`)
      ).rows.map((row) => [row.id, row]),
    );
  let previous = await credit();
  for (let step = 0; step < 600; step++) {
    let extended = 0;
    const all = await db.select().from(sessions).where(eq(sessions.activityId, activityId));
    const pick = all[rand(all.length)];
    const op = rand(11);
    try {
      if (op === 0) await buyPack(clients[rand(clients.length)]!, 1 + rand(5));
      else if (op === 1 && pick) await changeSession(pick.id, { status: "cancelled" });
      else if (op === 2 && pick) await changeSession(pick.id, { status: "postponed" });
      else if (op === 3 && pick) await changeSession(pick.id, { status: "scheduled", ...(rand(2) ? { startsAt: at(rand(30) - 3) } : {}) });
      else if (op === 4 && pick) await changeSession(pick.id, { startsAt: at(rand(30) - 3) });
      else if (op === 5 && pick) await deleteSessionWithPacks(pick.id);
      else if (op === 6) await createSessionWithPacks({ activityId, startsAt: at(rand(30)), status: "scheduled" });
      else if (op === 7 && pick) {
        const outside = rand(4) === 0;
        const r = await addParticipant({ sessionId: pick.id, userId: clients[rand(clients.length)]!, outsidePack: outside, amountCents: 0 });
        if (r.result === "manual") manualAllowed += 1;
      } else if (op === 8 && pick) {
        const atts = await db.select().from(attendances).where(eq(attendances.sessionId, pick.id));
        const a = atts[rand(Math.max(atts.length, 1))];
        if (a) {
          const r = await removeParticipant(a.id, pick.id, rand(2) === 0);
          if (r === "ok" && a.subscriptionId === null) manualAllowed -= 1;
        }
      } else if (op === 9) await timePasses(1 + rand(3));
      else if (op === 10) {
        const packs = await db.select().from(subscriptions).where(eq(subscriptions.status, "active"));
        const p = packs[rand(Math.max(packs.length, 1))];
        if (p) {
          await withPackLock([activityId], async (tx) => {
            const [u] = await tx
              .update(subscriptions)
              .set({ sessionsIncluded: p.sessionsIncluded + 1, sessionsPending: p.sessionsPending + 1 })
              .where(eq(subscriptions.id, p.id))
              .returning();
            extended = p.id;
            await grantAttendancesIn(tx, u!);
          });
        }
      }
    } catch (error) {
      failures += 1;
      console.log(`  ✗ étape ${step} (op ${op}) : erreur`, error instanceof Error ? error.message : error);
    }
    // les présences hors pack supprimées en cascade avec une séance ne sont plus comptées
    const manual = await db.execute<{ n: number }>(sql`select count(*)::int n from attendances where subscription_id is null`);
    manualAllowed = Math.min(manualAllowed, manual.rows[0]!.n);
    await invariant(`fuzz étape ${step} (op ${op})`, manualAllowed);
    const now = await credit();
    for (const [id, row] of now) {
      const before = previous.get(id);
      if (row.total > row.inc) expect(`fuzz étape ${step} : pack ${id} détenues + à attribuer ≤ payées`, row.total, row.inc);
      if (before && id !== extended && row.total > before.total) {
        expect(`fuzz étape ${step} (op ${op}) : le crédit du pack ${id} n'augmente pas`, row.total, before.total);
      }
    }
    previous = now;
    if (failures > 20) break;
  }
  const overfilled = await listOverfilledPacks();
  expect("listOverfilledPacks vide", overfilled.length, 0);
});

/* ------------------------------------------------------------------------------------------------ */

await runSchemaUpgrades();
for (const [name, run] of scenarios) {
  const before = failures;
  try {
    await run();
  } catch (error) {
    failures += 1;
    console.log(`  ✗ exception :`, error);
  }
  console.log(`${failures === before ? "✓" : "✗"} ${name}`);
}
console.log(`\n${checks} vérifications, ${failures} échec(s)`);
await pool.end();
process.exit(failures > 0 ? 1 : 0);
