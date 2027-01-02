import ExpoModulesCore
import ObjectiveC.runtime
import UIKit
import Darwin

// MARK: - ChatScrollAnchorView: Lightweight Native Anchor / Dock / ScrollsToTop Coordinator
//
// Wraps an official React Native <ScrollView> (preserving official RCTScrollViewComponentView +
// C++ ScrollViewShadowNode) to provide native-frame anchor compensation, explicit KeyboardDock
// scroll view registration, and iOS status-bar scrollsToTop coordination.

public class ChatScrollAnchorViewModule: Module {
  static let capabilityVersion = 1

  public func definition() -> ModuleDefinition {
    Name("ChatScrollAnchorView")

    Constants([
      "capabilityVersion": Self.capabilityVersion
    ])

    View(ChatScrollAnchorView.self) {
      Events("onAnchorSettled", "onScrollsToTopChange")

      Prop("dockId") { (view: ChatScrollAnchorView, dockId: String?) in
        view.dockId = dockId
      }

      Prop("scrollsToTopEnabled") { (view: ChatScrollAnchorView, enabled: Bool?) in
        view.scrollsToTopEnabled = enabled ?? true
      }

      Prop("windowEpoch") { (view: ChatScrollAnchorView, epoch: Int?) in
        view.stageWindowEpoch(epoch ?? 0)
      }

      Prop("anchorTransaction") { (view: ChatScrollAnchorView, raw: [String: Any]?) in
        view.stageAnchorTransaction(raw)
      }

      OnViewDidUpdateProps { (view: ChatScrollAnchorView) in
        view.commitPendingProps()
      }

      AsyncFunction("captureAnchor") { (view: ChatScrollAnchorView, itemId: String) -> [String: Any] in
        view.captureAnchor(itemId: itemId)
      }.runOnQueue(.main)

      AsyncFunction("inspectItemGeometry") { (view: ChatScrollAnchorView, itemId: String, descendantTestId: String?) -> [String: Any] in
        view.inspectItemGeometry(itemId: itemId, descendantTestId: descendantTestId)
      }.runOnQueue(.main)

      AsyncFunction("getDiagnostics") { (view: ChatScrollAnchorView) -> [String: Any] in
        view.getDiagnostics()
      }.runOnQueue(.main)

      AsyncFunction("clearAnchor") { (view: ChatScrollAnchorView) in
        view.clearAnchor()
      }.runOnQueue(.main)
    }
  }
}

private struct ChatScrollAnchorTransaction {
  let token: String
  let reason: String
  let itemId: String
  let targetViewportY: CGFloat
  let windowEpoch: Int
  var compensationPasses: Int = 0
  let startedAt: CFTimeInterval = CACurrentMediaTime()
}

/// Weak proxy registered with `RCTScrollViewComponentView` (`addScrollListener:`) or
/// `RCTEnhancedScrollView.delegateSplitter` so `ChatScrollAnchorView` can safely unregister on
/// detach/deinit without passing a deallocating `self` into Objective-C.
private final class ScrollViewDelegateProxy: NSObject, UIScrollViewDelegate {
  weak var owner: ChatScrollAnchorView?

  init(owner: ChatScrollAnchorView) {
    self.owner = owner
  }

  func scrollViewWillBeginDragging(_ scrollView: UIScrollView) {
    owner?.handleWillBeginDragging(scrollView)
  }

  func scrollViewShouldScrollToTop(_ scrollView: UIScrollView) -> Bool {
    return owner?.handleShouldScrollToTop(scrollView) ?? true
  }

  func scrollViewDidScrollToTop(_ scrollView: UIScrollView) {
    owner?.handleDidScrollToTop(scrollView)
  }
}

/// Weak target proxy so `CADisplayLink` never retains `ChatScrollAnchorView`.
private final class WeakDisplayLinkProxy: NSObject {
  weak var owner: ChatScrollAnchorView?

  init(owner: ChatScrollAnchorView) {
    self.owner = owner
  }

  @objc func onTick() {
    owner?.onSettleTick()
  }
}

private enum DelegateRegistrationMode: String {
  case none = "none"
  case scrollListenerHost = "scroll_listener_host"
  case delegateSplitter = "delegate_splitter"
}

public final class ChatScrollAnchorView: ExpoView {
  static let dockRegistrationNotification = Notification.Name("HappyChatListScrollViewDidRegister")
  private static let dockIdentifierPrefix = "happy.chatlist.dock."
  private static let addScrollListenerSelector = NSSelectorFromString("addScrollListener:")
  private static let removeScrollListenerSelector = NSSelectorFromString("removeScrollListener:")
  private static let delegateSplitterSelector = NSSelectorFromString("delegateSplitter")
  private static let addDelegateSelector = NSSelectorFromString("addDelegate:")
  private static let removeDelegateSelector = NSSelectorFromString("removeDelegate:")

  let onAnchorSettled = EventDispatcher()
  let onScrollsToTopChange = EventDispatcher()

  private weak var attachedScrollView: UIScrollView?
  private weak var attachedScrollListenerHost: UIView?
  private var delegateProxy: ScrollViewDelegateProxy?
  private var delegateRegistrationMode: DelegateRegistrationMode = .none

  // Saved original values on the attached UIScrollView so detach cleanly restores them before
  // Fabric view recycling.
  private var originalScrollsToTop: Bool?
  private var originalAccessibilityIdentifier: String?
  private var didOverrideAccessibilityIdentifier: Bool = false
  private var appliedDockIdentifier: String?

  private var contentSizeObservation: NSKeyValueObservation?
  private var anchorCenterObservation: NSKeyValueObservation?
  private var anchorBoundsObservation: NSKeyValueObservation?
  private weak var observedAnchorView: UIView?
  private var settleLink: CADisplayLink?
  private var settleFramesRemaining: Int = 0

  // Staged props committed atomically in OnViewDidUpdateProps to eliminate prop arrival ordering
  // races between `windowEpoch` and `anchorTransaction`.
  private var stagedWindowEpoch: Int?
  private var hasStagedAnchorTransaction: Bool = false
  private var stagedAnchorTransactionRaw: [String: Any]?

  var dockId: String? {
    didSet {
      applyDockId()
    }
  }

  var scrollsToTopEnabled: Bool = true {
    didSet {
      attachedScrollView?.scrollsToTop = scrollsToTopEnabled
    }
  }

  private var windowEpoch: Int = 0
  private var activeAnchor: ChatScrollAnchorTransaction?
  private var isScrollingToTop: Bool = false
  private var isApplyingCompensation: Bool = false
  private var scrollsToTopCount: Int = 0
  private var willBeginDraggingCount: Int = 0
  private var delegateCallbackCount: Int = 0
  private var totalCompensations: Int = 0
  private var negativeClampsCount: Int = 0

  public required init(appContext: AppContext? = nil) {
    super.init(appContext: appContext)
    clipsToBounds = false
  }

  deinit {
    settleLink?.invalidate()
    settleLink = nil
    contentSizeObservation?.invalidate()
    contentSizeObservation = nil
    anchorCenterObservation?.invalidate()
    anchorCenterObservation = nil
    anchorBoundsObservation?.invalidate()
    anchorBoundsObservation = nil

    // Never pass `self` into Objective-C during deinit; detach the standalone proxy and restore
    // overwritten scrollView state on the main thread using captured values only.
    let mode = delegateRegistrationMode
    let sv = attachedScrollView
    let host = attachedScrollListenerHost
    let proxy = delegateProxy
    let origScrollsToTop = originalScrollsToTop
    let didOverrideId = didOverrideAccessibilityIdentifier
    let appliedId = appliedDockIdentifier
    let origId = originalAccessibilityIdentifier

    proxy?.owner = nil

    if mode != .none || sv != nil {
      let cleanupBlock = {
        if let proxy = proxy {
          switch mode {
          case .scrollListenerHost:
            if let host = host {
              Self.removeScrollListener(proxy, from: host)
            }
          case .delegateSplitter:
            if let sv = sv {
              Self.removeDelegateFromSplitter(proxy, from: sv)
            }
          case .none:
            break
          }
        }
        if let sv = sv {
          if let origScrollsToTop = origScrollsToTop {
            sv.scrollsToTop = origScrollsToTop
          }
          if didOverrideId, let appliedId = appliedId, sv.accessibilityIdentifier == appliedId {
            sv.accessibilityIdentifier = origId
          }
        }
      }
      if Thread.isMainThread {
        cleanupBlock()
      } else {
        DispatchQueue.main.async(execute: cleanupBlock)
      }
    }
  }

  public override func didMoveToWindow() {
    super.didMoveToWindow()
    if window != nil {
      attachToInnerScrollViewIfNeeded()
      if activeAnchor != nil {
        rebindAnchorViewObservation()
        compensateAnchorIfNeeded()
      }
    } else {
      detachScrollView()
    }
  }

  public override func layoutSubviews() {
    super.layoutSubviews()
    guard window != nil else { return }
    attachToInnerScrollViewIfNeeded()
    if activeAnchor != nil {
      rebindAnchorViewObservation()
      compensateAnchorIfNeeded()
    }
  }

  // MARK: - Objective-C Runtime Helpers (RN 0.81 Compatible)

  /// Checks the Objective-C class method table directly rather than `responds(to:)`, because RN 0.81's
  /// `RCTGenericDelegateSplitter` overrides `respondsToSelector:` to query its internal delegates.
  private static func supportsInstanceMethod(_ object: AnyObject, selector: Selector) -> Bool {
    guard let cls: AnyClass = object_getClass(object) else { return false }
    return class_getInstanceMethod(cls, selector) != nil
  }

  private static func addScrollListener(_ delegate: NSObject, to host: UIView) -> Bool {
    guard supportsInstanceMethod(host, selector: addScrollListenerSelector),
          supportsInstanceMethod(host, selector: removeScrollListenerSelector) else {
      return false
    }
    _ = host.perform(addScrollListenerSelector, with: delegate)
    return true
  }

  private static func removeScrollListener(_ delegate: NSObject, from host: UIView) {
    guard supportsInstanceMethod(host, selector: removeScrollListenerSelector) else { return }
    _ = host.perform(removeScrollListenerSelector, with: delegate)
  }

  private static func addDelegateToSplitter(_ delegate: NSObject, to scrollView: UIScrollView) -> Bool {
    guard supportsInstanceMethod(scrollView, selector: delegateSplitterSelector),
          let splitter = scrollView.perform(delegateSplitterSelector)?.takeUnretainedValue() as? NSObject,
          supportsInstanceMethod(splitter, selector: addDelegateSelector),
          supportsInstanceMethod(splitter, selector: removeDelegateSelector) else {
      return false
    }
    _ = splitter.perform(addDelegateSelector, with: delegate)
    return true
  }

  private static func removeDelegateFromSplitter(_ delegate: NSObject, from scrollView: UIScrollView) {
    guard supportsInstanceMethod(scrollView, selector: delegateSplitterSelector),
          let splitter = scrollView.perform(delegateSplitterSelector)?.takeUnretainedValue() as? NSObject,
          supportsInstanceMethod(splitter, selector: removeDelegateSelector) else {
      return
    }
    _ = splitter.perform(removeDelegateSelector, with: delegate)
  }

  // MARK: - Inner Official RCTScrollView Discovery

  private func findScrollListenerHost(for scrollView: UIScrollView) -> UIView? {
    var current: UIView? = scrollView.superview
    while let view = current {
      if Self.supportsInstanceMethod(view, selector: Self.addScrollListenerSelector),
         Self.supportsInstanceMethod(view, selector: Self.removeScrollListenerSelector) {
        return view
      }
      if view === self { break }
      current = view.superview
    }
    return nil
  }

  private func attachToInnerScrollViewIfNeeded() {
    if let existing = attachedScrollView {
      if existing.isDescendant(of: self) {
        applyDockId()
        existing.scrollsToTop = scrollsToTopEnabled
        return
      }
      // The previously attached ScrollView no longer belongs to this container; detach immediately
      // even if a replacement ScrollView has not mounted yet.
      detachScrollView()
    }

    guard let found = findInnerScrollView(in: self) else { return }
    attachedScrollView = found
    originalScrollsToTop = found.scrollsToTop
    originalAccessibilityIdentifier = found.accessibilityIdentifier
    didOverrideAccessibilityIdentifier = false
    appliedDockIdentifier = nil

    found.scrollsToTop = scrollsToTopEnabled
    applyDockId()

    // Prefer official RCTScrollViewComponentView `addScrollListener:` (RN 0.81), falling back to
    // RCTEnhancedScrollView.delegateSplitter checked via ObjC runtime method lookup.
    let proxy = delegateProxy ?? ScrollViewDelegateProxy(owner: self)
    proxy.owner = self
    delegateProxy = proxy

    if let host = findScrollListenerHost(for: found), Self.addScrollListener(proxy, to: host) {
      attachedScrollListenerHost = host
      delegateRegistrationMode = .scrollListenerHost
    } else if Self.addDelegateToSplitter(proxy, to: found) {
      attachedScrollListenerHost = nil
      delegateRegistrationMode = .delegateSplitter
    } else {
      attachedScrollListenerHost = nil
      delegateRegistrationMode = .none
    }

    contentSizeObservation = found.observe(\.contentSize, options: [.new]) { [weak self] _, _ in
      self?.compensateAnchorIfNeeded()
    }
  }

  private func detachScrollView() {
    stopSettleLink()
    contentSizeObservation?.invalidate()
    contentSizeObservation = nil
    clearAnchorViewObservation()
    isScrollingToTop = false

    if let proxy = delegateProxy {
      switch delegateRegistrationMode {
      case .scrollListenerHost:
        if let host = attachedScrollListenerHost {
          Self.removeScrollListener(proxy, from: host)
        }
      case .delegateSplitter:
        if let sv = attachedScrollView {
          Self.removeDelegateFromSplitter(proxy, from: sv)
        }
      case .none:
        break
      }
    }

    if let sv = attachedScrollView {
      if let origScrollsToTop = originalScrollsToTop {
        sv.scrollsToTop = origScrollsToTop
      }
      if didOverrideAccessibilityIdentifier,
         let applied = appliedDockIdentifier,
         sv.accessibilityIdentifier == applied {
        sv.accessibilityIdentifier = originalAccessibilityIdentifier
      }
    }

    delegateRegistrationMode = .none
    attachedScrollListenerHost = nil
    attachedScrollView = nil
    originalScrollsToTop = nil
    originalAccessibilityIdentifier = nil
    didOverrideAccessibilityIdentifier = false
    appliedDockIdentifier = nil
  }

  private func findInnerScrollView(in root: UIView) -> UIScrollView? {
    var queue: [UIView] = root.subviews
    var idx = 0
    while idx < queue.count {
      let view = queue[idx]
      idx += 1
      if let sv = view as? UIScrollView, !(sv is UITextView) {
        return sv
      }
      queue.append(contentsOf: view.subviews)
    }
    return nil
  }

  private func applyDockId() {
    guard let sv = attachedScrollView else { return }
    if let id = dockId?.trimmingCharacters(in: .whitespacesAndNewlines), !id.isEmpty {
      let targetIdentifier = "\(Self.dockIdentifierPrefix)\(id)"
      appliedDockIdentifier = targetIdentifier
      didOverrideAccessibilityIdentifier = true
      if sv.accessibilityIdentifier != targetIdentifier {
        sv.accessibilityIdentifier = targetIdentifier
        NotificationCenter.default.post(
          name: Self.dockRegistrationNotification,
          object: sv,
          userInfo: ["dockId": id]
        )
      }
    } else if didOverrideAccessibilityIdentifier, let applied = appliedDockIdentifier {
      if sv.accessibilityIdentifier == applied {
        sv.accessibilityIdentifier = originalAccessibilityIdentifier
      }
      didOverrideAccessibilityIdentifier = false
      appliedDockIdentifier = nil
    }
  }

  // MARK: - Staged Props & Atomic Batch Commit (OnViewDidUpdateProps)

  func stageWindowEpoch(_ epoch: Int) {
    stagedWindowEpoch = epoch
  }

  func stageAnchorTransaction(_ raw: [String: Any]?) {
    hasStagedAnchorTransaction = true
    stagedAnchorTransactionRaw = raw
  }

  func commitPendingProps() {
    if let epoch = stagedWindowEpoch {
      stagedWindowEpoch = nil
      applyWindowEpoch(epoch)
    }
    if hasStagedAnchorTransaction {
      let raw = stagedAnchorTransactionRaw
      hasStagedAnchorTransaction = false
      stagedAnchorTransactionRaw = nil
      applyAnchorTransaction(raw)
    }
  }

  private func applyWindowEpoch(_ epoch: Int) {
    if epoch != windowEpoch {
      windowEpoch = epoch
      if let tx = activeAnchor, tx.windowEpoch != epoch {
        clearAnchor()
      }
    }
  }

  private func applyAnchorTransaction(_ raw: [String: Any]?) {
    attachToInnerScrollViewIfNeeded()
    guard let raw = raw else {
      clearAnchor()
      return
    }

    let token: String
    if let stringToken = raw["token"] as? String {
      let trimmed = stringToken.trimmingCharacters(in: .whitespacesAndNewlines)
      guard !trimmed.isEmpty else {
        clearAnchor()
        return
      }
      token = trimmed
    } else if let numberToken = raw["token"] as? NSNumber, numberToken.doubleValue.isFinite {
      token = numberToken.stringValue
    } else {
      clearAnchor()
      return
    }

    guard let rawItemId = raw["itemId"] as? String else {
      clearAnchor()
      return
    }
    let itemId = rawItemId.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !itemId.isEmpty else {
      clearAnchor()
      return
    }

    let epoch = (raw["windowEpoch"] as? NSNumber)?.intValue ?? windowEpoch
    if epoch != windowEpoch { return }
    if let existing = activeAnchor, existing.token == token { return }

    let rawTargetY = (raw["targetViewportY"] as? NSNumber)?.doubleValue ?? 0
    guard rawTargetY.isFinite else {
      clearAnchor()
      return
    }

    // Always detach any previous anchor row KVO before switching to a new transaction/itemId so a
    // temporarily unmounted target B can never inherit geometry from previous target A.
    clearAnchorViewObservation()

    let reason = (raw["reason"] as? String) ?? "unknown"
    activeAnchor = ChatScrollAnchorTransaction(
      token: token,
      reason: reason,
      itemId: itemId,
      targetViewportY: CGFloat(rawTargetY),
      windowEpoch: epoch
    )
    rebindAnchorViewObservation()
    compensateAnchorIfNeeded()
    if window != nil {
      startSettleLink(frames: 8)
    }
  }

  func clearAnchor() {
    activeAnchor = nil
    clearAnchorViewObservation()
    stopSettleLink()
  }

  private func clearAnchorViewObservation() {
    anchorCenterObservation?.invalidate()
    anchorCenterObservation = nil
    anchorBoundsObservation?.invalidate()
    anchorBoundsObservation = nil
    observedAnchorView = nil
  }

  @discardableResult
  private func rebindAnchorViewObservation() -> UIView? {
    guard let sv = attachedScrollView, let tx = activeAnchor else {
      clearAnchorViewObservation()
      return nil
    }
    let targetId = "chat-row-\(tx.itemId)"
    guard let anchorView = findDescendant(in: sv, accessibilityIdentifier: targetId) else {
      clearAnchorViewObservation()
      return nil
    }
    if anchorView === observedAnchorView &&
       anchorView.accessibilityIdentifier == targetId &&
       anchorCenterObservation != nil &&
       anchorBoundsObservation != nil {
      return anchorView
    }
    clearAnchorViewObservation()
    observedAnchorView = anchorView
    anchorCenterObservation = anchorView.observe(\.center, options: [.new]) { [weak self] _, _ in
      self?.compensateAnchorIfNeeded()
    }
    anchorBoundsObservation = anchorView.observe(\.bounds, options: [.new]) { [weak self] _, _ in
      self?.compensateAnchorIfNeeded()
    }
    return anchorView
  }

  private func startSettleLink(frames: Int) {
    settleFramesRemaining = max(settleFramesRemaining, frames)
    guard settleLink == nil else { return }
    let proxy = WeakDisplayLinkProxy(owner: self)
    let link = CADisplayLink(target: proxy, selector: #selector(WeakDisplayLinkProxy.onTick))
    link.add(to: .main, forMode: .common)
    settleLink = link
  }

  private func stopSettleLink() {
    settleLink?.invalidate()
    settleLink = nil
    settleFramesRemaining = 0
  }

  fileprivate func onSettleTick() {
    guard activeAnchor != nil, window != nil else {
      stopSettleLink()
      return
    }
    rebindAnchorViewObservation()
    compensateAnchorIfNeeded()
    settleFramesRemaining -= 1
    if settleFramesRemaining <= 0 {
      stopSettleLink()
    }
  }

  private func isInteractionActive(_ sv: UIScrollView) -> Bool {
    return sv.isDragging || sv.isDecelerating || isScrollingToTop
  }

  private func compensateAnchorIfNeeded() {
    guard !isApplyingCompensation,
          let sv = attachedScrollView,
          var tx = activeAnchor,
          !isInteractionActive(sv) else {
      return
    }
    if !sv.isDescendant(of: self) {
      detachScrollView()
      return
    }

    let expectedId = "chat-row-\(tx.itemId)"
    let anchorView: UIView
    if let existing = observedAnchorView,
       existing.accessibilityIdentifier == expectedId,
       existing.isDescendant(of: sv),
       anchorCenterObservation != nil,
       anchorBoundsObservation != nil {
      anchorView = existing
    } else if let found = rebindAnchorViewObservation() {
      anchorView = found
    } else {
      return
    }

    isApplyingCompensation = true
    defer { isApplyingCompensation = false }

    let adjustedTop = sv.adjustedContentInset.top
    let adjustedBottom = sv.adjustedContentInset.bottom
    let minY = -adjustedTop
    let maxY = max(minY, sv.contentSize.height - sv.bounds.height + adjustedBottom)

    // Convert anchorView origin into scrollView's own coordinate space (= contentY).
    let anchorContentY = anchorView.convert(anchorView.bounds, to: sv).origin.y
    let rawTargetOffsetY = anchorContentY - tx.targetViewportY - adjustedTop
    if rawTargetOffsetY < minY {
      negativeClampsCount += 1
    }
    let clampedOffsetY = max(minY, min(rawTargetOffsetY, maxY))

    if abs(sv.contentOffset.y - clampedOffsetY) > 0.25 {
      CATransaction.begin()
      CATransaction.setDisableActions(true)
      // Updating contentOffset on RCTEnhancedScrollView triggers scrollViewDidScroll ->
      // _updateStateWithContentOffset, keeping official ScrollViewShadowNode synchronized.
      sv.contentOffset = CGPoint(x: sv.contentOffset.x, y: clampedOffsetY)
      CATransaction.commit()
      totalCompensations += 1
    }

    tx.compensationPasses += 1
    activeAnchor = tx

    let actualViewportY = anchorContentY - sv.contentOffset.y - adjustedTop
    let errorPx = actualViewportY - tx.targetViewportY

    onAnchorSettled([
      "token": tx.token,
      "itemId": tx.itemId,
      "reason": tx.reason,
      "targetViewportY": Double(tx.targetViewportY),
      "actualViewportY": Double(actualViewportY),
      "errorPx": Double(errorPx),
      "layoutPasses": tx.compensationPasses,
      "elapsedMs": Double((CACurrentMediaTime() - tx.startedAt) * 1000.0)
    ])
  }

  // MARK: - UIScrollViewDelegate Callbacks (via ScrollViewDelegateProxy)

  fileprivate func handleWillBeginDragging(_ scrollView: UIScrollView) {
    delegateCallbackCount += 1
    willBeginDraggingCount += 1
    // User drag immediately cancels explicit anchor transaction and any interrupted scrollsToTop state.
    clearAnchor()
    if isScrollingToTop {
      isScrollingToTop = false
      onScrollsToTopChange([
        "active": false,
        "scrollY": Double(scrollView.contentOffset.y)
      ])
    }
  }

  fileprivate func handleShouldScrollToTop(_ scrollView: UIScrollView) -> Bool {
    delegateCallbackCount += 1
    guard scrollsToTopEnabled else { return false }
    isScrollingToTop = true
    scrollsToTopCount += 1
    clearAnchor()
    onScrollsToTopChange([
      "active": true,
      "scrollY": Double(scrollView.contentOffset.y)
    ])
    return true
  }

  fileprivate func handleDidScrollToTop(_ scrollView: UIScrollView) {
    delegateCallbackCount += 1
    isScrollingToTop = false
    onScrollsToTopChange([
      "active": false,
      "scrollY": Double(scrollView.contentOffset.y)
    ])
  }

  // MARK: - Inspection & Diagnostics

  func captureAnchor(itemId: String) -> [String: Any] {
    attachToInnerScrollViewIfNeeded()
    guard let sv = attachedScrollView,
          let anchorView = findDescendant(in: sv, accessibilityIdentifier: "chat-row-\(itemId)") else {
      return ["found": false, "itemId": itemId]
    }
    let adjustedTop = sv.adjustedContentInset.top
    let contentY = anchorView.convert(anchorView.bounds, to: sv).origin.y
    let viewportY = contentY - sv.contentOffset.y - adjustedTop
    return [
      "found": true,
      "itemId": itemId,
      "contentY": Double(contentY),
      "viewportY": Double(viewportY),
      "scrollY": Double(sv.contentOffset.y),
      "effectiveTopInset": Double(adjustedTop)
    ]
  }

  func inspectItemGeometry(itemId: String, descendantTestId: String?) -> [String: Any] {
    attachToInnerScrollViewIfNeeded()
    guard let sv = attachedScrollView,
          let itemView = findDescendant(in: sv, accessibilityIdentifier: "chat-row-\(itemId)") else {
      return [
        "found": false,
        "itemId": itemId,
        "scrollY": Double(attachedScrollView?.contentOffset.y ?? 0),
        "descendantFound": false
      ]
    }

    let itemInWindow = itemView.convert(itemView.bounds, to: nil)
    let listInWindow = self.convert(self.bounds, to: nil)
    let contentY = itemView.convert(itemView.bounds, to: sv).origin.y

    var result: [String: Any] = [
      "found": true,
      "itemId": itemId,
      "nativeWindowX": Double(itemInWindow.origin.x),
      "nativeWindowY": Double(itemInWindow.origin.y),
      "nativeWindowWidth": Double(itemInWindow.size.width),
      "nativeWindowHeight": Double(itemInWindow.size.height),
      "listWindowY": Double(listInWindow.origin.y),
      "slotFrameY": Double(contentY),
      "slotFrameHeight": Double(itemView.bounds.size.height),
      "itemBoundsWidth": Double(itemView.bounds.size.width),
      "itemBoundsHeight": Double(itemView.bounds.size.height),
      "scrollY": Double(sv.contentOffset.y),
      "contentInsetTop": Double(sv.adjustedContentInset.top),
      "contentInsetBottom": Double(sv.adjustedContentInset.bottom),
      "contentHeight": Double(sv.contentSize.height)
    ]

    if let testId = descendantTestId, !testId.isEmpty,
       let descendant = findDescendant(in: itemView, accessibilityIdentifier: testId) {
      let descInWindow = descendant.convert(descendant.bounds, to: nil)
      result["descendantFound"] = true
      result["descendantWindowX"] = Double(descInWindow.origin.x)
      result["descendantWindowY"] = Double(descInWindow.origin.y)
      result["descendantWindowWidth"] = Double(descInWindow.size.width)
      result["descendantWindowHeight"] = Double(descInWindow.size.height)
    } else {
      result["descendantFound"] = false
    }

    return result
  }

  func getDiagnostics() -> [String: Any] {
    attachToInnerScrollViewIfNeeded()
    let sv = attachedScrollView
    return [
      "platform": "ios",
      "capabilityVersion": ChatScrollAnchorViewModule.capabilityVersion,
      "nativeAvailable": true,
      "route": "C_RNScrollView_NativeAnchor",
      "attachedScrollView": sv != nil,
      "scrollViewClass": sv.map { "\(type(of: $0))" } ?? "none",
      "delegateRegistrationMode": delegateRegistrationMode.rawValue,
      "delegateRegistered": delegateRegistrationMode != .none,
      "delegateCallbackCount": delegateCallbackCount,
      "willBeginDraggingCount": willBeginDraggingCount,
      "scrollsToTop": sv?.scrollsToTop ?? false,
      "scrollsToTopCount": scrollsToTopCount,
      "isScrollingToTop": isScrollingToTop,
      "dockId": dockId ?? "",
      "dockIdentifier": sv?.accessibilityIdentifier ?? "",
      "scrollY": Double(sv?.contentOffset.y ?? 0),
      "contentHeight": Double(sv?.contentSize.height ?? 0),
      "contentInsetTop": Double(sv?.contentInset.top ?? 0),
      "contentInsetBottom": Double(sv?.contentInset.bottom ?? 0),
      "adjustedInsetTop": Double(sv?.adjustedContentInset.top ?? 0),
      "adjustedInsetBottom": Double(sv?.adjustedContentInset.bottom ?? 0),
      "totalCompensations": totalCompensations,
      "negativeClampsCount": negativeClampsCount,
      "residentMemoryMB": Double(Self.currentResidentMemoryMB())
    ]
  }

  private func findDescendant(in root: UIView, accessibilityIdentifier target: String) -> UIView? {
    if root.accessibilityIdentifier == target {
      return root
    }
    for sub in root.subviews {
      if let found = findDescendant(in: sub, accessibilityIdentifier: target) {
        return found
      }
    }
    return nil
  }

  private static func currentResidentMemoryMB() -> Double {
    var info = mach_task_basic_info()
    var count = mach_msg_type_number_t(MemoryLayout<mach_task_basic_info>.size) / 4
    let kerr: kern_return_t = withUnsafeMutablePointer(to: &info) {
      $0.withMemoryRebound(to: integer_t.self, capacity: 1) {
        task_info(mach_task_self_, task_flavor_t(MACH_TASK_BASIC_INFO), $0, &count)
      }
    }
    if kerr == KERN_SUCCESS {
      return Double(info.resident_size) / (1024.0 * 1024.0)
    }
    return -1
  }
}
