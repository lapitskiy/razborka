package ru.razborka.app;

import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotEquals;
import static org.junit.Assert.assertTrue;

import org.junit.Test;

public class PinCodeTest {
    @Test
    public void acceptsOnlyFourToEightDigits() {
        assertTrue(PinCode.valid("0123"));
        assertTrue(PinCode.valid("12345678"));
        assertFalse(PinCode.valid("123"));
        assertFalse(PinCode.valid("123456789"));
        assertFalse(PinCode.valid("12a4"));
        assertFalse(PinCode.valid(null));
    }

    @Test
    public void verifiesSaltedPinAndRejectsOtherValues() {
        String stored = PinCode.create("0123");
        assertTrue(PinCode.verify("0123", stored));
        assertFalse(PinCode.verify("1234", stored));
        assertFalse(PinCode.verify("0123", "invalid"));
        assertFalse(PinCode.verify("0123", "zz:zz"));
        assertFalse(PinCode.verify("0123", null));
        assertNotEquals(stored, PinCode.create("0123"));
    }
}
