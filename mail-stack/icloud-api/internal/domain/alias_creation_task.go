package domain

import "context"

type aliasTaskContextKey struct{}

func WithAliasCreationTaskID(ctx context.Context, id string) context.Context {
	return context.WithValue(ctx, aliasTaskContextKey{}, id)
}

func AliasCreationTaskID(ctx context.Context) string {
	id, _ := ctx.Value(aliasTaskContextKey{}).(string)
	return id
}
