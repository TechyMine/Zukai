package zukai

import kotlinx.serialization.*

@Serializable
data class ChatStreamRequest(
    val sessionId: String, val documentId: String, val userMessageId: String,
    val content: String, val language: Language, val parentMessageId: String? = null,
    val allowAnalogies: Boolean = false, val pinnedMessageIds: List<String> = emptyList(),
    val isEditBranch: Boolean = false
)

@Serializable
data class Citation(val anchorIndex: Int, val chunkId: String, val pageNumber: Int?,
                    val sectionTitle: String?, val quote: String)

@Serializable
sealed interface ChatSseEvent {
    @Serializable @SerialName("status")
    data class Status(val phase: String, val label: String, val excerptCount: Int, val elapsedMs: Long) : ChatSseEvent
    @Serializable @SerialName("context_meta")
    data class ContextMeta(val docExcerpts: Int, val recentMessages: Int, val pinnedMessages: Int, val trimmedCount: Int) : ChatSseEvent
    @Serializable @SerialName("citations")
    data class Citations(val items: List<Citation>) : ChatSseEvent
    @Serializable @SerialName("token")
    data class Token(val messageId: String, val delta: String) : ChatSseEvent
    @Serializable @SerialName("quota_pause")
    data class QuotaPause(val reason: PauseReason, val resumeAtEpochMs: Long, val remainingSeconds: Int) : ChatSseEvent
    @Serializable @SerialName("done")
    data class Done(val messageId: String, val modelUsed: String, val latencyMs: Long, val partial: Boolean) : ChatSseEvent
    @Serializable @SerialName("error")
    data class Error(val code: String, val message: String, val retryable: Boolean) : ChatSseEvent
}

