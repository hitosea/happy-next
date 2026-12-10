import Foundation

/// The App Group the watch app shares with its complication: `group.<the iPhone app's bundle id>.watch`,
/// the watch app's bundle id being the iPhone app's with `.watchkitapp` (and the complication's
/// `.watchkitapp.widget`) after it
public enum HappyAppGroup {
  public static var identifier: String? {
    guard let bundleId = Bundle.main.bundleIdentifier,
          let range = bundleId.range(of: ".watchkitapp") else { return nil }
    return "group.\(bundleId[..<range.lowerBound]).watch"
  }

  /// What the complication shows when it cannot reach the server: the counts the watch app saw last
  public struct Snapshot: Codable {
    public var needsApproval: Int
    public var pendingBotAsks: Int
    public var running: Int
    public var updatedAt: Date

    public var totalNeedsAttention: Int {
      needsApproval + pendingBotAsks
    }

    public init(needsApproval: Int, pendingBotAsks: Int = 0, running: Int, updatedAt: Date = Date()) {
      self.needsApproval = needsApproval
      self.pendingBotAsks = pendingBotAsks
      self.running = running
      self.updatedAt = updatedAt
    }

    public init(sessions: [HappySession], pendingBotAsks: Int = 0) {
      self.init(
        needsApproval: sessions.filter { $0.status == .needsApproval }.count,
        pendingBotAsks: pendingBotAsks,
        running: sessions.filter { $0.status == .thinking }.count
      )
    }

    private enum CodingKeys: String, CodingKey {
      case needsApproval, pendingBotAsks, running, updatedAt
    }

    public init(from decoder: Decoder) throws {
      let container = try decoder.container(keyedBy: CodingKeys.self)
      needsApproval = try container.decodeIfPresent(Int.self, forKey: .needsApproval) ?? 0
      pendingBotAsks = try container.decodeIfPresent(Int.self, forKey: .pendingBotAsks) ?? 0
      running = try container.decodeIfPresent(Int.self, forKey: .running) ?? 0
      updatedAt = try container.decodeIfPresent(Date.self, forKey: .updatedAt) ?? Date()
    }
  }

  private static let snapshotKey = "snapshot"

  public static func loadSnapshot() -> Snapshot? {
    guard let identifier, let data = UserDefaults(suiteName: identifier)?.data(forKey: snapshotKey) else { return nil }
    return try? JSONDecoder().decode(Snapshot.self, from: data)
  }

  public static func save(_ snapshot: Snapshot) {
    guard let identifier, let data = try? JSONEncoder().encode(snapshot) else { return }
    UserDefaults(suiteName: identifier)?.set(data, forKey: snapshotKey)
  }
}
