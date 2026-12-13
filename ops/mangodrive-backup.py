#!/usr/bin/env python3
"""2fa-hub 整库备份 → MangoDrive（mesh 优先、公网回落 REST，每日 cron）。

契约：Note/Infra/MangoDrive 业务方接入指南 + MangoDrive API 服务化契约
- PUT /api/fs/put（POST 会命中 Web 页路由）+ File-Path URL 转义 + As-Task: false
- 全链路 Mozilla 形态 UA（WAF bot filter：login/直链无 Mozilla UA → 403 质询）
- Authorization 裸 token（无 Bearer）；HTTP 200 + 信封 code 401 也要重登重放（picbed 教训⑩）
- 存在性/保留清理探测用 fs/list（勿 fs/get，避免服务端 WARN 假警报）
- 完整性校验唯一可靠路径 = raw_url 回读实测（sign 是直链签名非 sha256）

备份内容：一致快照（容器内 `VACUUM INTO` 生成的 `2fa-hub.db` + `.master_key`）。
⚠️ 卷名必须带 compose 项目前缀，写裸 2fahub-data 会静默备到空孤儿卷。
⚠️ 活库不能直接 tar db+wal+shm（三文件顺序读非原子，并发写会撕裂）。容器在跑时走
   `node:sqlite` VACUUM INTO 得一致副本；容器未跑时回落整卷 tar（无写入即安全）。
"""

import hashlib
import json
import os
import shutil
import subprocess
import sys
import tempfile
import time
import urllib.parse
import urllib.request
from pathlib import Path

CHANNELS = ["http://10.144.144.24:5244/api", "https://api-drive.mangoqwq.com/api"]
ACTIVE_BASE = CHANNELS[0]
UA = "Mozilla/5.0 (MangoDrive-consumer; 2fa-hub-backup)"
HOME = Path.home()
DIR = HOME / "2fa-hub" / "mangodrive"
LOCAL_DIR = HOME / "2fa-hub" / "backups"
VOLUME = "2fa-hub_2fahub-data"  # compose 项目前缀必须带，裸名=空孤儿卷
CONTAINER = "2fa-hub"
SNAP = ".backup-snap.db"  # VACUUM INTO 一致性副本（卷内临时文件，打包后即删）
KEEP = 14  # 云端滚动保留份数（每日一份 ≈ 14 天）
KEEP_LOCAL = 3  # 本地兜底份数（磁盘 68% 占用，只留少量）

APP_USER = "app-2fahub"
PASS = (DIR / ".app-pass").read_text().strip()

TOKEN = None


def log(msg):
    print(f"{time.strftime('%F %T')} [2fahub-backup] {msg}", flush=True)


def request(path, payload=None, token=None, method=None, raw_headers=None, data=None):
    headers = {"User-Agent": UA, "Content-Type": "application/json"}
    if token:
        headers["Authorization"] = token  # 裸 token，无 Bearer
    if raw_headers:
        headers.update(raw_headers)
    body = data if data is not None else (json.dumps(payload).encode() if payload is not None else None)
    global ACTIVE_BASE
    last_error = None
    bases = [ACTIVE_BASE] + [base for base in CHANNELS if base != ACTIVE_BASE]
    for base in bases:
        req = urllib.request.Request(base + path, data=body, headers=headers, method=method)
        try:
            with urllib.request.urlopen(req, timeout=120) as resp:
                if base != ACTIVE_BASE:
                    log(f"channel switched to {base.split('/')[2]}")
                ACTIVE_BASE = base
                return json.loads(resp.read())
        except urllib.error.HTTPError as e:
            if e.code < 500:
                raise
            last_error = e
            log(f"request channel failed ({base.split('/')[2]}): HTTP {e.code}")
        except urllib.error.URLError as e:
            last_error = e
            log(f"request channel failed ({base.split('/')[2]}): {e}")
    raise last_error


def authed_call(path, payload=None, method=None, raw_headers=None, data=None):
    """带信封 code 401 重登重放（picbed 教训⑩：HTTP 200 + body code 401）。"""
    global TOKEN
    for attempt in (1, 2):
        try:
            r = request(path, payload, TOKEN, method, raw_headers, data)
            if r.get("code") == 401:
                raise RuntimeError("envelope 401")
            return r
        except Exception as e:
            err_body = getattr(e, "file", None)
            http_401 = isinstance(e, urllib.error.HTTPError) and e.code == 401
            if attempt == 1 and (http_401 or "envelope 401" in str(e)):
                TOKEN = None
                login()
                continue
            raise


def login():
    global TOKEN
    r = request("/auth/login", {"username": APP_USER, "password": PASS})
    if r.get("code") != 200:
        raise SystemExit(f"login failed: {r}")
    TOKEN = r["data"]["token"]
    log("login ok")


def _container_running() -> bool:
    try:
        out = subprocess.run(["docker", "inspect", "-f", "{{.State.Running}}", CONTAINER],
                             capture_output=True, text=True, check=True)
        return out.stdout.strip() == "true"
    except subprocess.CalledProcessError:
        return False


def _vacuum_snapshot() -> None:
    """容器内 VACUUM INTO 生成一致性副本（WAL 活跃下也得到一致快照）。"""
    code = (
        'const {DatabaseSync}=require("node:sqlite");'
        'const d=new DatabaseSync("/data/2fa-hub.db");'
        f'd.exec("VACUUM INTO \\x27/data/{SNAP}\\x27");'
        'd.close();'
    )
    subprocess.run(["docker", "exec", CONTAINER, "node", "-e", code], check=True)


def _clear_vacuum_snapshot() -> None:
    subprocess.run(["docker", "exec", CONTAINER, "sh", "-c", f"rm -f /data/{SNAP}"],
                   check=False, capture_output=True)


def snapshot_volume(archive: Path) -> int:
    """整库一致快照：db 一致副本 + .master_key。

    - 容器在跑：VACUUM INTO 一致副本 → 只打包 2fa-hub.db + .master_key（不含撕裂中的 wal/shm）
    - 容器未跑：回落整卷 tar（无并发写，天然一致）
    还原：解包覆写 /data（db + .master_key），删掉旧 -wal/-shm，再 up -d。
    """
    LOCAL_DIR.mkdir(parents=True, exist_ok=True, mode=0o700)
    LOCAL_DIR.chmod(0o700)
    consistent = False
    work = None
    try:
        if _container_running():
            try:
                _vacuum_snapshot()
                consistent = True
                log("consistent snapshot via VACUUM INTO")
            except subprocess.CalledProcessError as e:
                log(f"VACUUM INTO failed ({e}), fallback to full-volume tar")
        if consistent:
            work = Path(tempfile.mkdtemp(prefix="2fahub-snap-"))
            work.chmod(0o700)
            subprocess.run(
                ["docker", "run", "--rm", "-v", f"{VOLUME}:/data:ro", "-v", f"{work}:/out",
                 "alpine", "sh", "-c",
                 f"cp /data/{SNAP} /out/2fa-hub.db && cp /data/.master_key /out/.master_key"],
                check=True,
            )
            subprocess.run(
                ["docker", "run", "--rm", "-v", f"{work}:/out:ro", "-v", f"{LOCAL_DIR}:/backup",
                 "alpine", "tar", "czf", f"/backup/{archive.name}", "-C", "/out", "."],
                check=True,
            )
        else:
            subprocess.run(
                ["docker", "run", "--rm", "-v", f"{VOLUME}:/data:ro", "-v", f"{LOCAL_DIR}:/backup",
                 "alpine", "tar", "czf", f"/backup/{archive.name}", "-C", "/data", "."],
                check=True,
            )
    finally:
        _clear_vacuum_snapshot()
        if work is not None:
            shutil.rmtree(work, ignore_errors=True)
    os.chown(archive, 0, 0)
    archive.chmod(0o600)
    size = archive.stat().st_size
    if size < 2048:  # 空孤儿卷坑的兜底哨兵：真实库+密钥远大于 2KB
        raise SystemExit(f"snapshot suspiciously small: {size}B (疑似备到空卷)")
    return size


def upload(archive: Path, rel: str):
    fp = urllib.parse.quote(rel)
    headers = {
        "Authorization": TOKEN, "File-Path": fp, "As-Task": "false",
        "Content-Type": "application/octet-stream", "User-Agent": UA,
    }
    r = request("/fs/put", token=TOKEN, method="PUT", raw_headers=headers,
                data=archive.read_bytes())
    if r.get("code") != 200:
        raise SystemExit(f"upload failed: {r}")


def list_dir(path):
    r = authed_call("/fs/list", {"path": path, "page": 1, "per_page": 500})
    if r.get("code") != 200:
        raise SystemExit(f"fs/list failed: {r}")
    return r["data"]["content"] or []


def verify_roundtrip(archive: Path, rel: str, local_sha: str):
    """完整性校验唯一可靠路径 = raw_url 回读实测（sign 非 sha256）。"""
    r = authed_call("/fs/get", {"path": rel})
    if r.get("code") != 200:
        raise SystemExit(f"fs/get failed: {r}")
    raw_url = r["data"]["raw_url"]
    req = urllib.request.Request(raw_url, headers={"User-Agent": UA})
    remote = urllib.request.urlopen(req, timeout=120).read()
    remote_sha = hashlib.sha256(remote).hexdigest()
    if remote_sha != local_sha:
        raise SystemExit(f"roundtrip sha MISMATCH local={local_sha} remote={remote_sha}")
    if len(remote) != archive.stat().st_size:
        raise SystemExit("roundtrip size mismatch")
    log(f"roundtrip sha256 MATCH ({local_sha[:16]}…, {len(remote)}B)")


def retention():
    """滚动保留 KEEP 份；存在性探测用 fs/list（勿 fs/get，防服务端 WARN 假警报）。"""
    items = list_dir("/")
    archives = sorted(
        (i for i in items if i["name"].startswith("2fahub-") and i["name"].endswith(".tar.gz")),
        key=lambda i: i["name"], reverse=True,
    )
    stale = [i["name"] for i in archives[KEEP:]]
    if stale:
        r = authed_call("/fs/remove", {"dir": "/", "names": stale})
        log(f"retention removed {len(stale)}: {', '.join(stale)}")
    log(f"remote retention: kept {len(archives) - len(stale)}/{KEEP}")


def local_retention():
    os.chmod(LOCAL_DIR, 0o700)
    olds = sorted(LOCAL_DIR.glob("2fahub-*.tar.gz"))
    for old in olds[:-KEEP_LOCAL] if len(olds) > KEEP_LOCAL else []:
        old.unlink()
        log(f"local pruned {old.name}")


def main():
    archive = LOCAL_DIR / f"2fahub-{time.strftime('%Y%m%d-%H%M')}.tar.gz"
    login()
    size = snapshot_volume(archive)
    sha = hashlib.sha256(archive.read_bytes()).hexdigest()
    log(f"snapshot {archive.name} {size}B sha256={sha[:16]}…")
    rel = f"/{archive.name}"
    for i in (1, 2, 3):
        try:
            upload(archive, rel)
            break
        except Exception as e:
            if i == 3:
                raise
            log(f"upload retry {i}: {e}")
            time.sleep(15)
    verify_roundtrip(archive, rel, sha)
    retention()
    local_retention()
    log("DONE")


if __name__ == "__main__":
    try:
        main()
    except SystemExit as e:
        if e.code not in (0, None):
            log(f"FAILED: {e.code}")
            raise
    except Exception as e:
        log(f"FAILED: {e}")
        sys.exit(1)
