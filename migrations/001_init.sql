CREATE TABLE mailbox_connection (
    id                    UUID PRIMARY KEY,
    auth0_user_id         TEXT NOT NULL,
    email                 TEXT NOT NULL,
    connected_account_id  TEXT,
    status                TEXT NOT NULL
        CHECK (status IN ('active', 'needs_reconnect', 'disconnected')),
    refresh_token_cipher  BYTEA,
    watermark             TIMESTAMPTZ,
    created_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (auth0_user_id, email)
);

CREATE TABLE mailbox_message (
    connection_id     UUID NOT NULL REFERENCES mailbox_connection(id) ON DELETE CASCADE,
    gmail_message_id  TEXT NOT NULL,
    gmail_thread_id   TEXT NOT NULL,
    discovered_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (connection_id, gmail_message_id)
);

CREATE TABLE scan_run (
    id              UUID PRIMARY KEY,
    connection_id   UUID NOT NULL REFERENCES mailbox_connection(id) ON DELETE CASCADE,
    trigger         TEXT NOT NULL
        CHECK (trigger IN ('backfill', 'poll', 'sweep', 'manual')),
    status          TEXT NOT NULL
        CHECK (status IN ('running', 'succeeded', 'failed')),
    window_start    TIMESTAMPTZ NOT NULL,
    started_at      TIMESTAMPTZ NOT NULL,
    finished_at     TIMESTAMPTZ,
    pages           INT NOT NULL DEFAULT 0,
    listed          INT NOT NULL DEFAULT 0,
    inserted        INT NOT NULL DEFAULT 0,
    error_code      TEXT
);
