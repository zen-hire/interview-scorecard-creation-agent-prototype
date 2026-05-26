// Incremental JSON-text-field extractor for streaming structured outputs.
//
// As OpenAI streams tokens that together form a JSON object like:
//   {"text":"Hi there, how many?","quickReplies":[...], ...}
// we want to emit each character of the `text` field to the UI as it
// arrives, without waiting for the full object to finish.
//
// Property order in the schema is preserved by OpenAI strict mode, so `text`
// comes first. We scan the running buffer for `"text":"`, then decode the
// string value character-by-character, watching for JSON escapes, until we
// hit the unescaped closing quote.

export class JsonTextStreamer {
  private buffer = "";
  private decodedSoFar = "";
  private state: "before-text" | "in-text" | "after-text" = "before-text";

  /** Feed a streamed token. Returns any NEW decoded text characters. */
  feed(chunk: string): string {
    this.buffer += chunk;
    if (this.state === "after-text") return "";

    if (this.state === "before-text") {
      // Find the opening `"text":"` marker. Tolerates whitespace.
      const m = this.buffer.match(/"text"\s*:\s*"/);
      if (!m) return "";
      // Consume up to and including the opening quote.
      this.buffer = this.buffer.slice(m.index! + m[0].length);
      this.state = "in-text";
    }

    // Decode as much of the JSON string as we can without overrunning.
    const { decoded, consumed, complete } = decodeJsonString(this.buffer);
    this.buffer = this.buffer.slice(consumed);
    if (complete) this.state = "after-text";

    const delta = decoded;
    this.decodedSoFar += delta;
    return delta;
  }

  get fullText(): string {
    return this.decodedSoFar;
  }
}

/**
 * Decode JSON string contents (without surrounding quotes) from the start of
 * `s`, stopping at the first unescaped `"` or end of input. Returns the
 * decoded characters, how many input characters were consumed (including the
 * closing quote if any), and whether the string is complete.
 *
 * Handles `\"`, `\\`, `\/`, `\n`, `\t`, `\r`, `\b`, `\f`, and `\uXXXX`.
 *
 * If the input ends in the middle of an escape sequence, stops just before
 * the incomplete escape (consumed < input length) so the caller can wait for
 * more bytes.
 */
function decodeJsonString(s: string): {
  decoded: string;
  consumed: number;
  complete: boolean;
} {
  let out = "";
  let i = 0;
  while (i < s.length) {
    const c = s[i]!;
    if (c === '"') {
      // End of string — consume the quote.
      return { decoded: out, consumed: i + 1, complete: true };
    }
    if (c !== "\\") {
      out += c;
      i++;
      continue;
    }
    // Escape: need one more char (or 5 more for \u).
    if (i + 1 >= s.length) break;
    const next = s[i + 1]!;
    if (next === "u") {
      if (i + 6 > s.length) break;
      const hex = s.slice(i + 2, i + 6);
      out += String.fromCharCode(parseInt(hex, 16));
      i += 6;
      continue;
    }
    const map: Record<string, string> = {
      '"': '"',
      "\\": "\\",
      "/": "/",
      n: "\n",
      t: "\t",
      r: "\r",
      b: "\b",
      f: "\f",
    };
    out += map[next] ?? next;
    i += 2;
  }
  return { decoded: out, consumed: i, complete: false };
}
