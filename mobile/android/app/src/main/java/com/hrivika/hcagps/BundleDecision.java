package com.hrivika.hcagps;

import java.util.Set;

/**
 * Which copy of the app a launch should run.
 *
 * This is the safety mechanism that makes it reasonable to push code to phones
 * that are already out on deliveries, so it is kept free of Android types and
 * decided in one place, where every path can be tested.
 *
 * The rule: a bundle that was switched to but never confirmed a healthy start
 * is broken. Throw it away, never accept that version again, and fall back to
 * whatever last worked.
 */
final class BundleDecision {

    enum Action {
        /** Run the copy that shipped inside the APK. */
        BUILT_IN,
        /** Carry on with the bundle already in use. */
        USE_ACTIVE,
        /** Switch to the bundle downloaded earlier. */
        ACTIVATE_PENDING
    }

    /** Tells whether a bundle is actually unpacked and usable on disk. */
    interface Available {
        boolean check(String version);
    }

    final Action action;
    /** The bundle to run, or null for the copy inside the APK. */
    final String version;
    /** A version that failed to start: delete it and refuse it from now on. */
    final String rejected;
    /** True when a pending download is unusable and should be forgotten. */
    final boolean clearPending;

    private BundleDecision(Action action, String version, String rejected, boolean clearPending) {
        this.action = action;
        this.version = version;
        this.rejected = rejected;
        this.clearPending = clearPending;
    }

    /**
     * @param active     the bundle in use, or empty for the built-in copy
     * @param pending    a downloaded bundle waiting to be switched to
     * @param confirmed  whether `active` ever reported a healthy start
     * @param refused    versions already known to be broken
     * @param available  whether a version is unpacked and has an index.html
     */
    static BundleDecision decide(String active, String pending, boolean confirmed,
                                 Set<String> refused, Available available) {
        String current = active == null ? "" : active;
        String waiting = pending == null ? "" : pending;
        String toReject = null;

        // Switched to last launch and never heard from again: it is broken.
        if (!current.isEmpty() && !confirmed) {
            toReject = current;
            current = "";
        }

        boolean pendingUsable = !waiting.isEmpty()
                && !refused.contains(waiting)
                && !waiting.equals(toReject)
                && available.check(waiting);

        if (pendingUsable) {
            return new BundleDecision(Action.ACTIVATE_PENDING, waiting, toReject, false);
        }

        // A pending download that is refused or missing is of no further use.
        boolean clearPending = !waiting.isEmpty();

        if (!current.isEmpty() && available.check(current)) {
            return new BundleDecision(Action.USE_ACTIVE, current, toReject, clearPending);
        }

        return new BundleDecision(Action.BUILT_IN, null, toReject, clearPending);
    }
}
