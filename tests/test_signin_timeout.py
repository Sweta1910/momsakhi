"""i_63eb2b (tester 2026-12-15): "Sign-in didn't work (Sign-in timed out)" in the Play app.

Cause: app.js started a 15 s timer on the tap, but in the Android app that covers the
native Google account picker and its fallbacks (add account, 2-step), which a person
on a slow phone easily spends longer than 15 s in. The timer fired mid-picker.
Fix: in-app the timer is armed only when the picker hands back a token.
This test runs the real page in Chromium with a fake native bridge whose picker
stays open for 60 s of (fake) time, and checks no timeout error appears."""
import functools
import http.server
import os
import threading
import unittest

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))

BRIDGE = """
window.__sent = [];
window.MomSakhiApp = { postMessage: function(m) { window.__sent.push(JSON.parse(m)); } };
"""


class SignInTimeout(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        h = functools.partial(http.server.SimpleHTTPRequestHandler, directory=ROOT)
        h.log_message = lambda *a: None
        cls.srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), h)
        threading.Thread(target=cls.srv.serve_forever, daemon=True).start()

    @classmethod
    def tearDownClass(cls):
        cls.srv.shutdown()

    def _run(self, in_app):
        from playwright.sync_api import sync_playwright
        with sync_playwright() as p:
            b = p.chromium.launch()
            ctx = b.new_context(service_workers="block")
            pg = ctx.new_page()
            pg.clock.install()
            if in_app:
                pg.add_init_script(BRIDGE)
            pg.goto("http://127.0.0.1:%d/index.html" % self.srv.server_address[1])
            pg.clock.run_for(3000)
            pg.evaluate("window.Backend.ready")
            pg.evaluate("window.signInWithGoogle(null, null)")
            pg.clock.run_for(60000)
            text = pg.inner_text("body")
            sent = pg.evaluate("window.__sent || []")
            b.close()
            return text, sent

    def test_native_picker_open_60s_does_not_time_out(self):
        text, sent = self._run(in_app=True)
        self.assertTrue(any(m.get("t") == "signin" for m in sent), sent)
        self.assertNotIn("timed out", text)

    def test_web_popup_still_times_out(self):
        # The web path keeps its 15 s guard (a popup that never reports back).
        text, _ = self._run(in_app=False)
        self.assertIn("timed out", text)


if __name__ == "__main__":
    unittest.main()
