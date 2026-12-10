import { sql } from "drizzle-orm";
import { db } from "@/db";

/* ------------------------------------------------------------------------------------------------------------ */
/* Garde-fou dans la base de données                                                                            */
/* ------------------------------------------------------------------------------------------------------------ */

/**
 * Déclencheurs installés au démarrage (src/lib/schema-upgrades.ts). Ils refusent, quelle que soit leur origine :
 *  - l'inscription d'un abonné à une séance maintenue, ou le rattachement d'une présence à un pack, quand le pack
 *    détient déjà toutes ses séances payées ;
 *  - la reprogrammation d'une séance (annulée/reportée → maintenue) si, à la fin de la transaction, un de ses abonnés
 *    détient plus de séances que payé (le code libère d'abord la séance de remplacement, dans la même transaction).
 * Ils ne suppriment jamais rien : ils empêchent seulement l'opération fautive. Les écarts anciens restent visibles
 * dans l'administration (Abonnements → « Packs à vérifier »).
 */
const PACK_GUARD_FUNCTIONS = [
  sql.raw(`
create or replace function pack_guard_attendance() returns trigger language plpgsql as $$
declare
  included integer;
  held integer;
begin
  if new.subscription_id is null then return new; end if;
  if tg_op = 'UPDATE' and new.subscription_id is not distinct from old.subscription_id
     and new.session_id is not distinct from old.session_id then
    return new;
  end if;
  select sub.sessions_included into included from subscriptions sub
    where sub.id = new.subscription_id and sub.kind = 'membership';
  if included is null then return new; end if;
  if not exists (select 1 from sessions s where s.id = new.session_id and s.status = 'scheduled') then return new; end if;
  perform pg_advisory_xact_lock(73502, new.subscription_id);
  select count(*) into held from attendances a join sessions s on s.id = a.session_id
    where a.subscription_id = new.subscription_id and s.status = 'scheduled' and a.id <> new.id;
  if held >= included then
    raise exception 'PACK_GUARD: le pack % détient déjà ses % séances payées', new.subscription_id, included;
  end if;
  return new;
end $$`),
  sql.raw(`
create or replace function pack_guard_session() returns trigger language plpgsql as $$
declare
  over record;
begin
  select a.subscription_id, sub.sessions_included into over
  from attendances a
  join subscriptions sub on sub.id = a.subscription_id and sub.kind = 'membership'
  where a.session_id = new.id
    and (select count(*) from attendances b join sessions s on s.id = b.session_id
         where b.subscription_id = a.subscription_id and s.status = 'scheduled') > sub.sessions_included
  limit 1;
  if found then
    raise exception 'PACK_GUARD: la séance % ferait dépasser au pack % ses % séances payées',
      new.id, over.subscription_id, over.sessions_included;
  end if;
  return null;
end $$`),
];

const PACK_GUARD_TRIGGERS = {
  pack_guard_attendance: sql.raw(`
create trigger pack_guard_attendance before insert or update of subscription_id, session_id on attendances
for each row execute function pack_guard_attendance()`),
  pack_guard_session: sql.raw(`
create constraint trigger pack_guard_session after update of status on sessions
deferrable initially deferred
for each row when (new.status = 'scheduled' and old.status is distinct from 'scheduled')
execute function pack_guard_session()`),
};

/** Installe (ou met à jour) le garde-fou. Les déclencheurs ne sont créés que s'ils manquent : aucun verrou de table sinon. */
export async function installPackGuard(): Promise<void> {
  for (const statement of PACK_GUARD_FUNCTIONS) await db.execute(statement);
  const existing = await db.execute<{ tgname: string }>(
    sql`select tgname from pg_trigger where tgname in ('pack_guard_attendance', 'pack_guard_session') and not tgisinternal`,
  );
  const present = new Set(existing.rows.map((row) => row.tgname));
  for (const [name, statement] of Object.entries(PACK_GUARD_TRIGGERS)) {
    if (!present.has(name)) await db.execute(statement);
  }
}
