"""The Chrome profiles an e2e run makes. They are removed when the run ends, also after a failure: about 25 MB each, one
for nearly every test. E2E_KEEP_PROFILES=1 keeps them and says where. A run killed outright (SIGKILL) leaves its own."""
import atexit
import os
import shutil
import tempfile

KEEP = os.environ.get("E2E_KEEP_PROFILES") == "1"
_made = []   # only what new_profile() made: a profile a caller brought is not ours to remove


def new_profile():
    """A new, empty profile folder of this run."""
    _made.append(tempfile.mkdtemp(prefix="webpush-e2e-"))
    return _made[-1]


# At the interpreter's exit: every fixture is torn down by then, so no Chrome of this run still writes to a profile. A test
# can open its profile again, and docs/screenshots.py uses these helpers without pytest.
@atexit.register
def _remove():
    for path in _made:
        if KEEP:
            print(f"kept profile: {path}")
            continue
        try:
            shutil.rmtree(path)
        except OSError as e:
            print(f"profile not removed: {path}: {e}")
