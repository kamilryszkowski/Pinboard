import { useCallback, useEffect, useState } from "react";
import type { ThemePreference } from "../components/Sidebar.js";
import { safeStorageGet, safeStorageSet } from "../utils.js";

function readStoredTheme(): ThemePreference {
  const raw = safeStorageGet("pinboard.theme");
  if (raw === "light" || raw === "dark" || raw === "system") return raw;
  return "system";
}

function getSystemTheme(): "light" | "dark" {
  if (typeof window === "undefined" || !window.matchMedia) return "light";
  return window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
}

export function useTheme() {
  const [themePref, setThemePref] = useState<ThemePreference>(readStoredTheme);
  const [systemTheme, setSystemTheme] = useState<"light" | "dark">(getSystemTheme);
  const resolvedTheme = themePref === "system" ? systemTheme : themePref;

  useEffect(() => {
    document.documentElement.dataset.theme = resolvedTheme;
  }, [resolvedTheme]);

  useEffect(() => {
    if (typeof window === "undefined" || !window.matchMedia) return;
    const mq = window.matchMedia("(prefers-color-scheme: dark)");
    const onChange = (e: MediaQueryListEvent) => setSystemTheme(e.matches ? "dark" : "light");
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, []);

  const cycleTheme = useCallback(() => {
    setThemePref((prev) => {
      // Ergonomic cycle: first click from System immediately flips the visible theme,
      // second click switches to the opposite explicit theme, third click returns to System.
      let next: ThemePreference;
      if (prev === "system") {
        next = systemTheme === "dark" ? "light" : "dark";
      } else if (prev === (systemTheme === "dark" ? "light" : "dark")) {
        next = systemTheme;
      } else {
        next = "system";
      }
      safeStorageSet("pinboard.theme", next);
      return next;
    });
  }, [systemTheme]);

  return { themePref, resolvedTheme, cycleTheme };
}
