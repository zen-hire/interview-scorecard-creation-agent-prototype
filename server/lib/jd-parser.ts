/**
 * Plain-text extraction from an uploaded JD file (PDF, DOCX, TXT).
 *
 * Framework-agnostic (no NestJS, no Express, no Fastify) — takes a buffer + metadata
 * and returns plain text. Wire it into whichever upload handler your prototype uses
 * (multer, @fastify/multipart, etc.).
 *
 * Library choices:
 *   - `unpdf` for PDFs. Maintained by the unjs (Nuxt/Nitro) team, TypeScript-native,
 *     small dep tree, wraps PDF.js under the hood. We deliberately DON'T use
 *     `pdf-parse@2.x` — it's a fork of an abandoned package whose transitive deps
 *     (pdfjs-dist v5, @napi-rs/canvas) trigger ~50 high/critical npm audit findings.
 *   - `mammoth` for DOCX. The standard for .docx → plain text in Node.
 *   - Built-in `Buffer.toString('utf-8')` for TXT.
 *
 * Install:
 *   npm install unpdf mammoth
 *
 * Scanned-image PDFs without an embedded text layer return empty / very short text —
 * caller should check `text.length < 100` and fall back to the "paste manually" path.
 */
import * as mammoth from "mammoth";
import { extractText, getDocumentProxy } from "unpdf";

const MAX_BYTES = 10 * 1024 * 1024; // 10 MB

export type JdParser = "unpdf" | "mammoth" | "utf8";

export interface ParsedJd {
	text: string;
	parser: JdParser;
}

export interface UploadedFile {
	originalname: string;
	mimetype: string;
	size: number;
	buffer: Buffer;
}

export async function parseJd(file: UploadedFile): Promise<ParsedJd> {
	if (!file?.buffer) throw new Error("No file uploaded under field 'jdFile'");
	if (file.size > MAX_BYTES) throw new Error(`JD file exceeds ${MAX_BYTES} bytes`);

	const mime = (file.mimetype ?? "").toLowerCase();
	const name = file.originalname?.toLowerCase() ?? "";

	if (mime === "application/pdf" || name.endsWith(".pdf")) {
		const pdf = await getDocumentProxy(new Uint8Array(file.buffer));
		const { text } = await extractText(pdf, { mergePages: true });
		return { text: (text ?? "").trim(), parser: "unpdf" };
	}

	if (
		mime === "application/vnd.openxmlformats-officedocument.wordprocessingml.document" ||
		name.endsWith(".docx")
	) {
		const result = await mammoth.extractRawText({ buffer: file.buffer });
		return { text: (result.value ?? "").trim(), parser: "mammoth" };
	}

	if (mime === "text/plain" || name.endsWith(".txt")) {
		return { text: file.buffer.toString("utf-8").trim(), parser: "utf8" };
	}

	throw new Error(`Unsupported file type "${mime}". Use PDF, DOCX, or TXT.`);
}

/**
 * Convenience helper for the paste-text path (no file upload).
 * Skips parsing and returns the input verbatim, tagged as "utf8".
 */
export function parsePastedText(jdText: string): ParsedJd {
	const trimmed = (jdText ?? "").trim();
	if (!trimmed) throw new Error("Pasted JD text is empty");
	return { text: trimmed, parser: "utf8" };
}
