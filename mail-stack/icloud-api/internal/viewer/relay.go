package viewer

// VisibleText shares the message viewer's visible content filter with relay
// verification. Never extract a code from CSS, scripts or tag attributes.
func VisibleText(raw string) string { return visibleText(raw) }
