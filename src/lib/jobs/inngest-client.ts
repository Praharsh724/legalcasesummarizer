export interface InngestDispatchResult {
  dispatched: boolean;
  reason?: string;
}

export function isInngestConfigured(): boolean {
  return Boolean(
    process.env.INNGEST_EVENT_KEY && process.env.INNGEST_SIGNING_KEY
  );
}

/**
 * Clean integration boundary for Inngest background processing.
 * Dispatches events when INNGEST_EVENT_KEY is configured; otherwise reports
 * pending credentials without claiming background execution succeeded.
 */
export async function dispatchBackgroundEvent(params: {
  name: string;
  data: Record<string, unknown>;
}): Promise<InngestDispatchResult> {
  const eventKey = process.env.INNGEST_EVENT_KEY;
  if (!eventKey) {
    return {
      dispatched: false,
      reason: "INNGEST_EVENT_KEY is not configured.",
    };
  }

  const res = await fetch(`https://inn.gs/e/${eventKey}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      name: params.name,
      data: params.data,
      ts: Date.now(),
    }),
  });

  if (!res.ok) {
    throw new Error(`Failed to dispatch Inngest event (${res.status}).`);
  }

  return { dispatched: true };
}
