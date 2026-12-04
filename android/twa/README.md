# MomSakhi Android (Trusted Web Activity)

Bubblewrap-generated TWA for com.momsakhi.app. Signing key is NOT in the repo.

v5 (1.0.2) splash fix:
- LauncherActivity uses an opaque `LauncherTheme` (was `Theme.Translucent`):
  cream `#FFF7EE` window background with the logo (pre-Android-12), and the
  Android 12+ SplashScreen API (`windowSplashScreenBackground` cream, launcher icon).
- System splash exits instantly (no washed-out fade) into the TWA splash.
- Chrome is launched with COLOR_SCHEME_LIGHT, so in phone dark mode there is no
  near-black frame between the splash and the page's first paint.

Build: `JAVA_HOME=<jdk17> ANDROID_HOME=<sdk> ./gradlew assembleRelease bundleRelease`,
then zipalign + apksigner (apk) / jarsigner (aab) with the upload key.
