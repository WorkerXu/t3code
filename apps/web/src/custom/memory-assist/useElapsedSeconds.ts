import { useEffect, useState } from "react";

/**
 * Returns elapsed whole seconds since `startedAt` while active, updating once
 * per second only while `startedAt` is non-null.
 */
export function useElapsedSeconds(startedAt: number | null): number {
  const [nowMs, setNowMs] = useState(() => Date.now());

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- drives the live elapsed timer while a recall/reflect request is in flight
  useEffect(() => {
    if (startedAt === null) return;
    const timer = window.setInterval(() => {
      setNowMs(Date.now());
    }, 1000);
    return () => {
      window.clearInterval(timer);
    };
  }, [startedAt]);

  if (startedAt === null) return 0;
  return Math.max(0, Math.floor((nowMs - startedAt) / 1000));
}
