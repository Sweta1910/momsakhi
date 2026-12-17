package com.momsakhi.app;

import android.app.Activity;
import android.os.CancellationSignal;

import androidx.core.content.ContextCompat;
import androidx.credentials.ClearCredentialStateRequest;
import androidx.credentials.CredentialManager;
import androidx.credentials.CredentialManagerCallback;
import androidx.credentials.CustomCredential;
import androidx.credentials.GetCredentialRequest;
import androidx.credentials.GetCredentialResponse;
import androidx.credentials.exceptions.ClearCredentialException;
import androidx.credentials.exceptions.GetCredentialCancellationException;
import androidx.credentials.exceptions.GetCredentialException;

import com.google.android.libraries.identity.googleid.GetGoogleIdOption;
import com.google.android.libraries.identity.googleid.GetSignInWithGoogleOption;
import com.google.android.libraries.identity.googleid.GoogleIdTokenCredential;

/** Sign in with Google through Android Credential Manager; the page gets the ID token. */
final class Auth {
    interface Done { void on(String idToken, String error); }

    /** The account sheet (GetGoogleIdOption, works on older Play services); if that
     *  finds nothing, the "Sign in with Google" flow, which can also add an account. */
    static void signIn(Activity a, Done done) {
        GetGoogleIdOption id = new GetGoogleIdOption.Builder()
                .setServerClientId(BuildConfig.WEB_CLIENT_ID)
                .setFilterByAuthorizedAccounts(false)
                .setAutoSelectEnabled(false)
                .build();
        run(a, id, (tok, err) -> {
            if (tok != null || userCancelled(err)) { done.on(tok, err); return; }
            run(a, new GetSignInWithGoogleOption.Builder(BuildConfig.WEB_CLIENT_ID).build(), (t2, e2) -> {
                if (t2 != null || userCancelled(e2)) { done.on(t2, e2); return; }
                legacy = done;  // older Play services: the classic Google Sign-In screen
                try {
                    a.startActivityForResult(legacyClient(a).getSignInIntent(), LEGACY_RC);
                } catch (RuntimeException e) {  // i_63eb2b: answer the page, never hang it
                    legacy = null;
                    done.on(null, "google-signin-start: " + e);
                }
            });
        });
    }

    /** Only a real "back"/dismiss by the user stops the chain. Play services also reports
     *  failures as a CancellationException ("[16] Account reauth failed", Ritu 12-07); those
     *  fall through to the next route, ending at the classic screen, which can re-auth. */
    static boolean userCancelled(String err) {
        if (err == null || !err.startsWith("cancelled")) return false;
        String m = err.toLowerCase(java.util.Locale.ROOT);
        return !m.contains("[16]") && !m.contains("reauth") && !m.contains("[10]")
                && !m.contains("developer") && !m.contains("[8]");
    }

    private static void run(Activity a, androidx.credentials.CredentialOption opt, Done done) {
        GetCredentialRequest req = new GetCredentialRequest.Builder().addCredentialOption(opt).build();
        CredentialManager.create(a).getCredentialAsync(a, req, new CancellationSignal(),
                ContextCompat.getMainExecutor(a),
                new CredentialManagerCallback<GetCredentialResponse, GetCredentialException>() {
                    @Override public void onResult(GetCredentialResponse r) {
                        if (r.getCredential() instanceof CustomCredential
                                && GoogleIdTokenCredential.TYPE_GOOGLE_ID_TOKEN_CREDENTIAL.equals(r.getCredential().getType())) {
                            try {
                                done.on(GoogleIdTokenCredential.createFrom(r.getCredential().getData()).getIdToken(), null);
                            } catch (Exception e) {
                                done.on(null, "bad-credential: " + e.getMessage());
                            }
                        } else {
                            done.on(null, "unexpected-credential");
                        }
                    }
                    @Override public void onError(GetCredentialException e) {
                        done.on(null, (e instanceof GetCredentialCancellationException ? "cancelled" : e.getType())
                                + ": " + e.getMessage());
                    }
                });
    }

    static final int LEGACY_RC = 4207;
    private static Done legacy;

    private static com.google.android.gms.auth.api.signin.GoogleSignInClient legacyClient(Activity a) {
        return com.google.android.gms.auth.api.signin.GoogleSignIn.getClient(a,
                new com.google.android.gms.auth.api.signin.GoogleSignInOptions.Builder(
                        com.google.android.gms.auth.api.signin.GoogleSignInOptions.DEFAULT_SIGN_IN)
                        .requestIdToken(BuildConfig.WEB_CLIENT_ID).requestEmail().build());
    }

    /** MainActivity.onActivityResult hands the classic sign-in result here. */
    static void onLegacyResult(android.content.Intent data) {
        Done d = legacy; legacy = null;
        if (d == null) return;
        try {
            d.on(com.google.android.gms.auth.api.signin.GoogleSignIn.getSignedInAccountFromIntent(data)
                    .getResult(com.google.android.gms.common.api.ApiException.class).getIdToken(), null);
        } catch (com.google.android.gms.common.api.ApiException e) {
            d.on(null, (e.getStatusCode() == 12501 ? "cancelled" : "google-signin-" + e.getStatusCode()) + ": " + e.getMessage());
        }
    }

    static void signOut(Activity a) {
        legacyClient(a).signOut();
        CredentialManager.create(a).clearCredentialStateAsync(new ClearCredentialStateRequest(),
                new CancellationSignal(), ContextCompat.getMainExecutor(a),
                new CredentialManagerCallback<Void, ClearCredentialException>() {
                    @Override public void onResult(Void v) { }
                    @Override public void onError(ClearCredentialException e) { }
                });
    }

    private Auth() { }
}
