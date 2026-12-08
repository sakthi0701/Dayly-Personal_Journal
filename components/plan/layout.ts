/**
 * Side-by-side layout for the day calendar, the way Google Calendar does it: items that overlap
 * in time (directly or through a chain) form a cluster; each item takes the first column in its
 * cluster that is free at its start; every item in the cluster is 1/columns wide.
 * Pure function: positions only, no drawing.
 */

export interface LayoutInput {
  key: string;
  startMs: number;
  endMs: number;
}

export interface LayoutSlot {
  /** 0–1 share of the lane width from the left. */
  left: number;
  width: number;
}

/**
 * `minMs` is the shortest height an item is laid out with, so a 5-minute block that is drawn
 * 20 px tall still pushes its neighbours aside instead of hiding under them.
 */
export function layoutColumns(items: LayoutInput[], minMs: number): Map<string, LayoutSlot> {
  const sorted = items
    .map((i) => ({ ...i, endMs: Math.max(i.endMs, i.startMs + minMs) }))
    .sort((a, b) => a.startMs - b.startMs || (b.endMs - b.startMs) - (a.endMs - a.startMs));

  const slots = new Map<string, LayoutSlot>();
  let cluster: { key: string; col: number }[] = [];
  let columnEnds: number[] = [];
  let clusterEnd = -Infinity;

  const close = () => {
    const n = Math.max(1, columnEnds.length);
    for (const c of cluster) slots.set(c.key, { left: c.col / n, width: 1 / n });
    cluster = [];
    columnEnds = [];
  };

  for (const item of sorted) {
    if (item.startMs >= clusterEnd) close();
    let col = columnEnds.findIndex((end) => end <= item.startMs);
    if (col === -1) { col = columnEnds.length; columnEnds.push(item.endMs); } else columnEnds[col] = item.endMs;
    cluster.push({ key: item.key, col });
    clusterEnd = Math.max(clusterEnd, item.endMs);
  }
  close();
  return slots;
}
