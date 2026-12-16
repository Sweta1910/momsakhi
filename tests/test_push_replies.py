"""Reply push: a mom with a token and no notifyReplies field (never touched the switch) must be notified."""
import os, sys
sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "tools", "push"))
import datetime as dt
import pushnewpost as p

NOW = dt.datetime(2026, 12, 16, 12, tzinfo=p.PT)

def run(author_user, anon=True):
    data = {"posts": {"p1": {"title": "t", "anon": anon}}, "postAuthors": {"p1": "A"},
            "users": {"A": author_user, "B": {"fcmTokens": ["tokB"]}},
            "replies": [{"post": "p1", "id": "r1", "uid": "B", "body": "hi"}], "marks": [], "new_posts": []}
    return p.plan(data, set(), NOW)[0]

def test_reply_to_anon_author_without_flag():
    m = run({"fcmTokens": ["tokA"], "notifyNewPosts": True})
    assert [x["uid"] for x in m] == ["A"] and m[0]["title"] == "A mom replied to your post"

def test_explicit_off_still_off():
    assert run({"fcmTokens": ["tokA"], "notifyReplies": False}) == []

def test_no_token_no_send():
    assert run({"notifyReplies": True}) == []
