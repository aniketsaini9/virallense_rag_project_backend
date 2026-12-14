import { env, pipeline } from "@huggingface/transformers";

env.cacheDir = "./.model-cache";
const started = Date.now();
const extractor = await pipeline("feature-extraction", "Xenova/all-MiniLM-L6-v2", { dtype: "q8" });
console.log("loaded in", Date.now() - started, "ms");

const texts = [
  "The home office stipend is $750 for each eligible employee.",
  "How much money do I get to set up my desk at home?",
  "The capital of France is Paris.",
];
const t = Date.now();
const output = await extractor(texts, { pooling: "mean", normalize: true });
console.log("dims", output.dims, "type", output.type, "in", Date.now() - t, "ms");
const data = output.data as Float32Array;
const d = output.dims[1]!;
const vec = (i: number) => data.slice(i * d, (i + 1) * d);
const dot = (a: Float32Array, b: Float32Array) => a.reduce((s, x, i) => s + x * b[i]!, 0);
console.log("sim(policy, paraphrase question) =", dot(vec(0), vec(1)).toFixed(3));
console.log("sim(policy, unrelated)           =", dot(vec(0), vec(2)).toFixed(3));
console.log("sim(question, unrelated)         =", dot(vec(1), vec(2)).toFixed(3));

const many = Array.from({ length: 64 }, (_, i) => `Passage number ${i}: ` + "lorem ipsum dolor sit amet ".repeat(30));
const t2 = Date.now();
await extractor(many, { pooling: "mean", normalize: true });
console.log("64 x ~800-char passages in", Date.now() - t2, "ms");
