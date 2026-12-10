import { Capacitor } from "@capacitor/core";

/**
 * Returns true when running inside the native Capacitor iOS app shell.
 * Used to apply iOS App Store compliance guards (hiding external web checkout
 * redirects and web-only OAuth flows inside WKWebView).
 */
export const isNativeIosApp = (): boolean => {
  try {
    return Capacitor.isNativePlatform() && Capacitor.getPlatform() === "ios";
  } catch {
    return false;
  }
};
