# Compiling the native code without the Android SDK

`npm run typecheck` compiles the Java in `android/app/src/main/java` against the
real Android framework classes, in about five seconds, on any machine with a
JDK. It needs no Android SDK and no Gradle.

It exists because it catches the whole class of mistakes that a syntax check
cannot — a wrong method signature, a missing import, a type error, an override
that does not match — and it does so far faster than a full build.

The framework classes come from Robolectric's `android-all` artifact on Maven
Central, cached in `.cache/` after the first run.

`stubs/` holds the few Capacitor and AndroidX classes the app touches. The
Capacitor ones were taken from the real source in
`node_modules/@capacitor/android`, and the script re-checks them against that
source on every run, so they cannot quietly drift out of date.

`test/NativeLogicTest.java` goes one step further, driven by
`npm run test:native`. It **runs** `BundleDecision` and `Archive` — the logic
that decides which version launches and unpacks the bundle — against an archive
the server actually produced. Those two classes are kept free of Android types
precisely so this is possible.

This is a pre-flight, not a replacement for the real thing. Resource
references, the manifest merge and Gradle configuration are only proven by:

```bash
npm run apk:debug
```
