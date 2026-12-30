-- Frozen SQLite test state from the pre-cutover runtime.
BEGIN TRANSACTION;
CREATE TABLE meta (
                    k TEXT PRIMARY KEY,
                    v TEXT NOT NULL
                );
INSERT INTO "meta" VALUES('seeded','1');
CREATE TABLE read_messages (
                    alias_id INTEGER NOT NULL,
                    message_id INTEGER NOT NULL,
                    read_at INTEGER NOT NULL,
                    PRIMARY KEY (alias_id, message_id)
                );
INSERT INTO "read_messages" VALUES(1,7,1798619543);
CREATE TABLE short_links (
                    code TEXT PRIMARY KEY,
                    alias_id INTEGER NOT NULL,
                    api_key_hash_hex TEXT NOT NULL,
                    created_at INTEGER NOT NULL
                );
INSERT INTO "short_links" VALUES('6Xwro5SIHw',1,'73796e746865746963',1798619543);
INSERT INTO "short_links" VALUES('TE22jUhqX4',239,'f7526e19f0a824ad8eb779886061be7944d3f230814baeeec1104af901570e08',1798619543);
CREATE TABLE staged_maddy_relays (
                    address TEXT PRIMARY KEY,
                    account_id INTEGER NOT NULL,
                    imap_host TEXT NOT NULL,
                    imap_port INTEGER NOT NULL,
                    password_ciphertext TEXT NOT NULL,
                    created_at INTEGER NOT NULL,
                    version TEXT NOT NULL DEFAULT '',
                    state TEXT NOT NULL DEFAULT 'ready'
                );
INSERT INTO "staged_maddy_relays" VALUES('test@example.test',11,'imap.test',993,'v1.fixture',1798619543,'57001caacdde4c689de9ba342ee89227','ready');
CREATE TABLE vault_aliases (
                    alias_id INTEGER PRIMARY KEY,
                    address TEXT NOT NULL,
                    account_id INTEGER NOT NULL,
                    note TEXT NOT NULL DEFAULT '',
                    created_at INTEGER NOT NULL
                );
INSERT INTO "vault_aliases" VALUES(2,'personal',11,'私用',1798619543);
CREATE UNIQUE INDEX idx_short_links_alias_key
                    ON short_links(alias_id, api_key_hash_hex)
            ;
CREATE INDEX idx_vault_aliases_account_id
                    ON vault_aliases (account_id)
            ;
CREATE UNIQUE INDEX staged_maddy_relays_address_uq
                    ON staged_maddy_relays(lower(address))
            ;
CREATE INDEX idx_staged_maddy_relays_account_id
                    ON staged_maddy_relays(account_id)
            ;
COMMIT;
