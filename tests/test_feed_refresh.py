"""i_7d4d39 (Ritu 2026-12-13): an open or resumed app did not show new posts.

Cause, measured on live momsakhi.com: the posts onSnapshot listener delivered its
first snapshot, then the Firestore streaming (WebChannel) channel went silent with
no error in ~half of sessions, so the feed froze and nothing revived it (revive only
ran for listeners that had errored). Forcing long-polling delivered 6/6 in ~0.35 s.
These checks pin both halves of the fix."""
import os
import re
import unittest

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))


def _read(name):
    with open(os.path.join(ROOT, name), encoding="utf-8") as f:
        return f.read()


class FeedRefresh(unittest.TestCase):
    def test_firestore_uses_long_polling(self):
        be = _read("backend.js")
        self.assertRegex(be, r"initializeFirestore\(app,\s*\{[^}]*experimentalForceLongPolling:\s*true")

    def test_feed_resubscribes_on_return_to_foreground(self):
        app = _read("app.js")
        self.assertIn("function resumeFeed(", app)
        for ev in ("visibilitychange", "pageshow", "focus"):
            self.assertRegex(app, r'addEventListener\("%s",\s*resumeFeed\)' % ev)

    def test_resume_keeps_the_feed_on_screen(self):
        # Re-subscribing must not blank home (B.posts = null renders an empty feed).
        body = re.search(r"function resumeFeed\([^)]*\)\s*\{(.*?)\n  \}", _read("app.js"), re.S).group(1)
        self.assertIn("syncPosts(true)", body)


if __name__ == "__main__":
    unittest.main()
