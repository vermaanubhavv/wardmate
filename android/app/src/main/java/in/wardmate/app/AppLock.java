package in.wardmate.app;

import android.app.Activity;
import android.app.KeyguardManager;
import android.content.Context;
import android.content.Intent;
import android.graphics.Color;
import android.hardware.biometrics.BiometricManager;
import android.hardware.biometrics.BiometricPrompt;
import android.os.Build;
import android.os.CancellationSignal;
import android.os.SystemClock;
import android.util.TypedValue;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.widget.Button;
import android.widget.LinearLayout;
import android.widget.TextView;
import java.util.ArrayList;
import java.util.List;

/**
 * The app lock: fingerprint, face, or the phone's PIN, pattern or password before WardMate shows
 * anything.
 *
 * WardMate keeps the ward on the phone so it works with no signal (public/sw.js), and it will
 * show that saved ward to whoever is holding the phone. A locked phone protects it; an unlocked
 * one left on the nurses' station does not. So the app asks who is there when it is opened, and
 * again after it has been out of sight for LOCK_AFTER_MS.
 *
 * All on the phone, no signal needed: the check is Android's own.
 *
 * A recording carries on underneath. A round is dictated with the phone in a pocket for ten
 * minutes; the cover only hides the web view and never pauses or reloads it.
 *
 * ponytail: the recent-apps picture is not hidden. FLAG_SECURE would do it, but it also blocks
 * every screenshot, and residents screenshot the app to report problems. Revisit if that
 * picture turns out to matter more.
 */
final class AppLock {

    /** Out of sight for this long and the app locks. */
    private static final long LOCK_AFTER_MS = 5 * 60_000;
    private static final int CONFIRM_REQUEST = 4127;
    private static final String PROMPT = "Unlock WardMate";

    private final Activity activity;
    private View cover;
    private boolean locked = true; // a freshly opened app is locked
    private boolean asking;
    /** Ask without waiting for a tap — once per return to the app, so cancelling does not loop. */
    private boolean askOnResume;
    private long leftAt;
    /** Things waiting for the lock to be passed — see StoreKeyPlugin. */
    private final List<Runnable> waiting = new ArrayList<>();

    AppLock(Activity activity) {
        this.activity = activity;
    }

    /** Run now if the app is unlocked, otherwise the moment it is. Main thread or not. */
    void whenUnlocked(Runnable run) {
        activity.runOnUiThread(() -> {
            if (locked) waiting.add(run);
            else run.run();
        });
    }

    void onStart() {
        if (leftAt != 0 && SystemClock.elapsedRealtime() - leftAt >= LOCK_AFTER_MS) locked = true;
        askOnResume = locked;
    }

    void onResume() {
        if (!locked) {
            hideCover();
            return;
        }
        showCover();
        if (askOnResume) {
            askOnResume = false;
            ask();
        }
    }

    void onStop() {
        // On older Android the PIN screen is a screen of its own, and showing it stops this one.
        // That is not the resident leaving.
        if (!asking) leftAt = SystemClock.elapsedRealtime();
    }

    /** The answer from the older phones' PIN screen. */
    void onActivityResult(int requestCode, int resultCode) {
        if (requestCode != CONFIRM_REQUEST) return;
        asking = false;
        askOnResume = false;
        if (resultCode == Activity.RESULT_OK) unlock();
    }

    private void ask() {
        if (asking) return;
        KeyguardManager keyguard = (KeyguardManager) activity.getSystemService(Context.KEYGUARD_SERVICE);
        // A phone with no screen lock at all cannot be asked, and has no protection of its own
        // either. Refusing to open would only make the app unusable on it.
        if (keyguard == null || !keyguard.isDeviceSecure()) {
            unlock();
            return;
        }
        asking = true;

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            BiometricPrompt.Builder prompt = new BiometricPrompt.Builder(activity).setTitle(PROMPT);
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                prompt.setAllowedAuthenticators(
                    BiometricManager.Authenticators.BIOMETRIC_WEAK | BiometricManager.Authenticators.DEVICE_CREDENTIAL
                );
            } else {
                prompt.setDeviceCredentialAllowed(true);
            }
            prompt
                .build()
                .authenticate(
                    new CancellationSignal(),
                    activity.getMainExecutor(),
                    new BiometricPrompt.AuthenticationCallback() {
                        @Override
                        public void onAuthenticationSucceeded(BiometricPrompt.AuthenticationResult result) {
                            asking = false;
                            unlock();
                        }

                        @Override
                        public void onAuthenticationError(int errorCode, CharSequence errString) {
                            // Cancelled, or too many tries: the cover stays, with its Unlock button.
                            asking = false;
                        }
                    }
                );
            return;
        }

        // Android 7 to 9: the system's own "confirm your PIN" screen.
        Intent confirm = keyguard.createConfirmDeviceCredentialIntent(PROMPT, null);
        if (confirm == null) {
            asking = false;
            unlock();
            return;
        }
        activity.startActivityForResult(confirm, CONFIRM_REQUEST);
    }

    private void unlock() {
        locked = false;
        leftAt = 0;
        hideCover();
        List<Runnable> ready = new ArrayList<>(waiting);
        waiting.clear();
        for (Runnable run : ready) run.run();
    }

    private void hideCover() {
        if (cover == null) return;
        ViewGroup parent = (ViewGroup) cover.getParent();
        if (parent != null) parent.removeView(cover);
        cover = null;
    }

    private void showCover() {
        if (cover != null) return;
        LinearLayout view = new LinearLayout(activity);
        view.setOrientation(LinearLayout.VERTICAL);
        view.setGravity(Gravity.CENTER);
        view.setBackgroundColor(Color.rgb(0xf2, 0xf2, 0xf7)); // the app's own grey
        view.setClickable(true); // nothing underneath can be tapped through it

        TextView title = new TextView(activity);
        title.setText("WardMate is locked");
        title.setTextColor(Color.BLACK);
        title.setTextSize(TypedValue.COMPLEX_UNIT_SP, 22);
        title.setGravity(Gravity.CENTER);
        view.addView(title);

        Button unlock = new Button(activity);
        unlock.setText("Unlock");
        unlock.setAllCaps(false);
        unlock.setTextSize(TypedValue.COMPLEX_UNIT_SP, 17);
        unlock.setTextColor(Color.rgb(0x0b, 0x7f, 0x79)); // WardMate teal
        unlock.setOnClickListener(v -> ask());
        LinearLayout.LayoutParams below = new LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.WRAP_CONTENT,
            ViewGroup.LayoutParams.WRAP_CONTENT
        );
        below.topMargin = (int) TypedValue.applyDimension(
            TypedValue.COMPLEX_UNIT_DIP,
            16,
            activity.getResources().getDisplayMetrics()
        );
        view.addView(unlock, below);

        activity.addContentView(
            view,
            new ViewGroup.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT)
        );
        cover = view;
    }
}
