// End-to-end test of JD upload flow:
//   1. Upload the PDF, check what got extracted
//   2. Send chat messages to fill gaps + answer optionals
//   3. Verify the right-panel fields end up with the expected values

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const BASE = "http://localhost:3001";
const PDF = "C:/Users/Administrator/Desktop/ZenHire_AI_Native_Product_Engineer_JD.docx.pdf";

function divider(label) {
  console.log("\n" + "=".repeat(70));
  console.log("  " + label);
  console.log("=".repeat(70));
}

function showFields(fields) {
  const flat = {
    name: fields.name,
    hiringLimit: fields.hiringLimit,
    employmentType: fields.employmentType,
    workingFrom: fields.workingFrom,
    location: fields.location,
    industry: fields.industry,
    salary: fields.salary ? `${fields.salary.from ?? "?"}-${fields.salary.to ?? "?"} ${fields.salary.currency ?? ""} ${fields.salary.period ?? ""} public=${fields.salary.public}` : "(missing)",
    skills_count: fields.skills?.length ?? 0,
    skills_sample: fields.skills?.slice(0, 5).map((s) => `${s.name}(${s.importance})`).join(", ") ?? "",
    workExperience: fields.requirements?.workExperience
      ? JSON.stringify(fields.requirements.workExperience)
      : "(missing)",
    education: fields.requirements?.education
      ? JSON.stringify(fields.requirements.education)
      : "(missing)",
    licenses: fields.requirements?.licenses
      ? JSON.stringify(fields.requirements.licenses)
      : "(missing)",
    industryExperience: fields.requirements?.industryExperience
      ? JSON.stringify(fields.requirements.industryExperience)
      : "(missing)",
    reportsTo: fields.reportsTo ?? "(missing)",
  };
  for (const [k, v] of Object.entries(flat)) console.log(`  ${k.padEnd(20)} ${v}`);
}

async function streamChatTurn(draftId, userMessage) {
  console.log(`\n→ user: ${userMessage}`);
  const res = await fetch(`${BASE}/api/chat`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "text/event-stream" },
    body: JSON.stringify({ draftId, userMessage }),
  });
  if (!res.ok) {
    throw new Error(`/api/chat ${res.status}: ${await res.text()}`);
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  let assistantText = "";
  let chatMeta = null;
  let panelMeta = null;

  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    let sep;
    while ((sep = buf.indexOf("\n\n")) !== -1) {
      const raw = buf.slice(0, sep);
      buf = buf.slice(sep + 2);
      let eventName = "message";
      let data = "";
      for (const ln of raw.split("\n")) {
        if (ln.startsWith("event:")) eventName = ln.slice(6).trim();
        else if (ln.startsWith("data:")) data += ln.slice(5).trim();
      }
      if (!data) continue;
      let parsed;
      try { parsed = JSON.parse(data); } catch { continue; }
      if (eventName === "delta") assistantText += parsed.delta;
      else if (eventName === "chat-meta") chatMeta = parsed.payload;
      else if (eventName === "panel-meta") panelMeta = parsed.payload;
      else if (eventName === "error") console.log("  [error]", parsed.message);
    }
  }
  console.log(`← bot: ${assistantText}`);
  if (chatMeta) {
    console.log(`  chips (${chatMeta.quickRepliesMode}): ${chatMeta.quickReplies.join(" | ")}`);
    console.log(`  nextField: ${chatMeta.nextField}`);
  }
  if (panelMeta) {
    console.log(`  completion: ${panelMeta.completionPercentage}% isComplete=${panelMeta.isComplete}`);
  }
  return { chatMeta, panelMeta };
}

async function main() {
  divider("1. Upload PDF");
  const buf = readFileSync(PDF);
  const form = new FormData();
  form.append("jdFile", new Blob([buf], { type: "application/pdf" }), "ZenHire_AI_Native_Product_Engineer_JD.docx.pdf");

  const upRes = await fetch(`${BASE}/api/extract-jd`, { method: "POST", body: form });
  if (!upRes.ok) {
    console.error("extract-jd failed:", upRes.status, await upRes.text());
    process.exit(1);
  }
  const upBody = await upRes.json();
  const { meta, ...draft } = upBody;
  console.log("draftId:", draft.draftId);
  console.log("server completion:", draft.completionPercentage + "%");
  console.log("isComplete:", draft.isComplete);
  console.log("\nmeta from extractor:");
  console.log("  parser:", meta.parser);
  console.log("  extractor completion:", meta.completionPercentage + "%");
  console.log("  gapsToFill:", meta.gapsToFill);
  console.log("  jdTextLength:", meta.jdTextLength);

  console.log("\nseeded extractedFields:");
  showFields(draft.extractedFields);

  console.log("\nopening message:");
  const opener = draft.chatHistory[0];
  console.log(`  text: ${opener.content}`);
  console.log(`  chips: ${(opener.quickReplies ?? []).join(" | ")}`);
  console.log(`  nextField: ${opener.nextField}`);

  // -----------------------------------------------------------------
  // Reproduce the bug from the screenshot: answer education in TWO steps
  // (just "Bachelor's", then the bot follows up about fieldOfStudy) so the
  // chat agent has to walk past skills (already JD-filled) without re-asking.
  divider("2. Answer education (just level, no field of study yet)");
  const turn1 = await streamChatTurn(draft.draftId, "Bachelor's");
  if (turn1.panelMeta) {
    console.log("\nfields after turn 1:");
    showFields(turn1.panelMeta.extractedFields);
  }
  // CRITICAL ASSERTION: bot must NOT ask about skills (already filled by JD).
  const turn1NextField = turn1.chatMeta?.nextField;
  if (turn1NextField === "skills") {
    console.log("\n  ✗ REGRESSION: bot asked about skills despite 21 skills filled");
    console.log("    full meta:", JSON.stringify(turn1.chatMeta));
  }

  divider("2b. Answer field of study follow-up");
  const turn1b = await streamChatTurn(draft.draftId, "Bachelor's · Computer Science or related");
  if (turn1b.panelMeta) {
    console.log("\nfields after turn 1b:");
    showFields(turn1b.panelMeta.extractedFields);
  }
  const turn1bNextField = turn1b.chatMeta?.nextField;
  if (turn1bNextField === "skills") {
    console.log("\n  ✗ REGRESSION: bot still asked about skills");
    console.log("    full meta:", JSON.stringify(turn1b.chatMeta));
  }

  // Decide where to go next based on what the bot just asked.
  let nextField = turn1bNextField;

  // -----------------------------------------------------------------
  divider("3. Answer whatever the bot asks next (until we hit licenses)");
  let turn = 2;
  let currentFields = turn1.panelMeta?.extractedFields ?? draft.extractedFields;
  while (nextField && nextField !== "licenses" && nextField !== "done" && turn < 8) {
    let answer = "Skip";
    if (nextField === "salary") answer = "Keep private";
    else if (nextField === "reportsTo") answer = "Head of Engineering";
    else if (nextField === "keyResponsibilities") answer = "Skip";
    else if (nextField === "successCriteria") answer = "Skip";
    else if (nextField === "jobSummary") answer = "Skip";
    else answer = "Skip";
    const r = await streamChatTurn(draft.draftId, answer);
    if (r.panelMeta) currentFields = r.panelMeta.extractedFields;
    nextField = r.chatMeta?.nextField;
    turn++;
  }

  // -----------------------------------------------------------------
  divider("4. Answer licenses (AWS, Kubernetes)");
  const licenseTurn = await streamChatTurn(
    draft.draftId,
    "AWS Certified Developer, Certified Kubernetes Application Developer",
  );

  console.log("\nfinal fields:");
  if (licenseTurn.panelMeta) showFields(licenseTurn.panelMeta.extractedFields);

  // -----------------------------------------------------------------
  divider("5. Assertions");
  const finalFields = licenseTurn.panelMeta?.extractedFields ?? currentFields;
  const checks = [];

  function check(label, ok, detail = "") {
    checks.push({ label, ok, detail });
    console.log(`  ${ok ? "✓" : "✗"} ${label}${detail ? ` — ${detail}` : ""}`);
  }

  check(
    "did NOT re-ask about skills (turn 1)",
    turn1NextField !== "skills",
    `turn1.nextField=${turn1NextField}`,
  );
  check(
    "did NOT re-ask about skills (turn 1b)",
    turn1bNextField !== "skills",
    `turn1b.nextField=${turn1bNextField}`,
  );
  check("name extracted", !!finalFields.name, finalFields.name ?? "");
  check("hiringLimit set", finalFields.hiringLimit != null, String(finalFields.hiringLimit));
  check("employmentType set", !!finalFields.employmentType);
  check("workingFrom set", !!finalFields.workingFrom);
  check("location set", !!finalFields.location);
  check("industry set", !!finalFields.industry);
  check(
    "workExperience has .from (not just stub)",
    finalFields.requirements?.workExperience?.from != null,
    JSON.stringify(finalFields.requirements?.workExperience),
  );
  check(
    "education has .level (not just stub)",
    !!finalFields.requirements?.education?.level,
    JSON.stringify(finalFields.requirements?.education),
  );
  check("skills count >= 15", (finalFields.skills?.length ?? 0) >= 15, String(finalFields.skills?.length));
  check("salary resolved (object exists)", !!finalFields.salary, JSON.stringify(finalFields.salary));
  const licenses = finalFields.requirements?.licenses?.licenses ?? [];
  check("licenses captured", licenses.length >= 1, JSON.stringify(licenses));
  check(
    "licenses include AWS",
    licenses.some((l) => /aws/i.test(l)),
  );
  check(
    "licenses include Kubernetes",
    licenses.some((l) => /kubernetes/i.test(l)),
  );

  const allPassed = checks.every((c) => c.ok);
  console.log("\n" + (allPassed ? "✅ ALL CHECKS PASSED" : "❌ SOME CHECKS FAILED"));
  process.exit(allPassed ? 0 : 1);
}

main().catch((e) => {
  console.error("\n[fatal]", e);
  process.exit(2);
});
