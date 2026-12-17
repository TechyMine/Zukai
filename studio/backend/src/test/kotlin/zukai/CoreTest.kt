package zukai

import kotlin.test.*
import kotlinx.coroutines.*
import java.io.File
import java.nio.file.Files
import zukai.rate_limit.*
import zukai.queue.*

class CoreTest {
    private var now=1000L
    private fun governor(keys:Int=1,rpm:Int=5,rpd:Int=100,spend:Double=10.0)=
        RateLimitGovernor(ApiKeyPoolConfig(mapOf("GEMINI" to List(keys){"test-$it"}),
            mapOf("GEMINI/m" to Budget(rpm,100,rpd,spend,10000.0)))) { now }
    private suspend fun RateLimitGovernor.take(n:Int=1)=acquirePermit("gemini","m",n)

    @Test fun rotationAndExpiry()=runBlocking {
        val g=governor(2)
        repeat(8){ assertEquals("test-"+it/4,g.take().key) }
        assertEquals(QuotaPause(PauseReason.RPM_SAFETY_HOLD,61000),
            assertFailsWith<Hold>{g.take()}.pause)
        now+=60000
        assertEquals("test-0",g.take().key)
    }

    @Test fun concurrency()=runBlocking {
        val g=governor(2)
        val attempts=List(32) { async(Dispatchers.Default) { runCatching { g.take() }.isSuccess } }
        assertEquals(8,attempts.awaitAll().count { it })
    }

    @Test fun usageAndDailyReset()=runBlocking {
        val g=governor(rpd=2)
        g.reconcile(g.take(1),80)
        assertEquals(PauseReason.TPM_SAFETY_HOLD,assertFailsWith<Hold>{g.take()}.pause.reason)
        now+=60000
        g.take()
        assertEquals(QuotaPause(PauseReason.DAILY_QUOTA,86400000),assertFailsWith<Hold>{g.take()}.pause)
        now=86400000
        assertEquals("test-0",g.take().key)
    }

    @Test fun spendAndCooldown()=runBlocking {
        val g=governor(spend=1.0)
        g.take(80)
        now+=60000
        assertEquals(PauseReason.SPEND_SAFETY_HOLD,assertFailsWith<Hold>{g.take()}.pause.reason)
        now+=540000
        val hold=g.cooldown(g.take(),429,"90","""{"retryDelay":"120.5s"}""")
        assertTrue(hold.pause.resumeAtEpochMs-now in 121000L..123000L)
        assertEquals(hold.pause,assertFailsWith<Hold>{g.take()}.pause)
    }

    @Test fun voiceSequence() {
        val frame=VoiceFrame.encode(2,byteArrayOf(1,2))
        assertNull(VoiceFrame.decode(frame,3))
        assertContentEquals(byteArrayOf(1,2),VoiceFrame.decode(frame,2))
    }

    @Test fun stitchRealMp3() {
        val dir=Files.createTempDirectory("zukai-test").toFile()
        try {
            repeat(2) { ffmpeg(dir,"-f","lavfi","-i","sine=frequency=440:duration=1","$it.mp3") }
            val result=stitch(dir,2)
            assertTrue(result.length()>20000)
            ffmpeg(dir,"-i",result.name,"-f","null","-")
        } finally { dir.deleteRecursively() }
        assertFalse(dir.exists())
    }
}
