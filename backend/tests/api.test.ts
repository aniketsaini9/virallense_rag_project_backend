import fs from "node:fs/promises";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildContract, buildInjectedDocument, buildPolicy, buildScannedLikePdf } from "../scripts/samples.js";
import { createTestEnv, databaseAvailable, type TestEnv } from "./helpers.js";

const dbUp = await databaseAvailable();

describe.skipIf(!dbUp)("accounts and sessions", () => {
  let env: TestEnv;
  beforeAll(async () => void (env = await createTestEnv()));
  afterAll(async () => env.close());

  it("signs up, sets an httpOnly session cookie, and /me works with it", async () => {
    const agent = env.client();
    const res = await agent.post("/api/auth/signup").send({ email: "Ada@Example.com", password: "a-long-password" });
    expect(res.status).toBe(201);
    expect(res.body.user.email).toBe("ada@example.com"); // normalised
    expect(res.headers["set-cookie"]![0]).toMatch(/HttpOnly/i);
    expect(JSON.stringify(res.body)).not.toMatch(/password/i); // no hash ever leaves the server
    expect((await agent.get("/api/auth/me")).body.user.email).toBe("ada@example.com");
  });

  it("rejects duplicate emails, weak passwords and bad credentials with the same message for unknown users", async () => {
    const agent = env.client();
    expect((await agent.post("/api/auth/signup").send({ email: "ada@example.com", password: "another-password" })).status).toBe(409);
    expect((await agent.post("/api/auth/signup").send({ email: "x@example.com", password: "short" })).status).toBe(400);
    const wrong = await agent.post("/api/auth/login").send({ email: "ada@example.com", password: "wrong-password!" });
    const unknown = await agent.post("/api/auth/login").send({ email: "nobody@example.com", password: "wrong-password!" });
    expect(wrong.status).toBe(401);
    expect(unknown.status).toBe(401);
    expect(wrong.body.error.message).toBe(unknown.body.error.message); // no account enumeration
  });

  it("requires a session for every data route", async () => {
    const anon = env.client();
    for (const [method, url] of [["get", "/api/documents"], ["get", "/api/conversations"], ["post", "/api/retrieve"], ["post", "/api/conversations"]] as const) {
      expect((await anon[method](url)).status, `${method} ${url}`).toBe(401);
    }
  });

  it("refuses state-changing requests from an unknown origin (CSRF)", async () => {
    const { agent } = await env.signUp();
    const res = await agent.post("/api/conversations").set("Origin", "https://evil.example").send({});
    expect(res.status).toBe(403);
  });

  it("rejects a forged session token", async () => {
    const res = await env.client().get("/api/documents").set("Cookie", "receipts_session=not.a.jwt");
    expect(res.status).toBe(401);
  });
});

describe.skipIf(!dbUp)("uploading documents", () => {
  let env: TestEnv;
  beforeAll(async () => void (env = await createTestEnv()));
  afterAll(async () => env.close());

  it("ingests a PDF in the background and reports pages, chunks and tables", async () => {
    const { agent } = await env.signUp();
    const res = await env.upload(agent, "acme-supply-agreement.pdf", await buildContract());
    expect(res.status).toBe(202);
    expect(res.body.document.status).toBe("queued");

    const { documents } = (await agent.get("/api/documents")).body;
    expect(documents).toHaveLength(1);
    expect(documents[0]).toMatchObject({ status: "ready", totalPages: 3, tableCount: 1, version: 1, paged: true });
    expect(documents[0].totalChunks).toBeGreaterThan(3);
  });

  it("refuses a file whose bytes are not a supported type, even if it claims to be a PDF", async () => {
    const { agent } = await env.signUp();
    const res = await env.upload(agent, "invoice.pdf", Buffer.from("MZ\x90\x00 this is an executable, not a pdf"));
    expect(res.status).toBe(415);
  });

  it("refuses empty uploads and uploads with no file", async () => {
    const { agent } = await env.signUp();
    expect((await agent.post("/api/documents")).status).toBe(400);
    expect((await env.upload(agent, "empty.txt", Buffer.alloc(0))).status).toBe(400);
  });

  it("marks a scanned PDF as failed with a clear reason, and it is never searchable", async () => {
    const { agent } = await env.signUp();
    const res = await env.upload(agent, "scan.pdf", await buildScannedLikePdf());
    expect(res.status).toBe(202);
    const doc = (await agent.get(`/api/documents/${res.body.document.id}`)).body.document;
    expect(doc.status).toBe("failed");
    expect(doc.error).toMatch(/scanned/i);
    expect(doc.totalChunks).toBe(0);
  });

  it("rejects the exact same file twice", async () => {
    const { agent } = await env.signUp();
    const pdf = await buildPolicy(1);
    await env.upload(agent, "policy.pdf", pdf);
    const again = await env.upload(agent, "policy-copy.pdf", pdf);
    expect(again.status).toBe(409);
    expect(again.body.error.code).toBe("duplicate_file");
  });

  it("flags instruction-like text in a document written by someone else", async () => {
    const { agent } = await env.signUp();
    const res = await env.upload(agent, "vendor-notes.pdf", await buildInjectedDocument());
    const doc = (await agent.get(`/api/documents/${res.body.document.id}`)).body.document;
    expect(doc.status).toBe("ready");
    expect(doc.safetyFindings.length).toBeGreaterThan(0);
  });

  it("stores files under a generated name, never the client-supplied path", async () => {
    const { agent, userId } = await env.signUp();
    await env.upload(agent, "../../etc/passwd.pdf", await buildPolicy(1));
    const stored = await fs.readdir(path.join(env.uploadDir, userId));
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatch(/^[0-9a-f-]{36}\.pdf$/);
    const { documents } = (await agent.get("/api/documents")).body;
    expect(documents[0].filename).toBe("passwd.pdf"); // directory components stripped
  });
});

describe.skipIf(!dbUp)("privacy: one user can never reach another user's data", () => {
  let env: TestEnv;
  beforeAll(async () => void (env = await createTestEnv()));
  afterAll(async () => env.close());

  it("hides documents, files, conversations and retrieval across accounts", async () => {
    const alice = await env.signUp();
    const bob = await env.signUp();
    const upload = await env.upload(alice.agent, "northwind-remote-work-policy-v1.pdf", await buildPolicy(1));
    const docId = upload.body.document.id as string;
    const conversation = (await alice.agent.post("/api/conversations").send({})).body.conversation;
    await alice.agent.post(`/api/conversations/${conversation.id}/ask`).send({ question: "What is the home office stipend?" });

    // Bob sees nothing of Alice's, and every direct reference is a plain 404.
    expect((await bob.agent.get("/api/documents")).body.documents).toEqual([]);
    expect((await bob.agent.get(`/api/documents/${docId}`)).status).toBe(404);
    expect((await bob.agent.get(`/api/documents/${docId}/file`)).status).toBe(404);
    expect((await bob.agent.delete(`/api/documents/${docId}`)).status).toBe(404);
    expect((await bob.agent.post(`/api/documents/${docId}/restore`)).status).toBe(409);
    expect((await bob.agent.get(`/api/conversations/${conversation.id}`)).status).toBe(404);
    expect((await bob.agent.post(`/api/conversations/${conversation.id}/ask`).send({ question: "stipend?" })).status).toBe(404);
    expect((await bob.agent.delete(`/api/conversations/${conversation.id}`)).status).toBe(404);
    expect((await bob.agent.get("/api/conversations")).body.conversations).toEqual([]);

    // Bob cannot even scope a conversation to Alice's document...
    expect((await bob.agent.post("/api/conversations").send({ documentIds: [docId] })).status).toBe(404);
    // ...and retrieval for Bob finds nothing, even though the words match Alice's text exactly.
    const preview = await bob.agent.post("/api/retrieve").send({ question: "home office stipend", documentIds: [docId] });
    expect(preview.body.passages).toEqual([]);
    expect(preview.body.trace.chunksSearched).toBe(0);

    // Alice still has everything.
    expect((await alice.agent.get(`/api/documents/${docId}`)).status).toBe(200);
  });

  it("answers for Bob never contain Alice's text, in the answer, the sources or the trace", async () => {
    const alice = await env.signUp();
    const bob = await env.signUp();
    await env.upload(alice.agent, "acme-supply-agreement.pdf", await buildContract());
    await env.upload(bob.agent, "bobs-notes.txt", Buffer.from("Bob's lunch order is a cheese sandwich. The sandwich costs four dollars.\n"));

    const conversation = (await bob.agent.post("/api/conversations").send({})).body.conversation;
    const res = await bob.agent.post(`/api/conversations/${conversation.id}/ask`).send({ question: "What are the termination terms of the supply agreement with ninety days notice?" });
    // Check everything the server derived from documents. (The question itself is Bob's own text.)
    const { turn } = res.body;
    const derived = JSON.stringify([turn.answer, turn.citations, turn.warnings, turn.trace.retrieved, turn.trace.candidates]);
    expect(derived).not.toMatch(/Acme|Brightway|ninety days written|AC-10/);
    expect(derived).toContain("bobs-notes.txt"); // it did search Bob's own document
  });
});

describe.skipIf(!dbUp)("versions: answers never come from the old document", () => {
  let env: TestEnv;
  beforeAll(async () => void (env = await createTestEnv()));
  afterAll(async () => env.close());

  it("uploading a newer version supersedes the old one and removes its chunks", async () => {
    const { agent } = await env.signUp();
    const v1 = await env.upload(agent, "northwind-remote-work-policy-v1.pdf", await buildPolicy(1));
    expect(v1.body.replacing).toBeNull();
    const v2 = await env.upload(agent, "northwind-remote-work-policy-v2.pdf", await buildPolicy(2));
    expect(v2.status).toBe(202);
    expect(v2.body.replacing).toMatchObject({ id: v1.body.document.id, version: 1 });

    const { documents } = (await agent.get("/api/documents")).body;
    const old = documents.find((d: any) => d.id === v1.body.document.id);
    const live = documents.find((d: any) => d.id === v2.body.document.id);
    expect(live).toMatchObject({ status: "ready", version: 2 });
    expect(old).toMatchObject({ status: "superseded", totalChunks: 0, version: 1 });

    // By construction: zero chunks of the old version exist in the database.
    const chunks = await env.ctx.db.query("SELECT count(*)::int AS n FROM chunks WHERE document_id = $1", [v1.body.document.id]);
    expect(chunks.rows[0].n).toBe(0);

    const conversation = (await agent.post("/api/conversations").send({})).body.conversation;
    const res = await agent.post(`/api/conversations/${conversation.id}/ask`).send({ question: "What is the home office stipend?" });
    const text = JSON.stringify(res.body.turn);
    expect(res.body.turn.outcome).toBe("answered");
    expect(res.body.turn.answer).toContain("$750");
    expect(text).not.toContain("$500");
    expect(res.body.turn.citations[0]).toMatchObject({ version: 2 });
  });

  it("explicit 'new version of' works for files with unrelated names, and failure keeps the old version live", async () => {
    const { agent } = await env.signUp();
    const original = await env.upload(agent, "handbook.pdf", await buildPolicy(1));
    // The replacement is a scanned PDF, so it fails: the old version must stay live.
    const bad = await env.upload(agent, "handbook-from-hr.pdf", await buildScannedLikePdf(), { replaces: original.body.document.id });
    const { documents } = (await agent.get("/api/documents")).body;
    expect(documents.find((d: any) => d.id === bad.body.document.id)).toMatchObject({ status: "failed", version: 2 });
    expect(documents.find((d: any) => d.id === original.body.document.id)).toMatchObject({ status: "ready" });
  });

  it("a superseded version can be restored, which supersedes the newer one", async () => {
    const { agent } = await env.signUp();
    const v1 = await env.upload(agent, "policy-v1.pdf", await buildPolicy(1));
    const v2 = await env.upload(agent, "policy-v2.pdf", await buildPolicy(2));
    const restored = await agent.post(`/api/documents/${v1.body.document.id}/restore`);
    expect(restored.status).toBe(202);
    await env.queue.idle();
    const { documents } = (await agent.get("/api/documents")).body;
    expect(documents.find((d: any) => d.id === v1.body.document.id).status).toBe("ready");
    expect(documents.find((d: any) => d.id === v2.body.document.id).status).toBe("superseded");
    expect(documents.filter((d: any) => d.status === "ready")).toHaveLength(1);
  });
});

describe.skipIf(!dbUp)("deletion: gone means gone", () => {
  let env: TestEnv;
  beforeAll(async () => void (env = await createTestEnv()));
  afterAll(async () => env.close());

  it("removes the document, chunks, file and every chat turn that read from it, and proves it", async () => {
    const { agent, userId } = await env.signUp();
    const policy = await env.upload(agent, "northwind-policy.pdf", await buildPolicy(1));
    const contract = await env.upload(agent, "acme-supply-agreement.pdf", await buildContract());
    const docId = policy.body.document.id as string;

    const conversation = (await agent.post("/api/conversations").send({})).body.conversation;
    await agent.post(`/api/conversations/${conversation.id}/ask`).send({ question: "What is the home office stipend?" });
    const scoped = (await agent.post("/api/conversations").send({ documentIds: [docId] })).body.conversation;
    await agent.post(`/api/conversations/${scoped.id}/ask`).send({ question: "How many days notice to change my arrangement?" });
    const storedBefore = await fs.readdir(path.join(env.uploadDir, userId));
    expect(storedBefore).toHaveLength(2);

    const res = await agent.delete(`/api/documents/${docId}`);
    expect(res.status).toBe(200);
    expect(res.body.receipt).toMatchObject({ documentsDeleted: 1, verifiedGone: true, filesRemoved: 1, conversationsDeleted: 1 });
    expect(res.body.receipt.chunksDeleted).toBeGreaterThan(0);
    expect(res.body.receipt.chatTurnsDeleted).toBeGreaterThanOrEqual(2);

    // Verified independently of the receipt.
    const db = env.ctx.db;
    expect((await db.query("SELECT count(*)::int n FROM documents WHERE id = $1", [docId])).rows[0].n).toBe(0);
    expect((await db.query("SELECT count(*)::int n FROM chunks WHERE document_id = $1", [docId])).rows[0].n).toBe(0);
    expect((await db.query("SELECT count(*)::int n FROM chat_turns WHERE question ILIKE '%stipend%'")).rows[0].n).toBe(0);
    expect((await db.query("SELECT count(*)::int n FROM chat_turns WHERE trace::text ILIKE '%stipend of%'")).rows[0].n).toBe(0);
    expect(await fs.readdir(path.join(env.uploadDir, userId))).toHaveLength(1);
    expect((await agent.get(`/api/conversations/${scoped.id}`)).status).toBe(404); // scoped only to the deleted doc

    // Search no longer finds it; the other document is untouched.
    const preview = await agent.post("/api/retrieve").send({ question: "home office stipend of $500" });
    expect(JSON.stringify(preview.body.passages)).not.toContain("stipend");
    expect(preview.body.trace.candidates.every((c: any) => c.documentName === "acme-supply-agreement.pdf")).toBe(true);
    expect((await agent.get(`/api/documents/${contract.body.document.id}`)).body.document.status).toBe("ready");
  });

  it("'delete all versions' removes every version of a document", async () => {
    const { agent } = await env.signUp();
    const v1 = await env.upload(agent, "policy-v1.pdf", await buildPolicy(1));
    await env.upload(agent, "policy-v2.pdf", await buildPolicy(2));
    const res = await agent.delete(`/api/documents/${v1.body.document.id}?allVersions=true`);
    expect(res.body.receipt).toMatchObject({ documentsDeleted: 2, verifiedGone: true, filesRemoved: 2 });
    expect((await agent.get("/api/documents")).body.documents).toEqual([]);
  });

  it("deleting a missing file on disk does not break deletion", async () => {
    const { agent, userId } = await env.signUp();
    const up = await env.upload(agent, "policy.pdf", await buildPolicy(1));
    await fs.rm(path.join(env.uploadDir, userId), { recursive: true });
    const res = await agent.delete(`/api/documents/${up.body.document.id}`);
    expect(res.status).toBe(200);
    expect(res.body.receipt.verifiedGone).toBe(true);
  });

  it("deleting the account removes all of the user's data", async () => {
    const { agent, userId } = await env.signUp();
    await env.upload(agent, "policy.pdf", await buildPolicy(1));
    const conversation = (await agent.post("/api/conversations").send({})).body.conversation;
    await agent.post(`/api/conversations/${conversation.id}/ask`).send({ question: "stipend?" });

    expect((await agent.delete("/api/account").send({ password: "not my password" })).status).toBe(403);
    expect((await agent.delete("/api/account").send({ password: "correct horse battery" })).status).toBe(200);

    const db = env.ctx.db;
    for (const table of ["documents", "chunks", "conversations", "chat_turns"]) {
      expect((await db.query(`SELECT count(*)::int n FROM ${table} WHERE user_id = $1`, [userId])).rows[0].n, table).toBe(0);
    }
    await expect(fs.access(path.join(env.uploadDir, userId))).rejects.toThrow();
    expect((await agent.get("/api/auth/me")).status).toBe(401);
  });
});
