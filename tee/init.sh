#!/bin/sh
# PID 1 of the enclave workload. If this script exits, the VM powers off:
# every step logs its failure and continues, and a failed exec idles forever.

export PATH=/bin
export HOME=/tmp
export NODE_ENV=production

log() { echo "[init] $*"; }

[ -e /proc/self ] || mount -t proc proc /proc || log "mount /proc failed"
[ -d /sys/kernel ] || mount -t sysfs sysfs /sys || log "mount /sys failed"
[ -e /dev/null ] || mount -t devtmpfs devtmpfs /dev || log "mount /dev failed"
# DB_PATH lives here; the image itself is read-only (dm-verity).
mountpoint -q /tmp || mount -t tmpfs -o mode=1777,nosuid,nodev tmpfs /tmp || log "mount /tmp failed"

# The platform's `inet filter input` chain drops by default and has no conntrack,
# so replies to our outbound connections need explicit accepts.
nft 'insert rule inet filter input tcp flags & ack == ack tcp dport 32768-60999 accept' \
  || log "nft: tcp reply rule failed"
nft 'insert rule inet filter input udp sport 53 accept' \
  || log "nft: dns reply rule failed"

# A missing file passed to `.` would abort the shell.
if [ -r /app/beta.env ]; then
  set -a
  . /app/beta.env
  set +a
else
  log "/app/beta.env missing"
fi

cd /app || log "cd /app failed"
idle() {
  log "$*; idling"
  while :; do sleep 3600; done
}

# A non-interactive POSIX shell exits when exec cannot run its command, so check first.
command -v node >/dev/null 2>&1 || idle "node not found"
[ -r /app/dist/tee.js ] || idle "/app/dist/tee.js missing"
exec node --enable-source-maps /app/dist/tee.js
idle "exec node failed ($?)"
