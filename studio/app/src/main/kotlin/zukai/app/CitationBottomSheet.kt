package zukai.app

import androidx.compose.foundation.*
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.*
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.*
import androidx.compose.ui.text.font.*
import androidx.compose.ui.unit.*
import org.commonmark.node.Node
import org.commonmark.node.Block
import org.commonmark.node.StrongEmphasis
import org.commonmark.node.Heading
import org.commonmark.node.Emphasis
import org.commonmark.node.Code
import org.commonmark.node.FencedCodeBlock
import org.commonmark.node.IndentedCodeBlock
import org.commonmark.node.Link
import org.commonmark.node.ListItem
import org.commonmark.node.SoftLineBreak
import org.commonmark.node.HardLineBreak
import org.commonmark.node.HtmlInline
import org.commonmark.parser.Parser
import zukai.Citation

private val markdown=Parser.builder().build()
@Composable internal fun Answer(text:String,items:List<Citation>,onSource:(Citation)->Unit) {
    val rendered=remember(text,items) {
        buildAnnotatedString {
            fun visit(n:Node,links:Boolean=true) {
                fun children(allow:Boolean=links) {
                    var child=n.firstChild
                    while(child!=null) { visit(child,allow);child=child.next }
                }
                when(n) {
                    is org.commonmark.node.Text->{
                        var start=0
                        if(links) for((range,c) in CitationParser.anchors(n.literal,items)) {
                            append(n.literal.substring(start,range.first))
                            withLink(LinkAnnotation.Clickable(c.chunkId,linkInteractionListener={onSource(c)})) {
                                withStyle(SpanStyle(color=Green,background=Color(0xff193322),fontFamily=Mono,fontSize=13.sp)) {
                                    append(" ["+(c.pageNumber?.let { "p.$it" } ?: c.anchorIndex)+"] ")
                                }
                            }
                            start=range.last+1
                        }
                        append(n.literal.substring(start))
                    }
                    is StrongEmphasis,is Heading->withStyle(SpanStyle(fontWeight=FontWeight.Bold)){children()}
                    is Emphasis->withStyle(SpanStyle(fontStyle=FontStyle.Italic)){children()}
                    is Code->withStyle(SpanStyle(fontFamily=Mono)){append(n.literal)}
                    is FencedCodeBlock->withStyle(SpanStyle(fontFamily=Mono)){append(n.literal)}
                    is IndentedCodeBlock->append(n.literal)
                    is Link->children(false)
                    is ListItem->{append("•  ");children()}
                    is SoftLineBreak,is HardLineBreak->append("\n")
                    is HtmlInline->append(n.literal)
                    else->children()
                }
                if(n is Block && n.next!=null) append(if(n is org.commonmark.node.Paragraph) "\n\n" else "\n")
            }
            visit(markdown.parse(text))
        }
    }
    Text(rendered,style=MaterialTheme.typography.bodyLarge)
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable internal fun CitationBottomSheet(c:Citation,format:String,close:()->Unit,send:(Action)->Unit) {
    ModalBottomSheet(onDismissRequest=close,containerColor=Panel) {
        Column(Modifier.padding(horizontal=20.dp).navigationBarsPadding().verticalScroll(rememberScrollState()),
            verticalArrangement=Arrangement.spacedBy(16.dp)) {
            Text(listOfNotNull(format,c.pageNumber?.let{"p.$it"},c.sectionTitle).joinToString(" · "),fontFamily=Mono,color=Green)
            Row(Modifier.fillMaxWidth().height(IntrinsicSize.Min).background(Color(0xff15181b),RoundedCornerShape(8.dp))) {
                Box(Modifier.width(3.dp).fillMaxHeight().background(Green))
                SelectionContainer { Text(c.quote,Modifier.padding(16.dp),style=MaterialTheme.typography.bodyLarge) }
            }
            Button({close();send(Action.Draft("Explain this excerpt: "+c.quote.take(3500)))},Modifier.fillMaxWidth()) { Text("Ask about this excerpt") }
            c.pageNumber?.let { page->TextButton({close();send(Action.Jump(page))},Modifier.fillMaxWidth()){Text("Jump to page $page")} }
            Spacer(Modifier.height(16.dp))
        }
    }
}


