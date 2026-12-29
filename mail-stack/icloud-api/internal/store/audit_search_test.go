package store

import (
	"strings"
	"testing"
	"time"
)

func TestAuditSearchPredicates(t *testing.T) {
	where, args := auditLogWhere(AuditLogFilter{Query: "x%_!'", Outcome: "failure", Actions: []string{"login"}, Resources: []string{"admin"}})
	if strings.Contains(where, "x%") || !strings.Contains(where, "'denied'") || !strings.Contains(where, "AND (") || strings.Count(where, "?") != 3 ||
		len(args) != 3 || args[0] != "%x!%!_!!'%" || args[1] != "login" || args[2] != "admin" {
		t.Fatalf("unexpected audit filter %s %v", where, args)
	}
	if w, a := auditLogWhere(AuditLogFilter{}); w != "" || len(a) != 0 {
		t.Fatal("unfiltered request changed")
	}
}

func TestAuditCombinedActionAndTimeWindow(t *testing.T) {
	since := time.Date(2026, 12, 1, 0, 0, 0, 0, time.UTC)
	clause, args := auditLogWhere(AuditLogFilter{
		Since: &since, Outcome: "success", Query: "创建主号", Events: []string{"account:create"},
	})
	if !strings.Contains(clause, "'allowed'") || !strings.Contains(clause, "(resource_type || ':' || action) = ?") ||
		!strings.Contains(clause, "AND created_at >= ?") || len(args) != 3 || args[1] != "account:create" || args[2] != timestamp(since) {
		t.Fatalf("unexpected scope %s %v", clause, args)
	}
}
