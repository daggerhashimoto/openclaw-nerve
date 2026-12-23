import org.jetbrains.kotlin.gradle.dsl.JvmTarget

plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

// Optional default Nerve URL baked into the build, e.g.
// ./gradlew assembleDebug -Pnerve.url=https://my-host.my-tailnet.ts.net
// Without it the app asks for the URL on first launch.
val defaultNerveUrl = (findProperty("nerve.url") as String?)?.trim().orEmpty()
require(defaultNerveUrl.isEmpty() || defaultNerveUrl.startsWith("https://")) {
    "nerve.url must start with https://"
}

// Release signing comes from the environment only; nothing secret is committed.
val releaseKeystore: String? = System.getenv("NERVE_KEYSTORE")

android {
    namespace = "io.github.daggerhashimoto.nerve"
    compileSdk = 36

    defaultConfig {
        applicationId = "io.github.daggerhashimoto.nerve"
        minSdk = 29
        targetSdk = 36
        versionCode = 10
        versionName = "0.1.9"
        buildConfigField("String", "DEFAULT_NERVE_URL", "\"$defaultNerveUrl\"")
    }

    signingConfigs {
        if (releaseKeystore != null) {
            create("release") {
                storeFile = file(releaseKeystore)
                storePassword = System.getenv("NERVE_KEYSTORE_PASSWORD")
                keyAlias = System.getenv("NERVE_KEY_ALIAS")
                keyPassword = System.getenv("NERVE_KEY_PASSWORD")
            }
        }
    }

    buildTypes {
        release {
            isMinifyEnabled = true
            isShrinkResources = true
            proguardFiles(getDefaultProguardFile("proguard-android-optimize.txt"), "proguard-rules.pro")
            if (releaseKeystore != null) signingConfig = signingConfigs.getByName("release")
        }
    }

    buildFeatures {
        buildConfig = true
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    lint {
        // Lint needs far more memory than the build; run it on a workstation.
        checkReleaseBuilds = false
    }
}

kotlin {
    compilerOptions {
        jvmTarget.set(JvmTarget.JVM_17)
    }
}

dependencies {
    implementation("androidx.core:core-ktx:1.17.0")
    implementation("androidx.activity:activity-ktx:1.11.0")
    implementation("androidx.webkit:webkit:1.14.0")
    implementation("com.google.firebase:firebase-messaging:25.0.1")

    testImplementation("junit:junit:4.13.2")
    testImplementation("org.json:json:20250517")
}
