package zukai.app

import android.app.Application
import android.content.Context
import androidx.datastore.preferences.core.*
import androidx.datastore.preferences.preferencesDataStore
import androidx.lifecycle.*
import dagger.hilt.android.lifecycle.HiltViewModel
import kotlinx.coroutines.*
import kotlinx.coroutines.flow.*
import java.util.UUID
import javax.inject.Inject
import zukai.*

private val Context.backup by preferencesDataStore("studio_chat")

@HiltViewModel
class DocChatViewModel @Inject constructor(
    application:Application,private val saved:SavedStateHandle,private val repo:ChatRepository
):AndroidViewModel(application) {
    private val store=application.backup
    private val mutable=MutableStateFlow(DocChatState())
    val state=mutable.asStateFlow()
    val navigation=MutableSharedFlow<String>(extraBufferCapacity=1)
    private val s get()=mutable.value
    private fun update(f:DocChatState.()->DocChatState)=mutable.update { it.f() }
    private var stream:Job?=null
    private var requestId:String?=null
    private var backup:Job?=null
    private fun key(name:String)=stringPreferencesKey(repo.user.toString()+":"+name)

    private val serverKey=stringPreferencesKey("studio_origin")
    init {
        load {
            val origin=BuildConfig.STUDIO_URL.ifBlank { store.data.first()[serverKey].orEmpty() }
            if(origin.isNotBlank()) configure(origin)
        }
    }
    private suspend fun configure(origin:String) {
        val signedIn=repo.connect(origin)
        store.edit { it[serverKey]=origin }
        update { copy(configured=true) }
        if(signedIn) authenticated()
    }
    fun connect(origin:String) { load { configure(origin) } }
    private fun load(block:suspend ()->Unit)=viewModelScope.launch {
        update { copy(busy=true,error=null) }
        try { block() }
        catch(e:CancellationException){throw e}
        catch(_:Exception){ update { copy(error="Could not connect. Check your sign-in and server connection.") } }
        finally { update { copy(busy=false) } }
    }
    fun login(email:String,password:String) { load { repo.login(email.trim(),password); authenticated() } }
    fun logout() { load { repo.logout();mutable.value=DocChatState(busy=false,configured=true) } }
    private suspend fun authenticated() {
        val docs=repo.docs()
        update { copy(loggedIn=true,documents=docs) }
        val previous=store.data.first()[key("document")]
        docs.find { it.id==previous }?.let { restore(it.id) }
    }
    fun open(doc:String) { load { restore(doc) } }
    private suspend fun restore(doc:String) {
        val thread=repo.open(doc)
        val draftKey=key(thread.sessionId)
        val text=saved.get<String>(draftKey.name) ?: store.data.first()[draftKey].orEmpty()
        saved["session"]=thread.sessionId
        store.edit { it[key("document")]=doc;it[key("session")]=thread.sessionId }
        update { copy(thread=thread,language=thread.language,draft=text,editing=null,context=null,
            status="",excerpts=emptyList(),resumeAt=null,playback=null) }
    }
    fun back() {
        if(s.streaming || s.busy) return
        update { copy(thread=null,playback=null,error=null) }
        viewModelScope.launch { store.edit { it.remove(key("document"));it.remove(key("session")) } }
    }
    fun progress(id:String)=repo.progress(id)
    private fun draft(text:String) {
        val k=key(s.thread!!.sessionId)
        saved[k.name]=text
        update { copy(draft=text) }
        backup?.cancel()
        backup=viewModelScope.launch { store.edit { it[k]=text } }
    }
    private suspend fun refresh(doc:String) {
        val result=repo.open(doc)
        if(s.thread?.doc?.id==doc) update { copy(thread=result) }
    }
    fun dispatch(action:Action) {
        val t=s.thread ?: return
        val doc=t.doc.id
        if(s.streaming && action!=Action.Stop) return
        when(action) {
            is Action.Draft->draft(action.text.take(4000))
            is Action.Send->send(t,action.prompt ?: s.draft)
            is Action.Switch->update { copy(language=action.language) }
            is Action.Edit->{
                val m=if(action.message.role=="user") action.message else t.messages.find { it.id==action.message.parent } ?: return
                update { copy(editing=m.id) }
                draft(m.content)
                if(action.retry) send(t,m.content)
            }
            is Action.Select->load {
                repo.select(t.sessionId,Selection(action.id,action.action))
                refresh(doc)
            }
            is Action.Jump->load { navigation.emit(repo.source(doc)+"#page="+action.page) }
            is Action.Generate->load {
                val req=GenerateAudioRequest(doc,t.sessionId,action.mode,s.language,VoiceProfile(action.voice,action.pace))
                repo.generate(AudioLaunch(UUID.randomUUID().toString(),t.leaf,req))
                refresh(doc)
            }
            is Action.Speak->viewModelScope.launch {
                update { copy(loadingAudio=action.id,error=null) }
                try {
                    val audio=repo.speech(action.id)
                    if(s.thread?.doc?.id==doc) update { copy(playback=action.id to audio) }
                } catch(e:CancellationException){throw e}
                catch(_:Exception){update { copy(error="Audio unavailable. Try again shortly.") }}
                finally { update { copy(loadingAudio=null) } }
            }
            Action.Stop->{
                val id=requestId ?: return
                stream?.cancel()
                viewModelScope.launch { runCatching { repo.stop(id) } }
            }
        }
    }
    private fun send(t:Conversation,text:String) {
        if(text.isBlank() || s.busy) return
        val edit=t.messages.find { it.id==s.editing }
        val parent=if(edit!=null) edit.parent else t.leaf
        val id=UUID.randomUUID().toString()
        requestId=id
        val req=ChatStreamRequest(t.sessionId,t.doc.id,id,text,s.language,parent,
            pinnedMessageIds=t.pins,isEditBranch=edit!=null)
        val before=t.messages+ChatMessage(id,parent,"user",text,language=s.language)
        draft(text)
        update { copy(thread=t.copy(messages=before,leaf=id),streaming=true,editing=null,
            status="Searching the document…",error=null,excerpts=emptyList(),resumeAt=null) }
        stream=viewModelScope.launch {
            var answer=""
            var complete=false
            try {
                repo.stream(req) { event->
                    when(event) {
                        is ChatSseEvent.Status->update { copy(status=event.label+" · "+event.elapsedMs+" ms") }
                        is ChatSseEvent.ContextMeta->update { copy(context=event) }
                        is ChatSseEvent.Citations->update { copy(excerpts=event.items) }
                        is ChatSseEvent.Token->{
                            answer+=event.delta
                            val msg=ChatMessage(event.messageId,id,"assistant",answer,s.excerpts,true,language=req.language)
                            update { copy(thread=t.copy(messages=before+msg,leaf=msg.id)) }
                        }
                        is ChatSseEvent.Error->update { copy(error=event.message) }
                        is ChatSseEvent.QuotaPause->update { copy(resumeAt=event.resumeAtEpochMs) }
                        is ChatSseEvent.Done->{ complete=true;draft("") }
                    }
                }
            } catch(e:CancellationException){ update { copy(error="Stopped. Your draft is saved.") };throw e }
            catch(_:Exception){update { copy(error="Connection interrupted. Retry your question.") }}
            finally {
                withContext(NonCancellable) {
                    if(!complete) delay(350)
                    runCatching { withTimeout(5000){ refresh(t.doc.id) } }
                    update { copy(streaming=false,status="",editing=if(complete) null else id) }
                }
            }
        }
    }
}
