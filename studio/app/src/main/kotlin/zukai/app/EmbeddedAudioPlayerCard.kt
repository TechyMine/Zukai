package zukai.app

import android.media.MediaCodec
import android.media.MediaExtractor
import android.media.MediaFormat
import androidx.compose.foundation.*
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.layout.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.*
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.unit.*
import androidx.compose.ui.window.Dialog
import androidx.lifecycle.compose.LifecycleResumeEffect
import androidx.media3.common.*
import androidx.media3.exoplayer.ExoPlayer
import kotlinx.coroutines.*
import java.nio.ByteOrder
import kotlin.math.abs
import zukai.Playback

internal fun clock(seconds:Long)="%02d:%02d".format(seconds/60,seconds%60)

// Measure decoded audio rather than drawing decorative random bars.
private suspend fun peaks(audio:Playback):FloatArray=withContext(Dispatchers.IO) {
    val extractor=MediaExtractor()
    var decoder:MediaCodec?=null
    try {
        extractor.setDataSource(audio.audioUrl,emptyMap())
        val format=extractor.getTrackFormat(0)
        extractor.selectTrack(0)
        val codec=MediaCodec.createDecoderByType(requireNotNull(format.getString(MediaFormat.KEY_MIME)))
        decoder=codec
        codec.configure(format,null,null,0)
        codec.start()
        val info=MediaCodec.BufferInfo()
        val samples=FloatArray(96)
        var sentEnd=false
        while(isActive) {
            if(!sentEnd) {
                val input=codec.dequeueInputBuffer(5000)
                if(input>=0) {
                    val size=extractor.readSampleData(codec.getInputBuffer(input)!!,0)
                    sentEnd=size<0
                    codec.queueInputBuffer(input,0,size.coerceAtLeast(0),extractor.sampleTime.coerceAtLeast(0),
                        if(sentEnd) MediaCodec.BUFFER_FLAG_END_OF_STREAM else 0)
                    if(!sentEnd) extractor.advance()
                }
            }
            val out=codec.dequeueOutputBuffer(info,5000)
            if(out>=0) {
                val pcm=codec.getOutputBuffer(out)?.order(ByteOrder.LITTLE_ENDIAN)?.asShortBuffer()
                val idx=(info.presentationTimeUs*96/(audio.durationSeconds*1e6)).toInt().coerceIn(samples.indices)
                if(pcm!=null) while(pcm.hasRemaining()) samples[idx]=maxOf(samples[idx],abs(pcm.get().toInt())/32768f)
                codec.releaseOutputBuffer(out,false)
                if(info.flags and MediaCodec.BUFFER_FLAG_END_OF_STREAM!=0) break
            }
        }
        samples
    } finally { decoder?.release();extractor.release() }
}

@Composable internal fun EmbeddedAudioPlayerCard(audio:Playback,autoPlay:Boolean=false) {
    val context=LocalContext.current
    val player=remember(audio) { ExoPlayer.Builder(context).build() }
    var time by remember(audio){mutableLongStateOf(0)}
    var playing by remember(audio){mutableStateOf(false)}
    var speed by remember(audio){mutableFloatStateOf(1f)}
    var expanded by remember { mutableStateOf(false) }
    var error by remember(audio){mutableStateOf(false)}
    val duration=(audio.durationSeconds*1000).toLong().coerceAtLeast(1)
    val bars by produceState<FloatArray?>(null,audio) { value=runCatching { peaks(audio) }.getOrNull() }
    DisposableEffect(player) {
        player.setAudioAttributes(AudioAttributes.DEFAULT,true)
        player.setMediaItem(MediaItem.fromUri(audio.audioUrl))
        player.prepare()
        player.playWhenReady=autoPlay
        onDispose { player.release() }
    }
    LifecycleResumeEffect(player) { onPauseOrDispose { player.pause() } }
    LaunchedEffect(player) {
        while(isActive) {
            time=player.currentPosition.coerceIn(0,duration)
            playing=player.playWhenReady && player.playbackState!=Player.STATE_ENDED
            error=player.playerError!=null
            delay(180)
        }
    }
    @Composable fun controls() {
        Column(Modifier.fillMaxWidth().padding(12.dp)) {
            Text(clock(time/1000)+" / "+clock(duration/1000),fontFamily=Mono,color=Muted)
            val fraction=time.toFloat()/duration
            Box(Modifier.fillMaxWidth().height(if(expanded) 144.dp else 54.dp),contentAlignment=Alignment.Center) {
                Canvas(Modifier.fillMaxSize().pointerInput(duration) {
                    detectTapGestures { player.seekTo((duration*it.x/size.width).toLong()) }
                }) {
                    bars?.let { values->
                        val step=size.width/values.size
                        values.forEachIndexed { i,v->
                            val h=(0.03f+v*0.44f)*size.height
                            val x=(i+.5f)*step
                            drawLine(if(x<=size.width*fraction) Green else Muted,Offset(x,center.y-h),Offset(x,center.y+h),step*.57f)
                        }
                    }
                }
                Slider(fraction,{player.seekTo((it*duration).toLong())},colors=SliderDefaults.colors(
                    activeTrackColor=Green.copy(alpha=.28f),inactiveTrackColor=Line.copy(alpha=.35f)))
            }
            Row(verticalAlignment=Alignment.CenterVertically) {
                Button({
                    if(error) player.prepare()
                    if(playing && !error) player.pause() else {
                        if(player.playbackState==Player.STATE_ENDED) player.seekTo(0)
                        player.play()
                    }
                }) { Text(if(error) "Retry" else if(playing) "Pause" else "Play") }
                TextButton({
                    speed=when(speed){1f->1.25f;1.25f->1.5f;1.5f->2f;else->1f}
                    player.setPlaybackSpeed(speed)
                }) { Text("$speed×",fontFamily=Mono) }
            }
            TextButton({expanded=!expanded}) { Text(if(expanded) "Back to chat" else "Open Full Studio") }
        }
    }
    if(expanded) Dialog({expanded=false}) { Surface(shape=Round) { controls() } } else controls()
}
