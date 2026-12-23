# Voice and interface refresh

Provider documentation was checked on **23 December 2026**.

| Use | Verified default | Connection |
| --- | --- | --- |
| Natural conversation (recommended) | `gpt-live-1.2` | Direct browser WebRTC, full duplex |
| Live business reasoning | `gpt-6-luna` | Responses delegation, low reasoning effort |
| Precise conversation | `gpt-realtime-2.1` | GA Realtime WebRTC, low reasoning effort |
| Expressive Google conversation | `gemini-live-1` | Server WebSocket relay, minimal thinking |
| Square | API `2026-11-18` | Shared HTTP client, retries and circuit breaker |

Live keeps the voice responsive while business work runs separately. Realtime is available for native reasoning and precise command handling. Compare real tasks, microphones, geography and venue noise before choosing: neither is universally best.

## Verified sources

- [GPT-Live-1.2](https://developers.openai.com/api/docs/models/gpt-live-1.2)
- [Live delegation and backend recommendations](https://developers.openai.com/api/docs/guides/live-delegation)
- [GPT-Realtime-2.1](https://developers.openai.com/api/docs/models/gpt-realtime-2.1)
- [Realtime GA migration](https://developers.openai.com/api/docs/guides/realtime)
- [Unified WebRTC interface](https://developers.openai.com/api/docs/guides/realtime-webrtc)
- [Realtime reasoning guidance](https://developers.openai.com/api/docs/guides/realtime-models-prompting)
- [Gemini Live 1 migration](https://aistudio.google.com/docs/models/gemini-live-1)
- [Gemini capabilities](https://aistudio.google.com/docs/live-api/capabilities)
- [Square release index](https://developer.squareup.com/docs/changelog/connect)
- [Square 2026-11-18](https://developer.squareup.com/docs/changelog/connect-logs/2026-11-18)

The Square index marks November 18 as latest. A search result mentioning December 16 could not be verified against an official changelog, so that date is not used.

## Latency and correctness

- Direct WebRTC avoids an extra media relay hop in the recommended browser path.
- Relay capture uses AudioWorklet on the audio thread with **20 ms frames**, replacing 2048-sample ScriptProcessor buffers (**128 ms at 16 kHz**). Older webviews use a 512-sample fallback. Actual device sample rate is forwarded for resampling.
- Gemini uses 320 ms of silence in standard mode, 500 ms in tap mode and 1100 ms in loud mode. These are turn detection settings. Check natural pauses and speech onset with the target microphone.
- Realtime GA events are normalized separately from Live events. Completed tool batches continue once; duplicate tool dispatch is ignored.
- A Gemini interruption flushes queued audio with a 5 ms fade. A tap discards the rest of the current generation. WebRTC taps mute playback locally while the remote stream settles. The microphone stays open for corrections.
- Gemini starts before a cold Square read completes. The server blocks order entry until it installs the current menu with a context update.
- Gemini readiness checks the actual Live model, with bounded timeouts and cached results, rather than text-generation access.
- Auditions use the selected conversation model. A failed audition displays an error instead of substituting a browser voice.
- Server authorization, tenant checks, plan gating, usage caps, confirmation tokens and command execution remain authoritative.

20 ms is a buffer size, **not an end-to-end latency promise**. First audio and command completion still depend on provider capacity, network, browser and connected systems.

## Saved assistants and rollout

No database migration is required. Existing OpenAI IDs remain stable. Both historical Google IDs resolve within Google to Gemini Live 1; they no longer silently route to OpenAI. The historical ID names remain for stored-profile compatibility. Unsupported legacy proactive-audio / affective-dialog fields are not forwarded. Google language preferences condition speech through `speechConfig.languageCode`.

Defaults and rollout overrides live in `artifacts/api-server/src/lib/voice-models.ts`:

```
OPENAI_LIVE_MODEL=gpt-live-1.2
OPENAI_LIVE_BACKEND_MODEL=gpt-6-luna
OPENAI_REALTIME_MODEL=gpt-realtime-2.1
GEMINI_LIVE_MODEL=gemini-live-1
SQUARE_API_VERSION=2026-11-18
```

Deployment overrides take precedence: update or unset stale model pins when rolling out. Keep provider, Square, database and Clerk credentials in the deployment secret store. The autonomous control plane defaults to `gpt-6-luna`, with `gpt-6-sol` for engineering; existing authority switches are preserved.

## Interface and workflows

Horizon uses a full-screen sky and water scene, a glass voice control and locally bundled fonts. The same Canvas renderer powers the landing page, assistant preview and live surface. Bass, midrange and treble shape different strands of the wave. It reads the existing microphone while listening and assistant audio while speaking. Reduced motion produces a still frame. Offscreen and hidden canvases stop drawing.

- Choose Dawn, Lagoon or Sunset on the landing page. Ambient audio is opt-in and stops when a voice demo begins. The examples below the scene require no microphone.
- Switch assistants in the workspace or start a guided setup. The assistant opens on the same device in the current tab.
- Custom setup separates identity, voice and review. The voice engine must be ready before saving. A profile update can explicitly clear the assigned location to restore workspace defaults.
- Connections and Account reveal settings in place. The pricing estimator uses the current plan data and enforces the 1.5× cap in its comparison.
- The live surface keeps ticket, talk/end and settings controls near the bottom. Drawers contain keyboard focus and restore it on close.

## Verification

Use `pnpm@9.15.9` with the supported Node version:

```
pnpm install --frozen-lockfile
pnpm build:railway
pnpm --dir artifacts/api-server test
pnpm --dir lib/voicelab-core test
pnpm --dir lib/voicelab-client test
pnpm --dir artifacts/api-server smoke:gemini-relay
CHROME_PATH=/path/to/chrome pnpm --dir artifacts/voice-agent-pwa smoke:browser-voice-relays
```

The relay tests use simulated providers and synthetic input. The browser test uses real Web Audio, measures silence after a tap and a provider interruption, and checks that a new reply plays. For a live check, use a dedicated test workspace without real payment or customer connections. Start a long spoken answer, interrupt it with a one-word correction, then verify the correction is heard and no old audio returns. Measure from the end of speech to first audible playback and from interruption onset to silence. Repeat and listen to the phrasing before judging latency or expression. A ready web server only checks configuration and database access.

In credentialed staging, run the existing `check:live-voice-providers` and `check:live-voice-turns` scripts, then test all three voice modes with real microphones: startup, interruption, corrections, confirm/cancel, reconnect, Square ticket settlement and loud environments. Compare first-audio and completed-command timings. Use model/API overrides for compatible versions; restore the previous commit when rolling back to a different protocol generation.

The development workspace has no real provider, database or Square credentials. Unit tests, offline relay checks and browser fixtures cannot establish production voice quality, regional latency or payment interoperability.

Recorded workspace checks: 122 unit/protocol tests; offline adapter and Gemini relay smoke checks; complete Railway build; production CJS startup and both frontend subpaths. Build tooling used pinned pnpm 9.15.9 on the selected environment’s Node 24.22.3; the repository continues to declare Node 22. Browser checks use isolated authenticated fixtures, not real accounts.
