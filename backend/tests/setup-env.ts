// Tests must never touch a developer's real data or call a paid API.
process.env.NODE_ENV = "test";
process.env.LLM_PROVIDER = "extractive";
for (const key of ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GEMINI_API_KEY", "GROQ_API_KEY"]) {
  process.env[key] = "";
}
