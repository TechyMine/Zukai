package zukai.app

import io.github.jan.supabase.*
import io.github.jan.supabase.auth.*
import io.github.jan.supabase.auth.providers.builtin.Email
import io.github.jan.supabase.realtime.*
import io.ktor.client.*
import io.ktor.client.engine.okhttp.*
import io.ktor.client.request.*
import io.ktor.client.statement.*
import io.ktor.http.*
import io.ktor.utils.io.*
import kotlinx.coroutines.*
import kotlinx.coroutines.flow.*
import kotlinx.serialization.encodeToString
import java.util.concurrent.TimeUnit
import javax.inject.Inject
import javax.inject.Singleton
import zukai.*

@Singleton
class ChatRepository @Inject constructor() {
    private val http=HttpClient(OkHttp) {
        followRedirects=false
        engine { config { readTimeout(180,TimeUnit.SECONDS) } }
    }
    private val json=ChatWire.json
    private var root=BuildConfig.STUDIO_URL
    private lateinit var supa:SupabaseClient
    val user get()=supa.auth.currentUserOrNull()?.id
    suspend fun connect(origin:String=root):Boolean {
        if(!::supa.isInitialized) {
            root=BuildConfig.STUDIO_URL.ifBlank { origin.trim().trimEnd('/') }
            require(root.matches(Regex("https://[a-zA-Z0-9.:-]+")))
            val cfg=json.decodeFromString<PublicConfig>(http.get(root+"/config").bodyAsText())
            require(cfg.url.startsWith("https://") && cfg.publishableKey.startsWith("sb_publishable_"))
            supa=createSupabaseClient(cfg.url,cfg.publishableKey) {
                install(Auth)
                install(Realtime)
            }
        }
        supa.auth.awaitInitialization()
        return user!=null
    }
    suspend fun login(address:String,secret:String) {
        connect()
        supa.auth.signInWith(Email) { email=address;password=secret }
    }
    suspend fun logout()=supa.auth.signOut()

    private suspend fun request(path:String,body:String?=null):HttpStatement {
        val token=requireNotNull(supa.auth.currentAccessTokenOrNull())
        return http.prepareRequest(root+"/api/v1/"+path) {
            bearerAuth(token)
            if(body!=null) {
                method=HttpMethod.Post
                contentType(ContentType.Application.Json)
                setBody(body)
            }
        }
    }
    private suspend inline fun <reified T> get(path:String,body:String?=null):T =
        request(path,body).execute { response->
            check(response.status.isSuccess())
            json.decodeFromString<T>(response.bodyAsText())
        }
    suspend fun docs()=get<List<DocumentRef>>("documents")
    suspend fun open(id:String)=get<Conversation>("documents/$id/chat")
    suspend fun source(id:String)=get<String>("documents/$id/source")
    suspend fun select(sid:String,s:Selection)=get<Boolean>("chat/sessions/$sid",json.encodeToString(s))
    suspend fun speech(id:String)=get<Playback>("chat/messages/$id/tts","{}")
    suspend fun generate(a:AudioLaunch)=get<Progress>("audio-jobs",json.encodeToString(a))
    suspend fun stop(id:String)=get<Boolean>("chat/stop/$id","{}")

    suspend fun stream(r:ChatStreamRequest,receive:(ChatSseEvent)->Unit) {
        request("chat/stream",json.encodeToString(r)).execute { response->
            check(response.status.isSuccess())
            val channel=response.bodyAsChannel()
            var name=""
            var terminal=false
            while(true) {
                val line=channel.readUTF8Line() ?: break
                when {
                    line.startsWith("event:")->name=line.substringAfter(':').trim()
                    line.startsWith("data:")->{
                        val e=ChatWire.decode(name,line.substringAfter(':').trim())
                        receive(e)
                        terminal=e is ChatSseEvent.Done || e is ChatSseEvent.Error
                    }
                }
            }
            check(terminal)
        }
    }

    fun progress(id:String)=flow {
        val updates=MutableSharedFlow<Unit>(extraBufferCapacity=1)
        coroutineScope {
            val channel=supa.channel("audio-$id")
            val subscription=launch {
                try {
                    val events=channel.postgresChangeFlow<PostgresAction.Update>(schema="public") {
                        table="generation_jobs"
                    }
                    launch { events.collect { if(it.record["id"].toString().trim('"')==id) updates.tryEmit(Unit) } }
                    channel.subscribe()
                } catch(e:kotlinx.coroutines.CancellationException) { throw e }
                catch(_:Exception) { /* The periodic refresh also covers missed events on reconnect. */ }
            }
            try {
                while(isActive) {
                    val state=get<Progress>("audio-jobs/$id")
                    emit(state)
                    if(state.stage in listOf("ready","failed","cancelled")) break
                    withTimeoutOrNull(10000){ updates.first() }
                }
            } finally {
                subscription.cancel()
                withContext(NonCancellable) { withTimeoutOrNull(2000){ runCatching { supa.realtime.removeChannel(channel) } } }
            }
        }
    }.retryWhen { _,attempt -> delay(3000);attempt<5 }
}

