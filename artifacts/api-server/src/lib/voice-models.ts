/** Provider documentation verified during the voice refresh. Override for staged rollouts. */
export const OPENAI_LIVE_MODEL = process.env.OPENAI_LIVE_MODEL?.trim() || "gpt-live-1.2";
export const OPENAI_BACKEND_MODEL = process.env.OPENAI_LIVE_BACKEND_MODEL?.trim() || "gpt-6-luna";
export const OPENAI_REALTIME_MODEL = process.env.OPENAI_REALTIME_MODEL?.trim() || "gpt-realtime-2.1";
export const GEMINI_LIVE_MODEL = process.env.GEMINI_LIVE_MODEL?.trim() || "gemini-live-1";
