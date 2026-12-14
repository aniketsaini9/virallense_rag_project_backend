import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildPolicy } from "../scripts/samples.js";
import { can, PERMISSIONS, ROLES } from "../src/services/rbac.js";
import { createTestEnv, databaseAvailable, type TestEnv } from "./helpers.js";

describe("permission table", () => {
  it("gives admins account management and members none of it", () => {
    for (const permission of ["users:read", "users:update", "users:delete", "stats:read", "audit:read"] as const) {
      expect(can("admin", permission)).toBe(true);
      expect(can("member", permission)).toBe(false);
    }
  });

  it("lets both roles manage their OWN documents and chats", () => {
    for (const role of ROLES) {
      expect(can(role, "documents:manage_own")).toBe(true);
      expect(can(role, "chat:use_own")).toBe(true);
    }
  });

  it("has no permission that reads other people's content (privacy invariant)", () => {
    expect(PERMISSIONS.filter((p) => /read_any|content|documents:read|chat:read/.test(p))).toEqual([]);
  });
});

const dbUp = await databaseAvailable();

describe.skipIf(!dbUp)("roles over the API", () => {
  const ADMIN = "boss@example.com";
  let env: TestEnv;
  beforeAll(async () => void (env = await createTestEnv({ env: { ADMIN_EMAILS: ` ${ADMIN.toUpperCase()} , other@example.com ` } })));
  afterAll(async () => env.close());

  it("makes only the configured address an admin at signup; nobody can choose a role", async () => {
    const admin = await env.signUp(ADMIN);
    const me = await admin.agent.get("/api/auth/me");
    expect(me.body.user.role).toBe("admin");
    expect(me.body.user.permissions).toContain("users:read");

    const member = env.client();
    const res = await member.post("/api/auth/signup").send({ email: "ordinary@example.com", password: "correct horse battery", role: "admin" });
    expect(res.body.user.role).toBe("member");
    expect(res.body.user.permissions).not.toContain("users:read");
  });

  it("promotes a configured address that registered before it was configured", async () => {
    const { promoteConfiguredAdmins } = await import("../src/services/auth.js");
    const early = await env.signUp("early@example.com");
    expect(await promoteConfiguredAdmins(env.ctx.db, new Set(["early@example.com"]))).toBe(1);
    expect((await early.agent.get("/api/auth/me")).body.user.role).toBe("admin");
    expect(await promoteConfiguredAdmins(env.ctx.db, new Set(["early@example.com"]))).toBe(0); // idempotent
  });

  it("returns 401 to anonymous visitors and 403 to members on every admin route", async () => {
    const member = await env.signUp();
    const target = (await env.signUp()).userId;
    const routes = [
      ["get", "/api/admin/users"],
      ["get", "/api/admin/stats"],
      ["get", "/api/admin/audit"],
      ["patch", `/api/admin/users/${target}`],
      ["delete", `/api/admin/users/${target}`],
    ] as const;
    for (const [method, url] of routes) {
      expect((await env.client()[method](url).send({ role: "admin", confirmEmail: "x" })).status, `anon ${method} ${url}`).toBe(401);
      expect((await member.agent[method](url).send({ role: "admin", confirmEmail: "x" })).status, `member ${method} ${url}`).toBe(403);
    }
  });

  it("does not let a member promote themselves", async () => {
    const member = await env.signUp();
    const res = await member.agent.patch(`/api/admin/users/${member.userId}`).send({ role: "admin" });
    expect(res.status).toBe(403);
    expect((await member.agent.get("/api/auth/me")).body.user.role).toBe("member");
  });

  it("PRIVACY: an admin cannot see another user's documents, chats or file", async () => {
    const admin = await env.signUp("other@example.com");
    expect((await admin.agent.get("/api/auth/me")).body.user.role).toBe("admin");

    const owner = await env.signUp();
    const upload = await env.upload(owner.agent, "private-policy.pdf", await buildPolicy(1));
    expect(upload.status).toBe(202);
    const documentId = upload.body.document.id as string;
    const conversation = (await owner.agent.post("/api/conversations").send({})).body.conversation.id as string;
    await owner.agent.post(`/api/conversations/${conversation}/ask`).send({ question: "What is the home office stipend?" });

    expect((await admin.agent.get("/api/documents")).body.documents).toEqual([]);
    expect((await admin.agent.get(`/api/documents/${documentId}`)).status).toBe(404);
    expect((await admin.agent.get(`/api/documents/${documentId}/file`)).status).toBe(404);
    expect((await admin.agent.get(`/api/conversations/${conversation}`)).status).toBe(404);
    expect((await admin.agent.get("/api/conversations")).body.conversations).toEqual([]);

    // What the admin CAN see is account metadata and counts, with no names or text in it.
    const users = (await admin.agent.get("/api/admin/users")).body.users as { email: string; documents: number }[];
    expect(users.find((user) => user.email === owner.email)?.documents).toBe(1);
    const everything = JSON.stringify([users, (await admin.agent.get("/api/admin/stats")).body, (await admin.agent.get("/api/admin/audit")).body]);
    expect(everything).not.toMatch(/private-policy|stipend|Northwind/i);
  });

  it("changes a role, takes effect on the very next request, and writes the audit log", async () => {
    const boss = { agent: await loginAs(env, ADMIN) };
    const member = await env.signUp();

    const res = await boss.agent.patch(`/api/admin/users/${member.userId}`).send({ role: "admin" });
    expect(res.status).toBe(200);
    expect(res.body.user.role).toBe("admin");
    expect((await member.agent.get("/api/admin/users")).status).toBe(200); // same cookie, new role, no re-login

    await boss.agent.patch(`/api/admin/users/${member.userId}`).send({ role: "member" });
    expect((await member.agent.get("/api/admin/users")).status).toBe(403);

    const audit = (await boss.agent.get("/api/admin/audit")).body.entries as { action: string; target: string | null; detail: Record<string, string> }[];
    const change = audit.find((entry) => entry.action === "user.role_changed" && entry.target === member.email);
    expect(change?.detail).toEqual({ from: "admin", to: "member" });
  });

  it("disables an account at once (existing session and login), and can enable it again", async () => {
    const boss = { agent: await loginAs(env, ADMIN) };
    const member = await env.signUp();
    expect((await member.agent.get("/api/documents")).status).toBe(200);

    expect((await boss.agent.patch(`/api/admin/users/${member.userId}`).send({ disabled: true })).body.user.disabled).toBe(true);
    const blocked = await member.agent.get("/api/documents");
    expect(blocked.status).toBe(403);
    expect(blocked.body.error.code).toBe("account_disabled");
    const login = await env.client().post("/api/auth/login").send({ email: member.email, password: "correct horse battery" });
    expect(login.status).toBe(403);
    // A wrong password still looks like any other wrong password: no leak that the account exists.
    expect((await env.client().post("/api/auth/login").send({ email: member.email, password: "wrong-password!" })).status).toBe(401);

    await boss.agent.patch(`/api/admin/users/${member.userId}`).send({ disabled: false });
    expect((await member.agent.get("/api/documents")).status).toBe(200);
  });

  it("refuses an admin changing or deleting themselves, and validates input", async () => {
    const boss = { agent: await loginAs(env, ADMIN) };
    const me = (await boss.agent.get("/api/auth/me")).body.user.id as string;
    expect((await boss.agent.patch(`/api/admin/users/${me}`).send({ role: "member" })).status).toBe(403);
    expect((await boss.agent.patch(`/api/admin/users/${me}`).send({ disabled: true })).status).toBe(403);
    expect((await boss.agent.delete(`/api/admin/users/${me}`).send({ confirmEmail: ADMIN })).status).toBe(403);
    expect((await boss.agent.patch(`/api/admin/users/${me}`).send({})).status).toBe(400);
    expect((await boss.agent.patch(`/api/admin/users/${me}`).send({ role: "superuser" })).status).toBe(400);
    expect((await boss.agent.patch(`/api/admin/users/not-a-uuid`).send({ role: "member" })).status).toBe(404);
  });

  it("deletes another account completely, only after the email is typed", async () => {
    const boss = { agent: await loginAs(env, ADMIN) };
    const victim = await env.signUp();
    await env.upload(victim.agent, "doomed.pdf", await buildPolicy(1));

    expect((await boss.agent.delete(`/api/admin/users/${victim.userId}`).send({ confirmEmail: "wrong@example.com" })).body.error.code).toBe("confirm_mismatch");
    const done = await boss.agent.delete(`/api/admin/users/${victim.userId}`).send({ confirmEmail: victim.email.toUpperCase() });
    expect(done.status).toBe(200);
    expect(done.body.filesRemoved).toBe(true);

    const { rows } = await env.ctx.db.query(
      `SELECT (SELECT count(*) FROM users WHERE id = $1)::int AS users, (SELECT count(*) FROM documents WHERE user_id = $1)::int AS docs, (SELECT count(*) FROM chunks WHERE user_id = $1)::int AS chunks`,
      [victim.userId],
    );
    expect(rows[0]).toEqual({ users: 0, docs: 0, chunks: 0 });
    expect((await victim.agent.get("/api/documents")).status).toBe(401); // cookie for a deleted account

    // The audit trail keeps an opaque id, not the email.
    const audit = (await boss.agent.get("/api/admin/audit")).body.entries as { action: string; target: string | null }[];
    expect(audit.find((entry) => entry.action === "user.deleted")?.target).toBe("deleted account");
    const raw = await env.ctx.db.query("SELECT detail::text FROM audit_log");
    expect(JSON.stringify(raw.rows)).not.toContain(victim.email);
  });
});

describe.skipIf(!dbUp)("the last administrator", () => {
  let env: TestEnv;
  beforeAll(async () => void (env = await createTestEnv({ env: { ADMIN_EMAILS: "solo@example.com" } })));
  afterAll(async () => env.close());

  it("will not let the only administrator delete their own account", async () => {
    const admin = await env.signUp("solo@example.com");
    const res = await admin.agent.delete("/api/account").send({ password: "correct horse battery" });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe("last_admin");
  });
});

async function loginAs(env: TestEnv, email: string) {
  const agent = env.client();
  const res = await agent.post("/api/auth/login").send({ email, password: "correct horse battery" });
  if (res.status !== 200) throw new Error(`login failed ${res.status}`);
  return agent;
}
