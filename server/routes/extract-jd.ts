// JD-ingestion entry point. Accepts EITHER a multipart file upload (jdFile,
// PDF/DOCX/TXT, max 10MB) OR a JSON body with raw text ({ jdText }). Parses,
// extracts structured fields, creates a new draft with those fields pre-seeded
// and a context-aware opening message that asks about the first gap.

import { Router } from "express";
import multer from "multer";
import { draftStore } from "../draft-store.js";
import { parseJd, parsePastedText, type ParsedJd } from "../lib/jd-parser.js";
import { extractJd } from "../agents/jd-extractor.js";
import { logEvent } from "../lib/session-log.js";

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 },
});

export const extractJdRouter = Router();

// Hardcoded opening-message templates keyed by the chat agent's nextField
// names. After JD ingestion, we use the FIRST gap from gapsToFill to pick the
// right opener so the recruiter sees an immediate, contextual question.
const OPENING_BY_FIELD: Record<
  string,
  { text: string; chips: string[]; mode: "single" | "multi" }
> = {
  name: {
    text: "I've pulled what I could from your JD. What's the job title for this position?",
    chips: ["Software Engineer", "Product Manager", "Sales Manager", "UX Designer"],
    mode: "single",
  },
  hiringLimit: {
    text: "Got the basics from your JD. How many people are you hiring for this role?",
    chips: ["Just one", "2-3", "4-5", "5+"],
    mode: "single",
  },
  employmentType: {
    text: "JD parsed. Is this position full-time, part-time, contract, temporary, or an internship?",
    chips: ["Full-time", "Part-time", "Contract", "Internship"],
    mode: "single",
  },
  workingFrom: {
    text: "JD parsed. Will this role be on-site, remote, or hybrid?",
    chips: ["On-site", "Remote", "Hybrid"],
    mode: "single",
  },
  location: {
    text: "JD parsed. Which city will this role be based in?",
    chips: ["Berlin, Germany", "London, UK", "New York, USA", "Lisbon, Portugal"],
    mode: "single",
  },
  industry: {
    text: "JD parsed. What industry is this role in?",
    chips: ["Tech", "Healthcare", "Finance", "E-commerce"],
    mode: "single",
  },
  workExperience: {
    text: "JD parsed. How many years of experience are required?",
    chips: ["1-2 years", "3-5 years", "5+ years", "Open to all levels"],
    mode: "single",
  },
  education: {
    text: "JD parsed. What's the minimum education level required?",
    chips: ["High school", "Bachelor's", "Master's", "No specific requirement"],
    mode: "single",
  },
  skills: {
    text: "JD parsed. What are the key skills needed? Pick all that apply.",
    chips: ["React", "TypeScript", "Python", "SQL", "Communication"],
    mode: "multi",
  },
  salary: {
    text: "JD parsed. Want to publish a salary range, or keep it private?",
    chips: ["Set a range", "Keep private"],
    mode: "single",
  },
  done: {
    text: "I've pulled everything I could from your JD — looks complete! You can refine any pill on the right or hit Continue when ready.",
    chips: [],
    mode: "single",
  },
};

function pickOpener(gaps: string[]) {
  const first = gaps[0] && OPENING_BY_FIELD[gaps[0]] ? gaps[0] : "done";
  const template = OPENING_BY_FIELD[first]!;
  return {
    content: template.text,
    quickReplies: template.chips,
    quickRepliesMode: template.mode,
    nextField: first,
  };
}

extractJdRouter.post("/", upload.single("jdFile"), async (req, res) => {
  try {
    let parsed: ParsedJd;
    if (req.file) {
      parsed = await parseJd({
        originalname: req.file.originalname,
        mimetype: req.file.mimetype,
        size: req.file.size,
        buffer: req.file.buffer,
      });
    } else {
      const jdText = (req.body as { jdText?: string })?.jdText ?? "";
      parsed = parsePastedText(jdText);
    }
    if (parsed.text.length < 100) {
      res.status(422).json({
        error:
          "Could not read enough text from the JD — try pasting the text directly or upload a different file.",
        parser: parsed.parser,
        textLength: parsed.text.length,
      });
      return;
    }

    const extracted = await extractJd(parsed.text);
    const draft = draftStore.create("upload", {
      extractedFields: extracted.fieldsExtracted,
      openingMessage: pickOpener(extracted.gapsToFill),
    });

    void logEvent(draft.draftId, "draft-created", {
      mode: "upload",
      parser: parsed.parser,
      fileName: req.file?.originalname ?? null,
      jdTextLength: parsed.text.length,
      extractorCompletion: extracted.completionPercentage,
      gapsToFill: extracted.gapsToFill,
      extractorLatencyMs: extracted.diag.latencyMs,
    });

    res.json({
      ...draft,
      meta: {
        parser: parsed.parser,
        completionPercentage: extracted.completionPercentage,
        gapsToFill: extracted.gapsToFill,
        jdTextLength: parsed.text.length,
      },
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    res.status(400).json({ error: message });
  }
});
