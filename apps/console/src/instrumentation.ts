// Next.js calls register() once per server process, before handling requests. Node-only setup
// lives in instrumentation-node.ts so the Edge runtime bundle never includes it.
export async function register(): Promise<void> {
  if (process.env.NEXT_RUNTIME === 'nodejs') {
    const { registerNodeTelemetry } = await import('./instrumentation-node');
    await registerNodeTelemetry();
  }
}
