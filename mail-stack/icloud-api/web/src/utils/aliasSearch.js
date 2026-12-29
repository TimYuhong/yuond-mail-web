export function normalizeAliasSearchQuery(value) {
  return String(value ?? "").trim().toLowerCase();
}

export function aliasMatchesSearch(alias, query) {
  const needle = normalizeAliasSearchQuery(query);
  if (!needle) return true;

  return [alias?.address, alias?.label].some((value) =>
    String(value ?? "").toLowerCase().includes(needle),
  );
}

export function filterAliasesBySearch(aliases, query) {
  const items = Array.isArray(aliases) ? aliases : [];
  const needle = normalizeAliasSearchQuery(query);
  if (!needle) return items;
  return items.filter((alias) => aliasMatchesSearch(alias, needle));
}
