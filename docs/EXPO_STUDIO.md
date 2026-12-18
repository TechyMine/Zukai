# Document chat and voice in Expo

The client lives in `zukai/` and uses the existing Fastify server in `worker/`. There is no separate Android application to run.

## Release sequence

1. Confirm the database has the chunk search and job sync triggers from migrations 021 and 022. Apply `supabase/migrations/20261219000023_expo_studio.sql` once. It is safe to rerun. It links old conversations and provides the authenticated audio launch function. Running a SQL file directly does not update Supabase CLI migration history. Reconcile any missing history before a bulk migration push.
2. Install worker dependencies with `npm ci` in `worker/` and deploy the updated worker with its existing Supabase service credentials and Gemini API keys. Keep provider keys server-side. The public endpoint needs HTTPS, WebSocket upgrade support, and unbuffered event streams. Use one worker instance or sticky routing for active stream cancellation.
3. Set `EXPO_PUBLIC_WORKER_URL` to the worker origin in `zukai/.env`. Install dependencies in `zukai/` with `npm ci`, rebuild the Expo development client with `npx expo run:android`, and allow microphone access. Use a physical device for echo and interruption testing.

## Provider settings

The default voice recognizer uses Gemini Live. Override with `GEMINI_LIVE_MODEL`. Setting comma-separated `SARVAM_API_KEYS` selects Sarvam unless `VOICE_STT_PROVIDER=gemini`. Optional overrides include `SARVAM_STT_MODEL`, `GEMINI_CHAT_MODEL` and `GEMINI_TTS_MODEL`. Document and query vectors use gemini-embedding-001 at 768 dimensions. Reindex older vectors created with another model for comparable semantic results.

## Verify on device

- Open an indexed document, choose Ask this document, send a starter and open a numbered citation. Edit an earlier question and switch branches. Pin an answer and check the draft survives leaving chat.
- Launch a quick summary and watch the generation card. Play the finished track, open voice from the player and ask about that moment.
- Speak while audio is playing. Expect playback to stop, a new transcript to appear, and the prior turn to show as interrupted in chat. Check mute, push-to-talk, captions, language switching, save as note and background microphone shutdown.
- Open the player without navigation history. Back should open the library.

Run `npm test` and `npm run typecheck` in the worker. Run `npx tsc --noEmit` and `npm run lint` in the Expo app.

## Deep Windows paths

If Ninja reports a filename longer than 260 characters, run the following from `zukai/android` for the x86_64 emulator. The init script sets CMake object path limits without modifying installed packages. Use `arm64-v8a` for compatible phones.

```powershell
.\gradlew.bat -I ../scripts/windows-cmake.gradle :app:assembleDebug -PreactNativeArchitectures=x86_64 --max-workers=3
```
