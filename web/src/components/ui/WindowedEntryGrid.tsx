import { defaultRangeExtractor, useVirtualizer, useWindowVirtualizer } from "@tanstack/react-virtual";
import { useCallback, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";

const WINDOWING_THRESHOLD = 80;

export function WindowedEntryGrid<T extends { id: string }>({ items, className, renderItem, pinnedIds = [], scrollToId, layoutKey }: {
    items: T[];
    className: string;
    renderItem: (item: T) => ReactNode;
    pinnedIds?: Array<string | null>;
    scrollToId?: string | null;
    layoutKey?: string | boolean;
}) {
    if (items.length <= WINDOWING_THRESHOLD) {
        return <div className={className}>{items.map(renderItem)}</div>;
    }
    return <WindowedRows items={items} className={className} renderItem={renderItem} pinnedIds={pinnedIds} scrollToId={scrollToId} layoutKey={layoutKey} />;
}

function WindowedRows<T extends { id: string }>({ items, className, renderItem, pinnedIds, scrollToId, layoutKey }: {
    items: T[];
    className: string;
    renderItem: (item: T) => ReactNode;
    pinnedIds: Array<string | null>;
    scrollToId?: string | null;
    layoutKey?: string | boolean;
}) {
    const rootRef = useRef<HTMLDivElement>(null);
    const probeRef = useRef<HTMLDivElement>(null);
    const [owner, setOwner] = useState<HTMLElement | null>(null);
    const [geometry, setGeometry] = useState({ columns: 3, gap: 12, estimate: 400, margin: 0 });
    const [interactingId, setInteractingId] = useState<string | null>(null);
    const pendingAnchorRef = useRef<{ index: number; align: "start" | "end" } | null>(null);
    const lastAnchorRef = useRef<{ index: number; align: "start" | "end" }>({ index: 0, align: "start" });
    const measuredColumnsRef = useRef<number | null>(null);
    const measuredWidthRef = useRef(0);
    const indexById = useMemo(() => new Map(items.map((item, index) => [item.id, index])), [items]);
    const rowCount = Math.ceil(items.length / geometry.columns);
    const pinnedRows = [...pinnedIds, interactingId].flatMap((id) => {
        const index = id ? indexById.get(id) : undefined;
        return index === undefined ? [] : [Math.floor(index / geometry.columns)];
    });
    const pinKey = pinnedRows.join(",");
    const rangeExtractor = useCallback((range: Parameters<typeof defaultRangeExtractor>[0]) => (
        [...new Set([...defaultRangeExtractor(range), ...pinnedRows])].sort((a, b) => a - b)
    ), [pinKey]);
    const getItemKey = useCallback((row: number) => items[row * geometry.columns].id, [items, geometry.columns]);
    const estimateSize = useCallback(() => geometry.estimate, [geometry.estimate]);

    const options = {
        count: rowCount,
        estimateSize,
        getItemKey,
        gap: geometry.gap,
        scrollMargin: geometry.margin,
        overscan: 1,
        initialRect: { width: 960, height: 900 },
        rangeExtractor,
        useFlushSync: false,
        onChange: (instance: { range: { startIndex: number; endIndex: number } | null }, scrolling: boolean) => {
            // Ignore resize-induced scroll adjustments until the new columns are measured.
            if (!scrolling || !instance.range || !probeRef.current || Math.abs(probeRef.current.getBoundingClientRect().width - measuredWidthRef.current) >= 1) return;
            const atEnd = instance.range.endIndex >= rowCount - 1;
            lastAnchorRef.current = atEnd
                ? { index: items.length - 1, align: "end" }
                : { index: instance.range.startIndex * geometry.columns, align: "start" };
        }
    };
    const elementVirtualizer = useVirtualizer<HTMLElement, HTMLDivElement>({
        ...options, getScrollElement: () => owner, enabled: Boolean(owner)
    });
    const windowVirtualizer = useWindowVirtualizer<HTMLDivElement>({ ...options, enabled: !owner });
    const virtualizer = owner ? elementVirtualizer : windowVirtualizer;

    useLayoutEffect(() => {
        const root = rootRef.current;
        const probe = probeRef.current;
        if (!root || !probe) return;
        const measure = () => {
            let scrollParent = root.parentElement;
            while (scrollParent && (!/(auto|scroll)/.test(getComputedStyle(scrollParent).overflowY) || scrollParent.scrollHeight <= scrollParent.clientHeight + 1)) {
                scrollParent = scrollParent.parentElement;
            }
            const scrollElement = scrollParent === document.body || scrollParent === document.documentElement ? null : scrollParent;
            setOwner(scrollElement);
            const style = getComputedStyle(probe);
            const columns = Math.max(1, style.gridTemplateColumns.split(" ").filter(Boolean).length);
            if (measuredColumnsRef.current !== null && columns !== measuredColumnsRef.current) {
                pendingAnchorRef.current = lastAnchorRef.current;
            }
            measuredColumnsRef.current = columns;
            measuredWidthRef.current = probe.getBoundingClientRect().width;
            const gap = Number.parseFloat(style.rowGap) || 0;
            const width = (probe.getBoundingClientRect().width - gap * (columns - 1)) / columns;
            const margin = root.getBoundingClientRect().top + (scrollElement
                ? scrollElement.scrollTop - scrollElement.getBoundingClientRect().top
                : window.scrollY);
            const next = { columns, gap, estimate: width * 1.25 + 72, margin };
            setGeometry((current) => Object.keys(next).every((key) => Math.abs(current[key as keyof typeof next] - next[key as keyof typeof next]) < 1) ? current : next);
        };
        measure();
        const observer = new ResizeObserver(measure);
        observer.observe(probe);
        if (root.parentElement) observer.observe(root.parentElement);
        window.addEventListener("resize", measure);
        return () => { observer.disconnect(); window.removeEventListener("resize", measure); };
    }, [items, layoutKey]);

    useLayoutEffect(() => {
        // Measurements from a row with a different column count cannot be reused.
        virtualizer.measure();
        const anchor = pendingAnchorRef.current;
        pendingAnchorRef.current = null;
        if (anchor) virtualizer.scrollToIndex(Math.floor(anchor.index / geometry.columns), { align: anchor.align });
    }, [geometry.columns, owner]);

    useLayoutEffect(() => {
        if (!scrollToId) return;
        const index = indexById.get(scrollToId);
        if (index !== undefined) virtualizer.scrollToIndex(Math.floor(index / geometry.columns), { align: "center" });
    }, [scrollToId, geometry.columns, owner]);

    return (
        <div
            ref={rootRef}
            className="relative min-w-0 w-full"
            style={{ height: virtualizer.getTotalSize() }}
            data-testid="windowed-entry-grid"
            data-entry-count={items.length}
            data-scroll-owner={owner ? "element" : "window"}
            onPointerDownCapture={(event) => {
                const card = (event.target as HTMLElement).closest<HTMLElement>("[data-entry-id]");
                if (card) setInteractingId(card.dataset.entryId ?? null);
            }}
            onFocusCapture={(event) => {
                const card = (event.target as HTMLElement).closest<HTMLElement>("[data-entry-id]");
                if (card) setInteractingId(card.dataset.entryId ?? null);
            }}
        >
            <div ref={probeRef} className={`${className} pointer-events-none absolute inset-x-0 top-0 h-0 overflow-hidden opacity-0`} aria-hidden="true"><span /></div>
            {virtualizer.getVirtualItems().map((row) => (
                <div
                    className={className}
                    key={row.key}
                    data-index={row.index}
                    ref={virtualizer.measureElement}
                    style={{ position: "absolute", top: 0, left: 0, width: "100%", transform: `translateY(${row.start - geometry.margin}px)` }}
                >
                    {items.slice(row.index * geometry.columns, (row.index + 1) * geometry.columns).map(renderItem)}
                </div>
            ))}
        </div>
    );
}
