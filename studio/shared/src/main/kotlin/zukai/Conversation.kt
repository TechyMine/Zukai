package zukai

import kotlinx.serialization.Serializable
import kotlinx.serialization.json.*

@Serializable data class PublicConfig(val url:String,val publishableKey:String)
@Serializable data class DocumentRef(val id:String,val title:String,val format:String,val pages:Int)
@Serializable data class ChatMessage(
    val id:String,val parent:String?,val role:String,val content:String,
    val citations:List<Citation> = emptyList(),val partial:Boolean=false,
    val generationId:String?=null,val language:Language=Language.english
)
@Serializable data class Conversation(
    val sessionId:String,val doc:DocumentRef,val leaf:String?,val messages:List<ChatMessage>,
    val pins:List<String>,val starters:List<String>,val language:Language
) {
    fun branch(end:String?=leaf):List<ChatMessage> {
        val byId=messages.associateBy { it.id }
        val seen=mutableSetOf<String>()
        val chain=mutableListOf<ChatMessage>()
        var current=end
        while(current!=null && seen.add(current)) {
            val msg=byId[current] ?: break
            chain.add(msg)
            current=msg.parent
        }
        return chain.asReversed()
    }
}
@Serializable data class AudioLaunch(val requestId:String,val parentMessageId:String?,val request:GenerateAudioRequest)
@Serializable data class Playback(val audioUrl:String,val durationSeconds:Double)
@Serializable data class Progress(val id:String,val stage:String,val completed:Int,val total:Int,
    val resumeAt:Long?,val reason:String?,val audio:Playback?,val error:String?)
@Serializable data class Selection(val messageId:String,val action:String)

object ChatWire {
    val json=Json { ignoreUnknownKeys=true; encodeDefaults=true }
    fun encode(event:ChatSseEvent):String {
        val fields=json.encodeToJsonElement<ChatSseEvent>(event).jsonObject
        return "event: "+fields.getValue("type").jsonPrimitive.content+"\ndata: "+JsonObject(fields-"type")+"\n\n"
    }
    fun decode(name:String,data:String):ChatSseEvent =
        json.decodeFromJsonElement(JsonObject(json.parseToJsonElement(data).jsonObject+("type" to JsonPrimitive(name))))
}
