package zukai

import kotlinx.serialization.*

@Serializable enum class Eagerness { eager, normal, patient }
@Serializable enum class VoiceState { LISTENING, CHECKING_DOC, SPEAKING, QUOTA_PAUSED, MUTED }

@Serializable
sealed interface VoiceCommand {
    @Serializable @SerialName("speech_start")
    data class SpeechStart(val turnId:String):VoiceCommand
    @Serializable @SerialName("discard_speech")
    data object DiscardSpeech:VoiceCommand
    @Serializable @SerialName("session_start")
    data class SessionStart(val documentId: String, val sessionId: String, val language: Language, val turnEagerness: Eagerness, val pttEnabled: Boolean) : VoiceCommand
    @Serializable @SerialName("speech_end")
    data class SpeechEnd(val turnId: String) : VoiceCommand
    @Serializable @SerialName("barge_in")
    data class BargeIn(val interruptedAssistantTurnId: String, val playbackOffsetMs: Long) : VoiceCommand
    @Serializable @SerialName("set_language")
    data class SetLanguage(val language: Language) : VoiceCommand
    @Serializable @SerialName("set_turn_eagerness")
    data class SetTurnEagerness(val eagerness: Eagerness) : VoiceCommand
    @Serializable @SerialName("interrupt_audio_overview")
    data class InterruptAudioOverview(val audioJobId: String, val offsetSeconds: Double) : VoiceCommand
    @Serializable @SerialName("save_turn_as_note")
    data class SaveTurnAsNote(val messageId: String) : VoiceCommand
    @Serializable @SerialName("session_end")
    data object SessionEnd : VoiceCommand
}
@Serializable
sealed interface VoiceEvent {
    @Serializable @SerialName("error")
    data class Error(val message:String):VoiceEvent
    @Serializable @SerialName("note_saved")
    data class NoteSaved(val messageId:String):VoiceEvent
    @Serializable @SerialName("session_closed")
    data object SessionClosed:VoiceEvent
    @Serializable @SerialName("status")
    data class Status(val state: VoiceState, val label: String) : VoiceEvent
    @Serializable @SerialName("stt_partial")
    data class SttPartial(val turnId: String, val text: String) : VoiceEvent
    @Serializable @SerialName("stt_final")
    data class SttFinal(val turnId: String, val text: String) : VoiceEvent
    @Serializable @SerialName("filler_cue")
    data class FillerCue(val turnId: String, val text: String) : VoiceEvent
    @Serializable @SerialName("citations")
    data class Citations(val turnId: String, val items: List<Citation>) : VoiceEvent
    @Serializable @SerialName("assistant_delta")
    data class AssistantDelta(val turnId: String, val text: String) : VoiceEvent
    @Serializable @SerialName("barge_in_ack")
    data class BargeInAck(val cancelledTurnId: String) : VoiceEvent
    @Serializable @SerialName("quota_paused")
    data class QuotaPaused(val reason: PauseReason, val resumeAtEpochMs: Long, val remainingSeconds: Int) : VoiceEvent
    @Serializable @SerialName("turn_complete")
    data class TurnComplete(val messageId: String, val interrupted: Boolean) : VoiceEvent
}

object VoiceFrame {
    fun encode(sequence: Int, audio: ByteArray): ByteArray =
        java.nio.ByteBuffer.allocate(4 + audio.size).putInt(sequence).put(audio).array()
    fun decode(frame: ByteArray, expected: Int): ByteArray? =
        if (frame.size > 4 && java.nio.ByteBuffer.wrap(frame).int == expected)
            frame.copyOfRange(4, frame.size) else null
}
