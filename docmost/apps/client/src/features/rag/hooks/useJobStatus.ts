import { useEffect, useRef, useState } from "react";
import { getJobStatus, type JobStatusResponse } from "../api/rag-api";

const POLL_INTERVAL_MS = 3000;

export function useJobStatus(jobId: string | null) {
  const [status, setStatus] = useState<JobStatusResponse | null>(null);
  const intervalRef = useRef<ReturnType<typeof setInterval> | null>(null);

  useEffect(() => {
    if (!jobId) {
      setStatus(null);
      return;
    }

    const poll = async () => {
      try {
        const data = await getJobStatus(jobId);
        setStatus(data);
        if (data.status === "done" || data.status === "failed") {
          if (intervalRef.current) {
            clearInterval(intervalRef.current);
            intervalRef.current = null;
          }
        }
      } catch {
        // Ignore transient errors — keep polling
      }
    };

    poll();
    intervalRef.current = setInterval(poll, POLL_INTERVAL_MS);

    return () => {
      if (intervalRef.current) {
        clearInterval(intervalRef.current);
        intervalRef.current = null;
      }
    };
  }, [jobId]);

  return status;
}

/** Poll multiple job IDs concurrently. Returns a map of jobId → status. */
export function useJobStatuses(jobIds: string[]) {
  const [statuses, setStatuses] = useState<Record<string, JobStatusResponse>>({});
  const intervalRef = useRef<ReturnType<typeof setInterval> | null>(null);
  // Track which jobs have reached a terminal state so we stop polling them
  const doneRef = useRef<Set<string>>(new Set());
  // Count consecutive errors per job — give up after MAX_ERRORS
  const errorCountRef = useRef<Record<string, number>>({});
  const MAX_ERRORS = 10;

  useEffect(() => {
    if (jobIds.length === 0) {
      setStatuses({});
      doneRef.current = new Set();
      errorCountRef.current = {};
      return;
    }

    // Reset done/error tracking when the job list changes
    doneRef.current = new Set();
    errorCountRef.current = {};

    const poll = async () => {
      const pending = jobIds.filter((id) => !doneRef.current.has(id));
      if (pending.length === 0) {
        if (intervalRef.current) {
          clearInterval(intervalRef.current);
          intervalRef.current = null;
        }
        return;
      }

      const results = await Promise.allSettled(pending.map((id) => getJobStatus(id)));

      setStatuses((prev) => {
        const next = { ...prev };
        results.forEach((result, i) => {
          const id = pending[i];
          if (result.status === "fulfilled") {
            errorCountRef.current[id] = 0; // reset on success
            next[id] = result.value;
            if (result.value.status === "done" || result.value.status === "failed") {
              doneRef.current.add(id);
            }
          } else {
            // Count consecutive errors; after MAX_ERRORS treat as permanently unreachable
            errorCountRef.current[id] = (errorCountRef.current[id] ?? 0) + 1;
            if (errorCountRef.current[id] >= MAX_ERRORS) {
              doneRef.current.add(id);
              next[id] = {
                job_id: id,
                document_id: "",
                status: "failed",
                error: "Status check timed out — job may have already completed",
              };
            }
          }
        });
        return next;
      });
    };

    poll();
    intervalRef.current = setInterval(poll, POLL_INTERVAL_MS);

    return () => {
      if (intervalRef.current) {
        clearInterval(intervalRef.current);
        intervalRef.current = null;
      }
    };
  }, [jobIds]);

  return statuses;
}
