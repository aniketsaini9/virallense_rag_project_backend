-- Receipts schema.
--
-- Privacy rule: every table that holds user content has a user_id, and every query
-- in the code base filters on it. chunks.user_id is deliberately denormalised so that
-- the retrieval query can be scoped without trusting a join.

CREATE TABLE users (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email         text NOT NULL,
  password_hash text NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX users_email_key ON users (lower(email));

-- Small key/value store. Holds the generated session-signing secret when JWT_SECRET is not set.
CREATE TABLE app_settings (
  key   text PRIMARY KEY,
  value text NOT NULL
);

CREATE TABLE documents (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id         uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  filename        text NOT NULL,
  -- Normalised name. Files with the same family_key are versions of one document.
  family_key      text NOT NULL,
  version         integer NOT NULL DEFAULT 1,
  mime_type       text NOT NULL,
  size_bytes      bigint NOT NULL,
  sha256          text NOT NULL,
  stored_path     text NOT NULL,
  -- queued -> processing -> ready. 'superseded' = an older version: its chunks are
  -- deleted, so it can never be retrieved. 'failed' = ingestion error (see `error`).
  status          text NOT NULL CHECK (status IN ('queued','processing','ready','failed','superseded')),
  stage           text,
  progress        integer NOT NULL DEFAULT 0,
  error           text,
  total_pages     integer,
  total_chunks    integer NOT NULL DEFAULT 0,
  table_count     integer NOT NULL DEFAULT 0,
  empty_pages     integer[] NOT NULL DEFAULT '{}',
  embedding_model text,
  -- Instruction-like passages found while scanning for prompt injection.
  safety_findings jsonb NOT NULL DEFAULT '[]'::jsonb,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  ready_at        timestamptz,
  superseded_at   timestamptz
);
CREATE INDEX documents_user_created_idx ON documents (user_id, created_at DESC);
CREATE UNIQUE INDEX documents_family_version_key ON documents (user_id, family_key, version);
-- At most one live version per family. This is the database-level guarantee behind
-- "answers never come from the old version".
CREATE UNIQUE INDEX documents_one_ready_per_family ON documents (user_id, family_key) WHERE status = 'ready';
CREATE INDEX documents_user_sha_idx ON documents (user_id, sha256);

CREATE TABLE chunks (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  document_id uuid NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  user_id     uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  chunk_index integer NOT NULL,
  page_start  integer NOT NULL,
  page_end    integer NOT NULL,
  kind        text NOT NULL DEFAULT 'text' CHECK (kind IN ('text','table')),
  content     text NOT NULL,
  -- [{start, end, page}]: which page each stretch of `content` came from, so a citation can name the
  -- exact page of the quoted words even when a chunk straddles two pages.
  page_spans  jsonb NOT NULL DEFAULT '[]'::jsonb,
  -- Float32 vector stored as raw bytes (384 floats = 1.5 KB). See services/vector.ts.
  embedding   bytea NOT NULL,
  flagged     boolean NOT NULL DEFAULT false,
  -- Keyword index. Hyphens, underscores and slashes between letters/digits become spaces first:
  -- otherwise Postgres reads "AC-1038" as the tokens 'ac' and '-1038' (a negative number) and a
  -- search for the part number 1038 would never match. The query side tokenises the same way.
  tsv         tsvector GENERATED ALWAYS AS (
    to_tsvector('english', regexp_replace(content, '(?<=[[:alnum:]])[-_/](?=[[:alnum:]])', ' ', 'g'))
  ) STORED
);
CREATE INDEX chunks_document_idx ON chunks (document_id, chunk_index);
CREATE INDEX chunks_user_idx ON chunks (user_id);
CREATE INDEX chunks_tsv_idx ON chunks USING GIN (tsv);

CREATE TABLE conversations (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id    uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  title      text NOT NULL DEFAULT 'New conversation',
  -- NULL = search all of the user's documents. Otherwise only these document ids.
  scope      uuid[],
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX conversations_user_idx ON conversations (user_id, updated_at DESC);

-- One row per question/answer exchange.
CREATE TABLE chat_turns (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  conversation_id uuid NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  user_id         uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  question        text NOT NULL,
  answer          text NOT NULL,
  outcome         text NOT NULL CHECK (outcome IN ('answered','refused','unverified')),
  provider        text NOT NULL,
  citations       jsonb NOT NULL DEFAULT '[]'::jsonb,
  warnings        jsonb NOT NULL DEFAULT '[]'::jsonb,
  trace           jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX chat_turns_conversation_idx ON chat_turns (conversation_id, created_at);

-- Which documents a turn read from. Deleting a document deletes these turns too, because an
-- answer (and its stored quotes) is derived from the document: "deleted" has to mean gone.
CREATE TABLE turn_documents (
  turn_id     uuid NOT NULL REFERENCES chat_turns(id) ON DELETE CASCADE,
  document_id uuid NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  PRIMARY KEY (turn_id, document_id)
);
CREATE INDEX turn_documents_document_idx ON turn_documents (document_id);
