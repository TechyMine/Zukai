package zukai.app

import androidx.compose.material3.MaterialTheme
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.createComposeRule
import kotlinx.coroutines.flow.flowOf
import org.junit.Rule
import org.junit.Test
import org.junit.Assert.*
import zukai.*

class DocChatUiTest {
    @get:Rule val ui=createComposeRule()
    private val doc=DocumentRef("doc","Heat and energy","PDF",42)
    private val thread=Conversation("session",doc,null,emptyList(),emptyList(),
        listOf("Explore heat","Explain chapter 2","Quiz me on energy","Generate Hinglish podcast"),Language.english)
    private var action:Action?=null
    private fun show(t:Conversation,streaming:Boolean=false) {
        ui.setContent {
            MaterialTheme {
                DocChatScreen(DocChatState(thread=t,busy=false,streaming=streaming,status="Searching 4 excerpts"),
                    { action=it },{}) {
                    flowOf(Progress(it,"paused_rate_limit",3,8,System.currentTimeMillis()+47000,"RPM_SAFETY_HOLD",null,null))
                }
            }
        }
    }
    @Test fun starterAndAudioControls() {
        show(thread)
        ui.onNodeWithText("Explore heat").performClick()
        assertEquals(Action.Send("Explore heat"),action)
        ui.onNodeWithText("Generate Audio").performClick()
        ui.onNodeWithText("Start Generation").performScrollTo().performClick()
        assertTrue(action is Action.Generate)
    }
    @Test fun stopStreaming() {
        show(thread.copy(messages=listOf(ChatMessage("m",null,"user","Tell me more")),leaf="m"),true)
        ui.onNodeWithText("Explore heat").assertDoesNotExist()
        ui.onNodeWithText("Stop").performClick()
        assertEquals(Action.Stop,action)
    }
    @Test fun citationOpensVerbatimExcerpt() {
        val answer=ChatMessage("a","u","assistant","Energy is conserved [1].",
            listOf(Citation(1,"source",4,"First law","Energy cannot be created or destroyed.")))
        show(thread.copy(messages=listOf(ChatMessage("u",null,"user","Explain energy"),answer),leaf="a"))
        ui.onNodeWithText("Energy is conserved",substring=true).performFirstLinkClick()
        ui.onNodeWithText("Energy cannot be created or destroyed.").assertIsDisplayed()
        ui.onNodeWithText("Jump to page 4").performClick()
        assertEquals(Action.Jump(4),action)
    }
    @Test fun quotaCard() {
        show(thread.copy(messages=listOf(ChatMessage("m",null,"assistant","Audio",generationId="g")),leaf="m"))
        ui.onNodeWithText("Chunk 3/8").assertExists()
        ui.onNodeWithText("0 progress lost",substring=true).assertExists()
    }
}


