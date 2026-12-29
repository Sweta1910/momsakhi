"""The /nearby rules in firestore.rules, run for real by the Firestore emulator.
Never touches the live project: it only talks to 127.0.0.1.
Start the emulator with this repo's firestore.rules, then:
  FIRESTORE_EMULATOR_HOST=127.0.0.1:8080 python tests/nearby_rules_emulator.py
Exit 1 on failure, 2 if no local emulator is set.
"""
import base64
import json
import os
import sys
import urllib.error
import urllib.request

HOST = os.environ.get("FIRESTORE_EMULATOR_HOST", "")
PROJECT = "demo-ms"
DB = "projects/%s/databases/(default)" % PROJECT
results = []


def token(uid):
    def part(d):
        return base64.urlsafe_b64encode(json.dumps(d).encode()).decode().rstrip("=")
    return "%s.%s." % (part({"alg": "none", "typ": "JWT"}), part({
        "sub": uid, "user_id": uid, "aud": PROJECT, "iss": "https://securetoken.google.com/" + PROJECT,
        "iat": 1, "exp": 4102444800, "firebase": {"sign_in_provider": "google.com", "identities": {}}}))


def call(method, path, body=None, uid=None):
    req = urllib.request.Request("http://%s/v1/%s" % (HOST, path), method=method,
                                 data=json.dumps(body).encode() if body is not None else None)
    req.add_header("Content-Type", "application/json")
    if uid:
        req.add_header("Authorization", "Bearer " + (uid if uid == "owner" else token(uid)))
    try:
        with urllib.request.urlopen(req) as r:
            return r.status, json.loads(r.read() or b"{}")
    except urllib.error.HTTPError as e:
        return e.code, e.read().decode()[:200]


def put(uid, target, stamp=True, **over):
    d = {"nickname": "TestMom", "city": "Sunnyvale", "cityKey": "sunnyvale"}
    d.update(over)
    fields = {k: ({"integerValue": v} if isinstance(v, int) else {"stringValue": v}) for k, v in d.items() if v is not None}
    write = {"update": {"name": "%s/documents/%s" % (DB, target), "fields": fields}}
    if stamp:
        write["updateTransforms"] = [{"fieldPath": "createdAt", "setToServerValue": "REQUEST_TIME"}]
    return call("POST", DB + "/documents:commit", {"writes": [write]}, uid)[0]


def drop(uid, target):
    return call("POST", DB + "/documents:commit", {"writes": [{"delete": "%s/documents/%s" % (DB, target)}]}, uid)[0]


def get(uid, path):
    return call("GET", DB + "/documents/" + path, uid=uid)[0]


def names(uid, key=None):
    q = {"from": [{"collectionId": "nearby"}], "limit": 200}
    if key:
        q["where"] = {"fieldFilter": {"field": {"fieldPath": "cityKey"}, "op": "EQUAL", "value": {"stringValue": key}}}
    code, out = call("POST", DB + "/documents:runQuery", {"structuredQuery": q}, uid)
    return sorted(r["document"]["name"].split("/")[-1] for r in out if "document" in r) if code == 200 else code


def check(name, got, want):
    results.append(got == want)
    print("%s %s%s" % ("PASS" if got == want else "FAIL", name, "" if got == want else " -- got %r, want %r" % (got, want)))


def main():
    if HOST.split(":")[0] not in ("127.0.0.1", "localhost"):
        print("Set FIRESTORE_EMULATOR_HOST to a local emulator; rules NOT tested.")
        return 2
    for doc in ("a", "b", "c"):
        drop("owner", "nearby/" + doc)
    check("signed out cannot create", put(None, "nearby/a"), 403)
    check("own entry readable before opting in (404, not denied)", get("a", "nearby/a"), 404)
    check("own entry can be created", put("a", "nearby/a"), 200)
    check("someone else's entry cannot be written", put("a", "nearby/b"), 403)
    check("second mom, same city", put("b", "nearby/b"), 200)
    check("third mom, other city", put("c", "nearby/c", city="Pune", cityKey="pune"), 200)
    check("opted in: sees her city", names("a", "sunnyvale"), ["a", "b"])
    check("opted in: another city denied", names("a", "pune"), 403)
    check("opted in: listing everyone denied", names("a"), 403)
    check("opted in: get in another city denied", get("a", "nearby/c"), 403)
    check("not opted in: list denied", names("d", "sunnyvale"), 403)
    check("not opted in: get denied", get("d", "nearby/a"), 403)
    check("signed out: list denied", names(None, "sunnyvale"), 403)
    check("extra field rejected", put("a", "nearby/a", email="x@example.invalid"), 403)
    check("missing field rejected", put("a", "nearby/a", cityKey=None), 403)
    check("missing createdAt rejected", put("a", "nearby/a", stamp=False), 403)
    check("wrong type rejected", put("a", "nearby/a", nickname=5), 403)
    check("empty nickname rejected", put("a", "nearby/a", nickname=""), 403)
    check("21-character nickname rejected", put("a", "nearby/a", nickname="x" * 21), 403)
    check("41-character city rejected", put("a", "nearby/a", city="x" * 41), 403)
    check("someone else's entry cannot be deleted", drop("a", "nearby/b"), 403)
    check("moving city", put("a", "nearby/a", city="Pune", cityKey="pune"), 200)
    check("after moving: new city", names("a", "pune"), ["a", "c"])
    check("after moving: old city denied", names("a", "sunnyvale"), 403)
    check("own entry can be deleted", drop("a", "nearby/a"), 200)
    check("after leaving: list denied", names("a", "pune"), 403)
    check("(seed an anonymous post's author record)", put("owner", "postAuthors/p1", nickname="TestAuthorRecord"), 200)
    check("author record closed to another opted-in mom", get("c", "postAuthors/p1"), 403)
    for doc in ("nearby/b", "nearby/c", "postAuthors/p1"):
        drop("owner", doc)
    print("RESULT:", "PASS" if all(results) else "FAIL", "%d/%d" % (sum(results), len(results)))
    return 0 if all(results) else 1


if __name__ == "__main__":
    sys.exit(main())
