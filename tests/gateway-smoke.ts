// Sanity check: can we hit the AssemblyAI LLM Gateway with our API key
// and get back a response for each of the three models we use?
//
// Run with:  npx tsx tests/gateway-smoke.ts

import "dotenv/config";
import { gateway, MODELS } from "../server/lib/gateway.js";

const ONE_LINER = "Reply with exactly the word 'pong' and nothing else.";

async function ping(model: string) {
  process.stdout.write(`  ${model.padEnd(35)} `);
  const t0 = Date.now();
  try {
    const res = await gateway.chat.completions.create({
      model,
      messages: [{ role: "user", content: ONE_LINER }],
      max_tokens: 10,
    });
    const text = res.choices?.[0]?.message?.content?.trim() ?? "";
    const elapsed = Date.now() - t0;
    console.log(`✓ "${text}" (${elapsed} ms)`);
    return true;
  } catch (e) {
    const elapsed = Date.now() - t0;
    console.error(`✗ FAILED (${elapsed} ms): ${(e as Error).message}`);
    return false;
  }
}

(async () => {
  console.log("Gateway smoke test against", process.env.ASSEMBLY_BASE_URL);
  const results = await Promise.all([
    ping(MODELS.chat),
    ping(MODELS.panel),
    ping(MODELS.final),
  ]);
  const failures = results.filter((r) => !r).length;
  process.exit(failures > 0 ? 1 : 0);
})();
