export function isAssetFailure(error: unknown) {
  if (!(error instanceof Error)) return false;
  return /^Unable to preload (?:CSS|JS) for /.test(error.message) ||
    (error.name === 'TypeError' &&
      /^(Failed to fetch dynamically imported module|Importing a module script failed|error loading dynamically imported module)/i.test(error.message));
}
