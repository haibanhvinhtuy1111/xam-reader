import UIKit

final class SceneDelegate: UIResponder, UIWindowSceneDelegate {
    var window: UIWindow?

    func scene(
        _ scene: UIScene,
        willConnectTo session: UISceneSession,
        options connectionOptions: UIScene.ConnectionOptions
    ) {
        guard let windowScene = scene as? UIWindowScene else { return }
        let window = UIWindow(windowScene: windowScene)
        let rootVC = WebViewController()
        window.rootViewController = rootVC
        window.makeKeyAndVisible()
        self.window = window

        if let incomingURL = connectionOptions.urlContexts.first?.url {
            rootVC.handleIncomingURL(incomingURL)
        }
    }

    func scene(_ scene: UIScene, openURLContexts URLContexts: Set<UIOpenURLContext>) {
        guard let url = URLContexts.first?.url,
              let rootVC = window?.rootViewController as? WebViewController else { return }
        rootVC.handleIncomingURL(url)
    }
}
