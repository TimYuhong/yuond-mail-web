package mail

import (
	stdmail "net/mail"
	"strings"

	"icloud-api/internal/domain"
)

// Only the explicitly configured Maddy instance may use the local routing
// rule. Merely naming a custom account "inbox" or using an IP is insufficient.
// Existing iCloud/HME and non-relay accounts retain their own routing contract.
func catchallMailbox(account domain.Account, cfg domain.MaddyCatchall) string {
	if cfg.Port == 0 || cfg.Host == "" || cfg.ServerName == "" || account.IMAPPort != cfg.Port ||
		domain.NormalizeMailboxType(account.MailboxType) == "" {
		return ""
	}
	host, _, err := domain.NormalizeIMAPEndpoint(account.IMAPHost, account.IMAPPort)
	if err != nil || (host != cfg.Host && host != cfg.ServerName) {
		return ""
	}
	address := domain.NormalizeEmail(account.IMAPUsername)
	local, suffix, ok := strings.Cut(address, "@")
	if !ok || local != "inbox" || strings.Contains(suffix, "@") || !domain.IsValidEmailSuffix(suffix) {
		return ""
	}
	return address
}

func routeArchiveHeader(h stdmail.Header, aliases map[string][]int64, account domain.Account, settings fetchSettings) ([]int64, string) {
	if mailbox := catchallMailbox(account, settings.maddyCatchall); mailbox != "" {
		return routeMaddyHeader(h, aliases, mailbox)
	}
	ids, ok := classifyArchiveRecipientAliases(h, aliases, account, settings.allowWeakRecipientHeaders)
	if len(ids) > 0 {
		return ids, ""
	}
	// For other providers ordinary mail to the physical account is expected.
	// Surface skipped messages only when a known visible alias is involved.
	if visible, _ := addressesFromHeaders(h, weakRecipientHeaderFields); len(visible) > 0 {
		for _, address := range visible {
			if len(aliases[address]) > 0 {
				if !ok {
					return nil, domain.GapConflict
				}
				return nil, domain.GapUnmatched
			}
		}
	}
	return nil, ""
}

// Maddy's catch-all rewrites the SMTP envelope to inbox@domain. Delivered-To
// identifies that physical mailbox, not the original alias. To/Cc is only
// routing evidence inside that domain and is never proof of sender identity.
// Never distribute an ambiguous message to several readers.
func routeMaddyHeader(h stdmail.Header, aliases map[string][]int64, mailbox string) ([]int64, string) {
	delivered, valid := addressesFromHeaders(h, []string{"Delivered-To"})
	if !valid || len(headerValues(h, "Delivered-To")) != 1 || len(delivered) != 1 || delivered[0] != mailbox || len(aliases[mailbox]) != 0 {
		return nil, domain.GapConflict
	}
	// Require agreement between any upstream delivery hints. An ambiguous or
	// malformed higher tier cannot fall through to a visible address.
	var target string
	for _, field := range strongRecipientHeaderFields {
		if strings.EqualFold(field, "Delivered-To") || !hasAnyHeader(h, []string{field}) {
			continue
		}
		addresses, ok := addressesFromHeaders(h, []string{field})
		if !ok || len(addresses) != 1 || len(headerValues(h, field)) != 1 {
			return nil, domain.GapConflict
		}
		if target != "" && target != addresses[0] {
			return nil, domain.GapConflict
		}
		target = addresses[0]
	}
	visible, ok := addressesFromHeaders(h, []string{"To", "Cc"})
	if !ok || len(visible) > 1 || len(headerValues(h, "To")) > 1 || len(headerValues(h, "Cc")) > 1 || hasAnyHeader(h, []string{"Apparently-To", icloudHMEHeaderField}) {
		return nil, domain.GapConflict
	}
	if len(visible) == 1 {
		if target != "" && target != visible[0] {
			return nil, domain.GapConflict
		}
		target = visible[0]
	}
	if target == "" || target == mailbox {
		return nil, domain.GapUnmatched
	}
	_, suffix, _ := strings.Cut(mailbox, "@")
	_, actual, valid := strings.Cut(target, "@")
	if !valid || actual != suffix {
		return nil, domain.GapConflict
	}
	ids := aliases[target]
	if len(ids) == 0 {
		return nil, domain.GapUnmatched
	}
	if len(ids) != 1 || ids[0] <= 0 {
		return nil, domain.GapConflict
	}
	return []int64{ids[0]}, ""
}
