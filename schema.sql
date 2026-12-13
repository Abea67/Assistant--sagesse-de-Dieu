CREATE TABLE IF NOT EXISTS contacts (
  wa_id TEXT PRIMARY KEY,
  name TEXT,
  jid TEXT,
  is_director BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS conversations (
  wa_id TEXT PRIMARY KEY REFERENCES contacts(wa_id) ON DELETE CASCADE,
  status TEXT NOT NULL DEFAULT 'open', -- open | ai_paused_for_director | closed
  last_user_message_at TIMESTAMPTZ,
  last_incoming_at TIMESTAMPTZ,
  last_ai_reply_at TIMESTAMPTZ,
  last_director_message_at TIMESTAMPTZ,
  pending_due_at TIMESTAMPTZ,
  pending_reason TEXT,
  last_seen_message_id TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS messages (
  id BIGSERIAL PRIMARY KEY,
  wa_id TEXT NOT NULL REFERENCES contacts(wa_id) ON DELETE CASCADE,
  direction TEXT NOT NULL, -- in | out
  role TEXT NOT NULL,      -- user | assistant | director | system
  content TEXT NOT NULL,
  wa_message_id TEXT,
  message_type TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_messages_wa_created ON messages(wa_id, created_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS idx_messages_wa_message_id ON messages(wa_message_id) WHERE wa_message_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS handoffs (
  id BIGSERIAL PRIMARY KEY,
  wa_id TEXT NOT NULL REFERENCES contacts(wa_id) ON DELETE CASCADE,
  reason TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open', -- open | resumed | closed
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  resolved_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_handoffs_wa_status ON handoffs(wa_id, status);

CREATE TABLE IF NOT EXISTS webhook_events (
  id BIGSERIAL PRIMARY KEY,
  event_key TEXT UNIQUE,
  source TEXT NOT NULL,
  payload JSONB,
  processed_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS pending_replies (
  wa_id TEXT PRIMARY KEY REFERENCES contacts(wa_id) ON DELETE CASCADE,
  due_at TIMESTAMPTZ NOT NULL,
  reason TEXT NOT NULL, -- single_message | burst | missed_call
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_pending_due ON pending_replies(due_at);

-- Stockage session WhatsApp (Baileys) pour éviter de rescanner le QR à chaque redémarrage
CREATE TABLE IF NOT EXISTS wa_auth (
  key TEXT PRIMARY KEY,
  value JSONB NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
