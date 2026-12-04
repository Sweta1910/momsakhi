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

import com.google.android.libraries.identity.googleid.GetSignInWithGoogleOption;
import com.google.android.libraries.identity.googleid.GoogleIdTokenCredential;

/** Sign in with Google through Android Credential Manager; the page gets the ID token. */
final class Auth {
    interface Done { void on(String idToken, String error); }

    static void signIn(Activity a, Done done) {
        GetSignInWithGoogleOption opt = new GetSignInWithGoogleOption.Builder(BuildConfig.WEB_CLIENT_ID).build();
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

    static void signOut(Activity a) {
        CredentialManager.create(a).clearCredentialStateAsync(new ClearCredentialStateRequest(),
                new CancellationSignal(), ContextCompat.getMainExecutor(a),
                new CredentialManagerCallback<Void, ClearCredentialException>() {
                    @Override public void onResult(Void v) { }
                    @Override public void onError(ClearCredentialException e) { }
                });
    }

    private Auth() { }
}
