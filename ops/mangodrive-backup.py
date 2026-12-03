#!/usr/bin/env python3
"""2fa-hub 整库备份 → MangoDrive（公网 REST，每日 cron）。

契约：Note/Infra/MangoDrive 业务方接入指南 + MangoDrive API 服务化契约
- PUT /api/fs/put（POST 会命中 Web 页路由）+ File-Path URL 转义 + As-Task: false
- 全链路 Mozilla 形态 UA（WAF bot filter：login/直链无 Mozilla UA → 403 质询）
- Authorization 裸 token（无 Bearer）；HTTP 200 + 信封 code 401 也要重登重放（picbed 教训⑩）
- 存在性/保留清理探测用 fs/list（勿 fs/get，避免服务端 WARN 假警报）
- 完整性校验唯一可靠路径 = raw_url 回读实测（sign 是直链签名非 sha256）

备份内容：数据卷 2fa-hub_2fahub-data 整体（2fa-hub.db + wal/shm + .master_key）。
⚠️ 卷名必须带 compose 项目前缀，写裸 2fahub-data 会静默备到空孤儿卷。
"""

import hashlib
import json
import subprocess
import sys
import time
import urllib.parse
import urllib.request
from pathlib import Path

BASE = "https://api-drive.mangoqwq.com/api"
UA = "Mozilla/5.0 (MangoDrive-consumer; 2fa-hub-backup)"
HOME = Path.home()
DIR = HOME / "2fa-hub" / "mangodrive"
LOCAL_DIR = HOME / "2fa-hub" / "backups"
VOLUME = "2fa-hub_2fahub-data"  # compose 项目前缀必须带，裸名=空孤儿卷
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
    req = urllib.request.Request(BASE + path, data=body, headers=headers, method=method)
    resp = urllib.request.urlopen(req, timeout=120)
    return json.loads(resp.read())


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


def snapshot_volume(archive: Path) -> int:
    """数据卷一致快照（db+wal/shm+master_key 整集合，还原时三件套一起回放）。

    ⚠️ 卷名必须带 compose 项目前缀 2fa-hub_2fahub-data，裸 2fahub-data=空孤儿卷。
    """
    LOCAL_DIR.mkdir(parents=True, exist_ok=True)
    subprocess.run(
        ["docker", "run", "--rm", "-v", f"{VOLUME}:/data:ro", "-v", f"{LOCAL_DIR}:/backup",
         "alpine", "tar", "czf", f"/backup/{archive.name}", "-C", "/data", "."],
        check=True,
    )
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
    req = urllib.request.Request(BASE + "/fs/put", data=archive.read_bytes(),
                                 headers=headers, method="PUT")
    r = json.loads(urllib.request.urlopen(req, timeout=300).read())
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
