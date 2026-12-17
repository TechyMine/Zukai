# Zukai Studio · Milestone 1

This JVM project is independent of the deployed TypeScript worker. It provides the shared Kotlin contracts and a queue consumer. It does not start Android or an HTTP server.

## Local verification

Use JDK 17 and FFmpeg with libmp3lame on PATH. From studio on Windows run

    .\gradlew.bat clean test :backend:installDist
    cd tests\pg
    npm ci
    node check.mjs

The PostgreSQL smoke test runs entirely in PGlite with synthetic auth roles and a small base schema, the relevant portions of migrations 021 and 022, and two successive applications of 002.

## Database

Apply the repository migrations through 20261218000022_studio.sql first. Then run migrations/002_rag_chat_voice_queue.sql in a staging database. The existing owner_id, ordinal, page_start, heading_path and text fields remain the write contract for document_chunks. The new client fields are generated. The migration restricts document chunk reads to owners, including the old retrieval function. Check shared organization workflows before rollout.

Use a dedicated server-side database login with service-role access and a direct or session-pooled PostgreSQL connection. Transaction pooling cannot preserve the advisory lock. Realtime subscribes to generation_jobs and chat_messages. The private checkpoint table stores MP3s until publication. Failed and cancelled jobs retain checkpoints until their job is deleted.

After authentication the backend can call public.enqueue_studio_audio(request_uuid, document_uuid, owner_uuid, mode, language, provider, voice_json). Reuse the request UUID on retries. The database snapshots indexed passages into ordered work items. Only engine='kotlin' is claimed here. Existing audio_jobs continue through their original worker. Successful Kotlin jobs publish secure_url and duration_seconds on audio_jobs and link it through generation_jobs.audio_job_id. The Expo library uses a different playback contract.

## Worker configuration

Provide these through the server process environment or a secret manager. The worker does not load a dotenv file.

- JDBC_URL with TLS and database credentials, GEMINI_API_KEYS, optional SARVAM_API_KEYS, CLOUDINARY_CLOUD_NAME, CLOUDINARY_API_KEY and CLOUDINARY_API_SECRET.
- REDIS_URL for shared quota state. Omit only for single-process development. Enable Redis persistence for restart durability. Use separate quota projects per pool entry. Keys sharing a project do not create independent provider quotas.
- SAFETY_THRESHOLD defaults to 0.8. Each MODEL_BUDGETS JSON entry is keyed by uppercase provider and exact model ID. Supply actual account limits and a conservative blended cost estimate for each configured model. The following illustrates the shape with example values only.

    {"GEMINI/gemini-3.8-flash":{"rpmLimit":10,"tpmLimit":100000,"rpdLimit":100,"maxSpendPer10MinUsd":10,"usdPerMillionTokens":6}}

- Add entries for all selected models. GEMINI_FAST_MODEL defaults to gemini-3.8-flash, GEMINI_LONG_MODEL to gemini-3.1-pro-preview, GEMINI_TTS_MODEL to gemini-3.8-flash-tts and SARVAM_TTS_MODEL to bulbul:v3. Confirm the identifiers available to your account. Use voice_profile.voice for the provider speaker and voice_profile.pace for speed.
- FFMPEG_PATH can override the executable location. Signed Cloudinary uploads use video resources. A secure_url is HTTPS and does not by itself enforce owner-only playback. Configure delivery access before processing sensitive material.

Start with .\gradlew.bat :backend:run. The first scan runs immediately and subsequent scans poll at two-second intervals. An expired pause becomes eligible on the next scan. A crash releases the database session lock. Completed parts are read from the private checkpoint table and publication uses a stable Cloudinary public ID. A single consumer serializes jobs. Use multiple consumers with Redis when a long job would delay other eligible work.

