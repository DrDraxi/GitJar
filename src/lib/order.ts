import type { Commit } from '../types';

/**
 * Order commits like `git log --date-order`: newest first, but never a parent
 * before any of its children. API results arrive per-branch and unordered, so
 * this makes them safe to lay out as a graph.
 */
export function dateOrder(commits: Commit[]): Commit[] {
  const bySha = new Map<string, Commit>();
  for (const c of commits) if (!bySha.has(c.sha)) bySha.set(c.sha, c);

  const pendingChildren = new Map<string, number>();
  for (const c of bySha.values()) {
    for (const p of c.parents) {
      if (bySha.has(p)) pendingChildren.set(p, (pendingChildren.get(p) || 0) + 1);
    }
  }

  // Max-heap on date for commits whose children are all placed.
  const heap: Commit[] = [];
  const push = (c: Commit) => {
    heap.push(c);
    let i = heap.length - 1;
    while (i > 0) {
      const parent = (i - 1) >> 1;
      if (heap[parent].date >= heap[i].date) break;
      [heap[parent], heap[i]] = [heap[i], heap[parent]];
      i = parent;
    }
  };
  const pop = (): Commit => {
    const top = heap[0];
    const last = heap.pop()!;
    if (heap.length) {
      heap[0] = last;
      let i = 0;
      for (;;) {
        const l = i * 2 + 1;
        const r = l + 1;
        let m = i;
        if (l < heap.length && heap[l].date > heap[m].date) m = l;
        if (r < heap.length && heap[r].date > heap[m].date) m = r;
        if (m === i) break;
        [heap[m], heap[i]] = [heap[i], heap[m]];
        i = m;
      }
    }
    return top;
  };

  for (const c of bySha.values()) if (!pendingChildren.get(c.sha)) push(c);

  const out: Commit[] = [];
  while (heap.length) {
    const c = pop();
    out.push(c);
    for (const p of c.parents) {
      const left = pendingChildren.get(p);
      if (left === undefined) continue;
      if (left <= 1) {
        pendingChildren.delete(p);
        push(bySha.get(p)!);
      } else pendingChildren.set(p, left - 1);
    }
  }
  return out;
}

/** Run async tasks with a concurrency cap. */
export async function pool<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i]);
    }
  });
  await Promise.all(workers);
  return results;
}
