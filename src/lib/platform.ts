import { Capacitor } from "@capacitor/core";

/**
 * Compile-time constant that is true when building a Store-compliant mobile bundle
 * (set via VITE_STORE_BUILD=true in Codemagic). Vite statically removes dead
 * branches gated on this constant so external payment URLs and checkout code do
 * not exist in the compiled bundle.
 */
export const IS_STORE_BUILD: boolean = import.meta.env.VITE_STORE_BUILD === "true";

/**
 * Returns true when running inside a native Capacitor mobile app shell (iOS or Android).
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
