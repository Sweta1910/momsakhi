"""The whole app, end to end: one continuous story with three invented moms.

  python tests/e2e_all_emulator.py [--pictures DIR]

Real app.js, backend.js and Firebase SDK in headless Chromium (390px, phone user agent)
against the local Firestore emulator with this branch's firestore.rules. No environment
variables: java and the emulator jar live in state/tmp/firebase-emulator (outside git) and
the run fails if they are missing. A fourth mom runs the version that is live now (LIVE)
against the new rules, because go-live publishes the rules before the site.

Stand-in: only Google's sign-in window. Its replacement hands real, per-mom tokens to the
real Firestore SDK and switches them on sign-in and sign-out. Live Firebase is blocked, and
one attempt to reach it is a FAIL.
"""
import asyncio
import functools
import glob
import http.server
import io
import json
import os
import re
import subprocess
import sys
import tarfile
import tempfile
import threading
import time
import urllib.request
from datetime import datetime, timedelta
from urllib.parse import urlparse

import chat_rules_emulator as c
import meetups_rules_emulator as em
from meetups_rules_emulator import ROOT, call, check, get, val
from playwright.async_api import async_playwright
from screenshots import _free_port

APP = os.path.abspath(os.path.join(os.path.dirname(os.path.abspath(__file__)), ".."))
TOOLS = "/Users/ritu/lean-jarvis/state/tmp/firebase-emulator"
LIVE = "8f7208e"
SDK = "https://www.gstatic.com/firebasejs/10.4.0/"
UA = "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36"
LIMIT = 27  # the board stops a check at 30 s
ASHA, BELA, CHITRA, OLD, MOD = "AshaUid0000000000000000001", "BelaUid0000000000000000002", "ChitraUid00000000000000003", "OldUid00000000000000000004", "ModUid00000000000000000005"
CHAT = ASHA + "_" + BELA

AUTH_JS = """
import { _registerComponent } from "%sfirebase-app.js";
const KEY = "test.signedin", L = localStorage, now = Math.floor(Date.now() / 1000);
let user = JSON.parse(L.getItem(KEY) || "null"), toks = [], cbs = [];
const b = (o) => btoa(JSON.stringify(o)).replace(/=+$/, "").replace(/\\+/g, "-").replace(/\\//g, "_");
const token = () => user ? b({alg: "none", typ: "JWT"}) + "." + b({sub: user.uid, user_id: user.uid, iat: now, exp: now + 3600, aud: "test", iss: "https://securetoken.google.com/test"}) + "." : null;
_registerComponent({ name: "auth-internal", type: "PRIVATE", instantiationMode: "LAZY", multipleInstances: false, serviceProps: {}, onInstanceCreated: null,
  instanceFactory: () => ({ getUid: () => user && user.uid, getToken: async () => user ? { accessToken: token() } : null,
    addAuthTokenListener: (f) => { toks.push(f); Promise.resolve().then(() => f(token())); },
    removeAuthTokenListener: (f) => { toks = toks.filter((x) => x !== f); } }) });
function become(u) {
  user = u; if (u) L.setItem(KEY, JSON.stringify(u)); else L.removeItem(KEY);
  toks.forEach((f) => f(token())); cbs.forEach((f) => setTimeout(() => f(user), 0));
}
export function getAuth() { return { get currentUser() { return user; } }; }
export function connectAuthEmulator() {}
export async function getRedirectResult() { return null; }
export function onAuthStateChanged(a, f) { cbs.push(f); setTimeout(() => f(user), 0); return () => {}; }
export async function signInWithPopup() { become(JSON.parse(L.getItem("test.google"))); return { user }; }
export async function signInWithRedirect() { throw new Error("not used"); }
export async function signInWithCredential() { throw new Error("not used"); }
export async function signOut() { become(null); }
export class GoogleAuthProvider { setCustomParameters() {} }
""" % SDK
STORE_JS = ("import * as R from '%sfirebase-firestore.js?real'; export * from '%sfirebase-firestore.js?real';"
            "export function connectFirestoreEmulator(db, h) { R.connectFirestoreEmulator(db, h, %d); }" % (SDK, SDK, em.PORT))

sdk, live_calls, console, step = {}, [], [], ["start"]


def tools():
    java = glob.glob(TOOLS + "/jre/**/bin/java", recursive=True)
    jar = glob.glob(TOOLS + "/*firestore-emulator*.jar")
    if not java or not jar:
        sys.exit("FAIL java or the Firestore emulator jar is missing from %s: NOTHING was tested" % TOOLS)
    return java[0], jar[0]


def serve(folder):
    class Quiet(http.server.SimpleHTTPRequestHandler):
        def log_message(self, *args):
            pass

    class Server(http.server.ThreadingHTTPServer):
        request_queue_size = 128  # four phones load at once; the default of 5 resets connections
    port = _free_port()
    httpd = Server(("127.0.0.1", port), functools.partial(Quiet, directory=folder))
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    return "http://127.0.0.1:%d" % port


async def rest(fn, *a, **kw):
    return await asyncio.to_thread(fn, *a, **kw)


async def fields(path):
    code, body = await rest(get, "owner", path)
    return {k: list(v.values())[0] for k, v in json.loads(body).get("fields", {}).items()} if code == 200 else None


async def refused(name, fn, *a, **kw):
    r = await rest(fn, *a, **kw)
    check(name, r[0] == 403, r)


class Phone:
    """One mom's phone: its own browser storage, the real app, a stand-in Google window."""

    def __init__(self, name, base):
        self.name, self.base = name, base

    async def open(self, browser, uid, signed_in=False, route=""):
        self.ctx = await browser.new_context(viewport={"width": 390, "height": 844}, user_agent=UA, is_mobile=True, has_touch=True,
                                             device_scale_factor=2 if "--pictures" in sys.argv else 1, reduced_motion="reduce", timezone_id="Asia/Kolkata", service_workers="block")
        await self.ctx.route("**/*", self.route)
        await self.ctx.add_init_script("if (!localStorage['test.google']) { localStorage['test.google'] = %s; %s }" % (
            json.dumps(self.google(uid)), "localStorage['test.signedin'] = localStorage['test.google'];" if signed_in else ""))
        self.page = p = await self.ctx.new_page()
        p.set_default_timeout(9000)
        p.on("pageerror", lambda e: console.append((self.name, step[0], "page error: " + str(e))))
        p.on("console", lambda m: m.type == "error" and console.append((self.name, step[0], m.text)))
        p.on("dialog", lambda d: asyncio.ensure_future(d.accept()))
        await p.goto(self.base + "/index.html?emu=1" + route)
        await p.wait_for_function("window.Backend.isReal === true")
        return self

    @staticmethod
    def google(uid):
        n = uid.split("Uid")[0]
        return json.dumps({"uid": uid, "displayName": n + " Realname", "email": n.lower() + "@example.invalid", "providerData": [{"providerId": "google.com"}]})

    async def route(self, r):
        u = urlparse(r.request.url)

        async def js(body):
            await r.fulfill(body=body, content_type="application/javascript", headers={"Access-Control-Allow-Origin": "*"})
        if u.hostname == "127.0.0.1":
            if u.path.endswith("/firebase-config.js"):
                return await js("window.FIREBASE_CONFIG = {apiKey: 'test-key', projectId: 'test'};")
            return await r.continue_()
        if r.request.url.startswith(SDK):
            name = u.path.split("/")[-1]
            return await js(AUTH_JS if name == "firebase-auth.js" else STORE_JS if name == "firebase-firestore.js" and not u.query else sdk[name])
        if u.hostname in ("fonts.googleapis.com", "fonts.gstatic.com"):
            return await r.continue_()
        live_calls.append(r.request.url)
        await r.abort()

    async def go(self, hash_):
        await self.page.evaluate("(h) => { location.hash = h; }", hash_)

    async def has(self, sel, text):
        await self.page.wait_for_function("([s, t]) => { const e = document.querySelector(s); return e && e.innerText.includes(t); }", arg=[sel, text])

    async def says(self, text):
        await self.has("#screen", text)

    async def toast(self, text):
        await self.page.wait_for_function("(t) => document.querySelector('#toast').textContent.includes(t)", arg=text)

    async def text(self, sel="#screen"):
        return await self.page.inner_text(sel)

    async def click(self, sel):
        await self.page.locator(sel).first.click()

    async def join(self, nick, city):
        p = self.page
        await self.click("#google-signin")
        await p.fill("#city-input", city)
        await self.click("#city-continue")
        await p.fill("#nick", nick)
        await self.click("#about-continue")
        await self.click("#enter-app")
        await self.says(nick)

    async def ask(self, title, body, anon):
        p = self.page
        await self.go("#ask")
        await p.fill("#ask-title", title)
        await p.fill("#ask-body", body)
        sw = p.locator("[data-act='ask-anon']")
        if (await sw.get_attribute("aria-checked") == "true") != anon:
            await sw.click()
        await self.has(".anon-preview", "Anonymous mom" if anon else "Posting as")
        await self.click("#ask-post")
        await p.wait_for_function("location.hash.startsWith('#q/')")
        await self.says(title)
        return (await p.evaluate("location.hash"))[3:]

    async def reply(self, pid, text, anon=False):
        await self.go("#q/" + pid)
        await self.page.locator("#reply-text").wait_for()
        if anon:
            await self.click("[data-act='reply-anon']")
        await self.page.fill("#reply-text", text)
        await self.click("#reply-send")
        await self.has(".answers", text)

    async def nick(self, name):
        await self.go("#me")
        await self.click("#me-edit-nick")
        await self.page.fill("#sheet-nick", name)
        await self.click("#sheet-nick-save")
        await self.toast("Nickname saved")

    async def city(self, name):
        await self.go("#me")
        await self.click("#me-city")
        await self.page.fill("#sheet-city", name)
        await self.click("#sheet-city-save")
        await self.toast("City saved")

    async def send(self, text):
        await self.page.fill("#chat-text", text)
        await self.click("#chat-send")

    async def shot(self, name):
        if "--pictures" in sys.argv:
            await self.page.wait_for_function("!document.querySelector('#toast').classList.contains('show')")
            await self.page.evaluate("document.fonts.ready")
            await self.page.wait_for_timeout(500)
            await self.page.screenshot(path=os.path.join(sys.argv[sys.argv.index("--pictures") + 1], name + ".png"))


async def tour(m, label):
    """Every tab by its button, then the screens that have no tab."""
    bad = []
    await m.go("#home")  # a chat or a post hides the tab bar on phones
    for t in ("home", "nearby", "ask", "meetups", "me"):
        await m.click("#tab-" + t)
        await m.page.wait_for_function("(t) => location.hash === '#' + t && document.querySelector('#tab-' + t).getAttribute('aria-current') === 'page'", arg=t)
        bad += [t] if len(await m.text()) < 60 else []
    for t in ("chats", "tips", "safety", "privacy"):
        await m.go("#" + t)
        await m.page.wait_for_function("(t) => document.body.getAttribute('data-view') === t", arg=t)
        text = await m.text()
        bad += [t] if len(text) < 60 or "undefined" in text or "[object" in text else []
    check(label + ": every tab and screen opens", not bad, bad)


async def old_version(browser, base, elder):
    """The app that is live today, on the new rules."""
    m = await Phone("old version", base).open(browser, OLD)
    await m.join("OldRose", "Agra")
    prof = await fields("profiles/" + OLD)
    check("live version, new rules: sign-in and onboarding save nickname and city", prof and prof.get("nickname") == "OldRose" and prof.get("city") == "Agra", prof)
    pid = await m.ask("Old version named question", "Posted from yesterday's app", False)
    anon = await m.ask("Old version quiet question", "Posted from yesterday's app", True)
    got, hid = await fields("posts/" + pid), await fields("posts/" + anon)
    check("live version, new rules: named and anonymous posts are saved", got and got.get("uid") == OLD and hid and "uid" not in hid, (got, hid))
    await m.reply(elder, "A reply from yesterday's app")
    await m.reply(elder, "A quiet reply from yesterday's app", anon=True)
    check("live version, new rules: named and anonymous replies work", True)
    await m.click("#post-%s .react[data-r='hug']" % elder)
    await m.page.wait_for_function("(p) => /1/.test(document.querySelector('#post-' + p + ' .react[data-r=hug]').innerText)", arg=elder)
    await m.click("#post-%s [data-act='post-menu']" % elder)
    await m.click("[data-act='report-start']")
    await m.click("[data-act='report-done']")
    for _ in range(40):
        rep = await rest(c.query, "owner", "reports", "postId", v=elder)
        if '"fields"' in rep[1]:
            break
        await asyncio.sleep(0.1)
    check("live version, new rules: reacting and reporting a post work", OLD in rep[1], rep)
    await m.nick("OldRoseTwo")
    await m.city("Jaipur")
    for _ in range(40):
        prof = await fields("profiles/" + OLD)
        if prof.get("city") == "Jaipur":
            break
        await asyncio.sleep(0.1)
    check("live version, new rules: changing nickname and city works", prof.get("nickname") == "OldRoseTwo" and prof.get("city") == "Jaipur", prof)
    await m.ctx.close()


def readable(uid, posts, others):
    """Every document this signed-in mom can get out of the server, by any collection."""
    me = {"nearby": [("cityKey", "EQUAL", "pune")], "hellos": [("from", "EQUAL", uid), ("to", "EQUAL", uid)], "chats": [("moms", "ARRAY_CONTAINS", uid)]}
    rules = open(os.path.join(APP, "firestore.rules"), encoding="utf-8").read()
    names = sorted(set(re.findall(r"match /(\w+)/\{", rules)) | set(re.findall(r"match /\w+/\{\w+\}/(\w+)/\{", rules)) - {"databases"})
    docs = {}

    def take(r):
        if r[0] == 200:
            for x in json.loads(r[1]) if r[1].lstrip().startswith("[") else [{"document": json.loads(r[1])}]:
                if "document" in x:
                    docs[x["document"]["name"].split("/documents/")[1]] = json.dumps(x["document"], ensure_ascii=False)
    for n in names:
        take(c.query(uid, n))
        for f, op, v in me.get(n, []):
            take(c.query(uid, n, f, op, v))
        take(call(uid, "POST", ROOT + ":runQuery", {"structuredQuery": {"from": [{"collectionId": n, "allDescendants": True}]}}))
    for p in posts:
        for q in ("posts/", "postAuthors/"):
            take(get(uid, q + p))
            take(c.query(uid, "replies", parent="/" + q + p))
    for o in others:
        for q in ("userPrivate/", "profiles/", "users/", "nearby/", "members/", "waitlist/", "moderators/"):
            take(get(uid, q + o))
        take(c.query(uid, "marks", parent="/userReactions/" + o))
        take(c.query(uid, "moms", parent="/chatPrivate/" + o))
    return docs, names


async def leave_drafts(a, pid):
    await a.go("#ask")
    await a.page.fill("#ask-title", "Unsent private question")
    await a.page.fill("#ask-body", "Unsent private details")
    await a.go("#q/" + pid)
    await a.page.fill("#reply-text", "Unsent private reply")
    await a.go("#me")
    await a.click("[data-act='feedback']")
    await a.page.fill("#fb-text", "Unsent private feedback")
    await a.click("#fb-sheet [data-act='sheet-close']")


async def story(browser, base, old_base):
    a, b, t = Phone("Asha", base), Phone("Bela", base), Phone("Chitra", base)

    step[0] = "1 sign-in"
    await asyncio.gather(a.open(browser, ASHA), b.open(browser, BELA), t.open(browser, CHITRA))
    await asyncio.gather(a.join("MangoAsha", "Agra"), b.join("TulipBela", "Pune"), t.join("NeemChitra", "Pune"))
    prof = await fields("profiles/" + ASHA)
    check("1 sign-in, onboarding, nickname and city are saved on the server", prof and prof.get("nickname") == "MangoAsha" and prof.get("city") == "Agra", prof)

    step[0] = "2 posts"
    named = await b.ask("How do you handle nap time?", "Mine is two and fights it", False)
    old = asyncio.ensure_future(old_version(browser, old_base, named))
    await a.go("#home")
    await a.says("How do you handle nap time?")
    check("2 another mom's post arrives in the feed live", "TulipBela" in await a.text())
    mine = await a.ask("Which stroller for monsoon roads?", "Named question", False)
    anon = await a.ask("Feeling low after the second baby", "Please be gentle", True)
    await a.reply(named, "Dark room and a song")
    await a.reply(named, "It got easier for me at three", anon=True)
    hug = "#post-%s .react[data-r='hug']" % named
    await a.click(hug)
    await b.go("#q/" + mine)
    await b.reply(mine, "Big wheels help")
    await b.click("#post-%s .react[data-r='been']" % mine)
    await b.go("#q/" + anon)
    await b.reply(anon, "Sending you a hug")
    await a.nick("MangoAshaNew")
    await a.city("Pune")
    was = await a.page.get_attribute("#set-anon", "aria-checked")
    await a.click("#set-anon")
    await a.page.wait_for_timeout(300)
    await a.page.reload()
    await a.says("MangoAshaNew")
    await a.page.wait_for_function("window.Backend.isReal && Backend.user && Backend.posts && Backend.posts.length")
    await a.page.wait_for_timeout(400)
    check("2 settings survive a reload: nickname and city", "MangoAshaNew" in await a.text() and await a.text("#me-city-value") == "Pune")
    check("2 settings survive a reload: post anonymously by default", await a.page.get_attribute("#set-anon", "aria-checked") != was)
    await a.go("#q/" + named)
    await a.has(".answers", "Dark room and a song")
    await a.has(".answers", "It got easier for me at three")
    await a.page.wait_for_function("(s) => document.querySelector(s).getAttribute('aria-pressed') === 'true'", arg=hug)
    check("2 replies and reaction survive a reload", "Anonymous mom" in await a.text(".answers"))
    await a.go("#q/" + mine)
    await a.has(".answers", "Big wheels help")
    await a.go("#home")
    feed = await a.text()
    check("2 named and anonymous posts survive a reload", "Which stroller for monsoon roads?" in feed and "Feeling low after the second baby" in feed and "Anonymous mom" in feed)
    p = await fields("posts/" + mine)
    check("2 reply and reaction counts are right on the server", p.get("replyCount") == "1" and '"been": {"integerValue": "1"}' in json.dumps(p), p)
    await a.page.locator("#post-" + anon).evaluate("e => e.scrollIntoView({block: 'center'})")
    await a.shot("feed")

    step[0] = "3 nearby"
    await asyncio.gather(a.go("#nearby"), b.go("#nearby"))
    await a.page.locator("#nearby-optin").wait_for()
    check("3 Nearby is off by default", await fields("nearby/" + ASHA) is None and await fields("nearby/" + BELA) is None and await a.page.get_attribute("#nearby-toggle", "aria-checked") == "false")
    await a.click("#nearby-toggle")
    await a.says("No other moms in Pune yet")
    await b.click("#nearby-toggle")
    await asyncio.gather(a.has("#nearby-list article", "TulipBela"), b.has("#nearby-list article", "MangoAshaNew"))
    check("3 two moms turn it on and see each other", True)
    await a.shot("nearby")
    await b.click("#nearby-toggle")
    await a.says("No other moms in Pune yet")
    check("3 turning it off removes the entry", await fields("nearby/" + BELA) is None)
    await b.click("#nearby-toggle")
    await a.has("#nearby-list article", "TulipBela")

    step[0] = "4 meetups"
    await asyncio.gather(a.go("#meetups"), b.go("#meetups"))
    await a.click("#host-meetup-btn")
    await a.page.fill("#meet-title", "Sandpit songs")
    await a.page.fill("#meet-date", (datetime.now() + timedelta(days=4)).strftime("%Y-%m-%d"))
    await a.page.fill("#meet-time", "16:30")
    await a.page.fill("#meet-place", "Banyan Park, main gate")
    await a.click("#meet-save")
    await a.toast("Your meetup is live")
    await b.has("#meetups-live article", "Sandpit songs")
    text = await b.text("#meetups-live")
    check("4 the other mom sees the meetup live, with host and time", "MangoAshaNew" in text and "4:30" in text and "0 going" in text, text)
    for again in (False, True):
        await b.click("[data-act='meet-rsvp']")
        await b.click("#meet-going")
        await asyncio.gather(a.has("#meetups-live", "1 going"), b.has("#meetups-live", "1 going"))
        if not again:
            await b.click("[data-act='meet-leave']")
            await asyncio.gather(a.has("#meetups-live", "0 going"), b.has("#meetups-live", "0 going"))
    check("4 RSVP, cancel and RSVP again: both see the right count", True)
    await b.click("#meetups-live article h3")
    await b.has(".attendee-list", "TulipBela")
    await b.shot("meetup")
    await a.click("#meetups-live article h3")
    await a.click("#meet-cancel")
    await a.toast("Meetup cancelled")
    await b.has("#meet-cancelled", "This meetup is cancelled")
    check("4 the host cancels and the other mom sees it live", True)

    step[0] = "5 hi"
    await asyncio.gather(a.go("#nearby"), b.go("#nearby"))
    await a.click("#nearby-list [data-act='hi']")
    await a.toast("Hi sent")
    await a.go("#chat/" + BELA)
    await a.says("Chat is locked")
    await b.go("#chats")
    await b.says("MangoAshaNew said hi")
    r = await rest(c.msg, ASHA, 1, chat=CHAT)
    check("5 a one-way hi opens no chat, on screen or on the server", r[0] == 403 and not await a.page.locator("#chat-text").count(), r)
    await b.click("[data-act='hi']")
    await asyncio.gather(a.page.locator("#chat-text").wait_for(), b.page.locator("#chat-text").wait_for())
    check("5 a mutual hi opens the chat for both", True)
    await a.send("Hello Bela, park on Friday?")
    await b.has("#msgs .them", "park on Friday?")
    await b.send("हाँ, ज़रूर 🌼")
    await a.has("#msgs .them", "हाँ, ज़रूर 🌼")
    check("5 messages arrive live both ways", True)
    await a.send("Bring the red ball")
    await b.has("#msgs", "Bring the red ball")
    await b.shot("chat")
    msgs = json.loads((await rest(c.query, "owner", "messages", parent="/chats/" + CHAT))[1])
    ids = {m["document"]["fields"]["text"]["stringValue"]: m["document"]["name"].split("/")[-1] for m in msgs if "document" in m}

    step[0] = "6 third mom"
    for name, path in (("the chat", "chats/" + CHAT), ("a message", "chats/%s/messages/%s" % (CHAT, list(ids.values())[0])), ("their hello", "hellos/" + CHAT),
                       ("a block list", "chatPrivate/%s/moms/%s" % (ASHA, BELA)), ("a profile", "profiles/" + ASHA), ("who wrote the anonymous post", "postAuthors/" + anon)):
        await refused("6 third mom is refused by the server reading " + name, get, CHITRA, path)
    await refused("6 ... listing the messages", c.query, CHITRA, "messages", parent="/chats/" + CHAT)
    await refused("6 ... listing another mom's chats", c.query, CHITRA, "chats", "moms", "ARRAY_CONTAINS", ASHA)
    await refused("6 ... listing another mom's hellos", c.query, CHITRA, "hellos", "to", v=BELA)
    await refused("6 ... sending into their chat", c.msg, CHITRA, 7, chat=CHAT)
    await refused("6 ... sending as Asha", c.msg, CHITRA, 7, chat=CHAT, frm=ASHA)
    await refused("6 ... saying hi as Asha", c.commit, CHITRA, ("hellos/%s_%s" % (ASHA, CHITRA), {"from": ASHA, "to": CHITRA, "name": "MangoAshaNew"}, ["createdAt"]))
    await refused("6 ... posting as Asha", c.commit, CHITRA, ("posts/forged", {"uid": ASHA, "author": "MangoAshaNew", "anon": False, "body": "x"}, ["createdAt"]))
    await refused("6 ... replying as Asha", c.commit, CHITRA, ("posts/%s/replies/forged" % named, {"uid": ASHA, "author": "MangoAshaNew", "anon": False, "body": "x"}, ["createdAt"]))
    await refused("6 ... editing Asha's post", em.write, CHITRA, "posts/" + mine, {"body": "x"}, (), True)
    await refused("6 ... changing Asha's profile", c.commit, CHITRA, ("profiles/" + ASHA, {"nickname": "x"}, []))
    await refused("6 ... putting Asha in Nearby", c.commit, CHITRA, ("nearby/" + ASHA, {"nickname": "x", "city": "Pune", "cityKey": "pune"}, ["createdAt"]))
    seen = await t.page.evaluate("(id) => Backend.getMessages(id[0], [id[1]]).then(() => 'read', (e) => e.code)", [CHAT, list(ids.values())[0]])
    await t.go("#chat/" + ASHA)
    await t.says("Chat is locked")
    check("6 third mom is refused through the app's own code too", seen == "permission-denied" and "Friday" not in await t.text(), seen)

    step[0] = "7 report and block"
    await b.click("#chat-menu")
    await b.click("#chat-report")
    await b.click("[data-act='chat-report-send']")
    await b.toast("moderator will review")
    await a.send("Sent after the report")
    await b.has("#msgs", "Sent after the report")
    msgs = json.loads((await rest(c.query, "owner", "messages", parent="/chats/" + CHAT))[1])
    late = [m["document"]["name"].split("/")[-1] for m in msgs if "document" in m and "after the report" in json.dumps(m)][0]
    await rest(em.write, "owner", "moderators/" + MOD, {"ok": True}, ())
    await rest(call, "owner", "PATCH", ROOT + "/profiles/" + MOD, {"fields": {"nickname": val("ModMom"), "city": val("Delhi")}})
    d = await Phone("moderator", base).open(browser, MOD, signed_in=True, route="#mod")
    await d.says("Private chat with MangoAshaNew")
    await d.says("Bring the red ball")
    got = [(await rest(get, MOD, "chats/%s/messages/%s" % (CHAT, i)))[0] for i in ids.values()]
    check("7 a moderator reads the reported messages", got == [200] * 3 and "Sent after the report" not in await d.text(), got)
    await refused("7 ... but not a message outside the report", get, MOD, "chats/%s/messages/%s" % (CHAT, late))
    await refused("7 ... nor the whole chat", c.query, MOD, "messages", parent="/chats/" + CHAT)
    await rest(em.write, "owner", "members/" + ASHA, {"code": "TEST"}, ("joinedAt",))
    seen = await d.page.evaluate("() => new Promise((ok) => { Backend.listenMembers((m) => Object.keys(m).length && ok(Object.keys(m).join()), (e) => ok(e.code)); setTimeout(() => ok('no members in 10 s'), 10000); })")
    check("7 a moderator's screen loads the member list", seen == ASHA, seen)
    await refused("7 ... an ordinary mom is refused the member list", c.query, CHITRA, "members")
    await refused("7 ... and another mom's member record", get, CHITRA, "members/" + ASHA)
    await refused("7 ... and so is a signed-out visitor", c.query, None, "members")
    await b.click("#chat-menu")
    await b.click("#chat-block")
    await b.says("You blocked MangoAshaNew")
    step[0] = "7 blocked send"
    await a.send("Are you there?")
    await a.toast("can't be delivered")
    r = await rest(c.msg, ASHA, 8, chat=CHAT)
    n = (await rest(c.query, "owner", "messages", parent="/chats/" + CHAT))[1].count('"text"')
    check("7 after a block her send is refused by the server and her words are kept", r[0] == 403 and n == 4 and await a.page.input_value("#chat-text") == "Are you there?", (r, n))
    await old

    step[0] = "8 anonymity"
    drafts = asyncio.ensure_future(leave_drafts(a, named))
    toured = asyncio.ensure_future(tour(b, "10 a mom with a chat and a meetup"))
    await t.go("#nearby")
    await t.click("#nearby-toggle")
    await t.toast("shown in Nearby")
    for who in (CHITRA, BELA):
        docs, names = await rest(readable, who, (named, mine, anon), (ASHA,))
        both = [k for k, v in docs.items() if anon in k + v and k != "posts/" + anon and not k.startswith("posts/%s/replies/" % anon)]
        both = [k for k in both if not k.startswith("userReactions/" + who)]
        post = docs.get("posts/" + anon, "")
        quiet = [v for k, v in docs.items() if k.startswith("posts/%s/replies/" % named) and "easier for me at three" in v]
        leaks = [w for w in (ASHA, "MangoAsha", "Asha", "asha@") for x in [post] + quiet if w in x]
        check("8 nothing %s can read names the author of the anonymous post or reply (%d documents, %d collections)" % ("a stranger" if who == CHITRA else "a chat partner", len(docs), len(names)),
              post and len(quiet) == 1 and not leaks and not both and len(docs) > 8, (leaks, both, len(docs), len(quiet)))

    step[0] = "9 same phone"
    await drafts
    await a.click("#sign-out")
    await a.page.locator("#google-signin").wait_for()
    check("9 signing out takes her out of Nearby", await fields("nearby/" + ASHA) is None)
    await a.page.evaluate("(g) => { localStorage['test.google'] = g; }", Phone.google(CHITRA))
    await a.click("#google-signin")
    await a.says("NeemChitra")
    await a.page.wait_for_function("Backend.posts && Backend.posts.length")
    private = ("Unsent private", "red ball", "Friday?", "Are you there?", ASHA, "Asha Realname", "asha@")
    found = []
    for h in ("#ask", "#q/" + named, "#chats", "#nearby", "#meetups", "#me", "#chat/" + BELA, "#home"):
        await a.go(h)
        await a.page.wait_for_function("(h) => location.hash === h && document.body.getAttribute('data-view') === h.slice(1).split('/')[0]", arg=h)
        await a.page.wait_for_timeout(120)
        html = await a.page.evaluate("document.body.innerHTML + [...document.querySelectorAll('input,textarea')].map((e) => e.value).join(' ')")
        words = private if h.startswith(("#q", "#home")) else private + ("MangoAsha",)
        found += [(h, w) for w in words if w in html]
    await a.go("#me")
    await a.click("[data-act='feedback']")
    found += [("feedback", "Unsent private")] if await a.page.input_value("#fb-text") else []
    await a.click("#fb-sheet [data-act='sheet-close']")
    kept = await a.page.evaluate("JSON.stringify(Object.entries(localStorage).filter((e) => e[0] !== 'momsakhi.feed.v1'))")
    found += [("phone storage", w) for w in private + ("MangoAsha",) if w in kept]
    check("9 the next mom on the same phone sees nothing of hers", not found, found)
    await a.go("#q/" + anon)
    await a.click("#post-%s [data-act='post-menu']" % anon)
    check("9 ... and gets no edit or delete on her anonymous post", not await a.page.locator("[data-act='post-edit']").count())
    await a.click("#sheet [data-act='sheet-close']")

    step[0] = "10 tabs"
    await asyncio.gather(tour(a, "10 after switching moms"), toured)


async def run(base, old_base):
    async with async_playwright() as pw:
        browser = await pw.chromium.launch(args=["--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE fonts.googleapis.com, EXCLUDE fonts.gstatic.com"])
        try:
            await story(browser, base, old_base)
        finally:
            await browser.close()


def main():
    began = time.time()
    java, jar = tools()
    emu = subprocess.Popen([java, "-jar", jar, "--host=127.0.0.1", "--port=%d" % em.PORT, "--rules=" + os.path.join(APP, "firestore.rules")],
                           stdout=subprocess.DEVNULL, stderr=subprocess.STDOUT)
    try:
        for name in ("firebase-app.js", "firebase-firestore.js"):
            with urllib.request.urlopen(SDK + name, timeout=8) as r:
                sdk[name] = r.read()
        with tempfile.TemporaryDirectory() as live:
            tar = subprocess.run(["git", "-C", APP, "archive", LIVE, "index.html", "app.js", "backend.js", "data.js", "styles.css", "icons", "manifest.webmanifest"],
                                 capture_output=True, check=True).stdout
            tarfile.open(fileobj=io.BytesIO(tar)).extractall(live)
            while True:
                try:
                    urllib.request.urlopen("http://127.0.0.1:%d/" % em.PORT, timeout=1)
                    break
                except OSError:
                    assert emu.poll() is None and time.time() - began < 12, "the emulator did not start"
                    time.sleep(0.1)
            asyncio.run(asyncio.wait_for(run(serve(APP), serve(live)), LIMIT - (time.time() - began)))
    except Exception as e:
        check("the story ran to the end (stopped at step: %s)" % step[0], False, repr(e))
    finally:
        emu.terminate()
        emu.wait()
    # Expected once: the server refusing the blocked mom's message, logged by browser and app.
    odd = [x for x in console if not (x[0] == "Asha" and x[1] == "7 blocked send" and ("couldn't send your message" in x[2] or "status of 403" in x[2]))]
    check("10 no page errors or unexpected console errors", not odd, odd)
    check("live Firebase was never contacted", not live_calls, live_calls)
    print("%d passed, %d failed, %.1f s" % (sum(em.results), len(em.results) - sum(em.results), time.time() - began))
    return 0 if all(em.results) else 1


if __name__ == "__main__":
    sys.exit(main())
