package main

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"os"
	"strings"

	"github.com/emersion/go-imap/v2"
	"github.com/jackc/pgx/v5"

	"icloud-api/internal/relay"
	"icloud-api/internal/secure"
)

type account struct {
	id                    int64
	user, host, encrypted string
}

var errUnmapped = errors.New("no configured IMAP account")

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
	rows, err := conn.Query(ctx, `SELECT a.id,lower(btrim(a.imap_username)),a.imap_host,a.password_ciphertext,
 (`+healthy+` AND a.imap_port=$1)
 FROM accounts a WHERE lower(btrim(a.imap_username))=ANY($2::text[])`, cfg.Port, users)
	if err != nil {
		return nil, errors.New("account lookup failed")
	}
	local := map[string]account{}
	var a account
	var eligible bool
	_, err = pgx.ForEachRow(rows, []any{&a.id, &a.user, &a.host, &a.encrypted, &eligible}, func() error {
		// Only absence of any configured account is an unmapped mailbox.
		// Count duplicate identities before filtering disabled or remote rows.
		_, duplicate := local[a.user]
		if duplicate || !eligible || a.host == "" || (!strings.EqualFold(a.host, cfg.Host) && !strings.EqualFold(a.host, cfg.SNI)) {
			local[a.user] = account{}
		} else {
			local[a.user] = a
		}
		return nil
	})
	if err != nil {
		return nil, errors.New("account lookup interrupted")
	}
	return func(user string) (string, evidence, error) {
		a, found := local[user]
		if !found {
			return "", nil, errUnmapped
		}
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
		rows, err := conn.Query(ctx, `SELECT s.last_uid, COALESCE(m.upstream_uid,0),
 COALESCE(m.content_path,''),COALESCE(m.content_bytes,0),COALESCE(m.content_sha256,'')
 FROM accounts a JOIN imap_sync_states s ON s.account_id=a.id AND s.uid_validity=$2
 LEFT JOIN archived_messages m ON m.account_id=a.id AND m.uid_validity=$2
   AND m.upstream_uid=ANY($3::bigint[]) AND m.upstream_uid<=s.last_uid
   AND m.content_state='available' AND NOT m.body_truncated AND m.content_bytes>0
   AND EXISTS (SELECT 1 FROM alias_messages am JOIN aliases al ON al.id=am.alias_id
               WHERE am.message_id=m.id AND al.account_id=a.id AND al.enabled)
   AND NOT EXISTS (SELECT 1 FROM alias_messages am JOIN aliases al ON al.id=am.alias_id
                   WHERE am.message_id=m.id AND al.account_id<>a.id)
   AND NOT EXISTS (SELECT 1 FROM mail_delivery_gaps g WHERE g.account_id=m.account_id
                   AND g.uid_validity=m.uid_validity AND g.upstream_uid=m.upstream_uid)
 WHERE a.id=$1 AND lower(a.imap_username)=$4 AND a.password_ciphertext=$5
   AND a.imap_host=$6 AND a.imap_port=$7
   AND NOT EXISTS (SELECT 1 FROM accounts other WHERE other.id<>a.id AND lower(btrim(other.imap_username))=$4)
   AND `+healthy,
			a.id, int64(validity), ids, a.user, a.encrypted, a.host, port)
		if err != nil {
			return proof{}, errProof
		}
		p := proof{archived: map[imap.UID]bool{}}
		var cursor uint32
		var entry archiveFile
		var candidates []archiveFile
		tag, err := pgx.ForEachRow(rows, []any{&cursor, &entry.id, &entry.path, &entry.size, &entry.digest}, func() error {
			if entry.id != 0 {
				candidates = append(candidates, entry)
			}
			return nil
		})
		if err != nil {
			return proof{}, errProof
		}
		if tag.RowsAffected() == 0 {
			return proof{}, errChanged
		}
		p.cursor = imap.UID(cursor)
		if len(candidates) == 0 {
			return p, nil
		}
		dir := os.Getenv("ICLOUD_API_MAIL_CONTENT_DIR")
		if dir == "" {
			dir = "/app/mail-archive"
		}
		root, err := os.OpenRoot(dir)
		if err != nil {
			return proof{}, errors.New("archive directory inaccessible")
		}
		defer root.Close()
		for _, file := range candidates {
			if err := ctx.Err(); err != nil {
				return proof{}, err
			}
			if file.valid(root, a.id, validity) {
				p.archived[imap.UID(file.id)] = true
			}
		}
		return p, nil
	}
}

type archiveFile struct {
	id           uint32
	path, digest string
	size         int64
}

// Never follow a path supplied only by metadata. Hash the actual archived
// bytes, without modifying the DB or buffering whole attachments in memory.
func (f archiveFile) valid(root *os.Root, accountID int64, validity uint32) bool {
	if f.path != fmt.Sprintf("account-%d/uidv-%d/uid-%d.eml", accountID, validity, f.id) ||
		f.size <= 0 || len(f.digest) != sha256.Size*2 {
		return false
	}
	info, err := root.Lstat(f.path)
	if err != nil || !info.Mode().IsRegular() || info.Size() != f.size {
		return false
	}
	file, err := root.Open(f.path)
	if err != nil {
		return false
	}
	defer file.Close()
	opened, err := file.Stat()
	if err != nil || !os.SameFile(info, opened) {
		return false
	}
	h := sha256.New()
	n, err := io.Copy(h, io.LimitReader(file, f.size+1))
	return err == nil && n == f.size && hex.EncodeToString(h.Sum(nil)) == f.digest
}
