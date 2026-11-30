import type { Commit } from '../types';

/** A line segment inside one row, drawn in that row's own SVG. */
export interface Seg {
  lane: number;
  color: number;
}

export interface GraphRow {
  /** Lane the commit dot sits in. */
  col: number;
  color: number;
  /** Lanes coming in from the top edge into the dot (children). */
  incoming: Seg[];
  /** Lanes going from the dot to the bottom edge (parents). */
  outgoing: Seg[];
  /** Lanes passing straight through this row. */
  through: Seg[];
}

export interface GraphLayout {
  rows: GraphRow[];
  lanes: number;
  /** sha -> row index */
  index: Map<string, number>;
}

/**
 * Assign every commit a lane. Commits must already be ordered so that
 * children come before parents (git --date-order / dateOrder()).
 *
 * Each lane remembers which commit it is waiting for. A commit takes the
 * first lane waiting for it (others waiting for it merge in), its first
 * parent continues that lane, extra parents get their own lane.
 */
export function layoutGraph(commits: Commit[]): GraphLayout {
  const lanes: (string | null)[] = [];
  const laneColor: number[] = [];
  let nextColor = 0;
  let maxLanes = 1;
  const rows: GraphRow[] = [];
  const index = new Map<string, number>();

  const freeLane = () => {
    const i = lanes.indexOf(null);
    return i === -1 ? lanes.length : i;
  };

  commits.forEach((c, rowIdx) => {
    index.set(c.sha, rowIdx);

    const incomingIdx: number[] = [];
    const through: Seg[] = [];
    for (let i = 0; i < lanes.length; i++) {
      if (lanes[i] === c.sha) incomingIdx.push(i);
      else if (lanes[i] !== null) through.push({ lane: i, color: laneColor[i] });
    }

    let col: number;
    if (incomingIdx.length) {
      col = incomingIdx[0];
    } else {
      col = freeLane(); // a branch tip with no child above it
      laneColor[col] = nextColor++;
    }
    const color = laneColor[col];
    const incoming = incomingIdx.map((i) => ({ lane: i, color: laneColor[i] }));

    for (const i of incomingIdx) lanes[i] = null;
    lanes[col] = null;

    const outgoing: Seg[] = [];
    c.parents.forEach((p, k) => {
      if (k === 0) {
        lanes[col] = p;
        laneColor[col] = color;
        outgoing.push({ lane: col, color });
        return;
      }
      let j = lanes.indexOf(p);
      if (j === -1) {
        j = freeLane();
        lanes[j] = p;
        laneColor[j] = nextColor++;
      }
      outgoing.push({ lane: j, color: laneColor[j] });
    });

    while (lanes.length && lanes[lanes.length - 1] === null) lanes.pop();
    maxLanes = Math.max(maxLanes, lanes.length, col + 1);
    rows.push({ col, color, incoming, outgoing, through });
  });

  return { rows, lanes: maxLanes, index };
}

export const LANE_COLORS = [
  '#8b6cff', // violet
  '#2ec4b6', // teal
  '#ff7a90', // coral
  '#ffb547', // amber
  '#4ea8ff', // sky
  '#e46cf0', // orchid
  '#5ee08a', // mint
  '#ff9354', // tangerine
  '#b6e35a', // lime
  '#6c8bff', // periwinkle
];

export const laneColor = (n: number) => LANE_COLORS[n % LANE_COLORS.length];
