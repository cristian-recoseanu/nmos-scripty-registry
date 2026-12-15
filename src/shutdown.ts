/**
 * Ordered, time-limited shutdown.
 */
import logger from "./logger.js";

export type ShutdownStep = { name: string; run: () => void | Promise<void> };

/**
 * Runs `steps` in order. A step that throws is logged and the rest still run, so one failure does
 * not leave connections or timers behind. If the whole sequence takes longer than `timeoutMs` it
 * stops waiting. Returns true only if every step finished, without error, in time.
 */
export async function runShutdown(
  steps: ShutdownStep[],
  timeoutMs: number,
): Promise<boolean> {
  let clean = true;
  const work = (async () => {
    for (const step of steps) {
      try {
        await step.run();
        logger.info("Shutdown step done", { step: step.name });
      } catch (err) {
        clean = false;
        logger.error("Shutdown step failed", {
          step: step.name,
          error: String(err),
        });
      }
    }
    return true;
  })();

  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => {
      logger.error("Shutdown timed out; exiting anyway", { timeoutMs });
      resolve(false);
    }, timeoutMs);
  });
  const finished = await Promise.race([work, timeout]);
  if (timer) clearTimeout(timer);
  return finished && clean;
}
