"""Six things a new mom can trip over, each checked in the real app against the local emulator.

  python tests/first_day_emulator.py

Uses the harness of e2e_all_emulator.py (stand-in Google window, live Firebase blocked). Exit 1 on a failure.
"""
import asyncio
import json
import subprocess
import sys
import time
import urllib.request

import chat_rules_emulator as c
import e2e_all_emulator as e
from meetups_rules_emulator import delete as em_delete, write as em_write
import meetups_rules_emulator as em
from meetups_rules_emulator import check
from playwright.async_api import async_playwright

MESSAGING = """export function getMessaging() { return {}; } export async function getToken() { return "tok"; }
export async function deleteToken() { return true; }"""
READY = "window.Backend.isReal && Backend.user && Backend.posts && Backend.posts.length"


async def story(browser, base):
    a, b = e.Phone("Asha", base), e.Phone("Bela", base)
    await asyncio.gather(a.open(browser, e.ASHA), b.open(browser, e.BELA))
    await a.click("#google-signin")
    await a.click("#city-skip")
    await a.page.locator("#nick").wait_for()
    ticked = await a.page.evaluate("[...document.querySelectorAll('#screen .chip[aria-pressed=true]')].map((x) => x.innerText.trim())")
    check("no stage or language is ticked for her", not ticked, ticked)
    await a.page.fill("#nick", "MangoAsha")
    await a.click("#about-continue")
    await a.click("#enter-app")
    await a.has(".hello", "MangoAsha")
    await a.city("Pune")
    await b.join("TulipBela", "Pune")

    pids = [await a.ask("Question number %d" % i, "Some words " * 20, False) for i in range(5)]
    await b.reply(pids[0], "A sharp reply")
    await a.go("#q/" + pids[0])
    await a.click(".answers [data-act='answer-menu']")
    await a.click("[data-act='report-start']")
    await a.click("[data-act='report-done']")
    await a.toast("moderator will review")
    got = (await e.rest(c.query, "owner", "reports", "postId", v=pids[0]))[1]
    check("a report about a reply names it by id and copies neither its words nor its author's name", '"replyId"' in got and "TulipBela" not in got and "A sharp reply" not in got, got)
    await e.rest(em_write, "owner", "moderators/" + e.ASHA, {"ok": True}, ())
    await a.page.reload()
    await a.page.wait_for_timeout(1500)
    await a.go("#mod")
    await a.has(".mod-reply", "A sharp reply")
    await a.click(".mod-actions a")
    await a.click(".answers [data-act='answer-menu']")
    check("a moderator sees the reported reply and can delete it", await a.page.locator("#answer-delete").count() == 1)
    await a.page.keyboard.press("Escape")
    await a.page.evaluate("document.querySelector('#sheet [data-act=\"sheet-close\"]')?.click()")
    await e.rest(em_delete, "owner", "moderators/" + e.ASHA)
    await a.page.reload()

    await a.go("#home")
    await a.page.locator("#post-" + pids[1]).wait_for()
    await a.page.wait_for_timeout(400)
    await a.page.evaluate("document.querySelector('#screen').scrollTop = 700")
    await a.page.wait_for_timeout(900)  # the page scrolls smoothly
    was = await a.page.evaluate("document.querySelector('#screen').scrollTop")
    await a.go("#q/" + pids[1])
    await a.page.locator("#reply-text").wait_for()
    await a.page.go_back()
    await a.page.wait_for_function("document.body.getAttribute('data-view') === 'home'")
    await a.page.wait_for_timeout(900)
    now = await a.page.evaluate("document.querySelector('#screen').scrollTop")
    check("Back from a post returns to the same place in the feed", was > 300 and abs(now - was) < 60, (was, now))

    seen = []
    for _ in range(5):
        await a.go("#home")
        await a.page.reload()
        await a.page.wait_for_function(READY)
        # Where Start is after every redraw, from opening Meetups until the list is in.
        seen.append(await a.page.evaluate("""() => new Promise((done) => { const ys = [];
          new MutationObserver(() => { const b = document.querySelector('#host-meetup-btn'); if (b && getComputedStyle(b).visibility === 'visible') ys.push(b.offsetTop); }).observe(document.querySelector('#screen'), { childList: true });
          location.hash = '#meetups'; setTimeout(() => done([...new Set(ys)]), 700); })"""))
    check("Start on Host a meetup never moves once it is on screen", all(len(y) == 1 for y in seen), seen)

    await a.go("#me")
    await a.ctx.grant_permissions(["notifications"], origin=base)
    await a.page.evaluate("navigator.serviceWorker.register = async () => ({ active: {} })")
    await a.click("#set-push")
    await a.toast("Notifications on")
    await a.page.wait_for_timeout(500)
    u, shown = await e.fields("users/" + e.ASHA), await a.page.get_attribute("#set-push-replies", "aria-checked")
    check("the Replies switch shows what the server has", u and str(u.get("notifyReplies")).lower() == shown, (u, shown))

    await a.go("#ask")
    await a.ctx.set_offline(True)
    await a.page.fill("#ask-title", "Written with no signal")
    await a.click("#ask-post")
    try:
        await a.toast("Not sent yet")
        told = True
    except Exception:
        told = False
    check("with no signal she is told her post is not sent yet", told)
    await a.ctx.set_offline(False)


async def run(base):
    async with async_playwright() as pw:
        browser = await pw.chromium.launch()
        try:
            await story(browser, base)
        finally:
            await browser.close()


def main():
    java, jar = e.tools()
    for name in ("firebase-app.js", "firebase-firestore.js"):
        with urllib.request.urlopen(e.SDK + name, timeout=8) as r:
            e.sdk[name] = r.read()
    e.sdk["firebase-messaging.js"] = MESSAGING
    emu = subprocess.Popen([java, "-jar", jar, "--host=127.0.0.1", "--port=%d" % em.PORT, "--rules=" + e.APP + "/firestore.rules"],
                           stdout=subprocess.DEVNULL, stderr=subprocess.STDOUT)
    try:
        for _ in range(120):
            try:
                urllib.request.urlopen("http://127.0.0.1:%d/" % em.PORT, timeout=1)
                break
            except OSError:
                time.sleep(0.1)
        asyncio.run(asyncio.wait_for(run(e.serve(e.APP)), 90))
    except Exception as x:
        check("the story ran to the end", False, repr(x))
    finally:
        emu.terminate()
        emu.wait()
    print(json.dumps({"passed": sum(em.results), "failed": len(em.results) - sum(em.results)}))
    return 0 if all(em.results) else 1


if __name__ == "__main__":
    sys.exit(main())
