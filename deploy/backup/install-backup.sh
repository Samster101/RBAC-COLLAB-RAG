#!/usr/bin/env bash
# Install the daily backup systemd timer on the VM. Run as root after the
# deploy directory (/opt/rbac-collab-rag) is in place.
set -euo pipefail

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

install -m 0755 "${DIR}/pg-backup.sh" /opt/rbac-collab-rag/backup/pg-backup.sh
install -m 0644 "${DIR}/rbac-collab-rag-backup.service" /etc/systemd/system/rbac-collab-rag-backup.service
install -m 0644 "${DIR}/rbac-collab-rag-backup.timer"   /etc/systemd/system/rbac-collab-rag-backup.timer

systemctl daemon-reload
systemctl enable --now rbac-collab-rag-backup.timer

echo "Backup timer installed. Next run:"
systemctl list-timers rbac-collab-rag-backup.timer --no-pager || true
echo "Run once now with: sudo systemctl start rbac-collab-rag-backup.service && journalctl -u rbac-collab-rag-backup -n 50"
