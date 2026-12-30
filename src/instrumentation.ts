const globalForInstrumentation = globalThis as unknown as {
  __legalAssistInstrumentationInitialized?: boolean;
};

/**
 * Next.js Node.js runtime startup hook:
 * - Recovers interrupted PROCESSING/QUEUED jobs with expired leases safely
 * - Registers graceful shutdown handlers for active workers and telemetry
 */
export async function register() {
  if (process.env.NEXT_RUNTIME !== "nodejs") {
    return;
  }
  if (globalForInstrumentation.__legalAssistInstrumentationInitialized) {
    return;
  }
  globalForInstrumentation.__legalAssistInstrumentationInitialized = true;

  const { registerNodeInstrumentation } = await import(
    "@/lib/jobs/startup-recovery"
  );
  await registerNodeInstrumentation();
}
