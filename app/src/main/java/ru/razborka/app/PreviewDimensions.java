package ru.razborka.app;

final class PreviewDimensions {
    static int[] fit(int containerWidth, int containerHeight, int imageWidth, int imageHeight) {
        if ((long) containerWidth * imageHeight <= (long) containerHeight * imageWidth) {
            return new int[]{containerWidth, Math.max(1, (int) ((long) containerWidth * imageHeight / imageWidth))};
        }
        return new int[]{Math.max(1, (int) ((long) containerHeight * imageWidth / imageHeight)), containerHeight};
    }
}
