// The server's notion of "now". Everything asks the clock — never Date.now() directly — so tests can
// pin time, and admins can move it to demo the 8 PM cutoff and 7 AM lockout (when DEV_TOOLS is on).
export function createClock() {
  let offsetMs = 0;
  return {
    now: () => Date.now() + offsetMs,
    setTo(ms) {
      offsetMs = ms - Date.now();
    },
    reset() {
      offsetMs = 0;
    },
    isShifted: () => offsetMs !== 0,
  };
}
