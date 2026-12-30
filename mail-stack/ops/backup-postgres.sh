#!/bin/sh
# Compatibility entrypoint for the existing scheduled task. No credentials in argv.
set -eu
umask 077
exec /usr/local/bin/mail-backup "$@"
