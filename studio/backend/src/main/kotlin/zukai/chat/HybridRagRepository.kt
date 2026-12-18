package zukai.chat

import kotlinx.coroutines.*
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.*
import java.sql.*
import java.util.UUID
import zukai.*
import zukai.queue.*

internal fun String.uuid():UUID = UUID.fromString(this)
private val json=ChatWire.json
internal class Rejected(val status:Int):RuntimeException()
internal fun guard(ok:Boolean,status:Int=400) { if(!ok) throw Rejected(status) }

internal class HybridRagRepository(private val url:String) {
    private suspend fun <T> db(user:UUID,block:Connection.()->T):T=withContext(Dispatchers.IO) {
        DriverManager.getConnection(url).use { c ->
            c.autoCommit=false
            try {
                // Supabase auth.uid() for security-invoker RPCs. No claims survive commit.
                c.query("select set_config('request.jwt.claims',?,true)",
                    """{"sub":"$user","role":"authenticated"}"""){ Unit }
                c.block().also { c.commit() }
            } catch(t:Throwable) { c.rollback(); throw t }
        }
    }
    private fun ResultSet.doc()=DocumentRef(getString("id"),getString("title"),
        getString("original_filename").substringAfterLast('.',"DOC").uppercase().take(8),getInt("page_count"))
    suspend fun docs(user:UUID)=db(user) {
        query("""select id,title,original_filename,page_count from public.documents
            where owner_id=? and deleted_at is null order by created_at desc""",user){it.doc()}
    }
    suspend fun file(user:UUID,doc:UUID)=db(user) {
        query("select storage_path from public.documents where id=? and owner_id=? and deleted_at is null",
            doc,user){it.getString(1)}.singleOrNull() ?: throw Rejected(404)
    }
    suspend fun open(user:UUID,doc:UUID)=db(user) {
        val (ref,prompts)=query("""select id,title,original_filename,page_count,starter_prompts
            from public.documents where id=? and owner_id=? and deleted_at is null""",doc,user) {
            it.doc() to json.decodeFromString<List<String>>(it.getString(5))
        }.singleOrNull() ?: throw Rejected(404)
        write("""insert into public.chat_sessions(user_id,document_id,title) values(?,?,?)
            on conflict(user_id,document_id) do nothing""",user,doc,ref.title)
        val thread=query("""select id,active_branch_leaf_id,array_to_json(pinned_message_ids),preferred_language
            from public.chat_sessions where user_id=? and document_id=?""",user,doc) {
            Conversation(it.getString(1),ref,it.getString(2),emptyList(),
                json.decodeFromString(it.getString(3) ?: "[]"),prompts.takeIf { p->p.size==4 } ?: listOf(
                "Summarize "+ref.title,"Explain the opening of "+ref.title,"Quiz me on "+ref.title,
                "Generate a Hinglish podcast about "+ref.title),Language.valueOf(it.getString(4)))
        }.single()
        val messages=query("""select id,parent_message_id,role,content,citations,is_partial,
            attached_generation_job_id,reply_language from public.chat_messages
            where session_id=? and user_id=? order by created_at,id""",thread.sessionId.uuid(),user) { r->
            val cites=json.parseToJsonElement(r.getString(5)).jsonArray.mapNotNull { elem->
                runCatching { json.decodeFromJsonElement<Citation>(elem) }.getOrNull()
            }
            ChatMessage(r.getString(1),r.getString(2),r.getString(3),r.getString(4),cites,
                r.getBoolean(6),r.getString(7),r.getString(8)?.let(Language::valueOf) ?: thread.language)
        }
        thread.copy(messages=messages)
    }

    private fun Connection.lock(user:UUID,sid:UUID,doc:UUID?=null) {
        val d=query("""select s.document_id from public.chat_sessions s join public.documents d on d.id=s.document_id
            where s.id=? and s.user_id=? and d.owner_id=? and d.deleted_at is null for update of s""",
            sid,user,user){it.getObject(1)}.singleOrNull() ?: throw Rejected(404)
        guard(doc==null || d==doc,403)
    }
    private fun Connection.validate(sid:UUID,user:UUID,id:UUID?) {
        if(id!=null) guard(query("select 1 from public.chat_messages where session_id=? and user_id=? and id=?",
            sid,user,id){true}.isNotEmpty(),404)
    }
    suspend fun select(user:UUID,sid:UUID,selection:Selection)=db(user) {
        lock(user,sid)
        val id=selection.messageId.uuid()
        validate(sid,user,id)
        when(selection.action) {
            "branch" -> write("update public.chat_sessions set active_branch_leaf_id=? where id=?",id,sid)
            "pin" -> write("""update public.chat_sessions set pinned_message_ids=case
                when ?=any(pinned_message_ids) then array_remove(pinned_message_ids,?)
                else array_append(pinned_message_ids,?) end where id=?""",id,id,id,sid)
            else -> throw Rejected(400)
        }
    }
    suspend fun begin(user:UUID,r:ChatStreamRequest,voice:Boolean=false)=db(user) {
        val sid=r.sessionId.uuid()
        lock(user,sid,r.documentId.uuid())
        val parent=r.parentMessageId?.uuid()
        validate(sid,user,parent)
        val id=r.userMessageId.uuid()
        guard(write("""insert into public.chat_messages(id,session_id,user_id,parent_message_id,role,content,reply_language,modality)
            values(?,?,?,?,'user',?,?,?) on conflict(id) do nothing""",id,sid,user,parent,r.content,r.language.name,
            if(voice) "voice" else "text")==1,409)
        write("update public.chat_sessions set active_branch_leaf_id=?,preferred_language=?,updated_at=now() where id=?",
            id,r.language.name,sid)
    }
    suspend fun finish(user:UUID,r:ChatStreamRequest,id:UUID,text:String,items:List<Citation>,
                       partial:Boolean,model:String,elapsed:Long,voice:Boolean=false,interrupted:Boolean=false)=db(user) {
        val sid=r.sessionId.uuid()
        lock(user,sid,r.documentId.uuid())
        write("""insert into public.chat_messages(id,session_id,user_id,parent_message_id,role,content,
            citations,is_partial,model_used,latency_ms,reply_language,modality,is_interrupted)
            values(?,?,?,?,'assistant',?,?::jsonb,?,?,?,?,?,?)""",
            id,sid,user,r.userMessageId.uuid(),text,json.encodeToString(items),partial,model,elapsed.toInt(),r.language.name,
            if(voice) "voice" else "text",interrupted)
        write("update public.chat_sessions set active_branch_leaf_id=?,updated_at=now() where id=? and active_branch_leaf_id=?",
            id,sid,r.userMessageId.uuid())
    }
    suspend fun note(user:UUID,sid:UUID,id:UUID)=db(user) {
        lock(user,sid)
        guard(write("""update public.chat_messages set saved_as_note=true where id=? and user_id=?
            and session_id=? and modality='voice' and role='assistant'""",id,user,sid)==1,404)
    }
    suspend fun pages(user:UUID,doc:UUID)=db(user) {
        query("""select id,page_start from public.document_chunks
            where document_id=? and owner_id=? order by ordinal""",doc,user) {
            it.getString(1) to (it.getObject(2) as Int?)
        }.toMap()
    }
    suspend fun overview(user:UUID,doc:UUID,job:UUID,seconds:Double)=db(user) {
        guard(seconds.isFinite() && seconds>=0)
        query("""select string_agg(c.script_text,' ' order by c.chunk_index)
            from public.generation_jobs g join public.audio_jobs a on a.id=g.audio_job_id
            join public.generation_chunks c on c.job_id=g.id
            where a.id=? and a.owner_id=? and g.user_id=? and g.document_id=? and g.status='ready'
            and a.duration_seconds>=? and abs(c.chunk_index-floor(?*g.total_chunks/nullif(a.duration_seconds,0)))<=1
            group by g.id""",job,user,user,doc,seconds,seconds){it.getString(1)}.singleOrNull()?.take(3000)
            ?: throw Rejected(404)
    }
    suspend fun search(user:UUID,doc:UUID,q:String,vector:List<Double>)=db(user) {
        query("""select chunk_id,page_number,section_title,content from public.hybrid_search_doc_chunks(
            ?,?,?,?::vector,6,60)""",doc,user,q,vector.joinToString(",","[","]")) {
            Citation(0,it.getString(1),it.getObject(2) as Int?,it.getString(3),it.getString(4))
        }.mapIndexed { i,c -> c.copy(anchorIndex=i+1) }
    }
    suspend fun enqueue(user:UUID,a:AudioLaunch)=db(user) {
        val r=a.request
        val sid=r.sessionId.uuid()
        val id=a.requestId.uuid()
        lock(user,sid,r.documentId.uuid())
        validate(sid,user,a.parentMessageId?.uuid())
        val provider=if(r.language==Language.hinglish) "SARVAM" else "GEMINI"
        query("select public.enqueue_studio_audio(?,?,?,?,?,?,?::jsonb)",id,r.documentId.uuid(),user,
            r.mode.name,r.language.name,provider,json.encodeToString(r.voiceProfile)){Unit}
        if(write("""insert into public.chat_messages(id,session_id,user_id,parent_message_id,role,modality,content,
            attached_generation_job_id,reply_language) values(?,?,?,?,'assistant','audio_card',?,?,?)
            on conflict(id) do nothing""",id,sid,user,a.parentMessageId?.uuid(),r.mode.name,id,r.language.name)==1) {
            // Both speakers have independent durable checkpoints. The consumer cannot see this
            // job until the card and the complete work plan have committed together.
            if(r.mode==Mode.podcast_duo) {
                write("""update public.generation_chunks set chunk_index=-chunk_index-1 where job_id=?""",id)
                write("""update public.generation_chunks set chunk_index=(-chunk_index-1)*2 where job_id=?""",id)
                write("""insert into public.generation_chunks(job_id,chunk_index,source_text)
                    select job_id,chunk_index+1,source_text from public.generation_chunks where job_id=?""",id)
                write("update public.generation_jobs set total_chunks=total_chunks*2 where id=?",id)
            }
            if(r.mode==Mode.quick_summary) {
                write("""update public.generation_chunks set source_text=(
                    select string_agg(left(source_text,greatest(1,48000/total_chunks)),E'\n' order by chunk_index)
                    from public.generation_chunks c join public.generation_jobs j on c.job_id=j.id where j.id=?)
                    where job_id=? and chunk_index=0""",id,id)
                write("delete from public.generation_chunks where job_id=? and chunk_index>0",id)
                write("update public.generation_jobs set total_chunks=1 where id=?",id)
            }
            write("update public.chat_sessions set active_branch_leaf_id=? where id=?",id,sid)
        }
        else guard(query("select 1 from public.chat_messages where id=? and session_id=? and attached_generation_job_id=?",
            id,sid,id){true}.isNotEmpty(),409)
    }
    suspend fun progress(user:UUID,id:UUID)=db(user) {
        query("""select g.id,g.status,g.completed_chunks,g.total_chunks,g.resume_at,g.pause_reason,
            a.secure_url,a.duration_seconds,g.error_message from public.generation_jobs g
            join public.documents d on d.id=g.document_id and d.owner_id=g.user_id
            left join public.audio_jobs a on a.id=g.audio_job_id and a.owner_id=g.user_id
            where g.id=? and g.user_id=? and d.deleted_at is null""",id,user){
            Progress(it.getString(1),it.getString(2),it.getInt(3),it.getInt(4),it.getTimestamp(5)?.time,
                it.getString(6),it.getString(7)?.let { url->Playback(url,it.getDouble(8)) },it.getString(9))
        }.singleOrNull() ?: throw Rejected(404)
    }
    suspend fun speech(user:UUID,id:UUID)=db(user) {
        query("""select s.document_id,m.content,coalesce(m.reply_language,s.preferred_language),m.speech_url,m.speech_duration
            from public.chat_messages m join public.chat_sessions s on s.id=m.session_id and s.user_id=m.user_id
            join public.documents d on d.id=s.document_id and d.owner_id=m.user_id
            where m.id=? and m.user_id=? and m.role='assistant' and m.modality in ('text','voice') and d.deleted_at is null""",id,user){
            val lang=it.getString(3)
            Triple(Task(id,user,it.getObject(1) as UUID,lang,"solo_explainer",
                if(lang=="hinglish") "SARVAM" else "GEMINI",null,1.0),it.getString(2),
                it.getString(4)?.let { url->Playback(url,it.getDouble(5)) })
        }.singleOrNull() ?: throw Rejected(404)
    }
    suspend fun cache(user:UUID,id:UUID,a:Playback)=db(user) {
        write("update public.chat_messages set speech_url=?,speech_duration=? where id=? and user_id=?",
            a.audioUrl,a.durationSeconds,id,user)
    }
}
