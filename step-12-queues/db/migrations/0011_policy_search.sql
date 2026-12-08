-- 0011: search by meaning with pgvector (book lessons 19.13 to 19.16).
--
-- Policies are split into passages, one numbered rule per row, each with its
-- document and line so every answer can cite where it came from. Each passage
-- carries its embedding: 1,024 numbers from bge-m3 on Workers AI. The company
-- and the vector sit on the same row, so a search filters and ranks in one
-- place (lesson 19.13 measured a split layout losing results).
--
-- Applied to every tenant database by `pnpm db:migrate:all`: the extension
-- and the tables exist in the shared database and in each dedicated one.

-- pgvector: the vector type and the distance operators (<=> is cosine distance).
-- Enabled per database. Neon ships it on every plan.
CREATE EXTENSION IF NOT EXISTS vector;

-- One row per policy document per company. document_id is a short slug such as
-- 'discounts'; version goes up each time an admin replaces the document.
CREATE TABLE policy_documents (
  org_id      text        NOT NULL,
  document_id text        NOT NULL CHECK (document_id ~ '^[a-z0-9][a-z0-9-]{0,62}$'),
  title       text        NOT NULL CHECK (length(trim(title)) BETWEEN 1 AND 120),
  version     integer     NOT NULL DEFAULT 1 CHECK (version >= 1),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, document_id)
);

-- One row per rule. line is the rule's number in the document, so the
-- citation "Discounts, line 3" points at exactly one row.
CREATE TABLE policy_passages (
  org_id          text         NOT NULL,
  document_id     text         NOT NULL,
  line            integer      NOT NULL CHECK (line >= 1),
  content         text         NOT NULL CHECK (length(trim(content)) BETWEEN 1 AND 2000),
  -- vector(1024) refuses a vector of any other length, so an embedding from a
  -- model with other dimensions can't be stored by mistake.
  embedding       vector(1024) NOT NULL,
  -- Which model made the embedding. A search compares only vectors from the
  -- model it is using: numbers from two models don't share a meaning (lesson 19.16).
  embedding_model text         NOT NULL CHECK (length(embedding_model) BETWEEN 1 AND 100),
  PRIMARY KEY (org_id, document_id, line),
  -- The company is in the foreign key too, so a passage can only belong to its
  -- own company's document. Replacing a document deletes its old passages.
  FOREIGN KEY (org_id, document_id) REFERENCES policy_documents (org_id, document_id) ON DELETE CASCADE
);

COMMENT ON TABLE policy_documents IS
  'A company''s policy documents (discounts, returns, credit terms). One row per document; version goes up on replace.';
COMMENT ON TABLE policy_passages IS
  'One numbered rule per row, with its document, line, text and bge-m3 embedding. Searched by meaning with <=> (cosine distance).';

-- Products get a plain description, and its embedding, so find_products can
-- search them by meaning ("something for washing clothes"). Both may be NULL:
-- a product nobody has described yet is just not found by meaning.
ALTER TABLE products
  ADD COLUMN description                 text CHECK (description IS NULL OR length(trim(description)) BETWEEN 1 AND 500),
  ADD COLUMN description_embedding       vector(1024),
  ADD COLUMN description_embedding_model text,
  -- An embedding never comes without the model that made it.
  ADD CONSTRAINT products_embedding_has_model
    CHECK ((description_embedding IS NULL) = (description_embedding_model IS NULL));

COMMENT ON COLUMN products.description IS
  'One plain sentence about the product, written for search by meaning.';

-- One sentence per sample product, for every company that has the sample
-- catalog (the demo company and every company copied from it). The migration
-- runs as the owner, which row-level security doesn't bind on Neon, so this
-- reaches every company's copy of the catalog. The embeddings are added by
-- `pnpm embed`, which calls the model.
UPDATE products p
SET description = d.description
FROM (VALUES
  ('Basmati Rice 5kg',   'Long-grain aged basmati rice in a 5 kg bag, for biryani, pulao and everyday family meals.'),
  ('Sugar 1kg',          'Refined white sugar in a 1 kg pack, for sweetening tea and for baking and desserts.'),
  ('Wheat Flour 10kg',   'Whole wheat chakki atta in a 10 kg bag, for making roti, chapati and paratha at home.'),
  ('Cooking Oil 1L',     'Refined vegetable cooking oil in a 1 litre bottle, for frying and everyday cooking.'),
  ('Desi Ghee 1kg',      'Pure clarified butter (desi ghee) in a 1 kg tin, for rich curries, halwa and festive cooking.'),
  ('Black Tea 950g',     'Strong black tea leaves in a 950 g pack, for brewing doodh patti and everyday chai.'),
  ('Mineral Water 1.5L', 'Bottled drinking water in a 1.5 litre bottle, for offices, travel and keeping customers hydrated.'),
  ('Mango Juice 1L',     'Mango fruit drink in a 1 litre carton, served chilled as a sweet summer refreshment.'),
  ('Red Lentils 1kg',    'Split red lentils (masoor daal) in a 1 kg pack, quick to cook into daal and soups.'),
  ('Chickpeas 1kg',      'Dried white chickpeas (kabuli chana) in a 1 kg pack, for chana curry and chaat.'),
  ('Laundry Powder 1kg', 'Washing powder detergent in a 1 kg pack, for cleaning clothes by hand or in a machine.'),
  ('Dishwash Bar',       'A dishwashing soap bar for scrubbing grease off plates, pots and pans.'),
  ('Saffron 1g',         'Pure saffron threads in a 1 g pack, a costly spice for colouring and flavouring biryani and kheer.')
) AS d (name, description)
WHERE p.name = d.name;

-- The same guard as every business table (0007, 0009): visible and writable
-- only when org_id is the company set for this transaction.
DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['public.policy_documents', 'public.policy_passages'] LOOP
    EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %s FORCE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %s FOR ALL TO PUBLIC
         USING (org_id = current_setting(''app.tenant_id'', true))
         WITH CHECK (org_id = current_setting(''app.tenant_id'', true))', t);
    EXECUTE format('REVOKE TRUNCATE ON %s FROM PUBLIC, CURRENT_USER', t);
  END LOOP;
END
$$;

-- Migration 0007 stopped new functions from being executable by everyone, and
-- that default covers the functions CREATE EXTENSION just made too: without
-- this, even casting text to vector is refused (42501). So the two Worker
-- roles get EXECUTE on pgvector's own functions, found through the extension's
-- dependency records, and on nothing else. None of them is SECURITY DEFINER
-- (the role check in the tests looks for one).
DO $$
DECLARE
  f regprocedure;
BEGIN
  FOR f IN
    SELECT p.oid::regprocedure
      FROM pg_depend d
      JOIN pg_extension e ON e.oid = d.refobjid AND e.extname = 'vector'
      JOIN pg_proc p ON p.oid = d.objid
     WHERE d.classid = 'pg_proc'::regclass AND d.deptype = 'e'
  LOOP
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO stockroom_app, stockroom_provisioner', f);
  END LOOP;
END
$$;

-- The connector reads the policies for search, and writes them for the
-- admin-only add_policy_document tool (the tool checks the role; row-level
-- security still keeps every write inside the company). products already has
-- SELECT and UPDATE from 0006, which cover the new columns.
GRANT SELECT, INSERT, UPDATE, DELETE ON policy_documents, policy_passages TO stockroom_app;

-- Demo sign-ups (step 7, DEMO_MODE) copy the template company's policies with
-- their embeddings, so a new company can search at once with no model call.
GRANT SELECT, INSERT ON policy_documents, policy_passages TO stockroom_provisioner;
