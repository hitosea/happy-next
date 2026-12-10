import EXNotifications
import UIKit
import UserNotifications

/**
 * The actions of Happy's notifications, which the CLI asks for by category:
 * - `happy.permission`, on a permission request: allow, allow for the rest of the session, deny,
 *   and stop the turn;
 * - `happy.ready`, when a turn is over: a reply.
 * The answer goes straight to the server, without opening the app; an Apple Watch shows the same
 * actions on the notifications it mirrors (the reply by dictation).
 */
final class NotificationActions: NotificationDelegate {
  static let shared = NotificationActions()

  static let permissionCategory = "happy.permission"
  static let readyCategory = "happy.ready"
  static let botAskCategory = "happy.bot_ask"

  private enum Action: String {
    case allow = "happy.allow"
    case allowForSession = "happy.allowForSession"
    case deny = "happy.deny"
    case abort = "happy.abort"
    case reply = "happy.reply"
    case botAskRecommend = "happy.botAsk.recommend"
    case botAskReply = "happy.botAsk.reply"
  }

  static func registerCategories() {
    let permission = UNNotificationCategory(
      identifier: permissionCategory,
      actions: [
        UNNotificationAction(identifier: Action.allow.rawValue, title: L("Allow", "允许"), options: [.authenticationRequired]),
        UNNotificationAction(identifier: Action.allowForSession.rawValue, title: L("Allow for This Session", "本次会话总是允许"), options: [.authenticationRequired]),
        UNNotificationAction(identifier: Action.deny.rawValue, title: L("Deny", "拒绝"), options: [.destructive]),
        UNNotificationAction(identifier: Action.abort.rawValue, title: L("Stop", "中止任务"), options: [.destructive]),
      ],
      intentIdentifiers: []
    )
    let ready = UNNotificationCategory(
      identifier: readyCategory,
      actions: [
        UNTextInputNotificationAction(
          identifier: Action.reply.rawValue,
          title: L("Reply", "回复"),
          options: [.authenticationRequired],
          textInputButtonTitle: L("Send", "发送"),
          textInputPlaceholder: L("Message", "消息")
        ),
      ],
      intentIdentifiers: []
    )
    let botAsk = UNNotificationCategory(
      identifier: botAskCategory,
      actions: [
        UNNotificationAction(
          identifier: Action.botAskRecommend.rawValue,
          title: L("Use Recommended", "采用推荐方案"),
          options: [.authenticationRequired]
        ),
        UNTextInputNotificationAction(
          identifier: Action.botAskReply.rawValue,
          title: L("Reply Decision", "回复拍板"),
          options: [.authenticationRequired],
          textInputButtonTitle: L("Submit", "拍板"),
          textInputPlaceholder: L("Your decision", "输入或口述拍板意见")
        ),
      ],
      intentIdentifiers: []
    )
    let center = UNUserNotificationCenter.current()
    // Keep the categories other code registered (expo-notifications' own, if any)
    center.getNotificationCategories { existing in
      let managed: Set<String> = [permissionCategory, readyCategory, botAskCategory]
      let others = existing.filter { !managed.contains($0.identifier) }
      center.setNotificationCategories(others.union([permission, ready, botAsk]))
    }
  }

  // MARK: NotificationDelegate

  func willPresent(_ notification: UNNotification, completionHandler: @escaping (UNNotificationPresentationOptions) -> Void) -> Bool {
    false
  }

  func didReceive(_ response: UNNotificationResponse, completionHandler: @escaping () -> Void) -> Bool {
    guard let action = Action(rawValue: response.actionIdentifier) else {
      // A tap on the notification, or another app's action: left to expo-notifications
      return false
    }
    let data = Self.payload(of: response.notification.request.content.userInfo)
    let text = (response as? UNTextInputNotificationResponse)?.userText.trimmingCharacters(in: .whitespacesAndNewlines)

    if action == .botAskRecommend || action == .botAskReply {
      guard let botId = data["botId"] as? String,
            let itemId = data["itemId"] as? String else { return true }
      let askEventId = data["askEventId"] as? String
      let task = BackgroundTask(name: "happy.botAskAction")
      Task {
        await Self.performBotAsk(action, botId: botId, itemId: itemId, askEventId: askEventId, text: text)
        await MainActor.run { task.end() }
      }
      return true
    }

    guard let sessionId = data["sessionId"] as? String else { return true }
    let requestId = data["requestId"] as? String

    // expo-notifications completes the response right away, so the work asks for time of its own
    let task = BackgroundTask(name: "happy.notificationAction")
    Task {
      await Self.perform(action, sessionId: sessionId, requestId: requestId, text: text)
      await MainActor.run { task.end() }
    }
    return true
  }

  func didReceive(_ userInfo: [AnyHashable: Any], completionHandler: @escaping (UIBackgroundFetchResult) -> Void) -> Bool {
    false
  }

  func openSettings(_ notification: UNNotification?) {}
  func didRegister(_ deviceToken: String) {}
  func didFailRegistration(_ error: Error) {}

  // MARK: Answering

  private static func perform(_ action: Action, sessionId: String, requestId: String?, text: String?) async {
    guard let credentials = HappyCredentialsStore.load(), let client = HappyClient(credentials: credentials) else {
      await notifyFailure(L("Open Happy Next to sign in again.", "请打开 Happy Next 重新登录。"))
      return
    }
    do {
      switch action {
      case .allow, .allowForSession, .deny:
        guard let requestId else { return }
        let answer: HappyPermissionAnswer = action == .allow ? .allow : action == .deny ? .deny : .allowForSession
        try await client.answer(answer, requestId: requestId, sessionId: sessionId)
      case .abort:
        try await client.abort(sessionId: sessionId)
      case .reply:
        guard let text, !text.isEmpty else { return }
        try await client.send(text: text, sessionId: sessionId)
      case .botAskRecommend, .botAskReply:
        return
      }
    } catch {
      await notifyFailure(L("Couldn't reach the session. Open Happy Next to try again.", "无法连接到会话，请打开 Happy Next 重试。"))
    }
  }

  private static func performBotAsk(
    _ action: Action,
    botId: String,
    itemId: String,
    askEventId: String?,
    text: String?
  ) async {
    guard let credentials = HappyCredentialsStore.load(), let client = HappyClient(credentials: credentials) else {
      await notifyFailure(L("Open Happy Next to sign in again.", "请打开 Happy Next 重新登录。"))
      return
    }
    do {
      if action == .botAskReply {
        guard let text, !text.isEmpty else { return }
        try await client.answerBotAsk(
          botId: botId,
          itemId: itemId,
          askEventId: askEventId,
          useRecommended: false,
          customText: text
        )
      } else {
        try await client.answerBotAsk(
          botId: botId,
          itemId: itemId,
          askEventId: askEventId,
          useRecommended: true,
          customText: nil
        )
      }
    } catch {
      await notifyFailure(L("Couldn't submit your decision. Open Happy Next to answer.", "拍板提交失败，请打开 Happy Next 回复。"))
    }
  }

  /// A failed action leaves no trace otherwise: the notification it came from is already gone
  private static func notifyFailure(_ message: String) async {
    let content = UNMutableNotificationContent()
    content.title = "Happy Next"
    content.body = message
    let request = UNNotificationRequest(identifier: "happy.actionFailed", content: content, trigger: nil)
    try? await UNUserNotificationCenter.current().add(request)
  }

  /// The push's data: DooPush passes it as a JSON string under `data`, Expo as `body`, a local
  /// notification at the root
  static func payload(of userInfo: [AnyHashable: Any]) -> [String: Any] {
    if let string = userInfo["data"] as? String,
       let data = string.data(using: .utf8),
       let object = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] {
      return object
    }
    if let object = userInfo["data"] as? [String: Any] { return object }
    if let object = userInfo["body"] as? [String: Any] { return object }
    var root: [String: Any] = [:]
    for (key, value) in userInfo {
      if let key = key as? String { root[key] = value }
    }
    return root
  }
}

/// Time in the background for one piece of work, ended when the work is done or the time is up.
/// Used on the main thread only.
private final class BackgroundTask: @unchecked Sendable {
  private var identifier = UIBackgroundTaskIdentifier.invalid

  init(name: String) {
    identifier = UIApplication.shared.beginBackgroundTask(withName: name) { [weak self] in
      self?.end()
    }
  }

  func end() {
    guard identifier != .invalid else { return }
    UIApplication.shared.endBackgroundTask(identifier)
    identifier = .invalid
  }
}
