plugins { kotlin("jvm"); kotlin("plugin.serialization"); application }
application { mainClass.set("zukai.queue.AudioJobWorkerKt") }
dependencies {
    implementation(project(":shared"))
    implementation("org.jetbrains.kotlinx:kotlinx-coroutines-core:1.10.2")
    implementation("org.postgresql:postgresql:42.7.10")
    implementation("redis.clients:jedis:5.2.0")
    implementation("io.ktor:ktor-client-cio:3.4.1")
    testImplementation(kotlin("test"))
}
tasks.test { useJUnitPlatform() }
dependencies {
    implementation("io.ktor:ktor-server-netty:3.4.1")
    implementation("io.ktor:ktor-server-websockets:3.4.1")
    implementation("io.ktor:ktor-client-websockets:3.4.1")
    testImplementation("io.ktor:ktor-server-test-host:3.4.1")
}
