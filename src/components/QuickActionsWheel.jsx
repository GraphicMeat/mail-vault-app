// The quick action wheel, menu and inline bar, presentational: `QuickActionsConfigured` draws what
// `config` (the shape of src/utils/quickActions.js) and `descriptors` (label, glyph, onActivate)
// say, with no store, service or desktop i18n behind it. Desktop reaches it through QuickActions.jsx
// (its stores and translator); the phone renders it directly (src/mobile/quickActions/), so both
// apps draw one wheel from one stylesheet. The translator comes from views/viewContext.
// `forceRadial` skips the window-size gate for a wheel (a phone is narrower than the 420px the
// desktop wheel needs); `data-hot` on a wedge lights it as hover does, for a touch that slides
// over wedges (a touch never hovers). `MenuSheet` (title, onClose, children) is the sheet the menu
// trigger opens, handed in because it is the desktop's and reaches its i18n; without one the menu
// is a popover, as it always is at the pointer.
import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
} from "react";
import {
  ChevronLeft,
  ChevronRight,
  FolderInput,
  MailCheck,
  MoreHorizontal,
  Send,
  Trash2,
} from "lucide-react";
import { Popover } from "./ui/Popover";
import { followFinger } from "./quickActionsFinger";
import { haptic } from "../mobile/haptics";
import { useT } from "./settings/views/viewContext";
import { quickActionColorFor } from "../utils/quickActionColors";
import { drawnQuickActions, groupRadialEntries, isQuickActionMark } from "../utils/quickActions";
import "../styles/quick-actions.css";

const DESTRUCTIVE = new Set(["delete", "deleteServer", "deleteEverywhere"]);
const UNSAFE_FAVORITE = new Set([...DESTRUCTIVE, "unarchive"]);
// Two sides of one state: a selection's sheet lists only a side some ticked message needs.
const PAIRED = new Set(["archive", "unarchive", "markRead", "markUnread", "star", "unstar"]);
const PAGE_SIZE = 8;
// A spacer's narrowest, and the menu trigger an overflowing bar ends in: 44px in a phone's
// reader (responsive.css), 32px in the selection bar.
const SPACER_WIDTH = 8;
const TRIGGER_WIDTH = { reader: 44, selection: 32 };
const CATEGORY_ICONS = {
  send: Send,
  mark: MailCheck,
  organize: FolderInput,
  delete: Trash2,
  more: MoreHorizontal,
};
// Radii, in % of the wheel box. A categorized wheel keeps its inner ring
// inside INNER_RING and fans a category's actions out in the ARC_RING band.
// Both bands are about as thick as each other (64px and 62px on the 400px
// wheel), and the inner one starts right outside the 126px center disc, so a
// category and its actions are each a wedge nearly a whole band deep. The
// categorized wheel's CSS (rim stops, backdrop inset) follows INNER_RING.outer.
const INNER_RING = { outer: 33, inner: 17, content: 25 };
const ARC_RING = { outer: 50, inner: 34.5, content: 42.25 };
const ARC_SLOT = 34;
// Hover intent: with an arc open, a move onto another category (or a direct
// wedge) waits this long before swapping, and reaching the open arc cancels
// it. A straight path from a category to its far arc items crosses its
// neighbours' wedges.
const ARC_SWAP_DELAY = 100;
// The flat wheel's one ring.
const RING = { outer: 50, inner: 24 };
const WHEEL_SIZE = 304;
const CATEGORY_WHEEL_SIZE = 400;
export const CATEGORY_WHEEL = {
  size: CATEGORY_WHEEL_SIZE, inner: INNER_RING, arc: ARC_RING,
};
// A picture of a radial layout that nothing can open (Settings' option cards):
// the wheel is drawn open, in place. Everywhere else, the Settings sample
// included, a wheel sits behind its trigger and opens over the page, as it
// does in the list.
export const QuickActionWheelInPlace = createContext(false);
// A wedge's clip-path depends only on its position, count and ring, all
// bounded: cache it at module level so hovering never re-walks the trig and
// rebuilds the polygon string.
const wedgeClipCache = new Map();
export function wedgeClip(index, count, ring = null) {
  const key = `${count}:${index}:${ring ? ring.outer : ""}`;
  const cached = wedgeClipCache.get(key);
  if (cached) return cached;
  const gap = Math.min(1.3, 10 / Math.max(count, 1));
  const clip = ringClip(
    -90 + index * 360 / count + gap,
    -90 + (index + 1) * 360 / count - gap,
    (ring || RING).outer,
    (ring || RING).inner,
  );
  wedgeClipCache.set(key, clip);
  return clip;
}

// The angles of one action in a category's arc: slots of ARC_SLOT degrees
// (fewer degrees when many would wrap past the full circle), centered on the
// category's own wedge.
function arcAngles(innerIndex, innerCount, index, count) {
  const slot = Math.min(ARC_SLOT, 360 / count);
  const gap = Math.min(1.3, 10 / Math.max(count, 1));
  const mid = -90 + (innerIndex + .5) * 360 / innerCount;
  const start = mid - slot * count / 2 + index * slot;
  return { start: start + gap, end: start + slot - gap, mid: start + slot / 2 };
}

const arcClipCache = new Map();
function arcClip(innerIndex, innerCount, index, count) {
  const key = `${innerCount}:${innerIndex}:${count}:${index}`;
  const cached = arcClipCache.get(key);
  if (cached) return cached;
  const { start, end } = arcAngles(innerIndex, innerCount, index, count);
  const clip = ringClip(start, end, ARC_RING.outer, ARC_RING.inner);
  arcClipCache.set(key, clip);
  return clip;
}

function polarPosition(angle, radius) {
  const radians = angle * Math.PI / 180;
  return {
    left: `${50 + Math.cos(radians) * radius}%`,
    top: `${50 + Math.sin(radians) * radius}%`,
  };
}

function ringClip(start, end, outerRadius, innerRadius) {
  const point = (angle, radius) =>
    `${50 + Math.cos(angle * Math.PI / 180) * radius}% ${
      50 + Math.sin(angle * Math.PI / 180) * radius
    }%`;
  const arc = (from, to, radius) => {
    const segments = Math.max(2, Math.ceil(Math.abs(to - from) / 4) + 1);
    return Array.from(
      { length: segments },
      (_, index) => point(from + (to - from) * index / (segments - 1), radius),
    );
  };
  const outer = arc(start, end, outerRadius);
  const inner = arc(end, start, innerRadius);
  return `polygon(${[...outer, ...inner].join(", ")})`;
}

export function radialContentPosition(index, count, radius = 37) {
  return polarPosition(-90 + (index + .5) * 360 / count, radius);
}

// A categorized wheel's outer arc: the one piece of state that changes when
// the pointer or focus moves between categories lives here, so swapping arcs
// re-renders only this component, never the inner ring. The wheel reaches it
// through `arcRef`, like RadialCenter's hover setter:
// - `open(id, { focus, intent })` shows `id`'s arc (null folds it). `focus`
//   also moves focus to its first action (keyboard entry); `intent` is a
//   pointer move, which waits ARC_SWAP_DELAY before replacing an open arc.
// - `hold()` cancels a waiting swap: the pointer reached the open arc.
function RadialArc({ arcRef, inner, renderItem }) {
  const [openId, setOpenId] = useState(null);
  const [, requestFocus] = useReducer((count) => count + 1, 0);
  const openIdRef = useRef(null);
  const focusFirstRef = useRef(false);
  const swapTimerRef = useRef(null);
  const rootRef = useRef(null);
  useEffect(() => {
    const hold = () => {
      clearTimeout(swapTimerRef.current);
      swapTimerRef.current = null;
    };
    arcRef.current = {
      open(id, { focus = false, intent = false } = {}) {
        hold();
        const apply = () => {
          swapTimerRef.current = null;
          openIdRef.current = id;
          focusFirstRef.current = focus;
          setOpenId(id);
          if (focus) requestFocus();
        };
        if (intent && openIdRef.current !== null && openIdRef.current !== id) {
          swapTimerRef.current = setTimeout(apply, ARC_SWAP_DELAY);
        } else apply();
      },
      hold,
    };
    return () => {
      hold();
      arcRef.current = null;
    };
  }, [arcRef]);
  const index = openId === null
    ? -1
    : inner.findIndex((wedge) => wedge.category === openId);
  const open = index >= 0 ? inner[index] : null;
  // The open category's wedge is marked straight on the DOM: those buttons
  // belong to the wheel, and re-rendering it to flip one attribute is what
  // this component exists to avoid. React never renders these two attributes
  // on a category wedge, so nothing overwrites them.
  useLayoutEffect(() => {
    const wheel = rootRef.current?.parentElement;
    wheel?.querySelectorAll("[data-radial-category]").forEach((button) => {
      const isOpen = !!open && button.dataset.radialCategory === open.category;
      button.setAttribute("aria-expanded", String(isOpen));
      if (isOpen) button.setAttribute("data-open", "");
      else button.removeAttribute("data-open");
    });
    if (focusFirstRef.current) {
      focusFirstRef.current = false;
      rootRef.current?.querySelector("button:not(:disabled)")?.focus();
    }
  });
  return (
    <div
      ref={rootRef}
      className="quick-action-radial-arc"
      data-radial-arc={open ? open.category : undefined}
      role={open ? "group" : undefined}
      aria-label={open ? open.label : undefined}
    >
      {open?.items.map((item, itemIndex) =>
        renderItem(
          item,
          arcClip(index, inner.length, itemIndex, open.items.length),
          polarPosition(
            arcAngles(index, inner.length, itemIndex, open.items.length).mid,
            ARC_RING.content,
          ),
        )
      )}
    </div>
  );
}

// Owns the one bit of "which wedge is active" state on its own, so a hover or
// focus move only re-renders this label, never the 16 wedges around it. The
// wheel hands its setter out through `hoverRef` instead of a prop, since the
// wedges are siblings, not children, of this component.
const RadialCenter = React.memo(function RadialCenter({
  hoverRef,
  menuEntries,
  page,
  pageCount,
  onPrevPage,
  onNextPage,
  previousPageLabel,
  nextPageLabel,
}) {
  const [activeId, setActiveId] = useState(null);
  useEffect(() => {
    hoverRef.current = setActiveId;
    return () => {
      hoverRef.current = null;
    };
  }, [hoverRef]);
  // Only what is actually hovered or focused: a wheel opened with the pointer
  // on its center (not clickable) names nothing.
  const active = activeId === null
    ? null
    : menuEntries.find((item) => item.entry.id === activeId);
  const ActiveIcon = active?.descriptor.Icon;
  // An arc action names its category above itself, small, as in the
  // reference wheel.
  const group = active?.group;
  return (
    <div
      className={`quick-actions-radial-center ${
        pageCount > 1 ? "has-pages" : ""
      }`}
      aria-live="polite"
    >
      {ActiveIcon && <ActiveIcon size={25} aria-hidden="true" />}
      {group && <small className="quick-actions-radial-center-group">{group}</small>}
      <span>{active?.descriptor.label}</span>
      {pageCount > 1 && (
        <div className="quick-action-radial-pages">
          <button
            type="button"
            role="menuitem"
            aria-label={previousPageLabel}
            disabled={page === 0}
            onClick={onPrevPage}
          >
            <ChevronLeft size={15} />
          </button>
          <span>{page + 1}/{pageCount}</span>
          <button
            type="button"
            role="menuitem"
            aria-label={nextPageLabel}
            disabled={page >= pageCount - 1}
            onClick={onNextPage}
          >
            <ChevronRight size={15} />
          </button>
        </div>
      )}
    </div>
  );
});

export function QuickActionsConfigured({
  surface = "row",
  config,
  descriptors = [],
  className = "",
  buttonClassName = "",
  display = "icon-label",
  triggerLabel,
  renderExtra,
  identity,
  onActionStart,
  onOpenChange,
  inlineLimit,
  inlineAvailableWidth,
  onNoneFit,
  preview = false,
  openAt,
  forceRadial = false,
  MenuSheet,
  menuTitle,
  menuHeader,
}) {
  const t = useT();
  const triggerRef = useRef(null);
  const panelRef = useRef(null);
  const actionsRef = useRef(null);
  const [anchor, setAnchor] = useState(null);
  const [radialPage, setRadialPage] = useState(0);
  // The hovered/focused wedge only repaints the center label: this ref holds
  // that leaf's own setter, so telling it which item is active never
  // re-renders the wheel itself (16 wedges rebuilding clip-paths on hover was
  // the actual lag).
  const radialHoverRef = useRef(null);
  // A categorized wheel's arc setter (RadialArc), and a flag that keeps the
  // focus the menu gives its first wedge on opening from fanning that wedge's
  // category out: an arc opens on a real hover, focus move or click.
  const radialArcRef = useRef(null);
  const openingFocusRef = useRef(false);
  // Opened from a right-click rather than the trigger: every action is on
  // offer, whatever the inline or favorite slots already show.
  const [atPointer, setAtPointer] = useState(false);
  const [parentAvailableWidth, setParentAvailableWidth] = useState(null);
  const previousPageRef = useRef(0);
  const id = useId();
  const entries = config?.entries || [];
  const available = useMemo(
    () => new Map(descriptors.map((item) => [item.id, item])),
    [descriptors],
  );
  const offered = entries.filter((entry) => !isQuickActionMark(entry)).map((entry) => ({
    entry,
    descriptor: available.get(entry.id),
  })).filter((item) => item.descriptor && !item.descriptor.hidden);
  // `sheetOnly`: a control beside the bar already carries it.
  const configured = offered.filter((item) => !item.descriptor.sheetOnly);
  const requestedFavorite = configured.find((item) =>
    item.entry.id === config.favoriteId
  );
  const favorite = requestedFavorite ||
    configured.find((item) => !UNSAFE_FAVORITE.has(item.entry.action));
  const mode = config?.mode || "menu";
  const opened = !!anchor;
  const radialFits = forceRadial || typeof window !== "undefined" &&
    window.innerWidth >= 420 && window.innerHeight >= 430;
  const radial = mode === "radial" && (radialFits || preview);
  const sheet = !!MenuSheet && !radial && !atPointer;
  const inPlace = useContext(QuickActionWheelInPlace) && preview && radial;
  const requestedInlineLimit = inlineLimit
    ? Math.max(1, Math.min(6, Number(inlineLimit)))
    : configured.length;
  const [fittedInlineLimit, setFittedInlineLimit] = useState(
    requestedInlineLimit,
  );
  const maxInline = Math.max(
    0,
    Math.min(requestedInlineLimit, fittedInlineLimit),
  );
  const inlineIdentity = entries.map((entry) =>
    `${entry.id}:${available.get(entry.id)?.hidden ? "" : available.get(entry.id)?.label}`
  ).join("|");
  const inlineOverflow = mode === "inline" && configured.length > maxInline;
  // What the bar does not show itself; the sheet lists every action all the same.
  const leftover = mode === "favorite-menu"
    ? configured.filter((item) => item !== favorite)
    : mode === "inline"
    ? configured.slice(maxInline)
    : configured;
  const remaining = (sheet ? offered : atPointer ? configured : leftover)
    .filter((item) => !(sheet && surface === "selection" && !preview &&
      item.descriptor.disabled && PAIRED.has(item.entry.action)));
  const items = new Map(offered.map((item) => [item.entry.id, item]));
  const drawn = drawnQuickActions(entries, (entry) => items.has(entry.id));
  // The bar's run: up to the first action that does not fit, no mark left hanging before More.
  const run = drawnQuickActions(entries, (entry) => configured.includes(items.get(entry.id)));
  const strip = inlineOverflow
    ? run.slice(0, run.findIndex((entry) => entry.id === configured[maxInline].entry.id))
    : run;
  while (inlineOverflow && isQuickActionMark(strip.at(-1))) strip.pop();
  // The menu's groups: the person's own marks split them; with none, deletes sit apart in the sheet.
  const menuGroups = () => {
    const rest = new Set(remaining);
    const groups = [];
    let group = null;
    for (const entry of drawn) {
      if (isQuickActionMark(entry)) group = null;
      else if (rest.has(items.get(entry.id))) {
        if (!group) groups.push(group = []);
        group.push(items.get(entry.id));
      }
    }
    if (!sheet || entries.some(isQuickActionMark)) return groups;
    return [false, true].map((danger) =>
      remaining.filter((item) => DESTRUCTIVE.has(item.entry.action) === danger)
    ).filter((members) => members.length);
  };
  const categories = radial && config?.radialLayout === "categories";
  const radialSize = categories ? CATEGORY_WHEEL_SIZE : WHEEL_SIZE;
  const paged = radial && !categories && config?.radialPagination;
  const pageCount = paged
    ? Math.max(1, Math.ceil(remaining.length / PAGE_SIZE))
    : 1;
  const page = Math.min(radialPage, pageCount - 1);
  const visibleRadial = paged
    ? remaining.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE)
    : remaining;
  const menuEntries = radial ? visibleRadial : remaining;
  // The categorized inner ring: direct wedges hold an item, category wedges
  // the items their arc fans out. Visibility already applied (hidden
  // descriptors never reach `remaining`). The favorite stays in its category:
  // it belongs to the favorite-plus-menu layout, not the wheel. Built only
  // while the wheel shows (a closed row menu renders on every live row).
  let inner = [];
  let centerEntries = menuEntries;
  if (categories && (opened || inPlace)) {
    const byId = new Map(remaining.map((item) => [item.entry.id, item]));
    inner = groupRadialEntries(remaining.map((item) => item.entry)).map((group) =>
      group.type === "action" ? { item: byId.get(group.entry.id) } : {
        category: group.id,
        label: t(`quickActions.category.${group.id}`),
        Icon: CATEGORY_ICONS[group.id],
        items: group.entries.map((entry) => byId.get(entry.id)),
      }
    );
    centerEntries = inner.flatMap((wedge) =>
      wedge.item ? [wedge.item] : [
        {
          entry: { id: `category:${wedge.category}` },
          descriptor: { label: wedge.label, Icon: wedge.Icon },
        },
        ...wedge.items.map((item) => ({ ...item, group: wedge.label })),
      ]
    );
  }
  const triggerText = triggerLabel ||
    (surface === "reader" ? t("email.sender.more") : t("quickActions.title"));
  const shouldShowMenu = mode === "menu" || mode === "radial" ||
    mode === "favorite-menu" || (inlineOverflow && remaining.length > 0);
  const availableInlineWidth = inlineAvailableWidth ?? parentAvailableWidth;
  // A reader's bar fills its row, so its own box is the room. A new width measures again
  // from every action shown: a bubble's bar is only as wide as what it holds.
  const [roomPass, setRoomPass] = useState(0);
  const measuresBar = surface === "reader" && mode === "inline" && !inlineAvailableWidth;
  const drawsBar = configured.length > 0;
  useEffect(() => {
    const bar = actionsRef.current?.parentElement;
    if (!measuresBar || !drawsBar || !bar || typeof ResizeObserver !== "function") return undefined;
    const observer = new ResizeObserver(() => setRoomPass((pass) => pass + 1));
    observer.observe(bar);
    return () => observer.disconnect();
  }, [measuresBar, drawsBar]);
  // Once more when a window's size change is over: unfolding a phone is several changes in a row,
  // and a bar measured in the middle of them kept its More button alone.
  useEffect(() => {
    if (!measuresBar || !drawsBar) return undefined;
    let settled;
    const resized = () => {
      clearTimeout(settled);
      settled = setTimeout(() => setRoomPass((pass) => pass + 1), 300);
    };
    window.addEventListener("resize", resized);
    return () => {
      clearTimeout(settled);
      window.removeEventListener("resize", resized);
    };
  }, [measuresBar, drawsBar]);

  useEffect(() => {
    if (
      surface !== "selection" || inlineAvailableWidth ||
      !actionsRef.current?.parentElement
    ) return undefined;
    const parent = actionsRef.current.parentElement;
    // The bar's count and Clear share the room the bar sits in, as
    // SelectionActionBar measures its full-width wrapper. Not the bar's own
    // width: a bar is as wide as what it holds, so every pass shrank it and
    // the room with it, down to 34px under a Menu trigger's words.
    const room = parent.parentElement || parent;
    const measure = () => {
      const label = parent.querySelector("[data-selection-label]");
      const width = room.getBoundingClientRect().width -
        (label?.getBoundingClientRect().width || 0) - 86;
      setParentAvailableWidth(Math.max(34, width));
    };
    measure();
    const observer = typeof ResizeObserver === "function"
      ? new ResizeObserver(measure)
      : null;
    observer?.observe(room);
    return () => observer?.disconnect();
  }, [inlineAvailableWidth, mode, surface]);

  useLayoutEffect(() => {
    setFittedInlineLimit(requestedInlineLimit);
  }, [
    requestedInlineLimit,
    availableInlineWidth,
    display,
    inlineIdentity,
    mode,
    roomPass,
  ]);
  useLayoutEffect(() => {
    const bar = actionsRef.current;
    if (
      mode !== "inline" || !bar || fittedInlineLimit !== requestedInlineLimit
    ) return;
    // Boxes are measured as painted, computed lengths are not: the text size zooms the page.
    const zoom = bar.offsetWidth ? bar.getBoundingClientRect().width / bar.offsetWidth : 1;
    const gap = (parseFloat(getComputedStyle(bar).columnGap) || 2) * zoom;
    const outer = getComputedStyle(bar.parentElement);
    const padding = ((parseFloat(outer.paddingLeft) || 0) + (parseFloat(outer.paddingRight) || 0)) * zoom;
    const room = measuresBar
      ? bar.parentElement.getBoundingClientRect().width - padding
      : availableInlineWidth;
    if (!room || room < 0) return;
    const widths = [...bar.children].filter((element) =>
      element.matches(".quick-action-button, [data-quick-action-mark]")
    ).map((element) => ({
      action: !element.dataset.quickActionMark,
      width: element.dataset.quickActionMark === "spacer"
        ? SPACER_WIDTH * zoom
        : element.getBoundingClientRect().width,
    }));
    const total = widths.reduce((sum, { width }, index) => sum + width + (index ? gap : 0), 0);
    const overflows = configured.length > requestedInlineLimit || total > room + 0.5;
    let used = overflows ? (TRIGGER_WIDTH[surface] || 32) * zoom + gap : 0;
    let fit = 0;
    for (const [index, { action, width }] of widths.entries()) {
      used += width + (index ? gap : 0);
      if (used > room + 0.5) break;
      if (action) fit++;
    }
    if (!fit && configured.length) onNoneFit?.();
    setFittedInlineLimit(Math.min(requestedInlineLimit, fit));
  }, [
    roomPass,
    measuresBar,
    surface,
    availableInlineWidth,
    configured.length,
    display,
    fittedInlineLimit,
    inlineIdentity,
    mode,
    requestedInlineLimit,
  ]);

  const byPointerRef = useRef(false);
  const stopFingerRef = useRef(null);
  useEffect(() => () => stopFingerRef.current?.(), []);
  const close = useCallback((restoreFocus = true) => {
    setAnchor(null);
    setAtPointer(false);
    radialHoverRef.current?.(null);
    radialArcRef.current?.open(null);
    onOpenChange?.(false);
    // A menu opened at the pointer has no trigger to go back to: focusing the
    // row's hidden one would pin the row's hover bar open.
    if (restoreFocus && !atPointer) requestAnimationFrame(() => triggerRef.current?.focus());
  }, [onOpenChange, atPointer]);
  // Popover's Escape (a document capture listener, so ahead of onMenuKeyDown)
  // and its outside click both land here. Escape from inside an open arc
  // steps back to the arc's category; everything else closes the menu.
  const dismiss = useCallback(() => {
    const arc = document.activeElement?.closest?.("[data-radial-arc]");
    if (arc && panelRef.current?.contains(arc)) {
      panelRef.current.querySelector(
        `[data-radial-category="${arc.dataset.radialArc}"]`,
      )?.focus();
      return;
    }
    close();
  }, [close]);
  useEffect(() => {
    if (opened) {
      // The first wedge has the focus, for the arrow keys, but only a key shows it: the pointer
      // that opened the wheel is somewhere else.
      const panel = panelRef.current;
      panel?.toggleAttribute("data-pointer", atPointer || byPointerRef.current);
      panel?.addEventListener("keydown", () => panel.removeAttribute("data-pointer"), { once: true, capture: true });
      openingFocusRef.current = true;
      panelRef.current?.querySelector("button:not(:disabled)")?.focus();
      openingFocusRef.current = false;
    }
  }, [opened, page]);
  useEffect(() => {
    if (page === previousPageRef.current) return;
    previousPageRef.current = page;
    requestAnimationFrame(() => {
      const root = inPlace ? actionsRef.current : panelRef.current;
      // The pointer is still on the page button in the center: this focus
      // names nothing, like the one on opening.
      openingFocusRef.current = true;
      root?.querySelector(".quick-action-radial-item:not(:disabled)")?.focus();
      openingFocusRef.current = false;
    });
  }, [page, inPlace]);
  // A new identity (another message) closes the menu. Not on mount: a row
  // mounts this inside the right-click that opens it (`openAt` below).
  const identityRef = useRef(identity);
  useEffect(() => {
    if (identityRef.current === identity) return;
    identityRef.current = identity;
    setAnchor(null);
    setAtPointer(false);
    setRadialPage(0);
    radialHoverRef.current?.(null);
    onOpenChange?.(false);
  }, [identity, onOpenChange]);
  // A right-click on the row hands in the pointer. Only a new point opens the
  // menu: a re-render with the same one must not reopen what was just closed.
  // Layout, not passive: the pointerdown that hands in `openAt` already fired
  // this frame, so the anchor must land before paint, not after.
  useLayoutEffect(() => {
    if (!openAt) return;
    onOpenChange?.(true);
    setRadialPage(0);
    setAtPointer(true);
    const size = radial ? radialSize : 0;
    setAnchor({
      top: radial
        ? Math.max(8, Math.min(window.innerHeight - size - 8, openAt.y - size / 2))
        : openAt.y,
      left: radial
        ? Math.max(8, Math.min(window.innerWidth - size - 8, openAt.x - size / 2))
        : Math.max(8, Math.min(window.innerWidth - 232, openAt.x)),
    });
  }, [openAt]);
  const open = (event) => {
    event.stopPropagation();
    byPointerRef.current = event.detail > 0;
    setAtPointer(false);
    onOpenChange?.(true);
    const rect = event.currentTarget.getBoundingClientRect();
    const size = radial ? radialSize : 0;
    setRadialPage(0);
    setAnchor({
      top: radial
        ? Math.max(
          8,
          Math.min(
            window.innerHeight - size - 8,
            rect.top + rect.height / 2 - size / 2,
          ),
        )
        : rect.bottom + 6,
      left: radial
        ? Math.max(
          8,
          Math.min(
            window.innerWidth - size - 8,
            rect.left + rect.width / 2 - size / 2,
          ),
        )
        : Math.max(8, Math.min(window.innerWidth - 232, rect.right - 232)),
    });
  };
  const activate = (item, event) => {
    event.stopPropagation();
    if (item.descriptor.disabled) return;
    const confirmationTrigger = panelRef.current?.contains(event.currentTarget)
      ? triggerRef.current || event.currentTarget
      : event.currentTarget;
    onActionStart?.(event, confirmationTrigger, item.entry);
    // What an action opens (a folder or time picker) hangs from the trigger, not from a row of
    // the sheet that just closed.
    const from = sheet && opened && triggerRef.current
      ? Object.create(event, { currentTarget: { value: triggerRef.current } })
      : event;
    close(item.descriptor.restoreFocus !== false);
    try {
      Promise.resolve(item.descriptor.onActivate?.(from, item.entry)).catch(
        (error) =>
          console.error(`[QuickActions] ${item.entry.action} failed:`, error),
      );
    } catch (error) {
      console.error(`[QuickActions] ${item.entry.action} failed:`, error);
    }
  };
  const onMenuKeyDown = (event) => {
    if (event.key === "Tab") {
      if (inPlace || sheet) return;
      event.preventDefault();
      event.stopPropagation();
      close(true);
      return;
    }
    const focused = document.activeElement;
    // A categorized wheel: arrows walk the inner ring, or the open arc when
    // focus is in it; Right, Enter or Space on a category fans it out and
    // enters it; Left goes back to the category (Escape too, see `dismiss`).
    const arc = categories ? focused?.closest?.("[data-radial-arc]") : null;
    const category = categories && !arc
      ? focused?.dataset?.radialCategory
      : null;
    if (arc && event.key === "ArrowLeft") {
      event.preventDefault();
      event.stopPropagation();
      event.currentTarget.querySelector(
        `[data-radial-category="${arc.dataset.radialArc}"]`,
      )?.focus();
      return;
    }
    if (category && ["ArrowRight", "Enter", " "].includes(event.key)) {
      event.preventDefault();
      event.stopPropagation();
      radialArcRef.current?.open(category, { focus: true });
      return;
    }
    const root = event.currentTarget;
    const buttons = categories
      ? [...(arc || root).querySelectorAll("button:not(:disabled)")].filter(
        (button) => arc || button.parentElement === root,
      )
      : [...root.querySelectorAll("button:not(:disabled)")];
    const index = buttons.indexOf(focused);
    const next = event.key === "ArrowDown" || event.key === "ArrowRight"
      ? (index + 1 + buttons.length) % buttons.length
      : event.key === "ArrowUp" || event.key === "ArrowLeft"
      ? (index - 1 + buttons.length) % buttons.length
      : event.key === "Home"
      ? 0
      : event.key === "End"
      ? buttons.length - 1
      : null;
    if (next !== null && buttons[next]) {
      event.preventDefault();
      event.stopPropagation();
      buttons[next].focus();
    }
  };
  const regularButton = (item, menuEntry = false) => {
    const { descriptor, entry: saved } = item;
    const Icon = descriptor.Icon;
    const color = quickActionColorFor(item.entry, config.palette);
    return (
      <button
        key={saved.id}
        ref={menuEntry && sheet ? undefined : descriptor.buttonRef}
        type="button"
        role={menuEntry ? "menuitem" : undefined}
        className={[
          menuEntry && sheet ? "desk-row" : "quick-action-button",
          !(menuEntry && sheet) && buttonClassName,
          config.palette === "neutral" &&
            (descriptor.isDestructive || DESTRUCTIVE.has(saved.action))
            ? "quick-action-destructive"
            : "",
        ].filter(Boolean).join(" ")}
        data-quick-action={saved.action}
        data-destructive={menuEntry && sheet ? DESTRUCTIVE.has(saved.action) : undefined}
        title={descriptor.titleLabel || descriptor.label}
        aria-label={descriptor.titleLabel || descriptor.label}
        aria-haspopup={descriptor.expanded === undefined ? undefined : "dialog"}
        aria-expanded={descriptor.expanded}
        disabled={!!descriptor.disabled}
        style={color ? { "--quick-action-color": color } : undefined}
        onClick={(event) => activate(item, event)}
      >
        {Icon && (display !== "text-only" || menuEntry) && (
          <Icon size={menuEntry && sheet ? 18 : 15} aria-hidden="true" />
        )}
        {(display !== "icon-only" || menuEntry) && (
          <span>{descriptor.label}</span>
        )}
      </button>
    );
  };
  // `inArc`: one of an open category's actions; reaching it keeps its arc.
  // Any other wedge folds an open arc away: at once on focus, after the
  // hover-intent wait on a pointer move.
  const radialButton = (item, clipPath, position, inArc = false) => {
    const { descriptor, entry: saved } = item;
    const Icon = descriptor.Icon;
    const color = quickActionColorFor(item.entry, config.palette);
    const arc = () => radialArcRef.current;
    const enter = () => {
      radialHoverRef.current?.(saved.id);
      if (inArc) arc()?.hold();
      else arc()?.open(null, { intent: true });
    };
    // The focus the menu hands its first wedge on opening names nothing: the
    // pointer is still on the center.
    const focus = () => {
      if (!openingFocusRef.current) radialHoverRef.current?.(saved.id);
      if (!inArc) arc()?.open(null);
    };
    const leave = () => radialHoverRef.current?.(null);
    return (
      <button
        key={saved.id}
        ref={descriptor.buttonRef}
        type="button"
        role="menuitem"
        className="quick-action-radial-item"
        data-quick-action={saved.action}
        aria-label={descriptor.titleLabel || descriptor.label}
        aria-haspopup={descriptor.expanded === undefined ? undefined : "dialog"}
        aria-expanded={descriptor.expanded}
        disabled={!!descriptor.disabled}
        style={{
          clipPath,
          ...(color ? { "--quick-action-color": color } : {}),
        }}
        onMouseEnter={enter}
        onMouseLeave={leave}
        onFocus={focus}
        onClick={(event) => activate(item, event)}
      >
        <span
          className="quick-action-radial-content"
          style={position}
        >
          {Icon && <Icon size={categories ? 22 : 19} aria-hidden="true" />}
        </span>
      </button>
    );
  };
  const categoryButton = (wedge, index, count) => {
    const Icon = wedge.Icon;
    const fanOut = (intent = false) =>
      radialArcRef.current?.open(wedge.category, { intent });
    return (
      <button
        key={`category:${wedge.category}`}
        type="button"
        role="menuitem"
        aria-haspopup="true"
        className="quick-action-radial-item quick-action-radial-category"
        data-radial-category={wedge.category}
        aria-label={wedge.label}
        style={{ clipPath: wedgeClip(index, count, INNER_RING) }}
        onMouseEnter={() => {
          radialHoverRef.current?.(`category:${wedge.category}`);
          fanOut(true);
        }}
        onMouseLeave={() => radialHoverRef.current?.(null)}
        onFocus={() => {
          if (openingFocusRef.current) return;
          radialHoverRef.current?.(`category:${wedge.category}`);
          fanOut();
        }}
        onClick={(event) => {
          event.stopPropagation();
          fanOut();
        }}
      >
        <span
          className="quick-action-radial-content"
          style={radialContentPosition(index, count, INNER_RING.content)}
        >
          {Icon && <Icon size={22} aria-hidden="true" />}
        </span>
      </button>
    );
  };
  if (!configured.length && !renderExtra) return null;
  const panelStyle = radial
    ? {
      top: anchor?.top || 0,
      left: anchor?.left || 0,
      width: radialSize,
      height: radialSize,
    }
    : {
      top: anchor?.top || 0,
      left: anchor?.left || 0,
      width: 224,
      maxHeight: "min(70vh, 520px)",
      overflowY: "auto",
    };
  const changePage = (next) => {
    radialHoverRef.current?.(null);
    setRadialPage(next);
  };
  const wheel = (
    <>
      {categories
        ? inner.map((wedge, index) =>
          wedge.item
            ? radialButton(
              wedge.item,
              wedgeClip(index, inner.length, INNER_RING),
              radialContentPosition(index, inner.length, INNER_RING.content),
            )
            : categoryButton(wedge, index, inner.length)
        )
        : menuEntries.map((item, index) =>
          radialButton(
            item,
            wedgeClip(index, menuEntries.length),
            radialContentPosition(index, menuEntries.length),
          )
        )}
      {categories && (
        <RadialArc
          arcRef={radialArcRef}
          inner={inner}
          renderItem={(item, clipPath, position) =>
            radialButton(item, clipPath, position, true)}
        />
      )}
      <RadialCenter
        hoverRef={radialHoverRef}
        menuEntries={centerEntries}
        page={page}
        pageCount={pageCount}
        onPrevPage={() => changePage(page - 1)}
        onNextPage={() => changePage(page + 1)}
        previousPageLabel={t("quickActions.previousPage")}
        nextPageLabel={t("quickActions.nextPage")}
      />
    </>
  );
  // Leaving a categorized wheel folds its arc away.
  const foldArc = categories ? () => radialArcRef.current?.open(null) : undefined;
  // How far from the center the pointer is, in % of the wheel, on the panel itself (else null).
  const panelDistance = (event) => {
    if (event.target !== event.currentTarget) return null;
    const rect = event.currentTarget.getBoundingClientRect();
    return Math.hypot(
      event.clientX - (rect.left + rect.width / 2),
      event.clientY - (rect.top + rect.height / 2),
    ) / rect.width * 100;
  };
  // The center closes the wheel, and so does the see-through band between a
  // categorized wheel's inner ring and its edge, as a click outside would.
  // A click in a gap between wedges stays a miss.
  const ring = categories ? INNER_RING : RING;
  const panelClick = (event) => {
    event.stopPropagation();
    const distance = panelDistance(event);
    if (distance !== null && (distance < ring.inner || (categories && distance > ring.outer))) close();
  };
  const wheelProps = {
    onClick: panelClick,
    // The center lights nothing: no category stays open around it.
    onMouseMove: categories ? (event) => {
      const distance = panelDistance(event);
      if (distance !== null && distance < ring.inner) foldArc();
    } : undefined,
    // A touch stays with what it landed on: follow the finger over the wedges. The wedge does not
    // see the press: the lift runs it, and a menu item of the phone's would run it again.
    onPointerDownCapture: (event) => {
      if (event.pointerType !== "touch" || !event.isPrimary) return;
      if (event.target.closest(".quick-action-radial-pages")) return;
      event.stopPropagation();
      stopFingerRef.current?.();
      stopFingerRef.current = followFinger({
        x: event.clientX,
        y: event.clientY,
        tap: event.target,
        onHot: () => haptic.selection(),
        onDismiss: () => close(),
      });
    },
  };
  if (inPlace) {
    return (
      <div
        ref={actionsRef}
        className="quick-actions-radial quick-actions-radial-preview"
        role="menu"
        aria-label={triggerText}
        data-radial-layout={categories ? "categories" : undefined}
        onKeyDown={onMenuKeyDown}
        onMouseLeave={foldArc}
      >
        {wheel}
      </div>
    );
  }
  return (
    <>
      <div
        ref={actionsRef}
        className={`quick-actions ${className}`}
        data-layout={mode}
        data-surface={surface}
        style={availableInlineWidth
          ? { maxWidth: availableInlineWidth }
          : undefined}
      >
        {mode === "inline" &&
          strip.map((entry) => isQuickActionMark(entry)
            ? (
              <span
                key={entry.id}
                className={`quick-actions-${entry.action}`}
                data-quick-action-mark={entry.action}
                {...(entry.action === "divider"
                  ? { role: "separator", "aria-orientation": "vertical" }
                  : { "aria-hidden": true })}
              />
            )
            : regularButton(items.get(entry.id))
          )}
        {mode === "favorite-menu" && favorite && regularButton(favorite)}
        {shouldShowMenu && (
          <button
            ref={(element) => {
              triggerRef.current = element;
              // An action that opens a picker hangs it from here while only the sheet has it.
              if (sheet) leftover.forEach(({ descriptor }) => {
                if (descriptor.buttonRef) descriptor.buttonRef.current = element;
              });
            }}
            type="button"
            className="quick-actions-trigger"
            aria-label={triggerText}
            title={triggerText}
            aria-haspopup="menu"
            aria-expanded={opened}
            aria-controls={opened ? id : undefined}
            onClick={open}
          >
            <MoreHorizontal size={16} aria-hidden="true" />
            {mode === "menu" && <span>{triggerText}</span>}
          </button>
        )}
        {renderExtra}
      </div>
      {sheet && opened && (
        <MenuSheet title={menuTitle || triggerText} onClose={dismiss}>
          {menuHeader}
          {/* A section: the React Aria build turns a div with this role into its own flat menu. */}
          <section
            ref={panelRef}
            id={id}
            role="menu"
            aria-label={triggerText}
            onKeyDown={onMenuKeyDown}
            data-surface={surface}
            data-quick-actions-preview={preview || undefined}
          >
            {menuGroups().map((group) => (
              <div key={group[0].entry.id} role="group" className="desk-group">
                {group.map((item) => regularButton(item, true))}
              </div>
            ))}
          </section>
        </MenuSheet>
      )}
      <Popover
        ref={sheet ? undefined : panelRef}
        id={id}
        open={opened && !sheet}
        onClose={dismiss}
        handlesTab
        sheet={!radial}
        role="menu"
        aria-label={triggerText}
        onKeyDown={onMenuKeyDown}
        onMouseLeave={foldArc}
        {...(radial ? wheelProps : {})}
        data-surface={surface}
        data-radial-layout={categories ? "categories" : undefined}
        data-quick-actions-preview={preview || undefined}
        className={radial ? "quick-actions-radial" : "quick-actions-menu"}
        style={panelStyle}
      >
        {radial
          ? wheel
          : opened && menuGroups().flatMap((group, index) => [
            index > 0 && <div key={`divider:${group[0].entry.id}`} role="separator" className="quick-actions-rule" />,
            ...group.map((item) => regularButton(item, true)),
          ])}
      </Popover>
    </>
  );
}
