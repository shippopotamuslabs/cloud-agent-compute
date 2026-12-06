#!/bin/sh
# Start the daemon as the unprivileged `node` user. The container starts
# as root only so the Fly volume mounted at /data can be chowned on boot
# (it is created root-owned). Every step degrades gracefully: if runuser
# is unavailable the daemon still starts (as root) rather than
# crash-looping the Machine.
if [ "$(id -u)" = "0" ] && command -v runuser >/dev/null 2>&1; then
  chown -R node:node /data 2>/dev/null || true
  exec runuser -u node -- "$@"
fi
exec "$@"
