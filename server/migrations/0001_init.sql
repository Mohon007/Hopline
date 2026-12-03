-- Hopline schema v1
-- Every customer-owned row carries tenant_id; the application filters on it in every query.

CREATE TABLE dbo.tenants (
  id          UNIQUEIDENTIFIER NOT NULL CONSTRAINT pk_tenants PRIMARY KEY,
  name        NVARCHAR(200)    NOT NULL,
  created_at  DATETIME2(3)     NOT NULL CONSTRAINT df_tenants_created DEFAULT SYSUTCDATETIME()
);

CREATE TABLE dbo.users (
  id             UNIQUEIDENTIFIER NOT NULL CONSTRAINT pk_users PRIMARY KEY,
  tenant_id      UNIQUEIDENTIFIER NOT NULL CONSTRAINT fk_users_tenant REFERENCES dbo.tenants(id),
  email          NVARCHAR(320)    NOT NULL,
  password_hash  VARCHAR(255)     NOT NULL,
  created_at     DATETIME2(3)     NOT NULL CONSTRAINT df_users_created DEFAULT SYSUTCDATETIME(),
  CONSTRAINT uq_users_email UNIQUE (email)
);

-- Dashboard login sessions. id = SHA-256 of the cookie token (the token itself is never stored).
CREATE TABLE dbo.user_sessions (
  id          CHAR(64)         NOT NULL CONSTRAINT pk_user_sessions PRIMARY KEY,
  user_id     UNIQUEIDENTIFIER NOT NULL CONSTRAINT fk_user_sessions_user REFERENCES dbo.users(id) ON DELETE CASCADE,
  created_at  DATETIME2(3)     NOT NULL CONSTRAINT df_user_sessions_created DEFAULT SYSUTCDATETIME(),
  expires_at  DATETIME2(3)     NOT NULL
);
CREATE INDEX ix_user_sessions_user ON dbo.user_sessions(user_id);

-- One row per linked WhatsApp number ("session").
-- desired_state is what the customer asked for; status is what the worker observes.
CREATE TABLE dbo.wa_sessions (
  id              UNIQUEIDENTIFIER NOT NULL CONSTRAINT pk_wa_sessions PRIMARY KEY,
  tenant_id       UNIQUEIDENTIFIER NOT NULL CONSTRAINT fk_wa_sessions_tenant REFERENCES dbo.tenants(id),
  name            NVARCHAR(100)    NOT NULL,
  status          VARCHAR(20)      NOT NULL CONSTRAINT df_wa_sessions_status DEFAULT 'new',
  desired_state   VARCHAR(10)      NOT NULL CONSTRAINT df_wa_sessions_desired DEFAULT 'stopped',
  pending_action  VARCHAR(20)      NULL,
  phone_number    VARCHAR(20)      NULL,
  wa_jid          VARCHAR(100)     NULL,
  display_name    NVARCHAR(200)    NULL,
  qr_code         NVARCHAR(1000)   NULL,
  qr_expires_at   DATETIME2(3)     NULL,
  last_error      NVARCHAR(500)    NULL,
  connected_at    DATETIME2(3)     NULL,
  created_at      DATETIME2(3)     NOT NULL CONSTRAINT df_wa_sessions_created DEFAULT SYSUTCDATETIME(),
  updated_at      DATETIME2(3)     NOT NULL CONSTRAINT df_wa_sessions_updated DEFAULT SYSUTCDATETIME(),
  deleted_at      DATETIME2(3)     NULL,
  CONSTRAINT ck_wa_sessions_desired CHECK (desired_state IN ('running', 'stopped'))
);
CREATE INDEX ix_wa_sessions_tenant ON dbo.wa_sessions(tenant_id) INCLUDE (status, deleted_at);

-- Baileys credentials and Signal keys, AES-256-GCM encrypted (see src/crypto.ts).
CREATE TABLE dbo.wa_auth_store (
  session_id  UNIQUEIDENTIFIER NOT NULL CONSTRAINT fk_wa_auth_session REFERENCES dbo.wa_sessions(id) ON DELETE CASCADE,
  category    VARCHAR(40)      NOT NULL,
  item_id     VARCHAR(400)     NOT NULL,
  value       VARBINARY(MAX)   NOT NULL,
  updated_at  DATETIME2(3)     NOT NULL CONSTRAINT df_wa_auth_updated DEFAULT SYSUTCDATETIME(),
  CONSTRAINT pk_wa_auth_store PRIMARY KEY (session_id, category, item_id)
);

CREATE TABLE dbo.api_keys (
  id            UNIQUEIDENTIFIER NOT NULL CONSTRAINT pk_api_keys PRIMARY KEY,
  tenant_id     UNIQUEIDENTIFIER NOT NULL CONSTRAINT fk_api_keys_tenant REFERENCES dbo.tenants(id),
  name          NVARCHAR(100)    NOT NULL,
  key_prefix    VARCHAR(32)      NOT NULL,
  key_hash      CHAR(64)         NOT NULL,
  created_at    DATETIME2(3)     NOT NULL CONSTRAINT df_api_keys_created DEFAULT SYSUTCDATETIME(),
  last_used_at  DATETIME2(3)     NULL,
  revoked_at    DATETIME2(3)     NULL,
  CONSTRAINT uq_api_keys_hash UNIQUE (key_hash)
);
CREATE INDEX ix_api_keys_tenant ON dbo.api_keys(tenant_id);

-- Outbound (direction = 'out') and inbound (direction = 'in') messages.
CREATE TABLE dbo.messages (
  id               UNIQUEIDENTIFIER NOT NULL CONSTRAINT pk_messages PRIMARY KEY,
  tenant_id        UNIQUEIDENTIFIER NOT NULL,
  session_id       UNIQUEIDENTIFIER NOT NULL CONSTRAINT fk_messages_session REFERENCES dbo.wa_sessions(id),
  direction        VARCHAR(3)       NOT NULL,
  peer             VARCHAR(100)     NOT NULL,
  body             NVARCHAR(MAX)    NULL,
  message_type     VARCHAR(40)      NOT NULL CONSTRAINT df_messages_type DEFAULT 'text',
  status           VARCHAR(12)      NOT NULL,
  wa_message_id    VARCHAR(100)     NULL,
  error            NVARCHAR(500)    NULL,
  idempotency_key  NVARCHAR(255)    NULL,
  request_hash     CHAR(64)         NULL,
  api_key_id       UNIQUEIDENTIFIER NULL,
  attempts         INT              NOT NULL CONSTRAINT df_messages_attempts DEFAULT 0,
  enqueued_at      DATETIME2(3)     NULL,
  sending_at       DATETIME2(3)     NULL,
  sent_at          DATETIME2(3)     NULL,
  delivered_at     DATETIME2(3)     NULL,
  read_at          DATETIME2(3)     NULL,
  failed_at        DATETIME2(3)     NULL,
  created_at       DATETIME2(3)     NOT NULL CONSTRAINT df_messages_created DEFAULT SYSUTCDATETIME(),
  updated_at       DATETIME2(3)     NOT NULL CONSTRAINT df_messages_updated DEFAULT SYSUTCDATETIME(),
  CONSTRAINT ck_messages_direction CHECK (direction IN ('out', 'in')),
  CONSTRAINT ck_messages_status CHECK (status IN ('queued', 'sending', 'sent', 'delivered', 'read', 'failed', 'unknown', 'received'))
);
CREATE UNIQUE INDEX ux_messages_idempotency ON dbo.messages(tenant_id, idempotency_key) WHERE idempotency_key IS NOT NULL;
CREATE UNIQUE INDEX ux_messages_wa_id ON dbo.messages(session_id, direction, wa_message_id) WHERE wa_message_id IS NOT NULL;
CREATE INDEX ix_messages_tenant_created ON dbo.messages(tenant_id, created_at DESC);
CREATE INDEX ix_messages_status ON dbo.messages(status, enqueued_at) WHERE status IN ('queued', 'sending');

CREATE TABLE dbo.webhooks (
  id          UNIQUEIDENTIFIER NOT NULL CONSTRAINT pk_webhooks PRIMARY KEY,
  tenant_id   UNIQUEIDENTIFIER NOT NULL CONSTRAINT fk_webhooks_tenant REFERENCES dbo.tenants(id),
  url         NVARCHAR(2000)   NOT NULL,
  secret_enc  VARBINARY(512)   NOT NULL,
  events      VARCHAR(200)     NOT NULL,
  enabled     BIT              NOT NULL CONSTRAINT df_webhooks_enabled DEFAULT 1,
  created_at  DATETIME2(3)     NOT NULL CONSTRAINT df_webhooks_created DEFAULT SYSUTCDATETIME(),
  updated_at  DATETIME2(3)     NOT NULL CONSTRAINT df_webhooks_updated DEFAULT SYSUTCDATETIME()
);
CREATE INDEX ix_webhooks_tenant ON dbo.webhooks(tenant_id);

-- One row per (event, endpoint). id is the event id sent in the Hopline-Event-Id header.
CREATE TABLE dbo.webhook_deliveries (
  id                UNIQUEIDENTIFIER NOT NULL CONSTRAINT pk_webhook_deliveries PRIMARY KEY,
  webhook_id        UNIQUEIDENTIFIER NOT NULL CONSTRAINT fk_wd_webhook REFERENCES dbo.webhooks(id) ON DELETE CASCADE,
  tenant_id         UNIQUEIDENTIFIER NOT NULL,
  event_type        VARCHAR(50)      NOT NULL,
  payload           NVARCHAR(MAX)    NOT NULL,
  status            VARCHAR(12)      NOT NULL CONSTRAINT df_wd_status DEFAULT 'pending',
  attempts          INT              NOT NULL CONSTRAINT df_wd_attempts DEFAULT 0,
  next_attempt_at   DATETIME2(3)     NOT NULL CONSTRAINT df_wd_next DEFAULT SYSUTCDATETIME(),
  last_status_code  INT              NULL,
  last_error        NVARCHAR(500)    NULL,
  enqueued_at       DATETIME2(3)     NULL,
  delivered_at      DATETIME2(3)     NULL,
  created_at        DATETIME2(3)     NOT NULL CONSTRAINT df_wd_created DEFAULT SYSUTCDATETIME(),
  updated_at        DATETIME2(3)     NOT NULL CONSTRAINT df_wd_updated DEFAULT SYSUTCDATETIME(),
  CONSTRAINT ck_wd_status CHECK (status IN ('pending', 'succeeded', 'failed'))
);
CREATE INDEX ix_wd_pending ON dbo.webhook_deliveries(next_attempt_at) WHERE status = 'pending';
CREATE INDEX ix_wd_webhook ON dbo.webhook_deliveries(webhook_id, created_at DESC);

-- Single-row lease: only the worker holding it may open WhatsApp connections.
CREATE TABLE dbo.worker_lease (
  id          INT          NOT NULL CONSTRAINT pk_worker_lease PRIMARY KEY CONSTRAINT ck_worker_lease_id CHECK (id = 1),
  owner       VARCHAR(100) NULL,
  expires_at  DATETIME2(3) NULL
);
INSERT INTO dbo.worker_lease (id, owner, expires_at) VALUES (1, NULL, NULL);
