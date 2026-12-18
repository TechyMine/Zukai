package zukai.chat

import io.ktor.client.*
import io.ktor.client.plugins.websocket.*
import io.ktor.client.request.*
import io.ktor.websocket.*
import kotlinx.coroutines.*
import kotlinx.coroutines.flow.Flow
import kotlinx.serialization.json.*
import java.util.Base64
import zukai.*
import zukai.rate_limit.*

internal interface SttProvider {
    suspend fun recognize(language:Language,frames:Flow<ByteArray>,partial:suspend (String)->Unit):String
}

private suspend fun WebSocketSession.readEvent():JsonObject {
    while(true) {
        val frame=incoming.receive()
        if(frame is Frame.Text || frame is Frame.Binary)
            return Json.parseToJsonElement(frame.data.decodeToString()).jsonObject
    }
}

private fun JsonObject.field(key:String)=get(key)?.jsonPrimitive?.contentOrNull
private fun ByteArray.base64()=Base64.getEncoder().encodeToString(this)

internal abstract class StreamingStt(
    private val client:HttpClient,private val governor:RateLimitGovernor,private val provider:String,
    protected val model:String
):SttProvider {
    init { require(model.matches(Regex("[a-zA-Z0-9.:-]+"))) }
    protected abstract fun target(language:Language):String
    protected abstract suspend fun WebSocketSession.exchange(frames:Flow<ByteArray>,partial:suspend (String)->Unit):String

    override suspend fun recognize(language:Language,frames:Flow<ByteArray>,partial:suspend (String)->Unit):String {
        val permit=governor.acquirePermit(provider,model,2400)
        val socket=try {
            client.webSocketSession(target(language)) {
                header(if(provider=="SARVAM") "Api-Subscription-Key" else "x-goog-api-key",permit.key)
            }
        } catch(e:CancellationException) { throw e }
        catch(e:Exception) {
            if(e.message?.contains("429")==true || e.message?.contains("503")==true)
                throw governor.cooldown(permit,if(e.message?.contains("429")==true) 429 else 503,null,"")
            throw e
        }
        try {
            val result=withTimeoutOrNull(85000) { socket.exchange(frames,partial) }
                ?: throw governor.cooldown(permit,503,null,"")
            return result.trim().also { require(it.isNotEmpty()) }.take(4000)
        } finally { socket.cancel() }
    }
}

internal class SarvamSaarasSttProvider(client:HttpClient,gov:RateLimitGovernor,model:String):
    StreamingStt(client,gov,"SARVAM",model) {
    override fun target(language:Language):String {
        val hi=language==Language.hinglish
        return "wss://api.sarvam.ai/speech-to-text-realtime/ws?model=$model&encoding=linear16"+
            "&endpointing=manual&sample_rate=16000&stream_type=fast&language_code="+
            if(hi) "hi-IN&mode=codemix" else "en-IN&mode=transcribe"
    }

    override suspend fun WebSocketSession.exchange(frames:Flow<ByteArray>,partial:suspend (String)->Unit):String=coroutineScope {
        check(readEvent().field("event")=="session.begin")
        send("""{"event":"speech_start"}""")
        val writer=launch {
            frames.collect { pcm-> send("""{"event":"audio_input","audio":"${pcm.base64()}"}""") }
            send("""{"event":"speech_end"}""")
        }
        var result:String?=null
        while(result==null) {
            val event=readEvent()
            when(event.field("event")) {
                "transcript.partial" -> event.field("text")?.let { partial(it) }
                "transcript.final" -> result=event.field("text").orEmpty()
                "error","session.end" -> error("Recognition failed")
            }
        }
        writer.cancel()
        result
    }
}

internal class GeminiSttProvider(client:HttpClient,gov:RateLimitGovernor,model:String):
    StreamingStt(client,gov,"GEMINI",model) {
    override fun target(language:Language)=
        "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent"
    override suspend fun WebSocketSession.exchange(frames:Flow<ByteArray>,partial:suspend (String)->Unit):String=coroutineScope {
        send("""{"setup":{"model":"models/$model","inputAudioTranscription":{},
            "generationConfig":{"responseModalities":["AUDIO"]},
            "systemInstruction":{"parts":[{"text":"Only acknowledge the utterance briefly. Do not answer."}]},
            "realtimeInputConfig":{"automaticActivityDetection":{"disabled":true}}}}""")
        check("setupComplete" in readEvent())
        send("""{"realtimeInput":{"activityStart":{}}}""")
        val writer=launch {
            frames.collect { pcm->
                send("""{"realtimeInput":{"audio":{"mimeType":"audio/pcm;rate=16000","data":"${pcm.base64()}"}}}""")
            }
            send("""{"realtimeInput":{"activityEnd":{}}}""")
        }
        val transcript=StringBuilder()
        while(true) {
            val response=readEvent()
            check("error" !in response)
            val content=response["serverContent"]?.jsonObject ?: continue
            content["inputTranscription"]?.jsonObject?.field("text")?.let {
                transcript.append(it)
                partial(transcript.toString())
            }
            if(content.field("turnComplete")=="true") break
        }
        writer.cancel()
        transcript.toString()
    }
}
