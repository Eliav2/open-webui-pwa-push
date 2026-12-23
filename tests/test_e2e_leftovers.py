"""What an e2e run leaves on the disk: the stack's run folder (e2e/stack.sh down) and the Chrome profiles.

No Docker and no Chrome here: `docker` and `systemctl` are stand-ins on PATH, the profiles are plain folders.
"""
import os
import pathlib
import subprocess
import sys

import pytest

E2E = pathlib.Path(__file__).resolve().parent.parent / "e2e"
STACK = E2E / "stack.sh"
MARK = ".web-push-e2e-run"
REFUSED = 1
# `docker run ... -v <folder>:/data ...` empties the folder, as the real one does; every call is written down.
DOCKER = """#!/usr/bin/env bash
echo "$*" >> "$CALLS"
case $1 in
  logs) echo "a line of Open WebUI's log" ;;
  run) for a in "$@"; do case $a in *:/data) find "${a%:/data}" -mindepth 1 -delete ;; esac; done ;;
esac
"""


@pytest.fixture
def stack(tmp_path):
    """down(folder, result...) with stand-ins for docker and systemctl; its calls are in .calls."""
    bin_ = tmp_path / "bin"
    bin_.mkdir()
    for name, text in (("docker", DOCKER), ("systemctl", "#!/bin/sh\n")):
        (bin_ / name).write_text(text)
        (bin_ / name).chmod(0o755)
    calls = tmp_path / "calls"
    calls.touch()

    def down(run, *result, name="one"):
        env = dict(os.environ, PATH=f"{bin_}:{os.environ['PATH']}", CALLS=str(calls), E2E_NAME=name)
        return subprocess.run([str(STACK), "down", str(run), *result], env=env, capture_output=True, text=True)
    down.calls = calls
    return down


def run_folder(path, name="one"):
    """A run folder as `up` leaves it."""
    (path / "data" / "cache").mkdir(parents=True)
    (path / "data" / "webui.db").write_text("db")
    (path / "wrangler.log").write_text("the Worker's log")
    (path / MARK).write_text(f"{name}\nan-image\n")
    return path


def test_a_green_run_leaves_its_logs_and_no_data(stack, tmp_path):
    run = run_folder(tmp_path / "run")
    done = stack(run, "passed")
    assert done.returncode == 0, done.stderr
    assert not (run / "data").exists()
    assert (run / "wrangler.log").read_text() == "the Worker's log"
    assert "Open WebUI's log" in (run / "owui.log").read_text()


@pytest.mark.parametrize("result", [("failed",), ()], ids=["failed", "not said"])
def test_the_data_stays_unless_the_run_is_said_to_have_passed(stack, tmp_path, result):
    run = run_folder(tmp_path / "run")
    done = stack(run, *result)
    assert done.returncode == 0, done.stderr
    assert (run / "data" / "webui.db").exists()
    assert "Open WebUI's log" in (run / "owui.log").read_text()


def test_an_unknown_result_stops_nothing_and_removes_nothing(stack, tmp_path):
    run = run_folder(tmp_path / "run")
    assert stack(run, "green").returncode == REFUSED
    assert (run / "data" / "webui.db").exists()
    assert stack.calls.read_text() == ""


def test_a_folder_up_did_not_make_is_never_emptied(stack, tmp_path):
    other = run_folder(tmp_path / "other")
    (other / MARK).unlink()
    done = stack(other, "passed")
    assert done.returncode == REFUSED and "not a run folder" in done.stderr
    assert (other / "data" / "webui.db").exists()


def test_another_stacks_run_folder_is_never_emptied(stack, tmp_path):
    run = run_folder(tmp_path / "run", name="two")
    assert stack(run, "passed", name="one").returncode == REFUSED
    assert (run / "data" / "webui.db").exists()


def test_a_data_link_to_somewhere_else_is_not_followed(stack, tmp_path):
    run = run_folder(tmp_path / "run")
    (run / "data").rename(tmp_path / "elsewhere")
    (run / "data").symlink_to(tmp_path / "elsewhere")
    assert stack(run, "passed").returncode == REFUSED
    assert (tmp_path / "elsewhere" / "webui.db").exists()


PROFILE_RUN = """
import sys
sys.path.insert(0, {e2e!r})
import profiles

def test_it():
    own = profiles.new_profile()
    open(own + "/Preferences", "w").close()
    print("own=" + own)
    assert {passes}
"""


@pytest.mark.parametrize("passes", [True, False])
@pytest.mark.parametrize("keep", [None, "1"])
def test_a_runs_own_profiles_go_at_its_end_unless_kept(tmp_path, passes, keep):
    temp = tmp_path / "temp"
    given = temp / "webpush-e2e-given"   # one the run did not make, with the same kind of name
    given.mkdir(parents=True)
    test = tmp_path / "test_profile_run.py"
    test.write_text(PROFILE_RUN.format(e2e=str(E2E), passes=passes))
    env = dict(os.environ, TMPDIR=str(temp))
    env.pop("E2E_KEEP_PROFILES", None)
    if keep:
        env["E2E_KEEP_PROFILES"] = keep
    done = subprocess.run([sys.executable, "-m", "pytest", "-q", "-s", "-p", "no:cacheprovider", str(test)],
                          cwd=tmp_path, env=env, capture_output=True, text=True)
    assert (done.returncode == 0) == passes, done.stdout + done.stderr
    own = [line.split("own=")[1] for line in done.stdout.splitlines() if "own=" in line]
    assert own, done.stdout + done.stderr
    assert os.path.exists(own[0]) == bool(keep)
    assert given.exists()


def test_every_profile_of_the_e2e_tests_comes_from_the_one_helper():
    made_here = [f.name for f in E2E.glob("*.py") if f.name != "profiles.py" and "mkdtemp(" in f.read_text()]
    assert made_here == []
