plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
    id("org.jetbrains.kotlin.plugin.compose")
}

android {
    namespace = "com.androtesting.host"
    compileSdk = 35

    defaultConfig {
        applicationId = "com.androtesting.host"
        minSdk = 26
        targetSdk = 35
        versionCode = 2
        versionName = "0.2.0"
    }

    // Where the phone finds our server. Debug: this PC, through `adb reverse tcp:8080 tcp:8080`.
    // Release builds need -PserverUrl=https://...
    val serverUrl = (findProperty("serverUrl") as String?)?.trimEnd('/')
    // -Pedition=play builds the Google Play version: it tests only apps from Google Play and never
    // downloads an app from our server. Without it, the website version, which takes both.
    val playOnly = findProperty("edition") == "play"
    defaultConfig {
        buildConfigField("boolean", "PLAY_ONLY", playOnly.toString())
        if (playOnly) versionNameSuffix = "-play"
    }

    buildTypes {
        debug {
            buildConfigField("String", "SERVER_URL", "\"${serverUrl ?: "http://127.0.0.1:8080"}\"")
        }
        release {
            buildConfigField("String", "SERVER_URL", "\"${serverUrl ?: "https://server-not-set.invalid"}\"")
            isMinifyEnabled = false
            proguardFiles(
                getDefaultProguardFile("proguard-android-optimize.txt"),
                "proguard-rules.pro"
            )
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    kotlinOptions {
        jvmTarget = "17"
    }

    buildFeatures {
        compose = true
        aidl = true
        buildConfig = true
    }
}

dependencies {
    implementation("androidx.core:core-ktx:1.13.1")
    implementation("androidx.appcompat:appcompat:1.7.0")
    implementation("com.google.android.material:material:1.12.0")
    implementation("androidx.lifecycle:lifecycle-service:2.8.7")
    implementation("androidx.lifecycle:lifecycle-runtime-ktx:2.8.7")
    implementation("org.jetbrains.kotlinx:kotlinx-coroutines-android:1.8.1")

    // The screens: Jetpack Compose with Material 3.
    implementation(platform("androidx.compose:compose-bom:2024.10.01"))
    implementation("androidx.compose.ui:ui")
    implementation("androidx.compose.material3:material3")
    implementation("androidx.compose.material:material-icons-core")
    implementation("androidx.compose.ui:ui-tooling-preview")
    implementation("androidx.activity:activity-compose:1.9.3")
    implementation("androidx.lifecycle:lifecycle-runtime-compose:2.8.7")

    // "Continue with Google": Android's own sign-in sheet, through Google Play services.
    implementation("androidx.credentials:credentials:1.5.0")
    implementation("androidx.credentials:credentials-play-services-auth:1.5.0")
    implementation("com.google.android.libraries.identity.googleid:googleid:1.1.1")
    debugImplementation("androidx.compose.ui:ui-tooling")

    // Privileged-shell path. The app acts as a Shizuku API client for now; the
    // self-contained, rebranded server (Apache-2.0 Shizuku-Next) is a later step.

    testImplementation("junit:junit:4.13.2")
}
