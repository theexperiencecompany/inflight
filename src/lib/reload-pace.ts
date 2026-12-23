/**
 * Runs `load` when asked, but one at a time, at most every `everyMs`, and never while paused. Asks that arrive in
 * between become one load afterwards, so the last one always gets through.
 *
 * The board is about 2 MB and everything on it is rebuilt from each copy. Loading one for every change, as often as
 * every second, left a board that stays open all day holding over a gigabyte.
 */
export function paced(load: () => Promise<void>, everyMs: number, isPaused: () => boolean): () => void {
  let lastStart = Number.NEGATIVE_INFINITY;
  let isLoading = false;
  let isWanted = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const next = () => {
    if (!isWanted || isLoading || timer !== undefined || isPaused()) return;
    const wait = lastStart + everyMs - Date.now();
    if (wait > 0) {
      timer = setTimeout(() => {
        timer = undefined;
        next();
      }, wait);
      return;
    }
    isWanted = false;
    isLoading = true;
    lastStart = Date.now();
    void load().finally(() => {
      isLoading = false;
      next();
    });
  };

  return () => {
    isWanted = true;
    next();
  };
}
