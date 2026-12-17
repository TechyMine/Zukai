package zukai

import kotlinx.serialization.*

@Serializable enum class Language { english, hinglish }
@Serializable enum class Mode { podcast_duo, solo_explainer, quick_summary, bullet_brief }
@Serializable enum class JobStatus {
    queued, processing, scripting, synthesizing, stitching, uploading,
    paused_rate_limit, paused_daily_quota, ready, cancelled, failed
}
@Serializable data class VoiceProfile(val voice: String, val pace: Double = 1.0)
@Serializable data class GenerateAudioRequest(val documentId: String, val sessionId: String,
    val mode: Mode, val language: Language, val voiceProfile: VoiceProfile)
@Serializable data class AudioJob(val id: String, val documentId: String, val status: JobStatus,
    val completedChunks: Int, val totalChunks: Int, val pause: QuotaPause? = null,
    val audioJobId: String? = null, val errorMessage: String? = null)
