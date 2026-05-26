// Single-turn smoke: verify Agent 1 streaming + tool call AND Agent 3
// JSON extraction both work through the gateway. Cheap (~$0.003).

import "dotenv/config";
import { draftStore } from "../server/draft-store.js";
import { runChatTurn } from "../server/orchestrator.js";

const draft = draftStore.create("chat");
console.log(`draft ${draft.draftId} created\n`);

const events: { type: string; data: unknown }[] = [];
let textBuf = "";

await runChatTurn(draft.draftId, "Senior backend dev in Berlin, remote", (e) => {
  events.push({ type: e.type, data: e });
  if (e.type === "delta") textBuf += e.delta;
});

console.log("--- assistant text ---");
console.log(textBuf);
console.log("\n--- meta event ---");
const meta = events.find((e) => e.type === "meta");
console.log(JSON.stringify(meta?.data, null, 2));
console.log("\n--- final draft state ---");
console.log(JSON.stringify(draftStore.get(draft.draftId), null, 2));
