package in.wardmate.app;

import android.content.Intent;
import android.os.Bundle;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {

    /** Fingerprint, face or the phone's PIN before anything is shown — see AppLock. */
    private AppLock appLock;

    @Override
    public void onCreate(Bundle savedInstanceState) {
        // Must run before super.onCreate(), which is what actually builds the bridge.
        registerPlugin(RecordingServicePlugin.class);
        registerPlugin(OnDeviceSpeechPlugin.class);
        registerPlugin(StoreKeyPlugin.class);
        // Before super.onCreate(): a plugin may be asked for the lock as soon as the bridge is up.
        appLock = new AppLock(this);
        super.onCreate(savedInstanceState);
    }

    AppLock appLock() {
        return appLock;
    }

    @Override
    public void onStart() {
        super.onStart();
        appLock.onStart();
    }

    @Override
    public void onResume() {
        super.onResume();
        appLock.onResume();
    }

    @Override
    public void onStop() {
        appLock.onStop();
        super.onStop();
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        super.onActivityResult(requestCode, resultCode, data);
        appLock.onActivityResult(requestCode, resultCode);
    }
}
