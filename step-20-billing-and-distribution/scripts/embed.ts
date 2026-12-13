// Loads a set of sales policies into one company, one passage per rule, with
// embeddings, and embeds that company's product descriptions:
//
//   npm run embed -- <company id> <policy set> [--database DEDICATED_1]
//
// <policy set> is a folder in policies/ (harbor or summit). Each .md file in
// it is one document; its file name is the document id used in citations
// (policies/harbor/discounts.md -> "discounts").
//
// --database picks the tenant database: the shared one (DATABASE_URL) by
// default, or a dedicated one (DATABASE_URL_DEDICATED_<name>) for a company on
// the dedicated tier (TENANCY.md). The Worker finds the right one through the
// tenant catalog; this script is told.
//
// Which model (scripts/embedder.ts):
// - bge-m3 on Workers AI by default, through your `wrangler login` (the same
//   login that deploys). No token to create or copy.
// - the offline test embedder with EMBEDDINGS=test, e.g.
//     $env:EMBEDDINGS="test"; npm run embed -- org_demo harbor
//
// The Worker must use the same model as the stored passages, or every search
// compares numbers from two different models. Load with bge-m3 for the
// deployed server (EMBEDDINGS=workers-ai in wrangler.jsonc).
//
// Each document is replaced in one transaction, so running it again updates
// the documents in the set and leaves the company's other documents alone.
// It runs as the owner (DATABASE_URL), which may write any company's rows.
//
// This file runs in Node (24+ runs TypeScript directly), never in the Worker.
import { readFile, readdir } from "node:fs/promises";
import postgres from "postgres";
import { replaceDocument, embedProducts } from "../src/policy-store.ts";
import { embeddingText, splitPolicy } from "../src/policy-text.ts";
import { scriptEmbedder } from "./embedder.ts";

const ORG_ID = /^[A-Za-z0-9_]{3,64}$/;
const SET_NAME = /^[a-z0-9-]{1,40}$/;
const DATABASE_NAME = /^[A-Z0-9_]{1,40}$/;

function usage(problem: string): never {
  throw new Error(`${problem}\nUsage: npm run embed -- <company id> <policy set> [--database DEDICATED_1]`);
}

async function main(): Promise<void> {
  const [orgId, setName, ...rest] = process.argv.slice(2);
  if (!orgId || !ORG_ID.test(orgId)) usage("Pass a company id.");
  if (!setName || !SET_NAME.test(setName)) usage("Pass a policy set (a folder in policies/, e.g. harbor).");

  let databaseVariable = "DATABASE_URL";
  if (rest.length > 0) {
    if (rest[0] !== "--database" || !rest[1] || !DATABASE_NAME.test(rest[1]) || rest.length > 2) {
      usage("Unexpected arguments.");
    }
    databaseVariable = `DATABASE_URL_${rest[1]}`;
  }
  const url = process.env[databaseVariable];
  if (!url) throw new Error(`${databaseVariable} is not set in the env file.`);

  // Read and split every document first, so a badly written file stops the
  // run before anything is embedded or written.
  const folder = new URL(`../policies/${setName}/`, import.meta.url);
  const files = (await readdir(folder)).filter((name) => name.endsWith(".md")).sort();
  if (files.length === 0) throw new Error(`No .md files in policies/${setName}/.`);
  const documents = await Promise.all(
    files.map(async (file) => {
      const documentId = file.replace(/\.md$/, "");
      try {
        return { documentId, document: splitPolicy(await readFile(new URL(file, folder), "utf8")) };
      } catch (error) {
        throw new Error(`policies/${setName}/${file}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }),
  );

  const { embedder, via, close } = await scriptEmbedder();
  let vectors: number[][];
  try {
    const allPassages = documents.flatMap(({ document }) => document.passages.map((passage) => embeddingText(document.title, passage)));
    vectors = await embedder.embed(allPassages);
  } catch (error) {
    await close();
    throw error;
  }

  const sql = postgres(url, { max: 1, onnotice: () => {} });
  try {
    console.log(`Loading policies/${setName} into company ${orgId} on ${new URL(url).pathname.slice(1)} with ${embedder.model} (${via})`);
    await sql.begin(async (tx) => {
      let offset = 0;
      for (const { documentId, document } of documents) {
        const slice = vectors.slice(offset, offset + document.passages.length);
        offset += document.passages.length;
        const { passages, replaced } = await replaceDocument(tx, orgId, documentId, document, slice, embedder.model);
        console.log(`  ${documentId} ("${document.title}"): ${passages} passages${replaced ? ", replacing the old version" : ""}`);
      }
      const products = await embedProducts(tx, orgId, embedder);
      console.log(`  products: ${products} descriptions embedded`);
    });
    console.log("Done.");
  } finally {
    await sql.end();
    await close();
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
