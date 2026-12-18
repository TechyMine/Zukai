package zukai.app

import zukai.Citation

object CitationParser {
    private val pattern=Regex("""https?://\S+|\[[^\]\n]+\]\([^)]*\)|`[^`]*`|(?<![\w\[])\[(\d+)](?![\[(\]\w])""")
    fun anchors(text:String,items:List<Citation>)=pattern.findAll(text).mapNotNull { hit->
        val index=hit.groups[1]?.value?.toIntOrNull() ?: return@mapNotNull null
        items.find { it.anchorIndex==index }?.let { hit.range to it }
    }.toList()
}
