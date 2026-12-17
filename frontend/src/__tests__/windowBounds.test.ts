import { describe, expect, it } from 'vitest';
import {
  clampBoundsToWorkArea,
  computeStudioBounds,
  computeTopCenterMiniBounds,
  DisplayLike,
  MINI_DOCK_COLLAPSED_SIZE,
  MINI_DOCK_EXPANDED_SIZE,
  resolveBoundsOnDisplayChange,
  selectActiveDisplay,
  TOP_DOCK_MARGIN,
} from '../../desktop/windowBounds';

describe('Desktop Window Bounds & Multi-Display Positioning', () => {
  const primary: DisplayLike = {
    id: 1,
    bounds: { x: 0, y: 0, width: 1920, height: 1080 },
    workArea: { x: 0, y: 0, width: 1920, height: 1040 },
    scaleFactor: 1,
  };

  const secondaryLeft: DisplayLike = {
    id: 2,
    bounds: { x: -1920, y: 0, width: 1920, height: 1080 },
    workArea: { x: -1920, y: 24, width: 1920, height: 1016 },
    scaleFactor: 1.5,
  };

  it('selects the active display from cursor or active window bounds at startup', () => {
    expect(selectActiveDisplay([primary, secondaryLeft], primary, { x: -500, y: 300 }).id).toBe(2);
    expect(selectActiveDisplay([primary, secondaryLeft], primary, { x: 500, y: 300 }).id).toBe(1);
    expect(
      selectActiveDisplay(
        [primary, secondaryLeft],
        primary,
        { x: 500, y: 300 },
        { x: -1600, y: 100, width: 800, height: 600 }
      ).id
    ).toBe(2);
    expect(selectActiveDisplay([primary, secondaryLeft], primary, null).id).toBe(1);
  });

  it('positions mini dock at top-center of selected display workArea (collapsed and expanded)', () => {
    const collapsed = computeTopCenterMiniBounds(secondaryLeft, { expanded: false });
    expect(collapsed).toEqual({
      width: MINI_DOCK_COLLAPSED_SIZE.width,
      height: MINI_DOCK_COLLAPSED_SIZE.height,
      x: Math.round(-1920 + (1920 - MINI_DOCK_COLLAPSED_SIZE.width) / 2),
      y: 24 + TOP_DOCK_MARGIN,
    });

    const expanded = computeTopCenterMiniBounds(primary, { expanded: true });
    expect(expanded).toEqual({
      width: MINI_DOCK_EXPANDED_SIZE.width,
      height: MINI_DOCK_EXPANDED_SIZE.height,
      x: Math.round((1920 - MINI_DOCK_EXPANDED_SIZE.width) / 2),
      y: TOP_DOCK_MARGIN,
    });
  });

  it('centers Studio window within display workArea', () => {
    const studio = computeStudioBounds(primary);
    expect(studio.width).toBe(1180);
    expect(studio.height).toBe(780);
    expect(studio.x).toBe(Math.round((1920 - 1180) / 2));
    expect(studio.y).toBe(Math.round((1040 - 780) / 2));
  });

  it('re-snaps top-center dock on display metrics changes when not manually dragged, and clamps when dragged', () => {
    const autoDocked = resolveBoundsOnDisplayChange({
      mode: 'mini',
      currentBounds: { x: 100, y: 100, width: 560, height: 360 },
      matchedDisplay: secondaryLeft,
      displays: [primary, secondaryLeft],
      primaryDisplay: primary,
      hasUserDraggedDock: false,
      isMiniExpanded: true,
    });
    expect(autoDocked.resetDraggedFlag).toBe(false);
    expect(autoDocked.bounds.x).toBe(Math.round(-1920 + (1920 - 560) / 2));
    expect(autoDocked.bounds.y).toBe(24 + TOP_DOCK_MARGIN);

    const dragged = resolveBoundsOnDisplayChange({
      mode: 'mini',
      currentBounds: { x: -120, y: 950, width: 560, height: 360 },
      matchedDisplay: secondaryLeft,
      displays: [primary, secondaryLeft],
      primaryDisplay: primary,
      hasUserDraggedDock: true,
      isMiniExpanded: true,
    });
    expect(dragged.resetDraggedFlag).toBe(false);
    expect(dragged.bounds).toEqual(
      clampBoundsToWorkArea({ x: -120, y: 950, width: 560, height: 360 }, secondaryLeft.workArea)
    );
  });

  it('falls back to primary display top-center when the current monitor is disconnected', () => {
    const disconnected = resolveBoundsOnDisplayChange({
      mode: 'mini',
      currentBounds: { x: -1400, y: 200, width: 560, height: 96 },
      matchedDisplay: secondaryLeft,
      displays: [primary],
      primaryDisplay: primary,
      hasUserDraggedDock: true,
      isMiniExpanded: false,
    });
    expect(disconnected.resetDraggedFlag).toBe(true);
    expect(disconnected.bounds).toEqual(computeTopCenterMiniBounds(primary, { expanded: false }));
  });
});
