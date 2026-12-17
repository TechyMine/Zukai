package zukai

import kotlinx.serialization.*

@Serializable enum class PauseReason {
    RPM_SAFETY_HOLD, TPM_SAFETY_HOLD, SPEND_SAFETY_HOLD, DAILY_QUOTA,
    @SerialName("429_COOLDOWN") COOLDOWN, SERVICE_UNAVAILABLE
}
@Serializable data class QuotaPause(val reason: PauseReason, val resumeAtEpochMs: Long)
@Serializable data class KeyUsage(val alias: String, val model: String, val rpm: Int,
    val tpm: Long, val rpd: Int, val spendUsd: Double, val cooldownUntil: Long?)
