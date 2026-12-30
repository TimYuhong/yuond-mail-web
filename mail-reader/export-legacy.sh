#!/bin/sh
# Offline fallback only. Read the pinned template as data, never execute the
# retired runtime. A shallow checkout without the baseline must fail closed.
set -eu
case "${1-}" in /*) ;; *) echo 'Pass an absolute output directory' >&2; exit 2 ;; esac
cd "$(dirname "$0")/.."
node --input-type=module - "$1" <<'JS'
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const raw = execFileSync('git', ['show',
  '81f8040a85e8633a63f3ceac5bcffec0416c5393:mail-stack/uapi-mail-viewer/app/public_view.py'],
  { encoding: 'utf8' });
const dir = process.argv[2];
mkdirSync(dir, { recursive: true });
const slash = String.fromCharCode(92);
function template(marker) {
  const source = raw.split(marker + '"""<!DOCTYPE html>')[1].split('"""')[0];
  return '<!DOCTYPE html>' + source.replaceAll(slash + slash, slash);
}
function emit(name, page) {
  if (page.split('<script>').length !== 2 || page.split('</script>').length !== 2)
    throw Error('legacy reader script changed');
  writeFileSync(join(dir, name + '.html'), page.replace('<html ', '<html data-reader-legacy="v1" '));
}
emit('entry', template('return '));
const token = '(new URLSearchParams(location.search).get("token") || "").trim()';
for (const short of [true, false]) {
  const page = template('_TEMPLATE = ')
    .replaceAll('__TOKEN_JSON__', short ? '""' : token)
    .replaceAll('__SHORT_CODE_JSON__', short ? 'location.pathname.split("/")[2]' : '""')
    .replaceAll('__API_BASE_JS__', short ? '"/html/" + encodeURIComponent(SHORT_CODE)' : '"/api/v1/view"')
    .replaceAll('__EVENTS_PREFIX_JS__', short ? '"/html/" + encodeURIComponent(SHORT_CODE) + "/events"' : '"/api/v1/view/events?"')
    .replaceAll('__QS_JS__', short ? '""' : '"token=" + encodeURIComponent(' + token + ')');
  if (page.split('__ADDRESS_HTML__').length !== 3 || page.split('__ADDRESS_JSON__').length !== 2)
    throw Error('legacy reader placeholders changed');
  emit(short ? 'short' : 'token', page);
}
JS
