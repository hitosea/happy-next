import Foundation

public struct PermissionWindowCopy: Equatable, Sendable {
    public let windowTitle: String
    public let checkingTitle: String
    public let readyTitle: String
    public let enableTitle: String
    public let checkingSubtitle: String
    public let readySubtitle: String
    public let permissionSubtitle: String
    public let accessibilityTitle: String
    public let accessibilityDetail: String
    public let screenshotsTitle: String
    public let screenshotsDetail: String
    public let screenRecordingDescription: String
    public let allowButton: String
    public let grantedLabel: String
    public let doneButton: String
    public let dragWindowTitle: String
    public let dragAccessibilityInstruction: String
    public let dragScreenshotsInstruction: String
    public let closeButtonDescription: String

    public init(localeIdentifier: String?) {
        let normalized = (localeIdentifier ?? "")
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .lowercased()
            .replacingOccurrences(of: "_", with: "-")
        if normalized == "zh" || normalized.hasPrefix("zh-cn") || normalized.hasPrefix("zh-hans") {
            self = Self.chinese
        } else {
            self = Self.english
        }
    }

    private static let english = PermissionWindowCopy(
        windowTitle: "Enable Happy Next Computer Use",
        checkingTitle: "Checking Computer Use",
        readyTitle: "Computer Use is Ready",
        enableTitle: "Enable Happy Next Computer Use",
        checkingSubtitle: "Checking Accessibility and Screenshots.",
        readySubtitle: "Happy Next can use local apps when you ask.",
        permissionSubtitle: "Grant permissions so Happy Next can use apps when you ask.",
        accessibilityTitle: "Accessibility",
        accessibilityDetail: "Read and control app interfaces",
        screenshotsTitle: "Screenshots",
        screenshotsDetail: "Capture windows for visual state",
        screenRecordingDescription: "Screen Recording",
        allowButton: "Allow",
        grantedLabel: "Granted",
        doneButton: "Done",
        dragWindowTitle: "Drag Happy Next Computer Use",
        dragAccessibilityInstruction: "Drag Happy Next Computer Use into the list above to allow Accessibility.",
        dragScreenshotsInstruction: "Drag Happy Next Computer Use into the list above to allow Screenshots.",
        closeButtonDescription: "Close"
    )

    private static let chinese = PermissionWindowCopy(
        windowTitle: "启用 Happy Next Computer Use",
        checkingTitle: "正在检查桌面控制权限",
        readyTitle: "桌面控制权限已就绪",
        enableTitle: "启用 Happy Next Computer Use",
        checkingSubtitle: "正在检查辅助功能和屏幕录制权限",
        readySubtitle: "现在可以通过 Happy Next 远程控制此 Mac 的应用",
        permissionSubtitle: "请授予以下权限，以便 Happy Next 远程控制此 Mac 的应用",
        accessibilityTitle: "辅助功能",
        accessibilityDetail: "读取并控制应用界面",
        screenshotsTitle: "屏幕录制",
        screenshotsDetail: "捕获窗口画面与实时投屏",
        screenRecordingDescription: "屏幕录制",
        allowButton: "前往授权",
        grantedLabel: "已授权",
        doneButton: "完成",
        dragWindowTitle: "拖入 Happy Next Computer Use",
        dragAccessibilityInstruction: "将 Happy Next Computer Use 拖入上方列表以允许辅助功能",
        dragScreenshotsInstruction: "将 Happy Next Computer Use 拖入上方列表以允许屏幕录制",
        closeButtonDescription: "关闭"
    )

    private init(
        windowTitle: String,
        checkingTitle: String,
        readyTitle: String,
        enableTitle: String,
        checkingSubtitle: String,
        readySubtitle: String,
        permissionSubtitle: String,
        accessibilityTitle: String,
        accessibilityDetail: String,
        screenshotsTitle: String,
        screenshotsDetail: String,
        screenRecordingDescription: String,
        allowButton: String,
        grantedLabel: String,
        doneButton: String,
        dragWindowTitle: String,
        dragAccessibilityInstruction: String,
        dragScreenshotsInstruction: String,
        closeButtonDescription: String
    ) {
        self.windowTitle = windowTitle
        self.checkingTitle = checkingTitle
        self.readyTitle = readyTitle
        self.enableTitle = enableTitle
        self.checkingSubtitle = checkingSubtitle
        self.readySubtitle = readySubtitle
        self.permissionSubtitle = permissionSubtitle
        self.accessibilityTitle = accessibilityTitle
        self.accessibilityDetail = accessibilityDetail
        self.screenshotsTitle = screenshotsTitle
        self.screenshotsDetail = screenshotsDetail
        self.screenRecordingDescription = screenRecordingDescription
        self.allowButton = allowButton
        self.grantedLabel = grantedLabel
        self.doneButton = doneButton
        self.dragWindowTitle = dragWindowTitle
        self.dragAccessibilityInstruction = dragAccessibilityInstruction
        self.dragScreenshotsInstruction = dragScreenshotsInstruction
        self.closeButtonDescription = closeButtonDescription
    }
}
