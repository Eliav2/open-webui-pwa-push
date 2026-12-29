import os
import signal
import threading
import time

import pytest

# A test that hangs in a call without a time limit of its own (Playwright's evaluate, set_offline) would hold the whole run:
# after this long its state is printed and its Chrome is killed, so the call fails where it is and the next test runs.
# A limit for the runner, never one a test is expected to reach.
TEST_LIMIT_S = int(os.environ.get("E2E_TEST_LIMIT_S", "300"))
TICKS = os.sysconf("SC_CLK_TCK")


# Each phase's report on the test item (rep_setup, rep_call, rep_teardown), so a fixture's
# teardown can tell whether the test failed.
@pytest.hookimpl(hookwrapper=True)
def pytest_runtest_makereport(item, call):
    outcome = yield
    rep = outcome.get_result()
    setattr(item, "rep_" + rep.when, rep)


# pytest prints a failure at the end of the run, which a CI job cancelled at its time limit never reaches: printed here when it
# happens too. The error at once, what the test and its fixtures printed (page_trace among it) once its teardown is through.
@pytest.hookimpl(trylast=True)
def pytest_runtest_logreport(report):
    if report.failed:
        FAILED.add(report.nodeid)
        say_now(f"FAILED NOW {report.nodeid} ({report.when})", report.longreprtext)
    if report.when == "teardown" and report.nodeid in FAILED:
        FAILED.discard(report.nodeid)
        for title, text in report.sections:
            say_now(title, text)


FAILED = set()


def say_now(title, text):
    print(f"\n--- {title}\n{text}", flush=True)   # pytest captures nothing while it hands out a report


def our_chromes():
    """Every Chrome process under this test run: pid -> (its parent, its age and CPU time in seconds, state, type)."""
    procs = {}
    with open("/proc/uptime") as f:
        up = float(f.read().split()[0])
    for pid in filter(str.isdigit, os.listdir("/proc")):
        try:
            with open(f"/proc/{pid}/stat") as f:
                fields = f.read().rsplit(")", 1)[1].split()
            with open(f"/proc/{pid}/cmdline") as f:
                args = f.read().replace("\0", " ")
        except OSError:
            continue   # gone meanwhile
        kind = next((a for flag in ("--utility-sub-type=", "--type=") for a in args.split() if a.startswith(flag)), "browser")
        procs[int(pid)] = (int(fields[1]), up - int(fields[19]) / TICKS, (int(fields[11]) + int(fields[12])) / TICKS,
                           fields[0], kind, "chrom" in args.split(" ")[0])
    def ours(pid):
        while pid in procs:
            if pid == os.getpid():
                return True
            pid = procs[pid][0]
        return False
    return {pid: p[:5] for pid, p in procs.items() if p[5] and ours(pid)}


@pytest.fixture(autouse=True)
def hard_limit(request):
    started = time.time()

    def over():
        chromes = our_chromes()
        print(f"--- HARD LIMIT: {request.node.name} ran {TEST_LIMIT_S} s; its Chrome is killed. Its processes:")
        for pid, (parent, age, cpu, state, kind) in sorted(chromes.items()):
            print(f"{pid} parent={parent} age={age:.0f}s cpu={cpu:.0f}s {state} {kind}")
        browsers = {pid: p for pid, p in chromes.items() if p[4] == "browser" and p[0] not in chromes}
        # The Chrome this test started; the one the tests share only when it has none of its own.
        own = [pid for pid, p in browsers.items() if p[1] <= time.time() - started]
        for pid in own or browsers:
            os.kill(pid, signal.SIGKILL)

    timer = threading.Timer(TEST_LIMIT_S, over)
    timer.daemon = True
    timer.start()
    yield
    timer.cancel()
