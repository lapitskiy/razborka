package ru.razborka.app;

final class LockTimeout {
    static final int DEFAULT_MINUTES = 5;
    static final int[] MINUTES = {0, 1, 5, 15, 30, 60, 240, 1440};
    private static final String[] LABELS = {
            "Сразу", "1 минута", "5 минут", "15 минут", "30 минут", "1 час", "4 часа", "24 часа"
    };

    static String label(int minutes) {
        for (int i = 0; i < MINUTES.length; i++) {
            if (MINUTES[i] == minutes) return LABELS[i];
        }
        return label(DEFAULT_MINUTES);
    }

    static boolean isWithinTimeout(long backgroundElapsed, long backgroundWall,
                                   long nowElapsed, long nowWall, int minutes) {
        boolean valid = false;
        for (int option : MINUTES) {
            if (option == minutes) valid = true;
        }
        if (!valid || minutes == 0 || backgroundElapsed < 0 || backgroundWall < 0
                || nowElapsed < backgroundElapsed || nowWall < backgroundWall) return false;
        long elapsed = nowElapsed - backgroundElapsed;
        long wall = nowWall - backgroundWall;
        long timeout = minutes * 60_000L;
        return elapsed < timeout && wall < timeout && Math.abs(wall - elapsed) < 2_000L;
    }
}
