export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface PointLike {
  x: number;
  y: number;
}

export interface DisplayLike {
  id: number;
  workArea: Rect;
  bounds?: Rect;
  scaleFactor?: number;
}

export const TOP_DOCK_MARGIN = 12;
export const MINI_DOCK_COLLAPSED_SIZE = { width: 560, height: 96 };
export const MINI_DOCK_EXPANDED_SIZE = { width: 560, height: 360 };
export const STUDIO_DEFAULT_SIZE = { width: 1180, height: 780 };

function rectContainsPoint(rect: Rect, point: PointLike): boolean {
  return (
    point.x >= rect.x &&
    point.x < rect.x + rect.width &&
    point.y >= rect.y &&
    point.y < rect.y + rect.height
  );
}

function distanceSquaredToRectCenter(rect: Rect, point: PointLike): number {
  const cx = rect.x + rect.width / 2;
  const cy = rect.y + rect.height / 2;
  const dx = point.x - cx;
  const dy = point.y - cy;
  return dx * dx + dy * dy;
}

export function selectActiveDisplay(
  displays: DisplayLike[],
  primaryDisplay: DisplayLike,
  cursorPoint?: PointLike | null,
  activeWindowBounds?: Rect | null
): DisplayLike {
  const pool = displays.length > 0 ? displays : [primaryDisplay];

  if (
    activeWindowBounds &&
    Number.isFinite(activeWindowBounds.width) &&
    Number.isFinite(activeWindowBounds.height) &&
    activeWindowBounds.width > 0 &&
    activeWindowBounds.height > 0
  ) {
    const center: PointLike = {
      x: activeWindowBounds.x + activeWindowBounds.width / 2,
      y: activeWindowBounds.y + activeWindowBounds.height / 2,
    };
    const byWindow = pool.find((d) => rectContainsPoint(d.bounds ?? d.workArea, center));
    if (byWindow) {
      return byWindow;
    }
  }

  if (cursorPoint && Number.isFinite(cursorPoint.x) && Number.isFinite(cursorPoint.y)) {
    const exact = pool.find((d) => rectContainsPoint(d.bounds ?? d.workArea, cursorPoint));
    if (exact) {
      return exact;
    }
    let nearest = pool[0];
    let minDist = distanceSquaredToRectCenter(nearest.bounds ?? nearest.workArea, cursorPoint);
    for (let i = 1; i < pool.length; i++) {
      const dist = distanceSquaredToRectCenter(pool[i].bounds ?? pool[i].workArea, cursorPoint);
      if (dist < minDist) {
        minDist = dist;
        nearest = pool[i];
      }
    }
    return nearest;
  }

  return primaryDisplay;
}

export function computeTopCenterMiniBounds(
  display: DisplayLike,
  options?: {
    expanded?: boolean;
    collapsedWidth?: number;
    collapsedHeight?: number;
    expandedWidth?: number;
    expandedHeight?: number;
    topMargin?: number;
  }
): Rect {
  const { x: waX, y: waY, width: waW, height: waH } = display.workArea;
  const margin = options?.topMargin ?? TOP_DOCK_MARGIN;
  const expanded = options?.expanded ?? true;
  const targetWidth = expanded
    ? (options?.expandedWidth ?? MINI_DOCK_EXPANDED_SIZE.width)
    : (options?.collapsedWidth ?? MINI_DOCK_COLLAPSED_SIZE.width);
  const targetHeight = expanded
    ? (options?.expandedHeight ?? MINI_DOCK_EXPANDED_SIZE.height)
    : (options?.collapsedHeight ?? MINI_DOCK_COLLAPSED_SIZE.height);

  const maxAvailWidth = Math.max(320, waW - margin * 2);
  const maxAvailHeight = Math.max(76, waH - margin * 2);
  const width = Math.min(targetWidth, maxAvailWidth);
  const height = Math.min(targetHeight, maxAvailHeight);

  return {
    width,
    height,
    x: Math.round(waX + (waW - width) / 2),
    y: Math.round(waY + margin),
  };
}

export function computeStudioBounds(display: DisplayLike): Rect {
  const { x: waX, y: waY, width: waW, height: waH } = display.workArea;
  const width = Math.min(STUDIO_DEFAULT_SIZE.width, Math.max(420, waW - 48));
  const height = Math.min(STUDIO_DEFAULT_SIZE.height, Math.max(520, waH - 48));
  return {
    width,
    height,
    x: Math.round(waX + (waW - width) / 2),
    y: Math.round(waY + (waH - height) / 2),
  };
}

export function clampBoundsToWorkArea(bounds: Rect, workArea: Rect): Rect {
  const width = Math.min(bounds.width, Math.max(200, workArea.width));
  const height = Math.min(bounds.height, Math.max(72, workArea.height));
  const maxX = workArea.x + workArea.width - width;
  const maxY = workArea.y + workArea.height - height;
  return {
    width,
    height,
    x: Math.max(workArea.x, Math.min(maxX, bounds.x)),
    y: Math.max(workArea.y, Math.min(maxY, bounds.y)),
  };
}

export function resolveBoundsOnDisplayChange(params: {
  mode: 'mini' | 'studio';
  currentBounds: Rect;
  matchedDisplay?: DisplayLike | null;
  displays: DisplayLike[];
  primaryDisplay: DisplayLike;
  hasUserDraggedDock: boolean;
  isMiniExpanded: boolean;
}): { bounds: Rect; resetDraggedFlag: boolean } {
  const {
    mode,
    currentBounds,
    matchedDisplay,
    displays,
    primaryDisplay,
    hasUserDraggedDock,
    isMiniExpanded,
  } = params;

  const matchedStillExists = Boolean(
    matchedDisplay && displays.some((d) => d.id === matchedDisplay.id)
  );
  const targetDisplay = matchedStillExists && matchedDisplay ? matchedDisplay : primaryDisplay;

  if (mode === 'mini') {
    if (!hasUserDraggedDock || !matchedStillExists) {
      return {
        bounds: computeTopCenterMiniBounds(targetDisplay, { expanded: isMiniExpanded }),
        resetDraggedFlag: !matchedStillExists,
      };
    }
    return {
      bounds: clampBoundsToWorkArea(currentBounds, targetDisplay.workArea),
      resetDraggedFlag: false,
    };
  }

  return {
    bounds: clampBoundsToWorkArea(currentBounds, targetDisplay.workArea),
    resetDraggedFlag: false,
  };
}
