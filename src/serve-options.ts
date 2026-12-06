/** Seconds Bun keeps a silent connection open. Bun's default is 10, and a chat or ask waits on the queue and a model call (60 s deadline) before it writes a byte. 255 is Bun's maximum. */
export const IDLE_TIMEOUT_SECONDS = 255;
