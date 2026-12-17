import "server-only";
import { redirect } from "next/navigation";
import { eq, inArray, or, sql } from "drizzle-orm";
import { db } from "@/db";
import { STAFF_ROLES, activities, coachScopes, sessions, type StaffRole, type User, type UserRole } from "@/db/schema";
import { getCurrentUser } from "@/lib/auth/session";

/*
 * Droits de l'équipe dans l'interface de gestion (/admin) :
 *
 *                                         Admin   Manager   Coach
 *  Séances : créer, modifier la date ou     oui     oui       dans son périmètre
 *  le lieu, joindre un PDF, voir et gérer
 *  la liste des participants
 *  Périmètre des coachs                     oui     oui       non
 *  Chiffre d'affaires                       oui     non       non
 *  Autres fonctions d'administration        oui     oui (*)   non
 *
 * (*) Un manager ne crée, ne modifie et ne supprime jamais un compte administrateur, et ne donne jamais ce rôle.
 *
 * Chaque page et chaque action vérifie elle-même ces droits : le menu n'est qu'un confort d'affichage.
 */

type WithRole = Pick<User, "role"> | null | undefined;

export function isStaffRole(role: UserRole | string | null | undefined): role is StaffRole {
  return (STAFF_ROLES as readonly string[]).includes(role ?? "");
}

/** Administrateur ou manager : toute l'administration (sauf le chiffre d'affaires pour le manager). */
export function canManage(user: WithRole): boolean {
  return user?.role === "admin" || user?.role === "manager";
}

/** Chiffre d'affaires et montants dépensés par les clients : réservés à l'administrateur. */
export function canSeeRevenue(user: WithRole): boolean {
  return user?.role === "admin";
}

/** Page d'accueil de l'interface de gestion selon le rôle. */
export function staffHome(user: WithRole): string {
  if (user?.role === "coach") return "/admin/seances";
  return canManage(user) ? "/admin" : "/espace-personnel";
}

/** Tout membre de l'équipe (admin, manager, coach). */
export async function requireStaff(): Promise<User> {
  const user = await getCurrentUser();
  if (!user) redirect("/connexion");
  if (!isStaffRole(user.role)) redirect("/espace-personnel");
  return user;
}

/** Administrateur ou manager. Un coach est renvoyé vers ses séances. */
export async function requireBackOffice(): Promise<User> {
  const user = await requireStaff();
  if (!canManage(user)) redirect("/admin/seances");
  return user;
}

/**
 * Activités que l'utilisateur peut gérer : null = toutes (admin, manager).
 * Coach : les activités confiées directement et toutes celles des catégories confiées.
 */
export async function managedActivityIds(user: Pick<User, "id" | "role">): Promise<number[] | null> {
  if (canManage(user)) return null;
  if (user.role !== "coach") return [];
  const rows = await db
    .select({ id: activities.id })
    .from(activities)
    .where(
      or(
        inArray(
          activities.id,
          db
            .select({ id: sql<number>`${coachScopes.activityId}` })
            .from(coachScopes)
            .where(eq(coachScopes.userId, user.id)),
        ),
        inArray(
          activities.categoryId,
          db
            .select({ id: sql<number>`${coachScopes.categoryId}` })
            .from(coachScopes)
            .where(eq(coachScopes.userId, user.id)),
        ),
      ),
    );
  return rows.map((row) => row.id);
}

export async function canAccessActivity(user: Pick<User, "id" | "role">, activityId: number): Promise<boolean> {
  const ids = await managedActivityIds(user);
  return ids === null || ids.includes(activityId);
}

/** La séance existe-t-elle et appartient-elle au périmètre de l'utilisateur ? */
export async function canAccessSession(user: Pick<User, "id" | "role">, sessionId: number): Promise<boolean> {
  const row = (
    await db.select({ activityId: sessions.activityId }).from(sessions).where(eq(sessions.id, sessionId)).limit(1)
  )[0];
  return row ? canAccessActivity(user, row.activityId) : false;
}

/** Membre de l'équipe autorisé sur cette activité ; sinon retour à la liste des séances avec un message. */
export async function requireActivityAccess(activityId: number): Promise<User> {
  const user = await requireStaff();
  if (!(await canAccessActivity(user, activityId))) redirect("/admin/seances?erreur=outOfScope");
  return user;
}

/** Membre de l'équipe autorisé sur cette séance ; sinon retour à la liste des séances avec un message. */
export async function requireSessionAccess(sessionId: number): Promise<User> {
  const user = await requireStaff();
  if (!(await canAccessSession(user, sessionId))) redirect("/admin/seances?erreur=outOfScope");
  return user;
}
