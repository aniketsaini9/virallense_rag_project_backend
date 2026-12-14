import fs from "node:fs/promises";
import path from "node:path";
import { SAMPLE_FILES } from "./samples.js";

const outDir = path.resolve(import.meta.dirname, "../../sample-data");
await fs.mkdir(outDir, { recursive: true });
for (const sample of SAMPLE_FILES) {
  const buffer = await sample.build();
  await fs.writeFile(path.join(outDir, sample.filename), buffer);
  console.log(`wrote sample-data/${sample.filename} (${buffer.length} bytes)`);
}
