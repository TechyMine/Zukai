package zukai.app

import kotlin.test.*
import zukai.Citation

class CitationParserTest {
    @Test fun anchorsIgnoreTechnicalSyntax() {
        val items=listOf(Citation(1,"a",4,"Methods","one"),Citation(2,"b",7,null,"two"))
        val text="Claim [1]. https://docs.org/[2] array[1] [[2]] [1](link) `[2]` next [2]. [99]"
        val matches=CitationParser.anchors(text,items)
        assertEquals(listOf(4,7),matches.map { it.second.pageNumber })
        assertEquals(listOf("[1]","[2]"),matches.map { text.substring(it.first) })
    }
}
