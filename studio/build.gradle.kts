plugins {
    id("com.google.devtools.ksp") version "2.3.6" apply false
    id("com.google.dagger.hilt.android") version "2.58" apply false
    kotlin("jvm") version "2.3.20" apply false
    kotlin("android") version "2.3.20" apply false
    kotlin("plugin.compose") version "2.3.20" apply false
    kotlin("plugin.serialization") version "2.3.20" apply false
    id("com.android.application") version "8.13.2" apply false
}
subprojects { repositories { google(); mavenCentral() } }
