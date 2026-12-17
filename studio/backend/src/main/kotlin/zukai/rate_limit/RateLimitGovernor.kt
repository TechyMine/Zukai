package zukai.rate_limit

import kotlinx.coroutines.*
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.serialization.*
import kotlinx.serialization.json.Json
import redis.clients.jedis.JedisPool
import java.security.MessageDigest
import java.time.ZonedDateTime
import java.time.format.DateTimeFormatter
import java.util.UUID
import kotlin.math.ceil
import kotlin.random.Random
import zukai.*
import zukai.PauseReason.*

@Serializable private class Charge(val id:String,val time:Long,var tokens:Int,var usd:Double)
@Serializable private class Window(var day:Long=0,var daily:Int=0,var until:Long=0,
    var reason:PauseReason=COOLDOWN,val charges:MutableList<Charge> = mutableListOf())
private typealias Pool = MutableMap<String,Window>
class Permit internal constructor(val key:String,internal val scope:String,internal val slot:String,
                                  internal val id:String,internal val price:Double)
class Hold(val pause:QuotaPause):Exception(pause.reason.name)

class RateLimitGovernor(private val config:ApiKeyPoolConfig, private val redis:JedisPool?=null,
                        private val now:()->Long = System::currentTimeMillis) {
    private val mutex=Mutex()
    private val local=mutableMapOf<String,Pool>()
    private val day=86_400_000L

    // One optimistic transaction covers all keys for a model. Never fail open on Redis outages.
    private suspend fun <T> atomic(scope:String, change:(Pool)->T):T {
        if(redis==null) return mutex.withLock { change(local.getOrPut(scope){mutableMapOf()}) }
        return withContext(Dispatchers.IO) {
            redis.resource.use { client ->
                repeat(64) {
                    ensureActive()
                    client.watch(scope)
                    val state=client.get(scope)?.let { Json.decodeFromString<Pool>(it) } ?: mutableMapOf()
                    val result=change(state)
                    val tx=client.multi()
                    tx.set(scope,Json.encodeToString(state))
                    if(tx.exec()!=null) return@withContext result
                }
                error("Reservation contention")
            }
        }
    }

    suspend fun acquirePermit(provider:String,model:String,estimatedTokens:Int):Permit {
        val name=provider.uppercase()
        val scope="zukai:quota:$name:$model"
        val b=config.budgets.getValue("$name/$model")
        val cost=estimatedTokens*b.usdPerMillionTokens/1e6
        val limit=config.threshold
        require(estimatedTokens>0 && estimatedTokens<=b.tpmLimit*limit &&
            cost<=b.maxSpendPer10MinUsd*limit && b.rpmLimit*limit>=1) { "Request exceeds safe budget" }
        val result=atomic(scope) { states ->
            val t=now()
            var earliest:QuotaPause?=null
            for(key in config.keys.getValue(name)) {
                val slot=MessageDigest.getInstance("SHA-256").digest(key.toByteArray()).joinToString("") { "%02x".format(it) }
                val s=states.getOrPut(slot){Window()}
                if(s.day!=t/day) { s.day=t/day; s.daily=0 }
                s.charges.removeAll { it.time<=t-600_000 }
                val minute=s.charges.filter { it.time>t-60_000 }
                val reason=when {
                    s.daily>=ceil(b.rpdLimit*.95) -> DAILY_QUOTA
                    t<s.until -> s.reason
                    minute.size+1>b.rpmLimit*limit -> RPM_SAFETY_HOLD
                    minute.sumOf { it.tokens.toLong() }+estimatedTokens>b.tpmLimit*limit -> TPM_SAFETY_HOLD
                    s.charges.sumOf { it.usd }+cost>b.maxSpendPer10MinUsd*limit -> SPEND_SAFETY_HOLD
                    else -> null
                }
                if(reason==null) {
                    val id=UUID.randomUUID().toString()
                    s.daily++
                    s.charges.add(Charge(id,t,estimatedTokens,cost))
                    return@atomic Result.success(Permit(key,scope,slot,id,b.usdPerMillionTokens))
                }
                val resume=maxOf(s.until,if(reason==DAILY_QUOTA) (s.day+1)*day else t+60_000)
                if(earliest==null || resume<earliest.resumeAtEpochMs) earliest=QuotaPause(reason,resume)
            }
            Result.failure(Hold(requireNotNull(earliest)))
        }
        return result.getOrThrow()
    }

    suspend fun reconcile(p:Permit,actualTokens:Int,actualUsd:Double?=null) {
        require(actualTokens>=0 && (actualUsd==null || actualUsd>=0 && actualUsd.isFinite()))
        atomic(p.scope) { states ->
            states[p.slot]?.charges?.find { it.id==p.id }?.apply {
                tokens=actualTokens
                usd=actualUsd ?: tokens*p.price/1e6
            }
        }
    }

    suspend fun cooldown(p:Permit,status:Int,header:String?,body:String):Hold {
        val t=now()
        val http=header?.toDoubleOrNull()?.times(1000)?.toLong() ?: runCatching {
            ZonedDateTime.parse(header,DateTimeFormatter.RFC_1123_DATE_TIME).toInstant().toEpochMilli()-t
        }.getOrDefault(0L)
        val google=Regex(""""retryDelay"\s*:\s*"([0-9.]+)s"""").find(body)
            ?.groupValues?.get(1)?.toDoubleOrNull()?.times(1000)?.toLong() ?: 0L
        val end=t+maxOf(60_000L,http,google)+Random.nextLong(500,2501)
        return atomic(p.scope) { states ->
            val s=states.getValue(p.slot)
            if(end>s.until) {
                s.until=end
                s.reason=if(status==429) COOLDOWN else SERVICE_UNAVAILABLE
            }
            Hold(QuotaPause(s.reason,s.until))
        }
    }

    companion object {
        fun estimate(chars:Int,systemPromptTokens:Int,expectedOutputTokens:Int)=
            ceil(chars/3.5).toInt()+systemPromptTokens+expectedOutputTokens
    }
}
