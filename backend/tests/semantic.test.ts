import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildContract, buildPolicy } from "../scripts/samples.js";
import { createLocalEmbedder } from "../src/services/embeddings.js";
import { cosineSimilarity } from "../src/services/vector.js";
import { createTestEnv, databaseAvailable, type TestEnv } from "./helpers.js";

/**
 * These tests use the REAL embedding model (downloaded once into .model-cache), because
 * "does it understand paraphrases?" and "what similarity means 'unrelated'?" can only be
 * answered by the real thing.
 */
const embedder = createLocalEmbedder("Xenova/all-MiniLM-L6-v2", "./.model-cache");
const modelUp = await embedder.embed(["warm up"]).then(() => true, () => false);
const dbUp = await databaseAvailable();

describe.skipIf(!modelUp)("the embedding model", () => {
  it("produces 384-dimension unit vectors", async () => {
    const [vector] = await embedder.embed(["The home office stipend is $750."]);
    expect(vector).toHaveLength(384);
    expect(Math.hypot(...vector!)).toBeCloseTo(1, 4);
  });

  it("scores a paraphrase far above an unrelated sentence", async () => {
    const [policy, paraphrase, unrelated] = await embedder.embed([
      "Northwind pays a one-time home office stipend of $750 to each eligible employee.",
      "How much money do I get to set up my desk at home?",
      "The capital of France is Paris.",
    ]);
    const near = cosineSimilarity(policy!, paraphrase!);
    const far = cosineSimilarity(policy!, unrelated!);
    expect(near).toBeGreaterThan(0.35);
    expect(far).toBeLessThan(0.15);
    expect(near - far).toBeGreaterThan(0.25);
  });
});

describe.skipIf(!modelUp || !dbUp)("semantic retrieval with the real model", () => {
  let env: TestEnv;
  let agent: ReturnType<TestEnv["client"]>;

  beforeAll(async () => {
    env = await createTestEnv({ embedder, env: { MIN_COSINE: "0.2" } });
    agent = (await env.signUp()).agent;
    await env.upload(agent, "northwind-policy.pdf", await buildPolicy(2));
    await env.upload(agent, "acme-supply-agreement.pdf", await buildContract());
  }, 120_000);
  afterAll(async () => env.close());

  const search = async (question: string) => (await agent.post("/api/retrieve").send({ question, topK: 3 })).body;

  it.each([
    ["How much money do I get to set up my desk at home?", "$750"],
    ["Which hours do I have to be reachable when working remotely?", "11:00 to 16:00"],
    ["How long before the supply contract can I walk away?", "ninety days written notice"],
    ["What happens if the customer pays late?", "1.5% per month"],
    ["What is the monthly internet allowance in India?", "2,500"],
  ])("finds the right passage in the top 3 for a question phrased differently: %s", async (question, expected) => {
    const result = await search(question);
    const found = result.passages.map((p: any) => p.content).join("\n");
    expect(found, JSON.stringify(result.trace.candidates.slice(0, 3))).toContain(expected);
  });

  it("refuses questions about something that is not in the documents without needing the LLM", async () => {
    for (const question of ["What is the capital of France?", "Give me a recipe for chocolate cake", "Who won the football match last night?"]) {
      const result = await search(question);
      expect(result.trace.gate, `${question} bestCosine=${result.trace.bestCosine} hits=${result.trace.keywordHits}`).toBe("no_relevant_passages");
    }
  });
});
