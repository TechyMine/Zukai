package zukai

import io.ktor.client.HttpClient
import io.ktor.client.engine.cio.CIO
import io.ktor.client.request.*
import io.ktor.client.statement.*
import io.ktor.http.*
import io.ktor.server.testing.testApplication
import kotlin.test.*
import zukai.chat.*
import zukai.queue.Media
import zukai.rate_limit.*

class ChatRouteTest {
    @Test fun publicConfigAndGuardedRoutes() {
        val env=mapOf("CLOUDINARY_CLOUD_NAME" to "test","CLOUDINARY_API_SECRET" to "private-value",
            "CLOUDINARY_API_KEY" to "test-key","SUPABASE_URL" to "https://example.invalid",
            "SUPABASE_PUBLISHABLE_KEY" to "sb_publishable_test")
        val governor=RateLimitGovernor(ApiKeyPoolConfig(mapOf("GEMINI" to listOf("test-key")),emptyMap()))
        Media(governor,env).use { media->
            HttpClient(CIO).use { upstream->
                val service=ChatService(HybridRagRepository("jdbc:invalid"),GeminiChat(upstream,governor,env),media,env)
                testApplication {
                    application { installChat(service) }
                    val public=client.get("/config")
                    assertEquals(HttpStatusCode.OK,public.status)
                    assertFalse(public.bodyAsText().contains("private-value"))
                    assertEquals(HttpStatusCode.Unauthorized,client.get("/api/v1/documents").status)
                    for(path in listOf("chat/stream","audio-jobs","chat/messages/invalid/tts","chat/stop/invalid")) {
                        assertEquals(HttpStatusCode.Unauthorized,client.post("/api/v1/"+path).status)
                    }
                }
            }
        }
    }
}
