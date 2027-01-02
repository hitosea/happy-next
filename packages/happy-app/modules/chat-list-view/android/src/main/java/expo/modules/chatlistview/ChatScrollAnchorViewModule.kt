package expo.modules.chatlistview

import android.content.Context
import android.os.Debug
import android.os.SystemClock
import android.view.MotionEvent
import android.view.View
import android.view.ViewGroup
import android.widget.ScrollView
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsAnimationCompat
import androidx.core.view.WindowInsetsCompat
import expo.modules.kotlin.AppContext
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import expo.modules.kotlin.viewevent.EventDispatcher
import expo.modules.kotlin.views.ExpoView
import kotlin.math.abs
import kotlin.math.max
import kotlin.math.roundToInt

/**
 * Lightweight native scroll anchor and single-responsibility IME diagnostics coordinator wrapping
 * an official React Native <ScrollView> (preserving ReactScrollView + C++ ScrollViewShadowNode).
 */
class ChatScrollAnchorViewModule : Module() {
  override fun definition() = ModuleDefinition {
    Name("ChatScrollAnchorView")

    Constants(
      "capabilityVersion" to CAPABILITY_VERSION
    )

    View(ChatScrollAnchorView::class) {
      Events("onAnchorSettled", "onScrollsToTopChange")

      Prop("dockId") { _: ChatScrollAnchorView, _: String? ->
        // iOS-only explicit KeyboardDock id
      }

      Prop("scrollsToTopEnabled") { _: ChatScrollAnchorView, _: Boolean? ->
        // iOS-only status bar scroll-to-top
      }

      Prop("windowEpoch") { view: ChatScrollAnchorView, epoch: Int? ->
        view.stageWindowEpoch(epoch ?: 0)
      }

      Prop("anchorTransaction") { view: ChatScrollAnchorView, raw: Map<String, Any?>? ->
        view.stageAnchorTransaction(raw)
      }

      OnViewDidUpdateProps { view: ChatScrollAnchorView ->
        view.commitPendingProps()
      }

      AsyncFunction("captureAnchor") { view: ChatScrollAnchorView, itemId: String ->
        view.captureAnchor(itemId)
      }

      AsyncFunction("inspectItemGeometry") { view: ChatScrollAnchorView, itemId: String, descendantTestId: String? ->
        view.inspectItemGeometry(itemId, descendantTestId)
      }

      AsyncFunction("getDiagnostics") { view: ChatScrollAnchorView ->
        view.getDiagnostics()
      }

      AsyncFunction("clearAnchor") { view: ChatScrollAnchorView ->
        view.clearAnchor()
      }
    }
  }

  companion object {
    const val CAPABILITY_VERSION = 1
  }
}

private data class ChatScrollAnchorTransaction(
  val token: String,
  val reason: String,
  val itemId: String,
  val targetViewportYPx: Float,
  val windowEpoch: Int,
  var compensationPasses: Int = 0,
  val startedAtMs: Long = SystemClock.uptimeMillis()
)

class ChatScrollAnchorView(context: Context, appContext: AppContext) : ExpoView(context, appContext) {
  private val onAnchorSettled by EventDispatcher()

  private val density: Float = resources.displayMetrics.density.let { if (it > 0f) it else 1f }
  private val reactTestIdKey: Int = resources.getIdentifier("react_test_id", "id", context.packageName)

  private var attachedScrollView: ScrollView? = null
  private var observedContentView: View? = null
  private var observedAnchorView: View? = null
  private var windowInsetsConfigured: Boolean = false
  private var isUserTouching: Boolean = false
  private var isApplyingCompensation: Boolean = false

  // Staged props committed atomically in OnViewDidUpdateProps to eliminate prop arrival ordering
  // races between `windowEpoch` and `anchorTransaction`.
  private var stagedWindowEpoch: Int? = null
  private var hasStagedAnchorTransaction: Boolean = false
  private var stagedAnchorTransactionRaw: Map<String, Any?>? = null

  private var windowEpoch: Int = 0
  private var activeAnchor: ChatScrollAnchorTransaction? = null
  private var totalCompensations: Int = 0
  private var negativeClampsCount: Int = 0
  private var rawImeBottomPx: Int = 0
  private var remainingImeOverlapPx: Int = 0

  private val contentLayoutListener = View.OnLayoutChangeListener { _, _, _, _, _, _, _, _, _ ->
    compensateAnchorIfNeeded()
  }

  private val deferredCompensateRunnable = Runnable {
    compensateAnchorIfNeeded()
  }

  init {
    clipChildren = false
    clipToPadding = false
    setupWindowInsets()
  }

  private fun setupWindowInsets() {
    if (windowInsetsConfigured) return
    windowInsetsConfigured = true
    ViewCompat.setOnApplyWindowInsetsListener(this) { _, insets ->
      updateImeOverlap(insets.getInsets(WindowInsetsCompat.Type.ime()).bottom)
      insets
    }
    ViewCompat.setWindowInsetsAnimationCallback(
      this,
      object : WindowInsetsAnimationCompat.Callback(DISPATCH_MODE_CONTINUE_ON_SUBTREE) {
        override fun onProgress(
          insets: WindowInsetsCompat,
          runningAnimations: MutableList<WindowInsetsAnimationCompat>
        ): WindowInsetsCompat {
          updateImeOverlap(insets.getInsets(WindowInsetsCompat.Type.ime()).bottom)
          return insets
        }
      }
    )
  }

  private fun clearWindowInsets() {
    if (!windowInsetsConfigured) return
    ViewCompat.setOnApplyWindowInsetsListener(this, null)
    ViewCompat.setWindowInsetsAnimationCallback(this, null)
    windowInsetsConfigured = false
  }

  private fun updateImeOverlap(imeBottomPx: Int) {
    rawImeBottomPx = imeBottomPx
    val rootHeight = rootView?.height ?: 0
    val loc = IntArray(2)
    getLocationInWindow(loc)
    val viewBottomInWindow = loc[1] + height
    val alreadyClearedPx = if (rootHeight > 0 && height > 0) {
      (rootHeight - viewBottomInWindow).coerceAtLeast(0)
    } else {
      0
    }
    remainingImeOverlapPx = (imeBottomPx - alreadyClearedPx).coerceAtLeast(0)
  }

  override fun onAttachedToWindow() {
    super.onAttachedToWindow()
    setupWindowInsets()
    attachToInnerScrollViewIfNeeded()
    ViewCompat.requestApplyInsets(this)
  }

  override fun onDetachedFromWindow() {
    clearWindowInsets()
    detachScrollView()
    super.onDetachedFromWindow()
  }

  override fun onMeasure(widthMeasureSpec: Int, heightMeasureSpec: Int) {
    // Fabric lays out the child ReactScrollView directly via SurfaceMountingManager.updateLayout;
    // do NOT run LinearLayout.onMeasure over Fabric ReactViewGroup children.
    setMeasuredDimension(
      MeasureSpec.getSize(widthMeasureSpec),
      MeasureSpec.getSize(heightMeasureSpec)
    )
  }

  override fun onLayout(changed: Boolean, l: Int, t: Int, r: Int, b: Int) {
    // Preserve Fabric child layout; only bind our listener to the inner official ReactScrollView.
    attachToInnerScrollViewIfNeeded()
    updateImeOverlap(rawImeBottomPx)
    if (activeAnchor != null) {
      compensateAnchorIfNeeded()
    }
  }

  override fun dispatchTouchEvent(ev: MotionEvent): Boolean {
    when (ev.actionMasked) {
      MotionEvent.ACTION_DOWN -> {
        isUserTouching = true
      }
      MotionEvent.ACTION_MOVE -> {
        if (activeAnchor != null) {
          clearAnchor()
        }
      }
      MotionEvent.ACTION_UP, MotionEvent.ACTION_CANCEL -> {
        isUserTouching = false
      }
    }
    return super.dispatchTouchEvent(ev)
  }

  private fun isDescendantView(view: View, ancestor: View): Boolean {
    var current: View? = view.parent as? View
    while (current != null) {
      if (current === ancestor) return true
      current = current.parent as? View
    }
    return false
  }

  private fun attachToInnerScrollViewIfNeeded() {
    val existing = attachedScrollView
    if (existing != null) {
      if (existing.isAttachedToWindow && isDescendantView(existing, this)) {
        rebindContentViewObserver(existing)
        return
      }
      // The previously attached ScrollView was detached or moved out of this container; detach
      // immediately even if a replacement ScrollView has not mounted yet.
      detachScrollView()
    }

    val found = findInnerScrollView(this) ?: return
    attachedScrollView = found
    rebindContentViewObserver(found)
  }

  private fun rebindContentViewObserver(sv: ScrollView) {
    val content = if (sv.childCount > 0) sv.getChildAt(0) else null
    if (content === observedContentView) return
    observedContentView?.removeOnLayoutChangeListener(contentLayoutListener)
    observedContentView = content
    observedAnchorView = null
    content?.addOnLayoutChangeListener(contentLayoutListener)
  }

  private fun detachScrollView() {
    removeCallbacks(deferredCompensateRunnable)
    observedContentView?.removeOnLayoutChangeListener(contentLayoutListener)
    observedContentView = null
    observedAnchorView = null
    attachedScrollView = null
    isUserTouching = false
  }

  private fun findInnerScrollView(root: ViewGroup): ScrollView? {
    for (i in 0 until root.childCount) {
      val child = root.getChildAt(i)
      if (child is ScrollView) return child
      if (child is ViewGroup) {
        val found = findInnerScrollView(child)
        if (found != null) return found
      }
    }
    return null
  }

  // MARK: - Staged Props & Atomic Batch Commit (OnViewDidUpdateProps)

  fun stageWindowEpoch(epoch: Int) {
    stagedWindowEpoch = epoch
  }

  fun stageAnchorTransaction(raw: Map<String, Any?>?) {
    hasStagedAnchorTransaction = true
    stagedAnchorTransactionRaw = raw
  }

  fun commitPendingProps() {
    val pendingEpoch = stagedWindowEpoch
    if (pendingEpoch != null) {
      stagedWindowEpoch = null
      applyWindowEpoch(pendingEpoch)
    }
    if (hasStagedAnchorTransaction) {
      val raw = stagedAnchorTransactionRaw
      hasStagedAnchorTransaction = false
      stagedAnchorTransactionRaw = null
      applyAnchorTransaction(raw)
    }
  }

  private fun applyWindowEpoch(epoch: Int) {
    if (epoch != windowEpoch) {
      windowEpoch = epoch
      if (activeAnchor?.windowEpoch != epoch) {
        clearAnchor()
      }
    }
  }

  private fun applyAnchorTransaction(raw: Map<String, Any?>?) {
    attachToInnerScrollViewIfNeeded()
    if (raw == null) {
      clearAnchor()
      return
    }

    val rawToken = raw["token"]
    val token = when (rawToken) {
      is String -> rawToken.trim().takeIf { it.isNotEmpty() }
      is Number -> rawToken.toDouble().takeIf { it.isFinite() }?.let { rawToken.toString() }
      else -> null
    }
    if (token == null) {
      clearAnchor()
      return
    }

    val itemId = (raw["itemId"] as? String)?.trim()
    if (itemId.isNullOrEmpty()) {
      clearAnchor()
      return
    }

    val epoch = (raw["windowEpoch"] as? Number)?.toInt() ?: windowEpoch
    if (epoch != windowEpoch) return
    if (activeAnchor?.token == token) return

    val targetViewportDp = (raw["targetViewportY"] as? Number)?.toFloat() ?: 0f
    if (!targetViewportDp.isFinite()) {
      clearAnchor()
      return
    }

    // Clear any cached anchor view reference and pending deferred compensation from prior targets.
    observedAnchorView = null
    removeCallbacks(deferredCompensateRunnable)

    val reason = raw["reason"] as? String ?: "unknown"
    activeAnchor = ChatScrollAnchorTransaction(
      token = token,
      reason = reason,
      itemId = itemId,
      targetViewportYPx = targetViewportDp * density,
      windowEpoch = epoch
    )
    compensateAnchorIfNeeded()
    post(deferredCompensateRunnable)
  }

  fun clearAnchor() {
    activeAnchor = null
    observedAnchorView = null
    removeCallbacks(deferredCompensateRunnable)
  }

  private fun matchesTestId(view: View, testId: String): Boolean {
    val tag = if (reactTestIdKey != 0) view.getTag(reactTestIdKey) as? String else null
    return tag == testId || view.tag?.toString() == testId || view.contentDescription?.toString() == testId
  }

  private fun compensateAnchorIfNeeded() {
    if (isApplyingCompensation || isUserTouching) return
    val sv = attachedScrollView ?: return
    if (!sv.isAttachedToWindow || !isDescendantView(sv, this)) {
      detachScrollView()
      return
    }
    rebindContentViewObserver(sv)
    val content = observedContentView ?: return
    val tx = activeAnchor ?: return

    val expectedTestId = "chat-row-${tx.itemId}"
    val cachedAnchor = observedAnchorView
    val anchorView = if (cachedAnchor != null &&
      matchesTestId(cachedAnchor, expectedTestId) &&
      isDescendantView(cachedAnchor, content)
    ) {
      cachedAnchor
    } else {
      val found = findDescendantByTestId(content, expectedTestId)
      observedAnchorView = found
      found
    } ?: return

    isApplyingCompensation = true
    try {
      val anchorContentY = getRelativeTopInAncestor(anchorView, content).toFloat()
      val visibleHeight = max(0, sv.height - sv.paddingTop - sv.paddingBottom)
      val maxY = max(0, content.height - visibleHeight)
      val rawTargetScrollY = (anchorContentY - tx.targetViewportYPx).roundToInt()
      if (rawTargetScrollY < 0) {
        negativeClampsCount += 1
      }
      val clampedScrollY = rawTargetScrollY.coerceIn(0, maxY)

      if (abs(sv.scrollY - clampedScrollY) > 0) {
        // Calling scrollTo on official ReactScrollView fires onScrollChanged ->
        // ReactScrollViewHelper.updateStateOnScrollChanged, keeping ScrollViewShadowNode in sync.
        sv.scrollTo(sv.scrollX, clampedScrollY)
        totalCompensations += 1
      }

      tx.compensationPasses += 1
      val actualViewportYPx = anchorContentY - sv.scrollY.toFloat()
      val errorDp = (actualViewportYPx - tx.targetViewportYPx) / density

      onAnchorSettled(
        mapOf(
          "token" to tx.token,
          "itemId" to tx.itemId,
          "reason" to tx.reason,
          "targetViewportY" to (tx.targetViewportYPx / density).toDouble(),
          "actualViewportY" to (actualViewportYPx / density).toDouble(),
          "errorPx" to errorDp.toDouble(),
          "layoutPasses" to tx.compensationPasses,
          "elapsedMs" to (SystemClock.uptimeMillis() - tx.startedAtMs).toDouble()
        )
      )
    } finally {
      isApplyingCompensation = false
    }
  }

  private fun getRelativeTopInAncestor(view: View, ancestor: View): Int {
    var top = 0
    var current: View? = view
    while (current != null && current !== ancestor) {
      top += current.top
      current = current.parent as? View
    }
    return top
  }

  private fun getStatusBarTopPx(): Int {
    return ViewCompat.getRootWindowInsets(this)
      ?.getInsets(WindowInsetsCompat.Type.statusBars())
      ?.top
      ?: 0
  }

  // MARK: - Inspection & Diagnostics

  fun captureAnchor(itemId: String): Map<String, Any> {
    attachToInnerScrollViewIfNeeded()
    val sv = attachedScrollView
    val content = observedContentView
    if (sv == null || content == null) return mapOf("found" to false, "itemId" to itemId)
    val anchorView = findDescendantByTestId(content, "chat-row-$itemId")
      ?: return mapOf("found" to false, "itemId" to itemId)
    val contentY = getRelativeTopInAncestor(anchorView, content).toFloat()
    val viewportY = contentY - sv.scrollY.toFloat()
    return mapOf(
      "found" to true,
      "itemId" to itemId,
      "contentY" to (contentY / density).toDouble(),
      "viewportY" to (viewportY / density).toDouble(),
      "scrollY" to (sv.scrollY / density).toDouble(),
      "effectiveTopInset" to (sv.paddingTop / density).toDouble()
    )
  }

  fun inspectItemGeometry(itemId: String, descendantTestId: String?): Map<String, Any> {
    attachToInnerScrollViewIfNeeded()
    val sv = attachedScrollView
    val content = observedContentView
    if (sv == null || content == null) {
      return mapOf("found" to false, "itemId" to itemId, "scrollY" to 0.0, "descendantFound" to false)
    }
    val itemView = findDescendantByTestId(content, "chat-row-$itemId")
      ?: return mapOf(
        "found" to false,
        "itemId" to itemId,
        "scrollY" to (sv.scrollY / density).toDouble(),
        "descendantFound" to false
      )

    val itemLoc = IntArray(2)
    itemView.getLocationInWindow(itemLoc)
    val listLoc = IntArray(2)
    this.getLocationInWindow(listLoc)
    val contentY = getRelativeTopInAncestor(itemView, content)
    // On Android edge-to-edge (API 35+), RN Fabric measureInWindow subtracts the statusBar top
    // inset (ReactRootView origin), whereas View.getLocationInWindow() is relative to the Window.
    val statusBarTopPx = getStatusBarTopPx()

    val result = mutableMapOf<String, Any>(
      "found" to true,
      "itemId" to itemId,
      "nativeWindowX" to (itemLoc[0] / density).toDouble(),
      "nativeWindowY" to ((itemLoc[1] - statusBarTopPx) / density).toDouble(),
      "nativeRawWindowY" to (itemLoc[1] / density).toDouble(),
      "statusBarOffsetY" to (statusBarTopPx / density).toDouble(),
      "nativeWindowWidth" to (itemView.width / density).toDouble(),
      "nativeWindowHeight" to (itemView.height / density).toDouble(),
      "listWindowY" to ((listLoc[1] - statusBarTopPx) / density).toDouble(),
      "slotFrameY" to (contentY / density).toDouble(),
      "slotFrameHeight" to (itemView.height / density).toDouble(),
      "itemBoundsWidth" to (itemView.width / density).toDouble(),
      "itemBoundsHeight" to (itemView.height / density).toDouble(),
      "scrollY" to (sv.scrollY / density).toDouble(),
      "contentInsetTop" to (sv.paddingTop / density).toDouble(),
      "contentInsetBottom" to (sv.paddingBottom / density).toDouble(),
      "contentHeight" to (content.height / density).toDouble()
    )

    if (!descendantTestId.isNullOrEmpty()) {
      val desc = findDescendantByTestId(itemView, descendantTestId)
      if (desc != null) {
        val descLoc = IntArray(2)
        desc.getLocationInWindow(descLoc)
        result["descendantFound"] = true
        result["descendantWindowX"] = (descLoc[0] / density).toDouble()
        result["descendantWindowY"] = ((descLoc[1] - statusBarTopPx) / density).toDouble()
        result["descendantWindowWidth"] = (desc.width / density).toDouble()
        result["descendantWindowHeight"] = (desc.height / density).toDouble()
      } else {
        result["descendantFound"] = false
      }
    } else {
      result["descendantFound"] = false
    }

    return result
  }

  fun getDiagnostics(): Map<String, Any> {
    attachToInnerScrollViewIfNeeded()
    val sv = attachedScrollView
    val content = observedContentView
    val nativeHeapMB = Debug.getNativeHeapAllocatedSize().toDouble() / (1024.0 * 1024.0)
    val javaHeapMB = (Runtime.getRuntime().totalMemory() - Runtime.getRuntime().freeMemory()).toDouble() / (1024.0 * 1024.0)

    return mapOf(
      "platform" to "android",
      "capabilityVersion" to ChatScrollAnchorViewModule.CAPABILITY_VERSION,
      "nativeAvailable" to true,
      "route" to "C_RNScrollView_NativeAnchor",
      "attachedScrollView" to (sv != null),
      "scrollViewClass" to (sv?.javaClass?.simpleName ?: "none"),
      "scrollY" to ((sv?.scrollY ?: 0) / density).toDouble(),
      "contentHeight" to ((content?.height ?: 0) / density).toDouble(),
      "contentInsetTop" to ((sv?.paddingTop ?: 0) / density).toDouble(),
      "contentInsetBottom" to ((sv?.paddingBottom ?: 0) / density).toDouble(),
      "totalCompensations" to totalCompensations,
      "negativeClampsCount" to negativeClampsCount,
      "rawImeBottomDp" to (rawImeBottomPx / density).toDouble(),
      "remainingImeOverlapDp" to (remainingImeOverlapPx / density).toDouble(),
      "nativeHeapMB" to nativeHeapMB,
      "javaHeapMB" to javaHeapMB
    )
  }

  private fun findDescendantByTestId(root: View, testId: String): View? {
    if (matchesTestId(root, testId)) {
      return root
    }
    if (root is ViewGroup) {
      for (i in 0 until root.childCount) {
        val found = findDescendantByTestId(root.getChildAt(i), testId)
        if (found != null) return found
      }
    }
    return null
  }
}
