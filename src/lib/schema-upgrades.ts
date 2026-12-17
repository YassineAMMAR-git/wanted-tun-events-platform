import { sql } from "drizzle-orm";
import { db } from "@/db";
import { autoConfirmAttendances } from "@/lib/attendance-confirmation";
import { installPackGuard } from "@/lib/pack-guard";

/**
 * Mises à niveau de la base, exécutées au démarrage du serveur (voir src/instrumentation.ts) avant toute requête :
 * le code peut être déployé sans lancer « drizzle-kit push » à la main. Chaque étape est sans effet si elle est déjà faite.
 */
export async function runSchemaUpgrades(): Promise<void> {
  // Séances à attribuer, enregistrées par pack (voir src/lib/packs.ts). À l'ajout de la colonne, une seule fois :
  // les abonnements actifs et payés reprennent leurs séances payées sans date (payées − détenues), pour que les
  // clients qui attendent une date ne perdent rien. Ces packs sont listés dans Administration → Abonnements.
  const pendingColumn = await db.execute(sql`
    select 1 from information_schema.columns where table_name = 'subscriptions' and column_name = 'sessions_pending'
  `);
  if (pendingColumn.rows.length === 0) {
    await db.transaction(async (tx) => {
      await tx.execute(sql`alter table subscriptions add column if not exists sessions_pending integer not null default 0`);
      await tx.execute(sql`
        update subscriptions sub
        set sessions_pending = greatest(sub.sessions_included - (
          select count(*) from attendances a join sessions s on s.id = a.session_id
          where a.subscription_id = sub.id and s.status = 'scheduled'
        ), 0)
        where sub.kind = 'membership' and sub.status = 'active' and sub.payment_status = 'paid'
      `);
    });
  }

  // Garde-fou des packs : la base refuse toute opération qui donnerait à un client plus de séances que payé.
  await installPackGuard();

  // Annonces de nouvelles séances : désinscription par lien.
  await db.execute(sql`alter table users add column if not exists announcements_opt_out boolean not null default false`);
  await db.execute(sql`alter table users add column if not exists unsubscribe_token varchar(64)`);
  await db.execute(sql`create unique index if not exists users_unsubscribe_token_unique on users (unsubscribe_token)`);

  // Équipe : invitations (manager, coach…) et périmètre des coachs.
  await db.execute(sql`
    create table if not exists staff_invitations (
      id serial primary key,
      user_id integer not null references users(id) on delete cascade,
      token_hash varchar(64) not null,
      expires_at timestamptz not null,
      profile_completed_at timestamptz,
      invited_by integer references users(id) on delete set null,
      created_at timestamptz not null default now()
    )
  `);
  await db.execute(sql`create unique index if not exists staff_invitations_user_unique on staff_invitations (user_id)`);
  await db.execute(sql`create unique index if not exists staff_invitations_token_hash_unique on staff_invitations (token_hash)`);
  await db.execute(sql`
    create table if not exists coach_scopes (
      id serial primary key,
      user_id integer not null references users(id) on delete cascade,
      category_id integer references categories(id) on delete cascade,
      activity_id integer references activities(id) on delete cascade,
      created_at timestamptz not null default now(),
      constraint coach_scopes_target check ((category_id is null) <> (activity_id is null))
    )
  `);
  await db.execute(sql`create index if not exists coach_scopes_user_idx on coach_scopes (user_id)`);

  // Description du prix d'une activité à billetterie externe (« À partir de 30 € »), affichée à la place du prix.
  await db.execute(sql`alter table activities add column if not exists price_text varchar(160)`);

  // Confirmation de présence choisie activité par activité.
  await db.execute(sql`alter table activities add column if not exists confirm_attendance boolean`);
  // Activités antérieures à ce choix : les excursions et séjours n'ont plus de confirmation, les autres la gardent.
  const backfilled = await db.execute<{ id: number; confirm_attendance: boolean }>(sql`
    update activities
    set confirm_attendance = category_id not in (
      select id from categories where slug ilike '%excursion%' or name ilike '%excursion%'
    )
    where confirm_attendance is null
    returning id, confirm_attendance
  `);
  const withoutConfirmation = backfilled.rows.filter((row) => row.confirm_attendance === false).map((row) => row.id);
  await autoConfirmAttendances(withoutConfirmation);

  // Montant des ajouts manuels (chiffre d'affaires). À l'ajout de la colonne, les ajouts manuels déjà faits
  // (présences sans abonnement ni billet) reçoivent le prix de l'activité, ou son plus petit tarif.
  const existing = await db.execute(sql`
    select 1 from information_schema.columns where table_name = 'attendances' and column_name = 'amount_cents'
  `);
  if (existing.rows.length === 0) {
    // Les deux étapes ensemble : un arrêt entre les deux ne laisse pas d'anciens ajouts à 0 €.
    await db.transaction(async (tx) => {
      await tx.execute(sql`alter table attendances add column if not exists amount_cents integer`);
      await tx.execute(sql`
        update attendances a
        set amount_cents = ${MANUAL_PRICE_SQL}
        from sessions s join activities act on act.id = s.activity_id
        where s.id = a.session_id and a.subscription_id is null and a.amount_cents is null
      `);
    });
  }
}

/** Prix d'une place ajoutée à la main : prix de l'activité, sinon son plus petit tarif (alias act = activities). */
const MANUAL_PRICE_SQL = sql.raw(`coalesce(
  nullif(act.price_cents, 0),
  (select min(tp.price_cents) from ticket_prices tp where tp.activity_id = act.id),
  0
)`);
