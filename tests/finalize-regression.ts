// Reproduce the failed finalize from session 65633cbb. Hand-craft the same
// panelEditedFields + chatHistory that previously failed validation twice,
// then verify the normalizer + improved retry succeed.

import "dotenv/config";
import { runFinalExtractor } from "../server/agents/final-extractor.js";
import { validateFinalJson } from "../server/lib/validator.js";
import { normalizeFinalJson } from "../server/lib/normalize-final.js";

const chatHistory = [
  { role: "user" as const, content: "Software Engineer", timestamp: "" },
  { role: "user" as const, content: "2-3", timestamp: "" },
  { role: "user" as const, content: "Part-time", timestamp: "" },
  { role: "user" as const, content: "On-site", timestamp: "" },
  { role: "user" as const, content: "New York, USA", timestamp: "" },
  { role: "user" as const, content: "Healthcare", timestamp: "" },
  { role: "user" as const, content: "actually industry is nursing", timestamp: "" },
  { role: "user" as const, content: "Healthcare IT systems, SQL, JavaScript", timestamp: "" },
  { role: "user" as const, content: "Add salary range", timestamp: "" },
  { role: "user" as const, content: "Custom amount", timestamp: "" },
  { role: "user" as const, content: "77000-88000 USD per year", timestamp: "" },
  { role: "user" as const, content: "Add experience expectations", timestamp: "" },
  { role: "user" as const, content: "3-5 years", timestamp: "" },
  { role: "user" as const, content: "Finish up", timestamp: "" },
];

// `hiringLimit: "2-3"` is intentionally a string here to reproduce the
// original failed-finalize case; the normalizer should repair it.
const panelEditedFields = {
  defaultLanguage: "en",
  isJobDescriptionUpdated: false,
  name: "Software Engineer",
  hiringLimit: "2-3" as unknown as number,
  employmentType: "part-time" as const,
  workingFrom: "on-site" as const,
  location: "New York, USA",
  industry: "Nursing",
  skills: [
    { name: "Healthcare IT systems", importance: 3 },
    { name: "SQL", importance: 3 },
    { name: "JavaScript", importance: 3 },
  ],
};

// Unit test the normalizer on the exact attempt-1 payload that failed.
console.log("=== Normalizer unit test ===");
const buggy = {
  name: "Software Engineer",
  hiringLimit: "2-3",
  employmentType: "part-time",
  workingFrom: "on-site",
  location: "New York, USA",
  industry: "Nursing",
  defaultLanguage: "en",
  companyLocationId: null,
  isJobDescriptionUpdated: false,
  salary: { min: 77000, max: 88000, currency: "USD", period: "year", salaryType: "gross", public: false },
  skills: [
    { name: "Healthcare IT systems", importance: 3 },
    { name: "SQL", importance: 3 },
    { name: "JavaScript", importance: 3 },
  ],
  requirements: {
    workExperience: { min: 3, max: 5, unit: "years" },
    ambition: { isEnabled: false, importance: 1 },
  },
};
const fixed = normalizeFinalJson(buggy);
console.log("After normalize:", JSON.stringify(fixed, null, 2));
const vCheck = validateFinalJson(fixed);
console.log(vCheck.valid ? "  ✓ normalizer alone makes attempt-1 payload valid" : `  ✗ still invalid: ${vCheck.errors.join("; ")}`);

console.log("\n=== Live finalize call (real LLM, retry path included) ===");
const result = await runFinalExtractor({ chatHistory, panelEditedFields });
console.log(result.ok ? "✓ FINALIZE OK" : "✗ FINALIZE FAILED");
if (result.ok) {
  console.log("Final JSON:", JSON.stringify(result.json, null, 2));
} else {
  console.log("Errors:", result.errors);
}
console.log("Attempts:", result.diag.attempts.length);
for (const [i, a] of result.diag.attempts.entries()) {
  console.log(`  attempt ${i + 1}: latency=${a.latencyMs}ms parseOk=${a.parseOk} validationErrors=${a.validationErrors.length}`);
}
process.exit(result.ok ? 0 : 1);
