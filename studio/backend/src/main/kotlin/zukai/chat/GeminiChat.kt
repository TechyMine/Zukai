package zukai.chat

import io.ktor.client.*
import io.ktor.client.request.*
import io.ktor.client.statement.*
import io.ktor.http.*
import io.ktor.utils.io.*
import kotlinx.serialization.json.*
import java.io.IOException
import zukai.rate_limit.*

internal class GeminiChat(val client:HttpClient,val governor:RateLimitGovernor,env:Map<String,String>) {
    val model=env["GEMINI_FAST_MODEL"] ?: "gemini-3.8-flash"
    private val embedding=env["GEMINI_EMBEDDING_MODEL"] ?: "gemini-embedding-001"
    private val base="https://generativelanguage.googleapis.com/v1beta/models/"
    init { require(listOf(model,embedding).all { it.matches(Regex("[A-Za-z0-9._-]+")) }) }
    private fun content(value:String)=buildJsonObject {
        putJsonArray("parts"){ addJsonObject { put("text",value) } }
    }

    private suspend fun <T> call(name:String,action:String,payload:JsonObject,estimate:Int,
                                handle:suspend (HttpResponse,Permit)->T):T {
        val permit=governor.acquirePermit("GEMINI",name,estimate)
        try {
            return client.preparePost(base+name+":"+action) {
                header("x-goog-api-key",permit.key)
                contentType(ContentType.Application.Json)
                setBody(payload.toString())
            }.execute { response->
                if(response.status.value in listOf(429,503))
                    throw governor.cooldown(permit,response.status.value,response.headers["Retry-After"],response.bodyAsText())
                check(response.status.isSuccess())
                handle(response,permit)
            }
        } catch(e:IOException) { throw governor.cooldown(permit,503,null,"") }
    }
    suspend fun embed(query:String)=call(embedding,"embedContent",buildJsonObject {
        put("model","models/"+embedding)
        put("content",content(query))
        put("taskType","RETRIEVAL_QUERY")
        put("outputDimensionality",768)
    },RateLimitGovernor.estimate(query.length,32,0)) { response,_ ->
        val data=Json.parseToJsonElement(response.bodyAsText()).jsonObject
        data.getValue("embedding").jsonObject.getValue("values").jsonArray.map { it.jsonPrimitive.double }
            .also { require(it.size==768 && it.all(Double::isFinite)) }
    }
    suspend fun answer(system:String,prompt:String,emit:suspend (String)->Unit) {
        val payload=buildJsonObject {
            put("systemInstruction",content(system))
            putJsonArray("contents"){add(content(prompt))}
            putJsonObject("generationConfig"){put("maxOutputTokens",2048)}
        }
        call(model,"streamGenerateContent?alt=sse",payload,
            RateLimitGovernor.estimate(payload.toString().length,32,2048)) { response,permit->
            val stream=response.bodyAsChannel()
            var tokens:Int?=null
            var finished=false
            while(true) {
                val line=stream.readUTF8Line() ?: break
                if(!line.startsWith("data:")) continue
                val event=Json.parseToJsonElement(line.substringAfter(':').trim()).jsonObject
                tokens=event["usageMetadata"]?.jsonObject?.get("totalTokenCount")?.jsonPrimitive?.intOrNull ?: tokens
                val candidate=event["candidates"]?.jsonArray?.firstOrNull()?.jsonObject ?: continue
                candidate["content"]?.jsonObject?.get("parts")?.jsonArray?.forEach {
                    val part=it.jsonObject
                    if(part["thought"]?.jsonPrimitive?.booleanOrNull!=true)
                        part["text"]?.jsonPrimitive?.content?.let { text->emit(text) }
                }
                if(candidate["finishReason"]?.jsonPrimitive?.content=="STOP") finished=true
            }
            tokens?.let { governor.reconcile(permit,it) }
            check(finished)
        }
    }
}
