package ru.razborka.app;

import java.security.GeneralSecurityException;
import java.security.MessageDigest;
import java.security.SecureRandom;

import javax.crypto.SecretKeyFactory;
import javax.crypto.spec.PBEKeySpec;

final class PinCode {
    private static final int ITERATIONS = 120000;

    static boolean valid(String pin) {
        return pin != null && pin.matches("[0-9]{4,8}");
    }

    static String create(String pin) {
        if (!valid(pin)) throw new IllegalArgumentException("Invalid PIN");
        byte[] salt = new byte[16];
        new SecureRandom().nextBytes(salt);
        return hex(salt) + ":" + hex(derive(pin, salt));
    }

    static boolean verify(String pin, String stored) {
        if (!valid(pin) || stored == null) return false;
        try {
            String[] parts = stored.split(":", -1);
            if (parts.length != 2) return false;
            byte[] salt = unhex(parts[0]);
            byte[] hash = unhex(parts[1]);
            if (salt.length != 16 || hash.length != 32) return false;
            return MessageDigest.isEqual(hash, derive(pin, salt));
        } catch (IllegalArgumentException e) {
            return false;
        }
    }

    private static String hex(byte[] bytes) {
        StringBuilder result = new StringBuilder(bytes.length * 2);
        for (byte value : bytes) result.append(String.format(java.util.Locale.ROOT, "%02x", value & 0xff));
        return result.toString();
    }

    private static byte[] unhex(String value) {
        if (value.length() % 2 != 0) throw new IllegalArgumentException();
        byte[] bytes = new byte[value.length() / 2];
        for (int i = 0; i < bytes.length; i++) {
            int high = Character.digit(value.charAt(i * 2), 16);
            int low = Character.digit(value.charAt(i * 2 + 1), 16);
            if (high < 0 || low < 0) throw new IllegalArgumentException();
            bytes[i] = (byte) ((high << 4) | low);
        }
        return bytes;
    }

    private static byte[] derive(String pin, byte[] salt) {
        PBEKeySpec spec = new PBEKeySpec(pin.toCharArray(), salt, ITERATIONS, 256);
        try {
            return SecretKeyFactory.getInstance("PBKDF2WithHmacSHA1").generateSecret(spec).getEncoded();
        } catch (GeneralSecurityException e) {
            throw new IllegalStateException(e);
        } finally {
            spec.clearPassword();
        }
    }
}
