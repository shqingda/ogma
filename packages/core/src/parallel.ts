/**
 * Starts `run` for each item, at most `limit` at a time and in order, and
 * gives a promise for each. Rejections stay with their promise.
 */
export function mapParallel<T, R>(
  items: readonly T[],
  limit: number,
  run: (item: T) => Promise<R>,
): Promise<R>[] {
  let free = limit;
  const waiting: Array<() => void> = [];
  return items.map((item) => {
    const work = (async () => {
      if (free > 0) free--;
      else await new Promise<void>((start) => waiting.push(start));
      try {
        return await run(item);
      } finally {
        const next = waiting.shift();
        if (next) next();
        else free++;
      }
    })();
    work.catch(() => {});
    return work;
  });
}
