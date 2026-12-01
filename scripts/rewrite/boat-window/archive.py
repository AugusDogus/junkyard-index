"""Retain the fixed December observation window, independently of the Boat snapshot."""

import base64
import contextlib
import fcntl
import hashlib
import inspect
import json
import os
import re
import secrets
import shlex
import signal
import stat
import subprocess
import sys
import time
import zlib
from pathlib import Path


DEC01 = 1796083200000
DEC03 = 1796256000000
WINDOW = DEC01
if __name__ == "__main__" and sys.argv[1:]:
    if sys.argv[1:] != ["2026-12-03T00:00:00Z"]:
        sys.exit("Unsupported archive window. Use the installed unit for the intended window.")
    WINDOW = DEC03
EXPIRES = WINDOW // 1000 + 5 * 86400
ARCHIVE_END = DEC03 // 1000 + 19 * 86400  # Dec 22 00:00 UTC
KINDS = ("buyer", "ssr")
CAP = {"buyer": 3 * 1024 * 1024, "ssr": 540672}
CHUNK = 24 * 1024  # At most 32 KiB of base64 per exec frame.
HOME = Path.home()
BOAT = HOME / ".local/bin/boat"
SAFE_DIR = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW


class ArchiveError(Exception):
    pass


def require(condition, message):
    if not condition:
        raise ArchiveError(message)


def digest(data):
    return hashlib.sha256(data).hexdigest()


def encoded(value):
    return json.dumps(value, sort_keys=True, separators=(",", ":"), allow_nan=False).encode()


@contextlib.contextmanager
def directory(names, create=False):
    fd = os.open(HOME, SAFE_DIR)
    try:
        for name in names:
            if create:
                try:
                    os.mkdir(name, 0o700, dir_fd=fd)
                    os.fsync(fd)
                except FileExistsError:
                    pass
            child = os.open(name, SAFE_DIR, dir_fd=fd)
            os.close(fd)
            fd = child
            require(os.fstat(fd).st_uid == os.getuid(), "Archive path ownership mismatch.")
        require(stat.S_IMODE(os.fstat(fd).st_mode) == 0o700, "A private mode-0700 directory is required.")
        yield fd
    finally:
        os.close(fd)


def local(fd, name, cap):
    try:
        handle = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=fd)
    except FileNotFoundError:
        return None
    with os.fdopen(handle, "rb") as source:
        info = os.fstat(handle)
        require(stat.S_ISREG(info.st_mode) and info.st_uid == os.getuid() and
                stat.S_IMODE(info.st_mode) == 0o600 and info.st_size <= cap,
                "Invalid private archive file: " + name)
        data = source.read(cap + 1)
        require(len(data) == info.st_size, "Archive file changed while reading: " + name)
        return data


def keep(fd, name, data):
    prior = local(fd, name, len(data))
    if prior is not None:
        require(prior == data, "Existing archive file disagrees: " + name)
        return
    temp = ".archive-" + secrets.token_hex(16)
    handle = os.open(temp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600, dir_fd=fd)
    try:
        with os.fdopen(handle, "wb") as dest:
            dest.write(data)
            dest.flush()
            os.fsync(handle)
        os.link(temp, name, src_dir_fd=fd, dst_dir_fd=fd, follow_symlinks=False)
        os.fsync(fd)
    finally:
        os.unlink(temp, dir_fd=fd)
        os.fsync(fd)


def numeric_summary(kind, value):
    # This function also runs on the VM, before the transfer boundary.
    def natural(n):
        if type(n) is not int or not 0 <= n <= 2**53 - 1:
            raise ValueError("invalid count")
        return n

    if kind == "ssr":
        fields = ("receipts", "pairedPages", "capacity", "gateDays")
        if set(value) - set(fields) not in (set(), {"status"}):
            raise ValueError("invalid SSR fields")
        result = {k: natural(value[k]) for k in fields}
        status = "paired-SSR-pages-observed" if result["pairedPages"] else "no-paired-SSR-pages-observed"
        if value.get("status", status) != status or result["gateDays"] != 0:
            raise ValueError("invalid SSR result")
        return result

    counts = ("hours", "completeBatches", "completePages", "completeNonemptyPages",
              "daysWithNonemptyCorroboration", "ambiguousBatches", "unmatchedBatches",
              "truncatedOrInsufficientBatches", "omittedTrustedPages", "unobservedPanelBatches",
              "unscopedArchiveBatches", "collectorRefusals", "incompleteSubmissionsOrPages",
              "recordedBackendEvidenceSufficient", "gatedDays")
    indices = ("archiveGapHours", "absentSourceHours")
    if set(value) != {*counts, *indices, "candidate"}:
        raise ValueError("invalid buyer fields")
    result = {k: natural(value[k]) for k in counts}
    if result["hours"] != 48 or result["gatedDays"] or result["recordedBackendEvidenceSufficient"] > 1:
        raise ValueError("invalid buyer metrics")
    for k in indices:
        items = value[k]
        if type(items) is not list or len(items) > 48 or any(natural(i) >= 48 for i in items):
            raise ValueError("invalid hour indices")
        if items != sorted(set(items)):
            raise ValueError("duplicate or unordered hour indices")
        result[k] = items
    candidate = value["candidate"]
    fields = ("missingCandidateEvidence", "stableReplays")
    if set(candidate) - set(fields) not in (set(), {"status"}) or candidate.get("status", "unknown") != "unknown":
        raise ValueError("invalid candidate")
    result["candidate"] = {k: natural(candidate[k]) for k in fields}
    if result["candidate"]["stableReplays"] != 0:
        raise ValueError("unproven candidate replay")
    return result


def valid_manifest(kind, data):
    value = json.loads(data)
    hashes = value.get("hourSha256")
    expected = {"version": 1, "windowStart": WINDOW, "kind": kind, "hourSha256": hashes,
                "hours": 48, "gateDays": 0}
    if (type(hashes) is not list or len(hashes) != 48 or
        not all(type(h) is str and re.fullmatch("[a-f0-9]{64}", h) for h in hashes) or
        json.dumps(expected, separators=(",", ":")).encode() != data):
        raise ValueError("invalid final manifest")
    return hashes


REMOTE_READER = '''
import base64, hashlib, json, os, re, stat, sys, zlib
d = os.open("/home/user/observations", os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
s = os.fstat(d)
if s.st_uid != os.getuid() or stat.S_IMODE(s.st_mode) != 0o700: raise ValueError()

def read(name):
    m = re.fullmatch(r"(buyer|ssr)-(?:([0-3][0-9]|4[0-7])[.]json|(final[.]verified|judge[.]json))", name)
    if not m: raise ValueError()
    cap = (3*1024*1024 if m[1] == "buyer" else 540672) if m[2] else 8192
    f = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=d)
    with os.fdopen(f, "rb") as r:
        s = os.fstat(f)
        if not stat.S_ISREG(s.st_mode) or s.st_uid != os.getuid() or stat.S_IMODE(s.st_mode) != 0o600 or s.st_size > cap: raise ValueError()
        body = r.read(cap+1)
    if len(body) != s.st_size or not body: raise ValueError()
    if m[3] == "judge.json":
        body = json.dumps(numeric_summary(m[1], json.loads(body)), separators=(",", ":"), sort_keys=True).encode()
    if m[3] == "final.verified": valid_manifest(m[1], body)
    return body
'''

REMOTE_CHUNK = '''
name, offset, expected = sys.argv[1], int(sys.argv[2]), sys.argv[3]
body = read(name)
sha = hashlib.sha256(body).hexdigest()
if expected != "-" and sha != expected: raise ValueError()
packed = zlib.compress(body, 1)
if not 0 <= offset < len(packed): raise ValueError()
chunk = packed[offset:offset+24576]
print(json.dumps([len(packed), sha, base64.b64encode(chunk).decode("ascii")]))
'''

REMOTE_VERIFY = '''
result = {}
for kind in ("buyer", "ssr"):
    final = read(kind + "-final.verified")
    for i, sha in enumerate(valid_manifest(kind, final)):
        if hashlib.sha256(read(f"{kind}-{i:02}.json")).hexdigest() != sha: raise ValueError()
    result[kind] = hashlib.sha256(final).hexdigest()
print(json.dumps(result))
'''


def boat(*args, timeout=60, reply=True):
    scope = ["--org", "personal"] if WINDOW == DEC03 else []
    run = subprocess.run([str(BOAT), "--no-update", *scope, *args], stdin=subprocess.DEVNULL,
                         stderr=subprocess.DEVNULL, stdout=subprocess.PIPE, timeout=timeout)
    require(run.returncode == 0, "Boat " + args[0] + " failed.")
    return json.loads(run.stdout) if reply else None


def remote(vm, script, *args):
    source = f"WINDOW = {WINDOW}\n" + REMOTE_READER + inspect.getsource(numeric_summary) + "\n" + inspect.getsource(valid_manifest) + "\n" + script
    cmd = shlex.join(["python3", "-I", "-c", source, *args])
    out = boat("exec", "--json", "--timeout", "45", vm, "--", "sh", "-c", cmd + " 2>/dev/null")
    require(out["success"] is True and out["exitCode"] == 0 and out["stdoutTruncated"] is False,
            "Boat archive evidence command failed or was truncated.")
    return json.loads(out["stdout"])


def remote_file(vm, name, cap, expected="-"):
    packed = bytearray()
    size = checksum = None
    while size is None or len(packed) < size:
        total, sha, chunk = remote(vm, REMOTE_CHUNK, name, str(len(packed)), expected)
        require(type(total) is int and 0 < total <= cap + 4096 and type(sha) is str and
                re.fullmatch("[a-f0-9]{64}", sha) and (size is None or (total, sha) == (size, checksum)),
                "Invalid archive frame header for " + name)
        size, checksum = total, sha
        raw = base64.b64decode(chunk, validate=True)
        require(len(raw) == min(CHUNK, size - len(packed)), "Invalid archive frame length for " + name)
        packed.extend(raw)
    inflater = zlib.decompressobj()
    data = inflater.decompress(packed, cap + 1)
    require(inflater.eof and not inflater.unused_data and len(data) <= cap and digest(data) == checksum,
            "Archive transfer digest mismatch for " + name)
    return data


def identity(vm):
    box = boat("info", "--json", vm)["sandbox"]
    policy = box.get("network", {})
    # Boat has no host to enforce the saved policy while the snapshot is stopped.
    sealed = policy.get("status") == "enforced" or (box.get("state") in ("stopped", "stopping") and
        policy.get("status") == "pending" and policy.get("pendingReason") == "host")
    name = "junkyard-index-observation-dec03" if WINDOW == DEC03 else "junkyard-index-observation-dec01"
    require(box.get("id") == vm and box.get("name") == name and
            (WINDOW == DEC01 or box.get("type") == "small") and
            box.get("holdsCreatorLogins") is False and box.get("monitoring") is False and box.get("snapshots") is True and
            policy.get("allow") == ["junkyardindex.com"] and policy.get("mode") == "allow" and
            policy.get("inbound") == "boat-only" and not policy.get("inboundAllow") and sealed and
            policy.get("source") == "sandbox", "Dedicated collector identity or network policy mismatch.")
    return box["state"]


def stop(vm):
    deadline = time.monotonic() + 240
    op = None
    while time.monotonic() < deadline:
        try:
            if op:
                status = boat("stop", "--status", op, "--json", vm)["stop"]["status"]
                if status != "completed":
                    time.sleep(3)
                    continue
                op = None
            # The ID remains authoritative if the network policy changed during a transfer.
            box = boat("info", "--json", vm)["sandbox"]
            require(box["id"] == vm, "Collector stop ID mismatch.")
            if box["state"] == "stopped":
                return
            if box["state"] in ("idle", "running"):
                reply = boat("stop", "--json", vm)
                require(reply["sandbox"]["id"] == vm, "Collector stop acknowledgement mismatch.")
                candidate = reply["operation"]["id"]
                require(re.fullmatch("stop_[A-Za-z0-9]+", candidate), "Invalid collector stop operation.")
                op = candidate
        except (ArchiveError, OSError, ValueError, KeyError, subprocess.SubprocessError):
            pass
        time.sleep(3)
    raise ArchiveError("Collector stop was not confirmed.")


def evidence(fd, vm, download):
    manifests, summaries = {}, {}
    for kind in KINDS:
        name = kind + "-final.json"
        if download:
            keep(fd, name, remote_file(vm, kind + "-final.verified", 8192))
        final = local(fd, name, 8192)
        require(final is not None, "Missing " + name)
        manifests[kind] = digest(final)
        for index, sha in enumerate(valid_manifest(kind, final)):
            slot = f"{kind}-{index:02}.json"
            body = local(fd, slot, CAP[kind])
            if body is None and download:
                body = remote_file(vm, slot, CAP[kind], sha)
                require(digest(body) == sha, "Remote hour disagrees with final manifest: " + slot)
                keep(fd, slot, body)
            require(body is not None and digest(body) == sha, "Missing or damaged archive hour: " + slot)
        name = kind + "-judge.json"
        if download:
            body = remote_file(vm, name, 8192)
            require(encoded(numeric_summary(kind, json.loads(body))) == body, "Invalid remote numeric summary.")
            keep(fd, name, body)
        body = local(fd, name, 8192)
        require(body is not None and encoded(numeric_summary(kind, json.loads(body))) == body,
                "Invalid local numeric summary.")
        summaries[kind] = digest(body)
    return encoded({"version": 1, "vm": vm, "windowStart": WINDOW, "hours": 96,
                    "manifestSha256": manifests, "numericSummarySha256": summaries})


def check_operation(reply, vm, expected=None):
    op = reply["operation"]
    require(op["targetId"] == vm and op["kind"] == "sandbox" and
            re.fullmatch("bdop_[A-Za-z0-9]+", op["id"]) and (expected is None or op["id"] == expected),
            "Collector deletion acknowledgement mismatch.")
    return op["id"], op["status"]


def retire(control, fd, vm, confirmation, authorization):
    require(local(control, authorization, 65) == (digest(confirmation) + "\n").encode(),
            "Collector retirement authorization changed.")
    require(evidence(fd, vm, False) == confirmation, "Local archive failed retirement verification.")
    intent = authorization + ".submitted"
    ack = local(control, authorization + ".operation", 128)
    if ack is None:
        require(local(control, intent, 65) is None,
                "Delete acknowledgement lost. Recover the original Boat deletion operation before continuing.")
        require(local(control, "vm-id", 100) in (vm.encode(), (vm + "\n").encode()),
                "Collector VM binding changed before retirement.")
        require(identity(vm) == "stopped", "Retirement requires the verified, stopped collector.")
        keep(control, intent, (digest(confirmation) + "\n").encode())
        op, _ = check_operation(boat("delete", "--yes", "--json", vm), vm)
        keep(control, authorization + ".operation", op.encode())
    else:
        op = ack.decode("ascii")
        require(re.fullmatch("bdop_[A-Za-z0-9]+", op), "Invalid saved deletion operation.")
    deadline = time.monotonic() + 180
    while time.monotonic() < deadline:
        _, status = check_operation(boat("deletion", "status", "--json", op), vm, op)
        if status == "completed":
            keep(control, authorization + ".completed", encoded({"vm": vm, "operation": op, "confirmationSha256": digest(confirmation)}))
            return
        require(status in ("pending", "processing"), "Collector deletion operation requires inspection.")
        time.sleep(4)
    raise ArchiveError("Collector deletion is pending. Its operation ID was retained.")


def archive(control, fd):
    if WINDOW == DEC03 and not archive_due():
        return
    binding = local(control, "vm-id", 100)
    require(binding is not None and re.fullmatch(rb"bx_[A-Za-z0-9]+\n?", binding), "Invalid VM binding.")
    vm = binding.decode().strip()
    authorization = f"retire-{vm}-{WINDOW}"
    confirmed = local(fd, "confirmation.json", 8192)
    permit = local(control, authorization, 65)
    if confirmed is not None:
        if permit is None:
            return
        ack = local(control, authorization + ".operation", 128)
        completed = local(control, authorization + ".completed", 1024)
        if completed is not None:
            require(ack is not None and re.fullmatch(rb"bdop_[A-Za-z0-9]+", ack) and
                    completed == encoded({"vm": vm, "operation": ack.decode(), "confirmationSha256": digest(confirmed)}),
                    "Invalid collector retirement acknowledgement.")
            return
        require(permit == (digest(confirmed) + "\n").encode(), "Retirement confirmation digest mismatch.")
        require(confirmed == evidence(fd, vm, False), "Local archive confirmation mismatch.")
        if ack:
            retire(control, fd, vm, confirmed, authorization)
            return
        require(local(control, authorization + ".submitted", 65) is None,
                "Delete acknowledgement lost. Locate the original operation; deletion will not be reissued.")
    for kind in KINDS:
        marker = local(control, f"{vm}-{WINDOW}-{kind}.verified", 64)
        if marker != b"durableHours=48 final=verified\n":
            require(time.time() < EXPIRES, "Final markers missing after source expiry. Preserve the stopped collector.")
            return
    phase = identity(vm)
    try:
        if phase == "stopping":
            stop(vm)
            phase = "stopped"
        require(phase == "stopped", "Archive requires the dedicated stopped collector.")
        ttl = min(1200, ARCHIVE_END - int(time.time())) if WINDOW == DEC03 else 1200
        require(ttl > 0, "The archive schedule expired. Preserve the stopped collector.")
        boat("resume", "--no-env", "--ttl", str(ttl), "--json", vm, timeout=150, reply=False)
        # A resumed machine can briefly report its host policy as pending.
        # No evidence command may run until an active host confirms enforcement.
        deadline = time.monotonic() + 60
        while time.monotonic() < deadline:
            try:
                if identity(vm) in ("idle", "running"):
                    break
            except ArchiveError:
                pass
            time.sleep(2)
        else:
            raise ArchiveError("The resumed collector did not confirm its private network policy.")
        receipt = evidence(fd, vm, True)
        require(receipt == evidence(fd, vm, False), "Local post-extraction verification failed.")
        require(remote(vm, REMOTE_VERIFY) == json.loads(receipt)["manifestSha256"],
                "Independent collector readback disagrees with the retained manifests.")
    finally:
        blocked = signal.pthread_sigmask(signal.SIG_BLOCK, {signal.SIGINT, signal.SIGTERM, signal.SIGHUP})
        try:
            stop(vm)
        finally:
            signal.pthread_sigmask(signal.SIG_SETMASK, blocked)
    keep(fd, "confirmation.json", receipt)
    if local(control, authorization, 65) is not None:
        retire(control, fd, vm, receipt, authorization)


def interrupted(*_):
    raise ArchiveError("Collector archive interrupted.")


def archive_due():
    return DEC03 // 1000 + 48 * 3600 + 35 * 60 <= time.time() < ARCHIVE_END


if __name__ == "__main__":
    os.umask(0o077)
    for sig in (signal.SIGTERM, signal.SIGHUP):
        signal.signal(sig, interrupted)
    try:
        if WINDOW == DEC03 and not archive_due():
            sys.exit(0)
        control_name = "junkyard-observations-dec03" if WINDOW == DEC03 else "junkyard-observations"
        with directory((".local", "state", control_name)) as control:
            lock = os.open("wake.lock", os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW | os.O_NONBLOCK, 0o600, dir_fd=control)
            with os.fdopen(lock, "rb") as held:
                require(stat.S_ISREG(os.fstat(lock).st_mode) and os.fstat(lock).st_uid == os.getuid() and
                        stat.S_IMODE(os.fstat(lock).st_mode) == 0o600, "Unsafe observation VM lock.")
                fcntl.flock(held, fcntl.LOCK_EX)
                with directory((".cache", "junkyard-index", "rewrite-oracles", f"boat-observations-{WINDOW}"), True) as fd:
                    archive(control, fd)
    except ArchiveError as exc:
        sys.exit(str(exc))
    except (OSError, ValueError, KeyError, TypeError, AttributeError, subprocess.SubprocessError, zlib.error):
        sys.exit("Archive failed filesystem, transport, or evidence verification. Preserve the snapshot and inspect the control state.")
