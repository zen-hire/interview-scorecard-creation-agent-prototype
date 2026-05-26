// Hit the HTTP SSE endpoint exactly like the browser does and print every event.
// Run with: npx tsx tests/http-smoke.ts

const port = process.env.PORT ?? "3001";

async function go() {
  const draftRes = await fetch(`http://localhost:${port}/api/draft`, { method: "POST" });
  const draft = (await draftRes.json()) as { draftId: string };
  console.log("draft", draft.draftId);

  const res = await fetch(`http://localhost:${port}/api/chat`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      draftId: draft.draftId,
      userMessage: "Senior backend dev in Berlin, remote",
    }),
  });
  console.log("status", res.status);
  if (!res.body) throw new Error("no body");

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    const text = decoder.decode(value, { stream: true });
    buf += text;
    while (buf.includes("\n\n")) {
      const idx = buf.indexOf("\n\n");
      const block = buf.slice(0, idx);
      buf = buf.slice(idx + 2);
      console.log("EVENT:", block.replace(/\n/g, " | "));
    }
  }
  console.log("done");
}
go().catch((e) => {
  console.error(e);
  process.exit(1);
});
