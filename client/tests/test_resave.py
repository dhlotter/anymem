#!/usr/bin/env python3
"""Runnable check for the resave script and offline.rewrite. No network."""
from __future__ import annotations

import io
import os
import sys
import tempfile
from contextlib import redirect_stderr, redirect_stdout
from pathlib import Path
from types import SimpleNamespace

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
os.environ["ANYMEM_CACHE_DIR"] = tempfile.mkdtemp()
os.environ["ANYMEM_CONFIG_DIR"] = tempfile.mkdtemp()
os.environ["ANYMEM_URL"] = "https://one.example"
os.environ["ANYMEM_TOKEN"] = "test"
from hm import api, config, offline  # noqa: E402
from hm.commands import resave  # noqa: E402

real_request = api.request
failures = []


def check(name, cond):
    print(("PASS " if cond else "FAIL ") + name)
    if not cond:
        failures.append(name)


def run(dry=False):
    out, err = io.StringIO(), io.StringIO()
    with redirect_stdout(out), redirect_stderr(err):
        rc = resave.run(SimpleNamespace(dry_run=dry))
    return rc, out.getvalue(), err.getvalue()


check("nothing to resave is a clean exit", run()[0] == 0 and "nothing to resave" in run()[1])
offline.record_failure("capture", "network: timed out", {"name": "m1", "content": "---\nname: m1\n---\nbody one", "project": "proj-a",
                                                           "tags": ["auto-capture", "captured-by:codex", "session:1a2b3c4d", "status:draft"]})
offline.record_failure("capture", "HTTP 500", {"name": "m2", "content": "---\nname: m2\n---\nbody two"})
offline.record_failure("remember", "unrelated", {"name": "x"})
sent = []


def good(method, path, body=None, timeout=30, settings=None):
    sent.append((method, path, body))
    return {"ok": True}


api.request = good
rc, out, _ = run(dry=True)
check("dry run lists and sends nothing", rc == 0 and "m1" in out and "m2" in out and sent == [])
rc, out, _ = run()
check("resave posts each capture, with its project", rc == 0 and len(sent) == 2
      and sent[0][2]["project"] == "proj-a" and "project" not in sent[1][2])
check("resave saves active: no draft tag", all("status:draft" not in b["tags"] for _, _, b in sent))
check("resave keeps the origin tags of the source memory", sent[0][2]["tags"] == ["auto-capture", "captured-by:codex", "session:1a2b3c4d"])
check("a failure recorded without tags still resaves with auto-capture only", sent[1][2]["tags"] == ["auto-capture"])
check("only the unrelated failure is left afterwards", [f["kind"] for f in offline.failures()] == ["remember"])
offline.record_failure("capture", "again", {"name": "m3", "content": "---\nname: m3\n---\nb"})


def bad(method, path, body=None, timeout=30, settings=None):
    raise api.NetworkError("unreachable")


api.request = bad
rc, out, err = run()
check("a capture that still fails is kept and reported, exit 1", rc == 1 and "m3" in err and len(offline.failures()) == 2)
offline.record_failure("capture", "HTTP 422", {"name": "m4", "content": "---\nname: m4\n---\nbody four"})
offline.record_failure("capture", "HTTP 500", {"name": "m5", "content": "---\nname: m5\n---\nbody five"})


def refused(method, path, body=None, timeout=30, settings=None):
    if "body four" in body["content"]:
        raise api.ApiError(422, "refused", {"reason": "a screen refused it"})
    raise api.ApiError(500, "server down")


api.request = refused
rc, out, err = run()
check("a 422 is refused for good: dropped and said once, not kept", "dropped: m4 (refused, a screen refused it)" in err and "m4" not in " ".join(f["payload"].get("name", "") for f in offline.failures()))
check("another HTTP error is kept and reported, with the status", "still failing: m5 (HTTP 500: server down)" in err and "m5" in " ".join(f["payload"].get("name", "") for f in offline.failures()))
check("the kept captures are the ones still failing, and the exit is 1", rc == 1 and sorted(f["payload"]["name"] for f in offline.failures() if f["kind"] == "capture") == ["m3", "m5"])
offline.rewrite([])
check("rewrite with nothing removes the file", offline.failures() == [])

offline.record_failure("capture", "x", {"name": "w1", "content": "---\nname: w1\n---\nb"}, url="https://one.example")
os.environ["ANYMEM_URL"] = "https://two.example"
sent.clear()
api.request = good
rc, out, err = run()
check("a save meant for another Worker is held, not sent", rc == 1 and sent == [] and "held: w1" in err and len(offline.failures()) == 1)
os.environ["ANYMEM_URL"] = "https://ONE.example/"
rc, out, _ = run()
check("it is sent once that Worker is configured again, however its host is written", rc == 0 and len(sent) == 1 and offline.failures() == [])
offline.rewrite([{"ts": 1, "kind": "capture", "reason": "x", "payload": {"name": "old", "content": "b"}}])
os.environ["ANYMEM_URL"] = "https://two.example"
rc, out, _ = run()
check("a record from an earlier release, with no address, is still sent", rc == 0 and len(sent) == 2)
os.environ["ANYMEM_URL"] = "https://one.example"

check("an address that cannot be read matches nothing", not offline.same_worker("https://one.example", "https://[bad"))
for other in ("https://one.example/?to=b", "https://one.example/#b", "https://one.example?", "https://one.example#", "https://one.example/B"):
    check("%s is another address" % other, not offline.same_worker("https://one.example", other))
# the settings change while the resave runs: every save still goes to the Worker that was checked
offline.clear()
for n in ("s1", "s2"):
    offline.record_failure("capture", "x", {"name": n, "content": n}, url="https://one.example")
went = []


def moving(method, path, body=None, timeout=30, settings=None):
    went.append((settings or config.load()).url)
    os.environ["ANYMEM_URL"] = "https://two.example"
    return {"ok": True}


api.request = moving
run()
check("a change of address during the run moves no save", went == ["https://one.example"] * 2)
os.environ["ANYMEM_URL"] = "https://one.example"


# a refused login can change the configured address before the failure is recorded: the error names the one that was used
real_bytes = api.request_bytes
for error in (api.ApiError(401, "bad token"), api.NetworkError("timed out")):
    used = []

    def failing(method, path, body=None, timeout=30, settings=None):
        used.append(settings.url)
        os.environ["ANYMEM_URL"] = "https://two.example"
        raise error

    api.request_bytes = failing
    try:
        real_request("POST", "/capture", {"content": "x"})
    except type(error) as e:
        used.append(e.url)
    check("a failed request names the Worker it was sent to (%s)" % type(error).__name__, used == ["https://one.example"] * 2)
    os.environ["ANYMEM_URL"] = "https://one.example"
api.request_bytes = real_bytes


def answer(status):
    """Every write gets this HTTP status. Returns the function and the list of bodies it was sent."""
    calls = []

    def fn(method, path, body=None, timeout=30, settings=None):
        calls.append(body)
        raise api.ApiError(status, "refused", {"reason": "refused"})
    return fn, calls


def three(prefix):
    offline.clear()
    for n in (1, 2, 3):
        offline.record_failure("capture", "x", {"name": "%s%d" % (prefix, n), "content": "---\nname: %s%d\n---\nb" % (prefix, n)})


for status in (400, 413):
    api.request, calls = answer(status)
    three("bad%d" % status)
    rc, out, err = run()
    check("a %d capture is dropped and said, never kept for a retry" % status, rc == 0 and len(calls) == 3 and offline.failures() == [] and "dropped: bad%d1" % status in err)
# a 400 from something in front of the Worker (a gateway, a size limit) has no Worker body, so the memory is kept
def bare(method, path, body=None, timeout=30, settings=None):
    raise api.ApiError(413, "too large", None)


api.request = bare
three("gateway")
rc, out, err = run()
check("a 413 with no Worker body is kept for another try, not dropped", rc == 1 and len(offline.failures()) == 3)
api.request, calls = answer(429)
three("slow")
rc, out, err = run()
check("a 429 stops the resave: one attempt, and the rest stay for the next run", rc == 1 and len(calls) == 1 and [f["payload"]["name"] for f in offline.failures()] == ["slow1", "slow2", "slow3"] and "limiting" in err)
api.request, calls = answer(401)
three("login")
rc, out, err = run()
check("a refused token stops the resave and keeps every capture", rc == 1 and len(calls) == 1 and len(offline.failures()) == 3 and "login was refused" in err)
seen = []


def access(method, path, body=None, timeout=30, settings=None):
    seen.append(body)
    raise api.ApiError(403, "forbidden", None)


api.request = access
three("access")
rc, out, err = run()
check("a 403 from Cloudflare Access stops the resave too", rc == 1 and len(seen) == 1 and len(offline.failures()) == 3)
api.request, calls = answer(403)
three("one")
run()
check("a 403 the Worker gave for one capture does not stop the others", len(calls) == 3 and len(offline.failures()) == 3)
api.request, calls = answer(500)
three("flaky")
rc, out, err = run()
check("a 500 is kept and the resave goes on to the next capture", rc == 1 and len(calls) == 3 and len(offline.failures()) == 3)
offline.clear()
print("ok" if not failures else f"{len(failures)} failed")
sys.exit(1 if failures else 0)
