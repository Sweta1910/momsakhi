package com.momsakhi.app;

import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Intent;
import android.net.Uri;

import androidx.core.app.NotificationCompat;

import com.google.firebase.messaging.FirebaseMessagingService;
import com.google.firebase.messaging.RemoteMessage;

import java.util.Map;

/**
 * The push sender (tools/push/pushnewpost.py) sends DATA messages {title, body, url}
 * to the token in users/<uid>.fcmTokens. In the browser the web worker drew them; here
 * this service does, and a tap opens the url in the app as a deep link.
 */
public class PushService extends FirebaseMessagingService {
    @Override public void onMessageReceived(RemoteMessage msg) {
        Map<String, String> d = msg.getData();
        String title = d.get("title"), body = d.get("body"), url = d.get("url");
        if (title == null && msg.getNotification() != null) {
            title = msg.getNotification().getTitle();
            body = msg.getNotification().getBody();
        }
        if (title == null) return;
        Intent open = new Intent(this, MainActivity.class).setAction(Intent.ACTION_VIEW)
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        if (url != null) open.setData(Uri.parse(url));
        PendingIntent pi = PendingIntent.getActivity(this, (int) System.currentTimeMillis(), open,
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
        NotificationCompat.Builder n = new NotificationCompat.Builder(this, "posts")
                .setSmallIcon(R.mipmap.ic_launcher)
                .setContentTitle(title)
                .setContentText(body)
                .setStyle(new NotificationCompat.BigTextStyle().bigText(body))
                .setAutoCancel(true)
                .setContentIntent(pi);
        getSystemService(NotificationManager.class).notify((int) System.currentTimeMillis(), n.build());
    }

    @Override public void onNewToken(String token) {
        // The page re-reads the token (and saves it) whenever a push toggle is on.
    }
}
