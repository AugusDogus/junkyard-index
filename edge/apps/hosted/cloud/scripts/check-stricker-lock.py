"""Exercise the release lock and pinned native CLI using only synthetic, local state."""

import os
import select
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path


CLOUD = Path(__file__).resolve().parents[1]
STAGE = "stricker-canary"


def check(scratch):
    root = scratch / "repo"
    cloud = root / "edge/apps/hosted/cloud"
    home = scratch / "home"
    home.mkdir()
    state = home / ".local/state/junkyard-index" / STAGE
    release = scratch / "artifact"
    release.mkdir()
    script = cloud / "scripts/stricker-release.py"
    script.parent.mkdir(parents=True)
    shutil.copyfile(CLOUD / "scripts" / script.name, script)
    (root / ".gitignore").write_text("node_modules/\n.alchemy/\n")
    (cloud / "node_modules").symlink_to(CLOUD / "node_modules", target_is_directory=True)
    # Both the substitute stack and the sentinel below are generated for this test.
    # No existing release, state or credentials are read.
    config = cloud / "alchemy.run.ts"
    config.write_text(
        'import * as Alchemy from "alchemy";\n'
        'import { Effect, Layer } from "effect";\n'
        'export default Alchemy.Stack("local-canary-proof", '
        '{providers:Layer.empty,state:Alchemy.localState()}, '
        'Effect.succeed({marker:"native-output"}));\n'
    )
    project_state = cloud / ".alchemy/state/local-canary-proof"
    origin_state = project_state / "parallel-stage"
    origin_state.mkdir(parents=True)
    sentinel = origin_state / "sentinel"
    sentinel.write_text("untouched")

    env = {
        "PATH": os.environ["PATH"],
        "HOME": str(home),
        "ALCHEMY_HOME": str(home / ".alchemy"),
        "ALCHEMY_TELEMETRY_DISABLED": "1",
        "CI": "1",
    }

    def git(*args):
        return subprocess.check_output(["git", "-C", root, *args], env=env, text=True).strip()

    git("init", "-q")
    git("add", ".")
    git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid",
        "commit", "-qm", "Synthetic local canary")
    for name, body in [("main.js", "fixture worker"), ("stricker.oci.tar", "fixture archive"),
                       ("stricker.oci.tar.digest", "sha256:" + "1" * 64)]:
        (release / name).write_text(body)

    def command(action, pin):
        return [sys.executable, script, action, release, pin]

    pin = subprocess.check_output(command("seal", git("rev-parse", "HEAD")), env=env,
                                  text=True).strip()
    def reject(action, candidate, message):
        result = subprocess.run(command(action, candidate), env=env, capture_output=True, text=True)
        assert result.returncode != 0 and message in result.stderr, result

    reject("verify", "f" * 64, "manifest differs")
    (release / "main.js").write_text("corrupt worker")
    reject("verify", pin, "differs from this checkout")
    (release / "main.js").write_text("fixture worker")
    with config.open("a") as changed:
        changed.write("// edited before apply\n")
    reject("verify", pin, "clean reviewed edge checkout")
    git("add", config)
    git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid",
        "commit", "-qm", "Another source revision")
    reject("verify", pin, "differs from this checkout")
    git("switch", "--detach", "HEAD~")
    fake = scratch / "bin"
    fake.mkdir()
    # The synthetic child survives a killed coordinator. Its pipe makes the
    # contention deterministic and lets the check observe when the child exits.
    bun = fake / "bun"
    plan_args = ["plan", "--config", str(config), "--stage", STAGE,
                 "--profile", "junkyard-index-rewrite"]
    bun.write_text(f"#!{sys.executable}\nimport os,sys\n"
                   "from pathlib import Path\n"
                   "assert Path.cwd() == Path.home()/'.local/state/junkyard-index/stricker-canary'\n"
                   "assert Path(sys.argv[1]).is_absolute() and Path(sys.argv[1]).name == 'cli.js'\n"
                   "assert Path(os.environ['STRICKER_ALCHEMY_DIR']) == Path.cwd()/'.alchemy'\n"
                   f"assert sys.argv[2:] == {plan_args!r}\n"
                   "print('lock held',flush=True)\nsys.stdin.readline()\n")
    bun.chmod(0o700)
    lock_env = {**env, "PATH": str(fake) + os.pathsep + env["PATH"]}

    def assert_busy():
        competing = subprocess.run(command("destroy", pin), env=lock_env, capture_output=True,
                                   timeout=10, text=True)
        assert competing.returncode != 0 and "temporarily unavailable" in competing.stderr, competing

    owner = subprocess.Popen(command("plan", pin), env=lock_env, stdin=subprocess.PIPE,
                             stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    try:
        if not select.select([owner.stdout], [], [], 15)[0] or owner.stdout.readline() != b"lock held\n":
            raise RuntimeError("The synthetic native process did not acquire the operation lock")
        assert_busy()
        owner.kill()
        owner.wait(timeout=10)
        assert_busy()
        owner.stdin.close()
        assert select.select([owner.stdout], [], [], 10)[0] and owner.stdout.read() == b""
    finally:
        if owner.poll() is None:
            owner.kill()
        owner.stdin.close()
        owner.wait(timeout=10)

    def native(action):
        result = subprocess.run(command(action, pin), env=env, capture_output=True, timeout=90,
                                text=True)
        if result.returncode:
            raise RuntimeError(f"Synthetic native {action} failed: {result.stderr}\n{result.stdout}")

    native("plan")
    native("deploy")
    stage_directory = state / ".alchemy/state/local-canary-proof" / STAGE
    output = stage_directory / "__stack_output__.json"
    assert "native-output" in output.read_text()
    native("destroy")
    assert not stage_directory.exists()
    assert list(project_state.iterdir()) == [origin_state]
    assert sentinel.read_text() == "untouched" and list(origin_state.iterdir()) == [sentinel]
    print("Stricker operation lock: 2 competing commands rejected. Native plan, deploy and destroy passed.")


if __name__ == "__main__":
    with tempfile.TemporaryDirectory(prefix="stricker-lock-") as workspace:
        check(Path(workspace))
