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
