export function assetFailureHint(error?: Error) {
  return error?.name === 'ConsoleAssetHtmlError'
    ? '静态资源地址返回了网页，请检查部署路径和服务器回退规则。'
    : '请检查网络连接后重试。';
}

export function isAssetFailure(error: unknown) {
  if (!(error instanceof Error)) return false;
  return error.name === 'ConsoleAssetHtmlError' || /^Unable to preload (?:CSS|JS) for /.test(error.message) ||
    (error.name === 'TypeError' &&
      /^(Failed to fetch dynamically imported module|Importing a module script failed|error loading dynamically imported module)/i.test(error.message));
}
