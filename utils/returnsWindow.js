// Single source of truth for the advertised return window.
// The storefront advertises "7-Day Easy Returns", so enforcement must match.
const RETURN_WINDOW_DAYS = 7;
const DAY_MS = 1000 * 60 * 60 * 24;

/** Whole days elapsed since delivery (floor), or null for an invalid date. */
function daysSinceDelivery(deliveredAt, now = Date.now()) {
  const deliveredMs = new Date(deliveredAt).getTime();
  if (!Number.isFinite(deliveredMs)) return null;
  return Math.floor((now - deliveredMs) / DAY_MS);
}

/** True while a delivered order is still inside the return window. */
function isWithinReturnWindow(deliveredAt, now = Date.now()) {
  const days = daysSinceDelivery(deliveredAt, now);
  return days !== null && days <= RETURN_WINDOW_DAYS;
}

module.exports = { RETURN_WINDOW_DAYS, daysSinceDelivery, isWithinReturnWindow };
