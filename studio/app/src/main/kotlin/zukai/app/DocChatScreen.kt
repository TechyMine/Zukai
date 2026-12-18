package zukai.app

import android.content.ClipData
import android.content.ClipboardManager
import androidx.compose.foundation.*
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.*
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.*
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.unit.*
import kotlinx.coroutines.flow.Flow
import zukai.*

@Composable private fun Rail(content:@Composable RowScope.()->Unit) {
    Row(Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()),
        horizontalArrangement=Arrangement.spacedBy(5.dp),verticalAlignment=Alignment.CenterVertically,content=content)
}
@Composable private fun Option(label:String,active:Boolean=false,enabled:Boolean=true,click:()->Unit) {
    Surface(onClick=click,enabled=enabled,shape=CircleShape,
        color=if(active) Green else Panel,contentColor=if(active) Base else if(enabled) Green else Muted,
        border=BorderStroke(1.dp,if(active) Green else Line),modifier=Modifier.heightIn(min=48.dp)) {
        Box(Modifier.padding(horizontal=14.dp),contentAlignment=Alignment.Center) {
            Text(label,fontFamily=Inter,fontSize=13.sp)
        }
    }
}

@Composable private fun Configure(s:DocChatState,startMode:Mode,close:()->Unit,send:(Action)->Unit) {
    var mode by rememberSaveable { mutableStateOf(startMode) }
    var pace by rememberSaveable { mutableFloatStateOf(1f) }
    val voices=if(s.language==Language.english) listOf("Puck","Kore","Aoede") else listOf("shubh","priya","ritu")
    var voice by remember(s.language){mutableStateOf(voices.first())}
    Surface(shape=Round,border=BorderStroke(1.dp,Line)) {
        Column(Modifier.fillMaxWidth().heightIn(max=340.dp).verticalScroll(rememberScrollState()).padding(12.dp),
            verticalArrangement=Arrangement.spacedBy(6.dp)) {
            Row(verticalAlignment=Alignment.CenterVertically) {
                Text("Audio overview",Modifier.weight(1f),fontSize=18.sp)
                TextButton(close){Text("Close")}
            }
            Rail {
                listOf(Mode.podcast_duo to "2-Host Podcast",Mode.solo_explainer to "Solo Explainer",
                    Mode.quick_summary to "2-Min Brief").forEach { (m,name)->Option(name,mode==m){mode=m} }
            }
            Rail { Language.entries.forEach { l->Option(l.name.replaceFirstChar { it.uppercase() },l==s.language){send(Action.Switch(l))} } }
            Rail { voices.forEach { name->Option(name,name==voice){voice=name} } }
            Row(verticalAlignment=Alignment.CenterVertically) {
                Text("Pace  %.1f×".format(pace),fontFamily=Mono)
                Slider(pace,{pace=it},Modifier.weight(1f),valueRange=.8f..1.4f,steps=5)
            }
            Button({close();send(Action.Generate(mode,voice,pace.toString().toDouble()))},Modifier.fillMaxWidth(),enabled=!s.busy) { Text("Start Generation") }
        }
    }
}

@Composable private fun Bubble(m:ChatMessage,s:DocChatState,send:(Action)->Unit,source:(Citation)->Unit,watch:(String)->Flow<Progress>) {
    val thread=s.thread!!
    val ctx=LocalContext.current
    val user=m.role=="user"
    val siblings=thread.messages.filter { it.parent==m.parent && it.role==m.role }
    val index=siblings.indexOf(m)
    val enabled=!s.streaming && !s.busy
    Surface(Modifier.fillMaxWidth().padding(start=if(user) 30.dp else 0.dp),
        shape=Round,border=BorderStroke(1.dp,Line),color=if(user) androidx.compose.ui.graphics.Color(0xff19291f) else Panel) {
        Column(Modifier.padding(14.dp),verticalArrangement=Arrangement.spacedBy(8.dp)) {
            Text(when { user->"YOU";m.generationId!=null->"AUDIO OVERVIEW";m.partial && !s.streaming->"ZUKAI · PARTIAL";else->"ZUKAI" },
                color=if(user) Muted else Green,fontFamily=Mono,fontSize=11.sp)
            val generation=m.generationId
            when {
                generation!=null->AudioJobProgressCard(generation,watch)
                user->Text(m.content,style=MaterialTheme.typography.bodyLarge)
                else->Answer(m.content,m.citations,source)
            }
            if(enabled && generation==null) Rail {
                if(user) TextButton({send(Action.Edit(m))}) { Text("Edit & resubmit") }
                else {
                    TextButton({send(Action.Edit(m,true))}){Text("Retry")}
                    TextButton({
                        ctx.getSystemService(ClipboardManager::class.java)?.setPrimaryClip(ClipData.newPlainText("Zukai",m.content))
                    }){Text("Copy")}
                    TextButton({send(Action.Speak(m.id))},enabled=s.loadingAudio==null) {
                        Text(if(s.loadingAudio==m.id) "Preparing…" else "Play aloud")
                    }
                }
                val pinned=m.id in thread.pins
                Option(if(pinned) "Pinned" else "Pin",pinned){send(Action.Select(m.id,"pin"))}
            }
            if(siblings.size>1 && enabled) Rail {
                fun choose(which:Int) {
                    var leaf=siblings[which]
                    val visited=mutableSetOf<String>()
                    while(visited.add(leaf.id)) leaf=thread.messages.lastOrNull { it.parent==leaf.id } ?: break
                    send(Action.Select(leaf.id,"branch"))
                }
                TextButton({choose(index-1)},enabled=index>0){Text("‹")}
                Text((index+1).toString()+" / "+siblings.size,fontFamily=Mono)
                TextButton({choose(index+1)},enabled=index<siblings.lastIndex){Text("›")}
            }
            s.playback?.takeIf { it.first==m.id }?.let { EmbeddedAudioPlayerCard(it.second,true) }
        }
    }
}

@Composable fun DocChatScreen(s:DocChatState,send:(Action)->Unit,back:()->Unit,watch:(String)->Flow<Progress>) {
    val thread=s.thread ?: return
    val doc=thread.doc
    val chat=thread.branch()
    var citation by remember { mutableStateOf<Citation?>(null) }
    var expanded by rememberSaveable { mutableStateOf(false) }
    var configure by rememberSaveable { mutableStateOf<Mode?>(null) }
    var overview by rememberSaveable { mutableStateOf(false) }
    val list=rememberLazyListState()
    val enabled=!s.busy && !s.streaming
    LaunchedEffect(chat.lastOrNull()?.id,overview) {
        if(chat.isNotEmpty() && !overview) list.scrollToItem(chat.lastIndex)
    }
    Column(Modifier.fillMaxSize().padding(horizontal=14.dp),verticalArrangement=Arrangement.spacedBy(6.dp)) {
        Row(verticalAlignment=Alignment.CenterVertically) {
            TextButton(back,enabled=enabled){Text("‹ Docs")}
            Column(Modifier.weight(1f)) {
                Text(doc.title,maxLines=1,overflow=TextOverflow.Ellipsis,fontFamily=Inter)
                Text(doc.format+" · "+doc.pages+" PAGES",fontFamily=Mono,fontSize=11.sp,color=Muted)
            }
            Option(if(s.language==Language.english) "EN" else "HINGLISH",enabled=enabled) {
                send(Action.Switch(if(s.language==Language.english) Language.hinglish else Language.english))
            }
        }
        Rail {
            Option("Audio Overview",overview,enabled){overview=true}
            Option("Chat",!overview,enabled){overview=false}
            Option("Voice Talk",enabled=false){}
        }
        if(s.busy) LinearProgressIndicator(Modifier.fillMaxWidth())
        val visible=if(overview) thread.messages.filter { it.generationId!=null } else chat
        LazyColumn(Modifier.weight(1f).fillMaxWidth(),state=list,verticalArrangement=Arrangement.spacedBy(12.dp),
            contentPadding=PaddingValues(vertical=12.dp)) {
            if(visible.isEmpty() && overview) item {
                Text("Create an audio overview",fontFamily=Inter,fontSize=20.sp)
                Text("Choose a format, language and voice below.",color=Muted)
            }
            if(!overview && thread.messages.none { it.role=="user" }) item {
                Column(verticalArrangement=Arrangement.spacedBy(10.dp)) {
                    Text("Explore your document",fontSize=24.sp,fontFamily=Inter)
                    Text("Answers link back to the original passages.",color=Muted)
                    thread.starters.forEachIndexed { i,prompt->
                        Surface({
                            if(i==3 && prompt.contains("podcast",true)) {
                                send(Action.Switch(Language.hinglish));configure=Mode.podcast_duo
                            } else send(Action.Send(prompt))
                        },enabled=enabled,shape=Round,border=BorderStroke(1.dp,Line)) {
                            Text(prompt,Modifier.fillMaxWidth().padding(16.dp),color=Green,fontFamily=Inter)
                        }
                    }
                }
            }
            items(visible,key={it.id}) { m->
                if(s.streaming && m==visible.last()) {
                    Text(s.status,Modifier.fillMaxWidth().clickable { expanded=!expanded }.padding(vertical=10.dp),
                        fontFamily=Mono,fontSize=12.sp,color=Green)
                    if(expanded) s.excerpts.forEach { Text("p."+(it.pageNumber ?: "–")+" · "+it.sectionTitle.orEmpty(),color=Muted) }
                }
                Bubble(m,s,send,{citation=it},watch)
            }
        }
        s.error?.let { Text(it,color=MaterialTheme.colorScheme.error,fontSize=13.sp) }
        s.resumeAt?.let { Countdown(it,false) }
        configure?.let { Configure(s,it,{configure=null},send) }
        if(configure==null && enabled) Rail {
            Option("Generate Audio"){configure=Mode.solo_explainer}
            if(!overview) {
                Option("Quiz me"){send(Action.Send("Quiz me on this document"))}
                Option("Key takeaways"){send(Action.Send("Summarize the key takeaways"))}
            }
        }
        if(!overview) {
            s.context?.let { Text("Doc + "+it.recentMessages+" recent · "+it.pinnedMessages+" pinned · "+it.trimmedCount+" trimmed",
                fontFamily=Mono,color=Muted,fontSize=11.sp) }
            Row(verticalAlignment=Alignment.CenterVertically,horizontalArrangement=Arrangement.spacedBy(8.dp)) {
                OutlinedTextField(if(s.streaming) "" else s.draft,{
                    if(it=="/") configure=Mode.solo_explainer else send(Action.Draft(it))
                },Modifier.weight(1f),enabled=enabled,maxLines=4,shape=Round,
                    placeholder={Text(if(s.editing!=null) "Edit question" else "Ask this document")})
                if(s.streaming) Button({send(Action.Stop)},colors=ButtonDefaults.buttonColors(containerColor=MaterialTheme.colorScheme.error)){Text("Stop")}
                else Button({send(Action.Send())},enabled=enabled && s.draft.isNotBlank()){ Text(if(s.editing!=null) "Resubmit" else "Send") }
            }
        }
        Spacer(Modifier.height(4.dp))
    }
    citation?.let { CitationBottomSheet(it,doc.format,{citation=null},send) }
}

