import java.util.Properties
import java.io.FileInputStream

plugins {
    id("com.android.application")
    // The Flutter Gradle Plugin must be applied after the Android and Kotlin Gradle plugins.
    id("dev.flutter.flutter-gradle-plugin")
}

// Release signing config is read from android/key.properties (git-ignored). If it's
// absent (e.g. a fresh clone with no keystore), release falls back to debug signing
// so `flutter run --release` still works locally.
val keystorePropertiesFile = rootProject.file("key.properties")
val keystoreProperties = Properties()
if (keystorePropertiesFile.exists()) {
    keystoreProperties.load(FileInputStream(keystorePropertiesFile))
}

android {
    namespace = "site.agniv.relay"
    compileSdk = flutter.compileSdkVersion
    ndkVersion = flutter.ndkVersion

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    defaultConfig {
        applicationId = "site.agniv.relay"
        // You can update the following values to match your application needs.
        // For more information, see: https://flutter.dev/to/review-gradle-config.
        minSdk = flutter.minSdkVersion
        targetSdk = 36 // target the latest Android (API 36) for current-OS compatibility
        versionCode = flutter.versionCode
        versionName = flutter.versionName
    }

    signingConfigs {
        if (keystorePropertiesFile.exists()) {
            create("release") {
                keyAlias = keystoreProperties["keyAlias"] as String
                keyPassword = keystoreProperties["keyPassword"] as String
                storeFile = file(keystoreProperties["storeFile"] as String)
                storePassword = keystoreProperties["storePassword"] as String
            }
        }
    }

    buildTypes {
        release {
            // Sign with the real release keystore when present (android/key.properties),
            // otherwise fall back to debug keys so a fresh clone still builds.
            signingConfig = if (keystorePropertiesFile.exists())
                signingConfigs.getByName("release")
            else
                signingConfigs.getByName("debug")
            // R8 code shrinking + obfuscation ON (Play flags DEX optimization below
            // 25%). Keep rules for the media stack are in proguard-rules.pro.
            isMinifyEnabled = true
            // The Flutter Gradle plugin adds the default optimize rules, its own rules
            // and proguard-rules.pro from this folder; listing them here again broke
            // on AGP 9.3 (the default file is looked up before the build dir moves).
            // Resource shrinking ON. Resources only referenced by name at runtime
            // (audio_service's notification control drawables, via getIdentifier)
            // are pinned in res/raw/keep.xml, or the media-session / lock-screen
            // controls would lose their icons.
            isShrinkResources = true
        }
    }
}

kotlin {
    compilerOptions {
        jvmTarget = org.jetbrains.kotlin.gradle.dsl.JvmTarget.JVM_17
    }
}

flutter {
    source = "../.."
}

dependencies {
    // Provides android.support.v4.media.* (MediaBrowserCompat / MediaControllerCompat)
    // so MainActivity can dispatch voice "play X" (MEDIA_PLAY_FROM_SEARCH) to the
    // audio_service media session. Same artifact the audio_service plugin uses.
    implementation("androidx.media:media:1.7.0")
    // enableEdgeToEdge() (MainActivity).
    implementation("androidx.activity:activity:1.9.3")
}

// AGP 9.3 extracts its default R8 rules into the (relocated) build directory but
// still looks for them under android/app/build, so R8 fails with "Supplied
// proguard configuration does not exist". Put a copy where it looks.
tasks.matching { it.name.startsWith("minify") && it.name.endsWith("WithR8") }.configureEach {
    val extracted = layout.buildDirectory.dir("intermediates/default_proguard_files/global")
    val expected = layout.projectDirectory.dir("build/intermediates/default_proguard_files/global")
    doFirst {
        val from = extracted.get().asFile
        val to = expected.asFile
        if (from.exists() && from.canonicalPath != to.canonicalPath) {
            from.copyRecursively(to, overwrite = true)
        }
    }
}
