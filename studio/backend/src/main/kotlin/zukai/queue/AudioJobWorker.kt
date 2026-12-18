package zukai.queue

import kotlinx.coroutines.*
import redis.clients.jedis.JedisPool
import redis.clients.jedis.exceptions.JedisException
import java.io.File
import java.net.URI
import java.nio.file.Files
import java.sql.*
import java.util.UUID
import zukai.PauseReason
import zukai.rate_limit.*

internal data class Task(val id:UUID,val owner:UUID,val doc:UUID,val language:String,
    val mode:String,val provider:String,val voice:String?,val pace:Double)
internal data class Part(val id:UUID,val index:Int,val source:String,val script:String?,val completed:Boolean)
internal data class Asset(val url:String,val duration:Double)

internal fun Connection.statement(sql:String,vararg args:Any?):PreparedStatement =
    prepareStatement(sql).apply { args.forEachIndexed { i,v -> setObject(i+1,v) } }
internal fun Connection.write(sql:String,vararg args:Any?) =
    statement(sql,*args).use { it.executeUpdate() }
internal fun <T> Connection.query(sql:String,vararg args:Any?,read:(ResultSet)->T):List<T> =
    statement(sql,*args).use { st -> st.executeQuery().use { rs ->
        buildList { while(rs.next()) add(read(rs)) }
    } }
private fun Connection.transaction(block:()->Unit) {
    autoCommit=false
    try { block(); commit() } catch(e:Throwable) { rollback(); throw e }
    finally { autoCommit=true }
}

internal class AudioJobWorker(private val connect:()->Connection,private val media:Media) {
    // A session lock survives individual chunk commits and is released on disconnect.
    suspend fun scan() = withContext(Dispatchers.IO) {
        connect().use { db ->
            val jobs=db.query("""select j.id,j.user_id,j.document_id,j.language,j.mode,j.tts_provider,
                j.voice_profile->>'voice',coalesce((j.voice_profile->>'pace')::float,1)
                from public.generation_jobs j join public.documents d on d.id=j.document_id and d.owner_id=j.user_id
                where j.engine='kotlin' and j.status not in ('ready','failed','cancelled')
                and d.deleted_at is null and (j.resume_at is null or j.resume_at<=now())
                order by j.updated_at limit 32""") {
                Task(it.getObject(1) as UUID,it.getObject(2) as UUID,it.getObject(3) as UUID,
                     it.getString(4),it.getString(5),it.getString(6),it.getString(7),it.getDouble(8))
            }
            for(job in jobs) {
                ensureActive()
                val id=job.id
                if(!db.query("select pg_try_advisory_lock(hashtextextended(?::text,0))",id){it.getBoolean(1)}.single()) continue
                try {
                    if(db.write("""update public.generation_jobs set status='processing',attempts=attempts+1,
                        pause_reason=null,resume_at=null,error_message=null,updated_at=now()
                        where id=? and status not in ('ready','failed','cancelled')
                        and (resume_at is null or resume_at<=now())""",id)==0) continue
                    runJob(db,job)
                } catch(e:Hold) {
                    val reason=e.pause.reason
                    val status=if(reason==PauseReason.DAILY_QUOTA) "paused_daily_quota" else "paused_rate_limit"
                    db.write("""update public.generation_jobs set status=?,pause_count=pause_count+1,
                        pause_reason=?,resume_at=?,updated_at=now() where id=? and status<>'cancelled'""",
                        status,if(reason==PauseReason.COOLDOWN) "429_COOLDOWN" else reason.name,
                        Timestamp(e.pause.resumeAtEpochMs),id)
                } catch(e:JedisException) {
                    // Never bypass a shared quota reservation during a Redis outage.
                    db.write("""update public.generation_jobs set status='paused_rate_limit',
                        pause_reason='QUOTA_STORE_UNAVAILABLE',pause_count=pause_count+1,
                        resume_at=now()+interval '60 seconds',updated_at=now()
                        where id=? and status<>'cancelled'""",id)
                } catch(e:CancellationException) { throw e }
                catch(e:SQLException) { throw e }
                catch(e:Exception) {
                    System.err.println("Job $id failed in "+e.javaClass.simpleName)
                    db.write("""update public.generation_jobs set status='failed',error_message=?,updated_at=now()
                        where id=? and status not in ('ready','cancelled')""",e.javaClass.simpleName,id)
                } finally {
                    db.query("select pg_advisory_unlock(hashtextextended(?::text,0))",id){it.getBoolean(1)}
                }
            }
        }
    }

    private suspend fun runJob(db:Connection,j:Task) {
        val id=j.id
        val parts=db.query("""select id,chunk_index,source_text,script_text,status='completed'
            from public.generation_chunks where job_id=? order by chunk_index""",id) {
            Part(it.getObject(1) as UUID,it.getInt(2),it.getString(3),it.getString(4),it.getBoolean(5))
        }
        require(parts.isNotEmpty() && parts.indices.all { parts[it].index==it })
        check(db.write("""update public.generation_jobs set total_chunks=?,completed_chunks=?
            where id=? and total_chunks in (0,?)""",parts.size,parts.count { it.completed },id,parts.size)==1)

        fun stage(name:String) {
            check(db.write("""update public.generation_jobs set status=?,updated_at=now()
                where id=? and status<>'cancelled'""",name,id)==1)
        }
        val dir=Files.createTempDirectory("zukai-").toFile()
        try {
            for(p in parts) {
                currentCoroutineContext().ensureActive()
                val file=File(dir,p.index.toString()+".mp3")
                if(p.completed) {
                    file.writeBytes(db.query("select mp3 from private.studio_audio_parts where chunk_id=?",p.id){
                        it.getBytes(1)
                    }.single())
                    continue
                }
                val script=p.script ?: run {
                    stage("scripting")
                    db.write("update public.generation_chunks set status='scripting',attempts=attempts+1 where id=?",p.id)
                    val question=if(j.mode=="podcast_duo" && p.index%2==1)
                        db.query("select script_text from public.generation_chunks where job_id=? and chunk_index=?",
                            id,p.index-1){it.getString(1)}.single() else null
                    media.script(j,p.source,question).also {
                        db.write("update public.generation_chunks set script_text=?,updated_at=now() where id=?",it,p.id)
                    }
                }
                stage("synthesizing")
                db.write("update public.generation_chunks set status='synthesizing' where id=?",p.id)
                val speaker=if(j.mode=="podcast_duo" && p.index%2==1) {
                    val partner=if(j.provider.equals("SARVAM",true)) {
                        if(j.voice=="priya") "shubh" else "priya"
                    } else if(j.voice=="Kore") "Puck" else "Kore"
                    j.copy(voice=partner)
                } else j
                media.synthesize(speaker,script,file)
                db.transaction {
                    db.write("insert into private.studio_audio_parts(chunk_id,mp3) values(?,?)",p.id,file.readBytes())
                    db.write("""update public.generation_chunks set status='completed',
                        tts_provider_used=?,updated_at=now() where id=?""",j.provider,p.id)
                    db.write("update public.generation_jobs set completed_chunks=completed_chunks+1 where id=?",id)
                }
            }
            stage("stitching")
            val output=stitch(dir,parts.size)
            stage("uploading")
            val asset=media.upload(j,output)
            db.transaction {
                val audio=db.query("""insert into public.audio_jobs(document_id,owner_id,language,
                    status,progress,pipeline_version,secure_url,duration_seconds,finished_at)
                    values(?,?,?::public.audio_language,'ready',100,'studio-kotlin',?,?,now()) returning id""",
                    j.doc,j.owner,j.language,asset.url,asset.duration){it.getObject(1)}.single()
                check(db.write("""update public.generation_jobs set status='ready',audio_job_id=?,updated_at=now()
                    where id=? and status='uploading'""",audio,id)==1)
                check(db.write("""update public.documents set status='ready',updated_at=now()
                    where id=? and owner_id=? and deleted_at is null""",j.doc,j.owner)==1)
                db.write("""delete from private.studio_audio_parts where chunk_id in
                    (select id from public.generation_chunks where job_id=?)""",id)
            }
        } finally { dir.deleteRecursively() }
    }
}

internal fun ffmpeg(dir:File,vararg args:String) {
    val process=ProcessBuilder(listOf(System.getenv("FFMPEG_PATH") ?: "ffmpeg","-nostdin","-v","error","-y")+args)
        .directory(dir).redirectError(ProcessBuilder.Redirect.INHERIT).start()
    try {
        check(process.waitFor(15,java.util.concurrent.TimeUnit.MINUTES) && process.exitValue()==0)
    } finally { if(process.isAlive) process.destroyForcibly().waitFor() }
}
internal fun stitch(dir:File,count:Int):File {
    File(dir,"parts.txt").writeText((0 until count).joinToString("\n") { "file '$it.mp3'" })
    ffmpeg(dir,"-f","concat","-safe","1","-i","parts.txt","-af","loudnorm=I=-16:TP=-1.5:LRA=11",
        "-ar","24000","-ac","1","-c:a","libmp3lame","-b:a","96k","final.mp3")
    return File(dir,"final.mp3")
}

fun main() = runBlocking {
    val env=System.getenv()
    val url=env.getValue("JDBC_URL")
    val redis=env["REDIS_URL"]?.let { JedisPool(URI(it)) }
    try {
        val governor=RateLimitGovernor(ApiKeyPoolConfig.load(),redis)
        Media(governor,env).use { media ->
            val worker=AudioJobWorker({ DriverManager.getConnection(url) },media)
            val chat=if(env["SUPABASE_URL"]!=null) zukai.chat.startChat(env,governor,media) else null
            try {
                while(isActive) {
                    try { worker.scan() }
                    catch(e:SQLException) { System.err.println("Queue database error "+e.sqlState) }
                    delay(2000)
                }
            } finally {
                chat?.close()
            }
        }
    } finally { redis?.close() }
}
