"""A cancelled CI run must already have the error and the teardown trace in its output."""
import pathlib
import subprocess
import sys
import threading
import time

import pytest

E2E = pathlib.Path(__file__).resolve().parent.parent / "e2e"
STARTUP_S = 15
TRACE_S = 3
FINISH_S = 10
POLL_S = 0.02
FAILED = "FAILED NOW"
TRACE = "printed after the test"
SUMMARY = " FAILURES "
RUN = '''
from pathlib import Path
import time

import pytest

@pytest.fixture(autouse=True)
def trace():
    yield
    print("printed after the test")

def test_fails():
    print("printed by the test")
    assert "seen" == "wanted"

def test_passes():
    print("nothing of a test that passed")

def test_goes_on():
    # Independent of pytest's captured fd 0 and of the pipe under test.
    Path("waiting").touch()
    deadline = time.monotonic() + 10
    while not Path("release").exists():
        if time.monotonic() >= deadline:
            pytest.fail("parent did not release the last test")
        time.sleep(0.02)
'''


def test_a_failure_is_printed_before_the_next_tests_end(tmp_path):
    (tmp_path / "conftest.py").write_text((E2E / "conftest.py").read_text())
    (tmp_path / "test_run.py").write_text(RUN)
    waiting, release = tmp_path / "waiting", tmp_path / "release"
    lines = []
    trace_seen = threading.Event()

    # Drain the actual CI-style pipe. Never block the parent in readline if the hook regresses.
    def read_output(stream):
        for line in stream:
            lines.append(line)
            if TRACE in line:
                trace_seen.set()

    cmd = [sys.executable, "-m", "pytest", "-q", "-p", "no:cacheprovider", "test_run.py"]
    with subprocess.Popen(cmd, cwd=tmp_path, text=True, stdout=subprocess.PIPE, stderr=subprocess.STDOUT) as run:
        reader = threading.Thread(target=read_output, args=(run.stdout,), daemon=True)
        reader.start()
        try:
            deadline = time.monotonic() + STARTUP_S
            while not waiting.exists():
                assert run.poll() is None and time.monotonic() < deadline, "last test not reached:\n" + "".join(lines)
                time.sleep(POLL_S)
            assert trace_seen.wait(TRACE_S), "no teardown trace before release:\n" + "".join(lines)
            seen = "".join(lines)
            assert run.poll() is None and SUMMARY not in seen, seen
            assert seen.count(FAILED) == 1 and "test_run.py::test_fails" in seen
            assert "assert 'seen' == 'wanted'" in seen and "printed by the test" in seen
            release.touch()
            assert run.wait(timeout=FINISH_S) == pytest.ExitCode.TESTS_FAILED
        finally:
            if run.poll() is None:
                run.kill()
                run.wait(timeout=FINISH_S)
            reader.join(timeout=FINISH_S)
    assert not reader.is_alive()
    output = "".join(lines)
    assert output.count(FAILED) == 1 and "nothing of a test that passed" not in output
    assert "1 failed, 2 passed" in output
