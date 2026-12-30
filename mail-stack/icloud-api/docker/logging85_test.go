package docker

import (
	"os"
	"testing"
)

// Check the operator's Compose models directly. The isolated Docker lab
// supplies its own logging limits and would hide missing deployment limits.
func TestComposeLogging85(t *testing.T) {
	bin := os.Getenv("DOCKER_COMPOSE_BIN")
	if bin == "" && os.Getenv("YUOND_DOCKER_LAB") != "true" {
		t.Skip("set DOCKER_COMPOSE_BIN to validate log rotation offline")
	}
	l := newLab80(t, bin)
	for _, tc := range []struct {
		name  string
		files []string
	}{
		{"base", []string{"../compose.yaml"}},
		{"production", []string{"../compose.yaml", "../compose.production.yaml"}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			services := l.config(t, tc.files...)["services"].(fields)
			for _, name := range []string{api80, "postgres"} {
				service, _ := services[name].(fields)
				logging, _ := service["logging"].(fields)
				opts, _ := logging["options"].(fields)
				if logging["driver"] != "json-file" || opts["max-size"] != "8m" || opts["max-file"] != "3" {
					t.Errorf("%s requires json-file logging with max-size=8m and max-file=3", name)
				}
			}
		})
	}
}
