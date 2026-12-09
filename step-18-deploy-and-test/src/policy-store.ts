// Writing policy documents and product embeddings to Neon. Shared by
// npm run embed (as the owner, from Node) and add_policy_document (as
// stockroom_app, inside forTenant), so both store passages the same way.
//
// Every function takes a transaction: a document and its passages are
// replaced together or not at all, so a search never sees half a document.
import type postgres from "postgres";
import { toSql, type Embedder } from "./embed.ts";
import type { PolicyDocument } from "./policy-text.ts";

type Tx = postgres.TransactionSql;

// One document's title and how many rules it has, or null if this company
// has no document with that id. add_policy_document reads it to decide
// whether the call replaces something (and so needs the user's yes).
export async function findDocument(
  tx: Tx,
  orgId: string,
  documentId: string,
): Promise<{ title: string; passages: number } | null> {
  const [row] = await tx<{ title: string; passages: number }[]>`
    SELECT d.title, (SELECT count(*)::int FROM public.policy_passages p
                     WHERE p.org_id = d.org_id AND p.document_id = d.document_id) AS passages
    FROM public.policy_documents d
    WHERE d.org_id = ${orgId} AND d.document_id = ${documentId}`;
  return row ?? null;
}

// Thrown when a write that wasn't confirmed as a replacement finds the
// document already there (someone added it in the meantime).
export class DocumentExists extends Error {}

// Replaces one document of one company: the old version and its passages go
// (ON DELETE CASCADE), the new one comes in. Returns how many passages were
// stored, and whether an older version was replaced. With allowReplace
// false, an existing document is left alone and DocumentExists is thrown.
export async function replaceDocument(
  tx: Tx,
  orgId: string,
  documentId: string,
  document: PolicyDocument,
  vectors: readonly number[][],
  model: string,
  allowReplace = true,
): Promise<{ passages: number; replaced: boolean }> {
  if (vectors.length !== document.passages.length) {
    throw new Error(`Got ${vectors.length} embeddings for ${document.passages.length} passages.`);
  }
  if (!allowReplace && (await findDocument(tx, orgId, documentId))) throw new DocumentExists(documentId);
  const removed = await tx`
    DELETE FROM public.policy_documents WHERE org_id = ${orgId} AND document_id = ${documentId} RETURNING document_id`;
  await tx`
    INSERT INTO public.policy_documents (org_id, document_id, title)
    VALUES (${orgId}, ${documentId}, ${document.title})`;
  for (const [index, passage] of document.passages.entries()) {
    await tx`
      INSERT INTO public.policy_passages (org_id, document_id, line, content, embedding, embedding_model)
      VALUES (${orgId}, ${documentId}, ${passage.line}, ${passage.content}, ${toSql(vectors[index]!)}::vector, ${model})`;
  }
  return { passages: document.passages.length, replaced: removed.length > 0 };
}

// Embeds every described product of a company. Returns how many it embedded.
// Only the owner runs this (npm run embed): the Worker's role has no UPDATE
// on products, on purpose.
export async function embedProducts(tx: Tx, orgId: string, embedder: Embedder): Promise<number> {
  const products = await tx<{ product_id: number; text: string }[]>`
    SELECT product_id, name || ': ' || description AS text
    FROM public.products
    WHERE org_id = ${orgId} AND description IS NOT NULL
    ORDER BY product_id`;
  if (products.length === 0) return 0;
  // The name goes in with the description, so "a stapler" finds the Stapler
  // even if its description never repeats the word.
  const vectors = await embedder.embed(products.map((product) => product.text));
  for (const [index, product] of products.entries()) {
    await tx`
      UPDATE public.products
      SET description_embedding = ${toSql(vectors[index]!)}::vector, embedding_model = ${embedder.model}
      WHERE org_id = ${orgId} AND product_id = ${product.product_id}`;
  }
  return products.length;
}
