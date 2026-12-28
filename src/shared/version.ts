export const BATCH_CAPABILITY = "batch-v1";

declare const __PINBOARD_VERSION__: string | undefined;

export const PINBOARD_VERSION: string =
  typeof __PINBOARD_VERSION__ === "string" && __PINBOARD_VERSION__.length > 0
    ? __PINBOARD_VERSION__
    : "0.1.0";
