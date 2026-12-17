package zukai.rate_limit

import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json

@Serializable data class Budget(val rpmLimit:Int, val tpmLimit:Int, val rpdLimit:Int,
    val maxSpendPer10MinUsd:Double, val usdPerMillionTokens:Double) {
    init { require(minOf(rpmLimit,tpmLimit,rpdLimit)>0 && maxSpendPer10MinUsd>0 && usdPerMillionTokens>0) }
}

class ApiKeyPoolConfig(val keys:Map<String,List<String>>, val budgets:Map<String,Budget>, val threshold:Double=.8) {
    init {
        require(threshold>0 && threshold<=1 && keys.isNotEmpty())
        require(keys.values.all { it.isNotEmpty() && it.distinct()==it && it.none(String::isBlank) })
    }
    companion object {
        fun load(env:Map<String,String> = System.getenv()) = ApiKeyPoolConfig(
            listOf("GEMINI","SARVAM").associateWith {
                env[it+"_API_KEYS"].orEmpty().split(',').map(String::trim).filter(String::isNotEmpty).distinct()
            }.filterValues { it.isNotEmpty() },
            Json.decodeFromString(env.getValue("MODEL_BUDGETS")),
            (env["SAFETY_THRESHOLD"] ?: "0.80").toDouble())
    }
}
