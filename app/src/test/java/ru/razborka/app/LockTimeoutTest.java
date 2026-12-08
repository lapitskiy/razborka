package ru.razborka.app;

import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import org.junit.Test;

public class LockTimeoutTest {
    @Test
    public void permitsReturnBeforeTimeoutAndLocksAtBoundary() {
        assertTrue(LockTimeout.isWithinTimeout(1000, 10000, 300999, 309999, 5));
        assertFalse(LockTimeout.isWithinTimeout(1000, 10000, 301000, 310000, 5));
        assertFalse(LockTimeout.isWithinTimeout(1000, 10000, 1000, 10000, 0));
    }

    @Test
    public void rejectsMissingOrInvalidStateAndClockRollback() {
        assertFalse(LockTimeout.isWithinTimeout(-1, -1, 1000, 10000, 5));
        assertFalse(LockTimeout.isWithinTimeout(1000, 10000, 999, 10001, 5));
        assertFalse(LockTimeout.isWithinTimeout(1000, 10000, 1001, 9999, 5));
        assertFalse(LockTimeout.isWithinTimeout(1000, 10000, 1001, 10001, 999));
        assertFalse(LockTimeout.isWithinTimeout(1000, 10000, 1001, 310000, 5));
        assertFalse(LockTimeout.isWithinTimeout(1000, 10000, 1001, 13000, 5));
        assertTrue(LockTimeout.isWithinTimeout(1000, 10000, 60000, 69001, 5));
    }

    @Test
    public void checksEveryConfiguredTimeout() {
        for (int minutes : LockTimeout.MINUTES) {
            long duration = minutes * 60_000L;
            if (minutes > 0) {
                assertTrue(LockTimeout.isWithinTimeout(1000, 10000, 1000 + duration - 1, 10000 + duration - 1, minutes));
            }
            assertFalse(LockTimeout.isWithinTimeout(1000, 10000, 1000 + duration, 10000 + duration, minutes));
        }
    }

    @Test
    public void supportsLongestTimeout() {
        assertTrue(LockTimeout.isWithinTimeout(1000, 10000, 86400999, 86409999, 1440));
        assertFalse(LockTimeout.isWithinTimeout(1000, 10000, 86401000, 86410000, 1440));
    }
}
