package inbox

import (
	"encoding/base64"
	"encoding/json"
	"fmt"
	"strconv"
	"strings"
)

type key struct{ created, id, aliasID int64 }
type cursor struct {
	key
	inclusive bool
}

func (k key) encode(inclusive bool) *string {
	prefix := "n"
	if inclusive {
		prefix = "i"
	}
	raw := strconv.FormatInt(k.created, 10) + ":" + strconv.FormatInt(k.id, 10) + ":" + strconv.FormatInt(k.aliasID, 10)
	value := prefix + base64.URLEncoding.EncodeToString([]byte(raw))
	return &value
}

func parseCursor(raw string) (*cursor, error) {
	if raw == "" {
		return nil, nil
	}
	invalid := &Error{400, "invalid cursor"}
	if len(raw) > 129 || (raw[0] != 'i' && raw[0] != 'n') {
		return nil, invalid
	}
	data, err := base64.URLEncoding.DecodeString(raw[1:])
	if err != nil {
		return nil, invalid
	}
	fields := strings.Split(string(data), ":")
	if len(fields) != 3 {
		return nil, invalid
	}
	c := &cursor{inclusive: raw[0] == 'i'}
	for i, dst := range []*int64{&c.created, &c.id, &c.aliasID} {
		*dst, err = strconv.ParseInt(fields[i], 10, 64)
		if err != nil {
			return nil, invalid
		}
	}
	// Round-trip also rejects signs, leading zeros, newlines and noncanonical padding.
	if c.created < 0 || c.id < 1 || c.aliasID < 1 || *c.encode(c.inclusive) != raw {
		return nil, invalid
	}
	return c, nil
}

// The archive holds address objects and legacy bare strings. Never search
// JSON field names or return raw invalid JSON in the sender column.
func senderText(from string) string {
	if label := AddressList(from); label != "" {
		return label
	}
	return "-"
}

// AddressList renders archive JSON for inbox and message views. The caller
// supplies its own empty-list label (the recipient address for a missing To).
func AddressList(from string) string {
	var senders []any
	if err := json.Unmarshal([]byte(from), &senders); err != nil {
		return ""
	}
	parts := make([]string, 0, len(senders))
	for _, item := range senders {
		var text string
		switch x := item.(type) {
		case map[string]any:
			name, _ := x["name"].(string)
			addr, _ := x["email"].(string)
			text = addr
			if name != "" {
				text = name + " <" + addr + ">"
			}
		case string:
			text = x
		case nil:
			text = "None"
		case bool:
			if x {
				text = "True"
			} else {
				text = "False"
			}
		default:
			text = fmt.Sprint(x)
		}
		if text != "" {
			parts = append(parts, text)
		}
	}
	return strings.Join(parts, ", ")
}
