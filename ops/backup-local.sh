#!/bin/bash
# 2fa-hub local volume backup — keeps last 3, aborts if volume smaller than 2KB sentinel
# (volume name MUST include compose project prefix: 2fa-hub_2fahub-data)
#
# 一致性策略：
#   容器在跑 → 容器内 node:sqlite VACUUM INTO 生成一致副本，只打包 2fa-hub.db + .master_key
#             （活库的 db+wal+shm 顺序 tar 非原子，并发写会撕裂）
#   容器未跑 → 回落整卷 tar（无写入即一致）
# 还原：解包覆写 /data，删掉旧 -wal/-shm，docker compose up -d
set -euo pipefail
umask 077
BACKUP_DIR=/opt/2fa-hub/backups
VOL=2fa-hub_2fahub-data
CONTAINER=2fa-hub
SNAP=.backup-snap.db
ARCHIVE="$BACKUP_DIR/2fahub-$(date +%Y%m%d-%H%M).tar.gz"

mkdir -p "$BACKUP_DIR"
chmod 700 "$BACKUP_DIR"
touch "$BACKUP_DIR/backup.log"
chmod 600 "$BACKUP_DIR/backup.log"

SIZE=$(docker run --rm -v "$VOL":/data:ro alpine sh -c 'du -sb /data 2>/dev/null | cut -f1')
if [ -z "$SIZE" ] || [ "$SIZE" -lt 2048 ]; then
  echo "$(date '+%F %T') WARN: volume $VOL missing or tiny ($SIZE bytes) — backup aborted" >> "$BACKUP_DIR/backup.log"
  exit 1
fi

WORK=$(mktemp -d -t 2fahub-snap.XXXXXX)
trap 'rm -rf "$WORK"; docker exec "$CONTAINER" sh -c "rm -f /data/$SNAP" >/dev/null 2>&1 || true' EXIT

CONSISTENT=0
if [ "$(docker inspect -f '{{.State.Running}}' "$CONTAINER" 2>/dev/null || echo false)" = "true" ]; then
  if docker exec "$CONTAINER" node -e 'const {DatabaseSync}=require("node:sqlite");const d=new DatabaseSync("/data/2fa-hub.db");d.exec("VACUUM INTO \x27/data/.backup-snap.db\x27");d.close()' 2>/dev/null; then
    CONSISTENT=1
  fi
fi

if [ "$CONSISTENT" = "1" ]; then
  docker run --rm -v "$VOL":/data:ro -v "$WORK":/out alpine \
    sh -c "cp /data/$SNAP /out/2fa-hub.db && cp /data/.master_key /out/.master_key"
  docker run --rm -v "$WORK":/out:ro -v "$BACKUP_DIR":/backup alpine \
    tar czf "/backup/$(basename "$ARCHIVE")" -C /out .
  MODE=consistent
else
  # 容器未运行（或 VACUUM 失败）→ 整卷 tar，无并发写即安全
  docker run --rm -v "$VOL":/data:ro -v "$BACKUP_DIR":/backup alpine \
    tar czf "/backup/$(basename "$ARCHIVE")" -C /data .
  MODE=full-volume
fi

chmod 600 "$ARCHIVE"
ls -1t "$BACKUP_DIR"/2fahub-*.tar.gz 2>/dev/null | tail -n +4 | xargs -r rm -f
echo "$(date '+%F %T') OK: $(basename "$ARCHIVE") (${SIZE}B volume, $MODE)" >> "$BACKUP_DIR/backup.log"
