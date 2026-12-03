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
        super.onCreate(savedInstanceState);
        appLock = new AppLock(this);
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
