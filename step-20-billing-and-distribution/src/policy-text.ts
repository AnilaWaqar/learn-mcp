// Splits a policy document into passages: ONE PASSAGE PER NUMBERED RULE, each
// with the line it starts on (book lessons 19.13 and 19.16).
//
// Why one rule per passage: a passage is what a search returns and what an
// answer cites. A whole document as one passage would match almost anything
// and its citation would point at nothing in particular; the book measured
// whole-document passages finding 7 of 10 answers, one rule per passage 10 of
// 10. A rule is the smallest piece that still makes sense on its own.
//
// The format is plain Markdown:
//
//   # Discount policy                      <- line 1, the title
//   Applies to: Harbor Supplies            <- other text is kept out of passages
//
//   1. A salesperson may give up to 10%... <- line 4, passage 1
//      (an indented or wrapped line continues the rule above it)
//   2. ...                                 <- passage 2
//
// Line numbers count every line, blank ones and the title included, so a
// citation matches what a person sees when they open the file.
//
// Used by npm run embed (Node) and by add_policy_document (the Worker).

export interface Passage {
  line: number; // where the rule starts, 1-based
  content: string; // the rule, as written, wrapped lines joined
}

export interface PolicyDocument {
  title: string;
  passages: Passage[];
}

// What is EMBEDDED for a passage: the rule with its document's title in
// front, e.g. "Returns policy: 2. Opened items can be returned...". The
// stored and cited text stays the rule alone. A rule on its own often doesn't
// say what it is about ("2. Opened items can't be returned unless faulty"
// doesn't say "returns policy"); with the title, its embedding does. Measured
// on evals/retrieval.json with bge-m3 (NOTES.md, prompt 7): without the title,
// an off-topic question (0.556) scored above a right answer (0.554), so no
// threshold could separate them; with it, 0.513 against 0.538.
// Every embedder of passages must use this, or stored and new passages would
// be embedded differently.
export function embeddingText(title: string, passage: Passage): string {
  return `${title}: ${passage.content}`;
}

export const MAX_RULES = 60;
export const MAX_RULE_LENGTH = 2000; // matches the CHECK on policy_passages.content

const TITLE = /^#\s+(.+?)\s*$/;
const RULE = /^\s*\d{1,3}[.)]\s+\S/;

export class PolicyFormatError extends Error {}

export function splitPolicy(text: string): PolicyDocument {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");

  const titleLine = lines.find((line) => TITLE.test(line));
  if (!titleLine) throw new PolicyFormatError('The document needs a title on its own line, like "# Discount policy".');
  const title = TITLE.exec(titleLine)![1]!;

  const passages: Passage[] = [];
  let current: { line: number; parts: string[] } | null = null;
  const finish = () => {
    if (current) passages.push({ line: current.line, content: current.parts.join(" ") });
    current = null;
  };

  lines.forEach((raw, index) => {
    const line = raw.trim();
    if (RULE.test(raw)) {
      finish();
      current = { line: index + 1, parts: [line] };
    } else if (line === "" || TITLE.test(raw) || raw.startsWith("#")) {
      finish(); // a blank line or a heading ends the rule
    } else if (current) {
      current.parts.push(line); // a wrapped line continues the rule
    }
  });
  finish();

  if (passages.length === 0) {
    throw new PolicyFormatError('The document has no numbered rules. Write each rule on its own line, like "1. ...".');
  }
  if (passages.length > MAX_RULES) {
    throw new PolicyFormatError(`The document has ${passages.length} rules; the limit is ${MAX_RULES}. Split it into two documents.`);
  }
  const long = passages.find((passage) => passage.content.length > MAX_RULE_LENGTH);
  if (long) {
    throw new PolicyFormatError(
      `The rule on line ${long.line} is ${long.content.length} characters; the limit is ${MAX_RULE_LENGTH}. Split it into smaller rules.`,
    );
  }
  return { title, passages };
}
