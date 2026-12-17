package com.momsakhi.app;

import android.Manifest;
import android.annotation.SuppressLint;
import android.content.ActivityNotFoundException;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.os.Message;
import android.view.View;
import android.view.ViewTreeObserver;
import android.webkit.CookieManager;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;

import androidx.activity.ComponentActivity;
import androidx.activity.OnBackPressedCallback;
import androidx.activity.result.ActivityResultLauncher;
import androidx.activity.result.contract.ActivityResultContracts;
import androidx.core.content.ContextCompat;
import androidx.webkit.JavaScriptReplyProxy;
import androidx.webkit.WebMessageCompat;
import androidx.webkit.WebViewCompat;
import androidx.webkit.WebViewFeature;

import org.json.JSONObject;

import java.util.HashSet;
import java.util.Set;

/**
 * MomSakhi v6: the site in the app's own WebView (no Chrome process start).
 *
 * The page talks to the app through window.MomSakhiApp (a WebMessageListener, so only
 * momsakhi.com and the test site can reach it): JSON messages {t, id, ...} and a JSON
 * reply {t, id, ok, ...}. t = signin (Credential Manager -> Google ID token), signout,
 * push (notification permission + FCM token), share.
 */
public class MainActivity extends ComponentActivity {
    private static final Set<String> ORIGINS = new HashSet<>();
    static {
        ORIGINS.add("https://momsakhi.com");
        ORIGINS.add("https://sweta1910.github.io");
    }

    private static final int CREAM = 0xFFFFF7EE;
    private WebView web;
    private boolean painted;
    private final Handler ui = new Handler(Looper.getMainLooper());
    private ValueCallback<Uri[]> fileCallback;
    private Runnable afterPermission;

    private final ActivityResultLauncher<String> notifPermission =
            registerForActivityResult(new ActivityResultContracts.RequestPermission(), granted -> {
                Runnable r = afterPermission; afterPermission = null;
                if (r != null) r.run();
            });
    private final ActivityResultLauncher<String> pickFile =
            registerForActivityResult(new ActivityResultContracts.GetContent(), uri -> {
                if (fileCallback != null) fileCallback.onReceiveValue(uri == null ? null : new Uri[]{uri});
                fileCallback = null;
            });

    @SuppressLint("SetJavaScriptEnabled")
    @Override protected void onCreate(Bundle saved) {
        super.onCreate(saved);
        if (BuildConfig.START_URL.contains("signin-test")) WebView.setWebContentsDebuggingEnabled(true);
        web = new WebView(this);
        web.setBackgroundColor(CREAM);
        // Edge-to-edge (forced on Android 15+): draw cream behind the bars, dark icons,
        // and pad the page by the bar insets so nothing sits under the status bar.
        androidx.core.view.WindowCompat.setDecorFitsSystemWindows(getWindow(), false);
        android.widget.FrameLayout root = new android.widget.FrameLayout(this);
        root.setBackgroundColor(CREAM);
        root.addView(web);
        setContentView(root);
        androidx.core.view.WindowInsetsControllerCompat bars =
                androidx.core.view.WindowCompat.getInsetsController(getWindow(), root);
        bars.setAppearanceLightStatusBars(true);
        bars.setAppearanceLightNavigationBars(true);
        androidx.core.view.ViewCompat.setOnApplyWindowInsetsListener(root, (v, insets) -> {
            androidx.core.graphics.Insets b = insets.getInsets(
                    androidx.core.view.WindowInsetsCompat.Type.systemBars()
                    | androidx.core.view.WindowInsetsCompat.Type.displayCutout()
                    | androidx.core.view.WindowInsetsCompat.Type.ime());
            v.setPadding(b.left, b.top, b.right, b.bottom);
            return androidx.core.view.WindowInsetsCompat.CONSUMED;
        });

        // Keep the cream splash up until the page has something to show (or 4s at worst).
        View content = findViewById(android.R.id.content);
        content.getViewTreeObserver().addOnPreDrawListener(new ViewTreeObserver.OnPreDrawListener() {
            @Override public boolean onPreDraw() {
                if (!painted) return false;
                content.getViewTreeObserver().removeOnPreDrawListener(this);
                return true;
            }
        });
        ui.postDelayed(this::showPage, 4000);
        if (Build.VERSION.SDK_INT >= 31) getSplashScreen().setOnExitAnimationListener(v -> v.remove());

        WebSettings s = web.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setTextZoom(100);  // render at the site's own sizes, like Chrome/v5 (phone font scale is 1.3)
        s.setDatabaseEnabled(true);
        s.setMediaPlaybackRequiresUserGesture(false);
        s.setSupportMultipleWindows(true);
        s.setJavaScriptCanOpenWindowsAutomatically(true);
        s.setUserAgentString(s.getUserAgentString() + " MomSakhiApp/" + BuildConfig.VERSION_NAME);
        CookieManager.getInstance().setAcceptThirdPartyCookies(web, true);
        if (WebViewFeature.isFeatureSupported(WebViewFeature.ALGORITHMIC_DARKENING)) {
            androidx.webkit.WebSettingsCompat.setAlgorithmicDarkeningAllowed(s, false);
        }

        if (WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) {
            WebViewCompat.addWebMessageListener(web, "MomSakhiApp", ORIGINS, this::onPageMessage);
        }
        if (WebViewFeature.isFeatureSupported(WebViewFeature.DOCUMENT_START_SCRIPT)) {
            // navigator.share does not exist in WebView: route it to Android's share sheet.
            WebViewCompat.addDocumentStartJavaScript(web,
                    "if(window.MomSakhiApp&&!navigator.share){navigator.share=function(d){"
                    + "MomSakhiApp.postMessage(JSON.stringify({t:'share',title:d&&d.title||'',text:d&&d.text||'',url:d&&d.url||''}));"
                    + "return Promise.resolve();};navigator.canShare=function(){return true;};}", ORIGINS);
        }

        web.setWebViewClient(new WebViewClient() {
            @Override public android.webkit.WebResourceResponse shouldInterceptRequest(WebView v, WebResourceRequest r) {
                return Fonts.serve(MainActivity.this, r.getUrl());
            }
            @Override public void onPageCommitVisible(WebView v, String url) { showPage(); }
            @Override public void onPageFinished(WebView v, String url) { showPage(); }
            @Override public boolean shouldOverrideUrlLoading(WebView v, WebResourceRequest r) {
                return openOutside(r.getUrl());
            }
        });
        web.setWebChromeClient(new WebChromeClient() {
            @Override public boolean onCreateWindow(WebView v, boolean dialog, boolean gesture, Message result) {
                // window.open / target=_blank: catch the url in a throwaway view, open it outside.
                WebView tmp = new WebView(MainActivity.this);
                tmp.setWebViewClient(new WebViewClient() {
                    @Override public boolean shouldOverrideUrlLoading(WebView t, WebResourceRequest r) {
                        Uri u = r.getUrl();
                        if (isOurs(u)) web.loadUrl(u.toString()); else launchOutside(u);
                        t.destroy();
                        return true;
                    }
                });
                ((WebView.WebViewTransport) result.obj).setWebView(tmp);
                result.sendToTarget();
                return true;
            }
            @Override public boolean onConsoleMessage(android.webkit.ConsoleMessage m) {
                android.util.Log.i("MomSakhiWeb", m.messageLevel() + " " + m.message() + " @" + m.sourceId() + ":" + m.lineNumber());
                return true;
            }
            @Override public boolean onShowFileChooser(WebView v, ValueCallback<Uri[]> cb, FileChooserParams p) {
                if (fileCallback != null) fileCallback.onReceiveValue(null);
                fileCallback = cb;
                String[] types = p.getAcceptTypes();
                pickFile.launch(types != null && types.length > 0 && !types[0].isEmpty() ? types[0] : "*/*");
                return true;
            }
        });

        getOnBackPressedDispatcher().addCallback(this, new OnBackPressedCallback(true) {
            @Override public void handleOnBackPressed() {
                if (web.canGoBack()) { web.goBack(); return; }
                setEnabled(false);
                getOnBackPressedDispatcher().onBackPressed();
                setEnabled(true);
            }
        });

        if (saved != null) web.restoreState(saved);
        if (web.copyBackForwardList().getSize() == 0) web.loadUrl(startUrl(getIntent()));
    }

    private void showPage() {
        if (painted) return;
        painted = true;
        findViewById(android.R.id.content).invalidate();
    }

    /** Launcher -> START_URL#home; a https://momsakhi.com/... link -> the same path on START_URL. */
    private String startUrl(Intent i) {
        Uri d = i == null ? null : i.getData();
        if (d == null || !"momsakhi.com".equals(d.getHost())) return BuildConfig.START_URL + "#home";
        String path = d.getEncodedPath() == null ? "" : d.getEncodedPath().replaceFirst("^/", "");
        String q = d.getEncodedQuery() == null ? "" : "?" + d.getEncodedQuery();
        String f = d.getEncodedFragment() == null ? "#home" : "#" + d.getEncodedFragment();
        return BuildConfig.START_URL + path + q + f;
    }

    @Override protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        if (intent.getData() == null) return;
        String url = startUrl(intent);
        String cur = web.getUrl();
        int h = url.indexOf('#');
        if (cur != null && h > 0 && cur.startsWith(url.substring(0, h))) {
            web.evaluateJavascript("location.hash=" + JSONObject.quote(url.substring(h)), null);
        } else {
            web.loadUrl(url);
        }
    }

    @SuppressWarnings("deprecation")
    @Override protected void onActivityResult(int req, int res, Intent data) {
        super.onActivityResult(req, res, data);
        if (req == Auth.LEGACY_RC) Auth.onLegacyResult(data);
    }

    @Override protected void onSaveInstanceState(Bundle out) {
        super.onSaveInstanceState(out);
        web.saveState(out);
    }

    private boolean isOurs(Uri u) {
        String s = u.toString();
        return s.startsWith(BuildConfig.START_URL) || "momsakhi.com".equals(u.getHost())
                || "aangan-6a58c.firebaseapp.com".equals(u.getHost());
    }

    private boolean openOutside(Uri u) {
        if (("https".equals(u.getScheme()) || "http".equals(u.getScheme())) && isOurs(u)) return false;
        launchOutside(u);
        return true;
    }

    private void launchOutside(Uri u) {
        try {
            Intent i = "intent".equals(u.getScheme())
                    ? Intent.parseUri(u.toString(), Intent.URI_INTENT_SCHEME)
                    : new Intent(Intent.ACTION_VIEW, u);
            i.addCategory(Intent.CATEGORY_BROWSABLE);
            i.setComponent(null);
            startActivity(i);
        } catch (ActivityNotFoundException | java.net.URISyntaxException e) {
            // nothing can open it
        }
    }

    // ---- the page <-> app bridge -------------------------------------------------------

    private void onPageMessage(WebView v, WebMessageCompat m, Uri origin, boolean main, JavaScriptReplyProxy reply) {
        if (!main || m.getData() == null) return;
        try {
            JSONObject in = new JSONObject(m.getData());
            String t = in.optString("t");
            JSONObject out = new JSONObject().put("t", t).put("id", in.opt("id"));
            switch (t) {
                case "signin":
                    Auth.signIn(this, (token, err) -> send(reply, out, "idToken", token, err));
                    break;
                case "signout":
                    Auth.signOut(this);
                    send(reply, out, "done", "1", null);
                    break;
                case "push":
                    askNotifications(() -> Push.token(this, (tok, err) -> send(reply, out, "token", tok, err)));
                    break;
                case "share":
                    String text = (in.optString("text") + " " + in.optString("url")).trim();
                    Intent send = new Intent(Intent.ACTION_SEND).setType("text/plain")
                            .putExtra(Intent.EXTRA_TEXT, text)
                            .putExtra(Intent.EXTRA_SUBJECT, in.optString("title"));
                    startActivity(Intent.createChooser(send, null));
                    break;
                default:
                    break;
            }
        } catch (Exception e) {
            // i_63eb2b: never leave the page waiting on a reply that will not come.
            try {
                JSONObject in = new JSONObject(m.getData());
                send(reply, new JSONObject().put("t", in.optString("t")).put("id", in.opt("id")),
                        "", null, "app-error: " + e);
            } catch (Exception ignored) { /* not JSON at all: nobody is waiting */ }
        }
    }

    private void send(JavaScriptReplyProxy reply, JSONObject out, String key, String value, String err) {
        ui.post(() -> {
            try {
                out.put("ok", err == null);
                if (err == null) out.put(key, value); else out.put("error", err);
                reply.postMessage(out.toString());
            } catch (Exception ignored) { }
        });
    }

    private void askNotifications(Runnable then) {
        if (Build.VERSION.SDK_INT >= 33 && ContextCompat.checkSelfPermission(this,
                Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
            afterPermission = then;
            notifPermission.launch(Manifest.permission.POST_NOTIFICATIONS);
        } else {
            then.run();
        }
    }
}
