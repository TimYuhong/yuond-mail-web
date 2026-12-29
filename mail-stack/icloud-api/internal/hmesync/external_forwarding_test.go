package hmesync

import (
	"errors"
	"testing"

	"icloud-api/internal/apple"
	"icloud-api/internal/domain"
)

func TestExpectedForwardingTargets(t *testing.T) {
	normal := expectedForwardingTargets(domain.Account{
		Email:        "owner@icloud.com",
		IMAPUsername: "owner@icloud.com",
	})
	if len(normal) != 1 || normal[0] != "owner@icloud.com" {
		t.Fatalf("normal targets = %#v", normal)
	}

	hybrid := expectedForwardingTargets(domain.Account{
		Email:        "owner@icloud.com",
		IMAPUsername: "relay@gmail.com",
	})
	if len(hybrid) != 2 || hybrid[0] != "owner@icloud.com" || hybrid[1] != "relay@gmail.com" {
		t.Fatalf("hybrid targets = %#v", hybrid)
	}

	invalidUser := expectedForwardingTargets(domain.Account{
		Email:        "owner@icloud.com",
		IMAPUsername: "not-an-email",
	})
	if len(invalidUser) != 1 || invalidUser[0] != "owner@icloud.com" {
		t.Fatalf("invalidUser targets = %#v", invalidUser)
	}
}

func TestExternalForwardingSyncAndAutoCreateValidation(t *testing.T) {
	acct := domain.Account{
		Email:        "owner@icloud.com",
		IMAPUsername: "relay@gmail.com",
	}
	targets := expectedForwardingTargets(acct)

	list := apple.ListResult{
		SelectedForwardTo: "relay@gmail.com",
		ForwardToEmails:   []string{"owner@icloud.com", "relay@gmail.com"},
		Aliases: []apple.Alias{
			{HME: "a1@icloud.com", AnonymousID: "id-1", IsActive: true, ForwardToEmail: "relay@gmail.com"},
			{HME: "a2@icloud.com", AnonymousID: "id-2", IsActive: true, ForwardToEmail: "owner@icloud.com"},
			{HME: "a3@icloud.com", AnonymousID: "id-3", IsActive: true, ForwardToEmail: "other@example.com"},
		},
	}

	filtered, inactive, err := filterAliases(list, targets...)
	if err != nil {
		t.Fatalf("filterAliases error: %v", err)
	}
	if len(filtered) != 2 || inactive != 0 {
		t.Fatalf("filtered = %#v, inactive = %d", filtered, inactive)
	}

	if err := validateAutoCreateForwardingTarget(list, targets...); err != nil {
		t.Fatalf("validateAutoCreateForwardingTarget rejected relay target: %v", err)
	}

	mismatchList := apple.ListResult{SelectedForwardTo: "other@example.com"}
	if err := validateAutoCreateForwardingTarget(mismatchList, targets...); !errors.Is(err, ErrAccountMismatch) {
		t.Fatalf("expected ErrAccountMismatch, got %v", err)
	}

	missingList := apple.ListResult{SelectedForwardTo: ""}
	if err := validateAutoCreateForwardingTarget(missingList, targets...); !errors.Is(err, ErrForwardingTargetMissing) {
		t.Fatalf("expected ErrForwardingTargetMissing, got %v", err)
	}

	reserved := apple.Alias{HME: "a1@icloud.com", AnonymousID: "id-1", IsActive: true, ForwardToEmail: "relay@gmail.com"}
	if _, ok := confirmedReservedAlias(reserved, list, "a1@icloud.com", targets...); !ok {
		t.Fatal("confirmedReservedAlias should accept external relay target")
	}
	if _, ok := confirmedReservedAlias(reserved, mismatchList, "a1@icloud.com", targets...); ok {
		t.Fatal("confirmedReservedAlias should reject mismatched target")
	}

	preferred, ok := findPreferredForwardingTarget([]string{"owner@icloud.com", "relay@gmail.com"}, acct)
	if !ok || preferred != "relay@gmail.com" {
		t.Fatalf("preferred = %q, ok = %v", preferred, ok)
	}
}
