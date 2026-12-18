package zukai.chat

import io.ktor.websocket.*
import kotlinx.coroutines.*
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.flow.flow
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.serialization.encodeToString
import java.util.UUID
import java.util.concurrent.atomic.AtomicInteger
import zukai.*
import zukai.queue.Media
import zukai.rate_limit.Hold

internal class ClauseSplitter {
    private val buffer=StringBuilder()
    fun push(text:String):List<String> = buildList {
        for(c in text) {
            buffer.append(c)
            if(c in ".?!;।\n" || c==',' && buffer.trim().split(Regex("\\s+")).size>=10 ||
                buffer.length>=800 && c.isWhitespace()) flush()?.let { add(it) }
        }
    }
    fun flush():String? {
        val value=buffer.toString().replace(Regex("""\[\d+]"""),"").replace("*","").trim()
        buffer.clear()
        return value.takeIf { it.isNotBlank() }
    }
}

internal class TurnSequence {
    private val counter=AtomicInteger()
    val current get()=counter.get()
    fun interrupt(job:Job?) { counter.incrementAndGet(); job?.cancel() }
}

internal class VoiceSessionCoordinator(
    private val socket:WebSocketSession, private val user:UUID, private val doc:UUID,
    private var thread:Conversation,private val pages:Map<String,Int?>,
    private val repo:HybridRagRepository,private val ai:GeminiChat,private val media:Media,
    private val stt:SttProvider,private val budget:Int
) {
    private val json=ChatWire.json
    private val sequence=TurnSequence()
    private var language=thread.language
    private var overview:String?=null
    private var turn:Job?=null
    private var mic:Channel<ByteArray>?=null
    private var pendingId:String?=null
    private var count=0
    private val output=Mutex()
    private suspend fun event(e:VoiceEvent)=output.withLock {
        socket.send(Frame.Text(json.encodeToString(e)))
    }
    private suspend fun status(state:VoiceState,label:String=state.name)=event(VoiceEvent.Status(state,label))

    private suspend fun <T> paced(block:suspend ()->T):T {
        while(true) {
            try { return block() }
            catch(e:Hold) {
                val wait=(e.pause.resumeAtEpochMs-System.currentTimeMillis()).coerceAtLeast(1)
                event(VoiceEvent.QuotaPaused(e.pause.reason,e.pause.resumeAtEpochMs,((wait+999)/1000).toInt()))
                delay(wait)
                status(VoiceState.CHECKING_DOC,"RESUMING")
            }
        }
    }

    private suspend fun speak(text:String,lang:Language,seq:Int) {
        val pcm=paced { media.voicePcm(text,lang) }
        require(pcm.isNotEmpty() && pcm.size%2==0)
        status(VoiceState.SPEAKING)
        val start=System.nanoTime()
        for(i in pcm.indices step 960) {
            currentCoroutineContext().ensureActive()
            if(seq!=sequence.current) return
            val chunk=pcm.copyOfRange(i,minOf(i+960,pcm.size))
            output.withLock {
                socket.send(Frame.Binary(true,VoiceFrame.encode(seq,chunk)))
            }
            // Limit queued audio so an interruption does not leave seconds of obsolete frames.
            delay(((i+chunk.size)/48L-(System.nanoTime()-start)/1_000_000).coerceAtLeast(0))
        }
    }

    private suspend fun answer(question:String,lang:Language,seq:Int,turnId:String) {
        val started=System.currentTimeMillis()
        val id=UUID.randomUUID()
        val request=ChatStreamRequest(thread.sessionId,doc.toString(),UUID.randomUUID().toString(),
            question,lang,thread.leaf,pinnedMessageIds=thread.pins)
        val text=StringBuilder()
        var citations=emptyList<Citation>()
        var done=false
        var interrupted=false
        val timestamp=overview
        overview=null
        withContext(NonCancellable) { repo.begin(user,request,true) }
        try {
            coroutineScope {
                val clauses=Channel<String>(12)
                val splitter=ClauseSplitter()
                val speaker=launch { for(clause in clauses) speak(clause,lang,seq) }
                val timer=launch {
                    delay(2500)
                    val cue=if(lang==Language.hinglish) "Ek second, main check karta hoon." else "Let me check that section."
                    event(VoiceEvent.FillerCue(turnId,cue))
                    clauses.send(cue)
                }
                status(VoiceState.CHECKING_DOC,"CHECKING DOC")
                val query=question+" "+timestamp.orEmpty().take(600)
                val vector=paced { ai.embed(query) }
                val results=repo.search(user,doc,query,vector)
                val promptRequest=if(timestamp==null) request else request.copy(
                    content=question+"\nAudio playback reference (use only for resolving context): "+timestamp)
                val context=PromptSanitizer.build(thread,promptRequest,results,budget)
                citations=context.excerpts
                val page=citations.firstOrNull()?.let { pages[it.chunkId] ?: it.pageNumber }
                if(page!=null) status(VoiceState.CHECKING_DOC,"CHECKING DOC · p.$page")
                event(VoiceEvent.Citations(turnId,citations))
                suspend fun delta(value:String) {
                    text.append(value)
                    event(VoiceEvent.AssistantDelta(turnId,value))
                    for(clause in splitter.push(value)) {
                        timer.cancel()
                        clauses.send(clause)
                    }
                }
                if(citations.isEmpty()) delta(if(lang==Language.english) "I couldn't find that in this document."
                    else "Is document mein iska jawab nahi mila.")
                else paced {
                    try {
                        ai.answer(PromptSanitizer.system(request)+" Use short spoken sentences. Cite before punctuation. No Markdown.",
                            context.prompt,::delta)
                    } catch(e:Hold) {
                        if(text.isNotEmpty()) throw IllegalStateException("Stream interrupted after output")
                        throw e
                    }
                }
                timer.cancelAndJoin()
                splitter.flush()?.let { clauses.send(it) }
                clauses.close()
                speaker.join()
                check(text.isNotBlank())
                done=true
            }
        } catch(e:CancellationException) {
            interrupted=true
            throw e
        } finally {
            withContext(NonCancellable) {
                val body=text.toString().ifBlank { if(interrupted) "Interrupted" else "Voice response unavailable" }
                repo.finish(user,request,id,body,citations,!done,ai.model,System.currentTimeMillis()-started,true,interrupted)
                thread=repo.open(user,doc)
            }
        }
        event(VoiceEvent.TurnComplete(id.toString(),false))
        status(VoiceState.LISTENING)
    }

    private suspend fun cancelTurn(barge:Boolean) {
        val old=turn
        if(barge) sequence.interrupt(old) else old?.cancel()
        mic?.cancel()
        mic=null
        old?.join()
        turn=null
    }

    private fun CoroutineScope.startSpeech(id:String) {
        guard(mic==null && turn?.isActive!=true)
        id.uuid()
        val channel=Channel<ByteArray>(3000)
        mic=channel
        count=0
        pendingId=id
        val lang=language
        val seq=sequence.current
        turn=launch {
            try {
                // Replay already consumed frames only if the upstream recognizer requests a cooldown.
                val recorded=ArrayList<ByteArray>()
                val question=paced {
                    stt.recognize(lang,flow {
                        for(bytes in recorded) emit(bytes)
                        for(bytes in channel) { recorded.add(bytes);emit(bytes) }
                    }) { event(VoiceEvent.SttPartial(id,it)) }
                }
                event(VoiceEvent.SttFinal(id,question))
                answer(question,lang,seq,id)
            } catch(e:CancellationException){throw e}
            catch(e:Exception) {
                System.err.println("Voice turn failed: "+e.javaClass.simpleName)
                event(VoiceEvent.Error("Couldn't finish this turn. Please try again."))
                status(VoiceState.LISTENING)
            }
        }
    }

    suspend fun run(start:VoiceCommand.SessionStart)=coroutineScope {
        language=start.language
        status(VoiceState.LISTENING)
        try {
            for(frame in socket.incoming) {
                when(frame) {
                    is Frame.Binary->{
                        guard(frame.data.size==640)
                        if(mic==null) startSpeech(UUID.randomUUID().toString())
                        guard(++count<=3000)
                        mic!!.send(frame.data)
                    }
                    is Frame.Text->when(val cmd=json.decodeFromString<VoiceCommand>(frame.readText())) {
                        is VoiceCommand.SpeechStart->startSpeech(cmd.turnId)
                        is VoiceCommand.SpeechEnd->{mic?.close();mic=null}
                        VoiceCommand.DiscardSpeech->{cancelTurn(false);status(VoiceState.LISTENING)}
                        is VoiceCommand.BargeIn->{
                            val previous=pendingId ?: cmd.interruptedAssistantTurnId
                            cancelTurn(true)
                            event(VoiceEvent.BargeInAck(previous))
                            status(VoiceState.LISTENING)
                        }
                        is VoiceCommand.SetLanguage->language=cmd.language
                        is VoiceCommand.SetTurnEagerness->Unit // Hangover is applied by the handset.
                        is VoiceCommand.InterruptAudioOverview->{
                            val ref=repo.overview(user,doc,cmd.audioJobId.uuid(),cmd.offsetSeconds)
                            overview="At "+cmd.offsetSeconds+" seconds, near: "+ref
                        }
                        is VoiceCommand.SaveTurnAsNote->{
                            repo.note(user,thread.sessionId.uuid(),cmd.messageId.uuid())
                            event(VoiceEvent.NoteSaved(cmd.messageId))
                        }
                        VoiceCommand.SessionEnd->{
                            cancelTurn(false)
                            event(VoiceEvent.SessionClosed)
                            break
                        }
                        is VoiceCommand.SessionStart->throw Rejected(400)
                    }
                    else->Unit
                }
            }
        } finally { withContext(NonCancellable) { cancelTurn(false) } }
    }
}
