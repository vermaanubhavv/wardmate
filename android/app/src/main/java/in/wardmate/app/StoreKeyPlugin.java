package in.wardmate.app;

import android.content.Context;
import android.content.SharedPreferences;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;
import android.net.Uri;
import android.util.Base64;
import android.webkit.JavascriptInterface;
import android.webkit.WebView;
import com.getcapacitor.Plugin;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.security.KeyStore;
import java.security.SecureRandom;
import javax.crypto.Cipher;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import javax.crypto.spec.GCMParameterSpec;
import org.json.JSONException;
import org.json.JSONObject;

/**
 * The key that seals the recordings and summaries the site keeps on this phone while they wait
 * (lib/sealed.ts, lib/native/store-key.ts) — handed to the page only once the app lock has
 * been passed.
 *
 * The key the page uses is 32 random bytes. It cannot live in the Android Keystore itself,
 * because nothing comes out of the Keystore; so it is kept in the app's preferences encrypted
 * with a second key that does live there and never leaves the phone's secure hardware.
 * Reading the preferences off the phone yields nothing usable.
 *
 * Made once and never replaced. If the stored key cannot be opened, the answer is no key —
 * making a new one would leave everything sealed with the old one unopenable, and what is
 * sealed is words that exist nowhere else. The page then stores things unsealed, as before.
 */
@CapacitorPlugin(name = "StoreKey")
public class StoreKeyPlugin extends Plugin {

    private static final String KEYSTORE = "AndroidKeyStore";
    private static final String WRAPPING_KEY = "wardmate-store-wrap";
    private static final String PREFS = "wardmate-store";
    private static final String WRAPPED = "key";

    /**
     * The page asks with `WardMateStoreKey.request(id)` and is answered with a "wm-store-key"
     * event carrying that id — the same exchange as the iPhone app's "storeKey" handler. Not a
     * Capacitor call, because the unlock page the service worker serves (public/sw.js) asks
     * too, and has no app code to make one with.
     */
    @Override
    public void load() {
        getBridge().getWebView().addJavascriptInterface(new Asker(), "WardMateStoreKey");
    }

    private final class Asker {

        @JavascriptInterface
        public void request(String id) {
            // Called on a WebView thread; whenUnlocked answers on the main one.
            ((MainActivity) getActivity()).appLock().whenUnlocked(() -> answer(id));
        }
    }

    private void answer(String id) {
        WebView web = getBridge().getWebView();
        JSONObject detail = new JSONObject();
        try {
            detail.put("id", id);
            // Only ever to WardMate's own pages. The web view also shows the sign-in service's,
            // and a key handed to whatever page happens to be showing would be theirs to read.
            if (onOwnSite(web.getUrl())) {
                String key = readKey(getContext());
                if (key != null) detail.put("key", key);
            }
        } catch (JSONException e) {
            return;
        }
        // JSON, so nothing in the id can be read as script. Answered with or without a key: the
        // page stores things as it did before rather than wait for ever.
        web.evaluateJavascript("window.dispatchEvent(new CustomEvent('wm-store-key', { detail: " + detail + " }))", null);
    }

    private boolean onOwnSite(String showing) {
        try {
            String own = Uri.parse(getBridge().getServerUrl()).getHost();
            return own != null && own.equals(Uri.parse(showing).getHost());
        } catch (Exception e) {
            return false;
        }
    }

    /** The page's key, base64, or null if it cannot be had. */
    private static synchronized String readKey(Context context) {
        try {
            SharedPreferences prefs = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
            String wrapped = prefs.getString(WRAPPED, null);
            KeyStore store = KeyStore.getInstance(KEYSTORE);
            store.load(null);

            if (wrapped != null) {
                SecretKey wrapping = (SecretKey) store.getKey(WRAPPING_KEY, null);
                if (wrapping == null) return null;
                byte[] all = Base64.decode(wrapped, Base64.NO_WRAP);
                Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
                // 12 bytes of nonce, then the sealed key.
                cipher.init(Cipher.DECRYPT_MODE, wrapping, new GCMParameterSpec(128, all, 0, 12));
                return Base64.encodeToString(cipher.doFinal(all, 12, all.length - 12), Base64.NO_WRAP);
            }

            KeyGenerator generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, KEYSTORE);
            generator.init(
                new KeyGenParameterSpec.Builder(WRAPPING_KEY, KeyProperties.PURPOSE_ENCRYPT | KeyProperties.PURPOSE_DECRYPT)
                    .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                    .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                    .setKeySize(256)
                    .build()
            );
            SecretKey wrapping = generator.generateKey();

            byte[] key = new byte[32];
            new SecureRandom().nextBytes(key);
            Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
            cipher.init(Cipher.ENCRYPT_MODE, wrapping);
            byte[] iv = cipher.getIV();
            byte[] sealed = cipher.doFinal(key);
            byte[] all = new byte[iv.length + sealed.length];
            System.arraycopy(iv, 0, all, 0, iv.length);
            System.arraycopy(sealed, 0, all, iv.length, sealed.length);
            // commit(), not apply(): the key must be on disk before anything is sealed with it.
            if (!prefs.edit().putString(WRAPPED, Base64.encodeToString(all, Base64.NO_WRAP)).commit()) return null;
            return Base64.encodeToString(key, Base64.NO_WRAP);
        } catch (Exception e) {
            return null;
        }
    }
}
