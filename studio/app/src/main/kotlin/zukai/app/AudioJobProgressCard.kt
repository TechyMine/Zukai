package zukai.app

import androidx.compose.animation.AnimatedContent
import androidx.compose.foundation.*
import androidx.compose.foundation.layout.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.*
import androidx.compose.ui.unit.*
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.*
import zukai.Progress

@Composable internal fun Countdown(until:Long,job:Boolean) {
    var seconds by remember(until) { mutableLongStateOf(((until-System.currentTimeMillis()+999)/1000).coerceAtLeast(0)) }
    LaunchedEffect(until) {
        while(seconds>0) {
            delay(1000)
            seconds=((until-System.currentTimeMillis()+999)/1000).coerceAtLeast(0)
        }
    }
    Text(if(job) "Cooling down before API limit · Resuming in "+clock(seconds)+" (0 progress lost)"
        else if(seconds>0) "Quota paused · Retry in "+clock(seconds) else "Ready to retry",
        fontFamily=Mono,fontSize=12.sp,color=Amber)
}

@Composable internal fun AudioJobProgressCard(id:String,watch:(String)->Flow<Progress>) {
    var attempt by remember(id){mutableIntStateOf(0)}
    var offline by remember(id){mutableStateOf(false)}
    val job by produceState<Progress?>(null,id,attempt) {
        offline=false
        watch(id).catch { offline=true }.collect { value=it }
    }
    Column(Modifier.fillMaxWidth()) {
        if(offline) TextButton({attempt++}) { Text("Reconnect to audio job") }
        val item=job
        if(item==null) { Text("Checking audio job…",color=Muted);return@Column }
        AnimatedContent(item.audio,label="Audio publication") { audio->
            if(audio!=null) EmbeddedAudioPlayerCard(audio)
            else Column(verticalArrangement=Arrangement.spacedBy(10.dp)) {
                Text(item.stage.replace('_',' ').replaceFirstChar { it.uppercase() },fontFamily=Inter)
                LinearProgressIndicator(progress={item.completed.toFloat()/item.total.coerceAtLeast(1)},modifier=Modifier.fillMaxWidth())
                Text("Chunk "+item.completed+"/"+item.total,fontFamily=Mono,color=Muted,fontSize=12.sp)
                item.resumeAt?.let { Countdown(it,true) }
                item.error?.let { Text(it,color=MaterialTheme.colorScheme.error) }
            }
        }
    }
}
