import "server-only";

export { hashPassword, verifyPassword, burnPasswordCheck } from "@/lib/auth/password";
export {
  createSession,
  destroySession,
  revokeUserSessions,
  getCurrentUser,
  requireUser,
  requireAdmin,
  isAdmin,
  clientIp,
} from "@/lib/auth/session";
export { randomToken } from "@/lib/auth/tokens";
export {
  sendVerificationEmail,
  sendAccountAlreadyExistsEmail,
  verifyEmailToken,
} from "@/lib/auth/email-verification";
export {
  isStaffRole,
  canManage,
  canSeeRevenue,
  staffHome,
  requireStaff,
  requireBackOffice,
  managedActivityIds,
  canAccessActivity,
  canAccessSession,
  requireActivityAccess,
  requireSessionAccess,
} from "@/lib/auth/permissions";
export {
  inviteStaffMember,
  sendStaffInvitation,
  hasPendingInvitation,
  readInvitation,
  saveInvitationProfile,
  completeInvitation,
} from "@/lib/auth/staff-invitation";
export { sendPasswordResetEmail, checkPasswordResetToken, resetPasswordWithToken } from "@/lib/auth/password-reset";
