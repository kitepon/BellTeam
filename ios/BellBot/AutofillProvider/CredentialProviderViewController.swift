import AuthenticationServices
import UIKit

/// F26 direct-entry provider (docs/architecture/modules/apple/autofill-provider.md). Shows one nonsecret label for the one pending request;
/// the credential never touches the containing app, a file, a log or the clipboard.
final class CredentialProviderViewController: ASCredentialProviderViewController {
    private let status = UILabel(), fill = UIButton(type: .system), human = UIButton(type: .system), cancel = UIButton(type: .system)
    private var session: DirectEntrySession?

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .systemBackground
        status.numberOfLines = 0; status.textAlignment = .center
        fill.setTitle(String(localized: "入力する"), for: .normal); fill.addTarget(self, action: #selector(fillTapped), for: .touchUpInside)
        human.setTitle(String(localized: "自分で入力する"), for: .normal); human.addTarget(self, action: #selector(humanTapped), for: .touchUpInside)
        cancel.setTitle(String(localized: "キャンセル"), for: .normal); cancel.addTarget(self, action: #selector(cancelTapped), for: .touchUpInside)
        let stack = UIStackView(arrangedSubviews: [status, fill, human, cancel]); stack.axis = .vertical; stack.spacing = 16
        stack.translatesAutoresizingMaskIntoConstraints = false; view.addSubview(stack)
        NSLayoutConstraint.activate([stack.centerYAnchor.constraint(equalTo: view.centerYAnchor), stack.leadingAnchor.constraint(equalTo: view.layoutMarginsGuide.leadingAnchor),
                                     stack.trailingAnchor.constraint(equalTo: view.layoutMarginsGuide.trailingAnchor)])
        fill.isHidden = true; human.isHidden = true
    }

    override func prepareCredentialList(for serviceIdentifiers: [ASCredentialServiceIdentifier]) {
        status.text = String(localized: "接続しています…")
        Task { @MainActor in
            do {
                guard let record = try DirectEntryEnrollment.load() else { return showEnrollment { [weak self] in self?.finish(.userCanceled) } }
                let session = try DirectEntrySession(record: record, services: serviceIdentifiers)
                self.session = session
                status.text = String(localized: "\(try await session.list()) を入力しますか？")
                fill.isHidden = false; human.isHidden = false
            } catch { finish(.failed) }
        }
    }

    /// First screen when the user enables the provider in Settings: shows the device key to register and takes the one-time enrollment.
    override func prepareInterfaceForExtensionConfiguration() {
        showEnrollment { [weak self] in self?.extensionContext.completeExtensionConfigurationRequest() }
    }

    /// Also shown from the first autofill request: iOS only opens the configuration UI from some Settings flows.
    private func showEnrollment(done: @escaping () -> Void) {
        let enrollment = EnrollmentViewController(done: done)
        addChild(enrollment); enrollment.view.frame = view.bounds; enrollment.view.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        view.addSubview(enrollment.view); enrollment.didMove(toParent: self)
    }

    @objc private func fillTapped() {
        fill.isEnabled = false; human.isEnabled = false
        Task { @MainActor in
            do {
                guard case .credential(let user, let password) = try await session?.select() else { return finish(.failed) }
                extensionContext.completeRequest(withSelectedCredential: ASPasswordCredential(user: user, password: password), completionHandler: nil)
                session?.close()
            } catch { finish(.failed) }
        }
    }

    @objc private func humanTapped() { Task { @MainActor in await session?.human(); finish(.userCanceled) } }
    @objc private func cancelTapped() { finish(.userCanceled) }

    private func finish(_ code: ASExtensionError.Code) {
        session?.close()
        extensionContext.cancelRequest(withError: NSError(domain: ASExtensionErrorDomain, code: code.rawValue))
    }
}

/// One-time enrollment: the PEM Sakura registers as device_key, then device id, F26 pin and ingress URL entered by the operator.
final class EnrollmentViewController: UIViewController {
    private let done: () -> Void
    private let device = UITextField(), pin = UITextField(), url = UITextField(), message = UILabel()

    init(done: @escaping () -> Void) { self.done = done; super.init(nibName: nil, bundle: nil) }
    required init?(coder: NSCoder) { nil }

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .systemBackground
        let pem = (try? DirectEntryEnrollment.deviceKey()).map { DirectEntryClient.publicKeyPEM($0.publicKey) } ?? ""
        let key = UITextView(); key.text = pem; key.isEditable = false; key.font = .monospacedSystemFont(ofSize: 11, weight: .regular)
        key.heightAnchor.constraint(equalToConstant: 110).isActive = true
        for (field, hint) in [(device, String(localized: "端末ID（登録済みのもの）")), (pin, String(localized: "F26の公開鍵（base64）")), (url, "wss://…/api/auth-mediation/provider")] {
            field.placeholder = hint; field.borderStyle = .roundedRect; field.autocapitalizationType = .none; field.autocorrectionType = .no
        }
        let save = UIButton(type: .system); save.setTitle(String(localized: "登録する"), for: .normal); save.addTarget(self, action: #selector(saveTapped), for: .touchUpInside)
        let stack = UIStackView(arrangedSubviews: [key, device, pin, url, save, message]); stack.axis = .vertical; stack.spacing = 12
        stack.translatesAutoresizingMaskIntoConstraints = false; view.addSubview(stack)
        NSLayoutConstraint.activate([stack.topAnchor.constraint(equalTo: view.safeAreaLayoutGuide.topAnchor, constant: 16), stack.leadingAnchor.constraint(equalTo: view.layoutMarginsGuide.leadingAnchor),
                                     stack.trailingAnchor.constraint(equalTo: view.layoutMarginsGuide.trailingAnchor)])
        if let record = try? DirectEntryEnrollment.load() { device.text = record.deviceID; pin.text = record.serverPin; url.text = record.providerURL }
    }

    @objc private func saveTapped() {
        do {
            try DirectEntryEnrollment.save(.init(deviceID: device.text ?? "", serverPin: pin.text ?? "", providerURL: url.text ?? ""))
            done()
        } catch { message.text = String(localized: "入力内容を確認してください。") }
    }
}
