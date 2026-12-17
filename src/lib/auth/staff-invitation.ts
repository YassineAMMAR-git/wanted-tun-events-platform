import "server-only";
import { and, eq, gt, isNotNull } from "drizzle-orm";
import { db } from "@/db";
import { staffInvitations, users, type StaffInvitation, type StaffRole, type User } from "@/db/schema";
import { STAFF_INVITATION_RESEND_DELAY_MS, STAFF_INVITATION_TTL_MS } from "@/lib/auth/constants";
import { hashPassword } from "@/lib/auth/password";
import { generateToken, hashToken } from "@/lib/auth/tokens";
import { staffInvitationEmail } from "@/lib/emails/account";
import { appUrl, sendTemplatedEmail } from "@/lib/mailer";
import { translatorFor } from "@/i18n/translator";
import type { Locale } from "@/i18n/config";

/**
 * Invitation d'un membre de l'équipe (manager, coach, administrateur) :
 *  1. l'administration choisit le rôle et saisit l'adresse e-mail : le compte est créé, inactif, sans mot de passe ;
 *  2. l'invité reçoit un lien (7 jours) vers /bienvenue ;
 *  3. il renseigne ses informations personnelles (obligatoires), puis choisit son mot de passe ;
 *  4. le compte est alors activé (adresse confirmée par le lien) et il arrive dans son interface de gestion.
 */

/** Empreinte qui ne correspond à aucun mot de passe (format inconnu de verifyPassword) : connexion impossible. */
const NO_PASSWORD = "invitation-en-attente";

export type InviteResult = "invited" | "emailTaken";

export async function inviteStaffMember(params: {
  email: string;
  role: StaffRole;
  invitedBy: number;
  locale: Locale;
}): Promise<InviteResult> {
  const inserted = await db
    .insert(users)
    .values({
      firstName: "",
      lastName: "",
      email: params.email,
      passwordHash: NO_PASSWORD,
      role: params.role,
      locale: params.locale,
    })
    .onConflictDoNothing({ target: users.email })
    .returning();
  if (!inserted[0]) return "emailTaken";
  try {
    await sendStaffInvitation(inserted[0], { invitedBy: params.invitedBy, force: true });
  } catch (error) {
    // Sans invitation, le compte vide bloquerait l'adresse : il est supprimé, l'administration peut réessayer.
    await db.delete(users).where(eq(users.id, inserted[0].id));
    throw error;
  }
  return "invited";
}

export type SendInvitationResult = "sent" | "throttled";

/**
 * Envoie (ou renvoie) le lien d'invitation : les liens précédents deviennent invalides.
 * Les informations déjà saisies par l'invité sont conservées. Limité à un envoi par minute, sauf `force`.
 */
export async function sendStaffInvitation(
  user: Pick<User, "id" | "email" | "role" | "locale">,
  options: { invitedBy?: number; force?: boolean } = {},
): Promise<SendInvitationResult> {
  const current = (await db.select().from(staffInvitations).where(eq(staffInvitations.userId, user.id)).limit(1))[0];
  if (!options.force && current && Date.now() - current.createdAt.getTime() < STAFF_INVITATION_RESEND_DELAY_MS) {
    return "throttled";
  }

  const { token, tokenHash } = generateToken();
  const expiresAt = new Date(Date.now() + STAFF_INVITATION_TTL_MS);
  if (current) {
    await db
      .update(staffInvitations)
      .set({ tokenHash, expiresAt, createdAt: new Date(), ...(options.invitedBy ? { invitedBy: options.invitedBy } : {}) })
      .where(eq(staffInvitations.id, current.id));
  } else {
    await db.insert(staffInvitations).values({ userId: user.id, tokenHash, expiresAt, invitedBy: options.invitedBy ?? null });
  }

  const inviteUrl = `${appUrl()}/bienvenue?token=${encodeURIComponent(token)}`;
  const t = translatorFor(user.locale);
  await sendTemplatedEmail(
    { type: "staff_invitation", userId: user.id, recipient: user.email },
    staffInvitationEmail({
      roleLabel: t(`status.role.${user.role}`),
      inviteUrl,
      validDays: Math.round(STAFF_INVITATION_TTL_MS / 86_400_000),
      locale: user.locale,
    }),
    // Journal en français, sans le lien : il donne accès au compte.
    translatorFor("fr")("emails.staffInvitation.log"),
  );
  return "sent";
}

/** Le compte attend-il encore son activation par l'invitation ? */
export async function hasPendingInvitation(userId: number): Promise<boolean> {
  const rows = await db.select({ id: staffInvitations.id }).from(staffInvitations).where(eq(staffInvitations.userId, userId)).limit(1);
  return rows.length > 0;
}

export type InvitationState =
  | { state: "invalid" | "expired" }
  | { state: "valid"; invitation: StaffInvitation; user: User };

/** Lit une invitation à partir du lien, sans la consommer. */
export async function readInvitation(token: string): Promise<InvitationState> {
  if (!token || token.length > 128) return { state: "invalid" };
  const row = (
    await db
      .select({ invitation: staffInvitations, user: users })
      .from(staffInvitations)
      .innerJoin(users, eq(users.id, staffInvitations.userId))
      .where(eq(staffInvitations.tokenHash, hashToken(token)))
      .limit(1)
  )[0];
  if (!row) return { state: "invalid" };
  if (row.invitation.expiresAt.getTime() <= Date.now()) return { state: "expired" };
  return { state: "valid", ...row };
}

/** Étape 1 : informations personnelles de l'invité. */
export async function saveInvitationProfile(
  token: string,
  data: { firstName: string; lastName: string; phone: string | null; city: string | null },
): Promise<"saved" | "invalid" | "expired"> {
  const current = await readInvitation(token);
  if (current.state !== "valid") return current.state;
  await db.transaction(async (tx) => {
    await tx
      .update(users)
      .set({ firstName: data.firstName, lastName: data.lastName, phone: data.phone, city: data.city, updatedAt: new Date() })
      .where(eq(users.id, current.user.id));
    await tx
      .update(staffInvitations)
      .set({ profileCompletedAt: new Date() })
      .where(eq(staffInvitations.id, current.invitation.id));
  });
  return "saved";
}

/**
 * Étape 2 : mot de passe. Consomme l'invitation (une seule fois, même en cas de double envoi) et active le compte.
 * Refusé tant que les informations personnelles n'ont pas été enregistrées.
 */
export async function completeInvitation(
  token: string,
  password: string,
  locale: Locale,
): Promise<{ result: "activated"; user: User } | { result: "invalid" | "expired" | "profileMissing" }> {
  const current = await readInvitation(token);
  if (current.state !== "valid") return { result: current.state };
  if (!current.invitation.profileCompletedAt) return { result: "profileMissing" };
  const passwordHash = await hashPassword(password);

  const user = await db.transaction(async (tx) => {
    const consumed = await tx
      .delete(staffInvitations)
      .where(
        and(
          eq(staffInvitations.tokenHash, hashToken(token)),
          gt(staffInvitations.expiresAt, new Date()),
          isNotNull(staffInvitations.profileCompletedAt),
        ),
      )
      .returning({ userId: staffInvitations.userId });
    if (!consumed[0]) return null;
    const [updated] = await tx
      .update(users)
      .set({
        passwordHash,
        emailVerifiedAt: new Date(),
        failedLoginAttempts: 0,
        lockedUntil: null,
        locale,
        updatedAt: new Date(),
      })
      .where(eq(users.id, consumed[0].userId))
      .returning();
    return updated ?? null;
  });
  return user ? { result: "activated", user } : { result: "invalid" };
}
