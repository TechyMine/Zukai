package zukai.app

import zukai.*

data class DocChatState(
    val busy:Boolean=true,val configured:Boolean=false,val loggedIn:Boolean=false,val documents:List<DocumentRef> = emptyList(),
    val thread:Conversation?=null,val language:Language=Language.english,val draft:String="",
    val editing:String?=null,val streaming:Boolean=false,val status:String="",val error:String?=null,
    val excerpts:List<Citation> = emptyList(),val context:ChatSseEvent.ContextMeta?=null,
    val resumeAt:Long?=null,val playback:Pair<String,Playback>?=null,val loadingAudio:String?=null
)

sealed interface Action {
    data class Draft(val text:String):Action
    data class Send(val prompt:String?=null):Action
    data class Edit(val message:ChatMessage,val retry:Boolean=false):Action
    data class Select(val id:String,val action:String):Action
    data class Speak(val id:String):Action
    data class Generate(val mode:Mode,val voice:String,val pace:Double):Action
    data class Switch(val language:Language):Action
    data class Jump(val page:Int):Action
    data object Stop:Action
}
