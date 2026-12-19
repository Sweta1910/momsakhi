#!/usr/bin/env python3
"""MomSakhi push sender: new posts, and replies/reactions to a mom's own post.

Polls Firestore (project aangan-6a58c) with a service account, and sends FCM
HTTP v1 web pushes to opted-in moms:
  * new post      -> every user with notifyNewPosts=true, except the author
  * reply         -> the post's author, if notifyReplies=true and replier != author
  * hug/been      -> the post's author, if notifyReplies=true and reactor != author
At most one notification per (event, recipient): sent keys live in the
Firestore doc _push/state (only the service account can read it; rules deny all). Quiet hours 22:00-07:00 America/Los_Angeles: nothing is sent and the
cursor does not move, so held events go out after 7am (new posts collapse to
one "N new posts" message per mom).

Credential: env FIREBASE_SA_JSON (the service-account JSON itself; a GitHub
Actions secret), else the file at env FIREBASE_SA_PATH (default
firebase-sa.json in the cwd).
Runs from .github/workflows/push-sender.yml with --watch: polls every 20 s, so a
new post is pushed within ~20 s; the */5 schedule stays as the backup.

Usage:
  pushnewpost.py --dry                 read live Firestore, print plan, send nothing
  pushnewpost.py                       send for real (run from cron/launchd every 5 min)
  pushnewpost.py --dry --fixture F     plan from a JSON fixture (no credential needed)
  pushnewpost.py --dry --now ISO       pretend the time is ISO (quiet-hour checks)
"""
import argparse
import datetime as dt
import json
import os
import sys
import time
import urllib.error
import urllib.request
from zoneinfo import ZoneInfo

SA_PATH = os.environ.get("FIREBASE_SA_PATH", "firebase-sa.json")
STATE_DOC = "_push/state"
SENT_KEEP = 500
PROJECT = "aangan-6a58c"
SITE = "https://momsakhi.com/"
PT = ZoneInfo("America/Los_Angeles")
NOTIFY_REACTIONS = {"hug": "🤗 Hug", "been": "🙋🏽‍♀️ Been there"}
FS = f"https://firestore.googleapis.com/v1/projects/{PROJECT}/databases/(default)/documents"


def quiet(now):
    h = now.astimezone(PT).hour
    return h >= 22 or h < 7


def snippet(s, n=80):
    s = " ".join((s or "").split())
    return s if len(s) <= n else s[: n - 1] + "…"


# ---------------------------------------------------------------- pure planner
def plan(data, sent, now):
    """data: {posts:{id:{uid?,title,body,createdAt}}, postAuthors:{id:uid},
    replies:[{post,id,uid,body,createdAt}], marks:[{reactor,post,reply,r,at}],
    users:{uid:{fcmTokens,notifyNewPosts,notifyReplies}}}.
    Returns (messages, skipped) where messages = [{key,uid,title,body,url}]."""
    posts, users = data.get("posts", {}), data.get("users", {})
    authors = dict(data.get("postAuthors", {}))
    for pid, p in posts.items():
        if p.get("uid"):
            authors[pid] = p["uid"]
    out, skipped = [], []
    if quiet(now):
        return [], ["quiet hours (10pm-7am PT): holding everything"]

    def want(uid, flag):
        u = users.get(uid) or {}
        # notifyReplies is opt-out: moms who turned on push (a token) but never
        # touched the separate "Replies & reactions" switch have no such field and
        # used to be skipped, so replies never reached them. Only an explicit
        # false means off. notifyNewPosts stays strict opt-in.
        on = u.get(flag) is not False if flag == "notifyReplies" else bool(u.get(flag))
        return on and bool(u.get("fcmTokens"))

    # New posts, collapsed per recipient.
    new = [pid for pid in sorted(data.get("new_posts", []))]
    for uid in sorted(users):
        mine = [pid for pid in new if authors.get(pid) != uid and f"post:{pid}:{uid}" not in sent]
        if not mine:
            continue
        if not want(uid, "notifyNewPosts"):
            skipped.append(f"new post -> {uid}: notifyNewPosts off")
            continue
        if len(mine) == 1:
            p = posts[mine[0]]
            title, body = "New post on MomSakhi", snippet(p.get("title") or p.get("body"))
        else:
            title, body = f"{len(mine)} new posts on MomSakhi", snippet(posts[mine[-1]].get("title") or "")
        out.append({"keys": [f"post:{pid}:{uid}" for pid in mine], "uid": uid,
                    "title": title, "body": body, "url": f"{SITE}#q/{mine[-1]}"})

    def to_author(kind, pid, actor, key, title, body):
        author = authors.get(pid)
        if not author:
            skipped.append(f"{kind} on {pid}: author unknown"); return
        if actor == author:
            skipped.append(f"{kind} on {pid} by {actor}: own post, no send"); return
        if key in sent:
            skipped.append(f"{kind} {key}: already sent"); return
        if not want(author, "notifyReplies"):
            skipped.append(f"{kind} on {pid} -> {author}: notifyReplies off"); return
        out.append({"keys": [key], "uid": author, "title": title, "body": body, "url": f"{SITE}#q/{pid}"})

    for r in data.get("replies", []):
        pid = r["post"]
        to_author("reply", pid, r.get("uid"), f"reply:{pid}:{r['id']}",
                  "A mom replied to your post", snippet(r.get("body")))
    for m in data.get("marks", []):
        if m.get("reply") or m.get("r") not in NOTIFY_REACTIONS:
            continue
        pid = m["post"]
        to_author("reaction", pid, m.get("reactor"), f"react:{pid}:{m['r']}:{m.get('reactor')}",
                  f"{NOTIFY_REACTIONS[m['r']]} on your post",
                  snippet(posts.get(pid, {}).get("title") or posts.get(pid, {}).get("body")))
    return out, skipped


# ---------------------------------------------------------------- Firestore I/O
def access_token():
    import jwt  # PyJWT + cryptography (tools/push/requirements.txt)
    sa = load_sa()
    t = int(time.time())
    assertion = jwt.encode({"iss": sa["client_email"], "aud": "https://oauth2.googleapis.com/token",
                            "iat": t, "exp": t + 3600,
                            "scope": "https://www.googleapis.com/auth/datastore https://www.googleapis.com/auth/firebase.messaging"},
                           sa["private_key"], algorithm="RS256")
    body = f"grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Ajwt-bearer&assertion={assertion}".encode()
    r = urllib.request.urlopen(urllib.request.Request("https://oauth2.googleapis.com/token", body), timeout=30)
    return json.load(r)["access_token"]


def load_sa():
    raw = os.environ.get("FIREBASE_SA_JSON")
    return json.loads(raw) if raw else json.load(open(SA_PATH))


def have_sa():
    return bool(os.environ.get("FIREBASE_SA_JSON")) or os.path.exists(SA_PATH)


def _enc(v):
    if isinstance(v, str): return {"stringValue": v}
    if isinstance(v, list): return {"arrayValue": {"values": [_enc(x) for x in v]}}
    if isinstance(v, dict): return {"mapValue": {"fields": {k: _enc(x) for k, x in v.items()}}}
    raise TypeError(type(v))


def load_state(tok):
    return _get(tok, STATE_DOC) or {}


def save_state(tok, state):
    _req(tok, f"{FS}/{STATE_DOC}", {"fields": {k: _enc(v) for k, v in state.items()}}, method="PATCH")


def _req(tok, url, payload=None, method=None):
    req = urllib.request.Request(url, json.dumps(payload).encode() if payload is not None else None,
                                 {"Authorization": f"Bearer {tok}", "Content-Type": "application/json"}, method=method)
    return json.load(urllib.request.urlopen(req, timeout=30))


def _val(v):
    if "stringValue" in v: return v["stringValue"]
    if "booleanValue" in v: return v["booleanValue"]
    if "integerValue" in v: return int(v["integerValue"])
    if "timestampValue" in v: return v["timestampValue"]
    if "nullValue" in v: return None
    if "arrayValue" in v: return [_val(x) for x in v["arrayValue"].get("values", [])]
    if "mapValue" in v: return {k: _val(x) for k, x in v["mapValue"].get("fields", {}).items()}
    return None


def _doc(d):
    return {k: _val(v) for k, v in d.get("fields", {}).items()}


def _since(tok, group, field, since, all_desc=True):
    q = {"structuredQuery": {"from": [{"collectionId": group, "allDescendants": all_desc}],
                             "where": {"fieldFilter": {"field": {"fieldPath": field}, "op": "GREATER_THAN",
                                                       "value": {"timestampValue": since}}},
                             "orderBy": [{"field": {"fieldPath": field}}], "limit": 200}}
    rows = _req(tok, f"{FS}:runQuery", q)
    return [(r["document"]["name"].split("/documents/")[1], _doc(r["document"])) for r in rows if "document" in r]


def _get(tok, path):
    try:
        return _doc(_req(tok, f"{FS}/{path}"))
    except urllib.error.HTTPError as e:
        if e.code == 404: return None
        raise


def fetch_live(tok, cur):
    data = {"posts": {}, "postAuthors": {}, "replies": [], "marks": [], "users": {}, "new_posts": []}
    hi = dict(cur)

    def anon_author(pid):  # anon post: private author record
        pa = _get(tok, f"postAuthors/{pid}")
        if pa: data["postAuthors"][pid] = pa.get("uid")

    def want_post(pid):
        if pid not in data["posts"]:
            data["posts"][pid] = _get(tok, f"posts/{pid}") or {}
            if not data["posts"][pid].get("uid"): anon_author(pid)

    for path, d in _since(tok, "posts", "createdAt", cur["posts"], all_desc=False):
        pid = path.split("/")[1]; data["posts"][pid] = d; data["new_posts"].append(pid)
        if not d.get("uid"): anon_author(pid)  # want_post would skip it: already in posts
        hi["posts"] = max(hi["posts"], d["createdAt"])
    for path, d in _since(tok, "replies", "createdAt", cur["replies"]):
        parts = path.split("/")
        if parts[0] != "posts":   # postAuthors/{p}/replies/{r} is the private twin
            continue
        pid, rid = parts[1], parts[3]
        uid = d.get("uid") or (_get(tok, f"postAuthors/{pid}/replies/{rid}") or {}).get("uid")
        data["replies"].append({"post": pid, "id": rid, "uid": uid, "body": d.get("body"), "createdAt": d["createdAt"]})
        want_post(pid); hi["replies"] = max(hi["replies"], d["createdAt"])
    for path, d in _since(tok, "marks", "at", cur["marks"]):
        reactor = path.split("/")[1]
        data["marks"].append({"reactor": reactor, "post": d.get("post"), "reply": d.get("reply"), "r": d.get("r"), "at": d["at"]})
        if d.get("post"): want_post(d["post"])
        hi["marks"] = max(hi["marks"], d["at"])
    if data["new_posts"] or data["replies"] or data["marks"]:  # users list is the costly read
        for path, d in _since_users(tok):
            data["users"][path.split("/")[1]] = d
    return data, hi


def _since_users(tok):
    out, page = [], ""
    while True:
        r = _req(tok, f"{FS}/users?pageSize=300" + (f"&pageToken={page}" if page else ""))
        out += [(x["name"].split("/documents/")[1], _doc(x)) for x in r.get("documents", [])]
        page = r.get("nextPageToken")
        if not page: return out


def send(tok, token, m):
    msg = {"message": {"token": token,
                       "data": {"title": m["title"], "body": m["body"], "url": m["url"]},
                       "webpush": {"headers": {"Urgency": "normal", "TTL": "86400"}, "fcm_options": {"link": m["url"]}}}}
    try:
        _req(tok, f"https://fcm.googleapis.com/v1/projects/{PROJECT}/messages:send", msg)
        return "ok"
    except urllib.error.HTTPError as e:
        body = e.read()
        return "dead" if e.code == 404 or b"UNREGISTERED" in body else f"err {e.code}"


def drop_token(tok, uid, token):
    _req(tok, f"{FS}:commit", {"writes": [{"transform": {"document": f"projects/{PROJECT}/databases/(default)/documents/users/{uid}",
                                                         "fieldTransforms": [{"fieldPath": "fcmTokens", "removeAllFromArray": {"values": [{"stringValue": token}]}}]}}]})


# ---------------------------------------------------------------- main
def main(argv=None):
    ap = argparse.ArgumentParser()
    ap.add_argument("--dry", action="store_true", help="print what would be sent; send and save nothing")
    ap.add_argument("--fixture", help="JSON fixture instead of live Firestore (implies --dry)")
    ap.add_argument("--now", help="ISO time to pretend it is")
    ap.add_argument("--watch", type=int, default=0, help="keep polling for this many seconds (near-instant pushes)")
    ap.add_argument("--every", type=int, default=20, help="poll interval for --watch")
    a = ap.parse_args(argv)
    if a.watch and not (a.fixture or a.now):
        end = time.time() + a.watch
        while True:
            try:
                once(a)
            except Exception as e:  # one bad poll must not end the watch
                print("poll failed:", repr(e))
            if time.time() + a.every > end: return 0
            time.sleep(a.every)
    return once(a)


def once(a):
    now = dt.datetime.fromisoformat(a.now) if a.now else dt.datetime.now(dt.timezone.utc)
    if now.tzinfo is None: now = now.replace(tzinfo=PT)
    start = now.astimezone(dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.000000Z")
    tok = None
    if a.fixture:
        a.dry = True
        state = {}
    else:
        if not have_sa():
            sys.exit("no credential: set FIREBASE_SA_JSON or FIREBASE_SA_PATH")
        tok = access_token()
        state = load_state(tok)
    cur = state.get("cursors") or {"posts": start, "replies": start, "marks": start}  # first run: only future events
    sent = set(state.get("sent", []))
    if a.fixture:
        data, hi = json.load(open(a.fixture)), cur
    else:
        data, hi = fetch_live(tok, cur)
    msgs, skipped = plan(data, sent, now)
    for s in skipped: print("SKIP", s)
    for m in msgs:
        toks = (data["users"].get(m["uid"]) or {}).get("fcmTokens") or []
        if a.dry:
            print(f"WOULD SEND -> {m['uid']} ({len(toks)} device{'s' * (len(toks) != 1)}): {m['title']} | {m['body']} | {m['url']}")
            continue
        for t in toks:
            res = send(tok, t, m)
            print(dt.datetime.now(dt.timezone.utc).isoformat(timespec="seconds"), f"SENT -> {m['uid']}: {m['title']} [{res}]")
            if res == "dead": drop_token(tok, m["uid"], t)
        sent.update(m["keys"])
    if not msgs: print(dt.datetime.now(dt.timezone.utc).strftime("%H:%M:%SZ"), "nothing to send")
    if a.dry or (not msgs and hi == cur and state.get("cursors")): return 0
    if not quiet(now): state["cursors"] = hi
    else: state.setdefault("cursors", cur)
    order = list(state.get("sent", []))  # oldest first; keep insertion order to bound by age
    order += [k for k in sorted(sent) if k not in set(order)]
    state["sent"] = order[-SENT_KEEP:]
    save_state(tok, state)
    return 0


if __name__ == "__main__":
    sys.exit(main())
