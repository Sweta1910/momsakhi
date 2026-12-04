package com.momsakhi.app;

import android.Manifest;
import android.content.Context;
import android.content.pm.PackageManager;
import android.os.Build;

import androidx.core.content.ContextCompat;

import com.google.firebase.messaging.FirebaseMessaging;

/** The device's FCM token, once notifications are allowed. */
final class Push {
    interface Done { void on(String token, String error); }

    static void token(Context c, Done done) {
        if (Build.VERSION.SDK_INT >= 33 && ContextCompat.checkSelfPermission(c,
                Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
            done.on(null, "Notifications are blocked for MomSakhi");
            return;
        }
        FirebaseMessaging.getInstance().getToken().addOnCompleteListener(t -> {
            if (t.isSuccessful() && t.getResult() != null) done.on(t.getResult(), null);
            else done.on(null, "No push token: " + (t.getException() == null ? "" : t.getException().getMessage()));
        });
    }

    private Push() { }
}
