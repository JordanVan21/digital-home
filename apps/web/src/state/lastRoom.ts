/** Per-device convenience: reopen the room this viewer had open last. */
const KEY = "house.lastRoom.v1";
export function readLastRoom(): string | undefined {
  try {
    return window.localStorage.getItem(KEY) ?? undefined;
  } catch {
    return undefined;
  }
}
export function rememberRoom(roomId: string) {
  try {
    window.localStorage.setItem(KEY, roomId);
  } catch {
    // Storage may be unavailable; the default room opens instead.
  }
}
/** The room to open first: `?room=<roomId>` (a link to one room), else the last one opened here. */
export function initialRoom(search: string): string | undefined {
  return new URLSearchParams(search).get("room") || readLastRoom();
}
