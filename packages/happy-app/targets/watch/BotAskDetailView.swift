import SwiftUI
import WatchKit

/// Wrist-friendly decision screen for a Bot `needs_you` ask card.
/// Supports one-tap selection of recommended/preset options or Watch dictation reply,
/// sealed end-to-end with `botDomainKey` directly from the Watch.
struct BotAskDetailView: View {
  let ask: HappyBotPendingAsk
  @EnvironmentObject private var store: WatchStore
  @Environment(\.dismiss) private var dismiss

  @State private var customReply = ""
  @State private var busy = false
  @State private var failed = false

  var body: some View {
    List {
      Section {
        VStack(alignment: .leading, spacing: 4) {
          HStack(spacing: 4) {
            if let emoji = ask.botEmoji, !emoji.isEmpty {
              Text(emoji)
            } else {
              Image(systemName: "sparkles")
                .foregroundStyle(.orange)
            }
            Text(ask.botName)
              .font(.footnote)
              .foregroundStyle(.orange)
          }
          Text(ask.itemTitle)
            .font(.headline)
          if let question = ask.firstQuestion?.question, !question.isEmpty {
            Text(question)
              .font(.footnote)
              .foregroundStyle(.secondary)
          }
        }
        .padding(.vertical, 2)
      }

      if let firstQuestion = ask.firstQuestion, !firstQuestion.options.isEmpty {
        let hasExplicitRecommended = firstQuestion.options.contains(where: { $0.recommended })
        Section {
          ForEach(Array(firstQuestion.options.enumerated()), id: \.offset) { index, option in
            let isRecommended = hasExplicitRecommended ? option.recommended : index == 0
            Button {
              submit(optionIndex: index, customText: nil)
            } label: {
              VStack(alignment: .leading, spacing: 2) {
                HStack(spacing: 4) {
                  Text(option.label)
                    .font(.headline)
                  if isRecommended {
                    Text(L("Rec", "推荐"))
                      .font(.caption2)
                      .padding(.horizontal, 4)
                      .padding(.vertical, 1)
                      .background(Capsule().fill(Color.green.opacity(0.25)))
                      .foregroundStyle(.green)
                  }
                }
                if let detail = option.detail, !detail.isEmpty {
                  Text(detail)
                    .font(.caption2)
                    .foregroundStyle(.secondary)
                    .lineLimit(2)
                }
              }
              .frame(maxWidth: .infinity, alignment: .leading)
            }
            .tint(isRecommended ? .green : nil)
            .disabled(busy)
          }
        } header: {
          Text(L("Choose Decision", "选择拍板方案"))
        }
      }

      Section {
        TextField(L("Dictate Decision", "口述/输入拍板"), text: $customReply)
          .onSubmit {
            let trimmed = customReply.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !trimmed.isEmpty else { return }
            submit(optionIndex: nil, customText: trimmed)
          }
          .disabled(busy)
      }

      if failed {
        Text(L("Couldn't submit decision. Try again.", "拍板提交失败，请重试。"))
          .font(.footnote)
          .foregroundStyle(.red)
      }
    }
    .navigationTitle(L("Bot Decision", "管家拍板"))
  }

  private func submit(optionIndex: Int?, customText: String?) {
    guard let client = store.client, !busy else { return }
    busy = true
    failed = false
    WKInterfaceDevice.current().play(.click)
    Task {
      do {
        try await client.answerBotAsk(ask, optionIndex: optionIndex, customText: customText)
        WKInterfaceDevice.current().play(.success)
        await store.refresh()
        dismiss()
      } catch {
        failed = true
        busy = false
        WKInterfaceDevice.current().play(.failure)
      }
    }
  }
}
