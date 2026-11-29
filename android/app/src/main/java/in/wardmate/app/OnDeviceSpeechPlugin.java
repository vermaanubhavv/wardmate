package in.wardmate.app;

import android.Manifest;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.media.AudioFormat;
import android.media.MediaCodec;
import android.media.MediaExtractor;
import android.media.MediaFormat;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.os.ParcelFileDescriptor;
import android.speech.RecognitionListener;
import android.speech.RecognitionSupport;
import android.speech.RecognitionSupportCallback;
import android.speech.RecognizerIntent;
import android.speech.SpeechRecognizer;
import android.util.Base64;
import androidx.annotation.RequiresApi;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.io.BufferedOutputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.OutputStream;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.util.ArrayList;
import java.util.List;
import java.util.Locale;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * TRIAL — on-device speech (docs/on-device-speech-trial.md). The Android half of
 * lib/native/on-device-speech.ts: the site hands over a finished recording and gets back what
 * the phone's own speech recognition heard in it, or the reason it could not.
 *
 * On the phone only. The recogniser is the on-device one (createOnDeviceSpeechRecognizer), which
 * has no network path; a phone without it, or without Indian English downloaded, answers
 * "cannot" rather than fall back to an online service — a recording names a patient.
 *
 * Android recognises from a file only on Android 13+, and only from raw sound, so the recording
 * (WebM/Opus from the web view) is first unpacked to 16 kHz mono PCM in the app's cache, which
 * is deleted as soon as the phone has listened to it.
 */
@CapacitorPlugin(name = "OnDeviceSpeech")
public class OnDeviceSpeechPlugin extends Plugin {

    private static final String LANGUAGE = "en-IN";
    private static final int TARGET_RATE = 16000;
    /** The site gives up at two minutes (PATIENCE_MS); let go of the recogniser just before. */
    private static final long GIVE_UP_MS = 110_000;

    private final ExecutorService worker = Executors.newSingleThreadExecutor();
    private final Handler main = new Handler(Looper.getMainLooper());

    @PluginMethod
    public void transcribe(PluginCall call) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) {
            fail(call, "This needs Android 13 or later; this phone is on an older version.");
            return;
        }
        Context context = getContext();
        if (context.checkSelfPermission(Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
            fail(call, "Allow the microphone for WardMate to try this.");
            return;
        }
        if (!SpeechRecognizer.isOnDeviceRecognitionAvailable(context)) {
            fail(call, "This phone has no speech recognition that works without the internet.");
            return;
        }
        String audio = call.getString("audio");
        if (audio == null || audio.isEmpty()) {
            fail(call, "The recording did not reach the app.");
            return;
        }
        // Letters and digits only: this becomes part of a file name.
        String ext = call.getString("ext", "webm").replaceAll("[^A-Za-z0-9]", "");

        worker.execute(() -> {
            File recording = null;
            File sound = null;
            int rate;
            try {
                recording = File.createTempFile("heard", "." + ext, context.getCacheDir());
                try (OutputStream out = new FileOutputStream(recording)) {
                    out.write(Base64.decode(audio, Base64.DEFAULT));
                }
                sound = File.createTempFile("heard", ".pcm", context.getCacheDir());
                rate = unpack(recording, sound);
            } catch (Exception e) {
                if (sound != null) sound.delete();
                // The system's own wording, on purpose: in a trial the reason matters.
                fail(call, "The phone could not read the recording (" + e.getMessage() + ").");
                return;
            } finally {
                if (recording != null) recording.delete();
            }
            File ready = sound;
            int readyRate = rate;
            main.post(() -> new Session(call, ready, readyRate).begin());
        });
    }

    private static void fail(PluginCall call, String why) {
        JSObject answer = new JSObject();
        answer.put("error", why);
        call.resolve(answer);
    }

    // --- Listening -----------------------------------------------------------------------

    /** One recording being listened to. Everything here runs on the main thread. */
    @RequiresApi(Build.VERSION_CODES.TIRAMISU)
    private final class Session implements RecognitionListener {
        private final PluginCall call;
        private final File sound;
        private final int rate;
        private final StringBuilder heard = new StringBuilder();
        private SpeechRecognizer recognizer;
        private ParcelFileDescriptor source;
        private boolean done;
        private final Runnable giveUp = () -> finish("The phone took too long to write this down.");

        Session(PluginCall call, File sound, int rate) {
            this.call = call;
            this.sound = sound;
            this.rate = rate;
        }

        private Intent intent() {
            return new Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH)
                .putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM)
                .putExtra(RecognizerIntent.EXTRA_LANGUAGE, LANGUAGE)
                .putExtra(RecognizerIntent.EXTRA_PREFER_OFFLINE, true);
        }

        void begin() {
            main.postDelayed(giveUp, GIVE_UP_MS);
            try {
                recognizer = SpeechRecognizer.createOnDeviceSpeechRecognizer(getContext());
            } catch (RuntimeException e) {
                finish("This phone has no speech recognition that works without the internet.");
                return;
            }
            recognizer.setRecognitionListener(this);
            // Is Indian English on the phone? If the phone cannot say, try anyway: a wrong
            // "no" here would end the trial on phones that could have done it.
            recognizer.checkRecognitionSupport(
                intent(),
                getContext().getMainExecutor(),
                new RecognitionSupportCallback() {
                    @Override
                    public void onSupportResult(RecognitionSupport support) {
                        if (done) return;
                        if (has(support.getInstalledOnDeviceLanguages())) {
                            listen();
                        } else if (has(support.getPendingOnDeviceLanguages())) {
                            finish("Indian English is still downloading to this phone. Try again in a few minutes.");
                        } else if (has(support.getSupportedOnDeviceLanguages())) {
                            recognizer.triggerModelDownload(intent());
                            finish(
                                "Indian English is not on this phone yet. Its download has been asked for — it needs the internet once. Try again in a few minutes."
                            );
                        } else {
                            finish("This phone cannot recognise Indian English without the internet.");
                        }
                    }

                    @Override
                    public void onError(int error) {
                        if (!done) listen();
                    }
                }
            );
        }

        private boolean has(List<String> languages) {
            Locale wanted = Locale.forLanguageTag(LANGUAGE);
            for (String tag : languages) {
                Locale l = Locale.forLanguageTag(tag.replace('_', '-'));
                if (l.getLanguage().equals(wanted.getLanguage()) && l.getCountry().equals(wanted.getCountry())) return true;
            }
            return false;
        }

        private void listen() {
            try {
                source = ParcelFileDescriptor.open(sound, ParcelFileDescriptor.MODE_READ_ONLY);
            } catch (IOException e) {
                finish("The phone could not read the recording (" + e.getMessage() + ").");
                return;
            }
            recognizer.startListening(
                intent()
                    .putExtra(RecognizerIntent.EXTRA_AUDIO_SOURCE, source)
                    .putExtra(RecognizerIntent.EXTRA_AUDIO_SOURCE_ENCODING, AudioFormat.ENCODING_PCM_16BIT)
                    .putExtra(RecognizerIntent.EXTRA_AUDIO_SOURCE_SAMPLING_RATE, rate)
                    .putExtra(RecognizerIntent.EXTRA_AUDIO_SOURCE_CHANNEL_COUNT, 1)
                    // Without this the phone stops at the first pause; a ward note has many.
                    // It keeps going, a stretch at a time, until the file ends.
                    .putExtra(RecognizerIntent.EXTRA_SEGMENTED_SESSION, RecognizerIntent.EXTRA_AUDIO_SOURCE)
            );
        }

        private void add(Bundle results) {
            ArrayList<String> best = results == null ? null : results.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION);
            if (best == null || best.isEmpty() || best.get(0).trim().isEmpty()) return;
            if (heard.length() > 0) heard.append(' ');
            heard.append(best.get(0).trim());
        }

        /** Answer once, and let go of the recogniser, the file handle and the unpacked sound. */
        private void finish(String error) {
            if (done) return;
            done = true;
            main.removeCallbacks(giveUp);
            if (recognizer != null) recognizer.destroy();
            try {
                if (source != null) source.close();
            } catch (IOException ignored) {
                // Nothing left to release.
            }
            sound.delete();
            JSObject answer = new JSObject();
            // Whatever was heard before a failure is still worth reading in a trial.
            if (error == null || heard.length() > 0) answer.put("text", heard.toString());
            else answer.put("error", error);
            call.resolve(answer);
        }

        @Override
        public void onSegmentResults(Bundle segment) {
            add(segment);
        }

        @Override
        public void onEndOfSegmentedSession() {
            finish(null);
        }

        @Override
        public void onResults(Bundle results) {
            add(results);
            finish(null);
        }

        @Override
        public void onError(int error) {
            switch (error) {
                case SpeechRecognizer.ERROR_NO_MATCH:
                case SpeechRecognizer.ERROR_SPEECH_TIMEOUT:
                    finish(null); // no words in it: an empty transcript, not a failure
                    break;
                case SpeechRecognizer.ERROR_LANGUAGE_NOT_SUPPORTED:
                case SpeechRecognizer.ERROR_LANGUAGE_UNAVAILABLE:
                    finish("This phone cannot recognise Indian English without the internet.");
                    break;
                default:
                    finish("The phone could not write this down (Android speech error " + error + ").");
            }
        }

        @Override
        public void onReadyForSpeech(Bundle params) {}

        @Override
        public void onBeginningOfSpeech() {}

        @Override
        public void onRmsChanged(float rmsdB) {}

        @Override
        public void onBufferReceived(byte[] buffer) {}

        @Override
        public void onEndOfSpeech() {}

        @Override
        public void onPartialResults(Bundle partialResults) {}

        @Override
        public void onEvent(int eventType, Bundle params) {}
    }

    // --- Unpacking the recording to raw sound -----------------------------------------------

    /**
     * Decode `recording` (whatever the web view recorded) into 16-bit mono PCM in `sound`, at
     * 16 kHz where the recording is at least that. Returns the rate actually written.
     *
     * ponytail: brought down to 16 kHz by averaging each run of samples, no proper filter. Good
     * enough to judge the recogniser; swap in a real resampler if this outlives the trial.
     */
    private static int unpack(File recording, File sound) throws IOException {
        MediaExtractor extractor = new MediaExtractor();
        MediaCodec decoder = null;
        try (OutputStream out = new BufferedOutputStream(new FileOutputStream(sound))) {
            extractor.setDataSource(recording.getAbsolutePath());
            MediaFormat format = null;
            for (int i = 0; i < extractor.getTrackCount(); i++) {
                MediaFormat f = extractor.getTrackFormat(i);
                String mime = f.getString(MediaFormat.KEY_MIME);
                if (mime != null && mime.startsWith("audio/")) {
                    extractor.selectTrack(i);
                    format = f;
                    break;
                }
            }
            if (format == null) throw new IOException("no sound in the recording");

            decoder = MediaCodec.createDecoderByType(format.getString(MediaFormat.KEY_MIME));
            decoder.configure(format, null, null, 0);
            decoder.start();

            int sourceRate = format.getInteger(MediaFormat.KEY_SAMPLE_RATE);
            int channels = format.getInteger(MediaFormat.KEY_CHANNEL_COUNT);
            boolean floats = false;
            Downsampler down = null;
            int written = sourceRate;

            MediaCodec.BufferInfo info = new MediaCodec.BufferInfo();
            boolean fed = false;
            boolean drained = false;
            while (!drained) {
                if (!fed) {
                    int in = decoder.dequeueInputBuffer(10_000);
                    if (in >= 0) {
                        ByteBuffer buffer = decoder.getInputBuffer(in);
                        int size = buffer == null ? -1 : extractor.readSampleData(buffer, 0);
                        if (size < 0) {
                            decoder.queueInputBuffer(in, 0, 0, 0, MediaCodec.BUFFER_FLAG_END_OF_STREAM);
                            fed = true;
                        } else {
                            decoder.queueInputBuffer(in, 0, size, extractor.getSampleTime(), 0);
                            extractor.advance();
                        }
                    }
                }
                int o = decoder.dequeueOutputBuffer(info, 10_000);
                if (o == MediaCodec.INFO_OUTPUT_FORMAT_CHANGED) {
                    // What the decoder actually produces, which is what counts.
                    MediaFormat produced = decoder.getOutputFormat();
                    sourceRate = produced.getInteger(MediaFormat.KEY_SAMPLE_RATE);
                    channels = produced.getInteger(MediaFormat.KEY_CHANNEL_COUNT);
                    floats =
                        produced.containsKey(MediaFormat.KEY_PCM_ENCODING) &&
                        produced.getInteger(MediaFormat.KEY_PCM_ENCODING) == AudioFormat.ENCODING_PCM_FLOAT;
                } else if (o >= 0) {
                    ByteBuffer buffer = decoder.getOutputBuffer(o);
                    if (buffer != null && info.size > 0) {
                        if (down == null) {
                            down = new Downsampler(sourceRate, channels);
                            written = down.outputRate;
                        }
                        buffer.position(info.offset).limit(info.offset + info.size);
                        down.write(buffer.order(ByteOrder.nativeOrder()), floats, out);
                    }
                    decoder.releaseOutputBuffer(o, false);
                    if ((info.flags & MediaCodec.BUFFER_FLAG_END_OF_STREAM) != 0) drained = true;
                }
            }
            if (down == null) throw new IOException("the recording is empty");
            return written;
        } finally {
            if (decoder != null) {
                try {
                    decoder.stop();
                } catch (IllegalStateException ignored) {
                    // Never started, or already failed: release is what matters.
                }
                decoder.release();
            }
            extractor.release();
        }
    }

    /** Interleaved samples in, mono 16-bit little-endian out, at 16 kHz or the source rate if lower. */
    private static final class Downsampler {
        final int outputRate;
        private final int channels;
        private final double step;
        private double phase;
        private double sum;
        private int count;

        Downsampler(int sourceRate, int channels) {
            this.channels = Math.max(1, channels);
            this.outputRate = Math.min(sourceRate, TARGET_RATE);
            this.step = (double) sourceRate / outputRate;
        }

        void write(ByteBuffer pcm, boolean floats, OutputStream out) throws IOException {
            int bytesPerFrame = channels * (floats ? 4 : 2);
            while (pcm.remaining() >= bytesPerFrame) {
                double frame = 0;
                for (int c = 0; c < channels; c++) frame += floats ? pcm.getFloat() * 32767.0 : pcm.getShort();
                sum += frame / channels;
                count++;
                phase += 1;
                if (phase >= step) {
                    phase -= step;
                    int sample = (int) Math.round(sum / count);
                    sample = Math.max(Short.MIN_VALUE, Math.min(Short.MAX_VALUE, sample));
                    out.write(sample & 0xff);
                    out.write((sample >> 8) & 0xff);
                    sum = 0;
                    count = 0;
                }
            }
        }
    }
}
