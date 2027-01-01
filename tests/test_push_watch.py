"""--watch polls repeatedly (instant pushes); a failing poll doesn't stop it; no new events -> no state write."""
import os, sys, types
sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "tools", "push"))
import pushnewpost as p

def test_watch_polls_and_survives_errors(monkeypatch):
    calls = []
    def once(a):
        calls.append(1)
        if len(calls) == 1: raise RuntimeError("blip")
    monkeypatch.setattr(p, "once", once)
    monkeypatch.setattr(p, "quiet", lambda now: False)
    monkeypatch.setattr(p.time, "sleep", lambda s: None)
    t = iter(range(0, 1000, 10))
    monkeypatch.setattr(p.time, "time", lambda: next(t))
    assert p.main(["--watch", "60", "--every", "20"]) == 0
    assert len(calls) >= 2

def test_idle_poll_skips_users_and_save(monkeypatch):
    saved, got = [], []
    cur = {"posts": "2026-12-18T00:00:00Z", "replies": "2026-12-18T00:00:00Z", "marks": "2026-12-18T00:00:00Z"}
    monkeypatch.setattr(p, "have_sa", lambda: True)
    monkeypatch.setattr(p, "access_token", lambda: "t")
    monkeypatch.setattr(p, "load_state", lambda tok: {"cursors": dict(cur), "sent": []})
    monkeypatch.setattr(p, "_since", lambda *a, **k: [])
    monkeypatch.setattr(p, "_since_users", lambda tok: got.append(1) or [])
    monkeypatch.setattr(p, "save_state", lambda tok, st: saved.append(st))
    p.main(["--now", "2026-12-18T12:00:00-08:00"])
    assert saved == [] and got == []

def test_new_anon_post_author_not_alerted(monkeypatch):
    """Live bug 12-19: a new anon post skipped the postAuthors lookup, so its author got her own alert."""
    docs = {"postAuthors/p1": {"uid": "A"}}
    monkeypatch.setattr(p, "_get", lambda tok, path: docs.get(path))
    monkeypatch.setattr(p, "_since", lambda tok, group, *a, **k:
                        [("posts/p1", {"title": "t", "anon": True, "createdAt": "2026-12-19T15:00:26Z"})] if group == "posts" else [])
    users = {"A": {"fcmTokens": ["a"], "notifyNewPosts": True}, "B": {"fcmTokens": ["b"], "notifyNewPosts": True}}
    monkeypatch.setattr(p, "_since_users", lambda tok: [(f"users/{u}", d) for u, d in users.items()])
    z = "2026-12-19T00:00:00Z"
    data, _ = p.fetch_live("t", {"posts": z, "replies": z, "marks": z})
    msgs, _ = p.plan(data, set(), p.dt.datetime(2026, 12, 19, 12, tzinfo=p.PT))
    assert [m["uid"] for m in msgs] == ["B"]

def _live(monkeypatch, users, save=None):
    """once() against a fake Firestore/FCM; returns the list of (token, message) pushed."""
    pushed, state = [], {"cursors": {"posts": "2026-12-19T00:00:00Z", "replies": "2026-12-19T00:00:00Z", "marks": "x"}, "sent": []}
    monkeypatch.setattr(p, "have_sa", lambda: True)
    monkeypatch.setattr(p, "access_token", lambda: "t")
    monkeypatch.setattr(p, "load_state", lambda tok: p.json.loads(p.json.dumps(state)))
    monkeypatch.setattr(p, "save_state", save or (lambda tok, st: state.update(p.json.loads(p.json.dumps(st)))))
    monkeypatch.setattr(p, "_since", lambda tok, group, *a, **k:
                        [("posts/p1", {"title": "t", "uid": "A", "createdAt": "2026-12-19T15:00:26Z"})] if group == "posts" else [])
    monkeypatch.setattr(p, "_since_users", lambda tok: [(f"users/{u}", d) for u, d in users.items()])
    monkeypatch.setattr(p, "send", lambda tok, t, m: pushed.append((t, m)) or "ok")
    return pushed, state

NOON = ["--now", "2026-12-19T12:00:00-08:00"]
ON = {"notifyNewPosts": True}

def test_each_device_once_even_when_polled_again(monkeypatch):
    users = {"A": dict(ON, fcmTokens=["a"]), "B": dict(ON, fcmTokens=["b", "b"]), "C": dict(ON, fcmTokens=["b", "c"])}
    pushed, state = _live(monkeypatch, users)
    p.main(NOON); p.main(NOON)
    assert sorted(t for t, _ in pushed) == ["b", "c"]
    assert {m["tag"] for _, m in pushed} == {"post-p1"}
    assert [r["tag"] for r in state["log"]] == ["post-p1"] * 2 and "b" not in [r["device"] for r in state["log"]]

def test_second_sender_that_loses_the_save_sends_nothing(monkeypatch):
    def lost(tok, st): raise RuntimeError("FAILED_PRECONDITION")
    pushed, _ = _live(monkeypatch, {"B": dict(ON, fcmTokens=["b"])}, save=lost)
    try: p.main(NOON)
    except RuntimeError: pass
    assert pushed == []

def test_state_save_is_conditional_on_the_loaded_version(monkeypatch):
    got = []
    monkeypatch.setattr(p, "_req", lambda tok, url, body: got.append(body["writes"][0]["currentDocument"]) or {"writeResults": [{"updateTime": "v2"}]})
    st = {"sent": [], "_at": "v1"}
    p.save_state("t", st); p.save_state("t", {"sent": []})
    assert got == [{"updateTime": "v1"}, {"exists": False}] and st["_at"] == "v2"

def test_app_gets_an_address_of_its_own_per_alert(monkeypatch):
    """Killed in the background, the Android app drops a tap that only changes the #part of the address it has open."""
    got = []
    monkeypatch.setattr(p, "_req", lambda tok, url, body: got.append(body["message"]))
    for tag in ("post-p1", "reply:p1:r1", "reply:p1:r2"):
        p.send("t", "tok", {"title": "T", "body": "B", "url": "https://momsakhi.com/#q/p1", "tag": tag})
    app = [m["android"]["data"]["url"] for m in got]
    assert len({u.split("#")[0] for u in app}) == 3 and all(u.startswith("https://momsakhi.com/?n=") and u.endswith("#q/p1") for u in app)
    assert all(m["data"]["url"] == "https://momsakhi.com/#q/p1" for m in got)  # browsers: unchanged
    assert all(dict(m["android"]["data"], url="") == dict(m["data"], url="") for m in got)
