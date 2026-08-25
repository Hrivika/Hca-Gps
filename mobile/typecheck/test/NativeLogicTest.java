package com.hrivika.hcagps;

import java.io.File;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.util.Arrays;
import java.util.HashSet;
import java.util.Set;

/**
 * Runs the two pieces of native logic that decide whether a fleet of phones
 * survives a bad release, on a plain JVM.
 *
 * Neither class touches Android, on purpose, so this is the real code being
 * executed — not a re-implementation of it.
 *
 * Driven by mobile/scripts/test-native.js, which supplies a bundle the server
 * actually produced and a deliberately malicious archive.
 */
public final class NativeLogicTest {

    private static int passed = 0;
    private static int failed = 0;

    public static void main(String[] args) throws Exception {
        File work = new File(args[0]);
        File realBundle = new File(args[1]);
        File maliciousZip = new File(args[2]);

        System.out.println("\n  Choosing which app version to run");
        decisionTests();

        System.out.println("\n  Unpacking update bundles");
        archiveTests(work, realBundle, maliciousZip);

        System.out.println();
        if (failed > 0) {
            System.out.println("  " + failed + " of " + (passed + failed) + " checks FAILED");
            System.exit(1);
        }
        System.out.println("  all " + passed + " checks passed");
    }

    /* ------------------------------------------------------------------ *
     * The rollback state machine
     * ------------------------------------------------------------------ */
    private static void decisionTests() {
        Set<String> none = new HashSet<>();
        BundleDecision.Available anything = version -> true;
        BundleDecision.Available nothing = version -> false;

        BundleDecision fresh = BundleDecision.decide("", "", true, none, anything);
        is("a new install runs the copy inside the APK",
                fresh.action == BundleDecision.Action.BUILT_IN && fresh.rejected == null);

        BundleDecision waiting = BundleDecision.decide("", "w2", true, none, anything);
        is("a downloaded update is switched to at the next launch",
                waiting.action == BundleDecision.Action.ACTIVATE_PENDING && "w2".equals(waiting.version));

        BundleDecision steady = BundleDecision.decide("w2", "", true, none, anything);
        is("a confirmed bundle keeps running",
                steady.action == BundleDecision.Action.USE_ACTIVE && "w2".equals(steady.version));

        // The one that matters: a version that never reported a healthy start.
        BundleDecision broken = BundleDecision.decide("w3", "", false, none, anything);
        is("a bundle that never started is rolled back",
                broken.action == BundleDecision.Action.BUILT_IN && "w3".equals(broken.rejected));

        BundleDecision refusedAgain = BundleDecision.decide("", "w3", true,
                new HashSet<>(Arrays.asList("w3")), anything);
        is("a version known to be broken is never tried again",
                refusedAgain.action == BundleDecision.Action.BUILT_IN && refusedAgain.clearPending);

        // A crash loop must not re-activate the same bad bundle from `pending`.
        BundleDecision sameBundle = BundleDecision.decide("w4", "w4", false, none, anything);
        is("the version being rolled back is not immediately re-activated",
                sameBundle.action == BundleDecision.Action.BUILT_IN && "w4".equals(sameBundle.rejected));

        BundleDecision missingPending = BundleDecision.decide("w2", "w5", true, none,
                version -> version.equals("w2"));
        is("a half-downloaded update is discarded, and the running one kept",
                missingPending.action == BundleDecision.Action.USE_ACTIVE
                        && "w2".equals(missingPending.version) && missingPending.clearPending);

        BundleDecision wiped = BundleDecision.decide("w2", "", true, none, nothing);
        is("a bundle deleted from disk falls back to the built-in copy",
                wiped.action == BundleDecision.Action.BUILT_IN);

        BundleDecision nulls = BundleDecision.decide(null, null, true, none, anything);
        is("missing settings are treated as a new install",
                nulls.action == BundleDecision.Action.BUILT_IN);

        // Rolling back and having a good download waiting should use the download.
        BundleDecision recover = BundleDecision.decide("bad", "good", false, none, anything);
        is("a good update still applies while a bad one is rolled back",
                recover.action == BundleDecision.Action.ACTIVATE_PENDING
                        && "good".equals(recover.version) && "bad".equals(recover.rejected));
    }

    /* ------------------------------------------------------------------ *
     * Unpacking, with the same reader the phone uses
     * ------------------------------------------------------------------ */
    private static void archiveTests(File work, File realBundle, File maliciousZip) throws Exception {
        File target = new File(work, "unpacked");
        Archive.deleteRecursively(target);

        String problem = Archive.unzip(realBundle, target);
        is("a bundle the server produced unpacks with java.util.zip", problem == null);

        is("the entry point Capacitor loads is present",
                new File(target, "index.html").exists());
        is("nested files come out in the right place",
                new File(target, "staff/staff.js").exists()
                        && new File(target, "shared/api.js").exists());

        File config = new File(target, "server-config.js");
        is("the version stamp survives the round trip",
                config.exists() && new String(Files.readAllBytes(config.toPath()), StandardCharsets.UTF_8)
                        .contains("HCA_WEB_VERSION"));

        String staffJs = new String(Files.readAllBytes(new File(target, "staff/staff.js").toPath()),
                StandardCharsets.UTF_8);
        is("the unpacked code is intact, not truncated",
                staffJs.contains("markLaunchOk") && staffJs.length() > 10000);

        // An archive that names its way out of the folder must be refused
        // outright, and must not have left anything behind.
        File escapeTarget = new File(work, "escape-test");
        Archive.deleteRecursively(escapeTarget);
        String refusal = Archive.unzip(maliciousZip, escapeTarget);
        is("an archive that writes outside its folder is refused", refusal != null);
        is("nothing escaped", !new File(work, "escaped.txt").exists());

        Archive.deleteRecursively(target);
        is("cleaning up removes the whole tree", !target.exists());
    }

    private static void is(String what, boolean ok) {
        System.out.println("    " + (ok ? "ok   " : "FAIL ") + what);
        if (ok) passed++; else failed++;
    }
}
