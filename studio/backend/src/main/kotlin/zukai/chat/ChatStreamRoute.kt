package zukai.chat

import io.ktor.client.*
import io.ktor.client.engine.cio.*
import io.ktor.client.plugins.*
import io.ktor.client.request.*
import io.ktor.client.statement.*
import io.ktor.http.*
import io.ktor.server.application.*
import io.ktor.server.engine.*
import io.ktor.server.netty.*
import io.ktor.server.request.*
import io.ktor.server.response.*
import io.ktor.server.routing.*
import kotlinx.coroutines.*
import kotlinx.coroutines.sync.*
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.*
import java.io.File
import java.nio.file.Files
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap
import zukai.*
import zukai.queue.*
import zukai.rate_limit.*

private val json=ChatWire.json
private suspend inline fun <reified T> ApplicationCall.send(value:T)=
    respondText(json.encodeToString(value),ContentType.Application.Json)
private suspend inline fun <reified T> ApplicationCall.parse():T {
    val body=receiveText()
    guard(body.length<64000)
    return json.decodeFromString(body)
}
private fun ApplicationCall.id()=parameters["id"]!!.uuid()

internal class ChatService(private val repo:HybridRagRepository,private val ai:GeminiChat,
                           private val media:Media,env:Map<String,String>) {
    val config=PublicConfig(env.getValue("SUPABASE_URL").trimEnd('/'),env.getValue("SUPABASE_PUBLISHABLE_KEY"))
    private val active=ConcurrentHashMap<Pair<UUID,UUID>,Job>()
    private val locks=Array(64){Mutex()}
    private val budget=(env["CHAT_CONTEXT_TOKENS"] ?: "24000").toInt()
    init {
        require(config.url.startsWith("https://"))
        require(config.publishableKey.startsWith("sb_publishable_"))
    }
    private suspend fun auth(call:ApplicationCall):UUID {
        val token=call.request.headers[HttpHeaders.Authorization]?.takeIf { it.startsWith("Bearer ") } ?: throw Rejected(401)
        val response=ai.client.get(config.url+"/auth/v1/user") {
            header("apikey",config.publishableKey)
            header(HttpHeaders.Authorization,token)
        }
        guard(response.status.isSuccess(),401)
        return Json.parseToJsonElement(response.bodyAsText()).jsonObject.getValue("id").jsonPrimitive.content.uuid()
    }
    private suspend fun stream(call:ApplicationCall,user:UUID,r:ChatStreamRequest) {
        guard(r.content.isNotBlank() && r.content.length<=4000 && r.pinnedMessageIds.size<=100)
        val thread=repo.open(user,r.documentId.uuid())
        guard(thread.sessionId==r.sessionId && thread.pins.containsAll(r.pinnedMessageIds),403)
        val key=user to r.userMessageId.uuid()
        val started=System.currentTimeMillis()
        fun elapsed()=System.currentTimeMillis()-started
        val answer=StringBuilder()
        val id=UUID.randomUUID()
        var items=emptyList<Citation>()
        var persisted=false
        repo.begin(user,r)
        call.response.header("Cache-Control","no-cache")
        call.response.header("Connection","keep-alive")
        call.response.header("X-Accel-Buffering","no")
        try {
            call.respondTextWriter(ContentType.Text.EventStream) {
                coroutineScope {
                    val job=coroutineContext.job
                    active[key]=job
                    val lock=Mutex()
                    suspend fun writeFrame(value:String)=lock.withLock { write(value); flush() }
                    suspend fun emit(e:ChatSseEvent)=writeFrame(ChatWire.encode(e))
                    val keepalive=launch { while(isActive) { delay(15000); writeFrame(": keep-alive\n\n") } }
                    try {
                        emit(ChatSseEvent.Status("searching","Searching your document",0,elapsed()))
                        val sources=repo.search(user,r.documentId.uuid(),r.content,ai.embed(r.content))
                        val ctx=PromptSanitizer.build(thread,r,sources,budget)
                        items=ctx.excerpts
                        emit(ctx.meta)
                        emit(ChatSseEvent.Citations(items))
                        emit(ChatSseEvent.Status("drafting","Drafting from "+items.size+" excerpts",items.size,elapsed()))
                        suspend fun delta(text:String) {
                            answer.append(text)
                            emit(ChatSseEvent.Token(id.toString(),text))
                        }
                        if(items.isEmpty()) delta(if(r.language==Language.english) "I couldn't find this in the document."
                            else "Is document mein iska jawab nahi mila.")
                        else ai.answer(PromptSanitizer.system(r),ctx.prompt,::delta)
                        check(answer.isNotBlank())
                        withContext(NonCancellable) {
                            repo.finish(user,r,id,answer.toString(),items,false,ai.model,elapsed())
                            persisted=true
                        }
                        emit(ChatSseEvent.Done(id.toString(),ai.model,elapsed(),false))
                    } catch(e:CancellationException) { throw e }
                    catch(e:Hold) {
                        val p=e.pause
                        emit(ChatSseEvent.QuotaPause(p.reason,p.resumeAtEpochMs,
                            ((p.resumeAtEpochMs-System.currentTimeMillis()+999)/1000).coerceAtLeast(0).toInt()))
                        emit(ChatSseEvent.Error("QUOTA_EXHAUSTED","Quota paused. Your question is saved.",true))
                    } catch(e:Exception) {
                        emit(ChatSseEvent.Error("RETRIEVAL_FAILED","Couldn't complete this answer. Retry your question.",true))
                    } finally {
                        keepalive.cancel()
                        active.remove(key,job)
                    }
                }
            }
        } finally {
            if(!persisted && answer.isNotEmpty()) withContext(NonCancellable) {
                repo.finish(user,r,id,answer.toString(),items,true,ai.model,elapsed())
            }
        }
    }

    private suspend fun speech(user:UUID,id:UUID)=locks[id.hashCode() and 63].withLock {
        val (task,text,cached)=repo.speech(user,id)
        cached ?: withContext(Dispatchers.IO) {
            val dir=Files.createTempDirectory("zukai-reply").toFile()
            try {
                val pieces=text.replace(Regex("""\[\d+]"""),"").chunked(1300)
                require(pieces.isNotEmpty())
                pieces.forEachIndexed { i,value->media.synthesize(task,value,File(dir,"$i.mp3")) }
                val asset=media.upload(task,stitch(dir,pieces.size))
                Playback(asset.url,asset.duration).also { repo.cache(user,id,it) }
            } finally { dir.deleteRecursively() }
        }
    }

    fun routes(route:Route)=with(route) {
        get("/config"){ call.send(config) }
        route("/api/v1") {
            get("/documents"){ call.send(repo.docs(auth(call))) }
            get("/documents/{id}/chat"){ call.send(repo.open(auth(call),call.id())) }
            get("/documents/{id}/source") {
                val path=repo.file(auth(call),call.id())
                guard(path.split('/').none { it==".." })
                val response=ai.client.post(config.url+"/storage/v1/object/sign/uploads/"+path.split('/').joinToString("/") { it.encodeURLPathPart() }) {
                    header("apikey",config.publishableKey)
                    header(HttpHeaders.Authorization,call.request.headers[HttpHeaders.Authorization]!!)
                    contentType(ContentType.Application.Json)
                    setBody("""{"expiresIn":180}""")
                }
                guard(response.status.isSuccess(),404)
                val signed=json.parseToJsonElement(response.bodyAsText()).jsonObject.getValue("signedURL").jsonPrimitive.content
                call.send(config.url+"/storage/v1"+signed)
            }
            post("/chat/stream"){ stream(call,auth(call),call.parse()) }
            post("/chat/stop/{id}") {
                active[auth(call) to call.id()]?.cancel()
                call.send(true)
            }
            post("/chat/sessions/{id}"){ repo.select(auth(call),call.id(),call.parse());call.send(true) }
            post("/chat/messages/{id}/tts"){ call.send(speech(auth(call),call.id())) }
            post("/audio-jobs"){
                val user=auth(call)
                val launch=call.parse<AudioLaunch>()
                guard(launch.request.voiceProfile.pace in 0.8..1.4)
                repo.enqueue(user,launch)
                call.send(repo.progress(user,launch.requestId.uuid()))
            }
            get("/audio-jobs/{id}"){ call.send(repo.progress(auth(call),call.id())) }
        }
    }
}

internal fun startChat(env:Map<String,String>,gov:RateLimitGovernor,media:Media):AutoCloseable {
    val client=HttpClient(CIO) {
        followRedirects=false
        install(HttpTimeout){requestTimeoutMillis=120000}
    }
    val service=ChatService(HybridRagRepository(env.getValue("JDBC_URL")),GeminiChat(client,gov,env),media,env)
    val server=embeddedServer(Netty,port=env["PORT"]?.toInt() ?: 8080) {
        installChat(service)
    }.start(wait=false)
    return AutoCloseable { server.stop(500,2000);client.close() }
}

internal fun Application.installChat(service:ChatService) {
        intercept(ApplicationCallPipeline.Plugins) {
            try { proceed() }
            catch(e:CancellationException){throw e}
            catch(e:Exception) {
                if(!call.response.isCommitted) {
                    val status=when(e) {
                        is Rejected->e.status
                        is IllegalArgumentException->400
                        is Hold->429
                        else->500
                    }
                    call.respond(HttpStatusCode.fromValue(status))
                }
            }
        }
        routing { service.routes(this) }
}
