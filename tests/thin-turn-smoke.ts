// Targets the failure mode that triggered the empty-text fallback in three
// previous sessions: a thin turn-2 reply ("just a number"). With the new
// json_schema enforcement, the model MUST emit non-empty text.

const port = process.env.PORT ?? "3001";

async function streamOne(draftId: string, userMessage: string) {
  console.log(`\n>>> user: ${userMessage}`);
  const res = await fetch(`http://localhost:${port}/api/chat`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ draftId, userMessage }),
  });
  if (!res.body) throw new Error("no body");
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  let bubble = "";
  let meta: unknown = null;
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    while (buf.includes("\n\n")) {
      const idx = buf.indexOf("\n\n");
      const block = buf.slice(0, idx);
      buf = buf.slice(idx + 2);
      const lines = block.split("\n");
      let ev = "message";
      let data = "";
      for (const ln of lines) {
        if (ln.startsWith("event:")) ev = ln.slice(6).trim();
        else if (ln.startsWith("data:")) data += ln.slice(5).trim();
      }
      if (!data) continue;
      const parsed = JSON.parse(data);
      if (ev === "delta") bubble += parsed.delta;
      else if (ev === "meta") meta = parsed.payload;
    }
  }
  console.log(`<<< bubble: ${bubble.trim() || "[EMPTY ⚠]"}`);
  console.log(
    `    meta:   nextField=${(meta as any)?.nextField}  chips=${JSON.stringify(
      (meta as any)?.quickReplies,
    )}  mode=${(meta as any)?.quickRepliesMode}  completion=${(meta as any)?.completionPercentage}%`,
  );
  return { bubble: bubble.trim(), meta: meta as any };
}

const draftRes = await fetch(`http://localhost:${port}/api/draft`, { method: "POST" });
const draft = (await draftRes.json()) as { draftId: string };
console.log("draft", draft.draftId);

const TURNS = ["Product engineer", "2", "Full-time", "Remote", "Berlin"];
let emptyBubbles = 0;
for (const t of TURNS) {
  const r = await streamOne(draft.draftId, t);
  if (r.bubble.length === 0) emptyBubbles++;
}
console.log(`\n${emptyBubbles === 0 ? "✓ no empty bubbles" : `✗ ${emptyBubbles} empty bubble(s)`}`);
process.exit(emptyBubbles > 0 ? 1 : 0);
