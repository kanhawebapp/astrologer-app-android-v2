/** Shared deadline math for the CHAT and CALL countdowns. */

export const createSessionDeadline = (
  remainingSeconds: number,
  now: number = Date.now(),
): number => now + Math.max(0, remainingSeconds) * 1000;

export const getRemainingSeconds = (
  endAt: number,
  now: number = Date.now(),
): number => Math.max(0, Math.ceil((endAt - now) / 1000));
