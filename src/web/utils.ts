const IS_MAC =
  typeof navigator !== "undefined" &&
  /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent);

export const MOD_KEY = IS_MAC ? "⌘" : "Ctrl";

export function safeStorageGet(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

export function safeStorageSet(key: string, value: string): void {
  try {
    localStorage.setItem(key, value);
  } catch {
    // Ignore storage quota or private-mode restrictions
  }
}

export const SUPPORTED_IMAGE_ACCEPT =
  ".png,.jpg,.jpeg,.gif,.webp,.avif,.svg,image/png,image/jpeg,image/gif,image/webp,image/avif,image/svg+xml";

const SUPPORTED_IMAGE_MIME_RE = /^image\/(png|jpeg|jpg|gif|webp|avif|svg\+xml)$/i;
const SUPPORTED_IMAGE_EXT_RE = /\.(png|jpe?g|gif|webp|avif|svg)$/i;

export function isSupportedImageFile(file: File): boolean {
  if (file.type?.startsWith("image/")) {
    return SUPPORTED_IMAGE_MIME_RE.test(file.type);
  }
  return SUPPORTED_IMAGE_EXT_RE.test(file.name);
}

export function readFileAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ""));
    reader.onerror = () => reject(new Error(`Failed to read ${file.name}`));
    reader.readAsDataURL(file);
  });
}
