package main

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"strings"

	"github.com/emersion/go-imap/v2"
)

type manifestEntry struct {
	Archived map[uint32][]imap.UID `json:"uid_validities"`
	Cursors  map[uint32]imap.UID   `json:"sync_cursors"`
	Unsafe   map[uint32][]imap.UID `json:"unsafe_uids"`
}

func readMap[T any](path string) (map[string]T, error) {
	var raw map[string]T
	data, err := os.ReadFile(path)
	if err != nil || json.Unmarshal(data, &raw) != nil || raw == nil {
		return nil, errors.New("invalid mailbox JSON file")
	}
	result := make(map[string]T, len(raw))
	for user, v := range raw {
		key := strings.ToLower(strings.TrimSpace(user))
		if _, duplicate := result[key]; duplicate || key == "" {
			return nil, errors.New("ambiguous mailbox JSON")
		}
		result[key] = v
	}
	return result, nil
}

func fromFiles(manifest, passwords, defaultPass string, dry bool) (source, error) {
	var entries map[string]manifestEntry
	var pass map[string]string
	var err error
	if manifest != "" {
		entries, err = readMap[manifestEntry](manifest)
		if err != nil {
			return nil, err
		}
	} else if !dry {
		return nil, errors.New("direct writes require --archived-uids-json")
	}
	if passwords != "" {
		pass, err = readMap[string](passwords)
		if err != nil {
			return nil, err
		}
	}
	return func(user string) (string, evidence, error) {
		entry, found := entries[user]
		if !found && entries != nil {
			return "", nil, nil
		}
		pwd := pass[user]
		if pwd == "" {
			pwd = defaultPass
		}
		var generation uint32
		var p proof
		return pwd, func(_ context.Context, uv uint32, _ []imap.UID) (proof, error) {
			if uv == 0 {
				return proof{}, errProof
			}
			// Unverified inventory counts are available only to direct dry runs.
			if entries == nil && dry {
				return proof{cursor: ^imap.UID(0)}, nil
			}
			if generation != uv {
				p = proof{cursor: entry.Cursors[uv], archived: map[imap.UID]bool{}, blocked: map[imap.UID]bool{}}
				if _, hasCursor := entry.Cursors[uv]; !hasCursor {
					p.cursor = ^imap.UID(0)
				}
				for _, id := range entry.Archived[uv] {
					p.archived[id] = true
				}
				for _, id := range entry.Unsafe[uv] {
					p.blocked[id] = true
				}
				generation = uv
			}
			return p, nil
		}, nil
	}, nil
}

// A supplied inventory may narrow permissions. It cannot grant permission
// to remove a message without live, current archive and account evidence.
func restrictToManifest(live, files source) source {
	return func(user string) (string, evidence, error) {
		_, allow, err := files(user)
		if err != nil || allow == nil {
			return "", nil, err
		}
		password, check, err := live(user)
		if err != nil || check == nil {
			return "", nil, err
		}
		return password, func(ctx context.Context, validity uint32, ids []imap.UID) (proof, error) {
			p, err := check(ctx, validity, ids)
			if err != nil {
				return proof{}, err
			}
			limit, err := allow(ctx, validity, ids)
			if err != nil {
				return proof{}, err
			}
			for id := range p.archived {
				if !limit.permits(id) {
					delete(p.archived, id)
				}
			}
			return p, nil
		}, nil
	}
}
