package main

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"time"

	"github.com/emersion/go-imap/v2"
	"github.com/jackc/pgx/v5"

	"icloud-api/internal/domain"
	"icloud-api/internal/relay"
	"icloud-api/internal/secure"
	"icloud-api/internal/store"
)

// docker exec does not inherit variables exported by PID 1. Read the same
// mounted bootstrap file as icloud-api-entrypoint.sh, without migrations.
func databaseURL() (string, error) {
	if dsn := strings.TrimSpace(os.Getenv("ICLOUD_API_DATABASE_URL")); dsn != "" {
		return dsn, store.ValidatePostgresURL(dsn)
	}
	dir := os.Getenv("ICLOUD_API_DATABASE_CONFIG_DIR")
	if dir == "" {
		dir = "/run/icloud-api-database"
	}
	data, err := os.ReadFile(filepath.Join(dir, "credentials"))
	if err != nil {
		return "", errors.New("cannot read database credentials")
	}
	parts := strings.Split(string(data), "\n")
	name := regexp.MustCompile("^[a-z][a-z0-9_]+$")
	if len(parts) != 5 || parts[4] != "" || !name.MatchString(parts[0]) || !name.MatchString(parts[1]) ||
		!regexp.MustCompile("^[a-f0-9]{64}$").MatchString(parts[2]) ||
		!regexp.MustCompile("^[a-f0-9]{32}$").MatchString(parts[3]) {
		return "", errors.New("invalid database credentials")
	}
	return "postgres://" + parts[0] + ":" + parts[2] + "@/" + parts[1] + "?host=/var/run/postgresql&sslmode=disable", nil
}

func connect(ctx context.Context) (*pgx.Conn, error) {
	dsn, err := databaseURL()
	if err != nil {
		return nil, err
	}
	config, err := pgx.ParseConfig(dsn)
	if err != nil {
		return nil, errors.New("invalid database URL")
	}
	config.ConnectTimeout = 10 * time.Second
	config.RuntimeParams["default_transaction_read_only"] = "on"
	config.RuntimeParams["statement_timeout"] = "15000"
	conn, err := pgx.ConnectConfig(ctx, config)
	if err != nil {
		return nil, errors.New("database unavailable")
	}
	return conn, nil
}

type account struct {
	id                    int64
	user, host, encrypted string
}

const healthy = `a.enabled AND a.last_sync_status='ok' AND a.last_synced_at IS NOT NULL`

func discover(ctx context.Context, conn *pgx.Conn, cfg relay.Config, users []string) (source, error) {
	path := os.Getenv("ICLOUD_API_MASTER_KEY_FILE")
	if path == "" {
		path = "/app/keys/master.key"
	}
	key, err := secure.ExistingMasterKey(path)
	if err != nil {
		return nil, errors.New("cannot read the existing master key")
	}
	cipher, err := secure.NewCipher(key)
	if err != nil {
		return nil, errors.New("invalid master key")
	}
	rows, err := conn.Query(ctx, `SELECT a.id,lower(a.imap_username),a.imap_host,a.password_ciphertext
 FROM accounts a WHERE `+healthy+` AND a.imap_port=$1 AND lower(a.imap_username)=ANY($2::text[])`, cfg.Port, users)
	if err != nil {
		return nil, errors.New("account lookup failed")
	}
	local := map[string]account{}
	var a account
	_, err = pgx.ForEachRow(rows, []any{&a.id, &a.user, &a.host, &a.encrypted}, func() error {
		if cfg.Local(a.host) {
			if _, ambiguous := local[a.user]; ambiguous {
				local[a.user] = account{}
			} else {
				local[a.user] = a
			}
		}
		return nil
	})
	if err != nil {
		return nil, errors.New("account lookup interrupted")
	}
	return func(user string) (string, evidence, error) {
		a := local[user]
		if a.id <= 0 {
			return "", nil, nil
		}
		password := cfg.Password
		if a.encrypted != "" {
			decrypted, err := cipher.Decrypt(a.encrypted)
			if err != nil {
				return "", nil, errors.New("cannot decrypt account password")
			}
			password = decrypted
		}
		return password, a.check(conn, cfg.Port), nil
	}, nil
}

var errProof = errors.New("database proof query failed")
var errChanged = errors.New("account or UIDVALIDITY changed")

// Recheck account health and identity in the same snapshot as the sync cursor
// and archive verdicts. Do not load the entire mail archive into memory.
func (a account) check(conn *pgx.Conn, port int) evidence {
	return func(ctx context.Context, validity uint32, batch []imap.UID) (proof, error) {
		ids := make([]int64, len(batch))
		for i, id := range batch {
			ids[i] = int64(id)
		}
		rows, err := conn.Query(ctx, `SELECT COALESCE(s.last_uid,0),COALESCE(m.upstream_uid,0),COALESCE(m.content_state,'')
   FROM accounts a LEFT JOIN imap_sync_states s ON s.account_id=a.id
   LEFT JOIN archived_messages m ON m.account_id=a.id AND m.uid_validity=$2 AND m.upstream_uid=ANY($3::bigint[])
   WHERE a.id=$1 AND (s.uid_validity IS NULL OR s.uid_validity=$2)
   AND lower(a.imap_username)=$4 AND a.password_ciphertext=$5 AND a.imap_host=$6 AND a.imap_port=$7 AND `+healthy,
			a.id, int64(validity), ids, a.user, a.encrypted, a.host, port)
		if err != nil {
			return proof{}, errProof
		}
		p := proof{archived: map[imap.UID]bool{}, blocked: map[imap.UID]bool{}}
		var cursor, id uint32
		var state string
		seen := false
		_, err = pgx.ForEachRow(rows, []any{&cursor, &id, &state}, func() error {
			seen = true
			p.cursor = imap.UID(cursor)
			if id != 0 {
				switch state {
				case domain.ArchiveContentAvailable, domain.ArchiveContentEvicted, domain.ArchiveContentMetadata, domain.ArchiveContentOversized:
					p.archived[imap.UID(id)] = true
				default:
					p.blocked[imap.UID(id)] = true
				}
			}
			return nil
		})
		if err != nil {
			return proof{}, errProof
		}
		if !seen {
			return proof{}, errChanged
		}
		return p, nil
	}
}
