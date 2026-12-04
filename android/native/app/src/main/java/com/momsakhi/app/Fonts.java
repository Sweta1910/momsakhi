package com.momsakhi.app;

import android.content.Context;
import android.net.Uri;
import android.webkit.WebResourceResponse;

import java.io.IOException;
import java.util.HashMap;
import java.util.Map;

/**
 * The site's Google Fonts (Fraunces, Plus Jakarta Sans), bundled in assets/fonts and
 * served to the WebView in place of fonts.googleapis.com / fonts.gstatic.com: the
 * same files Chrome gets, available offline and on the very first paint.
 * assets/fonts/fonts.css is the css2 response for an Android Chrome UA; its
 * src urls stay https://fonts.gstatic.com/s/..., which land here too.
 */
final class Fonts {
    static WebResourceResponse serve(Context c, Uri u) {
        String host = u.getHost(), path = u.getPath();
        if (host == null || path == null) return null;
        try {
            if (host.equals("fonts.googleapis.com") && path.startsWith("/css")) {
                return respond(c, "fonts/fonts.css", "text/css");
            }
            if (host.equals("fonts.gstatic.com") && path.startsWith("/s/")) {
                return respond(c, "fonts" + path, "font/woff2");
            }
        } catch (IOException e) {
            return null;  // not bundled: let the network have it
        }
        return null;
    }

    private static WebResourceResponse respond(Context c, String asset, String mime) throws IOException {
        Map<String, String> h = new HashMap<>();
        h.put("Access-Control-Allow-Origin", "*");
        h.put("Cache-Control", "max-age=31536000");
        return new WebResourceResponse(mime, mime.startsWith("text") ? "utf-8" : null, 200, "OK", h,
                c.getAssets().open(asset));
    }

    private Fonts() { }
}
