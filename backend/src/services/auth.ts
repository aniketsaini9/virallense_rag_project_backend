import { randomBytes } from "node:crypto";
import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";
import type { Config } from "../config.js";
import type { Db } from "../db.js";
import { conflict, forbidden, unauthorized } from "../lib/errors.js";
import { permissionsOf, type Permission, type Role } from "./rbac.js";

export interface PublicUser {
  id: string;
  email: string;
  createdAt: string;
  role: Role;
  /** What the role allows. The UI uses this to decide what to show; the API re-checks on every request. */
  permissions: readonly Permission[];
}

const BCRYPT_COST = 12;
// Compared against when the email is unknown, so "no such user" costs as much time as "wrong
// password" and login timing does not reveal which emails are registered.
const DUMMY_HASH = bcrypt.hashSync("not-a-real-password", BCRYPT_COST);

export const normalizeEmail = (email: string) => email.trim().toLowerCase();

/**
 * Use JWT_SECRET if provided; otherwise generate a random secret once and keep it in the
 * database, so `docker compose up` needs no setup and sessions survive restarts.
 */
export async function loadSessionSecret(db: Db, config: Config): Promise<string> {
  if (config.jwtSecret) {
    if (config.jwtSecret.length < 32) throw new Error("JWT_SECRET must be at least 32 characters");
    return config.jwtSecret;
  }
  const generated = randomBytes(48).toString("hex");
  await db.query("INSERT INTO app_settings (key, value) VALUES ('session_secret', $1) ON CONFLICT (key) DO NOTHING", [generated]);
  const { rows } = await db.query("SELECT value FROM app_settings WHERE key = 'session_secret'");
  return rows[0].value as string;
}

const USER_COLUMNS = "id, email, role, created_at";

export async function signUp(db: Db, email: string, password: string, role: Role = "member"): Promise<PublicUser> {
  const passwordHash = await bcrypt.hash(password, BCRYPT_COST);
  try {
    const { rows } = await db.query(
      `INSERT INTO users (email, password_hash, role, last_login_at) VALUES ($1, $2, $3, now()) RETURNING ${USER_COLUMNS}`,
      [normalizeEmail(email), passwordHash, role],
    );
    return toUser(rows[0]);
  } catch (error) {
    if ((error as { code?: string }).code === "23505") throw conflict("An account with this email already exists.", "email_taken");
    throw error;
  }
}

export async function logIn(db: Db, email: string, password: string): Promise<PublicUser> {
  const { rows } = await db.query(`SELECT ${USER_COLUMNS}, password_hash, disabled_at FROM users WHERE lower(email) = $1`, [normalizeEmail(email)]);
  const row = rows[0];
  const ok = await bcrypt.compare(password, row?.password_hash ?? DUMMY_HASH);
  if (!row || !ok) throw unauthorized("Incorrect email or password.");
  // Only said AFTER the password is right, so this does not reveal which emails are registered.
  if (row.disabled_at) throw forbidden("This account has been disabled. Contact an administrator.", "account_disabled");
  await db.query("UPDATE users SET last_login_at = now() WHERE id = $1", [row.id]);
  return toUser(row);
}

export async function verifyPassword(db: Db, userId: string, password: string): Promise<boolean> {
  const { rows } = await db.query("SELECT password_hash FROM users WHERE id = $1", [userId]);
  return bcrypt.compare(password, rows[0]?.password_hash ?? DUMMY_HASH).then((ok) => ok && rows.length > 0);
}

export async function getUser(db: Db, userId: string): Promise<PublicUser | null> {
  const { rows } = await db.query(`SELECT ${USER_COLUMNS} FROM users WHERE id = $1`, [userId]);
  return rows[0] ? toUser(rows[0]) : null;
}

export function signSession(userId: string, secret: string, days: number): string {
  return jwt.sign({}, secret, { subject: userId, expiresIn: `${days}d`, algorithm: "HS256" });
}

export function readSession(token: string, secret: string): string | null {
  try {
    const payload = jwt.verify(token, secret, { algorithms: ["HS256"] });
    return typeof payload === "object" && typeof payload.sub === "string" ? payload.sub : null;
  } catch {
    return null;
  }
}

/** Make sure the operator-configured admin e-mails hold the admin role (idempotent; runs at boot). */
export async function promoteConfiguredAdmins(db: Db, emails: ReadonlySet<string>): Promise<number> {
  if (emails.size === 0) return 0;
  const { rowCount } = await db.query("UPDATE users SET role = 'admin' WHERE lower(email) = ANY($1) AND role <> 'admin'", [[...emails]]);
  return rowCount ?? 0;
}

const toUser = (row: { id: string; email: string; role: Role; created_at: Date }): PublicUser => ({
  id: row.id,
  email: row.email,
  createdAt: row.created_at.toISOString(),
  role: row.role,
  permissions: permissionsOf(row.role),
});
