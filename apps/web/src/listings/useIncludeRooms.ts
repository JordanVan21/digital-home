import { useCallback, useState } from "react";

export const INCLUDE_ROOMS_KEY = "listings.includeRooms";

/** "Include rooms" choice, remembered per browser (off by default; AGE-27). */
export function useIncludeRooms(): [boolean, (on: boolean) => void] {
  const [on, setOn] = useState(() => {
    try {
      return window.localStorage.getItem(INCLUDE_ROOMS_KEY) === "1";
    } catch {
      return false;
    }
  });
  const set = useCallback((next: boolean) => {
    setOn(next);
    try {
      window.localStorage.setItem(INCLUDE_ROOMS_KEY, next ? "1" : "0");
    } catch {
      // Private mode or blocked storage: the choice just isn't remembered.
    }
  }, []);
  return [on, set];
}
