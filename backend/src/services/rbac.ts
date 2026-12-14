/**
 * Role-based access control, in one small table you can read top to bottom.
 *
 * Routes never ask "is this user an admin?". They ask "does this user's role grant permission X?",
 * so adding a role later means editing GRANTS, not hunting through routes.
 *
 * PRIVACY INVARIANT: no role holds a permission to read another user's documents, passages or
 * chats, and there is no code path that does. Admins manage accounts; they do not see content.
 * tests/rbac.test.ts asserts this against the real API.
 */
export const ROLES = ["member", "admin"] as const;
export type Role = (typeof ROLES)[number];

export const PERMISSIONS = [
  "documents:manage_own", // upload, list, delete and restore your own documents
  "chat:use_own", //          ask questions about your own documents
  "users:read", //            list accounts (email, role, status, usage COUNTS)
  "users:update", //          change another account's role, disable / enable it
  "users:delete", //          delete another account and everything in it
  "stats:read", //            aggregate usage counts
  "audit:read", //            read the audit log
] as const;
export type Permission = (typeof PERMISSIONS)[number];

const MEMBER: readonly Permission[] = ["documents:manage_own", "chat:use_own"];

const GRANTS: Record<Role, readonly Permission[]> = {
  member: MEMBER,
  admin: [...MEMBER, "users:read", "users:update", "users:delete", "stats:read", "audit:read"],
};

export const can = (role: Role, permission: Permission): boolean => GRANTS[role].includes(permission);
export const permissionsOf = (role: Role): readonly Permission[] => GRANTS[role];
export const isRole = (value: unknown): value is Role => typeof value === "string" && (ROLES as readonly string[]).includes(value);
