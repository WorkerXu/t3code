/* oxlint-disable t3code/no-untranslated-copy -- Chinese-only custom workbench library zoomable image viewer and fullscreen lightbox */
import { Maximize2Icon, Minimize2Icon, XIcon, ZoomInIcon, ZoomOutIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

import { Button } from "../../components/ui/button";
import { useStableCallback } from "../../hooks/useStableCallback";
import { cn } from "../../lib/utils";

const ZOOM_STEPS = [50, 75, 100, 150, 200, 300, 400] as const;
const MIN_ZOOM_PERCENT = 50;
const MAX_ZOOM_PERCENT = 400;
const DEFAULT_ZOOM_IN_FROM_FIT = 150;
const DEFAULT_ZOOM_OUT_FROM_FIT = 75;
const DOUBLE_CLICK_ZOOM_PERCENT = 200;

type ZoomMode = "fit" | "scale";

interface ZoomState {
  readonly mode: ZoomMode;
  readonly percent: number;
}

function stepZoomState(current: ZoomState, direction: 1 | -1): ZoomState {
  if (current.mode === "fit") {
    return {
      mode: "scale",
      percent: direction > 0 ? DEFAULT_ZOOM_IN_FROM_FIT : DEFAULT_ZOOM_OUT_FROM_FIT,
    };
  }
  if (direction > 0) {
    const next = ZOOM_STEPS.find((step) => step > current.percent) ?? MAX_ZOOM_PERCENT;
    return { mode: "scale", percent: next };
  }
  for (let idx = ZOOM_STEPS.length - 1; idx >= 0; idx -= 1) {
    const step = ZOOM_STEPS[idx]!;
    if (step < current.percent) {
      return { mode: "scale", percent: step };
    }
  }
  return { mode: "scale", percent: MIN_ZOOM_PERCENT };
}

function toggleDoubleClickZoom(current: ZoomState): ZoomState {
  if (current.mode === "fit") {
    return { mode: "scale", percent: DOUBLE_CLICK_ZOOM_PERCENT };
  }
  return { mode: "fit", percent: 100 };
}

function computeScaledImageStyle(
  naturalSize: { readonly width: number; readonly height: number },
  zoomPercent: number,
): { readonly width: string; readonly height?: string } {
  if (naturalSize.width > 0 && naturalSize.height > 0) {
    return {
      width: `${Math.max(1, Math.round((naturalSize.width * zoomPercent) / 100))}px`,
      height: `${Math.max(1, Math.round((naturalSize.height * zoomPercent) / 100))}px`,
    };
  }
  return {
    width: `${zoomPercent}%`,
  };
}

interface ZoomToolbarProps {
  readonly zoom: ZoomState;
  readonly isLightbox: boolean;
  readonly onZoomOut: () => void;
  readonly onZoomIn: () => void;
  readonly onFit: () => void;
  readonly onOriginal: () => void;
  readonly onToggleLightbox: () => void;
}

function LibraryZoomToolbar({
  zoom,
  isLightbox,
  onZoomOut,
  onZoomIn,
  onFit,
  onOriginal,
  onToggleLightbox,
}: ZoomToolbarProps) {
  const atMinZoom = zoom.mode === "scale" && zoom.percent <= MIN_ZOOM_PERCENT;
  const atMaxZoom = zoom.mode === "scale" && zoom.percent >= MAX_ZOOM_PERCENT;
  const isFit = zoom.mode === "fit";
  const isOriginal = zoom.mode === "scale" && zoom.percent === 100;
  const zoomLabel = isFit ? "适应" : `${zoom.percent}%`;

  return (
    <div
      role="toolbar"
      aria-label={isLightbox ? "全屏图片缩放控制" : "图片缩放控制"}
      className="pointer-events-auto inline-flex max-w-full flex-wrap items-center justify-center gap-1 rounded-full border border-border bg-card/95 px-2 py-1 shadow-lg backdrop-blur-sm"
    >
      <Button
        size="icon-xs"
        variant="ghost"
        aria-label="缩小图片"
        disabled={atMinZoom}
        onClick={onZoomOut}
      >
        <ZoomOutIcon className="size-3.5" />
      </Button>
      <span
        data-library-zoom-value="true"
        className="min-w-11 px-1 text-center text-xs font-medium tabular-nums text-foreground"
      >
        {zoomLabel}
      </span>
      <Button
        size="icon-xs"
        variant="ghost"
        aria-label="放大图片"
        disabled={atMaxZoom}
        onClick={onZoomIn}
      >
        <ZoomInIcon className="size-3.5" />
      </Button>
      <span className="mx-0.5 h-3.5 w-px bg-border" aria-hidden="true" />
      <Button
        size="xs"
        variant={isFit ? "secondary" : "ghost"}
        aria-pressed={isFit}
        onClick={onFit}
      >
        适应窗口
      </Button>
      <Button
        size="xs"
        variant={isOriginal ? "secondary" : "ghost"}
        aria-pressed={isOriginal}
        onClick={onOriginal}
      >
        1:1 原图
      </Button>
      <span className="mx-0.5 h-3.5 w-px bg-border" aria-hidden="true" />
      <Button size="xs" variant="ghost" onClick={onToggleLightbox}>
        {isLightbox ? (
          <>
            <Minimize2Icon className="size-3.5" />
            退出全屏
          </>
        ) : (
          <>
            <Maximize2Icon className="size-3.5" />
            全屏放大
          </>
        )}
      </Button>
    </div>
  );
}

interface ImageCanvasViewportProps {
  readonly src: string;
  readonly alt: string;
  readonly zoom: ZoomState;
  readonly naturalSize: { readonly width: number; readonly height: number };
  readonly isLightbox: boolean;
  readonly failed: boolean;
  readonly fallbackHint: string;
  readonly onImageLoad: (width: number, height: number) => void;
  readonly onImageError: () => void;
  readonly onFitImageClick?: (() => void) | undefined;
  readonly onImageDoubleClick: () => void;
  readonly onWheelZoom: (direction: 1 | -1) => void;
  readonly onBackdropClick?: (() => void) | undefined;
}

function ImageCanvasViewport({
  src,
  alt,
  zoom,
  naturalSize,
  isLightbox,
  failed,
  fallbackHint,
  onImageLoad,
  onImageError,
  onFitImageClick,
  onImageDoubleClick,
  onWheelZoom,
  onBackdropClick,
}: ImageCanvasViewportProps) {
  const [dragging, setDragging] = useState(false);
  const dragRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    scrollLeft: number;
    scrollTop: number;
    captured: boolean;
  } | null>(null);
  const movedDuringDragRef = useRef(false);
  const pointerDownOnChildRef = useRef(false);
  const wheelZoom = useStableCallback(onWheelZoom);

  const attachViewport = (viewport: HTMLDivElement | null) => {
    if (!viewport) return;
    const handleWheel = (event: WheelEvent) => {
      if (event.deltaY === 0) return;
      if (!isLightbox && !event.ctrlKey && !event.metaKey) return;
      event.preventDefault();
      event.stopPropagation();
      wheelZoom(event.deltaY < 0 ? 1 : -1);
    };
    viewport.addEventListener("wheel", handleWheel, { passive: false });
    return () => {
      viewport.removeEventListener("wheel", handleWheel);
    };
  };

  const isScaled = zoom.mode === "scale";
  const scaledStyle = isScaled ? computeScaledImageStyle(naturalSize, zoom.percent) : undefined;

  return (
    <div
      ref={attachViewport}
      data-library-image-stage={isLightbox ? "lightbox" : "inline"}
      data-zoom-mode={zoom.mode}
      data-zoom-percent={String(zoom.percent)}
      className={cn(
        "flex min-h-0 flex-1 scrollbar-gutter-both",
        isScaled
          ? dragging
            ? "cursor-grabbing overflow-auto overscroll-contain p-4 pb-16"
            : "cursor-grab overflow-auto overscroll-contain p-4 pb-16"
          : "flex-col items-center justify-center gap-2 overflow-hidden p-3 pb-14",
      )}
      onPointerDown={(event) => {
        pointerDownOnChildRef.current = event.target !== event.currentTarget;
        if (!isScaled || event.button !== 0 || dragRef.current) return;
        const viewport = event.currentTarget;
        const bounds = viewport.getBoundingClientRect();
        // Ignore clicks on native scrollbar tracks so scrolling remains responsive.
        if (
          event.clientX - bounds.left >= viewport.clientWidth ||
          event.clientY - bounds.top >= viewport.clientHeight
        ) {
          return;
        }
        movedDuringDragRef.current = false;
        dragRef.current = {
          pointerId: event.pointerId,
          startX: event.clientX,
          startY: event.clientY,
          scrollLeft: viewport.scrollLeft,
          scrollTop: viewport.scrollTop,
          captured: false,
        };
      }}
      onPointerMove={(event) => {
        const drag = dragRef.current;
        if (!drag || drag.pointerId !== event.pointerId) return;
        const deltaX = event.clientX - drag.startX;
        const deltaY = event.clientY - drag.startY;
        if (!drag.captured && Math.hypot(deltaX, deltaY) > 4) {
          drag.captured = true;
          movedDuringDragRef.current = true;
          event.currentTarget.setPointerCapture(event.pointerId);
          setDragging(true);
        }
        if (drag.captured) {
          event.currentTarget.scrollLeft = drag.scrollLeft - deltaX;
          event.currentTarget.scrollTop = drag.scrollTop - deltaY;
        }
      }}
      onPointerUp={(event) => {
        const drag = dragRef.current;
        if (!drag || drag.pointerId !== event.pointerId) return;
        if (drag.captured && event.currentTarget.hasPointerCapture(event.pointerId)) {
          event.currentTarget.releasePointerCapture(event.pointerId);
        }
        dragRef.current = null;
        setDragging(false);
      }}
      onLostPointerCapture={(event) => {
        if (dragRef.current?.pointerId !== event.pointerId) return;
        dragRef.current = null;
        setDragging(false);
      }}
      onClick={(event) => {
        const startedOnChild = pointerDownOnChildRef.current;
        pointerDownOnChildRef.current = false;
        if (movedDuringDragRef.current) {
          movedDuringDragRef.current = false;
          return;
        }
        if (!startedOnChild && onBackdropClick && event.target === event.currentTarget) {
          onBackdropClick();
        }
      }}
    >
      <img
        src={src}
        alt={alt}
        draggable={false}
        style={scaledStyle}
        onLoad={(event) => {
          onImageLoad(event.currentTarget.naturalWidth, event.currentTarget.naturalHeight);
        }}
        onError={onImageError}
        onClick={(event) => {
          if (movedDuringDragRef.current) {
            movedDuringDragRef.current = false;
            return;
          }
          if (!isScaled && onFitImageClick) {
            event.stopPropagation();
            onFitImageClick();
          }
        }}
        onDoubleClick={(event) => {
          event.stopPropagation();
          onImageDoubleClick();
        }}
        className={
          isScaled
            ? "m-auto block max-w-none shrink-0 rounded-md border border-border/70 bg-background/10 select-none"
            : isLightbox
              ? "max-h-full max-w-full cursor-zoom-in rounded-md object-contain shadow-2xl select-none"
              : "max-h-full max-w-full cursor-zoom-in rounded-md border border-border/70 bg-background/40 object-contain select-none"
        }
      />
      {failed && !isScaled ? (
        <p className="rounded-md border border-border bg-card/90 px-2.5 py-1 text-xs text-muted-foreground">
          {fallbackHint}
        </p>
      ) : null}
    </div>
  );
}

interface LibraryZoomableImageProps {
  readonly src: string;
  readonly alt: string;
  readonly fallbackHint?: string | undefined;
  readonly onLightboxOpenChange?: ((open: boolean) => void) | undefined;
}

export function LibraryZoomableImage({
  src,
  alt,
  fallbackHint,
  onLightboxOpenChange,
}: LibraryZoomableImageProps) {
  return (
    <LibraryZoomableImageInner
      key={src}
      src={src}
      alt={alt}
      fallbackHint={fallbackHint ?? "图片未能内联加载，可点击右上角「新标签打开」查看。"}
      onLightboxOpenChange={onLightboxOpenChange}
    />
  );
}

function LibraryZoomableImageInner({
  src,
  alt,
  fallbackHint,
  onLightboxOpenChange,
}: {
  readonly src: string;
  readonly alt: string;
  readonly fallbackHint: string;
  readonly onLightboxOpenChange?: ((open: boolean) => void) | undefined;
}) {
  const [inlineZoom, setInlineZoom] = useState<ZoomState>({ mode: "fit", percent: 100 });
  const [lightboxOpen, setLightboxOpen] = useState(false);
  const [lightboxZoom, setLightboxZoom] = useState<ZoomState>({ mode: "fit", percent: 100 });
  const [naturalSize, setNaturalSize] = useState({ width: 0, height: 0 });
  const [failed, setFailed] = useState(false);

  const notifyLightboxOpenChange = useStableCallback((open: boolean) => {
    onLightboxOpenChange?.(open);
  });

  const openLightbox = () => {
    setLightboxZoom(inlineZoom);
    setLightboxOpen(true);
    notifyLightboxOpenChange(true);
  };

  const closeLightbox = () => {
    setLightboxOpen(false);
    notifyLightboxOpenChange(false);
  };

  const handleCloseLightbox = useStableCallback(closeLightbox);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- ensures parent dialogs unlock Escape handling if this image unmounts while the lightbox is open
  useEffect(() => {
    return () => {
      notifyLightboxOpenChange(false);
    };
  }, [notifyLightboxOpenChange]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- captures Escape and zoom hotkeys in the capture phase so closing the fullscreen lightbox never dismisses outer dialogs
  useEffect(() => {
    if (!lightboxOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing) return;
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation();
        handleCloseLightbox();
        return;
      }
      if (event.ctrlKey || event.metaKey || event.altKey) return;
      if (event.key === "+" || event.key === "=") {
        event.preventDefault();
        event.stopPropagation();
        setLightboxZoom((prev) => stepZoomState(prev, 1));
      } else if (event.key === "-") {
        event.preventDefault();
        event.stopPropagation();
        setLightboxZoom((prev) => stepZoomState(prev, -1));
      } else if (event.key === "0") {
        event.preventDefault();
        event.stopPropagation();
        setLightboxZoom({ mode: "fit", percent: 100 });
      } else if (event.key === "1") {
        event.preventDefault();
        event.stopPropagation();
        setLightboxZoom({ mode: "scale", percent: 100 });
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [handleCloseLightbox, lightboxOpen]);

  const lightboxNode = lightboxOpen ? (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={`全屏查看 ${alt}`}
      data-library-image-lightbox="true"
      onClick={(event) => {
        if (event.target === event.currentTarget) {
          closeLightbox();
        }
      }}
      className="fixed inset-0 z-[70] flex items-center justify-center bg-black/90 p-3 backdrop-blur-xs sm:p-4"
    >
      <div className="relative flex h-[90vh] w-[94vw] flex-col overflow-hidden">
        <div className="pointer-events-none absolute inset-x-0 top-0 z-20 flex items-center justify-between gap-2 p-2">
          <div className="pointer-events-auto max-w-[70%] truncate rounded-full border border-border bg-card/90 px-3 py-1 text-xs font-medium text-foreground shadow-sm backdrop-blur-sm">
            {alt}
          </div>
          <div className="pointer-events-auto">
            <Button
              size="icon-sm"
              variant="media-close"
              aria-label="关闭全屏预览"
              onClick={closeLightbox}
            >
              <XIcon className="size-4" />
            </Button>
          </div>
        </div>

        <ImageCanvasViewport
          src={src}
          alt={alt}
          zoom={lightboxZoom}
          naturalSize={naturalSize}
          isLightbox
          failed={failed}
          fallbackHint={fallbackHint}
          onImageLoad={(width, height) => {
            setFailed(false);
            if (width > 0 && height > 0) {
              setNaturalSize({ width, height });
            }
          }}
          onImageError={() => setFailed(true)}
          onImageDoubleClick={() => setLightboxZoom((prev) => toggleDoubleClickZoom(prev))}
          onWheelZoom={(direction) => setLightboxZoom((prev) => stepZoomState(prev, direction))}
          onBackdropClick={closeLightbox}
        />

        <div className="pointer-events-none absolute inset-x-0 bottom-3 z-20 flex justify-center px-3">
          <LibraryZoomToolbar
            zoom={lightboxZoom}
            isLightbox
            onZoomOut={() => setLightboxZoom((prev) => stepZoomState(prev, -1))}
            onZoomIn={() => setLightboxZoom((prev) => stepZoomState(prev, 1))}
            onFit={() => setLightboxZoom({ mode: "fit", percent: 100 })}
            onOriginal={() => setLightboxZoom({ mode: "scale", percent: 100 })}
            onToggleLightbox={closeLightbox}
          />
        </div>
      </div>
    </div>
  ) : null;

  return (
    <div className="relative flex h-full min-h-[60vh] w-full flex-1 flex-col overflow-hidden rounded-lg border border-border bg-muted/20">
      <ImageCanvasViewport
        src={src}
        alt={alt}
        zoom={inlineZoom}
        naturalSize={naturalSize}
        isLightbox={false}
        failed={failed}
        fallbackHint={fallbackHint}
        onImageLoad={(width, height) => {
          setFailed(false);
          if (width > 0 && height > 0) {
            setNaturalSize({ width, height });
          }
        }}
        onImageError={() => setFailed(true)}
        onFitImageClick={openLightbox}
        onImageDoubleClick={() => setInlineZoom((prev) => toggleDoubleClickZoom(prev))}
        onWheelZoom={(direction) => setInlineZoom((prev) => stepZoomState(prev, direction))}
      />

      <div className="pointer-events-none absolute inset-x-0 bottom-3 z-10 flex justify-center px-3">
        <LibraryZoomToolbar
          zoom={inlineZoom}
          isLightbox={false}
          onZoomOut={() => setInlineZoom((prev) => stepZoomState(prev, -1))}
          onZoomIn={() => setInlineZoom((prev) => stepZoomState(prev, 1))}
          onFit={() => setInlineZoom({ mode: "fit", percent: 100 })}
          onOriginal={() => setInlineZoom({ mode: "scale", percent: 100 })}
          onToggleLightbox={openLightbox}
        />
      </div>

      {lightboxNode
        ? typeof document !== "undefined"
          ? createPortal(lightboxNode, document.body)
          : lightboxNode
        : null}
    </div>
  );
}
