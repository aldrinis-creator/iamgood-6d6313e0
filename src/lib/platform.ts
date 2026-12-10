import { Capacitor } from "@capacitor/core";

/**
 * Returns true when running inside a native Capacitor mobile app shell (iOS or Android).
 * Used to apply mobile Store compliance guards (hiding external web checkout
 * redirects and web-only OAuth flows inside embedded WebViews).
 */
export const isNativeMobileApp = (): boolean => {
  try {
    return Capacitor.isNativePlatform();
  } catch {
    return false;
  }
};

/**
 * Returns true when running inside the native Capacitor iOS app shell.
 */
export const isNativeIosApp = (): boolean => {
  try {
    return Capacitor.isNativePlatform() && Capacitor.getPlatform() === "ios";
  } catch {
    return false;
  }
};
