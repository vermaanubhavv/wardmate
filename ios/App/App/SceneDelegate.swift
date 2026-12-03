import UIKit
import Capacitor
import WebKit
import AuthenticationServices
import Speech
import LocalAuthentication

class SceneDelegate: UIResponder, UIWindowSceneDelegate {
    var window: UIWindow?
    private let appLock = AppLock.shared

    func scene(_ scene: UIScene, willConnectTo session: UISceneSession, options connectionOptions: UIScene.ConnectionOptions) {
        guard let windowScene = scene as? UIWindowScene else { return }

        window = UIWindow(windowScene: windowScene)
        window?.rootViewController = PrintingBridgeViewController()
        window?.makeKeyAndVisible()
        appLock.attach(to: window)

        SceneDelegateProxy.shared.scene(scene, willConnectTo: session, options: connectionOptions)
    }

    func sceneDidEnterBackground(_ scene: UIScene) {
        appLock.didEnterBackground()
    }

    func sceneWillEnterForeground(_ scene: UIScene) {
        appLock.willEnterForeground()
    }

    func sceneDidBecomeActive(_ scene: UIScene) {
        appLock.didBecomeActive()
    }

    func scene(_ scene: UIScene, openURLContexts URLContexts: Set<UIOpenURLContext>) {
        SceneDelegateProxy.shared.scene(scene, openURLContexts: URLContexts)
    }

    func scene(_ scene: UIScene, continue userActivity: NSUserActivity) {
        SceneDelegateProxy.shared.scene(scene, continue: userActivity)
    }
}

/// The app's web view, with the three things the site cannot do from inside it.
///
/// Print: WKWebView ignores window.print(), so every Print button in the app was dead. The site
/// posts to the "print" handler instead (lib/print.ts) and the sheet goes to the native print
/// dialog, which also offers "Save to Files" as a PDF.
///
/// Google sign-in: Google refuses OAuth inside an embedded web view (disallowed_useragent). The
/// login page posts Supabase's Google URL to "googleSignIn" (app/login/page.tsx); it opens in
/// Apple's sign-in sheet, which Google accepts, and comes back to in.wardmate.app://auth/callback
/// with the one-time code. The web view then loads the site's own /auth/callback with that code,
/// which signs in exactly as the website does — the PKCE verifier is already in this web view's
/// cookies, set when the URL was asked for.
///
/// Swipe back: a swipe in from the left edge goes back a screen, as in Safari and every app.
///
/// TRIAL — on-device speech (docs/on-device-speech-trial.md): the site posts a finished recording
/// to "transcribe" (lib/native/on-device-speech.ts) and gets back what the iPhone's own speech
/// recognition heard, as a "wm-heard" event. On the phone only: requiresOnDeviceRecognition is
/// always set, and where the iPhone cannot do Indian English without the internet the answer is
/// "cannot", never a quiet fall-back to Apple's servers — a recording names a patient.
class PrintingBridgeViewController: CAPBridgeViewController, WKScriptMessageHandler, ASWebAuthenticationPresentationContextProviding {
    private var authSession: ASWebAuthenticationSession?
    // Held while they run: a recogniser or task with no owner is cancelled mid-sentence.
    private var speechRecognizer: SFSpeechRecognizer?
    private var speechTasks: [String: SFSpeechRecognitionTask] = [:]

    override func capacitorDidLoad() {
        webView?.configuration.userContentController.add(self, name: "print")
        webView?.configuration.userContentController.add(self, name: "googleSignIn")
        webView?.configuration.userContentController.add(self, name: "transcribe")
        webView?.configuration.userContentController.add(self, name: "storeKey")
        webView?.allowsBackForwardNavigationGestures = true
    }

    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
        if message.name == "googleSignIn" {
            startGoogleSignIn(message.body as? String)
            return
        }
        if message.name == "transcribe" {
            transcribe(message.body)
            return
        }
        if message.name == "storeKey" {
            sendStoreKey(message)
            return
        }
        guard let webView = webView else { return }
        let printer = UIPrintInteractionController.shared
        let info = UIPrintInfo(dictionary: nil)
        info.outputType = .general
        info.jobName = webView.title ?? "WardMate"
        printer.printInfo = info
        printer.printFormatter = webView.viewPrintFormatter()
        printer.present(animated: true)
    }

    // MARK: - The key that seals what the site keeps on the phone

    /// The site asks for the key (lib/native/store-key.ts, and the unlock page in public/sw.js)
    /// and is answered only once the app lock has been passed. It is answered with no key when
    /// there is none to give, so the site stores things as it did before rather than wait for
    /// ever.
    ///
    /// Only ever to WardMate's own pages. The web view also shows the sign-in service's, and a
    /// key handed to whatever page happens to be showing would be theirs to read.
    private func sendStoreKey(_ message: WKScriptMessage) {
        guard let id = (message.body as? [String: Any])?["id"] as? String else { return }
        let asker = message.frameInfo
        let own = bridge?.config.serverURL.host
        let ours = asker.isMainFrame && own != nil && asker.securityOrigin.host == own
        AppLock.shared.whenUnlocked { [weak self] in
            var detail: [String: String] = ["id": id]
            // Still our own page now that the lock has been passed: it may have been a while.
            if ours, self?.webView?.url?.host == own, let key = StoreKey.load() {
                detail["key"] = key.base64EncodedString()
            }
            guard let data = try? JSONSerialization.data(withJSONObject: detail),
                  let json = String(data: data, encoding: .utf8) else { return }
            self?.webView?.evaluateJavaScript("window.dispatchEvent(new CustomEvent('wm-store-key', { detail: \(json) }))")
        }
    }

    // MARK: - Trial: on-device speech

    private func transcribe(_ body: Any?) {
        guard let job = body as? [String: Any], let id = job["id"] as? String else { return }
        guard let encoded = job["audio"] as? String, let audio = Data(base64Encoded: encoded) else {
            return heard(id, error: "The recording did not reach the app.")
        }
        // Letters and digits only: this becomes part of a file name.
        let ext = ((job["ext"] as? String) ?? "m4a").filter { $0.isLetter || $0.isNumber }

        SFSpeechRecognizer.requestAuthorization { [weak self] status in
            DispatchQueue.main.async {
                guard let self = self else { return }
                guard status == .authorized else {
                    return self.heard(id, error: "Speech recognition is off for WardMate. Turn it on in Settings to try this.")
                }
                let recognizer = self.speechRecognizer ?? SFSpeechRecognizer(locale: Locale(identifier: "en-IN"))
                self.speechRecognizer = recognizer
                guard let recognizer = recognizer, recognizer.isAvailable else {
                    return self.heard(id, error: "This iPhone has no speech recognition for Indian English.")
                }
                // Never Apple's servers. If the phone cannot do it alone, the trial's answer is no.
                guard recognizer.supportsOnDeviceRecognition else {
                    return self.heard(id, error: "This iPhone cannot recognise Indian English without the internet.")
                }

                let file = FileManager.default.temporaryDirectory.appendingPathComponent("\(UUID().uuidString).\(ext)")
                do {
                    try audio.write(to: file, options: .completeFileProtectionUnlessOpen)
                } catch {
                    return self.heard(id, error: "The phone could not hold the recording to listen to it.")
                }

                let request = SFSpeechURLRecognitionRequest(url: file)
                request.requiresOnDeviceRecognition = true
                request.shouldReportPartialResults = false
                if #available(iOS 16.0, *) { request.addsPunctuation = true }

                self.speechTasks[id] = recognizer.recognitionTask(with: request) { [weak self] result, error in
                    // One answer per recording: the final transcript, or the reason there is none.
                    guard error != nil || result?.isFinal == true else { return }
                    DispatchQueue.main.async {
                        guard let self = self, self.speechTasks.removeValue(forKey: id) != nil else { return }
                        try? FileManager.default.removeItem(at: file)
                        if let text = result?.bestTranscription.formattedString, result?.isFinal == true {
                            self.heard(id, text: text)
                        } else {
                            // The system's own wording, on purpose: in a trial the reason matters.
                            self.heard(id, error: "The phone could not write this down (\(error?.localizedDescription ?? "no reason given")).")
                        }
                    }
                }
            }
        }
    }

    /// Answers the site. Built as JSON so nothing that was said can be read as script.
    private func heard(_ id: String, text: String? = nil, error: String? = nil) {
        var detail: [String: String] = ["id": id]
        if let text = text { detail["text"] = text }
        if let error = error { detail["error"] = error }
        guard let data = try? JSONSerialization.data(withJSONObject: detail),
              let json = String(data: data, encoding: .utf8) else { return }
        webView?.evaluateJavaScript("window.dispatchEvent(new CustomEvent('wm-heard', { detail: \(json) }))")
    }

    private func startGoogleSignIn(_ link: String?) {
        // Only ever Supabase's own sign-in address — nothing else is opened from here.
        guard authSession == nil, let link = link, let url = URL(string: link),
              url.scheme == "https", url.host?.hasSuffix(".supabase.co") == true else { return }
        let session = ASWebAuthenticationSession(url: url, callbackURLScheme: "in.wardmate.app") { [weak self] callback, _ in
            DispatchQueue.main.async { self?.finishGoogleSignIn(callback) }
        }
        session.presentationContextProvider = self
        authSession = session
        if !session.start() { finishGoogleSignIn(nil) }
    }

    /// Hands the result to the site's /auth/callback, on whichever address the app is showing.
    /// A closed sheet arrives as error=cancelled, which the callback already turns into "you
    /// closed Google" on the sign-in page.
    private func finishGoogleSignIn(_ callback: URL?) {
        authSession = nil
        guard let webView = webView, let current = webView.url,
              var target = URLComponents(url: current, resolvingAgainstBaseURL: false) else { return }
        target.path = "/auth/callback"
        target.fragment = nil
        target.queryItems = callback.flatMap { URLComponents(url: $0, resolvingAgainstBaseURL: false)?.queryItems }
            ?? [URLQueryItem(name: "error", value: "cancelled")]
        if let url = target.url { webView.load(URLRequest(url: url)) }
    }

    func presentationAnchor(for session: ASWebAuthenticationSession) -> ASPresentationAnchor {
        view.window ?? ASPresentationAnchor()
    }
}

/// The app lock: Face ID, Touch ID or the iPhone's passcode before WardMate shows anything.
///
/// WardMate keeps the ward on the phone so it works with no signal (public/sw.js), and it will
/// show that saved ward to whoever is holding the phone. A locked iPhone protects it; an
/// unlocked one left on the nurses' station does not. So the app asks who is there when it is
/// opened, and again after it has been out of sight for LOCK_AFTER.
///
/// It is all on the phone and needs no signal: the check is the iPhone's own.
///
/// A recording carries on underneath. A round is dictated with the phone in a pocket for ten
/// minutes; coming back to a lock screen must not have stopped it, so the cover only hides the
/// web view — it never pauses or reloads it.
final class AppLock {
    static let shared = AppLock()
    private init() {}

    /// Things waiting for the lock to be passed — the page asking for the key that seals what
    /// it keeps on the phone (StoreKey, below).
    private var waiting: [() -> Void] = []

    /// Run now if the app is unlocked, otherwise the moment it is.
    func whenUnlocked(_ run: @escaping () -> Void) {
        if locked { waiting.append(run) } else { run() }
    }

    /// Out of sight for this long and the app locks. Short enough that a phone put down and
    /// picked up by somebody else is locked; long enough that a glance at a message is not.
    private static let lockAfter: TimeInterval = 5 * 60

    private weak var window: UIWindow?
    private var cover: UIView?
    private var locked = true          // a freshly opened app is locked
    private var leftAt: Date?
    private var asking = false

    func attach(to window: UIWindow?) {
        self.window = window
        showCover()
    }

    /// Gone to the background. The cover goes up at once, whether or not the app will lock:
    /// iOS photographs the screen for the app switcher at this moment, and that picture must
    /// not be a patient's record.
    func didEnterBackground() {
        leftAt = Date()
        showCover()
    }

    func willEnterForeground() {
        if let leftAt = leftAt, Date().timeIntervalSince(leftAt) >= AppLock.lockAfter { locked = true }
    }

    /// Also runs when the Face ID sheet itself closes, which is why it only ever asks once at
    /// a time and goes by `locked`, not by having been inactive.
    func didBecomeActive() {
        if locked { ask() } else { hideCover() }
    }

    private func ask() {
        guard !asking else { return }
        let context = LAContext()
        var unavailable: NSError?
        // An iPhone with no passcode at all cannot be asked, and has no protection of its own
        // either. Refusing to open would only make the app unusable on it.
        guard context.canEvaluatePolicy(.deviceOwnerAuthentication, error: &unavailable) else {
            return unlock()
        }
        asking = true
        context.evaluatePolicy(.deviceOwnerAuthentication, localizedReason: "Unlock WardMate") { [weak self] ok, _ in
            DispatchQueue.main.async {
                guard let self = self else { return }
                self.asking = false
                // Cancelled or failed: the cover stays, with its Unlock button to try again.
                if ok { self.unlock() }
            }
        }
    }

    private func unlock() {
        locked = false
        leftAt = nil
        hideCover()
        let ready = waiting
        waiting = []
        ready.forEach { $0() }
    }

    private func hideCover() {
        cover?.removeFromSuperview()
        cover = nil
    }

    private func showCover() {
        guard cover == nil, let window = window else { return }
        let view = UIView(frame: window.bounds)
        view.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        view.backgroundColor = UIColor(red: 0.949, green: 0.949, blue: 0.969, alpha: 1) // the app's own grey

        let title = UILabel()
        title.text = "WardMate is locked"
        title.font = .preferredFont(forTextStyle: .title2)
        title.textColor = .black

        let button = UIButton(type: .system)
        button.setTitle("Unlock", for: .normal)
        button.titleLabel?.font = .preferredFont(forTextStyle: .headline)
        button.tintColor = UIColor(red: 0.043, green: 0.498, blue: 0.475, alpha: 1) // WardMate teal
        button.addAction(UIAction { [weak self] _ in self?.ask() }, for: .touchUpInside)

        let stack = UIStackView(arrangedSubviews: [title, button])
        stack.axis = .vertical
        stack.alignment = .center
        stack.spacing = 16
        stack.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(stack)
        NSLayoutConstraint.activate([
            stack.centerXAnchor.constraint(equalTo: view.centerXAnchor),
            stack.centerYAnchor.constraint(equalTo: view.centerYAnchor),
        ])

        window.addSubview(view)
        cover = view
    }
}

/// The key that seals the recordings and summaries the site keeps on this iPhone while they
/// wait (lib/sealed.ts). 32 random bytes in the Keychain: readable only while the iPhone is
/// unlocked, never included in a backup, never moved to another phone.
///
/// Made once and never replaced. If the Keychain cannot be read for any reason other than
/// "there is no key yet", the answer is no key — making a new one then would leave everything
/// sealed with the old one unopenable, and what is sealed is words that exist nowhere else.
enum StoreKey {
    private static let query: [String: Any] = [
        kSecClass as String: kSecClassGenericPassword,
        kSecAttrService as String: "in.wardmate.app.store",
        kSecAttrAccount as String: "store-key",
    ]

    static func load() -> Data? {
        var find = query
        find[kSecReturnData as String] = true
        find[kSecMatchLimit as String] = kSecMatchLimitOne
        var found: CFTypeRef?
        let status = SecItemCopyMatching(find as CFDictionary, &found)
        if status == errSecSuccess { return (found as? Data).flatMap { $0.count == 32 ? $0 : nil } }
        guard status == errSecItemNotFound else { return nil }

        var bytes = [UInt8](repeating: 0, count: 32)
        guard SecRandomCopyBytes(kSecRandomDefault, bytes.count, &bytes) == errSecSuccess else { return nil }
        let key = Data(bytes)
        var add = query
        add[kSecValueData as String] = key
        add[kSecAttrAccessible as String] = kSecAttrAccessibleWhenUnlockedThisDeviceOnly
        return SecItemAdd(add as CFDictionary, nil) == errSecSuccess ? key : nil
    }
}
