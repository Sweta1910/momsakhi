"""Playwright: the Me screen's "New post notifications" toggle renders and flips
notifyNewPosts through a stubbed Backend (no Firebase, no real permission prompt).
Run: python -m unittest tests.test_push_toggle (needs Playwright)."""
import os, sys, unittest
sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "scripts"))
try:
    from playwright.sync_api import sync_playwright
    from screenshots import _free_port, _serve, WEB_DIR
except ImportError:  # pragma: no cover
    sync_playwright = None

STUB = """
;(function(){ var B = window.Backend; B.user = {uid: 'u1'}; window.__push = [];
  B.enablePush = function(uid, f){ window.__push.push(['on', uid, f]); return Promise.resolve(); };
  B.disablePush = function(uid, f, keep){ window.__push.push(['off', uid, f, keep]); return Promise.resolve(); };
})();
"""

@unittest.skipIf(sync_playwright is None, "Playwright not installed")
class PushToggle(unittest.TestCase):
    def test_toggle_renders_and_flips_flag(self):
        port = _free_port(); httpd = _serve(port)
        src = open(os.path.join(WEB_DIR, "backend.js"), encoding="utf-8").read()
        errors = []
        try:
            with sync_playwright() as pw:
                br = pw.chromium.launch(); page = br.new_page()
                page.on("pageerror", lambda e: errors.append(str(e)))
                page.route("**/firebase-config.js*", lambda r: r.fulfill(body="window.FIREBASE_CONFIG = {};", content_type="application/javascript"))
                page.route("**/backend.js*", lambda r: r.fulfill(body=src + STUB, content_type="application/javascript"))
                page.add_init_script("localStorage.setItem('aangan.demo.v1', JSON.stringify({onboarded: true}))")
                page.goto(f"http://127.0.0.1:{port}/index.html#me")
                sw = page.locator("#set-push"); sw.wait_for()
                self.assertIn("New post notifications", page.inner_text("#push-row"))
                self.assertEqual(sw.get_attribute("aria-checked"), "false")
                sw.click(); page.wait_for_function("document.querySelector('#set-push').getAttribute('aria-checked') === 'true'")
                self.assertTrue(page.evaluate("JSON.parse(localStorage.getItem('aangan.demo.v1')).notifyNewPosts"))
                sw.click(); page.wait_for_function("document.querySelector('#set-push').getAttribute('aria-checked') === 'false'")
                self.assertEqual(page.evaluate("window.__push"), [["on", "u1", "notifyNewPosts"], ["off", "u1", "notifyNewPosts", False]])
                rp = page.locator("#set-push-replies")
                self.assertEqual(page.inner_text("#push-replies-row").split("\n"), ["Replies", "When another mom replies to your post"])
                self.assertEqual(rp.get_attribute("aria-label"), "Reply notifications")
                rp.click(); page.wait_for_function("document.querySelector('#set-push-replies').getAttribute('aria-checked') === 'true'")
                self.assertEqual(page.evaluate("window.__push")[-1], ["on", "u1", "notifyReplies"])
                self.assertTrue(page.evaluate("JSON.parse(localStorage.getItem('aangan.demo.v1')).notifyReplies"))
                self.assertFalse(page.evaluate("JSON.parse(localStorage.getItem('aangan.demo.v1')).notifyNewPosts"))
                br.close()
        finally:
            httpd.shutdown()
        self.assertEqual(errors, [])

if __name__ == "__main__":
    unittest.main()
