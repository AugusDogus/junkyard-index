"""Prepare on Boat and operate a verified Stricker release from its private state directory."""

import argparse
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import sys


CLOUD = Path(__file__).resolve().parents[1]
EDGE = CLOUD.parents[2]
ROOT = EDGE.parent
STATE = Path.home() / ".local/state/junkyard-index/stricker-canary"
PROFILE = "junkyard-index-rewrite"
STAGE = "stricker-canary"


def require(condition, message):
    if not condition:
        raise ValueError(message)


def sha(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def hex_string(value, length):
    return isinstance(value, str) and re.fullmatch(f"[0-9a-f]{{{length}}}", value)


def git(*args):
    return subprocess.check_output(["git", "-C", ROOT, *args], text=True).strip()


def release_metadata(directory, revision):
    require(hex_string(revision, 40), "Expected the 40-character source commit from git archive.")
    digest = (directory / "stricker.oci.tar.digest").read_text().strip()
    require(re.fullmatch("sha256:[0-9a-f]{64}", digest), "Invalid OCI manifest digest.")
    return dict(
        stage=STAGE,
        revision=revision,
        worker=sha(directory / "main.js"),
        archive=sha(directory / "stricker.oci.tar"),
        image=digest,
    )


def read_release(directory, pin):
    require(hex_string(pin, 64), "Supply the SHA-256 printed by the trusted Boat build.")
    raw = (directory / "release.json").read_bytes()
    require(hashlib.sha256(raw).hexdigest() == pin, "The release manifest differs from its pin.")
    release = json.loads(raw)
    revision = git("rev-parse", "HEAD")
    require(release == release_metadata(directory, revision),
            "Release revision, stage, image digest, archive or Worker differs from this checkout.")
    require(not git("status", "--porcelain", "--untracked-files=normal", "--", "edge"),
            "Use a clean reviewed edge checkout for the release.")
    return release


def operate(action, directory, pin):
    release = read_release(directory, pin)
    if action == "verify":
        print(f"Verified {release['revision']} with image {release['image']}.")
        return
    STATE.mkdir(mode=0o700, parents=True, exist_ok=True)
    require(STATE == STATE.resolve() and STATE.stat().st_uid == os.getuid()
            and STATE.stat().st_mode & 0o077 == 0,
            "Use a private, owner-only Stricker state directory.")
    with (STATE / "operation.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        marker = STATE / "release.sha256"
        if marker.exists():
            require(marker.read_text().strip() == pin,
                    "This state belongs to another release. Recover its verified artifacts first.")
        else:
            require(action not in ("destroy", "unpublish") and not (STATE / ".alchemy/state").exists(),
                    "No release pin owns this state. Restore the matching state and release pin.")
            # Pin before a mutation so partial deployments can use the same state to recover.
            with marker.open("x") as stream:
                stream.write(pin + "\n")
        if action in ("publish", "unpublish"):
            command = ["bash", EDGE / "packages/crawlers/canary/publish-image.sh"]
            if action == "unpublish":
                stage = STATE / ".alchemy/state/junkyard-index-rewrite" / STAGE
                require(not stage.exists(), "Destroy the Stricker stage before removing its image.")
                command.append("--delete")
            else:
                command.append(directory / "stricker.oci.tar")
            subprocess.run([*command, release["image"]], check=True, pass_fds=(lock.fileno(),))
            return
        environment = dict(os.environ, STRICKER_PREBUILT_DIR=str(directory),
                           STRICKER_WORKER_SHA256=release["worker"],
                           STRICKER_IMAGE_DIGEST=release["image"],
                           STRICKER_ALCHEMY_DIR=str(STATE / ".alchemy"))
        cli = CLOUD / "node_modules/alchemy/bin/cli.js"
        require(cli.is_file(), "Link the existing frozen cloud dependencies before planning.")
        command = ["bun", str(cli), action, "--config", str(CLOUD / "alchemy.run.ts"),
                   "--stage", STAGE, "--profile", PROFILE]
        if action in ("deploy", "destroy"):
            command.append("--yes")
        subprocess.run(command, cwd=STATE, env=environment, check=True, pass_fds=(lock.fileno(),))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=("seal", "verify", "publish", "plan", "deploy", "destroy", "unpublish"))
    parser.add_argument("directory", type=Path)
    parser.add_argument("pin", help="source commit for seal, otherwise the release manifest SHA-256")
    args = parser.parse_args()
    directory = args.directory.resolve(strict=True)
    if args.action == "seal":
        metadata = release_metadata(directory, args.pin)
        manifest = directory / "release.json"
        with manifest.open("x") as out:
            out.write(json.dumps(metadata, sort_keys=True, indent=2) + "\n")
        print(sha(manifest))
    else:
        operate(args.action, directory, args.pin)


if __name__ == "__main__":
    os.umask(0o077)
    try:
        main()
    except (OSError, ValueError, subprocess.CalledProcessError) as error:
        sys.exit(str(error))
