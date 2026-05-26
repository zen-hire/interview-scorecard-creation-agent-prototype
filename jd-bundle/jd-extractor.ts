/**
 * JD → structured fields extractor.
 *
 * Single LLM call (Claude Sonnet 4.6 via the openai SDK against an openai-compat
 * base URL — Anthropic itself works, or any gateway like AssemblyAI's). One-shot,
 * not streaming. JSON mode.
 *
 * Pipeline:
 *   1. parseJd(file) → plain text  (see jd-parser.ts)
 *   2. extractJd(text) → structured fields  (this file)
 *   3. Seed the wizard's draft.extractedFields with the result, then transition to chat
 *      so the chat agent can fill any remaining gaps.
 *
 * Output shape is aligned to `position-output.schema.json` and to the chat orchestrator's
 * extracted-fields shape, so the JD path and the chat path are interchangeable downstream.
 *
 * Install:
 *   npm install openai
 *
 * Env:
 *   - `ANTHROPIC_API_KEY` (when calling Anthropic directly), OR
 *   - `ASSEMBLYAI_API_KEY` / your gateway key (when calling an openai-compat proxy).
 *   - `JD_EXTRACTOR_BASE_URL` (optional override, defaults to Anthropic's endpoint).
 *   - `JD_EXTRACTOR_MODEL` (optional, defaults to claude-sonnet-4-6).
 */
import OpenAI from "openai";
import {
	JD_EXTRACTOR_REQUIRED_FIELDS,
	JD_EXTRACTOR_SYSTEM_PROMPT,
} from "./jd-extractor.prompt";

const DEFAULT_MODEL = "claude-sonnet-4-6";
const DEFAULT_BASE_URL = "https://api.anthropic.com/v1/";

export interface JdExtractResult {
	fieldsExtracted: Record<string, unknown>;
	completionPercentage: number;
	gapsToFill: string[];
}

const client = new OpenAI({
	apiKey: process.env.ANTHROPIC_API_KEY ?? process.env.ASSEMBLYAI_API_KEY ?? "",
	baseURL: process.env.JD_EXTRACTOR_BASE_URL ?? DEFAULT_BASE_URL,
});

export async function extractJd(jdText: string): Promise<JdExtractResult> {
	if (!jdText?.trim()) {
		return { fieldsExtracted: {}, completionPercentage: 0, gapsToFill: [...JD_EXTRACTOR_REQUIRED_FIELDS] };
	}

	const response = await client.chat.completions.create({
		model: process.env.JD_EXTRACTOR_MODEL ?? DEFAULT_MODEL,
		response_format: { type: "json_object" },
		temperature: 0.2,
		max_tokens: 2000,
		messages: [
			{ role: "system", content: JD_EXTRACTOR_SYSTEM_PROMPT },
			{ role: "user", content: jdText },
		],
	});

	const raw = response.choices[0]?.message?.content ?? "{}";

	let parsed: Partial<JdExtractResult>;
	try {
		parsed = JSON.parse(raw);
	} catch (err) {
		throw new Error(`JD extractor returned invalid JSON: ${err instanceof Error ? err.message : String(err)}`);
	}

	const fieldsExtracted = (parsed.fieldsExtracted ?? {}) as Record<string, unknown>;
	const completionPercentage = parsed.completionPercentage ?? percentFor(fieldsExtracted);
	const gapsToFill = Array.isArray(parsed.gapsToFill) ? parsed.gapsToFill : gapsFor(fieldsExtracted);

	return { fieldsExtracted, completionPercentage, gapsToFill };
}

function isFilled(v: unknown): boolean {
	if (v === undefined || v === null) return false;
	if (Array.isArray(v)) return v.length > 0;
	if (typeof v === "string") return v.trim().length > 0;
	if (typeof v === "object") return Object.keys(v as Record<string, unknown>).length > 0;
	return true;
}

function percentFor(fields: Record<string, unknown>): number {
	const filled = JD_EXTRACTOR_REQUIRED_FIELDS.filter((k) => isFilled(fields[k])).length;
	return Math.round((filled / JD_EXTRACTOR_REQUIRED_FIELDS.length) * 100);
}

function gapsFor(fields: Record<string, unknown>): string[] {
	return JD_EXTRACTOR_REQUIRED_FIELDS.filter((k) => !isFilled(fields[k]));
}
