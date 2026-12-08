-- 0010: SEARCH BY MEANING with pgvector (book lessons 19.13 to 19.16).
--
-- A company's sales policies are split into passages, one numbered rule per
-- row, and each passage is stored with an EMBEDDING: 1,024 numbers that
-- bge-m3 (on Workers AI) makes from its text, so that texts with similar
-- meaning get similar numbers. A search embeds the question with the same
-- model and returns the passages whose numbers point the closest way
-- (cosine distance, `<=>`).
--
-- The rules every other business table follows apply here too:
-- - the company (org_id) is part of every key, so no row or reference can
--   cross companies;
-- - row-level security is ENABLEd and FORCEd, with the same policy as 0008;
-- - the Worker's role, stockroom_app, gets only the rights its tools need.
--
-- One design rule specific to vectors: the company and the embedding are on
-- the SAME row. If the embeddings lived in their own table and were joined to
-- the company afterwards, an approximate vector index would pick its nearest
-- candidates from every company first and filter afterwards, and quietly
-- return fewer passages than asked for (book lesson 19.13).

-- pgvector: the `vector` type, the distance operators and the indexes.
-- Installed per database, so `npm run db:migrate:all` puts it in every tenant
-- database. Neon offers it on every plan; the owner role may create it.
CREATE EXTENSION IF NOT EXISTS vector;

-- ---------------------------------------------------------------------------
-- Documents: one row per policy document of a company.

CREATE TABLE public.policy_documents (
  org_id      text        NOT NULL,
  -- A short, stable slug such as 'discounts', so a document can be replaced
  -- by a new version and its citations keep the same name.
  document_id text        NOT NULL CHECK (document_id ~ '^[a-z0-9][a-z0-9-]{0,62}$'),
  title       text        NOT NULL CHECK (length(trim(title)) BETWEEN 1 AND 200),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, document_id)
);

-- ---------------------------------------------------------------------------
-- Passages: one row per rule, with the line it starts on, so every answer can
-- cite "discounts, line 3".

CREATE TABLE public.policy_passages (
  org_id          text         NOT NULL,
  document_id     text         NOT NULL,
  line            integer      NOT NULL CHECK (line >= 1),
  content         text         NOT NULL CHECK (length(trim(content)) BETWEEN 1 AND 2000),
  -- vector(1024) must match the model: bge-m3 makes exactly 1,024 numbers.
  -- A vector of any other length is refused by the column type itself.
  embedding       vector(1024) NOT NULL,
  -- Which model made the embedding. Numbers from two models can't be
  -- compared, so a search reads only rows from the model it is using, and a
  -- model change shows up as "nothing embedded with this model yet" instead
  -- of silently wrong results.
  embedding_model text         NOT NULL,
  PRIMARY KEY (org_id, document_id, line),
  -- org_id is part of the foreign key: a passage can't belong to another
  -- company's document. Deleting a document deletes its passages with it.
  FOREIGN KEY (org_id, document_id) REFERENCES public.policy_documents (org_id, document_id) ON DELETE CASCADE
);

-- No vector index yet. While each company has a dozen passages, the search is
-- an exact scan of one company's rows, found through the primary key (which
-- starts with org_id). Prompt 8 checks this with EXPLAIN and adds an HNSW
-- index, and explains when it starts to matter.

-- ---------------------------------------------------------------------------
-- Products: a description to search by meaning ("something to light my desk"),
-- and its embedding. Nullable: a product can exist before it has been
-- described or embedded, and find_products only searches embedded ones.

ALTER TABLE public.products
  ADD COLUMN description           text CHECK (description IS NULL OR length(trim(description)) BETWEEN 1 AND 1000),
  ADD COLUMN description_embedding vector(1024),
  ADD COLUMN embedding_model       text,
  -- An embedding without the name of its model would be unusable.
  ADD CONSTRAINT products_embedding_has_model
    CHECK ((description_embedding IS NULL) = (embedding_model IS NULL));

-- Descriptions for the demo catalog. Matched by name, so every company whose
-- products were copied from the demo company (npm run db:seed) gets them too.
-- The embeddings are added later by `npm run embed`.
UPDATE public.products AS p
SET description = d.description
FROM (VALUES
  ('Desk lamp',           'An adjustable LED desk lamp with a warm and a cool light setting, for reading and working late at a desk.'),
  ('Desk organizer',      'A tray with compartments that keeps pens, sticky notes, clips and small office supplies tidy on a desk.'),
  ('Ergonomic chair',     'An office chair with lumbar support, adjustable height and armrests, for sitting comfortably through a long working day.'),
  ('Gel pen (10-pack)',   'Ten smooth-writing black gel pens that dry quickly, for everyday writing and signing forms.'),
  ('LED bulb (2-pack)',   'Two energy-saving LED light bulbs with a standard screw fitting, to replace old bulbs in lamps and ceiling lights.'),
  ('Laptop sleeve 15in',  'A padded, water-resistant sleeve that protects a 15-inch laptop from scratches and knocks when carried in a bag.'),
  ('Laptop stand',        'An aluminium stand that raises a laptop screen to eye level, to reduce neck strain and help the laptop stay cool.'),
  ('Mechanical keyboard', 'A full-size keyboard with tactile mechanical keys and backlighting, for fast and comfortable typing.'),
  ('Monitor arm',         'A desk-clamped arm that holds a computer monitor and lets you adjust its height, tilt and angle, freeing desk space.'),
  ('Notebook A5',         'An A5 paper notebook with lined pages and a stitched spine, for meeting notes, lists and sketches.'),
  ('Stapler',             'A metal desktop stapler that binds up to 25 sheets of paper, for keeping documents and reports together.'),
  ('USB-C cable 1m',      'A one-metre USB-C cable for charging phones and laptops and transferring data between devices.'),
  ('Webcam HD',           'A high-definition webcam with a built-in microphone, for clear video calls and online meetings.'),
  ('Wireless mouse',      'A cordless computer mouse that connects over Bluetooth or a small USB receiver, with a long battery life.')
) AS d (name, description)
WHERE p.name = d.name AND p.description IS NULL;

-- ---------------------------------------------------------------------------
-- Row-level security: exactly like 0008. ENABLE turns it on, FORCE applies it
-- even to a table's owner, and the policy keeps the Worker's role to the
-- company set for the transaction (forTenant in src/tenant-db.ts). With no
-- company set, nothing is visible and nothing can be written: it fails closed.

ALTER TABLE public.policy_documents ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.policy_documents FORCE  ROW LEVEL SECURITY;
ALTER TABLE public.policy_passages  ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.policy_passages  FORCE  ROW LEVEL SECURITY;

CREATE POLICY tenant_isolation ON public.policy_documents
  FOR ALL TO stockroom_app
  USING      (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

CREATE POLICY tenant_isolation ON public.policy_passages
  FOR ALL TO stockroom_app
  USING      (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- (products already has its tenant_isolation policy from 0008.)

-- ---------------------------------------------------------------------------
-- What the Worker's role may do. SELECT for search_sales_policy and
-- find_products; INSERT and DELETE for add_policy_document, the one tool that
-- writes these tables (and which checks for a company admin in its code).
-- No UPDATE anywhere: a new version of a document deletes the old passages
-- and inserts new ones. Product embeddings are loaded by the owner with
-- `npm run embed`, never by the Worker, so products gets no new rights.

GRANT SELECT, INSERT, DELETE ON public.policy_documents, public.policy_passages TO stockroom_app;

-- ---------------------------------------------------------------------------
-- Plain-English comments, as in 0006, for anyone reading the schema.

COMMENT ON TABLE public.policy_documents IS
  'A company''s sales policy documents (discounts, returns, credit terms). Each is split into passages for search by meaning.';
COMMENT ON COLUMN public.policy_documents.org_id IS 'The company that owns this row. Part of every key.';
COMMENT ON COLUMN public.policy_documents.document_id IS 'Short, stable name of the document, e.g. discounts. Used in citations.';
COMMENT ON COLUMN public.policy_documents.title IS 'Human-readable title of the document, e.g. Discount policy.';
COMMENT ON COLUMN public.policy_documents.updated_at IS 'When this version of the document was loaded.';

COMMENT ON TABLE public.policy_passages IS
  'One rule of a policy document per row, with the line it starts on and its embedding, for search by meaning with citations.';
COMMENT ON COLUMN public.policy_passages.org_id IS 'The company that owns this row. Part of every key.';
COMMENT ON COLUMN public.policy_passages.document_id IS 'The document this passage comes from.';
COMMENT ON COLUMN public.policy_passages.line IS 'The line of the document this passage starts on, cited with every answer.';
COMMENT ON COLUMN public.policy_passages.content IS 'The text of the rule, exactly as written in the document.';
COMMENT ON COLUMN public.policy_passages.embedding IS '1,024 numbers bge-m3 made from the content. Compared with a question''s embedding by cosine distance.';
COMMENT ON COLUMN public.policy_passages.embedding_model IS 'The model that made the embedding. Searches only compare embeddings from the same model.';

COMMENT ON COLUMN public.products.description IS 'What the product is and what it is for, in plain words. Searched by meaning.';
COMMENT ON COLUMN public.products.description_embedding IS '1,024 numbers bge-m3 made from the description, or empty until it is embedded.';
COMMENT ON COLUMN public.products.embedding_model IS 'The model that made description_embedding, or empty until it is embedded.';
