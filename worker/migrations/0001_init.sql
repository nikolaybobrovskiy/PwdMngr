-- PwdMngr D1 SQLite Schema (Gate 0 + Gate 1 tables)
-- Strict tenant isolation by account_id on every query.

CREATE TABLE IF NOT EXISTS accounts (
    account_id TEXT PRIMARY KEY,
    username TEXT NOT NULL UNIQUE,
    auth_verifier_hash TEXT NOT NULL,
    auth_salt TEXT NOT NULL,
    kdf_salt TEXT NOT NULL,
    kdf_memory_kib INTEGER NOT NULL DEFAULT 65536,
    kdf_iterations INTEGER NOT NULL DEFAULT 3,
    kdf_parallelism INTEGER NOT NULL DEFAULT 1,
    wrapped_vault_key_nonce TEXT NOT NULL,
    wrapped_vault_key_ct TEXT NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 1,
    is_admin INTEGER NOT NULL DEFAULT 0,
    active_generation INTEGER NOT NULL DEFAULT 1,
    head_seq INTEGER NOT NULL DEFAULT 0,
    content_revision INTEGER NOT NULL DEFAULT 0,
    password_version INTEGER NOT NULL DEFAULT 1,
    active_restore_op_id TEXT,
    last_pw_change_op_id TEXT,
    last_backup_gen INTEGER NOT NULL DEFAULT 0,
    last_backup_covered_seq INTEGER NOT NULL DEFAULT 0,
    last_backup_at TEXT,
    last_backup_created_at TEXT,
    last_restore_at TEXT,
    last_restore_source_created_at TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS device_auths (
    device_auth_id TEXT PRIMARY KEY,
    account_id TEXT NOT NULL,
    token_hash TEXT NOT NULL UNIQUE,
    password_version INTEGER NOT NULL,
    device_label TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    last_seen_at TEXT NOT NULL,
    FOREIGN KEY (account_id) REFERENCES accounts(account_id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_device_auths_account
    ON device_auths(account_id);

CREATE TABLE IF NOT EXISTS vault_entries (
    account_id TEXT NOT NULL,
    generation INTEGER NOT NULL,
    entry_id TEXT NOT NULL,
    op_kind TEXT NOT NULL,
    is_deleted INTEGER NOT NULL DEFAULT 0,
    edited_at TEXT NOT NULL,
    effective_at TEXT NOT NULL,
    arrived_at TEXT NOT NULL,
    change_seq INTEGER NOT NULL,
    nonce TEXT,
    ciphertext TEXT,
    PRIMARY KEY (account_id, generation, entry_id)
);

-- Critical index for O(delta) cursor pulls: WHERE account_id = ? AND generation = ? AND change_seq > ?
CREATE INDEX IF NOT EXISTS idx_vault_entries_pull
    ON vault_entries(account_id, generation, change_seq);

CREATE TABLE IF NOT EXISTS sync_ops (
    account_id TEXT NOT NULL,
    op_id TEXT NOT NULL,
    status TEXT NOT NULL,
    change_seq INTEGER,
    recorded_at TEXT NOT NULL,
    PRIMARY KEY (account_id, op_id)
);

CREATE INDEX IF NOT EXISTS idx_sync_ops_recorded
    ON sync_ops(recorded_at);

CREATE TABLE IF NOT EXISTS restore_staged (
    account_id TEXT NOT NULL,
    op_id TEXT NOT NULL,
    entry_id TEXT NOT NULL,
    op_kind TEXT NOT NULL,
    is_deleted INTEGER NOT NULL DEFAULT 0,
    edited_at TEXT NOT NULL,
    nonce TEXT,
    ciphertext TEXT,
    PRIMARY KEY (account_id, op_id, entry_id)
);

CREATE TABLE IF NOT EXISTS operation_outcomes (
    account_id TEXT NOT NULL,
    op_id TEXT NOT NULL,
    op_kind TEXT NOT NULL,
    outcome TEXT NOT NULL,
    new_generation INTEGER,
    new_password_version INTEGER,
    recorded_at TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    PRIMARY KEY (account_id, op_id)
);

CREATE INDEX IF NOT EXISTS idx_operation_outcomes_expires
    ON operation_outcomes(expires_at);

-- A20 durable account deletion markers (never hold user data; signal long-offline devices to wipe)
CREATE TABLE IF NOT EXISTS account_deletion_markers (
    account_id TEXT PRIMARY KEY,
    deleted_at TEXT NOT NULL
);

-- A21 durable single-device revocation markers
CREATE TABLE IF NOT EXISTS device_revocation_markers (
    device_auth_id TEXT PRIMARY KEY,
    account_id TEXT NOT NULL,
    revoked_at TEXT NOT NULL
);

-- A33-A37 single-use invitations
CREATE TABLE IF NOT EXISTS invitations (
    invite_id TEXT PRIMARY KEY,
    token_hash TEXT NOT NULL UNIQUE,
    role TEXT NOT NULL,
    created_by_account_id TEXT,
    created_at TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    redeemed_at TEXT,
    cancelled_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_invitations_creator
    ON invitations(created_by_account_id, redeemed_at, cancelled_at);
