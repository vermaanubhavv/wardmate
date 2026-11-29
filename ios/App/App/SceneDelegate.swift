import UIKit
import Capacitor
import WebKit
import AuthenticationServices
import Speech

class SceneDelegate: UIResponder, UIWindowSceneDelegate {
    var window: UIWindow?

    func scene(_ scene: UIScene, willConnectTo session: UISceneSession, options connectionOptions: UIScene.ConnectionOptions) {
        guard let windowScene = scene as? UIWindowScene else { return }

        window = UIWindow(windowScene: windowScene)
        window?.rootViewController = PrintingBridgeViewController()
        window?.makeKeyAndVisible()

        SceneDelegateProxy.shared.scene(scene, willConnectTo: session, options: connectionOptions)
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
        guard let webView = webView else { return }
        let printer = UIPrintInteractionController.shared
        let info = UIPrintInfo(dictionary: nil)
        info.outputType = .general
        info.jobName = webView.title ?? "WardMate"
        printer.printInfo = info
        printer.printFormatter = webView.viewPrintFormatter()
        printer.present(animated: true)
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
