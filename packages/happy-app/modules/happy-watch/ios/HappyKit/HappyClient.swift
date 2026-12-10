import Foundation

/// Talks to the server over HTTP, the way the app does over its socket: lists the active sessions,
/// reads and sends messages, and answers permissions and aborts turns through `/v1/rpc`
public actor HappyClient {
  public nonisolated let credentials: HappyCredentials
  private let keys: HappyAccountKeys
  private let urlSession: URLSession
  private var ciphers: [String: SessionCipher] = [:]
  private var flavors: [String: String] = [:]
  /// What was decrypted before, by its ciphertext: a session's key (opening one is a key agreement),
  /// and its metadata and state, which the list reads again every few seconds mostly unchanged
  private var keyCache: [String: SessionCipher] = [:]
  private var plainCache: [String: [String: Any]] = [:]

  public init?(credentials: HappyCredentials, urlSession: URLSession = .shared) {
    guard let keys = HappyAccountKeys(secret: credentials.secret) else { return nil }
    self.credentials = credentials
    self.keys = keys
    self.urlSession = urlSession
  }

  // MARK: Sessions

  /// The sessions active in the last 15 minutes, with the pins the app put on them if asked
  public func activeSessions(withPins: Bool = false) async throws -> [HappySession] {
    async let pins = withPins ? sessionPins() : [:]
    let response = try await request("GET", "/v2/sessions/active?limit=50")
    guard let list = response["sessions"] as? [[String: Any]] else { throw HappyError.badResponse }
    let sessions = list.compactMap(session)
    // Keep only what the sessions listed now are sealed with
    let current = Set(list.flatMap { [$0["metadata"], $0["agentState"]].compactMap { $0 as? String } })
    plainCache = plainCache.filter { current.contains($0.key) }
    let pinnedAt = await pins
    return sessions.map { session in
      var session = session
      session.pinnedAt = pinnedAt[session.id]
      return session
    }
  }

  /// The sessions pinned in the app (`session-appearance:v1` in the account's key-value store, base64
  /// JSON with each session's marks), by when each was pinned; none when they can't be read
  private func sessionPins() async -> [String: Date] {
    guard let response = try? await request("GET", "/v1/kv/session-appearance:v1"),
          let value = response["value"] as? String,
          let data = Data(base64Encoded: value),
          let document = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
          let sessions = document["sessions"] as? [String: Any] else { return [:] }
    return sessions.compactMapValues { entry in
      ((entry as? [String: Any])?["pinnedAt"] as? Double).map { Date(timeIntervalSince1970: $0 / 1000) }
    }
  }

  public func session(id: String) async throws -> HappySession? {
    try await activeSessions().first { $0.id == id }
  }

  private func session(_ json: [String: Any]) -> HappySession? {
    let sealedKey = json["dataEncryptionKey"] as? String
    guard let id = json["id"] as? String,
          let cipher = sealedKey.flatMap({ keyCache[$0] }) ?? keys.sessionCipher(dataEncryptionKey: sealedKey) else { return nil }
    ciphers[id] = cipher
    if let sealedKey { keyCache[sealedKey] = cipher }

    func open(_ field: String) -> [String: Any] {
      guard let sealed = json[field] as? String else { return [:] }
      if let plain = plainCache[sealed] { return plain }
      let plain = cipher.decrypt(base64: sealed) as? [String: Any] ?? [:]
      plainCache[sealed] = plain
      return plain
    }
    let metadata = open("metadata")
    let agentState = open("agentState")
    let flavor = metadata["flavor"] as? String
    flavors[id] = flavor

    let path = metadata["path"] as? String ?? ""
    let folder = path.split(separator: "/").last.map(String.init) ?? ""
    let title = ((metadata["summary"] as? [String: Any])?["text"] as? String).flatMap { $0.isEmpty ? nil : $0 }
      ?? (metadata["name"] as? String).flatMap { $0.isEmpty ? nil : $0 }
      ?? (folder.isEmpty ? id : folder)
    let host = metadata["host"] as? String ?? ""
    let detail = [host, folder].filter { !$0.isEmpty }.joined(separator: " · ")

    let requests = (agentState["requests"] as? [String: Any] ?? [:])
      .compactMap { key, value in (value as? [String: Any]).map { HappyPermissionRequest(id: key, record: $0) } }
      .sorted { $0.createdAt < $1.createdAt }

    // `agentModelName`: an ACP agent names its model by a code its `models` list spells out. Qoder
    // gives only the code it runs (`currentModelCode`), and its reasoning as a thought level.
    func name(_ code: String?, in list: String) -> String? {
      (metadata[list] as? [[String: Any]])?.first { $0["code"] as? String == code }?["value"] as? String ?? code
    }
    let model = name(metadata["model"] as? String ?? metadata["currentModelCode"] as? String, in: "models")?
      .replacingOccurrences(of: " (default)", with: "")
    let reasoningEffort = metadata["reasoningEffort"] as? String ?? metadata["currentThoughtLevelCode"] as? String
    let machineId = metadata["machineId"] as? String ?? ""
    let avatarId = !machineId.isEmpty && !path.isEmpty ? "\(machineId):\(path)" : id

    func date(_ key: String) -> Date? {
      (json[key] as? Double).map { Date(timeIntervalSince1970: $0 / 1000) }
    }
    let activeAt = date("activeAt") ?? Date()
    return HappySession(
      id: id,
      title: title,
      detail: detail,
      flavor: flavor,
      model: model,
      reasoningEffort: reasoningEffort,
      avatarId: avatarId,
      sessionIcon: (metadata["sessionIcon"] as? String).flatMap { $0.isEmpty ? nil : $0 },
      thinking: json["thinking"] as? Bool ?? false,
      activeAt: activeAt,
      lastMessageAt: date("lastMessageAt") ?? date("createdAt") ?? activeAt,
      requests: requests
    )
  }

  // MARK: Messages

  /// A page of a session's messages that carry text, oldest first: the last `limit` records, or
  /// those before the record `before`. Asked for the records sent as text alone, which leaves out
  /// the tool calls and their output where the server keeps what records are; one that doesn't, or
  /// a record sent before it did, comes as it is and is sorted here.
  public func messages(sessionId: String, before: Int? = nil, limit: Int = 40) async throws -> HappyMessagePage {
    let cipher = try await cipher(for: sessionId)
    let cursor = before.map { "&before_seq=\($0)" } ?? ""
    let response = try await request("GET", "/v3/sessions/\(sessionId)/messages?kind=text&limit=\(limit)\(cursor)")
    guard let list = response["messages"] as? [[String: Any]] else { throw HappyError.badResponse }
    let messages = list.compactMap { json -> HappyMessage? in
      guard let id = json["id"] as? String,
            let content = json["content"] as? [String: Any],
            content["t"] as? String == "encrypted",
            let sealed = content["c"] as? String,
            let record = cipher.decrypt(base64: sealed) as? [String: Any],
            let entry = HappyMessage.text(ofRecord: record) else { return nil }
      let trimmed = entry.1.trimmingCharacters(in: .whitespacesAndNewlines)
      guard !trimmed.isEmpty else { return nil }
      return HappyMessage(
        id: id,
        seq: json["seq"] as? Int ?? 0,
        role: entry.0,
        text: trimmed,
        createdAt: Date(timeIntervalSince1970: (json["createdAt"] as? Double ?? 0) / 1000)
      )
    }
    .sorted { $0.seq < $1.seq }
    return HappyMessagePage(
      messages: messages,
      recordCount: list.count,
      oldestSeq: list.compactMap { $0["seq"] as? Int }.min(),
      hasMore: response["hasMore"] as? Bool ?? (list.count == limit)
    )
  }

  /// Sends a message as the user, in the mode and with the model the session is already in
  public func send(text: String, sessionId: String) async throws {
    let cipher = try await cipher(for: sessionId)
    let record: [String: Any] = [
      "role": "user",
      "content": ["type": "text", "text": text],
      "meta": ["sentFrom": "watch"],
    ]
    let body: [String: Any] = [
      "messages": [[
        "content": try cipher.encrypt(record),
        "localId": UUID().uuidString.lowercased(),
        "trackCliDelivery": true,
        "kind": "text",
      ]],
    ]
    _ = try await request("POST", "/v3/sessions/\(sessionId)/messages", body: body)
  }

  // MARK: Permissions

  public func answer(_ answer: HappyPermissionAnswer, request permission: HappyPermissionRequest, sessionId: String) async throws {
    let isCodex = flavors[sessionId] == "codex" || permission.tool.hasPrefix("Codex")
    var params: [String: Any] = ["id": permission.id]
    switch answer {
    case .allow:
      params["approved"] = true
      if isCodex { params["decision"] = "approved" }
    case .allowForSession:
      params["approved"] = true
      params["decision"] = "approved_for_session"
      if !isCodex {
        // The CLI keeps the rule for the rest of the session: the command for a shell tool, the tool otherwise
        params["allowTools"] = [permission.shellCommand.map { "Bash(\($0))" } ?? permission.tool]
      }
    case .deny:
      params["approved"] = false
    }
    _ = try await rpc(sessionId: sessionId, method: "permission", params: params)
  }

  /// Answers a permission known only by its id (from a notification), reading it from the session
  public func answer(_ answer: HappyPermissionAnswer, requestId: String, sessionId: String) async throws {
    guard let permission = try await session(id: sessionId)?.requests.first(where: { $0.id == requestId }) else {
      // Already answered elsewhere, or the session is gone
      return
    }
    try await self.answer(answer, request: permission, sessionId: sessionId)
  }

  /// Stops the agent's turn, the way the app's stop button does
  public func abort(sessionId: String) async throws {
    _ = try await rpc(sessionId: sessionId, method: "abort", params: [
      "reason": "The user doesn't want to proceed with this tool use. The tool use was rejected (eg. if it was a file edit, the new_string was NOT written to the file). STOP what you are doing and wait for the user to tell you how to proceed.",
    ])
  }

  // MARK: Bots (E2EE via botDomainKey)

  /// Lists pending `needs_you` decision cards across all active account-level Bots.
  public func pendingBotAsks() async throws -> [HappyBotPendingAsk] {
    let response = try await request("GET", "/v1/bots")
    guard let rawBots = response["bots"] as? [[String: Any]] else { return [] }

    var asks: [HappyBotPendingAsk] = []
    for rawBot in rawBots {
      guard let botId = rawBot["id"] as? String,
            (rawBot["status"] as? String) == "active" else { continue }
      let counts = rawBot["itemCounts"] as? [String: Any]
      let needsYou = counts?["needs_you"] as? Int ?? 0
      guard needsYou > 0 else { continue }

      let config = keys.openBotDomain(rawBot["sealedConfig"] as? String)
      let botName = (config?["name"] as? String).flatMap { $0.isEmpty ? nil : $0 }
        ?? (rawBot["slug"] as? String)
        ?? "Bot"
      let botEmoji = (config?["avatarEmoji"] as? String).flatMap { $0.isEmpty ? nil : $0 }
      let homeSessionId = rawBot["homeSessionId"] as? String

      if let items = try? await botPendingAsks(
        botId: botId,
        botName: botName,
        botEmoji: botEmoji,
        homeSessionId: homeSessionId
      ) {
        asks.append(contentsOf: items)
      }
    }
    return asks.sorted { $0.createdAt > $1.createdAt }
  }

  private func botPendingAsks(
    botId: String,
    botName: String,
    botEmoji: String?,
    homeSessionId: String?
  ) async throws -> [HappyBotPendingAsk] {
    let encodedBotId = botId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? botId
    let response = try await request("GET", "/v1/bots/\(encodedBotId)/items?includeEvents=true")
    guard let rawItems = response["items"] as? [[String: Any]] else { return [] }

    var results: [HappyBotPendingAsk] = []
    for rawItem in rawItems {
      guard let itemId = rawItem["id"] as? String,
            (rawItem["status"] as? String) == "needs_you",
            let rawEvents = rawItem["events"] as? [[String: Any]] else { continue }

      let body = keys.openBotDomain(rawItem["sealedBody"] as? String)
      let itemTitle = (body?["title"] as? String).flatMap { $0.isEmpty ? nil : $0 } ?? L("Bot Decision", "管家待拍板")
      let itemDescription = (body?["description"] as? String).flatMap { $0.isEmpty ? nil : $0 }

      var latestAskId: String?
      var latestAskSummary: String?
      var latestAskQuestions: [HappyBotAskQuestion] = []
      var latestAskCreatedAt = Date()
      var answeredAfter = false

      for rawEvent in rawEvents {
        let kind = rawEvent["kind"] as? String ?? ""
        if kind == "ask",
           let eventId = rawEvent["id"] as? String,
           let payload = keys.openBotDomain(rawEvent["sealedPayload"] as? String),
           let askObj = payload["ask"] as? [String: Any],
           let rawQuestions = askObj["questions"] as? [[String: Any]] {
          let parsedQuestions = rawQuestions.compactMap { q -> HappyBotAskQuestion? in
            guard let qid = q["id"] as? String,
                  let questionText = (q["question"] as? String) ?? (q["prompt"] as? String) else { return nil }
            let rawOptions = q["options"] as? [[String: Any]] ?? []
            let options = rawOptions.enumerated().compactMap { idx, opt -> HappyBotAskOption? in
              guard let label = opt["label"] as? String, !label.isEmpty else { return nil }
              let optionId = (opt["id"] as? String).flatMap { $0.isEmpty ? nil : $0 } ?? "opt-\(idx)"
              return HappyBotAskOption(
                id: optionId,
                label: label,
                detail: (opt["detail"] as? String) ?? (opt["description"] as? String),
                recommended: opt["recommended"] as? Bool ?? false
              )
            }
            return HappyBotAskQuestion(
              id: qid,
              question: questionText,
              options: options,
              multiSelect: q["multiSelect"] as? Bool ?? false,
              allowCustom: q["allowCustom"] as? Bool ?? true
            )
          }
          if !parsedQuestions.isEmpty {
            latestAskId = eventId
            latestAskSummary = (askObj["summary"] as? String).flatMap { $0.isEmpty ? nil : $0 }
            latestAskQuestions = parsedQuestions
            if let ms = rawEvent["createdAt"] as? Double {
              latestAskCreatedAt = Date(timeIntervalSince1970: ms / 1000)
            }
            answeredAfter = false
          }
        } else if kind == "answer", latestAskId != nil {
          answeredAfter = true
        }
      }

      if let askEventId = latestAskId, !answeredAfter, !latestAskQuestions.isEmpty {
        results.append(HappyBotPendingAsk(
          botId: botId,
          botName: botName,
          botEmoji: botEmoji,
          homeSessionId: homeSessionId,
          itemId: itemId,
          itemTitle: itemTitle,
          itemDescription: itemDescription,
          askSummary: latestAskSummary,
          askEventId: askEventId,
          questions: latestAskQuestions,
          createdAt: latestAskCreatedAt
        ))
      }
    }
    return results
  }

  /// Submits an E2EE `answer` event matching `BotItemAnswerSchema` for a pending Bot decision card (`needs_you`).
  public func answerBotAsk(
    _ ask: HappyBotPendingAsk,
    optionIndex: Int? = nil,
    useRecommended: Bool = false,
    customText: String? = nil
  ) async throws {
    let trimmedCustom = customText?.trimmingCharacters(in: .whitespacesAndNewlines)
    var answerEntries: [[String: Any]] = []

    for question in ask.questions {
      if let optionIndex, optionIndex >= 0, optionIndex < question.options.count {
        answerEntries.append([
          "questionId": question.id,
          "selectedOptionIds": [question.options[optionIndex].id],
        ])
      } else if useRecommended, let rec = question.recommendedOption {
        answerEntries.append([
          "questionId": question.id,
          "selectedOptionIds": [rec.id],
        ])
      } else if let trimmedCustom, !trimmedCustom.isEmpty {
        answerEntries.append([
          "questionId": question.id,
          "selectedOptionIds": [] as [String],
          "customText": trimmedCustom,
        ])
      } else if let rec = question.recommendedOption {
        answerEntries.append([
          "questionId": question.id,
          "selectedOptionIds": [rec.id],
        ])
      } else {
        throw HappyError.badResponse
      }
    }

    var answerPayload: [String: Any] = [
      "askEventId": ask.askEventId,
      "answers": answerEntries,
    ]
    if let trimmedCustom, !trimmedCustom.isEmpty, optionIndex != nil || useRecommended {
      answerPayload["note"] = trimmedCustom
    }

    let sealedPayload = try keys.sealBotDomain([
      "text": "",
      "answer": answerPayload,
    ])
    let requestId = "watch-\(ask.askEventId)-\(Int(Date().timeIntervalSince1970 * 1000))"
    let encodedBotId = ask.botId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? ask.botId
    let encodedItemId = ask.itemId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? ask.itemId

    _ = try await request("POST", "/v1/bots/\(encodedBotId)/items/\(encodedItemId)/events", body: [
      "kind": "answer",
      "authorKind": "owner",
      "requestId": requestId,
      "sealedPayload": sealedPayload,
    ])
  }

  /// Answers a Bot decision known only by IDs from a push notification (lock-screen / Watch quick action).
  public func answerBotAsk(
    botId: String,
    itemId: String,
    askEventId: String?,
    useRecommended: Bool,
    customText: String?
  ) async throws {
    let asks = try await botPendingAsks(botId: botId, botName: "Bot", botEmoji: nil, homeSessionId: nil)
    guard let target = asks.first(where: { $0.itemId == itemId && (askEventId == nil || $0.askEventId == askEventId) })
            ?? asks.first(where: { $0.itemId == itemId }) else {
      // Already answered elsewhere
      return
    }
    try await answerBotAsk(
      target,
      optionIndex: nil,
      useRecommended: useRecommended,
      customText: customText
    )
  }

  private func rpc(sessionId: String, method: String, params: [String: Any]) async throws -> Any? {
    let cipher = try await cipher(for: sessionId)
    let response = try await request("POST", "/v1/rpc", body: [
      "method": "\(sessionId):\(method)",
      "params": try cipher.encrypt(params),
    ])
    guard response["ok"] as? Bool == true else {
      throw HappyError.rpc(response["error"] as? String ?? "RPC failed")
    }
    return (response["result"] as? String).flatMap { cipher.decrypt(base64: $0) }
  }

  private func cipher(for sessionId: String) async throws -> SessionCipher {
    if let cipher = ciphers[sessionId] { return cipher }
    _ = try await activeSessions()
    guard let cipher = ciphers[sessionId] else { throw HappyError.encryption }
    return cipher
  }

  // MARK: HTTP

  private func request(_ method: String, _ path: String, body: [String: Any]? = nil) async throws -> [String: Any] {
    let base = credentials.serverUrl.hasSuffix("/") ? String(credentials.serverUrl.dropLast()) : credentials.serverUrl
    guard let url = URL(string: base + path) else { throw HappyError.badResponse }
    var request = URLRequest(url: url, timeoutInterval: 25)
    request.httpMethod = method
    request.setValue("Bearer \(credentials.token)", forHTTPHeaderField: "Authorization")
    if let body {
      request.setValue("application/json", forHTTPHeaderField: "Content-Type")
      request.httpBody = try JSONSerialization.data(withJSONObject: body)
    }
    let (data, response) = try await urlSession.data(for: request)
    let status = (response as? HTTPURLResponse)?.statusCode ?? 0
    guard (200..<300).contains(status) else { throw HappyError.http(status) }
    return (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] ?? [:]
  }
}
