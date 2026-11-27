import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { Sql } from "./db";
import { withDatabase } from "./errors";
import type { Caller } from "./identity";
import {
  BUSINESS_QUESTIONS,
  COMPARISONS,
  COMPARISON_DESCRIPTIONS,
  QUESTIONS,
  SALES_TABLES,
  compareDesigns,
  describeSchema,
} from "./sales";

// Three read-only tools over the company's sales data. None of them accepts
// SQL: the model chooses a table, a named question or a named comparison from
// a fixed list, and src/sales.ts holds the SQL behind each one. Every query is
// filtered to the caller's company (caller.orgId, from the verified token).
//
// Tool names, descriptions and schemas are prompts: the model reads them to
// decide which tool to use and what to send.

const READ_ONLY = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const;

// A row of results: column name to value.
const resultRow = z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()]));

const NO_DATA_HINT =
  "Your company has no sales data yet. Ask whoever runs this server to load the sample data into your company " +
  "(npm run db:seed in the server project).";

export function registerSalesTools(server: McpServer, sql: () => Sql, caller: Caller): void {
  server.registerTool(
    "describe_schema",
    {
      title: "Describe the sales database",
      description:
        "Describe the company's sales database: its tables (categories, products, customers, orders, order_items), " +
        "each column with its type and meaning, the primary key, foreign keys, unique and check constraints, and how " +
        "many rows your company has in each table. Use this to explain how the data is organized or how tables " +
        "relate, or before answering a question about the design. It doesn't return the data itself: use " +
        "answer_business_question for that.",
      inputSchema: z.object({
        table: z
          .enum(SALES_TABLES, { error: `table must be one of: ${SALES_TABLES.join(", ")}.` })
          .optional()
          .describe("Describe only this table. Leave it out to describe all five."),
      }),
      outputSchema: z.object({
        tables: z.array(
          z.object({
            name: z.string(),
            description: z.string(),
            rowsInYourCompany: z.number().int(),
            columns: z.array(
              z.object({ name: z.string(), type: z.string(), required: z.boolean(), description: z.string() }),
            ),
            primaryKey: z.string(),
            foreignKeys: z.array(z.string()),
            unique: z.array(z.string()),
            checks: z.array(z.string()),
          }),
        ),
      }),
      annotations: { title: "Describe the sales database", ...READ_ONLY },
    },
    async ({ table }) =>
      withDatabase("describe_schema", "Try again in a moment.", async () => {
        const tables = await describeSchema(sql(), caller.orgId, table);
        const lines = tables.map(
          (t) =>
            `${t.name} (${t.rowsInYourCompany} rows in your company): ${t.description}\n` +
            `  columns: ${t.columns.map((c) => c.name).join(", ")}\n` +
            `  ${t.primaryKey}${t.foreignKeys.length ? `; ${t.foreignKeys.join("; ")}` : ""}`,
        );
        return {
          content: [{ type: "text" as const, text: lines.join("\n") }],
          structuredContent: { tables },
        };
      }),
  );

  const questionList = QUESTIONS.map((q) => `${q} (${BUSINESS_QUESTIONS[q].description})`).join("; ");

  server.registerTool(
    "answer_business_question",
    {
      title: "Answer a business question",
      description:
        "Answer one of ten common questions about the company's sales, from its own orders: " +
        `${questionList}. ` +
        "Pick the question that matches what the user asked. Optionally narrow it to one year, and for ranked lists " +
        "choose how many rows to return. Amounts are in the shop's currency. If none of the ten fits, say so rather " +
        "than forcing one.",
      inputSchema: z.object({
        question: z
          .enum(QUESTIONS, { error: `question must be one of: ${QUESTIONS.join(", ")}.` })
          .describe("Which question to answer."),
        year: z
          .number({ error: "year must be a whole number, e.g. 2025." })
          .int("year must be a whole number, e.g. 2025.")
          .min(2000, "year must be 2000 or later.")
          .max(2100, "year must be 2100 or earlier.")
          .optional()
          .describe("Only count orders from this year, e.g. 2025. Leave it out for all years."),
        limit: z
          .number({ error: "limit must be a whole number from 1 to 50." })
          .int("limit must be a whole number from 1 to 50.")
          .min(1, "limit must be at least 1.")
          .max(50, "limit can be at most 50.")
          .default(10)
          .describe("For ranked lists (top products, best customers...), how many rows to return. Defaults to 10."),
      }),
      outputSchema: z.object({
        question: z.enum(QUESTIONS),
        about: z.string().describe("What the rows answer."),
        year: z.number().int().nullable(),
        rows: z.array(resultRow),
      }),
      annotations: { title: "Answer a business question", ...READ_ONLY },
    },
    async ({ question, year, limit }) =>
      withDatabase("answer_business_question", "Try again in a moment.", async () => {
        const definition = BUSINESS_QUESTIONS[question];
        const rows = await definition.run(sql(), { orgId: caller.orgId, year: year ?? null, limit });
        const period = year ? ` in ${year}` : "";
        const text =
          rows.length === 0
            ? year
              ? `No sales${period} for ${question}. Try without a year, or another year.`
              : NO_DATA_HINT
            : `${question}${period}: ${definition.description}.\n` +
              rows.map((row) => `- ${Object.values(row).join(" | ")}`).join("\n");
        return {
          content: [{ type: "text" as const, text }],
          structuredContent: { question, about: definition.description, year: year ?? null, rows },
        };
      }),
  );

  const comparisonList = COMPARISONS.map((c) => `${c} (${COMPARISON_DESCRIPTIONS[c]})`).join("; ");

  server.registerTool(
    "compare_designs",
    {
      title: "Compare the spreadsheet with the normalized design",
      description:
        "Show why the database is normalized: ask the same question of the original flat sales spreadsheet " +
        "(one row per order line, with customer and product details copied onto every row) and of the company's " +
        "normalized tables, and report what differs and which anomaly causes it. Comparisons: " +
        `${comparisonList}. ` +
        "Use this when the user asks why the data is designed this way, why the old spreadsheet gave odd answers " +
        "(such as a customer in two cities), or what normalization fixes.",
      inputSchema: z.object({
        comparison: z
          .enum(COMPARISONS, { error: `comparison must be one of: ${COMPARISONS.join(", ")}.` })
          .describe("Which comparison to run."),
      }),
      outputSchema: z.object({
        comparison: z.enum(COMPARISONS),
        flatDesign: z.array(resultRow).describe("What the flat spreadsheet says."),
        normalizedDesign: z.array(resultRow).describe("What your company's normalized tables say."),
        anomaly: z.string().describe("The problem in the spreadsheet design."),
        why: z.string().describe("Why the normalized design avoids it."),
      }),
      annotations: { title: "Compare designs", ...READ_ONLY },
    },
    async ({ comparison }) =>
      withDatabase("compare_designs", "Try again in a moment.", async () => {
        const result = await compareDesigns(sql(), caller.orgId, comparison);
        const show = (rows: Record<string, unknown>[]) =>
          rows.length === 0 ? "  (no rows)" : rows.map((row) => `  - ${JSON.stringify(row)}`).join("\n");
        const text =
          `${comparison}: ${COMPARISON_DESCRIPTIONS[comparison]}\n` +
          `Flat spreadsheet:\n${show(result.flatDesign)}\n` +
          `Your normalized tables:\n${show(result.normalizedDesign)}\n` +
          `Anomaly: ${result.anomaly}\nWhy normalized avoids it: ${result.why}`;
        return {
          content: [{ type: "text" as const, text }],
          structuredContent: { ...result },
        };
      }),
  );
}
