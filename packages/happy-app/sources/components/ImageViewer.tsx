import * as React from "react";
import {
  Modal,
  View,
  Pressable,
  useWindowDimensions,
  Platform,
  ScrollView,
  ActivityIndicator,
  type LayoutChangeEvent,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
} from "react-native";
import { Image } from "expo-image";
import { StyleSheet } from "react-native-unistyles";
import { Ionicons } from "@expo/vector-icons";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { Gesture, GestureDetector, GestureHandlerRootView } from "react-native-gesture-handler";
import { KeyboardController } from "react-native-keyboard-controller";
import Animated, {
  useSharedValue,
  useAnimatedStyle,
  withTiming,
  withSpring,
  withDecay,
  cancelAnimation,
  runOnJS,
  interpolate,
  SharedValue,
} from "react-native-reanimated";
import {
  clampImageViewerIndex,
  imageViewerPageFromOffset,
  isImageViewerLayoutReadyForIndex,
  resolveImageViewerScrollUpdate,
  shouldRenderImageViewerPage,
} from "./imageViewerPosition";

export type ImageViewerImage = {
  /** Null while the picture is still loading; a spinner holds its page. */
  uri: string | null;
};

type Props = {
  images: ImageViewerImage[];
  visible: boolean;
  initialIndex?: number;
  onClose: () => void;
  /** Told the page the user swiped to, e.g. to load the picture there. */
  onIndexChange?: (index: number) => void;
  /** Drawn along the bottom for the current page, in place of the page dots. */
  footer?: (index: number) => React.ReactNode;
};

const MIN_SCALE = 1;
const MAX_SCALE = 5;
const DISMISS_THRESHOLD = 150;
const IS_WEB = Platform.OS === "web";
// How far a pinch may go past the zoom limits before snapping back
const PINCH_UNDERSHOOT = 0.85;
const PINCH_OVERSHOOT = 1.2;
const SNAP_SPRING = { damping: 28, stiffness: 260, mass: 1 };

function clamp(value: number, max: number) {
  'worklet';
  return Math.min(Math.max(value, -max), max);
}

/** iOS-style resistance once a drag passes the edge at ±max. */
function rubberBand(value: number, max: number, dimension: number) {
  'worklet';
  const over = Math.abs(value) - max;
  if (over <= 0) return value;
  const stretched = (1 - 1 / ((over * 0.55) / dimension + 1)) * dimension;
  return Math.sign(value) * (max + stretched);
}

/** After a drag: spring back if past an edge, otherwise coast to a stop. */
function glide(value: number, velocity: number, max: number) {
  'worklet';
  if (max <= 0 || Math.abs(value) > max) return withSpring(clamp(value, max), SNAP_SPRING);
  return withDecay({ velocity, deceleration: 0.997, clamp: [-max, max], rubberBandEffect: true, rubberBandFactor: 0.6 });
}

export function ImageViewer({ images, visible, initialIndex = 0, onClose, onIndexChange, footer }: Props) {
  const [iosModalVisible, setIosModalVisible] = React.useState(false);
  const modalVisible = Platform.OS === "ios" ? iosModalVisible : visible;

  React.useEffect(() => {
    if (Platform.OS !== "ios") return;

    if (!visible) {
      setIosModalVisible(false);
      return;
    }

    let cancelled = false;
    const present = async () => {
      if (KeyboardController.isVisible()) {
        await KeyboardController.dismiss();
      }
      if (!cancelled) setIosModalVisible(true);
    };

    void present();
    return () => {
      cancelled = true;
    };
  }, [visible]);

  if (!modalVisible || images.length === 0) return null;

  return (
    <ImageViewerModal
      images={images}
      initialIndex={initialIndex}
      onClose={onClose}
      onIndexChange={onIndexChange}
      footer={footer}
    />
  );
}

type ModalProps = Omit<Props, "visible">;

function ImageViewerModal({ images, initialIndex = 0, onClose, onIndexChange, footer }: ModalProps) {
  const { width, height } = useWindowDimensions();
  const insets = useSafeAreaInsets();
  const initialTarget = clampImageViewerIndex(initialIndex, images.length);
  const [currentIndex, setCurrentIndex] = React.useState(initialTarget);
  const currentIndexRef = React.useRef(currentIndex);
  currentIndexRef.current = currentIndex;

  const scrollViewRef = React.useRef<ScrollView>(null);
  const layoutWidthRef = React.useRef(0);
  const contentWidthRef = React.useRef(0);
  // Guards against pre-layout offset=0 events and mid-animation offsets during programmatic jumps.
  const pendingScrollTargetRef = React.useRef<number | null>(initialTarget > 0 ? initialTarget : null);
  const pendingScrollAppliedRef = React.useRef(false);
  const pendingScrollTimerRef = React.useRef<ReturnType<typeof setTimeout> | null>(null);
  const prevInitialIndexRef = React.useRef(initialIndex);
  const prevWidthRef = React.useRef(width);

  // Captured once on mount so iOS renders the first frame at the selected page without resetting on re-renders.
  const [iosInitialContentOffset] = React.useState(() =>
    Platform.OS === "ios" ? { x: initialTarget * width, y: 0 } : undefined
  );

  React.useEffect(() => {
    onIndexChange?.(currentIndex);
  }, [currentIndex, onIndexChange]);

  // Shared value for background opacity (controlled by child)
  const dismissProgress = useSharedValue(0);

  // Track if image is zoomed to disable ScrollView paging
  const [isZoomed, setIsZoomed] = React.useState(false);

  const clearPendingScrollTimer = React.useCallback(() => {
    if (pendingScrollTimerRef.current !== null) {
      clearTimeout(pendingScrollTimerRef.current);
      pendingScrollTimerRef.current = null;
    }
  }, []);

  React.useEffect(() => clearPendingScrollTimer, [clearPendingScrollTimer]);

  const scheduleReleasePendingScroll = React.useCallback((target: number, delayMs: number) => {
    clearPendingScrollTimer();
    pendingScrollTimerRef.current = setTimeout(() => {
      pendingScrollTimerRef.current = null;
      if (pendingScrollTargetRef.current === target) {
        pendingScrollTargetRef.current = null;
      }
    }, delayMs);
  }, [clearPendingScrollTimer]);

  const tryApplyPendingInitialScroll = React.useCallback(() => {
    const target = pendingScrollTargetRef.current;
    if (target === null || pendingScrollAppliedRef.current) return;
    if (!isImageViewerLayoutReadyForIndex(layoutWidthRef.current, contentWidthRef.current, width, target)) {
      return;
    }

    pendingScrollAppliedRef.current = true;
    scrollViewRef.current?.scrollTo({
      x: target * width,
      y: 0,
      animated: false,
    });
    scheduleReleasePendingScroll(target, 200);
  }, [width, scheduleReleasePendingScroll]);

  // If the caller updates initialIndex while the modal is already open, jump to the new page.
  React.useEffect(() => {
    if (prevInitialIndexRef.current === initialIndex) return;
    prevInitialIndexRef.current = initialIndex;

    const next = clampImageViewerIndex(initialIndex, images.length);
    setIsZoomed(false);
    setCurrentIndex(next);
    pendingScrollTargetRef.current = next;
    pendingScrollAppliedRef.current = false;
    tryApplyPendingInitialScroll();
  }, [initialIndex, images.length, tryApplyPendingInitialScroll]);

  // Keep currentIndex within bounds if images shrink while open, without resetting the user's page.
  React.useEffect(() => {
    const clamped = clampImageViewerIndex(currentIndexRef.current, images.length);
    if (clamped !== currentIndexRef.current) {
      setCurrentIndex(clamped);
      pendingScrollTargetRef.current = clamped;
      pendingScrollAppliedRef.current = true;
      scrollViewRef.current?.scrollTo({ x: clamped * width, y: 0, animated: false });
      scheduleReleasePendingScroll(clamped, 200);
    }
  }, [images.length, width, scheduleReleasePendingScroll]);

  // Re-align the active page when the viewport width changes (window resize / orientation change).
  React.useEffect(() => {
    if (prevWidthRef.current === width) return;
    prevWidthRef.current = width;
    if (width <= 0) return;

    const target = currentIndexRef.current;
    pendingScrollTargetRef.current = target;
    pendingScrollAppliedRef.current = true;
    scrollViewRef.current?.scrollTo({ x: target * width, y: 0, animated: false });
    scheduleReleasePendingScroll(target, 200);
  }, [width, scheduleReleasePendingScroll]);

  const handleScrollViewLayout = React.useCallback((event: LayoutChangeEvent) => {
    layoutWidthRef.current = event.nativeEvent.layout.width;
    tryApplyPendingInitialScroll();
  }, [tryApplyPendingInitialScroll]);

  const handleContentSizeChange = React.useCallback((contentWidth: number) => {
    contentWidthRef.current = contentWidth;
    tryApplyPendingInitialScroll();
  }, [tryApplyPendingInitialScroll]);

  const handleScrollBeginDrag = React.useCallback(() => {
    clearPendingScrollTimer();
    pendingScrollTargetRef.current = null;
  }, [clearPendingScrollTimer]);

  const handleScroll = React.useCallback((event: NativeSyntheticEvent<NativeScrollEvent>) => {
    if (images.length === 0 || width <= 0) return;
    const { nextIndex, reachedPendingTarget } = resolveImageViewerScrollUpdate({
      offsetX: event.nativeEvent.contentOffset.x,
      pageWidth: width,
      imageCount: images.length,
      pendingTarget: pendingScrollTargetRef.current,
    });
    if (reachedPendingTarget) {
      clearPendingScrollTimer();
      pendingScrollTargetRef.current = null;
    }
    if (nextIndex !== null && nextIndex !== currentIndexRef.current) {
      setCurrentIndex(nextIndex);
    }
  }, [images.length, width, clearPendingScrollTimer]);

  const handleMomentumScrollEnd = React.useCallback((event: NativeSyntheticEvent<NativeScrollEvent>) => {
    if (images.length === 0 || width <= 0) return;
    if (pendingScrollTargetRef.current !== null && !pendingScrollAppliedRef.current) return;
    clearPendingScrollTimer();
    pendingScrollTargetRef.current = null;
    const nextIndex = imageViewerPageFromOffset(event.nativeEvent.contentOffset.x, width, images.length);
    if (nextIndex !== currentIndexRef.current) {
      setCurrentIndex(nextIndex);
    }
  }, [images.length, width, clearPendingScrollTimer]);

  const goTo = React.useCallback((index: number) => {
    const next = clampImageViewerIndex(index, images.length);
    const animated = Math.abs(next - currentIndexRef.current) <= 2;
    setIsZoomed(false);
    setCurrentIndex(next);
    pendingScrollTargetRef.current = next;
    pendingScrollAppliedRef.current = true;
    scrollViewRef.current?.scrollTo({ x: next * width, y: 0, animated });
    scheduleReleasePendingScroll(next, animated ? 500 : 200);
  }, [images.length, width, scheduleReleasePendingScroll]);

  // Arrow keys step through the images on the web and desktop
  React.useEffect(() => {
    if (!IS_WEB || images.length < 2) return;

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
      if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
      event.preventDefault();
      event.stopPropagation();
      goTo(currentIndexRef.current + (event.key === "ArrowLeft" ? -1 : 1));
    };

    window.addEventListener("keydown", handleKeyDown, { capture: true });
    return () => window.removeEventListener("keydown", handleKeyDown, { capture: true });
  }, [images.length, goTo]);

  const backgroundStyle = useAnimatedStyle(() => ({
    backgroundColor: `rgba(0, 0, 0, ${interpolate(dismissProgress.value, [0, 1], [0.95, 0])})`,
  }));

  return (
    <Modal
      visible
      transparent
      animationType="fade"
      onRequestClose={onClose}
    >
      <GestureHandlerRootView style={styles.flex}>
        <Animated.View style={[styles.container, backgroundStyle]}>
          {/* Close button - web only */}
          {Platform.OS === 'web' && (
            <Pressable
              style={[styles.closeButton, { top: insets.top + 16 }]}
              onPress={onClose}
            >
              <Ionicons name="close" size={28} color="white" />
            </Pressable>
          )}

          {/* Fixed-slot paged ScrollView: every page has an exact width and snap point from frame 1,
              while only pages near currentIndex mount ZoomableImage. */}
          <ScrollView
            ref={scrollViewRef}
            horizontal
            pagingEnabled
            showsHorizontalScrollIndicator={false}
            scrollEnabled={!isZoomed}
            scrollEventThrottle={16}
            contentOffset={iosInitialContentOffset}
            onLayout={handleScrollViewLayout}
            onContentSizeChange={handleContentSizeChange}
            onScrollBeginDrag={handleScrollBeginDrag}
            onScroll={handleScroll}
            onMomentumScrollEnd={handleMomentumScrollEnd}
            style={styles.flex}
          >
            {images.map((item, index) => (
              <View key={index} style={{ width, height }}>
                {shouldRenderImageViewerPage(index, currentIndex) ? (
                  <ZoomableImage
                    uri={item.uri}
                    width={width}
                    height={height}
                    onClose={onClose}
                    dismissProgress={dismissProgress}
                    onZoomChange={setIsZoomed}
                    isActive={index === currentIndex}
                    isZoomed={isZoomed && index === currentIndex}
                  />
                ) : null}
              </View>
            ))}
          </ScrollView>

          {/* Previous / next buttons - web only */}
          {IS_WEB && currentIndex > 0 && (
            <Pressable
              style={[styles.navButton, styles.navButtonLeft]}
              onPress={() => goTo(currentIndex - 1)}
            >
              <Ionicons name="chevron-back" size={28} color="white" />
            </Pressable>
          )}
          {IS_WEB && currentIndex < images.length - 1 && (
            <Pressable
              style={[styles.navButton, styles.navButtonRight]}
              onPress={() => goTo(currentIndex + 1)}
            >
              <Ionicons name="chevron-forward" size={28} color="white" />
            </Pressable>
          )}

          {/* Pagination dots */}
          {footer ? (
            <View style={[styles.footer, { paddingBottom: insets.bottom + 12 }]} pointerEvents="box-none">
              {footer(currentIndex)}
            </View>
          ) : images.length > 1 && (
            <View
              style={[styles.pagination, { bottom: insets.bottom + 24 }]}
              pointerEvents="box-none"
            >
              {images.map((_, index) => (
                <Pressable
                  key={index}
                  hitSlop={8}
                  onPress={() => goTo(index)}
                  style={[
                    styles.dot,
                    index === currentIndex && styles.dotActive,
                  ]}
                />
              ))}
            </View>
          )}
        </Animated.View>
      </GestureHandlerRootView>
    </Modal>
  );
}

type ZoomableImageProps = {
  uri: string | null;
  width: number;
  height: number;
  onClose: () => void;
  dismissProgress: SharedValue<number>;
  onZoomChange: (zoomed: boolean) => void;
  isActive: boolean;
  /** While zoomed, a one-finger drag in any direction pans the picture. */
  isZoomed: boolean;
};

function ZoomableImage({ uri, width, height, onClose, dismissProgress, onZoomChange, isActive, isZoomed }: ZoomableImageProps) {
  const scale = useSharedValue(1);
  const translateX = useSharedValue(0);
  const translateY = useSharedValue(0);
  // Where the picture sat when the current pan or pinch began
  const startScale = useSharedValue(1);
  const startTranslateX = useSharedValue(0);
  const startTranslateY = useSharedValue(0);
  // Pinch focal point at the start, relative to the screen centre
  const startFocalX = useSharedValue(0);
  const startFocalY = useSharedValue(0);
  const isPinching = useSharedValue(false);
  // Width / height of the loaded picture; null until it loads
  const aspect = useSharedValue<number | null>(null);
  const isMouseDragging = React.useRef(false);
  const mouseStart = React.useRef({ x: 0, y: 0 });
  const mouseStartTranslate = React.useRef({ x: 0, y: 0 });

  // For dismiss gesture
  const dismissY = useSharedValue(0);

  const imageHeight = height * 0.8;

  // How far the picture may move at a scale: its drawn (contain-fitted) size
  // against the whole screen, so a zoomed picture can reach the screen edges
  // and never drags into black bars.
  const getMaxTranslate = React.useCallback((currentScale: number) => {
    'worklet';
    let contentWidth = width;
    let contentHeight = imageHeight;
    const ratio = aspect.value;
    if (ratio) {
      if (width / imageHeight > ratio) {
        contentWidth = imageHeight * ratio;
      } else {
        contentHeight = width / ratio;
      }
    }
    return {
      x: Math.max(0, (contentWidth * currentScale - width) / 2),
      y: Math.max(0, (contentHeight * currentScale - height) / 2),
    };
  }, [width, height, imageHeight, aspect]);

  const clampTranslation = React.useCallback((x: number, y: number, currentScale: number) => {
    'worklet';
    const max = getMaxTranslate(currentScale);
    return {
      x: clamp(x, max.x),
      y: clamp(y, max.y),
    };
  }, [getMaxTranslate]);

  const getPointerPosition = React.useCallback((event: any) => {
    const nativeEvent = event?.nativeEvent ?? event;
    const x = nativeEvent?.pageX ?? nativeEvent?.clientX ?? 0;
    const y = nativeEvent?.pageY ?? nativeEvent?.clientY ?? 0;
    return { x, y };
  }, []);

  const handlePointerDown = React.useCallback((event: any) => {
    if (!IS_WEB) return;
    event?.stopPropagation?.();
    event?.preventDefault?.();
    if (event?.currentTarget?.setPointerCapture && event?.pointerId != null) {
      event.currentTarget.setPointerCapture(event.pointerId);
    }
    isMouseDragging.current = true;
    mouseStart.current = getPointerPosition(event);
    mouseStartTranslate.current = { x: translateX.value, y: translateY.value };
  }, [getPointerPosition, translateX, translateY]);

  const handlePointerMove = React.useCallback((event: any) => {
    if (!IS_WEB) return;
    if (!isMouseDragging.current) return;
    event?.stopPropagation?.();
    event?.preventDefault?.();
    const { x, y } = getPointerPosition(event);
    const next = clampTranslation(
      mouseStartTranslate.current.x + x - mouseStart.current.x,
      mouseStartTranslate.current.y + y - mouseStart.current.y,
      scale.value
    );
    translateX.value = next.x;
    translateY.value = next.y;
  }, [clampTranslation, getPointerPosition, scale, translateX, translateY]);

  const handlePointerUp = React.useCallback((event?: any) => {
    if (!IS_WEB) return;
    if (!isMouseDragging.current) return;
    if (event?.currentTarget?.releasePointerCapture && event?.pointerId != null) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
    isMouseDragging.current = false;
  }, []);

  // Reset zoom when becoming inactive
  React.useEffect(() => {
    if (!isActive) {
      cancelAnimation(scale);
      cancelAnimation(translateX);
      cancelAnimation(translateY);
      scale.value = 1;
      translateX.value = 0;
      translateY.value = 0;
      dismissY.value = 0;
    }
  }, [isActive]);

  // Notify parent about zoom state
  const notifyZoomChange = React.useCallback((zoomed: boolean) => {
    onZoomChange(zoomed);
  }, [onZoomChange]);

  const handleImageLoad = React.useCallback((event: { source: { width: number; height: number } }) => {
    const { width: w, height: h } = event.source;
    if (w > 0 && h > 0) aspect.value = w / h;
  }, [aspect]);

  // Pinch to zoom: the point between the fingers stays under the fingers, and
  // moving both fingers drags the picture along.
  const pinchGesture = Gesture.Pinch()
    .onStart((e) => {
      'worklet';
      cancelAnimation(scale);
      cancelAnimation(translateX);
      cancelAnimation(translateY);
      isPinching.value = true;
      startScale.value = scale.value;
      startTranslateX.value = translateX.value;
      startTranslateY.value = translateY.value;
      startFocalX.value = e.focalX - width / 2;
      startFocalY.value = e.focalY - height / 2;
    })
    .onUpdate((e) => {
      'worklet';
      // A little give past the limits; snaps back on release
      const newScale = Math.min(
        Math.max(startScale.value * e.scale, MIN_SCALE * PINCH_UNDERSHOOT),
        MAX_SCALE * PINCH_OVERSHOOT
      );
      const k = newScale / startScale.value;
      const focalX = e.focalX - width / 2;
      const focalY = e.focalY - height / 2;
      scale.value = newScale;
      translateX.value = focalX - k * (startFocalX.value - startTranslateX.value);
      translateY.value = focalY - k * (startFocalY.value - startTranslateY.value);
    })
    .onFinalize(() => {
      'worklet';
      if (!isPinching.value) return;
      isPinching.value = false;

      if (scale.value < 1.1) {
        scale.value = withSpring(1, SNAP_SPRING);
        translateX.value = withSpring(0, SNAP_SPRING);
        translateY.value = withSpring(0, SNAP_SPRING);
        runOnJS(notifyZoomChange)(false);
        return;
      }

      const targetScale = Math.min(scale.value, MAX_SCALE);
      // Shrinking back from overshoot happens around the screen centre
      const k = targetScale / scale.value;
      const target = clampTranslation(translateX.value * k, translateY.value * k, targetScale);
      if (targetScale !== scale.value) scale.value = withSpring(targetScale, SNAP_SPRING);
      translateX.value = withSpring(target.x, SNAP_SPRING);
      translateY.value = withSpring(target.y, SNAP_SPRING);
      runOnJS(notifyZoomChange)(true);
    });

  // Pan gesture for zoomed image dragging and dismiss.
  // Not zoomed: only a vertical drag starts it (dismiss), so horizontal swipes
  // still page the gallery. Zoomed: a drag in any direction pans the picture,
  // stretches a little past the edges, and glides on after release.
  const basePanGesture = Gesture.Pan()
    .maxPointers(1)
    .enabled(!IS_WEB);
  const panGesture = (isZoomed
    ? basePanGesture.minDistance(1)
    : basePanGesture.activeOffsetY([-10, 10]).failOffsetX([-20, 20]))
    .onStart(() => {
      'worklet';
      cancelAnimation(translateX);
      cancelAnimation(translateY);
      startTranslateX.value = translateX.value;
      startTranslateY.value = translateY.value;
    })
    .onUpdate((e) => {
      'worklet';
      if (isPinching.value) return;
      if (scale.value > 1) {
        const max = getMaxTranslate(scale.value);
        translateX.value = rubberBand(startTranslateX.value + e.translationX, max.x, width);
        translateY.value = rubberBand(startTranslateY.value + e.translationY, max.y, height);
      } else {
        // When not zoomed, only handle vertical dismiss gesture
        dismissY.value = e.translationY;
        dismissProgress.value = Math.min(Math.abs(e.translationY) / DISMISS_THRESHOLD, 1);
      }
    })
    .onEnd((e) => {
      'worklet';
      if (scale.value > 1) {
        if (isPinching.value) return;
        const max = getMaxTranslate(scale.value);
        translateX.value = glide(translateX.value, e.velocityX, max.x);
        translateY.value = glide(translateY.value, e.velocityY, max.y);
      } else {
        const absY = Math.abs(e.translationY);

        if (absY > DISMISS_THRESHOLD) {
          runOnJS(onClose)();
          return;
        }

        dismissY.value = withTiming(0);
        dismissProgress.value = withTiming(0);
      }
    });

  // Double tap to zoom in/out
  const doubleTapGesture = Gesture.Tap()
    .numberOfTaps(2)
    .onEnd((e) => {
      'worklet';
      if (scale.value > 1) {
        scale.value = withTiming(1);
        translateX.value = withTiming(0);
        translateY.value = withTiming(0);
        runOnJS(notifyZoomChange)(false);
      } else {
        const newScale = 2.5;
        const target = clampTranslation(
          (e.x - width / 2) * (1 - newScale),
          (e.y - height / 2) * (1 - newScale),
          newScale
        );
        scale.value = withTiming(newScale);
        translateX.value = withTiming(target.x);
        translateY.value = withTiming(target.y);
        runOnJS(notifyZoomChange)(true);
      }
    });

  // Single tap to close
  const singleTapGesture = Gesture.Tap()
    .maxDuration(250)
    .requireExternalGestureToFail(doubleTapGesture)
    .onEnd(() => {
      'worklet';
      if (scale.value <= 1) {
        runOnJS(onClose)();
      }
    });

  const tapGestures = Gesture.Exclusive(doubleTapGesture, singleTapGesture);

  const composedGesture = Gesture.Race(
    Gesture.Simultaneous(pinchGesture, panGesture),
    tapGestures
  );

  const animatedStyle = useAnimatedStyle(() => ({
    transform: [
      { translateX: translateX.value },
      { translateY: translateY.value + dismissY.value },
      { scale: scale.value * interpolate(dismissProgress.value, [0, 1], [1, 0.9]) },
    ],
  }));

  return (
    <GestureDetector gesture={composedGesture}>
      <Animated.View
        style={[styles.imageContainer, { width, height }]}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onPointerCancel={handlePointerUp}
        onPointerLeave={handlePointerUp}
      >
        <Animated.View style={animatedStyle}>
          {uri ? (
            <Image
              source={{ uri }}
              style={{ width, height: imageHeight }}
              contentFit="contain"
              onLoad={handleImageLoad}
            />
          ) : (
            <View style={{ width, height: imageHeight, alignItems: 'center', justifyContent: 'center' }}>
              <ActivityIndicator color="white" />
            </View>
          )}
        </Animated.View>
      </Animated.View>
    </GestureDetector>
  );
}

const styles = StyleSheet.create({
  flex: {
    flex: 1,
  },
  container: {
    flex: 1,
  },
  closeButton: {
    position: "absolute",
    right: 16,
    zIndex: 10,
    width: 44,
    height: 44,
    borderRadius: 22,
    backgroundColor: "rgba(255, 255, 255, 0.2)",
    alignItems: "center",
    justifyContent: "center",
  },
  navButton: {
    position: "absolute",
    top: "50%",
    marginTop: -22,
    zIndex: 10,
    width: 44,
    height: 44,
    borderRadius: 22,
    backgroundColor: "rgba(255, 255, 255, 0.2)",
    alignItems: "center",
    justifyContent: "center",
  },
  navButtonLeft: {
    left: 16,
  },
  navButtonRight: {
    right: 16,
  },
  imageContainer: {
    justifyContent: "center",
    alignItems: "center",
  },
  footer: {
    position: 'absolute',
    left: 0,
    right: 0,
    bottom: 0,
  },
  pagination: {
    position: "absolute",
    left: 0,
    right: 0,
    flexDirection: "row",
    justifyContent: "center",
    alignItems: "center",
    gap: 8,
  },
  dot: {
    width: 8,
    height: 8,
    borderRadius: 4,
    backgroundColor: "rgba(255, 255, 255, 0.4)",
  },
  dotActive: {
    backgroundColor: "white",
  },
});
