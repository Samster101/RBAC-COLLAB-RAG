import { useEffect, useRef, useState } from "react";
import { fsGetTreeStatus, type FsTreeStatus } from "../api/file-system-api";

const POLL_INTERVAL_MS = 5_000;

export function useTreeStatus(treeId: string | null) {
  const [data, setData] = useState<FsTreeStatus | null>(null);
  const intervalRef = useRef<ReturnType<typeof setInterval> | null>(null);

  useEffect(() => {
    if (!treeId) {
      setData(null);
      return;
    }

    const poll = async () => {
      try {
        const result = await fsGetTreeStatus(treeId);
        setData(result);
      } catch {
        // Swallow transient errors; keep polling
      }
    };

    poll();
    intervalRef.current = setInterval(poll, POLL_INTERVAL_MS);

    return () => {
      if (intervalRef.current) clearInterval(intervalRef.current);
    };
  }, [treeId]);

  return data;
}
