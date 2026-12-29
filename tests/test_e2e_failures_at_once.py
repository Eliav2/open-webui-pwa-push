"""e2e/conftest.py: a failure is in the output when it happens, not only at the end of the run (a cancelled CI job never gets there)."""
import pathlib
import subprocess
import sys

E2E = pathlib.Path(__file__).resolve().parent.parent / "e2e"
RUN = '''
import sys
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
    sys.__stdin__.readline()   # until the reader below has seen what it wants
'''
FAILED = "FAILED NOW"


def test_a_failure_is_printed_before_the_next_tests_end(tmp_path):
    (tmp_path / "conftest.py").write_text((E2E / "conftest.py").read_text())
    (tmp_path / "test_run.py").write_text(RUN)
    # A pipe, as in CI: what is not flushed is not there.
    run = subprocess.Popen([sys.executable, "-m", "pytest", "-q", "-p", "no:cacheprovider", "test_run.py"], cwd=tmp_path, text=True,
                           stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
    try:
        seen = ""
        while "printed after the test" not in seen:
            line = run.stdout.readline()
            assert line and " FAILURES " not in line, "only at the end:\n" + seen + line
            seen += line
        assert run.poll() is None
        assert seen.count(FAILED) == 1 and "test_run.py::test_fails" in seen
        assert "assert 'seen' == 'wanted'" in seen and "printed by the test" in seen
        rest = run.communicate("\n")[0]
    finally:
        run.kill()
        run.wait()
    assert FAILED not in rest and "nothing of a test that passed" not in seen + rest
    assert "1 failed, 2 passed" in rest
