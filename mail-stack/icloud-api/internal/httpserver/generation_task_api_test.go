package httpserver

import (
	"fmt"
	"icloud-api/internal/domain"
	"net/http"
	"testing"
)

func TestGenerationTargetValidationBeforeSideEffects(t *testing.T) {
	for _, target := range []any{0, -1, 1001, 1.5, "20"} {
		t.Run(fmt.Sprint(target), func(t *testing.T) {
			env := newAdminAPITestEnv(t)
			env.server.autoCreate = &testAliasAutoCreationService{t: t}
			cookie, csrf, _ := env.createSession(t, "target-admin", "unused-password")
			response := env.request(t, http.MethodPut, "/admin/api/v1/accounts/45/aliases/auto-create", adminAPITestJSON(t, map[string]any{"enabled": true, "target_count": target}), "application/json", []*http.Cookie{cookie}, csrf)
			if response.Code != http.StatusBadRequest {
				t.Fatalf("invalid target accepted: %d", response.Code)
			}
		})
	}
}

func TestGenerationCompletedDTO(t *testing.T) {
	dto := adminAPIAutoCreationFromSchedule(domain.AliasCreationSchedule{AccountID: 45, TaskID: "task", TargetCount: 40, CompletedCount: 40, TaskState: "completed", Enabled: false}, "authenticated")
	if dto.Enabled || dto.Status != "completed" || dto.TargetCount != 40 || dto.CompletedCount != 40 || dto.TaskID != "task" || dto.NextRunAt != nil {
		t.Fatalf("invalid completed DTO: %+v", dto)
	}
}
