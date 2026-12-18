package zukai.app

import android.app.Application
import android.content.Intent
import android.net.Uri
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.enableEdgeToEdge
import androidx.activity.compose.*
import androidx.compose.foundation.*
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.*
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.*
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.font.*
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.unit.*
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.lifecycle.viewmodel.compose.viewModel
import dagger.hilt.android.*

@HiltAndroidApp class StudioApp:Application()
internal val Base=Color(0xff121212)
internal val Panel=Color(0xff1a1d1f)
internal val Line=Color(0xff2a2e33)
internal val Green=Color(0xff66bb6a)
internal val Muted=Color(0xff9aa0a6)
internal val Amber=Color(0xfff5b041)
internal val Mono=FontFamily(Font(R.font.jetbrainsmono))
internal val Inter=FontFamily(Font(R.font.inter))
internal val Round=RoundedCornerShape(20.dp)

@AndroidEntryPoint
class MainActivity:ComponentActivity() {
    override fun onCreate(savedInstanceState:Bundle?) {
        super.onCreate(savedInstanceState)
        enableEdgeToEdge()
        setContent {
            val vm:DocChatViewModel=viewModel()
            val state by vm.state.collectAsStateWithLifecycle()
            LaunchedEffect(vm) {
                vm.navigation.collect { url->
                    runCatching { startActivity(Intent(Intent.ACTION_VIEW,Uri.parse(url))) }
                        .onFailure { android.widget.Toast.makeText(this@MainActivity,"No document viewer installed",0).show() }
                }
            }
            MaterialTheme(colorScheme=darkColorScheme(primary=Green,onPrimary=Base,background=Base,
                surface=Panel,onSurface=Color.White,outline=Line,error=Color(0xffef5350)),
                typography=Typography(bodyLarge=androidx.compose.ui.text.TextStyle(fontFamily=Inter,fontSize=16.sp,lineHeight=24.sp))) {
                Box(Modifier.fillMaxSize().background(Base).safeDrawingPadding().imePadding()) {
                    if(state.thread!=null) {
                        BackHandler { if(state.streaming) vm.dispatch(Action.Stop) else vm.back() }
                        DocChatScreen(state,vm::dispatch,vm::back,vm::progress)
                    } else Library(state,vm)
                }
            }
        }
    }
}

@Composable private fun Library(s:DocChatState,vm:DocChatViewModel) {
    var email by remember { mutableStateOf("") }
    var password by remember { mutableStateOf("") }
    var origin by remember { mutableStateOf(BuildConfig.STUDIO_URL) }
    LazyColumn(Modifier.fillMaxSize(),contentPadding=PaddingValues(24.dp),verticalArrangement=Arrangement.spacedBy(14.dp)) {
        item { Text("ZUKAI   /   STUDIO",fontFamily=Mono,color=Green) }
        item { Text(if(s.loggedIn) "Your documents" else "Document chat",fontSize=30.sp,fontFamily=Inter) }
        if(s.busy) item { LinearProgressIndicator(Modifier.fillMaxWidth()) }
        if(!s.configured) {
            item { Text("Connect only to your trusted Zukai server. It handles document access and sign-in.",color=Muted) }
            item { OutlinedTextField(origin,{origin=it},Modifier.fillMaxWidth(),label={Text("Studio HTTPS address")},
                readOnly=BuildConfig.STUDIO_URL.isNotEmpty(),singleLine=true) }
            item { Button({vm.connect(origin)},enabled=!s.busy && origin.startsWith("https://")){Text("Connect")} }
        }
        else if(!s.loggedIn) {
            item { OutlinedTextField(email,{email=it},Modifier.fillMaxWidth(),label={Text("Email")},singleLine=true) }
            item { OutlinedTextField(password,{password=it},Modifier.fillMaxWidth(),label={Text("Password")},
                visualTransformation=PasswordVisualTransformation(),singleLine=true) }
            item { Button({ vm.login(email,password);password="" },Modifier.fillMaxWidth(),enabled=!s.busy && email.isNotBlank() && password.isNotEmpty()) { Text("Sign in") } }
        } else {
            if(s.documents.isEmpty()) item { Text("Upload a document in Zukai to start a conversation.") }
            items(s.documents,key={it.id}) { doc->
                Surface({vm.open(doc.id)},Modifier.fillMaxWidth(),enabled=!s.busy,shape=Round,border=BorderStroke(1.dp,Line)) {
                    Column(Modifier.padding(18.dp)) {
                        Text(doc.format+" · "+doc.pages+" PAGES",fontFamily=Mono,color=Green,fontSize=12.sp)
                        Text(doc.title,fontFamily=Inter,fontSize=18.sp)
                    }
                }
            }
            item { TextButton(vm::logout,enabled=!s.busy) { Text("Sign out") } }
        }
        s.error?.let { item { Text(it,color=MaterialTheme.colorScheme.error) } }
    }
}

