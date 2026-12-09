import UIKit
import WebKit
import SafariServices

private final class WeakScriptMessageHandler: NSObject, WKScriptMessageHandler {
    weak var delegate: WKScriptMessageHandler?
    init(delegate: WKScriptMessageHandler) {
        self.delegate = delegate
    }
    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        delegate?.userContentController(userContentController, didReceive: message)
    }
}

final class WebViewController: UIViewController {
    private static let customURLKey = "xr.customWebURL"
    private static let fallbackURLString = "https://xam-reader.vercel.app/"

    private var webView: WKWebView!
    private var downloadDestinations: [ObjectIdentifier: URL] = [:]
    private var currentStatusBarStyle: UIStatusBarStyle = .darkContent
    private var hasFinishedInitialLoad = false
    private var pendingIncomingURL: URL?

    // Overlay tải lần đầu & báo lỗi mạng
    private let splashContainer = UIView()
    private let spinner = UIActivityIndicatorView(style: .large)
    private let errorStack = UIStackView()
    private let errorTitleLabel = UILabel()
    private let errorDetailLabel = UILabel()

    override var preferredStatusBarStyle: UIStatusBarStyle {
        currentStatusBarStyle
    }

    override var canBecomeFirstResponder: Bool {
        true
    }

    private var defaultAppURLString: String {
        if let configured = Bundle.main.object(forInfoDictionaryKey: "XRDefaultWebURL") as? String,
           !configured.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            return configured.trimmingCharacters(in: .whitespacesAndNewlines)
        }
        return Self.fallbackURLString
    }

    private var activeAppURL: URL {
        let saved = UserDefaults.standard.string(forKey: Self.customURLKey)?
            .trimmingCharacters(in: .whitespacesAndNewlines)
        if let saved = saved, !saved.isEmpty, let u = URL(string: saved),
           let scheme = u.scheme?.lowercased(), scheme == "https" || scheme == "http" {
            return u
        }
        return URL(string: defaultAppURLString) ?? URL(string: Self.fallbackURLString)!
    }

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = UIColor(named: "LaunchBackground") ?? UIColor(hex: "#F5F6F2")
        setupWebView()
        setupOverlays()
        loadAppURL()
    }

    override func viewDidAppear(_ animated: Bool) {
        super.viewDidAppear(animated)
        becomeFirstResponder()
    }

    private func setupWebView() {
        let userContent = WKUserContentController()
        let weakHandler = WeakScriptMessageHandler(delegate: self)
        userContent.add(weakHandler, name: "xrTheme")
        userContent.add(weakHandler, name: "xrDownload")

        // 1. Bridge đồng bộ giao diện Sáng / Tối / Sepia sang màu thanh trạng thái & nền iOS gốc
        let themeBridgeJS = """
        (function() {
          function postTheme() {
            try {
              var theme = document.documentElement.dataset.theme || 'light';
              var meta = document.querySelector('meta[name="theme-color"]');
              var bg = meta ? (meta.getAttribute('content') || '') : '';
              if (window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.xrTheme) {
                window.webkit.messageHandlers.xrTheme.postMessage({ theme: theme, bgColor: bg });
              }
            } catch (e) {}
          }
          var obs = new MutationObserver(postTheme);
          if (document.documentElement) {
            obs.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
          }
          document.addEventListener('DOMContentLoaded', function() {
            var meta = document.querySelector('meta[name="theme-color"]');
            if (meta) obs.observe(meta, { attributes: true, attributeFilter: ['content'] });
            postTheme();
          });
          window.addEventListener('load', postTheme);
          postTheme();
        })();
        """
        userContent.addUserScript(WKUserScript(source: themeBridgeJS, injectionTime: .atDocumentEnd, forMainFrameOnly: true))

        // 2. Bridge bắt toàn bộ lượt tải blob:/data: (tải ảnh đơn, album .zip, video, xuất JSON)
        // kể cả thẻ <a> tạo động không gắn vào DOM (detached anchor.click())
        let downloadBridgeJS = """
        (function() {
          if (window.__xrIosDownloadHooked) return;
          window.__xrIosDownloadHooked = true;
          var origClick = HTMLAnchorElement.prototype.click;
          HTMLAnchorElement.prototype.click = function() {
            try {
              var href = this.getAttribute('href') || '';
              var dl = this.getAttribute('download');
              if (dl !== null && (href.indexOf('blob:') === 0 || href.indexOf('data:') === 0) &&
                  window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.xrDownload) {
                var filename = dl || 'xam-reader-file';
                var anchor = this;
                fetch(href).then(function(r) { return r.blob(); }).then(function(blob) {
                  var reader = new FileReader();
                  reader.onloadend = function() {
                    var res = String(reader.result || '');
                    var comma = res.indexOf(',');
                    if (comma > 0) {
                      window.webkit.messageHandlers.xrDownload.postMessage({
                        filename: filename,
                        mimeType: blob.type || 'application/octet-stream',
                        base64: res.slice(comma + 1)
                      });
                    }
                  };
                  reader.readAsDataURL(blob);
                }).catch(function() {
                  origClick.call(anchor);
                });
                return;
              }
            } catch (e) {}
            return origClick.apply(this, arguments);
          };
        })();
        """
        userContent.addUserScript(WKUserScript(source: downloadBridgeJS, injectionTime: .atDocumentStart, forMainFrameOnly: true))

        let config = WKWebViewConfiguration()
        config.userContentController = userContent
        config.websiteDataStore = .default()
        config.allowsInlineMediaPlayback = true
        config.allowsPictureInPictureMediaPlayback = true
        config.allowsAirPlayForMediaPlayback = true
        config.mediaTypesRequiringUserActionForPlayback = []
        config.defaultWebpagePreferences.allowsContentJavaScript = true
        config.preferences.javaScriptCanOpenWindowsAutomatically = true
        config.applicationNameForUserAgent = "Version/18.0 Mobile/15E148 Safari/604.1 XamReaderiOS/3.0"

        webView = WKWebView(frame: .zero, configuration: config)
        webView.translatesAutoresizingMaskIntoConstraints = false
        webView.navigationDelegate = self
        webView.uiDelegate = self
        webView.allowsBackForwardNavigationGestures = true
        webView.allowsLinkPreview = true
        webView.isOpaque = false
        webView.backgroundColor = .clear
        webView.scrollView.backgroundColor = .clear
        // Để CSS viewport-fit=cover + env(safe-area-inset-*) tự ôm Dynamic Island & Home Indicator
        webView.scrollView.contentInsetAdjustmentBehavior = .never
        webView.scrollView.bounces = true

        view.addSubview(webView)
        NSLayoutConstraint.activate([
            webView.topAnchor.constraint(equalTo: view.topAnchor),
            webView.bottomAnchor.constraint(equalTo: view.bottomAnchor),
            webView.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            webView.trailingAnchor.constraint(equalTo: view.trailingAnchor),
        ])
    }

    private func setupOverlays() {
        splashContainer.translatesAutoresizingMaskIntoConstraints = false
        splashContainer.backgroundColor = view.backgroundColor
        view.addSubview(splashContainer)

        spinner.translatesAutoresizingMaskIntoConstraints = false
        spinner.color = UIColor(named: "AccentColor") ?? UIColor(hex: "#1E4631")
        spinner.startAnimating()
        splashContainer.addSubview(spinner)

        errorStack.axis = .vertical
        errorStack.alignment = .center
        errorStack.spacing = 12
        errorStack.translatesAutoresizingMaskIntoConstraints = false
        errorStack.isHidden = true

        errorTitleLabel.text = "Không thể kết nối Xam Reader"
        errorTitleLabel.font = .systemFont(ofSize: 19, weight: .bold)
        errorTitleLabel.textAlignment = .center
        errorTitleLabel.numberOfLines = 0

        errorDetailLabel.font = .systemFont(ofSize: 14, weight: .regular)
        errorDetailLabel.textColor = .secondaryLabel
        errorDetailLabel.textAlignment = .center
        errorDetailLabel.numberOfLines = 0

        let retryBtn = makeActionButton(title: "Thử lại", filled: true)
        retryBtn.addTarget(self, action: #selector(retryTapped), for: .touchUpInside)

        let urlBtn = makeActionButton(title: "Đổi địa chỉ Web (Vercel)", filled: false)
        urlBtn.addTarget(self, action: #selector(changeURLTapped), for: .touchUpInside)

        let btnRow = UIStackView(arrangedSubviews: [retryBtn, urlBtn])
        btnRow.axis = .vertical
        btnRow.spacing = 10
        btnRow.alignment = .fill
        btnRow.translatesAutoresizingMaskIntoConstraints = false

        errorStack.addArrangedSubview(errorTitleLabel)
        errorStack.addArrangedSubview(errorDetailLabel)
        errorStack.addArrangedSubview(btnRow)
        splashContainer.addSubview(errorStack)

        NSLayoutConstraint.activate([
            splashContainer.topAnchor.constraint(equalTo: view.topAnchor),
            splashContainer.bottomAnchor.constraint(equalTo: view.bottomAnchor),
            splashContainer.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            splashContainer.trailingAnchor.constraint(equalTo: view.trailingAnchor),

            spinner.centerXAnchor.constraint(equalTo: splashContainer.centerXAnchor),
            spinner.centerYAnchor.constraint(equalTo: splashContainer.centerYAnchor),

            errorStack.centerXAnchor.constraint(equalTo: splashContainer.centerXAnchor),
            errorStack.centerYAnchor.constraint(equalTo: splashContainer.centerYAnchor),
            errorStack.leadingAnchor.constraint(greaterThanOrEqualTo: splashContainer.leadingAnchor, constant: 28),
            errorStack.trailingAnchor.constraint(lessThanOrEqualTo: splashContainer.trailingAnchor, constant: -28),
            btnRow.widthAnchor.constraint(equalToConstant: 240),
        ])
    }

    private func makeActionButton(title: String, filled: Bool) -> UIButton {
        let btn = UIButton(type: .system)
        btn.setTitle(title, for: .normal)
        btn.titleLabel?.font = .systemFont(ofSize: 15, weight: .semibold)
        btn.layer.cornerRadius = 14
        btn.heightAnchor.constraint(equalToConstant: 46).isActive = true
        let accent = UIColor(named: "AccentColor") ?? UIColor(hex: "#1E4631")
        if filled {
            btn.backgroundColor = accent
            btn.setTitleColor(.white, for: .normal)
        } else {
            btn.backgroundColor = .secondarySystemBackground
            btn.setTitleColor(accent, for: .normal)
        }
        return btn
    }

    func handleIncomingURL(_ url: URL) {
        if hasFinishedInitialLoad {
            openURLInApp(url)
        } else {
            pendingIncomingURL = url
        }
    }

    private func openURLInApp(_ incoming: URL) {
        let base = activeAppURL
        if incoming.host?.lowercased() == base.host?.lowercased() {
            webView.load(URLRequest(url: incoming))
            return
        }
        if var comps = URLComponents(url: base, resolvingAgainstBaseURL: false) {
            comps.queryItems = [URLQueryItem(name: "u", value: incoming.absoluteString)]
            if let wrapped = comps.url {
                webView.load(URLRequest(url: wrapped))
            }
        }
    }

    private func loadAppURL() {
        errorStack.isHidden = true
        spinner.isHidden = false
        spinner.startAnimating()
        splashContainer.isHidden = false
        splashContainer.alpha = 1

        var req = URLRequest(url: activeAppURL)
        req.cachePolicy = .useProtocolCachePolicy
        req.timeoutInterval = 25
        webView.load(req)
    }

    @objc private func retryTapped() {
        loadAppURL()
    }

    @objc private func changeURLTapped() {
        presentChangeURLAlert()
    }

    // Lắc iPhone để mở menu quản trị nhanh (Tải lại, Đổi URL Vercel, Xóa cache) mà không làm rối giao diện
    override func motionEnded(_ motion: UIEvent.EventSubtype, with event: UIEvent?) {
        super.motionEnded(motion, with: event)
        guard motion == .motionShake else { return }
        presentQuickMenu()
    }

    private func presentQuickMenu() {
        let sheet = UIAlertController(
            title: "Xam Reader iOS",
            message: "Đang mở: \(activeAppURL.absoluteString)",
            preferredStyle: .actionSheet
        )
        sheet.addAction(UIAlertAction(title: "Tải lại trang", style: .default) { [weak self] _ in
            self?.webView.reload()
        })
        sheet.addAction(UIAlertAction(title: "Về trang chủ Web App", style: .default) { [weak self] _ in
            self?.loadAppURL()
        })
        sheet.addAction(UIAlertAction(title: "Đổi địa chỉ Web (Vercel)", style: .default) { [weak self] _ in
            self?.presentChangeURLAlert()
        })
        sheet.addAction(UIAlertAction(title: "Xóa bộ nhớ đệm trang web", style: .destructive) { [weak self] _ in
            self?.clearHTTPCacheOnly()
        })
        sheet.addAction(UIAlertAction(title: "Đóng", style: .cancel))

        configurePopoverIfNeeded(sheet)
        present(sheet, animated: true)
    }

    private func presentChangeURLAlert() {
        let alert = UIAlertController(
            title: "Địa chỉ Web Xam Reader",
            message: "Nhập link Vercel hoặc để trống để quay về mặc định (\(defaultAppURLString))",
            preferredStyle: .alert
        )
        alert.addTextField { [weak self] tf in
            tf.placeholder = "https://xam-reader.vercel.app/"
            tf.text = self?.activeAppURL.absoluteString
            tf.keyboardType = .URL
            tf.autocapitalizationType = .none
            tf.autocorrectionType = .no
            tf.clearButtonMode = .whileEditing
        }
        alert.addAction(UIAlertAction(title: "Hủy", style: .cancel))
        alert.addAction(UIAlertAction(title: "Lưu & Mở", style: .default) { [weak self] _ in
            guard let self = self else { return }
            let raw = alert.textFields?.first?.text?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            if raw.isEmpty {
                UserDefaults.standard.removeObject(forKey: Self.customURLKey)
                self.loadAppURL()
                return
            }
            let normalized = raw.hasPrefix("http://") || raw.hasPrefix("https://") ? raw : "https://\(raw)"
            if URL(string: normalized) != nil {
                UserDefaults.standard.set(normalized, forKey: Self.customURLKey)
                self.loadAppURL()
            }
        })
        present(alert, animated: true)
    }

    private func clearHTTPCacheOnly() {
        // Chỉ xóa disk/memory cache & service worker cache — giữ nguyên localStorage (Đã lưu, Tiến độ, Cài đặt)
        let cacheTypes: Set<String> = [
            WKWebsiteDataTypeDiskCache,
            WKWebsiteDataTypeMemoryCache,
            WKWebsiteDataTypeOfflineWebApplicationCache,
            WKWebsiteDataTypeFetchCache,
            WKWebsiteDataTypeServiceWorkerRegistrations,
        ]
        WKWebsiteDataStore.default().removeData(ofTypes: cacheTypes, modifiedSince: .distantPast) { [weak self] in
            DispatchQueue.main.async {
                self?.loadAppURL()
            }
        }
    }

    private func applyTheme(name: String, hexColor: String) {
        let isDark = (name == "dark")
        currentStatusBarStyle = isDark ? .lightContent : .darkContent
        overrideUserInterfaceStyle = isDark ? .dark : .light

        let fallbackHex: String
        switch name {
        case "dark": fallbackHex = "#0D1112"
        case "sepia": fallbackHex = "#F3EAD8"
        default: fallbackHex = "#F5F6F2"
        }
        let color = UIColor(hex: hexColor.isEmpty ? fallbackHex : hexColor)
        view.backgroundColor = color
        splashContainer.backgroundColor = color
        webView.underPageBackgroundColor = color
        setNeedsStatusBarAppearanceUpdate()
    }

    private func presentShareSheet(for fileURL: URL) {
        var items: [Any] = [fileURL]
        let ext = fileURL.pathExtension.lowercased()
        if ["jpg", "jpeg", "png", "webp", "heic"].contains(ext),
           let data = try? Data(contentsOf: fileURL),
           let image = UIImage(data: data) {
            items = [image]
        }
        let activity = UIActivityViewController(activityItems: items, applicationActivities: nil)
        configurePopoverIfNeeded(activity)
        present(activity, animated: true)
    }

    private func configurePopoverIfNeeded(_ controller: UIViewController) {
        if let pop = controller.popoverPresentationController {
            pop.sourceView = view
            pop.sourceRect = CGRect(x: view.bounds.midX, y: view.bounds.maxY - 60, width: 1, height: 1)
            pop.permittedArrowDirections = []
        }
    }

    private func sanitizedFilename(_ raw: String, fallbackExt: String = "") -> String {
        let last = (raw as NSString).lastPathComponent
        let cleaned = last.replacingOccurrences(of: "[^A-Za-z0-9._-]", with: "_", options: .regularExpression)
            .trimmingCharacters(in: CharacterSet(charactersIn: "."))
        let base = cleaned.isEmpty ? "xam-reader-file" : cleaned
        if !fallbackExt.isEmpty && (base as NSString).pathExtension.isEmpty {
            return "\(base).\(fallbackExt)"
        }
        return base
    }

    private func extensionForMime(_ mime: String) -> String {
        let m = mime.lowercased()
        if m.contains("zip") { return "zip" }
        if m.contains("json") { return "json" }
        if m.contains("png") { return "png" }
        if m.contains("webp") { return "webp" }
        if m.contains("gif") { return "gif" }
        if m.contains("svg") { return "svg" }
        if m.contains("jpeg") || m.contains("jpg") { return "jpg" }
        if m.contains("mp4") { return "mp4" }
        if m.contains("webm") { return "webm" }
        return ""
    }

    private func openExternalURL(_ url: URL) {
        guard let scheme = url.scheme?.lowercased() else { return }
        if scheme == "http" || scheme == "https" {
            let safari = SFSafariViewController(url: url)
            safari.preferredControlTintColor = UIColor(named: "AccentColor") ?? UIColor(hex: "#1E4631")
            safari.dismissButtonStyle = .close
            present(safari, animated: true)
        } else if UIApplication.shared.canOpenURL(url) {
            UIApplication.shared.open(url, options: [:], completionHandler: nil)
        }
    }
}

// MARK: - WKScriptMessageHandler
extension WebViewController: WKScriptMessageHandler {
    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        if message.name == "xrTheme", let dict = message.body as? [String: Any] {
            let theme = dict["theme"] as? String ?? "light"
            let bgColor = dict["bgColor"] as? String ?? ""
            DispatchQueue.main.async { [weak self] in
                self?.applyTheme(name: theme, hexColor: bgColor)
            }
            return
        }

        if message.name == "xrDownload", let dict = message.body as? [String: Any],
           let base64 = dict["base64"] as? String {
            let rawName = dict["filename"] as? String ?? "xam-reader-file"
            let mime = dict["mimeType"] as? String ?? ""
            DispatchQueue.global(qos: .userInitiated).async { [weak self] in
                guard let self = self, let data = Data(base64Encoded: base64) else { return }
                let safeName = self.sanitizedFilename(rawName, fallbackExt: self.extensionForMime(mime))
                let dir = FileManager.default.temporaryDirectory.appendingPathComponent("XRDownloads", isDirectory: true)
                try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
                let dest = dir.appendingPathComponent(safeName)
                try? FileManager.default.removeItem(at: dest)
                do {
                    try data.write(to: dest, options: .atomic)
                    DispatchQueue.main.async {
                        self.presentShareSheet(for: dest)
                    }
                } catch {
                    // Bỏ qua nếu không ghi được tệp tạm
                }
            }
        }
    }
}

// MARK: - WKNavigationDelegate
extension WebViewController: WKNavigationDelegate {
    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        hasFinishedInitialLoad = true
        spinner.stopAnimating()
        if !splashContainer.isHidden {
            UIView.animate(withDuration: 0.22, animations: {
                self.splashContainer.alpha = 0
            }, completion: { _ in
                self.splashContainer.isHidden = true
            })
        }
        if let pending = pendingIncomingURL {
            pendingIncomingURL = nil
            openURLInApp(pending)
        }
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        let nsErr = error as NSError
        if nsErr.code == NSURLErrorCancelled { return }
        if !hasFinishedInitialLoad {
            spinner.stopAnimating()
            spinner.isHidden = true
            errorDetailLabel.text = "\(error.localizedDescription)\n(\(activeAppURL.host ?? activeAppURL.absoluteString))"
            errorStack.isHidden = false
            splashContainer.isHidden = false
            splashContainer.alpha = 1
        }
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        webView.reload()
    }

    func webView(
        _ webView: WKWebView,
        decidePolicyFor navigationAction: WKNavigationAction,
        decisionHandler: @escaping (WKNavigationActionPolicy) -> Void
    ) {
        if navigationAction.shouldPerformDownload {
            decisionHandler(.download)
            return
        }
        guard let url = navigationAction.request.url else {
            decisionHandler(.allow)
            return
        }
        let scheme = url.scheme?.lowercased() ?? ""
        if scheme != "http" && scheme != "https" && scheme != "about" && scheme != "blob" && scheme != "data" {
            openExternalURL(url)
            decisionHandler(.cancel)
            return
        }
        // Liên kết bấm mở tab mới (target="_blank") tới tên miền ngoài -> mở bằng SFSafariViewController trong app
        if navigationAction.targetFrame == nil {
            if url.host?.lowercased() == activeAppURL.host?.lowercased() {
                webView.load(navigationAction.request)
            } else {
                openExternalURL(url)
            }
            decisionHandler(.cancel)
            return
        }
        decisionHandler(.allow)
    }

    func webView(
        _ webView: WKWebView,
        decidePolicyFor navigationResponse: WKNavigationResponse,
        decisionHandler: @escaping (WKNavigationResponsePolicy) -> Void
    ) {
        if navigationResponse.canShowMIMEType {
            decisionHandler(.allow)
        } else {
            decisionHandler(.download)
        }
    }

    func webView(_ webView: WKWebView, navigationAction: WKNavigationAction, didBecome download: WKDownload) {
        download.delegate = self
    }

    func webView(_ webView: WKWebView, navigationResponse: WKNavigationResponse, didBecome download: WKDownload) {
        download.delegate = self
    }
}

// MARK: - WKDownloadDelegate
extension WebViewController: WKDownloadDelegate {
    func download(
        _ download: WKDownload,
        decideDestinationUsing response: URLResponse,
        suggestedFilename: String,
        completionHandler: @escaping (URL?) -> Void
    ) {
        let safeName = sanitizedFilename(suggestedFilename, fallbackExt: extensionForMime(response.mimeType ?? ""))
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("XRDownloads", isDirectory: true)
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        let dest = dir.appendingPathComponent(safeName)
        try? FileManager.default.removeItem(at: dest)
        downloadDestinations[ObjectIdentifier(download)] = dest
        completionHandler(dest)
    }

    func downloadDidFinish(_ download: WKDownload) {
        let key = ObjectIdentifier(download)
        guard let dest = downloadDestinations.removeValue(forKey: key) else { return }
        DispatchQueue.main.async { [weak self] in
            self?.presentShareSheet(for: dest)
        }
    }

    func download(_ download: WKDownload, didFailWithError error: Error, resumeData: Data?) {
        downloadDestinations.removeValue(forKey: ObjectIdentifier(download))
    }
}

// MARK: - WKUIDelegate
extension WebViewController: WKUIDelegate {
    func webView(
        _ webView: WKWebView,
        createWebViewWith configuration: WKWebViewConfiguration,
        for navigationAction: WKNavigationAction,
        windowFeatures: WKWindowFeatures
    ) -> WKWebView? {
        if let url = navigationAction.request.url {
            if url.host?.lowercased() == activeAppURL.host?.lowercased() {
                webView.load(navigationAction.request)
            } else {
                openExternalURL(url)
            }
        }
        return nil
    }

    func webView(
        _ webView: WKWebView,
        runJavaScriptAlertPanelWithMessage message: String,
        initiatedByFrame frame: WKFrameInfo,
        completionHandler: @escaping () -> Void
    ) {
        let alert = UIAlertController(title: "Xam Reader", message: message, preferredStyle: .alert)
        alert.addAction(UIAlertAction(title: "OK", style: .default) { _ in completionHandler() })
        present(alert, animated: true)
    }

    func webView(
        _ webView: WKWebView,
        runJavaScriptConfirmPanelWithMessage message: String,
        initiatedByFrame frame: WKFrameInfo,
        completionHandler: @escaping (Bool) -> Void
    ) {
        let alert = UIAlertController(title: "Xam Reader", message: message, preferredStyle: .alert)
        alert.addAction(UIAlertAction(title: "Hủy", style: .cancel) { _ in completionHandler(false) })
        alert.addAction(UIAlertAction(title: "Đồng ý", style: .default) { _ in completionHandler(true) })
        present(alert, animated: true)
    }

    func webView(
        _ webView: WKWebView,
        runJavaScriptTextInputPanelWithPrompt prompt: String,
        defaultText: String?,
        initiatedByFrame frame: WKFrameInfo,
        completionHandler: @escaping (String?) -> Void
    ) {
        let alert = UIAlertController(title: "Xam Reader", message: prompt, preferredStyle: .alert)
        alert.addTextField { tf in tf.text = defaultText }
        alert.addAction(UIAlertAction(title: "Hủy", style: .cancel) { _ in completionHandler(nil) })
        alert.addAction(UIAlertAction(title: "OK", style: .default) { _ in
            completionHandler(alert.textFields?.first?.text)
        })
        present(alert, animated: true)
    }
}

private extension UIColor {
    convenience init(hex: String) {
        var cleaned = hex.trimmingCharacters(in: .whitespacesAndNewlines)
        if cleaned.hasPrefix("#") { cleaned.removeFirst() }
        var rgb: UInt64 = 0
        guard cleaned.count == 6, Scanner(string: cleaned).scanHexInt64(&rgb) else {
            self.init(red: 0.961, green: 0.965, blue: 0.949, alpha: 1)
            return
        }
        self.init(
            red: CGFloat((rgb & 0xFF0000) >> 16) / 255.0,
            green: CGFloat((rgb & 0x00FF00) >> 8) / 255.0,
            blue: CGFloat(rgb & 0x0000FF) / 255.0,
            alpha: 1.0
        )
    }
}
