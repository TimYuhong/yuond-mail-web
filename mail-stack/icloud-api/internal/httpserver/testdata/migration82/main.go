// Compiled only inside a temporary checkout of the frozen V6.6 module.
// Its own store code must create the source schema and read the rolled-back data.
package main

import (
	"bytes"
	"context"
	"io"
	"net"
	"net/url"
	"os"

	"golang.org/x/crypto/bcrypt"
	"icloud-api/internal/domain"
	"icloud-api/internal/secure"
	"icloud-api/internal/store"
)

func must(err error) {
	if err != nil {
		panic(err)
	}
}

func main() {
	db, mode, archive := os.Args[1], os.Args[2], os.Args[3]
	if os.Getenv("PGHOST") != "127.0.0.1" || os.Getenv("PGUSER") != "synthetic" || (db != "postgres" && db != "rollback82") {
		panic("isolated cluster required")
	}
	u := url.URL{Scheme: "postgres", Host: net.JoinHostPort("127.0.0.1", os.Getenv("PGPORT")), User: url.UserPassword("synthetic", os.Getenv("PGPASSWORD")), Path: "/" + db, RawQuery: "sslmode=disable"}
	s, err := store.Open(u.String())
	must(err)
	defer s.Close()
	ctx := context.Background()
	password, err := io.ReadAll(os.Stdin)
	must(err)
	if len(password) == 0 {
		panic("missing fixture")
	}
	if mode == "seed" {
		hash, err := bcrypt.GenerateFromPassword(password, 12)
		must(err)
		_, err = s.CreateAdmin(ctx, os.Args[4], string(hash))
		must(err)
		return
	}
	admin, err := s.GetAdminByUsername(ctx, os.Args[4])
	must(err)
	must(bcrypt.CompareHashAndPassword([]byte(admin.PasswordHash), password))
	must(s.ConfigureMailArchive(archive, 1<<30))
	key, err := secure.NewCipher(bytes.Repeat([]byte("x"), 32))
	must(err)
	if mode == "seal" {
		encrypted, err := key.Encrypt("synthetic-mail-password")
		must(err)
		_, err = s.DB().Exec("UPDATE accounts SET password_ciphertext=$1", encrypted)
		must(err)
		s.ConfigureAliasCredentialFactory(func(id, version int64) (domain.AliasCredentialMaterial, error) {
			_, material, err := secure.NewAliasCredentialMaterial(key, id, version)
			return material, err
		})
		_, err = s.DB().Exec("UPDATE aliases SET credential_mode='v2' WHERE id=238")
		must(err)
		_, err = s.RotateAliasCredentials(ctx, 238)
		must(err)
	}
	alias, err := s.GetAlias(ctx, 238)
	must(err)
	_, err = key.DecryptAliasCredentials(alias.ID, alias.CredentialCiphertext)
	must(err)
	uid, expected := uint32(250), int64(59999)
	if mode == "updated" {
		uid, expected = 251, 60001
	}
	msg, err := s.GetArchivedMailboxMessage(ctx, 239, uid)
	must(err)
	raw, err := s.ReadArchivedContent(msg)
	must(err)
	if msg.ID != expected || !bytes.Contains(raw, []byte("582174")) {
		panic("old reader returned wrong delivery")
	}
}
