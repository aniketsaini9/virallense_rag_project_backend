-- Role-based access control.
--   member : the default. Manages their own documents and chats.
--   admin  : manages ACCOUNTS (roles, disabling, deleting) and sees usage counts and an audit log.
--            An admin can NOT read anyone's documents, chunks or chats: no such permission exists
--            (see src/services/rbac.ts), and no such query exists.
ALTER TABLE users
  ADD COLUMN role          text NOT NULL DEFAULT 'member' CHECK (role IN ('member', 'admin')),
  ADD COLUMN disabled_at   timestamptz,
  ADD COLUMN last_login_at timestamptz;

-- Who did what to whose account. Holds ids and short codes only: never document names, text or
-- e-mail addresses, so deleting an account leaves nothing personal behind in here.
CREATE TABLE audit_log (
  id         bigserial PRIMARY KEY,
  actor_id   uuid,                       -- null = the system. No foreign key, same reason as target_id
  action     text NOT NULL,
  target_id  uuid,                       -- no foreign key: the row outlives a deleted account (as an opaque id)
  detail     jsonb NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX audit_log_created_idx ON audit_log (created_at DESC);
